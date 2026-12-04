/**
 * @jest-environment node
 */

const readBalances = jest.fn();
const quoteSwapRoute = jest.fn();
const analyze = jest.fn();
const execute = jest.fn();
const upRequiredForDg = jest.fn();
const qualifyingBuyForPoints = jest.fn();
const readVendorSaleState = jest.fn();

jest.mock("./balances", () => ({
  ...jest.requireActual("./balances"),
  readBalances: (...args: unknown[]) => readBalances(...args),
}));

jest.mock("@vendor/uniswap/route", () => ({
  ...jest.requireActual("@vendor/uniswap/route"),
  quoteSwapRoute: (...args: unknown[]) => quoteSwapRoute(...args),
}));

// Only the vendor read is replaced; the action objects stay the real ones the
// registry binds, so spying on them still reaches the same instances.
jest.mock("./actions/vendor", () => ({
  ...jest.requireActual("./actions/vendor"),
  upRequiredForDg: (...args: unknown[]) => upRequiredForDg(...args),
  qualifyingBuyForPoints: (...args: unknown[]) =>
    qualifyingBuyForPoints(...args),
  readVendorSaleState: (...args: unknown[]) => readVendorSaleState(...args),
}));

import { snapshot as vendorSnapshot } from "@vendor/rebalancing/test-fixtures";
import fixtures from "./client/__fixtures__/agentic-markets-fixtures.json";
import { DEFAULT_SLIPPAGE_BPS, FEE_CONFIG } from "@vendor/uniswap/constants";
import { operatingNeeds } from "./balances";
import { observeCandidates, executeCandidate } from "./candidates";
import { actionByName, actionForTaskType } from "./actions/registry";
import type { AgentWallet } from "./wallet";
import type { RunnerConfig } from "./config";
import {
  actionAnalysisSchema,
  assetAmount,
  type ActionCandidate,
  type ActionContext,
} from "./actions/types";

const getBlockNumber = jest.fn();

const wallet = {
  address: "0x0000000000000000000000000000000000000a9e",
  publicClient: { getBlockNumber },
} as unknown as AgentWallet;

const config = { chainId: 8453 } as unknown as RunnerConfig;

/** The ETH and USDC a run of this many tasks keeps back, so a test can sit just above or below it. */
const needFor = (tasks: number) =>
  operatingNeeds(config, { ETH: 0n, USDC: 0n }, tasks).need;
const NEED = needFor(1);
const holding = (
  tasks: number,
  overrides: Partial<Record<"ETH" | "USDC" | "UP" | "DG", bigint>> = {},
) => ({
  ETH: needFor(tasks).ETH,
  USDC: needFor(tasks).USDC,
  UP: 0n,
  DG: 0n,
  ...overrides,
});

const ONE_ETH = 10n ** 18n;

const buyTask = {
  id: "t-buy",
  title: "Buy DG",
  taskType: "vendor_buy",
  taskConfig: { required_amount: "1000" },
};

const sellTask = {
  id: "t-sell",
  title: "Sell DG",
  taskType: "vendor_sell",
  taskConfig: { required_amount: "1000" },
};

const levelUpTask = {
  id: "t-level",
  title: "Level up",
  taskType: "vendor_level_up",
  taskConfig: {},
};

/** An analysis short of one asset, which is what triggers funding candidates. */
function analysisWithDeficit(deficitRaw: string, asset: "UP" | "DG" = "UP") {
  return {
    executableNow: false,
    requirements: [
      {
        reference: {
          kind: "asset",
          asset,
          requiredRaw: "1000",
          deficitRaw,
        },
        deficit: {
          asset,
          tokenAddress: null,
          decimals: 18,
          raw: deficitRaw,
          formatted: "0",
        },
      },
    ],
    effects: [],
    blockers: [
      { code: `INSUFFICIENT_${asset}`, message: "short", resolution: "agent" },
    ],
    gasEstimateRaw: null,
    quote: {
      source: "contract",
      blockNumber: "1",
      observedAt: new Date().toISOString(),
      expiresAt: null,
    },
  };
}

/** A level-up short of fuel: a shortfall that is not an asset at all. */
function analysisShortOfFuel(deficitRaw: string) {
  return {
    executableNow: false,
    requirements: [
      { reference: { kind: "points", requiredRaw: "10", deficitRaw: "0" } },
      { reference: { kind: "fuel", requiredRaw: "10", deficitRaw } },
    ],
    effects: [],
    blockers: [
      { code: "INSUFFICIENT_FUEL", message: "short", resolution: "agent" },
    ],
    gasEstimateRaw: null,
    quote: {
      source: "contract",
      blockNumber: "1",
      observedAt: new Date().toISOString(),
      expiresAt: null,
    },
  };
}

function analysisShortOfPoints(deficitRaw: string) {
  return {
    ...analysisShortOfFuel("0"),
    requirements: [
      { reference: { kind: "points", requiredRaw: "10", deficitRaw } },
    ],
    blockers: [
      { code: "INSUFFICIENT_POINTS", message: "short", resolution: "agent" },
    ],
  };
}

function saleState() {
  const { vendor, timestamp } = vendorSnapshot();
  return { vendor: vendor!, timestamp };
}

/** A task that is itself ready and will spend DG, so that DG is not spare. */
function readyAnalysisNeedingDg(requiredRaw: string) {
  return actionAnalysisSchema.parse({
    ...readyAnalysis(),
    requirements: [
      {
        reference: { kind: "asset", asset: "DG", requiredRaw, deficitRaw: "0" },
      },
    ],
  });
}

