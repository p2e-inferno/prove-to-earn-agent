# @p2e/agent-identity

Agent identity for P2E Inferno agents. Each agent is a resolver-backed subname of `p2einferno.eth`, for example `ember.p2einferno.eth`. The package covers:

- deriving that name;
- publishing its address and ENSIP-26 records through the ENSv2 Permissioned Resolver;
- resolving and verifying it;
- discovering the platform's MCP endpoint;
- rendering the public agent explorer.

ENS is the protocol behind agent identity today, so it lives in its own entry point. Nothing here touches a database, scheduler or environment variable. Callers inject clients, signers and configuration.

| Entry point | Source | Loads React |
|---|---|---|
| `@p2e/agent-identity/ens` | [`ens/src`](ens/src) | No |
| `@p2e/agent-identity/explorer` | [`explorer/src`](explorer/src) | Yes (peer dependency) |

Peer dependencies: `viem ^2.50.0`, and `react >=18` for the explorer only.

## `@p2e/agent-identity/ens`

Every function that reads takes a viem `PublicClient` (or the methods it needs) connected to **Ethereum mainnet**: ENS records live there whatever chain the agent executes on. The address record uses `toCoinType(executionChainId)` (ENSIP-9/11), so the execution chain is never hardcoded.

### Names

| Export | Signature | Notes |
|---|---|---|
| `AGENT_ENS_PARENT` | `"p2einferno.eth"` | |
| `proposedAgentEnsName` | `(displayName, parentName?) => string` | Trims, turns whitespace into `-` and normalizes (ENSIP-15). Throws `INVALID_AGENT_NAME` if the label is empty or contains a dot. |
| `dnsEncodeName` | `(name) => Hex` | DNS wire format, as the resolver setters expect. |
| `agentProfileUrl` | `(origin, ensName) => string` | `<origin>/agents/<encoded name>` |

### Resolver checks

| Export | Signature | Notes |
|---|---|---|
| `permissionedResolverAbi` | ABI | `setAddress`, `setText`, `multicall`, `getRecordId` |
| `ENS_IDENTITY_CHAIN_ID` | `1` | |
| `verifyResolver` | `({ client, name, resolver }) => Promise<void>` | Throws `ENS_RESOLVER_MISMATCH` unless the name's resolver is `resolver`. |
| `assertNameAvailable` | `({ client, name, resolver }) => Promise<void>` | Throws `ENS_NAME_UNAVAILABLE` if `getRecordId(namehash(name))` is non-zero, so existing records are never overwritten. |

### Publication

Publication is split so the caller can persist a signed transaction **before** anything is broadcast, then reconcile it after a crash.

| Export | Signature | Notes |
|---|---|---|
| `agentCapabilities` | `(permissionCapabilities) => string[]` | `quests.read` → `quest-discovery`, `quests.start` → `quest-execution` |
| `agentIdentityTextRecords` | `({ displayName, executionChainId, capabilities, profileUrl }) => Record<string, string>` | ENSIP-26 `description`, `url`, `agent-context`, `agent-endpoint[web]` |
| `encodeIdentityPublication` | `({ name, wallet, executionChainId, texts }) => Hex` | One `multicall`: `setAddress` for the execution chain's coin type, then one `setText` per record. |
| `prepareIdentityPublication` | `({ client, signer, resolver, publication }) => Promise<SignedPublication>` | Simulates with `eth_call`, prepares and signs. **Never broadcasts.** Returns `{ resolver, serialized, hash }`, where `hash = keccak256(serialized)`. |
| `reconcilePublication` | `({ client, publication, confirmations = 2, timeout = 45_000 }) => Promise<TransactionReceipt>` | Takes the persisted `{ hash, serialized }`. Rebroadcasts the same bytes only if no receipt exists, tolerates "already known", then waits for confirmations. Throws `ENS_PUBLISHER_BUSY` without both values. It never signs anything and ignores the owning agent's lifecycle, so a failed or revoked agent's signed bytes can still be reconciled. |
| `platformMcpEndpoint` | `(origin) => string` | `<origin>/api/mcp` |
| `publishPlatformMcpRecord` | `({ client, signer, resolver, origin, parentName? }) => Promise<Hex>` | Verifies the parent's resolver, writes its `agent-endpoint[mcp]` record and waits for 2 confirmations. |

