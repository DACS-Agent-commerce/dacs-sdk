// The buyer host inputs from the package root: the approval path for sign and other non-paid requests, the local readers over a real
// purchase store, the session policy and the fixed values, and their use by a real keystore wallet session over the scripted TP-1 node.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import net from 'node:net';
import tls from 'node:tls';
import { DatabaseSync } from 'node:sqlite';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { api, T0 } from './helpers/tp1-node-fixture.mjs';
import { buildCountingSigns, inPlainPass, keystoreDir, keystoreWorld } from './helpers/keystore-world.mjs';
const { createAuthorityReader, createBuyerHostInputs, BUYER_HOST_TRANSPORT_AUTHORITY, createPurchaseOperations, createSqlitePurchaseStore, PURCHASE_STATE_SCHEMA } = await import('@kynesyslabs/dacs-client');
const { createNodeTransportOwner } = await import('@kynesyslabs/dacs-client/node-wallet');

const LISTING = 'TEST_listing';
const claimOf = digit => 'did:demos:agent:' + digit.repeat(64);
const SELLER = claimOf('5'), OTHER_SELLER = claimOf('6');
const JOB = '01M5YKPJG0248H248H248H248H', OTHER_JOB = '01M5YKPJG0248H248H248H248J';
const FEE = Object.freeze({ feeCeilingOs: '50000000000' });
const ORIGIN = 'https://buyer.test';
const hasCode = code => error => { assert.equal(error?.code ?? error?.message, code, error?.stack); return true; };

/** A real purchase store in memory whose statements count their reads, and the options the factory takes over it. */
function store(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(PURCHASE_STATE_SCHEMA);
  db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run('TEST-buyer', 'TEST', 'TEST-buyer', new Date(T0).toISOString());
  const ops = createPurchaseOperations({ db, store: createSqlitePurchaseStore(), handoffSecret: 'TEST-'.repeat(8), handoffTtlMs: 60_000, now: () => T0 });
  const reads = { count: 0 };
  const countingDb = { prepare: sql => { const statement = db.prepare(sql); return { get: (...args) => { reads.count++; return statement.get(...args); } }; } };
  let n = 0;
  const save = ({ seller = SELLER, listingId = LISTING, jobId = JOB, approvalExpiresAt = new Date(T0 + 420_000).toISOString() } = {}) => {
    const terms = { operation: 'purchase', seller: { claim: seller }, listing: { listingId, version: 1, contentHash: 'c'.repeat(64) }, preparedAt: new Date(T0).toISOString(), approvalExpiresAt, protocol: { jobId } };
    return ops.createIdempotent({ accountId: 'TEST-buyer', kind: 'purchase', idempotencyKey: `TEST-${n++}`, request: { n }, status: 'agreement_pending',
      subjectId: `${seller}/${listingId}/v1`, terms, termsHash: 'd'.repeat(64), expiresAt: approvalExpiresAt, jobId }).operation;
  };
  return { db: countingDb, ops, reads, save };
}

/** The factory's options over `s`, with an approval path that records each request and answers from `answers` (true when it runs out). */
function inputs(s, { answers = [], entries = () => [], ...changes } = {}) {
  const asked = [], claims = [], stop = { value: false };
  const options = { db: s.db, ops: s.ops, selection: { listingId: LISTING }, publicOrigin: ORIGIN, feeCeilingOs: FEE.feeCeilingOs, stopped: () => stop.value,
    approval: request => { asked.push(request); return answers.length ? answers.shift() : true; },
    enrollment: { entriesFor: claim => { claims.push(claim); return entries(claim); } }, ...changes };
  return { options, asked, claims, stop, host: () => createBuyerHostInputs(options) };
}

