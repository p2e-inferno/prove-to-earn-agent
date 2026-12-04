import { randomUUID } from "crypto";
import {
  createWalletClient,
  createPublicClient,
  http,
  keccak256,
  parseTransaction,
  recoverTransactionAddress,
  serializeTransaction,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { privateKeyToAccount, toAccount } from "viem/accounts";
import { base } from "viem/chains";
import type { RunnerConfig } from "./config";
import { walletProviderCall } from "./timeouts";
import { receiptGasCost } from "./receipts";

/**
 * Signer shape x402's EVM scheme consumes. Both wallet providers satisfy it,
 * so payment signing never needs to know which one is in use.
 */
export interface X402Signer {
  readonly address: `0x${string}`;
  signTypedData(message: {
    domain: Record<string, unknown>;
    types: Record<string, unknown>;
    primaryType: string;
    message: Record<string, unknown>;
  }): Promise<`0x${string}`>;
}

/**
 * Narrow wallet surface the runner depends on.
 *
 * Kept small so the provider is swappable: a local key for development, a
 * CDP-custodied account per agent in production. Smart accounts are still NOT
 * usable — they submit UserOperations, and a userOpHash is not a transaction
 * hash, so the gateway's receipt verifiers reject them.
 */
export interface AgentWallet {
  address: Address;
  /** CAIP-2 id of the chain this wallet signs for. */
  caip2: string;
  /** Where the key lives, for reporting and operator sanity. */
  provider: "cdp" | "local";
  x402Signer: X402Signer;
  publicClient: PublicClient;
  sendTransaction(
    tx: {
      to: Address;
      data: `0x${string}`;
      value?: bigint;
    },
    lifecycle?: TransactionLifecycle,
  ): Promise<`0x${string}`>;
  signMessage(message: string): Promise<`0x${string}`>;
  signTypedData(args: {
    domain: Record<string, unknown>;
    types: Record<string, unknown>;
    primaryType: string;
    message: Record<string, unknown>;
  }): Promise<`0x${string}`>;
  waitForReceipt(hash: `0x${string}`): Promise<{
    status: "success" | "reverted";
    gasCostRaw?: string;
    blockNumber?: string;
  }>;
}

export interface PreparedAgentTransaction {
  to: Address;
  data: `0x${string}`;
  value: string;
  nonce: number;
  gas: string;
  maxFeePerGas: string;
  maxPriorityFeePerGas: string;
  chainId: number;
}

export type ExplicitAgentTransaction = {
  to: Address;
  data: Hex;
  value?: bigint;
  nonce: number;
  gas: bigint;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
};

export interface SigningWallet extends AgentWallet {
  signPrepared(
    transaction: ExplicitAgentTransaction,
    idempotencyKey: string,
  ): Promise<{ signedTransaction: Hex; transactionHash: Hex }>;
}

type AgentTransactionSigner = (
  request: Record<string, unknown>,
  prepared: PreparedAgentTransaction,
  idempotencyKey: string,
) => Promise<Hex>;

function explicitSigner(
  sign: AgentTransactionSigner,
): SigningWallet["signPrepared"] {
  return async (transaction, idempotencyKey) => {
    const request = {
      ...transaction,
      value: transaction.value ?? 0n,
      type: "eip1559",
      chainId: base.id,
    };
    const prepared = publicPreparation(request);
    const signedTransaction = await sign(request, prepared, idempotencyKey);
    return { signedTransaction, transactionHash: keccak256(signedTransaction) };
  };
}

export interface TransactionLifecycle {
  beforeSign(prepared: PreparedAgentTransaction): Promise<{
    providerIdempotencyKey: string;
    signedTransaction?: `0x${string}`;
    transactionHash?: `0x${string}`;
  }>;
  persistSigned(input: {
    prepared: PreparedAgentTransaction;
    providerIdempotencyKey: string;
    signedTransaction: `0x${string}`;
    transactionHash: `0x${string}`;
  }): Promise<void>;
  submitted(transactionHash: `0x${string}`): Promise<void>;
  reconciled?(input: {
    transactionHash: `0x${string}`;
    status: "success" | "reverted";
    gasCostRaw?: string;
  }): Promise<void>;
}

// The CDP SDK returns the whole signed transaction in `signature`; only one matching the prepared request and signed by this account is broadcast.
export async function verifiedSignedTransaction(
  signed: Hex,
  prepared: PreparedAgentTransaction,
  address: Address,
): Promise<Hex> {
  const parsed = parseTransaction(signed);
  const matches =
    parsed.type === "eip1559" &&
    parsed.to?.toLowerCase() === prepared.to.toLowerCase() &&
    (parsed.data ?? "0x").toLowerCase() === prepared.data.toLowerCase() &&
    String(parsed.value ?? 0n) === prepared.value &&
    parsed.nonce === prepared.nonce &&
    String(parsed.gas) === prepared.gas &&
    String(parsed.maxFeePerGas) === prepared.maxFeePerGas &&
    String(parsed.maxPriorityFeePerGas) === prepared.maxPriorityFeePerGas &&
    parsed.chainId === prepared.chainId;
  if (!matches) throw new Error("SIGNED_TRANSACTION_MISMATCH");
  const signer = await recoverTransactionAddress({
    serializedTransaction: signed as never,
  });
  if (signer.toLowerCase() !== address.toLowerCase()) {
    throw new Error("SIGNED_TRANSACTION_MISMATCH");
  }
  return signed;
}

function publicPreparation(
  request: Record<string, unknown>,
): PreparedAgentTransaction {
  const required = [
    "to",
    "data",
    "nonce",
    "gas",
    "maxFeePerGas",
    "maxPriorityFeePerGas",
    "chainId",
  ];
  if (
    required.some((key) => request[key] === undefined || request[key] === null)
  ) {
    throw new Error("Prepared transaction is missing an EIP-1559 field");
  }
  return {
    to: request.to as Address,
    data: request.data as `0x${string}`,
    value: String(request.value ?? 0),
    nonce: Number(request.nonce),
    gas: String(request.gas),
    maxFeePerGas: String(request.maxFeePerGas),
    maxPriorityFeePerGas: String(request.maxPriorityFeePerGas),
    chainId: Number(request.chainId),
  };
}

export async function broadcastSigned(
  publicClient: PublicClient,
  signedTransaction: `0x${string}`,
  transactionHash: `0x${string}`,
) {
  try {
    return await publicClient.sendRawTransaction({
      serializedTransaction: signedTransaction,
    });
  } catch (error) {
    try {
      await publicClient.getTransaction({ hash: transactionHash });
      return transactionHash;
    } catch {
      throw error;
    }
  }
}

// Raised only when the transaction certainly never reached the network.
export class TransactionNotSentError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "TransactionNotSentError";
  }
}

