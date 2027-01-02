import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canonicalize, contentHash, ed25519Sign, finalityCommitmentAddress,
  identityBundleHash, privateKeyFromSeed, publicKeyFromSeed, rawPublicKey, sha256Hex, signedBytes,
} from '@kynesyslabs/dacs';
import { deriveRfqAgreement } from '@kynesyslabs/dacs/negotiate';
import { DACS_SELLER_HTTP_PATHS as PATHS, purchaseDeal } from '@kynesyslabs/dacs/wire';
await import('./helpers/kit-guard-fixture.mjs');
const { addressForClaim } = await import('../src/dacs/demos-claims.mjs');
const {
  checkCommitmentChainBinding,
  checkStopForPaidDelivery,
} = await import('../src/dacs/negotiation/delivery-checks.mjs');
const { createDelegatedCommand } = await import('../src/dacs/seller-delegated-command.mjs');
const { SellerTransportError } = await import('../src/dacs/seller-transport-auth.mjs');

const JOB_ID = '01' + 'C'.repeat(24);
const GENERATED_AT = Date.UTC(2026, 2, 1);
const TIMEOUT_MS = 300_000;
const B_TIME = GENERATED_AT + TIMEOUT_MS + 30_000;
const ARRIVED_AT = GENERATED_AT + 20_000;
const CLOSED_AT = ARRIVED_AT + 10_000;
const SESSION_END = B_TIME + 1_800_000;
const DEADLINE_SEC = 21_600;
const LIVE_CHAIN = 'chain-live-main';
const OTHER_CHAIN = 'chain-other-alt';
const RAIL = { railId: 'demos-native:DEM', railVersion: 1 };
const PRICING = { kind: 'negotiable', bandCenter: { amount: '2.5', currency: 'DEM' }, minPct: 20, maxPct: 12 };
const ENDPOINT = 'https://seller-range.test.invalid';
const TX_HASH = '11'.repeat(32);
const CLAIM_ID = 'claim-14-one';

function seeded(byte) {
  const seed = Uint8Array.from(Buffer.alloc(32, byte));
  const raw = Buffer.from(rawPublicKey(publicKeyFromSeed(seed))).toString('hex');
  return {
    claim: `did:demos:agent:${raw}`,
    sign: bytes => Buffer.from(ed25519Sign(bytes, privateKeyFromSeed(seed))).toString('base64url'),
  };
}

function partyFor(claim, locator) {
  const identityBundle = {
    bundleVersion: '1', presentedBy: claim, presentedAt: GENERATED_AT - 1_000,
    claims: [{ ref: claim }],
    presentation: { kind: 'per-claim', signatures: [{ ref: claim, signature: 'proof' }] },
  };
  const vetRecordRef = { anchor: { kind: 'storage-program', locator }, contentHash: sha256Hex(locator) };
  return {
    input: { identityBundle, vetRecordRef },
    binding: { primaryClaim: claim, vetRecordRef, bundleHash: identityBundleHash(identityBundle) },
  };
}

