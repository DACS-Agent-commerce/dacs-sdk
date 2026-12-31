import { randomBytes } from "node:crypto";
import { afterEach, expect, test, vi } from "vitest";
import {
  canonicalize,
  contentHash,
  ed25519Sign,
  ed25519Verify,
  privateKeyFromSeed,
  publicKeyFromRaw,
  publicKeyFromSeed,
  rawPublicKey,
  sha256Hex,
  signComponentArtifact,
  signedBytes,
  verifyCompositeVerificationRecord,
  type CompositeBundleRequirement,
  type IdentityBundle,
  type RecipeDescriptor,
  type VerifyCompositeVerificationDeps,
  type VerifyResult,
} from "../../src/index.js";
import {
  advancePartyVetPlan,
  createPartyVetPlan,
  partyVetPinScopeHash,
  type PartyVetAttemptInput,
} from "../../src/agent/partyVetPlan.js";
import {
  pinSessionRecipeRegistrySnapshot,
  pinSessionRecipeSelection,
} from "../../src/agent/durableRecipePin.js";
import { createInMemoryFencedSessionStore } from "../../src/agent/fencedSessionStore.js";
import { RECIPE_REGISTRY_INDEX_ADDRESS } from "../../src/registry/recipeSelection.js";
import { createPartyVetPinRegistryProvider } from "./partyVetPins.js";

const revision = vi.hoisted(() => ({ phaseOneWire: true }));
vi.mock("../../src/wire/revision.js", () => revision);
afterEach(() => { revision.phaseOneWire = true; });

const DAY = 86_400_000;
const LIMIT = 7_776_000;
const NOW = 1_786_400_000_000;
const DOMAIN = "demos-gcr-domain";
type Method = typeof DOMAIN | "self-signed";
type Decision = VerifyResult["decision"];
const seed = Uint8Array.from(randomBytes(32));
const publicKey = rawPublicKey(publicKeyFromSeed(seed));
const signer = "key:" + Buffer.from(publicKey).toString("hex");
const verifier = { algorithm: "ed25519" as const, signer };
const signing = {
  ...verifier,
  sign: (bytes: Uint8Array) => ed25519Sign(bytes, privateKeyFromSeed(seed)),
};
const evidence = new Uint8Array([1, 2, 3]);

