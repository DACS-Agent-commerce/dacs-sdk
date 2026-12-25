import { generateKeyPairSync, sign as nodeSign } from "node:crypto";

import { describe, expect, test } from "vitest";

import {
  verifyCompositeVerificationRecord,
  type CompositeBundleRequirement,
  type ResolvedVerificationContent,
} from "../../src/agent/compositeVerification.js";
import { signComponentArtifact } from "../../src/artifacts/signatures.js";
import type {
  CompositeVerificationRecord,
  IdentityBundle,
  VerifyResult,
  VerifyResultRef,
} from "../../src/artifacts/types.js";
import { canonicalize, contentHash, sha256Hex } from "../../src/canonical/index.js";
import { readCredentials } from "../../src/credentials/read.js";
import { inCodeDomainRecipe } from "../../src/credentials/recipes.js";
import { credentialAt, usablePass } from "../../src/credentials/saved.js";
import type { CheckedCredential, SavedPass } from "../../src/credentials/types.js";
import { ed25519Verify, publicKeyFromRaw, rawPublicKey } from "../../src/crypto/ed25519Verify.js";
import type { DemosGcrDomainMetadata, DemosGcrResolution } from "../../src/identity/domainClaimVerification.js";

const DAY_SEC = 86_400;
const DAY_MS = DAY_SEC * 1_000;
const ACCOUNT = "a".repeat(64);
const OTHER_ACCOUNT = "b".repeat(64);
const CHECKER_KEY = "c".repeat(64);
const OTHER_CHECKER_KEY = "d".repeat(64);
const CHECKED_BY = `did:demos:agent:${CHECKER_KEY}`;
const OTHER_CHECKED_BY = `did:demos:agent:${OTHER_CHECKER_KEY}`;
const TX_HASH = "1".repeat(64);
const OTHER_TX_HASH = "2".repeat(64);
const CONTENT_HASH = "3".repeat(64);
const LINK_AT = Date.UTC(2026, 10, 3, 12, 0, 0);

function domainMetadata(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    context: "web2.domain",
    hostname: "example.com",
    account: ACCOUNT,
    proofUrl: "https://example.com/.well-known/demos-cci.txt",
    sourceTransaction: {
      txHash: TX_HASH,
      blockNumber: 42,
    },
    recordedAt: LINK_AT,
    ...overrides,
  };
}

function savedDomainPass(overrides: Partial<SavedPass> = {}): SavedPass {
  return {
    checkedBy: CHECKED_BY,
    claim: "domain:example.com",
    method: "demos-gcr-domain",
    recipeVersion: 1,
    recipeSource: "in-code",
    account: ACCOUNT,
    data: domainMetadata(),
    verifiedAt: LINK_AT,
    validUntil: LINK_AT + 365 * DAY_MS,
    fetchedAt: LINK_AT + 10 * DAY_MS,
    readFor: "job-1",
    result: {
      address: "dacs2:job-1:domain:example.com:v1",
      contentHash: CONTENT_HASH,
    },
    ...overrides,
  };
}

function domainAsk(overrides: Record<string, unknown> = {}) {
  return {
    checkedBy: CHECKED_BY,
    claim: "domain:example.com",
    method: "demos-gcr-domain",
    recipeVersion: 1,
    recipeSource: "in-code" as const,
    account: ACCOUNT,
    named: domainMetadata(),
    limitSec: 90 * DAY_SEC,
    demanded: false,
    at: LINK_AT + 40 * DAY_MS,
    ...overrides,
  };
}