function buildFixture() {
  const buyer = seeded(0x31);
  const seller = seeded(0x32);
  const unsigned = {
    dacsVersion: '1', listingVersion: 1, listingId: 'rfq-14',
    seller: {
      identity: {
        bundleVersion: '1', presentedBy: seller.claim, presentedAt: Date.UTC(2026, 0, 1),
        claims: [{ ref: seller.claim }],
        presentation: { kind: 'per-claim', signatures: [{ ref: seller.claim, signature: 'id-proof' }] },
      },
      displayName: 'RFQ Report 14', publicEndpoint: ENDPOINT,
    },
    offering: {
      title: 'RFQ Report 14', description: 'RFQ Report 14', category: 'data.test', tags: ['report'],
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
  const bParty = partyFor(buyer.claim, `dacs2:vet:${JOB_ID}:buyer`);
  const sParty = partyFor(seller.claim, `dacs2:vet:${JOB_ID}:seller`);
  const channelId = sha256Hex('channel-14');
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
    verifiedListing,
    buyer: bParty.input,
    seller: sParty.input,
    selectedRail: RAIL,
    payoutBindings,
    session: rfqSession,
    generatedAt: GENERATED_AT,
  });
  const unsignedHash = contentHash({ ...draft });
  const agreementBytes = signedBytes('dacs-payee-bound-agreement:v1:', unsignedHash);
  const signers = new Map([[buyer.claim, buyer], [seller.claim, seller]]);
  const agreement = structuredClone({
    ...draft,
    signatures: draft.parties.map(({ primaryClaim }) => ({
      party: primaryClaim, algorithm: 'ed25519',
      value: signers.get(primaryClaim).sign(agreementBytes),
    })),
  });
  const agreementHash = contentHash(agreement);
  const logicalAddress = finalityCommitmentAddress(JOB_ID);
  const commitment = {
    jobId: JOB_ID,
    agreementHash,
    pattern: 'rfq',
    chain: LIVE_CHAIN,
    logicalAddress,
    commitmentHash: sha256Hex(`commit-${JOB_ID}`),
    verified: true,
  };
  const payment = {
    fresh: true,
    verified: true,
    txHash: TX_HASH,
    payer: buyer.claim,
    amountOs: '2300000000',
    phase: 'pay-dem',
    rail: RAIL.railId,
    payee: payoutBindings[0].payeeAddress,
    includedAt: SESSION_END - 1,
    agreementHash,
    commitmentAddress: logicalAddress,
    claimId: CLAIM_ID,
  };
  const authority = {
    verifiedListing,
    buyer: bParty.input,
    seller: sParty.input,
    selectedRail: RAIL,
    payoutBindings,
  };
  return {
    buyer, seller, listing, pin, verifiedListing, rfqSession, agreement, agreementHash,
    logicalAddress, commitment, payment, authority,
  };
}

test('Paid without copy: real purchaseDeal checks talkAllowed before commitment and liveChain after without talkAllowed', async () => {
  const fx = buildFixture();
  const calls = { talkAllowed: 0 };
  const job = {
    role: 'seller',
    operationId: JOB_ID,
    jobId: JOB_ID,
    authority: fx.authority,
    priceTalk: true, // as the seller's purchase.mjs marks every job of a talk
    lifecycle: { revision: 1, session: fx.rfqSession, finalized: structuredClone(fx.agreement) },
    talk: { revision: 1, endsAt: B_TIME, closedAt: CLOSED_AT, purchase: { operationId: JOB_ID, jobId: JOB_ID, agreementHash: fx.agreementHash } },
    stopped: false,
    ends: { session: SESSION_END, delegation: SESSION_END, command: SESSION_END },
    arrivedAt: ARRIVED_AT,
    boundHash: fx.agreementHash,
    admission: { agreementHash: fx.agreementHash, admittedAt: CLOSED_AT + 1_000 },
    adopted: { agreementHash: fx.agreementHash, amountOs: '2300000000' },
    commitment: undefined,
    liveChain: LIVE_CHAIN,
  };
  const resolved = {
    ok: true,
    value: {
      agreement: fx.agreement,
      agreementHash: fx.agreementHash,
      rfqSession: fx.rfqSession,
      output: {},
      contextDelta: {},
      phaseSummary: [{ index: 0, kind: 'negotiate-rfq', outcome: 'ok' }],
      live: false,
    },
  };
  const host = {
    withJob: async (_id, run) => run(),
    read: () => job,
    clock: () => SESSION_END + 1,
    authorized: () => true,
    talkAllowed: () => {
      calls.talkAllowed++;
      if (job.commitment) throw new Error('talkAllowed must not run after commitment');
      return true;
    },
    resolve: async () => resolved,
    swap: () => false,
  };

  // Before commitment: talkAllowed is required.
  const preCommit = await purchaseDeal(host, JOB_ID, fx.agreementHash, 'commit');
  assert.equal(calls.talkAllowed > 0, true);
  assert.equal(preCommit.ok, false); // past commit cutoff without commitment

  // After commitment: talkAllowed throws if called; wrong live chain fails; matching live chain delivers past session end.
  job.commitment = { agreementHash: fx.agreementHash, pattern: 'rfq', chain: LIVE_CHAIN };
  job.liveChain = OTHER_CHAIN;
  const wrongChain = await purchaseDeal(host, JOB_ID, fx.agreementHash, 'deliver');
  assert.deepEqual(wrongChain, { ok: false, code: 'commitment' });

  job.liveChain = LIVE_CHAIN;
  const beforeCalls = calls.talkAllowed;
  const delivered = await purchaseDeal(host, JOB_ID, fx.agreementHash, 'deliver');
  assert.equal(delivered.ok, true);
  assert.equal(calls.talkAllowed, beforeCalls, 'talkAllowed never called after commitment');
});

