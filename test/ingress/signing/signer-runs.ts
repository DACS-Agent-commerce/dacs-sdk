// For every listed pair, a run of the package's own signer or check of that record, with a key made in memory. Each run
// gives the record and the bytes that the signer or check handed to its wallet or signature check.
import { sign, type KeyObject } from "node:crypto";
import { expect } from "vitest";
import {
  checkListingRevocation, contentHash, deriveFixedPriceAgreement, identityBundleHash, publishListingCore, resolveRail, resolveRecipe,
  runFulfilmentCore, signComponentArtifact, signFixedPriceAgreement, siwdBundleResource, validateListingArtifact, vetCore,
  RAIL_REGISTRY_INDEX_ADDRESS, type DomainSeparator, type FinalizedVetAnchor, type IdentityBundle, type Listing,
  type ListingDraft, type ListingRailAuthorityInput, type RailRegistryDefinitionRef, type RecipeDescriptor, type VetOperationCheckpoint,
} from "../../../src/index.js";
import { encodeAddressSegment, sha256Hex, stripSignature } from "../../../src/canonical/index.js";
import type { SigningPair } from "../../../src/ingress/v1/signing/signing-bytes.js";
import { fixture } from "../../helpers/durableFulfilmentHarness.js";
import { commitPurchase, ed25519KeyPair, tp1Listing, type SeededParty } from "../../wire/commitmentFixture.js";

const JOB = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const NOW = Date.UTC(2026, 5, 1);
const RAIL = { railId: "demos-native:DEM", railVersion: 1 };
/** One character for each byte, so two texts are equal only when all bytes are. */
export const text = (bytes: Uint8Array): string => Buffer.from(bytes).toString("latin1");

/** One record and the bytes, as text, that each existing signer or check used for it. */
export interface Used { readonly record: unknown; readonly bytes: readonly string[] }

interface Wallet extends SeededParty { readonly signed: string[]; readonly publicKey: Uint8Array }

/** A wallet with a key made now. It writes down every message it signs. */
function wallet(seed?: number): Wallet {
  const { privateKey, publicKey } = ed25519KeyPair(seed);
  const rawKey = Uint8Array.from((publicKey.export({ format: "der", type: "spki" }) as Buffer).subarray(-32));
  const raw = Buffer.from(rawKey).toString("hex");
  const signed: string[] = [];
  const signBytes = (bytes: Uint8Array): Uint8Array => {
    signed.push(text(bytes));
    return Uint8Array.from(sign(null, bytes, privateKey));
  };
  return { raw, claim: `did:demos:agent:${raw}`, key: publicKey as KeyObject, publicKey: rawKey, signBytes, sign: signBytes, calls: 0, signed };
}
const signWith = (party: Wallet, record: object, domain: DomainSeparator) =>
  signComponentArtifact(record, domain, { algorithm: "ed25519", signer: party.claim, sign: party.signBytes });

const identity = (claim: string): IdentityBundle => ({
  bundleVersion: "1", presentedBy: claim, presentedAt: NOW, claims: [{ ref: claim }],
  presentation: { kind: "per-claim", signatures: [{ ref: claim, signature: "identity-proof" }] },
});
const railAuthority = (): ListingRailAuthorityInput => ({
  trustPhase: "PA-1", trustPolicyAcceptsPA1: true,
  registry: { state: "not-used", entries: [], definitions: [] },
  inCodeDefinitions: [{ ...RAIL, phaseHandler: "pay-dem", governanceAnchoring: "in-code", signatureValid: true }],
});

/** Publishes a Listing with the publisher, then reads it with the ordered Listing check. */
async function listingRun(seller = wallet()): Promise<{ listing: Used; bundle: Used }> {
  const draft = stripSignature(tp1Listing({ seller }).listing as unknown as Record<string, unknown>) as unknown as ListingDraft;
  seller.signed.length = 0;
  let published: Record<string, unknown> = {};
  await publishListingCore(draft, {
    sign: seller.signBytes,
    loadRailResolution: railAuthority,
    scanOwnAnchorsByNamePrefix: async () => ({ status: "ok", anchors: [] }),
    writeArtifact: async (_address, value) => {
      published = structuredClone(value);
      return { address: "stor-1" };
    },
  });
  const checked: string[] = [];
  const presented: string[] = [];
  const result = await validateListingArtifact(published, {
    nowMs: () => NOW,
    verifyListingSignature: ({ signedBytes }) => checked.push(text(signedBytes)) === 1,
    revocation: {
      surfaces: [{ kind: "well-known", status: "active", integrity: "verified" }],
      readMarker: async () => null,
      verifyMarkerSignature: () => false,
    },
    verifyIdentityPresentation: ({ signedBytes }) => presented.push(text(signedBytes)) === 1,
    loadRailResolution: railAuthority,
    verifySellerControl: () => true,
  });
  expect(result).toMatchObject({ disposition: "verified" });
  const bundle = (published as unknown as Listing).seller.identity;
  const resource = siwdBundleResource(identityBundleHash(bundle));
  return {
    listing: { record: published, bytes: [...seller.signed, ...checked] },
    bundle: { record: bundle, bytes: [...presented, text(Buffer.from(resource.slice("dacs:".length), "hex"))] },
  };
}

