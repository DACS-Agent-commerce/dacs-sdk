import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256Hex } from '@kynesyslabs/dacs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { ownCreateWorld } = await import('./helpers/own-create-world.mjs');
const world = t => ownCreateWorld(t, standIns);
const intent = hash => 'devnet/native-transfer/' + hash;

async function previous(x, how) {
  if (how === 'paid') return [await x.paid(), true];
  if (how === 'withheld') {
    const row = await x.stopped('withheld');
    assert.equal((await x.w.durable.get(x.lane)).failure.withheld, true);
    await x.full(row);
    await x.end(row);
    return [row.hash];
  }
  const p = await x.order(), { tx, hash } = await x.pay(p, 'send');
  x.chain.later(9);
  x.chain.record(tx, 'failed', tx.content.reference_block + 8);
  assert.equal((await x.w.reportPortal(p, hash)).verification.outcome, 'execution_failed');
  assert.equal((await x.cancel(p)).cancelled, true);
  const old = await x.w.durable.get(intent(hash));
  assert.ok(old.failure.blockNumber < tx.content.reference_block + 11);
  return [hash, true];
}

for (const how of ['first', 'paid', 'withheld', 'failed']) {
  test('the Agreement CREATE stays in the lane through cancellation, ' + how + ' order history', async t => {
    const x = await world(t);
    const prior = how === 'first' ? [] : [await previous(x, how)];
    const row = await x.stopped(), db = x.w.durable;
    const before = await db.get(x.lane), old = prior.length && await db.get(intent(prior[0][0]));
    assert.equal(before.stage, 'observed');
    await x.full(row);
    await x.end(row);
    assert.deepEqual(await db.get(x.lane), before);
    assert.deepEqual(await db.get(intent(before.hash)), before);
    if (prior.length) assert.deepEqual(await db.get(intent(prior[0][0])), old);
    x.effects(...prior, [row.hash], [await x.paid(), true]);
  });
}

test('restart before and after the wallet saves the first closing mark', async t => {
  const x = await world(t), row = await x.stopped();
  await x.full(row, true);
  await x.end(row);
  x.effects([row.hash]);
});

test('public client approves and stops after confirmation, reopens, reads, cancels and pays the next order', async t => {
  const x = await world(t), row = await x.order(true);
  await x.restart();
  await x.full(row);
  await x.end(row);
  x.effects([row.hash], [await x.paid(), true]);
});

for (const kind of ['confirm', 'send']) for (const afterNext of [false, true]) {
  test('late ' + kind + ' queued before the mark is refused after ' + (afterNext ? 'the next payment' : 'the mark'), async t => {
    const x = await world(t), p = await x.order(), call = await x.late(p, kind, afterNext);
    await x.w.reportWalletError(p);
    x.chain.later(11);
    assert.notEqual(await x.read(p), 'never_executed');
    assert.equal(x.hooks.node, undefined, 'late call reached the held lock');
    assert.ok((await x.w.durable.get(intent(call.hash))).closing.block);
    if (!afterNext) await call.finish();
    x.chain.later(16);
    assert.equal(await x.read(p), 'never_executed');
    await x.end({ p, hash: call.hash });
    const paid = await x.paid();
    if (afterNext) await call.finish();
    assert.equal((await x.w.durable.get(x.lane)).hash, paid);
    x.effects([call.hash], [paid, true]);
  });
}

// The transport already sent and read the CREATE. Restore the exact pair saved just before readback,
// or the previous payment pair, as might be present when re-opening an older wallet.
for (const earlier of [false, true]) {
  test(earlier ? 'an earlier paid record without a block hash does not hold this payment' : 'an accepted CREATE need not be observed again', async t => {
    const x = await world(t), db = x.w.durable, prior = [];
    let restored;
    if (earlier) {
      prior.push(await previous(x, 'paid'));
      restored = await db.get(x.lane);
      restored.receipt.blockHash = null;
    }
    const p = await x.order(), { hash } = await x.pay(p);
    restored ??= x.hooks.accepted;
    assert.equal(restored.stage, earlier ? 'observed' : 'broadcast-accepted');
    await db.put(intent(restored.hash), restored);
    await db.put(x.lane, restored);
    await x.w.reportWalletError(p);
    await x.full({ p, hash });
    await x.end({ p, hash });
    assert.deepEqual(await db.get(x.lane), restored);
    assert.deepEqual(await db.get(intent(restored.hash)), restored);
    x.effects(...prior, [hash]);
  });
}

async function held(x, p, hash) {
  const uncertain = error => assert.equal(error.code, 'payment_recovery_uncertain');
  await x.w.reportWalletError(p).catch(uncertain);
  x.chain.later(27);
  for (let i = 0; i < 2; i++) assert.notEqual(await x.read(p).catch(uncertain), 'never_executed');
  assert.equal((await x.cancel(p)).cancelled, false);
  assert.equal(x.w.operation(p).status, 'payment_uncertain');
  assert.equal(x.w.coordinates.get(p.operationId).verifiedAt, null);
  x.effects([hash]);
}

