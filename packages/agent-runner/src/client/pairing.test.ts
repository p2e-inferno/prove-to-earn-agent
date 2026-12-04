import { readFileSync } from "node:fs";
import { join } from "node:path";
import { verifyTypedData } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { AGENT_GRANT_V2_TYPES } from "@p2e/agent-contracts";
import {
  completePairing,
  describePairing,
  PairingError,
  pairingNextSteps,
  parsePairingPayload,
  validatePairing,
  type AgentGrantPairingV2,
  type ValidatePairingOptions,
} from "./pairing";

const fixtures = JSON.parse(
  readFileSync(
    join(__dirname, "__fixtures__", "agentic-markets-fixtures.json"),
    "utf8",
  ),
);
const grantResponse = fixtures.registration.grantResponse;
const fixtureData = grantResponse.data as AgentGrantPairingV2;
const fixtureWallet = fixtureData.typedData.message.agentWallet;

// Well-known public test key (Hardhat/Anvil account #0). Never holds funds.
const TEST_KEY =
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const account = privateKeyToAccount(TEST_KEY);
const wallet = {
  address: account.address,
  signTypedData: (args: {
    domain: Record<string, unknown>;
    types: Record<string, unknown>;
    primaryType: string;
    message: Record<string, unknown>;
  }) => account.signTypedData(args as never),
};

const NOW = new Date("2026-12-03T00:05:00.000Z");
const GATEWAY = "https://example.com";

function options(
  overrides: Partial<ValidatePairingOptions> = {},
): ValidatePairingOptions {
  return {
    localAddress: account.address,
    trustedOrigin: "https://example.com",
    supportedChainIds: [8453],
    now: NOW,
    ...overrides,
  };
}

function testPayload(): AgentGrantPairingV2 {
  const copy = structuredClone(fixtureData);
  copy.grant.agentWallet = account.address;
  copy.typedData.message.agentWallet = account.address;
  return copy;
}

function expectCode(fn: () => unknown, code: string) {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(PairingError);
    expect((error as PairingError).code).toBe(code);
    return;
  }
  throw new Error(`expected PairingError ${code}`);
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("parsePairingPayload", () => {
  it("accepts the full {ok,data} envelope and the bare data", () => {
    expect(parsePairingPayload(JSON.stringify(grantResponse))).toEqual(
      fixtureData,
    );
    expect(parsePairingPayload(JSON.stringify(fixtureData))).toEqual(
      fixtureData,
    );
  });

  it("rejects non-JSON, error envelopes and malformed payloads", () => {
    expectCode(() => parsePairingPayload("not json"), "PAYLOAD_INVALID");
    expectCode(
      () =>
        parsePairingPayload(JSON.stringify({ ok: false, code: "X", data: {} })),
      "PAYLOAD_INVALID",
    );
    const bad = structuredClone(fixtureData) as unknown as {
      typedData: { message: Record<string, unknown> };
    };
    bad.typedData.message.extra = "x";
    expectCode(() => parsePairingPayload(JSON.stringify(bad)), "PAYLOAD_INVALID");
  });

  it("keeps unexpected domain fields so validation can reject them", () => {
    const withContract = structuredClone(fixtureData);
    withContract.typedData.domain.verifyingContract =
      "0x0000000000000000000000000000000000000001";
    expect(
      parsePairingPayload(JSON.stringify(withContract)).typedData.domain,
    ).toHaveProperty("verifyingContract");
  });
});