/** A built keystore session over the factory's members, with its key signatures counted. */
async function sessionWorld(t, setup = {}) {
  const h = inputs(store(t), setup), host = h.host();
  const w = await keystoreWorld(t, keystoreDir(t).file(), { approve: host.approve, listings: host.listings, purchases: host.purchases,
    participantImplementations: host.participantImplementations, feeCeilingOs: host.feeCeilingOs });
  const counts = await buildCountingSigns(t, w);
  return Object.assign(w, { h, host, counts });
}
const journalText = async w => JSON.stringify(await w.journal.entries());

test('a paid send through the composed keystore session is refused and sends nothing when no approval was given', async t => {
  const w = await sessionWorld(t), before = await journalText(w);
  const sent = await inPlainPass(w, () => w.session.wallet.request(w.request()));
  assert.equal(sent.error?.code, 'paid_approval_required', JSON.stringify(sent));
  assert.deepEqual({ keys: w.counts.inner, signed: w.counts.inSign, effects: w.effects().length, broadcasts: w.node.broadcasts.length }, { keys: 0, signed: 0, effects: 0, broadcasts: 0 });
  assert.equal(await journalText(w), before);
});

test('an approval path that answers yes to everything still does not authorize a paid send', async t => {
  const w = await sessionWorld(t);
  const sent = await inPlainPass(w, () => w.session.wallet.request(w.request()));
  assert.equal(sent.error?.code, 'paid_approval_required');
  assert.deepEqual({ asked: w.h.asked.length, signed: w.counts.inSign, effects: w.effects().length }, { asked: 0, signed: 0, effects: 0 });
});

test('approve answers exactly what the approval path answers', async t => {
  const h = inputs(store(t), { answers: [true, false] }), host = h.host(), request = { method: 'sign', params: ['TEST-message'] };
  assert.equal(await host.approve(request), true);
  assert.equal(await host.approve(request), false);
  assert.deepEqual(h.asked.map(asked => asked === request), [true, true]);
});

test('approve treats an answer that is not the boolean true as a refusal', async t => {
  const answers = [undefined, null, 1, 'true', {}], host = inputs(store(t), { answers: [...answers] }).host();
  for (const answer of answers) assert.equal(await host.approve({ method: 'sign' }), false, String(answer));
});

test("approve passes the approval path's failure on unchanged", async t => {
  const thrown = new Error('TEST-thrown'), rejected = new Error('TEST-rejected');
  const thrower = inputs(store(t), { approval: () => { throw thrown; } }).host(), rejecter = inputs(store(t), { approval: async () => { throw rejected; } }).host();
  await assert.rejects(thrower.approve({ method: 'sign' }), error => error === thrown);
  await assert.rejects(rejecter.approve({ method: 'sign' }), error => error === rejected);
});

test('approve asks the approval path on every call and keeps no answer', async t => {
  const h = inputs(store(t), { answers: [true, false, true] }), host = h.host(), request = { method: 'sign' };
  assert.deepEqual([await host.approve(request), await host.approve(request), await host.approve(request)], [true, false, true]);
  assert.equal(h.asked.length, 3);
  const pending = [];
  const concurrent = inputs(store(t), { approval: () => new Promise(resolve => pending.push(resolve)) }).host();
  const both = Promise.all([concurrent.approve(request), concurrent.approve(request)]);
  await new Promise(setImmediate);
  assert.equal(pending.length, 2, 'two concurrent calls ask twice');
  pending[0](true); pending[1](false);
  assert.deepEqual(await both, [true, false]);
});

test('approve answers no without asking while writes are stopped', async t => {
  for (const [name, stopped] of [['stopped', () => true], ['a throwing check', () => { throw new Error('TEST-stop'); }], ['a non-boolean answer', () => 'no']]) {
    const h = inputs(store(t), { stopped });
    assert.equal(await h.host().approve({ method: 'sign' }), false, name);
    assert.equal(h.asked.length, 0, name);
  }
});

