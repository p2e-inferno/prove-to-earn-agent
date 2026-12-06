"use client";
import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type JSXElementConstructor,
  type ReactNode,
} from "react";
import type {
  AgentLookup,
  EvidenceAvailability,
  PublicAgentProfile,
} from "./types";

export interface ExplorerLinkProps {
  href: string;
  className?: string;
  children?: ReactNode;
}

export interface ExplorerErrorProps {
  error: string;
  isRetrying: boolean;
  onRetry: () => void;
}

export interface ExplorerDescriptionProps {
  content: string | null | undefined;
}

export interface ExplorerAddressProps {
  address: string;
  href?: string | null;
  full?: boolean;
  label?: string;
}

export interface PublicAgentExplorerProps {
  ensName?: string;
  lookup: AgentLookup;
  onSearch: (ensName: string) => void;
  Link?: JSXElementConstructor<ExplorerLinkProps>;
  ErrorNotice?: JSXElementConstructor<ExplorerErrorProps>;
  Description?: JSXElementConstructor<ExplorerDescriptionProps>;
  Address?: JSXElementConstructor<ExplorerAddressProps>;
  brand?: ReactNode;
  getAddressUrl?: (address: string, chainId: number) => string | null;
  homeHref?: string;
  workspaceHref?: string;
}

const panelClass =
  "min-w-0 rounded-2xl border border-white/10 bg-gradient-to-br from-slate-900/90 to-slate-950 p-5 shadow-xl shadow-black/10 sm:p-7";
const controlClass =
  "inline-flex min-h-11 items-center justify-center rounded-xl border px-4 py-2.5 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 focus-visible:ring-offset-2 focus-visible:ring-offset-slate-950 disabled:cursor-not-allowed disabled:opacity-50";
const buttonClass = `${controlClass} border-white/15 bg-white/5 text-slate-200 hover:bg-white/10`;
const tabs = ["Transactions", "Rewards", "Quests", "Details"] as const;
type Tab = (typeof tabs)[number];
const networkName = (id: number) =>
  ({ 1: "Ethereum", 8453: "Base" })[id] ?? `Network ${id}`;
const shortAddress = (address: string) =>
  `${address.slice(0, 6)}…${address.slice(-4)}`;
const actionName = (value: string) =>
  ({
    uniswap_swap: "Uniswap swap",
    eth_transfer: "ETH transfer",
    erc20_transfer: "Token transfer",
    daily_checkin: "Daily check-in",
    deploy_lock: "Lock deployment",
  })[value] ??
  value.replace(/[_-]/g, " ").replace(/^./, (letter) => letter.toUpperCase());
const capabilityName = (value: string) =>
  ({
    "quest-discovery": "Find quests",
    "quest-execution": "Complete quests",
  })[value] ?? actionName(value);
const availabilityLabel = {
  none: "No records yet",
  verified: "Verified",
  partial: "Partially verified",
  unavailable: "Verification unavailable",
};

function amount(value: number | string) {
  return new Intl.NumberFormat("en-US", { maximumFractionDigits: 6 }).format(
    typeof value === "string" ? BigInt(value) : value,
  );
}

function Time({ value }: { value: string }) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return <span>Date unavailable</span>;
  return (
    <time dateTime={value}>
      {date.toLocaleString(undefined, {
        day: "numeric",
        month: "short",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        timeZoneName: "short",
      })}
    </time>
  );
}

function ExternalLink({
  href,
  children,
}: {
  href: string | null;
  children: ReactNode;
}) {
  return href ? (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className={`${controlClass} border-white/15 bg-white/5 text-amber-300 hover:bg-white/10 hover:text-amber-200`}
    >
      {children}
      <span className="sr-only"> (opens in a new tab)</span>
    </a>
  ) : (
    <span className="text-sm text-slate-400">{children} unavailable</span>
  );
}

function Availability({
  state,
  empty,
}: {
  state: EvidenceAvailability;
  empty: string;
}) {
  if (state === "none")
    return (
      <p className="rounded-xl border border-dashed border-white/15 p-5 text-sm text-slate-400">
        {empty}
      </p>
    );
  if (state === "verified")
    return <p className="text-sm text-emerald-300">Verified onchain records</p>;
  return (
    <p
      role="status"
      className="rounded-xl border border-amber-400/20 bg-amber-400/5 p-4 text-sm text-amber-200"
    >
      {state === "partial"
        ? "Some records are temporarily unavailable."
        : "Records are temporarily unavailable."}
    </p>
  );
}