describe("validatePairing", () => {
  it("accepts the published fixture before expiry", () => {
    const payload = parsePairingPayload(JSON.stringify(grantResponse));
    expect(() =>
      validatePairing(payload, options({ localAddress: fixtureWallet })),
    ).not.toThrow();
  });

  it("matches the fixture's AgentGrant field order exactly", () => {
    expect(fixtureData.typedData.types).toEqual(AGENT_GRANT_V2_TYPES);
  });

  it("tolerates a canonical EIP712Domain type but not a custom one", () => {
    const payload = testPayload();
    payload.typedData.types.EIP712Domain = [
      { name: "name", type: "string" },
      { name: "version", type: "string" },
      { name: "chainId", type: "uint256" },
    ];
    expect(() => validatePairing(payload, options())).not.toThrow();
    payload.typedData.types.EIP712Domain = [
      { name: "name", type: "string" },
      { name: "chainId", type: "uint256" },
    ];
    expectCode(() => validatePairing(payload, options()), "TYPES_MISMATCH");
  });

  const cases: Array<[string, string, (p: AgentGrantPairingV2) => void, Partial<ValidatePairingOptions>?]> = [
    [
      "tampered field type",
      "TYPES_MISMATCH",
      (p) => {
        p.typedData.types.AgentGrant[1] = { name: "agentWallet", type: "string" };
      },
    ],
    [
      "extra type field",
      "TYPES_MISMATCH",
      (p) => {
        p.typedData.types.AgentGrant.push({ name: "spender", type: "address" });
      },
    ],
    [
      "extra struct",
      "TYPES_MISMATCH",
      (p) => {
        p.typedData.types.Permit = [{ name: "value", type: "uint256" }];
      },
    ],
    [
      "reordered fields",
      "TYPES_MISMATCH",
      (p) => {
        p.typedData.types.AgentGrant.reverse();
      },
    ],
    [
      "wrong primaryType",
      "PRIMARY_TYPE_MISMATCH",
      (p) => {
        p.typedData.primaryType = "Permit";
      },
    ],
    [
      "wrong domain version",
      "DOMAIN_MISMATCH",
      (p) => {
        p.typedData.domain.version = "1";
      },
    ],
    [
      "wrong domain name",
      "DOMAIN_MISMATCH",
      (p) => {
        p.typedData.domain.name = "Permit2";
      },
    ],
    [
      "verifyingContract added",
      "DOMAIN_MISMATCH",
      (p) => {
        p.typedData.domain.verifyingContract =
          "0x0000000000000000000000000000000000000001";
      },
    ],
    [
      "message/domain chain mismatch",
      "CHAIN_MISMATCH",
      (p) => {
        p.typedData.message.chainId = 1;
        p.grant.chainId = 1;
      },
    ],
    [
      "unsupported chain",
      "CHAIN_UNSUPPORTED",
      (p) => {
        p.typedData.domain.chainId = 1;
        p.typedData.message.chainId = 1;
        p.grant.chainId = 1;
      },
    ],
    [
      "wrong wallet",
      "WALLET_MISMATCH",
      () => {},
      { localAddress: "0x0000000000000000000000000000000000000002" },
    ],
    [
      "foreign origin",
      "AUDIENCE_MISMATCH",
      () => {},
      { trustedOrigin: "https://p2einferno.com" },
    ],
    [
      "look-alike audience",
      "AUDIENCE_MISMATCH",
      (p) => {
        p.typedData.message.audience = "https://example.com.evil.test";
        p.grant.audience = "https://example.com.evil.test";
      },
    ],
    [
      "nonce mismatch",
      "NONCE_MISMATCH",
      (p) => {
        p.nonce = `0x${"2".repeat(64)}`;
      },
    ],
    [
      "grant differs from message",
      "GRANT_MESSAGE_MISMATCH",
      (p) => {
        p.grant.templateScope = "all";
      },
    ],
    ["expired", "GRANT_EXPIRED", () => {}, { now: new Date("2026-12-03T00:15:00.000Z") }],
    [
      "payload expiry passed",
      "GRANT_EXPIRED",
      (p) => {
        p.expiresAt = "2026-12-03T00:01:00.000Z";
      },
    ],
  ];

  // Rest args: jest treats a callback with more params than the row as `done`.
  it.each(cases)("rejects %s", (...[, code, mutate, overrides]) => {
    const payload = testPayload();
    mutate(payload);
    expectCode(() => validatePairing(payload, options(overrides)), code);
  });

  it("accepts the trusted origin with a trailing path", () => {
    expect(() =>
      validatePairing(testPayload(), options({ trustedOrigin: "https://example.com/" })),
    ).not.toThrow();
  });
});

