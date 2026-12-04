import { createHash } from "crypto";
import { formatUnits } from "viem";
import {
  DEFAULT_SLIPPAGE_BPS,
  FEE_CONFIG,
  UNISWAP_ADDRESSES,
} from "@vendor/uniswap/constants";
import { quoteSwapRoute, resolveSwapRoute } from "@vendor/uniswap/route";
import { allocateVendor, type VendorSnapshot } from "@vendor/rebalancing/plan";
import { actionByName, actionForTaskType } from "./actions/registry";
import { localTimeText } from "./local-time";
import { getBaseMainnetTokenAddresses } from "@vendor/wallet-token-addresses";
import {
  qualifyingBuyForPoints,
  readVendorSaleState,
  upRequiredForDg,
} from "./actions/vendor";
import {
  actionCandidateSchema,
  actionResultSchema,
  assetAmount,
  type ActionAnalysis,
  type ActionCandidate,
  type ActionContext,
  type ReadOnlyAgentWallet,
  type ActionPurpose,
  type Asset,
  type RequirementReference,
} from "./actions/types";
import {
  QUEST_TASK_API_COST_RAW,
  operatingNeeds,
  readBalances,
  type WalletBalances,
} from "./balances";
import type { RunnerConfig } from "./config";
import type { AgentWallet } from "./wallet";

function signedPolicyPermits(
  config: Pick<RunnerConfig, "allowedActions">,
  action: { name: string; version: number },
): boolean {
  return (
    !config.allowedActions ||
    config.allowedActions.some(
      (allowed) =>
        allowed.actionId === action.name && allowed.version === action.version,
    )
  );
}

export interface CandidateTask {
  id: string;
  title: string;
  taskType: string;
  taskConfig: Record<string, unknown>;
}

export interface CandidateObservation {
  stateVersion: string;
  blockNumber: string;
  balances: ReturnType<typeof assetAmount>[];
  /** Total raw amount each asset is required in, summed across every task analysed. */
  assetRequirements: Record<Asset, string>;
  candidates: ActionCandidate[];
  ownerBlockers: Array<{
    taskId: string;
    code: string;
    message: string;
    deficits?: ReturnType<typeof assetAmount>[];
  }>;
  fatalBlockers: Array<{ taskId: string; code: string; message: string }>;
  /** Tasks that cannot run now but need no change from anyone, e.g. a paused vendor. */
  timeBlockers?: Array<{
    taskId: string;
    code: string;
    message: string;
    facts?: SaleLimitWaitFacts;
  }>;
}

/** The arithmetic behind waiting on the vendor's sale limit, so the owner can be told why, not only that. */
export type SaleLimitWaitFacts = {
  asset: "UP";
  required: string;
  held: string;
  shortfall: string;
  /** What swapping the spare ETH and USDC would buy; absent when a quote could not be read. */
  spareEthAndUsdcBuy?: string;
  saleLimitResetsAt: string;
  /** The same moment as the owner reads it, so no reader converts time zones itself. */
  saleLimitResetsAtLocal: string;
};

const assetDecimals: Record<Asset, number> = {
  ETH: 18,
  USDC: 6,
  UP: 18,
  DG: 18,
};

function tokenFor(asset: Asset): `0x${string}` | null {
  if (asset === "USDC") return UNISWAP_ADDRESSES.usdc;
  if (asset === "UP") return UNISWAP_ADDRESSES.up;
  if (asset === "DG") return getBaseMainnetTokenAddresses().dg ?? null;
  return null;
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, child]) => [key, stableValue(child)]),
    );
  }
  return value;
}

function candidateId(value: unknown): `cand_${string}` {
  const digest = createHash("sha256")
    .update(JSON.stringify(stableValue(value)))
    .digest("hex")
    .slice(0, 32);
  return `cand_${digest}`;
}

// Effects must keep their kind and asset; their estimated amounts are checked separately against the slippage tolerance.
function analysisParts(analysis: ActionAnalysis) {
  return {
    executableNow: analysis.executableNow,
    requirements: analysis.requirements,
    effects: analysis.effects.map((effect) => ({
      kind: effect.kind,
      asset: effect.asset?.asset ?? null,
    })),
    blockers: analysis.blockers,
  };
}

function analysisState(analysis: ActionAnalysis): string {
  return JSON.stringify(stableValue(analysisParts(analysis)));
}

// A per-block price tick is not staleness; an outcome worse than the run's accepted slippage is.
function effectsWorsenedBeyond(
  observed: ActionAnalysis,
  current: ActionAnalysis,
  slippageBps: number,
): boolean {
  return observed.effects.some((effect, index) => {
    const before = BigInt(effect.estimatedChangeRaw);
    const after = BigInt(current.effects[index]?.estimatedChangeRaw ?? "0");
    const magnitude = before < 0n ? -before : before;
    const floor = before - (magnitude * BigInt(slippageBps)) / 10_000n;
    return after < floor;
  });
}

/**
 * Deliberately not derived from the block number.
 *
 * Base produces a block every couple of seconds, so hashing it would make every
 * candidate stale before the planner could answer, and the staleness guard
 * would have to be disabled to get anything done. Hashing what a candidate
 * actually depends on is what lets that guard stay enforced.
 */
function stateVersion(balances: Record<Asset, bigint>) {
  return createHash("sha256")
    .update(
      Object.entries(balances)
        .map(([asset, value]) => `${asset}:${value}`)
        .join("|"),
    )
    .digest("hex");
}

/**
 * Gross a target output up past the costs taken after the quote.
 *
 * The router pays `FEE_CONFIG.feeBips` of the output to the fee recipient and
 * settles against a slippage-discounted minimum, so an input sized to the bare
 * quote lands short — and that shortfall becomes another swap, and another.
 */