`signer` is a viem `WalletClient` with an account (`PublicationSigner`). Transactions are signed for mainnet.

### Resolution and verification

| Export | Signature | Notes |
|---|---|---|
| `readAgentEnsRecords` | `({ client, name, executionChainId }) => Promise<AgentEnsRecords>` | Raw `wallet` and `records` (`description`, `url`, `web`, `context`), `coinType`, `identityChainId`, `observedAt`. Each failed read is listed in `failures` instead of discarding the others. Throws only for an invalid name or chain. |
| `verifyPublishedIdentity` | `({ client, name, executionChainId, wallet }) => Promise<AgentEnsRecords>` | Use after a publication confirms. Rethrows an RPC failure. Throws `ENS_WALLET_MISMATCH` if the address differs, and `ENS_METADATA_UNAVAILABLE` if the address, `agent-context` or `agent-endpoint[web]` is missing. |
| `resolveAgentIdentity` | `({ client, ensName, executionChainId, wallets? }) => Promise<AgentIdentity>` | Never throws. `status` is one of:<br>• `pending`: no name yet;<br>• `unresolved`: invalid name, unsupported chain or no address record;<br>• `unavailable`: the address read failed;<br>• `mismatch`: the address differs from any entry of `wallets` (expected address by label);<br>• `verified`: otherwise.<br>Also returns `problems`, parsed `records.context`, and `profileUrl` (only for an http(s) `agent-endpoint[web]`). |
| `discoverMcpEndpoint` | `({ client, parentName?, trustedOrigin? }) => Promise<McpDiscovery>` | Reads the parent's `agent-endpoint[mcp]`. Returns the URL only if it is https (http only on localhost) and on `trustedOrigin`; otherwise `{ url: null, reason }`. Never throws. |

### Errors

`EnsIdentityError` has a `code`, and its `message` is that bare code, so callers can keep matching on `/^ENS_[A-Z_]+$/`.

| Code | Thrown by | P2E Inferno treats it as |
|---|---|---|
| `INVALID_AGENT_NAME` | `proposedAgentEnsName` | rejected input |
| `ENS_RESOLVER_MISMATCH` | `verifyResolver`, `publishPlatformMcpRecord` | terminal |
| `ENS_NAME_UNAVAILABLE` | `assertNameAvailable` | terminal |
| `ENS_WALLET_MISMATCH` | `verifyPublishedIdentity` | terminal |
| `ENS_PUBLISHER_BUSY` | `reconcilePublication` | recoverable |
| `ENS_METADATA_UNAVAILABLE` | `verifyPublishedIdentity` | recoverable |

RPC, receipt and broadcast errors are rethrown unchanged, so they stay distinguishable from these codes.

### Provisioning order

This is the order P2E Inferno uses today. [`ens/tests/provisioning.test.ts`](ens/tests/provisioning.test.ts) replays the platform's recovery scenarios against it. Persistence, nonce coordination, lifecycle checks and retry policy stay with the caller.

1. `verifyResolver` for the agent's name.
2. If a persisted publication reverted, confirm its receipt before replacing it.
3. If nothing is persisted:
   1. run `assertNameAvailable`;
   2. call `reconcilePublication` for every other persisted, unresolved publication, so the publisher never signs a competing nonce;
   3. call `prepareIdentityPublication` with `agentIdentityTextRecords(...)`;
   4. **persist** the returned bytes and hash.
4. `reconcilePublication` for this publication. A `reverted` receipt is kept for review.
5. `verifyPublishedIdentity`, then mark the identity ready.

## `@p2e/agent-identity/explorer`

