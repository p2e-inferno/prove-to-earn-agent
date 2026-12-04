/** @jest-environment node */

import { toCoinType } from "viem/ens";
import {
  discoverMcpEndpoint,
  formatIdentity,
  resolveAgentIdentity,
  type EnsReader,
} from "./ens";

const WALLET = "0x1111111111111111111111111111111111111111";
const OTHER = "0x2222222222222222222222222222222222222222";
const NAME = "alice.p2einferno.eth";
const CONTEXT = JSON.stringify({
  name: "Alice",
  type: "economic-agent",
  executionChainId: 8453,
  capabilities: ["quest-discovery"],
});

function stubClient(
  address: string | null | Error,
  texts: Record<string, string | null> = {},
) {
  const getEnsAddress = jest.fn(async () => {
    if (address instanceof Error) throw address;
    return address;
  });
  const getEnsText = jest.fn(
    async ({ key }: { key: string }) => texts[key] ?? null,
  );
  return {
    client: { getEnsAddress, getEnsText } as unknown as EnsReader,
    getEnsAddress,
    getEnsText,
  };
}

const defaultTexts = {
  description: "Alice, a self-managed P2E Inferno economic agent",
  url: "https://p2einferno.com/agents/alice.p2einferno.eth",
  "agent-endpoint[web]": "https://p2einferno.com/agents/alice.p2einferno.eth",
  "agent-context": CONTEXT,
};

describe("resolveAgentIdentity", () => {
  it.each([8453, 10])(
    "uses toCoinType(executionChainId) for chain %i",
    async (chainId) => {
      const { client, getEnsAddress } = stubClient(WALLET);
      const result = await resolveAgentIdentity({
        client,
        ensName: NAME,
        executionChainId: chainId,
        registeredWallet: WALLET,
        localWallet: WALLET,
      });
      expect(result.coinType).toBe(toCoinType(chainId));
      expect(getEnsAddress).toHaveBeenCalledWith({
        name: NAME,
        coinType: toCoinType(chainId),
      });
    },
  );

  it("is verified when ENS matches both wallets, case-insensitively", async () => {
    const { client } = stubClient(WALLET, defaultTexts);
    const result = await resolveAgentIdentity({
      client,
      ensName: NAME,
      executionChainId: 8453,
      registeredWallet: WALLET.toUpperCase().replace("0X", "0x"),
      localWallet: WALLET,
    });
    expect(result.status).toBe("verified");
    expect(result.resolvedAddress).toBe(WALLET);
    expect(result.problems).toEqual([]);
    expect(result.profileUrl).toBe(defaultTexts["agent-endpoint[web]"]);
    expect(result.records.description).toBe(defaultTexts.description);
    expect(formatIdentity(result)[0]).toContain("[verified]");
  });

  it("reports a mismatch with the registered wallet without rebinding", async () => {
    const { client } = stubClient(WALLET);
    const registeredWallet = OTHER;
    const result = await resolveAgentIdentity({
      client,
      ensName: NAME,
      executionChainId: 8453,
      registeredWallet,
      localWallet: WALLET,
    });
    expect(result.status).toBe("mismatch");
    expect(result.problems.join("\n")).toMatch(/registered execution wallet/);
    expect(result.problems.join("\n")).not.toMatch(/local signing wallet/);
    expect(result.problems.join("\n")).toMatch(/NOT rebound/);
    expect(registeredWallet).toBe(OTHER);
    expect(result.resolvedAddress).toBe(WALLET);
  });

  it("reports a mismatch with the local wallet", async () => {
    const { client } = stubClient(WALLET);
    const result = await resolveAgentIdentity({
      client,
      ensName: NAME,
      executionChainId: 8453,
      registeredWallet: WALLET,
      localWallet: OTHER,
    });
    expect(result.status).toBe("mismatch");
    expect(result.problems.join("\n")).toMatch(/local signing wallet is 0x2222/);
    expect(result.problems.join("\n")).not.toMatch(/registered execution/);
    expect(formatIdentity(result).join("\n")).toContain("MISMATCH");
  });

  it("is unresolved when there is no address record", async () => {
    const { client } = stubClient(null);
    const result = await resolveAgentIdentity({
      client,
      ensName: NAME,
      executionChainId: 8453,
      registeredWallet: WALLET,
      localWallet: WALLET,
    });
    expect(result.status).toBe("unresolved");
    expect(result.resolvedAddress).toBeNull();
    expect(result.problems[0]).toMatch(/no address record for chain 8453/);
  });

  it("is pending without an ENS name and makes no RPC calls", async () => {
    const { client, getEnsAddress, getEnsText } = stubClient(WALLET);
    const result = await resolveAgentIdentity({
      client,
      ensName: null,
      executionChainId: 8453,
      registeredWallet: WALLET,
      localWallet: WALLET,
    });
    expect(result.status).toBe("pending");
    expect(getEnsAddress).not.toHaveBeenCalled();
    expect(getEnsText).not.toHaveBeenCalled();
    expect(formatIdentity(result)[0]).toMatch(/pending/);
  });

  it("is unavailable on RPC failure instead of throwing", async () => {
    const { client } = stubClient(new Error("fetch failed"));
    const result = await resolveAgentIdentity({
      client,
      ensName: NAME,
      executionChainId: 8453,
      registeredWallet: WALLET,
      localWallet: WALLET,
    });
    expect(result.status).toBe("unavailable");
    expect(result.problems[0]).toMatch(/fetch failed/);
  });

  it("parses agent-context JSON and keeps raw text otherwise", async () => {
    const parsed = await resolveAgentIdentity({
      client: stubClient(WALLET, defaultTexts).client,
      ensName: NAME,
      executionChainId: 8453,
      registeredWallet: WALLET,
      localWallet: WALLET,
    });
    expect(parsed.records.context).toEqual(JSON.parse(CONTEXT));

    const raw = await resolveAgentIdentity({
      client: stubClient(WALLET, { "agent-context": "# Alice\nnot json" })
        .client,
      ensName: NAME,
      executionChainId: 8453,
      registeredWallet: WALLET,
      localWallet: WALLET,
    });
    expect(raw.records.context).toBe("# Alice\nnot json");
    expect(raw.profileUrl).toBeNull();
  });
});

