await import('../../../test/wire/privateProfile.mjs');
import assert from 'node:assert/strict';
import test from 'node:test';
import { dirname } from 'node:path';
const { settlement } = await import('./helpers/settlement-readback.mjs');
const { world } = await import('./helpers/payment-proof-world.mjs');

const { paymentReceipts } = await import('../src/dacs/purchase-completion.mjs');

for (const stopped of [false, true]) {
  test('the owner records the confirmed transfer once ' + (stopped ? 'after a stop before seller continuation' : 'in the settlement commit'), async t => {
    const { w, id, service, own, verify } = settlement(t);
    const path = dirname(w.db.prepare('PRAGMA database_list').get().file);
    w.checks.finalResultFrom = 'not-active';
    const owner = { accountId: 'account', operationId: id };
    if (stopped) {
      const resume = w.protocol.recheck;
      const interrupted = new Error('stop before the seller request');
      w.protocol.recheck = () => { throw interrupted; };
      await assert.rejects(verify(own.hash), interrupted);
      w.protocol.recheck = resume;
      assert.equal(w.get(id).status, 'settled_verified');
      assert.equal(w.get(id).state.protocol.transfer, undefined);
    }
    const before = w.get(id).state.protocol;
    const expected = { txHash: own.hash, blockNumber: 103 };
    w.db.exec(`CREATE TEMP TABLE settled(transfer TEXT);
      CREATE TEMP TRIGGER observe_settlement AFTER UPDATE OF status ON operations
      WHEN OLD.status <> 'settled_verified' AND NEW.status = 'settled_verified'
      BEGIN INSERT INTO settled VALUES(json_extract(NEW.state, '$.protocol.transfer')); END;`);
    const result = await service.protocolRecheck(owner);
    assert.equal(result.operation.status, 'settled_verified');
    assert.equal(result.verification.outcome, 'verified');
    if (!stopped) assert.deepEqual(JSON.parse(w.db.prepare('SELECT transfer FROM settled').get().transfer), expected);
    const saved = w.get(id);
    assert.deepEqual(saved.state.protocol, { ...before, transfer: expected, stage: 'payment-observed',
      revision: (before.revision ?? 0) + 1, progressGeneration: (before.progressGeneration ?? before.revision ?? 0) + 1 });
    const receipts = paymentReceipts({ operation: saved, coordinates: w.coordinates.get(id), history: w.ops.history(id) });
    assert.equal(receipts.payment.txHash, own.hash);
    if (!stopped) assert.equal(receipts.paymentRecovery.txHash, own.hash);
    assert.equal(w.stats.continuation, 0);
    const history = w.ops.history(id);
    const again = world(t, path);
    again.checks.finalResultFrom = 'not-active';
    const reopened = again.service();
    for (let n = 0; n < 2; n++) {
      const repeat = await reopened.protocolRecheck(owner);
      assert.deepEqual(repeat.operation.state.protocol, saved.state.protocol);
      assert.deepEqual(again.ops.history(id), history);
      assert.equal(again.stats.continuation, 0);
    }
    const next = again.approved('next', saved.terms.buyer.wallet);
    assert.equal((await reopened.protocolRecheck({ ...owner, operationId: next })).verification, null);
    assert.equal(again.get(next).state.protocol.transfer, undefined);
  });
}