test('Purchase Stop allows delivery of verified paid order only; KILL blocks it while readback stays open', () => {
  assert.deepEqual(checkStopForPaidDelivery({ kill: true, purchaseStop: false, verifiedPaid: true }), { allowed: false, readAvailable: true, code: 'seller_stopped' });
  assert.deepEqual(checkStopForPaidDelivery({ kill: false, purchaseStop: true, verifiedPaid: false }), { allowed: false, readAvailable: true, code: 'stopped' });
  assert.deepEqual(checkStopForPaidDelivery({ kill: false, purchaseStop: true, verifiedPaid: true }), { allowed: true, readAvailable: true, code: null });
});

test('Delivery: a missing commitment never counts as bound to the live chain', () => {
  assert.equal(checkCommitmentChainBinding({ commitment: null, liveBinding: LIVE_CHAIN, agreementHash: 'a'.repeat(64), jobId: JOB_ID }).ok, false);
});

test('lateReport aligns delegation.payload.expiresAt with session end for negotiable listings', async () => {
  const buyer = 'did:demos:agent:TEST-buyer';
  const seller = 'did:demos:agent:TEST-seller';
  const hash = 'ab'.repeat(32);
  const makeCommand = (delegationEnd, sessionEnd) => {
    const scope = {
      buyer, seller, jobId: 'one', listingPin: { id: 'p1' }, contextScopeHash: hash,
      agreementHash: hash, route: PATHS.payments, expiresAt: Math.min(sessionEnd, delegationEnd),
    };
    const body = {
      capability: 'TEST-cap-one',
      requestId: 'TEST-req-one',
      scope,
      delegation: {
        payload: {
          version: '1', kind: 'TEST', buyer, sessionPublicKey: 'TEST', seller,
          listingPin: { id: 'p1' }, jobId: 'one', notBefore: 0, expiresAt: delegationEnd, profile: 'TEST',
        },
        signature: 'TEST',
      },
      body: { route: PATHS.payments, jobId: 'one', payload: { jobId: 'one', txHash: hash, payerPayingKey: buyer, nativePaymentEvidence: 'TEST-ev' } },
    };
    return { ...body, bodyHash: sha256Hex(canonicalize(body)) };
  };

  const runs = [];
  const gateRefusal = new SellerTransportError('seller_session_capability_expired', 408);
  const makeHost = (sessionEnd, delegationEnd) => createDelegatedCommand({
    handle: { registerSchema() {}, transaction: () => { throw new Error('no command row'); } },
    hostLease: {},
    sessions: { state: () => ({ status: 'live', expiresAt: sessionEnd }) },
    sessionStore: { delegatedDigest: () => hash },
    capabilities: {
      requireDelegatedCapability: () => { throw gateRefusal; },
      requirePaymentReadback: () => ({ jobId: 'one', scope: { ...makeCommand(delegationEnd, sessionEnd).scope, endpoint: ENDPOINT } }),
    },
    listing: { seller: { publicEndpoint: ENDPOINT }, pricing: { kind: 'negotiable' } },
    now: () => sessionEnd + 1_000,
    endpointProof: { current() {}, signEnvelope() {} },
    rows: {},
    releaseUnits: () => {},
  });
  const wire = { signer: { claim: seller }, bootstrap: { enter: () => ({ end: () => {} }) }, readSigner: async () => ({ sign: async () => Buffer.alloc(64, 1) }) };
  const agent = { submitLatePayment: async input => { runs.push(input); return { status: 'payment-evidenced', delivery: { status: 'delivered' } }; }, assertSettlementCredit: () => {}, retainsPaymentClaim: () => false };

  // A correct minimum in scope cannot make either mismatch valid.
  for (const delegationEnd of [SESSION_END - 1_000, SESSION_END - 1, SESSION_END + 1]) {
    const badBody = makeCommand(delegationEnd, SESSION_END);
    await assert.rejects(() => makeHost(SESSION_END, delegationEnd).command({
      rawBody: Buffer.from(canonicalize(badBody)), body: badBody, wire, agent, explicitResumeScope: null,
    }), err => err === gateRefusal);
    assert.equal(runs.length, 0);
  }

  // Aligned delegation.payload.expiresAt === sessionEnd passes includedBefore === sessionEnd.
  const goodBody = makeCommand(SESSION_END, SESSION_END);
  const ok = await makeHost(SESSION_END, SESSION_END).command({ rawBody: Buffer.from(canonicalize(goodBody)), body: goodBody, wire, agent, explicitResumeScope: null });
  assert.equal(ok.status, 200);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].includedBefore, SESSION_END);
});

