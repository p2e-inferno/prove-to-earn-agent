/**
 * @jest-environment node
 */

const call = jest.fn();
const runDailyQuest = jest.fn();
const assertAgentNetwork = jest.fn();
const executionMode = jest.fn();

jest.mock("./session", () => ({
  AgentSession: class {
    call(...args: unknown[]) {
      return call(...args);
    }
    executionMode() {
      return executionMode();
    }
    restoreUnresolvedPayments() {}
    unresolvedPayments() {
      return [];
    }
  },
}));

jest.mock("./run", () => ({
  ...jest.requireActual("./run"),
  runDailyQuest: (...args: unknown[]) => runDailyQuest(...args),
}));

jest.mock("./network", () => ({
  assertAgentNetwork: (...args: unknown[]) => assertAgentNetwork(...args),
}));

import { AgentWorker, classifyFailure, retryDelayMs } from "./worker";
import type { AgentWallet } from "./wallet";
import type { RunnerConfig } from "./config";

const wallet = {
  address: "0xagent",
  provider: "local",
} as unknown as AgentWallet;

const config = {
  gatewayBaseUrl: "https://gw.test",
  chainId: 8453,
  pollIntervalMs: 30_000,
  leaseRenewMs: 40_000,
} as unknown as RunnerConfig;

const EXEC = "11111111-1111-4111-8111-111111111111";
const TOKEN = "22222222-2222-4222-8222-222222222222";

const okResult = <T>(data: T) => ({
  status: 200,
  ok: true,
  data,
  paid: true,
  discounted: false,
});

const errResult = (code: string, status = 400) => ({
  status,
  ok: false,
  code,
  message: code,
  paid: false,
  discounted: false,
});

const KEY_HASH = `0x${"22".repeat(32)}`;

/** The success body completeDailyQuest actually returns. */
const questFinalized = (
  transactionHash: string | null = KEY_HASH,
  extra: Record<string, unknown> = {},
) =>
  okResult({
    success: true,
    transactionHash,
    keyTokenId: transactionHash ? "7" : null,
    completionBonusRewardAmount: 0,
    completionBonusAwarded: false,
    completionBonusGranted: 0,
    ...extra,
  });

const acquired = (overrides: Record<string, unknown> = {}) =>
  okResult({
    execution: {
      outcome: "acquired",
      execution_id: EXEC,
      attempt_token: TOKEN,
      state_version: 0,
      status: "planning",
      checkpoint: {},
      ...overrides,
    },
  });

const saved = () =>
  okResult({
    execution: { outcome: "saved", state_version: 1, status: "running" },
  });

const report = (overrides: Record<string, unknown> = {}) => ({
  runId: "run-1",
  questTitle: "Daily",
  agentAddress: "0xagent",
  walletProvider: "local",
  tasks: [
    { taskId: "t1", title: "t", taskType: "uniswap_swap", status: "claimed" },
  ],
  questCompleted: true,
  keyTxHash: "0xkey",
  totalPaidCalls: 1,
  discountedCalls: 0,
  succeeded: true,
  narrative: {
    headline: "h",
    summary: "s",
    nextSteps: [],
    source: "deterministic",
  },
  ...overrides,
});

/** Route gateway calls by path fragment, so call order is never assumed. */
function route(handlers: Record<string, (body?: unknown) => unknown>) {
  call.mockImplementation(
    async (path: string, options?: { body?: unknown }) => {
      const key = Object.keys(handlers).find((k) => path.includes(k));
      if (!key) throw new Error(`Unrouted gateway call: ${path}`);
      return handlers[key]!(options?.body);
    },
  );
}

const checkpoints = () =>
  call.mock.calls
    .filter(
      ([, options]) =>
        (options as { body?: { operation?: string } })?.body?.operation ===
        "checkpoint",
    )
    .map(([, options]) => (options as { body: Record<string, unknown> }).body);

const sleep = jest.fn().mockResolvedValue(undefined);

beforeEach(() => {
  jest.clearAllMocks();
  sleep.mockResolvedValue(undefined);
  assertAgentNetwork.mockResolvedValue([]);
  executionMode.mockResolvedValue("scheduled");
  runDailyQuest.mockResolvedValue(report());
});

function worker(overrides: Record<string, unknown> = {}) {
  return new AgentWorker(wallet, config, {
    runId: "run-1",
    sleep,
    now: () => 1_000_000,
    ...overrides,
  });
}

describe("classifyFailure", () => {
  it.each([
    ["GATEWAY_UNREACHABLE", "retryable"],
    ["IDEMPOTENCY_IN_FLIGHT", "retryable"],
    ["TX_FETCH_FAILED", "retryable"],
    ["ELIGIBILITY_UNAVAILABLE", "retryable"],
    ["INSUFFICIENT_UP", "owner_required"],
    ["OWNER_PREREQUISITE_UNAVAILABLE", "owner_required"],
    ["OWNER_WALLETS_UNAVAILABLE", "retryable"],
    ["VENDOR_PAUSED", "owner_required"],
    ["VENDOR_SALE_LIMIT_REACHED", "owner_required"],
    ["PLANNER_STEP_LIMIT", "owner_required"],
    ["RUN_INCOMPLETE", "owner_required"],
    ["TX_CONFIRMATION_PENDING", "time_dependent"],
    ["SELL_COOLDOWN", "time_dependent"],
    ["AGENT_WALLET_NOT_KEYHOLDER", "owner_required"],
    ["INSUFFICIENT_FUNDS", "owner_required"],
    ["UNSUPPORTED_ROUTE", "fatal"],
    ["INVALID_TASK_CONFIG", "fatal"],
    ["DAILY_QUEST_PATH_ALREADY_SELECTED", "fatal"],
    ["X402_PAYMENT_VALIDATION_FAILED", "fatal"],
    ["EXTERNAL_DECISION_REQUIRED", "owner_required"],
    ["INELIGIBLE", "owner_required"],
    ["ACCOUNT_FLAGGED", "owner_required"],
    ["DAILY_QUEST_WALLET_MISMATCH", "fatal"],
    ["REWARD_WALLET_MISMATCH", "fatal"],
    ["RUN_CLOSED", "fatal"],
    ["RUN_CANCELLED", "fatal"],
    ["PLANNER_MODEL_NOT_FOUND", "fatal"],
    ["PLANNER_UNAVAILABLE", "retryable"],
    ["GATEWAY_MISCONFIGURED", "fatal"],
  ])("routes %s to %s", (code, expected) => {
    expect(classifyFailure(code)).toBe(expected);
  });

  it("treats an unrecognised code as retryable rather than fatal", () => {
    // Abandoning recoverable work on an unknown code is the worse mistake.
    expect(classifyFailure("SOMETHING_NEW")).toBe("retryable");
  });
});

describe("retryDelayMs", () => {
  it("backs off exponentially from 30s and caps at 5 minutes", () => {
    expect(retryDelayMs(1)).toBe(30_000);
    expect(retryDelayMs(2)).toBe(60_000);
    expect(retryDelayMs(3)).toBe(120_000);
    expect(retryDelayMs(9)).toBe(300_000);
  });
});

describe("AgentWorker.preflight", () => {
  it("prevents the scheduled adapter from discovering owner-invoked agents", async () => {
    executionMode.mockResolvedValue("owner_invoked");

    await expect(
      worker({ requiredExecutionMode: "scheduled" }).preflight(),
    ).rejects.toThrow("owner_invoked, not scheduled");
  });
});

