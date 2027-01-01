import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { installPurchaseAdmissionHook, loadAdmissionDouble } from './helpers/purchase-admission-hook.mjs';

// These cases run with purchase actions held, set through the test seam, whatever the shipped constant says.
installPurchaseAdmissionHook();
(await loadAdmissionDouble()).setPurchaseAdmission('held');
const client = await import('@kynesyslabs/dacs-client');
const { createOperationStore } = await import('./helpers/purchase-integrity-operations.mjs');
const { bindFixture } = await import('./fixtures/tp1-authority-reader.mjs');
const { createEphemeralWallet } = await import('./fixtures/wallet.mjs');

const { binding, currentLocal } = await bindFixture();
const admission = { binding, currentLocal };
const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
const contract = readme.slice(readme.indexOf('## Factory integration'));
const NOW = Date.UTC(2030, 0, 1), HASH = 'a'.repeat(64), IDENTITY = 'f'.repeat(64);
const PAYER = '0x' + 'b'.repeat(64), PAYEE = '0x' + 'c'.repeat(64);
const diagnostics = ['status', 'portalOperation', 'portalEvidence', 'verifyDeal'];
const readers = ['network', 'pinnedIdentity', 'networkIdentity', 'observePassiveTransfer'];
const passive = ['assertBuyerAccess', 'supportsMode', 'readIssued', 'readIssuedPayment', 'observeReportedPayment', 'assertSellerReceiptReservation', 'readRetainedNativePaymentLane', 'readClaimedCreate'];
const beforeHandoff = ['agreement_pending', 'awaiting_approval', 'approved'];
const codes = ['purchase_store_persistent_attachment', 'purchase_store_unsupported_attachment',
  'purchase_store_unsupported_journal_mode', 'purchase_store_unsupported_synchronous',
  'purchase_store_unsupported_temp_journal_mode'];