/** Signs a revocation marker and lets the revocation check read it. */
async function revocationRun(seller = wallet()): Promise<Used> {
  const { listing, pin } = tp1Listing({ seller });
  seller.signed.length = 0;
  const listingContentHash = pin.contentHash;
  const tuple = { listingId: listing.listingId, listingVersion: listing.listingVersion, listingContentHash };
  const marker = await signWith(seller, { ...tuple, revokedAt: NOW, reason: "withdrawn" }, "dacs-revocation:v1:");
  const checked: string[] = [];
  const result = await checkListingRevocation(listing, listingContentHash, {
    nowMs: () => NOW,
    surfaces: [{
      kind: "well-known", status: "revoked", integrity: "verified",
      binding: {
        ...tuple, sellerPrimaryClaim: seller.claim, markerAnchor: { kind: "storage-program", locator: "stor-marker" },
        logicalAddress: `dacs1-revoked:${encodeAddressSegment(seller.claim)}:${listing.listingId}:v${listing.listingVersion}`,
        markerContentHash: contentHash(marker as unknown as Record<string, unknown>),
      },
    }],
    readMarker: async () => marker as unknown as Record<string, unknown>,
    verifyMarkerSignature: ({ signedBytes }) => checked.push(text(signedBytes)) === 1,
  });
  expect(result).toEqual({ disposition: "revoked", reason: "verified-revocation-marker" });
  return { record: marker, bytes: [...seller.signed, ...checked] };
}

