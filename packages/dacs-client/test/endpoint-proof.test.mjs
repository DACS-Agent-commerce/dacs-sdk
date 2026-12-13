// The admission hook installs before any client source loads.
import { purchase, setPurchaseAdmission, startWorld, world, FIXTURE_RECEIPT_LIMITS } from './helpers/wire-client-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as turn } from 'node:timers/promises';
import * as wire from '@kynesyslabs/dacs/wire';
import { answer, createListingEligibilityReader, discoveryWorld, ENDPOINT, FIXED_TEXT, obtainEndpointProof, serveDiscovery, T0 } from './helpers/discovery-fixture.mjs';
import { answerDiscovery } from './helpers/discovery-connector-loader.mjs';
import { JOB } from './helpers/wire-client-fixture.mjs';
import { SellerHttpsConnectorError } from '../src/dacs/seller-https-connector.mjs';
// Loaded once the fixture installed the admission hook: their static imports would otherwise load client modules before it.
const { committedRequests, competingWrite, PAYMENT_RECHECK, recordPreparations, requestMembers, sellerFlow } = await import('./helpers/stored-request-flows.mjs');
const { bodyFor, nonce, PATHS } = await import('./helpers/stored-request-fixture.mjs');
const { createBuyerChainReadback } = await import('../src/dacs/buyer-chain-readback.mjs');
const { createCommitmentReceiptReader } = await import('../src/dacs/commitment-receipt-reader.mjs');
const { committedSellerWire } = await import('./helpers/committed-seller-wire.mjs');

const MAX_DISCOVERY_BYTES = wire.DACS_SELLER_HTTP_LIMITS.maxDiscoveryBytes;
const DISCOVERY_DEADLINE_MS = 15_000;
const wireRefusal = (code, status) => (error) => error instanceof wire.WireError && error.code === code && (status === undefined || error.status === status);
const connectorRefusal = (phase, causeCode) => (error) => error instanceof SellerHttpsConnectorError && error.phase === phase && error.causeCode === causeCode;
const readerFor = (world) => createListingEligibilityReader({ verifier: world.verifier, service: FIXED_TEXT });

test('Listing endpoints spelled without a trailing slash, in upper case or with the default port pass only with a byte-identical discovery value', async (t) => {
  let served;
  const seen = await serveDiscovery(t, (req, res) => answer(served)(req, res));
  for (const [spelled, otherSpelling] of [
    [ENDPOINT, `${ENDPOINT}/`],
    ['https://SELLER.example.test', ENDPOINT],
    [`${ENDPOINT}:443`, ENDPOINT],
  ]) {
    const world = await discoveryWorld({ publicEndpoint: spelled });
    served = await world.document();
    const { proof, readListingEligibility } = await world.obtain(readerFor(world));
    assert.equal(proof.payload.publicEndpoint, spelled);
    assert.equal(proof.ready, true);
    assert.equal(typeof readListingEligibility, 'function');
    served = await world.document({ publicEndpoint: otherSpelling });
    await assert.rejects(world.obtain(readerFor(world)), wireRefusal('discovery_endpoint_mismatch'));
  }
  assert.ok(seen.requests.every((request) => request.method === 'GET' && request.path === wire.DACS_SELLER_DISCOVERY_PATH && request.headers.accept === 'application/json'));
  assert.equal(seen.requests.length, 6);
});

test('endpoints with path, query, fragment, credentials or trailing junk are refused before any connection', async (t) => {
  const world = await discoveryWorld();
  const seen = await serveDiscovery(t, answer(await world.document()));
  const malformed = [`${ENDPOINT}/path`, `${ENDPOINT}?a=1`, `${ENDPOINT}#f`, 'https://user:pw@seller.example.test', 'http://seller.example.test',
    'https:seller.example.test', `${ENDPOINT} `, `${ENDPOINT}\\`, `${ENDPOINT}//`];
  for (const publicEndpoint of malformed) {
    await assert.rejects(world.obtain(readerFor(world), { listing: { ...world.listing, publicEndpoint } }), connectorRefusal('admit', 'address'), publicEndpoint);
  }
  assert.deepEqual({ lookups: seen.lookups, connections: seen.connections, requests: seen.requests.length, reads: world.verifier.queries.length }, { lookups: 0, connections: 0, requests: 0, reads: 0 });
});

test('discovery over 16 KiB declared or streamed is refused before decode as oversized', async (t) => {
  const world = await discoveryWorld();
  const oversized = Buffer.alloc(MAX_DISCOVERY_BYTES + 1, 0x20);
  let declared = true;
  const seen = await serveDiscovery(t, (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', ...(declared ? { 'content-length': String(oversized.length) } : {}) });
    res.end(oversized);
  });
  await assert.rejects(world.obtain(readerFor(world)), connectorRefusal('response-headers', 'oversized'));
  declared = false;
  await assert.rejects(world.obtain(readerFor(world)), connectorRefusal('response-body', 'oversized'));
  assert.equal(seen.requests.length, 2);
  assert.equal(world.verifier.queries.length, 0);
});

test('a slow discovery reply times out at 15,000 ms with cause timeout (mock timers)', async (t) => {
  const world = await discoveryWorld();
  let reached;
  const requestReached = new Promise((resolve) => { reached = resolve; });
  await serveDiscovery(t, () => reached());
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let settled = false;
  const pending = world.obtain(readerFor(world));
  pending.catch(() => {}).finally(() => { settled = true; });
  await requestReached;
  t.mock.timers.tick(DISCOVERY_DEADLINE_MS - 1);
  await turn();
  assert.equal(settled, false);
  t.mock.timers.tick(1);
  await assert.rejects(pending, (error) => error instanceof SellerHttpsConnectorError && error.causeCode === 'timeout');
  assert.equal(world.verifier.queries.length, 0);
});

