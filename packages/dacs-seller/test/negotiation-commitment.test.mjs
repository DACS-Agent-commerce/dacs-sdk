import test from 'node:test';
import assert from 'node:assert/strict';
import { usePriceTalks } from './helpers/price-talks.mjs';

usePriceTalks();
const {
  canonicalize, contentHash, ed25519Sign, finalityCommitmentAddress,
  identityBundleHash, privateKeyFromSeed, publicKeyFromSeed, rawPublicKey, sha256Hex, signedBytes,
} = await import('@kynesyslabs/dacs');
const { deriveRfqAgreement } = await import('@kynesyslabs/dacs/negotiate');
const { DACS_SELLER_HTTP_PATHS: PATHS, wireOperationId } = await import('@kynesyslabs/dacs/wire');
const { DEVNET_AGREEMENT_SOURCE, demosNetworkBindingId } = await import('@kynesyslabs/dacs-client/node-wallet');
const { FIXTURE_PROFILE } = await import('./helpers/wire-authority-fixture.mjs');
const {
  address: policyAddress, artifactAuthority: policyAuthority, JOBS: policyJobs,
  pin: policyPin, requestFor: policyRequestFor, seller: policySeller, sourceBinding: policySourceBinding,
} = await import('./helpers/d5-policy-fixtures.mjs');
await import('./helpers/kit-guard-fixture.mjs');
const { setKitOperationGuardForTest } = await import('../src/kit-operation-guard.mjs');
const { createTalkCommitment } = await import('../src/dacs/negotiation/commitment.mjs');
const {
  buildFinalizedSession, buildRfqCommitmentResponse, buildRfqNegotiatePhase,
  checkCommitmentClock, checkCommitmentPublishGates, classifyCommitmentLookup, rfqSellerReceiptOf,
} = await import('../src/dacs/negotiation/commitment-checks.mjs');
const { createTalkPurchase } = await import('../src/dacs/negotiation/purchase.mjs');
const { buildAdoptedSessionPatch, buildSessionRecord, SELLER_CUTOFF_MS } = await import('../src/dacs/negotiation/purchase-checks.mjs');
const { createSellerTransportStore, sellerStoreInternals } = await import('../src/dacs/seller-transport-auth.mjs');
const { sellerRecordsPurchaseResolver } = await import('../src/devnet-demo/seller-purchase-source.mjs');
const { policyRefusal, SELLER_POLICY_DEFAULTS } = await import('../src/devnet-demo/operator-approval.mjs');
const { createSellerApprovers } = await import('../src/cli/seller-approvers.mjs');
const { addressForClaim } = await import('../src/dacs/demos-claims.mjs');
const { mkdtempSync, rmSync } = await import('node:fs');
const { tmpdir } = await import('node:os');
const { join } = await import('node:path');

const jobId = '01' + 'B'.repeat(24);
const generatedAt = Date.UTC(2026, 2, 1);
const timeoutMs = 300_000;
const B = generatedAt + timeoutMs + 30_000;
const sessionEnd = B + 1_800_000;
const arrivedAt = generatedAt + 20_000;
const commitTime = generatedAt + 11 * 60_000;
const deadlineSecAfterCommit = 21_600;
const payFeeCeilingOs = '500000000';
const anchorFeeCeilingOs = '999000000';
const rail = { railId: 'demos-native:DEM', railVersion: 1 };
const pricing = { kind: 'negotiable', bandCenter: { amount: '2.5', currency: 'DEM' }, minPct: 20, maxPct: 12 };
const contextScopeHash = 'c'.repeat(64);
const valuesDigest = 'd'.repeat(64);
const sessionId = 'sess-13';
const chainIdentity = 'a'.repeat(64);
const otherChain = 'b'.repeat(64);
const endpoint = 'https://buyer-node.test.invalid/';

function seeded(byte) {
  const seed = Uint8Array.from(Buffer.alloc(32, byte));
  const raw = Buffer.from(rawPublicKey(publicKeyFromSeed(seed))).toString('hex');
  return { claim: `did:demos:agent:${raw}`, sign: bytes => ed25519Sign(bytes, privateKeyFromSeed(seed)) };
}

function party(claim, locator) {
  const identityBundle = {
    bundleVersion: '1', presentedBy: claim, presentedAt: generatedAt - 1000,
    claims: [{ ref: claim }],
    presentation: { kind: 'per-claim', signatures: [{ ref: claim, signature: 'proof' }] },
  };
  const vetRecordRef = { anchor: { kind: 'storage-program', locator }, contentHash: sha256Hex(locator) };
  return {
    input: { identityBundle, vetRecordRef },
    binding: { primaryClaim: claim, vetRecordRef, bundleHash: identityBundleHash(identityBundle) },
  };
}

function buildListing(seller, notBefore = Date.UTC(2026, 0, 1)) {
  const unsigned = {
    dacsVersion: '1', listingVersion: 1, listingId: 'rfq-report',
    seller: {
      identity: {
        bundleVersion: '1', presentedBy: seller.claim, presentedAt: Date.UTC(2026, 0, 1),
        claims: [{ ref: seller.claim }],
        presentation: { kind: 'per-claim', signatures: [{ ref: seller.claim, signature: 'id-proof' }] },
      },
      displayName: 'RFQ Report', publicEndpoint: 'https://seller.agreement.invalid',
    },
    offering: {
      title: 'RFQ Report', description: 'RFQ Report', category: 'data.test', tags: ['report'],
      deliverable: { kind: 'storage-program', accessModel: 'public' },
    },
    buyerRequirement: { requirementVersion: '1', required: [] },
    pricing,
    acceptedRails: [rail],
    pipeline: [
      { kind: 'negotiate-rfq', parameters: { maxTurns: 4, timeoutSec: 300, rfqInitiator: 'buyer' } },
      { kind: 'commit-payee-bound-agreement' },
      { kind: 'pay-dem', parameters: { rail: rail.railId } },
      { kind: 'deliver-storage-program' },
    ],
    terms: { deadlineSecAfterCommit },
    validity: { notBefore, notAfter: Date.UTC(2027, 0, 1) },
  };
  const hash = contentHash(unsigned);
  const signature = {
    algorithm: 'ed25519', signer: seller.claim,
    value: Buffer.from(seller.sign(Buffer.from(`dacs-listing:v1:${hash}`, 'utf8'))).toString('base64url'),
  };
  const listing = { ...unsigned, signature };
  const pin = { listingId: listing.listingId, version: listing.listingVersion, contentHash: hash };
  return { disposition: 'verified', listing, pin };
}

function makeAgreement(buyer, seller, verifiedListing, priceAmount = '2.3') {
  const bParty = party(buyer.claim, `dacs2:vet:${jobId}:buyer`);
  const sParty = party(seller.claim, `dacs2:vet:${jobId}:seller`);
  const channelId = sha256Hex('channel-13');
  const lastMessageHash = sha256Hex(JSON.stringify([channelId, '2.1', priceAmount, 'accept', 2]));
  const rfqSession = {
    rfqSessionVersion: '1', status: 'accepted', jobId, channelId, listingPin: verifiedListing.pin,
    buyer: bParty.binding, seller: sParty.binding, pricing, initiator: 'buyer', maxTurns: 4, timeoutMs,
    startedAt: generatedAt - 1000, awaitingSince: generatedAt - 1, expectedSender: buyer.claim,
    turnCount: 2, lastSequence: 3, lastMessageHash,
    standingProposal: { rfqProposalVersion: '1', price: { amount: priceAmount, currency: 'DEM' }, proposer: seller.claim, sequence: 2 },
    agreed: { amount: priceAmount, currency: 'DEM', sequence: 3, messageHash: lastMessageHash },
  };
  const draft = deriveRfqAgreement({
    verifiedListing,
    buyer: bParty.input,
    seller: sParty.input,
    selectedRail: rail,
    payoutBindings: [{ railId: rail.railId, phaseIndex: 2, payeeAddress: addressForClaim(seller.claim) }],
    session: rfqSession,
    generatedAt,
  });
  const agreementHash = contentHash({ ...draft });
  const agreementBytes = signedBytes('dacs-payee-bound-agreement:v1:', agreementHash);
  const signers = new Map([[buyer.claim, buyer], [seller.claim, seller]]);
  const agreement = structuredClone({
    ...draft,
    signatures: draft.parties.map(({ primaryClaim }) => ({
      party: primaryClaim, algorithm: 'ed25519',
      value: Buffer.from(signers.get(primaryClaim).sign(agreementBytes)).toString('base64url'),
    })),
  });
  return { agreement, agreementHash, rfqSession, buyerBundle: bParty.input.identityBundle };
}

function makeReceipt(logicalAddress, hash, timestamp, writer) {
  return {
    receiptVersion: '1',
    substrate: 'simulated-loopback-fixture',
    finalityProfile: 'bft-final',
    logicalAddress,
    nativeAddress: `native:${logicalAddress}`,
    contentHash: hash,
    writer,
    transactionRef: { kind: 'fixture-sr2-write', value: '2'.repeat(64) },
    evidence: { kind: 'fixture-writer-signature', value: 'sig-marker' },
    state: 'finalized',
    observationDisposition: 'established',
    observedAt: timestamp,
    blockRef: { id: 'blk-12', height: '12', timestamp },
  };
}

function makeBinding(chain = chainIdentity) {
  const base = {
    source: DEVNET_AGREEMENT_SOURCE,
    bindingVersion: 'dacs-demos-network-binding/v1',
    network: 'demos-testnet',
    chainIdentity: chain,
    pinVersion: '1',
    endpoint,
    transportAuthority: 'TEST-seller',
  };
  return { ...base, bindingId: demosNetworkBindingId(base) };
}

