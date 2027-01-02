import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canonicalize, compositeVerificationAddress, contentHash, DACS_STANDARD_PIN,
  durableRfqLifecycleBindingHash, generateCanonicalJobId, identityBundleHash, sha256Hex, signedBytes,
} from '@kynesyslabs/dacs';
import { PHASE1_RECORD_WRITES } from '../../../dist/ingress/v1/profile/policy.js';
import { capture, PHASE1_MODULE_VERSIONS, PHASE1_PROFILE_REVISION } from '@kynesyslabs/dacs/ingress/v1';
import {
  buildNegotiationMessage, createFixedPriceAgreementSigningPlan, deriveRfqAgreement,
} from '@kynesyslabs/dacs/negotiate';
import { addressForClaim } from '../src/dacs/demos-claims.mjs';
import { DEM_RAIL } from '../src/dacs/listing.mjs';
import * as rules from '../src/dacs/negotiation-rules.mjs';
import { createSellerAuthority } from '../src/dacs/negotiation/authority.mjs';
import { mayCosign, maySignAnswer, review } from '../src/dacs/negotiation/decisions.mjs';
import { acceptedOpening } from '../src/dacs/negotiation/policy.mjs';
import { createTalkReservations } from '../src/dacs/negotiation/reservations.mjs';
import { recoverTalkJob } from '../src/dacs/negotiation/recovery.mjs';
import { advances, validTalk } from '../src/dacs/negotiation/store.mjs';
import { validTalkShape } from '../src/dacs/negotiation/talk-schema.mjs';
import { createTalkWorker } from '../src/dacs/negotiation/worker.mjs';
import { savedRequestFor } from '../src/dacs/seller-saved-request.mjs';
import { SELLER_PROFILE } from '../src/dacs/session-admission.mjs';
import { initial, lifecycleRecord } from './helpers/negotiation-store.mjs';

const { createProfileGate } = await import('../../../dist/ingress/v1/profile/gate.js');

const minute = 60_000;
const T = 300_000;
const ok = (value) => ({ ok: true, value });
const hash = (value) => sha256Hex(canonicalize(value));
const sigValue = Buffer.alloc(64, 5).toString('base64url');
const unpaidEnds = ['denied', 'rejected', 'stopped', 'aborted', 'timeout', 'late', 'max-turns', 'channel-failure'];
const same = (a, b) => canonicalize(a) === canonicalize(b);

// Stores in memory that check every record and step with the functions of the private store.
// (On hosts where `/` has a foreign owner, preparePrivateStoreDirectory refuses disk writes.)
function createValidatedStores() {
  const talks = new Map();
  const lifes = new Map();
  const talk = {
    withCapacity: (fn) => fn(),
    withJob: (_jobId, fn) => fn(),
    inventory: async () => ok([...talks.values()].map((r) => structuredClone(r))),
    load: async (_role, jobId) => talks.has(jobId) ? { status: 'ok', record: structuredClone(talks.get(jobId)) } : { status: 'missing' },
    create: async (record) => {
      const candidate = JSON.parse(canonicalize(record));
      if (!validTalk(candidate, candidate.jobId) || candidate.revision !== 0) return { status: 'corrupt', reason: 'store' };
      if (talks.has(candidate.jobId)) {
        return same(talks.get(candidate.jobId), candidate) ? { status: 'existing', record: structuredClone(candidate) } : { status: 'conflict', reason: 'changed' };
      }
      talks.set(candidate.jobId, candidate);
      return { status: 'created', record: structuredClone(candidate) };
    },
    compareAndSwap: async (_role, jobId, expected, record) => {
      const candidate = JSON.parse(canonicalize(record));
      if (!validTalk(candidate, jobId)) return { status: 'corrupt', reason: 'store' };
      const current = talks.get(jobId);
      if (!current) return { status: 'missing' };
      if (current.revision !== expected) return { status: 'stale' };
      if (candidate.revision !== expected + 1 || !advances(current, candidate)) return { status: 'corrupt', reason: 'store' };
      talks.set(jobId, candidate);
      return { status: 'written', record: structuredClone(candidate) };
    },
  };
  const lifecycle = {
    load: async (_role, jobId) => lifes.has(jobId) ? { status: 'ok', record: structuredClone(lifes.get(jobId)) } : { status: 'missing' },
    create: async (record) => { lifes.set(record.jobId, structuredClone(record)); return { status: 'created', record: structuredClone(record) }; },
    compareAndSwap: async (_role, jobId, expected, record) => {
      const current = lifes.get(jobId);
      if (!current) return { status: 'missing' };
      if (current.revision !== expected) return { status: 'stale' };
      lifes.set(jobId, structuredClone(record));
      return { status: 'written', record: structuredClone(record) };
    },
  };
  return { talk, lifecycle };
}

function makeTurn(channelId, sequence, sender, type, body, refs, sentAt = 1_780_000_000_000) {
  const draft = {
    canonicalChannelMessageVersion: '1', channelId, sequence, sender, type, sentAt,
    body: { rfqBodyVersion: '1', ...body }, ...(refs ? { refs } : {}),
  };
  const { message: unsigned } = buildNegotiationMessage(draft);
  const messageHash = hash(unsigned);
  const message = Buffer.from(canonicalize({
    ...unsigned, signature: { signatureVersion: '1', signer: sender, algorithm: 'ed25519', value: sigValue },
  }), 'utf8').toString('base64url');
  return { unsigned, messageHash, message, packet: { packetVersion: '1', packetId: 'pkt-' + sequence, kind: 'turn', message } };
}

function makeOpening(role, contextHash, lockKey, fresh, prior, signer) {
  return { openVersion: '1', role, contextHash, lockKey, fresh, prior,
    signature: { signatureVersion: '1', algorithm: 'ed25519', signer, value: sigValue } };
}

