import {
  paidFetch,
  paidRequest,
  type PaidFetchResult,
  type RawPaidRequest,
  type UncertainPayment,
  type WorldDiscountEligibility,
  type X402PaymentLifecycle,
} from "./paid-fetch";
import { z } from "zod";
import type { AgentWallet } from "./wallet";
import type { RunnerConfig } from "./config";
import {
  GATEWAY_REDIRECTED,
  WALLET_PROVIDER_TIMEOUT,
  agentFetch,
} from "./timeouts";

const MAX_UNRESOLVED_PAYMENTS = 32;

export class AgentPaymentError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "AgentPaymentError";
  }
}

// Keeps the "Session" prefix that call() classifies as an authentication failure.
export class AgentSessionError extends Error {
  readonly code: string;
  readonly status: number;
  readonly retryable: boolean;

  constructor(
    stage: "challenge" | "issuance",
    input: { code: string; status: number; retryable: boolean; message: string },
  ) {
    super(`Session ${stage} failed: ${input.message}`);
    this.name = "AgentSessionError";
    this.code = input.code;
    this.status = input.status;
    this.retryable = input.retryable;
  }
}

function sessionFailure(
  stage: "challenge" | "issuance",
  response: { status: number; body: unknown },
): AgentSessionError {
  const envelope = gatewayErrorSchema.safeParse(response.body);
  if (envelope.success) {
    return new AgentSessionError(stage, {
      code: envelope.data.code,
      status: response.status,
      retryable: envelope.data.retryable ?? response.status >= 500,
      message: `${envelope.data.code}${
        envelope.data.message ? ` (${envelope.data.message})` : ""
      }`,
    });
  }
  // Refusals always carry the gateway envelope, so a bare response is never an authorization verdict.
  return new AgentSessionError(stage, {
    code: response.status >= 500 ? "GATEWAY_UNAVAILABLE" : "GATEWAY_UNEXPECTED_RESPONSE",
    status: response.status,
    retryable: response.status >= 500 || response.status === 0,
    message: `the gateway did not return a P2E Inferno response (HTTP ${response.status})`,
  });
}

export class AgentSession {
  private token: string | null = null;
  private expiresAtMs = 0;
  private currentExecutionMode: "owner_invoked" | "scheduled" | null = null;
  private paymentRemainingRaw: bigint | null;
  private paymentLifecycle: X402PaymentLifecycle | undefined;
  // Signed payments whose settlement is unknown, held against the budget until evidence resolves them.
  private readonly unresolved = new Map<string, UncertainPayment>();

  constructor(
    private readonly wallet: AgentWallet,
    private readonly config: RunnerConfig,
  ) {
    this.paymentRemainingRaw = config.maxX402PerRunRaw
      ? BigInt(config.maxX402PerRunRaw)
      : null;
  }

  setPaymentLifecycle(lifecycle: X402PaymentLifecycle): void {
    this.paymentLifecycle = lifecycle;
  }

  /** Replaces the ledger with one run's checkpointed entries; the caller's budget already excludes them. */
  restoreUnresolvedPayments(payments: readonly UncertainPayment[]): void {
    this.unresolved.clear();
    for (const payment of payments) {
      this.unresolved.set(payment.idempotencyKey, { ...payment });
    }
  }

  unresolvedPayments(): UncertainPayment[] {
    return [...this.unresolved.values()].slice(-MAX_UNRESOLVED_PAYMENTS);
  }

  private holdUncertain(payment: UncertainPayment): void {
    const held = this.unresolved.get(payment.idempotencyKey);
    // At most one attempt of a request can settle, so one hold covers them all.
    if (!held && this.paymentRemainingRaw !== null) {
      const amount = BigInt(payment.amountRaw);
      this.paymentRemainingRaw =
        this.paymentRemainingRaw > amount
          ? this.paymentRemainingRaw - amount
          : 0n;
    }
    this.unresolved.set(payment.idempotencyKey, payment);
  }

