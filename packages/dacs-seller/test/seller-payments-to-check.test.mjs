// A payment whose amount the node gives in no readable form: the seller settles nothing on it, answers that its outcome is unknown
// and keeps a private record for the operator until that order's payment verifies. The host runs over the scripted node.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

const { nativePaymentWorld } = await import('./helpers/native-payment-wire-fixture.mjs');
const { PAYMENTS_PER_ORDER, PAYMENTS_TO_CHECK_DIRECTORY, parsePaymentsToCheck, recordPaymentToCheck, removePaymentsToCheck } = await import('../src/dacs/payments-to-check.mjs');
const { DURABLE_SYNC, replaceFile } = await import('../src/devnet-demo/durable-file.mjs');

const JOB = '01J8N4YV7YVYQ4DB7M8T000001', OTHER_JOB = '01J8N4YV7YVYQ4DB7M8T000002';
const HOUR_MS = 3_600_000;
const AT = 1_900_000_000_000;
const CODE = 'demos-amount-unreadable';
const hashAt = (index) => index.toString(16).padStart(64, '0');

/** A directory for records under a private parent that exists. */
function recordsDirectory(t) {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-payments-to-check-')));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  return join(parent, PAYMENTS_TO_CHECK_DIRECTORY);
}
/** Every record in `directory` as the operator's status reads it, with its file's identity. */
const recordsIn = (directory) => (existsSync(directory) ? readdirSync(directory) : []).map((name) => {
  const { ino } = statSync(join(directory, name));
  return { ino, record: parsePaymentsToCheck(readFileSync(join(directory, name)), name) };
});

test('a payment to check is written once, again only an hour later, and removed with its order\'s record', async (t) => {
  const directory = recordsDirectory(t), first = { directory, jobId: JOB, txHash: hashAt(1) };
  await recordPaymentToCheck({ ...first, at: AT });
  const [written] = recordsIn(directory);
  assert.deepEqual(written.record, { jobId: JOB, payments: [{ txHash: hashAt(1), code: CODE, firstSeenAt: AT, lastSeenAt: AT }] });
  assert.deepEqual([statSync(directory).mode & 0o777, statSync(join(directory, readdirSync(directory)[0])).mode & 0o777], [0o700, 0o600]);
  for (const at of [AT, AT + 1, AT + HOUR_MS - 1, AT - HOUR_MS]) await recordPaymentToCheck({ ...first, at });
  assert.deepEqual(recordsIn(directory), [written], 'an ask within the hour, or on a clock set back, writes nothing');
  await recordPaymentToCheck({ ...first, at: AT + HOUR_MS });
  await recordPaymentToCheck({ ...first, txHash: hashAt(2), at: AT + HOUR_MS + 1 });
  assert.deepEqual(recordsIn(directory).map(({ record }) => record), [{ jobId: JOB, payments: [
    { txHash: hashAt(1), code: CODE, firstSeenAt: AT, lastSeenAt: AT + HOUR_MS }, { txHash: hashAt(2), code: CODE, firstSeenAt: AT + HOUR_MS + 1, lastSeenAt: AT + HOUR_MS + 1 }] }]);
  await recordPaymentToCheck({ ...first, jobId: OTHER_JOB, at: AT });
  await removePaymentsToCheck({ directory, jobId: JOB });
  assert.deepEqual(recordsIn(directory).map(({ record }) => record.jobId), [OTHER_JOB]);
  await removePaymentsToCheck({ directory, jobId: JOB });
  await removePaymentsToCheck({ directory: join(directory, 'absent'), jobId: JOB });
});

test('one order\'s record holds at most PAYMENTS_PER_ORDER payments and keeps the first ones', async (t) => {
  const directory = recordsDirectory(t);
  for (let index = 0; index <= PAYMENTS_PER_ORDER; index += 1) await recordPaymentToCheck({ directory, jobId: JOB, txHash: hashAt(index), at: AT + index });
  const [{ record }] = recordsIn(directory);
  assert.deepEqual(record.payments.map(({ txHash }) => txHash), Array.from({ length: PAYMENTS_PER_ORDER }, (_, index) => hashAt(index)));
});