async function fixture(method: Method, maxAge?: number, alternatives = false) {
  const jobId = "01J8ME0SXKQ4T9V2RC5HJ6WX7F";
  const evaluatedParty = "domain:alice.example";
  const schemes = alternatives ? ["domain", "other"] : ["domain"];
  const members = schemes.map((scheme) => ({
    scheme, verificationRequired: true, recipeVersion: 1,
    ...(maxAge === undefined ? {} : { maxAge }),
  }));
  const requirement: CompositeBundleRequirement = alternatives
    ? { requirementVersion: "1", required: [], oneOf: [members] }
    : { requirementVersion: "1", required: members };
  const identityBundle: IdentityBundle = {
    bundleVersion: "1",
    presentedBy: evaluatedParty,
    presentedAt: NOW - 1_000,
    claims: schemes.map((scheme) => ({ ref: scheme + ":alice.example" })),
    presentation: { kind: "siwd", address: evaluatedParty, message: "test", signature: "test" },
  };
  const recipes = await Promise.all(schemes.map((scheme) =>
    signComponentArtifact<RecipeDescriptor>({
      recipeVersion: 1,
      scheme,
      defaultMethod: { kind: method },
      defaultMaxAgeSec: 365 * 86_400,
      parserRules: { format: "json", successJsonPath: "$.active" },
      retryClass: "permanent",
      availability: "live",
      governance: { proposedBy: signer, acceptedAt: NOW - 400 * DAY, anchoring: "single-signer" },
    }, "dacs-recipe:v1:", signing),
  ));
  const provider = createPartyVetPinRegistryProvider({
    recipes, stewardSigner: signer, stewardPublicKey: publicKey, now: NOW,
    verify: (bytes, signature, key) => ed25519Verify(bytes, signature, publicKeyFromRaw(key)),
  });
  const current = await provider.resolveCurrentIndex(RECIPE_REGISTRY_INDEX_ADDRESS);
  if (!current) throw new Error("Missing test index");
  const indexBytes = (hash: string) => signedBytes("dacs-x-test-index:v1:", hash);
  const proof = signing.sign(indexBytes(current.indexRef.contentHash));
  provider.authenticateCurrentIndex = ({ index }) =>
    ed25519Verify(indexBytes(sha256Hex(canonicalize(index))), proof, publicKeyFromRaw(publicKey))
      ? "valid" : "invalid";

  const attempts = identityBundle.claims.map(({ ref }, index): Omit<PartyVetAttemptInput, "recipePin"> => ({
    requirementPath: alternatives
      ? { kind: "oneOf", groupIndex: 0, alternativeIndex: index }
      : { kind: "required", index },
    claimSubject: ref,
    classification: "dealSpecific",
    methodInput: method === DOMAIN
      ? { kind: method, input: {} }
      : { kind: method, assertion: ref, signature: "a".repeat(128) },
  }));
  const input = { jobId, evaluatedParty, identityBundle, requirement, verifier, attempts };
  const partyPlanHash = partyVetPinScopeHash(input);
  const store = createInMemoryFencedSessionStore();
  await store.create({ jobId, now: 0 });
  const lease = await store.acquireLease({ jobId, owner: "dates", ttlMs: 1000, now: 0 });
  if (!lease.ok) throw new Error(lease.reason);
  const sessionSnapshot = await pinSessionRecipeRegistrySnapshot({
    store, jobId, sessionStartHash: partyPlanHash, provider, leaseToken: lease.lease, now: 1,
  });
  const pinned: PartyVetAttemptInput[] = [];
  for (const attempt of attempts) {
    const recipePin = await pinSessionRecipeSelection({
      store, sessionSnapshot, jobId, evaluatedParty, requirementPath: attempt.requirementPath,
      bundleRequirement: requirement, partyPlanHash, requestedMethod: method,
      leaseToken: lease.lease, now: 2,
    });
    pinned.push({ ...attempt, recipePin });
  }
  const plan = createPartyVetPlan({ ...input, attempts: pinned });

  async function outcome(
    verifiedAt: number, fetchedAt: number, decision: Decision = "pass",
    validUntil?: number, index = 0,
  ) {
    const result = await signComponentArtifact({
      resultVersion: "1" as const,
      scheme: members[index]!.scheme,
      identifier: "alice.example",
      recipeVersion: 1,
      method, decision, reason: "test observation",
      attestation: {
        anchor: { kind: "https" as const, locator: "https://authority.example/check" },
        contentHash: sha256Hex(evidence), signer,
      },
      verifiedAt, fetchedAt,
      ...(validUntil === undefined ? {} : { validUntil }),
    }, "dacs-verifyresult:v1:", signing);
    return { attemptId: plan.attempts[index]!.attemptId, result };
  }

  async function read(
    results: VerifyResult[], overallDecision: Decision, generatedAt = NOW, now = generatedAt,
  ) {
    const documents = new Map<string, Record<string, unknown>>();
    const refs = results.map((result, index) => {
      const locator = "stor:result-" + index;
      const document = { ...result };
      documents.set(locator, document);
      return {
        anchor: { kind: "storage-program" as const, locator },
        contentHash: contentHash(document), recipeVersion: 1,
      };
    });
    const binding = { jobId, evaluatedParty, bundleHash: plan.bundleHash };
    const record = await signComponentArtifact({
      ...binding, recordVersion: "1" as const, requirementHash: plan.requirementHash,
      freshness: [], supplementary: [], dealSpecific: refs, overallDecision, generatedAt,
    }, "dacs-composite:v1:", signing);
    const deps: VerifyCompositeVerificationDeps<Uint8Array> = {
      nowMs: () => now,
      resolve: async ({ anchor }) => {
        const value = documents.get(anchor.locator);
        return value ? { encoding: "canonical-json", value } : { encoding: "bytes", value: evidence };
      },
      resolveRecipe: async ({ scheme }) => recipes.find((r) => r.scheme === scheme) ?? null,
      isRecipeSignerAuthorized: (_, signature) => signature.signer === signer,
      isVerifyResultSignerAuthorized: (_, signature) => signature.signer === signer,
      resolvePublicKey: async (signature) => signature.signer === signer ? publicKey : null,
      verify: ({ signedBytes: bytes, signature, publicKey: key }) => ed25519Verify(
        bytes, Uint8Array.from(Buffer.from(signature.value, "base64url")), publicKeyFromRaw(key),
      ),
      verifyAuthorityAttestation: ({ result }) =>
        result.attestation.signer === signer ? "valid" : "invalid",
    };
    return verifyCompositeVerificationRecord(record, {
      ...binding, requirement, verifier: signer, freshness: [],
      dealSpecific: refs.map((ref, index) => ({
        ref, scheme: results[index]!.scheme, identifier: "alice.example", method,
        requirement: members[index]!,
      })),
    }, deps);
  }
  return { plan, outcome, read };
}

