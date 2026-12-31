// A payment whose amount the node gives in no readable form: the seller settles nothing on it, answers that its outcome is unknown
// and keeps a private record for the operator until that order's payment verifies. The host runs over the scripted node.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { nodeTransactionAnswer } from '../../../test/helpers/node-transaction-answer.mjs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';

const { nativePaymentWorld } = await import('./helpers/native-payment-wire-fixture.mjs');
const { assertUnsigned, expiryWorld, SESSION_MS } = await import('./helpers/payment-expiry-world.mjs');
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

// The buyer signs the number in both amount fields. Read the node's text counts and filled edit hash.
function numericPayment(w, p, amount) {
  const txHash = w.node.pay({ from: w.buyerKey.address, to: p.payout.payeeAddress, amountOs: amount });
  w.node.script.transferRead = (hash, record) => hash === txHash && record
    ? nodeTransactionAnswer(record, { status: record.status, blockNumber: record.blockNumber }) : record;
  return txHash;
}

for (const [unit, amount] of [['DEM', 2], ['OS', 2_000_000_000]]) {
  test(`a payment whose send gives a number that names the price in ${unit} settles nothing and stays on the review list after a different payment settles`, async (t) => {
    const w = await nativePaymentWorld(t, { priceDem: '2' }), p = await w.purchase(), txHash = numericPayment(w, p, amount);
    isUnknown(await p.send(txHash, { lapse: false }));
    nothingDone(w, p);
    const [kept] = recordsIn(directoryOf(w));
    assert.deepEqual({ jobId: kept.record.jobId, payments: kept.record.payments.map(({ txHash: hash, code }) => ({ hash, code })) }, { jobId: p.jobId, payments: [{ hash: txHash, code: CODE }] });

    isUnknown(await p.send(txHash));
    assert.deepEqual(recordsIn(directoryOf(w)), [kept], 'a second ask writes nothing');
    await w.restart();
    assert.deepEqual(recordsIn(directoryOf(w)), [kept], 'a restart keeps the record');

    const settled = await p.send(p.pay());
    assert.deepEqual([settled.status, settled.body.status], [200, 'payment-evidenced'], settled.text);
    assert.deepEqual(settlementRows(w), [{ job: p.jobId }]);
    assert.equal(w.evidenceCreates(p), 1);
    assert.deepEqual(recordsIn(directoryOf(w)), [kept], 'a different verified payment leaves the first transfer for review');
  });
}

