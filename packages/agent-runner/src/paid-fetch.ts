import { randomUUID } from "crypto";
import { z } from "zod";
import { canonicalize } from "json-canonicalize";
import { x402Client, x402HTTPClient } from "@x402/core/client";
import type { PaymentPayload } from "@x402/core/types";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { AGENTKIT, type AgentkitExtension } from "@worldcoin/agentkit-core";
import { createAgentkitClient } from "@worldcoin/agentkit";
import { getLogger } from "@vendor/logger";
import { IDEMPOTENT_REPLAY_HEADER } from "@/packages/agent-gateway/src/codes";
import type { AgentWallet } from "./wallet";
import { AGENT_SETTLEMENT_TIMEOUT_MS, agentFetch } from "./timeouts";

const log = getLogger("agent-runner:paid-fetch");

export interface PaidFetchOptions {
  method?: "GET" | "POST";
  body?: unknown;
  idempotencyKey?: string;
  bearerToken?: string;
  maxPaymentRaw?: string;
  paymentLifecycle?: X402PaymentLifecycle;
  discountEligibility?: WorldDiscountEligibility;
  /** A signed payment was sent but its settlement is not known. */
  onUncertainPayment?: (payment: UncertainPayment) => void;
}

export interface UncertainPayment {
  idempotencyKey: string;
  amountRaw: string;
  savedAmountRaw?: string;
  discounted: boolean;
}

// Must come from trusted server state; "unverified" skips identity-gated pricing.
export type WorldDiscountEligibility = "verified" | "unverified" | "unknown";

export interface X402PaymentLifecycle {
  beforePayment(input: {
    url: string;
    method: "GET" | "POST";
    body?: unknown;
    idempotencyKey: string;
    phase: "discount" | "full";
    amountRaw: string;
  }): Promise<{
    reservationId: string;
    /**
     * Trustworthy evidence — e.g. the resource's own durable
     * request-idempotency ledger — that this exact logical request already
     * completed remotely, with the local reservation already reconciled to
     * match. When set, paidFetch must not sign or send a new payment; it
     * returns this result to the caller as-is instead.
     */
    recovered?: { status: number; body: unknown };
  }>;
  paymentResult(input: {
    reservationId: string;
    settled: boolean;
    /** Why it did not settle, when it is known not to have. */
    unsettledReason?: X402UnsettledReason;
  }): Promise<void>;
  /**
   * Settle, once, the earlier reservation for a request the gateway replayed as
   * completed. Returns what to account now, or null when it was already accounted.
   */
  reconcileReplay?(input: {
    url: string;
    method: "GET" | "POST";
    body: unknown;
    idempotencyKey: string;
    excludeReservationId?: string;
  }): Promise<{ amountRaw: string; discounted: boolean } | null>;
}

// Only handler_failed proves no charge: x402 cancels settlement when the handler answers 400 or above.
// "replayed" means the gateway answered from its ledger, so this signed payment never reached settlement.
export type X402UnsettledReason =
  | "handler_failed"
  | "rejected"
  | "not_sent"
  | "replayed";

export type X402Settlement = "settled" | "unsettled" | "unknown";

export interface PaidFetchResult<T = unknown> {
  status: number;
  ok: boolean;
  code?: string;
  category?: "payment" | "transport" | "authentication";
  message?: string;
  retryable?: boolean;
  data?: T;
  intent?: unknown;
  /** True only when the payment is known to have settled. */
  paid: boolean;
  discounted: boolean;
  paidAmountRaw?: string;
  /** Full price minus what was paid, when the World discount was honoured. */
  savedAmountRaw?: string;
  /** Present whenever a signed payment was sent with the request. */
  settlement?: X402Settlement;
  /** The gateway answered from its request ledger instead of running the request. */
  replay?: "completed" | "failed";
  /** The payment counted here was settled by an earlier attempt of this request. */
  recoveredPayment?: boolean;
}

/** The server stamps its mode onto the declaration it sends with each 402. */
type AgentkitMode =
  | { type: "free" }
  | { type: "free-trial"; uses?: number }
  | { type: "discount"; percent: number; uses?: number };

