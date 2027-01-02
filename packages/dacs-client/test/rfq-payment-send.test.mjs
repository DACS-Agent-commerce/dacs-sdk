// The payment of a negotiated price with the Node wallet, over the world of helpers/rfq-payment-world.mjs.
import assert from 'node:assert/strict';
import test from 'node:test';
import { nodeDrop } from '../../../test/helpers/dropped-status.mjs';
import { nodeTransactionAnswer } from '../../../test/helpers/node-transaction-answer.mjs';
import { checking, checkPaymentEvents, end, generatedAt, halt, knownBuild, networkInfo, paymentLaneHeld, pins, purpose, RECHECK, sent, settledAt, T0, wallet, WITHDRAWN, world } from './helpers/rfq-payment-world.mjs';

test('One approval gives one signature, one confirmation and one broadcast, and the readback settles it', async t => {
  assert.equal(T0 < generatedAt, true);
  const f = await world(t), w = await f.open(), seen = [];
  f.s.onAuthority = ({ phase }) => { seen.push([phase, w.saved().stage]); };
  const proof = await w.approved(), paid = await w.step('pay', proof);
  assert.deepEqual(sent(f), [1, 1, 1]);
  const { hash } = f.node.broadcasts[0];
  assert.deepEqual(paid, { ok: true, value: { stage: 'checking', txHash: hash } });
  assert.deepEqual(seen, [['sign', 'handed'], ['confirmTx', 'issued'], ['broadcastTx', 'issued']]);
  assert.equal(f.s.asked.length, 1);
  // A repeat of the payment step after the handoff only reads back.
  const settled = settledAt(hash);
  for (const action of ['pay', 'recover', 'pay', 'offer', 'recover']) assert.deepEqual(await w.step(action, proof), settled);
  assert.equal(w.read().status, 'settled_verified');
  assert.ok(w.coords().verifiedAt);
  const saved = w.saved(), { amountOs, feeOs } = saved.target;
  assert.deepEqual([saved.stage, saved.holdOs, saved.chargeOs, saved.used], ['settled', '0', String(BigInt(amountOs) + BigInt(feeOs)), true]);
  assert.deepEqual(sent(f), [1, 1, 1]);
});

test('After a lost answer and a restart the payment is only read back', async t => {
  const f = await world(t), w = await f.open(), proof = await w.approved();
  f.node.mode = 'drop';
  const paid = await w.step('pay', proof), { hash } = f.node.broadcasts[0];
  assert.deepEqual(paid, { ok: true, value: { stage: 'checking', txHash: hash } });
  f.node.mode = 'accept';
  const second = await w.restart();
  for (const action of ['pay', 'recover']) assert.deepEqual(await second.step(action, proof), settledAt(hash));
  assert.deepEqual(sent(f), [1, 1, 1]);
});

test('A payment that was read back before its proof was saved still settles', async t => {
  const f = await world(t), w = await f.open(), proof = await w.approved(), { source, composed: { journal } } = w;
  f.node.mode = 'drop';
  await w.step('pay', proof);
  f.node.mode = 'accept';
  const { hash } = f.node.broadcasts[0], own = 'devnet/native-transfer/' + hash;
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal((await source.binding({ phase: 'readback', address: wallet, hash })).disposition, 'included');
  const kept = await journal.get(own), lane = async () => (await journal.entries()).find(([key]) => key.startsWith('devnet/native-wallet/'))[1];
  assert.equal(kept.stage, 'observed');
  assert.notEqual((await lane()).stage, 'observed');
  assert.deepEqual(kept.networkBinding, (await lane()).networkBinding);
  await journal.put(own, { ...kept, networkBinding: { ...kept.networkBinding, bindingId: '0'.repeat(64) } });
  assert.equal((await w.step('recover', proof)).value.stage, 'checking');
  await journal.put(own, kept);
  assert.deepEqual(await w.step('recover', proof), settledAt(hash));
  assert.notEqual((await lane()).stage, 'observed', 'only the proof of the block frees the wallet');
  assert.deepEqual(sent(f), [1, 1, 1]);
});

