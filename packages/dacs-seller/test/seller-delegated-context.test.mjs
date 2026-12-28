// The seller's own endpoint proof (seller-endpoint-proof.mjs): read from the discovery document the host serves, verified by the
// wire against the host's Listing, and the only way a delegated internal request is signed. The installed legs run on a real
// delegated host over HTTP. The signing, refresh and Listing-window legs run on a real wire context over a durable agent that holds
// a finalized commitment, with the real custody handle behind a recording spy. The context commands (seller-delegated-context.mjs)
// run on the installed host too, with the Base context routes seen through recording wrappers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { canonicalize, contentHash, finalityCommitmentAddress, identityBundleHash, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_DISCOVERY_FORMAT, DACS_SELLER_HTTP_DOMAINS, DACS_SELLER_HTTP_LIMITS, DACS_SELLER_HTTP_PATHS, DACS_SELLER_HTTP_V1, TP1_CAPABILITIES, openWireEnvelope,
  signDiscoveryDocument } from '@kynesyslabs/dacs/wire';
import { createBootstrapScopes } from '../src/dacs/bootstrap-scope.mjs';
import { createDemDeliveryContext } from '../src/dacs/dem-delivery-context-consumer.mjs';
import { listingPin } from '../src/dacs/purchase-protocol.mjs';
import { DELEGATED_COMMAND_ROUTES, sellerCapabilityStore } from '../src/dacs/seller-delegated-capabilities.mjs';
import { createDelegatedCommand } from '../src/dacs/seller-delegated-command.mjs';
import { createSellerEndpointProof } from '../src/dacs/seller-endpoint-proof.mjs';
import { sellerContextScopeHash, sellerStoreInternals } from '../src/dacs/seller-transport-auth.mjs';
import { KIT_TP1_VET_MODE } from '../src/host.mjs';
import { createSellerTransportStore } from './helpers/bound-transport-store.mjs';
import { anchorAgreement, commandOf, commandRows, commandWorld, contextCommand, contextWorld, derivedOf, effectCommand, holdThroughOrdinaryHost, mint, openContext,
  peerVerifies, proposalOf, proposeAndAnchor, purchaseWorld, refused, restart, send, sentAnswer } from './helpers/delegated-command-world.mjs';
import { custodyWorld, jobOf, privateDirectory, requestFor, withDatabase } from './helpers/delegated-custody-fixture.mjs';
import { HOST_CONTEXT_CALLBACKS } from './helpers/host-context-callbacks.mjs';
import { EXPORT_CLASSIFICATION, RETURNED_CLASSIFICATION } from './helpers/kit-guard-classification.mjs';
import { NOW, buyer, seller } from './helpers/protocol-fixture.mjs';
import { privateModule } from './helpers/private-module.mjs';
import { assertClientAsksAgain, assertUndecided } from './helpers/undecided-answer.mjs';
import { authorityReader } from './helpers/wire-authority-fixture.mjs';
import { receiptReader, wireContinuationFixture, wireRouteFixture } from './helpers/wire-continuation-fixture.mjs';

const { state: STATE, proposals: PROPOSALS, commitments: COMMITMENTS, payments: PAYMENTS, bundleRequest: BUNDLE_REQUEST,
  bundleCountersignature: COUNTERSIGNATURE, bundleBuyerCopy: BUYER_COPY, contextChallenge: CHALLENGE, context: CONTEXT } = DACS_SELLER_HTTP_PATHS;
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
 * that signed. `proof()` builds a maker over the current wire; `restart()` reopens the agent and builds a new wire. `store` is the
 * seller's transport store the wire reads.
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
    wireWith: makeWire, store, delegation, agreementHash, hostLease: custody.custody.hostLease, session: () => custody.custody.sessions.state(jobId),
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

// The endpoint proof module with each signing context it hands the wire kept in `signingContexts`; the real wire still signs.
// The continuation capability's kind is visible only there: the wire carries it neither in the envelope nor in its checks.
const { createSellerEndpointProof: recordingEndpointProof, signingContexts } = await privateModule(new URL('../src/dacs/seller-endpoint-proof.mjs', import.meta.url),
  ['signingContexts'], (source) => {
    const replaced = source.replace('await signWireEnvelope(request, {', 'await recordedSignature(request, {');
    if (!replaced.includes('recordedSignature(')) throw new Error('TEST the signing seam no longer matches seller-endpoint-proof.mjs');
    return `const signingContexts = [];
const recordedSignature = (request, context, delegation) => { signingContexts.push(context); return signWireEnvelope(request, context, delegation); };\n${replaced}`;
  });

