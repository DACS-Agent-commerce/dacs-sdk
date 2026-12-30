import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { ARTIFACT_JOURNAL, COMPOSITION_JOURNAL } from './helpers/seller-node-wallet-world.mjs';
import { installFactoryStandIns, sellerAgentCalls } from './helpers/cli-start-factory-stand-ins.mjs';

installFactoryStandIns();
const { purchaseWorld } = await import('./helpers/cli-start-purchase-world.mjs');
const { openDurableWalletJournal } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');
const { nativeWalletLaneKey } = await import('@kynesyslabs/dacs-client/wallet/effect-history');

// Pause before cleanup saves its proof. Change just the evidence
// under test, then let the same host read it again before returning the place.
async function failedStart(t, kind, pause = false, payment = null) {
  const nonce = kind === 'nonce';
  let keys = 0;
  const w = await purchaseWorld(t, {
    config: config => nonce ? config : { ...config, sellerApproval: { mode: 'policy', maxWriteTotalOs: '2999999999' } },
    onInnerSign({ inTransaction }) { if (inTransaction) keys++; },
  });
  w.manual.answer = () => { w.node.nonce++; return true; };
  let running = await w.start();
  const jobId = running.buyer.newJobId();
  if (payment) {
    const agent = await sellerAgentCalls().at(-1).result, original = agent.holdsRecordedPayment;
    t.mock.method(agent, 'holdsRecordedPayment', id => id === jobId ? payment() : original(id));
  }
  const store = work => {
    const db = new Database(join(w.dataDirectory, 'transport', 'transport.sqlite'));
    try { return work(db); } finally { db.close(); }
  };
  store(db => {
    db.exec(`CREATE TABLE test_freed (jobId TEXT);
      CREATE TRIGGER count_freed AFTER UPDATE OF state ON kit_allocations WHEN NEW.state = 'released'
      BEGIN INSERT INTO test_freed VALUES (NEW.jobId); END`);
    if (pause) db.exec(`CREATE TRIGGER stop_proof BEFORE UPDATE ON kit_context_admissions
      WHEN OLD.state = 'compensating' AND NEW.state = 'compensating' AND json_extract(NEW.record, '$.compensation.proof') IS NOT NULL
      BEGIN SELECT RAISE(ABORT, 'TEST pause cleanup'); END`);
  });
  const admit = () => running.buyer.admit(jobId);
  await assert.rejects(admit(), /context request was refused: 503/);
  const { lines } = w.ledger();
  const refusal = lines.find(line => line.policyReason === 'operator-fee-budget');
  const sign = lines.find(line => line.vetAskVersion === 1);
  const end = lines.find(line => line.outcome === 'released' && line.reservationId === sign?.reservationId);
  if (nonce) {
    assert.ok(sign?.attemptId && sign.operationId && sign.reservationId);
    assert.deepEqual([end.attemptId, end.reason], [sign.attemptId, 'wallet-released']);
  } else {
    assert.equal(refusal.decision, 'rejected');
    assert.equal(refusal.attemptId, undefined);
  }
  const check = freed => store(db => {
    const { record } = db.prepare('SELECT record FROM kit_context_admissions WHERE jobId = ?').get(jobId);
    const row = JSON.parse(record);
    const allocation = db.prepare('SELECT state FROM kit_allocations WHERE jobId = ?').get(jobId);
    const { count } = db.prepare('SELECT COUNT(*) AS count FROM test_freed WHERE jobId = ?').get(jobId);
    assert.deepEqual({ keys, signatures: w.signatures.length, confirms: w.node.confirms.length, sends: w.node.broadcasts.length,
      asks: w.manual.asked.length, freed: count }, { keys: 0, signatures: 0, confirms: 0, sends: 0, asks: Number(nonce), freed });
    assert.equal(allocation.state, freed ? 'released' : 'live');
    assert.equal(row.state, freed ? 'aborted' : 'compensating');
    if (freed) assert.deepEqual([row.compensation.proof, row.cleanup.releasePending], ['no-effect', false]);
    return row.vetAddresses.seller;
  });
  const address = check(pause || payment ? 0 : 1);
  const journal = async (file, work) => {
    const handle = openDurableWalletJournal({ path: join(w.dataDirectory, file), mode: 'open' });
    try { return await work(handle); } finally { handle.close(); }
  };
  const close = async () => {
    await running.close();
    const [key, row] = await journal(ARTIFACT_JOURNAL, async handle =>
      (await handle.entries()).find(([, value]) => value.input?.logicalAddress === address));
    assert.deepEqual([row.stage, row.error], nonce ? ['unsigned', 'nonce-lane-changed'] : ['denied', 'user_rejected']);
    assert.deepEqual([row.transaction.signature, row.transaction.hash], [null, '']);
    if (nonce) assert.equal(sign.operationId, key);
    return row.transaction;
  };
  const replay = async () => {
    await close();
    running = await w.start();
    await assert.rejects(admit(), /refused/);
    assert.deepEqual(await running.abortJob(jobId), { code: 'aborted' });
    check(1);
  };
  const save = edited => {
    writeFileSync(join(w.dataDirectory, 'seller-approvals.jsonl'), edited.map(line => JSON.stringify(line)).join('\n') + '\n');
    return w.ledger().rows; // A malformed ledger would also hold the place.
  };
  const limit = async earlierQuestion => {
    const cap = { ...refusal, policyReason: 'write-fee-cap' };
    const decisions = earlierQuestion ? [{ ...refusal, policyReason: 'seller-record-missing' }, cap] : [cap];
    const rows = save(lines.flatMap(line => line === refusal ? decisions : [line]));
    if (earlierQuestion) assert.equal(rows.find(row => row.approvalHash === refusal.approvalHash).openQuestion, true);
    store(db => db.exec('DROP TRIGGER stop_proof'));
    assert.deepEqual(await running.abortJob(jobId), { code: earlierQuestion ? 'compensating' : 'aborted' });
    check(earlierQuestion ? 0 : 1);
    if (!earlierQuestion) return replay();
    await close();
    running = await w.start();
    assert.deepEqual(await running.abortJob(jobId), { code: 'compensating' });
    check(0);
  };
  const held = async (...variants) => {
    for (const [index, edited] of variants.entries()) {
      if (edited) save(edited);
      if (!index) store(db => db.exec('DROP TRIGGER stop_proof'));
      assert.deepEqual(await running.abortJob(jobId), { code: 'compensating' });
      check(0);
    }
    await close();
  };
  const addHistory = async () => {
    const transaction = await close();
    const { network, chainIdentity, from } = transaction.content;
    const lane = nativeWalletLaneKey({ network, chainIdentity }, from);
    const bytes = Buffer.from(JSON.stringify({ ...transaction, signature: { type: 'ed25519', data: 'TEST' } }));
    const artifactHash = createHash('sha256').update(bytes).digest('hex');
    const key = `eb/${encodeURIComponent(lane)}/${artifactHash}/p1/signed`;
    const record = { lane, artifactHash, passId: 'p1', state: 'signed', operationId: sign.operationId, bytes: bytes.toString('base64') };
    await journal(COMPOSITION_JOURNAL, handle => handle.withOwnedOrAcquiredLane(lane, () => handle.appendUnderLock(lane, key, record)));
    running = await w.start();
  };
  return { lines, refusal, sign, end, replay, held, limit, addHistory, check, retry: () => running.abortJob(jobId) };
}

