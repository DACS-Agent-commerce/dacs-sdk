import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { redirectImport } from './helpers/cli-start-hooks.mjs';
import { DEFAULT_AGE_REPORT } from './helpers/credential-age-report.mjs';
import { inTwoSidedBuild, twoSidedTest } from './helpers/two-sided-cases.mjs';

const buyer = 'did:demos:agent:' + 'b'.repeat(64);
const seller = 'did:demos:agent:' + 'a'.repeat(64);
const day = 86_400_000;
// Only the two-sided build takes `ownCredentials` in seller.json.
const testTwoSided = twoSidedTest(import.meta.url);
const asModule = source => 'data:text/javascript,' + encodeURIComponent(source);
const publication = '/src/cli/listing-publish.mjs';
redirectImport({ from: publication, target: '/src/cli/init.mjs',
  replacement: asModule(`export const readStoredIdentity = () => ({ claim: '${seller}' });`) });
redirectImport({ from: publication, target: '/src/cli/listing-publish-effects.mjs',
  replacement: asModule(`export * from '${new URL('../src/cli/listing-publish-effects.mjs', import.meta.url)}';
    export function openListingPublication() { throw new Error('before signing'); }`) });

// A two-sided start reads the links of the published Listing once its host runs; a test may change the stored Listing right before.
const linksRead = globalThis[Symbol.for('TEST links read')] = { count: 0, before() {} };
redirectImport({ from: '/src/cli/start.mjs', target: '/src/cli/status.mjs',
  replacement: asModule(`import { domainLinks as read } from '${new URL('../src/cli/status.mjs', import.meta.url)}';
    export const domainLinks = (...given) => { const links = globalThis[Symbol.for('TEST links read')]; links.count++; links.before(); return read(...given); };`) });
// The same start command as the two-sided build has it, over the ordinary host: only what the command itself prints and checks differs.
// The release values that build asks for at its start are not in this world.
const twoSidedStart = '?two-sided=/src/cli/start.mjs';
redirectImport({ from: twoSidedStart, target: '/src/host.mjs',
  replacement: asModule(`export * from '${new URL('../src/host.mjs', import.meta.url)}';
    export const KIT_TP1_VET_MODE = 'counterparty';
    export const startSellerHost = (...given) => globalThis[Symbol.for('TEST start host')](...given);`) });
redirectImport({ from: twoSidedStart, target: '/src/dacs/two-sided-release.mjs', replacement: asModule('export const assertTwoSidedStart = async () => {};') });

const { hostStarts, runStartOver } = await import('./helpers/cli-start-run.mjs');
const { startSellerHost } = await import('../src/host.mjs');
globalThis[Symbol.for('TEST start host')] = (...args) => {
  const call = { args };
  hostStarts.push(call);
  return call.result = startSellerHost(...args);
};
const { runStart: runTwoSidedStart } = await import('../src/cli/start.mjs' + twoSidedStart);
const { purchaseWorld } = await import('./helpers/cli-start-purchase-world.mjs');
const { T0 } = await import('./helpers/seller-node-wallet-world.mjs');
const { adoptedStageFields, completeConfig, publishedCreate, scriptedNode, signedListing, sink, writeConfig } = await import('./helpers/listing-publish-world.mjs');
const { DACS_STANDARD_PIN, canonicalize, readAgeSetting } = await import('@kynesyslabs/dacs');
const { PHASE1_MODULE_VERSIONS, PHASE1_PROFILE_REVISION, expectParticipant } = await import('@kynesyslabs/dacs/ingress/v1');
const { DACS_SELLER_HTTP_PATHS, DACS_SELLER_SESSION_PATHS } = await import('@kynesyslabs/dacs/wire');
const { main } = await import('../src/cli/main.mjs');
const { runListingPublish } = await import('../src/cli/listing-publish.mjs');
const { publishListingStage, readListingPublication } = await import('../src/cli/listing-publication-record.mjs');
const { parseSellerConfig, credentialAgeReport, listingTermsFromConfig } = await import('../src/cli/config.mjs');
const { OWN_LIST_TABLE, createOwnListStore } = await import('../src/dacs/own-list-store.mjs');
const { createSellerTransportStore, sellerStoreInternals } = await import('../src/dacs/seller-transport-auth.mjs');
const pin = { base: DACS_STANDARD_PIN, revision: PHASE1_PROFILE_REVISION, modules: PHASE1_MODULE_VERSIONS };
const storePath = dir => join(dir, 'transport', 'transport.sqlite');

