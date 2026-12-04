import { getLogger } from "@vendor/logger";

const log = getLogger("lib:graph:client");

const DEFAULT_GATEWAY = "https://gateway.thegraph.com";
const TIMEOUT_MS = 10_000;

export type GraphResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: GraphErrorCode };

export type GraphErrorCode =
  | "GRAPH_NOT_CONFIGURED"
  | "GRAPH_UNREACHABLE"
  | "GRAPH_QUERY_FAILED";

export interface GraphQueryOptions {
  subgraphId: string | undefined;
  query: string;
  variables?: Record<string, unknown>;
  timeoutMs?: number;
  gatewayUrl?: string;
}

export async function querySubgraph<T>({
  subgraphId,
  query,
  variables,
  timeoutMs = TIMEOUT_MS,
  gatewayUrl,
}: GraphQueryOptions): Promise<GraphResult<T>> {
  const apiKey = process.env.GRAPH_API_KEY?.trim();
  if (!apiKey || !subgraphId) {
    return { ok: false, code: "GRAPH_NOT_CONFIGURED" };
  }

  const gateway = (
    gatewayUrl ||
    process.env.GRAPH_GATEWAY_URL ||
    DEFAULT_GATEWAY
  ).replace(/\/+$/, "");

  let response: Response;
  try {
    response = await fetch(`${gateway}/api/subgraphs/id/${subgraphId}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({ query, variables: variables ?? {} }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    log.error("Subgraph request failed", { error });
    return { ok: false, code: "GRAPH_UNREACHABLE" };
  }

  if (!response.ok) {
    // Status only: the body can echo the query and the key's account context.
    log.error("Subgraph responded with an error status", {
      status: response.status,
    });
    return { ok: false, code: "GRAPH_QUERY_FAILED" };
  }

  const body = (await response.json().catch(() => null)) as {
    data?: T;
    errors?: unknown;
  } | null;

  if (!body || body.errors || body.data === undefined) {
    log.error("Subgraph returned GraphQL errors", { errors: body?.errors });
    return { ok: false, code: "GRAPH_QUERY_FAILED" };
  }

  return { ok: true, data: body.data };
}
