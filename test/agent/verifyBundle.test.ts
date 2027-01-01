import { describe, expect, test, vi } from "vitest";

import { buildAgent, type AgentConfig } from "../../src/agent/Agent.js";
import type { Signer } from "../../src/crypto/byteSignerTypes.js";
import {
  AttestationRefRejection,
  verifyBundleCore,
  type VerifyBundleDeps,
} from "../../src/index.js";
import { ARTIFACT_SEPARATORS } from "../../src/artifacts/registry.js";
import type { AnchorReceipt, CompositeVerificationRecord } from "../../src/artifacts/types.js";
import { contentHash, paymentEvidenceAddress } from "../../src/canonical/index.js";
import { DacsError, SubstrateError } from "../../src/errors.js";
import {
  ed25519Sign,
  ed25519Verify,
  privateKeyFromSeed,
  publicKeyFromRaw,
  publicKeyFromSeed,
  rawPublicKey,
  signedBytes,
} from "../../src/crypto/index.js";

const BUYER_SEED = Uint8Array.from(Buffer.alloc(32, 9));
const SELLER_SEED = Uint8Array.from(Buffer.alloc(32, 10));
const JOB_ID = "01J8ME0SXKQ4T9V2RC5HJ6WX7E";
const OTHER_JOB_ID = "01J8ME0SXKQ4T9V2RC5HJ6WX7F";

function signerFor(seed: Uint8Array): Signer {
  const priv = privateKeyFromSeed(seed);
  return (bytes) => ed25519Sign(bytes, priv);
}
function didFor(seed: Uint8Array): string {
  return `did:demos:agent:${Buffer.from(rawPublicKey(publicKeyFromSeed(seed))).toString("hex")}`;
}

const buyerDid = didFor(BUYER_SEED);
const signBuyer = signerFor(BUYER_SEED);
const sellerDid = didFor(SELLER_SEED);
const signSeller = signerFor(SELLER_SEED);

// Mirrors Agent's production wiring: CCI == ed25519 pubkey hex embedded in DID.
const verify = (bytes: Uint8Array, sig: Uint8Array, pub: Uint8Array) =>
  ed25519Verify(bytes, sig, publicKeyFromRaw(pub));
function resolveFromDid(did: string): Uint8Array | null {
  const hex = did.match(/(?:^|:)(?:0x)?([0-9a-fA-F]{64})$/)?.[1];
  return hex ? Uint8Array.from(Buffer.from(hex, "hex")) : null;
}

const h = (c: string) => c.repeat(64);
const LISTING_ADDR = "stor-listing";

async function componentSignature(
  scope: Record<string, unknown>,
  separator: string,
  signer: string,
  sign: Signer,
) {
  return {
    algorithm: "ed25519" as const,
    signer,
    value: Buffer.from(
      await sign(signedBytes(separator, contentHash(scope))),
    ).toString("base64url"),
  };
}

async function agreementSignature(
  scope: Record<string, unknown>,
  party: string,
  sign: Signer,
) {
  return {
    party,
    algorithm: "ed25519" as const,
    value: Buffer.from(
      await sign(
        signedBytes(
          ARTIFACT_SEPARATORS.AgreementDocument,
          contentHash(scope),
        ),
      ),
    ).toString("base64url"),
  };
}

/** The authenticated session artifacts a real bundle references. */
async function buildArtifacts() {
  const listingScope = {
    dacsVersion: "1",
    listingVersion: 1,
    listingId: "svc",
    seller: {
      identity: {
        bundleVersion: "1",
        presentedBy: sellerDid,
        presentedAt: 1780000000000,
        claims: [{ ref: sellerDid }],
        presentation: {
          kind: "per-claim",
          signatures: [{ ref: sellerDid, signature: "identity-proof" }],
        },
      },
      displayName: "Market Data",
      publicEndpoint: "https://seller.example/dacs",
    },
    offering: {
      title: "Market Data",
      description: "Signed market-data payload",
      category: "data.finance",
      tags: ["market-data"],
      deliverable: {
        kind: "attested-payload",
        payloadFormat: "application/json",
        verificationMethod: { kind: "self-signed" },
      },
    },
    buyerRequirement: { requirementVersion: "1", required: [] },
    pipeline: [
      { kind: "negotiate-fixed-price" },
      { kind: "commit-agreement" },
      { kind: "pay-x402", parameters: { rail: "x402:default" } },
      { kind: "deliver-attested-payload" },
    ],
    pricing: { kind: "fixed", price: { amount: "1", currency: "USDC" } },
    acceptedRails: [{ railId: "x402:default" }],
    terms: { deadlineSecAfterCommit: 600 },
    validity: { notBefore: 1779999999000 },
  };
  const listing = {
    ...listingScope,
    signature: await componentSignature(
      listingScope,
      ARTIFACT_SEPARATORS.Listing,
      sellerDid,
      signSeller,
    ),
  };
  const agreementScope = {
    agreementVersion: "1",
    jobId: JOB_ID,
    listingRef: {
      listingId: listing.listingId,
      version: 1,
      contentHash: contentHash(listing),
    },
    parties: [
      {
        role: "buyer",
        bundleHash: h("c"),
        primaryClaim: buyerDid,
        vetRecordRef: {
          anchor: { kind: "storage-program", locator: "buyer-vet-j1" },
          contentHash: h("1"),
        },
      },
      {
        role: "seller",
        bundleHash: h("d"),
        primaryClaim: sellerDid,
        vetRecordRef: {
          anchor: { kind: "storage-program", locator: "seller-vet-j1" },
          contentHash: h("2"),
        },
      },
    ],
    terms: {
      deliverable: { deliverableType: "attested-payload", hash: h("3") },
      price: { amount: "1", currency: "USDC" },
      rail: { railId: "x402:default" },
      deadline: 1780000600000,
    },
    derivedFromPattern: "fixed-price",
    generatedAt: 1780000000000,
  };
  const agreement = {
    ...agreementScope,
    signatures: [
      await agreementSignature(agreementScope, buyerDid, signBuyer),
      await agreementSignature(agreementScope, sellerDid, signSeller),
    ],
  };
  const evidenceScope = {
    evidenceVersion: "1",
    jobId: JOB_ID,
    phase: "pay-x402",
    outcome: "success",
    paymentTxRefs: [
      {
        kind: "x402",
        httpResource: "https://seller.example/pay",
        paymentReceiptHash: h("e"),
        settlementTxHash: "0xabc",
        chainId: 84532,
        protocolVersion: "1",
      },
    ],
    paymentAmount: { amount: "1000000", currency: "USDC" },
    settlementFinality: {
      model: "provider-receipt",
      finalityObservedAt: 1780000000000,
    },
    observedAt: 1780000000000,
  };
  const evidence = {
    ...evidenceScope,
    signature: await componentSignature(
      evidenceScope,
      ARTIFACT_SEPARATORS.SettlementEvidence,
      buyerDid,
      signBuyer,
    ),
  };
  return { listing, agreement, evidence };
}

function buildOldFlatShapeListing() {
  return {
    agentId: sellerDid,
    serviceId: "svc",
    name: "Market Data",
    description: "Historical reduced Listing",
    claimRequirements: [],
    supportedNegotiation: ["negotiate-fixed-price"],
    supportedPaymentRails: ["pay-x402"],
    supportedDelivery: ["deliver-attested-payload"],
  };
}

interface Fixture {
  bundle: Record<string, unknown>;
  listing: Record<string, unknown>;
  agreement: Record<string, unknown>;
  evidence: Record<string, unknown>;
}

/** Build a spec bundle whose refs content-address the resolvable artifacts. */
async function buildFixture(party: string, sign: Signer): Promise<Fixture> {
  const { listing, agreement, evidence } = await buildArtifacts();
  const body: Record<string, unknown> = {
    bundleVersion: "1",
    jobId: JOB_ID,
    outcome: "completed",
    anchoredByRole: "buyer",
    listingRef: {
      listingId: listing.listingId,
      version: 1,
      contentHash: contentHash(listing),
    },
    agreementRef: {
      anchor: { kind: "storage-program", locator: "agreement-j1" },
      contentHash: contentHash(agreement),
    },
    parties: [
      { role: "buyer", bundleHash: h("c"), primaryClaim: party },
      { role: "seller", bundleHash: h("d"), primaryClaim: sellerDid },
    ],
    phaseSummary: [],
    vetRecords: [],
    settlementEvidence: [
      {
        anchor: { kind: "storage-program", locator: "settlement-j1" },
        contentHash: contentHash(evidence),
      },
    ],
    recipeRegistryVersion: 1,
    railRegistryVersion: 1,
    finalisedAt: 1780000000000,
  };
  const scope = { ...body };
  delete scope["anchoredByRole"];
  const sig = await sign(
    signedBytes(ARTIFACT_SEPARATORS.AttestationBundle, contentHash(scope)),
  );
  const sellerSig = await signSeller(
    signedBytes(ARTIFACT_SEPARATORS.AttestationBundle, contentHash(scope)),
  );
  const bundle = {
    ...body,
    signatures: [
      { party, algorithm: "ed25519", value: Buffer.from(sig).toString("base64url") },
      { party: sellerDid, algorithm: "ed25519", value: Buffer.from(sellerSig).toString("base64url") },
    ],
  };
  return { bundle, listing, agreement, evidence };
}

async function resignFixture(fx: Fixture, signers: Array<{ party: string; sign: Signer }>): Promise<void> {
  const scope = { ...fx.bundle };
  delete scope["signatures"];
  delete scope["anchoredByRole"];
  const separator = fx.bundle.faultBundleVersion === "1"
    ? ARTIFACT_SEPARATORS.FaultAttestationBundle
    : ARTIFACT_SEPARATORS.AttestationBundle;
  fx.bundle.signatures = await Promise.all(
    signers.map(async ({ party, sign }) => ({
      party,
      algorithm: "ed25519",
      value: Buffer.from(
        await sign(signedBytes(separator, contentHash(scope))),
      ).toString("base64url"),
    })),
  );
}

async function resignAgreement(
  fx: Fixture,
  signers: Array<{ party: string; sign: Signer }> = [
    { party: buyerDid, sign: signBuyer },
    { party: sellerDid, sign: signSeller },
  ],
): Promise<void> {
  const scope = { ...fx.agreement };
  delete scope.signatures;
  fx.agreement.signatures = await Promise.all(
    signers.map(({ party, sign }) => agreementSignature(scope, party, sign)),
  );
}

async function convertToAlternativePaymentFixture(fx: Fixture): Promise<void> {
  const listingScope = structuredClone(fx.listing);
  delete listingScope.signature;
  listingScope.pipeline = [
    { kind: "negotiate-fixed-price" },
    { kind: "commit-agreement" },
    {
      kind: "pay-alternative",
      parameters: {
        alternatives: [
          { railId: "x402:default", railVersion: 1 },
          { railId: "demos-native:DEM", railVersion: 1 },
        ],
      },
    },
    { kind: "deliver-attested-payload" },
  ];
  listingScope.acceptedRails = [
    { railId: "x402:default", railVersion: 1 },
    { railId: "demos-native:DEM", railVersion: 1 },
  ];
  fx.listing = {
    ...listingScope,
    signature: await componentSignature(
      listingScope,
      ARTIFACT_SEPARATORS.Listing,
      sellerDid,
      signSeller,
    ),
  };
  (fx.agreement.listingRef as Record<string, unknown>).contentHash =
    contentHash(fx.listing);
  await resignAgreement(fx);
  (fx.bundle.listingRef as Record<string, unknown>).contentHash =
    contentHash(fx.listing);
  (fx.bundle.agreementRef as Record<string, unknown>).contentHash =
    contentHash(fx.agreement);
  await resignFixture(fx, [
    { party: buyerDid, sign: signBuyer },
    { party: sellerDid, sign: signSeller },
  ]);
}

async function buildOldFlatShapeAbortFixture() {
  const listingScope = buildOldFlatShapeListing();
  const listing = {
    ...listingScope,
    signature: await componentSignature(
      listingScope,
      ARTIFACT_SEPARATORS.Listing,
      sellerDid,
      signSeller,
    ),
  };
  const body: Record<string, unknown> = {
    bundleVersion: "1",
    jobId: "legacy-job",
    outcome: "aborted-by-self",
    listingRef: {
      listingId: listing.serviceId,
      version: 1,
      contentHash: contentHash(listing),
    },
    parties: [
      { role: "buyer", bundleHash: h("c"), primaryClaim: buyerDid },
      { role: "seller", bundleHash: h("d"), primaryClaim: sellerDid },
    ],
    phaseSummary: [],
    vetRecords: [],
    settlementEvidence: [],
    recipeRegistryVersion: 1,
    railRegistryVersion: 1,
    finalisedAt: 1780000000000,
  };
  const signature = await signBuyer(
    signedBytes(ARTIFACT_SEPARATORS.AttestationBundle, contentHash(body)),
  );
  const bundle: Record<string, unknown> = {
    ...body,
    signatures: [
      {
        party: buyerDid,
        algorithm: "ed25519",
        value: Buffer.from(signature).toString("base64url"),
      },
    ],
  };
  return { listing, bundle };
}

