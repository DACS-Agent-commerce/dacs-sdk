import { describe, expect, test } from "vitest";

import { recipePhaseSentence } from "../../src/credentials/recipes.js";
import type { CheckedCredential, ClaimedCredential, Credential } from "../../src/credentials/types.js";
import { NOT_GIVEN, credentialWords } from "../../src/credentials/words.js";

const DAY_SEC = 86_400;
const DAY_MS = DAY_SEC * 1_000;
const SIGNER_KEY = "e".repeat(64);
const LINK_AT = Date.UTC(2026, 10, 3, 0, 0, 0); // 3 November 2026
const LIMIT_90_SEC = 90 * DAY_SEC;

function checkedDomain(overrides: Partial<CheckedCredential> = {}): CheckedCredential {
  return {
    standing: "checked",
    claim: "domain:example.com",
    decision: "pass",
    reason: "authenticated",
    controlled: true,
    verifiedAt: LINK_AT,
    validUntil: LINK_AT + 365 * DAY_MS,
    limitSec: LIMIT_90_SEC,
    countsUntil: LINK_AT + LIMIT_90_SEC * 1_000,
    fetchedAt: LINK_AT + 10 * DAY_MS,
    readFor: "job-1",
    rules: {
      source: "in-code",
      version: 1,
      signedBy: null,
    },
    ...overrides,
  };
}

describe("recipePhaseSentence", () => {
  test("returns the exact sentences for unsigned and signed in-code rules", () => {
    expect(recipePhaseSentence(null)).toBe(
      "The rules for this check come with this program (in-code, phase PA-1). They weren't read from the public registry, and nobody has signed them yet.",
    );
    expect(recipePhaseSentence(SIGNER_KEY)).toBe(
      `The rules for this check come with this program (in-code, phase PA-1), signed by ${SIGNER_KEY}. They weren't read from the public registry.`,
    );
  });

  test("rejects malformed signer keys", () => {
    for (const bad of ["", "not-hex", SIGNER_KEY.toUpperCase(), `${SIGNER_KEY}0`, "<script>"]) {
      expect(() => recipePhaseSentence(bad)).toThrow(TypeError);
    }
  });
});

