await import('../../../test/wire/privateProfile.mjs');
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
const { settlement } = await import('./helpers/settlement-readback.mjs');

const worker = fileURLToPath(new URL('./fixtures/pay-settlement-cut.mjs', import.meta.url));

test('the first committed two-sided settlement already has its transfer when the reader dies', async t => {
  for (const cut of ['after', 'before']) {
    const { w, id, own, service } = settlement(t, { proof: true });
    w.checks.finalResultFrom = 0;
    const directory = dirname(w.db.prepare('PRAGMA database_list').get().file);
    const child = spawnSync(process.execPath, [worker, directory, id, cut], { input: JSON.stringify(own), encoding: 'utf8' });
    assert.equal(child.signal, 'SIGKILL', child.stderr);
    const committed = cut === 'after';
    const transfer = { txHash: own.hash, blockNumber: 103 };
    assert.equal(w.get(id).status, committed ? 'settled_verified' : 'broadcast_reported');
    assert.equal(Boolean(w.coordinates.get(id).verifiedAt), committed);
    assert.deepEqual(w.get(id).state.protocol.transfer, committed ? transfer : undefined);
    const request = { operationId: id, token: w.ops.handoffTokenFor(id) };
    for (let tab = 0; tab < 2; tab++) {
      const result = await service.protocolRecheck({ ...request, txHash: 'f'.repeat(64) });
      assert.equal(result.operation.status, 'settled_verified');
      assert.deepEqual(result.operation.state.protocol.transfer, transfer);
      assert.equal(result.operation.state.protocol.stage, 'payment-observed');
      assert.equal(w.coordinates.get(id).reportedTxHash, own.hash);
      assert.equal(w.event(id, 'settled_verified').length, 1);
      assert.equal(w.event(id, 'protocol_native_transfer_observed').length, 0);
      assert.equal(w.stats.nonce, 0);
    }
    const next = w.approved('next', own.content.from);
    assert.equal(w.get(next).state.protocol.transfer, undefined);
    assert.equal(w.coordinates.get(next), null);
  }
});
