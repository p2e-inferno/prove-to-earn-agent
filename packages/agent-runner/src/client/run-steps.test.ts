import type { ActionTimelineEntry, TaskOutcome } from "../brain";
import { createStepReporter, describeStep, describeTask } from "./run-steps";

const SWAP_TX = `0xbe4b${"0".repeat(56)}f0af`;
const FUND_TX = `0x91eb${"1".repeat(56)}4a26`;

function swap(status: ActionTimelineEntry["status"], txHash?: string): ActionTimelineEntry {
  return {
    candidateId: "swap-usdc",
    actionName: "p2e_uniswap_swap",
    purpose: "quest_task",
    taskId: "task-1",
    status,
    ...(txHash ? { txHash } : {}),
    principal: { asset: "USDC", tokenAddress: null, decimals: 6, raw: "100000", formatted: "0.1" },
  };
}

describe("describeStep", () => {
  it("names the action and its exact amount, with a short hash until it confirms", () => {
    expect(describeStep(swap("submitted", SWAP_TX))).toBe("Swapping 0.1 USDC: sent 0xbe4b…f0af");
    expect(describeStep(swap("confirmed", SWAP_TX))).toBe("Swapping 0.1 USDC: confirmed");
  });

  it("keeps amounts too small for display rounding exact", () => {
    const entry: ActionTimelineEntry = {
      ...swap("confirmed"),
      principal: { asset: "ETH", tokenAddress: null, decimals: 18, raw: "1500000000000", formatted: "0.000001" },
    };
    expect(describeStep(entry)).toBe("Swapping 0.0000015 ETH: confirmed");
  });

  it("labels funding swaps, approvals and unknown actions", () => {
    expect(describeStep({ ...swap("submitted", FUND_TX), purpose: "prerequisite" })).toBe(
      "Swapping 0.1 USDC to fund the quest: sent 0x91eb…4a26",
    );
    expect(
      describeStep({ actionName: "approval:permit2", purpose: "prerequisite", taskId: "task-1", status: "submitted" }),
    ).toBe("Approving token spending (permit2): sent");
    expect(
      describeStep({ actionName: "p2e_daily_checkin", purpose: "quest_task", taskId: "task-2", status: "state_changed" }),
    ).toBe("Daily checkin: done");
  });
});

describe("describeTask", () => {
  const task = (status: TaskOutcome["status"], rewardAmount?: number): TaskOutcome => ({
    taskId: "task-1",
    title: "Swap 0.1 USDC to ETH",
    taskType: "uniswap_swap",
    status,
    ...(rewardAmount !== undefined ? { rewardAmount } : {}),
  });

  it("names the reward claimed for the task, or why it was not", () => {
    expect(describeTask(task("claimed", 605))).toBe('Claimed 605 xDG for "Swap 0.1 USDC to ETH"');
    expect(describeTask(task("claimed"))).toBe('Claimed the reward for "Swap 0.1 USDC to ETH"');
    expect(describeTask(task("completed"))).toBe('Verified "Swap 0.1 USDC to ETH"');
    expect(describeTask(task("reward_pending"))).toBe(
      'Verified "Swap 0.1 USDC to ETH", but the reward claim failed and can be retried',
    );
    expect(describeTask(task("failed"))).toBe('Could not get "Swap 0.1 USDC to ETH" credited');
  });
});

describe("createStepReporter", () => {
  it("does not reprint transactions a resumed run restored from an earlier invocation", () => {
    const lines: string[] = [];
    const report = createStepReporter((line) => lines.push(line));
    const second: ActionTimelineEntry = { ...swap("submitted", FUND_TX), candidateId: "swap-eth" };

    report.onActionTimeline([swap("confirmed", SWAP_TX)]);
    report.onActionTimeline([swap("confirmed", SWAP_TX), second]);
    report.onActionTimeline([swap("confirmed", SWAP_TX), { ...second, status: "confirmed" }]);

    expect(lines).toEqual(["Swapping 0.1 USDC: sent 0x91eb…4a26", "Swapping 0.1 USDC: confirmed"]);
  });

  it("prints each status change once across repeated checkpoints, then the task's reward claim as it starts and ends", () => {
    const lines: string[] = [];
    const report = createStepReporter((line) => lines.push(line));
    const funding: ActionTimelineEntry = {
      ...swap("submitted", FUND_TX),
      candidateId: "fund-eth",
      purpose: "prerequisite",
    };

    report.onActionTimeline([swap("broadcasting")]);
    report.onActionTimeline([swap("submitted", SWAP_TX)]);
    report.onActionTimeline([swap("submitted", SWAP_TX)]);
    report.onActionTimeline([swap("confirmed", SWAP_TX)]);
    report.onTaskSettling({ taskId: "task-1", title: "Swap 0.1 USDC" });
    report.onTaskSettled({ taskId: "task-1", title: "Swap 0.1 USDC", taskType: "uniswap_swap", status: "claimed", rewardAmount: 605 });
    report.onActionTimeline([swap("confirmed", SWAP_TX), funding]);
    report.onActionTimeline([swap("confirmed", SWAP_TX), { ...funding, status: "reverted" }]);

    expect(lines).toEqual([
      "Swapping 0.1 USDC: sent 0xbe4b…f0af",
      "Swapping 0.1 USDC: confirmed",
      'Claiming the reward for "Swap 0.1 USDC"…',
      'Claimed 605 xDG for "Swap 0.1 USDC"',
      "Swapping 0.1 USDC to fund the quest: sent 0x91eb…4a26",
      "Swapping 0.1 USDC to fund the quest: reverted 0x91eb…4a26",
    ]);
  });
});