test('After a stop, purchaseDeal allows the delivery of an order from a talk only once it is committed and its payment is verified', async () => {
  const fx = buildFixture();
  const baseJob = () => ({
    role: 'seller',
    operationId: JOB_ID,
    jobId: JOB_ID,
    authority: fx.authority,
    priceTalk: true, // as the seller's purchase.mjs marks every job of a talk
    lifecycle: { revision: 1, session: fx.rfqSession, finalized: structuredClone(fx.agreement) },
    talk: { revision: 1, endsAt: B_TIME, closedAt: CLOSED_AT, purchase: { operationId: JOB_ID, jobId: JOB_ID, agreementHash: fx.agreementHash } },
    stopped: true,
    ends: { session: SESSION_END, delegation: SESSION_END, command: SESSION_END },
    arrivedAt: ARRIVED_AT,
    boundHash: fx.agreementHash,
    admission: { agreementHash: fx.agreementHash, admittedAt: CLOSED_AT + 1_000 },
    adopted: { agreementHash: fx.agreementHash, amountOs: '2300000000' },
    commitment: { agreementHash: fx.agreementHash, pattern: 'rfq', chain: LIVE_CHAIN },
    liveChain: LIVE_CHAIN,
  });
  const makeHost = (job, verifiedPaid) => ({
    withJob: async (_id, run) => run(),
    read: () => job,
    clock: () => SESSION_END + 1,
    authorized: () => true,
    talkAllowed: () => { throw new Error('talkAllowed must not run after commitment'); },
    resolve: async () => ({
      ok: true,
      value: {
        agreement: fx.agreement,
        agreementHash: fx.agreementHash,
        rfqSession: fx.rfqSession,
        output: {},
        contextDelta: {},
        phaseSummary: [{ index: 0, kind: 'negotiate-rfq', outcome: 'ok' }],
        live: false,
      },
    }),
    swap: () => false,
    ...(verifiedPaid !== undefined ? { verifiedPaid } : {}),
  });

  // Without verifiedPaid hook or returning false, stopped deliver refuses.
  assert.deepEqual(await purchaseDeal(makeHost(baseJob()), JOB_ID, fx.agreementHash, 'deliver'), { ok: false, code: 'stopped' });
  assert.deepEqual(await purchaseDeal(makeHost(baseJob(), () => false), JOB_ID, fx.agreementHash, 'deliver'), { ok: false, code: 'stopped' });

  // With verifiedPaid returning true, deliver succeeds for both job.stopped and talk.terminal = 'stopped', while commit/pay/adopt still refuse.
  const paidJob = baseJob();
  assert.equal((await purchaseDeal(makeHost(paidJob, () => true), JOB_ID, fx.agreementHash, 'deliver')).ok, true);
  assert.deepEqual(await purchaseDeal(makeHost(paidJob, () => true), JOB_ID, fx.agreementHash, 'commit'), { ok: false, code: 'stopped' });
  assert.deepEqual(await purchaseDeal(makeHost(paidJob, () => true), JOB_ID, fx.agreementHash, 'pay'), { ok: false, code: 'stopped' });
  assert.deepEqual(await purchaseDeal(makeHost(paidJob, () => true), JOB_ID, fx.agreementHash, 'adopt'), { ok: false, code: 'stopped' });

  const termJob = { ...baseJob(), stopped: false, talk: { ...baseJob().talk, terminal: 'stopped' } };
  assert.equal((await purchaseDeal(makeHost(termJob, () => true), JOB_ID, fx.agreementHash, 'deliver')).ok, true);
  assert.deepEqual(await purchaseDeal(makeHost(termJob, () => false), JOB_ID, fx.agreementHash, 'deliver'), { ok: false, code: 'stopped' });

  // Wrong live chain still refuses even when verifiedPaid is true.
  const wrongChain = { ...baseJob(), liveChain: OTHER_CHAIN };
  assert.deepEqual(await purchaseDeal(makeHost(wrongChain, () => true), JOB_ID, fx.agreementHash, 'deliver'), { ok: false, code: 'commitment' });
});

