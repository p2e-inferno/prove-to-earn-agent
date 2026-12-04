import { parseUnits } from "viem";
import { UNISWAP_ADDRESSES } from "@vendor/uniswap/constants";
import { ERC20_ABI } from "@vendor/blockchain/abi-definitions";
import { DG_TOKEN_VENDOR_ABI } from "@vendor/blockchain/vendor-abi";
import { priceFor } from "@/packages/agent-gateway/src/payments/pricing";
import type { ReadOnlyAgentWallet } from "./actions/types";
import type { RunnerConfig } from "./config";

export interface WalletBalances {
  /** Raw smallest-unit amounts, keyed by the symbol the task configs use. */
  ETH: bigint;
  USDC: bigint;
  UP: bigint;
  DG: bigint;
}

/** Held back from every ETH-spending decision so the next tx can still be sent. */
export const GAS_RESERVE_WEI = 5_000_000_000_000n;

/** Held back from every USDC-spending decision so the next paid call can still be made. */
export const USDC_RESERVE_RAW = 20_000n;

/** What one quest task costs in paid API calls, in raw USDC. */
export const QUEST_TASK_API_COST_RAW = [
  "tasks.complete",
  "tasks.claim.intent",
  "tasks.claim",
].reduce(
  (total, routeId) => total + parseUnits(priceFor(routeId).slice(1), 6),
  0n,
);

/** The paid call that finishes a quest, made after its last task. */
const QUEST_FINISH_API_COST_RAW = parseUnits(
  priceFor("quests.complete").slice(1),
  6,
);

/** The ETH funding swaps must leave behind: the owner's reserve when one is set. */
export function gasReserveRaw(
  config: Pick<RunnerConfig, "minNativeReserveRaw">,
) {
  return config.minNativeReserveRaw
    ? BigInt(config.minNativeReserveRaw)
    : GAS_RESERVE_WEI;
}

/** The least ETH a run can keep going on; a larger owner reserve is a spending limit, not a level to restore. */
export function gasFloorRaw(config: Pick<RunnerConfig, "minNativeReserveRaw">) {
  const reserve = gasReserveRaw(config);
  return reserve < GAS_RESERVE_WEI ? reserve : GAS_RESERVE_WEI;
}

/**
 * The ETH and USDC a run depends on. `need` is what it must hold to keep going,
 * below which it swaps UP in; `keep` is what funding swaps must leave behind,
 * and is never below `need`, so a swap can never trigger its own reversal.
 */
export function operatingNeeds(
  config: Pick<RunnerConfig, "minNativeReserveRaw">,
  taskSpend: { ETH: bigint; USDC: bigint },
  unsettledTasks: number,
) {
  const usdc =
    taskSpend.USDC +
    BigInt(unsettledTasks) * QUEST_TASK_API_COST_RAW +
    QUEST_FINISH_API_COST_RAW +
    USDC_RESERVE_RAW;
  return {
    need: { ETH: taskSpend.ETH + gasFloorRaw(config), USDC: usdc },
    keep: { ETH: taskSpend.ETH + gasReserveRaw(config), USDC: usdc },
  };
}

export function spendableEth(
  balance: bigint,
  minimumReserveRaw: bigint = GAS_RESERVE_WEI,
): {
  balance: bigint;
  reserved: bigint;
  spendable: bigint;
} {
  const reserved = balance < minimumReserveRaw ? balance : minimumReserveRaw;
  return { balance, reserved, spendable: balance - reserved };
}

/**
 * What the agent can actually spend right now.
 *
 * This is the fact the sequencing turns on: a run can ask for a UP trade the
 * wallet has no UP for, and the only way through is to acquire it first.
 */
export async function readBalances(
  wallet: ReadOnlyAgentWallet,
  ethUsdcOnly = false,
): Promise<WalletBalances> {
  const erc20 = async (token: `0x${string}`): Promise<bigint> => {
    return (await wallet.publicClient.readContract({
      address: token,
      abi: ERC20_ABI,
      functionName: "balanceOf",
      args: [wallet.address],
    })) as bigint;
  };

  const dgToken = ethUsdcOnly ? null : await vendorSwapToken(wallet);

  const [eth, usdc, up, dg] = await Promise.all([
    wallet.publicClient.getBalance({ address: wallet.address }),
    erc20(UNISWAP_ADDRESSES.usdc),
    ethUsdcOnly ? Promise.resolve(0n) : erc20(UNISWAP_ADDRESSES.up),
    dgToken ? erc20(dgToken) : Promise.resolve(0n),
  ]);

  return { ETH: eth, USDC: usdc, UP: up, DG: dg };
}

async function vendorSwapToken(
  wallet: ReadOnlyAgentWallet,
): Promise<`0x${string}` | null> {
  const vendor = process.env.NEXT_PUBLIC_DG_VENDOR_ADDRESS;
  if (!vendor || !/^0x[a-fA-F0-9]{40}$/.test(vendor)) return null;
  try {
    const config = (await wallet.publicClient.readContract({
      address: vendor as `0x${string}`,
      abi: DG_TOKEN_VENDOR_ABI,
      functionName: "getTokenConfig",
    })) as { swapToken: `0x${string}` };
    return config.swapToken;
  } catch {
    return null;
  }
}

/** Readable for the model, which reasons about magnitudes rather than wei. */
export function describeBalances(balances: WalletBalances): string {
  return (Object.keys(balances) as Array<keyof WalletBalances>)
    .map((symbol) => `${symbol}=${balances[symbol].toString()}`)
    .join(" ");
}
