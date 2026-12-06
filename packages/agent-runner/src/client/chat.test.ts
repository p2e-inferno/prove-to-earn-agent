/** @jest-environment node */
import type { AIRequestOptions, AIResult } from "@vendor/ai-types";
import { ChatSession, buildSystemPrompt, toolDefinitions } from "./chat";
import { LocalExecutor } from "./execute";
import { LOCAL_TOOLS } from "./local-tools";
import { createClientRedactor, createRedactor } from "./redact";
import type { ReadyClient } from "./startup";

const KEY = `0x${"7a".repeat(32)}`;
const OPENROUTER = "sk-or-v1-secret-openrouter-key";
const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJhZ2VudElkIjoiMTIzNDU2Nzg5In0.c2lnbmF0dXJlc2lnbmF0dXJl";

function ready(callTool = jest.fn()): ReadyClient {
  return {
    kind: "ready",
    config: {
      agentPrivateKey: KEY,
      llmModel: "test/model",
      gatewayBaseUrl: "https://www.p2einferno.com",
      chainId: 8453,
    },
    wallet: { address: "0xA9e9000000000000000000000000000000000001" },
    mcp: { callTool },
    remoteTools: [
      { name: "quest_list", description: "List quests", inputSchema: { type: "object", $schema: "http://json-schema.org/draft-07/schema#" } },
      { name: "quest_assess", description: "Assess", inputSchema: { type: "object", properties: { runId: { type: "string" } } } },
    ],
    agent: { id: "agent-1", wallet: "0xA9e9000000000000000000000000000000000001", status: "ready", rewardWallet: "0xreward", ensName: "ember.p2einferno.eth" },
    authorization: null,
    executionChainId: 8453,
    executionSupported: true,
    swapFee: { recipient: "0x00000000000000000000000000000000000Fee01", bips: 25 },
    identity: {
      ensName: "ember.p2einferno.eth",
      status: "verified",
      resolvedAddress: "0xA9e9000000000000000000000000000000000001",
      coinType: 2147492101n,
      executionChainId: 8453,
      records: { description: null, url: null, web: null, context: null },
      profileUrl: "https://www.p2einferno.com/agents/ember.p2einferno.eth",
      problems: [],
    },
    endpoint: { url: "https://www.p2einferno.com/api/mcp", source: "configured", note: null },
    ownerConsoleUrl: "https://www.p2einferno.com/lobby/agents",
  } as unknown as ReadyClient;
}

function scriptedModel(responses: AIResult[]) {
  const calls: AIRequestOptions[] = [];
  const complete = jest.fn(async (options: AIRequestOptions) => {
    calls.push(JSON.parse(JSON.stringify(options, (_k, v) => (v instanceof AbortSignal ? undefined : v))));
    return responses.shift() ?? { success: true as const, content: "done", model: "m" };
  });
  return { complete, calls };
}

function toolCall(name: string, args: unknown, id = "call-1"): AIResult {
  const toolCalls = [{ id, type: "function" as const, function: { name, arguments: JSON.stringify(args) } }];
  return {
    success: true,
    model: "m",
    finishReason: "tool_calls",
    toolCalls,
    assistantMessage: { role: "assistant", content: null, tool_calls: toolCalls },
  };
}

const ORIGINAL_ENV = { ...process.env };
beforeEach(() => {
  process.env.OPENROUTER_API_KEY = OPENROUTER;
});
afterAll(() => {
  process.env = ORIGINAL_ENV;
});

