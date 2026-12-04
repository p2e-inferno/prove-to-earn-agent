import { discoverMcpEndpoint, type EnsReader } from "../src";

function stubClient(
  address: string | null | Error,
  texts: Record<string, string | null> = {},
) {
  const getEnsAddress = jest.fn(async () => {
    if (address instanceof Error) throw address;
    return address;
  });
  const getEnsText = jest.fn(
    async ({ key }: { key: string }) => texts[key] ?? null,
  );
  return {
    client: { getEnsAddress, getEnsText } as unknown as EnsReader,
    getEnsAddress,
    getEnsText,
  };
}

describe("discoverMcpEndpoint", () => {
  const trustedOrigin = "https://p2einferno.com";
  const discover = (record: string | null) =>
    discoverMcpEndpoint({
      client: stubClient(null, { "agent-endpoint[mcp]": record }).client,
      parentName: "p2einferno.eth",
      trustedOrigin,
    });

  it("accepts the trusted origin", async () => {
    const result = await discover("https://p2einferno.com/api/mcp");
    expect(result).toEqual({
      url: "https://p2einferno.com/api/mcp",
      record: "https://p2einferno.com/api/mcp",
      reason: null,
    });
  });

  it.each([
    ["a foreign origin", "https://evil.example/api/mcp", /not the trusted/],
    ["a non-https URL", "http://p2einferno.com/api/mcp", /https required/],
    ["garbage", "not a url", /not a valid URL/],
    ["a missing record", null, /no agent-endpoint\[mcp\]/],
  ])("rejects %s", async (_label, record, reason) => {
    const result = await discover(record);
    expect(result.url).toBeNull();
    expect(result.reason).toMatch(reason);
  });

  it("allows http only for a localhost trusted origin", async () => {
    const result = await discoverMcpEndpoint({
      client: stubClient(null, {
        "agent-endpoint[mcp]": "http://localhost:3000/api/mcp",
      }).client,
      trustedOrigin: "http://localhost:3000",
    });
    expect(result.url).toBe("http://localhost:3000/api/mcp");
  });

  it("returns a reason instead of throwing on RPC failure", async () => {
    const client = {
      getEnsAddress: jest.fn(),
      getEnsText: jest.fn().mockRejectedValue(new Error("rpc down")),
    } as unknown as EnsReader;
    const result = await discoverMcpEndpoint({ client, trustedOrigin });
    expect(result.url).toBeNull();
    expect(result.reason).toMatch(/rpc down/);
  });
});