test('A stop between the signature and the next save sends nothing, also after a restart and after the end of the time', async t => {
  for (const [stage, confirms] of [['signed', 0], ['issued', 0]]) {
    const f = await world(t), w = await f.open(), proof = await w.approved();
    halt(w, stage);
    assert.equal((await w.step('pay', proof)).value.stage, 'checking');
    assert.deepEqual(sent(f), [1, confirms, 0], stage);
    const second = await w.restart();
    f.s.ahead = end - generatedAt + 60_000;
    for (const action of ['pay', 'recover', 'offer', 'recover']) assert.equal((await second.step(action, proof)).value.stage, 'checking');
    assert.deepEqual(sent(f), [1, confirms, 0], stage);
    assert.notEqual(second.saved().holdOs, '0');
    assert.equal(second.read().status, 'payment_handoff');
  }
});

test('The time limit and a host stop hold the signature, the confirmation and the broadcast', async t => {
  for (const [phase, change, counts] of [
    ['sign', f => { f.s.ahead += 120_000; }, [0, 0, 0]], ['confirmTx', f => { f.s.ahead += 120_000; }, [1, 0, 0]], ['broadcastTx', f => { f.s.ahead += 120_000; }, [1, 1, 0]],
    ['sign', f => { f.s.stopped = true; }, [0, 0, 0]], ['confirmTx', f => { f.s.stopped = true; }, [1, 0, 0]], ['broadcastTx', f => { f.s.stopped = true; }, [1, 1, 0]],
  ]) {
    const f = await world(t), w = await f.open(), proof = await w.approved();
    f.s.onAuthority = step => { if (step.phase === phase) change(f); };
    assert.equal((await w.step('pay', proof)).value.stage, 'checking', phase);
    f.s.onAuthority = undefined;
    f.s.stopped = false;
    assert.equal((await w.step('pay', proof)).value.stage, 'checking', phase);
    assert.deepEqual(sent(f), counts, phase);
  }
});

test('A person at the terminal has two minutes for the transfer', async t => {
  for (const [ms, stage, counts] of [[115_000, 'checking', [1, 1, 1]], [120_000, undefined, [0, 0, 0]]]) {
    const f = await world(t), w = await f.open(), proof = await w.approved();
    f.s.onPreview = () => { f.s.ahead += ms; };
    const paid = await w.step('pay', proof);
    assert.deepEqual([paid.value?.stage, paid.code], [stage, stage ? undefined : 'expired'], String(ms));
    assert.deepEqual([sent(f), f.s.asked.length], [counts, 1], String(ms));
    if (stage) assert.ok(w.saved().signBefore - w.saved().offeredAt >= 120_000);
    else assert.deepEqual([w.read().status, w.coords()], ['awaiting_approval', null]);
  }
});

test('Slow checks between the steps leave each request its own time, within the end of the whole payment', async t => {
  // Five checks follow the request for the lease: two before the signature, two before the confirmation and one before the broadcast.
  // Each takes longer than one request to the node may (10 s). The wallet's connection ends 30 s after it was opened for the signature,
  // so the two checks after it must fit in there.
  for (const [ms, counts] of [[10_500, [1, 1, 1]], [32_000, [1, 0, 0]]]) {
    const f = await world(t), slow = { ms: 0 };
    const w = await f.open({ ports: { readRfqCommitment() { f.s.ahead += slow.ms; return f.commitment(); } } }), proof = await w.approved();
    slow.ms = ms;
    assert.equal((await w.step('pay', proof)).value.stage, 'checking');
    assert.deepEqual(sent(f), counts, String(ms));
  }
});

test('An open session, an unreadable node, an open key call and a used number each keep the payment held', async t => {
  const f = await world(t), w = await f.open(), proof = await w.approved();
  f.s.onAuthority = () => { throw new Error('TEST-no-authority'); };
  assert.deepEqual(await w.step('pay', proof), checking);
  assert.deepEqual(sent(f), [0, 0, 0]);
  assert.deepEqual(await w.step('recover'), checking);
  const { source } = w, nonce = w.coords().expectedNonce;
  assert.equal(paymentLaneHeld(source, wallet, nonce), true);
  f.s.ahead = end - generatedAt + 60_000;
  f.s.intercept = (_, call) => { if (call?.message === 'getAddressNonce') throw new Error('TEST-offline'); };
  assert.deepEqual(await w.step('recover'), checking);
  f.s.intercept = undefined;
  const [key, uncalled] = (await source.journal.entries()).find(([name]) => name.startsWith('devnet/payment-key/'));
  await source.journal.put(key, { ...uncalled, stage: 'key-called' });
  assert.deepEqual(await w.step('recover'), checking);
  await source.journal.put(key, uncalled);
  f.node.nonce = nonce;
  assert.deepEqual(await w.step('recover'), checking);
  assert.notEqual(w.saved().holdOs, '0');
  assert.equal(w.read().status, 'payment_handoff');
});

