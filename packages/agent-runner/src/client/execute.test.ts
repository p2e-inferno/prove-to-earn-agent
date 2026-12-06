/** @jest-environment node */
jest.mock("../network", () => ({ assertAgentNetwork: jest.fn(async () => undefined) }));

import fixtures from "./__fixtures__/agentic-markets-fixtures.json";
import { assertAgentNetwork } from "../network";
import { AgentWorker, type WorkerCycle } from "../worker";
import type { AgentSession } from "../session";
import type { AgentWallet } from "../wallet";
import type { RunnerConfig } from "../config";
import type { RunReport } from "../run";
import {
  LOCAL_EXECUTION_MODE,
  LocalExecutor,
  explorerTxUrl,
  type ExecutionWorker,
} from "./execute";

const RUN = "11111111-1111-4111-8111-111111111111";
const TX = `0x${"ab".repeat(32)}`;

function report(overrides: Partial<RunReport> = {}): RunReport {
  return {
    runId: RUN,
    questTitle: "Swap on Uniswap",
    agentAddress: "0xagent",
    walletProvider: "local",
    tasks: [
      {
        taskId: "task-1",
        title: "Swap ETH for USDC",
        taskType: "uniswap_swap",
        status: "claimed",
        txHash: TX,
        rewardAmount: 50,
      },
    ],
    questCompleted: true,
    totalPaidCalls: 3,
    discountedCalls: 0,
    actionTimeline: [
      {
        actionName: "p2e_uniswap_swap",
        purpose: "quest_task",
        taskId: "task-1",
        status: "confirmed",
        txHash: TX,
      },
    ],
    narrative: {
      headline: "Quest completed and 50 xDG claimed.",
      summary: "",
      nextSteps: [],
      source: "deterministic",
    },
    succeeded: true,
    ...overrides,
  } as RunReport;
}

function scripted(
  outcomes: WorkerCycle[],
  preflight: jest.Mock<Promise<void>, []> = jest.fn(async (): Promise<void> => undefined),
) {
  const runOnce = jest.fn(async () => outcomes.shift() ?? { outcome: "no_work" as const });
  const worker: ExecutionWorker = { preflight, runOnce };
  return { worker, runOnce, preflight };
}

function executor(worker: ExecutionWorker, chainId = 8453) {
  return new LocalExecutor({
    createWorker: () => worker,
    executionChainId: chainId,
    ownerConsoleUrl: "https://p2einferno.com/lobby/agents",
  });
}

describe("execution mode compatibility", () => {
  it("matches the mode the backend contract issues to a local agent", () => {
    expect(fixtures.session.responseSchema.data.executionMode).toBe(LOCAL_EXECUTION_MODE);
  });

  function workerWithMode(mode: "owner_invoked" | "scheduled") {
    const session = {
      executionMode: jest.fn(async () => mode),
    } as unknown as AgentSession;
    return new AgentWorker(
      { address: "0xagent" } as unknown as AgentWallet,
      { walletProvider: "local" } as RunnerConfig,
      { requiredExecutionMode: LOCAL_EXECUTION_MODE, session },
    );
  }

  it("passes the real worker preflight for the contract's mode, with the local ETH/USDC network check", async () => {
    await expect(workerWithMode("owner_invoked").preflight()).resolves.toBeUndefined();
    expect(assertAgentNetwork).toHaveBeenCalledWith(expect.anything(), expect.anything(), true);
  });

  it("reports a mismatched mode as a preflight failure and executes nothing", async () => {
    const worker = workerWithMode("scheduled");
    const runOnce = jest.spyOn(worker, "runOnce");
    const result = await executor(worker).execute(RUN);
    expect(result.outcome).toBe("preflight_failed");
    expect(result.detail).toMatch(/execution mode is scheduled, not owner_invoked/i);
    expect(result.summary).toMatch(/different execution mode/);
    expect(runOnce).not.toHaveBeenCalled();
  });
});

