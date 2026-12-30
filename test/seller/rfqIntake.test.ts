import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import type {
  IdentityBundle, Listing, PayeeBoundAgreementDocument,
} from "../../src/artifacts/types.js";
import { baseUnits, canonicalize, contentHash, sha256Hex } from "../../src/canonical/index.js";
import { identityBundleHash } from "../../src/identity/bundle.js";
import * as commitment from "../../src/negotiate/commitment.js";
import { validateRfqProposal } from "../../src/negotiate/rfq.js";
import {
  sellerFulfilmentAuditSourceHash, type SellerFulfilmentAuditSourceV1,
} from "../../src/seller/fulfilmentAuditSource.js";
import {
  createInMemorySellerReceiptStore,
  isValidSellerReceiptClaim,
  sellerFulfilmentCandidateHash,
  sellerPreparedArtifactHash,
  verifySellerPaymentIntake,
  type DemosTransferObservation,
  type SellerFulfilmentHandoff,
  type SellerPaymentIntakeDeps,
  type SellerPaymentIntakeInput,
  type SellerReceiptClaim,
  type SellerReceiptStore,
} from "../../src/seller/paymentIntake.js";
import { createFsSellerReceiptStore } from "../../src/seller/receiptStoreFs.js";
import { classifyPurchase } from "../../src/wire/negotiatedListing.js";

const generatedAt = 1_000;
const committedAt = generatedAt + 100;
const duration = 21_600;
const deadline = generatedAt + duration * 1_000;
const includedAt = committedAt + 50;
const rail = { railId: "demos-native:DEM", railVersion: 1 };
const txHash = sha256Hex("transfer");
const payer = sha256Hex("buyer");
const payee = sha256Hex("seller");
const job = "01J8ME0SXKQ4T9V2RC5HJ6WX7D";
const otherJob = "01J8ME0SXKQ4T9V2RC5HJ6WX7E";
const hash = (value: unknown) => sha256Hex(canonicalize(value));
const price = (amount: string) => ({ amount, currency: "DEM" });
const reference = (locator: string, digest = sha256Hex(locator)) => ({
  anchor: { kind: "storage-program" as const, locator }, contentHash: digest,
});

// The fixture readers attest the signatures. Each marker follows its own document.
function marker(party: string, digest: string) {
  return Buffer.from(sha256Hex(party + digest).repeat(2), "hex").toString("base64url");
}

function bundle(address: string): IdentityBundle {
  const ref = "did:demos:agent:" + address;
  return {
    bundleVersion: "1", presentedBy: ref, presentedAt: 100, claims: [{ ref }],
    presentation: { kind: "per-claim", signatures: [{ ref, signature: "c2ln" }] },
  };
}

const buyer = bundle(payer);
const seller = bundle(payee);
const parties = [buyer, seller].map((identity, i) => ({
  role: i === 0 ? "buyer" as const : "seller" as const,
  bundleHash: identityBundleHash(identity), primaryClaim: identity.presentedBy,
  vetRecordRef: reference("vet-" + i),
}));

type Included = Extract<DemosTransferObservation, { status: "included" }>;
type Changes = {
  jobId?: string;
  listing?: (listing: Listing) => void;
  agreement?: (agreement: PayeeBoundAgreementDocument) => void;
  observation?: Partial<Included>;
  input?: Partial<SellerPaymentIntakeInput>;
};