const covered = new Set();
function probe(name, identifiers, body) {
  for (const id of identifiers) covered.add(id);
  test(name, body);
}
function section(name) {
  return contract.split(`### ${name}\n`)[1]?.split(/\n### |\n## /)[0] ?? '';
}
function database(t, file = false) {
  const dir = mkdtempSync(join(tmpdir(), 'dacs-readme-'));
  const db = new DatabaseSync(file ? join(dir, 'state.sqlite') : ':memory:');
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  db.exec(client.PURCHASE_STATE_SCHEMA);
  return { db, dir };
}
function world(t, { native = false, expired = false, reader = 'present', disposition, observation } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const { db } = database(t), store = client.createSqlitePurchaseStore();
  const savedOps = createOperationStore({ db, handoffSecret: 'TEST-'.repeat(8), now: () => NOW });
  const coordinates = client.createCoordinateStore({ db });
  db.prepare('INSERT INTO accounts(id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)')
    .run('TEST-buyer', 'TEST', 'TEST-buyer', new Date(NOW).toISOString());
  const op = savedOps.createIdempotent({ accountId: 'TEST-buyer', kind: 'purchase', idempotencyKey: 'TEST',
    request: {}, status: expired ? 'awaiting_approval' : 'broadcast_reported',
    terms: { buyer: { wallet: PAYER }, seller: { payee: PAYEE }, price: { amountOs: '1000000000' },
      network: 'testnet', rail: 'demos-native:DEM', listing: { listingId: 'TEST-listing', version: 1, contentHash: IDENTITY },
      domain: { network: 'testnet', rail: 'demos-native:DEM', mode: 'public-chain-read', chainIdentity: IDENTITY },
      ...(native ? { protocol: { profile: 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1',
        nativePayment: 'native-dem-once-after-public-agreement-and-fixture-commitment', sellerAgreementProjection: 'public-signed-create' } } : {}) },
    termsHash: IDENTITY, expiresAt: new Date(NOW + (expired ? -1 : 3600000)).toISOString() }).operation;
  // The handoff lifetime remains independent of the approval window.
  db.prepare('UPDATE operations SET handoff_expires_at=? WHERE id=?').run(new Date(NOW + 3600000).toISOString(), op.id);
  coordinates.save({ operationId: op.id, kind: 'native-dem-transfer', network: 'testnet', from: PAYER,
    nonceFence: 6, expectedNonce: 7, target: PAYEE, amountOs: '1000000000', payload: {} });
  coordinates.reportHash(op.id, HASH);
  const touched = new Set(), chainTouched = new Set();
  const ops = new Proxy({}, { get(_target, key) {
    touched.add(key);
    assert.ok(['get', 'getByHandoff', 'history'].includes(key), String(key));
    return savedOps[key];
  } });
  let activeCalls = 0;
  const chain = new Proxy({ network: 'testnet', pinnedIdentity: IDENTITY,
    networkIdentity: async () => ({ identity: IDENTITY, mode: 'public-chain-read' }),
    getTransactionFees: async () => { activeCalls++; throw new Error('TEST-fee-read-called'); },
    observeTransfer: () => { activeCalls++; throw new Error('TEST-active-reader-called'); },
    ...(reader === 'absent' ? {} : { observePassiveTransfer: reader === 'noncallable' ? true : async () => observation ? observation() : ({
      status: 'included', txHash: HASH, payer: PAYER, payee: PAYEE, amountOs: '1000000000', blockNumber: 7,
      ...(disposition === undefined ? {} : { sourceDisposition: disposition }),
    }) }),
  }, { get(target, key) { chainTouched.add(key); return target[key]; } });
  const service = client.createPurchaseService({ db, ops, coordinates, chain, store, now: () => NOW,
    config: {}, purposes: { APPROVE_PURCHASE: 'TEST-approve' }, feeCeilingOs: '50000000000', admission });
  // Construction checks that the fee reader exists; only the reads made after it are the diagnostics' own.
  chainTouched.clear();
  const token = savedOps.handoffTokenFor(op.id);
  return { db, op, coordinates, touched, chainTouched, service,
    activeCalls: () => activeCalls,
    verify: () => service.verifyDeal({ accountId: op.accountId, operationId: op.id, token, txHash: HASH }),
    snapshot: () => ({ operation: savedOps.get(op.accountId, op.id), events: savedOps.history(op.id), coordinates: coordinates.get(op.id) }),
    token };
}

function observationRows() {
  return [...section('Chain reader').matchAll(/^\| `([^`]+)` \| ([^|]+) \| ([^|]+) \|$/gm)]
    .map(([, field, presence, rule]) => ({ field, presence: presence.trim(), rule: rule.trim() }));
}
const includedObservation = () => ({ status: 'included', txHash: HASH, payer: PAYER, payee: PAYEE,
  amountOs: '1000000000', blockNumber: 7, reason: 'TEST-observed', includedAt: NOW, sourceDisposition: 'included' });
async function readObservation(w, value) {
  w.observation.value = value;
  const before = w.snapshot();
  const result = (await w.verify()).verification;
  assert.equal(result.outcome, 'readback_only');
  assert.deepEqual(w.snapshot(), before);
  return result;
}
function observationWorld(t, native = false) {
  const observation = { value: includedObservation() };
  return { ...world(t, { native, observation: () => observation.value }), observation };
}
const observationPresence = { status: 'always', reason: 'optional', txHash: 'included', payer: 'included',
  payee: 'included', amountOs: 'included', blockNumber: 'included', includedAt: 'optional', sourceDisposition: 'optional' };
probe('README observation table states every field and its presence', Object.keys(observationPresence), () => {
  assert.deepEqual(observationRows().map(({ field, presence }) => [field, presence]), Object.entries(observationPresence));
  assert.doesNotMatch(section('Chain reader'), /optional block number/);
});
for (const [field, presence] of Object.entries(observationPresence)) {
  probe(`README observation omission: ${field} is ${presence}`, [field], async t => {
    assert.equal(observationRows().find(row => row.field === field)?.presence, presence);
    const w = observationWorld(t);
    for (const explicitUndefined of [false, true]) {
      const value = includedObservation();
      if (explicitUndefined) value[field] = undefined;
      else delete value[field];
      const { observation } = await readObservation(w, value);
      assert.equal(observation.status, presence === 'optional' ? 'included' : 'malformed');
      if (field === 'blockNumber') assert.equal(observation.reason, 'included blockNumber must be a nonnegative safe integer');
    }
  });
}
for (const [field, rule, accepted, rejected] of [
  ['blockNumber', /nonnegative safe integer/, [0, Number.MAX_SAFE_INTEGER], [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, '7', null]],
  ['amountOs', /`OS_INTEGER`.*78 digits/, ['0', '9'.repeat(78)], ['9'.repeat(79), '01', '1.0', '-1', '', 1000000000]],
  ['includedAt', /integer epoch milliseconds.*8640000000000000/, [0, 8640000000000000], [8640000000000001, -1, 1.5, 'x', null]],
  ['txHash', /requested hash.*64 hex characters.*optional `0x`/, [HASH, '0x' + HASH.toUpperCase()], ['d'.repeat(64), 'x', 1, null]],
  ...['payer', 'payee'].map(field => [field, /readable Demos address.*66 characters/, [PAYER, PAYEE], ['TEST-buyer', 'b'.repeat(67), 1, null]]),
  ['reason', /text, cut to its first 240 characters/, ['', 'x'.repeat(240)], [1, null]],
]) probe(`README observation bounds: ${field}`, [field, ...(field === 'txHash' ? ['0x'] : [])], async t => {
  assert.match(observationRows().find(row => row.field === field)?.rule ?? '', rule);
  const w = observationWorld(t);
  for (const value of accepted) {
    const { observation } = await readObservation(w, { ...includedObservation(), [field]: value });
    assert.equal(observation.status, 'included', String(value));
    assert.equal(observation[field], value);
  }
  for (const value of rejected) {
    assert.equal((await readObservation(w, { ...includedObservation(), [field]: value })).observation.status, 'malformed', String(value));
  }
});
for (const [field, alias] of [['txHash', 'hash'], ['amountOs', 'amount'], ['blockNumber', 'block']]) {
  probe(`README observation requires ${field} rather than ${alias}`, [field], async t => {
    assert.ok(observationRows().some(row => row.field === field));
    const value = includedObservation(), w = observationWorld(t);
    value[alias] = value[field]; delete value[field];
    assert.equal((await readObservation(w, value)).observation.status, 'malformed');
  });
}
probe('README observation status table drives included and non-included readback',
  ['pending', 'not-found', 'invalid', 'unavailable', 'malformed', 'termsMatch'], async t => {
    const rule = observationRows().find(row => row.field === 'status')?.rule ?? '';
    const statuses = [...rule.matchAll(/`([^`]+)`/g)].map(m => m[1]);
    assert.deepEqual(statuses, ['included', 'pending', 'not-found', 'failed', 'invalid', 'unavailable']);
    assert.match(section('Chain reader'), /Any other shape yields `status` `malformed` with a `reason`/);
    const w = observationWorld(t);
    for (const status of statuses) {
      const value = status === 'included' ? includedObservation() : { status, reason: 'TEST-observed' };
      const result = await readObservation(w, value);
      assert.equal(result.observation.status, status);
      assert.equal(result.termsMatch, status === 'included' ? true : null);
    }
    for (const value of [null, [], 'included', 1, { status: 'confirmed' }, { status: 'pending', reason: 1 },
      { status: 'pending', sourceDisposition: 'confirmed' }]) {
      const result = await readObservation(w, value);
      assert.equal(result.observation.status, 'malformed');
      assert.equal(result.termsMatch, null);
    }
    const long = (await readObservation(w, { status: 'pending', reason: 'x'.repeat(241) })).observation;
    assert.deepEqual([long.status, long.reason], ['pending', 'x'.repeat(240)]);
    // Unknown extensions are omitted, rather than traversed or returned.
    const result = await readObservation(w, { ...includedObservation(), extension: { nested: [] } });
    assert.equal(result.observation.status, 'included');
    assert.equal(Object.hasOwn(result.observation, 'extension'), false);
  });
for (const native of [false, true]) probe(`README termsMatch result branches, native=${native}`, ['termsMatch'], async t => {
  assert.match(section('Chain reader'), /`termsMatch` compares payer, payee and amount; it is null unless/);
  const w = observationWorld(t, native);
  for (const sourceDisposition of [undefined, 'included', 'failed']) {
    const result = await readObservation(w, { ...includedObservation(), sourceDisposition });
    assert.equal(result.termsMatch, sourceDisposition === 'failed' ? null : true);
  }
  for (const patch of [{ payer: PAYEE }, { payee: PAYER }, { amountOs: '1' }]) {
    const result = await readObservation(w, { ...includedObservation(), ...patch });
    assert.equal(result.observation.status, 'included');
    assert.equal(result.termsMatch, false);
  }
});