describe("usablePass", () => {
  test("reuses a matching saved pass with metadata keys in any order", () => {
    const saved = savedDomainPass();
    const reorderedNamed = {
      recordedAt: LINK_AT,
      sourceTransaction: { blockNumber: 42, txHash: TX_HASH },
      proofUrl: "https://example.com/.well-known/demos-cci.txt",
      account: ACCOUNT,
      hostname: "example.com",
      context: "web2.domain",
    };

    expect(usablePass(saved, domainAsk({ named: reorderedNamed }))).toBe(saved);
  });

  test("the last millisecond counts and the first millisecond after it does not", () => {
    const saved = savedDomainPass();
    const limitSec = 90 * DAY_SEC;
    const edge = LINK_AT + limitSec * 1_000;

    expect(usablePass(saved, domainAsk({ limitSec, at: edge }))).toBe(saved);
    expect(usablePass(saved, domainAsk({ limitSec, at: edge + 1 }))).toBeNull();
    expect(usablePass(saved, domainAsk({ limitSec, at: edge + 1_000 }))).toBeNull();
  });

  test("respects shorter and longer age limits on day 100", () => {
    const saved = savedDomainPass();
    const day100 = LINK_AT + 100 * DAY_MS;

    expect(usablePass(saved, domainAsk({ limitSec: 30 * DAY_SEC, at: day100 }))).toBeNull();
    expect(usablePass(saved, domainAsk({ limitSec: 90 * DAY_SEC, at: day100 }))).toBeNull();
    expect(usablePass(saved, domainAsk({ limitSec: 180 * DAY_SEC, at: day100 }))).toBe(saved);
    expect(usablePass(saved, domainAsk({ limitSec: 365 * DAY_SEC, at: day100 }))).toBe(saved);
  });

  test("respects the recipe window even with a longer purchase limit", () => {
    const saved = savedDomainPass();
    const validUntil = LINK_AT + 365 * DAY_MS;

    expect(usablePass(saved, domainAsk({ limitSec: 730 * DAY_SEC, at: validUntil }))).toBe(saved);
    expect(usablePass(saved, domainAsk({ limitSec: 730 * DAY_SEC, at: validUntil + 1 }))).toBeNull();
  });

  test("rejects a pass when the clock went back before fetchedAt", () => {
    const saved = savedDomainPass({ fetchedAt: LINK_AT + 10 * DAY_MS });

    expect(usablePass(saved, domainAsk({ at: LINK_AT + 10 * DAY_MS }))).toBe(saved);
    expect(usablePass(saved, domainAsk({ at: LINK_AT + 10 * DAY_MS - 1 }))).toBeNull();
  });

  test("rejects a pass for another account, checker, claim, method, version or source", () => {
    const saved = savedDomainPass();

    expect(usablePass(saved, domainAsk({ account: OTHER_ACCOUNT }))).toBeNull();
    expect(usablePass(saved, domainAsk({ checkedBy: OTHER_CHECKED_BY }))).toBeNull();
    expect(usablePass(saved, domainAsk({ claim: "domain:other.example" }))).toBeNull();
    expect(usablePass(saved, domainAsk({ method: "domain-tls-control" }))).toBeNull();
    expect(usablePass(saved, domainAsk({ recipeVersion: 2 }))).toBeNull();
    expect(usablePass(saved, domainAsk({ recipeSource: "signed" }))).toBeNull();
  });

  test("rejects a pass when the domain was linked again", () => {
    const saved = savedDomainPass();
    const relinked = domainMetadata({
      sourceTransaction: { txHash: OTHER_TX_HASH, blockNumber: 99 },
      recordedAt: LINK_AT + 60 * DAY_MS,
    });

    expect(usablePass(saved, domainAsk({ named: relinked, at: LINK_AT + 65 * DAY_MS }))).toBeNull();
  });

  test("requires a valid signed result when the credential is demanded", () => {
    const withoutResult = savedDomainPass({ result: null });
    const withResult = savedDomainPass();

    expect(usablePass(withoutResult, domainAsk({ demanded: false }))).toBe(withoutResult);
    expect(usablePass(withoutResult, domainAsk({ demanded: true }))).toBeNull();
    expect(usablePass(withResult, domainAsk({ demanded: true }))).toBe(withResult);

    const badResult = savedDomainPass({
      result: { address: "dacs2:job-1:domain:example.com:v1", contentHash: "BAD" },
    });
    expect(usablePass(badResult, domainAsk({ demanded: false }))).toBeNull();
    expect(usablePass(badResult, domainAsk({ demanded: true }))).toBeNull();

    const extraResultKey = savedDomainPass({
      result: {
        address: "dacs2:job-1:domain:example.com:v1",
        contentHash: CONTENT_HASH,
        extra: true,
      } as unknown as SavedPass["result"],
    });
    expect(usablePass(extraResultKey, domainAsk({ demanded: true }))).toBeNull();
  });

  test("rejects metadata with missing, additional or changed members", () => {
    const saved = savedDomainPass();
    const missing = domainMetadata();
    delete missing.recordedAt;
    const missingNested = domainMetadata({ sourceTransaction: { txHash: TX_HASH } });
    const extraNested = domainMetadata({
      sourceTransaction: { txHash: TX_HASH, blockNumber: 42, extra: 1 },
    });
    const changedNested = domainMetadata({
      sourceTransaction: { txHash: TX_HASH, blockNumber: 43 },
    });

    expect(usablePass(saved, domainAsk({ named: missing }))).toBeNull();
    expect(usablePass(savedDomainPass({ data: missing }), domainAsk())).toBeNull();
    expect(usablePass(saved, domainAsk({ named: domainMetadata({ extra: "x" }) }))).toBeNull();
    expect(usablePass(savedDomainPass({ data: domainMetadata({ extra: "x" }) }), domainAsk())).toBeNull();
    expect(usablePass(saved, domainAsk({ named: missingNested }))).toBeNull();
    expect(usablePass(savedDomainPass({ data: missingNested }), domainAsk())).toBeNull();
    expect(usablePass(saved, domainAsk({ named: extraNested }))).toBeNull();
    expect(usablePass(savedDomainPass({ data: extraNested }), domainAsk())).toBeNull();
    expect(usablePass(saved, domainAsk({ named: changedNested }))).toBeNull();
    expect(usablePass(saved, domainAsk({ named: domainMetadata({ proofUrl: "https://example.com/other" }) }))).toBeNull();
    expect(usablePass(saved, domainAsk({ named: domainMetadata({ context: "other" }) }))).toBeNull();
    expect(usablePass(saved, domainAsk({ named: domainMetadata({ hostname: "other.example" }) }))).toBeNull();
    expect(usablePass(saved, domainAsk({ named: domainMetadata({ account: OTHER_ACCOUNT }) }))).toBeNull();
  });

  test("rejects metadata containing strange values, properties, prototypes, proxies or cycles", () => {
    const withGetter = domainMetadata();
    Object.defineProperty(withGetter, "extra", { enumerable: true, get: () => 1 });

    const withNonEnumerable = domainMetadata();
    Object.defineProperty(withNonEnumerable, "hidden", { enumerable: false, value: 1 });

    const sym = Symbol("s");
    const withSymbol = domainMetadata();
    Object.defineProperty(withSymbol, sym, { enumerable: true, value: 1 });

    const cyclic = domainMetadata();
    cyclic.self = cyclic;

    const sparse: unknown[] = [];
    sparse[0] = 1;
    sparse[2] = 3;
    const extraArrayProp = Object.assign(["a"], { extra: 1 });
    const withProtoProp = JSON.parse(
      JSON.stringify(domainMetadata()).slice(0, -1) + ',"__proto__":{"polluted":true}}',
    ) as Record<string, unknown>;
    const customProto = Object.assign(Object.create({ inherited: 1 }), domainMetadata());
    const proxied = new Proxy(domainMetadata(), {});

    const strangeCases: Record<string, unknown>[] = [
      domainMetadata({ extra: undefined }),
      domainMetadata({ extra: Number.NaN }),
      domainMetadata({ extra: Number.POSITIVE_INFINITY }),
      domainMetadata({ extra: -0 }),
      domainMetadata({ extra: 1n }),
      domainMetadata({ extra: () => "x" }),
      domainMetadata({ extra: new Date(LINK_AT) }),
      domainMetadata({ extra: /abc/ }),
      domainMetadata({ extra: new Map() }),
      domainMetadata({ extra: new Set() }),
      domainMetadata({ extra: new Uint8Array([1, 2]) }),
      domainMetadata({ extra: sparse }),
      domainMetadata({ extra: extraArrayProp }),
      withGetter,
      withNonEnumerable,
      withSymbol,
      cyclic,
      customProto,
      proxied,
    ];

    for (const strange of strangeCases) {
      expect(usablePass(savedDomainPass({ data: strange }), domainAsk({ named: strange }))).toBeNull();
    }

    expect(usablePass(savedDomainPass({ data: withProtoProp }), domainAsk())).toBeNull();
    expect(usablePass(savedDomainPass(), domainAsk({ named: withProtoProp }))).toBeNull();
  });

  test("rejects damaged SavedPass objects and inconsistent dates", () => {
    const valid = savedDomainPass();
    const withExtra = { ...valid, extra: true } as unknown as SavedPass;
    const missingField = { ...valid } as Record<string, unknown>;
    delete missingField.readFor;
    const withGetter = { ...valid };
    Object.defineProperty(withGetter, "verifiedAt", { enumerable: true, get: () => LINK_AT });
    const proxied = new Proxy(valid, {});

    expect(usablePass(null, domainAsk())).toBeNull();
    expect(usablePass(withExtra, domainAsk())).toBeNull();
    expect(usablePass(missingField as unknown as SavedPass, domainAsk())).toBeNull();
    expect(usablePass(withGetter, domainAsk())).toBeNull();
    expect(usablePass(proxied, domainAsk())).toBeNull();
    expect(usablePass(savedDomainPass({ verifiedAt: LINK_AT + 20 * DAY_MS, fetchedAt: LINK_AT + 10 * DAY_MS }), domainAsk())).toBeNull();
    expect(usablePass(savedDomainPass({ validUntil: LINK_AT - 1 }), domainAsk())).toBeNull();
    expect(usablePass(savedDomainPass({ recipeVersion: 0 }), domainAsk({ recipeVersion: 0 }))).toBeNull();
    expect(usablePass(savedDomainPass({ account: null }), domainAsk({ account: null, named: null }))).toBeNull();
    expect(usablePass(savedDomainPass(), domainAsk({ named: null }))).toBeNull();
    expect(usablePass(savedDomainPass({ verifiedAt: Number.MAX_SAFE_INTEGER - 1, fetchedAt: Number.MAX_SAFE_INTEGER - 1, validUntil: Number.MAX_SAFE_INTEGER }), domainAsk({ at: Number.MAX_SAFE_INTEGER - 1 }))).toBeNull();
    const olderRecord = domainMetadata({ recordedAt: LINK_AT - 200 * DAY_MS });
    expect(usablePass(savedDomainPass({ data: olderRecord, verifiedAt: LINK_AT }), domainAsk({ named: olderRecord, limitSec: 90 * DAY_SEC, at: LINK_AT + 10 * DAY_MS }))).toBeNull();
    const offByOneRecord = domainMetadata({ recordedAt: LINK_AT - 1 });
    expect(usablePass(savedDomainPass({ data: offByOneRecord, verifiedAt: LINK_AT }), domainAsk({ named: offByOneRecord }))).toBeNull();
    const missingRecord = domainMetadata();
    delete missingRecord.recordedAt;
    expect(usablePass(savedDomainPass({ data: missingRecord, verifiedAt: LINK_AT }), domainAsk({ named: missingRecord }))).toBeNull();
    expect(usablePass(savedDomainPass({ verifiedAt: LINK_AT + 50 * DAY_MS, fetchedAt: LINK_AT + 50 * DAY_MS, data: domainMetadata({ recordedAt: LINK_AT + 50 * DAY_MS }) }), domainAsk({ named: domainMetadata({ recordedAt: LINK_AT + 50 * DAY_MS }), at: LINK_AT + 40 * DAY_MS }))).toBeNull();
  });

  test("accepts an LEI pass without account or bundle metadata and checks verifiedAt against ask.at", () => {
    const fetchedAt = LINK_AT + 10 * DAY_MS;
    const leiPass: SavedPass = {
      checkedBy: CHECKED_BY,
      claim: "lei:5493001KJTIIGC8Y1R12",
      method: "consensus-backed-proxy",
      recipeVersion: 1,
      recipeSource: "signed",
      account: null,
      data: { legalName: "Example Corp", status: "ISSUED" },
      verifiedAt: fetchedAt + 1_000,
      validUntil: fetchedAt + 365 * DAY_MS,
      fetchedAt,
      readFor: "job-1",
      result: {
        address: "dacs2:job-1:lei:5493001KJTIIGC8Y1R12:v1",
        contentHash: CONTENT_HASH,
      },
    };
    const leiAsk = {
      checkedBy: CHECKED_BY,
      claim: "lei:5493001KJTIIGC8Y1R12",
      method: "consensus-backed-proxy",
      recipeVersion: 1,
      recipeSource: "signed" as const,
      account: null,
      named: null,
      limitSec: 90 * DAY_SEC,
      demanded: true,
      at: fetchedAt + 20 * DAY_MS,
    };

    expect(usablePass(leiPass, leiAsk)).toBe(leiPass);
    expect(usablePass(leiPass, { ...leiAsk, at: leiPass.verifiedAt })).toBe(leiPass);
    expect(usablePass(leiPass, { ...leiAsk, at: leiPass.verifiedAt - 1 })).toBeNull();
    const tenYearsAhead = fetchedAt + 3_650 * DAY_MS;
    const futureLei: SavedPass = {
      ...leiPass,
      verifiedAt: tenYearsAhead,
      validUntil: tenYearsAhead + 365 * DAY_MS,
    };
    expect(usablePass(futureLei, { ...leiAsk, at: fetchedAt + 20 * DAY_MS })).toBeNull();
    expect(usablePass(futureLei, { ...leiAsk, at: fetchedAt + 3_285 * DAY_MS })).toBeNull();
    expect(usablePass(leiPass, { ...leiAsk, named: {} })).toBeNull();
  });

  test("throws TypeError for an invalid limitSec", () => {
    const saved = savedDomainPass();
    for (const badLimit of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => usablePass(saved, domainAsk({ limitSec: badLimit }))).toThrow(TypeError);
    }
  });
});