describe("signing", () => {
  it("the fixture's published signature verifies over the typed data as supplied", async () => {
    const { domain, types, primaryType, message } = fixtureData.typedData;
    await expect(
      verifyTypedData({
        address: fixtureWallet as `0x${string}`,
        domain,
        types,
        primaryType,
        message,
        signature: fixtures.registration.completionRequest.agentSignature,
      } as never),
    ).resolves.toBe(true);
  });

  it("completePairing signs a signature verifyTypedData accepts and posts the exact body", async () => {
    const payload = testPayload();
    validatePairing(payload, options());
    const fetchImpl = jest.fn(async (_url: string, _init: RequestInit) =>
      jsonResponse(200, {
        ...fixtures.registration.completionResponse,
        data: {
          ...fixtures.registration.completionResponse.data,
          agentWallet: account.address.toLowerCase(),
        },
      }),
    );

    const result = await completePairing({
      wallet,
      gatewayBaseUrl: `${GATEWAY}/`,
      payload,
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe("https://example.com/api/agent/v1/register");
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("manual");
    expect(init.headers).not.toHaveProperty("authorization");
    const body = JSON.parse(init.body as string);
    expect(Object.keys(body)).toEqual(["nonce", "agentSignature", "label"]);
    expect(body.nonce).toBe(payload.nonce);
    expect(body.label).toBe("Ember");

    const { domain, types, primaryType, message } = payload.typedData;
    await expect(
      verifyTypedData({
        address: account.address,
        domain,
        types,
        primaryType,
        message,
        signature: body.agentSignature,
      } as never),
    ).resolves.toBe(true);
    // A different templateScope must not verify against the same signature.
    await expect(
      verifyTypedData({
        address: account.address,
        domain,
        types,
        primaryType,
        message: { ...message, templateScope: "all" },
        signature: body.agentSignature,
      } as never),
    ).resolves.toBe(false);

    expect(result.agentId).toBe("22222222-2222-4222-8222-222222222222");
    expect(result.ensStatus).toBe("pending");
  });

  it("maps a backend error envelope to a PairingError with its code", async () => {
    const errorBody = fixtures.errors.find(
      (e: { body: { code: string } }) => e.body.code === "ENS_NAME_UNAVAILABLE",
    );
    const fetchImpl = jest.fn(async () =>
      jsonResponse(errorBody.status, errorBody.body),
    );
    await expect(
      completePairing({
        wallet,
        gatewayBaseUrl: GATEWAY,
        payload: testPayload(),
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({
      name: "PairingError",
      code: "ENS_NAME_UNAVAILABLE",
      message: "Registration was rejected",
      status: 409,
    });
  });

  it("refuses a 3xx redirect", async () => {
    const fetchImpl = jest.fn(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://evil.test/api/agent/v1/register" },
        }),
    );
    await expect(
      completePairing({
        wallet,
        gatewayBaseUrl: GATEWAY,
        payload: testPayload(),
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: "REDIRECT_REFUSED", status: 302 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("refuses to sign for a different wallet", async () => {
    const fetchImpl = jest.fn();
    await expect(
      completePairing({
        wallet,
        gatewayBaseUrl: GATEWAY,
        payload: fixtureData,
        fetchImpl: fetchImpl as unknown as typeof fetch,
      }),
    ).rejects.toMatchObject({ code: "WALLET_MISMATCH" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("describePairing / pairingNextSteps", () => {
  it("describes what is being authorized", () => {
    const text = describePairing(fixtureData).join("\n");
    expect(text).toContain("Ember");
    expect(text).toContain("ember.p2einferno.eth");
    expect(text).toContain("0xc6E1AfF78ce81FD9c33361A09906C017C3bD5d46");
    expect(text).toContain("quests.read, quests.start");
    expect(text).toContain("selected");
    expect(text).toContain("11111111-1111-4111-8111-111111111111");
    expect(text).toContain("2026-12-03T00:15:00.000Z");
  });

  it("points the owner at website authorization and pending ENS", () => {
    const text = pairingNextSteps(
      fixtures.registration.completionResponse.data,
      "https://p2einferno.com",
    ).join("\n");
    expect(text).toContain("https://p2einferno.com");
    expect(text).toMatch(/authorization/i);
    expect(text).toMatch(/pending/);
  });
});