describe("AgentWorker.runOnce", () => {
  it("acquires a lease, runs, and checkpoints completion", async () => {
    route({
      "/execution": (body) =>
        (body as { operation: string }).operation === "acquire"
          ? acquired()
          : saved(),
    });

    const cycle = await worker().runOnce("run-1");

    expect(cycle.outcome).toBe("ran");
    const final = checkpoints().at(-1)!;
    expect(final).toMatchObject({ status: "completed", releaseLease: true });
  });

  describe("announcing the quest start", () => {
    function startingRun() {
      runDailyQuest.mockImplementation(
        async (_wallet: unknown, _config: unknown, options: RunOptionsLike) => {
          await options.onQuestStarted?.();
          return report();
        },
      );
    }
    type RunOptionsLike = { onQuestStarted?: () => Promise<void> };

    it.each([
      ["the first cycle of a command", {}, 1],
      [
        "a later cycle of the same command",
        { questStartAnnouncedFor: "command-1" },
        0,
      ],
      [
        "a new command resuming an earlier command's execution",
        { questStartAnnouncedFor: "command-0" },
        1,
      ],
    ])("announces on %s", async (_case, checkpoint, expected) => {
      startingRun();
      const onQuestStarted = jest.fn();
      route({
        "/execution": (body) =>
          (body as { operation: string }).operation === "acquire"
            ? acquired({ checkpoint })
            : saved(),
      });

      await worker({ commandId: "command-1", onQuestStarted }).runOnce("run-1");

      expect(onQuestStarted).toHaveBeenCalledTimes(expected);
      expect(checkpoints().at(-1)).toMatchObject({
        checkpoint: { questStartAnnouncedFor: "command-1" },
      });
    });
  });

  it("hands the owner's answer to the run that it unblocked", async () => {
    route({
      "/execution": (body) =>
        (body as { operation: string }).operation === "acquire"
          ? acquired({ checkpoint: { ownerResolution: "retry" } })
          : saved(),
    });

    await worker().runOnce("run-1");

    expect(runDailyQuest).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ ownerResolution: "retry" }),
    );
    expect(checkpoints().at(-1)?.checkpoint).not.toHaveProperty(
      "ownerResolution",
    );
  });

  it("continues an intentional cycle boundary without failure backoff", async () => {
    runDailyQuest.mockResolvedValue(
      report({
        succeeded: false,
        questCompleted: false,
        blockingCode: "CYCLE_BOUND_REACHED",
        blockingReason: "One action was completed in this cycle.",
      }),
    );
    route({
      "/execution": (body) =>
        (body as { operation: string }).operation === "acquire"
          ? acquired({ checkpoint: { attempts: 2 } })
          : saved(),
    });

    const cycle = await worker().runOnce("run-1");

    expect(cycle.outcome).toBe("continue");
    expect(checkpoints().at(-1)).toMatchObject({
      status: "waiting_retry",
      checkpoint: { attempts: 2 },
      nextRetryAt: new Date(1_000_000).toISOString(),
      lastError: null,
      releaseLease: true,
    });
  });

  it("advances the report identity across a cycle-bound continuation even though attempts does not", async () => {
    // A continuation is not a failure, so `attempts` (which drives retry
    // backoff) intentionally stays flat across it — but the report published
    // at the end of THIS cycle must still get an identity distinct from the
    // next continuation's, or the gateway's idempotency ledger would collide
    // two genuinely different reports onto the same row.
    runDailyQuest.mockResolvedValue(
      report({
        succeeded: false,
        questCompleted: false,
        blockingCode: "CYCLE_BOUND_REACHED",
        blockingReason: "One action was completed in this cycle.",
      }),
    );
    route({
      "/execution": (body) =>
        (body as { operation: string }).operation === "acquire"
          ? acquired({ checkpoint: { attempts: 2, cycleSeq: 5 } })
          : saved(),
    });

    await worker().runOnce("run-1");

    expect(runDailyQuest.mock.calls[0]?.[2]).toMatchObject({
      attemptVersion: 5,
    });
    expect(checkpoints().at(-1)).toMatchObject({
      checkpoint: { attempts: 2, cycleSeq: 6 },
    });
  });

  it("yields to the worker that already holds the lease", async () => {
    route({ "/execution": () => errResult("EXECUTION_BUSY", 409) });

    const cycle = await worker().runOnce("run-1");

    // Two workers on one run would double-spend; the second must not run.
    expect(cycle.outcome).toBe("busy");
    expect(runDailyQuest).not.toHaveBeenCalled();
  });

  it("refuses a run that belongs to another owner", async () => {
    route({ "/execution": () => errResult("EXECUTION_FORBIDDEN", 403) });

    const cycle = await worker().runOnce("run-1");

    expect(cycle.outcome).toBe("forbidden");
    expect(runDailyQuest).not.toHaveBeenCalled();
  });

  it("does not re-run a run already in a terminal state", async () => {
    route({
      "/execution": () => okResult({ execution: { outcome: "terminal" } }),
    });

    const cycle = await worker().runOnce("run-1");

    expect(cycle.outcome).toBe("terminal");
    expect(runDailyQuest).not.toHaveBeenCalled();
  });

  it("retries a throwing run in-process before persisting the wait", async () => {
    runDailyQuest
      .mockRejectedValueOnce(new Error("rpc blip"))
      .mockResolvedValueOnce(report());
    route({
      "/execution": (body) =>
        (body as { operation: string }).operation === "acquire"
          ? acquired()
          : saved(),
    });

    const cycle = await worker().runOnce("run-1");

    expect(sleep).toHaveBeenCalledWith(1_000);
    expect(cycle.outcome).toBe("ran");
  });

  it("does not restore an intent whose pre-broadcast checkpoint failed", async () => {
    let checkpointCalls = 0;
    runDailyQuest
      .mockImplementationOnce(async (_wallet, _config, options) => {
        await options.onProgress({
          actionTimeline: [
            {
              actionName: "p2e_uniswap_swap",
              purpose: "quest_task",
              taskId: "t1",
              status: "broadcasting",
            },
          ],
        });
        return report();
      })
      .mockImplementationOnce(async (_wallet, _config, options) => {
        expect(options.restoredTimeline).toEqual([]);
        return report();
      });
    route({
      "/execution": (body) => {
        const operation = (body as { operation: string }).operation;
        if (operation === "acquire") return acquired();
        checkpointCalls += 1;
        return checkpointCalls === 1
          ? errResult("EXECUTION_CHECKPOINT_CONFLICT", 409)
          : saved();
      },
    });

    const cycle = await worker().runOnce("run-1");

    expect(cycle.outcome).toBe("ran");
    expect(sleep).toHaveBeenCalledWith(1_000);
  });

  it("shows saved action timelines and settled tasks to the display hooks, and ignores hooks that throw", async () => {
    const submitted = {
      actionName: "p2e_uniswap_swap",
      purpose: "quest_task" as const,
      taskId: "t1",
      status: "submitted" as const,
      txHash: "0xhash",
    };
    runDailyQuest.mockImplementationOnce(async (_wallet, _config, options) => {
      await options.onProgress({ actionTimeline: [submitted] });
      await options.onProgress({ actionTimeline: [{ ...submitted, status: "confirmed" }] });
      options.onTaskSettling({ taskId: "t1", title: "Swap" });
      options.onTaskSettled({ taskId: "t1", title: "Swap", taskType: "uniswap_swap", status: "claimed" });
      return report();
    });
    route({
      "/execution": (body) =>
        (body as { operation: string }).operation === "acquire" ? acquired() : saved(),
    });
    const seen: string[] = [];
    const onActionTimeline = jest.fn((timeline: Array<{ status: string }>) => {
      seen.push(timeline[0]!.status);
      throw new Error("display failed");
    });

    const onTaskSettling = jest.fn(() => {
      seen.push("settling");
      throw new Error("display failed");
    });
    const onTaskSettled = jest.fn((task: { status: string }) => {
      seen.push(task.status);
      throw new Error("display failed");
    });

    const cycle = await worker({ onActionTimeline, onTaskSettling, onTaskSettled }).runOnce("run-1");

    expect(cycle.outcome).toBe("ran");
    expect(seen).toEqual(["submitted", "confirmed", "settling", "claimed"]);
  });

  it("retains a known hash in memory when its checkpoint fails", async () => {
    const submitted = {
      actionName: "p2e_uniswap_swap",
      purpose: "quest_task" as const,
      taskId: "t1",
      status: "submitted" as const,
      txHash: "0xhash",
    };
    let checkpointCalls = 0;
    runDailyQuest
      .mockImplementationOnce(async (_wallet, _config, options) => {
        await options.onProgress({ actionTimeline: [submitted] });
        return report();
      })
      .mockImplementationOnce(async (_wallet, _config, options) => {
        expect(options.restoredTimeline).toEqual([submitted]);
        return report();
      });
    route({
      "/execution": (body) => {
        const operation = (body as { operation: string }).operation;
        if (operation === "acquire") return acquired();
        checkpointCalls += 1;
        return checkpointCalls === 1
          ? errResult("EXECUTION_CHECKPOINT_CONFLICT", 409)
          : saved();
      },
    });

    const cycle = await worker().runOnce("run-1");

    expect(cycle.outcome).toBe("ran");
    expect(sleep).toHaveBeenCalledWith(1_000);
  });

  it("provides durable transaction recovery to a fresh worker after delegated selection was consumed", async () => {
    const recovery = jest.fn();
    const recoverEffect = jest.fn();
    recovery.mockReturnValue(recoverEffect);
    route({
      "/execution": (body) =>
        (body as { operation: string }).operation === "acquire"
          ? acquired({
              checkpoint: {
                ownerResolution: "retry",
                actionTimeline: [
                  {
                    candidateId: `cand_${"a".repeat(32)}`,
                    actionName: "p2e_uniswap_swap",
                    purpose: "quest_task",
                    taskId: "t1",
                    status: "broadcasting",
                    effectId: "effect-1",
                  },
                ],
              },
            })
          : saved(),
    });

    await worker({ transactionRecovery: recovery }).runOnce("run-1");

    expect(recovery).toHaveBeenCalledWith({ executionId: EXEC });
    expect(runDailyQuest.mock.calls[0]?.[2]).toMatchObject({
      restoredTimeline: [
        expect.objectContaining({
          effectId: "effect-1",
          status: "broadcasting",
        }),
      ],
    });
    expect(runDailyQuest.mock.calls[0]?.[2].transactionRecovery).toBe(
      recoverEffect,
    );
  });

  it("persists a retry once the immediate attempts are spent", async () => {
    runDailyQuest.mockRejectedValue(new Error("still down"));
    route({
      "/execution": (body) =>
        (body as { operation: string }).operation === "acquire"
          ? acquired()
          : saved(),
    });

    const cycle = await worker().runOnce("run-1");

    expect(cycle.outcome).toBe("retry_scheduled");
    const final = checkpoints().at(-1)!;
    expect(final).toMatchObject({
      status: "waiting_retry",
      releaseLease: true,
    });
    // Released, so another worker can pick it up after the delay.
    expect(final.nextRetryAt).toBeTruthy();
  });

  it("stops and asks the owner when only they can unblock it", async () => {
    runDailyQuest.mockResolvedValue(
      report({
        succeeded: false,
        questCompleted: false,
        blockingCode: "AGENT_WALLET_NOT_KEYHOLDER",
        blockingReason: "The agent wallet needs a vendor key.",
      }),
    );
    route({
      "/execution": (body) =>
        (body as { operation: string }).operation === "acquire"
          ? acquired()
          : saved(),
    });

    const cycle = await worker().runOnce("run-1");

    expect(cycle.outcome).toBe("decision_required");
    const final = checkpoints().at(-1)!;
    expect(final.status).toBe("decision_required");
    expect(final.pendingDecision).toMatchObject({
      code: "AGENT_WALLET_NOT_KEYHOLDER",
      options: ["retry", "cancel"],
    });
    // Spinning on something only a human can fix would burn the budget.
    expect(final.nextRetryAt).toBeNull();
  });

  it.each([
    "OWNER_PREREQUISITE_UNAVAILABLE",
    "VENDOR_PAUSED",
    "VENDOR_SALE_LIMIT_REACHED",
    "PLANNER_STEP_LIMIT",
    "RUN_INCOMPLETE",
  ])("asks the owner to retry or cancel a run stopped by %s", async (code) => {
    runDailyQuest.mockResolvedValue(
      report({
        succeeded: false,
        questCompleted: false,
        blockingCode: code,
        blockingReason: "Unfinished.",
        ownerQuestions: [
          {
            question: "I stopped before finishing “Buy”.",
            blockedTaskId: "t2",
          },
        ],
      }),
    );
    route({
      "/execution": (body) =>
        (body as { operation: string }).operation === "acquire"
          ? acquired()
          : saved(),
    });

    const cycle = await worker().runOnce("run-1");

    expect(cycle.outcome).toBe("decision_required");
    const final = checkpoints().at(-1)!;
    expect(final.status).toBe("decision_required");
    expect(final.pendingDecision).toMatchObject({
      code,
      question: "I stopped before finishing “Buy”.",
      options: ["retry", "cancel"],
    });
    expect(final.nextRetryAt).toBeNull();
  });

  it("asks with the agent's own explanation and keeps the figures behind it", async () => {
    const facts = {
      asset: "UP",
      required: "26000",
      held: "17461.96",
      shortfall: "8538.04",
      saleLimitResetsAt: "2026-11-21T13:34:07.000Z",
      saleLimitResetsAtLocal: "21 Nov, 14:34 WAT",
    };
    const base = report({
      succeeded: false,
      questCompleted: false,
      blockingCode: "VENDOR_SALE_LIMIT_REACHED",
      blockingReason: "Unfinished.",
      ownerQuestions: [
        { question: "Recorded question.", blockedTaskId: "t2", facts },
      ],
    });
    runDailyQuest.mockResolvedValue({
      ...base,
      narrative: {
        ...base.narrative,
        decision: "The swap needs 8,538 more UP than I hold.",
      },
    });
    route({
      "/execution": (body) =>
        (body as { operation: string }).operation === "acquire"
          ? acquired()
          : saved(),
    });

    await worker().runOnce("run-1");

    expect(checkpoints().at(-1)!.pendingDecision).toMatchObject({
      question: "The swap needs 8,538 more UP than I hold.",
      facts,
      options: ["retry", "cancel"],
    });
  });

  it("never records a run as completed when the quest itself did not complete", async () => {
    runDailyQuest.mockResolvedValue(
      report({ succeeded: true, questCompleted: false }),
    );
    route({
      "/execution": (body) =>
        (body as { operation: string }).operation === "acquire"
          ? acquired()
          : saved(),
    });

    const cycle = await worker().runOnce("run-1");

    expect(cycle.outcome).toBe("decision_required");
    const final = checkpoints().at(-1)!;
    expect(final.status).toBe("decision_required");
    expect(final.pendingDecision).toMatchObject({ code: "RUN_INCOMPLETE" });
  });

  it.each([
    ["INELIGIBLE", "owner_required", "decision_required"],
    ["DAILY_QUEST_WALLET_MISMATCH", "fatal", "failed"],
    ["RUN_CLOSED", "fatal", "failed"],
    ["RUN_NOT_FOUND", "fatal", "failed"],
  ])(
    "does not schedule a retry when the run cannot start with %s",
    async (code, failureClass, status) => {
      runDailyQuest.mockResolvedValue(
        report({
          succeeded: false,
          questCompleted: false,
          tasks: [],
          blockingCode: code,
          blockingReason: `Could not start the run: ${code}`,
        }),
      );
      route({
        "/execution": (body) =>
          (body as { operation: string }).operation === "acquire"
            ? acquired()
            : saved(),
      });

      const cycle = await worker().runOnce("run-1");

      expect(cycle.failureClass).toBe(failureClass);
      expect(checkpoints().at(-1)).toMatchObject({ status, nextRetryAt: null });
    },
  );

  it("marks a fatal failure failed instead of scheduling a retry", async () => {
    runDailyQuest.mockResolvedValue(
      report({ succeeded: false, blockingCode: "UNSUPPORTED_ROUTE" }),
    );
    route({
      "/execution": (body) =>
        (body as { operation: string }).operation === "acquire"
          ? acquired()
          : saved(),
    });

    await worker().runOnce("run-1");

    const final = checkpoints().at(-1)!;
    expect(final).toMatchObject({ status: "failed", nextRetryAt: null });
  });

  it("keeps confirmed work in the checkpoint when the run only partly settled", async () => {
    runDailyQuest.mockResolvedValue(
      report({
        succeeded: false,
        questCompleted: false,
        blockingCode: "GATEWAY_UNREACHABLE",
        tasks: [
          {
            taskId: "t1",
            title: "t",
            taskType: "uniswap_swap",
            status: "claimed",
          },
          {
            taskId: "t2",
            title: "t",
            taskType: "uniswap_swap",
            status: "reward_pending",
          },
        ],
      }),
    );
    route({
      "/execution": (body) =>
        (body as { operation: string }).operation === "acquire"
          ? acquired()
          : saved(),
    });

    await worker().runOnce("run-1");

    const final = checkpoints().at(-1)!;
    const checkpoint = final.checkpoint as Record<string, unknown>;
    // A later failure must never erase what already landed on chain.
    expect(checkpoint.settledTaskIds).toEqual(["t1"]);
    expect(checkpoint.rewardPendingTaskIds).toEqual(["t2"]);
  });

  it("resumes from the attempt count a previous process recorded", async () => {
    runDailyQuest.mockResolvedValue(
      report({ succeeded: false, blockingCode: "GATEWAY_UNREACHABLE" }),
    );
    route({
      "/execution": (body) =>
        (body as { operation: string }).operation === "acquire"
          ? acquired({ checkpoint: { attempts: 2 }, recovered: true })
          : saved(),
    });

    await worker().runOnce("run-1");

    const checkpoint = checkpoints().at(-1)!.checkpoint as Record<
      string,
      unknown
    >;
    expect(checkpoint.attempts).toBe(3);
  });

  it("sends a checkpoint bound to the version it read", async () => {
    route({
      "/execution": (body) =>
        (body as { operation: string }).operation === "acquire"
          ? acquired({ state_version: 7 })
          : saved(),
    });

    await worker().runOnce("run-1");

    // Compare-and-swap: a stale worker's write must be rejected, not merged.
    expect(checkpoints().at(-1)).toMatchObject({
      expectedVersion: 7,
      attemptToken: TOKEN,
      executionId: EXEC,
    });
  });
});

