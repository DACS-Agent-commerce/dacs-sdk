// The seller's own endpoint proof (seller-endpoint-proof.mjs): read from the discovery document the host serves, verified by the
// wire against the host's Listing, and the only way a delegated internal request is signed. The installed legs run on a real
// delegated host over HTTP. The signing, refresh and Listing-window legs run on a real wire context over a durable agent that holds
// a finalized commitment, with the real custody handle behind a recording spy. The context commands (seller-delegated-context.mjs)
// run on the installed host too, with the Base context routes seen through recording wrappers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { canonicalize, contentHash, identityBundleHash, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_DISCOVERY_FORMAT, DACS_SELLER_HTTP_DOMAINS, DACS_SELLER_HTTP_PATHS, DACS_SELLER_HTTP_V1, TP1_CAPABILITIES, openWireEnvelope,
  signDiscoveryDocument } from '@kynesyslabs/dacs/wire';
import { createBootstrapScopes } from '../src/dacs/bootstrap-scope.mjs';
import { listingPin } from '../src/dacs/purchase-protocol.mjs';
import { createDelegatedCommand } from '../src/dacs/seller-delegated-command.mjs';
import { createSellerEndpointProof } from '../src/dacs/seller-endpoint-proof.mjs';
import { sellerContextScopeHash } from '../src/dacs/seller-transport-auth.mjs';
import { createSellerTransportStore } from './helpers/bound-transport-store.mjs';
import { commandOf, commandRows, commandWorld, contextCommand, contextWorld, derivedOf, holdThroughOrdinaryHost, mint, peerVerifies, refused, restart, send,
  sentAnswer } from './helpers/delegated-command-world.mjs';
import { custodyWorld, jobOf, privateDirectory, requestFor, withDatabase } from './helpers/delegated-custody-fixture.mjs';
import { EXPORT_CLASSIFICATION, RETURNED_CLASSIFICATION } from './helpers/kit-guard-classification.mjs';
import { NOW, buyer, seller } from './helpers/protocol-fixture.mjs';
import { authorityReader } from './helpers/wire-authority-fixture.mjs';
import { wireContinuationFixture, wireRouteFixture } from './helpers/wire-continuation-fixture.mjs';

const { state: STATE, proposals: PROPOSALS, commitments: COMMITMENTS, payments: PAYMENTS, bundleRequest: BUNDLE_REQUEST,
  bundleCountersignature: COUNTERSIGNATURE, contextChallenge: CHALLENGE, context: CONTEXT } = DACS_SELLER_HTTP_PATHS;
const UNAVAILABLE = 'seller_endpoint_proof_unavailable';
const UNAVAILABLE_MESSAGE = 'The seller\'s endpoint proof is not available.';
const DOCUMENT_LIFETIME_MS = 300_000;
const REUSE_MARGIN_MS = 30_000;
const READ_TIMEOUT_MS = 10_000;
const SESSION_MS = 600_000;
const OTHER_ENDPOINT = 'https://other-seller.example.invalid';

/** The seller's discovery document at `wire.now()`, for the Listing `own` names, with `change` applied, signed by the seller key. */
const documentFor = (wire, own, change = {}) => {
  const issuedAt = wire.now();
  const payload = { format: DACS_SELLER_DISCOVERY_FORMAT, profile: wire.binding.profile, seller: seller.claim, publicEndpoint: own.publicEndpoint,
    transport: [DACS_SELLER_HTTP_V1], listings: [own.listingPin], capabilities: TP1_CAPABILITIES, ready: true, issuedAt, expiresAt: issuedAt + DOCUMENT_LIFETIME_MS, ...change };
  return signDiscoveryDocument(payload, { claim: seller.claim, sign: seller.signBytes }, wire.binding, wire.local());
};
const ownOf = (listing) => ({ publicEndpoint: listing.seller.publicEndpoint, listingPin: listingPin(listing) });
const otherListingOf = (own) => ({ listings: [{ ...own.listingPin, version: own.listingPin.version + 1 }] });
const expiredAt = (wire) => ({ issuedAt: wire.now() - DOCUMENT_LIFETIME_MS - 1000, expiresAt: wire.now() - 1000 });
/** Asserts that `promise` rejects with the proof refusal whose cause carries `causeCode`. */
const refusedProof = (promise, causeCode, leg) => assert.rejects(promise, (error) => {
  assert.deepEqual([error.code, error.status, error.cause?.code], [UNAVAILABLE, 503, causeCode], leg);
  return true;
});

/**
 * A wire world over a durable agent that committed job `jobId` against a Listing ending at `notAfter` (a week after NOW by default),
 * with a custody session for that job. `reads` counts the proof's discovery reads (`fault`, while set, answers in place of the seller's
 * own document; `first` keeps the first bytes read; `served` reads the document the wire fixture signed for the Listing's endpoint,
 * `buyerWire.document`, instead of one signed here), `calls` records each `signDelegatedRequest` input and `signatures` counts those
 * that signed. `proof()` builds a maker over the current wire; `restart()` reopens the agent and builds a new wire.
 */