test('a file that is not a valid record is refused and left as it is', async (t) => {
  const directory = recordsDirectory(t);
  await recordPaymentToCheck({ directory, jobId: JOB, txHash: hashAt(1), at: AT });
  const path = join(directory, readdirSync(directory)[0]);
  for (const text of ['{', '{}', 'x'.repeat(100_000)]) {
    writeFileSync(path, text);
    await assert.rejects(recordPaymentToCheck({ directory, jobId: JOB, txHash: hashAt(2), at: AT }), /not a valid record/);
    assert.equal(readFileSync(path, 'utf8'), text);
  }
});

test('replacing a file syncs the new text before it takes the name, and a failed step leaves the old text whole', async (t) => {
  const directory = recordsDirectory(t), path = join(directory, 'record.json'), steps = [];
  mkdirSync(directory, { mode: 0o700 });
  const content = () => (existsSync(path) ? readFileSync(path, 'utf8') : null);
  const sync = { file: async (handle, name) => { steps.push(['file', content()]); await DURABLE_SYNC.file(handle, name); },
    directory: async (name) => { steps.push(['directory', content()]); await DURABLE_SYNC.directory(name); } };
  await replaceFile(path, 'old', sync);
  await replaceFile(path, 'new', sync);
  assert.deepEqual(steps, [['file', null], ['directory', 'old'], ['file', 'old'], ['directory', 'new']]);
  await assert.rejects(replaceFile(path, 'lost', { ...sync, file: async () => { throw new Error('TEST-sync-failed'); } }), /TEST-sync-failed/);
  assert.equal(content(), 'new');
  assert.deepEqual(readdirSync(directory), ['record.json'], 'no temporary file is left');
});

// ---- the host ----

/** From now on the node shows each native transfer with `send` as the amount in its send and `projected` as its content.amount. */
const showAmounts = (w, send, projected) => {
  w.node.script.transferRead = (_hash, record) => {
    if (record?.content.type === 'native') Object.assign(record.content, { amount: projected, data: ['native', { nativeOperation: 'send', args: [record.content.to, send] }] });
    return record;
  };
};
const directoryOf = (w) => join(w.dataDirectory, 'seller', PAYMENTS_TO_CHECK_DIRECTORY);
const settlementRows = (w) => {
  const db = new Database(join(w.dataDirectory, 'seller', 'seller-state.sqlite'), { readonly: true });
  try { return db.prepare('SELECT job FROM seller_settlements').all(); } finally { db.close(); }
};
const nothingDone = (w, p) => assert.deepEqual({ settlements: settlementRows(w), signatures: w.counts.walletSignatures, broadcasts: w.counts.walletBroadcasts,
  evidenceSignatures: w.counts.evidenceSignatures, evidence: w.evidenceCreates(p), deliverables: w.deliverableWrites(p) },
{ settlements: [], signatures: 0, broadcasts: 0, evidenceSignatures: 0, evidence: 0, deliverables: 0 });
const isUnknown = (answer) => assert.deepEqual([answer.status, answer.body.status, answer.body.reason], [200, 'indeterminate', CODE], answer.text);
const stderrLines = (t) => {
  const lines = [], write = process.stderr.write.bind(process.stderr);
  t.mock.method(process.stderr, 'write', (chunk, ...rest) => { if (String(chunk).startsWith('seller-payments: ')) { lines.push(String(chunk)); return true; } return write(chunk, ...rest); });
  return lines;
};

for (const [unit, amount] of [['DEM', 2], ['OS', 2_000_000_000]]) {
  test(`a payment whose send gives a number that names the price in ${unit} settles nothing and is recorded until the same transfer reads with a readable amount`, async (t) => {
    const w = await nativePaymentWorld(t, { priceDem: '2' }), p = await w.purchase(), txHash = p.pay();
    showAmounts(w, amount, amount);
    isUnknown(await p.send(txHash, { lapse: false }));
    nothingDone(w, p);
    const [kept] = recordsIn(directoryOf(w));
    assert.deepEqual({ jobId: kept.record.jobId, payments: kept.record.payments.map(({ txHash: hash, code }) => ({ hash, code })) }, { jobId: p.jobId, payments: [{ hash: txHash, code: CODE }] });

    isUnknown(await p.send(txHash));
    assert.deepEqual(recordsIn(directoryOf(w)), [kept], 'a second ask writes nothing');
    await w.restart();
    assert.deepEqual(recordsIn(directoryOf(w)), [kept], 'a restart keeps the record');

    showAmounts(w, p.amountOs, p.amountOs);
    const settled = await p.send(txHash);
    assert.deepEqual([settled.status, settled.body.status], [200, 'payment-evidenced'], settled.text);
    assert.deepEqual(settlementRows(w), [{ job: p.jobId }]);
    assert.equal(w.evidenceCreates(p), 1);
    assert.deepEqual(recordsIn(directoryOf(w)), [], 'the verified payment removed the record');
  });
}

