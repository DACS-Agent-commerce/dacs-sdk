import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import https from 'node:https';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { contentHash, isListing, isListingPublicEndpoint } from '@kynesyslabs/dacs';
import { withRigProfile } from '@kynesyslabs/dacs/rig';
import { DACS_SELLER_DISCOVERY_PATH, isPublicEndpoint } from '@kynesyslabs/dacs/wire';
import { createDirectoryClient } from '../../packages/dacs-client/src/dacs/directory.mjs';
import { sellerEndpointOrigin } from '../../packages/dacs-client/src/dacs/seller-http.mjs';
import { createSellerHttpsConnector } from '../../packages/dacs-client/src/dacs/seller-https-connector.mjs';
import { parseSellerConfig } from '../../packages/dacs-seller/src/cli/config.mjs';
import { postDirectoryHint } from '../../packages/dacs-seller/src/cli/directory-hint.mjs';
import { assertTp1ListingTerms } from '../../packages/dacs-seller/src/cli/listing-publish.mjs';
import { createLoopbackTestTlsMaterial } from '../../packages/dacs-client/test/helpers/loopback-test-tls.mjs';
import { completeConfig, signedListing } from '../../packages/dacs-seller/test/helpers/listing-publish-world.mjs';
import { runTestnetBuy } from '../../scripts/testnet-buy.mjs';
import { createSelectionBinder, readDiscoveryBytes } from '../../scripts/testnet-buy/buyer.mjs';
import { openPurchasePolicy, validatePurchasePolicy } from '../../scripts/testnet-buy/limits.mjs';
import { startSellerProcess } from '../../scripts/testnet-buy/seller-process.mjs';
import { fakeNode } from './fake-node.mjs';

const claim = 'did:demos:agent:' + '3'.repeat(64);
const policyFor = origin => ({ use: 'live-testnet', purpose: 'approve purchase', challengeTtlMs: 300000, handoffTtlMs: 900000, origin });
const selector = options => ({ kind: 'rig', file: options.out });
const parse = config => parseSellerConfig(Buffer.from(JSON.stringify(config)));
const discovery = publicOrigin => readDiscoveryBytes({ publicOrigin, fetchImpl: fetch, clock: { setTimer: setTimeout, clearTimer: clearTimeout } });
const send = (origin, extra = {}, connector = createSellerHttpsConnector()) => connector.send({ origin, path: DACS_SELLER_DISCOVERY_PATH,
  method: 'GET', headers: { accept: 'application/json' }, deadlineMs: 3000, maxResponseBytes: 2048, maxResponseHeaderBytes: 2048, ...extra });

test('seller config, publish, signed Listing, wire, buyer selection and transport agree on the rig seller', async t => {
  const { dir, options, endpoint } = await fakeNode(t);
  const [publicOrigin] = options.sellerOrigins, [directoryOrigin] = options.directoryOrigins;
  const tp1 = completeConfig(dir);
  const config = { ...tp1, networkProfile: selector(options), rpcUrl: endpoint, publicOrigin, directoryOrigin };
  const terms = { ...tp1.listing, publicEndpoint: publicOrigin };
  function register(listing) {
    const selection = { seller: listing.signature.signer, listingId: listing.listingId, version: listing.listingVersion };
    return createSelectionBinder({ selection }).registerVerifiedSeller({ ...selection, listing, contentHash: contentHash(listing), transactable: true }, { publicOrigin });
  }
  const listing = await withRigProfile(options.out, () => {
    assert.equal(parse(config).publicOrigin, publicOrigin);
    assert.equal(parse(config).directoryOrigin, directoryOrigin);
    assertTp1ListingTerms(terms);
    const { listing } = signedListing(config);
    assert.equal(listing.seller.publicEndpoint, publicOrigin);
    assert.ok(isListing(listing) && isListingPublicEndpoint(publicOrigin) && isPublicEndpoint(publicOrigin));
    assert.equal(register(listing).publicEndpoint, publicOrigin);
    assert.equal(sellerEndpointOrigin(publicOrigin), publicOrigin);
    for (const other of [directoryOrigin, options.rpc, 'http://127.0.0.1:123', tp1.publicOrigin, publicOrigin + '/']) {
      assert.throws(() => parse({ ...config, publicOrigin: other }));
      assert.throws(() => assertTp1ListingTerms({ ...terms, publicEndpoint: other }));
      assert.ok(!isPublicEndpoint(other) && !isListingPublicEndpoint(other));
      assert.throws(() => sellerEndpointOrigin(other));
    }
    assert.throws(() => parse({ ...config, directoryOrigin: publicOrigin }));
    return listing;
  });
  assert.throws(() => parse({ ...tp1, publicOrigin }));
  assert.throws(() => parse({ ...tp1, directoryOrigin }));
  assert.throws(() => assertTp1ListingTerms(terms));
  assert.throws(() => signedListing({ ...tp1, publicOrigin }));
  assert.ok(!isListing(listing) && !isListingPublicEndpoint(publicOrigin) && !isPublicEndpoint(publicOrigin));
  assert.throws(() => register(listing), { code: 'selection_mismatch' });
  assert.throws(() => sellerEndpointOrigin(publicOrigin));
});

