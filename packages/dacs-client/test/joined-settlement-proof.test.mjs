import assert from 'node:assert/strict';
import test from 'node:test';
import { paymentDirectory, settlement } from './helpers/settlement-readback.mjs';
import { world } from './helpers/payment-proof-world.mjs';

const event = 'payment_in_signed_block';

test('new and stored settlement each start a missing lookup, and only proof releases the lane', async t => {
  const { w, id, own, verify, reads } = settlement(t, { proof: true });
  const lane = 'lane/' + own.content.from;
  const insert = w.journal.prepare('INSERT INTO rows VALUES (?,?,1)');
  for (const [name, stage] of [[lane, 'broadcast-accepted'], ['intent/' + own.hash, 'observed']]) {
    insert.run(name, JSON.stringify({ stage, hash: own.hash, nonce: own.content.nonce, signedTransaction: own }));
  }
  const writes = () => w.journal.prepare('SELECT saves FROM rows WHERE name=?').get(lane).saves;
  const prove = w.state.prove;
  w.state.prove = () => ({ state: 'not-checked', reason: 'not yet' });
  assert.equal((await verify(own.hash)).verification.outcome, 'not-proven');
  assert.equal(w.stats.reads, 1);
  assert.equal(w.event(id, event).length, 0);
  assert.equal(writes(), 1);
  const initial = [...reads];
  w.state.prove = prove;
  assert.equal((await verify()).verification.outcome, 'verified');
  assert.equal(w.stats.reads, 2);
  assert.equal(writes(), 2);
  assert.deepEqual(w.event(id, event).map(e => e.data.txHash), [own.hash]);
  assert.equal((await verify()).verification.outcome, 'verified');
  assert.deepEqual(reads, initial);
  assert.equal(w.stats.reads, 2);
  assert.equal(writes(), 2);
  assert.equal(w.event(id, 'settled_verified').length, 1);
});

for (const replay of [true, false]) {
  test('prepare checks an earlier payment before ' + (replay ? 'returning an unpaid replay' : 'reserving another nonce'), async t => {
    const w = world(t, paymentDirectory(t)), service = w.service(), id = w.seed();
    const next = replay ? w.approved('next') : null;
    const prove = w.state.prove;
    w.state.prove = args => { assert.equal(w.stats.nonce, 0); return prove(args); };
    const result = await service.prepare(w.prepare('next'));
    assert.equal(result.created, !replay);
    if (replay) assert.equal(result.operation.id, next);
    assert.equal(w.event(id, event).length, 1);
    assert.equal(w.stats.reads, 1);
    assert.equal(w.stats.nonce, replay ? 0 : 1);
    assert.equal(w.writes(), 2);
    assert.equal((await service.prepare(w.prepare('paid'))).operation.id, id);
    assert.equal(w.stats.reads, 1);
  });
}

test('a failed lookup leaves preparation blocked before a new wallet read', async t => {
  const w = world(t, paymentDirectory(t)), service = w.service(), id = w.seed();
  w.state.prove = () => ({ state: 'not-checked' });
  await assert.rejects(service.prepare(w.prepare('next')), { code: 'unresolved_payment' });
  assert.equal(w.stats.reads, 1);
  assert.equal(w.stats.nonce, 0);
  assert.equal(w.event(id, event).length, 0);
  assert.equal(w.writes(), 1);
});

test('ordinary TP-1 settlement and recheck do no proof work or repeat the transfer read', async t => {
  const { w, id, own, verify, reads } = settlement(t, { two: false });
  assert.equal((await verify(own.hash)).verification.outcome, 'verified');
  const history = w.ops.history(id);
  assert.equal((await verify()).verification.outcome, 'verified');
  assert.deepEqual(w.ops.history(id), history);
  assert.deepEqual(reads, [['observe', own.hash], ['body', own.hash]]);
  assert.equal(w.stats.reads, 0);
  assert.equal(w.stats.proofs.length, 0);
});