describe("owner decisions", () => {
  it("finalizes instead of retrying when the owner asked it to", async () => {
    route({
      "/quests/run-1/execution": (body) =>
        (body as { operation: string }).operation === "acquire"
          ? acquired({ checkpoint: { ownerResolution: "finalize" } })
          : saved(),
      "/quests/run-1/complete": () => questFinalized(),
      "/reports": () => okResult({}),
    });

    const cycle = await worker().runOnce("run-1");

    // The owner's answer is acted on, not re-planned around.
    expect(runDailyQuest).not.toHaveBeenCalled();
    expect(cycle).toMatchObject({ outcome: "ran", runId: "run-1" });
    expect(checkpoints().at(-1)).toMatchObject({
      status: "completed",
      releaseLease: true,
    });
  });

  it("does not carry the owner's answer into a later attempt", async () => {
    route({
      "/quests/run-1/execution": (body) =>
        (body as { operation: string }).operation === "acquire"
          ? acquired({
              checkpoint: {
                ownerResolution: "retry",
                attempts: 2,
                actionTimeline: [
                  {
                    actionName: "p2e_uniswap_swap",
                    purpose: "quest_task",
                    taskId: "t1",
                    status: "broadcasting",
                  },
                  {
                    actionName: "p2e_vendor_buy",
                    purpose: "quest_task",
                    taskId: "t2",
                    status: "confirmed",
                    txHash: "0xhash",
                  },
                ],
              },
            })
          : saved(),
      "/quests/run-1/complete": () => okResult({}),
    });

    await worker().runOnce("run-1");

    expect(runDailyQuest).toHaveBeenCalled();
    expect(checkpoints()[0]?.checkpoint).not.toHaveProperty("ownerResolution");
    expect(runDailyQuest.mock.calls[0]?.[2]).toMatchObject({
      restoredTimeline: [
        expect.objectContaining({
          actionName: "p2e_uniswap_swap",
          status: "broadcasting",
        }),
        expect.objectContaining({
          actionName: "p2e_vendor_buy",
          status: "confirmed",
        }),
      ],
    });
  });
});

