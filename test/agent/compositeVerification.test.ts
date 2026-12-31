import { describe, expect, test } from "vitest";
import { charactersNormalized, charactersNormalizedUntilSettled } from "../helpers/countReads.js";

import {
  aggregateCompositeVerification,
  aggregatePresenceAwareCompositeVerification,
  classifyPresenceClaimRequirement,
  canonicalize,
  contentHash,
  ed25519Sign,
  ed25519Verify,
  identityBundleHash,
  isCompositeVerificationRecord,
  isCompositeBundleRequirement,
  isSupplementarySignal,
  isVerificationWarning,
  isVerifyResult,
  isVerifyResultRef,
  privateKeyFromSeed,
  publicKeyFromRaw,
  publicKeyFromSeed,
  rawPublicKey,
  readCompositeVerificationRecord,
  sha256Hex,
  signComponentArtifact,
  signedBytes,
  stripSignature,
  verifyCompositeVerificationRecord,
  type AuthorityVerification,
  type CompositeBundleRequirement,
  type CompositeVerificationExpectations,
  type CompositeVerificationRecord,
  type ExpectedVerifyResult,
  type IdentityBundle,
  type RecipeDescriptor,
  type ResolvedVerificationContent,
  type VerifyCompositeVerificationDeps,
  type VerifyResult,
  type VerifyResultRef,
} from "../../src/index.js";

const VERIFIER_SEED = new Uint8Array(32).fill(21);
const AUTHORITY_SEED = new Uint8Array(32).fill(22);
const VERIFIER_KEY = rawPublicKey(publicKeyFromSeed(VERIFIER_SEED));
const AUTHORITY_KEY = rawPublicKey(publicKeyFromSeed(AUTHORITY_SEED));
const VERIFIER = `key:${Buffer.from(VERIFIER_KEY).toString("hex")}`;
const AUTHORITY = `key:${Buffer.from(AUTHORITY_KEY).toString("hex")}`;
const PARTY = "domain:alice.example";
const BUNDLE_HASH = "a".repeat(64);
const NOW = 1780000000000;
const RESULT_LOCATOR = "stor:verify-result-1";
const AUTHORITY_LOCATOR = "https://authority.example/evidence-1";

function withoutSignature(record: CompositeVerificationRecord): Omit<CompositeVerificationRecord, "signature"> {
  const copy: Partial<CompositeVerificationRecord> = { ...record };
  delete copy.signature;
  return copy as Omit<CompositeVerificationRecord, "signature">;
}

const requirement: CompositeBundleRequirement = {
  requirementVersion: "1",
  required: [
    {
      scheme: "domain",
      verificationRequired: true,
      recipeVersion: 1,
    },
  ],
};

async function signResult(
  unsigned: Omit<VerifyResult, "signature">,
): Promise<VerifyResult> {
  return (await signComponentArtifact(unsigned, "dacs-verifyresult:v1:", {
    algorithm: "ed25519",
    signer: VERIFIER,
    sign: (bytes) => ed25519Sign(bytes, privateKeyFromSeed(VERIFIER_SEED)),
  })) as VerifyResult;
}

async function signRecord(
  unsigned: Omit<CompositeVerificationRecord, "signature">,
): Promise<CompositeVerificationRecord> {
  return (await signComponentArtifact(unsigned, "dacs-composite:v1:", {
    algorithm: "ed25519",
    signer: VERIFIER,
    sign: (bytes) => ed25519Sign(bytes, privateKeyFromSeed(VERIFIER_SEED)),
  })) as CompositeVerificationRecord;
}

async function fixture() {
  const recipe = await signComponentArtifact(
    {
      recipeVersion: 1,
      scheme: "domain",
      defaultMethod: {
        kind: "consensus-backed-proxy" as const,
        endpoint: {
          method: "GET" as const,
          urlTemplate: "https://authority.example/{identifier}",
        },
      },
      defaultMaxAgeSec: 3600,
      parserRules: { format: "json" as const, successJsonPath: "$.active" },
      retryClass: "permanent" as const,
      availability: "live" as const,
      governance: {
        proposedBy: VERIFIER,
        acceptedAt: NOW - 1_000,
        anchoring: "single-signer" as const,
      },
    },
    "dacs-recipe:v1:",
    {
      algorithm: "ed25519",
      signer: VERIFIER,
      sign: (bytes) => ed25519Sign(bytes, privateKeyFromSeed(VERIFIER_SEED)),
    },
  );
  const authorityBytes = Uint8Array.from(Buffer.from('{"active":true}', "utf8"));
  const authoritySignature = ed25519Sign(
    signedBytes("dacs-x-test-authority:v1:", sha256Hex(authorityBytes)),
    privateKeyFromSeed(AUTHORITY_SEED),
  );
  const attestation = {
    anchor: { kind: "https" as const, locator: AUTHORITY_LOCATOR },
    contentHash: sha256Hex(authorityBytes),
    signer: AUTHORITY,
  };
  const result = await signResult({
    resultVersion: "1",
    scheme: "domain",
    identifier: "alice.example",
    recipeVersion: 1,
    method: "consensus-backed-proxy",
    decision: "pass",
    reason: "authority confirmed claim",
    attestation,
    data: { active: true },
    fetchedAt: NOW - 20,
    verifiedAt: NOW - 10,
  });
  const ref: VerifyResultRef = {
    anchor: { kind: "storage-program", locator: RESULT_LOCATOR },
    contentHash: contentHash(result as unknown as Record<string, unknown>),
    recipeVersion: 1,
  };
  const record = await signRecord({
    recordVersion: "1",
    jobId: "01J8ME0SXKQ4T9V2RC5HJ6WX7F",
    evaluatedParty: PARTY,
    bundleHash: BUNDLE_HASH,
    requirementHash: sha256Hex(canonicalize(requirement)),
    freshness: [],
    supplementary: [],
    dealSpecific: [ref],
    overallDecision: "pass",
    generatedAt: NOW,
  });
  const expectedResult: ExpectedVerifyResult = {
    ref,
    scheme: "domain",
    identifier: "alice.example",
    method: "consensus-backed-proxy",
    requirement: requirement.required[0]!,
  };
  const expected: CompositeVerificationExpectations = {
    jobId: "01J8ME0SXKQ4T9V2RC5HJ6WX7F",
    evaluatedParty: PARTY,
    bundleHash: BUNDLE_HASH,
    requirement,
    verifier: VERIFIER,
    freshness: [],
    dealSpecific: [expectedResult],
  };
  const resolved = new Map<string, ResolvedVerificationContent>([
    [RESULT_LOCATOR, { encoding: "canonical-json", value: result as unknown as Record<string, unknown> }],
    [AUTHORITY_LOCATOR, { encoding: "bytes", value: authorityBytes }],
  ]);
  const deps: VerifyCompositeVerificationDeps<Uint8Array> = {
    nowMs: () => NOW,
    resolve: async (candidate) => resolved.get(candidate.anchor.locator) ?? null,
    resolveRecipe: async () => recipe,
    isRecipeSignerAuthorized: (_recipe, signature) =>
      signature.signer === VERIFIER,
    isVerifyResultSignerAuthorized: (_result, signature) => signature.signer === VERIFIER,
    resolvePublicKey: async (signature) =>
      signature.signer === VERIFIER ? VERIFIER_KEY : null,
    verify: ({ signedBytes: payload, signature, publicKey }) =>
      ed25519Verify(
        payload,
        Uint8Array.from(Buffer.from(signature.value, "base64url")),
        publicKeyFromRaw(publicKey),
      ),
    verifyAuthorityAttestation: ({ result: candidate, content }) => {
      if (
        candidate.attestation.signer !== AUTHORITY ||
        content.encoding !== "bytes"
      ) {
        return "invalid";
      }
      return ed25519Verify(
        signedBytes("dacs-x-test-authority:v1:", sha256Hex(content.value)),
        authoritySignature,
        publicKeyFromRaw(AUTHORITY_KEY),
      )
        ? "valid"
        : "invalid";
    },
  };
  return {
    record,
    result,
    recipe,
    ref,
    expected,
    expectedResult,
    authorityBytes,
    resolved,
    deps,
  };
}

async function withRecord(
  original: CompositeVerificationRecord,
  patch: Partial<Omit<CompositeVerificationRecord, "signature">>,
): Promise<CompositeVerificationRecord> {
  return signRecord({
    ...(stripSignature(original as unknown as Record<string, unknown>) as Omit<
      CompositeVerificationRecord,
      "signature"
    >),
    ...patch,
  });
}

async function withResult(
  original: VerifyResult,
  patch: Partial<Omit<VerifyResult, "signature">>,
): Promise<VerifyResult> {
  return signResult({
    ...(stripSignature(original as unknown as Record<string, unknown>) as Omit<
      VerifyResult,
      "signature"
    >),
    ...patch,
  });
}

