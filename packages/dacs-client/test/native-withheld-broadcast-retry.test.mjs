// A broadcast refused before anything was sent leaves the wallet and the payment free: the
// lane is finished, readback does not answer pending, and the same signed bytes (as a
// purchase retry re-issues them) go out once through a new lease without asking the node
// to confirm them again. The real transport and durable journal run in this process
// against a scripted TEST node. No network, chain or funds.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bindFixture } from './fixtures/tp1-authority-reader.mjs';
import { LANE_PREFIX, nativeWorld as world } from './helpers/native-effect-world.mjs';

// Loaded after the admission hook, which the world above installs.
const { findIssuedNativeTransfer } = await import('../src/devnet-demo/issued-readback.mjs');
const { nativePayloadDigest } = await import('../src/wallet/payload-helpers.mjs');
const { createReopenGrants } = await import('../src/wallet/withheld-reopen-grants.mjs');

const states = records => records.map(record => record.state);
const nativeRows = async w => (await w.journalEntries()).filter(([key]) => key.startsWith('devnet/native-')).map(([, row]) => [row.stage, row.hash]);

// The same signed bytes through a new lease: confirmed from the retained answer, then broadcast.
async function retry(w, tx) {
  const lease = await w.lease();
  const confirmation = await w.confirm(tx);
  await w.prepareBroadcast(lease.leaseId, tx.hash);
  return w.broadcast(confirmation);
}

test('a stop that turns true after the lane and intent writes and before the last check sends nothing and finishes the lane, also after a restart', async t => {
  const w = world(t, { bound: await bindFixture() });
  // The stop turns true as the intent record is written, inside the broadcast's dispatch and before its last check.
  const stopAtIntent = (key, value) => { if (key.startsWith('devnet/native-transfer/') && value.stage === 'broadcast-started') w.stopped = true; return false; };
  w.open({}, { journal: w.faultyJournal(stopAtIntent) });
  const lease = await w.lease(), tx = w.signedTransfer(1), confirmation = await w.confirm(tx);
  await w.prepareBroadcast(lease.leaseId, tx.hash);
  await assert.rejects(w.broadcast(confirmation), { code: 'writes_stopped' });
  assert.deepEqual(w.node.broadcasts, []);
  assert.deepEqual(states(await w.records(tx)).slice(-3), ['signed', 'dispatch-started', 'dispatch-withheld']);
  assert.deepEqual(await nativeRows(w), [['failed', tx.hash], ['failed', tx.hash]]);
  await w.restart({});
  w.stopped = false;
  const read = await w.transport().binding({ phase: 'readback', address: w.address, hash: tx.hash });
  assert.equal(read.disposition, 'failed');
  assert.equal(read.resolved, false);
  assert.equal((await retry(w, tx)).result, 200);
  assert.equal(w.node.confirms, 1, 'the node is asked to confirm the bytes once');
  assert.deepEqual(w.node.broadcasts, [tx.hash]);
});

// The Agreement transport with the first transfer withheld at the last check; `cut(key, value)` picks a journal write that fails.
async function withheldWorld(t, cut = () => false) {
  const w = world(t, { bound: await bindFixture(), agreement: true });
  let stopping = true;
  const fails = (key, value) => {
    if (stopping && key.startsWith('devnet/native-transfer/') && value.stage === 'broadcast-started') w.stopped = true;
    return cut(key, value);
  };
  w.open({}, { journal: w.faultyJournal(fails) });
  const lease = await w.lease(), tx = w.signedTransfer(1), confirmation = await w.confirm(tx);
  await w.prepareBroadcast(lease.leaseId, tx.hash);
  await assert.rejects(w.broadcast(confirmation), { code: 'writes_stopped' });
  stopping = false;
  return { w, tx };
}

