/** @jest-environment node */
import {
  DEFAULT_CLIENT_GATEWAY_URL,
  DEFAULT_CLIENT_LLM_MODEL,
  loadClientConfig,
} from "../config";

const ORIGINAL = { ...process.env };
const KEY = `0x${"11".repeat(32)}`;

const MANAGED_ONLY = [
  "CDP_API_KEY_ID",
  "CDP_API_KEY_SECRET",
  "CDP_WALLET_SECRET",
  "AGENT_NAME",
  "AGENT_WALLET_PROVIDER",
  "SUPABASE_SERVICE_ROLE_KEY",
  "NEXT_PUBLIC_SUPABASE_URL",
  "PRIVY_APP_SECRET",
  "P2E_OWNER_TOKEN",
  "HEADLESS_AGENT_OAUTH_CLIENT_ID",
  "HEADLESS_AGENT_OAUTH_CLIENT_SECRET",
  "P2E_GATEWAY_URL",
  "NEXT_PUBLIC_APP_URL",
  "AGENT_LLM_MODEL",
  "OPENROUTER_DEFAULT_MODEL",
];

beforeEach(() => {
  process.env = { ...ORIGINAL };
  for (const name of MANAGED_ONLY) delete process.env[name];
  process.env.AGENT_PRIVATE_KEY = KEY;
  process.env.OPENROUTER_API_KEY = "sk-or-test";
});

afterAll(() => {
  process.env = { ...ORIGINAL };
});

describe("loadClientConfig", () => {
  it("starts with only the wallet key and OpenRouter key", () => {
    const config = loadClientConfig();
    expect(config.walletProvider).toBe("local");
    expect(config.agentPrivateKey).toBe(KEY);
    expect(config.providerAccountName).toBeNull();
    expect(config.gatewayBaseUrl).toBe(DEFAULT_CLIENT_GATEWAY_URL);
    expect(config.llmModel).toBe(DEFAULT_CLIENT_LLM_MODEL);
  });

  it("ignores AGENT_WALLET_PROVIDER=cdp and never asks for CDP credentials", () => {
    process.env.AGENT_WALLET_PROVIDER = "cdp";
    expect(loadClientConfig().walletProvider).toBe("local");
  });

  it("names exactly the missing secrets", () => {
    delete process.env.AGENT_PRIVATE_KEY;
    delete process.env.OPENROUTER_API_KEY;
    expect(() => loadClientConfig()).toThrow(
      /Missing AGENT_PRIVATE_KEY and OPENROUTER_API_KEY/,
    );
  });

  it("needs only the wallet key when the model is not used", () => {
    delete process.env.OPENROUTER_API_KEY;
    expect(loadClientConfig({ needsLlm: false }).agentPrivateKey).toBe(KEY);
    expect(() => loadClientConfig()).toThrow(/^Missing OPENROUTER_API_KEY\./);
  });

  it("rejects a malformed private key without echoing it", () => {
    process.env.AGENT_PRIVATE_KEY = "not-a-key-but-secret";
    expect(() => loadClientConfig()).toThrow(/32-byte hex/);
    try {
      loadClientConfig();
    } catch (error) {
      expect(String(error)).not.toContain("not-a-key-but-secret");
    }
  });

  it("honours optional overrides", () => {
    process.env.P2E_GATEWAY_URL = "https://staging.example.test/";
    process.env.AGENT_LLM_MODEL = "openai/some-model";
    process.env.ENS_RPC_URL = "https://eth.example.test";
    const config = loadClientConfig();
    expect(config.gatewayBaseUrl).toBe("https://staging.example.test");
    expect(config.llmModel).toBe("openai/some-model");
    expect(config.ensRpcUrl).toBe("https://eth.example.test");
  });
});