// Attaches a lifecycle per send and reports each receipt back to the lifecycle that sent it.
export function withTransactionLifecycle(
  wallet: AgentWallet,
  hooks: {
    lifecycleFor: () => TransactionLifecycle | undefined;
    onNotSent?: (error: TransactionNotSentError) => void;
  },
): AgentWallet {
  const lifecycles = new Map<`0x${string}`, TransactionLifecycle>();
  return {
    ...wallet,
    async sendTransaction(tx) {
      const lifecycle = hooks.lifecycleFor();
      try {
        const hash = await wallet.sendTransaction(tx, lifecycle);
        if (lifecycle) lifecycles.set(hash, lifecycle);
        return hash;
      } catch (error) {
        if (error instanceof TransactionNotSentError) hooks.onNotSent?.(error);
        throw error;
      }
    },
    async waitForReceipt(hash) {
      const receipt = await wallet.waitForReceipt(hash);
      await lifecycles.get(hash)?.reconciled?.({
        transactionHash: hash,
        status: receipt.status,
        gasCostRaw: receipt.gasCostRaw,
      });
      return receipt;
    },
  };
}

async function beforeBroadcast<T>(step: () => Promise<T>) {
  try {
    return await step();
  } catch (error) {
    throw error instanceof TransactionNotSentError
      ? error
      : new TransactionNotSentError(error);
  }
}

