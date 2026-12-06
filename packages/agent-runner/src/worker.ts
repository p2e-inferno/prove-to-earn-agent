import { randomUUID } from "crypto";
import { z } from "zod";
import { AgentSession } from "./session";
import { assertAgentNetwork } from "./network";
import {
  canonicalReportPayload,
  publishReport,
  reportFromCanonicalPayload,
  runDailyQuest,
  type CanonicalReportPayload,
  type EstablishedCompletion,
  type RunReport,
  type ClaimAttestationSignature,
} from "./run";
import { parseRunSpend, type RunSpend } from "./spend";
import { assetAmount } from "./actions/types";
import {
  narrateRun,
  type ActionTimelineEntry,
  type RunFacts,
  type TaskOutcome,
} from "./brain";
import { issuedKeyTxHash, parseQuestCompletion } from "./completion";
import type { AgentWallet, TransactionLifecycle } from "./wallet";
import type { UncertainPayment, X402PaymentLifecycle } from "./paid-fetch";
import type { RunnerConfig } from "./config";

/** Immediate in-process retries before the failure is persisted for later. */
const IMMEDIATE_RETRY_MS = [1_000, 4_000];
const PERSISTED_RETRY_BASE_MS = 30_000;
const PERSISTED_RETRY_CAP_MS = 300_000;
/** Discovery is the priciest read in the system, and runs are made once a day. */
const DISCOVERY_TTL_MS = 300_000;
/** A worker runs for days; its own history must not be what exhausts it. */
const MAX_TRACKED_CYCLES = 100;

export type FailureClass =
  | "retryable"
  | "agent_resolvable"
  | "time_dependent"
  | "owner_required"
  | "fatal";

const executionStatusSchema = z.enum([
  "planning",
  "running",
  "waiting_retry",
  "decision_required",
  "finalizing",
  "completed",
  "failed",
  "expired",
]);
export type ExecutionStatus = z.infer<typeof executionStatusSchema>;

/** What the gateway returns when a lease is taken or recovered. */
const acquisitionSchema = z
  .object({
    outcome: z.enum(["acquired", "busy", "forbidden", "terminal", "waiting"]),
    execution_id: z.string().uuid().optional(),
    attempt_token: z.string().uuid().optional(),
    state_version: z.number().int().nonnegative().optional(),
    status: executionStatusSchema.optional(),
    checkpoint: z.record(z.unknown()).optional(),
    recovered: z.boolean().optional(),
    next_retry_at: z.string().optional(),
  })
  .passthrough();

const checkpointSchema = z
  .object({
    outcome: z.string(),
    state_version: z.number().int().nonnegative().optional(),
    status: executionStatusSchema.optional(),
  })
  .passthrough();

export interface WorkerLease {
  executionId: string;
  attemptToken: string;
  stateVersion: number;
  status: ExecutionStatus;
  checkpoint: Record<string, unknown>;
  recovered: boolean;
}

export interface WorkerOptions {
  runId?: string;
  /** Stop after this many polls. Omitted means run until stopped. */
  maxCycles?: number;
  signal?: AbortSignal;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /**
   * Overrides the session `AgentWorker` otherwise constructs itself.
   * Production never sets this — it exists so a crash/retry test can wrap
   * the real session and inject a deterministic failure right after a
   * specific gateway call durably lands, without touching any other
   * production code path. Inert when unset.
   */
  session?: AgentSession;
  requiredExecutionMode?: "owner_invoked" | "scheduled";
  decisionAuthority?: "platform_chat" | "delegated_client";
  commandId?: string;
  transactionLifecycle?(input: {
    candidate: import("./actions/types").ActionCandidate;
    transactionIndex: number;
    onEffectReserved: (effectId: string) => Promise<void>;
    executionId: string;
    delegatedSelection: {
      frameId: string;
      fingerprint: string;
    };
  }): TransactionLifecycle;
  transactionRecovery?(input: {
    executionId: string;
  }): NonNullable<import("./run").RunOptions["transactionRecovery"]>;
  paymentLifecycle?(executionId: string): X402PaymentLifecycle;
  onHeartbeat?(input: { executionId: string }): Promise<void>;
  onQuestStarted?(input: { executionId: string }): Promise<void>;
  onQuestStartRequested?(input: { executionId: string }): Promise<void>;
  /** Display-only: receives each checkpointed action timeline; a throw here never affects the run. */
  onActionTimeline?(timeline: ActionTimelineEntry[]): void;
  /** Display-only: told when a task's verification and reward claim start; a throw here never affects the run. */
  onTaskSettling?(task: Pick<TaskOutcome, "taskId" | "title">): void;
  /** Display-only: receives each task outcome as it settles; a throw here never affects the run. */
  onTaskSettled?(task: TaskOutcome): void;
}

export interface WorkerCycle {
  outcome:
    | "ran"
    | "busy"
    | "forbidden"
    | "terminal"
    | "no_work"
    | "waiting"
    | "continue"
    | "retry_scheduled"
    | "decision_required"
    | "network_failed";
  runId?: string;
  report?: RunReport;
  failureClass?: FailureClass;
  detail?: string;
  code?: string;
  /** Set on `waiting`: what the server is holding the run for. */
  status?: ExecutionStatus;
  /** Set on `waiting` when the server has scheduled the next attempt. */
  retryAt?: string;
}

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

// A display hook is best-effort: its failure must never fail a run step.
function displayOnly<T>(hook: ((value: T) => void) | undefined): (value: T) => void {
  return (value) => {
    try {
      hook?.(value);
    } catch {
      return;
    }
  };
}

/** Exact codes that need the owner, matched before any pattern can mistake them for transient faults. */
const OWNER_REQUIRED_CODES = new Set([
  "ATTESTATION_SIGNATURE_INVALID",
  "OWNER_PREREQUISITE_UNAVAILABLE",
  "VENDOR_PAUSED",
  "VENDOR_SALE_LIMIT_REACHED",
  "PLANNER_STEP_LIMIT",
  "RUN_INCOMPLETE",
]);

/**
 * Where a failure goes next.
 *
 * The distinction is operational, not cosmetic: a retryable fault should come
 * back in seconds, an owner-required one must stop and wait for a human, and a
 * fatal one must never be retried at all. Collapsing them is how a worker
 * either burns gas in a loop or silently abandons recoverable work.
 */
const TRANSIENT_CODE =
  /TIMEOUT|RATE_LIMIT|UNREACHABLE|TRANSPORT|UNAVAILABLE|CONTENTION|IN_FLIGHT|LEASE/;

