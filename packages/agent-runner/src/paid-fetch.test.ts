import { AGENTKIT } from "@worldcoin/agentkit-core";

const createHeader = jest.fn(async () => "signed-identity-header");

jest.mock("@worldcoin/agentkit", () => ({
  createAgentkitClient: () => ({ createHeader }),
}));

jest.mock("@x402/evm/exact/client", () => ({
  registerExactEvmScheme: jest.fn(),
}));

const createPaymentPayload = jest.fn();

jest.mock("@x402/core/client", () => ({
  x402Client: class {},
  x402HTTPClient: class {
    getPaymentRequiredResponse(
      _getHeader: (name: string) => string | null,
      body: unknown,
    ) {
      return body;
    }
    createPaymentPayload(paymentRequired: { accepts: { amount: string }[] }) {
      return createPaymentPayload(paymentRequired);
    }
    encodePaymentSignatureHeader(payload: {
      payload: { authorization: { value: string } };
    }) {
      return {
        "PAYMENT-SIGNATURE": `signed:${payload.payload.authorization.value}`,
      };
    }
  },
}));

const mockWarn = jest.fn();
const mockDebug = jest.fn();

jest.mock("@vendor/logger", () => ({
  getLogger: () => ({
    debug: (...args: unknown[]) => mockDebug(...args),
    info: jest.fn(),
    warn: (...args: unknown[]) => mockWarn(...args),
    error: jest.fn(),
  }),
}));

import {
  applyDiscount,
  paidFetch,
  restoreCanonicalAcceptedRequirement,
} from "./paid-fetch";
import type { AgentWallet } from "./wallet";

const FULL_PRICE = "1000";

const wallet = {
  address: "0x1111111111111111111111111111111111111111",
  caip2: "eip155:8453",
  provider: "local",
  signMessage: jest.fn(async () => "0xsig"),
  x402Signer: {},
} as unknown as AgentWallet;

function quote(options: { mode?: unknown; amount?: string } = {}) {
  return {
    x402Version: 2,
    resource: { url: "https://gateway.test/api/agent/v1/quests" },
    accepts: [
      {
        scheme: "exact",
        network: "eip155:8453",
        asset: "0xusdc",
        amount: options.amount ?? FULL_PRICE,
        payTo: "0xpayto",
        maxTimeoutSeconds: 60,
        extra: {},
      },
    ],
    ...(options.mode
      ? {
          extensions: {
            [AGENTKIT]: {
              info: {
                domain: "gateway.test",
                uri: "u",
                version: "1",
                nonce: "n1",
                issuedAt: "t",
              },
              supportedChains: [{ chainId: "eip155:8453", type: "eip191" }],
              schema: {},
              mode: options.mode,
            },
          },
        }
      : {}),
  };
}