function pass(jobId, start, buyer, seller, subject, evaluator, bundleHash) {
  const requirement = hash('check');
  const record = {
    recordVersion: '1', jobId, evaluatedParty: subject, bundleHash, requirementHash: requirement,
    freshness: [], supplementary: [], dealSpecific: [], overallDecision: 'pass', generatedAt: start,
    signature: { algorithm: 'ed25519', signer: evaluator, value: sigValue },
  };
  const receipt = {
    anchor: { kind: 'storage-program', locator: compositeVerificationAddress(jobId, subject) },
    contentHash: contentHash(record), signer: evaluator,
  };
  return { for: { session: { job: jobId, parties: { buyer, seller } }, subject, evaluator, requirement }, state: 'recorded', record, checked: 'nothing', receipt };
}

async function setupFullWorld(t, { initiator = 'buyer', index = 1 } = {}) {
  const start = initial().lastClock;
  const { buyer, seller } = initial().binding;
  const jobId = generateCanonicalJobId({ timestamp: start, entropy: Buffer.alloc(10, index) });
  const { talk, lifecycle } = createValidatedStores();
  const life = structuredClone(await lifecycleRecord());
  const { authority: auth } = life;
  const { listing, pin: listingPin } = auth.verifiedListing;
  listing.offering.deliverable = { kind: 'storage-program', accessModel: 'public' };
  listing.seller.publicEndpoint = 'https://shop.example';
  listing.acceptedRails = [DEM_RAIL];
  listing.pipeline[0].parameters.rfqInitiator = initiator;
  listing.pipeline.splice(1, 2, { kind: 'commit-payee-bound-agreement' },
    { kind: 'pay-dem', parameters: { rail: DEM_RAIL.railId } }, { kind: 'deliver-storage-program' });
  listing.terms = { deadlineSecAfterCommit: 21600 };
  listing.validity = { notBefore: start - 1000, notAfter: start + 20_000_000 };
  listingPin.contentHash = contentHash(listing);
  const buyerBundleHash = identityBundleHash(auth.buyer.identityBundle);
  const sellerBundleHash = identityBundleHash(auth.seller.identityBundle);
  const mutual = {
    sellerAboutBuyer: pass(jobId, start, buyer, seller, buyer, seller, buyerBundleHash),
    buyerAboutSeller: pass(jobId, start, buyer, seller, seller, buyer, sellerBundleHash),
  };
  const account = addressForClaim(seller).slice(2);
  const payee = addressForClaim(seller);
  const pin = { base: DACS_STANDARD_PIN, revision: PHASE1_PROFILE_REVISION, modules: PHASE1_MODULE_VERSIONS };
  const versions = { ...pin, recordWrites: PHASE1_RECORD_WRITES, id: 'dacs-testnet-tp1', chainIdentity: hash('chain'), pinVersion: 'one' };
  const local = { profile: versions, policyDigest: hash('policy') };
  const reqPayload = { jobId, buyer, seller, profile: versions };
  const reqHeader = Buffer.from(JSON.stringify({ payload: reqPayload, signature: sigValue })).toString('base64url');
  const saved = savedRequestFor(local.policyDigest, { payload: reqPayload, delegation: null }, reqHeader);
  const realGate = createProfileGate({
    active: { id: versions.id, revision: versions.revision, base: versions.base, modules: versions.modules, recordWrites: versions.recordWrites },
    declared: [versions], kept: [], earlierRevisions: [], refusedChainIdentities: [],
  });
  const binding = {
    jobId, role: 'seller', buyer, seller, account, operationId: jobId, item: listing.offering.title,
    buyerBundleHash, sellerBundleHash, listingPin, listingBytes: canonicalize(listing),
    contextScopeHash: hash('context-' + index), wallet: addressForClaim(buyer),
    session: { id: 'sess-' + index, expiresAt: start + 90 * minute + 30 * minute },
    checkDeadline: start + 100 * minute, versions, policyDigest: local.policyDigest,
    requestHash: saved.hash, chain: versions.chainIdentity, rail: DEM_RAIL, payee, payFeeCeilingOs: '100',
  };
  auth.selectedRail = DEM_RAIL;
  auth.payoutBindings = [{ railId: DEM_RAIL.railId, phaseIndex: 2, payeeAddress: payee }];
  auth.buyer.vetRecordRef = mutual.sellerAboutBuyer.receipt;
  auth.seller.vetRecordRef = mutual.buyerAboutSeller.receipt;
  life.jobId = jobId;
  Object.assign(life.session, {
    jobId, listingPin, initiator, timeoutMs: T, maxTurns: 4, turnCount: 0, lastSequence: 0,
    expectedSender: initiator === 'seller' ? seller : buyer, status: 'open',
    buyer: { primaryClaim: buyer, bundleHash: buyerBundleHash, vetRecordRef: auth.buyer.vetRecordRef },
    seller: { primaryClaim: seller, bundleHash: sellerBundleHash, vetRecordRef: auth.seller.vetRecordRef },
  });
  life.bindingHash = durableRfqLifecycleBindingHash('seller', life.session, auth);
  const admission = { jobId, party: buyer, role: 'buyer', pin, admittedAt: start };
  const facts = { jobSaved: true, saved, admission, payment: { started: null, proof: null } };
  const participants = [{ role: 'seller', claim: seller, ...SELLER_PROFILE }, { role: 'buyer', claim: buyer, ...SELLER_PROFILE }];
  const live = {
    binding, facts, local, peer: capture(new Uint8Array(Buffer.from(canonicalize({ payload: reqPayload, signature: sigValue })))).value,
    settled: true, authenticated: true,
    bundlesVerified: true, listingVerified: true, requestVerified: true,
    sessionAdmission: { jobId, buyer, buyerBundleHash, listingPin, disposition: 'admitted', participants },
    liveChain: binding.chain, decision: { job: 'goes-on', mutual, pair: mutual, refusal: null }, revoked: false,
    settingsRevision: 'rev-1', settings: { answerMode: 'rules', lowestPrice: '8.5', aimPrice: '9' },
    sellerListed: true, otherExecution: false, commitment: false,
    kill: false, shutdown: false, stop: false, purchaseStop: false,
  };

  let nowMs = start;
  let elapsed = 0;
  t.mock.getter(performance, 'timeOrigin', () => start);
  t.mock.method(performance, 'now', () => elapsed);
  let settings = { ...live.settings };
  let inspectCause;
  const cleaned = [];
  const reservations = createTalkReservations(() => null, {
    talk, now: () => nowMs, maxOpenTalks: 4, maxOpenPerBuyer: 2, settings, settingsRevision: 'rev-1',
    readBinding: async () => ok(binding),
    inspect: async () => ok({ noIssue: true, openAttempt: false, commitmentWork: false, payment: false,
      ...(inspectCause ? { terminalCause: inspectCause } : {}) }),
    cleanup: (target) => { cleaned.push(target.jobId); return 'negotiate-failed'; },
  });
  const readRow = async () => (await talk.load('seller', jobId)).record;
  let cachedRow = null;
  const refused = [];
  const rawSwap = talk.compareAndSwap;
  talk.compareAndSwap = async (...args) => {
    const res = await rawSwap(...args);
    if (res.status !== 'written') refused.push(res);
    if (res.status === 'written' && args[1] === jobId) cachedRow = res.record;
    return res;
  };
  const authHost = {
    talk, lifecycle, account, pinVersion: versions.pinVersion,
    ownList: { read: () => [{ party: buyer, pin }] },
    profileGate: realGate,
    now: () => nowMs, read: () => cachedRow,
    readPayment: () => facts.payment, readSavedRequest: () => facts,
    current: () => ok({
      ...live, settings, settingsRevision: cachedRow?.settingsRevision ?? 'rev-1',
      revision: { talk: cachedRow?.revision ?? 0, lifecycle: null },
    }),
    authorize: () => ok({ through: cachedRow.B, approval: null }),
  };
  const authority = createSellerAuthority(authHost);

  return {
    start, talk, lifecycle, reservations, authority, binding, live, life, cleaned, jobId, refused,
    get now() { return nowMs; },
    set now(v) { nowMs = v; elapsed = Math.max(elapsed, v - start); },
    get settings() { return settings; },
    set settings(v) { settings = v; },
    set inspectCause(v) { inspectCause = v; },
    readRow,
    async syncRow() { cachedRow = await readRow(); return cachedRow; },
    async swapTalk(patch, at = nowMs) {
      const row = await readRow();
      const next = { ...row, ...patch, revision: row.revision + 1, lastClock: Math.max(row.lastClock, at) };
      const res = await talk.compareAndSwap('seller', jobId, row.revision, next);
      assert.equal(res.status, 'written', `swapTalk failed: ${JSON.stringify(res)} patch=${Object.keys(patch).join(',')}`);
      cachedRow = res.record;
      return res.record;
    },
  };
}