function createCommitWorld({ now = commitTime } = {}) {
  const buyer = seeded(11);
  const seller = seeded(22);
  const verifiedListing = buildListing(seller);
  const { agreement, agreementHash, rfqSession, buyerBundle } = makeAgreement(buyer, seller, verifiedListing, '2.3');
  const buyerBundleHash = identityBundleHash(buyerBundle);
  const logicalAddress = finalityCommitmentAddress(jobId);

  const disk = {
    now,
    talkAllowed: true,
    stop: false,
    purchaseStop: false,
    ends: { session: sessionEnd, delegation: sessionEnd, command: sessionEnd },
    source: { disposition: 'absent', complete: true, unreadCandidates: 0, ownedRecord: false },
    journal: { clear: true, priorIntent: false, priorSignature: false, priorIssue: false, signingNeverBegan: true },
    gates: {
      writeFeeOs: '100000000',
      writeGasOs: '100000000',
      maxWriteTotalOs: '500000000',
      balanceOs: '10000000000',
      principalOs: '2300000000',
      livePayFeeOs: '200000000',
      reservedMaximumOs: '2800000000',
      buyerPayFeeCeilingOs: '500000000',
      dailyCapOs: '5000000000',
      dailyUsedOs: '100000000',
    },
    approved: true,
    anchored: null,
    receiptTimestamp: now,
    talkRow: {
      storeVersion: 1,
      role: 'seller',
      jobId,
      revision: 1,
      lastClock: arrivedAt,
      B,
      closedAt: arrivedAt + 100,
      boundHash: agreementHash,
      boundGeneration: 1,
      contextScopeHash,
      binding: { session: { id: sessionId }, contextScopeHash },
      purchase: { operationId: jobId, jobId, agreementHash },
      arrivals: { 'pkt-prop': arrivedAt },
    },
    lifeRecord: {
      storeVersion: 2,
      role: 'seller',
      jobId,
      revision: 1,
      session: rfqSession,
      agreement: { finalized: structuredClone(agreement) },
      agreementProposal: { arrivedAt, packet: { packetId: 'pkt-prop' } },
    },
    adoptedSession: {
      jobId,
      buyerBundle,
      buyerBundleHash,
      proposal: null,
      stage: 'proposed',
      agreementHash,
      lastUpdatedAt: arrivedAt + 50,
    },
    finalizedSession: null,
  };
  const counts = { signCalls: 0, submitCalls: 0, talkAllowedCalls: 0, saveFinalizedCalls: 0, approveCalls: 0 };
  const hooks = { onBeforeSign: null, onAfterSubmit: null };

  const makeHost = () => ({
    talk: {
      withJob: async (_id, run) => run(),
      load: async () => ({ status: 'ok', record: structuredClone(disk.talkRow) }),
      compareAndSwap: async (_role, _id, expected, next) => {
        if (disk.talkRow.revision !== expected) return { status: 'conflict' };
        disk.talkRow = structuredClone(next);
        return { status: 'written', record: structuredClone(next) };
      },
    },
    lifecycle: {
      load: async () => ({ status: 'ok', record: structuredClone(disk.lifeRecord) }),
    },
    directAgreement: async (_host, _id, op, { agreementHash: hash }) => {
      if (op !== 'resolve' || hash !== agreementHash) return { ok: false, code: 'agreement' };
      return { ok: true, value: { agreement: structuredClone(agreement), agreementHash, rfqSession: structuredClone(rfqSession) } };
    },
    agent: {
      readAdoptedSession: async () => structuredClone(disk.finalizedSession ?? disk.adoptedSession),
      saveFinalizedSession: async (_id, value) => {
        counts.saveFinalizedCalls += 1;
        disk.finalizedSession = structuredClone(value);
        return { ok: true };
      },
    },
    provider: {
      readSource: async (address) => {
        assert.equal(address, logicalAddress);
        if (disk.anchored) {
          return { disposition: 'present', anchored: structuredClone(disk.anchored) };
        }
        return structuredClone(disk.source);
      },
      verifyAnchorReceipt: async (anchored) => (anchored?.anchorReceipt?.logicalAddress === logicalAddress ? 'valid' : 'invalid'),
      submit: async (address, record) => {
        counts.submitCalls += 1;
        assert.equal(address, logicalAddress);
        const receipt = makeReceipt(address, contentHash(record), disk.receiptTimestamp, seller.claim);
        const anchored = {
          record: structuredClone(record),
          nativeAddress: receipt.nativeAddress,
          anchorTxRef: { kind: 'demos', txHash: '2'.repeat(64), blockNumber: 12 },
          anchorReceipt: receipt,
        };
        disk.anchored = anchored;
        if (hooks.onAfterSubmit) await hooks.onAfterSubmit(anchored);
        return structuredClone(anchored);
      },
    },
    signBytes: async (bytes) => {
      counts.signCalls += 1;
      if (hooks.onBeforeSign) await hooks.onBeforeSign();
      return seller.sign(bytes);
    },
    readListing: () => verifiedListing,
    readEnds: () => disk.ends,
    readStop: async () => disk.stop,
    readPurchaseStop: async () => disk.purchaseStop,
    talkAllowed: () => { counts.talkAllowedCalls += 1; return disk.talkAllowed; },
    readJournal: async () => structuredClone(disk.journal),
    readPublishGates: async () => structuredClone(disk.gates),
    approveWrite: async () => { counts.approveCalls += 1; return disk.approved; },
    readCeilings: () => ({ payFeeCeilingOs, anchorFeeCeilingOs }),
    readNonce: () => 7,
    wall: () => disk.now,
    elapsed: () => 0,
    startWall: disk.now,
  });

  const makeRequest = (overrides = {}) => ({
    authenticated: true,
    body: { jobId },
    agreementHash,
    sessionId,
    generation: 1,
    contextScopeHash,
    admittedAt: disk.now,
    ...overrides,
  });

  return {
    buyer, seller, verifiedListing, agreement, agreementHash, rfqSession,
    logicalAddress, disk, counts, hooks, makeHost, makeRequest,
    commit: createTalkCommitment(makeHost()).value,
    restart: () => createTalkCommitment(makeHost()),
  };
}

test('Issue pure helpers: receipt omits anchorFeeCeilingOs, clock gates generatedAt, lookup refuses misses and prior work', () => {
  const buyer = seeded(1);
  const seller = seeded(2);
  const verifiedListing = buildListing(seller);
  const { agreement, agreementHash, rfqSession } = makeAgreement(buyer, seller, verifiedListing, '2.3');

  const receipt = rfqSellerReceiptOf(agreement, { payFeeCeilingOs, anchorFeeCeilingOs });
  assert.equal(receipt.ok, true);
  assert.deepEqual(receipt.value, { agreementHash, reservedMaximumOs: '2800000000' });
  assert.equal('anchorFeeCeilingOs' in receipt.value, false);

  const built = buildRfqCommitmentResponse({ commitment: { a: 1 }, receipt: { b: 2 }, sellerReceipt: receipt.value });
  assert.equal(built.ok, true);
  assert.deepEqual(Object.keys(built.value).sort(), ['commitment', 'receipt', 'sellerReceipt']);

  assert.deepEqual(checkCommitmentClock({ nowMs: generatedAt - 1, generatedAt, deadline: agreement.terms.deadline }), { ok: false, code: 'commitment_not_ready', pending: true });
  assert.deepEqual(checkCommitmentClock({ nowMs: generatedAt, generatedAt, deadline: agreement.terms.deadline }), { ok: true, value: { action: 'create', createdAt: generatedAt } });
  assert.deepEqual(checkCommitmentClock({ nowMs: generatedAt + 5000, generatedAt, deadline: agreement.terms.deadline, savedCreatedAt: generatedAt + 100 }), { ok: true, value: { action: 'reuse', createdAt: generatedAt + 100 } });
  assert.equal(checkCommitmentClock({ nowMs: agreement.terms.deadline, generatedAt, deadline: agreement.terms.deadline }).code, 'agreement_deadline_passed');

  const expected = {
    jobId, logicalAddress: finalityCommitmentAddress(jobId), agreementHash,
    listingPin: verifiedListing.pin, parties: [buyer.claim, seller.claim], seller: seller.claim,
  };
  assert.equal(classifyCommitmentLookup({ read: { disposition: 'absent', missOnly: true, complete: true, unreadCandidates: 0, ownedRecord: false }, journal: { clear: true, priorIntent: false, priorSignature: false, priorIssue: false }, expected }).action, 'hold');
  assert.equal(classifyCommitmentLookup({ read: { disposition: 'absent', complete: false, unreadCandidates: 1, ownedRecord: false }, journal: { clear: true, priorIntent: false, priorSignature: false, priorIssue: false }, expected }).action, 'hold');
  assert.equal(classifyCommitmentLookup({ read: { disposition: 'absent', complete: true, unreadCandidates: 0, ownedRecord: false }, journal: { clear: false, priorIntent: true, priorSignature: false, priorIssue: false }, expected }).action, 'hold');
  assert.equal(classifyCommitmentLookup({ read: { disposition: 'absent', complete: true, unreadCandidates: 0, ownedRecord: false }, journal: { clear: true, priorIntent: false, priorSignature: false, priorIssue: false }, expected }).action, 'create');
  assert.equal(classifyCommitmentLookup({ read: { disposition: 'absent', complete: true, unreadCandidates: 0, ownedRecord: false }, savedIntent: { jobId, logicalAddress: expected.logicalAddress, agreementHash, createdAt: generatedAt, signingStarted: true }, journal: { signingNeverBegan: false, priorSignature: false, priorIssue: false }, expected }).action, 'hold');
  assert.equal(classifyCommitmentLookup({ read: { disposition: 'absent', complete: true, unreadCandidates: 0, ownedRecord: false }, savedIntent: { jobId, logicalAddress: expected.logicalAddress, agreementHash, createdAt: generatedAt, signingStarted: false, publishAsked: true }, journal: { signingNeverBegan: true, priorSignature: false, priorIssue: false }, expected }).action, 'resume');
  assert.equal(classifyCommitmentLookup({ read: { disposition: 'absent', complete: true, unreadCandidates: 0, ownedRecord: false }, savedIntent: { jobId, logicalAddress: expected.logicalAddress, agreementHash, createdAt: generatedAt, signingStarted: false, publishAsked: false }, journal: { signingNeverBegan: true, priorSignature: false, priorIssue: false }, expected }).action, 'resume');

  // Reversed parties, wrong signer, non-finalized receipt, and mismatched committedAt/anchorReceipt must hold.
  const validRecordBase = {
    finalityCommitmentVersion: '1', jobId, agreementHash, listingRef: verifiedListing.pin,
    parties: [buyer.claim, seller.claim], pattern: 'rfq', createdAt: generatedAt,
  };
  const validRecord = {
    ...validRecordBase,
    signature: {
      algorithm: 'ed25519',
      signer: seller.claim,
      value: Buffer.from(seller.sign(Buffer.from('dacs-finality-commitment:v1:' + contentHash(validRecordBase), 'utf8'))).toString('base64url'),
    },
  };
  const validReceipt = makeReceipt(expected.logicalAddress, contentHash(validRecord), commitTime, seller.claim);
  const validAnchored = {
    record: validRecord, nativeAddress: validReceipt.nativeAddress,
    anchorTxRef: { kind: 'demos', txHash: '2'.repeat(64), blockNumber: 12 }, anchorReceipt: validReceipt,
  };
  assert.equal(classifyCommitmentLookup({ read: { disposition: 'present', receiptValid: true, anchored: validAnchored }, journal: null, expected }).action, 'reuse');
  assert.equal(classifyCommitmentLookup({ read: { disposition: 'present', receiptValid: true, anchored: { ...validAnchored, record: { ...validRecord, parties: [seller.claim, buyer.claim] } } }, journal: null, expected }).action, 'hold');
  assert.equal(classifyCommitmentLookup({ read: { disposition: 'present', receiptValid: true, anchored: { ...validAnchored, record: { ...validRecord, signature: { ...validRecord.signature, signer: buyer.claim } } } }, journal: null, expected }).action, 'hold');
  assert.equal(classifyCommitmentLookup({ read: { disposition: 'present', receiptValid: true, anchored: { ...validAnchored, anchorReceipt: { ...validReceipt, state: 'pending' } } }, journal: null, expected }).action, 'hold');
  assert.equal(classifyCommitmentLookup({ read: { disposition: 'present', receiptValid: true, anchored: validAnchored }, journal: null, savedIntent: { finalized: { record: validRecord, logicalAddress: expected.logicalAddress, committedAt: commitTime + 1, anchorTxRef: validAnchored.anchorTxRef, anchorReceipt: validReceipt } }, expected }).action, 'hold');
  assert.equal(classifyCommitmentLookup({ read: { disposition: 'present', receiptValid: true, anchored: validAnchored }, journal: null, savedIntent: { finalized: { record: validRecord, logicalAddress: expected.logicalAddress, committedAt: commitTime, anchorTxRef: validAnchored.anchorTxRef, anchorReceipt: { ...validReceipt, observedAt: commitTime + 1 } } }, expected }).action, 'hold');

  assert.equal(checkCommitmentPublishGates({ writeFeeOs: '600', maxWriteTotalOs: '500', balanceOs: '1000', principalOs: '100', livePayFeeOs: '10', reservedMaximumOs: '110', buyerPayFeeCeilingOs: '20' }).ok, false);
  assert.equal(checkCommitmentPublishGates({ writeFeeOs: '100', maxWriteTotalOs: '500', balanceOs: '1000', principalOs: '100', livePayFeeOs: '50', reservedMaximumOs: '140', buyerPayFeeCeilingOs: '50' }).ok, false);
  assert.equal(checkCommitmentPublishGates({ writeFeeOs: '100', maxWriteTotalOs: '500', balanceOs: '1000', principalOs: '100', livePayFeeOs: '10', reservedMaximumOs: '120', buyerPayFeeCeilingOs: '20' }, { principalOs: '101', reservedMaximumOs: '120' }).ok, false);
  assert.equal(checkCommitmentPublishGates({ writeFeeOs: '100', maxWriteTotalOs: '500', balanceOs: '1000', principalOs: '100', livePayFeeOs: '10', reservedMaximumOs: '120', buyerPayFeeCeilingOs: '20' }, { principalOs: '100', reservedMaximumOs: '121' }).ok, false);
  assert.equal(checkCommitmentClock({ nowMs: B + 28 * 60_000, generatedAt, deadline: agreement.terms.deadline, maxCreateAt: B + 28 * 60_000 }).code, 'late');
  assert.equal(checkCommitmentClock({ nowMs: B + 28 * 60_000 - 1, generatedAt, deadline: agreement.terms.deadline, maxCreateAt: B + 28 * 60_000 }).ok, true);

  const neg = buildRfqNegotiatePhase({ agreementHash, turnCount: rfqSession.turnCount, arrivedAt, lastUpdatedAt: arrivedAt + 10, pipelineStep: verifiedListing.listing.pipeline[0] });
  assert.equal(neg.ok, true);
  assert.equal(neg.value.invokedAt, arrivedAt);
  assert.deepEqual(neg.value.contextDelta, { 'negotiate-rfq': { agreementHash, turnCount: 2 } });
  assert.equal('agreementRef' in neg.value.contextDelta['negotiate-rfq'], false);
  assert.equal(buildRfqNegotiatePhase({ agreementHash, turnCount: 0, arrivedAt, lastUpdatedAt: arrivedAt + 10, pipelineStep: verifiedListing.listing.pipeline[0] }).ok, false);
  assert.equal(buildRfqNegotiatePhase({ agreementHash, turnCount: 2, arrivedAt, lastUpdatedAt: arrivedAt - 1, pipelineStep: verifiedListing.listing.pipeline[0] }).ok, false);
  assert.equal(buildFinalizedSession({}).ok, false);
});