type QuotedExtension = AgentkitExtension & { mode?: AgentkitMode };

type PaymentRequired = ReturnType<x402HTTPClient["getPaymentRequiredResponse"]>;

let cachedHttpClient: x402HTTPClient | null = null;
let cachedWalletAddress: string | null = null;

/**
 * Official v2 client rather than a hand-rolled wire format.
 *
 * x402 v2 negotiates over `PAYMENT-REQUIRED` / `PAYMENT-SIGNATURE` /
 * `PAYMENT-RESPONSE`; reproducing that by hand (and sending v1's `X-PAYMENT`)
 * silently fails against a v2 resource server.
 */
function httpClient(wallet: AgentWallet): x402HTTPClient {
  if (cachedHttpClient && cachedWalletAddress === wallet.address) {
    return cachedHttpClient;
  }
  const client = new x402Client();
  registerExactEvmScheme(client, { signer: wallet.x402Signer as never });
  cachedHttpClient = new x402HTTPClient(client);
  cachedWalletAddress = wallet.address;
  return cachedHttpClient;
}

function agentkitClientFor(wallet: AgentWallet) {
  return createAgentkitClient({
    signer: {
      // 'evm' is not a valid signer type; the library accepts eip191 (EOA
      // personal_sign) or eip1271 (contract signature), and requires chainId.
      type: "eip191",
      chainId: wallet.caip2,
      address: wallet.address,
      signMessage: (message: string) => wallet.signMessage(message),
    },
  });
}

function baseHeaders(options: PaidFetchOptions): Record<string, string> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
  };
  if (options.bearerToken) {
    headers.authorization = `Bearer ${options.bearerToken}`;
  }
  headers["idempotency-key"] = options.idempotencyKey ?? randomUUID();
  return headers;
}

function serializeRequestBody(body: unknown): string {
  return canonicalize(body);
}

function readAgentkitExtension(
  paymentRequired: PaymentRequired,
): QuotedExtension | null {
  const extension = (
    paymentRequired as unknown as {
      extensions?: Record<string, QuotedExtension>;
    }
  )?.extensions?.[AGENTKIT];
  return extension?.info ? extension : null;
}

/**
 * Apply the declared discount to every quoted requirement.
 *
 * The server never re-quotes: in discount mode AgentKit's request hook only
 * records that this human is entitled, then lets verification fail on the
 * short payment and recovers it in `onVerifyFailure`. So computing the reduced
 * amount is the client's job, and it must match the server's arithmetic
 * exactly — same BigInt floor division, or the payment reads as underpaid and
 * is refused outright.
 */
export function applyDiscount(
  paymentRequired: PaymentRequired,
  percent: number,
): PaymentRequired | null {
  if (!Number.isInteger(percent) || percent < 1 || percent > 100) return null;

  const accepts = paymentRequired.accepts ?? [];
  if (accepts.length === 0) return null;

  const discountedAccepts = accepts.map((requirement) => {
    const full = BigInt(requirement.amount);
    const discounted = (full * BigInt(100 - percent)) / 100n;
    return { ...requirement, amount: String(discounted) };
  });

  // A zero quote cannot be paid, and the server rejects anything at or above
  // full price as "not actually discounted".
  if (
    discountedAccepts.some((r, i) => {
      const discounted = BigInt(r.amount);
      return discounted <= 0n || discounted >= BigInt(accepts[i]!.amount);
    })
  ) {
    return null;
  }

  return { ...paymentRequired, accepts: discountedAccepts };
}

export function restoreCanonicalAcceptedRequirement(
  payload: PaymentPayload,
  discountedQuote: PaymentRequired,
  canonicalQuote: PaymentRequired,
): PaymentPayload {
  if (payload.x402Version !== 2) {
    throw new Error("X402_DISCOUNT_REQUIRES_V2");
  }
  const selectedIndex = discountedQuote.accepts.findIndex(
    (requirement) =>
      JSON.stringify(requirement) === JSON.stringify(payload.accepted),
  );
  const canonical = canonicalQuote.accepts[selectedIndex];
  if (selectedIndex < 0 || !canonical) {
    throw new Error("X402_DISCOUNT_REQUIREMENT_MISMATCH");
  }
  return { ...payload, accepted: canonical };
}

