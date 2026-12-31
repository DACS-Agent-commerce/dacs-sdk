import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  finalizeCompletedSellerBundleDurable,
  type FinalizeCompletedSellerBundleDurableInput,
} from "../../src/seller/durableBundleFinalization.js";
import {
  advanceCompletedBuyerBundleDurable,
  type DurableBuyerBundleFinalizationProvider,
} from "../../src/agent/durableBuyerBundleFinalization.js";
import type { AnchoredBuyerBundle } from "../../src/agent/buyerBundleFinalization.js";
import { attestationBundleHash } from "../../src/agent/twoSidedBundle.js";
import type {
  FinalizedSessionSettlement,
  SessionSettlementContext,
  SessionSettlementVerificationProvider,
} from "../../src/agent/sessionSettlement.js";
import type {
  CompletedSellerBundleCounterSignatureRequest,
  FinalizedSellerBundle,
  FinalizeCompletedSellerBundleInput,
  SellerBundleFinalizationProvider,
  VerifyCompletedSellerBundleCounterSignatureRequestInput,
} from "../../src/seller/bundleFinalization.js";
import {
  advanceTerminalBundleDurable,
  type DurableTerminalBundleProvider,
  type TerminalBundleAnchorPublication,
} from "../../src/agent/durableTerminalBundleFinalization.js";
import {
  createTerminalBundleAuthority,
  createTerminalBundlePlan,
  type TerminalBundlePlan,
  type TerminalBundleSignatureContribution,
} from "../../src/agent/terminalBundleFinalization.js";
import {
  createInMemoryFencedSessionStore,
  type FencedSessionStoreV2,
  type SessionPaymentAuthorizationBinding,
} from "../../src/agent/fencedSessionStore.js";
import {
  advanceFixedPriceAgreementDurable,
  type DurableFixedPriceAgreementDurability,
  type FixedPriceAgreementProposal,
} from "../../src/negotiate/durableFixedPriceExchange.js";
import {
  createFixedPriceAgreementSignatureContribution,
  createFixedPriceAgreementSigningPlan,
  type FixedPriceAgreementSignatureContribution,
} from "../../src/negotiate/fixedPriceExchange.js";
import { deriveFixedPriceAgreement, type FixedPriceAgreementInput } from "../../src/negotiate/fixedPrice.js";
import { respondToFixedPriceAgreementProposalDurable } from "../../src/seller/agreementResponder.js";
import {
  ARTIFACT_SEPARATORS,
  type AnchorReceipt,
  type BundleSignature,
  type FaultAttestationBundle,
} from "../../src/artifacts/index.js";
import type { AttestationRef, IdentityBundle, Listing, PaymentRailRef } from "../../src/index.js";
import {
  legacyBundleAddress as bundleAddress,
  canonicalize,
  contentHash,
  sha256Hex,
} from "../../src/canonical/index.js";
import {
  ed25519Sign,
  ed25519Verify,
  privateKeyFromSeed,
  publicKeyFromRaw,
  publicKeyFromSeed,
  rawPublicKey,
  signedBytes,
} from "../../src/crypto/index.js";

const NOW = 1_786_300_000_000;
const JOB_ID = "01J8N4YV7YVYQ4DB7M8T4C7W0A";
const TTL = 1_200;
const BUYER_SEED = new Uint8Array(32).fill(111);
const SELLER_SEED = new Uint8Array(32).fill(112);
const claim = (seed: Uint8Array) =>
  `did:demos:agent:${Buffer.from(rawPublicKey(publicKeyFromSeed(seed))).toString("hex")}`;
const BUYER = claim(BUYER_SEED);
const SELLER = claim(SELLER_SEED);

beforeEach(() => {
  vi.useFakeTimers({ now: NOW + 1 });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

type Fence = { readonly idempotencyKey: string };
type Sign = (bytes: Uint8Array, fence: Fence) => Promise<Uint8Array>;
type Worker = {
  workerId: string;
  store: FencedSessionStoreV2;
  leaseNowMs: () => number;
  leaseTtlMs: number;
};

function gate() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => { open = resolve; });
  return { wait, open };
}

async function load(store: FencedSessionStoreV2) {
  const loaded = await store.load(JOB_ID);
  if (loaded.status !== "ok") throw new Error(loaded.status);
  return loaded.record;
}

const renewalFailure = new Error("renewal failed");

