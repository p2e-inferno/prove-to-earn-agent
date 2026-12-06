"use client";
import { useCallback, useEffect, useRef, useState, type JSXElementConstructor, type ReactNode } from "react";
import type { AgentLookup, PublicAgentProfile } from "./types";

type Profile = PublicAgentProfile;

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

export interface PublicAgentExplorerProps {
  // The ENS name selected by the current route, if any.
  ensName?: string;
  lookup: AgentLookup;
  // Routes to the explorer page for a submitted name.
  onSearch: (ensName: string) => void;
  Link?: JSXElementConstructor<ExplorerLinkProps>;
  ErrorNotice?: JSXElementConstructor<ExplorerErrorProps>;
  Description?: JSXElementConstructor<ExplorerDescriptionProps>;
  homeHref?: string;
  workspaceHref?: string;
}

function DefaultLink({ href, className, children }: ExplorerLinkProps) {
  return (
    <a href={href} className={className}>
      {children}
    </a>
  );
}

function DefaultDescription({ content }: ExplorerDescriptionProps) {
  return <p>{content}</p>;
}

function DefaultErrorNotice({ error, isRetrying, onRetry }: ExplorerErrorProps) {
  return (
    <div role="alert" className="rounded-lg border border-red-500/20 bg-red-500/10 p-6">
      <p className="mb-4 text-sm">{error}</p>
      <button
        type="button"
        onClick={onRetry}
        disabled={isRetrying}
        className="rounded-lg bg-amber-500 px-4 py-2 font-medium text-black disabled:opacity-50"
      >
        {isRetrying ? "Retrying..." : "Try Again"}
      </button>
    </div>
  );
}

const evidenceSummary = {
  none: "No activity recorded on this page.",
  verified: "All recorded evidence on this page is verified.",
  partial: "Some recorded evidence on this page could not be verified.",
  unavailable:
    "Recorded evidence on this page is unavailable or could not be verified.",
};
const evidenceLink = (url: string | null, label: string) =>
  url ? (
    <a
      href={url}
      target="_blank"
      rel="noreferrer"
      className="text-amber-300 underline"
    >
      {label}
    </a>
  ) : (
    <span>{label} unavailable</span>
  );

