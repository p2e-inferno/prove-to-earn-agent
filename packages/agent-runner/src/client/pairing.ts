// The model never sees the pairing payload: it is validated and signed deterministically.
import {
  AGENT_GRANT_V2_DOMAIN_NAME,
  AGENT_GRANT_V2_DOMAIN_VERSION,
  AGENT_GRANT_V2_EIP712_DOMAIN_TYPE,
  AGENT_GRANT_V2_PRIMARY_TYPE,
  AGENT_GRANT_V2_TYPES,
  agentGrantPairingV2Schema,
  agentRegistrationResultSchema,
  type AgentGrantPairingV2,
  type AgentRegistrationResult,
} from "@p2e/agent-contracts";
import type { AgentWallet } from "../wallet";

export type { AgentGrantPairingV2, AgentRegistrationResult };

export type PairingErrorCode =
  | "PAYLOAD_INVALID"
  | "TYPES_MISMATCH"
  | "PRIMARY_TYPE_MISMATCH"
  | "DOMAIN_MISMATCH"
  | "CHAIN_MISMATCH"
  | "CHAIN_UNSUPPORTED"
  | "WALLET_MISMATCH"
  | "AUDIENCE_MISMATCH"
  | "NONCE_MISMATCH"
  | "GRANT_MESSAGE_MISMATCH"
  | "GRANT_EXPIRED"
  | "GATEWAY_UNREACHABLE"
  | "REDIRECT_REFUSED"
  | "RESPONSE_INVALID"
  | "REGISTRATION_FAILED"
  | "NONCE_INVALID"
  | "GRANT_VERSION_UNSUPPORTED"
  | "GRANT_INVALID"
  | "SIGNATURE_INVALID"
  | "REWARD_WALLET_NOT_OWNED"
  | "AGENT_ALREADY_REGISTERED"
  | "AGENT_CAPACITY_REACHED"
  | "ENS_NAME_UNAVAILABLE"
  | "REGISTRATION_DISABLED"
  | (string & {});

export class PairingError extends Error {
  readonly code: PairingErrorCode;
  readonly status?: number;
  readonly retryable: boolean;

  constructor(
    code: PairingErrorCode,
    message: string,
    options: { status?: number; retryable?: boolean } = {},
  ) {
    super(message);
    this.name = "PairingError";
    this.code = code;
    this.status = options.status;
    this.retryable = options.retryable ?? false;
  }
}

export interface ValidatePairingOptions {
  localAddress: string;
  trustedOrigin: string;
  supportedChainIds: readonly number[];
  now?: Date;
}

export function parsePairingPayload(text: string): AgentGrantPairingV2 {
  let raw: unknown;
  try {
    raw = JSON.parse(text.trim());
  } catch {
    throw new PairingError(
      "PAYLOAD_INVALID",
      "Pairing payload is not valid JSON. Copy the entire block from the website.",
    );
  }
  if (
    raw &&
    typeof raw === "object" &&
    "data" in raw &&
    !("typedData" in raw)
  ) {
    const envelope = raw as { ok?: unknown; data: unknown };
    if (envelope.ok === false) {
      throw new PairingError(
        "PAYLOAD_INVALID",
        "Pasted JSON is an error response, not a pairing grant.",
      );
    }
    raw = envelope.data;
  }
  const parsed = agentGrantPairingV2Schema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.join(".") || "payload";
    throw new PairingError(
      "PAYLOAD_INVALID",
      `Pairing payload is malformed at ${where}: ${issue?.message ?? "invalid"}.`,
    );
  }
  return parsed.data;
}

// isDeepStrictEqual also compares prototypes, which differ inside jest's sandbox.
function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, i) => jsonEqual(item, b[i]))
    );
  }
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  return (
    aKeys.length === bKeys.length &&
    aKeys.every(
      (key) =>
        Object.prototype.hasOwnProperty.call(b, key) &&
        jsonEqual(
          (a as Record<string, unknown>)[key],
          (b as Record<string, unknown>)[key],
        ),
    )
  );
}

function fail(code: PairingErrorCode, message: string): never {
  throw new PairingError(code, message);
}