describe("credentialWords", () => {
  test("says Proven with UTC link date and detail for a pass that counts", () => {
    const freshAt = LINK_AT + 10 * DAY_MS;
    const fresh = checkedDomain({ fetchedAt: freshAt });
    const freshOut = credentialWords(fresh, "seller", freshAt);
    expect(freshOut.words).toBe(
      "Proven. example.com was linked to this Demos account on 3 November 2026. The Demos network checked it then.",
    );
    expect(freshOut.detail).toBe(
      `You accept checks up to 90 days old. This one counts until 1 February 2027. This program last looked at it on 13 November 2026. If the domain was sold since then, it doesn't show here. ${recipePhaseSentence(null)}`,
    );

    const reused = checkedDomain({
      fetchedAt: LINK_AT + 10 * DAY_MS,
      rules: { source: "in-code", version: 1, signedBy: SIGNER_KEY },
    });
    const reusedOut = credentialWords(reused, "seller", LINK_AT + 40 * DAY_MS);
    expect(reusedOut.words).toBe(
      "Proven. example.com was linked to this Demos account on 3 November 2026. The Demos network checked it then.",
    );
    expect(reusedOut.detail).toBe(
      `You accept checks up to 90 days old. This one counts until 1 February 2027. This program last looked at it on 13 November 2026. If the domain was sold since then, it doesn't show here. ${recipePhaseSentence(SIGNER_KEY)}`,
    );
  });

  test("keeps saved unsigned phase sentence even when shown later", () => {
    const savedUnsigned = checkedDomain({
      rules: { source: "in-code", version: 1, signedBy: null },
    });
    const out = credentialWords(savedUnsigned, "seller", LINK_AT + 20 * DAY_MS);
    expect(out.detail).toContain(recipePhaseSentence(null));
    expect(out.detail).not.toContain(SIGNER_KEY);
  });

  test("shows identical words and detail for both expired cases", () => {
    const overLimit = checkedDomain();
    const overLimitOut = credentialWords(overLimit, "seller", LINK_AT + 91 * DAY_MS);
    const overWindow = checkedDomain({
      decision: "fail",
      reason: "proof-out-of-date",
      controlled: false,
    });
    const overWindowOut = credentialWords(overWindow, "seller", LINK_AT + 400 * DAY_MS);

    expect(overLimitOut.words).toBe(
      "Proof is out of date. example.com was linked on 3 November 2026. The owner has to link it again.",
    );
    expect(overWindowOut).toEqual(overLimitOut);
  });

  test("shows claimed-only wording for all three node notes and buyer side", () => {
    const listed: ClaimedCredential = {
      standing: "claimed",
      claim: "cci-web2:twitter:alice",
      note: "listed",
    };
    const notListed: ClaimedCredential = {
      standing: "claimed",
      claim: "cci-web2:twitter:alice",
      note: "not-listed",
    };
    const notRead: ClaimedCredential = {
      standing: "claimed",
      claim: "cci-web2:twitter:alice",
      note: "not-read",
    };

    expect(credentialWords(listed, "seller", LINK_AT)).toEqual({
      words:
        "Claimed only. The seller says this is its account. There is no check for it yet. One Demos node lists this account for the seller.",
      detail: null,
    });
    expect(credentialWords(notListed, "seller", LINK_AT)).toEqual({
      words:
        "Claimed only. The seller says this is its account. There is no check for it yet. The Demos node we asked doesn't list it.",
      detail: null,
    });
    expect(credentialWords(notRead, "buyer", LINK_AT)).toEqual({
      words:
        "Claimed only. The buyer says this is its account. There is no check for it yet.",
      detail: null,
    });
  });

  test("shows fail, indeterminate and error wording accurately", () => {
    expect(credentialWords(checkedDomain({ decision: "fail", reason: "other-account", controlled: false }), "seller", LINK_AT + 10 * DAY_MS).words).toBe(
      "Checked, and not right. The domain is linked to another Demos account.",
    );
    expect(credentialWords(checkedDomain({ decision: "fail", reason: "record-differs", controlled: false }), "buyer", LINK_AT + 10 * DAY_MS).words).toBe(
      "Checked, and not right. The proven record doesn't match what the buyer says.",
    );
    expect(credentialWords(checkedDomain({ decision: "indeterminate", reason: "no-longer-recorded", controlled: false, verifiedAt: null, validUntil: null, countsUntil: null }), "seller", LINK_AT + 10 * DAY_MS).words).toBe(
      "Couldn't be checked now. The Demos record doesn't have this link any more.",
    );
    expect(credentialWords(checkedDomain({ decision: "indeterminate", reason: "record-not-provable", controlled: false, verifiedAt: null, validUntil: null, countsUntil: null }), "seller", LINK_AT + 10 * DAY_MS).words).toBe(
      "Couldn't be checked now. This network can't prove the link yet.",
    );
    expect(credentialWords(checkedDomain({ decision: "error", reason: "recipe-not-usable", controlled: false, verifiedAt: null, validUntil: null, countsUntil: null }), "seller", LINK_AT + 10 * DAY_MS).words).toBe(
      "Couldn't be checked now. This program has no signed rules for this check yet.",
    );
    expect(credentialWords(checkedDomain({ decision: "indeterminate", reason: "record-unavailable", controlled: false, verifiedAt: null, validUntil: null, countsUntil: null }), "seller", LINK_AT + 10 * DAY_MS).words).toBe(
      "Couldn't be checked now.",
    );
    expect(credentialWords(checkedDomain({ decision: "error", reason: "too-many-claims", controlled: false, verifiedAt: null, validUntil: null, countsUntil: null }), "seller", LINK_AT + 10 * DAY_MS).words).toBe(
      "Couldn't be checked now.",
    );
    expect(credentialWords(checkedDomain({ decision: "fail", reason: "claim-malformed", controlled: false, verifiedAt: null, validUntil: null, countsUntil: null }), "seller", LINK_AT + 10 * DAY_MS).words).toBe(
      "Couldn't be checked now.",
    );
  });

  test("requires a signer for a pass under signed rules", () => {
    const pass = checkedDomain({ rules: { source: "signed", version: 1, signedBy: null } });
    expect(credentialWords(pass, "seller", LINK_AT + 10 * DAY_MS).words).toBe("Couldn't be checked now.");
  });

  test("reports an incomplete check without attributing a record mismatch", () => {
    const failed = checkedDomain({ decision: "fail", reason: "check-failed", controlled: false,
      verifiedAt: null, validUntil: null, countsUntil: null });
    expect(credentialWords(failed, "buyer", LINK_AT + 10 * DAY_MS).words).toBe("Couldn't be checked now.");
  });

  test("distinguishes unusable signed rules from unsigned rules", () => {
    const disabled = checkedDomain({ decision: "error", reason: "recipe-not-usable", controlled: false,
      verifiedAt: null, validUntil: null, countsUntil: null,
      rules: { source: "in-code", version: 1, signedBy: SIGNER_KEY } });
    const out = credentialWords(disabled, "seller", LINK_AT + 10 * DAY_MS);
    expect(out.words).toBe("Couldn't be checked now.");
    expect(out.detail).toContain(recipePhaseSentence(SIGNER_KEY));
  });

  test("formats singular day and sub-day limits without zero days", () => {
    const oneDay = checkedDomain({
      limitSec: DAY_SEC,
      countsUntil: LINK_AT + DAY_MS,
      fetchedAt: LINK_AT + 1_000,
    });
    expect(credentialWords(oneDay, "seller", LINK_AT + 2_000).detail).toContain(
      "You accept checks up to 1 day old.",
    );
    const oneHour = checkedDomain({
      limitSec: 3_600,
      countsUntil: LINK_AT + 3_600_000,
      fetchedAt: LINK_AT + 1_000,
    });
    const oneHourDetail = credentialWords(oneHour, "seller", LINK_AT + 2_000).detail ?? "";
    expect(oneHourDetail).toContain("You accept checks up to 1 hour old.");
    expect(oneHourDetail).not.toContain("0 days");
    const subHour = checkedDomain({
      limitSec: 90,
      countsUntil: LINK_AT + 90_000,
      fetchedAt: LINK_AT + 1_000,
    });
    const subHourDetail = credentialWords(subHour, "seller", LINK_AT + 2_000).detail ?? "";
    expect(subHourDetail).toContain("You accept checks up to 90 seconds old.");
    expect(subHourDetail).not.toContain("0 days");
  });

  test("never says Proven or leaks external text for damaged or non-counting inputs", () => {
    const evil = "<script>alert(1)</script>";
    const damaged: unknown[] = [
      null,
      undefined,
      "pass",
      42,
      new Proxy(checkedDomain(), {}),
      { standing: "unknown", claim: `domain:${evil}` },
      checkedDomain({ controlled: false }),
      checkedDomain({ reason: "record-differs" }),
      checkedDomain({ decision: "PASS" as CheckedCredential["decision"] }),
      checkedDomain({ reason: evil as CheckedCredential["reason"] }),
      checkedDomain({ claim: `domain:${evil}` }),
      checkedDomain({ claim: "domain:Example.COM" }),
      checkedDomain({ claim: "web2:domain:example.com" }),
      checkedDomain({ claim: "cci-web2:twitter:alice" }),
      checkedDomain({ claim: "lei:5493001KJTIIGC8Y1R12" }),
      checkedDomain({ verifiedAt: null }),
      checkedDomain({ validUntil: null }),
      checkedDomain({ countsUntil: null }),
      checkedDomain({ verifiedAt: Number.NaN }),
      checkedDomain({ fetchedAt: LINK_AT + 20 * DAY_MS }), // at < fetchedAt
      checkedDomain({ verifiedAt: LINK_AT + 15 * DAY_MS, fetchedAt: LINK_AT + 10 * DAY_MS }),
      checkedDomain({ countsUntil: LINK_AT + 400 * DAY_MS, validUntil: LINK_AT + 365 * DAY_MS }),
      checkedDomain({ countsUntil: LINK_AT + 120 * DAY_MS }), // exceeds verifiedAt + limitSec
      checkedDomain({ limitSec: 0 }),
      checkedDomain({ rules: { source: "in-code", version: 1, signedBy: evil } }),
      checkedDomain({ rules: { source: "other" as "in-code", version: 1, signedBy: null } }),
      checkedDomain({ rules: { source: "in-code", version: 0, signedBy: null } }),
      { standing: "claimed", claim: evil, note: evil },
    ];

    for (const input of damaged) {
      const out = credentialWords(input as Credential, "seller", LINK_AT + 10 * DAY_MS);
      expect(out.words.toLowerCase()).not.toContain("proven");
      expect(out.words).not.toContain(evil);
      expect(out.detail ?? "").not.toContain(evil);
    }
  });

  test("contains no forbidden wording across all cases", () => {
    const samples: Credential[] = [
      checkedDomain({ fetchedAt: LINK_AT + 10 * DAY_MS }),
      checkedDomain({ rules: { source: "in-code", version: 1, signedBy: SIGNER_KEY } }),
      checkedDomain({ rules: { source: "signed", version: 1, signedBy: SIGNER_KEY } }),
      checkedDomain({ decision: "fail", reason: "other-account", controlled: false }),
      checkedDomain({ decision: "fail", reason: "record-differs", controlled: false }),
      checkedDomain({ decision: "fail", reason: "proof-out-of-date", controlled: false }),
      checkedDomain({ decision: "indeterminate", reason: "no-longer-recorded", controlled: false, verifiedAt: null, validUntil: null, countsUntil: null }),
      checkedDomain({ decision: "indeterminate", reason: "record-unavailable", controlled: false, verifiedAt: null, validUntil: null, countsUntil: null }),
      checkedDomain({ decision: "error", reason: "recipe-not-usable", controlled: false, verifiedAt: null, validUntil: null, countsUntil: null }),
      { standing: "claimed", claim: "cci-web2:twitter:alice", note: "listed" },
      { standing: "claimed", claim: "cci-web2:twitter:alice", note: "not-listed" },
      { standing: "claimed", claim: "cci-web2:twitter:alice", note: "not-read" },
    ];
    const texts: string[] = [
      NOT_GIVEN.domain,
      NOT_GIVEN.social,
      NOT_GIVEN.lei,
      recipePhaseSentence(null),
      recipePhaseSentence(SIGNER_KEY),
    ];
    for (const sample of samples) {
      for (const side of ["seller", "buyer"] as const) {
        const out = credentialWords(sample, side, LINK_AT + 91 * DAY_MS);
        texts.push(out.words);
        if (out.detail !== null) texts.push(out.detail);
      }
      const inTime = credentialWords(sample, "seller", LINK_AT + 20 * DAY_MS);
      texts.push(inTime.words);
      if (inTime.detail !== null) texts.push(inTime.detail);
    }

    for (const text of texts) {
      expect(text).not.toMatch(/verified|trusted/i);
    }
  });
});