async function wireWorld(t, { notAfter, served = false } = {}) {
  const retained = await wireContinuationFixture(t, { notAfter });
  const { listing } = retained, own = ownOf(listing), jobId = retained.agreement.jobId;
  const custody = await custodyWorld(t, { listingPin: own.listingPin });
  const now = () => custody.clock.time;
  const store = createSellerTransportStore({ path: join(privateDirectory(t), 'peer.sqlite'), now });
  t.after(() => store.close());
  const agent = { listingPin: own.listingPin, transportAgreementOf: (id) => retained.agent().transportAgreementOf(id),
    continuationEvidenceOf: (id) => retained.agent().continuationEvidenceOf(id) };
  const makeWire = (options = {}) => wireRouteFixture(t, { agent, listing, buyer: { claim: buyer.claim, sign: buyer.signBytes }, seller: { claim: seller.claim, sign: seller.signBytes },
    store, now, readCommitmentReceipt: retained.readCommitmentReceipt, ...options });
  const w = { retained, listing, own, jobId, custody, now, reads: { count: 0, fault: null, first: null }, calls: [], signatures: 0, ...await makeWire() };
  const readDiscovery = async () => {
    w.reads.count++;
    const bytes = w.reads.fault !== null ? await w.reads.fault() : served ? w.buyerWire.document : await documentFor(w.wire, own);
    w.reads.first ??= bytes;
    return bytes;
  };
  const handle = { signDelegatedRequest: (input) => {
    w.calls.push(input);
    const signed = custody.custody.internals.signDelegatedRequest(input);
    w.signatures++;
    return signed;
  } };
  const { claim } = custody.custody.sessions.begin({ jobId, buyer: buyer.claim, listingPin: own.listingPin, expiresAt: NOW + SESSION_MS });
  const payload = { version: '1', kind: 'seller-session-delegation', buyer: buyer.claim, seller: seller.claim, sessionPublicKey: claim.split(':').at(-1),
    listingPin: own.listingPin, jobId, notBefore: NOW - 1000, expiresAt: NOW + SESSION_MS, profile: w.wire.binding.profile };
  const delegation = { payload, signature: buyer.signBytes(Buffer.from(DACS_SELLER_HTTP_DOMAINS.delegation + canonicalize(payload), 'utf8')).toString('base64url') };
  const agreementHash = contentHash(retained.agent().transportAgreementOf(jobId));
  return Object.assign(w, {
    wireWith: makeWire, delegation, agreementHash, hostLease: custody.custody.hostLease, session: () => custody.custody.sessions.state(jobId),
    proofOptions: () => ({ wire: w.wire, listing, publicEndpoint: own.publicEndpoint, readDiscovery, handle, hostLease: custody.custody.hostLease }),
    proof: () => createSellerEndpointProof(w.proofOptions()),
    restart: async () => { await retained.reopen(); Object.assign(w, await makeWire()); },
    call: (path, other = {}) => ({ path, jobId, agreementHash, buyer: buyer.claim, ...other }),
    request: (path, other = {}) => requestFor({ jobId, listingPin: own.listingPin }, now() + 20_000, { path, agreementHash, profile: w.wire.binding.profile, ...other }),
  });
}
// Signs `path`'s request of the world's job through `maker`'s signEnvelope.
const createdSign = (w, path, { maker, request = w.request(path) } = {}) => maker.signEnvelope({ request, delegation: w.delegation, session: w.session(), retry: false });
/** Opens `header` as the seller's wire opens a delegated request; rejects otherwise. */
const opened = (w, header) => openWireEnvelope(header, 'request', { binding: w.wire.binding, local: w.wire.local(), purchaseProfile: w.wire.binding.profile, requireDelegation: true });

test('the endpoint proof signs only through the delegated key\'s guarded signature, and reads its proof through the closed discovery role', () => {
  const row = RETURNED_CLASSIFICATION['src/dacs/seller-endpoint-proof.mjs#createSellerEndpointProof'];
  assert.deepEqual(row, { role: ['current'], effect: { signEnvelope: ['sellerDelegatedKey.sign'] }, pure: [] });
  assert.deepEqual(row.effect.signEnvelope, RETURNED_CLASSIFICATION['src/dacs/seller-delegated-keys.mjs#sellerDelegatedKeyInternals'].effect.signDelegatedRequest,
    'the same guard entry the custody handle\'s signer reaches');
  assert.deepEqual(EXPORT_CLASSIFICATION['src/dacs/seller-endpoint-proof.mjs'], { effect: {}, pure: ['createSellerEndpointProof'] });
});