describe("credentialAt", () => {
  test("keeps non-pass results unchanged at any time", () => {
    const cases = [
      { decision: "fail" as const, reason: "other-account" as const },
      { decision: "indeterminate" as const, reason: "record-unavailable" as const },
      { decision: "error" as const, reason: "too-many-claims" as const },
    ];
    for (const c of cases) {
      const result = credentialAt({ ...c, validUntil: null, countsUntil: null }, LINK_AT + 500 * DAY_MS);
      expect(result).toEqual(c);
    }
  });

  test("treats countsUntil and validUntil inclusively and distinguishes the two expired cases", () => {
    const countsUntil = LINK_AT + 90 * DAY_SEC * 1_000;
    const validUntil = LINK_AT + 365 * DAY_SEC * 1_000;
    const saved = Object.freeze({
      decision: "pass" as const,
      reason: "authenticated" as const,
      validUntil,
      countsUntil,
    });

    expect(credentialAt(saved, countsUntil)).toEqual({ decision: "pass", reason: "authenticated" });
    expect(credentialAt(saved, countsUntil + 1)).toEqual({ decision: "fail", reason: "older-than-limit" });
    expect(credentialAt(saved, countsUntil + 1_000)).toEqual({ decision: "fail", reason: "older-than-limit" });
    expect(credentialAt(saved, validUntil)).toEqual({ decision: "fail", reason: "older-than-limit" });
    expect(credentialAt(saved, validUntil + 1)).toEqual({ decision: "fail", reason: "proof-out-of-date" });
    expect(saved.decision).toBe("pass");
    expect(saved.reason).toBe("authenticated");
  });

  test("respects shorter and longer limits on day 100", () => {
    const day100 = LINK_AT + 100 * DAY_MS;
    const validUntil = LINK_AT + 365 * DAY_MS;

    expect(credentialAt({ decision: "pass", reason: "authenticated", validUntil, countsUntil: LINK_AT + 30 * DAY_MS }, day100))
      .toEqual({ decision: "fail", reason: "older-than-limit" });
    expect(credentialAt({ decision: "pass", reason: "authenticated", validUntil, countsUntil: LINK_AT + 90 * DAY_MS }, day100))
      .toEqual({ decision: "fail", reason: "older-than-limit" });
    expect(credentialAt({ decision: "pass", reason: "authenticated", validUntil, countsUntil: LINK_AT + 180 * DAY_MS }, day100))
      .toEqual({ decision: "pass", reason: "authenticated" });
    expect(credentialAt({ decision: "pass", reason: "authenticated", validUntil, countsUntil: LINK_AT + 365 * DAY_MS }, day100))
      .toEqual({ decision: "pass", reason: "authenticated" });
  });

  test("never reports pass when timestamps on a pass are missing or invalid", () => {
    expect(credentialAt({ decision: "pass", reason: "authenticated", validUntil: null, countsUntil: LINK_AT + DAY_MS }, LINK_AT).decision)
      .toBe("indeterminate");
    expect(credentialAt({ decision: "pass", reason: "authenticated", validUntil: LINK_AT + DAY_MS, countsUntil: null }, LINK_AT).decision)
      .toBe("indeterminate");
    expect(credentialAt({ decision: "pass", reason: "authenticated", validUntil: LINK_AT + DAY_MS, countsUntil: LINK_AT + DAY_MS }, Number.NaN).decision)
      .toBe("indeterminate");
  });

  test("matches compositeVerification time rules at every edge and 1 ms beside it", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const pubRaw = new Uint8Array(rawPublicKey(publicKey));
    const pubHex = Buffer.from(pubRaw).toString("hex");
    const verifier = `did:demos:agent:${pubHex}`;
    const signBytes = (bytes: Uint8Array) => new Uint8Array(nodeSign(null, bytes, privateKey));
    const recipeMaxAgeSec = 365 * DAY_SEC;
    const limitSec = 90 * DAY_SEC;
    const validUntil = LINK_AT + recipeMaxAgeSec * 1_000;
    const countsUntil = LINK_AT + limitSec * 1_000;

    const recipe = await signComponentArtifact(
      {
        recipeVersion: 1,
        scheme: "domain",
        defaultMethod: { kind: "demos-gcr-domain" as const },
        defaultMaxAgeSec: recipeMaxAgeSec,
        parserRules: { format: "raw" as const, matcher: "demos-gcr-domain" },
        retryClass: "transient" as const,
        availability: "live" as const,
        governance: { proposedBy: verifier, acceptedAt: LINK_AT - 1_000, anchoring: "single-signer" as const },
      },
      "dacs-recipe:v1:",
      { algorithm: "ed25519", signer: verifier, sign: signBytes },
    );

    async function checkComposite(opts: {
      verifiedAt: number;
      fetchedAt: number;
      validUntil: number;
      now: number;
      maxAgeSec?: number;
    }) {
      const req: CompositeBundleRequirement = {
        requirementVersion: "1",
        required: [
          {
            scheme: "domain",
            verificationRequired: true,
            recipeVersion: 1,
            ...(opts.maxAgeSec !== undefined ? { maxAge: opts.maxAgeSec } : {}),
          },
        ],
      };
      const attBytes = Uint8Array.from(Buffer.from("{}", "utf8"));
      const attHash = sha256Hex(attBytes);
      const result = (await signComponentArtifact(
        {
          resultVersion: "1" as const,
          scheme: "domain",
          identifier: "example.com",
          recipeVersion: 1,
          method: "demos-gcr-domain" as const,
          decision: "pass" as const,
          reason: "authenticated",
          attestation: { anchor: { kind: "storage-program" as const, locator: "stor:att" }, contentHash: attHash },
          fetchedAt: opts.fetchedAt,
          verifiedAt: opts.verifiedAt,
          validUntil: opts.validUntil,
        },
        "dacs-verifyresult:v1:",
        { algorithm: "ed25519", signer: verifier, sign: signBytes },
      )) as VerifyResult;
      const ref: VerifyResultRef = {
        anchor: { kind: "storage-program", locator: "stor:res" },
        contentHash: contentHash(result as unknown as Record<string, unknown>),
        recipeVersion: 1,
      };
      const record = (await signComponentArtifact(
        {
          recordVersion: "1" as const,
          jobId: "01J8ME0SXKQ4T9V2RC5HJ6WX7F",
          evaluatedParty: "domain:example.com",
          bundleHash: CONTENT_HASH,
          requirementHash: sha256Hex(canonicalize(req)),
          freshness: [],
          supplementary: [],
          dealSpecific: [ref],
          overallDecision: "pass" as const,
          generatedAt: Math.max(opts.now, opts.verifiedAt, opts.fetchedAt),
        },
        "dacs-composite:v1:",
        { algorithm: "ed25519", signer: verifier, sign: signBytes },
      )) as CompositeVerificationRecord;
      const resolved = new Map<string, ResolvedVerificationContent>([
        ["stor:res", { encoding: "canonical-json", value: result as unknown as Record<string, unknown> }],
        ["stor:att", { encoding: "bytes", value: attBytes }],
      ]);
      return verifyCompositeVerificationRecord(
        record,
        {
          jobId: "01J8ME0SXKQ4T9V2RC5HJ6WX7F",
          evaluatedParty: "domain:example.com",
          bundleHash: CONTENT_HASH,
          requirement: req,
          verifier,
          freshness: [],
          dealSpecific: [{ ref, scheme: "domain", identifier: "example.com", method: "demos-gcr-domain", requirement: req.required[0]! }],
        },
        {
          nowMs: () => opts.now,
          resolve: async (candidate) => resolved.get(candidate.anchor.locator) ?? null,
          resolveRecipe: async () => recipe as never,
          isRecipeSignerAuthorized: (_recipe, sig) => sig.signer === verifier,
          isVerifyResultSignerAuthorized: (_result, sig) => sig.signer === verifier,
          resolvePublicKey: async (sig) => (sig.signer === verifier ? pubRaw : null),
          verify: ({ signedBytes: payload, signature, publicKey: pk }) =>
            ed25519Verify(payload, Uint8Array.from(Buffer.from(signature.value, "base64url")), publicKeyFromRaw(pk)),
          verifyAuthorityAttestation: () => "valid",
        },
      );
    }

    async function checkRead(recordedAt: number, evaluatedAt: number) {
      const meta: DemosGcrDomainMetadata = {
        context: "web2.domain",
        hostname: "example.com",
        account: pubHex,
        proofUrl: "https://example.com/.well-known/demos-cci.txt",
        sourceTransaction: { txHash: TX_HASH, blockNumber: 42 },
        recordedAt,
      };
      const bundle: IdentityBundle = {
        bundleVersion: "1",
        presentedBy: verifier,
        presentedAt: evaluatedAt,
        sessionNonce: "n-edge",
        claims: [{ ref: verifier }, { ref: "domain:example.com", metadata: { demosGcrDomain: meta } }],
        presentation: { kind: "siwd", message: "m", signature: "s", address: verifier },
      };
      const proof = Buffer.from(signBytes(Buffer.from(`dacs-domain:v1:example.com:${pubHex}`, "utf8"))).toString("hex");
      const resolution: DemosGcrResolution = {
        status: "authenticated",
        record: meta,
        sourceAuthentication: { inclusionProofCoversTransaction: true, blockFinalized: true },
        writerAuthorization: { writer: pubHex, authorizedAccount: pubHex },
        validationProfile: { profile: "demos-web2-domain-v1", proofPayload: `demos:dw2p:ed25519:${proof}` },
      };
      const answer = await readCredentials(
        {
          jobId: "job-edge",
          checkedBy: CHECKED_BY,
          bundle,
          signedBy: pubHex,
          requiredDomainMethod: null,
          limits: { domain: limitSec, lei: limitSec },
          earlier: null,
          evaluatedAt,
          acceptInCode: true,
        },
        {
          listedLinks: async () => ({ result: 200, response: { web2: {} } }),
          provenLink: async () => resolution,
          savedPass: () => null,
          domainRecipe: inCodeDomainRecipe(null),
        },
      );
      return answer.read.credentials[0] as CheckedCredential;
    }

    // 1. verifiedAt === fetchedAt vs verifiedAt === fetchedAt + 1
    expect((await checkComposite({ verifiedAt: LINK_AT, fetchedAt: LINK_AT, validUntil, now: LINK_AT })).status).toBe("valid");
    expect((await checkRead(LINK_AT, LINK_AT)).decision).toBe("pass");
    expect(await checkComposite({ verifiedAt: LINK_AT + 1, fetchedAt: LINK_AT, validUntil: validUntil + 1, now: LINK_AT + 1 }))
      .toMatchObject({ status: "invalid", code: "verify-result-time" });
    expect((await checkRead(LINK_AT + 1, LINK_AT)).decision).toBe("indeterminate");

    // 2. now === verifiedAt + maxAge * 1000 vs + 1 ms
    expect((await checkComposite({ verifiedAt: LINK_AT, fetchedAt: LINK_AT + DAY_MS, validUntil, now: countsUntil, maxAgeSec: limitSec })).status).toBe("valid");
    expect(credentialAt({ decision: "pass", reason: "authenticated", validUntil, countsUntil }, countsUntil).decision).toBe("pass");
    expect(usablePass(savedDomainPass({ verifiedAt: LINK_AT, validUntil, fetchedAt: LINK_AT + DAY_MS }), {
      checkedBy: CHECKED_BY, claim: "domain:example.com", method: "demos-gcr-domain", recipeVersion: 1, recipeSource: "in-code",
      account: ACCOUNT, named: domainMetadata(), limitSec, demanded: false, at: countsUntil,
    })).not.toBeNull();
    expect(await checkComposite({ verifiedAt: LINK_AT, fetchedAt: LINK_AT + DAY_MS, validUntil, now: countsUntil + 1, maxAgeSec: limitSec }))
      .toMatchObject({ status: "invalid", code: "verify-result-stale" });
    expect(credentialAt({ decision: "pass", reason: "authenticated", validUntil, countsUntil }, countsUntil + 1))
      .toEqual({ decision: "fail", reason: "older-than-limit" });
    expect(usablePass(savedDomainPass({ verifiedAt: LINK_AT, validUntil, fetchedAt: LINK_AT + DAY_MS }), {
      checkedBy: CHECKED_BY, claim: "domain:example.com", method: "demos-gcr-domain", recipeVersion: 1, recipeSource: "in-code",
      account: ACCOUNT, named: domainMetadata(), limitSec, demanded: false, at: countsUntil + 1,
    })).toBeNull();

    // 3. now === validUntil vs + 1 ms
    expect((await checkComposite({ verifiedAt: LINK_AT, fetchedAt: LINK_AT + DAY_MS, validUntil, now: validUntil })).status).toBe("valid");
    expect(credentialAt({ decision: "pass", reason: "authenticated", validUntil, countsUntil: validUntil }, validUntil).decision).toBe("pass");
    expect(await checkComposite({ verifiedAt: LINK_AT, fetchedAt: LINK_AT + DAY_MS, validUntil, now: validUntil + 1 }))
      .toMatchObject({ status: "invalid", code: "verify-result-stale" });
    expect(credentialAt({ decision: "pass", reason: "authenticated", validUntil, countsUntil: validUntil }, validUntil + 1))
      .toEqual({ decision: "fail", reason: "proof-out-of-date" });

    // 4. fetchedAt === now vs fetchedAt === now + 1
    expect((await checkComposite({ verifiedAt: LINK_AT, fetchedAt: LINK_AT + DAY_MS, validUntil, now: LINK_AT + DAY_MS })).status).toBe("valid");
    expect(usablePass(savedDomainPass({ verifiedAt: LINK_AT, validUntil, fetchedAt: LINK_AT + DAY_MS }), {
      checkedBy: CHECKED_BY, claim: "domain:example.com", method: "demos-gcr-domain", recipeVersion: 1, recipeSource: "in-code",
      account: ACCOUNT, named: domainMetadata(), limitSec: recipeMaxAgeSec, demanded: false, at: LINK_AT + DAY_MS,
    })).not.toBeNull();
    expect(await checkComposite({ verifiedAt: LINK_AT, fetchedAt: LINK_AT + DAY_MS + 1, validUntil, now: LINK_AT + DAY_MS }))
      .toMatchObject({ status: "invalid", code: "verify-result-time" });
    expect(usablePass(savedDomainPass({ verifiedAt: LINK_AT, validUntil, fetchedAt: LINK_AT + DAY_MS + 1 }), {
      checkedBy: CHECKED_BY, claim: "domain:example.com", method: "demos-gcr-domain", recipeVersion: 1, recipeSource: "in-code",
      account: ACCOUNT, named: domainMetadata(), limitSec: recipeMaxAgeSec, demanded: false, at: LINK_AT + DAY_MS,
    })).toBeNull();
  });
});