test('direct HTTPS IP uses the selected seller list and retains the TP-1 private-address refusal', async t => {
  const origin = 'https://192.168.9.4:9443';
  const { options, dir } = await fakeNode(t, { sellerOrigins: [origin] });
  const listing = await withRigProfile(options.out, () => {
    assert.equal(sellerEndpointOrigin(origin), origin);
    assert.throws(() => sellerEndpointOrigin('https://192.168.9.5:9443'));
    return signedListing({ ...completeConfig(dir), publicOrigin: origin }).listing;
  });
  // TP-1 checks HTTPS syntax at the wire, then refuses the literal before a purchase.
  assert.ok(isPublicEndpoint(origin));
  assert.throws(() => sellerEndpointOrigin(listing.seller.publicEndpoint));
  await assert.rejects(send(origin), { phase: 'admit' });
});

async function loopback(t, respond, tls) {
  const server = tls ? https.createServer(tls, respond) : createServer(respond);
  t.after(() => { server.close(); server.closeAllConnections(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return (tls ? 'https:' : 'http:') + '//127.0.0.1:' + server.address().port;
}

test('buyer discovery and seller connector use the listed HTTP socket, preserve send hooks and never follow a redirect', async t => {
  let redirect = false;
  const events = [];
  const origin = await loopback(t, (req, res) => {
    events.push(req.url);
    if (redirect) res.writeHead(302, { location: '/elsewhere' });
    res.end('{}');
  });
  const { options } = await fakeNode(t, { sellerOrigins: [origin] });
  await withRigProfile(options.out, async () => {
    const response = await send(origin, { prepareTransmit: async () => events.push('prepare'), beforeTransmit: () => events.push('before') });
    assert.equal(response.status, 200);
    assert.equal(Buffer.from(response.body).toString(), '{}');
    assert.equal(Buffer.from(await discovery(origin)).toString(), '{}');
    assert.deepEqual(events, ['prepare', 'before', DACS_SELLER_DISCOVERY_PATH, DACS_SELLER_DISCOVERY_PATH]);
    redirect = true;
    assert.equal((await send(origin)).status, 302);
    await assert.rejects(discovery(origin), { code: 'discovery_read_invalid' });
    await assert.rejects(send(options.directoryOrigins[0]), { phase: 'admit' });
    await assert.rejects(discovery(options.directoryOrigins[0]), { code: 'discovery_read_invalid' });
  });
  await assert.rejects(send(origin), { phase: 'admit' });
  await assert.rejects(discovery(origin), { code: 'discovery_read_invalid' });
  assert.deepEqual(events.slice(4), [DACS_SELLER_DISCOVERY_PATH, DACS_SELLER_DISCOVERY_PATH]);
});

test('only the selected Directory receives registration, search and detail requests, without redirects', async t => {
  let redirect = false;
  const requests = [];
  const origin = await loopback(t, (req, res) => {
    requests.push(req.method + ' ' + req.url.split('?')[0]);
    if (redirect) res.writeHead(307, { location: '/elsewhere' });
    else res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(req.method === 'POST' ? { ok: true } : { listings: [], total: 0 }));
  });
  const { options } = await fakeNode(t, { directoryOrigins: [origin] });
  const hint = { primaryClaim: claim, displayName: 'rig', listingAnchors: ['stor-' + '1'.repeat(40)] };
  const post = directoryOrigin => postDirectoryHint({ directoryOrigin, hint });
  const directory = await withRigProfile(options.out, async () => {
    for (const other of [options.rpc, options.sellerOrigins[0], origin + '/', 'https://directory.example.com']) {
      assert.throws(() => createDirectoryClient({ origin: other }));
      await assert.rejects(post(other), { cause: 'input-invalid' });
    }
    assert.equal((await post(origin)).outcome, 'registered');
    const directory = createDirectoryClient({ origin });
    await directory.search();
    await directory.getListingDetail({ listingId: 'item', version: 1, seller: claim });
    redirect = true;
    await assert.rejects(post(origin), { cause: 'redirect' });
    await assert.rejects(directory.search(), /redirect/);
    return directory;
  });
  await assert.rejects(directory.search());
  await assert.rejects(post(origin), { cause: 'input-invalid' });
  assert.deepEqual(requests, ['POST /api/dacs/register', 'GET /api/dacs/listings', 'GET /api/dacs/listings/item/1',
    'POST /api/dacs/register', 'GET /api/dacs/listings']);
});

test('driver checks Directory inside the selector before opening state and checks the policy against a different list', async t => {
  const { dir, options, endpoint, hash } = await fakeNode(t);
  const [origin] = options.policyOrigins, [directory] = options.directoryOrigins;
  const policyFile = join(dir, 'policy.json');
  await writeFile(policyFile, JSON.stringify(policyFor(origin)), { mode: 0o600 });
  const run = async (value, rig) => {
    const messages = [];
    const io = { stdin: { isTTY: true }, stdout: { isTTY: true }, stderr: { write: v => messages.push(v) } };
    const argv = ['buy', ...(rig ? ['--network-profile', options.out] : []), '--rpc', endpoint, '--state-dir', join(dir, 'unused'),
      '--transport-authority', 'buyer', '--purchase-policy', policyFile, '--seller-enrollment-file', join(dir, 'missing'),
      '--result', join(dir, 'result'), '--buyer-address', 'buyer', '--keystore', join(dir, 'wallet'),
      '--seller-data-dir', dir, '--directory-origin', value, '--listing-id', 'item', '--listing-version', '1',
      '--seller-claim', claim, '--fee-ceiling-os', '1'];
    assert.equal(await runTestnetBuy({ argv, io }), 2);
    return messages.at(-1).trim();
  };
  assert.equal(await run(directory, false), 'cli_usage');
  assert.equal(await run(origin, true), 'rig_profile_invalid');
  assert.equal(await run('https://directory.example.com', true), 'rig_profile_invalid');
  // With both origins admitted, the next gate is the deliberately absent enrollment.
  assert.equal(await run(directory, true), 'seller_enrollment_invalid');
  assert.throws(() => validatePurchasePolicy(policyFor(origin)), { code: 'purchase_policy_invalid' });
  const policy = await withRigProfile(options.out, async () => {
    for (const other of [directory, origin + '/', 'https://buyer.example.com']) {
      assert.throws(() => validatePurchasePolicy(policyFor(other)), { code: 'purchase_policy_invalid' });
    }
    const policy = validatePurchasePolicy(policyFor(origin));
    await openPurchasePolicy({ mode: 'buy', stateDir: dir, policy });
    const retained = JSON.parse(await readFile(join(dir, 'purchase-policy.json')));
    assert.deepEqual(retained.networkProfile, { kind: 'rig', hash });
    return policy;
  });
  await assert.rejects(openPurchasePolicy({ mode: 'readback', stateDir: dir, policy }), { code: 'purchase_policy_invalid' });
});

test('the seller process must report a listed origin before the driver probes loopback readiness', async t => {
  const { dir, options } = await fakeNode(t);
  const [origin] = options.sellerOrigins;
  const hosts = [];
  async function start(publicOrigin, rig) {
    await writeFile(join(dir, 'seller.json'), JSON.stringify({ ...completeConfig(dir),
      ...(rig ? { networkProfile: selector(options) } : {}), publicOrigin }));
    const spawnImpl = () => {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.kill = () => { setImmediate(() => child.emit('exit', 0, null)); return true; };
      child.stdout.write('listening: http://127.0.0.1:8080\npublic origin: ' + publicOrigin + '\n');
      return child;
    };
    const seller = await startSellerProcess({ sellerDataDir: dir, stateDir: dir, spawnImpl,
      fetchImpl: async (url, init) => { hosts.push(init.headers.host); return { status: 200 }; } });
    try { assert.equal(seller.publicOrigin, publicOrigin); } finally { await seller.stop(); }
  }
  await assert.rejects(start(origin, false), { code: 'seller_output_invalid' });
  await withRigProfile(options.out, async () => {
    await assert.rejects(start(options.directoryOrigins[0], true), { code: 'seller_output_invalid' });
    await assert.rejects(start('https://seller.example.com', true), { code: 'seller_output_invalid' });
    await start(origin, true);
  });
  assert.deepEqual(hosts, [new URL(origin).host]);
});

test('listed HTTPS keeps certificate verification, dials the literal and sends only after TLS', async t => {
  const tls = createLoopbackTestTlsMaterial();
  let requests = 0;
  const origin = await loopback(t, (req, res) => { requests++; res.end('{}'); }, tls);
  const { options } = await fakeNode(t, { sellerOrigins: [origin] });
  const connector = createSellerHttpsConnector({
    resolveHost: () => assert.fail('literal must not resolve'),
    request: (options, callback) => {
      assert.equal(options.hostname, '127.0.0.1');
      assert.equal(options.rejectUnauthorized, true);
      return https.request({ ...options, ca: tls.cert }, callback);
    },
  });
  await withRigProfile(options.out, async () => {
    await assert.rejects(send(origin), { phase: 'tls' });
    assert.equal(requests, 0);
    assert.equal((await send(origin, {}, connector)).status, 200);
  });
  await assert.rejects(send(origin), { phase: 'admit' });
  assert.equal(requests, 1);
});