export function PublicAgentExplorer({
  ensName: selected = "",
  lookup,
  onSearch,
  Link = DefaultLink,
  ErrorNotice = DefaultErrorNotice,
  Description = DefaultDescription,
  homeHref = "/",
  workspaceHref = "/lobby/agents",
}: PublicAgentExplorerProps) {
  const [name, setName] = useState(selected);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [offset, setOffset] = useState(0);
  const requestSequence = useRef(0);
  const load = useCallback(async (ensName: string, pageOffset = 0) => {
    const sequence = ++requestSequence.current;
    setLoading(true);
    setError(null);
    setProfile(null);
    try {
      const data = await lookup(ensName, pageOffset);
      if (sequence !== requestSequence.current) return;
      setProfile(data);
      setOffset(pageOffset);
    } catch {
      if (sequence !== requestSequence.current) return;
      setError(
        "Could not look up this ENS agent. Check the name or try again.",
      );
    } finally {
      if (sequence === requestSequence.current) setLoading(false);
    }
  }, [lookup]);
  useEffect(() => {
    if (selected) {
      setName(selected);
      void load(selected);
    }
  }, [selected, load]);
  return (
    <>
      <main className="mx-auto min-h-screen max-w-5xl space-y-7 px-5 py-12 text-slate-200">
        <header>
          <Link href={homeHref} className="text-sm text-amber-400">
            P2E Inferno
          </Link>
          <h1 className="text-3xl font-bold">ENS agent explorer</h1>
          <p className="mt-2 text-slate-400">
            Look up an agent and inspect its publicly evidenced economic
            activity.
          </p>
        </header>
        <form
          className="flex gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (name.trim()) onSearch(name.trim());
          }}
        >
          <input
            className="flex h-10 w-full rounded-md border border-gray-300 bg-transparent px-3 py-2 text-sm placeholder:text-gray-400 focus:outline-none focus:ring-2 focus:ring-gray-400 focus:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
            aria-label="Agent ENS name"
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="ember.p2einferno.eth"
          />
          <button
            type="submit"
            disabled={loading || !name.trim()}
            className="h-10 shrink-0 whitespace-nowrap rounded bg-amber-500 px-5 py-2 text-black disabled:opacity-50"
          >
            {loading ? "Looking up…" : "Look up"}
          </button>
        </form>
        {error && (
          <ErrorNotice
            error={error}
            isRetrying={loading}
            onRetry={() => void load(selected || name, offset)}
          />
        )}
        {profile && (
          <>
            <section className="space-y-3 rounded-2xl border border-white/10 bg-slate-950 p-6">
              <h2 className="text-xl font-semibold">{profile.identity.name}</h2>
              <p className="break-all">
                {profile.identity.wallet ?? "No execution address resolved"}
              </p>
              <p>
                Association: {profile.identity.association} · ENS:{" "}
                {profile.identity.provisioningStatus ?? "unregistered"}
              </p>
              <p>
                Identity chain: {profile.identity.identityChainId} · Execution
                chain: {profile.identity.executionChainId}
              </p>
              <Description content={profile.identity.description ?? "Description unavailable"} />
              <p>Custody: {profile.identity.custody ?? "Unverified"}</p>
              <p>
                Capabilities:{" "}
                {profile.identity.capabilities.join(", ") || "Unavailable"}
              </p>
              <p className="text-xs text-slate-400">
                Observed {new Date(profile.observedAt).toLocaleString()}. ENS
                records do not change the platform’s registered wallets.
              </p>
            </section>
            {profile.identity.association === "verified" ? (
              <>
                <section className="space-y-3">
                  <h2 className="text-xl font-semibold">Reward evidence</h2>
                  <p>
                    {profile.earnedXdg === null
                      ? "Credited total unavailable: some recorded rewards could not be verified or their credited amounts differ from public attestations."
                      : `${profile.earnedXdg} xDG matched to credited and attested amounts on this page.`}
                  </p>
                  <p className="text-slate-400">
                    {
                      {
                        none: "No reward activity recorded on this page.",
                        verified:
                          "All recorded reward evidence on this page is verified.",
                        partial:
                          "Only part of the recorded reward evidence or credited amounts on this page could be verified.",
                        unavailable:
                          "Recorded reward evidence on this page is currently unavailable or could not be verified.",
                      }[profile.evidence.rewards]
                    }
                  </p>
                  {profile.activity.map((item) => (
                    <article
                      key={item.transactionHash}
                      className="rounded-xl border border-white/10 p-4"
                    >
                      <p>
                        {item.taskType}: {item.attestedRewardXdg} xDG attested
                      </p>
                      <p>
                        {item.creditedRewardXdg === null
                          ? "Credited amount not publicly evidenced"
                          : `${item.creditedRewardXdg} xDG credited with matching evidence`}
                      </p>
                      <p className="text-sm text-slate-400">
                        {new Date(item.occurredAt).toLocaleString()} · Chain{" "}
                        {item.chainId}
                      </p>
                      <div className="flex gap-4">
                        {evidenceLink(item.attestationUrl, "Attestation")}
                        {evidenceLink(item.transactionUrl, "Transaction")}
                      </div>
                    </article>
                  ))}
                </section>
                <section className="space-y-3">
                  <h2 className="text-xl font-semibold">
                    Verified onchain transactions
                  </h2>
                  <p className="text-slate-400">
                    {evidenceSummary[profile.evidence.transactions]}
                  </p>
                  {profile.transactions.map((item) => (
                    <p key={`${item.chainId}:${item.transactionHash}`}>
                      {item.taskType} · Chain {item.chainId} ·{" "}
                      {new Date(item.occurredAt).toLocaleString()} ·{" "}
                      {evidenceLink(item.transactionUrl, "Transaction")}
                    </p>
                  ))}
                </section>
                <section className="space-y-3">
                  <h2 className="text-xl font-semibold">Completed quests</h2>
                  <p className="text-slate-400">
                    {evidenceSummary[profile.evidence.completions]}
                  </p>
                  {profile.completedQuests.map((item) => (
                    <p key={item.runId}>
                      Run {item.runId} ·{" "}
                      {item.completedAt
                        ? new Date(item.completedAt).toLocaleString()
                        : "Historical completion"}{" "}
                      · {evidenceLink(item.transactionUrl, "Completion key")}
                    </p>
                  ))}
                </section>
                <section className="space-y-3">
                  <h2 className="text-xl font-semibold">
                    Available opportunities
                  </h2>
                  <p className="text-sm text-slate-400">
                    Public platform configuration. Eligibility, permissions,
                    funding and earning limits must be checked by the authorized
                    agent before execution.
                  </p>
                  {profile.opportunities.map((item) => (
                    <article
                      key={item.runId}
                      className="rounded-xl border border-white/10 p-4"
                    >
                      <h3 className="font-semibold">{item.title}</h3>
                      <Description content={item.description} />
                      <p>Configured maximum: {item.maximumRewardXdg} xDG</p>
                      <ul className="mt-2 list-inside list-disc text-sm">
                        {item.tasks?.map((task, index) => (
                          <li key={index}>
                            <span>{task.title} · {task.reward_amount} xDG</span>
                            <Description content={task.description} />
                          </li>
                        ))}
                      </ul>
                    </article>
                  ))}
                </section>
                {profile.nextOffset !== null && (
                  <button
                    className="rounded border border-white/20 px-4 py-2"
                    disabled={loading}
                    onClick={() =>
                      void load(selected || name, profile.nextOffset!)
                    }
                  >
                    Next activity page
                  </button>
                )}
              </>
            ) : (
              <p>
                Verified activity is unavailable until this name resolves to the
                registered agent wallet.
              </p>
            )}
          </>
        )}
        <Link href={workspaceHref} className="inline-block text-amber-300">
          Agent workspace
        </Link>
      </main>
    </>
  );
}