test('An unsigned payment ends once and gives its number back', async t => {
  const f = await world(t), w = await f.open(), proof = await w.approved();
  f.s.onAuthority = () => { throw new Error('TEST-no-authority'); };
  assert.deepEqual(await w.step('pay', proof), checking);
  const nonce = w.coords().expectedNonce;
  f.s.ahead = end - generatedAt + 60_000;
  assert.deepEqual(await w.step('recover'), { ok: false, code: 'late' });
  assert.equal(w.read().status, 'expired');
  assert.deepEqual(w.events('negotiated_payment_unsigned').map(e => e.data), [{ nonceFence: nonce - 1, payloadHash: w.coords().payloadHash }]);
  assert.deepEqual([w.saved().stage, w.saved().holdOs], ['late', '0']);
  assert.equal(paymentLaneHeld(w.source, wallet, nonce), false);
  f.s.onAuthority = undefined;
  assert.deepEqual(await w.step('recover'), { ok: false, code: 'late' });
  for (const action of ['pay', 'offer']) assert.equal((await w.step(action, proof)).ok, false);
  assert.equal(w.events('negotiated_payment_unsigned').length, 1);
  // Another payment of this wallet may go on. Without the saved proof, or for the same transfer, it stays held.
  const other = () => {
    let ended;
    checkPaymentEvents(w.source.journal, null, { pins, payer: wallet, check: (status, hash, _, unsigned) => { ended = [status, hash, unsigned]; } });
    return ended;
  };
  assert.deepEqual(other(), ['expired', w.coords().payloadHash, true]);
  w.db.prepare("UPDATE operation_events SET data = '{}' WHERE operation_id = ? AND type = 'negotiated_payment_unsigned'").run(f.operationId);
  assert.deepEqual(other(), ['expired', w.coords().payloadHash, false]);
  assert.equal(paymentLaneHeld(w.source, wallet, nonce), true);
  assert.deepEqual(sent(f), [0, 0, 0]);
});

const cancel = (f, w) => w.service.cancel({ accountId: f.accountId, operationId: f.operationId });
const heldStill = async (f, w, label) => {
  assert.equal((await w.step('recover')).value?.stage, 'checking', label);
  assert.equal((await cancel(f, w)).cancelled, false, label);
  assert.notEqual(w.saved().holdOs, '0', label);
  assert.equal(['payment_handoff', 'broadcast_reported', 'payment_uncertain'].includes(w.read().status), true, label);
  assert.equal(paymentLaneHeld(w.source, wallet, w.coords().expectedNonce), true, label);
};
// A read alone never ends the purchase.
const heldStillUnread = async w => {
  assert.equal((await w.step('recover')).value?.stage, 'checking');
  assert.equal(paymentLaneHeld(w.source, wallet, w.coords().expectedNonce), true);
};
const ended = (f, w, hash, chargeOs) => {
  assert.equal(w.read().status, 'cancelled');
  assert.equal(paymentLaneHeld(w.source, wallet, w.coords().expectedNonce), false);
  assert.equal(w.events('cancelled').length, 1);
  assert.deepEqual(w.events('payment_failure_checked').map(e => e.data), [{ txHash: hash, nonceFence: w.coords().nonceFence }]);
  const { stage, result, holdOs, chargeOs: charged } = w.saved();
  assert.deepEqual([stage, result, holdOs, charged], ['settled', { stage: 'cancelled', txHash: hash }, '0', chargeOs]);
};

