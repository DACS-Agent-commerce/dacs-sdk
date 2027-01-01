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
import { runInNewContext } from 'node:vm';
import { createOwnRecord, isWritten, signedRecord, vetKey } from '../../../dist/agent/directedVet/ownRecord.js';
import { pinSessionRecipeRegistrySnapshot, recoverSessionRecipeRegistrySnapshot } from '../../../dist/agent/durableRecipePin.js';
import { createInMemoryFencedSessionStore } from '../../../dist/agent/fencedSessionStore.js';
import { createFsFencedSessionStore } from '../../../dist/agent/fencedSessionStoreFs.js';
import { signComponentArtifact } from '../../../dist/artifacts/signatures.js';
import { signedBytes } from '../../../dist/crypto/signedBytes.js';
import { authenticateInCodeRecipeSnapshot } from '../../../dist/registry/inCodeRecipe.js';
import { partyVetCompositeAddress } from '../../../dist/agent/partyVetPlan.js';
import { keepCopy, otherSide } from '../../../dist/agent/directedVet/recordCopies.js';
import { canonicalize, contentHash, sha256Hex } from '../../../dist/canonical/index.js';
import { ed25519Sign, ed25519Verify, publicKeyFromRaw, rawPublicKey } from '../../../dist/crypto/ed25519.js';
import { identityBundleHash } from '../../../dist/identity/bundle.js';
import { evaluationDigest, expectedEvaluations } from '../../../dist/identity/presentationContract.js';
import { TP1_APPROVED_CHAIN_IDENTITY } from '../../../dist/wire/node-endpoint.js';
import { KIT_OPERATION_GUARD } from '../../dacs-seller/src/kit-operation-guard.mjs';
import { OperationError } from '../src/client-errors.mjs';
import { createBuyerDirectedVet, directedVetMark, directedVetRows } from '../src/dacs/buyer-directed-vet.mjs';
import { PURCHASE_ADMISSION } from '../src/dacs/purchase-admission-state.mjs';
import { TWO_SIDED_PURCHASE_SCHEMA as PURCHASE_STATE_SCHEMA } from '../src/purchase-state-schema.mjs';
import { createSqlitePurchaseStore } from '../src/seams/purchase-store-not-wired.mjs';
import { inTransaction } from './helpers/sqlite-engine-floor.mjs';

const AGENT = 'did:demos:agent:', JOB = '01K0000000000000000000000A', NONCE = 'c1'.repeat(32);
const DID_PRESENT = { requirementVersion: '1', required: [{ scheme: 'did', verificationRequired: false }], primaryClaimSelector: 'did' };
const WITH_ACCOUNT = { ...DID_PRESENT, required: [...DID_PRESENT.required, { scheme: 'cci-web2', verificationRequired: false }] };
const NOTHING_ASKED = { requirementVersion: '1', required: [] };
const LEI_ASKED = { requirementVersion: '1', required: [{ scheme: 'lei', verificationRequired: true }] };
const CHANGED = { code: 'vet.record_changed', message: 'the saved Vet record is missing or was changed' };
const LIST_WORDS = ['ADMISSION-NOT-LISTED', 'ADMISSION-LISTED-TWICE', 'ADMISSION-OTHER-VERSION', 'ADMISSION-LIST-UNREADABLE',
  'ADMISSION-MISSING', 'ADMISSION-OTHER-SESSION', 'ADMISSION-OTHER-PARTY'];

const claimOf = (key) => AGENT + Buffer.from(rawPublicKey(createPublicKey(key))).toString('hex');
const partiesOf = (key, seller) => ({ key, buyer: claimOf(key), seller });
const PARTIES = partiesOf(generateKeyPairSync('ed25519').privateKey, claimOf(generateKeyPairSync('ed25519').privateKey));

const CHILD = 'buyer-process';

