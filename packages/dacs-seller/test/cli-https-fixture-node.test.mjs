// The HTTPS fixture node and the installed-seller harness around it, checked against the prepared consumer
// (npm run seller:prepare, DACS_SELLER_SMOKE_DIR): the installed bin's `listing publish` adopts a Listing the fixture holds only
// over a trusted certificate and the approved chain, the production passive reader authenticates that Listing, and the helpers
// later installed-seller tests build on (the broadcast cut, the reviewed build's version, the unit's command-line mapping and
// the seller-user child's protocol) do exactly what they say.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { request } from 'node:https';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startHttpsCliFixtureNode } from './helpers/cli-https-fixture-node.mjs';
import { cliFixtureLoader, installedGuardUrl } from './helpers/cli-fixture-loader.mjs';
import { childEnvironment, installedBin, prepareInstalledSeller, preparePrepublicationSeller, runInstalledBin, runSellerUserChild, sellerChildMode, startFromUnit } from './helpers/installed-cli-world.mjs';
import { staleSetupReason } from '../../../scripts/prepare-seller-consumer.mjs';

const { canonicalize, sha256Hex } = await import('@kynesyslabs/dacs');
const { TP1_APPROVED_IDENTITY_RECORD: RECORD } = await import('@kynesyslabs/dacs/wire');
const { createNodeTransportOwner } = await import('@kynesyslabs/dacs-client/node-wallet');
const { parseSellerConfig } = await import('../src/cli/config.mjs');
const { logicalListingAddress } = await import('../src/dacs/listing.mjs');
const { QUALIFIED_NODE_BUILDS } = await import('../src/devnet-demo/deployment-qualification.mjs');
const { createPassiveListingReader } = await import('../src/devnet-demo/passive-listing-reader.mjs');

const root = fileURLToPath(new URL('../../../', import.meta.url));
const SELLER_CHILD = fileURLToPath(new URL('./helpers/seller-user-child.mjs', import.meta.url));
const PUBLIC_ORIGIN = 'https://seller.example.invalid';
const INSTALLED_TEST_TIMEOUT_MS = 600_000;
const OTHER_GENESIS = sha256Hex('TEST another chain');
// What the installed `listing publish` reads to adopt a held Listing: the history scan's chain check (the identity call's 404,
// then the genesis block), its prefix page and the candidate program; then the passive reader's genesis check, exact-name
// search, storage program, CREATE transaction, node build and the block that includes the CREATE.
const ADOPTION_READS = ['getChainIdentity', 'getBlockByNumber', 'searchStoragePrograms', 'GET /storage-program/', 'getBlockByNumber', 'searchStoragePrograms',
  'GET /storage-program/', 'getTxByHash', 'getNetworkInfo', 'getBlockByNumber'];

// The prepared seller consumer, outside the repository and current for these sources.
function preparedConsumer() {
  assert.ok(process.env.DACS_SELLER_SMOKE_DIR, 'set DACS_SELLER_SMOKE_DIR to a directory made by npm run seller:prepare -- <dir>');
  const app = realpathSync(process.env.DACS_SELLER_SMOKE_DIR);
  assert.ok(relative(root, app).startsWith('..') && isAbsolute(app), 'prepared consumer is outside the repository');
  assert.equal(staleSetupReason(app), null, 'setup must provision these exact sources, lock and runtime');
  return app;
}