async function checkLink(age: number, decision: Decision, expected: Decision) {
  const { plan, outcome, read } = await fixture(DOMAIN, LIMIT);
  const observation = await outcome(NOW - age, NOW, decision);
  const state = advancePartyVetPlan(plan, [observation], NOW);
  expect(state).toMatchObject({
    status: "complete", overallDecision: expected, dealSpecific: [{ decision }],
  });
  if (state.status !== "complete") throw new Error("Missing observation");
  expect(state.dealSpecific).toEqual([observation.result]);
  expect(await read(state.dealSpecific, state.overallDecision)).toMatchObject({
    status: "valid", record: { overallDecision: expected }, dealSpecific: [{ decision }],
  });
  if (expected === "fail") {
    expect(await read(state.dealSpecific, "pass")).toMatchObject({
      status: "invalid", code: "verify-result-stale",
    });
  }
}

test("a domain link included thirty days before the query qualifies", async () => {
  await checkLink(30 * DAY, "pass", "pass");
});

test("the age limit includes its last millisecond", async () => {
  for (const delta of [-1, 0, 1]) {
    await checkLink(LIMIT * 1000 + delta, "pass", delta > 0 ? "fail" : "pass");
  }
});

test("a ninety-one day pass remains signed as a pass in a failed record", async () => {
  await checkLink(91 * DAY, "pass", "fail");
});

test("a failed link past the recipe window authenticates in a failed record", async () => {
  await checkLink(366 * DAY, "fail", "fail");
});

test.each([DOMAIN, "self-signed"] as const)("%s dates follow method order", async (method) => {
  const { plan, outcome, read } = await fixture(method);
  for (const delta of [-1, 0, 1]) {
    const observation = await outcome(NOW - 10 + delta, NOW - 10);
    const advance = () => advancePartyVetPlan(plan, [observation], NOW);
    const response = await read([observation.result], "pass");
    if (method === DOMAIN ? delta > 0 : delta < 0) {
      expect(advance).toThrow(/bindings/);
      expect(response).toMatchObject({ status: "invalid", code: "verify-result-time" });
    } else {
      expect(advance()).toMatchObject({ overallDecision: "pass" });
      expect(response).toMatchObject({ status: "valid" });
    }
  }
});

test("recipe and explicit expiries include the endpoint and exclude every stale decision", async () => {
  const { outcome, read } = await fixture(DOMAIN);
  for (const explicit of [true, false]) {
    const expiry = NOW + (explicit ? 30 : 365) * DAY;
    for (const decision of ["pass", "error", "indeterminate", "fail"] as const) {
      const { result } = await outcome(NOW, NOW, decision, explicit ? expiry : undefined);
      for (const delta of [-1, 0, 1]) {
        const expected = delta > 0 ? "fail" : decision;
        expect(await read([result], expected, expiry + delta)).toMatchObject({
          status: "valid", record: { overallDecision: expected }, dealSpecific: [{ decision }],
        });
      }
      expect(await read([result], "pass", expiry, expiry + 1)).toMatchObject({
        status: "invalid", code: "verify-result-stale",
      });
    }
  }
});

