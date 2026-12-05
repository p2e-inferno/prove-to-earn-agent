import { formatUnits } from "viem";
import { swapAssetDecimals, swapAssets, uniswapSwapAction } from "../actions/uniswap";

export function describeSwapTask(taskConfig: unknown): string | null {
  let input: ReturnType<typeof uniswapSwapAction.parseTaskConfig>;
  try {
    input = uniswapSwapAction.parseTaskConfig(taskConfig);
  } catch {
    return null;
  }
  const [from, to] = swapAssets(input.pair, input.direction);
  // Exact, untruncated amount: a rounded figure would misstate what the task requires.
  const amount = formatUnits(BigInt(input.amountInRaw), swapAssetDecimals[from]);
  return `Swap exactly ${amount} ${from} for ${to}`;
}

// Raw on-chain amounts are easy for the model to misread, so each swap task carries a plain description.
export function describeQuestTasks(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(describeQuestTasks);
  if (!value || typeof value !== "object") return value;
  const entries = Object.entries(value).map(([key, child]) => [key, describeQuestTasks(child)]);
  const node = Object.fromEntries(entries) as Record<string, unknown>;
  if (node.task_type !== "uniswap_swap") return node;
  const swap = describeSwapTask(node.task_config);
  return swap ? { ...node, swap } : node;
}
