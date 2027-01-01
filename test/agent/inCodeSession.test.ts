import { spawnSync } from "node:child_process";
import { randomBytes, type KeyObject } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { verifyCompositeVerificationRecord, type CompositeVerificationExpectations } from "../../src/agent/compositeVerification.js";
import type { OwnRecordRow } from "../../src/agent/directedVet/ownRecord.js";
import { signComponentArtifact } from "../../src/artifacts/signatures.js";
import { ed25519Sign, ed25519Verify, privateKeyFromSeed, publicKeyFromSeed, rawPublicKey } from "../../src/crypto/ed25519.js";
import { identityBundleHash } from "../../src/identity/bundle.js";
import { buildTestChild } from "../support/negotiationChild.js";
import {
  isDurableSessionRecipeRegistrySnapshot,
  pinSessionRecipeRegistrySnapshot,
  recoverSessionRecipeRegistrySnapshot,
  selectDurableSessionRecipe,
  SESSION_RECIPE_REGISTRY_SNAPSHOT_CHECKPOINT_KEY,
} from "../../src/agent/durableRecipePin.js";
import { advancePartyVetPlan, createPartyVetPlan, type PartyVetPlanInput } from "../../src/agent/partyVetPlan.js";
import { canonicalize, contentHash, sha256Hex } from "../../src/canonical/index.js";
import { authenticateInCodeRecipeSnapshot } from "../../src/registry/inCodeRecipe.js";
import { authenticateRecipeRegistrySnapshot } from "../../src/registry/recipeSelection.js";
import { BUNDLES, BUYER, NOTHING_ASKED, SELLER, SESSION } from "../identity/presentationCases.js";
import { listSigner } from "../registry/inCodeList.js";
import { sessionScope } from "./inCodeSession.js";
import { createPartyVetPinRegistryProvider } from "./partyVetPins.js";

const authority = listSigner();
const signed = authority.signedList(await authority.recipe());
const inCode = await authenticateInCodeRecipeSnapshot(signed);
const provider = createPartyVetPinRegistryProvider({
  recipes: [await authority.recipe("single-signer")], now: 1,
  stewardSigner: signed.signerKey.signer, stewardPublicKey: signed.signerKey.publicKey, verify: signed.verify,
});
const jobId = SESSION.job;
const planInput: PartyVetPlanInput = {
  jobId, evaluatedParty: SELLER, identityBundle: BUNDLES.buyerAboutSeller,
  requirement: { requirementVersion: "1", required: [{ scheme: "did", verificationRequired: false }],
    primaryClaimSelector: "did" },
  verifier: { algorithm: "ed25519", signer: BUYER }, attempts: [], presentedClaimControlled: true,
};

it("keeps the first checkpoint and recovers only against its authenticated list", async () => {
  const scope = await sessionScope(jobId);
  const pin = await pinSessionRecipeRegistrySnapshot({ ...scope, inCode });
  const currentSnapshot = await authenticateInCodeRecipeSnapshot(signed);
  const same = await pinSessionRecipeRegistrySnapshot({ ...scope, inCode: currentSnapshot, now: scope.now + 1 });
  expect(same).toEqual(pin);
  expect(isDurableSessionRecipeRegistrySnapshot(pin)).toBe(false);
  expect(() => selectDurableSessionRecipe(pin as never, { scheme: "did", method: "self-signed" })).toThrow();
  expect(await recoverSessionRecipeRegistrySnapshot({ ...scope, currentSnapshot })).toEqual(pin);
  const other = await authenticateInCodeRecipeSnapshot(authority.signedList(await authority.recipe("in-code", "github")));
  await expect(recoverSessionRecipeRegistrySnapshot({ ...scope, currentSnapshot: other })).rejects.toThrow(/match/);
  await expect(pinSessionRecipeRegistrySnapshot({ ...scope, inCode: other })).rejects.toThrow(/match/);
  await expect(recoverSessionRecipeRegistrySnapshot(scope)).rejects.toThrow();
  await expect(pinSessionRecipeRegistrySnapshot({ ...scope, provider })).rejects.toThrow();
  await expect(recoverSessionRecipeRegistrySnapshot({
    ...scope, currentSnapshot: await authenticateRecipeRegistrySnapshot(provider),
  })).rejects.toThrow();
  await expect(recoverSessionRecipeRegistrySnapshot({
    ...scope, currentSnapshot, sessionStartHash: sha256Hex("other"),
  })).rejects.toThrow(/session start/);
  const saved = await scope.store.load(jobId);
  expect(saved.status === "ok" && saved.record.checkpoints).toHaveLength(1);
});

