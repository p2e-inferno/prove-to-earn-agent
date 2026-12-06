/** @jest-environment jsdom */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  PublicAgentExplorer,
  type PublicAgentExplorerProps,
  type PublicAgentProfile,
} from "../src";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const NAME = "ember.p2einferno.eth";

function profile(
  overrides: Partial<PublicAgentProfile> = {},
): PublicAgentProfile {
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
      {
        runId: "run-1",
        questAddress: "0x3333333333333333333333333333333333333333",
        completedAt: null,
        transactionUrl: "https://basescan.org/tx/0xc",
        chainId: 8453,
      },
    ],
    opportunities: [
      {
        runId: "run-2",
        startsAt: "2026-12-04T00:00:00Z",
        endsAt: "2026-12-05T00:00:00Z",
        title: "Swap on Uniswap",
        description: "Swap ETH for USDC",
        tasks: [
          {
            title: "Swap",
            description: "ETH to USDC",
            reward_amount: 10,
            task_type: "uniswap_swap",
          },
        ],
        maximumRewardXdg: 15,
        eligibility: "conditional",
        evidence: "public-platform-configuration",
      },
    ],
    earnedXdg: 10,
    evidence: {
      rewards: "verified",
      transactions: "verified",
      completions: "verified",
    },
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

async function render(
  props: Partial<PublicAgentExplorerProps> &
    Pick<PublicAgentExplorerProps, "lookup">,
) {
  const onSearch = jest.fn();
  await act(async () => {
    root.render(<PublicAgentExplorer onSearch={onSearch} {...props} />);
  });
  return { onSearch };
}

const text = () => container.textContent ?? "";
const button = (label: string) =>
  Array.from(container.querySelectorAll("button")).find((element) =>
    element.textContent?.includes(label),
  )!;

it("opens with a readable identity, scoped totals and transaction history", async () => {
  const lookup = jest.fn(async () => profile());
  await render({ ensName: NAME, lookup });
  expect(lookup).toHaveBeenCalledWith(NAME, 0);
  expect(text()).toContain("ENS wallet verified");
  expect(text()).toContain("Runs on Base");
  expect(text()).toContain("Self-custodial");
  expect(text()).toContain("In these results");
  expect(text()).not.toContain("Not lifetime totals");
  expect(text()).not.toContain("Quest agent on Base");
  expect(text()).toContain("Rewards earned");
  expect(text()).toContain("10 xDG");
  expect(text()).toContain("Uniswap swap");
  expect(text()).not.toContain("uniswap_swap");
  expect(
    container.querySelector("[role=tab][aria-selected=true]")?.textContent,
  ).toBe("Transactions");
  expect(container.querySelector("input")!.value).toBe(NAME);
  await act(async () => button("Details").click());
  expect(text()).toContain("Ethereum");
  expect(text()).toContain("Find quests · Complete quests");
  expect(text()).not.toContain("not proof of current authorization");
});

it("passes the original descriptions to the host renderer in the relevant tabs", async () => {
  const Description = jest.fn(
    ({ content }: { content: string | null | undefined }) => (
      <div data-host-description>{content}</div>
    ),
  );
  await render({ ensName: NAME, lookup: async () => profile(), Description });
  await act(async () => button("Details").click());
  expect(container.querySelector("[data-host-description]")?.textContent).toBe(
    profile().identity.description,
  );
  await act(async () => button("Quests").click());
  expect(
    Array.from(container.querySelectorAll("[data-host-description]")).map(
      (element) => element.textContent,
    ),
  ).toEqual(["Swap ETH for USDC", "ETH to USDC"]);
  expect(text()).toContain("Platform quests");
  expect(text()).toContain("Explore active quests and their rewards");
  expect(text()).toContain("Up to 15 xDG");
  expect(text()).not.toContain("Available opportunities");
  expect(text()).not.toContain("Configured maximum");
  expect(text()).toContain("Quest completed");
});

it("keeps markup escaped without a rich-text renderer", async () => {
  const data = profile();
  data.opportunities[0]!.description = '<p class="my-2">Stored description</p>';
  await render({ ensName: NAME, lookup: async () => data });
  await act(async () => button("Quests").click());
  expect(text()).toContain('<p class="my-2">Stored description</p>');
  expect(container.querySelector("p.my-2")).toBeNull();
});

it.each(["mismatch", "unavailable", "unregistered"] as const)(
  "withholds activity for %s identities",
  async (association) => {
    const data = profile();
    data.identity.association = association;
    await render({ ensName: NAME, lookup: async () => data });
    expect(container.querySelector("[role=tablist]")).toBeNull();
    expect(text()).not.toContain("10 xDG");
    expect(text()).not.toContain("Uniswap swap");
  },
);