test('duplicate member, non-NFC string, wrong content type and non-object discovery are refused with distinct causes', async (t) => {
  // The Listing names its endpoint in NFC; the discovery bytes below carry the same text in NFD.
  const world = await discoveryWorld({ publicEndpoint: 'https://café.example.test' });
  let reply;
  await serveDiscovery(t, (req, res) => reply(req, res), { host: 'xn--caf-dma.example.test' });
  const signed = Buffer.from(await world.document()).toString('utf8');
  const refusals = [];
  for (const [respond, refused] of [
    [answer(signed.replace('{"payload":', '{"signature":"x","payload":')), wireRefusal('discovery_json_rejected')],
    [answer(signed.replace('café', 'café')), wireRefusal('discovery_endpoint_mismatch')],
    [answer(signed, { headers: { 'content-type': 'text/json' } }), wireRefusal('discovery_content_type_invalid', 503)],
    [answer('[]'), wireRefusal('discovery_invalid')],
  ]) {
    reply = respond;
    await assert.rejects(world.obtain(readerFor(world)), (error) => { refusals.push(`${error.code}/${error.cause?.code ?? ''}`); return refused(error); });
  }
  assert.equal(refusals[0], 'discovery_json_rejected/DUPLICATE-MEMBER');
  assert.equal(new Set(refusals).size, 4);
  reply = answer(signed, { headers: { 'content-type': 'Application/JSON; charset=utf-8' } });
  assert.equal((await world.obtain(readerFor(world))).proof.ready, true);
});

test('a redirect on discovery is refused and never followed', async (t) => {
  const world = await discoveryWorld();
  const seen = await serveDiscovery(t, answer('', { status: 302, headers: { location: `https://other.example.test${wire.DACS_SELLER_DISCOVERY_PATH}` } }));
  await assert.rejects(world.obtain(readerFor(world)), wireRefusal('discovery_status_invalid', 503));
  assert.deepEqual({ connections: seen.connections, requests: seen.requests.length, reads: world.verifier.queries.length }, { connections: 1, requests: 1, reads: 0 });
});

test('direct `obtainEndpointProof` calls receiving 201, 404 and 503 from the HTTPS rig each throw `WireError(\'discovery_status_invalid\',503)` before wire decode, with no second request; replacing the status check makes the signed 201 fixture pass', async (t) => {
  const world = await discoveryWorld();
  const signed = await world.document();
  let status;
  const seen = await serveDiscovery(t, (req, res) => answer(signed, { status })(req, res));
  for (status of [201, 404, 503]) {
    await assert.rejects(obtainEndpointProof({ listing: world.listing, binding: world.binding, local: { ...world.local }, now: () => T0, readListingEligibility: readerFor(world) }),
      wireRefusal('discovery_status_invalid', 503));
  }
  assert.equal(seen.requests.length, 3);
  assert.equal(world.verifier.queries.length, 0);
  const proof = await wire.verifyEndpointProof(signed, { listing: world.listing, binding: world.binding, local: { ...world.local }, now: T0, readListingEligibility: readerFor(world) });
  assert.equal(proof.ready, true);
});

// ------------------------------------------------------------------------------------- the production Start and its proof session

const PROOF_LIFETIME_MS = 600_000;
const OFFLINE_AGREEMENT_MODE = 'dacs-sr2-wallet-agreement';
const refused = (expected) => (error) => [error, error?.cause].some((value) => value?.code === expected);
// What a Start world has done: discovery reads, the host verifier's Listing reads, key signatures, seller POSTs and saved wallet messages.
const startCounts = (s) => ({ reads: s.p.discovery.reads.length, listingReads: s.p.factory.listingVerifier.queries.length, keyCalls: s.w.state.signs.length, posts: s.posts.length,
  delegationMessage: s.p.get().state.protocol.delegationMessage !== undefined, identity: s.p.get().state.protocol.identity !== undefined });
// Moves the stored purchase on as another request would (a protocol revision and progress step), changing `protocol` members.
function moveOn(s, protocol = {}) {
  const saved = s.p.get(), p = saved.state.protocol;
  s.p.ops.transition(saved.id, saved.status, saved.status, { state: { protocol: { ...p, ...protocol, revision: (p.revision ?? 0) + 1, progressGeneration: (p.progressGeneration ?? p.revision ?? 0) + 1 } }, event: 'TEST-moved', data: {} });
}

test('a new purchase verifies the endpoint proof before the delegation signature and the first seller request', async (t) => {
  const s = await startWorld(t);
  let atRead;
  s.w.state.discoveryGate = () => { atRead ??= startCounts(s); };
  const { delegation } = await s.start();
  assert.deepEqual(atRead, { reads: 1, listingReads: 0, keyCalls: 0, posts: 0, delegationMessage: false, identity: false }, 'discovery is read before any wallet message exists');
  assert.ok(delegation.message);
  await s.accept(delegation.message);
  assert.deepEqual({ reads: s.p.discovery.reads.length, posts: s.posts.length, keyCalls: s.w.state.signs.length }, { reads: 1, posts: 1, keyCalls: 1 });
});

test('a valid document from the Listing seller yields a proof that signs the purchase requests', async (t) => {
  const s = await startWorld(t);
  const { delegation } = await s.start();
  await s.accept(delegation.message);
  const challenge = JSON.parse(Buffer.from(s.posts[0].headers[wire.DACS_SELLER_HTTP_HEADER], 'base64url')).payload;
  assert.deepEqual({ path: challenge.path, seller: challenge.seller, listingPin: challenge.listingPin }, { path: wire.DACS_SELLER_HTTP_PATHS.contextChallenge,
    seller: s.w.seller.claim, listingPin: s.p.get().terms.listing });
  assert.ok(s.p.get().state.protocol.identity, 'the seller accepted the signed challenge request and the presentation was built');
});

test('the request target is the chain Listing endpoint and a different Directory or discovery value never changes it', async (t) => {
  const s = await startWorld(t);
  const listingEndpoint = s.p.get().state.protocol.listing.seller.publicEndpoint;
  const { delegation } = await s.start();
  await s.accept(delegation.message);
  assert.deepEqual(s.p.discovery.reads.map(({ origin, path, method }) => ({ origin, path, method })), [{ origin: listingEndpoint, path: wire.DACS_SELLER_DISCOVERY_PATH, method: 'GET' }]);
  // A discovery document naming another endpoint is refused; the next purchase's reads still go to its own Listing endpoint.
  const other = await startWorld(t);
  const seen = answerDiscovery(t, { binding: other.w.binding, local: other.w.local, signer: other.w.seller, listingPin: other.p.get().terms.listing, publicEndpoint: 'https://other.example.test', now: () => other.w.state.time });
  await assert.rejects(other.start(), refused('discovery_endpoint_mismatch'));
  assert.deepEqual(seen.reads.map(({ origin }) => origin), [other.p.get().state.protocol.listing.seller.publicEndpoint]);
  assert.deepEqual({ posts: other.posts.length, delegationMessage: other.p.get().state.protocol.delegationMessage }, { posts: 0, delegationMessage: undefined });
});