test('talk schema validates full buyer-first lifecycle records from reservation through retirement', async (t) => {
  const w = await setupFullWorld(t, { initiator: 'buyer', index: 1 });
  const { talk, lifecycle, reservations, authority, binding, life, jobId } = w;
  assert.equal(await reservations.reserveTalk({
    jobId, buyer: binding.buyer, seller: binding.seller,
    listingPin: binding.listingPin, contextScopeHash: binding.contextScopeHash, continuation: false,
  }), true);
  let row = await w.syncRow();
  assert.equal(validTalkShape(row), true);

  assert.deepEqual(await authority.admit(jobId), ok(true));
  row = await w.syncRow();
  assert.ok(row.admission);

  const unsignedEntry = {
    entryVersion: '1', jobId, buyer: binding.buyer, seller: binding.seller,
    listingRef: binding.listingPin, origin: 'wss://relay.example.invalid',
    nodeKey: '3'.repeat(64), l2psUid: 'dacs-p2-testnet', entryKey: '4'.repeat(64), expiresAt: w.now + T,
  };
  const entryHash = hash(unsignedEntry);
  const entryDomain = 'dacs-x-rfq-entry:v1:';
  const entrySlot = {
    domain: entryDomain, target: unsignedEntry, signer: binding.seller,
    bytes: Buffer.from(signedBytes(entryDomain, entryHash)).toString(), approval: { entryHash },
  };
  await w.swapTalk({
    secrets: { entrySecret: 'entry-secret-1' },
    entry: { identity: 'id-1', bindingIdentity: 'bind-1', requestExpiresAt: w.now + T, issuedAt: w.now, unsigned: unsignedEntry },
    signatureSlots: { entry: entrySlot },
  });
  await w.swapTalk({ signatureSlots: { entry: { ...entrySlot, signature: sigValue } } });

  const buyerOpen = makeOpening('buyer', binding.contextScopeHash, '5'.repeat(64), '6'.repeat(64), null, binding.buyer);
  const sellerOpen = makeOpening('seller', binding.contextScopeHash, '7'.repeat(64), '8'.repeat(64), hash(buyerOpen), binding.seller);
  await lifecycle.create(life);
  const workerRes = createTalkWorker({
    talk, lifecycle,
    relay: { join: async () => ({ status: 'ready', buyerOpening: buyerOpen, sellerOpening: sellerOpen }), received: async () => ok(true) },
    directAgreement: async () => null,
    createLifecycleClient: () => ({ receive: async () => ({ status: 'ready', record: life }), resumeOutbox: async () => ({ status: 'ready' }), sendAbort: async () => ({ status: 'ready' }) }),
    talkAllowed: () => true, maySellerSign: async () => ok(new Uint8Array(64)),
    verifyOpening: async () => ({ ok: true, peerKey: binding.buyer.slice(-64), algorithm: 'ed25519' }),
    verifyReceipt: async () => ({ verdict: 'pass', channelId: life.channelId, receiver: binding.seller, sequence: 2, messageHash: 'a'.repeat(64), verifiedAt: w.now }),
    verifyTurn: async () => ({ authenticated: true, reflected: false, firstReadVerdict: 'pass', verifiedAt: w.now, abortWellFormed: true }),
    verifyAgreementContribution: async () => true, mayCosign: async () => true,
    deadlineOf: () => w.now + T, now: () => w.now, wall: () => w.now, elapsed: () => 0, startWall: w.now,
    setTimer: () => 1, clearTimer: () => {}, onError: () => {},
  });
  assert.equal(workerRes.ok, true);
  const opened = await workerRes.value.open(jobId);
  assert.equal(opened.ok, true, opened.code);
  row = await w.syncRow();
  assert.equal(row.channelId, opened.value.channelId);

  const offer = makeTurn(row.channelId, 1, binding.buyer, 'offer', { price: { amount: '8', currency: 'DEM' } }, undefined, w.now);
  const counter = makeTurn(row.channelId, 2, binding.seller, 'counter', { price: { amount: '9', currency: 'DEM' } }, { repliesTo: 1 }, w.now + 10);
  const accept = makeTurn(row.channelId, 3, binding.buyer, 'accept', { acceptedSequence: 2 }, { repliesTo: 2 }, w.now + 20);
  await lifecycle.compareAndSwap('seller', jobId, 0, {
    ...life, revision: 1, channelId: row.channelId,
    transcript: [{ sequence: 1, messageHash: offer.messageHash, message: offer.message }],
    session: {
      ...life.session, channelId: row.channelId, turnCount: 1, lastSequence: 1, lastMessageHash: offer.messageHash,
      expectedSender: binding.seller,
      standingProposal: { rfqProposalVersion: '1', price: { amount: '8', currency: 'DEM' }, sequence: 1, proposer: binding.buyer },
    },
  });
  const decisionHost = {
    store: { talk, lifecycle }, rules,
    lifecycle: { sendCounter: async () => ok(true), sendAccept: async () => ok(true), sendReject: async () => ok(true), sendAbort: async () => ok(true), receive: async () => ({ status: 'ready' }) },
    readSettings: async () => w.settings, live: async () => true, talkAllowed: async () => true,
    nowMs: () => w.now, deadlineOf: () => w.now + T,
    directAgreement: async () => null, proposalBytes: async () => null, reserveAgreement: async () => true,
  };
  const rev = await review(decisionHost, jobId);
  assert.equal(rev.answer?.action, 'counter');
  w.settings = { answerMode: 'ask' };
  const askRev = await review(decisionHost, jobId);
  assert.equal(askRev.code, 'ask_mode');
  row = await w.syncRow();
  assert.equal(row.reconsider, offer.messageHash);

  await w.swapTalk({
    entry: { ...row.entry, buyerBox: 'buyer-box', sealedReply: 'sealed-reply' },
    secrets: { talkKey: 'talk-key-1' },
    processedMessages: [
      { sequence: 1, messageHash: offer.messageHash, disposition: 'applied', eligibleReceipt: true },
      { sequence: 2, messageHash: counter.messageHash, disposition: 'applied', eligibleReceipt: false },
      { sequence: 3, messageHash: accept.messageHash, disposition: 'applied', eligibleReceipt: true },
    ],
    highestAuthentic: 3, highestProcessed: 3, highestReserved: 3,
    submissions: { 'pkt-2': null },
    first: { [accept.messageHash]: { verdict: 'pass', verifiedAt: w.now + 20 } },
    arrivals: { 'prop-1': w.now + 30 }, proposalId: 'prop-1',
    proofs: { 'pkt-2': { disposition: 'acknowledged', verifiedAt: w.now + 20, receipt: { seq: 2 } } },
    staged: [{ kind: 'turn', packetId: 'pkt-4', message: accept.message }],
    evidence: [{ kind: 'propose', packetId: 'prop-1', repeat: true }],
  });
  row = await w.swapTalk({ submissions: { 'pkt-2': w.now + 10 } });
  assert.equal((await talk.compareAndSwap('seller', jobId, row.revision, { ...row, revision: row.revision + 1, submissions: { 'pkt-2': w.now + 99 } })).status, 'corrupt');

  const agreementHash = hash('agreement-final');
  const approval = { generatedAt: w.now, agreementHash };
  await w.swapTalk({
    agreementApproval: approval,
    signatureSlots: {
      ...row.signatureSlots,
      agreement: {
        domain: 'dacs-payee-bound-agreement:v1:', target: approval, approval,
        bytes: 'dacs-payee-bound-agreement:v1:' + agreementHash, signer: binding.seller, signature: sigValue,
      },
    },
  });
  await w.swapTalk({ closedAt: w.now + 40 }, w.now + 40);
  await w.swapTalk({ boundHash: agreementHash, boundGeneration: 1 });
  await w.swapTalk({
    purchase: { jobId, operationId: jobId, agreementHash },
    commitmentRequest: {
      agreementHash, sessionId: binding.session.id, generation: 1,
      contextScopeHash: binding.contextScopeHash, admittedAt: w.now + 50,
    },
  });
  await w.swapTalk({ placeReleased: true });
  row = await w.swapTalk({
    commitmentIntent: { jobId, logicalAddress: 'stor:commit-1', agreementHash, createdAt: w.now + 60, signingStarted: false, publishAsked: false },
  });
  row = await w.swapTalk({
    commitmentIntent: { ...row.commitmentIntent, signingStarted: true, publishAsked: true, finalized: { tx: 'tx-1' } },
  });
  assert.equal((await talk.compareAndSwap('seller', jobId, row.revision, { ...row, revision: row.revision + 1, commitmentIntent: { ...row.commitmentIntent, signingStarted: false } })).status, 'corrupt');
  assert.equal((await talk.compareAndSwap('seller', jobId, row.revision, { ...row, revision: row.revision + 1, placeReleased: false })).status, 'corrupt');

  assert.deepEqual(await reservations.sweep(), ok({ used: 0, limit: 4 }));
  w.now = binding.session.expiresAt + 1;
  assert.deepEqual(await reservations.sweep(), ok({ used: 0, limit: 4 }));
  row = await w.readRow();
  assert.equal(row.terminalCause, undefined);
  assert.deepEqual(w.cleaned, [jobId]);
  assert.equal(reservations.sessionState({ jobId }), 'negotiate-failed');
  assert.deepEqual(await reservations.sweep(), ok({ used: 0, limit: 4 }));
  assert.deepEqual(w.cleaned, [jobId]);

  const lifeBeforeRec = (await lifecycle.load('seller', jobId)).record;
  await lifecycle.compareAndSwap('seller', jobId, lifeBeforeRec.revision, {
    ...lifeBeforeRec, revision: lifeBeforeRec.revision + 1, agreement: { finalized: { agreementHash } },
  });
  const rec = await recoverTalkJob({
    talk, lifecycle, wall: () => w.now, elapsed: () => 0, startWall: w.now,
    readStop: async () => false, verifyFinal: async () => true, verifyEndEvidence: async () => null, verifyTurn: async () => null,
  }, jobId);
  assert.equal(rec.ok, true, rec.code);
  assert.equal(rec.value.stage, 'purchase-recovery');
  // Only the three changes above that must be refused.
  assert.equal(w.refused.length, 3);
});