test('a not-ready proof signs a first stage request with a next-stage continuation and a retried prepared row with a retry continuation', async (t) => {
  const w = await wireWorld(t);
  const maker = recordingEndpointProof(w.proofOptions());
  // Signs `path`'s request with `retry`, checks the wire opens it, and returns the continuation kind the wire was given.
  const continuationKind = async (path, retry) => {
    const before = signingContexts.length;
    const { header } = await maker.signEnvelope({ request: w.request(path), delegation: w.delegation, session: w.session(), retry });
    await opened(w, header);
    assert.equal(signingContexts.length, before + 1, path);
    return signingContexts.at(-1).continuation?.kind ?? 'none';
  };
  // The tuple the seller keeps when it admits the job: the wire mints a continuation only for a job it holds one for.
  const internals = sellerStoreInternals(w.store);
  internals.transaction(() => internals.keepPurchaseProfileWithin(w.jobId, w.wire.binding.profile, w.now()));
  assert.deepEqual(w.wire.tuple(w.jobId), w.wire.binding.profile);
  w.reads.fault = () => documentFor(w.wire, w.own, { ready: false });
  for (const path of [PROPOSALS, COMMITMENTS]) {
    assert.equal(await continuationKind(path, false), 'next-stage', `${path}: the first attempt`);
    assert.equal(await continuationKind(path, true), 'retry', `${path}: a retried prepared row`);
  }
  assert.equal(await continuationKind(STATE, false), 'none', 'a state read needs no continuation');
  w.reads.fault = null;
  assert.equal(await continuationKind(PROPOSALS, false), 'none', 'a ready proof needs no continuation');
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

  await t.test('a second challenge after the job\'s context ran gets the Base refusal, an undecided answer that is not signed or stored, however often it is sent', async () => {
    const s = await mint(w, 1);
    assert.equal((await send(w, contextCommand(s, CHALLENGE, 'TEST-challenge-1'))).status, 200);
    assert.equal((await send(w, contextCommand(s, CONTEXT, 'TEST-context-1'))).status, 200);
    const capabilities = capabilityRows(w);
    w.reset();
    w.base.clear();
    const body = contextCommand(s, CHALLENGE, 'TEST-challenge-again'), before = w.order(s.jobId);
    for (const [index, leg] of ['the second challenge', 'the same request again'].entries()) {
      await assertUndecided(w, { body, answer: await send(w, body), base: [409, 'context_job_closed'], before }, leg);
      assert.deepEqual([w.base.challenges.length, w.base.contexts.length, w.spy.dispatches, w.count('readIdentityPresentation')], [index + 1, 0, index + 1, 0], leg);
      assert.deepEqual([rowOf(w, body.requestId).state, rowOf(w, body.requestId).text], ['pending', null], leg);
    }
    assert.deepEqual(capabilityRows(w), capabilities);
  });

  await t.test('a challenge answered with another nonce is refused session_context_nonce_changed, an undecided answer that is not signed, and no context follows', async () => {
    const s = await mint(w, 2);
    const capabilities = capabilityRows(w);
    w.reset();
    w.base.clear();
    w.base.challenge = (result) => ({ ...result, sessionNonce: sha256Hex('TEST another nonce') });
    const body = contextCommand(s, CHALLENGE, 'TEST-challenge-2'), before = w.order(s.jobId);
    const base = [409, { error: 'session_context_nonce_changed', message: 'The context challenge was answered with a different nonce.' }];
    for (const [index, leg] of ['another nonce', 'the same request again'].entries()) {
      await assertUndecided(w, { body, answer: await send(w, body), base, before }, leg);
      assert.deepEqual([w.base.challenges.length, w.base.contexts.length, w.spy.dispatches], [index + 1, 0, index + 1], leg);
      assert.deepEqual([rowOf(w, body.requestId).state, rowOf(w, body.requestId).text], ['pending', null], leg);
    }
    w.base.challenge = null;
    assert.deepEqual(capabilityRows(w), capabilities);
  });
});

// Purchases through the installed effect rows. The seller key's Agreement co-signature is the Base proposal effect.
const AGREEMENT_SIGNATURE = 'dacs-payee-bound-agreement:';
const agreementSignatures = (w) => w.fixture.signed.filter((bytes) => bytes.startsWith(AGREEMENT_SIGNATURE)).length;
// The Agreement hash bound to job `jobId`'s capability, read through a separate connection.
const boundHashOf = (w, jobId) => withDatabase(w.path, (db) => db.prepare('SELECT agreementHash FROM seller_delegated_capabilities WHERE jobId = ?').get(jobId).agreementHash);
const rowOf = (w, requestId) => commandRows(w).find((row) => row.requestId === requestId);
// The Base calls named `name` since the last reset.
const baseCalls = (w, name) => w.base.calls.filter((call) => call === name).length;
// Command signatures, dispatches, answer signatures, binder calls and Base proposal, commit and payment calls since the last reset.
const effectsOf = (w) => [w.spy.signer.length, w.spy.dispatches, w.spy.answerSigns, w.count('bindDelegatedAgreement'), baseCalls(w, 'proposal'), baseCalls(w, 'commit'),
  baseCalls(w, 'payment')];
const NO_EFFECTS = [0, 0, 0, 0, 0, 0, 0];
// Asserts that `answer`'s request, derived request and signed internal request all name `hash`, and that the two requests are one.
const carriesBinding = (answer, hash, leg) => {
  const { request, envelope } = derivedOf(answer);
  assert.deepEqual([requestOf(answer).agreementHash, request.agreementHash, envelope.payload.agreementHash], [hash, hash, hash], leg);
  assert.deepEqual(request, requestOf(answer), leg);
};
const commitment = (s, requestId, hash) => effectCommand(s, COMMITMENTS, requestId, { jobId: s.jobId }, hash);
// A pending request with retained commitment work reaches the Base once per retry and keeps its row unchanged.
const retryRetainedCommitment = async (w, body, rows) => {
  w.reset();
  const before = w.order(body.body.jobId), answer = await send(w, body);
  refused(answer, 503, 'operation_uncertain', answer.text);
  assert.deepEqual(answer.json, { error: 'operation_uncertain', message: 'operation_uncertain' });
  assert.deepEqual(effectsOf(w), [0, 1, 0, 0, 0, 0, 0]);
  assert.deepEqual(commandRows(w), rows);
  assert.deepEqual(w.asked, []);
  assert.deepEqual(w.order(body.body.jobId), before);
  await assertClientAsksAgain({ seller: w.seller, body, answer }, 'a retained commitment');
  return sentAnswer(answer);
};
const payment = (s, requestId, hash) => effectCommand(s, PAYMENTS, requestId, { jobId: s.jobId, txHash: sha256Hex(`TEST payment ${s.jobId}`), payerPayingKey: buyer.claim }, hash);
const stateRead = (s, request, requestId, hash) => effectCommand(s, STATE, requestId, { transportIdentity: request.transportIdentity }, hash);
/**
 * The start options of a host whose artifact anchor writes finalized TP-1 receipts over `native`'s writer, as a paid continuation
 * needs, and whose commitment receipt reader accepts them.
 */