export function classifyFailure(code: string | undefined): FailureClass {
  if (!code) return "retryable";
  const normalized = code.toUpperCase();
  if (OWNER_REQUIRED_CODES.has(normalized)) return "owner_required";

  if (TRANSIENT_CODE.test(normalized)) {
    return "retryable";
  }
  if (/APPROVAL_FAILED/.test(normalized)) {
    return "agent_resolvable";
  }
  if (/PAUSED|COOLDOWN|PENDING|NOT_YET|TIME/.test(normalized)) {
    return "time_dependent";
  }
  if (
    /KEYHOLDER|OWNER|SELECTION_REQUIRED|DECISION_REQUIRED|CHECKIN_NOT_FOUND|ADDRESS_MISMATCH|INSUFFICIENT_(?:FUNDS|UP|DG|USDC|ETH)|TRIAL_EXHAUSTED|INELIGIBLE|ACCOUNT_FLAGGED|FUNDING|NOT_OWNED|PAYMENT_RECONCILIATION/.test(
      normalized,
    )
  ) {
    return "owner_required";
  }
  if (
    /GATEWAY_MISCONFIGURED|X402_(?:PAYMENT_)?VALIDATION_FAILED|X402_(?:CONFIGURATION|PAYER)_MISMATCH|DAILY_QUEST_WALLET_MISMATCH|REWARD_WALLET_MISMATCH|RUN_CLOSED|RUN_CANCELLED|UNSUPPORTED|INVALID|NOT_FOUND|ALREADY_SELECTED|NOTHING_EXECUTABLE|REVOKED|EXPIRED|FORBIDDEN/.test(
      normalized,
    )
  ) {
    return "fatal";
  }
  return "retryable";
}

/** Exponential from 30s, capped at 5 minutes. */
export function retryDelayMs(attempt: number): number {
  const exponent = Math.max(0, attempt - 1);
  return Math.min(
    PERSISTED_RETRY_BASE_MS * 2 ** exponent,
    PERSISTED_RETRY_CAP_MS,
  );
}

const REPORT_PUBLICATION_FAILED = "REPORT_PUBLICATION_FAILED";

// The exact payload and identity of a completed run's report that has not been saved yet.
interface PendingReport {
  payload: CanonicalReportPayload;
  attemptVersion: number;
  attempts: number;
}

function pendingReportOf(value: unknown): PendingReport | null {
  if (!value || typeof value !== "object") return null;
  const pending = value as Partial<PendingReport>;
  return pending.payload &&
    typeof pending.payload === "object" &&
    Number.isInteger(pending.attemptVersion)
    ? {
        payload: pending.payload,
        attemptVersion: Number(pending.attemptVersion),
        attempts: Number(pending.attempts ?? 0),
      }
    : null;
}

function establishedCompletionOf(
  value: unknown,
  runId: string,
): EstablishedCompletion | undefined {
  const completion = value as Partial<EstablishedCompletion> | null;
  return completion?.runId === runId
    ? (completion as EstablishedCompletion)
    : undefined;
}

// Only a failure the completion service may still answer differently is worth finalizing again.
function finalizeRecoverable(call: {
  status: number;
  code?: string;
  retryable?: boolean;
}): boolean {
  if (call.status === 0 || call.status >= 500 || call.retryable === true) {
    return true;
  }
  return Boolean(call.code) && TRANSIENT_CODE.test(call.code!.toUpperCase());
}

interface FinalizeCall {
  paid: boolean;
  discounted: boolean;
  paidAmountRaw?: string;
  savedAmountRaw?: string;
}

function finalizeCallOf(value: unknown): FinalizeCall {
  const call = (value ?? {}) as Partial<FinalizeCall>;
  return {
    paid: call.paid === true,
    discounted: call.discounted === true,
    ...(typeof call.paidAmountRaw === "string"
      ? { paidAmountRaw: call.paidAmountRaw }
      : {}),
    ...(typeof call.savedAmountRaw === "string"
      ? { savedAmountRaw: call.savedAmountRaw }
      : {}),
  };
}

function unfinalizedDetail(
  code: string,
  detail: string | null,
  rawTasks: unknown,
  keyTxHash: string | null = null,
): string {
  const tasks = Array.isArray(rawTasks) ? (rawTasks as TaskOutcome[]) : [];
  const credited = tasks.some((task) => task.status === "claimed");
  const unpaid = tasks
    .filter((task) => task.status === "reward_pending")
    .map((task) => task.title);
  const reason =
    code === "RUN_CLOSED"
      ? "The Daily Quest closed before its completion could be recorded"
      : `The platform did not record the quest's completion${detail ? ` (${detail})` : ""}`;
  return [
    keyTxHash
      ? `The completion key was issued (transaction ${keyTxHash}), but the completion bonus was not awarded${detail ? ` (${detail})` : ""}.`
      : `${reason}, so no completion key or bonus was issued.`,
    credited ? "Task rewards already credited stay credited." : null,
    unpaid.length
      ? `The reward for ${unpaid.join(", ")} was never confirmed as paid.`
      : null,
  ]
    .filter(Boolean)
    .join(" ");
}

function withUnresolvedPayments(
  spend: RunSpend,
  unresolved: UncertainPayment[],
): RunSpend {
  const { unresolvedPayments: _previous, ...rest } = spend;
  return unresolved.length ? { ...rest, unresolvedPayments: unresolved } : rest;
}

function priorReportOf(
  checkpoint: Record<string, unknown>,
): Partial<CanonicalReportPayload> | null {
  return checkpoint.reportPayload &&
    typeof checkpoint.reportPayload === "object"
    ? (checkpoint.reportPayload as Partial<CanonicalReportPayload>)
    : null;
}

function finalizeBaseSpend(
  checkpoint: Record<string, unknown>,
  report?: RunReport,
): RunSpend | null {
  return (
    report?.spend ??
    parseRunSpend(checkpoint.spend) ??
    parseRunSpend(priorReportOf(checkpoint)?.spend)
  );
}

