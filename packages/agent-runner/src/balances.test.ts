import { parseUnits } from "viem";
import { priceFor } from "@/packages/agent-gateway/src/payments/pricing";
import {
  GAS_RESERVE_WEI,
  QUEST_TASK_API_COST_RAW,
  USDC_RESERVE_RAW,
  gasFloorRaw,
  operatingNeeds,
} from "./balances";

const finishCost = parseUnits(priceFor("quests.complete").slice(1), 6);

describe("operatingNeeds", () => {
  it("adds each remaining task's paid calls, the finishing call and the floor to what the tasks spend", () => {
    const { need } = operatingNeeds({}, { ETH: 7n, USDC: 1_000n }, 3);

    expect(need.USDC).toBe(
      1_000n + 3n * QUEST_TASK_API_COST_RAW + finishCost + USDC_RESERVE_RAW,
    );
    expect(need.ETH).toBe(7n + GAS_RESERVE_WEI);
  });

  it("asks less as tasks settle", () => {
    const three = operatingNeeds({}, { ETH: 0n, USDC: 0n }, 3).need.USDC;
    const one = operatingNeeds({}, { ETH: 0n, USDC: 0n }, 1).need.USDC;

    expect(three - one).toBe(2n * QUEST_TASK_API_COST_RAW);
  });

  it("keeps an owner's larger ETH reserve as a spending limit, not as the level the run must hold", () => {
    const { need, keep } = operatingNeeds(
      { minNativeReserveRaw: "2000000000000000" },
      { ETH: 0n, USDC: 0n },
      1,
    );

    expect(need.ETH).toBe(GAS_RESERVE_WEI);
    expect(keep.ETH).toBe(2_000_000_000_000_000n);
  });

  it("never lets what a swap leaves behind fall below what the run needs", () => {
    for (const minNativeReserveRaw of [
      undefined,
      "1",
      "5000000000000",
      "9000000000000000",
    ]) {
      const { need, keep } = operatingNeeds(
        { minNativeReserveRaw },
        { ETH: 10n, USDC: 10n },
        2,
      );

      expect(keep.ETH >= need.ETH).toBe(true);
      expect(keep.USDC >= need.USDC).toBe(true);
    }
  });

  it("takes a smaller owner reserve as the floor", () => {
    expect(gasFloorRaw({ minNativeReserveRaw: "1000" })).toBe(1_000n);
    expect(gasFloorRaw({})).toBe(GAS_RESERVE_WEI);
  });
});