function fixture(changes: Changes = {}, store: SellerReceiptStore = createInMemorySellerReceiptStore()) {
  const jobId = changes.jobId ?? job;
  const pricing = {
    kind: "negotiable" as const, bandCenter: price("2.5"), minPct: 20, maxPct: 10,
  };
  const proposal = (amount: string) =>
    validateRfqProposal({ rfqProposalVersion: "1", price: price(amount) }, pricing);
  const offer = proposal("2.1");
  const counter = proposal("2.3");
  const accept = { jobId, offer, counter, accepted: counter.price };
  const listing: Listing = {
    dacsVersion: "1", listingId: "report", listingVersion: 1,
    seller: { identity: seller, displayName: "Seller", publicEndpoint: "https://seller.example" },
    offering: {
      title: "Report", description: "A report", category: "data", tags: ["report"],
      deliverable: { kind: "storage-program", accessModel: "public" },
    },
    buyerRequirement: { requirementVersion: "1", required: [] },
    pipeline: [
      { kind: "negotiate-rfq", parameters: { maxTurns: 4, timeoutSec: 300, rfqInitiator: "buyer" } },
      { kind: "commit-payee-bound-agreement" },
      { kind: "pay-dem", parameters: { rail: rail.railId } },
      { kind: "deliver-storage-program" },
    ],
    pricing, acceptedRails: [{ ...rail }],
    terms: { deadlineSecAfterCommit: duration, transcriptDisclosurePolicy: "none" },
    validity: { notBefore: 0, notAfter: committedAt },
    signature: { algorithm: "ed25519", signer: seller.presentedBy, value: "c2ln" },
  };
  changes.listing?.(listing);
  const pin = {
    listingId: listing.listingId, version: listing.listingVersion, contentHash: contentHash({ ...listing }),
  };
  listing.signature.value = marker(seller.presentedBy, pin.contentHash);
  const agreement: PayeeBoundAgreementDocument = {
    payeeBoundAgreementVersion: "1", jobId, listingRef: pin, parties,
    derivedFromPattern: "rfq", derivedFromChannel: { subnet: "talk", lastMessageHash: hash(accept) },
    generatedAt, signatures: [],
    terms: {
      price: { ...accept.accepted }, deadline, rail: { ...rail },
      deliverable: { deliverableType: "storage-program", hash: hash(listing.offering.deliverable) },
      payoutBindings: [{ railId: rail.railId, phaseIndex: 2, payeeAddress: payee }],
    },
  };
  changes.agreement?.(agreement);
  const agreementHash = contentHash({ ...agreement });
  agreement.signatures = parties.map(({ primaryClaim }) => ({
    party: primaryClaim, algorithm: "ed25519", value: marker(primaryClaim, agreementHash),
  }));
  const record = { jobId, agreementHash, listingRef: pin, signer: seller.presentedBy };
  const input: SellerPaymentIntakeInput = {
    jobId, phaseIndex: 2, railId: rail.railId, payerPayingKey: buyer.presentedBy,
    receipt: { kind: "pay-dem", txHash }, ...changes.input,
  };
  const observation: Included = {
    status: "included", execution: "executed", payer, payee, txHash, blockNumber: 8,
    amountOs: "2300000000", includedAt, ...changes.observation,
  };
  const claim = vi.fn(store.claim.bind(store));
  const consumePermit = vi.fn(store.consumePermit.bind(store));
  const unused = async (): Promise<never> => { throw new Error("Unexpected rail"); };
  const deps: SellerPaymentIntakeDeps = {
    resolveCommittedAgreement: async () => ({
      disposition: "verified", agreement: { ...agreement }, agreementHash, railRegistryVersion: 1,
      commitment: {
        ...record, finality: "finalized", committedAt, ref: commitment.finalityCommitmentAddress(jobId),
        contentHash: hash({ ...record, pattern: agreement.derivedFromPattern }),
      },
    }),
    resolveListingAtCommit: async () => ({
      rawListing: { ...listing },
      validation: {
        disposition: "verified", step: 9, reason: "verified", listing,
        listingContentHash: pin.contentHash, revocation: "absent",
        railResolution: { disposition: "verified", reason: "verified" },
      },
    }),
    resolveRail: async () => ({
      disposition: "verified", railRegistryVersion: 1,
      rail: {
        ...rail, railType: "demos-native", phaseHandler: "pay-dem", availability: "live",
        network: { kind: "demos" }, asset: { kind: "native-dem", symbol: "DEM", decimals: 9 },
        parameters: {},
      },
    }),
    resolveIdentityBundle: async (digest) => ({
      disposition: "verified", bundle: digest === identityBundleHash(buyer) ? buyer : seller,
    }),
    observeDemosTransfer: async () => observation,
    resolvePayerAddress: unused, resolvePayeeDestination: unused, observeX402Transfer: unused,
    verifyX402ReceiptExtensions: unused, classifyX402SettlementChain: unused,
    receiptStore: { claim, consumePermit },
  };
  return {
    listing, pin, agreement, agreementHash, observation, deps, claim, consumePermit,
    verify: () => verifySellerPaymentIntake(input, deps),
  };
}

