/** @jest-environment node */
import { z } from "zod";
import { NextRequest, NextResponse } from "next/server";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  type FacilitatorClient,
  x402HTTPResourceServer,
  x402ResourceServer,
} from "@x402/core/server";
import { decodePaymentSignatureHeader } from "@x402/core/http";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { withX402FromHTTPServer } from "@x402/next";
import { createLocalWallet } from "../wallet";
import { AgentSession } from "../session";
import type { RunnerConfig } from "../config";
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { P2eMcpClient, createMcpFetch, describeMcpFailure } from "./mcp";

// Real MCP SDK, x402 signing and @x402/next paywall; only the facilitator is stubbed.

const ORIGIN = "https://gateway.test";
const NETWORK = "eip155:8453" as const;
const ASSET = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const PAY_TO = "0x1111111111111111111111111111111111111111";
const PRICE = "2000";
const KEY = `0x${"42".repeat(32)}` as const;

interface Seen {
  method: string;
  path: string;
  idempotencyKey: string | null;
  payment: string | null;
  authorization: string | null;
  rpcId: unknown;
  rpcMethod: string | undefined;
  tool: string | undefined;
}

function mcpServer() {
  const server = new McpServer({ name: "p2e-test", version: "1.0.0" });
  const ok = (result: unknown) => ({
    content: [{ type: "text" as const, text: JSON.stringify(result) }],
    structuredContent: { result },
  });
  server.registerTool("agent_get_config", { inputSchema: {} }, async () =>
    ok({ agent: { walletProvider: "local" } }),
  );
  server.registerTool("quest_list", { inputSchema: {} }, async () =>
    ok({ quests: [{ runId: "run-1", title: "Swap ETH for USDC" }] }),
  );
  server.registerTool(
    "quest_assess",
    { inputSchema: { runId: z.string() } },
    async () => ({
      content: [{ type: "text" as const, text: JSON.stringify({ ok: false, code: "RUN_UNKNOWN" }) }],
      structuredContent: { result: { ok: false, code: "RUN_UNKNOWN" } },
      isError: true,
    }),
  );
  server.registerTool(
    "agent_run_start",
    { inputSchema: { runId: z.string() } },
    async () => ok({ started: true }),
  );
  return server;
}

async function gateway() {
  const facilitator: FacilitatorClient = {
    getSupported: jest.fn(async () => ({
      kinds: [{ x402Version: 2, scheme: "exact", network: NETWORK }],
      extensions: [],
      signers: {},
    })),
    verify: jest.fn(async () => ({
      isValid: true,
      payer: "0x0000000000000000000000000000000000000001",
    })),
    settle: jest.fn(async (_payload, requirements) => ({
      success: true,
      payer: "0x0000000000000000000000000000000000000001",
      transaction: "0xsettled",
      network: requirements.network,
    })),
  };
  const resource = new x402ResourceServer(facilitator);
  resource.register(NETWORK, new ExactEvmScheme());
  const route = {
    accepts: [
      {
        scheme: "exact",
        network: NETWORK,
        payTo: PAY_TO,
        price: { amount: PRICE, asset: ASSET, extra: { name: "USD Coin", version: "2" } },
      },
    ],
  };
  const http = new x402HTTPResourceServer(resource, {
    "GET /api/agent/v1/quests": route,
    "GET /api/agent/v1/quests/[runId]/assessment": route,
  });
  await http.initialize();

  const seen: Seen[] = [];
  let tokens = 0;
  let validToken: string | null = null;

  const runMcp = async (request: Request): Promise<Response> => {
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    const server = mcpServer();
    await server.connect(transport);
    try {
      return await transport.handleRequest(request);
    } finally {
      await transport.close();
      await server.close();
    }
  };

  const fetchImpl = async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = new URL(String(input));
    const headers = new Headers(init.headers);
    const body = typeof init.body === "string" ? init.body : undefined;
    const json = (status: number, value: unknown) =>
      new Response(JSON.stringify(value), {
        status,
        headers: { "content-type": "application/json" },
      });

    if (url.pathname === "/api/agent/v1/session/challenge") {
      return json(200, { ok: true, data: { message: "sign in", nonce: "0xn" } });
    }
    if (url.pathname === "/api/agent/v1/session") {
      tokens += 1;
      validToken = `token-${tokens}`;
      return json(200, {
        ok: true,
        data: { token: validToken, expiresIn: 900, executionMode: "owner_invoked" },
      });
    }
    if (url.pathname !== "/api/mcp") return json(404, { ok: false });

    const rpc = body ? (JSON.parse(body) as { id?: unknown; method?: string; params?: { name?: string; arguments?: { runId?: string } } }) : {};
    seen.push({
      method: init.method ?? "GET",
      path: url.pathname,
      idempotencyKey: headers.get("idempotency-key"),
      payment: headers.get("payment-signature"),
      authorization: headers.get("authorization"),
      rpcId: rpc.id,
      rpcMethod: rpc.method,
      tool: rpc.params?.name,
    });
    if (headers.get("authorization") !== `Bearer ${validToken}`) {
      return json(401, { error: "invalid_token" });
    }
    const request = new Request(url, { method: "POST", headers, body });
    const tool = rpc.method === "tools/call" ? rpc.params?.name : undefined;
    const canonical =
      tool === "quest_list"
        ? "/api/agent/v1/quests"
        : tool === "quest_assess"
          ? `/api/agent/v1/quests/${rpc.params?.arguments?.runId}/assessment`
          : null;
    if (!canonical) return runMcp(request);

    // A failed paid tool must reach the paywall as a failure so nothing settles.
    let failed: Response | null = null;
    const paymentRequest = new NextRequest(new URL(canonical, ORIGIN), {
      method: "GET",
      headers,
    });
    const paid = await withX402FromHTTPServer(async () => {
      const response = await runMcp(request);
      const payload = (await response.clone().json().catch(() => null)) as {
        error?: unknown;
        result?: { isError?: unknown };
      } | null;
      if (!payload || payload.error || payload.result?.isError === true) {
        failed = response;
        return new NextResponse(null, { status: 422 });
      }
      return response as unknown as NextResponse;
    }, http)(paymentRequest);
    return failed ?? paid;
  };

  return {
    facilitator,
    seen,
    fetchImpl,
    expireToken: () => {
      validToken = "rotated";
    },
  };
}

