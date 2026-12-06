import { assertAgentNetwork } from "./network";
import { createHash, randomUUID } from "crypto";
import { EAS } from "@ethereum-attestation-service/eas-sdk";
import { ethers } from "ethers";
import { canonicalize } from "json-canonicalize";
import { z } from "zod";
import { actionIdSchema } from "@p2e/agent-contracts";
import { UNISWAP_ADDRESSES } from "@vendor/uniswap/constants";
import { createStaticJsonRpcProvider } from "@vendor/blockchain/static-json-rpc-provider";
import { AgentSession } from "./session";
import {
  deterministicNarrative,
  narrateRun,
  type ActionTimelineEntry,
  type RunFacts,
  type RunSpend,
  type TaskOutcome,
} from "./brain";
import { fetchAgentHistory, summarizeHistory } from "./graph";
import {
  planAndExecute,
  type OwnerQuestion,
  type OwnerQuestionFacts,
  type PlannerResult,
} from "./planner";
import {
  executeCandidate as executeBoundCandidate,
  observeCandidates,
  type CandidateObservation,
} from "./candidates";
import { actionForTaskType } from "./actions/registry";
import {
  actionResultSchema,
  assetAmount,
  questPurpose,
  questTaskId,
  resultTxHash,
  type ActionCandidate,
  type Asset,
  type AssetAmount,
  type BoundAction,
} from "./actions/types";
import { spendableEth } from "./balances";
import { issuedKeyTxHash, parseQuestCompletion } from "./completion";
import { receiptGasCost, receivedFromLogs, type KnownToken } from "./receipts";
import { attestationUrlSchema, type QuestCompletion } from "./report-schema";
import { MAX_STEPS } from "./planner";
import {
  withTransactionLifecycle,
  type AgentWallet,
  type TransactionLifecycle,
} from "./wallet";
import {
  ATTESTATION_SIGNATURE_INVALID,
  PLATFORM_GAS_WALLET_INSUFFICIENT_FUNDS,
} from "@vendor/attestation-error-codes";
import type { RunnerConfig } from "./config";

export interface RunOptions {
  runId?: string;
  dryRun?: boolean;
  restoredTimeline?: ActionTimelineEntry[];
  restoredSpend?: RunSpend;
  /**
   * Task outcomes this same execution's own history already computed and
   * durably checkpointed — not from a different run or a different cycle.
   * A restart recognizing one of these tasks as already-settled from server
   * state (`claimAlreadySettled`) reuses the exact remembered outcome
   * instead of reconstructing a bare one, so the restart's report body
   * matches the crashed attempt's byte-for-byte on the same idempotency key.
   * A task with no entry here was never settled by this execution's own
   * history (e.g. it settled in an unrelated earlier run), so the bare
   * reconstruction is the correct, unchanged behaviour for it.
   */
  restoredTaskOutcomes?: TaskOutcome[];
  /**
   * Delegated EAS attestations this execution's own history already signed
   * for a `completionId`, keyed by that id. A reward claim is deadline-bound,
   * so signing fresh on every retry sends a different request body each time
   * under the claim's own stable idempotency key — reusing the remembered
   * signature is what keeps a retried claim a true replay instead of a
   * conflicting reuse of that key. See `claimReward` in run.ts.
   */
  restoredClaimSignatures?: Record<string, ClaimAttestationSignature>;
  restoredReportPayload?: CanonicalReportPayload;
  /** Completion this execution already secured, so a restart reports it instead of re-deciding it. */
  restoredCompletion?: EstablishedCompletion;
  maxStateChanges?: number;
  /**
   * The durable execution lease's own identity, when this run is driven by
   * `AgentWorker` — the stable identity a report publication is keyed
   * against, so a crash-then-retry of the same worker cycle republishes
   * idempotently instead of minting a new report every attempt.
   */
  executionId?: string;
  /**
   * The execution's logical cycle counter (`worker.ts`'s `cycleSeq`, carried
   * inside its checkpoint) — not the lease's raw SQL `stateVersion`, which
   * bumps on every mid-run checkpoint, including a harmless, idempotent
   * re-hydration of an already-confirmed candidate on resume, so two
   * publishes of the very same logical cycle could legitimately observe
   * different `stateVersion`s; and not `worker.ts`'s own retry-backoff
   * `attempts` counter either, which deliberately does not advance across a
   * `CYCLE_BOUND_REACHED` continuation, so two genuinely different reports
   * (this cycle's and the next continuation's) would collide on it.
   * `attemptVersion` advances only when `worker.ts`'s own terminal
   * checkpoint lands with a report — every such checkpoint, continuations
   * included — so a crash before that checkpoint leaves it unchanged for
   * the restart to inherit and agree with the crashed attempt's publish,
   * while a genuinely later cycle (crash-free or not) always gets a fresh
   * value from the checkpoint the previous cycle already landed.
   */
  attemptVersion?: number;
  decisionAuthority?: "platform_chat" | "delegated_client";
  /** Display-only: told when a task's verification and reward claim start. */
  onTaskSettling?(task: Pick<TaskOutcome, "taskId" | "title">): void;
  /** Display-only: receives each task outcome as soon as the task is credited and claimed. */
  onTaskSettled?(task: TaskOutcome): void;
  /** The owner's answer to the decision that paused this run, consumed by this attempt. */
  ownerResolution?: string;
  delegatedSelection?: {
    candidateId: string;
    candidateStateVersion: string;
    fingerprint: string;
  };
  onProgress?(progress: {
    actionTimeline: ActionTimelineEntry[];
    spend: RunSpend;
    /**
     * Only set on the checkpoint taken immediately before `publishReport` —
     * every other call site omits it, and the caller leaves its own
     * remembered task outcomes unchanged when it is absent. That one
     * checkpoint durably records the exact task outcomes this report is
     * about to publish, closing the gap between "settlement happened" and
     * "the checkpoint a restart would resume from reflects it" — the gap a
     * crash right after a successful publish (but before the worker's own
     * terminal checkpoint) would otherwise land in.
     */
    tasks?: TaskOutcome[];
    /** Set alongside `tasks`, on that same pre-publish checkpoint only. */
    claimSignatures?: Record<string, ClaimAttestationSignature>;
    reportPayload?: CanonicalReportPayload;
    completion?: EstablishedCompletion;
  }): Promise<void>;
  onQuestStarted?(): Promise<void>;
  onQuestStartRequested?(): Promise<void>;
  transactionLifecycle?(
    candidate: ActionCandidate,
    transactionIndex: number,
    onEffectReserved: (effectId: string) => Promise<void>,
  ): TransactionLifecycle;
  transactionRecovery?(
    entry: ActionTimelineEntry,
  ): Promise<TransactionRecovery | null>;
  session?: AgentSession;
}

export type TransactionRecovery =
  | {
      state: "reserved";
      release(): Promise<void>;
    }
  | {
      state: "released";
    }
  | {
      state: "prepared" | "submitted" | "reconciled";
      transactionHash: `0x${string}`;
      signedTransaction?: `0x${string}`;
      submitted(): Promise<void>;
      reconciled(receipt: {
        transactionHash: `0x${string}`;
        status: "success" | "reverted";
        gasCostRaw?: string;
      }): Promise<void>;
    };

export interface RunReport extends RunFacts {
  narrative: Awaited<ReturnType<typeof narrateRun>>;
  succeeded: boolean;
  decisionFrameDraft?: DecisionFrameDraft;
  /** Whether the gateway saved this report; absent when nothing was published. */
  reportPublished?: boolean;
}

export interface EstablishedCompletion {
  runId: string;
  transactionHash: string | null;
  completionBonusGranted: number;
  completionBonusWithheld?: boolean;
  rewardWallet: string | null;
  runEndsAt: string | null;
  questTitle: string | null;
}

export interface CanonicalReportPayload {
  dailyQuestRunId: string | null;
  succeeded: boolean;
  questCompleted: boolean;
  headline: string;
  summary: string;
  nextSteps: string[];
  narrativeSource: "llm" | "deterministic";
  tasks: TaskOutcome[];
  actions: ActionTimelineEntry[];
  executionState: "completed" | "decision_required" | "failed";
  paidCalls: number;
  discountedCalls: number;
  blockingReason: string | null;
  ownerQuestions: OwnerQuestion[];
  spend: RunSpend;
  completion: QuestCompletion | null;
}

export interface DecisionFrameDraft {
  stateVersion: string;
  balances: AssetAmount[];
  platformBlockers: Array<{ taskId: string; code: string; message: string }>;
  ownerPolicyBlockers: Array<{
    taskId: string;
    code: string;
    message: string;
    deficitRaw?: string;
  }>;
  candidates: Array<{
    candidateId: `cand_${string}`;
    stateVersion: string;
    consequence: {
      actionId: z.infer<typeof actionIdSchema>;
      actionVersion: number;
      target: `0x${string}` | null;
      spender: `0x${string}` | null;
      asset: string;
      tokenAddress: `0x${string}` | null;
      maxDebitRaw: string;
      maxGasRaw: string;
      maxServiceFeeRaw: string;
    };
    fingerprint: `0x${string}`;
    expiresAt: string;
    description: string;
    purpose?:
      | { kind: "quest_task"; taskId: string }
      | { kind: "prerequisite"; forTaskId: string };
    blockers?: Array<{
      code: string;
      message: string;
      resolution: "agent" | "owner" | "time" | "fatal";
    }>;
  }>;
}

type QuestTask = {
  id: string;
  title?: string | null;
  task_type?: string | null;
  task_config?: Record<string, unknown> | null;
};

/** One row of the server's record of what this owner has already done today. */
type RunCompletion = {
  id?: string;
  daily_quest_run_task_id?: string;
  submission_status?: string;
  reward_claimed?: boolean;
};

function firstAddress(value: unknown): `0x${string}` | null {
  if (typeof value === "string" && /^0x[a-fA-F0-9]{40}$/.test(value)) {
    return value as `0x${string}`;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const address = firstAddress(item);
      if (address) return address;
    }
  } else if (value && typeof value === "object") {
    for (const item of Object.values(value as Record<string, unknown>)) {
      const address = firstAddress(item);
      if (address) return address;
    }
  }
  return null;
}

function decisionDraft(
  observation: Pick<
    CandidateObservation,
    | "stateVersion"
    | "balances"
    | "ownerBlockers"
    | "fatalBlockers"
    | "candidates"
  >,
): DecisionFrameDraft {
  const now = Date.now();
  return {
    stateVersion: observation.stateVersion,
    balances: observation.balances,
    platformBlockers: observation.fatalBlockers,
    ownerPolicyBlockers: observation.ownerBlockers.map((blocker) => ({
      taskId: blocker.taskId,
      code: blocker.code,
      message: blocker.message,
      deficitRaw: blocker.deficits?.[0]?.raw,
    })),
    candidates: observation.candidates.map((candidate) => {
      const principal = candidate.analysis.economics.value.principal;
      const marketExpiry =
        candidate.actionName === "p2e_uniswap_swap" ? 60_000 : 300_000;
      const defaultExpiry = new Date(now + marketExpiry).toISOString();
      const expiresAt =
        candidate.expiresAt &&
        Date.parse(candidate.expiresAt) < Date.parse(defaultExpiry)
          ? candidate.expiresAt
          : defaultExpiry;
      // Hashes the owner-approved consequence only (action, target, asset,
      // max debit) — not the whole live candidate. Gas cost is a fresh
      // on-chain estimate re-quoted at both decision-frame build time and
      // execution time; hashing it here would fail this exact same
      // candidate against itself on ordinary gas-price drift between the
      // two observations, even though the policy's gas caps already
      // re-validate the fresh figure at effect-reservation time.
      const fingerprint = `0x${createHash("sha256")
        .update(
          canonicalize({
            actionId: actionIdSchema.parse(candidate.actionName),
            actionVersion: candidate.actionVersion,
            target: firstAddress(candidate.input)?.toLowerCase() ?? null,
            asset: principal?.asset ?? "ETH",
            tokenAddress:
              (
                principal?.tokenAddress as string | null | undefined
              )?.toLowerCase() ?? null,
            maxDebitRaw: principal?.raw ?? "0",
          }),
        )
        .digest("hex")}` as `0x${string}`;
      return {
        candidateId: candidate.candidateId as `cand_${string}`,
        stateVersion: candidate.stateVersion,
        consequence: {
          actionId: actionIdSchema.parse(candidate.actionName),
          actionVersion: candidate.actionVersion,
          target: firstAddress(candidate.input),
          spender: null,
          asset: principal?.asset ?? "ETH",
          tokenAddress:
            (principal?.tokenAddress as `0x${string}` | null | undefined) ??
            null,
          maxDebitRaw: principal?.raw ?? "0",
          maxGasRaw: candidate.analysis.economics.gas.costRaw ?? "0",
          maxServiceFeeRaw: "0",
        },
        fingerprint,
        expiresAt,
        description: candidate.explanation,
        purpose:
          questPurpose(candidate.purpose).kind === "quest_task"
            ? {
                kind: "quest_task" as const,
                taskId: questTaskId(candidate.purpose),
              }
            : {
                kind: "prerequisite" as const,
                forTaskId: questTaskId(candidate.purpose),
              },
        blockers: candidate.analysis.blockers.length
          ? candidate.analysis.blockers
          : undefined,
      };
    }),
  };
}

