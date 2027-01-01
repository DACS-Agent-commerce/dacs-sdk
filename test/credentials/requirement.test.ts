import { describe, expect, test } from "vitest";

import type { BundleClaim, BundleRequirement, ClaimRequirement } from "../../src/artifacts/types.js";
import { isBundleRequirement } from "../../src/artifacts/validators.js";
import { sha256Hex } from "../../src/canonical/hash.js";
import { DEFAULT_AGES, type AgeSetting } from "../../src/credentials/ages.js";
import { ownCredentialClaims } from "../../src/credentials/ownClaims.js";
import {
  BASE_REQUIREMENT,
  NO_CHOICE,
  RELEASE_RECIPES,
  REQUIREMENT_REFUSALS,
  describeRequirement,
  offeredChoices,
  possibleRequirements,
  requiredStanding,
  requirementFor,
  requirementHash,
  unmetByOwnClaims,
  type CheckableNow,
  type CredentialChoice,
} from "../../src/credentials/requirement.js";
import type { CheckedCredential, CredentialRead } from "../../src/credentials/types.js";
import {
  CREDENTIAL_AGE_DAYS,
  DAY_SEC,
  type CredentialAgeDays,
} from "../../src/ingress/v1/contract/compatibility.js";

const DAY_MS = DAY_SEC * 1_000;
const BASE_TIME = Date.UTC(2026, 10, 3, 0, 0, 0);
const FULL_RECIPES = Object.freeze({ domain: 1, lei: 1 });
const ALL_NOW: CheckableNow = {
  registry: true,
  domain: { recipeVersion: 1, defaultMaxAgeSec: 365 * DAY_SEC },
  lei: { recipeVersion: 1, defaultMaxAgeSec: 365 * DAY_SEC },
};

const ALL_CHOICES: readonly CredentialChoice[] = (() => {
  const out: CredentialChoice[] = [];
  for (const domain of [false, true]) {
    for (const lei of [false, true]) {
      for (const namesAccount of [false, true]) {
        out.push({ domain, lei, namesAccount });
      }
    }
  }
  return out;
})();

const ALL_AGE_SETTINGS: readonly AgeSetting[] = (() => {
  const out: AgeSetting[] = [];
  const optionalAges: readonly (CredentialAgeDays | null)[] = [
    null,
    ...CREDENTIAL_AGE_DAYS,
  ];
  for (const all of CREDENTIAL_AGE_DAYS) {
    for (const domain of optionalAges) {
      for (const lei of optionalAges) {
        out.push({ all, domain, lei });
      }
    }
  }
  return out;
})();

function makeChecked(
  claim: string,
  overrides: Partial<CheckedCredential> = {},
): CheckedCredential {
  return {
    standing: "checked",
    claim,
    decision: "pass",
    reason: "authenticated",
    controlled: true,
    verifiedAt: BASE_TIME,
    validUntil: BASE_TIME + 365 * DAY_MS,
    limitSec: 90 * DAY_SEC,
    countsUntil: BASE_TIME + 90 * DAY_MS,
    fetchedAt: BASE_TIME + DAY_MS,
    readFor: "job-1",
    rules: { source: "in-code", version: 1, signedBy: null },
    ...overrides,
  };
}

function makeRead(
  credentials: readonly CheckedCredential[],
  judgedAt = BASE_TIME + 2 * DAY_MS,
): CredentialRead {
  return {
    jobId: "job-1",
    bundleHash: "a".repeat(64),
    credentials,
    notGiven: [],
    judgedAt,
  };
}

function buildManual(
  choice: CredentialChoice,
  domainSec: number,
  leiSec: number,
  recipes: { domain: number; lei: number } = FULL_RECIPES,
): BundleRequirement {
  const required: ClaimRequirement[] = [
    { scheme: "did", verificationRequired: false },
  ];
  if (choice.domain) {
    required.push({
      scheme: "domain",
      verificationRequired: true,
      recipeVersion: recipes.domain,
      maxAge: domainSec,
      parameters: { verificationMethod: "demos-gcr-domain" },
    });
  }
  if (choice.lei) {
    required.push({
      scheme: "lei",
      verificationRequired: true,
      recipeVersion: recipes.lei,
      maxAge: leiSec,
      parameters: { verificationMethod: "consensus-backed-proxy" },
    });
  }
  if (choice.namesAccount) {
    required.push({
      scheme: "cci-web2",
      verificationRequired: false,
    });
  }
  return {
    requirementVersion: "1",
    required,
    preferredPresentation: "any",
    primaryClaimSelector: "did",
  };
}