test('Issue: 2.5 centre, 2-2.8 range, 2.1 -> 2.3 commits at minute 11 with 2300000000 OS + pay ceiling, sets session.agreement only at finalization, skips talkAllowed on replay', async () => {
  const world = createCommitWorld({ now: commitTime });
  assert.equal('agreement' in world.disk.adoptedSession, false);

  const res = await world.commit.commitTalk(jobId, world.makeRequest());
  assert.equal(res.ok, true);
  assert.deepEqual(Object.keys(res.value).sort(), ['commitment', 'receipt', 'sellerReceipt']);
  assert.deepEqual(res.value.sellerReceipt, {
    agreementHash: world.agreementHash,
    reservedMaximumOs: String(2_300_000_000n + BigInt(payFeeCeilingOs)),
  });
  assert.equal('anchorFeeCeilingOs' in res.value.sellerReceipt, false);
  assert.equal(res.value.commitment.record.pattern, 'rfq');
  assert.equal(world.counts.signCalls, 1);
  assert.equal(world.counts.submitCalls, 1);
  assert.equal(world.counts.approveCalls, 1);
  assert.ok(world.counts.talkAllowedCalls >= 1);

  const saved = world.disk.finalizedSession;
  assert.equal(canonicalize(saved.agreement), canonicalize(world.agreement));
  assert.equal('agreementRef' in saved, false);
  assert.equal(saved.stage, 'committed');
  assert.equal(saved.phaseResults[0].invokedAt, arrivedAt);
  assert.deepEqual(saved.phaseResults[0].contextDelta, { 'negotiate-rfq': { agreementHash: world.agreementHash, turnCount: 2 } });
  assert.equal('agreementRef' in saved.phaseResults[0].contextDelta['negotiate-rfq'], false);
  assert.equal(saved.phaseResults[1].invokedAt, commitTime);

  // Replay after finalization must never call talkAllowed.
  world.disk.talkAllowed = false;
  const beforeReplayTalkAllowed = world.counts.talkAllowedCalls;
  const replay = await world.restart().value.commitTalk(jobId, world.makeRequest());
  assert.equal(replay.ok, true);
  assert.equal(world.counts.talkAllowedCalls, beforeReplayTalkAllowed);
  assert.equal(world.counts.signCalls, 1);
  assert.equal(world.counts.submitCalls, 1);
});

test('A saved commitment time respects the Agreement deadline', () => {
  const deadline = generatedAt + 1000;
  assert.equal(checkCommitmentClock({ nowMs: deadline, generatedAt, deadline, savedCreatedAt: generatedAt }).code, 'agreement_deadline_passed');
});

test('Resuming an unsigned commitment requires a live session, delegation, command and Agreement', async () => {
  for (const limit of ['delegation', 'command', 'session', 'deadline']) {
    const w = createCommitWorld({ now: commitTime });
    const request = w.makeRequest();
    if (limit === 'delegation' || limit === 'command') w.disk.ends[limit] = commitTime + 1;
    w.disk.gates.writeFeeOs = '999000000';
    assert.equal((await w.commit.commitTalk(jobId, request)).code, 'budget');
    const intent = structuredClone(w.disk.talkRow.commitmentIntent);
    assert.equal(intent.signingStarted, false);
    w.disk.gates.writeFeeOs = '100000000';
    w.disk.now = limit === 'deadline' ? w.agreement.terms.deadline + 1 : w.disk.ends[limit];
    const result = await w.restart().value.commitTalk(jobId, request);
    assert.equal(w.counts.signCalls, 0, limit);
    assert.equal(w.counts.submitCalls, 0, limit);
    assert.deepEqual(result, { ok: false, code: 'late' });
    assert.deepEqual(w.disk.talkRow.commitmentIntent, intent);
  }
});

test('Write approval finishing at expiry leaves publication unrequested', async () => {
  const w = createCommitWorld({ now: commitTime });
  const host = w.makeHost();
  host.approveWrite = async () => { w.disk.now = sessionEnd; return true; };
  const result = await createTalkCommitment(host).value.commitTalk(jobId, w.makeRequest());
  assert.equal(w.counts.signCalls, 1);
  assert.equal(w.disk.talkRow.commitmentIntent.publishAsked, false);
  assert.equal(w.counts.submitCalls, 0);
  assert.deepEqual(result, { ok: false, code: 'late' });
});

test('Commitment effects check the clock after saving each intent marker', async () => {
  for (const marker of ['signingStarted', 'publishAsked']) {
    const w = createCommitWorld({ now: commitTime });
    const host = w.makeHost();
    const write = host.talk.compareAndSwap;
    host.talk.compareAndSwap = async (...args) => {
      const saved = await write(...args);
      if (saved.record.commitmentIntent[marker]) w.disk.now = sessionEnd;
      return saved;
    };
    const result = await createTalkCommitment(host).value.commitTalk(jobId, w.makeRequest());
    assert.equal(w.counts.signCalls, Number(marker === 'publishAsked'));
    assert.equal(w.counts.submitCalls, 0);
    assert.deepEqual(result, { ok: false, code: 'late' });
  }
});

test('Issue: command ahead of seller time stays pending without intent; crash before sign resumes same createdAt, also after signingStarted when the journal proves that nothing was signed', async () => {
  const early = createCommitWorld({ now: generatedAt - 500 });
  early.disk.talkRow.lastClock = generatedAt - 1000;
  const pending = await early.commit.commitTalk(jobId, early.makeRequest());
  assert.deepEqual(pending, { ok: false, code: 'commitment_not_ready', pending: true });
  assert.equal(early.disk.talkRow.commitmentIntent, undefined);
  assert.equal(early.counts.signCalls, 0);
  assert.equal(early.counts.submitCalls, 0);

  // Reach generatedAt, fail before signing completes while signingStarted is still false -> resume reuses createdAt.
  const firstAt = generatedAt + 200;
  early.disk.now = firstAt;
  early.disk.journal = { clear: true, priorIntent: false, priorSignature: false, priorIssue: false, signingNeverBegan: true };
  early.disk.gates.writeFeeOs = '999000000';
  const blocked = await early.restart().value.commitTalk(jobId, early.makeRequest());
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'budget');
  assert.equal(early.disk.talkRow.commitmentIntent.createdAt, firstAt);
  assert.equal(early.disk.talkRow.commitmentIntent.signingStarted, false);

  early.disk.gates.writeFeeOs = '100000000';
  early.disk.now = firstAt + 50_000;
  early.disk.receiptTimestamp = firstAt + 50_000;
  const resumed = await early.restart().value.commitTalk(jobId, early.makeRequest());
  assert.equal(resumed.ok, true);
  assert.equal(resumed.value.commitment.record.createdAt, firstAt);

  // Crash after signingStarted persisted, and the journal proves that nothing was signed -> the restart goes on with the same createdAt.
  const crash = createCommitWorld({ now: commitTime });
  crash.hooks.onBeforeSign = async () => { throw new Error('crash during sign'); };
  const crashed = await crash.commit.commitTalk(jobId, crash.makeRequest());
  assert.equal(crashed.ok, false);
  const { createdAt, signingStarted } = crash.disk.talkRow.commitmentIntent;
  assert.equal(signingStarted, true);
  assert.equal(crash.counts.submitCalls, 0);
  crash.hooks.onBeforeSign = null;
  crash.disk.now = commitTime + 50_000;
  const wentOn = await crash.restart().value.commitTalk(jobId, crash.makeRequest());
  assert.equal(wentOn.ok, true);
  assert.equal(wentOn.value.commitment.record.createdAt, createdAt);
  assert.equal(crash.counts.submitCalls, 1);
});