function hold(seed: Uint8Array) {
  const store = createInMemoryFencedSessionStore();
  const started = gate();
  const finish = gate();
  const pause = vi.fn(async () => {
    started.open();
    await finish.wait;
  });
  const retained = new Map<string, Uint8Array>();
  const lookup = (fence: Fence) => retained.get(fence.idempotencyKey);

  async function check(
    run: (worker: Worker, sign: Sign) => Promise<unknown>,
    expected: {
      refused: object | string;
      failed: object;
      resumed: object;
      sellerTimer?: "ordinary" | "effect";
      signsBindingOnRetry?: boolean;
    },
  ) {
    const worker = (workerId: string) => ({ store, workerId, leaseNowMs: Date.now, leaseTtlMs: TTL });
    const sign: Sign = async (bytes, fence) => {
      const value = ed25519Sign(bytes, privateKeyFromSeed(seed));
      retained.set(fence.idempotencyKey, Uint8Array.from(value));
      return value;
    };
    const first = vi.fn<Sign>(async (bytes, fence) => {
      if (expected.sellerTimer !== "ordinary") await pause();
      return sign(bytes, fence);
    });
    const second = vi.fn(sign);
    const retry = vi.fn(sign);
    // Coordinators capture the store methods before entering the slow step.
    const renew = vi.spyOn(store, "renewLease");
    const timers = vi.spyOn(globalThis, "setInterval");
    const running = run(worker("first"), first).catch((error: unknown) => error);
    await Promise.race([started.wait, running.then((result) => {
      throw new Error(`first worker ended before the slow step: ${JSON.stringify(result)}`, { cause: result });
    })]);

    // The seller starts an outer interval before it reaches its signer. Withhold
    // its ticks here so only the nested effect timer can protect the signer.
    if (expected.sellerTimer === "effect") {
      expect(timers.mock.calls).toHaveLength(2);
      clearInterval(timers.mock.results[0]!.value);
    }
    const before = await load(store);
    const start = Date.now();
    expect(before.lease).toMatchObject({ owner: "first", expiresAt: start + TTL });
    renew.mockClear().mockRejectedValueOnce(renewalFailure);
    const acquire = vi.spyOn(store, "acquireLease");
    // The failed tick at 400 ms buys no time. The next one at 800 ms
    // must succeed before the original lease expires at 1,200 ms.
    await vi.advanceTimersByTimeAsync(2_100);
    const during = await load(store);
    const rival = await run(worker("second"), second).catch((error: unknown) => error);
    finish.open();
    const outcome = await running;

    expect(acquire).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      jobId: JOB_ID, owner: "second", now: start + 2_100,
    }));
    const attempt = await acquire.mock.results[0]!.value;
    expect(pause).toHaveBeenCalledTimes(1);
    expect(first).toHaveBeenCalledTimes(1);
    expect({ admitted: attempt.ok, secondSignatures: second.mock.calls.length })
      .toEqual({ admitted: false, secondSignatures: 0 });
    expect(attempt).toMatchObject({ reason: "lease-held" });
    if (typeof expected.refused === "string") {
      expect(rival).toBeInstanceOf(Error);
      expect(rival).toMatchObject({ message: expected.refused });
    } else {
      expect(rival).toMatchObject(expected.refused);
    }
    expect(renew.mock.calls.map(([request]) => request.now))
      .toEqual([400, 800, 1_200, 1_600, 2_000].map((offset) => start + offset));
    await expect(renew.mock.results[0]!.value).rejects.toBe(renewalFailure);
    for (const result of renew.mock.results.slice(1)) {
      await expect(result.value).resolves.toMatchObject({ ok: true });
    }
    expect(during.lease).toMatchObject({
      owner: "first", generation: before.lease!.generation, expiresAt: start + 2_000 + TTL,
    });
    if (expected.failed === renewalFailure) expect(outcome).toBe(renewalFailure);
    else expect(outcome).toMatchObject(expected.failed);
    const after = await load(store);
    expect(after.lease).toBeUndefined();
    expect(after.phase).toBe(before.phase);
    expect(after.checkpoints).toEqual(before.checkpoints);
    expect(after.receipts).toEqual(before.receipts);
    expect(vi.getTimerCount()).toBe(0);

    await expect(run(worker("recovery"), retry)).resolves.toMatchObject(expected.resumed);
    expect(retry).toHaveBeenCalledTimes(expected.signsBindingOnRetry ? 1 : 0);
    if (expected.signsBindingOnRetry) {
      expect(retry.mock.calls[0]![0]).not.toEqual(first.mock.calls[0]![0]);
    }
    expect(vi.getTimerCount()).toBe(0);
  }

  return { store, lookup, pause, check };
}

function receipt(
  logicalAddress: string,
  nativeAddress: string,
  agreementHash: string,
  writer = BUYER,
): AnchorReceipt {
  return {
    receiptVersion: "1",
    substrate: "test-storage",
    finalityProfile: "test-final",
    logicalAddress,
    nativeAddress,
    contentHash: agreementHash,
    transactionRef: { kind: "storage-program", value: `tx:${nativeAddress}` },
    writer,
    state: "finalized",
    observationDisposition: "established",
    observedAt: NOW,
    blockRef: { id: "block-1", height: "1", timestamp: NOW },
    evidence: { kind: "test-proof", value: `proof:${nativeAddress}` },
  };
}

function identity(primaryClaim: string): IdentityBundle {
  return {
    bundleVersion: "1",
    presentedBy: primaryClaim,
    presentedAt: NOW - 1_000,
    claims: [{ ref: primaryClaim }],
    presentation: {
      kind: "per-claim",
      signatures: [{ ref: primaryClaim, signature: "identity-proof" }],
    },
  };
}

function vetRef(role: string): AttestationRef {
  return {
    anchor: { kind: "storage-program", locator: `stor:${role}-vet` },
    contentHash: role === "buyer" ? "a".repeat(64) : "b".repeat(64),
  };
}

const rail: PaymentRailRef = {
  railId: "x402:base",
  railVersion: 1,
  parameters: { network: "eip155:8453" },
};

