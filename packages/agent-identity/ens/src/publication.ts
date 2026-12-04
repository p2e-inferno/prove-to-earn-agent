import {
  encodeFunctionData,
  keccak256,
  type Account,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
  type TransactionReceipt,
  type Transport,
  type WalletClient,
} from "viem";
import { mainnet } from "viem/chains";
import { toCoinType } from "viem/ens";
import { EnsIdentityError } from "./errors";
import { AGENT_ENS_PARENT, dnsEncodeName } from "./name";
import { permissionedResolverAbi, verifyResolver } from "./resolver";

export type PublicationSigner = WalletClient<Transport, Chain | undefined, Account>;

export interface SignedPublication {
  resolver: Address;
  serialized: Hex;
  hash: Hex;
}

export interface AgentIdentityMetadata {
  displayName: string;
  executionChainId: number;
  capabilities: readonly string[];
  profileUrl: string;
}

export function agentCapabilities(permissions: readonly string[]): string[] {
  return [
    ...(permissions.includes("quests.read") ? ["quest-discovery"] : []),
    ...(permissions.includes("quests.start") ? ["quest-execution"] : []),
  ];
}

// ENSIP-26 text records, in the order they are written.
export function agentIdentityTextRecords(
  metadata: AgentIdentityMetadata,
): Record<string, string> {
  const context = JSON.stringify({
    name: metadata.displayName,
    type: "economic-agent",
    executionChainId: metadata.executionChainId,
    custody: "self-managed",
    capabilities: metadata.capabilities,
    platform: "P2E Inferno",
  });
  return {
    description: `${metadata.displayName}, a self-managed P2E Inferno economic agent`,
    url: metadata.profileUrl,
    "agent-context": context,
    "agent-endpoint[web]": metadata.profileUrl,
  };
}

export interface IdentityPublication {
  name: string;
  wallet: Address;
  executionChainId: number;
  texts: Record<string, string>;
}

// One multicall, so the address and every text record land in a single transaction.
export function encodeIdentityPublication(publication: IdentityPublication): Hex {
  const dnsName = dnsEncodeName(publication.name);
  const calls = [
    encodeFunctionData({
      abi: permissionedResolverAbi,
      functionName: "setAddress",
      args: [dnsName, BigInt(toCoinType(publication.executionChainId)), publication.wallet],
    }),
    ...Object.entries(publication.texts).map(([key, value]) =>
      encodeFunctionData({
        abi: permissionedResolverAbi,
        functionName: "setText",
        args: [dnsName, key, value],
      }),
    ),
  ];
  return encodeFunctionData({
    abi: permissionedResolverAbi,
    functionName: "multicall",
    args: [calls],
  });
}

// Signs without broadcasting so the caller can persist the bytes before anything reaches the network.
export async function prepareIdentityPublication({
  client,
  signer,
  resolver,
  publication,
}: {
  client: Pick<PublicClient, "call">;
  signer: PublicationSigner;
  resolver: Address;
  publication: IdentityPublication;
}): Promise<SignedPublication> {
  const data = encodeIdentityPublication(publication);
  await client.call({ account: signer.account, to: resolver, data });
  const prepared = await signer.prepareTransactionRequest({
    account: signer.account,
    chain: mainnet,
    to: resolver,
    data,
  });
  const serialized = await signer.signTransaction({
    ...prepared,
    account: signer.account,
    chain: mainnet,
  } as Parameters<PublicationSigner["signTransaction"]>[0]);
  return { resolver, serialized, hash: keccak256(serialized) };
}

// Rebroadcasts the persisted bytes only when no receipt exists, so the same transaction is never re-signed.
export async function reconcilePublication({
  client,
  publication,
  confirmations = 2,
  timeout = 45_000,
}: {
  client: Pick<
    PublicClient,
    "getTransaction" | "getTransactionReceipt" | "sendRawTransaction" | "waitForTransactionReceipt"
  >;
  publication: { hash?: Hex; serialized?: Hex };
  confirmations?: number;
  timeout?: number;
}): Promise<TransactionReceipt> {
  const { hash, serialized } = publication;
  if (!hash || !serialized) throw new EnsIdentityError("ENS_PUBLISHER_BUSY");
  const receipt = await client.getTransactionReceipt({ hash }).catch(() => null);
  if (!receipt) {
    await client
      .sendRawTransaction({ serializedTransaction: serialized })
      .catch(async (error) => {
        if (!(await client.getTransaction({ hash }).catch(() => null))) throw error;
      });
  }
  return client.waitForTransactionReceipt({ hash, confirmations, timeout });
}

export function platformMcpEndpoint(origin: string): string {
  return `${new URL(origin).origin}/api/mcp`;
}

export async function publishPlatformMcpRecord({
  client,
  signer,
  resolver,
  origin,
  parentName = AGENT_ENS_PARENT,
}: {
  client: Pick<PublicClient, "getEnsResolver" | "waitForTransactionReceipt">;
  signer: PublicationSigner;
  resolver: Address;
  origin: string;
  parentName?: string;
}): Promise<Hex> {
  await verifyResolver({ client, name: parentName, resolver });
  const hash = await signer.writeContract({
    account: signer.account,
    chain: mainnet,
    address: resolver,
    abi: permissionedResolverAbi,
    functionName: "setText",
    args: [dnsEncodeName(parentName), "agent-endpoint[mcp]", platformMcpEndpoint(origin)],
  });
  await client.waitForTransactionReceipt({ hash, confirmations: 2 });
  return hash;
}
