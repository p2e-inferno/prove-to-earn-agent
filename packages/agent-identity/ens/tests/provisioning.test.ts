// Replays the platform's provisioning scenarios against the package, with persistence held in memory.
import type { Address, Hex } from "viem";
import {
  EnsIdentityError,
  agentCapabilities,
  agentIdentityTextRecords,
  agentProfileUrl,
  assertNameAvailable,
  prepareIdentityPublication,
  reconcilePublication,
  verifyPublishedIdentity,
  verifyResolver,
} from "../src";

type Publication = { hash?: Hex; serialized?: Hex; resolver?: Address; errorCode?: string; reverted?: boolean };
type Row = { id: string; status: string; ensStatus: string; publication: Publication };

const resolver = "0x3333333333333333333333333333333333333333" as Address;
const agent = {
  id: "agent",
  displayName: "Ember",
  ensName: "ember.p2einferno.eth",
  agentWallet: "0x1111111111111111111111111111111111111111" as Address,
  rewardWallet: "0x2222222222222222222222222222222222222222",
  executionChainId: 8453,
};
const events: string[] = [];
let rows: Record<string, Row>;
const client = {
  getEnsResolver: jest.fn(),
  readContract: jest.fn(),
  call: jest.fn(),
  getEnsAddress: jest.fn(),
  getEnsText: jest.fn(),
  getTransactionReceipt: jest.fn(),
  waitForTransactionReceipt: jest.fn(),
  sendRawTransaction: jest.fn(),
  getTransaction: jest.fn(),
};
const signer = {
  account: { address: resolver, type: "json-rpc" },
  prepareTransactionRequest: jest.fn(),
  signTransaction: jest.fn(),
};

function save(id: string, ensStatus: string, publication: Publication) {
  rows[id] = { ...rows[id], ensStatus, publication };
  events.push(ensStatus);
}

// The platform's ordering: persistence, lifecycle and retry policy stay outside the package.
async function provision(id: string) {
  const row = rows[id];
  if (row.status === "revoked") return { outcome: "ignored" };
  if (row.ensStatus === "ready") return { outcome: "ready" };
  let publication = row.publication;
  try {
    await verifyResolver({ client, name: agent.ensName, resolver });
    if (publication.reverted && publication.hash) {
      const confirmed = await client.waitForTransactionReceipt({ hash: publication.hash });
      publication = confirmed.status === "reverted" ? { resolver } : { ...publication, reverted: false };
    }
    if (!publication.serialized || !publication.hash) {
      await assertNameAvailable({ client, name: agent.ensName, resolver });
      for (const other of Object.values(rows)) {
        if (other.id !== id && ["pending", "publishing", "failed"].includes(other.ensStatus) && other.publication.serialized)
          await reconcilePublication({ client, publication: other.publication });
      }
      const profileUrl = agentProfileUrl("https://p2einferno.com", agent.ensName);
      publication = await prepareIdentityPublication({
        client,
        signer: signer as never,
        resolver,
        publication: {
          name: agent.ensName,
          wallet: agent.agentWallet,
          executionChainId: agent.executionChainId,
          texts: agentIdentityTextRecords({
            displayName: agent.displayName,
            executionChainId: agent.executionChainId,
            capabilities: agentCapabilities(["quests.read"]),
            profileUrl,
          }),
        },
      });
      save(id, "publishing", publication);
    }
    const receipt = await reconcilePublication({ client, publication });
    if (receipt.status !== "success") {
      publication = { ...publication, reverted: true };
      throw new Error("ENS_TRANSACTION_REVERTED");
    }
    await verifyPublishedIdentity({
      client,
      name: agent.ensName,
      executionChainId: agent.executionChainId,
      wallet: agent.agentWallet,
    });
    save(id, "ready", publication);
    return { outcome: "ready" };
  } catch (error) {
    const code =
      error instanceof Error && /^ENS_[A-Z_]+$/.test(error.message) ? error.message : "ENS_PUBLICATION_FAILED";
    const recoverable = ["ENS_PUBLICATION_FAILED", "ENS_METADATA_UNAVAILABLE", "ENS_PUBLISHER_BUSY"].includes(code);
    save(id, recoverable ? (publication.serialized ? "publishing" : "pending") : "failed", { ...publication, errorCode: code });
    if (recoverable) throw new Error(code);
    return { outcome: "failed", errorCode: code };
  }
}

beforeEach(() => {
  jest.clearAllMocks();
  events.length = 0;
  rows = { agent: { id: "agent", status: "ready", ensStatus: "pending", publication: {} } };
  client.getEnsResolver.mockResolvedValue(resolver);
  client.readContract.mockResolvedValue(0n);
  client.call.mockResolvedValue({});
  signer.prepareTransactionRequest.mockResolvedValue({});
  signer.signTransaction.mockResolvedValue("0xc0");
  client.getTransactionReceipt.mockRejectedValue(new Error("pending"));
  client.sendRawTransaction.mockImplementation(async () => (events.push("broadcast"), "0xhash"));
  client.getTransaction.mockRejectedValue(new Error("not found"));
  client.waitForTransactionReceipt.mockResolvedValue({ status: "success" });
  client.getEnsAddress.mockResolvedValue(agent.agentWallet);
  client.getEnsText.mockImplementation(async ({ key }: { key: string }) =>
    key === "agent-context" ? "{}" : "https://example.com/agent",
  );
});

