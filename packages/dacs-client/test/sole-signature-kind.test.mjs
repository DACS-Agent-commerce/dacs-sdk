import assert from 'node:assert/strict';
import test from 'node:test';
import { contentHash } from '@kynesyslabs/dacs';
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

// A wallet lease has an operation id of its own, so the purchase never carries the id of the saved signature.
for (const kind of ['ordinary', 'two-sided']) {
  test('sole signature of a saved ' + kind + ' purchase under its own lease id after a restart', async t => {
    const world = await paymentWorld(t);
    const { seed, restart } = world;
    const order = await seed(1, { ordinary: kind === 'ordinary', paired: false, lease: 'TEST-lease-1' });
    await restart();
    if (kind === 'two-sided') {
      await held(world, order);
      await restorePair(world, order);
    }
    await finish(world, order, await seed(2, { ...ordinary, lease: 'TEST-lease-2' }));
  });
}

test('sole signature of an ordinary purchase reopens once while no purchase store is bound, as in Phase 0', async t => {
  const world = await paymentWorld(t);
  const { w, seed, extra } = world;
  const order = await seed(1, ordinary);
  await w.restart({}, extra);
  await finish(world, order, await seed(2, ordinary));
});

test('erasing the two-sided marker cannot make a sole signature ordinary', async t => {
  const world = await paymentWorld(t);
  const { seed, store, restart } = world;
  const order = await seed(1, { paired: false });
  const id = order.record.operationId;
  const save = terms => store().prepare('UPDATE operations SET terms = ? WHERE id = ?').run(terms, id);
  const terms = JSON.parse(store().prepare('SELECT terms FROM operations WHERE id = ?').get(id).terms);
  // Every two-sided order also names the requirement it was made under.
  terms.protocol.requirementHash = 'a'.repeat(64);
  const original = JSON.stringify(terms);
  save(original);
  store().prepare('UPDATE operations SET terms_hash = ? WHERE id = ?').run(contentHash(terms), id);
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