const config = {
  gatewayBaseUrl: ORIGIN,
  walletProvider: "local",
  agentPrivateKey: KEY,
  chainId: 8453,
  rpcUrl: "https://base.invalid",
  maxX402PerRunRaw: "10000",
} as unknown as RunnerConfig;

describe("P2eMcpClient with wallet session and x402", () => {
  const originalFetch = global.fetch;
  let gw: Awaited<ReturnType<typeof gateway>>;
  let client: P2eMcpClient;

  beforeEach(async () => {
    gw = await gateway();
    global.fetch = jest.fn(gw.fetchImpl) as unknown as typeof fetch;
    const wallet = createLocalWallet(config);
    client = new P2eMcpClient({
      session: new AgentSession(wallet, config),
      endpoint: `${ORIGIN}/api/mcp`,
      trustedOrigin: ORIGIN,
    });
    await client.connect();
  });

  afterEach(async () => {
    await client.close();
    global.fetch = originalFetch;
  });

  it("pays a 402 once and hands the SDK the real JSON-RPC result", async () => {
    const result = await client.callTool("quest_list");

    expect(result).toEqual({
      ok: true,
      result: { quests: [{ runId: "run-1", title: "Swap ETH for USDC" }] },
    });
    const calls = gw.seen.filter((entry) => entry.tool === "quest_list");
    expect(calls).toHaveLength(2);
    const [probe, paid] = calls;
    expect(probe!.payment).toBeNull();
    expect(paid!.payment).not.toBeNull();
    // One logical request: same idempotency key and JSON-RPC id on both attempts.
    expect(paid!.idempotencyKey).toBe(probe!.idempotencyKey);
    expect(paid!.rpcId).toEqual(probe!.rpcId);
    expect(gw.facilitator.settle).toHaveBeenCalledTimes(1);

    const payload = decodePaymentSignatureHeader(paid!.payment!);
    expect(payload.accepted.amount).toBe(PRICE);
    expect(payload.accepted.payTo).toBe(PAY_TO);
  });

  it("does not settle a paid tool that failed and relays its error code", async () => {
    const result = await client.callTool("quest_assess", { runId: "missing" });
    expect(result.ok).toBe(false);
    expect(result.code).toBe("RUN_UNKNOWN");
    expect(gw.facilitator.settle).not.toHaveBeenCalled();
  });

  it("re-signs a session once after a 401 and keeps the request identity", async () => {
    gw.expireToken();
    const result = await client.callTool("agent_get_config");
    expect(result.ok).toBe(true);
    const calls = gw.seen.filter((entry) => entry.tool === "agent_get_config");
    expect(calls).toHaveLength(2);
    expect(calls[1]!.authorization).not.toBe(calls[0]!.authorization);
    expect(calls[1]!.idempotencyKey).toBe(calls[0]!.idempotencyKey);
  });

  it("refuses a payment above the remaining budget without paying", async () => {
    const wallet = createLocalWallet(config);
    const poor = new P2eMcpClient({
      session: new AgentSession(wallet, { ...config, maxX402PerRunRaw: "1000" }),
      endpoint: `${ORIGIN}/api/mcp`,
      trustedOrigin: ORIGIN,
    });
    await poor.connect();
    const result = await poor.callTool("quest_list");
    await poor.close();
    expect(result).toMatchObject({ ok: false, code: "X402_PAYMENT_BUDGET_EXCEEDED" });
    expect(gw.facilitator.settle).not.toHaveBeenCalled();
  });

  it("hides hosted execution tools from a local agent", async () => {
    const names = (await client.listTools("local")).map((tool) => tool.name);
    expect(names).toEqual(
      expect.arrayContaining(["agent_get_config", "quest_list", "quest_assess"]),
    );
    expect(names).not.toContain("agent_run_start");
  });
});