for (const native of [false, true]) for (const reader of ['present', 'absent', 'noncallable']) {
  probe(`README passive reader contract, native=${native}, reader=${reader}`, readers, async t => {
    assert.match(section('Chain reader'), /legacy and native/);
    assert.match(section('Chain reader'), /unavailable readback before the network identity is read/);
    assert.doesNotMatch(section('Chain reader'), /fallback|observeTransfer/);
    const w = world(t, { native, reader }), before = w.snapshot();
    for (let repeat = 0; repeat < 2; repeat++) {
      const { verification } = await w.verify();
      assert.equal(verification.outcome, 'readback_only');
      assert.equal(verification.observation.status, reader === 'present' ? 'included' : 'unavailable');
      if (reader !== 'present') assert.equal(verification.observation.code, 'passive_reader_unavailable');
      assert.equal(w.activeCalls(), 0);
      assert.deepEqual(w.snapshot(), before);
    }
    assert.deepEqual([...w.chainTouched].sort(), reader === 'present' ? readers.slice().sort() : ['observePassiveTransfer']);
  });
}
for (const expired of [false, true]) probe(`README diagnostics use only the closed ops list, expired=${expired}`,
  [...diagnostics, 'ops', 'get', 'getByHandoff', 'history'], async t => {
    const w = world(t, { expired }), before = w.snapshot();
    assert.deepEqual([...section('Diagnostics').matchAll(/`([^`]+)`/g)].map(m => m[1]), diagnostics);
    assert.deepEqual([...section('Operations').matchAll(/`([^`]+)`/g)].map(m => m[1]), ['ops', 'get', 'getByHandoff', 'history', 'transition', 'watch.observe']);
    w.service.status(w.op.accountId, w.op.id, w.token);
    w.service.portalOperation(w.op.id, w.token);
    w.service.portalEvidence(w.op.id, w.token);
    await w.verify();
    assert.deepEqual([...w.touched].sort(), ['get', 'getByHandoff', 'history'].sort());
    assert.deepEqual(w.snapshot(), before);
  });
for (const disposition of ['included', 'failed', 'confirmed', 'pending', '', null, 1, {}]) {
  probe(`README sourceDisposition=${JSON.stringify(disposition)}`, ['sourceDisposition', 'included', 'failed'], async t => {
    assert.match(section('Chain reader'), /`sourceDisposition`.*exactly `included` or `failed`/);
    const w = world(t, { disposition }), before = w.snapshot();
    const { verification } = await w.verify();
    assert.equal(verification.observation.status, ['included', 'failed'].includes(disposition) ? 'included' : 'malformed');
    assert.deepEqual(w.snapshot(), before);
  });
}
probe('README protocol pass-through behavior and every held method', passive.concat('profile_not_admitted'), async t => {
  const { db } = database(t), store = client.createSqlitePurchaseStore();
  let hostCalls = 0;
  const protocol = client.createProtocolPurchases({ db, store, ops: {}, coordinates: client.createCoordinateStore({ db }),
    dacsProtocol: {}, buyerAccess: { assertWallet(wallet) { assert.equal(wallet, PAYER); hostCalls++; } },
    feeCeilingOs: '50000000000', chain: { getTransactionFees: async () => 1n }, admission });
  assert.deepEqual([...section('Protocol').matchAll(/`([^`]+)`/g)].map(m => m[1]), [...passive, 'profile_not_admitted']);
  assert.equal(protocol.assertBuyerAccess(PAYER), undefined);
  assert.equal(hostCalls, 1);
  assert.equal(protocol.supportsMode('TEST-unknown'), false);
  assert.equal(await protocol.readIssued({}), null);
  assert.equal(await protocol.readIssuedPayment({}, HASH), null);
  assert.equal(await protocol.observeReportedPayment(HASH), null);
  assert.throws(() => protocol.assertSellerReceiptReservation({ terms: {}, state: { protocol: {} } }), { code: 'seller_receipt_reservation_insufficient' });
  // Held, the lane readback still runs; with no native payment capability it is unavailable.
  await assert.rejects(protocol.readRetainedNativePaymentLane({ id: 'TEST-operation' }, 'TEST-lane'), { code: 'dacs_protocol_unavailable' });
  for (const [name, method] of Object.entries(protocol)) {
    if (typeof method === 'function' && !passive.includes(name)) {
      await assert.rejects(method({ id: 'TEST-operation' }, 'TEST-hold'), { code: 'profile_not_admitted' }, name);
    }
  }
  await assert.rejects(protocol.holdChainReadback({}, 'TEST-hold'), { code: 'profile_not_admitted' });
  assert.equal(hostCalls, 1);
});
probe('README writer list admits only watch.observe host bookkeeping', ['watch.observe', 'transition'], t => {
  assert.deepEqual([...section('Writers').matchAll(/`([^`]+)`/g)].map(m => m[1]), ['watch.observe']);
  assert.match(section('Writers'), /cannot establish settlement/);
  const { db } = database(t), store = client.createSqlitePurchaseStore(), deadline = NOW - 300000;
  const op = { id: 'TEST-operation', accountId: 'TEST-buyer', kind: 'purchase', status: 'settled_verified',
    terms: { protocol: {}, seller: { claim: 'TEST-seller' } }, state: { protocol: { stage: 'payment-evidenced',
      agreement: { hash: HASH, ref: { contentHash: HASH }, terms: { seller: 'TEST-seller', deadline },
        artifact: { terms: { deadline }, parties: [{ role: 'seller', primaryClaim: 'TEST-seller' }] } },
      commitment: { verifiedAt: NOW } } } };
  let transitions = 0;
  const ops = { get: () => op, transition(id, from, to, patch) {
    assert.equal(id, op.id); assert.equal(from, op.status); assert.equal(to, op.status);
    assert.equal(patch.event, 'protocol_delivery_deadline_overdue');
    assert.equal(patch.state.protocol.deliveryDeadline.overdue.authority, 'local-observation');
    transitions++; return { ...op, state: patch.state };
  } };
  const watch = client.createDeliveryDeadlineWatch({ db, ops, store, coordinates: { get: () => ({ verifiedAt: NOW }) }, enabled: true, now: () => NOW });
  assert.equal(watch.observe(op, { notPresent: true, delivery: { status: 'absent' }, checkedAt: NOW }).status, 'settled_verified');
  assert.equal(transitions, 1);
});

