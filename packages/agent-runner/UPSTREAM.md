# Agent Runner upstream sync point

`packages/agent-runner/{src,bin}` is extracted from the production P2E Inferno runner. A re-sync never touches `src/client/`, which is reserved for code that exists only in this repository.

## Current sync

| | |
|---|---|
| Upstream repository | P2E Inferno app (private) |
| Upstream branch | `codex/agentic-markets-headless` |
| Base commit | `4011a4fd51f24d554fdc7b7b5594feb826121836` |
| Synced on | 2026-12-03 |
| Previous sync | private commit `430d7753` (see repo commit `9a27e5f`) |

The 69 runner commits since `430d7753` are included. These are the ones that matter most for local quests:
- End-to-end Base mainnet run fixes.
- Crash-safe transaction and x402 recovery.
- Each logical x402 payment is counted once.
- Redirected gateway calls are refused.
- Durable finalization and claim fixes.

### Uncommitted upstream changes included

At sync time the upstream worktree had uncommitted runner edits. They make the local-wallet preflight capability-specific: for ETH/USDC-only quests it no longer depends on UP or the DG Vendor. Those edits are included and kept as [`upstream/codex-uncommitted-4011a4fd.patch`](upstream/codex-uncommitted-4011a4fd.patch). The sha256 of each upstream file at sync time:

```
98baa5fd24268520601823e38746fb17de0259a53f686f2c86af1f9b1b694bf9  src/actions/uniswap.ts
8996a819525982b99d801dcd0009c74268cecf6384c9bb0a2ca4b9834e28eb51  src/balances.ts
e82c89576270fe4ca9c267ff66231bfa4ddf661020973a4d939bb7a5f61002d9  src/candidates.ts
dbb1d90b23fc13219623be2c49f5c18d77acfcfb20b54df5c65dda59a4258bf9  src/network.test.ts
b3cceb59b44b56081b4ab424b225996c38286bcb50bd1e5d36ed5fe7e27c14fe  src/network.ts
63bf0e7d5e6bf4a58d80dad7100da6bd2ed8569069ff1d740983ecea0064735b  src/run.ts
246de0304e685df29b2001a00e939f8e7c2b5960657f65d9365280fbeba3838f  src/worker.ts
```

(The hashes are of the upstream source before the import rewrite below.)

## How to reproduce

```bash
scripts/sync-runner-from-upstream.sh /path/to/p2einferno-app
```

The script copies `src/` and `bin/` and rewrites host imports to `@vendor/*`. The rewrite table is in the script and matches the original extraction in commit `7e7b61a`.

## Other files synced with the runner

- **Vendored helpers** in `src/vendor/`, needed by the newer runner and copied from upstream `lib/` with the same import rewrite:
  - `with-timeout.ts`
  - `graph-client.ts`
  - `attestation-error-codes.ts`
  - `dg-vendor-sell-limits.ts`
  - `blockchain/{vendor-constants,vendor-types,static-json-rpc-provider}.ts`
  - `rebalancing/{plan,snapshot,quote,test-fixtures}.ts`
- **Gateway files the runner imports**, copied as-is: `packages/agent-gateway/src/codes.ts` and `packages/agent-gateway/src/payments/pricing.ts`. The rest of the extracted gateway is deliberately not synced.
- **Root `tsconfig.json`** moved from `lib`/`target` ES2021 to ES2022 (`Error` `cause`). The runner tsconfig gained the `@vendor/*` and `@adapters/*` aliases.

Hosted-only runner features came along unchanged: Vendor stage upgrades and UP rotation/rebalancing.

## Local divergences

Changes made here on top of the sync point. Re-apply them after a re-sync, or better, land them upstream first:

1. `src/session.ts`: structured `AgentSessionError` (backend `code`, `status`, `retryable`) instead of generic malformed-response errors, plus `invalidate()` for a single re-authentication after a 401. A reply without the gateway's error envelope is `GATEWAY_UNAVAILABLE` (5xx) or `GATEWAY_UNEXPECTED_RESPONSE` (anything else), never a session refusal.
2. `src/paid-fetch.ts`: the 402 negotiation is split from response reading, and `paidRequest()` returns the raw HTTP `Response`. `AgentSession.request()` uses it for the MCP Streamable HTTP transport. `paidFetch()` behaves exactly as before.
3. `src/config.ts`, `src/candidates.ts`: optional `allowedActions` (the owner's signed action/version allow-list). When it is set, candidate observation, prerequisite analysis and `executeCandidate()` refuse any action it does not list, with `ACTION_NOT_AUTHORIZED`. When it is unset, behaviour is unchanged.
4. `src/actions/uniswap.ts`: exports its pair-to-asset mapping and asset decimals (`swapAssets`, `swapAssetDecimals`) so the terminal client can describe swap tasks in token units without a second copy of that table.
5. `src/vendor/uniswap/constants.ts`: `FEE_CONFIG` is mutable and `configureSwapFee()` sets it, so the terminal client can use the swap fee the platform publishes in `agent_get_config` instead of host env. Hosted runs still read the env.
6. `src/worker.ts`, `src/run.ts`: optional display hooks so the terminal client can show steps while a run executes. `onActionTimeline` in `WorkerOptions` gets the action timeline after each saved checkpoint. `onTaskSettling` and `onTaskSettled` in `WorkerOptions` and `RunOptions` are called when a task's verification and reward claim start, and with its outcome once they end. All three are display-only: the worker ignores a throw from any of them, and when they are unset behaviour is unchanged.
7. `src/worker.ts`: a `waiting` cycle carries the execution `status` and `retryAt` (the lease's `next_retry_at`) that the gateway already returns, so the terminal client can tell a scheduled retry from a pending owner decision. Nothing reads them inside the runner.

Coordinate any later runner change with the upstream maintainer as an explicit diff against this sync point.
