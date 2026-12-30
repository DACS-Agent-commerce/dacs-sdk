// A cancel after the handout saves what the operator's source proved, and only that proof makes the display say that nothing was paid.
import test from 'node:test';
import assert from 'node:assert/strict';
import { world } from './helpers/two-sided-service.mjs';

const OTHER = 'd'.repeat(64);
const show = (w, id) => w.service.status('owner', id, w.request.token, 'display');
const saved = (w, id) => w.ops.history(id).findLast(event => event.type === 'cancelled')?.data.sourceCancelProof;

async function handed(t) {
  const w = world(t), { id } = w.seed();
  // The unpaid proof reads the buyer's own records, which show nothing sent in these cases.
  w.checks.provenUnpaid = () => true;
  assert.ok((await w.handout()).payload);
  const { payloadHash, nonceFence, expectedNonce } = w.coordinates.get(id);
  return { w, id, bound: { payloadHash, nonceFence, expectedNonce } };
}

test('a payment the source proves unsent is cancelled with that proof and shown as unpaid', async t => {
  const { w, id, bound } = await handed(t);
  w.cancelled = true;
  assert.equal((await w.cancel()).cancelled, true);
  assert.deepEqual(saved(w, id), { kind: 'operator-source-cancelled', ...bound, chainNonce: w.nonce });
  const view = show(w, id);
  assert.deepEqual([view.payment.state, view.reason], ['unpaid', 'the buyer cancelled']);
});

test('a payment whose number another write used is cancelled with the hash of that write and shown as unpaid', async t => {
  // The source kept no signed payment for this order, or it proves that the one it kept can never run.
  for (const kept of [null, ['e'.repeat(64)]]) {
    const { w, id, bound } = await handed(t);
    w.nonce++;
    w.protocol.nativeIntentsSupersededBy = async () => kept;
    w.protocol.nativePaymentRefused = (_operation, _coords, { finish }) => {
      finish?.(OTHER);
      return { consumer: { hash: OTHER, sameTerms: false }, unsigned: kept === null };
    };
    assert.equal((await w.cancel()).cancelled, true);
    assert.deepEqual(saved(w, id), { kind: 'operator-source-refused-consumed', ...bound, chainNonce: w.nonce, consumedBy: OTHER });
    assert.deepEqual([show(w, id).payment.state, show(w, id).reason], ['unpaid', 'the buyer cancelled']);
  }
});

test('without that proof the money stays unknown, also when the saved proof is of another payment', async t => {
  const open = await handed(t);
  assert.notEqual((await open.w.cancel()).cancelled, true);
  assert.equal(saved(open.w, open.id), undefined);
  assert.notEqual(show(open.w, open.id).payment.state, 'unpaid');

  const { w, id } = await handed(t);
  w.cancelled = true;
  await w.cancel();
  w.db.prepare("UPDATE operation_events SET data=json_set(data, '$.sourceCancelProof.payloadHash', ?) WHERE operation_id=? AND type='cancelled'").run(OTHER, id);
  assert.notEqual(show(w, id).payment.state, 'unpaid');
});