describe("finalizing with a pending task reward", () => {
  const usdc = (raw: string) => ({
    asset: "USDC",
    tokenAddress: null,
    decimals: 6,
    raw,
    formatted: (Number(raw) / 1e6).toString(),
  });
  const spend = {
    startingSpendable: [],
    gasSpent: {
      asset: "ETH",
      tokenAddress: null,
      decimals: 18,
      raw: "2100000000000",
      formatted: "0.0000021",
    },
    principalSpent: [],
    apiSpent: usdc("3000"),
    apiSaved: usdc("0"),
    fundingSwaps: 0,
    paidCalls: 3,
    discountedCalls: 0,
    guards: {
      maxFundingSwaps: null,
      fundingSwapsRemaining: null,
      maxSteps: 32,
      stepsRemaining: 31,
    },
  };
  const tasks = [
    {
      taskId: "t1",
      title: "Swap",
      taskType: "uniswap_swap",
      status: "claimed",
    },
    {
      taskId: "t2",
      title: "Buy",
      taskType: "vendor_buy",
      status: "reward_pending",
    },
  ];
  const swap = {
    actionName: "p2e_uniswap_swap",
    purpose: "quest_task",
    taskId: "t1",
    status: "confirmed",
    txHash: `0x${"11".repeat(32)}`,
  };
  const decisionCheckpoint = {
    ownerResolution: "finalize",
    cycleSeq: 3,
    tasks,
    spend,
    actionTimeline: [swap],
    settledTaskIds: ["t1"],
    rewardPendingTaskIds: ["t2"],
    reportPayload: {
      dailyQuestRunId: "run-1",
      succeeded: false,
      questCompleted: false,
      headline: "Waiting on a reward claim",
      summary: "Retry the claim or finalize.",
      nextSteps: [],
      narrativeSource: "deterministic",
      tasks,
      actions: [swap],
      executionState: "decision_required",
      paidCalls: 3,
      discountedCalls: 0,
      blockingReason: "Completed work is waiting on a reward claim.",
      ownerQuestions: [{ question: "Retry or finalize?", blockedTaskId: "t2" }],
      spend,
      completion: null,
    },
    reportPayloadCycleSeq: 2,
  };
  const reports = () =>
    call.mock.calls
      .filter(([path]) => String(path).includes("/reports"))
      .map(([, options]) => options as { idempotencyKey: string; body: any });

  it("records the owner's finalization everywhere the outcome is read", async () => {
    route({
      "/quests/run-1/execution": (body) =>
        (body as { operation: string }).operation === "acquire"
          ? acquired({ checkpoint: decisionCheckpoint })
          : saved(),
      "/quests/run-1/complete": () => ({
        ...questFinalized(KEY_HASH, {
          completionBonusAwarded: true,
          completionBonusGranted: 25,
        }),
        paidAmountRaw: "1000",
      }),
      "/reports": () => okResult({}),
    });

    const cycle = await worker().runOnce("run-1");

    expect(runDailyQuest).not.toHaveBeenCalled();
    expect(cycle).toMatchObject({ outcome: "ran", runId: "run-1" });
    expect(cycle.report).toMatchObject({
      questCompleted: true,
      succeeded: true,
      keyTxHash: KEY_HASH,
      completion: { bonusAmount: 25 },
    });

    const final = checkpoints().at(-1)!;
    expect(final.status).toBe("completed");
    expect(final.checkpoint).toMatchObject({
      questCompleted: true,
      keyTxHash: KEY_HASH,
      completionBonusGranted: 25,
      settledTaskIds: ["t1"],
      rewardPendingTaskIds: ["t2"],
    });

    // One report, under a fresh key, that agrees with the checkpoint.
    expect(reports()).toHaveLength(1);
    const published = reports()[0]!;
    expect(published.idempotencyKey).toBe(`report:run-1:${EXEC}:3`);
    expect(published.body).toMatchObject({
      succeeded: true,
      questCompleted: true,
      executionState: "completed",
      blockingReason: null,
      ownerQuestions: [],
      completion: { txHash: KEY_HASH, bonusAmount: 25 },
    });
    // The pending reward stays pending; finalizing is not a payout.
    expect(published.body.tasks).toEqual(tasks);
    expect(published.body.spend.paidCalls).toBe(4);
    expect(published.body.spend.apiSpent.raw).toBe("4000");
  });

  it("finalizes under the run's single completion key without re-claiming", async () => {
    route({
      "/quests/run-1/execution": (body) =>
        (body as { operation: string }).operation === "acquire"
          ? acquired({ checkpoint: decisionCheckpoint })
          : saved(),
      "/quests/run-1/complete": () => questFinalized(),
      "/reports": () => okResult({}),
    });

    await worker().runOnce("run-1");

    const completions = call.mock.calls.filter(([path]) =>
      String(path).endsWith("/quests/run-1/complete"),
    );
    expect(completions).toHaveLength(1);
    expect(completions[0]?.[1]).toMatchObject({
      idempotencyKey: "finish:run-1",
    });
    expect(
      call.mock.calls.some(([path]) => String(path).includes("/tasks/")),
    ).toBe(false);
  });

  it.each([
    ["an empty body", () => okResult({})],
    ["an explicit failure", () => okResult({ success: false })],
  ])("does not mark the run completed on %s", async (_label, completion) => {
    route({
      "/quests/run-1/execution": (body) =>
        (body as { operation: string }).operation === "acquire"
          ? acquired({ checkpoint: decisionCheckpoint })
          : saved(),
      "/quests/run-1/complete": completion,
      "/reports": () => okResult({}),
    });

    const cycle = await worker().runOnce("run-1");

    expect(cycle.outcome).not.toBe("ran");
    const final = checkpoints().at(-1)!;
    expect(final.status).toBe("failed");
    expect(final.checkpoint).not.toHaveProperty("questCompleted", true);
    expect(final.lastError).toMatchObject({
      code: "INVALID_GATEWAY_RESPONSE",
    });
    expect(
      reports().some((report) => report.body.questCompleted === true),
    ).toBe(false);
  });
});