function evidence(jobId: string, time = includedAt) {
  return {
    evidenceVersion: "1", jobId, phase: "pay-dem", outcome: "success",
    paymentTxRefs: [{ kind: "demos", txHash, blockNumber: 8 }],
    paymentAmount: price("2.3"),
    settlementFinality: { model: "bft-final", finalityObservedAt: time }, observedAt: time,
  };
}

async function refused(ctx: ReturnType<typeof fixture>, reason: string, disposition = "rejected") {
  const saved = structuredClone(ctx.agreement);
  const result = await ctx.verify();
  expect(result).toEqual({ disposition, fulfilment: "none", reason });
  expect(ctx.claim).not.toHaveBeenCalled();
  expect(ctx.consumePermit).not.toHaveBeenCalled();
  expect(ctx.agreement).toEqual(saved);
}

describe("Negotiated payment intake", () => {
  it("binds the exact accepted price and block to the payment evidence", async () => {
    const ctx = fixture();
    expect(classifyPurchase({ disposition: "verified", listing: ctx.listing, pin: ctx.pin }))
      .toMatchObject({ kind: "rfq", range: { lower: "2", upper: "2.8" } });
    const top = baseUnits("2.4", 9);
    expect(BigInt(baseUnits(ctx.agreement.terms.price.amount, 9))).toBeLessThanOrEqual(BigInt(top));
    const result = await ctx.verify();
    expect(result).toMatchObject({
      disposition: "verified", fulfilment: "claim", reason: "payment-verified",
      agreementHash: ctx.agreementHash, listingRef: ctx.pin, phaseIndex: 2,
      settlementId: "demos:" + txHash, commitment: { finalizedAt: committedAt },
      evidenceHash: hash(evidence(job)), evidenceInput: evidence(job),
    });
    expect(result.evidenceInput).toEqual(evidence(job));
    expect(ctx.claim).toHaveBeenCalledTimes(1);
    expect(ctx.consumePermit).not.toHaveBeenCalled();
  });

  it.each(["2299999999", "2300000001", "2500000000"])("refuses a send of %s OS", async (amountOs) => {
    await refused(fixture({ observation: { amountOs } }), "payment-amount-mismatch");
  });

  it.each(["payer", "payee", "txHash"] as const)("checks the observed %s", async (field) => {
    await refused(fixture({ observation: { [field]: sha256Hex("other") } }),
      field === "payee" ? "demos-transfer-payee-mismatch" : "demos-transfer-party-or-identity-mismatch");
  });

  it("requires the buyer's authorized paying identity", async () => {
    await refused(fixture({ input: { payerPayingKey: seller.presentedBy } }), "payer-paying-key-not-in-bundle");
  });

  it("requires the payment phase", async () => {
    await refused(fixture({ input: { phaseIndex: 1 } }), "phase-is-not-supported-payment");
  });

  it("requires the payment rail", async () => {
    await refused(fixture({ input: { railId: "other" } }), "phase-rail-mismatch");
  });

  it("holds an inclusion without execution", async () => {
    const ctx = fixture();
    delete ctx.observation.execution;
    await refused(ctx, "demos-execution-unconfirmed", "indeterminate");
  });

  it("holds a claim when the receipt store is unavailable", async () => {
    const ctx = fixture();
    ctx.claim.mockRejectedValueOnce(new Error("Unavailable"));
    expect(await ctx.verify()).toEqual({
      disposition: "indeterminate", fulfilment: "none", reason: "receipt-store-unavailable",
    });
    expect(ctx.claim).toHaveBeenCalledTimes(1);
    expect(ctx.consumePermit).not.toHaveBeenCalled();
  });

  it("holds an unavailable Listing read before observing the transfer", async () => {
    const ctx = fixture();
    vi.spyOn(ctx.deps, "resolveListingAtCommit").mockRejectedValueOnce(new Error("Unavailable"));
    const observe = vi.spyOn(ctx.deps, "observeDemosTransfer");
    await refused(ctx, "listing-resolution-unavailable", "indeterminate");
    expect(observe).not.toHaveBeenCalled();
  });

  it("holds a pending transfer", async () => {
    const ctx = fixture();
    ctx.deps.observeDemosTransfer = async () => ({ status: "pending" });
    await refused(ctx, "demos-pending", "indeterminate");
  });

  it("holds unreadable send amounts", async () => {
    const ctx = fixture();
    ctx.deps.observeDemosTransfer = async () => ({ status: "unavailable", code: "amount-unreadable", payer, payee });
    await refused(ctx, "demos-amount-unreadable", "indeterminate");
  });

  it("refuses inclusion before the commitment", async () => {
    await refused(fixture({ observation: { includedAt: committedAt - 1 } }), "payment-before-finalized-commitment");
  });

  it("refuses inclusion after the deadline", async () => {
    await refused(fixture({ observation: { includedAt: deadline + 1 } }), "payment-after-deadline");
  });

  it.each([committedAt, committedAt + 1, deadline - 1, deadline])("accepts inclusion at %i", async (time) => {
    const ctx = fixture({ observation: { includedAt: time } });
    expect(await ctx.verify()).toMatchObject({ fulfilment: "claim", evidenceInput: evidence(job, time) });
    expect(ctx.claim).toHaveBeenCalledTimes(1);
  });

  it("requires a matching RFQ artifact", async () => {
    const fixed = vi.spyOn(commitment, "validateFixedPriceAgreementBinding");
    try {
      await refused(fixture({ agreement(a) { a.derivedFromPattern = "fixed-price"; } }),
        "agreement-listing-conformance-failed");
      expect(fixed).not.toHaveBeenCalled();
    } finally {
      fixed.mockRestore();
    }
  });

  it("checks the negotiation phase before RFQ binding", async () => {
    const rfq = vi.spyOn(commitment, "validateRfqAgreementBinding");
    try {
      await refused(fixture({ listing(l) { l.pipeline[0] = { kind: "negotiate-fixed-price" }; } }),
        "agreement-listing-conformance-failed");
      expect(rfq).not.toHaveBeenCalled();
    } finally {
      rfq.mockRestore();
    }
  });

  it("limits RFQ intake to negotiable pricing", async () => {
    const rfq = vi.spyOn(commitment, "validateRfqAgreementBinding");
    try {
      await refused(fixture({ listing(l) { l.pricing = { kind: "metered", unit: "report", unitPrice: price("2.3") }; } }),
        "agreement-listing-conformance-failed");
      expect(rfq).not.toHaveBeenCalled();
    } finally {
      rfq.mockRestore();
    }
  });

  it("requires a buyer-initiated negotiation", async () => {
    await refused(fixture({ listing(l) { l.pipeline[0]!.parameters!.rfqInitiator = "seller"; } }),
      "agreement-listing-conformance-failed");
  });

  it("requires the native rail version", async () => {
    await refused(fixture({
      listing(l) { l.acceptedRails![0]!.railVersion = 2; },
      agreement(a) { a.terms.rail!.railVersion = 2; },
    }), "agreement-listing-conformance-failed");
  });

  it("requires a single payout for the payment phase", async () => {
    await refused(fixture({ agreement(a) {
      a.terms.payoutBindings.push({ ...a.terms.payoutBindings[0]!, phaseIndex: 3 });
    } }), "agreement-listing-conformance-failed");
  });

  it("requires a negotiated price within the pinned band", async () => {
    await refused(fixture({ agreement(a) { a.terms.price = price("2.9"); } }),
      "agreement-listing-conformance-failed");
  });

  it.each([
    ["centre precision", "2.5000000001", 90, 900, "2.3"],
    ["centre notation", "2.50", 20, 10, "2.3"],
    ["upper bound", "999999999999999999", 99.9999999999, 10, "1000000"],
    ["lower bound", "2.5", 99, 10, "2.3"],
    ["zero price", "2.5", 20, 10, "0"],
    ["price precision", "2.5", 20, 10, "2.3000000001"],
    ["price ceiling", "9007199.254740992", 0, 0, "9007199.254740992"],
  ] as const)("checks the %s before settlement", async (_, centre, minPct, maxPct, amount) => {
    const ctx = fixture({
      listing(l) { l.pricing = { kind: "negotiable", bandCenter: price(centre), minPct, maxPct }; },
      agreement(a) { a.terms.price = price(amount); },
    });
    const observe = vi.spyOn(ctx.deps, "observeDemosTransfer");
    await refused(ctx, "agreement-listing-conformance-failed");
    expect(observe).not.toHaveBeenCalled();
  });

  it.each([
    ["0.000000001", "0.000000001", "1"],
    ["9007199.254740992", "9007199.254740991", "9007199254740991"],
  ])("accepts a payable boundary in the band centred at %s", async (centre, amount, amountOs) => {
    const ctx = fixture({
      listing(l) { l.pricing = { kind: "negotiable", bandCenter: price(centre), minPct: 1, maxPct: 0 }; },
      agreement(a) { a.terms.price = price(amount); },
      observation: { amountOs },
    });
    expect(await ctx.verify()).toMatchObject({ disposition: "verified", fulfilment: "claim" });
    expect(ctx.claim).toHaveBeenCalledTimes(1);
  });

  it("checks listing validity at the committed block", async () => {
    await refused(fixture({ listing(l) { l.validity.notAfter = committedAt - 1; } }),
      "agreement-listing-conformance-failed");
  });

  it("checks the finalized agreement hash before settlement", async () => {
    const ctx = fixture();
    const read = ctx.deps.resolveCommittedAgreement;
    ctx.deps.resolveCommittedAgreement = async (id) => {
      const result = await read(id);
      if (result.disposition === "verified") result.commitment.agreementHash = sha256Hex("other");
      return result;
    };
    await refused(ctx, "commitment-agreement-mismatch");
  });
});