function quoteWithinBudget(
  paymentRequired: PaymentRequired,
  maxPaymentRaw: string | undefined,
): boolean {
  if (maxPaymentRaw === undefined) return true;
  if (!/^\d+$/.test(maxPaymentRaw)) return false;
  const amounts = paymentRequired.accepts ?? [];
  return (
    amounts.length > 0 &&
    amounts.every(
      (requirement) =>
        /^\d+$/.test(requirement.amount) &&
        BigInt(requirement.amount) <= BigInt(maxPaymentRaw),
    )
  );
}

function paymentBudgetFailure<T>(): PaidFetchResult<T> {
  return {
    status: 403,
    ok: false,
    code: "X402_PAYMENT_BUDGET_EXCEEDED",
    category: "payment",
    message: "The quoted payment exceeds the remaining authorized budget.",
    retryable: false,
    paid: false,
    discounted: false,
  };
}

async function reservePayment(
  options: PaidFetchOptions,
  url: string,
  headers: Record<string, string>,
  phase: "discount" | "full",
  amountRaw: string | undefined,
) {
  if (!options.paymentLifecycle) return null;
  if (!amountRaw || !/^\d+$/.test(amountRaw)) {
    throw new Error("X402_PAYMENT_QUOTE_INVALID");
  }
  return options.paymentLifecycle.beforePayment({
    url,
    method: options.method ?? "GET",
    body: options.body ?? null,
    idempotencyKey: headers["idempotency-key"]!,
    phase,
    amountRaw,
  });
}

/** Builds a `PaidFetchResult` from evidence recovered out-of-band, without
 * ever constructing or dereferencing a real `Response` object. */
function resultFromRecovered<T>(
  recovered: { status: number; body: unknown },
  paidAmountRaw: string | undefined,
  discounted: boolean,
): PaidFetchResult<T> {
  const body = responseEnvelopeSchema.safeParse(recovered.body);
  if (!body.success) {
    return {
      status: recovered.status,
      ok: false,
      code: "INVALID_RESPONSE",
      message: "The recovered response was malformed.",
      retryable: false,
      paid: true,
      discounted,
      ...(paidAmountRaw ? { paidAmountRaw } : {}),
    };
  }
  return {
    status: recovered.status,
    ok: body.data.ok === true,
    code: body.data.code,
    category: body.data.category as PaidFetchResult["category"],
    message: body.data.message,
    retryable: body.data.retryable === true,
    data: (body.data.data ?? undefined) as T | undefined,
    intent: body.data.intent ?? null,
    paid: true,
    discounted,
    settlement: "settled",
    ...(paidAmountRaw ? { paidAmountRaw } : {}),
  };
}

async function recordPaymentResult(
  options: PaidFetchOptions,
  reservation: { reservationId: string } | null,
  settled: boolean,
  unsettledReason?: X402UnsettledReason,
) {
  if (!reservation || !options.paymentLifecycle) return;
  await options.paymentLifecycle.paymentResult({
    reservationId: reservation.reservationId,
    settled,
    ...(!settled && unsettledReason ? { unsettledReason } : {}),
  });
}

// An unknown outcome is left reserved, so the lifecycle's own reconciliation decides it later.
async function recordSettlement(
  options: PaidFetchOptions,
  reservation: { reservationId: string } | null,
  read: PaidRead<unknown>,
) {
  if (read.result.settlement === "settled") {
    await recordPaymentResult(options, reservation, true);
  } else if (read.result.settlement === "unsettled") {
    await recordPaymentResult(
      options,
      reservation,
      false,
      read.unsettledReason ?? "rejected",
    );
  }
}

/**
 * Fetch a priced gateway endpoint, negotiating the World identity discount and
 * the x402 payment.
 *
 * `createAgentkitClient` signs the World challenge but explicitly does not
 * create payments, and the generic x402 client knows nothing about the
 * discount, so the combination is composed here.
 *
 * The identity header and the payment travel in the *same* request. The
 * server's protected-request hook runs before payment verification on every
 * call, so that one request both proves the human and pays; probing first would
 * spend the challenge nonce, which the gateway records as used, and leave the
 * paying request unidentified and charged in full.
 */
