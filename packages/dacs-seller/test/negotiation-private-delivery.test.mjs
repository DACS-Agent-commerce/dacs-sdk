import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ARTIFACT_SEPARATORS, canonicalize, compositeVerificationAddress, contentHash, ed25519Sign,
  finalityCommitmentAddress, identityBundleHash, privateKeyFromSeed, publicKeyFromSeed,
  rawPublicKey, sha256Hex, signComponentArtifact, signedBytes,
} from '@kynesyslabs/dacs';
import { deriveRfqAgreement } from '@kynesyslabs/dacs/negotiate';
await import('./helpers/kit-guard-fixture.mjs');
const { addressForClaim } = await import('../src/dacs/demos-claims.mjs');
const {
  buildTalkDeliverableReport, buildTalkDeliveryBinding, createPrivateDeal,
  publicDeliveryProblem,
} = await import('../src/dacs/negotiation/private-delivery.mjs');
const {
  createDemDeliveryContext, resolveDemDeliverySellerContext,
} = await import('../src/dacs/dem-delivery-context-consumer.mjs');
const { createPlannedAgreementReader, plannedStateRecords } = await import('../src/dacs/seller-planned-agreement.mjs');
const { SELLER_RFQ_CONTEXT_SCOPE_KEYS } = await import('../src/dacs/seller-transport-auth.mjs');
const { protocolFixture, buyer: fxBuyer, seller: fxSeller, JOB: FX_JOB, NOW: FX_NOW } = await import('./helpers/protocol-fixture.mjs');

const JOB_ID = '01' + 'D'.repeat(24);
const GENERATED_AT = Date.UTC(2026, 2, 1);
const TIMEOUT_MS = 300_000;
const B_TIME = GENERATED_AT + TIMEOUT_MS + 30_000;
const CLOSED_AT = GENERATED_AT + 30_000;
const SESSION_END = B_TIME + 1_800_000;
const DEADLINE_SEC = 21_600;
const LIVE_CHAIN = 'chain-live-delivery';
const RAIL = { railId: 'demos-native:DEM', railVersion: 1 };
const PRICING = { kind: 'negotiable', bandCenter: { amount: '2.5', currency: 'DEM' }, minPct: 20, maxPct: 12 };
const ENDPOINT = 'https://seller-delivery.test.invalid';
const TX_HASH = '33'.repeat(32);
const CLAIM_ID = 'claim-delivery-one';

function seeded(byte) {
  const seed = Uint8Array.from(Buffer.alloc(32, byte));
  const raw = Buffer.from(rawPublicKey(publicKeyFromSeed(seed))).toString('hex');
  return {
    claim: `did:demos:agent:${raw}`,
    sign: bytes => Buffer.from(ed25519Sign(bytes, privateKeyFromSeed(seed))).toString('base64url'),
    signBytes: bytes => Buffer.from(ed25519Sign(bytes, privateKeyFromSeed(seed))),
  };
}

function partyFor(signer, verifier, locator) {
  const identityBundle = {
    bundleVersion: '1', presentedBy: signer.claim, presentedAt: GENERATED_AT - 1_000,
    claims: [{ ref: signer.claim }],
    presentation: { kind: 'per-claim', signatures: [{ ref: signer.claim, signature: 'proof' }] },
  };
  const vetRecordRef = { anchor: { kind: 'storage-program', locator }, contentHash: sha256Hex(locator), signer: verifier.claim };
  return {
    input: { identityBundle, vetRecordRef },
    binding: { primaryClaim: signer.claim, vetRecordRef, bundleHash: identityBundleHash(identityBundle) },
  };
}