function jsonResponse(status: number, body: unknown): Response {
  return {
    status,
    headers: { get: () => null },
    clone() {
      return this;
    },
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

describe("applyDiscount", () => {
  it("floors with the same BigInt division the server uses", () => {
    // Server: requiredAmount * BigInt(100 - percent) / 100n
    const discounted = applyDiscount(quote({ amount: "1001" }) as never, 30);
    expect(discounted?.accepts[0]?.amount).toBe(String((1001n * 70n) / 100n));
  });

  it("refuses a percentage outside the SDK's own 1-100 bound", () => {
    expect(applyDiscount(quote() as never, 0)).toBeNull();
    expect(applyDiscount(quote() as never, 101)).toBeNull();
  });

  it("refuses a discount that rounds the quote to nothing", () => {
    expect(applyDiscount(quote({ amount: "1" }) as never, 50)).toBeNull();
  });

  it("keeps the signed discount while restoring the canonical accepted quote", () => {
    const canonical = quote();
    const discounted = applyDiscount(canonical as never, 50)!;
    const payload = restoreCanonicalAcceptedRequirement(
      {
        x402Version: 2,
        resource: discounted.resource,
        accepted: discounted.accepts[0]!,
        payload: { authorization: { value: "500" } },
      } as never,
      discounted as never,
      canonical as never,
    ) as unknown as {
      accepted: { amount: string };
      payload: { authorization: { value: string } };
    };

    expect(payload.accepted.amount).toBe("1000");
    expect(payload.payload.authorization.value).toBe("500");
  });
});

describe("paidFetch against a gateway with World turned off", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    createPaymentPayload.mockImplementation(
      async (required: { accepts: { amount: string }[] }) => ({
        x402Version: 2,
        resource: { url: "https://gateway.test/x" },
        accepted: required.accepts[0],
        payload: {
          authorization: { value: required.accepts[0]?.amount },
        },
      }),
    );
  });

  it.each(["verified", "unknown", undefined] as const)(
    "pays the standard quote once with no identity header (eligibility %s)",
    async (discountEligibility) => {
      const receipt = Buffer.from(
        JSON.stringify({ success: true, transaction: "0xabc" }),
      ).toString("base64");
      const fetchMock = jest
        .fn()
        .mockResolvedValueOnce(jsonResponse(402, quote()))
        .mockResolvedValueOnce({
          ...jsonResponse(200, { ok: true, data: { runs: [] } }),
          headers: {
            get: (name: string) =>
              name === "PAYMENT-RESPONSE" ? receipt : null,
          },
        });
      global.fetch = fetchMock as never;
      const beforePayment = jest.fn(async () => ({ reservationId: "r1" }));
      const paymentResult = jest.fn(async () => undefined);

      const result = await paidFetch(wallet, "https://gateway.test/x", {
        idempotencyKey: "quests:list",
        maxPaymentRaw: FULL_PRICE,
        paymentLifecycle: { beforePayment, paymentResult },
        ...(discountEligibility ? { discountEligibility } : {}),
      });

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(createHeader).not.toHaveBeenCalled();
      for (const [, init] of fetchMock.mock.calls) {
        expect(init.headers[AGENTKIT]).toBeUndefined();
        expect(init.headers["idempotency-key"]).toBe("quests:list");
      }
      expect(fetchMock.mock.calls[1]![1].headers["PAYMENT-SIGNATURE"]).toBe(
        `signed:${FULL_PRICE}`,
      );
      expect(beforePayment).toHaveBeenCalledTimes(1);
      expect(beforePayment).toHaveBeenCalledWith(
        expect.objectContaining({ phase: "full", amountRaw: FULL_PRICE }),
      );
      expect(paymentResult).toHaveBeenCalledWith({
        reservationId: "r1",
        settled: true,
      });
      expect(result).toMatchObject({
        ok: true,
        paid: true,
        discounted: false,
        paidAmountRaw: FULL_PRICE,
        settlement: "settled",
      });
      expect(result.savedAmountRaw).toBeUndefined();
    },
  );

  it("still refuses a standard quote above the payment budget", async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(jsonResponse(402, quote()));
    global.fetch = fetchMock as never;

    const result = await paidFetch(wallet, "https://gateway.test/x", {
      maxPaymentRaw: String(BigInt(FULL_PRICE) - 1n),
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(createPaymentPayload).not.toHaveBeenCalled();
    expect(result.paid).toBe(false);
    expect(result.ok).toBe(false);
  });
});

