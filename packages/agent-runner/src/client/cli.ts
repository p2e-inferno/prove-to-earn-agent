#!/usr/bin/env ts-node
import { existsSync } from "node:fs";
import { createInterface, type Interface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { loadClientConfig, type ClientConfig } from "../config";
import { AgentWorker } from "../worker";
import { createLocalWallet } from "../wallet";
import { configureSwapFee } from "@vendor/uniswap/constants";
import { ChatSession } from "./chat";
import { formatIdentity } from "./ens";
import { LOCAL_EXECUTION_MODE, LocalExecutor } from "./execute";
import { profileUrl } from "./local-tools";
import { configureClientLogging, parseCliArgs } from "./logging";
import {
  completePairing,
  describePairing,
  pairingNextSteps,
  parsePairingPayload,
  validatePairing,
} from "./pairing";
import { createClientRedactor } from "./redact";
import {
  RUNNER_SUPPORTED_CHAIN_IDS,
  describeStartupState,
  startClient,
  type ReadyClient,
} from "./startup";

const say = (line = "") => stdout.write(`${line}\n`);
const dim = (line: string) =>
  stdout.isTTY && !process.env.NO_COLOR ? `\x1b[2m${line}\x1b[22m` : line;

class InputClosed extends Error {}

async function ask(rl: Interface, prompt: string): Promise<string> {
  try {
    return await rl.question(prompt);
  } catch {
    throw new InputClosed("input closed");
  }
}

function loadEnv(): void {
  if (existsSync(".env")) process.loadEnvFile(".env");
  // The planner's 45 s budget and chat turns need more than the vendored 15 s default.
  process.env.OPENROUTER_TIMEOUT_MS ||= "60000";
}

async function readPairingPayload(rl: Interface): Promise<string> {
  say("Paste the pairing challenge copied from P2E Inferno, then press Enter on an empty line:");
  const lines: string[] = [];
  for (;;) {
    const line = await ask(rl, lines.length ? "" : "> ");
    if (!line.trim()) {
      if (lines.length) break;
      continue;
    }
    lines.push(line);
    const text = lines.join("\n");
    try {
      JSON.parse(text);
      return text;
    } catch {
      // Keep reading until the pasted JSON is complete.
    }
  }
  return lines.join("\n");
}

async function pair(config: ClientConfig, rl: Interface): Promise<boolean> {
  const wallet = createLocalWallet(config);
  say(`Agent wallet: ${wallet.address}`);
  try {
    const payload = parsePairingPayload(await readPairingPayload(rl));
    validatePairing(payload, {
      localAddress: wallet.address,
      trustedOrigin: new URL(config.gatewayBaseUrl).origin,
      supportedChainIds: RUNNER_SUPPORTED_CHAIN_IDS,
    });
    say("\nYou are about to authorize:");
    for (const line of describePairing(payload)) say(`  ${line}`);
    const answer = await ask(rl, "\nSign this registration with the agent wallet? (y/N) ");
    if (!/^y(es)?$/i.test(answer.trim())) {
      say("Pairing cancelled. Nothing was signed.");
      return false;
    }
    const result = await completePairing({
      wallet,
      gatewayBaseUrl: config.gatewayBaseUrl,
      payload,
    });
    say();
    for (const line of pairingNextSteps(result, config.gatewayBaseUrl)) say(line);
    return true;
  } catch (error) {
    if (error instanceof InputClosed) throw error;
    const code = (error as { code?: unknown }).code;
    say(`Pairing failed${typeof code === "string" ? ` (${code})` : ""}: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

function banner(ready: ReadyClient, toolCount: number): void {
  say();
  say("Prove to Earn Agent — self-custodial client");
  say(`  agent:   ${ready.agent.id} (${ready.agent.status})`);
  say(`  wallet:  ${ready.wallet.address} (local key, never leaves this machine)`);
  say(`  rewards: ${ready.agent.rewardWallet ?? "unknown"}`);
  say(`  chain:   ${ready.executionChainId}${ready.executionSupported ? "" : " — not supported by this runner, execution disabled"}`);
  for (const line of formatIdentity(ready.identity)) say(`  ${line}`);
  const profile = profileUrl(ready);
  if (profile && !ready.identity.profileUrl) say(`  profile: ${profile}`);
  say(`  MCP:     ${ready.endpoint.url} (${ready.endpoint.source === "ens" ? "discovered via ENS" : "configured"})`);
  say(`  model:   ${ready.config.llmModel}; ${toolCount} tools available`);
  say();
  say('Ask things like "What quests am I eligible for?" or "Complete the Uniswap quest". Ctrl+C stops the current step; Ctrl+C when idle (or "exit") quits.');
  say();
}

async function connect(config: ClientConfig, rl: Interface): Promise<ReadyClient | null> {
  for (;;) {
    const state = await startClient(config, { log: (line) => say(`… ${line}`) });
    if (state.kind === "ready") return state;
    say();
    for (const line of describeStartupState(state, config.gatewayBaseUrl)) say(line);
    if (state.kind === "wallet_mismatch") return null;
    if (state.kind === "unregistered") {
      const answer = await ask(rl, "\nPair this wallet now? (y/N) ");
      if (!/^y(es)?$/i.test(answer.trim())) return null;
      await pair(config, rl);
    }
    const retry = await ask(rl, "\nPress Enter to try again once that is done, or type q to quit: ");
    if (/^q(uit)?$/i.test(retry.trim())) return null;
  }
}

async function chat(config: ClientConfig, rl: Interface, debug: boolean): Promise<void> {
  say(`Agent wallet: ${createLocalWallet(config).address}`);
  const ready = await connect(config, rl);
  if (!ready) return;
  if (ready.swapFee) configureSwapFee(ready.swapFee);

  const executor = new LocalExecutor({
    createWorker: (runId, display) =>
      new AgentWorker(ready.wallet, ready.config, {
        runId,
        requiredExecutionMode: LOCAL_EXECUTION_MODE,
        ...display,
      }),
    executionChainId: ready.executionChainId,
    ownerConsoleUrl: ready.ownerConsoleUrl,
  });
  const session = new ChatSession({ ready, executor, print: (line) => say(dim(line)), debug });
  const redact = createClientRedactor([config.agentPrivateKey]);
  banner(ready, session.toolNames().length);

  let turn: AbortController | null = null;
  let interrupts = 0;
  rl.on("SIGINT", () => {
    if (!turn) {
      say("\nBye.");
      rl.close();
      return;
    }
    interrupts += 1;
    if (interrupts >= 2) {
      say("\nExiting now. Any transaction already sent is recorded and will be reconciled, not re-sent, on the next run.");
      process.exit(130);
    }
    say(`\n${session.interrupt()}`);
    say("(Press Ctrl+C again to exit immediately.)");
    turn.abort();
  });

  try {
    for (;;) {
      let input: string;
      try {
        input = (await ask(rl, "you › ")).trim();
      } catch {
        break;
      }
      if (!input) continue;
      if (/^(exit|quit)$/i.test(input)) break;
      turn = new AbortController();
      interrupts = 0;
      try {
        const reply = await session.send(input, turn.signal);
        say(`\nagent › ${reply}\n`);
      } catch (error) {
        say(`\nagent › Something went wrong: ${redact(error instanceof Error ? error.message : String(error))}\n`);
      } finally {
        turn = null;
      }
    }
  } finally {
    await ready.mcp.close();
  }
}

async function main(): Promise<void> {
  loadEnv();
  const { command, debug, unknownFlags } = parseCliArgs(process.argv.slice(2));
  if (unknownFlags.length) {
    say(`Unknown option ${unknownFlags.join(", ")}. Use: --debug.`);
    process.exitCode = 1;
    return;
  }
  configureClientLogging(debug);
  let config: ClientConfig;
  try {
    config = loadClientConfig({ needsLlm: command === "chat" });
  } catch (error) {
    say(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
    return;
  }
  if (command === "address") {
    say(createLocalWallet(config).address);
    return;
  }
  const rl = createInterface({ input: stdin, output: stdout, terminal: stdin.isTTY });
  try {
    if (command === "pair") {
      process.exitCode = (await pair(config, rl)) ? 0 : 1;
    } else if (command === "chat") {
      await chat(config, rl, debug);
    } else {
      say(`Unknown command "${command}". Use: chat (default), pair, address.`);
      process.exitCode = 1;
    }
  } finally {
    rl.close();
  }
}

main().catch((error) => {
  if (error instanceof InputClosed) {
    process.exitCode ||= 1;
    return;
  }
  const redact = createClientRedactor();
  say(redact(error instanceof Error ? error.stack ?? error.message : String(error)));
  process.exit(1);
});