/** Unfinished-run outcomes the owner settles with Retry or Cancel instead of a silent retry loop. */
const UNFINISHED_DECISION_CODES = new Set([
  "VENDOR_PAUSED",
  "VENDOR_SALE_LIMIT_REACHED",
  "PLANNER_STEP_LIMIT",
  "RUN_INCOMPLETE",
]);

const PLANNER_STOP_MESSAGES: Record<string, string> = {
  PLANNER_MODEL_NOT_FOUND:
    "The agent's planning model is no longer available, so the run could not continue.",
};

function unfinishedRunMessage(
  code: string,
  titles: string[],
  keptWork: boolean,
  detail?: string,
): string {
  const list =
    titles.length > 0
      ? titles.map((title) => `“${title}”`).join(", ")
      : "the remaining tasks";
  const why =
    code === "VENDOR_PAUSED"
      ? `The vendor is paused right now, so I couldn't finish ${list}.`
      : code === "VENDOR_SALE_LIMIT_REACHED"
        ? `${detail ?? "The vendor's daily limit on selling DG is reached."} I couldn't finish ${list} yet.`
        : code === "PLANNER_STEP_LIMIT"
          ? `I ran out of planning steps before finishing ${list}.`
          : code === ATTESTATION_SIGNATURE_INVALID
            ? `EAS rejected the reward signature for ${list} after I tried refreshing it.`
            : `I stopped before finishing ${list}.`;
  return keptWork
    ? `${why} Your completed tasks and their rewards are kept.`
    : why;
}

const questListSchema = z
  .object({
    runs: z.array(
      z
        .object({
          id: z.union([z.string(), z.number()]),
          // Postgres/PostgREST serializes timestamptz with a numeric offset
          // (e.g. "+00:00"), not the "Z" suffix z.string().datetime()
          // requires by default — without `offset: true` this always
          // rejected the real gateway response.
          ends_at: z.string().datetime({ offset: true }).nullable().optional(),
          eligibility: z
            .object({ eligible: z.boolean().optional() })
            .passthrough()
            .optional(),
          template: z.record(z.unknown()).nullable().optional(),
          daily_quest_run_tasks: z
            .array(
              z
                .object({
                  id: z.string().min(1),
                  title: z.string().nullable().optional(),
                  task_type: z.string().nullable().optional(),
                  task_config: z.record(z.unknown()).nullable().optional(),
                })
                .passthrough(),
            )
            .default([]),
        })
        .passthrough(),
    ),
  })
  .passthrough();

const runDetailSchema = z
  .object({
    completions: z.array(
      z
        .object({
          id: z.string().optional(),
          daily_quest_run_task_id: z.string().optional(),
          submission_status: z.string().optional(),
          reward_claimed: z.boolean().optional(),
        })
        .passthrough(),
    ),
  })
  .passthrough();

/**
 * One autonomous pass over a daily quest.
 *
 * Every task is attempted, and a task that cannot be done does not end the run:
 * the agent records why, claims what it did finish, and reports the whole
 * picture to its owner. Stopping silently halfway is the behaviour this
 * structure exists to prevent.
 */
