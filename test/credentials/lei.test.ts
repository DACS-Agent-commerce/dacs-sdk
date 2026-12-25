// All register responses and LEI records in this file are made up (synthetic).
// No real register answer is recorded in this repository.
import { describe, expect, test } from "vitest";

import type { IdentityBundle } from "../../src/artifacts/types.js";
import {
  isLeiClaim,
  leiCredential,
  leiFromPass,
  leiOf,
  leiWords,
  type LeiCredential,
  type LeiRecipe,
} from "../../src/credentials/lei.js";
import { usablePass } from "../../src/credentials/saved.js";
import {
  CREDENTIAL_REASONS,
  LEI_REASONS,
  type ClaimedCredential,
  type SavedPass,
} from "../../src/credentials/types.js";
import { credentialWords } from "../../src/credentials/words.js";

const DAY_SEC = 86_400;
const DAY_MS = DAY_SEC * 1_000;
const LIMIT_90_SEC = 90 * DAY_SEC;
const CHECKER_DID = `did:demos:agent:${"a".repeat(64)}`;
const LEI_CODE = "5493001KJTIIGC8Y1R12";
const LEI_CLAIM = `lei:${LEI_CODE}`;
const OTHER_LEI_CLAIM = "lei:529900HNOAA1KXQJUQ27";
const LOOKED_UP_AT = Date.UTC(2026, 10, 3, 12, 0, 0); // 3 November 2026
const WARNING_SENTENCE =
  "Read by the Demos network, not by us. Validators who agree to lie, or a false connection to the register, wouldn't show up here.";

function signedRecipe(overrides: Partial<LeiRecipe> = {}): LeiRecipe {
  return {
    recipeVersion: 1,
    scheme: "lei",
    defaultMethod: { kind: "consensus-backed-proxy" },
    defaultMaxAgeSec: 365 * DAY_SEC,
    availability: "live",
    governance: { anchoring: "single-signer" },
    ...overrides,
  };
}

function syntheticData(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    legalName: "Example Holdings GmbH",
    registrationStatus: "ISSUED",
    entityStatus: "ACTIVE",
    jurisdiction: "DE",
    ...overrides,
  };
}

function makeOutcome(overrides: Partial<Parameters<typeof leiCredential>[1]> = {}) {
  return {
    decision: "pass" as const,
    status: 200 as number | null,
    data: syntheticData() as Readonly<Record<string, unknown>> | null,
    provable: true,
    fetchedAt: LOOKED_UP_AT,
    verifiedAt: LOOKED_UP_AT,
    readFor: "job-1",
    ...overrides,
  };
}

function makeBundle(refs: string[]): IdentityBundle {
  return {
    bundleVersion: "1",
    presentedBy: CHECKER_DID,
    presentedAt: LOOKED_UP_AT,
    claims: refs.map((ref) => ({ ref })),
    presentation: {
      kind: "siwd",
      message: "synthetic bundle presentation",
      signature: "00",
      address: "0x" + "0".repeat(40),
    },
  };
}

function makeSavedPass(overrides: Partial<SavedPass> = {}): SavedPass {
  return {
    checkedBy: CHECKER_DID,
    claim: LEI_CLAIM,
    method: "consensus-backed-proxy",
    recipeVersion: 1,
    recipeSource: "signed",
    account: null,
    data: syntheticData(),
    verifiedAt: LOOKED_UP_AT,
    validUntil: LOOKED_UP_AT + 365 * DAY_MS,
    fetchedAt: LOOKED_UP_AT,
    readFor: "job-1",
    result: { address: "dacs2:verify:job-1:lei", contentHash: "b".repeat(64) },
    ...overrides,
  };
}

