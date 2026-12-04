/** @jest-environment node */

jest.mock("./paid-fetch", () => ({ paidFetch: jest.fn() }));

import { AgentSession } from "./session";
import { WALLET_PROVIDER_TIMEOUT } from "./timeouts";
import type { AgentWallet } from "./wallet";
import type { RunnerConfig } from "./config";

const config = { gatewayBaseUrl: "https://gateway.test" } as RunnerConfig;

function challengeResponse() {
  return new Response(
    JSON.stringify({ ok: true, data: { message: "sign me", nonce: "n" } }),
  );
}

describe("AgentSession.call transport failures", () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("reports a gateway that stops answering as a timeout, not a raw abort", async () => {
    const timeout = new DOMException(
      "The operation was aborted due to timeout",
      "TimeoutError",
    );
    global.fetch = jest.fn().mockRejectedValue(timeout);
    const wallet = { address: "0xagent" } as unknown as AgentWallet;

    const result = await new AgentSession(wallet, config).call("/api/x");

    expect(result).toEqual(
      expect.objectContaining({
        ok: false,
        code: "GATEWAY_TIMEOUT",
        message:
          "The P2E gateway at https://gateway.test did not respond in time.",
        retryable: true,
      }),
    );
  });

  it("names a redirecting gateway as a misconfiguration and never retries it", async () => {
    global.fetch = jest.fn().mockResolvedValue(
      new Response(null, {
        status: 307,
        headers: { location: "https://www.gateway.test/api/agent/v1/session" },
      }),
    );
    const wallet = { address: "0xagent" } as unknown as AgentWallet;

    const result = await new AgentSession(wallet, config).call("/api/x");

    expect(result).toEqual(
      expect.objectContaining({
        ok: false,
        code: "GATEWAY_MISCONFIGURED",
        retryable: false,
      }),
    );
    expect(result.message).toContain("P2E_GATEWAY_URL");
  });

  it("reports a wallet provider that stops answering under its own code", async () => {
    global.fetch = jest.fn().mockResolvedValue(challengeResponse());
    const wallet = {
      address: "0xagent",
      signMessage: jest
        .fn()
        .mockRejectedValue(new Error(WALLET_PROVIDER_TIMEOUT)),
    } as unknown as AgentWallet;

    const result = await new AgentSession(wallet, config).call("/api/x");

    expect(result).toEqual(
      expect.objectContaining({
        ok: false,
        code: WALLET_PROVIDER_TIMEOUT,
        retryable: true,
      }),
    );
  });
});

describe("AgentSession uncertain payments", () => {
  const paid = jest.requireMock("./paid-fetch") as { paidFetch: jest.Mock };
  const wallet = { address: "0xagent" } as unknown as AgentWallet;
  const budgeted = { ...config, maxX402PerRunRaw: "5000" } as RunnerConfig;
  const KEY = "finish:run-1";

  function session(cfg: RunnerConfig = budgeted) {
    const created = new AgentSession(wallet, cfg);
    jest
      .spyOn(created as unknown as { bearer(): Promise<string> }, "bearer")
      .mockResolvedValue("token");
    return created;
  }

  function lostPayment() {
    paid.paidFetch.mockImplementationOnce(
      async (_w: unknown, _u: unknown, options: Record<string, any>) => {
        options.onUncertainPayment({
          idempotencyKey: KEY,
          amountRaw: "1000",
          discounted: false,
        });
        throw new TypeError("fetch failed");
      },
    );
  }

  const replay = {
    status: 200,
    ok: true,
    paid: false,
    discounted: false,
    replay: "completed",
  };

  beforeEach(() => paid.paidFetch.mockReset());

  it("holds a lost payment against the budget and counts it once on the completed replay", async () => {
    const agent = session();
    lostPayment();
    paid.paidFetch.mockResolvedValueOnce(replay).mockResolvedValueOnce(replay);

    const lost = await agent.call("/api/x", { idempotencyKey: KEY });
    const recovered = await agent.call("/api/x", { idempotencyKey: KEY });
    const again = await agent.call("/api/x", { idempotencyKey: KEY });

    expect(lost).toMatchObject({ ok: false, paid: false });
    expect(recovered).toMatchObject({
      paid: true,
      paidAmountRaw: "1000",
      recoveredPayment: true,
    });
    expect(again.paid).toBe(false);
    const budgets = paid.paidFetch.mock.calls.map(
      ([, , options]) => options.maxPaymentRaw,
    );
    expect(budgets).toEqual(["5000", "4000", "4000"]);
    expect(agent.unresolvedPayments()).toEqual([]);
  });

  it("releases the hold without counting it when a fresh settlement proves it never settled", async () => {
    const agent = session();
    lostPayment();
    paid.paidFetch
      .mockResolvedValueOnce({
        status: 200,
        ok: true,
        paid: true,
        discounted: false,
        paidAmountRaw: "1000",
        settlement: "settled",
      })
      .mockResolvedValueOnce({
        status: 200,
        ok: true,
        paid: false,
        discounted: false,
      });

    await agent.call("/api/x", { idempotencyKey: KEY });
    const retry = await agent.call("/api/x", { idempotencyKey: KEY });
    await agent.call("/api/y", { idempotencyKey: "other" });

    expect(retry).toMatchObject({ paid: true, paidAmountRaw: "1000" });
    expect(retry.recoveredPayment).toBeUndefined();
    const budgets = paid.paidFetch.mock.calls.map(
      ([, , options]) => options.maxPaymentRaw,
    );
    expect(budgets).toEqual(["5000", "4000", "4000"]);
  });

  it("keeps an unresolved payment held while the answer is still uncertain", async () => {
    const agent = session();
    lostPayment();
    paid.paidFetch.mockResolvedValueOnce({
      status: 409,
      ok: false,
      code: "IDEMPOTENCY_IN_FLIGHT",
      paid: false,
      discounted: false,
    });

    await agent.call("/api/x", { idempotencyKey: KEY });
    await agent.call("/api/x", { idempotencyKey: KEY });

    expect(agent.unresolvedPayments()).toEqual([
      { idempotencyKey: KEY, amountRaw: "1000", discounted: false },
    ]);
  });

  it("counts a restored unresolved payment once when its request replays", async () => {
    const agent = session();
    agent.restoreUnresolvedPayments([
      { idempotencyKey: KEY, amountRaw: "1000", discounted: false },
    ]);
    paid.paidFetch.mockResolvedValueOnce(replay);

    const recovered = await agent.call("/api/x", { idempotencyKey: KEY });

    expect(recovered).toMatchObject({ paid: true, paidAmountRaw: "1000" });
    expect(agent.unresolvedPayments()).toEqual([]);
  });

  it("leaves replay accounting to the reservation ledger when one is attached", async () => {
    const agent = session();
    agent.setPaymentLifecycle({
      beforePayment: jest.fn(),
      paymentResult: jest.fn(),
    });
    agent.restoreUnresolvedPayments([
      { idempotencyKey: KEY, amountRaw: "1000", discounted: false },
    ]);
    paid.paidFetch.mockResolvedValueOnce(replay);

    const result = await agent.call("/api/x", { idempotencyKey: KEY });

    expect(result.paid).toBe(false);
    expect(agent.unresolvedPayments()).toEqual([]);
  });
});