function grossUpForOutputCosts(amount: bigint, slippageBps: number): bigint {
  const afterFee = 10_000n - BigInt(FEE_CONFIG.feeBips);
  const afterSlippage = 10_000n - BigInt(slippageBps);
  if (afterFee <= 0n || afterSlippage <= 0n) return amount;
  const withFee = (amount * 10_000n + afterFee - 1n) / afterFee;
  return (withFee * 10_000n + afterSlippage - 1n) / afterSlippage;
}

async function amountInForOutput(args: {
  wallet: ReadOnlyAgentWallet;
  pair: SwapSource["pair"];
  direction: "A_TO_B" | "B_TO_A";
  maximum: bigint;
  requiredOutput: bigint;
  slippageBps: number;
  /** Aim this far past the requirement, never below what the fee and slippage gross-up needs. */
  bufferBps?: number;
}): Promise<{ amountIn: bigint; amountOut: bigint } | null> {
  if (args.maximum <= 0n || args.requiredOutput <= 0n) return null;
  const costs = grossUpForOutputCosts(args.requiredOutput, args.slippageBps);
  const buffered =
    args.bufferBps === undefined
      ? 0n
      : (args.requiredOutput * (10_000n + BigInt(args.bufferBps))) / 10_000n;
  const target = buffered > costs ? buffered : costs;
  const route = resolveSwapRoute(args.pair, args.direction);
  const maxOut = await quoteSwapRoute(
    args.wallet.publicClient,
    route,
    args.maximum,
  );
  if (maxOut < target) return null;

  let low = 1n;
  let high = args.maximum;
  // Bracket just above the reverse quote, so the search takes a few quotes rather than one per bit of the balance.
  try {
    const estimate = await quoteSwapRoute(
      args.wallet.publicClient,
      resolveSwapRoute(
        args.pair,
        args.direction === "A_TO_B" ? "B_TO_A" : "A_TO_B",
      ),
      target,
    );
    const upper = (estimate * 110n) / 100n + 1n;
    if (
      estimate > 0n &&
      upper < high &&
      (await quoteSwapRoute(args.wallet.publicClient, route, upper)) >= target
    )
      high = upper;
  } catch {
    // The full range still converges.
  }
  // Within 0.002% of the true input: stopping earlier leaves `high` above it and the agent swaps more than needed.
  for (
    let attempt = 0;
    attempt < 128 && low < high && high - low > high / 50_000n;
    attempt += 1
  ) {
    const midpoint = (low + high) / 2n;
    const output = await quoteSwapRoute(
      args.wallet.publicClient,
      route,
      midpoint,
    );
    if (output >= target) high = midpoint;
    else low = midpoint + 1n;
  }
  const amountOut = await quoteSwapRoute(args.wallet.publicClient, route, high);
  return { amountIn: high, amountOut };
}

// A swap that restores the ETH or USDC the run is short of has to land before the next quest task spends it.
const restoresOperatingFunds = (candidate: ActionCandidate) =>
  candidate.purpose.kind === "prerequisite" &&
  candidate.purpose.resolves.some(isOperatingAsset);

function rankCandidates(candidates: ActionCandidate[]): ActionCandidate[] {
  return candidates
    .sort((a, b) => {
      if (restoresOperatingFunds(a) !== restoresOperatingFunds(b)) {
        return restoresOperatingFunds(a) ? -1 : 1;
      }
      if (a.purpose.kind !== b.purpose.kind) {
        return a.purpose.kind === "quest_task" ? -1 : 1;
      }
      if (a.usefulEffects !== b.usefulEffects)
        return b.usefulEffects - a.usefulEffects;
      if (a.estimatedCostUsd !== null && b.estimatedCostUsd !== null) {
        return Number(a.estimatedCostUsd) - Number(b.estimatedCostUsd);
      }
      if (a.estimatedCostUsd !== null) return -1;
      if (b.estimatedCostUsd !== null) return 1;
      return a.candidateId.localeCompare(b.candidateId);
    })
    .map((candidate, index) => ({ ...candidate, rank: index + 1 }));
}

/**
 * Analyse one prospective action.
 *
 * Returns the analysis even when no candidate comes of it, because a
 * prerequisite that is itself blocked is exactly the thing whose own shortfall
 * has to be resolved next.
 */
export async function analyzeCandidate(args: {
  actionName: string;
  input: Record<string, unknown>;
  purpose: ActionPurpose;
  wallet: ReadOnlyAgentWallet;
  config: RunnerConfig;
  stateVersion: string;
  explanation: string;
  estimatedCostUsd?: string | null;
  usefulEffects?: number;
}): Promise<{
  candidate: ActionCandidate | null;
  analysis: ActionAnalysis;
} | null> {
  const action = actionByName(args.actionName);
  if (!action?.analyze || !action.inputSchema) return null;
  if (!action.supportsNetwork(args.config.chainId)) return null;
  if (!signedPolicyPermits(args.config, action)) return null;
  const input = action.inputSchema.parse(args.input) as Record<string, unknown>;
  const analysis = await action.analyze(
    {
      wallet: args.wallet,
      config: args.config,
      purpose: args.purpose,
      stateVersion: args.stateVersion,
    },
    input,
  );
  if (!analysis.executableNow) return { candidate: null, analysis };
  const expiresAt = analysis.quote.expiresAt;
  const idInput = {
    actionName: action.name,
    version: action.version,
    purpose: args.purpose,
    input,
    stateVersion: args.stateVersion,
  };
  return {
    analysis,
    candidate: actionCandidateSchema.parse({
      candidateId: candidateId(idInput),
      actionName: action.name,
      actionVersion: action.version,
      purpose: args.purpose,
      input,
      analysis,
      stateVersion: args.stateVersion,
      estimatedCostUsd: args.estimatedCostUsd ?? null,
      usefulEffects: args.usefulEffects ?? 1,
      rank: 1,
      explanation: args.explanation,
      expiresAt,
    }),
  };
}