test('A payment that was signed and never sent ends by the window proof for its own hash, after a stop at each saved step', async t => {
  const earlier = await world(t), paid = await earlier.open();
  await paid.step('pay', await paid.approved());
  const { hash: paidHash } = earlier.node.broadcasts[0];
  assert.equal((await paid.source.binding({ phase: 'readback', address: wallet, hash: paidHash })).disposition, 'included');
  const observed = await paid.source.journal.get('devnet/native-transfer/' + paidHash);
  assert.equal(observed.stage, 'observed');
  const rows = (await paid.source.journal.entries()).filter(([key]) => key.startsWith('devnet/native-')).map(([key]) => [key, observed]);
  for (const [stage, before] of [['signed', []], ['issued', rows]]) {
    const f = await world(t), first = await f.open();
    // The wallet's lane may still name an earlier payment of this wallet.
    for (const [key, row] of before) await first.source.journal.put(key, row);
    f.node.nonce = before.length / 2;
    const proof = await first.approved();
    halt(first, stage);
    assert.equal((await first.step('pay', proof)).value.stage, 'checking');
    let w = await first.restart();
    f.s.ahead = end - generatedAt + 60_000;
    // A closed window and a used number on an unknown build, an open window on a known one, and a node that names no searched block prove nothing.
    Object.assign(f.node, { head: 5_000, nonce: w.coords().expectedNonce, version: 'unknown' });
    await heldStill(f, w, 'unknown build');
    // A transfer that never landed leaves its number free.
    Object.assign(f.node, { head: 1, nonce: w.coords().nonceFence });
    knownBuild(f);
    await heldStill(f, w, 'open window');
    Object.assign(f.node, { head: 5_000 });
    f.s.silent = true;
    // The first cancel saves the closing block. A stop after it loses nothing.
    for (const step of ['the closing block', 'no searched block']) {
      await heldStill(f, w, step);
      w = await w.restart();
    }
    f.s.silent = false;
    // A stop before the purchase is saved leaves everything held. A stop before the payment record is saved leaves only that record.
    w.db.exec("CREATE TEMP TRIGGER stop BEFORE UPDATE ON operations WHEN NEW.status = 'cancelled' BEGIN SELECT RAISE(ABORT, 'interrupted'); END");
    assert.equal((await cancel(f, w)).cancelled, false);
    assert.deepEqual([w.read().status, w.coords().reportedTxHash, w.events('payment_failure_checked')], ['payment_handoff', null, []]);
    w = await w.restart();
    await heldStillUnread(w);
    halt(w, 'settled');
    assert.equal((await cancel(f, w)).cancelled, true);
    assert.notEqual(w.saved().holdOs, '0');
    w = await w.restart();
    const hash = w.coords().reportedTxHash;
    assert.deepEqual((await w.step('recover')).value, { stage: 'cancelled', txHash: hash });
    ended(f, w, hash, '0');
    for (const action of ['pay', 'offer']) assert.equal((await w.step(action, proof)).ok, false);
    assert.deepEqual(sent(f), [1, 0, 0]);
  }
});

test('A payment that was sent and never ran ends by the window proof for its own hash, also after a restart', async t => {
  const f = await world(t), first = await f.open(), proof = await first.approved();
  f.node.mode = 'drop';
  await first.step('pay', proof);
  const { hash } = f.node.broadcasts[0];
  f.node.applied.delete(hash);
  f.node.nonce = first.coords().nonceFence;
  knownBuild(f);
  f.s.silent = true;
  f.node.head = 5_000;
  for (const step of ['recover', 'recover']) assert.equal((await first.step(step)).value.stage, 'checking');
  f.node.head = 10_000;
  assert.equal((await first.step('recover')).value.stage, 'checking');
  assert.equal(first.read().status, 'broadcast_reported', 'a node that names no searched block proves nothing');
  const w = await first.restart();
  f.s.silent = false;
  assert.equal((await w.step('recover')).value.stage, 'checking');
  assert.equal(w.read().status, 'payment_uncertain');
  assert.notEqual(w.saved().holdOs, '0');
  assert.equal((await cancel(f, w)).cancelled, true);
  ended(f, w, hash, '0');
  assert.deepEqual(sent(f), [1, 1, 1]);
});