test("a later read cannot supply a reason for failure at issue time", async () => {
  const { outcome, read } = await fixture(DOMAIN, LIMIT);
  const { result } = await outcome(NOW - 90 * DAY, NOW);
  expect(await read([result], "fail", NOW, NOW + 1)).toMatchObject({
    status: "invalid", code: "aggregation-mismatch",
  });
  expect(await read([result], "pass", NOW, NOW + 1)).toMatchObject({
    status: "invalid", code: "verify-result-stale",
  });
});

test("TP-1 plans use query order for domain results", async () => {
  revision.phaseOneWire = false;
  const { plan, outcome } = await fixture(DOMAIN);
  const earlier = await outcome(NOW - 1, NOW);
  const later = await outcome(NOW, NOW - 1);
  expect(() => advancePartyVetPlan(plan, [earlier], NOW)).toThrow(/bindings/);
  expect(advancePartyVetPlan(plan, [later], NOW)).toMatchObject({ overallDecision: "pass" });
});

test.each([false, true])("failed record freshness at acceptance with phaseOneWire=%s", async (active) => {
  revision.phaseOneWire = active;
  const { outcome, read } = await fixture("self-signed", 0);
  const failure = await outcome(NOW, NOW, "fail");
  expect(await read([failure.result], "fail", NOW, NOW + 1)).toMatchObject(
    active ? { status: "valid" } : { status: "invalid", code: "verify-result-stale" },
  );
});

test("zero age requires an evaluation instant and excludes earlier evidence", async () => {
  const { plan, outcome, read } = await fixture("self-signed", 0);
  const observed = await outcome(NOW, NOW);
  expect(() => advancePartyVetPlan(plan, [observed])).toThrow(/evaluation time/);
  expect(advancePartyVetPlan(plan, [observed], NOW)).toMatchObject({ overallDecision: "pass" });
  expect(advancePartyVetPlan(plan, [observed], NOW + 1)).toMatchObject({ overallDecision: "fail" });
  expect(await read([observed.result], "fail", NOW + 1)).toMatchObject({ status: "valid" });
  revision.phaseOneWire = false;
  expect(advancePartyVetPlan(plan, [observed])).toMatchObject({ overallDecision: "pass" });
  expect(advancePartyVetPlan(plan, [observed], NOW + 1)).toMatchObject({ overallDecision: "pass" });
});

test("a closed alternative stays closed and a stale reference cannot support a pass", async () => {
  const { plan, outcome, read } = await fixture("self-signed", LIMIT, true);
  const earlier = await outcome(NOW - 91 * DAY, NOW - 91 * DAY);
  const current = await outcome(NOW, NOW, "pass", undefined, 1);
  expect(advancePartyVetPlan(plan, [earlier], NOW)).toMatchObject({
    status: "complete", overallDecision: "fail", skippedAttemptIds: [current.attemptId],
  });
  expect(() => advancePartyVetPlan(plan, [earlier, current], NOW)).toThrow(/after completion/);
  expect(await read([earlier.result, current.result], "pass")).toMatchObject({
    status: "invalid", code: "verify-result-stale",
  });
  expect(await read([earlier.result, current.result], "fail")).toMatchObject({
    status: "invalid", code: "aggregation-mismatch",
  });
});

test("a failed record still requires sound dates, arithmetic and signatures", async () => {
  const { outcome, read } = await fixture(DOMAIN);
  for (const delta of [-1, 0, 1]) {
    const { result } = await outcome(NOW, NOW, "fail", NOW + 365 * DAY + delta);
    expect((await read([result], "fail")).status).toBe(delta > 0 ? "invalid" : "valid");
    const start = await outcome(NOW, NOW, "fail", NOW + delta);
    expect((await read([start.result], "fail")).status).toBe(delta < 0 ? "invalid" : "valid");
    const atQuery = await outcome(NOW - 1, NOW, "fail");
    expect((await read([atQuery.result], "fail", NOW + delta, NOW + 1)).status)
      .toBe(delta < 0 ? "invalid" : "valid");
    expect((await read([atQuery.result], "fail", NOW + 1, NOW + 1 + delta)).status)
      .toBe(delta < 0 ? "invalid" : "valid");
  }
  const { result } = await outcome(NOW - 366 * DAY, NOW);
  expect((await read([{ ...result, decision: "fail" }], "fail")).status).toBe("invalid");
  const huge = await fixture(DOMAIN, Number.MAX_SAFE_INTEGER);
  expect(await huge.read([result], "fail")).toMatchObject({
    status: "invalid", code: "verify-result-time",
  });
});