interface PrerequisiteArgs {
  wallet: ReadOnlyAgentWallet;
  config: RunnerConfig;
  balances: WalletBalances;
  stateVersion: string;
  taskId: string;
  requirement: RequirementReference;
  depth: number;
  /** DG the quest's own tasks still need, which a funding sale must not touch. */
  reservedDg?: bigint;
  /** DG the task being unblocked hands back once it runs, so selling ahead of it is only a loan. */
  refillDg?: bigint;
  /** Filled when selling DG would cover the shortfall but for the vendor's daily limit. */
  waits?: VendorSaleWait[];
  /** Candidates that already failed, so a failed sale falls back to swaps instead of stalling the task. */
  rejected?: ReadonlySet<string>;
  /** The ETH and USDC the run needs, and the amounts funding swaps must leave behind. */
  operating: ReturnType<typeof operatingNeeds>;
}

interface VendorSaleWait {
  resetAt: bigint;
  requiredRaw: bigint;
  deficitRaw: bigint;
  swapCoverRaw: bigint | null;
}

interface VendorSalePlan {
  firstDg: bigint | null;
  remainingUp: bigint;
  resetAt: bigint | null;
}

interface SwapSource {
  pair: "ETH_UP" | "UP_USDC" | "ETH_USDC";
  direction: "A_TO_B" | "B_TO_A";
  maximum: bigint;
  asset: "ETH" | "USDC";
}

/**
 * One shortfall in, the actions that would close it out.
 *
 * A step below the top is capped because each one spends real gas, and because
 * a protocol whose funding path loops would otherwise be free to do so.
 */
const MAX_PREREQUISITE_DEPTH = 10;
const QUEST_TASK_API_COST_USD = formatUnits(QUEST_TASK_API_COST_RAW, 6);

export async function prerequisiteCandidates(
  args: PrerequisiteArgs,
): Promise<ActionCandidate[]> {
  const deficit = BigInt(args.requirement.deficitRaw);
  if (deficit <= 0n || args.depth >= MAX_PREREQUISITE_DEPTH) return [];

  // The task being unblocked stays the attribution, however deep the chain
  // goes: a swap that funds a buy that fills a sell still serves the sell.
  const purpose: ActionPurpose = {
    kind: "prerequisite",
    forTaskId: args.taskId,
    resolves: [args.requirement],
  };

  if (args.requirement.kind === "asset" && args.requirement.asset === "UP") {
    return upFundingCandidates(args, purpose, deficit);
  }

  if (isOperatingAsset(args.requirement)) {
    return operatingFundingCandidates(
      args,
      purpose,
      args.requirement.asset,
      deficit,
    );
  }

  if (args.requirement.kind === "asset" && args.requirement.asset === "DG") {
    const upNeeded = await upRequiredForDg(
      {
        wallet: args.wallet,
        config: args.config,
        purpose,
        stateVersion: args.stateVersion,
      },
      deficit,
    ).catch(() => null);
    if (!upNeeded) return [];
    return chainedCandidates(args, purpose, {
      actionName: "p2e_vendor_buy",
      input: { amountRaw: upNeeded.toString() },
      explanation: `Buy the ${deficit} raw DG this task is short of.`,
    });
  }

  if (args.requirement.kind === "fuel") {
    return chainedCandidates(args, purpose, {
      actionName: "p2e_vendor_light_up",
      input: { targetStage: null },
      explanation: `Light up to earn the ${deficit} raw fuel this task is short of.`,
    });
  }

  if (args.requirement.kind === "points") {
    const qualifyingBuy = await qualifyingBuyForPoints({
      wallet: args.wallet,
      config: args.config,
      purpose,
      stateVersion: args.stateVersion,
    }).catch(() => null);
    if (!qualifyingBuy) return [];
    return chainedCandidates(args, purpose, {
      actionName: "p2e_vendor_buy",
      input: { amountRaw: qualifyingBuy.toString() },
      explanation: `Make a qualifying vendor buy to earn points toward this task's ${deficit} raw-point deficit.`,
    });
  }

  return [];
}

/** The prerequisite itself, or — when it is also short — what would unblock it. */
async function chainedCandidates(
  args: PrerequisiteArgs,
  purpose: ActionPurpose,
  step: {
    actionName: string;
    input: Record<string, unknown>;
    explanation: string;
  },
): Promise<ActionCandidate[]> {
  const outcome = await analyzeCandidate({
    actionName: step.actionName,
    input: step.input,
    purpose,
    wallet: args.wallet,
    config: args.config,
    stateVersion: args.stateVersion,
    explanation: step.explanation,
  }).catch(() => null);
  if (!outcome) return [];
  if (outcome.candidate) return [outcome.candidate];

  const nested: ActionCandidate[] = [];
  for (const requirement of outcome.analysis.requirements) {
    nested.push(
      ...(await prerequisiteCandidates({
        ...args,
        requirement: requirement.reference,
        depth: args.depth + 1,
      })),
    );
  }
  return nested;
}

// What a swap output is worth once the router fee and the slippage allowance are taken off.
function netOfOutputCosts(amount: bigint, slippageBps: number): bigint {
  const afterFee = 10_000n - BigInt(FEE_CONFIG.feeBips);
  const afterSlippage = 10_000n - BigInt(slippageBps);
  if (afterFee <= 0n || afterSlippage <= 0n) return 0n;
  return (amount * afterFee * afterSlippage) / 100_000_000n;
}