for (const [title, two] of [
  ['an unreadable transfer leaves the review list when the same transfer is verified', false],
  ['verifying one of two transfers keeps the other on the review list with its code and times across a restart', true],
]) {
  test(title, async (t) => {
    // The send is signed. Make only the first observation unreadable so the retry verifies the original transfer.
    let unreadable = true;
    const w = await nativePaymentWorld(t, { afterPaymentObservation({ observation }) {
      if (!unreadable) return;
      for (const key of Object.keys(observation)) if (key !== 'payer' && key !== 'payee') delete observation[key];
      Object.assign(observation, { status: 'unavailable', code: 'amount-unreadable', reason: 'TEST unreadable amount' });
    } });
    const p = await w.purchase(), txHash = p.pay();
    const records = () => recordsIn(directoryOf(w)).map(({ record }) => record);
    isUnknown(await p.send(txHash, { lapse: false }));
    unreadable = false;
    const first = { txHash, code: CODE, firstSeenAt: w.clock(), lastSeenAt: w.clock() };
    const kept = [];
    if (two) {
      const other = w.node.pay({ from: w.buyerKey.address, to: p.payout.payeeAddress, amountOs: String(BigInt(p.amountOs) + 1n) });
      const answer = await p.send(other);
      const code = 'payment-amount-mismatch';
      assert.deepEqual([answer.status, answer.body.status, answer.body.reason], [200, 'rejected', code], answer.text);
      kept.push({ txHash: other, code, firstSeenAt: w.clock(), lastSeenAt: w.clock() });
    }
    nothingDone(w, p);
    assert.deepEqual(records(), [{ jobId: p.jobId, payments: [first, ...kept] }]);

    const settled = await p.send(txHash);
    assert.deepEqual([settled.status, settled.body.status], [200, 'payment-evidenced'], settled.text);
    assert.deepEqual(settlementRows(w), [{ job: p.jobId }]);
    assert.equal(w.evidenceCreates(p), 1);
    const remaining = two ? [{ jobId: p.jobId, payments: kept }] : [];
    assert.deepEqual(records(), remaining);
    await w.restart();
    assert.deepEqual(records(), remaining);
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
  const lines = stderrLines(t), w = await nativePaymentWorld(t, { priceDem: '2' }), p = await w.purchase(), txHash = numericPayment(w, p, 2);
  writeFileSync(directoryOf(w), 'TEST not a directory');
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
  assert.equal((await p.send(p.pay())).body.status, 'payment-evidenced');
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

test('a transfer that can be this seller\'s money is rejected and stays on the review list, and one to someone else is not listed', async t => {
  const { DELEGATION_MS } = await import('./helpers/native-payment-wire-fixture.mjs');
  const { testWallet } = await import('./helpers/protocol-fixture.mjs');
  const { nativePaymentContent, signedTransaction } = await import('../../../test/helpers/node-transaction-answer.mjs');
  const w = await nativePaymentWorld(t), expected = [];
  const stranger = testWallet(23), from = w.buyerKey.address;
  const transfer = (p, change) => w.node.pay({ from, to: p.payout.payeeAddress, amountOs: p.amountOs, ...change });
  const secondWallet = p => {
    const signed = signedTransaction(nativePaymentContent({ from: stranger.address, to: p.payout.payeeAddress, amount: p.amountOs, nonce: 1, timestamp: w.clock() }),
      message => `0x${stranger.signBytes(Buffer.from(message)).toString('hex')}`);
    w.node.apply(signed);
    return signed.hash;
  };
  const rejected = async (p, txHash, reason, listed = true) => {
    const answer = await p.send(txHash);
    assert.deepEqual([answer.status, answer.body.status, answer.body.reason], [200, 'rejected', reason], answer.text);
    if (listed) expected.push([p.jobId, txHash, reason]);
    const kept = recordsIn(directoryOf(w)).flatMap(({ record }) => record.payments.map(({ txHash: hash, code }) => [record.jobId, hash, code]));
    assert.deepEqual(kept.sort(), [...expected].sort());
  };
  const early = await w.purchase({ commit: false }), earlyTransfer = transfer(early);
  w.advance(5_000);
  assert.equal((await early.commit()).body.status, 'committed');
  await rejected(early, earlyTransfer, 'payment-before-finalized-commitment');
  const p = await w.purchase();
  await rejected(p, transfer(p, { to: stranger.address }), 'demos-transfer-payee-mismatch', false);
  await rejected(p, transfer(p, { amountOs: String(BigInt(p.amountOs) + 1n) }), 'payment-amount-mismatch');
  await rejected(p, secondWallet(p), 'demos-transfer-party-or-identity-mismatch');
  w.advance(DELEGATION_MS + 60_000);
  await rejected(p, transfer(p), 'payment-after-deadline');
  assert.deepEqual(settlementRows(w), []);
});

test('a late report of a transfer included after the session\'s end is refused and stays on the review list', async t => {
  const { seamedSellerHost } = await import('./helpers/delegated-custody-fixture.mjs');
  const { NATIVE_PAYMENT_EVIDENCE } = await import('../src/dacs/native-payment-evidence-consumer.mjs');
  const { T0, DELEGATION_MS } = await import('./helpers/native-payment-wire-fixture.mjs');
  let agent;
  const host = await seamedSellerHost(t, { handlerOptions: (current, options) => { agent = current; return options; } });
  const w = await nativePaymentWorld(t, { startHost: host.startSellerHost }), p = await w.purchase();
  w.advance(DELEGATION_MS + 5_000);
  const txHash = p.pay();
  await assert.rejects(agent.submitLatePayment({ jobId: p.jobId, payerPayingKey: w.buyerKey.claim, txHash, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE,
    includedBefore: T0 + DELEGATION_MS, claimable: () => true }), { code: 'late_payment_after_end' });
  assert.deepEqual(recordsIn(directoryOf(w)).map(({ record }) => [record.jobId, record.payments.map((entry) => [entry.txHash, entry.code])]),
    [[p.jobId, [[txHash, 'late_payment_after_end']]]]);
  nothingDone(w, p);
  // The unpaid check asks for the entry itself, and learns when a full list does not name a transfer.
  for (let index = 1; index < PAYMENTS_PER_ORDER; index++) assert.equal(await agent.keepPaymentToCheck({ jobId: p.jobId, txHash: hashAt(index), code: 'payment-amount-mismatch' }), true);
  assert.equal(await agent.keepPaymentToCheck({ jobId: p.jobId, txHash: hashAt(1), code: 'payment-amount-mismatch' }), true);
  assert.equal(await agent.keepPaymentToCheck({ jobId: p.jobId, txHash: hashAt(99), code: 'payment-amount-mismatch' }), false);
  // An ordinary order keeps its refusal when the full list cannot take the transfer. seller-recovery-guards.test.mjs has the two-sided answer.
  await assert.rejects(agent.submitLatePayment({ jobId: p.jobId, payerPayingKey: w.buyerKey.claim, txHash: p.pay(), nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE,
    includedBefore: T0 + DELEGATION_MS, claimable: () => true }), { code: 'late_payment_after_end', status: 408 });
});

test('a hash-only payment included at activation stays on the review list across a restart', async t => {
  const w = await nativePaymentWorld(t), p = await w.purchase(), txHash = p.pay();
  const activationHeight = w.node.inclusion(txHash).blockNumber;
  w.node.script.networkInfo = { chainId: 7, forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight } } };
  const code = 'demos-hash-only-signature';
  for (const lapse of [false, true]) {
    const answer = await p.send(txHash, { lapse });
    assert.deepEqual([answer.status, answer.body.status, answer.body.reason], [200, 'indeterminate', code]);
    nothingDone(w, p);
    const [{ record }] = recordsIn(directoryOf(w));
    assert.deepEqual([record.jobId, record.payments.map(row => [row.txHash, row.code])], [p.jobId, [[txHash, code]]]);
    if (!lapse) {
      await w.restart();
      assert.deepEqual(recordsIn(directoryOf(w)).map(row => row.record), [record]);
    }
  }
});

function expireForReview(w) {
  const activationHeight = w.native.node.inclusion(w.body.txHash).blockNumber;
  w.native.node.script.networkInfo = { chainId: 7, forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight } } };
  w.advance(SESSION_MS);
}