test("CRED.require 24: a 200-day domain proof counts within the recipe window but fails a 90-day demand", async () => {
  for (const limit of [undefined, LIMIT]) {
    const { plan, outcome, read } = await fixture(DOMAIN, limit);
    const observed = await outcome(NOW - 200 * DAY, NOW, "pass");
    const result = advancePartyVetPlan(plan, [observed], NOW);
    const overallDecision = limit === undefined ? "pass" : "fail";
    expect(result).toMatchObject({ status: "complete", overallDecision });
    expect(await read([observed.result], overallDecision)).toMatchObject({
      status: "valid", record: { overallDecision }, dealSpecific: [{ decision: "pass" }],
    });
  }
});

test("CRED.require 2/6/8/24: the signed presence record needs selector and control, optional checks stay out", async () => {
  const { BASE_REQUIREMENT, identityBundleHash } = await import("../../src/index.js");
  const did = "did:demos:agent:" + "a".repeat(64), domain = "domain:alice.example";
  const { outcome } = await fixture(DOMAIN);
  const proof = await outcome(NOW - 200 * DAY, NOW, "pass");
  const withinRecipe = proof.result.verifiedAt + 365 * DAY >= NOW && proof.result.decision === "pass";
  const didMember = BASE_REQUIREMENT.required[0]!;
  const account = { scheme: "cci-web2", verificationRequired: false };
  const names = { ...BASE_REQUIREMENT, required: [didMember, account] };
  const presence = { requirementVersion: "1" as const, required: [{ scheme: "domain", verificationRequired: false }], primaryClaimSelector: "domain" };
  const cases = [
    [BASE_REQUIREMENT, did, true, "pass"],
    [BASE_REQUIREMENT, did, false, "fail"],
    [BASE_REQUIREMENT, signer, true, "fail"],
    [names, did, true, "pass"],
    [presence, domain, withinRecipe, "pass"],
  ] as const;
  for (const [requirement, evaluatedParty, controlled, overallDecision] of cases) {
    const bundle: IdentityBundle = {
      bundleVersion: "1", presentedBy: evaluatedParty, presentedAt: NOW,
      claims: [{ ref: evaluatedParty }, { ref: "cci-web2:github:example" }],
      presentation: { kind: "siwd", address: evaluatedParty, message: "test", signature: "test" },
    };
    const binding = { jobId: "01J8ME0SXKQ4T9V2RC5HJ6WX7F", evaluatedParty, bundleHash: identityBundleHash(bundle) };
    const record = await signComponentArtifact({
      ...binding, recordVersion: "1" as const, requirementHash: sha256Hex(canonicalize(requirement)),
      freshness: [], supplementary: [], dealSpecific: [], overallDecision, generatedAt: NOW,
    }, "dacs-composite:v1:", signing);
    const deps: VerifyCompositeVerificationDeps<Uint8Array> = {
      nowMs: () => NOW, resolve: async () => { throw new Error("no lookup"); },
      resolveRecipe: async () => null, isRecipeSignerAuthorized: () => false,
      isVerifyResultSignerAuthorized: () => false, verifyAuthorityAttestation: () => "invalid",
      resolvePublicKey: async () => publicKey, isSessionRecipeRegistrySnapshotAuthenticated: () => true,
      verifyIdentityPresentation: () => true, isPresentedClaimControlled: () => controlled,
      verify: ({ signedBytes: bytes, signature, publicKey: key }) => ed25519Verify(
        bytes, Uint8Array.from(Buffer.from(signature.value, "base64url")), publicKeyFromRaw(key),
      ),
    };
    const judged = await verifyCompositeVerificationRecord(record, {
      ...binding, requirement, verifier: signer, freshness: [], dealSpecific: [],
      presence: { bundle, sessionRecipeRegistrySnapshotHash: "c".repeat(64) },
    }, deps);
    expect(judged).toMatchObject({ status: "valid", record: { overallDecision } });
  }
});