export async function runDailyQuest(
  wallet: AgentWallet,
  config: RunnerConfig,
  options: RunOptions = {},
): Promise<RunReport> {
  // A payment that may have settled stays held against the cap until evidence resolves it.
  const restoredApiSpendRaw =
    BigInt(options.restoredSpend?.apiSpent.raw ?? "0") +
    (options.restoredSpend?.unresolvedPayments ?? []).reduce(
      (sum, payment) => sum + BigInt(payment.amountRaw),
      0n,
    );
  const configuredApiCap = config.maxX402PerRunRaw
    ? BigInt(config.maxX402PerRunRaw)
    : null;
  const session =
    options.session ??
    new AgentSession(wallet, {
      ...config,
      ...(configuredApiCap !== null
        ? {
            maxX402PerRunRaw: (configuredApiCap > restoredApiSpendRaw
              ? configuredApiCap - restoredApiSpendRaw
              : 0n
            ).toString(),
          }
        : {}),
    });
  session.restoreUnresolvedPayments(
    options.restoredSpend?.unresolvedPayments ?? [],
  );
  const tasks: TaskOutcome[] = [];
  const settle = async (args: Parameters<typeof settleQuestTask>[0]) => {
    options.onTaskSettling?.({ taskId: args.task.id, title: args.title });
    const outcome = await settleQuestTask(args);
    options.onTaskSettled?.(outcome);
    return outcome;
  };
  const restoredTaskOutcomeById = new Map(
    (options.restoredTaskOutcomes ?? []).map((outcome) => [
      outcome.taskId,
      outcome,
    ]),
  );
  // Mutated in place as claims sign (or reuse) an attestation, so the
  // pre-publish checkpoint in `finish()` always reflects every signature this
  // attempt has used so far — including ones it merely reused from an
  // earlier attempt's own checkpoint, which is why this starts seeded from
  // `restoredClaimSignatures` rather than empty.
  const claimSignatures: Record<string, ClaimAttestationSignature> = {
    ...options.restoredClaimSignatures,
  };
  const ownerRetryCycle =
    options.ownerResolution === "retry"
      ? (options.attemptVersion ?? 0)
      : undefined;
  const rememberClaimSignature = (completionId: string, claim: ClaimResult) => {
    if (claim.usedSignature)
      claimSignatures[completionId] = claim.usedSignature;
  };
  let paidCalls = options.restoredSpend?.paidCalls ?? 0;
  let apiSpentRaw = BigInt(options.restoredSpend?.apiSpent.raw ?? "0");
  let discountedCalls = options.restoredSpend?.discountedCalls ?? 0;
  let apiSavedRaw = BigInt(options.restoredSpend?.apiSaved?.raw ?? "0");
  let questCompleted = false;
  let keyTxHash: string | null = null;
  let completion: RunFacts["completion"];
  let blockingReason: string | undefined;
  let blockingCode: string | undefined;
  let questTitle: string | null = null;
  let runId: string | null = options.runId ?? null;
  let historyNote: string | undefined;
  let runEndsAt: string | null = null;
  let ownerQuestions: OwnerQuestion[] = [];
  let decisionFrameDraft: DecisionFrameDraft | undefined;
  let activeDelegatedSelection = options.delegatedSelection;
  const timeline: ActionTimelineEntry[] = [...(options.restoredTimeline ?? [])];
  let startingSpendable: AssetAmount[] =
    options.restoredSpend?.startingSpendable ?? [];

  const track = <
    T extends {
      paid: boolean;
      discounted: boolean;
      paidAmountRaw?: string;
      savedAmountRaw?: string;
    },
  >(
    r: T,
  ): T => {
    if (r.paid) paidCalls += 1;
    if (r.discounted) discountedCalls += 1;
    if (r.paidAmountRaw) apiSpentRaw += BigInt(r.paidAmountRaw);
    if (r.savedAmountRaw) apiSavedRaw += BigInt(r.savedAmountRaw);
    return r;
  };

  const currentSpend = (): RunSpend => {
    const principalRaw: Record<Asset, bigint> = {
      ETH: 0n,
      USDC: 0n,
      UP: 0n,
      DG: 0n,
    };
    let gasSpentRaw = 0n;
    let fundingSwaps = 0;
    const candidateIds = new Set<string>();
    for (const entry of timeline) {
      if (entry.gasCostRaw) gasSpentRaw += BigInt(entry.gasCostRaw);
      if (
        entry.purpose === "prerequisite" &&
        entry.actionName === "p2e_uniswap_swap" &&
        (entry.status === "submitted" || entry.status === "confirmed")
      ) {
        fundingSwaps += 1;
      }
      if (entry.candidateId && !entry.actionName.startsWith("approval:")) {
        candidateIds.add(entry.candidateId);
      }
      if (entry.status === "confirmed" && entry.principal) {
        principalRaw[entry.principal.asset] += BigInt(entry.principal.raw);
      }
    }
    const maxFundingSwaps = config.maxFundingSwaps ?? null;
    return {
      startingSpendable,
      gasSpent: assetAmount("ETH", gasSpentRaw, 18, null),
      principalSpent: (["ETH", "USDC", "UP", "DG"] as const)
        .filter((asset) => principalRaw[asset] > 0n)
        .map((asset) => {
          const starting = startingSpendable.find(
            (amount) => amount.asset === asset,
          );
          return assetAmount(
            asset,
            principalRaw[asset],
            starting?.decimals ?? (asset === "USDC" ? 6 : 18),
            (starting?.tokenAddress as `0x${string}` | null | undefined) ??
              null,
          );
        }),
      apiSpent: assetAmount("USDC", apiSpentRaw, 6, null),
      apiSaved: assetAmount("USDC", apiSavedRaw, 6, null),
      fundingSwaps,
      paidCalls,
      discountedCalls,
      ...(session.unresolvedPayments().length
        ? { unresolvedPayments: session.unresolvedPayments() }
        : {}),
      guards: {
        maxFundingSwaps,
        fundingSwapsRemaining:
          maxFundingSwaps === null
            ? null
            : Math.max(0, maxFundingSwaps - fundingSwaps),
        maxSteps: MAX_STEPS,
        stepsRemaining: Math.max(0, MAX_STEPS - candidateIds.size),
      },
    };
  };

  const checkpointClaimSignature = async (
    completionId: string,
    signature: ClaimAttestationSignature,
  ) => {
    const prospectiveClaimSignatures = {
      ...claimSignatures,
      [completionId]: signature,
    };
    await options.onProgress?.({
      actionTimeline: [...timeline],
      spend: currentSpend(),
      claimSignatures: prospectiveClaimSignatures,
    });
    claimSignatures[completionId] = signature;
  };

  const knownTokens = (): KnownToken[] =>
    startingSpendable.flatMap((amount) =>
      amount.tokenAddress
        ? [
            {
              asset: amount.asset,
              tokenAddress: amount.tokenAddress as `0x${string}`,
              decimals: amount.decimals,
            },
          ]
        : [],
    );

  const hydrateReceipts = async () => {
    const tokens = knownTokens();
    await Promise.all(
      timeline.map(async (entry) => {
        const wantsReceived =
          entry.status === "confirmed" &&
          entry.received === undefined &&
          !entry.actionName.startsWith("approval:") &&
          tokens.length > 0;
        const needsTerminalStatus = entry.status === "submitted";
        if (
          !entry.txHash ||
          (entry.gasCostRaw && !wantsReceived && !needsTerminalStatus)
        ) {
          return;
        }
        try {
          const receipt = await wallet.publicClient.getTransactionReceipt({
            hash: entry.txHash as `0x${string}`,
          });
          if (
            !entry.gasCostRaw &&
            typeof receipt.gasUsed === "bigint" &&
            typeof receipt.effectiveGasPrice === "bigint"
          ) {
            entry.gasCostRaw = receiptGasCost(receipt).toString();
          }
          if (entry.status === "submitted") {
            entry.status =
              receipt.status === "success" ? "confirmed" : "reverted";
            if (receipt.status !== "success") {
              entry.detail = "The submitted transaction reverted on-chain.";
            }
          }
          if (wantsReceived && Array.isArray(receipt.logs)) {
            entry.received = receivedFromLogs(
              receipt.logs,
              wallet.address,
              tokens,
              entry.principal?.asset,
              {
                wrappedToken: UNISWAP_ADDRESSES.weth,
                unwrapper: UNISWAP_ADDRESSES.universalRouter,
              },
            );
          }
        } catch {
          return;
        }
      }),
    );
  };

  const finish = async (): Promise<RunReport> => {
    await hydrateReceipts();
    const finalSpend = currentSpend();
    const facts: RunFacts = {
      runId,
      questTitle,
      agentAddress: wallet.address,
      walletProvider: wallet.provider,
      tasks,
      questCompleted,
      keyTxHash,
      completion,
      totalPaidCalls: paidCalls,
      discountedCalls,
      blockingReason,
      blockingCode,
      runEndsAt,
      historyNote,
      ownerQuestions: ownerQuestions.length ? ownerQuestions : undefined,
      actionTimeline: timeline.length ? timeline : undefined,
      spend: finalSpend,
    };
    // A bounded cycle is not an outcome: its run continues, so it is neither narrated nor published as one.
    const continuing =
      blockingCode === "CYCLE_BOUND_REACHED" && Boolean(options.executionId);
    const narrative = continuing
      ? deterministicNarrative(facts)
      : options.restoredReportPayload
        ? {
            headline: options.restoredReportPayload.headline,
            summary: options.restoredReportPayload.summary,
            nextSteps: options.restoredReportPayload.nextSteps,
            source: options.restoredReportPayload.narrativeSource,
          }
        : await narrateRun(config, facts);
    // A run that skipped everything did nothing; reporting it as a success is
    // how an owner stops reading the reports that matter.
    // 'reward_pending' is deliberately not a success: the work landed but the
    // owner has not been paid, and that needs someone to act.
    const succeeded =
      questCompleted &&
      tasks.length > 0 &&
      tasks.every(
        (t) => t.status !== "failed" && t.status !== "reward_pending",
      ) &&
      tasks.some((t) => t.status === "completed" || t.status === "claimed") &&
      !blockingCode;

    const report: RunReport = {
      ...facts,
      narrative,
      succeeded,
      ...(decisionFrameDraft ? { decisionFrameDraft } : {}),
    };
    const reportPayload =
      options.restoredReportPayload ?? canonicalReportPayload(report);
    if (continuing && !options.dryRun) {
      await options.onProgress?.({
        actionTimeline: [...timeline],
        spend: finalSpend,
        tasks: [...tasks],
        claimSignatures: { ...claimSignatures },
      });
    } else if (!options.dryRun) {
      // Durably record the exact tasks/timeline/spend/claim-signatures this
      // report is about to publish, before publishing it. A crash between a
      // successful publish and the worker's own terminal checkpoint (the
      // boundary this closes) would otherwise leave a restart's
      // restoredSpend/restoredTaskOutcomes/restoredClaimSignatures seeded
      // from an earlier, incomplete mid-run checkpoint — producing a report
      // body (and, upstream of it, a re-signed claim body) that drifts from
      // what was already durably published/submitted under the same
      // idempotency key.
      await options.onProgress?.({
        actionTimeline: [...timeline],
        spend: finalSpend,
        tasks: [...tasks],
        claimSignatures: { ...claimSignatures },
        reportPayload,
      });
      report.reportPublished = await publishReport(session, reportPayload, {
        executionId: options.executionId,
        attemptVersion: options.attemptVersion,
      });
    }
    return report;
  };

  // A quest this execution already completed is reported as completed, never re-decided against the clock.
  const establishedReport = completedReportPayload(
    options.restoredReportPayload,
    options.runId,
  );
  if (establishedReport) {
    const report = reportFromCanonicalPayload(establishedReport, wallet);
    if (!options.dryRun) {
      report.reportPublished = await publishReport(session, establishedReport, {
        executionId: options.executionId,
        attemptVersion: options.attemptVersion,
      });
    }
    return report;
  }
  const established =
    options.runId && options.restoredCompletion?.runId === options.runId
      ? options.restoredCompletion
      : null;
  if (established) {
    runId = established.runId;
    runEndsAt = established.runEndsAt;
    questTitle = established.questTitle;
    questCompleted = true;
    keyTxHash = established.transactionHash;
    completion = {
      bonusAmount: established.completionBonusGranted,
      rewardWallet: established.rewardWallet,
      ...(established.completionBonusWithheld
        ? { bonusWithheld: true as const }
        : {}),
    };
    tasks.push(...restoredTaskOutcomeById.values());
    return finish();
  }

  const list = await track(
    await session.call<{ runs: Array<Record<string, unknown>> }>(
      "/api/agent/v1/quests",
      // Without a stable key, every internal retry/continuation cycle of the
      // same targeted run re-pays x402 for an identical list read, shifting
      // wallet balances (and therefore the candidate stateVersion) out from
      // under an already-issued delegated-selection decision every time.
      options.runId
        ? { idempotencyKey: `list:${options.runId}:${wallet.address}` }
        : {},
    ),
  );
  if (!list.ok) {
    blockingCode = list.code;
    blockingReason = `Could not read available quests: ${list.code ?? list.message ?? "unknown error"}`;
    return finish();
  }

  const parsedList = questListSchema.safeParse(list.data);
  if (!parsedList.success) {
    blockingCode = "INVALID_GATEWAY_RESPONSE";
    blockingReason =
      "The quest list response was malformed, so no run was started.";
    return finish();
  }
  const runs = parsedList.data.runs;

  // A run that can no longer be worked takes no new action; what earlier
  // attempts recorded is reported as it stands, never as if nothing happened.
  const reportClosedRun = async (
    code: "RUN_CLOSED" | "RUN_NOT_FOUND",
    runTasks: QuestTask[] = [],
  ) => {
    await hydrateReceipts();
    const recorded = [...restoredTaskOutcomeById.values()];
    const listed = new Set(runTasks.map((task) => task.id));
    tasks.push(
      ...runTasks.map((task): TaskOutcome => {
        const base = {
          taskId: task.id,
          title: String(task.title ?? task.task_type ?? task.id),
          taskType: String(task.task_type ?? "unknown"),
        };
        const restored = restoredTaskOutcomeById.get(task.id);
        // A "not reached" placeholder is no record of the task, so a later attempt's evidence replaces it.
        if (restored && restored.code !== "NOT_ATTEMPTED") return restored;
        const attempt = [...timeline]
          .reverse()
          .find(
            (entry) =>
              entry.purpose === "quest_task" &&
              entry.taskId === task.id &&
              !entry.actionName.startsWith("approval:"),
          );
        // A transaction for the task is evidence of an attempt, never of a credit.
        return attempt
          ? {
              ...base,
              status: "failed",
              code: "RUN_CLOSED",
              ...(attempt.txHash ? { txHash: attempt.txHash } : {}),
              detail: closedAttemptDetail(attempt),
            }
          : {
              ...base,
              status: "skipped",
              code: "RUN_CLOSED",
              detail: "Not attempted before the run closed.",
            };
      }),
      ...recorded.filter((outcome) => !listed.has(outcome.taskId)),
    );
    const earlierActivity =
      recorded.length > 0 ||
      (options.restoredTimeline?.length ?? 0) > 0 ||
      (options.restoredSpend?.paidCalls ?? 0) +
        (options.restoredSpend?.discountedCalls ?? 0) >
        0;
    const unpaid = recorded
      .filter((outcome) => outcome.status === "reward_pending")
      .map((outcome) => outcome.title);
    const closed =
      code === "RUN_CLOSED"
        ? "This Daily Quest run has closed"
        : "This Daily Quest run is no longer open for you today";
    blockingCode = code;
    blockingReason = earlierActivity
      ? `${closed}, so I didn't send anything new in this attempt. The work recorded earlier in this run is unchanged.${
          unpaid.length
            ? ` The reward for ${unpaid.join(", ")} was never confirmed as paid.`
            : ""
        }`
      : `${closed}, so I didn't start it or send anything.`;
  };

  // An explicit run fails closed. Falling back to whatever else is eligible
  // would spend gas on a quest the caller did not ask for.
  if (options.runId) {
    const requested = runs.find((r) => r.id === options.runId);
    if (!requested) {
      await reportClosedRun("RUN_NOT_FOUND");
      return finish();
    }
  }

  const target = options.runId
    ? runs.find((r) => r.id === options.runId)
    : runs.find(
        (r) => (r.eligibility as { eligible?: boolean } | undefined)?.eligible,
      );

  if (!target) {
    blockingReason =
      runs.length === 0
        ? "No daily quest runs are open right now."
        : "No open run is currently eligible for this owner.";
    return finish();
  }

  runId = String(target.id);
  runEndsAt = typeof target.ends_at === "string" ? target.ends_at : null;
  questTitle =
    ((target.template as Record<string, unknown> | null)?.title as string) ??
    null;

  const questTasks = target.daily_quest_run_tasks as QuestTask[];
  if (config.walletProvider === "local") {
    await assertAgentNetwork(
      wallet,
      config,
      questTasks.every(
        (task) =>
          task.task_type === "uniswap_swap" &&
          task.task_config?.pair === "ETH_USDC",
      ),
    );
  }
  // The targeted list read replays its first response, so its end time, not its presence, shows a closed run.
  if (runEndsAt && Date.parse(runEndsAt) <= Date.now()) {
    await reportClosedRun("RUN_CLOSED", questTasks);
    return finish();
  }
  if (questTasks.length === 0) {
    blockingReason = "This run has no tasks configured.";
    return finish();
  }

  // Preflighted before the run is entered, not during it. Starting binds the
  // owner to this path for the day, so entering one the agent cannot finish
  // costs them the run they could have done by hand.
  const plan = questTasks
    .map((task) => planTask(task))
    .sort((a, b) => executionPriority(a) - executionPriority(b));

  if (!plan.some((step) => step.kind === "execute")) {
    for (const step of plan) {
      if (step.kind === "skip") tasks.push(step.outcome);
    }
    blockingCode = "NOTHING_EXECUTABLE";
    blockingReason =
      "No task in this run can be performed by this agent, so the run was not started.";
    return finish();
  }

  const askToRetryUnfinished = (
    code: string,
    titles: string[],
    blockedTaskId: string | null,
    detail?: string,
    facts?: OwnerQuestionFacts,
  ) => {
    const message = unfinishedRunMessage(
      code,
      titles,
      tasks.some((task) => task.status === "claimed"),
      detail,
    );
    blockingCode = code;
    blockingReason = `${message} The quest was not finalized and no completion key was granted.`;
    ownerQuestions.push({
      question: message,
      blockedTaskId,
      ...(facts ? { facts } : {}),
    });
  };

  const preflightRemaining = async (
    settledTaskIds: Set<string>,
  ): Promise<boolean> => {
    const preflightTasks = plan
      .filter(
        (step): step is Extract<PlannedTask, { kind: "execute" }> =>
          step.kind === "execute" && !settledTaskIds.has(step.task.id),
      )
      .map((step) => ({
        id: step.task.id,
        title: step.title,
        taskType: step.taskType,
        taskConfig: (step.task.task_config ?? {}) as Record<string, unknown>,
      }));

    const preflight = await observeCandidates({
      wallet,
      config,
      tasks: preflightTasks,
      settledTaskIds,
    });
    if (startingSpendable.length === 0) {
      startingSpendable = preflight.balances.map((balance) =>
        balance.asset === "ETH"
          ? assetAmount(
              "ETH",
              spendableEth(
                BigInt(balance.raw),
                config.minNativeReserveRaw
                  ? BigInt(config.minNativeReserveRaw)
                  : undefined,
              ).spendable,
              balance.decimals,
              null,
            )
          : balance,
      );
    }
    if (preflight.fatalBlockers.length > 0) {
      const blocker = preflight.fatalBlockers[0]!;
      blockingCode = blocker.code;
      blockingReason = `${blocker.message} The quest was not started.`;
      return false;
    }
    if (preflight.ownerBlockers.length > 0) {
      const blocker = preflight.ownerBlockers[0]!;
      const balances = preflight.balances
        .map((balance) => `${balance.asset} ${balance.formatted}`)
        .join(", ");
      const deficits = (blocker.deficits ?? [])
        .map((deficit) => `${deficit.asset} ${deficit.formatted}`)
        .join(", ");
      blockingCode = blocker.code;
      const fundingFacts: OwnerQuestionFacts = {
        ...(deficits ? { shortfall: deficits } : {}),
        walletBalances: balances,
        fundAddress: wallet.address,
      };
      // Also raised when a quote or vendor read failed, so it must not claim the wallet is short.
      if (blocker.code === "OWNER_PREREQUISITE_UNAVAILABLE") {
        const shortfall = deficits ? ` Shortfall: ${deficits}.` : "";
        blockingReason = `${blocker.message}${deficits ? ` Exact shortfall: ${deficits}.` : ""} Current wallet balances: ${balances}. A temporary pricing problem can also cause this. Fund ${wallet.address} if the wallet is short, then retry.`;
        ownerQuestions.push({
          question: `I couldn't safely prepare what this quest needs.${shortfall} Current wallet balances: ${balances}. Fund ${wallet.address} if the wallet is short. A temporary pricing problem can also cause this, so a retry may work without funding.`,
          blockedTaskId: blocker.taskId,
          facts: {
            ...fundingFacts,
            otherPossibleCause:
              "A price or vendor read failed, so a retry may work without funding.",
          },
        });
        return false;
      }
      blockingReason = `${blocker.message}${deficits ? ` Exact shortfall: ${deficits}.` : ""} Current wallet balances: ${balances}. Fund ${wallet.address}, then explicitly retry.`;
      ownerQuestions.push({
        question: `Fund ${wallet.address}, then tell me to retry this quest.`,
        blockedTaskId: blocker.taskId,
        facts: fundingFacts,
      });
      return false;
    }
    const timeBlockers = preflight.timeBlockers ?? [];
    const waiting = new Set(timeBlockers.map((blocker) => blocker.taskId));
    if (
      preflightTasks.length > 0 &&
      preflightTasks.every((task) => waiting.has(task.id))
    ) {
      askToRetryUnfinished(
        timeBlockers[0]!.code,
        preflightTasks.map((task) => task.title),
        timeBlockers[0]!.taskId,
        timeBlockers[0]!.message,
        timeBlockers[0]!.facts,
      );
      return false;
    }

    return true;
  };

  if (options.dryRun) {
    if (!(await preflightRemaining(new Set()))) return finish();
    for (const step of plan) {
      tasks.push(
        step.kind === "skip"
          ? step.outcome
          : {
              taskId: step.task.id,
              title: step.title,
              taskType: step.taskType,
              status: "skipped",
              code: "DRY_RUN",
              detail:
                "Dry run — the quest was not started and nothing was sent.",
            },
      );
    }
    blockingCode = "DRY_RUN";
    blockingReason =
      "Dry run completed without changing server or chain state.";
    return finish();
  }

  // What the server already counts as done.
  //
  // This is the only safe answer to "has this task settled": the chain shows a
  // balance, not a credited task, and a checkpoint is this process's own memory
  // rather than the record the reward is paid from. Without it, a restart or a
  // retry re-sends an action that already landed and spends the owner's funds
  // twice.
  const taskById = new Map(questTasks.map((task) => [task.id, task]));

  // A stable idempotency key on this paid read is what keeps an
  // already-issued delegated-selection decision valid across this run's own
  // internal retries: replaying it for free is what stops the run's own
  // metering costs from shifting wallet balances (and therefore the
  // candidate stateVersion) out from under that decision. `strict` controls
  // whether a failure here blocks the run (the mandatory first read) or is
  // absorbed silently (the optional post-staleness reconciliation below).
  const resolveServerSettlement = async (
    idempotencyKey: string,
    strict: boolean,
  ): Promise<{
    settledTaskIds: Set<string>;
    unclaimedRewards: Map<string, string>;
  } | null> => {
    const settled = await track(
      await session.call<{ completions?: RunCompletion[] }>(
        `/api/agent/v1/quests/${runId}`,
        { idempotencyKey },
      ),
    );
    if (!settled.ok) {
      if (strict) {
        blockingCode = settled.code ?? "RECONCILE_FAILED";
        blockingReason = `Could not read what this run has already settled, so nothing was re-sent: ${settled.message ?? settled.code}`;
      }
      return null;
    }
    const parsedSettled = runDetailSchema.safeParse(settled.data);
    if (!parsedSettled.success) {
      if (strict) {
        blockingCode = "INVALID_GATEWAY_RESPONSE";
        blockingReason =
          "The run detail response was malformed, so nothing was re-sent.";
      }
      return null;
    }
    const settledTaskIds = new Set<string>();
    const unclaimedRewards = new Map<string, string>();
    for (const completion of parsedSettled.data
      .completions as RunCompletion[]) {
      if (completion.submission_status !== "completed") continue;
      const taskId = completion.daily_quest_run_task_id;
      if (!taskId) continue;
      settledTaskIds.add(taskId);
      if (!completion.reward_claimed && completion.id) {
        unclaimedRewards.set(taskId, completion.id);
      }
    }
    return { settledTaskIds, unclaimedRewards };
  };

  // Verified earlier but never paid. Claiming is idempotent and needs no
  // transaction, so the reward is recovered without redoing the work.
  const claimAlreadySettled = async (
    taskId: string,
    completionId: string | undefined,
  ): Promise<TaskOutcome> => {
    const task = taskById.get(taskId)!;
    const base = {
      taskId,
      title: String(task.title ?? task.task_type ?? taskId),
      taskType: String(task.task_type ?? "unknown"),
    };
    if (!completionId) {
      // This execution's own earlier attempt already settled and claimed
      // this task and durably checkpointed the full outcome it reported —
      // reuse it verbatim rather than a bare reconstruction, so a restart's
      // report body matches that attempt's byte-for-byte. A task with no
      // remembered entry here settled outside this execution's own history
      // (an unrelated earlier run), where the bare status is already correct.
      const remembered = restoredTaskOutcomeById.get(taskId);
      return remembered ?? { ...base, status: "claimed" };
    }
    const recovered = await claimReward(
      session,
      wallet,
      config,
      completionId,
      track,
      claimSignatures[completionId],
      checkpointClaimSignature,
      ownerRetryCycle,
    );
    rememberClaimSignature(completionId, recovered);
    return recovered.ok
      ? {
          ...base,
          status: "claimed",
          rewardAmount: recovered.rewardAmount,
          ...attestationOf(recovered),
        }
      : {
          ...base,
          status: "reward_pending",
          code: recovered.code,
          detail: `Verified on an earlier attempt, but the reward claim failed and can be retried: ${recovered.detail ?? "unknown error"}`,
        };
  };

  // Fails closed: acting without knowing what already landed is the one
  // mistake that costs real money, and a retry of this read is free of it.
  const initialSettlement = await resolveServerSettlement(
    `detail:${runId}:${wallet.address}`,
    true,
  );
  if (!initialSettlement) return finish();
  const { settledTaskIds, unclaimedRewards } = initialSettlement;
  for (const taskId of settledTaskIds) {
    if (!taskById.has(taskId)) continue;
    tasks.push(await claimAlreadySettled(taskId, unclaimedRewards.get(taskId)));
  }

  // A restart's own checkpoint can know a task durably settled before the
  // stably-cached read above catches up: `detail:${runId}:${wallet.address}`
  // is deliberately reused across this run's own internal retries (see its
  // own comment) so an already-issued delegated-selection decision stays
  // valid, but that means it can still be serving the snapshot from BEFORE
  // this execution's crashed attempt broadcast anything — while
  // `restoredTaskOutcomeById` is that same attempt's own durably
  // checkpointed knowledge, strictly newer. Folding it in here, before
  // `executable` is computed below, is what keeps an already-resolved task
  // out of the delegated planner's candidates entirely — leaving it in
  // would find the candidate's balance-hash stale (the crashed attempt's
  // own broadcast moved it) and pay for an extra, non-cacheable
  // reconciliation read purely to relearn what this process already knows,
  // which also makes a restart's report diverge from the crashed attempt's
  // under the same idempotency key. Only "completed"/"claimed" are eligible:
  // nothing further can or should happen for them. "reward_pending" is
  // deliberately excluded even though it is durable and already-real — it is
  // the one status whose whole meaning is "retry this claim" (see
  // claimReward's restoredSignature branch and OWNER_REWARD_DECISION_REQUIRED
  // below), and claimAlreadySettled(taskId, undefined) never calls
  // claimReward — it only replays the remembered outcome verbatim. Folding a
  // reward_pending task in here would keep it out of `executable` forever,
  // permanently freezing a failed claim even after the owner explicitly asks
  // to retry it. Like "skipped"/"failed", it must still go through a genuine
  // retry, not be replayed forever.
  for (const [taskId, outcome] of restoredTaskOutcomeById) {
    if (settledTaskIds.has(taskId)) continue;
    if (!taskById.has(taskId)) continue;
    if (outcome.status !== "completed" && outcome.status !== "claimed") {
      continue;
    }
    settledTaskIds.add(taskId);
    tasks.push(await claimAlreadySettled(taskId, undefined));
  }

  const releasedReservedEffects = new Set<ActionTimelineEntry>();
  for (const entry of timeline) {
    if (entry.status !== "broadcasting") continue;
    const recovered = await options.transactionRecovery?.(entry);
    if (!recovered) continue;
    if (recovered.state === "reserved") {
      await recovered.release();
      releasedReservedEffects.add(entry);
      continue;
    }
    if (recovered.state === "released") {
      releasedReservedEffects.add(entry);
      continue;
    }
    if (recovered.state === "prepared") {
      if (!recovered.signedTransaction) {
        throw new Error("RECOVERABLE_PREPARED_TRANSACTION_MISSING_BYTES");
      }
      if (
        ethers.keccak256(recovered.signedTransaction).toLowerCase() !==
        recovered.transactionHash.toLowerCase()
      ) {
        throw new Error("RECOVERED_SIGNED_TRANSACTION_HASH_MISMATCH");
      }
      let broadcastHash: `0x${string}` | undefined;
      try {
        broadcastHash = await wallet.publicClient.sendRawTransaction({
          serializedTransaction: recovered.signedTransaction,
        });
      } catch (error) {
        try {
          await wallet.publicClient.getTransaction({
            hash: recovered.transactionHash,
          });
        } catch {
          throw error;
        }
      }
      if (
        broadcastHash &&
        broadcastHash.toLowerCase() !== recovered.transactionHash.toLowerCase()
      ) {
        throw new Error("RECOVERED_TRANSACTION_HASH_MISMATCH");
      }
      await recovered.submitted();
    }
    entry.status = "submitted";
    entry.txHash = recovered.transactionHash;
    await options.onProgress?.({
      actionTimeline: [...timeline],
      spend: currentSpend(),
    });
  }

  if (releasedReservedEffects.size) {
    activeDelegatedSelection = undefined;
    timeline.splice(
      0,
      timeline.length,
      ...timeline.filter((entry) => !releasedReservedEffects.has(entry)),
    );
    await options.onProgress?.({
      actionTimeline: [...timeline],
      spend: currentSpend(),
    });
  }

  // Retry answers "Retry only if the prepared transaction was not broadcast", so the owner has ruled those entries out.
  if (options.ownerResolution === "retry") {
    const ruledOut = timeline.filter(
      (entry) => entry.status === "broadcasting" && !entry.txHash,
    );
    if (ruledOut.length) {
      timeline.splice(
        0,
        timeline.length,
        ...timeline.filter((entry) => !ruledOut.includes(entry)),
      );
      await options.onProgress?.({
        actionTimeline: [...timeline],
        spend: currentSpend(),
      });
    }
  }

  const uncertainBroadcast = timeline.find(
    (entry) =>
      entry.status === "broadcasting" &&
      (entry.purpose === "prerequisite" || !settledTaskIds.has(entry.taskId)),
  );
  if (uncertainBroadcast) {
    blockingCode = "OWNER_TRANSACTION_RECONCILIATION_REQUIRED";
    blockingReason = `The agent prepared ${uncertainBroadcast.actionName}, but stopped before its transaction hash was durably recorded.`;
    ownerQuestions.push({
      question:
        "Check the agent wallet's recent activity. Retry only if the prepared transaction was not broadcast.",
      blockedTaskId: uncertainBroadcast.taskId,
    });
    await options.onProgress?.({
      actionTimeline: [...timeline],
      spend: currentSpend(),
    });
    return finish();
  }

  for (const entry of timeline) {
    if (
      (entry.status !== "submitted" && entry.status !== "confirmed") ||
      !entry.txHash
    ) {
      continue;
    }

    let receipt: Awaited<
      ReturnType<typeof wallet.publicClient.getTransactionReceipt>
    >;
    try {
      receipt = await wallet.publicClient.getTransactionReceipt({
        hash: entry.txHash as `0x${string}`,
      });
    } catch {
      blockingCode = "TX_CONFIRMATION_PENDING";
      blockingReason = `Transaction ${entry.txHash} is not final yet, so the agent will wait instead of replacing it.`;
      await options.onProgress?.({
        actionTimeline: [...timeline],
        spend: currentSpend(),
      });
      return finish();
    }

    const effect = await options.transactionRecovery?.(entry);
    const gasCostRaw =
      typeof receipt.gasUsed === "bigint" &&
      typeof receipt.effectiveGasPrice === "bigint"
        ? receiptGasCost(receipt).toString()
        : undefined;
    if (options.transactionRecovery && !effect) {
      blockingCode = "OWNER_TRANSACTION_RECONCILIATION_REQUIRED";
      blockingReason = `Transaction ${entry.txHash} has no unique durable effect reservation.`;
      await options.onProgress?.({
        actionTimeline: [...timeline],
        spend: currentSpend(),
      });
      return finish();
    }
    if (effect?.state === "reserved" || effect?.state === "released") {
      blockingCode = "OWNER_TRANSACTION_RECONCILIATION_REQUIRED";
      blockingReason = `Transaction ${entry.txHash} has an inconsistent durable effect reservation.`;
      await options.onProgress?.({
        actionTimeline: [...timeline],
        spend: currentSpend(),
      });
      return finish();
    }
    if (effect) {
      await effect.reconciled({
        transactionHash: entry.txHash as `0x${string}`,
        status: receipt.status,
        gasCostRaw,
      });
    }
    if (gasCostRaw) entry.gasCostRaw = gasCostRaw;

    if (receipt.status !== "success") {
      entry.status = "reverted";
      entry.detail = "The submitted transaction reverted on-chain.";
      const task = taskById.get(entry.taskId);
      if (entry.purpose === "quest_task" && task) {
        tasks.push({
          taskId: task.id,
          title: String(task.title ?? task.task_type ?? task.id),
          taskType: String(task.task_type ?? "unknown"),
          status: "failed",
          code: "TRANSACTION_REVERTED",
          detail: entry.detail,
          txHash: entry.txHash,
        });
      }
      blockingCode = "TRANSACTION_REVERTED";
      blockingReason = `Transaction ${entry.txHash} reverted on-chain; the worker will not replace it automatically.`;
      await options.onProgress?.({
        actionTimeline: [...timeline],
        spend: currentSpend(),
      });
      return finish();
    }

    entry.status = "confirmed";
    await options.onProgress?.({
      actionTimeline: [...timeline],
      spend: currentSpend(),
    });
    if (entry.purpose !== "quest_task" || settledTaskIds.has(entry.taskId)) {
      continue;
    }

    const task = taskById.get(entry.taskId);
    if (!task) continue;
    const taskOutcome = await settle({
      task,
      title: String(task.title ?? task.task_type ?? task.id),
      taskType: String(task.task_type ?? "unknown"),
      txHash: entry.txHash,
      wallet,
      config,
      session,
      runId,
      track,
      claimSignatures,
      checkpointClaimSignature,
      ownerRetryCycle,
    });
    tasks.push(taskOutcome);
    if (taskOutcome.status === "failed") {
      blockingCode = taskOutcome.code ?? "SETTLEMENT_FAILED";
      blockingReason =
        taskOutcome.detail ?? "A confirmed transaction could not be credited.";
      return finish();
    }
    settledTaskIds.add(entry.taskId);
  }

  if (!(await preflightRemaining(settledTaskIds))) return finish();

  await options.onQuestStartRequested?.();
  const start = await track(
    await session.call(`/api/agent/v1/quests/${runId}/start`, {
      method: "POST",
      idempotencyKey: `start:${runId}:${wallet.address}`,
    }),
  );
  // Every failure blocks, including PATH_ALREADY_SELECTED: that code is raised
  // only when the owner already claimed a *different* run in this alternative
  // group today, so continuing would spend gas on a swap for a run they are
  // not on. A restart of this same run does not raise it.
  if (!start.ok) {
    blockingCode = start.code;
    blockingReason =
      start.code === "ELIGIBILITY_UNAVAILABLE" && start.message
        ? start.message
        : `Could not start the run: ${start.message ?? start.code}`;
    tasks.push({
      taskId: "start",
      title: "Start the quest",
      taskType: "start",
      status: "failed",
      code: start.code,
      detail: start.message,
    });
    return finish();
  }
  await options.onQuestStarted?.();

  let historyContext: Awaited<ReturnType<typeof fetchAgentHistory>> | undefined;
  if (options.decisionAuthority !== "delegated_client") {
    try {
      historyContext = await fetchAgentHistory(wallet, config);
      historyNote = summarizeHistory(historyContext) ?? undefined;
    } catch {
      // Memory is a nicety; a run must never fail for want of it.
    }
  }

  const executable = plan.filter(
    (step): step is Extract<PlannedTask, { kind: "execute" }> =>
      step.kind === "execute" && !settledTaskIds.has(step.task.id),
  );

  const candidateTasks = executable.map((step) => ({
    id: step.task.id,
    title: step.title,
    taskType: step.taskType,
    taskConfig: (step.task.task_config ?? {}) as Record<string, unknown>,
  }));

  // A candidate that produced no progress is not offered again; together with
  // the settled set above, that is what stops the planner looping on the same
  // action until the budget is gone.
  const rejectedCandidateIds = new Set<string>();

  const observe = () =>
    observeCandidates({
      wallet,
      config,
      tasks: candidateTasks,
      settledTaskIds,
      rejectedCandidateIds,
    });

  if (
    options.decisionAuthority === "delegated_client" &&
    !activeDelegatedSelection &&
    executable.length > 0
  ) {
    const observation = await observe();
    if (observation.candidates.length > 0) {
      decisionFrameDraft = decisionDraft(observation);
      blockingCode = "EXTERNAL_DECISION_REQUIRED";
      blockingReason =
        "The external client must choose one current candidate before funds are used.";
      ownerQuestions = [
        {
          question: "Choose one candidate from the current decision frame.",
          blockedTaskId: null,
        },
      ];
      return finish();
    }
  }

  // The agent sequences the run itself: one wallet has to satisfy several
  // tasks that spend different tokens, so the order — and any swap needed to
  // afford a later task — is reasoning, not a fixed list.
  const planned: PlannerResult | null =
    executable.length === 0
      ? null
      : await planAndExecute({
          config,
          maxStateChanges: options.maxStateChanges ?? 1,
          tasks: candidateTasks,
          historyContext,
          observe,
          ...(options.decisionAuthority === "delegated_client" &&
          activeDelegatedSelection
            ? {
                delegatedSelection: {
                  candidateId: activeDelegatedSelection.candidateId,
                  expectedStateVersion:
                    activeDelegatedSelection.candidateStateVersion,
                  fingerprint: activeDelegatedSelection.fingerprint,
                },
              }
            : {}),
          executeCandidate: async (candidate, expectedStateVersion) => {
            let transactionIndex = 0;
            let pendingApprovalTimelineIndex: number | null = null;
            // Set when the candidate's own prepared transaction provably never reached the network.
            let preparedNotSent = false;
            const scopedWallet = withTransactionLifecycle(wallet, {
              lifecycleFor: () => {
                if (!options.transactionLifecycle) return undefined;
                const effectTimelineIndex =
                  pendingApprovalTimelineIndex ?? timelineIndex;
                return options.transactionLifecycle(
                  candidate,
                  transactionIndex++,
                  async (effectId) => {
                    if (effectTimelineIndex < 0) {
                      throw new Error("EFFECT_TIMELINE_MISSING");
                    }
                    timeline[effectTimelineIndex] = {
                      ...timeline[effectTimelineIndex]!,
                      effectId,
                    };
                    await options.onProgress?.({
                      actionTimeline: [...timeline],
                      spend: currentSpend(),
                    });
                  },
                );
              },
              onNotSent: () => {
                if (pendingApprovalTimelineIndex !== null) {
                  timeline.splice(pendingApprovalTimelineIndex, 1);
                  pendingApprovalTimelineIndex = null;
                } else if (timeline[timelineIndex]?.status === "broadcasting") {
                  preparedNotSent = true;
                }
              },
            });
            let timelineIndex = -1;
            const fundingSwaps = timeline.filter(
              (entry) =>
                entry.purpose === "prerequisite" &&
                entry.actionName === "p2e_uniswap_swap" &&
                (entry.status === "submitted" || entry.status === "confirmed"),
            ).length;
            const fundingLimit = config.maxFundingSwaps;
            let result =
              typeof fundingLimit === "number" &&
              candidate.purpose.kind === "prerequisite" &&
              candidate.actionName === "p2e_uniswap_swap" &&
              fundingSwaps >= fundingLimit
                ? actionResultSchema.parse({
                    status: "owner_required",
                    code: "FUNDING_SWAP_LIMIT",
                    message: `The run reached its ${fundingLimit}-swap preparation budget.`,
                  })
                : await executeBoundCandidate({
                    candidate,
                    expectedStateVersion,
                    wallet: scopedWallet,
                    config,
                    onTransactionPrepared: async () => {
                      timelineIndex =
                        timeline.push({
                          candidateId: candidate.candidateId,
                          actionName: candidate.actionName,
                          purpose: questPurpose(candidate.purpose).kind,
                          taskId: questTaskId(candidate.purpose),
                          status: "broadcasting",
                          ...(candidate.analysis.economics?.value.principal
                            ? {
                                principal:
                                  candidate.analysis.economics.value.principal,
                              }
                            : {}),
                        }) - 1;
                      try {
                        await options.onProgress?.({
                          actionTimeline: [...timeline],
                          spend: currentSpend(),
                        });
                      } catch (error) {
                        timeline.splice(timelineIndex, 1);
                        timelineIndex = -1;
                        throw error;
                      }
                    },
                    onApprovalTransaction: async ({ step, txHash }) => {
                      const actionName = `approval:${step}`;
                      const existing = timeline.findIndex(
                        (entry) =>
                          entry.candidateId === candidate.candidateId &&
                          entry.actionName === actionName &&
                          entry.status === "broadcasting",
                      );
                      const entry: ActionTimelineEntry = {
                        candidateId: candidate.candidateId,
                        actionName,
                        purpose: "prerequisite",
                        taskId: questTaskId(candidate.purpose),
                        status: txHash ? "submitted" : "broadcasting",
                        ...(txHash ? { txHash } : {}),
                      };
                      if (existing >= 0) {
                        timeline[existing] = {
                          ...entry,
                          ...(timeline[existing]?.effectId
                            ? { effectId: timeline[existing]!.effectId }
                            : {}),
                        };
                        if (!txHash) pendingApprovalTimelineIndex = existing;
                      } else {
                        const index = timeline.push(entry) - 1;
                        if (!txHash) pendingApprovalTimelineIndex = index;
                      }
                      if (txHash) pendingApprovalTimelineIndex = null;
                      await options.onProgress?.({
                        actionTimeline: [...timeline],
                        spend: currentSpend(),
                      });
                    },
                    onTransactionSubmitted: async ({ txHash }) => {
                      const submittedEntry: ActionTimelineEntry = {
                        candidateId: candidate.candidateId,
                        actionName: candidate.actionName,
                        purpose: questPurpose(candidate.purpose).kind,
                        taskId: questTaskId(candidate.purpose),
                        status: "submitted",
                        txHash,
                        ...(timelineIndex >= 0 &&
                        timeline[timelineIndex]?.effectId
                          ? { effectId: timeline[timelineIndex]!.effectId }
                          : {}),
                        ...(candidate.analysis.economics?.value.principal
                          ? {
                              principal:
                                candidate.analysis.economics.value.principal,
                            }
                          : {}),
                      };
                      if (timelineIndex >= 0) {
                        timeline[timelineIndex] = submittedEntry;
                      } else {
                        timelineIndex = timeline.push(submittedEntry) - 1;
                      }
                      await options.onProgress?.({
                        actionTimeline: [...timeline],
                        spend: currentSpend(),
                      });
                    },
                  });

            const prepared =
              timelineIndex >= 0 ? timeline[timelineIndex] : undefined;
            if (
              prepared?.status === "broadcasting" &&
              !resultTxHash(result) &&
              !preparedNotSent
            ) {
              result = actionResultSchema.parse({
                status: "owner_required",
                code: "OWNER_TRANSACTION_RECONCILIATION_REQUIRED",
                message:
                  "The transaction may have been broadcast. Check wallet activity before retrying.",
              });
            }
            const txHash = resultTxHash(result);
            const entry = {
              candidateId: candidate.candidateId,
              actionName: candidate.actionName,
              purpose: questPurpose(candidate.purpose).kind,
              taskId: questTaskId(candidate.purpose),
              status: result.status,
              ...(candidate.analysis.economics?.value.principal
                ? {
                    principal: candidate.analysis.economics.value.principal,
                  }
                : {}),
              ...(timelineIndex >= 0 && timeline[timelineIndex]?.effectId
                ? { effectId: timeline[timelineIndex]!.effectId }
                : {}),
              ...(txHash ? { txHash } : {}),
              ...("message" in result ? { detail: result.message } : {}),
            } satisfies ActionTimelineEntry;
            if (timelineIndex >= 0)
              timeline[timelineIndex] =
                prepared?.status === "broadcasting" &&
                !txHash &&
                !preparedNotSent
                  ? prepared
                  : entry;
            else timeline.push(entry);
            await hydrateReceipts();
            await options.onProgress?.({
              actionTimeline: [...timeline],
              spend: currentSpend(),
            });

            // A candidate that changed nothing must not be offered again, or the
            // planner can pick it forever without the run ever advancing.
            if (
              result.status !== "confirmed" &&
              result.status !== "submitted"
            ) {
              rejectedCandidateIds.add(candidate.candidateId);
              return { candidate, result };
            }

            // Only a quest task is submitted for verification. A prerequisite spends
            // gas to unblock a task and is never reported as completing one.
            if (result.status === "submitted") return { candidate, result };
            const purpose = candidate.purpose;
            if (purpose.kind !== "quest_task") {
              return { candidate, result };
            }

            const step = executable.find(
              (item) => item.task.id === purpose.taskId,
            );
            if (!step) return { candidate, result };

            const taskOutcome = await settle({
              task: step.task,
              title: step.title,
              taskType: step.taskType,
              txHash,
              wallet,
              config,
              session,
              runId,
              track,
              claimSignatures,
              checkpointClaimSignature,
              ownerRetryCycle,
            });
            settledTaskIds.add(step.task.id);
            return { candidate, result, taskOutcome };
          },
          askOwner: async () => {
            // Recorded in the report; the persistent worker is what turns this
            // into a durable decision the owner can answer later.
          },
        });

  ownerQuestions = planned?.questions ?? [];

  tasks.push(...(planned?.outcomes ?? []));

  // A delegated candidate goes stale the instant this run's own metering
  // spends the wallet balance it was chosen against — including on a
  // process's very first attempt, well before any crash. That is
  // indistinguishable, from here, from the task it targeted having been
  // durably settled by an earlier attempt of this same run. A fresh,
  // uncached read breaks the tie: if the server now shows the task done,
  // this converges on the same claimed/reward_pending outcome a clean run
  // would have reached, instead of misreporting durable work as skipped.
  if (
    (planned?.stopCode === "DECISION_STALE" ||
      planned?.stopCode === "CANDIDATE_INVALID") &&
    options.decisionAuthority === "delegated_client" &&
    activeDelegatedSelection
  ) {
    const reconciled = await resolveServerSettlement(
      `detail:${runId}:${wallet.address}:reconcile:${randomUUID()}`,
      false,
    );
    if (reconciled) {
      for (const step of executable) {
        if (tasks.some((t) => t.taskId === step.task.id)) continue;
        if (!reconciled.settledTaskIds.has(step.task.id)) continue;
        settledTaskIds.add(step.task.id);
        tasks.push(
          await claimAlreadySettled(
            step.task.id,
            reconciled.unclaimedRewards.get(step.task.id),
          ),
        );
      }
    }
  }

  for (const step of executable) {
    if (!tasks.some((t) => t.taskId === step.task.id)) {
      tasks.push({
        taskId: step.task.id,
        title: step.title,
        taskType: step.taskType,
        status: "skipped",
        code: "NOT_ATTEMPTED",
        detail: "The agent did not reach this task before it stopped.",
      });
    }
  }

  for (const step of plan) {
    if (step.kind === "skip") tasks.push(step.outcome);
  }

  const rewardPending = tasks.filter(
    (task) => task.status === "reward_pending",
  );
  // Finalizing is only on offer when the quest could complete; any other unfinished task blocks it.
  const completable = tasks.every(
    (task) =>
      task.status === "completed" ||
      task.status === "claimed" ||
      task.status === "reward_pending",
  );
  if (rewardPending.length > 0 && completable) {
    const platformUnfunded = rewardPending.some(
      (task) => task.code === PLATFORM_GAS_WALLET_INSUFFICIENT_FUNDS,
    );
    blockingCode = "OWNER_REWARD_DECISION_REQUIRED";
    blockingReason = platformUnfunded
      ? "Your reward claim is ready, but the platform's gas wallet has run out of ETH, so it can't be submitted yet. Your agent's signature is saved."
      : "Completed work is waiting on a reward claim. Retry the claim or finalize before the quest closes.";
    ownerQuestions.push({
      question: platformUnfunded
        ? "Your reward claim is ready, but the platform's gas wallet has run out of ETH, so it can't be submitted yet. Your agent's signature is saved. Retry once the platform wallet is funded, or finalize now and keep the completed quest without that reward?"
        : "Retry the pending reward claim, or finalize now and keep the completed quest without that reward?",
      blockedTaskId: rewardPending[0]!.taskId,
      facts: {
        cause: platformUnfunded
          ? "The platform's gas wallet has run out of ETH, so the reward claim cannot be submitted yet. The agent's signature is saved."
          : "The completed work's reward claim has not been confirmed yet.",
        ifFinalized: "The quest stays completed and this reward is forgone.",
      },
    });
    return finish();
  }
  const rejectedClaim = rewardPending.find(
    (task) => task.code === ATTESTATION_SIGNATURE_INVALID,
  );
  if (rejectedClaim) {
    askToRetryUnfinished(
      ATTESTATION_SIGNATURE_INVALID,
      [rejectedClaim.title],
      rejectedClaim.taskId,
    );
    return finish();
  }

  const allDone = tasks.every(
    (t) => t.status === "completed" || t.status === "claimed",
  );

  if (!allDone) {
    // A task only its owner can resolve has to stop the run and say so. Left
    // uncoded it reads as a transient fault, and the worker then retries a run
    // that can never finish on its own — forever, at the owner's expense.
    // A skip with a reason outranks a failure: it is a determination about the
    // task, where a failure is an incident that may not recur. "Never reached"
    // is neither, so it is not a reason at all.
    const decided = tasks.find(
      (t) => t.status === "skipped" && t.code && t.code !== "NOT_ATTEMPTED",
    );
    const stuck = decided ?? tasks.find((t) => t.status === "failed");
    const actionFailure = planned?.actions
      .map((action) => action.result)
      .find(
        (result) =>
          result.status !== "confirmed" && result.status !== "submitted",
      );
    // One ordered cause drives both fields. Resolved separately they drift, and a
    // report reading FUNDING_SWAP_LIMIT above prose that mentions no limit sends
    // the owner looking for a fault that is really a budget they chose.
    const cause: {
      code?: string;
      message?: string;
      detail?: string;
      facts?: OwnerQuestionFacts;
    } = planned?.ownerBlockers[0] ??
      planned?.fatalBlockers[0] ??
      (actionFailure && "code" in actionFailure ? actionFailure : undefined) ??
      (planned?.stopCode
        ? {
            code: planned.stopCode,
            message: PLANNER_STOP_MESSAGES[planned.stopCode],
          }
        : undefined) ??
      stuck ??
      planned?.timeBlockers[0] ?? { code: "RUN_INCOMPLETE" };
    blockingCode ??= cause.code;
    if (blockingCode && UNFINISHED_DECISION_CODES.has(blockingCode)) {
      const unfinished = tasks.filter(
        (t) => t.status !== "completed" && t.status !== "claimed",
      );
      askToRetryUnfinished(
        blockingCode,
        unfinished.map((t) => t.title),
        unfinished[0]?.taskId ?? null,
        cause.message,
        cause.facts,
      );
      return finish();
    }
    const explained = cause.message ?? cause.detail;
    blockingReason = explained
      ? `${explained} The quest was not finalized and no completion key was granted.`
      : "Some tasks were not completed, so the quest was not finalized and no completion key was granted.";
    return finish();
  }

  const finished = await track(
    await session.call<unknown>(`/api/agent/v1/quests/${runId}/complete`, {
      method: "POST",
      idempotencyKey: `finish:${runId}`,
    }),
  );

  if (finished.ok) {
    const parsed = parseQuestCompletion(finished.data);
    if (!parsed.ok) {
      blockingCode = parsed.code;
      blockingReason = `${parsed.reason} The quest was not recorded as complete.`;
      return finish();
    }
    questCompleted = true;
    keyTxHash = parsed.evidence.transactionHash;
    completion = {
      bonusAmount: parsed.evidence.completionBonusGranted,
      rewardWallet: parsed.evidence.rewardWallet,
      ...(parsed.evidence.completionBonusWithheld
        ? { bonusWithheld: true as const }
        : {}),
    };
    // Recorded before narration, so a crash before the report cannot lose a completion the run window may outlive.
    await options.onProgress?.({
      actionTimeline: [...timeline],
      spend: currentSpend(),
      tasks: [...tasks],
      completion: {
        runId,
        transactionHash: parsed.evidence.transactionHash,
        completionBonusGranted: parsed.evidence.completionBonusGranted,
        ...(parsed.evidence.completionBonusWithheld
          ? { completionBonusWithheld: true }
          : {}),
        rewardWallet: parsed.evidence.rewardWallet,
        runEndsAt,
        questTitle,
      },
    });
  } else {
    blockingCode = finished.code;
    const issuedKey = issuedKeyTxHash(finished.data);
    blockingReason = issuedKey
      ? `The completion key was issued (transaction ${issuedKey}), but the completion bonus was not awarded: ${finished.message ?? finished.code}`
      : `Tasks are done but the quest could not be finalized: ${finished.message ?? finished.code}`;
  }

  return finish();
}