test('a delegated request is signed only under the seller\'s own current endpoint proof', async (t) => {
  await t.test('installed: every unreadable or foreign document refuses before any row, signature or Base call, and the host\'s own passes', async (t) => {
    const w = await commandWorld(t);
    const s = await mint(w);
    const wire = w.seen.proofOptions.wire, own = ownOf(w.listing);
    const legs = [
      ['a read that throws', () => { throw new Error('TEST discovery read failed'); }],
      ['bytes that are not JSON', async () => Buffer.from('TEST not a document', 'utf8')],
      ['a document for another origin', () => documentFor(wire, own, { publicEndpoint: OTHER_ENDPOINT })],
      ['a document for another Listing', () => documentFor(wire, own, otherListingOf(own))],
      ['an expired document', () => documentFor(wire, own, expiredAt(wire))],
    ];
    for (const [n, [leg, reader]] of legs.entries()) {
      w.reset();
      w.faults.reader = reader;
      const answer = await send(w, commandOf(s, { requestId: `TEST-proof-${n}` }));
      refused(answer, 503, UNAVAILABLE, leg);
      assert.equal(answer.json.message, UNAVAILABLE_MESSAGE, leg);
      assert.deepEqual([w.spy.reads, commandRows(w).length, w.spy.signer.length, w.spy.dispatches, w.spy.answerSigns], [1, 0, 0, 0, 0], leg);
    }
    w.reset();
    w.faults.reader = null;
    refused(await send(w, commandOf(s, { requestId: 'TEST-proof-control' })), 404, 'peer_unknown_job', 'the host\'s own document');
    assert.deepEqual([w.spy.reads, commandRows(w).map((row) => row.state), w.spy.signer.length, w.spy.dispatches], [1, ['prepared'], 0, 0]);
  });

  await t.test('real wire: a valid proof signs one envelope the wire opens, through the real handle under the host lease', async (t) => {
    const w = await wireWorld(t);
    const maker = w.proof(), request = w.request(STATE);
    const { header, envelope } = await createdSign(w, STATE, { maker, request });
    await opened(w, header);
    assert.deepEqual(envelope.payload, request);
    assert.equal(w.calls.length, 1);
    const [call] = w.calls;
    assert.deepEqual([call.jobId, call.generation, call.request, w.signatures], [w.jobId, w.session().generation, request, 1]);
    assert.equal(call.lease, w.hostLease, 'the lease the maker was built with, by identity');
  });

  await t.test('real wire: a refused proof never reaches the handle, and a lease revoked after the proof signs nothing', async (t) => {
    const w = await wireWorld(t);
    const maker = w.proof();
    w.reads.fault = () => documentFor(w.wire, w.own, expiredAt(w.wire));
    await refusedProof(createdSign(w, STATE, { maker }), 'discovery_expired', 'an expired document');
    w.reads.fault = () => documentFor(w.wire, w.own, otherListingOf(w.own));
    await refusedProof(createdSign(w, STATE, { maker }), 'discovery_listing_missing', 'a document for another Listing');
    assert.equal(w.calls.length, 0);
    w.reads.fault = null;
    await maker.current(w.call(STATE));
    w.custody.stop(true);
    await assert.rejects(createdSign(w, STATE, { maker }), { code: 'seller_stopped' });
    assert.deepEqual([w.calls.length, w.signatures], [1, 0]);
  });

  await t.test('real wire: a read past its deadline refuses with the timeout as its cause and signs nothing', async (t) => {
    const w = await wireWorld(t);
    const maker = w.proof();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    w.reads.fault = () => new Promise(() => {});
    const timedOut = createdSign(w, STATE, { maker });
    await Promise.resolve();
    t.mock.timers.tick(READ_TIMEOUT_MS);
    await assert.rejects(timedOut, (error) => error.code === UNAVAILABLE && error.cause?.name === 'TimeoutError');
    assert.deepEqual([w.reads.count, w.calls.length], [1, 0]);
  });

  await t.test('real wire: a request changed after the wire copied it is refused before the handle signs anything', async (t) => {
    const w = await wireWorld(t);
    const request = w.request(STATE), reader = authorityReader();
    let armed = false;
    Object.assign(w, await w.wireWith({ readAuthority: (scope) => {
      if (armed && scope.sessionId === w.jobId) { armed = false; request.nonce = 'TVVUQVRFRF9OT05DRV8xNg'; }
      return reader(scope);
    } }));
    const maker = w.proof();
    armed = true;
    await assert.rejects(createdSign(w, STATE, { maker, request }), { name: 'TypeError' });
    assert.equal(request.nonce, 'TVVUQVRFRF9OT05DRV8xNg', 'the request was changed while the wire held it');
    assert.deepEqual([w.calls.length, w.signatures], [0, 0]);
  });

  await t.test('construction refuses a missing input, a bad handle or lease and an unsupported Listing, before any read or signature', async (t) => {
    const w = await wireWorld(t);
    const options = w.proofOptions();
    const without = (member) => Object.fromEntries(Object.entries(options).filter(([name]) => name !== member));
    const unsupported = { ...w.listing, pricing: { ...w.listing.pricing, kind: 'negotiable' } };
    const legs = [['no wire', without('wire')], ['no Listing', without('listing')], ['no public endpoint', without('publicEndpoint')],
      ['no discovery source', without('readDiscovery')], ['no handle', without('handle')], ['a handle without a signer', { ...options, handle: {} }],
      ['no host lease', without('hostLease')], ['a host lease that is not an object', { ...options, hostLease: 'lease' }],
      ['a Listing the seller cannot sell', { ...options, listing: unsupported }]];
    for (const [leg, bad] of legs) assert.throws(() => createSellerEndpointProof(bad), TypeError, leg);
    assert.throws(() => createSellerEndpointProof(), TypeError, 'no options');
    assert.deepEqual([w.reads.count, w.calls.length], [0, 0]);
  });

  await t.test('installed: the command path refuses to be built without the Listing or the endpoint proof', async (t) => {
    const w = await commandWorld(t);
    const options = w.seen.options;
    const { endpointProof, listing, ...rest } = options;
    assert.equal(typeof createDelegatedCommand(options).command, 'function');
    for (const [leg, bad] of [['no Listing', rest], ['no endpoint proof', { ...rest, listing }], ['an endpoint proof without a signer', { ...rest, listing, endpointProof: { current: endpointProof.current } }]]) {
      assert.throws(() => createDelegatedCommand(bad), TypeError, leg);
    }
  });

  await t.test('real wire: the delegation\'s scope is open for the signature alone, not for the discovery read', async (t) => {
    const w = await wireWorld(t);
    const events = [];
    const bootstrap = { enter: (header) => { events.push(['enter', canonicalize(JSON.parse(Buffer.from(header, 'base64url').toString('utf8')).delegation) === canonicalize(w.delegation)]); return { end: () => events.push('end') }; } };
    const { handle } = w.proofOptions();
    const signing = { signDelegatedRequest: (input) => { events.push('sign'); return handle.signDelegatedRequest(input); } };
    w.reads.fault = async () => { events.push('read'); return documentFor(w.wire, w.own); };
    const maker = createSellerEndpointProof({ ...w.proofOptions(), wire: { ...w.wire, bootstrap }, handle: signing });
    await opened(w, (await createdSign(w, STATE, { maker })).header);
    assert.deepEqual(events, ['read', ['enter', true], 'sign', 'end']);
  });

  await t.test('real wire: the scope is the buyer\'s own signed delegation for this seller and Listing on a job that is not revoked, and ends with the signature', async (t) => {
    const w = await wireWorld(t);
    const { handle } = w.proofOptions();
    let state = 'held';
    const scopes = createBootstrapScopes({ sellerClaim: seller.claim, listingPin: w.own.listingPin, retainedJob: () => ({ state }), maxConcurrent: 4 });
    const inside = [];
    const signing = { signDelegatedRequest: (input) => { inside.push(scopes.current(w.jobId)); return handle.signDelegatedRequest(input); } };
    const maker = createSellerEndpointProof({ ...w.proofOptions(), wire: { ...w.wire, bootstrap: scopes }, handle: signing });
    const delegate = (payload, signer = buyer) => ({ payload, signature: signer.signBytes(Buffer.from(DACS_SELLER_HTTP_DOMAINS.delegation + canonicalize(payload), 'utf8')).toString('base64url') });
    const signWith = (delegation) => maker.signEnvelope({ request: w.request(STATE), delegation, session: w.session(), retry: false });
    const scopeFor = { jobId: w.jobId, buyer: buyer.claim, seller: seller.claim, listingPin: w.own.listingPin };

    await signWith(w.delegation);
    assert.deepEqual(inside, [scopeFor], 'the buyer\'s signed delegation opens the scope for the signature');
    assert.equal(scopes.current(w.jobId), null, 'and it has ended afterwards');

    inside.length = 0;
    state = 'aborted';
    await signWith(w.delegation);
    assert.deepEqual(inside, [null], 'a job that is aborted opens none');
    state = 'held';

    inside.length = 0;
    const calls = w.calls.length;
    await assert.rejects(signWith(delegate(w.delegation.payload, seller)), { code: 'peer_delegation_signature_invalid', status: 401 });
    assert.deepEqual([inside, w.calls.length], [[], calls], 'a delegation the buyer did not sign signs nothing');
    const otherListing = delegate({ ...w.delegation.payload, listingPin: otherListingOf(w.own).listings[0] });
    await assert.rejects(signWith(otherListing), { code: 'peer_delegation_mismatch' });
    assert.deepEqual([inside, w.calls.length], [[], calls], 'a delegation for another Listing opens no scope and signs nothing');
    assert.equal(scopes.current(w.jobId), null);
  });

  await t.test('installed: the document the host serves verifies as its own endpoint proof, before and after a restart', async (t) => {
    const w = await commandWorld(t);
    const s = await mint(w);
    const call = { path: STATE, jobId: s.jobId, agreementHash: null, buyer: buyer.claim };
    for (const leg of ['before the restart', 'after the restart']) {
      w.reset();
      const proof = await w.seen.proof.current(call);
      assert.deepEqual([proof.payload.publicEndpoint, proof.payload.listings, w.spy.reads], [w.listing.seller.publicEndpoint, [listingPin(w.listing)], 1], leg);
      await restart(w);
    }
  });

  await t.test('installed: a read that never settles refuses after its deadline with no row and no signature, and a late result signs nothing', async (t) => {
    const w = await commandWorld(t);
    const s = await mint(w);
    let release;
    w.reset();
    w.faults.reader = () => new Promise((resolve) => { release = resolve; });
    const answer = await send(w, commandOf(s, { requestId: 'TEST-proof-hang' }));
    refused(answer, 503, UNAVAILABLE, 'a read that never settles');
    assert.equal(answer.json.message, UNAVAILABLE_MESSAGE);
    assert.deepEqual([w.spy.reads, commandRows(w).length, w.spy.signer.length, w.spy.dispatches, w.spy.answerSigns], [1, 0, 0, 0, 0]);
    release(await documentFor(w.seen.proofOptions.wire, ownOf(w.listing)));
    for (let turn = 0; turn < 20; turn++) await new Promise(setImmediate);
    assert.deepEqual([commandRows(w).length, w.spy.signer.length, w.spy.dispatches], [0, 0, 0]);
  });
});

