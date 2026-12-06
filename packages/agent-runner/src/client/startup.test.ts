/** @jest-environment node */
const mockCallTool = jest.fn();
const mockConnect = jest.fn(async () => undefined);
const mockListTools = jest.fn(async () => [
  { name: "quest_list", description: "", inputSchema: { type: "object" } },
]);

jest.mock("./mcp", () => {
  const actual = jest.requireActual("./mcp");
  return {
    ...actual,
    P2eMcpClient: jest.fn().mockImplementation(() => ({
      connect: mockConnect,
      callTool: mockCallTool,
      listTools: mockListTools,
      close: jest.fn(async () => undefined),
    })),
  };
});

import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { privateKeyToAccount } from "viem/accounts";
import { toCoinType } from "viem";
import type { ClientConfig } from "../config";
import { authorizationPolicyV1Schema } from "@p2e/agent-contracts";
import fixtures from "./__fixtures__/agentic-markets-fixtures.json";
import { applyOwnerPolicy, describeStartupState, startClient } from "./startup";

const KEY = `0x${"5c".repeat(32)}` as const;
const ADDRESS = privateKeyToAccount(KEY).address;
const config = {
  gatewayBaseUrl: "https://www.p2einferno.com",
  walletProvider: "local",
  agentPrivateKey: KEY,
  chainId: 8453,
  rpcUrl: "https://base.invalid",
  llmModel: "m",
} as unknown as ClientConfig;

function json(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status });
}

function sessionOk() {
  return jest
    .fn()
    .mockResolvedValueOnce(json(200, { ok: true, data: { message: "m", nonce: "0xn" } }))
    .mockResolvedValueOnce(
      json(200, { ok: true, data: { token: "t", expiresIn: 900, executionMode: "owner_invoked" } }),
    );
}

const ens = {
  getEnsText: jest.fn(async () => null),
  getEnsAddress: jest.fn(async () => ADDRESS),
};

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
  jest.clearAllMocks();
});