/** Wire deps that resolve the fixture's artifacts (overridable per test). */
function depsFor(
  fx: Fixture,
  opts: {
    resolve?: (did: string) => Uint8Array | null;
    resolveAttestationRef?: VerifyBundleDeps["resolveAttestationRef"];
    resolveListingRef?: VerifyBundleDeps["resolveListingRef"];
    listing?: Record<string, unknown> | null;
    verifyEvidence?: VerifyBundleDeps["verifyEvidence"] | null;
    verifyAlternativePaymentProjection?: VerifyBundleDeps["verifyAlternativePaymentProjection"];
    verifyCompositeRecord?: VerifyBundleDeps["verifyCompositeRecord"];
  } = {},
): VerifyBundleDeps {
  const listing = opts.listing === undefined ? fx.listing : opts.listing;
  const verifyEvidence =
    opts.verifyEvidence === undefined
      ? async () => ({
          decision: "pass" as const,
          authorizedSigner: buyerDid,
        })
      : opts.verifyEvidence;
  return {
    readArtifact: async (ref) =>
      ref === LISTING_ADDR ? listing : fx.bundle,
    resolveAttestationRef:
      opts.resolveAttestationRef ??
      (async (ref) =>
        ref.anchor.locator === "agreement-j1"
          ? fx.agreement
          : ref.anchor.locator === "settlement-j1"
            ? fx.evidence
            : null),
    resolveListingRef:
      opts.resolveListingRef ?? (async () => listing),
    resolvePublicKey: async (did) => (opts.resolve ?? resolveFromDid)(did),
    verify,
    ...(verifyEvidence ? { verifyEvidence } : {}),
    ...(opts.verifyAlternativePaymentProjection
      ? {
          verifyAlternativePaymentProjection:
            opts.verifyAlternativePaymentProjection,
        }
      : {}),
    ...(opts.verifyCompositeRecord
      ? { verifyCompositeRecord: opts.verifyCompositeRecord }
      : {}),
  };
}