describe("createMcpFetch", () => {
  it("never sends credentials to another origin", async () => {
    const request = jest.fn();
    const mcpFetch = createMcpFetch({ request }, ORIGIN);
    await expect(
      mcpFetch("https://attacker.test/api/mcp", { method: "POST", body: "{}" }),
    ).rejects.toThrow(/only https:\/\/gateway.test is trusted/);
    expect(request).not.toHaveBeenCalled();
  });

  it("answers the SDK's GET/DELETE locally for the POST-only endpoint", async () => {
    const request = jest.fn();
    const mcpFetch = createMcpFetch({ request }, ORIGIN);
    expect((await mcpFetch(`${ORIGIN}/api/mcp`, { method: "GET" })).status).toBe(405);
    expect((await mcpFetch(`${ORIGIN}/api/mcp`, { method: "DELETE" })).status).toBe(405);
    expect(request).not.toHaveBeenCalled();
  });

  it("forwards SDK headers and body unchanged, replacing any authorization", async () => {
    const request = jest.fn(async () => new Response("{}"));
    const mcpFetch = createMcpFetch({ request }, ORIGIN);
    const body = JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/list" });
    await mcpFetch(`${ORIGIN}/api/mcp`, {
      method: "POST",
      body,
      headers: {
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-protocol-version": "2025-06-18",
        authorization: "Bearer injected",
      },
    });
    expect(request).toHaveBeenCalledWith(`${ORIGIN}/api/mcp`, {
      method: "POST",
      body,
      headers: expect.objectContaining({
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-protocol-version": "2025-06-18",
        "idempotency-key": expect.any(String),
      }),
    });
    const [, sent] = request.mock.calls[0] as unknown as [string, { headers: Record<string, string> }];
    expect(sent.headers.authorization).toBeUndefined();
  });
});

describe("describeMcpFailure", () => {
  const sdkError = (status: number, body: string) =>
    new StreamableHTTPError(status, `Error POSTing to endpoint: ${body}`);

  it("classifies the SDK's HTTP errors by status", () => {
    expect(describeMcpFailure(sdkError(401, '{"ok":false}')).code).toBe("AUTHORIZATION_REQUIRED");
    expect(describeMcpFailure(sdkError(403, '{"ok":false,"code":"POLICY_DENIED"}')).code).toBe("POLICY_DENIED");
    expect(describeMcpFailure(sdkError(404, "<html>")).code).toBe("MCP_UNAVAILABLE");
    expect(describeMcpFailure(sdkError(429, "")).code).toBe("RATE_LIMITED");
    expect(describeMcpFailure(sdkError(503, "<html>")).code).toBe("PLATFORM_UNAVAILABLE");
  });

  it("reports a JSON-RPC rejection as a rejected request, not an outage", () => {
    const failure = describeMcpFailure(
      sdkError(400, '{"jsonrpc":"2.0","error":{"code":-32700,"message":"Parse error: Invalid JSON"},"id":null}'),
    );
    expect(failure).toEqual({
      code: "MCP_REQUEST_REJECTED",
      message: "JSON-RPC -32700 Parse error: Invalid JSON (HTTP 400)",
    });
  });
});