describe("paidFetch discount negotiation", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    createPaymentPayload.mockImplementation(
      async (required: { accepts: { amount: string }[] }) => ({
        x402Version: 2,
        resource: { url: "https://gateway.test/x" },
        accepted: required.accepts[0],
        payload: {
          authorization: { value: required.accepts[0]?.amount },
        },
      }),
    );
  });

  it("pays the discounted amount and sends the identity header in one request", async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(402, quote({ mode: { type: "discount", percent: 40 } })),
      )
      .mockResolvedValueOnce(
        jsonResponse(200, { ok: true, data: { runs: [] } }),
      );
    global.fetch = fetchMock as never;

    const result = await paidFetch(wallet, "https://gateway.test/x");

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const paidHeaders = fetchMock.mock.calls[1]![1].headers;

    // Both headers must ride together: the protected-request hook runs before
    // verification, so a separate probe would spend the nonce for nothing.
    expect(paidHeaders[AGENTKIT]).toBe("signed-identity-header");
    expect(paidHeaders["PAYMENT-SIGNATURE"]).toBe("signed:600");
    expect(result.discounted).toBe(true);
    expect(result.paid).toBe(true);
    expect(result.paidAmountRaw).toBe("600");
    expect(result.savedAmountRaw).toBe(String(BigInt(FULL_PRICE) - 600n));
    expect(result.ok).toBe(true);
  });

  it("signs the challenge exactly once, so the nonce is never replayed", async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(402, quote({ mode: { type: "discount", percent: 50 } })),
      )
      .mockResolvedValueOnce(jsonResponse(200, { ok: true })) as never;

    await paidFetch(wallet, "https://gateway.test/x");

    expect(createHeader).toHaveBeenCalledTimes(1);
  });

  it("retries at full price when the discount is refused", async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(402, quote({ mode: { type: "discount", percent: 50 } })),
      )
      .mockResolvedValueOnce(jsonResponse(402, { ok: false }))
      .mockResolvedValueOnce(jsonResponse(402, quote()))
      .mockResolvedValueOnce(jsonResponse(200, { ok: true }));
    global.fetch = fetchMock as never;

    const result = await paidFetch(wallet, "https://gateway.test/x");

    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(fetchMock.mock.calls[3]![1].headers["PAYMENT-SIGNATURE"]).toBe(
      `signed:${FULL_PRICE}`,
    );
    // The short payment was never settled, so claiming a discount would be a lie.
    expect(result.discounted).toBe(false);
    expect(result.paid).toBe(true);
    expect(result.paidAmountRaw).toBe(FULL_PRICE);
    expect(result.savedAmountRaw).toBeUndefined();
  });

  it("pays full price and reports no discount when World is not offered", async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(jsonResponse(402, quote()))
      .mockResolvedValueOnce(jsonResponse(200, { ok: true }));
    global.fetch = fetchMock as never;

    const result = await paidFetch(wallet, "https://gateway.test/x");

    expect(createHeader).not.toHaveBeenCalled();
    expect(fetchMock.mock.calls[1]![1].headers["PAYMENT-SIGNATURE"]).toBe(
      `signed:${FULL_PRICE}`,
    );
    expect(result.discounted).toBe(false);
  });

  it("normalizes a final paid 402 so the worker does not retry an unknown error", async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce(jsonResponse(402, quote()))
      .mockResolvedValueOnce(jsonResponse(402, { ok: false })) as never;

    await expect(
      paidFetch(wallet, "https://gateway.test/x"),
    ).resolves.toMatchObject({
      status: 402,
      ok: false,
      code: "X402_PAYMENT_VALIDATION_FAILED",
      retryable: false,
    });
  });

  it("records the facilitator's reason for rejecting a paid request", async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce(jsonResponse(402, quote()))
      .mockResolvedValueOnce(
        jsonResponse(402, { ...quote(), error: "amount_too_low" }),
      ) as never;

    await paidFetch(wallet, "https://gateway.test/api/agent/v1/quests/run-1");

    expect(mockWarn).toHaveBeenCalledWith("x402 payment rejected", {
      route: "/api/agent/v1/quests/run-1",
      reason: "amount_too_low",
      amountRaw: FULL_PRICE,
    });
  });

  it("takes free access from the identity header without paying", async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(402, quote({ mode: { type: "free" } })),
      )
      .mockResolvedValueOnce(jsonResponse(200, { ok: true }));
    global.fetch = fetchMock as never;

    const result = await paidFetch(wallet, "https://gateway.test/x");

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(
      fetchMock.mock.calls[1]![1].headers["PAYMENT-SIGNATURE"],
    ).toBeUndefined();
    expect(result.paid).toBe(false);
    expect(result.discounted).toBe(true);
    expect(result.paidAmountRaw).toBeUndefined();
  });

  it("pays full price without a stale header once a free trial is exhausted", async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(402, quote({ mode: { type: "free-trial", uses: 1 } })),
      )
      .mockResolvedValueOnce(jsonResponse(402, quote()))
      .mockResolvedValueOnce(jsonResponse(200, { ok: true }));
    global.fetch = fetchMock as never;

    const result = await paidFetch(wallet, "https://gateway.test/x");

    // Replaying the spent nonce would be rejected, so it must not be resent.
    expect(fetchMock.mock.calls[2]![1].headers[AGENTKIT]).toBeUndefined();
    expect(result.paid).toBe(true);
    expect(result.discounted).toBe(false);
  });

  it("falls back to full price when the identity signature fails", async () => {
    createHeader.mockRejectedValueOnce(new Error("no World App"));
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(402, quote({ mode: { type: "discount", percent: 50 } })),
      )
      .mockResolvedValueOnce(jsonResponse(200, { ok: true }));
    global.fetch = fetchMock as never;

    const result = await paidFetch(wallet, "https://gateway.test/x");

    expect(fetchMock.mock.calls[1]![1].headers["PAYMENT-SIGNATURE"]).toBe(
      `signed:${FULL_PRICE}`,
    );
    expect(result.discounted).toBe(false);
  });

  it("pays the initial canonical quote directly for a known-unverified agent", async () => {
    const canonical = quote({ mode: { type: "discount", percent: 50 } });
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(jsonResponse(402, canonical))
      .mockResolvedValueOnce(jsonResponse(200, { ok: true }));
    global.fetch = fetchMock as never;

    const result = await paidFetch(wallet, "https://gateway.test/x", {
      discountEligibility: "unverified",
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(createHeader).not.toHaveBeenCalled();
    expect(createPaymentPayload).toHaveBeenCalledTimes(1);
    expect(createPaymentPayload).toHaveBeenCalledWith(canonical);
    const paidHeaders = fetchMock.mock.calls[1]![1].headers;
    expect(paidHeaders["PAYMENT-SIGNATURE"]).toBe(`signed:${FULL_PRICE}`);
    expect(paidHeaders[AGENTKIT]).toBeUndefined();
    expect(
      fetchMock.mock.calls.some(
        ([, init]) => init.headers["PAYMENT-SIGNATURE"] === "signed:500",
      ),
    ).toBe(false);
    expect(result).toMatchObject({
      ok: true,
      paid: true,
      discounted: false,
      paidAmountRaw: FULL_PRICE,
    });
  });

  it("still attempts the World discount for a verified agent", async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(402, quote({ mode: { type: "discount", percent: 50 } })),
      )
      .mockResolvedValueOnce(jsonResponse(200, { ok: true }));
    global.fetch = fetchMock as never;

    const result = await paidFetch(wallet, "https://gateway.test/x", {
      discountEligibility: "verified",
    });

    const [payload] = await createPaymentPayload.mock.results[0]!.value.then(
      (value: unknown) => [value],
    );
    expect(createHeader).toHaveBeenCalledTimes(1);
    expect(payload.payload.authorization.value).toBe("500");
    expect(fetchMock.mock.calls[1]![1].headers[AGENTKIT]).toBe(
      "signed-identity-header",
    );
    expect(fetchMock.mock.calls[1]![1].headers["PAYMENT-SIGNATURE"]).toBe(
      "signed:500",
    );
    expect(result).toMatchObject({ discounted: true, paidAmountRaw: "500" });
  });

  it("keeps the discount attempt and fresh full-price fallback when World state is unknown", async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(402, quote({ mode: { type: "discount", percent: 50 } })),
      )
      .mockResolvedValueOnce(jsonResponse(402, { ok: false }))
      .mockResolvedValueOnce(jsonResponse(402, quote()))
      .mockResolvedValueOnce(jsonResponse(200, { ok: true }));
    global.fetch = fetchMock as never;

    const result = await paidFetch(wallet, "https://gateway.test/x", {
      discountEligibility: "unknown",
    });

    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(fetchMock.mock.calls[1]![1].headers["PAYMENT-SIGNATURE"]).toBe(
      "signed:500",
    );
    expect(
      fetchMock.mock.calls[2]![1].headers["PAYMENT-SIGNATURE"],
    ).toBeUndefined();
    expect(fetchMock.mock.calls[3]![1].headers["PAYMENT-SIGNATURE"]).toBe(
      `signed:${FULL_PRICE}`,
    );
    expect(result).toMatchObject({
      ok: true,
      discounted: false,
      paidAmountRaw: FULL_PRICE,
    });
  });

  it("does not pay when the first response is not a 402", async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { ok: true })) as never;

    const result = await paidFetch(wallet, "https://gateway.test/x");

    expect(createPaymentPayload).not.toHaveBeenCalled();
    expect(result.paid).toBe(false);
  });

  it("preserves request bytes when a durable checkpoint restores object keys in another order", async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(jsonResponse(200, { ok: true }))
      .mockResolvedValueOnce(jsonResponse(200, { ok: true }));
    global.fetch = fetchMock as never;

    await paidFetch(wallet, "https://gateway.test/x", {
      method: "POST",
      body: {
        completionId: "completion-1",
        attestationSignature: {
          signature: "0xsig",
          attester: "0xattester",
          data: "0xdata",
        },
      },
    });
    await paidFetch(wallet, "https://gateway.test/x", {
      method: "POST",
      body: {
        attestationSignature: {
          data: "0xdata",
          attester: "0xattester",
          signature: "0xsig",
        },
        completionId: "completion-1",
      },
    });

    expect(fetchMock.mock.calls[1]![1].body).toBe(
      fetchMock.mock.calls[0]![1].body,
    );
  });
});