/** The decision cycle's facts, with the completion the platform confirmed and the call that confirmed it. */
function finalizedFacts(
  runId: string,
  checkpoint: Record<string, unknown>,
  evidence: EstablishedCompletion,
  call: FinalizeCall,
  wallet: AgentWallet,
  report?: RunReport,
): RunFacts {
  const prior = priorReportOf(checkpoint);
  const priorSpend =
    parseRunSpend(checkpoint.spend) ??
    report?.spend ??
    parseRunSpend(prior?.spend);
  const spend = priorSpend
    ? {
        ...priorSpend,
        paidCalls: priorSpend.paidCalls + (call.paid ? 1 : 0),
        discountedCalls: priorSpend.discountedCalls + (call.discounted ? 1 : 0),
        apiSpent: assetAmount(
          "USDC",
          BigInt(priorSpend.apiSpent.raw) + BigInt(call.paidAmountRaw ?? "0"),
          6,
          null,
        ),
        ...(priorSpend.apiSaved || call.savedAmountRaw
          ? {
              apiSaved: assetAmount(
                "USDC",
                BigInt(priorSpend.apiSaved?.raw ?? "0") +
                  BigInt(call.savedAmountRaw ?? "0"),
                6,
                null,
              ),
            }
          : {}),
      }
    : undefined;
  const tasks =
    report?.tasks ??
    prior?.tasks ??
    (Array.isArray(checkpoint.tasks)
      ? (checkpoint.tasks as TaskOutcome[])
      : []);
  const actionTimeline =
    report?.actionTimeline ??
    prior?.actions ??
    (Array.isArray(checkpoint.actionTimeline)
      ? (checkpoint.actionTimeline as ActionTimelineEntry[])
      : undefined);
  return {
    runId,
    questTitle: report?.questTitle ?? evidence.questTitle,
    agentAddress: wallet.address,
    walletProvider: wallet.provider,
    tasks,
    questCompleted: true,
    keyTxHash: evidence.transactionHash,
    completion: {
      bonusAmount: evidence.completionBonusGranted,
      rewardWallet: evidence.rewardWallet,
      ...(evidence.completionBonusWithheld
        ? { bonusWithheld: true as const }
        : {}),
    },
    totalPaidCalls:
      (report?.totalPaidCalls ?? prior?.paidCalls ?? 0) + (call.paid ? 1 : 0),
    discountedCalls:
      (report?.discountedCalls ?? prior?.discountedCalls ?? 0) +
      (call.discounted ? 1 : 0),
    runEndsAt: report?.runEndsAt ?? evidence.runEndsAt,
    ...(actionTimeline?.length ? { actionTimeline } : {}),
    ...(spend ? { spend } : {}),
  };
}

function statusForFailure(failure: FailureClass): ExecutionStatus {
  if (failure === "owner_required") return "decision_required";
  if (failure === "fatal") return "failed";
  return "waiting_retry";
}

/**
 * Durable execution of one run, holding a lease the whole time.
 *
 * The lease is what makes a second worker safe: it receives `busy` rather than
 * racing, and an expired lease is recoverable precisely because every effect
 * underneath is already idempotent.
 */
export class AgentWorker {
  private readonly session: AgentSession;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private renewTimer: ReturnType<typeof setInterval> | null = null;
  private renewals = 0;
  private renewalFailed = false;
  private discovery: { at: number; runId: string | null } | null = null;
  private readonly finishedRunIds = new Set<string>();

  constructor(
    private readonly wallet: AgentWallet,
    private readonly config: RunnerConfig,
    private readonly options: WorkerOptions = {},
  ) {
    this.session = options.session ?? new AgentSession(wallet, config);
    this.sleep = options.sleep ?? defaultSleep;
    this.now = options.now ?? Date.now;
  }

  /** Startup gate: nothing runs until the chain is the one we think it is. */
  async preflight(): Promise<void> {
    await assertAgentNetwork(
      this.wallet,
      this.config,
      this.config.walletProvider === "local",
    );
    if (this.options.requiredExecutionMode) {
      const mode = await this.session.executionMode();
      if (mode !== this.options.requiredExecutionMode) {
        throw new Error(
          `Agent execution mode is ${mode}, not ${this.options.requiredExecutionMode}`,
        );
      }
    }
  }

  private async acquire(runId: string): Promise<WorkerLease | WorkerCycle> {
    const response = await this.session.call<Record<string, unknown>>(
      `/api/agent/v1/quests/${runId}/execution`,
      {
        method: "POST",
        idempotencyKey: `execution-acquire:${runId}:${this.wallet.address}`,
        body: { operation: "acquire" },
      },
    );

    if (!response.ok) {
      if (response.code === "EXECUTION_BUSY") return { outcome: "busy", runId };
      if (response.code === "EXECUTION_FORBIDDEN") {
        return { outcome: "forbidden", runId };
      }
      return {
        outcome: "retry_scheduled",
        runId,
        failureClass: classifyFailure(response.code),
        detail: response.message,
        ...(response.code ? { code: response.code } : {}),
      };
    }

    const parsed = acquisitionSchema.safeParse(
      (response.data as { execution?: unknown })?.execution ?? response.data,
    );
    if (!parsed.success) {
      return {
        outcome: "retry_scheduled",
        runId,
        failureClass: "retryable",
        detail: "The execution lease response could not be read.",
      };
    }

    const data = parsed.data;
    if (data.outcome === "busy") return { outcome: "busy", runId };
    if (data.outcome === "forbidden") return { outcome: "forbidden", runId };
    if (data.outcome === "terminal") {
      const kept =
        data.status === "completed" && data.execution_id
          ? pendingReportOf(data.checkpoint?.pendingReport)
          : null;
      // A report kept when its run closed is delivered under its original identity, never re-narrated.
      if (kept) {
        await publishReport(this.session, kept.payload, {
          executionId: data.execution_id,
          attemptVersion: kept.attemptVersion,
        });
      }
      return { outcome: "terminal", runId };
    }
    // Backed off, or waiting on its owner. The server owns that decision so
    // every worker honours it identically.
    if (data.outcome === "waiting") {
      return {
        outcome: "waiting",
        runId,
        ...(data.status ? { status: data.status } : {}),
        ...(data.next_retry_at ? { retryAt: data.next_retry_at } : {}),
      };
    }
    if (!data.execution_id || !data.attempt_token) {
      return {
        outcome: "retry_scheduled",
        runId,
        failureClass: "retryable",
        detail: "The lease came back without an execution to work on.",
      };
    }

    return {
      executionId: data.execution_id,
      attemptToken: data.attempt_token,
      stateVersion: data.state_version ?? 0,
      status: data.status ?? "planning",
      checkpoint: data.checkpoint ?? {},
      recovered: data.recovered ?? false,
    };
  }