export async function paidFetch<T = unknown>(
  wallet: AgentWallet,
  url: string,
  options: PaidFetchOptions = {},
): Promise<PaidFetchResult<T>> {
  const method = options.method ?? "GET";
  const headers = baseHeaders(options);
  const init: RequestInit = {
    method,
    headers,
    ...(method !== "GET" && options.body !== undefined
      ? { body: serializeRequestBody(options.body) }
      : {}),
  };
  return negotiate<T>(wallet, url, init, headers, options, envelopeReader<T>());
}

interface ResponseReader<T> {
  read(response: Response, context: ResponseContext): Promise<PaidRead<T>>;
  recovered(
    recovered: { status: number; body: unknown },
    paidAmountRaw: string | undefined,
    discounted: boolean,
  ): PaidFetchResult<T>;
}

function envelopeReader<T>(): ResponseReader<T> {
  return {
    read: (response, context) => readPaidResponse<T>(response, context),
    recovered: (recovered, paidAmountRaw, discounted) =>
      resultFromRecovered<T>(recovered, paidAmountRaw, discounted),
  };
}

export interface RawPaidRequest {
  method: "GET" | "POST";
  // Must include idempotency-key; paidRequest only adds the x402 headers.
  headers: Record<string, string>;
  body?: string;
}

// response is null when the payment was refused locally, before any request was sent.
export async function paidRequest(
  wallet: AgentWallet,
  url: string,
  request: RawPaidRequest,
  options: Omit<PaidFetchOptions, "method" | "idempotencyKey" | "bearerToken"> = {},
): Promise<{ response: Response | null; result: PaidFetchResult<Response> }> {
  const headers = { ...request.headers };
  if (!headers["idempotency-key"]) {
    throw new Error("paidRequest requires an idempotency-key header");
  }
  const init: RequestInit = {
    method: request.method,
    headers,
    ...(request.body !== undefined ? { body: request.body } : {}),
  };
  const result = await negotiate<Response>(
    wallet,
    url,
    init,
    headers,
    {
      ...options,
      method: request.method,
      idempotencyKey: headers["idempotency-key"],
    },
    RAW_READER,
  );
  return { response: result.data ?? null, result };
}

const RAW_READER: ResponseReader<Response> = {
  async read(response, context) {
    const outcome = context.signed ? await rawSettlementOf(response) : null;
    const paid = outcome?.settlement === "settled";
    const discounted = context.discounted && (!context.signed || paid);
    return {
      result: {
        status: response.status,
        ok: response.ok,
        ...(context.signed && response.status === 402
          ? {
              code: "X402_PAYMENT_VALIDATION_FAILED",
              category: "payment" as const,
              message: "The x402 validator rejected the signed payment.",
              retryable: false,
            }
          : {}),
        data: response,
        paid,
        discounted,
        ...(paid && context.amountRaw ? { paidAmountRaw: context.amountRaw } : {}),
        ...(paid && context.savedAmountRaw
          ? { savedAmountRaw: context.savedAmountRaw }
          : {}),
        ...(outcome ? { settlement: outcome.settlement } : {}),
        ...(replayOf(response) ? { replay: replayOf(response) } : {}),
      },
      ...(outcome?.reason ? { unsettledReason: outcome.reason } : {}),
    };
  },
  recovered(recovered, paidAmountRaw, discounted) {
    const response = new Response(JSON.stringify(recovered.body ?? null), {
      status: recovered.status,
      headers: { "content-type": "application/json" },
    });
    return {
      status: recovered.status,
      ok: response.ok,
      data: response,
      paid: true,
      discounted,
      settlement: "settled",
      ...(paidAmountRaw ? { paidAmountRaw } : {}),
    };
  },
};