test('the endpoint proof is refreshed once near expiry and shared by concurrent commands', async (t) => {
  await t.test('installed: a signed command reads the proof once, and the next command inside the margin reads nothing', async (t) => {
    const w = await commandWorld(t);
    const s = await mint(w);
    const { request } = await holdThroughOrdinaryHost(w, s);
    for (const [n, reads] of [[1, 1], [2, 0]]) {
      w.reset();
      const answer = await send(w, commandOf(s, { requestId: `TEST-refresh-${n}`, payload: { transportIdentity: request.transportIdentity } }));
      assert.equal(answer.status, 200, answer.text);
      assert.deepEqual([w.spy.reads, w.spy.signer.length], [reads, 1], `command ${n}`);
      assert.equal(w.spy.signer[0], w.lease(), 'the proof signs under the host\'s own lease');
    }
    // Inside the last 30 seconds of the kept proof, two concurrent commands share one refresh.
    const kept = await w.seen.proof.current({ path: STATE, jobId: s.jobId, agreementHash: null, buyer: buyer.claim });
    w.clock.time = kept.payload.expiresAt - REUSE_MARGIN_MS + 1;
    w.reset();
    const answers = await Promise.all([1, 2].map((n) => send(w, commandOf(s, { requestId: `TEST-refresh-shared-${n}`, payload: { transportIdentity: request.transportIdentity } }))));
    assert.deepEqual([answers.map((answer) => answer.status), w.spy.reads, w.spy.signer.length], [[200, 200], 1, 2], answers.map((answer) => answer.text).join());
  });

  await t.test('real wire: one read, reuse inside the margin, one refresh in the last 30 seconds and one for two concurrent calls', async (t) => {
    const w = await wireWorld(t);
    const maker = w.proof(), call = w.call(STATE);
    const first = await maker.current(call);
    assert.equal(await maker.current(call), first);
    assert.equal(w.reads.count, 1);
    w.custody.clock.time = first.payload.expiresAt - REUSE_MARGIN_MS + 1;
    const second = await maker.current(call);
    assert.notEqual(second, first);
    assert.equal(w.reads.count, 2);
    w.custody.clock.time = second.payload.expiresAt - REUSE_MARGIN_MS + 1;
    const [a, b] = await Promise.all([maker.current(call), maker.current(call)]);
    assert.deepEqual([a === b, w.reads.count], [true, 3]);
  });

  await t.test('real wire: a failed read caches nothing', async (t) => {
    const w = await wireWorld(t);
    const maker = w.proof(), call = w.call(STATE);
    w.reads.fault = () => { throw new Error('TEST discovery read failed'); };
    await assert.rejects(maker.current(call), { code: UNAVAILABLE });
    w.reads.fault = null;
    const proof = await maker.current(call);
    assert.deepEqual([proof.payload.publicEndpoint, w.reads.count], [w.own.publicEndpoint, 2]);
  });

  await t.test('real wire: a late result of an older attempt is never installed over the newer proof', async (t) => {
    const w = await wireWorld(t);
    const maker = w.proof(), call = w.call(STATE);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let release;
    w.reads.fault = () => new Promise((resolve) => { release = resolve; });
    const timedOut = maker.current(call);
    await Promise.resolve();
    t.mock.timers.tick(READ_TIMEOUT_MS);
    await assert.rejects(timedOut, { code: UNAVAILABLE });
    w.reads.fault = null;
    const newer = await maker.current(call);
    release(await documentFor(w.wire, w.own));
    for (let turn = 0; turn < 20; turn++) await new Promise(setImmediate);
    assert.equal(await maker.current(call), newer);
    assert.equal(w.reads.count, 2);
  });
});