describe("BASE_REQUIREMENT and RELEASE_RECIPES", () => {
  test("base requirement asks only for controlled did presence without maxAge or recipeVersion", () => {
    expect(BASE_REQUIREMENT).toEqual({
      requirementVersion: "1",
      required: [{ scheme: "did", verificationRequired: false }],
      preferredPresentation: "any",
      primaryClaimSelector: "did",
    });
    expect(isBundleRequirement(BASE_REQUIREMENT)).toBe(true);
    expect(Object.isFrozen(BASE_REQUIREMENT)).toBe(true);
    expect(describeRequirement(BASE_REQUIREMENT, "seller")).toEqual({ ok: true, value: [] });
    expect(describeRequirement(BASE_REQUIREMENT, "buyer")).toEqual({ ok: true, value: [] });
    expect(RELEASE_RECIPES).toEqual({ domain: null, lei: null });
    expect(NO_CHOICE).toEqual({ domain: false, lei: false, namesAccount: false });
    expect(Object.keys(REQUIREMENT_REFUSALS).sort()).toEqual([
      "REQUIREMENT-AGE-NOT-OFFERED",
      "REQUIREMENT-MALFORMED",
      "REQUIREMENT-NOT-OFFERED",
      "REQUIREMENT-WEAKER",
    ]);
  });

  test("NO_CHOICE returns BASE_REQUIREMENT for every valid age setting", () => {
    for (const all of CREDENTIAL_AGE_DAYS) {
      const result = requirementFor(
        BASE_REQUIREMENT,
        NO_CHOICE,
        { all, domain: null, lei: null },
        { registry: false, domain: null, lei: null },
      );
      expect(result).toEqual({ ok: true, value: BASE_REQUIREMENT });
    }
  });

  test("refuses a base requirement missing the controlled did member", () => {
    const emptyBase: BundleRequirement = {
      requirementVersion: "1",
      required: [],
      preferredPresentation: "any",
    };
    const result = requirementFor(emptyBase, NO_CHOICE, DEFAULT_AGES, ALL_NOW);
    expect(result).toMatchObject({
      ok: false,
      error: {
        code: "REQUIREMENT-WEAKER",
        cause: "conflict",
        effect: "none",
        next: "stop",
      },
    });
  });
});

describe("offeredChoices and requirementFor", () => {
  test("an unknown member refuses the whole requirement, including a choice with a valid alternative", () => {
    const presence = { scheme: "cci-web2", verificationRequired: false };
    const alternative = { ...BASE_REQUIREMENT, oneOf: [[presence, { scheme: "lei", verificationRequired: false }]] };
    expect(describeRequirement(alternative, "buyer").ok).toBe(true);
    for (const invalid of [
      { ...BASE_REQUIREMENT, extra: true },
      { ...BASE_REQUIREMENT, required: [...BASE_REQUIREMENT.required, { ...presence, extra: true }] },
      { ...alternative, oneOf: [[presence, { scheme: "lei", verificationRequired: false, extra: true }]] },
    ]) {
      const refused = { ok: false, error: { code: "REQUIREMENT-MALFORMED" } };
      expect(describeRequirement(invalid, "buyer")).toMatchObject(refused);
      expect(requirementFor(invalid, NO_CHOICE, DEFAULT_AGES, ALL_NOW)).toMatchObject(refused);
    }
  });

  test("nothing is offered while RELEASE_RECIPES is empty or registry is unavailable", () => {
    expect(offeredChoices({ registry: false, domain: null, lei: null })).toEqual({
      domain: false,
      lei: false,
      namesAccount: false,
    });
    expect(offeredChoices(ALL_NOW)).toEqual({
      domain: false,
      lei: false,
      namesAccount: false,
    });
    expect(possibleRequirements(BASE_REQUIREMENT).size).toBe(1);
    expect(possibleRequirements(BASE_REQUIREMENT).has(requirementHash(BASE_REQUIREMENT))).toBe(true);

    for (const choice of ALL_CHOICES) {
      if (!choice.domain && !choice.lei && !choice.namesAccount) continue;
      expect(requirementFor(BASE_REQUIREMENT, choice, DEFAULT_AGES, { registry: false, domain: null, lei: null })).toMatchObject({
        ok: false,
        error: { code: "REQUIREMENT-NOT-OFFERED" },
      });
      expect(requirementFor(BASE_REQUIREMENT, choice, DEFAULT_AGES, ALL_NOW)).toMatchObject({
        ok: false,
        error: { code: "REQUIREMENT-NOT-OFFERED" },
      });
    }
  });

  test("refuses an unavailable domain check and an age longer than the recipe allows", () => {
    const missingDomain = requirementFor(
      BASE_REQUIREMENT,
      { domain: true, lei: false, namesAccount: false },
      DEFAULT_AGES,
      { registry: true, domain: null, lei: null },
    );
    expect(missingDomain).toMatchObject({
      ok: false,
      error: { code: "REQUIREMENT-NOT-OFFERED" },
    });

    const shorterWindow: CheckableNow = {
      registry: true,
      domain: { recipeVersion: 1, defaultMaxAgeSec: 180 * DAY_SEC },
      lei: { recipeVersion: 1, defaultMaxAgeSec: 180 * DAY_SEC },
    };
    const tooLong = requirementFor(
      BASE_REQUIREMENT,
      { domain: true, lei: false, namesAccount: false },
      { all: 365, domain: null, lei: null },
      shorterWindow,
    );
    expect(tooLong).toEqual({
      ok: false,
      error: {
        code: "REQUIREMENT-AGE-NOT-OFFERED",
        cause: "invalid",
        effect: "none",
        next: "stop",
        reason: "The rules for this check allow at most 180 days.",
      },
    });

    const leiTooLong = requirementFor(
      BASE_REQUIREMENT,
      { domain: false, lei: true, namesAccount: false },
      { all: 90, domain: null, lei: 365 },
      shorterWindow,
    );
    expect(leiTooLong).toMatchObject({
      ok: false,
      error: {
        code: "REQUIREMENT-AGE-NOT-OFFERED",
        reason: "The rules for this check allow at most 180 days.",
      },
    });

    const oneDayWindow: CheckableNow = {
      registry: true,
      domain: { recipeVersion: 1, defaultMaxAgeSec: DAY_SEC },
      lei: { recipeVersion: 1, defaultMaxAgeSec: 3_600 },
    };
    const overOneDay = requirementFor(
      BASE_REQUIREMENT,
      { domain: true, lei: false, namesAccount: false },
      { all: 7, domain: null, lei: null },
      oneDayWindow,
    );
    expect(overOneDay).toMatchObject({
      ok: false,
      error: {
        code: "REQUIREMENT-AGE-NOT-OFFERED",
        reason: "The rules for this check allow at most 1 day.",
      },
    });
    const overOneHour = requirementFor(
      BASE_REQUIREMENT,
      { domain: false, lei: true, namesAccount: false },
      { all: 7, domain: null, lei: null },
      oneDayWindow,
    );
    expect(overOneHour).toMatchObject({
      ok: false,
      error: {
        code: "REQUIREMENT-AGE-NOT-OFFERED",
        reason: "The rules for this check allow at most 1 hour.",
      },
    });
  });

  test("refuses a bad age setting before building a requirement", () => {
    const bad = requirementFor(
      BASE_REQUIREMENT,
      NO_CHOICE,
      { all: 2 as CredentialAgeDays, domain: null, lei: null },
      ALL_NOW,
    );
    expect(bad).toMatchObject({
      ok: false,
      error: {
        code: "REQUIREMENT-AGE-NOT-OFFERED",
        reason: "2 days can't be chosen. Choose 1, 7, 30, 90, 180 or 365 days.",
      },
    });
  });
});

