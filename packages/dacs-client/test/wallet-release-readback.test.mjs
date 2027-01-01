import { networkInfoWithoutHashRule } from './helpers/network-info.mjs';
import { nativeSendEdits } from '../../../test/helpers/node-transaction-answer.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import './helpers/wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld } = await import('./helpers/retained-native-lane-world-two-sided.mjs');
const { savedTwoSidedHandoff, readbackService } = await import('./helpers/saved-two-sided-handoff.mjs');
const other = 'a1'.repeat(32);
const verify = (w, p) => w.service.verifyDeal({ accountId: w.accountId, operationId: p.operationId });
const cancel = (w, p) => w.service.cancel({ accountId: w.accountId, operationId: p.operationId });
const blocked = (w) => assert.rejects(w.handOff('TEST-blocked', { createNonce: 1 }), { code: 'unresolved_payment' });
async function issued(t) {
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true, nonceSlotProof: 'account' });
  const p = await w.handOff('TEST-issued', { createNonce: 1 });
  const { hash } = await w.sendRecorded(p);
  return { w, p, hash };
}
async function checkedPayment(t) {
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true, nonceSlotProof: 'account' });
  const p = savedTwoSidedHandoff(w, await w.issue('TEST-issued', { createNonce: 1 }));
  const restart = w.restart;
  w.restart = async () => { await restart(); w.service = readbackService(w); };
  w.service = readbackService(w);
  const { hash } = await w.sendRecorded(p);
  return { w, p, hash };
}
async function stages(w, hash) {
  const lane = (await w.durable.entries()).find(([key, row]) => key.startsWith('devnet/native-wallet/') && row.hash === hash);
  return [(await w.durable.get('devnet/native-transfer/' + hash)).stage, lane[1].stage];
}

test('an ordinary payment with its own final failure proof resolves on readback', async t => {
  const { w, p, hash } = await issued(t);
  assert.equal(w.operation(p).terms.protocol.partyCheck, undefined);
  w.node.set(p, { hash, mode: 'failed' });
  w.chainNonce = 1;
  const result = await w.native.source.binding({ phase: 'readback', address: w.wallet.address, hash, failedNonceFence: 1 });
  assert.deepEqual([result.disposition, result.resolved], ['failed', true]);
  assert.equal(w.sends(), 0);
});

test('an ordinary handoff keeps an unconfirmed report and can replace it before settlement', async t => {
  const { w, p, hash } = await issued(t);
  w.node.set(p, { hash: other });
  w.native.transaction.content.amount = '1';
  w.native.transaction.content.data[1].args[1] = '1';
  assert.equal((await w.reportPortal(p, other)).operation.status, 'broadcast_reported');
  w.node.set(p, { hash, mode: 'pending' });
  assert.equal((await w.reportPortal(p, hash)).verification.outcome, 'awaiting_inclusion');
  assert.equal(w.coordinates.get(p.operationId).reportedTxHash, hash);
  assert.equal(w.coordinates.get(p.operationId).verifiedAt, null);
  await w.restart();
  w.node.set(p, { hash });
  assert.equal((await verify(w, p)).operation.status, 'settled_verified');
  const before = w.native.writes.length;
  await w.native.source.binding({ phase: 'readback', address: w.wallet.address, hash });
  assert.equal(w.native.writes.slice(before).filter(key => key.startsWith('devnet/native-')).length, 2);
  await assert.rejects(w.handOff('TEST-after', { createNonce: 3 }), { code: 'open_paid_order' });
  assert.equal(w.sends(), 0);
});

test('a failed entry and a different transaction both leave the signed payment held', async (t) => {
  const { w, p, hash } = await checkedPayment(t);
  w.networkInfo = networkInfoWithoutHashRule();
  w.node.set(p, { hash, mode: 'failed' });
  w.chainNonce = 1;
  const request = { phase: 'readback', address: w.wallet.address, hash };
  const failed = await w.native.source.binding({ ...request, failedNonceFence: 1 });
  assert.deepEqual([failed.disposition, failed.resolved], ['failed', false]);
  w.node.set(p, { hash: other });
  await assert.rejects(w.native.source.binding({ ...request, consumedByHash: other }), { code: 'readback_unverified' });
  assert.deepEqual(await stages(w, hash), ['broadcast-accepted', 'broadcast-accepted']);
  w.node.set(p, { hash });
  assert.equal((await w.native.source.binding(request)).disposition, 'included');
  assert.deepEqual(await stages(w, hash), ['observed', 'observed']);
  assert.equal(w.sends(), 0);
});

