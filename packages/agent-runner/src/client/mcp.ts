import { randomUUID } from "crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { AgentPaymentError, AgentSessionError, type AgentSession } from "../session";
import { GATEWAY_REDIRECTED } from "../timeouts";

// The backend refuses hosted execution commands for local agents, so the model never sees them.
const MANAGED_EXECUTION_TOOL = /^agent_run_/;

export interface RemoteTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface RemoteToolResult {
  ok: boolean;
  result: unknown;
  code?: string;
}

export class McpEndpointError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpEndpointError";
  }
}

function headerRecord(headers: RequestInit["headers"]): Record<string, string> {
  const record: Record<string, string> = {};
  new Headers(headers).forEach((value, key) => {
    record[key] = value;
  });
  return record;
}

// Talks only to the trusted origin; SDK headers, body and the server's response pass through unchanged.
export function createMcpFetch(
  session: Pick<AgentSession, "request">,
  trustedOrigin: string,
): FetchLike {
  const origin = new URL(trustedOrigin).origin;
  return async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.origin !== origin) {
      throw new McpEndpointError(
        `Refusing to send credentials to ${url.origin}; only ${origin} is trusted.`,
      );
    }
    const method = (init.method ?? "GET").toUpperCase();
    // The endpoint is stateless and POST-only: answer the SSE probe and session DELETE locally.
    if (method !== "POST") {
      return new Response(null, { status: 405, headers: { allow: "POST" } });
    }
    if (init.body !== undefined && typeof init.body !== "string") {
      throw new McpEndpointError("MCP request bodies must be JSON strings");
    }
    const headers = headerRecord(init.headers);
    delete headers.authorization;
    headers["idempotency-key"] = randomUUID();
    return session.request(url.toString(), {
      method: "POST",
      headers,
      ...(init.body !== undefined ? { body: init.body } : {}),
    });
  };
}

// The SDK keeps the HTTP status in StreamableHTTPError.code and the response body in its message.
function httpFailure(error: unknown, message: string): { status: number; body: string } | null {
  if (error instanceof StreamableHTTPError && error.code !== undefined && error.code > 0) {
    return {
      status: error.code,
      body: message.replace(/^Streamable HTTP error: (Error POSTing to endpoint: )?/, ""),
    };
  }
  const legacy = /HTTP (\d{3})\)?:?\s*([\s\S]*)$/.exec(message);
  return legacy ? { status: Number(legacy[1]), body: legacy[2] ?? "" } : null;
}

export function describeMcpFailure(error: unknown): { code: string; message: string } {
  if (error instanceof AgentSessionError) {
    return { code: error.code, message: error.message };
  }
  if (error instanceof AgentPaymentError) {
    return { code: error.code, message: error.message };
  }
  if (error instanceof McpEndpointError) {
    return { code: "MCP_ENDPOINT_UNTRUSTED", message: error.message };
  }
  const message = error instanceof Error ? error.message : String(error);
  if (message === GATEWAY_REDIRECTED) {
    return {
      code: "GATEWAY_MISCONFIGURED",
      message:
        "The P2E gateway redirected the request. Set P2E_GATEWAY_URL to the final address.",
    };
  }
  const http = httpFailure(error, message);
  if (http) {
    const { status } = http;
    let code: string | undefined;
    let rpcError: { code?: unknown; message?: unknown } | undefined;
    try {
      const body = JSON.parse(http.body) as { code?: unknown; error?: unknown };
      code =
        typeof body.code === "string"
          ? body.code
          : typeof body.error === "string"
            ? body.error
            : undefined;
      if (body.error && typeof body.error === "object") rpcError = body.error;
    } catch {
      code = undefined;
    }
    if (status === 401) {
      return {
        code: "AUTHORIZATION_REQUIRED",
        message:
          "P2E Inferno did not accept this agent's session. The owner may still need to complete agent authorization on the website.",
      };
    }
    if (code === "AUTHORIZATION_REQUIRED" || code === "POLICY_DENIED") {
      return {
        code,
        message:
          code === "AUTHORIZATION_REQUIRED"
            ? "The owner has not activated an authorization for this agent yet. Complete it on the P2E Inferno website."
            : "The agent's signed authorization does not allow this. The owner can update it on the P2E Inferno website.",
      };
    }
    if (status === 429) {
      return { code: "RATE_LIMITED", message: "P2E Inferno is rate limiting this agent; try again shortly." };
    }
    if (status === 404) {
      return { code: "MCP_UNAVAILABLE", message: "The P2E Inferno MCP endpoint is not enabled at this address." };
    }
    if (status >= 500) {
      return { code: code ?? "PLATFORM_UNAVAILABLE", message: `P2E Inferno is unavailable (HTTP ${status}).` };
    }
    if (typeof rpcError?.code === "number") {
      return {
        code: "MCP_REQUEST_REJECTED",
        message: `JSON-RPC ${rpcError.code}${typeof rpcError.message === "string" ? ` ${rpcError.message}` : ""} (HTTP ${status})`,
      };
    }
    return { code: code ?? `HTTP_${status}`, message };
  }
  if (/fetch failed|ECONNREFUSED|ENOTFOUND|TimeoutError|aborted/i.test(message)) {
    return { code: "PLATFORM_UNAVAILABLE", message: `Could not reach P2E Inferno: ${message}` };
  }
  return { code: "MCP_ERROR", message };
}

export class P2eMcpClient {
  private readonly client = new Client({
    name: "prove-to-earn-agent",
    version: "0.1.0",
  });
  private connected = false;

  constructor(
    private readonly options: {
      session: Pick<AgentSession, "request">;
      endpoint: string;
      trustedOrigin: string;
    },
  ) {}

  async connect(): Promise<void> {
    if (this.connected) return;
    const transport = new StreamableHTTPClientTransport(
      new URL(this.options.endpoint),
      { fetch: createMcpFetch(this.options.session, this.options.trustedOrigin) },
    );
    await this.client.connect(transport);
    this.connected = true;
  }

  async listTools(walletProvider: string | undefined): Promise<RemoteTool[]> {
    const tools: RemoteTool[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.client.listTools(cursor ? { cursor } : undefined);
      for (const tool of page.tools) {
        if (walletProvider !== "cdp" && MANAGED_EXECUTION_TOOL.test(tool.name)) {
          continue;
        }
        tools.push({
          name: tool.name,
          description: tool.description ?? "",
          inputSchema: tool.inputSchema as Record<string, unknown>,
        });
      }
      cursor = page.nextCursor;
    } while (cursor);
    return tools;
  }

  async callTool(
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<RemoteToolResult> {
    try {
      const response = await this.client.callTool({ name, arguments: args });
      const structured = (response.structuredContent as { result?: unknown } | undefined)
        ?.result;
      const text = Array.isArray(response.content)
        ? response.content
            .filter((item): item is { type: "text"; text: string } => item.type === "text")
            .map((item) => item.text)
            .join("\n")
        : "";
      let result: unknown = structured;
      if (result === undefined) {
        try {
          result = JSON.parse(text);
        } catch {
          result = text;
        }
      }
      const code =
        response.isError && result && typeof result === "object"
          ? ((result as { code?: unknown }).code as string | undefined)
          : undefined;
      return { ok: response.isError !== true, result, ...(code ? { code } : {}) };
    } catch (error) {
      const failure = describeMcpFailure(error);
      return { ok: false, code: failure.code, result: failure };
    }
  }

  async close(): Promise<void> {
    if (!this.connected) return;
    this.connected = false;
    await this.client.close().catch(() => undefined);
  }
}