it("refuses copies and mixed sources before claiming a checkpoint", async () => {
  const scope = await sessionScope(jobId);
  await expect(pinSessionRecipeRegistrySnapshot({ ...scope, inCode: structuredClone(inCode) })).rejects.toThrow(/authenticated/);
  const mixed = { ...scope, provider, inCode };
  await expect(pinSessionRecipeRegistrySnapshot(mixed)).rejects.toThrow(/exact/);
  const saved = await scope.store.load(jobId);
  expect(saved.status === "ok" && saved.record.checkpoints).toHaveLength(0);
});

it("reads the original chain checkpoint bytes with their exact hash and recipe", async () => {
  const scope = await sessionScope(jobId);
  const { entries, ...registry } = await authenticateRecipeRegistrySnapshot(provider);
  const snapshot = canonicalize({
    snapshotVersion: "1", jobId, sessionStartHash: scope.sessionStartHash,
    registry, entries, pinnedBy: scope.leaseToken, pinnedAt: scope.now,
  });
  const data = { snapshot, snapshotHash: sha256Hex(snapshot) };
  const claimed = await scope.store.claimCheckpoint({
    jobId, key: SESSION_RECIPE_REGISTRY_SNAPSHOT_CHECKPOINT_KEY, data, leaseToken: scope.leaseToken, now: scope.now,
  });
  expect(claimed.ok).toBe(true);
  const pin = await recoverSessionRecipeRegistrySnapshot(scope);
  expect(pin.snapshotHash).toBe(data.snapshotHash);
  expect(selectDurableSessionRecipe(pin, { scheme: "did", method: "self-signed" })).toEqual(entries[0]);
  expect(await pinSessionRecipeRegistrySnapshot({ ...scope, provider })).toEqual(pin);
  await expect(pinSessionRecipeRegistrySnapshot({ ...scope, inCode })).rejects.toThrow(/match/);
  await expect(recoverSessionRecipeRegistrySnapshot({ ...scope, currentSnapshot: inCode })).rejects.toThrow(/match/);
  const source = { ...planInput, sessionRecipeRegistrySnapshot: pin };
  expect(createPartyVetPlan(source).sessionRecipeRegistrySnapshotHash).toBe(data.snapshotHash);
  expect(() => createPartyVetPlan({ ...source, acceptedAnchoring: "in-code" })).toThrow(/authenticated/);
});

it("requires explicit in-code acceptance and a live snapshot of this job for presence", async () => {
  const pin = await pinSessionRecipeRegistrySnapshot({ ...await sessionScope(jobId), inCode });
  const source = { ...planInput, sessionRecipeRegistrySnapshot: pin };
  expect(() => createPartyVetPlan(source)).toThrow(/authenticated/);
  const accepted = { ...source, acceptedAnchoring: "in-code" as const };
  expect(() => createPartyVetPlan({ ...accepted, sessionRecipeRegistrySnapshot: { ...pin } })).toThrow(/authenticated/);
  expect(() => createPartyVetPlan({ ...accepted, jobId: "other-job" })).toThrow(/job-bound/);
  const plan = createPartyVetPlan(accepted);
  expect(plan.sessionRecipeRegistrySnapshotHash).toBe(pin.snapshotHash);
  expect(advancePartyVetPlan(plan, [])).toMatchObject({ status: "complete", overallDecision: "pass" });
});