test('A payment that the node dropped is over only by the closing rule of the reviewed build', async t => {
  const active = { activated: true, activationHeight: 0 };
  const f = await world(t), w = await f.open(), proof = await w.approved();
  f.node.mode = 'drop';
  await w.step('pay', proof);
  const { hash } = f.node.broadcasts[0];
  f.node.applied.delete(hash);
  f.node.nonce = w.coords().nonceFence;
  knownBuild(f);
  const reviewed = f.s.intercept;
  let info = null;
  f.s.intercept = (row, call) => {
    if (call?.message === 'getNetworkInfo' && info) return Response.json(info());
    if (call?.message === 'getTransactionStatus') return Response.json({ result: 200, response: nodeDrop(f.node.head), require_reply: false, extra: null });
    return reviewed(row, call);
  };
  // Neither the older build nor the reviewed one without the settlement rule proves anything, however many blocks are confirmed.
  for (const [name, answer] of Object.entries({
    'the older build': () => networkInfo({ ...f.node, version: '1.0.0-rc.33' }, { nonceEnforcement: active, nonceIntegrity: active }),
    'no settlement rule': () => networkInfo(f.node, { l2psSettlement: { activated: false, activationHeight: null } }),
  })) for (const head of [100, 200]) {
    info = answer;
    f.node.head = head;
    assert.equal((await w.step('recover')).value?.stage, 'checking', name);
    assert.equal(await cancel(f, w).then(result => result.cancelled, error => error.code === 'invalid_state' && false), false, name);
    assert.deepEqual([w.saved().holdOs === '0', paymentLaneHeld(w.source, wallet, w.coords().expectedNonce)], [false, true], name);
  }
  info = null;
  for (const head of [300, 400]) { f.node.head = head; await w.step('recover'); }
  assert.equal((await cancel(f, w)).cancelled, true);
  ended(f, w, hash, '0');
  assert.deepEqual(sent(f), [1, 1, 1]);
});

test('A payment that failed on the chain ends only by the proof for its own hash', async t => {
  const f = await world(t), w = await f.open(), proof = await w.approved();
  knownBuild(f, {
    getTransactionStatus: ({ hash }) => f.node.applied.has(hash) && { state: 'failed', blockNumber: 1, checkedThroughBlock: 2, resultCommittedInBlock: 2 },
    getTxByHash: ({ hash }) => f.node.applied.has(hash) && { ...nodeTransactionAnswer(f.node.applied.get(hash), { blockNumber: 1 }), status: 'failed' },
  });
  f.node.mode = 'drop';
  await w.step('pay', proof);
  const { hash } = f.node.broadcasts[0];
  await w.step('recover');
  assert.equal(w.read().status, 'payment_uncertain');
  const good = f.s.intercept;
  f.s.intercept = (row, call) => call?.message === 'getBlockByNumber' && call.data.blockNumber === 1 ? Response.json({ result: 500, response: null, require_reply: false, extra: null }) : good(row, call);
  await heldStill(f, w, 'the block cannot be read');
  f.s.intercept = good;
  assert.equal((await cancel(f, w)).cancelled, true);
  ended(f, w, hash, w.saved().target.feeOs);
  assert.deepEqual(sent(f), [1, 1, 1]);
});

test('The seller is read again before the approval and at the handoff', async t => {
  const ended = [{ listing: 'changed' }, { admission: 'ended' }, { credentials: 'ended' }];
  const unclear = [{ listing: 'unanswered' }, { admission: 'unknown' }, { credentials: 'unknown' }];
  for (const [changesOf, code] of [[ended, 'ended'], [[...unclear, { refreshed: false }], 'held']]) for (const change of changesOf) {
    const f = await world(t), w = await f.open();
    Object.assign(f.s, change);
    assert.deepEqual(await w.step('offer'), { ok: false, code }, JSON.stringify(change));
    assert.equal(w.read().status, code === 'held' ? 'awaiting_approval' : change.listing ? 'terms_changed' : 'cancelled');
  }
  for (const [changesOf, code] of [[ended, 'ended'], [unclear, 'held']]) for (const change of changesOf) {
    const f = await world(t), w = await f.open(), proof = await w.approved(), good = { ...f.s };
    f.s.onPreview = () => { Object.assign(f.s, change); };
    assert.deepEqual(await w.step('pay', proof), { ok: false, code }, JSON.stringify(change));
    assert.equal(w.coords(), null);
    assert.deepEqual(w.events('payment_handoff'), []);
    assert.equal(w.read().status, code === 'held' ? 'approved' : change.listing ? 'terms_changed' : 'cancelled');
    Object.assign(f.s, good, { onPreview: undefined });
    if (code === 'held') {
      assert.equal((await w.step('pay', proof)).value.stage, 'checking');
      assert.deepEqual(sent(f), [1, 1, 1]);
    } else {
      assert.deepEqual(await w.step('recover'), { ok: false, code: 'late' });
      assert.deepEqual(sent(f), [0, 0, 0]);
    }
  }
});

