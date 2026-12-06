import { base, baseSepolia, mainnet } from "viem/chains";
import type { RunReport } from "../run";
import type { WorkerCycle } from "../worker";
import { createStepReporter, type StepReporter } from "./run-steps";

// The backend registers local agents as owner_invoked; preflight refuses any other mode.
export const LOCAL_EXECUTION_MODE = "owner_invoked" as const;

export interface ExecutionWorker {
  preflight(): Promise<void>;
  runOnce(runId: string): Promise<WorkerCycle>;
}

export interface ExecutedTransaction {
  action: string;
  purpose: string;
  status: string;
  txHash: string | null;
  explorerUrl: string | null;
}

export interface LocalExecutionResult {
  runId: string;
  outcome: WorkerCycle["outcome"] | "cancelled" | "preflight_failed";
  questCompleted: boolean;
  cycles: number;
  summary: string;
  nextSteps: string[];
  detail?: string;
  code?: string;
  questTitle?: string | null;
  transactions: ExecutedTransaction[];
  tasks: Array<{
    taskId: string;
    title?: string;
    status: string;
    txHash: string | null;
    explorerUrl: string | null;
    rewardAmount?: number;
    attestationUrl?: string;
  }>;
  // Relayed to the owner verbatim; the agent never answers it.
  ownerDecision?: {
    question: string;
    facts?: unknown;
    resolveAt: string;
  };
}

export interface ExecutorOptions {
  createWorker(runId: string, display: StepReporter): ExecutionWorker;
  executionChainId: number;
  ownerConsoleUrl: string;
  maxCycles?: number;
}

const EXPLORERS: Record<number, string> = Object.fromEntries(
  [base, baseSepolia, mainnet].map((chain) => [
    chain.id,
    chain.blockExplorers.default.url,
  ]),
);

export function explorerTxUrl(chainId: number, txHash: string | null | undefined): string | null {
  const explorer = EXPLORERS[chainId];
  return explorer && txHash ? `${explorer}/tx/${txHash}` : null;
}

function waitingSummary(cycle: WorkerCycle, resolveAt: string): string {
  if (cycle.status === "decision_required") {
    return `P2E Inferno is holding this run for a decision only the owner can make. The owner can resolve it at ${resolveAt}; then ask me to continue.`;
  }
  const retryAt = cycle.retryAt ? new Date(cycle.retryAt) : null;
  if (retryAt && !Number.isNaN(retryAt.getTime())) {
    return `P2E Inferno has scheduled this run's next attempt for ${retryAt.toISOString().slice(11, 16)} UTC. Nothing needs the owner; ask me to continue after that time.`;
  }
  return (
    "P2E Inferno is holding this run: it is waiting for the owner's decision or for a scheduled retry time. " +
    `If a decision is pending, the owner can resolve it at ${resolveAt}; then ask me to continue.`
  );
}

// Cancellation only stops further cycles, so a broadcast transaction is reconciled, never re-sent.
export class LocalExecutor {
  private active: {
    runId: string;
    cycle: number;
    cancelRequested: boolean;
    startedAt: string;
    lastProgress: string;
  } | null = null;
  private readonly history: LocalExecutionResult[] = [];

  constructor(private readonly options: ExecutorOptions) {}

  isRunning(): boolean {
    return this.active !== null;
  }

  status(): {
    running: null | { runId: string; cycle: number; startedAt: string; lastProgress: string; cancelRequested: boolean };
    recent: LocalExecutionResult[];
  } {
    return {
      running: this.active ? { ...this.active } : null,
      recent: this.history.slice(-10),
    };
  }

  cancel(): { requested: boolean; message: string } {
    if (!this.active) {
      return { requested: false, message: "No quest execution is running." };
    }
    this.active.cancelRequested = true;
    return {
      requested: true,
      message:
        `Stopping run ${this.active.runId} after its current step. ` +
        "A step already in progress finishes and is checkpointed; if it already sent a transaction, " +
        "that transaction is confirmed and reconciled, never re-sent. The run stays resumable.",
    };
  }

  async execute(
    runId: string,
    onProgress: (line: string) => void = () => undefined,
  ): Promise<LocalExecutionResult> {
    if (this.active) {
      throw new Error(
        `Run ${this.active.runId} is already executing; wait for it or cancel it first.`,
      );
    }
    this.active = {
      runId,
      cycle: 0,
      cancelRequested: false,
      startedAt: new Date().toISOString(),
      lastProgress: "starting",
    };
    const progress = (line: string) => {
      if (this.active) this.active.lastProgress = line;
      onProgress(line);
    };
    try {
      const result = await this.drive(runId, progress);
      this.history.push(result);
      return result;
    } finally {
      this.active = null;
    }
  }