test('a second paid send after one approved paid send is refused as already used', async t => {
  const w = await sessionWorld(t), request = w.request();
  const preview = await w.session.wallet.preparePaidWrite(request, FEE), permit = await w.session.wallet.authorizePaidWrite(preview.prepared, preview.content);
  assert.equal((await inPlainPass(w, () => w.session.wallet.request(request, { paidApproval: permit }))).success, true);
  assert.equal(w.counts.inSign, 1);
  const again = await inPlainPass(w, () => w.session.wallet.request(request, { paidApproval: permit }));
  assert.equal(again.error?.code, 'paid_approval_used');
  assert.deepEqual({ signed: w.counts.inSign, broadcasts: w.node.broadcasts.length }, { signed: 1, broadcasts: 1 });
});

test('approve asks the approval path again for a second paid-write preview and answers no when the path says no', async t => {
  const w = await sessionWorld(t, { answers: [true, false] });
  const first = await w.session.wallet.preparePaidWrite(w.request(), FEE), second = await w.session.wallet.preparePaidWrite(w.request(), FEE);
  assert.equal(await w.host.approve(first.content), true);
  assert.equal(await w.host.approve(second.content), false);
  assert.deepEqual(w.h.asked, [first.content, second.content]);
  assert.deepEqual({ signed: w.counts.inSign, effects: w.effects().length }, { signed: 0, effects: 0 });
  // Neither preview was authorized: a preview authorizes once, so each still authorizes now.
  for (const preview of [first, second]) assert.equal(typeof await w.session.wallet.authorizePaidWrite(preview.prepared, preview.content), 'object');
});

test('the purchase reader returns the stored purchase for a job id', async t => {
  const s = store(t), saved = s.save(), host = inputs(s).host();
  const found = host.purchases.findByJobId(JOB);
  assert.deepEqual(found, s.ops.get('TEST-buyer', saved.id));
  assert.deepEqual([found.id, found.terms, found.state], [saved.id, saved.terms, saved.state]);
});

test('the purchase reader returns null for an unknown or malformed job id', async t => {
  const s = store(t);
  s.save();
  const host = inputs(s).host();
  assert.equal(host.purchases.findByJobId(OTHER_JOB), null);
  const reads = s.reads.count;
  for (const key of ['', 7, undefined, 'a'.repeat(257), `${JOB}/x`]) assert.equal(host.purchases.findByJobId(key), null, String(key));
  assert.equal(s.reads.count, reads, 'a malformed key reads nothing');
});

test('the listing reader is true only for the seller of a stored purchase of the selected listing', async t => {
  const s = store(t);
  s.save();
  assert.equal(inputs(s).host().listings.isRegistered(SELLER), true);
});

test('the listing reader is false for another seller, another listing or a malformed claim', async t => {
  const empty = store(t);
  assert.equal(inputs(empty).host().listings.isRegistered(SELLER), false, 'no rows at all');
  const s = store(t);
  s.save({ seller: OTHER_SELLER, listingId: 'TESTxlisting', jobId: OTHER_JOB });
  s.save({ listingId: 'TEST-other' });
  const host = inputs(s).host();
  for (const [name, claim] of [['another seller', OTHER_SELLER], ['a row of another listing', SELLER], ['a prefix of the seller', SELLER.slice(0, -1)]]) {
    assert.equal(host.listings.isRegistered(claim), false, name);
  }
  const reads = s.reads.count;
  for (const claim of ['', 5, null, 'a'.repeat(257), `${SELLER}/${LISTING}`]) assert.equal(host.listings.isRegistered(claim), false, String(claim));
  assert.equal(s.reads.count, reads, 'a malformed claim reads nothing');
});

test('the enrollment reader returns the entries its source gives for a claim', async t => {
  const entries = [{ claim: SELLER, evidence: 'TEST-enrollment' }], h = inputs(store(t), { entries: () => entries });
  assert.equal(await h.host().participantImplementations.entriesFor(SELLER), entries);
  assert.deepEqual(h.claims, [SELLER]);
});