for (const persistent of [false, true]) for (const after of [false, true]) {
  probe(`README refuses attachments before callback, file=${persistent}, after=${after}`, codes.slice(0, 2), t => {
    assert.match(section('Database admission'), /main and TEMP only/);
    for (const code of codes) assert.ok(section('Database admission').includes('`' + code + '`'), code);
    const { db, dir } = database(t), store = client.createSqlitePurchaseStore();
    if (after) store.transaction(db, () => {});
    db.prepare('ATTACH ? AS extra').run(persistent ? join(dir, 'extra.sqlite') : ':memory:');
    let called = false;
    assert.throws(() => store.transaction(db, () => { called = true; }), { code: codes[persistent ? 0 : 1] });
    assert.equal(called, false);
  });
}
for (const [label, setup, code] of [
  ['file defaults', '', codes[3]], ['main OFF', 'PRAGMA journal_mode=OFF', codes[2]],
  ['TEMP OFF', 'PRAGMA synchronous=EXTRA; CREATE TEMP TABLE records(value); PRAGMA temp.journal_mode=OFF', codes[4]],
  ['WAL FULL', 'PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL', null],
  ['WAL EXTRA', 'PRAGMA journal_mode=WAL; PRAGMA synchronous=EXTRA', null],
  ...['DELETE', 'TRUNCATE', 'PERSIST'].map(mode => [mode + ' EXTRA', `PRAGMA journal_mode=${mode}; PRAGMA synchronous=EXTRA`, null]),
]) probe(`README database settings ${label}`, codes.slice(2), t => {
  assert.match(section('Database admission'), /WAL.*FULL or EXTRA.*rollback.*EXTRA/);
  const { db } = database(t, true), store = client.createSqlitePurchaseStore();
  if (setup) db.exec(setup);
  let called = false;
  const run = () => store.transaction(db, () => { called = true; });
  if (code) assert.throws(run, { code }); else run();
  assert.equal(called, !code);
});
for (const write of [false, true]) probe(`README store-first ${write ? 'write' : 'read'} statements in a fresh process`,
  ['DatabaseSync', 'store.transaction'], () => {
    assert.match(contract, /reads as well as writes/);
    const source = `
      import assert from 'node:assert/strict';
      import { DatabaseSync } from 'node:sqlite';
      import { createSqlitePurchaseStore } from '@kynesyslabs/dacs-client';
      const db = new DatabaseSync(':memory:');
      db.exec('CREATE TABLE records(value TEXT)');
      const sql = ${JSON.stringify(write ? "INSERT INTO records VALUES ('TEST')" : 'SELECT * FROM records')};
      const early = db.prepare(sql), store = createSqlitePurchaseStore();
      assert.throws(() => store.transaction(db, () => { early.${write ? 'run' : 'all'}(); }), { name: 'TypeError', message: /unrecognized function opcodes/ });
      const later = db.prepare(sql);
      store.transaction(db, () => { later.${write ? 'run' : 'all'}(); });
      assert.equal(db.prepare('SELECT count(*) n FROM records').get().n, ${write ? 1 : 0});
      db.close();`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', source], {
      cwd: new URL('..', import.meta.url), encoding: 'utf8', timeout: 30000 });
    assert.equal(result.status, 0, result.stderr);
  });