function listing(): Listing {
  return {
    dacsVersion: "1",
    listingVersion: 4,
    listingId: "lease-renewal",
    seller: {
      identity: identity(SELLER),
      displayName: "Independent seller",
      publicEndpoint: "https://seller.example/dacs",
    },
    offering: {
      title: "Independently signed result",
      description: "A seller-local agreement response",
      category: "data.test",
      tags: ["test"],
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
      { kind: "pay-x402", parameters: { rail: rail.railId } },
      { kind: "deliver-attested-payload" },
    ],
    pricing: { kind: "fixed", price: { amount: "2", currency: "USDC" } },
    acceptedRails: [rail],
    terms: { deadlineSecAfterCommit: 600 },
    validity: { notBefore: NOW - 10_000, notAfter: NOW + 1_000_000 },
    signature: {
      algorithm: "ed25519",
      signer: SELLER,
      value: Buffer.alloc(64, 3).toString("base64url"),
    },
  };
}

function agreementContext(): FixedPriceAgreementInput {
  const exactListing = listing();
  return {
    jobId: JOB_ID,
    verifiedListing: {
      disposition: "verified",
      listing: exactListing,
      pin: {
        listingId: exactListing.listingId,
        version: exactListing.listingVersion,
        contentHash: contentHash(exactListing as unknown as Record<string, unknown>),
      },
    },
    buyer: { identityBundle: identity(BUYER), vetRecordRef: vetRef("buyer") },
    seller: { identityBundle: identity(SELLER), vetRecordRef: vetRef("seller") },
    selectedRail: rail,
    generatedAt: NOW,
  };
}

const verifyContribution: DurableFixedPriceAgreementDurability["verifyContribution"] =
  ({ role, value, signedBytes }) => ed25519Verify(
    signedBytes, Buffer.from(value, "base64url"),
    publicKeyFromSeed(role === "buyer" ? BUYER_SEED : SELLER_SEED),
  ) ? "valid" : "invalid";

function resolve<T>(value: T | undefined) {
  return value === undefined
    ? { disposition: "absent" as const, reason: "no record" }
    : { disposition: "present" as const, value: structuredClone(value) };
}

test("fixed-price exchange keeps the buyer signature lease after one failed renewal", async () => {
  const race = hold(BUYER_SEED);
  const draft = deriveFixedPriceAgreement(agreementContext());
  const plan = createFixedPriceAgreementSigningPlan(draft);
  const seller = await createFixedPriceAgreementSignatureContribution(plan, "seller", {
    party: SELLER, algorithm: "ed25519",
    sign: (bytes) => ed25519Sign(bytes, privateKeyFromSeed(SELLER_SEED)),
  });
  let published: FixedPriceAgreementProposal | undefined;
  let anchored: { artifact: Record<string, unknown>; ref: AttestationRef; anchorReceipt: AnchorReceipt } | undefined;

  await race.check((worker, sign) => advanceFixedPriceAgreementDurable({
    draft,
    buyer: { party: BUYER, algorithm: "ed25519", sign: (bytes, _, fence) => sign(bytes, fence) },
  }, {
    ...worker,
    verifyContribution,
    reconcileBuyerSignature: (_, fence) => resolve(race.lookup(fence)),
    transport: {
      publishProposal: (proposal) => {
        published = structuredClone(proposal);
        return { disposition: "submitted" };
      },
      reconcileProposalPublication: () => resolve(published),
      resolveSellerContributions: () => resolve([seller]),
    },
    anchor: {
      anchorAgreement: ({ artifact, logicalAddress, agreementHash }) => {
        anchored = {
          artifact: structuredClone(artifact),
          ref: {
            anchor: { kind: "storage-program", locator: logicalAddress },
            contentHash: agreementHash, signer: BUYER,
          },
          anchorReceipt: receipt(logicalAddress, "stor:agreement:lease", agreementHash),
        };
        return { disposition: "submitted" };
      },
      reconcileAgreementAnchor: () => resolve(anchored),
      verifyAnchorReceipt: () => "valid",
    },
  }), {
    refused: { disposition: "waiting", stage: "lease" },
    failed: {
      disposition: "indeterminate", stage: "buyer-signature",
      reason: "buyer signature outcome is ambiguous: Error: renewal failed",
    },
    resumed: { disposition: "anchored" },
  });
});

test("agreement responder keeps the seller signature lease after one failed renewal", async () => {
  const race = hold(SELLER_SEED);
  const context = agreementContext();
  const plan = createFixedPriceAgreementSigningPlan(deriveFixedPriceAgreement(context));
  const buyerContribution = await createFixedPriceAgreementSignatureContribution(plan, "buyer", {
    party: BUYER, algorithm: "ed25519",
    sign: (bytes) => ed25519Sign(bytes, privateKeyFromSeed(BUYER_SEED)),
  });
  const material = { proposalVersion: "1" as const, plan, buyerContribution };
  const proposal = { ...material, proposalHash: sha256Hex(canonicalize(material)) };
  let published: FixedPriceAgreementSignatureContribution | undefined;

  await race.check((worker, sign) => respondToFixedPriceAgreementProposalDurable({
    proposal,
    transportIdentity: {
      jobId: JOB_ID, planHash: plan.planHash, agreementHash: plan.agreementHash,
      buyer: BUYER, seller: SELLER, proposalHash: proposal.proposalHash,
    },
    seller: { party: SELLER, algorithm: "ed25519", sign: (bytes, _, fence) => sign(bytes, fence) },
  }, {
    ...worker,
    resolveAuthenticatedAgreementContext: () => ({ disposition: "present", value: context }),
    verifyContribution,
    reconcileSellerSignature: (_, fence) => resolve(race.lookup(fence)),
    transport: {
      publishSellerContribution: (contribution) => {
        published = structuredClone(contribution);
        return { disposition: "submitted" };
      },
      reconcileSellerContributionPublication: () => resolve(published),
    },
  }), {
    refused: { disposition: "waiting", stage: "lease" },
    failed: {
      disposition: "indeterminate", stage: "seller-signature",
      reason: "seller signature outcome is ambiguous: Error: renewal failed",
    },
    resumed: { disposition: "complete" },
  });
});