/**
 * Vendor state is order-dependent: a sell zeroes fuel, an upgrade needs fuel,
 * and lighting up earns it. Task order within a run is arbitrary and the
 * verifier checks each task independently, so the agent picks an order that
 * does not strand one task on another's side effect.
 */

const ACTION_ORDER = [
  "vendor_buy",
  "vendor_light_up",
  "vendor_level_up",
  "uniswap_swap",
  "vendor_sell",
];

function executionPriority(step: PlannedTask): number {
  const taskType =
    step.kind === "execute" ? step.taskType : step.outcome.taskType;
  const index = ACTION_ORDER.indexOf(taskType);
  return index === -1 ? ACTION_ORDER.length : index;
}

type PlannedTask =
  | { kind: "skip"; outcome: TaskOutcome }
  | {
      kind: "execute";
      task: QuestTask;
      title: string;
      taskType: string;
      action: BoundAction;
      input: unknown;
    };

/** Everything decidable without spending money or gas. */
function planTask(task: QuestTask): PlannedTask {
  const taskType = String(task.task_type ?? "unknown");
  const title = String(task.title ?? taskType);
  const base = { taskId: task.id, title, taskType };

  const action = actionForTaskType(taskType);
  if (!action) {
    return {
      kind: "skip",
      outcome: {
        ...base,
        status: "skipped",
        code: "OWNER_ACTION_REQUIRED",
        detail: `This agent cannot perform '${taskType}' yet; it needs to be done in the app.`,
      },
    };
  }

  // Parsed rather than defaulted: guessing an amount or direction would send a
  // real transaction with the wrong terms, which then fails verification
  // anyway. The shape mirrors the verifier's own INVALID_TASK_CONFIG check.
  const parsed = action.parse(task.task_config);
  if (!parsed.ok) {
    return {
      kind: "skip",
      outcome: {
        ...base,
        status: "skipped",
        code: "INVALID_TASK_CONFIG",
        detail: parsed.reason,
      },
    };
  }

  return {
    kind: "execute",
    task,
    title,
    taskType,
    action,
    input: parsed.input,
  };
}