function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), 'TEST-buyers-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeConfig(dir, completeConfig(dir));
  return dir;
}

async function command(dir, args, input = '', tty = false) {
  const stdin = Object.getOwnPropertyDescriptor(process, 'stdin');
  Object.defineProperty(process, 'stdin', { configurable: true, value: Object.assign(Readable.from([input]), { isTTY: tty }) });
  try {
    const stdout = sink(), stderr = sink();
    const status = await main([...args, '--data-dir', dir], { stdout, stderr });
    return { status, out: stdout.text, err: stderr.text };
  } finally { Object.defineProperty(process, 'stdin', stdin); }
}

const add = (dir, answer = 'yes\n', tty = true) => command(dir, ['buyers', 'add', buyer], answer, tty);
const list = dir => command(dir, ['buyers', 'list']);
const empty = 'Your list is empty. Ordinary purchases do not use this list.\n';

test('buyers add writes one entry only after yes at a terminal', async t => {
  const dir = directory(t);
  for (const input of ['y\n', '\n', '', 'YES\n', ' yes\n', 'no\nyes\n']) {
    const result = await add(dir, input);
    assert.equal(result.status, 1, JSON.stringify(input));
    assert.equal(result.err, '{"code":"buyer_not_confirmed"}\n');
  }
  const piped = await add(dir, 'yes\n', false);
  assert.deepEqual(piped, { status: 1, out: '', err: '{"code":"terminal_required"}\n' });
  assert.equal(existsSync(storePath(dir)), false);
  assert.equal((await list(dir)).out, empty);
  const added = await add(dir);
  assert.equal(added.status, 0, added.err);
  assert.ok(added.out.includes(`You are about to add ${buyer}, whole.\n`));
  assert.ok(added.out.includes(`Yours runs ${pin.base.slice(0, 8)}: CORE 0.3, DACS-1 0.7, DACS-2 0.6, DACS-3 0.5, DACS-4 0.8, DACS-5 0.5.`));
  assert.match(added.out, /Type yes to add it: $/);
  const db = new Database(storePath(dir));
  t.after(() => db.close());
  const rows = createOwnListStore({ db }).read();
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].pin, pin);
  assert.equal((await list(dir)).out, `${buyer} ${new Date(rows[0].addedAt).toISOString()} same version\n`);
  assert.equal((await add(dir)).err, '{"code":"buyer_already_listed"}\n');
  assert.deepEqual(await add(dir, 'no\n'), { status: 1, out: '', err: '{"code":"buyer_already_listed"}\n' });
  db.prepare('UPDATE own_list SET pin = ?').run(canonicalize({ ...pin, revision: 'other' }));
  assert.match((await list(dir)).out, /made for another version: add it again/);
  assert.equal((await add(dir, 'y\n')).status, 1);
  assert.equal((await add(dir)).status, 0);
  assert.deepEqual(createOwnListStore({ db }).read()[0].pin, pin);
});

test('listing and removing a buyer leave an absent store untouched', async t => {
  const dir = directory(t);
  for (const existing of [false, true]) {
    if (existing) mkdirSync(join(dir, 'transport'), { mode: 0o700 });
    assert.deepEqual(await list(dir), { status: 0, out: empty, err: '' });
    assert.equal((await command(dir, ['buyers', 'remove', buyer])).status, 0);
    assert.equal(existsSync(join(dir, 'transport')), existing);
    assert.equal(existsSync(storePath(dir)), false);
  }
});

