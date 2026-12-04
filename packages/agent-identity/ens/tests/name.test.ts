import { hexToBytes } from "viem";
import { EnsIdentityError, agentProfileUrl, dnsEncodeName, proposedAgentEnsName } from "../src";

describe("proposedAgentEnsName", () => {
  it("derives a normalized subname of p2einferno.eth", () => {
    expect(proposedAgentEnsName(" Cool Agent ")).toBe("cool-agent.p2einferno.eth");
  });

  it.each(["other.eth", "", "   "])("rejects %j", (displayName) => {
    expect(() => proposedAgentEnsName(displayName)).toThrow(EnsIdentityError);
    expect(() => proposedAgentEnsName(displayName)).toThrow("INVALID_AGENT_NAME");
  });

  it("derives under another parent with the same rules", () => {
    expect(proposedAgentEnsName("Ember", "agents.example.eth")).toBe("ember.agents.example.eth");
  });
});

describe("dnsEncodeName", () => {
  it("uses DNS wire format", () => {
    const bytes = hexToBytes(dnsEncodeName("ember.p2einferno.eth"));
    expect(Array.from(bytes)).toEqual([
      5, ...Buffer.from("ember"),
      10, ...Buffer.from("p2einferno"),
      3, ...Buffer.from("eth"),
      0,
    ]);
  });
});

describe("agentProfileUrl", () => {
  it("builds the public profile link on the origin", () => {
    expect(agentProfileUrl("https://p2einferno.com/app/", "ember.p2einferno.eth")).toBe(
      "https://p2einferno.com/agents/ember.p2einferno.eth",
    );
  });
});
