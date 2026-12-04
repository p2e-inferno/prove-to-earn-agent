import {
  RECENT_SWAPS_QUERY,
  VENDOR_ACTIVITY_QUERY,
  normalizeSwaps,
  normalizeVendorActivity,
  readSubgraphMeta,
  type SubgraphSwap,
  type VendorAccountTotals,
  type VendorEvent,
} from "@vendor/graph-queries";
import { querySubgraph } from "@vendor/graph-client";
import { getStageLabel } from "@vendor/blockchain/vendor-constants";
import type { RunnerConfig } from "./config";
import { AGENT_REQUEST_TIMEOUT_MS } from "./timeouts";
import type { AgentWallet } from "./wallet";

export interface AgentHistory {
  swaps: SubgraphSwap[];
  vendorEvents: VendorEvent[];
  vendorTotals: VendorAccountTotals[];
  sources: {
    uniswap: HistorySourceState;
    vendor: HistorySourceState;
  };
}

export interface HistorySourceState {
  available: boolean;
  blockNumber: string | null;
  lagBlocks: number | null;
  hasIndexingErrors: boolean;
}

const HISTORY_LIMIT = 10;

export async function fetchAgentHistory(
  wallet: {
    address: AgentWallet["address"];
    publicClient: Pick<AgentWallet["publicClient"], "getBlockNumber">;
  },
  config: Pick<
    RunnerConfig,
    "graphGatewayUrl" | "graphUniswapSubgraphId" | "graphVendorSubgraphId"
  >,
): Promise<AgentHistory> {
  const address = wallet.address.toLowerCase();
  const queryOptions = {
    gatewayUrl: config.graphGatewayUrl,
    timeoutMs: AGENT_REQUEST_TIMEOUT_MS,
  };
  const [swapsResult, vendorResult, currentBlock] = await Promise.all([
    querySubgraph({
      ...queryOptions,
      subgraphId: config.graphUniswapSubgraphId,
      query: RECENT_SWAPS_QUERY,
      variables: { origins: [address], first: HISTORY_LIMIT },
    }),
    querySubgraph({
      ...queryOptions,
      subgraphId: config.graphVendorSubgraphId,
      query: VENDOR_ACTIVITY_QUERY,
      variables: { accounts: [address], first: HISTORY_LIMIT },
    }),
    wallet.publicClient.getBlockNumber(),
  ]);
  const swaps = swapsResult.ok ? swapsResult.data : null;
  const vendor = vendorResult.ok ? vendorResult.data : null;

  const activity = normalizeVendorActivity(vendor);
  const sourceState = (data: unknown): HistorySourceState => {
    const meta = readSubgraphMeta(data);
    const indexedBlock = meta?.blockNumber ? BigInt(meta.blockNumber) : null;
    return {
      available: data !== null && data !== undefined && Boolean(meta),
      blockNumber: meta?.blockNumber ?? null,
      lagBlocks:
        indexedBlock === null
          ? null
          : Number(
              currentBlock > indexedBlock ? currentBlock - indexedBlock : 0n,
            ),
      hasIndexingErrors: meta?.hasIndexingErrors ?? false,
    };
  };
  return {
    swaps: normalizeSwaps(swaps),
    vendorEvents: activity.events,
    vendorTotals: activity.totals,
    sources: {
      uniswap: sourceState(swaps),
      vendor: sourceState(vendor),
    },
  };
}

/** One line the narration can use without restating the whole history. */
export function summarizeHistory(history: AgentHistory): string | null {
  const parts: string[] = [];
  if (history.swaps.length) {
    parts.push(`${history.swaps.length} recent swap(s) on record`);
  }
  if (history.vendorTotals.length) {
    const stage = Math.max(...history.vendorTotals.map((t) => t.stage));
    parts.push(`Vendor stage: ${getStageLabel(stage)}`);
  }
  if (history.vendorEvents.length) {
    parts.push(`${history.vendorEvents.length} recent vendor action(s)`);
  }
  const stale = Object.entries(history.sources ?? {})
    .filter(
      ([, state]) => state.hasIndexingErrors || (state.lagBlocks ?? 0) > 600,
    )
    .map(([name]) => name);
  if (stale.length) parts.push(`${stale.join(" and ")} history may be stale`);
  return parts.length ? parts.join("; ") : null;
}
