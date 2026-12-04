import type { RebalanceSnapshot } from "./plan";

export function snapshot(): RebalanceSnapshot {
  return {
    walletAddress: "0x1111111111111111111111111111111111111111",
    chainId: 8453,
    timestamp: 1001n,
    blockNumber: 1n,
    up: 0n,
    eth: 100n,
    dg: 1000n,
    usdc: 1000n,
    upDecimals: 0,
    dgDecimals: 18,
    vendor: {
      address: "0x2222222222222222222222222222222222222222",
      tokens: {
        baseToken: "0x3333333333333333333333333333333333333333",
        swapToken: "0x4444444444444444444444444444444444444444",
        exchangeRate: 1n,
      },
      fees: {
        minFeeBps: 0n,
        maxFeeBps: 1000n,
        buyFeeBps: 0n,
        sellFeeBps: 0n,
        rateChangeCooldown: 0n,
        appChangeCooldown: 0n,
      },
      constants: {
        minBuyAmount: 10n,
        minSellAmount: 10n,
        dailyWindow: 1000n,
        maxSellCooldown: 100n,
      },
      stage: {
        burnAmount: 5n,
        upgradePointsThreshold: 1n,
        upgradeFuelThreshold: 1n,
        fuelRate: 1n,
        pointsAwarded: 1n,
        qualifyingBuyThreshold: 10n,
        maxSellBps: 5000n,
        dailyLimitMultiplier: 100n,
      },
      user: {
        stage: 0,
        points: 0n,
        fuel: 0n,
        lastStage3MaxSale: 0n,
        dailySoldAmount: 0n,
        dailyWindowStart: 1n,
      },
      liquidity: 1000n,
      member: true,
      paused: false,
    },
  };
}
