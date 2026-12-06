import { z } from "zod";
import { authorizationPolicyV1Schema } from "@p2e/agent-contracts";
import type { ClientConfig } from "../config";
import { AgentSession, AgentSessionError } from "../session";
import { createLocalWallet, type AgentWallet } from "../wallet";
import {
  createEnsClient,
  discoverMcpEndpoint,
  resolveAgentIdentity,
  type AgentIdentity,
  type EnsReader,
} from "./ens";
import { P2eMcpClient, describeMcpFailure, type RemoteTool } from "./mcp";

// The only chain the bundled runner's protocol and verification paths support.
export const RUNNER_SUPPORTED_CHAIN_IDS = [8453] as const;

const signedPolicy = authorizationPolicyV1Schema.innerType().shape;

const ownerLimitsSchema = z
  .object({
    actions: signedPolicy.actions,
    maxX402PerRunRaw: signedPolicy.maxX402PerRunRaw,
    minNativeReserveRaw: signedPolicy.minNativeReserveRaw,
    maxFundingSwapsPerRun: signedPolicy.maxFundingSwapsPerRun,
    maxSlippageBps: signedPolicy.maxSlippageBps,
  })
  .passthrough();

export type OwnerPolicyLimits = z.infer<typeof ownerLimitsSchema>;

// Local overrides may tighten the owner's signed limits, never relax them.
export function applyOwnerPolicy(
  config: ClientConfig,
  policy: OwnerPolicyLimits | null | undefined,
): ClientConfig {
  if (!policy) return config;
  const localReserve = config.minNativeReserveRaw;
  return {
    ...config,
    maxX402PerRunRaw: policy.maxX402PerRunRaw,
    maxFundingSwaps: Math.min(
      config.maxFundingSwaps ?? policy.maxFundingSwapsPerRun,
      policy.maxFundingSwapsPerRun,
    ),
    slippageBps: Math.min(
      config.slippageBps ?? policy.maxSlippageBps,
      policy.maxSlippageBps,
    ),
    minNativeReserveRaw:
      localReserve && BigInt(localReserve) > BigInt(policy.minNativeReserveRaw)
        ? localReserve
        : policy.minNativeReserveRaw,
    allowedActions: policy.actions,
  };
}

const agentConfigSchema = z
  .object({
    agent: z
      .object({
        id: z.string(),
        wallet: z.string(),
        rewardWallet: z.string().nullish(),
        status: z.string(),
        walletProvider: z.string().nullish(),
        executionChainId: z.number().int().nullish(),
        ensName: z.string().nullish(),
        ensStatus: z.string().nullish(),
      })
      .passthrough(),
    permissions: z.array(z.unknown()).optional(),
    swapFee: z
      .object({
        recipient: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
        bips: z.number().int().min(0).max(10_000),
      })
      .nullish()
      .catch(null),
    authorization: z
      .object({
        id: z.string().nullish(),
        policy: ownerLimitsSchema.nullish(),
        policyHash: z.string().nullish(),
        expiresAt: z.string().nullish(),
      })
      .passthrough()
      .nullish(),
  })
  .passthrough();

export type AgentPlatformConfig = z.infer<typeof agentConfigSchema>;

export interface ReadyClient {
  kind: "ready";
  config: ClientConfig;
  wallet: AgentWallet;
  mcp: P2eMcpClient;
  remoteTools: RemoteTool[];
  agent: AgentPlatformConfig["agent"];
  authorization: AgentPlatformConfig["authorization"];
  executionChainId: number;
  executionSupported: boolean;
  swapFee: { recipient: `0x${string}`; bips: number } | null;
  identity: AgentIdentity;
  endpoint: { url: string; source: "ens" | "configured"; note: string | null };
  ownerConsoleUrl: string;
}

export type StartupState =
  | ReadyClient
  | { kind: "unregistered"; address: string; detail: string }
  | { kind: "not_ready"; address: string; detail: string }
  | { kind: "unauthorized"; address: string; code: string; detail: string }
  | { kind: "unavailable"; address: string; detail: string }
  | { kind: "wallet_mismatch"; address: string; registeredWallet: string };

export function ownerConsoleUrl(gatewayBaseUrl: string): string {
  return `${gatewayBaseUrl}/lobby/agents`;
}

