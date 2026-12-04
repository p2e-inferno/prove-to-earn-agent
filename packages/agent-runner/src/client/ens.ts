import {
  resolveAgentIdentity as resolveIdentity,
  type AgentIdentity,
  type EnsReader,
  type IdentityStatus,
} from "@p2e/agent-identity/ens";
import { getClientRpcUrls, ETHEREUM_MAINNET_CHAIN_ID } from "@vendor/blockchain/rpc-config";
import { createPublicClient, http, type PublicClient } from "viem";
import { mainnet } from "viem/chains";

export { discoverMcpEndpoint, type AgentIdentity, type EnsReader } from "@p2e/agent-identity/ens";

// ENS always resolves from L1, whatever the execution chain.
// Without a provider key, viem's public mainnet RPC serves the reads.
export function createEnsClient(): PublicClient {
  return createPublicClient({
    chain: mainnet,
    transport: http(getClientRpcUrls(ETHEREUM_MAINNET_CHAIN_ID)[0]),
  }) as PublicClient;
}

export async function resolveAgentIdentity({
  client,
  ensName,
  executionChainId,
  registeredWallet,
  localWallet,
}: {
  client: EnsReader;
  ensName: string | null | undefined;
  executionChainId: number;
  registeredWallet: string | null | undefined;
  localWallet: string | null | undefined;
}): Promise<AgentIdentity> {
  const identity = await resolveIdentity({
    client,
    ensName,
    executionChainId,
    wallets: {
      "registered execution wallet": registeredWallet,
      "local signing wallet": localWallet,
    },
  });
  return identity.status === "mismatch"
    ? {
        ...identity,
        problems: [
          ...identity.problems,
          "Wallet was NOT rebound. Fix the registration or the local key, then restart.",
        ],
      }
    : identity;
}

const STATUS_LABEL: Record<IdentityStatus, string> = {
  verified: "verified",
  mismatch: "MISMATCH",
  unresolved: "unresolved",
  pending: "pending provisioning",
  unavailable: "unavailable",
};

export function formatIdentity(result: AgentIdentity): string[] {
  if (result.status === "pending") {
    return [
      "ENS identity: pending provisioning (quests can still run)",
      ...result.problems.map((problem) => `  - ${problem}`),
    ];
  }
  const lines = [
    `ENS identity: ${result.ensName} [${STATUS_LABEL[result.status]}]`,
  ];
  if (result.resolvedAddress) {
    lines.push(
      `  address (chain ${result.executionChainId}): ${result.resolvedAddress}`,
    );
  }
  if (result.profileUrl) lines.push(`  profile: ${result.profileUrl}`);
  if (result.status === "unavailable") {
    lines.push("  ENS could not be checked right now; quests can still run");
  }
  for (const problem of result.problems) lines.push(`  - ${problem}`);
  return lines;
}