test('a failed payment stays uncertain through a cancel and restart, a declined handoff can end', async (t) => {
  const { w, p, hash } = await checkedPayment(t);
  w.networkInfo = networkInfoWithoutHashRule();
  w.node.set(p, { hash, mode: 'failed' });
  assert.equal((await w.reportPortal(p, hash)).verification.outcome, 'execution_failed');
  for (const nonce of [1, 2, 10002]) {
    w.chainNonce = nonce;
    assert.equal((await cancel(w, p)).cancelled, false);
    await w.restart();
    assert.equal(w.operation(p).status, 'payment_uncertain');
    assert.deepEqual(await stages(w, hash), ['broadcast-accepted', 'broadcast-accepted']);
  }
  await blocked(w);
  w.node.set(p, { hash });
  assert.equal((await verify(w, p)).operation.status, 'settled_verified');
  const next = await w.handOff('TEST-declined', { createNonce: 3 }, p);
  assert.equal((await cancel(w, next)).cancelled, true);
  assert.equal(w.sends(), 0);
});

test('an account setting and a different confirmed payment leave the purchase open', async (t) => {
  const { w, p, hash } = await checkedPayment(t);
  const { from, target } = w.coordinates.get(p.operationId);
  const different = w.signedTransfer(p, { amount: '1', data: ['native', { nativeOperation: 'send', args: [target, '1'] }],
    gcr_edits: nativeSendEdits({ payer: from, payee: target, amount: '1' }) });
  w.node.set(p, different);
  const checked = await w.reportPortal(p, different.hash);
  assert.equal(checked.operation.status, 'payment_uncertain');
  await w.restart();
  await assert.rejects(w.reportPortal(p, 'c3'.repeat(32)), { code: 'hash_conflict' });
  assert.equal(w.coordinates.get(p.operationId).verifiedAt, null);
  await blocked(w);
  assert.deepEqual(await stages(w, hash), ['broadcast-accepted', 'broadcast-accepted']);
  w.node.set(p, { hash });
  assert.equal((await w.reportPortal(p, hash)).operation.status, 'settled_verified');
  assert.equal(w.sends(), 0);
});

for (const cut of ['intent', 'lane', 'settlement']) {
  test(`restart after saving the ${cut} keeps one paid purchase and sends nothing`, async (t) => {
    const { w, p, hash } = await checkedPayment(t);
    w.node.set(p, { hash, mode: 'pending' });
    await w.reportPortal(p, hash);
    const child = spawnSync(process.execPath, [fileURLToPath(new URL('./fixtures/release-readback-child.mjs', import.meta.url)),
      w.directory, w.wallet.address, p.operationId, hash, cut], { encoding: 'utf8' });
    assert.equal(child.signal, 'SIGKILL', child.stderr);
    await w.restart();
    assert.deepEqual(await stages(w, hash), ['observed', cut === 'intent' ? 'broadcast-accepted' : 'observed']);
    if (cut === 'settlement') assert.equal(w.operation(p).status, 'settled_verified');
    else {
      assert.equal(w.operation(p).status, 'broadcast_reported');
      await blocked(w);
      assert.notEqual((await verify(w, p)).verification.outcome, 'verified');
    }
    w.node.set(p, { hash });
    await Promise.all([verify(w, p), verify(w, p)]);
    assert.deepEqual(await stages(w, hash), ['observed', 'observed']);
    assert.equal(w.history(p).filter((event) => event.type === 'settled_verified').length, 1);
    assert.equal(w.coordinates.get(p.operationId).reportedTxHash, hash);
    assert.equal(w.native.writes.filter((key) => key.startsWith('devnet/native-')).length, cut === 'intent' ? 1 : 0);
    assert.equal(w.sends(), 0);
    await w.handOff('TEST-after', { createNonce: 3 }, p);
  });
}