async function rfqClaim(jobId = job): Promise<SellerReceiptClaim> {
  const ctx = fixture({ jobId });
  expect(await ctx.verify()).toMatchObject({ fulfilment: "claim" });
  return structuredClone(ctx.claim.mock.calls[0]![0]);
}

describe("Negotiated receipt claims", () => {
  it("uses one pattern read for both shape and rail checks", async () => {
    const claim = await rfqClaim();
    claim.authorization.railId = "other";
    const get = vi.fn().mockReturnValueOnce("rfq");
    Object.defineProperty(claim, "derivedFromPattern", { enumerable: true, get });
    expect(isValidSellerReceiptClaim(claim)).toBe(false);
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("requires an own RFQ tag on a tagged claim", async () => {
    const claim = await rfqClaim();
    expect(claim.derivedFromPattern).toBe("rfq");
    for (const derivedFromPattern of ["fixed-price", "sealed-envelope", undefined]) {
      expect(isValidSellerReceiptClaim({ ...claim, derivedFromPattern })).toBe(false);
    }
    delete claim.derivedFromPattern;
    expect(isValidSellerReceiptClaim(Object.setPrototypeOf(claim, { derivedFromPattern: "rfq" }))).toBe(false);
  });

  it.each(["rail", "phase index", "payment evidence"])("checks the RFQ %s", async (field) => {
    const claim = await rfqClaim();
    const auth = claim.authorization;
    if (field === "rail") {
      auth.railId = "other";
    } else if (field === "phase index") {
      claim.phaseIndex = auth.phaseIndex = 1;
    } else {
      claim.settlementId = auth.settlementId = `evm:1:${txHash}:0`;
      auth.settlementIdentity = { kind: "evm", chainId: 1, txHash, logIndex: 0, includedAt };
      auth.evidenceInput.phase = "pay-x402";
      auth.evidenceInput.paymentTxRefs = [{
        kind: "x402-event", httpResource: "https://seller.example/pay", paymentReceiptHash: hash("receipt"),
        settlementTxHash: txHash, chainId: 1, logIndex: 0, protocolVersion: "2",
      }];
      auth.evidenceInput.settlementFinality = { model: "block-depth", finalityBlocks: 1, finalityObservedAt: includedAt };
      claim.evidenceHash = auth.evidenceHash = hash(auth.evidenceInput);
    }
    expect(isValidSellerReceiptClaim(claim)).toBe(false);
    delete claim.derivedFromPattern;
    expect(isValidSellerReceiptClaim(claim)).toBe(true);
  });
});

function handoff(ctx: ReturnType<typeof fixture>, claim: SellerReceiptClaim): SellerFulfilmentHandoff {
  const { jobId, authorization, settlementId, evidenceHash } = claim;
  const { agreementHash, commitment, listingRef } = authorization;
  const paymentRef = reference("payment-" + jobId, evidenceHash);
  const auditSource: SellerFulfilmentAuditSourceV1 = {
    sourceVersion: "1", provenanceProfile: "dacs-sdk-operational-v1",
    session: {
      recordVersion: "1", jobId, state: "settle-pending", listingRef,
      parties: [...parties, { ...parties[1]!, role: "orchestrator" }],
      pipeline: ctx.listing.pipeline, startedAt: generatedAt, lastUpdatedAt: includedAt,
      recipeRegistryVersion: 1, railRegistryVersion: 1,
      phaseResults: ctx.listing.pipeline.slice(0, 3).map((step, index) => ({
        index, step, invokedAt: [generatedAt, committedAt, includedAt][index]!,
        result: {
          ok: true, contextDelta: {},
          ...(index === 2 ? { txRefs: authorization.evidenceInput.paymentTxRefs, attestationRef: paymentRef } : {}),
        },
        contextDelta: {},
      })),
    },
    artifacts: {
      agreementCommitment: reference(commitment.ref, commitment.contentHash),
      vetRecords: [], vetRequirements: [], settlementEvidence: [paymentRef],
    },
  };
  const shared = {
    jobId, agreementHash, agreementRef: agreementHash, commitmentRef: commitment.ref,
    authorizationHash: hash(authorization), fulfilmentId: "delivery-" + jobId,
    paymentPhaseIndex: 2, deliveryPhaseIndex: 3, phase: "deliver-storage-program" as const,
    logicalAddress: "dacs4:deliverable:" + jobId, deliveryInvokedAt: includedAt,
    deliverableSpecHash: ctx.agreement.terms.deliverable.hash,
    auditSourceHash: sellerFulfilmentAuditSourceHash(auditSource),
  };
  const artifact = {
    kind: shared.phase, cleartextPayload: { report: 1 }, anchoredValue: { report: 1 },
    access: { model: "public" },
  };
  const candidate = {
    status: "prepared" as const, validatedAt: includedAt,
    artifactHash: sellerPreparedArtifactHash(artifact), delivery: { artifact },
  };
  return {
    ...shared, handoffVersion: "2", settlementId, paymentEvidenceHash: evidenceHash,
    agreementViewHash: hash(ctx.agreement), validationFloorAt: includedAt,
    evidenceAuthority: { primaryClaim: seller.presentedBy, algorithm: "ed25519" },
    candidate, auditSource,
    auditSourceCommitment: {
      ...shared, commitmentVersion: "1", candidateHash: sellerFulfilmentCandidateHash(candidate),
      signature: { algorithm: "ed25519", signer: seller.presentedBy, value: marker(seller.presentedBy, hash(shared)) },
    },
  };
}

type Pattern = "rfq" | "fixed-price";

function purchase(pattern: Pattern, jobId: string, store: SellerReceiptStore) {
  if (pattern === "rfq") return fixture({ jobId }, store);
  return fixture({
    jobId,
    listing(l) {
      l.pipeline[0] = { kind: "negotiate-fixed-price" };
      l.pricing = { kind: "fixed", price: price("2.3") };
    },
    agreement(a) {
      a.derivedFromPattern = "fixed-price";
      delete a.derivedFromChannel;
    },
  }, store);
}

it("keeps the exact untagged fixed claim bytes", async () => {
  const ctx = purchase("fixed-price", job, createInMemorySellerReceiptStore());
  const { pin: listingRef, agreementHash } = ctx;
  const record = { jobId: job, agreementHash, listingRef, signer: seller.presentedBy, pattern: "fixed-price" };
  const evidenceInput = evidence(job);
  const evidenceHash = hash(evidenceInput);
  const settlementId = "demos:" + txHash;
  const expected = {
    settlementId, jobId: job, phaseIndex: 2, observedAt: includedAt, evidenceHash,
    authorization: {
      jobId: job, phaseIndex: 2, agreementHash, listingRef, railId: rail.railId, railRegistryVersion: 1,
      commitment: {
        ref: commitment.finalityCommitmentAddress(job), contentHash: hash(record),
        finalizedAt: committedAt, signer: seller.presentedBy,
      },
      settlementId, settlementIdentity: { kind: "demos", txHash, blockNumber: 8, includedAt },
      evidenceInput, payoutBindingTier: 1, evidenceHash,
    },
  };
  expect(await ctx.verify()).toMatchObject({ fulfilment: "claim" });
  const claim = ctx.claim.mock.calls[0]![0];
  expect(claim).not.toHaveProperty("derivedFromPattern");
  expect(JSON.stringify(claim)).toBe(JSON.stringify(expected));
});

async function receiptDirectory() {
  const dir = await mkdtemp(join(tmpdir(), "rfq-store-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

describe.each(["memory", "file"])("%s receipt store", (kind) => {
  it.each([
    ["rfq", job, otherJob], ["rfq", otherJob, job],
    ["fixed-price", job, otherJob], ["fixed-price", otherJob, job],
  ] as const)("retains the first %s claim for %s across consumption", async (pattern, first, second) => {
    const dir = kind === "file" ? await receiptDirectory() : undefined;
    const store = dir ? await createFsSellerReceiptStore({ dir }) : createInMemorySellerReceiptStore();
    const ctx = purchase(pattern, first, store);
    const original = await ctx.verify();
    expect(original).toMatchObject({ fulfilment: "claim", jobId: first, settlementId: "demos:" + txHash });
    const permit = original.permitId!;
    const claim = ctx.claim.mock.calls[0]![0];
    const work = handoff(ctx, claim);
    const otherPattern = pattern === "rfq" ? "fixed-price" : "rfq";
    const competitors: [Pattern, string][] = [[otherPattern, first], [otherPattern, second]];
    if (pattern === "rfq") competitors.push(["rfq", second]);

    for (const consumed of [false, true]) {
      const current = dir ? await createFsSellerReceiptStore({ dir }) : store;
      for (const [challenger, jobId] of competitors) {
        const result = await purchase(challenger, jobId, current).verify();
        expect(result).toEqual({
          disposition: "rejected", fulfilment: "none",
          reason: jobId === first ? "settlement-authorization-scope-conflict" : "settlement-identity-replay",
          ...(consumed ? { consumedAuthorization: claim.authorization } : {}),
        });
      }
      const replay = purchase(pattern, first, current);
      expect(await replay.verify()).toEqual({
        ...original, fulfilment: "already-claimed",
        reason: consumed ? "payment-already-consumed" : "payment-already-claimed",
      });
      expect(JSON.stringify(replay.claim.mock.calls[0]![0])).toBe(JSON.stringify(claim));
      expect(await current.inspectPermit(permit)).toMatchObject({
        status: consumed ? "already-consumed" : "available", claim,
      });
      expect(await current.consumePermit(permit, work)).toEqual({
        status: consumed ? "already-consumed" : "consumed", claim, handoff: work,
      });
    }
  });
});

it("issues one RFQ permit to two simultaneous jobs on open file stores", async () => {
  const dir = await receiptDirectory();
  const left = await createFsSellerReceiptStore({ dir });
  const right = await createFsSellerReceiptStore({ dir });
  const a = await rfqClaim(job);
  const b = await rfqClaim(otherJob);
  const [first, second] = await Promise.all([left.claim(a), right.claim(b)]);
  const [winner, loser, claim] = first.status === "claimed" ? [first, second, a] : [second, first, b];
  expect(winner).toMatchObject({ status: "claimed", claim });
  expect(loser).toEqual({ status: "conflict", reason: "lower-priority", existing: claim });
  if (winner.status !== "claimed") throw new Error("Missing permit");
  for (const store of [left, right]) {
    expect(await store.inspectPermit(winner.permitId)).toEqual({ status: "available", claim });
  }
});

it("keeps the original permit and delivers once across jobs and restarts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rfq-receipts-"));
  const state = () => readFile(join(dir, "seller-receipts.json"), "utf8");
  const delivered: string[] = [];
  try {
    // The competing job sorts first under the evidence hash tie-break.
    const [first, second] = [job, otherJob].sort((a, b) =>
      hash(evidence(a)) < hash(evidence(b)) ? 1 : -1);
    const store = await createFsSellerReceiptStore({ dir });
    const ctx = fixture({ jobId: first }, store);
    const original = await ctx.verify();
    expect(original).toMatchObject({ fulfilment: "claim", jobId: first, reason: "payment-verified" });
    const permit = original.permitId!;
    const claim = ctx.claim.mock.calls[0]![0];
    const work = handoff(ctx, claim);
    for (const consumed of [false, true]) {
      const saved = await state();
      for (const current of [store, await createFsSellerReceiptStore({ dir })]) {
        const replay = await fixture({ jobId: first }, current).verify();
        expect(replay).toEqual({
          ...original, fulfilment: "already-claimed",
          reason: consumed ? "payment-already-consumed" : "payment-already-claimed",
        });
        const competing = await fixture({
          jobId: second, input: { receipt: { kind: "pay-dem", txHash: "0x" + txHash.toUpperCase() } },
        }, current).verify();
        expect(competing).toMatchObject({
          disposition: "rejected", fulfilment: "none", reason: "settlement-identity-replay",
        });
        expect(competing).not.toHaveProperty("permitId");
        for (const observation of [{ includedAt: includedAt - 1 }, { blockNumber: 9 }]) {
          const changed = await fixture({ jobId: first, observation }, current).verify();
          expect(changed).toMatchObject({
            disposition: "rejected", fulfilment: "none", reason: "settlement-authorization-scope-conflict",
          });
          expect(changed).not.toHaveProperty("permitId");
        }
        const missing = fixture({ jobId: first }, current);
        missing.deps.resolveCommittedAgreement = async () => ({ disposition: "indeterminate", reason: "missing" });
        await refused(missing, "agreement-missing", "indeterminate");
        expect(await state()).toBe(saved);
        expect(await current.inspectPermit(permit)).toMatchObject({
          status: consumed ? "already-consumed" : "available", claim,
        });
      }
      const restarted = await createFsSellerReceiptStore({ dir });
      const result = await restarted.consumePermit(permit, work);
      expect(result).toEqual({ status: consumed ? "already-consumed" : "consumed", claim, handoff: work });
      if (result.status === "consumed") delivered.push(result.claim.jobId);
    }
    expect(delivered).toEqual([first]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