  private async drive(
    runId: string,
    progress: (line: string) => void,
  ): Promise<LocalExecutionResult> {
    const worker = this.options.createWorker(runId, createStepReporter(progress));
    progress("Checking network, contracts and execution mode");
    try {
      await worker.preflight();
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return this.result(runId, "preflight_failed", 0, undefined, {
        summary: /execution mode/i.test(detail)
          ? `The platform reports a different execution mode for this agent than the local client uses (${LOCAL_EXECUTION_MODE}). Nothing was executed.`
          : "Preflight failed, so nothing was executed.",
        detail,
        code: "PREFLIGHT_FAILED",
      });
    }

    const maxCycles = this.options.maxCycles ?? 12;
    let lastReport: RunReport | undefined;
    for (let cycle = 1; cycle <= maxCycles; cycle += 1) {
      if (this.active?.cancelRequested) {
        return this.result(runId, "cancelled", cycle - 1, lastReport, {
          summary:
            "Stopped as requested. Completed steps are checkpointed; ask me to continue this run to resume it.",
        });
      }
      if (this.active) this.active.cycle = cycle;
      progress(cycle === 1 ? `Executing run ${runId}` : `Continuing run ${runId} (cycle ${cycle})`);
      const outcome = await worker.runOnce(runId);
      lastReport = outcome.report ?? lastReport;
      if (outcome.outcome === "continue") continue;
      return this.fromCycle(runId, outcome, cycle, lastReport);
    }
    return this.result(runId, "continue", maxCycles, lastReport, {
      summary: `The run needs more steps than one invocation allows (${maxCycles} cycles). Ask me to continue it.`,
    });
  }

  private fromCycle(
    runId: string,
    cycle: WorkerCycle,
    cycles: number,
    report: RunReport | undefined,
  ): LocalExecutionResult {
    const resolveAt = `${this.options.ownerConsoleUrl} (Activity → Run status)`;
    const detail = cycle.detail ?? report?.blockingReason;
    switch (cycle.outcome) {
      case "ran":
        return this.result(runId, "ran", cycles, report, {
          summary:
            report?.narrative.headline ??
            (report?.questCompleted ? "Quest completed." : "The run finished."),
          detail,
        });
      case "decision_required":
        return this.result(runId, "decision_required", cycles, report, {
          summary:
            "This run needs a decision only the owner can make. The agent will not decide it.",
          detail,
          ownerDecision: {
            question:
              report?.narrative.decision ??
              report?.ownerQuestions?.[0]?.question ??
              detail ??
              "The run needs the owner before it can continue.",
            facts: report?.ownerQuestions?.[0]?.facts,
            resolveAt,
          },
        });
      case "waiting":
        return this.result(runId, "waiting", cycles, report, {
          summary: waitingSummary(cycle, resolveAt),
          detail,
        });
      case "retry_scheduled":
        return this.result(runId, "retry_scheduled", cycles, report, {
          summary:
            cycle.failureClass === "fatal"
              ? "The run stopped with a failure that will not clear by retrying."
              : "The run hit a temporary problem. Its progress is saved; ask me to continue it in a minute or two.",
          detail,
        });
      case "busy":
        return this.result(runId, "busy", cycles, report, {
          summary: "Another worker currently holds this run's execution lease. Try again shortly.",
          detail,
        });
      case "terminal":
        return this.result(runId, "terminal", cycles, report, {
          summary: "This run is already closed; nothing more can be executed for it.",
          detail,
        });
      case "forbidden":
        return this.result(runId, "forbidden", cycles, report, {
          summary:
            "P2E Inferno does not allow this agent to execute this run. Check the agent's authorization and quest permissions on the website.",
          detail,
        });
      case "no_work":
        return this.result(runId, "no_work", cycles, report, {
          summary: "There was nothing to execute for this run.",
          detail,
        });
      case "network_failed":
        return this.result(runId, "network_failed", cycles, report, {
          summary:
            "A blockchain network or RPC check failed. Nothing further was executed and the run is resumable.",
          detail,
        });
      default:
        return this.result(runId, cycle.outcome, cycles, report, {
          summary: "The run stopped.",
          detail,
        });
    }
  }

  private result(
    runId: string,
    outcome: LocalExecutionResult["outcome"],
    cycles: number,
    report: RunReport | undefined,
    extra: Pick<LocalExecutionResult, "summary"> &
      Partial<Pick<LocalExecutionResult, "detail" | "code" | "ownerDecision">>,
  ): LocalExecutionResult {
    const chainId = this.options.executionChainId;
    return {
      runId,
      outcome,
      questCompleted: report?.questCompleted === true,
      cycles,
      questTitle: report?.questTitle ?? null,
      nextSteps: report?.narrative.nextSteps ?? [],
      transactions: (report?.actionTimeline ?? []).map((entry) => ({
        action: entry.actionName,
        purpose: entry.purpose,
        status: entry.status,
        txHash: entry.txHash ?? null,
        explorerUrl: explorerTxUrl(chainId, entry.txHash),
      })),
      tasks: (report?.tasks ?? []).map((task) => ({
        taskId: task.taskId,
        ...(task.title ? { title: task.title } : {}),
        status: task.status,
        txHash: task.txHash ?? null,
        explorerUrl: explorerTxUrl(chainId, task.txHash),
        ...(task.rewardAmount !== undefined ? { rewardAmount: task.rewardAmount } : {}),
        ...(task.attestationUrl ? { attestationUrl: task.attestationUrl } : {}),
      })),
      ...(report?.blockingCode ? { code: report.blockingCode } : {}),
      ...extra,
    };
  }
}