test('an ordinary purchase makes no failed-start payment read and signs and sends its five writes once', async t => {
  const w = await purchaseWorld(t), running = await w.start(), { buyer } = running;
  const agent = await sellerAgentCalls().at(-1).result;
  const recorded = t.mock.method(agent, 'holdsRecordedPayment');
  const { jobId } = await buyer.agree(buyer.newJobId());
  assert.equal(recorded.mock.callCount(), 0);
  assert.equal((await buyer.commit(jobId)).body.status, 'committed');
  assert.equal((await buyer.pay(jobId)).body.status, 'payment-evidenced');
  assert.deepEqual([w.signatures.length, w.node.confirms.length, w.node.broadcasts.length], [5, 5, 5]);
});

test('a first Vet fee refusal cannot end a failed start with a recorded payment', async t => {
  let reads = 0;
  const f = await failedStart(t, 'policy', false, () => { reads++; return true; });
  assert.equal(reads, 1);
  assert.deepEqual(await f.retry(), { code: 'compensating' });
  assert.equal(reads, 2);
  f.check(0);
});

test('a first Vet fee refusal waits for a definite payment answer on each cleanup pass', async t => {
  let answer = () => { throw new Error('payment record unreadable'); };
  const f = await failedStart(t, 'policy', false, () => answer());
  answer = () => null;
  assert.deepEqual(await f.retry(), { code: 'compensating' });
  f.check(0);
  answer = () => false;
  assert.deepEqual(await f.retry(), { code: 'aborted' });
  f.check(1);
  await f.replay();
});

test('a final policy refusal frees the first Vet place once across restart and replay', async t => {
  const f = await failedStart(t, 'policy');
  await f.replay();
});

test('a first Vet fee cap returns one place across restart and replay', async t => {
  const f = await failedStart(t, 'policy', true);
  await f.limit(false);
});

test('a first Vet fee cap after an older question without an attempt keeps the place', async t => {
  const f = await failedStart(t, 'policy', true);
  await f.limit(true);
});

test('a policy refusal with an earlier approval for the address keeps the place', async t => {
  const { lines, refusal, held } = await failedStart(t, 'policy', true);
  const approved = { format: refusal.format, approvalHash: refusal.approvalHash, requestBytes: refusal.requestBytes, decision: 'approved' };
  await held(lines.flatMap(line => line === refusal ? [approved, line] : [line]));
});

test('a question reason without an attempt cannot serve as a final policy refusal', async t => {
  const { lines, refusal, held } = await failedStart(t, 'policy', true);
  await held(lines.map(line => line === refusal ? { ...line, policyReason: 'seller-record-missing' } : line));
});

test('a nonce change after yes with a released unasked reservation frees the place once', async t => {
  const f = await failedStart(t, 'nonce');
  await f.replay();
});

test('a nonce change without the reservation release keeps the place', async t => {
  const { lines, sign, end, held } = await failedStart(t, 'nonce', true);
  // Even the absence of all decisions for the write cannot make the unsigned stage sufficient.
  await held(lines.filter(line => line !== end), lines.filter(line => line.approvalHash !== sign.approvalHash));
});

test('a nonce change with a wallet-asked line keeps the place even after release', async t => {
  const { lines, sign, end, held } = await failedStart(t, 'nonce', true);
  const asked = { format: 'dacs-node2-seller-policy-wallet-asked/v1', approvalHash: sign.approvalHash,
    reservationId: sign.reservationId, recordedAt: sign.recordedAt };
  await held(lines.flatMap(line => line === end ? [asked, line] : [line]));
});

test('a nonce change with a signature in operation history keeps the place', async t => {
  const f = await failedStart(t, 'nonce', true);
  await f.addHistory();
  await f.held(null);
});
