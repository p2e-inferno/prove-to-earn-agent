import { AgentLookupError, createAgentLookup } from "../src";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

it("calls the public lookup endpoint with the encoded name and offset", async () => {
  const fetch = jest.fn(async () => json(200, { identity: { name: "ember.p2einferno.eth" } }));
  const lookup = createAgentLookup({ baseUrl: "https://p2einferno.com/", fetch });

  await expect(lookup("ember.p2einferno.eth", 20)).resolves.toMatchObject({
    identity: { name: "ember.p2einferno.eth" },
  });
  expect(fetch).toHaveBeenCalledWith(
    "https://p2einferno.com/api/agents/lookup?name=ember.p2einferno.eth&offset=20",
    { headers: { accept: "application/json" } },
  );
});

it("uses same-origin requests by default", async () => {
  const fetch = jest.fn(async () => json(200, {}));
  await createAgentLookup({ fetch })("a b.eth", 0);
  expect(fetch).toHaveBeenCalledWith("/api/agents/lookup?name=a%20b.eth&offset=0", expect.anything());
});

it("surfaces the endpoint's error code and status", async () => {
  const fetch = jest.fn(async () => json(429, { error: "RATE_LIMITED" }));
  const failure = createAgentLookup({ fetch })("ember.p2einferno.eth", 0);
  await expect(failure).rejects.toBeInstanceOf(AgentLookupError);
  await expect(failure).rejects.toMatchObject({ status: 429, code: "RATE_LIMITED" });
});