test('declining at the terminal reports an unconfirmed buyer', async t => {
  const dir = directory(t);
  assert.equal((await add(dir, 'no\n')).err, '{"code":"buyer_not_confirmed"}\n');
  assert.equal(existsSync(storePath(dir)), false);
});

test('buyers list shows an unknown date alongside the saved account and version', async t => {
  const dir = directory(t);
  assert.equal((await add(dir)).status, 0);
  const db = new Database(storePath(dir));
  t.after(() => db.close());
  db.prepare('UPDATE own_list SET added_at = ?').run(Number.MAX_SAFE_INTEGER);
  assert.equal((await list(dir)).out, `${buyer} unknown same version\n`);
});

test('no other way adds a buyer', async t => {
  const dir = directory(t);
  assert.equal((await list(dir)).out, empty);
  for (const verb of ['init', 'session-key', 'doctor', 'doctor --running', 'status', 'start', 'listing publish',
    'approvals', 'approvals approve', 'approvals decline', 'approvals abort', 'backup', 'buyers list', 'buyers add --yes']) {
    const attempt = await command(dir, [...verb.split(' '), buyer], 'yes\n', true);
    assert.notEqual(attempt.status, 0, verb);
  }
  assert.notEqual((await command(dir, ['backup', '--output', buyer])).status, 0);
  assert.equal((await command(dir, ['--help', buyer])).status, 2);
  assert.equal((await command(dir, ['buyers', 'add', buyer, 'yes'])).status, 2);
  assert.equal((await list(dir)).out, empty);
});

test('a claim that is no agent identity is refused and not repeated', async t => {
  const dir = directory(t);
  for (const claim of ['key:f00dfeed', 'domain:example.com', 'web2:domain:example.com', 'f00dfeed', 'DID:' + buyer.slice(4)]) {
    for (const action of ['add', 'remove']) {
      const result = await command(dir, ['buyers', action, claim], 'yes\n', true);
      assert.deepEqual(result, { status: 1, out: '', err: '{"code":"buyer_claim_invalid"}\n' });
    }
  }
});

function prepareStore(dir) {
  mkdirSync(join(dir, 'transport'), { mode: 0o700 });
  const transport = createSellerTransportStore({ path: storePath(dir) });
  try { sellerStoreInternals(transport).db.exec(OWN_LIST_TABLE); } finally { transport.close(); }
}

test('an open seller store sees each addition and removal at the next request', async t => {
  const dir = directory(t);
  prepareStore(dir);
  await list(dir);
  await checkAccess(t, dir);
});

async function checkAccess(t, dir) {
  const db = new Database(storePath(dir));
  t.after(() => db.close());
  const store = createOwnListStore({ db });
  // The host's first-request decision over its open transport database.
  const first = jobId => expectParticipant(store.read(), pin, { jobId, party: buyer, role: 'buyer' }).ok ? 'challenge' : 'buyer_access_closed';
  assert.equal((await add(dir)).status, 0);
  assert.equal(first('first'), 'challenge');
  assert.doesNotMatch((await command(dir, ['status'])).out, /did:demos:agent:/);
  assert.deepEqual(await command(dir, ['buyers', 'remove', buyer]), { status: 0,
    out: 'Removed. An unpaid purchase of this buyer ends at its next step. A paid one goes on.\n', err: '' });
  assert.equal(first('second'), 'buyer_access_closed');
}

test('a busy store changes nothing', async t => {
  const dir = directory(t);
  prepareStore(dir);
  const prepare = Database.prototype.prepare;
  let firstWait;
  t.mock.method(Database.prototype, 'prepare', function (sql) {
    if (firstWait === undefined && sql.includes('sqlite_master')) firstWait = this.pragma('busy_timeout', { simple: true });
    return prepare.call(this, sql);
  });
  await list(dir);
  assert.equal(firstWait, 1000);
  const writer = new Database(storePath(dir));
  t.after(() => writer.close());
  writer.exec('BEGIN IMMEDIATE');
  const release = delay(3000).then(() => writer.exec('ROLLBACK'));
  const result = await add(dir);
  await release;
  assert.equal(result.status, 1);
  assert.equal(result.err, '{"code":"seller_store_busy"}\n');
  assert.deepEqual(createOwnListStore({ db: writer }).read(), []);
});

