/**
 * @jest-environment node
 */

const chatCompletion = jest.fn();

jest.mock("@vendor/ai-client", () => ({
  chatCompletion: (...args: unknown[]) => chatCompletion(...args),
}));

import { narrateRun, type RunFacts } from "./brain";
import type { RunnerConfig } from "./config";

const config = { llmModel: undefined } as unknown as RunnerConfig;

// Absent by default so the existing cases exercise the deterministic path
// without reaching the network.
beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.OPENROUTER_API_KEY;
});

function facts(overrides: Partial<RunFacts> = {}): RunFacts {
  return {
    runId: "run-1",
    questTitle: "Scholarship Grind",
    agentAddress: "0xagent",
    walletProvider: "cdp",
    tasks: [],
    questCompleted: false,
    totalPaidCalls: 0,
    discountedCalls: 0,
    ...overrides,
  };
}

describe("narrateRun", () => {
  it("reports a fully completed quest", async () => {
    const narrative = await narrateRun(
      config,
      facts({
        questCompleted: true,
        keyTxHash: "0xkey",
        tasks: [
          {
            taskId: "t1",
            title: "Swap ETH for UP",
            taskType: "uniswap_swap",
            status: "claimed",
            rewardAmount: 40,
          },
        ],
      }),
    );

    expect(narrative.source).toBe("deterministic");
    expect(narrative.headline).toContain("Completed");
    expect(narrative.summary).toContain("40 xDG");
    expect(narrative.summary).toContain("completion key");
  });

  it("says a completion bonus was withheld when the run was cancelled before it was credited", async () => {
    const narrative = await narrateRun(
      config,
      facts({
        questCompleted: true,
        keyTxHash: "0xkey",
        completion: { bonusAmount: 0, rewardWallet: null, bonusWithheld: true },
      }),
    );

    expect(narrative.summary).toContain("completion key");
    expect(narrative.summary).toContain(
      "cancelled before its completion bonus was credited",
    );
  });

  /**
   * The behaviour this module exists for: a run that could not finish must
   * still tell its owner what was done, what was not, and why.
   */
  it("reports partial progress instead of going silent", async () => {
    const narrative = await narrateRun(
      config,
      facts({
        tasks: [
          {
            taskId: "t1",
            title: "Swap ETH for UP",
            taskType: "uniswap_swap",
            status: "claimed",
            rewardAmount: 40,
          },
          {
            taskId: "t2",
            title: "Daily check-in",
            taskType: "daily_checkin",
            status: "skipped",
            detail: "This agent cannot perform 'daily_checkin' yet.",
          },
        ],
        blockingReason:
          "Some tasks were not completed, so the quest was not finalized.",
      }),
    );

    expect(narrative.headline).toContain("Partly done");
    expect(narrative.summary).toContain("Swap ETH for UP");
    expect(narrative.summary).toContain("Daily check-in");
    expect(narrative.summary).toContain("not finalized");
  });

  it("turns a known failure code into an actionable next step", async () => {
    const narrative = await narrateRun(
      config,
      facts({
        tasks: [
          {
            taskId: "t1",
            title: "Swap ETH for UP",
            taskType: "uniswap_swap",
            status: "failed",
            code: "INSUFFICIENT_FUNDS",
            detail: "insufficient funds for gas",
          },
        ],
      }),
    );

    expect(narrative.nextSteps).toContainEqual(
      expect.stringContaining("more ETH on Base"),
    );
  });

  it("never throws when the quest could not even be started", async () => {
    const narrative = await narrateRun(
      config,
      facts({ blockingReason: "No daily quest runs are open right now." }),
    );

    expect(narrative.headline).toContain("Could not start");
    expect(narrative.summary).toContain("No daily quest runs are open");
  });
});

