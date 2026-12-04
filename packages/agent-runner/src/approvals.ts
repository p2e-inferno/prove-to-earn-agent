import { encodeFunctionData } from "viem";
import {
  checkErc20ApprovalForPermit2,
  checkPermit2Allowance,
} from "@vendor/uniswap/permit2";
import { PERMIT2_ABI } from "@vendor/uniswap/abi/permit2";
import { ERC20_ABI } from "@vendor/blockchain/abi-definitions";
import { UNISWAP_ADDRESSES } from "@vendor/uniswap/constants";
import type { ActionContext } from "./actions/types";
import type { AgentWallet } from "./wallet";

const MAX_UINT256 = (1n << 256n) - 1n;
const MAX_UINT160 = (1n << 160n) - 1n;
const MAX_UINT48 = (1n << 48n) - 1n;

/** Re-approve before the allowance is close enough to expire mid-swap. */
const EXPIRY_BUFFER_SECONDS = 3600;

export interface ApprovalStep {
  step:
    | "erc20-permit2"
    | "erc20-permit2-reset"
    | "permit2-router"
    | "erc20-spender"
    | "erc20-spender-reset";
  txHash: `0x${string}`;
}

export type ApprovalStepId = ApprovalStep["step"];

export interface PlannedApproval {
  step: ApprovalStepId;
  call: { to: `0x${string}`; data: `0x${string}` };
}

type AllowanceReader = Pick<AgentWallet, "publicClient" | "address">;

const REVERT_MESSAGES: Record<ApprovalStepId, (token: string) => string> = {
  "erc20-permit2-reset": (token) => `Allowance reset reverted for ${token}`,
  "erc20-spender-reset": (token) => `Allowance reset reverted for ${token}`,
  "erc20-permit2": () => "ERC20 approval for Permit2 reverted",
  "permit2-router": () => "Permit2 router approval reverted",
  "erc20-spender": (token) => `Token approval reverted for ${token}`,
};

function erc20Approve(
  token: `0x${string}`,
  spender: `0x${string}`,
  amount: bigint,
): PlannedApproval["call"] {
  return {
    to: token,
    data: encodeFunctionData({
      abi: ERC20_ABI,
      functionName: "approve",
      args: [spender, amount],
    }),
  };
}

/**
 * Known-spender approvals are granted at maximum once and reused across every
 * later run, so a pre-existing allowance is normally 0 or already the max. A
 * smaller nonzero legacy allowance must be reset to zero first because most
 * ERC-20s refuse to raise a nonzero allowance directly; that reset is its own
 * auditable step.
 */
function planErc20Approval(
  token: `0x${string}`,
  spender: `0x${string}`,
  allowance: bigint,
  amount: bigint,
  resetStep: "erc20-permit2-reset" | "erc20-spender-reset",
  approveStep: "erc20-permit2" | "erc20-spender",
): PlannedApproval[] {
  if (allowance >= amount) return [];
  const planned: PlannedApproval[] = [];
  if (allowance > 0n) {
    planned.push({ step: resetStep, call: erc20Approve(token, spender, 0n) });
  }
  planned.push({
    step: approveStep,
    call: erc20Approve(token, spender, MAX_UINT256),
  });
  return planned;
}

/**
 * The approvals needed to sell `tokenIn` through the Universal Router: none
 * for native ETH, else ERC20.approve(Permit2) then Permit2.approve(router),
 * always against the platform's registered addresses. The two allowances are
 * independent, so both are read before anything is sent.
 */
export async function planSwapApprovals(
  reader: AllowanceReader,
  tokenIn: `0x${string}`,
  amountIn: bigint,
  isNativeEthIn: boolean,
): Promise<PlannedApproval[]> {
  if (isNativeEthIn) return [];

  const permit2 = UNISWAP_ADDRESSES.permit2 as `0x${string}`;
  const router = UNISWAP_ADDRESSES.universalRouter as `0x${string}`;
  const owner = reader.address as `0x${string}`;

  const erc20Allowance = await checkErc20ApprovalForPermit2(
    reader.publicClient,
    tokenIn,
    owner,
    permit2,
  );
  const planned = planErc20Approval(
    tokenIn,
    permit2,
    erc20Allowance,
    amountIn,
    "erc20-permit2-reset",
    "erc20-permit2",
  );

  const permit2Allowance = await checkPermit2Allowance(
    reader.publicClient,
    permit2,
    owner,
    tokenIn,
    router,
  );
  const nowSeconds = Math.floor(Date.now() / 1000);
  const expiresSoon =
    permit2Allowance.expiration < nowSeconds + EXPIRY_BUFFER_SECONDS;
  if (permit2Allowance.amount < amountIn || expiresSoon) {
    planned.push({
      step: "permit2-router",
      call: {
        to: permit2,
        data: encodeFunctionData({
          abi: PERMIT2_ABI,
          functionName: "approve",
          args: [tokenIn, router, MAX_UINT160, Number(MAX_UINT48)],
        }),
      },
    });
  }
  return planned;
}

/**
 * The approvals needed for `spender` to pull `amount` of `token` directly
 * (plain ERC-20, as the DG vendor does). `spender` is always a
 * server-registered address from the caller's action config.
 */
export async function planErc20Allowance(
  reader: AllowanceReader,
  token: `0x${string}`,
  spender: `0x${string}`,
  amount: bigint,
): Promise<PlannedApproval[]> {
  const allowance = (await reader.publicClient.readContract({
    address: token,
    abi: ERC20_ABI,
    functionName: "allowance",
    args: [reader.address as `0x${string}`, spender],
  })) as bigint;
  return planErc20Approval(
    token,
    spender,
    allowance,
    amount,
    "erc20-spender-reset",
    "erc20-spender",
  );
}

export async function executeApprovals(
  wallet: AgentWallet,
  planned: readonly PlannedApproval[],
  onApproval?: ActionContext["onApprovalTransaction"],
): Promise<ApprovalStep[]> {
  const steps: ApprovalStep[] = [];
  for (const { step, call } of planned) {
    await onApproval?.({ step });
    const txHash = await wallet.sendTransaction(call);
    await onApproval?.({ step, txHash });
    const receipt = await wallet.waitForReceipt(txHash);
    if (receipt.status !== "success") {
      throw new Error(`${REVERT_MESSAGES[step](call.to)} (${txHash})`);
    }
    steps.push({ step, txHash });
  }
  return steps;
}

export async function ensureSwapApprovals(
  wallet: AgentWallet,
  tokenIn: `0x${string}`,
  amountIn: bigint,
  isNativeEthIn: boolean,
  onApproval?: ActionContext["onApprovalTransaction"],
): Promise<ApprovalStep[]> {
  return executeApprovals(
    wallet,
    await planSwapApprovals(wallet, tokenIn, amountIn, isNativeEthIn),
    onApproval,
  );
}

export async function ensureErc20Allowance(
  wallet: AgentWallet,
  token: `0x${string}`,
  spender: `0x${string}`,
  amount: bigint,
  onApproval?: ActionContext["onApprovalTransaction"],
): Promise<ApprovalStep[]> {
  return executeApprovals(
    wallet,
    await planErc20Allowance(wallet, token, spender, amount),
    onApproval,
  );
}