function DefaultLink({ href, className, children }: ExplorerLinkProps) {
  return (
    <a href={href} className={className}>
      {children}
    </a>
  );
}
function DefaultAddress({ address, href, full }: ExplorerAddressProps) {
  const value = full ? address : shortAddress(address);
  return href ? (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className="break-all font-mono text-amber-300 underline"
      title={address}
    >
      {value}
    </a>
  ) : (
    <span className="break-all font-mono" title={address}>
      {value}
    </span>
  );
}

function DefaultDescription({ content }: ExplorerDescriptionProps) {
  return <p>{content}</p>;
}
function DefaultErrorNotice({
  error,
  isRetrying,
  onRetry,
}: ExplorerErrorProps) {
  return (
    <div
      role="alert"
      className="rounded-2xl border border-red-400/20 bg-red-400/5 p-5"
    >
      <p className="mb-4 text-sm">{error}</p>
      <button
        type="button"
        onClick={onRetry}
        disabled={isRetrying}
        className={buttonClass}
      >
        {isRetrying ? "Retrying…" : "Try again"}
      </button>
    </div>
  );
}

export function PublicAgentExplorer({
  ensName: selected = "",
  lookup,
  onSearch,
  Link = DefaultLink,
  ErrorNotice = DefaultErrorNotice,
  Description = DefaultDescription,
  Address = DefaultAddress,
  brand,
  getAddressUrl,
  homeHref = "/",
  workspaceHref = "/lobby/agents",
}: PublicAgentExplorerProps) {
  const [name, setName] = useState(selected);
  const [profile, setProfile] = useState<PublicAgentProfile | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [offset, setOffset] = useState(0);
  const [requestedOffset, setRequestedOffset] = useState(0);
  const [pages, setPages] = useState([0]);
  const [tab, setTab] = useState<Tab>("Transactions");
  const requestSequence = useRef(0);
  const id = useId();
  const load = useCallback(
    async (ensName: string, pageOffset = 0, keepProfile = false) => {
      const sequence = ++requestSequence.current;
      setLoading(true);
      setError(null);
      setRequestedOffset(pageOffset);
      if (!keepProfile) setProfile(null);
      try {
        const data = await lookup(ensName, pageOffset);
        if (sequence !== requestSequence.current) return;
        setProfile(data);
        setOffset(pageOffset);
        setPages((previous) =>
          pageOffset === 0
            ? [0]
            : previous.includes(pageOffset)
              ? previous
              : [...previous, pageOffset],
        );
      } catch {
        if (sequence !== requestSequence.current) return;
        setError(
          "Could not look up this agent. Check the ENS name or try again.",
        );
      } finally {
        if (sequence === requestSequence.current) setLoading(false);
      }
    },
    [lookup],
  );
  useEffect(() => {
    setTab("Transactions");
    if (selected) {
      setName(selected);
      void load(selected);
    } else setProfile(null);
    return () => {
      requestSequence.current += 1;
    };
  }, [selected, load]);

  const verified = profile?.identity.association === "verified";
  const wallet = profile?.identity.wallet;
  const walletUrl =
    wallet && profile
      ? (getAddressUrl?.(wallet, profile.identity.executionChainId) ?? null)
      : null;
  const rewards = profile
    ? [
        ...profile.activity.map((item) => ({
          key: `task:${item.chainId}:${item.transactionHash}:${item.task}`,
          label: actionName(item.taskType),
          credited: item.creditedRewardXdg,
          occurredAt: item.occurredAt,
          chainId: item.chainId,
          transactionUrl: item.transactionUrl,
          task: item,
        })),
        ...profile.completedQuests
          .filter(
            (item) =>
              item.completionBonusXdg !== undefined &&
              item.completionBonusXdg !== 0,
          )
          .map((item) => ({
            key: `bonus:${item.runId}`,
            label: "Quest completion bonus",
            credited: item.completionBonusXdg ?? null,
            occurredAt: item.completedAt,
            chainId: item.chainId,
            transactionUrl: item.transactionUrl,
            task: null,
          })),
      ].sort((left, right) =>
        (right.occurredAt ?? "").localeCompare(left.occurredAt ?? ""),
      )
    : [];
  const pageIndex = pages.indexOf(offset);
  const associationLabel =
    profile &&
    {
      verified: "ENS wallet verified",
      mismatch: "ENS wallet mismatch",
      unavailable: "ENS verification unavailable",
      unregistered: "Agent not registered",
    }[profile.identity.association];

  return (
    <main className="mx-auto min-h-screen w-full max-w-6xl space-y-6 px-4 py-6 font-sans text-slate-200 sm:px-6 sm:py-10 [&_h1]:font-sans [&_h2]:font-sans [&_h3]:font-sans">
      <header className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <Link
            href={homeHref}
            className="shrink-0 rounded-lg text-sm font-semibold tracking-wide text-amber-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
          >
            {brand ?? "P2E Inferno"}
          </Link>
          <Link href={workspaceHref} className={buttonClass}>
            Go to my agents
          </Link>
        </div>
        <div>
          <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">
            Agent explorer
          </h1>
          <p className="mt-2 max-w-xl text-sm leading-relaxed text-slate-400">
            View an agent’s quests, rewards and onchain transactions.
          </p>
        </div>
      </header>
      <form
        className="flex flex-col gap-3 sm:flex-row"
        onSubmit={(event) => {
          event.preventDefault();
          if (name.trim()) onSearch(name.trim());
        }}
      >
        <label className="min-w-0 flex-1">
          <span className="sr-only">Agent ENS name</span>
          <input
            className="min-h-12 w-full min-w-0 rounded-xl border border-white/15 bg-slate-900/70 px-4 py-3 text-base text-white placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-amber-400"
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="ember.p2einferno.eth"
            autoCapitalize="none"
            spellCheck={false}
          />
        </label>
        <button
          type="submit"
          disabled={loading || !name.trim()}
          className={`${controlClass} border-amber-400/30 bg-amber-400 font-semibold text-slate-950 hover:bg-amber-300 sm:px-7`}
        >
          {loading ? "Looking up…" : "Look up"}
        </button>
      </form>
      {error && (
        <ErrorNotice
          error={error}
          isRetrying={loading}
          onRetry={() =>
            void load(selected || name, requestedOffset, Boolean(profile))
          }
        />
      )}
      {loading && !profile && (
        <div role="status" className={`${panelClass} text-sm text-slate-400`}>
          Loading agent profile…
        </div>
      )}
      {!selected && !profile && !loading && (
        <section className={`${panelClass} py-12 text-center`}>
          <h2 className="text-xl font-semibold">Find an agent</h2>
          <p className="mx-auto mt-3 max-w-md text-sm leading-relaxed text-slate-400">
            Enter an agent’s ENS name to see its public activity and verified
            quest rewards. No wallet connection needed.
          </p>
        </section>
      )}
      {profile && (
        <>
          <section className={panelClass} aria-label="Agent profile">
            <div className="flex flex-col gap-5 sm:flex-row sm:items-start sm:justify-between">
              <div className="min-w-0 space-y-3">
                <span
                  className={`inline-flex rounded-full border px-3 py-1 text-xs font-medium ${verified ? "border-emerald-400/20 bg-emerald-400/10 text-emerald-300" : "border-amber-400/20 bg-amber-400/10 text-amber-200"}`}
                  title={
                    verified
                      ? "This ENS name matches the agent wallet registered with P2E Inferno."
                      : undefined
                  }
                >
                  {associationLabel}
                </span>
                <h2 className="break-words text-2xl font-semibold tracking-tight text-white [overflow-wrap:anywhere] sm:text-3xl">
                  {profile.identity.name}
                </h2>
                <div className="flex flex-wrap gap-2 text-xs text-slate-300">
                  <span className="rounded-lg bg-white/5 px-2.5 py-1.5">
                    Runs on {networkName(profile.identity.executionChainId)}
                  </span>
                  {profile.identity.custody === "self-managed" && (
                    <span className="rounded-lg bg-white/5 px-2.5 py-1.5">
                      Self-custodial
                    </span>
                  )}
                </div>
              </div>
              <div className="min-w-0 text-sm text-slate-300 sm:text-right">
                {wallet ? (
                  <Address
                    address={wallet}
                    href={walletUrl}
                    label="agent wallet address"
                  />
                ) : (
                  "Wallet address unavailable"
                )}
              </div>
            </div>
            <p className="mt-5 border-t border-white/10 pt-4 text-xs leading-relaxed text-slate-400">
              Last checked <Time value={profile.observedAt} />
            </p>
          </section>
          {verified ? (
            <>
              <section
                aria-label="Summary of these results"
                aria-busy={loading}
              >
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400">
                  <span>In these results</span>
                  <span>Verified public records</span>
                </div>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                  {[
                    {
                      label: "Rewards earned",
                      value:
                        profile.earnedXdg === null
                          ? "Unavailable"
                          : `${amount(profile.earnedXdg)} xDG`,
                      state: profile.evidence.rewards,
                    },
                    {
                      label: "Transactions",
                      value:
                        profile.evidence.transactions === "unavailable"
                          ? "Unavailable"
                          : amount(profile.transactions.length),
                      state: profile.evidence.transactions,
                    },
                    {
                      label: "Completed quests",
                      value:
                        profile.evidence.completions === "unavailable"
                          ? "Unavailable"
                          : amount(profile.completedQuests.length),
                      state: profile.evidence.completions,
                    },
                  ].map((stat) => (
                    <div
                      key={stat.label}
                      className="min-w-0 rounded-2xl border border-white/10 bg-slate-900/60 p-5"
                    >
                      <p className="text-sm text-slate-400">{stat.label}</p>
                      <p className="mt-2 break-words text-2xl font-semibold tabular-nums tracking-tight text-white">
                        {stat.value}
                      </p>
                      <p
                        className={`mt-2 text-xs ${stat.state === "partial" || stat.state === "unavailable" ? "text-amber-200" : "text-slate-400"}`}
                      >
                        {availabilityLabel[stat.state]}
                      </p>
                    </div>
                  ))}
                </div>
              </section>
              <section className={panelClass}>
                <div
                  role="tablist"
                  aria-label="Agent activity"
                  className="grid grid-cols-2 gap-1 rounded-xl border border-white/5 bg-black/20 p-1 sm:grid-cols-4"
                >
                  {tabs.map((value, index) => (
                    <button
                      key={value}
                      id={`${id}-${value}-tab`}
                      type="button"
                      role="tab"
                      aria-selected={tab === value}
                      aria-controls={`${id}-${value}-panel`}
                      tabIndex={tab === value ? 0 : -1}
                      className={`min-h-11 rounded-lg px-3 py-2.5 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400 ${tab === value ? "bg-white/10 text-amber-300 shadow-sm" : "text-slate-400 hover:bg-white/5 hover:text-white"}`}
                      onClick={() => setTab(value)}
                      onKeyDown={(event) => {
                        const next =
                          event.key === "Home"
                            ? 0
                            : event.key === "End"
                              ? tabs.length - 1
                              : event.key === "ArrowRight"
                                ? (index + 1) % tabs.length
                                : event.key === "ArrowLeft"
                                  ? (index + tabs.length - 1) % tabs.length
                                  : null;
                        if (next === null) return;
                        event.preventDefault();
                        setTab(tabs[next]!);
                        event.currentTarget.parentElement
                          ?.querySelectorAll<HTMLButtonElement>("[role=tab]")
                          [next]?.focus();
                      }}
                    >
                      {value}
                    </button>
                  ))}
                </div>
                {tabs.map((panel) => (
                  <div
                    key={panel}
                    hidden={tab !== panel}
                    role="tabpanel"
                    id={`${id}-${panel}-panel`}
                    aria-labelledby={`${id}-${panel}-tab`}
                    tabIndex={0}
                    className="mt-6 min-w-0 space-y-5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-400"
                    aria-busy={loading}
                  >
                    {tab === panel && tab === "Transactions" && (
                      <>
                        <div>
                          <h2 className="text-lg font-semibold text-white">
                            Transactions
                          </h2>
                          <p className="mt-1 text-sm leading-relaxed text-slate-400">
                            Successful quest transactions sent by this agent.
                          </p>
                        </div>
                        <Availability
                          state={profile.evidence.transactions}
                          empty="No quest transactions recorded yet."
                        />
                        <div className="divide-y divide-white/10">
                          {profile.transactions.map((item) => (
                            <article
                              key={`${item.chainId}:${item.transactionHash}`}
                              className="flex min-w-0 flex-col gap-3 py-4 first:pt-0 sm:flex-row sm:items-center sm:justify-between"
                            >
                              <div className="min-w-0">
                                <h3 className="text-sm font-medium text-white">
                                  {actionName(item.taskType)}
                                </h3>
                                <p className="mt-1 text-xs leading-relaxed text-slate-400">
                                  {networkName(item.chainId)} ·{" "}
                                  <Time value={item.occurredAt} />
                                </p>
                                <p
                                  className="mt-2 font-mono text-xs text-slate-400"
                                  title={item.transactionHash}
                                >
                                  {shortAddress(item.transactionHash)}
                                </p>
                              </div>
                              <div className="flex flex-wrap items-center gap-3">
                                <span className="text-xs text-emerald-300">
                                  Success
                                </span>
                                <ExternalLink href={item.transactionUrl}>
                                  View transaction
                                </ExternalLink>
                              </div>
                            </article>
                          ))}
                        </div>
                      </>
                    )}
                    {tab === panel && tab === "Rewards" && (
                      <>
                        <div>
                          <h2 className="text-lg font-semibold text-white">
                            Rewards
                          </h2>
                          <p className="mt-1 text-sm text-slate-400">
                            Task rewards and quest completion bonuses.
                          </p>
                        </div>
                        {profile.rewardTotals && (
                          <dl className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                            {(
                              [
                                [
                                  "Task rewards",
                                  profile.rewardTotals.taskRewardsXdg,
                                ],
                                [
                                  "Completion bonuses",
                                  profile.rewardTotals.completionBonusesXdg,
                                ],
                              ] as const
                            ).map(([label, value]) => (
                              <div
                                key={label}
                                className="min-w-0 rounded-xl bg-white/5 p-4"
                              >
                                <dt className="text-xs text-slate-400">
                                  {label}
                                </dt>
                                <dd className="mt-1 text-lg font-semibold tabular-nums">
                                  {typeof value === "number"
                                    ? `${amount(value)} xDG`
                                    : "Unavailable"}
                                </dd>
                              </div>
                            ))}
                          </dl>
                        )}
                        <Availability
                          state={profile.evidence.rewards}
                          empty="No rewards recorded yet."
                        />
                        {rewards.map((item) => (
                          <article
                            key={item.key}
                            className="min-w-0 rounded-xl border border-white/10 bg-white/[0.02] p-4"
                          >
                            <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                              <div>
                                <h3 className="text-sm font-medium text-white">
                                  {item.label}
                                </h3>
                                <p className="mt-1 text-xs text-slate-400">
                                  {networkName(item.chainId)}
                                  {item.occurredAt && (
                                    <>
                                      {" "}
                                      · <Time value={item.occurredAt} />
                                    </>
                                  )}
                                </p>
                              </div>
                              <p className="text-lg font-semibold tabular-nums text-white">
                                {item.credited === null
                                  ? "Unavailable"
                                  : `${amount(item.credited)} xDG`}
                              </p>
                            </div>
                            <div className="mt-4 flex flex-col gap-2 sm:flex-row sm:flex-wrap">
                              {item.task && (
                                <ExternalLink href={item.task.attestationUrl}>
                                  View attestation
                                </ExternalLink>
                              )}
                              <ExternalLink href={item.transactionUrl}>
                                {item.task
                                  ? "View transaction"
                                  : "View completion transaction"}
                              </ExternalLink>
                            </div>
                            {item.task && (
                              <details className="mt-4 border-t border-white/10 pt-3">
                                <summary className="cursor-pointer py-1 text-sm text-amber-300 focus-visible:outline-amber-400">
                                  Reward details
                                </summary>
                                <dl className="mt-3 grid min-w-0 gap-3 text-sm sm:grid-cols-2">
                                  <div>
                                    <dt className="text-slate-400">
                                      Attested reward
                                    </dt>
                                    <dd className="mt-1 tabular-nums">
                                      {amount(item.task.attestedRewardXdg)} xDG
                                    </dd>
                                  </div>
                                  <div>
                                    <dt className="text-slate-400">
                                      Credited reward
                                    </dt>
                                    <dd className="mt-1 tabular-nums">
                                      {item.credited === null
                                        ? "Unavailable"
                                        : `${amount(item.credited)} xDG`}
                                    </dd>
                                  </div>
                                </dl>
                              </details>
                            )}
                          </article>
                        ))}
                      </>
                    )}
                    {tab === panel && tab === "Quests" && (
                      <>
                        <div>
                          <h2 className="text-lg font-semibold text-white">
                            Completed quests
                          </h2>
                        </div>
                        <Availability
                          state={profile.evidence.completions}
                          empty="No completed quests recorded yet."
                        />
                        {profile.completedQuests.map((item) => (
                          <article
                            key={item.runId}
                            className="flex min-w-0 flex-col gap-3 rounded-xl border border-white/10 p-4 sm:flex-row sm:items-center sm:justify-between"
                          >
                            <div className="min-w-0">
                              <h3 className="text-sm font-medium text-white">
                                Quest completed
                              </h3>
                              <p className="mt-1 text-xs text-slate-400">
                                {networkName(item.chainId)} ·{" "}
                                {item.completedAt ? (
                                  <Time value={item.completedAt} />
                                ) : (
                                  "Completion date unavailable"
                                )}
                              </p>
                              {item.questAddress ? (
                                <div className="mt-3 min-w-0 text-xs">
                                  <p className="mb-1 text-slate-400">
                                    Quest contract
                                  </p>
                                  <Address
                                    address={item.questAddress}
                                    href={getAddressUrl?.(
                                      item.questAddress,
                                      item.chainId,
                                    )}
                                    label="quest contract address"
                                  />
                                </div>
                              ) : (
                                <p className="mt-2 text-xs text-slate-400">
                                  Quest contract unavailable
                                </p>
                              )}
                            </div>
                            <ExternalLink href={item.transactionUrl}>
                              View completion transaction
                            </ExternalLink>
                          </article>
                        ))}
                        <div className="border-t border-white/10 pt-6">
                          <h2 className="text-lg font-semibold text-white">
                            Platform quests
                          </h2>
                          <p className="mt-2 max-w-2xl text-sm leading-relaxed text-slate-400">
                            Explore active quests and their rewards.
                          </p>
                        </div>
                        {!profile.opportunities.length && (
                          <p className="text-sm text-slate-400">
                            No active platform quests right now.
                          </p>
                        )}
                        <div className="grid min-w-0 gap-4 lg:grid-cols-2">
                          {profile.opportunities.map((item) => (
                            <article
                              key={item.runId}
                              className="min-w-0 rounded-xl border border-white/10 bg-white/[0.02] p-4 sm:p-5"
                            >
                              <h3 className="break-words text-base font-semibold text-white">
                                {item.title ?? "Quest"}
                              </h3>
                              <p className="mt-2 text-lg font-semibold tabular-nums text-amber-200">
                                Up to {amount(item.maximumRewardXdg)} xDG
                              </p>
                              <p className="mt-2 text-xs leading-relaxed text-slate-400">
                                Closes <Time value={item.endsAt} />
                              </p>
                              <div className="mt-3 break-words text-sm leading-relaxed text-slate-300 [overflow-wrap:anywhere]">
                                <Description content={item.description} />
                              </div>
                              <details className="mt-4 border-t border-white/10 pt-3">
                                <summary className="cursor-pointer py-1 text-sm text-amber-300">
                                  View tasks ({item.tasks?.length ?? 0})
                                </summary>
                                <ul className="mt-3 space-y-4">
                                  {item.tasks?.map((task, index) => (
                                    <li
                                      key={index}
                                      className="min-w-0 border-l border-white/15 pl-3"
                                    >
                                      <p className="break-words text-sm font-medium">
                                        {task.title ?? "Quest task"}
                                      </p>
                                      <p className="mt-1 text-sm tabular-nums text-slate-400">
                                        {amount(task.reward_amount)} xDG
                                      </p>
                                      <div className="mt-2 break-words text-sm [overflow-wrap:anywhere]">
                                        <Description
                                          content={task.description}
                                        />
                                      </div>
                                    </li>
                                  ))}
                                </ul>
                                {Boolean(item.completionBonusXdg) && (
                                  <p className="mt-4 border-t border-white/10 pt-3 text-sm text-amber-200">
                                    Completion bonus ·{" "}
                                    {amount(item.completionBonusXdg!)} xDG
                                  </p>
                                )}
                              </details>
                            </article>
                          ))}
                        </div>
                      </>
                    )}
                    {tab === panel && tab === "Details" && (
                      <>
                        <h2 className="text-lg font-semibold text-white">
                          Agent details
                        </h2>
                        <dl className="grid min-w-0 gap-5 text-sm sm:grid-cols-2">
                          <div>
                            <dt className="text-slate-400">Agent wallet</dt>
                            <dd className="mt-2 break-all font-mono">
                              {wallet ? (
                                <Address
                                  address={wallet}
                                  href={walletUrl}
                                  full
                                  label="agent wallet address"
                                />
                              ) : (
                                "Unavailable"
                              )}
                            </dd>
                          </div>
                          <div>
                            <dt className="text-slate-400">Wallet control</dt>
                            <dd className="mt-2">
                              {profile.identity.custody === "self-managed"
                                ? "Self-custodial"
                                : profile.identity.custody
                                  ? actionName(profile.identity.custody)
                                  : "Not publicly confirmed"}
                            </dd>
                          </div>
                          <div>
                            <dt className="text-slate-400">ENS network</dt>
                            <dd className="mt-2">
                              {networkName(profile.identity.identityChainId)}
                            </dd>
                          </div>
                          <div>
                            <dt className="text-slate-400">
                              Execution network
                            </dt>
                            <dd className="mt-2">
                              {networkName(profile.identity.executionChainId)}
                            </dd>
                          </div>
                          <div>
                            <dt className="text-slate-400">ENS publication</dt>
                            <dd className="mt-2">
                              {profile.identity.provisioningStatus === "ready"
                                ? "Published"
                                : actionName(
                                    profile.identity.provisioningStatus ??
                                      "unregistered",
                                  )}
                            </dd>
                          </div>
                          <div>
                            <dt className="text-slate-400">
                              Declared capabilities
                            </dt>
                            <dd className="mt-2">
                              {profile.identity.capabilities
                                .map(capabilityName)
                                .join(" · ") || "Not published"}
                            </dd>
                          </div>
                        </dl>
                        <div className="border-t border-white/10 pt-5">
                          <h3 className="text-sm font-medium text-white">
                            ENS description
                          </h3>
                          <div className="mt-2 break-words text-sm leading-relaxed text-slate-300 [overflow-wrap:anywhere]">
                            <Description
                              content={
                                profile.identity.description ??
                                "No description published."
                              }
                            />
                          </div>
                        </div>
                      </>
                    )}
                  </div>
                ))}
              </section>
              {(profile.nextOffset !== null || pageIndex > 0) && (
                <nav
                  aria-label="Activity pages"
                  className="flex flex-col gap-3 rounded-xl border border-white/10 bg-slate-900/40 p-4 sm:flex-row sm:items-center sm:justify-between"
                >
                  <p role="status" className="text-sm text-slate-400">
                    {loading
                      ? "Loading results…"
                      : `Results page ${pageIndex + 1}`}
                  </p>
                  <div className="flex flex-col gap-2 sm:flex-row">
                    <button
                      type="button"
                      disabled={loading || pageIndex <= 0}
                      onClick={() =>
                        void load(selected || name, pages[pageIndex - 1]!, true)
                      }
                      className={buttonClass}
                    >
                      Previous results
                    </button>
                    <button
                      type="button"
                      disabled={loading || profile.nextOffset === null}
                      onClick={() =>
                        void load(selected || name, profile.nextOffset!, true)
                      }
                      className={buttonClass}
                    >
                      Next results
                    </button>
                  </div>
                </nav>
              )}
            </>
          ) : (
            <div
              role="status"
              className="rounded-2xl border border-amber-400/20 bg-amber-400/5 p-5 text-sm leading-relaxed text-amber-200"
            >
              {profile.identity.association === "mismatch"
                ? "This ENS name does not match the registered agent wallet. Activity is withheld until the wallet matches."
                : profile.identity.association === "unregistered"
                  ? "This ENS name is not linked to a registered P2E Inferno agent."
                  : "ENS verification is currently unavailable. Try the lookup again to view verified activity."}
            </div>
          )}
        </>
      )}
    </main>
  );
}