/**
 * Turn a confirmed on-chain action into a settled quest task.
 *
 * Split from execution because a candidate the planner ran and a task the
 * fallback ran reach this identically, and because only a `quest_task` purpose
 * gets here at all — a prerequisite spends gas without ever being submitted as
 * a completion.
 */
async function settleQuestTask(args: {
  task: QuestTask;
  title: string;
  taskType: string;
  txHash: string | null;
  marketNote?: string;
  wallet: AgentWallet;
  config: RunnerConfig;
  session: AgentSession;
  runId: string;
  track: <T extends { paid: boolean; discounted: boolean }>(r: T) => T;
  /**
   * Mutated in place: read before claiming (to reuse a signature this
   * execution's own earlier attempt already signed for this completion) and
   * written after (to remember whichever signature this attempt used), so
   * the caller's own accumulator — and the checkpoint built from it — stay
   * current without this function needing to return anything extra.
   */
  claimSignatures: Record<string, ClaimAttestationSignature>;
  ownerRetryCycle?: number;
  checkpointClaimSignature(
    completionId: string,
    signature: ClaimAttestationSignature,
  ): Promise<void>;
}): Promise<TaskOutcome> {
  const { task, title, taskType, txHash, marketNote } = args;
  const {
    wallet,
    config,
    session,
    runId,
    track,
    claimSignatures,
    checkpointClaimSignature,
  } = args;
  const base = { taskId: task.id, title, taskType };

  const completed = track(
    await session.call<{ completionId: string }>(
      "/api/agent/v1/tasks/complete",
      {
        method: "POST",
        idempotencyKey: txHash
          ? `complete:${txHash}`
          : `complete:${runId}:${task.id}`,
        body: {
          dailyQuestRunId: runId,
          dailyQuestRunTaskId: task.id,
          transactionHash: txHash,
        },
      },
    ),
  );

  if (!completed.ok) {
    return {
      ...base,
      status: "failed",
      code: completed.code,
      detail: completed.message,
      ...(txHash ? { txHash } : {}),
    };
  }

  const parsedCompletion = z
    .object({ completionId: z.string().min(1).optional() })
    .passthrough()
    .safeParse(completed.data ?? {});
  if (!parsedCompletion.success) {
    return {
      ...base,
      status: "failed",
      code: "INVALID_GATEWAY_RESPONSE",
      detail: "The task completion response was malformed.",
      ...(txHash ? { txHash } : {}),
    };
  }
  const completionId = parsedCompletion.data.completionId;
  if (!completionId) {
    return {
      ...base,
      status: "completed",
      ...(txHash ? { txHash } : {}),
      marketNote,
    };
  }

  // The task is already credited at this point. A claim failure downgrades the
  // outcome but must not discard the completion.
  const claimed = await claimReward(
    session,
    wallet,
    config,
    completionId,
    track,
    claimSignatures[completionId],
    checkpointClaimSignature,
    args.ownerRetryCycle,
  );
  if (claimed.usedSignature)
    claimSignatures[completionId] = claimed.usedSignature;
  // Verified on-chain and credited, but the xDG is not in the owner's hands.
  // Reporting that as completed tells them they were paid when they were not;
  // the claim is idempotent, so this state is the retry signal.
  if (!claimed.ok) {
    return {
      ...base,
      status: "reward_pending",
      code: claimed.code,
      detail: `Task verified, but the reward claim failed and can be retried: ${claimed.detail ?? "unknown error"}`,
      ...(txHash ? { txHash } : {}),
      marketNote,
    };
  }

  return {
    ...base,
    status: "claimed",
    ...(txHash ? { txHash } : {}),
    rewardAmount: claimed.rewardAmount,
    ...attestationOf(claimed),
    marketNote,
  };
}

