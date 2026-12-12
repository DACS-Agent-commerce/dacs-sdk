// The signing validity guard of a new purchase: each request a purchase signs before its commitment is signed with the
// purchase's discovery proof, and the guard right before the key call refuses a proof or Listing window that ended during the
// signing pass's awaited reads. The tests drive the real protocol service and seller HTTPS client, or, for the reservation
// races, the real seller client, request records and wire authentication over a real discovery proof session.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { canonicalize, finalityCommitmentAddress, sha256Hex } from '@kynesyslabs/dacs';
import * as wire from '@kynesyslabs/dacs/wire';
import { committedRequests, competingReservation, PAYMENT_RECHECK, recordPreparations, requestMembers, sellerFlow } from './helpers/stored-request-flows.mjs';
import { controlledClock } from './helpers/effect-boundary-fixture.mjs';
import { PATHS, bodyFor, nonce, storedWorld } from './helpers/stored-request-fixture.mjs';
import { request, startWorld, world, JOB, T0 } from './helpers/wire-client-fixture.mjs';
import { commitmentFixtureNode, signedCreate } from './helpers/commitment-fixture-node.mjs';
import { answerDiscovery } from './helpers/discovery-connector-loader.mjs';
import { keylessWorld, sessionDelegationRev } from './helpers/keyless-boundary-world.mjs';
import { createSourceDemoSellerTransport } from '../src/dacs/source-demo-seller-transport.mjs';

const { obtainEndpointProof } = await import('../src/dacs/endpoint-proof.mjs');
const { createListingEligibilityReader } = await import('../src/dacs/listing-eligibility-reader.mjs');
const { createBuyerChainReadback } = await import('../src/dacs/buyer-chain-readback.mjs');
const { createCommitmentReceiptReader } = await import('../src/dacs/commitment-receipt-reader.mjs');
const root = await import('../src/index.mjs');
const { claimForAddress } = await import('../src/signatures.mjs');
const { NATIVE_PAYMENT_EVIDENCE } = await import('../src/dacs/native-payment-evidence-consumer.mjs');

const DISCOVERY_LIFETIME_MS = 600_000;
// Discovery answers issued this long ago expire 10 s after they are read; one step past that expires them.
const SHORT_LIVED_AGE = DISCOVERY_LIFETIME_MS - 10_000;
const EXPIRY_STEP = 10_001;
const ISSUED_SKEW_MS = 60_000;
const NEW_PURCHASE_ROUTES = [PATHS.contextChallenge, PATHS.context, PATHS.proposals, PATHS.commitments, PATHS.commitmentSignature, PATHS.state];
const FIXED_TEXT = Object.freeze({ kind: 'fixed-text' });
const refusal = (expected) => (error) => [error, error?.cause].some((value) => value?.code === expected);

// The Start world after Start: the delegation message is saved, so `accept(message)` signs the purchase's first seller request.
async function started(t, { age = 0, listing, effectClock } = {}) {
  const s = await startWorld(t, { listing, effectClock });
  s.w.state.discoveryAge = age;
  const { delegation } = await s.start();
  return { ...s, message: delegation.message, counts: () => ({ reads: s.p.discovery.reads.length, keyCalls: s.w.state.signs.length, posts: s.posts.length }) };
}

// Runs `action` inside one awaited read of the signing pass that follows the n-th Listing read from now: 'listing' (the n-th read
// itself), 'authority' (the wire envelope's final authority read, which names both buyer and seller) or 'stop' (the effect
// boundary's final stop check). `action` may return a Promise, which holds the read.
function duringSigningRead(s, kind, action, n = 2) {
  const verifier = s.p.factory.listingVerifier, verify = verifier.verify.bind(verifier);
  let seen = 0, armed = false;
  verifier.verify = async (query) => {
    const answer = await verify(query);
    if (++seen === n) { if (kind === 'listing') await action(); else armed = true; }
    return answer;
  };
  const once = async () => { armed = false; await action(); };
  s.w.state.gate = async (scope) => { if (armed && kind === 'authority' && scope.participants.length === 2) await once(); };
  s.w.requests.control.onStop = async () => { if (armed && kind === 'stop') await once(); };
}

// The key calls and POSTs when the next discovery read arrives: what the refused pass did before its one refetch.
function countsAtRefetch(s) {
  const seen = {};
  s.w.state.discoveryGate = () => { if (!seen.counts) { const { keyCalls, posts } = s.counts(); seen.counts = { keyCalls, posts }; } };
  return seen;
}
const effects = ({ keyCalls, posts }) => ({ keyCalls, posts });

async function expiryRefetchCase(t, kind) {
  const s = await started(t, { age: SHORT_LIVED_AGE });
  const before = s.counts(), atRefetch = countsAtRefetch(s);
  duringSigningRead(s, kind, () => { s.w.state.time += EXPIRY_STEP; });
  await s.accept(s.message);
  assert.deepEqual(atRefetch.counts, effects(before), 'the refused pass made no key call and no POST');
  assert.deepEqual(s.counts(), { reads: before.reads + 1, keyCalls: before.keyCalls + 1, posts: 1 });
}

test('proof expiry while the eligibility read of signWireRequest\'s first proof assertion is held makes zero key-signer calls and zero POSTs on the refused pass; exactly one discovery refetch returns a ready true proof and the fresh pass makes one key signature and one POST total', (t) => expiryRefetchCase(t, 'listing'));

test('proof expiry while the final authority read in signWireEnvelope is held makes zero key-signer calls and zero POSTs on the refused pass; exactly one discovery refetch returns a ready true proof and the fresh pass makes one key signature and one POST total', (t) => expiryRefetchCase(t, 'authority'));

test('proof expiry while the effect boundary\'s final stop check is held makes zero key-signer calls and zero POSTs on the refused pass; exactly one discovery refetch returns a ready true proof and the fresh pass makes one key signature and one POST total', (t) => expiryRefetchCase(t, 'stop'));

test('after a guarded discovery_expired refusal with zero key calls and POSTs, the one refreshed ready true proof also expires before its key call; the fresh pass makes zero key calls and POSTs, surfaces discovery_expired, and makes no second refetch', async (t) => {
  const s = await started(t, { age: SHORT_LIVED_AGE });
  const before = s.counts();
  // The refused pass reads once; the refetch verifies with one read and the fresh pass reads once more.
  duringSigningRead(s, 'listing', () => { s.w.state.time += EXPIRY_STEP; }, 2);
  duringSigningRead(s, 'listing', () => { s.w.state.time += EXPIRY_STEP; }, 4);
  await assert.rejects(s.accept(s.message), refusal('discovery_expired'));
  assert.deepEqual(s.counts(), { ...before, reads: before.reads + 1 });
});

test('the Listing window ending while the final authority read is held refuses a new-purchase signature with zero key-signer calls, zero POSTs and no refetch', async (t) => {
  const s = await started(t, { listing: { notAfter: T0 + 20_000 } });
  const before = s.counts();
  duringSigningRead(s, 'authority', () => { s.w.state.time = T0 + 20_001; });
  await assert.rejects(s.accept(s.message), refusal('listing_unsupported'));
  assert.deepEqual(s.counts(), before);
});

test('a clock rollback during a held read that leaves issuedAt more than 60,000 ms ahead refuses before the key signer, and exactly 60,000 ms ahead signs, as the wire\'s own rule does', async (t) => {
  // The seller issues each answer exactly 60,000 ms ahead of the buyer's clock, which the wire still admits.
  const ahead = await started(t, { age: -ISSUED_SKEW_MS });
  const before = ahead.counts(), atRefetch = countsAtRefetch(ahead);
  duringSigningRead(ahead, 'authority', () => { ahead.w.state.time -= 1; });
  await ahead.accept(ahead.message);
  assert.deepEqual(atRefetch.counts, effects(before), 'one millisecond more refuses before the key signer');
  const exact = await started(t, { age: -ISSUED_SKEW_MS });
  const atStart = exact.counts();
  duringSigningRead(exact, 'authority', () => {});
  await exact.accept(exact.message);
  assert.deepEqual(exact.counts(), { reads: atStart.reads, keyCalls: atStart.keyCalls + 1, posts: 1 }, 'exactly 60,000 ms ahead signs with no refetch');
});

test('the same held reads released inside the proof and Listing windows sign once and POST once', async (t) => {
  for (const kind of ['listing', 'authority', 'stop']) {
    const s = await started(t, { age: SHORT_LIVED_AGE });
    const before = s.counts();
    duringSigningRead(s, kind, () => { s.w.state.time += EXPIRY_STEP - 2; });
    await s.accept(s.message);
    assert.deepEqual(s.counts(), { reads: before.reads, keyCalls: before.keyCalls + 1, posts: 1 }, kind);
  }
});