// A reserved talk with a buyer opening and the seller's unsigned draft, opened by the real worker over the checked stores.
async function openedTalk(t, index) {
  const w = await setupFullWorld(t, { index });
  const { talk, lifecycle, binding, life, jobId } = w;
  assert.equal(await w.reservations.reserveTalk({
    jobId, buyer: binding.buyer, seller: binding.seller,
    listingPin: binding.listingPin, contextScopeHash: binding.contextScopeHash, continuation: false,
  }), true);
  const buyer = makeOpening('buyer', binding.contextScopeHash, '5'.repeat(64), '6'.repeat(64), null, binding.buyer);
  const seller = makeOpening('seller', binding.contextScopeHash, '7'.repeat(64), '8'.repeat(64), hash(buyer), binding.seller);
  const unsigned = { ...seller };
  delete unsigned.signature;
  const row = await w.swapTalk({ openings: { buyer, seller: { unsigned } }, entry: { unsigned: {
    entryVersion: '1', jobId, buyer: binding.buyer, seller: binding.seller, listingRef: binding.listingPin,
    origin: 'wss://relay.example.invalid', nodeKey: '3'.repeat(64), l2psUid: 'dacs-p2-testnet', entryKey: '4'.repeat(64), expiresAt: w.now + T,
  } } });
  const seen = { received: [], answered: [], receipt: 'pass', peerAbort: false };
  let own;
  const made = createTalkWorker({
    talk, lifecycle,
    relay: { join: async () => ({ status: 'ready', buyerOpening: buyer, sellerOpening: seller }),
      received: async (_id, sequence) => { seen.answered.push(sequence); } },
    directAgreement: async () => null,
    createLifecycleClient: () => ({
      receive: async (packet) => { seen.received.push(packet.packetId); return { status: 'ready' }; },
      applySavedProof: async () => {
        if (seen.pending) return { status: 'unavailable' };
        const { record } = await lifecycle.load('seller', jobId);
        record.outbox[0].state = 'acknowledged';
        record.session.awaitingSince = w.now;
        const expected = record.revision;
        record.revision++;
        await lifecycle.compareAndSwap('seller', jobId, expected, record);
        return { status: 'ready', record };
      },
    }),
    talkAllowed: () => true, maySellerSign: async () => ok(new Uint8Array(64)),
    verifyOpening: async () => ({ ok: true, peerKey: binding.buyer.slice(-64), algorithm: 'ed25519' }),
    verifyReceipt: async () => ({ verdict: seen.receipt, channelId: own.unsigned.channelId, receiver: binding.seller,
      sequence: 2, messageHash: seen.receiptHash ?? own.messageHash, verifiedAt: w.now }),
    verifyTurn: async () => ({ authenticated: true, reflected: false, peerAbort: seen.peerAbort, firstReadVerdict: 'pass', verifiedAt: w.now }),
    verifyAgreementContribution: async () => true, mayCosign: async () => true,
    deadlineOf: record => record.session.awaitingSince + T, now: () => w.now, wall: () => w.now, elapsed: () => 0, startWall: w.start,
    setTimer: () => 1, clearTimer: () => {}, onError: () => {},
  });
  assert.equal(made.ok, true);
  const openedNow = await made.value.open(jobId);
  assert.equal(openedNow.ok, true, openedNow.code);
  assert.equal(row.openings.seller.signature, undefined);
  assert.deepEqual((await w.readRow()).openings, { buyer, seller });

  const { channelId } = openedNow.value;
  own = makeTurn(channelId, 2, binding.seller, 'counter', { price: { amount: '9', currency: 'DEM' } }, { repliesTo: 1 }, w.start);
  await lifecycle.create({ ...life, channelId, outbox: [{ packet: own.packet, state: 'indeterminate' }] });
  await w.swapTalk({ submissions: { 'pkt-2': w.start } });
  const ingest = (input) => made.value.ingest(jobId, input);
  return {
    w, seen, ingest,
    receipt: () => ingest({ kind: 'receipt', bytes: new Uint8Array([1, 2]) }),
    turn: (sequence, type, body, refs) => {
      const turn = makeTurn(channelId, sequence, binding.buyer, type, body, refs, w.start);
      return { turn, send: () => ingest({ kind: 'turn', packet: turn.packet }) };
    },
  };
}

