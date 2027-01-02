import assert from 'node:assert/strict';
import test from 'node:test';
import { talkedOrders, usePriceTalks } from './helpers/talked-order.mjs';

// The source keeps price talks off. Only this file's copy in memory turns them on.
usePriceTalks();
const { contentHash } = await import('@kynesyslabs/dacs');
const { purchaseDeal } = await import('@kynesyslabs/dacs/wire');
const { negotiatedPayments } = await import('../src/dacs/rfq-pay.mjs');
const { HANDED_TO_WALLET } = await import('../src/dacs/unpaid-closing.mjs');
const { database: plainDatabase, digest, generatedAt, jobId, terminal } = await import('./helpers/rfq-buyer.mjs');
// Every order here is a talked one, with the kind, the party check and the host of the product.
const talk = await talkedOrders();
const database = (t, options) => plainDatabase(t, { ...options, talk });

const checking = { ok: true, value: { stage: 'checking', txHash: null } };

async function marked(t) {
  const w = database(t), { host, job, value, run } = await terminal(w);
  assert.equal((await run()).ok, true);
  const row = w.reopen().read(), { agreementHash } = value;
  const chain = 'fixture', { amountOs } = row.terms.price;
  job.commitment = { agreementHash, pattern: 'rfq', chain };
  job.adopted = { agreementHash, amountOs };
  job.handedOffAt = generatedAt;
  row.terms.domain = { chainIdentity: chain };
  row.termsHash = contentHash(row.terms);
  row.status = 'payment_handoff';
  row.state.protocol.paymentRequest = HANDED_TO_WALLET;
  const target = { chain, payer: row.terms.buyer.wallet, payee: row.terms.seller.payee, amountOs, nonce: 1, feeOs: '4' };
  const payment = { stage: 'handed', handedOffAt: generatedAt, updatedAt: generatedAt, approvedAmountOs: amountOs,
    holdOs: String(BigInt(amountOs) + 4n), target, quote: { ...target, termsHash: row.termsHash } };
  let saved = { row, payment, revision: 1 }, requests = 0;
  const unused = () => { requests++; throw new Error('unexpected request'); };
  const state = {
    withPayer: host.withJob, withJob: host.withJob, now: host.clock, read: () => structuredClone(saved),
    compareAndSwap(before, next, updated) {
      if (before.revision !== saved.revision) return false;
      saved = structuredClone({ row: next, payment: updated, revision: before.revision + 1 });
      return true;
    },
    readPayment: () => ({ status: 'unknown' }), running: unused, readRfqCommitment: unused, verifyReceipt: unused,
    checkGuard: unused, paymentFeeCeilingOs: unused, funds: unused, verifyApproval: unused, encode: unused,
    decode: unused, lease: unused, signOnly: unused, confirm: unused, broadcast: unused,
  };
  return { deal: purpose => purchaseDeal(host, jobId, agreementHash, purpose), job, row, payment, state,
    restart: () => negotiatedPayments(state), requests: () => requests, time: now => { w.state.time = now; } };
}

test('Deliver accepts the committed deal while payment still needs matching transfer evidence', async t => {
  const f = await marked(t);
  assert.equal((await f.deal('deliver')).ok, true);
  assert.equal(f.job.paid, undefined);
  assert.deepEqual(await f.restart().recover(f.row), checking);
  const txHash = digest('transfer'), transfer = f.payment.target;
  const proof = { status: 'verified', txHash, transfer, feeOs: '3', outcome: 'paid' };
  f.state.readPayment = () => ({ ...proof, transfer: { ...transfer, nonce: 2 } });
  assert.deepEqual(await f.restart().recover(f.row), checking);
  assert.deepEqual(f.state.read().payment, f.payment);
  f.state.readPayment = () => proof;
  assert.deepEqual(await f.restart().recover(f.row), { ok: true, value: { stage: 'paid', txHash } });
  assert.equal(f.requests(), 0);
});

test('A reserved payment request keeps the hold without a handoff time', async t => {
  const f = await marked(t);
  delete f.job.handedOffAt;
  delete f.payment.handedOffAt;
  f.payment.stage = 'approved';
  f.row.status = 'approved';
  const before = f.state.read();
  assert.equal((await f.deal('pay')).ok, true);
  for (const action of ['pay', 'recover']) {
    assert.deepEqual(await f.restart()[action](f.row, {}), { ok: false, code: 'payment' });
    assert.deepEqual(f.state.read(), before);
    assert.equal(f.requests(), 0);
  }
});

test('Pay accepts a deal with an uncertain handoff and a restart keeps the one request reserved', async t => {
  const f = await marked(t);
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal((await f.deal('pay')).ok, true);
    assert.deepEqual(await f.restart().pay(f.row, {}), checking);
  }
  f.time(f.job.ends.session);
  f.state.readPayment = () => ({ status: 'absent', used: false });
  assert.deepEqual(await f.restart().recover(f.row), checking);
  assert.deepEqual(f.state.read().payment, f.payment);
  assert.equal(f.requests(), 0);
  f.state.judge = () => 'unsigned';
  assert.deepEqual(await f.restart().recover(f.row), { ok: false, code: 'late' });
  assert.equal(f.state.read().payment.holdOs, '0');
});