function paidStart(native) {
  const rows = new Map();
  const readRetained = async ({ logicalAddress }) => structuredClone(rows.get(logicalAddress) ?? { status: 'absent' });
  const publish = async ({ logicalAddress, artifact }) => {
    const hash = contentHash(artifact);
    const receipt = { receiptVersion: '1', substrate: 'demos', finalityProfile: 'TEST-wire', logicalAddress, nativeAddress: `TEST-native-${hash.slice(0, 12)}`, contentHash: hash,
      writer: native.writer, transactionRef: { kind: 'demos', value: hash }, state: 'finalized', observationDisposition: 'established', observedAt: NOW,
      blockRef: { id: hash, height: '1', timestamp: NOW }, evidence: { kind: 'TEST-source', value: 'fixture' }, nonce: '1' };
    rows.set(logicalAddress, { status: 'present', artifact: structuredClone(artifact), receipt, txRef: { kind: 'demos', txHash: hash, blockNumber: 1 } });
    return readRetained({ logicalAddress });
  };
  const verifyReceipt = async ({ logicalAddress, artifact, receipt }) => (rows.get(logicalAddress)?.receipt.contentHash === contentHash(artifact)
    && receipt.contentHash === contentHash(artifact) ? 'valid' : 'invalid');
  return { artifactAnchor: { writer: native.writer, source: 'TEST-paid', readRetained, publish, verifyReceipt }, readCommitmentReceipt: receiptReader() };
}

test('a delegated proposal binds the retained Agreement once and releases the commitment, and an undecided answer is not signed and binds none', async (t) => {
  const w = await purchaseWorld(t);
  const s = await mint(w, 1);
  await openContext(w, s);
  const request = await proposalOf(w, s), h = request.transportIdentity.agreementHash;
  w.reset();
  const first = await send(w, effectCommand(s, PROPOSALS, 'TEST-proposal', request));
  assert.deepEqual([first.status, baseAnswerOf(first).disposition], [200, 'complete'], first.text);
  assert.equal(contentHash(w.base.agent.transportAgreementOf(s.jobId)), h, 'the Base retains the proposed Agreement');
  assert.deepEqual([w.count('bindDelegatedAgreement'), boundHashOf(w, s.jobId)], [1, h]);
  carriesBinding(first, h, 'the proposal answer');
  await peerVerifies(w, first);
  const bound = capabilityRows(w), rows = commandRows(w), signatures = agreementSignatures(w);
  await restart(w);
  assert.deepEqual(capabilityRows(w), bound, 'the binding is kept across a restart, unchanged');

  // Once bound, the proposal's own request ID is refused before its row is read; a new request ID with the bound hash gets the
  // Base's recorded answer and the binding again, with no second Base effect.
  w.reset();
  refused(await send(w, effectCommand(s, PROPOSALS, 'TEST-proposal', request)), 403, 'session_scope_refused', 'the same request ID and bytes');
  refused(await send(w, effectCommand(s, PROPOSALS, 'TEST-proposal', request, h)), 409, 'seller_session_request_conflict', 'the same request ID with the bound hash');
  assert.deepEqual(effectsOf(w), NO_EFFECTS);
  assert.deepEqual(commandRows(w), rows);
  const again = await send(w, effectCommand(s, PROPOSALS, 'TEST-proposal-again', request, h));
  assert.equal(again.status, 200, again.text);
  carriesBinding(again, h, 'a new request ID');
  await peerVerifies(w, again);
  assert.deepEqual(baseAnswerOf(again), baseAnswerOf(first));
  assert.deepEqual([w.count('bindDelegatedAgreement'), w.spy.signer.length, agreementSignatures(w) - signatures, baseCalls(w, 'commit'), baseCalls(w, 'payment')], [1, 1, 0, 0, 0]);
  assert.deepEqual(capabilityRows(w), bound, 'the same-hash bind writes nothing');

  await anchorAgreement(w, request, baseAnswerOf(first));
  w.reset();
  assert.equal((await send(w, commitment(s, 'TEST-commit', h))).status, 200);
  assert.equal(baseCalls(w, 'commit'), 1);

  // A proposal the Base did not complete binds nothing: its answer names no Agreement, while its signed request names the proposal's.
  // The Base route itself refuses to answer a proposal with a value that is not an object.
  const unstorable = { error: 'operation_uncertain', message: 'The seller operation outcome is unavailable; no completion or finality is established.' };
  for (const [n, leg, value, status, sent] of [[2, 'waiting', { disposition: 'waiting', reason: 'TEST' }, 200], [3, 'no disposition', { other: 1 }, 200],
    [4, 'not an object', 'TEST', 503, unstorable]]) {
    const other = await mint(w, n);
    await openContext(w, other);
    const proposed = await proposalOf(w, other);
    w.reset();
    // The order as the Base left it, before the answer it settles its route with.
    let settled = null;
    w.base.settle = (outcome) => { settled = w.order(other.jobId); return { ...outcome, value }; };
    const body = effectCommand(other, PROPOSALS, `TEST-proposal-${n}`, proposed);
    const answer = await send(w, body);
    w.base.settle = null;
    if (status < 500) {
      assert.deepEqual([answer.status, baseAnswerOf(answer)], [status, sent ?? value], leg);
      const { request: projected, envelope } = derivedOf(answer);
      assert.deepEqual([requestOf(answer).agreementHash, projected.agreementHash, envelope.payload.agreementHash], [null, null, proposed.transportIdentity.agreementHash], leg);
      assert.notEqual(envelope.payload.agreementHash, projected.contextScopeHash, leg);
      await peerVerifies(w, answer);
    } else {
      const { request: projected } = await assertUndecided(w, { body, answer, base: [status, sent], before: settled }, leg), { payload } = JSON.parse(rowOf(w, body.requestId).envelope);
      assert.deepEqual([projected.agreementHash, payload.agreementHash], [null, proposed.transportIdentity.agreementHash], leg);
      assert.notEqual(payload.agreementHash, projected.contextScopeHash, leg);
    }
    // A Base failure (a 5xx answer) leaves the row pending; any other answer completes it.
    assert.deepEqual([w.count('bindDelegatedAgreement'), boundHashOf(w, other.jobId), rowOf(w, `TEST-proposal-${n}`).state], [0, null, status < 500 ? 'completed' : 'pending'], leg);
    w.reset();
    refused(await send(w, commitment(other, `TEST-commit-${n}`, null)), 409, 'session_agreement_unbound', leg);
    assert.deepEqual(effectsOf(w), NO_EFFECTS, leg);
  }
});

