import { UNISWAP_ADDRESSES } from "@vendor/uniswap/constants";
import { receiptGasCost, receivedFromLogs, type KnownToken } from "./receipts";

const TRANSFER =
  "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef" as const;
const WITHDRAWAL =
  "0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65" as const;
const AGENT = "0x00000000000000000000000000000000000000aa" as const;
const OTHER = "0x00000000000000000000000000000000000000bb" as const;
const UP = "0x0000000000000000000000000000000000000a01" as const;
const DG = "0x0000000000000000000000000000000000000a02" as const;

const tokens: KnownToken[] = [
  { asset: "UP", tokenAddress: UP, decimals: 18 },
  { asset: "DG", tokenAddress: DG, decimals: 18 },
];

const topic = (address: string) =>
  `0x${address.slice(2).padStart(64, "0")}` as const;
const transfer = (token: string, from: string, to: string, amount: bigint) => ({
  address: token,
  topics: [TRANSFER, topic(from), topic(to)],
  data: `0x${amount.toString(16).padStart(64, "0")}` as const,
});

describe("receivedFromLogs", () => {
  it("reads the token that landed in the agent wallet", () => {
    const received = receivedFromLogs(
      [
        transfer(UP, AGENT, OTHER, 10n * 10n ** 18n),
        transfer(DG, OTHER, AGENT, 48n * 10n ** 18n),
      ],
      AGENT,
      tokens,
      "UP",
    );

    expect(received).toMatchObject({
      asset: "DG",
      raw: String(48n * 10n ** 18n),
    });
  });

  it("sums split deliveries of the same token", () => {
    const received = receivedFromLogs(
      [transfer(DG, OTHER, AGENT, 3n), transfer(DG, OTHER, AGENT, 4n)],
      AGENT,
      tokens,
    );

    expect(received?.raw).toBe("7");
  });

  // A refund of the token being spent is change, not what the action bought.
  it("ignores transfers of the asset the action spent", () => {
    expect(
      receivedFromLogs([transfer(UP, OTHER, AGENT, 5n)], AGENT, tokens, "UP"),
    ).toBeNull();
  });

  describe("when the action pays out native ETH", () => {
    const { weth: WETH, universalRouter: ROUTER } = UNISWAP_ADDRESSES;
    const nativeOut = { wrappedToken: WETH, unwrapper: ROUTER };
    const withdrawal = (token: string, src: string, wad: bigint) => ({
      address: token,
      topics: [WITHDRAWAL, topic(src)],
      data: `0x${wad.toString(16).padStart(64, "0")}` as const,
    });
    // Amounts from a mainnet 20 UP to ETH swap: the router unwraps what the pool paid, less its fee.
    const poolPaid = 9_399_135_611_525n;
    const routerFee = 23_497_839_028n;
    const unwrapped = 9_375_637_772_497n;
    const swapLogs = [
      transfer(UP, AGENT, OTHER, 20n * 10n ** 18n),
      transfer(WETH, OTHER, ROUTER, poolPaid),
      transfer(WETH, ROUTER, OTHER, routerFee),
      withdrawal(WETH, ROUTER, unwrapped),
    ];

    it("reports the ETH the router unwrapped for the wallet", () => {
      const received = receivedFromLogs(
        swapLogs,
        AGENT,
        tokens,
        "UP",
        nativeOut,
      );

      expect(received).toMatchObject({
        asset: "ETH",
        raw: unwrapped.toString(),
        decimals: 18,
        tokenAddress: null,
      });
      expect(unwrapped).toBe(poolPaid - routerFee);
    });

    it("stays null without the unwrap addresses", () => {
      expect(receivedFromLogs(swapLogs, AGENT, tokens, "UP")).toBeNull();
    });

    it("ignores a withdrawal by anyone but the router", () => {
      expect(
        receivedFromLogs(
          [withdrawal(WETH, OTHER, unwrapped)],
          AGENT,
          tokens,
          "UP",
          nativeOut,
        ),
      ).toBeNull();
    });

    it("ignores a withdrawal event from a token that is not the wrapped token", () => {
      expect(
        receivedFromLogs(
          [withdrawal(UP, ROUTER, unwrapped)],
          AGENT,
          tokens,
          "UP",
          nativeOut,
        ),
      ).toBeNull();
    });

    // ETH handed back to a swap that spent ETH is change, not what it bought.
    it("ignores an unwrap when the action spent ETH", () => {
      expect(
        receivedFromLogs(swapLogs, AGENT, tokens, "ETH", nativeOut),
      ).toBeNull();
    });

    it("prefers a token that landed over a native unwrap", () => {
      const received = receivedFromLogs(
        [...swapLogs, transfer(DG, OTHER, AGENT, 9n)],
        AGENT,
        tokens,
        "UP",
        nativeOut,
      );

      expect(received).toMatchObject({ asset: "DG", raw: "9" });
    });

    it("ignores a malformed withdrawal log", () => {
      expect(
        receivedFromLogs(
          [{ address: WETH, topics: [WITHDRAWAL], data: "0x" as const }],
          AGENT,
          tokens,
          "UP",
          nativeOut,
        ),
      ).toBeNull();
    });
  });

  it("ignores tokens it does not know and transfers to other wallets", () => {
    expect(
      receivedFromLogs(
        [
          transfer(
            "0x0000000000000000000000000000000000000c0c",
            OTHER,
            AGENT,
            5n,
          ),
          transfer(DG, AGENT, OTHER, 5n),
        ],
        AGENT,
        tokens,
      ),
    ).toBeNull();
  });
});

describe("receiptGasCost", () => {
  it("adds the L1 data fee to the L2 execution cost", () => {
    expect(
      receiptGasCost({
        gasUsed: 163_400n,
        effectiveGasPrice: 6_000_013n,
        l1Fee: 5_194_523_133n,
      }),
    ).toBe(163_400n * 6_000_013n + 5_194_523_133n);
  });

  it("counts only execution gas when the receipt has no L1 fee", () => {
    expect(
      receiptGasCost({ gasUsed: 21_000n, effectiveGasPrice: 7n, l1Fee: null }),
    ).toBe(147_000n);
    expect(receiptGasCost({ gasUsed: 21_000n, effectiveGasPrice: 7n })).toBe(
      147_000n,
    );
  });
});
