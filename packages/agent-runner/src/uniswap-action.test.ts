/** @jest-environment node */
import { configureSwapFee, FEE_CONFIG } from "@vendor/uniswap/constants";
import type { RunnerConfig } from "./config";
import { prepareSwapTransaction } from "./uniswap-action";
import type { ReadOnlyAgentWallet } from "./actions/types";

const RECIPIENT = "0x00000000000000000000000000000000000Fee01";
const original = { ...FEE_CONFIG };

afterEach(() => {
  FEE_CONFIG.feeRecipient = original.feeRecipient;
  FEE_CONFIG.feeBips = original.feeBips;
});

describe("prepareSwapTransaction", () => {
  it("pays the fee configured at runtime to its recipient", async () => {
    configureSwapFee({ recipient: RECIPIENT, bips: 40 });
    const wallet = {
      address: "0x41BF81327Eb00AB15f133a2e7c57366885B440Ab",
      publicClient: {},
    } as unknown as ReadOnlyAgentWallet;

    const prepared = await prepareSwapTransaction(wallet, { chainId: 8453 } as RunnerConfig, {
      pair: "ETH_USDC",
      direction: "B_TO_A",
      amountIn: 100_000n,
      amountOutMin: 1_000n,
    });

    const calldata = prepared.data.toLowerCase();
    expect(calldata).toContain(RECIPIENT.slice(2).toLowerCase());
    expect(calldata).toContain((40).toString(16).padStart(64, "0"));
  });
});