function localRecord<T>(value: T | undefined) {
  return value === undefined
    ? { disposition: "authoritatively-absent" as const, reason: "no record" }
    : { disposition: "present" as const, value: structuredClone(value) };
}

test("terminal bundle keeps the copy signature lease after one failed renewal", async () => {
  const race = hold(BUYER_SEED);
  await race.store.create({ jobId: JOB_ID, now: NOW - 1 });
  const authority = createTerminalBundleAuthority({
    jobId: JOB_ID,
    terminalClass: "abort",
    faultedParty: "seller",
    terminalPhase: { index: 2, kind: "commit-agreement", state: "pending" },
    sessionRecordHash: "6".repeat(64),
    terminalEvidenceHash: "7".repeat(64),
    dependencySetHash: "8".repeat(64),
    listingRef: {
      listingId: "durable-terminal-listing",
      version: 1,
      contentHash: "4".repeat(64),
    },
    parties: [
      { role: "buyer", identityBundle: identity(BUYER) },
      { role: "seller", identityBundle: identity(SELLER) },
      { role: "orchestrator", identityBundle: identity("did:demos:orchestrator") },
    ],
    phaseSummary: [
      { index: 0, kind: "vet-credentials", outcome: "ok" },
      { index: 1, kind: "negotiate-fixed-price", outcome: "ok" },
    ],
    vetRecords: [],
    settlementEvidence: [],
    recipeRegistryVersion: 1,
    railRegistryVersion: 1,
    finalisedAt: NOW,
    abortEligibility: {
      trigger: "withdrawn",
      triggeredBy: "seller",
      triggerEvidenceHash: "9".repeat(64),
      observedAt: NOW - 1,
      payment: { disposition: "not-reached" },
      delivery: { disposition: "not-reached" },
    },
  });
  const signingMode = { kind: "single-signed-abort", signerRole: "buyer" } as const;
  const plan = createTerminalBundlePlan(authority, signingMode);
  let proposal: Readonly<TerminalBundlePlan> | undefined;
  let contribution: Readonly<TerminalBundleSignatureContribution> | undefined;
  let publication: TerminalBundleAnchorPublication | undefined;
  let binding: Parameters<DurableTerminalBundleProvider["publishOwnBundleBinding"]>[0] | undefined;
  const missingOnRetry: string[] = [];

  await race.check((worker, sign) => advanceTerminalBundleDurable({
    authority, signingMode,
    local: { role: "buyer", primaryClaim: BUYER, signer: sign },
    signerKeys: [{
      role: "buyer", primaryClaim: BUYER, algorithm: "ed25519",
      publicKey: new Uint8Array(rawPublicKey(publicKeyFromSeed(BUYER_SEED))),
    }],
  }, {
    resolveOwnBundle: () => localRecord(publication),
    submitOwnBundle: ({ logicalAddress, bundle }) => {
      const nativeAddress = `native:buyer:${JOB_ID}`;
      const hash = plan.copies[0]!.bundleContentHash;
      publication = {
        role: "buyer", logicalAddress, nativeAddress, bundleContentHash: hash,
        bundle: structuredClone(bundle), anchorTx: `tx:${nativeAddress}`,
        anchorReceipt: receipt(logicalAddress, nativeAddress, hash),
      };
    },
    verifyOwnBundlePublication: () => ({ disposition: "valid" }),
    resolveOwnBundleBinding: () => localRecord(binding),
    publishOwnBundleBinding: (value) => { binding = structuredClone(value); },
    verifyOwnBundleBinding: () => ({ disposition: "valid" }),
  }, {
    ...worker,
    transport: {
      resolveProposal: () => localRecord(proposal),
      publishProposal: (value) => { proposal = value.plan; },
      resolveContribution: () => localRecord(contribution),
      publishContribution: (value) => { contribution = value.contribution; },
    },
    reconcileSignature: ({ purpose }, fence) => {
      const saved = race.lookup(fence);
      // This coordinator looks again immediately on error. Model a signer
      // whose result becomes visible to reconciliation only on the next run.
      if (saved && worker.workerId === "first") {
        return { disposition: "indeterminate", reason: "signature not visible yet" };
      }
      if (!saved && worker.workerId === "recovery") missingOnRetry.push(purpose);
      return localRecord(saved);
    },
  }), {
    refused: { disposition: "indeterminate", stage: "lease", reason: "terminal bundle lease unavailable: lease-held" },
    failed: {
      disposition: "indeterminate", stage: "contribution-signing",
      reason: "terminal signer outcome is ambiguous: renewal failed",
    },
    resumed: { disposition: "finalised" },
    signsBindingOnRetry: true,
  });
  expect(missingOnRetry).toEqual(["bundle-binding"]);
});

// Keep the protocol boundary offline. Both durable coordinators still claim,
// renew, reconcile, transition and release through the in-memory store.
const protocol = vi.hoisted(() => ({
  settle: vi.fn(),
  prepare: vi.fn(),
  core: vi.fn(),
  verify: vi.fn(),
  project: vi.fn(),
}));

