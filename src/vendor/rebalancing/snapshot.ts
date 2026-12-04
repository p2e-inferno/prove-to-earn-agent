import { isAddress, type Address, type PublicClient } from "viem";
import { ERC20_ABI } from "@vendor/blockchain/abi-definitions";
import { DG_TOKEN_VENDOR_ABI } from "@vendor/blockchain/vendor-abi";
import type {
  FeeConfigStruct,
  StageConfigStruct,
  StageConstantsStruct,
  TokenConfigStruct,
  UserStateStruct,
} from "@vendor/blockchain/vendor-types";
import { UNISWAP_ADDRESSES } from "@vendor/uniswap/constants";
import type { RebalanceSnapshot, VendorSnapshot } from "./plan";

const pinned = (blockNumber?: bigint) =>
  blockNumber === undefined ? {} : { blockNumber };

const erc20Balance = (
  client: PublicClient,
  token: Address,
  owner: Address,
  blockNumber?: bigint,
) =>
  client.readContract({
    address: token,
    abi: ERC20_ABI,
    functionName: "balanceOf",
    args: [owner],
    ...pinned(blockNumber),
  });

const erc20Decimals = (
  client: PublicClient,
  token: Address,
  blockNumber?: bigint,
) =>
  client.readContract({
    address: token,
    abi: ERC20_ABI,
    functionName: "decimals",
    ...pinned(blockNumber),
  });

/**
 * The vendor state a DG sale depends on, plus the wallet's DG balance.
 *
 * Every read is pinned to `blockNumber` when given, otherwise it is the latest
 * state. Returns null when the vendor trades a different base token; read
 * failures throw.
 */
export async function readVendorSnapshot(
  client: PublicClient,
  input: { vendor: Address; wallet: Address; blockNumber?: bigint },
): Promise<{
  vendor: VendorSnapshot;
  dg: bigint;
  dgDecimals: number;
} | null> {
  const { vendor: address, wallet, blockNumber } = input;
  const at = pinned(blockNumber);
  const read = (
    functionName:
      | "getTokenConfig"
      | "getFeeConfig"
      | "getStageConstants"
      | "paused",
  ) =>
    client.readContract({
      address,
      abi: DG_TOKEN_VENDOR_ABI,
      functionName,
      ...at,
    });
  const [tokensRaw, feesRaw, constantsRaw, paused, userRaw, member] =
    await Promise.all([
      read("getTokenConfig"),
      read("getFeeConfig"),
      read("getStageConstants"),
      read("paused"),
      client.readContract({
        address,
        abi: DG_TOKEN_VENDOR_ABI,
        functionName: "getUserState",
        args: [wallet],
        ...at,
      }),
      client.readContract({
        address,
        abi: DG_TOKEN_VENDOR_ABI,
        functionName: "hasValidKey",
        args: [wallet],
        ...at,
      }),
    ]);
  const tokens = tokensRaw as TokenConfigStruct;
  const user = userRaw as UserStateStruct;
  if (tokens.baseToken.toLowerCase() !== UNISWAP_ADDRESSES.up.toLowerCase())
    return null;
  const [stage, liquidity, dg, dgDecimals] = await Promise.all([
    client.readContract({
      address,
      abi: DG_TOKEN_VENDOR_ABI,
      functionName: "getStageConfig",
      args: [user.stage],
      ...at,
    }),
    erc20Balance(client, tokens.baseToken, address, blockNumber),
    erc20Balance(client, tokens.swapToken, wallet, blockNumber),
    erc20Decimals(client, tokens.swapToken, blockNumber),
  ]);
  return {
    dg: dg as bigint,
    dgDecimals: dgDecimals as number,
    vendor: {
      address,
      tokens,
      user,
      fees: feesRaw as FeeConfigStruct,
      constants: constantsRaw as StageConstantsStruct,
      stage: stage as StageConfigStruct,
      liquidity: liquidity as bigint,
      member: Boolean(member),
      paused: Boolean(paused),
    },
  };
}

export async function readRebalanceSnapshot(
  client: PublicClient,
  walletAddress: Address,
  useUsdc: boolean,
): Promise<RebalanceSnapshot> {
  const block = await client.getBlock();
  const [up, eth, usdc, upDecimals] = await Promise.all([
    erc20Balance(client, UNISWAP_ADDRESSES.up, walletAddress, block.number),
    client.getBalance({ address: walletAddress, blockNumber: block.number }),
    useUsdc
      ? erc20Balance(
          client,
          UNISWAP_ADDRESSES.usdc,
          walletAddress,
          block.number,
        )
      : 0n,
    erc20Decimals(client, UNISWAP_ADDRESSES.up, block.number),
  ]);
  let vendor: VendorSnapshot | undefined;
  let dg = 0n;
  let dgDecimals = 18;
  const address = process.env.NEXT_PUBLIC_DG_VENDOR_ADDRESS;
  if (address && isAddress(address)) {
    try {
      const read = await readVendorSnapshot(client, {
        vendor: address,
        wallet: walletAddress,
        blockNumber: block.number,
      });
      if (read) {
        vendor = read.vendor;
        dg = read.dg;
        dgDecimals = read.dgDecimals;
      }
    } catch {
      vendor = undefined;
    }
  }
  return {
    walletAddress,
    chainId: 8453,
    blockNumber: block.number,
    timestamp: block.timestamp,
    up: up as bigint,
    eth,
    usdc: usdc as bigint,
    dg,
    upDecimals: upDecimals as number,
    dgDecimals,
    vendor,
  };
}
