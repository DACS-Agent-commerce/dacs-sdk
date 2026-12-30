import { describe, expect, it } from "vitest";

import { verifyBundleCore, type VerifyBundleDeps } from "../../src/agent/verifyBundleCore.js";
import { contentHash, stripSignature } from "../../src/canonical/index.js";
import { ascendingParameters, charactersNormalizedUntilSettled } from "../helpers/countReads.js";

const JOB_ID = "01J8ME0SXKQ4T9V2RC5HJ6WX7E";
const HASH = "ab".repeat(32);
const LONG = `x:long?${ascendingParameters(1_000)}`;
const signature = { algorithm: "ed25519", value: "A".repeat(86) };
const bundleSignature = (claim: string) => ({ party: claim, ...signature });
const signedBy = (signer: string) => ({ signer, ...signature });
const party = (role: string, primaryClaim: string) => ({ role, bundleHash: HASH, primaryClaim });

/** A bundle of 303 parties whose buyer claim is not canonical; the last party has the identity of LONG. */
const bundleWith = (members: Record<string, unknown>) => ({
  bundleVersion: "1",
  jobId: JOB_ID,
  outcome: "completed",
  anchoredByRole: "buyer",
  listingRef: { listingId: "svc", version: 1, contentHash: HASH },
  parties: [
    party("buyer", "X:b"),
    party("seller", "x:s"),
    ...Array.from({ length: 300 }, (_, index) => party("orchestrator", `x:o${index}`)),
    party("orchestrator", "x:long"),
  ],
  phaseSummary: [],
  vetRecords: [],
  settlementEvidence: [],
  recipeRegistryVersion: 1,
  railRegistryVersion: 1,
  finalisedAt: 1,
  signatures: [bundleSignature("x:s")],
  ...members,
});

/** The result, and how often the text of the bundle and its artifact is read through `normalize`. */
async function check(members: Record<string, unknown>, artifact: Record<string, unknown> = {}) {
  const bundle = bundleWith(members);
  const deps: VerifyBundleDeps = {
    readArtifact: async () => bundle,
    resolveAttestationRef: async () => artifact,
    resolvePublicKey: async () => new Uint8Array(32),
    verify: () => true,
    verifyCompositeRecord: async (record) => ({
      status: "valid",
      record,
      freshness: [],
      dealSpecific: [],
      freshnessRecipes: [],
      dealSpecificRecipes: [],
    }),
  };
  let result: Awaited<ReturnType<typeof verifyBundleCore>> | undefined;
  const read = await charactersNormalizedUntilSettled(async () => {
    result = await verifyBundleCore("ref", deps);
  });
  return { result: result!, reads: read / JSON.stringify([bundle, artifact]).length };
}

const refTo = (artifact: Record<string, unknown>) => ({
  anchor: { kind: "storage-program", locator: "artifact" },
  contentHash: contentHash(stripSignature(artifact) as Record<string, unknown>),
});

const amendmentBy = (signer: string) => ({
  amendmentVersion: "1",
  jobId: JOB_ID,
  amendsEvidenceRef: { anchor: { kind: "storage-program", locator: "evidence" }, contentHash: HASH },
  amendmentType: "correction",
  reason: "correction",
  observedAt: 1,
  signature: signedBy(signer),
});

const ratingOf = (target: string) => ({
  ratingVersion: "1",
  jobId: JOB_ID,
  rater: LONG,
  target,
  targetRole: "seller",
  value: 5,
  ratedAt: 1,
  signature: signedBy(LONG),
});

describe("claims read while a bundle with a claim that is not canonical is checked", () => {
  it("reads a signature's party once for all bundle parties", async () => {
    const { result, reads } = await check({ signatures: [bundleSignature(LONG)] });
    expect(result.signatures).toEqual([{ party: LONG, verdict: "valid" }]);
    expect(result.reason).toBe("bundle contains a non-canonical ClaimReference");
    expect(reads).toBeLessThan(20);
  });

  it("reads a required claim once for all valid signers", async () => {
    const parties = bundleWith({}).parties;
    parties[1] = party("seller", LONG);
    const signatures = parties.slice(2).map(({ primaryClaim }) => bundleSignature(primaryClaim));
    const { result, reads } = await check({ parties, signatures });
    expect(result.signatures).toEqual(signatures.map(({ party }) => ({ party, verdict: "valid" })));
    expect(reads).toBeLessThan(20);
  });

  it("reads the evaluated party of a vet record once for all bundle parties", async () => {
    const record = {
      recordVersion: "1",
      jobId: JOB_ID,
      evaluatedParty: LONG,
      bundleHash: HASH,
      requirementHash: HASH,
      freshness: [],
      supplementary: [],
      dealSpecific: [],
      overallDecision: "pass",
      generatedAt: 1,
      signature: signedBy("x:s"),
    };
    const { result, reads } = await check({ vetRecords: [refTo(record)] }, record);
    expect(result.refs).toContainEqual(expect.objectContaining({ kind: "dacs-2-composite", verdict: "ok" }));
    expect(reads).toBeLessThan(20);
  });

  it("reads the signer of an amendment once for all bundle parties", async () => {
    const amendment = amendmentBy(LONG);
    const { result, reads } = await check({ amendments: [refTo(amendment)] }, amendment);
    expect(result.refs).toContainEqual(expect.objectContaining({ kind: "dacs-4-amendment", verdict: "ok" }));
    expect(reads).toBeLessThan(20);
  });

  it("does not authorize an amendment signer by a matching noncanonical party claim", async () => {
    const amendment = amendmentBy("X:b");
    const { result } = await check({ amendments: [refTo(amendment)] }, amendment);
    expect(result.refs).toContainEqual(expect.objectContaining({
      kind: "dacs-4-amendment",
      verdict: "signature-invalid",
      signature: { verdict: "invalid", reason: "signer-not-authorized" },
    }));
  });

  it("reads the rater of a rating once for all bundle parties", async () => {
    const rating = ratingOf("x:s");
    const { result, reads } = await check({ ratingRefs: [refTo(rating)] }, rating);
    expect(result.refs).toContainEqual(expect.objectContaining({ kind: "dacs-5-rating", verdict: "ok" }));
    expect(reads).toBeLessThan(20);
  });

  it("reads a rating target once for all candidate parties", async () => {
    const rating = ratingOf(`x:other?${ascendingParameters(3_000)}`);
    const { result, reads } = await check({ ratingRefs: [refTo(rating)] }, rating);
    expect(result.refs).toContainEqual(expect.objectContaining({
      kind: "dacs-5-rating",
      verdict: "invalid-binding",
    }));
    expect(reads).toBeLessThan(20);
  });

  it("rejects a rating whose target is not a bundle party", async () => {
    const rating = ratingOf("x:other");
    const { result } = await check({ ratingRefs: [refTo(rating)] }, rating);
    expect(result.refs).toContainEqual(expect.objectContaining({
      kind: "dacs-5-rating",
      verdict: "invalid-binding",
    }));
  });
});
