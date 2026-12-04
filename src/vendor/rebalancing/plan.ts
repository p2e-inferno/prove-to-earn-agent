import { parseEther, type Address } from "viem";
import type {
  FeeConfigStruct,
  StageConfigStruct,
  StageConstantsStruct,
  TokenConfigStruct,
  UserStateStruct,
} from "@vendor/blockchain/vendor-types";
import { estimateSell } from "@vendor/dg-vendor-math";
import { vendorDailyCapacity } from "@vendor/dg-vendor-sell-limits";
import { keepsRateFloor } from "./quote";

export type VendorSnapshot = {
  address: Address;
  tokens: TokenConfigStruct;
  fees: FeeConfigStruct;
  constants: StageConstantsStruct;
  stage: StageConfigStruct;
  user: UserStateStruct;
  liquidity: bigint;
  member: boolean;
  paused: boolean;
};
export type RebalanceSnapshot = {
  walletAddress: Address;
  chainId: number;
  timestamp: bigint;
  blockNumber: bigint;
  up: bigint;
  dg: bigint;
  eth: bigint;
  usdc: bigint;
  upDecimals: number;
  dgDecimals: number;
  vendor?: VendorSnapshot;
};
export type FundingLeg = {
  kind: "dg" | "eth" | "usdc";
  amountIn: bigint;
  expectedUp: bigint;
  minimumUp: bigint;
  grossOutput?: bigint;
};
export type RebalancePlan = {
  walletAddress: Address;
  chainId: number;
  recommendedTargetUp?: bigint;
  selectedTargetUp: bigint;
  currentUp: bigint;
  fundingLegs: FundingLeg[];
  expectedUpReceived: bigint;
  minimumExpectedUpReceived: bigint;
  projectedUpBalance: bigint;
  remainingDeficit: bigint;
  excessUp: bigint;
  gasReserve: bigint;
  ethFloor: bigint;
  vendorResetAt?: bigint;
  reasonCodes: string[];
  quoteTimestamp: number;
};

const min = (a: bigint, b: bigint) => (a < b ? a : b);

function lastInputAtMost(
  high: bigint,
  output: bigint,
  quote: (input: bigint) => bigint,
): bigint {
  let low = 0n;
  while (low < high) {
    const mid = (low + high + 1n) / 2n;
    if (quote(mid) <= output) low = mid;
    else high = mid - 1n;
  }
  return low;
}

function firstInputFor(
  high: bigint,
  output: bigint,
  quote: (input: bigint) => bigint,
): bigint {
  let low = 0n;
  while (low < high) {
    const mid = (low + high) / 2n;
    if (quote(mid) >= output) high = mid;
    else low = mid + 1n;
  }
  return low;
}

export function allocateVendor(
  snapshot: RebalanceSnapshot,
  target: bigint,
  maxSales = 64,
  dust = 0n,
) {
  const legs: FundingLeg[] = [];
  const reasons: string[] = [];
  let deficit = target > snapshot.up ? target - snapshot.up : 0n;
  const vendor = snapshot.vendor;
  if (deficit <= dust) return { legs, reasons, deficit: 0n };
  if (
    !vendor ||
    vendor.paused ||
    !vendor.member ||
    vendor.tokens.exchangeRate <= 0n ||
    vendor.fees.sellFeeBps >= 10_000n
  ) {
    return { legs, reasons: ["vendor_unavailable"], deficit };
  }
  let remainingDg = snapshot.dg;
  let liquidity = vendor.liquidity;
  let user = { ...vendor.user };
  const quote = (input: bigint) =>
    estimateSell(input, vendor.fees.sellFeeBps, vendor.tokens.exchangeRate)
      .outBase;
  const initialDaily = vendorDailyCapacity(
    user,
    vendor.stage,
    vendor.constants,
    snapshot.timestamp,
  );
  const resetAt = initialDaily.resetAt;
  for (let index = 0; deficit > 0n && index < maxSales; index++) {
    const daily = vendorDailyCapacity(
      user,
      vendor.stage,
      vendor.constants,
      snapshot.timestamp,
    );
    let outputCap = (liquidity * vendor.stage.maxSellBps) / 10_000n;
    const maxOutput = outputCap;
    if (
      user.stage === 2 &&
      snapshot.timestamp <=
        user.lastStage3MaxSale + vendor.constants.maxSellCooldown &&
      outputCap > 0n
    )
      outputCap -= 1n;
    let amount = lastInputAtMost(
      min(remainingDg, daily.remaining),
      outputCap,
      quote,
    );
    if (amount < vendor.constants.minSellAmount || quote(amount) === 0n) {
      reasons.push(
        daily.remaining === 0n
          ? "vendor_daily_limit"
          : "vendor_minimum_or_liquidity",
      );
      break;
    }
    if (quote(amount) >= deficit) {
      amount = firstInputFor(amount, deficit, quote);
      if (amount < vendor.constants.minSellAmount)
        amount = vendor.constants.minSellAmount;
    }
    const received = quote(amount);
    legs.push({
      kind: "dg",
      amountIn: amount,
      expectedUp: received,
      minimumUp: received,
    });
    remainingDg -= amount;
    liquidity -= received;
    deficit = deficit > received ? deficit - received : 0n;
    user = {
      ...user,
      fuel: 0n,
      dailySoldAmount: daily.sold + amount,
      dailyWindowStart: daily.expired
        ? snapshot.timestamp
        : user.dailyWindowStart,
      lastStage3MaxSale:
        user.stage === 2 && received === maxOutput
          ? snapshot.timestamp
          : user.lastStage3MaxSale,
    };
  }
  if (deficit > 0n && legs.length === maxSales)
    reasons.push("execution_call_limit");
  return { legs, reasons, deficit, resetAt };
}