test('delivery invariants: strict commitmentHash and non-negotiable lateReport', async () => {
  const fx = buildFixture();
  assert.deepEqual(
    checkCommitmentChainBinding({ commitment: { ...fx.commitment, commitmentHash: 'not-hex' }, liveBinding: LIVE_CHAIN, agreementHash: fx.agreementHash, jobId: JOB_ID }),
    { ok: false, code: 'commitment' },
  );

  // Non-negotiable listing allows lateReport when delegation.payload.expiresAt !== sessionEnd.
  const buyer = 'did:demos:agent:TEST-buyer';
  const seller = 'did:demos:agent:TEST-seller';
  const hash = 'ab'.repeat(32);
  const delegationEnd = SESSION_END - 1_000;
  const scope = {
    buyer, seller, jobId: 'one', listingPin: { id: 'p1' }, contextScopeHash: hash,
    agreementHash: hash, route: PATHS.payments, expiresAt: Math.min(SESSION_END, delegationEnd),
  };
  const body = {
    capability: 'TEST-cap-one',
    requestId: 'TEST-req-one',
    scope,
    delegation: {
      payload: {
        version: '1', kind: 'TEST', buyer, sessionPublicKey: 'TEST', seller,
        listingPin: { id: 'p1' }, jobId: 'one', notBefore: 0, expiresAt: delegationEnd, profile: 'TEST',
      },
      signature: 'TEST',
    },
    body: { route: PATHS.payments, jobId: 'one', payload: { jobId: 'one', txHash: hash, payerPayingKey: buyer, nativePaymentEvidence: 'TEST-ev' } },
  };
  const cmdBody = { ...body, bodyHash: sha256Hex(canonicalize(body)) };
  const gateRefusal = new SellerTransportError('seller_session_capability_expired', 408);
  const fixedHost = createDelegatedCommand({
    handle: { registerSchema() {}, transaction: () => { throw new Error('no command row'); } },
    hostLease: {},
    sessions: { state: () => ({ status: 'live', expiresAt: SESSION_END }) },
    sessionStore: { delegatedDigest: () => hash },
    capabilities: {
      requireDelegatedCapability: () => { throw gateRefusal; },
      requirePaymentReadback: () => ({ jobId: 'one', scope: { ...scope, endpoint: ENDPOINT } }),
    },
    listing: { seller: { publicEndpoint: ENDPOINT }, pricing: { kind: 'fixed' } },
    now: () => SESSION_END + 1_000,
    endpointProof: { current() {}, signEnvelope() {} },
    rows: {},
    releaseUnits: () => {},
  });
  const wire = { signer: { claim: seller }, bootstrap: { enter: () => ({ end: () => {} }) }, readSigner: async () => ({ sign: async () => Buffer.alloc(64, 1) }) };
  const agent = { submitLatePayment: async () => ({ status: 'payment-evidenced', delivery: { status: 'delivered' } }), assertSettlementCredit: () => {}, retainsPaymentClaim: () => false };
  const fixedOk = await fixedHost.command({ rawBody: Buffer.from(canonicalize(cmdBody)), body: cmdBody, wire, agent, explicitResumeScope: null });
  assert.equal(fixedOk.status, 200);
});