test('a command whose scope or delegation names an endpoint is refused', async (t) => {
  const w = await commandWorld(t);
  const s = await mint(w);
  const scoped = await send(w, commandOf(s, { requestId: 'TEST-endpoint-scope', scope: { endpoint: w.listing.seller.publicEndpoint } }));
  refused(scoped, 400, 'bad_request', 'a scope with an endpoint');
  const delegation = { ...s.delegation, payload: { ...s.delegation.payload, endpoint: w.listing.seller.publicEndpoint } };
  const delegated = await send(w, commandOf({ ...s, delegation }, { requestId: 'TEST-endpoint-delegation' }));
  refused(delegated, 400, 'bad_request', 'a delegation with an endpoint');
  assert.deepEqual([w.spy.reads, commandRows(w).length, w.spy.signer.length], [0, 0, 0]);
  const withoutKey = Object.fromEntries(Object.entries(s.delegation.payload).filter(([name]) => name !== 'sessionPublicKey'));
  const shapes = {
    'a delegation member beyond payload and signature': { ...s.delegation, endpoint: w.listing.seller.publicEndpoint },
    'a delegation with no signature': { payload: s.delegation.payload },
    'a delegation whose signature is not a string': { ...s.delegation, signature: 7 },
    'a delegation payload with a member missing': { ...s.delegation, payload: withoutKey },
    'a delegation that is not a record': 'TEST delegation',
  };
  for (const [leg, shaped] of Object.entries(shapes)) refused(await send(w, commandOf({ ...s, delegation: shaped }, { requestId: 'TEST-shape' })), 400, 'bad_request', leg);
  assert.deepEqual([w.spy.reads, commandRows(w).length, w.spy.signer.length], [0, 0, 0]);
  withDatabase(w.path, (db) => db.prepare('UPDATE seller_delegated_capabilities SET endpoint = ?').run(OTHER_ENDPOINT));
  refused(await send(w, commandOf(s, { requestId: 'TEST-endpoint-capability' })), 403, 'session_scope_refused', 'a capability for another endpoint');
  assert.deepEqual([w.spy.reads, commandRows(w).length, w.spy.signer.length, w.spy.dispatches], [0, 0, 0, 0]);
});

