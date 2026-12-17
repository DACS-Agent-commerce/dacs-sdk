// The signing validity guard of a discovery proof session: the guard right before a key call refuses a proof or Listing window
// that ended during the signing pass's awaited reads. The tests drive the real wire authentication and request records over a
// real discovery proof session.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import * as wire from '@kynesyslabs/dacs/wire';
import { PATHS, bodyFor, nonce, storedWorld } from './helpers/stored-request-fixture.mjs';
import { request, startWorld, world } from './helpers/wire-client-fixture.mjs';

const { obtainEndpointProof } = await import('../src/dacs/endpoint-proof.mjs');
const { createListingEligibilityReader } = await import('../src/dacs/listing-eligibility-reader.mjs');
const root = await import('../src/index.mjs');

const FIXED_TEXT = Object.freeze({ kind: 'fixed-text' });
const refusal = (expected) => (error) => [error, error?.cause].some((value) => value?.code === expected);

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
