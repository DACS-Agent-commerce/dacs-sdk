import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { DIRECTED_VET_TABLE } from '../../packages/dacs-client/src/dacs/buyer-directed-vet.mjs';
import { AGE_SETTING_TABLE } from '../../packages/dacs-client/src/host/age-setting-store.mjs';
import { OWN_LIST_TABLE as BUYER_LIST } from '../../packages/dacs-client/src/host/own-list-store.mjs';
import { TWO_SIDED_PURCHASE_SCHEMA as PURCHASE_STATE_SCHEMA } from '../../packages/dacs-client/src/purchase-state-schema.mjs';
import { OWN_LIST_TABLE as SELLER_LIST } from '../../packages/dacs-seller/src/dacs/own-list-store.mjs';
import { createSellerChallengeLedger } from '../../packages/dacs-seller/src/dacs/seller-challenge-ledger.mjs';
import { SAVED_REQUEST_TABLE } from '../../packages/dacs-seller/src/dacs/seller-saved-request.mjs';
import { buildObservation, checkNoncePrivacy, classifyNodeRequest, createAcceptanceObserver } from './acceptance-observer.mjs';
import { readPurchaseStores, watchCredentialReader } from './acceptance-stores.mjs';

const nonce = 'd174f870326d944b55dabf8251b6372872e4de3bcfb4770463138d84d67e29ef';
const nonces = [nonce];
const catalog = 'a'.repeat(64);
const build = 'b'.repeat(40);
const host = 'node 22';
const watch = { watchedEvents: ['credential call', 'credential question'] };
const observe = () => createAcceptanceObserver({ kind: 'fixture', caseId: 'purchase', by: 'sdk-observer', catalog, on: { host, build }, nonces });
const checks = ['logs-and-errors', 'request-addresses', 'public-while-open', 'evidence-for-others'];
const artifacts = (stores) => ({
  stores, logsAndErrors: [{ surface: 'log', text: 'completed' }, { surface: 'error', text: 'refused' }],
  requests: [{ surface: 'request', url: '/' }], publicRecords: [{ surface: 'chain', text: '{}' }],
  evidenceAndStatus: [{ surface: 'bundle', kind: 'evidence', text: '{}' }],
});
const controls = (observer, stores) => buildObservation({
  catalog, build, host, mode: 'recorded-adapter', runs: [observer.buildRun()], artifacts: artifacts(stores), nonces,
}).noncePrivacyControls;

function storesFor(t) {
  const dir = mkdtempSync(join(tmpdir(), 'purchase-stores-'));
  const paths = { buyer: join(dir, 'purchases.sqlite'), seller: join(dir, 'transport.sqlite') };
  const buyer = new DatabaseSync(paths.buyer);
  const seller = new DatabaseSync(paths.seller);
  t.after(() => {
    buyer.close();
    seller.close();
    rmSync(dir, { recursive: true, force: true });
  });
  for (const sql of [PURCHASE_STATE_SCHEMA, BUYER_LIST, AGE_SETTING_TABLE, DIRECTED_VET_TABLE]) buyer.exec(sql);
  seller.exec(SELLER_LIST);
  seller.exec(SAVED_REQUEST_TABLE);
  const idle = () => false;
  createSellerChallengeLedger({ db: seller, transaction: (fn) => fn(), now: () => 1, generation: 'test',
    sessionState: idle, admissionCounts: idle, ready: idle, stopped: idle });

  // Tables supplied when the two parties open their stores for a mutual check.
  for (const db of [buyer, seller]) db.exec(`
    CREATE TABLE IF NOT EXISTS credential_passes (checked_by TEXT NOT NULL, claim TEXT NOT NULL, method TEXT NOT NULL,
      valid_until INTEGER NOT NULL, pass TEXT NOT NULL CHECK (length(CAST(pass AS BLOB)) <= 16384), PRIMARY KEY (checked_by, claim, method));
    CREATE TABLE IF NOT EXISTS checked_blocks (genesis_hash TEXT PRIMARY KEY, height INTEGER NOT NULL, hash TEXT NOT NULL, checked_at INTEGER NOT NULL, refresh_blocks TEXT)`);
  buyer.exec(`
    CREATE TABLE IF NOT EXISTS credential_reads (job_id TEXT PRIMARY KEY, bundle_hash TEXT NOT NULL, requirement_hash TEXT NOT NULL,
      read_at INTEGER NOT NULL, answer TEXT NOT NULL CHECK (length(CAST(answer AS BLOB)) <= 65536));
    CREATE TABLE IF NOT EXISTS identity_challenges (nonce TEXT PRIMARY KEY, operation_id TEXT NOT NULL REFERENCES operations(id),
      position INTEGER NOT NULL, request TEXT NOT NULL, digest TEXT NOT NULL UNIQUE, challenge TEXT NOT NULL, state TEXT NOT NULL,
      owner TEXT, why TEXT, answer_hash TEXT, answer TEXT, issued_at TEXT NOT NULL, answered_at TEXT, finished_at TEXT);
    CREATE TABLE IF NOT EXISTS identity_refusals (place INTEGER PRIMARY KEY, source TEXT NOT NULL, at INTEGER NOT NULL)`);
  seller.exec('CREATE TABLE IF NOT EXISTS kit_refused_messages (place INTEGER PRIMARY KEY, source TEXT NOT NULL, at INTEGER NOT NULL)');
  return { paths, buyer, seller };
}