describe("narrateRun with a model configured", () => {
  beforeEach(() => {
    process.env.OPENROUTER_API_KEY = "test-key";
  });

  afterEach(() => {
    delete process.env.OPENROUTER_API_KEY;
  });

  it("uses the model's wording but keeps the known remedies as next steps", async () => {
    chatCompletion.mockResolvedValue({
      success: true,
      finishReason: "stop",
      content: JSON.stringify({
        headline: "Finished the daily quest.",
        summary: "Both tasks landed and the key was granted.",
        nextSteps: ["Nothing to do."],
      }),
    });

    const narrative = await narrateRun(config, facts({ questCompleted: true }));

    expect(narrative.source).toBe("llm");
    expect(narrative.headline).toBe("Finished the daily quest.");
    expect(narrative.nextSteps).toEqual([]);
  });

  describe("when the run stops on an owner question", () => {
    const waiting = facts({
      ownerQuestions: [
        {
          question: "This needs 26,000 UP and the wallet holds 17,462.",
          blockedTaskId: "t1",
          facts: {
            asset: "UP",
            required: "26000",
            held: "17461.96",
            shortfall: "8538.04",
            spareEthAndUsdcBuy: "7048",
            saleLimitResetsAt: "2026-11-21T13:34:07.000Z",
            saleLimitResetsAtLocal: "21 Nov, 14:34 WAT",
          },
        },
      ],
    });
    const modelReply = (decision?: string) => ({
      success: true,
      finishReason: "stop",
      content: JSON.stringify({
        headline: "Two tasks done, one waiting.",
        summary: "The swap is waiting on the vendor.",
        ...(decision ? { decision } : {}),
      }),
    });

    it("returns the model's own explanation of the decision", async () => {
      chatCompletion.mockResolvedValue(
        modelReply(
          "The swap needs 26,000 UP and I hold 17,462. My spare ETH and USDC cover about 7,048 of the gap, so the rest waits for the vendor's limit to reset at 21 Nov, 14:34 WAT.",
        ),
      );

      const narrative = await narrateRun(
        { ...config, ownerTimeZone: "Africa/Lagos" },
        waiting,
      );

      expect(narrative.decision).toContain("I hold 17,462");
      const prompt = chatCompletion.mock.calls[0]?.[0].messages[0].content;
      expect(prompt).toContain("decision");
      expect(prompt).toContain("Africa/Lagos");
      expect(prompt).toContain("never convert a time yourself");
      expect(chatCompletion.mock.calls[0]?.[0].messages[1].content).toContain(
        '"spareEthAndUsdcBuy":"7048"',
      );
    });

    it("leaves the decision to the recorded question when the model writes none", async () => {
      chatCompletion.mockResolvedValue(modelReply());

      const narrative = await narrateRun(config, waiting);

      expect(narrative.source).toBe("llm");
      expect(narrative.decision).toBeUndefined();
    });

    it("drops a decision that converted the reset time instead of quoting it", async () => {
      chatCompletion.mockResolvedValue(
        modelReply("I hold 17,462 UP; the vendor resets at 13:34 UTC."),
      );

      const narrative = await narrateRun(config, waiting);

      expect(narrative.source).toBe("llm");
      expect(narrative.decision).toBeUndefined();
    });

    it("keeps the headline and summary when only the decision is too long", async () => {
      chatCompletion.mockResolvedValue(
        modelReply(`21 Nov, 14:34 WAT ${"and more ".repeat(80)}`),
      );

      const narrative = await narrateRun(config, waiting);

      expect(narrative.source).toBe("llm");
      expect(narrative.headline).toBe("Two tasks done, one waiting.");
      expect(narrative.decision).toBeUndefined();
    });

    it.each([
      "Retry only if the prepared transaction was not broadcast.",
      "Fund 0x1111111111111111111111111111111111111111 with 0.01 ETH.",
    ])(
      "keeps a question without figures word for word: %s",
      async (question) => {
        chatCompletion.mockResolvedValue(modelReply("Reworded by the model."));

        const narrative = await narrateRun(
          config,
          facts({ ownerQuestions: [{ question, blockedTaskId: "t1" }] }),
        );

        expect(narrative.decision).toBeUndefined();
        expect(
          chatCompletion.mock.calls[0]?.[0].messages[0].content,
        ).not.toContain("decision");
      },
    );

    describe("a funding pause", () => {
      const address = "0x1111111111111111111111111111111111111111";
      const funding = facts({
        ownerQuestions: [
          {
            question: `Fund ${address}, then tell me to retry this quest.`,
            blockedTaskId: "t1",
            facts: {
              shortfall: "USDC 2",
              walletBalances: "USDC 1, ETH 0.003",
              fundAddress: address,
            },
          },
        ],
      });

      it("is explained in the agent's words when the address is kept exactly", async () => {
        chatCompletion.mockResolvedValue(
          modelReply(
            `I'm 2 USDC short for this quest's API calls and hold only 1. Send it to ${address} and I'll pick up where I stopped.`,
          ),
        );

        const narrative = await narrateRun(config, funding);

        expect(narrative.decision).toContain(address);
      });

      it("keeps the exact question when the address was shortened", async () => {
        chatCompletion.mockResolvedValue(
          modelReply("I'm 2 USDC short. Send it to 0x1111…1111 and retry."),
        );

        const narrative = await narrateRun(config, funding);

        expect(narrative.decision).toBeUndefined();
      });
    });

    it("keeps a reward question word for word while its facts stay available", async () => {
      chatCompletion.mockResolvedValue(modelReply("Reworded by the model."));

      const narrative = await narrateRun(
        config,
        facts({
          ownerQuestions: [
            {
              question:
                "Retry the pending reward claim, or finalize now and keep the completed quest without that reward?",
              blockedTaskId: "t1",
              facts: {
                cause:
                  "The completed work's reward claim has not been confirmed yet.",
                ifFinalized:
                  "The quest stays completed and this reward is forgone.",
              },
            },
          ],
        }),
      );

      expect(narrative.decision).toBeUndefined();
    });
  });

  it("asks for no decision when nothing waits on the owner", async () => {
    chatCompletion.mockResolvedValue({
      success: true,
      finishReason: "stop",
      content: JSON.stringify({
        headline: "Finished the daily quest.",
        summary: "Both tasks landed.",
        decision: "Unrequested.",
      }),
    });

    const narrative = await narrateRun(config, facts({ questCompleted: true }));

    expect(narrative.decision).toBeUndefined();
    expect(chatCompletion.mock.calls[0]?.[0].messages[0].content).not.toContain(
      "decision",
    );
  });

  it("falls back to the deterministic narrative when the model errors", async () => {
    chatCompletion.mockResolvedValue({
      success: false,
      error: "upstream unavailable",
      code: "AI_ERROR",
    });

    const narrative = await narrateRun(config, facts());

    expect(narrative.source).toBe("deterministic");
    expect(narrative.headline).toBeTruthy();
  });

  it("falls back rather than throwing when the model returns unusable JSON", async () => {
    chatCompletion.mockResolvedValue({
      success: true,
      finishReason: "stop",
      content: "not json",
    });

    await expect(narrateRun(config, facts())).resolves.toMatchObject({
      source: "deterministic",
    });
  });

  it("never calls the model without a key", async () => {
    delete process.env.OPENROUTER_API_KEY;

    const narrative = await narrateRun(config, facts());

    // chatCompletion throws on a missing key instead of returning an error, so
    // reaching it at all would make narration throw.
    expect(chatCompletion).not.toHaveBeenCalled();
    expect(narrative.source).toBe("deterministic");
  });
});
