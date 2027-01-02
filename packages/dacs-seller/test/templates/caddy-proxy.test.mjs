// The shipped templates as the packed package installs them, checked by the programs that run them: the pinned Caddy
// binary (DACS_SELLER_CADDY, set by the template entry) and systemd-analyze, the harness that runs that binary on the
// packed Caddyfile with recorded test-only lines, and that Caddyfile in front of the installed seller's `start`. These tests
// run only through npm run seller:templates-test, which checks those prerequisites and the prepared consumer first.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect } from 'node:tls';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parse } from 'yaml';
import { exactPattern } from '../../../../scripts/ci-test-names.mjs';
import { startCaddy } from '../helpers/caddy-harness.mjs';
import { cliFixtureLoader, installedGuardUrl } from '../helpers/cli-fixture-loader.mjs';
import { childEnvironment, closeInReverse, launchUnitStart, prepareStartWorld, FIXTURE_ENROLLMENT_KEY } from '../helpers/installed-cli-world.mjs';
import { LISTING_AUTHORITY, tlsListener } from '../helpers/listener-host.mjs';
import { buyer } from '../helpers/protocol-fixture.mjs';

const { canonicalize, contentHash } = await import('@kynesyslabs/dacs');
const { DACS_SELLER_DISCOVERY_PATH } = await import('@kynesyslabs/dacs/wire');
const { listingPin } = await import('../../src/dacs/purchase-protocol.mjs');

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const PACKED_TEMPLATES = 'node_modules/@kynesyslabs/dacs-seller/templates';
const RUN_TIMEOUT_MS = 120000;
const SYNTAX_TITLE = 'the pinned Caddy validates the packed installed Caddyfile with only its two documented placeholders filled';
// Set only by the nested-run test below: the syntax test then appends an unmatched brace, so Caddy must refuse the file.
const BREAK_SYNTAX = 'DACS_TEST_BREAK_CADDYFILE';

// The packed template `name` from the prepared consumer, after checking it is the checkout's file byte for byte and the
// file the CI step whose command matches `stepCommand` reads.
function packedTemplate(name, stepCommand) {
  const consumer = process.env.DACS_SELLER_SMOKE_DIR;
  assert.ok(consumer, 'set DACS_SELLER_SMOKE_DIR to a directory made by npm run seller:prepare -- <dir>');
  const packed = readFileSync(join(realpathSync(consumer), PACKED_TEMPLATES, name));
  assert.deepEqual(packed, readFileSync(new URL(`../../templates/${name}`, import.meta.url)), `the packed ${name} is the checkout's`);
  const ci = parse(readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8'));
  const steps = ci.jobs['seller-templates'].steps.filter((step) => stepCommand.test(step.run ?? ''));
  assert.equal(steps.length, 1, String(stepCommand));
  assert.ok(steps[0].run.includes(`"$DACS_SELLER_SMOKE_DIR/${PACKED_TEMPLATES}/${name}"`), `CI checks the packed ${name}`);
  return packed.toString('utf8');
}

function workDirectory(t, prefix) {
  const work = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  return work;
}

test(SYNTAX_TITLE, (t) => {
  const caddy = process.env.DACS_SELLER_CADDY;
  assert.ok(caddy, 'DACS_SELLER_CADDY names the pinned Caddy binary; run npm run seller:templates-test -- --caddy <path>');
  const work = workDirectory(t, 'TEST-caddyfile-');
  const filled = packedTemplate('Caddyfile', /caddy" validate /).replaceAll('<your-domain>', 'seller.example').replaceAll('<listener-port>', '8080');
  writeFileSync(join(work, 'Caddyfile'), process.env[BREAK_SYNTAX] === '1' ? `${filled}}\n` : filled);
  const result = spawnSync(caddy, ['validate', '--adapter', 'caddyfile', '--config', join(work, 'Caddyfile')],
    { cwd: work, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: work, XDG_CONFIG_HOME: work, XDG_DATA_HOME: work }, timeout: RUN_TIMEOUT_MS });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^Valid configuration$/m);
});

