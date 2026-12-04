import {
  createWalletClient,
  custom,
  decodeFunctionData,
  keccak256,
  parseTransaction,
  recoverTransactionAddress,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { mainnet } from "viem/chains";
import { toCoinType } from "viem/ens";
import {
  agentCapabilities,
  agentIdentityTextRecords,
  dnsEncodeName,
  encodeIdentityPublication,
  permissionedResolverAbi,
  platformMcpEndpoint,
  prepareIdentityPublication,
  publishPlatformMcpRecord,
  reconcilePublication,
} from "../src";

const resolver = "0x3333333333333333333333333333333333333333";
const agentWallet = "0x1111111111111111111111111111111111111111";
const name = "ember.p2einferno.eth";
const account = privateKeyToAccount(`0x${"7a".repeat(32)}`);
const profileUrl = "https://p2einferno.com/agents/ember.p2einferno.eth";

const texts = agentIdentityTextRecords({
  displayName: "Ember",
  executionChainId: 8453,
  capabilities: agentCapabilities(["quests.read"]),
  profileUrl,
});

describe("identity records", () => {
  it("builds the ENSIP-26 records the platform publishes", () => {
    expect(texts).toEqual({
      description: "Ember, a self-managed P2E Inferno economic agent",
      url: profileUrl,
      "agent-context": JSON.stringify({
        name: "Ember",
        type: "economic-agent",
        executionChainId: 8453,
        custody: "self-managed",
        capabilities: ["quest-discovery"],
        platform: "P2E Inferno",
      }),
      "agent-endpoint[web]": profileUrl,
    });
    expect(agentCapabilities(["quests.read", "quests.start", "rewards.claim"])).toEqual([
      "quest-discovery",
      "quest-execution",
    ]);
  });

  it.each([8453, 10])("writes the address for chain %i's coin type and every text record in one multicall", (chainId) => {
    const data = encodeIdentityPublication({ name, wallet: agentWallet, executionChainId: chainId, texts });
    const multicall = decodeFunctionData({ abi: permissionedResolverAbi, data });
    expect(multicall.functionName).toBe("multicall");
    const calls = (multicall.args![0] as Hex[]).map((call) =>
      decodeFunctionData({ abi: permissionedResolverAbi, data: call }),
    );
    expect(calls[0]).toEqual({
      functionName: "setAddress",
      args: [dnsEncodeName(name), BigInt(toCoinType(chainId)), agentWallet],
    });
    expect(calls.slice(1)).toEqual(
      Object.entries(texts).map(([key, value]) => ({
        functionName: "setText",
        args: [dnsEncodeName(name), key, value],
      })),
    );
  });
});

describe("prepareIdentityPublication", () => {
  function signer() {
    const methods: string[] = [];
    const wallet = createWalletClient({
      account,
      chain: mainnet,
      transport: custom({
        async request({ method }: { method: string }) {
          methods.push(method);
          switch (method) {
            case "eth_chainId":
              return "0x1";
            case "eth_getTransactionCount":
              return "0x7";
            case "eth_estimateGas":
              return "0x30000";
            case "eth_maxPriorityFeePerGas":
              return "0x3b9aca00";
            case "eth_getBlockByNumber":
              return { baseFeePerGas: "0x3b9aca00", number: "0x1", timestamp: "0x1" };
            default:
              throw new Error(`unexpected ${method}`);
          }
        },
      }),
    });
    return { wallet, methods };
  }

  it("simulates, then returns signed bytes and their hash without broadcasting", async () => {
    const { wallet, methods } = signer();
    const events: string[] = [];
    const client = { call: jest.fn(async () => (events.push("simulate"), { data: undefined })) };
    const publication = { name, wallet: agentWallet, executionChainId: 8453, texts } as const;

    const signed = await prepareIdentityPublication({ client, signer: wallet, resolver, publication });
    events.push("signed");

    expect(events).toEqual(["simulate", "signed"]);
    expect(client.call).toHaveBeenCalledWith({
      account,
      to: resolver,
      data: encodeIdentityPublication(publication),
    });
    expect(signed.resolver).toBe(resolver);
    expect(signed.hash).toBe(keccak256(signed.serialized));
    const tx = parseTransaction(signed.serialized);
    expect(tx).toMatchObject({ chainId: 1, to: resolver, nonce: 7, data: encodeIdentityPublication(publication) });
    expect(await recoverTransactionAddress({ serializedTransaction: signed.serialized as never })).toBe(account.address);
    expect(methods).not.toContain("eth_sendRawTransaction");
  });

  it("signs nothing when the simulation reverts", async () => {
    const { wallet, methods } = signer();
    const client = { call: jest.fn().mockRejectedValue(new Error("execution reverted")) };
    await expect(
      prepareIdentityPublication({
        client,
        signer: wallet,
        resolver,
        publication: { name, wallet: agentWallet, executionChainId: 8453, texts },
      }),
    ).rejects.toThrow("execution reverted");
    expect(methods).toEqual([]);
  });
});

describe("reconcilePublication", () => {
  const hash = `0x${"1".repeat(64)}` as Hex;
  const serialized = "0xc0" as Hex;
  function client() {
    return {
      getTransactionReceipt: jest.fn().mockRejectedValue(new Error("not found")),
      sendRawTransaction: jest.fn(async () => hash),
      getTransaction: jest.fn().mockRejectedValue(new Error("not found")),
      waitForTransactionReceipt: jest.fn(async () => ({ status: "success" })),
    };
  }

  it("refuses to proceed without persisted signed bytes", async () => {
    const rpc = client();
    await expect(reconcilePublication({ client: rpc as never, publication: { hash } })).rejects.toThrow(
      "ENS_PUBLISHER_BUSY",
    );
    expect(rpc.sendRawTransaction).not.toHaveBeenCalled();
  });

  it("rebroadcasts the persisted bytes when there is no receipt, then waits for two confirmations", async () => {
    const rpc = client();
    await expect(reconcilePublication({ client: rpc as never, publication: { hash, serialized } })).resolves.toEqual({
      status: "success",
    });
    expect(rpc.sendRawTransaction).toHaveBeenCalledWith({ serializedTransaction: serialized });
    expect(rpc.waitForTransactionReceipt).toHaveBeenCalledWith({ hash, confirmations: 2, timeout: 45_000 });
  });

  it("does not rebroadcast a transaction that already has a receipt", async () => {
    const rpc = client();
    rpc.getTransactionReceipt.mockResolvedValue({ status: "reverted" });
    rpc.waitForTransactionReceipt.mockResolvedValue({ status: "reverted" });
    await expect(reconcilePublication({ client: rpc as never, publication: { hash, serialized } })).resolves.toEqual({
      status: "reverted",
    });
    expect(rpc.sendRawTransaction).not.toHaveBeenCalled();
  });

  it("tolerates a rejected rebroadcast of a transaction the network already knows", async () => {
    const rpc = client();
    rpc.sendRawTransaction.mockRejectedValue(new Error("already known"));
    rpc.getTransaction.mockResolvedValue({ hash });
    await expect(reconcilePublication({ client: rpc as never, publication: { hash, serialized } })).resolves.toEqual({
      status: "success",
    });
  });

  it("surfaces a rejected rebroadcast of an unknown transaction and keeps the bytes for retry", async () => {
    const rpc = client();
    const publication = { hash, serialized };
    rpc.sendRawTransaction.mockRejectedValue(new Error("nonce too low"));
    await expect(reconcilePublication({ client: rpc as never, publication })).rejects.toThrow("nonce too low");
    expect(publication).toEqual({ hash, serialized });
    expect(rpc.waitForTransactionReceipt).not.toHaveBeenCalled();
  });

  it("surfaces an unavailable confirmation so the caller can retry the same bytes", async () => {
    const rpc = client();
    rpc.waitForTransactionReceipt.mockRejectedValueOnce(new Error("RPC timeout"));
    await expect(reconcilePublication({ client: rpc as never, publication: { hash, serialized } })).rejects.toThrow(
      "RPC timeout",
    );
    await reconcilePublication({ client: rpc as never, publication: { hash, serialized } });
    expect(rpc.sendRawTransaction).toHaveBeenNthCalledWith(2, { serializedTransaction: serialized });
  });
});

describe("publishPlatformMcpRecord", () => {
  const origin = "https://p2einferno.com";
  function setup(observedResolver: string | null) {
    const hash = `0x${"9".repeat(64)}` as Hex;
    const client = {
      getEnsResolver: jest.fn(async () => observedResolver),
      waitForTransactionReceipt: jest.fn(async () => ({ status: "success" })),
    };
    const wallet = { account, writeContract: jest.fn(async () => hash) };
    return { hash, client, wallet };
  }

  it("publishes the parent's agent-endpoint[mcp] record on the configured resolver", async () => {
    const { hash, client, wallet } = setup(resolver);
    await expect(
      publishPlatformMcpRecord({ client: client as never, signer: wallet as never, resolver, origin }),
    ).resolves.toBe(hash);
    expect(client.getEnsResolver).toHaveBeenCalledWith({ name: "p2einferno.eth" });
    expect(wallet.writeContract).toHaveBeenCalledWith({
      account,
      chain: mainnet,
      address: resolver,
      abi: permissionedResolverAbi,
      functionName: "setText",
      args: [dnsEncodeName("p2einferno.eth"), "agent-endpoint[mcp]", "https://p2einferno.com/api/mcp"],
    });
    expect(client.waitForTransactionReceipt).toHaveBeenCalledWith({ hash, confirmations: 2 });
    expect(platformMcpEndpoint("https://p2einferno.com/")).toBe("https://p2einferno.com/api/mcp");
  });

  it("writes nothing when the parent uses another resolver", async () => {
    const { client, wallet } = setup("0x4444444444444444444444444444444444444444");
    await expect(
      publishPlatformMcpRecord({ client: client as never, signer: wallet as never, resolver, origin }),
    ).rejects.toThrow("ENS_RESOLVER_MISMATCH");
    expect(wallet.writeContract).not.toHaveBeenCalled();
  });
});
