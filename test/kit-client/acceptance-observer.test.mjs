import assert from 'node:assert/strict';
import crypto, { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildObservation,
  checkNoncePrivacy,
  classifyNodeRequest,
  createAcceptanceObserver,
  findNonceLeak,
  KNOWN_LOCAL_NONCE_STORES,
  MAX_RUN_BYTES,
  ObserverError,
  readInstalledPackages,
  startObservationProxy,
} from './acceptance-observer.mjs';

const CATALOG = 'a'.repeat(64);
const BUILD = 'b'.repeat(40);
const PKGS = [{ name: '@kynesyslabs/dacs-client', sha256: 'c'.repeat(64) }];
const CREDENTIAL_ADDR = 'stor-1234567890abcdef1234567890abcdef12345678';
const NONCE_FULL = '9f1e2d3c4b5a69788796a5b4c3d2e1f0deadbeef1234567890abcdef01234567';
const NONCE_REFUSED = '11223344556677889900aabbccddeeff00112233445566778899aabbccddeeff';
const NONCE_EXPIRED = 'fedcba98765432100123456789abcdef102030405060708090a0b0c0d0e0f000';

const baseOpts = (overrides = {}) => ({
  catalog: CATALOG,
  caseId: 'first-purchase-one-node',
  kind: 'fixture',
  by: 'sdk-observer',
  on: { build: BUILD, host: 'node 22, linux', standIns: ['node'] },
  nonces: [NONCE_FULL],
  ...overrides,
});

function snapshotTree(root) {
  const entries = [];
  const walk = (dir, prefix) => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      const st = lstatSync(full);
      if (st.isDirectory()) {
        entries.push([rel, 'dir']);
        walk(full, rel);
      } else if (st.isSymbolicLink()) {
        entries.push([rel, 'link', readlinkSync(full)]);
      } else {
        entries.push([rel, 'file', createHash('sha256').update(readFileSync(full)).digest('hex'), st.size]);
      }
    }
  };
  walk(root, '');
  return entries;
}

test('refuses to set a judged verdict inside the passive observer', () => {
  assert.throws(
    () => createAcceptanceObserver(baseOpts({ judged: { result: 'passed', why: 'self' } })),
    (err) => err instanceof ObserverError && err.reason === 'observer-authority-forbidden',
  );
  const obs = createAcceptanceObserver(baseOpts());
  const run = obs.buildRun();
  assert.equal(Object.hasOwn(run, 'judged'), false);
});

test('refuses live runs from the local observer', () => {
  assert.throws(
    () => createAcceptanceObserver(baseOpts({ kind: 'live' })),
    (err) => err instanceof ObserverError && err.reason === 'observer-live-forbidden',
  );
});

test('refuses installed runs without verified package digests', () => {
  assert.throws(
    () => createAcceptanceObserver(baseOpts({ kind: 'installed', appDir: tmpdir(), on: { build: BUILD, host: 'node 22', packages: [], standIns: ['node'] } })),
    (err) => err instanceof ObserverError && err.reason === 'observer-missing-packages',
  );
});