it("does not present unavailable records as zero earnings or zero transactions", async () => {
  await render({
    ensName: NAME,
    lookup: async () =>
      profile({
        earnedXdg: null,
        activity: [],
        transactions: [],
        evidence: {
          rewards: "unavailable",
          transactions: "unavailable",
          completions: "none",
        },
      }),
  });
  expect(text()).not.toContain("0 xDG");
  expect(text()).toContain("Verification unavailable");
  expect(text()).toContain("Records are temporarily unavailable");
  await act(async () => button("Rewards").click());
  expect(text()).toContain("Records are temporarily unavailable");
  await act(async () => button("Quests").click());
  expect(text()).toContain("No completed quests recorded yet");
});

it("keeps capped or unverified credit separate from the amount recorded onchain", async () => {
  const data = profile({ earnedXdg: null });
  data.activity[0]!.creditedRewardXdg = null;
  data.evidence.rewards = "partial";
  await render({ ensName: NAME, lookup: async () => data });
  await act(async () => button("Rewards").click());
  expect(text()).toContain("Unavailable");
  expect(text()).toContain("Attested reward10 xDG");
  expect(text()).toContain("Credited rewardUnavailable");
  expect(text()).toContain("Partially verified");
  const link = container.querySelector(
    'a[href="https://base.easscan.org/attestation/view/0xa"]',
  )!;
  expect(link.getAttribute("target")).toBe("_blank");
  expect(link.getAttribute("rel")).toBe("noreferrer");
  expect(text()).toContain("View transaction unavailable");
});

it("distinguishes no recorded rewards from unavailable rewards", async () => {
  await render({
    ensName: NAME,
    lookup: async () =>
      profile({
        earnedXdg: 0,
        activity: [],
        evidence: {
          rewards: "none",
          transactions: "verified",
          completions: "verified",
        },
      }),
  });
  expect(text()).toContain("0 xDG");
  await act(async () => button("Rewards").click());
  expect(text()).toContain("No rewards recorded yet");
  expect(text()).not.toContain("The total is unavailable");
});

it("supports arrow, home and end keys with labelled tab panels", async () => {
  await render({ ensName: NAME, lookup: async () => profile() });
  for (const tab of Array.from(container.querySelectorAll('[role="tab"]'))) {
    expect(
      document.getElementById(tab.getAttribute("aria-controls")!),
    ).not.toBeNull();
  }
  const first = container.querySelector<HTMLButtonElement>("[role=tab]")!;
  await act(async () => {
    first.focus();
    first.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
    );
  });
  expect(document.activeElement?.textContent).toBe("Rewards");
  expect(
    container
      .querySelector("[role=tabpanel]:not([hidden])")
      ?.getAttribute("aria-labelledby"),
  ).toBe(document.activeElement?.id);
  await act(async () =>
    document.activeElement!.dispatchEvent(
      new KeyboardEvent("keydown", { key: "End", bubbles: true }),
    ),
  );
  expect(document.activeElement?.textContent).toBe("Details");
  await act(async () =>
    document.activeElement!.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Home", bubbles: true }),
    ),
  );
  expect(document.activeElement?.textContent).toBe("Transactions");
});

it("uses the host address component and logo without duplicating clipboard behavior", async () => {
  const Address = jest.fn(
    ({
      address,
      href,
      full,
    }: {
      address: string;
      href?: string | null;
      full?: boolean;
    }) => (
      <a href={href ?? undefined} data-host-address data-full={full}>
        {address}
      </a>
    ),
  );
  const getAddressUrl = jest.fn(
    (address: string) => `https://example.com/address/${address}`,
  );
  await render({
    ensName: NAME,
    lookup: async () => profile(),
    getAddressUrl,
    Address,
    brand: <span data-host-brand>Platform logo</span>,
  });
  expect(container.querySelector("[data-host-brand]")).not.toBeNull();
  expect(container.querySelector("[data-host-address]")?.textContent).toBe(
    profile().identity.wallet,
  );
  expect(text()).not.toContain("Copy address");
  expect(text()).not.toContain("Address copied");
  await act(async () => button("Details").click());
  expect(
    container.querySelector('[data-host-address][data-full="true"]')
      ?.textContent,
  ).toBe(profile().identity.wallet);
  await act(async () => button("Quests").click());
  const contract = profile().completedQuests[0]!.questAddress!;
  expect(
    container.querySelector(
      `a[href="https://example.com/address/${contract}"]`,
    ),
  ).not.toBeNull();
  expect(text()).toContain("Quest contract");
  expect(text()).not.toContain("Quest reference");
  expect(text()).not.toContain("run-1");
});

it("keeps old completion responses readable when no contract address was supplied", async () => {
  const data = profile();
  delete data.completedQuests[0]!.questAddress;
  await render({ ensName: NAME, lookup: async () => data });
  await act(async () => button("Quests").click());
  expect(text()).toContain("Quest contract unavailable");
  expect(text()).not.toContain("run-1");
});