it("lets the caller persist the signed publication before broadcasting and verifies resolution before ready", async () => {
  expect((await provision("agent")).outcome).toBe("ready");
  expect(events).toEqual(["publishing", "broadcast", "ready"]);
});

it("refuses to overwrite a pre-existing name record", async () => {
  client.readContract.mockResolvedValue(1n);
  await expect(provision("agent")).resolves.toEqual({ outcome: "failed", errorCode: "ENS_NAME_UNAVAILABLE" });
  expect(client.sendRawTransaction).not.toHaveBeenCalled();
});

it("refuses a name whose resolver is not the configured one", async () => {
  client.getEnsResolver.mockResolvedValue("0x4444444444444444444444444444444444444444");
  await expect(provision("agent")).resolves.toEqual({ outcome: "failed", errorCode: "ENS_RESOLVER_MISMATCH" });
  expect(signer.signTransaction).not.toHaveBeenCalled();
});

it("reuses the persisted signed transaction when a receipt or broadcast was interrupted", async () => {
  rows.agent.publication = { resolver, hash: `0x${"1".repeat(64)}`, serialized: "0xc0" };
  await provision("agent");
  expect(signer.signTransaction).not.toHaveBeenCalled();
  expect(client.sendRawTransaction).toHaveBeenCalledWith({ serializedTransaction: "0xc0" });
});

it("detects a wallet mismatch without touching registered wallets", async () => {
  client.getEnsAddress.mockResolvedValue(agent.rewardWallet);
  await expect(provision("agent")).resolves.toEqual({ outcome: "failed", errorCode: "ENS_WALLET_MISMATCH" });
  expect(events.at(-1)).toBe("failed");
});

it("keeps a recoverable transaction persisted for the next retry", async () => {
  client.waitForTransactionReceipt.mockRejectedValue(new Error("RPC timeout"));
  await expect(provision("agent")).rejects.toThrow("ENS_PUBLICATION_FAILED");
  expect(events).toEqual(["publishing", "broadcast", "publishing"]);
  expect(rows.agent.publication).toMatchObject({ serialized: "0xc0", hash: expect.any(String) });
});

it("keeps unreadable metadata recoverable", async () => {
  client.getEnsText.mockResolvedValue(null);
  await expect(provision("agent")).rejects.toThrow(new EnsIdentityError("ENS_METADATA_UNAVAILABLE").message);
  expect(events.at(-1)).toBe("publishing");
});

it("does not sign a competing nonce while another persisted publication is unresolved", async () => {
  rows.other = { id: "other", status: "ready", ensStatus: "publishing", publication: { hash: `0x${"2".repeat(64)}`, serialized: "0xc0" } };
  client.waitForTransactionReceipt.mockRejectedValue(new Error("still pending"));
  await expect(provision("agent")).rejects.toThrow("ENS_PUBLICATION_FAILED");
  expect(signer.signTransaction).not.toHaveBeenCalled();
  expect(events).toEqual(["broadcast", "pending"]);
});

it.each(["failed", "revoked"])(
  "reconciles a %s agent's unresolved publication before signing for another agent, without changing it",
  async (lifecycle) => {
    const signed = { resolver, hash: `0x${"2".repeat(64)}` as Hex, serialized: "0xc1" as Hex };
    rows.previous = { id: "previous", status: lifecycle === "revoked" ? "revoked" : "ready", ensStatus: "failed", publication: signed };
    const previous = structuredClone(rows.previous);
    client.sendRawTransaction.mockImplementation(async ({ serializedTransaction }: { serializedTransaction: string }) => {
      events.push(serializedTransaction === signed.serialized ? "rebroadcast-previous" : "broadcast-next");
      return "0xhash";
    });
    client.waitForTransactionReceipt.mockImplementation(async ({ hash }: { hash: string }) => {
      if (hash === signed.hash) events.push("confirmed-previous");
      return { status: "success" };
    });
    signer.signTransaction.mockImplementation(async () => (events.push("sign-next"), "0xc0"));

    expect((await provision("agent")).outcome).toBe("ready");
    expect(events).toEqual(["rebroadcast-previous", "confirmed-previous", "sign-next", "publishing", "broadcast-next", "ready"]);
    expect(rows.previous).toEqual(previous);
  },
);

it("retains a reverted transaction for review and only replaces it on recovery", async () => {
  client.waitForTransactionReceipt.mockResolvedValueOnce({ status: "reverted" });
  expect((await provision("agent")).outcome).toBe("failed");
  expect(rows.agent.publication).toMatchObject({ reverted: true, serialized: "0xc0" });
  signer.signTransaction.mockClear();
  client.waitForTransactionReceipt.mockResolvedValueOnce({ status: "reverted" });
  expect((await provision("agent")).outcome).toBe("ready");
  expect(signer.signTransaction).toHaveBeenCalledTimes(1);
});
