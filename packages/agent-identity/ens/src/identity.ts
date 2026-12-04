// viem resolves via the Universal Resolver with CCIP-Read (https://docs.ens.domains/web/ensv2-readiness/).
import type { PublicClient } from "viem";
import { normalize, toCoinType } from "viem/ens";
import { EnsIdentityError } from "./errors";
import { ENS_IDENTITY_CHAIN_ID } from "./resolver";

export type EnsReader = Pick<PublicClient, "getEnsAddress" | "getEnsText">;

const TEXT_KEYS = {
  description: "description",
  url: "url",
  web: "agent-endpoint[web]",
  context: "agent-context",
} as const;
type TextRecord = keyof typeof TEXT_KEYS;

export interface AgentEnsRecords {
  name: string;
  coinType: bigint;
  identityChainId: typeof ENS_IDENTITY_CHAIN_ID;
  wallet: string | null;
  // Raw text values; null when the record is empty or its read failed.
  records: Record<TextRecord, string | null>;
  failures: Array<{ record: string; error: unknown }>;
  observedAt: string;
}

// Throws only for an invalid name or chain; RPC failures are reported per record.
export async function readAgentEnsRecords({
  client,
  name,
  executionChainId,
}: {
  client: EnsReader;
  name: string;
  executionChainId: number;
}): Promise<AgentEnsRecords> {
  const normalized = normalize(name);
  const coinType = toCoinType(executionChainId);
  const keys = Object.keys(TEXT_KEYS) as TextRecord[];
  const [address, ...texts] = await Promise.allSettled([
    client.getEnsAddress({ name: normalized, coinType }),
    ...keys.map((key) => client.getEnsText({ name: normalized, key: TEXT_KEYS[key] })),
  ]);
  const failures: AgentEnsRecords["failures"] = [];
  if (address.status === "rejected") failures.push({ record: "addr", error: address.reason });
  const records = {} as AgentEnsRecords["records"];
  keys.forEach((key, index) => {
    const result = texts[index];
    if (result.status === "rejected") failures.push({ record: TEXT_KEYS[key], error: result.reason });
    records[key] = result.status === "fulfilled" ? (result.value as string | null) || null : null;
  });
  return {
    name: normalized,
    coinType,
    identityChainId: ENS_IDENTITY_CHAIN_ID,
    wallet: address.status === "fulfilled" ? (address.value as string | null) || null : null,
    records,
    failures,
    observedAt: new Date().toISOString(),
  };
}

// Confirms a publication landed: the execution-chain address matches and the metadata is readable.
export async function verifyPublishedIdentity({
  client,
  name,
  executionChainId,
  wallet,
}: {
  client: EnsReader;
  name: string;
  executionChainId: number;
  wallet: string;
}): Promise<AgentEnsRecords> {
  const resolved = await readAgentEnsRecords({ client, name, executionChainId });
  if (resolved.failures.length) throw resolved.failures[0].error;
  if (!resolved.wallet) throw new EnsIdentityError("ENS_METADATA_UNAVAILABLE");
  if (resolved.wallet.toLowerCase() !== wallet.toLowerCase())
    throw new EnsIdentityError("ENS_WALLET_MISMATCH");
  if (!resolved.records.context || !resolved.records.web)
    throw new EnsIdentityError("ENS_METADATA_UNAVAILABLE");
  return resolved;
}

export type IdentityStatus = "verified" | "mismatch" | "unresolved" | "pending" | "unavailable";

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

export function errorMessage(error: unknown): string {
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
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

// Never throws: an unprovisioned, unresolvable or unreachable identity is a status, not an error.
export async function resolveAgentIdentity({
  client,
  ensName,
  executionChainId,
  wallets = {},
}: {
  client: EnsReader;
  ensName: string | null | undefined;
  executionChainId: number;
  // Expected wallets by label, each compared with the resolved address.
  wallets?: Record<string, string | null | undefined>;
}): Promise<AgentIdentity> {
  const base = {
    ensName: ensName || null,
    resolvedAddress: null,
    coinType: null,
    executionChainId,
    records: { description: null, url: null, web: null, context: null },
    profileUrl: null,
  };
  if (!ensName) return { ...base, status: "pending", problems: [] };

  let name: string;
  try {
    name = normalize(ensName);
  } catch (error) {
    return {
      ...base,
      status: "unresolved",
      problems: [`ENS name "${ensName}" is not valid: ${errorMessage(error)}`],
    };
  }
  let resolved: AgentEnsRecords;
  try {
    resolved = await readAgentEnsRecords({ client, name, executionChainId });
  } catch (error) {
    return {
      ...base,
      ensName: name,
      status: "unresolved",
      problems: [`Execution chain ${executionChainId} has no ENS coin type: ${errorMessage(error)}`],
    };
  }

  const { coinType, records: raw } = resolved;
  const addressFailure = resolved.failures.find((failure) => failure.record === "addr");
  const problems = resolved.failures
    .filter((failure) => failure !== addressFailure)
    .map((failure) => `Could not read "${failure.record}": ${errorMessage(failure.error)}`);
  const common = {
    ...base,
    ensName: name,
    coinType,
    records: { ...raw, context: parseContext(raw.context) },
    profileUrl: httpUrlOrNull(raw.web),
  };

  if (addressFailure) {
    return {
      ...common,
      status: "unavailable",
      problems: [`ENS lookup failed: ${errorMessage(addressFailure.error)}`, ...problems],
    };
  }
  const resolvedAddress = resolved.wallet;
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

  const walletProblems: string[] = [];
  for (const [label, wallet] of Object.entries(wallets)) {
    if (!wallet) walletProblems.push(`No ${label} to compare with ${resolvedAddress}`);
    else if (wallet.toLowerCase() !== resolvedAddress.toLowerCase())
      walletProblems.push(`${name} resolves to ${resolvedAddress} but the ${label} is ${wallet}`);
  }
  return {
    ...common,
    status: walletProblems.length ? "mismatch" : "verified",
    resolvedAddress,
    problems: [...walletProblems, ...problems],
  };
}