// @x402/next omits PAYMENT-RESPONSE when a paid tool fails, so a receipt-less error proves no charge.
async function rawSettlementOf(
  response: Response,
): Promise<{ settlement: X402Settlement; reason?: X402UnsettledReason }> {
  if (response.status === 402) {
    return { settlement: "unsettled", reason: "rejected" };
  }
  const receipt = settlementReceipt(response);
  if (receipt) {
    if (receipt.success === true) return { settlement: "settled" };
    if (receipt.success === false) {
      return { settlement: "unsettled", reason: "rejected" };
    }
    return { settlement: "unknown" };
  }
  if (replayOf(response)) return { settlement: "unsettled", reason: "replayed" };
  if (response.status >= 400) {
    return { settlement: "unsettled", reason: "handler_failed" };
  }
  const payload = (await response
    .clone()
    .json()
    .catch(() => null)) as {
    error?: unknown;
    result?: { isError?: unknown };
  } | null;
  if (payload && (payload.error || payload.result?.isError === true)) {
    return { settlement: "unsettled", reason: "handler_failed" };
  }
  return { settlement: "unknown" };
}

async function negotiate<T>(
  wallet: AgentWallet,
  url: string,
  init: RequestInit,
  headers: Record<string, string>,
  options: PaidFetchOptions,
  reader: ResponseReader<T>,
): Promise<PaidFetchResult<T>> {
  const http = httpClient(wallet);

  const response = await agentFetch(url, init);
  if (response.status !== 402) {
    return accountReplay(
      options,
      url,
      headers,
      await readResult(reader, response, UNPAID),
    );
  }

  const readQuote = async (res: Response): Promise<PaymentRequired> => {
    const body = await res
      .clone()
      .json()
      .catch(() => null);
    return http.getPaymentRequiredResponse(
      (name) => res.headers.get(name),
      body,
    );
  };

  const rejectionReason = async (res: Response): Promise<string | null> =>
    (await readQuote(res).catch(() => null))?.error ?? null;

  let paymentRequired = await readQuote(response);
  const extension =
    options.discountEligibility === "unverified"
      ? null
      : readAgentkitExtension(paymentRequired);
  const mode = extension?.mode;

  // 'free' and 'free-trial' are granted by the identity header alone: the hook
  // short-circuits the paywall, so sending a payment would overpay for access
  // already given.
  if (extension && (mode?.type === "free" || mode?.type === "free-trial")) {
    try {
      const granted = await agentFetch(url, {
        ...init,
        headers: {
          ...headers,
          [AGENTKIT]: await agentkitClientFor(wallet).createHeader(extension),
        },
      });
      if (granted.status !== 402) {
        return accountReplay(
          options,
          url,
          headers,
          await readResult(reader, granted, { signed: false, discounted: true }),
        );
      }
      // Trial exhausted. That challenge is spent, so pay against the fresh
      // quote without an identity header rather than replaying a used nonce.
      paymentRequired = await readQuote(granted);
    } catch {
      // A World failure must never block payment: fall through at full price.
    }
  }

  if (extension && mode?.type === "discount") {
    const discountedQuote = applyDiscount(paymentRequired, mode.percent);
    if (discountedQuote) {
      if (!quoteWithinBudget(discountedQuote, options.maxPaymentRaw)) {
        return paymentBudgetFailure<T>();
      }
      let identityHeader: string | null = null;
      try {
        identityHeader =
          await agentkitClientFor(wallet).createHeader(extension);
      } catch {
        identityHeader = null;
      }
      if (identityHeader) {
        const reservation = await reservePayment(
          options,
          url,
          headers,
          "discount",
          discountedQuote.accepts?.[0]?.amount,
        );
        if (reservation?.recovered) {
          return reader.recovered(
            reservation.recovered,
            discountedQuote.accepts?.[0]?.amount,
            true,
          );
        }
        let payload: PaymentPayload | null;
        let discountedAmountRaw: string | undefined;
        try {
          const discountedPayload =
            await http.createPaymentPayload(discountedQuote);
          if (discountedPayload.x402Version !== 2) {
            throw new Error("X402_DISCOUNT_REQUIRES_V2");
          }
          discountedAmountRaw = discountedPayload.accepted.amount;
          payload = restoreCanonicalAcceptedRequirement(
            discountedPayload,
            discountedQuote,
            paymentRequired,
          );
        } catch {
          await recordPaymentResult(options, reservation, false, "not_sent");
          payload = null;
        }
        if (payload) {
          const savedAmountRaw = amountDifference(
            paymentRequired.accepts?.[0]?.amount,
            discountedAmountRaw,
          );
          const sent = {
            amountRaw: discountedAmountRaw ?? "",
            ...(savedAmountRaw ? { savedAmountRaw } : {}),
            discounted: true,
          };
          const discountedResponse = await signedFetch(
            url,
            {
              ...init,
              headers: {
                ...headers,
                [AGENTKIT]: identityHeader,
                ...http.encodePaymentSignatureHeader(payload),
              },
            },
            options,
            headers,
            sent,
          );

          // A non-402 answer is final for this request: a handler error is not a cue to pay full price.
          if (discountedResponse.status !== 402) {
            const read = await reader.read(discountedResponse, {
              signed: true,
              discounted: true,
              amountRaw: discountedAmountRaw,
              savedAmountRaw,
            });
            return finishSigned(read, options, url, headers, reservation, sent);
          }
          await recordPaymentResult(options, reservation, false, "rejected");
          log.debug("x402 discounted payment rejected", {
            route: new URL(url).pathname,
            reason: await rejectionReason(discountedResponse),
            amountRaw: discountedAmountRaw,
          });
          const fullPriceChallenge = await agentFetch(url, init);
          if (fullPriceChallenge.status !== 402) {
            return accountReplay(
              options,
              url,
              headers,
              await readResult(reader, fullPriceChallenge, UNPAID),
            );
          }
          paymentRequired = await readQuote(fullPriceChallenge);
        }
      }
    }
  }

  if (!quoteWithinBudget(paymentRequired, options.maxPaymentRaw)) {
    return paymentBudgetFailure<T>();
  }
  const reservation = await reservePayment(
    options,
    url,
    headers,
    "full",
    paymentRequired.accepts?.[0]?.amount,
  );
  if (reservation?.recovered) {
    return reader.recovered(
      reservation.recovered,
      paymentRequired.accepts?.[0]?.amount,
      false,
    );
  }
  let payload;
  try {
    payload = await http.createPaymentPayload(paymentRequired);
  } catch (error) {
    await recordPaymentResult(options, reservation, false, "not_sent");
    throw error;
  }
  const sent = {
    amountRaw: paymentRequired.accepts?.[0]?.amount ?? "",
    discounted: false,
  };
  const paidResponse = await signedFetch(
    url,
    {
      ...init,
      headers: { ...headers, ...http.encodePaymentSignatureHeader(payload) },
    },
    options,
    headers,
    sent,
  );
  if (paidResponse.status === 402) {
    log.warn("x402 payment rejected", {
      route: new URL(url).pathname,
      reason: await rejectionReason(paidResponse),
      amountRaw: paymentRequired.accepts?.[0]?.amount,
    });
  }
  const read = await reader.read(paidResponse, {
    signed: true,
    discounted: false,
    amountRaw: paymentRequired.accepts?.[0]?.amount,
  });
  return finishSigned(read, options, url, headers, reservation, sent);
}