describe("claim references in presence decisions", () => {
  const long = `${VERIFIER}?note=`.padEnd(64 * 1024, "a");
  const member = { scheme: "key", verificationRequired: false };
  const selection: CompositeBundleRequirement = {
    requirementVersion: "1", required: [member], primaryClaimSelector: "key",
  };

  function identity(presentedBy: string): IdentityBundle {
    return {
      bundleVersion: "1", presentedBy, presentedAt: NOW - 1,
      claims: [
        ...Array.from({ length: 128 }, (_, i) => ({ ref: `key:${i.toString(16)}` })),
        { ref: VERIFIER },
      ],
      presentation: { kind: "siwd", address: presentedBy, message: "test", signature: "pending" },
    };
  }

  test("reads one exact reference across claims of its scheme", () => {
    const bundle = identity(VERIFIER);
    const read = charactersNormalized(() => {
      expect(classifyPresenceClaimRequirement(bundle, member, NOW, long)).toBe("pass");
    });
    expect(read).toBeLessThan(8 * long.length);
  });

  test("reads the presenter once when selecting a presence claim", () => {
    const bundle = identity(long);
    const read = charactersNormalized(() => {
      expect(aggregatePresenceAwareCompositeVerification({
        bundle, requirement: selection, evaluatedAt: NOW, verified: [],
      })).toBe("pass");
    });
    expect(read).toBeLessThan(8 * long.length);
  });

  test("matches verified entries against one presented identity", async () => {
    const { ref } = await fixture();
    const bundle = identity(VERIFIER);
    bundle.claims = [{ ref: long, verifiedBy: ref }];
    const requirement = { scheme: "key", verificationRequired: true };
    const verified = identity(VERIFIER).claims.map((claim) => ({
      requirement, ref, decision: "pass" as const, claimRef: claim.ref,
    }));
    const read = charactersNormalized(() => {
      expect(aggregatePresenceAwareCompositeVerification({
        bundle, requirement: { ...selection, required: [requirement] }, evaluatedAt: NOW, verified,
      })).toBe("pass");
    });
    expect(read).toBeLessThan(8 * long.length);
  });

  test("shares parsed claims across presence requirements", () => {
    const bundle = identity(VERIFIER);
    bundle.claims = [{ ref: long }];
    const required = Array.from({ length: 48 }, () => ({ scheme: "lei", verificationRequired: false }));
    const read = charactersNormalized(() => {
      expect(aggregatePresenceAwareCompositeVerification({
        bundle, requirement: { requirementVersion: "1", required }, evaluatedAt: NOW, verified: [],
      })).toBe("fail");
    });
    expect(read).toBeLessThan(12 * long.length);
  });

  test("reads one presenter in the authenticated record selector", async () => {
    const f = await fixture();
    const bundle = identity(long);
    const bundleHash = identityBundleHash(bundle);
    const bytes = signedBytes("dacs-bundle-presentation:v1:", bundleHash);
    if (bundle.presentation.kind !== "siwd") throw new Error("expected SIWD");
    bundle.presentation.signature = Buffer.from(
      ed25519Sign(bytes, privateKeyFromSeed(VERIFIER_SEED)),
    ).toString("hex");
    const record = await withRecord(f.record, {
      evaluatedParty: VERIFIER, bundleHash, requirementHash: sha256Hex(canonicalize(selection)),
      dealSpecific: [], overallDecision: "pass",
    });
    const read = await charactersNormalizedUntilSettled(async () => {
      await expect(verifyCompositeVerificationRecord(record, {
        ...f.expected, evaluatedParty: VERIFIER, bundleHash, requirement: selection, dealSpecific: [],
        presence: { bundle, sessionRecipeRegistrySnapshotHash: "c".repeat(64) },
      }, {
        ...f.deps,
        isSessionRecipeRegistrySnapshotAuthenticated: () => true,
        verifyIdentityPresentation: ({ bundle: candidate, bundleHash: hash }) =>
          candidate.presentation.kind === "siwd" && ed25519Verify(
            signedBytes("dacs-bundle-presentation:v1:", hash),
            Buffer.from(candidate.presentation.signature, "hex"),
            publicKeyFromSeed(VERIFIER_SEED),
          ),
      })).resolves.toMatchObject({ status: "valid" });
    });
    expect(read).toBeLessThan(32 * long.length);
  });
});