it("retries a failed lookup through the host notice", async () => {
  const lookup = jest
    .fn()
    .mockRejectedValueOnce(new Error("503"))
    .mockResolvedValueOnce(profile());
  const ErrorNotice = ({
    error,
    onRetry,
  }: {
    error: string;
    onRetry: () => void;
  }) => <button onClick={onRetry}>{error}</button>;
  await render({ ensName: NAME, lookup, ErrorNotice });
  await act(async () => button("Could not look up").click());
  expect(lookup).toHaveBeenLastCalledWith(NAME, 0);
  expect(text()).toContain("ENS wallet verified");
});

it("preserves the profile and selected tab during pagination and supports going back", async () => {
  let resolvePage!: (data: PublicAgentProfile) => void;
  const lookup = jest
    .fn()
    .mockResolvedValueOnce(profile({ nextOffset: 20 }))
    .mockImplementationOnce(
      () =>
        new Promise<PublicAgentProfile>((resolve) => {
          resolvePage = resolve;
        }),
    )
    .mockResolvedValueOnce(profile({ nextOffset: 20 }));
  await render({ ensName: NAME, lookup });
  await act(async () => button("Rewards").click());
  await act(async () => button("Next results").click());
  expect(lookup).toHaveBeenLastCalledWith(NAME, 20);
  expect(text()).toContain("ENS wallet verified");
  expect(button("Next results").disabled).toBe(true);
  await act(async () => resolvePage(profile({ nextOffset: null })));
  expect(
    container.querySelector("[role=tab][aria-selected=true]")?.textContent,
  ).toBe("Rewards");
  expect(text()).toContain("Results page 2");
  expect(button("Next results").disabled).toBe(true);
  await act(async () => button("Previous results").click());
  expect(lookup).toHaveBeenLastCalledWith(NAME, 0);
  expect(text()).toContain("Results page 1");
});

it("retries the requested offset when a subsequent page fails", async () => {
  const lookup = jest
    .fn()
    .mockResolvedValueOnce(profile({ nextOffset: 20 }))
    .mockRejectedValueOnce(new Error("503"))
    .mockResolvedValueOnce(profile());
  await render({ ensName: NAME, lookup });
  await act(async () => button("Next results").click());
  expect(text()).toContain("ENS wallet verified");
  await act(async () => button("Try again").click());
  expect(lookup).toHaveBeenLastCalledWith(NAME, 20);
});

it("routes a trimmed search through the host and uses its navigation link", async () => {
  const Link = ({
    href,
    children,
  }: {
    href: string;
    children?: React.ReactNode;
  }) => (
    <a data-host-link href={href}>
      {children}
    </a>
  );
  const lookup = jest.fn(async () => profile());
  const { onSearch } = await render({ lookup, Link });
  expect(lookup).not.toHaveBeenCalled();
  const input = container.querySelector("input")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!.set!.call(input, `  ${NAME} `);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => container.querySelector("form")!.requestSubmit());
  expect(onSearch).toHaveBeenCalledWith(NAME);
  expect(
    container.querySelector('a[data-host-link][href="/lobby/agents"]')
      ?.textContent,
  ).toBe("Go to my agents");
});

it("ignores stale responses after a different routed name is selected", async () => {
  let resolveFirst!: (value: PublicAgentProfile) => void;
  const lookup = jest
    .fn()
    .mockReturnValueOnce(
      new Promise<PublicAgentProfile>((resolve) => {
        resolveFirst = resolve;
      }),
    )
    .mockResolvedValueOnce(profile());
  await render({ ensName: "first.p2einferno.eth", lookup });
  await render({ ensName: NAME, lookup });
  const stale = profile();
  stale.identity.name = "first.p2einferno.eth";
  await act(async () => resolveFirst(stale));
  expect(text()).toContain(NAME);
  expect(text()).not.toContain("first.p2einferno.eth");
});

it("shows actual task credits and completion bonuses with verification links", async () => {
  const data = profile({
    earnedXdg: 12,
    rewardTotals: { taskRewardsXdg: 8, completionBonusesXdg: 4 },
  });
  data.activity[0]!.creditedRewardXdg = 8;
  data.completedQuests[0]!.completionBonusXdg = 4;
  data.opportunities[0]!.completionBonusXdg = 5;
  await render({ ensName: NAME, lookup: async () => data });
  expect(text()).toContain("12 xDG");
  await act(async () => button("Rewards").click());
  expect(text()).toContain("Task rewards8 xDG");
  expect(text()).toContain("Completion bonuses4 xDG");
  expect(text()).toContain("Quest completion bonus");
  expect(
    container.querySelector(
      'a[href="https://base.easscan.org/attestation/view/0xa"]',
    ),
  ).not.toBeNull();
  expect(
    container.querySelector('a[href="https://basescan.org/tx/0xc"]')
      ?.textContent,
  ).toContain("View completion transaction");
  expect(text()).not.toContain("The total is unavailable");
  await act(async () => button("Quests").click());
  expect(text()).toContain("Up to 15 xDG");
  expect(text()).toContain("Completion bonus · 5 xDG");
});