it("an empty requirement gives a DID presenter no in-code pass", async () => {
  const pin = await pinSessionRecipeRegistrySnapshot({ ...await sessionScope(jobId), inCode });
  const source = { ...planInput, requirement: NOTHING_ASKED };
  const plan = createPartyVetPlan({ ...source, sessionRecipeRegistrySnapshot: pin, acceptedAnchoring: "in-code" });
  expect(advancePartyVetPlan(plan, [])).toMatchObject({ overallDecision: "fail" });
  expect(advancePartyVetPlan(createPartyVetPlan(source), [])).toMatchObject({ overallDecision: "pass" });
});

const dir = mkdtempSync(join(tmpdir(), "vet-replay-"));
const child = "test/fixtures/empty-vet-child";
beforeAll(() => buildTestChild(dir, child));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const seed = randomBytes(32);
const publicKey = publicKeyFromSeed(seed);
const verifier = "did:demos:agent:" + Buffer.from(rawPublicKey(publicKey)).toString("hex");
const bundle = BUNDLES.buyerAboutSeller;
const expected = {
  jobId, evaluatedParty: SELLER, verifier, requirement: NOTHING_ASKED, bundleHash: identityBundleHash(bundle),
  freshness: [], dealSpecific: [],
};

function replay(record: unknown, expectations: CompositeVerificationExpectations, pin: string, presented = bundle) {
  return verifyCompositeVerificationRecord<KeyObject>(record, expectations, {
    nowMs: () => 710_000, resolve: async () => null, resolveRecipe: async () => null,
    isRecipeSignerAuthorized: () => false, isVerifyResultSignerAuthorized: () => false,
    verifyAuthorityAttestation: () => "unresolved",
    resolvePublicKey: ({ signer }) => signer === verifier ? publicKey : null,
    verify: ({ signedBytes, signature, publicKey }) =>
      ed25519Verify(signedBytes, Buffer.from(signature.value, "base64url"), publicKey),
    isSessionRecipeRegistrySnapshotAuthenticated: (asked) => asked === pin,
    verifyIdentityPresentation: (input) => canonicalize(input.bundle) === canonicalize(presented),
  });
}

const selectorOnly = { ...NOTHING_ASKED, primaryClaimSelector: "did" };
const keyRef = ["key", SELLER.slice("did:demos:agent:".length)].join(":");
const keyBundle = {
  ...bundle, presentedBy: keyRef, claims: [{ ref: keyRef }],
  presentation: { kind: "per-claim" as const, signatures: [{ ref: keyRef, signature: "A".repeat(86) }] },
};