async function signedList() {
  const { privateKey } = generateKeyPairSync('ed25519'), signer = claimOf(privateKey);
  const sign = (bytes) => ed25519Sign(bytes, privateKey);
  const recipe = await signComponentArtifact({
    recipeVersion: 1, scheme: 'did', defaultMethod: { kind: 'self-signed' }, defaultMaxAgeSec: 3600,
    parserRules: { format: 'raw', matcher: 'present' }, retryClass: 'permanent', availability: 'live',
    governance: { proposedBy: signer, acceptedAt: 1, anchoring: 'in-code' },
  }, 'dacs-recipe:v1:', { algorithm: 'ed25519', signer, sign });
  const entries = [recipe], bytes = signedBytes('dacs-x-recipe-list:v1:', contentHash({ entries }));
  const signature = { algorithm: 'ed25519', signer, value: Buffer.from(sign(bytes)).toString('base64url') };
  return { list: { entries, signature }, signer };
}

async function registryFor(store, { list, signer }, recovering = false) {
  const inCode = await authenticateInCodeRecipeSnapshot({
    list, signerKey: { signer, publicKey: Uint8Array.from(Buffer.from(signer.slice(AGENT.length), 'hex')) },
    verify: (bytes, signature, key) => ed25519Verify(bytes, signature, publicKeyFromRaw(key)),
  });
  const loaded = await store.load(JOB);
  const scope = { store, jobId: JOB, sessionStartHash: sha256Hex(JOB), now: 600_000 };
  if (recovering) {
    assert.equal(loaded.status, 'ok');
    assert.equal(loaded.record.checkpoints.length, 1);
    return recoverSessionRecipeRegistrySnapshot({ ...scope, leaseToken: loaded.record.lease, currentSnapshot: inCode });
  }
  assert.equal(loaded.status, 'missing');
  await store.create({ jobId: JOB, now: 0 });
  const granted = await store.acquireLease({ jobId: JOB, owner: 'buyer', ttlMs: 1_000_000, now: 0 });
  assert.equal(granted.ok, true);
  return pinSessionRecipeRegistrySnapshot({ ...scope, leaseToken: granted.lease, inCode });
}

const authority = process.argv[2] === CHILD ? null : await signedList();
const sessionRegistry = authority && await registryFor(createInMemoryFencedSessionStore(), authority);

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
  const row = db.prepare('SELECT status, withdrawn_at FROM operations WHERE job_id = ?').get(jobId);
  if (row?.status !== 'agreement_pending' || row.withdrawn_at !== null) throw new OperationError('invalid_state', 'the purchase is not open');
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
  state: 'finalized', observationDisposition: 'established', observedAt: 1, blockRef: { id: 'block' },
  evidence: { kind: 'local-only', value: 'b'.repeat(64) } });
const stageOf = (row) => row === null ? 'nothing' : row.receipt ? 'receipt' : row.writing ? 'writing' : row.signature ? 'signature' : 'body';

/**
 * Starts the buyer's program on the saved purchase. Only its files outlive it. `hooks`: `deciding` runs inside the first
 * transaction, `saved` after each saving step, `signed` when the wallet has signed, `sent` when the chain holds the write;
 * `answer` and `receipt` change what the wallet and the writer answer; `ports` replace those of this file.
 */