test('a confirmed tuple without the saved signature cannot settle or replace a report', async t => {
  const { w, p, hash } = await checkedPayment(t);
  const { from: payer, target: payee, amountOs } = w.coordinates.get(p.operationId);
  const observation = { status: 'included', sourceDisposition: 'included', txHash: other, payer, payee, amountOs, blockNumber: 7 };
  w.node.answer(other, { observation, body: { ...w.signedTransfer(p), hash: other, status: 'confirmed', blockNumber: 7 } });
  assert.equal((await w.reportPortal(p, other)).verification.outcome, 'transaction_unconfirmed');
  await w.restart();
  assert.equal(w.operation(p).status, 'broadcast_reported');
  assert.equal(w.coordinates.get(p.operationId).reportedTxHash, other);
  assert.equal(w.coordinates.get(p.operationId).verifiedAt, null);
  await blocked(w);
  assert.equal(w.sends(), 0);
  const key = 'devnet/native-transfer/' + hash;
  const row = await w.durable.get(key);
  const [lane] = (await w.durable.entries()).find(([name, value]) => name.startsWith('devnet/native-wallet/') && value.hash === hash);
  const damaged = { ...row, signedTransaction: { ...row.signedTransaction, signature: null } };
  for (const name of [key, lane]) await w.durable.put(name, damaged);
  await assert.rejects(w.reportPortal(p, hash), { code: 'hash_conflict' });
  for (const name of [key, lane]) await w.durable.put(name, row);
  const before = w.rows(), held = async () => {
    assert.equal(w.rows(), before);
    assert.deepEqual(await stages(w, hash), ['broadcast-accepted', 'broadcast-accepted']);
    assert.equal(w.sends(), 0);
  };
  w.node.set(p, { hash, mode: 'pending' });
  await assert.rejects(w.reportPortal(p, hash), { code: 'hash_conflict' });
  await held();
  w.node.set(p, { hash });
  const read = w.chain.getTransaction;
  w.chain.getTransaction = async id => ({ ...await read(id), blockNumber: 8 });
  await assert.rejects(w.reportPortal(p, hash), { code: 'hash_conflict' });
  await held();
  w.chain.getTransaction = read;
  const issuedFor = w.protocol.readIssuedPaymentForHandoff;
  for (const unreadable of [{ status: 'issued' }, null]) {
    const service = w.serviceWith({ ...w.protocol,
      readIssuedPaymentForHandoff: async (op, options) => options?.expectedHash === hash ? unreadable : issuedFor(op, options) }, { withStop: false });
    await assert.rejects(service.reportWalletResult({ operationId: p.operationId, token: p.token, txHash: hash }), { code: 'hash_conflict' });
    await held();
  }
  await assert.rejects(w.reportPortal(p, 'c3'.repeat(32)), { code: 'hash_conflict' });
  await held();
  assert.equal((await w.reportPortal(p, hash)).operation.status, 'settled_verified');
  assert.deepEqual(w.history(p).filter(e => e.type === 'reported_hash_replaced').map(e => e.data.previous), [other]);
  await assert.rejects(w.reportPortal(p, other), { code: 'hash_conflict' });
  assert.equal(w.sends(), 0);
});

test('missing handoff coordinates keep the wallet held after restart', async t => {
  const { w, p } = await issued(t);
  w.db.prepare('DELETE FROM write_coordinates WHERE operation_id = ?').run(p.operationId);
  await w.restart();
  // The program restores the lost details from the wallet's own journal and marks the order as uncertain.
  assert.equal((await cancel(w, p)).cancelled, false);
  assert.equal(w.operation(p).status, 'payment_uncertain');
  await blocked(w);
  assert.equal(w.sends(), 0);
});

test('replacement and settlement survive process stops as a single decision', async t => {
  const { w, p, hash } = await checkedPayment(t);
  assert.equal(w.operation(p).terms.protocol.partyCheck, 'two-sided');
  const kill = async cut => {
    const child = spawnSync(process.execPath, [fileURLToPath(new URL('./fixtures/release-readback-child.mjs', import.meta.url)),
      w.directory, w.wallet.address, p.operationId, hash, cut, other], { encoding: 'utf8' });
    assert.equal(child.signal, 'SIGKILL', child.stderr);
    await w.restart();
  };
  const events = type => w.history(p).filter(event => event.type === type);
  for (const cut of ['report', 'before-commit']) {
    await kill(cut);
    assert.equal(w.operation(p).status, 'broadcast_reported');
    const saved = w.coordinates.get(p.operationId);
    assert.deepEqual([saved.reportedTxHash, saved.verifiedAt, events('reported_hash_replaced').length], [other, null, 0]);
    assert.deepEqual(await stages(w, hash), ['broadcast-accepted', 'broadcast-accepted']);
    await blocked(w);
  }
  await kill('after-commit');
  assert.equal(w.operation(p).status, 'settled_verified');
  assert.equal(w.coordinates.get(p.operationId).reportedTxHash, hash);
  await blocked(w);
  for (const cut of ['unavailable', 'intent', 'lane']) {
    await kill(cut);
    assert.deepEqual(await stages(w, hash), [cut === 'unavailable' ? 'broadcast-accepted' : 'observed', cut === 'lane' ? 'observed' : 'broadcast-accepted']);
    assert.equal(w.coordinates.get(p.operationId).observation.nativeNonceResolved, undefined);
    assert.equal(events('native_nonce_pending').length, 1);
    await blocked(w);
  }
  await kill('resolved');
  assert.equal(w.coordinates.get(p.operationId).observation.nativeNonceResolved, true);
  w.node.set(p, { hash });
  assert.equal((await verify(w, p)).verification.outcome, 'verified');
  assert.equal(events('native_nonce_resolved').length, 1);
  assert.deepEqual(events('reported_hash_replaced').map(e => [e.data.previous, e.data.txHash]), [[other, hash]]);
  assert.equal(events('settled_verified').length, 1);
  assert.deepEqual(await stages(w, hash), ['observed', 'observed']);
  await w.handOff(['TEST', 'next'].join('-'), { createNonce: 3 }, p);
  assert.equal(w.sends(), 0);
});