async function sendWithSigner(
  clients: {
    walletClient: ReturnType<typeof createWalletClient>;
    publicClient: PublicClient;
    account: Parameters<
      ReturnType<typeof createWalletClient>["prepareTransactionRequest"]
    >[0]["account"];
  },
  signTransaction: AgentTransactionSigner,
  tx: { to: Address; data: `0x${string}`; value?: bigint },
  lifecycle?: TransactionLifecycle,
): Promise<`0x${string}`> {
  const { walletClient, publicClient } = clients;
  const request = await beforeBroadcast(() =>
    walletClient.prepareTransactionRequest({
      account: clients.account,
      chain: base,
      to: tx.to,
      data: tx.data,
      value: tx.value ?? 0n,
      type: "eip1559",
    }),
  );
  const prepared = await beforeBroadcast(async () =>
    publicPreparation(request as unknown as Record<string, unknown>),
  );
  const directive: Awaited<ReturnType<TransactionLifecycle["beforeSign"]>> =
    await beforeBroadcast(async () =>
      lifecycle
        ? lifecycle.beforeSign(prepared)
        : { providerIdempotencyKey: randomUUID() },
    );
  if (directive.transactionHash) {
    const stored = directive.signedTransaction;
    // Stored bytes that do not hash to the recorded transaction are never broadcast.
    if (
      stored &&
      keccak256(stored).toLowerCase() !==
        directive.transactionHash.toLowerCase()
    ) {
      throw new TransactionNotSentError(
        new Error("SIGNED_TRANSACTION_HASH_MISMATCH"),
      );
    }
    const hash = stored
      ? await broadcastSigned(publicClient, stored, directive.transactionHash)
      : directive.transactionHash;
    await lifecycle?.submitted(hash);
    return hash;
  }
  const providerIdempotencyKey = directive.providerIdempotencyKey;
  const signedTransaction = await beforeBroadcast(() =>
    signTransaction(
      request as unknown as Record<string, unknown>,
      prepared,
      providerIdempotencyKey,
    ),
  );
  const transactionHash = keccak256(signedTransaction);
  await beforeBroadcast(async () =>
    lifecycle?.persistSigned({
      prepared,
      providerIdempotencyKey,
      signedTransaction,
      transactionHash,
    }),
  );
  const hash = await broadcastSigned(
    publicClient,
    signedTransaction,
    transactionHash,
  );
  await lifecycle?.submitted(hash);
  return hash;
}

function jsonSafe(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map(jsonSafe);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, jsonSafe(entry)]),
    );
  }
  return value;
}

type TypedFields = Record<string, { name: string; type: string }[]>;