test('the enrollment reader answers no entries for an unknown claim, a non-list answer or a malformed claim', async t => {
  for (const answer of [[], null, { claim: SELLER }, 'TEST-entries']) {
    assert.deepEqual(await inputs(store(t), { entries: () => answer }).host().participantImplementations.entriesFor(SELLER), [], String(answer));
  }
  const h = inputs(store(t), { entries: () => [{ claim: SELLER }] });
  assert.deepEqual(await h.host().participantImplementations.entriesFor(`${SELLER}/x`), []);
  assert.deepEqual(h.claims, [], 'the source is not asked for a malformed claim');
});

test("the enrollment reader passes its source's failure on unchanged", async t => {
  const failure = new Error('TEST-enrollment-unavailable');
  await assert.rejects(inputs(store(t), { entries: () => Promise.reject(failure) }).host().participantImplementations.entriesFor(SELLER), error => error === failure);
});

test('building the inputs and calling every reader makes no network or chain request', async t => {
  const outbound = [];
  t.mock.method(globalThis, 'fetch', (...args) => { outbound.push(['fetch', args]); throw new Error('TEST-no-network'); });
  for (const [module, name] of [[net, 'connect'], [net, 'createConnection'], [tls, 'connect']]) t.mock.method(module, name, (...args) => { outbound.push([name, args]); throw new Error('TEST-no-network'); });
  const s = store(t), saved = s.save(), host = inputs(s).host();
  host.listings.isRegistered(SELLER);
  host.purchases.findByJobId(JOB);
  await host.participantImplementations.entriesFor(SELLER);
  await host.approve({ method: 'sign' });
  host.sessionPolicyFor(saved);
  assert.throws(() => host.endpointProofFor(saved), hasCode('endpoint_proof_unavailable'));
  assert.deepEqual(outbound, []);
});

test('the inputs object and each nested group are frozen', async t => {
  const s = store(t), host = inputs(s).host(), policy = host.sessionPolicyFor(s.save());
  for (const value of [host, host.listings, host.purchases, host.participantImplementations, host.config, host.purposes, policy]) {
    assert.equal(Object.isFrozen(value), true);
    assert.throws(() => { value.added = true; }, TypeError);
  }
  assert.deepEqual([host.config, host.purposes, host.feeCeilingOs, host.transportAuthority],
    [{ demAmountEncoding: 'os-string', publicOrigin: ORIGIN }, { APPROVE_PURCHASE: 'approve-purchase' }, FEE.feeCeilingOs, BUYER_HOST_TRANSPORT_AUTHORITY]);
});

