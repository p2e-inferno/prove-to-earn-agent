/** @jest-environment node */

const getOrCreateAccount = jest.fn();

jest.mock("@coinbase/cdp-sdk", () => ({
  CdpClient: jest.fn().mockImplementation(() => ({
    evm: { getOrCreateAccount, signTransaction: jest.fn() },
  })),
}));

import { hashTypedData } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  TransactionNotSentError,
  createCdpWallet,
  createLocalWallet,
  verifiedSignedTransaction,
} from "./wallet";
import { AGENT_REQUEST_TIMEOUT_MS, WALLET_PROVIDER_TIMEOUT } from "./timeouts";
import type { RunnerConfig } from "./config";

const config = {
  providerAccountName: "agent-account",
  chainId: 8453,
  rpcUrl: "https://rpc.test",
} as RunnerConfig;

describe("createCdpWallet timeouts", () => {
  afterEach(() => jest.useRealTimers());

  it("fails with a named code when the provider never returns the account", async () => {
    jest.useFakeTimers();
    getOrCreateAccount.mockReturnValue(new Promise(() => {}));

    const pending = createCdpWallet(config);
    const assertion = expect(pending).rejects.toThrow(WALLET_PROVIDER_TIMEOUT);
    await jest.advanceTimersByTimeAsync(AGENT_REQUEST_TIMEOUT_MS);

    await assertion;
  });

  it("bounds the x402 payment signature by the same limit", async () => {
    jest.useFakeTimers();
    getOrCreateAccount.mockResolvedValue({
      address: "0x1111111111111111111111111111111111111111",
      signMessage: jest.fn(),
      signTransaction: jest.fn(),
      signTypedData: jest.fn().mockReturnValue(new Promise(() => {})),
    });

    const wallet = await createCdpWallet(config);
    const pending = wallet.x402Signer.signTypedData({
      domain: {},
      types: {},
      primaryType: "Payment",
      message: {},
    });
    const assertion = expect(pending).rejects.toThrow(WALLET_PROVIDER_TIMEOUT);
    await jest.advanceTimersByTimeAsync(AGENT_REQUEST_TIMEOUT_MS);

    await assertion;
  });
});

describe("verifiedSignedTransaction", () => {
  const signer = privateKeyToAccount(`0x${"11".repeat(32)}`);
  const stranger = privateKeyToAccount(`0x${"22".repeat(32)}`);
  const prepared = {
    to: "0x3333333333333333333333333333333333333333" as const,
    data: "0xabcdef" as const,
    value: "0",
    nonce: 7,
    gas: "210000",
    maxFeePerGas: "2000000",
    maxPriorityFeePerGas: "1000",
    chainId: 8453,
  };
  const sign = (account = signer, overrides: Record<string, unknown> = {}) =>
    account.signTransaction({
      type: "eip1559",
      to: prepared.to,
      data: prepared.data,
      value: 0n,
      nonce: prepared.nonce,
      gas: BigInt(prepared.gas),
      maxFeePerGas: BigInt(prepared.maxFeePerGas),
      maxPriorityFeePerGas: BigInt(prepared.maxPriorityFeePerGas),
      chainId: prepared.chainId,
      ...overrides,
    });

  it("accepts the signed transaction the provider returns for the prepared request", async () => {
    const signed = await sign();
    await expect(
      verifiedSignedTransaction(signed, prepared, signer.address),
    ).resolves.toBe(signed);
  });

  it("refuses a transaction that differs from the prepared request", async () => {
    const signed = await sign(signer, {
      to: "0x4444444444444444444444444444444444444444",
    });
    await expect(
      verifiedSignedTransaction(signed, prepared, signer.address),
    ).rejects.toThrow("SIGNED_TRANSACTION_MISMATCH");
  });

  it("refuses a transaction signed by another account", async () => {
    const signed = await sign(stranger);
    await expect(
      verifiedSignedTransaction(signed, prepared, signer.address),
    ).rejects.toThrow("SIGNED_TRANSACTION_MISMATCH");
  });

  it("refuses a bare signature instead of a signed transaction", async () => {
    const bare = await signer.signMessage({ message: "not a transaction" });
    await expect(
      verifiedSignedTransaction(bare, prepared, signer.address),
    ).rejects.toThrow();
  });
});