testTwoSided('listing publication explains conflicting entries for a chosen domain', async t => {
  const dir = directory(t), stderr = sink();
  writeConfig(dir, { ...completeConfig(dir), ownCredentials: ['domain:a.com'] });
  const domain = [1, 2].map(n => ({ username: 'a.com', proofUrl: 'https://a.com/proof' + n, recordedAt: T0,
    sourceTransaction: { txHash: String(n).repeat(64), blockNumber: n } }));
  const run = () => runListingPublish({ dataDirectory: dir, stdout: sink(), identity: {}, railAuthority: {}, readDeploymentEvidence() {},
    fetchImpl: async () => Response.json({ result: 200, response: { web2: { domain } } }) });
  assert.equal(await main(['listing', 'publish', '--data-dir', dir], { commands: { 'listing publish': { run } }, stderr }), 1);
  assert.deepEqual(JSON.parse(stderr.text), { code: 'own_credentials_unavailable', field: 'ownCredentials',
    reason: 'Your Demos account record has conflicting entries for a.com. Fix the link before showing it.' });
});

testTwoSided('a chosen social claim needs an unambiguous account record before publication', async t => {
  const dir = directory(t), config = completeConfig(dir);
  const ref = 'cci-web2:twitter:alice';
  writeConfig(dir, { ...config, ownCredentials: [ref] });
  const publish = web2 => runListingPublish({ dataDirectory: dir, stdout: sink(), identity: {}, railAuthority: {},
    readDeploymentEvidence() {}, historyScanner: () => ({ status: 'ok', anchors: [] }),
    fetchImpl: async () => Response.json({ result: 200, response: { web2 } }) });
  const alice = { username: 'alice', proofUrl: 'https://example.com/first' };
  await assert.rejects(publish({ twitter: [{ ...alice, username: 'bob' }] }), { code: 'own_credential_not_found' });
  await assert.rejects(publish({ twitter: [alice, { ...alice, proofUrl: 'https://example.com/second' }] }), { code: 'own_credentials_unavailable' });
  const stages = () => readListingPublication(dir, config.listing.listingId);
  assert.deepEqual(await stages(), []);
  await assert.rejects(publish({ twitter: [alice] }), /before signing/);
  const [intent] = await stages();
  assert.deepEqual(intent.unsignedIdentityBundle.claims.map(item => item.ref), [seller, ref]);
});

testTwoSided('only chosen and proven links stand in the Listing', async t => {
  const dir = directory(t), config = completeConfig(dir);
  for (const refs of [['domain:a.com', 'domain:a.com'], ['invalid'], [1], 'domain:a.com',
    Array.from({ length: 5 }, (_, i) => `domain:d${i}.com`), Array.from({ length: 9 }, (_, i) => `cci-web2:github:user${i}`)]) {
    assert.throws(() => parseSellerConfig(Buffer.from(JSON.stringify({ ...config, ownCredentials: refs }))), { field: 'ownCredentials' });
  }
  const domain = ['a.com', 'b.com'].map(username => ({ username, recordedAt: T0, sourceTransaction: { txHash: '1'.repeat(64), blockNumber: 10 } }));
  const record = { result: 200, response: { web2: { domain } } };
  let reads = 0, scans = 0;
  const publish = (ref, response) => {
    writeConfig(dir, { ...config, ownCredentials: [ref] });
    return runListingPublish({ dataDirectory: dir, stdout: sink(), identity: {}, railAuthority: {}, readDeploymentEvidence() {},
      historyScanner: () => { scans++; return { status: 'ok', anchors: [] }; },
      fetchImpl: async (url, options) => {
        reads++;
        assert.deepEqual(JSON.parse(options.body).params, [{ method: 'getIdentities', params: ['0x' + 'a'.repeat(64)] }]);
        if (!response) throw new Error('no reply');
        return Response.json(response);
      } });
  };
  const stages = () => readListingPublication(dir, config.listing.listingId);
  await assert.rejects(publish('domain:c.com', record), { code: 'own_credential_not_found', field: 'ownCredentials' });
  for (const response of [null, { result: 200 }, { result: 500, response: record.response }]) {
    await assert.rejects(publish('domain:a.com', response), { code: 'own_credentials_unavailable', field: 'ownCredentials' });
  }
  assert.equal(scans, 0);
  assert.deepEqual(await stages(), []);
  await assert.rejects(publish('domain:b.com', record), /before signing/);
  assert.equal(reads, 5);
  const [intent] = await stages();
  assert.deepEqual(intent.unsignedIdentityBundle.claims.map(item => item.ref), [seller, 'domain:b.com']);
  assert.equal(intent.unsignedIdentityBundle.claims[1].metadata.demosGcrDomain.recordedAt, T0);
  await assert.rejects(publish('domain:a.com', record), { code: 'listing_terms_differ_from_attempt' });
});

