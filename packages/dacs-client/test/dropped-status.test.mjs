import assert from 'node:assert/strict';
import test from 'node:test';
import { isDemosDroppedThrough, sellerWriteDroppedThrough } from '@kynesyslabs/dacs/substrate';
import { nodeDrop } from '../../../test/helpers/dropped-status.mjs';

const status = response => ({ result: 200, response, extra: '', require_reply: false });
const miss = checkedThroughBlock => ({ result: 404, response: null, require_reply: false,
  extra: { reason: 'not_found', checkedThroughBlock } });
const sample = { ...nodeDrop(12), droppedAtBlock: 10 };

test('only the seven node drop reasons, complete five-member replies, and the legacy state-only reply qualify', () => {
  assert.equal(isDemosDroppedThrough(status({ state: 'dropped' }), 11), true);
  assert.equal(isDemosDroppedThrough({ ...status({ state: 'dropped' }), extra: null }, 11), true);
  assert.equal(sellerWriteDroppedThrough(status({ state: 'dropped' }), miss(12), 12), true);
  assert.equal(sellerWriteDroppedThrough(status({ state: 'dropped' }), miss(11), 12), false);
  for (const reason of ['expired', 'reference_block_expired', 'evicted_fee', 'evicted_sender_cap',
    'seat_refused', 'nonce_stranded', 'refused_for_block']) {
    assert.equal(isDemosDroppedThrough(status({ ...sample, reason }), 12), true);
  }
  for (const key of Object.keys(sample)) {
    const incomplete = { ...sample };
    delete incomplete[key];
    assert.equal(isDemosDroppedThrough(status(incomplete), 11), false, key);
  }
  for (const response of [null, { ...sample, reason: 'not_found' },
    { ...sample, reason: ['expired'] }, { ...sample, state: 'pending' }, { ...sample, blockNumber: 10 }]) {
    assert.equal(isDemosDroppedThrough(status(response), 11), false);
  }
  for (const change of [{ result: 404 }, { extra: {} }, { require_reply: true }, { hash: 'extra' }]) {
    assert.equal(isDemosDroppedThrough({ ...status(sample), ...change }, 11), false);
    assert.equal(isDemosDroppedThrough({ ...status({ state: 'dropped' }), ...change }, 11), false);
  }
});

test('heights and millisecond time must be safe integers and the search must cover the drop', () => {
  assert.equal(isDemosDroppedThrough(status(nodeDrop(0)), 0), true);
  for (const invalid of [-1, -0, 10.1, '12', null, Number.MAX_SAFE_INTEGER + 1]) {
    for (const key of ['droppedAtBlock', 'droppedAt', 'checkedThroughBlock']) {
      assert.equal(isDemosDroppedThrough(status({ ...sample, [key]: invalid }), 0), false, key);
    }
    assert.equal(isDemosDroppedThrough(status(sample), invalid), false);
  }
  assert.equal(isDemosDroppedThrough(status({ ...sample, droppedAt: 0 }), 12), false);
  assert.equal(isDemosDroppedThrough(status({ ...sample, droppedAtBlock: 13 }), 11), false);
});

test('both indexes must independently reach the requested height', () => {
  const dropped = status(sample);
  assert.equal(sellerWriteDroppedThrough(dropped, miss(12), 12), true);
  assert.equal(sellerWriteDroppedThrough({ ...dropped, extra: null }, miss(11), 11), true);
  assert.equal(sellerWriteDroppedThrough(dropped, miss(13), 13), false);
  assert.equal(sellerWriteDroppedThrough(dropped, miss(11), 12), false);
  assert.equal(sellerWriteDroppedThrough(dropped, { ...miss(12), response: {} }, 12), false);
  assert.equal(sellerWriteDroppedThrough(dropped, { ...miss(12), extra: { reason: 'not_found' } }, 12), false);
});
