/**
 * @jest-environment node
 */

const call = jest.fn();
const fetchAgentHistory = jest.fn();
const observeCandidates = jest.fn();
const executeCandidate = jest.fn();
const chatCompletion = jest.fn();
const narrateRun = jest.fn();
const mockSignDelegatedAttestation = jest.fn();
const mockVerifyTypedData = jest.fn();
const mockKeccak256 = jest.fn();
let modelCandidateIds: string[] = [];

jest.mock("@vendor/ai-client", () => ({
  chatCompletion: (...args: unknown[]) => chatCompletion(...args),
}));

jest.mock("./session", () => ({
  AgentSession: class {
    call(...args: unknown[]) {
      return call(...args);
    }
    restoreUnresolvedPayments() {}
    unresolvedPayments() {
      return [];
    }
  },
}));

jest.mock("./graph", () => ({
  fetchAgentHistory: (...args: unknown[]) => fetchAgentHistory(...args),
  summarizeHistory: jest.requireActual("./graph").summarizeHistory,
}));

// The candidate layer owns chain access; this suite is about what the run does
// with its results, so it is driven rather than simulated.
jest.mock("./candidates", () => ({
  observeCandidates: (...args: unknown[]) => observeCandidates(...args),
  executeCandidate: (...args: unknown[]) => executeCandidate(...args),
}));

jest.mock("./brain", () => ({
  narrateRun: (...args: unknown[]) => narrateRun(...args),
  deterministicNarrative: () => ({
    headline: "Still working.",
    summary: "",
    nextSteps: [],
    source: "deterministic",
  }),
}));

jest.mock("@ethereum-attestation-service/eas-sdk", () => ({
  EAS: class {
    connect() {
      return this;
    }
    async getDelegated() {
      return { signDelegatedAttestation: mockSignDelegatedAttestation };
    }
  },
}));

jest.mock("ethers", () => ({
  ethers: {
    JsonRpcProvider: class {},
    Signature: { from: () => ({ serialized: "0xs1" }) },
    verifyTypedData: (...args: unknown[]) => mockVerifyTypedData(...args),
    getAddress: (address: string) => address.toLowerCase(),
    TypedDataEncoder: { hash: () => "0xdigest" },
    keccak256: (...args: unknown[]) => mockKeccak256(...args),
  },
}));

import { UNISWAP_ADDRESSES } from "@vendor/uniswap/constants";
import { runDailyQuest } from "./run";
import { classifyFailure } from "./worker";
import { TransactionNotSentError, type AgentWallet } from "./wallet";
import type { RunnerConfig } from "./config";
import {
  actionCandidateSchema,
  assetAmount,
  type ActionCandidate,
} from "./actions/types";
import { actionByName } from "./actions/registry";

const waitForReceipt = jest.fn();
const getTransactionReceipt = jest.fn();
const sendRawTransaction = jest.fn();
const getTransaction = jest.fn();
const sendTransaction = jest.fn();

const wallet = {
  address: "0xagent",
  provider: "local",
  sendTransaction: (...args: unknown[]) => sendTransaction(...args),
  waitForReceipt: (...args: unknown[]) => waitForReceipt(...args),
  publicClient: {
    getTransactionReceipt: (...args: unknown[]) =>
      getTransactionReceipt(...args),
    sendRawTransaction: (...args: unknown[]) => sendRawTransaction(...args),
    getTransaction: (...args: unknown[]) => getTransaction(...args),
  },
} as unknown as AgentWallet;

const config = {
  gatewayBaseUrl: "https://gw.test",
  chainId: 8453,
} as unknown as RunnerConfig;

const HASH = `0x${"11".repeat(32)}`;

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

const swapTask = (id: string, overrides: Record<string, unknown> = {}) => ({
  id,
  title: `Swap ${id}`,
  task_type: "uniswap_swap",
  task_config: {
    pair: "ETH_UP",
    direction: "A_TO_B",
    required_amount_in: "1000",
    ...overrides,
  },
});

const candidateFor = (taskId: string): ActionCandidate =>
  actionCandidateSchema.parse({
    candidateId: `cand_${taskId
      .replace(/[^a-f0-9]/g, "a")
      .padEnd(32, "0")
      .slice(0, 32)}`,
    actionName: "p2e_uniswap_swap",
    actionVersion: 2,
    purpose: { kind: "quest_task", taskId },
    input: {},
    analysis: {
      executableNow: true,
      requirements: [],
      effects: [],
      blockers: [],
      gasEstimateRaw: null,
      quote: {
        source: "rpc",
        blockNumber: "1",
        observedAt: new Date().toISOString(),
        expiresAt: null,
      },
    },
    stateVersion: "s1",
    estimatedCostUsd: null,
    usefulEffects: 1,
    rank: 1,
    explanation: "go",
    expiresAt: null,
  });

function listWith(tasks: unknown[]) {
  return okResult({
    runs: [
      {
        id: "run-1",
        eligibility: { eligible: true },
        template: { title: "Daily" },
        daily_quest_run_tasks: tasks,
      },
    ],
  });
}

/** Routes each gateway path to a queued response, so order is not assumed. */
function route(handlers: Record<string, (options?: unknown) => unknown>) {
  call.mockImplementation(async (path: string, options?: unknown) => {
    if (path.endsWith("/quests/run-1")) {
      return (
        handlers["/quests/run-1"]?.(options) ?? okResult({ completions: [] })
      );
    }
    const key = Object.keys(handlers).find((k) => path.includes(k));
    if (!key) throw new Error(`Unrouted gateway call: ${path}`);
    return handlers[key]!(options);
  });
}

const published = () =>
  call.mock.calls.filter(([path]) => String(path).includes("/reports"));

/**
 * Drive the planner as a model would: observe, then execute whatever the
 * current observation offers first, until nothing is left.
 */
function modelPicksEveryCandidate() {
  process.env.OPENROUTER_API_KEY = "test-key";
  modelCandidateIds = [];
  let turn = 0;
  chatCompletion.mockImplementation(async () => {
    turn += 1;
    if (turn % 2 === 1) {
      return {
        success: true,
        finishReason: "tool_calls",
        toolCalls: [
          {
            id: `c${turn}`,
            function: { name: "observe_run", arguments: "{}" },
          },
        ],
        assistantMessage: { role: "assistant", content: null, tool_calls: [] },
      };
    }
    const observed = observeCandidates.mock.results.at(-1)?.value
      ? await observeCandidates.mock.results.at(-1)!.value
      : null;
    const next =
      modelCandidateIds.shift() ?? observed?.candidates?.[0]?.candidateId;
    if (!next) return { success: true, finishReason: "stop", content: "done" };
    return {
      success: true,
      finishReason: "tool_calls",
      toolCalls: [
        {
          id: `c${turn}`,
          function: {
            name: "execute_candidate",
            arguments: JSON.stringify({ candidateId: next }),
          },
        },
      ],
      assistantMessage: { role: "assistant", content: null, tool_calls: [] },
    };
  });
  observeCandidates.mockImplementation(
    async (args: {
      settledTaskIds?: Set<string>;
      tasks: Array<{ id: string }>;
    }) => {
      const candidates = args.tasks
        .filter((task) => !args.settledTaskIds?.has(task.id))
        .map((task) => candidateFor(task.id));
      modelCandidateIds = candidates.map((candidate) => candidate.candidateId);
      return {
        stateVersion: "s1",
        blockNumber: "1",
        balances: [],
        candidates,
        ownerBlockers: [],
        fatalBlockers: [],
      };
    },
  );
}

/** Offer one candidate per unsettled task, the way the real observer does. */
function offerCandidatesFor(taskIds: string[]) {
  observeCandidates.mockImplementation(
    async (args: { settledTaskIds?: Set<string> }) => {
      const candidates = taskIds
        .filter((id) => !args.settledTaskIds?.has(id))
        .map(candidateFor);
      modelCandidateIds = candidates.map((candidate) => candidate.candidateId);
      return {
        stateVersion: "s1",
        blockNumber: "1",
        balances: [],
        candidates,
        ownerBlockers: [],
        fatalBlockers: [],
      };
    },
  );
}

beforeEach(() => {
  jest.clearAllMocks();
  narrateRun.mockResolvedValue({
    headline: "h",
    summary: "s",
    nextSteps: [],
    source: "deterministic",
  });
  modelPicksEveryCandidate();
  fetchAgentHistory.mockResolvedValue({
    swaps: [],
    vendorEvents: [],
    vendorTotals: [],
  });
  waitForReceipt.mockResolvedValue({ status: "success" });
  getTransactionReceipt.mockResolvedValue({ status: "success" });
  sendRawTransaction.mockResolvedValue(HASH);
  getTransaction.mockResolvedValue({ hash: HASH });
  sendTransaction.mockReset();
  mockKeccak256.mockReturnValue(HASH);
  offerCandidatesFor([]);
  executeCandidate.mockResolvedValue({
    status: "confirmed",
    txHash: HASH,
    approvals: [],
    blockNumber: "1",
  });
  mockSignDelegatedAttestation.mockResolvedValue({
    signature: "0xs1",
    domain: { name: "EAS", version: "1.0.1", chainId: 8453n },
    types: { Attest: [] },
    primaryType: "Attest",
    message: {},
  });
  mockVerifyTypedData.mockReturnValue("0xagent");
});