describe("LEI_REASONS", () => {
  test("freezes the nine LEI reasons without altering CREDENTIAL_REASONS", () => {
    expect(Object.isFrozen(LEI_REASONS)).toBe(true);
    expect(LEI_REASONS).toEqual([
      "current",
      "not-current",
      "invalid-or-replaced",
      "not-in-register",
      "status-unknown",
      "register-unavailable",
      "answer-unreadable",
      "read-not-provable",
      "recipe-not-usable",
    ]);
    expect(CREDENTIAL_REASONS).not.toContain("current");
    expect(CREDENTIAL_REASONS).not.toContain("not-in-register");
  });
});

describe("leiOf and strict claim format", () => {
  test("returns none, the single LEI, or several while ignoring cci-lei and malformed refs", () => {
    expect(leiOf(makeBundle([]))).toBe("none");
    expect(leiOf(makeBundle([`cci-lei:${LEI_CODE}`]))).toBe("none");
    expect(leiOf(makeBundle(["lei:bad/path", "lei:5493001KJTIIGC8Y1R1?", "lei:../up"]))).toBe("none");
    expect(leiOf(makeBundle([`domain:example.com`, LEI_CLAIM]))).toBe(LEI_CLAIM);
    expect(leiOf(makeBundle([LEI_CLAIM, LEI_CLAIM]))).toBe(LEI_CLAIM);
    expect(leiOf(makeBundle([LEI_CLAIM, OTHER_LEI_CLAIM]))).toBe("several");
  });

  test("rejects malformed lei claims, parameters, and cci-lei in leiCredential", () => {
    const badClaims = [
      `cci-lei:${LEI_CODE}`,
      "lei:5493001KJTIIGC8Y1R1",
      "lei:5493001KJTIIGC8Y1R123",
      "lei:5493001kjtiigc8y1r12",
      "lei:5493001KJTIIGC8Y1R12/extra",
      "lei:5493001KJTIIGC8Y1R12?foo=bar",
      "lei:../5493001KJTIIGC8Y1",
      "domain:example.com",
      "",
    ];
    for (const bad of badClaims) {
      expect(isLeiClaim(bad)).toBe(false);
      expect(() => leiCredential(bad, makeOutcome(), signedRecipe(), LIMIT_90_SEC)).toThrow(TypeError);
    }
  });
});

