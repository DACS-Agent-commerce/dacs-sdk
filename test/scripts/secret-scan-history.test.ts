import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

function reviewedFingerprints(): string[] {
  return readFileSync(new URL("../../.gitleaksignore", import.meta.url), "utf8")
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line && !line.startsWith("#"));
}

it("retains the reviewed historical portal capability fixture fingerprint", () => {
  expect(reviewedFingerprints()).toContain(
    "3a414b312ce5312eb605e7cbe44c21e750445361:packages/dacs-client/test/portal-capability.test.mjs:generic-api-key:204",
  );
});

it("lists the malformed PEM fixture of the seller doctor test as one reviewed exact fingerprint", () => {
  expect(reviewedFingerprints()).toContain(
    "5ccd7d1bffd0e64c53bf8670bdce3d9be1f77e5c:packages/dacs-seller/test/cli-doctor.test.mjs:private-key:350",
  );
});