test('a payment with OS text in its send and a whole number of DEM in content.amount settles once and is not recorded', async (t) => {
  const w = await nativePaymentWorld(t, { priceDem: '2' }), p = await w.purchase(), txHash = p.pay();
  showAmounts(w, p.amountOs, 2);
  for (const options of [{ lapse: false }, {}]) {
    const answer = await p.send(txHash, options);
    assert.deepEqual([answer.status, answer.body.status], [200, 'payment-evidenced'], answer.text);
  }
  assert.deepEqual(settlementRows(w), [{ job: p.jobId }]);
  assert.equal(w.evidenceCreates(p), 1);
  assert.equal(existsSync(directoryOf(w)), false);
});

test('a read of the transfer that fails is answered with its own reason and is not recorded as a payment to check', async (t) => {
  const w = await nativePaymentWorld(t), p = await w.purchase(), txHash = p.pay();
  w.node.script.transferRead = (hash, record) => {
    if (hash === txHash) throw new Error('TEST-node-unreachable');
    return record;
  };
  const answer = await p.send(txHash, { lapse: false });
  assert.equal(answer.body.status, 'indeterminate', answer.text);
  assert.notEqual(answer.body.reason, CODE);
  nothingDone(w, p);
  assert.equal(existsSync(directoryOf(w)), false);
});

test('a record that cannot be saved is reported and changes neither the answer nor the later settlement', async (t) => {
  const lines = stderrLines(t), w = await nativePaymentWorld(t, { priceDem: '2' }), p = await w.purchase(), txHash = p.pay();
  writeFileSync(directoryOf(w), 'TEST not a directory');
  showAmounts(w, 2, 2);
  isUnknown(await p.send(txHash, { lapse: false }));
  nothingDone(w, p);
  assert.deepEqual(lines, [`seller-payments: ${JSON.stringify({ code: 'seller_payment_record_failed', jobId: p.jobId, fsCode: 'ENOTDIR' })}\n`]);
  rmSync(directoryOf(w));
  isUnknown(await p.send(txHash));
  assert.equal(recordsIn(directoryOf(w)).length, 1, 'the next ask saved it');
  // A directory under the record's name can neither be read nor removed as the record.
  const path = join(directoryOf(w), readdirSync(directoryOf(w))[0]);
  rmSync(path);
  mkdirSync(path);
  showAmounts(w, p.amountOs, p.amountOs);
  assert.equal((await p.send(txHash)).body.status, 'payment-evidenced');
  assert.equal(w.evidenceCreates(p), 1);
  assert.equal(lines.length, 2);
  assert.match(lines[1], /"code":"seller_payment_record_failed"/);
});

test('a record left beside a saved checkpoint, as a stop before its removal leaves it, is removed by the next ask and never read as a refusal', async (t) => {
  const w = await nativePaymentWorld(t), p = await w.purchase(), txHash = p.pay();
  // The wallet fails once before it signs, so the checkpoint is saved and the payment is not answered as evidenced yet.
  w.faults.walletSignature = 1;
  assert.notEqual((await p.send(txHash, { lapse: false })).body.status, 'payment-evidenced');
  await recordPaymentToCheck({ directory: directoryOf(w), jobId: p.jobId, txHash, at: AT });
  await w.restart();
  assert.equal(recordsIn(directoryOf(w)).length, 1);
  assert.equal((await p.send(txHash)).body.status, 'payment-evidenced');
  assert.deepEqual(recordsIn(directoryOf(w)), []);
  assert.equal(w.evidenceCreates(p), 1);
});