function buildFixture() {
  const buyer = seeded(0x41);
  const seller = seeded(0x42);
  const sellerBundle = {
    bundleVersion: '1', presentedBy: seller.claim, presentedAt: Date.UTC(2026, 0, 1),
    claims: [{ ref: seller.claim }],
    presentation: { kind: 'per-claim', signatures: [{ ref: seller.claim, signature: seller.sign(Buffer.from('id-proof', 'utf8')) }] },
  };
  const unsigned = {
    dacsVersion: '1', listingVersion: 1, listingId: 'rfq-delivery',
    seller: {
      identity: structuredClone(sellerBundle),
      displayName: 'RFQ Piece 9', publicEndpoint: ENDPOINT,
    },
    offering: {
      title: 'Piece 9 Report', description: 'Private price talk report', category: 'data.test', tags: ['report'],
      deliverable: { kind: 'storage-program', accessModel: 'public' },
    },
    buyerRequirement: { requirementVersion: '1', required: [] },
    pricing: PRICING,
    acceptedRails: [RAIL],
    pipeline: [
      { kind: 'negotiate-rfq', parameters: { maxTurns: 4, timeoutSec: TIMEOUT_MS / 1000, rfqInitiator: 'buyer' } },
      { kind: 'commit-payee-bound-agreement' },
      { kind: 'pay-dem', parameters: { rail: RAIL.railId } },
      { kind: 'deliver-storage-program' },
    ],
    terms: { deadlineSecAfterCommit: DEADLINE_SEC },
    validity: { notBefore: Date.UTC(2026, 0, 1), notAfter: Date.UTC(2027, 0, 1) },
  };
  const listingHash = contentHash(unsigned);
  const listing = {
    ...unsigned,
    signature: {
      algorithm: 'ed25519', signer: seller.claim,
      value: seller.sign(Buffer.from(`dacs-listing:v1:${listingHash}`, 'utf8')),
    },
  };
  const pin = { listingId: listing.listingId, version: listing.listingVersion, contentHash: listingHash };
  const verifiedListing = { disposition: 'verified', listing, pin };
  const bParty = partyFor(buyer, seller, compositeVerificationAddress(JOB_ID, buyer.claim));
  const sVetRef = { anchor: { kind: 'storage-program', locator: compositeVerificationAddress(JOB_ID, seller.claim) }, contentHash: sha256Hex(compositeVerificationAddress(JOB_ID, seller.claim)), signer: buyer.claim };
  const sParty = {
    input: { identityBundle: structuredClone(sellerBundle), vetRecordRef: sVetRef },
    binding: { primaryClaim: seller.claim, vetRecordRef: sVetRef, bundleHash: identityBundleHash(sellerBundle) },
  };
  const channelId = sha256Hex('channel-delivery-secret');
  const lastMessageHash = sha256Hex(JSON.stringify([channelId, '2.1', '2.3', 'accept', 2]));
  const rfqSession = {
    rfqSessionVersion: '1', status: 'accepted', jobId: JOB_ID, channelId, listingPin: pin,
    buyer: bParty.binding, seller: sParty.binding, pricing: PRICING, initiator: 'buyer',
    maxTurns: 4, timeoutMs: TIMEOUT_MS, startedAt: GENERATED_AT - 1_000, awaitingSince: GENERATED_AT - 1,
    expectedSender: buyer.claim, turnCount: 2, lastSequence: 3, lastMessageHash,
    standingProposal: { rfqProposalVersion: '1', price: { amount: '2.3', currency: 'DEM' }, proposer: seller.claim, sequence: 2 },
    agreed: { amount: '2.3', currency: 'DEM', sequence: 3, messageHash: lastMessageHash },
  };
  const payoutBindings = [{ railId: RAIL.railId, phaseIndex: 2, payeeAddress: addressForClaim(seller.claim) }];
  const draft = deriveRfqAgreement({
    verifiedListing, buyer: bParty.input, seller: sParty.input, selectedRail: RAIL,
    payoutBindings, session: rfqSession, generatedAt: GENERATED_AT,
  });
  const unsignedHash = contentHash({ ...draft });
  const agreementBytes = signedBytes('dacs-payee-bound-agreement:v1:', unsignedHash);
  const signers = new Map([[buyer.claim, buyer], [seller.claim, seller]]);
  const agreement = structuredClone({
    ...draft,
    signatures: draft.parties.map(({ primaryClaim }) => ({
      party: primaryClaim, algorithm: 'ed25519', value: signers.get(primaryClaim).sign(agreementBytes),
    })),
  });
  const agreementHash = contentHash(agreement);
  const logicalAddress = finalityCommitmentAddress(JOB_ID);
  const commitment = {
    jobId: JOB_ID, agreementHash, pattern: 'rfq', chain: LIVE_CHAIN,
    logicalAddress, commitmentHash: sha256Hex(`commit-${JOB_ID}`), verified: true,
  };
  const payment = {
    fresh: true, verified: true, txHash: TX_HASH, payer: buyer.claim,
    amountOs: '2300000000', phase: 'pay-dem', rail: RAIL.railId,
    payee: payoutBindings[0].payeeAddress, includedAt: SESSION_END - 1,
    agreementHash, commitmentAddress: logicalAddress, claimId: CLAIM_ID,
  };
  const authority = { verifiedListing, buyer: bParty.input, seller: sParty.input, selectedRail: RAIL, payoutBindings };
  const scope = {
    source: 'dacs-chatgpt-plugin/dem-delivery-context/v1',
    wallet: buyer.claim,
    jobId: JOB_ID,
    buyer: buyer.claim,
    seller: seller.claim,
    listingPin: pin,
    rail: RAIL,
    payee: payoutBindings[0].payeeAddress,
    buyerBundleHash: identityBundleHash(bParty.input.identityBundle),
  };
  assert.deepEqual(Object.keys(scope).sort(), [...SELLER_RFQ_CONTEXT_SCOPE_KEYS].sort());
  return { buyer, seller, listing, pin, verifiedListing, bParty, sParty, rfqSession, agreement, agreementHash, logicalAddress, commitment, payment, authority, scope };
}

