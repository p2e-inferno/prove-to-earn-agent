import { namehash, parseAbi, type Address, type PublicClient } from "viem";
import { mainnet } from "viem/chains";
import { EnsIdentityError } from "./errors";

// https://docs.ens.domains/ensv2/permissioned-resolver/.
export const permissionedResolverAbi = parseAbi([
  "function setAddress(bytes name, uint256 coinType, bytes addressBytes)",
  "function setText(bytes name, string key, string value)",
  "function multicall(bytes[] calls) returns (bytes[])",
  "function getRecordId(bytes32 node) view returns (uint256)",
]);

// ENS records live on Ethereum mainnet whatever chain the agent executes on.
export const ENS_IDENTITY_CHAIN_ID = mainnet.id;

export type ResolverReader = Pick<PublicClient, "getEnsResolver" | "readContract">;

export async function verifyResolver({
  client,
  name,
  resolver,
}: {
  client: Pick<PublicClient, "getEnsResolver">;
  name: string;
  resolver: Address;
}): Promise<void> {
  const observed = await client.getEnsResolver({ name });
  if (observed?.toLowerCase() !== resolver.toLowerCase())
    throw new EnsIdentityError("ENS_RESOLVER_MISMATCH");
}

// A non-zero record id means the name already has records this publisher must not overwrite.
export async function assertNameAvailable({
  client,
  name,
  resolver,
}: {
  client: Pick<PublicClient, "readContract">;
  name: string;
  resolver: Address;
}): Promise<void> {
  const existing = await client.readContract({
    address: resolver,
    abi: permissionedResolverAbi,
    functionName: "getRecordId",
    args: [namehash(name)],
  });
  if (existing !== 0n) throw new EnsIdentityError("ENS_NAME_UNAVAILABLE");
}
