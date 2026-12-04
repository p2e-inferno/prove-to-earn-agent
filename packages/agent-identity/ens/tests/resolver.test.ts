import { namehash } from "viem";
import { assertNameAvailable, permissionedResolverAbi, verifyResolver } from "../src";

const resolver = "0x3333333333333333333333333333333333333333";
const name = "ember.p2einferno.eth";

describe("verifyResolver", () => {
  it("accepts the configured resolver, case-insensitively", async () => {
    const getEnsResolver = jest.fn(async () => resolver.toUpperCase().replace("0X", "0x"));
    await expect(verifyResolver({ client: { getEnsResolver } as never, name, resolver })).resolves.toBeUndefined();
    expect(getEnsResolver).toHaveBeenCalledWith({ name });
  });

  it.each([["another resolver", "0x4444444444444444444444444444444444444444"], ["no resolver", null]])(
    "refuses %s",
    async (_label, observed) => {
      const client = { getEnsResolver: jest.fn(async () => observed) };
      await expect(verifyResolver({ client: client as never, name, resolver })).rejects.toMatchObject({
        code: "ENS_RESOLVER_MISMATCH",
      });
    },
  );
});

describe("assertNameAvailable", () => {
  it("reads the record id of the name's node", async () => {
    const readContract = jest.fn(async () => 0n);
    await assertNameAvailable({ client: { readContract } as never, name, resolver });
    expect(readContract).toHaveBeenCalledWith({
      address: resolver,
      abi: permissionedResolverAbi,
      functionName: "getRecordId",
      args: [namehash(name)],
    });
  });

  it("refuses to overwrite a name that already has records", async () => {
    const client = { readContract: jest.fn(async () => 1n) };
    await expect(assertNameAvailable({ client: client as never, name, resolver })).rejects.toThrow(
      "ENS_NAME_UNAVAILABLE",
    );
  });
});
