import assert from 'node:assert/strict';
import test from 'node:test';
import { paymentWorld } from './helpers/reopen-payment.mjs';

const ordinary = { ordinary: true, paired: false };

async function status({ w, lane }, { record, tx }) {
  return (await w.transport().reopenEligibility({ operationId: record.operationId, lane, hash: tx.hash })).status;
}

async function held(world, order) {
  const { w, refused } = world;
  assert.equal(await status(world, order), 'unavailable');
  await refused(order);
  await refused(order);
  assert.deepEqual((await w.records(order.tx)).map(r => r.state), ['signed']);
  assert.equal(w.node.nonce, 0);
}

async function restorePair({ w, lane, restart }, order) {
  const row = { stage: 'broadcast-started', hash: order.tx.hash, nonce: 1, signedTransaction: order.tx,
    networkBinding: order.row.networkBinding };
  await w.plant(order.intent, row);
  await w.plant(lane, row);
  await restart();
}

async function finish(world, order, next) {
  const { w, restart } = world;
  assert.equal(await status(world, order), 'never-transmitted');
  assert.equal((await order.reopen()).result, 200);
  await assert.rejects(order.reopen(), { code: 'outcome_unknown' });
  await restart();
  await assert.rejects(order.reopen(), { code: 'outcome_unknown' });
  const receipt = await w.transport().binding({ phase: 'readback', address: w.address, hash: order.tx.hash });
  assert.equal(receipt.disposition, 'included');
  assert.equal((await next.reopen()).result, 200);
  await assert.rejects(next.reopen(), { code: 'outcome_unknown' });
  assert.deepEqual(w.node.broadcasts, [order.tx.hash, next.tx.hash]);
  assert.deepEqual([...w.node.applied.values()], [order.tx, next.tx]);
  assert.equal(w.node.confirms, 2);
  assert.equal(w.node.nonce, 2);
}

for (const kind of ['ordinary', 'two-sided']) {
  test('sole signature of a saved ' + kind + ' purchase cannot reopen on an unbound restart', async t => {
    const world = await paymentWorld(t);
    const { w, seed, extra, restart } = world;
    const order = await seed(1, { ordinary: kind === 'ordinary', paired: false });
    assert.equal(await status(world, order), kind === 'ordinary' ? 'never-transmitted' : 'unavailable');

    // Keep the journal and grant issuer. This transport has no purchase reader or store requirement.
    await w.restart({}, extra);
    await held(world, order);
    await restart();
    if (kind === 'two-sided') {
      await held(world, order);
      await restorePair(world, order);
    }
    await finish(world, order, await seed(2, ordinary));
  });
}

test('the same transfer saved under a neighbouring ordinary purchase cannot supply a missing kind', async t => {
  const world = await paymentWorld(t);
  const { seed, store, restart } = world;
  const order = await seed(1, ordinary);
  const next = await seed(2, ordinary);
  const move = (from, to) => store().prepare('UPDATE write_coordinates SET operation_id = ? WHERE operation_id = ?')
    .run(to.record.operationId, from.record.operationId);
  const saved = store().prepare('SELECT * FROM write_coordinates WHERE operation_id = ?').get(next.record.operationId);
  store().prepare('DELETE FROM write_coordinates WHERE operation_id = ?').run(next.record.operationId);
  move(order, next);
  await held(world, order);
  await restart();
  await held(world, order);
  move(next, order);
  store().prepare('INSERT INTO write_coordinates VALUES (' + Object.keys(saved).map(() => '?').join(',') + ')')
    .run(...Object.values(saved));
  await restart();
  await finish(world, order, next);
});

test('erasing the two-sided marker cannot make a sole signature ordinary', async t => {
  const world = await paymentWorld(t);
  const { seed, store, restart } = world;
  const order = await seed(1, { paired: false });
  const id = order.record.operationId;
  const original = store().prepare('SELECT terms FROM operations WHERE id = ?').get(id).terms;
  const save = terms => store().prepare('UPDATE operations SET terms = ? WHERE id = ?').run(terms, id);
  const terms = JSON.parse(original);
  delete terms.protocol.partyCheck;
  save(JSON.stringify(terms));
  await held(world, order);
  await restart();
  await held(world, order);
  save('{');
  await held(world, order);
  save(original);
  await held(world, order);
  await restorePair(world, order);
  await finish(world, order, await seed(2, ordinary));
});