  private async checkpoint(
    runId: string,
    lease: WorkerLease,
    patch: {
      status: ExecutionStatus;
      checkpoint: Record<string, unknown>;
      nextRetryAt?: string | null;
      pendingDecision?: Record<string, unknown> | null;
      decisionDeadline?: string | null;
      lastError?: Record<string, unknown> | null;
      releaseLease?: boolean;
    },
  ): Promise<boolean> {
    if (this.renewalFailed) throw new Error("Execution lease renewal failed");
    const response = await this.session.call<Record<string, unknown>>(
      `/api/agent/v1/quests/${runId}/execution`,
      {
        method: "POST",
        idempotencyKey: `execution-checkpoint:${lease.executionId}:${lease.attemptToken}:${lease.stateVersion}`,
        body: {
          operation: "checkpoint",
          executionId: lease.executionId,
          attemptToken: lease.attemptToken,
          expectedVersion: lease.stateVersion,
          status: patch.status,
          checkpoint: patch.checkpoint,
          nextRetryAt: patch.nextRetryAt ?? null,
          pendingDecision: patch.pendingDecision ?? null,
          decisionDeadline: patch.decisionDeadline ?? null,
          lastError: patch.lastError ?? null,
          releaseLease: patch.releaseLease ?? false,
        },
      },
    );

    if (!response.ok) throw new Error("Execution checkpoint was rejected");
    const parsed = checkpointSchema.safeParse(
      (response.data as { execution?: unknown })?.execution ?? response.data,
    );
    if (!parsed.success || parsed.data.outcome !== "saved") {
      throw new Error("Execution checkpoint was not saved");
    }
    lease.stateVersion = parsed.data.state_version ?? lease.stateVersion + 1;
    return true;
  }

  /** Renew while work is in flight, so a long run never loses its own lease. */
  private startRenewal(runId: string, lease: WorkerLease): void {
    this.renewalFailed = false;
    const interval = this.config.leaseRenewMs ?? 40_000;
    this.renewTimer = setInterval(() => {
      // Its own operation, and its own idempotency key per beat: sharing the
      // checkpoint path made the heartbeat race the run's own terminal write.
      this.renewals += 1;
      void this.session
        .call(`/api/agent/v1/quests/${runId}/execution`, {
          method: "POST",
          idempotencyKey: `execution-renew:${lease.executionId}:${lease.attemptToken}:${this.renewals}`,
          body: {
            operation: "renew",
            executionId: lease.executionId,
            attemptToken: lease.attemptToken,
          },
        })
        .then((response) => {
          if (!response.ok) this.renewalFailed = true;
        })
        .catch(() => {
          this.renewalFailed = true;
        });
    }, interval);
    // A heartbeat must never be the reason a process refuses to exit.
    this.renewTimer.unref?.();
  }

  private stopRenewal(): void {
    if (this.renewTimer) clearInterval(this.renewTimer);
    this.renewTimer = null;
  }