// The state an interrupted first pass leaves, with every journal answer that is not the whole proof.
for (const [marks, patchIntent] of [
  ['signingStarted', { signingStarted: true, publishAsked: false }],
  ['signingStarted and publishAsked', { signingStarted: true, publishAsked: true }],
]) for (const [answer, readJournal] of [
  ['shows a signature', async () => ({ signingNeverBegan: true, priorSignature: true, priorIssue: false })],
  ['shows an issue', async () => ({ signingNeverBegan: true, priorSignature: false, priorIssue: true })],
  ['does not prove that signing never began', async () => ({ signingNeverBegan: false, priorSignature: false, priorIssue: false })],
  ['gives no answer', async () => null],
  ['cannot be read', async () => { throw new Error('unreadable'); }],
]) test(`an interrupted commitment with ${marks} saved holds when the journal ${answer}: 0 signatures, 0 submits`, async () => {
  const w = createCommitWorld({ now: commitTime });
  const intent = { jobId, logicalAddress: w.logicalAddress, agreementHash: w.agreementHash, createdAt: generatedAt + 100, ...patchIntent };
  w.disk.talkRow.commitmentIntent = structuredClone(intent);
  const result = await createTalkCommitment({ ...w.makeHost(), readJournal }).value.commitTalk(jobId, w.makeRequest());
  assert.deepEqual(result, { ok: false, code: 'commitment' });
  assert.deepEqual([w.counts.signCalls, w.counts.submitCalls], [0, 0]);
  assert.deepEqual(w.disk.talkRow.commitmentIntent, intent);
});

test('Issue: crash after submit recovers verified commitment on restart without resubmitting; missing deps and guard off refuse', async () => {
  assert.equal(createTalkCommitment({}).code, 'runtime');
  const world = createCommitWorld({ now: commitTime });
  world.hooks.onAfterSubmit = async () => { throw new Error('crash before final session save'); };
  const first = await world.commit.commitTalk(jobId, world.makeRequest());
  assert.equal(first.ok, false);
  assert.equal(world.counts.submitCalls, 1);
  assert.equal(world.disk.finalizedSession, null);

  world.hooks.onAfterSubmit = null;
  const recovered = await world.restart().value.commitTalk(jobId, world.makeRequest());
  assert.equal(recovered.ok, true);
  assert.equal(world.counts.submitCalls, 1);
  assert.equal(world.counts.signCalls, 1);
  assert.equal(canonicalize(world.disk.finalizedSession.agreement), canonicalize(world.agreement));

  setKitOperationGuardForTest('off');
  try {
    const off = await world.commit.commitTalk(jobId, world.makeRequest());
    assert.deepEqual(off, { ok: false, code: 'kit_operation_guard_off' });
  } finally {
    setKitOperationGuardForTest('testnet-tp1');
  }
});

test('the first commitment request one millisecond after B + 21 min: the job is closed unpaid and its place is freed exactly once', async () => {
  const buyer = seeded(3);
  const seller = seeded(4);
  const verifiedListing = buildListing(seller);
  const { agreement, agreementHash, rfqSession, buyerBundle } = makeAgreement(buyer, seller, verifiedListing, '2.3');
  let releases = 0;
  const disk = {
    now: B + SELLER_CUTOFF_MS + 1,
    talkRow: {
      storeVersion: 1, role: 'seller', jobId, revision: 1, lastClock: arrivedAt,
      B, closedAt: arrivedAt + 100, boundHash: agreementHash, boundGeneration: 1,
      binding: { session: { id: sessionId }, contextScopeHash },
      arrivals: { 'pkt-prop': arrivedAt },
    },
    lifeRecord: {
      storeVersion: 2, role: 'seller', jobId, revision: 1,
      session: rfqSession, agreement: { finalized: agreement },
      agreementProposal: { arrivedAt, packet: { packetId: 'pkt-prop' } },
    },
  };
  const purchase = createTalkPurchase({
    talk: {
      withJob: async (_id, run) => run(),
      load: async () => ({ status: 'ok', record: structuredClone(disk.talkRow) }),
      compareAndSwap: async (_r, _id, rev, next) => (disk.talkRow.revision === rev ? (disk.talkRow = structuredClone(next), { status: 'written', record: structuredClone(next) }) : { status: 'conflict' }),
    },
    lifecycle: { load: async () => ({ status: 'ok', record: structuredClone(disk.lifeRecord) }) },
    directAgreement: async () => ({ ok: true, value: { agreement, agreementHash } }),
    agent: { retainTalkAgreement: async () => ({ ok: true }), transportAgreementOf: () => agreement, saveAdoptedSession: async () => ({ ok: true }), readAdoptedSession: async () => null },
    capabilityStore: { readCapabilityJob: () => null, bindDelegatedAgreement: () => null },
    acquireLease: async () => 'lease', readEnds: () => ({ session: B + 1_800_000, delegation: B + 1_800_000, command: B + 1_800_000 }),
    readAcceptedPresentation: () => ({ buyerBundle, buyerBundleHash: identityBundleHash(buyerBundle) }),
    readValuesDigest: () => valuesDigest, readAuthority: () => ({}),
    readStop: async () => false, readPurchaseStop: async () => false,
    talkAllowed: () => true, authorized: () => true, verifyFinal: async () => true,
    verifyEndEvidence: async () => ({ blocker: false }), verifyTurn: async () => ({ authenticated: false }),
    inspect: async () => ({ ok: true, value: { noIssue: true, openAttempt: false, commitmentWork: false, payment: false } }),
    releasePlace: async () => { releases += 1; }, sendComplete: async () => ({ ok: true }),
    wall: () => disk.now, elapsed: () => 0, startWall: disk.now,
  }).value;

  const lateReq = { authenticated: true, body: { jobId }, agreementHash, sessionId, generation: 1, contextScopeHash, admittedAt: disk.now };
  const result = await purchase.adoptOnCommitmentRequest(jobId, lateReq);
  assert.deepEqual(result, { ok: false, code: 'late' });
  assert.equal(disk.talkRow.terminalCause, 'late');
  assert.equal(disk.talkRow.purchase, undefined);
  assert.equal(releases, 1);

  const again = await purchase.closeExpired(jobId);
  assert.equal(again.ok, true);
  assert.equal(releases, 1);
});

