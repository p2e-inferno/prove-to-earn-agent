import { withTimeout } from "@vendor/with-timeout";
import { getLogger } from "@vendor/logger";

const log = getLogger("agent-runner:fetch");

export const AGENT_REQUEST_TIMEOUT_MS = 60_000;
// A paying request settles on-chain through the facilitator before it responds.
export const AGENT_SETTLEMENT_TIMEOUT_MS = 90_000;
export const WALLET_PROVIDER_TIMEOUT = "WALLET_PROVIDER_TIMEOUT";

export const GATEWAY_REDIRECTED = "GATEWAY_REDIRECTED";
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

// A followed redirect to another host drops the bearer header, so the gateway would answer as if no session existed.
export async function agentFetch(
  url: string,
  init: RequestInit,
  timeoutMs: number = AGENT_REQUEST_TIMEOUT_MS,
): Promise<Response> {
  const response = await fetch(url, {
    ...init,
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (REDIRECT_STATUSES.has(response.status)) {
    log.error("gateway.redirected", {
      status: response.status,
      from: new URL(url).origin,
      to: response.headers.get("location"),
    });
    throw new Error(GATEWAY_REDIRECTED);
  }
  return response;
}

export function walletProviderCall<T>(operation: PromiseLike<T>): Promise<T> {
  return withTimeout(
    operation,
    AGENT_REQUEST_TIMEOUT_MS,
    WALLET_PROVIDER_TIMEOUT,
  );
}
