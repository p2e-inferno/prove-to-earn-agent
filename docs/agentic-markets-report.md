# ETHGlobal Agentic Markets: implementation report

This report covers the self-custodial Prove to Earn Agent client: what was built, what was verified, and what still depends on backend work in the P2E Inferno app.

## Built

| Area | Where | Notes |
|---|---|---|
| Runner re-sync | `packages/agent-runner/{src,bin}`, `UPSTREAM.md`, `scripts/sync-runner-from-upstream.sh` | Re-synced from upstream base `4011a4fd` plus the recorded uncommitted edits (ETH/USDC capability-specific preflight). Only the dependencies needed were vendored. The re-sync can be repeated with the script. |
| Client config | `src/config.ts` `loadClientConfig`, `.env.example` | Only `AGENT_PRIVATE_KEY` and `OPENROUTER_API_KEY` are required, and the client always runs as a local wallet. The gateway's env moved to `.env.gateway.example`. |
| Session errors | `src/session.ts` | `AgentSessionError {code,status,retryable}` comes from the backend envelope. `invalidate()` and one 401 re-auth are built in. Existing `call()` behaviour is unchanged. |
| MCP + x402 | `src/paid-fetch.ts` `paidRequest`, `src/session.ts` `request`, `src/client/mcp.ts` | One x402 implementation, shared with REST. It keeps the SDK headers and body (JSON-RPC id), the real status and headers, one idempotency key per logical request, the budget, holds on uncertain payments, and the trusted origin. Redirects are refused. |
| Pairing | `src/client/pairing.ts`, `packages/agent-contracts/src/registration-grant.ts` | Grant v2 checks: exact types, domain, chain, wallet, audience, nonce, expiry. The client shows what is being authorized, asks for confirmation, signs locally, then registers. |
| Startup | `src/client/startup.ts` | Tells apart unregistered, not ready, unauthorized, unavailable or misconfigured, and wallet mismatch (never rebinds). Applies the owner's signed policy limits: x402 budget per run, `maxFundingSwapsPerRun`, `maxSlippageBps`, `minNativeReserveRaw` and the action allow-list. Local overrides can only tighten them. Reads the execution chain from the platform. |
| Action allow-list | `src/config.ts` `allowedActions`, `src/candidates.ts` | Locally generated candidates, including prerequisite funding swaps and vendor actions, are checked against the signed action/version list at observation, prerequisite analysis and `executeCandidate()`. An unlisted action is refused with `ACTION_NOT_AUTHORIZED` before it reaches the wallet. |
| ENS | `@p2e/agent-identity/ens`, through the adapter in `src/client/ens.ts` | viem Universal Resolver with CCIP-Read. Checks `toCoinType(executionChainId)` against both the registered and the local wallet. Reads the ENSIP-26 records. `agent-endpoint[mcp]` is used only when its origin is trusted. Builds the profile link. |
| Execution | `src/client/execute.ts` | Runs `preflight()` once (mode `owner_invoked`, ETH/USDC check), then cycles `runOnce`. Maps every `WorkerCycle` outcome. Cancellation is cooperative, at cycle boundaries, and never re-sends a transaction. Owner decisions are sent to the website. |
| Chat | `src/client/{chat,local-tools,redact,cli}.ts` | Tool loop over dynamic MCP tools plus five bounded local tools. There is no signing, transfer or raw-transaction tool. Every message written to the model-bound history is redacted, including user input, so a pasted private key or API key never reaches the model provider. Logs are redacted too. Ctrl+C handling is covered. |

## Verified

- `npm run typecheck` is clean, `npx jest --ci` passes 59 suites and 820 tests, and `npm run example` runs.
- `@p2e/agent-identity` has its own suites:
  - the ENS suites cover coin types, normalization, resolver and record checks, record encoding, signing without broadcasting, reconciliation, resolution and discovery;
  - `provisioning.test.ts` replays the platform's provisioning and recovery scenarios against the package;
  - the explorer suites run in jsdom.
- The packed tarball was installed in standalone projects outside the monorepo. These worked:
  - CommonJS `require`, without React loading for the ENS entry;
  - ESM `import`;
  - TypeScript with `node`, `bundler` and `nodenext` resolution;
  - `ts-node` in CommonJS mode;
  - a Next.js 16.4.6 production build with React 18.2.