  /** One full attempt at one run, from lease to checkpoint. */
  async runOnce(runId: string): Promise<WorkerCycle> {
    const acquired = await this.acquire(runId);
    if ("outcome" in acquired) return acquired;
    const lease = acquired;
    if (this.options.paymentLifecycle) {
      this.session.setPaymentLifecycle(
        this.options.paymentLifecycle(lease.executionId),
      );
    }

    // Consumed here, not carried forward: an answer applies to the attempt it
    // unblocked, and leaving it in the checkpoint would replay it every cycle.
    const { ownerResolution, delegatedSelection, ...carried } =
      lease.checkpoint;
    lease.checkpoint = carried;

    const attempts = Number(carried.attempts ?? 0);
    // The report's own identity (see publishReport in run.ts), separate from
    // `attempts` above: `attempts` deliberately does not advance across a
    // CYCLE_BOUND_REACHED continuation (it drives retry backoff, and a
    // continuation is not a failure), so two genuinely different reports —
    // this cycle's and the next continuation's — would collide on it. This
    // counter advances on every terminal checkpoint that carries a report,
    // continuation included, and — like `attempts` — is only advanced by
    // this function's own terminal checkpoint below, never by
    // lease.stateVersion, which also bumps on a resumed cycle's harmless
    // re-hydration of an already-confirmed candidate and would make a
    // retry's publish disagree with the crashed attempt's.
    const cycleSeq = Number(carried.cycleSeq ?? 0);
    this.startRenewal(runId, lease);

    // A completed run whose report is not yet saved only needs that report delivered.
    const pendingReport = pendingReportOf(carried.pendingReport);
    if (pendingReport) {
      try {
        return await this.deliverReport(runId, lease, carried, pendingReport);
      } finally {
        this.stopRenewal();
      }
    }

    // The owner chose to stop retrying and take what the run has. Finalizing
    // secures the completion key; the unresolved reward stays recovery state.
    if (
      ownerResolution === "finalize" ||
      carried.finalizationPending === true
    ) {
      try {
        return await this.finalize(runId, lease, carried);
      } finally {
        this.stopRenewal();
      }
    }

    try {
      let report: RunReport | null = null;
      let lastError: unknown = null;
      let unsavedCompletedReport: CanonicalReportPayload | null = null;

      // Immediate retries cover a blip; anything past them is persisted so the
      // wait survives this process rather than being held in memory.
      for (
        let attempt = 0;
        attempt <= IMMEDIATE_RETRY_MS.length;
        attempt += 1
      ) {
        try {
          report = await runDailyQuest(this.wallet, this.config, {
            runId,
            ...(typeof ownerResolution === "string" ? { ownerResolution } : {}),
            executionId: lease.executionId,
            attemptVersion: cycleSeq,
            onTaskSettling: displayOnly(this.options.onTaskSettling),
            onTaskSettled: displayOnly(this.options.onTaskSettled),
            restoredTimeline: Array.isArray(carried.actionTimeline)
              ? (carried.actionTimeline as ActionTimelineEntry[])
              : [],
            restoredSpend: parseRunSpend(carried.spend) ?? undefined,
            restoredTaskOutcomes: Array.isArray(carried.tasks)
              ? (carried.tasks as TaskOutcome[])
              : [],
            restoredClaimSignatures:
              carried.claimSignatures &&
              typeof carried.claimSignatures === "object"
                ? (carried.claimSignatures as Record<
                    string,
                    ClaimAttestationSignature
                  >)
                : {},
            restoredReportPayload:
              carried.reportPayload &&
              Number(carried.reportPayloadCycleSeq) === cycleSeq &&
              typeof carried.reportPayload === "object"
                ? (carried.reportPayload as import("./run").CanonicalReportPayload)
                : undefined,
            restoredCompletion: establishedCompletionOf(
              carried.completionEvidence,
              runId,
            ),
            decisionAuthority: this.options.decisionAuthority,
            ...(this.options.paymentLifecycle ? { session: this.session } : {}),
            ...(delegatedSelection && typeof delegatedSelection === "object"
              ? {
                  delegatedSelection: delegatedSelection as {
                    candidateId: string;
                    candidateStateVersion: string;
                    fingerprint: string;
                  },
                }
              : {}),
            ...(this.options.transactionLifecycle &&
            delegatedSelection &&
            typeof delegatedSelection === "object"
              ? {
                  transactionLifecycle: (
                    candidate: import("./actions/types").ActionCandidate,
                    transactionIndex: number,
                    onEffectReserved: (effectId: string) => Promise<void>,
                  ) =>
                    this.options.transactionLifecycle!({
                      candidate,
                      transactionIndex,
                      onEffectReserved,
                      executionId: lease.executionId,
                      delegatedSelection: delegatedSelection as {
                        frameId: string;
                        fingerprint: string;
                      },
                    }),
                }
              : {}),
            ...(this.options.transactionRecovery
              ? {
                  transactionRecovery: this.options.transactionRecovery({
                    executionId: lease.executionId,
                  }),
                }
              : {}),
            onProgress: async ({
              actionTimeline,
              spend,
              tasks,
              claimSignatures,
              reportPayload,
              completion,
            }) => {
              const retainKnownHash = () => {
                if (actionTimeline.at(-1)?.txHash) {
                  carried.actionTimeline = actionTimeline;
                }
              };
              let saved: boolean;
              try {
                saved = await this.checkpoint(runId, lease, {
                  status: "running",
                  checkpoint: {
                    ...carried,
                    actionTimeline,
                    spend,
                    ...(tasks ? { tasks } : {}),
                    ...(claimSignatures ? { claimSignatures } : {}),
                    ...(reportPayload ? { reportPayload } : {}),
                    ...(reportPayload
                      ? { reportPayloadCycleSeq: cycleSeq }
                      : {}),
                    ...(completion ? { completionEvidence: completion } : {}),
                  },
                });
              } catch (error) {
                retainKnownHash();
                if (
                  reportPayload &&
                  establishedCompletionOf(carried.completionEvidence, runId)
                ) {
                  unsavedCompletedReport = reportPayload;
                }
                throw error;
              }
              if (!saved) {
                retainKnownHash();
                throw new Error("Transaction checkpoint was not saved");
              }
              carried.actionTimeline = actionTimeline;
              carried.spend = spend;
              if (tasks) carried.tasks = tasks;
              if (claimSignatures) carried.claimSignatures = claimSignatures;
              if (reportPayload) {
                carried.reportPayload = reportPayload;
                carried.reportPayloadCycleSeq = cycleSeq;
              }
              if (completion) carried.completionEvidence = completion;
              displayOnly(this.options.onActionTimeline)(actionTimeline);
              await this.options.onHeartbeat?.({
                executionId: lease.executionId,
              });
            },
            onQuestStarted: async () => {
              // Every cycle re-enters the run idempotently; the owner is told once per command.
              const announcedFor = this.options.commandId ?? "standalone";
              if (carried.questStartAnnouncedFor === announcedFor) return;
              await this.options.onQuestStarted?.({
                executionId: lease.executionId,
              });
              carried.questStartAnnouncedFor = announcedFor;
            },
            onQuestStartRequested: async () => {
              await this.options.onQuestStartRequested?.({
                executionId: lease.executionId,
              });
            },
          });
          break;
        } catch (error) {
          lastError = error;
          const delay = IMMEDIATE_RETRY_MS[attempt];
          if (delay === undefined || unsavedCompletedReport) break;
          await this.sleep(delay);
        }
      }

      if (
        !report &&
        unsavedCompletedReport &&
        (await this.closedAsCompleted(runId, lease))
      ) {
        await this.publishOrRetain(runId, lease.executionId, {
          payload: unsavedCompletedReport,
          attemptVersion: cycleSeq,
          attempts: 0,
        });
        return {
          outcome: "ran",
          runId,
          report: reportFromCanonicalPayload(
            unsavedCompletedReport,
            this.wallet,
          ),
        };
      }

      if (!report) {
        const detail =
          lastError instanceof Error ? lastError.message : String(lastError);
        const nextAttempt = attempts + 1;
        await this.checkpoint(runId, lease, {
          status: "waiting_retry",
          checkpoint: { ...carried, attempts: nextAttempt },
          nextRetryAt: new Date(
            this.now() + retryDelayMs(nextAttempt),
          ).toISOString(),
          lastError: { code: "RUN_THREW", detail },
          releaseLease: true,
        });
        return {
          outcome: "retry_scheduled",
          runId,
          failureClass: "retryable",
          detail,
        };
      }

      const boundedContinuation =
        !report.succeeded && report.blockingCode === "CYCLE_BOUND_REACHED";
      const terminalSuccess =
        report.succeeded && report.questCompleted === true;
      const failureCode =
        report.blockingCode ??
        (report.succeeded ? "RUN_INCOMPLETE" : undefined);
      const failure =
        terminalSuccess || boundedContinuation
          ? null
          : classifyFailure(failureCode);

      // Confirmed work is never discarded by a later failure: the checkpoint
      // records what landed, and only the unfinished part is retried.
      const checkpoint: Record<string, unknown> = {
        ...carried,
        attempts:
          failure && failure !== "fatal" && !boundedContinuation
            ? attempts + 1
            : attempts,
        cycleSeq: cycleSeq + 1,
        questCompleted: report.questCompleted,
        settledTaskIds: report.tasks
          .filter((task) => task.status === "claimed")
          .map((task) => task.taskId),
        rewardPendingTaskIds: report.tasks
          .filter((task) => task.status === "reward_pending")
          .map((task) => task.taskId),
        actionTimeline: report.actionTimeline ?? [],
        lastRunAt: this.now(),
        ...(report.runEndsAt ? { runEndsAt: report.runEndsAt } : {}),
      };

      if (boundedContinuation) {
        await this.checkpoint(runId, lease, {
          status: "waiting_retry",
          checkpoint,
          nextRetryAt: new Date(this.now()).toISOString(),
          lastError: null,
          releaseLease: true,
        });
        return { outcome: "continue", runId, report };
      }

      if (!failure) {
        // The completion stands whether or not its report was saved; only the delivery is retried.
        if (report.reportPublished === false) {
          return this.deliveryPending(
            runId,
            lease,
            checkpoint,
            {
              payload:
                Number(carried.reportPayloadCycleSeq) === cycleSeq &&
                carried.reportPayload &&
                typeof carried.reportPayload === "object"
                  ? (carried.reportPayload as CanonicalReportPayload)
                  : canonicalReportPayload(report),
              attemptVersion: cycleSeq,
              attempts: 0,
            },
            report,
          );
        }
        await this.checkpoint(runId, lease, {
          status: "completed",
          checkpoint,
          releaseLease: true,
        });
        return { outcome: "ran", runId, report };
      }

      // The deadline outranks the retry schedule: waiting past it loses the
      // key. A fatal run has nothing to secure, so it is never finalized here.
      if (report.blockingCode === "OWNER_REWARD_DECISION_REQUIRED") {
        const finalizedEarly = await this.finalizeBeforeDeadline(
          runId,
          lease,
          checkpoint,
          report,
        );
        if (finalizedEarly) return finalizedEarly;
      }

      const status = statusForFailure(failure);
      const nextAttempt = attempts + 1;
      const rewardDecision =
        report.blockingCode === "OWNER_REWARD_DECISION_REQUIRED";
      const runEndMs = report.runEndsAt ? Date.parse(report.runEndsAt) : NaN;
      const decisionDeadline =
        rewardDecision && Number.isFinite(runEndMs)
          ? new Date(
              runEndMs -
                (this.config.claimFinalizationBufferSeconds ?? 120) * 1000,
            ).toISOString()
          : null;
      const frameId = report.decisionFrameDraft ? randomUUID() : null;
      const expectedExecutionVersion = lease.stateVersion + 1;
      const frameCandidates = report.decisionFrameDraft?.candidates.map(
        (candidate) => ({
          candidateId: candidate.candidateId,
          frameId,
          expectedExecutionVersion,
          stateVersion: candidate.stateVersion,
          consequence: candidate.consequence,
          fingerprint: candidate.fingerprint,
          expiresAt: candidate.expiresAt,
          description: candidate.description,
          purpose: candidate.purpose,
          blockers: candidate.blockers,
        }),
      );
      const frameExpiresAt = frameCandidates?.reduce(
        (earliest, candidate) =>
          Date.parse(candidate.expiresAt) < Date.parse(earliest)
            ? candidate.expiresAt
            : earliest,
        frameCandidates[0]?.expiresAt ?? new Date(this.now()).toISOString(),
      );
      await this.checkpoint(runId, lease, {
        status,
        checkpoint,
        nextRetryAt:
          status === "waiting_retry"
            ? new Date(this.now() + retryDelayMs(nextAttempt)).toISOString()
            : null,
        pendingDecision:
          status === "decision_required"
            ? report.decisionFrameDraft && frameId
              ? {
                  version: 1,
                  kind: "action_selection",
                  frameId,
                  commandId: this.options.commandId,
                  executionId: lease.executionId,
                  expectedExecutionVersion,
                  candidates: frameCandidates,
                  expiresAt: frameExpiresAt,
                  balances: report.decisionFrameDraft.balances,
                  platformBlockers: report.decisionFrameDraft.platformBlockers,
                  ownerPolicyBlockers:
                    report.decisionFrameDraft.ownerPolicyBlockers,
                }
              : {
                  // The resolver matches on this id, so a decision written
                  // without one could never be answered by its owner.
                  id: randomUUID(),
                  code: failureCode ?? "OWNER_ACTION_REQUIRED",
                  question:
                    report.narrative.decision ??
                    report.ownerQuestions?.[0]?.question ??
                    report.blockingReason ??
                    "This run needs you before the agent can continue.",
                  ...(report.ownerQuestions?.[0]?.facts
                    ? { facts: report.ownerQuestions[0].facts }
                    : {}),
                  options: rewardDecision
                    ? ["retry", "finalize"]
                    : ["retry", "cancel"],
                }
            : null,
        decisionDeadline: frameExpiresAt ?? decisionDeadline,
        lastError: {
          code: failureCode ?? "UNKNOWN",
          detail: report.blockingReason ?? null,
        },
        releaseLease: true,
      });

      return {
        outcome:
          status === "decision_required"
            ? "decision_required"
            : "retry_scheduled",
        runId,
        report,
        failureClass: failure,
        detail: report.blockingReason,
      };
    } finally {
      this.stopRenewal();
    }
  }