// Below one unit at the six displayed decimals, a shortfall or excess is invisible and treated as zero.
export const upDust = (decimals: number) =>
  decimals > 6 ? 10n ** BigInt(decimals - 6) : 0n;

// ETH swaps never spend this, so the wallet can still pay fees after a rebalance.
export const MIN_ETH_AFTER_REBALANCE = parseEther("0.00004");

export const ethForSwap = (eth: bigint, gasReserve: bigint, floor: bigint) =>
  eth > gasReserve + floor ? eth - gasReserve - floor : 0n;

export function planRebalance(input: {
  snapshot: RebalanceSnapshot;
  target: bigint;
  recommended?: bigint;
  useUsdc: boolean;
  gasReserve: bigint;
  swaps?: FundingLeg[];
  quoteTimestamp: number;
  maxSales?: number;
  allowSwapExcess?: boolean;
  dust?: bigint;
  ethFloor?: bigint;
}): RebalancePlan {
  const { snapshot, target, gasReserve } = input;
  if (target <= 0n) throw new Error("Target must be positive");
  const dust = input.dust ?? 0n;
  const ethFloor = input.ethFloor ?? 0n;
  const vendor = allocateVendor(snapshot, target, input.maxSales, dust);
  let legs = vendor.legs;
  let deficit = vendor.deficit;
  const reasons = [...vendor.reasons];
  if (snapshot.eth < gasReserve) {
    legs = [];
    reasons.push("insufficient_gas");
  } else {
    for (const kind of ["eth", "usdc"] as const) {
      if (
        (!deficit && !input.allowSwapExcess) ||
        (kind === "usdc" && !input.useUsdc)
      )
        continue;
      const leg = input.swaps?.find((leg) => leg.kind === kind);
      const available =
        kind === "eth"
          ? ethForSwap(snapshot.eth, gasReserve, ethFloor)
          : snapshot.usdc;
      if (
        !leg ||
        leg.amountIn <= 0n ||
        leg.amountIn > available ||
        leg.expectedUp <= 0n ||
        (!input.allowSwapExcess && leg.expectedUp > deficit + dust) ||
        leg.minimumUp <= 0n ||
        leg.minimumUp > leg.expectedUp
      )
        continue;
      legs.push(leg);
      deficit = deficit > leg.expectedUp ? deficit - leg.expectedUp : 0n;
    }
  }
  const expected = legs.reduce((sum, leg) => sum + leg.expectedUp, 0n);
  const minimum = legs.reduce((sum, leg) => sum + leg.minimumUp, 0n);
  const projected = snapshot.up + expected;
  const shortfall = target > projected ? target - projected : 0n;
  if (shortfall > dust) {
    reasons.push("partial_funding");
    if (ethFloor > 0n && snapshot.eth > gasReserve)
      reasons.push("eth_kept_for_fees");
  }
  return {
    walletAddress: snapshot.walletAddress,
    chainId: snapshot.chainId,
    recommendedTargetUp: input.recommended,
    selectedTargetUp: target,
    currentUp: snapshot.up,
    fundingLegs: legs,
    expectedUpReceived: expected,
    minimumExpectedUpReceived: minimum,
    projectedUpBalance: projected,
    remainingDeficit: shortfall > dust ? shortfall : 0n,
    excessUp: projected > target + dust ? projected - target : 0n,
    gasReserve,
    ethFloor,
    vendorResetAt: vendor.resetAt,
    reasonCodes: reasons,
    quoteTimestamp: input.quoteTimestamp,
  };
}

export function requiresReview(
  previous: RebalancePlan,
  next: RebalancePlan,
): boolean {
  return (
    previous.walletAddress.toLowerCase() !== next.walletAddress.toLowerCase() ||
    previous.chainId !== next.chainId ||
    previous.selectedTargetUp !== next.selectedTargetUp ||
    next.fundingLegs.length < previous.fundingLegs.length ||
    next.fundingLegs.some((leg, index) => {
      const prior = previous.fundingLegs[index];
      return (
        !prior ||
        prior.kind !== leg.kind ||
        leg.amountIn > prior.amountIn ||
        !keepsRateFloor(prior, leg)
      );
    })
  );
}