describe("leiCredential status mapping", () => {
  test("maps all nine register statuses, 404, and unknown status", () => {
    const issued = leiCredential(LEI_CLAIM, makeOutcome(), signedRecipe(), LIMIT_90_SEC);
    expect(issued.decision).toBe("pass");
    expect(issued.reason).toBe("current");
    expect(issued.controlled).toBe(false);
    expect(issued.validUntil).toBe(LOOKED_UP_AT + 365 * DAY_MS);
    expect(issued.countsUntil).toBe(LOOKED_UP_AT + LIMIT_90_SEC * 1_000);
    expect(issued.register).toEqual({
      legalName: "Example Holdings GmbH",
      registrationStatus: "ISSUED",
      jurisdiction: "DE",
    });

    for (const status of ["LAPSED", "RETIRED", "PENDING_TRANSFER", "PENDING_ARCHIVAL"]) {
      const cred = leiCredential(
        LEI_CLAIM,
        makeOutcome({ decision: "indeterminate", data: syntheticData({ registrationStatus: status }) }),
        signedRecipe(),
        LIMIT_90_SEC,
      );
      expect(cred.decision).toBe("indeterminate");
      expect(cred.reason).toBe("not-current");
      expect(cred.controlled).toBe(false);
      expect(cred.validUntil).toBeNull();
      expect(cred.countsUntil).toBeNull();
    }

    for (const status of ["ANNULLED", "DUPLICATE", "MERGED", "CANCELLED"]) {
      const cred = leiCredential(
        LEI_CLAIM,
        makeOutcome({ decision: "fail", data: syntheticData({ registrationStatus: status }) }),
        signedRecipe(),
        LIMIT_90_SEC,
      );
      expect(cred.decision).toBe("fail");
      expect(cred.reason).toBe("invalid-or-replaced");
      expect(cred.controlled).toBe(false);
      expect(cred.validUntil).toBeNull();
      expect(cred.countsUntil).toBeNull();
    }

    const notFound = leiCredential(
      LEI_CLAIM,
      makeOutcome({ decision: "fail", status: 404, data: null }),
      signedRecipe(),
      LIMIT_90_SEC,
    );
    expect(notFound.decision).toBe("fail");
    expect(notFound.reason).toBe("not-in-register");
    expect(notFound.register).toBeNull();

    const unknown = leiCredential(
      LEI_CLAIM,
      makeOutcome({ decision: "pass", data: syntheticData({ registrationStatus: "NEW_STATUS" }) }),
      signedRecipe(),
      LIMIT_90_SEC,
    );
    expect(unknown.decision).toBe("fail");
    expect(unknown.reason).toBe("status-unknown");
    expect(unknown.validUntil).toBeNull();
  });

  test("decides from registrationStatus and never entityStatus", () => {
    const lapsedActive = leiCredential(
      LEI_CLAIM,
      makeOutcome({
        decision: "indeterminate",
        data: syntheticData({ registrationStatus: "LAPSED", entityStatus: "ACTIVE" }),
      }),
      signedRecipe(),
      LIMIT_90_SEC,
    );
    expect(lapsedActive.decision).toBe("indeterminate");
    expect(lapsedActive.reason).toBe("not-current");

    const issuedInactive = leiCredential(
      LEI_CLAIM,
      makeOutcome({
        decision: "pass",
        data: syntheticData({ registrationStatus: "ISSUED", entityStatus: "INACTIVE" }),
      }),
      signedRecipe(),
      LIMIT_90_SEC,
    );
    expect(issuedInactive.decision).toBe("pass");
    expect(issuedInactive.reason).toBe("current");
    expect(issuedInactive.controlled).toBe(false);

    const mismatchedDecision = leiCredential(
      LEI_CLAIM,
      makeOutcome({
        decision: "fail",
        data: syntheticData({ registrationStatus: "ISSUED", entityStatus: "INACTIVE" }),
      }),
      signedRecipe(),
      LIMIT_90_SEC,
    );
    expect(mismatchedDecision.decision).toBe("error");
    expect(mismatchedDecision.reason).toBe("answer-unreadable");
    expect(mismatchedDecision.register).toBeNull();
  });

  test("maps HTTP errors, missing responses, and errors payloads to error", () => {
    for (const status of [500, 429, 503, 99, 199, 300, 600, null]) {
      const cred = leiCredential(
        LEI_CLAIM,
        makeOutcome({ decision: "error", status, data: null }),
        signedRecipe(),
        LIMIT_90_SEC,
      );
      expect(cred.decision).toBe("error");
      expect(cred.reason).toBe("register-unavailable");
      expect(cred.register).toBeNull();
    }

    for (const status of [201, 299]) {
      const cred = leiCredential(
        LEI_CLAIM,
        makeOutcome({ decision: "pass", status }),
        signedRecipe(),
        LIMIT_90_SEC,
      );
      expect(cred.decision).toBe("pass");
      expect(cred.reason).toBe("current");
    }

    const errorsBody = leiCredential(
      LEI_CLAIM,
      makeOutcome({ decision: "error", status: 200, data: { errors: [{ detail: "bad" }] } }),
      signedRecipe(),
      LIMIT_90_SEC,
    );
    expect(errorsBody.decision).toBe("error");
    expect(errorsBody.reason).toBe("answer-unreadable");
    expect(errorsBody.register).toBeNull();

    const missingData = leiCredential(
      LEI_CLAIM,
      makeOutcome({ decision: "pass", status: 200, data: null }),
      signedRecipe(),
      LIMIT_90_SEC,
    );
    expect(missingData.decision).toBe("error");
    expect(missingData.reason).toBe("answer-unreadable");
    expect(missingData.register).toBeNull();

    const missingStatus = leiCredential(
      LEI_CLAIM,
      makeOutcome({ decision: "pass", status: 200, data: syntheticData({ registrationStatus: null }) }),
      signedRecipe(),
      LIMIT_90_SEC,
    );
    expect(missingStatus.decision).toBe("error");
    expect(missingStatus.reason).toBe("answer-unreadable");
  });

  test("discards register data when the read is not provable", () => {
    const cred = leiCredential(
      LEI_CLAIM,
      makeOutcome({ provable: false }),
      signedRecipe(),
      LIMIT_90_SEC,
    );
    expect(cred.decision).toBe("indeterminate");
    expect(cred.reason).toBe("read-not-provable");
    expect(cred.register).toBeNull();
    const out = leiWords(cred, "seller", LOOKED_UP_AT);
    expect(out.words).toBe("Couldn't be checked now.");
    expect(out.words).not.toContain("Example Holdings GmbH");
    expect(out.detail).toBe(WARNING_SENTENCE);
  });

  test("refuses missing, unsigned, non-live, deprecated, negative-match, or wrong-family recipes", () => {
    const badRecipes: (LeiRecipe | null)[] = [
      null,
      signedRecipe({ governance: { anchoring: "in-code" } }),
      signedRecipe({ governance: { anchoring: "single-signer", deprecated: true } }),
      signedRecipe({ availability: "disabled" }),
      signedRecipe({ scheme: "domain" }),
      signedRecipe({ defaultMethod: { kind: "demos-gcr-domain" } }),
      signedRecipe({ negativeMatch: true }),
    ];
    for (const recipe of badRecipes) {
      const cred = leiCredential(LEI_CLAIM, makeOutcome(), recipe, LIMIT_90_SEC);
      expect(cred.decision).toBe("error");
      expect(cred.reason).toBe("recipe-not-usable");
      expect(cred.register).toBeNull();
    }
  });

  test("normalizes legalName to NFC", () => {
    const nfd = "Mu\u0308ller GmbH";
    const cred = leiCredential(
      LEI_CLAIM,
      makeOutcome({ data: syntheticData({ legalName: nfd }) }),
      signedRecipe(),
      LIMIT_90_SEC,
    );
    expect(cred.register?.legalName).toBe(nfd.normalize("NFC"));
  });
});