test('the first timely proof of a packet stays and every later receipt or reply is still taken in', async (t) => {
  const counter = (h) => h.turn(3, 'counter', { price: { amount: '8.8', currency: 'DEM' } }, { repliesTo: 2 });
  const consumed = async (h, reply) => {
    const result = await reply.send();
    assert.equal(result.value?.action, 'consumed', result.code);
    assert.deepEqual(h.seen.received, ['pkt-3']);
    assert.deepEqual(h.seen.answered, [3]);
    assert.deepEqual((await h.w.readRow()).processedMessages.map(entry => entry.sequence), [3]);
  };
  const proof = async (h) => (await h.w.readRow()).proofs['pkt-2'];

  const receiptFirst = await openedTalk(t, 50);
  receiptFirst.w.now += 10;
  assert.equal((await receiptFirst.receipt()).value?.action, 'proof-saved');
  const receipt = await proof(receiptFirst);
  assert.equal(receipt.verifiedAt, receiptFirst.w.start + 10);
  receiptFirst.w.now += 10;
  await consumed(receiptFirst, counter(receiptFirst));
  assert.deepEqual(await proof(receiptFirst), receipt);

  const replyFirst = await openedTalk(t, 51);
  const reply = counter(replyFirst);
  replyFirst.w.now += 10;
  await consumed(replyFirst, reply);
  replyFirst.w.now += 10;
  assert.deepEqual(await replyFirst.receipt(), ok({ action: 'duplicate' }));
  assert.deepEqual(await proof(replyFirst), reply.turn.packet);

  const twice = await openedTalk(t, 52);
  twice.w.now += 10;
  assert.equal((await twice.receipt()).value?.action, 'proof-saved');
  const kept = await proof(twice);
  for (const later of [20, T + 1]) {
    twice.w.now = twice.w.start + later;
    assert.deepEqual(await twice.receipt(), ok({ action: 'duplicate' }));
    assert.deepEqual(await proof(twice), kept);
  }
  // A reply after the packet's own limit stays staged until its saved proof is applied.
  const delayed = await openedTalk(t, 54);
  delayed.seen.pending = true;
  assert.equal((await delayed.receipt()).code, 'store');
  delayed.w.now += T + 1;
  assert.equal((await counter(delayed).send()).code, 'store');
  const row = await delayed.w.readRow();
  assert.equal(row.terminalCause, undefined);
  assert.deepEqual(row.staged.map(packet => packet.packetId), ['pkt-3']);

  assert.deepEqual(delayed.seen.received, []);
  assert.equal(advances(row, { ...row, revision: row.revision + 1, staged: [] }), false);
  assert.equal(validTalk({ ...row, first: { x: { verdict: 'pass', verifiedAt: null, extra: 1 } } }, row.jobId), false);
  delayed.seen.pending = false;
  assert.deepEqual(await delayed.receipt(), ok({ action: 'duplicate' }));
  assert.deepEqual(delayed.seen.received, ['pkt-3']);
  assert.deepEqual((await delayed.w.readRow()).staged, []);
  const unproven = await openedTalk(t, 53);
  unproven.w.now += T + 1;
  assert.equal((await counter(unproven).send()).code, 'timeout');
  assert.equal((await unproven.w.readRow()).terminalCause, 'timeout');

  // After B a saved proof no longer keeps the talk open.
  const over = await openedTalk(t, 56);
  assert.equal((await over.receipt()).value?.action, 'proof-saved');
  const { B, proofs } = await over.w.readRow();
  over.w.now = B + 1;
  assert.equal((await counter(over).send()).code, 'timeout');
  const ended = await over.w.readRow();
  assert.equal(ended.terminalCause, 'timeout');
  assert.deepEqual(ended.proofs, proofs);
  for (const { w } of [receiptFirst, replyFirst, twice, delayed, unproven, over]) assert.deepEqual(w.refused, []);
});