it.each([
  { name: "an empty DID failure", requirement: NOTHING_ASKED, presented: bundle },
  { name: "a selector-only failure for a DID presenter", requirement: selectorOnly, presented: bundle },
  { name: "a selector-only failure for a key presenter", requirement: { ...selectorOnly, oneOf: [] }, presented: keyBundle },
])("replays $name with the in-code list across each saved step", async ({ requirement, presented }) => {
  const folder = mkdtempSync(join(dir, "case-"));
  const question = JSON.stringify({ requirement, bundle: presented });
  const start = () => spawnSync(process.execPath, [join(dir, child + ".js"), verifier, question], {
    cwd: folder, encoding: "utf8", input: seed,
  });
  const saved = (): OwnRecordRow => JSON.parse(readFileSync(join(folder, "state"), "utf8")).row;
  const pin = () => readFileSync(join(folder, "pin"), "utf8");
  let first: OwnRecordRow | undefined;
  for (const step of ["decision", "signature", "writing", "receipt"]) {
    const stopped = start();
    expect(stopped.signal, stopped.stderr).toBe("SIGKILL");
    const row = saved();
    first ??= row;
    expect(row.body.overallDecision).toBe("fail");
    expect(row.body).toEqual(first.body);
    expect(row.registryHash).toBe(pin());
    expect(row.signature !== null).toBe(step !== "decision");
    expect(row.writing).toBe(step === "writing" || step === "receipt");
    expect(row.receipt !== null).toBe(step === "receipt");
  }
  const done = start();
  expect(done.status, done.stderr).toBe(0);
  const row = saved();
  expect(JSON.parse(done.stdout)).toEqual(row);
  expect(readFileSync(join(folder, "request"), "utf8")).toBe("dacs-composite:v1:" + contentHash({ ...row.body }));
  const record = JSON.parse(readFileSync(join(folder, "record"), "utf8"));
  expect(record).toEqual({ ...row.body, signature: row.signature });
  expect(row.receipt?.contentHash).toBe(contentHash(record));
  const target = {
    ...expected, requirement, evaluatedParty: presented.presentedBy, bundleHash: identityBundleHash(presented),
  };
  const presence = { ...row.presence!, bundle: presented };
  const local = {
    ...target, acceptedAnchoring: "in-code" as const, presence,
    freshness: [...row.freshness!], dealSpecific: [...row.dealSpecific!],
  };
  const read = (signedRecord: unknown, expectations: CompositeVerificationExpectations, hash = pin()) =>
    replay(signedRecord, expectations, hash, presented);
  const opposite = await signComponentArtifact({ ...row.body, overallDecision: "pass" }, "dacs-composite:v1:", {
    algorithm: "ed25519", signer: verifier, sign: (bytes) => ed25519Sign(bytes, privateKeyFromSeed(seed)),
  });
  const missing = { ...local, presence: { ...presence, bundle: null } };
  expect({
    failure: await read(record, local),
    pass: await read(opposite, local),
    unavailable: await read(opposite, missing),
  }).toMatchObject({
    failure: { status: "valid", record: { overallDecision: "fail" } },
    pass: { status: "invalid", code: "aggregation-mismatch" },
    unavailable: { status: "unresolved", code: "identity-bundle" },
  });
  expect(await read(record, local, "0".repeat(64))).toMatchObject({ status: "invalid", code: "recipe-registry" });
  expect(await read(record, missing))
    .toMatchObject({ status: "unresolved", code: "identity-bundle" });
  const other = { ...presented, presentedAt: presented.presentedAt + 1 };
  expect(await read(record, { ...local, presence: { ...presence, bundle: other } }))
    .toMatchObject({ status: "invalid", code: "bundle-hash-mismatch" });
  expect(await read(record, { ...target, acceptedAnchoring: "in-code" }))
    .toMatchObject({ status: "invalid", code: "expectation-shape" });
  const unknown = { ...local };
  Reflect.set(unknown, "acceptedAnchoring", "other");
  expect(await read(record, unknown)).toMatchObject({ status: "invalid", code: "expectation-shape" });
  const chain = { ...target, presence };
  expect(await read(record, chain)).toMatchObject({ status: "invalid", code: "aggregation-mismatch" });
  expect(await read(opposite, chain)).toMatchObject({ status: "valid", record: opposite });
});

it("replays an empty DID pass with the chain registry", async () => {
  const pin = await pinSessionRecipeRegistrySnapshot({ ...await sessionScope(jobId), provider });
  const plan = createPartyVetPlan({
    ...planInput, requirement: NOTHING_ASKED, sessionRecipeRegistrySnapshot: pin,
    verifier: { algorithm: "ed25519", signer: verifier },
  });
  const state = advancePartyVetPlan(plan, []);
  if (state.status !== "complete") throw new Error(state.status);
  expect(state.overallDecision).toBe("pass");
  const signed = await signComponentArtifact({
    recordVersion: "1", jobId, evaluatedParty: SELLER, bundleHash: plan.bundleHash, requirementHash: plan.requirementHash,
    freshness: [], supplementary: [], dealSpecific: [], overallDecision: state.overallDecision, generatedAt: 700_000,
  }, "dacs-composite:v1:", { algorithm: "ed25519", signer: verifier, sign: (bytes) => ed25519Sign(bytes, privateKeyFromSeed(seed)) });
  const file = join(dir, "chain");
  writeFileSync(file, JSON.stringify(signed));
  const record = JSON.parse(readFileSync(file, "utf8"));
  const presence = { bundle, sessionRecipeRegistrySnapshotHash: pin.snapshotHash };
  expect(await replay(record, { ...expected, presence }, pin.snapshotHash))
    .toMatchObject({ status: "valid", record: { overallDecision: "pass" } });
});
