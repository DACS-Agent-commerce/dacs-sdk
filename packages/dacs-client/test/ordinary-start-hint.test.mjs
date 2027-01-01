import assert from 'node:assert/strict';
import test from 'node:test';
import { delegatedPurchase, world } from './helpers/wire-client-fixture.mjs';

test('ordinary begin ignores a busy hint before signing, across restart and for the next order', async t => {
  const w = await world(t);
  t.mock.method(Date, 'now', () => w.state.time);
  let reads = 0;
  const seller = async () => {
    reads++;
    return Response.json({ nextStartFreeInMs: 1_140_000 });
  };
  const begin = p => p.service.sessionBeginRequest(p.get(), w.buyer.address);
  const first = await delegatedPurchase(t, w, { begun: false, seller });
  assert.equal(first.get().terms.protocol.partyCheck, undefined);
  const { message } = await begin(first);
  assert.ok(message);
  assert.equal((await begin(first)).message, message);
  first.reopen();
  assert.equal((await begin(first)).message, message);
  const next = await delegatedPurchase(t, w, { begun: false, seller });
  assert.notEqual(next.op.id, first.op.id);
  assert.ok((await begin(next)).message);
  assert.equal(reads, 0);
});