test('a crash between Agreement retention and binding binds the same hash when the proposal is retried', async (t) => {
  const w = await purchaseWorld(t);
  const stop = (when, s) => { w.storeFaults[when].bindDelegatedAgreement = () => { delete w.storeFaults[when].bindDelegatedAgreement; throw new Error(`TEST the process stops ${when} the bind of ${s.jobId}`); }; };
  // Proposes session `s`'s job with the process stopping `when` the bind; returns the request, its hash and the pending row.
  const stopped = async (s, when) => {
    await openContext(w, s);
    const request = await proposalOf(w, s);
    stop(when, s);
    refused(await send(w, effectCommand(s, PROPOSALS, `TEST-proposal-${when}`, request)), 503, 'operation_uncertain', when);
    assert.equal(rowOf(w, `TEST-proposal-${when}`).state, 'pending', when);
    return { request, h: request.transportIdentity.agreementHash, pending: rowOf(w, `TEST-proposal-${when}`) };
  };
  const notRetried = (w, leg) => assert.deepEqual([baseCalls(w, 'commit'), baseCalls(w, 'payment')], [0, 0], leg);

  await t.test('stopped before the bind commits: nothing is bound until the proposal is retried, and the undecided answer to its own request is not signed', async () => {
    const s = await mint(w, 1), { request, h, pending } = await stopped(s, 'before');
    await restart(w);
    w.reset();
    refused(await send(w, commitment(s, 'TEST-commit-before', null)), 409, 'session_agreement_unbound', 'commitment');
    refused(await send(w, payment(s, 'TEST-payment-before', null)), 409, 'session_agreement_unbound', 'payment');
    refused(await send(w, stateRead(s, request, 'TEST-state-before', h)), 403, 'session_scope_refused', 'a state read naming the hash');
    assert.deepEqual(effectsOf(w), NO_EFFECTS);
    const signatures = agreementSignatures(w);
    // The same request ID sends its stored signed request again, which the Base has already seen: no second effect, no new signature.
    const body = effectCommand(s, PROPOSALS, 'TEST-proposal-before', request), before = w.order(s.jobId);
    await assertUndecided(w, { body, answer: await send(w, body), base: [409, 'peer_request_replayed'], before }, 'the same request ID');
    assert.deepEqual([w.spy.dispatches, rowOf(w, body.requestId)], [1, pending], 'the stored signed request, not a new one');
    assert.deepEqual([w.spy.signer.length, agreementSignatures(w) - signatures], [0, 0]);
    // A new request ID, still unbound, gets the Base's recorded answer and binds its Agreement once.
    w.reset();
    const retried = await send(w, effectCommand(s, PROPOSALS, 'TEST-proposal-retry', request));
    assert.deepEqual([retried.status, baseAnswerOf(retried).disposition], [200, 'complete'], retried.text);
    assert.deepEqual([w.spy.signer.length, w.count('bindDelegatedAgreement'), boundHashOf(w, s.jobId), agreementSignatures(w) - signatures], [1, 1, h, 0]);
    carriesBinding(retried, h, 'the retried proposal');
    await peerVerifies(w, retried);
    notRetried(w, 'the retry');
  });

  await t.test('stopped after the bind commits: the binding stands, the row stays pending, and a new request ID gets the signal', async () => {
    const s = await mint(w, 2), { request, h, pending } = await stopped(s, 'after');
    await restart(w);
    const bound = capabilityRows(w), signatures = agreementSignatures(w);
    assert.equal(boundHashOf(w, s.jobId), h);
    w.reset();
    const state = await send(w, stateRead(s, request, 'TEST-state-after', h));
    assert.equal(state.status, 200, state.text);
    assert.equal(requestOf(state).agreementHash, h, 'a state read naming the hash confirms the binding');
    assert.deepEqual([baseCalls(w, 'proposal'), agreementSignatures(w) - signatures], [0, 0]);
    await anchorAgreement(w, request, baseAnswerOf(state));
    w.reset();
    assert.equal((await send(w, commitment(s, 'TEST-commit-after', h))).status, 200, 'the binding, not the proposal row, releases the commitment');
    assert.equal(baseCalls(w, 'commit'), 1);

    const rows = commandRows(w);
    w.reset();
    refused(await send(w, effectCommand(s, PROPOSALS, 'TEST-proposal-after', request)), 403, 'session_scope_refused', 'the same request ID and bytes');
    refused(await send(w, effectCommand(s, PROPOSALS, 'TEST-proposal-after', request, h)), 409, 'seller_session_request_conflict', 'the same request ID with the bound hash');
    assert.deepEqual([effectsOf(w), commandRows(w), capabilityRows(w)], [NO_EFFECTS, rows, bound]);
    for (const [requestId, leg] of [['TEST-proposal-again', 'a new request ID'], ['TEST-proposal-late', 'a new request ID after the first expired']]) {
      if (requestId === 'TEST-proposal-late') w.clock.time = pending.expiresAt + 1;
      w.reset();
      const again = await send(w, effectCommand(s, PROPOSALS, requestId, request, h));
      assert.deepEqual([again.status, baseAnswerOf(again).disposition], [200, 'complete'], again.text);
      carriesBinding(again, h, leg);
      await peerVerifies(w, again);
      assert.deepEqual([w.count('bindDelegatedAgreement'), w.spy.signer.length, agreementSignatures(w) - signatures, capabilityRows(w)], [1, 1, 0, bound], leg);
      assert.equal(rowOf(w, 'TEST-proposal-after').state, 'pending', leg);
      notRetried(w, leg);
    }
  });
});