describe("paidFetch unreadable responses", () => {
  function rawResponse(
    status: number,
    text: () => Promise<string>,
    headers: Record<string, string> = {},
  ): Response {
    return {
      status,
      url: "https://gateway.test/api/agent/v1/quests?secret=1",
      bodyUsed: false,
      headers: { get: (name: string) => headers[name] ?? null },
      text,
    } as unknown as Response;
  }

  beforeEach(() => jest.clearAllMocks());

  it("records why a successful response could not be read", async () => {
    global.fetch = jest.fn().mockResolvedValueOnce(
      rawResponse(200, async () => "<html>gateway error</html>", {
        "content-type": "text/html",
        "content-length": "26",
      }),
    ) as never;

    const result = await paidFetch(wallet, "https://gateway.test/x");

    expect(result).toEqual(
      expect.objectContaining({ ok: false, code: "INVALID_RESPONSE" }),
    );
    expect(mockWarn).toHaveBeenCalledWith(
      "Unreadable gateway response",
      expect.objectContaining({
        route: "/api/agent/v1/quests",
        status: 200,
        contentType: "text/html",
        contentLength: "26",
        bodyLength: 26,
        error: expect.stringContaining("json parse failed"),
      }),
    );
    expect(mockDebug).toHaveBeenCalledWith(
      "Unreadable gateway response preview",
      { route: "/api/agent/v1/quests", preview: "<html>gateway error</html>" },
    );
  });

  it("records a body that could not be read at all", async () => {
    global.fetch = jest.fn().mockResolvedValueOnce(
      rawResponse(200, async () => {
        throw Object.assign(new Error("The operation was aborted"), {
          name: "AbortError",
        });
      }),
    ) as never;

    await paidFetch(wallet, "https://gateway.test/x");

    expect(mockWarn).toHaveBeenCalledWith(
      "Unreadable gateway response",
      expect.objectContaining({
        bodyLength: null,
        error: "body read failed: AbortError: The operation was aborted",
      }),
    );
  });

  it("names the envelope field that did not match", async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce(
        rawResponse(200, async () => JSON.stringify({ ok: "yes" })),
      ) as never;

    await paidFetch(wallet, "https://gateway.test/x");

    expect(mockWarn).toHaveBeenCalledWith(
      "Unreadable gateway response",
      expect.objectContaining({
        error: expect.stringContaining("envelope mismatch: ok"),
      }),
    );
  });
});