function readyAnalysis() {
  return actionAnalysisSchema.parse({
    executableNow: true,
    requirements: [],
    effects: [],
    blockers: [],
    gasEstimateRaw: null,
    quote: {
      source: "contract",
      blockNumber: "1",
      observedAt: new Date().toISOString(),
      expiresAt: null,
    },
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  getBlockNumber.mockResolvedValue(100n);
  readBalances.mockResolvedValue({
    ETH: ONE_ETH,
    USDC: 20_000_000n,
    UP: 0n,
    DG: 0n,
  });
  // Linear quotes, so binary search converges; ETH is priced at 3,000 USDC.
  quoteSwapRoute.mockImplementation(
    async (
      _client: unknown,
      route: { pair: string; direction: string },
      amountIn: bigint,
    ) => {
      if (route.pair !== "ETH_USDC") return amountIn;
      return route.direction === "A_TO_B"
        ? (amountIn * 3n) / 10n ** 9n
        : (amountIn * 10n ** 9n) / 3n;
    },
  );
  qualifyingBuyForPoints.mockResolvedValue(1000n);
  readVendorSaleState.mockRejectedValue(new Error("vendor unavailable"));

  const vendorBuy = actionForTaskType("vendor_buy")!;
  jest
    .spyOn(vendorBuy, "analyze")
    .mockImplementation((...args) => analyze(...args));
  const swap = actionByName("p2e_uniswap_swap")!;
  // A swap that spends UP can only run when the wallet holds that UP.
  jest.spyOn(swap, "analyze").mockImplementation((async (
    _ctx: unknown,
    input: { pair: string; direction: string; amountInRaw: string },
  ) => {
    const spendsUp =
      (input.pair === "ETH_UP" && input.direction === "B_TO_A") ||
      (input.pair === "UP_USDC" && input.direction === "A_TO_B");
    const heldUp = ((await readBalances()) as { UP: bigint }).UP;
    return !spendsUp || heldUp >= BigInt(input.amountInRaw)
      ? readyAnalysis()
      : analysisWithDeficit((BigInt(input.amountInRaw) - heldUp).toString());
  }) as never);
  jest.spyOn(swap, "execute").mockImplementation((...args) => execute(...args));
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("observeCandidates", () => {
  it("offers the quest task itself when nothing blocks it", async () => {
    analyze.mockResolvedValue(readyAnalysis());

    const observation = await observeCandidates({
      wallet,
      config,
      tasks: [buyTask],
    });

    expect(observation.candidates).toHaveLength(1);
    expect(observation.candidates[0]).toMatchObject({
      purpose: { kind: "quest_task", taskId: "t-buy" },
      estimatedCostUsd: "0.008",
    });
  });

  it("sizes funding to survive the fee and slippage, not to the bare quote", async () => {
    analyze.mockResolvedValue(analysisWithDeficit("500"));

    const observation = await observeCandidates({
      wallet,
      config,
      tasks: [buyTask],
    });

    const funding = observation.candidates.filter(
      (candidate) => candidate.purpose.kind === "prerequisite",
    );
    expect(funding.length).toBeGreaterThan(0);
    for (const candidate of funding) {
      // 500 grossed up past the 0.25% output fee and 1.5% slippage floor.
      // Sizing to 500 exactly lands short, and the remainder becomes another
      // swap; overfunding past this spends on something no task needs.
      expect(
        BigInt((candidate.input as { amountInRaw: string }).amountInRaw),
      ).toBe(510n);
      expect(candidate.purpose).toMatchObject({
        kind: "prerequisite",
        forTaskId: "t-buy",
      });
    }
  });

  it("resolves a DG shortfall by buying the DG, not by giving up", async () => {
    const sell = actionForTaskType("vendor_sell")!;
    jest
      .spyOn(sell, "analyze")
      .mockResolvedValue(analysisWithDeficit("500", "DG") as never);
    upRequiredForDg.mockResolvedValue(400n);
    const buy = actionByName("p2e_vendor_buy")!;
    jest.spyOn(buy, "analyze").mockResolvedValue(readyAnalysis() as never);

    const observation = await observeCandidates({
      wallet,
      config,
      tasks: [sellTask],
    });

    const prep = observation.candidates.filter(
      (candidate) => candidate.purpose.kind === "prerequisite",
    );
    expect(prep.map((candidate) => candidate.actionName)).toEqual([
      "p2e_vendor_buy",
    ]);
    expect(prep[0]!.input).toMatchObject({ amountRaw: "400" });
    expect(prep[0]!.purpose).toMatchObject({ forTaskId: "t-sell" });
  });

  it("funds the buy that a DG shortfall needs, one step further down", async () => {
    const sell = actionForTaskType("vendor_sell")!;
    jest
      .spyOn(sell, "analyze")
      .mockResolvedValue(analysisWithDeficit("500", "DG") as never);
    upRequiredForDg.mockResolvedValue(400n);
    const buy = actionByName("p2e_vendor_buy")!;
    jest
      .spyOn(buy, "analyze")
      .mockResolvedValue(analysisWithDeficit("400") as never);

    const observation = await observeCandidates({
      wallet,
      config,
      tasks: [sellTask],
    });

    const prep = observation.candidates.filter(
      (candidate) => candidate.purpose.kind === "prerequisite",
    );
    expect(prep.length).toBeGreaterThan(0);
    // USDC/ETH -> UP -> DG -> sell, without the planner knowing any of it.
    for (const candidate of prep) {
      expect(candidate.actionName).toBe("p2e_uniswap_swap");
      expect(candidate.purpose).toMatchObject({ forTaskId: "t-sell" });
    }
  });

  it("offers a light-up for the fuel a level-up is short of", async () => {
    const levelUp = actionForTaskType("vendor_level_up")!;
    jest
      .spyOn(levelUp, "analyze")
      .mockResolvedValue(analysisShortOfFuel("7") as never);
    const lightUp = actionByName("p2e_vendor_light_up")!;
    jest.spyOn(lightUp, "analyze").mockResolvedValue(readyAnalysis() as never);

    const observation = await observeCandidates({
      wallet,
      config,
      tasks: [levelUpTask],
    });

    // The light-up is preparation here, never a completion of the level-up.
    expect(observation.candidates).toHaveLength(1);
    expect(observation.candidates[0]).toMatchObject({
      actionName: "p2e_vendor_light_up",
      purpose: { kind: "prerequisite", forTaskId: "t-level" },
    });
  });

  it("offers a qualifying buy for the points a level-up is short of", async () => {
    const levelUp = actionForTaskType("vendor_level_up")!;
    jest
      .spyOn(levelUp, "analyze")
      .mockResolvedValue(analysisShortOfPoints("7") as never);
    const buy = actionByName("p2e_vendor_buy")!;
    jest.spyOn(buy, "analyze").mockResolvedValue(readyAnalysis() as never);

    const observation = await observeCandidates({
      wallet,
      config,
      tasks: [levelUpTask],
    });

    expect(observation.candidates[0]).toMatchObject({
      actionName: "p2e_vendor_buy",
      input: { amountRaw: "1000" },
      purpose: { kind: "prerequisite", forTaskId: "t-level" },
    });
  });

  it("keeps a gas reserve rather than spending the last of the ETH", async () => {
    readBalances.mockResolvedValue(holding(1, { ETH: NEED.ETH / 2n }));
    analyze.mockResolvedValue(analysisWithDeficit("500"));

    const observation = await observeCandidates({
      wallet,
      config,
      tasks: [buyTask],
    });

    // The reserve exceeds the balance, so no ETH route may be offered; a swap
    // that leaves nothing for gas strands every later task.
    expect(observation.candidates).toHaveLength(0);
    expect(
      observation.ownerBlockers.map((blocker) => blocker.message),
    ).toContain(
      "The agent can't cover the ETH this quest needs with what its wallet holds.",
    );
  });

  it("offers no funding route it cannot actually afford", async () => {
    readBalances.mockResolvedValue({ ETH: 0n, USDC: 0n, UP: 0n, DG: 0n });
    analyze.mockResolvedValue(analysisWithDeficit("500"));

    const observation = await observeCandidates({
      wallet,
      config,
      tasks: [buyTask],
    });

    expect(observation.candidates).toEqual([]);
    expect(observation.ownerBlockers.map((blocker) => blocker.message)).toEqual(
      [
        "The agent can't cover the UP this quest needs with what its wallet holds.",
        "The agent can't cover the USDC this quest needs with what its wallet holds.",
        "The agent can't cover the ETH this quest needs with what its wallet holds.",
      ],
    );
  });

  describe("keeping ETH and USDC for the run", () => {
    beforeEach(() => {
      analyze.mockResolvedValue(readyAnalysis());
    });

    const swapsOf = (candidates: ActionCandidate[]) =>
      candidates.filter(
        (candidate) => candidate.actionName === "p2e_uniswap_swap",
      );

    it("swaps spare UP for the USDC the run is short of", async () => {
      readBalances.mockResolvedValue(
        holding(1, { USDC: NEED.USDC - 5_000n, UP: 1_000_000n }),
      );

      const observation = await observeCandidates({
        wallet,
        config,
        tasks: [buyTask],
      });

      const [swap] = swapsOf(observation.candidates);
      expect(swap).toMatchObject({
        input: { pair: "UP_USDC", direction: "A_TO_B" },
        purpose: { kind: "prerequisite", forTaskId: "t-buy" },
      });
      const amountIn = BigInt(
        (swap!.input as { amountInRaw: string }).amountInRaw,
      );
      expect(amountIn).toBeGreaterThanOrEqual(5_000n);
      expect(amountIn).toBeLessThan(6_000n);
      expect(observation.ownerBlockers).toEqual([]);
    });

    it("swaps spare UP for the ETH the run is short of", async () => {
      readBalances.mockResolvedValue(
        holding(1, { ETH: NEED.ETH - 1_000n, UP: 1_000_000n }),
      );

      const observation = await observeCandidates({
        wallet,
        config,
        tasks: [buyTask],
      });

      expect(swapsOf(observation.candidates)).toEqual([
        expect.objectContaining({
          input: expect.objectContaining({
            pair: "ETH_UP",
            direction: "B_TO_A",
          }),
        }),
      ]);
    });

    it("sells DG for the UP that swap needs when the wallet holds none", async () => {
      readBalances.mockResolvedValue(
        holding(1, { USDC: NEED.USDC - 100n, DG: 1000n }),
      );
      readVendorSaleState.mockResolvedValue(saleState());
      jest
        .spyOn(actionByName("p2e_vendor_sell")!, "analyze")
        .mockResolvedValue(readyAnalysis() as never);

      const observation = await observeCandidates({
        wallet,
        config,
        tasks: [buyTask],
      });

      expect(observation.candidates).toContainEqual(
        expect.objectContaining({
          actionName: "p2e_vendor_sell",
          purpose: expect.objectContaining({ forTaskId: "t-buy" }),
        }),
      );
      expect(observation.ownerBlockers).toEqual([]);
    });

    it("funds that UP from the other spare asset, never from the one it is short of", async () => {
      analyze.mockResolvedValue(analysisWithDeficit("500"));
      readBalances.mockResolvedValue(
        holding(1, { ETH: ONE_ETH, USDC: NEED.USDC - 100n }),
      );

      const observation = await observeCandidates({
        wallet,
        config,
        tasks: [buyTask],
      });

      const pairs = swapsOf(observation.candidates).map(
        (candidate) => candidate.input as { pair: string; direction: string },
      );
      expect(pairs).toContainEqual(
        expect.objectContaining({ pair: "ETH_UP", direction: "A_TO_B" }),
      );
      expect(pairs).not.toContainEqual(
        expect.objectContaining({ pair: "UP_USDC", direction: "B_TO_A" }),
      );
    });

    it("asks the owner when nothing can cover the shortfall", async () => {
      readBalances.mockResolvedValue(holding(1, { USDC: NEED.USDC - 5_000n }));

      const observation = await observeCandidates({
        wallet,
        config,
        tasks: [buyTask],
      });

      expect(swapsOf(observation.candidates)).toEqual([]);
      expect(observation.ownerBlockers).toEqual([
        expect.objectContaining({
          taskId: "t-buy",
          code: "OWNER_PREREQUISITE_UNAVAILABLE",
          message:
            "The agent can't cover the USDC this quest needs with what its wallet holds.",
          deficits: [expect.objectContaining({ asset: "USDC", raw: "5000" })],
        }),
      ]);
    });

    describe("when a task is itself short of USDC", () => {
      const shortOfUsdc = (deficitRaw: string) => ({
        ...analysisWithDeficit(deficitRaw),
        requirements: [
          {
            reference: {
              kind: "asset",
              asset: "USDC",
              requiredRaw: "200000",
              deficitRaw,
            },
            deficit: {
              asset: "USDC",
              tokenAddress: null,
              decimals: 6,
              raw: deficitRaw,
              formatted: "0",
            },
          },
        ],
        blockers: [
          {
            code: "INSUFFICIENT_BALANCE",
            message: "short",
            resolution: "agent",
          },
        ],
      });

      it("swaps UP for it once, with no separate blocker for the task", async () => {
        analyze.mockResolvedValue(shortOfUsdc("150000"));
        readBalances.mockResolvedValue(
          holding(1, { USDC: 50_000n, UP: 10n ** 24n }),
        );

        const observation = await observeCandidates({
          wallet,
          config,
          tasks: [buyTask],
        });

        expect(swapsOf(observation.candidates)).toEqual([
          expect.objectContaining({
            input: expect.objectContaining({
              pair: "UP_USDC",
              direction: "A_TO_B",
            }),
          }),
        ]);
        expect(observation.ownerBlockers).toEqual([]);
      });

      it("raises one blocker, not two, when nothing can cover it", async () => {
        analyze.mockResolvedValue(shortOfUsdc("150000"));
        readBalances.mockResolvedValue(holding(1, { USDC: 50_000n }));

        const observation = await observeCandidates({
          wallet,
          config,
          tasks: [buyTask],
        });

        expect(observation.ownerBlockers).toEqual([
          expect.objectContaining({
            message:
              "The agent can't cover the USDC this quest needs with what its wallet holds.",
          }),
        ]);
      });
    });

    it("ranks the swap that restores USDC ahead of quest tasks, so the next task cannot spend it first", async () => {
      readBalances.mockResolvedValue(
        holding(1, { ETH: ONE_ETH, USDC: NEED.USDC - 5_000n, UP: 1_000_000n }),
      );

      const observation = await observeCandidates({
        wallet,
        config,
        tasks: [buyTask],
      });

      expect(
        observation.candidates.map((c) => [c.rank, c.purpose.kind]),
      ).toEqual([
        [1, "prerequisite"],
        [2, "quest_task"],
      ]);
    });

    it("ranks the UP swap that restores USDC ahead of quest tasks when no other asset can cover it", async () => {
      readBalances.mockResolvedValue(
        holding(1, { USDC: NEED.USDC - 5_000n, UP: 1_000_000n }),
      );

      const observation = await observeCandidates({
        wallet,
        config,
        tasks: [buyTask],
      });

      expect(
        observation.candidates.map((c) => [
          c.rank,
          c.purpose.kind,
          (c.input as { pair?: string }).pair,
        ]),
      ).toEqual([
        [1, "prerequisite", "UP_USDC"],
        [2, "quest_task", undefined],
      ]);
    });

    describe("when the owner's policy sets a larger ETH reserve", () => {
      const policyConfig = {
        ...config,
        minNativeReserveRaw: "2000000000000000",
      } as unknown as RunnerConfig;

      it("does not ask the run to restore the whole reserve", async () => {
        readBalances.mockResolvedValue(
          holding(1, {
            ETH: 300_000_000_000_000n,
            USDC: 20_000_000n,
            UP: 10n ** 24n,
          }),
        );

        const observation = await observeCandidates({
          wallet,
          config: policyConfig,
          tasks: [buyTask],
        });

        expect(swapsOf(observation.candidates)).toEqual([]);
        expect(observation.ownerBlockers).toEqual([]);
      });

      it("still never spends ETH below that reserve to fund UP", async () => {
        analyze.mockResolvedValue(analysisWithDeficit("500"));
        readBalances.mockResolvedValue(
          holding(1, { ETH: 300_000_000_000_000n }),
        );

        const observation = await observeCandidates({
          wallet,
          config: policyConfig,
          tasks: [buyTask],
        });

        expect(swapsOf(observation.candidates)).toEqual([]);
      });
    });

    it("needs less as tasks settle, so it never swaps again for money already spent", async () => {
      readBalances.mockResolvedValue(holding(1));

      const observation = await observeCandidates({
        wallet,
        config,
        tasks: [buyTask, sellTask, levelUpTask],
        settledTaskIds: new Set([sellTask.id, levelUpTask.id]),
      });

      expect(swapsOf(observation.candidates)).toEqual([]);
      expect(observation.ownerBlockers).toEqual([]);
    });

    it("does not spend the USDC the run still needs to fund UP", async () => {
      analyze.mockResolvedValue(analysisWithDeficit("500"));
      readBalances.mockResolvedValue(holding(1, { USDC: NEED.USDC + 50n }));

      const observation = await observeCandidates({
        wallet,
        config,
        tasks: [buyTask],
      });

      expect(swapsOf(observation.candidates)).toEqual([]);
    });

    describe("converting ETH and USDC directly", () => {
      const TEN_USDC = 10_000_000n;
      const usdcNeed = operatingNeeds(config, { ETH: 0n, USDC: TEN_USDC }, 1);
      const spendsTenUsdc = actionAnalysisSchema.parse({
        ...readyAnalysis(),
        requirements: [
          {
            reference: {
              kind: "asset",
              asset: "USDC",
              requiredRaw: TEN_USDC.toString(),
              deficitRaw: "0",
            },
          },
        ],
      });
      // The wallet holds none, so the whole need is the shortfall.
      const shortfall = usdcNeed.need.USDC;
      const ethWorth = (usdc: bigint) => (usdc * 10n ** 9n) / 3n;
      const usdcOut = (wei: bigint) => (wei * 3n) / 10n ** 9n;
      const pctOf = (amount: bigint, percent: bigint) =>
        (amount * percent) / 100n;
      const swapInput = (candidate: ActionCandidate) =>
        candidate.input as {
          pair: string;
          direction: string;
          amountInRaw: string;
        };

      beforeEach(() => {
        analyze.mockResolvedValue(spendsTenUsdc);
      });

      it("converts the shortfall plus 5% and leaves the rest of the spare ETH alone", async () => {
        const spare = 20_000_000_000_000_000n;
        readBalances.mockResolvedValue(
          holding(1, {
            ETH: usdcNeed.keep.ETH + spare,
            USDC: 0n,
            UP: 10n ** 24n,
          }),
        );

        const observation = await observeCandidates({
          wallet,
          config,
          tasks: [buyTask],
        });

        const swaps = swapsOf(observation.candidates);
        expect(swaps).toHaveLength(1);
        expect(swapInput(swaps[0]!)).toMatchObject({
          pair: "ETH_USDC",
          direction: "A_TO_B",
        });
        const amountIn = BigInt(swapInput(swaps[0]!).amountInRaw);
        expect(usdcOut(amountIn)).toBeGreaterThanOrEqual(
          pctOf(shortfall, 105n),
        );
        expect(usdcOut(amountIn)).toBeLessThan(pctOf(shortfall, 106n));
        expect(amountIn).toBeLessThan(spare / 4n);
        expect(observation.ownerBlockers).toEqual([]);
      });

      it("settles for the bare shortfall when the spare cannot cover the buffer", async () => {
        const spare = ethWorth(pctOf(shortfall, 103n));
        readBalances.mockResolvedValue(
          holding(1, { ETH: usdcNeed.keep.ETH + spare, USDC: 0n }),
        );

        const observation = await observeCandidates({
          wallet,
          config,
          tasks: [buyTask],
        });

        const [swap] = swapsOf(observation.candidates);
        const amountIn = BigInt(swapInput(swap!).amountInRaw);
        const received = usdcOut(amountIn);
        const feeBips = BigInt(FEE_CONFIG.feeBips);
        const slippageBps = BigInt(DEFAULT_SLIPPAGE_BPS);
        const guaranteed =
          (received * (10_000n - feeBips) * (10_000n - slippageBps)) /
          100_000_000n;
        expect(swapInput(swap!)).toMatchObject({ pair: "ETH_USDC" });
        expect(amountIn).toBeLessThanOrEqual(spare);
        expect(guaranteed).toBeGreaterThanOrEqual(shortfall);
        expect(received).toBeLessThan(pctOf(shortfall, 105n));
      });

      it("sizes the swap in a few quotes however large the spare balance is", async () => {
        readBalances.mockResolvedValue(
          holding(1, {
            ETH: usdcNeed.keep.ETH + 10_000n * ONE_ETH,
            USDC: 0n,
          }),
        );

        const observation = await observeCandidates({
          wallet,
          config,
          tasks: [buyTask],
        });

        const [swap] = swapsOf(observation.candidates);
        const received = usdcOut(BigInt(swapInput(swap!).amountInRaw));
        expect(received).toBeGreaterThanOrEqual(pctOf(shortfall, 105n));
        expect(received).toBeLessThan(pctOf(shortfall, 106n));
        expect(quoteSwapRoute.mock.calls.length).toBeLessThan(30);
      });

      it("never converts part of the gap: it uses UP when the spare falls short", async () => {
        readBalances.mockResolvedValue(
          holding(1, {
            ETH: usdcNeed.keep.ETH + ethWorth(pctOf(shortfall, 50n)),
            USDC: 0n,
            UP: 10n ** 24n,
          }),
        );

        const observation = await observeCandidates({
          wallet,
          config,
          tasks: [buyTask],
        });

        const swaps = swapsOf(observation.candidates).map(swapInput);
        expect(swaps).toEqual([
          expect.objectContaining({ pair: "UP_USDC", direction: "A_TO_B" }),
        ]);
      });

      it("never dips below the ETH the run keeps back", async () => {
        const policyConfig = {
          ...config,
          minNativeReserveRaw: "2000000000000000",
        } as unknown as RunnerConfig;
        readBalances.mockResolvedValue(
          holding(1, { ETH: 1_500_000_000_000_000n, USDC: 0n }),
        );

        const observation = await observeCandidates({
          wallet,
          config: policyConfig,
          tasks: [buyTask],
        });

        expect(swapsOf(observation.candidates)).toEqual([]);
      });

      it("converts spare USDC into the ETH the run is short of, sized to that shortfall", async () => {
        analyze.mockResolvedValue(readyAnalysis());
        readBalances.mockResolvedValue(
          holding(1, {
            ETH: 0n,
            USDC: NEED.USDC + 20_000_000n,
            UP: 10n ** 24n,
          }),
        );

        const observation = await observeCandidates({
          wallet,
          config,
          tasks: [buyTask],
        });

        const swaps = swapsOf(observation.candidates);
        expect(swaps).toHaveLength(1);
        expect(swapInput(swaps[0]!)).toMatchObject({
          pair: "ETH_USDC",
          direction: "B_TO_A",
        });
        const amountIn = BigInt(swapInput(swaps[0]!).amountInRaw);
        const received = ethWorth(amountIn);
        expect(received).toBeGreaterThanOrEqual(pctOf(NEED.ETH, 105n));
        expect(received).toBeLessThan(pctOf(NEED.ETH, 106n));
        expect(amountIn).toBeLessThan(20_000n);
      });

      it("uses UP once the direct swap has been rejected", async () => {
        readBalances.mockResolvedValue(
          holding(1, {
            ETH: usdcNeed.keep.ETH + 20_000_000_000_000_000n,
            USDC: 0n,
            UP: 10n ** 24n,
          }),
        );
        const first = await observeCandidates({
          wallet,
          config,
          tasks: [buyTask],
        });
        const direct = swapsOf(first.candidates)[0]!;
        expect(swapInput(direct).pair).toBe("ETH_USDC");

        const second = await observeCandidates({
          wallet,
          config,
          tasks: [buyTask],
          rejectedCandidateIds: new Set([direct.candidateId]),
        });

        expect(swapsOf(second.candidates).map(swapInput)).toEqual([
          expect.objectContaining({ pair: "UP_USDC", direction: "A_TO_B" }),
        ]);
      });

      it("uses UP when the direct quote cannot be read", async () => {
        readBalances.mockResolvedValue(
          holding(1, {
            ETH: usdcNeed.keep.ETH + 20_000_000_000_000_000n,
            USDC: 0n,
            UP: 10n ** 24n,
          }),
        );
        quoteSwapRoute.mockImplementation(
          async (
            _client: unknown,
            route: { pair: string },
            amountIn: bigint,
          ) => {
            if (route.pair === "ETH_USDC") throw new Error("quoter reverted");
            return amountIn;
          },
        );

        const observation = await observeCandidates({
          wallet,
          config,
          tasks: [buyTask],
        });

        expect(swapsOf(observation.candidates).map(swapInput)).toEqual([
          expect.objectContaining({ pair: "UP_USDC", direction: "A_TO_B" }),
        ]);
      });
    });
  });

  describe("funding UP by swapping", () => {
    beforeEach(() => {
      analyze.mockResolvedValue(analysisWithDeficit("500"));
    });

    it("spends the spare ETH and lets USDC cover the rest when neither covers it alone", async () => {
      readBalances.mockResolvedValue({
        ETH: NEED.ETH + 300n,
        USDC: NEED.USDC + 300n,
        UP: 0n,
        DG: 0n,
      });

      const observation = await observeCandidates({
        wallet,
        config,
        tasks: [buyTask],
      });

      expect(observation.ownerBlockers).toEqual([]);
      expect(observation.candidates).toHaveLength(1);
      expect(observation.candidates[0]).toMatchObject({
        actionName: "p2e_uniswap_swap",
        input: { pair: "ETH_UP", direction: "A_TO_B", amountInRaw: "300" },
        purpose: { kind: "prerequisite", forTaskId: "t-buy" },
      });
    });

    it("offers nothing when the ETH and USDC together still fall short", async () => {
      readBalances.mockResolvedValue({
        ETH: NEED.ETH + 300n,
        USDC: NEED.USDC + 100n,
        UP: 0n,
        DG: 0n,
      });

      const observation = await observeCandidates({
        wallet,
        config,
        tasks: [buyTask],
      });

      expect(observation.candidates).toEqual([]);
      expect(observation.ownerBlockers).toEqual([
        expect.objectContaining({ code: "OWNER_PREREQUISITE_UNAVAILABLE" }),
      ]);
    });

    it("keeps a single source when it covers the shortfall alone", async () => {
      readBalances.mockResolvedValue({
        ETH: NEED.ETH + 300n,
        USDC: 20_000_000n,
        UP: 0n,
        DG: 0n,
      });

      const observation = await observeCandidates({
        wallet,
        config,
        tasks: [buyTask],
      });

      expect(observation.candidates).toHaveLength(1);
      expect(observation.candidates[0]).toMatchObject({
        input: { pair: "UP_USDC", direction: "B_TO_A" },
      });
    });
  });

  describe("funding UP by selling DG", () => {
    beforeEach(() => {
      readBalances.mockResolvedValue(holding(1, { DG: 1000n }));
      analyze.mockResolvedValue(analysisWithDeficit("500"));
      readVendorSaleState.mockResolvedValue(saleState());
      const sell = actionByName("p2e_vendor_sell")!;
      jest.spyOn(sell, "analyze").mockResolvedValue(readyAnalysis() as never);
    });

    it("sells the DG it holds when no swap can cover the UP", async () => {
      const observation = await observeCandidates({
        wallet,
        config,
        tasks: [buyTask],
      });

      expect(observation.ownerBlockers).toEqual([]);
      expect(observation.candidates).toHaveLength(1);
      expect(observation.candidates[0]).toMatchObject({
        actionName: "p2e_vendor_sell",
        input: { amountRaw: "500" },
        purpose: { kind: "prerequisite", forTaskId: "t-buy" },
      });
    });

    it("sells spare DG before it spends any ETH or USDC", async () => {
      readBalances.mockResolvedValue({
        ETH: ONE_ETH,
        USDC: 20_000_000n,
        UP: 0n,
        DG: 1000n,
      });

      const observation = await observeCandidates({
        wallet,
        config,
        tasks: [buyTask],
      });

      expect(observation.candidates).toHaveLength(1);
      expect(observation.candidates[0]).toMatchObject({
        actionName: "p2e_vendor_sell",
        input: { amountRaw: "500" },
      });
    });

    it("sells the vendor's minimum for a small shortfall rather than spend ETH or USDC", async () => {
      readBalances.mockResolvedValue({
        ETH: ONE_ETH,
        USDC: 20_000_000n,
        UP: 0n,
        DG: 1000n,
      });
      analyze.mockResolvedValue(analysisWithDeficit("4"));

      const observation = await observeCandidates({
        wallet,
        config,
        tasks: [buyTask],
      });

      expect(observation.candidates).toHaveLength(1);
      expect(observation.candidates[0]).toMatchObject({
        actionName: "p2e_vendor_sell",
        input: { amountRaw: "10" },
      });
    });

    it("still sells the minimum for a small shortfall when nothing else can cover it", async () => {
      analyze.mockResolvedValue(analysisWithDeficit("4"));

      const observation = await observeCandidates({
        wallet,
        config,
        tasks: [buyTask],
      });

      expect(observation.ownerBlockers).toEqual([]);
      expect(observation.candidates).toHaveLength(1);
      expect(observation.candidates[0]).toMatchObject({
        actionName: "p2e_vendor_sell",
        input: { amountRaw: "10" },
      });
    });

    it("swaps instead when the vendor cannot be read", async () => {
      readBalances.mockResolvedValue({
        ETH: ONE_ETH,
        USDC: 20_000_000n,
        UP: 0n,
        DG: 1000n,
      });
      readVendorSaleState.mockRejectedValue(new Error("rpc down"));

      const observation = await observeCandidates({
        wallet,
        config,
        tasks: [buyTask],
      });

      expect(observation.candidates.length).toBeGreaterThan(0);
      for (const candidate of observation.candidates) {
        expect(candidate.actionName).toBe("p2e_uniswap_swap");
      }
    });

    it("sells what the daily limit allows and leaves the rest to a swap", async () => {
      readBalances.mockResolvedValue({
        ETH: ONE_ETH,
        USDC: 20_000_000n,
        UP: 0n,
        DG: 1000n,
      });
      const partway = saleState();
      partway.vendor.user.dailySoldAmount = 700n;
      readVendorSaleState.mockResolvedValue(partway);

      const observation = await observeCandidates({
        wallet,
        config,
        tasks: [buyTask],
      });

      expect(observation.ownerBlockers).toEqual([]);
      expect(observation.candidates).toHaveLength(1);
      expect(observation.candidates[0]).toMatchObject({
        actionName: "p2e_vendor_sell",
        input: { amountRaw: "300" },
      });
    });

    it("swaps alone when the daily limit is used up and a swap can cover the UP", async () => {
      readBalances.mockResolvedValue({
        ETH: ONE_ETH,
        USDC: 20_000_000n,
        UP: 0n,
        DG: 1000n,
      });
      const spent = saleState();
      spent.vendor.user.dailySoldAmount = 1000n;
      readVendorSaleState.mockResolvedValue(spent);

      const observation = await observeCandidates({
        wallet,
        config,
        tasks: [buyTask],
      });

      expect(observation.ownerBlockers).toEqual([]);
      expect(observation.candidates.length).toBeGreaterThan(0);
      for (const candidate of observation.candidates) {
        expect(candidate.actionName).toBe("p2e_uniswap_swap");
      }
    });

    it("keeps the DG the quest's own tasks still need", async () => {
      readBalances.mockResolvedValue(holding(2, { DG: 1000n }));
      jest
        .spyOn(actionForTaskType("vendor_sell")!, "analyze")
        .mockResolvedValue(readyAnalysisNeedingDg("1000") as never);

      const observation = await observeCandidates({
        wallet,
        config,
        tasks: [buyTask, sellTask],
      });

      expect(
        observation.candidates.filter(
          (candidate) => candidate.actionName === "p2e_vendor_sell",
        ),
      ).toHaveLength(1);
      expect(observation.candidates[0]).toMatchObject({
        purpose: { kind: "quest_task", taskId: "t-sell" },
      });
      expect(observation.ownerBlockers).toEqual([
        expect.objectContaining({
          taskId: "t-buy",
          code: "OWNER_PREREQUISITE_UNAVAILABLE",
        }),
      ]);
    });

    it("sells the DG a quest task needs when the task being funded hands it back", async () => {
      readBalances.mockResolvedValue(holding(2, { DG: 1000n }));
      jest
        .spyOn(actionForTaskType("vendor_sell")!, "analyze")
        .mockResolvedValue(readyAnalysisNeedingDg("1000") as never);
      analyze.mockResolvedValue({
        ...analysisWithDeficit("500"),
        effects: [
          {
            kind: "asset",
            asset: assetAmount("DG", 900n, 18, null),
            estimatedChangeRaw: "900",
          },
        ],
      });

      const observation = await observeCandidates({
        wallet,
        config,
        tasks: [buyTask, sellTask],
      });

      expect(observation.ownerBlockers).toEqual([]);
      expect(observation.candidates).toContainEqual(
        expect.objectContaining({
          actionName: "p2e_vendor_sell",
          input: { amountRaw: "500" },
          purpose: expect.objectContaining({
            kind: "prerequisite",
            forTaskId: "t-buy",
          }),
        }),
      );
    });

    it("does not start a sale the daily limit would cut short when nothing else can finish it", async () => {
      const limited = saleState();
      limited.vendor.user.dailySoldAmount = 990n;
      readVendorSaleState.mockResolvedValue(limited);

      const observation = await observeCandidates({
        wallet,
        config,
        tasks: [buyTask],
      });

      expect(observation.candidates).toEqual([]);
      expect(observation.ownerBlockers).toEqual([]);
      expect(observation.timeBlockers).toEqual([
        {
          taskId: "t-buy",
          code: "VENDOR_SALE_LIMIT_REACHED",
          message:
            "This needs 0 UP and the wallet holds 0. There is no spare ETH or USDC to swap toward the 0 UP gap. The rest needs a DG sale, and the vendor's daily sale limit resets at 1 Jan, 00:16 UTC.",
          facts: {
            asset: "UP",
            required: "0.000000000000001",
            held: "0.0000000000000005",
            shortfall: "0.0000000000000005",
            spareEthAndUsdcBuy: "0",
            saleLimitResetsAt: "1970-01-01T00:16:42.000Z",
            saleLimitResetsAtLocal: "1 Jan, 00:16 UTC",
          },
        },
      ]);
    });

    it.each([
      ["what the spare ETH would buy toward the gap", false],
      ["no swap figure when the spare ETH cannot be quoted", true],
    ])("reports %s", async (_label, quoteFails) => {
      readBalances.mockResolvedValue(
        holding(1, { DG: 1000n, ETH: NEED.ETH + 300n }),
      );
      if (quoteFails)
        quoteSwapRoute.mockRejectedValue(new Error("quoter reverted"));
      const limited = saleState();
      limited.vendor.user.dailySoldAmount = 990n;
      readVendorSaleState.mockResolvedValue(limited);

      const observation = await observeCandidates({
        wallet,
        config,
        tasks: [buyTask],
      });

      const facts = observation.timeBlockers?.[0]?.facts;
      expect(facts).toBeDefined();
      if (quoteFails) {
        expect(facts?.spareEthAndUsdcBuy).toBeUndefined();
        expect(observation.timeBlockers?.[0]?.message).not.toContain(
          "Swapping",
        );
      } else {
        const bought = BigInt(
          Math.round(Number(facts!.spareEthAndUsdcBuy) * 1e18),
        );
        expect(bought).toBeGreaterThan(0n);
        expect(bought).toBeLessThan(500n);
      }
    });

    it("gives the sale-limit reset time in the owner's time zone", async () => {
      const limited = saleState();
      limited.vendor.user.dailySoldAmount = 990n;
      readVendorSaleState.mockResolvedValue(limited);

      const observation = await observeCandidates({
        wallet,
        config: { ...config, ownerTimeZone: "Africa/Lagos" },
        tasks: [buyTask],
      });

      expect(observation.timeBlockers?.[0]?.message).toContain(
        "resets at 1 Jan, 01:16",
      );
      expect(observation.timeBlockers?.[0]?.facts).toMatchObject({
        saleLimitResetsAt: "1970-01-01T00:16:42.000Z",
        saleLimitResetsAtLocal: expect.stringContaining("1 Jan, 01:16"),
      });
    });

    it("waits on one task's sale limit while another task still runs", async () => {
      readBalances.mockResolvedValue(holding(2, { DG: 1000n }));
      const limited = saleState();
      limited.vendor.user.dailySoldAmount = 990n;
      readVendorSaleState.mockResolvedValue(limited);

      const observation = await observeCandidates({
        wallet,
        config,
        tasks: [buyTask, sellTask],
      });

      expect(observation.candidates).toEqual([
        expect.objectContaining({
          purpose: { kind: "quest_task", taskId: "t-sell" },
        }),
      ]);
      expect(observation.timeBlockers).toEqual([
        expect.objectContaining({
          taskId: "t-buy",
          code: "VENDOR_SALE_LIMIT_REACHED",
        }),
      ]);
      expect(observation.ownerBlockers).toEqual([]);
    });

    it("sells what the limit allows, then lets ETH and USDC together cover the rest", async () => {
      readBalances.mockResolvedValue({
        ETH: NEED.ETH + 100n,
        USDC: NEED.USDC + 150n,
        UP: 0n,
        DG: 1000n,
      });
      const partway = saleState();
      partway.vendor.user.dailySoldAmount = 700n;
      readVendorSaleState.mockResolvedValue(partway);

      const observation = await observeCandidates({
        wallet,
        config,
        tasks: [buyTask],
      });

      expect(observation.ownerBlockers).toEqual([]);
      expect(observation.candidates).toHaveLength(1);
      expect(observation.candidates[0]).toMatchObject({
        actionName: "p2e_vendor_sell",
        input: { amountRaw: "300" },
      });
    });

    it("falls back to swaps once the sale has been rejected", async () => {
      readBalances.mockResolvedValue({
        ETH: ONE_ETH,
        USDC: 20_000_000n,
        UP: 0n,
        DG: 1000n,
      });
      const first = await observeCandidates({
        wallet,
        config,
        tasks: [buyTask],
      });
      const sale = first.candidates[0]!;
      expect(sale.actionName).toBe("p2e_vendor_sell");

      const second = await observeCandidates({
        wallet,
        config,
        tasks: [buyTask],
        rejectedCandidateIds: new Set([sale.candidateId]),
      });

      expect(second.candidates.length).toBeGreaterThan(0);
      for (const candidate of second.candidates) {
        expect(candidate.actionName).toBe("p2e_uniswap_swap");
      }
    });

    it("names the reset only when waiting for it would let the sale finish", async () => {
      const thin = saleState();
      thin.vendor.liquidity = 100n;
      readVendorSaleState.mockResolvedValue(thin);

      const observation = await observeCandidates({
        wallet,
        config,
        tasks: [buyTask],
      });

      expect(observation.candidates).toEqual([]);
      expect(observation.ownerBlockers).toEqual([
        expect.objectContaining({ code: "OWNER_PREREQUISITE_UNAVAILABLE" }),
      ]);
    });

    it("names no reset when the window has already rolled over", async () => {
      const rolled = saleState();
      rolled.timestamp = 5000n;
      rolled.vendor.user.dailySoldAmount = 990n;
      readVendorSaleState.mockResolvedValue(rolled);

      const observation = await observeCandidates({
        wallet,
        config,
        tasks: [buyTask],
      });

      expect(observation.candidates).toHaveLength(1);
      expect(observation.candidates[0]).toMatchObject({
        actionName: "p2e_vendor_sell",
        input: { amountRaw: "500" },
      });
      expect(observation.ownerBlockers).toEqual([]);
    });

    it("gives up cleanly when the vendor cannot be read", async () => {
      readVendorSaleState.mockRejectedValue(new Error("rpc down"));

      const observation = await observeCandidates({
        wallet,
        config,
        tasks: [buyTask],
      });

      expect(observation.candidates).toEqual([]);
      expect(observation.ownerBlockers).toEqual([
        expect.objectContaining({ code: "OWNER_PREREQUISITE_UNAVAILABLE" }),
      ]);
    });
  });

  it("routes an owner-resolvable blocker to the owner, not to a candidate", async () => {
    analyze.mockResolvedValue({
      ...readyAnalysis(),
      executableNow: false,
      blockers: [
        {
          code: "AGENT_WALLET_NOT_KEYHOLDER",
          message: "needs a key",
          resolution: "owner",
        },
      ],
    });

    const observation = await observeCandidates({
      wallet,
      config,
      tasks: [buyTask],
    });

    expect(observation.candidates).toEqual([]);
    expect(observation.ownerBlockers).toEqual([
      {
        taskId: "t-buy",
        code: "AGENT_WALLET_NOT_KEYHOLDER",
        message: "needs a key",
      },
    ]);
  });

  it("reports a paused vendor as a time blocker, not owner or fatal work", async () => {
    analyze.mockResolvedValue({
      ...readyAnalysis(),
      executableNow: false,
      blockers: [
        {
          code: "VENDOR_PAUSED",
          message: "The vendor is paused.",
          resolution: "time",
        },
      ],
    });

    const observation = await observeCandidates({
      wallet,
      config,
      tasks: [buyTask],
    });

    expect(observation.candidates).toEqual([]);
    expect(observation.ownerBlockers).toEqual([]);
    expect(observation.fatalBlockers).toEqual([]);
    expect(observation.timeBlockers).toEqual([
      {
        taskId: "t-buy",
        code: "VENDOR_PAUSED",
        message: "The vendor is paused.",
      },
    ]);
  });

  it("treats a task type it cannot perform as owner work", async () => {
    const observation = await observeCandidates({
      wallet,
      config,
      tasks: [
        {
          id: "t-x",
          title: "Upload proof",
          taskType: "proof_upload",
          taskConfig: {},
        },
      ],
    });

    expect(observation.ownerBlockers[0]).toMatchObject({
      taskId: "t-x",
      code: "OWNER_ACTION_REQUIRED",
    });
  });

  it("reports a misconfigured task as fatal rather than guessing", async () => {
    const observation = await observeCandidates({
      wallet,
      config,
      tasks: [
        {
          id: "t-bad",
          title: "Swap",
          taskType: "uniswap_swap",
          taskConfig: { pair: "DOGE_MOON" },
        },
      ],
    });

    expect(observation.fatalBlockers[0]).toMatchObject({
      taskId: "t-bad",
      code: "INVALID_TASK_CONFIG",
    });
    expect(observation.candidates).toEqual([]);
  });

  it("skips a task already settled, so it is never repeated", async () => {
    analyze.mockResolvedValue(readyAnalysis());

    const observation = await observeCandidates({
      wallet,
      config,
      tasks: [buyTask],
      settledTaskIds: new Set(["t-buy"]),
    });

    expect(observation.candidates).toEqual([]);
    expect(analyze).not.toHaveBeenCalled();
  });

  it("withholds a candidate that already failed to make progress", async () => {
    analyze.mockResolvedValue(readyAnalysis());
    const first = await observeCandidates({ wallet, config, tasks: [buyTask] });
    const rejected = first.candidates[0]!.candidateId;

    const second = await observeCandidates({
      wallet,
      config,
      tasks: [buyTask],
      rejectedCandidateIds: new Set([rejected]),
    });

    // Re-offering it is how a planner loops without the run advancing.
    expect(second.candidates).toEqual([]);
  });

  it("gives the same candidate the same id across observations of one state", async () => {
    analyze.mockResolvedValue(readyAnalysis());

    const first = await observeCandidates({ wallet, config, tasks: [buyTask] });
    const second = await observeCandidates({
      wallet,
      config,
      tasks: [buyTask],
    });

    expect(first.candidates[0]!.candidateId).toBe(
      second.candidates[0]!.candidateId,
    );
  });

  it("changes every candidate id when the observed state moves", async () => {
    analyze.mockResolvedValue(readyAnalysis());
    const before = await observeCandidates({
      wallet,
      config,
      tasks: [buyTask],
    });

    getBlockNumber.mockResolvedValue(101n);
    readBalances.mockResolvedValue({
      ETH: ONE_ETH,
      USDC: 1n,
      UP: 0n,
      DG: 0n,
    });
    const after = await observeCandidates({ wallet, config, tasks: [buyTask] });

    // The id binds to the state it was derived from, which is what makes a
    // stale selection detectable rather than silently executed.
    expect(after.candidates[0]!.candidateId).not.toBe(
      before.candidates[0]!.candidateId,
    );
    expect(after.stateVersion).not.toBe(before.stateVersion);
  });

  it("deduplicates identical candidates from two tasks", async () => {
    analyze.mockResolvedValue(analysisWithDeficit("500"));

    const observation = await observeCandidates({
      wallet,
      config,
      tasks: [buyTask, { ...buyTask, id: "t-buy" }],
    });

    const ids = observation.candidates.map((c) => c.candidateId);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("ranks quest tasks ahead of preparation work", async () => {
    analyze.mockImplementation(async (_ctx: unknown, _input: unknown) =>
      analysisWithDeficit("500"),
    );
    const swap = actionByName("p2e_uniswap_swap")!;
    jest.spyOn(swap, "analyze").mockResolvedValue(readyAnalysis() as never);

    const observation = await observeCandidates({
      wallet,
      config,
      tasks: [buyTask],
    });

    const ranks = observation.candidates.map((c) => c.rank);
    expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
  });
});

describe("executeCandidate", () => {
  function candidate(
    overrides: Partial<ActionCandidate> = {},
  ): ActionCandidate {
    return {
      candidateId: `cand_${"a".repeat(32)}`,
      actionName: "p2e_uniswap_swap",
      actionVersion: 2,
      purpose: { kind: "quest_task", taskId: "t1" },
      input: {
        pair: "ETH_UP",
        direction: "A_TO_B",
        amountInRaw: "1000",
      },
      analysis: readyAnalysis(),
      stateVersion: "s1",
      estimatedCostUsd: null,
      usefulEffects: 1,
      rank: 1,
      explanation: "go",
      expiresAt: null,
      ...overrides,
    } as ActionCandidate;
  }

  it("executes a candidate whose state still matches", async () => {
    execute.mockResolvedValue({
      status: "confirmed",
      txHash: `0x${"11".repeat(32)}`,
      approvals: [],
      blockNumber: "1",
    });

    const result = await executeCandidate({
      candidate: candidate(),
      expectedStateVersion: "s1",
      wallet,
      config,
    });

    expect(result.status).toBe("confirmed");
  });

  it("does not downgrade a failed transaction checkpoint into a retryable action result", async () => {
    execute.mockImplementation(async (context: ActionContext) => {
      await context.onTransactionPrepared?.({ approvals: [] });
      return {
        status: "confirmed",
        txHash: `0x${"11".repeat(32)}`,
        approvals: [],
        blockNumber: "1",
      };
    });

    await expect(
      executeCandidate({
        candidate: candidate(),
        expectedStateVersion: "s1",
        wallet,
        config,
        onTransactionPrepared: async () => {
          throw new Error("checkpoint unavailable");
        },
      }),
    ).rejects.toThrow("checkpoint unavailable");
  });

  it("refuses a candidate derived from older state", async () => {
    const result = await executeCandidate({
      candidate: candidate(),
      expectedStateVersion: "s2",
      wallet,
      config,
    });

    // Acting on a stale quote is the exact risk the state version exists for.
    expect(result).toMatchObject({
      status: "state_changed",
      code: "STALE_CANDIDATE",
    });
    expect(execute).not.toHaveBeenCalled();
  });

  describe("revalidation against live state", () => {
    function swapAnalysis(
      overrides: {
        minOut?: string;
        availableRaw?: string;
        blockers?: Array<{
          code: string;
          message: string;
          resolution: "agent";
        }>;
        effects?: "none";
      } = {},
    ) {
      const minOut = overrides.minOut ?? "80741";
      return actionAnalysisSchema.parse({
        executableNow: true,
        requirements: [
          {
            reference: {
              kind: "asset",
              asset: "UP",
              requiredRaw: "1000",
              deficitRaw: "0",
            },
            required: assetAmount("UP", 1000n, 18, null),
            available: assetAmount(
              "UP",
              BigInt(overrides.availableRaw ?? "5000"),
              18,
              null,
            ),
            deficit: assetAmount("UP", 0n, 18, null),
          },
        ],
        effects:
          overrides.effects === "none"
            ? []
            : [
                {
                  kind: "asset",
                  asset: assetAmount("USDC", BigInt(minOut), 6, null),
                  estimatedChangeRaw: minOut,
                },
              ],
        blockers: overrides.blockers ?? [],
        gasEstimateRaw: null,
        quote: {
          source: "rpc",
          blockNumber: "1",
          observedAt: new Date().toISOString(),
          expiresAt: null,
        },
      });
    }

    beforeEach(() => {
      execute.mockResolvedValue({
        status: "confirmed",
        txHash: `0x${"11".repeat(32)}`,
        approvals: [],
        blockNumber: "1",
      });
    });

    async function revalidate(current: ReturnType<typeof swapAnalysis>) {
      jest
        .spyOn(actionByName("p2e_uniswap_swap")!, "analyze")
        .mockResolvedValue(current as never);
      return executeCandidate({
        candidate: candidate({ analysis: swapAnalysis() }),
        expectedStateVersion: "s1",
        wallet,
        config,
      });
    }

    it.each([
      ["fell within the slippage tolerance", "80112"],
      ["improved", "90000"],
    ])(
      "executes when the quoted output %s between observation and execution",
      async (_case, minOut) => {
        await expect(
          revalidate(swapAnalysis({ minOut })),
        ).resolves.toMatchObject({ status: "confirmed" });
        expect(execute).toHaveBeenCalledTimes(1);
      },
    );

    it.each([
      [
        "the input balance changed",
        () => swapAnalysis({ availableRaw: "4000" }),
      ],
      [
        "a new blocker appeared",
        () =>
          swapAnalysis({
            blockers: [
              { code: "PAUSED", message: "Pool paused.", resolution: "agent" },
            ],
          }),
      ],
      [
        "an expected effect disappeared",
        () => swapAnalysis({ effects: "none" }),
      ],
      [
        "the quoted output fell beyond the slippage tolerance",
        () => swapAnalysis({ minOut: "79000" }),
      ],
    ])("refuses when %s", async (_reason, current) => {
      await expect(revalidate(current())).resolves.toMatchObject({
        status: "state_changed",
        code: "STALE_CANDIDATE",
      });
      expect(execute).not.toHaveBeenCalled();
    });
  });

  it("refuses a candidate whose quote has expired", async () => {
    const result = await executeCandidate({
      candidate: candidate({
        expiresAt: new Date(Date.now() - 1_000).toISOString(),
      }),
      expectedStateVersion: "s1",
      wallet,
      config,
    });

    expect(result).toMatchObject({
      status: "state_changed",
      code: "QUOTE_EXPIRED",
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("refuses a candidate built for a different version of the action", async () => {
    const result = await executeCandidate({
      candidate: candidate({ actionVersion: 1 }),
      expectedStateVersion: "s1",
      wallet,
      config,
    });

    expect(result).toMatchObject({
      status: "fatal_error",
      code: "ACTION_VERSION_UNAVAILABLE",
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("refuses an action name that does not exist", async () => {
    const result = await executeCandidate({
      candidate: candidate({ actionName: "p2e_transfer_anywhere" }),
      expectedStateVersion: "s1",
      wallet,
      config,
    });

    expect(result).toMatchObject({ status: "fatal_error" });
    expect(execute).not.toHaveBeenCalled();
  });

  it("rejects an input the action's own schema does not accept", async () => {
    await expect(
      executeCandidate({
        candidate: candidate({
          input: {
            to: "0x000000000000000000000000000000000000dead",
            amountInRaw: "1",
          },
        }),
        expectedStateVersion: "s1",
        wallet,
        config,
      }),
    ).rejects.toThrow();

    // An arbitrary recipient never reaches the wallet.
    expect(execute).not.toHaveBeenCalled();
  });
});

it("retains the submitted hash when receipt confirmation times out", async () => {
  const action = actionByName("p2e_uniswap_swap")!;
  jest.spyOn(action, "analyze").mockResolvedValue(readyAnalysis() as never);
  jest.spyOn(action, "execute").mockImplementation(async (ctx) => {
    await ctx.onTransactionSubmitted?.({
      txHash: `0x${"11".repeat(32)}`,
      approvals: [],
    });
    throw new Error("Timed out while waiting for transaction receipt");
  });
  const submitted = jest.fn();
  const result = await executeCandidate({
    candidate: {
      candidateId: `cand_${"a".repeat(32)}`,
      actionName: "p2e_uniswap_swap",
      actionVersion: 2,
      purpose: { kind: "quest_task", taskId: "t1" },
      input: { pair: "ETH_UP", direction: "A_TO_B", amountInRaw: "1000" },
      analysis: readyAnalysis(),
      stateVersion: "s1",
      estimatedCostUsd: null,
      usefulEffects: 1,
      rank: 1,
      explanation: "audit",
      expiresAt: null,
    } as ActionCandidate,
    expectedStateVersion: "s1",
    wallet,
    config,
    onTransactionSubmitted: submitted,
  });
  expect(submitted).toHaveBeenCalledTimes(1);
  expect(result).toMatchObject({
    status: "submitted",
    txHash: `0x${"11".repeat(32)}`,
  });
});

describe("the owner's signed action allow-list", () => {
  const signedActions = fixtures.config.authorization.policy.actions;
  const signed = { ...config, allowedActions: signedActions } as RunnerConfig;

  it("blocks a quest task whose action the policy does not authorize, without analysing it", async () => {
    const observation = await observeCandidates({
      wallet,
      config: signed,
      tasks: [buyTask],
    });

    expect(observation.candidates).toEqual([]);
    expect(observation.fatalBlockers).toEqual([
      expect.objectContaining({
        taskId: "t-buy",
        code: "ACTION_NOT_AUTHORIZED",
      }),
    ]);
    expect(analyze).not.toHaveBeenCalled();
  });

  it("does not offer a prerequisite whose action the policy does not authorize", async () => {
    const sell = actionForTaskType("vendor_sell")!;
    jest
      .spyOn(sell, "analyze")
      .mockResolvedValue(analysisWithDeficit("500", "DG") as never);
    upRequiredForDg.mockResolvedValue(400n);
    const buy = actionByName("p2e_vendor_buy")!;
    const buyAnalysis = jest
      .spyOn(buy, "analyze")
      .mockResolvedValue(readyAnalysis() as never);

    const observation = await observeCandidates({
      wallet,
      config: {
        ...signed,
        allowedActions: [...signedActions, { actionId: "p2e_vendor_sell", version: 2 }],
      },
      tasks: [sellTask],
    });

    expect(
      observation.candidates.map((candidate) => candidate.actionName),
    ).not.toContain("p2e_vendor_buy");
    expect(buyAnalysis).not.toHaveBeenCalled();
  });

  it("refuses at execution a candidate whose action version the policy does not authorize", async () => {
    const result = await executeCandidate({
      candidate: {
        candidateId: `cand_${"b".repeat(32)}`,
        actionName: "p2e_uniswap_swap",
        actionVersion: 2,
        purpose: { kind: "quest_task", taskId: "t1" },
        input: { pair: "ETH_USDC", direction: "A_TO_B", amountInRaw: "1000" },
        analysis: readyAnalysis(),
        stateVersion: "s1",
        estimatedCostUsd: null,
        usefulEffects: 1,
        rank: 1,
        explanation: "go",
        expiresAt: null,
      } as ActionCandidate,
      expectedStateVersion: "s1",
      wallet,
      config: {
        ...signed,
        allowedActions: [{ actionId: "p2e_uniswap_swap", version: 1 }],
      },
    });

    expect(result).toMatchObject({
      status: "fatal_error",
      code: "ACTION_NOT_AUTHORIZED",
    });
    expect(execute).not.toHaveBeenCalled();
  });

  it("still executes an action the policy authorizes", async () => {
    execute.mockResolvedValue({
      status: "confirmed",
      txHash: `0x${"11".repeat(32)}`,
      approvals: [],
      blockNumber: "1",
    });

    const result = await executeCandidate({
      candidate: {
        candidateId: `cand_${"c".repeat(32)}`,
        actionName: "p2e_uniswap_swap",
        actionVersion: 2,
        purpose: { kind: "quest_task", taskId: "t1" },
        input: { pair: "ETH_USDC", direction: "A_TO_B", amountInRaw: "1000" },
        analysis: readyAnalysis(),
        stateVersion: "s1",
        estimatedCostUsd: null,
        usefulEffects: 1,
        rank: 1,
        explanation: "go",
        expiresAt: null,
      } as ActionCandidate,
      expectedStateVersion: "s1",
      wallet,
      config: signed,
    });

    expect(result.status).toBe("confirmed");
  });
});