function sessionState(address: string, error: AgentSessionError): StartupState {
  if (error.code === "AGENT_UNKNOWN") {
    return { kind: "unregistered", address, detail: error.message };
  }
  if (error.code === "AGENT_NOT_READY" || error.code === "AGENT_REVOKED" || error.code === "AGENT_SUSPENDED") {
    return { kind: "not_ready", address, detail: error.message };
  }
  if (error.code === "GATEWAY_UNEXPECTED_RESPONSE") {
    return { kind: "unavailable", address, detail: `GATEWAY_UNEXPECTED_RESPONSE: HTTP ${error.status}` };
  }
  if (error.retryable || error.status >= 500 || error.status === 0) {
    return { kind: "unavailable", address, detail: error.message };
  }
  return { kind: "unauthorized", address, code: error.code, detail: error.message };
}

function failureState(address: string, error: unknown): StartupState {
  if (error instanceof AgentSessionError) return sessionState(address, error);
  const failure = describeMcpFailure(error);
  if (failure.code === "AUTHORIZATION_REQUIRED" || failure.code === "POLICY_DENIED") {
    return { kind: "unauthorized", address, code: failure.code, detail: failure.message };
  }
  return { kind: "unavailable", address, detail: `${failure.code}: ${failure.message}` };
}

async function withDeadline<T>(work: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// ENS problems never block startup, and the local wallet is never rebound to match the platform.
export async function startClient(
  config: ClientConfig,
  deps: { ens?: EnsReader; log?: (line: string) => void } = {},
): Promise<StartupState> {
  const log = deps.log ?? (() => undefined);
  const wallet = createLocalWallet(config);
  const address = wallet.address;
  const origin = new URL(config.gatewayBaseUrl).origin;
  const ens = deps.ens ?? createEnsClient();

  log("Signing in with the agent wallet");
  const bootstrap = new AgentSession(wallet, config);
  try {
    await bootstrap.bearer();
  } catch (error) {
    return failureState(address, error);
  }

  const discovery = await withDeadline(
    discoverMcpEndpoint({ client: ens, trustedOrigin: origin }).catch(() => null),
    8_000,
    null,
  );
  const endpoint = discovery?.url
    ? { url: discovery.url, source: "ens" as const, note: null }
    : {
        url: `${origin}/api/mcp`,
        source: "configured" as const,
        note: discovery?.reason ?? "ENS service discovery unavailable; using the configured endpoint.",
      };

  log("Reading the agent's platform configuration");
  let platform: AgentPlatformConfig;
  {
    const probe = new P2eMcpClient({ session: bootstrap, endpoint: endpoint.url, trustedOrigin: origin });
    try {
      await probe.connect();
      const response = await probe.callTool("agent_get_config");
      if (!response.ok) {
        const code = response.code ?? "CONFIG_FAILED";
        const detail =
          (response.result as { message?: unknown } | null)?.message ?? code;
        return ["AUTHORIZATION_REQUIRED", "POLICY_DENIED", "INSUFFICIENT_SCOPE"].includes(code)
          ? { kind: "unauthorized", address, code, detail: String(detail) }
          : { kind: "unavailable", address, detail: `${code}: ${String(detail)}` };
      }
      const parsed = agentConfigSchema.safeParse(response.result);
      if (!parsed.success) {
        return {
          kind: "unavailable",
          address,
          detail: "agent_get_config returned an unexpected shape.",
        };
      }
      platform = parsed.data;
    } catch (error) {
      return failureState(address, error);
    } finally {
      await probe.close();
    }
  }

  if (platform.agent.wallet.toLowerCase() !== address.toLowerCase()) {
    return { kind: "wallet_mismatch", address, registeredWallet: platform.agent.wallet };
  }

  // The owner's signed limits apply to this chat session and to each run.
  const limited = applyOwnerPolicy(config, platform.authorization?.policy);
  const executionChainId = platform.agent.executionChainId ?? config.chainId;
  const executionSupported = (RUNNER_SUPPORTED_CHAIN_IDS as readonly number[]).includes(
    executionChainId,
  );

  const mcp = new P2eMcpClient({
    session: new AgentSession(wallet, limited),
    endpoint: endpoint.url,
    trustedOrigin: origin,
  });
  let remoteTools: RemoteTool[];
  try {
    await mcp.connect();
    remoteTools = await mcp.listTools(platform.agent.walletProvider ?? "local");
  } catch (error) {
    await mcp.close();
    return failureState(address, error);
  }

  log("Verifying ENS identity");
  const identity = await withDeadline(
    resolveAgentIdentity({
      client: ens,
      ensName: platform.agent.ensName ?? null,
      executionChainId,
      registeredWallet: platform.agent.wallet,
      localWallet: address,
    }),
    10_000,
    {
      ensName: platform.agent.ensName ?? null,
      status: "unavailable",
      resolvedAddress: null,
      coinType: null,
      executionChainId,
      records: { description: null, url: null, web: null, context: null },
      profileUrl: null,
      problems: ["ENS lookup timed out."],
    } satisfies AgentIdentity,
  );

  return {
    kind: "ready",
    config: limited,
    wallet,
    mcp,
    remoteTools,
    agent: platform.agent,
    authorization: platform.authorization,
    executionChainId,
    executionSupported,
    swapFee: platform.swapFee
      ? { recipient: platform.swapFee.recipient as `0x${string}`, bips: platform.swapFee.bips }
      : null,
    identity,
    endpoint,
    ownerConsoleUrl: ownerConsoleUrl(origin),
  };
}

export function describeStartupState(
  state: Exclude<StartupState, ReadyClient>,
  gatewayBaseUrl: string,
): string[] {
  const site = gatewayBaseUrl;
  switch (state.kind) {
    case "unregistered":
      return [
        `This wallet (${state.address}) is not registered with P2E Inferno yet.`,
        `1. Sign in at ${site} as the owner and open ${ownerConsoleUrl(site)}.`,
        "2. Create a Headless Agent for this wallet address (self-managed / local wallet) and generate the pairing challenge.",
        "3. Run `npm run agent:pair` (or answer yes below) and paste the copied challenge.",
      ];
    case "not_ready":
      return [
        `The agent for ${state.address} exists but is not ready (${state.detail}).`,
        `Check its status at ${ownerConsoleUrl(site)}.`,
      ];
    case "unauthorized":
      return [
        `The agent ${state.address} is registered, but P2E Inferno has not authorized it to act (${state.code}).`,
        `The owner must complete the agent authorization at ${ownerConsoleUrl(site)}, then restart this client.`,
      ];
    case "wallet_mismatch":
      return [
        `The platform's registered execution wallet (${state.registeredWallet}) differs from the local wallet (${state.address}).`,
        "The client will not rebind either wallet. Use the AGENT_PRIVATE_KEY that was registered, or register this wallet.",
      ];
    case "unavailable":
      if (state.detail.startsWith("GATEWAY_UNEXPECTED_RESPONSE")) {
        return [
          `P2E Inferno did not answer at ${site} (${state.detail.slice("GATEWAY_UNEXPECTED_RESPONSE: ".length)}, not a P2E Inferno response).`,
          "Check that the site is running and that P2E_GATEWAY_URL in .env points to it, then try again.",
        ];
      }
      if (state.detail.startsWith("MCP_REQUEST_REJECTED")) {
        return [
          `P2E Inferno answered at ${site} but rejected the agent's request: ${state.detail.slice("MCP_REQUEST_REJECTED: ".length)}.`,
          "This is not an outage or an authorization problem. Try again; if it repeats, check the platform's server logs for /api/mcp.",
        ];
      }
      return state.detail.startsWith("GATEWAY_MISCONFIGURED")
        ? [
            `P2E Inferno at ${site} redirected the request, so no credentials were sent.`,
            "Set P2E_GATEWAY_URL in .env to the site's canonical address (for example https://www.p2einferno.com).",
          ]
        : state.detail.startsWith("MCP_UNAVAILABLE")
          ? [
              `The P2E Inferno agent MCP endpoint is not enabled at ${site} yet.`,
              "The platform operator must enable the headless agent MCP surface; check P2E_GATEWAY_URL if you expected it there.",
            ]
          : [`P2E Inferno is unavailable right now: ${state.detail}`, "Try again shortly."];
  }
}