describe("possibleRequirements counts and canonical hashes", () => {
  test("counts 1 (empty), 14 (one recipe), and 98 (both recipes), covering all 2,352 inputs", () => {
    expect(ALL_AGE_SETTINGS).toHaveLength(294);
    expect(ALL_CHOICES).toHaveLength(8);
    expect(ALL_AGE_SETTINGS.length * ALL_CHOICES.length).toBe(2_352);

    const empty = possibleRequirements(BASE_REQUIREMENT, { domain: null, lei: null });
    expect(empty.size).toBe(1);
    expect(empty.get(requirementHash(BASE_REQUIREMENT))).toEqual(BASE_REQUIREMENT);

    const domainOnly = possibleRequirements(BASE_REQUIREMENT, { domain: 1, lei: null });
    expect(domainOnly.size).toBe(14);

    const leiOnly = possibleRequirements(BASE_REQUIREMENT, { domain: null, lei: 1 });
    expect(leiOnly.size).toBe(14);

    const both = possibleRequirements(BASE_REQUIREMENT, FULL_RECIPES);
    expect(both.size).toBe(98);

    const seenHashes = new Set<string>();
    for (const choice of ALL_CHOICES) {
      for (const ages of ALL_AGE_SETTINGS) {
        const expected = buildManual(
          choice,
          (ages.domain ?? ages.all) * DAY_SEC,
          (ages.lei ?? ages.all) * DAY_SEC,
        );
        expect(isBundleRequirement(expected)).toBe(true);
        const hash = requirementHash(expected);
        expect(both.has(hash)).toBe(true);
        expect(both.get(hash)).toEqual(expected);
        seenHashes.add(hash);
      }
    }
    expect(seenHashes.size).toBe(98);

    // Presence member never carries maxAge or recipeVersion.
    for (const req of both.values()) {
      for (const member of req.required) {
        if (!member.verificationRequired) {
          expect("maxAge" in member).toBe(false);
          expect("recipeVersion" in member).toBe(false);
        }
      }
    }

    // Disallowed age (31 days) and extra member are never found.
    const days31 = buildManual(
      { domain: true, lei: false, namesAccount: false },
      31 * DAY_SEC,
      90 * DAY_SEC,
    );
    expect(both.has(requirementHash(days31))).toBe(false);
    const extraMember: BundleRequirement = {
      ...BASE_REQUIREMENT,
      required: [
        ...BASE_REQUIREMENT.required,
        { scheme: "finra-crd", verificationRequired: false },
      ],
    };
    expect(both.has(requirementHash(extraMember))).toBe(false);
  });

  test("hashes are independent of object key order and deterministic across calls", () => {
    const first: BundleRequirement = {
      requirementVersion: "1",
      preferredPresentation: "any",
      primaryClaimSelector: "did",
      required: [
        { verificationRequired: false, scheme: "did" },
      ],
    };
    const reordered: BundleRequirement = {
      primaryClaimSelector: "did",
      required: [
        { scheme: "did", verificationRequired: false },
      ],
      preferredPresentation: "any",
      requirementVersion: "1",
    };
    expect(requirementHash(first)).toBe(requirementHash(reordered));

    const listA = [...possibleRequirements(first, FULL_RECIPES).keys()].sort();
    const listB = [...possibleRequirements(reordered, FULL_RECIPES).keys()].sort();
    expect(listA).toEqual(listB);
    expect(sha256Hex(listA.join("\n"))).toBe(sha256Hex(listB.join("\n")));
    expect(listA).toHaveLength(98);
  });
});

