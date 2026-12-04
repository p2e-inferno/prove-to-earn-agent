import type {
  StageConfigStruct,
  StageConstantsStruct,
  UserStateStruct,
} from "@vendor/blockchain/vendor-types";

export function vendorDailySellLimit(config: StageConfigStruct, fuel: bigint) {
  return config.qualifyingBuyThreshold * (config.dailyLimitMultiplier + fuel);
}

export function vendorDailyCapacity(
  user: UserStateStruct,
  config: StageConfigStruct,
  constants: StageConstantsStruct,
  now: bigint,
) {
  const boundary = user.dailyWindowStart + constants.dailyWindow;
  const expired = now > boundary;
  const sold = expired ? 0n : user.dailySoldAmount;
  const limit = vendorDailySellLimit(config, user.fuel);
  return {
    limit,
    sold,
    remaining: limit > sold ? limit - sold : 0n,
    expired,
    resetAt: expired ? undefined : boundary + 1n,
  };
}