describe("deadline finalization", () => {
  const NOW = 1_000_000;

  const stalled = (msRemaining: number | null) =>
    report({
      succeeded: false,
      questCompleted: false,
      blockingCode: "OWNER_REWARD_DECISION_REQUIRED",
      runEndsAt:
        msRemaining === null ? null : new Date(NOW + msRemaining).toISOString(),
      tasks: [
        {
          taskId: "t1",
          title: "t",
          taskType: "uniswap_swap",
          status: "reward_pending",
        },
      ],
    });

  it("finalizes inside the buffer instead of scheduling another retry", async () => {
    runDailyQuest.mockResolvedValue(stalled(60_000));
    route({
      "/quests/run-1/complete": () => questFinalized(),
      "/reports": () => okResult({}),
      "/execution": (body) =>
        (body as { operation: string }).operation === "acquire"
          ? acquired()
          : saved(),
    });

    const cycle = await worker().runOnce("run-1");

    // The key and bonus dwarf one task reward, and both are lost at the
    // deadline; the unresolved reward stays recorded for recovery.
    expect(cycle.outcome).toBe("ran");
    const final = checkpoints().at(-1)!;
    expect(final.status).toBe("completed");
    const checkpoint = final.checkpoint as Record<string, unknown>;
    expect(checkpoint.finalizedAtDeadline).toBe(true);
    expect(checkpoint.keyTxHash).toBe(KEY_HASH);
    expect(checkpoint.rewardPendingTaskIds).toEqual(["t1"]);
    expect(checkpoint.questCompleted).toBe(true);
    expect(cycle.report).toMatchObject({
      questCompleted: true,
      succeeded: true,
      keyTxHash: KEY_HASH,
    });
    const reports = call.mock.calls.filter(([path]) =>
      String(path).includes("/reports"),
    );
    expect(reports.at(-1)?.[1]).toMatchObject({
      body: {
        questCompleted: true,
        executionState: "completed",
        completion: { txHash: KEY_HASH },
        tasks: [expect.objectContaining({ status: "reward_pending" })],
      },
    });
  });

  it("asks the owner while there is still time to choose", async () => {
    runDailyQuest.mockResolvedValue(stalled(3_600_000));
    route({
      "/execution": (body) =>
        (body as { operation: string }).operation === "acquire"
          ? acquired()
          : saved(),
    });

    const cycle = await worker().runOnce("run-1");

    expect(cycle.outcome).toBe("decision_required");
    expect(checkpoints().at(-1)?.decisionDeadline).toBe(
      new Date(NOW + 3_600_000 - 120_000).toISOString(),
    );
    expect(
      call.mock.calls.filter(([p]) =>
        String(p).includes("/quests/run-1/complete"),
      ),
    ).toHaveLength(0);
  });

  it("does not finalize a fatally blocked run at the deadline", async () => {
    runDailyQuest.mockResolvedValue(
      report({
        succeeded: false,
        blockingCode: "NOTHING_EXECUTABLE",
        runEndsAt: new Date(NOW + 60_000).toISOString(),
      }),
    );
    route({
      "/quests/run-1/complete": () => okResult({}),
      "/execution": (body) =>
        (body as { operation: string }).operation === "acquire"
          ? acquired()
          : saved(),
    });

    await worker().runOnce("run-1");

    // Nothing ran, so there is no key to secure — finalizing would be noise.
    const final = checkpoints().at(-1)!;
    expect(final.status).toBe("failed");
  });

  it("asks the owner without an automatic deadline when none is known", async () => {
    runDailyQuest.mockResolvedValue(stalled(null));
    route({
      "/execution": (body) =>
        (body as { operation: string }).operation === "acquire"
          ? acquired()
          : saved(),
    });

    const cycle = await worker().runOnce("run-1");

    expect(cycle.outcome).toBe("decision_required");
    expect(checkpoints().at(-1)?.decisionDeadline).toBeNull();
  });
});