describe("paidFetch settlement accounting", () => {
  const ELIGIBILITY_UNAVAILABLE = {
    ok: false,
    code: "ELIGIBILITY_UNAVAILABLE",
    category: "transport",
    message:
      "Your entry requirement couldn't be verified right now, so nothing was started or charged.",
    retryable: true,
  };

  function lifecycle() {
    let next = 0;
    return {
      beforePayment: jest.fn(async () => ({ reservationId: `r${++next}` })),
      paymentResult: jest.fn(async (_call: unknown) => undefined),
    };
  }

  function withHeaders(
    status: number,
    body: unknown,
    headers: Record<string, string>,
  ): Response {
    return {
      ...jsonResponse(status, body),
      headers: { get: (name: string) => headers[name] ?? null },
    } as unknown as Response;
  }

  beforeEach(() => {
    jest.clearAllMocks();
    createPaymentPayload.mockImplementation(
      async (required: { accepts: { amount: string }[] }) => ({
        x402Version: 2,
        resource: { url: "https://gateway.test/x" },
        accepted: required.accepts[0],
        payload: {
          authorization: { value: required.accepts[0]?.amount },
        },
      }),
    );
  });

  it("does not count a full-price payment the gateway cancelled for a 503", async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce(jsonResponse(402, quote()))
      .mockResolvedValueOnce(
        jsonResponse(503, ELIGIBILITY_UNAVAILABLE),
      ) as never;
    const payments = lifecycle();

    const result = await paidFetch(wallet, "https://gateway.test/x", {
      method: "POST",
      idempotencyKey: "start:run-1:0xagent",
      paymentLifecycle: payments,
    });

    expect(result).toMatchObject({
      status: 503,
      ok: false,
      code: "ELIGIBILITY_UNAVAILABLE",
      retryable: true,
      paid: false,
      discounted: false,
      settlement: "unsettled",
    });
    expect(result.paidAmountRaw).toBeUndefined();
    expect(payments.paymentResult).toHaveBeenCalledWith({
      reservationId: "r1",
      settled: false,
      unsettledReason: "handler_failed",
    });
  });

  it("does not count a discounted payment the gateway cancelled, nor re-pay it at full price", async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(402, quote({ mode: { type: "discount", percent: 40 } })),
      )
      .mockResolvedValueOnce(jsonResponse(503, ELIGIBILITY_UNAVAILABLE));
    global.fetch = fetchMock as never;
    const payments = lifecycle();

    const result = await paidFetch(wallet, "https://gateway.test/x", {
      method: "POST",
      idempotencyKey: "start:run-1:0xagent",
      paymentLifecycle: payments,
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({
      status: 503,
      code: "ELIGIBILITY_UNAVAILABLE",
      paid: false,
      discounted: false,
      settlement: "unsettled",
    });
    expect(result.paidAmountRaw).toBeUndefined();
    expect(result.savedAmountRaw).toBeUndefined();
    expect(payments.beforePayment).toHaveBeenCalledTimes(1);
    expect(payments.beforePayment).toHaveBeenCalledWith(
      expect.objectContaining({ phase: "discount", amountRaw: "600" }),
    );
    expect(payments.paymentResult).toHaveBeenCalledWith({
      reservationId: "r1",
      settled: false,
      unsettledReason: "handler_failed",
    });
  });

  it("counts one payment across a cancelled attempt and its successful same-key retry", async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce(jsonResponse(402, quote()))
      .mockResolvedValueOnce(jsonResponse(503, ELIGIBILITY_UNAVAILABLE))
      .mockResolvedValueOnce(jsonResponse(402, quote()))
      .mockResolvedValueOnce(
        jsonResponse(200, { ok: true, data: { started: true } }),
      ) as never;
    const payments = lifecycle();
    const options = {
      method: "POST" as const,
      idempotencyKey: "start:run-1:0xagent",
      paymentLifecycle: payments,
    };

    const first = await paidFetch(wallet, "https://gateway.test/x", options);
    const retry = await paidFetch(wallet, "https://gateway.test/x", options);

    expect(retry).toMatchObject({
      ok: true,
      paid: true,
      paidAmountRaw: FULL_PRICE,
      settlement: "settled",
    });
    const spent = [first, retry].reduce(
      (sum, call) => sum + BigInt(call.paidAmountRaw ?? "0"),
      0n,
    );
    expect(spent).toBe(BigInt(FULL_PRICE));
    expect(payments.paymentResult.mock.calls.map(([call]) => call)).toEqual([
      {
        reservationId: "r1",
        settled: false,
        unsettledReason: "handler_failed",
      },
      { reservationId: "r2", settled: true },
    ]);
  });

  it("does not count a payment the validator rejected", async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce(jsonResponse(402, quote()))
      .mockResolvedValueOnce(jsonResponse(402, { ok: false })) as never;
    const payments = lifecycle();

    const result = await paidFetch(wallet, "https://gateway.test/x", {
      paymentLifecycle: payments,
    });

    expect(result).toMatchObject({
      code: "X402_PAYMENT_VALIDATION_FAILED",
      paid: false,
      settlement: "unsettled",
    });
    expect(result.paidAmountRaw).toBeUndefined();
    expect(payments.paymentResult).toHaveBeenCalledWith({
      reservationId: "r1",
      settled: false,
      unsettledReason: "rejected",
    });
  });

  it("leaves a facilitator failure during settlement to reconciliation rather than calling it paid or unpaid", async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce(jsonResponse(402, quote()))
      .mockResolvedValueOnce(
        jsonResponse(502, { error: "facilitator unavailable" }),
      ) as never;
    const payments = lifecycle();

    const result = await paidFetch(wallet, "https://gateway.test/x", {
      paymentLifecycle: payments,
    });

    expect(result).toMatchObject({ paid: false, settlement: "unknown" });
    expect(result.paidAmountRaw).toBeUndefined();
    expect(payments.paymentResult).not.toHaveBeenCalled();
  });

  it("counts a settled payment once and records it as settled", async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce(jsonResponse(402, quote()))
      .mockResolvedValueOnce(
        withHeaders(
          200,
          { ok: true },
          {
            "PAYMENT-RESPONSE": Buffer.from(
              JSON.stringify({ success: true, transaction: "0xabc" }),
            ).toString("base64"),
          },
        ),
      ) as never;
    const payments = lifecycle();

    const result = await paidFetch(wallet, "https://gateway.test/x", {
      paymentLifecycle: payments,
    });

    expect(result).toMatchObject({
      paid: true,
      paidAmountRaw: FULL_PRICE,
      settlement: "settled",
    });
    expect(payments.paymentResult).toHaveBeenCalledWith({
      reservationId: "r1",
      settled: true,
    });
  });

  it("trusts a settlement receipt over the status when the handler failed after settling", async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce(jsonResponse(402, quote()))
      .mockResolvedValueOnce(
        withHeaders(500, ELIGIBILITY_UNAVAILABLE, {
          "PAYMENT-RESPONSE": Buffer.from(
            JSON.stringify({ success: true, transaction: "0xabc" }),
          ).toString("base64"),
        }),
      ) as never;

    const result = await paidFetch(wallet, "https://gateway.test/x");

    expect(result).toMatchObject({
      paid: true,
      paidAmountRaw: FULL_PRICE,
      settlement: "settled",
    });
  });
});

