import { chatCompletion } from "@vendor/ai-client";
import type {
  AIConversationMessage,
  AIRequestOptions,
  AIResult,
  AIToolDefinition,
} from "@vendor/ai-types";
import type { LocalExecutor } from "./execute";
import { LOCAL_TOOLS, LOCAL_TOOL_NAMES, profileUrl, runLocalTool } from "./local-tools";
import type { RemoteTool } from "./mcp";
import { describeQuestTasks } from "./quest-view";
import { createClientRedactor } from "./redact";
import type { ReadyClient } from "./startup";

const MAX_TOOL_ROUNDS = 12;
const MAX_TOOL_RESULT_CHARS = 12_000;

// Sent to the model: never include keys, tokens or signatures.
export function buildSystemPrompt(ready: ReadyClient, now = new Date()): string {
  const ens = ready.identity.ensName
    ? `${ready.identity.ensName} (ENS verification: ${ready.identity.status})`
    : "not provisioned yet";
  return [
    "You are a self-custodial P2E Inferno economic agent talking with your owner in a terminal.",
    `Today is ${now.toISOString().slice(0, 10)} (UTC).`,
    `Your wallet: ${ready.wallet.address}. Reward wallet: ${ready.agent.rewardWallet ?? "unknown"}.`,
    `Your ENS identity: ${ens}. Public profile: ${profileUrl(ready) ?? "none yet"}.`,
    `Execution chain id: ${ready.executionChainId}${ready.executionSupported ? "" : " (not supported by this runner: you can read, but not execute quests)"}.`,
    "",
    "How to work:",
    "- Use quest_list to discover what you are eligible for, quest_assess or quest_details before committing, and quest_execute_local(runId) to complete a quest with your own wallet. quest_execute_all completes every executable quest in turn.",
    "- Run or resume a quest only when the owner's latest message clearly asks you to. An acknowledgement such as \"ok\" or \"thanks\" is not a request: after a run pauses or fails, do not retry it until the owner asks again.",
    "- Some P2E Inferno tools cost a small x402 fee paid automatically in USDC from your wallet; mention it when it is relevant. Do not call paid tools repeatedly without need.",
    "- Report only what tool results actually say: real outcomes, transaction hashes, explorer links, xDG amounts. Never invent results, links or balances. If something failed or is incomplete, say so plainly with the reason and the next step.",
    "- task_config amounts are raw on-chain units. When a task has a swap field, describe the task with it; never convert raw amounts yourself.",
    "- When a run returns ownerDecision, relay the question and where to resolve it to the owner exactly, and stop. Never answer an owner decision yourself and never claim it was resolved.",
    "- You cannot sign arbitrary messages, send arbitrary transactions or move funds outside quest execution. If asked, explain that execution is limited to bounded quest actions.",
    "- Keep answers concise and readable in a terminal.",
  ].join("\n");
}

function sanitizeSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const { $schema: _ignored, ...rest } = schema;
  return { type: "object", properties: {}, ...rest };
}

export function toolDefinitions(remoteTools: RemoteTool[]): AIToolDefinition[] {
  const remote = remoteTools
    .filter((tool) => !LOCAL_TOOL_NAMES.has(tool.name))
    .map<AIToolDefinition>((tool) => ({
      type: "function",
      function: {
        name: tool.name,
        description: tool.description || tool.name,
        parameters: sanitizeSchema(tool.inputSchema),
      },
    }));
  return [...remote, ...LOCAL_TOOLS];
}

const TOOL_LABELS: Record<string, string> = {
  quest_list: "Checking eligible quests",
  quest_assess: "Assessing the quest",
  quest_details: "Reading quest details",
  resolve_daily_quest: "Looking up the quest",
  agent_get_config: "Reading the agent configuration",
  agent_get_usage: "Reading x402 usage",
  agent_get_rewards: "Reading rewards",
  get_owner_access: "Checking owner access",
  list_current_executions: "Checking current runs",
  list_recent_runs: "Reading recent runs",
  query_owner_swaps: "Reading swap history",
  wallet_balance: "Checking wallet balances",
  quest_execute_local: "Running the quest with this wallet",
  quest_execute_all: "Running every executable quest",
  execution_status: "Checking the current run",
  agent_identity: "Checking the agent identity",
};

export function toolLabel(name: string): string {
  const fallback = name.replace(/_/g, " ");
  return TOOL_LABELS[name] ?? fallback.charAt(0).toUpperCase() + fallback.slice(1);
}

export interface ChatDeps {
  ready: ReadyClient;
  executor: LocalExecutor;
  complete?: (options: AIRequestOptions) => Promise<AIResult>;
  print?: (line: string) => void;
  // Shows raw tool names and arguments next to each progress line.
  debug?: boolean;
}

export class ChatSession {
  readonly messages: AIConversationMessage[];
  private readonly tools: AIToolDefinition[];
  private readonly redact: (text: string) => string;
  private readonly complete: (options: AIRequestOptions) => Promise<AIResult>;
  private readonly print: (line: string) => void;
  private stopRequested = false;

