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
| Startup | `src/client/startup.ts` | Tells apart unregistered, not ready, unauthorized, unavailable or misconfigured, and wallet mismatch (never rebinds). Applies the owner's x402 budget. Reads the execution chain from the platform. |
| ENS | `src/client/ens.ts` | viem Universal Resolver with CCIP-Read. Checks `toCoinType(executionChainId)` against both the registered and the local wallet. Reads the ENSIP-26 records. `agent-endpoint[mcp]` is used only when its origin is trusted. Builds the profile link. |
| Execution | `src/client/execute.ts` | Runs `preflight()` once (mode `owner_invoked`, ETH/USDC check), then cycles `runOnce`. Maps every `WorkerCycle` outcome. Cancellation is cooperative, at cycle boundaries, and never re-sends a transaction. Owner decisions are sent to the website. |
| Chat | `src/client/{chat,local-tools,redact,cli}.ts` | Tool loop over dynamic MCP tools plus five bounded local tools. There is no signing, transfer or raw-transaction tool. Keys and tokens are redacted from model input and logs. Ctrl+C handling is covered. |

## Verified

- `npm run typecheck` is clean, and `npx jest --ci` passes 51 suites and 749 tests.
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

## Cross-repo blockers (Codex: `codex/agentic-markets-headless`)

1. **Execution mode is overridden.**
   - Migration 260's `BEFORE INSERT` trigger `classify_legacy_registered_agent` sets `execution_mode='scheduled'` whenever `provider_account_name IS NULL AND agent_wallet IS NOT NULL`. That overrides the `'owner_invoked'` inserted by migration 332's `register_agent`, so sessions would contradict the fixture.
   - Ask: have 332 replace the trigger function so it skips grant-v2 local registrations, and assert the mode in `local-agent-registration.test.ts`.
   - Until this is fixed, the client's preflight fails with a clear message. The check is not loosened.
2. **Owner decisions for local agents.** Confirm that `AgentExecutionPanel` and `GET/POST /api/agent/v1/agents/:agentId/executions` list and resolve command-less local executions.
3. **Runner alignment.** Send runner edits as diffs against `4011a4fd`. Two local changes need to go back upstream: `session.ts` (structured errors, `invalidate`, `request`) and `paid-fetch.ts` (`paidRequest` and the reader split).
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