test('the first held abort stays and later input with raw bytes is saved as evidence', async (t) => {
  const h = await openedTalk(t, 54);
  h.seen.peerAbort = true;
  const [first, other] = [3, 4].map(sequence => h.turn(sequence, 'abort', { reason: 'withdrawn' }));
  for (const abort of [first, first, other]) assert.deepEqual(await abort.send(), ok({ action: 'held-abort' }));
  let row = await h.w.readRow();
  assert.deepEqual(row.heldAbort, first.turn.packet);
  assert.deepEqual(row.evidence.map(({ kind, packet }) => [kind, packet.packetId]), [['peer-abort', 'pkt-4']]);

  h.seen.receipt = 'indeterminate';
  assert.equal((await h.receipt()).code, 'indeterminate');
  await h.w.swapTalk({ terminalCause: 'aborted' });
  assert.deepEqual(await h.ingest({ kind: 'propose', packetId: sha256Hex(new Uint8Array([3, 4])), bytes: new Uint8Array([3, 4]) }), ok({ action: 'evidence-only' }));
  row = await h.w.readRow();
  assert.deepEqual(row.evidence.slice(1).map(item => item.bytes ?? item.input.bytes), ['AQI', 'AwQ']);
  assert.deepEqual(h.w.refused, []);

  // An abort that takes the number of our own pending turn is a contradiction and leaves a held packet intact.
  for (const [index, held] of [[57, true], [58, false]]) {
    const crossed = await openedTalk(t, index);
    crossed.seen.peerAbort = true;
    const [own, higher] = [2, 3].map(sequence => crossed.turn(sequence, 'abort', { reason: 'withdrawn' }));
    if (held) assert.deepEqual(await higher.send(), ok({ action: 'held-abort' }));
    assert.equal((await own.send()).code, 'number_conflict');
    row = await crossed.w.readRow();
    assert.equal(row.terminalCause, 'channel-failure');
    assert.deepEqual(row.heldAbort, held ? higher.turn.packet : undefined);
    assert.deepEqual(crossed.seen.received, ['pkt-2']);
    assert.deepEqual(row.contradictions[0].proofs[1].packet, own.turn.packet);
    assert.deepEqual(crossed.w.refused, []);
  }

  const failing = await openedTalk(t, 59);
  failing.seen.peerAbort = true;
  const abort = failing.turn(3, 'abort', { reason: 'withdrawn' });
  const swap = failing.w.talk.compareAndSwap;
  failing.w.talk.compareAndSwap = async (...args) => (args[3].heldAbort ? { status: 'corrupt', reason: 'store' } : swap(...args));
  assert.equal((await abort.send()).code, 'store');
  failing.w.talk.compareAndSwap = swap;
  assert.deepEqual(await abort.send(), ok({ action: 'held-abort' }));
});