test('a paid continuation keeps its endpoint proof after the Listing window ends, and a new order does not', async (t) => {
  const w = await wireWorld(t, { notAfter: NOW + 120_000, served: true });
  assert.equal(w.listing.validity.notAfter, NOW + 120_000);
  const otherJob = jobOf(9), newOrder = w.call(PROPOSALS, { jobId: otherJob, agreementHash: sha256Hex('TEST other agreement') });
  let maker = w.proof();
  const verifiedDocument = async (bytes) => {
    const proof = await w.buyerWire.verifyDiscovery(bytes);
    assert.equal(proof.payload.publicEndpoint, w.listing.seller.publicEndpoint);
    return proof;
  };
  // Inside the window: one read, kept; the document is one the buyer's own verifier accepts.
  await maker.current(w.call(PAYMENTS));
  await maker.current(w.call(PAYMENTS));
  assert.equal(w.reads.count, 1);
  assert.equal(w.reads.first, w.buyerWire.document, 'the proof was read from the document the wire fixture signed');
  const keptProof = await verifiedDocument(w.reads.first);
  // Past the window, inside the kept proof's lifetime and margin.
  w.custody.clock.time = NOW + 150_000;
  assert.ok(w.now() > w.listing.validity.notAfter && w.now() < keptProof.payload.expiresAt - REUSE_MARGIN_MS);
  const readsOf = async (work) => { const before = w.reads.count; await work(); return w.reads.count - before; };
  for (const [leg, call] of [['a new order', newOrder], ['a state read', w.call(STATE)], ['the paid job\'s commitment stage', w.call(COMMITMENTS)]]) {
    assert.equal(await readsOf(() => refusedProof(maker.current(call), 'listing_unsupported', leg)), 1, leg);
  }
  await refusedProof(createdSign(w, PROPOSALS, { maker, request: w.request(PROPOSALS, { jobId: otherJob, agreementHash: newOrder.agreementHash }) }), 'listing_unsupported',
    'signing the new order');
  assert.equal(w.calls.length, 0);
  const receipts = w.retained.controls.calls;
  for (const path of [PAYMENTS, BUNDLE_REQUEST, COUNTERSIGNATURE]) {
    assert.equal(await readsOf(async () => assert.equal((await maker.current(w.call(path))).payload.publicEndpoint, w.own.publicEndpoint)), 1, path);
  }
  assert.ok(w.retained.controls.calls >= receipts + 3, 'each paid read asked the receipt reader');
  assert.equal(await readsOf(() => Promise.all([maker.current(w.call(PAYMENTS)), maker.current(w.call(PAYMENTS))])), 2, 'no shared flight past the window');
  await opened(w, (await createdSign(w, PAYMENTS, { maker })).header);
  assert.deepEqual([w.calls.length, w.signatures], [1, 1]);
  // One clean restart: a reopened agent, a new wire and a new maker with nothing kept.
  await w.restart();
  maker = w.proof();
  await verifiedDocument(w.buyerWire.document);
  assert.equal(await readsOf(() => maker.current(w.call(PAYMENTS))), 1);
  assert.equal(w.reads.first === w.buyerWire.document, false, 'the new wire serves its own document');
  await refusedProof(maker.current(newOrder), 'listing_unsupported', 'a new order after the restart');
  await opened(w, (await createdSign(w, PAYMENTS, { maker })).header);
  assert.deepEqual([w.calls.length, w.signatures], [2, 2]);
  // A payment for a job whose agent retains no commitment gets the wire's own refusal, not a proof.
  await refusedProof(maker.current(w.call(PAYMENTS, { jobId: otherJob })), 'continuation_commitment_invalid', 'a payment with no retained commitment');
});

