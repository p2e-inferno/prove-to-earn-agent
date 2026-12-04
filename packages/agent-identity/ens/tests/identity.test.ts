import { toCoinType } from "viem/ens";
import {
  EnsIdentityError,
  readAgentEnsRecords,
  resolveAgentIdentity,
  verifyPublishedIdentity,
  type EnsReader,
} from "../src";

const WALLET = "0x1111111111111111111111111111111111111111";
const OTHER = "0x2222222222222222222222222222222222222222";
const NAME = "alice.p2einferno.eth";
const CONTEXT = JSON.stringify({
  name: "Alice",
  type: "economic-agent",
  executionChainId: 8453,
  capabilities: ["quest-discovery"],
});
const TEXTS = {
  description: "Alice, a self-managed P2E Inferno economic agent",
  url: "https://p2einferno.com/agents/alice.p2einferno.eth",
  "agent-endpoint[web]": "https://p2einferno.com/agents/alice.p2einferno.eth",
  "agent-context": CONTEXT,
};

function stubClient(address: string | null | Error, texts: Record<string, string | null | Error> = TEXTS) {
  const getEnsAddress = jest.fn(async () => {
    if (address instanceof Error) throw address;
    return address;
  });
  const getEnsText = jest.fn(async ({ key }: { key: string }) => {
    const value = texts[key];
    if (value instanceof Error) throw value;
    return value ?? null;
  });
  return { client: { getEnsAddress, getEnsText } as unknown as EnsReader, getEnsAddress, getEnsText };
}

const wallets = (registered: string | null, local: string | null) => ({
  "registered execution wallet": registered,
  "local signing wallet": local,
});

describe("readAgentEnsRecords", () => {
  it.each([8453, 10])("reads the address for chain %i's coin type and the raw ENSIP-26 records", async (chainId) => {
    const { client, getEnsAddress } = stubClient(WALLET);
    const result = await readAgentEnsRecords({ client, name: "Alice.P2EInferno.eth", executionChainId: chainId });
    expect(getEnsAddress).toHaveBeenCalledWith({ name: NAME, coinType: toCoinType(chainId) });
    expect(result).toMatchObject({
      name: NAME,
      coinType: toCoinType(chainId),
      identityChainId: 1,
      wallet: WALLET,
      records: {
        description: TEXTS.description,
        url: TEXTS.url,
        web: TEXTS["agent-endpoint[web]"],
        context: CONTEXT,
      },
      failures: [],
    });
  });

  it("reports each failed read without discarding the others", async () => {
    const failure = new Error("rpc down");
    const { client } = stubClient(WALLET, { ...TEXTS, description: failure });
    const result = await readAgentEnsRecords({ client, name: NAME, executionChainId: 8453 });
    expect(result.wallet).toBe(WALLET);
    expect(result.records.description).toBeNull();
    expect(result.records.context).toBe(CONTEXT);
    expect(result.failures).toEqual([{ record: "description", error: failure }]);
  });
});

describe("verifyPublishedIdentity", () => {
  const verify = (address: string | null | Error, texts?: Record<string, string | null | Error>) =>
    verifyPublishedIdentity({
      client: stubClient(address, texts).client,
      name: NAME,
      executionChainId: 8453,
      wallet: WALLET.toUpperCase().replace("0X", "0x"),
    });

  it("returns the records once the address and metadata resolve", async () => {
    await expect(verify(WALLET)).resolves.toMatchObject({ wallet: WALLET });
  });

  it("detects a wallet mismatch", async () => {
    await expect(verify(OTHER)).rejects.toEqual(new EnsIdentityError("ENS_WALLET_MISMATCH"));
  });

  it.each([
    ["no address record", null, TEXTS],
    ["no agent-context", WALLET, { ...TEXTS, "agent-context": null }],
    ["no agent-endpoint[web]", WALLET, { ...TEXTS, "agent-endpoint[web]": null }],
  ])("reports %s as unavailable metadata", async (_label, address, texts) => {
    await expect(verify(address, texts)).rejects.toThrow("ENS_METADATA_UNAVAILABLE");
  });

  it("rethrows an RPC failure so the caller can keep it recoverable", async () => {
    await expect(verify(new Error("fetch failed"))).rejects.toThrow("fetch failed");
  });
});