test('the production Start action given a valid seller-signed ready false document verifies discovery, then refuses seller_not_ready as OperationError with zero wallet, delegation and presentation signatures and no seller POST', async (t) => {
  const s = await startWorld(t);
  s.w.state.discoveryReady = false;
  await assert.rejects(s.start(), (error) => error.name === 'OperationError' && error.code === 'seller_not_ready');
  assert.deepEqual(startCounts(s), { reads: 1, listingReads: 1, keyCalls: 0, posts: 0, delegationMessage: false, identity: false });
});

test('the same Start action given a ready true document reaches the delegation signature', async (t) => {
  const s = await startWorld(t);
  const { delegation } = await s.start();
  assert.ok(delegation.message.startsWith(wire.DACS_SELLER_HTTP_DOMAINS.delegation));
  assert.deepEqual(startCounts(s), { reads: 1, listingReads: 2, keyCalls: 0, posts: 0, delegationMessage: true, identity: false });
});

test('a repeated in-process Start rechecks current Listing eligibility against a still-valid proof without a second GET; a stale-state retry does not fetch twice', async (t) => {
  const s = await startWorld(t);
  // The first Start loses a save to another request while it reads discovery, so its step answers again from the stored purchase.
  s.w.state.discoveryGate = () => { s.w.state.discoveryGate = null; moveOn(s); };
  const first = await s.start(s.p.get());
  assert.ok(first.delegation.message);
  assert.deepEqual({ reads: s.p.discovery.reads.length, listingReads: s.p.factory.listingVerifier.queries.length }, { reads: 1, listingReads: 2 });
  const again = await s.start();
  assert.equal(again.delegation.message, first.delegation.message);
  assert.deepEqual({ reads: s.p.discovery.reads.length, listingReads: s.p.factory.listingVerifier.queries.length }, { reads: 1, listingReads: 3 }, 'a fresh Listing read, no second GET');
});

test('a repeat Start whose fresh Listing read outlives the retained proof reads discovery again once and still returns the delegation message', async (t) => {
  const s = await startWorld(t);
  const first = await s.start();
  assert.ok(first.delegation.message);
  // The retained proof has 1 ms left when the repeat Start begins; the fresh Listing read finishes 2 ms later.
  s.w.state.time = T0 + PROOF_LIFETIME_MS - 1;
  const verify = s.p.factory.listingVerifier.verify.bind(s.p.factory.listingVerifier);
  s.p.factory.listingVerifier.verify = async (query) => {
    const result = await verify(query);
    s.w.state.time += 2;
    return result;
  };
  const again = await s.start();
  assert.ok(again.delegation.message);
  assert.deepEqual({ reads: s.p.discovery.reads.length, listingReads: s.p.factory.listingVerifier.queries.length }, { reads: 2, listingReads: 5 }, 'one fresh discovery GET and its check after the proof expired during the Listing read');
});

test('a repeat acceptance whose fresh Listing read outlives the retained proof reads discovery again once before the challenge request', async (t) => {
  const s = await startWorld(t);
  const { delegation } = await s.start();
  // The retained proof has 1 ms left when the acceptance begins; the fresh Listing read finishes 2 ms later.
  s.w.state.time = T0 + PROOF_LIFETIME_MS - 1;
  const verify = s.p.factory.listingVerifier.verify.bind(s.p.factory.listingVerifier);
  s.p.factory.listingVerifier.verify = async (query) => {
    const result = await verify(query);
    s.w.state.time += 2;
    return result;
  };
  await s.accept(delegation.message);
  assert.deepEqual({ reads: s.p.discovery.reads.length, posts: s.posts.length }, { reads: 2, posts: 1 }, 'one fresh discovery GET before the challenge request');
});

test('a delayed first signature rechecks proof validity and eligibility and refetches once on expiry before prompting', async (t) => {
  const s = await startWorld(t);
  await s.start();
  s.w.state.time += PROOF_LIFETIME_MS + 1;
  const { delegation } = await s.start();
  assert.ok(delegation.message);
  assert.deepEqual({ reads: s.p.discovery.reads.length, listingReads: s.p.factory.listingVerifier.queries.length }, { reads: 2, listingReads: 4 });
});

test('a first Start whose discovery verification read outlives the proof reads discovery again once before returning the delegation message', async (t) => {
  const s = await startWorld(t);
  // The proof has 1 ms left when its verification's Listing read finishes 2 ms later.
  let advanced = false;
  const verify = s.p.factory.listingVerifier.verify.bind(s.p.factory.listingVerifier);
  s.p.factory.listingVerifier.verify = async (query) => {
    const result = await verify(query);
    if (!advanced) { advanced = true; s.w.state.time = T0 + PROOF_LIFETIME_MS + 1; }
    return result;
  };
  const { delegation } = await s.start();
  assert.ok(delegation.message);
  assert.deepEqual({ reads: s.p.discovery.reads.length, listingReads: s.p.factory.listingVerifier.queries.length }, { reads: 2, listingReads: 4 },
    'one fresh discovery GET after the proof expired during its verification read');
});

test('a Start whose refreshed proof expires during its own verification read refuses instead of returning the delegation message', async (t) => {
  const s = await startWorld(t);
  // The first proof has 1 ms left when its verification's Listing read finishes 2 ms later, so it is read again once; the
  // replacement proof then expires during its own verification Listing read.
  let reads = 0;
  const verify = s.p.factory.listingVerifier.verify.bind(s.p.factory.listingVerifier);
  s.p.factory.listingVerifier.verify = async (query) => {
    const result = await verify(query);
    reads += 1;
    if (reads === 1) s.w.state.time = T0 + PROOF_LIFETIME_MS + 1;
    if (reads === 3) s.w.state.time += PROOF_LIFETIME_MS + 1;
    return result;
  };
  await assert.rejects(s.start(), (error) => error.code === 'discovery_expired');
  assert.equal(s.p.get().state.protocol.delegationMessage, undefined, 'no delegation message under the expired replacement proof');
  assert.deepEqual({ reads: s.p.discovery.reads.length, listingReads: s.p.factory.listingVerifier.queries.length }, { reads: 2, listingReads: 4 },
    'the replacement was checked, not read a second time');
});