function spareOf(args: PrerequisiteArgs, asset: "ETH" | "USDC"): bigint {
  return args.balances[asset] > args.operating.keep[asset]
    ? args.balances[asset] - args.operating.keep[asset]
    : 0n;
}

function swapSources(args: PrerequisiteArgs): SwapSource[] {
  return [
    {
      pair: "ETH_UP",
      direction: "A_TO_B",
      maximum: spareOf(args, "ETH"),
      asset: "ETH",
    },
    {
      pair: "UP_USDC",
      direction: "B_TO_A",
      maximum: spareOf(args, "USDC"),
      asset: "USDC",
    },
  ];
}

async function swapCandidate(
  args: PrerequisiteArgs,
  purpose: ActionPurpose,
  source: SwapSource,
  amountIn: bigint,
  explanation: string,
): Promise<ActionCandidate | null> {
  let costUsd: string | null = null;
  if (source.asset === "USDC") costUsd = formatUnits(amountIn, 6);
  else {
    try {
      const usd = await quoteSwapRoute(
        args.wallet.publicClient,
        resolveSwapRoute("ETH_USDC", "A_TO_B"),
        amountIn,
      );
      costUsd = formatUnits(usd, 6);
    } catch {
      costUsd = null;
    }
  }
  const outcome = await analyzeCandidate({
    actionName: "p2e_uniswap_swap",
    input: {
      pair: source.pair,
      direction: source.direction,
      amountInRaw: amountIn.toString(),
    },
    purpose,
    wallet: args.wallet,
    config: args.config,
    stateVersion: args.stateVersion,
    explanation,
    estimatedCostUsd: costUsd,
  });
  return outcome?.candidate ?? null;
}

async function swapFundingCandidates(
  args: PrerequisiteArgs,
  purpose: ActionPurpose,
  deficit: bigint,
): Promise<ActionCandidate[]> {
  const slippageBps = args.config.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
  const sources = swapSources(args);
  const candidates: ActionCandidate[] = [];
  for (const source of sources) {
    try {
      const quote = await amountInForOutput({
        wallet: args.wallet,
        pair: source.pair,
        direction: source.direction,
        maximum: source.maximum,
        requiredOutput: deficit,
        slippageBps,
      });
      if (!quote) continue;
      const candidate = await swapCandidate(
        args,
        purpose,
        source,
        quote.amountIn,
        `Acquire the ${deficit} raw UP deficit using ${source.asset}.`,
      );
      if (candidate) candidates.push(candidate);
    } catch {
      continue;
    }
  }
  if (candidates.length > 0) return candidates;
  return ethThenUsdcCandidates(args, purpose, deficit, sources, slippageBps);
}

// Neither source covers the shortfall alone: spare ETH goes first (it already keeps a gas reserve) and USDC covers only what is left.
async function ethThenUsdcCandidates(
  args: PrerequisiteArgs,
  purpose: ActionPurpose,
  deficit: bigint,
  sources: SwapSource[],
  slippageBps: number,
): Promise<ActionCandidate[]> {
  const eth = sources.find((source) => source.asset === "ETH");
  const usdc = sources.find((source) => source.asset === "USDC");
  if (!eth || !usdc || eth.maximum <= 0n || usdc.maximum <= 0n) return [];
  try {
    const ethOut = await quoteSwapRoute(
      args.wallet.publicClient,
      resolveSwapRoute(eth.pair, eth.direction),
      eth.maximum,
    );
    const ethNet = netOfOutputCosts(ethOut, slippageBps);
    if (ethNet <= 0n || ethNet >= deficit) return [];
    const rest = await amountInForOutput({
      wallet: args.wallet,
      pair: usdc.pair,
      direction: usdc.direction,
      maximum: usdc.maximum,
      requiredOutput: deficit - ethNet,
      slippageBps,
    });
    if (!rest) return [];
    const candidate = await swapCandidate(
      args,
      purpose,
      eth,
      eth.maximum,
      `Swap the wallet's spare ETH toward the ${deficit} raw UP deficit; USDC covers the rest.`,
    );
    return candidate ? [candidate] : [];
  } catch {
    return [];
  }
}

type OperatingAsset = "ETH" | "USDC";

function isOperatingAsset(
  requirement: RequirementReference,
): requirement is Extract<RequirementReference, { kind: "asset" }> & {
  asset: OperatingAsset;
} {
  return (
    requirement.kind === "asset" &&
    (requirement.asset === "ETH" || requirement.asset === "USDC")
  );
}

// The UP a swap into `asset` needs: what the target buys back, widened and then confirmed by a forward quote.
async function upInForOutput(
  args: PrerequisiteArgs,
  asset: OperatingAsset,
  requiredOutput: bigint,
  slippageBps: number,
) {
  const pair = asset === "ETH" ? "ETH_UP" : "UP_USDC";
  const direction = asset === "ETH" ? "B_TO_A" : "A_TO_B";
  const client = args.wallet.publicClient;
  const target = grossUpForOutputCosts(requiredOutput, slippageBps);
  let amountIn = await quoteSwapRoute(
    client,
    resolveSwapRoute(pair, direction === "A_TO_B" ? "B_TO_A" : "A_TO_B"),
    target,
  );
  for (let attempt = 0; attempt < 4; attempt += 1) {
    amountIn = (amountIn * 105n) / 100n + 1n;
    const output = await quoteSwapRoute(
      client,
      resolveSwapRoute(pair, direction),
      amountIn,
    );
    if (output >= target) return { pair, direction, amountIn } as const;
  }
  return null;
}

const DIRECT_SWAP_BUFFER_BPS = 500;