const savedDeal = (fx, closedAt = CLOSED_AT) => createPrivateDeal({
  boundAgreementHashOf: () => fx.agreementHash,
  resolveAgreement: async (id, hash) => id === JOB_ID && hash === fx.agreementHash
    ? { ok: true, value: { agreement: fx.agreement, agreementHash: fx.agreementHash, rfqSession: fx.rfqSession, closedAt } }
    : { ok: false, code: 'missing' },
});
const buildReport = (fx, text, changes = {}) => buildTalkDeliverableReport({ agreement: fx.agreement, listingPin: fx.pin, listingTitle: fx.listing.offering.title,
  settlementId: CLAIM_ID, producer: fx.seller.claim, produce: () => text, rfqSession: fx.rfqSession, ...changes });

test('the report and its binding use the saved signed Agreement terms and hold no talk or price', () => {
  const fx = buildFixture();
  const built = buildReport(fx, 'Delivered report body without price or talk.');
  assert.equal(built.ok, true, built.code);
  const { report } = built.value;
  const bound = buildTalkDeliveryBinding({ agreement: fx.agreement, listingPin: fx.pin, report, fulfilmentId: 'f1', rfqSession: fx.rfqSession });
  assert.equal(bound.ok, true, bound.code);
  // Public report has no talk data and no price fields; binding uses agreed price (2.3), not Listing bandCenter (2.5).
  assert.equal(publicDeliveryProblem(report, { kind: 'report', rfqSession: fx.rfqSession, agreement: fx.agreement }), null);
  assert.equal(publicDeliveryProblem(bound.value, { kind: 'binding', rfqSession: fx.rfqSession, agreement: fx.agreement }), null);
  assert.deepEqual(bound.value.purchaseAmount, { amount: '2.3', currency: 'DEM' });
});

test('refuses missing closedAt, missing ports, wrong pin, and talk/price leaks', async () => {
  const fx = buildFixture();
  assert.deepEqual(await savedDeal(fx, null).resolve(JOB_ID, fx.agreementHash), { ok: false, code: 'missing' });

  // Missing ports return runtime refusal, never a yes.
  const badDeal = createPrivateDeal({});
  assert.equal(badDeal.ok, false);
  assert.equal((await badDeal.resolve(JOB_ID, 'a'.repeat(64))).ok, false);

  // A talk value or price field in a public record is refused.
  assert.deepEqual(buildReport(fx, `leaked channel ${fx.rfqSession.channelId}`), { ok: false, code: 'talk_value_in_public_record' });
  assert.equal(publicDeliveryProblem({ ok: true, price: '2.3' }, { kind: 'report' }), 'price_field_in_public_record');
  assert.equal(publicDeliveryProblem({ ok: true, rfqSession: {} }, { kind: 'binding' }), 'talk_field_in_public_record');

  // Wrong Listing pin refuses report and binding builders.
  const listingPin = { ...fx.pin, version: 99 };
  assert.deepEqual(buildReport(fx, 'ok', { listingPin }), { ok: false, code: 'agreement' });
  assert.deepEqual(buildTalkDeliveryBinding({
    agreement: fx.agreement, listingPin,
    report: { jobId: JOB_ID, agreementHash: fx.agreementHash }, fulfilmentId: 'f1',
  }), { ok: false, code: 'agreement' });
});