const link = age => ({ host: `d${age}.example.com`, recordedAt: T0 - age * day });
const links = [75, 76, 90, 91].map(link);
const claimOf = ({ host, recordedAt }) => ({ ref: 'domain:' + host, metadata: { demosGcrDomain: { hostname: host, recordedAt } } });
const publishedFile = dir => join(dir, 'listing', 'TEST-listing', '5-published.json');
function checkNotices(text) {
  assert.equal(text.match(/Your domain link/g)?.length, 3);
  for (const { host, recordedAt } of links.slice(1)) {
    const date = new Date(recordedAt + 90 * day).toLocaleDateString('en-GB', { timeZone: 'UTC', dateStyle: 'long' });
    assert.ok(text.includes(`Your domain link for ${host} ${recordedAt < T0 - 90 * day ? 'reached' : 'reaches'} the default age limit of 90 days on ${date}.`));
  }
}

const undated = [
  { host: 'missing.example.com', recordedAt: null },
  { host: 'later.example.com', recordedAt: Number.MAX_SAFE_INTEGER },
];

// Only a two-sided start asks for these.
const clock = { clockUncertaintyMs: 0, maxFutureSkewMs: 1 };
async function worldWithOldLinks(t, added = {}) {
  const claims = links.map(claimOf);
  const world = await purchaseWorld(t, { claims, config: config => ({ ...config, ...added, credentialAges: { all: 7 },
    ...(inTwoSidedBuild && { ownCredentials: claims.map(({ ref }) => ref) }) }) });
  writeFileSync(join(world.dataDirectory, 'domain-links.json'), JSON.stringify([...links, ...undated]));
  return world;
}

testTwoSided('a two-sided start warns about old domain links', async t => {
  const { host, stdout, outcome } = await runStartOver(t, await worldWithOldLinks(t, clock), { run: runTwoSidedStart });
  if (!host) throw (await outcome).error;
  assert.match(stdout.text, /public origin: .+\nwarning: Your domain link for d76/);
  assert.match(stdout.text, /Accept credential checks up to 7 days old/);
  checkNotices(stdout.text);
  for (const { host: name } of undated) assert.ok(stdout.text.includes(`couldn't read when ${name} was linked`));
});

test('an ordinary start prints only its two addresses, as in Phase 0, and the running seller sees each list change', async t => {
  const world = await worldWithOldLinks(t), dir = world.dataDirectory;
  linksRead.count = 0;
  const { host, stdout, outcome } = await runStartOver(t, world);
  if (!host) throw (await outcome).error;
  assert.equal(stdout.text, `listening: ${host.url}\npublic origin: ${host.publicOrigin}\n`);
  assert.equal(linksRead.count, 0);
  await checkAccess(t, dir);
  for (const path of [...Object.values(DACS_SELLER_HTTP_PATHS), ...Object.values(DACS_SELLER_SESSION_PATHS)]) {
    const reply = await fetch(new URL(path, host.url), { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ buyer, party: buyer, claim: buyer, action: 'add' }) });
    await reply.body?.cancel();
  }
  assert.equal((await list(dir)).out, empty);
});

