import { expect, test } from "vitest";
import { aggregatePresenceAwareCompositeVerification as aggregate } from "../../src/agent/compositeVerification.js";
import type { IdentityBundle } from "../../src/artifacts/types.js";
import { BASE_REQUIREMENT, describeRequirement } from "../../src/credentials/requirement.js";
import { credentialAt } from "../../src/credentials/saved.js";
import { credentialWords } from "../../src/credentials/words.js";

const did = "did:demos:agent:" + "a".repeat(64);
const bundle: IdentityBundle = {
  bundleVersion: "1", presentedBy: did, presentedAt: 1,
  claims: [{ ref: did }, { ref: "domain:one.example" }, { ref: "cci-web2:github:example" }],
  presentation: { kind: "siwd", address: did, message: "test", signature: "test" },
};
const input = { bundle, evaluatedAt: 2, presentedClaimControlled: true, requirement: BASE_REQUIREMENT };
const domain = { scheme: "domain", verificationRequired: true, maxAge: 7776000 };
const claim = { scheme: "cci-web2", verificationRequired: false };

test("CRED.require 6/7: optional failures cannot replace the decision on the base", () => {
  const stale = credentialAt({ decision: "pass", reason: "authenticated", validUntil: 100, countsUntil: 1 }, 2);
  expect(stale.reason).toBe("older-than-limit");
  for (const decision of ["fail", "indeterminate", "error", stale.decision, null] as const) {
    const verified = decision === null ? [] : [{ decision, requirement: domain, claimRef: "domain:one.example" }];
    expect(aggregate({ ...input, verified })).toBe("pass");
    if (decision === "indeterminate") {
      const requirement = { ...BASE_REQUIREMENT, required: [...BASE_REQUIREMENT.required, domain] };
      expect(aggregate({ ...input, requirement, verified })).toBe("indeterminate");
    }
  }
});

test("CRED.require 8/20: presence has no proof, age or recipe", () => {
  const withClaim = (member: typeof claim) => ({ ...BASE_REQUIREMENT, required: [...BASE_REQUIREMENT.required, member] });
  expect(aggregate({ ...input, requirement: withClaim(claim), verified: [] })).toBe("pass");
  const text = credentialWords({ standing: "claimed", claim: "cci-web2:github:example", note: "listed" }, "buyer", 2);
  expect(text.words).toMatch(/^Claimed only\./);
  expect(text.words).not.toMatch(/proven|checked|verified|trusted/i);
  for (const field of [{ maxAge: 7776000 }, { recipeVersion: 1 }]) {
    const requirement = withClaim({ ...claim, ...field });
    expect(describeRequirement(requirement, "buyer")).toMatchObject({ ok: false, error: { code: "REQUIREMENT-MALFORMED" } });
    expect(aggregate({ ...input, requirement, verified: [] })).toBe("error");
  }
});