  /**
   * Which run to work next, read through the same priced list the run uses.
   *
   * Cached, because that list is the top tier and a poll loop would otherwise
   * re-buy the same answer every interval for the whole day. A run already
   * finished is skipped outright rather than re-leased to be told so.
   */
  private async nextRunId(): Promise<string | null> {
    if (this.options.runId) {
      return this.finishedRunIds.has(this.options.runId)
        ? null
        : this.options.runId;
    }

    const cached = this.discovery;
    if (cached && this.now() - cached.at < DISCOVERY_TTL_MS) {
      if (!cached.runId || !this.finishedRunIds.has(cached.runId)) {
        return cached.runId;
      }
    }

    const list = await this.session.call<{
      runs: Array<Record<string, unknown>>;
    }>("/api/agent/v1/quests");
    if (!list.ok) return null;
    const eligible = (list.data?.runs ?? []).find(
      (run) =>
        (run.eligibility as { eligible?: boolean } | undefined)?.eligible &&
        !this.finishedRunIds.has(String(run.id)),
    );
    const runId = eligible ? String(eligible.id) : null;
    this.discovery = { at: this.now(), runId };
    return runId;
  }

  /**
   * Secure the completion key before the run closes.
   *
   * The per-task rewards are small next to the completion key and bonus, and
   * both are lost outright once the run ends. So inside the buffer the agent
   * stops retrying and finalizes with what it has, keeping the unresolved
   * reward as recovery state rather than reporting it as paid.
   */
  private async finalizeBeforeDeadline(
    runId: string,
    lease: WorkerLease,
    checkpoint: Record<string, unknown>,
    report: RunReport,
  ): Promise<WorkerCycle | null> {
    // Carried on the report, so learning the deadline costs no extra paid read.
    const deadline = report.runEndsAt ? Date.parse(report.runEndsAt) : NaN;
    if (!Number.isFinite(deadline)) return null;

    const bufferMs = (this.config.claimFinalizationBufferSeconds ?? 120) * 1000;
    if (this.now() < deadline - bufferMs) return null;

    return this.finalize(runId, lease, checkpoint, report);
  }