// A discovery proof session of the Start world's purchase, as the protocol service opens one.
async function sessionOf(s) {
  const operation = s.p.get();
  return obtainEndpointProof({ listing: { seller: operation.terms.seller.claim, publicEndpoint: operation.state.protocol.listing.seller.publicEndpoint, listingPin: operation.terms.listing },
    binding: s.w.binding, local: s.w.local, now: () => s.w.state.time, readListingEligibility: createListingEligibilityReader({ verifier: s.p.factory.listingVerifier, service: FIXED_TEXT }) });
}

// The guard options of a signing pass over the world's unchanged connection.
const unchangedConnection = (s) => ({ currentLocal: s.w.admission.currentLocal, localDigest: canonicalize(s.w.admission.currentLocal()) });

test('two concurrent signing calls on one proof each check the Listing decision their own call recorded, and a call that recorded none is refused', async (t) => {
  const s = await startWorld(t), session = await sessionOf(s), op = s.p.get(), guard = { newPurchase: true, ...unchangedConnection(s) };
  const scope = { seller: op.terms.seller.claim, publicEndpoint: op.state.protocol.listing.seller.publicEndpoint, listingPin: op.terms.listing };
  const signed = [], inner = { claim: 'TEST-inner', sign: (bytes) => { signed.push(bytes); return 'TEST-signature'; } };
  let releaseFirst;
  const firstRead = new Promise((resolve) => { releaseFirst = resolve; });
  // The first call records its decision, then waits while a second call that read nothing tries to sign.
  const first = session.runSign(async () => { await session.readListingEligibility({ ...scope, now: s.w.state.time }); await firstRead; return session.guardSigner(inner, guard).sign('first'); });
  const unread = session.runSign(async () => session.guardSigner(inner, guard).sign('unread'));
  await assert.rejects(unread, refusal('listing_unsupported'));
  const second = session.runSign(async () => { await session.readListingEligibility({ ...scope, now: s.w.state.time }); return session.guardSigner(inner, guard).sign('second'); });
  assert.equal(await second, 'TEST-signature');
  releaseFirst();
  assert.equal(await first, 'TEST-signature');
  assert.deepEqual(signed, ['second', 'first']);
  assert.throws(() => session.guardSigner(inner, guard).sign('outside'), refusal('listing_unsupported'), 'outside a signing pass no decision exists');
});

test('the proof guard refuses a connection it cannot read as a changed binding and keeps the read\'s error as its cause', async (t) => {
  const s = await startWorld(t), session = await sessionOf(s);
  let keyCalls = 0;
  const inner = { claim: 'TEST-inner', sign: () => { keyCalls++; return 'TEST-signature'; } };
  const unreadable = new Error('TEST the connection cannot be read');
  const guarded = session.guardSigner(inner, { newPurchase: false, currentLocal: () => { throw unreadable; }, localDigest: unchangedConnection(s).localDigest });
  assert.equal(guarded.claim, 'TEST-inner');
  assert.throws(() => guarded.sign('bytes'), (error) => error.code === 'tp1_local_binding_changed' && error.cause === unreadable);
  assert.equal(keyCalls, 0);
});