test('a late hash-only read that times out records no payment', async t => {
  let checked = false;
  const w = await expiryWorld(t, { onAgent(agent) {
    const submit = agent.submitLatePayment;
    agent.submitLatePayment = input => submit({ ...input, claimable: () => { checked = true; return false; } });
  } });
  expireForReview(w);
  const before = w.effects();
  const answer = await w.pay('timed-out');
  assert.equal(checked, true);
  assertUnsigned(answer, 408, 'seller_session_capability_expired', answer.text);
  assert.deepEqual(w.effects(), before);
  assert.deepEqual(recordsIn(directoryOf(w.native)), []);
});

test('a late hash-only report of another order’s settlement leaves both orders unchanged', async t => {
  const w = await expiryWorld(t), other = await w.session();
  for (const route of [DACS_SELLER_HTTP_PATHS.proposals, DACS_SELLER_HTTP_PATHS.commitments]) {
    const sent = await w.command(other, { route, requestId: `TEST-other-${route.split('/').pop()}`, payload: await w.payload(other, route) });
    assert.equal(sent.status, 200, sent.text);
  }
  const paid = await w.pay('first');
  assert.equal(paid.status, 200, paid.text);
  assert.deepEqual(settlementRows(w.native), [{ job: w.s.jobId }]);
  expireForReview(w);
  const before = w.effects();
  const answer = await w.command(other, { route: DACS_SELLER_HTTP_PATHS.payments, requestId: 'TEST-other-payment', payload: { ...w.body, jobId: other.jobId } });
  assertUnsigned(answer, 408, 'seller_session_capability_expired', answer.text);
  assert.deepEqual(settlementRows(w.native), [{ job: w.s.jobId }]);
  assert.deepEqual(w.effects(), before);
  assert.deepEqual(recordsIn(directoryOf(w.native)), []);
});