vi.mock("../../src/agent/sessionSettlement.js", async (original) => ({
  ...await original<typeof import("../../src/agent/sessionSettlement.js")>(),
  verifyFinalizedSessionSettlement: protocol.settle,
}));
vi.mock("../../src/agent/runDurableFulfilmentCore.js", async (original) => ({
  ...await original<typeof import("../../src/agent/runDurableFulfilmentCore.js")>(),
  projectDurableSellerAuditPending: protocol.project,
}));
vi.mock("../../src/seller/bundleFinalization.js", async (original) => ({
  ...await original<typeof import("../../src/seller/bundleFinalization.js")>(),
  prepareCompletedSellerBundleCounterSignatureRequest: protocol.prepare,
  verifyCompletedSellerBundleCounterSignatureRequest: (_: unknown, supplied: unknown) => structuredClone(supplied),
  finalizeCompletedSellerBundleCore: protocol.core,
  verifyFinalizedSellerBundleReadOnly: protocol.verify,
}));

const AGREEMENT_HASH = "4".repeat(64);
const BUYER_HASH = "1".repeat(64);
const SELLER_HASH = "2".repeat(64);
const SETTLEMENT_ID = `evm:8453:${"e".repeat(64)}:0`;

function bundleRequest(): CompletedSellerBundleCounterSignatureRequest {
  const signedScope = {
    faultBundleVersion: "1", faultedParty: "none", jobId: JOB_ID, outcome: "completed",
    listingRef: { listingId: "lease-renewal", version: 1, contentHash: "3".repeat(64) },
    agreementRef: {
      anchor: { kind: "storage-program", locator: "dacs3:agreement:122" },
      contentHash: AGREEMENT_HASH,
    },
    parties: [
      { role: "buyer", primaryClaim: BUYER, bundleHash: BUYER_HASH },
      { role: "seller", primaryClaim: SELLER, bundleHash: SELLER_HASH },
    ],
    phaseSummary: [], vetRecords: [], settlementEvidence: [],
    recipeRegistryVersion: 7, railRegistryVersion: 9, finalisedAt: NOW,
  };
  const bundleContentHash = sha256Hex(canonicalize(signedScope));
  return {
    signedScope, bundleContentHash, requiredCounterSigners: [BUYER],
    signedBytes: new Uint8Array(signedBytes(ARTIFACT_SEPARATORS.FaultAttestationBundle, bundleContentHash)),
  };
}

function sellerResult(
  request: CompletedSellerBundleCounterSignatureRequest,
  buyer: BundleSignature,
  sellerValue: Uint8Array,
): FinalizedSellerBundle {
  const signatures = [buyer, {
    party: SELLER, algorithm: "ed25519", value: Buffer.from(sellerValue).toString("base64url"),
  }];
  const common = { ...request.signedScope, signatures };
  const logicalAddress = bundleAddress(JOB_ID, "seller");
  const nativeAddress = `stor-${"9".repeat(40)}`;
  return {
    state: "finalised", logicalAddress, nativeAddress,
    bundleContentHash: request.bundleContentHash,
    sellerBundle: { ...common, anchoredByRole: "seller" } as FaultAttestationBundle,
    buyerBundle: { ...common, anchoredByRole: "buyer" } as FaultAttestationBundle,
    anchorReceipt: receipt(logicalAddress, nativeAddress, request.bundleContentHash, SELLER),
    anchorTx: `tx:${nativeAddress}`, resumedBundle: false, resumedBinding: false,
  };
}

function verificationProvider() {
  return {
    mapping: "pure" as const,
    bundleCopyVerifier: {
      resolvePublicKey: async (party: string) =>
        rawPublicKey(publicKeyFromSeed(party === BUYER ? BUYER_SEED : SELLER_SEED)),
      verify: async (message: Uint8Array, signature: Uint8Array, key: Uint8Array) =>
        ed25519Verify(message, signature, publicKeyFromRaw(key)),
    },
    compositeVerificationDeps: {
      resolveRecipe: async () => null,
      isRecipeSignerAuthorized: async () => false,
      isVerifyResultSignerAuthorized: async () => false,
      resolvePublicKey: async () => null,
      verify: async () => false,
      verifyAuthorityAttestation: async () => "unresolved" as const,
    },
    resolveDependency: () => ({ disposition: "absent" as const }),
    verifyDependencyReceipt: () => "indeterminate" as const,
    verifyDependencyBinding: () => "indeterminate" as const,
    verifyListingPublisherIdentityLinkage: () => "indeterminate" as const,
    verifyVetRequirementProvenance: () => "indeterminate" as const,
    resolveSellerBundle: () => ({ disposition: "absent" as const }),
    verifyBundleAnchorReceipt: () => "valid" as const,
    resolveBundleBinding: () => ({ disposition: "absent" as const }),
    publishBundleBinding: () => ({ disposition: "published" as const }),
    verifyBundleBinding: () => "valid" as const,
  };
}

function reconcile(value: Uint8Array | undefined) {
  return value
    ? { disposition: "signed" as const, value }
    : { disposition: "authoritatively-absent" as const, reason: "no signature" };
}

