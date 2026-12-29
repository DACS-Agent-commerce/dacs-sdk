// What a buyer's retry keeps of a saved refusal of the payment evidence, and when an operator line of the payment has its receipt.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { setTimeout as pause } from 'node:timers/promises';
import DatabaseSync from 'better-sqlite3';
import { DIAGNOSTIC_LINES_WAITING_MAX, writeDiagnosticLine } from '../src/seller-diagnostics.mjs';
import { expiryWorld } from './helpers/payment-expiry-world.mjs';
import { sellerApi } from './helpers/seller-internal-api.mjs';

const review = (code) => Object.assign(new Error('TEST review'), { code });
const waiting = (reason) => Object.assign(new Error('TEST approval required', {
  cause: Object.assign(new Error('TEST wait'), { code: 'approval_refused', reason }) }), { code: 'approval_required' });

// Reads until `read()` is `expected` or a minute has passed, so that a slow host changes no result, and asserts the last value.
async function becomes(read, expected, label) {
  const end = Date.now() + 60_000;
  while (!isDeepStrictEqual(read(), expected) && Date.now() < end) await pause(25);
  assert.deepEqual(read(), expected, label);
}

// A paid world whose approval before the evidence signature refuses with `asked.refusal`, or approves while that is null.
async function askedWorld(t) {
  const asked = { refusal: null, before: null }, open = sellerApi.createPaymentEvidenceWalletJournal, hold = { approval: { release: async () => {} } };
  t.mock.method(sellerApi, 'createPaymentEvidenceWalletJournal', (options) => open({ ...options,
    approveAhead: async () => { asked.before?.(); if (asked.refusal !== null) throw asked.refusal; return hold; }, approveSendAhead: async () => hold }));
  const w = await expiryWorld(t), work = () => w.agent().durableSessionOf(w.s.jobId).nativeEvidenceWork;
  let asks = 0;
  // The attempt's number, the saved refusal and the latest refusal of a retry beside it.
  const saved = () => [work()?.anchorAttempts, work()?.anchorError?.code, work()?.anchorRetryError?.code];
  const ask = (refusal) => { asked.refusal = refusal; return w.pay(`ask-${++asks}`); };
  return { ...w, asked, work, saved, ask };
}

test('a buyer retry keeps a saved refusal that needs review', async (t) => {
  const w = await askedWorld(t), during = [];
  await w.ask(review('approval_mismatch'));
  await becomes(w.saved, [1, 'approval_mismatch', undefined]);
  w.asked.before = () => during.push(w.saved());
  await w.ask(waiting('operator-fee-budget'));
  await becomes(w.saved, [2, 'approval_mismatch', 'approval_required']);
  assert.deepEqual(during, [[2, 'approval_mismatch', undefined]], 'what a stop during the retry leaves');
  await w.restart();
  await w.ask(review('node_window_unknown'));
  await becomes(w.saved, [3, 'approval_mismatch', 'node_window_unknown']);
  assert.deepEqual([w.effects().evidenceSigned, w.effects().evidenceSent], [0, 0]);
});

test('a buyer retry replaces a temporary refusal, and the approved evidence ends a refusal that needed review', async (t) => {
  const w = await askedWorld(t);
  await w.ask(waiting('operator-fee-budget'));
  await becomes(w.saved, [1, 'approval_required', undefined]);
  await w.ask(waiting('hourly-write-limit'));
  await becomes(w.saved, [2, 'approval_required', undefined]);
  assert.equal(w.work().anchorError.approvalWait, 'hourly-write-limit');
  await w.ask(review('approval_mismatch'));
  await becomes(w.saved, [3, 'approval_mismatch', undefined]);
  await w.ask(null);
  await becomes(w.saved, [4, undefined, undefined]);
  const { transfers, evidenceSigned, evidenceSent, evidence } = w.effects();
  assert.deepEqual([w.work().anchorOutcome, transfers, evidenceSigned, evidenceSent, evidence], ['sent', 1, 1, 1, 1]);
});

// The operator lines of the world's payment: for each one offered to stderr, how many receipts the store held at that moment.
function paymentLines(t, w) {
  const { write } = fs, log = { atWrite: [], answer: (done) => setImmediate(done, null) };
  log.receipts = () => {
    const db = new DatabaseSync(join(w.native.dataDirectory, 'seller', 'seller-state.sqlite'), { readonly: true });
    try { return db.prepare("SELECT COUNT(*) AS count FROM seller_meta WHERE key LIKE 'notice:%'").get().count; } finally { db.close(); }
  };
  t.mock.method(fs, 'write', (fd, line, done, ...rest) => {
    if (fd !== 2) return write.call(fs, fd, line, done, ...rest);
    if (String(line).startsWith(`seller-payment: ${w.s.jobId}`)) log.atWrite.push(log.receipts());
    log.answer(done);
  });
  return log;
}

test('two unfamiliar review codes share one payment notice while its write is pending', async (t) => {
  const w = await askedWorld(t), log = paymentLines(t, w), pending = [];
  log.answer = (done) => pending.push(done);
  try {
    await w.ask(review('other_wallet_1'));
    assert.deepEqual(log.atWrite, [0]);
    await w.ask(review('other_wallet_2'));
    assert.deepEqual(w.saved(), [2, 'other_wallet_1', 'other_wallet_2']);
    assert.equal(log.receipts(), 0);
  } finally {
    while (pending.length) pending.shift()(null);
  }
  assert.deepEqual([log.atWrite, log.receipts()], [[0], 1]);
});

test('a payment line that was not written leaves no receipt and is given again', async (t) => {
  const w = await askedWorld(t), log = paymentLines(t, w), refusal = review('approval_mismatch');
  log.answer = (done) => setImmediate(done, Object.assign(new Error('TEST stderr takes nothing now'), { code: 'EAGAIN' }));
  await w.ask(refusal);
  await becomes(() => w.saved()[0], 1);
  await pause(100);
  assert.deepEqual([log.atWrite, log.receipts()], [[0], 0], 'a failed write');

  const held = [];
  log.answer = (done) => held.push(done);
  for (let at = 0; at <= DIAGNOSTIC_LINES_WAITING_MAX; at++) writeDiagnosticLine(`TEST ${at}`);
  await w.ask(refusal);
  await becomes(() => w.saved()[0], 2);
  await pause(100);
  assert.deepEqual([log.atWrite, log.receipts()], [[0], 0], 'a line that found no place');

  log.answer = (done) => setImmediate(done, null);
  for (const done of held) done(null);
  await w.restart();
  await w.ask(refusal);
  await becomes(() => [log.atWrite, log.receipts()], [[0, 0], 1], 'the line is written, then its receipt is saved');
});

test('a written payment line has its receipt and is given once, also after a restart', async (t) => {
  const w = await askedWorld(t), log = paymentLines(t, w), refusal = review('approval_mismatch');
  await w.ask(refusal);
  await becomes(() => [log.atWrite.length, log.receipts()], [1, 1]);
  await w.ask(refusal);
  await becomes(() => w.saved()[0], 2);
  await w.restart();
  await w.ask(refusal);
  await becomes(() => w.saved()[0], 3);
  await pause(100);
  assert.deepEqual([log.atWrite.length, log.receipts()], [1, 1]);
});