test('a two-sided start says that the links of its published Listing cannot be read', async t => {
  const world = await purchaseWorld(t, { claims: links.map(claimOf), config: config => ({ ...config, ...clock }) });
  linksRead.before = () => writeFileSync(publishedFile(world.dataDirectory), '{');
  t.after(() => { linksRead.before = () => {}; });
  const { host, stdout, outcome } = await runStartOver(t, world, { run: runTwoSidedStart });
  if (!host) throw (await outcome).error;
  assert.match(stdout.text, /public origin: .+\nwarning: The domain links in your published Listing could not be read, so their age is not known\.\n/);
  assert.doesNotMatch(stdout.text, /Your domain link/);
});

test('status warns about old domain links from the published Listing', async t => {
  const publish = async shown => {
    const dir = directory(t), { listing } = signedListing(completeConfig(dir), { claims: shown });
    await publishListingStage(dir, listing.listingId, 5, await adoptedStageFields(scriptedNode(publishedCreate(listing)), listing));
    return dir;
  };
  const [old, fresh, noDate, without] = await Promise.all([links.map(claimOf), [claimOf({ ...link(91), recordedAt: T0 })],
    [{ ref: 'domain:d1.example.com' }, claimOf({ host: 'd2.example.com', recordedAt: 'today' })], []].map(publish));
  t.mock.method(Date, 'now', () => T0);
  let calls = 0;
  t.mock.method(globalThis, 'fetch', () => { calls++; throw new Error('offline'); });
  const status = async dir => (await command(dir, ['status'])).out;
  const output = await status(old);
  checkNotices(output);
  assert.ok(output.includes(`d75.example.com ${new Date(links[0].recordedAt).toISOString().slice(0, 10)}\n`));
  assert.match(await status(fresh), /domain-links: ok\n {2}d91\.example\.com/);
  assert.doesNotMatch(await status(fresh), /Your domain link/);
  for (const host of ['d1', 'd2']) assert.match(await status(noDate), new RegExp(`${host}\\.example\\.com unknown This program couldn't read when`));
  for (const dir of [without, directory(t)]) assert.doesNotMatch(await status(dir), /domain-links/);
  writeFileSync(publishedFile(old), '{');
  // Without readable rows an ordinary seller's report has no such section.
  assert.doesNotMatch(await status(old), /domain-links/);
  assert.equal(calls, 0);
});