test('counts reader calls per purchase and party across a committed save and a restart', async (t) => {
  const { paths, buyer } = storesFor(t);
  const observer = observe();
  const first = observer.startProcess('buyer', watch);
  const seller = observer.startProcess('seller', watch);
  const reader = { read: async (input) => ({ read: input, keep: [], drop: [], reused: [] }) };
  const read = watchCredentialReader(observer, 'buyer', reader);
  const input = { jobId: 'first', bundleHash: catalog, credentials: [], notGiven: ['domain', 'social', 'lei'], judgedAt: 1 };
  assert.equal((await read(input)).read, input);
  const query = { method: 'gcr_routine', params: [{ method: 'getIdentities', params: ['party'] }] };
  for (const body of [query, [{ method: 'other' }, query]]) {
    const classification = classifyNodeRequest({ method: 'POST', url: '/', body: JSON.stringify(body) });
    observer.recordRequest({ classification }, 'first');
  }
  buyer.exec("BEGIN; INSERT INTO credential_reads VALUES ('first', 'bundle', 'requirement', 1, '{}')");
  readPurchaseStores(paths, observer);
  assert.equal(observer.readingSummary('first', 'buyer').saved, false);
  buyer.exec('COMMIT');
  readPurchaseStores(paths, observer);
  observer.endProcess(first);
  const again = observer.startProcess('buyer', { ...watch, restart: true, job: 'first' });
  await read({ ...input, jobId: 'reused' });
  await watchCredentialReader(observer, 'seller', reader)(input);
  observer.endProcess(seller);
  observer.endProcess(again);
  const once = { calls: 1, questions: 0, saved: false, afterSavedCalls: 0, afterSavedQuestions: 0, readAgain: false };
  assert.deepEqual(observer.readingSummary('first', 'buyer'), { ...once, questions: 2, saved: true });
  assert.deepEqual(observer.readingSummary('reused', 'buyer'), once);
  assert.deepEqual(observer.readingSummary('first', 'seller'), once);
  const late = observer.startProcess('buyer', watch);
  await read(input);
  observer.recordRequest({ classification: 'credential-proof' }, 'first');
  observer.endProcess(late);
  assert.deepEqual(observer.readingSummary('first', 'buyer'), {
    calls: 2, questions: 3, saved: true, afterSavedCalls: 1, afterSavedQuestions: 1, readAgain: true,
  });
});

test('counts a rejected credential read and propagates the rejection', async () => {
  const observer = observe();
  const buyer = observer.startProcess('buyer', watch);
  const failure = new Error('reading unavailable');
  const read = watchCredentialReader(observer, 'buyer', { async read() { throw failure; } });
  await assert.rejects(read({ jobId: 'first' }), (error) => error === failure);
  observer.endProcess(buyer);
  assert.equal(observer.readingSummary('first', 'buyer').calls, 1);
});

test('reports invalid credential job IDs without marking any reading saved', (t) => {
  const { paths, buyer } = storesFor(t);
  const insert = buyer.prepare("INSERT INTO credential_reads VALUES (?, 'bundle', 'requirement', 1, '{}')");
  for (const invalid of ['', Buffer.from('job')]) {
    const observer = observe();
    buyer.exec('DELETE FROM credential_reads');
    insert.run('first');
    insert.run(invalid);
    const stores = readPurchaseStores(paths, observer);
    assert.deepEqual(stores.find((item) => item.surface === 'buyer:credential_reads'),
      { surface: 'buyer:credential_reads', status: 'unreadable' });
    assert.equal(observer.readingSummary('first', 'buyer').saved, false);
  }
});