// The payment lookup a recheck makes for the purchase whose handoff saved the transfer `tx` signs.
const lookup = (w, tx) => findIssuedNativeTransfer({ sourceCapability: w.transport(), operation: { id: 'TEST-purchase', status: 'payment_handoff' },
  coordinates: { from: w.address, expectedNonce: tx.content.nonce, target: tx.content.to, amountOs: tx.content.amount, reportedTxHash: null, payload: { content: tx.content } } });

test('the payment lookup finds a transfer this transport withheld, also after a restart, and a reopen then sends the same bytes', async t => {
  const { w, tx } = await withheldWorld(t);
  const withheld = async () => { const found = await lookup(w, tx); return [found.status, found.hash, found.journalStage]; };
  assert.deepEqual(await withheld(), ['issued', tx.hash, 'failed']);
  const grants = createReopenGrants();
  await w.restart({}, { reopenGrants: { consume: grants.consume } });
  assert.deepEqual(await withheld(), ['issued', tx.hash, 'failed']);
  assert.deepEqual(w.node.broadcasts, []);
  w.stopped = false;
  const { operationId, lane } = (await w.records(tx))[0];
  await w.transport().reopenWithheldBroadcast({ capability: grants.register({ operationId, lane, hash: tx.hash }), signRpc: w.signRpc });
  assert.deepEqual(w.node.broadcasts, [tx.hash]);
  const found = await lookup(w, tx);
  assert.deepEqual([found.status, found.hash, found.journalStage], ['issued', tx.hash, 'broadcast-accepted']);
  await w.restart({});
  assert.equal((await lookup(w, tx)).status, 'issued');
});

test('a withheld transfer is found by the payment lookup, and one the source keeps as cancelled is never sent by a reopen or a retry after a restart', async t => {
  const { w, tx } = await withheldWorld(t);
  w.stopped = false;
  assert.equal((await lookup(w, tx)).status, 'issued');
  const ended = await w.transport().cancelNativeTransfer({ address: w.address, operationId: 'TEST-purchase', payload: { content: tx.content }, unissued: async () => true });
  assert.deepEqual(ended, { cancelled: true, claimed: null });
  const grants = createReopenGrants();
  await w.restart({}, { reopenGrants: { consume: grants.consume } });
  const { operationId, lane } = (await w.records(tx))[0];
  await assert.rejects(w.transport().reopenWithheldBroadcast({ capability: grants.register({ operationId, lane, hash: tx.hash }), signRpc: w.signRpc }), { code: 'payment_cancelled' });
  await assert.rejects(retry(w, tx), { code: 'payment_cancelled' });
  assert.deepEqual(w.node.broadcasts, []);
});

test('the payment lookup holds an interrupted lane update until readback repairs it', async t => {
  const { w, tx } = await withheldWorld(t, (key, value) => value.stage === 'failed' && key.startsWith(LANE_PREFIX));
  const { nonce, to, amount } = tx.content;
  const transfer = { nonce, to, amountOs: amount, payloadDigest: await nativePayloadDigest(tx.content) };
  const sign = t.mock.method(w, 'signedTransfer'), signRpc = t.mock.method(w, 'signRpc');
  const snapshot = async () => JSON.stringify(await w.journalEntries());
  const before = await snapshot();
  w.stopped = false;
  const split = async () => {
    assert.deepEqual((await nativeRows(w)).map(([stage]) => stage).sort(), ['broadcast-started', 'failed']);
    assert.equal(await snapshot(), before);
    // The lookup reports the failed intent. The lane still holds the interrupted broadcast.
    assert.deepEqual(await lookup(w, tx), { status: 'issued', hash: tx.hash, signedTransaction: tx, journalStage: 'failed' });
    assert.equal(await snapshot(), before);
    const { binding, pending } = await w.transport().binding({ phase: 'bind', address: w.address });
    assert.deepEqual(pending, { hash: tx.hash, nonce, stage: 'broadcast-started' });
    await assert.rejects(w.signature(binding, w.address, transfer), { code: 'outcome_unknown' });
    assert.equal(await snapshot(), before);
    assert.deepEqual([sign.mock.callCount(), signRpc.mock.callCount(), w.node.confirms], [0, 0, 1]);
    assert.deepEqual(w.node.broadcasts, []);
  };
  await split();
  await w.restart({});
  await split();
  const read = await w.transport().binding({ phase: 'readback', address: w.address, hash: tx.hash });
  assert.equal(read.disposition, 'failed');
  assert.equal(read.resolved, false);
  assert.deepEqual(await nativeRows(w), [['failed', tx.hash], ['failed', tx.hash]]);
  assert.equal((await lookup(w, tx)).status, 'issued');
  await w.restart({});
  assert.equal((await lookup(w, tx)).status, 'issued');
  assert.deepEqual(w.node.broadcasts, []);
});