/** Signs a recipe, resolves it from a registry, and runs a Vet with it that signs a result and its composite record. */
async function vetRun(steward = wallet(), verifier = wallet()): Promise<{ recipe: Used; result: Used; composite: Used }> {
  const descriptor: RecipeDescriptor = {
    recipeVersion: 1, scheme: "domain",
    defaultMethod: { kind: "consensus-backed-proxy", endpoint: { method: "GET", urlTemplate: "https://authority.example/claim/{identifier}" } },
    defaultMaxAgeSec: 3_600, parserRules: { format: "json", successJsonPath: "$.ok" }, retryClass: "permanent", availability: "live",
    governance: { proposedBy: steward.claim, acceptedAt: NOW - 10_000, anchoring: "single-signer" },
  };
  const signedRecipe = await signWith(steward, descriptor, "dacs-recipe:v1:");
  const recipeBytes = [...steward.signed];
  const recipe = await resolveRecipe("memory:recipes", { scheme: "domain", method: "consensus-backed-proxy", recipeVersion: 1 }, {
    readRegistry: async () => ({ registryId: "dacs2:registry:v1", version: "1", entries: [signedRecipe] }),
    stewardPublicKey: steward.publicKey,
    stewardSigner: steward.claim,
    verify: (bytes) => recipeBytes.push(text(bytes)) > 0,
  });

  const stored = new Map<string, { artifact: Record<string, unknown> } & FinalizedVetAnchor>();
  const checkpoints = new Map<string, VetOperationCheckpoint>();
  const body = JSON.stringify({ ok: true });
  await vetCore({
    jobId: JOB, subject: "domain:alice.example", bundleHash: "b".repeat(64), recipe,
    requirement: { requirementVersion: "1", required: [{ scheme: "domain", verificationRequired: true, recipeVersion: 1 }] },
  }, {
    nowMs: () => NOW,
    proxyFetch: async () => ({
      status: 200, body, fetchedAt: NOW, complete: true,
      attestation: {
        anchor: { kind: "https", locator: "https://authority.example/evidence/1" },
        contentHash: sha256Hex(body), signer: "substrate-validator-set:demos-testnet:1",
      },
    }),
    componentSigner: { algorithm: "ed25519", signer: verifier.claim, sign: verifier.signBytes },
    anchorFinalizedArtifact: async ({ logicalAddress, artifact }) => {
      const record = structuredClone(artifact) as unknown as Record<string, unknown>;
      const hash = contentHash(record);
      const nativeAddress = `memory:${logicalAddress}`;
      const anchored: FinalizedVetAnchor = {
        ref: { anchor: { kind: "storage-program", locator: nativeAddress }, contentHash: hash },
        receipt: {
          receiptVersion: "1", substrate: "memory", finalityProfile: "instant", logicalAddress, nativeAddress, contentHash: hash,
          transactionRef: { kind: "memory-tx", value: `tx:${hash}` }, writer: verifier.claim, nonce: "1", state: "finalized",
          observationDisposition: "established", observedAt: NOW, blockRef: { id: "block-1", height: "1", timestamp: NOW },
          evidence: { kind: "memory-proof", value: `proof:${hash}` },
        },
      };
      stored.set(nativeAddress, { artifact: record, ...anchored });
      return structuredClone(anchored);
    },
    verifyFinalizedAnchor: ({ ref }) => stored.has(ref.anchor.locator),
    readAnchoredJson: async (ref) => structuredClone(stored.get(ref.anchor.locator)?.artifact ?? null),
    resolveFinalizedArtifact: async ({ logicalAddress }) => {
      const found = stored.get(`memory:${logicalAddress}`);
      return found ? structuredClone({ ref: found.ref, receipt: found.receipt }) : null;
    },
    operationStore: {
      load: async (key) => structuredClone(checkpoints.get(key) ?? null),
      compareAndSet: async ({ operationKey, next }) => {
        checkpoints.set(operationKey, structuredClone(next));
        return true;
      },
      runOnce: async ({ execute }) => execute(),
    },
  });
  const records = [...stored.values()].map(({ artifact }) => artifact);
  expect(records).toHaveLength(2);
  expect(verifier.signed).toHaveLength(2);
  const [result, composite] = records;
  return {
    recipe: { record: signedRecipe, bytes: recipeBytes },
    result: { record: result, bytes: [verifier.signed[0]!] },
    composite: { record: composite, bytes: [verifier.signed[1]!] },
  };
}

/** Signs a rail definition and resolves it through the rail registry. */
async function railRun(steward = wallet()): Promise<Used> {
  const rail = await signWith(steward, {
    ...RAIL, railType: "demos-native", asset: { kind: "native-dem", symbol: "DEM", decimals: 9 }, network: { kind: "demos" },
    phaseHandler: "pay-dem", parameters: {}, availability: "live",
    governance: { proposedBy: steward.claim, acceptedAt: NOW, anchoring: "single-signer" },
  }, "dacs-rail:v1:") as unknown as Record<string, unknown>;
  const refTo = (locator: string, value: Record<string, unknown>, logicalAddress: string): RailRegistryDefinitionRef =>
    ({ logicalAddress, anchor: { kind: "storage-program", locator }, contentHash: contentHash(value) });
  const receiptOf = (ref: RailRegistryDefinitionRef) => ({
    receiptVersion: "1" as const, substrate: "test", finalityProfile: "instant", logicalAddress: ref.logicalAddress,
    nativeAddress: ref.anchor.locator, contentHash: ref.contentHash, transactionRef: { kind: "test", value: `tx:${ref.contentHash}` },
    writer: steward.claim, state: "finalized" as const, observationDisposition: "established" as const, observedAt: NOW,
    blockRef: { id: "block-1", height: "1" }, evidence: { kind: "test-proof", value: `proof:${ref.contentHash}` },
  });
  const railRef = refTo("rail:0", rail, "dacs4:rail:0");
  const index = { registryId: RAIL_REGISTRY_INDEX_ADDRESS, entries: [railRef] };
  const indexRef = refTo("rail:index", index, RAIL_REGISTRY_INDEX_ADDRESS);
  const bytes = [...steward.signed];
  await resolveRail(RAIL_REGISTRY_INDEX_ADDRESS, RAIL, {
    resolveCurrentIndex: async () => ({ registryVersion: 1, indexRef, receipt: receiptOf(indexRef) }),
    authenticateCurrentIndex: () => "valid",
    readAnchoredJson: async (ref) => (ref.anchor.locator === "rail:0" ? rail : index),
    resolveDefinitionReceipt: async (ref) => receiptOf(ref),
    authenticateDefinition: () => "valid",
    stewardWriter: steward.claim,
    stewardPublicKey: steward.publicKey,
    stewardSigner: steward.claim,
    verify: (message) => bytes.push(text(message)) > 0,
  });
  return { record: rail, bytes };
}

