import { formatUnits } from "viem";
import type { ActionTimelineEntry, TaskOutcome } from "../brain";

const ACTION_LABELS: Record<string, string> = {
  p2e_uniswap_swap: "Swapping",
  p2e_eth_transfer: "Sending",
  p2e_erc20_transfer: "Sending",
  p2e_vendor_buy: "Buying from the vendor",
  p2e_vendor_sell: "Selling to the vendor",
};

const STATUS_TEXT: Record<ActionTimelineEntry["status"], string> = {
  broadcasting: "sending",
  submitted: "sent",
  confirmed: "confirmed",
  reverted: "reverted",
  state_changed: "done",
  retryable_error: "failed, will retry",
  fatal_error: "failed",
  owner_required: "needs the owner",
};

function shortHash(txHash: string): string {
  return txHash.length > 14 ? `${txHash.slice(0, 6)}…${txHash.slice(-4)}` : txHash;
}

function stepLabel(entry: ActionTimelineEntry): string {
  if (entry.actionName.startsWith("approval:")) {
    return `Approving token spending (${entry.actionName.slice("approval:".length)})`;
  }
  const fallback = entry.actionName.replace(/^p2e_/, "").replace(/_/g, " ");
  const action = ACTION_LABELS[entry.actionName] ?? fallback.charAt(0).toUpperCase() + fallback.slice(1);
  const amount = entry.principal
    ? ` ${formatUnits(BigInt(entry.principal.raw), entry.principal.decimals)} ${entry.principal.asset}`
    : "";
  const funding = entry.actionName === "p2e_uniswap_swap" && entry.purpose === "prerequisite";
  return `${action}${amount}${funding ? " to fund the quest" : ""}`;
}

export function describeStep(entry: ActionTimelineEntry): string {
  const hash = entry.txHash && entry.status !== "confirmed" ? ` ${shortHash(entry.txHash)}` : "";
  return `${stepLabel(entry)}: ${STATUS_TEXT[entry.status]}${hash}`;
}

export function describeTask(task: TaskOutcome): string {
  const title = `"${task.title}"`;
  switch (task.status) {
    case "claimed":
      return task.rewardAmount !== undefined
        ? `Claimed ${task.rewardAmount} xDG for ${title}`
        : `Claimed the reward for ${title}`;
    case "completed":
      return `Verified ${title}`;
    case "reward_pending":
      return `Verified ${title}, but the reward claim failed and can be retried`;
    case "failed":
      return `Could not get ${title} credited`;
    case "skipped":
      return `Skipped ${title}`;
  }
}

export interface StepReporter {
  onActionTimeline(timeline: ActionTimelineEntry[]): void;
  onTaskSettling(task: Pick<TaskOutcome, "taskId" | "title">): void;
  onTaskSettled(task: TaskOutcome): void;
}

// The worker resends the whole timeline at every checkpoint, so only status changes are printed.
export function createStepReporter(print: (line: string) => void): StepReporter {
  const printed = new Map<string, string>();
  return {
    onActionTimeline: (timeline) => {
      timeline.forEach((entry, index) => {
        if (entry.status === "broadcasting") return;
        const key = entry.candidateId ? `${entry.candidateId}:${entry.actionName}` : `${index}:${entry.actionName}`;
        const state = `${entry.status}:${entry.txHash ?? ""}`;
        if (printed.get(key) === state) return;
        const firstSeen = !printed.has(key);
        printed.set(key, state);
        // A new transaction is checkpointed as submitted first, so one first seen past that was sent by an earlier invocation.
        if (firstSeen && entry.txHash && entry.status !== "submitted") return;
        print(describeStep(entry));
      });
    },
    onTaskSettling: (task) => print(`Claiming the reward for "${task.title}"…`),
    onTaskSettled: (task) => print(describeTask(task)),
  };
}
