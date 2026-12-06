/** @jest-environment jsdom */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { PublicAgentExplorer, type PublicAgentExplorerProps, type PublicAgentProfile } from "../src";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NAME = "ember.p2einferno.eth";

function profile(overrides: Partial<PublicAgentProfile> = {}): PublicAgentProfile {
  return {
    identity: {
      name: NAME,
      wallet: "0x1111111111111111111111111111111111111111",
      executionChainId: 8453,
      identityChainId: 1,
      description: "Ember, a self-managed P2E Inferno economic agent",
      capabilities: ["quest-discovery", "quest-execution"],
      custody: "self-managed",
      association: "verified",
      provisioningStatus: "ready",
      verifiedAt: "2026-12-03T00:00:00Z",
    },
    activity: [
      {
        quest: "template",
        task: "swap",
        taskType: "uniswap_swap",
        attestedRewardXdg: "10",
        creditedRewardXdg: 10,
        attestationUrl: "https://base.easscan.org/attestation/view/0xa",
        transactionUrl: null,
        transactionHash: `0x${"a".repeat(64)}`,
        chainId: 8453,
        occurredAt: "2026-12-03T00:00:00Z",
      },
    ],
    transactions: [
      {
        transactionHash: `0x${"b".repeat(64)}`,
        chainId: 8453,
        transactionUrl: "https://basescan.org/tx/0xb",
        taskType: "uniswap_swap",
        occurredAt: "2026-12-03T00:00:00Z",
      },
    ],
    completedQuests: [
      { runId: "run-1", completedAt: null, transactionUrl: "https://basescan.org/tx/0xc", chainId: 8453 },
    ],
    opportunities: [
      {
        runId: "run-2",
        startsAt: "2026-12-04T00:00:00Z",
        endsAt: "2026-12-05T00:00:00Z",
        title: "Swap on Uniswap",
        description: "Swap ETH for USDC",
        tasks: [{ title: "Swap", description: "ETH to USDC", reward_amount: 10, task_type: "uniswap_swap" }],
        maximumRewardXdg: 15,
        eligibility: "conditional",
        evidence: "public-platform-configuration",
      },
    ],
    earnedXdg: 10,
    evidence: { rewards: "verified", transactions: "verified", completions: "verified" },
    earnedWindow: "this-page-of-evidenced-activity",
    observedAt: "2026-12-04T00:00:00Z",
    nextOffset: null,
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function render(props: Partial<PublicAgentExplorerProps> & Pick<PublicAgentExplorerProps, "lookup">) {
  const onSearch = jest.fn();
  await act(async () => {
    root.render(<PublicAgentExplorer onSearch={onSearch} {...props} />);
  });
  return { onSearch };
}

const text = () => container.textContent ?? "";
const button = (label: string) =>
  Array.from(container.querySelectorAll("button")).find((element) => element.textContent?.includes(label))!;

it("looks up the routed name and shows the identity and its public evidence", async () => {
  const lookup = jest.fn(async () => profile());
  await render({ ensName: NAME, lookup });

  expect(lookup).toHaveBeenCalledWith(NAME, 0);
  expect(text()).toContain("Association: verified · ENS: ready");
  expect(text()).toContain("Identity chain: 1 · Execution chain: 8453");
  expect(text()).toContain("Capabilities: quest-discovery, quest-execution");
  expect(text()).toContain("10 xDG matched to credited and attested amounts on this page.");
  expect(text()).toContain("uniswap_swap: 10 xDG attested");
  expect(text()).toContain("Transaction unavailable");
  expect(text()).toContain("Run run-1 · Historical completion");
  expect(text()).toContain("Configured maximum: 15 xDG");
  const attestation = container.querySelector('a[href="https://base.easscan.org/attestation/view/0xa"]')!;
  expect(attestation.getAttribute("target")).toBe("_blank");
  expect(attestation.getAttribute("rel")).toBe("noreferrer");
  expect(container.querySelector("input")!.value).toBe(NAME);
});

it("passes identity, quest and task descriptions through the host renderer", async () => {
  const Description = jest.fn(({ content }: { content: string | null | undefined }) => <div data-host-description>{content}</div>);
  await render({ ensName: NAME, lookup: async () => profile(), Description });
  expect(container.querySelectorAll("[data-host-description]")).toHaveLength(3);
  const descriptions = Array.from(container.querySelectorAll("[data-host-description]")).map((element) => element.textContent);
  expect(descriptions).toEqual(["Ember, a self-managed P2E Inferno economic agent", "Swap ETH for USDC", "ETH to USDC"]);
});

it("keeps markup escaped when no rich-text renderer is supplied", async () => {
  const data = profile();
  data.opportunities[0]!.description = '<p class="my-2">Stored description</p>';
  await render({ ensName: NAME, lookup: async () => data });
  expect(text()).toContain('<p class="my-2">Stored description</p>');
  expect(container.querySelector("p.my-2")).toBeNull();
});

it("withholds activity until the name resolves to the registered wallet", async () => {
  const mismatch = profile({ activity: [], transactions: [], completedQuests: [], opportunities: [] });
  mismatch.identity.association = "mismatch";
  await render({ ensName: NAME, lookup: async () => mismatch });

  expect(text()).toContain("Verified activity is unavailable until this name resolves to the registered agent wallet.");
  expect(text()).not.toContain("Reward evidence");
});

it("distinguishes partial and unavailable evidence", async () => {
  await render({
    ensName: NAME,
    lookup: async () =>
      profile({ earnedXdg: null, evidence: { rewards: "partial", transactions: "unavailable", completions: "none" } }),
  });

  expect(text()).toContain("Credited total unavailable");
  expect(text()).toContain("Only part of the recorded reward evidence or credited amounts on this page could be verified.");
  expect(text()).toContain("Recorded evidence on this page is unavailable or could not be verified.");
  expect(text()).toContain("No activity recorded on this page.");
});

it("reports a failed lookup through the injected notice and retries the same page", async () => {
  const lookup = jest.fn().mockRejectedValueOnce(new Error("503")).mockResolvedValueOnce(profile());
  const ErrorNotice = jest.fn(({ error, onRetry }: { error: string; onRetry: () => void }) => (
    <button onClick={onRetry}>{error}</button>
  ));
  await render({ ensName: NAME, lookup, ErrorNotice });

  expect(text()).toContain("Could not look up this ENS agent. Check the name or try again.");
  await act(async () => button("Could not look up").click());
  expect(lookup).toHaveBeenLastCalledWith(NAME, 0);
  expect(text()).toContain("Association: verified");
});

it("pages through activity with the next offset", async () => {
  const lookup = jest.fn(async (_name: string, offset: number) => profile({ nextOffset: offset === 0 ? 20 : null }));
  await render({ ensName: NAME, lookup });

  await act(async () => button("Next activity page").click());
  expect(lookup).toHaveBeenLastCalledWith(NAME, 20);
  expect(button("Next activity page")).toBeUndefined();
});

it("routes a submitted name through the host and uses its link component", async () => {
  const Link = ({ href, children }: { href: string; children?: React.ReactNode }) => (
    <a data-host-link href={href}>
      {children}
    </a>
  );
  const lookup = jest.fn(async () => profile());
  const { onSearch } = await render({ lookup, Link, workspaceHref: "/lobby/agents" });

  expect(lookup).not.toHaveBeenCalled();
  const input = container.querySelector("input")!;
  await act(async () => {
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setValue.call(input, `  ${NAME} `);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => container.querySelector("form")!.requestSubmit());
  expect(onSearch).toHaveBeenCalledWith(NAME);
  expect(container.querySelector('a[data-host-link][href="/lobby/agents"]')).not.toBeNull();
});

it("ignores a stale response that arrives after a newer lookup", async () => {
  let resolveFirst!: (value: PublicAgentProfile) => void;
  const lookup = jest
    .fn()
    .mockReturnValueOnce(new Promise<PublicAgentProfile>((resolve) => (resolveFirst = resolve)))
    .mockResolvedValueOnce(profile());
  await render({ ensName: "first.p2einferno.eth", lookup });
  await render({ ensName: NAME, lookup });

  const stale = profile();
  stale.identity.name = "first.p2einferno.eth";
  await act(async () => resolveFirst(stale));
  expect(text()).toContain(NAME);
  expect(text()).not.toContain("first.p2einferno.eth");
});
