import test from 'node:test';
import assert from 'node:assert/strict';
import { setPurchaseAdmission } from './helpers/wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';
import { withTransaction } from '../src/dacs/transfer-record.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld, transferContent, NOW } = await import('./helpers/retained-native-lane-world.mjs');
const deadline = NOW + 3 * 60_000;
const txHash = 'a1'.repeat(32);
const waiting = 'The payment is unresolved. Retry is blocked because it may have been sent. Use verify_deal to check the original payment.';
const shown = {
  code: 'pay-dem-unconfirmed-after-deadline',
  message: "Your payment was sent but can't be confirmed yet. Don't pay again. Your wallet stays locked. Check again with this transaction hash.",
  txHash,
};

async function purchase(t, options = { deadline }) {
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true });
  const p = await w.issue('TEST-payment', options);
  const coords = () => w.coordinates.get(p.operationId);
  const status = () => w.service.status(w.accountId, p.operationId, p.token);
  const portal = () => w.service.portalEvidence(p.operationId, p.token);
  const verify = (report = false) => w.service.verifyDeal({
    accountId: w.accountId, operationId: p.operationId, token: p.token, ...(report ? { txHash } : {}),
  });
  const answer = (kind) => {
    const saved = coords(), content = transferContent(saved);
    const observation = { status: 'included', execution: 'executed', nonce: saved.expectedNonce,
      txHash, payer: saved.from, payee: saved.target, amountOs: saved.amountOs, blockNumber: 7 };
    if (kind === 'unreadable') delete content.nonce;
    if (kind === 'other') observation.status = 'invalid';
    if (['not-found', 'unavailable', 'failed'].includes(kind)) observation.status = kind;
    const body = { hash: txHash, status: kind === 'failed' ? 'failed' : 'confirmed', blockNumber: 7, content };
    w.node.answer(txHash, { observation: withTransaction(observation, body), body });
  };
  return { w, p, coords, status, portal, verify, answer };
}

function assertOpen(s, result, outcome, late) {
  assert.deepEqual([result.operation.status, result.verification.outcome], ['broadcast_reported', outcome]);
  assert.deepEqual([s.coords().reportedTxHash, s.coords().verifiedAt, s.coords().observation.slotConsumed], [txHash, null, false]);
  assert.equal(s.w.counters.broadcasts, 0);
  assert.deepEqual(JSON.parse(s.w.table('wallet_nonce_consumptions')), []);
  for (const view of [result.verification, s.status(), s.portal()]) {
    assert.deepEqual(view.unconfirmedPayment, late ? shown : undefined);
  }
  for (const view of [s.status(), s.portal()]) {
    if (outcome === 'awaiting_inclusion' || outcome === 'chain_unavailable') {
      assert.equal(view.next, late ? `${waiting} ${shown.message}` : waiting);
    } else assert.equal(view.next === shown.message, late);
  }
}

async function settle(s, recheck = false) {
  s.answer('executed');
  const result = await (recheck ? s.w.recheck(s.p) : s.verify());
  assert.deepEqual([result.operation.status, result.verification.outcome], ['settled_verified', 'verified']);
  assert.ok(s.coords().verifiedAt);
  assert.equal(s.coords().reportedTxHash, txHash);
  assert.equal(s.w.counters.broadcasts, 0);
  for (const view of [result.verification, s.status(), s.portal()]) assert.equal(view.unconfirmedPayment, undefined);
}

for (const [kind, outcome] of [['not-found', 'awaiting_inclusion'], ['unreadable', 'transaction_unconfirmed']]) {
  test('a ' + kind + ' payment stays open across its signed deadline and settles on a later check', async (t) => {
    const s = await purchase(t);
    s.answer(kind);
    assertOpen(s, await s.verify(true), outcome, false);
    s.w.clock = deadline;
    assertOpen(s, await s.verify(), outcome, false);
    s.w.clock++;
    assertOpen(s, await s.verify(), outcome, true);
    await settle(s);
  });

  test('a ' + kind + ' payment retains its hash and deadline across restart and clock rollback', async (t) => {
    const s = await purchase(t);
    s.answer(kind);
    s.w.clock = deadline + 1;
    assertOpen(s, await s.verify(true), outcome, true);
    await s.w.restart();
    s.w.clock = NOW;
    assert.deepEqual(s.status().unconfirmedPayment, shown);
    s.answer(kind);
    assertOpen(s, await s.verify(), outcome, true);
    await settle(s, true);
  });
}

test('the node can answer unavailable while the hash remains open past the deadline', async (t) => {
  const s = await purchase(t);
  s.answer('unavailable');
  s.w.clock = deadline + 1;
  assertOpen(s, await s.verify(true), 'chain_unavailable', true);
});

for (const kind of ['failed', 'other']) {
  test('a ' + kind + ' transaction does not get the unconfirmed payment message', async (t) => {
    const s = await purchase(t);
    s.answer(kind);
    s.w.clock = deadline + 1;
    assert.equal((await s.verify(true)).verification.unconfirmedPayment, undefined);
    assert.equal(s.status().unconfirmedPayment, undefined);
  });
}

test('a purchase without a hash or a signed deadline has no unconfirmed payment message', async (t) => {
  const s = await purchase(t, {});
  s.w.clock = deadline + 1;
  assert.equal(s.status().unconfirmedPayment, undefined);
  s.answer('not-found');
  assertOpen(s, await s.verify(true), 'awaiting_inclusion', false);
});

test('held purchase actions keep diagnostic guidance for a payment past its deadline', async (t) => {
  const s = await purchase(t);
  s.answer('not-found');
  s.w.clock = deadline + 1;
  await s.verify(true);
  setPurchaseAdmission('held');
  assert.equal(s.status().unconfirmedPayment, undefined);
  assert.notEqual(s.portal().next, shown.message);
});