test('an acceptance whose retained proof has expired reads discovery again and refuses a refreshed proof that is not current before accepting the delegation', async (t) => {
  const s = await startWorld(t);
  const { delegation } = await s.start();
  // The retained proof is dropped at lookup, so the acceptance reads discovery; that proof has 1 ms left when its
  // verification's Listing read finishes 2 ms later, and the replacement read finds the seller not ready.
  s.w.state.time += PROOF_LIFETIME_MS + 1;
  let advanced = false;
  const verify = s.p.factory.listingVerifier.verify.bind(s.p.factory.listingVerifier);
  s.p.factory.listingVerifier.verify = async (query) => {
    const result = await verify(query);
    if (!advanced) { advanced = true; s.w.state.time += PROOF_LIFETIME_MS + 1; s.w.state.discoveryReady = false; }
    return result;
  };
  await assert.rejects(s.accept(delegation.message), (error) => error.code === 'seller_not_ready');
  assert.equal(s.p.get().state.protocol.sessionDelegation?.signature, undefined, 'no delegation was accepted under the expired proof');
  assert.deepEqual({ reads: s.p.discovery.reads.length, posts: s.posts.length }, { reads: 3, posts: 0 });
});

test('a Start that reads discovery again because the retained proof was not ready checks the newly ready proof and reads discovery once more when it expired', async (t) => {
  const s = await startWorld(t);
  s.w.state.discoveryReady = false;
  await assert.rejects(s.start(), (error) => error.code === 'seller_not_ready');
  // The seller is ready now; the refresh's proof has 1 ms left when its verification's Listing read finishes 2 ms later.
  s.w.state.discoveryReady = true;
  let advanced = false;
  const verify = s.p.factory.listingVerifier.verify.bind(s.p.factory.listingVerifier);
  s.p.factory.listingVerifier.verify = async (query) => {
    const result = await verify(query);
    if (!advanced) { advanced = true; s.w.state.time += PROOF_LIFETIME_MS + 1; }
    return result;
  };
  const { delegation } = await s.start();
  assert.ok(delegation.message);
  assert.deepEqual({ reads: s.p.discovery.reads.length, listingReads: s.p.factory.listingVerifier.queries.length }, { reads: 3, listingReads: 5 },
    'one fresh discovery GET and its check after the newly ready proof expired during its verification read');
});

test('with purchases admitted, the test hook re-holds the client and no discovery fetch occurs', async (t) => {
  const s = await startWorld(t);
  setPurchaseAdmission('held');
  await assert.rejects(s.start(), refused('profile_not_admitted'));
  assert.deepEqual(startCounts(s), { reads: 0, listingReads: 0, keyCalls: 0, posts: 0, delegationMessage: false, identity: false });
});

test('production Start with an admitted Listing fetches discovery and reaches delegation while the test hook re-holds admission and fetches nothing', async (t) => {
  const s = await startWorld(t);
  const { delegation } = await s.start();
  assert.ok(delegation.message);
  assert.equal(s.p.discovery.reads.length, 1);
  const held = await startWorld(t);
  setPurchaseAdmission('held');
  await assert.rejects(held.start(), refused('profile_not_admitted'));
  assert.equal(held.p.discovery.reads.length, 0);
});

test('a verified Listing with missing or non-public publicEndpoint refuses prepare as seller_agent_unavailable before sellerEndpointOrigin, wallet messages, discovery or POST; reverting the guard exposes the wrong code and fails', async (t) => {
  const { compositionWorld } = await import('./helpers/public-composition-world.mjs');
  for (const publicEndpoint of [null, 'http://seller.example.test', 'https://seller.example.test/agent', 'https://user:pw@seller.example.test']) {
    setPurchaseAdmission('testnet-tp1');
    t.after(() => setPurchaseAdmission('held'));
    const composed = await compositionWorld(t, { publicEndpoint });
    const before = composed.tableCounts();
    await assert.rejects(composed.prepare(), (error) => error.code === 'seller_agent_unavailable', String(publicEndpoint));
    assert.deepEqual({ tables: composed.tableCounts(), reads: composed.counters.sellerLookups }, { tables: before, reads: 0 }, String(publicEndpoint));
  }
});

test('an expired proof between the returned delegation message and acceptance of its buyer signature triggers a newly signed discovery GET; a newly returned ready:false refuses before delegation acceptance or challenge creation, with no seller POST', async (t) => {
  const s = await startWorld(t);
  const { delegation } = await s.start();
  s.w.state.time += PROOF_LIFETIME_MS + 1;
  s.w.state.discoveryReady = false;
  await assert.rejects(s.accept(delegation.message), (error) => error.code === 'seller_not_ready');
  const p = s.p.get().state.protocol;
  assert.deepEqual({ reads: s.p.discovery.reads.length, posts: s.posts.length, accepted: p.sessionDelegation.signature, challengeScope: p.challengeScope },
    { reads: 2, posts: 0, accepted: undefined, challengeScope: undefined });
});

// A Start world whose purchase was started once: its proof session is in the service's map.
async function startedOnce(t) {
  const s = await startWorld(t);
  await s.start();
  return s;
}
const setTerms = (s, terms) => s.p.db.prepare('UPDATE operations SET terms = ? WHERE id = ?').run(JSON.stringify(terms), s.p.op.id);

test('a retained purchase whose Listing pin changes cannot reuse its old process-local proof; the next eligible Start gets a new discovery GET, and an expired session is dropped at lookup', async (t) => {
  const changed = await startedOnce(t), terms = changed.p.get().terms;
  setTerms(changed, { ...terms, listing: { ...terms.listing, version: terms.listing.version + 1 } });
  // The seller's documents name the old pin, so the new read is refused; what matters is that it was made.
  await changed.start().catch(() => {});
  assert.equal(changed.p.discovery.reads.length, 2, 'a changed pin reads discovery again');
  const expired = await startedOnce(t);
  expired.w.state.time += PROOF_LIFETIME_MS;
  await expired.start();
  assert.equal(expired.p.discovery.reads.length, 2, 'an expired session is dropped and read again');
  const control = await startedOnce(t);
  await control.start();
  assert.equal(control.p.discovery.reads.length, 1, 'an unchanged, current session is reused');
});

