import test from 'node:test';
import assert from 'node:assert/strict';
import { buyerWait, finalWait, rangeDeadline } from '../src/dacs/negotiation-agreement-time.mjs';

test('Strict end checks four buyer ends and three seller ends before the range deadline', () => {
  const ends = { sessionEnd: 3600000, approvalEnd: 3600000, delegationEnd: 3600000, commandKeyEnd: 3600000 };
  for (const role of ['buyer', 'seller']) {
    assert.equal(rangeDeadline(role, ends, 0, 3600), null);
    assert.equal(rangeDeadline(role, ends, 1, 3600), 3600001);
    for (const field of Object.keys(ends)) {
      for (const delta of [-1, 0, 1]) {
        const sample = { ...ends, [field]: 3600001 + delta };
        const pass = delta < 0 || (role === 'seller' && field === 'approvalEnd');
        assert.equal(rangeDeadline(role, sample, 1, 3600), pass ? 3600001 : null, role + ' ' + field);
      }
    }
  }
  delete ends.approvalEnd;
  assert.equal(rangeDeadline('seller', ends, 1, 3600), 3600001);
  assert.throws(() => rangeDeadline('buyer', ends, 1, 3600), RangeError);
  assert.throws(() => rangeDeadline('seller', ends, Number.MAX_SAFE_INTEGER, 1), RangeError);
});

test('Silence measures the final read from the queue or first arrival through the local end', () => {
  const talk = { end: 900000, timeoutMs: 300000, signBy: 570000 };
  const entry = { queuedAt: 280000, updatedAt: 500000, state: 'acknowledged', packet: { kind: 'agreement-proposal' } };
  const life = { outbox: [entry], session: { awaitingSince: 0 } };
  assert.deepEqual(buyerWait(talk, life), { limit: 610000, cause: 'timeout' });
  assert.deepEqual(finalWait('seller', talk, 280000), { limit: 580000, cause: 'timeout' });
  for (const delta of [-1, 0, 1]) {
    const end = 580000 + delta;
    const capped = { ...talk, end };
    assert.deepEqual(finalWait('seller', capped, 280000), {
      limit: Math.min(580000, end), cause: delta < 0 ? 'late' : 'timeout',
    });
    assert.equal(buyerWait(capped, life).limit, end);
  }
  assert.throws(() => finalWait('buyer', talk, Number.MAX_SAFE_INTEGER), RangeError);
});

test('Silence bounds approval by acceptance, the signing cutoff and the original draft time', () => {
  const talk = { signBy: 900000, timeoutMs: 800000, plan: { generatedAt: 10 } };
  const life = { outbox: [], session: { awaitingSince: 5 } };
  assert.deepEqual(buyerWait(talk, life), { limit: 600010, cause: 'late' });
  assert.equal(buyerWait({ ...talk, signBy: 500000 }, life).limit, 500000);
  assert.equal(buyerWait({ ...talk, timeoutMs: 300000 }, life).limit, 300005);
});