describe("describeRequirement", () => {
  test("returns exact sentences for both sides, foreign durations, and primaryClaimSelector", () => {
    const allThree = buildManual(
      { domain: true, lei: true, namesAccount: true },
      90 * DAY_SEC,
      30 * DAY_SEC,
    );
    expect(describeRequirement(allThree, "seller")).toEqual({
      ok: true,
      value: [
        "The seller must have a web domain with a proven link to its Demos account. The link must not be older than 90 days.",
        "The seller must name a company number that is current in the public register. The check must not be older than 30 days. This doesn't prove that the seller is that company.",
        "The seller must name at least one linked account (Twitter/X, GitHub, Discord or Telegram). Nobody checks it.",
      ],
    });
    expect(describeRequirement(allThree, "buyer")).toEqual({
      ok: true,
      value: [
        "You must have a web domain with a proven link to your Demos account. The link must not be older than 90 days.",
        "You must name a company number that is current in the public register. The check must not be older than 30 days. This doesn't prove that you are that company.",
        "You must name at least one linked account (Twitter/X, GitHub, Discord or Telegram). Nobody checks it.",
      ],
    });

    const otherPrimary: BundleRequirement = {
      requirementVersion: "1",
      required: [],
      primaryClaimSelector: "lei",
    };
    expect(describeRequirement(otherPrimary, "buyer")).toEqual({
      ok: true,
      value: ["You must show a lei identity as your main identity."],
    });
    expect(describeRequirement(otherPrimary, "seller")).toEqual({
      ok: true,
      value: ["The seller must show a lei identity as its main identity."],
    });
    expect(() => describeRequirement(BASE_REQUIREMENT, "other" as "buyer")).toThrow(TypeError);

    const foreign: BundleRequirement = {
      requirementVersion: "1",
      required: [
        {
          scheme: "domain",
          verificationRequired: true,
          maxAge: DAY_SEC,
          parameters: { verificationMethod: "demos-gcr-domain" },
        },
        {
          scheme: "lei",
          verificationRequired: true,
          maxAge: 7_200,
          parameters: { verificationMethod: "consensus-backed-proxy" },
        },
        {
          scheme: "finra-crd",
          verificationRequired: true,
          maxAge: 45,
        },
      ],
      primaryClaimSelector: "did",
    };
    const out = describeRequirement(foreign, "seller");
    expect(out).toEqual({
      ok: true,
      value: [
        "The seller must have a web domain with a proven link to its Demos account. The link must not be older than 1 day.",
        "The seller must name a company number that is current in the public register. The check must not be older than 2 hours. This doesn't prove that the seller is that company.",
        "The seller must have a checked finra-crd credential. The check must not be older than 45 seconds.",
      ],
    });
    if (out.ok) {
      expect(out.value[2]).not.toMatch(/proven|verified|trusted/i);
    }

    const social = describeRequirement(
      buildManual({ domain: false, lei: false, namesAccount: true }, 90 * DAY_SEC, 90 * DAY_SEC),
      "seller",
    );
    if (social.ok) {
      expect(social.value[0]).toBe(
        "The seller must name at least one linked account (Twitter/X, GitHub, Discord or Telegram). Nobody checks it.",
      );
      expect(social.value[0]).not.toMatch(/proven|verified|trusted/i);
    }
  });

  test("refuses malformed requirements and handles hostile inputs without throwing", () => {
    let getterCalls = 0;
    const withGetter = {};
    Object.defineProperty(withGetter, "requirementVersion", {
      enumerable: true,
      get() {
        getterCalls += 1;
        return "1";
      },
    });
    Object.defineProperty(withGetter, "required", {
      enumerable: true,
      value: [],
    });

    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 40; i += 1) {
      deep = { child: deep };
    }

    const protoObj = Object.create(null) as Record<string, unknown>;
    protoObj.requirementVersion = "1";
    protoObj.required = [];
    Object.defineProperty(protoObj, "__proto__", { value: {}, enumerable: true });

    const millionMembers = new Array(1_000_000).fill({
      scheme: "did",
      verificationRequired: false,
    });
    const throwingProxy = new Proxy(
      {},
      {
        get() { throw new Error("trap"); },
        has() { throw new Error("trap"); },
        ownKeys() { throw new Error("trap"); },
        getPrototypeOf() { throw new Error("trap"); },
      },
    );
    const cyclicParams: Record<string, unknown> = {};
    cyclicParams.self = cyclicParams;
    const paramWithGetter = {};
    Object.defineProperty(paramWithGetter, "verificationMethod", {
      enumerable: true,
      get() {
        getterCalls += 1;
        return "demos-gcr-domain";
      },
    });
    const paramWithProto = Object.create(null) as Record<string, unknown>;
    Object.defineProperty(paramWithProto, "__proto__", {
      value: { polluted: true },
      enumerable: true,
    });
    const millionGroups = new Array(1_000_000).fill([
      { scheme: "did", verificationRequired: false },
    ]);

    const malformed: unknown[] = [
      null,
      undefined,
      "1",
      new Proxy(BASE_REQUIREMENT, {}),
      throwingProxy,
      { requirementVersion: "1", required: [], oneOf: [[]] },
      { requirementVersion: "1", required: [], oneOf: millionGroups },
      {
        requirementVersion: "1",
        required: [{ scheme: "did", verificationRequired: "yes" }],
      },
      {
        requirementVersion: "1",
        required: [{ scheme: "cci-web2", verificationRequired: false, maxAge: 7_776_000 }],
      },
      {
        requirementVersion: "1",
        required: [{ scheme: "cci-web2", verificationRequired: false, recipeVersion: 1 }],
      },
      {
        requirementVersion: "1",
        required: [{ scheme: "<script>alert(1)</script>", verificationRequired: false }],
      },
      {
        requirementVersion: "1",
        required: [{ scheme: "domain", verificationRequired: true, parameters: deep }],
      },
      {
        requirementVersion: "1",
        required: [{ scheme: "domain", verificationRequired: true, parameters: cyclicParams }],
      },
      {
        requirementVersion: "1",
        required: [{ scheme: "domain", verificationRequired: true, parameters: paramWithGetter }],
      },
      {
        requirementVersion: "1",
        required: [{ scheme: "domain", verificationRequired: true, parameters: paramWithProto }],
      },
      {
        requirementVersion: "1",
        required: millionMembers,
      },
      withGetter,
      protoObj,
    ];

    for (const input of malformed) {
      const result = describeRequirement(input, "buyer");
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.code).toBe("REQUIREMENT-MALFORMED");
        expect(result.error.reason ?? "").not.toContain("<script>");
      }
    }
    expect(getterCalls).toBe(0);
  });
});