describe("runDailyQuest", () => {
  it("does not start the quest or publish during a dry run", async () => {
    route({ "/quests": () => listWith([swapTask("t1")]) });

    const report = await runDailyQuest(wallet, config, { dryRun: true });

    expect(report.blockingCode).toBe("DRY_RUN");
    expect(executeCandidate).not.toHaveBeenCalled();
    expect(
      call.mock.calls.some(([path]) => String(path).includes("/start")),
    ).toBe(false);
    expect(published()).toHaveLength(0);
  });

  it("accepts the real gateway's PostgREST-style '+00:00' offset for ends_at, not just a 'Z' suffix", async () => {
    // z.string().datetime() rejects a numeric-offset timestamp unless
    // `offset: true` is set — Supabase/PostgREST serializes timestamptz this
    // way by default, so every real quest-list response carried this shape
    // and would otherwise always fail parsing here.
    route({
      "/quests": () =>
        okResult({
          runs: [
            {
              id: "run-1",
              eligibility: { eligible: true },
              template: { title: "Daily" },
              ends_at: "2026-09-16T23:59:59.999+00:00",
              daily_quest_run_tasks: [swapTask("t1")],
            },
          ],
        }),
    });

    const report = await runDailyQuest(wallet, config, { dryRun: true });

    expect(report.blockingCode).not.toBe("INVALID_GATEWAY_RESPONSE");
  });

  it("credits a confirmed checkpoint transaction without re-executing it", async () => {
    offerCandidatesFor(["t1"]);
    route({
      "/quests/run-1/start": () => okResult({}),
      "/tasks/complete": () => okResult({ completionId: "c1" }),
      "/intent": () => errResult("EAS_DISABLED"),
      "/tasks/claim": () => okResult({ rewardAmount: 5 }),
      "/quests/run-1/complete": () => questFinalized(),
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1")]),
    });

    const onTaskSettled = jest.fn();
    const report = await runDailyQuest(wallet, config, {
      restoredTimeline: [
        {
          candidateId: `cand_${"a".repeat(32)}`,
          actionName: "p2e_uniswap_swap",
          purpose: "quest_task",
          taskId: "t1",
          status: "submitted",
          txHash: HASH,
        },
      ],
      onTaskSettled,
    });

    expect(getTransactionReceipt).toHaveBeenCalledWith({ hash: HASH });
    expect(executeCandidate).not.toHaveBeenCalled();
    expect(report.tasks[0]?.status).toBe("claimed");
    expect(onTaskSettled).toHaveBeenCalledWith(expect.objectContaining({ taskId: "t1", status: "claimed" }));
    expect(report.questCompleted).toBe(true);
    expect(report.succeeded).toBe(true);
  });

  describe("quest completion evidence", () => {
    const finishWith = (completion: () => unknown) => {
      route({
        "/quests/run-1/start": () => okResult({}),
        "/tasks/complete": () => okResult({ completionId: "c1" }),
        "/intent": () => errResult("EAS_DISABLED"),
        "/tasks/claim": () => okResult({ rewardAmount: 5 }),
        "/quests/run-1/complete": completion,
        "/reports": () => okResult({}),
        "/quests": () => listWith([swapTask("t1")]),
      });
      return runDailyQuest(wallet, config, {
        restoredTimeline: [
          {
            candidateId: `cand_${"a".repeat(32)}`,
            actionName: "p2e_uniswap_swap",
            purpose: "quest_task",
            taskId: "t1",
            status: "confirmed",
            txHash: HASH,
          },
        ],
      });
    };
    const completionCalls = () =>
      call.mock.calls.filter(([path]) =>
        String(path).endsWith("/quests/run-1/complete"),
      );

    it("records the key transaction from an explicit success", async () => {
      const report = await finishWith(() =>
        questFinalized(KEY_HASH, { completionBonusGranted: 25 }),
      );

      expect(report.questCompleted).toBe(true);
      expect(report.succeeded).toBe(true);
      expect(report.keyTxHash).toBe(KEY_HASH);
      expect(report.completion).toMatchObject({ bonusAmount: 25 });
      expect(completionCalls()).toHaveLength(1);
      expect(completionCalls()[0]?.[1]).toMatchObject({
        idempotencyKey: "finish:run-1",
      });
    });

    it("accepts a completion the service reports without a transaction hash", async () => {
      const report = await finishWith(() => questFinalized(null));

      expect(report.questCompleted).toBe(true);
      expect(report.succeeded).toBe(true);
      expect(report.keyTxHash).toBeNull();
      expect(report.blockingCode).toBeUndefined();
    });

    it.each([
      ["an empty body", () => okResult({})],
      ["a missing body", () => okResult(null)],
      [
        "a malformed hash",
        () => okResult({ success: true, transactionHash: "0xkey" }),
      ],
      ["an explicit failure", () => okResult({ success: false })],
    ])("does not treat %s as a completed quest", async (_label, completion) => {
      const report = await finishWith(completion);

      expect(report.questCompleted).toBe(false);
      expect(report.succeeded).toBe(false);
      expect(report.keyTxHash ?? null).toBeNull();
      expect(report.blockingCode).toBe("INVALID_GATEWAY_RESPONSE");
      // The task stays credited and claimed: only the quest-level claim is unproven.
      expect(report.tasks[0]?.status).toBe("claimed");
    });
  });

  it("re-submits the same hash after a lagging verifier read, without rebroadcasting or double-claiming", async () => {
    offerCandidatesFor(["t1"]);
    let verifierCanSeeReceipt = false;
    route({
      "/quests/run-1/start": () => okResult({}),
      "/tasks/complete": () =>
        verifierCanSeeReceipt
          ? okResult({ completionId: "c1" })
          : errResult("TX_FETCH_FAILED"),
      "/intent": () => errResult("EAS_DISABLED"),
      "/tasks/claim": () => okResult({ rewardAmount: 5 }),
      "/quests/run-1/complete": () => questFinalized(),
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1")]),
    });
    const confirmedSwap = {
      candidateId: `cand_${"a".repeat(32)}`,
      actionName: "p2e_uniswap_swap",
      purpose: "quest_task" as const,
      taskId: "t1",
      status: "confirmed" as const,
      txHash: HASH,
    };

    const first = await runDailyQuest(wallet, config, {
      restoredTimeline: [{ ...confirmedSwap }],
    });
    verifierCanSeeReceipt = true;
    const second = await runDailyQuest(wallet, config, {
      restoredTimeline: [{ ...confirmedSwap }],
    });

    expect(first.blockingCode).toBe("TX_FETCH_FAILED");
    expect(first.succeeded).toBe(false);
    expect(second.tasks[0]?.status).toBe("claimed");
    expect(second.questCompleted).toBe(true);
    expect(executeCandidate).not.toHaveBeenCalled();
    expect(sendRawTransaction).not.toHaveBeenCalled();
    expect(sendTransaction).not.toHaveBeenCalled();
    const completes = call.mock.calls.filter(([path]) =>
      String(path).endsWith("/tasks/complete"),
    );
    expect(completes).toHaveLength(2);
    for (const [, options] of completes) {
      expect(options).toMatchObject({
        idempotencyKey: `complete:${HASH}`,
        body: { transactionHash: HASH },
      });
    }
    expect(
      call.mock.calls.filter(([path]) => String(path).endsWith("/tasks/claim")),
    ).toHaveLength(1);
  });

  describe("an unfinished quest", () => {
    const vendorTask = (id: string) => ({
      id,
      title: `Buy ${id}`,
      task_type: "vendor_buy",
      task_config: { required_amount: "1000" },
    });
    const confirmedSwap = {
      candidateId: `cand_${"a".repeat(32)}`,
      actionName: "p2e_uniswap_swap",
      purpose: "quest_task" as const,
      taskId: "t1",
      status: "confirmed" as const,
      txHash: HASH,
    };
    const paths = () => call.mock.calls.map(([path]) => String(path));
    const routeQuest = (tasks: unknown[]) =>
      route({
        "/quests/run-1/start": () => okResult({}),
        "/quests/run-1/complete": () => questFinalized(),
        "/tasks/complete": () => okResult({ completionId: "c1" }),
        "/intent": () => errResult("EAS_DISABLED"),
        "/tasks/claim": () => okResult({ rewardAmount: 5 }),
        "/reports": () => okResult({}),
        "/quests": () => listWith(tasks),
      });

    /** Runnable tasks get a candidate; paused ones only a time blocker. */
    function offerWithPausedVendor(
      runnable: string[],
      paused: string[],
      wait: {
        code: string;
        message: string;
        facts?: Record<string, string>;
      } = { code: "VENDOR_PAUSED", message: "The vendor is paused." },
    ) {
      observeCandidates.mockImplementation(
        async (args: { settledTaskIds?: Set<string> }) => {
          const open = (id: string) => !args.settledTaskIds?.has(id);
          const candidates = runnable.filter(open).map(candidateFor);
          modelCandidateIds = candidates.map((c) => c.candidateId);
          return {
            stateVersion: "s1",
            blockNumber: "1",
            balances: [],
            candidates,
            ownerBlockers: [],
            fatalBlockers: [],
            timeBlockers: paused.filter(open).map((taskId) => ({
              taskId,
              ...wait,
            })),
          };
        },
      );
    }

    it("reports a fully completed quest as a success", async () => {
      offerCandidatesFor(["t1"]);
      routeQuest([swapTask("t1")]);

      const report = await runDailyQuest(wallet, config, {});

      expect(report.questCompleted).toBe(true);
      expect(report.succeeded).toBe(true);
      expect(report.blockingCode).toBeUndefined();
    });

    it("asks the owner when the vendor pauses after a claimed swap, keeping the swap", async () => {
      offerWithPausedVendor(["t1"], ["t2"]);
      routeQuest([swapTask("t1"), vendorTask("t2")]);

      const report = await runDailyQuest(wallet, config, {
        maxStateChanges: 2,
      });

      expect(report.blockingCode).toBe("VENDOR_PAUSED");
      expect(report.succeeded).toBe(false);
      expect(report.questCompleted).toBe(false);
      expect(report.tasks.find((t) => t.taskId === "t1")?.status).toBe(
        "claimed",
      );
      expect(report.ownerQuestions).toEqual([
        {
          question:
            "The vendor is paused right now, so I couldn't finish “Buy t2”. Your completed tasks and their rewards are kept.",
          blockedTaskId: "t2",
        },
      ]);
      expect(paths()).not.toContain("/api/agent/v1/quests/run-1/complete");
    });

    it("asks the owner on the next cycle when only paused tasks remain", async () => {
      offerWithPausedVendor(["t1"], ["t2"]);
      routeQuest([swapTask("t1"), vendorTask("t2")]);

      const report = await runDailyQuest(wallet, config, {
        restoredTimeline: [{ ...confirmedSwap }],
      });

      expect(executeCandidate).not.toHaveBeenCalled();
      expect(report.blockingCode).toBe("VENDOR_PAUSED");
      expect(report.ownerQuestions?.[0]?.question).toContain(
        "Your completed tasks and their rewards are kept.",
      );
      expect(paths()).not.toContain("/api/agent/v1/quests/run-1/complete");
    });

    it("does not start a quest whose every task is waiting on a paused vendor", async () => {
      offerWithPausedVendor([], ["t2", "t3"]);
      routeQuest([vendorTask("t2"), vendorTask("t3")]);

      const report = await runDailyQuest(wallet, config, {});

      expect(paths().some((path) => path.endsWith("/start"))).toBe(false);
      expect(executeCandidate).not.toHaveBeenCalled();
      expect(report.succeeded).toBe(false);
      expect(report.blockingCode).toBe("VENDOR_PAUSED");
      expect(report.ownerQuestions).toEqual([
        {
          question:
            "The vendor is paused right now, so I couldn't finish “Buy t2”, “Buy t3”.",
          blockedTaskId: "t2",
        },
      ]);
    });

    it("still starts and swaps when only some tasks wait on a paused vendor", async () => {
      offerWithPausedVendor(["t1"], ["t2"]);
      routeQuest([swapTask("t1"), vendorTask("t2")]);

      const report = await runDailyQuest(wallet, config, {});

      expect(paths()).toContain("/api/agent/v1/quests/run-1/start");
      expect(executeCandidate).toHaveBeenCalledTimes(1);
      expect(report.blockingCode).toBe("CYCLE_BOUND_REACHED");
    });

    describe("when the vendor's daily sale limit is what a task waits on", () => {
      const saleLimit = {
        code: "VENDOR_SALE_LIMIT_REACHED",
        message:
          "The agent can't sell enough DG to cover what this quest needs until the vendor's daily sale limit resets at 2026-11-13 14:05 UTC.",
        facts: {
          asset: "UP" as const,
          required: "26000",
          held: "17461.96",
          shortfall: "8538.04",
          spareEthAndUsdcBuy: "7048",
          saleLimitResetsAt: "2026-11-13T14:05:00.000Z",
          saleLimitResetsAtLocal: "21 Nov, 14:34 WAT",
        },
      };

      it("does not start a quest whose every task waits for the reset", async () => {
        offerWithPausedVendor([], ["t2", "t3"], saleLimit);
        routeQuest([vendorTask("t2"), vendorTask("t3")]);

        const report = await runDailyQuest(wallet, config, {});

        expect(paths().some((path) => path.endsWith("/start"))).toBe(false);
        expect(executeCandidate).not.toHaveBeenCalled();
        expect(report.succeeded).toBe(false);
        expect(report.blockingCode).toBe("VENDOR_SALE_LIMIT_REACHED");
        expect(report.ownerQuestions).toEqual([
          {
            question: `${saleLimit.message} I couldn't finish “Buy t2”, “Buy t3” yet.`,
            blockedTaskId: "t2",
            facts: saleLimit.facts,
          },
        ]);
      });

      it("starts and runs the tasks that can go ahead, keeping their work", async () => {
        offerWithPausedVendor(["t1"], ["t2"], saleLimit);
        routeQuest([swapTask("t1"), vendorTask("t2")]);

        const report = await runDailyQuest(wallet, config, {
          maxStateChanges: 2,
        });

        expect(paths()).toContain("/api/agent/v1/quests/run-1/start");
        expect(report.tasks.find((t) => t.taskId === "t1")?.status).toBe(
          "claimed",
        );
        expect(report.blockingCode).toBe("VENDOR_SALE_LIMIT_REACHED");
        expect(report.ownerQuestions).toEqual([
          {
            question: `${saleLimit.message} I couldn't finish “Buy t2” yet. Your completed tasks and their rewards are kept.`,
            blockedTaskId: "t2",
            facts: saleLimit.facts,
          },
        ]);
        expect(paths()).not.toContain("/api/agent/v1/quests/run-1/complete");
      });
    });

    it("runs only the vendor task on a retry once the vendor reopens", async () => {
      offerCandidatesFor(["t1", "t2"]);
      routeQuest([swapTask("t1"), vendorTask("t2")]);

      const report = await runDailyQuest(wallet, config, {
        ownerResolution: "retry",
        restoredTimeline: [{ ...confirmedSwap }],
        restoredTaskOutcomes: [
          {
            taskId: "t1",
            title: "Swap t1",
            taskType: "uniswap_swap",
            status: "claimed",
            rewardAmount: 5,
          },
        ],
      });

      expect(executeCandidate).toHaveBeenCalledTimes(1);
      expect(
        (executeCandidate.mock.calls[0]![0] as { candidate: ActionCandidate })
          .candidate.purpose,
      ).toMatchObject({ taskId: "t2" });
      expect(sendRawTransaction).not.toHaveBeenCalled();
      expect(sendTransaction).not.toHaveBeenCalled();
      expect(
        paths().filter((path) => path === "/api/agent/v1/tasks/complete"),
      ).toHaveLength(1);
      expect(
        paths().filter((path) => path === "/api/agent/v1/tasks/claim"),
      ).toHaveLength(1);
      expect(report.tasks.find((t) => t.taskId === "t1")?.status).toBe(
        "claimed",
      );
      expect(report.questCompleted).toBe(true);
      expect(report.succeeded).toBe(true);
    });

    it("never reports success when tasks were left without any recorded cause", async () => {
      offerWithPausedVendor(["t1"], []);
      routeQuest([swapTask("t1"), swapTask("t2")]);

      const report = await runDailyQuest(wallet, config, {
        maxStateChanges: 2,
      });

      expect(report.questCompleted).toBe(false);
      expect(report.succeeded).toBe(false);
      expect(report.blockingCode).toBe("RUN_INCOMPLETE");
      expect(report.ownerQuestions?.[0]).toEqual({
        question:
          "I stopped before finishing “Swap t2”. Your completed tasks and their rewards are kept.",
        blockedTaskId: "t2",
      });
    });

    it("names a retired planning model as the cause and never retries it", async () => {
      process.env.OPENROUTER_API_KEY = "test-key";
      chatCompletion.mockResolvedValue({
        success: false,
        error: "OpenRouter API error: 404",
        code: "AI_MODEL_NOT_FOUND",
      });
      offerCandidatesFor(["t1"]);
      routeQuest([swapTask("t1")]);

      const report = await runDailyQuest(wallet, config, {});

      expect(chatCompletion).toHaveBeenCalledTimes(1);
      expect(executeCandidate).not.toHaveBeenCalled();
      expect(report.blockingCode).toBe("PLANNER_MODEL_NOT_FOUND");
      expect(report.blockingReason).toContain(
        "planning model is no longer available",
      );
      expect(classifyFailure(report.blockingCode)).toBe("fatal");
    });

    it("asks the owner when the planner runs out of steps", async () => {
      process.env.OPENROUTER_API_KEY = "test-key";
      chatCompletion.mockResolvedValue({
        success: true,
        finishReason: "tool_calls",
        toolCalls: [
          { id: "c", function: { name: "observe_run", arguments: "{}" } },
        ],
        assistantMessage: { role: "assistant", content: null, tool_calls: [] },
      });
      offerCandidatesFor(["t1"]);
      routeQuest([swapTask("t1")]);

      const report = await runDailyQuest(wallet, config, {});

      expect(chatCompletion).toHaveBeenCalledTimes(32);
      expect(executeCandidate).not.toHaveBeenCalled();
      expect(report.blockingCode).toBe("PLANNER_STEP_LIMIT");
      expect(report.succeeded).toBe(false);
      expect(report.ownerQuestions?.[0]?.question).toBe(
        "I ran out of planning steps before finishing “Swap t1”.",
      );
    });

    it("sends nothing when a retry arrives after the run has closed", async () => {
      route({
        "/quests": () => okResult({ runs: [] }),
        "/reports": () => okResult({}),
      });

      const report = await runDailyQuest(wallet, config, {
        runId: "run-1",
        ownerResolution: "retry",
      });

      expect(report.blockingCode).toBe("RUN_NOT_FOUND");
      expect(report.blockingReason).toBe(
        "This Daily Quest run is no longer open for you today, so I didn't start it or send anything.",
      );
      expect(paths().some((path) => path.endsWith("/start"))).toBe(false);
      expect(executeCandidate).not.toHaveBeenCalled();
      expect(sendRawTransaction).not.toHaveBeenCalled();
      expect(sendTransaction).not.toHaveBeenCalled();
    });
  });

  describe("a run that has closed", () => {
    const ENDED = new Date(Date.now() - 60_000).toISOString();
    const vendorTask = (id: string) => ({
      id,
      title: `Buy ${id}`,
      task_type: "vendor_buy",
      task_config: { required_amount: "1000" },
    });
    const confirmedSwap = {
      candidateId: `cand_${"a".repeat(32)}`,
      actionName: "p2e_uniswap_swap",
      purpose: "quest_task" as const,
      taskId: "t1",
      status: "confirmed" as const,
      txHash: HASH,
      gasCostRaw: "2100000000000",
    };
    const restoredSpend = {
      startingSpendable: [],
      gasSpent: {
        asset: "ETH" as const,
        tokenAddress: null,
        decimals: 18,
        raw: "2100000000000",
        formatted: "0.0000021",
      },
      principalSpent: [],
      apiSpent: {
        asset: "USDC" as const,
        tokenAddress: null,
        decimals: 6,
        raw: "4000",
        formatted: "0.004",
      },
      fundingSwaps: 0,
      paidCalls: 4,
      discountedCalls: 0,
      guards: {
        maxFundingSwaps: null,
        fundingSwapsRemaining: null,
        maxSteps: 32,
        stepsRemaining: 31,
      },
    };
    const paths = () => call.mock.calls.map(([path]) => String(path));
    // The targeted list read replays its first response, so a closed run still appears in it.
    const routeClosed = () =>
      route({
        "/quests/run-1/start": () => okResult({}),
        "/quests/run-1/complete": () => questFinalized(),
        "/tasks/complete": () => okResult({ completionId: "c2" }),
        "/tasks/claim": () => okResult({ rewardAmount: 5 }),
        "/reports": () => okResult({}),
        "/quests": () =>
          okResult({
            runs: [
              {
                id: "run-1",
                ends_at: ENDED,
                eligibility: { eligible: true },
                template: { title: "Daily" },
                daily_quest_run_tasks: [swapTask("t1"), vendorTask("t2")],
              },
            ],
          }),
      });
    const expectNothingNew = () => {
      expect(paths().some((path) => path.endsWith("/start"))).toBe(false);
      expect(paths().some((path) => path.includes("/tasks/"))).toBe(false);
      expect(paths().some((path) => path.endsWith("/complete"))).toBe(false);
      expect(executeCandidate).not.toHaveBeenCalled();
      expect(sendRawTransaction).not.toHaveBeenCalled();
      expect(sendTransaction).not.toHaveBeenCalled();
    };

    it("says nothing was started when the run closed before any work", async () => {
      routeClosed();

      const report = await runDailyQuest(wallet, config, {
        runId: "run-1",
        ownerResolution: "retry",
      });

      expectNothingNew();
      expect(report.blockingCode).toBe("RUN_CLOSED");
      expect(report.blockingReason).toBe(
        "This Daily Quest run has closed, so I didn't start it or send anything.",
      );
      expect(report.succeeded).toBe(false);
      expect(report.questCompleted).toBe(false);
    });

    it("keeps a confirmed swap and its claimed reward when a retry arrives after the run closed", async () => {
      // The observer would offer the unfinished vendor task if the run went ahead.
      offerCandidatesFor(["t2"]);
      routeClosed();

      const report = await runDailyQuest(wallet, config, {
        runId: "run-1",
        ownerResolution: "retry",
        restoredTimeline: [{ ...confirmedSwap }],
        restoredSpend,
        restoredTaskOutcomes: [
          {
            taskId: "t1",
            title: "Swap t1",
            taskType: "uniswap_swap",
            status: "claimed",
            txHash: HASH,
            rewardAmount: 5,
          },
        ],
      });

      expectNothingNew();
      expect(report.blockingCode).toBe("RUN_CLOSED");
      expect(report.questCompleted).toBe(false);
      expect(report.succeeded).toBe(false);
      // History is reported as history: the swap, its reward and what it cost.
      expect(report.tasks).toEqual([
        expect.objectContaining({ taskId: "t1", status: "claimed" }),
        expect.objectContaining({
          taskId: "t2",
          status: "skipped",
          code: "RUN_CLOSED",
        }),
      ]);
      expect(report.actionTimeline).toEqual([
        expect.objectContaining({ txHash: HASH, status: "confirmed" }),
      ]);
      expect(report.spend?.gasSpent.raw).toBe("2100000000000");
      expect(report.spend?.apiSpent.raw).toBe("4000");
      expect(report.blockingReason).toBe(
        "This Daily Quest run has closed, so I didn't send anything new in this attempt. The work recorded earlier in this run is unchanged.",
      );
      expect(report.blockingReason).not.toMatch(/didn't start it/);
      // The narrator gets the same facts, so it can tell earlier work from this attempt.
      expect(narrateRun).toHaveBeenCalledWith(
        config,
        expect.objectContaining({
          blockingCode: "RUN_CLOSED",
          tasks: report.tasks,
          actionTimeline: report.actionTimeline,
        }),
      );
    });

    it("does not present an unresolved reward claim as paid", async () => {
      // The observer would offer the unfinished vendor task if the run went ahead.
      offerCandidatesFor(["t2"]);
      routeClosed();

      const report = await runDailyQuest(wallet, config, {
        runId: "run-1",
        ownerResolution: "retry",
        restoredTimeline: [{ ...confirmedSwap }],
        restoredSpend,
        restoredTaskOutcomes: [
          {
            taskId: "t1",
            title: "Swap t1",
            taskType: "uniswap_swap",
            status: "reward_pending",
            txHash: HASH,
          },
        ],
      });

      expectNothingNew();
      expect(report.tasks[0]).toMatchObject({
        taskId: "t1",
        status: "reward_pending",
      });
      expect(report.tasks[0]?.rewardAmount).toBeUndefined();
      expect(report.blockingReason).toBe(
        "This Daily Quest run has closed, so I didn't send anything new in this attempt. The work recorded earlier in this run is unchanged. The reward for Swap t1 was never confirmed as paid.",
      );
    });

    const BUY_HASH = `0x${"33".repeat(32)}`;
    const APPROVAL_HASH = `0x${"44".repeat(32)}`;
    const vendorAttempt = (
      status: string,
      extra: Record<string, unknown> = {},
    ) => [
      {
        actionName: "approval:vendor",
        purpose: "quest_task" as const,
        taskId: "t2",
        status: "confirmed" as const,
        txHash: APPROVAL_HASH,
      },
      {
        candidateId: `cand_${"b".repeat(32)}`,
        actionName: "p2e_vendor_buy",
        purpose: "quest_task" as const,
        taskId: "t2",
        status: status as "confirmed",
        txHash: BUY_HASH,
        ...extra,
      },
    ];
    const closedWith = (timeline: unknown[]) =>
      runDailyQuest(wallet, config, {
        runId: "run-1",
        ownerResolution: "retry",
        restoredTimeline: [{ ...confirmedSwap }, ...(timeline as never[])],
        restoredSpend,
        restoredTaskOutcomes: [
          {
            taskId: "t1",
            title: "Swap t1",
            taskType: "uniswap_swap",
            status: "claimed",
            txHash: HASH,
            rewardAmount: 5,
          },
        ],
      });

    it("keeps a confirmed task transaction as evidence without calling it credited", async () => {
      routeClosed();

      const report = await closedWith(vendorAttempt("confirmed"));

      expectNothingNew();
      const buy = report.tasks.find((task) => task.taskId === "t2")!;
      expect(buy).toMatchObject({
        status: "failed",
        code: "RUN_CLOSED",
        txHash: BUY_HASH,
      });
      expect(buy.detail).toContain("confirmed on-chain");
      expect(buy.detail).toContain("not credited");
      expect(buy.rewardAmount).toBeUndefined();
      expect(report.tasks.find((task) => task.taskId === "t1")).toMatchObject({
        status: "claimed",
        txHash: HASH,
      });
    });

    it("reads a sent transaction's outcome before describing it", async () => {
      getTransactionReceipt.mockImplementation(async ({ hash }) =>
        hash === BUY_HASH
          ? { status: "reverted", gasUsed: 1n, effectiveGasPrice: 1n }
          : { status: "success" },
      );
      routeClosed();

      const report = await closedWith(vendorAttempt("submitted"));

      const buy = report.tasks.find((task) => task.taskId === "t2")!;
      expect(buy).toMatchObject({ status: "failed", txHash: BUY_HASH });
      expect(buy.detail).toContain("reverted");
    });

    it("says a sent transaction was not confirmed when its receipt cannot be read", async () => {
      getTransactionReceipt.mockRejectedValue(new Error("receipt not found"));
      routeClosed();

      const report = await closedWith(vendorAttempt("submitted"));

      const buy = report.tasks.find((task) => task.taskId === "t2")!;
      expect(buy).toMatchObject({ status: "failed", txHash: BUY_HASH });
      expect(buy.detail).toContain("not confirmed");
    });

    it("reports a confirmed task transaction over a placeholder that said the task was never reached", async () => {
      routeClosed();

      const report = await runDailyQuest(wallet, config, {
        runId: "run-1",
        ownerResolution: "retry",
        restoredTimeline: [
          { ...confirmedSwap },
          ...(vendorAttempt("confirmed") as never[]),
        ],
        restoredSpend,
        restoredTaskOutcomes: [
          {
            taskId: "t1",
            title: "Swap t1",
            taskType: "uniswap_swap",
            status: "claimed",
            txHash: HASH,
            rewardAmount: 5,
          },
          {
            taskId: "t2",
            title: "Buy t2",
            taskType: "vendor_buy",
            status: "skipped",
            code: "NOT_ATTEMPTED",
            detail: "The agent did not reach this task before it stopped.",
          },
        ],
      });

      expectNothingNew();
      const buy = report.tasks.find((task) => task.taskId === "t2")!;
      expect(buy).toMatchObject({
        status: "failed",
        code: "RUN_CLOSED",
        txHash: BUY_HASH,
      });
      expect(buy.detail).toContain("not credited");
      expect(buy.rewardAmount).toBeUndefined();
      expect(report.tasks.find((task) => task.taskId === "t1")).toMatchObject({
        status: "claimed",
        rewardAmount: 5,
      });
    });

    it("does not say a transaction was sent when it was only prepared", async () => {
      routeClosed();
      const [approval, buy] = vendorAttempt("broadcasting");
      const { txHash: _unsent, ...prepared } = buy!;

      const report = await closedWith([approval, prepared]);

      const outcome = report.tasks.find((task) => task.taskId === "t2")!;
      expect(outcome).toMatchObject({ status: "failed", code: "RUN_CLOSED" });
      expect(outcome.txHash).toBeUndefined();
      expect(outcome.detail).toContain("not known to have been sent");
      expect(outcome.detail).not.toContain("was sent but");
    });

    it("does not attribute an approval or a prerequisite to the task", async () => {
      routeClosed();

      const report = await closedWith([
        vendorAttempt("confirmed")[0],
        {
          actionName: "p2e_uniswap_swap",
          purpose: "prerequisite",
          taskId: "t2",
          status: "confirmed",
          txHash: `0x${"55".repeat(32)}`,
        },
      ]);

      expect(report.tasks.find((task) => task.taskId === "t2")).toMatchObject({
        status: "skipped",
        code: "RUN_CLOSED",
      });
      expect(
        report.tasks.find((task) => task.taskId === "t2")?.txHash,
      ).toBeUndefined();
    });

    it("keeps earlier work when the run is no longer listed at all", async () => {
      route({
        "/quests": () => okResult({ runs: [] }),
        "/reports": () => okResult({}),
      });

      const report = await runDailyQuest(wallet, config, {
        runId: "run-1",
        ownerResolution: "retry",
        restoredTimeline: [{ ...confirmedSwap }],
        restoredSpend,
        restoredTaskOutcomes: [
          {
            taskId: "t1",
            title: "Swap t1",
            taskType: "uniswap_swap",
            status: "claimed",
            txHash: HASH,
            rewardAmount: 5,
          },
        ],
      });

      expectNothingNew();
      expect(report.blockingCode).toBe("RUN_NOT_FOUND");
      expect(report.tasks).toEqual([
        expect.objectContaining({ taskId: "t1", status: "claimed" }),
      ]);
      expect(report.spend?.gasSpent.raw).toBe("2100000000000");
      expect(report.blockingReason).toBe(
        "This Daily Quest run is no longer open for you today, so I didn't send anything new in this attempt. The work recorded earlier in this run is unchanged.",
      );
    });
  });

  it("waits for a pending checkpoint transaction instead of replacing it", async () => {
    getTransactionReceipt.mockRejectedValue(new Error("receipt not found"));
    route({
      "/quests/run-1/start": () => okResult({}),
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1")]),
    });

    const report = await runDailyQuest(wallet, config, {
      restoredTimeline: [
        {
          actionName: "p2e_uniswap_swap",
          purpose: "quest_task",
          taskId: "t1",
          status: "submitted",
          txHash: HASH,
        },
      ],
    });

    expect(report.blockingCode).toBe("TX_CONFIRMATION_PENDING");
    expect(executeCandidate).not.toHaveBeenCalled();
  });

  it("requires owner reconciliation when a broadcast may lack a recorded hash", async () => {
    route({
      "/quests/run-1/start": () => okResult({}),
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1")]),
    });

    const report = await runDailyQuest(wallet, config, {
      restoredTimeline: [
        {
          actionName: "p2e_uniswap_swap",
          purpose: "quest_task",
          taskId: "t1",
          status: "broadcasting",
        },
      ],
    });

    expect(report.blockingCode).toBe(
      "OWNER_TRANSACTION_RECONCILIATION_REQUIRED",
    );
    expect(report.ownerQuestions?.[0]?.blockedTaskId).toBe("t1");
    expect(getTransactionReceipt).not.toHaveBeenCalled();
    expect(executeCandidate).not.toHaveBeenCalled();
  });

  it("proceeds once the owner answers retry to a hashless broadcast", async () => {
    route({
      "/quests/run-1/start": () => okResult({}),
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1")]),
    });

    const report = await runDailyQuest(wallet, config, {
      ownerResolution: "retry",
      restoredTimeline: [
        {
          actionName: "p2e_uniswap_swap",
          purpose: "quest_task",
          taskId: "t1",
          status: "broadcasting",
        },
      ],
    });

    expect(report.blockingCode).not.toBe(
      "OWNER_TRANSACTION_RECONCILIATION_REQUIRED",
    );
    expect(report.actionTimeline ?? []).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ status: "broadcasting" }),
      ]),
    );
  });

  it("recovers a submitted durable effect before escalating a hashless broadcast and reconciles its receipt", async () => {
    const candidateId = `cand_${"a".repeat(32)}`;
    const reconciled = jest.fn();
    getTransactionReceipt.mockResolvedValue({
      status: "success",
      gasUsed: 21_000n,
      effectiveGasPrice: 7n,
    });
    route({
      "/quests/run-1/start": () => okResult({}),
      "/tasks/complete": () => okResult({ completionId: undefined }),
      "/quests/run-1/complete": () => questFinalized(),
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1")]),
    });

    const report = await runDailyQuest(wallet, config, {
      restoredTimeline: [
        {
          candidateId,
          actionName: "p2e_uniswap_swap",
          purpose: "quest_task",
          taskId: "t1",
          status: "broadcasting",
        },
      ],
      transactionRecovery: async () => ({
        state: "submitted" as const,
        transactionHash: HASH as `0x${string}`,
        submitted: jest.fn(),
        reconciled,
      }),
    });

    expect(report.blockingCode).not.toBe(
      "OWNER_TRANSACTION_RECONCILIATION_REQUIRED",
    );
    expect(executeCandidate).not.toHaveBeenCalled();
    expect(reconciled).toHaveBeenCalledWith({
      transactionHash: HASH,
      status: "success",
      gasCostRaw: "147000",
    });
    expect(report.actionTimeline?.[0]).toMatchObject({
      status: "confirmed",
      txHash: HASH,
      gasCostRaw: "147000",
    });
  });

  it("broadcasts an exact prepared transaction without creating a replacement", async () => {
    const submitted = jest.fn();
    const reconciled = jest.fn();
    getTransactionReceipt.mockResolvedValue({
      status: "success",
      gasUsed: 21_000n,
      effectiveGasPrice: 7n,
    });
    route({
      "/quests/run-1/start": () => okResult({}),
      "/tasks/complete": () => okResult({ completionId: undefined }),
      "/quests/run-1/complete": () => questFinalized(),
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1")]),
    });

    const report = await runDailyQuest(wallet, config, {
      restoredTimeline: [
        {
          candidateId: `cand_${"a".repeat(32)}`,
          actionName: "p2e_uniswap_swap",
          purpose: "quest_task",
          taskId: "t1",
          status: "broadcasting",
          effectId: "effect-1",
        },
      ],
      transactionRecovery: async () => ({
        state: "prepared" as const,
        transactionHash: HASH as `0x${string}`,
        signedTransaction: `0x${"12".repeat(80)}` as `0x${string}`,
        submitted,
        reconciled,
      }),
    });

    expect(sendRawTransaction).toHaveBeenCalledWith({
      serializedTransaction: `0x${"12".repeat(80)}`,
    });
    expect(submitted).toHaveBeenCalledTimes(1);
    expect(executeCandidate).not.toHaveBeenCalled();
    expect(report.actionTimeline?.[0]).toMatchObject({
      status: "confirmed",
      txHash: HASH,
      gasCostRaw: "147000",
    });
  });

  it("never broadcasts a prepared transaction whose stored bytes hash differently", async () => {
    route({
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1")]),
    });
    mockKeccak256.mockReturnValue(`0x${"22".repeat(32)}`);

    await expect(
      runDailyQuest(wallet, config, {
        restoredTimeline: [
          {
            candidateId: `cand_${"a".repeat(32)}`,
            actionName: "p2e_uniswap_swap",
            purpose: "quest_task",
            taskId: "t1",
            status: "broadcasting",
            effectId: "effect-1",
          },
        ],
        transactionRecovery: async () => ({
          state: "prepared" as const,
          transactionHash: HASH as `0x${string}`,
          signedTransaction: `0x${"12".repeat(80)}` as `0x${string}`,
          submitted: jest.fn(),
          reconciled: jest.fn(),
        }),
      }),
    ).rejects.toThrow("RECOVERED_SIGNED_TRANSACTION_HASH_MISMATCH");

    expect(sendRawTransaction).not.toHaveBeenCalled();
  });

  it("does not broadcast when exact recovery evidence conflicts with the timeline hash", async () => {
    route({
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1")]),
    });

    await expect(
      runDailyQuest(wallet, config, {
        restoredTimeline: [
          {
            candidateId: `cand_${"a".repeat(32)}`,
            actionName: "p2e_uniswap_swap",
            purpose: "quest_task",
            taskId: "t1",
            status: "broadcasting",
            effectId: "effect-1",
            txHash: HASH,
          },
        ],
        transactionRecovery: async () => {
          throw new Error("RECOVERED_TIMELINE_EFFECT_HASH_MISMATCH");
        },
      }),
    ).rejects.toThrow("RECOVERED_TIMELINE_EFFECT_HASH_MISMATCH");

    expect(sendRawTransaction).not.toHaveBeenCalled();
    expect(executeCandidate).not.toHaveBeenCalled();
  });

  it("automatically releases a known-unbroadcast reserved effect", async () => {
    const release = jest.fn();
    route({
      "/quests/run-1/start": () => okResult({}),
      "/quests/run-1/complete": () => questFinalized(),
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1")]),
    });

    const report = await runDailyQuest(wallet, config, {
      restoredTimeline: [
        {
          candidateId: `cand_${"a".repeat(32)}`,
          actionName: "p2e_uniswap_swap",
          purpose: "quest_task",
          taskId: "t1",
          status: "broadcasting",
          effectId: "effect-1",
        },
      ],
      transactionRecovery: async () => ({
        state: "reserved" as const,
        release,
      }),
    });

    expect(release).toHaveBeenCalledTimes(1);
    expect(report.actionTimeline).toBeUndefined();
    expect(report.blockingCode).not.toBe(
      "OWNER_TRANSACTION_RECONCILIATION_REQUIRED",
    );
  });

  it("fails closed when recovery cannot prove a reservation was pre-sign", async () => {
    route({
      "/quests/run-1/start": () => okResult({}),
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1")]),
    });

    const report = await runDailyQuest(wallet, config, {
      restoredTimeline: [
        {
          candidateId: `cand_${"a".repeat(32)}`,
          actionName: "p2e_uniswap_swap",
          purpose: "quest_task",
          taskId: "t1",
          status: "broadcasting",
          effectId: "effect-1",
        },
      ],
      transactionRecovery: async () => null,
    });

    expect(report.blockingCode).toBe(
      "OWNER_TRANSACTION_RECONCILIATION_REQUIRED",
    );
    expect(sendRawTransaction).not.toHaveBeenCalled();
    expect(executeCandidate).not.toHaveBeenCalled();
  });

  it("requires a fresh delegated decision after releasing a reserved effect", async () => {
    const release = jest.fn();
    const transactionLifecycle = jest.fn();
    const candidate = candidateFor("t1");
    offerCandidatesFor(["t1"]);
    route({
      "/quests/run-1/start": () => okResult({}),
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1")]),
    });

    const report = await runDailyQuest(wallet, config, {
      decisionAuthority: "delegated_client",
      delegatedSelection: {
        candidateId: candidate.candidateId,
        candidateStateVersion: candidate.stateVersion,
        fingerprint: `0x${"ab".repeat(32)}`,
      },
      restoredTimeline: [
        {
          candidateId: candidate.candidateId,
          actionName: candidate.actionName,
          purpose: "quest_task",
          taskId: "t1",
          status: "broadcasting",
          effectId: "effect-1",
        },
      ],
      transactionRecovery: async () => ({
        state: "reserved" as const,
        release,
      }),
      transactionLifecycle,
    });

    expect(release).toHaveBeenCalledTimes(1);
    expect(report.blockingCode).toBe("EXTERNAL_DECISION_REQUIRED");
    expect(report.decisionFrameDraft?.candidates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ candidateId: candidate.candidateId }),
      ]),
    );
    expect(transactionLifecycle).not.toHaveBeenCalled();
    expect(executeCandidate).not.toHaveBeenCalled();
    expect(sendRawTransaction).not.toHaveBeenCalled();
  });

  it("clears a previously released effect after a restart without broadcasting", async () => {
    route({
      "/quests/run-1/start": () => okResult({}),
      "/quests/run-1/complete": () => questFinalized(),
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1")]),
    });

    const report = await runDailyQuest(wallet, config, {
      restoredTimeline: [
        {
          candidateId: `cand_${"a".repeat(32)}`,
          actionName: "p2e_uniswap_swap",
          purpose: "quest_task",
          taskId: "t1",
          status: "broadcasting",
          effectId: "effect-1",
        },
      ],
      transactionRecovery: async () => ({ state: "released" as const }),
    });

    expect(sendRawTransaction).not.toHaveBeenCalled();
    expect(report.actionTimeline).toBeUndefined();
    expect(report.blockingCode).not.toBe(
      "OWNER_TRANSACTION_RECONCILIATION_REQUIRED",
    );
  });

  it("reconciles a reverted receipt and does not replace the reverted transaction", async () => {
    const reconciled = jest.fn();
    getTransactionReceipt.mockResolvedValue({
      status: "reverted",
      gasUsed: 25_000n,
      effectiveGasPrice: 9n,
      l1Fee: 5n,
    });
    route({
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1")]),
    });

    const report = await runDailyQuest(wallet, config, {
      restoredTimeline: [
        {
          candidateId: `cand_${"a".repeat(32)}`,
          actionName: "p2e_uniswap_swap",
          purpose: "quest_task",
          taskId: "t1",
          status: "submitted",
          txHash: HASH,
        },
      ],
      transactionRecovery: async () => ({
        state: "submitted" as const,
        transactionHash: HASH as `0x${string}`,
        submitted: jest.fn(),
        reconciled,
      }),
    });

    expect(reconciled).toHaveBeenCalledWith({
      transactionHash: HASH,
      status: "reverted",
      gasCostRaw: "225005",
    });
    expect(report.blockingCode).toBe("TRANSACTION_REVERTED");
    expect(report.tasks).toEqual([
      expect.objectContaining({
        taskId: "t1",
        status: "failed",
        code: "TRANSACTION_REVERTED",
        txHash: HASH,
      }),
    ]);
    expect(executeCandidate).not.toHaveBeenCalled();
    expect(
      call.mock.calls.some(([path]) =>
        String(path).includes("/tasks/complete"),
      ),
    ).toBe(false);
  });

  it("reports and stops when the quest list cannot be read", async () => {
    route({ "/quests": () => errResult("GATEWAY_UNREACHABLE", 0) });

    const report = await runDailyQuest(wallet, config, {});

    expect(report.succeeded).toBe(false);
    expect(report.blockingCode).toBe("GATEWAY_UNREACHABLE");
    expect(executeCandidate).not.toHaveBeenCalled();
  });

  describe("an entry requirement that could not be read", () => {
    const UNREAD =
      'The "DG Nation" key couldn\'t be verified right now, so nothing was started or charged.';
    const listUncertain = () =>
      okResult({
        runs: [
          {
            id: "run-1",
            eligibility: { eligible: false, indeterminate: true },
            template: { title: "Daily" },
            daily_quest_run_tasks: [swapTask("t1")],
          },
        ],
      });
    const startKeys = () =>
      call.mock.calls
        .filter(([path]) => String(path).endsWith("/quests/run-1/start"))
        .map(
          ([, options]) =>
            (options as { idempotencyKey?: string }).idempotencyKey,
        );

    it("says which requirement was unread, then starts once it can be read", async () => {
      offerCandidatesFor(["t1"]);
      let startReadable = false;
      route({
        "/quests/run-1/start": () =>
          startReadable
            ? okResult({})
            : {
                status: 503,
                ok: false,
                code: "ELIGIBILITY_UNAVAILABLE",
                message: UNREAD,
                retryable: true,
                paid: false,
                discounted: false,
              },
        "/tasks/complete": () => okResult({ completionId: "c1" }),
        "/intent": () => errResult("EAS_DISABLED"),
        "/tasks/claim": () => okResult({ rewardAmount: 5 }),
        "/quests/run-1/complete": () => questFinalized(),
        "/reports": () => okResult({}),
        "/quests": listUncertain,
      });

      const blocked = await runDailyQuest(wallet, config, { runId: "run-1" });

      expect(blocked.succeeded).toBe(false);
      expect(blocked.blockingCode).toBe("ELIGIBILITY_UNAVAILABLE");
      expect(blocked.blockingReason).toBe(UNREAD);
      expect(executeCandidate).not.toHaveBeenCalled();

      startReadable = true;
      const resumed = await runDailyQuest(wallet, config, { runId: "run-1" });

      expect(resumed.questCompleted).toBe(true);
      expect(executeCandidate).toHaveBeenCalledTimes(1);
      expect(startKeys()).toEqual([
        `start:run-1:${wallet.address}`,
        `start:run-1:${wallet.address}`,
      ]);
    });
  });

  it("does not act when the owner is already on a different quest path", async () => {
    offerCandidatesFor(["t1"]);
    route({
      "/quests/run-1/start": () =>
        errResult("DAILY_QUEST_PATH_ALREADY_SELECTED", 409),
      "/quests": () => listWith([swapTask("t1")]),
      "/reports": () => okResult({}),
    });

    const report = await runDailyQuest(wallet, config, {});

    // Spending gas on a run the owner is not on is the failure this guards.
    expect(executeCandidate).not.toHaveBeenCalled();
    expect(report.succeeded).toBe(false);
    expect(report.blockingCode).toBe("DAILY_QUEST_PATH_ALREADY_SELECTED");
  });

  it("executes at most one state-changing candidate per cycle", async () => {
    modelPicksEveryCandidate();
    let claimed = 0;
    route({
      "/quests/run-1/start": () => okResult({}),
      "/quests/run-1/complete": () => questFinalized(),
      "/tasks/complete": () => okResult({ completionId: `c${++claimed}` }),
      "/intent": () => errResult("EAS_DISABLED"),
      "/tasks/claim": () => okResult({ rewardAmount: 5 }),
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1"), swapTask("t2")]),
    });

    const report = await runDailyQuest(wallet, config, {});

    expect(executeCandidate).toHaveBeenCalledTimes(1);
    expect(report.tasks.map((t) => t.status)).toEqual(["claimed", "skipped"]);
    expect(report.questCompleted).toBe(false);
    expect(report.blockingCode).toBe("CYCLE_BOUND_REACHED");
    expect(report.succeeded).toBe(false);
  });

  it("shows each task as its settlement starts and ends, before the report is published", async () => {
    modelPicksEveryCandidate();
    const events: string[] = [];
    route({
      "/quests/run-1/start": () => okResult({}),
      "/quests/run-1/complete": () => questFinalized(),
      "/tasks/complete": () => okResult({ completionId: "c1" }),
      "/intent": () => errResult("EAS_DISABLED"),
      "/tasks/claim": () => okResult({ rewardAmount: 5 }),
      "/reports": () => {
        events.push("report");
        return okResult({});
      },
      "/quests": () => listWith([swapTask("t1"), swapTask("t2")]),
    });

    await runDailyQuest(wallet, config, {
      onTaskSettling: (task) => events.push(`${task.taskId}:settling`),
      onTaskSettled: (task) => events.push(`${task.taskId}:${task.status}:${task.rewardAmount}`),
    });

    expect(events).toEqual(["t1:settling", "t1:claimed:5", "report"]);
  });

  it("neither narrates nor publishes a bounded cycle of a continuing execution", async () => {
    modelPicksEveryCandidate();
    const onProgress = jest.fn(async () => undefined);
    route({
      "/quests/run-1/start": () => okResult({}),
      "/tasks/complete": () => okResult({ completionId: "c1" }),
      "/intent": () => errResult("EAS_DISABLED"),
      "/tasks/claim": () => okResult({ rewardAmount: 5 }),
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1"), swapTask("t2")]),
    });

    const report = await runDailyQuest(wallet, config, {
      executionId: "exec-1",
      onProgress,
    });

    expect(report.blockingCode).toBe("CYCLE_BOUND_REACHED");
    expect(narrateRun).not.toHaveBeenCalled();
    expect(published()).toHaveLength(0);
    expect(report.reportPublished).toBeUndefined();
    expect(onProgress).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ reportPayload: expect.anything() }),
    );
  });

  it("does not redo a task the server already recorded as done", async () => {
    offerCandidatesFor(["t1", "t2"]);
    route({
      "/quests/run-1/start": () => okResult({}),
      "/quests/run-1/complete": () => questFinalized(),
      "/quests/run-1": () =>
        okResult({
          completions: [
            {
              id: "c1",
              daily_quest_run_task_id: "t1",
              submission_status: "completed",
              reward_claimed: true,
            },
          ],
        }),
      "/tasks/complete": () => okResult({ completionId: "c2" }),
      "/intent": () => errResult("EAS_DISABLED"),
      "/tasks/claim": () => okResult({ rewardAmount: 5 }),
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1"), swapTask("t2")]),
    });

    const report = await runDailyQuest(wallet, config, {});

    // t1 landed on an earlier attempt. Sending it again would buy twice and
    // pay once, which is what a restart used to do.
    expect(executeCandidate).toHaveBeenCalledTimes(1);
    expect(
      (executeCandidate.mock.calls[0]![0] as { candidate: ActionCandidate })
        .candidate.purpose,
    ).toMatchObject({ taskId: "t2" });
    const byId = Object.fromEntries(report.tasks.map((t) => [t.taskId, t]));
    expect(byId.t1).toMatchObject({ status: "claimed" });
    expect(byId.t2).toMatchObject({ status: "claimed" });
  });

  it("recovers an unpaid reward without redoing the work", async () => {
    route({
      "/quests/run-1/start": () => okResult({}),
      "/quests/run-1/complete": () => questFinalized(),
      "/quests/run-1": () =>
        okResult({
          completions: [
            {
              id: "c1",
              daily_quest_run_task_id: "t1",
              submission_status: "completed",
              reward_claimed: false,
            },
          ],
        }),
      "/intent": () => errResult("EAS_DISABLED"),
      "/tasks/claim": () => okResult({ rewardAmount: 7 }),
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1")]),
    });

    const report = await runDailyQuest(wallet, config, {});

    // Verified already; only the claim was outstanding, and it needs no
    // transaction. '/tasks/complete' is deliberately unrouted here.
    expect(executeCandidate).not.toHaveBeenCalled();
    expect(report.tasks).toHaveLength(1);
    expect(report.tasks[0]).toMatchObject({
      status: "claimed",
      rewardAmount: 7,
    });
    expect(report.questCompleted).toBe(true);
  });

  it.each([
    "claimed",
    "rejected",
    "already paid",
    "resumed after refresh",
  ] as const)(
    "refreshes a definitively rejected unexpired signature once when the reward is %s",
    async (outcome) => {
      const deadline = String(Math.floor(Date.now() / 1000) + 3600);
      const signature = {
        signature: "0xstale",
        attester: "0xagent",
        recipient: "0xagent",
        schemaUid: `0x${"ab".repeat(32)}`,
        data: "0x",
        deadline,
        expirationTime: "0",
        revocable: false,
        refUID: `0x${"00".repeat(32)}`,
        chainId: 8453,
        network: "base",
      };
      const invalid = {
        ...errResult("ATTESTATION_SIGNATURE_INVALID"),
        status: 409,
      };
      const submit = jest
        .fn()
        .mockReturnValueOnce(invalid)
        .mockReturnValueOnce(
          outcome === "rejected" ? invalid : okResult({ rewardAmount: 7 }),
        );
      const intent = jest.fn(() =>
        outcome === "already paid"
          ? { ...errResult("ALREADY_CLAIMED"), status: 409 }
          : {
              ...okResult({}),
              intent: {
                easContractAddress:
                  "0x0000000000000000000000000000000000000001",
                chainId: 8453,
                network: "base",
                request: { ...signature, schema: signature.schemaUid },
              },
            },
      );
      route({
        "/quests/run-1/start": () => okResult({}),
        "/quests/run-1/complete": () => questFinalized(),
        "/quests/run-1": () =>
          okResult({
            completions: [
              {
                id: "c1",
                daily_quest_run_task_id: "t1",
                submission_status: "completed",
                reward_claimed: false,
              },
              {
                id: "c2",
                daily_quest_run_task_id: "t2",
                submission_status: "completed",
                reward_claimed: true,
              },
            ],
          }),
        "/intent": intent,
        "/tasks/claim": submit,
        "/reports": () => okResult({}),
        "/quests": () => listWith([swapTask("t1"), swapTask("t2")]),
      });
      const progress = jest.fn();
      const resumed = outcome === "resumed after refresh";
      const savedRequestKey = resumed ? "claim:c1:refreshed" : undefined;
      const report = await runDailyQuest(wallet, config, {
        restoredClaimSignatures: {
          c1: savedRequestKey
            ? { ...signature, requestKey: savedRequestKey }
            : signature,
        },
        onProgress: progress,
      });
      expect(executeCandidate).not.toHaveBeenCalled();
      expect(intent).toHaveBeenCalledTimes(resumed ? 0 : 1);
      expect(submit).toHaveBeenCalledTimes(
        resumed || outcome === "already paid" ? 1 : 2,
      );
      expect(submit.mock.calls[0]?.[0]).toMatchObject({
        idempotencyKey: savedRequestKey ?? `claim:c1:${deadline}`,
        body: { completionId: "c1", attestationSignature: signature },
      });
      if (!resumed && outcome !== "already paid") {
        const fresh = submit.mock.calls[1]?.[0];
        expect(fresh.body.attestationSignature).toMatchObject({
          signature: "0xs1",
          deadline,
        });
        expect(fresh.body.attestationSignature).not.toHaveProperty(
          "requestKey",
        );
        expect(fresh.idempotencyKey).not.toBe(`claim:c1:${deadline}`);
        expect(progress).toHaveBeenCalledWith(
          expect.objectContaining({
            claimSignatures: {
              c1: expect.objectContaining({ requestKey: fresh.idempotencyKey }),
            },
          }),
        );
      }
      expect(report.tasks.find((task) => task.taskId === "t2")?.status).toBe(
        "claimed",
      );
      expect(report.tasks.find((task) => task.taskId === "t1")?.status).toBe(
        outcome === "rejected" || resumed ? "reward_pending" : "claimed",
      );
      if (outcome === "rejected" || resumed) {
        expect(report.blockingCode).toBe("OWNER_REWARD_DECISION_REQUIRED");
        expect(report.questCompleted).toBe(false);
      } else {
        expect(report.questCompleted).toBe(true);
      }
    },
  );

  it("checkpoints a delegated claim signature before its first POST and reuses it after an unexpected submission failure", async () => {
    const intent = {
      easContractAddress: "0x0000000000000000000000000000000000000001",
      chainId: 8453,
      network: "base",
      request: {
        schema: `0x${"ab".repeat(32)}`,
        recipient: "0x0000000000000000000000000000000000000002",
        expirationTime: "0",
        revocable: false,
        refUID: `0x${"00".repeat(32)}`,
        data: "0x1234",
        deadline: String(Math.floor(Date.now() / 1000) + 3600),
      },
    };
    let checkpointed: Record<string, unknown> | undefined;
    let firstClaimBody: unknown;
    route({
      "/quests/run-1/start": () => okResult({}),
      "/quests/run-1": () =>
        okResult({
          completions: [
            {
              id: "c1",
              daily_quest_run_task_id: "t1",
              submission_status: "completed",
              reward_claimed: false,
            },
          ],
        }),
      "/intent": () => ({ ...okResult({}), intent }),
      "/tasks/claim": (options) => {
        firstClaimBody = (options as { body?: unknown }).body;
        expect(checkpointed?.c1).toEqual(
          expect.objectContaining({ signature: "0xs1" }),
        );
        throw new Error("SIMULATED_CRASH_after_claim_request_sent");
      },
      "/quests/run-1/complete": () => questFinalized(),
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1")]),
    });

    const first = await runDailyQuest(wallet, config, {
      onProgress: async (progress) => {
        if (progress.claimSignatures) checkpointed = progress.claimSignatures;
      },
    });
    expect(first.tasks[0]).toMatchObject({
      status: "reward_pending",
      code: "CLAIM_SUBMISSION_FAILED",
    });
    expect(firstClaimBody).toEqual({
      completionId: "c1",
      attestationSignature: checkpointed?.c1,
    });
    expect(mockSignDelegatedAttestation).toHaveBeenCalledTimes(1);

    let replayedClaimBody: unknown;
    route({
      "/quests/run-1/start": () => okResult({}),
      "/quests/run-1": () =>
        okResult({
          completions: [
            {
              id: "c1",
              daily_quest_run_task_id: "t1",
              submission_status: "completed",
              reward_claimed: false,
            },
          ],
        }),
      "/intent": () => {
        throw new Error("A restored signature must skip a second intent/sign");
      },
      "/tasks/claim": (options) => {
        replayedClaimBody = (options as { body?: unknown }).body;
        return okResult({
          rewardAmount: 7,
          attestationUid: `0x${"cd".repeat(32)}`,
        });
      },
      "/quests/run-1/complete": () => questFinalized(),
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1")]),
    });

    const recovered = await runDailyQuest(wallet, config, {
      restoredClaimSignatures: checkpointed as Record<
        string,
        import("./run").ClaimAttestationSignature
      >,
    });
    expect(recovered.tasks[0]).toMatchObject({
      status: "claimed",
      rewardAmount: 7,
    });
    expect(replayedClaimBody).toEqual(firstClaimBody);
    expect(mockSignDelegatedAttestation).toHaveBeenCalledTimes(1);
  });

  it("retains a restored signature after its submission throws and reuses it on retry", async () => {
    const s1 = {
      signature: "0xdurable-s1",
      attester: "0xagent",
      recipient: "0xagent",
      schemaUid: `0x${"ab".repeat(32)}`,
      data: "0x1234",
      deadline: String(Math.floor(Date.now() / 1000) + 3600),
      expirationTime: "0",
      revocable: false,
      refUID: `0x${"00".repeat(32)}`,
      chainId: 8453,
      network: "base",
    };
    const firstProgressSignatures: Array<Record<string, unknown>> = [];
    let firstClaimBody: unknown;
    route({
      "/quests/run-1/start": () => okResult({}),
      "/quests/run-1": () =>
        okResult({
          completions: [
            {
              id: "c1",
              daily_quest_run_task_id: "t1",
              submission_status: "completed",
              reward_claimed: false,
            },
          ],
        }),
      "/intent": () => {
        throw new Error("A restored signature must not request an intent");
      },
      "/tasks/claim": (options) => {
        expect(firstProgressSignatures).toEqual([]);
        firstClaimBody = (options as { body?: unknown }).body;
        throw new Error("submission unavailable");
      },
      "/quests/run-1/complete": () => questFinalized(),
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1")]),
    });

    const first = await runDailyQuest(wallet, config, {
      restoredClaimSignatures: { c1: s1 },
      onProgress: async (progress) => {
        firstProgressSignatures.push({ ...(progress.claimSignatures ?? {}) });
      },
    });

    expect(first.tasks[0]).toMatchObject({
      status: "reward_pending",
      code: "CLAIM_SUBMISSION_FAILED",
    });
    expect(firstClaimBody).toEqual({
      completionId: "c1",
      attestationSignature: s1,
    });
    expect(mockSignDelegatedAttestation).not.toHaveBeenCalled();
    expect(firstProgressSignatures).toEqual([{ c1: s1 }]);

    const retryProgressSignatures: Array<Record<string, unknown>> = [];
    let retryClaimBody: unknown;
    route({
      "/quests/run-1/start": () => okResult({}),
      "/quests/run-1": () =>
        okResult({
          completions: [
            {
              id: "c1",
              daily_quest_run_task_id: "t1",
              submission_status: "completed",
              reward_claimed: false,
            },
          ],
        }),
      "/intent": () => {
        throw new Error("A restored signature must not request an intent");
      },
      "/tasks/claim": (options) => {
        expect(retryProgressSignatures).toEqual([]);
        retryClaimBody = (options as { body?: unknown }).body;
        return okResult({ rewardAmount: 7 });
      },
      "/quests/run-1/complete": () => questFinalized(),
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1")]),
    });

    const recovered = await runDailyQuest(wallet, config, {
      restoredClaimSignatures: firstProgressSignatures[0] as Record<
        string,
        import("./run").ClaimAttestationSignature
      >,
      onProgress: async (progress) => {
        retryProgressSignatures.push({ ...(progress.claimSignatures ?? {}) });
      },
    });

    expect(recovered.tasks[0]).toMatchObject({
      status: "claimed",
      rewardAmount: 7,
    });
    expect(retryClaimBody).toEqual(firstClaimBody);
    expect(mockSignDelegatedAttestation).not.toHaveBeenCalled();
    expect(retryProgressSignatures).toEqual([{ c1: s1 }]);
  });

  it("classifies an EAS-disabled unsigned submission throw without creating a signature", async () => {
    const progressSignatures: Array<Record<string, unknown>> = [];
    let claimBody: unknown;
    route({
      "/quests/run-1/start": () => okResult({}),
      "/quests/run-1": () =>
        okResult({
          completions: [
            {
              id: "c1",
              daily_quest_run_task_id: "t1",
              submission_status: "completed",
              reward_claimed: false,
            },
          ],
        }),
      "/intent": () => errResult("EAS_DISABLED"),
      "/tasks/claim": (options) => {
        expect(progressSignatures).toEqual([]);
        claimBody = (options as { body?: unknown }).body;
        throw new Error("submission unavailable");
      },
      "/quests/run-1/complete": () => questFinalized(),
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1")]),
    });

    const report = await runDailyQuest(wallet, config, {
      onProgress: async (progress) => {
        progressSignatures.push({ ...(progress.claimSignatures ?? {}) });
      },
    });

    expect(report.tasks[0]).toMatchObject({
      status: "reward_pending",
      code: "CLAIM_SUBMISSION_FAILED",
    });
    expect(claimBody).toEqual({ completionId: "c1" });
    expect(mockSignDelegatedAttestation).not.toHaveBeenCalled();
    expect(progressSignatures).toEqual([{}]);
  });

  it.each([
    [
      "delegated attestation signing fails",
      () =>
        mockSignDelegatedAttestation.mockRejectedValueOnce(
          new Error("signing unavailable"),
        ),
    ],
    [
      "the signature recovers to another account",
      () => mockVerifyTypedData.mockReturnValueOnce("0xother"),
    ],
  ])("does not checkpoint or submit when %s", async (_case, arrange) => {
    const intent = {
      easContractAddress: "0x0000000000000000000000000000000000000001",
      chainId: 8453,
      network: "base",
      request: {
        schema: `0x${"ab".repeat(32)}`,
        recipient: "0x0000000000000000000000000000000000000002",
        expirationTime: "0",
        revocable: false,
        refUID: `0x${"00".repeat(32)}`,
        data: "0x1234",
        deadline: String(Math.floor(Date.now() / 1000) + 3600),
      },
    };
    arrange();
    const onProgress = jest.fn();
    route({
      "/quests/run-1/start": () => okResult({}),
      "/quests/run-1": () =>
        okResult({
          completions: [
            {
              id: "c1",
              daily_quest_run_task_id: "t1",
              submission_status: "completed",
              reward_claimed: false,
            },
          ],
        }),
      "/intent": () => ({ ...okResult({}), intent }),
      "/tasks/claim": () => {
        throw new Error("claim must not be sent");
      },
      "/quests/run-1/complete": () => questFinalized(),
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1")]),
    });

    const report = await runDailyQuest(wallet, config, { onProgress });

    expect(report.tasks[0]).toMatchObject({
      status: "reward_pending",
      code: "ATTESTATION_SIGNING_FAILED",
    });
    expect(onProgress).not.toHaveBeenCalledWith(
      expect.objectContaining({
        claimSignatures: expect.objectContaining({ c1: expect.anything() }),
      }),
    );
    expect(
      call.mock.calls.some(([path]) => String(path).endsWith("/tasks/claim")),
    ).toBe(false);
  });

  it("does not submit or retain a signature when its checkpoint fails", async () => {
    const intent = {
      easContractAddress: "0x0000000000000000000000000000000000000001",
      chainId: 8453,
      network: "base",
      request: {
        schema: `0x${"ab".repeat(32)}`,
        recipient: "0x0000000000000000000000000000000000000002",
        expirationTime: "0",
        revocable: false,
        refUID: `0x${"00".repeat(32)}`,
        data: "0x1234",
        deadline: String(Math.floor(Date.now() / 1000) + 3600),
      },
    };
    const persistedSignatures: Array<Record<string, unknown>> = [];
    route({
      "/quests/run-1/start": () => okResult({}),
      "/quests/run-1": () =>
        okResult({
          completions: [
            {
              id: "c1",
              daily_quest_run_task_id: "t1",
              submission_status: "completed",
              reward_claimed: false,
            },
          ],
        }),
      "/intent": () => ({ ...okResult({}), intent }),
      "/tasks/claim": () => {
        throw new Error("claim must not be sent");
      },
      "/quests/run-1/complete": () => questFinalized(),
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1")]),
    });

    const report = await runDailyQuest(wallet, config, {
      onProgress: async (progress) => {
        if (progress.claimSignatures?.c1) {
          throw new Error("checkpoint unavailable");
        }
        persistedSignatures.push({ ...(progress.claimSignatures ?? {}) });
      },
    });

    expect(report.tasks[0]).toMatchObject({
      status: "reward_pending",
      code: "CLAIM_SIGNATURE_CHECKPOINT_FAILED",
    });
    expect(mockSignDelegatedAttestation).toHaveBeenCalledTimes(1);
    expect(persistedSignatures).toEqual(
      expect.not.arrayContaining([
        expect.objectContaining({ c1: expect.anything() }),
      ]),
    );
    expect(
      call.mock.calls.some(([path]) => String(path).endsWith("/tasks/claim")),
    ).toBe(false);
  });

  it("reports the attestation and the completion key the gateway returned", async () => {
    const keyTx = `0x${"ab".repeat(32)}`;
    const uid = `0x${"cd".repeat(32)}`;
    route({
      "/quests/run-1/start": () => okResult({}),
      "/quests/run-1/complete": () =>
        questFinalized(keyTx, {
          completionBonusGranted: 50,
          rewardWallet: "0x0000000000000000000000000000000000000002",
        }),
      "/quests/run-1": () =>
        okResult({
          completions: [
            {
              id: "c1",
              daily_quest_run_task_id: "t1",
              submission_status: "completed",
              reward_claimed: false,
            },
          ],
        }),
      "/intent": () => errResult("EAS_DISABLED"),
      "/tasks/claim": () =>
        okResult({
          rewardAmount: 7,
          attestationUid: uid,
          attestationScanUrl: `https://base.easscan.org/attestation/view/${uid}`,
        }),
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1")]),
    });

    const report = await runDailyQuest(wallet, config, {});

    expect(report.tasks[0]).toMatchObject({
      attestationUid: uid,
      attestationUrl: `https://base.easscan.org/attestation/view/${uid}`,
    });
    const body = (published()[0]![1] as { body: Record<string, unknown> }).body;
    expect(body.completion).toEqual({
      txHash: keyTx,
      bonusAmount: 50,
      rewardWallet: "0x0000000000000000000000000000000000000002",
    });
  });

  it("ignores an attestation link that is not https", async () => {
    route({
      "/quests/run-1/start": () => okResult({}),
      "/quests/run-1/complete": () => questFinalized(),
      "/quests/run-1": () =>
        okResult({
          completions: [
            {
              id: "c1",
              daily_quest_run_task_id: "t1",
              submission_status: "completed",
              reward_claimed: false,
            },
          ],
        }),
      "/intent": () => errResult("EAS_DISABLED"),
      "/tasks/claim": () =>
        okResult({
          rewardAmount: 7,
          attestationScanUrl: "javascript:alert(1)",
        }),
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1")]),
    });

    const report = await runDailyQuest(wallet, config, {});

    expect(report.tasks[0]!.attestationUrl).toBeUndefined();
    expect(report.tasks[0]!.rewardAmount).toBe(7);
  });

  it("refuses to act when it cannot read what already settled", async () => {
    offerCandidatesFor(["t1"]);
    route({
      "/quests/run-1/start": () => okResult({}),
      "/quests/run-1": () => errResult("GATEWAY_UNREACHABLE", 0),
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1")]),
    });

    const report = await runDailyQuest(wallet, config, {});

    // Acting blind is the one failure that spends the owner's money twice.
    expect(executeCandidate).not.toHaveBeenCalled();
    expect(report.blockingCode).toBe("GATEWAY_UNREACHABLE");
  });

  it("asks the owner rather than retrying a task only they can do", async () => {
    offerCandidatesFor([]);
    route({
      "/quests/run-1/start": () => okResult({}),
      "/quests/run-1": () => okResult({ completions: [] }),
      "/reports": () => okResult({}),
      "/quests": () =>
        listWith([
          { id: "t0", title: "Upload proof", task_type: "proof_upload" },
          swapTask("t1"),
        ]),
    });

    const report = await runDailyQuest(wallet, config, {});

    // Left uncoded this reads as a transient fault, and the worker then
    // retries a run that can never finish on its own.
    expect(report.blockingCode).toBe("OWNER_ACTION_REQUIRED");
  });

  it("records an unsupported task type and keeps going", async () => {
    offerCandidatesFor(["t1"]);
    route({
      "/quests/run-1/start": () => okResult({}),
      "/tasks/complete": () => okResult({ completionId: "c1" }),
      "/intent": () => errResult("EAS_DISABLED"),
      "/tasks/claim": () => okResult({ rewardAmount: 5 }),
      "/reports": () => okResult({}),
      "/quests": () =>
        listWith([
          { id: "t0", title: "Upload proof", task_type: "proof_upload" },
          swapTask("t1"),
        ]),
    });

    const report = await runDailyQuest(wallet, config, {});

    const byId = Object.fromEntries(report.tasks.map((t) => [t.taskId, t]));
    expect(byId.t0).toMatchObject({ status: "skipped" });
    expect(byId.t1).toMatchObject({ status: "claimed" });
    // One task was not done, so the key must not be granted.
    expect(report.questCompleted).toBe(false);
  });

  it("refuses a misconfigured task instead of guessing what to swap", async () => {
    route({
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1", { pair: "DOGE_MOON" })]),
    });

    const report = await runDailyQuest(wallet, config, {});

    expect(executeCandidate).not.toHaveBeenCalled();
    expect(report.tasks[0]).toMatchObject({
      status: "skipped",
      code: "INVALID_TASK_CONFIG",
    });
  });

  it("refuses a zero-amount task", async () => {
    route({
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1", { required_amount_in: "0" })]),
    });

    const report = await runDailyQuest(wallet, config, {});

    expect(executeCandidate).not.toHaveBeenCalled();
    expect(report.tasks[0]?.code).toBe("INVALID_TASK_CONFIG");
  });

  it("records what The Graph says the agent has already done", async () => {
    offerCandidatesFor(["t1"]);
    fetchAgentHistory.mockResolvedValue({
      swaps: [{ id: "s1" }],
      vendorEvents: [{ id: "v1" }],
      vendorTotals: [
        {
          account: "0xagent",
          stage: 2,
          totalBought: "1",
          totalSold: "0",
          lightUpCount: 1,
        },
      ],
    });
    route({
      "/quests/run-1/start": () => okResult({}),
      "/tasks/complete": () => okResult({ completionId: "c1" }),
      "/intent": () => errResult("EAS_DISABLED"),
      "/tasks/claim": () => okResult({ rewardAmount: 5 }),
      "/quests/run-1/complete": () => questFinalized(),
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1")]),
    });

    const report = await runDailyQuest(wallet, config, {});

    expect(report.historyNote).toContain("recent swap");
    expect(report.historyNote).toContain("Vendor stage: OG");
  });

  it("still runs when its on-chain memory cannot be read", async () => {
    offerCandidatesFor(["t1"]);
    fetchAgentHistory.mockRejectedValue(new Error("graph down"));
    route({
      "/quests/run-1/start": () => okResult({}),
      "/tasks/complete": () => okResult({ completionId: "c1" }),
      "/intent": () => errResult("EAS_DISABLED"),
      "/tasks/claim": () => okResult({ rewardAmount: 5 }),
      "/quests/run-1/complete": () => questFinalized(),
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1")]),
    });

    const report = await runDailyQuest(wallet, config, {});

    expect(report.historyNote).toBeUndefined();
    expect(report.tasks[0]?.status).toBe("claimed");
  });

  it("reports a verified task whose reward did not land as reward_pending", async () => {
    offerCandidatesFor(["t1"]);
    route({
      "/quests/run-1/start": () => okResult({}),
      "/tasks/complete": () => okResult({ completionId: "c1" }),
      "/intent": () => errResult("EAS_DISABLED"),
      "/tasks/claim": () => errResult("ATTESTATION_UNRESOLVED", 409),
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1")]),
    });

    const report = await runDailyQuest(wallet, config, {});

    // Credited on-chain but unpaid: calling that a success tells the owner
    // they were paid when they were not.
    expect(report.tasks[0]).toMatchObject({
      status: "reward_pending",
      code: "ATTESTATION_UNRESOLVED",
      txHash: HASH,
    });
    expect(report.succeeded).toBe(false);
  });

  it("records what a confirmed action delivered to the agent wallet", async () => {
    const agentAddress = "0x00000000000000000000000000000000000000aa";
    const upToken = "0x0000000000000000000000000000000000000a01";
    const agent = { ...wallet, address: agentAddress } as AgentWallet;
    observeCandidates.mockImplementation(
      async (args: { settledTaskIds?: Set<string> }) => ({
        stateVersion: "s1",
        blockNumber: "1",
        balances: [
          {
            asset: "UP",
            tokenAddress: upToken,
            decimals: 18,
            raw: "0",
            formatted: "0",
          },
        ],
        candidates: args.settledTaskIds?.has("t1") ? [] : [candidateFor("t1")],
        ownerBlockers: [],
        fatalBlockers: [],
      }),
    );
    getTransactionReceipt.mockResolvedValue({
      status: "success",
      gasUsed: 21_000n,
      effectiveGasPrice: 1_000n,
      l1Fee: 500n,
      logs: [
        {
          address: upToken,
          topics: [
            "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef",
            `0x${"00".repeat(12)}${"bb".repeat(20)}`,
            `0x${"00".repeat(12)}${agentAddress.slice(2)}`,
          ],
          data: `0x${(12n * 10n ** 18n).toString(16).padStart(64, "0")}`,
        },
      ],
    });
    route({
      "/quests/run-1/start": () => okResult({}),
      "/tasks/complete": () => okResult({ completionId: "c1" }),
      "/intent": () => errResult("EAS_DISABLED"),
      "/tasks/claim": () => okResult({ rewardAmount: 5 }),
      "/quests/run-1/complete": () => questFinalized(),
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1")]),
    });

    const report = await runDailyQuest(agent, config, {});

    const entry = report.actionTimeline?.find((e) => e.txHash === HASH);
    expect(entry?.received).toMatchObject({
      asset: "UP",
      raw: String(12n * 10n ** 18n),
    });
    expect(entry?.gasCostRaw).toBe(String(21_000n * 1_000n + 500n));
  });

  it("records the ETH a confirmed swap unwrapped to the agent wallet", async () => {
    const upToken = "0x0000000000000000000000000000000000000a01";
    const unwrapped = 9_375_637_772_497n;
    observeCandidates.mockImplementation(
      async (args: { settledTaskIds?: Set<string> }) => ({
        stateVersion: "s1",
        blockNumber: "1",
        balances: [
          {
            asset: "UP",
            tokenAddress: upToken,
            decimals: 18,
            raw: "0",
            formatted: "0",
          },
        ],
        candidates: args.settledTaskIds?.has("t1") ? [] : [candidateFor("t1")],
        ownerBlockers: [],
        fatalBlockers: [],
      }),
    );
    getTransactionReceipt.mockResolvedValue({
      status: "success",
      gasUsed: 21_000n,
      effectiveGasPrice: 1_000n,
      logs: [
        {
          address: UNISWAP_ADDRESSES.weth,
          topics: [
            "0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65",
            `0x${"00".repeat(12)}${UNISWAP_ADDRESSES.universalRouter.slice(2)}`,
          ],
          data: `0x${unwrapped.toString(16).padStart(64, "0")}`,
        },
      ],
    });
    route({
      "/quests/run-1/start": () => okResult({}),
      "/tasks/complete": () => okResult({ completionId: "c1" }),
      "/intent": () => errResult("EAS_DISABLED"),
      "/tasks/claim": () => okResult({ rewardAmount: 5 }),
      "/quests/run-1/complete": () => questFinalized(),
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1")]),
    });

    const report = await runDailyQuest(wallet, config, {});

    const entry = report.actionTimeline?.find((e) => e.txHash === HASH);
    expect(entry?.received).toMatchObject({
      asset: "ETH",
      raw: unwrapped.toString(),
      tokenAddress: null,
    });
  });

  it("marks a candidate the chain rejected without claiming", async () => {
    offerCandidatesFor(["t1"]);
    executeCandidate.mockResolvedValue({
      status: "state_changed",
      code: "TX_REVERTED",
      message: "The swap reverted; observe current state before retrying.",
    });
    route({
      "/quests/run-1/start": () => okResult({}),
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1")]),
    });

    const report = await runDailyQuest(wallet, config, {});

    const completes = call.mock.calls.filter(([p]) =>
      String(p).includes("/tasks/complete"),
    );
    expect(completes).toHaveLength(0);
    expect(report.tasks[0]).toMatchObject({ status: "skipped" });
    expect(report.succeeded).toBe(false);
  });

  it("does not submit a prerequisite as a task completion", async () => {
    const prerequisite = {
      ...candidateFor("t1"),
      candidateId: `cand_${"b".repeat(32)}`,
      purpose: {
        kind: "prerequisite" as const,
        forTaskId: "t1",
        resolves: [
          {
            kind: "asset" as const,
            asset: "UP" as const,
            requiredRaw: "10",
            deficitRaw: "10",
          },
        ],
      },
    } as ActionCandidate;
    observeCandidates.mockResolvedValue({
      stateVersion: "s1",
      blockNumber: "1",
      balances: [],
      candidates: [prerequisite],
      ownerBlockers: [],
      fatalBlockers: [],
    });
    route({
      "/quests/run-1/start": () => okResult({}),
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1")]),
    });

    const report = await runDailyQuest(wallet, config, {});

    // The swap funded the task; submitting it would credit the task with a
    // hash that does not satisfy the verifier's own requirements.
    expect(
      call.mock.calls.filter(([p]) => String(p).includes("/tasks/complete")),
    ).toHaveLength(0);
    expect(report.actionTimeline).toEqual([
      expect.objectContaining({ purpose: "prerequisite", taskId: "t1" }),
    ]);
  });

  it("stops when the configured funding-swap budget is exhausted", async () => {
    const prerequisite = {
      ...candidateFor("t1"),
      candidateId: `cand_${"b".repeat(32)}`,
      purpose: {
        kind: "prerequisite" as const,
        forTaskId: "t1",
        resolves: [
          {
            kind: "asset" as const,
            asset: "UP" as const,
            requiredRaw: "10",
            deficitRaw: "10",
          },
        ],
      },
    } as ActionCandidate;
    observeCandidates.mockResolvedValue({
      stateVersion: "s1",
      blockNumber: "1",
      balances: [],
      candidates: [prerequisite],
      ownerBlockers: [],
      fatalBlockers: [],
    });
    route({
      "/quests/run-1/start": () => okResult({}),
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1")]),
    });

    const report = await runDailyQuest(
      wallet,
      { ...config, maxFundingSwaps: 1 },
      {
        restoredTimeline: [
          {
            actionName: "p2e_uniswap_swap",
            purpose: "prerequisite",
            taskId: "t1",
            status: "confirmed",
            txHash: HASH,
          },
        ],
      },
    );

    expect(executeCandidate).not.toHaveBeenCalled();
    expect(report.blockingCode).toBe("FUNDING_SWAP_LIMIT");
    expect(report.spend?.guards).toMatchObject({
      maxFundingSwaps: 1,
      fundingSwapsRemaining: 0,
    });
  });

  it("does not invent a funding-swap cap when the owner left it uncapped", async () => {
    const prerequisite = {
      ...candidateFor("t1"),
      candidateId: `cand_${"c".repeat(32)}`,
      purpose: {
        kind: "prerequisite" as const,
        forTaskId: "t1",
        resolves: [
          {
            kind: "asset" as const,
            asset: "UP" as const,
            requiredRaw: "10",
            deficitRaw: "10",
          },
        ],
      },
    } as ActionCandidate;
    observeCandidates.mockResolvedValue({
      stateVersion: "s1",
      blockNumber: "1",
      balances: [],
      candidates: [prerequisite],
      ownerBlockers: [],
      fatalBlockers: [],
    });
    route({
      "/quests/run-1/start": () => okResult({}),
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1")]),
    });
    const restoredTimeline = Array.from({ length: 11 }, (_, index) => ({
      actionName: "p2e_uniswap_swap",
      purpose: "prerequisite" as const,
      taskId: "t1",
      status: "confirmed" as const,
      txHash: `${HASH.slice(0, -2)}${index.toString(16).padStart(2, "0")}`,
    }));

    const report = await runDailyQuest(
      wallet,
      { ...config, maxFundingSwaps: null },
      { restoredTimeline },
    );

    expect(executeCandidate).toHaveBeenCalledTimes(1);
    expect(report.spend?.fundingSwaps).toBe(12);
    expect(report.spend?.guards.fundingSwapsRemaining).toBeNull();
  });

  it("records every executed action in the timeline, quest and prerequisite alike", async () => {
    offerCandidatesFor(["t1"]);
    route({
      "/quests/run-1/start": () => okResult({}),
      "/tasks/complete": () => okResult({ completionId: "c1" }),
      "/intent": () => errResult("EAS_DISABLED"),
      "/tasks/claim": () => okResult({ rewardAmount: 5 }),
      "/quests/run-1/complete": () => questFinalized(),
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1")]),
    });

    const report = await runDailyQuest(wallet, config, {});

    expect(report.actionTimeline).toEqual([
      expect.objectContaining({
        actionName: "p2e_uniswap_swap",
        purpose: "quest_task",
        taskId: "t1",
        status: "confirmed",
        txHash: HASH,
      }),
    ]);
    expect(report.spend?.guards).toMatchObject({
      maxFundingSwaps: null,
      fundingSwapsRemaining: null,
    });
  });

  it("keeps paid-call counters across a restored worker checkpoint", async () => {
    route({
      "/quests": () => errResult("GATEWAY_UNAVAILABLE", 503),
      "/reports": () => okResult({}),
    });

    const report = await runDailyQuest(wallet, config, {
      restoredSpend: {
        startingSpendable: [],
        gasSpent: assetAmount("ETH", 0n, 18, null),
        principalSpent: [],
        apiSpent: assetAmount("USDC", 7_000n, 6, null),
        fundingSwaps: 0,
        paidCalls: 4,
        discountedCalls: 2,
        guards: {
          maxFundingSwaps: null,
          fundingSwapsRemaining: null,
          maxSteps: 32,
          stepsRemaining: 32,
        },
      },
    });

    expect(report.totalPaidCalls).toBe(4);
    expect(report.discountedCalls).toBe(2);
    expect(report.spend).toMatchObject({
      paidCalls: 4,
      discountedCalls: 2,
      apiSpent: { raw: "7000" },
    });
  });

  it("checkpoints intent before broadcast and the hash before confirmation", async () => {
    offerCandidatesFor(["t1"]);
    executeCandidate.mockImplementation(
      async (args: {
        onTransactionPrepared?: (value: { approvals: [] }) => Promise<void>;
        onTransactionSubmitted?: (value: {
          txHash: `0x${string}`;
          approvals: [];
        }) => Promise<void>;
      }) => {
        await args.onTransactionPrepared?.({ approvals: [] });
        await args.onTransactionSubmitted?.({
          txHash: HASH as `0x${string}`,
          approvals: [],
        });
        return {
          status: "confirmed",
          txHash: HASH,
          approvals: [],
          blockNumber: "1",
        };
      },
    );
    route({
      "/quests/run-1/start": () => okResult({}),
      "/tasks/complete": () => okResult({ completionId: "c1" }),
      "/intent": () => errResult("EAS_DISABLED"),
      "/tasks/claim": () => okResult({ rewardAmount: 5 }),
      "/quests/run-1/complete": () => questFinalized(),
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1")]),
    });
    const states: string[] = [];

    await runDailyQuest(wallet, config, {
      onProgress: async ({ actionTimeline }) => {
        states.push(actionTimeline[0]?.status ?? "empty");
      },
    });

    expect(states).toEqual(
      expect.arrayContaining(["broadcasting", "submitted", "confirmed"]),
    );
    expect(states.indexOf("broadcasting")).toBeLessThan(
      states.indexOf("submitted"),
    );
  });

  it("attaches each approval effect to its own timeline entry before it signs", async () => {
    offerCandidatesFor(["t1"]);
    const effectIds: string[] = [];
    let transaction = 0;
    sendTransaction.mockImplementation(
      async (
        _tx: unknown,
        lifecycle: import("./wallet").TransactionLifecycle,
      ) => {
        const index = transaction++;
        const hash =
          `0x${String(index + 1).padStart(64, "0")}` as `0x${string}`;
        const directive = await lifecycle.beforeSign({
          to: "0x1111111111111111111111111111111111111111",
          data: index === 0 ? "0x095ea7b3" : "0x1234",
          value: "0",
          nonce: index,
          gas: "21000",
          maxFeePerGas: "2",
          maxPriorityFeePerGas: "1",
          chainId: 8453,
        });
        await lifecycle.persistSigned({
          prepared: {
            to: "0x1111111111111111111111111111111111111111",
            data: index === 0 ? "0x095ea7b3" : "0x1234",
            value: "0",
            nonce: index,
            gas: "21000",
            maxFeePerGas: "2",
            maxPriorityFeePerGas: "1",
            chainId: 8453,
          },
          providerIdempotencyKey: directive.providerIdempotencyKey,
          signedTransaction: "0x12",
          transactionHash: hash,
        });
        await lifecycle.submitted(hash);
        return hash;
      },
    );
    executeCandidate.mockImplementation(
      async (args: {
        wallet: AgentWallet;
        onApprovalTransaction?: (value: {
          step: string;
          txHash?: `0x${string}`;
        }) => Promise<void>;
        onTransactionPrepared?: (value: { approvals: [] }) => Promise<void>;
        onTransactionSubmitted?: (value: {
          txHash: `0x${string}`;
          approvals: [];
        }) => Promise<void>;
      }) => {
        await args.onApprovalTransaction?.({ step: "erc20-permit2" });
        const approvalHash = await args.wallet.sendTransaction({
          to: "0x1111111111111111111111111111111111111111",
          data: "0x095ea7b3",
        });
        await args.onApprovalTransaction?.({
          step: "erc20-permit2",
          txHash: approvalHash,
        });
        await args.onTransactionPrepared?.({ approvals: [] });
        const txHash = await args.wallet.sendTransaction({
          to: "0x1111111111111111111111111111111111111111",
          data: "0x1234",
        });
        await args.onTransactionSubmitted?.({ txHash, approvals: [] });
        return { status: "confirmed", txHash, approvals: [], blockNumber: "1" };
      },
    );
    route({
      "/quests/run-1/start": () => okResult({}),
      "/tasks/complete": () => okResult({ completionId: undefined }),
      "/quests/run-1/complete": () => questFinalized(),
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1")]),
    });
    const timelineSnapshots: import("./brain").ActionTimelineEntry[][] = [];

    await runDailyQuest(wallet, config, {
      transactionLifecycle: (_candidate, index, onEffectReserved) => {
        const effectId = `effect-${index}`;
        return {
          beforeSign: async () => {
            effectIds.push(effectId);
            await onEffectReserved(effectId);
            return { providerIdempotencyKey: effectId };
          },
          persistSigned: async () => {},
          submitted: async () => {},
          reconciled: async () => {},
        };
      },
      onProgress: async ({ actionTimeline }) => {
        timelineSnapshots.push(actionTimeline.map((entry) => ({ ...entry })));
      },
    });

    expect(effectIds).toEqual(["effect-0", "effect-1"]);
    expect(timelineSnapshots).toEqual(
      expect.arrayContaining([
        expect.arrayContaining([
          expect.objectContaining({
            actionName: "approval:erc20-permit2",
            effectId: "effect-0",
            status: "broadcasting",
          }),
        ]),
      ]),
    );
    expect(timelineSnapshots.at(-1)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          actionName: "approval:erc20-permit2",
          effectId: "effect-0",
        }),
        expect.objectContaining({
          actionName: "p2e_uniswap_swap",
          effectId: "effect-1",
        }),
      ]),
    );
  });

  describe("a prepared transaction that failed", () => {
    type ExecuteArgs = {
      wallet: AgentWallet;
      onApprovalTransaction?: (value: {
        step: string;
        txHash?: `0x${string}`;
      }) => Promise<void>;
      onTransactionPrepared?: (value: { approvals: [] }) => Promise<void>;
    };

    function routeSwapRun() {
      route({
        "/quests/run-1/start": () => okResult({}),
        "/reports": () => okResult({}),
        "/quests": () => listWith([swapTask("t1")]),
      });
    }

    function failSwapSend() {
      executeCandidate.mockImplementation(async (args: ExecuteArgs) => {
        await args.onTransactionPrepared?.({ approvals: [] });
        try {
          await args.wallet.sendTransaction({
            to: "0x1111111111111111111111111111111111111111",
            data: "0x1234",
          });
        } catch (error) {
          return {
            status: "state_changed",
            code: "SIMULATION_REJECTED",
            message: (error as Error).message,
          };
        }
        throw new Error("expected the send to fail");
      });
    }

    it("reports the real failure, not a possible broadcast, when the transaction was never sent", async () => {
      offerCandidatesFor(["t1"]);
      sendTransaction.mockRejectedValue(
        new TransactionNotSentError(new Error("execution reverted")),
      );
      failSwapSend();
      routeSwapRun();

      const report = await runDailyQuest(wallet, config);

      expect(report.blockingCode).not.toBe(
        "OWNER_TRANSACTION_RECONCILIATION_REQUIRED",
      );
      expect(report.actionTimeline).toEqual([
        expect.objectContaining({
          actionName: "p2e_uniswap_swap",
          status: "state_changed",
          detail: "execution reverted",
        }),
      ]);
    });

    it("still asks the owner when the failure may have followed a broadcast", async () => {
      offerCandidatesFor(["t1"]);
      sendTransaction.mockRejectedValue(new Error("connection reset"));
      failSwapSend();
      routeSwapRun();

      const report = await runDailyQuest(wallet, config);

      expect(report.blockingCode).toBe(
        "OWNER_TRANSACTION_RECONCILIATION_REQUIRED",
      );
      expect(report.actionTimeline?.[0]).toMatchObject({
        status: "broadcasting",
      });
    });

    it("drops an approval that was never sent instead of leaving it broadcasting", async () => {
      offerCandidatesFor(["t1"]);
      sendTransaction.mockRejectedValue(
        new TransactionNotSentError(new Error("insufficient funds for gas")),
      );
      executeCandidate.mockImplementation(async (args: ExecuteArgs) => {
        await args.onApprovalTransaction?.({ step: "erc20-permit2" });
        try {
          await args.wallet.sendTransaction({
            to: "0x1111111111111111111111111111111111111111",
            data: "0x095ea7b3",
          });
        } catch (error) {
          return {
            status: "owner_required",
            code: "INSUFFICIENT_FUNDS",
            message: (error as Error).message,
          };
        }
        throw new Error("expected the approval to fail");
      });
      routeSwapRun();

      const report = await runDailyQuest(wallet, config);

      expect(report.blockingCode).not.toBe(
        "OWNER_TRANSACTION_RECONCILIATION_REQUIRED",
      );
      expect(report.actionTimeline ?? []).not.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ status: "broadcasting" }),
        ]),
      );
    });
  });

  it("does not guess an execution order when more than one candidate is safe", async () => {
    delete process.env.OPENROUTER_API_KEY;
    offerCandidatesFor(["t1", "t2"]);
    const swap = actionByName("p2e_uniswap_swap")!;
    const execute = jest.spyOn(swap, "execute" as never).mockResolvedValue({
      status: "confirmed",
      txHash: HASH,
      approvals: [],
      blockNumber: "1",
    } as never);
    let claimed = 0;
    route({
      "/quests/run-1/start": () => okResult({}),
      "/quests/run-1/complete": () => questFinalized(),
      "/tasks/complete": () => okResult({ completionId: `c${++claimed}` }),
      "/intent": () => errResult("EAS_DISABLED"),
      "/tasks/claim": () => okResult({ rewardAmount: 5 }),
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1"), swapTask("t2")]),
    });

    const report = await runDailyQuest(wallet, config, {});

    expect(executeCandidate).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    expect(report.tasks.map((t) => t.taskId).sort()).toEqual(["t1", "t2"]);
    expect(report.questCompleted).toBe(false);
    expect(report.blockingCode).toBe("PLANNER_SELECTION_REQUIRED");
    execute.mockRestore();
  });

  it("publishes a report even when the run never reached a task", async () => {
    route({
      "/reports": () => okResult({}),
      "/quests": () => okResult({ runs: [] }),
    });

    const report = await runDailyQuest(wallet, config, {});

    expect(published()).toHaveLength(1);
    expect(report.blockingReason).toContain("No daily quest runs");
  });

  it("keys the report's idempotency identity by executionId/attemptVersion, not wall-clock time", async () => {
    route({
      "/reports": () => okResult({}),
      "/quests": () => okResult({ runs: [] }),
    });

    await runDailyQuest(wallet, config, {
      executionId: "exec-1",
      attemptVersion: 3,
    });
    // A real crash-then-retry of the same cycle re-enters with the exact
    // same (executionId, attemptVersion) pair — never Date.now(), which
    // would mint a new identity on every attempt regardless of outcome.
    await runDailyQuest(wallet, config, {
      executionId: "exec-1",
      attemptVersion: 3,
    });

    const keys = published().map(
      ([, options]) => (options as { idempotencyKey: string }).idempotencyKey,
    );
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[0]).not.toMatch(/\d{13}/); // no embedded Date.now() timestamp

    // A genuinely later cycle of the SAME execution (its own checkpoints
    // already advanced the version) must get a DIFFERENT identity, or its
    // report would collide with — and be silently dropped in favor of —
    // this earlier cycle's cached one.
    await runDailyQuest(wallet, config, {
      executionId: "exec-1",
      attemptVersion: 4,
    });
    const laterKey = published().at(-1)![1] as { idempotencyKey: string };
    expect(laterKey.idempotencyKey).not.toBe(keys[0]);
  });

  it("builds a new report payload for a later logical cycle", async () => {
    route({
      "/reports": () => okResult({}),
      "/quests": () => okResult({ runs: [] }),
    });
    narrateRun
      .mockResolvedValueOnce({
        headline: "cycle A",
        summary: "A",
        nextSteps: [],
        source: "llm",
      })
      .mockResolvedValueOnce({
        headline: "cycle B",
        summary: "B",
        nextSteps: [],
        source: "llm",
      });

    await runDailyQuest(wallet, config, {
      executionId: "exec-1",
      attemptVersion: 3,
    });
    await runDailyQuest(wallet, config, {
      executionId: "exec-1",
      attemptVersion: 4,
    });

    const [first, second] = published()
      .slice(-2)
      .map(
        ([, options]) =>
          options as { body: { headline: string }; idempotencyKey: string },
      );
    expect(first?.idempotencyKey).not.toBe(second?.idempotencyKey);
    expect(first?.body.headline).toBe("cycle A");
    expect(second?.body.headline).toBe("cycle B");
  });

  it("reconstructs a byte-identical report body when the same logical cycle restarts after the settlement it made is durably recognized", async () => {
    offerCandidatesFor(["t1"]);
    const uid = `0x${"cd".repeat(32)}`;
    executeCandidate.mockResolvedValue({
      status: "confirmed",
      txHash: HASH,
      approvals: [],
      blockNumber: "1",
    });

    // --- Attempt 1 (the crashed attempt): the swap executes, is settled,
    // and the reward is claimed fresh, all within this one call. ---
    route({
      "/quests/run-1/start": () => okResult({}),
      "/tasks/complete": () => okResult({ completionId: "c1" }),
      "/intent": () => errResult("EAS_DISABLED"),
      "/tasks/claim": () => okResult({ rewardAmount: 7, attestationUid: uid }),
      "/quests/run-1/complete": () => questFinalized(),
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1")]),
    });

    let durablePayload: unknown;
    narrateRun.mockResolvedValueOnce({
      headline: "first narration",
      summary: "A",
      nextSteps: ["first"],
      source: "llm",
    });
    const report1 = await runDailyQuest(wallet, config, {
      executionId: "exec-1",
      attemptVersion: 9,
      onProgress: async (progress) => {
        if (progress.reportPayload) durablePayload = progress.reportPayload;
      },
    });
    const body1 = (published().at(-1)![1] as { body: Record<string, unknown> })
      .body;
    expect(report1.tasks[0]).toMatchObject({
      status: "claimed",
      txHash: HASH,
      rewardAmount: 7,
      attestationUid: uid,
    });

    // --- Attempt 2 (the restart): the exact same logical cycle
    // (executionId/attemptVersion unchanged). The server now durably shows
    // the task settled and its reward claimed, so the swap is never
    // re-broadcast and the claim is never re-invoked ('/tasks/claim' and
    // '/intent' are deliberately unrouted below) — this attempt recognizes
    // it entirely through `claimAlreadySettled`. The other calls replay the
    // same idempotency-keyed requests from attempt 1, which paidFetch would
    // resolve unpaid on a real replay. Restoration mirrors exactly what
    // worker.ts threads from the checkpoint `finish()` takes immediately
    // before publishing (see run.ts). ---
    executeCandidate.mockClear();
    route({
      "/quests/run-1/start": () => ({ ...okResult({}), paid: false }),
      "/quests/run-1/complete": () => ({
        ...questFinalized(),
        paid: false,
      }),
      "/quests/run-1": () => ({
        ...okResult({
          completions: [
            {
              id: "c1",
              daily_quest_run_task_id: "t1",
              submission_status: "completed",
              reward_claimed: true,
            },
          ],
        }),
        paid: false,
      }),
      "/reports": () => okResult({}),
      "/quests": () => ({ ...listWith([swapTask("t1")]), paid: false }),
    });

    const report2 = await runDailyQuest(wallet, config, {
      executionId: "exec-1",
      attemptVersion: 9,
      restoredSpend: report1.spend,
      restoredTimeline: report1.actionTimeline ?? [],
      restoredTaskOutcomes: report1.tasks,
      restoredReportPayload:
        durablePayload as import("./run").CanonicalReportPayload,
    });
    const body2 = (published().at(-1)![1] as { body: Record<string, unknown> })
      .body;

    expect(executeCandidate).not.toHaveBeenCalled();
    expect(report2.tasks).toEqual(report1.tasks);
    expect(body2).toEqual(body1);
    expect(narrateRun).toHaveBeenCalledTimes(1);
  });

  it("does not re-offer a candidate for a task the checkpoint already knows settled, even when the run-detail read has not caught up", async () => {
    // `detail:${runId}:${wallet.address}` is a deliberately stable,
    // paidFetch-cached idempotency key (see run.ts's own comment on
    // resolveServerSettlement) — a restart of the same run+wallet can
    // legitimately still be served the pre-settlement snapshot that key
    // cached on an earlier internal read, well before this attempt's own
    // restoredTaskOutcomes existed. Without folding restoredTaskOutcomes
    // into settledTaskIds up front, that stale read alone decides
    // `executable`, so the already-settled task is offered to the planner
    // again — which would go on to pay for a redundant reconciliation read
    // and diverge the restart's report from the crashed attempt's under the
    // same idempotency key (the real bug this guards).
    offerCandidatesFor(["t1"]);
    const uid = `0x${"cd".repeat(32)}`;
    executeCandidate.mockResolvedValue({
      status: "confirmed",
      txHash: HASH,
      approvals: [],
      blockNumber: "1",
    });

    route({
      "/quests/run-1/start": () => okResult({}),
      "/tasks/complete": () => okResult({ completionId: "c1" }),
      "/intent": () => errResult("EAS_DISABLED"),
      "/tasks/claim": () => okResult({ rewardAmount: 7, attestationUid: uid }),
      "/quests/run-1/complete": () => questFinalized(),
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1")]),
    });

    const report1 = await runDailyQuest(wallet, config, {
      executionId: "exec-1",
      attemptVersion: 9,
    });
    expect(report1.tasks[0]).toMatchObject({ status: "claimed" });

    // Restart: the mandatory first read is stubbed to still return the
    // pre-settlement snapshot ("completions: []"), exactly what a stale
    // cached response would look like, while restoredTaskOutcomes carries
    // this same execution's own durable knowledge that t1 already claimed.
    executeCandidate.mockClear();
    observeCandidates.mockClear();
    route({
      "/quests/run-1/start": () => ({ ...okResult({}), paid: false }),
      "/quests/run-1": () => ({
        ...okResult({ completions: [] }),
        paid: false,
      }),
      "/quests/run-1/complete": () => ({
        ...questFinalized(),
        paid: false,
      }),
      "/reports": () => okResult({}),
      "/quests": () => ({ ...listWith([swapTask("t1")]), paid: false }),
    });

    const report2 = await runDailyQuest(wallet, config, {
      executionId: "exec-1",
      attemptVersion: 9,
      restoredSpend: report1.spend,
      restoredTimeline: report1.actionTimeline ?? [],
      restoredTaskOutcomes: report1.tasks,
    });

    // observeCandidates still runs (it also covers prerequisites), but with
    // no executable tasks — t1 was excluded before candidates were built,
    // never offered, never executed a second time.
    expect(observeCandidates).toHaveBeenCalledWith(
      expect.objectContaining({ tasks: [] }),
    );
    expect(executeCandidate).not.toHaveBeenCalled();
    expect(report2.tasks).toEqual(report1.tasks);
  });

  it("asks once, naming the platform gas wallet, instead of retrying a claim it cannot pay for", async () => {
    offerCandidatesFor(["t1"]);
    executeCandidate.mockResolvedValue({
      status: "confirmed",
      txHash: HASH,
      approvals: [],
      blockNumber: "1",
    });
    route({
      "/quests/run-1/start": () => okResult({}),
      "/tasks/complete": () => okResult({ completionId: "c1" }),
      "/intent": () => errResult("EAS_DISABLED"),
      "/tasks/claim": () =>
        errResult("PLATFORM_GAS_WALLET_INSUFFICIENT_FUNDS", 503),
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1")]),
    });

    const report = await runDailyQuest(wallet, config);

    expect(
      call.mock.calls.filter(([path]) => String(path).endsWith("/tasks/claim")),
    ).toHaveLength(1);
    expect(report.tasks[0]).toMatchObject({
      status: "reward_pending",
      code: "PLATFORM_GAS_WALLET_INSUFFICIENT_FUNDS",
    });
    expect(report.blockingCode).toBe("OWNER_REWARD_DECISION_REQUIRED");
    expect(report.ownerQuestions?.[0]?.question).toContain(
      "the platform's gas wallet has run out of ETH",
    );
  });

  it("does not offer to finalize while another task is unfinished", async () => {
    offerCandidatesFor(["t1", "t2"]);
    executeCandidate.mockResolvedValue({
      status: "confirmed",
      txHash: HASH,
      approvals: [],
      blockNumber: "1",
    });
    route({
      "/quests/run-1/start": () => okResult({}),
      "/tasks/complete": (options) =>
        (options as { body?: { taskId?: string } }).body?.taskId === "t2"
          ? errResult("TASK_VERIFICATION_FAILED")
          : okResult({ completionId: "c1" }),
      "/intent": () => errResult("EAS_DISABLED"),
      "/tasks/claim": () =>
        errResult("PLATFORM_GAS_WALLET_INSUFFICIENT_FUNDS", 503),
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1"), swapTask("t2")]),
    });

    const report = await runDailyQuest(wallet, config);

    expect(report.tasks.find((task) => task.taskId === "t1")).toMatchObject({
      status: "reward_pending",
    });
    expect(
      report.tasks.find((task) => task.taskId === "t2")?.status,
    ).not.toMatch(/claimed|completed|reward_pending/);
    expect(report.blockingCode).not.toBe("OWNER_REWARD_DECISION_REQUIRED");
    expect(
      (report.ownerQuestions ?? []).some((q) => /finalize/i.test(q.question)),
    ).toBe(false);
    expect(
      call.mock.calls.some(([path]) =>
        String(path).endsWith("/quests/run-1/complete"),
      ),
    ).toBe(false);
  });

  it("retries a checkpointed reward_pending claim on restart instead of replaying the stale failure forever", async () => {
    // reward_pending means "verified and credited, but the claim itself
    // failed and can be retried" (see run.ts's own comment on that status) —
    // unlike "claimed", folding it into settledTaskIds up front would keep it
    // out of `executable` AND skip the restoredTimeline replay loop that is
    // the actual retry mechanism, permanently freezing a failed claim even
    // after the owner explicitly asks to retry it.
    offerCandidatesFor(["t1"]);
    executeCandidate.mockResolvedValue({
      status: "confirmed",
      txHash: HASH,
      approvals: [],
      blockNumber: "1",
    });

    route({
      "/quests/run-1/start": () => okResult({}),
      "/tasks/complete": () => okResult({ completionId: "c1" }),
      "/intent": () => errResult("EAS_DISABLED"),
      "/tasks/claim": () => errResult("REWARD_TEMPORARILY_UNAVAILABLE", 400),
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1")]),
    });

    const report1 = await runDailyQuest(wallet, config, {
      executionId: "exec-1",
      attemptVersion: 9,
    });
    expect(report1.tasks[0]).toMatchObject({ status: "reward_pending" });

    // Restart (e.g. the owner answered "retry"): the mandatory first read is
    // still stale, but restoredTimeline carries the earlier attempt's own
    // confirmed on-chain action, and this time the claim succeeds.
    executeCandidate.mockClear();
    observeCandidates.mockClear();
    route({
      "/quests/run-1/start": () => ({ ...okResult({}), paid: false }),
      "/quests/run-1": () => ({
        ...okResult({ completions: [] }),
        paid: false,
      }),
      "/tasks/complete": () => okResult({ completionId: "c1" }),
      "/intent": () => errResult("EAS_DISABLED"),
      "/tasks/claim": () => okResult({ rewardAmount: 7 }),
      "/quests/run-1/complete": () => questFinalized(),
      "/reports": () => okResult({}),
      "/quests": () => ({ ...listWith([swapTask("t1")]), paid: false }),
    });

    const report2 = await runDailyQuest(wallet, config, {
      executionId: "exec-1",
      attemptVersion: 9,
      restoredSpend: report1.spend,
      restoredTimeline: report1.actionTimeline ?? [],
      restoredTaskOutcomes: report1.tasks,
    });

    // The on-chain action is not redone — only the claim is retried, via the
    // restoredTimeline replay, not via a fresh candidate execution.
    expect(executeCandidate).not.toHaveBeenCalled();
    expect(report2.tasks[0]).toMatchObject({
      status: "claimed",
      rewardAmount: 7,
    });
  });

  it("replaces an expired saved signature with a fresh one, submitted under its own key", async () => {
    // The gateway's idempotency key for a claim is bound to the exact signed
    // body (see claimReward's own comment) — a fresh signature cannot replace
    // an expired one under the same completionId without a conflicting reuse
    // of that key. Retrying anyway would only replay the same deterministic
    // rejection at the cost of real backoff delay and a paid call.
    const expiredSignature = {
      signature: "0xsig",
      attester: "0xagent",
      recipient: "0xagent",
      schemaUid: `0x${"ab".repeat(32)}`,
      data: "0x",
      deadline: String(Math.floor(Date.now() / 1000) - 60),
      expirationTime: "0",
      revocable: false,
      refUID: `0x${"00".repeat(32)}`,
      chainId: 8453,
      network: "base",
    };
    const freshDeadline = String(Math.floor(Date.now() / 1000) + 3600);
    const freshIntent = {
      easContractAddress: "0x0000000000000000000000000000000000000001",
      chainId: 8453,
      network: "base",
      request: {
        schema: `0x${"ab".repeat(32)}`,
        recipient: "0xagent",
        expirationTime: "0",
        revocable: false,
        refUID: `0x${"00".repeat(32)}`,
        data: "0x",
        deadline: freshDeadline,
      },
    };
    const restoredTimeline = [
      {
        actionName: "p2e_uniswap_swap",
        purpose: "quest_task" as const,
        taskId: "t1",
        status: "confirmed" as const,
        txHash: HASH,
      },
    ];

    route({
      "/quests/run-1/start": () => ({ ...okResult({}), paid: false }),
      "/quests/run-1": () => ({
        ...okResult({ completions: [] }),
        paid: false,
      }),
      "/tasks/complete": () => okResult({ completionId: "c1" }),
      "/intent": () => ({ ...okResult({}), intent: freshIntent }),
      "/tasks/claim": () => okResult({ rewardAmount: 7 }),
      "/quests/run-1/complete": () => questFinalized(),
      "/reports": () => okResult({}),
      "/quests": () => ({ ...listWith([swapTask("t1")]), paid: false }),
    });

    const report = await runDailyQuest(wallet, config, {
      executionId: "exec-1",
      attemptVersion: 9,
      restoredTimeline,
      restoredTaskOutcomes: [
        {
          taskId: "t1",
          title: "Swap t1",
          taskType: "uniswap_swap",
          status: "reward_pending",
        },
      ],
      restoredClaimSignatures: { c1: expiredSignature },
    });

    const claims = call.mock.calls.filter(([path]) =>
      String(path).endsWith("/tasks/claim"),
    );
    expect(claims).toHaveLength(1);
    expect(claims[0]![1]).toMatchObject({
      idempotencyKey: `claim:c1:${freshDeadline}`,
      body: {
        completionId: "c1",
        attestationSignature: expect.objectContaining({
          deadline: freshDeadline,
        }),
      },
    });
    expect(report.tasks[0]).toMatchObject({
      status: "claimed",
      rewardAmount: 7,
    });
  });

  it("refuses an explicit run that is not open, rather than running another", async () => {
    route({
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1")]),
    });

    const report = await runDailyQuest(wallet, config, { runId: "run-other" });

    expect(report.blockingCode).toBe("RUN_NOT_FOUND");
    expect(
      call.mock.calls.filter(([p]) => String(p).includes("/start")),
    ).toHaveLength(0);
  });

  it("does not enter a run when no task in it can be executed", async () => {
    route({
      "/reports": () => okResult({}),
      "/quests": () =>
        listWith([{ id: "t0", title: "Upload", task_type: "proof_upload" }]),
    });

    const report = await runDailyQuest(wallet, config, {});

    // Starting binds the owner to this path for the day, so entering one the
    // agent cannot finish costs them the run they could have done by hand.
    expect(
      call.mock.calls.filter(([p]) => String(p).includes("/start")),
    ).toHaveLength(0);
    expect(report.blockingCode).toBe("NOTHING_EXECUTABLE");
  });

  it("does not consume a quest path when one task is executable but another needs owner funding", async () => {
    observeCandidates.mockResolvedValue({
      stateVersion: "s1",
      blockNumber: "1",
      balances: [
        {
          asset: "USDC",
          tokenAddress: "0x0000000000000000000000000000000000000001",
          decimals: 6,
          raw: "1000000",
          formatted: "1",
        },
      ],
      candidates: [candidateFor("t1")],
      ownerBlockers: [
        {
          taskId: "t2",
          code: "OWNER_PREREQUISITE_UNAVAILABLE",
          message: "The second task cannot be funded safely.",
          deficits: [
            {
              asset: "USDC",
              tokenAddress: "0x0000000000000000000000000000000000000001",
              decimals: 6,
              raw: "2000000",
              formatted: "2",
            },
          ],
        },
      ],
      fatalBlockers: [],
    });
    route({
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1"), swapTask("t2")]),
    });

    const result = await runDailyQuest(wallet, config, {});

    expect(
      call.mock.calls.filter(([path]) => String(path).includes("/start")),
    ).toHaveLength(0);
    expect(executeCandidate).not.toHaveBeenCalled();
    expect(result.blockingReason).toContain("Exact shortfall: USDC 2");
    expect(result.blockingReason).toContain("Fund 0xagent");
    expect(result.blockingCode).toBe("OWNER_PREREQUISITE_UNAVAILABLE");
    expect(result.ownerQuestions).toEqual([
      {
        question:
          "I couldn't safely prepare what this quest needs. Shortfall: USDC 2. Current wallet balances: USDC 1. Fund 0xagent if the wallet is short. A temporary pricing problem can also cause this, so a retry may work without funding.",
        blockedTaskId: "t2",
        facts: {
          shortfall: "USDC 2",
          walletBalances: "USDC 1",
          fundAddress: "0xagent",
          otherPossibleCause:
            "A price or vendor read failed, so a retry may work without funding.",
        },
      },
    ]);
  });

  describe("an owner blocker found before the quest starts", () => {
    const balances = [
      {
        asset: "USDC",
        tokenAddress: "0x0000000000000000000000000000000000000001",
        decimals: 6,
        raw: "1000000",
        formatted: "1",
      },
    ];
    const blockedBy = (code: string) =>
      observeCandidates.mockResolvedValue({
        stateVersion: "s1",
        blockNumber: "1",
        balances,
        candidates: [],
        ownerBlockers: [{ taskId: "t1", code, message: `Blocked: ${code}.` }],
        fatalBlockers: [],
      });

    it("does not demand funding when no shortfall was measured", async () => {
      blockedBy("OWNER_PREREQUISITE_UNAVAILABLE");
      route({
        "/reports": () => okResult({}),
        "/quests": () => listWith([swapTask("t1")]),
      });

      const result = await runDailyQuest(wallet, config, {});

      expect(result.blockingReason).not.toContain("shortfall");
      expect(result.ownerQuestions?.[0]?.question).toBe(
        "I couldn't safely prepare what this quest needs. Current wallet balances: USDC 1. Fund 0xagent if the wallet is short. A temporary pricing problem can also cause this, so a retry may work without funding.",
      );
    });

    it("keeps the funding request for a measured token shortfall", async () => {
      blockedBy("INSUFFICIENT_UP");
      route({
        "/reports": () => okResult({}),
        "/quests": () => listWith([swapTask("t1")]),
      });

      const result = await runDailyQuest(wallet, config, {});

      expect(result.blockingCode).toBe("INSUFFICIENT_UP");
      expect(result.ownerQuestions?.[0]?.question).toBe(
        "Fund 0xagent, then tell me to retry this quest.",
      );
    });

    it("reassesses on retry and finishes without redoing completed work", async () => {
      offerCandidatesFor(["t1", "t2"]);
      route({
        "/quests/run-1/start": () => okResult({}),
        "/tasks/complete": () => okResult({ completionId: "c2" }),
        "/intent": () => errResult("EAS_DISABLED"),
        "/tasks/claim": () => okResult({ rewardAmount: 5 }),
        "/quests/run-1/complete": () => questFinalized(),
        "/reports": () => okResult({}),
        "/quests": () => listWith([swapTask("t1"), swapTask("t2")]),
      });

      const report = await runDailyQuest(wallet, config, {
        ownerResolution: "retry",
        restoredTimeline: [
          {
            candidateId: `cand_${"a".repeat(32)}`,
            actionName: "p2e_uniswap_swap",
            purpose: "quest_task",
            taskId: "t1",
            status: "confirmed",
            txHash: HASH,
          },
        ],
        restoredTaskOutcomes: [
          {
            taskId: "t1",
            title: "Swap t1",
            taskType: "uniswap_swap",
            status: "claimed",
            rewardAmount: 5,
          },
        ],
      });

      expect(observeCandidates).toHaveBeenCalled();
      expect(executeCandidate).toHaveBeenCalledTimes(1);
      expect(
        (executeCandidate.mock.calls[0]![0] as { candidate: ActionCandidate })
          .candidate.purpose,
      ).toMatchObject({ taskId: "t2" });
      expect(
        call.mock.calls.filter(
          ([path]) => String(path) === "/api/agent/v1/tasks/claim",
        ),
      ).toHaveLength(1);
      expect(report.tasks.find((t) => t.taskId === "t1")?.status).toBe(
        "claimed",
      );
      expect(report.questCompleted).toBe(true);
      expect(report.succeeded).toBe(true);
    });
  });

  it("sends a stable idempotency key per effect", async () => {
    offerCandidatesFor(["t1"]);
    route({
      "/quests/run-1/start": () => okResult({}),
      "/tasks/complete": () => okResult({ completionId: "c1" }),
      "/intent": () => errResult("EAS_DISABLED"),
      "/tasks/claim": () => okResult({ rewardAmount: 5 }),
      "/quests/run-1/complete": () => questFinalized(),
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1")]),
    });

    await runDailyQuest(wallet, config, {});

    const start = call.mock.calls.find(([p]) =>
      String(p).includes("/start"),
    )?.[1];
    expect(start.idempotencyKey).toBe("start:run-1:0xagent");

    const complete = call.mock.calls.find(([p]) =>
      String(p).includes("/tasks/complete"),
    )?.[1];
    // Keyed on the hash so a retry settles the original rather than re-running.
    expect(complete.idempotencyKey).toBe(`complete:${HASH}`);
  });

  it("reports quest start lifecycle callbacks around the canonical start", async () => {
    offerCandidatesFor(["t1"]);
    const lifecycle: string[] = [];
    route({
      "/quests/run-1/start": () => {
        lifecycle.push("start");
        return okResult({});
      },
      "/tasks/complete": () => okResult({ completionId: "c1" }),
      "/intent": () => errResult("EAS_DISABLED"),
      "/tasks/claim": () => okResult({ rewardAmount: 5 }),
      "/quests/run-1/complete": () => questFinalized(),
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1")]),
    });

    await runDailyQuest(wallet, config, {
      onQuestStartRequested: async () => {
        lifecycle.push("requested");
      },
      onQuestStarted: async () => {
        lifecycle.push("started");
      },
    });

    expect(lifecycle).toEqual(["requested", "start", "started"]);
  });

  it("does not report quest started when the canonical start fails", async () => {
    offerCandidatesFor(["t1"]);
    const onQuestStarted = jest.fn();
    route({
      "/quests/run-1/start": () => errResult("QUEST_UNAVAILABLE"),
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1")]),
    });

    const report = await runDailyQuest(wallet, config, {
      onQuestStarted,
    });

    expect(report.blockingCode).toBe("QUEST_UNAVAILABLE");
    expect(onQuestStarted).not.toHaveBeenCalled();
  });
});