function startBuyer(dir, parties = PARTIES, hooks = {}) {
  const db = openDatabase(dir), store = createSqlitePurchaseStore(), key = vetKey(parties.buyer, JOB);
  const row = () => directedVetRows(db, store).read(key);
  let previous = row();
  async function recover({ logicalAddress, record, lastCheck }) {
    const earlier = linesOf(chainFile(dir)).find((entry) => entry.logicalAddress === logicalAddress);
    if (earlier === undefined) { lastCheck(); append(chainFile(dir), { logicalAddress, record }); }
    hooks.sent?.();
    return (hooks.receipt ?? ((same) => same))(receiptOf(logicalAddress, earlier?.record ?? record, parties.buyer));
  }
  // Every saving step goes through `rows.update`, which answers after its commit.
  const watched = (direction, ports) => createOwnRecord(direction, { ...ports, recover, rows: { ...ports.rows, update(...asked) {
    const result = ports.rows.update(...asked);
    if (stageOf(previous) !== stageOf(result) || previous?.receipt?.contentHash !== result?.receipt?.contentHash) {
      previous = result;
      hooks.committed?.();
      hooks.saved?.(stageOf(result), buyer);
    }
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
    async write(request) {
      assert.equal(linesOf(chainFile(dir)).some(entry => entry.logicalAddress === request.logicalAddress), false);
      return recover(request);
    },
    signatures: { resolvePublicKey: ({ signer }) => publicKeyFromRaw(Buffer.from(signer.slice(AGENT.length), 'hex')),
      verify: ({ signedBytes, signature, publicKey }) => ed25519Verify(signedBytes, Buffer.from(signature.value, 'base64url'), publicKey) },
    // Never the same twice, also in another process, so a body that is made again is another body.
    now() { hooks.deciding?.(); return Number(process.hrtime.bigint() / 1000n); },
  });
  return buyer;
}

function questionOf(requirement = DID_PRESENT, { buyer, seller } = PARTIES, registry = sessionRegistry) {
  const session = { job: JOB, parties: { buyer, seller } };
  // The seller's own requirement is always another one, so using it shows.
  const requirements = { buyerAboutSeller: requirement, sellerAboutBuyer: requirement === NOTHING_ASKED ? LEI_ASKED : NOTHING_ASKED };
  const expected = expectedEvaluations(session, requirements);
  const refs = requirement === WITH_ACCOUNT ? [seller, 'cci-web2:github:example'] : [seller];
  return { session, requirements, registry, presented: { for: expected.evaluations.buyerAboutSeller, challenge: 'd'.repeat(64), bundle: {
    bundleVersion: '1', presentedBy: seller, presentedAt: 500_000, sessionNonce: NONCE, claims: refs.map((ref) => ({ ref })),
    presentation: { kind: 'per-claim', signatures: refs.map((ref) => ({ ref, signature: 'A'.repeat(86) })) } } } };
}
const idOf = (body) => `vet-signature-${sha256Hex(`dacs-composite:v1:${contentHash(body)}`)}`;
/** The stored version 1 fields, assembled independently of decide and finish. */
function putDecision(dir, overallDecision, stage = 'body') {
  const { presented } = questionOf(overallDecision === 'pass' ? NOTHING_ASKED : LEI_ASKED), db = openDatabase(dir);
  const body = { recordVersion: '1', jobId: JOB, evaluatedParty: PARTIES.seller, bundleHash: identityBundleHash(presented.bundle),
    requirementHash: presented.for.requirement, freshness: [], supplementary: [], dealSpecific: [], overallDecision, generatedAt: 700_000 };
  const row = { evaluator: PARTIES.buyer, evaluation: evaluationDigest(presented.for), body, operationId: idOf(body),
    signature: null, writing: stage === 'writing' || stage === 'receipt', receipt: null };
  if (stage !== 'body') {
    const text = 'dacs-composite:v1:' + contentHash(body);
    append(askedFile(dir), { operationId: row.operationId, text });
    row.signature = { algorithm: 'ed25519', signer: row.evaluator,
      value: Buffer.from(ed25519Sign(Buffer.from(text), PARTIES.key)).toString('base64url') };
  }
  if (stage === 'receipt') {
    const logicalAddress = partyVetCompositeAddress(JOB, PARTIES.seller), record = { ...body, signature: row.signature };
    append(chainFile(dir), { logicalAddress, record });
    row.receipt = receiptOf(logicalAddress, record, row.evaluator);
  }
  db.prepare('INSERT INTO directed_vet_rows VALUES (?, ?)').run(vetKey(PARTIES.buyer, JOB), JSON.stringify(row));
  directedVetMark(db).keep(JOB, idOf(body));
  if (overallDecision !== 'pass') db.prepare("UPDATE operations SET status = 'cancelled' WHERE job_id = ?").run(JOB);
  db.close();
  return row;
}

/** The process that is killed: it decides and finishes, and stands still at `place` until it is killed. */
async function buyerProcess(dir, place, result) {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  const { key, seller, recipes, recovering } = JSON.parse(input), parties = partiesOf(createPrivateKey({ key, format: 'jwk' }), seller);
  const at = (reached) => {
    if (reached !== place) return;
    writeSync(1, 'standing\n');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  };
  if (place === 'cleared' || place === 'replaced') {
    const buyer = startBuyer(dir, parties, { committed: () => at(place), receipt: receipt => place === 'cleared' ? null : receipt });
    await buyer.finish();
    return;
  }
  const legacy = place === 'finished';
  const registry = legacy ? undefined : await registryFor(await createFsFencedSessionStore({ dir: join(dir, 'session') }), recipes, recovering);
  at('registry');
  const buyer = startBuyer(dir, parties, { deciding: () => at('deciding'), saved: at, signed: () => at('wallet'), sent: () => at('sent'),
    receipt: result === 'no-receipt' ? () => null : undefined });
  const requirement = result === 'pass' || result === 'no-receipt' ? (legacy ? NOTHING_ASKED : WITH_ACCOUNT) : LEI_ASKED;
  const answer = await buyer.own.decide(questionOf(requirement, parties, registry));
  assert.equal(answer.ok, true);
  if (!legacy && result === 'fail' && buyer.status() !== 'cancelled') buyer.close();
  at('closed');
  await buyer.finish();
  at('finished');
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
    child.stdin.end(JSON.stringify({ key: PARTIES.key.export({ format: 'jwk' }), seller: PARTIES.seller,
      recipes: authority, recovering: existsSync(join(dir, 'session')) }));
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
  ['pass', ['registry', 'deciding', 'body', 'wallet', 'signature', 'writing', 'sent', 'receipt']],
  ['fail', ['registry', 'deciding', 'body', 'closed', 'wallet', 'signature', 'writing', 'sent', 'receipt']],
]) {
  test(`a buyer process killed after each step in turn leaves one record, one text to sign and one write: ${result}`, async (t) => {
    const dir = createPurchase(t);
    // What stands on the disk after each kill: the saved stage, the questions to the wallet, the writes.
    const expected = { registry: ['nothing', 0, 0], closed: ['body', 0, 0], deciding: ['nothing', 0, 0], body: ['body', 0, 0], wallet: ['body', 1, 0], signature: ['signature', 2, 0],
      writing: ['writing', 2, 0], sent: ['writing', 2, 1], receipt: ['receipt', 2, 1] };
    let body, signature, buyer = startBuyer(dir);
    const look = (place) => {
      const row = buyer.row(), asked = linesOf(askedFile(dir));
      if (place) assert.deepEqual([stageOf(row), asked.length, linesOf(chainFile(dir)).length], expected[place], place);
      assert.equal(buyer.kept(), row?.operationId ?? null, 'the row and its kept id are there together');
      if (row !== null) {
        assert.deepEqual(row.body, body ??= row.body, 'one body');
        assert.equal(row.registryHash, sessionRegistry.snapshotHash);
        assert.equal(row.presence.sessionRecipeRegistrySnapshotHash, row.registryHash);
        assert.deepEqual([row.freshness, row.dealSpecific], [[], []]);
      }
      if (row?.signature) assert.deepEqual(row.signature, signature ??= row.signature, 'one saved signature');
      assert.ok(asked.every(({ operationId, text }) => operationId === row.operationId && text === asked[0].text), 'one text to sign');
      return row;
    };
    buyer.stop();
    for (const place of places) {
      await killedAt(dir, place, result);
      const store = await createFsFencedSessionStore({ dir: join(dir, 'session') });
      assert.equal((await registryFor(store, authority, true)).snapshotHash, sessionRegistry.snapshotHash);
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

test('two unreadable rows are named on either side of an open record', async (t) => {
  const dir = createPurchase(t);
  putDecision(dir, 'fail');
  const buyer = startBuyer(dir);
  const keys = ['0', 'f'].map((digit) => 'directed-vet/' + digit.repeat(64));
  buyer.db.exec('PRAGMA ignore_check_constraints = ON');
  for (const key of keys) buyer.db.prepare('INSERT INTO directed_vet_rows VALUES (?, ?)').run(key, '{"body":');
  buyer.db.exec('PRAGMA ignore_check_constraints = OFF');
  assert.deepEqual(await buyer.own.unsigned(), [{ evaluator: PARTIES.buyer, jobId: JOB }, ...keys.map((damaged) => ({ damaged }))]);
  buyer.stop();
});

test('an unreadable record leaves a paid purchase awaiting delivery untouched', async (t) => {
  const dir = createPurchase(t);
  const buyer = startBuyer(dir);
  const { row } = await buyer.own.decide(questionOf());
  const cut = JSON.stringify(row).slice(0, -1);
  buyer.db.exec("UPDATE operations SET status = 'settled_verified'; PRAGMA ignore_check_constraints = ON");
  buyer.db.prepare('UPDATE directed_vet_rows SET value = ?').run(cut);
  buyer.db.exec('PRAGMA ignore_check_constraints = OFF');
  const purchase = () => buyer.db.prepare('SELECT * FROM operations').get();
  const paid = purchase();
  await assert.rejects(buyer.own.saved(PARTIES.buyer, JOB), CHANGED);
  await assert.rejects(buyer.own.decide(questionOf()), CHANGED);
  await assert.rejects(buyer.finish(), CHANGED);
  assert.deepEqual(purchase(), paid);
  assert.equal(buyer.db.prepare('SELECT value FROM directed_vet_rows').get().value, cut);
  assert.deepEqual([buyer.portCalls, linesOf(chainFile(dir))], [0, []]);
  buyer.stop();
});

test('a cut record without a kept id stays untouched across a restart', async (t) => {
  const dir = createPurchase(t), key = vetKey(PARTIES.buyer, JOB), cut = '{"body":';
  let buyer = startBuyer(dir);
  buyer.db.exec('PRAGMA ignore_check_constraints = ON');
  buyer.db.prepare('INSERT INTO directed_vet_rows VALUES (?, ?)').run(key, cut);
  buyer.db.exec('PRAGMA ignore_check_constraints = OFF');
  buyer.stop();
  buyer = startBuyer(dir);
  t.after(() => buyer.stop());
  await assert.rejects(buyer.own.decide(questionOf()), CHANGED);
  assert.deepEqual(await buyer.own.unsigned(), [{ damaged: key }]);
  assert.equal(buyer.db.prepare('SELECT value FROM directed_vet_rows WHERE key = ?').get(key).value, cut);
  assert.equal(buyer.kept(), null);
  assert.equal(buyer.portCalls, 0);
});

test('a withdrawn purchase keeps its saved pass unsigned after a restart', async (t) => {
  const dir = createPurchase(t);
  await killedAt(dir, 'body');
  const buyer = startBuyer(dir);
  t.after(() => buyer.stop());
  const before = buyer.row();
  buyer.db.prepare('UPDATE operations SET withdrawn_at = ? WHERE job_id = ?').run('TEST-time', JOB);
  assert.equal(buyer.status(), 'agreement_pending');
  await assert.rejects(buyer.finish(), { code: 'invalid_state' });
  assert.deepEqual(buyer.row(), before);
  assert.deepEqual(linesOf(askedFile(dir)), []);
  assert.deepEqual(linesOf(chainFile(dir)), []);
});

test('a stored null with no kept id still names a damaged record', async (t) => {
  const buyer = startBuyer(createPurchase(t));
  const key = vetKey(PARTIES.buyer, JOB);
  buyer.db.prepare('INSERT INTO directed_vet_rows VALUES (?, ?)').run(key, 'null');
  await assert.rejects(buyer.own.decide(questionOf()), CHANGED);
  assert.deepEqual(await buyer.own.unsigned(), [{ damaged: key }]);
  assert.equal(buyer.kept(), null);
  buyer.stop();
});

test('a truncated record without a kept id stays untouched', async (t) => {
  const buyer = startBuyer(createPurchase(t));
  t.after(buyer.stop);
  const key = vetKey(PARTIES.buyer, JOB);
  buyer.db.exec('PRAGMA ignore_check_constraints = ON');
  buyer.db.prepare('INSERT INTO directed_vet_rows VALUES (?, ?)').run(key, '{');
  buyer.db.exec('PRAGMA ignore_check_constraints = OFF');
  await assert.rejects(buyer.own.decide(questionOf()), CHANGED);
  assert.equal(buyer.db.prepare('SELECT value FROM directed_vet_rows WHERE key = ?').get(key).value, '{');
  assert.equal(buyer.kept(), null);
  assert.equal(buyer.portCalls, 0);
});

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
  ['a promise from another realm', () => runInNewContext("Promise.reject(new Error('no'))")],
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
  putDecision(dir, 'fail');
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
for (const result of EVERY_RESULT) {
  for (const stage of ['body', 'signature', 'writing', 'receipt']) {
    test(`a saved version 1 ${result} at ${stage} finishes once across a process restart`, async (t) => {
      const dir = createPurchase(t);
      const row = putDecision(dir, result, stage);
      assert.equal(stageOf(row), stage);
      await killedAt(dir, 'finished', result);
      const buyer = startBuyer(dir);
      const finished = buyer.row();
      assert.equal(stageOf(finished), 'receipt');
      assert.deepEqual(finished, { ...row, writing: true, signature: row.signature ?? finished.signature, receipt: row.receipt ?? finished.receipt });
      assert.deepEqual(await buyer.finish(), finished);
      assert.deepEqual(await buyer.own.unsigned(), []);
      assert.equal(buyer.kept(), row.operationId);
      assert.equal(buyer.portCalls, 0);
      assert.deepEqual(linesOf(askedFile(dir)), [{ operationId: row.operationId, text: 'dacs-composite:v1:' + contentHash(row.body) }]);
      assert.deepEqual(linesOf(chainFile(dir)), [{ logicalAddress: finished.receipt.logicalAddress, record: signedRecord(finished) }]);
      buyer.stop();
    });
  }
}

test("results that aren't a pass are written while both kits run on the test network only", () => {
  assert.deepEqual(EVERY_RESULT.map(isWritten), [true, true, true, true]);
  assert.deepEqual([PURCHASE_ADMISSION, KIT_OPERATION_GUARD], ['testnet-tp1', 'testnet-tp1'], NETWORK_FIRST);
});
test("results that aren't a pass are written while the approved chain is the test network's", () => {
  assert.deepEqual(EVERY_RESULT.map(isWritten), [true, true, true, true]);
  assert.equal(TP1_APPROVED_CHAIN_IDENTITY, 'd59b54c2f70305e03d3a7e4d469f38295ffe4e4a62cb59b9f887057d0e5ca4bc', NETWORK_FIRST);
});

test('the buyer checks the saved signature before submitting a begun write', async (t) => {
  const dir = createPurchase(t);
  const first = startBuyer(dir, PARTIES, { saved(stage) { if (stage === 'writing') throw new Error('stop'); } });
  await first.own.decide(questionOf());
  await assert.rejects(first.finish(), /stop/);
  const row = first.row();
  const other = { ...row, signature: { ...row.signature, value: 'A'.repeat(86) } };
  first.db.prepare('UPDATE directed_vet_rows SET value = ?').run(JSON.stringify(other));
  first.stop();
  const buyer = startBuyer(dir);
  await assert.rejects(buyer.finish(), { ...CHANGED, category: 'permanent' });
  assert.deepEqual(buyer.row(), other);
  assert.equal(linesOf(askedFile(dir)).length, 1);
  assert.deepEqual(linesOf(chainFile(dir)), []);
  buyer.stop();
});

for (const repair of ['replace', 'clear']) {
  test(`a restart after receipt recovery keeps one signature and one write: ${repair}`, async (t) => {
    const dir = createPurchase(t);
    let buyer = startBuyer(dir);
    await buyer.own.decide(questionOf(WITH_ACCOUNT));
    const finished = await buyer.finish();
    const wrong = { ...finished, receipt: { ...finished.receipt, contentHash: '0'.repeat(64) } };
    buyer.db.prepare('UPDATE directed_vet_rows SET value = ?').run(JSON.stringify(wrong));
    buyer.stop();

    if (repair === 'clear') await killedAt(dir, 'writing', 'no-receipt');
    else await killedAt(dir, 'receipt');
    buyer = startBuyer(dir);
    assert.deepEqual(buyer.row(), repair === 'clear' ? { ...finished, receipt: null } : finished);
    assert.deepEqual(await buyer.finish(), finished);
    assert.equal(linesOf(askedFile(dir)).length, 1);
    assert.deepEqual(linesOf(chainFile(dir)).map(({ record }) => record), [signedRecord(finished)]);
    buyer.stop();
  });
}

for (const place of ['cleared', 'replaced']) {
  test('a restart keeps one write after a mismatched receipt is ' + place, async (t) => {
    const dir = createPurchase(t);
    const row = putDecision(dir, 'pass', 'receipt');
    const db = openDatabase(dir);
    const receipt = { ...row.receipt, contentHash: 'b'.repeat(64) };
    db.prepare('UPDATE directed_vet_rows SET value = ?').run(JSON.stringify({ ...row, receipt }));
    db.close();
    await killedAt(dir, place);
    const buyer = startBuyer(dir);
    t.after(buyer.stop);
    assert.deepEqual(buyer.row(), place === 'cleared' ? { ...row, receipt: null } : row);
    assert.deepEqual(await buyer.finish(), row);
    assert.equal(buyer.kept(), row.operationId);
    assert.equal(buyer.portCalls, 0);
    assert.equal(linesOf(askedFile(dir)).length, 1);
    assert.deepEqual(linesOf(chainFile(dir)), [{ logicalAddress: row.receipt.logicalAddress, record: signedRecord(row) }]);
  });
}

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

test("a genuine record larger than a row of the seller's store has room in the purchase database", async (t) => {
  const dir = createPurchase(t), sellerKey = generateKeyPairSync('ed25519').privateKey;
  const { session, presented } = questionOf(NOTHING_ASKED, partiesOf(PARTIES.key, claimOf(sellerKey)));
  // The direction in which the seller evaluates the buyer.
  const { buyer, seller } = session.parties, bundle = { ...presented.bundle, presentedBy: buyer, claims: [{ ref: buyer }],
    presentation: { kind: 'per-claim', signatures: [{ ref: buyer, signature: 'A'.repeat(86) }] } };
  const { evaluations } = expectedEvaluations(session, { buyerAboutSeller: LEI_ASKED, sellerAboutBuyer: NOTHING_ASKED });
  const evaluation = evaluations.sellerAboutBuyer;
  const question = { evaluation, requirement: NOTHING_ASKED, sessionRecipeRegistrySnapshotHash: null,
    presented: { for: evaluation, challenge: 'd'.repeat(64), bundle } };
  const recordOf = (code) => {
    const body = { recordVersion: '1', jobId: JOB, evaluatedParty: buyer, bundleHash: identityBundleHash(bundle),
      requirementHash: evaluation.requirement, freshness: [], supplementary: [], dealSpecific: [], overallDecision: 'pass',
      warnings: [{ claimRef: buyer, code, retryable: false }], generatedAt: 700_000 };
    const value = ed25519Sign(Buffer.from(`dacs-composite:v1:${contentHash(body)}`, 'utf8'), sellerKey);
    return { ...body, signature: { algorithm: 'ed25519', signer: seller, value: Buffer.from(value).toString('base64url') } };
  };
  // The most that one answer of the seller can bring, and twice what a row of the seller's own store takes.
  const most = 524_288, record = recordOf('n'.repeat(most - canonicalize(recordOf('n')).length + 1));
  assert.equal(Buffer.byteLength(canonicalize(record)), most);
  const notAsked = () => { throw new Error('no listed result is checked here'); };
  const deps = { nowMs: () => 800_000, resolve: notAsked, resolveRecipe: notAsked, isRecipeSignerAuthorized: notAsked,
    isVerifyResultSignerAuthorized: notAsked, verifyAuthorityAttestation: notAsked,
    resolvePublicKey: ({ signer }) => publicKeyFromRaw(Buffer.from(signer.slice(AGENT.length), 'hex')),
    verify: ({ signedBytes, signature, publicKey }) => ed25519Verify(signedBytes, Buffer.from(signature.value, 'base64url'), publicKey) };

  let db = openDatabase(dir);
  assert.equal(await keepCopy(directedVetRows(db, createSqlitePurchaseStore()), record, question, deps), true);
  db.close();
  db = openDatabase(dir);
  const side = await otherSide(directedVetRows(db, createSqlitePurchaseStore()), [], question, deps, async () => null);
  db.close();
  assert.equal(side.state, 'fetched');
  assert.deepEqual(side.copies.map(({ verification, signed, receipt }) => [verification.status, verification.record, signed, receipt]),
    [['valid', record, null, null]]);
});