test('status warns about old domain links from the daily check', async t => {
  const dir = directory(t), file = join(dir, 'domain-links.json');
  t.mock.method(Date, 'now', () => T0);
  let calls = 0;
  t.mock.method(globalThis, 'fetch', () => { calls++; throw new Error('offline'); });
  const status = async () => (await command(dir, ['status'])).out;
  writeFileSync(file, JSON.stringify([...links, ...undated]));
  const mixed = await status();
  checkNotices(mixed);
  for (const { host } of undated) assert.ok(mixed.includes(`${host} unknown This program couldn't read when ${host} was linked`));
  writeFileSync(file, ' '.repeat(65_537));
  assert.match(await status(), /domain-links: incomplete\{report_limit_exceeded\}/);
  writeFileSync(file, JSON.stringify([{ host: 'undated.example.com', recordedAt: Number.MAX_SAFE_INTEGER }, ...links]));
  const singleUndated = await status();
  assert.match(singleUndated, /undated\.example\.com unknown This program couldn't read when/);
  checkNotices(singleUndated);
  writeFileSync(file, JSON.stringify([{ ...link(91), recordedAt: T0 }]));
  assert.doesNotMatch(await status(), /Your domain link/);
  rmSync(file);
  assert.doesNotMatch(await status(), /domain-links/);
  writeFileSync(file, '{');
  assert.doesNotMatch(await status(), /domain-links/);
  assert.equal(calls, 0);
});

test('only the six ages are taken, and 90 days when nobody chose', async t => {
  const dir = directory(t), config = completeConfig(dir), path = join(dir, 'seller.json');
  const tail = 'A credential that was withdrawn or sold within this time can still show as proven.\n'
    + "For now this only changes what you see. It can't stop a purchase yet.\n"
    + 'A change counts for new purchases only.\n';
  assert.equal(credentialAgeReport(config), DEFAULT_AGE_REPORT);
  assert.equal(credentialAgeReport({ ...config, credentialAges: {} }), DEFAULT_AGE_REPORT);
  assert.equal(credentialAgeReport({ ...config, credentialAges: { domain: 30 } }),
    'Accept credential checks up to 90 days old. Shorter is safer; longer means fewer checks.\n'
    + '90 days is the default; seller.json sets no age for all checks.\n'
    + 'Web domain: up to 30 days.\n' + tail);
  assert.equal(credentialAgeReport({ ...config, credentialAges: { all: 90 } }),
    'Accept credential checks up to 90 days old. Shorter is safer; longer means fewer checks.\n' + tail);
  assert.equal(credentialAgeReport({ ...config, credentialAges: { all: 30 } }),
    'Accept credential checks up to 30 days old. Shorter is safer; longer means fewer checks.\n' + tail);
  for (const all of [1, 7, 30, 90, 180, 365]) {
    const parsed = parseSellerConfig(Buffer.from(JSON.stringify({ ...config, credentialAges: { all } })));
    assert.equal(parsed.credentialAges.all, all);
    assert.ok(credentialAgeReport(parsed).startsWith(`Accept credential checks up to ${all} day`));
  }
  for (const value of [{ all: 2 }, { all: 366 }, { all: '90' }, { social: 7 }]) {
    writeConfig(dir, { ...config, credentialAges: value });
    const before = readFileSync(path);
    const result = await command(dir, ['start']);
    assert.equal(result.status, 1);
    assert.deepEqual(JSON.parse(result.err), { code: 'credential_age_not_offered', field: 'credentialAges', reason: readAgeSetting(value).error.reason });
    assert.deepEqual(readFileSync(path), before);
  }
});

test('an age stands in the Listing only for a credential that is demanded', async t => {
  const config = completeConfig(directory(t)), credentialAges = { all: 30 };
  const terms = listingTermsFromConfig(config, seller);
  const { buildListingDraft, buildUnsignedIdentityBundle, identityBundleAtSignedSize } = await import('../src/dacs/listing.mjs');
  const { bundle } = buildUnsignedIdentityBundle({ address: 'a'.repeat(64), presentedAt: T0 });
  const input = { ...terms, credentialAges, identityBundle: identityBundleAtSignedSize(bundle), listingVersion: 1, notBefore: T0 };
  assert.doesNotMatch(JSON.stringify(buildListingDraft(input)), /maxAge/);
  const sdk = import.meta.resolve('@kynesyslabs/dacs');
  // A domain recipe offered by a test registry.
  redirectImport({ from: '/src/dacs/listing.mjs?domain', target: sdk, replacement: asModule(`
    export * from '${sdk}';
    import { readAgeSetting, requirementFor as build } from '${sdk}';
    export function requirementFor(base, choice, ages) {
      const maxAge = readAgeSetting(ages).value.all * 86400;
      const domain = { scheme: 'domain', verificationRequired: true, recipeVersion: 1, maxAge };
      return build({ ...base, required: [...base.required, domain] }, choice, ages);
    }`) });
  const demanded = await import('../src/dacs/listing.mjs?domain');
  const draft = demanded.buildListingDraft(input);
  assert.deepEqual(draft.buyerRequirement.required.map(member => member.maxAge), [undefined, 2592000]);
});