// Straight across, since going through UP pays two pools and a second transaction; the spare caps the swap and is never its size.
async function directFundingCandidates(
  args: PrerequisiteArgs,
  purpose: ActionPurpose,
  asset: OperatingAsset,
  deficit: bigint,
): Promise<ActionCandidate[]> {
  const sourceAsset = asset === "USDC" ? "ETH" : "USDC";
  const source: SwapSource = {
    pair: "ETH_USDC",
    direction: asset === "USDC" ? "A_TO_B" : "B_TO_A",
    maximum: spareOf(args, sourceAsset),
    asset: sourceAsset,
  };
  const slippageBps = args.config.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
  try {
    let quote = null;
    for (const bufferBps of [DIRECT_SWAP_BUFFER_BPS, undefined]) {
      quote = await amountInForOutput({
        wallet: args.wallet,
        pair: source.pair,
        direction: source.direction,
        maximum: source.maximum,
        requiredOutput: deficit,
        slippageBps,
        bufferBps,
      });
      if (quote) break;
    }
    if (!quote) return [];
    const candidate = await swapCandidate(
      args,
      purpose,
      source,
      quote.amountIn,
      `Swap spare ${sourceAsset} for the ${deficit} raw ${asset} this run is short of.`,
    );
    return candidate && !args.rejected?.has(candidate.candidateId)
      ? [candidate]
      : [];
  } catch {
    return [];
  }
}

// ETH and USDC pay for the run itself: the other covers a shortfall when it can, else UP does and the usual routes supply that UP.
async function operatingFundingCandidates(
  args: PrerequisiteArgs,
  purpose: ActionPurpose,
  asset: OperatingAsset,
  deficit: bigint,
): Promise<ActionCandidate[]> {
  const direct = await directFundingCandidates(args, purpose, asset, deficit);
  if (direct.length > 0) return direct;
  try {
    const swap = await upInForOutput(
      args,
      asset,
      deficit,
      args.config.slippageBps ?? DEFAULT_SLIPPAGE_BPS,
    );
    if (!swap) return [];
    return chainedCandidates(args, purpose, {
      actionName: "p2e_uniswap_swap",
      input: {
        pair: swap.pair,
        direction: swap.direction,
        amountInRaw: swap.amountIn.toString(),
      },
      explanation: `Swap UP for the ${deficit} raw ${asset} this run is short of.`,
    });
  } catch {
    return [];
  }
}

// Same order as the rebalance feature: spare DG is sold first and swaps cover what the vendor cannot.
async function upFundingCandidates(
  args: PrerequisiteArgs,
  purpose: ActionPurpose,
  deficit: bigint,
): Promise<ActionCandidate[]> {
  const sale = await planVendorSale(args, deficit);
  if (sale?.firstDg) {
    const covers = sale.remainingUp === 0n;
    // A sale the daily limit cuts short is only started when swaps can finish the job.
    const finishable =
      covers ||
      (await swapFundingCandidates(args, purpose, sale.remainingUp)).length > 0;
    if (finishable) {
      const candidate = await vendorSellCandidate(
        args,
        purpose,
        deficit,
        sale.firstDg,
        !covers,
      );
      if (candidate && !args.rejected?.has(candidate.candidateId))
        return [candidate];
    }
  }
  const swaps = await swapFundingCandidates(args, purpose, deficit);
  if (swaps.length > 0) return swaps;
  if (sale?.resetAt != null && args.waits)
    args.waits.push({
      resetAt: sale.resetAt,
      requiredRaw: BigInt(args.requirement.requiredRaw),
      deficitRaw: deficit,
      swapCoverRaw: await spareSwapCover(args, deficit),
    });
  return [];
}

// What every spare ETH and USDC would buy in UP, net of the router fee and slippage allowance.
// Null when no source quoted, or when swaps that could close the gap were not usable, so no figure contradicts the wait.
async function spareSwapCover(
  args: PrerequisiteArgs,
  deficit: bigint,
): Promise<bigint | null> {
  const slippageBps = args.config.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
  let total = 0n;
  let quoted = false;
  let failed = false;
  for (const source of swapSources(args)) {
    if (source.maximum <= 0n) continue;
    try {
      const out = await quoteSwapRoute(
        args.wallet.publicClient,
        resolveSwapRoute(source.pair, source.direction),
        source.maximum,
      );
      total += netOfOutputCosts(out, slippageBps);
      quoted = true;
    } catch {
      failed = true;
    }
  }
  if (failed && !quoted) return null;
  return total < deficit ? total : null;
}

// Reuses the rebalance planner's vendor model so daily limits, liquidity and the minimum sale are honoured.
async function planVendorSale(
  args: PrerequisiteArgs,
  deficit: bigint,
): Promise<VendorSalePlan | null> {
  try {
    const state = await readVendorSaleState(args.wallet);
    if (!state) return null;
    const held = args.balances;
    const withRefill = held.DG + (args.refillDg ?? 0n);
    const reserved = args.reservedDg ?? 0n;
    const keepable = withRefill > reserved ? withRefill - reserved : 0n;
    const spendableDg = keepable < held.DG ? keepable : held.DG;
    if (spendableDg === 0n) return null;
    const target = held.UP + deficit;
    const snapshotFor = (vendor: VendorSnapshot) => ({
      walletAddress: args.wallet.address as `0x${string}`,
      chainId: 8453,
      timestamp: state.timestamp,
      blockNumber: 0n,
      up: held.UP,
      dg: spendableDg,
      eth: held.ETH,
      usdc: held.USDC,
      upDecimals: 18,
      dgDecimals: 18,
      vendor,
    });
    const plan = allocateVendor(snapshotFor(state.vendor), target);
    let resetAt: bigint | null = null;
    if (plan.deficit > 0n && plan.resetAt !== undefined) {
      const afterReset = allocateVendor(
        snapshotFor({
          ...state.vendor,
          user: { ...state.vendor.user, dailySoldAmount: 0n },
        }),
        target,
      );
      if (afterReset.deficit === 0n) resetAt = plan.resetAt;
    }
    return {
      firstDg: plan.legs[0]?.amountIn ?? null,
      remainingUp: plan.deficit,
      resetAt,
    };
  } catch {
    return null;
  }
}