test('a commitment or payment with an unbound or different Agreement hash is refused with no effect', async (t) => {
  const w = await purchaseWorld(t);
  const other = sha256Hex('TEST another Agreement');
  const refusedBoth = async (s, hash, code, leg) => {
    const rows = commandRows(w).length;
    w.reset();
    refused(await send(w, commitment(s, 'TEST-commit', hash)), 409, code, `${leg}: commitment`);
    refused(await send(w, payment(s, 'TEST-payment', hash)), 409, code, `${leg}: payment`);
    assert.deepEqual([effectsOf(w), commandRows(w).length], [NO_EFFECTS, rows], leg);
  };
  const never = await mint(w, 1);
  await openContext(w, never);
  await refusedBoth(never, null, 'session_agreement_unbound', 'never bound');

  // A capability bound to another hash before any proposal: the proposal of the real Agreement and both effects are refused.
  const elsewhere = await mint(w, 2);
  await openContext(w, elsewhere);
  sellerCapabilityStore(w.captured.at(-1).internals).bindDelegatedAgreement({ jobId: elsewhere.jobId, capabilityDigest: w.stores.at(-1).delegatedDigest(Buffer.from(elsewhere.capability, 'utf8')),
    agreementHash: other, expectedGeneration: 1, lease: w.lease() });
  w.reset();
  refused(await send(w, effectCommand(elsewhere, PROPOSALS, 'TEST-proposal', await proposalOf(w, elsewhere), other)), 409, 'session_agreement_mismatch', 'the proposal');
  assert.deepEqual(effectsOf(w), NO_EFFECTS);
  await refusedBoth(elsewhere, other, 'session_agreement_mismatch', 'bound to another hash');

  // The agent retains another Agreement when the commitment comes: the gate reads it fresh.
  const changed = await mint(w, 3), { h } = await proposeAndAnchor(w, changed);
  w.base.retained = () => ({ TEST: 'another Agreement' });
  try { await refusedBoth(changed, h, 'session_agreement_mismatch', 'another retained Agreement'); } finally { w.base.retained = null; }
});

test('a proposal is refused until the context has been accepted', async (t) => {
  const w = await purchaseWorld(t);
  const refusedProposal = async (s, leg) => {
    const request = await proposalOf(w, s);
    w.reset();
    refused(await send(w, effectCommand(s, PROPOSALS, `TEST-proposal-${leg}`, request)), 409, 'session_context_required', leg);
    assert.deepEqual([effectsOf(w), rowOf(w, `TEST-proposal-${leg}`)], [NO_EFFECTS, undefined], leg);
  };
  const accepted = await mint(w, 1);
  await openContext(w, accepted);
  assert.equal((await send(w, effectCommand(accepted, PROPOSALS, 'TEST-proposal', await proposalOf(w, accepted)))).status, 200, 'after an accepted context');
  await refusedProposal(await mint(w, 2), 'none');
  const challenged = await mint(w, 3);
  assert.equal((await send(w, contextCommand(challenged, CHALLENGE, 'TEST-challenge'))).status, 200);
  await refusedProposal(challenged, 'challenged');

  // A context step whose provider cannot resolve the buyer leaves no accepted context.
  const failed = await mint(w, 4);
  const indeterminate = async () => ({ disposition: 'indeterminate', reason: 'TEST the provider cannot resolve the buyer' });
  await restart(w, { demDeliveryContext: createDemDeliveryContext({ authority: 'TEST-admission', vetMode: KIT_TP1_VET_MODE, resolveBuyer: indeterminate, resolveSeller: indeterminate,
    ...HOST_CONTEXT_CALLBACKS }) });
  assert.equal((await send(w, contextCommand(failed, CHALLENGE, 'TEST-challenge'))).status, 200);
  await send(w, contextCommand(failed, CONTEXT, 'TEST-context'));
  await refusedProposal(failed, 'failed');
});

test('committed routes are signed with the retained commitment evidence, and a payment\'s undecided answer is not signed', async (t) => {
  const w = await purchaseWorld(t);
  await restart(w, paidStart(w.options.artifactAnchor));
  const s = await mint(w);
  const { request, h } = await proposeAndAnchor(w, s);
  w.reset();
  refused(await send(w, payment(s, 'TEST-payment-early', h)), 500, 'continuation_commitment_invalid', 'a payment before any commitment');
  assert.deepEqual([effectsOf(w), rowOf(w, 'TEST-payment-early').state], [NO_EFFECTS, 'prepared']);
  assert.equal((await send(w, commitment(s, 'TEST-commit', h))).status, 200);
  w.reset();
  const body = payment(s, 'TEST-payment', h), before = w.order(s.jobId);
  // The Base's own refusal of the host's stub payment evidence, neither signed nor stored.
  await assertUndecided(w, { body, answer: await send(w, body), base: [409, 'native_evidence_required'], before, first: true }, 'the payment');
  const row = rowOf(w, 'TEST-payment'), { payload } = JSON.parse(row.envelope);
  assert.deepEqual([payload.path, payload.jobId], [PAYMENTS, s.jobId]);
  assert.deepEqual([baseCalls(w, 'payment'), w.spy.signer.length, row.state, row.text], [1, 1, 'pending', null]);
  assert.ok(baseCalls(w, 'evidence') > 0, 'the payment is signed with the job\'s retained commitment evidence');
  w.reset();
  assert.equal((await send(w, stateRead(s, request, 'TEST-state', h))).status, 200);
  assert.equal(baseCalls(w, 'evidence'), 0, 'a state read carries no commitment evidence');
});