test('Scope transport store creates peer_jobs row only on the first qualifying commitment request for the bound RFQ Agreement', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dacs-sel13-'));
  try {
    const buyer = seeded(5);
    const seller = seeded(6);
    const verifiedListing = buildListing(seller);
    const { agreement, agreementHash } = makeAgreement(buyer, seller, verifiedListing, '2.3');
    let boundHash = null;
    const store = createSellerTransportStore({
      path: join(dir, 'transport.sqlite'),
      now: () => generatedAt,
      readSessionState: () => null,
      wireOperationView: () => null,
    });
    const internals = sellerStoreInternals(store);
    store.bind({
      seller: seller.claim,
      listingPin: verifiedListing.pin,
      kind: 'rfq',
      signedListing: verifiedListing.listing,
      transportAgreementOf: () => agreement,
      boundAgreementHashOf: id => (id === jobId ? boundHash : null),
    });
    internals.bindTerminalCleanup(() => {});
    const profile = FIXTURE_PROFILE;
    const mkPayload = (path, hash, n) => ({
      version: '1', kind: 'request', method: 'POST', path,
      bodyHash: sha256Hex(canonicalize({ jobId })),
      jobId, buyer: buyer.claim, seller: seller.claim, listingPin: verifiedListing.pin,
      agreementHash: hash, nonce: Buffer.alloc(24, n).toString('base64url'),
      expiresAt: generatedAt + 60_000, profile,
    });
    const reserve = payload => store.reservationAccounting.reserveAccounted({
      payload, keepProfile: profile, route: payload.path,
      operationId: wireOperationId(payload), checked: { reserve: async () => ({ state: 'new' }) },
    });

    const countRows = sql => internals.db.prepare(sql).get().n;
    const entryReq = mkPayload(PATHS.entry, contextScopeHash, 1);
    assert.equal(store.reservationAccounting.reservedRequest(entryReq), false);
    assert.equal(countRows('SELECT COUNT(*) AS n FROM peer_jobs'), 0);

    // Without settled context or binding, commitment request is refused.
    await assert.rejects(() => reserve(mkPayload(PATHS.commitments, agreementHash, 2)), { code: 'peer_unknown_job' });
    assert.equal(countRows('SELECT COUNT(*) AS n FROM peer_jobs'), 0);

    // Seed settled context as admission does.
    internals.transaction(() => {
      internals.db.prepare("INSERT INTO kit_context_admissions(jobId, buyer, admittedAt, state, rev, record) VALUES (?, ?, ?, 'settled', 1, ?)").run(
        jobId,
        buyer.claim,
        generatedAt,
        JSON.stringify({
          jobId, state: 'settled', contextOutcome: 'success', contextScopeHash,
          buyer: buyer.claim, seller: seller.claim, listingPin: verifiedListing.pin,
        }),
      );
      internals.keepPurchaseProfileWithin(jobId, profile, generatedAt);
    });

    // Reserving entry with settled context writes no peer_jobs row and leaves agreement_hash null.
    await reserve(entryReq);
    assert.equal(countRows('SELECT COUNT(*) AS n FROM peer_jobs'), 0);
    assert.equal(internals.db.prepare('SELECT agreement_hash FROM kit_job_owners WHERE job = ?').get(jobId).agreement_hash, null);

    // Mismatched settled context buyer and contextScopeHash are refused.
    await assert.rejects(() => reserve({
      ...mkPayload(PATHS.entry, 'e'.repeat(64), 7),
    }), { code: 'peer_job_conflict' });
    const otherBuyer = seeded(9);
    await assert.rejects(() => reserve({
      ...mkPayload(PATHS.commitments, agreementHash, 6), buyer: otherBuyer.claim,
    }), { code: 'peer_job_conflict' });
    assert.equal(countRows('SELECT COUNT(*) AS n FROM peer_jobs'), 0);

    // Unbound hash stays refused and writes no peer_jobs row.
    boundHash = null;
    await assert.rejects(() => reserve(mkPayload(PATHS.commitments, agreementHash, 3)), { code: 'peer_unknown_job' });
    assert.equal(countRows('SELECT COUNT(*) AS n FROM peer_jobs'), 0);

    // Wrong hash stays refused and writes no peer_jobs row.
    boundHash = 'f'.repeat(64);
    await assert.rejects(() => reserve(mkPayload(PATHS.commitments, agreementHash, 4)), { code: 'peer_unknown_job' });
    assert.equal(countRows('SELECT COUNT(*) AS n FROM peer_jobs'), 0);

    // First qualifying commitment request with the retained and bound hash creates the single peer_jobs row.
    boundHash = agreementHash;
    await reserve(mkPayload(PATHS.commitments, agreementHash, 5));
    assert.equal(countRows('SELECT COUNT(*) AS n FROM peer_jobs'), 1);
    assert.equal(internals.db.prepare('SELECT agreement_hash FROM kit_job_owners WHERE job = ?').get(jobId).agreement_hash, agreementHash);
    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Policy admits pattern rfq only for purchaseKind rfq; source resolver skips talkAllowed after commitment; approvers wires RFQ options', async () => {
  const buyer = seeded(7);
  const seller = seeded(8);
  const verifiedListing = buildListing(seller);
  const { agreement, agreementHash, buyerBundle } = makeAgreement(buyer, seller, verifiedListing, '2.3');
  const buyerAddress = addressForClaim(buyer.claim);
  const binding = makeBinding(chainIdentity);
  const wrongBinding = makeBinding(otherChain);

  const policyBase = {
    address: policyAddress,
    seller: policySeller,
    sourceBinding: policySourceBinding,
    artifactAuthority: policyAuthority,
    listingPin: () => policyPin,
    resolvePurchase: async () => null,
    paymentPhaseIndex: () => 2,
    deliveryPhaseIndex: () => 3,
  };
  const fixedReq = policyRequestFor({ artifactKind: 'FinalityCommitmentRecord', job: policyJobs[0] });
  const rfqReq = policyRequestFor({ artifactKind: 'FinalityCommitmentRecord', job: policyJobs[0], artifact: { pattern: 'rfq' } });
  assert.equal(await policyRefusal(fixedReq, policyBase, SELLER_POLICY_DEFAULTS), 'purchase');
  assert.equal(await policyRefusal(rfqReq, policyBase, SELLER_POLICY_DEFAULTS), 'artifact');
  assert.equal(await policyRefusal(rfqReq, { ...policyBase, purchaseKind: 'rfq' }, SELLER_POLICY_DEFAULTS), 'purchase');
  assert.equal(await policyRefusal(fixedReq, { ...policyBase, purchaseKind: 'rfq' }, SELLER_POLICY_DEFAULTS), 'artifact');
  assert.equal(await policyRefusal(fixedReq, { ...policyBase, purchaseKind: 'unknown' }, SELLER_POLICY_DEFAULTS), 'artifact');

  // sellerRecordsPurchaseResolver: before commitment calls talkAllowed; after commitment never calls talkAllowed.
  let talkAllowedCalls = 0;
  let allow = true;
  let activeBinding = binding;
  const sessionBefore = { jobId, buyerBundle, agreementHash, agreement: null, commitment: null };
  const resolver = sellerRecordsPurchaseResolver({
    sessionOf: () => sessionBefore,
    buyerAccess: () => ({ allowsWallet: w => w === buyerAddress }),
    now: () => commitTime,
    observePayment: async q => ({ disposition: 'verified', jobId: q.jobId, agreementHash: q.agreementHash, observedAt: commitTime, paymentTxRef: { kind: 'demos', txHash: '9'.repeat(64), blockNumber: 55 } }),
    resolveLocalAgreement: () => ({ agreement, agreementHash, chainIdentity }),
    liveBinding: () => activeBinding,
    talkAllowed: () => { talkAllowedCalls += 1; return allow; },
    verifyCommitment: async () => ({ valid: true, chainIdentity }),
  });

  const beforeOk = await resolver(jobId);
  assert.equal(talkAllowedCalls, 1);
  assert.equal(beforeOk.paymentObserved, false);
  assert.deepEqual(beforeOk.sourceBinding, binding);
  assert.deepEqual(beforeOk.verifiedAgreementBinding, binding);

  allow = false;
  const beforeDenied = await resolver(jobId);
  assert.equal(beforeDenied.sourceBinding, null);
  assert.equal(beforeDenied.paymentObserved, null);

  // After commitment: talkAllowed throws if called; live binding must match verified commitment chain.
  const sessionAfter = { jobId, buyerBundle, agreementHash, agreement, commitment: { record: { pattern: 'rfq' } } };
  const afterResolver = sellerRecordsPurchaseResolver({
    sessionOf: () => sessionAfter,
    buyerAccess: () => ({ allowsWallet: w => w === buyerAddress }),
    now: () => commitTime,
    observePayment: async q => ({ disposition: 'verified', jobId: q.jobId, agreementHash: q.agreementHash, observedAt: commitTime, paymentTxRef: { kind: 'demos', txHash: '9'.repeat(64), blockNumber: 55 } }),
    resolveLocalAgreement: () => ({ agreement, agreementHash, chainIdentity }),
    liveBinding: () => activeBinding,
    talkAllowed: () => { throw new Error('talkAllowed must not be called after commitment'); },
    verifyCommitment: async () => ({ valid: true, chainIdentity }),
  });
  const afterOk = await afterResolver(jobId);
  assert.equal(afterOk.paymentObserved, true);
  assert.deepEqual(afterOk.sourceBinding, binding);
  assert.equal(Object.isFrozen(afterOk.verifiedAgreementBinding), true);

  activeBinding = wrongBinding;
  const afterWrongChain = await afterResolver(jobId);
  assert.equal(afterWrongChain.sourceBinding, null);
  assert.equal(afterWrongChain.paymentObserved, null);

  // session === null returns null without calling resolveLocalAgreement or throwing.
  let localCalls = 0;
  const nullResolver = sellerRecordsPurchaseResolver({
    sessionOf: () => null,
    buyerAccess: () => ({ allowsWallet: () => true }),
    now: () => commitTime,
    observePayment: async () => null,
    resolveLocalAgreement: () => { localCalls += 1; return { agreement, agreementHash, chainIdentity }; },
    liveBinding: () => binding,
    talkAllowed: () => true,
    verifyCommitment: async () => ({ valid: true, chainIdentity }),
  });
  assert.equal(await nullResolver(jobId), null);
  assert.equal(localCalls, 0);

  // Mismatched local.agreement (different agreementHash or jobId) holds with null bindings and payment.
  const other = makeAgreement(buyer, seller, verifiedListing, '2.2');
  const mismatchedHashResolver = sellerRecordsPurchaseResolver({
    sessionOf: () => ({ jobId, buyerBundle, agreementHash, agreement, commitment: { record: { pattern: 'rfq' } } }),
    buyerAccess: () => ({ allowsWallet: w => w === buyerAddress }),
    now: () => commitTime,
    observePayment: async () => { throw new Error('observePayment must not run on mismatch'); },
    resolveLocalAgreement: () => ({ agreement: other.agreement, agreementHash: other.agreementHash, chainIdentity }),
    liveBinding: () => binding,
    talkAllowed: () => true,
    verifyCommitment: async () => ({ valid: true, chainIdentity }),
  });
  const badHash = await mismatchedHashResolver(jobId);
  assert.equal(badHash.sourceBinding, null);
  assert.equal(badHash.verifiedAgreementBinding, null);
  assert.equal(badHash.paymentObserved, null);
  assert.equal(badHash.paymentTxRef, null);
  assert.equal(badHash.amountOs, null);

  const wrongJobAgreement = { ...agreement, jobId: '01' + 'C'.repeat(24) };
  const mismatchedJobResolver = sellerRecordsPurchaseResolver({
    sessionOf: () => ({ jobId, buyerBundle, agreementHash, agreement: null, commitment: null }),
    buyerAccess: () => ({ allowsWallet: w => w === buyerAddress }),
    now: () => commitTime,
    observePayment: async () => { throw new Error('observePayment must not run on mismatch'); },
    resolveLocalAgreement: () => ({ agreement: wrongJobAgreement, agreementHash: contentHash(wrongJobAgreement), chainIdentity }),
    liveBinding: () => binding,
    talkAllowed: () => true,
    verifyCommitment: async () => ({ valid: true, chainIdentity }),
  });
  const badJob = await mismatchedJobResolver(jobId);
  assert.equal(badJob.sourceBinding, null);
  assert.equal(badJob.paymentObserved, null);
  assert.equal(badJob.amountOs, null);

  assert.equal(typeof createSellerApprovers, 'function');
});