test('constructing the factory with dacsProtocol.sellerEndpoint throws TypeError(\'sellerEndpoint is no longer accepted\') with nothing fetched or saved; the same construction without it is the active control; reverting the rejection fails', async (t) => {
  const s = await startWorld(t);
  const { createProtocolPurchases } = await import('../src/index.mjs');
  const { createSqlitePurchaseStore } = await import('../src/seams/purchase-store-not-wired.mjs');
  const options = { db: s.p.db, ops: s.p.ops, admission: s.w.admission, now: () => s.w.state.time, store: createSqlitePurchaseStore(),
    coordinates: { unresolvedForSender: () => [] }, buyerAccess: { assertWallet() {} }, feeCeilingOs: '50000000000', chain: { getTransactionFees: async () => 1n }, ...FIXTURE_RECEIPT_LIMITS, ...s.p.factory };
  const before = JSON.stringify(s.p.get());
  assert.throws(() => createProtocolPurchases({ ...options, dacsProtocol: { ...s.p.config, sellerEndpoint: () => 'https://seller.example.test' } }),
    (error) => error instanceof TypeError && error.message === 'sellerEndpoint is no longer accepted');
  assert.deepEqual({ reads: s.p.discovery.reads.length, row: JSON.stringify(s.p.get()) }, { reads: 0, row: before });
  assert.equal(typeof createProtocolPurchases({ ...options, dacsProtocol: s.p.config }).identityRequest, 'function');
});

test('with listingVerifier or service missing, supportsMode is false and prepare throws dacs_protocol_unavailable with no discovery GET; with both present it is the active control; accepting the old callback as enough fails', async (t) => {
  const w = await world(t);
  const p = await purchase(t, w, { paid: true });
  const { createProtocolPurchases } = await import('../src/index.mjs');
  const { createSqlitePurchaseStore } = await import('../src/seams/purchase-store-not-wired.mjs');
  const { createPurchaseService } = await import('../src/purchases.mjs');
  const build = (factory) => createProtocolPurchases({ db: p.db, ops: p.ops, admission: w.admission, now: () => w.state.time, store: createSqlitePurchaseStore(),
    coordinates: { unresolvedForSender: () => [] }, buyerAccess: { assertWallet() {} }, feeCeilingOs: '50000000000', chain: { getTransactionFees: async () => 1n }, ...FIXTURE_RECEIPT_LIMITS,
    dacsProtocol: p.config, ...factory });
  const { listingVerifier, service } = p.factory;
  for (const factory of [{ service }, { listingVerifier }, {}]) {
    const protocol = build(factory);
    assert.equal(protocol.supportsMode(OFFLINE_AGREEMENT_MODE), false, Object.keys(factory).join(',') || 'neither');
    const purchases = createPurchaseService({ db: p.db, ops: p.ops, coordinates: { get: () => null }, protocol, chain: { getTransactionFees: async () => 1n }, config: {}, store: createSqlitePurchaseStore(),
      now: () => w.state.time, purposes: { APPROVE_PURCHASE: 'TEST-approve' }, accounts: { listWallets: () => [{ address: w.buyer.address }] } });
    await assert.rejects(purchases.prepare({ accountId: p.op.accountId, listingId: 'TEST', version: 1, seller: w.seller.claim, idempotencyKey: `TEST-${Object.keys(factory).join('-')}`,
      walletAddress: w.buyer.address, protocol: OFFLINE_AGREEMENT_MODE }), refused('dacs_protocol_unavailable'));
  }
  assert.equal(build({ listingVerifier, service }).supportsMode(OFFLINE_AGREEMENT_MODE), true, 'both inputs: the active control');
  assert.equal(p.discovery.reads.length, 0);
});

test('a session is dropped at lookup for each of terminal purchase, abandoned purchase, changed binding, changed endpoint and changed pin, each paired with an active control that reuses it with no second GET; removing any one branch changes the discovery count and fails; only state written by current code is used', async (t) => {
  // Changed binding: a Start under another actor connection is refused by the admission check before any lookup or read.
  const refusedStart = await startedOnce(t);
  refusedStart.w.local.connectionId = 'TEST-other-connection';
  await assert.rejects(refusedStart.start(), refused('profile_not_admitted'));
  assert.equal(refusedStart.p.discovery.reads.length, 1, 'a Start refused at admission reads nothing');
  // The connection changes after the admission check, at the session lookup itself: the session is dropped and discovery is read again.
  // The lookup's own clock read is where the connection changes.
  const binding = await startedOnce(t), time = binding.w.state.time;
  Object.defineProperty(binding.w.state, 'time', { configurable: true, get() {
    if (new Error().stack.includes('retainedSession')) binding.w.local.connectionId = 'TEST-other-connection';
    return time;
  } });
  await binding.start().catch(() => {});
  assert.equal(binding.p.discovery.reads.length, 2, 'changed binding');
  // Changed endpoint: the retained Listing names another endpoint.
  const endpoint = await startedOnce(t), listing = endpoint.p.get().state.protocol.listing;
  moveOn(endpoint, { listing: { ...listing, seller: { ...listing.seller, publicEndpoint: 'https://seller2.example.test' } } });
  await endpoint.start().catch(() => {});
  assert.equal(endpoint.p.discovery.reads.length, 2, 'changed endpoint');
  assert.equal(endpoint.p.discovery.reads[1].origin, 'https://seller2.example.test');
  // Changed pin.
  const pin = await startedOnce(t), terms = pin.p.get().terms;
  setTerms(pin, { ...terms, listing: { ...terms.listing, contentHash: 'f'.repeat(64) } });
  await pin.start().catch(() => {});
  assert.equal(pin.p.discovery.reads.length, 2, 'changed pin');
  // Terminal and abandoned purchases: a Start that read the purchase before it ended still reaches the lookup, which drops the ended
  // purchase's session, so the session is not reused.
  for (const [label, status] of [['terminal', 'settled_verified'], ['abandoned', 'cancelled']]) {
    const ended = await startedOnce(t), stale = ended.p.get();
    ended.p.ops.transition(stale.id, stale.status, status, { state: stale.state, event: 'TEST-ended', data: {} });
    await ended.start(stale).catch(() => {});
    assert.equal(ended.p.discovery.reads.length, 2, label);
  }
  // Abandoned by absence: the purchase row is gone when the lookup runs.
  const gone = await startedOnce(t), seen = gone.p.get();
  gone.p.db.prepare('DELETE FROM operation_events WHERE operation_id = ?').run(seen.id);
  gone.p.db.prepare('DELETE FROM operations WHERE id = ?').run(seen.id);
  await gone.start(seen).catch(() => {});
  assert.equal(gone.p.discovery.reads.length, 2, 'purchase row gone');
  // Abandoned by commitment: the purchase committed after the Start read it, so it is no longer eligible for a new-purchase request.
  const committed = await startedOnce(t), before = committed.p.get();
  moveOn(committed, { commitment: { TEST: 'committed' } });
  await committed.start(before).catch(() => {});
  assert.equal(committed.p.discovery.reads.length, 2, 'purchase committed');
  // The active control: the same purchase, unchanged, reuses its session with no second GET.
  const control = await startedOnce(t);
  await control.start();
  assert.equal(control.p.discovery.reads.length, 1, 'active control');
});