test('the payment lookup keeps a withheld transfer issued when the write that finishes both rows failed', async t => {
  const { w, tx } = await withheldWorld(t, (key, value) => value.stage === 'failed');
  assert.deepEqual(w.node.broadcasts, []);
  assert.equal((await lookup(w, tx)).status, 'issued');
  await w.restart({});
  assert.equal((await lookup(w, tx)).status, 'issued');
});

test('the payment lookup refuses a withheld transfer whose later send stopped between its lane row and its intent row', async t => {
  let resending = false, legacy;
  const { w, tx } = await withheldWorld(t, (key, value) => {
    if (resending && key.startsWith('devnet/native-transfer/') && value.stage === 'broadcast-started') legacy = value;
    return Boolean(legacy);
  });
  w.stopped = false;
  resending = true;
  await assert.rejects(retry(w, tx));
  assert.deepEqual(await nativeRows(w), [['failed', tx.hash], ['failed', tx.hash]]);
  await w.plant((await w.records(tx))[0].lane, legacy);
  assert.deepEqual((await nativeRows(w)).map(([stage]) => stage).sort(), ['broadcast-started', 'failed']);
  assert.deepEqual(w.node.broadcasts, []);
  await assert.rejects(lookup(w, tx), { code: 'payment_recovery_uncertain' });
});

test('a stale broadcast claim is refused when the clock steps back from the confirmed payment lease expiry', async t => {
  const w = world(t, { bound: await bindFixture(), agreement: true });
  const now = t.mock.fn(Date.now);
  w.open({}, { now });
  const previous = await w.lease();
  await w.release(previous.leaseId);
  const tx = w.signedTransfer(1), { nonce, to, amount } = tx.content;
  const transfer = { nonce, to, amountOs: amount, payloadDigest: await nativePayloadDigest(tx.content) };
  const lease = await w.signature(await w.bind(), w.address, transfer);
  await w.confirm(tx);
  now.mock.mockImplementation(() => lease.expiresAt - 1);
  now.mock.mockImplementationOnce(() => lease.expiresAt);
  await assert.rejects(w.prepareBroadcast(previous.leaseId, tx.hash), { code: 'network_binding_required' });
  assert.equal((await w.prepareBroadcast(lease.leaseId, tx.hash)).leaseId, lease.leaseId);
  assert.deepEqual(w.node.broadcasts, []);
});

test('after an acknowledged confirmation, a broadcast refused because its lease expired leaves the payment payable: the same bytes go out once through a new lease', async t => {
  const w = world(t, { bound: await bindFixture() });
  let skew = 0;
  w.open({}, { now: () => Date.now() + skew });
  const lease = await w.lease(), tx = w.signedTransfer(1);
  await w.confirm(tx);
  skew = 31000;
  await assert.rejects(w.prepareBroadcast(lease.leaseId, tx.hash));
  assert.deepEqual(states(await w.records(tx)), ['signed', 'confirm-started', 'confirm-acknowledged']);
  assert.equal((await retry(w, tx)).result, 200);
  assert.equal(w.node.confirms, 1, 'the node is asked to confirm the bytes once');
  assert.deepEqual(w.node.broadcasts, [tx.hash]);
});