describe("resolveAgentIdentity", () => {
  it.each([8453, 10])("uses toCoinType(executionChainId) for chain %i", async (chainId) => {
    const { client, getEnsAddress } = stubClient(WALLET);
    const result = await resolveAgentIdentity({ client, ensName: NAME, executionChainId: chainId });
    expect(result.coinType).toBe(toCoinType(chainId));
    expect(getEnsAddress).toHaveBeenCalledWith({ name: NAME, coinType: toCoinType(chainId) });
  });

  it("is verified when ENS matches every expected wallet, case-insensitively", async () => {
    const result = await resolveAgentIdentity({
      client: stubClient(WALLET).client,
      ensName: NAME,
      executionChainId: 8453,
      wallets: wallets(WALLET.toUpperCase().replace("0X", "0x"), WALLET),
    });
    expect(result.status).toBe("verified");
    expect(result.resolvedAddress).toBe(WALLET);
    expect(result.problems).toEqual([]);
    expect(result.profileUrl).toBe(TEXTS["agent-endpoint[web]"]);
    expect(result.records.description).toBe(TEXTS.description);
  });

  it.each([
    ["registered execution wallet", wallets(OTHER, WALLET), /registered execution wallet is 0x2222/],
    ["local signing wallet", wallets(WALLET, OTHER), /local signing wallet is 0x2222/],
  ])("reports a mismatch with the %s only", async (label, expected, pattern) => {
    const result = await resolveAgentIdentity({
      client: stubClient(WALLET).client,
      ensName: NAME,
      executionChainId: 8453,
      wallets: expected,
    });
    expect(result.status).toBe("mismatch");
    expect(result.problems).toHaveLength(1);
    expect(result.problems[0]).toMatch(pattern);
    expect(result.problems[0]).toContain(label);
    expect(result.resolvedAddress).toBe(WALLET);
  });

  it("is unresolved when there is no address record", async () => {
    const result = await resolveAgentIdentity({ client: stubClient(null).client, ensName: NAME, executionChainId: 8453 });
    expect(result.status).toBe("unresolved");
    expect(result.resolvedAddress).toBeNull();
    expect(result.problems[0]).toMatch(/no address record for chain 8453/);
  });

  it("is pending without an ENS name and makes no RPC calls", async () => {
    const { client, getEnsAddress, getEnsText } = stubClient(WALLET);
    const result = await resolveAgentIdentity({ client, ensName: null, executionChainId: 8453 });
    expect(result.status).toBe("pending");
    expect(getEnsAddress).not.toHaveBeenCalled();
    expect(getEnsText).not.toHaveBeenCalled();
  });

  it("is unavailable on RPC failure instead of throwing", async () => {
    const result = await resolveAgentIdentity({
      client: stubClient(new Error("fetch failed")).client,
      ensName: NAME,
      executionChainId: 8453,
    });
    expect(result.status).toBe("unavailable");
    expect(result.problems[0]).toMatch(/fetch failed/);
  });

  it("keeps a verified address when only a text record fails", async () => {
    const result = await resolveAgentIdentity({
      client: stubClient(WALLET, { ...TEXTS, url: new Error("rpc down") }).client,
      ensName: NAME,
      executionChainId: 8453,
      wallets: wallets(WALLET, WALLET),
    });
    expect(result.status).toBe("verified");
    expect(result.problems).toEqual(['Could not read "url": rpc down']);
  });

  it("reports an invalid name or chain as unresolved instead of throwing", async () => {
    const { client } = stubClient(WALLET);
    await expect(resolveAgentIdentity({ client, ensName: "bad..name.eth", executionChainId: 8453 })).resolves.toMatchObject({
      status: "unresolved",
    });
    await expect(resolveAgentIdentity({ client, ensName: NAME, executionChainId: -1 })).resolves.toMatchObject({
      status: "unresolved",
      problems: [expect.stringMatching(/has no ENS coin type/)],
    });
  });

  it("parses agent-context JSON and keeps raw text otherwise", async () => {
    const parsed = await resolveAgentIdentity({ client: stubClient(WALLET).client, ensName: NAME, executionChainId: 8453 });
    expect(parsed.records.context).toEqual(JSON.parse(CONTEXT));

    const raw = await resolveAgentIdentity({
      client: stubClient(WALLET, { "agent-context": "# Alice\nnot json" }).client,
      ensName: NAME,
      executionChainId: 8453,
    });
    expect(raw.records.context).toBe("# Alice\nnot json");
    expect(raw.profileUrl).toBeNull();
  });
});
