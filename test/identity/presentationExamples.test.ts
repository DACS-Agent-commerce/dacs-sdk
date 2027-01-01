import { expect, it } from "vitest";

import {
  classifyPresenceClaimRequirement,
  type CompositeBundleRequirement,
} from "../../src/agent/compositeVerification.js";
import { isIdentityBundle } from "../../src/artifacts/validators.js";
import { checkPresentation, type PresentationRefusal } from "../../src/identity/presentationControl.js";
import { capture } from "../../src/ingress/v1/bytes/capture.js";
// @ts-expect-error The shared Node ESM case reader has no declaration file.
import { examples } from "../ingress/cases/v1/stand-in.mjs";

interface Example {
  id: string;
  input: {
    rawUtf8Text?: string;
    bundle?: unknown;
    expectedNonce: string;
    expectedParty: string;
    requirement?: CompositeBundleRequirement;
  };
  expected: "accepted" | "refused";
  word?: string | null;
  want?: { checkRefusal?: PresentationRefusal };
}

// Keep the names independent of the manifest so replacing one example with
// a different one cannot silently remove coverage.
const names = [
  "changed-after-signing", "claim-unreadable", "good", "hex-signature-no-0x", "hex-signature-with-0x",
  "member-without-canonical-form-magnitude", "member-without-canonical-form-surrogate", "missing-nonce",
  "off-curve-public-key", "presenter-key-under-other-kind-demos", "presenter-key-under-other-kind-key",
  "presenter-listed-twice-claims", "presenter-listed-twice-signatures", "signed-by-another-key",
  "small-order-public-key", "unknown-claim-beside-buyer", "unknown-claim-beside-seller",
  "unknown-claim-never-satisfies", "unknown-field-kept", "unreadable-claim", "unsupported-kind",
  "wrong-nonce", "wrong-presenter-party", "wrong-separator",
].map((name) => `vet.presentation/${name}`);

it("every shared presentation example gets its recorded answer", () => {
  const rows: readonly Example[] = examples("vet.presentation");
  const answered: string[] = [];
  for (const { id, input, expected, word, want } of rows) {
    if (input.rawUtf8Text !== undefined) {
      // These two examples must fail before there is a readable bundle.
      const raw = capture(new TextEncoder().encode(input.rawUtf8Text));
      expect(expected, id).toBe("refused");
      expect(raw, id).toMatchObject({ ok: false, error: { code: word } });
    } else {
      const result = checkPresentation(input.bundle, {
        nonce: input.expectedNonce,
        for: { subject: input.expectedParty },
      });
      if (want?.checkRefusal) {
        expect(result, id).toEqual({ ok: false, refusal: want.checkRefusal });
      }
      if (input.requirement) {
        // An unknown claim can coexist with a proved presenter. Only the
        // existing presence classifier decides whether it meets a requirement.
        expect(result.ok, id).toBe(true);
        const bundle = input.bundle;
        if (!isIdentityBundle(bundle)) throw new Error(id);
        const decisions = input.requirement.required.map((member) =>
          classifyPresenceClaimRequirement(bundle, member, bundle.presentedAt),
        );
        expect(decisions, id).toEqual([expected === "accepted" ? "pass" : "error"]);
      } else {
        expect(result.ok, id).toBe(expected === "accepted");
      }
    }
    answered.push(id);
  }
  expect(answered).toEqual(rows.map(({ id }) => id));
  expect(answered.sort()).toEqual(names);
});
