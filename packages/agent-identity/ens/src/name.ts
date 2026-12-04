import { toHex, type Hex } from "viem";
import { normalize, packetToBytes } from "viem/ens";
import { EnsIdentityError } from "./errors";

export const AGENT_ENS_PARENT = "p2einferno.eth";

export function proposedAgentEnsName(
  displayName: string,
  parentName: string = AGENT_ENS_PARENT,
): string {
  const label = displayName.trim().replace(/\s+/g, "-");
  if (!label || label.includes(".")) throw new EnsIdentityError("INVALID_AGENT_NAME");
  const parent = normalize(parentName);
  const name = normalize(`${label}.${parent}`);
  if (name.split(".").length !== parent.split(".").length + 1)
    throw new EnsIdentityError("INVALID_AGENT_NAME");
  return name;
}

// Resolver setters take the DNS wire-format name, not the namehash.
export function dnsEncodeName(name: string): Hex {
  return toHex(packetToBytes(name));
}

export function agentProfileUrl(origin: string, ensName: string): string {
  return `${new URL(origin).origin}/agents/${encodeURIComponent(ensName)}`;
}