test('privateDeal enables planned Agreement and delivery context for ranges while refusing when absent', async () => {
  const fx = buildFixture(), privateDeal = savedDeal(fx);
  const input = {
    jobId: JOB_ID, verifiedListing: fx.verifiedListing, buyer: fx.bParty.input, seller: fx.sParty.input,
    selectedRail: RAIL, payoutBindings: fx.authority.payoutBindings,
  };
  const outcome = { status: 200, text: JSON.stringify({ disposition: 'present', value: { input, scope: fx.scope } }) };
  const baseReader = {
    listing: fx.listing,
    admissionRecord: id => (id === JOB_ID ? { jobId: JOB_ID, buyer: fx.buyer.claim, seller: fx.seller.claim } : null),
    completedOutcomeOf: id => (id === JOB_ID ? outcome : null),
    records: {
      completedScope: ({ jobId, buyer }) => (jobId === JOB_ID && buyer === fx.buyer.claim ? fx.scope : null),
      retainedBody: id => (id === JOB_ID ? { scope: fx.scope } : null),
    },
    revalidate: async () => {},
  };

  // Without privateDeal, range planned Agreement refuses.
  const withoutDeal = createPlannedAgreementReader(baseReader);
  assert.equal((await withoutDeal({ jobId: JOB_ID })).kind, 'unavailable');

  // With privateDeal, range planned Agreement succeeds and matches the saved signed Agreement.
  const withDeal = createPlannedAgreementReader({ ...baseReader, privateDeal });
  const planned = await withDeal({ jobId: JOB_ID });
  assert.equal(planned.kind, 'present');
  assert.equal(planned.retained.agreementHash, fx.agreementHash);
  assert.equal(plannedStateRecords(planned).artifacts.length, 1);

  // resolveDemDeliverySellerContext refuses without privateDeal and succeeds with it.
  const cap = createDemDeliveryContext({
    authority: 'TEST-delivery', resolveBuyer: () => null,
    resolveSeller: () => ({ disposition: 'present', value: { input, vetRequirements: [] } }),
  });
  const missing = await resolveDemDeliverySellerContext(cap, { jobId: JOB_ID, listing: fx.listing, buyerBundle: fx.bParty.input.identityBundle });
  assert.equal(missing.disposition, 'rejected');
  const present = await resolveDemDeliverySellerContext(cap, { jobId: JOB_ID, listing: fx.listing, buyerBundle: fx.bParty.input.identityBundle, privateDeal });
  assert.equal(present.disposition, 'present');
});

test('fixed-price planned Agreement and delivery context stay unchanged without privateDeal', async () => {
  const f = await protocolFixture();
  const input = structuredClone(f.input);
  for (const [role, evaluated, verifier] of [['buyer', fxBuyer, fxSeller], ['seller', fxSeller, fxBuyer]]) {
    const record = await signComponentArtifact({
      recordVersion: '1', jobId: FX_JOB, evaluatedParty: evaluated.claim,
      bundleHash: identityBundleHash(input[role].identityBundle),
      requirementHash: sha256Hex(canonicalize({ requirementVersion: '1', required: [] })),
      freshness: [], supplementary: [], dealSpecific: [], overallDecision: 'pass', generatedAt: FX_NOW,
    }, ARTIFACT_SEPARATORS.CompositeVerificationRecord, { algorithm: 'ed25519', signer: verifier.claim, sign: verifier.signBytes });
    input[role].vetRecordRef = { ...input[role].vetRecordRef, contentHash: contentHash(record), signer: verifier.claim };
  }
  const cap = createDemDeliveryContext({
    authority: 'TEST-delivery-fixed', resolveBuyer: () => null,
    resolveSeller: () => ({ disposition: 'present', value: { input, vetRequirements: [] } }),
  });
  const fixedRes = await resolveDemDeliverySellerContext(cap, { jobId: FX_JOB, listing: f.listing, buyerBundle: f.buyerBundle, generatedAt: FX_NOW });
  assert.equal(fixedRes.disposition, 'present');
});