describe("strict DACS-2 composite verification closure", () => {
  test("implements the complete §7.7.1 required, oneOf and cross-precedence matrix", async () => {
    const f = await fixture();
    const result = (
      scheme: string,
      decision: VerifyResult["decision"],
    ): VerifyResult => ({
      ...f.result,
      scheme,
      identifier: `${scheme}-identifier`,
      decision,
    });
    const requiredOnly: CompositeBundleRequirement = {
      requirementVersion: "1",
      required: [{ scheme: "required", verificationRequired: true }],
    };
    expect(aggregateCompositeVerification([], requiredOnly)).toBe("fail");
    for (const decision of [
      "pass",
      "fail",
      "error",
      "indeterminate",
    ] as const) {
      expect(
        aggregateCompositeVerification(
          [result("required", decision)],
          requiredOnly,
        ),
      ).toBe(decision);
    }

    const oneOfOnly: CompositeBundleRequirement = {
      requirementVersion: "1",
      required: [],
      oneOf: [[
        { scheme: "choice-a", verificationRequired: true },
        { scheme: "choice-b", verificationRequired: true },
      ]],
    };
    expect(
      aggregateCompositeVerification(
        [result("choice-a", "pass"), result("choice-b", "error")],
        oneOfOnly,
      ),
    ).toBe("pass");
    expect(
      aggregateCompositeVerification(
        [result("choice-a", "error"), result("choice-b", "fail")],
        oneOfOnly,
      ),
    ).toBe("error");
    expect(
      aggregateCompositeVerification(
        [result("choice-a", "indeterminate"), result("choice-b", "fail")],
        oneOfOnly,
      ),
    ).toBe("indeterminate");
    expect(
      aggregateCompositeVerification(
        [result("choice-a", "fail"), result("choice-b", "fail")],
        oneOfOnly,
      ),
    ).toBe("fail");

    expect(
      aggregateCompositeVerification(
        [result("required", "fail"), result("choice-a", "error")],
        {
          ...oneOfOnly,
          required: [{ scheme: "required", verificationRequired: true }],
        },
      ),
    ).toBe("fail");
  });

  test("accepts a complete Standard-backed signed reference closure", async () => {
    const f = await fixture();
    await expect(
      verifyCompositeVerificationRecord(f.record, f.expected, f.deps),
    ).resolves.toMatchObject({ status: "valid", record: f.record });
  });

  test("preserves fail-first selector precedence when another result is unavailable", async () => {
    const f = await fixture();
    const evaluatedParty = "lei:5493001KJTIIGC8Y1R12";
    const presenceRequirement: CompositeBundleRequirement = {
      requirementVersion: "1",
      required: [
        { scheme: "lei", verificationRequired: false },
        { scheme: "domain", verificationRequired: true, recipeVersion: 1 },
      ],
      primaryClaimSelector: "lei",
    };
    const bundle: IdentityBundle = {
      bundleVersion: "1",
      presentedBy: evaluatedParty,
      presentedAt: NOW - 1,
      claims: [
        { ref: evaluatedParty },
        { ref: PARTY, verifiedBy: f.ref },
      ],
      presentation: {
        kind: "per-claim",
        signatures: [{ ref: VERIFIER, signature: "authenticated-in-test" }],
      },
    };
    const bundleHash = identityBundleHash(bundle);
    const record = await withRecord(f.record, {
      evaluatedParty,
      bundleHash,
      requirementHash: sha256Hex(canonicalize(presenceRequirement)),
      overallDecision: "fail",
    });
    const expected: CompositeVerificationExpectations = {
      ...f.expected,
      evaluatedParty,
      bundleHash,
      requirement: presenceRequirement,
      dealSpecific: [{
        ...f.expectedResult,
        requirement: presenceRequirement.required[1]!,
      }],
      presence: {
        bundle,
        sessionRecipeRegistrySnapshotHash: "c".repeat(64),
      },
    };

    await expect(verifyCompositeVerificationRecord(record, expected, {
      ...f.deps,
      resolve: async () => null,
      isSessionRecipeRegistrySnapshotAuthenticated: () => true,
      verifyIdentityPresentation: () => true,
    })).resolves.toMatchObject({
      status: "valid",
      record: { overallDecision: "fail" },
      dealSpecific: [],
      indeterminateEvidence: [{
        collection: "dealSpecific",
        index: 0,
        ref: f.ref,
      }],
    });
  });

  async function selectorReplay(source: "proof" | "presence") {
    const f = await fixture();
    const short = { ...f.expectedResult.requirement, maxAge: 1 };
    const long = { ...short, maxAge: 2 };
    const other = "lei:5493001KJTIIGC8Y1R12";
    const selected: CompositeBundleRequirement = {
      requirementVersion: "1",
      primaryClaimSelector: "domain",
      required: source === "presence" ? [{ scheme: "domain", verificationRequired: false }] : [],
      oneOf: [[short, long, { scheme: "lei", verificationRequired: false }]],
    };
    const bundle: IdentityBundle = {
      bundleVersion: "1",
      presentedBy: PARTY,
      presentedAt: NOW,
      claims: [
        source === "proof" ? { ref: PARTY, verifiedBy: f.ref } : { ref: PARTY },
        { ref: other },
      ],
      presentation: {
        kind: "per-claim",
        signatures: [{ ref: VERIFIER, signature: "authenticated-in-test" }],
      },
    };
    const bundleHash = identityBundleHash(bundle);
    const record = await withRecord(f.record, {
      bundleHash,
      requirementHash: sha256Hex(canonicalize(selected)),
      dealSpecific: source === "proof" ? [f.ref] : [],
    });
    const expected: CompositeVerificationExpectations = {
      ...f.expected,
      bundleHash,
      requirement: selected,
      dealSpecific: source === "proof" ? [{ ...f.expectedResult, requirement: short }] : [],
      presence: { bundle, sessionRecipeRegistrySnapshotHash: sha256Hex(canonicalize([f.recipe])) },
    };
    return (ageMs: number) => verifyCompositeVerificationRecord(record, expected, {
      ...f.deps,
      nowMs: () => f.result.verifiedAt + ageMs,
      isSessionRecipeRegistrySnapshotAuthenticated: () => true,
      verifyIdentityPresentation: () => true,
      isPresentedClaimControlled: ({ claim }) => claim.ref === PARTY,
    });
  }

  test("a shared primary proof qualifies through the last applicable maxAge", async () => {
    const replay = await selectorReplay("proof");
    await expect(replay(2_000)).resolves.toMatchObject({ status: "valid", record: { overallDecision: "pass" } });
    await expect(replay(2_001)).resolves.toMatchObject({
      status: "invalid",
      code: "aggregation-mismatch",
      detail: "record=pass; recomputed=fail",
    });
  });

  test("a controlled primary presence claim qualifies when another scheme passes the group by presence", async () => {
    const replay = await selectorReplay("presence");
    await expect(replay(2_001)).resolves.toMatchObject({ status: "valid", record: { overallDecision: "pass" } });
  });

  test("snapshots the composite before any asynchronous verifier callback", async () => {
    const f = await fixture();
    const wrongJob = await withRecord(f.record, {
      jobId: "01J8ME0SXKQ4T9V2RC5HJ6WX7G",
    });
    const candidate = structuredClone(f.record);
    candidate.signature = structuredClone(wrongJob.signature);
    const result = await verifyCompositeVerificationRecord(
      candidate,
      f.expected,
      {
        ...f.deps,
        resolvePublicKey: async (signature) => {
          candidate.jobId = "01J8ME0SXKQ4T9V2RC5HJ6WX7G";
          await Promise.resolve();
          return signature.signer === VERIFIER ? VERIFIER_KEY : null;
        },
      },
    );
    expect(result).toMatchObject({ status: "invalid", code: "record-signature" });
  });

  test("snapshots resolved VerifyResults before signature callbacks", async () => {
    const f = await fixture();
    const replay = await withResult(f.result, { identifier: "mallory.example" });
    const candidate = structuredClone(f.result);
    candidate.signature = structuredClone(replay.signature);
    f.resolved.set(RESULT_LOCATOR, {
      encoding: "canonical-json",
      value: candidate as unknown as Record<string, unknown>,
    });
    let keyResolutions = 0;
    const result = await verifyCompositeVerificationRecord(
      f.record,
      f.expected,
      {
        ...f.deps,
        resolvePublicKey: async (signature) => {
          keyResolutions += 1;
          if (keyResolutions === 2) candidate.identifier = "mallory.example";
          await Promise.resolve();
          return signature.signer === VERIFIER ? VERIFIER_KEY : null;
        },
      },
    );
    expect(result).toMatchObject({
      status: "invalid",
      code: "verify-result-signature",
    });
  });

  test("isolates expectations, authority bytes, and the returned closure", async () => {
    const f = await fixture();
    const expected = structuredClone(f.expected);
    const authorityBytes = Uint8Array.from(f.authorityBytes);
    f.resolved.set(AUTHORITY_LOCATOR, {
      encoding: "bytes",
      value: authorityBytes,
    });
    const result = await verifyCompositeVerificationRecord(
      f.record,
      expected,
      {
        ...f.deps,
        resolvePublicKey: async (signature) => {
          expected.jobId = "01J8ME0SXKQ4T9V2RC5HJ6WX7H";
          await Promise.resolve();
          return signature.signer === VERIFIER ? VERIFIER_KEY : null;
        },
        verifyAuthorityAttestation: (input) => {
          authorityBytes[0] = 0;
          return f.deps.verifyAuthorityAttestation(input);
        },
      },
    );
    expect(result.status).toBe("valid");
    if (result.status !== "valid") return;
    expect(result.record.jobId).toBe("01J8ME0SXKQ4T9V2RC5HJ6WX7F");
    expect(result.dealSpecific[0]?.identifier).toBe("alice.example");
    result.record.dealSpecific[0]!.contentHash = "f".repeat(64);
    result.dealSpecific[0]!.data!.active = false;
    expect(f.record.dealSpecific[0]?.contentHash).toBe(f.ref.contentHash);
    expect(f.result.data).toEqual({ active: true });
  });

  test("exports exact guards for every current §7.5/§7.7 shape", async () => {
    const f = await fixture();
    expect(isVerifyResult(f.result)).toBe(true);
    expect(isVerifyResultRef(f.ref)).toBe(true);
    expect(
      isSupplementarySignal({
        source: "dacs-5",
        signalType: "completion-rate",
        value: 1,
        observedAt: NOW,
      }),
    ).toBe(true);
    expect(
      isVerificationWarning({
        claimRef: PARTY,
        code: "AUTHORITY_RATE_LIMITED",
        retryable: true,
        suggestedRetryAfterMs: 1000,
      }),
    ).toBe(true);
    expect(isCompositeVerificationRecord(f.record)).toBe(true);
    expect(isVerifyResult({ ...f.result, resultVersion: "2" })).toBe(false);
    expect(isCompositeVerificationRecord({ ...f.record, recordVersion: "2" })).toBe(false);
    expect(readCompositeVerificationRecord(f.record)).toEqual({
      compatibility: "current",
      record: f.record,
    });
  });

  test("exact wire guards reject inherited fields, accessors, and nested overlays", async () => {
    const f = await fixture();
    expect(isVerifyResult(Object.create(f.result))).toBe(false);
    expect(isVerifyResultRef(Object.create(f.ref))).toBe(false);
    expect(isCompositeVerificationRecord(Object.create(f.record))).toBe(false);
    expect(isCompositeBundleRequirement(Object.create(requirement))).toBe(false);
    expect(
      isCompositeVerificationRecord({
        ...f.record,
        signature: Object.create(f.record.signature),
      }),
    ).toBe(false);
    expect(
      isVerifyResultRef({
        ...f.ref,
        anchor: Object.create(f.ref.anchor),
      }),
    ).toBe(false);
    const accessorRecord = structuredClone(f.record);
    Object.defineProperty(accessorRecord, "jobId", {
      enumerable: true,
      get: () => "01J8ME0SXKQ4T9V2RC5HJ6WX7F",
    });
    expect(isCompositeVerificationRecord(accessorRecord)).toBe(false);
    expect(isVerifyResult({ ...f.result, validUntil: undefined })).toBe(false);
    expect(isCompositeVerificationRecord({ ...f.record, warnings: undefined })).toBe(false);
    const sparseRecord = structuredClone(f.record);
    sparseRecord.dealSpecific = new Array(1);
    expect(isCompositeVerificationRecord(sparseRecord)).toBe(false);
    expect(
      isCompositeBundleRequirement({
        ...requirement,
        required: new Array(1),
      }),
    ).toBe(false);
    expect(
      isVerifyResult({
        ...f.result,
        data: { nested: { omittedByJson: undefined } },
      }),
    ).toBe(false);
    expect(
      isVerifyResult({
        ...f.result,
        data: { values: new Array(1) },
      }),
    ).toBe(false);
    expect(
      isCompositeBundleRequirement({
        ...requirement,
        required: [
          {
            ...requirement.required[0]!,
            parameters: { omittedByJson: undefined },
          },
        ],
      }),
    ).toBe(false);
  });

  test.each([
    [
      "jobId",
      "01J8ME0SXKQ4T9V2RC5HJ6WX7J",
      "job-mismatch",
    ],
    ["evaluatedParty", "domain:mallory.example", "evaluated-party-mismatch"],
    ["bundleHash", "b".repeat(64), "bundle-hash-mismatch"],
    ["requirementHash", "c".repeat(64), "requirement-hash-mismatch"],
  ] as const)("rejects wrong %s binding", async (field, value, code) => {
    const f = await fixture();
    const altered = { ...f.record, [field]: value };
    await expect(
      verifyCompositeVerificationRecord(altered, f.expected, f.deps),
    ).resolves.toMatchObject({ status: "invalid", code });
  });

  test("rejects an evaluated party that differs from the expected party by a parameter", async () => {
    const f = await fixture();
    const keyParty = `key:${"ab".repeat(32)}`;
    const record = await withRecord(f.record, {
      evaluatedParty: `${keyParty}?alias=work`,
    });
    await expect(
      verifyCompositeVerificationRecord(
        record,
        { ...f.expected, evaluatedParty: keyParty },
        f.deps,
      ),
    ).resolves.toMatchObject({ status: "invalid", code: "evaluated-party-mismatch" });
  });

  test("accepts a record signer written as a parameter variant of the verifier", async () => {
    const f = await fixture();
    const unsigned = withoutSignature(f.record);
    const record = (await signComponentArtifact(unsigned, "dacs-composite:v1:", {
      algorithm: "ed25519",
      signer: `${VERIFIER}?alias=work`,
      sign: (bytes) => ed25519Sign(bytes, privateKeyFromSeed(VERIFIER_SEED)),
    })) as CompositeVerificationRecord;
    await expect(
      verifyCompositeVerificationRecord(record, f.expected, {
        ...f.deps,
        resolvePublicKey: async (signature) =>
          signature.signer.startsWith(VERIFIER) ? VERIFIER_KEY : null,
      }),
    ).resolves.toMatchObject({ status: "valid" });
  });

  test("rejects a record signed by a different identity that shares the verifier's parameters", async () => {
    const f = await fixture();
    const unsigned = withoutSignature(f.record);
    const record = (await signComponentArtifact(unsigned, "dacs-composite:v1:", {
      algorithm: "ed25519",
      signer: `${AUTHORITY}?alias=work`,
      sign: (bytes) => ed25519Sign(bytes, privateKeyFromSeed(VERIFIER_SEED)),
    })) as CompositeVerificationRecord;
    await expect(
      verifyCompositeVerificationRecord(record, f.expected, {
        ...f.deps,
        resolvePublicKey: async () => VERIFIER_KEY,
      }),
    ).resolves.toMatchObject({ status: "invalid", code: "record-signature" });
  });

  test("rejects missing/malformed/currently unsupported signatures and shapes", async () => {
    const f = await fixture();
    const unsigned = withoutSignature(f.record);
    await expect(
      verifyCompositeVerificationRecord(unsigned, f.expected, f.deps),
    ).resolves.toMatchObject({ status: "invalid", code: "record-shape" });
    await expect(
      verifyCompositeVerificationRecord(
        { ...f.record, signature: { ...f.record.signature, value: "tampered" } },
        f.expected,
        f.deps,
      ),
    ).resolves.toMatchObject({ status: "invalid", code: "record-signature" });
  });

  test("rejects VerifyResult content-hash and recipe substitutions", async () => {
    const f = await fixture();
    const badHashRef = { ...f.ref, contentHash: "0".repeat(64) };
    const badHashRecord = await withRecord(f.record, { dealSpecific: [badHashRef] });
    const badHashExpected = {
      ...f.expected,
      dealSpecific: [{ ...f.expectedResult, ref: badHashRef }],
    };
    await expect(
      verifyCompositeVerificationRecord(badHashRecord, badHashExpected, f.deps),
    ).resolves.toMatchObject({ status: "invalid", code: "verify-result-hash" });

    const wrongRecipeRef = { ...f.ref, recipeVersion: 2 };
    const wrongRecipeRecord = await withRecord(f.record, {
      dealSpecific: [wrongRecipeRef],
    });
    await expect(
      verifyCompositeVerificationRecord(
        wrongRecipeRecord,
        {
          ...f.expected,
          dealSpecific: [{ ...f.expectedResult, ref: wrongRecipeRef }],
        },
        f.deps,
      ),
    ).resolves.toMatchObject({ status: "invalid", code: "verify-result-recipe" });
  });

  test("rejects expired results under validUntil and listing maxAge", async () => {
    const f = await fixture();
    const expired = await withResult(f.result, { validUntil: NOW - 1 });
    const expiredRef = {
      ...f.ref,
      contentHash: contentHash(expired as unknown as Record<string, unknown>),
    };
    f.resolved.set(RESULT_LOCATOR, {
      encoding: "canonical-json",
      value: expired as unknown as Record<string, unknown>,
    });
    const expiredRecord = await withRecord(f.record, {
      dealSpecific: [expiredRef],
    });
    await expect(
      verifyCompositeVerificationRecord(
        expiredRecord,
        {
          ...f.expected,
          dealSpecific: [{ ...f.expectedResult, ref: expiredRef }],
        },
        f.deps,
      ),
    ).resolves.toMatchObject({ status: "invalid", code: "verify-result-stale" });

    const old = await withResult(f.result, {
      fetchedAt: NOW - 2_010,
      verifiedAt: NOW - 2_000,
    });
    const oldRef = {
      ...f.ref,
      contentHash: contentHash(old as unknown as Record<string, unknown>),
    };
    const tightRequirement: CompositeBundleRequirement = {
      ...requirement,
      required: [{ ...requirement.required[0]!, maxAge: 1 }],
    };
    f.resolved.set(RESULT_LOCATOR, {
      encoding: "canonical-json",
      value: old as unknown as Record<string, unknown>,
    });
    const tightRecord = await withRecord(f.record, {
      requirementHash: sha256Hex(canonicalize(tightRequirement)),
      dealSpecific: [oldRef],
    });
    await expect(
      verifyCompositeVerificationRecord(
        tightRecord,
        {
          ...f.expected,
          requirement: tightRequirement,
          dealSpecific: [
            {
              ...f.expectedResult,
              ref: oldRef,
              requirement: tightRequirement.required[0]!,
            },
          ],
        },
        f.deps,
      ),
    ).resolves.toMatchObject({ status: "invalid", code: "verify-result-stale" });
  });

  test("rejects inverted VerifyResult windows and pre-result record generation", async () => {
    const f = await fixture();
    const inverted = await withResult(f.result, {
      validUntil: f.result.verifiedAt - 1,
    });
    const invertedRef = {
      ...f.ref,
      contentHash: contentHash(inverted as unknown as Record<string, unknown>),
    };
    f.resolved.set(RESULT_LOCATOR, {
      encoding: "canonical-json",
      value: inverted as unknown as Record<string, unknown>,
    });
    const invertedRecord = await withRecord(f.record, {
      dealSpecific: [invertedRef],
    });
    await expect(
      verifyCompositeVerificationRecord(
        invertedRecord,
        {
          ...f.expected,
          dealSpecific: [{ ...f.expectedResult, ref: invertedRef }],
        },
        f.deps,
      ),
    ).resolves.toMatchObject({ status: "invalid", code: "verify-result-time" });

    f.resolved.set(RESULT_LOCATOR, {
      encoding: "canonical-json",
      value: f.result as unknown as Record<string, unknown>,
    });
    const earlyRecord = await withRecord(f.record, {
      generatedAt: f.result.verifiedAt - 1,
    });
    await expect(
      verifyCompositeVerificationRecord(earlyRecord, f.expected, f.deps),
    ).resolves.toMatchObject({ status: "invalid", code: "record-time" });
  });

  test("rejects fetched/verified inversion and future-dated result or record times", async () => {
    for (const patch of [
      { fetchedAt: NOW - 5, verifiedAt: NOW - 10 },
      { fetchedAt: NOW + 1, verifiedAt: NOW + 1 },
    ]) {
      const f = await fixture();
      const candidate = await withResult(f.result, patch);
      const candidateRef = {
        ...f.ref,
        contentHash: contentHash(candidate as unknown as Record<string, unknown>),
      };
      f.resolved.set(RESULT_LOCATOR, {
        encoding: "canonical-json",
        value: candidate as unknown as Record<string, unknown>,
      });
      const candidateRecord = await withRecord(f.record, {
        dealSpecific: [candidateRef],
        generatedAt: Math.max(NOW, candidate.verifiedAt),
      });
      await expect(
        verifyCompositeVerificationRecord(
          candidateRecord,
          {
            ...f.expected,
            dealSpecific: [{ ...f.expectedResult, ref: candidateRef }],
          },
          f.deps,
        ),
      ).resolves.toMatchObject({ status: "invalid", code: "verify-result-time" });
    }

    const f = await fixture();
    const futureRecord = await withRecord(f.record, { generatedAt: NOW + 1 });
    await expect(
      verifyCompositeVerificationRecord(futureRecord, f.expected, f.deps),
    ).resolves.toMatchObject({ status: "invalid", code: "record-time" });
  });

  test("accepts persistent Demos GCR inclusion time without accepting a future query", async () => {
    const f = await fixture();
    const gcrRecipe = await signComponentArtifact(
      {
        ...(stripSignature(
          f.recipe as unknown as Record<string, unknown>,
        ) as Record<string, unknown>),
        defaultMethod: { kind: "demos-gcr-domain" },
      },
      "dacs-recipe:v1:",
      {
        algorithm: "ed25519",
        signer: VERIFIER,
        sign: (bytes) =>
          ed25519Sign(bytes, privateKeyFromSeed(VERIFIER_SEED)),
      },
    );
    const historical = await withResult(f.result, {
      method: "demos-gcr-domain",
      verifiedAt: NOW - 10_000,
      fetchedAt: NOW - 5,
    });
    const historicalRef: VerifyResultRef = {
      ...f.ref,
      contentHash: contentHash(
        historical as unknown as Record<string, unknown>,
      ),
    };
    f.resolved.set(RESULT_LOCATOR, {
      encoding: "canonical-json",
      value: historical as unknown as Record<string, unknown>,
    });
    const record = await withRecord(f.record, {
      dealSpecific: [historicalRef],
      generatedAt: NOW,
    });
    const expected = {
      ...f.expected,
      dealSpecific: [
        {
          ...f.expectedResult,
          ref: historicalRef,
          method: "demos-gcr-domain" as const,
        },
      ],
    };
    const deps = {
      ...f.deps,
      resolveRecipe: async () => gcrRecipe as never,
    };
    await expect(
      verifyCompositeVerificationRecord(record, expected, deps),
    ).resolves.toMatchObject({
      status: "valid",
      dealSpecificRecipes: [{ availability: "live" }],
    });

    const overlong = await withResult(historical, {
      validUntil: historical.verifiedAt + 3_600_001,
    });
    const overlongRef: VerifyResultRef = {
      ...historicalRef,
      contentHash: contentHash(overlong as unknown as Record<string, unknown>),
    };
    f.resolved.set(RESULT_LOCATOR, {
      encoding: "canonical-json",
      value: overlong as unknown as Record<string, unknown>,
    });
    const overlongRecord = await withRecord(record, {
      dealSpecific: [overlongRef],
    });
    await expect(
      verifyCompositeVerificationRecord(
        overlongRecord,
        {
          ...expected,
          dealSpecific: [{ ...expected.dealSpecific[0]!, ref: overlongRef }],
        },
        deps,
      ),
    ).resolves.toMatchObject({
      status: "invalid",
      code: "verify-result-time",
    });

    f.resolved.set(RESULT_LOCATOR, {
      encoding: "canonical-json",
      value: historical as unknown as Record<string, unknown>,
    });
    const preQueryRecord = await withRecord(record, {
      generatedAt: historical.fetchedAt - 1,
    });
    await expect(
      verifyCompositeVerificationRecord(
        preQueryRecord,
        expected,
        deps,
      ),
    ).resolves.toMatchObject({ status: "invalid", code: "record-time" });

    const futureQuery = await withResult(historical, {
      fetchedAt: NOW + 1,
    });
    const futureRef: VerifyResultRef = {
      ...historicalRef,
      contentHash: contentHash(
        futureQuery as unknown as Record<string, unknown>,
      ),
    };
    f.resolved.set(RESULT_LOCATOR, {
      encoding: "canonical-json",
      value: futureQuery as unknown as Record<string, unknown>,
    });
    const futureRecord = await withRecord(record, {
      dealSpecific: [futureRef],
    });
    await expect(
      verifyCompositeVerificationRecord(
        futureRecord,
        {
          ...expected,
          dealSpecific: [{ ...expected.dealSpecific[0]!, ref: futureRef }],
        },
        deps,
      ),
    ).resolves.toMatchObject({
      status: "invalid",
      code: "verify-result-time",
    });
  });

  test("rejects method substitution during recipe-family preflight", async () => {
    const f = await fixture();
    await expect(
      verifyCompositeVerificationRecord(
        f.record,
        {
          ...f.expected,
          dealSpecific: [
            { ...f.expectedResult, method: "domain-tls-control" },
          ],
        },
        f.deps,
      ),
    ).resolves.toMatchObject({ status: "invalid", code: "verify-result-recipe" });
  });

  test("authenticates the exact recipe and applies RAV-3 availability", async () => {
    const f = await fixture();
    await expect(
      verifyCompositeVerificationRecord(f.record, f.expected, {
        ...f.deps,
        resolveRecipe: async () => ({
          ...f.recipe,
          defaultMaxAgeSec: 1,
        }),
      }),
    ).resolves.toMatchObject({ status: "invalid", code: "recipe-signature" });

    const mocked = await signComponentArtifact(
      {
        ...(stripSignature(
          f.recipe as unknown as Record<string, unknown>,
        ) as Record<string, unknown>),
        availability: "mocked",
      },
      "dacs-recipe:v1:",
      {
        algorithm: "ed25519",
        signer: VERIFIER,
        sign: (bytes) =>
          ed25519Sign(bytes, privateKeyFromSeed(VERIFIER_SEED)),
      },
    );
    await expect(
      verifyCompositeVerificationRecord(f.record, f.expected, {
        ...f.deps,
        resolveRecipe: async () => mocked as never,
      }),
    ).resolves.toMatchObject({
      status: "invalid",
      code: "aggregation-mismatch",
    });

    const effectiveErrorRecord = await withRecord(f.record, {
      overallDecision: "error",
    });
    const effectiveError = await verifyCompositeVerificationRecord(
      effectiveErrorRecord,
      f.expected,
      {
        ...f.deps,
        resolveRecipe: async () => mocked as never,
      },
    );
    expect(effectiveError).toMatchObject({
      status: "valid",
      record: { overallDecision: "error" },
      dealSpecific: [{ decision: "pass" }],
      dealSpecificRecipes: [{ availability: "mocked" }],
    });

    await expect(
      verifyCompositeVerificationRecord(f.record, f.expected, {
        ...f.deps,
        isRecipeSignerAuthorized: () => "steward" as never,
      }),
    ).resolves.toMatchObject({ status: "invalid", code: "recipe-signature" });
  });

  test("authenticates one result once and evaluates each same-scheme predicate", async () => {
    const f = await fixture();
    const first = {
      ...requirement.required[0]!,
      parameters: { jurisdiction: "GB" },
    };
    const second = {
      ...requirement.required[0]!,
      parameters: { jurisdiction: "US" },
    };
    const dualRequirement: CompositeBundleRequirement = {
      requirementVersion: "1",
      required: [first, second],
    };
    const record = await withRecord(f.record, {
      requirementHash: sha256Hex(canonicalize(dualRequirement)),
    });
    let resultResolutions = 0;
    const verified = await verifyCompositeVerificationRecord(
        record,
        {
          ...f.expected,
          requirement: dualRequirement,
          dealSpecific: [
            { ...f.expectedResult, requirement: first },
          ],
        },
        {
          ...f.deps,
          resolve: async (ref) => {
            if (ref.anchor.locator === RESULT_LOCATOR) resultResolutions += 1;
            return f.deps.resolve(ref);
          },
          verifyRequirementParameters: () => true,
        },
      );
    expect(verified).toMatchObject({
      status: "valid",
      record: { overallDecision: "pass" },
    });
    expect(resultResolutions).toBe(1);

    const failedRecord = await withRecord(record, { overallDecision: "fail" });
    await expect(
      verifyCompositeVerificationRecord(
        failedRecord,
        {
          ...f.expected,
          requirement: dualRequirement,
          dealSpecific: [
            { ...f.expectedResult, requirement: first },
          ],
        },
        {
          ...f.deps,
          verifyRequirementParameters: ({ expected }) =>
            expected.requirement.parameters?.jurisdiction === "GB",
        },
      ),
    ).resolves.toMatchObject({
      status: "valid",
      record: { overallDecision: "fail" },
    });
  });

  test("does not project across independently bound claim identities", async () => {
    const f = await fixture();
    const aliceRequirement = {
      ...requirement.required[0]!,
      parameters: { jurisdiction: "GB" },
    };
    const bobRequirement = {
      ...requirement.required[0]!,
      parameters: { status: "active" },
    };
    const dualRequirement: CompositeBundleRequirement = {
      requirementVersion: "1",
      required: [aliceRequirement, bobRequirement],
    };
    const bobResult = await withResult(f.result, {
      identifier: "bob.example",
      decision: "fail",
      reason: "authority rejected claim",
      data: { active: false },
    });
    const bobRef: VerifyResultRef = {
      anchor: {
        kind: "storage-program",
        locator: "stor:verify-result-2",
      },
      contentHash: contentHash(
        bobResult as unknown as Record<string, unknown>,
      ),
      recipeVersion: 1,
    };
    f.resolved.set(bobRef.anchor.locator, {
      encoding: "canonical-json",
      value: bobResult as unknown as Record<string, unknown>,
    });
    const passRecord = await withRecord(f.record, {
      requirementHash: sha256Hex(canonicalize(dualRequirement)),
      dealSpecific: [f.ref, bobRef],
      overallDecision: "pass",
    });
    const expected: CompositeVerificationExpectations = {
      ...f.expected,
      requirement: dualRequirement,
      dealSpecific: [
        { ...f.expectedResult, requirement: aliceRequirement },
        {
          ...f.expectedResult,
          ref: bobRef,
          identifier: "bob.example",
          requirement: bobRequirement,
        },
      ],
    };
    const deps = {
      ...f.deps,
      verifyRequirementParameters: ({ expected: member }: {
        expected: Readonly<ExpectedVerifyResult>;
      }) => member.identifier === "alice.example",
    };

    await expect(
      verifyCompositeVerificationRecord(passRecord, expected, deps),
    ).resolves.toMatchObject({
      status: "invalid",
      code: "aggregation-mismatch",
    });

    const failRecord = await withRecord(passRecord, {
      overallDecision: "fail",
    });
    await expect(
      verifyCompositeVerificationRecord(failRecord, expected, deps),
    ).resolves.toMatchObject({
      status: "valid",
      record: { overallDecision: "fail" },
    });

    const crossClassificationPass = await withRecord(passRecord, {
      freshness: [f.ref],
      dealSpecific: [bobRef],
      overallDecision: "pass",
    });
    await expect(
      verifyCompositeVerificationRecord(
        crossClassificationPass,
        {
          ...expected,
          freshness: [expected.dealSpecific[0]!],
          dealSpecific: [expected.dealSpecific[1]!],
        },
        deps,
      ),
    ).resolves.toMatchObject({
      status: "invalid",
      code: "aggregation-mismatch",
    });
  });

  test("rejects ambiguous duplicate requirement expectation owners", async () => {
    const f = await fixture();
    const duplicateRequirement: CompositeBundleRequirement = {
      requirementVersion: "1",
      required: [
        requirement.required[0]!,
        structuredClone(requirement.required[0]!),
      ],
    };
    const bobResult = await withResult(f.result, {
      identifier: "bob.example",
      decision: "fail",
    });
    const bobRef: VerifyResultRef = {
      anchor: {
        kind: "storage-program",
        locator: "stor:verify-result-duplicate-owner",
      },
      contentHash: contentHash(
        bobResult as unknown as Record<string, unknown>,
      ),
      recipeVersion: 1,
    };
    const record = await withRecord(f.record, {
      requirementHash: sha256Hex(canonicalize(duplicateRequirement)),
      dealSpecific: [f.ref, bobRef],
    });

    await expect(
      verifyCompositeVerificationRecord(
        record,
        {
          ...f.expected,
          requirement: duplicateRequirement,
          dealSpecific: [
            {
              ...f.expectedResult,
              requirement: duplicateRequirement.required[0]!,
            },
            {
              ...f.expectedResult,
              ref: bobRef,
              identifier: "bob.example",
              requirement: duplicateRequirement.required[1]!,
            },
          ],
        },
        f.deps,
      ),
    ).resolves.toMatchObject({
      status: "invalid",
      code: "expectation-shape",
    });
  });

  test("does not project one result across different authority URL inputs", async () => {
    const f = await fixture();
    const first = {
      ...requirement.required[0]!,
      parameters: { region: "GB", jurisdiction: "GB" },
    };
    const second = {
      ...requirement.required[0]!,
      parameters: { region: "US", jurisdiction: "GB" },
    };
    const splitAuthorityRequirement: CompositeBundleRequirement = {
      requirementVersion: "1",
      required: [first, second],
    };
    const splitAuthorityRecipe = await signComponentArtifact(
      {
        ...(stripSignature(
          f.recipe as unknown as Record<string, unknown>,
        ) as Omit<RecipeDescriptor, "signature">),
        defaultMethod: {
          kind: "consensus-backed-proxy" as const,
          endpoint: {
            method: "GET" as const,
            urlTemplate: "https://authority.example/{region}/{identifier}",
          },
        },
      },
      "dacs-recipe:v1:",
      {
        algorithm: "ed25519",
        signer: VERIFIER,
        sign: (bytes) => ed25519Sign(
          bytes,
          privateKeyFromSeed(VERIFIER_SEED),
        ),
      },
    );
    const record = await withRecord(f.record, {
      requirementHash: sha256Hex(canonicalize(splitAuthorityRequirement)),
    });

    await expect(
      verifyCompositeVerificationRecord(
        record,
        {
          ...f.expected,
          requirement: splitAuthorityRequirement,
          dealSpecific: [{ ...f.expectedResult, requirement: first }],
        },
        {
          ...f.deps,
          resolveRecipe: async () => splitAuthorityRecipe as never,
          verifyRequirementParameters: () => true,
        },
      ),
    ).resolves.toMatchObject({
      status: "invalid",
      code: "aggregation-mismatch",
    });
  });

  test("does not project when distinct method-input hashes are absent from the wire", async () => {
    const f = await fixture();
    const first = {
      ...requirement.required[0]!,
      parameters: { assertionPolicy: "first" },
    };
    const second = {
      ...requirement.required[0]!,
      parameters: { assertionPolicy: "second" },
    };
    const selfSignedRequirement: CompositeBundleRequirement = {
      requirementVersion: "1",
      required: [first, second],
    };
    const selfSignedRecipe = await signComponentArtifact(
      {
        ...(stripSignature(
          f.recipe as unknown as Record<string, unknown>,
        ) as Omit<RecipeDescriptor, "signature">),
        defaultMethod: { kind: "self-signed" as const },
      },
      "dacs-recipe:v1:",
      {
        algorithm: "ed25519",
        signer: VERIFIER,
        sign: (bytes) => ed25519Sign(
          bytes,
          privateKeyFromSeed(VERIFIER_SEED),
        ),
      },
    );
    const selfSignedResult = await withResult(f.result, {
      method: "self-signed",
    });
    const selfSignedRef: VerifyResultRef = {
      ...f.ref,
      contentHash: contentHash(
        selfSignedResult as unknown as Record<string, unknown>,
      ),
    };
    const record = await withRecord(f.record, {
      requirementHash: sha256Hex(canonicalize(selfSignedRequirement)),
      dealSpecific: [selfSignedRef],
    });
    const resolved = new Map(f.resolved);
    resolved.set(RESULT_LOCATOR, {
      encoding: "canonical-json",
      value: selfSignedResult as unknown as Record<string, unknown>,
    });

    await expect(
      verifyCompositeVerificationRecord(
        record,
        {
          ...f.expected,
          requirement: selfSignedRequirement,
          dealSpecific: [{
            ...f.expectedResult,
            ref: selfSignedRef,
            method: "self-signed",
            requirement: first,
          }],
        },
        {
          ...f.deps,
          resolve: async (ref) => resolved.get(ref.anchor.locator) ?? null,
          resolveRecipe: async () => selfSignedRecipe as never,
          verifyRequirementParameters: () => true,
        },
      ),
    ).resolves.toMatchObject({
      status: "invalid",
      code: "aggregation-mismatch",
    });
  });

  test("applies shared-result maxAge per member and samples time after callbacks", async () => {
    const f = await fixture();
    const wide = { ...requirement.required[0]!, maxAge: 3_600 };
    const expired = { ...requirement.required[0]!, maxAge: 0 };
    const dualRequirement: CompositeBundleRequirement = { requirementVersion: "1", required: [wide, expired] };
    const record = await withRecord(f.record, {
      requirementHash: sha256Hex(canonicalize(dualRequirement)),
      overallDecision: "fail",
    });
    const expected = {
      ...f.expected, requirement: dualRequirement, dealSpecific: [{ ...f.expectedResult, requirement: wide }],
    };
    expect(await verifyCompositeVerificationRecord(record, expected, f.deps))
      .toMatchObject({ status: "valid", record: { overallDecision: "fail" } });

    let acceptanceNow = NOW;
    await expect(
      verifyCompositeVerificationRecord(
        f.record,
        f.expected,
        {
          ...f.deps,
          nowMs: () => acceptanceNow,
          resolve: async (ref) => {
            const resolved = await f.deps.resolve(ref);
            if (ref.anchor.locator === AUTHORITY_LOCATOR) {
              acceptanceNow = NOW + 3_600_001;
            }
            return resolved;
          },
        },
      ),
    ).resolves.toMatchObject({
      status: "invalid",
      code: "verify-result-stale",
    });

    const delayedFirst = {
      ...requirement.required[0]!,
      maxAge: 1,
      parameters: { jurisdiction: "GB" },
    };
    const delayedSecond = {
      ...requirement.required[0]!,
      maxAge: 1,
      parameters: { status: "active" },
    };
    const delayedRequirement: CompositeBundleRequirement = {
      requirementVersion: "1",
      required: [delayedFirst, delayedSecond],
    };
    const delayedRecord = await withRecord(f.record, {
      requirementHash: sha256Hex(canonicalize(delayedRequirement)),
    });
    acceptanceNow = NOW;
    await expect(
      verifyCompositeVerificationRecord(
        delayedRecord,
        {
          ...f.expected,
          requirement: delayedRequirement,
          dealSpecific: [{ ...f.expectedResult, requirement: delayedFirst }],
        },
        {
          ...f.deps,
          nowMs: () => acceptanceNow,
          verifyRequirementParameters: async () => {
            await Promise.resolve();
            acceptanceNow = NOW + 1_000;
            return true;
          },
        },
      ),
    ).resolves.toMatchObject({
      status: "invalid",
      code: "aggregation-mismatch",
    });
  });

  test.each([
    { check: "absent", matches: undefined },
    { check: "refusing", matches: false },
    { check: "permissive", matches: true },
  ])("checks signed records at and beyond maxAge with the parameter check $check", async ({ matches }) => {
    const f = await fixture();
    const member = { ...requirement.required[0]!, maxAge: 1, parameters: { active: true } };
    const timed = { ...requirement, required: [member] };
    const expected = {
      ...f.expected, acceptedAnchoring: "in-code" as const, requirement: timed,
      dealSpecific: [{ ...f.expectedResult, requirement: member }],
    };
    const parameterError = matches === true ? null : {
      status: matches === undefined ? "unresolved" : "invalid", code: "requirement-parameters",
    };
    for (const [overallDecision, age, answer] of [
      ["pass", 1_000, parameterError ?? { status: "valid", record: { overallDecision: "pass" } }],
      ["pass", 2_000, parameterError ?? { status: "invalid", code: "verify-result-stale" }],
      ["fail", 1_000, parameterError ?? { status: "invalid", code: "aggregation-mismatch" }],
      ["fail", 2_000, { status: "valid", record: { overallDecision: "fail" }, dealSpecific: [f.result] }],
    ] as const) {
      const generatedAt = f.result.verifiedAt + age;
      const record = await withRecord(f.record, {
        requirementHash: sha256Hex(canonicalize(timed)), overallDecision, generatedAt,
      });
      let calls = 0;
      const actual = await verifyCompositeVerificationRecord(record, expected, {
        ...f.deps,
        nowMs: () => generatedAt + (overallDecision === "fail" ? 1_000 : 0),
        ...(matches === undefined ? {} : {
          verifyRequirementParameters: () => { calls += 1; return matches; },
        }),
      });
      expect(actual).toMatchObject(answer);
      const excluded = overallDecision === "fail" && age === 2_000;
      expect(calls).toBe(matches === undefined || excluded ? 0 : 1);
    }
  });

  test("checks parameters only for current members of a shared result in a failed record", async () => {
    const f = await fixture();
    const short = { ...requirement.required[0]!, maxAge: 1, parameters: { active: true } };
    const long = { ...short, maxAge: 7_200 };
    const timed = { ...requirement, required: [short, long] };
    for (const [age, checked] of [[2_000, [long.maxAge]], [3_600_001, []]] as const) {
      const generatedAt = f.result.verifiedAt + age;
      const record = await withRecord(f.record, {
        requirementHash: sha256Hex(canonicalize(timed)), overallDecision: "fail", generatedAt,
      });
      const calls: number[] = [];
      const actual = await verifyCompositeVerificationRecord(record, {
        ...f.expected, acceptedAnchoring: "in-code", requirement: timed,
        dealSpecific: [{ ...f.expectedResult, requirement: short }],
      }, {
        ...f.deps,
        nowMs: () => generatedAt,
        verifyRequirementParameters: ({ expected }) => {
          calls.push(expected.requirement.maxAge!);
          return true;
        },
      });
      expect(calls).toEqual(checked);
      expect(actual).toMatchObject({ status: "valid", record: { overallDecision: "fail" } });
    }
  });

  test("requires exact re-verification of ClaimRequirement parameters", async () => {
    const f = await fixture();
    const parameterized: CompositeBundleRequirement = {
      requirementVersion: "1",
      required: [
        { ...requirement.required[0]!, parameters: { jurisdiction: "GB" } },
      ],
    };
    const record = await withRecord(f.record, {
      requirementHash: sha256Hex(canonicalize(parameterized)),
    });
    const expected = {
      ...f.expected,
      requirement: parameterized,
      dealSpecific: [
        {
          ...f.expectedResult,
          requirement: parameterized.required[0]!,
        },
      ],
    };
    await expect(
      verifyCompositeVerificationRecord(record, expected, f.deps),
    ).resolves.toMatchObject({
      status: "unresolved",
      code: "requirement-parameters",
    });
    await expect(
      verifyCompositeVerificationRecord(record, expected, {
        ...f.deps,
        verifyRequirementParameters: () => false,
      }),
    ).resolves.toMatchObject({
      status: "invalid",
      code: "requirement-parameters",
    });

    const failedResult = await withResult(f.result, {
      decision: "fail",
      reason: "authenticated requirement parameters did not match",
    });
    const failedRef: VerifyResultRef = {
      ...f.ref,
      contentHash: contentHash(
        failedResult as unknown as Record<string, unknown>,
      ),
    };
    f.resolved.set(RESULT_LOCATOR, {
      encoding: "canonical-json",
      value: failedResult as unknown as Record<string, unknown>,
    });
    const failedRecord = await withRecord(record, {
      dealSpecific: [failedRef],
      overallDecision: "fail",
    });
    await expect(
      verifyCompositeVerificationRecord(
        failedRecord,
        {
          ...expected,
          dealSpecific: [{ ...expected.dealSpecific[0]!, ref: failedRef }],
        },
        {
          ...f.deps,
          verifyRequirementParameters: () => false,
        },
      ),
    ).resolves.toMatchObject({
      status: "valid",
      record: { overallDecision: "fail" },
    });
  });

  test("rejects a valid result replayed for another identifier", async () => {
    const f = await fixture();
    const replay = await withResult(f.result, { identifier: "mallory.example" });
    const replayRef = {
      ...f.ref,
      contentHash: contentHash(replay as unknown as Record<string, unknown>),
    };
    f.resolved.set(RESULT_LOCATOR, {
      encoding: "canonical-json",
      value: replay as unknown as Record<string, unknown>,
    });
    const record = await withRecord(f.record, { dealSpecific: [replayRef] });
    await expect(
      verifyCompositeVerificationRecord(
        record,
        {
          ...f.expected,
          dealSpecific: [{ ...f.expectedResult, ref: replayRef }],
        },
        f.deps,
      ),
    ).resolves.toMatchObject({ status: "invalid", code: "verify-result-claim" });
  });

  test("rejects unresolved or invalid VerifyResult and authority signatures", async () => {
    const f = await fixture();
    await expect(
      verifyCompositeVerificationRecord(f.record, f.expected, {
        ...f.deps,
        isVerifyResultSignerAuthorized: () => false,
      }),
    ).resolves.toMatchObject({ status: "invalid", code: "verify-result-signature" });

    await expect(
      verifyCompositeVerificationRecord(f.record, f.expected, {
        ...f.deps,
        verifyAuthorityAttestation: () => "invalid" as AuthorityVerification,
      }),
    ).resolves.toMatchObject({ status: "invalid", code: "authority-signature" });
    await expect(
      verifyCompositeVerificationRecord(f.record, f.expected, {
        ...f.deps,
        verifyAuthorityAttestation: () => "unresolved" as AuthorityVerification,
      }),
    ).resolves.toMatchObject({ status: "unresolved", code: "authority-signature" });
  });

  test("does not accept truthy non-boolean authorization or crypto verdicts", async () => {
    const f = await fixture();
    await expect(
      verifyCompositeVerificationRecord(f.record, f.expected, {
        ...f.deps,
        isVerifyResultSignerAuthorized: () => "authorized" as never,
      }),
    ).resolves.toMatchObject({
      status: "invalid",
      code: "verify-result-signature",
    });
    await expect(
      verifyCompositeVerificationRecord(f.record, f.expected, {
        ...f.deps,
        verify: () => "valid" as never,
      }),
    ).resolves.toMatchObject({ status: "invalid", code: "record-signature" });
  });

  test("rejects authority content substitution before trusting its signature", async () => {
    const f = await fixture();
    f.resolved.set(AUTHORITY_LOCATOR, {
      encoding: "bytes",
      value: Uint8Array.from(Buffer.from('{"active":false}', "utf8")),
    });
    await expect(
      verifyCompositeVerificationRecord(f.record, f.expected, f.deps),
    ).resolves.toMatchObject({ status: "invalid", code: "authority-hash" });
  });

  test("rejects freshness/deal-specific substitution even when the ref is valid", async () => {
    const f = await fixture();
    const swapped = await withRecord(f.record, {
      freshness: [f.ref],
      dealSpecific: [],
    });
    await expect(
      verifyCompositeVerificationRecord(swapped, f.expected, f.deps),
    ).resolves.toMatchObject({ status: "invalid", code: "freshness-substitution" });
  });

  test("supplementary signals and warnings are preserved but cannot elevate", async () => {
    const f = await fixture();
    const advisory = await withRecord(f.record, {
      supplementary: [{ source: "dacs-5", signalType: "completion-rate", value: 0, observedAt: NOW }],
      warnings: [
        {
          claimRef: PARTY,
          code: "AUTHORITY_RATE_LIMITED",
          retryable: true,
        },
      ],
    });
    expect(await verifyCompositeVerificationRecord(advisory, f.expected, f.deps)).toMatchObject({ status: "valid" });
    const large = await withRecord(advisory, {
      supplementary: [{ ...advisory.supplementary[0]!, value: "x".repeat(1_048_576) }],
    });
    expect(await verifyCompositeVerificationRecord(large, f.expected, f.deps)).toMatchObject({ status: "valid" });
    expect(await verifyCompositeVerificationRecord(large, { ...f.expected, acceptedAnchoring: "in-code" }, f.deps))
      .toMatchObject({ status: "invalid", code: "record-shape" });

    const failed = await withResult(f.result, { decision: "fail" });
    const failedRef = {
      ...f.ref,
      contentHash: contentHash(failed as unknown as Record<string, unknown>),
    };
    f.resolved.set(RESULT_LOCATOR, {
      encoding: "canonical-json",
      value: failed as unknown as Record<string, unknown>,
    });
    const elevated = await withRecord(advisory, {
      dealSpecific: [failedRef],
      overallDecision: "pass",
    });
    await expect(
      verifyCompositeVerificationRecord(
        elevated,
        {
          ...f.expected,
          dealSpecific: [{ ...f.expectedResult, ref: failedRef }],
        },
        f.deps,
      ),
    ).resolves.toMatchObject({ status: "invalid", code: "aggregation-mismatch" });
  });

  test("rejects non-wire objects before snapshots can normalise them", async () => {
    const f = await fixture();

    const inheritedRecord = Object.assign(
      Object.create({ inherited: true }) as Record<string, unknown>,
      f.record,
    );
    expect(isCompositeVerificationRecord(inheritedRecord)).toBe(false);
    await expect(
      verifyCompositeVerificationRecord(inheritedRecord, f.expected, f.deps),
    ).resolves.toMatchObject({ status: "invalid", code: "record-shape" });

    const accessorRecord = { ...f.record } as Record<string, unknown>;
    Object.defineProperty(accessorRecord, "jobId", {
      enumerable: true,
      get: () => f.record.jobId,
    });
    await expect(
      verifyCompositeVerificationRecord(accessorRecord, f.expected, f.deps),
    ).resolves.toMatchObject({ status: "invalid", code: "record-shape" });

    class RefArray extends Array<VerifyResultRef> {}
    const inheritedArrayRecord = {
      ...f.record,
      dealSpecific: new RefArray(f.ref),
    };
    expect(isCompositeVerificationRecord(inheritedArrayRecord)).toBe(false);

    const inheritedExpectations = Object.assign(
      Object.create({ inherited: true }) as Record<string, unknown>,
      f.expected,
    );
    await expect(
      verifyCompositeVerificationRecord(
        f.record,
        inheritedExpectations as unknown as CompositeVerificationExpectations,
        f.deps,
      ),
    ).resolves.toMatchObject({ status: "invalid", code: "expectation-shape" });

    const inheritedRecipe = Object.assign(
      Object.create({ inherited: true }) as Record<string, unknown>,
      f.recipe,
    );
    await expect(
      verifyCompositeVerificationRecord(f.record, f.expected, {
        ...f.deps,
        resolveRecipe: async () => inheritedRecipe as never,
      }),
    ).resolves.toMatchObject({ status: "invalid", code: "recipe-shape" });

    const inheritedResolution = Object.assign(
      Object.create({ inherited: true }) as Record<string, unknown>,
      {
        encoding: "canonical-json",
        value: f.result as unknown as Record<string, unknown>,
      },
    );
    await expect(
      verifyCompositeVerificationRecord(f.record, f.expected, {
        ...f.deps,
        resolve: async (candidate) =>
          candidate.anchor.locator === RESULT_LOCATOR
            ? (inheritedResolution as never)
            : f.resolved.get(candidate.anchor.locator) ?? null,
      }),
    ).resolves.toMatchObject({ status: "invalid", code: "verify-result-shape" });
  });

  test("an earlier-shape record is unreadable and refused as record-shape", async () => {
    const f = await fixture();
    const earlier = {
      subject: PARTY,
      recipeId: "legacy-domain",
      recipeVersion: "0.1",
      results: [
        {
          claimRef: PARTY,
          method: "consensus-backed-proxy",
          status: "pass",
        },
      ],
      decision: "pass",
      verifiedAt: "2026-01-01T00:00:00Z",
    };
    expect(isCompositeVerificationRecord(earlier)).toBe(false);
    expect(readCompositeVerificationRecord(earlier)).toBeNull();
    await expect(
      verifyCompositeVerificationRecord(earlier, f.expected, f.deps),
    ).resolves.toMatchObject({ status: "invalid", code: "record-shape" });
  });
});