const revision = vi.hoisted(() => ({ phaseOneWire: false }));
vi.mock("../../src/wire/revision.js", () => revision);
describe("verifyBundleCore (DACS-5 bundle signature + ref integrity)", () => {
  test("happy path: signature verifies and every ref resolves + hash-matches", async () => {
    const fx = await buildFixture(buyerDid, signBuyer);
    const res = await verifyBundleCore("ref", depsFor(fx));
    expect(res.ok).toBe(true);
    expect(res.fullyVerified).toBe(true);
    expect(res.signatures).toEqual([
      { party: buyerDid, verdict: "valid" },
      { party: sellerDid, verdict: "valid" },
    ]);
    expect(res.refs.every((r) => r.verdict === "ok")).toBe(true);
    expect(res.bundle?.outcome).toBe("completed");
  });

  test("public verifier admits a signed depth-128 artifact and refuses depth 129", async () => {
    const fx = await buildFixture(buyerDid, signBuyer);
    let nested: unknown = null;
    // The outer bundle is container 1; this signed extension adds 127.
    for (let index = 0; index < 127; index += 1) nested = [nested];
    fx.bundle.extension = nested;
    await resignFixture(fx, [
      { party: buyerDid, sign: signBuyer },
      { party: sellerDid, sign: signSeller },
    ]);
    const accepted = await verifyBundleCore("ref", depsFor(fx));
    expect(accepted.ok).toBe(true);
    expect(accepted.fullyVerified).toBe(true);
    expect(accepted.signatures.every((entry) => entry.verdict === "valid")).toBe(true);

    fx.bundle.extension = [nested];
    // Signing itself must refuse the now-over-limit artifact.
    await expect(resignFixture(fx, [{ party: buyerDid, sign: signBuyer }]))
      .rejects.toThrow(/canonical JSON/);
    let keyReads = 0;
    const refused = await verifyBundleCore("ref", depsFor(fx, {
      resolve: (did) => { keyReads += 1; return resolveFromDid(did); },
    }));
    expect(refused.ok).toBe(false);
    expect(refused.fullyVerified).toBe(false);
    expect(keyReads).toBe(0); // Admission refusal, not merely an invalid signature.
  });

  test("does not reinterpret Ed25519 bytes under another algorithm label", async () => {
    const baseline = await buildFixture(buyerDid, signBuyer);
    const baselineResolved: string[] = [];
    const baselineResult = await verifyBundleCore("ref", depsFor(baseline, {
      resolve: (claim) => {
        baselineResolved.push(claim);
        return resolveFromDid(claim);
      },
    }));
    expect(baselineResult.ok).toBe(true);

    const fx = await buildFixture(buyerDid, signBuyer);
    const signatures = fx.bundle.signatures as Array<Record<string, unknown>>;
    signatures[0]!.algorithm = "ecdsa-secp256k1";
    const resolved: string[] = [];

    const res = await verifyBundleCore("ref", depsFor(fx, {
      resolve: (claim) => {
        resolved.push(claim);
        return resolveFromDid(claim);
      },
    }));

    expect(res.ok).toBe(false);
    expect(res.fullyVerified).toBe(false);
    expect(res.signatures).toContainEqual({ party: buyerDid, verdict: "invalid" });
    expect(resolved.filter((claim) => claim === buyerDid)).toHaveLength(
      baselineResolved.filter((claim) => claim === buyerDid).length - 1,
    );
  });

  test("rejects a cryptographically valid abort signed by a non-party", async () => {
    const outsiderSeed = Uint8Array.from(Buffer.alloc(32, 44));
    const outsiderDid = didFor(outsiderSeed);
    const fx = await buildFixture(buyerDid, signBuyer);
    fx.bundle.outcome = "aborted-by-other";
    delete fx.bundle.agreementRef;
    fx.bundle.settlementEvidence = [];
    await resignFixture(fx, [{ party: outsiderDid, sign: signerFor(outsiderSeed) }]);

    const res = await verifyBundleCore("ref", depsFor(fx));

    expect(res.ok).toBe(false);
    expect(res.fullyVerified).toBe(false);
    expect(res.signatures).toEqual([{ party: outsiderDid, verdict: "invalid" }]);
    expect(res.reason).toMatch(/signature/i);
  });

  test("matches agreement and bundle signers by CF-3 identity", async () => {
    const qualifiedBuyer = `${buyerDid}?region=GB`;
    const qualifiedSignature = `${buyerDid}?session=checkout`;
    const fx = await buildFixture(buyerDid, signBuyer);
    const agreementParties = fx.agreement.parties as Array<Record<string, unknown>>;
    agreementParties[0]!.primaryClaim = qualifiedBuyer;
    await resignAgreement(fx, [
      { party: qualifiedBuyer, sign: signBuyer },
      { party: sellerDid, sign: signSeller },
    ]);
    (fx.bundle.agreementRef as { contentHash: string }).contentHash =
      contentHash(fx.agreement);
    await resignFixture(fx, [
      { party: qualifiedSignature, sign: signBuyer },
      { party: sellerDid, sign: signSeller },
    ]);
    const resolvedClaims: string[] = [];

    const res = await verifyBundleCore("ref", depsFor(fx, {
      resolve: (claim) => {
        resolvedClaims.push(claim);
        return claim === buyerDid
          ? resolveFromDid(buyerDid)
          : resolveFromDid(claim);
      },
    }));

    expect(res.ok).toBe(true);
    expect(res.fullyVerified).toBe(true);
    expect(res.signatures).toContainEqual({
      party: qualifiedSignature,
      verdict: "valid",
    });
    expect(resolvedClaims).toContain(buyerDid);
    expect(resolvedClaims).not.toContain(qualifiedSignature);
  });

  test("matches a referenced component signer by CF-3 identity", async () => {
    const qualifiedBuyer = `${buyerDid}?purpose=settlement`;
    const fx = await buildFixture(buyerDid, signBuyer);
    const evidenceScope = { ...fx.evidence };
    delete evidenceScope.signature;
    fx.evidence = {
      ...evidenceScope,
      signature: await componentSignature(
        evidenceScope,
        ARTIFACT_SEPARATORS.SettlementEvidence,
        qualifiedBuyer,
        signBuyer,
      ),
    };
    (
      fx.bundle.settlementEvidence as Array<{ contentHash: string }>
    )[0]!.contentHash = contentHash(fx.evidence);
    await resignFixture(fx, [
      { party: buyerDid, sign: signBuyer },
      { party: sellerDid, sign: signSeller },
    ]);
    const resolvedClaims: string[] = [];

    const result = await verifyBundleCore("ref", depsFor(fx, {
      resolve: (claim) => {
        resolvedClaims.push(claim);
        return resolveFromDid(claim);
      },
    }));

    expect(result.ok).toBe(true);
    expect(
      result.refs.find((ref) => ref.kind === "dacs-4-evidence"),
    ).toMatchObject({
      verdict: "ok",
      signature: { verdict: "valid", signers: [qualifiedBuyer] },
    });
    expect(resolvedClaims).toContain(buyerDid);
    expect(resolvedClaims).not.toContain(qualifiedBuyer);
  });

  test("a custom key resolver cannot authorize non-CF-2 signer bytes", async () => {
    const fx = await buildFixture(buyerDid, signBuyer);
    const uppercaseBuyer = `DID:${buyerDid.slice(4)}`;
    (fx.bundle.parties as Array<{ primaryClaim: string }>)[0]!.primaryClaim =
      uppercaseBuyer;
    (fx.agreement.parties as Array<{ primaryClaim: string }>)[0]!.primaryClaim =
      uppercaseBuyer;
    (fx.bundle.agreementRef as { contentHash: string }).contentHash =
      contentHash(fx.agreement);
    await resignFixture(fx, [
      { party: uppercaseBuyer, sign: signBuyer },
      { party: sellerDid, sign: signSeller },
    ]);
    const resolvedClaims: string[] = [];

    const res = await verifyBundleCore("ref", depsFor(fx, {
      // Deliberately unsafe suffix resolver: the verifier must not call it for
      // the uppercase signed bytes, even though it could return the right key.
      resolve: (claim) => {
        resolvedClaims.push(claim);
        return resolveFromDid(claim);
      },
    }));

    expect(res.ok).toBe(false);
    expect(res.fullyVerified).toBe(false);
    expect(res.reason).toMatch(/non-canonical ClaimReference/i);
    expect(res.signatures).toContainEqual({
      party: uppercaseBuyer,
      verdict: "unverified",
    });
    expect(resolvedClaims).not.toContain(uppercaseBuyer);
  });

  test("non-CF-2 signer bytes hidden in a phase attestation ref fail closed", async () => {
    const fx = await buildFixture(buyerDid, signBuyer);
    fx.bundle.phaseSummary = [{
      index: 0,
      kind: "negotiate-fixed-price",
      outcome: "ok",
      attestationRef: {
        anchor: { kind: "storage-program", locator: "phase-attestation" },
        contentHash: h("f"),
        signer: `did:demos:agent:${buyerDid.slice("did:demos:agent:".length).toUpperCase()}`,
      },
    }];
    await resignFixture(fx, [
      { party: buyerDid, sign: signBuyer },
      { party: sellerDid, sign: signSeller },
    ]);

    const res = await verifyBundleCore("ref", depsFor(fx));
    expect(res.ok).toBe(false);
    expect(res.fullyVerified).toBe(false);
    expect(res.reason).toMatch(/non-canonical ClaimReference/i);
  });

  test.each([
    ["listing", "dacs-1-listing"],
    ["agreement", "dacs-3-agreement"],
    ["evidence", "dacs-4-evidence"],
  ] as const)(
    "unsigned referenced %s is reported as signature-missing",
    async (artifactName, kind) => {
      const fx = await buildFixture(buyerDid, signBuyer);
      if (artifactName === "agreement") delete fx.agreement.signatures;
      else delete fx[artifactName].signature;

      const result = await verifyBundleCore("ref", depsFor(fx));
      expect(result.ok).toBe(false);
      expect(result.refs.find((ref) => ref.kind === kind)).toMatchObject({
        verdict: "signature-missing",
        signature: { verdict: "missing" },
      });
    },
  );

  test("agreement authentication requires the exact buyer and seller", async () => {
    const fx = await buildFixture(buyerDid, signBuyer);
    fx.agreement.signatures = (
      fx.agreement.signatures as Array<{ party: string }>
    ).filter((signature) => signature.party === buyerDid);

    const result = await verifyBundleCore("ref", depsFor(fx));
    expect(result.ok).toBe(false);
    expect(
      result.refs.find((ref) => ref.kind === "dacs-3-agreement"),
    ).toMatchObject({
      verdict: "signature-missing",
      signature: {
        verdict: "missing",
        reason: expect.stringContaining(sellerDid),
      },
    });
  });

  test("referenced artifacts reject a signer outside the authorised role", async () => {
    const fx = await buildFixture(buyerDid, signBuyer);
    (fx.listing.signature as Record<string, unknown>).signer = buyerDid;
    (fx.evidence.signature as Record<string, unknown>).signer =
      `did:demos:agent:${"11".repeat(32)}`;

    const result = await verifyBundleCore("ref", depsFor(fx));
    expect(result.ok).toBe(false);
    for (const kind of ["dacs-1-listing", "dacs-4-evidence"]) {
      expect(result.refs.find((ref) => ref.kind === kind)).toMatchObject({
        verdict: "signature-invalid",
        signature: { verdict: "invalid", reason: "signer-not-authorized" },
      });
    }
  });

  test("malformed, unresolved, and tampered reference signatures stay distinct", async () => {
    const malformed = await buildFixture(buyerDid, signBuyer);
    (malformed.evidence.signature as Record<string, unknown>).value = "***";
    const malformedResult = await verifyBundleCore("ref", depsFor(malformed));
    expect(
      malformedResult.refs.find((ref) => ref.kind === "dacs-4-evidence"),
    ).toMatchObject({
      verdict: "signature-malformed",
      signature: { verdict: "malformed" },
    });

    const unresolved = await buildFixture(buyerDid, signBuyer);
    const unresolvedResult = await verifyBundleCore(
      "ref",
      depsFor(unresolved, {
        resolve: (did) => (did === buyerDid ? null : resolveFromDid(did)),
      }),
    );
    expect(
      unresolvedResult.refs.find((ref) => ref.kind === "dacs-4-evidence"),
    ).toMatchObject({
      verdict: "signature-unresolved",
      signature: { verdict: "unresolved", reason: "signer-key-not-found" },
    });

    const tampered = await buildFixture(buyerDid, signBuyer);
    (tampered.evidence.signature as Record<string, unknown>).value = Buffer.alloc(
      64,
      0xff,
    ).toString("base64url");
    const tamperedResult = await verifyBundleCore("ref", depsFor(tampered));
    expect(
      tamperedResult.refs.find((ref) => ref.kind === "dacs-4-evidence"),
    ).toMatchObject({
      verdict: "signature-invalid",
      signature: {
        verdict: "invalid",
        reason: "cryptographic-verification-failed",
      },
    });
  });

  test("settlement evidence requires an authenticated exact phase orchestrator", async () => {
    const missingContext = await buildFixture(buyerDid, signBuyer);
    (
      missingContext.bundle.settlementEvidence as Array<{
        signer?: string;
      }>
    )[0]!.signer = buyerDid;
    await resignFixture(missingContext, [
      { party: buyerDid, sign: signBuyer },
      { party: sellerDid, sign: signSeller },
    ]);
    const missingResult = await verifyBundleCore(
      "ref",
      depsFor(missingContext, { verifyEvidence: null }),
    );
    expect(
      missingResult.refs.find((ref) => ref.kind === "dacs-4-evidence"),
    ).toMatchObject({
      verdict: "signature-unresolved",
      signature: {
        verdict: "unresolved",
        reason: "authorization-unresolved",
      },
    });

    const wrongRole = await buildFixture(buyerDid, signBuyer);
    const evidenceScope = { ...wrongRole.evidence };
    delete evidenceScope.signature;
    wrongRole.evidence = {
      ...evidenceScope,
      signature: await componentSignature(
        evidenceScope,
        ARTIFACT_SEPARATORS.SettlementEvidence,
        sellerDid,
        signSeller,
      ),
    };
    const wrongRoleResult = await verifyBundleCore("ref", depsFor(wrongRole));
    expect(
      wrongRoleResult.refs.find((ref) => ref.kind === "dacs-4-evidence"),
    ).toMatchObject({
      verdict: "signature-invalid",
      signature: { verdict: "invalid", reason: "signer-not-authorized" },
    });
  });

  test("normative graph rejects a hash-matched legacy MVP Listing", async () => {
    const fx = await buildFixture(buyerDid, signBuyer);
    const legacyListing = buildOldFlatShapeListing();
    const legacyHash = contentHash(legacyListing);
    (fx.agreement.listingRef as { contentHash: string }).contentHash = legacyHash;
    (fx.bundle.listingRef as { contentHash: string }).contentHash = legacyHash;
    await resignAgreement(fx);
    (fx.bundle.agreementRef as { contentHash: string }).contentHash =
      contentHash(fx.agreement);
    await resignFixture(fx, [
      { party: buyerDid, sign: signBuyer },
      { party: sellerDid, sign: signSeller },
    ]);

    const result = await verifyBundleCore(
      "ref",
      depsFor(fx, { listing: legacyListing }),
    );
    expect(
      result.refs.find((ref) => ref.kind === "dacs-3-agreement")?.verdict,
    ).toBe("ok");
    expect(
      result.refs.find((ref) => ref.kind === "dacs-1-listing")?.verdict,
    ).toBe("invalid-shape");
    expect(result.ok).toBe(false);
  });

  test("snapshots the signed bundle before any asynchronous callback", async () => {
    const fx = await buildFixture(buyerDid, signBuyer);
    fx.bundle.vetRecords = [
      {
        anchor: { kind: "storage-program", locator: "missing-vet" },
        contentHash: h("f"),
      },
    ];
    await resignFixture(fx, [
      { party: buyerDid, sign: signBuyer },
      { party: sellerDid, sign: signSeller },
    ]);
    const mutableBundle = fx.bundle;
    const result = await verifyBundleCore("ref", {
      ...depsFor(fx, {
        resolveAttestationRef: async (ref) =>
          ref.anchor.locator === "agreement-j1"
            ? fx.agreement
            : ref.anchor.locator === "settlement-j1"
              ? fx.evidence
              : null,
      }),
      readArtifact: async (ref) =>
        ref === LISTING_ADDR ? fx.listing : mutableBundle,
      resolvePublicKey: async (did) => {
        (mutableBundle.vetRecords as unknown[]).length = 0;
        await Promise.resolve();
        return resolveFromDid(did);
      },
    });
    expect(result.ok).toBe(false);
    expect(
      result.refs.find((entry) => entry.kind === "dacs-2-composite"),
    ).toMatchObject({ id: "missing-vet", verdict: "missing" });
  });

  test("rejects callback-owned non-wire artifacts before snapshot normalisation", async () => {
    const fx = await buildFixture(buyerDid, signBuyer);
    const inheritedBundle = Object.assign(
      Object.create({ inherited: true }) as Record<string, unknown>,
      fx.bundle,
    );
    const result = await verifyBundleCore("ref", {
      ...depsFor(fx),
      readArtifact: async (ref) =>
        ref === LISTING_ADDR ? fx.listing : inheritedBundle,
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/not an attestation bundle/i);
  });

  test("a current vet ref requires strict closure and binds its exact returned record", async () => {
    const fx = await buildFixture(buyerDid, signBuyer);
    const composite: CompositeVerificationRecord = {
      recordVersion: "1",
      jobId: JOB_ID,
      evaluatedParty: sellerDid,
      bundleHash: h("d"),
      requirementHash: h("f"),
      freshness: [],
      supplementary: [],
      dealSpecific: [],
      overallDecision: "pass",
      generatedAt: 1780000000000,
      signature: {
        algorithm: "ed25519",
        signer: buyerDid,
        value: "AA",
      },
    };
    fx.bundle.vetRecords = [
      {
        anchor: { kind: "storage-program", locator: "vet-j1" },
        contentHash: contentHash(composite as unknown as Record<string, unknown>),
      },
    ];
    await resignFixture(fx, [
      { party: buyerDid, sign: signBuyer },
      { party: sellerDid, sign: signSeller },
    ]);
    const resolveAttestationRef: VerifyBundleDeps["resolveAttestationRef"] =
      async (ref) =>
        ref.anchor.locator === "vet-j1"
          ? (composite as unknown as Record<string, unknown>)
          : ref.anchor.locator === "agreement-j1"
            ? fx.agreement
            : ref.anchor.locator === "settlement-j1"
              ? fx.evidence
              : null;

    const withoutClosure = await verifyBundleCore(
      "ref",
      depsFor(fx, { resolveAttestationRef }),
    );
    expect(
      withoutClosure.refs.find((entry) => entry.kind === "dacs-2-composite"),
    ).toMatchObject({ verdict: "invalid-vet-record" });

    const withClosure = await verifyBundleCore(
      "ref",
      depsFor(fx, {
        resolveAttestationRef,
        verifyCompositeRecord: async (record) => ({
          status: "valid",
          record,
          freshness: [],
          dealSpecific: [],
          freshnessRecipes: [],
          dealSpecificRecipes: [],
        }),
      }),
    );
    expect(withClosure.ok).toBe(true);

    const nonWireClosure = await verifyBundleCore(
      "ref",
      depsFor(fx, {
        resolveAttestationRef,
        verifyCompositeRecord: async (record) =>
          Object.assign(Object.create({ inherited: true }), {
            status: "valid",
            record,
            freshness: [],
            dealSpecific: [],
            freshnessRecipes: [],
            dealSpecificRecipes: [],
          }) as never,
      }),
    );
    expect(
      nonWireClosure.refs.find(
        (entry) => entry.kind === "dacs-2-composite",
      ),
    ).toMatchObject({ verdict: "invalid-vet-record" });

    for (const replay of [
      { jobId: "01J8ME0SXKQ4T9V2RC5HJ6WX7F" },
      { evaluatedParty: buyerDid },
      { bundleHash: h("c") },
    ]) {
      const replayed = { ...composite, ...replay };
      const vetRecords = fx.bundle.vetRecords as Array<{ contentHash: string }>;
      vetRecords[0]!.contentHash = contentHash(
        replayed as unknown as Record<string, unknown>,
      );
      await resignFixture(fx, [
        { party: buyerDid, sign: signBuyer },
        { party: sellerDid, sign: signSeller },
      ]);
      const replayResult = await verifyBundleCore(
        "ref",
        depsFor(fx, {
          resolveAttestationRef: async (ref) =>
            ref.anchor.locator === "vet-j1"
              ? (replayed as unknown as Record<string, unknown>)
              : ref.anchor.locator === "agreement-j1"
                ? fx.agreement
                : ref.anchor.locator === "settlement-j1"
                  ? fx.evidence
                  : null,
          verifyCompositeRecord: async (record) => ({
            status: "valid",
            record,
            freshness: [],
            dealSpecific: [],
            freshnessRecipes: [],
            dealSpecificRecipes: [],
          }),
        }),
      );
      expect(
        replayResult.refs.find(
          (entry) => entry.kind === "dacs-2-composite",
        ),
      ).toMatchObject({ verdict: "invalid-vet-record" });
    }

    const restoredVetRefs = fx.bundle.vetRecords as Array<{ contentHash: string }>;
    restoredVetRefs[0]!.contentHash = contentHash(
      composite as unknown as Record<string, unknown>,
    );
    await resignFixture(fx, [
      { party: buyerDid, sign: signBuyer },
      { party: sellerDid, sign: signSeller },
    ]);

    const substituted = {
      ...composite,
      generatedAt: composite.generatedAt + 1,
    };
    const wrongClosure = await verifyBundleCore(
      "ref",
      depsFor(fx, {
        resolveAttestationRef,
        verifyCompositeRecord: async () => ({
          status: "valid",
          record: substituted,
          freshness: [],
          dealSpecific: [],
          freshnessRecipes: [],
          dealSpecificRecipes: [],
        }),
      }),
    );
    expect(
      wrongClosure.refs.find((entry) => entry.kind === "dacs-2-composite"),
    ).toMatchObject({ verdict: "invalid-vet-record" });

    composite.overallDecision = "fail";
    const vetRecords = fx.bundle.vetRecords as Array<{ contentHash: string }>;
    vetRecords[0]!.contentHash = contentHash(
      composite as unknown as Record<string, unknown>,
    );
    await resignFixture(fx, [
      { party: buyerDid, sign: signBuyer },
      { party: sellerDid, sign: signSeller },
    ]);
    const completedWithFailedVet = await verifyBundleCore(
      "ref",
      depsFor(fx, {
        resolveAttestationRef,
        verifyCompositeRecord: async (record) => ({
          status: "valid",
          record,
          freshness: [],
          dealSpecific: [],
          freshnessRecipes: [],
          dealSpecificRecipes: [],
        }),
      }),
    );
    expect(
      completedWithFailedVet.refs.find(
        (entry) => entry.kind === "dacs-2-composite",
      ),
    ).toMatchObject({ verdict: "invalid-vet-record" });
    expect(completedWithFailedVet.ok).toBe(false);
  });

  test("an explicitly readable legacy vet record cannot satisfy finalisation", async () => {
    const fx = await buildFixture(buyerDid, signBuyer);
    const legacy = {
      subject: sellerDid,
      recipeId: "legacy",
      recipeVersion: "0.1",
      results: [
        { claimRef: sellerDid, method: "self-signed", status: "pass" },
      ],
      decision: "pass",
      verifiedAt: "2026-01-01T00:00:00Z",
    };
    fx.bundle.vetRecords = [
      {
        anchor: { kind: "storage-program", locator: "legacy-vet-j1" },
        contentHash: contentHash(legacy),
      },
    ];
    await resignFixture(fx, [
      { party: buyerDid, sign: signBuyer },
      { party: sellerDid, sign: signSeller },
    ]);
    let closureCalls = 0;
    const result = await verifyBundleCore(
      "ref",
      depsFor(fx, {
        resolveAttestationRef: async (ref) =>
          ref.anchor.locator === "legacy-vet-j1"
            ? legacy
            : ref.anchor.locator === "agreement-j1"
              ? fx.agreement
              : ref.anchor.locator === "settlement-j1"
                ? fx.evidence
                : null,
        verifyCompositeRecord: async (record) => {
          closureCalls += 1;
          return {
            status: "valid",
            record,
            freshness: [],
            dealSpecific: [],
            freshnessRecipes: [],
            dealSpecificRecipes: [],
          };
        },
      }),
    );
    expect(
      result.refs.find((entry) => entry.kind === "dacs-2-composite"),
    ).toMatchObject({ verdict: "invalid-shape" });
    expect(closureCalls).toBe(0);
    expect(result.ok).toBe(false);
  });

  test("v0.3 FaultAttestationBundle verifies under its distinct domain", async () => {
    const fx = await buildFixture(buyerDid, signBuyer);
    delete fx.bundle.bundleVersion;
    fx.bundle.faultBundleVersion = "1";
    fx.bundle.faultedParty = "none";
    await resignFixture(fx, [
      { party: buyerDid, sign: signBuyer },
      { party: sellerDid, sign: signSeller },
    ]);
    const res = await verifyBundleCore("ref", depsFor(fx));
    expect(res.ok).toBe(true);
    expect(res.bundle).toMatchObject({ faultBundleVersion: "1", faultedParty: "none" });
  });

  test("fault-bundle discriminator and permissible fault fail closed", async () => {
    const both = await buildFixture(buyerDid, signBuyer);
    both.bundle.faultBundleVersion = "1";
    expect((await verifyBundleCore("ref", depsFor(both))).reason).toMatch(/not an attestation bundle/i);

    const invalid = await buildFixture(buyerDid, signBuyer);
    delete invalid.bundle.bundleVersion;
    invalid.bundle.faultBundleVersion = "1";
    invalid.bundle.faultedParty = "buyer";
    await resignFixture(invalid, [
      { party: buyerDid, sign: signBuyer },
      { party: sellerDid, sign: signSeller },
    ]);
    const result = await verifyBundleCore("ref", depsFor(invalid));
    expect(result.ok).toBe(false);
    expect(result.reason).toMatch(/faultedParty/);
  });

  test("legacy-domain signatures cannot replay as fault-bundle signatures", async () => {
    const fx = await buildFixture(buyerDid, signBuyer);
    delete fx.bundle.bundleVersion;
    fx.bundle.faultBundleVersion = "1";
    fx.bundle.faultedParty = "none";
    const scope = { ...fx.bundle };
    delete scope.signatures;
    delete scope.anchoredByRole;
    const legacyMessage = signedBytes(ARTIFACT_SEPARATORS.AttestationBundle, contentHash(scope));
    fx.bundle.signatures = [
      { party: buyerDid, algorithm: "ed25519", value: Buffer.from(await signBuyer(legacyMessage)).toString("base64url") },
      { party: sellerDid, algorithm: "ed25519", value: Buffer.from(await signSeller(legacyMessage)).toString("base64url") },
    ];
    const result = await verifyBundleCore("ref", depsFor(fx));
    expect(result.ok).toBe(false);
    expect(result.signatures.every((entry) => entry.verdict === "invalid")).toBe(true);
  });

  test("tampered bundle body => signature invalid, not ok", async () => {
    const fx = await buildFixture(buyerDid, signBuyer);
    fx.bundle.outcome = "failed-substrate"; // mutate a signed-scope field after signing
    const res = await verifyBundleCore("ref", depsFor(fx));
    expect(res.ok).toBe(false);
    expect(res.reason).toMatch(/signature/);
    expect(res.signatures[0]?.verdict).toBe("invalid");
  });

  test("unresolvable signer => unverified, not ok (never falsely valid)", async () => {
    const fx = await buildFixture(buyerDid, signBuyer);
    const res = await verifyBundleCore("ref", depsFor(fx, { resolve: () => null }));
    expect(res.ok).toBe(false);
    expect(res.fullyVerified).toBe(false);
    expect(res.signatures[0]?.verdict).toBe("unverified");
  });

  test("malformed signer key => error, not a false-negative invalid (§10.4.1)", async () => {
    const fx = await buildFixture(buyerDid, signBuyer);
    const res = await verifyBundleCore(
      "ref",
      depsFor(fx, { resolve: () => new Uint8Array(16) }),
    );
    expect(res.ok).toBe(false);
    expect(res.reason).toMatch(/malformed/);
    expect(res.signatures[0]?.verdict).toBe("error");
  });

  test("tampered referenced artifact => hash-mismatch, not ok", async () => {
    const fx = await buildFixture(buyerDid, signBuyer);
    // The signed evidence the bundle points at is altered after the fact: its
    // content hash no longer matches the ref, even though the bundle signature
    // is still valid. Tamper a benign field (observedAt) so the artifact stays a
    // structurally-valid SettlementEvidence and the mismatch surfaces as a
    // hash-mismatch — NOT invalid-shape (flipping outcome→failure would also
    // strip the required finality and trip the shape check first, §9.7).
    fx.evidence.observedAt = 1780000000001;
    const res = await verifyBundleCore("ref", depsFor(fx));
    expect(res.signatures[0]?.verdict).toBe("valid");
    expect(res.ok).toBe(false);
    expect(res.reason).toMatch(/referenced artifact/);
    const ev = res.refs.find((r) => r.kind === "dacs-4-evidence");
    expect(ev?.verdict).toBe("hash-mismatch");
  });

  test("hash-matched agreements must preserve bundle job and party bindings", async () => {
    for (const variant of ["job", "buyer-claim", "seller-bundle"] as const) {
      const fx = await buildFixture(buyerDid, signBuyer);
      const parties = fx.agreement.parties as Array<Record<string, unknown>>;
      let agreementSigners = [
        { party: buyerDid, sign: signBuyer },
        { party: sellerDid, sign: signSeller },
      ];
      if (variant === "job") {
        fx.agreement.jobId = OTHER_JOB_ID;
      } else if (variant === "buyer-claim") {
        const substituteSeed = Uint8Array.from(Buffer.alloc(32, 11));
        const substitute = didFor(substituteSeed);
        parties[0]!.primaryClaim = substitute;
        agreementSigners = [
          { party: substitute, sign: signerFor(substituteSeed) },
          { party: sellerDid, sign: signSeller },
        ];
      } else {
        parties[1]!.bundleHash = h("e");
      }
      await resignAgreement(fx, agreementSigners);
      (
        fx.bundle.agreementRef as {
          contentHash: string;
        }
      ).contentHash = contentHash(fx.agreement);
      await resignFixture(fx, [
        { party: buyerDid, sign: signBuyer },
        { party: sellerDid, sign: signSeller },
      ]);

      const result = await verifyBundleCore("ref", depsFor(fx));
      expect(result.ok, variant).toBe(false);
      expect(
        result.refs.find((ref) => ref.kind === "dacs-3-agreement")?.verdict,
        variant,
      ).toBe("incoherent");
      expect(result.reason, variant).toMatch(
        /agreement.*incoherent|missing required signature/i,
      );
    }
  });

  test("rejects accessor-backed resolver results without invoking getters", async () => {
    const fx = await buildFixture(buyerDid, signBuyer);
    const liveAgreement = structuredClone(fx.agreement);
    let reads = 0;
    Object.defineProperty(liveAgreement, "jobId", {
      enumerable: true,
      get: () => {
        reads += 1;
        return JOB_ID;
      },
    });
    const result = await verifyBundleCore(
      "ref",
      depsFor(fx, {
        resolveAttestationRef: async (ref) =>
          ref.anchor.locator === "agreement-j1"
            ? liveAgreement
            : ref.anchor.locator === "settlement-j1"
              ? fx.evidence
              : null,
      }),
    );
    expect(result.ok).toBe(false);
    expect(
      result.refs.find((ref) => ref.kind === "dacs-3-agreement")?.verdict,
    ).toBe("invalid-shape");
    expect(reads).toBe(0);
  });

  test("owns callback results, captures deps, and isolates resolver/verifier inputs", async () => {
    const fx = await buildFixture(buyerDid, signBuyer);
    const deps = depsFor(fx);
    let firstKeyResolution = true;

    deps.resolveAttestationRef = async (ref, _jobId, parties) => {
      const locator = ref.anchor.locator;
      (ref as { contentHash: string }).contentHash = h("0");
      (parties[0] as { primaryClaim: string }).primaryClaim =
        "did:demos:agent:callback-mutation";
      if (locator === "agreement-j1") return fx.agreement;
      if (locator === "settlement-j1") {
        (
          fx.agreement.listingRef as {
            contentHash: string;
          }
        ).contentHash = h("f");
        return fx.evidence;
      }
      return null;
    };
    deps.resolvePublicKey = async (did) => {
      if (firstKeyResolution) {
        firstKeyResolution = false;
        const signatures = fx.bundle.signatures as Array<
          Record<string, unknown>
        >;
        signatures[1]!.value = Buffer.alloc(64).toString("base64url");
      }
      return resolveFromDid(did);
    };
    deps.verify = (bytes, signature, publicKey) => {
      const result = verify(bytes, signature, publicKey);
      bytes.fill(0);
      signature.fill(0);
      publicKey.fill(0);
      return result;
    };
    const capturedRead = deps.readArtifact;
    deps.readArtifact = async function (ref) {
      expect(this).toBe(deps);
      deps.resolveAttestationRef = async () => null;
      deps.resolvePublicKey = async () => null;
      deps.verify = () => false;
      return capturedRead(ref);
    };

    const result = await verifyBundleCore("ref", deps);
    expect(result.ok).toBe(true);
    expect(result.signatures.every(({ verdict }) => verdict === "valid")).toBe(
      true,
    );
    expect(result.refs.every(({ verdict }) => verdict === "ok")).toBe(true);
  });

  test("rejects accessor and Proxy dependency bags before reading artifacts", async () => {
    const fx = await buildFixture(buyerDid, signBuyer);
    const deps = depsFor(fx);
    let getterReads = 0;
    let artifactReads = 0;
    const originalRead = deps.readArtifact;
    deps.readArtifact = async (ref) => {
      artifactReads += 1;
      return originalRead(ref);
    };
    Object.defineProperty(deps, "resolvePublicKey", {
      enumerable: true,
      configurable: true,
      get: () => {
        getterReads += 1;
        fx.bundle.jobId = OTHER_JOB_ID;
        return async () => null;
      },
    });
    await expect(verifyBundleCore("ref", deps)).rejects.toThrow(
      /resolvePublicKey dependency must be an enumerable data property/,
    );
    expect(getterReads).toBe(0);
    expect(artifactReads).toBe(0);
    expect(fx.bundle.jobId).toBe(JOB_ID);

    const proxyDeps = new Proxy(depsFor(fx), {
      get() {
        throw new Error("Proxy trap must not run");
      },
    });
    await expect(verifyBundleCore("ref", proxyDeps)).rejects.toThrow(
      /plain data object/,
    );

    const callbackProxyDeps = depsFor(fx);
    callbackProxyDeps.readArtifact = new Proxy(
      callbackProxyDeps.readArtifact,
      {},
    );
    await expect(
      verifyBundleCore("ref", callbackProxyDeps),
    ).rejects.toThrow(/readArtifact dependency must be a non-Proxy function/);
  });

  test.each(["fail", "error", "indeterminate"] as const)(
    "optional verifyEvidence: %s fails closed and receives the signed record",
    async (decision) => {
      const fx = await buildFixture(buyerDid, signBuyer);
      const res = await verifyBundleCore(
        "ref",
        depsFor(fx, {
          verifyEvidence: async (evidence) => {
            expect(evidence.signature).toEqual(fx.evidence.signature);
            return { decision, authorizedSigner: buyerDid };
          },
        }),
      );
      expect(res.signatures[0]?.verdict).toBe("valid");
      expect(res.ok).toBe(false);
      const ev = res.refs.find((r) => r.kind === "dacs-4-evidence");
      expect(ev?.verdict).toBe("invalid-evidence");
      expect(res.reason).toMatch(/invalid-evidence/);
    },
  );

  test("optional verifyEvidence: a passing evidence keeps the bundle ok", async () => {
    const fx = await buildFixture(buyerDid, signBuyer);
    const res = await verifyBundleCore(
      "ref",
      depsFor(fx, {
        verifyEvidence: async () => ({
          decision: "pass",
          authorizedSigner: buyerDid,
        }),
      }),
    );
    expect(res.ok).toBe(true);
    expect(res.refs.every((r) => r.verdict === "ok")).toBe(true);
  });

  test("pay-alternative fails closed before SettlementEvidence interpretation without APR-7", async () => {
    const fx = await buildFixture(buyerDid, signBuyer);
    await convertToAlternativePaymentFixture(fx);
    let evidenceCalls = 0;
    const res = await verifyBundleCore(
      "ref",
      depsFor(fx, {
        verifyEvidence: async () => {
          evidenceCalls += 1;
          return { decision: "pass", authorizedSigner: buyerDid };
        },
      }),
    );
    expect(res.ok).toBe(false);
    expect(res.reason).toMatch(/projection verifier unavailable/);
    expect(evidenceCalls).toBe(0);
    expect(res.refs).toContainEqual({
      kind: "dacs-4-alternative-projection",
      id: JOB_ID,
      verdict: "unresolved",
    });
  });

  test("pay-alternative runs APR-7 on exact signed artifacts before evidence", async () => {
    const fx = await buildFixture(buyerDid, signBuyer);
    await convertToAlternativePaymentFixture(fx);
    const order: string[] = [];
    const res = await verifyBundleCore(
      "ref",
      depsFor(fx, {
        verifyAlternativePaymentProjection: async (input) => {
          order.push("apr");
          expect(input.listing).toEqual(fx.listing);
          expect(input.agreement).toEqual(fx.agreement);
          expect(input.bundle).toEqual(fx.bundle);
          return { decision: "pass" };
        },
        verifyEvidence: async () => {
          order.push("evidence");
          return { decision: "pass", authorizedSigner: buyerDid };
        },
      }),
    );
    expect(res.ok).toBe(true);
    expect(order).toEqual(["apr", "evidence"]);
  });

  test("missing referenced artifact => not ok", async () => {
    const fx = await buildFixture(buyerDid, signBuyer);
    const res = await verifyBundleCore(
      "ref",
      depsFor(fx, { resolveAttestationRef: async () => null }),
    );
    expect(res.ok).toBe(false);
    const agr = res.refs.find((r) => r.kind === "dacs-3-agreement");
    expect(agr?.verdict).toBe("missing");
  });

  test("missing listing (resolves via the agreement chain) => not ok", async () => {
    const fx = await buildFixture(buyerDid, signBuyer);
    const res = await verifyBundleCore("ref", depsFor(fx, { listing: null }));
    expect(res.ok).toBe(false);
    const lst = res.refs.find((r) => r.kind === "dacs-1-listing");
    expect(lst?.verdict).toBe("missing");
  });

  test("no resolver => refs unresolved, cannot be ok", async () => {
    const fx = await buildFixture(buyerDid, signBuyer);
    const res = await verifyBundleCore("ref", {
      readArtifact: async () => fx.bundle,
      resolvePublicKey: async (did) => resolveFromDid(did),
      verify,
    });
    expect(res.ok).toBe(false);
    expect(res.refs.every((r) => r.verdict === "unresolved")).toBe(true);
  });

  test("normative pre-commit abort resolves its exact ListingPin directly", async () => {
    const fx = await buildFixture(buyerDid, signBuyer);
    delete fx.bundle.agreementRef;
    fx.bundle.outcome = "aborted-by-other";
    fx.bundle.settlementEvidence = [];
    const scope = { ...fx.bundle };
    delete scope["signatures"];
    delete scope["anchoredByRole"];
    const sig = await signBuyer(
      signedBytes(ARTIFACT_SEPARATORS.AttestationBundle, contentHash(scope)),
    );
    fx.bundle.signatures = [
      { party: buyerDid, algorithm: "ed25519", value: Buffer.from(sig).toString("base64url") },
    ];

    const seen: Array<{
      listingRef: unknown;
      parties: unknown;
    }> = [];
    const expectedListingRef = structuredClone(fx.bundle.listingRef);
    const expectedParties = structuredClone(fx.bundle.parties);
    const res = await verifyBundleCore(
      "ref",
      depsFor(fx, {
        resolveListingRef: async (listingRef, parties) => {
          seen.push({
            listingRef: structuredClone(listingRef),
            parties: structuredClone(parties),
          });
          (listingRef as { contentHash: string }).contentHash = h("0");
          (parties[0] as { primaryClaim: string }).primaryClaim =
            "did:demos:agent:callback-mutation";
          return fx.listing;
        },
      }),
    );
    expect(res.ok).toBe(true);
    expect(res.refs.find((r) => r.kind === "dacs-1-listing")?.verdict).toBe("ok");
    expect(seen).toEqual([
      { listingRef: expectedListingRef, parties: expectedParties },
    ]);
    expect(res.bundle?.listingRef).toEqual(expectedListingRef);
    expect(res.bundle?.parties).toEqual(expectedParties);

    const depsWithoutListingResolver = depsFor(fx);
    delete depsWithoutListingResolver.resolveListingRef;
    const withoutNormativeResolver = await verifyBundleCore(
      "ref",
      depsWithoutListingResolver,
    );
    expect(
      withoutNormativeResolver.refs.find(
        (ref) => ref.kind === "dacs-1-listing",
      )?.verdict,
    ).toBe("unresolved");
    expect(withoutNormativeResolver.ok).toBe(false);
  });

  test("completed or post-commit bundle without agreementRef fails verification", async () => {
    const fx = await buildFixture(buyerDid, signBuyer);
    delete fx.bundle.agreementRef;
    await resignFixture(fx, [
      { party: buyerDid, sign: signBuyer },
      { party: sellerDid, sign: signSeller },
    ]);

    const res = await verifyBundleCore("ref", depsFor(fx));
    expect(res.ok).toBe(false);
    expect(res.refs.find((r) => r.kind === "dacs-3-agreement")?.verdict).toBe("missing");
  });

  test("single-signed completed bundle fails even when refs resolve", async () => {
    const fx = await buildFixture(buyerDid, signBuyer);
    await resignFixture(fx, [{ party: buyerDid, sign: signBuyer }]);
    const res = await verifyBundleCore("ref", depsFor(fx));
    expect(res.ok).toBe(false);
    expect(res.fullyVerified).toBe(false);
    expect(res.reason).toMatch(/missing required signature/i);
  });

  test("completed bundle that omits the seller party fails even when refs resolve", async () => {
    const fx = await buildFixture(buyerDid, signBuyer);
    fx.bundle.parties = (fx.bundle.parties as Array<{ role: string }>).filter((party) => party.role !== "seller");
    await resignFixture(fx, [{ party: buyerDid, sign: signBuyer }]);
    const res = await verifyBundleCore("ref", depsFor(fx));
    expect(res.ok).toBe(false);
    expect(res.reason).toContain(sellerDid);
  });

  test("completed bundle cannot satisfy seller signature by spoofing the seller party claim", async () => {
    const fx = await buildFixture(buyerDid, signBuyer);
    fx.bundle.parties = (fx.bundle.parties as Array<Record<string, unknown>>).map((party) =>
      party.role === "seller" ? { ...party, primaryClaim: buyerDid } : party,
    );
    await resignFixture(fx, [{ party: buyerDid, sign: signBuyer }]);
    const res = await verifyBundleCore("ref", depsFor(fx));
    expect(res.ok).toBe(false);
    expect(res.reason).toMatch(/duplicate role/);
  });

  test("outsider-signed abort is rejected even when its signature is cryptographically valid", async () => {
    const outsiderSeed = Uint8Array.from(Buffer.alloc(32, 77));
    const outsiderDid = didFor(outsiderSeed);
    const fx = await buildFixture(buyerDid, signBuyer);
    delete fx.bundle.agreementRef;
    fx.bundle.outcome = "aborted-by-other";
    fx.bundle.settlementEvidence = [];
    await resignFixture(fx, [
      { party: outsiderDid, sign: signerFor(outsiderSeed) },
    ]);
    const result = await verifyBundleCore("ref", depsFor(fx));
    expect(result.ok).toBe(false);
    expect(result.fullyVerified).toBe(false);
    expect(result.signatures).toEqual([
      { party: outsiderDid, verdict: "invalid" },
    ]);
  });

  test("single-signed abort must be signed by the party named by anchoredByRole", async () => {
    const fx = await buildFixture(buyerDid, signBuyer);
    delete fx.bundle.agreementRef;
    fx.bundle.outcome = "aborted-by-other";
    fx.bundle.settlementEvidence = [];
    await resignFixture(fx, [{ party: sellerDid, sign: signSeller }]);
    const result = await verifyBundleCore("ref", depsFor(fx));
    expect(result.ok).toBe(false);
    expect(result.reason).toContain(buyerDid);
  });

  test("multi-signed abort still requires the full signer set", async () => {
    const orchestratorSeed = Uint8Array.from(Buffer.alloc(32, 78));
    const orchestratorDid = didFor(orchestratorSeed);
    const fx = await buildFixture(buyerDid, signBuyer);
    fx.bundle.outcome = "aborted-by-other";
    (fx.bundle.parties as Array<Record<string, unknown>>).push({
      role: "orchestrator",
      bundleHash: h("e"),
      primaryClaim: orchestratorDid,
    });
    await resignFixture(fx, [
      { party: buyerDid, sign: signBuyer },
      { party: sellerDid, sign: signSeller },
    ]);
    const result = await verifyBundleCore("ref", depsFor(fx));
    expect(result.ok).toBe(false);
    expect(result.reason).toContain(orchestratorDid);
  });

  test("unknown bundle outcomes fail closed", async () => {
    const fx = await buildFixture(buyerDid, signBuyer);
    fx.bundle.outcome = "failed";
    await resignFixture(fx, [{ party: buyerDid, sign: signBuyer }]);
    const res = await verifyBundleCore("ref", depsFor(fx));
    expect(res.ok).toBe(false);
    expect(res.reason).toMatch(/not an attestation bundle/i);
  });

  test("pre-commit phase names do not trigger the agreementRef requirement", async () => {
    const fx = await buildFixture(buyerDid, signBuyer);
    delete fx.bundle.agreementRef;
    fx.bundle.outcome = "aborted-by-other";
    fx.bundle.settlementEvidence = [];
    fx.bundle.phaseSummary = [
      { index: 0, kind: "vet-credentials", outcome: "ok" },
    ];
    await resignFixture(fx, [
      { party: buyerDid, sign: signBuyer },
      { party: sellerDid, sign: signSeller },
    ]);

    const res = await verifyBundleCore("ref", depsFor(fx));
    expect(res.ok).toBe(true);
  });

  test("amendment and rating refs must resolve and hash-match", async () => {
    const fx = await buildFixture(buyerDid, signBuyer);
    const amendmentScope = {
      amendmentVersion: "1",
      jobId: JOB_ID,
      amendsEvidenceRef: (fx.bundle.settlementEvidence as unknown[])[0],
      amendmentType: "refund",
      refundAmount: { amount: "1000000", currency: "USDC" },
      refundTxRefs: [],
      reason: "refund",
      observedAt: 1780000000001,
    };
    const amendment = {
      ...amendmentScope,
      signature: await componentSignature(
        amendmentScope,
        "dacs-amendment:v1:",
        sellerDid,
        signSeller,
      ),
    };
    const ratingScope = {
      ratingVersion: "1",
      jobId: JOB_ID,
      rater: buyerDid,
      target: sellerDid,
      targetRole: "seller",
      value: 5,
      ratedAt: 1780000000002,
    };
    const rating = {
      ...ratingScope,
      signature: await componentSignature(
        ratingScope,
        "dacs-rating:v1:",
        buyerDid,
        signBuyer,
      ),
    };
    fx.bundle.amendments = [
      {
        anchor: { kind: "storage-program", locator: "amendment-j1" },
        contentHash: contentHash(amendment),
      },
    ];
    fx.bundle.ratingRefs = [
      {
        anchor: { kind: "storage-program", locator: "rating-j1" },
        contentHash: contentHash(rating),
      },
    ];
    await resignFixture(fx, [
      { party: buyerDid, sign: signBuyer },
      { party: sellerDid, sign: signSeller },
    ]);

    const ok = await verifyBundleCore(
      "ref",
      depsFor(fx, {
        resolveAttestationRef: async (ref) =>
          ref.anchor.locator === "agreement-j1"
            ? fx.agreement
            : ref.anchor.locator === "settlement-j1"
              ? fx.evidence
              : ref.anchor.locator === "amendment-j1"
                ? amendment
                : ref.anchor.locator === "rating-j1"
                  ? rating
                  : null,
      }),
    );
    expect(ok.ok).toBe(true);

    const bad = await verifyBundleCore(
      "ref",
      depsFor(fx, {
        resolveAttestationRef: async (ref) =>
          ref.anchor.locator === "agreement-j1"
            ? fx.agreement
            : ref.anchor.locator === "settlement-j1"
              ? fx.evidence
              : ref.anchor.locator === "amendment-j1"
                ? { ...amendment, reason: "tampered" }
                : ref.anchor.locator === "rating-j1"
                  ? rating
                  : null,
      }),
    );
    expect(bad.ok).toBe(false);
    expect(bad.refs.find((r) => r.kind === "dacs-4-amendment")?.verdict).toBe(
      "hash-mismatch",
    );

    const outsiderSeed = Uint8Array.from(Buffer.alloc(32, 11));
    const outsider = didFor(outsiderSeed);
    const outsiderRatingScope = { ...ratingScope, rater: outsider };
    const outsiderRating = {
      ...outsiderRatingScope,
      signature: await componentSignature(
        outsiderRatingScope,
        "dacs-rating:v1:",
        outsider,
        signerFor(outsiderSeed),
      ),
    };
    (fx.bundle.ratingRefs as Array<{ contentHash: string }>)[0]!.contentHash =
      contentHash(outsiderRating);
    await resignFixture(fx, [
      { party: buyerDid, sign: signBuyer },
      { party: sellerDid, sign: signSeller },
    ]);
    const outsiderResult = await verifyBundleCore(
      "ref",
      depsFor(fx, {
        resolveAttestationRef: async (ref) =>
          ref.anchor.locator === "agreement-j1"
            ? fx.agreement
            : ref.anchor.locator === "settlement-j1"
              ? fx.evidence
              : ref.anchor.locator === "amendment-j1"
                ? amendment
                : ref.anchor.locator === "rating-j1"
                  ? outsiderRating
                  : null,
      }),
    );
    expect(
      outsiderResult.refs.find((ref) => ref.kind === "dacs-5-rating"),
    ).toMatchObject({ verdict: "invalid-binding" });
  });

  test("ref that isn't a bundle => rejected", async () => {
    const res = await verifyBundleCore("ref", {
      readArtifact: async () => ({ not: "a bundle" }),
      resolvePublicKey: async () => null,
      verify,
    });
    expect(res.ok).toBe(false);
    expect(res.reason).toMatch(/not an attestation bundle/);
  });

  test("passes the exact ref and bundle parties to resolution for owner binding (#70)", async () => {
    const fx = await buildFixture(buyerDid, signBuyer);
    const seen: Array<readonly unknown[]> = [];
    const res = await verifyBundleCore(
      "ref",
      depsFor(fx, {
        resolveAttestationRef: async (ref, jobId, parties) => {
          seen.push([ref, jobId, parties]);
          return ref.anchor.locator === "agreement-j1"
            ? fx.agreement
            : ref.anchor.locator === "settlement-j1"
              ? fx.evidence
              : null;
        },
      }),
    );
    expect(res.ok).toBe(true);
    expect(seen.length).toBeGreaterThan(0);
    for (const [, , parties] of seen) {
      expect(parties).toEqual(fx.bundle.parties);
    }
  });
});

describe("verifyBundleCore refuses old shapes", () => {
  const oldShapeRef = (kind: string) => ({
    kind,
    id: `old-${kind}`,
    contentHash: h("a"),
  });

  /**
   * A bundle with the current top-level fields (`anchoredByRole`, buyer and
   * seller parties) and no references, signed by the buyer. Its Listing is the
   * old reduced shape, which is what an old-shape reader would accept.
   */
  async function buildAbortBundle(edit: (body: Record<string, unknown>) => void) {
    const { listing, bundle } = await buildOldFlatShapeAbortFixture();
    const { signatures: _signatures, ...body } = bundle;
    body.anchoredByRole = "buyer";
    edit(body);
    const scope = { ...body };
    delete scope.anchoredByRole;
    const signature = await signBuyer(
      signedBytes(ARTIFACT_SEPARATORS.AttestationBundle, contentHash(scope)),
    );
    return {
      listing,
      bundle: {
        ...body,
        signatures: [
          {
            party: buyerDid,
            algorithm: "ed25519",
            value: Buffer.from(signature).toString("base64url"),
          },
        ],
      },
    };
  }

  const refused = (result: Awaited<ReturnType<typeof verifyBundleCore>>) => {
    expect(result.reason).toBe("not an attestation bundle");
    expect(result.ok).toBe(false);
    expect(result.fullyVerified).toBe(false);
    expect(result.refs).toEqual([]);
    expect(result.signatures).toEqual([]);
    expect(result.bundle).toBeUndefined();
  };

  test("refuses an old-shape bundle and never calls a resolver", async () => {
    const fx = await buildOldFlatShapeAbortFixture();
    const calls = { resolveRef: 0, resolveListingRef: 0, resolveAttestationRef: 0 };
    const deps = {
      readArtifact: async () => fx.bundle,
      resolveAttestationRef: async () => {
        calls.resolveAttestationRef += 1;
        return null;
      },
      resolveListingRef: async () => {
        calls.resolveListingRef += 1;
        return fx.listing;
      },
      resolveRef: async (kind: string) => {
        calls.resolveRef += 1;
        return kind === "dacs-1-listing" ? fx.listing : null;
      },
      resolvePublicKey: async (did: string) => resolveFromDid(did),
      verify,
    };
    refused(await verifyBundleCore("legacy-bundle", deps));
    expect(calls).toEqual({
      resolveRef: 0,
      resolveListingRef: 0,
      resolveAttestationRef: 0,
    });
  });

  test("refuses an old-shape bundle whose old-shape agreement resolves to an old-shape agreement", async () => {
    const { listing } = await buildArtifacts();
    const agreement = {
      jobId: JOB_ID,
      pattern: "negotiate-fixed-price",
      buyer: buyerDid,
      seller: sellerDid,
      listingRef: LISTING_ADDR,
      dacsSdkListingPin: {
        listingId: listing.listingId,
        version: listing.listingVersion,
        contentHash: contentHash(listing),
      },
      price: { amount: "1", asset: "USDC", decimals: 6, rail: "x402:default" },
      delivery: { phase: "deliver-attested-payload", format: "application/json" },
      expiresAt: "2026-08-21T12:00:00.000Z",
    };
    const { bundle } = await buildAbortBundle((body) => {
      body.outcome = "completed";
      body.listingRef = {
        listingId: listing.listingId,
        version: listing.listingVersion,
        contentHash: contentHash(listing),
      };
      body.agreementRef = {
        kind: "dacs-3-agreement",
        id: "agreement-transitional",
        contentHash: contentHash(agreement),
      };
    });
    const deps = {
      readArtifact: async (ref: string) => (ref === LISTING_ADDR ? listing : bundle),
      resolveRef: async (kind: string) =>
        kind === "dacs-3-agreement" ? agreement : null,
      resolvePublicKey: async (did: string) => resolveFromDid(did),
      verify,
    };
    refused(await verifyBundleCore("transitional-bundle", deps));
  });

  test.each([
    ["agreementRef", (body: Record<string, unknown>) => {
      body.agreementRef = oldShapeRef("dacs-3-agreement");
    }],
    ["settlementEvidence entry", (body: Record<string, unknown>) => {
      body.settlementEvidence = [oldShapeRef("dacs-4-evidence")];
    }],
    ["vetRecords entry", (body: Record<string, unknown>) => {
      body.vetRecords = [oldShapeRef("dacs-2-verifyresult")];
    }],
    ["phaseSummary attestationRef", (body: Record<string, unknown>) => {
      body.phaseSummary = [{
        index: 0,
        kind: "vet-credentials",
        outcome: "ok",
        attestationRef: oldShapeRef("dacs-2-verifyresult"),
      }];
    }],
  ])("refuses a current-shaped bundle that carries an old-shape %s", async (_site, edit) => {
    const { listing, bundle } = await buildAbortBundle(edit);
    const deps = {
      readArtifact: async () => bundle,
      resolveListingRef: async () => listing,
      resolveRef: async (kind: string) =>
        kind === "dacs-1-listing" ? listing : null,
      resolvePublicKey: async (did: string) => resolveFromDid(did),
      verify,
    };
    refused(await verifyBundleCore("mixed-bundle", deps));
  });

  test("refuses a current bundle whose Listing carries an old-shape raw-hex signature", async () => {
    const fx = await buildFixture(buyerDid, signBuyer);
    const { signature: _signature, ...currentScope } = fx.listing;
    const hybridScope = { ...currentScope, ...buildOldFlatShapeListing() };
    const hybridListing = {
      ...hybridScope,
      signature: Buffer.from(
        await signSeller(
          signedBytes(ARTIFACT_SEPARATORS.Listing, contentHash(hybridScope)),
        ),
      ).toString("hex"),
    };
    (fx.agreement.listingRef as { contentHash: string }).contentHash =
      contentHash(hybridScope);
    (fx.bundle.listingRef as { contentHash: string }).contentHash =
      contentHash(hybridScope);
    await resignAgreement(fx);
    (fx.bundle.agreementRef as { contentHash: string }).contentHash =
      contentHash(fx.agreement);
    await resignFixture(fx, [
      { party: buyerDid, sign: signBuyer },
      { party: sellerDid, sign: signSeller },
    ]);

    const result = await verifyBundleCore(
      "ref",
      depsFor(fx, { listing: hybridListing }),
    );
    expect(result.ok).toBe(false);
    expect(result.refs.find((ref) => ref.kind === "dacs-1-listing")).toMatchObject({
      verdict: "signature-malformed",
      signature: { verdict: "malformed" },
    });
  });

  test.each([false, true])("pinned Listing over the size limit with phaseOneWire=%s", async (active) => {
    const fx = await buildFixture(buyerDid, signBuyer);
    const scope: Record<string, unknown> = { ...fx.listing, futureOptionalMetadata: "x".repeat(16_384) };
    delete scope.signature;
    const listing = {
      ...scope,
      signature: await componentSignature(scope, ARTIFACT_SEPARATORS.Listing, sellerDid, signSeller),
    };
    (fx.agreement.listingRef as { contentHash: string }).contentHash = contentHash(listing);
    (fx.bundle.listingRef as { contentHash: string }).contentHash = contentHash(listing);
    await resignAgreement(fx);
    (fx.bundle.agreementRef as { contentHash: string }).contentHash = contentHash(fx.agreement);
    await resignFixture(fx, [{ party: buyerDid, sign: signBuyer }, { party: sellerDid, sign: signSeller }]);
    revision.phaseOneWire = active;
    const result = await verifyBundleCore("ref", depsFor(fx, { listing }));
    revision.phaseOneWire = false;
    // As in Phase 0: the reader of the signed Listing holds the size limit, not the check of a Listing that a signed record names.
    expect(result.refs.find((ref) => ref.kind === "dacs-1-listing")?.verdict).toBe("ok");
    expect(result.ok).toBe(true);
  });

  test("refuses a current bundle whose agreement ref resolves to an old-shape agreement", async () => {
    const fx = await buildFixture(buyerDid, signBuyer);
    const oldAgreement = {
      jobId: JOB_ID,
      pattern: "negotiate-fixed-price",
      buyer: buyerDid,
      seller: sellerDid,
      listingRef: LISTING_ADDR,
      price: { amount: "1", asset: "USDC", decimals: 6, rail: "x402:default" },
      delivery: { phase: "deliver-attested-payload", format: "application/json" },
      expiresAt: "2026-08-21T12:00:00.000Z",
    };
    (fx.bundle.agreementRef as { contentHash: string }).contentHash =
      contentHash(oldAgreement);
    await resignFixture(fx, [
      { party: buyerDid, sign: signBuyer },
      { party: sellerDid, sign: signSeller },
    ]);
    const result = await verifyBundleCore(
      "ref",
      depsFor(fx, {
        resolveAttestationRef: async (ref) =>
          ref.anchor.locator === "agreement-j1"
            ? oldAgreement
            : ref.anchor.locator === "settlement-j1"
              ? fx.evidence
              : null,
      }),
    );
    expect(
      result.refs.find((ref) => ref.kind === "dacs-3-agreement")?.verdict,
    ).toBe("invalid-shape");
    expect(result.ok).toBe(false);
  });

  test("refuses a current bundle whose evidence ref resolves to an old-shape evidence record", async () => {
    const fx = await buildFixture(buyerDid, signBuyer);
    const oldEvidence = {
      evidenceVersion: "1",
      jobId: JOB_ID,
      phase: "pay-x402",
      phaseIndex: 0,
      outcome: "success",
      paymentTxRefs: [{ rail: "x402", txHash: "0xabc", kind: "x402" }],
      paymentAmount: { amount: "1000000", currency: "USDC" },
      settlementFinality: {
        model: "provider-receipt",
        finalityObservedAt: 1780000000000,
      },
      observedAt: 1780000000000,
    };
    (fx.bundle.settlementEvidence as Array<{ contentHash: string }>)[0]!
      .contentHash = contentHash(oldEvidence);
    await resignFixture(fx, [
      { party: buyerDid, sign: signBuyer },
      { party: sellerDid, sign: signSeller },
    ]);
    const result = await verifyBundleCore(
      "ref",
      depsFor(fx, {
        resolveAttestationRef: async (ref) =>
          ref.anchor.locator === "agreement-j1"
            ? fx.agreement
            : ref.anchor.locator === "settlement-j1"
              ? oldEvidence
              : null,
      }),
    );
    expect(
      result.refs.find((ref) => ref.kind === "dacs-4-evidence")?.verdict,
    ).toBe("invalid-shape");
    expect(result.ok).toBe(false);
  });

  test("public verifyBundle refuses an old-shape bundle without resolving session anchor names", async () => {
    const fx = await buildOldFlatShapeAbortFixture();
    const readAnchor = vi.fn(async (address: string) =>
      address === "legacy-bundle" ? fx.bundle : fx.listing,
    );
    const resolveAnchorByName = vi.fn(async () => ({
      status: "present" as const,
      address: "legacy-bundle",
    }));
    const agent = buildAgent(
      { readAnchor, resolveAnchorByName } as never,
      { demosRpc: "mem" },
    );
    refused(await agent.verifyBundle("legacy-bundle"));
    expect(resolveAnchorByName).not.toHaveBeenCalled();
  });
});

describe("Agent PC-2 anchor receipt resolution (#316)", () => {
  const nativeEvidence = "stor-" + "e".repeat(40);
  // A name-index hit for the PC-2 program name. The SDK must never consult it.
  const squattedEvidence = "stor-" + "f".repeat(40);
  const thirdDid = didFor(Uint8Array.from(Buffer.alloc(32, 11)));
  type ReceiptCallback = NonNullable<AgentConfig["resolveAttestationAnchorReceipt"]>;
  type ReceiptInput = Parameters<ReceiptCallback>[0];
  const evidenceVerdict = (result: { refs: Array<{ kind: string; verdict: string }> }) =>
    result.refs.find((r) => r.kind === "dacs-4-evidence")?.verdict;

  async function fixture(locator = paymentEvidenceAddress(JOB_ID, "x402:default", 0)) {
    const fx = await buildFixture(buyerDid, signBuyer);
    // The seller orchestrates the pay phase: it signs the evidence and is the
    // SR-2 writer of its PC-2 anchor (DACS-5 SEB-3). anchoredByRole is not authority.
    const { signature: _signature, ...scope } = fx.evidence;
    fx.evidence = {
      ...scope,
      signature: await componentSignature(scope, ARTIFACT_SEPARATORS.SettlementEvidence,
        sellerDid, signSeller),
    };
    const ref = {
      anchor: { kind: "storage-program" as const, locator },
      contentHash: contentHash(fx.evidence),
      signer: sellerDid,
    };
    fx.bundle.settlementEvidence = [ref];
    fx.bundle.phaseSummary = [{ index: 0, kind: "pay-x402", outcome: "ok",
      txRefs: fx.evidence.paymentTxRefs, attestationRef: ref }];
    await resignFixture(fx, [{ party: buyerDid, sign: signBuyer },
      { party: sellerDid, sign: signSeller }]);
    return { fx, ref, locator };
  }

  /** Verified CORE §5.1 receipt for the honest seller-written anchor. */
  function receiptFor(ref: { anchor: { locator: string }; contentHash: string }): AnchorReceipt {
    return {
      receiptVersion: "1",
      substrate: "demos",
      finalityProfile: "demos-bft-confirmed-native-read",
      logicalAddress: ref.anchor.locator,
      nativeAddress: nativeEvidence,
      contentHash: ref.contentHash,
      transactionRef: { kind: "demos-storage-program", value: "0x" + "7".repeat(64) },
      writer: sellerDid,
      nonce: "3",
      state: "finalized",
      observationDisposition: "established",
      observedAt: 1780000000000,
      blockRef: { id: "0x" + "8".repeat(64), height: "12", timestamp: 1780000000000 },
      evidence: { kind: "demos-bft-write-proof-v1", value: "e30" },
    };
  }

  async function harness(options: {
    locator?: string;
    /** "honest" returns receiptFor(ref); a function derives the callback result. */
    receipt?: "honest" | ((honest: AnchorReceipt, input: ReceiptInput) => unknown);
    readNative?: () => Promise<Record<string, unknown> | null>;
    config?: Partial<AgentConfig>;
    tamper?: (fx: Fixture) => void;
  } = {}) {
    const { fx, ref, locator } = await fixture(options.locator);
    options.tamper?.(fx);
    const honest = receiptFor(ref);
    const sellerOwner = Buffer.from(resolveFromDid(sellerDid)!).toString("hex");
    const readAnchor = vi.fn(async (address: string) => {
      if (address === "bundle") return fx.bundle;
      if (address === "listing") return fx.listing;
      if (address === "agreement-j1") return fx.agreement;
      if (address === nativeEvidence) return options.readNative ? options.readNative() : fx.evidence;
      if (address === squattedEvidence) return fx.evidence;
      // Native references retain the existing direct-read path.
      if (address === "settlement-j1") return fx.evidence;
      return null;
    });
    const resolveAnchorByName = vi.fn(async (name: string, owner: string) => {
      if (name.startsWith("dacs1%3A") && owner === sellerOwner)
        return { status: "present" as const, address: "listing" };
      if (name.startsWith("dacs4"))
        return { status: "present" as const, address: squattedEvidence };
      return { status: "absent" as const };
    });
    const callback = options.receipt === undefined
      ? undefined
      : vi.fn((input: ReceiptInput) => options.receipt === "honest"
        ? honest
        : (options.receipt as (h: AnchorReceipt, i: ReceiptInput) => unknown)(
          structuredClone(honest), input));
    const config: AgentConfig = {
      demosRpc: "mem",
      ...(callback ? { resolveAttestationAnchorReceipt: callback as unknown as ReceiptCallback } : {}),
      resolveSettlementEvidenceContext: () => ({
        orchestrator: sellerDid,
        rail: { railId: "x402:default", railType: "x402", asset: "USDC",
          handler: "pay-x402", network: "eip155:84532" },
      }),
      ...options.config,
    };
    const agent = buildAgent({ readAnchor, resolveAnchorByName } as never, config);
    return { agent, config, fx, ref, locator, honest, callback, readAnchor,
      resolveAnchorByName, evidenceCalls: () => resolveAnchorByName.mock.calls.filter(
        ([name]) => name.startsWith("dacs4")) };
  }

  test("reads the exact native address of a verified receipt written by the orchestrator", async () => {
    const h = await harness({ receipt: "honest" });
    expect(await h.agent.verifyBundle("bundle")).toMatchObject({ ok: true, fullyVerified: true });
    expect(h.callback).toHaveBeenCalledExactlyOnceWith({ ref: h.ref, jobId: JOB_ID,
      parties: h.fx.bundle.parties, signal: expect.any(AbortSignal) });
    expect(h.readAnchor).toHaveBeenCalledWith(nativeEvidence);
    expect(h.readAnchor).not.toHaveBeenCalledWith(h.locator);
    expect(h.readAnchor).not.toHaveBeenCalledWith(squattedEvidence);
    // DEMOS-MAPPING A.2: storageProgramName is never a consumer resolution input.
    expect(h.evidenceCalls()).toHaveLength(0);
  });

  test.each([
    ["a bundle party that is not the orchestrator", buyerDid],
    ["an unrelated third party", thirdDid],
  ])("a receipt writer that is %s fails evidence verification", async (_label, writer) => {
    const h = await harness({ receipt: (honest) => ({ ...honest, writer }) });
    const result = await h.agent.verifyBundle("bundle");
    expect(result.ok).toBe(false);
    expect(result).not.toMatchObject({ ok: true, fullyVerified: true });
    expect(evidenceVerdict(result)).toBe("invalid-evidence");
    expect(h.readAnchor).toHaveBeenCalledWith(nativeEvidence);
    const reputation = await h.agent.getReputation(sellerDid, ["bundle"]);
    expect(reputation.exclusions).toContainEqual(expect.objectContaining({
      code: "invalid-bundle", ref: "bundle" }));
  });

  // CORE §5.1 SR2-12: without a receipt callback the Agent has no carrier to
  // qualify. That is a missing capability, not established absence.
  test("absent callback is unresolved, not missing, without guessing", async () => {
    const h = await harness();
    const result = await h.agent.verifyBundle("bundle");
    expect(result.ok).toBe(false);
    expect(evidenceVerdict(result)).toBe("unresolved");
    expect(h.readAnchor).not.toHaveBeenCalledWith(nativeEvidence);
    expect(h.readAnchor).not.toHaveBeenCalledWith(squattedEvidence);
    expect(h.readAnchor).not.toHaveBeenCalledWith(h.locator);
    expect(h.evidenceCalls()).toHaveLength(0);
    const reputation = await h.agent.getReputation(sellerDid, ["bundle"]);
    expect(reputation.exclusions).toContainEqual(expect.objectContaining({
      code: "invalid-bundle", ref: "bundle",
      reason: expect.stringMatching(/dacs-4-evidence\/dacs4:payment:.* unresolved$/) }));
  });

  // DEMOS-MAPPING: a Demos not-found read is indeterminate. A lagging node can
  // answer not-found for a write the host verified finalized elsewhere.
  test("a not-found read at the receipt's native address is unresolved, not missing", async () => {
    const h = await harness({ receipt: "honest", readNative: async () => null });
    const result = await h.agent.verifyBundle("bundle");
    expect(result.ok).toBe(false);
    expect(result).not.toMatchObject({ ok: true, fullyVerified: true });
    expect(evidenceVerdict(result)).toBe("unresolved");
    expect(h.readAnchor).toHaveBeenCalledWith(nativeEvidence);
    expect(h.readAnchor).not.toHaveBeenCalledWith(squattedEvidence);
    expect(h.readAnchor).not.toHaveBeenCalledWith(h.locator);
    expect(h.evidenceCalls()).toHaveLength(0);
    const reputation = await h.agent.getReputation(sellerDid, ["bundle"]);
    expect(reputation.exclusions).toContainEqual(expect.objectContaining({
      code: "invalid-bundle", ref: "bundle",
      reason: expect.stringMatching(/dacs-4-evidence\/dacs4:payment:.* unresolved$/) }));
  });

  // CORE §5.1 SR2-12: with no qualifying carrier the resolution result is
  // indeterminate, never authoritative absence.
  test.each([
    ["no receipt", (): null => null],
    ["undefined result", (): undefined => undefined],
    ["callback throws", () => { throw new Error("unavailable"); }],
    ["callback rejects", () => Promise.reject(new Error("unavailable"))],
  ] as const)("%s is unresolved, not missing, without guessing", async (_label, receipt) => {
    const h = await harness({ receipt: receipt as never });
    const result = await h.agent.verifyBundle("bundle");
    expect(result.ok).toBe(false);
    expect(result).not.toMatchObject({ ok: true, fullyVerified: true });
    expect(evidenceVerdict(result)).toBe("unresolved");
    expect(h.readAnchor).not.toHaveBeenCalledWith(nativeEvidence);
    expect(h.readAnchor).not.toHaveBeenCalledWith(squattedEvidence);
    expect(h.readAnchor).not.toHaveBeenCalledWith(h.locator);
    expect(h.evidenceCalls()).toHaveLength(0);
    const reputation = await h.agent.getReputation(sellerDid, ["bundle"]);
    expect(reputation.exclusions).toContainEqual(expect.objectContaining({
      code: "invalid-bundle", ref: "bundle",
      reason: expect.stringMatching(/dacs-4-evidence\/dacs4:payment:.* unresolved$/) }));
  });

  // A host that has proved a delivered receipt invalid, e.g. forged, reports
  // that permanently.
  test.each([
    ["throws", () => { throw new AttestationRefRejection("fail", "forged receipt"); }],
    ["rejects with", () => Promise.reject(new AttestationRefRejection("fail", "forged receipt"))],
  ] as const)("a callback that %s AttestationRefRejection(\"fail\") is invalid-binding and never read", async (_label, receipt) => {
    const h = await harness({ receipt: receipt as never });
    const result = await h.agent.verifyBundle("bundle");
    expect(result.ok).toBe(false);
    expect(evidenceVerdict(result)).toBe("invalid-binding");
    expect(h.readAnchor).not.toHaveBeenCalledWith(nativeEvidence);
    expect(h.readAnchor).not.toHaveBeenCalledWith(h.locator);
    expect(h.evidenceCalls()).toHaveLength(0);
    const reputation = await h.agent.getReputation(sellerDid, ["bundle"]);
    expect(reputation.exclusions).toContainEqual(expect.objectContaining({
      code: "invalid-bundle", ref: "bundle",
      reason: expect.stringMatching(/dacs-4-evidence\/dacs4:payment:.* invalid-binding$/) }));
  });

  // Only a deliberate "fail" is permanent; any other throw stays retryable.
  test.each([
    ["AttestationRefRejection(\"error\")", () => new AttestationRefRejection("error", "x")],
    ["AttestationRefRejection(\"indeterminate\")",
      () => new AttestationRefRejection("indeterminate", "x")],
    ["a DacsError", () => new DacsError("x")],
    ["a SubstrateError", () => new SubstrateError("rpc unavailable")],
    ["a look-alike with disposition \"fail\"",
      () => Object.assign(new Error("x"), { name: "AttestationRefRejection", disposition: "fail" })],
  ] as const)("a callback that throws %s is unresolved", async (_label, error) => {
    for (const receipt of [() => { throw error(); }, () => Promise.reject(error())]) {
      const h = await harness({ receipt: receipt as never });
      const result = await h.agent.verifyBundle("bundle");
      expect(result.ok).toBe(false);
      expect(evidenceVerdict(result)).toBe("unresolved");
      expect(h.readAnchor).not.toHaveBeenCalledWith(nativeEvidence);
    }
  });

  test.each<[string, (honest: AnchorReceipt) => unknown]>([
    ["a bare writer claim", () => buyerDid],
    ["an array", (honest) => [honest, honest]],
    ["an unknown member", (honest) => ({ ...honest, extra: true })],
    ["no transaction", ({ transactionRef: _t, ...rest }) => rest],
    ["no nonce", ({ nonce: _n, ...rest }) => rest],
    ["a non-canonical writer", (honest) => ({ ...honest, writer: sellerDid.toUpperCase() })],
    ["a non-ClaimRef writer", (honest) => ({ ...honest, writer: "seller" })],
    ["another substrate", (honest) => ({ ...honest, substrate: "ethereum" })],
    ...["not-a-number", "03", "-1", "+1", "1.0", "1e3", " 3", "0x3", "３",
      "9007199254740992",
    ].map((nonce): [string, (honest: AnchorReceipt) => unknown] => [
      `nonce ${JSON.stringify(nonce)}`, (honest) => ({ ...honest, nonce })]),
    ...["", " " + nativeEvidence, "stor-" + "e".repeat(39), "stor-" + "e".repeat(64),
      "stor-" + "E".repeat(40), "stor-" + "g".repeat(40), paymentEvidenceAddress(JOB_ID, "x402:default", 0),
    ].map((nativeAddress): [string, (honest: AnchorReceipt) => unknown] => [
      `native address ${JSON.stringify(nativeAddress)}`,
      (honest) => ({ ...honest, nativeAddress })]),
  ])("a malformed receipt (%s) is invalid-shape and never read", async (_label, receipt) => {
    const h = await harness({ receipt });
    const result = await h.agent.verifyBundle("bundle");
    expect(result.ok).toBe(false);
    expect(evidenceVerdict(result)).toBe("invalid-shape");
    expect(h.readAnchor).not.toHaveBeenCalledWith(nativeEvidence);
    expect(h.readAnchor).not.toHaveBeenCalledWith(h.locator);
    expect(h.evidenceCalls()).toHaveLength(0);
  });

  test.each([
    ["another phase index", { logicalAddress: paymentEvidenceAddress(JOB_ID, "x402:default", 1) }],
    ["the :resolved successor", { logicalAddress: paymentEvidenceAddress(JOB_ID, "x402:default", 0, true) }],
    ["another job", { logicalAddress: paymentEvidenceAddress(OTHER_JOB_ID, "x402:default", 0) }],
    ["another content hash", { contentHash: h("9") }],
  ])("a receipt for %s does not bind the ref and is invalid-binding", async (_label, overrides) => {
    const h = await harness({ receipt: (honest) => ({ ...honest, ...overrides }) });
    const result = await h.agent.verifyBundle("bundle");
    expect(result.ok).toBe(false);
    expect(evidenceVerdict(result)).toBe("invalid-binding");
    expect(h.readAnchor).not.toHaveBeenCalledWith(nativeEvidence);
  });

  describe("outcome-aware lifecycle gate (DACS-5 SEB-1 SR-2 lifecycle)", () => {
    // DACS-5 §10.3.1: the failed and aborted terminal outcome classes.
    const failedOrAborted = ["failed-perm", "failed-counterparty", "failed-substrate",
      "aborted-by-self", "aborted-by-other"] as const;
    const belowEveryGate: Array<[string, Partial<Record<keyof AnchorReceipt, unknown>>]> = [
      ["submitted", { state: "submitted", blockRef: undefined }],
      ["accepted", { state: "accepted", blockRef: undefined }],
      ["reorged", { state: "reorged" }],
      ["indeterminate over included", { state: "included",
        observationDisposition: "indeterminate", preservedReceiptHash: h("6") }],
      ["indeterminate over finalized", { observationDisposition: "indeterminate",
        preservedReceiptHash: h("6") }],
    ];

    async function withOutcome(
      receipt: (honest: AnchorReceipt) => unknown,
      outcome: string,
    ) {
      const h = await harness({ receipt });
      h.fx.bundle.outcome = outcome;
      await resignFixture(h.fx, [{ party: buyerDid, sign: signBuyer },
        { party: sellerDid, sign: signSeller }]);
      return h;
    }

    test.each(failedOrAborted)("outcome %s admits an established included receipt", async (outcome) => {
      const h = await withOutcome((honest) => ({ ...honest, state: "included" }), outcome);
      expect(await h.agent.verifyBundle("bundle")).toMatchObject({ ok: true, fullyVerified: true });
      expect(h.readAnchor).toHaveBeenCalledWith(nativeEvidence);
    });

    test.each(["completed", ...failedOrAborted] as const)(
      "outcome %s admits an established finalized receipt", async (outcome) => {
        const h = await withOutcome((honest) => honest, outcome);
        expect(await h.agent.verifyBundle("bundle")).toMatchObject({ ok: true, fullyVerified: true });
      });

    test.each([
      ["completed", "included", { state: "included" }] as const,
      ...(["completed", ...failedOrAborted] as const).flatMap((outcome) =>
        belowEveryGate.map(([state, overrides]) => [outcome, state, overrides] as const)),
    ])("outcome %s refuses receipt state %s as unresolved", async (outcome, _state, overrides) => {
      const h = await withOutcome(
        (honest) => JSON.parse(JSON.stringify({ ...honest, ...overrides })), outcome);
      const result = await h.agent.verifyBundle("bundle");
      expect(result.ok).toBe(false);
      expect(evidenceVerdict(result)).toBe("unresolved");
      expect(h.readAnchor).not.toHaveBeenCalledWith(nativeEvidence);
    });
  });

  test.each([
    [paymentEvidenceAddress(OTHER_JOB_ID, "x402:default", 0), "invalid-binding"],
    [`dacs4:payment:${JOB_ID}:x402%3adefault:0`, "invalid-shape"],
    [`dacs4:payment:${JOB_ID}:x402%3Adefault:00`, "invalid-shape"],
    [`dacs4:payment:${JOB_ID}:x402%3Adefault:9007199254740992`, "invalid-shape"],
    [`dacs4:payment:${JOB_ID}:x402%3Adefault:0:extra`, "invalid-shape"],
    [`dacs4:payment:${JOB_ID}:x402%3Adefault:0:resolved:extra`, "invalid-shape"],
    [`dacs4:payment:${JOB_ID.toLowerCase()}:x402%3Adefault:0`, "invalid-shape"],
  ])("DACS-4 SB-1 locator %s is %s before authority or lookup", async (locator, verdict) => {
    const h = await harness({ locator, receipt: "honest" });
    const result = await h.agent.verifyBundle("bundle");
    expect(result.ok).toBe(false);
    expect(evidenceVerdict(result)).toBe(verdict);
    expect(h.callback).not.toHaveBeenCalled();
    expect(h.evidenceCalls()).toHaveLength(0);
    expect(h.readAnchor).not.toHaveBeenCalledWith(locator);
  });

  test("a hash mismatch still fails after the exact native read", async () => {
    const h = await harness({ receipt: "honest", tamper: (fx) => {
      fx.evidence.observedAt = 1780000000001;
    } });
    const result = await h.agent.verifyBundle("bundle");
    expect(result.ok).toBe(false);
    expect(evidenceVerdict(result)).toBe("hash-mismatch");
    expect(h.readAnchor).toHaveBeenCalledWith(nativeEvidence);
  });

  test("a substrate fault on the exact native read propagates as on the native path (#70)", async () => {
    const fault = () => Promise.reject(new SubstrateError("rpc unavailable"));
    const pc2 = await harness({ receipt: "honest", readNative: fault });
    await expect(pc2.agent.verifyBundle("bundle")).rejects.toBeInstanceOf(SubstrateError);
    await expect(pc2.agent.getReputation(sellerDid, ["bundle"])).rejects.toBeInstanceOf(SubstrateError);
    // Same fault, native locator: the pre-existing direct-read behaviour.
    const native = await harness({ locator: "settlement-j1" });
    native.readAnchor.mockImplementation(async (address: string) => {
      if (address === "settlement-j1") throw new SubstrateError("rpc unavailable");
      if (address === "bundle") return native.fx.bundle;
      if (address === "listing") return native.fx.listing;
      if (address === "agreement-j1") return native.fx.agreement;
      return null;
    });
    await expect(native.agent.verifyBundle("bundle")).rejects.toBeInstanceOf(SubstrateError);
  });

  describe("resolution deadline", () => {
    const timeout = { attestationAnchorReceiptTimeoutMs: 20 };

    test("a callback that never settles is unresolved, aborts its signal, and ignores a late receipt", async () => {
      let signal: AbortSignal | undefined;
      let settle: (value: AnchorReceipt) => void = () => {};
      const h = await harness({ config: timeout, receipt: (_honest, input) => {
        signal = input.signal;
        return new Promise((resolve) => { settle = resolve; });
      } });
      const result = await h.agent.verifyBundle("bundle");
      expect(evidenceVerdict(result)).toBe("unresolved");
      expect(result.ok).toBe(false);
      expect(signal?.aborted).toBe(true);
      settle(h.honest);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(h.readAnchor).not.toHaveBeenCalledWith(nativeEvidence);
    }, 2_000);

    test("a native read that never settles is unresolved", async () => {
      const h = await harness({ config: timeout, receipt: "honest",
        readNative: () => new Promise(() => {}) });
      expect(evidenceVerdict(await h.agent.verifyBundle("bundle"))).toBe("unresolved");
    }, 2_000);

    test("a rejection after expiry is ignored, not an unhandled rejection", async () => {
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
      process.on("unhandledRejection", onUnhandled);
      try {
        const h = await harness({ config: timeout, receipt: "honest",
          readNative: () => new Promise((_resolve, reject) =>
            setTimeout(() => reject(new SubstrateError("late fault")), 60)) });
        expect(evidenceVerdict(await h.agent.verifyBundle("bundle"))).toBe("unresolved");
        await new Promise((resolve) => setTimeout(resolve, 120));
        expect(unhandled).toEqual([]);
      } finally {
        process.off("unhandledRejection", onUnhandled);
      }
    }, 2_000);

    test("getReputation settles and excludes the bundle as unresolved", async () => {
      const h = await harness({ config: timeout, receipt: () => new Promise(() => {}) });
      const reputation = await h.agent.getReputation(sellerDid, ["bundle"]);
      const exclusion = reputation.exclusions.find((entry) => entry.ref === "bundle");
      expect(exclusion?.reason).toMatch(/dacs-4-evidence\/dacs4:payment:.* unresolved$/);
    }, 2_000);

    // Node's setTimeout fires after ~1 ms for any delay above 2^31 - 1.
    test("accepts the timer maximum and still admits a receipt that arrives after 30 ms", async () => {
      const h = await harness({ config: { attestationAnchorReceiptTimeoutMs: 2_147_483_647 },
        receipt: (honest) => new Promise((resolve) => setTimeout(() => resolve(honest), 30)) });
      expect(await h.agent.verifyBundle("bundle")).toMatchObject({ ok: true, fullyVerified: true });
    }, 2_000);

    test.each([0, -1, 1.5, Number.NaN, "20", 2_147_483_648, Number.MAX_SAFE_INTEGER,
    ])("rejects timeout %o at construction", async (value) => {
      await expect(harness({ receipt: "honest",
        config: { attestationAnchorReceiptTimeoutMs: value as number } }))
        .rejects.toThrow(/attestationAnchorReceiptTimeoutMs/);
    });
  });

  test("native refs and callback-absent behavior retain direct reads", async () => {
    const absent = await harness({ locator: "settlement-j1" });
    const configured = await harness({ locator: "settlement-j1", receipt: () => {
      throw new Error("native reads must not call the receipt callback");
    } });
    expect(await configured.agent.verifyBundle("bundle")).toEqual(await absent.agent.verifyBundle("bundle"));
    expect(configured.callback).not.toHaveBeenCalled();
    for (const h of [absent, configured]) {
      expect(h.readAnchor).toHaveBeenCalledWith("settlement-j1");
      expect(h.readAnchor).toHaveBeenCalledWith("agreement-j1");
      expect(h.evidenceCalls()).toHaveLength(0);
    }
  });

  test("callback absent preserves successful verification of an all-native bundle", async () => {
    for (const configured of [false, true]) {
      const h = await harness({ receipt: configured ? "honest" : undefined });
      h.fx.bundle.outcome = "aborted-by-self";
      h.fx.bundle.settlementEvidence = [];
      h.fx.bundle.phaseSummary = [];
      await resignFixture(h.fx, [{ party: buyerDid, sign: signBuyer },
        { party: sellerDid, sign: signSeller }]);
      expect(await h.agent.verifyBundle("bundle")).toMatchObject({ ok: true, fullyVerified: true });
      expect(h.readAnchor).toHaveBeenCalledWith("agreement-j1");
      expect(h.evidenceCalls()).toHaveLength(0);
      if (h.callback) expect(h.callback).not.toHaveBeenCalled();
    }
  });

  // The unreleased predecessor key. Dropping it silently would leave every
  // PC-2 ref unresolved with no hint why.
  test("the replaced resolveAttestationAnchorWriter key is refused at construction", () => {
    const adapter = { readAnchor: async () => null,
      resolveAnchorByName: async () => ({ status: "absent" }) } as never;
    const writer = () => sellerDid;
    for (const config of [
      { demosRpc: "mem", resolveAttestationAnchorWriter: writer },
      { demosRpc: "mem", resolveAttestationAnchorWriter: writer,
        resolveAttestationAnchorReceipt: () => null },
      Object.assign(Object.create({ resolveAttestationAnchorWriter: writer }),
        { demosRpc: "mem" }),
    ]) {
      expect(() => buildAgent(adapter, config as AgentConfig)).toThrow(DacsError);
      expect(() => buildAgent(adapter, config as AgentConfig)).toThrow(
        /AgentConfig\.resolveAttestationAnchorWriter .*AgentConfig\.resolveAttestationAnchorReceipt/);
    }
    // An explicit undefined configures nothing, as for every optional key.
    expect(() => buildAgent(adapter, { demosRpc: "mem",
      resolveAttestationAnchorWriter: undefined } as AgentConfig)).not.toThrow();
  });

  test("receipt callback is captured once and cannot mutate verification input", async () => {
    const h = await harness({ receipt: (honest, input) => {
      (input.ref as { contentHash: string }).contentHash = "0".repeat(64);
      (input.parties as unknown[]).length = 0;
      return honest;
    } });
    h.config.resolveAttestationAnchorReceipt = () => null;
    expect(await h.agent.verifyBundle("bundle")).toMatchObject({ ok: true, fullyVerified: true });
    expect(h.callback).toHaveBeenCalledTimes(1);
    expect(h.fx.bundle.parties).toHaveLength(2);
  });
});