describe("startClient", () => {
  it("distinguishes an unregistered wallet", async () => {
    global.fetch = jest.fn().mockResolvedValue(json(401, { ok: false, code: "AGENT_UNKNOWN", retryable: false }));
    const state = await startClient(config, { ens: ens as never });
    expect(state).toMatchObject({ kind: "unregistered", address: ADDRESS });
    expect(describeStartupState(state as never, config.gatewayBaseUrl).join("\n")).toMatch(/agent:pair/);
  });

  it("distinguishes missing owner authorization", async () => {
    global.fetch = sessionOk();
    mockCallTool.mockResolvedValueOnce({
      ok: false,
      code: "AUTHORIZATION_REQUIRED",
      result: { code: "AUTHORIZATION_REQUIRED", message: "complete authorization" },
    });
    const state = await startClient(config, { ens: ens as never });
    expect(state).toMatchObject({ kind: "unauthorized", code: "AUTHORIZATION_REQUIRED" });
  });

  it("distinguishes an unavailable platform", async () => {
    global.fetch = jest.fn().mockResolvedValue(new Response("bad gateway", { status: 502 }));
    const state = await startClient(config, { ens: ens as never });
    expect(state).toMatchObject({ kind: "unavailable" });
  });

  it("reports a non-P2E reply, such as an offline tunnel page, as unreachable rather than unauthorized", async () => {
    global.fetch = jest.fn().mockResolvedValue(new Response("<html>tunnel not found</html>", { status: 404 }));
    const state = await startClient(config, { ens: ens as never });
    expect(state).toMatchObject({ kind: "unavailable" });
    const message = describeStartupState(state as never, config.gatewayBaseUrl).join("\n");
    expect(message).toContain("P2E Inferno did not answer at https://www.p2einferno.com (HTTP 404");
    expect(message).toContain("P2E_GATEWAY_URL");
    expect(message).not.toMatch(/authoriz/i);
  });

  it("reports an MCP request the platform rejected as rejected, not unavailable", async () => {
    global.fetch = sessionOk();
    mockConnect.mockRejectedValueOnce(
      new StreamableHTTPError(
        400,
        'Error POSTing to endpoint: {"jsonrpc":"2.0","error":{"code":-32700,"message":"Parse error: Invalid JSON"},"id":null}',
      ),
    );
    const state = await startClient(config, { ens: ens as never });
    const message = describeStartupState(state as never, config.gatewayBaseUrl).join("\n");
    expect(message).toContain("answered at https://www.p2einferno.com but rejected the agent's request: JSON-RPC -32700");
    expect(message).not.toMatch(/unavailable right now|has not authorized/);
  });

  it("reports an MCP 401 as missing authorization", async () => {
    global.fetch = sessionOk();
    mockConnect.mockRejectedValueOnce(new StreamableHTTPError(401, 'Error POSTing to endpoint: {"error":"invalid_token"}'));
    const state = await startClient(config, { ens: ens as never });
    expect(state).toMatchObject({ kind: "unauthorized", code: "AUTHORIZATION_REQUIRED" });
  });

  it("still treats an envelope refusal on the session as unauthorized", async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValue(json(403, { ok: false, code: "OWNER_REVOKED_ACCESS", retryable: false }));
    const state = await startClient(config, { ens: ens as never });
    expect(state).toMatchObject({ kind: "unauthorized", code: "OWNER_REVOKED_ACCESS" });
  });

  it("stops on a registered wallet that differs from the local key, without rebinding", async () => {
    global.fetch = sessionOk();
    mockCallTool.mockResolvedValueOnce({
      ok: true,
      result: { agent: { id: "a", wallet: "0x000000000000000000000000000000000000dEaD", status: "ready" } },
    });
    const state = await startClient(config, { ens: ens as never });
    expect(state).toMatchObject({
      kind: "wallet_mismatch",
      address: ADDRESS,
      registeredWallet: "0x000000000000000000000000000000000000dEaD",
    });
  });

  it("is ready with the platform's chain, ENS verification and the owner's signed limits", async () => {
    global.fetch = sessionOk();
    mockCallTool.mockResolvedValueOnce({
      ok: true,
      result: {
        agent: {
          id: "a",
          wallet: ADDRESS,
          rewardWallet: "0xreward",
          status: "ready",
          walletProvider: "local",
          executionChainId: 8453,
          ensName: "ember.p2einferno.eth",
          ensStatus: "ready",
        },
        authorization: fixtures.config.authorization,
      },
    });
    const state = await startClient(config, { ens: ens as never });
    expect(state.kind).toBe("ready");
    if (state.kind !== "ready") return;
    expect(state.executionChainId).toBe(8453);
    expect(state.executionSupported).toBe(true);
    expect(state.config).toMatchObject({
      maxX402PerRunRaw: "500000",
      maxFundingSwaps: 0,
      slippageBps: 100,
      minNativeReserveRaw: "2000000000000000",
      allowedActions: fixtures.config.authorization.policy.actions,
    });
    expect(state.identity.status).toBe("verified");
    expect(ens.getEnsAddress).toHaveBeenCalledWith(
      expect.objectContaining({ coinType: toCoinType(8453) }),
    );
    expect(mockListTools).toHaveBeenCalledWith("local");
    expect(state.endpoint).toMatchObject({ url: "https://www.p2einferno.com/api/mcp", source: "configured" });
  });

  it("marks an execution chain the runner does not support instead of pretending", async () => {
    global.fetch = sessionOk();
    mockCallTool.mockResolvedValueOnce({
      ok: true,
      result: { agent: { id: "a", wallet: ADDRESS, status: "ready", executionChainId: 10, ensName: null } },
    });
    const state = await startClient(config, { ens: ens as never });
    expect(state).toMatchObject({ kind: "ready", executionChainId: 10, executionSupported: false });
  });

  it("takes the swap fee from the platform, and stays ready without a usable one", async () => {
    const start = async (swapFee: unknown) => {
      global.fetch = sessionOk();
      mockCallTool.mockResolvedValueOnce({
        ok: true,
        result: { agent: { id: "a", wallet: ADDRESS, status: "ready", executionChainId: 8453 }, swapFee },
      });
      return startClient(config, { ens: ens as never });
    };
    const recipient = "0x00000000000000000000000000000000000Fee01";

    expect(await start(fixtures.config.swapFee)).toMatchObject({ kind: "ready", swapFee: fixtures.config.swapFee });

    expect(await start({ recipient, bips: 25 })).toMatchObject({ kind: "ready", swapFee: { recipient, bips: 25 } });
    expect(await start(undefined)).toMatchObject({ kind: "ready", swapFee: null });
    expect(await start({ recipient: "not-an-address", bips: 25 })).toMatchObject({ kind: "ready", swapFee: null });
    expect(await start({ recipient, bips: 20_000 })).toMatchObject({ kind: "ready", swapFee: null });
  });
});

describe("applyOwnerPolicy", () => {
  const policy = authorizationPolicyV1Schema.parse(fixtures.config.authorization.policy);

  it("carries every signed limit the runner supports, keeping a zero funding-swap limit", () => {
    const limited = applyOwnerPolicy(config, policy);
    expect(limited).toMatchObject({
      maxX402PerRunRaw: policy.maxX402PerRunRaw,
      maxFundingSwaps: 0,
      slippageBps: policy.maxSlippageBps,
      minNativeReserveRaw: policy.minNativeReserveRaw,
      allowedActions: policy.actions,
    });
  });

  it("never lets local overrides relax the signed limits", () => {
    const limited = applyOwnerPolicy(
      { ...config, maxFundingSwaps: 5, slippageBps: 300, minNativeReserveRaw: "1" },
      policy,
    );
    expect(limited).toMatchObject({
      maxFundingSwaps: 0,
      slippageBps: 100,
      minNativeReserveRaw: policy.minNativeReserveRaw,
    });
  });

  it("keeps local overrides that are stricter than the signed limits", () => {
    const limited = applyOwnerPolicy(
      { ...config, slippageBps: 50, minNativeReserveRaw: "3000000000000000" },
      { ...policy, maxFundingSwapsPerRun: 4 },
    );
    expect(limited).toMatchObject({
      maxFundingSwaps: 4,
      slippageBps: 50,
      minNativeReserveRaw: "3000000000000000",
    });
    expect(applyOwnerPolicy({ ...config, maxFundingSwaps: 1 }, { ...policy, maxFundingSwapsPerRun: 4 }).maxFundingSwaps).toBe(1);
  });

  it("leaves the configuration unchanged without a signed policy", () => {
    expect(applyOwnerPolicy(config, null)).toBe(config);
  });
});