test('systemd-analyze verifies the packed installed unit with only its Node-path placeholder filled', (t) => {
  const work = workDirectory(t, 'TEST-systemd-unit-');
  const unit = join(work, 'dacs-seller.service');
  writeFileSync(unit, packedTemplate('dacs-seller.service', /systemd-analyze verify /).replaceAll('<node-path>', process.execPath));
  const result = spawnSync('systemd-analyze', ['verify', unit], { cwd: work, encoding: 'utf8', env: { PATH: process.env.PATH }, timeout: RUN_TIMEOUT_MS });
  assert.equal(result.status, 0, result.stderr);
});

// The certificate a TLS client trusting `ca` is served at 127.0.0.1:`port` for the Listing's host.
const servedCertificate = (port, ca) => new Promise((resolve, reject) => {
  const socket = connect({ host: '127.0.0.1', port, servername: LISTING_AUTHORITY, ca }, () => { resolve(socket.getPeerCertificate()); socket.destroy(); });
  socket.on('error', reject);
});

test('through the template entry with `DACS_SELLER_CADDY` set, `startCaddy` starts the pinned binary on free ports, serves the test-only certificate and stops it; removing the harness fails the row', async (t) => {
  const caddy = process.env.DACS_SELLER_CADDY;
  assert.ok(caddy, 'DACS_SELLER_CADDY names the pinned Caddy binary; run npm run seller:templates-test -- --caddy <path>');
  const work = workDirectory(t, 'TEST-caddy-harness-');
  const { ca } = tlsListener(work);
  const certificate = join(work, 'listener-cert.pem'), key = join(work, 'listener-key.pem');
  const caddyfile = packedTemplate('Caddyfile', /caddy" validate /).replaceAll('<your-domain>', LISTING_AUTHORITY).replaceAll('<listener-port>', '8080');
  const testLines = { global: ['admin off', 'auto_https disable_certs', 'ocsp_stapling off'], site: [`tls ${certificate} ${key}`] };
  const harness = await startCaddy({ caddyBinary: caddy, caddyfile, work, testLines });
  let stopped = false;
  t.after(() => (stopped ? undefined : harness.close()));
  const port = Number(new URL(harness.origin).port);
  assert.equal((await servedCertificate(port, ca)).fingerprint256, new X509Certificate(ca).fingerprint256, 'Caddy serves the test-only certificate');
  const { addedLines } = harness.transcript();
  assert.deepEqual(addedLines.filter((line) => !/^https?_port \d+$/.test(line)), [...testLines.global, ...testLines.site]);
  assert.ok(addedLines.includes(`https_port ${port}`) && addedLines.some((line) => /^http_port \d+$/.test(line)));
  await harness.close();
  stopped = true;
  await assert.rejects(servedCertificate(port, ca), { code: 'ECONNREFUSED' });
});

// The top-level results of a template entry run narrowed to the syntax test: that test by its title, and each other file in
// test/templates/, which then has no matching test, as one passing file-level result named by its path.
function narrowedRun(stdout) {
  const results = [...stdout.matchAll(/^(not )?ok \d+ - (.+)$/gm)].map(([, failed, name]) => ({ failed: failed !== undefined, name }));
  const syntax = results.filter(({ name }) => name === SYNTAX_TITLE);
  assert.equal(syntax.length, 1, stdout);
  for (const file of results.filter(({ name }) => name !== SYNTAX_TITLE)) {
    assert.match(file.name, /^packages\/dacs-seller\/test\/templates\/[^/]+\.test\.mjs$/, stdout);
    assert.equal(file.failed, false, stdout);
  }
  return { syntaxFailed: syntax[0].failed, tests: results.length };
}

test('with valid prerequisites the template entry starts the packed-template syntax test exactly once and returns a nested test failure', () => {
  // The nested entry is started as CI starts it: without this test process's loaders or its test-runner context.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !['NODE_OPTIONS', 'NODE_TEST_CONTEXT'].includes(name)));
  const nested = (extra) => spawnSync('npm', ['run', '--silent', 'seller:templates-test', '--', '--caddy', process.env.DACS_SELLER_CADDY,
    '--test-name-pattern', exactPattern(SYNTAX_TITLE)], { cwd: root, encoding: 'utf8', env: { ...env, ...extra }, timeout: RUN_TIMEOUT_MS });
  const passing = nested({});
  assert.equal(passing.status, 0, passing.stderr);
  const passed = narrowedRun(passing.stdout);
  assert.equal(passed.syntaxFailed, false, passing.stdout);
  for (const count of [`# tests ${passed.tests}`, `# pass ${passed.tests}`, '# fail 0', '# skipped 0']) assert.match(passing.stdout, new RegExp(`^${count}$`, 'm'));

  const failing = nested({ [BREAK_SYNTAX]: '1' });
  assert.equal(failing.status, 1, failing.stderr);
  const failed = narrowedRun(failing.stdout);
  assert.equal(failed.syntaxFailed, true, failing.stdout);
  for (const count of [`# tests ${failed.tests}`, `# pass ${failed.tests - 1}`, '# fail 1', '# skipped 0']) assert.match(failing.stdout, new RegExp(`^${count}$`, 'm'));
});

const PUBLIC_ORIGIN = `https://${LISTING_AUTHORITY}`;
const OTHER_HOST = 'other.example.invalid';
const FORGED_HEADERS = { 'x-forwarded-host': OTHER_HOST, forwarded: `host=${OTHER_HOST};proto=http;for=192.0.2.1`, 'x-forwarded-for': '192.0.2.1' };
const INSTALLED_SELLER = ['node_modules', '@kynesyslabs', 'dacs-seller'];
const INSTALLED_TEST_TIMEOUT_MS = 600_000;

// One GET of `path` over `request` (http or https) with `options`: `{ status, bytes }`.
const getBytes = (request, url, options) => new Promise((resolve, reject) => {
  const sent = request(url, options, (reply) => {
    const chunks = [];
    reply.on('data', (chunk) => chunks.push(chunk));
    reply.on('error', reject);
    reply.on('end', () => resolve({ status: reply.statusCode, bytes: Buffer.concat(chunks) }));
  });
  sent.on('error', reject);
  sent.end();
});
// Through Caddy at `origin`, with the Listing's host as SNI, trusting `ca`.
const viaCaddy = (origin, path, ca, headers) => getBytes(httpsRequest, new URL(path, origin), { servername: LISTING_AUTHORITY, ca, headers });
// The parsed discovery document's payload without its two time members, and its lifetime.
const stableDiscovery = (bytes) => {
  const { issuedAt, expiresAt, ...stable } = JSON.parse(bytes.toString('utf8')).payload;
  return { ...stable, lifetimeMs: expiresAt - issuedAt };
};

// A buyer child under `loader` that verifies each served discovery document in `documents` (base64) with verifyEndpointProof,
// over a read-only node connection whose participant authority is the Listing registry and the node's signed enrollment
// answers for the seller, opened and closed in the child. Prints `{ entries, selected, proofs }` or `{ refusal }`.
function runBuyerCheck({ app, work, loader, rpcUrl, sellerClaim, verifiedListing, documents }) {
  const sellerRoot = `${pathToFileURL(realpathSync(join(app, ...INSTALLED_SELLER))).href}/`;
  const input = JSON.stringify({ rpcUrl, sellerClaim, buyerClaim: buyer.claim, verifiedListing, documents, attestationKey: FIXTURE_ENROLLMENT_KEY });
  const source = `import { DACS_SELLER_DISCOVERY_FORMAT, TP1_APPROVED_IDENTITY_RECORD, TP1_CAPABILITIES, TP1_COMMIT_PHASE, bindTp1Profile, verifyEndpointProof } from '@kynesyslabs/dacs/wire';
import { createAuthorityReader } from '@kynesyslabs/dacs-client';
import { createNodeTransportOwner } from '@kynesyslabs/dacs-client/node-wallet';
const seller = (path) => import(new URL(path, ${JSON.stringify(sellerRoot)}).href);
const [{ SELLER_TRANSPORT_AUTHORITY }, { createNodeAuthorityReader }, { openVerifiedEnrollmentReader }] = await Promise.all([seller('src/devnet-demo/connection-authority.mjs'),
  seller('src/devnet-demo/seller-wallet-session.mjs'), seller('src/devnet-demo/seller-enrollment-reader.mjs')]);
const { rpcUrl, sellerClaim, buyerClaim, verifiedListing, documents, attestationKey } = ${input};
const clock = { now: () => Date.now() }, transport = { endpoint: rpcUrl, transportAuthority: SELLER_TRANSPORT_AUTHORITY, fetchImpl: globalThis.fetch };
const owner = createNodeTransportOwner(transport);
let enrollment = null, report;
try {
  enrollment = openVerifiedEnrollmentReader({ ...transport, claim: sellerClaim, listingPin: verifiedListing.listingPin,
    trustedNode: { chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, publicKey: attestationKey }, clock });
  const entries = await enrollment.entriesFor(sellerClaim);
  const { authority } = createNodeAuthorityReader({ owner, claim: () => buyerClaim });
  const readAuthority = createAuthorityReader({ authority, identityRecord: TP1_APPROVED_IDENTITY_RECORD, claim: () => buyerClaim,
    listings: { isRegistered: (claim) => claim === sellerClaim }, purchases: { findByJobId: () => null }, participantImplementations: { entriesFor: (claim) => enrollment.entriesFor(claim) } });
  const binding = await bindTp1Profile({ record: TP1_APPROVED_IDENTITY_RECORD, local: owner.currentLocal(), readAuthority });
  const selected = await readAuthority({ local: owner.currentLocal(), sessionId: DACS_SELLER_DISCOVERY_FORMAT, participants: [sellerClaim] });
  const now = Date.now(), window = 86400000;
  const readListingEligibility = () => ({ ...verifiedListing, pricingKind: 'fixed', negotiation: 'negotiate-fixed-price', commitPhase: TP1_COMMIT_PHASE, rail: 'pay-dem',
    delivery: TP1_CAPABILITIES.delivery, service: { kind: 'fixed-text' }, output: TP1_CAPABILITIES.output, buyerRequestInput: false, notBefore: now - window, expiresAt: now + window });
  const proofs = [];
  for (const document of documents) {
    const proof = await verifyEndpointProof(Buffer.from(document, 'base64'), { listing: verifiedListing, binding, local: owner.currentLocal(), now: Date.now(), readListingEligibility });
    proofs.push({ seller: proof.payload.seller, ready: proof.ready });
  }
  report = { entries, selected: selected.participants, proofs };
} catch (error) { report = { refusal: { code: error.code ?? null, message: error.message } }; } finally {
  enrollment?.close();
  await owner.close();
}
process.stdout.write(JSON.stringify(report));`;
  return new Promise((resolve, reject) => execFile(process.execPath, ['--input-type=module', '-e', source], { cwd: app, env: childEnvironment(work, loader), timeout: 120_000 },
    (error, stdout, stderr) => (error ? reject(new Error(`${error.message}\n${stderr}`)) : resolve(JSON.parse(stdout)))));
}

test('the pinned Caddy binary running the shipped Caddyfile, with only its enumerated placeholders and the test certificate configuration substituted, routes to the packed installed CLI: discovery and /ready are served, a wrong Host and forged forwarding headers are refused, and a bad certificate fails', { timeout: INSTALLED_TEST_TIMEOUT_MS }, async (t) => {
  const caddy = process.env.DACS_SELLER_CADDY;
  assert.ok(caddy, 'DACS_SELLER_CADDY names the pinned Caddy binary; run npm run seller:templates-test -- --caddy <path>');
  const app = realpathSync(process.env.DACS_SELLER_SMOKE_DIR), work = workDirectory(t, 'TEST-caddy-proxy-'), defer = closeInReverse(t);
  // Setup order is node and world, the start child, then Caddy; closeInReverse closes them in the reverse order.
  const { node, world, listenerPort, fixtureRecord } = await prepareStartWorld({ app, directory: join(work, 'world'), defer, publicOrigin: PUBLIC_ORIGIN });
  const nodePort = Number(new URL(node.rpcUrl).port);
  const startWork = join(work, 'start');
  mkdirSync(startWork, { mode: 0o700 });
  // The record names the one reviewed build, whose window is not proven, so readiness needs the practice deployment.
  const startLoader = cliFixtureLoader({ app, work: startWork, allowedPorts: [nodePort], nodeCa: node.caFile, fixtureRecord, windowDeployment: true });
  const started = await launchUnitStart({ app, work: startWork, dataDirectory: world.dataDirectory, loader: startLoader });
  defer(() => started.stop());
  assert.equal(started.url, `http://127.0.0.1:${listenerPort}`, started.output().stderr);

  const { ca } = tlsListener(work), otherCertificateDirectory = join(work, 'other-certificate');
  mkdirSync(otherCertificateDirectory, { mode: 0o700 });
  const { ca: otherCa } = tlsListener(otherCertificateDirectory);
  const caddyfile = packedTemplate('Caddyfile', /caddy" validate /).replaceAll('<your-domain>', LISTING_AUTHORITY).replaceAll('<listener-port>', String(listenerPort));
  const testLines = { global: ['admin off', 'auto_https disable_certs', 'ocsp_stapling off'], site: [`tls ${join(work, 'listener-cert.pem')} ${join(work, 'listener-key.pem')}`] };
  const proxy = await startCaddy({ caddyBinary: caddy, caddyfile, work, testLines });
  defer(() => proxy.close());
  const host = { host: LISTING_AUTHORITY };

  // Discovery and readiness through Caddy, with the public Host.
  const discovery = await viaCaddy(proxy.origin, DACS_SELLER_DISCOVERY_PATH, ca, host);
  const ready = await viaCaddy(proxy.origin, '/ready', ca, host);
  assert.equal(discovery.status, 200, discovery.bytes.toString('utf8'));
  assert.deepEqual([ready.status, JSON.parse(ready.bytes.toString('utf8'))], [200, { ready: true, causes: [] }]);

  // A wrong Host with the right SNI gets no seller bytes through Caddy; sent straight to the listener it gets 421.
  const wrongHost = await viaCaddy(proxy.origin, DACS_SELLER_DISCOVERY_PATH, ca, { host: OTHER_HOST });
  assert.equal(wrongHost.bytes.length, 0, wrongHost.bytes.toString('utf8'));
  const direct = await getBytes(httpRequest, new URL(DACS_SELLER_DISCOVERY_PATH, started.url), { headers: { host: OTHER_HOST } });
  assert.deepEqual([direct.status, JSON.parse(direct.bytes.toString('utf8'))], [421, { error: 'host_not_served' }]);

  // Forged forwarding headers change nothing: still refused with the wrong Host, and the same stable answers with the right one.
  const forgedWrongHost = await viaCaddy(proxy.origin, DACS_SELLER_DISCOVERY_PATH, ca, { host: OTHER_HOST, ...FORGED_HEADERS });
  assert.equal(forgedWrongHost.bytes.length, 0);
  const forgedDiscovery = await viaCaddy(proxy.origin, DACS_SELLER_DISCOVERY_PATH, ca, { ...host, ...FORGED_HEADERS });
  const forgedReady = await viaCaddy(proxy.origin, '/ready', ca, { ...host, ...FORGED_HEADERS });
  assert.deepEqual([forgedDiscovery.status, stableDiscovery(forgedDiscovery.bytes)], [discovery.status, stableDiscovery(discovery.bytes)]);
  assert.deepEqual([forgedReady.status, forgedReady.bytes], [ready.status, ready.bytes]);

  // A client trusting another certificate fails the handshake.
  await assert.rejects(servedCertificate(Number(new URL(proxy.origin).port), otherCa), (error) => typeof error.code === 'string' && error.code !== 'ECONNREFUSED');

  // The served documents verify for the adopted Listing's seller, endpoint and full pin, with the seller selected by its one
  // current enrollment, which the node signs fresh for the buyer's reader.
  const { listing } = world, sellerClaim = listing.seller.identity.presentedBy, heldListingPin = listingPin(listing);
  const verifiedListing = { seller: sellerClaim, publicEndpoint: listing.seller.publicEndpoint, listingPin: heldListingPin };
  const served = stableDiscovery(discovery.bytes);
  assert.equal(typeof sellerClaim, 'string');
  assert.deepEqual([served.seller, served.publicEndpoint, verifiedListing.publicEndpoint], [sellerClaim, PUBLIC_ORIGIN, PUBLIC_ORIGIN]);
  assert.deepEqual(heldListingPin, { listingId: listing.listingId, version: listing.listingVersion, contentHash: contentHash(listing) });
  assert.ok(served.listings.some((pin) => canonicalize(pin) === canonicalize(heldListingPin)), 'the served document names the held Listing');
  const vectorEntry = JSON.parse(JSON.parse(readFileSync(new URL('../vectors/enrollment/answers.json', import.meta.url), 'utf8'))['current-entry'].answer).response.entries[0];
  const entry = { claim: sellerClaim, profile: vectorEntry.profile, modules: vectorEntry.modules, evidence: vectorEntry.evidence, revoked: false };
  node.seedFixtureEnrollment({ participantClaim: sellerClaim, entries: [entry] });
  const buyerWork = join(work, 'buyer');
  mkdirSync(buyerWork, { mode: 0o700 });
  const buyerLoader = cliFixtureLoader({ app, work: buyerWork, allowedPorts: [nodePort], nodeCa: node.caFile });
  const readsBefore = node.reads().length;
  const checked = await runBuyerCheck({ app, work: buyerWork, loader: buyerLoader, rpcUrl: node.rpcUrl, sellerClaim, verifiedListing,
    documents: [discovery.bytes.toString('base64'), forgedDiscovery.bytes.toString('base64')] });
  assert.equal(checked.refusal, undefined, checked.refusal?.message);
  assert.deepEqual(checked.entries, [entry]);
  assert.deepEqual(checked.selected, [{ claim: sellerClaim, profile: vectorEntry.profile, modules: vectorEntry.modules }]);
  assert.deepEqual(checked.proofs, [{ seller: sellerClaim, ready: true }, { seller: sellerClaim, ready: true }]);
  const buyerReads = node.reads().slice(readsBefore);
  assert.ok(buyerReads.includes('getParticipantEnrollmentProof') && buyerReads.includes('getBlockByNumber'), buyerReads.join());
  assert.equal(node.chainWrites(), 0);

  // The start child ran only the guard and the record-pinned qualification module substituted (the shipped purchase hold already
  // admits, so its source is served as it is), and the trap refused none of its connections (it writes them as the child exits).
  assert.deepEqual(await started.stop(), { status: 0, signal: null });
  const { moduleSubstitutions, connections } = startLoader.transcript();
  const installedUrl = (segments) => pathToFileURL(realpathSync(join(app, ...segments))).href;
  assert.deepEqual(moduleSubstitutions.map((record) => record.url).sort(), [installedGuardUrl(app), installedUrl([...INSTALLED_SELLER, 'src', 'devnet-demo', 'deployment-qualification.mjs'])].sort());
  assert.ok(connections.length > 0 && connections.every((record) => record.admitted), JSON.stringify(connections));
});