function attestationOf(
  claim: ClaimResult,
): Pick<TaskOutcome, "attestationUid" | "attestationUrl"> {
  return {
    ...(claim.attestationUid ? { attestationUid: claim.attestationUid } : {}),
    ...(claim.attestationUrl ? { attestationUrl: claim.attestationUrl } : {}),
  };
}

type ClaimResult = {
  ok: boolean;
  code?: string;
  detail?: string;
  rewardAmount?: number;
  attestationUid?: string;
  attestationUrl?: string;
  /**
   * The delegated attestation this call signed — or reused, when a restored
   * one was supplied — so a caller can durably remember it for a later
   * attempt of this same completion within this same execution's history.
   * Absent when nothing was ever signed (e.g. EAS is disabled, or signing
   * itself failed before a signature existed).
   */
  usedSignature?: ClaimAttestationSignature;
};

/**
 * A previously-signed delegated attestation, JSON-safe so it round-trips
 * through a durable checkpoint unchanged.
 */
export interface ClaimAttestationSignature {
  requestKey?: string;
  refreshCycle?: number;
  signature: string;
  attester: string;
  recipient: string;
  schemaUid: string;
  data: string;
  deadline: string;
  expirationTime: string;
  revocable: boolean;
  refUID: string;
  chainId: number;
  network: string;
}