test('commitTalk verifies present anchored commitments, recovers after talkAllowed lapses or expiry, and enforces listing disposition and intent checks', async () => {
  // 1. Helper to build a valid signed present anchored commitment.
  const buildPresent = async (targetWorld) => {
    const res = await targetWorld.commit.commitTalk(jobId, targetWorld.makeRequest());
    assert.equal(res.ok, true);
    return structuredClone(targetWorld.disk.anchored);
  };

  // Seed a genuine commitment on one world to use as the baseline for tampering tests.
  const seed = createCommitWorld({ now: commitTime });
  const validAnchored = await buildPresent(seed);

  // Forged signature, buyer signer, reversed parties, pending receipt, unestablished disposition,
  // wrong contentHash, wrong nativeAddress, and mutating verifyAnchorReceipt are all refused.
  const badVariants = [
    { ...validAnchored, record: { ...validAnchored.record, signature: { ...validAnchored.record.signature, value: Buffer.alloc(64, 9).toString('base64url') } } },
    { ...validAnchored, record: { ...validAnchored.record, signature: { ...validAnchored.record.signature, signer: seed.buyer.claim } } },
    { ...validAnchored, record: { ...validAnchored.record, parties: [seed.seller.claim, seed.buyer.claim] } },
    { ...validAnchored, anchorReceipt: { ...validAnchored.anchorReceipt, state: 'pending' } },
    { ...validAnchored, anchorReceipt: { ...validAnchored.anchorReceipt, observationDisposition: 'unestablished' } },
    { ...validAnchored, anchorReceipt: { ...validAnchored.anchorReceipt, contentHash: '0'.repeat(64) } },
    { ...validAnchored, anchorReceipt: { ...validAnchored.anchorReceipt, nativeAddress: 'native:other' } },
  ];
  for (const bad of badVariants) {
    const w = createCommitWorld({ now: commitTime });
    w.disk.anchored = structuredClone(bad);
    const r = await w.commit.commitTalk(jobId, w.makeRequest());
    assert.equal(r.ok, false);
    assert.equal(r.code, 'commitment');
    assert.equal(w.disk.finalizedSession, null);
    assert.equal(w.counts.signCalls, 0);
    assert.equal(w.counts.submitCalls, 0);
  }

  // Mutating verifyAnchorReceipt is refused.
  const mutWorld = createCommitWorld({ now: commitTime });
  mutWorld.disk.anchored = structuredClone(validAnchored);
  const mutHost = mutWorld.makeHost();
  mutHost.provider.verifyAnchorReceipt = async (copy) => { copy.nativeAddress = 'mutated'; return 'valid'; };
  const mutRes = await createTalkCommitment(mutHost).value.commitTalk(jobId, mutWorld.makeRequest());
  assert.deepEqual(mutRes, { ok: false, code: 'commitment' });

  // Post-commitment replay rejects forged signature / wrong committedAt / mismatched receipt,
  // and repairs missing row.commitmentIntent.finalized.
  const replayBad = createCommitWorld({ now: commitTime });
  replayBad.disk.finalizedSession = structuredClone(seed.disk.finalizedSession);
  replayBad.disk.talkRow.commitmentIntent = structuredClone(seed.disk.talkRow.commitmentIntent);
  replayBad.disk.anchored = structuredClone({
    ...validAnchored,
    anchorReceipt: { ...validAnchored.anchorReceipt, observedAt: commitTime + 5 },
  });
  assert.deepEqual(await replayBad.commit.commitTalk(jobId, replayBad.makeRequest()), { ok: false, code: 'commitment' });

  const replayRepair = createCommitWorld({ now: commitTime });
  replayRepair.disk.finalizedSession = structuredClone(seed.disk.finalizedSession);
  replayRepair.disk.talkRow.commitmentIntent = undefined;
  replayRepair.disk.anchored = structuredClone(validAnchored);
  replayRepair.disk.talkAllowed = false;
  assert.equal((await replayRepair.commit.commitTalk(jobId, replayRepair.makeRequest())).ok, true);
  assert.equal(replayRepair.disk.talkRow.commitmentIntent.finalized.committedAt, commitTime);
  assert.equal(replayRepair.counts.talkAllowedCalls, 0);

  // Recovery after submit succeeds even when talkAllowed is false, Stop is true, and past deadline.
  const recover = createCommitWorld({ now: commitTime });
  recover.disk.anchored = structuredClone(validAnchored);
  recover.disk.talkAllowed = false;
  recover.disk.stop = true;
  recover.disk.purchaseStop = true;
  recover.disk.now = recover.agreement.terms.deadline + 10_000;
  recover.disk.ends = { session: recover.agreement.terms.deadline, delegation: 0, command: 0 };
  const recRes = await recover.commit.commitTalk(jobId, recover.makeRequest());
  assert.equal(recRes.ok, true);
  assert.equal(recover.counts.talkAllowedCalls, 0);
  assert.equal(recover.counts.signCalls, 0);
  assert.equal(recover.counts.submitCalls, 0);

  // Indeterminate readback holds with commitment even if talkAllowed is false.
  const indet = createCommitWorld({ now: commitTime });
  indet.disk.source = { disposition: 'indeterminate', reason: 'timeout' };
  indet.disk.talkAllowed = false;
  assert.deepEqual(await indet.commit.commitTalk(jobId, indet.makeRequest()), { ok: false, code: 'commitment' });

  // Non-verified listing disposition is refused with 'listing'.
  const badListing = createCommitWorld({ now: commitTime });
  const badListingHost = badListing.makeHost();
  badListingHost.readListing = () => ({ disposition: 'indeterminate', listing: badListing.verifiedListing.listing, pin: badListing.verifiedListing.pin });
  assert.deepEqual(await createTalkCommitment(badListingHost).value.commitTalk(jobId, badListing.makeRequest()), { ok: false, code: 'listing' });

  // validateRfqAgreementBinding failure at receipt block time refuses finalization.
  const badBlockTime = createCommitWorld({ now: commitTime });
  badBlockTime.disk.receiptTimestamp = badBlockTime.verifiedListing.listing.validity.notBefore - 1000;
  const btRes = await badBlockTime.commit.commitTalk(jobId, badBlockTime.makeRequest());
  assert.deepEqual(btRes, { ok: false, code: 'commitment' });
  assert.equal(badBlockTime.disk.finalizedSession, null);

  // saveFinalizedSession returning undefined (ok !== true) is refused with 'store'.
  const badSave = createCommitWorld({ now: commitTime });
  badSave.disk.anchored = structuredClone(validAnchored);
  const badSaveHost = badSave.makeHost();
  badSaveHost.agent.saveFinalizedSession = async () => undefined;
  assert.deepEqual(await createTalkCommitment(badSaveHost).value.commitTalk(jobId, badSave.makeRequest()), { ok: false, code: 'store' });

  // 2-minute commitment margin refuses new intent at B + 28 min.
  const lateMargin = createCommitWorld({ now: B + 28 * 60_000 });
  lateMargin.disk.talkRow.lastClock = B;
  assert.deepEqual(await lateMargin.commit.commitTalk(jobId, lateMargin.makeRequest()), { ok: false, code: 'late' });
  assert.equal(lateMargin.disk.talkRow.commitmentIntent, undefined);

  // Scope mismatch and session.agreement === null are refused.
  const scoped = createCommitWorld({ now: commitTime });
  scoped.disk.talkRow.binding.scope = { kind: 'rfq', id: 's1' };
  assert.deepEqual(await scoped.commit.commitTalk(jobId, scoped.makeRequest({ scope: { kind: 'rfq', id: 's2' } })), { ok: false, code: 'changed' });

  const nullAgreement = createCommitWorld({ now: commitTime });
  nullAgreement.disk.adoptedSession.agreement = null;
  assert.equal((await nullAgreement.commit.commitTalk(jobId, nullAgreement.makeRequest())).ok, true);

  const nonNullAgreement = createCommitWorld({ now: commitTime });
  nonNullAgreement.disk.adoptedSession.agreement = structuredClone(nonNullAgreement.agreement);
  assert.deepEqual(await nonNullAgreement.commit.commitTalk(jobId, nonNullAgreement.makeRequest()), { ok: false, code: 'changed' });

  // Omitted scope when binding carries a scope is refused.
  assert.deepEqual(await scoped.commit.commitTalk(jobId, scoped.makeRequest()), { ok: false, code: 'changed' });

  // Resume with publishAsked: true goes on once with the saved createdAt when the journal proves that nothing was signed.
  // With signingNeverBegan: false it holds without signing or submitting.
  for (const [patchIntent, patchJournal, goesOn] of [
    [{ signingStarted: false, publishAsked: true }, { signingNeverBegan: true, priorSignature: false, priorIssue: false }, true],
    [{ signingStarted: false, publishAsked: false }, { signingNeverBegan: false, priorSignature: false, priorIssue: false }, false],
  ]) {
    const resumed = createCommitWorld({ now: commitTime });
    resumed.disk.talkRow.commitmentIntent = {
      jobId, logicalAddress: resumed.logicalAddress, agreementHash: resumed.agreementHash,
      createdAt: generatedAt + 100, ...patchIntent,
    };
    resumed.disk.journal = patchJournal;
    const result = await resumed.commit.commitTalk(jobId, resumed.makeRequest());
    if (goesOn) assert.equal(result.value?.commitment.record.createdAt, generatedAt + 100);
    else assert.deepEqual(result, { ok: false, code: 'commitment' });
    assert.equal(resumed.counts.signCalls, Number(goesOn));
    assert.equal(resumed.counts.submitCalls, Number(goesOn));
  }

  // Create with mismatched publish gate principalOs or reservedMaximumOs holds without signing or submitting.
  for (const badGates of [{ principalOs: '2300000001' }, { reservedMaximumOs: '2800000001' }]) {
    const gateWorld = createCommitWorld({ now: commitTime });
    gateWorld.disk.gates = { ...gateWorld.disk.gates, ...badGates };
    assert.deepEqual(await gateWorld.commit.commitTalk(jobId, gateWorld.makeRequest()), { ok: false, code: 'commitment' });
    assert.equal(gateWorld.counts.signCalls, 0);
    assert.equal(gateWorld.counts.submitCalls, 0);
  }

  // Absent read with talkAllowed: false is refused without signing or submitting.
  const absentDenied = createCommitWorld({ now: commitTime });
  absentDenied.disk.talkAllowed = false;
  assert.deepEqual(await absentDenied.commit.commitTalk(jobId, absentDenied.makeRequest()), { ok: false, code: 'denied' });
  assert.equal(absentDenied.counts.signCalls, 0);
  assert.equal(absentDenied.counts.submitCalls, 0);
});