function settlementContext(): SessionSettlementContext {
  return {
    contextVersion: "1",
    jobId: JOB_ID,
    agreementRef: {
      anchor: { kind: "storage-program", locator: "dacs3:agreement:122" },
      contentHash: AGREEMENT_HASH,
    },
    agreementHash: AGREEMENT_HASH,
    paymentPhaseIndex: 3,
    orchestrator: "did:demos:orchestrator",
    payer: {
      primaryClaim: BUYER,
      payingKey: "0x1111111111111111111111111111111111111111",
    },
    payee: {
      primaryClaim: SELLER,
      receivingKey: "0x2222222222222222222222222222222222222222",
    },
    paymentAmount: { amount: "5", currency: "USDC" },
    rail: {
      railId: "rail-x402-base",
      railVersion: 3,
      railRegistryVersion: 7,
      descriptorHash: "c".repeat(64),
      railType: "x402",
      handler: "pay-x402",
      asset: "USDC",
      network: "eip155:8453",
      finality: { model: "block-depth", finalityBlocks: 12 },
    },
  };
}

function inertSettlementProvider(): SessionSettlementVerificationProvider {
  return {
    authenticateContext: vi.fn(() => ({ disposition: "pass" as const })),
    verifyEvidenceAnchor: vi.fn(() => ({ disposition: "pass" as const })),
    resolveNativeProof: vi.fn(() => ({ disposition: "absent" as const })),
    revalidateSettlement: vi.fn(() => ({
      disposition: "indeterminate" as const,
      reason: "mocked at module boundary",
    })),
    evidence: {
      resolvePublicKey: vi.fn(async () => null),
      verify: vi.fn(async () => false),
    },
  };
}

test("buyer bundle keeps the counter-signature lease after one failed renewal", async () => {
  const race = hold(BUYER_SEED);
  await race.store.create({ jobId: JOB_ID, agreementHash: AGREEMENT_HASH, phase: "settled", now: NOW });
  const request = bundleRequest();
  const sellerValue = ed25519Sign(request.signedBytes, privateKeyFromSeed(SELLER_SEED));
  const buyer = { primaryClaim: BUYER, bundleHash: BUYER_HASH };
  const seller = { primaryClaim: SELLER, bundleHash: SELLER_HASH };
  const sellerVerificationInput = {
    agreement: { jobId: JOB_ID, contentHash: AGREEMENT_HASH, buyer, seller }, seller,
  } as unknown as VerifyCompletedSellerBundleCounterSignatureRequestInput;
  let signature: BundleSignature | undefined;
  let anchored: AnchoredBuyerBundle | undefined;
  protocol.verify.mockImplementation((_, supplied) => structuredClone(supplied));
  protocol.settle.mockImplementation(async (_context, settlement, _provider, mode) => ({
    disposition: "verified" as const,
    value: {
      state: "verified" as const,
      mode,
      outcome: "success" as const,
      contextHash: "5".repeat(64),
      evidenceHash: "6".repeat(64),
      nativeProofHash: "7".repeat(64),
      nativeObservationHash: mode === "recovery"
        ? "b".repeat(64)
        : "4".repeat(64),
      nativeObservation: {
        observationVersion: "1" as const,
        kind: "evm-transfer",
        observedAt: NOW,
        finality: {
          model: "block-depth" as const,
          finalityBlocks: 12,
          finalityObservedAt: NOW,
        },
        sessionBinding: {
          disposition: "established" as const,
          kind: "eip3009",
          bindingHash: "3".repeat(64),
        },
        details: { observedHeadBlockNumber: mode === "recovery" ? 109 : 101 },
      },
      identityHash: "8".repeat(64),
      observationHash: mode === "recovery" ? "a".repeat(64) : "9".repeat(64),
      settlementBinding: {
        jobId: JOB_ID,
        railId: "rail-x402-base",
        phaseIndex: 3,
        settlementId: SETTLEMENT_ID,
      },
      settlement: structuredClone(settlement),
    },
  }));
  const provider: DurableBuyerBundleFinalizationProvider = {
    ...verificationProvider(),
    resolveBuyerBundle: () => anchored
      ? { disposition: "present", anchored }
      : { disposition: "absent" },
    submitBuyerBundle: (logicalAddress, bundle) => {
      const nativeAddress = `stor-${"8".repeat(40)}`;
      anchored = {
        bundle: structuredClone(bundle), nativeAddress, anchorTx: `tx:${nativeAddress}`,
        anchorReceipt: receipt(logicalAddress, nativeAddress, attestationBundleHash(bundle)),
      };
    },
  };
  await race.check((worker, sign) => advanceCompletedBuyerBundleDurable({
    sellerVerificationInput,
    settlementContext: settlementContext(),
    settlement: {} as FinalizedSessionSettlement,
    buyer: { ...buyer, signer: sign },
  }, provider, {
    ...worker,
    settlementVerification: inertSettlementProvider(),
    transport: {
      resolveSellerRequest: () => ({ disposition: "present", value: structuredClone(request) }),
      publishCounterSignature: (publication) => {
        signature = structuredClone(publication.signature);
        return { disposition: "published" };
      },
      resolveCounterSignatures: () => resolve(signature && [signature]),
      resolveSellerFinalization: () => resolve(signature && sellerResult(request, signature, sellerValue)),
    },
    reconcileSignature: ({ fence }) => reconcile(race.lookup(fence)),
    reconcileCounterSignaturePublication: () => signature
      ? { disposition: "present", signature }
      : { disposition: "authoritatively-absent", reason: "no counter-signature" },
    reconcileBuyerBundleAnchor: () => anchored
      ? { disposition: "present" }
      : { disposition: "authoritatively-absent", reason: "no anchor" },
    reconcileBindingPublication: () => ({ disposition: "authoritatively-absent", reason: "pure mapping" }),
  }), {
    refused: { disposition: "indeterminate", stage: "lease", reason: "buyer bundle lease unavailable: lease-held" },
    failed: {
      disposition: "indeterminate", stage: "counter-signature",
      reason: "buyer signer outcome is ambiguous: renewal failed",
    },
    resumed: { disposition: "finalised" },
  });
});