The public ENS agent explorer: identity, wallet association, execution and identity chains, capabilities, reward evidence, verified transactions, completed quests and open opportunities. It includes lookup, retry and pagination. Evidence links open in a new tab with `rel="noreferrer"`. Evidence is shown as recorded, verified, partially available or unavailable, as the response says.

```tsx
import Link from "next/link";
import { useRouter } from "next/router";
import { PublicAgentExplorer, createAgentLookup } from "@p2e/agent-identity/explorer";
import { NetworkError } from "@/components/ui/network-error";

const lookup = createAgentLookup(); // same-origin GET /api/agents/lookup

export default function AgentExplorerPage() {
  const router = useRouter();
  return (
    <PublicAgentExplorer
      ensName={typeof router.query.ensName === "string" ? router.query.ensName : ""}
      lookup={lookup}
      onSearch={(name) => void router.push(`/agents/${encodeURIComponent(name)}`)}
      Link={Link}
      ErrorNotice={NetworkError}
    />
  );
}
```

| Prop | Type | Default |
|---|---|---|
| `ensName` | `string` | `""` (nothing is looked up) |
| `lookup` | `(ensName, offset) => Promise<PublicAgentProfile>` | required |
| `onSearch` | `(ensName) => void` | required; called with the trimmed name |
| `Link` | component taking `{ href, className, children }` | plain `<a>` |
| `ErrorNotice` | component taking `{ error, isRetrying, onRetry }` | minimal notice with a retry button |
| `Description` | component taking `{ content }`, including null or undefined | escaped plain text; inject the host's sanitized rich-text component to preserve formatting |
| `Address` | component taking `{ address, href?, full?, label? }` | plain address/link; inject the host copyable-address component |
| `brand` | `ReactNode` | platform name; inject the host logo |
| `getAddressUrl` | `(address, chainId) => string or null` | optional host explorer URL resolver; no wallet link when omitted |
| `homeHref` / `workspaceHref` | `string` | `"/"` / `"/lobby/agents"` |

- **Lookup helper.** `createAgentLookup({ baseUrl?, fetch? })` calls `GET <baseUrl>/api/agents/lookup?name=<ensName>&offset=<offset>`. On a non-2xx answer it throws `AgentLookupError { status, code }`, where `code` is the response's `error` field, for example `RATE_LIMITED`.
- **Completed quests.** Optional `questAddress` identifies the completion contract verified by the host. Older responses without it remain supported; internal run IDs are not shown.
- **Response type.** `PublicAgentProfile` and its parts are the public response of that endpoint. Building the response stays in the platform.
- **Styling.** The component uses Tailwind classes. Add `./node_modules/@p2e/agent-identity/dist/**/*.js` to the host's Tailwind `content` so they are generated.
- **Presentation.** Transactions, Rewards, Quests and Details tabs use responsive layouts and keyboard navigation. Summary values cover only the current results. Platform quests are public configuration, not an eligibility assessment. Rewards include actual credited task rewards and quest completion bonuses, with direct attestation and transaction links. Optional `rewardTotals` provides the server-calculated breakdown; completed quests and platform quests expose optional `completionBonusXdg` amounts.
- **Page setup.** Page metadata and app-provider settings belong to the host page.

## Build and distribution

The package compiles to CommonJS with TypeScript declarations in `dist/`. `exports` declares both entry points, and `typesVersions` covers TypeScript's `node` module resolution. It works from:

- Next.js;
- Jest;
- `ts-node` in CommonJS mode;
- native ESM `import`.

From the repository root:

```bash
npm install --legacy-peer-deps
npm pack --workspace @p2e/agent-identity   # prepack runs the build
```

This writes `p2e-agent-identity-<version>.tgz`. Install it in a consumer with `npm install ./p2e-agent-identity-<version>.tgz`. To build without packing, run `npm run build --workspace @p2e/agent-identity`.

Tests run with the repository suite (`npx jest packages/agent-identity`). Inside this monorepo, TypeScript and Jest map the entry points to source.