test('a retried delegated commitment, or a payment cut before dispatch, never repeats the effect, and an undecided answer is not signed', async (t) => {
  const w = await purchaseWorld(t);
  const paid = paidStart(w.options.artifactAnchor);
  await restart(w, paid);
  const stopDispatch = () => { w.faults.dispatch = () => { throw new Error('TEST the process stops before the dispatch'); }; };
  // The fourth command transaction since the last reset completes the row, after the Base answered.
  const stopCompletion = () => { w.faults.transaction = (n) => { if (n === 4) { w.faults.transaction = null; throw new Error('TEST the process stops before the row completes'); } }; };
  // Sends `body` again after a clean restart; asserts that its row completed with no new signature and that its answer verifies. With
  // `base`, that its answer is the undecided `base`, which is not signed, and its row pending; `first` when it was never dispatched before.
  const retried = async (body, leg, base = null, first = false) => {
    await restart(w, paid);
    w.reset();
    const before = w.order(body.body.jobId), answer = await send(w, body);
    if (base !== null) {
      await assertUndecided(w, { body, answer, base, before, first }, leg);
      assert.deepEqual([rowOf(w, body.requestId).state, rowOf(w, body.requestId).text, w.spy.signer.length], ['pending', null, 0], leg);
      return answer;
    }
    await peerVerifies(w, answer);
    assert.deepEqual([rowOf(w, body.requestId).state, w.spy.signer.length], ['completed', 0], leg);
    return answer;
  };
  // Stopped before the dispatch: the same request ID dispatches its stored signed request once.
  const early = await mint(w, 1), { h: earlyHash } = await proposeAndAnchor(w, early);
  w.reset();
  stopDispatch();
  refused(await send(w, commitment(early, 'TEST-commit-1', earlyHash)), 503, 'operation_uncertain', 'stopped before the dispatch');
  assert.deepEqual([rowOf(w, 'TEST-commit-1').state, w.spy.signer.length, baseCalls(w, 'commit')], ['pending', 1, 0]);
  const dispatched = await retried(commitment(early, 'TEST-commit-1', earlyHash), 'stopped before the dispatch');
  assert.deepEqual([dispatched.status, w.spy.dispatches, baseCalls(w, 'commit')], [200, 1, 1], dispatched.text);

  // After the Base commits, a pending command waits on retry. A new request ID gets the recorded answer.
  const late = await mint(w, 2), { h: lateHash } = await proposeAndAnchor(w, late), commits = w.base.commits.length;
  w.reset();
  stopCompletion();
  refused(await send(w, commitment(late, 'TEST-commit-2', lateHash)), 503, 'seller_command_store_unavailable', 'stopped before the row completes');
  const pending = rowOf(w, 'TEST-commit-2'), rows = commandRows(w);
  assert.deepEqual([pending.state, pending.status, baseCalls(w, 'commit')], ['pending', null, 1]);
  await restart(w, paid);
  assert.equal(w.base.agent.retainsCommitmentWork(late.jobId), true);
  await retryRetainedCommitment(w, commitment(late, 'TEST-commit-2', lateHash), rows);
  assert.deepEqual([baseCalls(w, 'commit'), w.base.commits.length - commits], [0, 1]);
  w.reset();
  const recorded = await send(w, commitment(late, 'TEST-commit-2-again', lateHash));
  assert.deepEqual([recorded.status, baseCalls(w, 'commit'), w.spy.signer.length], [200, 0, 1], recorded.text);
  assert.deepEqual(baseAnswerOf(recorded), JSON.parse(JSON.stringify(w.base.commits.at(-1))), 'the commitment the Base made');
  await peerVerifies(w, recorded);

  // A commitment answered and then lost, and a payment stopped before its dispatch.
  const s = await mint(w, 3), { h } = await proposeAndAnchor(w, s);
  const committed = await send(w, commitment(s, 'TEST-commit-3', h));
  assert.equal(committed.status, 200, committed.text);
  const replayed = await retried(commitment(s, 'TEST-commit-3', h), 'after completion');
  assert.deepEqual([sentAnswer(replayed), w.spy.dispatches, baseCalls(w, 'commit')], [sentAnswer(committed), 0, 0]);
  w.reset();
  stopDispatch();
  refused(await send(w, payment(s, 'TEST-payment-3', h)), 503, 'operation_uncertain', 'a payment before the dispatch');
  assert.deepEqual([rowOf(w, 'TEST-payment-3').state, w.spy.signer.length, baseCalls(w, 'payment')], ['pending', 1, 0]);
  await retried(payment(s, 'TEST-payment-3', h), 'a payment', [409, 'native_evidence_required'], true);
  assert.deepEqual([w.spy.dispatches, baseCalls(w, 'payment')], [1, 1]);

  // An Agreement read the Base cannot settle answers operation_uncertain and leaves its row pending; the same request ID again is the
  // Base's peer_request_replayed. Neither is signed and neither makes a new effect.
  const unread = await mint(w, 4), { h: unreadHash } = await proposeAndAnchor(w, unread), read = w.fixture.controls.read;
  w.fixture.controls.read = () => { throw new Error('TEST the Agreement anchor cannot be read'); };
  const unreadCommit = commitment(unread, 'TEST-commit-4', unreadHash), before = w.order(unread.jobId);
  const uncertain = await send(w, unreadCommit);
  w.fixture.controls.read = read;
  await assertUndecided(w, { body: unreadCommit, answer: uncertain, base: [503, 'operation_uncertain'], before, first: true }, 'an Agreement that cannot be read');
  assert.deepEqual([rowOf(w, 'TEST-commit-4').state, rowOf(w, 'TEST-commit-4').status], ['pending', null]);
  // Any later retry of the request ID gets the same: one dispatch of the stored request, no signature and no effect.
  const kept = w.order(unread.jobId);
  for (const leg of ['the same request ID', 'a later retry']) {
    w.reset();
    await assertUndecided(w, { body: unreadCommit, answer: await send(w, unreadCommit), base: [409, 'peer_request_replayed'], before: kept }, leg);
    assert.deepEqual([rowOf(w, 'TEST-commit-4').state, rowOf(w, 'TEST-commit-4').status], ['pending', null], leg);
    assert.deepEqual(effectsOf(w), [0, 1, 1, 0, 0, 0, 0], leg);
  }
});