test('input after closure is saved as evidence and the purchase pointer still follows', async (t) => {
  const h = await openedTalk(t, 55);
  const { w } = h;
  const agreementHash = hash('agreement-final');
  const approval = { generatedAt: w.now, agreementHash };
  const domain = 'dacs-payee-bound-agreement:v1:';
  const slot = { domain, target: approval, approval, bytes: domain + agreementHash, signer: w.binding.seller, signature: sigValue };
  await w.swapTalk({ agreementApproval: approval, signatureSlots: { agreement: slot } });
  const { closedAt } = await w.swapTalk({ closedAt: w.now });

  h.seen.receiptHash = hash('another message');
  assert.deepEqual(await h.receipt(), ok({ action: 'evidence-only', code: 'number_conflict' }));
  h.seen.peerAbort = true;
  assert.deepEqual(await h.turn(3, 'abort', { reason: 'withdrawn' }).send(), ok({ action: 'evidence-only' }));
  let row = await w.readRow();
  assert.deepEqual([row.contradictions.length, row.evidence.length, row.stopped, row.terminalCause], [1, 1, false, undefined]);

  await w.swapTalk({ stopped: true });
  row = await w.swapTalk({ purchase: { jobId: w.jobId, operationId: w.jobId, agreementHash }, boundHash: agreementHash, boundGeneration: 1 });
  assert.equal(row.closedAt, closedAt);
  assert.deepEqual(w.refused, []);
});

test('seller-first opening enforces sentAt and lastSignAt in maySignAnswer and mayCosign', async (t) => {
  const w = await setupFullWorld(t, { initiator: 'seller', index: 2 });
  const { talk, lifecycle, reservations, binding, life, jobId } = w;
  assert.equal(await reservations.reserveTalk({
    jobId, buyer: binding.buyer, seller: binding.seller,
    listingPin: binding.listingPin, contextScopeHash: binding.contextScopeHash, continuation: false,
  }), true);
  let row = await w.syncRow();
  const F = row.B - T - 30_000;
  const channelId = '9'.repeat(64);
  const openingOffer = makeTurn(channelId, 1, binding.seller, 'offer', { price: { amount: '9', currency: 'DEM' } }, undefined, F);
  const lateOffer = makeTurn(channelId, 1, binding.seller, 'offer', { price: { amount: '9', currency: 'DEM' } }, undefined, F + 1);
  const negOffer = { unsigned: { ...openingOffer.unsigned, sentAt: -1 } };

  const openLife = {
    ...life, revision: 1, channelId, numberGiven: 1, draft: openingOffer.unsigned,
    session: { ...life.session, channelId, initiator: 'seller', turnCount: 0, status: 'open', expectedSender: binding.seller, lastSequence: 0 },
  };
  await lifecycle.create(openLife);
  const target = {
    sequence: 0, hash: null, decisionId: 'dec-open', revision: row.revision + 1,
    settingsRevision: row.settingsRevision, lifecycleRevision: 0, expiresAt: row.B,
    input: { range: { lower: '7', upper: '11' }, settings: w.settings },
    answer: { action: 'offer', amount: '9' }, source: 'rules',
  };
  row = await w.swapTalk({ reviewTarget: target, answerReview: target });
  const host = {
    store: { talk, lifecycle }, rules,
    lifecycle: { sendCounter: async () => ok(true), sendAccept: async () => ok(true), sendReject: async () => ok(true), sendAbort: async () => ok(true), receive: async () => ({ status: 'ready' }) },
    readSettings: async () => w.settings, live: async () => true, talkAllowed: async () => true,
    nowMs: () => w.now, deadlineOf: () => row.B,
    directAgreement: async () => null, proposalBytes: async () => null, reserveAgreement: async () => true,
  };
  assert.equal(await maySignAnswer(host, jobId, 'dec-open', openingOffer.unsigned), true);

  for (const badDraft of [lateOffer.unsigned, negOffer.unsigned, { ...openingOffer.unsigned, sentAt: Number.NaN }]) {
    const currLife = (await lifecycle.load('seller', jobId)).record;
    assert.equal((await lifecycle.compareAndSwap('seller', jobId, currLife.revision, {
      ...currLife, revision: currLife.revision + 1, draft: badDraft,
    })).status, 'written');
    const currTalk = await w.readRow();
    const nextTarget = { ...currTalk.reviewTarget, revision: currTalk.revision + 1, lifecycleRevision: currLife.revision };
    await w.swapTalk({ reviewTarget: nextTarget, answerReview: nextTarget });
    assert.equal(await maySignAnswer(host, jobId, 'dec-open', badDraft), false);
  }

  const acceptTimely = makeTurn(channelId, 2, binding.buyer, 'accept', { acceptedSequence: 1 }, { repliesTo: 1 }, F);
  const agreedTimely = { amount: '9', currency: 'DEM', sequence: 2, messageHash: acceptTimely.messageHash };
  const makeAccepted = (l, offerTurn, acceptTurn, agreed) => ({
    ...l, channelId, revision: 0,
    transcript: [
      { sequence: 1, messageHash: offerTurn.messageHash, message: offerTurn.message },
      { sequence: 2, messageHash: acceptTurn.messageHash, message: acceptTurn.message },
    ],
    session: {
      ...l.session, channelId, initiator: 'seller', turnCount: 1, status: 'accepted',
      expectedSender: binding.buyer, lastSequence: 2, lastMessageHash: acceptTurn.messageHash,
      standingProposal: { rfqProposalVersion: '1', price: { amount: '9', currency: 'DEM' }, sequence: 1, proposer: binding.seller },
      agreed,
    },
  });
  const okOpened = acceptedOpening(makeAccepted(life, openingOffer, acceptTimely, agreedTimely), w.settings, agreedTimely, target);
  assert.equal(okOpened.proposalSentAt, F);
  assert.equal(okOpened.acceptSentAt, F);

  const wLate = await setupFullWorld(t, { initiator: 'seller', index: 3 });
  assert.equal(await wLate.reservations.reserveTalk({
    jobId: wLate.jobId, buyer: wLate.binding.buyer, seller: wLate.binding.seller,
    listingPin: wLate.binding.listingPin, contextScopeHash: wLate.binding.contextScopeHash, continuation: false,
  }), true);
  const lateRow = await wLate.syncRow();
  const lateF = lateRow.B - T - 30_000;
  const lateOfferT = makeTurn(channelId, 1, wLate.binding.seller, 'offer', { price: { amount: '9', currency: 'DEM' } }, undefined, lateF + 1);
  const okAcceptT = makeTurn(channelId, 2, wLate.binding.buyer, 'accept', { acceptedSequence: 1 }, { repliesTo: 1 }, lateF);
  const agreedForLateOffer = { amount: '9', currency: 'DEM', sequence: 2, messageHash: okAcceptT.messageHash };
  const lateAcceptedLife = makeAccepted(wLate.life, lateOfferT, okAcceptT, agreedForLateOffer);
  const plan = createFixedPriceAgreementSigningPlan(deriveRfqAgreement({ ...lateAcceptedLife.authority, session: lateAcceptedLife.session, generatedAt: wLate.now }));
  const packet = { packetVersion: '1', packetId: 'prop-late', jobId: wLate.jobId, channelId, sender: wLate.binding.buyer, recipient: wLate.binding.seller, kind: 'agreement-proposal', plan, buyerContribution: { contributionVersion: '1', planHash: plan.planHash, role: 'buyer', party: wLate.binding.buyer } };
  lateAcceptedLife.agreementProposal = { packet, arrivedAt: wLate.now };
  await wLate.lifecycle.create(lateAcceptedLife);
  const lateReview = { sequence: 0, hash: null, decisionId: 'dec-late', revision: lateRow.revision + 1, settingsRevision: lateRow.settingsRevision, lifecycleRevision: 0, expiresAt: lateRow.B, input: { range: { lower: '7', upper: '11' }, settings: wLate.settings }, answer: { action: 'offer', amount: '9' }, source: 'rules' };
  await wLate.swapTalk({ answerReview: lateReview });
  const lateDirectHost = {
    store: { talk: wLate.talk, lifecycle: wLate.lifecycle }, rules,
    lifecycle: { sendCounter: async () => ok(true), sendAccept: async () => ok(true), sendReject: async () => ok(true), sendAbort: async () => ok(true), receive: async () => ({ status: 'ready' }) },
    readSettings: async () => wLate.settings, live: async () => true, talkAllowed: async () => true,
    nowMs: () => wLate.now, deadlineOf: () => lateRow.B,
    directAgreement: async (_h, _j, op) => op === 'decode' ? packet : plan,
    proposalBytes: async () => Buffer.from('x'),
    reserveAgreement: async () => {
      reserved = true;
      const approval = { agreementHash: plan.agreementHash, generatedAt: plan.draft.generatedAt };
      await wLate.swapTalk({
        agreementApproval: approval,
        signatureSlots: {
          agreement: {
            domain: plan.separator, target: approval, approval,
            bytes: Buffer.from(plan.signedBytes).toString(), signer: wLate.binding.seller,
          },
        },
      });
      return true;
    },
  };
  let reserved = false;
  assert.equal(await mayCosign(lateDirectHost, wLate.jobId, agreedForLateOffer), false);
  assert.equal(reserved, false);
});

