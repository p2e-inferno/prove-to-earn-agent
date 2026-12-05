/** @jest-environment node */
import { describeQuestTasks, describeSwapTask } from "./quest-view";

describe("describeSwapTask", () => {
  it("states the input token, exact amount and output token for each direction", () => {
    expect(
      describeSwapTask({ pair: "ETH_USDC", direction: "B_TO_A", required_amount_in: "100000" }),
    ).toBe("Swap exactly 0.1 USDC for ETH");
    expect(
      describeSwapTask({ pair: "ETH_USDC", direction: "A_TO_B", required_amount_in: "1500000000000" }),
    ).toBe("Swap exactly 0.0000015 ETH for USDC");
    expect(
      describeSwapTask({ pair: "UP_USDC", direction: "A_TO_B", required_amount_in: "100000000000000000000" }),
    ).toBe("Swap exactly 100 UP for USDC");
  });

  it("returns null for configs the swap action would reject", () => {
    expect(describeSwapTask({ pair: "ETH_DOGE", direction: "A_TO_B", required_amount_in: "1" })).toBeNull();
    expect(describeSwapTask({ pair: "ETH_USDC", direction: "A_TO_B", required_amount_in: "0.1" })).toBeNull();
  });
});

describe("describeQuestTasks", () => {
  it("adds a swap description to nested uniswap tasks and leaves everything else intact", () => {
    const result = {
      ok: true,
      result: {
        runs: [
          {
            id: "run-1",
            tasks: [
              {
                task_type: "uniswap_swap",
                task_config: { pair: "ETH_USDC", direction: "B_TO_A", required_amount_in: "100000" },
              },
              { task_type: "vendor_buy", task_config: { amount: "5" } },
            ],
          },
        ],
      },
    };

    expect(describeQuestTasks(result)).toEqual({
      ok: true,
      result: {
        runs: [
          {
            id: "run-1",
            tasks: [
              {
                task_type: "uniswap_swap",
                task_config: { pair: "ETH_USDC", direction: "B_TO_A", required_amount_in: "100000" },
                swap: "Swap exactly 0.1 USDC for ETH",
              },
              { task_type: "vendor_buy", task_config: { amount: "5" } },
            ],
          },
        ],
      },
    });
  });
});