  /** Whether this execution was closed as completed while the worker still held its lease. */
  private async closedAsCompleted(
    runId: string,
    lease: WorkerLease,
  ): Promise<boolean> {
    const response = await this.session
      .call<Record<string, unknown>>(
        `/api/agent/v1/quests/${runId}/execution`,
        {
          method: "POST",
          idempotencyKey: `execution-acquire:${runId}:${this.wallet.address}`,
          body: { operation: "acquire" },
        },
      )
      .catch(() => null);
    if (!response?.ok) return false;
    const parsed = acquisitionSchema.safeParse(
      (response.data as { execution?: unknown })?.execution ?? response.data,
    );
    return (
      parsed.success &&
      parsed.data.outcome === "terminal" &&
      parsed.data.execution_id === lease.executionId &&
      parsed.data.status === "completed"
    );
  }

  // A completed run closed under the worker can no longer checkpoint its report, so it is published or retained on the closed run.
  private async keepReportOrPublish(
    runId: string,
    lease: WorkerLease,
    patch: Parameters<AgentWorker["checkpoint"]>[2],
    pending: PendingReport,
  ): Promise<"kept" | "published" | "retained"> {
    try {
      await this.checkpoint(runId, lease, patch);
      return "kept";
    } catch (error) {
      if (!(await this.closedAsCompleted(runId, lease))) throw error;
      return this.publishOrRetain(runId, lease.executionId, pending);
    }
  }

  private async publishOrRetain(
    runId: string,
    executionId: string,
    pending: PendingReport,
  ): Promise<"published" | "retained"> {
    const published = await publishReport(this.session, pending.payload, {
      executionId,
      attemptVersion: pending.attemptVersion,
    });
    if (published) return "published";
    const report = { ...pending, attempts: pending.attempts + 1 };
    const retained = await this.session
      .call(`/api/agent/v1/quests/${runId}/execution`, {
        method: "POST",
        idempotencyKey: `execution-retain:${executionId}:${report.attemptVersion}:${report.attempts}`,
        body: { operation: "retain_report", executionId, report },
      })
      .catch(() => null);
    if (!retained?.ok) {
      throw new Error(
        "The completed run's report could not be published or kept",
      );
    }
    return "retained";
  }

  /** Claim the completion key with whatever the run has, and stop retrying. */
  private async finalize(
    runId: string,
    lease: WorkerLease,
    checkpoint: Record<string, unknown>,
    report?: RunReport,
  ): Promise<WorkerCycle> {
    const { finalizationPending: resumed, ...base } = checkpoint;
    const recorded = establishedCompletionOf(base.completionEvidence, runId);
    if (recorded) {
      return this.completeFinalization(
        runId,
        lease,
        base,
        recorded,
        finalizeCallOf(base.finalizeCall),
        report,
      );
    }
    // Saved before the call, so a crash resumes finalization and never re-runs the quest.
    if (resumed !== true) {
      await this.checkpoint(runId, lease, {
        status: "finalizing",
        checkpoint: { ...base, finalizationPending: true },
        lastError: null,
      });
    }
    const restoredSpend = finalizeBaseSpend(base, report);
    this.session.restoreUnresolvedPayments(
      restoredSpend?.unresolvedPayments ?? [],
    );
    const finalized = await this.session.call<unknown>(
      `/api/agent/v1/quests/${runId}/complete`,
      { method: "POST", idempotencyKey: `finish:${runId}` },
    );
    const parsed = finalized.ok ? parseQuestCompletion(finalized.data) : null;
    const spend = restoredSpend
      ? withUnresolvedPayments(restoredSpend, this.session.unresolvedPayments())
      : null;
    const keyTxHash = parsed?.ok
      ? null
      : (issuedKeyTxHash(finalized.data) ??
        (typeof base.keyTxHash === "string" ? base.keyTxHash : null));
    const carried = {
      ...base,
      ...(spend ? { spend } : {}),
      ...(keyTxHash ? { keyTxHash } : {}),
    };

    if (!parsed?.ok) {
      const code = parsed ? parsed.code : (finalized.code ?? "FINALIZE_FAILED");
      const detail = parsed ? parsed.reason : (finalized.message ?? null);
      // Same operation, same key: a transient answer resumes finalization, never the quest.
      if (!parsed && finalizeRecoverable(finalized)) {
        const attempt = Number(base.finalizeAttempts ?? 0) + 1;
        await this.checkpoint(runId, lease, {
          status: "finalizing",
          checkpoint: {
            ...carried,
            finalizationPending: true,
            finalizeAttempts: attempt,
          },
          nextRetryAt: this.finalizeRetryAt(
            attempt,
            report?.runEndsAt ?? base.runEndsAt,
          ),
          lastError: { code, detail },
          releaseLease: true,
        });
        return {
          outcome: "retry_scheduled",
          runId,
          ...(report ? { report } : {}),
          failureClass: "retryable",
          detail:
            "Recording the quest's completion failed for now; it will be tried again.",
        };
      }
      await this.checkpoint(runId, lease, {
        status: "failed",
        checkpoint: {
          ...carried,
          finalizedAtDeadline: true,
          keyTxHash,
        },
        lastError: { code, detail },
        releaseLease: true,
      });
      return {
        outcome: "retry_scheduled",
        runId,
        ...(report ? { report } : {}),
        failureClass: "fatal",
        detail: unfinalizedDetail(
          code,
          detail,
          report?.tasks ?? base.tasks,
          keyTxHash,
        ),
      };
    }

    const evidence: EstablishedCompletion = {
      runId,
      transactionHash: parsed.evidence.transactionHash,
      completionBonusGranted: parsed.evidence.completionBonusGranted,
      ...(parsed.evidence.completionBonusWithheld
        ? { completionBonusWithheld: true }
        : {}),
      rewardWallet: parsed.evidence.rewardWallet,
      runEndsAt:
        report?.runEndsAt ??
        (typeof base.runEndsAt === "string" ? base.runEndsAt : null),
      questTitle: report?.questTitle ?? null,
    };
    const call: FinalizeCall = {
      paid: finalized.paid,
      discounted: finalized.discounted,
      ...(finalized.paidAmountRaw
        ? { paidAmountRaw: finalized.paidAmountRaw }
        : {}),
      ...(finalized.savedAmountRaw
        ? { savedAmountRaw: finalized.savedAmountRaw }
        : {}),
    };
    const confirmed = {
      ...carried,
      finalizedAtDeadline: true,
      questCompleted: true,
      keyTxHash: evidence.transactionHash,
      completionBonusGranted: evidence.completionBonusGranted,
      completionEvidence: evidence,
      finalizeCall: call,
    };
    // Recorded before narration, so a crash after the platform confirmed cannot lose the completion.
    await this.checkpoint(runId, lease, {
      status: "finalizing",
      checkpoint: { ...confirmed, finalizationPending: true },
      lastError: null,
    });
    return this.completeFinalization(
      runId,
      lease,
      confirmed,
      evidence,
      call,
      report,
    );
  }