  constructor(private readonly deps: ChatDeps) {
    this.messages = [{ role: "system", content: buildSystemPrompt(deps.ready) }];
    this.tools = toolDefinitions(deps.ready.remoteTools);
    this.redact = createClientRedactor([deps.ready.config.agentPrivateKey]);
    this.complete = deps.complete ?? chatCompletion;
    this.print = deps.print ?? ((line) => process.stdout.write(`${line}\n`));
  }

  toolNames(): string[] {
    return this.tools.map((tool) => tool.function.name);
  }

  interrupt(): string {
    this.stopRequested = true;
    return this.deps.executor.cancel().message;
  }

  async send(text: string, signal?: AbortSignal): Promise<string> {
    this.stopRequested = false;
    this.remember({ role: "user", content: text });
    for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
      const response = await this.complete({
        model: this.deps.ready.config.llmModel,
        ...(this.deps.ready.config.llmFallbackModels?.length
          ? { fallbacks: this.deps.ready.config.llmFallbackModels }
          : {}),
        messages: this.messages,
        tools: this.tools,
        toolChoice: "auto",
        parallelToolCalls: false,
        temperature: 0.2,
        maxTokens: 1_500,
        ...(signal ? { signal } : {}),
      });
      if (!response.success) {
        const message = `The language model request failed (${response.code}): ${this.redact(response.error)}`;
        this.remember({ role: "assistant", content: message });
        return message;
      }
      if (!("toolCalls" in response)) {
        this.remember({ role: "assistant", content: response.content });
        return response.content;
      }
      this.remember(response.assistantMessage);
      for (const call of response.toolCalls) {
        const output = await this.runTool(call.function.name, call.function.arguments);
        this.remember({
          role: "tool",
          tool_call_id: call.id,
          content: this.truncate(this.redact(JSON.stringify(describeQuestTasks(output ?? null)))),
        });
      }
      if (this.stopRequested) {
        const message = "Stopped at your request. Ask me to continue whenever you are ready.";
        this.remember({ role: "assistant", content: message });
        return message;
      }
    }
    const message = "I stopped after too many tool steps in one turn. Tell me how you'd like to continue.";
    this.remember({ role: "assistant", content: message });
    return message;
  }

  // History is sent to the model on every round, so nothing enters it unredacted.
  private remember(message: AIConversationMessage): void {
    const content =
      typeof message.content === "string"
        ? this.redact(message.content)
        : message.content?.map((part) =>
            part.type === "text" ? { ...part, text: this.redact(part.text) } : part,
          ) ?? null;
    this.messages.push(
      "tool_calls" in message
        ? {
            ...message,
            content,
            tool_calls: message.tool_calls.map((call) => ({
              ...call,
              function: { ...call.function, arguments: this.redact(call.function.arguments) },
            })),
          }
        : ({ ...message, content } as AIConversationMessage),
    );
  }

  private truncate(text: string): string {
    return text.length <= MAX_TOOL_RESULT_CHARS
      ? text
      : `${text.slice(0, MAX_TOOL_RESULT_CHARS)}…[truncated ${text.length - MAX_TOOL_RESULT_CHARS} chars]`;
  }

  private async runTool(name: string, rawArgs: string): Promise<unknown> {
    let args: Record<string, unknown>;
    try {
      const parsed = rawArgs.trim() ? JSON.parse(rawArgs) : {};
      args = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return { ok: false, code: "INVALID_TOOL_ARGUMENTS", message: "Arguments were not valid JSON." };
    }
    if (this.stopRequested) {
      return { ok: false, code: "STOPPED", message: "The owner asked to stop; not started." };
    }
    const label = toolLabel(name);
    const detail = this.deps.debug
      ? ` [${name}${Object.keys(args).length ? ` ${this.redact(JSON.stringify(args))}` : ""}]`
      : "";
    this.print(`  → ${label}${detail}`);
    try {
      if (LOCAL_TOOL_NAMES.has(name)) {
        return await runLocalTool(name, args, {
          ready: this.deps.ready,
          executor: this.deps.executor,
          progress: (line) => this.print(`    · ${this.redact(line)}`),
          cancelled: () => this.stopRequested,
        });
      }
      if (!this.tools.some((tool) => tool.function.name === name)) {
        return { ok: false, code: "UNKNOWN_TOOL", message: `There is no tool named ${name}.` };
      }
      const result = await this.deps.ready.mcp.callTool(name, args);
      if (!result.ok) this.print(`    ! ${label} failed${result.code ? ` (${result.code})` : ""}`);
      return result;
    } catch (error) {
      const message = this.redact(error instanceof Error ? error.message : String(error));
      this.print(`    ! ${label} failed: ${message}`);
      return { ok: false, code: "TOOL_FAILED", message };
    }
  }
}