// A folder as npm leaves it after installing one archive, and the source folder beside it.
function installedFolder(t) {
  const dir = mkdtempSync(join(tmpdir(), 'observer-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const name = PKGS[0].name, archive = join(dir, 'client.tgz'), folder = join(dir, 'app/node_modules', name);
  mkdirSync(folder, { recursive: true });
  mkdirSync(join(dir, 'source'));
  writeFileSync(archive, 'packed client');
  for (const file of [join(folder, 'index.mjs'), join(dir, 'source/index.mjs')]) writeFileSync(file, '');
  symlinkSync(join(dir, 'source/index.mjs'), join(folder, 'linked.mjs'));
  const lock = (entry) => writeFileSync(join(dir, 'app/package-lock.json'), JSON.stringify({ packages: { [`node_modules/${name}`]: entry } }));
  const integrity = `sha512-${createHash('sha512').update('packed client').digest('base64')}`;
  lock({ integrity });
  return { dir, app: join(dir, 'app'), name, archive, folder, lock, integrity };
}

test('refuses a package that was not installed from its archive', (t) => {
  const { dir, app, name, archive, lock, integrity } = installedFolder(t);
  assert.deepEqual(readInstalledPackages(app, [{ name, archive }]), [{ name, sha256: createHash('sha256').update('packed client').digest('hex') }]);
  const refused = (err) => err instanceof ObserverError && err.reason === 'observer-package-not-installed';
  writeFileSync(join(dir, 'other.tgz'), 'another client');
  assert.throws(() => readInstalledPackages(app, [{ name, archive: join(dir, 'other.tgz') }]), refused);
  lock({ integrity, link: true });
  assert.throws(() => readInstalledPackages(app, [{ name, archive }]), refused);
});

test('refuses a buyer or seller process that does not run the installed packages', (t) => {
  const { dir, app, folder } = installedFolder(t);
  const obs = createAcceptanceObserver(baseOpts({ kind: 'installed', appDir: app, on: { build: BUILD, host: 'node 22', packages: PKGS, standIns: ['node'] } }));
  obs.startProcess('buyer', { loaded: [join(folder, 'index.mjs')] });
  for (const loaded of [[], [join(dir, 'source/index.mjs')], [join(folder, 'linked.mjs')]]) {
    assert.throws(() => obs.startProcess('buyer', { loaded }), (err) => err instanceof ObserverError && err.reason === 'observer-not-installed');
  }
});

test('uses no outbound network, signing key, wallet, or file write of its own', async (t) => {
  const source = readFileSync(new URL('./acceptance-observer.mjs', import.meta.url), 'utf8');
  const imports = [...source.matchAll(/^\s*import\s+(.+?)\s+from\s+['"]([^'"]+)['"];?/gm)].map((m) => [m[2], m[1].replace(/\s+/g, ' ').trim()]);
  assert.deepEqual(imports, [
    ['node:crypto', '{ createHash }'],
    ['node:fs', '{ readFileSync, realpathSync }'],
    ['node:http', '{ createServer as createHttpServer }'],
    ['node:https', '{ createServer as createHttpsServer }'],
    ['node:path', '{ join, sep }'],
    ['../../packages/dacs-client/src/util/deep-freeze.mjs', '{ deepFreeze }'],
  ]);
  assert.equal(/\bimport\s*\(|\brequire\s*\(|\bfetch\s*\(/.test(source), false);
  const { dir, app, name, archive, folder } = installedFolder(t);
  const before = snapshotTree(dir);
  const origFetch = globalThis.fetch;
  const origHttpReq = http.request;
  const origHttpGet = http.get;
  const origHttpsReq = https.request;
  const origHttpsGet = https.get;
  const origSign = crypto.sign;
  const origCreateSign = crypto.createSign;
  const alarm = (what) => () => { throw new Error(`observer performed forbidden action: ${what}`); };
  globalThis.fetch = alarm('fetch');
  http.request = alarm('http.request');
  http.get = alarm('http.get');
  https.request = alarm('https.request');
  https.get = alarm('https.get');
  crypto.sign = alarm('crypto.sign');
  crypto.createSign = alarm('crypto.createSign');
  try {
    const packages = readInstalledPackages(app, [{ name, archive }]);
    const obs = createAcceptanceObserver(baseOpts({ kind: 'installed', appDir: app, on: { build: BUILD, host: 'node 22', packages, standIns: [] } }));
    assert.equal(Object.isFrozen(obs), true);
    assert.deepEqual(
      Object.keys(obs).sort(),
      ['buildRun', 'endProcess', 'markReadingSaved', 'markWatchGap', 'readingSummary', 'recordAnswer', 'recordEvent', 'recordRequest', 'startProcess'],
    );
    const pid = obs.startProcess('buyer', { watchedEvents: ['credential call', 'credential question'], loaded: [join(folder, 'index.mjs')] });
    obs.recordEvent({ event: 'credential call', by: 'buyer', job: 'j1', happened: 'yes' });
    obs.recordRequest({ classification: 'credential-proof' }, 'j1', 'buyer');
    obs.markReadingSaved('j1', 'buyer');
    obs.recordAnswer({ job: 'j1', by: 'buyer', status: 'delivered' });
    obs.endProcess(pid);
    assert.equal(obs.readingSummary('j1', 'buyer').readAgain, false);
    const run = obs.buildRun();
    assert.equal(Object.hasOwn(run, 'judged'), false);
    const observation = buildObservation({
      catalog: CATALOG, build: BUILD, host: 'seller', mode: 'installed-consumer', packages, runs: [run],
      artifacts: {
        logsAndErrors: [{ surface: 'log', text: 'ok' }],
        requests: [{ surface: 'req', url: '/' }],
        publicRecords: [{ surface: 'pub', text: '{}', challengeOpen: true }],
        evidenceAndStatus: [{ surface: 'ev', kind: 'evidence', text: '{}' }],
      },
      nonces: [NONCE_FULL],
    });
    const proxy = await startObservationProxy({
      credentialAddresses: [CREDENTIAL_ADDR],
      forward: async () => ({ status: 200, headers: {}, body: 'ok' }),
      onRequest: (request) => obs.recordRequest(request, 'j1', 'buyer'),
    });
    t.after(() => proxy.close());
    const proxyStatus = await new Promise((resolve, reject) => {
      const req = origHttpReq(`${proxy.endpoint}storage-program/${CREDENTIAL_ADDR}`, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode));
      });
      req.on('error', reject);
      req.end();
    });
    assert.equal(proxyStatus, 200);
    assert.equal(Object.isFrozen(observation), true);
    assert.deepEqual(snapshotTree(dir), before);
  } finally {
    globalThis.fetch = origFetch;
    http.request = origHttpReq;
    http.get = origHttpGet;
    https.request = origHttpsReq;
    https.get = origHttpsGet;
    crypto.sign = origSign;
    crypto.createSign = origCreateSign;
  }
});

test('counts a question whose answer never comes and closes without replying', async (t) => {
  const obs = createAcceptanceObserver(baseOpts());
  const proxy = await startObservationProxy({
    credentialAddresses: [CREDENTIAL_ADDR],
    forward: async () => { throw new Error('no answer'); },
    onRequest: (request) => obs.recordRequest(request, 'j1'),
  });
  t.after(() => proxy.close());
  let gotResponse = false;
  await assert.rejects(new Promise((resolve, reject) => {
    const req = http.request(`${proxy.endpoint}storage-program/${CREDENTIAL_ADDR}`, (res) => {
      gotResponse = true;
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end();
  }));
  assert.equal(gotResponse, false);
  assert.deepEqual(obs.buildRun().seen, [{ event: 'credential question', by: 'buyer', job: 'j1', happened: 'yes' }]);
});

test('refuses an emitted run record larger than one mebibyte', () => {
  const obs = createAcceptanceObserver(baseOpts());
  obs.recordAnswer({ job: 'j1', by: 'buyer', status: 'x'.repeat(MAX_RUN_BYTES) });
  assert.throws(
    () => obs.buildRun(),
    (err) => err instanceof ObserverError && err.reason === 'observer-oversized-run',
  );
});

test('refuses an emitted run record that contains a registered session nonce', () => {
  const obs = createAcceptanceObserver(baseOpts());
  obs.recordAnswer({ job: 'j1', by: 'buyer', status: `leaked ${NONCE_FULL}` });
  assert.throws(
    () => obs.buildRun(),
    (err) => err instanceof ObserverError && err.reason === 'observer-secret-in-run' && !err.message.includes(NONCE_FULL),
  );
});

test('forwards HTTP bytes unchanged and classifies credential questions below retries and ordinary readers', async (t) => {
  const seenUpstream = [];
  const proxy = await startObservationProxy({
    credentialAddresses: [CREDENTIAL_ADDR],
    forward: async ({ method, url, body }) => {
      seenUpstream.push({ method, url, body: body.toString('utf8') });
      return { status: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from('{"ok":true}') };
    },
  });
  t.after(() => proxy.close());

  const proofBody = JSON.stringify({ method: 'nodeCall', params: [{ message: 'getStorageProof', address: CREDENTIAL_ADDR }] });
  const r1 = await fetch(proxy.endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: proofBody });
  assert.equal(r1.status, 200);
  assert.equal(await r1.text(), '{"ok":true}');
  assert.equal(seenUpstream[0].body, proofBody);

  const r2 = await fetch(`${proxy.endpoint}storage-program/${CREDENTIAL_ADDR}`);
  assert.equal(r2.status, 200);

  const r3 = await fetch(`${proxy.endpoint}ordinary-read?target=${CREDENTIAL_ADDR}`);
  assert.equal(r3.status, 200);

  assert.deepEqual(proxy.requests.map((r) => r.classification), ['credential-proof', 'credential-record', 'credential-other']);
  assert.equal(classifyNodeRequest({ method: 'POST', url: '/', body: JSON.stringify({ params: [{ extra: 'broadcastTx' }] }) }), 'write-or-payment');
});

test('counts the readings of each side and flags a reading after a saved one', () => {
  const call = (by = 'buyer') => ({ event: 'credential call', by, job: 'j1', happened: 'yes' });
  const question = { event: 'credential question', by: 'buyer', job: 'j1', happened: 'yes' };
  const watch = { watchedEvents: ['credential call', 'credential question'] };

  const once = createAcceptanceObserver(baseOpts());
  const onceP1 = once.startProcess('buyer', watch);
  once.recordEvent(call());
  for (let i = 0; i < 5; i += 1) once.recordEvent(question);
  once.markReadingSaved('j1', 'buyer');
  once.endProcess(onceP1);
  once.endProcess(once.startProcess('buyer', { ...watch, restart: true, job: 'j1' }));
  assert.deepEqual(once.readingSummary('j1', 'buyer'), { calls: 1, questions: 5, saved: true, afterSavedCalls: 0, afterSavedQuestions: 0, readAgain: false });

  const lost = createAcceptanceObserver(baseOpts());
  const lostP1 = lost.startProcess('buyer', watch);
  lost.recordEvent(call());
  lost.endProcess(lostP1);
  const lostP2 = lost.startProcess('buyer', { ...watch, restart: true, job: 'j1' });
  lost.recordEvent(call());
  lost.markReadingSaved('j1', 'buyer');
  lost.endProcess(lostP2);
  assert.equal(lost.readingSummary('j1', 'buyer').readAgain, false);

  const secondCall = createAcceptanceObserver(baseOpts());
  const secondP1 = secondCall.startProcess('buyer', watch);
  secondCall.recordEvent(call());
  secondCall.markReadingSaved('j1', 'buyer');
  secondCall.recordEvent(call());
  secondCall.endProcess(secondP1);
  assert.equal(secondCall.readingSummary('j1', 'buyer').readAgain, true);

  const lateQuestion = createAcceptanceObserver(baseOpts());
  const lateP1 = lateQuestion.startProcess('buyer', watch);
  lateQuestion.recordEvent(call());
  lateQuestion.markReadingSaved('j1', 'buyer');
  lateQuestion.recordEvent(question);
  lateQuestion.endProcess(lateP1);
  assert.equal(lateQuestion.readingSummary('j1', 'buyer').readAgain, true);

  const twoSides = createAcceptanceObserver(baseOpts());
  const buyerP = twoSides.startProcess('buyer', watch);
  const sellerP = twoSides.startProcess('seller', watch);
  twoSides.recordEvent(call());
  twoSides.markReadingSaved('j1', 'buyer');
  twoSides.recordEvent(call('seller'));
  twoSides.endProcess(buyerP);
  twoSides.endProcess(sellerP);
  assert.equal(twoSides.readingSummary('j1', 'seller').readAgain, false);
  assert.equal(twoSides.readingSummary('j1', 'seller').calls, 1);
});

test('downgrades watched coverage to in part when a second or restarted process misses a watch, ends uncleanly or has a gap', () => {
  const whole = createAcceptanceObserver(baseOpts());
  whole.endProcess(whole.startProcess('buyer', { watchedEvents: ['credential question'] }));
  whole.endProcess(whole.startProcess('buyer', { watchedEvents: ['credential question'] }));
  assert.deepEqual(whole.buildRun().watched, [{ event: 'credential question', by: 'buyer', how: 'whole' }]);

  const missed = createAcceptanceObserver(baseOpts());
  missed.endProcess(missed.startProcess('buyer', { watchedEvents: ['credential question'] }));
  missed.endProcess(missed.startProcess('buyer', { watchedEvents: [] }));
  assert.deepEqual(missed.buildRun().watched, [{ event: 'credential question', by: 'buyer', how: 'in part' }]);

  const noEnd = createAcceptanceObserver(baseOpts());
  noEnd.startProcess('buyer', { watchedEvents: ['payment'] });
  assert.deepEqual(noEnd.buildRun().watched, [{ event: 'payment', by: 'buyer', how: 'in part' }]);

  const unclean = createAcceptanceObserver(baseOpts());
  unclean.endProcess(unclean.startProcess('buyer', { watchedEvents: ['payment'] }), { clean: false });
  assert.deepEqual(unclean.buildRun().watched, [{ event: 'payment', by: 'buyer', how: 'in part' }]);

  const uncleanThenClean = createAcceptanceObserver(baseOpts());
  const p = uncleanThenClean.startProcess('buyer', { watchedEvents: ['payment'] });
  uncleanThenClean.endProcess(p, { clean: false });
  uncleanThenClean.endProcess(p);
  assert.deepEqual(uncleanThenClean.buildRun().watched, [{ event: 'payment', by: 'buyer', how: 'in part' }]);

  const gapped = createAcceptanceObserver(baseOpts());
  gapped.endProcess(gapped.startProcess('buyer', { watchedEvents: ['write'] }));
  gapped.markWatchGap('buyer', 'write');
  assert.deepEqual(gapped.buildRun().watched, [{ event: 'write', by: 'buyer', how: 'in part' }]);
});

test('refuses a scan and a run without the nonce they have to look for', () => {
  const refused = (err) => err instanceof ObserverError && err.reason === 'observer-invalid-nonce';
  assert.throws(() => checkNoncePrivacy({ logsAndErrors: [] }, []), refused);
  assert.throws(() => createAcceptanceObserver(baseOpts({ nonces: undefined })), refused);
});

test('refuses a nonce shorter than 16 characters so leak scans cannot run on trivial tokens', () => {
  assert.throws(
    () => checkNoncePrivacy({ logsAndErrors: [] }, ['short']),
    (err) => err instanceof ObserverError && err.reason === 'observer-invalid-nonce',
  );
});

test('detects nonce leaks in logs, errors, console output and diagnostic files across full, refused and expired purchases', () => {
  const nonces = [NONCE_FULL, NONCE_REFUSED, NONCE_EXPIRED];
  const clean = checkNoncePrivacy({
    logsAndErrors: [
      { surface: 'full:log', text: 'purchase completed' },
      { surface: 'refused:error', text: 'presentation refused' },
      { surface: 'expired:stdout', text: 'challenge expired' },
      { surface: 'diagnostic:file', text: 'status summary ok' },
    ],
  }, nonces);
  assert.equal(clean.ok, true);

  const b64url = Buffer.from(NONCE_REFUSED, 'hex').toString('base64url');
  const leaked = checkNoncePrivacy({
    logsAndErrors: [{ surface: 'refused:error', text: `bad nonce=${b64url}` }],
  }, nonces);
  assert.equal(leaked.ok, false);
  assert.deepEqual(leaked.failures, [{ check: 'logs-and-errors', surface: 'refused:error', matchKind: 'full' }]);

  const unreadable = checkNoncePrivacy({
    logsAndErrors: [{ surface: 'diagnostic:file', text: 'read in part', unreadable: true }],
  }, nonces);
  assert.equal(unreadable.ok, false);
  assert.deepEqual(unreadable.failures, [{ check: 'logs-and-errors', surface: 'diagnostic:file', matchKind: 'unreadable' }]);

  const noText = checkNoncePrivacy({ logsAndErrors: [{ surface: 'full:log' }] }, nonces);
  assert.deepEqual(noText.failures, [{ check: 'logs-and-errors', surface: 'full:log', matchKind: 'unreadable' }]);
});

test('detects nonce leaks in URLs, query strings, redirects and Referer headers', () => {
  const nonces = [NONCE_FULL, NONCE_REFUSED, NONCE_EXPIRED];
  const clean = checkNoncePrivacy({
    requests: [{ surface: 'r1', url: '/dacs/v1/sessions/begin', query: '?v=1', redirectLocation: '', referer: 'https://buyer.example/' }],
  }, nonces);
  assert.equal(clean.ok, true);

  const inUrl = checkNoncePrivacy({ requests: [{ surface: 'r-url', url: `/s/${NONCE_FULL}` }] }, nonces);
  assert.deepEqual(inUrl.failures, [{ check: 'request-addresses', surface: 'r-url:url', matchKind: 'full' }]);

  const inQuery = checkNoncePrivacy({ requests: [{ surface: 'r-q', url: '/', query: `?code=${encodeURIComponent(NONCE_REFUSED)}` }] }, nonces);
  assert.deepEqual(inQuery.failures, [{ check: 'request-addresses', surface: 'r-q:query', matchKind: 'full' }]);

  const inRedirect = checkNoncePrivacy({ requests: [{ surface: 'r-redir', url: '/', redirectLocation: `https://other.invalid/${NONCE_EXPIRED}` }] }, nonces);
  assert.deepEqual(inRedirect.failures, [{ check: 'request-addresses', surface: 'r-redir:redirect', matchKind: 'full' }]);

  const inReferer = checkNoncePrivacy({ requests: [{ surface: 'r-ref', url: '/', referer: `https://buyer.invalid/?n=${NONCE_FULL}` }] }, nonces);
  assert.deepEqual(inReferer.failures, [{ check: 'request-addresses', surface: 'r-ref:referer', matchKind: 'full' }]);
});

test('detects full and partial nonce leaks on chain or in public records while the challenge is open', () => {
  const clean = checkNoncePrivacy({
    publicRecords: [
      { surface: 'chain:open-write', text: '{"kind":"VetRecord"}', challengeOpen: true },
      { surface: 'chain:post-consume-bundle', text: `{"sessionNonce":"${NONCE_FULL}"}`, challengeOpen: false },
    ],
  }, [NONCE_FULL]);
  assert.equal(clean.ok, true);

  const fullLeak = checkNoncePrivacy({
    publicRecords: [{ surface: 'chain:open-write', text: `{"note":"${NONCE_FULL}"}` }],
  }, [NONCE_FULL]);
  assert.deepEqual(fullLeak.failures, [{ check: 'public-while-open', surface: 'chain:open-write', matchKind: 'full' }]);

  const partialLeak = checkNoncePrivacy({
    publicRecords: [{ surface: 'public:discovery', text: `prefix:${NONCE_FULL.slice(3, 19)}:tail`, challengeOpen: true }],
  }, [NONCE_FULL]);
  assert.deepEqual(partialLeak.failures, [{ check: 'public-while-open', surface: 'public:discovery', matchKind: 'partial' }]);
});

test('detects nonce leaks in saved evidence bundles and third-party status replies', () => {
  const clean = checkNoncePrivacy({
    evidenceAndStatus: [
      { surface: 'evidence:bundle', kind: 'evidence', recipient: 'buyer', text: '{"status":"closed"}' },
      { surface: 'status:buyer', kind: 'status', recipient: 'buyer', text: `private:${NONCE_FULL}` },
      { surface: 'status:other', kind: 'status', recipient: 'other', text: '{"status":"open"}' },
    ],
  }, [NONCE_FULL]);
  assert.equal(clean.ok, true);

  const evidenceLeak = checkNoncePrivacy({
    evidenceAndStatus: [{ surface: 'evidence:bundle', kind: 'evidence', recipient: 'buyer', text: `{"n":"${NONCE_FULL}"}` }],
  }, [NONCE_FULL]);
  assert.deepEqual(evidenceLeak.failures, [{ check: 'evidence-for-others', surface: 'evidence:bundle', matchKind: 'full' }]);

  const thirdPartyLeak = checkNoncePrivacy({
    evidenceAndStatus: [{ surface: 'status:auditor', kind: 'status', recipient: 'other', text: `{"n":"${NONCE_FULL}"}` }],
  }, [NONCE_FULL]);
  assert.deepEqual(thirdPartyLeak.failures, [{ check: 'evidence-for-others', surface: 'status:auditor', matchKind: 'full' }]);
});

const observed = (calls, overrides = {}) => {
  const obs = createAcceptanceObserver(baseOpts(overrides));
  const buyer = obs.startProcess('buyer', { watchedEvents: ['credential call'], loaded: overrides.loaded });
  const seller = obs.startProcess('seller', { watchedEvents: ['credential call'], loaded: overrides.loaded });
  for (let i = 0; i < calls; i += 1) obs.recordEvent({ event: 'credential call', by: 'buyer', job: 'j1', happened: 'yes' });
  obs.endProcess(buyer);
  obs.endProcess(seller);
  return obs.buildRun();
};
const surfaces = () => ({
  logsAndErrors: [{ surface: 'full:log', text: 'purchase completed' }],
  requests: [{ surface: 'r1', url: '/' }],
  publicRecords: [{ surface: 'chain:write', text: '{}', challengeOpen: true }],
  evidenceAndStatus: [{ surface: 'evidence:bundle', kind: 'evidence', text: '{}' }],
});
const observationOf = (overrides = {}) => buildObservation({
  catalog: CATALOG, build: BUILD, host: 'seller', mode: 'recorded-adapter', runs: [observed(2)], artifacts: surfaces(), nonces: [NONCE_FULL], ...overrides,
});
const cleanOf = (observation, control) => observation.noncePrivacyControls.find((entry) => entry.control === control).cleanPassed;

test('gives an observation that names its runs and calls a surface clean only when it was looked at', () => {
  const runs = [observed(2), observed(3)];
  const good = observationOf({ runs });
  assert.deepEqual(good.runDigests, runs.map((run) => createHash('sha256').update(JSON.stringify(run)).digest('hex')));
  assert.equal(good.maxCredentialCallsPerJob, 3);
  assert.equal(good.noncePrivacyControls.length, 4);
  assert.ok(good.noncePrivacyControls.every((entry) => entry.cleanPassed && entry.leakControlFailedAsExpected));

  const noRequests = observationOf({ artifacts: { ...surfaces(), requests: [] } });
  assert.equal(cleanOf(noRequests, 'nonce-in-request-addresses'), false);

  const onlyClosedPublic = observationOf({ artifacts: { ...surfaces(), publicRecords: [{ surface: 'bundle:closed', text: NONCE_FULL, challengeOpen: false }] } });
  assert.equal(cleanOf(onlyClosedPublic, 'nonce-public-while-challenge-open'), false);

  const onlyBuyerStatus = observationOf({ artifacts: { ...surfaces(), evidenceAndStatus: [{ surface: 'status:buyer', kind: 'status', recipient: 'buyer', text: NONCE_FULL }] } });
  assert.equal(cleanOf(onlyBuyerStatus, 'nonce-in-evidence-for-others'), false);

  const leaked = observationOf({ artifacts: { ...surfaces(), logsAndErrors: [{ surface: 'full:log', text: NONCE_FULL }] } });
  assert.equal(cleanOf(leaked, 'nonce-in-logs-and-errors'), false);
});

test('refuses an observation without runs or with runs of another kind, build or package file', (t) => {
  const { app, folder } = installedFolder(t);
  const installed = observed(2, { kind: 'installed', appDir: app, on: { build: BUILD, host: 'node 22', packages: PKGS, standIns: [] }, loaded: [join(folder, 'index.mjs')] });
  const mode = 'installed-consumer';
  assert.equal(observationOf({ mode, packages: PKGS, runs: [installed] }).runDigests.length, 1);
  for (const wrong of [
    { mode, packages: PKGS, runs: [] },
    { mode, packages: PKGS, runs: [observed(2)] },
    { mode, packages: PKGS, runs: [installed], build: 'd'.repeat(40) },
    { mode, packages: [{ ...PKGS[0], sha256: 'e'.repeat(64) }], runs: [installed] },
  ]) assert.throws(() => observationOf(wrong), (err) => err instanceof ObserverError && err.reason === 'observer-run-mismatch');
});

test('observes seller delivery and payment_belongs_to_another_order across a restart and failed claims without setting judged', () => {
  const watchRun = (cleanRestart) => {
    const obs = createAcceptanceObserver(baseOpts({ caseId: 'one-payment-claimed-for-two-purchases' }));
    const s1 = obs.startProcess('seller', { watchedEvents: ['delivery'] });
    obs.recordEvent({ event: 'delivery', by: 'seller', job: 'first', happened: 'yes' });
    obs.recordAnswer({ status: 'delivered', by: 'seller', job: 'first' });
    obs.recordAnswer({ job: 'second', by: 'seller', status: 'rejected', cause: 'demos-transfer-party-or-identity-mismatch' });
    obs.recordAnswer({ job: 'second', by: 'seller', status: 'rejected', cause: 'payment_belongs_to_another_order' });
    obs.endProcess(s1);
    const s2 = obs.startProcess('seller', { watchedEvents: ['delivery'], restart: true, job: 'second' });
    obs.recordAnswer({ job: 'second', by: 'seller', status: 'rejected', cause: 'payment_belongs_to_another_order' });
    obs.recordEvent({ event: 'delivery', by: 'seller', job: 'concurrent first', happened: 'yes' });
    obs.recordAnswer({ job: 'concurrent first', by: 'seller', status: 'payment-evidenced' });
    obs.recordAnswer({ job: 'concurrent second', by: 'seller', status: 'rejected', cause: 'payment_belongs_to_another_order' });
    obs.endProcess(s2, { clean: cleanRestart });
    return obs.buildRun();
  };
  const good = watchRun(true);
  assert.equal(Object.hasOwn(good, 'judged'), false);
  assert.deepEqual(good.watched, [{ event: 'delivery', by: 'seller', how: 'whole' }]);
  assert.deepEqual(good.seen.filter((e) => e.event === 'delivery').map((e) => e.job), ['first', 'concurrent first']);
  assert.equal(good.seen.some((e) => e.event === 'restart' && e.by === 'seller' && e.job === 'second'), true);
  assert.equal(good.answers.filter((a) => a.by === 'seller' && a.cause === 'payment_belongs_to_another_order').length, 3);
  assert.deepEqual(Object.keys(good.answers[0]), ['job', 'by', 'status']);
  assert.deepEqual(watchRun(false).watched, [{ event: 'delivery', by: 'seller', how: 'in part' }]);
});

test('reports unknown counts unless watches are whole and every call has a job and says yes', () => {
  const unknownSummary = (saved = false, readAgain = 'unknown') => ({
    calls: 'unknown', questions: 'unknown', saved, afterSavedCalls: 'unknown', afterSavedQuestions: 'unknown', readAgain,
  });
  const watch = { watchedEvents: ['credential call', 'credential question'] };

  const unwatched = createAcceptanceObserver(baseOpts());
  assert.deepEqual(unwatched.readingSummary('j1', 'buyer'), unknownSummary());
  assert.equal(observationOf({ runs: [unwatched.buildRun()] }).maxCredentialCallsPerJob, 'unknown');

  const partialObs = createAcceptanceObserver(baseOpts());
  const pBuyer = partialObs.startProcess('buyer', { watchedEvents: ['credential call'] });
  partialObs.recordEvent({ event: 'credential call', by: 'buyer', job: 'j1', happened: 'yes' });
  partialObs.endProcess(pBuyer);
  assert.deepEqual(partialObs.readingSummary('j1', 'buyer'), unknownSummary());
  assert.equal(observationOf({ runs: [partialObs.buildRun()] }).maxCredentialCallsPerJob, 'unknown');

  const seenAfterUnwatched = createAcceptanceObserver(baseOpts());
  seenAfterUnwatched.startProcess('buyer', watch);
  seenAfterUnwatched.markReadingSaved('j1', 'buyer');
  seenAfterUnwatched.recordEvent({ event: 'credential call', by: 'buyer', job: 'j1', happened: 'yes' });
  assert.deepEqual(seenAfterUnwatched.readingSummary('j1', 'buyer'), unknownSummary(true, true));

  for (const bad of [{ event: 'credential call', by: 'buyer', happened: 'yes' }, { event: 'credential call', by: 'buyer', job: 'j1', happened: 'unknown' }]) {
    const obs = createAcceptanceObserver(baseOpts());
    const b = obs.startProcess('buyer', watch);
    const s = obs.startProcess('seller', watch);
    obs.markReadingSaved('j1', 'buyer');
    obs.recordEvent(bad);
    obs.endProcess(b);
    obs.endProcess(s);
    assert.deepEqual(obs.readingSummary('j1', 'buyer'), unknownSummary(true));
    assert.equal(observationOf({ runs: [obs.buildRun()] }).maxCredentialCallsPerJob, 'unknown');
  }

  const sellerCalls = createAcceptanceObserver(baseOpts());
  const sb = sellerCalls.startProcess('buyer', watch);
  const ss = sellerCalls.startProcess('seller', watch);
  sellerCalls.recordEvent({ event: 'credential call', by: 'buyer', job: 'j1', happened: 'yes' });
  for (let i = 0; i < 3; i += 1) sellerCalls.recordEvent({ event: 'credential call', by: 'seller', job: 'j1', happened: 'yes' });
  sellerCalls.endProcess(sb);
  sellerCalls.endProcess(ss);
  assert.equal(observationOf({ runs: [sellerCalls.buildRun()] }).maxCredentialCallsPerJob, 3);
});

test('records an interrupted request body as a gap in credential questions', async (t) => {
  const obs = createAcceptanceObserver(baseOpts());
  const id = obs.startProcess('buyer', { watchedEvents: ['credential question'] });
  let forwards = 0;
  const proxy = await startObservationProxy({
    forward: async () => { forwards++; return { status: 200 }; },
    onRequest: (request) => obs.recordRequest(request, 'j1'),
  });
  t.after(() => proxy.close());
  await new Promise((resolve, reject) => {
    const socket = net.connect(Number(new URL(proxy.endpoint).port), '127.0.0.1', () => {
      socket.end('POST / HTTP/1.1\r\nHost: localhost\r\nContent-Length: 20\r\n\r\npart');
    });
    socket.resume();
    socket.on('error', reject);
    socket.on('close', resolve);
  });
  obs.endProcess(id);
  assert.equal(forwards, 0);
  assert.equal(proxy.requests.length, 1);
  assert.equal(checkNoncePrivacy({ requests: proxy.requests }, [NONCE_FULL]).failures[0].matchKind, 'unreadable');
  assert.equal(obs.buildRun().watched[0].how, 'in part');
});

test('checks each location in a redirect header list', async (t) => {
  const proxy = await startObservationProxy({
    forward: async () => ({ status: 302, headers: { Location: ['/', '/' + NONCE_FULL] } }),
  });
  t.after(() => proxy.close());
  const response = await fetch(proxy.endpoint, { redirect: 'manual' });
  await response.body?.cancel();
  const scan = checkNoncePrivacy({ requests: proxy.requests }, [NONCE_FULL]);
  assert.deepEqual(scan.failures.map((entry) => entry.surface), ['request:redirect']);
});

test('records raw forwarded request addresses cut at the first question mark and answers double slash', async (t) => {
  const proxy = await startObservationProxy({
    forward: async () => ({ status: 200, headers: { 'x-reply': 'kept' }, body: 'ok' }),
  });
  t.after(() => proxy.close());
  const { port } = new URL(proxy.endpoint);
  const sendRaw = (path) => new Promise((resolve, reject) => {
    const socket = net.connect(Number(port), '127.0.0.1', () => {
      socket.write(`GET ${path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`);
    });
    let data = '';
    socket.on('data', (chunk) => { data += chunk.toString('utf8'); });
    socket.on('end', () => resolve(data));
    socket.on('error', reject);
  });
  const cases = [
    [`//${NONCE_FULL}/x`, `//${NONCE_FULL}/x`, ''],
    [`/a/${NONCE_FULL}/../b`, `/a/${NONCE_FULL}/../b`, ''],
    [`http://${NONCE_FULL}.example/x`, `http://${NONCE_FULL}.example/x`, ''],
    ['/p?a=1?b=2', '/p', '?a=1?b=2'],
    ['//', '//', ''],
  ];
  for (const [target] of cases) {
    const response = await sendRaw(target);
    assert.match(response, /^HTTP\/1\.1 200 /);
  }
  assert.deepEqual(proxy.requests.map((r) => [r.url, r.query]), cases.map(([, u, q]) => [u, q]));
  const scan = checkNoncePrivacy({ requests: proxy.requests.slice(0, 3).map((r, i) => ({ surface: `r${i}`, ...r })) }, [NONCE_FULL]);
  assert.equal(scan.ok, false);
  assert.deepEqual(scan.failures.map((f) => f.surface), ['r0:url', 'r1:url', 'r2:url']);
});

test('forwards each request once and preserves custom request and response headers', async (t) => {
  const seen = [];
  const proxy = await startObservationProxy({
    forward: async ({ headers }) => {
      seen.push(headers['x-req-test']);
      return { status: 200, headers: { 'x-res-test': 'res-value' }, body: 'ok' };
    },
  });
  t.after(() => proxy.close());
  const reply = await fetch(`${proxy.endpoint}ping`, { headers: { 'x-req-test': 'req-value' } });
  assert.equal(reply.status, 200);
  assert.equal(reply.headers.get('x-res-test'), 'res-value');
  assert.deepEqual(seen, ['req-value']);
});

test('scans surface names for nonces and never echoes a nonce in failure objects', () => {
  const scan = checkNoncePrivacy({
    logsAndErrors: [
      { surface: `dir/${NONCE_FULL}.log`, text: 'clean' },
      { surface: `fail/${NONCE_FULL}.log`, text: `also ${NONCE_FULL}` },
      { surface: `bad/${NONCE_FULL}.log`, text: 'x', unreadable: true },
    ],
    requests: [{ surface: `req-${NONCE_FULL}`, url: '/' }],
    publicRecords: [{ surface: `pub-${NONCE_FULL}`, text: '{}', challengeOpen: true }],
    evidenceAndStatus: [{ surface: `ev-${NONCE_FULL}`, kind: 'evidence', text: '{}' }],
  }, [NONCE_FULL]);
  assert.equal(scan.ok, false);
  assert.equal(scan.failures.length, 6);
  assert.equal(JSON.stringify(scan).includes(NONCE_FULL), false);
  assert.ok(scan.failures.every((f) => f.surface === 'redacted-surface'));
});

test('detects encoded, grouped, byte-list, hex-of-text, percent-encoded, and uppercase nonce spellings', () => {
  const raw = Buffer.from(NONCE_FULL, 'hex');
  const utf8 = Buffer.from(NONCE_FULL, 'utf8');
  for (const pad of [0, 1, 2]) {
    const prefix = Buffer.alloc(pad, 0x41);
    for (const encoding of ['base64', 'base64url']) {
      assert.equal(findNonceLeak(Buffer.concat([prefix, utf8, prefix]).toString(encoding), NONCE_FULL).leaked, true);
      assert.equal(findNonceLeak(Buffer.concat([prefix, raw, prefix]).toString(encoding), NONCE_FULL).leaked, true);
    }
  }
  const b64WithSlash = Buffer.from(NONCE_REFUSED, 'hex').toString('base64');
  assert.ok(b64WithSlash.includes('/'));
  assert.equal(findNonceLeak(`?n=${encodeURIComponent(b64WithSlash)}`, NONCE_REFUSED).leaked, true);
  assert.equal(findNonceLeak(JSON.stringify({ type: 'Buffer', data: [...raw] }), NONCE_FULL).leaked, true);
  assert.equal(findNonceLeak([...utf8].join(', '), NONCE_FULL).leaked, true);
  assert.equal(findNonceLeak(utf8.toString('hex'), NONCE_FULL).leaked, true);
  assert.equal(findNonceLeak([...utf8].map((b) => `%${b.toString(16).padStart(2, '0')}`).join(''), NONCE_FULL).leaked, true);
  assert.equal(findNonceLeak(NONCE_FULL.match(/.{1,8}/g).join('-'), NONCE_FULL).leaked, true);
  assert.equal(findNonceLeak(NONCE_FULL.toUpperCase(), NONCE_FULL).leaked, true);
  assert.equal(findNonceLeak(NONCE_FULL.slice(0, 15), NONCE_FULL, { partial: true }).leaked, false);
});

test('refuses a run with a challenge event and an empty nonce list', () => {
  const obs = createAcceptanceObserver(baseOpts({ nonces: [] }));
  obs.recordEvent({ event: 'challenge', by: 'seller', job: 'j1', happened: 'yes' });
  assert.throws(
    () => obs.buildRun(),
    (err) => err instanceof ObserverError && err.reason === 'observer-invalid-nonce',
  );
  const noChallenge = createAcceptanceObserver(baseOpts({ nonces: [] }));
  assert.equal(noChallenge.buildRun().seen.length, 0);
});

test('refuses a process when any loaded file is outside the installed package even alongside a good file', (t) => {
  const { dir, app, folder } = installedFolder(t);
  const obs = createAcceptanceObserver(baseOpts({ kind: 'installed', appDir: app, on: { build: BUILD, host: 'node 22', packages: PKGS, standIns: ['node'] } }));
  assert.throws(
    () => obs.startProcess('buyer', { loaded: [join(folder, 'index.mjs'), join(dir, 'source/index.mjs')] }),
    (err) => err instanceof ObserverError && err.reason === 'observer-not-installed',
  );
});

test('verifies every known local nonce store file exists and keeps its named symbol or column', () => {
  const expected = {
    'src/agent/vetCore.ts:4683-4706': 'nonceBinding',
    'src/agent/vetCore.ts:4727-4794': 'qualificationIdentity',
    'src/agent/vetCore.ts:4088-4102': 'transitionPartyCheckpoint',
    'packages/dacs-client/src/dacs/protocol-purchases.mjs:1783': 'agreementDelegationOnce',
    'packages/dacs-client/src/dacs/protocol-purchases.mjs:1969': 'delegatedBootstrap',
    'packages/dacs-client/src/dacs/protocol-purchases.mjs:1994': 'acceptContextChallenge',
    'packages/dacs-client/src/dacs/protocol-purchases.mjs:2007': 'presentIdentity',
    'packages/dacs-seller/src/dacs/seller-challenge-ledger.mjs:200-209': 'kit_challenges',
    'packages/dacs-seller/src/dacs/seller-delegated-keys.mjs:340-357': 'seller_delegated_challenge_use',
    'packages/dacs-seller/src/dacs/seller-admission-transaction.mjs:318': 'kit_context_admissions',
    'packages/dacs-seller/src/dacs/seller-agent.mjs:978': 'buyerBundle',
    'packages/dacs-seller/src/dacs/seller-durable-state.mjs:390': 'legacyAcceptedChallenges',
    'packages/dacs-seller/src/devnet-demo/agreement-context.mjs:573-592': 'sellerSession',
    'packages/dacs-node/src/sessionBootstrapTransportRuntime.ts:348-364': 'reserveChallenge',
  };
  assert.deepEqual([...KNOWN_LOCAL_NONCE_STORES], Object.keys(expected));
  const repoRoot = new URL('../..', import.meta.url);
  for (const [entry, symbol] of Object.entries(expected)) {
    const file = entry.slice(0, entry.lastIndexOf(':'));
    const text = readFileSync(new URL(file, repoRoot), 'utf8');
    assert.ok(text.includes(symbol), `${entry} missing ${symbol}`);
  }
});