describe("durable completion", () => {
  const NOW = 1_000_000;
  const RUN_ENDS = new Date(NOW + 6 * 3_600_000).toISOString();
  const tasks = [
    {
      taskId: "t1",
      title: "Swap",
      taskType: "uniswap_swap",
      status: "claimed",
    },
    {
      taskId: "t2",
      title: "Buy",
      taskType: "vendor_buy",
      status: "reward_pending",
    },
  ];
  const decided = {
    ownerResolution: "finalize",
    cycleSeq: 3,
    tasks,
    runEndsAt: RUN_ENDS,
    settledTaskIds: ["t1"],
    rewardPendingTaskIds: ["t2"],
  };

  /** An execution row that hands each acquire the checkpoint the last cycle saved. */
  function durableExecution(initial: Record<string, unknown>) {
    let state: Record<string, unknown> = initial;
    return (body: unknown) => {
      const request = body as {
        operation: string;
        checkpoint?: Record<string, unknown>;
      };
      if (request.operation === "acquire") {
        return acquired({ checkpoint: state });
      }
      if (request.operation === "checkpoint" && request.checkpoint) {
        state = request.checkpoint;
      }
      return saved();
    };
  }
  const completions = () =>
    call.mock.calls.filter(([path]) =>
      String(path).endsWith("/quests/run-1/complete"),
    );
  const reports = () =>
    call.mock.calls
      .filter(([path]) => String(path).includes("/reports"))
      .map(([, options]) => options as { idempotencyKey: string; body: any });

  it("resumes a transiently failed finalization under the same key, never the quest", async () => {
    const answers = [
      errResult("SERVICE_UNAVAILABLE", 503),
      questFinalized(KEY_HASH, { completionBonusGranted: 25 }),
    ];
    route({
      "/quests/run-1/execution": durableExecution(decided),
      "/quests/run-1/complete": () => answers.shift(),
      "/reports": () => okResult({}),
    });

    const first = await worker({ now: () => NOW }).runOnce("run-1");

    expect(first).toMatchObject({
      outcome: "retry_scheduled",
      failureClass: "retryable",
    });
    const pending = checkpoints().at(-1)!;
    expect(pending.status).toBe("finalizing");
    expect(pending.checkpoint).toMatchObject({ finalizationPending: true });
    expect(pending.checkpoint).not.toHaveProperty("ownerResolution");
    expect(Date.parse(pending.nextRetryAt as string)).toBeLessThan(
      Date.parse(RUN_ENDS),
    );
    expect(reports()).toHaveLength(0);

    const second = await worker({ now: () => NOW + 60_000 }).runOnce("run-1");

    expect(runDailyQuest).not.toHaveBeenCalled();
    expect(second).toMatchObject({ outcome: "ran" });
    expect(completions()).toHaveLength(2);
    expect(
      completions().every(
        ([, options]) => options.idempotencyKey === "finish:run-1",
      ),
    ).toBe(true);
    expect(
      call.mock.calls.some(([path]) => String(path).includes("/tasks/")),
    ).toBe(false);
    const final = checkpoints().at(-1)!;
    expect(final.status).toBe("completed");
    expect(final.checkpoint).toMatchObject({
      questCompleted: true,
      keyTxHash: KEY_HASH,
      completionBonusGranted: 25,
    });
    expect(final.checkpoint).not.toHaveProperty("finalizationPending");
    expect(reports()).toHaveLength(1);
  });

  it("schedules the last finalization retry inside the run window", async () => {
    const endsSoon = new Date(NOW + 60_000).toISOString();
    route({
      "/quests/run-1/execution": durableExecution({
        ...decided,
        runEndsAt: endsSoon,
        finalizeAttempts: 4,
      }),
      "/quests/run-1/complete": () => errResult("SERVICE_UNAVAILABLE", 503),
    });

    await worker({ now: () => NOW }).runOnce("run-1");

    const retryAt = Date.parse(checkpoints().at(-1)!.nextRetryAt as string);
    expect(retryAt).toBeLessThan(Date.parse(endsSoon));
    expect(retryAt).toBeGreaterThan(NOW);
  });

  it("ends a definitively refused finalization once, telling the owner what they keep", async () => {
    route({
      "/quests/run-1/execution": durableExecution(decided),
      "/quests/run-1/complete": () => errResult("RUN_CLOSED", 409),
    });

    const cycle = await worker({ now: () => NOW }).runOnce("run-1");

    expect(cycle.failureClass).toBe("fatal");
    expect(cycle.detail).toContain("no completion key or bonus was issued");
    expect(cycle.detail).toContain("already credited stay credited");
    expect(cycle.detail).toContain("Buy");
    const final = checkpoints().at(-1)!;
    expect(final.status).toBe("failed");
    expect(final.nextRetryAt).toBeNull();
    expect(final.checkpoint).not.toHaveProperty("finalizationPending");
    expect(final.lastError).toMatchObject({ code: "RUN_CLOSED" });
    expect(completions()).toHaveLength(1);
  });

  const stalledAtDeadline = () =>
    report({
      succeeded: false,
      questCompleted: false,
      blockingCode: "OWNER_REWARD_DECISION_REQUIRED",
      runEndsAt: new Date(NOW + 60_000).toISOString(),
      tasks,
    });

  /** Like durableExecution, but the first checkpoint carrying a report is lost, as in a crash. */
  function crashBeforeReport(initial: Record<string, unknown>) {
    const execution = durableExecution(initial);
    let crashed = false;
    return (body: unknown) => {
      const request = body as { checkpoint?: Record<string, unknown> };
      if (request.checkpoint?.pendingReport && !crashed) {
        crashed = true;
        return errResult("INTERNAL_ERROR", 500);
      }
      return execution(body);
    };
  }

  it("saves its intent to finalize before asking the platform to complete the quest", async () => {
    runDailyQuest.mockResolvedValue(stalledAtDeadline());
    let savedWhenCalled: Record<string, unknown> | undefined;
    route({
      "/quests/run-1/execution": durableExecution({ cycleSeq: 2 }),
      "/quests/run-1/complete": () => {
        savedWhenCalled = checkpoints().at(-1);
        return questFinalized(KEY_HASH, { completionBonusGranted: 25 });
      },
      "/reports": () => okResult({}),
    });

    await worker({ now: () => NOW }).runOnce("run-1");

    expect(savedWhenCalled).toMatchObject({
      status: "finalizing",
      checkpoint: { finalizationPending: true },
    });
  });

  it("does not ask the platform to complete the quest when its intent cannot be saved", async () => {
    route({
      "/quests/run-1/execution": (body) =>
        (body as { operation: string }).operation === "acquire"
          ? acquired({ checkpoint: decided })
          : errResult("EXECUTION_VERSION_CONFLICT", 409),
      "/quests/run-1/complete": () => questFinalized(),
    });

    await expect(worker({ now: () => NOW }).runOnce("run-1")).rejects.toThrow();

    expect(completions()).toHaveLength(0);
  });

  it("resumes a deadline finalization lost after the platform confirmed it, without re-running the quest or completing again", async () => {
    runDailyQuest.mockResolvedValueOnce(stalledAtDeadline());
    route({
      "/quests/run-1/execution": crashBeforeReport({ cycleSeq: 2 }),
      "/quests/run-1/complete": () =>
        questFinalized(KEY_HASH, { completionBonusGranted: 25 }),
      "/reports": () => okResult({}),
    });

    await worker({ now: () => NOW })
      .runOnce("run-1")
      .catch(() => null);
    const confirmed = checkpoints().at(-2)!;
    expect(confirmed.status).toBe("finalizing");
    expect(confirmed.checkpoint).toMatchObject({
      finalizationPending: true,
      questCompleted: true,
      keyTxHash: KEY_HASH,
      completionEvidence: {
        runId: "run-1",
        transactionHash: KEY_HASH,
        completionBonusGranted: 25,
      },
    });

    const resumed = await worker({ now: () => NOW + 30_000 }).runOnce("run-1");

    expect(runDailyQuest).toHaveBeenCalledTimes(1);
    expect(completions()).toHaveLength(1);
    expect(resumed).toMatchObject({
      outcome: "ran",
      report: { questCompleted: true, keyTxHash: KEY_HASH },
    });
    expect(reports().at(-1)!.body).toMatchObject({
      questCompleted: true,
      executionState: "completed",
      completion: { txHash: KEY_HASH, bonusAmount: 25 },
    });
    const final = checkpoints().at(-1)!;
    expect(final.status).toBe("completed");
    expect(final.checkpoint).not.toHaveProperty("finalizationPending");
    expect(final.checkpoint).not.toHaveProperty("finalizeCall");
  });

  it("counts the confirming call's payment once when finalization resumes from its evidence", async () => {
    const spend = {
      startingSpendable: [],
      gasSpent: {
        asset: "ETH",
        tokenAddress: null,
        raw: "0",
        decimals: 18,
        formatted: "0",
      },
      principalSpent: [],
      apiSpent: {
        asset: "USDC",
        tokenAddress: null,
        raw: "1000",
        decimals: 6,
        formatted: "0.001",
      },
      fundingSwaps: 0,
      paidCalls: 1,
      discountedCalls: 0,
      guards: {
        maxFundingSwaps: null,
        fundingSwapsRemaining: null,
        maxSteps: 40,
        stepsRemaining: 40,
      },
    };
    route({
      "/quests/run-1/execution": crashBeforeReport({ ...decided, spend }),
      "/quests/run-1/complete": () => ({
        ...questFinalized(KEY_HASH),
        paidAmountRaw: "2000",
      }),
      "/reports": () => okResult({}),
    });

    await worker({ now: () => NOW })
      .runOnce("run-1")
      .catch(() => null);
    await worker({ now: () => NOW + 30_000 }).runOnce("run-1");

    expect(completions()).toHaveLength(1);
    expect(reports().at(-1)!.body.spend).toMatchObject({
      paidCalls: 2,
      apiSpent: { raw: "3000" },
    });
  });

  /** An execution that a cancel closes as completed the moment the worker tries to keep its report. */
  function closedBeforeReport(initial: Record<string, unknown>) {
    const execution = durableExecution(initial);
    let closed = false;
    return (body: unknown) => {
      const request = body as {
        operation: string;
        checkpoint?: Record<string, unknown>;
      };
      if (closed && request.operation === "acquire") {
        return okResult({
          execution: {
            outcome: "terminal",
            execution_id: EXEC,
            status: "completed",
            state_version: 9,
          },
        });
      }
      if (
        request.checkpoint?.pendingReport ||
        request.checkpoint?.reportPayload
      ) {
        closed = true;
      }
      if (closed) return errResult("EXECUTION_LEASE_LOST", 409);
      return execution(body);
    };
  }

  it("publishes a finalized report itself when a cancel closes the completed run before it is kept", async () => {
    route({
      "/quests/run-1/execution": closedBeforeReport(decided),
      "/quests/run-1/complete": () =>
        questFinalized(KEY_HASH, { completionBonusGranted: 25 }),
      "/reports": () => okResult({}),
    });

    const cycle = await worker({ now: () => NOW }).runOnce("run-1");

    expect(cycle).toMatchObject({
      outcome: "ran",
      report: { questCompleted: true, keyTxHash: KEY_HASH },
    });
    expect(reports()).toHaveLength(1);
    expect(reports()[0]!.body).toMatchObject({
      questCompleted: true,
      executionState: "completed",
      completion: { txHash: KEY_HASH, bonusAmount: 25 },
    });
  });

  it("publishes the run's own completed report when a cancel closes it before the report is kept", async () => {
    const completedPayload = {
      dailyQuestRunId: "run-1",
      succeeded: true,
      questCompleted: true,
      headline: "Done",
      summary: "Completed",
      nextSteps: [],
      narrativeSource: "deterministic",
      tasks,
      actions: [],
      executionState: "completed",
      paidCalls: 1,
      discountedCalls: 0,
      blockingReason: null,
      ownerQuestions: [],
      spend: undefined,
      completion: { txHash: KEY_HASH, bonusAmount: 25, rewardWallet: null },
    };
    runDailyQuest.mockImplementation(
      async (
        _wallet: unknown,
        _config: unknown,
        options: { onProgress: (progress: unknown) => Promise<void> },
      ) => {
        await options.onProgress({
          actionTimeline: [],
          spend: undefined,
          completion: {
            runId: "run-1",
            transactionHash: KEY_HASH,
            completionBonusGranted: 25,
            rewardWallet: null,
            runEndsAt: RUN_ENDS,
            questTitle: "Daily",
          },
        });
        await options.onProgress({
          actionTimeline: [],
          spend: undefined,
          reportPayload: completedPayload,
        });
        throw new Error("unreachable");
      },
    );
    route({
      "/quests/run-1/execution": closedBeforeReport({ cycleSeq: 2 }),
      "/reports": () => okResult({}),
    });

    const cycle = await worker({ now: () => NOW }).runOnce("run-1");

    expect(runDailyQuest).toHaveBeenCalledTimes(1);
    expect(cycle).toMatchObject({
      outcome: "ran",
      report: { questCompleted: true, keyTxHash: KEY_HASH },
    });
    expect(reports()).toHaveLength(1);
    expect(reports()[0]!.body).toEqual(completedPayload);
  });

  // A run a cancel closed as completed keeps a retained report and hands it back on a later acquire.
  function closedWithRetention(initial: Record<string, unknown>) {
    const execution = durableExecution(initial);
    let closed = false;
    let state: Record<string, unknown> = initial;
    return (body: unknown) => {
      const request = body as {
        operation: string;
        checkpoint?: Record<string, unknown>;
        report?: Record<string, unknown>;
      };
      if (request.operation === "retain_report") {
        if (!closed) return errResult("EXECUTION_NOT_COMPLETED", 409);
        state = { ...state, pendingReport: request.report };
        return okResult({ execution: { outcome: "retained" } });
      }
      if (closed && request.operation === "acquire") {
        return okResult({
          execution: {
            outcome: "terminal",
            execution_id: EXEC,
            status: "completed",
            state_version: 9,
            checkpoint: state,
          },
        });
      }
      if (
        request.checkpoint?.pendingReport ||
        request.checkpoint?.reportPayload
      ) {
        closed = true;
      }
      if (closed) return errResult("EXECUTION_LEASE_LOST", 409);
      if (request.operation === "checkpoint" && request.checkpoint) {
        state = request.checkpoint;
      }
      return execution(body);
    };
  }

  const retentions = () =>
    call.mock.calls
      .map(([, options]) => (options as { body?: any })?.body)
      .filter((body) => body?.operation === "retain_report");

  it("retains a finalized report on the closed run when publishing it fails, and a later cycle delivers that exact report", async () => {
    const answers = [errResult("REPORT_SAVE_FAILED", 503), okResult({})];
    route({
      "/quests/run-1/execution": closedWithRetention(decided),
      "/quests/run-1/complete": () =>
        questFinalized(KEY_HASH, { completionBonusGranted: 25 }),
      "/reports": () => answers.shift(),
    });

    const first = await worker({ now: () => NOW }).runOnce("run-1");

    expect(first).toMatchObject({
      outcome: "ran",
      report: { questCompleted: true, keyTxHash: KEY_HASH },
    });
    expect(retentions()).toHaveLength(1);
    const attempted = reports()[0]!;
    expect(retentions()[0].report.payload).toEqual(attempted.body);

    const later = await worker({ now: () => NOW + 60_000 }).runOnce("run-1");

    expect(later).toMatchObject({ outcome: "terminal" });
    expect(completions()).toHaveLength(1);
    expect(reports()).toHaveLength(2);
    expect(reports()[1]).toEqual(attempted);
  });

  it("retains the run's own completed report when a cancel closes it and publishing fails", async () => {
    const completedPayload = {
      dailyQuestRunId: "run-1",
      succeeded: true,
      questCompleted: true,
      headline: "Done",
      summary: "Completed",
      nextSteps: [],
      narrativeSource: "deterministic",
      tasks,
      actions: [],
      executionState: "completed",
      paidCalls: 1,
      discountedCalls: 0,
      blockingReason: null,
      ownerQuestions: [],
      spend: undefined,
      completion: { txHash: KEY_HASH, bonusAmount: 25, rewardWallet: null },
    };
    runDailyQuest.mockImplementation(
      async (
        _wallet: unknown,
        _config: unknown,
        options: { onProgress: (progress: unknown) => Promise<void> },
      ) => {
        await options.onProgress({
          actionTimeline: [],
          spend: undefined,
          completion: {
            runId: "run-1",
            transactionHash: KEY_HASH,
            completionBonusGranted: 25,
            rewardWallet: null,
            runEndsAt: RUN_ENDS,
            questTitle: "Daily",
          },
        });
        await options.onProgress({
          actionTimeline: [],
          spend: undefined,
          reportPayload: completedPayload,
        });
        throw new Error("unreachable");
      },
    );
    const answers = [errResult("REPORT_SAVE_FAILED", 503), okResult({})];
    route({
      "/quests/run-1/execution": closedWithRetention({ cycleSeq: 2 }),
      "/reports": () => answers.shift(),
    });

    await worker({ now: () => NOW }).runOnce("run-1");

    expect(retentions()).toHaveLength(1);
    expect(retentions()[0].report).toEqual({
      payload: completedPayload,
      attemptVersion: 2,
      attempts: 1,
    });

    await worker({ now: () => NOW + 60_000 }).runOnce("run-1");

    expect(runDailyQuest).toHaveBeenCalledTimes(1);
    expect(reports()).toHaveLength(2);
    expect(reports()[1]).toEqual(reports()[0]);
    expect(reports()[1]!.body).toEqual(completedPayload);
  });

  it("does not publish when a lost checkpoint leaves the run open", async () => {
    let checkpointsSeen = 0;
    route({
      "/quests/run-1/execution": (body) => {
        const request = body as { operation: string };
        if (request.operation === "acquire") {
          return checkpointsSeen === 0
            ? acquired({ checkpoint: decided })
            : errResult("EXECUTION_BUSY", 409);
        }
        checkpointsSeen += 1;
        return checkpointsSeen <= 2
          ? saved()
          : errResult("EXECUTION_LEASE_LOST", 409);
      },
      "/quests/run-1/complete": () => questFinalized(KEY_HASH),
      "/reports": () => okResult({}),
    });

    await expect(worker({ now: () => NOW }).runOnce("run-1")).rejects.toThrow();

    expect(reports()).toHaveLength(0);
  });

  it("ends a finalization the platform refuses outright instead of retrying it", async () => {
    route({
      "/quests/run-1/execution": durableExecution(decided),
      "/quests/run-1/complete": () => errResult("QUEST_INCOMPLETE", 400),
    });

    const cycle = await worker({ now: () => NOW }).runOnce("run-1");

    expect(cycle.failureClass).toBe("fatal");
    const final = checkpoints().at(-1)!;
    expect(final.status).toBe("failed");
    expect(final.nextRetryAt).toBeNull();
    expect(final.lastError).toMatchObject({ code: "QUEST_INCOMPLETE" });
    expect(completions()).toHaveLength(1);
  });

  it("ends a reconciled finish the platform refuses because the owner cancelled, without retrying it", async () => {
    route({
      "/quests/run-1/execution": durableExecution({
        ...decided,
        finalizationPending: true,
      }),
      "/quests/run-1/complete": () => errResult("RUN_CANCELLED", 409),
    });

    const cycle = await worker({ now: () => NOW }).runOnce("run-1");

    expect(cycle.failureClass).toBe("fatal");
    expect(checkpoints().at(-1)).toMatchObject({
      status: "failed",
      nextRetryAt: null,
      lastError: { code: "RUN_CANCELLED" },
    });
    expect(runDailyQuest).not.toHaveBeenCalled();
  });

  it("reports a recovered completion whose bonus the cancel withheld", async () => {
    route({
      "/quests/run-1/execution": durableExecution({
        ...decided,
        finalizationPending: true,
      }),
      "/quests/run-1/complete": () =>
        questFinalized(KEY_HASH, { completionBonusWithheld: true }),
      "/reports": () => okResult({}),
    });

    await worker({ now: () => NOW }).runOnce("run-1");

    expect(runDailyQuest).not.toHaveBeenCalled();
    expect(reports().at(-1)!.body).toMatchObject({
      questCompleted: true,
      completion: { txHash: KEY_HASH, bonusAmount: 0, bonusWithheld: true },
    });
    expect(reports().at(-1)!.body.summary).toContain(
      "cancelled before its completion bonus was credited",
    );
  });

  it("still retries a completion bonus that another attempt is finalizing", async () => {
    route({
      "/quests/run-1/execution": durableExecution(decided),
      "/quests/run-1/complete": () => ({
        ...errResult("BONUS_CLAIM_IN_PROGRESS", 409),
        retryable: true,
      }),
    });

    const cycle = await worker({ now: () => NOW }).runOnce("run-1");

    expect(cycle).toMatchObject({
      outcome: "retry_scheduled",
      failureClass: "retryable",
    });
    expect(checkpoints().at(-1)!.status).toBe("finalizing");
  });

  it("says the completion key was issued when only its bonus failed, and keeps saying so after a retry", async () => {
    const answers = [
      {
        ...errResult("BONUS_AWARD_FAILED", 503),
        retryable: true,
        data: {
          transactionHash: KEY_HASH,
          keyTokenId: "7",
          completionBonusAwarded: false,
        },
      },
      errResult("RUN_CLOSED", 409),
    ];
    route({
      "/quests/run-1/execution": durableExecution(decided),
      "/quests/run-1/complete": () => answers.shift(),
    });

    await worker({ now: () => NOW }).runOnce("run-1");
    const cycle = await worker({ now: () => NOW + 60_000 }).runOnce("run-1");

    expect(cycle.failureClass).toBe("fatal");
    expect(cycle.detail).toContain("completion key was issued");
    expect(cycle.detail).toContain(KEY_HASH);
    expect(cycle.detail).toContain("bonus was not awarded");
    expect(cycle.detail).not.toContain("no completion key");
    expect(checkpoints().at(-1)!.checkpoint).toMatchObject({
      keyTxHash: KEY_HASH,
    });
  });

  it("keeps a finalized completion when its report fails, and later delivers that exact report", async () => {
    const reportAnswers = [errResult("INTERNAL_ERROR", 500), okResult({})];
    route({
      "/quests/run-1/execution": durableExecution(decided),
      "/quests/run-1/complete": () =>
        questFinalized(KEY_HASH, { completionBonusGranted: 25 }),
      "/reports": () => reportAnswers.shift(),
    });

    const first = await worker({ now: () => NOW }).runOnce("run-1");

    expect(first).toMatchObject({
      outcome: "retry_scheduled",
      failureClass: "retryable",
    });
    const pending = checkpoints().at(-1)!;
    expect(pending.status).toBe("finalizing");
    expect(pending.lastError).toMatchObject({
      code: "REPORT_PUBLICATION_FAILED",
    });
    expect(pending.checkpoint).toMatchObject({
      questCompleted: true,
      keyTxHash: KEY_HASH,
      completionBonusGranted: 25,
    });
    const [failed] = reports();

    const second = await worker({ now: () => NOW + 60_000 }).runOnce("run-1");

    expect(second.outcome).toBe("ran");
    expect(completions()).toHaveLength(1);
    expect(runDailyQuest).not.toHaveBeenCalled();
    const [, delivered] = reports();
    expect(delivered!.idempotencyKey).toBe(failed!.idempotencyKey);
    expect(delivered!.body).toEqual(failed!.body);
    expect(delivered!.body).toMatchObject({
      questCompleted: true,
      executionState: "completed",
      completion: { txHash: KEY_HASH, bonusAmount: 25 },
    });
    const final = checkpoints().at(-1)!;
    expect(final.status).toBe("completed");
    expect(final.checkpoint).not.toHaveProperty("pendingReport");
    expect(second.report).toMatchObject({
      questCompleted: true,
      keyTxHash: KEY_HASH,
    });
  });

  it("does not let a failed report write turn a completed run into a retry of the quest", async () => {
    const reportAnswers = [okResult({})];
    runDailyQuest.mockResolvedValueOnce(report({ reportPublished: false }));
    route({
      "/quests/run-1/execution": durableExecution({ cycleSeq: 2 }),
      "/reports": () => reportAnswers.shift(),
    });

    const first = await worker({ now: () => NOW }).runOnce("run-1");

    expect(first).toMatchObject({
      outcome: "retry_scheduled",
      failureClass: "retryable",
    });
    const pending = checkpoints().at(-1)!;
    expect(pending.status).toBe("finalizing");
    expect(pending.checkpoint).toMatchObject({
      questCompleted: true,
      pendingReport: { attemptVersion: 2 },
    });

    const second = await worker({ now: () => NOW + 60_000 }).runOnce("run-1");

    expect(runDailyQuest).toHaveBeenCalledTimes(1);
    expect(second.outcome).toBe("ran");
    expect(reports()).toHaveLength(1);
    expect(reports()[0]).toMatchObject({
      idempotencyKey: `report:run-1:${EXEC}:2`,
      body: { questCompleted: true, dailyQuestRunId: "run-1" },
    });
    expect(checkpoints().at(-1)!.status).toBe("completed");
  });

  it("hands a restart the completion this execution already secured", async () => {
    const evidence = {
      runId: "run-1",
      transactionHash: KEY_HASH,
      completionBonusGranted: 25,
      rewardWallet: "0xagent",
      runEndsAt: RUN_ENDS,
      questTitle: "Daily",
    };
    route({
      "/quests/run-1/execution": durableExecution({
        cycleSeq: 1,
        completionEvidence: evidence,
      }),
    });

    await worker({ now: () => NOW }).runOnce("run-1");

    expect(runDailyQuest.mock.calls[0]?.[2]).toMatchObject({
      restoredCompletion: evidence,
    });
  });

  it("does not hand over a completion recorded for another run", async () => {
    route({
      "/quests/run-1/execution": durableExecution({
        completionEvidence: { runId: "run-0", transactionHash: KEY_HASH },
      }),
    });

    await worker({ now: () => NOW }).runOnce("run-1");

    expect(runDailyQuest.mock.calls[0]?.[2]).not.toHaveProperty(
      "restoredCompletion",
      expect.anything(),
    );
  });
});