// ------------------------------------------------------------------------------------------------------- committed purchases

// Discovery answers issued this long ago expire 10 s after they are read; one step past that expires them.
const SHORT_LIVED_AGE = 590_000;
const EXPIRY_STEP = 10_001;
const DISCOVERY_LIFETIME_MS = 600_000;
// A Listing whose window ends five minutes after the stored world's clock origin, and a time after that end that is still before
// the Agreement's settle-by deadline and the session delegation's expiry (both at T0 + 599,000 ms).
const endedWindow = () => ({ notBefore: T0 - 3_600_000, notAfter: T0 + 300_000 });
const AFTER_WINDOW = T0 + 420_000;
const committedCounts = (s) => ({ reads: s.p.discovery.reads.length, listingReads: s.p.factory.listingVerifier.queries.length, keyCalls: s.w.state.signs.length, posts: s.fetches.length });
const sentTo = (s, path) => s.fetches.filter((init) => nonce(init).path === path);
const settled = (pending) => pending.then((answer) => ({ answer }), (error) => ({ error }));
// The proof request of a committed request on `path` in the stored world.
const requestOf = (s, path) => ({ path, jobId: JOB, agreementHash: s.made.agreementHash, buyer: s.w.buyer.claim });
const moveTo = (s, at) => s.advance(at - s.w.state.time);
// The receipt checks the fixture node served since `from` trace entries: each full check ends with its block read.
const receiptChecks = (node, from = 0) => node.trace.slice(from).filter((name) => name === 'getBlockByNumber').length;
const readState = (seller, s) => seller.agreementState({ jobId: JOB, buyer: s.w.buyer.claim, seller: s.w.seller.claim, agreementHash: s.made.agreementHash });
// From now on the seller's discovery answers announce `listingPin` in place of the purchase's own pin.
const announce = (t, w, publicEndpoint, listingPin) => answerDiscovery(t, { binding: w.sellerBinding, local: w.local, signer: w.seller, listingPin, publicEndpoint, now: () => w.state.time });

test('a refetched document omitting the pin is discovery_listing_missing for a new purchase and for a continuation, and chain readback still works', async (t) => {
  // A new purchase: Start reads a document with the pin; once that proof expired, the refetch before the delegation is accepted omits it.
  const start = await startWorld(t);
  const { delegation } = await start.start();
  const startPin = start.p.get().terms.listing;
  const refetched = announce(t, start.w, start.p.get().state.protocol.listing.seller.publicEndpoint, { ...startPin, contentHash: 'f'.repeat(64) });
  start.w.state.time += DISCOVERY_LIFETIME_MS + 1;
  await assert.rejects(start.accept(delegation.message), refused('discovery_listing_missing'));
  assert.deepEqual({ refetches: refetched.reads.length, keyCalls: start.w.state.signs.length, posts: start.posts.length }, { refetches: 1, keyCalls: 0, posts: 0 });

  // A continuation: its committed payment request reads discovery again, and the refetched document omits the pin.
  const outcome = {};
  const { s, node } = await committedRequests(t, async (seller, flowWorld) => {
    const listing = flowWorld.p.get().state.protocol.listing;
    outcome.reads = announce(t, flowWorld.w, listing.seller.publicEndpoint, { ...flowWorld.p.get().terms.listing, contentHash: 'f'.repeat(64) }).reads;
    outcome.payment = await settled(seller.submitPayment(bodyFor(PATHS.payments)));
  });
  assert.ok(refused('discovery_listing_missing')(outcome.payment.error), String(outcome.payment.error));
  assert.deepEqual({ refetches: outcome.reads.length, keyCalls: s.w.state.signs.length, payments: sentTo(s, PATHS.payments).length }, { refetches: 1, keyCalls: 0, payments: 0 });
  // The purchase's chain readback is untouched by the discovery refusal: the same offered receipt still authenticates on chain.
  const p = s.p.get().state.protocol, now = () => s.w.state.time;
  const reader = createCommitmentReceiptReader({ chainReadback: createBuyerChainReadback({ sourceCapability: node.sourceCapability, now }), sourceCapability: node.sourceCapability, now,
    purchase: { agreement: p.agreement.artifact, listing: p.listing, seller: s.w.seller.claim, jobId: JOB, signedProjection: node.projection } });
  assert.equal(await reader(await node.offer(), { chainIdentity: s.w.binding.profile.chainIdentity, substrate: 'demos' }), 'valid');
});