async function vendorSellCandidate(
  args: PrerequisiteArgs,
  purpose: ActionPurpose,
  deficit: bigint,
  amountDg: bigint,
  partial: boolean,
): Promise<ActionCandidate | null> {
  try {
    const outcome = await analyzeCandidate({
      actionName: "p2e_vendor_sell",
      input: { amountRaw: amountDg.toString() },
      purpose,
      wallet: args.wallet,
      config: args.config,
      stateVersion: args.stateVersion,
      explanation: `Sell DG ${partial ? "toward" : "to cover"} the ${deficit} raw UP deficit.`,
    });
    return outcome?.candidate ?? null;
  } catch {
    return null;
  }
}

function resetTimeText(resetAt: bigint, timeZone?: string): string {
  return localTimeText(new Date(Number(resetAt) * 1000), timeZone);
}

function wholeUp(raw: bigint): string {
  return Math.round(Number(formatUnits(raw, 18))).toLocaleString("en-US");
}

function saleLimitWaitFacts(
  wait: VendorSaleWait,
  timeZone?: string,
): SaleLimitWaitFacts {
  return {
    asset: "UP",
    required: formatUnits(wait.requiredRaw, 18),
    held: formatUnits(wait.requiredRaw - wait.deficitRaw, 18),
    shortfall: formatUnits(wait.deficitRaw, 18),
    ...(wait.swapCoverRaw !== null
      ? { spareEthAndUsdcBuy: formatUnits(wait.swapCoverRaw, 18) }
      : {}),
    saleLimitResetsAt: new Date(Number(wait.resetAt) * 1000).toISOString(),
    saleLimitResetsAtLocal: resetTimeText(wait.resetAt, timeZone),
  };
}

function saleLimitWaitMessage(wait: VendorSaleWait, timeZone?: string) {
  const need = `This needs ${wholeUp(wait.requiredRaw)} UP and the wallet holds ${wholeUp(wait.requiredRaw - wait.deficitRaw)}.`;
  const swaps =
    wait.swapCoverRaw === null
      ? ""
      : wait.swapCoverRaw > 0n
        ? ` Swapping the spare ETH and USDC would buy about ${wholeUp(wait.swapCoverRaw)} of the ${wholeUp(wait.deficitRaw)} UP gap.`
        : ` There is no spare ETH or USDC to swap toward the ${wholeUp(wait.deficitRaw)} UP gap.`;
  return `${need}${swaps} The rest needs a DG sale, and the vendor's daily sale limit resets at ${resetTimeText(wait.resetAt, timeZone)}.`;
}

function dgGained(analysis: ActionAnalysis): bigint {
  return analysis.effects.reduce((total, effect) => {
    const change = BigInt(effect.estimatedChangeRaw);
    return effect.asset?.asset === "DG" && change > 0n ? total + change : total;
  }, 0n);
}