describe("AgentWorker.start", () => {
  it("refuses to start when the network preflight fails", async () => {
    assertAgentNetwork.mockRejectedValue(new Error("wrong chain"));

    await expect(worker().start()).rejects.toThrow(/wrong chain/);
    expect(runDailyQuest).not.toHaveBeenCalled();
  });

  it("polls for the configured number of cycles", async () => {
    route({
      "/execution": (body) =>
        (body as { operation: string }).operation === "acquire"
          ? acquired()
          : saved(),
    });

    const cycles = await worker({ maxCycles: 2 }).start();

    expect(cycles).toHaveLength(2);
    expect(cycles.every((cycle) => cycle.outcome === "ran")).toBe(true);
  });

  it("does not sleep after its final cycle", async () => {
    route({
      "/execution": (body) =>
        (body as { operation: string }).operation === "acquire"
          ? acquired()
          : saved(),
    });

    await worker({ maxCycles: 1 }).start();

    expect(sleep).not.toHaveBeenCalledWith(30_000);
  });

  it("survives an unexpected error and keeps polling", async () => {
    call.mockRejectedValue(new Error("boom"));

    const cycles = await worker({ maxCycles: 2 }).start();

    // One bad cycle must not stop every other owner's work.
    expect(cycles).toHaveLength(2);
    expect(cycles[0]).toMatchObject({ outcome: "retry_scheduled" });
  });

  it("stops working a terminal run without ending the worker", async () => {
    route({
      "/execution": () => okResult({ execution: { outcome: "terminal" } }),
    });

    const cycles = await worker({ maxCycles: 3 }).start();

    // A finished run is not a finished worker: it keeps polling for the next
    // one, but never leases the run it already knows is done.
    expect(cycles.map((cycle) => cycle.outcome)).toEqual([
      "terminal",
      "no_work",
      "no_work",
    ]);
  });

  it("leaves a run alone while the server says it is not due, and says when it is", async () => {
    route({
      "/execution": () =>
        okResult({
          execution: {
            outcome: "waiting",
            status: "waiting_retry",
            next_retry_at: "2026-12-06T12:05:00.000Z",
          },
        }),
    });

    const cycles = await worker({ maxCycles: 2 }).start();

    expect(cycles.map((cycle) => cycle.outcome)).toEqual([
      "waiting",
      "waiting",
    ]);
    expect(cycles[0]).toMatchObject({
      status: "waiting_retry",
      retryAt: "2026-12-06T12:05:00.000Z",
    });
    expect(runDailyQuest).not.toHaveBeenCalled();
  });

  it("does not re-list the priced quest catalogue on every poll", async () => {
    route({
      "/quests/run-9/execution": (body) =>
        (body as { operation: string }).operation === "acquire"
          ? acquired()
          : saved(),
      "/quests": () =>
        okResult({ runs: [{ id: "run-9", eligibility: { eligible: true } }] }),
    });

    await worker({ runId: undefined, maxCycles: 3 }).start();

    const listCalls = call.mock.calls.filter(
      ([path]) => String(path) === "/api/agent/v1/quests",
    );
    expect(listCalls).toHaveLength(1);
  });

  it("reports no work when nothing is eligible", async () => {
    route({ "/quests": () => okResult({ runs: [] }) });

    const cycles = await worker({ runId: undefined, maxCycles: 1 }).start();

    expect(cycles[0]).toEqual({ outcome: "no_work" });
    expect(runDailyQuest).not.toHaveBeenCalled();
  });

  it("picks the eligible run when none was named", async () => {
    route({
      "/quests/run-9/execution": (body) =>
        (body as { operation: string }).operation === "acquire"
          ? acquired()
          : saved(),
      "/quests": () =>
        okResult({ runs: [{ id: "run-9", eligibility: { eligible: true } }] }),
    });

    const cycles = await worker({ runId: undefined, maxCycles: 1 }).start();

    expect(cycles[0]).toMatchObject({ outcome: "ran", runId: "run-9" });
  });

  it("stops when its abort signal is already raised", async () => {
    const controller = new AbortController();
    controller.abort();

    const cycles = await worker({ signal: controller.signal }).start();

    expect(cycles).toEqual([]);
  });
});

it("does not report completion after a rejected final checkpoint", async () => {
  call.mockImplementation(async (_path, options) =>
    options.body.operation === "acquire"
      ? acquired()
      : errResult("EXECUTION_LEASE_LOST", 409),
  );
  runDailyQuest.mockResolvedValue(report());
  await expect(
    new AgentWorker(wallet, config, { sleep }).runOnce("run-1"),
  ).rejects.toThrow("checkpoint");
  expect(checkpoints()).toHaveLength(1);
});
