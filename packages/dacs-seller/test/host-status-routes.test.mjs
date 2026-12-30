// The host's public health routes: `/health` while serving, `/ready` and `/status` from the one readiness and its causes. They
// are GET only, unsigned, under 1 KiB, rate-limited and Host-checked like every request. Most cases run the composed host; the
// readiness causes that need no host run the handler (`world`) or the routes alone.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { canonicalize, generateCanonicalJobId } from '@kynesyslabs/dacs';
import { DACS_SELLER_DISCOVERY_PATH, DACS_SELLER_HTTP_HEADER } from '@kynesyslabs/dacs/wire';
import { fixtureIdentityBundle } from './fixtures/listings.mjs';
import { integrityRoleOf, readOnlyRoleOf } from './helpers/agent-signing.mjs';
import { exchange } from './helpers/d5-http-fixture.mjs';
import { contextCapability, contextHostFixture, holdReleaseAgain, presentContextAnswer } from './helpers/host-context-client.mjs';
import { fetchAsHost } from './helpers/listener-host.mjs';
import { proposalForInput } from './helpers/proposal-admission-fixture.mjs';
import { NOW, buyer, seller } from './helpers/protocol-fixture.mjs';
import { wireBuyer } from './helpers/wire-buyer.mjs';
import { BUYER, PATHS, READINESS_CAUSES, SELLER, world } from './helpers/wire-routes-world.mjs';
import { agreementInput } from '../src/dacs/purchase-protocol.mjs';
import { killState } from '../src/kill-switch.mjs';
import { createPublicRoutes } from '../src/public-routes.mjs';
import { createHostReadiness } from '../src/readiness.mjs';
import * as guard from '../src/kit-operation-guard.mjs';

const MAX_STATUS_BODY_BYTES = 1024;
const RATE_LIMIT = 120;
// One purchase's whole allotment: five routes of 17 units each.
const PURCHASE_UNITS = 5 * 17;
const HEALTH_PATHS = ['/health', '/ready', '/status'];
const jobOf = (label) => generateCanonicalJobId({ timestamp: NOW, entropy: createHash('sha256').update(String(label)).digest().subarray(0, 10) });
const hash = (label) => createHash('sha256').update(String(label)).digest('hex');

/** A GET (or `init.method`) to a started host; answers `{ status, text, body, headers }`. */
async function request(host, path, init = {}, authority) {
  const response = await fetchAsHost(authority === undefined ? {} : { authority })(host.url + path, init);
  const text = await response.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* an empty HEAD answer */ }
  return { status: response.status, text, body, headers: response.headers };
}
const readyOf = async (host) => { const answer = await request(host, '/ready'); return [answer.status, answer.body.causes]; };

/** A seller signer whose effect calls are counted; its read-only role signs without counting. */
function countedSigner() {
  const effect = { calls: 0 }, plain = { claim: seller.claim, sign: seller.signBytes };
  return { effect, signer: { claim: seller.claim, sign: (bytes) => { effect.calls++; return seller.signBytes(bytes); }, integritySigner: integrityRoleOf(plain), readOnlyAnswerSigner: readOnlyRoleOf(plain) } };
}

test('/health answers 200 while serving, also under KILL', async (t) => {
  const f = await contextHostFixture(t), host = await f.start();
  const health = async () => { const answer = await request(host, '/health'); return [answer.status, answer.text]; };
  assert.deepEqual(await health(), [200, '{"serving":true}']);
  writeFileSync(join(f.dataDirectory, 'KILL'), '');
  assert.deepEqual(await health(), [200, '{"serving":true}'], 'under KILL');
  assert.deepEqual(await readyOf(host), [503, ['kill_present']], 'while /ready says why it is not ready');
});

