import { agentProfileUrl } from "@p2e/agent-identity/ens";
import { formatUnits } from "viem";
import type { AIToolDefinition } from "@vendor/ai-types";
import { readBalances } from "../balances";
import type { LocalExecutionResult, LocalExecutor } from "./execute";
import type { ReadyClient } from "./startup";

// No tool here signs data, builds calldata or moves funds; execution stays in the runner.
export const LOCAL_TOOLS: AIToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "wallet_balance",
      description:
        "Read the agent wallet's live on-chain balances (ETH for gas, USDC for x402 fees and swaps, UP, DG) on its execution chain.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
  },
  {
    type: "function",
    function: {
      name: "quest_execute_local",
      description:
        "Complete one eligible quest run with the agent's own wallet: the local runner plans bounded actions, signs and sends the transactions, has P2E Inferno verify them and claims the xDG reward. Use a runId from quest_list. Long-running; returns the actual outcome, transactions and rewards. Calling it again on the same runId resumes a paused or interrupted run without repeating settled transactions.",
      parameters: {
        type: "object",
        properties: {
          runId: { type: "string", description: "The quest run (occurrence) id from quest_list." },
        },
        required: ["runId"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "quest_execute_all",
      description:
        "Complete every quest run quest_list currently returns as executable, one after another, and report each result individually.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
  },
  {
    type: "function",
    function: {
      name: "execution_status",
      description:
        "Show the quest execution in progress (if any) and the results of runs executed in this session, including transaction hashes and explorer links.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
  },
  {
    type: "function",
    function: {
      name: "agent_identity",
      description:
        "Show the agent's verified identity: wallet, reward wallet, ENS name and its verification against the registered and local wallets, ENSIP-26 records, execution chain and public profile link.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
  },
];

export const LOCAL_TOOL_NAMES = new Set(LOCAL_TOOLS.map((tool) => tool.function.name));

export interface LocalToolContext {
  ready: ReadyClient;
  executor: LocalExecutor;
  progress(line: string): void;
  cancelled(): boolean;
}

export function profileUrl(ready: ReadyClient): string | null {
  if (ready.identity.profileUrl) return ready.identity.profileUrl;
  return ready.agent.ensName ? agentProfileUrl(ready.config.gatewayBaseUrl, ready.agent.ensName) : null;
}

export function identitySummary(ready: ReadyClient) {
  return {
    agentId: ready.agent.id,
    wallet: ready.wallet.address,
    rewardWallet: ready.agent.rewardWallet ?? null,
    walletProvider: ready.agent.walletProvider ?? "local",
    status: ready.agent.status,
    executionChainId: ready.executionChainId,
    executionSupported: ready.executionSupported,
    ens: {
      name: ready.identity.ensName,
      platformStatus: ready.agent.ensStatus ?? null,
      verification: ready.identity.status,
      resolvedAddress: ready.identity.resolvedAddress,
      coinType: ready.identity.coinType?.toString() ?? null,
      records: ready.identity.records,
      problems: ready.identity.problems,
    },
    profileUrl: profileUrl(ready),
    mcpEndpoint: ready.endpoint,
    authorization: ready.authorization
      ? { id: ready.authorization.id ?? null, expiresAt: ready.authorization.expiresAt ?? null }
      : null,
  };
}

function runIdsFrom(result: unknown): string[] {
  const runs = (result as { runs?: unknown } | null)?.runs;
  if (!Array.isArray(runs)) return [];
  return runs
    .map((run) => {
      const value = (run as { id?: unknown; runId?: unknown } | null) ?? {};
      return typeof value.id === "string" ? value.id : typeof value.runId === "string" ? value.runId : null;
    })
    .filter((id): id is string => Boolean(id));
}

function compact(result: LocalExecutionResult) {
  return {
    runId: result.runId,
    questTitle: result.questTitle,
    outcome: result.outcome,
    questCompleted: result.questCompleted,
    summary: result.summary,
    ...(result.ownerDecision ? { ownerDecision: result.ownerDecision } : {}),
    transactions: result.transactions,
    tasks: result.tasks,
  };
}

const SWAP_FEE_UNAVAILABLE = {
  ok: false,
  code: "SWAP_FEE_UNAVAILABLE",
  message:
    "P2E Inferno did not publish its swap fee settings, so this agent cannot build quest swaps. Nothing was sent. The platform operator must update P2E Inferno; retrying will not help until then.",
} as const;

export async function runLocalTool(
  name: string,
  args: Record<string, unknown>,
  ctx: LocalToolContext,
): Promise<unknown> {
  const { ready, executor } = ctx;
  switch (name) {
    case "wallet_balance": {
      const balances = await readBalances(ready.wallet);
      return {
        wallet: ready.wallet.address,
        chainId: ready.config.chainId,
        ETH: formatUnits(balances.ETH, 18),
        USDC: formatUnits(balances.USDC, 6),
        UP: formatUnits(balances.UP, 18),
        DG: formatUnits(balances.DG, 18),
      };
    }
    case "quest_execute_local": {
      const runId = typeof args.runId === "string" ? args.runId.trim() : "";
      if (!runId) return { ok: false, code: "INVALID_ARGUMENT", message: "runId is required." };
      if (!ready.executionSupported) {
        return {
          ok: false,
          code: "UNSUPPORTED_EXECUTION_CHAIN",
          message: `P2E Inferno assigns execution chain ${ready.executionChainId}, which this runner does not support yet.`,
        };
      }
      if (!ready.swapFee) return SWAP_FEE_UNAVAILABLE;
      return executor.execute(runId, ctx.progress);
    }
    case "quest_execute_all": {
      if (!ready.executionSupported) {
        return { ok: false, code: "UNSUPPORTED_EXECUTION_CHAIN", chainId: ready.executionChainId };
      }
      if (!ready.swapFee) return SWAP_FEE_UNAVAILABLE;
      const listed = await ready.mcp.callTool("quest_list");
      if (!listed.ok) return { ok: false, step: "quest_list", ...(listed.result as object) };
      const runIds = runIdsFrom(listed.result);
      if (runIds.length === 0) return { ok: true, executed: [], message: "No executable quests right now." };
      const executed: ReturnType<typeof compact>[] = [];
      for (const [index, runId] of runIds.entries()) {
        if (ctx.cancelled()) break;
        ctx.progress(`Quest ${index + 1} of ${runIds.length}: ${runId}`);
        executed.push(compact(await executor.execute(runId, ctx.progress)));
      }
      return {
        ok: true,
        attempted: executed.length,
        listed: runIds.length,
        completed: executed.filter((result) => result.questCompleted).length,
        stoppedEarly: executed.length < runIds.length,
        executed,
      };
    }
    case "execution_status":
      return executor.status();
    case "agent_identity":
      return identitySummary(ready);
    default:
      return { ok: false, code: "UNKNOWN_TOOL", message: `No local tool named ${name}.` };
  }
}
