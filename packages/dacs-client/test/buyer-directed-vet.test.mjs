// The buyer's own record about the seller on a real purchase database file with the package's own transaction.
// The wallet, the chain and the own list are stand-ins. The keys are made here and live only in memory.
// Started with an argument, this file is the buyer's process that the kill tests end.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { closeSync, cpSync, existsSync, fsyncSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createOwnRecord, isWritten, signedRecord, vetKey } from '../../../dist/agent/directedVet/ownRecord.js';
import { contentHash, sha256Hex } from '../../../dist/canonical/index.js';
import { ed25519Sign, ed25519Verify, publicKeyFromRaw, rawPublicKey } from '../../../dist/crypto/ed25519.js';
import { identityBundleHash } from '../../../dist/identity/bundle.js';
import { evaluationDigest, expectedEvaluations } from '../../../dist/identity/presentationContract.js';
import { TP1_APPROVED_CHAIN_IDENTITY } from '../../../dist/wire/node-endpoint.js';
import { KIT_OPERATION_GUARD } from '../../dacs-seller/src/kit-operation-guard.mjs';
import { OperationError } from '../src/client-errors.mjs';
import { createBuyerDirectedVet, directedVetMark, directedVetRows, DIRECTED_VET_MARK, DIRECTED_VET_TABLE } from '../src/dacs/buyer-directed-vet.mjs';
import { PURCHASE_ADMISSION } from '../src/dacs/purchase-admission-state.mjs';
import { PURCHASE_STATE_SCHEMA } from '../src/purchase-state-schema.mjs';
import { createSqlitePurchaseStore } from '../src/seams/purchase-store-not-wired.mjs';
import { inTransaction } from './helpers/sqlite-engine-floor.mjs';

const AGENT = 'did:demos:agent:', JOB = '01K0000000000000000000000A', NONCE = 'c1'.repeat(32);
const NOTHING_ASKED = { requirementVersion: '1', required: [] };
const LEI_ASKED = { requirementVersion: '1', required: [{ scheme: 'lei', verificationRequired: true }] };
const CHANGED = { code: 'vet.record_changed', message: 'the saved Vet record is missing or was changed' };
const LIST_WORDS = ['ADMISSION-NOT-LISTED', 'ADMISSION-LISTED-TWICE', 'ADMISSION-OTHER-VERSION', 'ADMISSION-LIST-UNREADABLE',
  'ADMISSION-MISSING', 'ADMISSION-OTHER-SESSION', 'ADMISSION-OTHER-PARTY'];

const claimOf = (key) => AGENT + Buffer.from(rawPublicKey(createPublicKey(key))).toString('hex');
const partiesOf = (key, seller) => ({ key, buyer: claimOf(key), seller });
const PARTIES = partiesOf(generateKeyPairSync('ed25519').privateKey, claimOf(generateKeyPairSync('ed25519').privateKey));

// Files beside the database: what the wallet was asked and what the chain holds, each line on the disk before the next step.
const askedFile = (dir) => join(dir, 'asked.jsonl');
const chainFile = (dir) => join(dir, 'chain.jsonl');
const linesOf = (path) => existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];
function append(path, value) {
  const file = openSync(path, 'a');
  try { writeSync(file, `${JSON.stringify(value)}\n`); fsyncSync(file); } finally { closeSync(file); }
}

