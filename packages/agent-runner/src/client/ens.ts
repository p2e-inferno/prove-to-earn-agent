// viem resolves via the Universal Resolver with CCIP-Read (https://docs.ens.domains/web/ensv2-readiness/).
import { createPublicClient, http, type PublicClient } from "viem";
import { mainnet } from "viem/chains";
import { normalize, toCoinType } from "viem/ens";

export const P2E_ENS_PARENT = "p2einferno.eth";
export const DEFAULT_TRUSTED_ORIGIN = "https://p2einferno.com";

export type EnsReader = Pick<PublicClient, "getEnsAddress" | "getEnsText">;

export type IdentityStatus =
  | "verified"
  | "mismatch"
  | "unresolved"
  | "pending"
  | "unavailable";

export interface AgentIdentityRecords {
  description: string | null;
  url: string | null;
  web: string | null;
  // Parsed JSON when the record is valid JSON, otherwise the raw text.
  context: unknown;
}

export interface AgentIdentity {
  ensName: string | null;
  status: IdentityStatus;
  resolvedAddress: string | null;
  coinType: bigint | null;
  executionChainId: number;
  records: AgentIdentityRecords;
  profileUrl: string | null;
  problems: string[];
}

const TEXT_KEYS = {
  description: "description",
  url: "url",
  web: "agent-endpoint[web]",
  context: "agent-context",
} as const;

const EMPTY_RECORDS: AgentIdentityRecords = {
  description: null,
  url: null,
  web: null,
  context: null,
};

// ENS always resolves from L1, whatever the execution chain.
export function createEnsClient({
  rpcUrl,
}: { rpcUrl?: string } = {}): PublicClient {
  return createPublicClient({
    chain: mainnet,
    transport: http(rpcUrl || process.env.ENS_RPC_URL || undefined),
  }) as PublicClient;
}

function errorMessage(error: unknown): string {
  if (error && typeof error === "object" && "shortMessage" in error) {
    const short = (error as { shortMessage?: unknown }).shortMessage;
    if (typeof short === "string" && short) return short;
  }
  return error instanceof Error ? error.message : String(error);
}

function parseContext(raw: string | null): unknown {
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function httpUrlOrNull(value: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:"
      ? url.href
      : null;
  } catch {
    return null;
  }
}

function sameAddress(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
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
  const base = {
    ensName: ensName || null,
    resolvedAddress: null,
    coinType: null,
    executionChainId,
    records: { ...EMPTY_RECORDS },
    profileUrl: null,
  };

  // Provisioning is asynchronous on the backend; never block quests on it.
  if (!ensName) return { ...base, status: "pending", problems: [] };

  let name: string;
  let coinType: bigint;
  try {
    name = normalize(ensName);
  } catch (error) {
    return {
      ...base,
      status: "unresolved",
      problems: [`ENS name "${ensName}" is not valid: ${errorMessage(error)}`],
    };
  }
  try {
    coinType = toCoinType(executionChainId);
  } catch (error) {
    return {
      ...base,
      ensName: name,
      status: "unresolved",
      problems: [
        `Execution chain ${executionChainId} has no ENS coin type: ${errorMessage(error)}`,
      ],
    };
  }

  const keys = Object.keys(TEXT_KEYS) as Array<keyof typeof TEXT_KEYS>;
  const [addressResult, ...textResults] = await Promise.allSettled([
    client.getEnsAddress({ name, coinType }),
    ...keys.map((key) => client.getEnsText({ name, key: TEXT_KEYS[key] })),
  ]);

  const problems: string[] = [];
  const text: Record<string, string | null> = {};
  keys.forEach((key, index) => {
    const result = textResults[index];
    if (result.status === "fulfilled") {
      text[key] = (result.value as string | null) || null;
    } else {
      text[key] = null;
      problems.push(
        `Could not read "${TEXT_KEYS[key]}": ${errorMessage(result.reason)}`,
      );
    }
  });
  const records: AgentIdentityRecords = {
    description: text.description,
    url: text.url,
    web: text.web,
    context: parseContext(text.context),
  };
  const common = {
    ...base,
    ensName: name,
    coinType,
    records,
    profileUrl: httpUrlOrNull(text.web),
  };

  if (addressResult.status === "rejected") {
    return {
      ...common,
      status: "unavailable",
      problems: [
        `ENS lookup failed: ${errorMessage(addressResult.reason)}`,
        ...problems,
      ],
    };
  }

  const resolvedAddress = (addressResult.value as string | null) || null;
  if (!resolvedAddress) {
    return {
      ...common,
      status: "unresolved",
      problems: [
        `${name} has no address record for chain ${executionChainId} (coinType ${coinType})`,
        ...problems,
      ],
    };
  }

  const wallets: Array<[string, string | null | undefined]> = [
    ["registered execution wallet", registeredWallet],
    ["local signing wallet", localWallet],
  ];
  const walletProblems: string[] = [];
  for (const [label, wallet] of wallets) {
    if (!wallet) {
      walletProblems.push(`No ${label} to compare with ${resolvedAddress}`);
    } else if (!sameAddress(wallet, resolvedAddress)) {
      walletProblems.push(
        `${name} resolves to ${resolvedAddress} but the ${label} is ${wallet}`,
      );
    }
  }
  const mismatch = walletProblems.length > 0;
  if (mismatch) {
    walletProblems.push(
      "Wallet was NOT rebound. Fix the registration or the local key, then restart.",
    );
  }

  return {
    ...common,
    status: mismatch ? "mismatch" : "verified",
    resolvedAddress,
    problems: [...walletProblems, ...problems],
  };
}

export type McpDiscovery =
  | { url: string; record: string; reason: null }
  | { url: null; record: string | null; reason: string };

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

// Credentials only go to the trusted origin, so a record pointing elsewhere is ignored.
export async function discoverMcpEndpoint({
  client,
  parentName = P2E_ENS_PARENT,
  trustedOrigin = DEFAULT_TRUSTED_ORIGIN,
}: {
  client: EnsReader;
  parentName?: string;
  trustedOrigin?: string;
}): Promise<McpDiscovery> {
  let trusted: string;
  try {
    trusted = new URL(trustedOrigin).origin;
  } catch {
    return {
      url: null,
      record: null,
      reason: `Trusted origin "${trustedOrigin}" is not a valid URL`,
    };
  }

  let record: string | null;
  try {
    record = (await client.getEnsText({
      name: normalize(parentName),
      key: "agent-endpoint[mcp]",
    })) as string | null;
  } catch (error) {
    return {
      url: null,
      record: null,
      reason: `ENS lookup failed: ${errorMessage(error)}`,
    };
  }
  if (!record) {
    return {
      url: null,
      record: null,
      reason: `${parentName} has no agent-endpoint[mcp] record`,
    };
  }

  let url: URL;
  try {
    url = new URL(record);
  } catch {
    return { url: null, record, reason: "Record is not a valid URL" };
  }
  const secure =
    url.protocol === "https:" ||
    (url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname));
  if (!secure) {
    return {
      url: null,
      record,
      reason: `Refusing ${url.protocol} endpoint (https required outside localhost)`,
    };
  }
  if (url.origin !== trusted) {
    return {
      url: null,
      record,
      reason: `Endpoint origin ${url.origin} is not the trusted origin ${trusted}`,
    };
  }
  return { url: url.href, record, reason: null };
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