- `startup.test.ts` uses the shared backend authorization fixture, parsed with `authorizationPolicyV1Schema`. It shows:
  - all signed limits reach the runner config, including `maxFundingSwapsPerRun: 0`;
  - looser local overrides are tightened to the signed limits, and stricter ones are kept.
- `candidates.test.ts` uses the fixture's signed action list. It shows:
  - an unauthorized quest task becomes an `ACTION_NOT_AUTHORIZED` blocker and is never analysed;
  - an unauthorized prerequisite (`p2e_vendor_buy`) is never offered;
  - `executeCandidate()` refuses an unauthorized action version without calling the wallet;
  - an authorized action still executes.
- `chat.test.ts` shows that a private key or OpenRouter key pasted into chat, with or without the `0x` prefix, never appears in any `chatCompletion` request or in the stored history.
- `mcp.test.ts` runs a real in-process gateway: `McpServer`, `@x402/next` `withX402FromHTTPServer` and `x402HTTPResourceServer` with a stub facilitator, while the real `createLocalWallet` signs. It shows:
  - the SDK accepts 402 → paid → result;
  - one settlement;
  - the same idempotency key and JSON-RPC id on both attempts;
  - no settlement for a failed paid tool;
  - 401 re-auth;
  - budget refusal;
  - `agent_run_*` filtered out;
  - a foreign origin and non-POST requests refused.
- `execute.test.ts` runs the real `AgentWorker.preflight`. It shows that the backend fixture's `executionMode` equals the client's required mode, and that a different mode fails before any `runOnce`.
- Production smoke test with a throwaway key against `https://www.p2einferno.com`: the client gets the structured `AGENT_UNKNOWN` and shows the pairing steps. Against `https://p2einferno.com` (which redirects with a 307), the client refuses before sending credentials and explains the problem.
- Live ENS on mainnet: `p2einferno.eth` resolves through viem 2.56.3. Its resolver is `0x394D8EB4…`. There is no Base address or `agent-endpoint[mcp]` record yet.

## Not verified (no evidence claimed)

- Real pairing, MCP tool calls, x402 settlement, the Uniswap swap, P2E verification, xDG credit, and the agent's own ENS resolution and profile.
- Production `/api/mcp` currently returns 404, and no ETH/USDC quest is available to a local agent yet.
- The signed policy limits and the action allow-list against a real owner authorization. They are tested only with the shared backend fixture.

## Cross-repo blockers (Codex: `codex/agentic-markets-headless`)

1. **Execution mode: resolved at source, not yet validated live.**
   - Migration 260's `BEFORE INSERT` trigger `classify_legacy_registered_agent` used to force `execution_mode='scheduled'` on local registrations, overriding the `'owner_invoked'` inserted by migration 332.
   - Migration 333 (`333_reconcile_local_agent_execution_mode.sql`) replaces the trigger function so it keeps `scheduled` only for local agents without an ENS name. It also moves existing local agents with an ENS name to `owner_invoked`. `local-agent-registration.test.ts` now references `owner_invoked`.
   - The client's `owner_invoked` preflight check is unchanged.
   - Not yet verified: the migration has not been applied to a live database, the backend database test has not been run here, and no live session has returned `owner_invoked`.
2. **Owner decisions for local agents.** Confirm that `AgentExecutionPanel` and `GET/POST /api/agent/v1/agents/:agentId/executions` list and resolve command-less local executions.
3. **Runner alignment.** Send runner edits as diffs against `4011a4fd`. Three local changes need to go back upstream:
   - `session.ts`: structured errors, `invalidate` and `request`;
   - `paid-fetch.ts`: `paidRequest` and the reader split;
   - `config.ts` and `candidates.ts`: the `allowedActions` boundary.
4. **Operator steps:**
   - deploy the branch and migration 332;
   - enable `HEADLESS_AGENT_REGISTRATION_ENABLED` and `HEADLESS_AGENT_MCP_ENABLED`;
   - make the grant audience and `NEXT_PUBLIC_APP_URL` use `https://www.p2einferno.com`, the non-redirecting origin;
   - publish the parent `agent-endpoint[mcp]` record with that origin;
   - configure the ETH/USDC demo quest;
   - fund the demo wallet with ETH and USDC on Base.

## Known limitations

- Owner decisions are resolved on the website. Resolving them from the terminal would need a new agent-authenticated route.
- Execution supports Base (8453) only. Other chains are read-only.
- Cancellation happens between worker cycles. A cycle already running finishes and is checkpointed.
