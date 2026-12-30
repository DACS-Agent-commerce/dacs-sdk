// A confirmation retained before the process died: after the restart its exact bytes and
// gas are still the transaction's, nothing is broadcast on its own, and a new lease is
// answered from it without asking the node again. The real transport and durable
// journal run in this process against a scripted TEST node. No network, chain or funds.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bindFixture } from './fixtures/tp1-authority-reader.mjs';
import { nativeWorld as world } from './helpers/native-effect-world.mjs';

const fees = (network, rpc, additional) => ({ fees: { network_fee: network, rpc_fee: rpc, additional_fee: additional } });

test('a confirmation retained before a restart keeps its bytes and gas, and the restart broadcasts nothing', async t => {
  const w = world(t, { bound: await bindFixture() });
  w.open({});
  w.node.gas = fees('1000000000', '1000000000', '0');
  const lease = await w.lease(), tx = w.signedTransfer(1), confirmation = await w.confirm(tx);
  await w.restart({});
  const retained = (await w.records(tx)).findLast(record => record.state === 'confirm-acknowledged');
  assert.deepEqual(retained.confirmation, confirmation, 'the confirmation is kept exactly');
  assert.deepEqual(retained.gasOperation, w.node.gas);
  assert.deepEqual(w.node.broadcasts, []);
  // The old lease died with the process: its confirmation cannot be broadcast.
  await assert.rejects(w.prepareBroadcast(lease.leaseId, tx.hash), { code: 'network_binding_required' });
  await assert.rejects(w.broadcast(confirmation), { code: 'network_binding_required' });
  assert.deepEqual(w.node.broadcasts, []);
});

test('after a restart a new lease is answered from the retained confirmation without asking the node again, and the bytes are sent once', async t => {
  const w = world(t, { bound: await bindFixture() });
  w.open({});
  await w.lease();
  const tx = w.signedTransfer(1), first = await w.confirm(tx);
  await w.restart({});
  const lease = await w.lease();
  assert.deepEqual(await w.confirm(tx), first);
  assert.equal(w.node.confirms, 1);
  assert.deepEqual((await w.records(tx)).map(record => record.state), ['signed', 'confirm-started', 'confirm-acknowledged']);
  await w.prepareBroadcast(lease.leaseId, tx.hash);
  await w.broadcast(first);
  assert.deepEqual(w.node.broadcasts, [tx.hash]);
});

test('the signature lease takes its time from this journal and this payment, including after a restart', async t => {
  const { setPaymentTime } = await import('../src/wallet/payment-time.mjs');
  const w = world(t, { bound: await bindFixture(), agreement: true });
  const transfer = { nonce: 1, to: '0x' + '7'.repeat(64), amountOs: '100', payloadDigest: 'a'.repeat(64) };
  w.open({});
  const lease = async () => w.transport().binding({ phase: 'signature', address: w.address, transfer, binding: await w.bind() });
  let left = 1234;
  setPaymentTime(w.journal(), w.address, transfer.payloadDigest, () => left);
  const grant = await lease();
  assert.equal(grant.signWithinMs, left);
  await w.release(grant.leaseId);
  left = 0;
  await assert.rejects(lease(), { code: 'pay_time_over' });
  left = 1234;
  await w.restart({});
  await assert.rejects(lease(), { code: 'pay_time_over' });
  assert.equal(w.fence.acquired, w.fence.released);
  assert.deepEqual(w.node.broadcasts, []);
});

test('a withheld payment closed during connection acquisition gets no lease or RPC signature', async t => {
  const { bindPaymentLane } = await import('../src/wallet/payment-proof-lane.mjs');
  const { createReopenGrants } = await import('../src/wallet/withheld-reopen-grants.mjs');
  const w = world(t, { bound: await bindFixture(), agreement: true });
  const grants = createReopenGrants();
  w.open({}, { reopenGrants: { consume: grants.consume } });
  w.node.gas = fees('1000000000', '1000000000', '0');
  const tx = w.signedTransfer(1), lease = await w.lease();
  await w.confirm(tx);
  await w.release(lease.leaseId);
  const { operationId, lane, kind, paidWrite, debitOs, pinVersion, artifactHash } = (await w.records(tx)).find(r => r.state === 'signed');
  const pass = { operationId, lane, kind, paidWrite, debitOs, pinVersion, artifactHash, passId: 'held' };
  await w.history.append({ ...pass, state: 'dispatch-started' });
  await w.history.append({ ...pass, state: 'dispatch-withheld', cause: { code: 'writes_stopped' } });
  const row = { stage: 'broadcast-started', hash: tx.hash, nonce: 1, signedTransaction: tx };
  await w.plant(lane, row);
  await w.plant('devnet/native-transfer/' + tx.hash, row);
  let reads = 0, signatures = 0;
  bindPaymentLane({}, w.transport(), { prepare: () => ({
    all: () => [{ id: 'one', from_address: w.address, payload: JSON.stringify(tx) }],
    get: () => ({ status: ++reads === 1 ? 'payment_uncertain' : 'cancelled', reported_tx_hash: tx.hash,
      target: tx.content.to, amount_os: '2500000000' }),
  }) });
  const capability = grants.register({ operationId, lane, hash: tx.hash });
  await assert.rejects(w.transport().reopenWithheldBroadcast({ capability, signRpc: async () => { signatures++; } }), { code: 'outcome_unknown' });
  assert.equal(reads, 2);
  assert.equal(signatures, 0);
  assert.deepEqual(w.node.broadcasts, []);
});