function originOf(value: string): string | null {
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

// Only the exact AgentGrant v2 struct for this wallet, chain and origin may be signed.
export function validatePairing(
  payload: AgentGrantPairingV2,
  options: ValidatePairingOptions,
): void {
  const { typedData, grant } = payload;
  const { message, domain } = typedData;

  const { EIP712Domain, ...structTypes } = typedData.types;
  if (!jsonEqual(structTypes, AGENT_GRANT_V2_TYPES)) {
    fail(
      "TYPES_MISMATCH",
      "Grant types are not the AgentGrant v2 struct; refusing to sign.",
    );
  }
  if (
    EIP712Domain !== undefined &&
    !jsonEqual(EIP712Domain, AGENT_GRANT_V2_EIP712_DOMAIN_TYPE)
  ) {
    fail(
      "TYPES_MISMATCH",
      "Grant declares a non-standard EIP712Domain type; refusing to sign.",
    );
  }

  if (typedData.primaryType !== AGENT_GRANT_V2_PRIMARY_TYPE) {
    fail(
      "PRIMARY_TYPE_MISMATCH",
      `Grant primaryType must be ${AGENT_GRANT_V2_PRIMARY_TYPE}, got ${String(typedData.primaryType)}.`,
    );
  }

  const domainKeys = Object.keys(domain).sort();
  if (
    !jsonEqual(domainKeys, ["chainId", "name", "version"]) ||
    domain.name !== AGENT_GRANT_V2_DOMAIN_NAME ||
    domain.version !== AGENT_GRANT_V2_DOMAIN_VERSION ||
    typeof domain.chainId !== "number" ||
    !Number.isInteger(domain.chainId)
  ) {
    fail(
      "DOMAIN_MISMATCH",
      `Grant domain must be exactly {name: "${AGENT_GRANT_V2_DOMAIN_NAME}", version: "${AGENT_GRANT_V2_DOMAIN_VERSION}", chainId}; got ${JSON.stringify(domain)}.`,
    );
  }

  if (message.chainId !== domain.chainId) {
    fail(
      "CHAIN_MISMATCH",
      `Grant message chainId ${message.chainId} does not match domain chainId ${String(domain.chainId)}.`,
    );
  }
  if (!options.supportedChainIds.includes(message.chainId)) {
    fail(
      "CHAIN_UNSUPPORTED",
      `Grant is for chain ${message.chainId}; this client supports ${options.supportedChainIds.join(", ")}.`,
    );
  }

  if (message.agentWallet.toLowerCase() !== options.localAddress.toLowerCase()) {
    fail(
      "WALLET_MISMATCH",
      `Grant is for agent wallet ${message.agentWallet}, but this terminal's wallet is ${options.localAddress}.`,
    );
  }

  const trusted = originOf(options.trustedOrigin);
  const audience = originOf(message.audience);
  if (!trusted || audience !== trusted) {
    fail(
      "AUDIENCE_MISMATCH",
      `Grant audience ${message.audience} is not the trusted website ${options.trustedOrigin}.`,
    );
  }

  if (message.nonce !== payload.nonce) {
    fail("NONCE_MISMATCH", "Grant nonce does not match the signed message nonce.");
  }

  if (!jsonEqual(grant, message)) {
    fail(
      "GRANT_MESSAGE_MISMATCH",
      "Displayed grant differs from the typed data that would be signed.",
    );
  }

  const nowMs = (options.now ?? new Date()).getTime();
  const payloadExpiryMs = Date.parse(payload.expiresAt);
  if (message.expiresAt * 1000 <= nowMs || !(payloadExpiryMs > nowMs)) {
    fail(
      "GRANT_EXPIRED",
      "This pairing grant has expired. Create a new one on the website.",
    );
  }
}

function templatesLine(message: AgentGrantPairingV2["typedData"]["message"]) {
  switch (message.templateScope) {
    case "all":
      return "Quest templates: all";
    case "none":
      return "Quest templates: none (no execution access)";
    default:
      return `Quest templates (${message.templateScope}): ${message.templateIds || "(none)"}`;
  }
}

export function describePairing(payload: AgentGrantPairingV2): string[] {
  const m = payload.typedData.message;
  const capabilities = m.capabilities
    .split(",")
    .map((c) => c.trim())
    .filter(Boolean);
  return [
    `Agent name:     ${m.displayName}`,
    `ENS name:       ${m.ensName || "(none)"}`,
    `Agent wallet:   ${m.agentWallet}`,
    `Reward wallet:  ${m.rewardWallet}`,
    `Capabilities:   ${capabilities.length ? capabilities.join(", ") : "(none)"}`,
    templatesLine(m),
    `Website:        ${m.audience}`,
    `Chain:          ${m.chainId}`,
    `Expires:        ${new Date(m.expiresAt * 1000).toISOString()}`,
  ];
}

export interface CompletePairingInput {
  wallet: Pick<AgentWallet, "address" | "signTypedData">;
  gatewayBaseUrl: string;
  payload: AgentGrantPairingV2;
  fetchImpl?: typeof fetch;
}

// Signs the typed data verbatim: validate it and get the owner's confirmation first.
export async function completePairing({
  wallet,
  gatewayBaseUrl,
  payload,
  fetchImpl = fetch,
}: CompletePairingInput): Promise<AgentRegistrationResult> {
  const { domain, types, primaryType, message } = payload.typedData;
  if (message.agentWallet.toLowerCase() !== wallet.address.toLowerCase()) {
    throw new PairingError(
      "WALLET_MISMATCH",
      `Grant is for agent wallet ${message.agentWallet}, not ${wallet.address}.`,
    );
  }

  const agentSignature = await wallet.signTypedData({
    domain,
    types,
    primaryType,
    message,
  });

  const url = `${gatewayBaseUrl.replace(/\/+$/, "")}/api/agent/v1/register`;
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        nonce: payload.nonce,
        agentSignature,
        label: message.displayName,
      }),
      redirect: "manual",
    });
  } catch (error) {
    throw new PairingError(
      "GATEWAY_UNREACHABLE",
      `Could not reach ${url}: ${error instanceof Error ? error.message : String(error)}`,
      { retryable: true },
    );
  }

  if (
    response.type === "opaqueredirect" ||
    (response.status >= 300 && response.status < 400)
  ) {
    throw new PairingError(
      "REDIRECT_REFUSED",
      `Registration endpoint redirected (HTTP ${response.status}); refusing to follow.`,
      { status: response.status },
    );
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    body = undefined;
  }
  const envelope = (body && typeof body === "object" ? body : {}) as {
    ok?: unknown;
    data?: unknown;
    code?: unknown;
    message?: unknown;
    retryable?: unknown;
  };

  if (!response.ok || envelope.ok !== true) {
    const code =
      typeof envelope.code === "string" ? envelope.code : "REGISTRATION_FAILED";
    const text =
      typeof envelope.message === "string"
        ? envelope.message
        : `Registration failed with HTTP ${response.status}.`;
    throw new PairingError(code, text, {
      status: response.status,
      retryable:
        envelope.retryable === true ||
        response.status === 429 ||
        response.status === 503,
    });
  }

  const parsed = agentRegistrationResultSchema.safeParse(envelope.data);
  if (!parsed.success) {
    throw new PairingError(
      "RESPONSE_INVALID",
      "Registration succeeded but the response was not in the expected shape.",
      { status: response.status },
    );
  }
  return parsed.data;
}

export function pairingNextSteps(
  result: AgentRegistrationResult,
  gatewayBaseUrl: string,
): string[] {
  const site = gatewayBaseUrl.replace(/\/+$/, "");
  const lines = [
    `Agent registered: ${result.agentId} (status: ${result.status}).`,
    `Next: open ${site} in your browser, signed in as the owner, and complete agent authorization (set the policy and activate it).`,
    "The agent cannot run quests until that authorization is active.",
  ];
  if (result.ensName) {
    lines.push(
      result.ensStatus === "ready"
        ? `ENS name ${result.ensName} is published.`
        : `ENS name ${result.ensName} is reserved; publication is ${result.ensStatus ?? "pending"} and may complete later. Until then it is not a verified identity.`,
    );
  }
  return lines;
}
