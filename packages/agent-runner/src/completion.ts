import { z } from "zod";

// Mirrors completeDailyQuest's success body, whose transactionHash is legitimately null.
const completionBodySchema = z
  .object({
    success: z.literal(true),
    transactionHash: z
      .string()
      .regex(/^0x[a-fA-F0-9]{64}$/)
      .nullable(),
    completionBonusGranted: z.number().finite().nonnegative().optional(),
    completionBonusAwarded: z.boolean().optional(),
    completionBonusWithheld: z.boolean().optional(),
    rewardWallet: z
      .string()
      .regex(/^0x[a-fA-F0-9]{40}$/)
      .nullable()
      .optional(),
  })
  .passthrough();

export interface QuestCompletionEvidence {
  transactionHash: string | null;
  completionBonusGranted: number;
  completionBonusAwarded: boolean;
  completionBonusWithheld: boolean;
  rewardWallet: string | null;
}

export type ParsedQuestCompletion =
  | { ok: true; evidence: QuestCompletionEvidence }
  | { ok: false; code: "INVALID_GATEWAY_RESPONSE"; reason: string };

export function parseQuestCompletion(body: unknown): ParsedQuestCompletion {
  const record =
    body && typeof body === "object" ? (body as Record<string, unknown>) : null;
  if (record && record.success === false) {
    return {
      ok: false,
      code: "INVALID_GATEWAY_RESPONSE",
      reason: "The platform answered the completion without completing it.",
    };
  }
  const parsed = completionBodySchema.safeParse(body);
  if (!parsed.success) {
    return {
      ok: false,
      code: "INVALID_GATEWAY_RESPONSE",
      reason: "The quest completion response was malformed.",
    };
  }
  return {
    ok: true,
    evidence: {
      transactionHash: parsed.data.transactionHash,
      completionBonusGranted: parsed.data.completionBonusGranted ?? 0,
      completionBonusAwarded: parsed.data.completionBonusAwarded ?? false,
      completionBonusWithheld: parsed.data.completionBonusWithheld === true,
      rewardWallet: parsed.data.rewardWallet ?? null,
    },
  };
}

/** The completion key's transaction a failed completion reports as already granted, if any. */
export function issuedKeyTxHash(data: unknown): string | null {
  const hash = (data as { transactionHash?: unknown } | null)?.transactionHash;
  return typeof hash === "string" && /^0x[0-9a-fA-F]{64}$/.test(hash)
    ? hash
    : null;
}