test('the wire fixture signs the seller\'s discovery document for the endpoint it is given, the Listing\'s own by default', async (t) => {
  const w = await wireWorld(t);
  assert.equal(w.buyerWire.endpointProof.payload.publicEndpoint, w.own.publicEndpoint);
  const other = await w.wireWith({ publicEndpoint: OTHER_ENDPOINT });
  assert.equal(other.buyerWire.endpointProof.payload.publicEndpoint, OTHER_ENDPOINT);
});

// The job's context admission record and every capability row, read through a separate connection.
const admissionOf = (w, jobId) => withDatabase(w.path, (db) => JSON.parse(db.prepare('SELECT record FROM kit_context_admissions WHERE jobId = ?').get(jobId).record));
const capabilityRows = (w) => withDatabase(w.path, (db) => db.prepare('SELECT capabilityDigest, agreementHash, generation, revision FROM seller_delegated_capabilities ORDER BY jobId').all());
// The command answer's fifteen-member request and its Base answer.
const requestOf = (answer) => JSON.parse(answer.text).request;
const baseAnswerOf = (answer) => JSON.parse(answer.text).result.answer;

test('the context commands reach the Base context routes with the stored scope and presentation', async (t) => {
  const w = await contextWorld(t);
  const s = await mint(w);
  const frozen = w.stores.at(-1).readFrozenBegin({ seller: w.seller, jobId: s.jobId, claim: s.claim, lease: w.lease() });
  w.reset();
  const challenge = await send(w, contextCommand(s, CHALLENGE, 'TEST-challenge'));
  assert.equal(challenge.status, 200, challenge.text);
  const context = await send(w, contextCommand(s, CONTEXT, 'TEST-context'));
  assert.equal(context.status, 200, context.text);
  assert.deepEqual([w.base.challenges.length, w.base.contexts.length], [1, 1]);
  const [challenged] = w.base.challenges, [stepped] = w.base.contexts;
  const contextScope = { ...frozen.challengeScope, buyerBundleHash: identityBundleHash(s.bundle) };
  // The Base bodies: the frozen challenge scope, then that scope with the bundle hash and the stored presentation, byte for byte.
  assert.equal(challenged.body, canonicalize({ scope: frozen.challengeScope }));
  assert.equal(stepped.body, canonicalize({ scope: contextScope, buyerIdentityBundle: s.bundle }));
  assert.ok(stepped.body.includes(canonicalize(s.bundle)), 'the presentation bytes the identity step stored');
  assert.equal(baseAnswerOf(challenge).sessionNonce, s.sessionNonce);
  // The internal request names the context scope hash the Base requires, while the answer's request carries the unbound capability's null.
  assert.deepEqual([challenged.request.agreementHash, stepped.request.agreementHash], [sellerContextScopeHash(frozen.challengeScope), sellerContextScopeHash(contextScope)]);
  for (const [answer, path] of [[challenge, CHALLENGE], [context, CONTEXT]]) {
    const request = requestOf(answer);
    assert.equal(Object.keys(request).length, 15, path);
    assert.deepEqual([request.path, request.agreementHash, request.contextScopeHash], [path, null, s.scope.contextScopeHash], path);
    assert.deepEqual(derivedOf(answer).request, request, path);
    await peerVerifies(w, answer);
  }
  // The endpoint proof is read for each command with that command's own path, job, internal Agreement hash and buyer.
  assert.deepEqual(w.spy.proofCalls, [[{ path: CHALLENGE, jobId: s.jobId, agreementHash: challenged.request.agreementHash, buyer: buyer.claim }],
    [{ path: CONTEXT, jobId: s.jobId, agreementHash: stepped.request.agreementHash, buyer: buyer.claim }]]);
  const admission = admissionOf(w, s.jobId);
  assert.deepEqual([admission.state, admission.contextOutcome, admission.nonce], ['settled', 'success', s.sessionNonce]);
  await restart(w);
  w.reset();
  w.base.clear();
  assert.deepEqual(sentAnswer(await send(w, contextCommand(s, CHALLENGE, 'TEST-challenge'))), sentAnswer(challenge));
  assert.deepEqual(sentAnswer(await send(w, contextCommand(s, CONTEXT, 'TEST-context'))), sentAnswer(context));
  assert.deepEqual([w.base.challenges.length, w.base.contexts.length, w.spy.signer.length, w.spy.dispatches, w.spy.answerSigns], [0, 0, 0, 0, 0]);
});