test('a delegated commitment reaches its Base route with a decorated signed answer, and its undecided answer is not signed', async (t) => {
  const w = await purchaseWorld(t);
  // `answer` is the Base's commit answer the padded projections are measured against.
  const pointer = { mode: 'canned', lookups: [], answer: null };
  const projectionFor = ({ logicalAddress, artifactKind }, pad = '') => ({ content: { data: [null, { metadata: { logicalAddress, artifactKind } }] }, pad });
  // The seller's retained signed CREATE: canned, a thrown read, none, or padded so that the decorated commit answer, which carries
  // the CREATE as its signed text, has `mode` canonical bytes.
  const retainedSignedCreate = async (input) => {
    pointer.lookups.push(input);
    if (pointer.mode === 'throw') throw new Error('TEST the signed CREATE cannot be read');
    if (pointer.mode === 'none') return null;
    if (pointer.mode === 'canned') return projectionFor(input);
    const bytes = Buffer.byteLength(canonicalize({ ...pointer.answer, publicSignedCreates: { [input.logicalAddress]: JSON.stringify(projectionFor(input)) } }));
    return projectionFor(input, 'x'.repeat(pointer.mode - bytes));
  };
  const pointed = { publishSignedCreates: true, artifactAnchor: { ...w.options.artifactAnchor, retainedSignedCreate } };
  await restart(w, pointed);
  // Sends the commitment of session `s` under `requestId` with the signed CREATE read under `mode` and the credit check answered
  // by `credit`. A request ID after the first gets the Base's recorded commitment, which is decorated again.
  const committed = async (s, h, requestId, mode, credit = null) => {
    Object.assign(pointer, { mode });
    w.base.credit = credit;
    w.reset();
    const answer = await send(w, commitment(s, requestId, h));
    Object.assign(pointer, { mode: 'canned' });
    w.base.credit = null;
    return { answer, row: rowOf(w, requestId), lookups: pointer.lookups.splice(0) };
  };
  const plain = ({ answer, row }, leg) => {
    assert.deepEqual([answer.status, Object.hasOwn(baseAnswerOf(answer), 'publicSignedCreates'), w.spy.answerSigns, baseCalls(w, 'commit')], [200, false, 1, 0], leg);
    assert.equal(row.text, answer.text, leg);
  };

  const s = await mint(w, 1), { h } = await proposeAndAnchor(w, s);
  assert.deepEqual(pointer.lookups, [], 'the context and proposal answers look nothing up');
  const first = await committed(s, h, 'TEST-commit', 'canned'), { answer: decorated } = first;
  assert.equal(decorated.status, 200, decorated.text);
  pointer.answer = JSON.parse(JSON.stringify(w.base.commits.at(-1)));
  const address = finalityCommitmentAddress(s.jobId), lookup = { logicalAddress: address, artifactKind: 'FinalityCommitmentRecord' };
  assert.deepEqual([baseAnswerOf(decorated).publicSignedCreates, first.lookups], [{ [address]: JSON.stringify(projectionFor(lookup)) }, [lookup]]);
  assert.deepEqual([first.row.text, w.spy.answerSigns, baseCalls(w, 'commit')], [decorated.text, 1, 1], 'the decorated answer is what is stored and signed once');
  assert.deepEqual([Object.keys(requestOf(decorated)).length, requestOf(decorated).agreementHash, derivedOf(decorated).envelope.payload.path], [15, h, COMMITMENTS]);
  assert.deepEqual(derivedOf(decorated).request, requestOf(decorated));
  await peerVerifies(w, decorated);
  // No lookup for any other route or status: the bundle routes, and a commitment the Base refuses.
  for (const route of [BUNDLE_REQUEST, COUNTERSIGNATURE]) await send(w, effectCommand(s, route, `TEST-${route.split('/').pop()}`, { jobId: s.jobId }, h));
  const unanchored = await mint(w, 2);
  await openContext(w, unanchored);
  const unanchoredRequest = await proposalOf(w, unanchored);
  assert.equal((await send(w, effectCommand(unanchored, PROPOSALS, 'TEST-proposal-2', unanchoredRequest))).status, 200);
  const refusedCommit = commitment(unanchored, 'TEST-commit-2', unanchoredRequest.transportIdentity.agreementHash), before = w.order(unanchored.jobId);
  await assertUndecided(w, { body: refusedCommit, answer: await send(w, refusedCommit), base: [422, 'agreement_not_anchored'], before, first: true }, 'a commitment the Base refuses');
  assert.deepEqual(pointer.lookups, []);

  const thrown = await committed(s, h, 'TEST-commit-thrown', 'throw');
  assert.deepEqual([thrown.answer.status, thrown.answer.json, thrown.answer.peer], [503, { error: 'signed_create_unavailable', message: 'signed_create_unavailable' }, null]);
  assert.deepEqual([thrown.row.state, w.spy.answerSigns], ['pending', 0], 'nothing is stored or signed');
  const recovered = await committed(s, h, 'TEST-commit-thrown-again', 'canned');
  assert.deepEqual([recovered.answer.status, recovered.lookups.length, baseAnswerOf(recovered.answer).publicSignedCreates, w.spy.answerSigns, baseCalls(w, 'commit')],
    [200, 1, baseAnswerOf(decorated).publicSignedCreates, 1, 0], 'decorated once the lookup answers, with no second commitment');

  plain(await committed(s, h, 'TEST-commit-none', 'none'), 'no retained signed CREATE');
  const largest = await committed(s, h, 'TEST-commit-largest', DACS_SELLER_HTTP_LIMITS.maxResponseBodyBytes - 6177);
  assert.equal(Buffer.byteLength(canonicalize(baseAnswerOf(largest.answer))), 518_111, 'the largest decorated answer is kept');
  assert.ok(Buffer.byteLength(largest.answer.text) <= DACS_SELLER_HTTP_LIMITS.maxResponseBodyBytes);
  assert.deepEqual([largest.row.text, w.spy.answerSigns], [largest.answer.text, 1], 'the stored row is read back whole');
  await peerVerifies(w, largest.answer);
  for (const [size, leg] of [[518_112, 'one byte over the bound'], [524_188, 'under the response limit, over the bound'], [600_000, 'over the response limit']]) {
    plain(await committed(s, h, `TEST-commit-${size}`, size), leg);
  }

  // A replay after a restart that keeps the pointer option returns the stored bytes and looks nothing up.
  await restart(w, pointed);
  for (const [requestId, { answer }] of [['TEST-commit', first], ['TEST-commit-largest', largest]]) {
    w.reset();
    assert.deepEqual(sentAnswer(await send(w, commitment(s, requestId, h))), sentAnswer(answer), requestId);
    assert.deepEqual([pointer.lookups, w.spy.answerSigns, w.spy.dispatches], [[], 0, 0], requestId);
  }

  // The credit check leaves the commitment pending with an unsigned answer.
  const unpaid = await mint(w, 3), { h: unpaidHash } = await proposeAndAnchor(w, unpaid), unpaidCommit = commitment(unpaid, 'TEST-commit-3', unpaidHash);
  // The order as the commit left it, at the credit check.
  let made = null;
  const uncredited = await committed(unpaid, unpaidHash, 'TEST-commit-3', 'canned', () => { made = w.order(unpaid.jobId); throw new Error('TEST the credit check refuses'); });
  assert.deepEqual([w.spy.answerSigns, baseCalls(w, 'commit')], [1, 1]);
  await assertUndecided(w, { body: unpaidCommit, answer: uncredited.answer, base: [503, 'operation_uncertain'], before: made }, 'the refused credit check');
  assert.deepEqual([uncredited.row.state, uncredited.row.status], ['pending', null]);
  assert.equal(w.base.agent.retainsCommitmentWork(unpaid.jobId), true);
  const rows = commandRows(w);
  const retry = await retryRetainedCommitment(w, unpaidCommit, rows);
  assert.deepEqual(await retryRetainedCommitment(w, unpaidCommit, rows), retry);
  w.reset();
  const commits = w.base.commits.length, newCommit = commitment(unpaid, 'TEST-commit-3-new', unpaidHash);
  await assertUndecided(w, { body: newCommit, answer: await send(w, newCommit), base: [503, 'seller_effect_pending'], before: made }, 'a new request ID');
  assert.deepEqual([w.spy.signer.length, baseCalls(w, 'commit'), w.base.commits.length - commits], [1, 0, 0]);
});

