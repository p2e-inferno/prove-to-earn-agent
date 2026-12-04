/** @jest-environment node */
import {
  BASE_MAINNET_CHAIN_ID,
  ETHEREUM_MAINNET_CHAIN_ID,
  getClientRpcUrls,
} from "./rpc-config";

const ORIGINAL = { ...process.env };

beforeEach(() => {
  process.env = { ...ORIGINAL };
  delete process.env.ALCHEMY_API_KEY;
  delete process.env.INFURA_API_KEY;
  delete process.env.AGENT_RPC_URL;
});

afterAll(() => {
  process.env = { ...ORIGINAL };
});

it("builds Base and Ethereum mainnet URLs from an Alchemy key", () => {
  process.env.ALCHEMY_API_KEY = "alchemy-key";
  expect(getClientRpcUrls(BASE_MAINNET_CHAIN_ID)[0]).toBe(
    "https://base-mainnet.g.alchemy.com/v2/alchemy-key",
  );
  expect(getClientRpcUrls(ETHEREUM_MAINNET_CHAIN_ID)[0]).toBe(
    "https://eth-mainnet.g.alchemy.com/v2/alchemy-key",
  );
});

it("builds Base and Ethereum mainnet URLs from an Infura key", () => {
  process.env.INFURA_API_KEY = "infura-key";
  expect(getClientRpcUrls(BASE_MAINNET_CHAIN_ID)[0]).toBe(
    "https://base-mainnet.infura.io/v3/infura-key",
  );
  expect(getClientRpcUrls(ETHEREUM_MAINNET_CHAIN_ID)[0]).toBe(
    "https://mainnet.infura.io/v3/infura-key",
  );
});

it("prefers Alchemy when both keys are set", () => {
  process.env.ALCHEMY_API_KEY = "alchemy-key";
  process.env.INFURA_API_KEY = "infura-key";
  expect(getClientRpcUrls(ETHEREUM_MAINNET_CHAIN_ID)).toEqual([
    "https://eth-mainnet.g.alchemy.com/v2/alchemy-key",
    "https://mainnet.infura.io/v3/infura-key",
  ]);
});

it("never sends Ethereum mainnet reads to the Base override", () => {
  process.env.AGENT_RPC_URL = "https://base.example.test";
  expect(getClientRpcUrls(BASE_MAINNET_CHAIN_ID)[0]).toBe("https://base.example.test");
  expect(getClientRpcUrls(ETHEREUM_MAINNET_CHAIN_ID)).toEqual([]);
});

it("falls back to the public Base RPC without a key", () => {
  expect(getClientRpcUrls(BASE_MAINNET_CHAIN_ID)).toEqual(["https://mainnet.base.org"]);
  expect(getClientRpcUrls(ETHEREUM_MAINNET_CHAIN_ID)).toEqual([]);
});
