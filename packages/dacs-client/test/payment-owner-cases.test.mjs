await import('../../../test/wire/privateProfile.mjs');
import assert from 'node:assert/strict';
import test from 'node:test';
import { dirname } from 'node:path';
const { settlement, paymentDirectory } = await import('./helpers/settlement-readback.mjs');
const { world } = await import('./helpers/payment-proof-world.mjs');

const { EARLIER_PAYMENT_OPEN } = await import('../src/dacs/payment-inclusion.mjs');
const { withTransaction } = await import('../src/dacs/transfer-record.mjs');
const { createPurchaseService } = await import('../src/purchases.mjs');
const owner = operationId => ({ operationId, accountId: 'account' });
const snapshot = w => ['operations', 'operation_events', 'write_coordinates', 'approvals'].map(table =>
  w.db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all());

test('an interrupted owner read needs its own handout and recovers once after the link expires', async t => {
  const { w, id, own } = settlement(t);
  const path = dirname(w.db.prepare('PRAGMA database_list').get().file);
  w.db.prepare('UPDATE operations SET created_at=?, handoff_expires_at=? WHERE id=?')
    .run(new Date(Date.now() - 8 * 86400000).toISOString(), new Date(Date.now() - 86400000).toISOString(), id);
  const restarted = world(t, path);
  restarted.checks.finalResultFrom = 'not-active';
  const calls = [];
  let sent = false;
  restarted.protocol.readIssuedPaymentForHandoff = () => {
    calls.push('journal');
    return sent ? { status: 'issued', hash: own.hash, signedTransaction: own } : { status: 'none' };
  };
  const lookup = restarted.service(options => {
    options.chain.evidenceMode = 'public-chain-read';
    options.chain.observeTransfer = hash => {
      calls.push(hash);
      const { nonce, from: payer, to: payee, amount: amountOs } = own.content;
      return withTransaction({ status: 'included', execution: 'executed', nonce, payer, payee, amountOs,
        txHash: hash, blockNumber: own.blockNumber }, own);
    };
    options.chain.getTransaction = () => own;
    return createPurchaseService(options);
  });
  const before = snapshot(restarted);
  for (const request of [{ ...owner(id), accountId: 'other' }, owner('missing'), { ...owner(id), token: undefined }]) {
    await assert.rejects(lookup.protocolRecheck(request), { code: 'not_found' });
  }
  assert.deepEqual(calls, []);
  assert.equal((await lookup.protocolRecheck(owner(id))).verification.outcome, 'no_transaction_reported');
  assert.deepEqual(snapshot(restarted), before);
  sent = true;
  const results = await Promise.all([lookup.protocolRecheck(owner(id)), lookup.protocolRecheck(owner(id))]);
  for (const { operation, verification } of results) {
    assert.equal(operation.status, 'settled_verified');
    assert.equal(verification.txHash, own.hash);
  }
  assert.equal(restarted.event(id, 'settled_verified').length, 1);
  assert.equal(restarted.stats.continuation, 0);
  const after = snapshot(restarted);
  const repeat = world(t, path);
  repeat.checks.finalResultFrom = 'not-active';
  assert.equal((await repeat.service().protocolRecheck(owner(id))).verification.txHash, own.hash);
  assert.deepEqual(snapshot(repeat), after);
  assert.equal(repeat.stats.continuation, 0);
});

test('missing or damaged handout coordinates never authorize a payment search', async t => {
  const { w, id, service, reads } = settlement(t);
  for (const change of ['DELETE FROM write_coordinates', ...[
    'expected_nonce=9', "expected_nonce=''", "payload='{'", "saved_at='bad'", "target='other'",
    "from_address='other'", "network='other'", "amount_os='2'", "payload_hash='other'",
  ].map(edit => 'UPDATE write_coordinates SET ' + edit)]) {
    w.db.exec('SAVEPOINT damage');
    w.db.exec(change);
    const before = snapshot(w);
    assert.deepEqual((await service.protocolRecheck(owner(id))).verification, { outcome: 'not_matched_yet' }, change);
    assert.deepEqual(snapshot(w), before);
    w.db.exec('ROLLBACK TO damage; RELEASE damage');
  }
  assert.deepEqual(reads, []);
  assert.equal(w.stats.continuation, 0);
});

test('a saved two-sided blocker retains its own guidance and an ordinary blocker keeps the Phase 0 refusal', async t => {
  for (const two of [true, false]) {
    const w = world(t, paymentDirectory(t));
    const id = w.approved('held', undefined, two);
    // The product saves the request mark on a two-sided order only.
    if (!two) w.db.prepare("UPDATE operations SET state = json_remove(state, '$.protocol.paymentRequest') WHERE id = ?").run(id);
    assert.ok((await w.service().prepareHandoff(w.args(id))).payload);
    const before = snapshot(w);
    for (const active of [true, false]) {
      if (!active) delete w.protocol.vetStep;
      await assert.rejects(w.service().prepare(w.prepare('next')), { code: 'unresolved_payment', message: two
        ? EARLIER_PAYMENT_OPEN
        : 'another wallet operation from this wallet has an unresolved outcome; resolve it before starting a new one' });
      assert.deepEqual(snapshot(w), before);
    }
  }
});

for (const event of [false, true]) test('a two-sided approval ' + (event ? 'with a payment event recorded during the handoff is not handed out' : 'without a payment event is handed out'), async t => {
  const w = world(t, paymentDirectory(t)), id = w.approved('two-sided');
  if (event) w.protocol.nativePaymentTermsCancelled = () => { w.ops.record(id, 'payment_handoff', {}); return false; };
  const answer = await w.service().prepareHandoff(w.args(id));
  assert.deepEqual([Boolean(answer.payload), answer.refused, w.coordinates.get(id) !== null, w.get(id).status],
    event ? [false, 'payment_state_unknown', false, 'approved'] : [true, undefined, true, 'payment_handoff']);
});