test('ready false and an ended Listing window do not cancel an authenticated committed continuation', async (t) => {
  const { s } = await sellerFlow(t, 'payment', (flowWorld) => { moveTo(flowWorld, AFTER_WINDOW); flowWorld.w.state.discoveryReady = false; }, { listingValidity: endedWindow() });
  const { listing, sessionDelegation } = s.p.get().state.protocol;
  assert.ok(s.w.state.time > listing.validity.notAfter, 'the continuation runs after the retained Listing window ended');
  assert.ok(s.w.state.time < sessionDelegation.payload.expiresAt, 'and before its session delegation expires');
  assert.deepEqual(committedCounts(s), { reads: 1, listingReads: 0, keyCalls: 1, posts: 1 });
  assert.equal(sentTo(s, PATHS.payments).length, 1, 'the payment request was signed and sent under the ready false proof');
  assert.notEqual(s.record(PATHS.payments).lastClass, 'unknown', 'and its answer was recorded');
});

test('an expired proof is refetched once at signing and after a restart the proof is fetched again before the next request', async (t) => {
  let atRefetch;
  const flow = await sellerFlow(t, 'payment', (flowWorld) => {
    flowWorld.w.state.discoveryAge = SHORT_LIVED_AGE;
    let armed = true;
    // The signing pass's final authority read names the buyer and the seller: the proof's window ends while it runs.
    flowWorld.w.state.gate = async (scope) => { if (armed && scope.participants.length === 2) { armed = false; flowWorld.w.state.time += EXPIRY_STEP; } };
    flowWorld.w.state.discoveryGate = () => { if (flowWorld.p.discovery.reads.length === 2) atRefetch = committedCounts(flowWorld); };
  });
  const { s } = flow;
  assert.deepEqual({ keyCalls: atRefetch.keyCalls, posts: atRefetch.posts }, { keyCalls: 0, posts: 0 }, 'the refused pass made no key call and no POST');
  assert.deepEqual(committedCounts(s), { reads: 2, listingReads: 0, keyCalls: 1, posts: 1 }, 'one refetch, then one signature and one POST');

  // After a clean restart the next committed request reads discovery before it is signed.
  s.w.state.gate = null;
  s.restart();
  const before = committedCounts(s);
  let signedBeforeRead;
  s.w.state.discoveryGate = () => { signedBeforeRead ??= s.w.state.signs.length > before.keyCalls; };
  await flow.rebuild().recheck(s.p.get(), PAYMENT_RECHECK);
  assert.equal(signedBeforeRead, false, 'discovery was read before the request was signed');
  assert.deepEqual(committedCounts(s), { ...before, reads: before.reads + 1, keyCalls: before.keyCalls + 1, posts: before.posts + 1 });

  await t.test('two consecutive committed requests in one process each read discovery for their own request', async (t) => {
    const reads = [];
    await committedRequests(t, async (seller, flowWorld) => {
      for (let n = 0; n < 2; n++) { await readState(seller, flowWorld); reads.push(flowWorld.p.discovery.reads.length); }
    });
    assert.deepEqual(reads, [1, 2], 'no committed session was kept for the next request');
  });

  await t.test('a second proof expiry refuses with no further refetch, key call or POST', async (t) => {
    const { s: expired } = await sellerFlow(t, 'payment', (flowWorld) => {
      flowWorld.w.state.discoveryAge = SHORT_LIVED_AGE;
      flowWorld.w.state.gate = async (scope) => { if (scope.participants.length === 2) flowWorld.w.state.time += EXPIRY_STEP; };
    });
    assert.deepEqual(committedCounts(expired), { reads: 2, listingReads: 0, keyCalls: 0, posts: 0 });
    assert.equal(expired.record(PATHS.payments), undefined, 'nothing was reserved');
  });
});

test('state and buyer-copy reads of a committed purchase carry its commitment evidence and answer after Listing expiry, a later revocation and ready false', async (t) => {
  const outcomes = [];
  let directoryReads = 0;
  const { s } = await committedRequests(t, async (seller, flowWorld) => {
    moveTo(flowWorld, AFTER_WINDOW);
    // The Directory now refuses the Listing, and the seller says it is not ready.
    flowWorld.p.factory.listingVerifier.verify = async () => { directoryReads++; throw Object.assign(new Error('TEST revoked Listing'), { code: 'listing_revoked' }); };
    flowWorld.w.state.discoveryReady = false;
    for (const [path, read] of [[PATHS.state, () => readState(seller, flowWorld)], [PATHS.bundleBuyerCopy, () => seller.confirmBuyerCopy(JOB)]]) {
      const reads = flowWorld.p.discovery.reads.length, from = flowWorld.node.trace.length;
      outcomes.push({ path, ...(await settled(read())), discovery: flowWorld.p.discovery.reads.length - reads, receiptChecks: receiptChecks(flowWorld.node, from) });
    }
  }, { listingValidity: endedWindow() });
  assert.ok(s.w.state.time > s.p.get().state.protocol.listing.validity.notAfter);
  for (const outcome of outcomes) {
    assert.equal(outcome.error, undefined, `${outcome.path}: ${outcome.error}`);
    assert.equal(outcome.discovery, 1, `${outcome.path} read its own proof`);
    assert.ok(outcome.receiptChecks >= 2, `${outcome.path} authenticated the commitment receipt at proof acquisition and again at signing`);
  }
  assert.deepEqual({ state: sentTo(s, PATHS.state).length, buyerCopy: sentTo(s, PATHS.bundleBuyerCopy).length, directoryReads, listingReads: s.p.factory.listingVerifier.queries.length },
    { state: 1, buyerCopy: 1, directoryReads: 0, listingReads: 0 });
});