describe("leiFromPass and usablePass boundary", () => {
  test("converts an accepted saved pass and honors the exact limit boundary", () => {
    const saved = makeSavedPass();
    const ask = {
      checkedBy: CHECKER_DID,
      claim: LEI_CLAIM,
      method: "consensus-backed-proxy",
      recipeVersion: 1,
      recipeSource: "signed" as const,
      account: null,
      named: null,
      limitSec: LIMIT_90_SEC,
      demanded: true,
    };

    const atLimit = LOOKED_UP_AT + LIMIT_90_SEC * 1_000;
    const reused = usablePass(saved, { ...ask, at: atLimit });
    expect(reused).not.toBeNull();
    expect(usablePass(saved, { ...ask, at: atLimit + 1 })).toBeNull();

    const cred = leiFromPass(reused!, LIMIT_90_SEC);
    expect(cred.standing).toBe("checked");
    expect(cred.decision).toBe("pass");
    expect(cred.reason).toBe("current");
    expect(cred.controlled).toBe(false);
    expect(cred.verifiedAt).toBe(LOOKED_UP_AT);
    expect(cred.countsUntil).toBe(atLimit);
    expect(cred.readFor).toBe("job-1");

    const shorter = leiFromPass(reused!, 30 * DAY_SEC);
    expect(shorter.countsUntil).toBe(LOOKED_UP_AT + 30 * DAY_MS);

    const longer = leiFromPass(reused!, 180 * DAY_SEC);
    expect(longer.countsUntil).toBe(LOOKED_UP_AT + 180 * DAY_MS);
  });

  test("rejects malformed saved passes", () => {
    expect(() => leiFromPass(makeSavedPass({ account: "a".repeat(64) }), LIMIT_90_SEC)).toThrow(TypeError);
    expect(() => leiFromPass(makeSavedPass({ method: "demos-gcr-domain" }), LIMIT_90_SEC)).toThrow(TypeError);
    expect(() => leiFromPass(makeSavedPass({ data: syntheticData({ registrationStatus: "LAPSED" }) }), LIMIT_90_SEC)).toThrow(TypeError);
    expect(() => leiFromPass(makeSavedPass({ data: { errors: [] } }), LIMIT_90_SEC)).toThrow(TypeError);
    expect(() => leiFromPass(makeSavedPass({ claim: "lei:invalid" }), LIMIT_90_SEC)).toThrow(TypeError);
  });
});