describe("paidFetch replayed requests", () => {
  const REPLAYED = { "agent-idempotent-replay": "completed" };

  function replayResponse(status = 200): Response {
    return {
      ...jsonResponse(status, { ok: true, data: { started: true } }),
      headers: {
        get: (name: string) =>
          (REPLAYED as Record<string, string>)[name] ?? null,
      },
    } as unknown as Response;
  }

  beforeEach(() => {
    jest.clearAllMocks();
    createPaymentPayload.mockImplementation(
      async (required: { accepts: { amount: string }[] }) => ({
        x402Version: 2,
        resource: { url: "https://gateway.test/x" },
        accepted: required.accepts[0],
        payload: {
          authorization: { value: required.accepts[0]?.amount },
        },
      }),
    );
  });

  it("does not count a signed payment the gateway answered from its ledger", async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce(jsonResponse(402, quote()))
      .mockResolvedValueOnce(replayResponse()) as never;
    const order: string[] = [];
    const payments = {
      beforePayment: jest.fn(async () => ({ reservationId: "r-new" })),
      paymentResult: jest.fn(async (_call: unknown) => {
        order.push("paymentResult");
      }),
      reconcileReplay: jest.fn(async (_call: unknown) => {
        order.push("reconcileReplay");
        return null;
      }),
    };

    const result = await paidFetch(wallet, "https://gateway.test/x", {
      method: "POST",
      idempotencyKey: "finish:run-1",
      paymentLifecycle: payments,
    });

    expect(result).toMatchObject({
      ok: true,
      paid: false,
      settlement: "unsettled",
      replay: "completed",
    });
    expect(result.paidAmountRaw).toBeUndefined();
    // The earlier attempt's reservation is reconciled before this one is released.
    expect(order).toEqual(["reconcileReplay", "paymentResult"]);
    expect(payments.reconcileReplay).toHaveBeenCalledWith(
      expect.objectContaining({
        idempotencyKey: "finish:run-1",
        excludeReservationId: "r-new",
      }),
    );
    expect(payments.paymentResult).toHaveBeenCalledWith({
      reservationId: "r-new",
      settled: false,
      unsettledReason: "replayed",
    });
  });

  it("accounts the earlier settled payment once when a replay recovers it", async () => {
    global.fetch = jest.fn().mockResolvedValue(replayResponse()) as never;
    const reconcileReplay = jest
      .fn()
      .mockResolvedValueOnce({ amountRaw: FULL_PRICE, discounted: false })
      .mockResolvedValueOnce(null);
    const payments = {
      beforePayment: jest.fn(),
      paymentResult: jest.fn(),
      reconcileReplay,
    };
    const options = {
      method: "POST" as const,
      idempotencyKey: "finish:run-1",
      paymentLifecycle: payments,
    };

    const recovered = await paidFetch(
      wallet,
      "https://gateway.test/x",
      options,
    );
    const again = await paidFetch(wallet, "https://gateway.test/x", options);

    expect(recovered).toMatchObject({
      paid: true,
      paidAmountRaw: FULL_PRICE,
      recoveredPayment: true,
    });
    expect(again.paid).toBe(false);
    expect(again.paidAmountRaw).toBeUndefined();
    expect(payments.beforePayment).not.toHaveBeenCalled();
  });

  it("reports a signed payment whose answer was lost as uncertain", async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce(jsonResponse(402, quote()))
      .mockRejectedValueOnce(new TypeError("fetch failed")) as never;
    const onUncertainPayment = jest.fn();

    await expect(
      paidFetch(wallet, "https://gateway.test/x", {
        method: "POST",
        idempotencyKey: "finish:run-1",
        onUncertainPayment,
      }),
    ).rejects.toThrow("fetch failed");
    expect(onUncertainPayment).toHaveBeenCalledWith({
      idempotencyKey: "finish:run-1",
      amountRaw: FULL_PRICE,
      discounted: false,
    });
  });

  it("reports an unknown settlement as uncertain", async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce(jsonResponse(402, quote()))
      .mockResolvedValueOnce(
        jsonResponse(502, { error: "facilitator unavailable" }),
      ) as never;
    const onUncertainPayment = jest.fn();

    const result = await paidFetch(wallet, "https://gateway.test/x", {
      idempotencyKey: "list",
      onUncertainPayment,
    });

    expect(result.settlement).toBe("unknown");
    expect(onUncertainPayment).toHaveBeenCalledWith(
      expect.objectContaining({
        idempotencyKey: "list",
        amountRaw: FULL_PRICE,
      }),
    );
  });
});