const claimDataSchema = z
  .object({
    rewardAmount: z.number().finite().optional(),
    // A malformed proof field must not cost the owner the reward amount.
    attestationUid: z
      .string()
      .regex(/^0x[a-fA-F0-9]{64}$/)
      .nullable()
      .optional()
      .catch(undefined),
    attestationScanUrl: attestationUrlSchema
      .nullable()
      .optional()
      .catch(undefined),
  })
  .passthrough();

const CLAIM_ATTEMPTS = 3;
const CLAIM_BACKOFF_MS = [1_000, 4_000];

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A claim worth sending again: transport, contention, or a pending receipt. */
function isRetryableClaimFailure(result: {
  status: number;
  code?: string;
  retryable?: boolean;
}): boolean {
  if (
    result.code === ATTESTATION_SIGNATURE_INVALID ||
    result.code === "ALREADY_CLAIMED"
  )
    return false;
  if (result.retryable) return true;
  if (result.code === PLATFORM_GAS_WALLET_INSUFFICIENT_FUNDS) return false;
  if (result.status === 0 || result.status >= 500) return true;
  if (result.status === 409) return true;
  return result.code === "ATTESTATION_UNRESOLVED";
}

/**
 * Two-step by design: the server returns exactly what to sign, so the agent
 * never reconstructs EAS encoding from the web client.
 */
