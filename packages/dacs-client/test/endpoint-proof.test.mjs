import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as turn } from 'node:timers/promises';
import * as wire from '@kynesyslabs/dacs/wire';
import { answer, createListingEligibilityReader, discoveryWorld, ENDPOINT, FIXED_TEXT, obtainEndpointProof, serveDiscovery, T0 } from './helpers/discovery-fixture.mjs';
import { SellerHttpsConnectorError } from '../src/dacs/seller-https-connector.mjs';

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