test('talk schema accepts every unpaid terminalCause and rejects unknown causes and old fields', async (t) => {
  for (let i = 0; i < unpaidEnds.length; i += 1) {
    const cause = unpaidEnds[i];
    const w = await setupFullWorld(t, { initiator: 'buyer', index: 10 + i });
    assert.equal(await w.reservations.reserveTalk({
      jobId: w.jobId, buyer: w.binding.buyer, seller: w.binding.seller,
      listingPin: w.binding.listingPin, contextScopeHash: w.binding.contextScopeHash, continuation: false,
    }), true);
    const patch = cause === 'stopped' ? { stopped: true, terminalCause: cause }
      : cause === 'channel-failure' ? { stopped: true, terminalCause: cause, outboxExhausted: true }
        : { terminalCause: cause };
    const ended = await w.swapTalk(patch);
    assert.equal(ended.terminalCause, cause);
    assert.equal(validTalkShape(ended), true);
    w.inspectCause = cause;
    assert.deepEqual(await w.reservations.sweep(), ok({ used: 0, limit: 4 }));
  }

  const wBad = await setupFullWorld(t, { initiator: 'buyer', index: 40 });
  assert.equal(await wBad.reservations.reserveTalk({
    jobId: wBad.jobId, buyer: wBad.binding.buyer, seller: wBad.binding.seller,
    listingPin: wBad.binding.listingPin, contextScopeHash: wBad.binding.contextScopeHash, continuation: false,
  }), true);
  const row = await wBad.readRow();
  for (const patch of [
    { terminalCause: 'withdrawn' },
    { firstSubmitted: { p: 1 } },
    { evidence: { receipts: ['a'] } },
    { unknownField: true },
    { evidence: [{ kind: 'receipt', entrySecret: 'leak' }] },
  ]) {
    const res = await wBad.talk.compareAndSwap('seller', wBad.jobId, row.revision, { ...row, revision: row.revision + 1, ...patch });
    assert.equal(res.status, 'corrupt', Object.keys(patch).join(','));
  }
});