const FULFILMENT_ID = "b".repeat(64);

function paymentBinding(): SessionPaymentAuthorizationBinding {
  return {
    authorizationHash: "3".repeat(64),
    fulfilmentId: FULFILMENT_ID,
    handoffBindingHash: "4".repeat(64),
    agreementHash: AGREEMENT_HASH,
    paymentEvidenceHash: "5".repeat(64),
    settlementId: `demos:${"6".repeat(64)}`,
    paymentPhaseIndex: 0,
    deliveryPhaseIndex: 2,
  };
}

async function seedCompletedDelivery(
  store: FencedSessionStoreV2,
  binding: SessionPaymentAuthorizationBinding,
): Promise<void> {
  await store.create({
    jobId: JOB_ID,
    agreementHash: binding.agreementHash,
    now: 0,
  });
  const acquired = await store.acquireLease({
    jobId: JOB_ID,
    owner: "delivery-worker",
    ttlMs: 100,
    sellerPhaseIndex: binding.deliveryPhaseIndex,
    now: 0,
  });
  if (!acquired.ok) throw new Error(`delivery lease failed: ${acquired.reason}`);
  const bound = await store.bindSessionAuthorization({
    jobId: JOB_ID,
    binding,
    leaseToken: acquired.lease,
    now: 1,
  });
  if (!bound.ok) throw new Error(`delivery binding failed: ${bound.reason}`);
  const resultKey = `seller:result:${binding.deliveryPhaseIndex}`;
  const claimed = await store.claimCheckpoint({
    jobId: JOB_ID,
    key: resultKey,
    data: { intentGeneration: acquired.lease.generation },
    leaseToken: acquired.lease,
    now: 2,
  });
  if (!claimed.ok) throw new Error(`delivery result claim failed: ${claimed.reason}`);
  const recorded = await store.transition({
    jobId: JOB_ID,
    expectedRevision: claimed.record.revision,
    leaseToken: acquired.lease,
    checkpoint: {
      key: resultKey,
      stage: "outcome",
      data: {
        intentGeneration: acquired.lease.generation,
        outcomeGeneration: acquired.lease.generation,
      },
    },
    now: 3,
  });
  if (!recorded.ok) throw new Error(`delivery result recording failed: ${recorded.reason}`);
  const completed = await store.transition({
    jobId: JOB_ID,
    expectedRevision: recorded.record.revision,
    leaseToken: acquired.lease,
    phase: `seller:delivery-completed:${binding.deliveryPhaseIndex}`,
    lease: null,
    now: 4,
  });
  if (!completed.ok) throw new Error(`delivery completion failed: ${completed.reason}`);
}