test('/ready answers 503 with each cause (draining, kill_present, journal_unavailable, kit_admission_cleanup_pending, kit_journal_accounting_mismatch, kit_capacity_drain)', async (t) => {
  // draining through the handler's own routes.
  const w = await world(t);
  w.hold('draining', true);
  const drained = await exchange(w.handle.handler, { url: '/ready', method: 'GET', text: '' });
  assert.deepEqual([drained.status, JSON.parse(drained.text)], [503, { ready: false, causes: ['draining'] }]);

  // kill_present and journal_unavailable on one host; a nonce key that names no row then holds the accounting cause after a restart.
  const f = await contextHostFixture(t), host = await f.start();
  assert.deepEqual(await readyOf(host), [200, []]);
  writeFileSync(join(f.dataDirectory, 'KILL'), '');
  assert.deepEqual(await readyOf(host), [503, ['kill_present']]);
  rmSync(join(f.dataDirectory, 'KILL'));
  const journal = join(f.dataDirectory, 'wire-journal');
  renameSync(journal, `${journal}-aside`);
  mkdirSync(journal, { mode: 0o700 });
  assert.deepEqual(await readyOf(host), [503, ['journal_unavailable']]);
  await host.close();
  writeFileSync(join(journal, `k-${hash('orphan')}`), canonicalize({ key: hash('orphan'), operationId: hash('operation'), binding: hash('binding'), requestHash: hash('request') }), { mode: 0o600 });
  const write = process.stderr.write;
  process.stderr.write = () => true;
  const restarted = await f.start().finally(() => { process.stderr.write = write; });
  assert.deepEqual(await readyOf(restarted), [503, ['kit_journal_accounting_mismatch']]);

  // A context whose Vet readback fails leaves its compensation unfinished, which is no cause; a pending hold release is one.
  const failing = jobOf('cleanup-failed'), completed = jobOf('cleanup-completed'), g = await contextHostFixture(t);
  const cleanupHost = await g.start({ demDeliveryContext: contextCapability({ resolveBuyer: async (input, options) => {
    if (input.scope.jobId === failing) { options.writable(); throw new Error('TEST the Vet readback failed'); }
    return presentContextAnswer(input);
  } }) });
  assert.equal((await (await g.buyerFor(cleanupHost)).requestContext(failing)).status >= 500, true);
  assert.deepEqual(await readyOf(cleanupHost), [200, []], 'the compensating row holds back only its own order');
  assert.equal((await (await g.buyerFor(cleanupHost)).requestContext(completed)).status, 200);
  await holdReleaseAgain(g.dataDirectory, completed);
  assert.deepEqual(await readyOf(cleanupHost), [503, ['kit_admission_cleanup_pending']]);

  // A host with room for one purchase is full once one context is admitted.
  const h = await contextHostFixture(t), fullHost = await h.start({ maxReservationUnits: PURCHASE_UNITS });
  assert.equal((await (await h.buyerFor(fullHost)).requestContext(jobOf('fills-capacity'))).status, 200);
  assert.deepEqual(await readyOf(fullHost), [503, ['kit_capacity_drain']]);
});

test('/status carries exactly ready, causes, listingPin and discovery times, and no job id, buyer, path, key or count', async (t) => {
  const f = await contextHostFixture(t), host = await f.start(), jobId = jobOf('status-job');
  const before = await request(host, '/status');
  assert.deepEqual([before.status, before.body], [200, { ready: true, causes: [], listingPin: host.listingPin, discovery: null }], 'no document is cached yet');
  assert.equal((await (await f.buyerFor(host)).requestContext(jobId)).status, 200);
  const discovery = await request(host, DACS_SELLER_DISCOVERY_PATH);
  const { issuedAt, expiresAt } = JSON.parse(discovery.text).payload;
  const status = await request(host, '/status');
  assert.deepEqual(Object.keys(status.body).sort(), ['causes', 'discovery', 'listingPin', 'ready']);
  assert.deepEqual(status.body, { ready: true, causes: [], listingPin: host.listingPin, discovery: { issuedAt, expiresAt } });
  for (const absent of [jobId, buyer.claim, f.dataDirectory, 'wire-journal', 'seller.key']) assert.equal(status.text.includes(absent), false, absent);
});

test('health routes are GET only, under 1 KiB, rate-limited and Host-checked', async (t) => {
  const f = await contextHostFixture(t), host = await f.start();
  let sent = 0;
  const counted = async (...args) => { sent++; return request(host, ...args); };
  for (const path of HEALTH_PATHS) {
    const answer = await counted(path);
    assert.equal(answer.status, 200, path);
    assert.ok(Buffer.byteLength(answer.text) <= MAX_STATUS_BODY_BYTES, `${path}: ${answer.text.length} bytes`);
    assert.deepEqual([answer.headers.get('content-type'), answer.headers.get('cache-control'), answer.headers.get(DACS_SELLER_HTTP_HEADER)], ['application/json', 'no-store', null], `${path} is unsigned JSON`);
    assert.equal((await counted(path, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } })).status, 405, `POST ${path}`);
    assert.equal((await counted(path, { method: 'HEAD' })).status, 405, `HEAD ${path}`);
    assert.equal((await counted(path, { body: '{}', headers: { 'content-length': '2' } })).status, 413, `GET ${path} with a body`);
    assert.deepEqual([(await request(host, path, {}, 'another.example.invalid')).status], [421], `${path} under another Host`);
  }
  let answer;
  do {
    answer = await counted('/health');
    if (answer.status === 429) break;
    assert.equal(answer.status, 200, `request ${sent}`);
  } while (sent < RATE_LIMIT * 2);
  assert.ok(sent - 1 >= RATE_LIMIT);
  assert.deepEqual([answer.status, answer.body.error], [429, 'seller_rate_limited']);
});