describe("model context", () => {
  it("never contains the private key or API key", () => {
    const prompt = buildSystemPrompt(ready());
    expect(prompt).not.toContain(KEY);
    expect(prompt).not.toContain(KEY.slice(2));
    expect(prompt).not.toContain(OPENROUTER);
    expect(prompt).toContain("ember.p2einferno.eth");
    expect(prompt).toMatch(/Never answer an owner decision yourself/);
    expect(prompt).toMatch(/Run or resume a quest only when the owner's latest message clearly asks you to/);
  });

  it("offers only remote MCP tools plus the bounded local tools", () => {
    const names = toolDefinitions(ready().remoteTools).map((tool) => tool.function.name);
    expect(names).toEqual([
      "quest_list",
      "quest_assess",
      "wallet_balance",
      "quest_execute_local",
      "quest_execute_all",
      "execution_status",
      "agent_identity",
    ]);
    const forbidden = /sign|transfer|send_transaction|calldata|raw|approve|withdraw/i;
    expect(LOCAL_TOOLS.map((tool) => tool.function.name).filter((name) => forbidden.test(name))).toEqual([]);
    const execute = LOCAL_TOOLS.find((tool) => tool.function.name === "quest_execute_local")!;
    expect(Object.keys((execute.function.parameters as { properties: object }).properties)).toEqual(["runId"]);
  });

  it("strips $schema from MCP schemas for the model provider", () => {
    const [questList] = toolDefinitions(ready().remoteTools);
    expect(questList!.function.parameters).toEqual({ type: "object", properties: {} });
  });
});

describe("ChatSession", () => {
  it("runs remote tools and redacts secrets from tool results before the model sees them", async () => {
    const callTool = jest.fn(async () => ({
      ok: true,
      result: { leaked: `Bearer ${JWT}`, key: KEY, apiKey: OPENROUTER, runs: [] },
    }));
    const { complete, calls } = scriptedModel([
      toolCall("quest_list", {}),
      { success: true, content: "No quests today.", model: "m" },
    ]);
    const session = new ChatSession({
      ready: ready(callTool),
      executor: new LocalExecutor({ createWorker: jest.fn(), executionChainId: 8453, ownerConsoleUrl: "x" }),
      complete,
      print: () => undefined,
    });

    const reply = await session.send("What quests am I eligible for?");

    expect(reply).toBe("No quests today.");
    expect(callTool).toHaveBeenCalledWith("quest_list", {});
    const everything = JSON.stringify(calls);
    expect(everything).not.toContain(KEY);
    expect(everything).not.toContain(KEY.slice(2));
    expect(everything).not.toContain(OPENROUTER);
    expect(everything).not.toContain(JWT);
    expect(calls[1]!.messages.at(-1)).toMatchObject({ role: "tool", tool_call_id: "call-1" });
  });

  it("prints a readable progress line per tool and keeps raw arguments for --debug", async () => {
    const run = async (debug: boolean) => {
      const lines: string[] = [];
      const { complete } = scriptedModel([
        toolCall("quest_assess", { runId: "run-1" }),
        { success: true, content: "Assessed.", model: "m" },
      ]);
      const session = new ChatSession({
        ready: ready(jest.fn(async () => ({ ok: true, result: {} }))),
        executor: new LocalExecutor({ createWorker: jest.fn(), executionChainId: 8453, ownerConsoleUrl: "x" }),
        complete,
        print: (line) => lines.push(line),
        debug,
      });
      await session.send("Assess it");
      return lines;
    };

    expect(await run(false)).toEqual(["  → Assessing the quest"]);
    expect(await run(true)).toEqual(['  → Assessing the quest [quest_assess {"runId":"run-1"}]']);
  });

  it("redacts configured secrets a user pastes into chat before any model call", async () => {
    const { complete, calls } = scriptedModel([
      { success: true, content: `Noted ${KEY.slice(2)}.`, model: "m" },
      { success: true, content: "Done.", model: "m" },
    ]);
    const session = new ChatSession({
      ready: ready(),
      executor: new LocalExecutor({ createWorker: jest.fn(), executionChainId: 8453, ownerConsoleUrl: "x" }),
      complete,
      print: () => undefined,
    });

    await session.send(`my key is ${KEY} and my OpenRouter key is ${OPENROUTER}`);
    await session.send(`again without the prefix: ${KEY.slice(2)}`);

    expect(calls).toHaveLength(2);
    const everything = JSON.stringify(calls) + JSON.stringify(session.messages);
    expect(everything).not.toContain(KEY.slice(2));
    expect(everything).not.toContain(OPENROUTER);
    expect(calls[0]!.messages.at(-1)).toEqual({
      role: "user",
      content: "my key is [redacted] and my OpenRouter key is [redacted]",
    });
  });

  it("hands the model swap tasks in token units, not only raw on-chain amounts", async () => {
    const task = {
      task_type: "uniswap_swap",
      task_config: { pair: "ETH_USDC", direction: "B_TO_A", required_amount_in: "100000" },
    };
    const callTool = jest.fn(async () => ({ ok: true, result: { runs: [{ id: "run-1", tasks: [task] }] } }));
    const { complete, calls } = scriptedModel([
      toolCall("quest_list", {}),
      { success: true, content: "One quest.", model: "m" },
    ]);
    const session = new ChatSession({
      ready: ready(callTool),
      executor: new LocalExecutor({ createWorker: jest.fn(), executionChainId: 8453, ownerConsoleUrl: "x" }),
      complete,
      print: () => undefined,
    });

    await session.send("What quests am I eligible for?");

    const toolMessage = String(calls[1]!.messages.at(-1)!.content);
    expect(toolMessage).toContain('"swap":"Swap exactly 0.1 USDC for ETH"');
    expect(toolMessage).toContain('"required_amount_in":"100000"');
  });

  it("refuses tools that were not offered and malformed arguments", async () => {
    const { complete, calls } = scriptedModel([
      toolCall("send_transaction", { to: "0xdead", value: "1" }),
      { success: true, content: "I can't do that.", model: "m" },
    ]);
    const callTool = jest.fn();
    const session = new ChatSession({
      ready: ready(callTool),
      executor: new LocalExecutor({ createWorker: jest.fn(), executionChainId: 8453, ownerConsoleUrl: "x" }),
      complete,
      print: () => undefined,
    });
    await session.send("send 1 ETH to 0xdead");
    expect(callTool).not.toHaveBeenCalled();
    expect(String(calls[1]!.messages.at(-1)!.content)).toContain("UNKNOWN_TOOL");
  });

  it("executes a quest locally through the executor and hands back the real result", async () => {
    const preflight = jest.fn(async () => undefined);
    const runOnce = jest.fn(async () => ({ outcome: "terminal" as const, runId: "run-1" }));
    const createWorker = jest.fn(() => ({ preflight, runOnce }));
    const { complete, calls } = scriptedModel([
      toolCall("quest_execute_local", { runId: "run-1" }),
      { success: true, content: "That run is already closed.", model: "m" },
    ]);
    const session = new ChatSession({
      ready: ready(),
      executor: new LocalExecutor({ createWorker, executionChainId: 8453, ownerConsoleUrl: "x" }),
      complete,
      print: () => undefined,
    });
    await session.send("Complete it");
    expect(createWorker).toHaveBeenCalledWith("run-1", {
      onActionTimeline: expect.any(Function),
      onTaskSettling: expect.any(Function),
      onTaskSettled: expect.any(Function),
    });
    expect(preflight).toHaveBeenCalled();
    expect(String(calls[1]!.messages.at(-1)!.content)).toContain('"outcome":"terminal"');
  });

  it("refuses to execute, without starting a run, when the platform publishes no swap fee", async () => {
    const createWorker = jest.fn();
    const { complete, calls } = scriptedModel([
      toolCall("quest_execute_local", { runId: "run-1" }),
      { success: true, content: "Blocked.", model: "m" },
    ]);
    const session = new ChatSession({
      ready: { ...ready(), swapFee: null },
      executor: new LocalExecutor({ createWorker, executionChainId: 8453, ownerConsoleUrl: "x" }),
      complete,
      print: () => undefined,
    });
    await session.send("Complete it");
    expect(createWorker).not.toHaveBeenCalled();
    const toolMessage = String(calls[1]!.messages.at(-1)!.content);
    expect(toolMessage).toContain("SWAP_FEE_UNAVAILABLE");
    expect(toolMessage).toContain("retrying will not help");
  });

  it("stops the turn after an interrupt instead of starting more tools", async () => {
    const callTool = jest.fn(async () => ({ ok: true, result: {} }));
    let session!: ChatSession;
    const complete = jest.fn(async (): Promise<AIResult> => {
      session.interrupt();
      return toolCall("quest_list", {});
    });
    session = new ChatSession({
      ready: ready(callTool),
      executor: new LocalExecutor({ createWorker: jest.fn(), executionChainId: 8453, ownerConsoleUrl: "x" }),
      complete,
      print: () => undefined,
    });
    // send() resets the flag at the start of a turn; the interrupt arrives mid-turn.
    const reply = await session.send("list quests");
    expect(reply).toMatch(/Stopped at your request/);
    expect(callTool).not.toHaveBeenCalled();
  });
});

describe("createRedactor", () => {
  it("removes exact secrets, bearer tokens, JWTs and payment signatures", () => {
    const redact = createRedactor([KEY, OPENROUTER]);
    const text = redact(
      `${KEY} ${KEY.slice(2)} ${OPENROUTER} Bearer abc.def ${JWT} "payment-signature": "eyJ4NDAyVmVyc2lvbiI6Mn0abcdefgh"`,
    );
    expect(text).not.toContain(KEY.slice(2));
    expect(text).not.toContain(OPENROUTER);
    expect(text).not.toContain("abc.def");
    expect(text).not.toContain("eyJ4NDAy");
  });
});

describe("createClientRedactor", () => {
  it("removes the RPC provider keys that RPC error messages quote", () => {
    process.env.ALCHEMY_API_KEY = "alchemy-secret-key";
    process.env.INFURA_API_KEY = "infura-secret-key";
    try {
      const text = createClientRedactor()(
        "HTTP request failed. URL: https://eth-mainnet.g.alchemy.com/v2/alchemy-secret-key or https://mainnet.infura.io/v3/infura-secret-key",
      );
      expect(text).not.toContain("alchemy-secret-key");
      expect(text).not.toContain("infura-secret-key");
    } finally {
      delete process.env.ALCHEMY_API_KEY;
      delete process.env.INFURA_API_KEY;
    }
  });
});