describe("leiWords and credentialWords wiring", () => {
  test("prints Proven with non-control sentence, dates, and network warning", () => {
    const pass = leiCredential(LEI_CLAIM, makeOutcome(), signedRecipe(), LIMIT_90_SEC);
    const sellerOut = leiWords(pass, "seller", LOOKED_UP_AT + 10 * DAY_MS);
    expect(sellerOut.words).toBe(
      `Proven. The number ${LEI_CODE} is current in the public company register, for Example Holdings GmbH (DE), read on 3 November 2026. This doesn't prove that the seller is that company.`,
    );
    expect(sellerOut.detail).toBe(
      `You accept checks up to 90 days old. This one counts until 1 February 2027. If the entry changed since 3 November 2026, it doesn't show here. ${WARNING_SENTENCE}`,
    );

    const buyerOut = credentialWords(pass, "buyer", LOOKED_UP_AT + 10 * DAY_MS);
    expect(buyerOut.words).toContain("This doesn't prove that the buyer is that company.");
    expect(buyerOut.detail).toBe(sellerOut.detail);

    const oneDay = leiCredential(LEI_CLAIM, makeOutcome(), signedRecipe(), DAY_SEC);
    expect(leiWords(oneDay, "seller", LOOKED_UP_AT + 1_000).detail).toContain(
      "You accept checks up to 1 day old.",
    );
    const oneHour = leiCredential(LEI_CLAIM, makeOutcome(), signedRecipe(), 3_600);
    const oneHourDetail = leiWords(oneHour, "seller", LOOKED_UP_AT + 1_000).detail;
    expect(oneHourDetail).toContain("You accept checks up to 1 hour old.");
    expect(oneHourDetail).not.toContain("0 days");
  });

  test("returns Claimed only after expiry and never says Proof is out of date", () => {
    const pass = leiCredential(LEI_CLAIM, makeOutcome(), signedRecipe(), LIMIT_90_SEC);
    const onLastMs = leiWords(pass, "seller", LOOKED_UP_AT + LIMIT_90_SEC * 1_000);
    expect(onLastMs.words).toContain("Proven.");

    const expired = leiWords(pass, "seller", LOOKED_UP_AT + LIMIT_90_SEC * 1_000 + 1);
    expect(expired.words).toBe("Claimed only. It wasn't looked up.");
    expect(expired.words).not.toContain("Proof is out of date");
    expect(expired.words).not.toContain("Proven.");
    expect(expired.detail).toBe(WARNING_SENTENCE);

    const claimed: ClaimedCredential = { standing: "claimed", claim: LEI_CLAIM, note: "not-read" };
    expect(credentialWords(claimed, "seller", LOOKED_UP_AT)).toEqual({
      words: "Claimed only. It wasn't looked up.",
      detail: null,
    });
  });

  test("prints exact wording for non-current, invalid, not-in-register, unknown, and tampered inputs", () => {
    const notCurrent = leiCredential(
      LEI_CLAIM,
      makeOutcome({ decision: "indeterminate", data: syntheticData({ registrationStatus: "LAPSED" }) }),
      signedRecipe(),
      LIMIT_90_SEC,
    );
    expect(leiWords(notCurrent, "seller", LOOKED_UP_AT)).toEqual({
      words: "Couldn't be checked now. The number exists, but its entry isn't current (LAPSED).",
      detail: WARNING_SENTENCE,
    });

    const invalid = leiCredential(
      LEI_CLAIM,
      makeOutcome({ decision: "fail", data: syntheticData({ registrationStatus: "MERGED" }) }),
      signedRecipe(),
      LIMIT_90_SEC,
    );
    expect(leiWords(invalid, "seller", LOOKED_UP_AT)).toEqual({
      words: "Checked, and not right. The register says that this number is no longer valid (MERGED).",
      detail: WARNING_SENTENCE,
    });

    const missing = leiCredential(
      LEI_CLAIM,
      makeOutcome({ decision: "fail", status: 404, data: null }),
      signedRecipe(),
      LIMIT_90_SEC,
    );
    expect(leiWords(missing, "seller", LOOKED_UP_AT)).toEqual({
      words: "Checked, and not right. The register doesn't have this number.",
      detail: WARNING_SENTENCE,
    });

    const evilStatus = leiCredential(
      LEI_CLAIM,
      makeOutcome({ decision: "fail", data: syntheticData({ registrationStatus: "<script>" }) }),
      signedRecipe(),
      LIMIT_90_SEC,
    );
    const evilOut = leiWords(evilStatus, "seller", LOOKED_UP_AT);
    expect(evilOut.words).toBe(
      "Checked, and not right. The register returned a status this program doesn't know (unknown).",
    );
    expect(evilOut.words).not.toContain("<script>");

    const forgedControl = {
      ...leiCredential(LEI_CLAIM, makeOutcome(), signedRecipe(), LIMIT_90_SEC),
      controlled: true,
    } as unknown as LeiCredential;
    const forgedOut = leiWords(forgedControl, "seller", LOOKED_UP_AT);
    expect(forgedOut.words).toBe("Couldn't be checked now.");
    expect(forgedOut.detail).toBe(WARNING_SENTENCE);
  });

  test("uses no forbidden words across all leiWords outcomes", () => {
    const samples: LeiCredential[] = [
      leiCredential(LEI_CLAIM, makeOutcome(), signedRecipe(), LIMIT_90_SEC),
      leiCredential(
        LEI_CLAIM,
        makeOutcome({ decision: "indeterminate", data: syntheticData({ registrationStatus: "RETIRED" }) }),
        signedRecipe(),
        LIMIT_90_SEC,
      ),
      leiCredential(
        LEI_CLAIM,
        makeOutcome({ decision: "fail", data: syntheticData({ registrationStatus: "ANNULLED" }) }),
        signedRecipe(),
        LIMIT_90_SEC,
      ),
      leiCredential(LEI_CLAIM, makeOutcome({ decision: "fail", status: 404, data: null }), signedRecipe(), LIMIT_90_SEC),
      leiCredential(LEI_CLAIM, makeOutcome({ decision: "error", status: 500, data: null }), signedRecipe(), LIMIT_90_SEC),
      leiCredential(LEI_CLAIM, makeOutcome({ provable: false }), signedRecipe(), LIMIT_90_SEC),
      leiCredential(LEI_CLAIM, makeOutcome(), null, LIMIT_90_SEC),
    ];
    for (const sample of samples) {
      for (const side of ["seller", "buyer"] as const) {
        const out = leiWords(sample, side, LOOKED_UP_AT + 10 * DAY_MS);
        expect(out.detail).toContain(WARNING_SENTENCE);
        expect(out.words).not.toMatch(/verified|trusted/i);
        expect(out.detail).not.toMatch(/verified|trusted/i);
      }
    }
  });
});