test('KILL and each stat-error state show kill_present in /ready and /status', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'TEST-status-kill-'));
  t.after(() => { for (const name of ['no-search']) { try { chmodSync(join(root, name), 0o700); } catch { /* not made */ } } rmSync(root, { recursive: true, force: true }); });
  // Each state builds its data directory under `root` and returns the path the KILL check reads.
  const directory = (name) => { const path = join(root, name); mkdirSync(path, { mode: 0o700 }); return path; };
  const withKill = (name, make) => { const path = directory(name); make(join(path, 'KILL')); return path; };
  const states = {
    'an empty regular file': () => withKill('empty', (kill) => writeFileSync(kill, '')),
    'a file the check cannot read': () => withKill('unreadable', (kill) => writeFileSync(kill, 'TEST contents', { mode: 0o000 })),
    'a symlink to a regular file': () => withKill('symlink', (kill) => { writeFileSync(join(root, 'target'), ''); symlinkSync(join(root, 'target'), kill); }),
    'a directory': () => withKill('directory', (kill) => mkdirSync(kill)),
    'a broken symlink': () => withKill('broken', (kill) => symlinkSync(join(root, 'missing'), kill)),
    'a FIFO': () => withKill('fifo', (kill) => assert.equal(spawnSync('mkfifo', [kill]).status, 0)),
    'a KILL path past the length limit': () => { let path = root; while (path.length < 4300) path = join(path, 'd'.repeat(200)); return path; },
    ...(process.getuid?.() === 0 ? {} : { 'a data directory without search permission': () => { const path = directory('no-search'); chmodSync(path, 0o000); return path; } }),
    'a data directory that is a symlink': () => { const real = directory('real'); symlinkSync(real, join(root, 'linked')); return join(root, 'linked'); },
    'a missing data directory': () => join(root, 'absent'),
    'a data directory that is a regular file': () => { writeFileSync(join(root, 'file'), ''); return join(root, 'file'); },
  };
  const routesOver = (dataDirectory) => createPublicRoutes({ listingPin: { listingId: 'TEST-status', version: 1, contentHash: hash('listing') }, discovery: { times: () => null },
    readiness: createHostReadiness(Object.fromEntries(READINESS_CAUSES.map((cause) => [cause, cause === 'kill_present' ? () => killState(dataDirectory).present : () => false]))) });
  for (const [name, make] of Object.entries(states)) {
    const routes = routesOver(make());
    const ready = await routes.answer('/ready'), status = await routes.answer('/status');
    assert.deepEqual([ready.status, JSON.parse(ready.bytes).causes], [503, ['kill_present']], `/ready: ${name}`);
    assert.deepEqual(JSON.parse(status.bytes).causes, ['kill_present'], `/status: ${name}`);
  }
  const clear = routesOver(directory('clear'));
  assert.deepEqual([(await clear.answer('/ready')).status, JSON.parse((await clear.answer('/status')).bytes).ready], [200, true], 'no KILL: ready');
});

test('a host re-held after start shows kit_operation_guard_off in /ready and /status and signs discovery with ready false through the read-only role', async (t) => {
  t.after(() => guard.setKitOperationGuardForTest('testnet-tp1'));
  const f = await contextHostFixture(t), { effect, signer } = countedSigner(), host = await f.start({ signer }), client = await f.buyerFor(host);
  const wire = await wireBuyer({ buyer: BUYER, seller: SELLER, listingPin: host.listingPin, clock: () => NOW });
  const discovery = async () => client.verifyDiscovery(Buffer.from((await request(host, DACS_SELLER_DISCOVERY_PATH)).text));
  assert.equal((await discovery()).ready, true);
  const jobId = jobOf('guard-reheld'), effectsBefore = effect.calls;
  const body = await proposalForInput(agreementInput({ jobId, listing: f.config.listing, buyerBundle: fixtureIdentityBundle(buyer, NOW), generatedAt: NOW }), seller.claim);
  guard.setKitOperationGuardForTest('off');
  assert.deepEqual(await readyOf(host), [503, ['kit_operation_guard_off']]);
  assert.deepEqual((await request(host, '/status')).body.causes, ['kit_operation_guard_off']);
  assert.equal((await discovery()).ready, false, 'discovery is signed ready:false, not refused');
  const refused = await client.post(PATHS.proposals, await wire.signRequest(PATHS.proposals, body, { jobId, agreementHash: body.transportIdentity.agreementHash }));
  assert.deepEqual([refused.status, refused.signed, refused.body.error], [503, true, 'seller_not_ready']);
  assert.equal(effect.calls - effectsBefore, 0, 'nothing reached the effect signer');
  guard.setKitOperationGuardForTest('testnet-tp1');
  assert.deepEqual(await readyOf(host), [200, []]);
  assert.equal((await discovery()).ready, true, 'admitted again, the next GET signs ready:true');
});
