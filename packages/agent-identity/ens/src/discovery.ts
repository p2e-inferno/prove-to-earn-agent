import { normalize } from "viem/ens";
import { errorMessage, type EnsReader } from "./identity";
import { AGENT_ENS_PARENT } from "./name";

export const DEFAULT_TRUSTED_ORIGIN = "https://p2einferno.com";

export type McpDiscovery =
  | { url: string; record: string; reason: null }
  | { url: null; record: string | null; reason: string };

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

// Credentials only go to the trusted origin, so a record pointing elsewhere is ignored.
export async function discoverMcpEndpoint({
  client,
  parentName = AGENT_ENS_PARENT,
  trustedOrigin = DEFAULT_TRUSTED_ORIGIN,
}: {
  client: EnsReader;
  parentName?: string;
  trustedOrigin?: string;
}): Promise<McpDiscovery> {
  let trusted: string;
  try {
    trusted = new URL(trustedOrigin).origin;
  } catch {
    return {
      url: null,
      record: null,
      reason: `Trusted origin "${trustedOrigin}" is not a valid URL`,
    };
  }

  let record: string | null;
  try {
    record = (await client.getEnsText({
      name: normalize(parentName),
      key: "agent-endpoint[mcp]",
    })) as string | null;
  } catch (error) {
    return {
      url: null,
      record: null,
      reason: `ENS lookup failed: ${errorMessage(error)}`,
    };
  }
  if (!record) {
    return {
      url: null,
      record: null,
      reason: `${parentName} has no agent-endpoint[mcp] record`,
    };
  }

  let url: URL;
  try {
    url = new URL(record);
  } catch {
    return { url: null, record, reason: "Record is not a valid URL" };
  }
  const secure =
    url.protocol === "https:" ||
    (url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname));
  if (!secure) {
    return {
      url: null,
      record,
      reason: `Refusing ${url.protocol} endpoint (https required outside localhost)`,
    };
  }
  if (url.origin !== trusted) {
    return {
      url: null,
      record,
      reason: `Endpoint origin ${url.origin} is not the trusted origin ${trusted}`,
    };
  }
  return { url: url.href, record, reason: null };
}