describe("LocalExecutor", () => {
  it("runs preflight before the first cycle and follows continuations to completion", async () => {
    const order: string[] = [];
    const { worker, runOnce } = scripted(
      [
        { outcome: "continue", runId: RUN },
        { outcome: "ran", runId: RUN, report: report() },
      ],
      jest.fn(async (): Promise<void> => {
        order.push("preflight");
      }),
    );
    runOnce.mockImplementation(async () => {
      order.push("runOnce");
      return order.length === 2
        ? { outcome: "continue", runId: RUN }
        : { outcome: "ran", runId: RUN, report: report() };
    });
    const progress: string[] = [];
    const result = await executor(worker).execute(RUN, (line) => progress.push(line));

    expect(order).toEqual(["preflight", "runOnce", "runOnce"]);
    expect(result).toMatchObject({
      outcome: "ran",
      questCompleted: true,
      cycles: 2,
      summary: "Quest completed and 50 xDG claimed.",
    });
    expect(result.transactions[0]).toEqual({
      action: "p2e_uniswap_swap",
      purpose: "quest_task",
      status: "confirmed",
      txHash: TX,
      explorerUrl: `https://basescan.org/tx/${TX}`,
    });
    expect(result.tasks[0]).toMatchObject({ status: "claimed", rewardAmount: 50 });
    expect(progress.length).toBeGreaterThan(1);
  });

  it("builds explorer links from the platform's execution chain, not a hardcoded network", () => {
    expect(explorerTxUrl(84532, TX)).toBe(`https://sepolia.basescan.org/tx/${TX}`);
    expect(explorerTxUrl(1, TX)).toBe(`https://etherscan.io/tx/${TX}`);
    expect(explorerTxUrl(999999, TX)).toBeNull();
  });

  it.each([
    ["waiting", /holding this run/],
    ["busy", /lease/],
    ["terminal", /already closed/],
    ["forbidden", /does not allow/],
    ["no_work", /nothing to execute/],
    ["network_failed", /network or RPC/],
    ["retry_scheduled", /temporary problem/],
  ] as const)("maps %s accurately", async (outcome, summary) => {
    const { worker } = scripted([{ outcome, runId: RUN }]);
    const result = await executor(worker).execute(RUN);
    expect(result.outcome).toBe(outcome);
    expect(result.summary).toMatch(summary);
    expect(result.questCompleted).toBe(false);
  });

  it("says whether a waiting run is held for a scheduled retry or for the owner", async () => {
    const retry = scripted([
      { outcome: "waiting", runId: RUN, status: "waiting_retry", retryAt: "2026-12-06T12:05:00.000Z" },
    ]);
    const retried = await executor(retry.worker).execute(RUN);
    expect(retried.summary).toBe(
      "P2E Inferno has scheduled this run's next attempt for 12:05 UTC. Nothing needs the owner; ask me to continue after that time.",
    );

    const decision = scripted([{ outcome: "waiting", runId: RUN, status: "decision_required" }]);
    const decided = await executor(decision.worker).execute(RUN);
    expect(decided.summary).toMatch(/decision only the owner can make/);
    expect(decided.summary).toMatch(/Activity → Run status/);
  });

  it("relays an owner decision with where to resolve it, and never answers it", async () => {
    const { worker, runOnce } = scripted([
      {
        outcome: "decision_required",
        runId: RUN,
        report: report({
          questCompleted: false,
          succeeded: false,
          narrative: {
            headline: "",
            summary: "",
            nextSteps: [],
            decision: "The reward claim keeps failing. Retry or finalize without it?",
            source: "llm",
          },
        }),
      },
    ]);
    const result = await executor(worker).execute(RUN);
    expect(result.outcome).toBe("decision_required");
    expect(result.ownerDecision).toEqual({
      question: "The reward claim keeps failing. Retry or finalize without it?",
      facts: undefined,
      resolveAt: "https://p2einferno.com/lobby/agents (Activity → Run status)",
    });
    expect(runOnce).toHaveBeenCalledTimes(1);
  });

  it("cancels cooperatively: the in-flight cycle finishes, no further cycle starts", async () => {
    let releaseCycle!: () => void;
    const inFlight = new Promise<void>((resolve) => {
      releaseCycle = resolve;
    });
    const runOnce = jest.fn(async (): Promise<WorkerCycle> => {
      await inFlight;
      return {
        outcome: "continue",
        runId: RUN,
        report: report({
          questCompleted: false,
          actionTimeline: [
            {
              actionName: "p2e_uniswap_swap",
              purpose: "quest_task",
              taskId: "task-1",
              status: "submitted",
              txHash: TX,
            },
          ],
        }),
      };
    });
    const exec = executor({ preflight: jest.fn(async () => undefined), runOnce });
    const running = exec.execute(RUN);
    await new Promise((resolve) => setImmediate(resolve));

    const cancel = exec.cancel();
    expect(cancel.requested).toBe(true);
    expect(cancel.message).toMatch(/never re-sent/);
    releaseCycle();
    const result = await running;

    expect(runOnce).toHaveBeenCalledTimes(1);
    expect(result.outcome).toBe("cancelled");
    expect(result.transactions[0]).toMatchObject({ status: "submitted", txHash: TX });
    expect(exec.isRunning()).toBe(false);
  });

  it("refuses a second concurrent execution", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const exec = executor({
      preflight: jest.fn(async () => undefined),
      runOnce: jest.fn(async () => {
        await gate;
        return { outcome: "ran" as const, runId: RUN, report: report() };
      }),
    });
    const first = exec.execute(RUN);
    await expect(exec.execute(RUN)).rejects.toThrow(/already executing/);
    release();
    await first;
    expect(exec.status().recent).toHaveLength(1);
  });

  it("stops after the cycle bound and says the run can be continued", async () => {
    const { worker } = scripted(Array.from({ length: 20 }, () => ({ outcome: "continue" as const, runId: RUN })));
    const exec = new LocalExecutor({
      createWorker: () => worker,
      executionChainId: 8453,
      ownerConsoleUrl: "x",
      maxCycles: 3,
    });
    const result = await exec.execute(RUN);
    expect(result).toMatchObject({ outcome: "continue", cycles: 3 });
    expect(result.summary).toMatch(/continue it/);
  });
});