describe("discoverMcpEndpoint", () => {
  const trustedOrigin = "https://p2einferno.com";
  const discover = (record: string | null) =>
    discoverMcpEndpoint({
      client: stubClient(null, { "agent-endpoint[mcp]": record }).client,
      parentName: "p2einferno.eth",
      trustedOrigin,
    });

  it("accepts the trusted origin", async () => {
    const result = await discover("https://p2einferno.com/api/mcp");
    expect(result).toEqual({
      url: "https://p2einferno.com/api/mcp",
      record: "https://p2einferno.com/api/mcp",
      reason: null,
    });
  });

  it.each([
    ["a foreign origin", "https://evil.example/api/mcp", /not the trusted/],
    ["a non-https URL", "http://p2einferno.com/api/mcp", /https required/],
    ["garbage", "not a url", /not a valid URL/],
    ["a missing record", null, /no agent-endpoint\[mcp\]/],
  ])("rejects %s", async (_label, record, reason) => {
    const result = await discover(record);
    expect(result.url).toBeNull();
    expect(result.reason).toMatch(reason);
  });

  it("allows http only for a localhost trusted origin", async () => {
    const result = await discoverMcpEndpoint({
      client: stubClient(null, {
        "agent-endpoint[mcp]": "http://localhost:3000/api/mcp",
      }).client,
      trustedOrigin: "http://localhost:3000",
    });
    expect(result.url).toBe("http://localhost:3000/api/mcp");
  });

  it("returns a reason instead of throwing on RPC failure", async () => {
    const client = {
      getEnsAddress: jest.fn(),
      getEnsText: jest.fn().mockRejectedValue(new Error("rpc down")),
    } as unknown as EnsReader;
    const result = await discoverMcpEndpoint({ client, trustedOrigin });
    expect(result.url).toBeNull();
    expect(result.reason).toMatch(/rpc down/);
  });
});
