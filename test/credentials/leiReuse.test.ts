import { expect, test, vi } from "vitest";
import { ageLimits, readAgeSetting } from "../../src/credentials/ages.js";
import { inCodeDomainRecipe } from "../../src/credentials/recipes.js";
import { readCredentials, runOut, type CredentialReadInput } from "../../src/credentials/read.js";
import type { SavedPass } from "../../src/credentials/types.js";
import { credentialWords } from "../../src/credentials/words.js";

// Model a release which recognizes the saved result's recipe. No web read or wallet.
vi.mock("../../src/credentials/requirement.js", () => ({
  RELEASE_RECIPES: Object.freeze({ domain: null, lei: 1 }),
}));

const checkedBy = "did:demos:agent:" + "a".repeat(64);
const claim = "lei:5493001KJTIIGC8Y1R12", method = "consensus-backed-proxy";
const at = Date.UTC(2026, 0, 1), day = 86_400_000;
const pass: SavedPass = {
  checkedBy, claim, method, recipeVersion: 1, recipeSource: "signed", account: null,
  data: { legalName: "Example", registrationStatus: "ISSUED", jurisdiction: "DE" },
  verifiedAt: at, fetchedAt: at, validUntil: at + 365 * day, readFor: "first",
  result: { address: "dacs2:first:lei:5493001KJTIIGC8Y1R12:v1", contentHash: "b".repeat(64) },
};
function purchase(age: number, setting?: unknown, seller = "b"): CredentialReadInput {
  const ages = readAgeSetting(setting);
  if (!ages.ok) throw new Error(ages.error.code);
  const signedBy = seller.repeat(64), presentedBy = "did:demos:agent:" + signedBy, jobId = seller + age;
  return {
    jobId, checkedBy, signedBy, requiredDomainMethod: null, evaluatedAt: at + age,
    earlier: null, limits: ageLimits(ages.value), acceptInCode: false,
    bundle: {
      bundleVersion: "1", presentedBy, presentedAt: at + age, sessionNonce: jobId,
      claims: [{ ref: presentedBy }, { ref: claim }],
      presentation: { kind: "siwd", address: presentedBy, message: "test", signature: "test" },
    },
  };
}

test("CRED.lei 14-16/18: use a signed number across sellers within the saved LEI age only", async () => {
  let saved: SavedPass | null = pass;
  const calls: unknown[] = [];
  const deps = {
    domainRecipe: inCodeDomainRecipe(null),
    provenLink: async () => { throw new Error("no domain"); },
    listedLinks: async () => { throw new Error("no social"); },
    savedPass(key: unknown) { calls.push(key); return saved; },
  };
  const input = purchase(day * 89);
  const original = await readCredentials(input, deps);
  expect(original.reused).toEqual([pass]);
  expect(calls).toEqual([{ claim, checkedBy, method }]);
  expect(original.read.credentials[0]).toMatchObject({
    decision: "pass", controlled: false, verifiedAt: at, readFor: "first", countsUntil: at + 90 * day,
  });
  expect(credentialWords(original.read.credentials[0]!, "seller", input.evaluatedAt).words).toContain("1 January 2026");
  expect(runOut(original.read, at + day * 90 + 1)).toEqual([claim]);
  saved = null;
  for (const earlier of [original.read, JSON.parse(JSON.stringify(original.read))]) {
    expect((await readCredentials({ ...input, earlier }, deps)).read).toEqual(original.read);
  }
  expect(calls).toHaveLength(1);
  saved = pass;
  for (const next of [purchase(day * 89, {}, "c"), purchase(day * 90), purchase(day * 100, { all: 90, lei: 180 })]) {
    expect((await readCredentials(next, deps)).reused).toEqual([pass]);
  }
  for (const next of [purchase(day * 90 + 1), purchase(day * 91), purchase(day * 100),
    purchase(day * 100, { all: 180, lei: 30 }), { ...input, earlier: original.read, evaluatedAt: at + 91 * day }]) {
    const answer = await readCredentials(next, deps);
    expect(answer.read.credentials).toEqual([{ claim, standing: "claimed", note: "not-read" }]);
    expect(credentialWords(answer.read.credentials[0]!, "buyer", next.evaluatedAt).words).toBe("Claimed only. It wasn't looked up.");
    expect([answer.keep, answer.drop, answer.reused]).toEqual([[], [], []]);
  }
  for (const damaged of [{ ...pass, result: null }, { ...pass, recipeVersion: 2 },
    { ...pass, data: { ...pass.data, registrationStatus: "LAPSED" } }]) {
    saved = damaged;
    expect((await readCredentials(input, deps)).read.credentials[0]?.standing).toBe("claimed");
  }
});