test('the factory is exported from the package root and from no subpath', async () => {
  assert.equal(typeof createBuyerHostInputs, 'function');
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.deepEqual(Object.entries(manifest.exports).filter(([, target]) => target.endsWith('buyer-host-inputs.mjs')), []);
  await assert.rejects(import('@kynesyslabs/dacs-client/host/buyer-host-inputs'), { code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' });
});

test('construction refuses each malformed input before touching the database or any caller function', async t => {
  const calls = [], spy = name => () => { calls.push(name); };
  const base = { db: { prepare: spy('prepare') }, ops: { get: spy('get') }, selection: { listingId: 'a'.repeat(128) }, publicOrigin: ORIGIN, feeCeilingOs: '18000000000',
    stopped: spy('stopped'), approval: spy('approval'), enrollment: { entriesFor: spy('entriesFor') } };
  const rows = [
    ['buyer_host_inputs_options_invalid', [null, [], 'TEST-options', undefined, { ...base, now: () => T0 }]],
    ['db_required', [{ ...base, db: undefined }, { ...base, db: { prepare: 1 } }]],
    ['ops_required', [{ ...base, ops: undefined }, { ...base, ops: {} }]],
    ['selection_invalid', [undefined, { listingId: LISTING, extra: 1 }, { listingId: 7 }, { listingId: 'a'.repeat(129) }, { listingId: '..' }, { listingId: 'a/b' }].map(selection => ({ ...base, selection }))],
    ['public_origin_invalid', [7, 'http://buyer.test', 'https://buyer.test/path', 'https://buyer.test/', 'https://buyer.test?q=1', 'https://buyer.test#f', 'https://user:pass@buyer.test',
      'https://BUYER.test', 'https://buyer.test:443'].map(publicOrigin => ({ ...base, publicOrigin }))],
    ['fee_ceiling_required', [18000000000, '0', '-1', '1.5', '', '018'].map(feeCeilingOs => ({ ...base, feeCeilingOs }))],
    ['stop_seam_invalid', [undefined, 'TEST-stop', async () => false].map(stopped => ({ ...base, stopped }))],
    ['approval_required', [undefined, 'yes'].map(approval => ({ ...base, approval }))],
    ['enrollment_required', [undefined, {}].map(enrollment => ({ ...base, enrollment }))],
  ];
  for (const [code, cases] of rows) for (const options of cases) assert.throws(() => createBuyerHostInputs(options), { name: 'TypeError', message: code }, code);
  assert.deepEqual(calls, []);
  createBuyerHostInputs(base);
  assert.deepEqual(calls, ['prepare', 'prepare'], 'the longest listing id is accepted and only the two statements are prepared');
});

test("the session policy keeps the purchase's approval deadline across reconstruction and refuses another listing's purchase", async t => {
  const s = store(t), deadline = new Date(T0 + 420_000).toISOString(), saved = s.save({ approvalExpiresAt: deadline });
  assert.notEqual(Date.parse(deadline), T0 + 1_800_000);
  const first = inputs(s).host(), operation = first.purchases.findByJobId(JOB);
  assert.deepEqual(first.sessionPolicyFor(operation), { expiresAt: Date.parse(operation.terms.approvalExpiresAt) });
  const rebuilt = inputs(s).host();
  assert.deepEqual(rebuilt.sessionPolicyFor(rebuilt.purchases.findByJobId(JOB)), { expiresAt: Date.parse(deadline) });
  assert.ok(Date.parse(deadline) - Date.parse(saved.terms.preparedAt) < 24 * 3_600_000, 'inside the protocol\'s 24-hour limit');
  const other = s.save({ listingId: 'TEST-other', jobId: OTHER_JOB });
  for (const operation of [other, undefined, {}]) assert.throws(() => first.sessionPolicyFor(operation), hasCode('listing_not_selected'));
});

test('the endpoint proof resolver refuses and never returns a proof', async t => {
  const s = store(t), host = inputs(s).host();
  for (const operation of [s.save(), undefined, { terms: { listing: { listingId: LISTING } } }]) assert.throws(() => host.endpointProofFor(operation), hasCode('endpoint_proof_unavailable'));
});

test('the transport authority label is accepted by the node transport owner', async t => {
  const host = inputs(store(t)).host();
  const owner = createNodeTransportOwner({ endpoint: 'https://rpc.example.invalid/', transportAuthority: host.transportAuthority, fetchImpl: async () => assert.fail('nothing is read') });
  t.after(() => owner.close());
  assert.equal(owner.currentLocal().transportAuthority, BUYER_HOST_TRANSPORT_AUTHORITY);
});

test('the keystore session opens with the members the factory gives', async t => {
  const w = await sessionWorld(t);
  assert.equal(typeof w.session.wallet.request, 'function');
  const authority = api.createNodeAuthorityCapability({ owner: w.passOwner, claim: () => SELLER });
  assert.equal(typeof createAuthorityReader({ authority, identityRecord: TP1_APPROVED_IDENTITY_RECORD, claim: authority.claim,
    listings: w.host.listings, purchases: w.host.purchases, participantImplementations: w.host.participantImplementations }), 'function');
});
