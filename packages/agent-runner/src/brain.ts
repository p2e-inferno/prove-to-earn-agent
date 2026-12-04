import { chatCompletion } from "@vendor/ai-client";
import { z } from "zod";
import type { AIConversationMessage } from "@vendor/ai-types";
import type { RunnerConfig } from "./config";
import type { AssetAmount } from "./actions/types";
import type { RunSpend } from "./spend";
import type { QuestCompletion } from "./report-schema";
import { mustQuote, type OwnerQuestion } from "./planner";

export type { RunSpend } from "./spend";

export type TaskOutcome = {
  taskId: string;
  title: string;
  taskType: string;
  status: "completed" | "claimed" | "reward_pending" | "skipped" | "failed";
  /** What the market check found, or that it could not be made. */
  marketNote?: string;
  /** Machine code from the gateway, when the step reached it. */
  code?: string;
  detail?: string;
  txHash?: string;
  rewardAmount?: number;
  attestationUid?: string;
  attestationUrl?: string;
};

export interface RunFacts {
  runId: string | null;
  questTitle: string | null;
  agentAddress: string;
  walletProvider: string;
  tasks: TaskOutcome[];
  questCompleted: boolean;
  keyTxHash?: string | null;
  completion?: Omit<QuestCompletion, "txHash">;
  totalPaidCalls: number;
  discountedCalls: number;
  blockingReason?: string;
  /** Machine code for whatever stopped the run before any task ran. */
  blockingCode?: string;
  /** When this run closes, so a worker need not re-read the list to learn it. */
  runEndsAt?: string | null;
  /** What The Graph says this agent has already done on-chain. */
  historyNote?: string;
  /** Things the agent could not resolve for itself and needs the owner for. */
  ownerQuestions?: OwnerQuestion[];
  /**
   * Every action executed this run, quest and prerequisite alike. A
   * prerequisite spends the owner's gas without completing a task, so it is
   * reported beside the tasks rather than hidden behind them.
   */
  actionTimeline?: ActionTimelineEntry[];
  spend?: RunSpend;
}

export interface ActionTimelineEntry {
  candidateId?: string;
  actionName: string;
  purpose: "quest_task" | "prerequisite";
  /** The task this served: completed by it, or unblocked by it. */
  taskId: string;
  status:
    | "broadcasting"
    | "submitted"
    | "confirmed"
    | "reverted"
    | "state_changed"
    | "retryable_error"
    | "fatal_error"
    | "owner_required";
  txHash?: string;
  effectId?: string;
  detail?: string;
  principal?: AssetAmount;
  /** What landed in the agent wallet; null once the receipt showed nothing. */
  received?: AssetAmount | null;
  gasCostRaw?: string;
}

export interface RunNarrative {
  /** One line the owner sees first. */
  headline: string;
  /** A short paragraph explaining what happened and what to do. */
  summary: string;
  /** Concrete next actions, if any. */
  nextSteps: string[];
  /** The agent's own explanation of the decision it needs, written from the recorded figures. */
  decision?: string;
  source: "llm" | "deterministic";
}

const generatedNarrativeSchema = z
  .object({
    headline: z.string().min(1).max(500),
    summary: z.string().min(1).max(4000),
    nextSteps: z.array(z.string().min(1).max(500)).max(10).optional(),
    decision: z.string().min(1).max(600).optional().catch(undefined),
  })
  .strict();

/**
 * Codes an owner can act on, mapped to what they should actually do.
 *
 * Kept explicit rather than left to the model: an agent that tells its owner
 * the wrong remedy is worse than one that says nothing, and these are the
 * cases where the right answer is already known.
 */
