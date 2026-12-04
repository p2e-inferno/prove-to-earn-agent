import { decodeEventLog, isAddressEqual, parseAbi, type Hex } from "viem";
import { ERC20_TRANSFER_EVENT } from "@vendor/blockchain/abi-definitions";
import { assetAmount, type Asset, type AssetAmount } from "./actions/types";

const WRAPPED_NATIVE_WITHDRAWAL_EVENT = parseAbi([
  "event Withdrawal(address indexed src, uint256 wad)",
]);

export interface ReceiptLog {
  address: string;
  topics: readonly Hex[];
  data: Hex;
}

export interface KnownToken {
  asset: Asset;
  tokenAddress: `0x${string}`;
  decimals: number;
}

export interface NativeUnwrap {
  wrappedToken: `0x${string}`;
  unwrapper: `0x${string}`;
}

function inboundTransfer(
  log: ReceiptLog,
  wallet: `0x${string}`,
): bigint | null {
  // ERC-721 Transfer shares the signature but indexes a fourth topic.
  if (log.topics.length !== 3) return null;
  try {
    const decoded = decodeEventLog({
      abi: ERC20_TRANSFER_EVENT,
      data: log.data,
      topics: log.topics as [Hex, ...Hex[]],
    });
    return isAddressEqual(decoded.args.to, wallet) ? decoded.args.value : null;
  } catch {
    return null;
  }
}

function unwrappedNative(
  logs: readonly ReceiptLog[],
  unwrap: NativeUnwrap,
): bigint {
  let total = 0n;
  for (const log of logs) {
    if (!isAddressEqual(log.address as `0x${string}`, unwrap.wrappedToken)) {
      continue;
    }
    try {
      const decoded = decodeEventLog({
        abi: WRAPPED_NATIVE_WITHDRAWAL_EVENT,
        data: log.data,
        topics: log.topics as [Hex, ...Hex[]],
      });
      if (isAddressEqual(decoded.args.src, unwrap.unwrapper)) {
        total += decoded.args.wad;
      }
    } catch {
      continue;
    }
  }
  return total;
}

// Native ETH leaves no Transfer log, so it is read from the wrapped-token withdrawal the router sweeps to the wallet.
export function receivedFromLogs(
  logs: readonly ReceiptLog[],
  wallet: `0x${string}`,
  tokens: readonly KnownToken[],
  spentAsset?: Asset,
  nativeOut?: NativeUnwrap,
): AssetAmount | null {
  const totals = new Map<Asset, bigint>();

  for (const log of logs) {
    const token = tokens.find((known) =>
      isAddressEqual(known.tokenAddress, log.address as `0x${string}`),
    );
    if (!token || token.asset === spentAsset) continue;
    const value = inboundTransfer(log, wallet);
    if (value) totals.set(token.asset, (totals.get(token.asset) ?? 0n) + value);
  }

  for (const token of tokens) {
    const raw = totals.get(token.asset);
    if (raw && raw > 0n) {
      return assetAmount(token.asset, raw, token.decimals, token.tokenAddress);
    }
  }

  if (nativeOut && spentAsset !== "ETH") {
    const native = unwrappedNative(logs, nativeOut);
    if (native > 0n) return assetAmount("ETH", native, 18, null);
  }
  return null;
}

export interface GasReceipt {
  gasUsed: bigint;
  effectiveGasPrice: bigint;
  l1Fee?: bigint | null;
}

// Base charges each transaction an L1 data fee on top of its L2 execution gas.
export function receiptGasCost(receipt: GasReceipt): bigint {
  return receipt.gasUsed * receipt.effectiveGasPrice + (receipt.l1Fee ?? 0n);
}