function sellerInput(signer: Sign, counterSignature: BundleSignature): FinalizeCompletedSellerBundleDurableInput {
  const deliveryEvidence = {
    evidenceVersion: "1" as const,
    jobId: JOB_ID,
    phase: "deliver-storage-program" as const,
    observedAt: NOW - 2_000,
    outcome: "success" as const,
    deliverableContentHash: "e".repeat(64),
    deliverableAnchor: {
      kind: "storage-program",
      locator: `deliverable:${JOB_ID}`,
    },
    signature: {
      algorithm: "ed25519" as const,
      signer: SELLER,
      value: Buffer.from(new Uint8Array(64).fill(5)).toString("base64url"),
    },
  };
  const evidenceRef: AttestationRef = {
    anchor: { kind: "storage-program", locator: `evidence:${JOB_ID}` },
    contentHash: contentHash(deliveryEvidence),
  };
  const agreementRef: AttestationRef = {
    anchor: { kind: "storage-program", locator: `agreement:${JOB_ID}` },
    contentHash: AGREEMENT_HASH,
  };
  const buyerVetRef: AttestationRef = {
    anchor: { kind: "storage-program", locator: `vet:${JOB_ID}:buyer` },
    contentHash: "a".repeat(64),
  };
  const sellerVetRef: AttestationRef = {
    anchor: { kind: "storage-program", locator: `vet:${JOB_ID}:seller` },
    contentHash: "b".repeat(64),
  };
  const agreement: FinalizeCompletedSellerBundleInput["agreement"] = {
    artifactKind: "payee-bound",
    ref: `agreement:${JOB_ID}`,
    contentHash: AGREEMENT_HASH,
    jobId: JOB_ID,
    listingPin: {
      listingId: "listing-durable-v2",
      version: 1,
      contentHash: "8".repeat(64),
    },
    buyer: {
      primaryClaim: BUYER,
      bundleHash: BUYER_HASH,
      vetRecordRef: buyerVetRef,
    },
    seller: {
      primaryClaim: SELLER,
      bundleHash: SELLER_HASH,
      vetRecordRef: sellerVetRef,
    },
    deliverableRef: { deliverableType: "storage-program", hash: "e".repeat(64) },
    commitment: {
      status: "finalized",
      ref: `commitment:${JOB_ID}`,
      agreementHash: AGREEMENT_HASH,
      recordContentHash: "f".repeat(64),
      finalizedAt: NOW - 10_000,
      signer: SELLER,
    },
  };
  const fulfilment = {
    decision: "completed" as const,
    fulfilmentId: FULFILMENT_ID,
    evidence: deliveryEvidence,
    evidenceHash: evidenceRef.contentHash,
    evidenceRef,
    evidenceAnchorReceipt: receipt(`evidence:${JOB_ID}`, `evidence-native-${JOB_ID}`, evidenceRef.contentHash, SELLER),
    bundleContribution: {
      phaseSummary: {
        index: 2,
        kind: "deliver-storage-program" as const,
        outcome: "ok" as const,
        attestationRef: evidenceRef,
      },
      settlementEvidence: evidenceRef,
    },
    consumedPaymentAuthorization: {
      jobId: JOB_ID,
      phaseIndex: 0,
      agreementHash: AGREEMENT_HASH,
    } as FinalizeCompletedSellerBundleInput["fulfilment"]["consumedPaymentAuthorization"],
  } satisfies FinalizeCompletedSellerBundleInput["fulfilment"];

  return {
    agreement,
    verifiedListing: {
      pin: structuredClone(agreement.listingPin),
      sellerPrimaryClaim: SELLER,
      buyerRequirement: { requirementVersion: "1", required: [] },
      pipeline: [],
      deliverable: { kind: "storage-program", accessModel: "public" },
    },
    agreementRef,
    fulfilment,
    session: {
      recordVersion: "1",
      jobId: JOB_ID,
      state: "audit-pending",
      listingRef: agreement.listingPin,
      parties: [
        {
          role: "buyer",
          bundleHash: agreement.buyer.bundleHash,
          primaryClaim: BUYER,
          vetRecordRef: buyerVetRef,
        },
        {
          role: "seller",
          bundleHash: agreement.seller.bundleHash,
          primaryClaim: SELLER,
          vetRecordRef: sellerVetRef,
        },
      ],
      pipeline: [],
      phaseResults: [],
      startedAt: NOW - 20_000,
      lastUpdatedAt: NOW - 1_000,
      recipeRegistryVersion: 1,
      railRegistryVersion: 1,
    },
    sessionArtifacts: {
      agreementCommitment: {
        anchor: { kind: "storage-program", locator: `commitment:${JOB_ID}` },
        contentHash: agreement.commitment.recordContentHash,
      },
      vetRecords: [],
      vetRequirements: [],
      settlementEvidence: [evidenceRef],
    },
    finalisedAt: NOW,
    seller: {
      primaryClaim: SELLER,
      bundleHash: agreement.seller.bundleHash,
      signer,
    },
    counterSignatures: [counterSignature],
    dependencies: [],
  };
}

test.each(["ordinary", "effect"] as const)(
  "seller bundle keeps the %s timer lease after one failed renewal",
  async (sellerTimer) => {
    const race = hold(SELLER_SEED);
    const binding = paymentBinding();
    await seedCompletedDelivery(race.store, binding);
    const request = bundleRequest();
    const buyerSignature: BundleSignature = {
      party: BUYER, algorithm: "ed25519",
      value: Buffer.from(ed25519Sign(request.signedBytes, privateKeyFromSeed(BUYER_SEED))).toString("base64url"),
    };
    const submit = vi.fn();
    protocol.prepare.mockReturnValue(request);
    protocol.core.mockImplementation(async (
      input: FinalizeCompletedSellerBundleInput,
      provider: SellerBundleFinalizationProvider,
    ) => {
      const signer = input.seller.signer;
      if (typeof signer !== "function") throw new Error("expected a fenced seller signer");
      const signature = await signer(request.signedBytes);
      const result = sellerResult(request, buyerSignature, signature);
      await provider.submitSellerBundle(result.logicalAddress, result.sellerBundle);
      return result;
    });
    protocol.verify.mockImplementation((_, supplied) => structuredClone(supplied));
    if (sellerTimer === "ordinary") {
      // Only the outer timer is running during the final read-only check.
      protocol.verify.mockImplementationOnce(async (_, supplied) => {
        await race.pause();
        return structuredClone(supplied);
      });
    }

    await race.check((worker, sign) => {
      const input = sellerInput(sign, buyerSignature);
      protocol.project.mockResolvedValue({
        terminal: {
          result: input.fulfilment, binding, handoff: {},
          deliveryAnchorReceipt: input.fulfilment.evidenceAnchorReceipt,
          resultHash: "0".repeat(64), finalReceiptHash: "1".repeat(64),
        },
        session: input.session, sessionArtifacts: input.sessionArtifacts,
      });
      return finalizeCompletedSellerBundleDurable(input, {
        ...verificationProvider(), submitSellerBundle: submit,
      }, {
        ...worker,
        terminalVerification: {
          verifyEvidenceSignature: vi.fn(),
          verifyAuditSourceCommitmentSignature: vi.fn(),
          verifyAnchorReceipt: vi.fn(),
        },
        reconcileSignature: ({ fence }) => reconcile(race.lookup(fence)),
        reconcileBundleAnchor: () => submit.mock.calls.length
          ? { disposition: "present" }
          : { disposition: "authoritatively-absent", reason: "no anchor" },
        reconcileBindingPublication: () => ({ disposition: "published" }),
      });
    }, {
      sellerTimer,
      refused: "seller bundle session lease unavailable: lease-held",
      failed: renewalFailure,
      resumed: { state: "finalised" },
    });
    expect(submit).toHaveBeenCalledTimes(1);
    expect((await load(race.store)).phase).toBe("seller:finalised");
  },
);
