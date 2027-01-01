// What the control check says about a claim, and what the presence functions do with that claim: an unknown kind never meets a requirement.
import { generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";

import { classifyPresenceClaimRequirement, presenceRequirementPreflight } from "../../src/agent/compositeVerification.js";
import type { IdentityBundle } from "../../src/artifacts/types.js";
import { rawPublicKey } from "../../src/crypto/ed25519Verify.js";
import { CONTROL_PROVED } from "../../src/identity/presentationContract.js";
import { checkPresentation, presentationSignedBytes } from "../../src/identity/presentationControl.js";

const LEI = "lei:5493001KJTIIGC8Y1R12";
const UNKNOWN = "x-example-id:7";
const NONCE = "c1".repeat(32);
const NOW = 1_000;
const pair = generateKeyPairSync("ed25519");
const PRESENTER = `did:demos:agent:${Buffer.from(rawPublicKey(pair.publicKey)).toString("hex")}`;

function presented(claims: IdentityBundle["claims"]): IdentityBundle {
  const unsigned = { bundleVersion: "1" as const, presentedBy: PRESENTER, presentedAt: 500, sessionNonce: NONCE, claims: [{ ref: PRESENTER }, ...claims] };
  const signature = sign(null, presentationSignedBytes(unsigned), pair.privateKey).toString("base64url");
  return { ...unsigned, presentation: { kind: "per-claim", signatures: [{ ref: PRESENTER, signature }] } };
}
const standings = (bundle: IdentityBundle) => {
  const check = checkPresentation(bundle, { nonce: NONCE, for: { subject: PRESENTER } });
  return check.ok ? check.claims.map(({ standing }) => standing) : check.refusal;
};
const need = (scheme: string, more = {}) => ({ scheme, verificationRequired: false, ...more });

describe("a presented claim beside a requirement", () => {
  it("a claim of an unknown kind stays unverified and meets no requirement", () => {
    const bundle = presented([{ ref: UNKNOWN }]);
    expect(standings(bundle)).toEqual([CONTROL_PROVED, "unverified"]);
    expect(classifyPresenceClaimRequirement(bundle, need("x-example-id"), NOW)).toBe("error");
    expect(classifyPresenceClaimRequirement(bundle, need("lei"), NOW)).toBe("fail");
    expect(presenceRequirementPreflight({ requirementVersion: "1", required: [need("x-example-id")] })).toContain("x-example-id");
  });

  it("the control check does not judge expiry or parameters; the presence function does", () => {
    const parameters = { country: "GB" };
    const cases = [
      { claim: { ref: LEI, metadata: parameters, expiresAt: NOW }, decision: "pass" },
      { claim: { ref: LEI, metadata: parameters, expiresAt: NOW - 1 }, decision: "fail" },
      { claim: { ref: LEI, metadata: { country: "FR" } }, decision: "fail" },
      { claim: { ref: LEI }, decision: "fail" },
    ];
    for (const { claim, decision } of cases) {
      const bundle = presented([claim]);
      expect(standings(bundle)).toEqual([CONTROL_PROVED, "present"]);
      expect(classifyPresenceClaimRequirement(bundle, need("lei", { parameters }), NOW)).toBe(decision);
    }
  });
});