export async function observeCandidates(args: {
  wallet: ReadOnlyAgentWallet;
  config: RunnerConfig;
  tasks: CandidateTask[];
  settledTaskIds?: ReadonlySet<string>;
  rejectedCandidateIds?: ReadonlySet<string>;
}): Promise<CandidateObservation> {
  const [balances, blockNumber] = await Promise.all([
    readBalances(
      args.wallet,
      args.tasks.every(
        (task) =>
          task.taskType === "uniswap_swap" &&
          task.taskConfig.pair === "ETH_USDC",
      ),
    ),
    args.wallet.publicClient.getBlockNumber(),
  ]);
  const version = stateVersion(balances);
  const candidates: ActionCandidate[] = [];
  const ownerBlockers: CandidateObservation["ownerBlockers"] = [];
  const fatalBlockers: CandidateObservation["fatalBlockers"] = [];
  const timeBlockers: NonNullable<CandidateObservation["timeBlockers"]> = [];
  const analysed: Array<{ task: CandidateTask; analysis: ActionAnalysis }> = [];
  const assetRequirements: Record<Asset, bigint> = {
    ETH: 0n,
    USDC: 0n,
    UP: 0n,
    DG: 0n,
  };

  for (const task of args.tasks) {
    if (args.settledTaskIds?.has(task.id)) continue;
    const action = actionForTaskType(task.taskType);
    if (!action || !action.analyze || !action.inputSchema) {
      ownerBlockers.push({
        taskId: task.id,
        code: "OWNER_ACTION_REQUIRED",
        message: `Task type ${task.taskType} must be completed in the app.`,
      });
      continue;
    }
    if (!action.supportsNetwork(args.config.chainId)) {
      fatalBlockers.push({
        taskId: task.id,
        code: "UNSUPPORTED_CHAIN",
        message: `${task.taskType} is not supported on this chain.`,
      });
      continue;
    }
    if (!signedPolicyPermits(args.config, action)) {
      fatalBlockers.push({
        taskId: task.id,
        code: "ACTION_NOT_AUTHORIZED",
        message: `The signed policy does not authorize ${action.name} version ${action.version}.`,
      });
      continue;
    }

    let input: unknown;
    try {
      input = action.parseTaskConfig(task.taskConfig);
    } catch (error) {
      fatalBlockers.push({
        taskId: task.id,
        code: "INVALID_TASK_CONFIG",
        message: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    const purpose: ActionPurpose = { kind: "quest_task", taskId: task.id };
    const analysis = await action.analyze(
      {
        wallet: args.wallet,
        config: args.config,
        purpose,
        stateVersion: version,
      },
      input,
    );
    if (analysis.executableNow) {
      const inputRecord = input as Record<string, unknown>;
      const candidate = actionCandidateSchema.parse({
        candidateId: candidateId({
          actionName: action.name,
          version: action.version,
          purpose,
          input: inputRecord,
          stateVersion: version,
        }),
        actionName: action.name,
        actionVersion: action.version,
        purpose,
        input: inputRecord,
        analysis,
        stateVersion: version,
        estimatedCostUsd: QUEST_TASK_API_COST_USD,
        usefulEffects: 1,
        rank: 1,
        explanation: `Complete quest task “${task.title}”.`,
        expiresAt: analysis.quote.expiresAt,
      });
      candidates.push(candidate);
    }

    for (const blocker of analysis.blockers) {
      if (blocker.resolution === "owner") {
        const deficits = analysis.requirements
          .map((requirement) => requirement.deficit)
          .filter((deficit): deficit is NonNullable<typeof deficit> =>
            Boolean(deficit),
          );
        ownerBlockers.push({
          taskId: task.id,
          code: blocker.code,
          message: blocker.message,
          ...(deficits.length > 0 ? { deficits } : {}),
        });
      }
      if (blocker.resolution === "fatal")
        fatalBlockers.push({
          taskId: task.id,
          code: blocker.code,
          message: blocker.message,
        });
      if (blocker.resolution === "time")
        timeBlockers.push({
          taskId: task.id,
          code: blocker.code,
          message: blocker.message,
        });
    }
    for (const requirement of analysis.requirements) {
      if (requirement.reference.kind === "asset")
        assetRequirements[requirement.reference.asset] += BigInt(
          requirement.reference.requiredRaw,
        );
    }
    analysed.push({ task, analysis });
  }

  // After every task is read, so a funding sale knows how much DG the quest still needs.
  const operating = operatingNeeds(
    args.config,
    assetRequirements,
    analysed.length,
  );
  const funding = {
    wallet: args.wallet,
    config: args.config,
    balances,
    stateVersion: version,
    depth: 0,
    operating,
    reservedDg: assetRequirements.DG,
    rejected: args.rejectedCandidateIds,
  };
  for (const { task, analysis } of analysed) {
    let prerequisitesFound = 0;
    const waits: VendorSaleWait[] = [];
    for (const requirement of analysis.requirements) {
      if (isOperatingAsset(requirement.reference)) continue;
      const prerequisites = await prerequisiteCandidates({
        ...funding,
        taskId: task.id,
        requirement: requirement.reference,
        refillDg: dgGained(analysis),
        waits,
      });
      prerequisitesFound += prerequisites.length;
      candidates.push(...prerequisites);
    }
    // Shortfalls of ETH and USDC are settled once for the whole run, below.
    const short = analysis.requirements.filter(
      (item) => BigInt(item.reference.deficitRaw) > 0n,
    );
    const operatingOnly =
      short.length > 0 &&
      short.every((item) => isOperatingAsset(item.reference));
    const unfunded = operatingOnly
      ? undefined
      : analysis.blockers.find((item) => item.resolution === "agent");
    if (prerequisitesFound === 0 && unfunded) {
      const blocker = unfunded;
      const shortAsset = /^INSUFFICIENT_(UP|DG|USDC|ETH)$/.exec(
        blocker.code,
      )?.[1];
      const deficits = analysis.requirements
        .map((requirement) => requirement.deficit)
        .filter((deficit): deficit is NonNullable<typeof deficit> =>
          Boolean(deficit),
        );
      const wait = waits.reduce<VendorSaleWait | null>(
        (earliest, candidate) =>
          earliest === null || candidate.resetAt < earliest.resetAt
            ? candidate
            : earliest,
        null,
      );
      if (wait !== null) {
        timeBlockers.push({
          taskId: task.id,
          code: "VENDOR_SALE_LIMIT_REACHED",
          message: saleLimitWaitMessage(wait, args.config.ownerTimeZone),
          facts: saleLimitWaitFacts(wait, args.config.ownerTimeZone),
        });
      } else {
        ownerBlockers.push({
          taskId: task.id,
          code: "OWNER_PREREQUISITE_UNAVAILABLE",
          message: `The agent can't cover the ${shortAsset ?? "funds"} this quest needs with what its wallet holds.`,
          ...(deficits.length > 0 ? { deficits } : {}),
        });
      }
    }
  }
  for (const asset of ["USDC", "ETH"] as const) {
    const deficit = operating.need[asset] - balances[asset];
    const owner = (
      analysed.find(({ analysis }) =>
        analysis.requirements.some(
          (item) =>
            item.reference.kind === "asset" && item.reference.asset === asset,
        ),
      ) ?? analysed[0]
    )?.task;
    if (deficit <= 0n || !owner) continue;
    const rotation = await prerequisiteCandidates({
      ...funding,
      taskId: owner.id,
      requirement: {
        kind: "asset",
        asset,
        requiredRaw: operating.need[asset].toString(),
        deficitRaw: deficit.toString(),
      },
    });
    candidates.push(...rotation);
    if (rotation.length === 0) {
      ownerBlockers.push({
        taskId: owner.id,
        code: "OWNER_PREREQUISITE_UNAVAILABLE",
        message: `The agent can't cover the ${asset} this quest needs with what its wallet holds.`,
        deficits: [
          assetAmount(asset, deficit, assetDecimals[asset], tokenFor(asset)),
        ],
      });
    }
  }
  const taskOrder = new Map(args.tasks.map((task, index) => [task.id, index]));
  ownerBlockers.sort(
    (a, b) => (taskOrder.get(a.taskId) ?? 0) - (taskOrder.get(b.taskId) ?? 0),
  );

  const unique = new Map(
    candidates.map((candidate) => [candidate.candidateId, candidate]),
  );
  const filtered = [...unique.values()].filter(
    (candidate) => !args.rejectedCandidateIds?.has(candidate.candidateId),
  );
  return {
    stateVersion: version,
    blockNumber: blockNumber.toString(),
    balances: (["ETH", "USDC", "UP", "DG"] as const).map((asset) =>
      assetAmount(
        asset,
        balances[asset],
        assetDecimals[asset],
        tokenFor(asset),
      ),
    ),
    assetRequirements: {
      ETH: assetRequirements.ETH.toString(),
      USDC: assetRequirements.USDC.toString(),
      UP: assetRequirements.UP.toString(),
      DG: assetRequirements.DG.toString(),
    },
    candidates: rankCandidates(filtered),
    ownerBlockers,
    fatalBlockers,
    timeBlockers,
  };
}

class TransactionJournalError extends Error {}

async function journal<T>(
  callback: (value: T) => Promise<void>,
  value: T,
): Promise<void> {
  try {
    await callback(value);
  } catch (error) {
    throw new TransactionJournalError(
      error instanceof Error ? error.message : String(error),
    );
  }
}

export async function executeCandidate(args: {
  candidate: ActionCandidate;
  expectedStateVersion: string;
  wallet: AgentWallet;
  config: RunnerConfig;
  onApprovalTransaction?: ActionContext["onApprovalTransaction"];
  onTransactionPrepared?: ActionContext["onTransactionPrepared"];
  onTransactionSubmitted?: ActionContext["onTransactionSubmitted"];
}) {
  const candidate = actionCandidateSchema.parse(args.candidate);
  if (candidate.stateVersion !== args.expectedStateVersion) {
    return actionResultSchema.parse({
      status: "state_changed",
      code: "STALE_CANDIDATE",
      message: "The candidate was derived from older state.",
    });
  }
  if (candidate.expiresAt && Date.parse(candidate.expiresAt) <= Date.now()) {
    return actionResultSchema.parse({
      status: "state_changed",
      code: "QUOTE_EXPIRED",
      message: "The candidate quote expired.",
    });
  }
  const action = actionByName(candidate.actionName);
  if (
    !action ||
    action.version !== candidate.actionVersion ||
    !action.inputSchema ||
    !action.analyze
  ) {
    return actionResultSchema.parse({
      status: "fatal_error",
      code: "ACTION_VERSION_UNAVAILABLE",
      message: "The candidate action is unavailable.",
    });
  }
  if (!signedPolicyPermits(args.config, action)) {
    return actionResultSchema.parse({
      status: "fatal_error",
      code: "ACTION_NOT_AUTHORIZED",
      message: `The signed policy does not authorize ${action.name} version ${action.version}.`,
    });
  }
  const input = action.inputSchema.parse(candidate.input);
  let currentAnalysis: ActionAnalysis;
  try {
    currentAnalysis = await action.analyze(
      {
        wallet: args.wallet,
        config: args.config,
        purpose: candidate.purpose,
        stateVersion: candidate.stateVersion,
      },
      input,
    );
  } catch (error) {
    return actionResultSchema.parse({
      status: "retryable_error",
      code: "REVALIDATION_UNAVAILABLE",
      message:
        error instanceof Error
          ? error.message
          : "Candidate revalidation was unavailable.",
      retryClass: "rpc",
      retryAfterMs: 1_000,
    });
  }
  const slippageBps = args.config.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
  const effectsWorsened = effectsWorsenedBeyond(
    candidate.analysis,
    currentAnalysis,
    slippageBps,
  );
  if (
    !currentAnalysis.executableNow ||
    analysisState(currentAnalysis) !== analysisState(candidate.analysis) ||
    effectsWorsened
  ) {
    return actionResultSchema.parse({
      status: "state_changed",
      code: "STALE_CANDIDATE",
      message: "The balances or protocol state changed after observation.",
    });
  }
  let submitted:
    | Parameters<NonNullable<ActionContext["onTransactionSubmitted"]>>[0]
    | undefined;
  let result;
  try {
    result = await action.execute(
      {
        wallet: args.wallet,
        config: args.config,
        purpose: candidate.purpose,
        stateVersion: candidate.stateVersion,
        onApprovalTransaction: args.onApprovalTransaction
          ? (value) => journal(args.onApprovalTransaction!, value)
          : undefined,
        onTransactionPrepared: args.onTransactionPrepared
          ? (value) => journal(args.onTransactionPrepared!, value)
          : undefined,
        onTransactionSubmitted: async (value) => {
          submitted = value;
          if (args.onTransactionSubmitted) {
            await journal(args.onTransactionSubmitted, value);
          }
        },
      },
      input,
    );
  } catch (error) {
    if (error instanceof TransactionJournalError) throw error;
    if (submitted) {
      return actionResultSchema.parse({ status: "submitted", ...submitted });
    }
    const message = error instanceof Error ? error.message : String(error);
    const normalized = message.toLowerCase();
    if (normalized.includes("insufficient funds")) {
      return actionResultSchema.parse({
        status: "owner_required",
        code: "INSUFFICIENT_FUNDS",
        message,
      });
    }
    return actionResultSchema.parse({
      status: "state_changed",
      code: normalized.includes("cooldown")
        ? "PROTOCOL_COOLDOWN"
        : normalized.includes("paused")
          ? "PROTOCOL_PAUSED"
          : "SIMULATION_REJECTED",
      message,
    });
  }
  if (!("status" in result)) {
    return actionResultSchema.parse({
      status: "submitted",
      txHash: result.txHash,
      approvals: result.approvals ?? [],
    });
  }
  return actionResultSchema.parse(result);
}