/** Both parties sign a fixed-price Agreement, and the seller signs the commitment to it. */
async function agreementRun(buyer = wallet(), seller = wallet()): Promise<{ agreement: Used; commitment: Used }> {
  const { listing, pin } = tp1Listing({ seller });
  const vetRecordRef = { anchor: { kind: "storage-program" as const, locator: "vet" }, contentHash: "a".repeat(64) };
  const draft = deriveFixedPriceAgreement({
    jobId: JOB, verifiedListing: { disposition: "verified", listing, pin }, generatedAt: NOW, selectedRail: RAIL,
    buyer: { identityBundle: identity(buyer.claim), vetRecordRef },
    seller: { identityBundle: identity(seller.claim), vetRecordRef },
    payoutBindings: [{ railId: RAIL.railId, phaseIndex: 2, payeeAddress: seller.raw }],
  });
  seller.signed.length = 0;
  const agreement = await signFixedPriceAgreement(draft,
    { party: buyer.claim, algorithm: "ed25519", sign: buyer.signBytes },
    { party: seller.claim, algorithm: "ed25519", sign: seller.signBytes });
  const agreementBytes = [...buyer.signed, ...seller.signed];
  expect(agreementBytes).toHaveLength(2);
  seller.signed.length = 0;
  const agreementHash = contentHash(agreement as unknown as Record<string, unknown>);
  const committed = await commitPurchase({ buyer, seller, orchestrator: seller, listing, pin, agreement, agreementHash }, NOW + 60_000);
  return { agreement: { record: agreement, bytes: agreementBytes }, commitment: { record: committed.record, bytes: [...seller.signed] } };
}

/** Delivers a paid job; the seller signs the evidence of it. */
async function evidenceRun(): Promise<Used & { audit: Used }> {
  const { request, deps, store } = fixture();
  const auditBytes: string[] = [];
  const signer = deps.auditSourceCommitmentSigner;
  deps.auditSourceCommitmentSigner = {
    ...signer,
    sign: (bytes, context) => {
      auditBytes.push(text(bytes));
      return signer.sign(bytes, context);
    },
  };
  const signed: string[] = [];
  let record: unknown;
  const { evidenceSigner, anchorEvidence } = deps;
  deps.evidenceSigner = {
    ...evidenceSigner,
    sign: (bytes, context) => {
      signed.push(text(bytes));
      return evidenceSigner.sign(bytes, context);
    },
  };
  deps.anchorEvidence = async (input) => {
    record = structuredClone(input.evidence);
    return anchorEvidence(input);
  };
  expect((await runFulfilmentCore(request, deps)).decision).toBe("completed");
  return { record, bytes: signed, audit: { record: store.handoffValue?.auditSourceCommitment, bytes: auditBytes } };
}

/** Fixed participants and clocks for reproducible examples of the messages seen by signers. */
export async function fixedSigningExamples() {
  const { listing, bundle } = await listingRun(wallet(17));
  const { recipe, result, composite } = await vetRun(wallet(18), wallet(19));
  const { agreement, commitment } = await agreementRun(wallet(12), wallet(17));
  const evidence = await evidenceRun();
  return {
    Listing: listing, IdentityBundle: bundle, RevocationMarker: await revocationRun(wallet(17)),
    RecipeDescriptor: recipe, VerifyResult: result, CompositeVerificationRecord: composite,
    RailDefinition: await railRun(wallet(18)), PayeeBoundAgreementDocument: agreement,
    FinalityCommitmentRecord: commitment, SettlementEvidence: evidence, audit: evidence.audit,
  };
}

export const RUNS: Record<SigningPair["recordType"], () => Promise<Used>> = {
  Listing: async () => (await listingRun()).listing,
  RevocationMarker: revocationRun,
  IdentityBundle: async () => (await listingRun()).bundle,
  CompositeVerificationRecord: async () => (await vetRun()).composite,
  RailDefinition: railRun,
  PayeeBoundAgreementDocument: async () => (await agreementRun()).agreement,
  FinalityCommitmentRecord: async () => (await agreementRun()).commitment,
  SettlementEvidence: evidenceRun,
  VerifyResult: async () => (await vetRun()).result,
  RecipeDescriptor: async () => (await vetRun()).recipe,
};
