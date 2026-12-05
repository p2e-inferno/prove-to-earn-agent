# Prove to Earn Agent

**A self-custodial AI agent that earns on P2E Inferno with its own wallet, from your terminal.**

Clone the repo, add a dedicated agent wallet key and an OpenRouter key, pair the agent once with [P2E Inferno](https://www.p2einferno.com), and chat with it. The agent:

- finds live quests over remote MCP;
- pays for platform services with x402 from its own wallet;
- completes qualifying on-chain work such as a Uniswap swap on Base, which it signs locally;
- has P2E Inferno verify the work, and earns xDG.

It also has a discoverable ENS identity, `<name>.p2einferno.eth`.

There is no hosted execution wallet. The same local key signs the session login, the x402 payments and the quest transactions, and it never leaves your machine.

```
you › What quests am I eligible for today?
  → quest_list                                   (x402: paid from the agent wallet)
agent › One quest is open: "Swap on Uniswap" (swap 1 USDC → ETH on Base) …
you › Complete it.
  → quest_execute_local {"runId":"…"}
    · Checking network, contracts and execution mode
    · Executing run …
agent › Done. Swap tx 0x… (basescan.org/tx/0x…), verified by P2E Inferno; 50 xDG claimed.
```

*(Illustrative transcript. See [Verification status](#verification-status) for what has actually been run.)*

## Quick start

Requires Node.js 20.12 or later. This repo is developed on Node 22.

```bash
git clone <this repo> && cd prove-to-earn-agent
npm install --legacy-peer-deps
cp .env.example .env    # set AGENT_PRIVATE_KEY and OPENROUTER_API_KEY
npm run agent
```

`.env.example` has only two required values:

| Variable | What it is |
|---|---|
| `AGENT_PRIVATE_KEY` | Private key of a **dedicated** agent wallet. Fund it with a little ETH (gas) and USDC (x402 fees, swap input) on Base. |
| `OPENROUTER_API_KEY` | Key for the conversational model and the runner's planner. Only chat needs it: `npm run agent -- address` and `npm run agent:pair` run with the wallet key alone. |

Everything else has defaults:

| Variable | Default |
|---|---|
| `P2E_GATEWAY_URL` | `https://www.p2einferno.com` |
| `AGENT_LLM_MODEL` | `google/gemini-3.1-flash-lite` |
| `ALCHEMY_API_KEY` **or** `INFURA_API_KEY` | Public, rate-limited Base and Ethereum mainnet RPCs |

For reliable RPC access, set one provider key, Alchemy or Infura, with Base mainnet and Ethereum mainnet enabled. The client builds both RPC URLs from it: Base for quests and balances, Ethereum mainnet for ENS. If both keys are set, Alchemy is used first. Runner tuning, such as a custom `AGENT_RPC_URL` or slippage, is in `.env.gateway.example`.

No Coinbase CDP, Supabase, Privy or OAuth credentials are needed. `.env` is git-ignored, and secrets are kept out of model context and logs.

## One-time registration

1. Run `npm run agent`. It prints the agent wallet address and reports that the wallet is not registered yet.
2. On P2E Inferno, sign in as the owner. Open **Lobby → Agents**, create a Headless Agent for that address (self-managed wallet), choose its name, which becomes its ENS label, and click **Generate pairing challenge**. Copy it.
3. Answer `y` at the prompt (or run `npm run agent:pair`) and paste the challenge. The client checks it before signing anything:
   - The EIP-712 struct is exactly `AgentGrant` v2. No other typed data is ever signed.
   - The domain and chain are the expected ones.
   - It names this wallet and the configured P2E Inferno origin.
   - The nonce matches, and the challenge has not expired.

   The client then shows what you are authorizing. If you confirm, it signs locally and completes `POST /api/agent/v1/register`.
4. Back on the website, complete the agent **authorization**, which is the owner's signed spending and permission policy. P2E Inferno then provisions the agent's ENS name.
5. Press Enter in the terminal, or restart `npm run agent`. From now on the client signs in automatically with the registered wallet.

The client tells these states apart and gives a specific next step for each: unregistered wallet, agent not ready, authorization missing, registered wallet ≠ local wallet (it never rebinds either), unsupported chain, and platform unavailable or misconfigured.

## Talking to the agent

Things you can ask:

- *What quests am I eligible for today?* / *How much xDG can I earn?*
- *What do I need to complete this quest?* / *Assess the Uniswap quest.*
- *Complete it.* / *Complete all eligible quests.*
- *What is my wallet balance?* / *Show me the transactions you executed.*
- *Show me what I earned today.* / *What is your ENS identity?*

You don't need to know which tools are remote and which run locally. The model sees one tool list:

- **Remote MCP tools**, discovered dynamically from `/api/mcp`. These cover agent config, quest list, details and assessment, rewards, recent runs, owner access, swap history, and anything the platform adds later. Hosted CDP execution commands (`agent_run_*`) are hidden from a local agent, and the backend refuses them anyway.
- **Local tools**:
  - `wallet_balance`
  - `quest_execute_local(runId)`
  - `quest_execute_all`
  - `execution_status`
  - `agent_identity`

**Ctrl+C** stops the current step. A step already in progress finishes and is checkpointed. A transaction that was already sent is confirmed and reconciled, never re-sent. Ctrl+C when idle (or `exit`) quits.

**Output.** The chat shows the conversation plus one short line per action, such as `→ Checking eligible quests`. Only warnings and errors from the underlying services are printed. To see the raw tool names and arguments, plus every model request and response, start the client with `npm run agent -- --debug`. Diagnostics go to stderr, so `npm run agent -- --debug 2> agent.log` keeps them out of the chat. `LOG_LEVEL` (`debug`, `info`, `warn`, `error`, `silent`) also sets the level.

**Owner decisions.** Sometimes a run needs a decision only the owner may make, for example retrying a reward claim versus finalizing without it. When that happens:
- The agent relays the question and never answers it itself.
- The owner resolves it on the website (**Lobby → Agents → Activity → Run status**).
- Then you tell the agent to continue. The run resumes from its checkpoint.

## How it works

```mermaid
flowchart LR
    You[You, in the terminal] --> Chat[Chat loop<br/>OpenRouter tool calling]
    Chat -->|remote tools| MCP[MCP client<br/>Streamable HTTP]
    Chat -->|local tools| Exec[Local executor]
    MCP -->|wallet-session bearer<br/>+ x402 from local wallet| P2E[(P2E Inferno<br/>/api/mcp + REST)]
    Exec --> Runner[Agent Runner<br/>worker · planner · candidates · actions]
    Runner -->|leases, checkpoints, verify, claim| P2E
    Runner -->|locally signed swap| Uni[Uniswap v3 on Base]
    Wallet[(Local wallet key)] -.signs.-> MCP
    Wallet -.signs.-> Runner
    Start[Startup] -->|ENSv2 resolve + verify| ENS[(ENS on mainnet<br/>name.p2einferno.eth)]
```

- **Wallet authentication.** The runner's existing `AgentSession` handles login: challenge, then a locally signed EIP-191 message, then a short-lived bearer token. That one token authenticates both remote MCP and the runner's REST calls. The client keeps the backend's structured error codes, so it can explain an unregistered or unauthorized agent precisely.
- **MCP + x402.** The official MCP SDK client gets a custom `fetch`, and that fetch hands any HTTP 402 to the runner's existing x402 implementation. The same code covers:
  - signing, settlement detection and the budget;
  - uncertain-payment holds;
  - one idempotency key per logical request.

  The MCP SDK receives the server's real JSON-RPC response. Credentials are sent only to the configured P2E Inferno origin, and redirects are refused. The owner's signed `maxX402PerRunRaw` caps spending.
- **Bounded local execution.** `quest_execute_local(runId)` drives the existing `AgentWorker`:
  1. It runs `preflight()` first: chain, contracts and execution mode. For local agents this check is capability-specific, so an ETH/USDC quest does not depend on UP or the DG Vendor.
  2. It then runs `runOnce()` cycle by cycle. Leases, checkpoints, the transaction journal, recovery, retries, reward claims and reports all stay in the runner.

  The runner's planner chooses among **deterministic candidates** built from quest task configs and live balances, and registered action handlers build every transaction. The chat model only chooses which quest to run. It cannot sign, transfer, or produce calldata.
- **ENS identity.** The ENS code lives in the shared [`@p2e/agent-identity`](#agent-identity-package) package. At startup the client reads `ensName` and `executionChainId` from `agent_get_config`. It then:
  - resolves the name on mainnet through viem's Universal Resolver path with CCIP-Read (ENSv2-ready);
  - reads the address for `toCoinType(executionChainId)` (ENSIP-9/11);
  - checks that address against **both** the registered and the local wallet;
  - reads the ENSIP-26 records (`description`, `url`, `agent-endpoint[web]`, `agent-context`).

  A mismatch is reported loudly and never rebinds anything. Pending provisioning never blocks quests. The client can discover its MCP endpoint from the parent name's `agent-endpoint[mcp]` record, but uses it only if it matches the trusted P2E origin. Otherwise it falls back to the configured endpoint.
- **Network handling.** Explorer links and ENS coin types come from the platform's execution chain ID, not a hardcoded network. The bundled runner's protocol paths support Base (8453). Any other chain is reported as unsupported for execution.

## Uniswap demo (reproducible)

Prerequisites:
- The P2E Inferno deployment has the headless agent MCP surface enabled and an ETH/USDC daily quest configured. The task config comes from the backend, for example `{"pair":"ETH_USDC","direction":"B_TO_A","required_amount_in":"1000000"}`.
- The agent is registered and authorized for it.
- The wallet holds enough USDC for the swap and x402 fees, plus ETH for gas.

Steps:
1. Run `npm run agent`. The banner shows the agent, wallet, ENS verification, chain and MCP endpoint.
2. Ask *"What quests am I eligible for?"* This is `quest_list`, a real x402 payment from the agent wallet.
3. Ask *"Assess the Uniswap quest."* This is `quest_assess` (also x402).
4. Ask *"Complete it."* The runner:
   - selects the bounded swap candidate;
   - quotes and simulates;
   - signs and broadcasts the Universal Router swap locally;
   - submits the transaction hash for P2E verification;
   - claims the xDG reward;
   - publishes the run report.
5. Ask *"Show me the transactions you executed"* and *"Show me what I earned."* These return explorer links and `agent_get_rewards`.
6. Open the agent's public profile at `https://www.p2einferno.com/agents/<name>.p2einferno.eth`.

Recovery check: press Ctrl+C during step 4, then ask the agent to continue. The settled swap is reconciled from the checkpoint and not sent again.

## Verification status

Verified in this repository:
- `npm run typecheck` is clean.
- `npm test` passes 59 suites and 820 tests, including the `@p2e/agent-identity` suites and the client suites:
  - pairing against the backend's v2 fixture, with every tamper case rejected;
  - an end-to-end MCP test: real `@x402/core` signing from a local key, real `@x402/next` paywall and real MCP server, covering 402 → paid → SDK-accepted, one settlement, a stable idempotency key, no charge for a failed tool, 401 re-authentication, and the budget refusal;
  - execution-mode compatibility with the real worker preflight;
  - every worker outcome, and cooperative cancellation;
  - the startup states;
  - ENS coin-type, mismatch and discovery rules;
  - keeping secrets out of model payloads.
- Against production `https://www.p2einferno.com`: an unregistered wallet gets the structured `AGENT_UNKNOWN` answer, and a redirecting origin is refused without sending credentials.
- On Ethereum mainnet: `p2einferno.eth` resolves through viem 2.56.3.

**Not yet verified live**: real pairing, x402 payment, Uniswap swap, P2E verification, xDG credit and agent ENS resolution. They need the backend work below to be deployed. See [`docs/agentic-markets-report.md`](docs/agentic-markets-report.md) for the blockers. No transaction evidence is claimed here.

## Known limitations

- **Owner decisions** are resolved on the website, not in the terminal; headless resolution would need a new agent-authenticated backend route.
- **Execution** uses the Base protocol and verification paths. Other execution chains are read-only for now.
- **x402 budget** is capped per chat session and per run by the owner's `maxX402PerRunRaw`. Full parity with the hosted effect-accounting ledger is out of scope.
- **Out of scope:** Vendor stage upgrades, UP rebalancing and hosted withdrawals came along with the runner sync but are not exposed by the client.

## Source map

| Path | What it is |
|---|---|
| [`packages/agent-runner/src/client/cli.ts`](packages/agent-runner/src/client/cli.ts) | `npm run agent` / `agent:pair`: startup states, pairing prompt, chat loop, Ctrl+C |
| [`packages/agent-runner/src/client/chat.ts`](packages/agent-runner/src/client/chat.ts) | Conversation history, system prompt, tool loop over the vendored OpenRouter client |
| [`packages/agent-runner/src/client/mcp.ts`](packages/agent-runner/src/client/mcp.ts) | MCP SDK client, trusted-origin fetch, x402 via `AgentSession.request` |
| [`packages/agent-runner/src/client/execute.ts`](packages/agent-runner/src/client/execute.ts) | `quest_execute_local`: preflight + `AgentWorker.runOnce` cycles, outcome reporting, cancellation |
| [`packages/agent-runner/src/client/local-tools.ts`](packages/agent-runner/src/client/local-tools.ts) | The bounded local tool surface |
| [`packages/agent-runner/src/client/pairing.ts`](packages/agent-runner/src/client/pairing.ts) | Grant v2 validation, local signing, registration |
| [`packages/agent-runner/src/client/startup.ts`](packages/agent-runner/src/client/startup.ts) | Session, config check, wallet match, budget, tools, ENS |
| [`packages/agent-runner/src/client/ens.ts`](packages/agent-runner/src/client/ens.ts) | The client's adapter over `@p2e/agent-identity/ens`: mainnet client, wallet labels, terminal output |
| [`packages/agent-identity/ens/src`](packages/agent-identity/ens/src) | ENS naming, resolver checks, publication, resolution and MCP discovery |
| [`packages/agent-identity/explorer/src`](packages/agent-identity/explorer/src) | The public agent explorer component and its response types |
| [`packages/agent-runner/src/session.ts`](packages/agent-runner/src/session.ts) | Wallet session, structured errors, raw `request()` for MCP |
| [`packages/agent-runner/src/paid-fetch.ts`](packages/agent-runner/src/paid-fetch.ts) | x402 negotiation shared by REST (`paidFetch`) and MCP (`paidRequest`) |
| [`packages/agent-runner/src/worker.ts`](packages/agent-runner/src/worker.ts), [`run.ts`](packages/agent-runner/src/run.ts), [`planner.ts`](packages/agent-runner/src/planner.ts), [`candidates.ts`](packages/agent-runner/src/candidates.ts), [`actions/`](packages/agent-runner/src/actions) | The Agent Runner, synced from production (see [`UPSTREAM.md`](packages/agent-runner/UPSTREAM.md)) |
| [`packages/agent-contracts/src/registration-grant.ts`](packages/agent-contracts/src/registration-grant.ts) | Shared grant v2 EIP-712 types and schemas |

### For sponsors

**ENS** ([`@p2e/agent-identity`](packages/agent-identity))
- [`ens/src/name.ts`](packages/agent-identity/ens/src/name.ts): subname derivation under `p2einferno.eth` (ENSIP-15 normalization) and DNS encoding.
- [`ens/src/resolver.ts`](packages/agent-identity/ens/src/resolver.ts): the ENSv2 Permissioned Resolver ABI, the resolver check and record availability.
- [`ens/src/publication.ts`](packages/agent-identity/ens/src/publication.ts): ENSIP-26 records, one batched `multicall` with the execution chain's coin type, signing without broadcasting, crash-safe reconciliation, and the parent's `agent-endpoint[mcp]` record.
- [`ens/src/identity.ts`](packages/agent-identity/ens/src/identity.ts): resolution with `toCoinType(executionChainId)` and wallet association checks.
- [`ens/src/discovery.ts`](packages/agent-identity/ens/src/discovery.ts): `agent-endpoint[mcp]` discovery with a trusted-origin check.
- [`explorer/src/PublicAgentExplorer.tsx`](packages/agent-identity/explorer/src/PublicAgentExplorer.tsx): the public ENS agent explorer.
- [`client/startup.ts`](packages/agent-runner/src/client/startup.ts) and [`client/local-tools.ts`](packages/agent-runner/src/client/local-tools.ts): identity verification at startup and the `agent_identity` tool.

**Uniswap**
- [`actions/uniswap.ts`](packages/agent-runner/src/actions/uniswap.ts): the `uniswap_swap` task action, ETH_USDC included.
- [`uniswap-action.ts`](packages/agent-runner/src/uniswap-action.ts): Universal Router execution.
- [`approvals.ts`](packages/agent-runner/src/approvals.ts): Permit2.
- [`src/vendor/uniswap/`](src/vendor/uniswap): routes, quotes and the fee-path encoder.
- [`network.ts`](packages/agent-runner/src/network.ts): capability-specific preflight.
- Feedback: [`FEEDBACK.md`](FEEDBACK.md).

## Agent identity package

[`@p2e/agent-identity`](packages/agent-identity) is the agent identity code shared by this client and the P2E Inferno platform.

- **`@p2e/agent-identity/ens`** ([`ens/src`](packages/agent-identity/ens/src)) is the ENS implementation. It covers:
  - deriving names;
  - checking the ENSv2 Permissioned Resolver and record availability;
  - building ENSIP-26 records;
  - preparing a batched publication, signed but not broadcast;
  - reconciling a persisted transaction;
  - resolving the name and checking wallet association;
  - trusted-origin MCP discovery.

  It takes clients, signers and configuration as arguments, and has no database, scheduler or environment access.
- **`@p2e/agent-identity/explorer`** ([`explorer/src`](packages/agent-identity/explorer/src)) is the public agent explorer. The host injects routing, links and the lookup. It does not load with the ENS entry point, so terminal consumers never load React.

**Role in P2E Inferno.** P2E Inferno consumes the packed tarball:

- its ENS provisioning job calls the publication functions and persists each signed transaction before broadcasting it;
- `/agents/<name>` renders this explorer from its existing `/api/agents/lookup` endpoint.

Database access, publisher coordination and evidence retrieval stay in the platform. That integration lands in the P2E Inferno repository.

Build and pack:

```bash
npm install --legacy-peer-deps
npm pack --workspace @p2e/agent-identity
```

The package [README](packages/agent-identity/README.md) documents every export, the provisioning order, and the explorer props.

## Continuity Track: what is new

**ETHGlobal Agentic Markets (this round):**
- **Client:**
  - the self-custodial conversational client, terminal chat and pairing ceremony;
  - wallet-session MCP with x402 paid from the local wallet;
  - bounded local quest execution and multi-quest sequencing;
  - ENSv2 identity verification and service discovery.
- **Agent identity package:** `@p2e/agent-identity`, the ENS publication, resolution and explorer code extracted from P2E Inferno so the platform and the client share one implementation.
- **Runner (synced to production):**
  - the extracted runner was re-synced with the production runner (69 upstream commits of recovery, payment and verification fixes);
  - structured session errors;
  - an MCP-compatible x402 transport.

**ETHOnline 2026 (previous round):**
- agent registration and owner authorization;
- scoped permissions;
- wallet sessions and x402-paid agent APIs;
- the autonomous runner, with planning, recovery and spend tracking;
- Uniswap execution from the agent wallet;
- The Graph integration and the DG Token Vendor subgraph;
- World AgentKit;
- MCP and headless interfaces.

That work spans commits `89b43b1` through `54129dd`.

**Before ETHOnline (the P2E Inferno product):**
- Daily Quests and transaction verification;
- the xDG economy;
- Uniswap v3 routing, Permit2 and the fee path;
- EAS attestations;
- Unlock memberships;
- identity and abuse controls.

### Running the original infrastructure

```bash
npm run typecheck
npm test
npm run example    # fixture-backed quest flow, no env needed
```

To self-host the extracted gateway, or to use the legacy runner commands (`run`, `work`, `preflight`), see [`.env.gateway.example`](.env.gateway.example). The repository layout:

| Path | Purpose |
| --- | --- |
| [`packages/agent-gateway`](packages/agent-gateway) | Agent-facing HTTP routes, authentication, x402 enforcement, MCP surface, OAuth/headless authorization, World registration |
| [`packages/agent-runner`](packages/agent-runner) | Agent planning, execution, recovery, Uniswap actions, Graph queries, spend tracking, and the self-custodial client (`src/client`) |
| [`packages/agent-contracts`](packages/agent-contracts) | Shared Zod schemas |
| [`packages/agent-identity`](packages/agent-identity) | Agent identity: ENS naming, publication and resolution, and the public explorer |
| [`packages/dg-vendor-subgraph`](packages/dg-vendor-subgraph) | Subgraph indexing DG Token Vendor activity on Base |
| [`src/vendor`](src/vendor) | Infrastructure brought across from P2E Inferno |
| [`src/adapters`](src/adapters) | Interfaces to services that remain in the private application |
| [`examples/minimal-usage`](examples/minimal-usage) | Runnable example with the in-memory quest adapter |
| [`reference`](reference) | Migrations and host-integration code, not compiled |

## Public repo boundary

This repository contains the agent subsystem built for ETHOnline and enough infrastructure to build, test, and understand it without publishing the full P2E Inferno application.

Some integrations are included directly, while private product services are represented through adapters.

### Included implementations

The following code is included in the supported build:

- agent gateway and authentication
- x402 payment flow
- agent runner, planning, recovery, and spend tracking
- Uniswap routing and Permit2 support
- The Graph query client
- DG Token Vendor subgraph
- World AgentBook integration
- Privy identity lookup
- EAS network/schema configuration
- execution lease and run-report infrastructure

Some database-backed functionality requires the migrations under `reference/migrations/` and a configured Postgres/Supabase instance.

### Host-provided services

The following belong to the private P2E Inferno application and are represented by adapters in this repository:

**Quest engine**

`src/adapters/quests.ts`

The public example uses an in-memory implementation. The production version contains the Daily Quest economy, eligibility rules, reward logic, transaction verification, and abuse controls.

**Safe wallet resolution**

`src/adapters/identity.ts`

The production system includes additional wallet-linking checks that prevent one wallet from being lent across multiple P2E accounts. The standalone fixture accepts the linked wallets supplied to it.

**Membership checks**

`src/adapters/membership.ts`

The production implementation checks Unlock Protocol lock ownership. The standalone adapter uses a fixture.

### Reference-only integration code

Some host-level integration is included under [`reference`](reference) for reviewers who want to see how the subsystem connects to P2E Inferno.

This includes database migrations, application wiring, orchestration, and other integration code that is not part of the standalone build.

See [`reference/README.md`](reference/README.md) for details.

## The Graph

The Graph is the agent's live onchain memory layer.

Before planning a supported quest run, the runner queries live blockchain history for the agent wallet from:

* the Uniswap v3 subgraph, for recent swap activity
* the P2E Inferno DG Token Vendor subgraph, for purchases, sales, Light Ups, stage progression, and account totals

These queries are made through The Graph's x402 gateway, so the agent can autonomously pay for the blockchain data it consumes.

The returned history is normalized into structured context, including recent activity and subgraph indexing state, and passed into the agent planner alongside the current quest tasks. The planner can reason over that history while choosing and sequencing safe candidate actions. Graph data does not override quest requirements or safety checks; execution remains bounded by the candidates and constraints produced by the runner.

The same Graph-grounded history is also carried into the run report so the agent can explain the current run in the context of what the wallet has already done onchain.

The live query path is implemented in:

[`packages/agent-runner/src/graph.ts`](packages/agent-runner/src/graph.ts)

The planner consumes that context in:

[`packages/agent-runner/src/planner.ts`](packages/agent-runner/src/planner.ts)

The custom DG Token Vendor subgraph is included in:

[`packages/dg-vendor-subgraph`](packages/dg-vendor-subgraph)

To exercise the live Graph path, configure:

```text
GRAPH_GATEWAY_URL
GRAPH_VENDOR_SUBGRAPH_ID
GRAPH_UNISWAP_SUBGRAPH_ID
```
