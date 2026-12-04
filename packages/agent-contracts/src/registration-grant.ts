import { z } from "zod";

/**
 * Registration grant v2: the EIP-712 struct the P2E Inferno website issues
 * when an owner pairs a self-custodial agent wallet. The terminal client
 * validates the copied payload against these constants and signs it locally.
 * Source of truth: docs/agent/agentic-markets-integration.md (+ fixtures).
 */
export const AGENT_GRANT_V2_DOMAIN_NAME = "P2E INFERNO AGENT GRANT";
export const AGENT_GRANT_V2_DOMAIN_VERSION = "2";
export const AGENT_GRANT_V2_PRIMARY_TYPE = "AgentGrant";

/** Field order is part of the signed struct hash — never reorder. */
export const AGENT_GRANT_V2_TYPES = {
  AgentGrant: [
    { name: "ownerDidHash", type: "bytes32" },
    { name: "agentWallet", type: "address" },
    { name: "rewardWallet", type: "address" },
    { name: "capabilities", type: "string" },
    { name: "templateIds", type: "string" },
    { name: "chainId", type: "uint256" },
    { name: "audience", type: "string" },
    { name: "nonce", type: "string" },
    { name: "issuedAt", type: "uint64" },
    { name: "expiresAt", type: "uint64" },
    { name: "displayName", type: "string" },
    { name: "ensName", type: "string" },
    { name: "templateScope", type: "string" },
  ],
} as const;

/** The only EIP712Domain shape a v2 grant may declare (name, version, chainId). */
export const AGENT_GRANT_V2_EIP712_DOMAIN_TYPE = [
  { name: "name", type: "string" },
  { name: "version", type: "string" },
  { name: "chainId", type: "uint256" },
] as const;

const hexAddress = z.string().regex(/^0x[a-fA-F0-9]{40}$/);
const unixSeconds = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export const agentGrantV2MessageSchema = z
  .object({
    ownerDidHash: z.string().regex(/^0x[a-fA-F0-9]{64}$/),
    agentWallet: hexAddress,
    rewardWallet: hexAddress,
    capabilities: z.string(),
    templateIds: z.string(),
    chainId: z.number().int().positive(),
    audience: z.string().min(1),
    nonce: z.string().min(1),
    issuedAt: unixSeconds,
    expiresAt: unixSeconds,
    displayName: z.string(),
    ensName: z.string(),
    templateScope: z.string(),
  })
  .strict();

export type AgentGrantV2Message = z.infer<typeof agentGrantV2MessageSchema>;

const typedDataFieldSchema = z
  .object({ name: z.string(), type: z.string() })
  .strict();

/**
 * Structural schema for the JSON the owner copies from the website (the
 * grant response's `data`). Domain and types are kept verbatim (no key
 * stripping) so the client can reject unexpected fields explicitly before
 * signing; exact-value checks live in the client's validator.
 */
export const agentGrantPairingV2Schema = z.object({
  grant: agentGrantV2MessageSchema,
  nonce: z.string().min(1),
  expiresAt: z.string().datetime({ offset: true }),
  typedData: z.object({
    domain: z.record(z.unknown()),
    types: z.record(z.array(typedDataFieldSchema)),
    primaryType: z.string(),
    message: agentGrantV2MessageSchema,
  }),
});

export type AgentGrantPairingV2 = z.infer<typeof agentGrantPairingV2Schema>;

/** `POST /api/agent/v1/register` success `data`. */
export const agentRegistrationResultSchema = z.object({
  agentId: z.string().min(1),
  agentWallet: hexAddress,
  rewardWallet: hexAddress,
  capabilities: z.array(z.string()),
  templateIds: z.array(z.string()),
  templateScope: z.enum(["all", "selected", "none"]),
  status: z.string(),
  walletProvider: z.string(),
  executionChainId: z.number().int().positive(),
  ensName: z.string().nullable(),
  ensStatus: z.string().nullable(),
});

export type AgentRegistrationResult = z.infer<
  typeof agentRegistrationResultSchema
>;
