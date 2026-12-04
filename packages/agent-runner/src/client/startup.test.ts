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

import { privateKeyToAccount } from "viem/accounts";
import { toCoinType } from "viem";
import type { ClientConfig } from "../config";
import { describeStartupState, startClient } from "./startup";

const KEY = `0x${"5c".repeat(32)}` as const;
const ADDRESS = privateKeyToAccount(KEY).address;
const config = {
  gatewayBaseUrl: "https://www.p2einferno.com",
  walletProvider: "local",
  agentPrivateKey: KEY,
  chainId: 8453,
  rpcUrl: "https://base.invalid",
  llmModel: "m",
  ensRpcUrl: undefined,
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

  it("is ready with the platform's chain, ENS verification and the owner's x402 budget", async () => {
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
        authorization: { id: "auth", policy: { maxX402PerRunRaw: "500000" }, policyHash: "0x", expiresAt: null },
      },
    });
    const state = await startClient(config, { ens: ens as never });
    expect(state.kind).toBe("ready");
    if (state.kind !== "ready") return;
    expect(state.executionChainId).toBe(8453);
    expect(state.executionSupported).toBe(true);
    expect(state.config.maxX402PerRunRaw).toBe("500000");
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
});