test('an expired capability leaves a hash-only report unsigned and on the order’s review list', async t => {
  const w = await expiryWorld(t), held = w.holdObservation();
  let observed = false;
  held.reached.then(() => { observed = true; });
  held.release();
  expireForReview(w);
  assert.ok(w.native.clock() >= w.s.delegation.payload.expiresAt);
  const before = [w.effects(), w.counts.delegatedSignatures, w.counts.journalRows, w.native.counts.responseSignatures];
  const answer = await w.pay('review');
  assertUnsigned(answer, 503, 'operation_uncertain', answer.text);
  assert.equal(observed, true);
  assert.deepEqual([w.effects(), w.counts.delegatedSignatures, w.counts.journalRows, w.native.counts.responseSignatures], before);
  assert.deepEqual(settlementRows(w.native), []);
  const [{ record }] = recordsIn(directoryOf(w.native));
  assert.deepEqual([record.jobId, record.payments.map(row => [row.txHash, row.code])], [w.s.jobId, [[w.body.txHash, 'demos-hash-only-signature']]]);
});

test('a late report of an unreadable payment records one payment to check and settles nothing', async (t) => {
  const { seamedSellerHost } = await import('./helpers/delegated-custody-fixture.mjs');
  const { NATIVE_PAYMENT_EVIDENCE } = await import('../src/dacs/native-payment-evidence-consumer.mjs');
  const { T0, DELEGATION_MS } = await import('./helpers/native-payment-wire-fixture.mjs');
  let agent;
  const host = await seamedSellerHost(t, { handlerOptions: (current, options) => { agent = current; return options; } });
  const w = await nativePaymentWorld(t, { priceDem: '2', startHost: host.startSellerHost }), p = await w.purchase(), txHash = numericPayment(w, p, 2);
  w.advance(DELEGATION_MS + 1);
  const input = { jobId: p.jobId, payerPayingKey: w.buyerKey.claim, txHash, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE,
    includedBefore: T0 + DELEGATION_MS, claimable: () => true };
  for (let i = 0; i < 2; i++) await assert.rejects(agent.submitLatePayment(input), { code: 'late_payment_unproven' });
  assert.deepEqual(recordsIn(directoryOf(w)).map(({ record }) => [record.jobId, record.payments.map((entry) => [entry.txHash, entry.code])]),
    [[p.jobId, [[txHash, CODE]]]]);
  nothingDone(w, p);
});

test('a late report of an unreadable payment checks the wait window and other-order claims before recording anything', async (t) => {
  const { seamedSellerHost } = await import('./helpers/delegated-custody-fixture.mjs');
  const { NATIVE_PAYMENT_EVIDENCE } = await import('../src/dacs/native-payment-evidence-consumer.mjs');
  const { T0, DELEGATION_MS } = await import('./helpers/native-payment-wire-fixture.mjs');
  let agent;
  const host = await seamedSellerHost(t, { handlerOptions: (current, options) => { agent = current; return options; } });
  const w = await nativePaymentWorld(t, { priceDem: '2', startHost: host.startSellerHost });
  const first = await w.purchase(), second = await w.purchase(), txHash = first.pay();
  assert.equal((await first.send(txHash)).body.status, 'payment-evidenced');
  const claimed = numericPayment(w, first, 2);
  assert.equal(await w.keepPaymentClaim(first, claimed), true);
  w.advance(DELEGATION_MS + 1);
  const unreadable = numericPayment(w, second, 2);
  const closed = { jobId: second.jobId, payerPayingKey: w.buyerKey.claim, txHash: unreadable, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE,
    includedBefore: T0 + DELEGATION_MS, claimable: () => false };
  await assert.rejects(agent.submitLatePayment(closed), { code: 'late_payment_read_timeout' });
  const other = { jobId: second.jobId, payerPayingKey: w.buyerKey.claim, txHash, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE,
    includedBefore: T0 + DELEGATION_MS, claimable: () => true };
  await assert.rejects(agent.submitLatePayment(other), { code: 'late_payment_other_order' });
  await assert.rejects(agent.submitLatePayment({ ...other, txHash: claimed }), { code: 'late_payment_other_order' });
  assert.deepEqual(recordsIn(directoryOf(w)), []);
});