describe("sending a transaction", () => {
  it("reports a failure before broadcast as never sent", async () => {
    const wallet = createLocalWallet({
      ...config,
      walletProvider: "local",
      agentPrivateKey: `0x${"11".repeat(32)}`,
      rpcUrl: "http://127.0.0.1:1",
    } as RunnerConfig);

    await expect(
      wallet.sendTransaction({
        to: "0x3333333333333333333333333333333333333333",
        data: "0x",
      }),
    ).rejects.toBeInstanceOf(TransactionNotSentError);
  });
});

describe("signing typed data with the CDP wallet", () => {
  it("sends an integer chainId and decimal-string integers, as the CDP API requires", async () => {
    const signTypedData = jest.fn().mockResolvedValue(`0x${"11".repeat(65)}`);
    getOrCreateAccount.mockResolvedValue({
      address: "0x1111111111111111111111111111111111111111",
      signMessage: jest.fn(),
      signTransaction: jest.fn(),
      signTypedData,
    });
    const wallet = await createCdpWallet(config);

    await wallet.signTypedData({
      domain: {
        name: "EAS",
        version: "1.2.0",
        chainId: 8453n,
        verifyingContract: "0x4200000000000000000000000000000000000021",
      },
      types: {
        Attest: [
          { name: "attester", type: "address" },
          { name: "deadline", type: "uint64" },
          { name: "nonce", type: "uint256" },
        ],
      },
      primaryType: "Attest",
      message: {
        attester: "0x1111111111111111111111111111111111111111",
        deadline: 1790900000n,
        nonce: 5n,
      },
    });

    const sent = signTypedData.mock.calls[0]![0];
    expect(sent.domain.chainId).toBe(8453);
    expect(sent.message).toMatchObject({ deadline: "1790900000", nonce: "5" });
  });

  it("sends only the primary type's fields, which leaves the signed digest unchanged", async () => {
    const signTypedData = jest.fn().mockResolvedValue(`0x${"11".repeat(65)}`);
    getOrCreateAccount.mockResolvedValue({
      address: "0x1111111111111111111111111111111111111111",
      signMessage: jest.fn(),
      signTransaction: jest.fn(),
      signTypedData,
    });
    const wallet = await createCdpWallet(config);
    const domain = {
      name: "EAS",
      version: "1.0.1",
      chainId: 8453n,
      verifyingContract: "0x4200000000000000000000000000000000000021",
    } as const;
    const types = {
      Attest: [
        { name: "schema", type: "bytes32" },
        { name: "recipient", type: "address" },
        { name: "expirationTime", type: "uint64" },
        { name: "revocable", type: "bool" },
        { name: "refUID", type: "bytes32" },
        { name: "data", type: "bytes" },
        { name: "nonce", type: "uint256" },
      ],
    } as const;
    // The EAS SDK adds attester to the message even for the legacy Attest type, which does not declare it.
    const message = {
      attester: "0x1111111111111111111111111111111111111111",
      schema: `0x${"ab".repeat(32)}`,
      recipient: "0x2222222222222222222222222222222222222222",
      expirationTime: 0n,
      revocable: false,
      refUID: `0x${"00".repeat(32)}`,
      data: "0x1234",
      nonce: 3n,
    } as const;

    await wallet.signTypedData({
      domain,
      types,
      primaryType: "Attest",
      message,
    });

    const sent = signTypedData.mock.calls[0]![0];
    expect(Object.keys(sent.message).sort()).toEqual(
      types.Attest.map((field) => field.name).sort(),
    );
    expect(
      hashTypedData({
        domain: sent.domain,
        types,
        primaryType: "Attest",
        message: sent.message,
      }),
    ).toBe(hashTypedData({ domain, types, primaryType: "Attest", message }));
  });
});