function amountDifference(
  fullRaw: string | undefined,
  paidRaw: string | undefined,
): string | undefined {
  if (
    !fullRaw ||
    !paidRaw ||
    !/^\d+$/.test(fullRaw) ||
    !/^\d+$/.test(paidRaw)
  ) {
    return undefined;
  }
  const saved = BigInt(fullRaw) - BigInt(paidRaw);
  return saved > 0n ? saved.toString() : undefined;
}

const RESPONSE_PREVIEW_CHARS = 200;

type ReadBody = {
  parsed: unknown;
  length: number | null;
  preview: string | null;
  error: string | null;
};

async function readResponseBody(response: Response): Promise<ReadBody> {
  let raw: string;
  try {
    raw = await response.text();
  } catch (error) {
    return {
      parsed: null,
      length: null,
      preview: null,
      error: `body read failed: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`,
    };
  }
  const preview = raw.slice(0, RESPONSE_PREVIEW_CHARS);
  try {
    return {
      parsed: JSON.parse(raw),
      length: raw.length,
      preview,
      error: null,
    };
  } catch (error) {
    return {
      parsed: null,
      length: raw.length,
      preview,
      error: `json parse failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

// Evidence for a response the gateway reported as sent but the runner could not read.
function logUnreadableResponse(
  response: Response,
  read: ReadBody,
  context: { paid: boolean; discounted: boolean },
  schemaError?: z.ZodError,
) {
  let route: string | null = null;
  try {
    route = response.url ? new URL(response.url).pathname : null;
  } catch {
    route = null;
  }
  log.warn("Unreadable gateway response", {
    route,
    status: response.status,
    contentType: response.headers.get("content-type"),
    contentLength: response.headers.get("content-length"),
    contentEncoding: response.headers.get("content-encoding"),
    bodyLength: read.length,
    bodyUsed: response.bodyUsed,
    error:
      read.error ??
      `envelope mismatch: ${schemaError?.issues
        .slice(0, 3)
        .map((issue) => `${issue.path.join(".") || "(root)"} ${issue.message}`)
        .join("; ")}`,
    ...context,
  });
  log.debug("Unreadable gateway response preview", {
    route,
    preview: read.preview,
  });
}

interface ResponseContext {
  signed: boolean;
  discounted: boolean;
  amountRaw?: string;
  savedAmountRaw?: string;
}

const UNPAID: ResponseContext = { signed: false, discounted: false };

interface PaidRead<T> {
  result: PaidFetchResult<T>;
  unsettledReason?: X402UnsettledReason;
}

function settlementReceipt(response: Response): { success?: unknown } | null {
  const raw =
    response.headers.get("PAYMENT-RESPONSE") ??
    response.headers.get("X-PAYMENT-RESPONSE");
  if (!raw) return null;
  try {
    const decoded = JSON.parse(Buffer.from(raw, "base64").toString("utf8"));
    return decoded && typeof decoded === "object" ? decoded : {};
  } catch {
    return {};
  }
}

function replayOf(response: Response): "completed" | "failed" | undefined {
  const marker = response.headers.get(IDEMPOTENT_REPLAY_HEADER);
  return marker === "completed" || marker === "failed" ? marker : undefined;
}

// A completed replay is the earlier attempt's payment: account it once, from the reservation ledger.
async function accountReplay<T>(
  options: PaidFetchOptions,
  url: string,
  headers: Record<string, string>,
  result: PaidFetchResult<T>,
  excludeReservationId?: string,
): Promise<PaidFetchResult<T>> {
  const reconcile = options.paymentLifecycle?.reconcileReplay;
  if (result.replay !== "completed" || !reconcile) return result;
  const recovered = await reconcile.call(options.paymentLifecycle, {
    url,
    method: options.method ?? "GET",
    body: options.body ?? null,
    idempotencyKey: headers["idempotency-key"]!,
    ...(excludeReservationId ? { excludeReservationId } : {}),
  });
  return recovered
    ? {
        ...result,
        paid: true,
        discounted: recovered.discounted,
        paidAmountRaw: recovered.amountRaw,
        recoveredPayment: true,
      }
    : result;
}

function reportUncertain(
  options: PaidFetchOptions,
  headers: Record<string, string>,
  sent: Omit<UncertainPayment, "idempotencyKey">,
) {
  if (!sent.amountRaw || !/^\d+$/.test(sent.amountRaw)) return;
  options.onUncertainPayment?.({
    idempotencyKey: headers["idempotency-key"]!,
    ...sent,
  });
}

async function signedFetch(
  url: string,
  init: RequestInit,
  options: PaidFetchOptions,
  headers: Record<string, string>,
  sent: Omit<UncertainPayment, "idempotencyKey">,
): Promise<Response> {
  try {
    return await agentFetch(url, init, AGENT_SETTLEMENT_TIMEOUT_MS);
  } catch (error) {
    // The payment may have settled even though no answer arrived.
    reportUncertain(options, headers, sent);
    throw error;
  }
}

async function finishSigned<T>(
  read: PaidRead<T>,
  options: PaidFetchOptions,
  url: string,
  headers: Record<string, string>,
  reservation: { reservationId: string } | null,
  sent: Omit<UncertainPayment, "idempotencyKey">,
): Promise<PaidFetchResult<T>> {
  // Earlier settlement evidence is reconciled before this attempt's own reservation is touched.
  const result = await accountReplay(
    options,
    url,
    headers,
    read.result,
    reservation?.reservationId,
  );
  await recordSettlement(options, reservation, read);
  if (read.result.settlement === "unknown") {
    reportUncertain(options, headers, sent);
  }
  return result;
}

// @x402/next releases a handler's answer only after settlement, and cancels settlement for any answer of 400 or above.
function settlementOf(
  response: Response,
  answeredByGateway: boolean,
): { settlement: X402Settlement; reason?: X402UnsettledReason } {
  if (response.status === 402) {
    return { settlement: "unsettled", reason: "rejected" };
  }
  const receipt = settlementReceipt(response);
  if (receipt) {
    if (receipt.success === true) return { settlement: "settled" };
    if (receipt.success === false) {
      return { settlement: "unsettled", reason: "rejected" };
    }
    return { settlement: "unknown" };
  }
  if (replayOf(response))
    return { settlement: "unsettled", reason: "replayed" };
  if (response.status < 400) return { settlement: "settled" };
  return answeredByGateway
    ? { settlement: "unsettled", reason: "handler_failed" }
    : { settlement: "unknown" };
}

async function readResult<T>(
  reader: ResponseReader<T>,
  response: Response,
  context: ResponseContext,
): Promise<PaidFetchResult<T>> {
  return (await reader.read(response, context)).result;
}

async function readPaidResponse<T>(
  response: Response,
  context: ResponseContext,
): Promise<PaidRead<T>> {
  const read = await readResponseBody(response);
  const body = responseEnvelopeSchema.safeParse(read.parsed);
  const outcome = context.signed
    ? settlementOf(response, body.success && typeof body.data.ok === "boolean")
    : null;
  const paid = outcome?.settlement === "settled";
  // A discount is only real once the short payment it priced has settled.
  const discounted = context.discounted && (!context.signed || paid);
  const facts = {
    paid,
    discounted,
    ...(paid && context.amountRaw ? { paidAmountRaw: context.amountRaw } : {}),
    ...(paid && context.savedAmountRaw
      ? { savedAmountRaw: context.savedAmountRaw }
      : {}),
    ...(outcome ? { settlement: outcome.settlement } : {}),
    ...(replayOf(response) ? { replay: replayOf(response) } : {}),
  };
  const unsettledReason = outcome?.reason;
  const rejected = context.signed && response.status === 402;
  if (!body.success) {
    logUnreadableResponse(response, read, { paid, discounted }, body.error);
    return {
      result: {
        status: response.status,
        ok: false,
        code: "INVALID_RESPONSE",
        message: "The server returned a malformed JSON response.",
        retryable: response.status >= 500,
        ...facts,
      },
      ...(unsettledReason ? { unsettledReason } : {}),
    };
  }
  return {
    result: {
      status: response.status,
      ok: body.data.ok === true,
      code:
        body.data.code ??
        (rejected ? "X402_PAYMENT_VALIDATION_FAILED" : undefined),
      category:
        typeof body.data.category === "string"
          ? (body.data.category as PaidFetchResult["category"])
          : rejected
            ? "payment"
            : undefined,
      message:
        body.data.message ??
        (rejected
          ? "The x402 validator rejected the signed payment."
          : undefined),
      retryable: body.data.retryable === true || (rejected ? false : undefined),
      data: (body.data.data ?? undefined) as T | undefined,
      intent: body.data.intent ?? null,
      ...facts,
    },
    ...(unsettledReason ? { unsettledReason } : {}),
  };
}

const responseEnvelopeSchema = z
  .object({
    ok: z.boolean().optional(),
    code: z.string().optional(),
    category: z.enum(["payment", "transport", "authentication"]).optional(),
    message: z.string().optional(),
    retryable: z.boolean().optional(),
    data: z.unknown().optional(),
    intent: z.unknown().optional(),
  })
  .passthrough();