const REMEDIES: Record<string, string> = {
  INELIGIBLE:
    "The quest's entry requirements are not met — check GoodDollar verification and that the access pass is in a linked wallet.",
  ELIGIBILITY_UNAVAILABLE:
    "The quest's entry requirements could not be checked just now. Nothing was started or charged; the agent retries on its own.",
  TRIAL_EXHAUSTED:
    "Free trial runs are used up. A valid access pass is needed to keep earning from this quest.",
  ACCOUNT_FLAGGED:
    "The account is under review, so tasks and claims are paused. Contact support to resolve it.",
  DAILY_QUEST_WALLET_MISMATCH:
    "This run was started by a different wallet — another agent may already own it today.",
  REWARD_WALLET_MISMATCH:
    "This run is bound to a different payout wallet than this agent is configured for.",
  AGENT_CAPABILITY_DENIED: "This agent doesn't have permission for that step.",
  AGENT_REVOKED: "This agent has been revoked and will not act again.",
  SENDER_MISMATCH:
    "The transaction was sent from an address other than the agent's own wallet.",
  WRONG_ROUTER:
    "The swap didn't use the required Uniswap route, so it couldn't be verified.",
  ROUTE_MISMATCH: "The swap used different pools than the task requires.",
  TX_ALREADY_USED:
    "That transaction was already credited to another task and cannot be reused.",
  ATTESTATION_UNRESOLVED:
    "A previous reward attestation is still confirming. Retrying shortly should settle it.",
  INSUFFICIENT_FUNDS: "The agent wallet needs more ETH on Base to cover gas.",
  PAYMENT_REQUIRED:
    "The agent could not pay for the call — top up its USDC balance on Base.",
  GATEWAY_UNREACHABLE:
    "We couldn't reach the quest service. Try again in a few minutes.",
  GATEWAY_TIMEOUT:
    "The quest service took too long to respond. Retrying shortly should work.",
  WALLET_PROVIDER_TIMEOUT:
    "The agent's wallet didn't respond in time. Retrying shortly should work.",
  SESSION_FAILED:
    "Your agent couldn't start a session. Check that it's still active on the Agent page.",
  AGENT_UNKNOWN:
    "This agent isn't registered. Create a new agent on the Agent page.",
  INVALID_TASK_CONFIG:
    "This task is set up incorrectly, so nothing was sent on-chain. The P2E team needs to fix it.",
  DAILY_QUEST_PATH_ALREADY_SELECTED:
    "A different version of this quest was already started today, so this run cannot be entered. Nothing was sent on-chain.",
  PLANNER_MODEL_NOT_FOUND:
    "The agent's planning model is no longer available, so retrying will not help. The P2E team needs to update it.",
  START_FAILED:
    "The quest run could not be started. Nothing was sent on-chain; retrying later is safe.",
  UNSUPPORTED_ROUTE:
    "This task needs a multi-hop route the agent cannot build yet. It has to be done in the app.",
};

export function deterministicNarrative(facts: RunFacts): RunNarrative {
  const done = facts.tasks.filter(
    (t) =>
      t.status === "completed" ||
      t.status === "claimed" ||
      t.status === "reward_pending",
  );
  const failed = facts.tasks.filter((t) => t.status === "failed");
  const skipped = facts.tasks.filter((t) => t.status === "skipped");

  const headline = facts.questCompleted
    ? `Completed ${facts.questTitle ?? "the daily quest"} — ${done.length}/${facts.tasks.length} tasks.`
    : done.length > 0
      ? `Partly done: ${done.length}/${facts.tasks.length} tasks on ${facts.questTitle ?? "the daily quest"}.`
      : `Could not start ${facts.questTitle ?? "the daily quest"}.`;

  const parts: string[] = [];
  if (done.length) {
    parts.push(
      `Finished ${done.map((t) => t.title).join(", ")}${
        done.some((t) => t.rewardAmount)
          ? ` and claimed ${done.reduce((n, t) => n + (t.rewardAmount ?? 0), 0)} xDG in task rewards`
          : ""
      }.`,
    );
  }
  if (failed.length) {
    parts.push(`Could not finish ${failed.map((t) => t.title).join(", ")}.`);
  }
  if (skipped.length) {
    parts.push(
      `Skipped ${skipped.map((t) => `${t.title} — ${t.detail ?? "not supported yet"}`).join(", ")}.`,
    );
  }
  if (facts.questCompleted && facts.keyTxHash) {
    parts.push(`The completion key was granted to the owner's wallet.`);
    if (facts.completion?.bonusWithheld) {
      parts.push(
        "The run was cancelled before its completion bonus was credited, so no completion bonus was awarded.",
      );
    }
  } else if (!facts.questCompleted && done.length) {
    parts.push(
      "The quest was not finalized, so the completion key was not granted. Anything already claimed is kept.",
    );
  }
  if (facts.blockingReason) parts.push(facts.blockingReason);

  // Includes the blocking code: a run that never reached a task is exactly the
  // one whose owner has no other clue what to do.
  const nextSteps = Array.from(
    new Set(
      [
        ...(facts.ownerQuestions ?? []).map((q) => q.question),
        ...[...failed, ...skipped].map((t) =>
          t.code ? REMEDIES[t.code] : undefined,
        ),
        facts.blockingCode ? REMEDIES[facts.blockingCode] : undefined,
      ].filter((x): x is string => Boolean(x)),
    ),
  );

  return {
    headline,
    summary: parts.join(" "),
    nextSteps,
    source: "deterministic",
  };
}

