/** @jest-environment node */
import { AgentSession, AgentSessionError } from "../session";
import type { AgentWallet } from "../wallet";
import type { RunnerConfig } from "../config";

const config = { gatewayBaseUrl: "https://gateway.test" } as RunnerConfig;
const wallet = {
  address: "0x1111111111111111111111111111111111111111",
  signMessage: jest.fn().mockResolvedValue("0xsig"),
} as unknown as AgentWallet;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const challenge = () =>
  json(200, { ok: true, data: { message: "sign me", nonce: "0xabc" } });
const issued = (token: string, executionMode = "owner_invoked") =>
  json(200, { ok: true, data: { token, expiresIn: 900, executionMode } });

async function bearerError(session: AgentSession): Promise<AgentSessionError> {
  try {
    await session.bearer();
  } catch (error) {
    if (error instanceof AgentSessionError) return error;
    throw error;
  }
  throw new Error("expected bearer() to fail");
}

describe("AgentSession structured errors", () => {
  const originalFetch = global.fetch;
  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("keeps AGENT_UNKNOWN for an unregistered wallet", async () => {
    global.fetch = jest.fn().mockResolvedValue(
      json(401, {
        ok: false,
        code: "AGENT_UNKNOWN",
        message: "Agent is not registered",
        retryable: false,
      }),
    );
    const error = await bearerError(new AgentSession(wallet, config));
    expect(error).toMatchObject({
      code: "AGENT_UNKNOWN",
      status: 401,
      retryable: false,
    });
    expect(error.message).toMatch(/^Session challenge failed: AGENT_UNKNOWN/);
  });

  it("keeps AGENT_NOT_READY for a pending or suspended agent", async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValue(json(409, { ok: false, code: "AGENT_NOT_READY" }));
    const error = await bearerError(new AgentSession(wallet, config));
    expect(error).toMatchObject({ code: "AGENT_NOT_READY", status: 409 });
  });

  it("reports issuance refusals with the issuance stage", async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce(challenge())
      .mockResolvedValueOnce(
        json(401, {
          ok: false,
          code: "SIGNATURE_INVALID",
          message: "bad signature",
          retryable: false,
        }),
      );
    const error = await bearerError(new AgentSession(wallet, config));
    expect(error.code).toBe("SIGNATURE_INVALID");
    expect(error.message).toMatch(/^Session issuance failed/);
  });

  it("treats a 5xx without an envelope as a retryable unavailable gateway", async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValue(new Response("<html>bad gateway</html>", { status: 502 }));
    const error = await bearerError(new AgentSession(wallet, config));
    expect(error).toMatchObject({
      code: "GATEWAY_UNAVAILABLE",
      status: 502,
      retryable: true,
    });
  });

  it("never reads a 4xx without an envelope as a session refusal", async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValue(new Response("<html>not found</html>", { status: 404 }));
    const error = await bearerError(new AgentSession(wallet, config));
    expect(error).toMatchObject({
      code: "GATEWAY_UNEXPECTED_RESPONSE",
      status: 404,
      retryable: false,
    });
    expect(error.message).toMatch(/^Session challenge failed: the gateway did not return a P2E Inferno response/);
  });

  it("caches the token and signs a fresh challenge only after invalidate()", async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(challenge())
      .mockResolvedValueOnce(issued("token-1"))
      .mockResolvedValueOnce(challenge())
      .mockResolvedValueOnce(issued("token-2"));
    global.fetch = fetchMock;
    const session = new AgentSession(wallet, config);

    expect(await session.bearer()).toBe("token-1");
    expect(await session.bearer()).toBe("token-1");
    expect(fetchMock).toHaveBeenCalledTimes(2);

    session.invalidate();
    expect(await session.bearer()).toBe("token-2");
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(await session.executionMode()).toBe("owner_invoked");
  });

  it("keeps call() non-throwing and classifies refusals as authentication", async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValue(json(401, { ok: false, code: "AGENT_UNKNOWN" }));
    const result = await new AgentSession(wallet, config).call("/api/x");
    expect(result).toMatchObject({
      ok: false,
      code: "SESSION_FAILED",
      category: "authentication",
    });
    expect(result.message).toContain("AGENT_UNKNOWN");
  });
});