test('a context command that carries its own scope or presentation is refused before any read', async (t) => {
  const w = await contextWorld(t);
  const s = await mint(w);
  const reads = () => [w.spy.gate.length, w.spy.store, w.count('readFrozenBegin'), w.count('readIdentityPresentation'), w.count('bindDelegatedAgreement'),
    w.spy.signer.length, w.spy.dispatches, w.base.challenges.length + w.base.contexts.length];
  const withoutPayload = (route, requestId) => {
    const unhashed = structuredClone(contextCommand(s, route, requestId));
    delete unhashed.bodyHash;
    delete unhashed.body.payload;
    return { ...unhashed, bodyHash: sha256Hex(canonicalize(unhashed)) };
  };
  const payloads = [['null', null], ['an array', []], ['a string', 'TEST'], ['an extra member', { extra: 1 }], ['a scope', { scope: s.begin.challengeScope }],
    ['a presentation', { buyerIdentityBundle: s.bundle }], ['an Agreement hash', { agreementHash: sha256Hex('TEST agreement') }], ['a nonce', { nonce: s.sessionNonce }]];
  for (const route of [CHALLENGE, CONTEXT]) {
    const forms = [['no payload', withoutPayload(route, 'TEST-form-missing')],
      ...payloads.map(([leg, payload], n) => [`a payload of ${leg}`, contextCommand(s, route, `TEST-form-${n}`, payload)])];
    for (const [leg, body] of forms) {
      w.reset();
      w.base.clear();
      refused(await send(w, body), 400, 'bad_request', `${route}: ${leg}`);
      assert.deepEqual(reads(), [0, 0, 0, 0, 0, 0, 0, 0], `${route}: ${leg}`);
    }
    // The control: an empty payload on the same host reaches the capability gate and the Base route.
    w.reset();
    const control = await send(w, contextCommand(s, route, `TEST-control-${route.split('/').pop()}`));
    assert.equal(control.status, 200, control.text);
    assert.equal(w.spy.gate.length, 1, route);
  }
});

test('a changed challenge nonce is refused and the stored presentation is not sent', async (t) => {
  const w = await contextWorld(t);

  await t.test('a second challenge after the job\'s context ran gets the Base refusal, signed, stored and replayed', async () => {
    const s = await mint(w, 1);
    assert.equal((await send(w, contextCommand(s, CHALLENGE, 'TEST-challenge-1'))).status, 200);
    assert.equal((await send(w, contextCommand(s, CONTEXT, 'TEST-context-1'))).status, 200);
    const capabilities = capabilityRows(w);
    w.reset();
    w.base.clear();
    const again = await send(w, contextCommand(s, CHALLENGE, 'TEST-challenge-again'));
    assert.deepEqual([again.status, baseAnswerOf(again).error], [409, 'context_job_closed'], again.text);
    await peerVerifies(w, again);
    assert.deepEqual(sentAnswer(await send(w, contextCommand(s, CHALLENGE, 'TEST-challenge-again'))), sentAnswer(again));
    assert.deepEqual([w.base.challenges.length, w.base.contexts.length, w.spy.dispatches, w.count('readIdentityPresentation')], [1, 0, 1, 0]);
    assert.deepEqual(capabilityRows(w), capabilities);
  });

  await t.test('a challenge answered with another nonce is refused session_context_nonce_changed, and no context follows', async () => {
    const s = await mint(w, 2);
    const capabilities = capabilityRows(w);
    w.reset();
    w.base.clear();
    w.base.challenge = (result) => ({ ...result, sessionNonce: sha256Hex('TEST another nonce') });
    const changed = await send(w, contextCommand(s, CHALLENGE, 'TEST-challenge-2'));
    w.base.challenge = null;
    assert.deepEqual([changed.status, baseAnswerOf(changed)], [409, { error: 'session_context_nonce_changed', message: 'The context challenge was answered with a different nonce.' }]);
    await peerVerifies(w, changed);
    assert.deepEqual(sentAnswer(await send(w, contextCommand(s, CHALLENGE, 'TEST-challenge-2'))), sentAnswer(changed));
    assert.deepEqual([w.base.challenges.length, w.base.contexts.length, w.spy.dispatches], [1, 0, 1]);
    assert.deepEqual(capabilityRows(w), capabilities);
  });
});