async function claimReward(
  session: AgentSession,
  wallet: AgentWallet,
  config: RunnerConfig,
  completionId: string,
  track: <T extends { paid: boolean; discounted: boolean }>(r: T) => T,
  restoredSignature?: ClaimAttestationSignature,
  checkpointSignature?: (
    completionId: string,
    signature: ClaimAttestationSignature,
  ) => Promise<void>,
  ownerRetryCycle?: number,
): Promise<ClaimResult> {
  // Retried, because the reward is only claimable while the run window is open
  // and nothing else will try again before it closes. The key is stable per
  // signature, so the gateway settles the original attempt rather than charging
  // for each retry.
  const submitClaim = async (savedSignature?: ClaimAttestationSignature) => {
    const {
      requestKey,
      refreshCycle: _refreshCycle,
      ...attestationSignature
    } = savedSignature ?? {};
    let last!: Awaited<
      ReturnType<typeof session.call<{ rewardAmount?: number }>>
    >;

    for (let attempt = 0; attempt < CLAIM_ATTEMPTS; attempt += 1) {
      last = track(
        await session.call<{ rewardAmount?: number }>(
          "/api/agent/v1/tasks/claim",
          {
            method: "POST",
            // Keyed by the signature: a replay of the same signed claim dedupes, and a fresh signature after expiry is a new request.
            idempotencyKey: savedSignature
              ? (requestKey ??
                `claim:${completionId}:${savedSignature.deadline}`)
              : `claim:${completionId}`,
            body: savedSignature
              ? { completionId, attestationSignature }
              : { completionId },
          },
        ),
      );

      if (last.ok || !isRetryableClaimFailure(last)) return last;
      if (attempt < CLAIM_ATTEMPTS - 1) await delay(CLAIM_BACKOFF_MS[attempt]!);
    }

    return last;
  };

  const readClaim = (
    result: Awaited<ReturnType<typeof submitClaim>>,
    usedSignature?: ClaimAttestationSignature,
  ): ClaimResult => {
    const parsed = claimDataSchema.safeParse(result.data ?? {});
    const data = parsed.success ? parsed.data : {};
    return {
      ok: result.ok || result.code === "ALREADY_CLAIMED",
      code: result.code,
      detail: result.message,
      rewardAmount: data.rewardAmount,
      ...(data.attestationUid ? { attestationUid: data.attestationUid } : {}),
      ...(data.attestationScanUrl
        ? { attestationUrl: data.attestationScanUrl }
        : {}),
      ...(usedSignature ? { usedSignature } : {}),
    };
  };

  const submitAndReadClaim = async (
    attestationSignature?: ClaimAttestationSignature,
  ): Promise<ClaimResult> => {
    let submitted: Awaited<ReturnType<typeof submitClaim>>;
    try {
      submitted = await submitClaim(attestationSignature);
    } catch (error) {
      return {
        ok: false,
        code: "CLAIM_SUBMISSION_FAILED",
        detail: error instanceof Error ? error.message : String(error),
        ...(attestationSignature
          ? { usedSignature: attestationSignature }
          : {}),
      };
    }
    return readClaim(submitted, attestationSignature);
  };

  const signAndSubmit = async (
    rejectedSignature?: ClaimAttestationSignature,
  ): Promise<ClaimResult> => {
    const intentResponse = track(
      await session.call<Record<string, unknown>>(
        `/api/agent/v1/tasks/claim/${completionId}/intent`,
      ),
    );
    if (intentResponse.code === "ALREADY_CLAIMED") return { ok: true };

    // Nothing to attest on this deployment, so the claim stands on its own.
    if (intentResponse.code === "EAS_DISABLED") {
      return submitAndReadClaim();
    }

    const parsedIntent = z
      .object({
        easContractAddress: z.string().regex(/^0x[a-fA-F0-9]{40}$/),
        chainId: z.union([
          z.number().int().positive(),
          z.string().regex(/^\d+$/),
        ]),
        network: z.string().min(1),
        request: z
          .object({
            schema: z.string().min(1),
            recipient: z.string().min(1),
            expirationTime: z
              .union([z.string(), z.number(), z.bigint()])
              .optional(),
            revocable: z.boolean(),
            refUID: z.string().min(1),
            data: z.string().min(1),
            deadline: z.union([z.string(), z.number(), z.bigint()]),
          })
          .passthrough(),
      })
      .passthrough()
      .safeParse(intentResponse.intent);
    if (!parsedIntent.success) {
      return {
        ok: false,
        code: intentResponse.code ?? "INVALID_GATEWAY_RESPONSE",
        detail: intentResponse.message ?? "no signing intent returned",
      };
    }
    const intent = parsedIntent.data;

    let attestationSignature: ClaimAttestationSignature;
    try {
      const request = intent.request;
      const provider = createStaticJsonRpcProvider(
        config.rpcUrl,
        config.chainId,
      );
      const eas = new EAS(String(intent.easContractAddress));
      eas.connect(provider);

      // A shim signer rather than a raw key: the EAS SDK builds the exact typed
      // data (domain, types, nonce, version) and the wallet signs it, so a
      // CDP-custodied agent works identically to a local one and neither path
      // hand-rolls EIP-712.
      const signer = {
        getAddress: async () => wallet.address,
        signTypedData: async (
          domain: Record<string, unknown>,
          types: Record<string, unknown>,
          value: Record<string, unknown>,
        ) => {
          const primaryType =
            Object.keys(types).find((key) => key !== "EIP712Domain") ??
            "Attest";
          return wallet.signTypedData({
            domain,
            types,
            primaryType,
            message: value,
          });
        },
      };

      const delegated = await eas.getDelegated();
      const response = await delegated.signDelegatedAttestation(
        {
          schema: String(request.schema),
          recipient: String(request.recipient),
          expirationTime: BigInt(String(request.expirationTime ?? "0")),
          revocable: Boolean(request.revocable),
          refUID: String(request.refUID),
          data: String(request.data),
          deadline: BigInt(String(request.deadline)),
          value: 0n,
        },
        signer as never,
      );

      const signature =
        typeof response.signature === "string"
          ? response.signature
          : ethers.Signature.from(response.signature as never).serialized;

      // A signature the contract cannot recover to the agent reverts on-chain only after the paid claim call.
      const recovered = ethers.verifyTypedData(
        response.domain,
        response.types,
        response.message,
        signature,
      );
      const matches =
        ethers.getAddress(recovered) === ethers.getAddress(wallet.address);
      if (!matches) {
        return {
          ok: false,
          code: "ATTESTATION_SIGNING_FAILED",
          detail: `The attestation signature recovers to ${recovered}, not the agent wallet`,
        };
      }

      attestationSignature = {
        signature,
        attester: wallet.address,
        recipient: String(request.recipient),
        schemaUid: String(request.schema),
        data: String(request.data),
        deadline: String(request.deadline),
        expirationTime: String(request.expirationTime ?? "0"),
        revocable: Boolean(request.revocable),
        refUID: String(request.refUID),
        chainId: Number(intent.chainId),
        network: String(intent.network),
      };
      if (rejectedSignature) {
        if (signature === rejectedSignature.signature) {
          return {
            ok: false,
            code: ATTESTATION_SIGNATURE_INVALID,
            detail:
              "The refreshed signing intent produced the same rejected signature.",
            usedSignature: rejectedSignature,
          };
        }
        const fingerprint = createHash("sha256")
          .update(signature)
          .digest("hex");
        attestationSignature.requestKey = `claim:${completionId}:${fingerprint}`;
        attestationSignature.refreshCycle = ownerRetryCycle;
      }
    } catch (error) {
      return {
        ok: false,
        code: "ATTESTATION_SIGNING_FAILED",
        detail: error instanceof Error ? error.message : String(error),
      };
    }

    try {
      await checkpointSignature?.(completionId, attestationSignature);
    } catch (error) {
      return {
        ok: false,
        code: "CLAIM_SIGNATURE_CHECKPOINT_FAILED",
        detail: error instanceof Error ? error.message : String(error),
      };
    }

    return submitAndReadClaim(attestationSignature);
  };

  const deadlineMs = Number(restoredSignature?.deadline) * 1000;
  const first =
    restoredSignature && Date.now() < deadlineMs
      ? await submitAndReadClaim(restoredSignature)
      : await signAndSubmit();
  if (first.code !== ATTESTATION_SIGNATURE_INVALID || !first.usedSignature)
    return first;
  if (
    first.usedSignature.requestKey &&
    (ownerRetryCycle === undefined ||
      first.usedSignature.refreshCycle === ownerRetryCycle)
  )
    return first;
  return signAndSubmit(first.usedSignature);
}

/**
 * Reporting is unpriced and best-effort: an owner must still learn what
 * happened even when the agent ran out of funds or lost its permissions.
 *
 * The idempotency key identifies one worker cycle's report, not wall-clock
 * time: `executionId` is the durable execution lease's own identity, and
 * `attemptVersion` is worker.ts's own logical cycle counter (`cycleSeq`),
 * not the lease's raw SQL `stateVersion` — that version also bumps on a
 * resumed cycle's harmless, idempotent re-hydration of an already-confirmed
 * candidate, so two publishes of the very same logical cycle could
 * otherwise observe different values — and not the separate `attempts`
 * backoff counter either, which deliberately skips a `CYCLE_BOUND_REACHED`
 * continuation and would collide two genuinely different reports on the
 * same identity. `attemptVersion` only advances when worker.ts's own
 * terminal checkpoint lands with a report, so a crash before that
 * checkpoint leaves it unchanged for the restart to inherit, and a crashed
 * attempt's publish agrees with its retry's. A caller with no durable
 * execution (e.g. a one-shot CLI run with no crash/retry semantics to
 * protect) falls back to a fixed placeholder, which is safe precisely
 * because such a caller never retries.
 */
export function canonicalReportPayload(
  report: RunReport,
): CanonicalReportPayload {
  return {
    dailyQuestRunId: report.runId,
    succeeded: report.succeeded,
    questCompleted: report.questCompleted,
    headline: report.narrative.headline,
    summary: report.narrative.summary,
    nextSteps: report.narrative.nextSteps,
    narrativeSource: report.narrative.source,
    tasks: report.tasks,
    actions: report.actionTimeline ?? [],
    executionState: report.succeeded
      ? "completed"
      : report.ownerQuestions?.length
        ? "decision_required"
        : "failed",
    paidCalls: report.totalPaidCalls,
    discountedCalls: report.discountedCalls,
    blockingReason: report.blockingReason ?? null,
    ownerQuestions: report.ownerQuestions ?? [],
    spend: report.spend!,
    completion: report.questCompleted
      ? {
          txHash: report.keyTxHash ?? null,
          bonusAmount: report.completion?.bonusAmount ?? 0,
          rewardWallet: report.completion?.rewardWallet ?? null,
          ...(report.completion?.bonusWithheld
            ? { bonusWithheld: true as const }
            : {}),
        }
      : null,
  };
}

export async function publishReport(
  session: AgentSession,
  report: CanonicalReportPayload,
  attempt: { executionId?: string; attemptVersion?: number },
): Promise<boolean> {
  try {
    const published = await session.call("/api/agent/v1/reports", {
      method: "POST",
      idempotencyKey: `report:${report.dailyQuestRunId ?? "none"}:${attempt.executionId ?? "no-execution"}:${attempt.attemptVersion ?? 0}`,
      body: report,
    });
    return published.ok;
  } catch {
    // Never let reporting failure mask the run's own outcome.
    return false;
  }
}

function closedAttemptDetail({
  status,
  txHash,
}: Pick<ActionTimelineEntry, "status" | "txHash">): string {
  if (status === "broadcasting" && !txHash) {
    return "Its transaction was prepared, but not known to have been sent before the run closed, so the task was not credited.";
  }
  if (status === "confirmed") {
    return "Its transaction confirmed on-chain, but the run closed before the task was verified, so it was not credited.";
  }
  if (status === "reverted") {
    return "Its transaction reverted on-chain, so the task was not completed or credited.";
  }
  if (status === "submitted" || status === "broadcasting") {
    return "Its transaction was sent but not confirmed before the run closed, so the task was not credited.";
  }
  return "It was attempted but not completed before the run closed, so it was not credited.";
}

export function completedReportPayload(
  payload: CanonicalReportPayload | undefined,
  runId: string | undefined,
): CanonicalReportPayload | null {
  return payload &&
    runId &&
    payload.dailyQuestRunId === runId &&
    payload.succeeded === true &&
    payload.questCompleted === true &&
    payload.executionState === "completed" &&
    payload.completion !== null &&
    typeof payload.completion === "object"
    ? payload
    : null;
}

export function reportFromCanonicalPayload(
  payload: CanonicalReportPayload,
  agent: { address: string; provider: string },
): RunReport {
  return {
    runId: payload.dailyQuestRunId,
    questTitle: null,
    agentAddress: agent.address,
    walletProvider: agent.provider,
    tasks: payload.tasks,
    questCompleted: payload.questCompleted,
    keyTxHash: payload.completion?.txHash ?? null,
    ...(payload.completion
      ? {
          completion: {
            bonusAmount: payload.completion.bonusAmount,
            rewardWallet: payload.completion.rewardWallet,
            ...(payload.completion.bonusWithheld
              ? { bonusWithheld: true as const }
              : {}),
          },
        }
      : {}),
    totalPaidCalls: payload.paidCalls,
    discountedCalls: payload.discountedCalls,
    ...(payload.blockingReason
      ? { blockingReason: payload.blockingReason }
      : {}),
    ...(payload.ownerQuestions.length
      ? { ownerQuestions: payload.ownerQuestions }
      : {}),
    ...(payload.actions.length ? { actionTimeline: payload.actions } : {}),
    spend: payload.spend,
    narrative: {
      headline: payload.headline,
      summary: payload.summary,
      nextSteps: payload.nextSteps,
      source: payload.narrativeSource,
    },
    succeeded: payload.succeeded,
  };
}