describe("unmetByOwnClaims", () => {
  test("stops on unshowable demands and allows satisfied oneOf groups", () => {
    expect(unmetByOwnClaims(BASE_REQUIREMENT, [])).toEqual([]);

    const finraReq: BundleRequirement = {
      requirementVersion: "1",
      required: [
        { scheme: "did", verificationRequired: false },
        { scheme: "finra-crd", verificationRequired: true },
      ],
      primaryClaimSelector: "did",
    };
    expect(unmetByOwnClaims(finraReq, [])).toEqual([
      "This seller asks for finra-crd. This program can't show that.",
    ]);

    const oneOfReq: BundleRequirement = {
      requirementVersion: "1",
      required: [{ scheme: "did", verificationRequired: false }],
      oneOf: [
        [
          { scheme: "finra-crd", verificationRequired: true },
          { scheme: "cci-web2", verificationRequired: false },
        ],
      ],
      primaryClaimSelector: "did",
    };
    expect(unmetByOwnClaims(oneOfReq, [{ ref: "cci-web2:twitter:alice" }])).toEqual([]);
    expect(unmetByOwnClaims(oneOfReq, [])).toEqual([
      "This seller asks for finra-crd. This program can't show that.",
      "This seller asks for cci-web2. This program can't show that.",
    ]);
    expect(unmetByOwnClaims(finraReq, [{ ref: "finra-crd:12345", verifiedBy: "junk" as unknown as NonNullable<BundleClaim["verifiedBy"]> }])).toEqual([
      "This seller asks for finra-crd. This program can't show that.",
    ]);
  });

  test("matches own domain by demosGcrDomain metadata, lei by claim, and refuses other primary identity", () => {
    const account = "a".repeat(64);
    const txHash = "1".repeat(64);
    const domainReq = buildManual({ domain: true, lei: false, namesAccount: false }, 90 * DAY_SEC, 90 * DAY_SEC);
    const leiReq = buildManual({ domain: false, lei: true, namesAccount: false }, 90 * DAY_SEC, 90 * DAY_SEC);
    const ownClaims = ownCredentialClaims({
      account,
      record: {
        result: 200,
        response: {
          web2: {
            domain: [
              {
                username: "example.com",
                sourceTransaction: { txHash, blockNumber: 12 },
                recordedAt: BASE_TIME,
              },
            ],
          },
        },
      },
      chosen: ["domain:example.com"],
    });

    expect(unmetByOwnClaims(domainReq, ownClaims)).toEqual([]);
    expect(unmetByOwnClaims(domainReq, [{ ref: "domain:example.com", verifiedBy: "junk" as unknown as NonNullable<BundleClaim["verifiedBy"]> }])).toEqual([
      "This seller asks for domain. This program can't show that.",
    ]);
    expect(
      unmetByOwnClaims(domainReq, [
        {
          ref: "domain:example.com",
          metadata: {
            demosGcrDomain: {
              context: "web2.domain",
              hostname: "example.com",
              account,
              proofUrl: "https://evil.example/.well-known/demos-cci.txt",
              sourceTransaction: { txHash, blockNumber: 12 },
              recordedAt: BASE_TIME,
            },
          },
        },
      ]),
    ).toEqual(["This seller asks for domain. This program can't show that."]);
    expect(
      unmetByOwnClaims(domainReq, [
        {
          ref: "domain:example.com",
          metadata: {
            demosGcrDomain: {
              context: "web2.domain",
              hostname: "other.example",
              account,
              proofUrl: "https://other.example/.well-known/demos-cci.txt",
              sourceTransaction: { txHash, blockNumber: 12 },
              recordedAt: BASE_TIME,
            },
          },
        },
      ]),
    ).toEqual(["This seller asks for domain. This program can't show that."]);
    expect(unmetByOwnClaims(domainReq, [{ ref: "domain:example.com" }])).toEqual([
      "This seller asks for domain. This program can't show that.",
    ]);

    expect(unmetByOwnClaims(leiReq, [{ ref: "lei:5493001KJTIIGC8Y1R12" }])).toEqual([]);
    expect(unmetByOwnClaims(leiReq, [{ ref: "lei:BAD" }])).toEqual([
      "This seller asks for lei. This program can't show that.",
    ]);

    const otherPrimary: BundleRequirement = {
      requirementVersion: "1",
      required: [],
      primaryClaimSelector: "lei",
    };
    expect(unmetByOwnClaims(otherPrimary, [{ ref: "lei:5493001KJTIIGC8Y1R12" }])).toEqual([
      "This seller asks to be shown another kind of identity. This program can't show that.",
    ]);
  });
});