it("reconciles a pending transaction before checking funding again", async () => {
  route({
    "/quests": () => listWith([swapTask("t1")]),
    "/reports": () => okResult({}),
  });
  getTransactionReceipt.mockRejectedValueOnce(
    new Error("Receipt not available"),
  );
  observeCandidates.mockResolvedValue({
    stateVersion: "v",
    blockNumber: "1",
    balances: [],
    candidates: [],
    fatalBlockers: [],
    ownerBlockers: [
      {
        taskId: "t1",
        code: "INSUFFICIENT_ETH",
        message: "Spent on pending transaction",
      },
    ],
  });
  const result = await runDailyQuest(wallet, config, {
    runId: "run-1",
    restoredTimeline: [
      {
        candidateId: "candidate",
        actionName: "p2e_uniswap_swap",
        purpose: "quest_task",
        taskId: "t1",
        status: "submitted",
        txHash: HASH,
      },
    ],
  });
  expect(result.blockingCode).toBe("TX_CONFIRMATION_PENDING");
  expect(getTransactionReceipt).toHaveBeenCalledWith({ hash: HASH });
  expect(observeCandidates).not.toHaveBeenCalled();
  expect(executeCandidate).not.toHaveBeenCalled();
});

describe("a completion this execution already secured", () => {
  const EXEC_ID = "33333333-3333-4333-8333-333333333333";
  const claimed = [
    {
      taskId: "t1",
      title: "Swap t1",
      taskType: "uniswap_swap",
      status: "claimed",
    },
  ] as const;
  const evidence = {
    runId: "run-1",
    transactionHash: KEY_HASH,
    completionBonusGranted: 25,
    rewardWallet: "0xagent",
    runEndsAt: new Date(Date.now() - 60_000).toISOString(),
    questTitle: "Daily",
  };
  const spend = {
    startingSpendable: [],
    gasSpent: {
      asset: "ETH" as const,
      tokenAddress: null,
      decimals: 18,
      raw: "0",
      formatted: "0",
    },
    principalSpent: [],
    apiSpent: {
      asset: "USDC" as const,
      tokenAddress: null,
      decimals: 6,
      raw: "3000",
      formatted: "0.003",
    },
    fundingSwaps: 0,
    paidCalls: 3,
    discountedCalls: 0,
    guards: {
      maxFundingSwaps: null,
      fundingSwapsRemaining: null,
      maxSteps: 32,
      stepsRemaining: 30,
    },
  };
  const paths = () => call.mock.calls.map(([path]) => String(path));
  const routeExpired = () =>
    route({
      "/reports": () => okResult({}),
      "/quests": () => okResult({ runs: [] }),
    });
  const expectNothingRepeated = () => {
    expect(paths().some((path) => path.endsWith("/quests"))).toBe(false);
    expect(paths().some((path) => path.endsWith("/start"))).toBe(false);
    expect(paths().some((path) => path.endsWith("/complete"))).toBe(false);
    expect(paths().some((path) => path.includes("/tasks/"))).toBe(false);
    expect(executeCandidate).not.toHaveBeenCalled();
    expect(sendTransaction).not.toHaveBeenCalled();
    expect(sendRawTransaction).not.toHaveBeenCalled();
  };

  it("reports it as completed after the run window closed, without repeating any action", async () => {
    routeExpired();

    const report = await runDailyQuest(wallet, config, {
      runId: "run-1",
      executionId: EXEC_ID,
      attemptVersion: 4,
      restoredCompletion: evidence,
      restoredTaskOutcomes: [...claimed],
      restoredSpend: spend,
    });

    expectNothingRepeated();
    expect(report).toMatchObject({
      questCompleted: true,
      succeeded: true,
      keyTxHash: KEY_HASH,
      completion: { bonusAmount: 25, rewardWallet: "0xagent" },
      reportPublished: true,
    });
    expect(published()).toHaveLength(1);
    expect(published()[0]?.[1]).toMatchObject({
      idempotencyKey: `report:run-1:${EXEC_ID}:4`,
      body: {
        executionState: "completed",
        completion: { txHash: KEY_HASH, bonusAmount: 25 },
        tasks: [expect.objectContaining({ taskId: "t1", status: "claimed" })],
      },
    });
  });

  it("re-sends the exact report it saved, under the same identity, without narrating again", async () => {
    routeExpired();
    const payload = {
      dailyQuestRunId: "run-1",
      succeeded: true,
      questCompleted: true,
      headline: "Done",
      summary: "The quest is complete.",
      nextSteps: [],
      narrativeSource: "llm" as const,
      tasks: [...claimed],
      actions: [],
      executionState: "completed" as const,
      paidCalls: 3,
      discountedCalls: 0,
      blockingReason: null,
      ownerQuestions: [],
      spend,
      completion: {
        txHash: KEY_HASH,
        bonusAmount: 25,
        rewardWallet: "0xagent",
      },
    };

    const report = await runDailyQuest(wallet, config, {
      runId: "run-1",
      executionId: EXEC_ID,
      attemptVersion: 4,
      restoredReportPayload: payload,
    });

    expectNothingRepeated();
    expect(narrateRun).not.toHaveBeenCalled();
    expect(published()).toHaveLength(1);
    expect(published()[0]?.[1]).toMatchObject({
      idempotencyKey: `report:run-1:${EXEC_ID}:4`,
    });
    expect((published()[0]?.[1] as { body: unknown }).body).toEqual(payload);
    expect(report).toMatchObject({
      questCompleted: true,
      succeeded: true,
      keyTxHash: KEY_HASH,
      narrative: { headline: "Done" },
    });
  });

  it("ignores completion evidence recorded for another run", async () => {
    route({
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1")]),
      "/quests/run-1/start": () => okResult({}),
    });

    const report = await runDailyQuest(wallet, config, {
      runId: "run-1",
      dryRun: true,
      restoredCompletion: { ...evidence, runId: "run-0" },
    });

    expect(report.questCompleted).toBe(false);
    expect(paths().some((path) => path.endsWith("/quests"))).toBe(true);
  });

  it("records a confirmed completion before narrating the report", async () => {
    offerCandidatesFor(["t1"]);
    const progress = jest.fn().mockResolvedValue(undefined);
    route({
      "/quests/run-1/start": () => okResult({}),
      "/tasks/complete": () => okResult({ completionId: "c1" }),
      "/intent": () => errResult("EAS_DISABLED"),
      "/tasks/claim": () => okResult({ rewardAmount: 5 }),
      "/quests/run-1/complete": () =>
        questFinalized(KEY_HASH, { completionBonusGranted: 25 }),
      "/reports": () => okResult({}),
      "/quests": () => listWith([swapTask("t1")]),
    });

    await runDailyQuest(wallet, config, {
      runId: "run-1",
      onProgress: progress,
    });

    const recorded = progress.mock.calls.findIndex(
      ([update]) => (update as { completion?: unknown }).completion,
    );
    expect(recorded).toBeGreaterThanOrEqual(0);
    expect(progress.mock.calls[recorded]?.[0]).toMatchObject({
      completion: {
        runId: "run-1",
        transactionHash: KEY_HASH,
        completionBonusGranted: 25,
        questTitle: "Daily",
      },
    });
    expect(progress.mock.invocationCallOrder[recorded]).toBeLessThan(
      narrateRun.mock.invocationCallOrder[0]!,
    );
  });

  it.each([
    ["saved", () => okResult({}), true],
    ["rejected", () => errResult("INTERNAL_ERROR", 500), false],
  ])("says whether the report was %s", async (_label, answer, saved) => {
    routeExpired();
    route({
      "/reports": answer,
      "/quests": () => okResult({ runs: [] }),
    });

    const report = await runDailyQuest(wallet, config, {
      runId: "run-1",
      restoredCompletion: evidence,
      restoredTaskOutcomes: [...claimed],
    });

    expect(report.reportPublished).toBe(saved);
    expect(report.questCompleted).toBe(true);
  });
});
