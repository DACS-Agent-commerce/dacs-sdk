import { generateKeyPairSync } from "node:crypto";
import { expect, test } from "vitest";
import type { IdentityBundle } from "../../src/artifacts/types.js";
import { ageLimits, readAgeSetting } from "../../src/credentials/ages.js";
import { readCredentials } from "../../src/credentials/read.js";
import { inCodeDomainRecipe } from "../../src/credentials/recipes.js";
import { credentialWords } from "../../src/credentials/words.js";
import { rawPublicKey } from "../../src/crypto/ed25519Verify.js";

const AT = Date.UTC(2026, 10, 3);
const account = Buffer.from(rawPublicKey(generateKeyPairSync("ed25519").publicKey)).toString("hex");
const did = `did:demos:agent:${account}`, lei = "lei:5493001KJTIIGC8Y1R12";
const setting = readAgeSetting(undefined);
if (!setting.ok) throw new Error("no default ages");
const limits = ageLimits(setting.value);

// CRED.lei 9: nothing is asked for a number that nobody demanded, also on a repeat and in the next purchase.
test("an LEI that nobody demanded is shown as claimed only and nothing is looked up for it", async () => {
  const asked: string[] = [];
  const ask = (name: string) => () => { asked.push(name); throw new Error(name + " must not be asked"); };
  const deps = { listedLinks: ask("node"), provenLink: ask("proof"), savedPass: ask("kept pass"), domainRecipe: inCodeDomainRecipe(null) };
  const read = async (jobId: string, earlier: Awaited<ReturnType<typeof readCredentials>>["read"] | null, at = AT) => {
    const bundle: IdentityBundle = { bundleVersion: "1", presentedBy: did, presentedAt: AT, sessionNonce: jobId, claims: [{ ref: did }, { ref: lei }],
      presentation: { kind: "per-claim", signatures: [{ ref: did, signature: "A".repeat(86) }] } };
    return readCredentials({ jobId, checkedBy: `did:demos:agent:${"c".repeat(64)}`, signedBy: account, bundle, requiredDomainMethod: null,
      limits, earlier, evaluatedAt: at, acceptInCode: false }, deps);
  };
  const first = await read("job-1", null);
  const later = AT + 400 * 86_400_000;
  for (const answer of [first, await read("job-1", first.read, later), await read("job-2", null, later)]) {
    expect(answer.read.credentials).toEqual([{ standing: "claimed", claim: lei, note: "not-read" }]);
    expect(answer.keep).toEqual([]);
    const { words, detail } = credentialWords(answer.read.credentials[0]!, "seller", answer.read.judgedAt);
    expect(JSON.stringify([words, detail])).not.toMatch(/proven|out of date/i);
  }
  expect(asked).toEqual([]);
});