// EIP-712 hashes only declared fields, so dropping undeclared ones never changes the signed digest.
function declaredFields(
  types: TypedFields,
  type: string,
  value: unknown,
): unknown {
  const array = /^(.+)\[\d*\]$/.exec(type);
  if (array) {
    return Array.isArray(value)
      ? value.map((item) => declaredFields(types, array[1]!, item))
      : value;
  }
  const fields = types[type];
  if (!fields || !value || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  return Object.fromEntries(
    fields
      .filter((field) => field.name in record)
      .map((field) => [
        field.name,
        declaredFields(types, field.type, record[field.name]),
      ]),
  );
}

// The CDP API requires an integer chainId and exactly the primary type's fields; ethers-based callers such as the EAS SDK pass bigints and extra fields.
export function cdpTypedData<T extends { domain?: unknown }>(parameters: T): T {
  const safe = jsonSafe(parameters) as T & {
    domain?: { chainId?: unknown };
    types?: TypedFields;
    primaryType?: string;
    message?: unknown;
  };
  const chainId = safe.domain?.chainId;
  if (chainId !== undefined && chainId !== null) {
    safe.domain = { ...safe.domain, chainId: Number(chainId) };
  }
  if (safe.types && safe.primaryType) {
    safe.message = declaredFields(safe.types, safe.primaryType, safe.message);
  }
  return safe;
}

// Chain reads only; opens no signing provider.
export function createReadOnlyClient(config: RunnerConfig): PublicClient {
  return clientsFor(config).publicClient;
}

function clientsFor(config: RunnerConfig) {
  const transport = http(config.rpcUrl);
  return {
    transport,
    publicClient: createPublicClient({
      chain: base,
      transport,
    }) as PublicClient,
  };
}

/**
 * Development wallet: a raw key from the environment.
 *
 * One key is one agent forever, so this cannot serve multiple users. It exists
 * for local runs; production uses the CDP provider below.
 */
export function createLocalWallet(config: RunnerConfig): SigningWallet {
  if (!config.agentPrivateKey) {
    throw new Error(
      "AGENT_PRIVATE_KEY is required for the local wallet provider",
    );
  }

  const account = privateKeyToAccount(config.agentPrivateKey as `0x${string}`);
  const { transport, publicClient } = clientsFor(config);
  const walletClient = createWalletClient({ account, chain: base, transport });

  return {
    address: account.address,
    caip2: `eip155:${config.chainId}`,
    provider: "local",
    x402Signer: account as unknown as X402Signer,
    publicClient,
    signPrepared: explicitSigner((request) =>
      account.signTransaction(request as never),
    ),

    sendTransaction: (tx, lifecycle) =>
      sendWithSigner(
        { walletClient, publicClient, account },
        (request) => account.signTransaction(request as never),
        tx,
        lifecycle,
      ),

    async signMessage(message) {
      return walletClient.signMessage({ account, message });
    },

    async signTypedData(args) {
      return walletClient.signTypedData({ account, ...args } as never);
    },

    async waitForReceipt(hash) {
      const receipt = await publicClient.waitForTransactionReceipt({
        hash,
        confirmations: 1,
      });
      return {
        status: receipt.status,
        gasCostRaw: receiptGasCost(receipt).toString(),
        blockNumber: receipt.blockNumber.toString(),
      };
    },
  };
}

/**
 * Production wallet: a CDP-custodied account, one per agent.
 *
 * `getOrCreateAccount({ name })` is what makes this multi-tenant — each
 * registered agent gets its own address derived from its own name, and the key
 * never exists in this process or in an env var. An env-var key would mean one
 * agent for the whole platform.
 */
export async function createCdpWallet(
  config: RunnerConfig,
): Promise<SigningWallet> {
  if (!config.providerAccountName) {
    throw new Error("A CDP provider account name is required");
  }

  const { CdpClient } = await import("@coinbase/cdp-sdk");

  // Credentials resolve from CDP_API_KEY_ID / CDP_API_KEY_SECRET /
  // CDP_WALLET_SECRET unless passed explicitly.
  const cdp = new CdpClient();
  const cdpAccount = await walletProviderCall(
    cdp.evm.getOrCreateAccount({ name: config.providerAccountName }),
  );
  // Every signature is a CDP API call; the SDK exposes no timeout of its own.
  const signer = {
    address: cdpAccount.address,
    signMessage: (parameters: Parameters<typeof cdpAccount.signMessage>[0]) =>
      walletProviderCall(cdpAccount.signMessage(parameters)),
    signTransaction: (
      transaction: Parameters<typeof cdpAccount.signTransaction>[0],
    ) => walletProviderCall(cdpAccount.signTransaction(transaction)),
    signTypedData: (
      parameters: Parameters<typeof cdpAccount.signTypedData>[0],
    ) =>
      walletProviderCall(
        cdpAccount.signTypedData(cdpTypedData(parameters) as never),
      ),
  };

  const viemAccount = toAccount(signer as never);
  const { transport, publicClient } = clientsFor(config);
  const walletClient = createWalletClient({
    account: viemAccount,
    chain: base,
    transport,
  });

  const signCdpTransaction: AgentTransactionSigner = async (
    request,
    prepared,
    idempotencyKey,
  ) => {
    const signed = await walletProviderCall(
      cdp.evm.signTransaction({
        address: cdpAccount.address,
        transaction: serializeTransaction(request as never),
        idempotencyKey,
      }),
    );
    return verifiedSignedTransaction(
      signed.signature,
      prepared,
      cdpAccount.address as Address,
    );
  };

  return {
    address: cdpAccount.address as Address,
    caip2: `eip155:${config.chainId}`,
    provider: "cdp",
    // The CDP signer already exposes { address, signTypedData }, which is the
    // signer shape x402 wants. Using it directly avoids
    // `@coinbase/cdp-sdk/x402`, whose eager `@x402/svm` require conflicts with
    // the `@solana/kit` version Privy pins in the web app.
    x402Signer: signer as unknown as X402Signer,
    publicClient,
    signPrepared: explicitSigner(signCdpTransaction),

    sendTransaction: (tx, lifecycle) =>
      sendWithSigner(
        { walletClient, publicClient, account: viemAccount },
        signCdpTransaction,
        tx,
        lifecycle,
      ),

    async signMessage(message) {
      return walletClient.signMessage({ account: viemAccount, message });
    },

    async signTypedData(args) {
      return walletClient.signTypedData({
        account: viemAccount,
        ...args,
      } as never);
    },

    async waitForReceipt(hash) {
      const receipt = await publicClient.waitForTransactionReceipt({
        hash,
        confirmations: 1,
      });
      return {
        status: receipt.status,
        gasCostRaw: receiptGasCost(receipt).toString(),
        blockNumber: receipt.blockNumber.toString(),
      };
    },
  };
}

export async function createAgentWallet(
  config: RunnerConfig,
): Promise<AgentWallet> {
  return config.walletProvider === "cdp"
    ? createCdpWallet(config)
    : createLocalWallet(config);
}

/** Kept for callers that still construct a local wallet directly. */
export const createEoaWallet = createLocalWallet;