describe("requiredStanding", () => {
  test("returns current for base or presence-only requirements", () => {
    expect(requiredStanding(BASE_REQUIREMENT, null, BASE_TIME)).toBe("current");
    const socialOnly = buildManual(
      { domain: false, lei: false, namesAccount: true },
      90 * DAY_SEC,
      90 * DAY_SEC,
    );
    expect(requiredStanding(socialOnly, null, BASE_TIME)).toBe("current");
  });

  test("checks exact countsUntil boundary, multiple claims, invalid at, and unknown before ended", () => {
    const domainReq = buildManual(
      { domain: true, lei: false, namesAccount: false },
      90 * DAY_SEC,
      90 * DAY_SEC,
    );
    const countsUntil = BASE_TIME + 90 * DAY_MS;
    const goodDomain = makeChecked("domain:example.com", { countsUntil });
    const oldDomain = makeChecked("domain:old.example", {
      countsUntil: BASE_TIME + 10 * DAY_MS,
    });
    const failedDomain = makeChecked("domain:bad.example", {
      decision: "fail",
      reason: "record-differs",
      controlled: false,
    });

    // At countsUntil and one millisecond later.
    expect(requiredStanding(domainReq, makeRead([goodDomain]), countsUntil)).toBe("current");
    expect(requiredStanding(domainReq, makeRead([goodDomain]), countsUntil + 1)).toBe("ended");

    // Two domains: one too old and one good -> current; both too old -> ended.
    expect(
      requiredStanding(domainReq, makeRead([oldDomain, goodDomain]), BASE_TIME + 20 * DAY_MS),
    ).toBe("current");
    expect(
      requiredStanding(
        domainReq,
        makeRead([
          oldDomain,
          makeChecked("domain:old2.example", { countsUntil: BASE_TIME + 15 * DAY_MS }),
        ]),
        BASE_TIME + 20 * DAY_MS,
      ),
    ).toBe("ended");

    // Only a fail (not expiry) or no answer -> unknown.
    expect(requiredStanding(domainReq, makeRead([failedDomain]), BASE_TIME + 5 * DAY_MS)).toBe(
      "unknown",
    );
    expect(requiredStanding(domainReq, makeRead([]), BASE_TIME + 5 * DAY_MS)).toBe("unknown");
    expect(requiredStanding(domainReq, null, BASE_TIME + 5 * DAY_MS)).toBe("unknown");

    // Fractional at and at before judgedAt -> unknown.
    expect(requiredStanding(domainReq, makeRead([goodDomain]), BASE_TIME + 2 * DAY_MS + 0.5)).toBe(
      "unknown",
    );
    expect(requiredStanding(domainReq, makeRead([goodDomain], BASE_TIME + 5 * DAY_MS), BASE_TIME + 4 * DAY_MS)).toBe(
      "unknown",
    );

    // Two demanded credentials: one unreadable and one ended, in both orders -> unknown twice.
    const domainAndLei = buildManual(
      { domain: true, lei: true, namesAccount: false },
      90 * DAY_SEC,
      90 * DAY_SEC,
    );
    const leiAndDomain: BundleRequirement = {
      ...domainAndLei,
      required: [
        domainAndLei.required[0]!,
        domainAndLei.required[2]!,
        domainAndLei.required[1]!,
      ],
    };
    const unreadableLei = makeChecked("lei:5493001KJTIIGC8Y1R12", {
      decision: "error",
      reason: "register-unavailable" as unknown as CheckedCredential["reason"],
      controlled: false,
      verifiedAt: null,
      validUntil: null,
      countsUntil: null,
    });
    const endedRead = makeRead([oldDomain, unreadableLei]);
    expect(requiredStanding(domainAndLei, endedRead, BASE_TIME + 20 * DAY_MS)).toBe("unknown");
    expect(requiredStanding(leiAndDomain, endedRead, BASE_TIME + 20 * DAY_MS)).toBe("unknown");

    // One demanded domain with both an expired claim and an unreadable claim -> unknown.
    const unreadableDomain = makeChecked("domain:unreadable.example", {
      decision: "indeterminate",
      reason: "record-unavailable",
      controlled: false,
      verifiedAt: null,
      validUntil: null,
      countsUntil: null,
    });
    expect(requiredStanding(domainReq, makeRead([oldDomain, unreadableDomain]), BASE_TIME + 20 * DAY_MS)).toBe("unknown");
    expect(requiredStanding(domainReq, makeRead([unreadableDomain, oldDomain]), BASE_TIME + 20 * DAY_MS)).toBe("unknown");
  });

  test("handles all oneOf group combinations with unknown before ended", () => {
    const oneOfVerified: BundleRequirement = {
      requirementVersion: "1",
      required: [{ scheme: "did", verificationRequired: false }],
      oneOf: [
        [
          { scheme: "domain", verificationRequired: true },
          { scheme: "lei", verificationRequired: true },
        ],
      ],
      primaryClaimSelector: "did",
    };
    const oneOfWithPresence: BundleRequirement = {
      requirementVersion: "1",
      required: [{ scheme: "did", verificationRequired: false }],
      oneOf: [
        [
          { scheme: "domain", verificationRequired: true },
          { scheme: "cci-web2", verificationRequired: false },
        ],
      ],
      primaryClaimSelector: "did",
    };

    const goodDomain = makeChecked("domain:example.com", {
      countsUntil: BASE_TIME + 90 * DAY_MS,
    });
    const oldDomain = makeChecked("domain:example.com", {
      countsUntil: BASE_TIME + 10 * DAY_MS,
    });
    const oldLei = makeChecked("lei:5493001KJTIIGC8Y1R12", {
      controlled: false,
      reason: "current" as unknown as CheckedCredential["reason"],
      fetchedAt: BASE_TIME,
      verifiedAt: BASE_TIME + 1_000,
      validUntil: BASE_TIME + 1_000 + 365 * DAY_MS,
      countsUntil: BASE_TIME + 10 * DAY_MS,
    });
    const unreadableLei = makeChecked("lei:5493001KJTIIGC8Y1R12", {
      decision: "error",
      reason: "register-unavailable" as unknown as CheckedCredential["reason"],
      controlled: false,
      verifiedAt: null,
      validUntil: null,
      countsUntil: null,
    });

    const at = BASE_TIME + 20 * DAY_MS;
    expect(requiredStanding(oneOfVerified, makeRead([goodDomain, oldLei]), at)).toBe("current");
    expect(requiredStanding(oneOfWithPresence, null, at)).toBe("current");
    expect(requiredStanding(oneOfVerified, makeRead([oldDomain, oldLei]), at)).toBe("ended");
    expect(requiredStanding(oneOfVerified, makeRead([oldDomain, unreadableLei]), at)).toBe(
      "unknown",
    );
  });

  test("checks LEI standing by kind, enforces read shape, demand maxAge, and pass invariants", () => {
    const leiReq = buildManual({ domain: false, lei: true, namesAccount: false }, 90 * DAY_SEC, 90 * DAY_SEC);
    const domainReq7 = buildManual({ domain: true, lei: false, namesAccount: false }, 7 * DAY_SEC, 90 * DAY_SEC);
    const leiPass = makeChecked("lei:5493001KJTIIGC8Y1R12", {
      controlled: false,
      reason: "current" as unknown as CheckedCredential["reason"],
      fetchedAt: BASE_TIME,
      verifiedAt: BASE_TIME + 1_000,
      validUntil: BASE_TIME + 1_000 + 365 * DAY_MS,
      countsUntil: BASE_TIME + 1_000 + 90 * DAY_MS,
    });
    const leiLimit = BASE_TIME + 1_000 + 90 * DAY_MS;

    expect(requiredStanding(leiReq, makeRead([leiPass], BASE_TIME + 2_000), leiLimit)).toBe("current");
    expect(requiredStanding(leiReq, makeRead([leiPass], BASE_TIME + 2_000), leiLimit + 1)).toBe("ended");
    expect(requiredStanding(leiReq, makeRead([{ ...leiPass, controlled: true }], BASE_TIME + 2_000), BASE_TIME + 10_000)).toBe("unknown");
    expect(requiredStanding(leiReq, makeRead([{ ...leiPass, reason: "authenticated" }], BASE_TIME + 2_000), BASE_TIME + 10_000)).toBe("unknown");
    expect(requiredStanding(leiReq, makeRead([{ ...leiPass, verifiedAt: BASE_TIME + 20_000 }], BASE_TIME + 2_000), BASE_TIME + 10_000)).toBe("unknown");

    const leiReasons = [
      "not-current",
      "invalid-or-replaced",
      "not-in-register",
      "status-unknown",
      "register-unavailable",
      "answer-unreadable",
      "read-not-provable",
      "recipe-not-usable",
    ];
    for (const reason of leiReasons) {
      const nonPass = makeChecked("lei:5493001KJTIIGC8Y1R12", {
        decision: reason === "not-current" || reason === "read-not-provable" ? "indeterminate" : reason === "invalid-or-replaced" || reason === "not-in-register" || reason === "status-unknown" ? "fail" : "error",
        reason: reason as unknown as CheckedCredential["reason"],
        controlled: false,
        verifiedAt: null,
        validUntil: null,
        countsUntil: null,
      });
      expect(requiredStanding(leiReq, makeRead([nonPass]), BASE_TIME + 10 * DAY_MS)).toBe("unknown");
    }

    const domainReq = buildManual({ domain: true, lei: false, namesAccount: false }, 90 * DAY_SEC, 90 * DAY_SEC);
    const goodDomain = makeChecked("domain:example.com");
    const at = BASE_TIME + 5 * DAY_MS;
    expect(requiredStanding(domainReq, makeRead([{ ...goodDomain, controlled: false }]), at)).toBe("unknown");
    expect(requiredStanding(domainReq, makeRead([{ ...goodDomain, reason: "record-differs" }]), at)).toBe("unknown");
    expect(requiredStanding(domainReq, makeRead([{ ...goodDomain, fetchedAt: at + 1 }]), at)).toBe("unknown");
    expect(requiredStanding(domainReq, makeRead([{ ...goodDomain, validUntil: BASE_TIME + 10 * DAY_MS, countsUntil: BASE_TIME + 10 * DAY_MS + 1 }]), at)).toBe("unknown");
    expect(requiredStanding(domainReq, makeRead([{ ...goodDomain, countsUntil: BASE_TIME + 120 * DAY_MS }]), at)).toBe("unknown");

    // Demand maxAge 7 days against answer read with 90 days.
    expect(requiredStanding(domainReq7, makeRead([goodDomain]), BASE_TIME + 7 * DAY_MS)).toBe("current");
    expect(requiredStanding(domainReq7, makeRead([goodDomain]), BASE_TIME + 7 * DAY_MS + 1)).toBe("ended");
    expect(requiredStanding(domainReq7, makeRead([goodDomain]), BASE_TIME + 20 * DAY_MS)).toBe("ended");

    // Missing or malformed CredentialRead members.
    const validRead = makeRead([goodDomain]);
    const missingJob = { ...validRead } as Record<string, unknown>;
    delete missingJob.jobId;
    const missingHash = { ...validRead } as Record<string, unknown>;
    delete missingHash.bundleHash;
    const missingNotGiven = { ...validRead } as Record<string, unknown>;
    delete missingNotGiven.notGiven;
    const badNotGiven = { ...validRead, notGiven: ["unknown-kind"] };
    const badHash = { ...validRead, bundleHash: "not-hex" };
    for (const bad of [missingJob, missingHash, missingNotGiven, badNotGiven, badHash]) {
      expect(requiredStanding(domainReq, bad as unknown as CredentialRead, at)).toBe("unknown");
    }
  });
});

test("CRED.require 10: no choice or age changes the installed policy digest", async () => {
  const { onePolicy } = await import("../../src/ingress/v1/contract/compatibility.js");
  const { PHASE1_POLICY } = await import("../../src/ingress/v1/profile/policy.js");
  const policy = {
    versions: PHASE1_POLICY.active, jobIds: "JID-1" as const, sellerRequirement: structuredClone(BASE_REQUIREMENT),
    maxClockError: null, maxFutureSkewMs: null, signing: null, maxEncodedWriteBytes: null, finalResultFrom: null,
  };
  const digest = () => {
    const result = onePolicy([policy]);
    if (!result.ok) throw new Error(result.error.code);
    return result.value.digest;
  };
  const original = digest();
  let checked = 0;
  for (const choice of ALL_CHOICES) {
    for (const setting of ALL_AGE_SETTINGS) {
      const value = requirementFor(policy.sellerRequirement, choice, setting, ALL_NOW);
      if (value.ok) expect(value.value).toEqual(BASE_REQUIREMENT);
      else expect(value.error.code).toBe("REQUIREMENT-NOT-OFFERED");
      expect(digest()).toBe(original);
      checked++;
    }
  }
  expect(checked).toBe(2352);
});