test('Both checks are proven anew before the approval and before the handoff, and nothing is paid on a proof out of reach', async t => {
  const f = await world(t), w = await f.open(), recheck = { ok: false, code: 'recheck', sentence: RECHECK };
  f.s.outOfReach = true;
  assert.deepEqual(await w.step('offer'), recheck);
  assert.equal(w.db.prepare('SELECT count(*) AS n FROM challenges WHERE purpose = ?').get(purpose).n, 0, 'the person is not asked');
  f.s.outOfReach = false;
  const proof = await w.approved();
  f.s.outOfReach = true;
  assert.deepEqual(await w.step('pay', proof), recheck);
  f.s.outOfReach = 'gone';
  assert.deepEqual(await w.step('pay', proof), { ok: false, code: 'withdrawn', sentence: WITHDRAWN });
  assert.deepEqual([w.read().status, w.coords()], ['awaiting_approval', null]);
  // The proof is lost between the yes and the handoff, and the program starts again.
  f.s.outOfReach = false;
  f.s.onPreview = () => { f.s.outOfReach = true; };
  assert.deepEqual(await w.step('pay', proof), recheck);
  assert.deepEqual([w.read().status, w.coords(), w.events('payment_handoff')], ['approved', null, []]);
  assert.deepEqual(sent(f), [0, 0, 0]);
  const second = await w.restart();
  assert.deepEqual(await second.step('pay', proof), recheck);
  Object.assign(f.s, { onPreview: undefined, outOfReach: false, proven: [] });
  assert.equal((await second.step('pay', proof)).value.stage, 'checking');
  assert.deepEqual(f.s.proven, ['approved', 'approved']);
  assert.deepEqual(sent(f), [1, 1, 1]);
});

// The rule of a fixed-price payment (payment-settlement-rule.test.mjs), asked for a talked one.
for (const [name, answer] of Object.entries({
  'does not list the settlement rule': node => { const info = networkInfo(node); delete info.response.forks.l2psSettlement; return info; },
  'shows the settlement rule off': node => networkInfo(node, { l2psSettlement: { activated: false, activationHeight: null } }),
  'starts the settlement rule at a later block': node => networkInfo(node, { l2psSettlement: { activated: true, activationHeight: 50 } }),
  'gives no readable answer about it': node => networkInfo(node, { l2psSettlement: { activated: 'yes', activationHeight: 0 } }),
})) test(`No talked payment is handed out while the node ${name}, and the approved order pays once afterwards`, async t => {
  const f = await world(t), w = await f.open(), proof = await w.approved();
  f.s.intercept = (_, call) => (call?.message === 'getNetworkInfo' ? Response.json(answer(f.node)) : undefined);
  const nothingOut = w => assert.deepEqual([w.read().status, w.saved().stage, w.coords(), w.events('payment_handoff'), sent(f)], ['approved', 'approved', null, [], [0, 0, 0]]);
  for (let i = 0; i < 2; i += 1) {
    assert.deepEqual(await w.step('pay', proof), { ok: false, code: 'held' });
    nothingOut(w);
  }
  const second = await w.restart();
  assert.deepEqual(await second.step('pay', proof), { ok: false, code: 'held' });
  nothingOut(second);
  f.s.intercept = undefined;
  assert.equal((await second.step('pay', proof)).value.stage, 'checking');
  assert.deepEqual(sent(f), [1, 1, 1]);
  const { hash } = f.node.broadcasts[0];
  assert.deepEqual(await second.step('recover'), settledAt(hash));
  assert.deepEqual(sent(f), [1, 1, 1]);
});

test('A refused wallet preview and a missing wallet hand nothing out', async t => {
  const f = await world(t), w = await f.open(), proof = await w.approved();
  f.s.preview = false;
  assert.deepEqual(await w.step('pay', proof), { ok: false, code: 'denied' });
  assert.deepEqual([w.coords(), w.read().status], [null, 'approved']);
  const second = await w.restart({ ports: { wallet: undefined } });
  assert.deepEqual(await second.step('pay', proof), { ok: false, code: 'runtime' });
  assert.deepEqual([second.coords(), sent(f)], [null, [0, 0, 0]]);
});