  /** Settles an earlier uncertain payment once this answer proves what became of it. */
  private resolveUncertain<T>(
    key: string | undefined,
    result: PaidFetchResult<T>,
  ): PaidFetchResult<T> {
    const held = key ? this.unresolved.get(key) : undefined;
    if (!key || !held) return result;
    const settledEarlier = result.replay === "completed";
    const provedUnsettled =
      result.replay === "failed" ||
      result.settlement === "settled" ||
      result.settlement === "unsettled";
    if (!settledEarlier && !provedUnsettled) return result;
    this.unresolved.delete(key);
    if (this.paymentRemainingRaw !== null) {
      this.paymentRemainingRaw += BigInt(held.amountRaw);
    }
    // With a reservation ledger, the lifecycle has already accounted the replay.
    if (!settledEarlier || this.paymentLifecycle || result.paid) return result;
    return {
      ...result,
      paid: true,
      discounted: held.discounted,
      paidAmountRaw: held.amountRaw,
      ...(held.savedAmountRaw ? { savedAmountRaw: held.savedAmountRaw } : {}),
      recoveredPayment: true,
    };
  }

  private async fetchJson(
    path: string,
    body: unknown,
  ): Promise<{ status: number; body: unknown }> {
    const response = await agentFetch(`${this.config.gatewayBaseUrl}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return {
      status: response.status,
      body: await response.json().catch(() => null),
    };
  }

  invalidate(): void {
    this.token = null;
    this.expiresAtMs = 0;
  }

  async bearer(): Promise<string> {
    if (this.token && Date.now() < this.expiresAtMs - 30_000) {
      return this.token;
    }

    const challengeResponse = await this.fetchJson(
      "/api/agent/v1/session/challenge",
      { agentWallet: this.wallet.address },
    );
    const challenge = sessionChallengeSchema.safeParse(challengeResponse.body);
    if (!challenge.success) {
      throw sessionFailure("challenge", challengeResponse);
    }
    const { message, nonce } = challenge.data.data;

    const signature = await this.wallet.signMessage(message);

    const sessionResponse = await this.fetchJson("/api/agent/v1/session", {
      agentWallet: this.wallet.address,
      nonce,
      signature,
    });
    const session = issuedSessionSchema.safeParse(sessionResponse.body);
    if (!session.success) {
      throw sessionFailure("issuance", sessionResponse);
    }

    this.token = session.data.data.token;
    this.currentExecutionMode = session.data.data.executionMode;
    this.expiresAtMs = Date.now() + session.data.data.expiresIn * 1000;
    return this.token;
  }

  async executionMode(): Promise<"owner_invoked" | "scheduled"> {
    await this.bearer();
    if (!this.currentExecutionMode) {
      throw new Error("Session did not identify the agent execution mode");
    }
    return this.currentExecutionMode;
  }

  // For transports that need the server's own HTTP response; one idempotency key covers every attempt.
  async request(url: string, request: RawPaidRequest): Promise<Response> {
    const key = request.headers["idempotency-key"];
    for (let attempt = 0; ; attempt += 1) {
      const bearerToken = await this.bearer();
      const { response, result } = await paidRequest(
        this.wallet,
        url,
        {
          ...request,
          headers: { ...request.headers, authorization: `Bearer ${bearerToken}` },
        },
        {
          body: request.body,
          paymentLifecycle: this.paymentLifecycle,
          onUncertainPayment: (payment) => this.holdUncertain(payment),
          ...(this.paymentRemainingRaw !== null
            ? { maxPaymentRaw: this.paymentRemainingRaw.toString() }
            : {}),
        },
      );
      const settled = this.resolveUncertain(key, result);
      this.debit(settled.paidAmountRaw);
      if (!response) {
        throw new AgentPaymentError(
          settled.code ?? "X402_PAYMENT_REFUSED",
          settled.message ?? "The payment was refused.",
        );
      }
      if (response.status === 401 && attempt === 0) {
        this.invalidate();
        continue;
      }
      return response;
    }
  }

  private debit(paidAmountRaw: string | undefined): void {
    if (!paidAmountRaw || this.paymentRemainingRaw === null) return;
    this.paymentRemainingRaw =
      this.paymentRemainingRaw > BigInt(paidAmountRaw)
        ? this.paymentRemainingRaw - BigInt(paidAmountRaw)
        : 0n;
  }

  /**
   * Never throws.
   *
   * A transport failure, an unreachable gateway or a rejected session must come
   * back as a result the run loop can narrate. Throwing here is what made the
   * agent die mid-job with the owner none the wiser.
   */
  async call<T>(
    path: string,
    options: {
      method?: "GET" | "POST";
      body?: unknown;
      idempotencyKey?: string;
      discountEligibility?: WorldDiscountEligibility;
    } = {},
  ): Promise<PaidFetchResult<T>> {
    try {
      const bearerToken = await this.bearer();
      const result = this.resolveUncertain(
        options.idempotencyKey,
        await paidFetch<T>(
          this.wallet,
          `${this.config.gatewayBaseUrl}${path}`,
          {
            ...options,
            bearerToken,
            paymentLifecycle: this.paymentLifecycle,
            onUncertainPayment: (payment) => this.holdUncertain(payment),
            ...(this.paymentRemainingRaw !== null
              ? { maxPaymentRaw: this.paymentRemainingRaw.toString() }
              : {}),
          },
        ),
      );
      if (result.paidAmountRaw && this.paymentRemainingRaw !== null) {
        this.paymentRemainingRaw =
          this.paymentRemainingRaw > BigInt(result.paidAmountRaw)
            ? this.paymentRemainingRaw - BigInt(result.paidAmountRaw)
            : 0n;
      }
      return result;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message === "X402_PAYMENT_REPLAY_BLOCKED") {
        return {
          status: 409,
          ok: false,
          code: "X402_PAYMENT_RECONCILIATION_REQUIRED",
          category: "payment",
          message:
            "A prior payment attempt is unresolved, so another payment was not signed.",
          retryable: false,
          paid: false,
          discounted: false,
        };
      }
      if (message === "budget_exceeded" || message === "action_denied") {
        return {
          status: 403,
          ok: false,
          code: "X402_PAYMENT_BUDGET_EXCEEDED",
          category: "payment",
          message: "The payment is outside the signed authorization policy.",
          retryable: false,
          paid: false,
          discounted: false,
        };
      }
      if (message === GATEWAY_REDIRECTED) {
        return {
          status: 0,
          ok: false,
          code: "GATEWAY_MISCONFIGURED",
          category: "transport",
          message: `The P2E gateway at ${this.config.gatewayBaseUrl} redirected the request to another address. Set P2E_GATEWAY_URL to the final address.`,
          retryable: false,
          paid: false,
          discounted: false,
        };
      }
      if (message === WALLET_PROVIDER_TIMEOUT) {
        return {
          status: 0,
          ok: false,
          code: WALLET_PROVIDER_TIMEOUT,
          category: "transport",
          message: "The agent's wallet provider did not respond in time.",
          retryable: true,
          paid: false,
          discounted: false,
        };
      }
      // AbortSignal.timeout rejects with a DOMException, which is not an Error in every runtime.
      const timedOut =
        (error as { name?: unknown } | null)?.name === "TimeoutError";
      const unreachable =
        message.includes("fetch failed") ||
        message.includes("ECONNREFUSED") ||
        message.includes("ENOTFOUND");

      return {
        status: 0,
        ok: false,
        code: timedOut
          ? "GATEWAY_TIMEOUT"
          : unreachable
            ? "GATEWAY_UNREACHABLE"
            : message.startsWith("Session")
              ? "SESSION_FAILED"
              : "TRANSPORT_ERROR",
        category: message.startsWith("Session")
          ? "authentication"
          : "transport",
        message: timedOut
          ? `The P2E gateway at ${this.config.gatewayBaseUrl} did not respond in time.`
          : unreachable
            ? `Could not reach the P2E gateway at ${this.config.gatewayBaseUrl}.`
            : message,
        retryable: true,
        paid: false,
        discounted: false,
      };
    }
  }
}

const sessionChallengeSchema = z
  .object({
    ok: z.literal(true),
    data: z
      .object({ message: z.string().min(1), nonce: z.string().min(1) })
      .passthrough(),
  })
  .passthrough();

const gatewayErrorSchema = z
  .object({
    ok: z.literal(false),
    code: z.string().min(1),
    message: z.string().optional(),
    retryable: z.boolean().optional(),
  })
  .passthrough();

const issuedSessionSchema = z
  .object({
    ok: z.literal(true),
    data: z
      .object({
        token: z.string().min(1),
        expiresIn: z.number().int().positive().default(900),
        executionMode: z
          .enum(["owner_invoked", "scheduled"])
          .default("scheduled"),
      })
      .passthrough(),
  })
  .passthrough();
