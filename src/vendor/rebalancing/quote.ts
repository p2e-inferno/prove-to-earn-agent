import type { FundingLeg } from "./plan";

export const NOT_ENOUGH_ETH_FOR_FEES =
  "Not enough ETH to cover network fees. Add ETH or lower the target.";

export async function sizeExactInput(
  kind: "eth" | "usdc",
  available: bigint,
  deficit: bigint,
  quote: (amount: bigint) => Promise<bigint>,
  feeBps: number,
  slippageBps: number,
  tolerance = 0n,
): Promise<FundingLeg | null> {
  if (available <= 0n || deficit <= 0n) return null;
  const net = (gross: bigint) => gross - (gross * BigInt(feeBps)) / 10_000n;
  // Aim inside [deficit, deficit + tolerance] so integer rounding never leaves the target a few wei short.
  const ceiling = deficit + tolerance;
  const aim = deficit + tolerance / 2n;
  let low = 0n;
  let high = available;
  let best: FundingLeg | null = null;
  let candidate = high;
  for (
    let iteration = 0;
    iteration < 16 && candidate > 0n && low <= high;
    iteration++
  ) {
    const gross = await quote(candidate);
    const expected = net(gross);
    if (expected <= ceiling) {
      const minimum = net((gross * BigInt(10_000 - slippageBps)) / 10_000n);
      if (minimum > 0n)
        best = {
          kind,
          amountIn: candidate,
          expectedUp: expected,
          minimumUp: minimum,
          grossOutput: gross,
        };
      low = candidate + 1n;
      if (candidate === available || expected >= deficit) break;
    } else high = candidate - 1n;
    const proportional = expected > 0n ? (candidate * aim) / expected : high;
    candidate =
      proportional >= low && proportional <= high
        ? proportional
        : (low + high) / 2n;
  }
  return best;
}

export function grossMinimumForNet(minimum: bigint, feeBps: number): bigint {
  if (minimum <= 0n || feeBps < 0 || feeBps >= 10_000)
    throw new Error("Invalid swap minimum or fee");
  return ((minimum - 1n) * 10_000n) / BigInt(10_000 - feeBps) + 1n;
}

// Rounds the scaled minimum up so the accepted per-unit floor never drops; AMM output is concave, so it stays conservative.
export function fitEthLeg(leg: FundingLeg, maxValue: bigint): FundingLeg {
  if (leg.amountIn <= maxValue) return leg;
  if (maxValue <= 0n) throw new Error(NOT_ENOUGH_ETH_FOR_FEES);
  return {
    ...leg,
    amountIn: maxValue,
    minimumUp: (leg.minimumUp * maxValue + leg.amountIn - 1n) / leg.amountIn,
  };
}

// One unit of slack absorbs floor rounding on smaller inputs at an unchanged rate.
export const keepsRateFloor = (accepted: FundingLeg, current: FundingLeg) =>
  (current.minimumUp + 1n) * accepted.amountIn >=
  accepted.minimumUp * current.amountIn;

export function trimAllowance(
  accepted: FundingLeg | undefined,
  current: FundingLeg | undefined,
): bigint {
  if (
    !accepted ||
    !current ||
    current.amountIn >= accepted.amountIn ||
    !keepsRateFloor(accepted, current)
  )
    return 0n;
  return accepted.minimumUp - current.minimumUp;
}

export function refreshReviewedSwap(
  leg: FundingLeg,
  grossOutput: bigint,
  feeBps: number,
): FundingLeg {
  const expectedUp = grossOutput - (grossOutput * BigInt(feeBps)) / 10_000n;
  if (expectedUp < leg.minimumUp)
    throw new Error(
      "The price moved below your minimum received. Refresh the plan to review the new quote.",
    );
  return { ...leg, grossOutput, expectedUp };
}