function privateDirectory(t, path = null) {
  const directory = path ?? realpathSync(mkdtempSync(join(tmpdir(), 'TEST-https-fixture-')));
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  if (path === null) t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

// A fetch that trusts only `ca`, as the installed bin does with NODE_EXTRA_CA_CERTS.
const trustingFetch = (ca) => (url, init = {}) => new Promise((resolve, reject) => {
  const sent = request(url, { method: init.method ?? 'GET', headers: Object.fromEntries(new Headers(init.headers ?? {})), ca, signal: init.signal }, (reply) => {
    const chunks = [];
    reply.on('data', (chunk) => chunks.push(chunk));
    reply.on('error', reject);
    reply.on('end', () => resolve(new Response(Buffer.concat(chunks), { status: reply.statusCode, headers: { 'content-type': reply.headers['content-type'] ?? 'application/json' } })));
  });
  sent.on('error', reject);
  sent.end(init.body);
});

const post = (node, body) => trustingFetch(node.ca)(node.rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const portOf = (node) => Number(new URL(node.rpcUrl).port);
const readNames = (reads) => reads.map((read) => (read.startsWith('GET /storage-program/') ? 'GET /storage-program/' : read));

// A fixture node in its own private directory under `work`, closed after the test.
async function fixtureNode(t, work, label, options = {}) {
  const directory = privateDirectory(t, join(work, label));
  const node = await startHttpsCliFixtureNode({ directory, stateFile: join(directory, 'chain.json'), ...options });
  t.after(() => node.close());
  return { node, directory };
}

const inspect = (world, loader) => runSellerUserChild({ operation: 'inspectSellerState', input: { dataDirectory: world.dataDirectory, listingId: world.config.listing.listingId },
  env: loader.env, mode: 'same-user' });

// A fresh seller whose Listing `node` holds, with no stage, then one run of the installed `listing publish` with `nodeCa` trusted.
async function adoptionVariant(t, { app, node, directory, nodeCa }) {
  const loader = cliFixtureLoader({ app, work: directory, allowedPorts: [portOf(node)], nodeCa });
  const world = await preparePrepublicationSeller({ app, work: directory, fixtureNode: node, loader, publicOrigin: PUBLIC_ORIGIN });
  t.after(() => world.close());
  assert.deepEqual((await inspect(world, loader)).publication, [], 'no stage before the installed bin runs');
  const before = node.reads().length;
  const published = await runInstalledBin({ app, work: directory, loader, args: ['listing', 'publish', '--data-dir', world.dataDirectory] });
  const reads = node.reads().slice(before);
  return { loader, world, published, reads, after: await inspect(world, loader) };
}

// The trap's records of one child, in order.
const connectionsOf = (loader, pid) => loader.transcript().connections.filter((record) => record.pid === pid).map((record) => {
  const destination = { ...record };
  delete destination.pid;
  return destination;
});

// Runs, under `loader`, a child that looks up a name, fetches an unlisted loopback port and connects to an outside address.
function runTrapProbe(work, loader, unlistedPort) {
  const probe = `import dns from 'node:dns'; import net from 'node:net';
const lookup = await new Promise((resolve) => dns.lookup('outside.invalid', (error) => resolve(error ? 'refused' : 'answered')));
const fetched = await fetch('https://127.0.0.1:${unlistedPort}/').then(() => 'answered', () => 'refused');
const connected = await new Promise((resolve) => { const socket = net.connect(443, '192.0.2.1'); socket.on('connect', () => { socket.destroy(); resolve('answered'); }); socket.on('error', () => resolve('refused')); });
process.stdout.write(JSON.stringify({ lookup, fetched, connected }));`;
  return spawnSync(process.execPath, ['--input-type=module', '-e', probe], { cwd: work, env: childEnvironment(work, loader), encoding: 'utf8', timeout: 60_000 });
}

test('the HTTPS fixture holds the signed Listing CREATE and passes the passive authenticated adoption readback; its endpoint passes seller.json and node-client gates, and installed `listing publish` reaches it only with trusted CA and approved genesis; the real passive reader accepts the held CREATE', { timeout: INSTALLED_TEST_TIMEOUT_MS }, async (t) => {
  const app = preparedConsumer(), work = privateDirectory(t);
  const guardUrl = installedGuardUrl(app);

  // Trusted certificate and approved chain: the held Listing is adopted, read, and nothing is written.
  const trusted = await fixtureNode(t, work, 'accepted');
  const accepted = await adoptionVariant(t, { app, ...trusted, nodeCa: trusted.node.caFile });
  const { world, published, after } = accepted, address = `0x${world.listing.seller.identity.presentedBy.slice('did:demos:agent:'.length)}`;
  assert.equal(published.status, 0, published.stderr);
  assert.equal(published.stdout, `listing: ${logicalListingAddress(world.listing)}\nversion: 1\n`);
  assert.deepEqual(readNames(accepted.reads), ADOPTION_READS);
  assert.equal(after.publication.length, 1);
  const [stage] = after.publication;
  assert.deepEqual({ stage: stage.stage, origin: stage.origin, listing: canonicalize(stage.listing), signedProjection: stage.signedProjection },
    { stage: 5, origin: 'adopted', listing: canonicalize(world.listing), signedProjection: null });
  assert.deepEqual([after.keyStat.mode, after.configStat.mode, after.directoryStat.mode], [0o600, 0o600, 0o700]);
  assert.equal(trusted.node.chainWrites(), 0, 'adoption writes nothing to the chain');

  // The trap admitted only the node's port for the adoption child, with no lookup, and each child that loaded the installed
  // guard had exactly that module served substituted.
  const adoptionConnections = connectionsOf(accepted.loader, published.pid);
  assert.ok(adoptionConnections.length > 0);
  assert.deepEqual(new Set(adoptionConnections.map(canonicalize)), new Set([canonicalize({ call: 'net.Socket.connect', admitted: true, host: '127.0.0.1', port: portOf(trusted.node) })]));
  const substitutions = accepted.loader.transcript().moduleSubstitutions;
  assert.deepEqual([...new Set(substitutions.map((record) => record.url))], [guardUrl]);
  assert.equal(new Set(substitutions.map((record) => record.pid)).size, substitutions.length, 'one substitution per child');
  assert.ok(substitutions.some((record) => record.pid === published.pid), 'the adoption child ran the substituted guard');
  assert.ok(substitutions.length >= 3, 'init, the signing child and the adoption child each ran it');

  // A CREATE that is not the Listing's own signed one is refused and nothing is held, so the reader below still finds one program.
  const now = Date.now();
  const resigned = await runSellerUserChild({ operation: 'signHeldListing', env: accepted.loader.env, mode: 'same-user', input: { dataDirectory: world.dataDirectory,
    presentedAt: now, sessionNonce: sha256Hex('TEST second presentation'), listingVersion: 1, notBefore: now - 60_000, notAfter: now + 3600_000, expectedSizeBytes: 1024, createNonce: 2, timestamp: now } });
  const tampered = structuredClone(resigned.signedTransaction);
  tampered.content.data[1].metadata.contentHash = sha256Hex('TEST other content');
  assert.throws(() => trusted.node.holdListing({ listing: resigned.listing, signedTransaction: tampered }), { message: 'TEST-held-listing-mismatch:hash' });
  tampered.hash = sha256Hex(JSON.stringify(tampered.content));
  assert.throws(() => trusted.node.holdListing({ listing: resigned.listing, signedTransaction: tampered }), { message: 'TEST-held-listing-mismatch:contentHash' });
  const forged = structuredClone(resigned.signedTransaction);
  forged.signature.data = `0x${'0'.repeat(128)}`;
  assert.throws(() => trusted.node.holdListing({ listing: resigned.listing, signedTransaction: forged }), { message: 'TEST-held-listing-mismatch:signature' });

  // The production passive reader, given the fixture's certificate, authenticates the held CREATE at the adopted reference.
  const readerStart = trusted.node.reads().length;
  const reader = createPassiveListingReader({ endpoint: trusted.node.rpcUrl, fetchImpl: trustingFetch(trusted.node.ca) });
  t.after(() => reader.close());
  const answer = await reader.readPublishedListing({ logicalAddress: logicalListingAddress(world.listing), writer: world.listing.seller.identity.presentedBy });
  assert.deepEqual(readNames(trusted.node.reads().slice(readerStart)), ADOPTION_READS.slice(4));
  assert.equal(answer.status, 'present');
  assert.equal(canonicalize(answer.listing), canonicalize(world.listing));
  assert.deepEqual({ state: answer.receipt.state, disposition: answer.receipt.observationDisposition, writer: answer.receipt.writer, nativeAddress: answer.receipt.nativeAddress },
    { state: 'finalized', disposition: 'established', writer: world.listing.seller.identity.presentedBy, nativeAddress: stage.reference.nativeAddress });
  const evidence = answer.demosEvidence, { content } = JSON.parse(evidence.signedTransaction);
  assert.deepEqual({ from: content.from, nonce: content.nonce, kind: content.data[1].metadata.artifactKind, binding: content.data[1].metadata.networkBinding },
    { from: address, nonce: 1, kind: 'Listing', binding: { network: RECORD.network, chainIdentity: RECORD.chainIdentity, pinVersion: RECORD.pinVersion } });
  assert.deepEqual({ nonce: evidence.nonce, owner: evidence.nativeRead.owner, nativeAddress: evidence.nativeAddress, blockTimestamp: evidence.blockTimestamp, finalityProof: evidence.finalityProof },
    { nonce: 1, owner: address, nativeAddress: content.to, blockTimestamp: Math.floor(content.timestamp / 1000) * 1000, finalityProof: canonicalize({ chainIdentity: RECORD.chainIdentity }) });

  // The same endpoint passes seller.json's rpcUrl rule and the node client's; the loopback http form passes neither.
  assert.equal(parseSellerConfig(Buffer.from(JSON.stringify(world.config))).rpcUrl, trusted.node.rpcUrl);
  const owner = createNodeTransportOwner({ endpoint: trusted.node.rpcUrl, transportAuthority: 'TEST-https-fixture', fetchImpl: trustingFetch(trusted.node.ca) });
  assert.equal(owner.local.endpoint, trusted.node.rpcUrl);
  await owner.close();
  const plain = `http://127.0.0.1:${portOf(trusted.node)}/`;
  assert.throws(() => parseSellerConfig(Buffer.from(JSON.stringify({ ...world.config, rpcUrl: plain }))), { code: 'seller_config_invalid', field: 'rpcUrl' });
  assert.throws(() => createNodeTransportOwner({ endpoint: plain, transportAuthority: 'TEST-https-fixture', fetchImpl: trustingFetch(trusted.node.ca) }), { code: 'transport_mismatch' });

  // The trap refuses and records a lookup, an unlisted loopback port and an outside address, and none reaches the node.
  const sentinel = createServer(), sentinelConnections = [];
  sentinel.on('connection', (socket) => { sentinelConnections.push(socket); socket.destroy(); });
  await new Promise((resolve) => sentinel.listen(0, '127.0.0.1', resolve));
  t.after(() => sentinel.close());
  const readsBeforeProbe = trusted.node.reads().length;
  const probe = runTrapProbe(trusted.directory, accepted.loader, sentinel.address().port);
  assert.equal(probe.status, 0, probe.stderr);
  assert.deepEqual(JSON.parse(probe.stdout), { lookup: 'refused', fetched: 'refused', connected: 'refused' });
  assert.deepEqual(connectionsOf(accepted.loader, probe.pid), [{ call: 'dns.lookup', admitted: false, hostname: 'outside.invalid' },
    { call: 'net.Socket.connect', admitted: false, host: '127.0.0.1', port: sentinel.address().port },
    { call: 'net.Socket.connect', admitted: false, host: '192.0.2.1', port: 443 }]);
  assert.deepEqual([trusted.node.reads().length, trusted.node.chainWrites(), sentinelConnections.length], [readsBeforeProbe, 0, 0]);

  // No trusted certificate, or another node's: the bin stops at TLS, before any node read, and records no stage.
  const otherCertificate = await fixtureNode(t, work, 'other-certificate');
  for (const [label, caFile] of [['no CA', undefined], ['another CA', otherCertificate.node.caFile]]) {
    const untrusted = await fixtureNode(t, work, label.replaceAll(' ', '-'));
    const refused = await adoptionVariant(t, { app, ...untrusted, nodeCa: caFile });
    assert.equal(refused.published.status, 1, label);
    assert.match(refused.published.stderr, /listing_publication_unresolved/, label);
    assert.deepEqual([untrusted.node.reads(), untrusted.node.chainWrites(), refused.after.publication], [[], 0, []], label);
    assert.ok(connectionsOf(refused.loader, refused.published.pid).some((record) => record.admitted && record.port === portOf(untrusted.node)), `${label}: the TLS connection was made`);
  }

  // Another chain's genesis after the identity call's 404: refused before any Listing read, with no write and no stage.
  const otherChain = await fixtureNode(t, work, 'other-genesis', { genesisHash: OTHER_GENESIS });
  const wrongChain = await adoptionVariant(t, { app, ...otherChain, nodeCa: otherChain.node.caFile });
  assert.equal(wrongChain.published.status, 1);
  assert.match(wrongChain.published.stderr, /listing_publication_unresolved/);
  assert.match(wrongChain.published.stderr, /history-unavailable/);
  assert.deepEqual([wrongChain.reads, otherChain.node.chainWrites(), wrongChain.after.publication], [['getChainIdentity', 'getBlockByNumber'], 0, []]);
});

test('the installed-seller world leaves the held Listing adopted by the installed listing publish, with stage 5 recorded and no chain write', { timeout: INSTALLED_TEST_TIMEOUT_MS }, async (t) => {
  const app = preparedConsumer(), work = privateDirectory(t);
  const { node, directory } = await fixtureNode(t, work, 'installed');
  const loader = cliFixtureLoader({ app, work: directory, allowedPorts: [portOf(node)], nodeCa: node.caFile });
  const world = await prepareInstalledSeller({ app, work: directory, fixtureNode: node, loader, publicOrigin: PUBLIC_ORIGIN });
  t.after(() => world.close());
  const [stage] = (await inspect(world, loader)).publication;
  assert.deepEqual({ stage: stage.stage, origin: stage.origin, listing: canonicalize(stage.listing) }, { stage: 5, origin: 'adopted', listing: canonicalize(world.listing) });
  assert.equal(world.node, node);
  assert.equal(node.chainWrites(), 0);
});

test('arm `cutOnBroadcast` on a synthetic test-only broadcast and prove its one callback sees persisted application before the HTTP answer; removing the cut fails, and the adoption\'s write count remains zero', async (t) => {
  const directory = privateDirectory(t), stateFile = join(directory, 'chain.json');
  const node = await startHttpsCliFixtureNode({ directory, stateFile });
  t.after(() => node.close());
  const broadcast = (label, nonce) => {
    const transaction = { hash: sha256Hex(label), content: { nonce, timestamp: 0 } };
    return { transaction, body: { method: 'execute', params: [{ extra: 'broadcastTx', data: { response: { data: { transaction } } } }] } };
  };
  const seen = [];
  let answered = false;
  node.cutOnBroadcast(async () => {
    seen.push({ applied: JSON.parse(readFileSync(stateFile, 'utf8')).applied.map((tx) => tx.hash), answered });
  });
  const first = broadcast('TEST synthetic broadcast', 1);
  const reply = await post(node, first.body);
  answered = true;
  assert.equal(reply.status, 200);
  assert.deepEqual(seen, [{ applied: [first.transaction.hash], answered: false }], 'one callback, after the node saved the application and before the answer');
  const second = broadcast('TEST later broadcast', 2);
  assert.equal((await post(node, second.body)).status, 200);
  assert.equal(seen.length, 1, 'the cut runs for the next broadcast only');
  assert.equal(node.chainWrites(), 2);
  assert.deepEqual(node.reads(), [], 'a broadcast is a write, not a read');
});

test('call `getNetworkInfo` through the fixture and assert `nodeVersion.version` equals the reviewed node build entry, with wrong or missing version failing', async (t) => {
  const directory = privateDirectory(t);
  const node = await startHttpsCliFixtureNode({ directory, stateFile: join(directory, 'chain.json') });
  t.after(() => node.close());
  const reviewed = QUALIFIED_NODE_BUILDS.find((build) => build.chainIdentity === RECORD.chainIdentity);
  const assertReviewedVersion = (reply) => assert.equal(reply?.response?.nodeVersion?.version, reviewed.reportedVersion, 'the node reports the reviewed build');
  const reply = await (await post(node, { method: 'nodeCall', params: [{ message: 'getNetworkInfo', data: {} }] })).json();
  assert.equal(reply.result, 200);
  assertReviewedVersion(reply);
  assert.deepEqual(node.reads(), ['getNetworkInfo']);
  assert.throws(() => assertReviewedVersion({ ...reply, response: { ...reply.response, nodeVersion: { version: `${reviewed.reportedVersion}-other` } } }), assert.AssertionError);
  const missing = { ...reply.response };
  delete missing.nodeVersion;
  assert.throws(() => assertReviewedVersion({ ...reply, response: missing }), assert.AssertionError);
});

test('`startFromUnit({dryRun:true})` maps the packed unit\'s one `ExecStart`, absolute Node path, app and data paths and `UMask=0077` to an exact returned argv, environment and umask; removing the mapping fails without spawning seller `start`', async (t) => {
  const app = preparedConsumer(), work = privateDirectory(t), dataDirectory = join(work, 'data');
  const unitText = readFileSync(join(app, 'node_modules', '@kynesyslabs', 'dacs-seller', 'templates', 'dacs-seller.service'), 'utf8');
  const loader = cliFixtureLoader({ app, work, allowedPorts: [], nodeCa: join(work, 'node-cert.pem') });
  const unit = { app, work, dataDirectory, loader, dryRun: true };
  assert.deepEqual(await startFromUnit({ ...unit, unitText }), {
    argv: ['/bin/sh', '-c', 'umask 0077; exec "$@"', 'sh', realpathSync(process.execPath), installedBin(app), 'start', '--data-dir', dataDirectory],
    env: { PATH: process.env.PATH, TMPDIR: work, NODE_OPTIONS: loader.env.NODE_OPTIONS, DACS_SELLER_APP: app, NODE_EXTRA_CA_CERTS: join(work, 'node-cert.pem') },
    umask: '0077',
  });
  const execStart = /^ExecStart=.*$/m.exec(unitText)[0];
  const unmappable = {
    'TEST-unit-mapping:ExecStart': unitText.replace(execStart, `${execStart}\n${execStart}`),
    'TEST-unit-mapping:UMask': unitText.replace(/^UMask=.*\n/m, ''),
    'TEST-unit-mapping:/srv/dacs-seller': unitText.replace(execStart, execStart.replace('/var/lib/dacs-seller', '/srv/dacs-seller')),
    'TEST-unit-mapping:<other-path>': unitText.replace(execStart, execStart.replace('<node-path>', '<other-path>')),
  };
  for (const [message, text] of Object.entries(unmappable)) await assert.rejects(startFromUnit({ ...unit, unitText: text }), { message });
  assert.equal(existsSync(dataDirectory), false, 'no seller ran');
});

test('the seller child runs as this user unless every disposable-runner gate holds, reaches the seller account only through sudo on a staged copy, imports only Node builtins statically, refuses a request outside its protocol, and stages a fresh key that the installed init keeps', { timeout: INSTALLED_TEST_TIMEOUT_MS }, async (t) => {
  const app = preparedConsumer(), work = privateDirectory(t);
  const gates = { DACS_SELLER_DISPOSABLE_RUNNER: '1', CI: 'true', RUNNER_ENVIRONMENT: 'github-hosted' };
  for (const name of Object.keys(gates)) assert.equal(sellerChildMode({ ...gates, [name]: undefined }), 'same-user', `${name} missing`);

  const loader = cliFixtureLoader({ app, work, allowedPorts: [], nodeCa: undefined });
  const input = { dataDirectory: join(work, 'data'), listingId: 'TEST-listing' };
  const sameUser = await runSellerUserChild({ operation: 'inspectSellerState', input, env: loader.env, mode: 'same-user', dryRun: true });
  assert.deepEqual(sameUser, { argv: [process.execPath, SELLER_CHILD, 'inspectSellerState'], env: { PATH: process.env.PATH, ...loader.env }, stdin: JSON.stringify(input) });
  const runnerTemp = process.env.RUNNER_TEMP;
  process.env.RUNNER_TEMP = work;
  t.after(() => { if (runnerTemp === undefined) delete process.env.RUNNER_TEMP; else process.env.RUNNER_TEMP = runnerTemp; });
  const staged = join(work, 'dacs-seller-user-child', 'seller-user-child.mjs');
  const sellerUser = await runSellerUserChild({ operation: 'inspectSellerState', input, env: loader.env, mode: 'seller-user', dryRun: true });
  assert.deepEqual(sellerUser.argv, ['sudo', '-n', '-u', 'dacs-seller', process.execPath, staged, 'inspectSellerState']);
  assert.equal(existsSync(staged), false, 'a dry run stages nothing');
  await assert.rejects(runSellerUserChild({ operation: 'inspectSellerState', input, env: loader.env, dryRun: true }), { message: 'TEST-seller-child:mode' });

  const staticImports = [...readFileSync(SELLER_CHILD, 'utf8').matchAll(/^import .* from '([^']+)';$/gm)].map((match) => match[1]);
  assert.ok(staticImports.length > 0 && staticImports.every((specifier) => specifier.startsWith('node:')), staticImports.join(', '));

  const child = (args, stdin) => spawnSync(process.execPath, [SELLER_CHILD, ...args], { cwd: work, env: { PATH: process.env.PATH, DACS_SELLER_APP: app }, input: stdin, encoding: 'utf8', timeout: 60_000 });
  const refusals = {
    'TEST-seller-child:argv': child(['inspectSellerState', 'extra'], JSON.stringify(input)),
    'TEST-seller-child:input-fields': child(['inspectSellerState'], JSON.stringify({ ...input, extra: true })),
    'TEST-seller-child:input-malformed': child(['inspectSellerState'], '{'),
    'TEST-seller-child:input-too-large': child(['inspectSellerState'], JSON.stringify({ ...input, listingId: 'x'.repeat(64 * 1024) })),
  };
  for (const [refusal, result] of Object.entries(refusals)) assert.deepEqual([result.status, JSON.parse(result.stdout)], [2, { refusal }], refusal);

  await assert.rejects(runSellerUserChild({ operation: 'stageAdoptedKey', input: { dataDirectory: join(work, 'absent') }, env: loader.env, mode: 'same-user' }),
    { code: 'TEST-seller-child:data-directory-missing', field: 'dataDirectory' });
  const dataDirectory = privateDirectory(t, join(work, 'adopted'));
  const stagedKey = await runSellerUserChild({ operation: 'stageAdoptedKey', input: { dataDirectory }, env: loader.env, mode: 'same-user' });
  assert.equal(stagedKey.keyStat.mode, 0o600);
  assert.match(stagedKey.claim, /^did:demos:agent:[0-9a-f]{64}$/);
  const init = await runInstalledBin({ app, work, loader, args: ['init', '--data-dir', dataDirectory] });
  assert.equal(init.status, 0, init.stderr);
  assert.equal(init.stdout, `claim: ${stagedKey.claim}\naddress: ${stagedKey.address}\n`, 'init keeps the staged key');
});
