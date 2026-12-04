/** @jest-environment node */

import { RECENT_SWAPS_QUERY, VENDOR_ACTIVITY_QUERY } from "@vendor/graph-queries";
import { fetchAgentHistory } from "./graph";

const wallet = {
  address: "0xABCDEF" as const,
  publicClient: { getBlockNumber: async () => 1100n },
};
const config = {
  graphGatewayUrl: "https://runner-graph.example/",
  graphUniswapSubgraphId: "uniswap",
  graphVendorSubgraphId: "vendor",
};

const indexed = {
  _meta: { block: { number: 1000 }, hasIndexingErrors: false },
};

beforeEach(() => {
  jest.replaceProperty(process, "env", {
    ...process.env,
    GRAPH_API_KEY: "fixture-key",
    GRAPH_GATEWAY_URL: "https://app-graph.example",
  });
});

afterEach(() => {
  jest.restoreAllMocks();
});

it("reads both history feeds using the runner gateway and server key", async () => {
  const fetchMock = jest
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json({ data: { ...indexed, swaps: [] } }))
    .mockResolvedValueOnce(Response.json({ data: indexed }));

  const history = await fetchAgentHistory(wallet, config);

  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(fetchMock).toHaveBeenNthCalledWith(
    1,
    "https://runner-graph.example/api/subgraphs/id/uniswap",
    expect.objectContaining({
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer fixture-key",
      },
      body: JSON.stringify({
        query: RECENT_SWAPS_QUERY,
        variables: { origins: ["0xabcdef"], first: 10 },
      }),
    }),
  );
  expect(fetchMock).toHaveBeenNthCalledWith(
    2,
    "https://runner-graph.example/api/subgraphs/id/vendor",
    expect.objectContaining({
      method: "POST",
      body: JSON.stringify({
        query: VENDOR_ACTIVITY_QUERY,
        variables: { accounts: ["0xabcdef"], first: 10 },
      }),
    }),
  );
  expect(history.sources.uniswap).toMatchObject({
    available: true,
    lagBlocks: 100,
  });
  expect(history.sources.vendor.available).toBe(true);
});

it("keeps the available feed when the other returns a payment challenge", async () => {
  const fetchMock = jest
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json({}, { status: 402 }))
    .mockResolvedValueOnce(Response.json({ data: indexed }));

  const history = await fetchAgentHistory(wallet, config);

  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(history.sources.uniswap.available).toBe(false);
  expect(history.sources.vendor.available).toBe(true);
});

it("skips both feeds without a server key", async () => {
  delete process.env.GRAPH_API_KEY;
  const fetchMock = jest
    .spyOn(globalThis, "fetch")
    .mockRejectedValue(new Error("Unexpected Graph request"));

  const history = await fetchAgentHistory(wallet, config);

  expect(fetchMock).not.toHaveBeenCalled();
  expect(history.sources.uniswap.available).toBe(false);
  expect(history.sources.vendor.available).toBe(false);
});