for (const fault of ['missing', 'different hash']) {
  test('the saved Agreement receipt holds on ' + fault, async t => {
    const x = await world(t), p = await x.order(), { hash } = await x.pay(p);
    const { state } = x.w.operation(p), agreement = state.protocol.agreement;
    if (fault === 'missing') delete agreement.anchorReceipt;
    else agreement.anchorReceipt.transactionRef.value = 'a'.repeat(64);
    x.w.db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify(state), p.operationId);
    await held(x, p, hash);
  });
}

for (const fault of ['payment number', 'higher number', 'CREATE number with another hash', 'different network', 'other wallet',
  'other pins', 'changed content', 'missing signature', 'different stored record', 'missing stored record']) {
  test('payer lane holds on ' + fault, async t => {
    const x = await world(t), { w, lane } = x;
    if (fault === 'missing stored record') w.chainNonce = x.chain.number = 1;
    const p = await x.order(), { hash, transfer } = await x.pay(p);
    const row = await w.durable.get(lane), tx = row.signedTransaction, c = tx.content;
    if (fault === 'different network') row.networkBinding.network = 'elsewhere';
    else if (fault === 'other pins') row.networkBinding.pinVersion += '-other';
    else if (fault === 'missing signature') delete tx.signature;
    else if (fault === 'changed content') c.timestamp++;
    else if (fault === 'different stored record') row.stage = 'broadcast-accepted';
    else {
      if (fault === 'other wallet') c.from = c.from_ed25519_address = w.seller.address;
      if (fault === 'payment number') row.nonce = c.nonce = transfer.nonce;
      if (fault === 'missing stored record') row.nonce = c.nonce = 1;
      if (fault === 'higher number') row.nonce = c.nonce = transfer.nonce + 1;
      c.timestamp++;
      row.hash = tx.hash = sha256Hex(JSON.stringify(c));
      tx.signature.data = (fault === 'other wallet' ? w.seller : w.wallet).signHex(tx.hash);
    }
    if (fault !== 'different stored record' && fault !== 'missing stored record') await w.durable.put(intent(row.hash), row);
    await w.durable.put(lane, row);
    await held(x, p, hash);
    assert.deepEqual(await w.durable.get(lane), row);
  });
}

test('an inclusion after the first mark settles this purchase once', async t => {
  const x = await world(t), { p, hash, tx } = await x.stopped();
  x.chain.later(11);
  assert.notEqual(await x.read(p), 'never_executed');
  assert.ok((await x.w.durable.get(intent(hash))).closing);
  x.chain.record(tx, 'confirmed', tx.content.reference_block + 8);
  x.chain.number = x.w.chainNonce = tx.content.nonce;
  // Saving the inclusion removes the unsent marker. Settlement requires a stable new snapshot.
  await assert.rejects(x.read(p), { code: 'payment_recovery_uncertain' });
  assert.equal((await x.w.durable.get(intent(hash))).stage, 'observed');
  assert.equal(await x.read(p), 'verified');
  assert.equal(x.w.operation(p).status, 'settled_verified');
  assert.equal(x.w.history(p).filter(e => e.type === 'settled_verified').length, 1);
  await assert.rejects(x.cancel(p), { code: 'invalid_state' });
  x.effects([hash]);
});

test('a replaced broadcast close rechecks status after history before saving the replacement', async t => {
  const x = await world(t), row = await x.stopped('answered');
  await x.full(row);
  const db = x.w.durable, old = await db.get(x.lane);
  assert.equal(old.closing.stage, 'broadcast-answered');
  x.chain.reorg(110);
  x.chain.later(17);
  let history = false, checked = false;
  x.hooks.node = (message, data) => {
    if (message === 'getTransactionHistory') history = true;
    if (history && message === 'getTransactionStatus' && data.hash === row.hash) {
      checked = true;
      return Response.json({ result: 200, response: { state: 'pending' }, require_reply: false, extra: null });
    }
  };
  for (let i = 0; !history && i < 3; i++) assert.notEqual(await x.read(row.p), 'never_executed');
  assert.ok(history && checked);
  assert.deepEqual(await db.get(intent(row.hash)), old);
  assert.deepEqual(await db.get(x.lane), old);
  delete x.hooks.node;
  assert.notEqual(await x.read(row.p), 'never_executed');
  const current = await db.get(x.lane);
  assert.equal(current.closing.block.hash, x.chain.blockHash(111));
  assert.notEqual(current.closing.block.hash, old.closing.block.hash);
  assert.equal(await x.read(row.p), 'never_executed');
  await x.end(row);
  x.effects([row.hash, true]);
});