describe("LocalExecutor step progress", () => {
  it("prints each transaction and reward claim between the run's cycle lines", async () => {
    const swap = {
      candidateId: "swap-usdc",
      actionName: "p2e_uniswap_swap",
      purpose: "quest_task" as const,
      taskId: "task-1",
      principal: { asset: "USDC" as const, tokenAddress: null, decimals: 6, raw: "100000", formatted: "0.1" },
    };
    const outcomes: WorkerCycle[] = [{ outcome: "continue" }, { outcome: "ran", report: report() }];
    const executor = new LocalExecutor({
      createWorker: (_runId, display) => ({
        preflight: async () => undefined,
        runOnce: async () => {
          if (outcomes.length === 2) {
            display.onActionTimeline([{ ...swap, status: "submitted", txHash: TX }]);
            display.onActionTimeline([{ ...swap, status: "confirmed", txHash: TX }]);
            display.onTaskSettling({ taskId: "task-1", title: "Swap 0.1 USDC" });
            display.onTaskSettled({ taskId: "task-1", title: "Swap 0.1 USDC", taskType: "uniswap_swap", status: "claimed", rewardAmount: 605 });
          } else {
            display.onActionTimeline([{ ...swap, status: "confirmed", txHash: TX }]);
          }
          return outcomes.shift()!;
        },
      }),
      executionChainId: 8453,
      ownerConsoleUrl: "https://p2einferno.com/lobby/agents",
    });
    const lines: string[] = [];

    await executor.execute(RUN, (line) => lines.push(line));

    expect(lines).toEqual([
      "Checking network, contracts and execution mode",
      `Executing run ${RUN}`,
      "Swapping 0.1 USDC: sent 0xabab…abab",
      "Swapping 0.1 USDC: confirmed",
      'Claiming the reward for "Swap 0.1 USDC"…',
      'Claimed 605 xDG for "Swap 0.1 USDC"',
      `Continuing run ${RUN} (cycle 2)`,
    ]);
  });
});
