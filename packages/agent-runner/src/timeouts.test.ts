/** @jest-environment node */

import {
  AGENT_REQUEST_TIMEOUT_MS,
  AGENT_SETTLEMENT_TIMEOUT_MS,
  GATEWAY_REDIRECTED,
  WALLET_PROVIDER_TIMEOUT,
  agentFetch,
  walletProviderCall,
} from "./timeouts";

describe("agent runner timeouts", () => {
  const originalFetch = global.fetch;
  let timeoutSpy: jest.SpyInstance;

  beforeEach(() => {
    global.fetch = jest.fn().mockResolvedValue(new Response("{}"));
    timeoutSpy = jest.spyOn(AbortSignal, "timeout");
  });

  afterEach(() => {
    global.fetch = originalFetch;
    timeoutSpy.mockRestore();
    jest.useRealTimers();
  });

  it("bounds every gateway request by the default request limit", async () => {
    await agentFetch("https://gateway.test/api", { method: "GET" });

    expect(timeoutSpy).toHaveBeenCalledWith(AGENT_REQUEST_TIMEOUT_MS);
    expect(global.fetch).toHaveBeenCalledWith("https://gateway.test/api", {
      method: "GET",
      redirect: "manual",
      signal: timeoutSpy.mock.results[0]!.value,
    });
  });

  it.each([301, 307, 308])(
    "refuses a %s redirect instead of replaying the request without its bearer",
    async (status) => {
      global.fetch = jest.fn().mockResolvedValue(
        new Response(null, {
          status,
          headers: { location: "https://www.gateway.test/api" },
        }),
      );

      await expect(
        agentFetch("https://gateway.test/api", {
          method: "POST",
          headers: { authorization: "Bearer token" },
        }),
      ).rejects.toThrow(GATEWAY_REDIRECTED);
      expect(global.fetch).toHaveBeenCalledTimes(1);
    },
  );

  it("lets a paying request wait for settlement", async () => {
    await agentFetch(
      "https://gateway.test/api",
      { method: "GET" },
      AGENT_SETTLEMENT_TIMEOUT_MS,
    );

    expect(timeoutSpy).toHaveBeenCalledWith(AGENT_SETTLEMENT_TIMEOUT_MS);
  });

  it("fails a wallet provider call that never answers with a named code", async () => {
    jest.useFakeTimers();
    const pending = walletProviderCall(new Promise<never>(() => {}));
    const assertion = expect(pending).rejects.toThrow(WALLET_PROVIDER_TIMEOUT);

    jest.advanceTimersByTime(AGENT_REQUEST_TIMEOUT_MS);

    await assertion;
  });
});