test('reports a directory supplied as a store as unreadable at every privacy boundary', (t) => {
  const { paths } = storesFor(t);
  const stores = readPurchaseStores({ ...paths, seller: dirname(paths.seller) }, observe());
  const failures = checkNoncePrivacy(artifacts(stores), nonces).failures;
  assert.deepEqual(failures.filter((hit) => hit.surface === 'seller:kit_saved_requests'),
    checks.map((check) => ({ check, surface: 'seller:kit_saved_requests', matchKind: 'unreadable' })));
});

test('reports absent tables and files as not observed and never creates a store', (t) => {
  const { paths, buyer } = storesFor(t);
  const observer = observe();
  buyer.exec('DROP TABLE credential_passes');
  const before = readFileSync(paths.buyer);
  const stores = readPurchaseStores(paths, observer);
  assert.deepEqual(readFileSync(paths.buyer), before);
  assert.deepEqual(stores.filter((item) => item.status !== 'observed'), [{ surface: 'buyer:credential_passes', status: 'not observed' }]);
  assert.ok(controls(observer, stores).every((item) => !item.cleanPassed && item.leakControlFailedAsExpected));
  assert.ok(controls(observer, []).every((item) => !item.cleanPassed));
  const missing = paths.seller + '.absent';
  const absent = readPurchaseStores({ seller: missing }, observer);
  assert.equal(existsSync(missing), false);
  assert.ok(absent.every((item) => item.status === 'not observed'));
  writeFileSync(missing, nonce);
  const broken = checkNoncePrivacy(artifacts(readPurchaseStores({ ...paths, seller: missing }, observer)), nonces);
  assert.ok(broken.failures.some((failure) => failure.surface === 'seller:kit_saved_requests' && failure.matchKind === 'unreadable'));
  assert.ok(!JSON.stringify(broken).includes(nonce));
});

test('checks each table, log and error at all four privacy boundaries', (t) => {
  const { paths, buyer, seller } = storesFor(t);
  const observer = observe();
  const clean = readPurchaseStores(paths, observer);
  assert.ok(controls(observer, clean).every((item) => item.cleanPassed && item.leakControlFailedAsExpected));
  const expected = [
    'log', 'error', 'buyer:operations', 'buyer:challenges', 'buyer:own_list', 'buyer:credential_ages',
    'buyer:directed_vet_rows', 'buyer:identity_challenges', 'buyer:identity_refusals', 'buyer:credential_reads',
    'buyer:credential_passes', 'buyer:checked_blocks', 'seller:own_list', 'seller:kit_saved_requests',
    'seller:kit_challenges', 'seller:kit_job_bindings', 'seller:kit_accepted_challenges', 'seller:kit_refused_messages',
    'seller:credential_passes', 'seller:checked_blocks',
  ];
  buyer.exec(`
    INSERT INTO accounts VALUES ('a','issuer','subject',NULL,'now');
    INSERT INTO operations (id,account_id,kind,idempotency_key,request_hash,status,terms,terms_hash,handoff_token_hash,expires_at,created_at,updated_at)
      VALUES ('op','a','test','once','hash','open','{"text":"${nonce}"}','terms','handoff','later','now','now');
    INSERT INTO challenges (id,nonce,purpose,binding,message,issued_at,expires_at) VALUES ('id','n','test','{}','${nonce}','now','later');
    INSERT INTO own_list (account_id,party,pin,added_at) VALUES ('a','seller','${nonce}',1);
    INSERT INTO credential_ages (account_id,setting,changed_at) VALUES ('a','${nonce}',1);
    INSERT INTO directed_vet_rows (key,value) VALUES ('row','{"text":"${nonce}"}');
    INSERT INTO identity_challenges (nonce,operation_id,position,request,digest,challenge,state,issued_at) VALUES ('n','op',1,'r','d','${nonce}','issued','now');
    INSERT INTO identity_refusals (source,at) VALUES ('connection ${nonce}',1);
    INSERT INTO credential_reads (job_id,bundle_hash,requirement_hash,read_at,answer) VALUES ('job','bundle','req',1,'${nonce}')`);
  seller.exec(`
    INSERT INTO own_list (party,pin,added_at) VALUES ('buyer','${nonce}',1);
    INSERT INTO kit_saved_requests (job,bytes,hash,policy_digest,kept_at)
      VALUES ('job',CAST('${nonce}' AS BLOB),'${catalog}','${catalog}',1);
    INSERT INTO kit_challenges (nonce,jobId,buyer,issuedAt,expiresAt,state) VALUES ('n','job','${nonce}',1,2,'issued');
    INSERT INTO kit_job_bindings (jobId,nonce,buyer,presentationHash,buyerBundleHash,admittedAt) VALUES ('job','n','buyer','p','${nonce}',1);
    INSERT INTO kit_accepted_challenges (nonce,value) VALUES ('n','${nonce}');
    INSERT INTO kit_refused_messages (source,at) VALUES ('connection ${nonce}',1)`);
  for (const db of [buyer, seller]) db.exec(`
    INSERT INTO credential_passes (checked_by,claim,method,valid_until,pass) VALUES ('party','claim','method',1,'${nonce}');
    INSERT INTO checked_blocks (genesis_hash,height,hash,checked_at) VALUES ('genesis',1,'${nonce}',1)`);
  const stores = readPurchaseStores(paths, observer);
  const input = artifacts(stores);
  for (const entry of input.logsAndErrors) entry.text = nonce;
  const result = checkNoncePrivacy(input, nonces);
  for (const check of checks) {
    const hits = result.failures.filter((hit) => hit.check === check && hit.matchKind === 'full');
    assert.deepEqual(hits.map((hit) => hit.surface).sort(), [...expected].sort(), check);
  }
  assert.ok(!JSON.stringify({ stores, result }).includes(nonce));
});