  private async completeFinalization(
    runId: string,
    lease: WorkerLease,
    base: Record<string, unknown>,
    evidence: EstablishedCompletion,
    call: FinalizeCall,
    report?: RunReport,
  ): Promise<WorkerCycle> {
    const { finalizeCall: _counted, ...carried } = base;
    const publishSeq = Number(carried.cycleSeq ?? 0);
    const facts = finalizedFacts(
      runId,
      carried,
      evidence,
      call,
      this.wallet,
      report,
    );
    const finalReport: RunReport = {
      ...facts,
      narrative: await narrateRun(this.config, facts),
      succeeded: true,
    };
    const pending: PendingReport = {
      payload: canonicalReportPayload(finalReport),
      attemptVersion: publishSeq,
      attempts: 0,
    };
    const established = {
      ...carried,
      cycleSeq: publishSeq + 1,
      finalizedAtDeadline: true,
      questCompleted: true,
      keyTxHash: evidence.transactionHash,
      completionBonusGranted: evidence.completionBonusGranted,
      completionEvidence: evidence,
      ...(finalReport.spend ? { spend: finalReport.spend } : {}),
      pendingReport: pending,
    };
    // Saved before publishing, so a restart re-sends this exact report rather than narrating a new one.
    const kept = await this.keepReportOrPublish(
      runId,
      lease,
      { status: "finalizing", checkpoint: established, lastError: null },
      pending,
    );
    if (kept !== "kept") {
      return { outcome: "ran", runId, report: finalReport };
    }
    const delivered = await this.deliverReport(
      runId,
      lease,
      established,
      pending,
      finalReport,
    );
    return delivered.outcome === "ran"
      ? {
          ...delivered,
          detail:
            "Finalized with an unresolved task reward rather than losing the key.",
        }
      : delivered;
  }

  private finalizeRetryAt(attempt: number, runEndsAt: unknown): string {
    const next = this.now() + retryDelayMs(attempt);
    const end = typeof runEndsAt === "string" ? Date.parse(runEndsAt) : NaN;
    // A retry scheduled past the close could never succeed, so the last one lands just inside it.
    return new Date(
      Number.isFinite(end)
        ? Math.max(this.now() + 1_000, Math.min(next, end - 30_000))
        : next,
    ).toISOString();
  }

  private async deliverReport(
    runId: string,
    lease: WorkerLease,
    carried: Record<string, unknown>,
    pending: PendingReport,
    report?: RunReport,
  ): Promise<WorkerCycle> {
    const published = await publishReport(this.session, pending.payload, {
      executionId: lease.executionId,
      attemptVersion: pending.attemptVersion,
    });
    if (!published) {
      return this.deliveryPending(
        runId,
        lease,
        carried,
        { ...pending, attempts: pending.attempts + 1 },
        report,
      );
    }
    const { pendingReport: _delivered, ...completed } = carried;
    await this.checkpoint(runId, lease, {
      status: "completed",
      checkpoint: completed,
      lastError: null,
      releaseLease: true,
    });
    return {
      outcome: "ran",
      runId,
      report:
        report ?? reportFromCanonicalPayload(pending.payload, this.wallet),
    };
  }

  private async deliveryPending(
    runId: string,
    lease: WorkerLease,
    checkpoint: Record<string, unknown>,
    pending: PendingReport,
    report?: RunReport,
  ): Promise<WorkerCycle> {
    const detail =
      "The quest is complete, but its report has not been saved yet.";
    const kept = await this.keepReportOrPublish(
      runId,
      lease,
      {
        status: "finalizing",
        checkpoint: {
          ...checkpoint,
          questCompleted: true,
          pendingReport: pending,
        },
        nextRetryAt: new Date(
          this.now() + retryDelayMs(Math.max(1, pending.attempts)),
        ).toISOString(),
        lastError: { code: REPORT_PUBLICATION_FAILED, detail },
        releaseLease: true,
      },
      pending,
    );
    if (kept !== "kept") {
      return {
        outcome: "ran",
        runId,
        report:
          report ?? reportFromCanonicalPayload(pending.payload, this.wallet),
      };
    }
    return {
      outcome: "retry_scheduled",
      runId,
      ...(report ? { report } : {}),
      failureClass: "retryable",
      detail,
    };
  }

  /**
   * Poll until stopped.
   *
   * Never throws: a worker that dies on an unexpected error stops doing every
   * other owner's work too, so a bad cycle is recorded and the loop continues.
   */
  async start(): Promise<WorkerCycle[]> {
    await this.preflight();

    const cycles: WorkerCycle[] = [];
    const interval = this.config.pollIntervalMs ?? 30_000;

    for (let cycle = 0; ; cycle += 1) {
      if (this.options.signal?.aborted) break;
      if (
        this.options.maxCycles !== undefined &&
        cycle >= this.options.maxCycles
      ) {
        break;
      }

      try {
        const runId = await this.nextRunId();
        cycles.push(
          runId ? await this.runOnce(runId) : { outcome: "no_work" as const },
        );
      } catch (error) {
        cycles.push({
          outcome: "retry_scheduled",
          failureClass: "retryable",
          detail: error instanceof Error ? error.message : String(error),
        });
      }

      // Only a permission failure ends the worker. A terminal run means today's
      // work is done, not that this process should stop serving the next one.
      const last = cycles[cycles.length - 1];
      if (last?.outcome === "terminal" && last.runId) {
        this.finishedRunIds.add(last.runId);
      }
      if (cycles.length > MAX_TRACKED_CYCLES) cycles.shift();
      if (last?.outcome === "forbidden") break;

      const isLastCycle =
        this.options.maxCycles !== undefined &&
        cycle + 1 >= this.options.maxCycles;
      if (!isLastCycle) await this.sleep(interval);
    }

    return cycles;
  }
}