function openDatabase(dir) {
  const db = new DatabaseSync(join(dir, 'purchases.sqlite'));
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = EXTRA; PRAGMA foreign_keys = ON;');
  return db;
}
/** A purchase database with one open purchase whose seller is on the buyer's own list. */
function createPurchase(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dacs-buyer-vet-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = openDatabase(dir);
  db.exec(PURCHASE_STATE_SCHEMA);
  db.exec(`ALTER TABLE operations ADD COLUMN ${DIRECTED_VET_MARK}`);
  db.exec(DIRECTED_VET_TABLE);
  db.exec('CREATE TABLE test_own_list (job_id TEXT PRIMARY KEY, answer TEXT NOT NULL)');
  db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run('TEST-buyer', 'TEST', 'TEST-buyer', 'TEST-time');
  db.prepare(`INSERT INTO operations (id,account_id,kind,idempotency_key,request_hash,status,terms,terms_hash,handoff_token_hash,expires_at,created_at,updated_at,job_id)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run('TEST-op', 'TEST-buyer', 'purchase', 'TEST-op', 'TEST-hash', 'agreement_pending', '{}', 'TEST-terms-hash',
    'TEST-handoff', 'TEST-expiry', 'TEST-time', 'TEST-time', JOB);
  db.prepare('INSERT INTO test_own_list VALUES (?, ?)').run(JOB, 'listed');
  db.close();
  return dir;
}

function purchaseOpen(db, jobId) {
  const row = db.prepare('SELECT status FROM operations WHERE job_id = ?').get(jobId);
  if (row?.status !== 'agreement_pending') throw new OperationError('invalid_state', 'the purchase is not open');
}
function admitted(db, jobId) {
  if (!inTransaction(db)) throw new Error('the own list was read outside a transaction');
  const word = db.prepare('SELECT answer FROM test_own_list WHERE job_id = ?').get(jobId)?.answer ?? 'ADMISSION-MISSING';
  if (word === 'listed') return;
  if (word === 'broken') db.prepare('SELECT answer FROM test_table_that_is_gone').get();
  throw new OperationError(word, 'the own list does not say yes');
}
const receiptOf = (logicalAddress, record, writer) => ({ receiptVersion: '1', substrate: 'demos', finalityProfile: 'test', logicalAddress,
  nativeAddress: `stor-${'0'.repeat(40)}`, contentHash: contentHash(record), transactionRef: { kind: 'transaction-hash', value: 'a'.repeat(64) }, writer,
  state: 'finalized', observationDisposition: 'established', observedAt: 1, evidence: { kind: 'local-only', observationHash: 'b'.repeat(64) } });
const stageOf = (row) => row === null ? 'nothing' : row.receipt ? 'receipt' : row.writing ? 'writing' : row.signature ? 'signature' : 'body';

/**
 * Starts the buyer's program on the saved purchase. Only its files outlive it. `hooks`: `deciding` runs inside the first
 * transaction, `saved` after each saving step, `signed` when the wallet has signed, `sent` when the chain holds the write;
 * `answer` and `receipt` change what the wallet and the writer answer; `ports` replace those of this file.
 */
function startBuyer(dir, parties = PARTIES, hooks = {}) {
  const db = openDatabase(dir), store = createSqlitePurchaseStore(), key = vetKey(parties.buyer, JOB);
  const row = () => directedVetRows(db, store).read(key);
  let stage = stageOf(row());
  // Every saving step goes through `rows.update`, which answers after its commit.
  const watched = (direction, ports) => createOwnRecord(direction, { ...ports, rows: { ...ports.rows, update(...asked) {
    const result = ports.rows.update(...asked);
    if (stage !== stageOf(row())) { stage = stageOf(row()); hooks.saved?.(stage, buyer); }
    return result;
  } } });
  const buyer = {
    db, row, portCalls: 0,
    kept: () => db.prepare('SELECT vet_operation_id AS kept FROM operations WHERE job_id = ?').get(JOB)?.kept,
    say: (word) => db.prepare('UPDATE test_own_list SET answer = ? WHERE job_id = ?').run(word, JOB),
    close: () => db.prepare("UPDATE operations SET status = 'cancelled' WHERE job_id = ?").run(JOB),
    status: () => db.prepare('SELECT status FROM operations WHERE job_id = ?').get(JOB).status,
    finish: () => buyer.own.finish(parties.buyer, JOB),
    stop: () => db.close(),
  };
  buyer.own = createBuyerDirectedVet({ createOwnRecord: watched, db, store, purchaseOpen, admitted, ...hooks.ports,
    async sign({ operationId, bytes, lastCheck }) {
      buyer.portCalls++;
      lastCheck();
      append(askedFile(dir), { operationId, text: Buffer.from(bytes).toString('utf8') });
      const signature = ed25519Sign(bytes, parties.key);
      hooks.signed?.(buyer);
      return (hooks.answer ?? ((same) => same))(signature);
    },
    async write({ logicalAddress, record, lastCheck }) {
      const earlier = linesOf(chainFile(dir)).find((entry) => entry.logicalAddress === logicalAddress);
      if (earlier === undefined) { lastCheck(); append(chainFile(dir), { logicalAddress, record }); }
      hooks.sent?.();
      return (hooks.receipt ?? ((same) => same))(receiptOf(logicalAddress, earlier?.record ?? record, parties.buyer));
    },
    signatures: { resolvePublicKey: ({ signer }) => publicKeyFromRaw(Buffer.from(signer.slice(AGENT.length), 'hex')),
      verify: ({ signedBytes, signature, publicKey }) => ed25519Verify(signedBytes, Buffer.from(signature.value, 'base64url'), publicKey) },
    // Never the same twice, also in another process, so a body that is made again is another body.
    now() { hooks.deciding?.(); return Number(process.hrtime.bigint() / 1000n); },
  });
  return buyer;
}

function questionOf(requirement = NOTHING_ASKED, { buyer, seller } = PARTIES) {
  const session = { job: JOB, parties: { buyer, seller } };
  // The seller's own requirement is always another one, so using it shows.
  const requirements = { buyerAboutSeller: requirement, sellerAboutBuyer: requirement === NOTHING_ASKED ? LEI_ASKED : NOTHING_ASKED };
  const expected = expectedEvaluations(session, requirements);
  return { session, requirements, presented: { for: expected.evaluations.buyerAboutSeller, challenge: 'd'.repeat(64), bundle: {
    bundleVersion: '1', presentedBy: seller, presentedAt: 500_000, sessionNonce: NONCE, claims: [{ ref: seller }],
    presentation: { kind: 'per-claim', signatures: [{ ref: seller, signature: 'A'.repeat(86) }] } } } };
}
const idOf = (body) => `vet-signature-${sha256Hex(`dacs-composite:v1:${contentHash(body)}`)}`;
/** A decided and unsigned failure together with its kept id, as a check with the recipe registry leaves it. */
function putFailure(dir) {
  const { presented } = questionOf(LEI_ASKED), db = openDatabase(dir);
  const body = { recordVersion: '1', jobId: JOB, evaluatedParty: PARTIES.seller, bundleHash: identityBundleHash(presented.bundle),
    requirementHash: presented.for.requirement, freshness: [], supplementary: [], dealSpecific: [], overallDecision: 'fail', generatedAt: 700_000 };
  db.prepare('INSERT INTO directed_vet_rows VALUES (?, ?)').run(vetKey(PARTIES.buyer, JOB), JSON.stringify({ evaluator: PARTIES.buyer,
    evaluation: evaluationDigest(presented.for), body, operationId: idOf(body), signature: null, writing: false, receipt: null }));
  directedVetMark(db).keep(JOB, idOf(body));
  db.prepare("UPDATE operations SET status = 'cancelled' WHERE job_id = ?").run(JOB);
  db.close();
}

const CHILD = 'buyer-process';
/** The process that is killed: it decides and finishes, and stands still at `place` until it is killed. */
async function buyerProcess(dir, place, result) {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  const { key, seller } = JSON.parse(input), parties = partiesOf(createPrivateKey({ key, format: 'jwk' }), seller);
  const at = (reached) => {
    if (reached !== place) return;
    writeSync(1, 'standing\n');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  };
  const buyer = startBuyer(dir, parties, { deciding: () => at('deciding'), saved: at, signed: () => at('wallet'), sent: () => at('sent') });
  const answer = await buyer.own.decide(questionOf(result === 'fail' ? LEI_ASKED : NOTHING_ASKED, parties));
  assert.equal(answer.ok, true);
  await buyer.finish();
}
/** Starts the buyer's process, waits until it stands at `place`, and ends it with SIGKILL. */
async function killedAt(dir, place, result = 'pass') {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), CHILD, dir, place, result], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const ended = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
  let errors = '';
  child.stderr.on('data', (chunk) => { errors += chunk; });
  const standing = new Promise((resolve) => child.stdout.on('data', (chunk) => { if (String(chunk).includes('standing')) resolve('standing'); }));
  const timer = setTimeout(() => child.kill('SIGTERM'), 60_000);
  try {
    // The key goes over the pipe and into no file.
    child.stdin.end(JSON.stringify({ key: PARTIES.key.export({ format: 'jwk' }), seller: PARTIES.seller }));
    const reached = await Promise.race([standing, ended]);
    assert.equal(reached, 'standing', `the process did not reach ${place}: ${errors}`);
    assert.deepEqual([child.exitCode, child.signalCode], [null, null], 'the process is alive');
  } finally {
    clearTimeout(timer);
    child.kill('SIGKILL');
  }
  assert.deepEqual(await ended, { code: null, signal: 'SIGKILL' });
}
if (process.argv[2] === CHILD) {
  await buyerProcess(...process.argv.slice(3));
  process.exit(0);
}

test('the buyer signs its record about the seller, and a restart reads the same record from the purchase database', async (t) => {
  const dir = createPurchase(t);
  let buyer = startBuyer(dir);
  const decided = await buyer.own.decide(questionOf());
  assert.equal(decided.ok, true);
  assert.equal(buyer.kept(), decided.row.operationId);
  buyer.stop();
  buyer = startBuyer(dir);
  assert.deepEqual(buyer.row(), decided.row);
  const finished = await buyer.finish();
  assert.deepEqual(finished.body, decided.row.body);
  assert.equal(finished.signature.signer, PARTIES.buyer);
  buyer.stop();
  buyer = startBuyer(dir);
  assert.deepEqual(await buyer.finish(), finished);
  assert.deepEqual(await buyer.own.saved(PARTIES.buyer, JOB), finished);
  assert.deepEqual(linesOf(askedFile(dir)).map(({ operationId }) => operationId), [finished.operationId]);
  assert.deepEqual(linesOf(chainFile(dir)).map(({ record }) => record), [signedRecord(finished)]);
  buyer.stop();
});

test("a buyer process killed between the wallet's signature and its saving asks once more for the same bytes", async (t) => {
  const dir = createPurchase(t);
  await killedAt(dir, 'wallet');
  const copy = mkdtempSync(join(tmpdir(), 'dacs-buyer-vet-copy-'));
  t.after(() => rmSync(copy, { recursive: true, force: true }));
  cpSync(dir, copy, { recursive: true });

  const buyer = startBuyer(dir), killed = buyer.row();
  assert.equal(stageOf(killed), 'body');
  assert.equal(buyer.kept(), killed.operationId);
  assert.deepEqual(await buyer.own.decide(questionOf(LEI_ASKED)), { ok: false, refusal: 'other-evaluation' });
  assert.deepEqual(buyer.row(), killed);
  const finished = await buyer.finish();
  assert.deepEqual(finished.body, killed.body);
  assert.deepEqual(await buyer.finish(), finished);
  assert.equal(buyer.portCalls, 1);
  const asked = linesOf(askedFile(dir));
  assert.equal(asked.length, 2);
  assert.deepEqual(asked[1], asked[0]);
  assert.deepEqual(linesOf(chainFile(dir)).map(({ record }) => record), [signedRecord(finished)]);
  buyer.stop();

  const changed = startBuyer(copy), body = { ...killed.body, generatedAt: 1 };
  changed.db.prepare('UPDATE directed_vet_rows SET value = ?').run(JSON.stringify({ ...killed, body, operationId: idOf(body) }));
  await assert.rejects(changed.own.decide(questionOf()), CHANGED);
  await assert.rejects(changed.finish(), CHANGED);
  assert.equal(linesOf(askedFile(copy)).length, 1);
  assert.deepEqual(linesOf(chainFile(copy)), []);
  changed.stop();
});

for (const [result, places] of [
  ['pass', ['deciding', 'body', 'wallet', 'signature', 'writing', 'sent', 'receipt']],
  ['fail', ['wallet', 'signature', 'writing', 'sent', 'receipt']],
]) {
  test(`a buyer process killed after each step in turn leaves one record, one text to sign and one write: ${result}`, async (t) => {
    const dir = createPurchase(t);
    if (result === 'fail') putFailure(dir);
    // What stands on the disk after each kill: the saved stage, the questions to the wallet, the writes.
    const expected = { deciding: ['nothing', 0, 0], body: ['body', 0, 0], wallet: ['body', 1, 0], signature: ['signature', 2, 0],
      writing: ['writing', 2, 0], sent: ['writing', 2, 1], receipt: ['receipt', 2, 1] };
    let body, signature, buyer = startBuyer(dir);
    const look = (place) => {
      const row = buyer.row(), asked = linesOf(askedFile(dir));
      if (place) assert.deepEqual([stageOf(row), asked.length, linesOf(chainFile(dir)).length], expected[place], place);
      assert.equal(buyer.kept(), row?.operationId ?? null, 'the row and its kept id are there together');
      if (row !== null) assert.deepEqual(row.body, body ??= row.body, 'one body');
      if (row?.signature) assert.deepEqual(row.signature, signature ??= row.signature, 'one saved signature');
      assert.ok(asked.every(({ operationId, text }) => operationId === row.operationId && text === asked[0].text), 'one text to sign');
      return row;
    };
    if (result === 'fail') look();
    buyer.stop();
    for (const place of places) {
      await killedAt(dir, place, result);
      buyer = startBuyer(dir);
      look(place);
      buyer.stop();
    }
    buyer = startBuyer(dir);
    const finished = await buyer.finish();
    assert.deepEqual(look('receipt'), finished);
    assert.equal(finished.body.overallDecision, result);
    assert.equal(buyer.portCalls, 0);
    assert.deepEqual(linesOf(chainFile(dir)).map(({ record }) => record), [signedRecord(finished)]);
    buyer.stop();
  });
}

test('a lost answer of the wallet or of the writer leads to the same text and to no second write', async (t) => {
  const dir = createPurchase(t), lost = () => { throw new Error('the answer was lost'); };
  const run = async (hooks, check) => {
    const buyer = startBuyer(dir, PARTIES, hooks);
    try { return await check(buyer); } finally { buyer.stop(); }
  };
  const { row } = await run({}, (buyer) => buyer.own.decide(questionOf()));
  await run({ answer: lost }, async (buyer) => {
    await assert.rejects(buyer.finish(), /answer was lost/);
    assert.deepEqual(buyer.row(), row);
  });
  const signed = await run({ receipt: lost }, async (buyer) => {
    await assert.rejects(buyer.finish(), /answer was lost/);
    return buyer.row();
  });
  assert.equal(stageOf(signed), 'writing');
  assert.deepEqual(await run({ receipt: () => null }, (buyer) => buyer.finish()), signed);
  const finished = await run({}, (buyer) => buyer.finish());
  assert.deepEqual({ ...finished, receipt: null }, signed);
  assert.deepEqual(finished.body, row.body);
  const asked = linesOf(askedFile(dir));
  assert.equal(asked.length, 2);
  assert.deepEqual(asked[1], asked[0]);
  assert.deepEqual(linesOf(chainFile(dir)).map(({ record }) => record), [signedRecord(finished)]);
});

for (const [what, damage] of [
  ['the body alone changed', (row) => ({ ...row, body: { ...row.body, generatedAt: 1 } })],
  ["the body and the row's operation id changed together", (row) => {
    const body = { ...row.body, generatedAt: 1 };
    return { ...row, body, operationId: idOf(body) };
  }],
  ['the body taken out', (row) => ({ ...row, body: undefined })],
  ['the whole row taken out', () => null],
]) {
  test(`a saved record that is missing or was changed is never signed and never replaced: ${what}`, async (t) => {
    const dir = createPurchase(t);
    let buyer = startBuyer(dir, PARTIES, { answer: () => { throw new Error('the answer was lost'); } });
    const { row } = await buyer.own.decide(questionOf());
    await assert.rejects(buyer.finish(), /answer was lost/);
    const next = damage(row);
    if (next === null) buyer.db.exec('DELETE FROM directed_vet_rows');
    else buyer.db.prepare('UPDATE directed_vet_rows SET value = ?').run(JSON.stringify(next));
    const found = buyer.row();
    buyer.stop();
    buyer = startBuyer(dir);
    await assert.rejects(buyer.own.decide(questionOf()), CHANGED);
    await assert.rejects(buyer.finish(), CHANGED);
    assert.deepEqual(buyer.row(), found);
    assert.equal(buyer.kept(), row.operationId);
    assert.equal(linesOf(askedFile(dir)).length, 1);
    assert.deepEqual(linesOf(chainFile(dir)), []);
    buyer.stop();
  });
}

test('a purchase that is missing is never read as one without a record', async (t) => {
  const buyer = startBuyer(createPurchase(t));
  buyer.db.exec('DELETE FROM operations');
  await assert.rejects(buyer.own.decide(questionOf()), { code: 'not_found' });
  await assert.rejects(buyer.finish(), { code: 'not_found' });
  assert.equal(buyer.row(), null);
  buyer.stop();
});

test('a purchase that has closed or holds an id already takes no second one', (t) => {
  const buyer = startBuyer(createPurchase(t)), mark = directedVetMark(buyer.db);
  mark.keep(JOB, 'TEST-first');
  assert.throws(() => mark.keep(JOB, 'TEST-second'), { code: 'invalid_state' });
  assert.equal(mark.read(JOB), 'TEST-first');
  buyer.stop();
  const ended = startBuyer(createPurchase(t));
  ended.close();
  assert.throws(() => directedVetMark(ended.db).keep(JOB, 'TEST-first'), { code: 'invalid_state' });
  assert.equal(ended.kept(), null);
  ended.stop();
});

test("the buyer's record and its operation id in the purchase are saved together or not at all", async (t) => {
  const buyer = startBuyer(createPurchase(t));
  buyer.db.exec("CREATE TRIGGER test_stop AFTER INSERT ON directed_vet_rows BEGIN SELECT RAISE(FAIL, 'stopped'); END");
  await assert.rejects(buyer.own.decide(questionOf()), /stopped/);
  assert.deepEqual([buyer.row(), buyer.kept()], [null, null]);
  buyer.db.exec('DROP TRIGGER test_stop');
  const { row } = await buyer.own.decide(questionOf());
  assert.deepEqual([buyer.row(), buyer.kept()], [row, row.operationId]);
  buyer.stop();
});

test('two checks at once keep the first body and one operation id', async (t) => {
  const dir = createPurchase(t), one = startBuyer(dir), two = startBuyer(dir);
  const [first, second] = await Promise.all([one.own.decide(questionOf()), two.own.decide(questionOf())]);
  assert.deepEqual(second, first);
  assert.equal(two.kept(), first.row.operationId);
  assert.deepEqual(await two.own.decide(questionOf(LEI_ASKED)), { ok: false, refusal: 'other-evaluation' });
  assert.deepEqual(one.row(), first.row);
  one.stop();
  two.stop();
});

test('a pass of a purchase that has closed is neither signed nor offered', async (t) => {
  const dir = createPurchase(t), buyer = startBuyer(dir);
  const { row } = await buyer.own.decide(questionOf());
  assert.equal((await buyer.own.unsigned()).length, 1);
  buyer.close();
  await assert.rejects(buyer.finish(), { code: 'invalid_state', message: 'the purchase is not open' });
  assert.deepEqual(await buyer.own.unsigned(), []);
  assert.deepEqual(buyer.row(), row);
  assert.deepEqual(linesOf(askedFile(dir)), []);
  buyer.stop();
});

test('the buyer writes no record once the seller is off the own list', async (t) => {
  const dir = createPurchase(t);
  const buyer = startBuyer(dir, PARTIES, { saved: (stage, { say }) => { if (stage === 'signature') say('ADMISSION-NOT-LISTED'); } });
  await buyer.own.decide(questionOf());
  await assert.rejects(buyer.finish(), { code: 'ADMISSION-NOT-LISTED' });
  assert.equal(stageOf(buyer.row()), 'signature');
  assert.equal(linesOf(askedFile(dir)).length, 1);
  assert.deepEqual(linesOf(chainFile(dir)), []);
  buyer.stop();
});

test("the buyer's wallet is not asked to sign once the seller is off the own list", async (t) => {
  const dir = createPurchase(t), buyer = startBuyer(dir);
  const { row } = await buyer.own.decide(questionOf());
  buyer.say('ADMISSION-NOT-LISTED');
  await assert.rejects(buyer.finish(), { code: 'ADMISSION-NOT-LISTED' });
  assert.deepEqual(buyer.row(), row);
  assert.deepEqual(linesOf(askedFile(dir)), []);
  buyer.stop();
});

test('without a saved admission the buyer decides nothing', async (t) => {
  const dir = createPurchase(t), buyer = startBuyer(dir);
  buyer.db.exec('DELETE FROM test_own_list');
  await assert.rejects(buyer.own.decide(questionOf()), { code: 'ADMISSION-MISSING' });
  assert.deepEqual([buyer.row(), buyer.kept()], [null, null]);
  assert.deepEqual(linesOf(askedFile(dir)), []);
  buyer.stop();
});

for (const word of [...LIST_WORDS, 'broken']) {
  test(`each answer of the own list passes on unchanged, and none of them signs or writes: ${word}`, async (t) => {
    const refused = word === 'broken' ? { code: 'ERR_SQLITE_ERROR', message: /test_table_that_is_gone/ } : { name: 'OperationError', code: word };
    for (const from of ['body', 'signature']) {
      const dir = createPurchase(t);
      const buyer = startBuyer(dir, PARTIES, { saved: (stage, { say }) => { if (stage === from) say(word); } });
      const { row } = await buyer.own.decide(questionOf());
      await assert.rejects(buyer.finish(), refused);
      await assert.rejects(buyer.finish(), refused);
      assert.equal(stageOf(buyer.row()), from);
      assert.deepEqual(buyer.row().body, row.body);
      assert.equal(linesOf(askedFile(dir)).length, from === 'body' ? 0 : 1);
      assert.deepEqual(linesOf(chainFile(dir)), []);
      buyer.stop();
    }
  });
}

for (const [what, answer] of [
  ['false', () => false], ['true', () => true], ['null', () => null], ['a refusal', () => ({ ok: false })],
  ['a word', () => ({ status: 'ended' })], ['a promise', async () => {}], ['a promise that says no', async () => { throw new Error('no'); }],
]) {
  for (const [port, yes] of Object.entries({ purchaseOpen, admitted })) {
    test(`only an answer of nothing is a yes, at each step: ${port} answers ${what}`, async (t) => {
      const refused = port === 'admitted' && what.startsWith('a promise') ? { code: 'purchase_store_async_result' }
        : { name: 'TypeError', message: 'purchaseOpen and admitted say yes by returning nothing, and no by throwing' };
      for (const from of ['nothing', 'body', 'signature']) {
        const dir = createPurchase(t);
        let stage = 'nothing';
        const buyer = startBuyer(dir, PARTIES, { saved: (reached) => { stage = reached; },
          ports: { [port]: (...asked) => stage === from ? answer() : yes(...asked) } });
        await assert.rejects(async () => { await buyer.own.decide(questionOf()); await buyer.finish(); }, refused);
        // A rejection that nobody took would be reported by now.
        await new Promise(setImmediate);
        const after = startBuyer(dir);
        assert.equal(stageOf(after.row()), from);
        assert.equal(linesOf(askedFile(dir)).length, from === 'signature' ? 1 : 0);
        assert.deepEqual(linesOf(chainFile(dir)), []);
        after.stop();
        // The package closes the connection itself when an answer inside its transaction is a promise.
        if (buyer.db.isOpen) buyer.stop();
      }
    });
  }
}

test("the buyer takes no transaction but the package's own", () => {
  const store = createSqlitePurchaseStore(), parts = { createOwnRecord, db: null, purchaseOpen, admitted, sign() {}, write() {}, signatures: {}, now: Date.now };
  assert.throws(() => createBuyerDirectedVet({ ...parts, store: { ...store, transaction: (db, run) => run() } }), { code: 'client_not_wired' });
});

test('no buyer is made without its own list, its store, its signer or its writer', () => {
  const parts = { createOwnRecord, db: null, store: createSqlitePurchaseStore(), purchaseOpen, admitted, sign() {}, write() {}, signatures: {}, now: Date.now };
  assert.equal(typeof createBuyerDirectedVet(parts).decide, 'function');
  for (const part of ['admitted', 'store', 'sign', 'write']) {
    assert.throws(() => createBuyerDirectedVet({ ...parts, [part]: undefined }), TypeError, part);
  }
});

test('a failure that the buyer found is signed and written after a restart, only after a press', async (t) => {
  const dir = createPurchase(t);
  putFailure(dir);
  let buyer = startBuyer(dir);
  assert.deepEqual(await buyer.own.unsigned(), [{ evaluator: PARTIES.buyer, jobId: JOB }]);
  assert.deepEqual(linesOf(askedFile(dir)), []);
  const finished = await buyer.finish();
  assert.deepEqual([finished.body.overallDecision, finished.signature.signer, stageOf(finished)], ['fail', PARTIES.buyer, 'receipt']);
  buyer.stop();
  buyer = startBuyer(dir);
  assert.deepEqual(await buyer.own.unsigned(), []);
  assert.deepEqual(await buyer.finish(), finished);
  assert.equal(linesOf(askedFile(dir)).length, 1);
  assert.deepEqual(linesOf(chainFile(dir)).map(({ record }) => record), [signedRecord(finished)]);
  assert.equal(buyer.status(), 'cancelled');
  buyer.stop();
});

const NETWORK_FIRST = 'before another network is added, what is written must depend on the network';
const EVERY_RESULT = ['pass', 'fail', 'indeterminate', 'error'];
test("results that aren't a pass are written while both kits run on the test network only", () => {
  assert.deepEqual(EVERY_RESULT.map(isWritten), [true, true, true, true]);
  assert.deepEqual([PURCHASE_ADMISSION, KIT_OPERATION_GUARD], ['testnet-tp1', 'testnet-tp1'], NETWORK_FIRST);
});
test("results that aren't a pass are written while the approved chain is the test network's", () => {
  assert.deepEqual(EVERY_RESULT.map(isWritten), [true, true, true, true]);
  assert.equal(TP1_APPROVED_CHAIN_IDENTITY, 'd59b54c2f70305e03d3a7e4d469f38295ffe4e4a62cb59b9f887057d0e5ca4bc', NETWORK_FIRST);
});

test('a weaker reading does not take a saved receipt away', async (t) => {
  const dir = createPurchase(t);
  let buyer = startBuyer(dir);
  await buyer.own.decide(questionOf());
  const finished = await buyer.finish();
  assert.equal(stageOf(finished), 'receipt');
  buyer.stop();
  buyer = startBuyer(dir, PARTIES, { receipt: () => null });
  assert.deepEqual(await buyer.finish(), finished);
  assert.deepEqual(buyer.row(), finished);
  buyer.stop();
});

test("the purchase database holds the bundle's hash and never its nonce", async (t) => {
  const dir = createPurchase(t), buyer = startBuyer(dir), question = questionOf();
  await buyer.own.decide(question);
  await buyer.finish();
  const holds = (text) => readdirSync(dir).some((name) => readFileSync(join(dir, name)).includes(text));
  for (const when of ['with its log', 'after it was closed']) {
    assert.equal(holds(identityBundleHash(question.presented.bundle)), true, when);
    assert.equal(holds(NONCE), false, when);
    if (when === 'with its log') buyer.stop();
  }
});
