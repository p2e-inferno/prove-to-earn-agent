import type { AgentLookup, PublicAgentProfile } from "./types";

export class AgentLookupError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | null,
  ) {
    super(code ?? `AGENT_LOOKUP_FAILED_${status}`);
    this.name = "AgentLookupError";
  }
}

export function createAgentLookup({
  baseUrl = "",
  fetch: fetchImpl = (input, init) => fetch(input, init),
}: {
  // Origin of the P2E Inferno app; empty for same-origin requests.
  baseUrl?: string;
  fetch?: typeof fetch;
} = {}): AgentLookup {
  const root = baseUrl.replace(/\/+$/, "");
  return async (ensName, offset) => {
    const response = await fetchImpl(
      `${root}/api/agents/lookup?name=${encodeURIComponent(ensName)}&offset=${offset}`,
      { headers: { accept: "application/json" } },
    );
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
      throw new AgentLookupError(
        response.status,
        typeof body?.error === "string" ? body.error : null,
      );
    }
    return (await response.json()) as PublicAgentProfile;
  };
}