probe('README host contract: createIdempotent writes jobId to the job_id column', ['createIdempotent', 'job_id'], t => {
  const { db } = database(t);
  db.prepare('INSERT INTO accounts(id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)')
    .run('TEST-buyer', 'TEST', 'TEST-buyer', new Date(NOW).toISOString());
  const store = createOperationStore({ db, handoffSecret: 'TEST-'.repeat(8), now: () => NOW });
  const { operation } = store.createIdempotent({ accountId: 'TEST-buyer', kind: 'purchase', idempotencyKey: 'TEST',
    request: {}, status: 'agreement_pending', terms: {}, termsHash: IDENTITY, expiresAt: new Date(NOW + 3600000).toISOString(),
    jobId: 'TEST-job' });
  assert.equal(db.prepare('SELECT job_id FROM operations WHERE id=?').get(operation.id).job_id, 'TEST-job');
});
probe('README shipped host adapters: required handoff options, the local account and its refusal, the challenge refusals and one consumption',
  ['handoffSecret', 'handoffTtlMs', 'idempotency_conflict', 'handoff_expires_at', 'local:', 'local_account_mismatch', 'issue', 'origin',
    'challenge_account_required', 'challenge_origin_not_accepted', 'verifyAndConsume'], t => {
  const { db } = database(t), store = client.createSqlitePurchaseStore(), wallet = createEphemeralWallet(), now = () => NOW;
  const handoff = { handoffSecret: 'TEST-'.repeat(8), handoffTtlMs: 60_000 };
  for (const missing of ['handoffSecret', 'handoffTtlMs']) assert.throws(() => client.createPurchaseOperations({ db, store, ...handoff, [missing]: undefined }), TypeError);
  const accounts = client.createLocalPurchaseAccount({ db, store, wallet: wallet.address, now });
  assert.equal(accounts.accountId, `local:${wallet.address}`);
  const ops = client.createPurchaseOperations({ db, store, ...handoff, now });
  const request = { accountId: accounts.accountId, kind: 'purchase', idempotencyKey: 'TEST', request: {}, status: 'awaiting_approval', terms: {}, termsHash: IDENTITY,
    expiresAt: new Date(NOW + 3600000).toISOString() };
  const { operation } = ops.createIdempotent(request);
  assert.equal(db.prepare('SELECT handoff_expires_at FROM operations WHERE id=?').get(operation.id).handoff_expires_at, new Date(NOW + 60_000).toISOString());
  assert.throws(() => ops.createIdempotent({ ...request, request: { other: true } }), { code: 'idempotency_conflict' });
  const other = database(t).db;
  other.prepare('INSERT INTO accounts(id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run('TEST-other', 'local-wallet', wallet.address, new Date(NOW).toISOString());
  assert.throws(() => client.createLocalPurchaseAccount({ db: other, store, wallet: wallet.address, now }), { code: 'local_account_mismatch' });
  const challenges = client.createPurchaseChallenges({ db, store, origin: 'https://portal.example.invalid', purpose: 'approve-purchase', ttlMs: 60_000, now });
  const issue = { purpose: 'approve-purchase', address: wallet.address, accountId: accounts.accountId, binding: { operation: operation.id } };
  assert.throws(() => challenges.issue({ ...issue, accountId: undefined }), { code: 'challenge_account_required' });
  assert.throws(() => challenges.issue({ ...issue, origin: 'https://other.example.invalid' }), { code: 'challenge_origin_not_accepted' });
  const issued = challenges.issue(issue);
  const verify = () => challenges.verifyAndConsume({ challengeId: issued.challengeId, purpose: 'approve-purchase', expectedBinding: { operation: operation.id, address: wallet.address },
    signature: wallet.signHex(issued.message), consumedBy: operation.id });
  assert.equal(verify().challengeId, issued.challengeId);
  assert.throws(verify, { code: 'challenge_replayed' });
});
// continue-after-restart.test.mjs asks a service whose challenges have no `continuation`.
probe('README request to go on after a restart: the same two calls under a purpose of its own that a host cannot take',
  ['challenges', 'continuation', 'continue-purchase', 'purpose', 'continue_request_unavailable'], t => {
  const { db } = database(t), store = client.createSqlitePurchaseStore();
  const make = purpose => client.createPurchaseChallenges({ db, store, origin: 'https://portal.example.invalid', purpose, ttlMs: 60_000, now: () => NOW });
  const challenges = make('approve-purchase');
  assert.deepEqual(Object.keys(challenges.continuation), ['issue', 'verifyAndConsume']);
  assert.throws(() => make('continue-purchase'), { name: 'TypeError', message: /challenge_purpose_invalid/ });
});
probe('README required schema table exactly matches the exported schema', [], t => {
  const { db } = database(t);
  const expected = db.prepare("SELECT type,name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name").all()
    .map(row => [row.type, row.name]);
  const documented = [...section('Schema').matchAll(/^\| (table|index) \| `([^`]+)` \|$/gm)]
    .map(m => [m[1], m[2]]).sort((a, b) => a[1].localeCompare(b[1]));
  assert.deepEqual(documented, expected);
  for (const [, name] of expected) covered.add(name);
});
const VET_COLUMN_MIGRATION = 'ALTER TABLE operations ADD COLUMN vet_operation_id TEXT';
probe('README two-sided column: only the two-sided schema holds it, and the documented command adds it to an existing table', ['vet_operation_id', VET_COLUMN_MIGRATION, 'TWO_SIDED_PURCHASE_SCHEMA'], t => {
  const { db } = database(t);
  const column = () => db.prepare('PRAGMA table_info(operations)').all().find(row => row.name === 'vet_operation_id');
  assert.equal(column(), undefined);
  db.exec(client.TWO_SIDED_PURCHASE_SCHEMA);
  assert.equal(column(), undefined);
  const names = db.prepare("SELECT name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").all().map(row => row.name);
  for (const name of ['own_list', 'credential_ages', 'credential_passes', 'credential_reads', 'directed_vet_rows', 'identity_challenges', 'identity_refusals', 'checked_blocks', 'identity_challenges_one_answer', 'identity_refusals_source']) {
    assert.ok(names.includes(name) && section('Schema').includes(`\`${name}\``), name);
    covered.add(name);
  }
  assert.ok(section('Schema').includes(`\`${VET_COLUMN_MIGRATION}\``));
  db.exec(VET_COLUMN_MIGRATION);
  assert.equal(column().notnull, 0);
});
probe('README delegated approval reader: each answer over the saved row, the session\'s own binding, and the refusals of a wrong input and of a store without the column',
  ['createDelegatedPurchaseApprovalReader({db, accountId, purchaseId, binding})', '{readBeginState, read}', 'readBeginState', 'read', 'db', 'binding', '{current: true}', '{current: false, code}',
    'approval_missing', 'approval_terminal', 'approval_withdrawn', 'approval_unreadable', "TypeError('approval_reader_invalid')", 'withdrawn_at', 'schema_migration_required', ...beforeHandoff], t => {
  const { db } = database(t), store = client.createSqlitePurchaseStore(), deadline = new Date(NOW + 3600000).toISOString();
  db.prepare('INSERT INTO accounts(id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run('TEST-buyer', 'TEST', 'TEST-buyer', new Date(NOW).toISOString());
  const makeOps = () => client.createPurchaseOperations({ db, store, handoffSecret: 'TEST-'.repeat(8), handoffTtlMs: 60_000, now: () => NOW }), ops = makeOps();
  const { operation } = ops.createIdempotent({ accountId: 'TEST-buyer', kind: 'purchase', idempotencyKey: 'TEST', request: {}, status: 'agreement_pending', termsHash: HASH, expiresAt: deadline,
    terms: { approvalExpiresAt: deadline, buyer: { wallet: PAYER }, price: { amountOs: '1' } } });
  const session = { binding: {} }, inputs = { db, accountId: 'TEST-buyer', purchaseId: operation.id, binding: session.binding }, reader = client.createDelegatedPurchaseApprovalReader(inputs);
  const both = () => [reader.readBeginState(operation.id), reader.read(operation.id)], closed = code => ({ current: false, code });
  const save = (column, value) => db.prepare(`UPDATE operations SET ${column}=? WHERE id=?`).run(value, operation.id);
  assert.deepEqual(both(), Array(2).fill(closed('approval_missing')));
  save('state', JSON.stringify({ protocol: { sessionBegin: { approvalSnapshot: {} }, sessionDelegation: { payload: {}, signature: 'TEST' } } }));
  assert.deepEqual(reader.readBeginState(operation.id), { current: true });
  assert.equal(reader.read(operation.id).binding, session.binding);
  for (const [column, value, code] of [['expires_at', 'TEST', 'approval_unreadable'], ['status', 'cancelled', 'approval_terminal'], ['withdrawn_at', deadline, 'approval_withdrawn']]) {
    save(column, value);
    assert.deepEqual(both(), Array(2).fill(closed(code)));
  }
  for (const status of beforeHandoff) {
    save('status', status);
    assert.deepEqual(both(), Array(2).fill(closed('approval_withdrawn')), `a withdrawal closes a purchase that is ${status}`);
  }
  assert.throws(() => client.createDelegatedPurchaseApprovalReader({ ...inputs, now: Date.now }), { name: 'TypeError', message: 'approval_reader_invalid' });
  db.exec('ALTER TABLE operations DROP COLUMN withdrawn_at');
  db.exec(client.PURCHASE_STATE_SCHEMA);
  for (const build of [makeOps, () => client.createDelegatedPurchaseApprovalReader(inputs)]) assert.throws(build, /no such column/);
  assert.throws(() => client.createPurchaseService({ db, ops, store, admission, purposes: { APPROVE_PURCHASE: 'TEST-APPROVE' }, config: {}, stopped: () => false, feeCeilingOs: '1', chain: { getTransactionFees() {} } }),
    { code: 'schema_migration_required' });
});
probe('README completed purchase reports the current purchase and the orders awaiting review before signing',
  ['open_paid_order', 'details.openPaidOrders', 'details.operationId'], async () => {
  assert.match(contract, /`driveCompletedPublicPurchase`.*`open_paid_order`.*`details\.openPaidOrders`.*`details\.operationId`/);
  const sellerOrigin = 'https://seller.example.invalid', accountId = 'TEST-buyer';
  const listing = { listingId: 'TEST-listing', version: 1, contentHash: HASH, seller: 'TEST-seller', endpoint: sellerOrigin, provenance: { verified: true } };
  const chain = { network: 'testnet', pinnedIdentity: IDENTITY };
  const operation = { id: 'TEST-current', accountId, status: 'awaiting_approval', state: {},
    terms: { listing, seller: { claim: listing.seller }, buyer: { wallet: PAYER }, network: chain.network, domain: { chainIdentity: IDENTITY },
      protocol: { profile: 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1', agreementContext: 'dacs-chatgpt-plugin/operator-agreement-context/v1' } } };
  const openPaidOrders = [{ operationId: 'TEST-earlier', payment: 'paid' }];
  const unexpected = () => assert.fail('review precedes signing and payment');
  const purchaseService = new Proxy({ prepare: () => ({ operation, openPaidOrders }), portalOperation: () => operation },
    { get: (service, key) => service[key] ?? unexpected });
  await assert.rejects(client.driveCompletedPublicPurchase({ sellerOrigin, accountId, listing, chain, purchaseService,
    protocolPurchases: { agreementContextCapabilityAvailable: true, observeReportedPayment: unexpected },
    wallet: { getPublicAccount: () => ({ address: PAYER }), request: unexpected }, handoffTokenFor: () => 'TEST', authorizePaidSend: unexpected,
  }), error => {
    assert.equal(error.code, 'open_paid_order');
    assert.deepEqual(error.details, { operationId: operation.id, openPaidOrders });
    return true;
  });
});

probe('README buyer host inputs: option refusals in order, approve, the local readers, the session policy and the fixed values',
  ['createBuyerHostInputs({db, ops, selection: {listingId}, publicOrigin, feeCeilingOs, stopped, approval, enrollment})', 'approve(request)', 'approval(request)', 'approval',
    'stopped()', 'true', 'sign', 'listings.isRegistered(sellerClaim)', 'purchases.findByJobId(jobId)', 'ops.get', 'participantImplementations.entriesFor(claim)', 'enrollment',
    '[]', '/', 'sessionPolicyFor(operation)', '{expiresAt}', 'listing_not_selected', 'endpointProofFor', 'endpoint_proof_unavailable', 'transportAuthority',
    'BUYER_HOST_TRANSPORT_AUTHORITY', 'dacs-client-buyer-host', 'config', "{demAmountEncoding: 'os-string', publicOrigin}", 'purposes',
    "{APPROVE_PURCHASE: 'approve-purchase'}", 'feeCeilingOs', 'TypeError', 'buyer_host_inputs_options_invalid', 'db_required', 'ops_required', 'selection_invalid',
    'createDirectoryClient', 'public_origin_invalid', 'https', 'fee_ceiling_required', 'stop_seam_invalid', 'approval_required', 'enrollment_required'], async t => {
  const { db } = database(t), now = () => NOW, SELLER = 'did:demos:agent:' + '5'.repeat(64);
  db.prepare('INSERT INTO accounts(id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run('TEST-buyer', 'TEST', 'TEST-buyer', new Date(NOW).toISOString());
  const ops = client.createPurchaseOperations({ db, store: client.createSqlitePurchaseStore(), handoffSecret: 'TEST-'.repeat(8), handoffTtlMs: 60_000, now });
  const asked = [], claims = [], stop = { value: false }, entries = { value: [{ id: 1 }] };
  const options = { db, ops, selection: { listingId: 'TEST_listing' }, publicOrigin: 'https://buyer.test', feeCeilingOs: '50000000000', stopped: () => stop.value,
    approval: request => { asked.push(request); return asked.length === 2 ? 'true' : true; }, enrollment: { entriesFor: claim => { claims.push(claim); return entries.value; } } };
  const refuses = (change, code) => assert.throws(() => client.createBuyerHostInputs({ ...options, ...change }), { name: 'TypeError', message: code });
  refuses({ extra: 1 }, 'buyer_host_inputs_options_invalid');
  refuses({ db: {} }, 'db_required');
  refuses({ ops: {} }, 'ops_required');
  refuses({ selection: { listingId: 'a/b' } }, 'selection_invalid');
  refuses({ publicOrigin: 'http://buyer.test' }, 'public_origin_invalid');
  refuses({ feeCeilingOs: undefined }, 'fee_ceiling_required');
  refuses({ stopped: undefined }, 'stop_seam_invalid');
  refuses({ approval: undefined }, 'approval_required');
  refuses({ enrollment: {} }, 'enrollment_required');
  assert.deepEqual(asked, []);
  const host = client.createBuyerHostInputs(options);
  assert.equal(await host.approve({ n: 1 }), true);
  assert.equal(await host.approve({ n: 2 }), false, 'only the answer true approves');
  stop.value = true;
  assert.equal(await host.approve({ n: 3 }), false);
  assert.equal(asked.length, 2, 'a stopped host is not asked');
  stop.value = false;
  await assert.rejects(client.createBuyerHostInputs({ ...options, approval: () => { throw new Error('TEST-ask-failed'); } }).approve({}), /TEST-ask-failed/);
  const terms = { operation: 'purchase', seller: { claim: SELLER }, listing: { listingId: 'TEST_listing', version: 1, contentHash: IDENTITY },
    approvalExpiresAt: new Date(NOW + 420_000).toISOString() };
  assert.equal(host.listings.isRegistered(SELLER), false, 'false before the first purchase');
  assert.equal(host.purchases.findByJobId('TEST-job'), null);
  const { operation } = ops.createIdempotent({ accountId: 'TEST-buyer', kind: 'purchase', idempotencyKey: 'TEST', request: {}, status: 'agreement_pending',
    subjectId: `${SELLER}/TEST_listing/v1`, terms, termsHash: IDENTITY, expiresAt: terms.approvalExpiresAt, jobId: 'TEST-job' });
  assert.equal(host.listings.isRegistered(SELLER), true);
  assert.equal(host.listings.isRegistered('did:demos:agent:' + '6'.repeat(64)), false);
  assert.deepEqual(host.purchases.findByJobId('TEST-job'), ops.get('TEST-buyer', operation.id));
  assert.equal(host.purchases.findByJobId('TEST-job/x'), null);
  assert.deepEqual(await host.participantImplementations.entriesFor('TEST-claim'), [{ id: 1 }]);
  entries.value = 'not a list';
  assert.deepEqual(await host.participantImplementations.entriesFor('TEST-claim'), []);
  const reads = claims.length;
  for (const key of ['', 'a/b', 'a'.repeat(257)]) assert.deepEqual(await host.participantImplementations.entriesFor(key), []);
  assert.equal(claims.length, reads, 'a key that cannot name a claim reads nothing');
  assert.deepEqual({ ...host.sessionPolicyFor(operation) }, { expiresAt: Date.parse(terms.approvalExpiresAt) });
  const other = { ...operation, terms: { ...operation.terms, listing: { ...terms.listing, listingId: 'TEST_other' } } };
  assert.throws(() => host.sessionPolicyFor(other), { code: 'listing_not_selected' });
  assert.throws(() => host.endpointProofFor(operation), { code: 'endpoint_proof_unavailable' });
  assert.equal(host.transportAuthority, client.BUYER_HOST_TRANSPORT_AUTHORITY);
  assert.equal(host.transportAuthority, 'dacs-client-buyer-host');
  assert.deepEqual(host.config, { demAmountEncoding: 'os-string', publicOrigin: 'https://buyer.test' });
  assert.deepEqual(host.purposes, { APPROVE_PURCHASE: 'approve-purchase' });
  assert.equal(host.feeCeilingOs, '50000000000');
});
const buyerProtocolPath = '@kynesyslabs/dacs-client/host/buyer-protocol-inputs';
probe('README buyer protocol inputs bind wallet access, both transports and the receipt limits to one session',
  [buyerProtocolPath, 'createBuyerProtocolInputs', '{hostInputs, session, owner, journal, directoryOrigin, buyerMandateCapOs}',
    'sourceCapability', 'walletAgreement.sourceCapability', 'nativeAgreementPayment', 'buyerAccess', 'receiptFeeCeilings',
    'buyerMandateCapOs', 'receipt_fee_ceiling_mismatch', 'buyer_mandate_cap_required', 'buyer_mandate_cap_malformed',
    'session_wallet_invalid', 'buyerAccess.assertWallet', 'buyer_access_closed', 'close()'], async t => {
  const { createBuyerProtocolInputs } = await import(buyerProtocolPath);
  const { isDevnetAgreementTransport, isDevnetSettlementTransport } = await import('@kynesyslabs/dacs-client/node-wallet');
  const { keystoreDir, keystoreWorld } = await import('./helpers/keystore-world.mjs');
  const admissionDouble = await loadAdmissionDouble();
  t.after(() => admissionDouble.setPurchaseAdmission('held'));
  const { db } = database(t), feeCeilingOs = client.PAID_WRITE_FEE_CEILING_OS;
  const ops = client.createPurchaseOperations({ db, store: client.createSqlitePurchaseStore(), handoffSecret: 'TEST-'.repeat(8), handoffTtlMs: 60_000, now: () => NOW });
  const hostInputs = client.createBuyerHostInputs({ db, ops, selection: { listingId: 'TEST_listing' },
    publicOrigin: 'https://buyer.test', feeCeilingOs, stopped: () => false, approval: () => false, enrollment: { entriesFor: () => [] } });
  const wallet = await keystoreWorld(t, keystoreDir(t).file(), { approve: hostInputs.approve, listings: hostInputs.listings,
    purchases: hostInputs.purchases, participantImplementations: hostInputs.participantImplementations, feeCeilingOs });
  const session = await wallet.build();
  const options = { hostInputs, session, owner: wallet.passOwner, journal: wallet.journal,
    directoryOrigin: 'https://directory.test', buyerMandateCapOs: '100000000000' };
  const refuses = (change, message) => assert.rejects(createBuyerProtocolInputs({ ...options, ...change }), { name: 'TypeError', message });
  await refuses({ buyerMandateCapOs: undefined }, 'buyer_mandate_cap_required');
  await refuses({ buyerMandateCapOs: '01' }, 'buyer_mandate_cap_malformed');
  await refuses({ hostInputs: Object.freeze({ ...hostInputs, feeCeilingOs: '1' }) }, 'receipt_fee_ceiling_mismatch');
  await refuses({ session: { ...session, wallet: { getPublicAccount: () => null } } }, 'session_wallet_invalid');
  const inputs = await createBuyerProtocolInputs(options);
  try {
    assert.ok(Object.isFrozen(inputs));
    assert.equal(inputs.buyerMandateCapOs, options.buyerMandateCapOs);
    assert.deepEqual(inputs.receiptFeeCeilings, { payFeeCeilingOs: feeCeilingOs, anchorFeeCeilingOs: feeCeilingOs });
    assert.ok(isDevnetAgreementTransport(inputs.sourceCapability));
    assert.ok(isDevnetSettlementTransport(inputs.sourceCapability));
    inputs.buyerAccess.assertWallet(client.normalizeDemosAddress(session.wallet.getPublicAccount().address));
    assert.throws(() => inputs.buyerAccess.assertWallet(PAYEE), { code: 'buyer_access_closed' });
  } finally {
    const closing = inputs.close();
    assert.equal(inputs.close(), closing);
    await closing;
  }
});
probe('README buyer enrollment and paid-send authorizer: the opener refuses before any read, and one answer makes one permit',
  ['openBuyerEnrollment({endpoint, transportAuthority, claim, listingPin, trustedNode})', 'transport_mismatch', 'createPaidSendAuthorizer({approval, stopped})',
    'authorizePaidSend(wallet, request, {feeCeilingOs})', 'preparePaidWrite', 'approval(preview.content)', 'authorizePaidWrite', 'writes_stopped', 'paid_send_declined',
    'TypeError(paid_send_input_invalid)'], async () => {
  const label = client.BUYER_HOST_TRANSPORT_AUTHORITY;
  await assert.rejects(client.openBuyerEnrollment({ endpoint: 'http://node.test', transportAuthority: label }), { code: 'transport_mismatch' });
  await assert.rejects(client.openBuyerEnrollment({ endpoint: 'https://node.test', transportAuthority: 'other-label' }), { code: 'transport_mismatch' });
  await assert.rejects(client.openBuyerEnrollment({ endpoint: 'https://node.test', transportAuthority: label, claim: '', listingPin: {}, trustedNode: undefined }), { code: 'enrollment_invalid' });
  const calls = [], asks = [], stop = { value: false }, answer = { value: true };
  const wallet = { preparePaidWrite: async (request, preview) => { calls.push(['prepare', request, preview]); return { prepared: 'PREPARED', content: { content: 1 } }; },
    authorizePaidWrite: (prepared, content) => { calls.push(['authorize', prepared, content]); return 'PERMIT'; } };
  const fee = { feeCeilingOs: '50000000000' }, request = { method: 'TEST' };
  const authorizePaidSend = client.createPaidSendAuthorizer({ approval: content => { asks.push(content); return answer.value; }, stopped: () => stop.value });
  assert.equal(await authorizePaidSend(wallet, request, fee), 'PERMIT');
  assert.deepEqual(calls, [['prepare', request, fee], ['authorize', 'PREPARED', { content: 1 }]]);
  assert.deepEqual(asks, [{ content: 1 }]);
  assert.equal(await authorizePaidSend(wallet, request, fee), 'PERMIT');
  assert.equal(asks.length, 2, 'a second paid send asks again');
  answer.value = 'true';
  await assert.rejects(authorizePaidSend(wallet, request, fee), { code: 'paid_send_declined' });
  const failed = client.createPaidSendAuthorizer({ approval: () => { throw new Error('TEST-ask-failed'); }, stopped: () => false });
  await assert.rejects(failed(wallet, request, fee), { code: 'paid_send_declined' });
  const used = calls.length;
  for (const bad of [[{}, fee], [wallet, { feeCeilingOs: '0' }]]) await assert.rejects(authorizePaidSend(bad[0], request, bad[1]), { name: 'TypeError', message: 'paid_send_input_invalid' });
  stop.value = true;
  await assert.rejects(authorizePaidSend(wallet, request, fee), { code: 'writes_stopped' });
  assert.equal(calls.length, used, 'a stopped host makes no preview');
  stop.value = false;
  const stopsAfterAnswer = client.createPaidSendAuthorizer({ approval: () => { stop.value = true; return true; }, stopped: () => stop.value });
  await assert.rejects(stopsAfterAnswer(wallet, request, fee), { code: 'writes_stopped' });
  assert.equal(calls.filter(call => call[0] === 'authorize').length, 2, 'a stop after the answer makes no permit');
});
probe('README approval channel: one child at a time, only the answer true approves, the child step refuses what it cannot send, and a closed or stopped channel refuses',
  ['openHostApprovalChannel({stopped, answer})', '{attach(start), close()}', 'attach(start)', '(file, args, options)', 'start', 'options.stdio', 'answer(request)', 'answer',
    'attach', 'approval_child_attached', 'close()', 'approval_channel_closed', 'openChildApprovalStep({fd, stopped})', 'approval_request_too_large', 'approval_request_invalid'], async () => {
  const { spawn } = await import('node:child_process');
  const source = `import { openChildApprovalStep } from '@kynesyslabs/dacs-client';
    const step = openChildApprovalStep({ fd: 4, stopped: () => false }), out = [], cyclic = {};
    cyclic.self = cyclic;
    out.push(await step.approval({ n: 1 }), await step.approval({ n: 2 }));
    for (const request of [cyclic, 'x'.repeat(262145)]) { try { await step.approval(request); } catch (error) { out.push(error.code); } }
    step.close();
    console.log(JSON.stringify(out));`;
  const stop = { value: false }, asked = [], answers = [true, 'true'];
  const channel = await client.openHostApprovalChannel({ stopped: () => stop.value, answer: request => { asked.push(request); return answers.shift(); } });
  const run = launch => new Promise((resolve, reject) => {
    const child = launch(process.execPath, ['--input-type=module', '-e', source], { stdio: ['ignore', 'pipe', 'inherit', 'ignore'], cwd: new URL('..', import.meta.url) });
    let out = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.on('error', reject);
    child.on('close', () => resolve(out));
  });
  const launch = channel.attach(spawn), first = run(launch);
  assert.throws(() => channel.attach(spawn), { code: 'approval_child_attached' });
  assert.deepEqual(JSON.parse(await first), [true, false, 'approval_request_invalid', 'approval_request_too_large']);
  assert.deepEqual(asked, [{ n: 1 }, { n: 2 }]);
  assert.throws(() => launch(process.execPath, [], { stdio: ['ignore', 'pipe', 'inherit', 'ignore'] }), { code: 'approval_child_attached' }, 'a launcher is used once');
  assert.deepEqual(JSON.parse(await run(channel.attach(spawn))).slice(0, 2), [false, false], 'the next child attaches after the first exits and has its own socket');
  stop.value = true;
  assert.throws(() => channel.attach(spawn), { code: 'writes_stopped' });
  stop.value = false;
  await channel.close();
  assert.throws(() => channel.attach(spawn), { code: 'approval_channel_closed' });
  const refusing = await client.openHostApprovalChannel({ stopped: () => false });
  assert.deepEqual(JSON.parse(await run(refusing.attach(spawn))).slice(0, 2), [false, false], 'without answer every request is refused');
  await refusing.close();
});
test('README names no unpublished test helper, commit-pinned path or source-only service anywhere', () => {
  assert.doesNotMatch(readme, /test\/helpers\/|\b[0-9a-f]{7,40}:[\w.-]+\/|\bsource service\b/i);
});
test('README public contract has no private or coverage claims and closes every inline identifier', () => {
  // The word, not a method name that contains it (readRetainedNativePaymentLane).
  assert.doesNotMatch(contract, /\bretained\b|SIGKILL|\bCI\b|test.coverage|tests cover|tests also|fixture records/i);
  assert.equal(section('Validation').trim(), 'In a checkout of the SDK repository, run `npm test --workspace @kynesyslabs/dacs-client` after building the SDK. The published package contains no tests.');
  for (const [, id] of contract.matchAll(/(?<!`)`([^`\n]+)`(?!`)/g)) {
    assert.ok(Object.hasOwn(client, id) || covered.has(id) || id === 'npm test --workspace @kynesyslabs/dacs-client', id);
  }
});