test('detects a base64 session code stored as text in a request BLOB', (t) => {
  const { paths, seller } = storesFor(t);
  const encoded = Buffer.from(nonce, 'hex').toString('base64');
  seller.prepare('INSERT INTO kit_saved_requests VALUES (?, ?, ?, ?, NULL, 1)')
    .run('first', Buffer.from(encoded), catalog, catalog);
  const stores = readPurchaseStores(paths, observe());
  assert.deepEqual(checkNoncePrivacy(artifacts(stores), nonces).failures,
    checks.map((check) => ({ check, surface: 'seller:kit_saved_requests', matchKind: 'full' })));
});

test('a session nonce stays private only as the whole value in its own challenge or binding column', (t) => {
  const { paths, buyer, seller } = storesFor(t);
  const observer = observe();
  const scan = () => checkNoncePrivacy(artifacts(readPurchaseStores(paths, observer)), nonces).failures;
  buyer.exec(`
    INSERT INTO accounts VALUES ('a','issuer','subject',NULL,'now');
    INSERT INTO operations (id,account_id,kind,idempotency_key,request_hash,status,terms,terms_hash,handoff_token_hash,expires_at,created_at,updated_at)
      VALUES ('op','a','test','once','hash','open','{}','terms','handoff','later','now','now');
    INSERT INTO identity_challenges (nonce,operation_id,position,request,digest,challenge,state,issued_at)
      VALUES ('${nonce}','op',1,'r','d','challenge','issued','now')`);
  seller.exec(`
    INSERT INTO kit_challenges (nonce,jobId,buyer,issuedAt,expiresAt,state) VALUES ('${nonce}','job','buyer',1,2,'issued');
    INSERT INTO kit_job_bindings (jobId,nonce,buyer,presentationHash,buyerBundleHash,admittedAt) VALUES ('job','${nonce}','buyer','p','b',1);
    INSERT INTO kit_accepted_challenges (nonce,value) VALUES ('${nonce}','accepted')`);
  assert.deepEqual(scan(), []);
  buyer.exec(`
    UPDATE identity_challenges SET challenge = '${nonce}';
    INSERT INTO challenges (id,nonce,purpose,binding,message,issued_at,expires_at) VALUES ('id','${nonce}','test','{}','message','now','later')`);
  seller.exec(`
    UPDATE kit_accepted_challenges SET nonce = 'copy ${nonce}';
    INSERT INTO checked_blocks VALUES ('genesis',1,'hash',1,'${nonce}')`);
  const failures = scan();
  for (const check of checks) {
    assert.deepEqual(failures.filter(hit => hit.check === check).map(hit => hit.surface).sort(),
      ['buyer:challenges', 'buyer:identity_challenges', 'seller:checked_blocks', 'seller:kit_accepted_challenges']);
  }
});

test('checks partial session codes in saved request bytes while a challenge is open', (t) => {
  const { paths, seller } = storesFor(t);
  const observer = observe();
  const insert = seller.prepare('INSERT INTO kit_saved_requests VALUES (?, ?, ?, ?, NULL, 1)');
  insert.run('first', Buffer.from('ok'), catalog, catalog);
  insert.run('second', Buffer.from(nonce.slice(8, 24), 'hex'), catalog, catalog);
  const stores = readPurchaseStores(paths, observer);
  assert.deepEqual(checkNoncePrivacy(artifacts(stores), nonces).failures, [
    { check: 'public-while-open', surface: 'seller:kit_saved_requests', matchKind: 'partial' },
  ]);
  assert.deepEqual(controls(observer, stores).map((item) => item.cleanPassed), [true, true, false, true]);
});