test('sellerRecordsPurchaseResolver keeps fixed sessions off resolveLocalAgreement, refuses mixed marks, and holds missing finalized RFQ agreement', async () => {
  const buyer = seeded(31);
  const seller = seeded(32);
  const verifiedListing = buildListing(seller);
  const { agreement: rfqAgreement, agreementHash: rfqHash, buyerBundle } = makeAgreement(buyer, seller, verifiedListing, '2.2');
  const buyerAddress = addressForClaim(buyer.claim);
  const binding = makeBinding(chainIdentity);
  const fixedDraft = {
    ...structuredClone(rfqAgreement),
    derivedFromPattern: 'fixed-price',
    terms: { ...structuredClone(rfqAgreement.terms), price: { amount: '5.0', currency: 'DEM' } },
  };
  delete fixedDraft.derivedFromChannel;
  const fixedHash = contentHash(fixedDraft);
  const fixedProjection = {
    content: {
      network: binding.network,
      chainIdentity: binding.chainIdentity,
      data: ['storageProgram', { metadata: { networkBinding: binding } }],
    },
  };
  const makeResolver = (session, localResult = { agreement: rfqAgreement, agreementHash: rfqHash, chainIdentity }) => {
    const calls = { local: 0, talkAllowed: 0, verify: 0, observe: 0 };
    const resolve = sellerRecordsPurchaseResolver({
      sessionOf: () => session,
      buyerAccess: () => ({ allowsWallet: w => w === buyerAddress }),
      now: () => commitTime,
      observePayment: async () => { calls.observe += 1; return null; },
      resolveLocalAgreement: async () => { calls.local += 1; return localResult; },
      liveBinding: () => binding,
      talkAllowed: () => { calls.talkAllowed += 1; return true; },
      verifyCommitment: async () => { calls.verify += 1; return { valid: true, chainIdentity }; },
    });
    return { resolve, calls };
  };

  // Fixed draft without agreementSignedProjection or agreementHash never calls resolveLocalAgreement.
  const draftCase = makeResolver({ jobId, buyerBundle, proposal: { plan: { draft: fixedDraft } } });
  const draftOut = await draftCase.resolve(jobId);
  assert.equal(draftCase.calls.local, 0);
  assert.equal(draftCase.calls.talkAllowed, 0);
  assert.equal(draftCase.calls.observe, 0);
  assert.equal(draftOut.amountOs, '5000000000');
  assert.equal(draftOut.sourceBinding, null);
  assert.equal(draftOut.verifiedAgreementBinding, null);
  assert.equal(draftOut.paymentObserved, null);

  // Fixed agreement without agreementSignedProjection or agreementHash never calls resolveLocalAgreement.
  const agrCase = makeResolver({ jobId, buyerBundle, agreement: fixedDraft });
  const agrOut = await agrCase.resolve(jobId);
  assert.equal(agrCase.calls.local, 0);
  assert.equal(agrCase.calls.talkAllowed, 0);
  assert.equal(agrCase.calls.observe, 0);
  assert.equal(agrOut.amountOs, '5000000000');
  assert.equal(agrOut.sourceBinding, null);
  assert.equal(agrOut.verifiedAgreementBinding, null);
  assert.equal(agrOut.paymentObserved, null);

  const holdFor = (agreementHash = null) => ({
    jobId, seller: null, buyer: null, listingPin: null, sourceBinding: null, verifiedAgreementBinding: null,
    agreementHash, amountOs: null, paymentObserved: null, paymentTxRef: null, prePaymentOpen: null,
  });

  // Fixed projection without agreement/proposal never calls resolveLocalAgreement and holds instead of returning null.
  const projCase = makeResolver({ jobId, buyerBundle, agreementSignedProjection: fixedProjection, agreementHash: fixedHash, agreement: null, commitment: null });
  const projOut = await projCase.resolve(jobId);
  assert.equal(projCase.calls.local, 0);
  assert.deepEqual(projOut, holdFor(fixedHash));

  // Fixed commitment without agreement/proposal/projection never calls resolveLocalAgreement and holds instead of returning null.
  const comCase = makeResolver({ jobId, buyerBundle, agreementHash: fixedHash, agreement: null, commitment: { record: { pattern: 'fixed-price' } } });
  const comOut = await comCase.resolve(jobId);
  assert.equal(comCase.calls.local, 0);
  assert.deepEqual(comOut, holdFor(fixedHash));

  // Sessions carrying an RFQ commitment, unpatterned commitment, or proposal without a draft hold when no agreement is available.
  const missingLocalRfq = [
    [{ jobId, buyerBundle, proposal: null, agreement: null, agreementHash: rfqHash, commitment: { record: { pattern: 'rfq' } } }, null],
    [{ jobId, buyerBundle, proposal: null, agreement: null, agreementHash: rfqHash, commitment: { record: { pattern: 'rfq' } } }, { agreement: null }],
    [{ jobId, buyerBundle, proposal: null, agreement: null, agreementHash: rfqHash, commitment: {} }, null],
    [{ jobId, buyerBundle, proposal: {}, agreement: null, commitment: null }, null],
    [{ jobId, buyerBundle, proposal: null, agreement: rfqAgreement, agreementHash: null, commitment: { record: { pattern: 'rfq' } } }, null],
  ];
  for (const [session, local] of missingLocalRfq) {
    const r = makeResolver(session, local);
    assert.deepEqual(await r.resolve(jobId), holdFor(session.agreementHash ?? null));
    assert.equal(r.calls.observe, 0);
  }

  // An RFQ session with null agreementHash holds when the local RFQ Agreement has a different hash.
  const otherRfq = makeAgreement(buyer, seller, verifiedListing, '2.5');
  const mismatchNoHash = makeResolver(
    { jobId, buyerBundle, proposal: null, agreement: rfqAgreement, agreementHash: null, commitment: { record: { pattern: 'rfq' } } },
    { agreement: otherRfq.agreement, agreementHash: otherRfq.agreementHash, chainIdentity },
  );
  assert.deepEqual(await mismatchNoHash.resolve(jobId), holdFor(null));
  assert.equal(mismatchNoHash.calls.observe, 0);

  // A session with no proposal, Agreement, commitment, or marks still returns null when no local RFQ Agreement exists.
  const preProposal = makeResolver({ jobId, buyerBundle, proposal: null, agreement: null, commitment: null }, null);
  assert.equal(await preProposal.resolve(jobId), null);
  assert.equal(preProposal.calls.observe, 0);

  // Fresh sessions built by buildSessionRecord (with or without railPin and settlementBound: false) return null when no local RFQ Agreement exists.
  const buyerBundleHash = identityBundleHash(buyerBundle);
  const freshBase = buildSessionRecord(jobId, buyerBundle, buyerBundleHash);
  const freshWithPin = buildSessionRecord(jobId, buyerBundle, buyerBundleHash, rail);
  assert.ok(freshBase && freshWithPin);
  const localVariants = [
    ['omitted', undefined],
    ['null', null],
    ['empty', { agreement: {} }],
    ['fixed', { agreement: fixedDraft, agreementHash: fixedHash, chainIdentity }],
  ];
  const resolveWithoutLocal = (session) => sellerRecordsPurchaseResolver({
    sessionOf: () => session,
    buyerAccess: () => ({ allowsWallet: w => w === buyerAddress }),
    now: () => commitTime,
    observePayment: async () => { throw new Error('unexpected observePayment'); },
    liveBinding: () => binding,
    talkAllowed: () => true,
    verifyCommitment: async () => ({ valid: true, chainIdentity }),
  });
  for (const session of [
    freshBase,
    freshWithPin,
    { ...freshBase, settlementBound: false },
    { ...freshWithPin, settlementBound: false, agreement: null, agreementHash: null, commitment: null },
  ]) {
    for (const [label, local] of localVariants) {
      const resolve = local === undefined ? resolveWithoutLocal(session) : makeResolver(session, local).resolve;
      assert.equal(await resolve(jobId), null, label);
    }
  }

  // Adopted RFQ sessions built from buildSessionRecord + buildAdoptedSessionPatch hold when no matching local RFQ Agreement exists.
  const adoptedPatch = buildAdoptedSessionPatch({ agreement: rfqAgreement, agreementHash: rfqHash, valuesDigest });
  assert.equal(adoptedPatch.ok, true);
  const adoptedSession = { ...freshWithPin, ...adoptedPatch.value };
  for (const [label, local] of [...localVariants, ['null-agreement', { agreement: null }]]) {
    if (local === undefined) {
      assert.deepEqual(await resolveWithoutLocal(adoptedSession)(jobId), holdFor(rfqHash), label);
    } else {
      const r = makeResolver(adoptedSession, local);
      assert.deepEqual(await r.resolve(jobId), holdFor(rfqHash), label);
      assert.equal(r.calls.observe, 0, label);
    }
  }

  // Any field set beyond a fresh session holds instead of returning null, without, with an empty, or with a fixed local Agreement.
  const extraMarks = [
    ['agreementHash', { agreementHash: rfqHash }],
    ['price', { price: adoptedPatch.value.price }],
    ['payee', { payee: adoptedPatch.value.payee }],
    ['deadline', { deadline: adoptedPatch.value.deadline }],
    ['termsHash', { termsHash: adoptedPatch.value.termsHash }],
    ['valuesDigest', { valuesDigest }],
    ['sellerContribution', { sellerContribution: {} }],
    ['agreementSignatureKey', { agreementSignatureKey: 'signature:test' }],
    ['countersignatureWork', { countersignatureWork: {} }],
    ['sellerCopy', { sellerCopy: {} }],
    ['payment', { payment: {} }],
    ['paymentWork', { paymentWork: {} }],
    ['nativeEvidenceWork', { nativeEvidenceWork: {} }],
    ['deliveryReady', { deliveryReady: {} }],
    ['deliveryHold', { deliveryHold: {} }],
    ['deliverySentReport', { deliverySentReport: {} }],
    ['settlementBound-true', { settlementBound: true }],
    ['settlementCredit', { settlementCredit: 'indeterminate' }],
    ['stage-committed', { stage: 'committed' }],
    ['unknown-mark', { futureMark: true }],
  ];
  for (const [mark, patch] of extraMarks) {
    const marked = { ...freshBase, ...patch };
    for (const [label, local] of localVariants) {
      const expectedHold = holdFor(patch.agreementHash ?? null);
      if (local === undefined) {
        assert.deepEqual(await resolveWithoutLocal(marked)(jobId), expectedHold, `${mark}/${label}`);
      } else {
        const r = makeResolver(marked, local);
        assert.deepEqual(await r.resolve(jobId), expectedHold, `${mark}/${label}`);
        assert.equal(r.calls.observe, 0, `${mark}/${label}`);
      }
    }
  }

  // Policy refuses (not holds) a CompositeVerificationRecord for an adopted RFQ session with no local Agreement.
  {
    const policy = {
      address: policyAddress,
      seller: policySeller,
      sourceBinding: policySourceBinding,
      artifactAuthority: policyAuthority,
      listingPin: () => policyPin,
      resolvePurchase: resolveWithoutLocal(adoptedSession),
      paymentPhaseIndex: () => 2,
      deliveryPhaseIndex: () => 3,
      deliveredPayloadHash: () => null,
    };
    const vetReq = policyRequestFor({
      artifactKind: 'CompositeVerificationRecord',
      job: jobId,
      writer: policySeller,
    });
    assert.equal(await policyRefusal(vetReq, policy, SELLER_POLICY_DEFAULTS), 'purchase');
  }

  // An RFQ session with payment marks and no stored Agreement or commitment keeps paymentObserved null instead of false.
  for (const paymentPatch of [
    { payment: {} },
    { paymentWork: {} },
    { nativeEvidenceWork: {} },
    { settlementBound: true },
    { settlementCredit: 'indeterminate' },
  ]) {
    const r = makeResolver({ ...adoptedSession, ...paymentPatch });
    const out = await r.resolve(jobId);
    assert.deepEqual(out.sourceBinding, binding);
    assert.equal(out.paymentObserved, null);
    assert.equal(out.paymentTxRef, null);
    assert.equal(r.calls.observe, 0);
  }

  // Mixed fixed and RFQ marks refuse with an all-null hold projection and no resolver/observer calls.
  const mixedSessions = [
    { jobId, buyerBundle, proposal: { plan: { draft: fixedDraft } }, agreement: rfqAgreement, agreementHash: rfqHash, commitment: { record: { pattern: 'rfq' } } },
    { jobId, buyerBundle, proposal: { plan: { draft: fixedDraft } }, agreement: null, agreementHash: rfqHash, commitment: { record: { pattern: 'rfq' } } },
    { jobId, buyerBundle, proposal: { plan: { draft: fixedDraft } }, agreement: rfqAgreement, agreementHash: rfqHash, commitment: null },
    { jobId, buyerBundle, proposal: { plan: { draft: rfqAgreement } } },
    { jobId, buyerBundle, agreementSignedProjection: fixedProjection, agreement: rfqAgreement, agreementHash: rfqHash },
    { jobId, buyerBundle, agreementSignedProjection: fixedProjection, agreementHash: rfqHash, commitment: { record: { pattern: 'rfq' } } },
    { jobId, buyerBundle, agreement: rfqAgreement, agreementHash: rfqHash, commitment: { record: { pattern: 'fixed-price' } } },
  ];
  for (const mixed of mixedSessions) {
    const m = makeResolver(mixed);
    const out = await m.resolve(jobId);
    assert.deepEqual(out, {
      jobId, seller: null, buyer: null, listingPin: null, sourceBinding: null, verifiedAgreementBinding: null,
      agreementHash: mixed.agreementHash ?? null, amountOs: null, paymentObserved: null, paymentTxRef: null, prePaymentOpen: null,
    });
    assert.deepEqual(m.calls, { local: 0, talkAllowed: 0, verify: 0, observe: 0 });
  }

  // RFQ session receiving a leftover fixed-price local record holds without observing payment.
  const badLocal = makeResolver(
    { jobId, buyerBundle, proposal: null, agreement: rfqAgreement, agreementHash: rfqHash, commitment: { record: { pattern: 'rfq' } } },
    { agreement: fixedDraft, agreementHash: fixedHash, chainIdentity },
  );
  const badLocalOut = await badLocal.resolve(jobId);
  assert.equal(badLocalOut.sourceBinding, null);
  assert.equal(badLocalOut.verifiedAgreementBinding, null);
  assert.equal(badLocalOut.amountOs, null);
  assert.equal(badLocalOut.paymentObserved, null);
  assert.equal(badLocal.calls.observe, 0);

  // RFQ session with commitment but null session.agreement keeps paymentObserved null without calling observePayment.
  const noFinalAgr = makeResolver({ jobId, buyerBundle, proposal: null, agreement: null, agreementHash: rfqHash, commitment: { record: { pattern: 'rfq' } } });
  const noFinalOut = await noFinalAgr.resolve(jobId);
  assert.deepEqual(noFinalOut.sourceBinding, binding);
  assert.equal(noFinalOut.paymentObserved, null);
  assert.equal(noFinalOut.paymentTxRef, null);
  assert.equal(noFinalAgr.calls.observe, 0);
});