/**
 * Explain the run to its owner.
 *
 * The deterministic narrative is always computed first and is what ships if the
 * model is unavailable or slow — an agent that goes quiet because its LLM call
 * failed is the failure mode this exists to prevent.
 */
export async function narrateRun(
  config: RunnerConfig,
  facts: RunFacts,
): Promise<RunNarrative> {
  const fallback = deterministicNarrative(facts);
  // `chatCompletion` throws on a missing key rather than returning an error
  // result, so the guard has to come first for this to stay non-throwing.
  if (!process.env.OPENROUTER_API_KEY) return fallback;
  // Only a question with values to quote is reworded by the agent; every other keeps its exact text.
  const quoted = mustQuote(facts.ownerQuestions?.[0]?.facts);
  const asksOwner = quoted.length > 0;
  const timeZone = config.ownerTimeZone || "UTC";

  const messages: AIConversationMessage[] = [
    {
      role: "system",
      content: [
        "You write a short report for the owner of an on-chain agent.",
        "Say plainly what the agent did and, if relevant, what it could not do.",
        "Never invent transactions, amounts or outcomes not present in the facts.",
        "Amounts earned in-app are xDG, credited to the owner's P2E account and never to a wallet. Only settled on-chain payouts are DG.",
        "Do not repeat the headline in the summary. No filler, no praise, and no raw error codes or technical identifiers.",
        "Reply as JSON: { headline: string, summary: string }.",
        "headline is one sentence. summary is at most two sentences.",
        ...(asksOwner
          ? [
              "The run is stopped on the first ownerQuestion, so also return decision: at most three sentences to the owner, in the first person, explaining why you stopped and what would let you continue.",
              "Base decision only on the facts, especially that ownerQuestion's facts: say what is blocking you, what you hold or already tried, and what the owner or time can change. Round token amounts to whole numbers. Keep every instruction the ownerQuestion gives the owner.",
              `Copy every facts value whose name ends in Local or Address exactly as written. The owner reads times in ${timeZone}, so never convert a time yourself. Do not ask whether to retry or cancel; those choices are shown after decision.`,
            ]
          : []),
      ].join(" "),
    },
    {
      role: "user",
      content: JSON.stringify({ facts }),
    },
  ];

  try {
    const result = await chatCompletion({
      messages,
      model: config.llmModel,
      temperature: 0.2,
      maxTokens: 1000,
      responseFormat: { type: "json_object" },
    });

    if (!result.success || !("content" in result) || !result.content) {
      return fallback;
    }

    const parsed = generatedNarrativeSchema.safeParse(
      JSON.parse(result.content),
    );
    if (!parsed.success) return fallback;

    return {
      headline: parsed.data.headline,
      summary: parsed.data.summary,
      nextSteps: fallback.nextSteps,
      // A decision that paraphrased a value it had to quote ships as the exact question instead.
      ...(asksOwner &&
      quoted.every((value) => parsed.data.decision?.includes(value))
        ? { decision: parsed.data.decision }
        : {}),
      source: "llm",
    };
  } catch {
    return fallback;
  }
}