test('after a restart a committed purchase takes its endpoint and pin from the retained Listing, obtains production proof with the previewed current request and receipt reader, makes no new Directory verdict and calls the supplied eligibility reader zero times; the first wire request and a competing reservation\'s winner request each equal the four proof-request members', async (t) => {
  let flowState;
  const flow = await sellerFlow(t, 'payment', (_s, state) => { flowState = state; });
  const { s, node } = flow;
  s.restart();
  const prepared = recordPreparations(flowState), before = committedCounts(s), from = node.trace.length;
  await flow.rebuild().recheck(s.p.get(), PAYMENT_RECHECK);
  const { listing } = s.p.get().state.protocol;
  assert.equal(s.p.discovery.reads.at(-1).origin, listing.seller.publicEndpoint, 'discovery is read at the retained Listing endpoint');
  assert.deepEqual(prepared, [{ path: PATHS.payments, request: requestOf(s, PATHS.payments), expired: false }], 'one proof acquisition for the previewed request');
  assert.ok(receiptChecks(node, from) >= 2, 'the receipt reader authenticated the offered commitment on the node');
  const readSites = node.trace.slice(from).filter((name) => name !== 'binding');
  assert.ok(['storage', 'getTxByHash', 'getBlockByNumber'].every((site) => readSites.includes(site)), 'the receipt reader completed its source reads on the production node owner');
  const after = committedCounts(s);
  assert.deepEqual({ reads: after.reads - before.reads, listingReads: after.listingReads, keyCalls: after.keyCalls - before.keyCalls, posts: after.posts - before.posts },
    { reads: 1, listingReads: 0, keyCalls: 1, posts: 1 });
  assert.deepEqual(requestMembers(nonce(sentTo(s, PATHS.payments).at(-1))), requestOf(s, PATHS.payments), 'the first wire request names the proof request');

  await t.test('a competing reservation\'s winner is prepared for its own request and signed once more', async (t) => {
    let winnerState;
    const competing = await sellerFlow(t, 'payment', (_s, state) => { winnerState = state; });
    const cs = competing.s, preparations = recordPreparations(winnerState), start = committedCounts(cs);
    let armed = true;
    // While the first pass signs, another request moves the purchase row on, so its reservation meets the row's newer revision.
    cs.w.state.gate = async (scope) => { if (armed && scope.participants.length === 2) { armed = false; competingWrite(cs); } };
    await competing.rebuild().recheck(cs.p.get(), PAYMENT_RECHECK);
    assert.deepEqual(preparations, [{ path: PATHS.payments, request: requestOf(cs, PATHS.payments), expired: false }, { path: PATHS.payments, request: requestOf(cs, PATHS.payments), expired: false }]);
    const end = committedCounts(cs);
    assert.deepEqual({ reads: end.reads - start.reads, keyCalls: end.keyCalls - start.keyCalls, posts: end.posts - start.posts, listingReads: end.listingReads }, { reads: 2, keyCalls: 2, posts: 1, listingReads: 0 });
    assert.deepEqual(requestMembers(nonce(sentTo(cs, PATHS.payments).at(-1))), requestOf(cs, PATHS.payments), 'the winner request names its proof request');
  });
});

// The routes a committed world sends to the real seller wire; every other request keeps the world's own seller.
const SELLER_WIRE_PATHS = new Set([PATHS.state, PATHS.bundleBuyerCopy, PATHS.payments]);

// Puts the world's seller wire, stopped or not, in front of its read and payment routes before the flow's first request.
function routeToSellerWire(t, s, state, stopped) {
  const sellerWire = committedSellerWire(t, s);
  sellerWire.setSellerStop(stopped);
  assert.equal(state.connector, undefined, 'the seller client reaches the world through its fetch');
  const own = state.fetch;
  state.fetch = (url, init) => (SELLER_WIRE_PATHS.has(new URL(url).pathname) ? sellerWire.fetch(url, init) : own(url, init));
  return sellerWire;
}

// A committed world whose service sends the state and buyer-copy reads to its seller wire, and one whose payment recheck sends
// its payment request there. Resolves the two read outcomes, each with the commitment receipt checks the fixture node served for
// it, and both seller wires.
async function committedSellerWires(t, stopped) {
  const reads = {};
  let readWire, paymentWire;
  await sellerFlow(t, 'commit', (s, state) => {
    readWire = routeToSellerWire(t, s, state, stopped);
    const read = async (send) => { const from = s.node.trace.length; return { ...(await settled(send())), receiptChecks: receiptChecks(s.node, from) }; };
    state.exchange = async ({ seller }) => {
      reads.state = await read(() => readState(seller, s));
      reads.buyerCopy = await read(() => seller.confirmBuyerCopy(JOB));
      return { disposition: 'indeterminate', stage: 'proposal', reason: 'TEST-retained' };
    };
  });
  await sellerFlow(t, 'payment', (s, state) => { paymentWire = routeToSellerWire(t, s, state, stopped); });
  return { reads, readWire, paymentWire };
}

// Each committed read was answered, and the client signed it on a commitment receipt it authenticated at the fixture node.
function assertCommittedReads(reads) {
  for (const [name, outcome] of Object.entries(reads)) {
    assert.equal(outcome.error, undefined, `${name}: ${outcome.error}`);
    assert.ok(outcome.receiptChecks >= 1, `${name} was signed on the authenticated commitment receipt`);
  }
}

test('under seller stop the committed state and buyer-copy reads answer with zero effects', async (t) => {
  const answered = (sellerWire, path) => sellerWire.seen.answers.filter((answer) => answer.path === path).map(({ status, code }) => ({ status, code }));
  let stoppedReads;
  await t.test('stopped: the reads answer through the seller verifier and the payment request is refused seller_stopped', async (t) => {
    const { reads, readWire, paymentWire } = await committedSellerWires(t, true);
    assertCommittedReads(reads);
    assert.deepEqual({ state: answered(readWire, PATHS.state), buyerCopy: answered(readWire, PATHS.bundleBuyerCopy) },
      { state: [{ status: 200, code: null }], buyerCopy: [{ status: 200, code: null }] });
    assert.ok(readWire.seen.receiptChecks >= 1, 'the seller checked the buyer-copy read\'s commitment receipt');
    assert.ok(readWire.seen.resumeHints >= 1, 'the state read asked for its resume hint');
    assert.deepEqual(answered(paymentWire, PATHS.payments), [{ status: 503, code: 'seller_stopped' }], 'the stop is live: the payment request is refused');
    for (const sellerWire of [readWire, paymentWire]) {
      assert.deepEqual(sellerWire.effects, [], 'no effect method ran');
      assert.deepEqual(sellerWire.seen.answers.map((answer) => answer.mutating), sellerWire.seen.answers.map(() => 0), 'the seller wrote nothing');
    }
    stoppedReads = reads;
  });
  await t.test('not stopped: the same reads answer the same and the payment request reaches the seller once', async (t) => {
    const { reads, paymentWire } = await committedSellerWires(t, false);
    assertCommittedReads(reads);
    assert.deepEqual(reads, stoppedReads);
    assert.deepEqual(answered(paymentWire, PATHS.payments), [{ status: 200, code: null }]);
    assert.deepEqual(paymentWire.effects, ['submitPayment']);
  });
});