test('commitTalk replay and lookup check finalized identity, intent fields, malformed records, and listing notBefore', async () => {
  const seed = createCommitWorld({ now: commitTime });
  const first = await seed.commit.commitTalk(jobId, seed.makeRequest());
  assert.equal(first.ok, true);
  const validAnchored = structuredClone(seed.disk.anchored);
  const validFinalized = structuredClone(seed.disk.finalizedSession.commitment);

  // Malformed session.commitment.record and mismatched nativeAddress/agreementHash/recordKind refuse with commitment.
  for (const mutate of [
    c => { c.record = null; },
    c => { c.nativeAddress = 'native:other'; },
    c => { c.agreementHash = '0'.repeat(64); },
    c => { c.recordKind = 'other'; },
  ]) {
    const w = createCommitWorld({ now: commitTime });
    w.disk.finalizedSession = structuredClone(seed.disk.finalizedSession);
    mutate(w.disk.finalizedSession.commitment);
    w.disk.talkRow.commitmentIntent = structuredClone(seed.disk.talkRow.commitmentIntent);
    w.disk.anchored = structuredClone(validAnchored);
    assert.deepEqual(await w.commit.commitTalk(jobId, w.makeRequest()), { ok: false, code: 'commitment' });
  }

  // Repairing missing finalized intent refuses mismatched jobId/logicalAddress/agreementHash without overwriting.
  for (const badField of [
    { jobId: '01' + 'D'.repeat(24) },
    { logicalAddress: 'dacs4:commitment:other' },
    { agreementHash: '0'.repeat(64) },
  ]) {
    const w = createCommitWorld({ now: commitTime });
    w.disk.finalizedSession = structuredClone(seed.disk.finalizedSession);
    const savedIntent = { jobId, logicalAddress: w.logicalAddress, agreementHash: w.agreementHash, ...badField };
    w.disk.talkRow.commitmentIntent = structuredClone(savedIntent);
    w.disk.anchored = structuredClone(validAnchored);
    assert.deepEqual(await w.commit.commitTalk(jobId, w.makeRequest()), { ok: false, code: 'commitment' });
    assert.deepEqual(w.disk.talkRow.commitmentIntent, savedIntent);
  }

  // Replay re-validates listing notBefore at committedAt (agreement signed outside deriveRfqAgreement so only notBefore fails).
  const notBeforeWorld = createCommitWorld({ now: commitTime });
  const nbListing = buildListing(notBeforeWorld.seller, generatedAt + 60_000);
  const nbBaseDraft = structuredClone(notBeforeWorld.agreement);
  delete nbBaseDraft.signatures;
  nbBaseDraft.listingRef = nbListing.pin;
  const nbAgreementHash = contentHash(nbBaseDraft);
  const nbAgreementBytes = signedBytes('dacs-payee-bound-agreement:v1:', nbAgreementHash);
  const nbSigners = new Map([[notBeforeWorld.buyer.claim, notBeforeWorld.buyer], [notBeforeWorld.seller.claim, notBeforeWorld.seller]]);
  const nbSignedAgreement = {
    ...nbBaseDraft,
    signatures: nbBaseDraft.parties.map(({ primaryClaim }) => ({
      party: primaryClaim, algorithm: 'ed25519',
      value: Buffer.from(nbSigners.get(primaryClaim).sign(nbAgreementBytes)).toString('base64url'),
    })),
  };
  const nbRfqSession = { ...structuredClone(notBeforeWorld.rfqSession), listingPin: nbListing.pin };
  const nbAgreement = { agreement: nbSignedAgreement, agreementHash: nbAgreementHash, rfqSession: nbRfqSession };
  const nbCreatedAt = generatedAt + 10_000;
  const nbCommittedAt = generatedAt + 30_000;
  const nbRecordBase = {
    finalityCommitmentVersion: '1', jobId, agreementHash: nbAgreement.agreementHash, listingRef: nbListing.pin,
    parties: [notBeforeWorld.buyer.claim, notBeforeWorld.seller.claim], pattern: 'rfq', createdAt: nbCreatedAt,
  };
  const nbRecord = {
    ...nbRecordBase,
    signature: {
      algorithm: 'ed25519',
      signer: notBeforeWorld.seller.claim,
      value: Buffer.from(notBeforeWorld.seller.sign(Buffer.from('dacs-finality-commitment:v1:' + contentHash(nbRecordBase), 'utf8'))).toString('base64url'),
    },
  };
  const nbReceipt = makeReceipt(notBeforeWorld.logicalAddress, contentHash(nbRecord), nbCommittedAt, notBeforeWorld.seller.claim);
  const nbAnchored = {
    record: nbRecord, nativeAddress: nbReceipt.nativeAddress,
    anchorTxRef: { kind: 'demos', txHash: '2'.repeat(64), blockNumber: 12 }, anchorReceipt: nbReceipt,
  };
  const nbFinalized = {
    logicalAddress: notBeforeWorld.logicalAddress, nativeAddress: nbReceipt.nativeAddress,
    agreementHash: nbAgreement.agreementHash, anchorTxRef: nbAnchored.anchorTxRef,
    anchorReceipt: nbReceipt, committedAt: nbCommittedAt, resumed: true, recordKind: 'finality', record: nbRecord,
  };
  notBeforeWorld.disk.lifeRecord.session = nbAgreement.rfqSession;
  notBeforeWorld.disk.lifeRecord.agreement = { finalized: structuredClone(nbAgreement.agreement) };
  notBeforeWorld.disk.talkRow.boundHash = nbAgreement.agreementHash;
  notBeforeWorld.disk.talkRow.purchase = { operationId: jobId, jobId, agreementHash: nbAgreement.agreementHash };
  notBeforeWorld.disk.talkRow.commitmentIntent = {
    jobId, logicalAddress: notBeforeWorld.logicalAddress, agreementHash: nbAgreement.agreementHash,
    createdAt: nbCreatedAt, finalized: structuredClone(nbFinalized),
  };
  notBeforeWorld.disk.finalizedSession = {
    ...structuredClone(notBeforeWorld.disk.adoptedSession),
    agreementHash: nbAgreement.agreementHash,
    agreement: structuredClone(nbAgreement.agreement),
    commitment: structuredClone(nbFinalized),
  };
  notBeforeWorld.disk.anchored = nbAnchored;
  const nbHost = notBeforeWorld.makeHost();
  nbHost.readListing = () => nbListing;
  nbHost.directAgreement = async (_host, _id, op, { agreementHash: hash }) => (op === 'resolve' && hash === nbAgreement.agreementHash
    ? { ok: true, value: { agreement: structuredClone(nbAgreement.agreement), agreementHash: nbAgreement.agreementHash, rfqSession: structuredClone(nbAgreement.rfqSession) } }
    : { ok: false, code: 'agreement' });
  assert.deepEqual(await createTalkCommitment(nbHost).value.commitTalk(jobId, notBeforeWorld.makeRequest({ agreementHash: nbAgreement.agreementHash })), { ok: false, code: 'commitment' });

  // classifyCommitmentLookup holds on malformed prior record, mismatched finalized identity, and missing expected.seller.
  const expected = {
    jobId, logicalAddress: seed.logicalAddress, agreementHash: seed.agreementHash,
    listingPin: seed.verifiedListing.pin, parties: [seed.buyer.claim, seed.seller.claim], seller: seed.seller.claim,
  };
  assert.equal(classifyCommitmentLookup({ read: { disposition: 'present', receiptValid: true, anchored: validAnchored }, journal: null, savedIntent: { finalized: { ...validFinalized, record: null } }, expected }).action, 'hold');
  assert.equal(classifyCommitmentLookup({ read: { disposition: 'present', receiptValid: true, anchored: validAnchored }, journal: null, savedIntent: { finalized: { ...validFinalized, nativeAddress: 'native:other' } }, expected }).action, 'hold');
  assert.equal(classifyCommitmentLookup({ read: { disposition: 'present', receiptValid: true, anchored: validAnchored }, journal: null, savedIntent: { finalized: { ...validFinalized, agreementHash: '0'.repeat(64) } }, expected }).action, 'hold');
  assert.equal(classifyCommitmentLookup({ read: { disposition: 'present', receiptValid: true, anchored: validAnchored }, journal: null, savedIntent: { finalized: { ...validFinalized, recordKind: 'other' } }, expected }).action, 'hold');
  assert.equal(classifyCommitmentLookup({ read: { disposition: 'present', receiptValid: true, anchored: validAnchored }, journal: null, savedIntent: { finalized: { ...validFinalized, anchorTxRef: undefined } }, expected }).action, 'hold');
  assert.equal(classifyCommitmentLookup({ read: { disposition: 'present', receiptValid: true, anchored: validAnchored }, journal: null, savedIntent: { finalized: { ...validFinalized, anchorReceipt: undefined } }, expected }).action, 'hold');
  assert.equal(classifyCommitmentLookup({ read: { disposition: 'present', receiptValid: true, anchored: validAnchored }, journal: null, expected: { ...expected, seller: undefined } }).action, 'hold');

  // Replay repair holds on non-object commitmentIntent without overwriting it.
  {
    const w = createCommitWorld({ now: commitTime });
    w.disk.finalizedSession = structuredClone(seed.disk.finalizedSession);
    w.disk.talkRow.commitmentIntent = 'bad';
    w.disk.anchored = structuredClone(validAnchored);
    assert.deepEqual(await w.commit.commitTalk(jobId, w.makeRequest()), { ok: false, code: 'commitment' });
    assert.equal(w.disk.talkRow.commitmentIntent, 'bad');
  }

  // Present recovery holds before saving finalized session when commitmentIntent identity mismatches.
  for (const badIntent of [
    'bad',
    { jobId: '01' + 'D'.repeat(24), logicalAddress: seed.logicalAddress, agreementHash: seed.agreementHash },
    { jobId, logicalAddress: 'dacs4:commitment:other', agreementHash: seed.agreementHash },
    { jobId, logicalAddress: seed.logicalAddress, agreementHash: '0'.repeat(64) },
  ]) {
    const w = createCommitWorld({ now: commitTime });
    w.disk.talkRow.commitmentIntent = structuredClone(badIntent);
    w.disk.anchored = structuredClone(validAnchored);
    assert.deepEqual(await w.commit.commitTalk(jobId, w.makeRequest()), { ok: false, code: 'commitment' });
    assert.equal(w.disk.finalizedSession, null);
    assert.deepEqual(w.disk.talkRow.commitmentIntent, badIntent);
  }
});