test('a delegated host installs all nine command handlers and connects the commands path', async (t) => {
  const w = await purchaseWorld(t);
  const labels = ['commitment', 'context', 'contextChallenge', 'countersignature', 'bundleRequest', 'payment', 'proposal'].sort();
  assert.deepEqual(Object.keys(w.seen.option).sort(), ['command', 'handlers']);
  assert.equal(w.seen.option.command, w.seen.returned.command, 'the factory\'s own command, unwrapped');
  assert.deepEqual(Object.keys(w.seen.option.handlers).sort(), [...DELEGATED_COMMAND_ROUTES].sort());
  assert.deepEqual(Object.keys(w.seen.options.rows).sort(), labels);
  assert.deepEqual(Object.fromEntries(Object.entries(w.seen.options.rows).map(([label, row]) => [label, Object.keys(row).sort()])), {
    contextChallenge: ['afterEffect', 'handler', 'path', 'rebuild', 'shape'], context: ['handler', 'path', 'rebuild', 'shape'],
    proposal: ['afterEffect', 'handler', 'path', 'precheck', 'rebuild'], commitment: ['afterEffect', 'handler', 'path', 'precheck', 'rebuild'],
    payment: ['afterEffect', 'handler', 'path', 'precheck', 'rebuild'], bundleRequest: ['handler', 'path', 'rebuild'], countersignature: ['handler', 'path', 'rebuild'] });

  // A context payload is refused by its row's shape before the capability gate reads anything.
  const gated = await mint(w, 1);
  w.reset();
  refused(await send(w, contextCommand(gated, CHALLENGE, 'TEST-challenge-shape', { extra: 1 })), 400, 'bad_request', 'a context payload');
  assert.equal(w.spy.gate.length, 0);
  // Each of the nine paths reaches its handler or its row's gate, never the refusal of a path with no handler.
  const answers = {};
  for (const [route, payload] of [[PROPOSALS, await proposalOf(w, gated)], [COMMITMENTS, { jobId: gated.jobId }], [PAYMENTS, { jobId: gated.jobId }]]) {
    answers[route] = await send(w, effectCommand(gated, route, `TEST-${route.split('/').pop()}`, payload));
  }
  // The context commands answer 200 (openContext); the bundle and buyer-copy routes of a job with no commitment get the wire's refusal.
  const s = await mint(w, 2), { request, h } = await proposeAndAnchor(w, s);
  for (const route of [STATE, BUYER_COPY, BUNDLE_REQUEST, COUNTERSIGNATURE]) {
    const payload = [STATE, BUYER_COPY].includes(route) ? { transportIdentity: request.transportIdentity } : { jobId: s.jobId };
    answers[route] = await send(w, effectCommand(s, route, `TEST-${route.split('/').pop()}`, payload, h));
  }
  assert.deepEqual([answers[PROPOSALS].json.error, answers[COMMITMENTS].json.error, answers[PAYMENTS].json.error, answers[STATE].status],
    ['session_context_required', 'session_agreement_unbound', 'session_agreement_unbound', 200]);
  for (const route of [BUYER_COPY, BUNDLE_REQUEST, COUNTERSIGNATURE]) {
    assert.ok(!['seller_session_identity_required', 'session_scope_refused'].includes(answers[route].json?.error), `${route}: ${answers[route].text}`);
  }

  // Regression coverage: a host without delegated sessions answers the commands path as an ordinary host does.
  await w.running().close();
  await w.start({ withoutCustody: true });
  refused(await send(w, { requestId: 'TEST' }), 404, 'not_found', 'an ordinary host');
});