// Regression coverage: the guard and the proof selection have no public seam.
test('no exported entry or option supplies, replaces or disables the signing validity guard', () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  for (const target of Object.values(manifest.exports)) assert.doesNotMatch(target, /endpoint-proof|seller-wire-authentication|listing-eligibility-reader/);
  for (const name of ['obtainEndpointProof', 'createSellerWireAuthentication', 'createListingEligibilityReader', 'guardSigner', 'runSign', 'proofForRoute', 'prepareRoute']) {
    assert.equal(root[name], undefined, name);
  }
  const source = readFileSync(new URL('../src/dacs/protocol-purchases.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /dacsProtocol\??\.(?:endpointProof|proofForRoute|guard)/, 'the factory reads no proof or guard option');
});

test('the transient signer reaches the guarded inner signer after its last stop check and returns transmit guards', async (t) => {
  const s = await started(t);
  const timeline = [], keySigner = s.w.options.sessionSigner, sign = keySigner.sign.bind(keySigner);
  keySigner.sign = (bytes) => { timeline.push('key'); return sign(bytes); };
  s.w.requests.control.onStop = () => { timeline.push('stop'); };
  await s.accept(s.message);
  const key = timeline.indexOf('key');
  assert.ok(key > 0 && timeline[key - 1] === 'stop', `the key call follows a stop check: ${timeline.join(',')}`);
  assert.equal(timeline.filter((step) => step === 'key').length, 1);
  assert.equal(s.posts.length, 1, 'the signed request carried transmit guards, which the client ran before its one POST');
});

test('an explicit new-purchase effect resume signs its proof without a Listing-decision record and keeps the existing stop and deadline checks', async (t) => {
  const w = await world(t);
  const signedRequest = await request(w, PATHS.proposals);
  let selections = 0, stopped = false;
  const auth = w.createSellerWireAuthentication({ ...w.options, assertNotStopped: () => { if (stopped) throw Object.assign(new Error('host stop refused: writes_stopped'), { code: 'writes_stopped' }); },
    proofForRoute: async () => { selections++; throw new Error('TEST no proof selection for a resume'); } });
  const scope = { operationId: 'TEST-operation', lane: 'TEST-lane', hash: 'a'.repeat(64) };
  const signsBefore = w.state.signs.length;
  assert.equal(typeof await auth.resumeProof(signedRequest, { scope }), 'string');
  assert.equal(w.state.signs.length, signsBefore + 1);
  assert.equal(selections, 0, 'a resume selects no proof and reads no Listing decision');
  stopped = true;
  await assert.rejects(auth.resumeProof(signedRequest, { scope }), refusal('writes_stopped'));
  stopped = false;
  const deadline = new DOMException('TEST deadline', 'TimeoutError');
  await assert.rejects(auth.resumeProof(signedRequest, { scope, checkDeadline: () => { throw deadline; } }), (error) => error === deadline);
  assert.equal(w.state.signs.length, signsBefore + 1, 'nothing more was signed');
});

test('a guard refusal before `reserve` leaves no durable record: with a held signing read that crosses proof or Listing expiry, the entire request row and dispatch history compare byte-for-byte equal before and after (on a first request no record exists), the next attempt stays `newPurchase`, and no POST occurs on the refused pass', async (t) => {
  const s = await started(t, { listing: { notAfter: T0 + 20_000 } });
  const rows = () => JSON.stringify({ requests: s.p.get().state.protocol.sellerRequests ?? null }), history = async () => JSON.stringify(await s.w.requests.records());
  const before = { rows: rows(), history: await history() };
  duringSigningRead(s, 'authority', () => { s.w.state.time = T0 + 20_001; });
  await assert.rejects(s.accept(s.message), refusal('listing_unsupported'));
  assert.deepEqual({ rows: rows(), history: await history() }, before);
  assert.equal(JSON.parse(before.rows).requests, null, 'a first request has no record');
  assert.equal(s.posts.length, 0);
  // The next attempt is the route's first: it is written once, after signing, as the new purchase's first attempt.
  s.w.state.time = T0 + 1_000;
  s.w.state.gate = null;
  await s.accept(s.message);
  const [record] = Object.values(s.p.get().state.protocol.sellerRequests);
  assert.deepEqual({ attempts: record.attempts, clearAttempts: record.clearAttempts, posts: s.posts.length }, { attempts: 1, clearAttempts: 0, posts: 1 });
});

test('production signing reaches the private guard and refuses an expired proof with zero key calls and POSTs on the refused pass; its single refetch returns a verified `ready:false` proof for an uncommitted effect route without continuation, so the retry refuses before the key call and total key calls and POSTs remain zero', async (t) => {
  const s = await started(t, { age: SHORT_LIVED_AGE });
  const before = s.counts();
  duringSigningRead(s, 'listing', () => { s.w.state.time += EXPIRY_STEP; s.w.state.discoveryReady = false; });
  await assert.rejects(s.accept(s.message), refusal('seller_not_ready'));
  assert.deepEqual(s.counts(), { ...before, reads: before.reads + 1 });
});

// ------------------------------------------------------------------------ the production route matrix, restarts and committed routes

// The service's own seller client inside an uncommitted purchase's Agreement exchange: `drive(seller, s)` runs there.
const routeFlow = (t, drive, configOverrides) => sellerFlow(t, 'route', (s, state) => {
  state.exchange = async ({ seller }) => { await drive(seller, s, state); return { disposition: 'indeterminate', stage: 'proposal', reason: 'TEST-routes' }; };
}, configOverrides);
const routeCounts = (s) => ({ reads: s.p.discovery.reads.length, listingReads: s.p.factory.listingVerifier.queries.length, keyCalls: s.w.state.signs.length, posts: s.fetches.length });

test('precommit seller routes never resolve the committed endpoint proof', async (t) => {
  let committedReads = 0;
  const paths = [];
  await routeFlow(t, async (seller) => {
    for (const path of NEW_PURCHASE_ROUTES) {
      await seller.request(path, bodyFor(path));
      paths.push(path);
    }
  }, (s) => ({ sellerTransport: createSourceDemoSellerTransport({
    ...s.p.transport,
    authority: s.p.transport.declaration.authority,
    binding: s.w.binding,
    endpointProofFor: (operation) => { committedReads++; return s.p.transport.endpointProofFor(operation); }
  }) }));
  assert.deepEqual(paths, NEW_PURCHASE_ROUTES);
  assert.equal(committedReads, 0);
});

test('precommit context challenge, context, proposal, commitment, commitment signature and state each sign through production selection with the discovery session\'s proof, at least one fresh Listing eligibility read and one guarded key call per successful request; an incompatible fixture proof or reverting selection on any one route fails. Expiry at each held final pre-sign await leaves zero key calls and POSTs on that refused pass; exactly one refetch of a ready true proof makes the fresh pass sign and POST once per route. Removing the guard permits a key call on the refused pass; removing the retry or permitting a second refetch fails the counted outcomes.', async (t) => {
  const outcomes = [];
  await routeFlow(t, async (seller, s) => {
    s.w.state.discoveryAge = SHORT_LIVED_AGE;
    for (const path of NEW_PURCHASE_ROUTES) {
      const before = routeCounts(s), rowsBefore = JSON.stringify(s.p.get().state.protocol.sellerRequests ?? null), historyBefore = JSON.stringify(await s.w.requests.records());
      await seller.request(path, bodyFor(path));
      const after = routeCounts(s);
      outcomes.push({ path, selected: { keyCalls: after.keyCalls - before.keyCalls, posts: after.posts - before.posts, freshListingRead: after.listingReads > before.listingReads },
        rowsUnchanged: path === PATHS.state ? JSON.stringify(s.p.get().state.protocol.sellerRequests ?? null) === rowsBefore : undefined,
        historyUnchanged: path === PATHS.state ? JSON.stringify(await s.w.requests.records()) === historyBefore : undefined });
    }
    assert.equal(s.p.discovery.reads.length, 1, 'all six routes used the one discovery session');
    for (const path of NEW_PURCHASE_ROUTES) {
      const before = routeCounts(s), atRefetch = {};
      s.w.state.discoveryGate = () => { atRefetch.counts ??= routeCounts(s); };
      // The pass's own Listing read is the held await before its key call.
      const verifier = s.p.factory.listingVerifier, verify = verifier.verify;
      verifier.verify = async (query) => { verifier.verify = verify; const answer = await verify.call(verifier, query); s.w.state.time += EXPIRY_STEP; return answer; };
      await seller.request(path, bodyFor(path));
      const after = routeCounts(s);
      outcomes.push({ path, expired: { refusedPass: { keyCalls: atRefetch.counts.keyCalls - before.keyCalls, posts: atRefetch.counts.posts - before.posts },
        refetches: after.reads - before.reads, keyCalls: after.keyCalls - before.keyCalls, posts: after.posts - before.posts } });
    }
  });
  for (const path of NEW_PURCHASE_ROUTES) {
    assert.deepEqual(outcomes.find((entry) => entry.path === path && entry.selected).selected, { keyCalls: 1, posts: 1, freshListingRead: true }, path);
    assert.deepEqual(outcomes.find((entry) => entry.path === path && entry.expired).expired, { refusedPass: { keyCalls: 0, posts: 0 }, refetches: 1, keyCalls: 1, posts: 1 }, path);
  }
  assert.equal(outcomes.find((entry) => entry.path === PATHS.state && entry.selected).rowsUnchanged, true, 'the state read writes no request row');
  assert.equal(outcomes.find((entry) => entry.path === PATHS.state && entry.selected).historyUnchanged, true, 'the state read adds no dispatch history');
});

test('after a clean restart with an empty proof-session Map, the first precommit request performs a new signed discovery GET and fresh Listing eligibility read; a newly returned `ready:false` document refuses an uncommitted effect route without continuation before signing or POST, even when the old process had a ready proof', async (t) => {
  const flow = await routeFlow(t, (seller) => seller.request(PATHS.proposals, bodyFor(PATHS.proposals)));
  const { s } = flow, before = routeCounts(s);
  assert.equal(before.reads, 1, 'the old process read one ready proof');
  s.w.state.discoveryReady = false;
  const restarted = flow.rebuild();
  await assert.rejects(restarted.submitAgreement(s.p.get()), refusal('seller_not_ready'));
  const after = routeCounts(s);
  assert.deepEqual({ reads: after.reads - before.reads, listingRead: after.listingReads > before.listingReads, keyCalls: after.keyCalls - before.keyCalls, posts: after.posts - before.posts },
    { reads: 1, listingRead: true, keyCalls: 0, posts: 0 });
});

test('after a clean restart, stored bytes and attempt class replay with no second seller effect, including an unknown dispatch retry', async (t) => {
  const outcomes = [];
  const flow = await routeFlow(t, async (seller, s) => {
    // The first process's answer is unsigned, so its outcome stays unknown.
    const reply = s.reply;
    if (outcomes.length === 0) s.reply = async () => new Response('TEST unsigned', { status: 503 });
    outcomes.push(await seller.request(PATHS.proposals, bodyFor(PATHS.proposals)).then(() => 'sent', (error) => error));
    s.reply = reply;
  });
  const { s } = flow, stored = s.record(PATHS.proposals), before = routeCounts(s);
  assert.equal(outcomes[0].answerClass, 'unknown');
  assert.equal(stored.lastClass, 'unknown');
  await flow.rebuild().submitAgreement(s.p.get()).catch(() => {});
  assert.ok(refusal('seller_request_readback_required')(outcomes[1]), String(outcomes[1]));
  assert.deepEqual(s.record(PATHS.proposals), stored, 'the stored bytes and attempt class are unchanged');
  assert.deepEqual(routeCounts(s), before, 'no discovery read, signature or POST: nothing was sent again');
});

test('a held discovery GET (first acquisition, then separately the one expiry refresh) outlives the remaining request deadline: the request refuses with the request-deadline timeout, zero key calls and POSTs; releasing the held GET afterwards with a ready true proof leaves the session Map unchanged and starts no signing; dropping the abort wrap lets the late proof sign and fails', async (t) => {
  for (const held of ['acquisition', 'refresh']) {
    await routeFlow(t, async (seller, s) => {
      s.w.state.discoveryAge = SHORT_LIVED_AGE;
      if (held === 'refresh') await seller.request(PATHS.proposals, bodyFor(PATHS.proposals));
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      s.w.state.discoveryGate = () => gate;
      if (held === 'refresh') {
        const verifier = s.p.factory.listingVerifier, verify = verifier.verify;
        verifier.verify = async (query) => { verifier.verify = verify; const answer = await verify.call(verifier, query); s.w.state.time += EXPIRY_STEP; return answer; };
      }
      const before = routeCounts(s);
      // The request deadline's own timer does not keep the process alive while the discovery read is held.
      const alive = setInterval(() => {}, 50);
      await assert.rejects(seller.request(PATHS.commitments, bodyFor(PATHS.commitments)), (error) => error.causeCode === 'timeout' && error.answerClass === 'not-sent')
        .finally(() => clearInterval(alive));
      release();
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual({ keyCalls: s.w.state.signs.length - before.keyCalls, posts: s.fetches.length - before.posts }, { keyCalls: 0, posts: 0 }, held);
      // The late proof never entered the session Map: the next request reads discovery again.
      s.w.state.discoveryGate = null;
      const reads = s.p.discovery.reads.length;
      await seller.request(PATHS.commitments, bodyFor(PATHS.commitments));
      assert.equal(s.p.discovery.reads.length, reads + 1, held);
    }, { sellerRequestTimeoutMs: 1000 });
  }
});

// ------------------------------------------------------------------------------------------------------- committed requests

// A committed request's receipt check has its own 10,000 ms deadline on the purchase clock, so a held receipt read may move that clock
// on by less: discovery answers issued this long ago expire 5 s after they are read, and one step past that expires them.
const HELD_READ_AGE = DISCOVERY_LIFETIME_MS - 5_000;
const HELD_READ_STEP = 5_001;

const committedCounts = (s) => ({ reads: s.p.discovery.reads.length, listingReads: s.p.factory.listingVerifier.queries.length, keyCalls: s.w.state.signs.length, posts: s.fetches.length });
const countsSince = (s, before) => { const now = committedCounts(s); return { reads: now.reads - before.reads, keyCalls: now.keyCalls - before.keyCalls, posts: now.posts - before.posts }; };
const settledRequest = (pending) => pending.then((answer) => ({ answer }), (error) => ({ error }));

// Calls `onRead(name)` as each fixture node read begins; a returned promise holds that read until it settles.
function watchNodeReads(node, onRead) {
  Object.defineProperty(node.trace, 'push', { configurable: true, value(entry) {
    const held = onRead(entry);
    if (held instanceof Promise) { const release = node.hold(entry); held.then(release, release); }
    return Array.prototype.push.call(this, entry);
  } });
}
// Holds each listed block read (counted from 1) while the stored clock moves past a short-lived proof's window. A request's first
// block read is its proof acquisition's receipt check and the second its signing pass's; a refetch's acquisition then makes the fourth.
const expireAtBlockReads = (s, counts) => {
  let blocks = 0;
  return (entry) => (entry === 'getBlockByNumber' && counts.includes(++blocks) ? Promise.resolve().then(() => { s.w.state.time += HELD_READ_STEP; }) : undefined);
};

// Records the committed request path on the stored world's real effect boundary, in order: each hold taken ('hold') and released
// ('released'), each transient signer built ('signer'), each fixture node read ('read') and each key call ('key'). `operations` are
// the operation objects the holds and signers were given; `beforeHold(n)`, when set, runs before the n-th hold, and `onRead`
// is handed each node read as watchNodeReads hands it.
function observeCommitted(t, s, node, { onRead } = {}) {
  const boundary = s.w.options.effectBoundary, keySigner = s.w.options.sessionSigner;
  const { holdFence, signerFor } = boundary, sign = keySigner.sign;
  const seen = { timeline: [], operations: [], beforeHold: null };
  boundary.holdFence = async (operation) => {
    seen.operations.push(operation);
    seen.beforeHold?.(seen.timeline.filter((step) => step === 'hold').length + 1);
    seen.timeline.push('hold');
    const hold = await holdFence(operation);
    return { ...hold, release: async () => { await hold.release(); seen.timeline.push('released'); } };
  };
  boundary.signerFor = (operation, inner, options) => { seen.timeline.push('signer'); seen.operations.push(operation); return signerFor(operation, inner, options); };
  keySigner.sign = function (bytes) { seen.timeline.push('key'); return sign.call(this, bytes); };
  watchNodeReads(node, (entry) => { seen.timeline.push('read'); return onRead?.(entry); });
  t.after(() => { boundary.holdFence = holdFence; boundary.signerFor = signerFor; keySigner.sign = sign; });
  return seen;
}
const effectsAfter = (timeline, from) => timeline.slice(from).filter((step) => step === 'read' || step === 'key');

// The keyless world's committed payment request through the real wire authentication, as the seller client sends it: a released
// hold, a proof session acquired from the seller's signed discovery document for the request, one guarded signature and the
// transmit guards. The purchase's receipt reader is the factory-built production reader over a fixture node that serves the
// purchase's own commitment; its calls and the node reads of each are recorded. With `expireFirstPass`, the discovery answers
// are short-lived and the first signing pass's final authority read moves the clock past them. `missingProjection` builds the
// reader without the retained CREATE, which the production reader refuses before any source read. `seen` records each hold
// ('hold') and transient signer ('signer') with its operation, and the complete source trace of each receipt call.
async function keylessCommitted(t, k, { expireFirstPass = false, missingProjection = false } = {}) {
  const { w } = k, path = PATHS.payments, body = { transportIdentity: { jobId: JOB } }, text = JSON.stringify(body);
  const discovery = answerDiscovery(t, { binding: w.sellerBinding, local: w.local, signer: w.seller, listingPin: w.pin, publicEndpoint: w.publicEndpoint,
    now: () => w.state.time - (expireFirstPass ? HELD_READ_AGE : 0) });
  const seen = { kinds: [], operations: [], receiptReads: 0, trails: [], discoveryReads: () => discovery.reads.length };
  const { holdFence, signerFor } = k.boundary;
  k.boundary.holdFence = (operation) => { seen.kinds.push('hold'); seen.operations.push(operation); return holdFence(operation); };
  k.boundary.signerFor = (operation, inner, options) => { seen.kinds.push('signer'); seen.operations.push(operation); return signerFor(operation, inner, options); };
  t.after(() => { k.boundary.holdFence = holdFence; k.boundary.signerFor = signerFor; });
  // The purchase's own commitment, served with its source pins by a fixture node, and the production reader built over it.
  const agreement = JSON.parse(Buffer.from(k.evidence.agreement).toString('utf8'));
  const listing = JSON.parse(Buffer.from(k.evidence.signedListing).toString('utf8'));
  const record = JSON.parse(Buffer.from(k.evidence.commitment).toString('utf8')).record;
  const pins = { network: 'testnet', chainIdentity: w.binding.profile.chainIdentity, pinVersion: w.binding.profile.pinVersion,
    endpoint: w.local.endpoint, transportAuthority: w.local.transportAuthority };
  const projection = signedCreate(record, { writer: { owner: w.seller.address, sign: w.seller.sign }, logicalAddress: finalityCommitmentAddress(JOB), pins });
  const node = await commitmentFixtureNode({ record, projection, pins });
  const offered = await node.offer();
  const now = () => w.state.time;
  const reader = createCommitmentReceiptReader({ chainReadback: createBuyerChainReadback({ sourceCapability: node.sourceCapability, now }), sourceCapability: node.sourceCapability, now,
    purchase: { agreement, listing, seller: record.signature.signer, jobId: JOB, signedProjection: missingProjection ? undefined : node.projection } });
  k.evidence = { commitment: Buffer.from(canonicalize(offered)), agreement: k.evidence.agreement, signedListing: k.evidence.signedListing };
  const readCommitmentReceipt = Object.assign(async (anchored, chain) => {
    const from = node.trace.length;
    seen.receiptReads++;
    const verdict = await reader(anchored, chain);
    seen.trails.push(node.trace.slice(from).filter((name) => name !== 'binding'));
    return verdict;
  }, { chainIdentity: pins.chainIdentity });
  const acquire = (request) => obtainEndpointProof({ listing: { seller: w.seller.claim, publicEndpoint: w.publicEndpoint, listingPin: w.pin }, binding: w.binding, local: w.local,
    now, readListingEligibility: async () => { throw new Error('TEST a committed request asks for no Listing decision'); }, readCommitmentReceipt, request, ...k.evidence });
  const proofForRoute = async (_path, { request, expired } = {}) => { const session = expired ? await expired.refresh() : await acquire(request); return { endpointProof: session.proof, session }; };
  const auth = k.wire({ evidence: true, proofForRoute, committedRoute: () => true });
  let armed = expireFirstPass;
  w.state.gate = async (scope) => { if (armed && scope.participants.length === 2) { armed = false; w.state.time += HELD_READ_STEP; } };
  const send = () => auth.withCommittedReadAuthorization(path, async (operation) => {
    const request = auth.committedRequest(path, text);
    const route = await auth.prepareRoute(path, { request });
    await k.transmit(await auth.request(path, body, text, { route, committed: { operation, request } }));
  });
  return { send, seen, node, reader };
}

test('a continuation whose proof expires while its receipt read is held makes zero key-signer calls, refetches once, and leaves the complete stored request record (including attempts) and dispatch history unchanged on guard refusal', async (t) => {
  // The first payment request writes the route's record; the second one meets the expiry.
  let flowState;
  const flow = await sellerFlow(t, 'payment', (_s, state) => { flowState = state; });
  const { s, node } = flow;
  const prepared = recordPreparations(flowState);
  const recordBytes = () => JSON.stringify(s.record(PATHS.payments)), history = async () => JSON.stringify(await s.w.requests.records());
  const before = { record: recordBytes(), history: await history(), counts: committedCounts(s) };
  assert.equal(s.record(PATHS.payments).attempts, 1);
  s.w.state.discoveryAge = HELD_READ_AGE;
  // The proof expires while the signing pass's receipt read is held.
  watchNodeReads(node, expireAtBlockReads(s, [2]));
  let atRefetch;
  s.w.state.discoveryGate = async () => { if (s.p.discovery.reads.length === before.counts.reads + 2) atRefetch = { record: recordBytes(), history: await history(), counts: countsSince(s, before.counts) }; };
  await flow.rebuild().recheck(s.p.get(), PAYMENT_RECHECK);
  assert.deepEqual({ record: atRefetch.record, history: atRefetch.history }, { record: before.record, history: before.history }, 'the guard refusal left the record and the dispatch history byte-identical');
  assert.deepEqual(atRefetch.counts, { reads: 2, keyCalls: 0, posts: 0 }, 'the refused pass made no key call and no POST');
  assert.deepEqual(countsSince(s, before.counts), { reads: 2, keyCalls: 1, posts: 1 }, 'one refetch, then one signature and one POST');
  assert.equal(s.record(PATHS.payments).attempts, 2, 'only the signed pass wrote the next attempt');
  // The call selects its route once for its own request; the expiry refetch re-reads discovery for that same request (two reads above)
  // through `expired.refresh()`. Both selections are recorded, with their path, branch and all four request members, and the one
  // request that is sent names the same four members.
  const members = { path: PATHS.payments, jobId: JOB, agreementHash: s.made.agreementHash, buyer: s.w.buyer.claim };
  assert.deepEqual(prepared.map(({ path, expired, request }) => ({ path, expired, request: requestMembers(request) })),
    [{ path: PATHS.payments, expired: false, request: members }, { path: PATHS.payments, expired: true, request: members }]);
  assert.deepEqual(requestMembers(nonce(s.fetches.at(-1))), members);

  await t.test('a second proof expiry refuses with no further refetch, key call or POST', async (t) => {
    const again = await sellerFlow(t, 'payment');
    const start = { record: JSON.stringify(again.s.record(PATHS.payments)), counts: committedCounts(again.s) };
    again.s.w.state.discoveryAge = HELD_READ_AGE;
    // Both signing passes' receipt reads are held across the proof's end: the second block read and, after the refetch, the fifth.
    watchNodeReads(again.node, expireAtBlockReads(again.s, [2, 5]));
    await again.rebuild().recheck(again.s.p.get(), PAYMENT_RECHECK);
    assert.deepEqual(countsSince(again.s, start.counts), { reads: 2, keyCalls: 0, posts: 0 });
    assert.equal(JSON.stringify(again.s.record(PATHS.payments)), start.record, 'the record is unchanged');
  });
});

test('a plain committed request succeeds through the real EB transient signer after the precheck hold is released; the single expiry refetch reuses the operation identity, takes and releases a second hold, and a lease lost before that second hold yields zero receipt-source reads, key calls and POSTs on that pass', async (t) => {
  const outcome = {};
  await committedRequests(t, async (seller, s) => {
    const seen = observeCommitted(t, s, s.node);
    outcome.plain = { ...(await settledRequest(seller.submitPayment(bodyFor(PATHS.payments)))), timeline: [...seen.timeline], operations: [...seen.operations] };
  });
  assert.equal(outcome.plain.error, undefined, String(outcome.plain.error));
  const plain = outcome.plain.timeline;
  assert.deepEqual(plain.slice(0, 2), ['hold', 'released'], 'the request holds and releases its fence first');
  assert.ok(plain.indexOf('read') > plain.indexOf('released'), 'no receipt source read happens before the hold is released');
  assert.equal(plain.filter((step) => step === 'key').length, 1);
  assert.ok(plain.lastIndexOf('signer') < plain.indexOf('key'), 'the key call is made through the transient signer');
  assert.equal(new Set(outcome.plain.operations).size, 1, 'the hold and the signer are given the same operation object');

  await t.test('the one expiry refetch takes and releases a second hold of the same operation', async (t) => {
    const seen = {};
    await committedRequests(t, async (seller, s) => {
      s.w.state.discoveryAge = HELD_READ_AGE;
      const observed = observeCommitted(t, s, s.node, { onRead: expireAtBlockReads(s, [2]) });
      const before = committedCounts(s);
      Object.assign(seen, await settledRequest(seller.submitPayment(bodyFor(PATHS.payments))), { observed, counts: countsSince(s, before) });
    });
    assert.equal(seen.error, undefined, String(seen.error));
    const holds = seen.observed.timeline.filter((step) => step === 'hold' || step === 'released');
    assert.deepEqual(holds, ['hold', 'released', 'hold', 'released']);
    assert.deepEqual(seen.counts, { reads: 2, keyCalls: 1, posts: 1 });
    assert.equal(new Set(seen.observed.operations).size, 1, 'both holds and both signing passes use one operation object');
    assert.equal(seen.observed.operations.length, 4);
  });

  await t.test('a lease lost before the second hold reads no receipt source and signs and sends nothing on that pass', async (t) => {
    const seen = {};
    await committedRequests(t, async (seller, s) => {
      s.w.state.discoveryAge = HELD_READ_AGE;
      const observed = observeCommitted(t, s, s.node, { onRead: expireAtBlockReads(s, [2]) });
      // The actor connection the fence's lease is bound to changes before the refetch's hold.
      observed.beforeHold = (n) => { if (n === 2) { seen.atSecondHold = observed.timeline.length; s.w.local.connectionId = 'TEST-lost-connection'; } };
      const before = committedCounts(s);
      Object.assign(seen, await settledRequest(seller.submitPayment(bodyFor(PATHS.payments))), { observed, counts: countsSince(s, before) });
    });
    assert.ok(seen.error, 'the request is refused');
    assert.deepEqual(effectsAfter(seen.observed.timeline, seen.atSecondHold), [], 'no receipt source read and no key call after the lease was lost');
    assert.deepEqual(seen.counts, { reads: 1, keyCalls: 0, posts: 0 });
  });

  await t.test('a stop between the preview and either hold records the purchase suspension and reads, signs and sends nothing', async (t) => {
    for (const stopAt of [1, 2]) {
      const seen = {};
      const { s } = await committedRequests(t, async (seller, flowWorld) => {
        flowWorld.w.state.discoveryAge = HELD_READ_AGE;
        const observed = observeCommitted(t, flowWorld, flowWorld.node, { onRead: expireAtBlockReads(flowWorld, [2]) });
        observed.beforeHold = (n) => { if (n === stopAt) { seen.atStop = observed.timeline.length; flowWorld.w.requests.control.stopped = true; } };
        Object.assign(seen, await settledRequest(seller.submitPayment(bodyFor(PATHS.payments))), { observed });
      });
      assert.ok(seen.error, `stop at hold ${stopAt}`);
      assert.deepEqual(effectsAfter(seen.observed.timeline, seen.atStop), [], `stop at hold ${stopAt}`);
      assert.equal(s.fetches.filter((init) => nonce(init).path === PATHS.payments).length, 0);
      assert.ok(s.p.get().state.protocol.sellerSuspension, `stop at hold ${stopAt} records the suspension`);
    }
  });

  await t.test('an approved keyless committed request carries the same operation and approval members at both holds and the signer', async (t) => {
    const k = await keylessWorld(t);
    const { send, seen } = await keylessCommitted(t, k, { expireFirstPass: true });
    await send();
    const approvalRef = { purchaseId: k.purchaseId, rev: sessionDelegationRev(k.delegation) };
    assert.deepEqual(seen.kinds, ['hold', 'signer', 'hold', 'signer'], 'the expiry refetch took a second hold');
    assert.ok(seen.receiptReads >= 2, 'the receipt reader authenticated the commitment');
    const full = ['storage', 'getTxByHash', 'getNetworkInfo', 'getBlockByNumber'];
    assert.ok(seen.trails.length >= 2 && seen.trails.every((trail) => trail.join() === full.join()), `every receipt call completed the production node reads: ${JSON.stringify(seen.trails)}`);
    assert.equal(new Set(seen.operations.map((operation) => operation.operationId)).size, 1);
    for (const operation of seen.operations) assert.deepEqual({ approvalRef: operation.approvalRef, needsApproval: operation.needsApproval }, { approvalRef, needsApproval: true });
    assert.deepEqual({ keyCalls: k.signatures, sent: k.bytes }, { keyCalls: 1, sent: 1 });
  });

  await t.test('a keyless committed request with a missing retained CREATE is refused by the factory-built receipt reader before any signature', async (t) => {
    const k = await keylessWorld(t);
    const { send, seen } = await keylessCommitted(t, k, { missingProjection: true });
    await assert.rejects(send(), refusal('commitment_unverified'));
    assert.deepEqual({ kinds: seen.kinds, receiptReads: seen.receiptReads, trails: seen.trails, keyCalls: k.signatures, sent: k.bytes },
      { kinds: ['hold'], receiptReads: 1, trails: [[]], keyCalls: 0, sent: 0 }, 'the production reader refused before any node read or signature');
  });
});

test('a refused committed request through production proofForRoute and a lease-less committed request each perform zero receipt-source RPCs and zero continuation signatures', async (t) => {
  const cases = {
    // The host stop refuses at the request's first hold.
    stopped: (s) => { s.w.requests.control.stopped = true; },
    // The retained Listing is no longer the one the purchase pins: production proof selection refuses it.
    'changed Listing': (s) => { const { listing } = s.p.get().state.protocol; s.patch({ listing: { ...listing, listingId: 'TEST-other-listing' } }); },
    // The actor connection the fence's lease is bound to is gone before the hold.
    'lease-less': (s) => { s.w.local.connectionId = 'TEST-lost-connection'; },
  };
  for (const [label, refuse] of Object.entries(cases)) {
    const seen = {};
    const { s } = await committedRequests(t, async (seller, flowWorld) => {
      refuse(flowWorld);
      Object.assign(seen, await settledRequest(seller.submitPayment(bodyFor(PATHS.payments))), { trace: [...flowWorld.node.trace] });
    });
    assert.ok(seen.error, label);
    assert.deepEqual({ trace: seen.trace, keyCalls: s.w.state.signs.length, posts: s.fetches.length, reads: s.p.discovery.reads.length }, { trace: [], keyCalls: 0, posts: 0, reads: 0 }, label);
  }

  await t.test('a keyless committed request with no open approval or a withdrawn one is refused at the first hold (approval_missing, approval_withdrawn)', async (t) => {
    // Never approved, so no approval is open for the reference; or approved and then withdrawn.
    for (const [label, options, change] of [['approval_missing', { approvedAt: null }, () => {}], ['approval_withdrawn', {}, (k) => { k.patch = { withdrawn: true }; }]]) {
      const k = await keylessWorld(t, options);
      const { send, seen } = await keylessCommitted(t, k);
      change(k);
      await assert.rejects(send(), refusal(label), label);
      assert.deepEqual({ kinds: seen.kinds, receiptReads: seen.receiptReads, discoveryReads: seen.discoveryReads(), keyCalls: k.signatures, sent: k.bytes },
        { kinds: ['hold'], receiptReads: 0, discoveryReads: 0, keyCalls: 0, sent: 0 }, label);
    }
  });

  await t.test('an effect boundary that cannot hold its fence is refused before a committed seller client is built', async (t) => {
    let s, built = false;
    const outcome = await settledRequest(committedRequests(t, async () => { built = true; }, async (flowWorld) => {
      s = flowWorld;
      const boundary = flowWorld.w.options.effectBoundary, { holdFence } = boundary;
      boundary.holdFence = undefined;
      t.after(() => { boundary.holdFence = holdFence; });
      return {};
    }));
    assert.ok(outcome.error instanceof TypeError && outcome.error.message === 'effect_boundary_hold_required', String(outcome.error));
    assert.equal(built, false, 'no committed seller client reached the exchange');
    assert.deepEqual({ trace: s.node.trace, keyCalls: s.w.state.signs.length, posts: s.fetches.length, reads: s.p.discovery.reads.length }, { trace: [], keyCalls: 0, posts: 0, reads: 0 });
  });
});

// ------------------------------------------------------------------------------------------------- concurrent first requests

// The seller client over the stored world's request records, signed with a discovery proof session of the purchase's own Listing
// through the real wire authentication; `attempts` are the attempts `reserve` returned, in order. The session's Listing decision
// window ends at `s.w.state.listingExpiresAt`, and `onRead(n, action)` runs `action` inside the n-th decision read from then on.
async function sessionClient(t) {
  const s = await storedWorld(t, { paid: true, accepted: false });
  const operation = s.p.get(), hooks = [];
  let reads = 0;
  const readListingEligibility = async (scope) => {
    reads++;
    for (const hook of hooks) if (hook.n === reads) await hook.action();
    return { seller: scope.seller, publicEndpoint: scope.publicEndpoint, listingPin: scope.listingPin, pricingKind: 'fixed', negotiation: 'negotiate-fixed-price', commitPhase: wire.TP1_COMMIT_PHASE,
      rail: 'pay-dem', delivery: wire.TP1_CAPABILITIES.delivery, service: FIXED_TEXT, output: wire.TP1_CAPABILITIES.output, buyerRequestInput: false, notBefore: 0, expiresAt: s.w.state.listingExpiresAt };
  };
  let session = await obtainEndpointProof({ listing: { seller: operation.terms.seller.claim, publicEndpoint: operation.state.protocol.listing.seller.publicEndpoint, listingPin: operation.terms.listing },
    binding: s.w.binding, local: s.w.local, now: () => s.w.state.time, readListingEligibility });
  const proofForRoute = async (_path, { expired } = {}) => { if (expired) session = await expired.refresh(); return { endpointProof: session.proof, session }; };
  const requestRecords = s.records(), attempts = [], reserve = requestRecords.reserve;
  requestRecords.reserve = (...args) => { const reserved = reserve(...args); if (!reserved.conflict) attempts.push(reserved); return reserved; };
  const client = s.client({ requestRecords, authentication: s.w.createSellerWireAuthentication({ ...s.w.options, proofForRoute, job: { ...s.w.job, listingPin: operation.terms.listing } }) });
  return { s, client, attempts, requestRecords, onRead: (n, action) => hooks.push({ n: reads + n, action }) };
}
const CHALLENGE = PATHS.contextChallenge;
const sentMatchesStored = (s, init) => nonce(init).bodyHash === sha256Hex(Buffer.from(init.body)) && Buffer.from(s.record(CHALLENGE).bodyB64, 'base64url').toString('utf8') === init.body;

test('two concurrent first requests retain the existing winner-only `newPurchase`, stored bytes match the signed header and POST body, and a different candidate body refuses `stored_request_mismatch`', async (t) => {
  const { s, client, attempts, onRead } = await sessionClient(t);
  const body = bodyFor(CHALLENGE);
  const winner = client.request(CHALLENGE, body);
  // Both previews come first; the second request's first signing pass waits until the first request's answer is recorded.
  onRead(2, () => winner.catch(() => {}));
  const loser = client.request(CHALLENGE, structuredClone(body));
  await Promise.all([winner, loser]);
  assert.deepEqual(attempts.map((attempt) => attempt.newPurchase), [true, false], 'only the reservation winner is the new purchase');
  assert.equal(s.fetches.length, 2);
  for (const init of s.fetches) assert.ok(sentMatchesStored(s, init), 'the signed header and POST body are the stored bytes');
  const posts = s.fetches.length;
  await assert.rejects(client.request(CHALLENGE, { ...body, scope: { ...body.scope, generatedAt: body.scope.generatedAt + 1 } }), refusal('stored_request_mismatch'));
  assert.equal(s.fetches.length, posts);
});

test('two concurrent first requests whose bodies are canonically equal but serialized with different bytes both sign before either reserves; the winner reserves and is the only `newPurchase`; the loser gets `{conflict:true}`, re-signs once over the winner\'s exact stored bytes through the real signed-header and POST path, and the header hash equals the POST body hash; a forced second conflict refuses `stored_request_mismatch` with no POST; letting the loser send its own first signature fails', async (t) => {
  const { s, client, attempts, onRead } = await sessionClient(t);
  const body = bodyFor(CHALLENGE), reordered = Object.fromEntries(Object.entries(body).reverse());
  assert.notEqual(JSON.stringify(reordered), JSON.stringify(body));
  const winner = client.request(CHALLENGE, body);
  onRead(2, () => winner.catch(() => {}));
  await Promise.all([winner, client.request(CHALLENGE, reordered)]);
  assert.deepEqual(attempts.map((attempt) => attempt.newPurchase), [true, false]);
  assert.deepEqual(s.fetches.map((init) => init.body), [JSON.stringify(body), JSON.stringify(body)], 'the loser sent the winner\'s exact bytes, never its own');
  for (const init of s.fetches) assert.ok(sentMatchesStored(s, init));

  // A second conflict: another route's attempt moves the row on while the loser re-signs.
  const forced = await sessionClient(t);
  const first = forced.client.request(CHALLENGE, body);
  forced.onRead(2, () => first.catch(() => {}));
  const reserve = forced.requestRecords.reserve;
  let conflicts = 0;
  forced.requestRecords.reserve = (...args) => {
    const reserved = reserve(...args);
    if (reserved.conflict && ++conflicts === 1) forced.requestRecords.start(PATHS.context, bodyFor(PATHS.context));
    return reserved;
  };
  const results = await Promise.allSettled([first, forced.client.request(CHALLENGE, reordered)]);
  assert.equal(results[0].status, 'fulfilled');
  assert.ok(refusal('stored_request_mismatch')(results[1].reason), String(results[1].reason));
  assert.equal(conflicts, 2, 'the loser met two conflicts');
  assert.equal(forced.s.fetches.length, 1, 'the loser sent nothing');
});

test('the reservation loser\'s second signing pass is guarded as a new purchase: with the Listing window ending while the final authority read of that pass is held, the loser refuses `listing_unsupported` with zero key calls on that pass, zero POSTs and no refetch, and the winner\'s request is unaffected; passing `newPurchase:false` on the loser\'s pass fails', async (t) => {
  const { s, client, onRead, requestRecords } = await sessionClient(t);
  const body = bodyFor(CHALLENGE);
  const winner = client.request(CHALLENGE, body);
  onRead(2, () => winner.catch(() => {}));
  // From the loser's conflict on, the Listing window ends now; the final authority read (buyer and seller) of the loser's second
  // pass then moves the clock on.
  let armed = false;
  const reserve = requestRecords.reserve;
  requestRecords.reserve = (...args) => {
    const reserved = reserve(...args);
    if (reserved.conflict) { s.w.state.listingExpiresAt = s.w.state.time; armed = true; }
    return reserved;
  };
  s.w.state.gate = async (scope) => { if (armed && scope.participants.length === 2) { armed = false; s.w.state.time += 1; } };
  const signsBefore = s.w.state.signs.length;
  const results = await Promise.allSettled([winner, client.request(CHALLENGE, structuredClone(body))]);
  assert.equal(results[0].status, 'fulfilled', 'the winner\'s request is unaffected');
  assert.ok(refusal('listing_unsupported')(results[1].reason), String(results[1].reason));
  assert.equal(s.w.state.signs.length - signsBefore, 2, 'the winner and the loser\'s first pass signed; the guarded second pass did not');
  assert.equal(s.fetches.length, 1);
  assert.equal(s.p.discovery.reads.length, 1, 'no refetch');
});

// ------------------------------------------------------------------------------------------ the connection at the key call

const CHANGED_CONNECTION = 'TEST-changed-connection';
const requestRows = (s) => JSON.stringify(s.p.get().state.protocol.sellerRequests ?? null);
const dispatchHistory = async (s) => JSON.stringify(await s.w.requests.records());
const stepNames = (steps) => steps.map(({ step }) => step);

// Watches each signing pass that reaches the route signer inside the real effect boundary's transient signer. The boundary's clock
// is `clock` (controlledClock: its timers never fire). Once the boundary's earlier read timers are cleared, its sign budget's timer
// is the only live one, and under it the route signer reads the connection for its own check, then the proof guard for its final
// one. `changeAt(n)` changes the actor connection once, on the n-th such pass from then on, at the purchase-clock read that
// follows the route signer's check (its delegation expiry check), so after that check and before the guard's. `steps` records
// `{step, timer, connectionId}` for each 'route-local' and 'guard-local' read and the 'changed' step; `reset()` restores the connection.
function connectionProbe(s, clock) {
  const { admission, local, state } = s.w, read = admission.currentLocal, original = local.connectionId;
  const readsUnder = new Map();
  let routeChecks = 0, target = 0, armed = false, time = state.time;
  const probe = { steps: [], changeAt: (n) => { target = routeChecks + n; }, reset: () => { local.connectionId = original; }, original };
  admission.currentLocal = () => {
    const value = read();
    if (clock.timers.size === 1) {
      const [timer] = clock.timers.keys(), n = (readsUnder.get(timer) ?? 0) + 1;
      readsUnder.set(timer, n);
      if (n === 1) armed = ++routeChecks === target;
      probe.steps.push({ step: n === 1 ? 'route-local' : 'guard-local', timer, connectionId: value.connectionId });
    }
    return value;
  };
  Object.defineProperty(state, 'time', { configurable: true, enumerable: true, set(value) { time = value; }, get() {
    if (armed) { armed = false; local.connectionId = CHANGED_CONNECTION; probe.steps.push({ step: 'changed' }); }
    return time;
  } });
  return probe;
}

// Records each refusal of the real effect boundary's transient signers.
function signerRefusals(t, s) {
  const boundary = s.w.options.effectBoundary, { signerFor } = boundary, refusals = [];
  boundary.signerFor = (operation, inner, options) => {
    const signer = signerFor(operation, inner, options);
    return { ...signer, sign: (bytes) => signer.sign(bytes).catch((error) => { refusals.push(error); throw error; }) };
  };
  t.after(() => { boundary.signerFor = signerFor; });
  return refusals;
}

// Records each transient signer's refusals and the exact envelope signing bytes every signing pass hands it.
function signingProbe(t, s) {
  const boundary = s.w.options.effectBoundary, { signerFor } = boundary, refusals = [], signed = [];
  boundary.signerFor = (operation, inner, options) => {
    const signer = signerFor(operation, inner, options);
    return { ...signer, sign: (bytes) => { signed.push(Buffer.from(bytes)); return signer.sign(bytes).catch((error) => { refusals.push(error); throw error; }); } };
  };
  t.after(() => { boundary.signerFor = signerFor; });
  return { refusals, signed };
}
// The request hash an envelope's signing bytes carry: the wire signs its canonical payload after the request body's hash.
const signedBodyHash = (bytes) => JSON.parse(Buffer.from(bytes).toString('utf8').slice(wire.DACS_SELLER_HTTP_DOMAINS.request.length)).bodyHash;
// The exact payment request body the protocol builds for a recheck, in its own member order.
const paymentRequestBody = (s) => {
  const operation = s.p.get();
  return { jobId: operation.terms.protocol.jobId, txHash: PAYMENT_RECHECK.reportedTxHash,
    payerPayingKey: claimForAddress(operation.terms.buyer.wallet), nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE };
};

// Holds the effect boundary's first authority read inside the transient signer: the first connection-only read under a live
// boundary timer after the wire's final authority read (which names buyer and seller). `reached` resolves with that read's timer.
function holdSignerAuthorityRead(s, clock) {
  let reached, release, afterWire = false, done = false;
  const held = { reached: new Promise((resolve) => { reached = resolve; }), release: () => release() };
  s.w.state.gate = async (scope) => {
    if (scope.participants.length === 2) { afterWire = true; return; }
    if (!afterWire || done || scope.participants.length !== 0 || clock.timers.size !== 1) return;
    done = true;
    const wait = new Promise((resolve) => { release = resolve; });
    reached([...clock.timers.keys()][0]);
    await wait;
  };
  return held;
}

// A committed payment request sent once more through the stored world's real effect boundary, whose clock is controlled.
async function committedPayment(t) {
  const clock = controlledClock(), flow = await sellerFlow(t, 'payment', undefined, { effectClock: clock }), { s } = flow;
  return { clock, flow, s, refusals: signerRefusals(t, s), probe: connectionProbe(s, clock), send: () => settledRequest(flow.rebuild().recheck(s.p.get(), PAYMENT_RECHECK)) };
}

test('a committed request whose local binding changes after the effect boundary gate refuses before the key and POST without changing its request record or dispatch history', async (t) => {
  const { s, clock, refusals, probe, send } = await committedPayment(t);
  const before = { rows: requestRows(s), history: await dispatchHistory(s), counts: committedCounts(s) };
  assert.equal(clock.timers.size, 0);
  const hold = holdSignerAuthorityRead(s, clock);
  probe.changeAt(1);
  const outcome = send();
  // The transient signer's authority read is held and released with the connection unchanged.
  const heldTimer = await Promise.race([hold.reached, outcome.then(() => undefined)]);
  assert.ok(heldTimer !== undefined, 'the effect boundary\'s authority read inside the transient signer was entered');
  probe.steps.push({ step: 'authority-held', timer: heldTimer });
  hold.release();
  await outcome;
  assert.deepEqual(countsSince(s, before.counts), { reads: 1, keyCalls: 0, posts: 0 });
  assert.deepEqual(stepNames(probe.steps), ['authority-held', 'route-local', 'changed', 'guard-local'], 'one route check, then the change, then one proof guard read');
  const [, route, , guard] = probe.steps;
  assert.ok(route.timer > heldTimer, 'the route signer ran under the sign budget timer set after the held read');
  assert.equal(guard.timer, route.timer, 'the sign budget timer stays armed until the guard reads the connection');
  assert.deepEqual([route.connectionId, guard.connectionId], [probe.original, CHANGED_CONNECTION]);
  assert.ok(refusals.length === 1 && refusals[0].code === 'tp1_local_binding_changed', String(refusals));
  assert.deepEqual({ rows: requestRows(s), history: await dispatchHistory(s) }, { rows: before.rows, history: before.history }, 'the request record and dispatch history are byte-identical');
});

test('a binding refusal preserves the proof expiry budget and the next committed request still uses the same stored body', async (t) => {
  const { s, flow, refusals, probe, send } = await committedPayment(t);
  const stored = s.record(PATHS.payments), atStart = committedCounts(s);
  // A binding refusal takes no refetch.
  probe.changeAt(1);
  await send();
  assert.ok(refusal('tp1_local_binding_changed')(refusals.at(-1)), String(refusals.at(-1)));
  assert.equal(countsSince(s, atStart).reads, 1, 'one proof acquisition and no refetch');
  // With the connection restored, the proof expires while the signing pass's receipt read is held; the one refetch's pass then
  // meets the change after its route check.
  probe.reset();
  const before = { rows: requestRows(s), history: await dispatchHistory(s), counts: committedCounts(s) }, from = probe.steps.length;
  s.w.state.discoveryAge = HELD_READ_AGE;
  watchNodeReads(flow.node, expireAtBlockReads(s, [2]));
  probe.changeAt(2);
  await send();
  assert.deepEqual(countsSince(s, before.counts), { reads: 2, keyCalls: 0, posts: 0 }, 'one refetch, and no key call or POST on the refreshed pass');
  assert.ok(refusal('tp1_local_binding_changed')(refusals.at(-1)), String(refusals.at(-1)));
  assert.deepEqual(stepNames(probe.steps.slice(from)), ['route-local', 'route-local', 'changed', 'guard-local'], 'the expired pass stopped at its guard\'s proof check; the refreshed pass met the change');
  assert.deepEqual({ rows: requestRows(s), history: await dispatchHistory(s) }, { rows: before.rows, history: before.history });
  // The next request signs and sends the stored body once.
  probe.reset();
  s.w.state.discoveryAge = 0;
  const atRetry = committedCounts(s);
  await send();
  assert.deepEqual(countsSince(s, atRetry), { reads: 1, keyCalls: 1, posts: 1 });
  const record = s.record(PATHS.payments);
  assert.equal(s.fetches.at(-1).body, Buffer.from(record.bodyB64, 'base64url').toString('utf8'), 'the POST body is the stored body');
  assert.equal(record.bodyB64, stored.bodyB64, 'the stored body is unchanged');
  assert.equal(record.attempts, stored.attempts + 1, 'only the signed request wrote an attempt');
});

test('a committed request whose local binding changes during the real effect boundary authority hold makes no key call or POST', async (t) => {
  const { s, clock, refusals, send } = await committedPayment(t);
  const before = { rows: requestRows(s), history: await dispatchHistory(s), counts: committedCounts(s) };
  const hold = holdSignerAuthorityRead(s, clock);
  const outcome = send();
  const heldTimer = await Promise.race([hold.reached, outcome.then(() => undefined)]);
  assert.ok(heldTimer !== undefined, 'the effect boundary\'s authority read inside the transient signer was entered');
  s.w.local.connectionId = CHANGED_CONNECTION;
  hold.release();
  await outcome;
  assert.ok(refusals.length === 1 && refusal('tp1_local_binding_changed')(refusals[0]), String(refusals));
  assert.deepEqual(countsSince(s, before.counts), { reads: 1, keyCalls: 0, posts: 0 });
  assert.deepEqual({ rows: requestRows(s), history: await dispatchHistory(s) }, { rows: before.rows, history: before.history });
});

test('a committed reservation loser whose binding changes after its route check re-signs the winning same-body reservation\'s exact bytes and refuses before its re-sign key call', async (t) => {
  const clock = controlledClock(), seen = {};
  await sellerFlow(t, 'payment', async (s) => {
    const { refusals, signed } = signingProbe(t, s), probe = connectionProbe(s, clock);
    // The protocol's own first payment request body, and the same JSON value serialized with another member order, as
    // another caller's identical request can be. The tested request previews before either reservation is written.
    const body = paymentRequestBody(s), reordered = Object.fromEntries(Object.entries(body).reverse());
    assert.notEqual(JSON.stringify(reordered), JSON.stringify(body), 'the two reservations serialize one body differently');
    // The changed connection lands on the second signing pass, the loser's re-sign, after that pass's own route check.
    probe.changeAt(2);
    let reserved = false;
    s.w.state.gate = async (scope) => {
      if (reserved || scope.participants.length !== 2) return;
      reserved = true;
      // A competing request reserves the same body first: the tested request's later reservation meets this winner.
      const winner = competingReservation(s, PATHS.payments, reordered);
      assert.equal(winner.text, JSON.stringify(reordered), 'the competing reservation stored its own serialization');
    };
    Object.assign(seen, { s, refusals, signed, probe, body, reordered, before: committedCounts(s), history: await dispatchHistory(s) });
  }, { effectClock: clock });
  const { s, refusals, signed, probe, body, reordered, before, history } = seen;
  const winner = Buffer.from(s.record(PATHS.payments).bodyB64, 'base64url').toString('utf8');
  assert.equal(winner, JSON.stringify(reordered), 'the winner stored its own serialization of the same body');
  assert.equal(s.record(PATHS.payments).attempts, 1, 'only the winning reservation wrote an attempt');
  const { keyCalls, posts } = countsSince(s, before);
  assert.deepEqual({ keyCalls, posts }, { keyCalls: 1, posts: 0 }, 'only the first pass signed, and the refused re-sign posted nothing');
  assert.deepEqual(stepNames(probe.steps), ['route-local', 'guard-local', 'route-local', 'changed', 'guard-local'], 'the loser\'s re-sign pass made its own route check and guard read');
  assert.ok(refusals.length === 1 && refusal('tp1_local_binding_changed')(refusals[0]), String(refusals));
  assert.equal(signed.length, 2, 'the first pass and the re-sign pass reached the signer');
  assert.equal(signedBodyHash(signed[0]), sha256Hex(Buffer.from(JSON.stringify(body))), 'the first pass signed the tested request\'s own serialization');
  assert.equal(signedBodyHash(signed[1]), sha256Hex(Buffer.from(winner)), 'the re-sign pass signed the winner\'s exact stored bytes');
  assert.equal(await dispatchHistory(s), history, 'the transient signing passes left no dispatch record');
});

test('a new-purchase proof session whose binding changes after the route check refuses before its key call', async (t) => {
  // The service's own seller client of an uncommitted purchase sends its proposal. Separately, after a permitted proof refresh:
  // the first pass's proof expires at its effect boundary's first stop check.
  for (const refreshed of [false, true]) {
    const clock = controlledClock(), seen = {};
    await sellerFlow(t, 'route', (s, state) => {
      // The probe is in place before the service builds the seller client's authentication.
      const refusals = signerRefusals(t, s), probe = connectionProbe(s, clock);
      s.w.state.discoveryAge = refreshed ? SHORT_LIVED_AGE : 0;
      let expire = refreshed;
      s.w.requests.control.onStop = () => { if (expire) { expire = false; s.w.state.time += EXPIRY_STEP; } };
      state.exchange = async ({ seller }) => {
        const before = { rows: requestRows(s), history: await dispatchHistory(s), counts: routeCounts(s) }, from = probe.steps.length;
        probe.changeAt(refreshed ? 2 : 1);
        const outcome = await settledRequest(seller.propose(bodyFor(PATHS.proposals)));
        Object.assign(seen, { s, before, outcome, refusals, steps: stepNames(probe.steps.slice(from)), counts: routeCounts(s), rows: requestRows(s), history: await dispatchHistory(s) });
        return { disposition: 'indeterminate', stage: 'proposal', reason: 'TEST-routes' };
      };
    }, { effectClock: clock });
    const label = `refreshed: ${refreshed}`;
    assert.deepEqual({ keyCalls: seen.counts.keyCalls - seen.before.counts.keyCalls, posts: seen.counts.posts - seen.before.counts.posts }, { keyCalls: 0, posts: 0 }, label);
    assert.deepEqual(seen.steps, refreshed ? ['route-local', 'route-local', 'changed', 'guard-local'] : ['route-local', 'changed', 'guard-local'], `each pass made its own route check (${label})`);
    assert.ok(seen.outcome.error, label);
    assert.ok(refusal('tp1_local_binding_changed')(seen.refusals.at(-1)), String(seen.refusals.at(-1)));
    assert.equal(seen.counts.reads - seen.before.counts.reads, refreshed ? 2 : 1, `one discovery read, and one refetch after the expiry (${label})`);
    assert.deepEqual({ rows: seen.rows, history: seen.history }, { rows: seen.before.rows, history: seen.before.history }, label);
  }
});