describe("implicit recipe selection policy", () => {
  async function implicitFixture(shared: boolean, required = false) {
    const f = await fixture();
    const pinned = f.expectedResult.requirement;
    const implicit = { scheme: "domain", verificationRequired: true };
    const requirement: CompositeBundleRequirement = shared
      ? required ? { requirementVersion: "1", required: [pinned, implicit] }
        : { requirementVersion: "1", required: [], oneOf: [[pinned, implicit]] }
      : { requirementVersion: "1", required: [implicit] };
    const record = await withRecord(f.record, { requirementHash: sha256Hex(canonicalize(requirement)) });
    const expected = { ...f.expected, requirement, dealSpecific: [{ ...f.expectedResult, requirement: shared ? pinned : implicit }] };
    return { ...f, record, expected };
  }
  test("qualifies only actual implicit projections with immutable authenticated inputs", async () => {
    const f = await implicitFixture(true); let calls = 0;
    const deps = { ...f.deps, isImplicitRecipeVersionSelected(input: Parameters<typeof f.deps.verifyAuthorityAttestation>[0]) {
      calls++; expect(Object.isFrozen(input)).toBe(true);expect(input.expected.requirement.recipeVersion).toBeUndefined();
      expect(Object.isFrozen(input.expected)).toBe(true); expect(Object.isFrozen(input.recipe)).toBe(true);expect(Object.isFrozen(input.result)).toBe(true);
      if(input.content.encoding === "bytes")input.content.value.fill(0);
      return true;
    } };
    expect((await verifyCompositeVerificationRecord(f.record, f.expected, deps)).status).toBe("valid");expect(calls).toBe(1);
    expect(f.authorityBytes[0]).not.toBe(0);
    const pinned = await fixture();expect((await verifyCompositeVerificationRecord(pinned.record,pinned.expected,deps)).status).toBe("valid");expect(calls).toBe(1);
  });
  test("false fails an implicit shared member while a pinned alternative still passes", async () => {
    const f = await implicitFixture(true);
    expect((await verifyCompositeVerificationRecord(f.record,f.expected,{...f.deps,isImplicitRecipeVersionSelected:()=>false})).status).toBe("valid");
    const required = await implicitFixture(true,true);
    expect((await verifyCompositeVerificationRecord(required.record,required.expected,{...required.deps,isImplicitRecipeVersionSelected:()=>false})).status).toBe("invalid");
  });
  test("false fails a required bound implicit member before the no-parameters early return", async () => {
    const f = await implicitFixture(false);
    expect(await verifyCompositeVerificationRecord(f.record,f.expected,{...f.deps,isImplicitRecipeVersionSelected:()=>false})).toMatchObject({status:"invalid",code:"aggregation-mismatch"});
  });
  test("false leaves a bound implicit alternative unsatisfied while a pinned member passes", async () => {
    const f = await fixture();
    const implicit = { scheme: "email", verificationRequired: true };
    const requirement: CompositeBundleRequirement = { requirementVersion: "1", required: [], oneOf: [[f.expectedResult.requirement, implicit]] };
    const result = { ...await withResult(f.result, { scheme: "email", identifier: "alice@example.test" }) };
    const ref: VerifyResultRef = { ...f.ref, anchor: { kind: "storage-program", locator: "stor:implicit-result" }, contentHash: contentHash(result) };
    f.resolved.set(ref.anchor.locator, { encoding: "canonical-json", value: result });
    const { signature, ...unsignedRecipe } = f.recipe;
    const recipe = await signComponentArtifact({ ...unsignedRecipe, scheme: "email" }, "dacs-recipe:v1:", {
      algorithm: signature.algorithm, signer: signature.signer, sign: (bytes) => ed25519Sign(bytes, privateKeyFromSeed(VERIFIER_SEED)),
    });
    const record = await withRecord(f.record, { requirementHash: sha256Hex(canonicalize(requirement)), dealSpecific: [f.ref, ref] });
    const expected = { ...f.expected, requirement, dealSpecific: [f.expectedResult, { ...f.expectedResult, ref, scheme: "email", identifier: "alice@example.test", requirement: implicit }] };
    expect((await verifyCompositeVerificationRecord(record,expected,{
      ...f.deps, resolveRecipe: async ({ scheme }) => scheme === "email" ? recipe : f.recipe, isImplicitRecipeVersionSelected:()=>false,
    })).status).toBe("valid");
  });
  test("a signed fail record agrees with a stale bound implicit pass result", async () => {
    const f = await implicitFixture(false);
    const record = await withRecord(f.record, { overallDecision: "fail" });
    expect((await verifyCompositeVerificationRecord(record,f.expected,{...f.deps,isImplicitRecipeVersionSelected:()=>false})).status).toBe("valid");
  });
  test("a thrown selection policy is unresolved and omission retains compatibility", async () => {
    const f = await implicitFixture(false);
    expect(await verifyCompositeVerificationRecord(f.record,f.expected,{...f.deps,isImplicitRecipeVersionSelected:()=>{throw Error("TEST registry unavailable");}})).toMatchObject({status:"unresolved",code:"recipe-resolution"});
    expect((await verifyCompositeVerificationRecord(f.record,f.expected,f.deps)).status).toBe("valid");
  });
  test("selected error excludes a stale pass projection before aggregation", async () => {
    const f = await fixture();
    const pin1 = f.expectedResult.requirement, pin2 = { ...pin1, recipeVersion: 2 };
    const implicit = { scheme: "domain", verificationRequired: true };
    const requirement: CompositeBundleRequirement = { requirementVersion: "1", required: [implicit], oneOf: [[pin1, pin2]] };
    const result2 = await withResult(f.result, { recipeVersion: 2, decision: "error", verifiedAt: NOW });
    const ref2: VerifyResultRef = { anchor: { kind: "storage-program", locator: "stor:current-error" }, recipeVersion: 2, contentHash: contentHash({ ...result2 }) };
    f.resolved.set(ref2.anchor.locator, { encoding: "canonical-json", value: { ...result2 } });
    const { signature, ...unsignedRecipe } = f.recipe;
    const recipe2 = await signComponentArtifact({ ...unsignedRecipe, recipeVersion: 2 }, "dacs-recipe:v1:", {
      algorithm: signature.algorithm, signer: signature.signer, sign: bytes => ed25519Sign(bytes, privateKeyFromSeed(VERIFIER_SEED)),
    });
    const expected = { ...f.expected, requirement, dealSpecific: [f.expectedResult, { ...f.expectedResult, ref: ref2, requirement: pin2 }] };
    const deps = { ...f.deps, resolveRecipe: async ({ recipeVersion }: { recipeVersion: number }) => recipeVersion === 2 ? recipe2 : f.recipe,
      isImplicitRecipeVersionSelected: ({ result }: { result: VerifyResult }) => result.recipeVersion === 2 };
    const record = await withRecord(f.record, { requirementHash: sha256Hex(canonicalize(requirement)), dealSpecific: [f.ref, ref2], overallDecision: "error" });
    expect(await verifyCompositeVerificationRecord(record, expected, deps)).toMatchObject({ status: "valid" });
    expect(await verifyCompositeVerificationRecord(await withRecord(record, { overallDecision: "fail" }), expected, deps)).toMatchObject({ status: "invalid", code: "aggregation-mismatch" });

    // Both pins project onto the same member. Only the error is current.
    const timed = { ...requirement, required: [{ ...implicit, maxAge: 0 }] };
    const mixed = await withRecord(record, { requirementHash: sha256Hex(canonicalize(timed)) });
    const check = { ...expected, requirement: timed };
    const both = { ...deps, isImplicitRecipeVersionSelected: () => true };
    expect(await verifyCompositeVerificationRecord(mixed, check, both)).toMatchObject({
      status: "invalid", code: "aggregation-mismatch", detail: "record=error; recomputed=fail",
    });
    expect(await verifyCompositeVerificationRecord(mixed, { ...check, acceptedAnchoring: "in-code" }, both))
      .toMatchObject({ status: "valid" });
  });
  for (const decision of ["error", "indeterminate"] as const) {
    test(`stale ${decision} is excluded from a required implicit member`, async () => {
      const f = await implicitFixture(false);
      const result = await withResult(f.result, { decision });
      const ref = { ...f.ref, contentHash: contentHash({ ...result }) };
      f.resolved.set(ref.anchor.locator, { encoding: "canonical-json", value: { ...result } });
      const [bound] = f.expected.dealSpecific;
      if (!bound) throw Error("missing test result");
      const expected = { ...f.expected, dealSpecific: [{ ...bound, ref }] };
      const record = await withRecord(f.record, { dealSpecific: [ref], overallDecision: "fail" });
      const deps = { ...f.deps, isImplicitRecipeVersionSelected: () => false };
      expect(await verifyCompositeVerificationRecord(record, expected, deps)).toMatchObject({ status: "valid" });
      expect(await verifyCompositeVerificationRecord(await withRecord(record, { overallDecision: decision }), expected, deps)).toMatchObject({ status: "invalid", code: "aggregation-mismatch" });
      expect(await verifyCompositeVerificationRecord(await withRecord(record, { overallDecision: decision }), expected, f.deps)).toMatchObject({ status: "valid" });
      let calls = 0;
      expect(await verifyCompositeVerificationRecord(record, expected, { ...f.deps, isImplicitRecipeVersionSelected: () => { calls++; throw Error("TEST registry non-pass read"); } })).toMatchObject({ status: "unresolved", code: "recipe-resolution" });
      expect(calls).toBe(1);
    });
  }
  test("a stale mocked recipe is excluded before its downgraded error aggregates", async () => {
    const f = await implicitFixture(false);
    const { signature, ...unsignedRecipe } = f.recipe;
    const recipe = await signComponentArtifact({ ...unsignedRecipe, availability: "mocked" as const }, "dacs-recipe:v1:", {
      algorithm: signature.algorithm, signer: signature.signer, sign: bytes => ed25519Sign(bytes, privateKeyFromSeed(VERIFIER_SEED)),
    });
    const record = await withRecord(f.record, { overallDecision: "fail" });
    let calls = 0;
    expect(await verifyCompositeVerificationRecord(record, f.expected, { ...f.deps, resolveRecipe: async () => recipe,
      isImplicitRecipeVersionSelected: () => { calls++; return false; } })).toMatchObject({ status: "valid" });
    expect(calls).toBe(1);
  });

});
