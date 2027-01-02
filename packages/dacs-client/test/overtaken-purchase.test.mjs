// Purchases that meet other transactions at their transaction number, older payment references, and a permission about to end. The service,
// protocol, stores, journal and transport are real; the node, the seller and the clock are stand-ins.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/wire-client-fixture.mjs';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { nativePaymentContent, signedTransaction } from '../../../test/helpers/node-transaction-answer.mjs';
import { makeRigFixture, withOperator } from '../../../test/rig/client-profile.mjs';
import { withRigProfile } from '@kynesyslabs/dacs/rig';
import { bindProofRoute } from '@kynesyslabs/dacs/substrate';
import { releaseNetworkInfo } from './helpers/network-info.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';
const standIns = installRetainedReadbackStandIns();
const { overtakenWorld, intentKey, LAST_RUN, NUMBER, PROVEN } = await import('./helpers/overtaken-purchase-world.mjs');
await import('../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { delegatedBuyerWorld, plannedPurchase } = await import('./helpers/delegated-buyer-world.mjs');
const { retainedLaneWorld, IDENTITY, NOW } = await import('./helpers/retained-native-lane-world.mjs');
const { BLOCKS_PURCHASE } = await import('../src/purchases.mjs');
const { PAYMENT_START_MIN_LEFT_MS, requirePaymentTime } = await import('../src/dacs/protocol-purchases.mjs');
const [OWN, OTHER] = ['b2', 'c3'].map((byte) => byte.repeat(32)), OTHER_CHAIN = 'e5'.repeat(32);
const FENCED = { blockNumber: 5, nonceFence: NUMBER - 1 };
const code = (expected) => (error) => error?.code === expected;
const blocking = (s, one) => one.coordinates.unresolvedForSender(s.w.wallet.address, '', BLOCKS_PURCHASE).map(({ operationId }) => operationId);
const transferWrites = (one) => one.writes.filter((key) => /^devnet\/native-(wallet|transfer)\//.test(key)).map((key) => key.split('/')[1]);
const assertLaneHeld = (s, one) => assert.rejects(one.lease(s.p.payload), code('outcome_unknown'), 'the wallet signs nothing');
// No purchase blocks the wallet, and its lane gives a signature for the next payment.
async function assertWalletFree(s, one) {
  assert.deepEqual(blocking(s, one), []);
  await one.release(await one.lease((await s.reserve('TEST-next', { nonce: NUMBER + 1 })).payload));
}
// An earlier purchase, cancelled, and the purchase that took its number after it. The earlier payment lands at that number.
async function overtaken(t) {
  const s = await overtakenWorld(t, standIns);
  s.node.notFoundMode = '404';
  s.earlier = await s.reserve('TEST-earlier', { status: 'cancelled', amountOs: '1500000000' });
  s.p = await s.reserve('TEST-overtaken');
  s.one = await s.open();
  s.lands = (hash, content) => { s.node.lands(hash, content); s.node.nonce = NUMBER; };
  return s;
}
// The blocks pass the last one that can run the purchase's payment, and then the margin after it; the purchase is read at both.
async function pastItsTime(s, one) {
  for (const head of [LAST_RUN, PROVEN]) {
    s.node.head = head;
    await one.verify(s.earlier);
  }
}
// The purchase ended once and unpaid. Its own transfer, if one was sent, is closed with its signed bytes kept; nothing goes out.
async function assertEndedOnce(s, one, failure = { blockNumber: LAST_RUN, nonceFence: NUMBER - 1 }) {
  const { observation, verifiedAt } = one.coordinates.get(s.p.operationId), { hash, content, signature } = s.p, row = await one.journal.get(intentKey(hash));
  assert.deepEqual([one.operation(s.p).status, observation?.supersededBy, observation?.nativeLaneResolved, verifiedAt], ['superseded', s.earlier.operationId, true, null]);
  assert.deepEqual([one.events(s.p, 'superseded').length, one.events(s.p, 'native_supersession_resolved').length, s.node.broadcasts], [1, 1, []]);
  if (row) assert.deepEqual([row.stage, row.failure, row.signedTransaction], ['failed', failure, { hash, content, signature }]);
}
// The other transaction at its number ends nothing: the purchase is open and blocks the wallet, and the wallet's lane is as it was.
async function assertOpen(s, one, lane, status = 'payment_handoff') {
  assert.deepEqual([one.operation(s.p).status, one.coordinates.get(s.p.operationId).observation, blocking(s, one).includes(s.p.operationId)], [status, null, true]);
  const now = await one.lane();
  assert.deepEqual([now?.hash, now?.stage, one.events(s.p, 'native_supersession_resolved'), s.node.broadcasts], [lane?.hash, lane?.stage, [], []]);
}
for (const [label, rows, { late = false, sent = false } = {}] of [
  ['was being sent', { stage: 'broadcast-started' }, { sent: true }],
  ['was accepted by the node', { stage: 'broadcast-accepted' }, { sent: true }],
  ['was accepted by the node after the earlier one had settled', { stage: 'broadcast-accepted' }, { late: true, sent: true }],
  ['had failed with its number unused', { stage: 'failed', failure: FENCED }],
  ['had failed with its number unused, which its lane had not recorded', { stage: 'failed', lane: 'broadcast-accepted', failure: FENCED }],
]) {
  test(`a purchase whose payment ${label} stays open when an earlier payment took its number, and ends once, with the wallet free, when its own payment is proven over`, async (t) => {
    const s = await overtaken(t);
    if (late) {
      s.w.ops.transition(s.p.operationId, 'payment_handoff', 'cancelled');
      s.lands(s.earlier.hash, s.earlier.content);
      await s.one.verify(s.earlier, s.earlier.hash);
      s.p = await s.reserve('TEST-late', { status: 'payment_uncertain' });
    }
    await (sent ? s.sent(s.p, rows) : s.retain(s.p.hash, s.p.content, rows));
    const lane = await s.one.lane();
    if (lane.stage !== 'failed') await assertLaneHeld(s, s.one);
    s.lands(s.earlier.hash, s.earlier.content);
    const { verification } = await s.one.verify(late ? s.p : s.earlier, s.earlier.hash);
    if (late) assert.deepEqual([verification.outcome, s.one.operation(s.p).status, blocking(s, s.one)], ['mismatch_unproven', 'payment_uncertain', [s.p.operationId]]);
    else await assertOpen(s, s.one, lane);
    if (lane.stage !== 'failed') await assertLaneHeld(s, s.one);
    await pastItsTime(s, s.one);
    await assertEndedOnce(s, s.one);
    assert.deepEqual([s.one.operation(s.earlier).status, [...new Set(transferWrites(s.one))].sort()], ['settled_verified', ['native-transfer', 'native-wallet']]);
    const second = await s.open();
    for (const p of [s.earlier, s.p, s.earlier]) await second.verify(p);
    await assertEndedOnce(s, second);
    assert.deepEqual(transferWrites(second), [], 'another process releases nothing again');
    await assertWalletFree(s, second);
  });
}
test('a purchase whose payment was never sent here stays open when an earlier payment took its number, and its own payment still settles it', async (t) => {
  const s = await overtaken(t);
  s.lands(s.earlier.hash, s.earlier.content);
  await s.one.verify(s.earlier, s.earlier.hash);
  await assertOpen(s, s.one);
  await pastItsTime(s, s.one);
  await assertOpen(s, s.one);
  assert.equal((await s.one.cancel(s.p)).cancelled, false);
  assert.deepEqual([blocking(s, s.one), transferWrites(s.one)], [[s.p.operationId], []]);
  s.lands(s.p.hash, s.p.content);
  assert.equal((await s.one.verify(s.p, s.p.hash)).operation.status, 'settled_verified');
  assert.deepEqual([s.one.events(s.p, 'settled_verified').length, s.node.broadcasts], [1, []]);
});
test('an overtaken purchase stays open while the lane names a newer payment, and leaves that one and another chain\'s transfer as they were', async (t) => {
  const s = await overtaken(t), newer = await s.reserve('TEST-newer', { nonce: NUMBER + 1 });
  await s.sent(s.p, { lane: null });
  await s.retain(OTHER, s.p.content, { lane: null, chainIdentity: OTHER_CHAIN });
  await s.retain(newer.hash, newer.content);
  const kept = async () => [await s.one.lane(), await s.one.journal.get(intentKey(newer.hash)), await s.one.journal.get(intentKey(OTHER))], before = await kept();
  s.lands(s.earlier.hash, s.earlier.content);
  await s.one.verify(s.earlier, s.earlier.hash);
  await pastItsTime(s, s.one);
  await assertOpen(s, s.one, before[0]);
  assert.deepEqual([await kept(), s.one.operation(newer).status, transferWrites(s.one)], [before, 'payment_handoff', []]);
  await assertLaneHeld(s, s.one);
});
for (const [label, interrupt, rows] of [
  ['the node stops answering before the last check', (s) => { s.node.down = true; }],
  ['the write that frees the lane is interrupted', (s) => { s.one.faults.put = (key) => key.startsWith('devnet/native-wallet/'); }],
  ['an older version had closed its transfer because of a third transaction', (s) => { s.node.down = true; }, { stage: 'failed', lane: 'broadcast-accepted', failure: { supersededByHash: OTHER, blockNumber: 5 } }],
]) {
  test(`when ${label}, an overtaken purchase's lane stays held until a restarted process proves its own payment over once`, async (t) => {
    const s = await overtaken(t);
    await (rows ? s.retain(s.p.hash, s.p.content, rows) : s.sent(s.p));
    const lane = await s.one.lane();
    s.lands(s.earlier.hash, s.earlier.content);
    await s.one.verify(s.earlier, s.earlier.hash);
    s.node.head = LAST_RUN;
    await s.one.verify(s.earlier);
    await assertOpen(s, s.one, lane);
    s.node.head = PROVEN;
    await interrupt(s);
    await s.one.verify(s.earlier);
    await assertOpen(s, s.one, lane);
    await s.one.close();
    s.node.down = false;
    const restarted = await s.open();
    await assertLaneHeld(s, restarted);
    await restarted.verify(s.earlier);
    await assertEndedOnce(s, restarted);
    await restarted.verify(s.earlier);
    await assertEndedOnce(s, restarted);
    await assertWalletFree(s, restarted);
  });
}
for (const state of ['pending', 'unknown']) {
  test(`while the earlier payment is ${state} the purchase stays held, and its own payment settles it`, async (t) => {
    const s = await overtaken(t), readback = { phase: 'readback', address: s.w.wallet.address, hash: s.p.hash };
    await s.sent(s.p);
    if (state === 'pending') s.node.lands(s.earlier.hash, s.earlier.content, state);
    assert.equal((await s.one.verify(s.earlier, s.earlier.hash)).operation.status, 'cancelled');
    assert.equal((await s.one.source.binding({ ...readback, consumedByHash: s.earlier.hash })).disposition, 'pending');
    const calls = s.node.calls.length;
    await assert.rejects(s.one.source.walletBinding({ ...readback, consumedByHash: s.earlier.hash }), code('invalid_params'), 'a wallet page may not name the proof');
    assert.deepEqual([s.node.calls.length, s.one.operation(s.p).status, transferWrites(s.one)], [calls, 'payment_handoff', []]);
    await assertLaneHeld(s, s.one);
    s.lands(s.p.hash, s.p.content);
    assert.equal((await s.one.verify(s.p, s.p.hash)).operation.status, 'settled_verified');
    assert.equal((await s.one.source.binding(readback)).disposition, 'included');
    assert.deepEqual([(await s.one.lane()).stage, s.one.operation(s.earlier).status, s.node.broadcasts], ['observed', 'cancelled', []]);
  });
}
test('a payment the wallet replaced itself keeps the lane held when the replacement settles the purchase, and is closed once when it is proven over', async (t) => {
  const s = await overtaken(t), replacement = signedTransaction({ ...s.p.content, timestamp: NOW + 1 }, s.w.wallet.signHex);
  await s.sent(s.p);
  s.lands(replacement.hash, replacement.content);
  const { operation, verification } = await s.one.verify(s.p, replacement.hash);
  assert.deepEqual([operation.status, verification.nativeNonceResolved, (await s.one.lane()).stage], ['settled_verified', false, 'broadcast-accepted']);
  await assertLaneHeld(s, s.one);
  for (const [head, resolved] of [[LAST_RUN, false], [PROVEN, true]]) {
    s.node.head = head;
    assert.equal((await s.one.verify(s.p)).verification.nativeNonceResolved, resolved);
  }
  const second = await s.open();
  await second.verify(s.p);
  assert.deepEqual([(await second.lane()).failure, transferWrites(second), s.node.broadcasts], [{ blockNumber: LAST_RUN, nonceFence: NUMBER - 1 }, [], []]);
  await assertWalletFree(s, second);
});
// What 1.0.0-rc.33 says: it does not name l2psSettlement or l2psGate.
const olderNetworkInfo = () => {
  const info = releaseNetworkInfo();
  delete info.forks.l2psSettlement;
  delete info.forks.l2psGate;
  return { ...info, nodeVersion: { version: '1.0.0-rc.33' } };
};
const mayBroadcast = (s, lease, tx) => s.one.source.binding({ phase: 'broadcast', address: s.w.wallet.address, leaseId: lease.leaseId, hash: tx.hash });
for (const upgrade of [true, false]) {
  test(`an older superseded intent with an open lane waits for its own full window when the node ${upgrade ? 'moves to rc.35' : 'stays on rc.33'}`, async t => {
    const s = await overtaken(t), failure = { supersededByHash: OTHER, blockNumber: 5 };
    s.node.networkInfo = olderNetworkInfo;
    await s.retain(s.p.hash, s.p.content, { stage: 'failed', lane: 'broadcast-accepted', failure });
    const lane = await s.one.lane(), intent = () => s.one.journal.get(intentKey(s.p.hash));
    // The older version also saved its closing block on rc.33, without fork facts.
    const closingAt = (number, build, forks) => ({ block: { number, hash: sha256Hex(`TEST-block-${number}`) }, build, ...(forks ? { forks } : {}) });
    await s.one.journal.put(intentKey(s.p.hash), { ...await intent(), closing: closingAt(LAST_RUN, '1.0.0-rc.33') });
    const held = async (number, build, forks) => {
      const row = await intent();
      assert.deepEqual(row.closing, closingAt(number, build, forks));
      assert.deepEqual(row.failure, failure);
      assert.deepEqual(await s.one.lane(), lane);
      await assertOpen(s, s.one, lane);
      await assertLaneHeld(s, s.one);
    };
    s.lands(s.earlier.hash, s.earlier.content);
    await s.one.verify(s.earlier, s.earlier.hash);
    s.node.head = LAST_RUN;
    await s.one.verify(s.earlier);
    await held(LAST_RUN, '1.0.0-rc.33');
    await s.one.close();

    const fetch = s.node.fetch, blocks = new Set(), commit = '6efbaae1d337adc89009955b59585dc25bee568a';
    s.node.fetch = async (url, init) => {
      const { message, data } = JSON.parse(init.body).params[0];
      if (message === 'getBlockByNumber') blocks.add(data.blockNumber);
      return fetch(url, init);
    };
    if (upgrade) s.node.networkInfo = releaseNetworkInfo;
    s.one = await s.open();
    const close = upgrade ? PROVEN : LAST_RUN, build = upgrade ? '1.0.0-rc.35@' + commit : '1.0.0-rc.33';
    const forks = upgrade ? { l2psSettlement: 0, referenceBlockRoom10: true } : undefined;
    if (upgrade) {
      // The old window is complete. A single read can only renew the intent.
      s.node.head = PROVEN;
      const read = await s.one.source.binding({ phase: 'readback', address: s.w.wallet.address, hash: s.p.hash });
      assert.equal(read.disposition, 'pending');
      await held(close, build, forks);
      await s.one.close();
      s.one = await s.open();
    }
    s.node.head = close + 15;
    await s.one.verify(s.earlier);
    await held(close, build, forks);
    blocks.clear();
    s.node.head++;
    await s.one.verify(s.earlier);
    if (!upgrade) {
      // rc.33 proves no end, however many blocks follow.
      await held(close, build);
      s.node.head += 100;
      await s.one.verify(s.earlier);
      await held(close, build);
      return;
    }
    for (let n = s.p.content.reference_block; n <= s.node.head; n++) assert.ok(blocks.has(n), `missing block ${n}`);
    await assertEndedOnce(s, s.one, { blockNumber: close, nonceFence: NUMBER - 1 });
    assert.deepEqual(await s.one.lane(), await intent());
    assert.deepEqual(blocking(s, s.one), []);

    const { payload } = await s.reserve('TEST-next', { nonce: NUMBER + 1 });
    const lease = await s.one.lease(payload);
    const tx = signedTransaction({ ...nativePaymentContent(payload.content), reference_block: s.node.head }, s.w.wallet.signHex);
    const confirmation = await s.one.rpc('confirmTx', tx);
    await mayBroadcast(s, lease, tx);
    await s.one.rpc('broadcastTx', confirmation);
    assert.deepEqual(s.node.broadcasts, [tx.hash]);
  });
}
for (const [label, end, held] of [
  ['the wallet gives its lease back', (s, lease) => s.one.release(lease)],
  ['its broadcast was refused', async (s, lease, tx, confirming) => {
    await mayBroadcast(s, lease, tx);
    await assert.rejects(s.one.rpc('broadcastTx', await confirming), code('nonce_consumed'));
  }],
  ['its lease expired', async (s, lease, tx) => {
    s.one.clock.ms = lease.expiresAt - 1;
    await s.one.verify(s.earlier);
    await assertOpen(s, s.one);
    s.one.clock.ms = lease.expiresAt;
    await assert.rejects(mayBroadcast(s, lease, tx), code('network_binding_required'));
  }],
  ['a confirmation that outlived its lease returned', async (s, lease, tx, confirming, letGo) => {
    s.one.clock.ms = lease.expiresAt + 1;
    await s.one.verify(s.earlier);
    await assertOpen(s, s.one);
    letGo();
    await confirming;
  }, true],
]) {
  test(`an overtaken purchase the wallet may still sign for is not resolved until ${label} and its signed payment is proven over, and that payment is never sent`, async (t) => {
    const s = await overtaken(t), lease = await s.one.lease(s.p.payload), tx = s.sign(s.p.payload);
    let letGo;
    const released = new Promise((resolve) => { letGo = resolve; });
    if (held) s.node.before = (message) => (message === 'confirmTx' ? released : undefined);
    const confirming = s.one.rpc('confirmTx', tx);
    if (!held) await confirming;
    s.lands(s.earlier.hash, s.earlier.content);
    const { operation, verification } = await s.one.verify(s.earlier, s.earlier.hash);
    assert.deepEqual([operation.status, verification.nativeNonceResolved], ['settled_verified', false]);
    await assertOpen(s, s.one);
    await end(s, lease, tx, confirming, letGo);
    await s.one.verify(s.earlier);
    await assertOpen(s, s.one);
    await pastItsTime(s, s.one);
    await assertEndedOnce(s, s.one);
    const { stage, failure, hash } = await s.one.journal.get(intentKey(tx.hash));
    assert.deepEqual([stage, failure, hash, await s.one.lane()], ['failed', { blockNumber: LAST_RUN, nonceFence: NUMBER - 1 }, tx.hash, undefined]);
    await assertWalletFree(s, s.one);
  });
}
// A purchase whose payment the wallet's source refuses, as another purchase's payment with the same terms was cancelled. The
// refusal is met in another process, and a later cancellation prunes the record it was made for.
async function refused(t) {
  const s = await overtakenWorld(t, standIns), twin = await s.reserve('TEST-twin', { status: 'cancelled' });
  s.p = await s.reserve('TEST-refused');
  s.one = await s.open();
  await s.one.keepCancelled(twin);
  await assert.rejects((await s.open()).lease(s.p.payload), code('payment_cancelled'));
  await s.one.keepCancelled(await s.reserve('TEST-later', { status: 'cancelled', amountOs: '9', nonce: NUMBER + 1 }));
  assert.equal((await s.one.reportRefused(s.p)).operation.status, 'payment_handoff');
  s.other = { ...s.p.content, amount: '7', data: ['native', { nativeOperation: 'send', args: [s.p.content.to, '7'] }] };
  return s;
}
for (const [label, rows, status] of [
  ['another write that was read back', (s) => [[OTHER, s.other, {}, true]], 'payment_handoff'],
  ['a write that was read back, beside one that was not', (s) => [[OWN, s.other, { lane: null }], [OTHER, s.other, { stage: 'observed' }]], 'payment_handoff'],
  ['a write not read back yet', (s) => [[OTHER, s.other, {}]], 'payment_handoff'],
  ['a write this source does not know, after one that failed', (s) => [[OTHER, s.other, { stage: 'failed', failure: FENCED }]], 'payment_uncertain'],
  ['a write this source does not know', () => [], 'payment_uncertain'],
  ['a transfer with the same terms, though its lane row says others,', (s) => [[s.p.hash, s.other, {}], [s.p.hash, s.p.content, { lane: null }, true]], 'settled_verified'],
]) {
  test(`cancelling a refused purchase whose number was used by ${label} leaves it ${status}, and nothing is sent`, async (t) => {
    const s = await refused(t);
    for (const [hash, content, options, landed] of rows(s)) {
      await s.retain(hash, content, options);
      if (landed) s.node.lands(hash, content);
    }
    s.node.nonce = NUMBER;
    assert.deepEqual((({ operation, verification }) => [operation.status, verification.outcome])(await s.one.verify(s.p)), ['payment_handoff', 'not_broadcast']);
    const answer = await s.one.cancel(s.p), second = await s.open();
    assert.deepEqual([answer.cancelled, answer.operation.status, s.node.broadcasts], [false, status, []]);
    if (status !== 'settled_verified') {
      assert.deepEqual(blocking(s, second), [s.p.operationId], 'it still blocks the wallet');
      s.node.lands(s.p.hash, s.p.content);
      assert.equal((await second.verify(s.p, s.p.hash)).operation.status, 'settled_verified');
    }
    assert.deepEqual([second.coordinates.get(s.p.operationId).reportedTxHash, second.events(s.p, 'settled_verified').length, s.node.broadcasts], [s.p.hash, 1, []]);
  });
}
test('what used the number is read back only for a refused purchase of this wallet\'s own network and chain', async (t) => {
  const s = await refused(t), coords = s.one.coordinates.get(s.p.operationId), operation = s.one.operation(s.p), { terms } = operation;
  await s.retain(OTHER, s.other);
  for (const [change, consumer] of [[{}, 'pending'], [{ network: 'TEST-network' }, null], [{ domain: { ...terms.domain, mode: 'TEST-mode' } }, null], [{ domain: { ...terms.domain, chainIdentity: OTHER_CHAIN } }, null]]) {
    const calls = s.node.calls.length, answer = await s.one.protocol.nativePaymentRefused({ ...operation, terms: { ...terms, ...change } }, coords, { consumer: true });
    assert.deepEqual([answer.consumer, s.node.calls.length > calls], [consumer, consumer === 'pending']);
  }
  const open = s.one.coordinates.get((await s.reserve('TEST-open', { amountOs: '3000000000' })).operationId);
  for (const options of [{}, { consumer: true }]) assert.equal(await s.one.protocol.nativePaymentRefused(operation, open, options), null);
  assert.deepEqual(transferWrites(s.one), []);
});
test('an open page\'s older reference never replaces the corrected one, which is only read back, before and after it paid', async (t) => {
  const s = await overtaken(t), page = await s.open(), { observe } = s.node;
  for (const reference of [OTHER, OWN]) await s.one.verify(s.p, reference);
  for (const expected of [['broadcast_reported', 'awaiting_inclusion', OWN], ['settled_verified', 'verified', OWN], ['settled_verified', 'verified', OWN]]) {
    const { operation, verification } = await page.verify(s.p, OTHER, { attachOnly: true });
    assert.deepEqual([operation.status, verification.outcome, verification.txHash], expected);
    s.lands(OWN, s.p.content);
    // The page's next read ends after another process settled the purchase, and sees a wrong amount.
    s.node.observe = async (hash) => {
      s.node.observe = observe;
      await s.one.verify(s.p);
      return { ...await observe(hash), amountOs: '7' };
    };
  }
  await assert.rejects(page.verify(s.p, OTHER), code('hash_conflict'));
  assert.deepEqual([page.coordinates.get(s.p.operationId).reportedTxHash, page.events(s.p, 'reported_hash_replaced').length, page.events(s.p, 'settled_verified').length], [OWN, 1, 1]);
});
const MARGIN_MS = 540_000, expiring = code('seller_delegation_expiring');
test('with less than nine minutes of the permission left nothing is planned or signed, and with nine minutes it still is', async (t) => {
  const w = await delegatedBuyerWorld(t), { p, signature } = await plannedPurchase(w), stored = () => w.stored(p.id).state.protocol;
  const agreementSignature = w.walletSign(stored().planned.agreementMessage), sends = w.commandSends().length, leave = (ms) => w.advanceBoth(stored().sessionDelegation.payload.expiresAt - ms - w.now());
  leave(MARGIN_MS - 1);
  await assert.rejects(p.call('agreementSubmit', { agreementSignature }), expiring);
  w.seedProtocol(p.id, { planned: undefined, stage: 'identity' });
  await assert.rejects(p.call('agreementPlan', { signature }), expiring);
  assert.deepEqual([stored().planned, stored().signatures, w.commandSends().length], [undefined, undefined, sends]);
  leave(MARGIN_MS);
  await p.call('agreementPlan', { signature });
  // The seller commits with its session key, so that key needs two minutes.
  const keyEndsIn = (ms) => w.seedProtocol(p.id, { sessionCommandCapability: { ...stored().sessionCommandCapability, expiresAt: w.now() + ms } });
  keyEndsIn(120_000 - 1);
  await assert.rejects(p.call('agreementSubmit', { agreementSignature }), expiring);
  assert.deepEqual([stored().signatures, w.commandSends().length], [undefined, sends]);
  keyEndsIn(120_000);
  await p.call('agreementSubmit', { agreementSignature });
  assert.deepEqual([stored().signatures.agreement, w.commandSends().length > sends], [agreementSignature, true]);
});
test('a session ends with the approval at the latest: a host that asks for 24 hours gets the end of the approval, and one that asks for less keeps its own', async (t) => {
  for (const [label, sessionLifetimeMs, own] of [['24 hours', 24 * 3_600_000, false], ['half an hour', 1_800_000, true]]) {
    const w = await delegatedBuyerWorld(t, { sessionLifetimeMs });
    w.advanceBoth(Math.max(0, Date.now() - w.now())); // the purchase's approval counts from the wall clock
    const { p } = await plannedPurchase(w), { terms, state: { protocol } } = w.stored(p.id), end = protocol.sessionBegin.scope.expiresAt;
    const approved = Date.parse(terms.approvalExpiresAt);
    assert.equal(end === approved, !own, label);
    if (own) assert.ok(end < approved, label);
    const { proofPayload, approvalSnapshot } = protocol.sessionBegin;
    assert.deepEqual([proofPayload.expiresAt, approvalSnapshot.expiresAt, protocol.sessionDelegation.payload.expiresAt], [end, end, end], `${label}: the wallet signs that same end`);
  }
});
// The host's session policy or a buyer who comes back late can leave a purchase too little time. Three minutes more than a payment needs is the edge.
test('a purchase with less than ten minutes left is refused before the first wallet message, and with ten minutes it starts', async (t) => {
  const START_MS = 600_000, SESSION_MS = 1_800_000;
  for (const [label, sessionLifetimeMs, late] of [['a short session', START_MS, false], ['an approval that is almost over', SESSION_MS, true], ['a day of session in an approval that is almost over', 24 * 3_600_000, true]]) {
    for (const short of [1, 0]) {
      const w = await delegatedBuyerWorld(t, { sessionLifetimeMs: late ? sessionLifetimeMs : sessionLifetimeMs - short }), p = w.purchase(), before = w.stored(p.id);
      if (late) w.advanceBoth(Date.parse(before.terms.approvalExpiresAt) - START_MS + short - w.now());
      const begin = () => p.call('agreementBeginRequest', { address: w.address }), why = `${label}, ${short} ms short`;
      if (short) {
        await assert.rejects(begin(), { code: 'payment_time_too_short', message: /less than 10 minutes .* was not started; nothing was signed or sent/ }, why);
        const { status, state } = w.stored(p.id);
        assert.deepEqual([status, state.protocol, w.commandSends().length], [before.status, before.state.protocol, 0], why);
      } else {
        assert.equal(typeof (await begin()).message, 'string', why);
        assert.ok(w.stored(p.id).state.protocol.sessionBegin, why);
      }
    }
  }
});
// Gives a seeded purchase the saved times of a seller session: its permission, its capability, and the approval it began under, on this program's connection or another.
const seedSession = (w, p, { permission = NOW + 1_800_000, session = NOW + 1_800_000, bindingDigest = sha256Hex(canonicalize(w.binding)) }) => {
  const approvalSnapshot = { purchaseId: p.operationId, buyer: w.wallet.address, bindingDigest, originalDeadline: NOW + 1_800_000, currentDeadline: NOW + 1_800_000, expiresAt: NOW + 1_800_000, signedRev: null, approved: null };
  w.db.prepare(`UPDATE operations SET terms = json_set(terms, '$.protocol.sellerTransport', json('{"delegation":{}}')), state = json_set(state, '$.protocol.sessionDelegation', json(?), '$.protocol.sessionCommandCapability', json(?), '$.protocol.sessionBegin', json(?)) WHERE id = ?`)
    .run(...[{ payload: { expiresAt: permission } }, { expiresAt: session }, { scope: { expiresAt: session }, approvalSnapshot }].map((value) => JSON.stringify(value)), p.operationId);
};
const PAYMENT_MIN_LEFT_MS = 7 * 60_000, tooShort = code('payment_time_too_short'), lessThanSeven = 'less than 7 minutes of this approval are left, so no payment was started';
test('no payment is approved or handed to the wallet with less than seven minutes of the seller session left though its approval is still valid, and the purchase ends unpaid', async (t) => {
  const TIME_RAN_OUT = `${lessThanSeven}; prepare a new purchase`;
  for (const left of [PAYMENT_MIN_LEFT_MS - 1, 1, 0]) for (const when of ['before the approval is asked for', 'after it was signed', 'while the handoff reads the chain', 'while the handoff reads the account number']) {
    if (when === 'after it was signed' && left !== PAYMENT_MIN_LEFT_MS - 1) continue; // the approval question itself has expired by then
    const why = `${left} ms left ${when}`;
    const w = await retainedLaneWorld(t, standIns), p = await w.seedCommitted('TEST-session-end'), request = { operationId: p.operationId, token: p.token }, end = NOW + 600_000;
    seedSession(w, p, { session: end });
    const ask = () => w.service.issueApprovalChallenge({ ...request, address: w.wallet.address });
    if (when === 'before the approval is asked for') {
      w.clock = end - left;
      await assert.rejects(ask(), { code: 'payment_time_too_short', message: TIME_RAN_OUT }, why);
      assert.equal(w.table('challenges'), '[]', 'the wallet is asked for no approval');
    } else {
      w.clock = end - PAYMENT_MIN_LEFT_MS;
      const { challengeId, message } = await ask(), signature = w.wallet.signHex(message), value = w.chainNonce;
      if (when === 'after it was signed') w.clock = end - left;
      else if (when === 'while the handoff reads the account number') Object.defineProperty(w, 'chainNonce', { configurable: true, get() { w.clock = end - left; Object.defineProperty(w, 'chainNonce', { configurable: true, writable: true, value }); return value; } });
      else standIns.commitments.get = (jobId) => { w.clock = end - left; delete standIns.commitments.get; return standIns.commitments.get(jobId); };
      for (const refused of [await w.service.approve({ ...request, challengeId, signature }), await w.service.prepareHandoff(request)]) {
        assert.deepEqual([refused.refused, refused.refusal, refused.payload, w.operation(p).status], ['payment_time_too_short', TIME_RAN_OUT, null, 'approved'], why);
      }
    }
    assert.deepEqual([w.coordinates.get(p.operationId), w.sends()], [null, 0], why);
    assert.equal((await w.service.cancel({ accountId: w.accountId, operationId: p.operationId })).cancelled, true, why);
    await w.handOff('TEST-after-session-end');
  }
});
test('with seven minutes of the seller session left a payment is approved and handed to the wallet', async (t) => {
  const w = await retainedLaneWorld(t, standIns), p = await w.seedCommitted('TEST-session-open'), request = { operationId: p.operationId, token: p.token }, end = NOW + 600_000;
  seedSession(w, p, { session: end });
  w.clock = end - PAYMENT_MIN_LEFT_MS;
  const { challengeId, message } = await w.service.issueApprovalChallenge({ ...request, address: w.wallet.address });
  const { refused, payload } = await w.service.approve({ ...request, challengeId, signature: w.wallet.signHex(message) });
  assert.deepEqual([refused, payload.content.nonce], [undefined, NUMBER]);
});
test('a purchase approved on another connection with nothing saved to compare is asked for no approval and handed to no wallet, and it can be cancelled', async (t) => {
  const refusal = 'this purchase was approved under other values than this program has, or it was saved without them, so no payment was started; nothing was signed or sent. Cancel it and prepare a new purchase';
  const elsewhere = { bindingDigest: '1'.repeat(64) };
  for (const when of ['before challenge', 'after challenge', 'restore and retry']) {
    const w = await retainedLaneWorld(t, standIns), p = await w.seedCommitted('TEST-other-connection'), request = { operationId: p.operationId, token: p.token };
    seedSession(w, p, {});
    let answer;
    if (when === 'before challenge') {
      seedSession(w, p, elsewhere);
      await assert.rejects(w.service.issueApprovalChallenge({ ...request, address: w.wallet.address }), { code: 'approval_scope_changed', message: refusal });
      assert.equal(w.table('challenges'), '[]', 'the wallet is asked for no approval');
    } else {
      const { challengeId, message } = await w.service.issueApprovalChallenge({ ...request, address: w.wallet.address });
      answer = { ...request, challengeId, signature: w.wallet.signHex(message) };
      const unused = w.table('challenges');
      seedSession(w, p, elsewhere);
      await assert.rejects(w.service.approve(answer), { code: 'approval_scope_changed', message: refusal });
      assert.equal(w.table('challenges'), unused);
      assert.equal(w.table('approvals'), '[]');
      await assert.rejects(w.service.prepareHandoff(request), { code: 'invalid_state', message: 'purchase is awaiting_approval' });
    }
    assert.deepEqual([w.operation(p).status, w.coordinates.get(p.operationId), w.sends()], ['awaiting_approval', null, 0], when);
    if (when === 'restore and retry') {
      seedSession(w, p, {});
      const { operation, payload } = await w.service.approve(answer);
      assert.deepEqual([operation.status, payload.content.nonce], ['payment_handoff', NUMBER]);
      await assert.rejects(w.service.approve(answer), { code: 'invalid_state', message: 'purchase is payment_handoff' });
      assert.deepEqual(JSON.parse(w.table('approvals')).map(row => row.challenge_id), [answer.challengeId]);
      assert.equal(w.history(p).filter(event => event.type === 'payment_handoff').length, 1);
    } else {
      assert.equal((await w.service.cancel({ accountId: w.accountId, operationId: p.operationId })).cancelled, true, when);
    }
  }
});
test('with less than seven minutes of the permission left no payment is approved or handed to the wallet, and with seven minutes it is', async (t) => {
  const w = await retainedLaneWorld(t, standIns), p = await w.seedCommitted('TEST-expiring'), request = { operationId: p.operationId, token: p.token };
  const leave = (ms) => seedSession(w, p, { permission: NOW + ms });
  const ask = () => w.service.issueApprovalChallenge({ ...request, address: w.wallet.address });
  leave(PAYMENT_MIN_LEFT_MS - 1);
  await assert.rejects(ask(), tooShort);
  assert.equal(w.table('challenges'), '[]', 'the wallet is asked for no approval');
  leave(PAYMENT_MIN_LEFT_MS);
  const { challengeId, message } = await ask();
  leave(PAYMENT_MIN_LEFT_MS - 1);
  const refusal = await w.service.approve({ ...request, challengeId, signature: w.wallet.signHex(message) });
  assert.deepEqual([refusal.refused, refusal.payload, w.operation(p).status, w.coordinates.get(p.operationId), w.sends()], ['payment_time_too_short', null, 'approved', null, 0]);
  leave(PAYMENT_MIN_LEFT_MS);
  assert.equal((await w.service.prepareHandoff(request)).payload.content.nonce, NUMBER);
});
test('the network check of a payment that was handed out says that it may have been sent, and before a handoff that nothing was', async (t) => {
  const OTHER_NETWORK = [['another chain is configured', (w) => { w.observedIdentity = OTHER_CHAIN; }],
    ['the purchase is bound to another chain', (w, p) => w.db.prepare("UPDATE operations SET terms = json_set(terms, '$.domain.chainIdentity', ?) WHERE id = ?").run(OTHER_CHAIN, p.operationId)]];
  for (const [label, change] of OTHER_NETWORK) {
    const w = await retainedLaneWorld(t, standIns), p = await w.handOff('TEST-handed-out', { createNonce: 1 });
    change(w, p);
    await assert.rejects(w.service.nativePaymentLane({ operationId: p.operationId, token: p.token, key: p.key }),
      ({ code: got, message }) => got === 'network_identity_mismatch' && message.endsWith('; this payment was already handed out and may have been sent: do not pay again'), label);
    assert.deepEqual([w.operation(p).status, w.sends()], ['payment_handoff', 0], label);
    const early = await retainedLaneWorld(t, standIns), q = await early.seedCommitted('TEST-not-handed-out');
    change(early, q);
    await assert.rejects(early.service.issueApprovalChallenge({ operationId: q.operationId, token: q.token, address: early.wallet.address }),
      ({ code: got, message }) => got === 'network_identity_mismatch' && /; nothing was (prepared, )?signed or sent\. Prepare a new purchase/.test(message), label);
  }
});
for (const [status, issued] of [['cancelled', false], ['payment_uncertain', false], ['payment_uncertain', true]]) {
  test(`the wallet refuses ${issued ? 'a second guard' : 'a guard'} when the handoff changes to ${status} during the read`, async (t) => {
    const w = await retainedLaneWorld(t, standIns), p = await w.handOff('TEST-guard');
    const request = { operationId: p.operationId, token: p.token, key: p.key };
    const readIdentity = w.chain.networkIdentity;
    w.chain.networkIdentity = async () => {
      w.chain.networkIdentity = readIdentity;
      if (issued) await w.service.nativePaymentLane(request);
      if (status === 'payment_uncertain') await w.claimRow(p);
      const result = await w.service.cancel({ accountId: w.accountId, operationId: p.operationId });
      assert.equal(result.operation.status, status);
      return readIdentity();
    };
    await assert.rejects(w.service.nativePaymentLane(request), code(issued ? 'native_payment_already_issued' : 'native_payment_lane_held'));
    assert.equal(w.operation(p).status, status);
    assert.equal(w.operation(p).state.protocol.nativePaymentLaneIssued, issued ? true : undefined);
    assert.equal(w.history(p).filter(event => event.type === 'protocol_native_wallet_guard_issued').length, issued ? 1 : 0);
    assert.equal(w.sends(), 0);
  });
}

test('a live wallet claim keeps the payment held when the approved values cannot be compared', async (t) => {
  const w = await retainedLaneWorld(t, standIns), p = await w.handOff('TEST-claimed-handoff');
  seedSession(w, p, { bindingDigest: '1'.repeat(64) });
  await assert.rejects(w.service.nativePaymentLane({ operationId: p.operationId, token: p.token, key: p.key }), {
    code: 'approval_scope_changed', message: /cancel the purchase.*only when the wallet's records prove that nothing was sent/,
  });
  await w.claimRow(p);
  const result = await w.service.cancel({ accountId: w.accountId, operationId: p.operationId });
  assert.deepEqual([result.cancelled, w.operation(p).status], [false, 'payment_uncertain']);
  assert.deepEqual([w.operation(p).state.protocol.nativePaymentLaneIssued, w.sends()], [undefined, 0]);
  await assert.rejects(w.handOff('TEST-blocked'), code('unresolved_payment'));
});

test('a cancelled purchase whose payment was handed out is told that it may have been sent', async (t) => {
  const w = await retainedLaneWorld(t, standIns), p = await w.handOff('TEST-cancelled-after-handoff', { createNonce: 1 });
  w.db.prepare("UPDATE operations SET status = 'cancelled' WHERE id = ?").run(p.operationId);
  w.observedIdentity = OTHER_CHAIN;
  const { verification: { outcome, mismatches: [message] } } = await w.service.reportWalletResult({ operationId: p.operationId, token: p.token, txHash: p.txHash });
  assert.equal(outcome, 'network_identity_mismatch');
  assert.ok(message.endsWith('; this payment was already handed out and may have been sent: do not pay again'), message);
  assert.deepEqual([w.operation(p).status, w.sends()], ['cancelled', 0]);
});
test('the payment guard needs two minutes of permission and a handed-out payment stays recoverable after expiry', async (t) => {
  const handedOut = async (key) => {
    const w = await retainedLaneWorld(t, standIns), p = await w.handOff(key, { createNonce: 1 }), request = { operationId: p.operationId, token: p.token, key: p.key };
    seedSession(w, p, { permission: NOW + 600_000 });
    return { w, p, end: NOW + 600_000, read: () => w.service.nativePaymentLane(request), saved: () => canonicalize([w.operation(p).status, w.operation(p).state, w.coordinates.get(p.operationId)]) };
  };
  for (const left of [240_000, 120_000]) {
    const { w, p, end, read } = await handedOut('TEST-permission-open');
    w.clock = end - left;
    assert.equal((await read()).record.hash, p.txHash, `${left} ms left`);
  }
  for (const left of [119_999, 1]) {
    const { w, end, read, saved } = await handedOut('TEST-permission-short'), before = saved();
    w.clock = end - left;
    await assert.rejects(read(), tooShort, `${left} ms left`);
    assert.deepEqual([saved(), w.sends()], [before, 0]);
  }
  const MAY_BE_SENT = { code: 'session_key_expired', message: "The seller session has ended, or the wallet's permission for it. This payment was already handed out and may have been sent: do not pay again. Cancelling the purchase ends it only when the wallet's records prove that nothing was sent." };
  for (const [when, late] of [['before the read', false], ['during the chain reads', true]]) {
    const { w, p, end, read, saved } = await handedOut('TEST-permission-ended'), before = saved();
    if (late) standIns.commitments.get = (jobId) => { w.clock = end; delete standIns.commitments.get; return standIns.commitments.get(jobId); };
    else w.clock = end;
    await assert.rejects(read(), MAY_BE_SENT, when);
    await assert.rejects(w.handOff('TEST-blocked', { createNonce: 1 }), code('unresolved_payment'), when);
    assert.deepEqual([w.operation(p).status, saved(), w.sends()], ['payment_handoff', before, 0], when);
    // The wallet had signed and sent it after all: the purchase is not cancelled, and its payment counts once it is read.
    const payment = w.signedTransfer(p);
    await w.sendRecorded(p, payment);
    w.node.set(p, { ...payment, mode: 'pending' });
    assert.equal((await w.service.cancel({ accountId: w.accountId, operationId: p.operationId })).cancelled, false, when);
    w.node.set(p, payment);
    await w.reportPortal(p, payment.hash).catch(() => { /* the seller of this world answers no payment command */ });
    assert.deepEqual([w.operation(p).status, w.coordinates.get(p.operationId).reportedTxHash, w.history(p).filter(({ type }) => type === 'settled_verified').length], ['settled_verified', payment.hash, 1], when);
  }
});
test('no refusal of the recheck says that a payment which was handed out was not sent', async (t) => {
  for (const [refusal, change] of [
    ['commitment_required', (w, p) => w.db.prepare("UPDATE operations SET state = json_remove(state, '$.protocol.commitment') WHERE id = ?").run(p.operationId)],
    ['agreement_terms_mismatch', (w, p) => w.db.prepare("UPDATE operations SET state = json_set(state, '$.protocol.agreement.terms.price.amountOs', '7') WHERE id = ?").run(p.operationId)],
    ['commitment_unverified', () => { standIns.commitments.get = () => { delete standIns.commitments.get; return undefined; }; }],
  ]) for (const handedOut of [true, false]) {
    const w = await retainedLaneWorld(t, standIns), p = await w[handedOut ? 'handOff' : 'seedCommitted']('TEST-refused', { createNonce: 1 }), request = { operationId: p.operationId, token: p.token };
    change(w, p);
    await assert.rejects(handedOut ? w.service.nativePaymentLane({ ...request, key: p.key }) : w.service.issueApprovalChallenge({ ...request, address: w.wallet.address }), (error) => {
      assert.equal(error.code, refusal);
      assert.match(error.message, handedOut ? /; this payment was already handed out and may have been sent: do not pay again$/ : /; nothing was signed or sent$/);
      return true;
    }, `${refusal}, ${handedOut ? 'handed out' : 'not handed out'}`);
  }
});
test('a recheck takes no payment from the journal of the wallet that a cancelled purchase with the same transfer could own', async (t) => {
  for (const [why, shared, lost] of [['another purchase saved the same transfer', true], ['another purchase was handed out with the same transfer, which is no longer saved', true, true], ['a purchase was handed out with another number, which is no longer saved', false, true], ['this purchase alone saved it', false]]) {
    const w = await retainedLaneWorld(t, standIns), earlier = await w.handOff('TEST-earlier', { createNonce: 1 });
    w.ops.transition(earlier.operationId, 'payment_handoff', 'cancelled'); // with no record of it at the source
    if (!shared) w.chainNonce += 1;
    const p = await w.handOff('TEST-later', { createNonce: shared ? 1 : w.chainNonce }, earlier), saved = (one) => w.coordinates.get(one.operationId);
    assert.equal(saved(p).expectedNonce === saved(earlier).expectedNonce, shared, why);
    if (lost) w.db.prepare('DELETE FROM write_coordinates WHERE operation_id = ?').run(earlier.operationId);
    const payment = w.signedTransfer(p);
    await w.sendRecorded(p, payment);
    w.node.set(p, payment);
    if (shared) {
      await assert.rejects(w.recheck(p), code('payment_recovery_uncertain'), why);
      assert.equal((await w.service.cancel({ accountId: w.accountId, operationId: p.operationId })).cancelled, false, why);
      await assert.rejects(w.handOff('TEST-blocked', { createNonce: 1 }), code('unresolved_payment'), why);
    } else await w.recheck(p).catch(() => { /* the seller of this world answers no payment command */ });
    assert.deepEqual([w.operation(p).status, saved(p).reportedTxHash, w.operation(earlier).status, saved(earlier)?.reportedTxHash ?? null], [...(shared ? ['payment_uncertain', null] : ['settled_verified', payment.hash]), 'cancelled', null], why);
  }
});
// The clock advances between approvals while the payer's next transaction number stays the same.
async function issuedAfterCancellation(t) {
  const w = await retainedLaneWorld(t, standIns), earlier = await w.handOff('TEST-first', { createNonce: 1 });
  w.ops.transition(earlier.operationId, 'payment_handoff', 'cancelled');
  w.clock += 1;
  const p = await w.handOff('TEST-next', { createNonce: 1 }, earlier);
  const first = w.coordinates.get(earlier.operationId), next = w.coordinates.get(p.operationId);
  const tuple = ({ network, expectedNonce, from, target, amountOs }) => [network, expectedNonce, from, target, amountOs];
  assert.deepEqual(tuple(first), tuple(next));
  assert.notEqual(first.payloadHash, next.payloadHash);
  const payment = w.signedTransfer(p);
  await w.sendRecorded(p, payment);
  w.node.set(p, payment);
  return { w, p, earlier, payment };
}

for (const evidence of ['saved payload', 'handoff event alone']) {
  test(`a recheck recovers the later payment when the earlier ${evidence} identifies a different payload`, async t => {
    const { w, p, earlier, payment } = await issuedAfterCancellation(t);
    if (evidence === 'handoff event alone') w.db.prepare('DELETE FROM write_coordinates WHERE operation_id = ?').run(earlier.operationId);
    assert.equal((await w.recheck(p)).verification.outcome, 'verified');
    assert.deepEqual([w.operation(p).status, w.coordinates.get(p.operationId).reportedTxHash], ['settled_verified', payment.hash]);
    assert.deepEqual(w.history(p).filter(e => e.type === 'broadcast_reported').map(e => e.data),
      [{ txHash: payment.hash, source: 'retained-native-journal' }]);
    assert.equal(w.operation(earlier).status, 'cancelled');
    assert.equal(w.coordinates.get(earlier.operationId)?.reportedTxHash ?? null, null);
    assert.equal(w.sends(), 0);
  });
}

test('a recheck holds the later payment when the earlier handoff cannot be ruled out', async t => {
  for (const reason of ['payload disagrees with hash', 'missing handoff hash', 'earlier report of this hash']) {
    const { w, p, earlier, payment } = await issuedAfterCancellation(t);
    if (reason === 'payload disagrees with hash') {
      w.db.prepare("UPDATE write_coordinates SET payload = json_set(payload, '$.content.timestamp', ?) WHERE operation_id = ?").run(w.clock, earlier.operationId);
    } else if (reason === 'missing handoff hash') {
      w.db.prepare('DELETE FROM write_coordinates WHERE operation_id = ?').run(earlier.operationId);
      w.db.prepare("UPDATE operation_events SET data = json_remove(data, '$.payloadHash') WHERE operation_id = ? AND type = 'payment_handoff'").run(earlier.operationId);
    } else w.ops.record(earlier.operationId, 'pointer_rejected', { txHash: payment.hash });
    await assert.rejects(w.recheck(p), code('payment_recovery_uncertain'), reason);
    assert.deepEqual([w.operation(p).status, w.coordinates.get(p.operationId).reportedTxHash, w.sends()], ['payment_handoff', null, 0], reason);
  }
});

test('a failed payment signed before activation ends after restart only with a pinned, committed consumer of its number', async t => {
  const { signatureDomainPrefix } = await import('../src/dacs/transaction-signature-domain.mjs');
  const { nativeWalletLaneKey } = await import('../src/wallet/effect-history.mjs');
  const height = 8, rig = await makeRigFixture(t, {
    rpc: 'https://127.0.0.1:53570', genesisHash: IDENTITY, signatureDomainActivationHeight: height,
  });
  async function check(profile) {
    let original, consumer;
    const answers = {}, reads = [];
    const w = await retainedLaneWorld(t, standIns, {
      fileBacked: true, profile, pinVersion: profile?.record.pinVersion, ownRpc: false,
      sourceMembers: source => ({
        // The wallet already proved the original failure. The purchase must still prove who used its number.
        binding: req => req.failedNonceFence === undefined ? source.binding(req) : {
          disposition: 'failed', hash: original.hash, resolved: true, neverExecuted: true, consumedByHash: consumer.hash,
        },
        readRpc: async (path, body) => {
          const { message, data } = body.params[0];
          if (!Object.hasOwn(answers, message)) return source.readRpc(path, body);
          reads.push([message, data]);
          return { result: 200, response: answers[message] };
        },
      }),
    });
    const info = releaseNetworkInfo(true, rig.signatureChainId, height);
    info.nodeVersion = { version: rig.reportedVersion, commit: rig.commit, dirty: false };
    if (profile) w.readNode = (message, data) => {
      const reply = response => Response.json({ result: 200, response, require_reply: false, extra: '' });
      if (message === 'getChainIdentity') return reply(profile.chain);
      if (message === 'getNetworkInfo') return reply(info);
      if (message === 'getAddressNonce') return reply(w.chainNonce);
      if (message === 'getBlockByNumber' && data.blockNumber === 0) return reply({ number: 0, status: 'confirmed', hash: IDENTITY });
    };
    // Under a signed profile the source checks its route with the node owner, over each new connection.
    const connect = () => {
      if (!profile) return;
      const local = { endpoint: profile.deployment.payload.endpoint, connectionId: w.native.context.connectionId };
      w.native.checkRoute = bindProofRoute(() => local, IDENTITY, async () => info).checkRoute;
    };
    connect();
    const p = await w.issue('TEST-before-activation', { createNonce: 1 });
    original = w.signedTransfer(p, { reference_block: height - 2 });
    const row = await w.sendRecorded(p, original);
    if (profile) for (const key of ['network', 'chainIdentity', 'pinVersion']) {
      assert.equal(row.networkBinding[key], profile.record[key], key);
    }
    // A previous observer saved the failure. On cancellation that observer is unavailable.
    assert.equal(w.coordinates.reportHash(p.operationId, original.hash), true);
    w.coordinates.recordObservation(p.operationId, {
      txHash: original.hash, txStatus: 'failed', txNonce: original.content.nonce, slotConsumed: false,
    }, false);
    w.ops.transition(p.operationId, 'payment_handoff', 'payment_uncertain');
    const { from, amount, nonce, timestamp } = original.content;
    const other = nativePaymentContent({ from, to: '0x' + OTHER, amount, nonce, timestamp: timestamp + 1 });
    consumer = signedTransaction({ ...other, reference_block: height },
      w.wallet.signHex, signatureDomainPrefix(rig.signatureChainId));
    const block = { number: height - 1, hash: 'a'.repeat(64) };
    const closed = { ...row, stage: 'failed', failure: { supersededByHash: consumer.hash, blockNumber: height },
      closing: { build: '1.0.0-rc.35@6efbaae1d337adc89009955b59585dc25bee568a', forks: { l2psSettlement: 0, referenceBlockRoom10: true }, block, failure: { blockNumber: block.number, blockHash: block.hash, nonceFence: 1, usedByFailure: false } } };
    await w.durable.put(intentKey(original.hash), closed);
    await w.durable.put(nativeWalletLaneKey(w.native.source.pins, w.wallet.address), closed);
    w.node.answer(original.hash, { observation: { status: 'unavailable' } });
    Object.assign(answers, {
      getNetworkInfo: info,
      getTransactionStatus: { state: 'included', blockNumber: height, resultCommittedInBlock: height + 1, checkedThroughBlock: height + 1 },
      getTxByHash: { ...consumer, status: 'confirmed', blockNumber: height },
      getBlockByNumber: { number: height, status: 'confirmed', content: { ordered_transactions: [consumer.hash] } },
    });
    const cancel = () => w.service.cancel({ accountId: w.accountId, operationId: p.operationId });
    await w.restart();
    connect();
    reads.length = 0;
    const result = await cancel();
    if (!profile) {
      assert.equal(result.cancelled, false);
      assert.match(result.message, /missing a pinned signature chain id/);
      assert.equal(w.operation(p).status, 'payment_uncertain');
    } else {
      assert.equal(result.cancelled, true, result.message);
      assert.equal(w.operation(p).status, 'cancelled');
      assert.equal(w.history(p).filter(event => event.type === 'cancelled').length, 1);
    }
    assert.deepEqual(reads.filter(([name]) => name === 'getTxByHash'), [['getTxByHash', { hash: consumer.hash }]]);
    assert.deepEqual(await w.durable.get(intentKey(original.hash)), closed);
    assert.equal(w.sends(), 0);
  }
  await check();
  await withOperator(rig.operatorKey, () => withRigProfile(rig.path, check, { write() {} }));
});

test('an ordinary issued payment settles once across two rechecks without another send', async t => {
  const w = await retainedLaneWorld(t, standIns), p = await w.issue('TEST-retry', { createNonce: 1 });
  const payment = w.signedTransfer(p);
  await w.sendRecorded(p, payment);
  w.node.set(p, payment);
  assert.equal((await w.recheck(p)).verification.outcome, 'verified');
  await w.recheck(p);
  assert.deepEqual([w.operation(p).status, w.coordinates.get(p.operationId).reportedTxHash], ['settled_verified', payment.hash]);
  assert.equal(w.history(p).filter(e => e.type === 'settled_verified').length, 1);
  assert.equal(w.sends(), 0);
});

test('a payment needs seven minutes before every end its purchase has, and an end that cannot be read starts none', () => {
  const at = (ms) => NOW + ms, left = at(PAYMENT_MIN_LEFT_MS), iso = (ms) => new Date(ms).toISOString();
  const purchase = ({ terms = iso(left), row = iso(left), session = left, delegation = left, delegated = true, status = 'approved' } = {}) => ({ status, expiresAt: row,
    terms: { approvalExpiresAt: terms, protocol: delegated ? { sellerTransport: { delegation: {} } } : {} },
    state: { protocol: delegated ? { sessionBegin: { scope: { expiresAt: session } }, sessionDelegation: { payload: { expiresAt: delegation } } } : {} } });
  const check = (options) => () => requirePaymentTime(purchase(options), NOW);
  assert.equal(PAYMENT_START_MIN_LEFT_MS, PAYMENT_MIN_LEFT_MS);
  assert.doesNotThrow(check());
  assert.doesNotThrow(check({ delegated: false }), 'a purchase without a delegated session has only its approval\'s two ends');
  for (const [name, options] of Object.entries({ 'the terms\' end': { terms: iso(left - 1) }, 'the row\'s end': { row: iso(left - 1) }, 'the session\'s end': { session: left - 1 }, 'the signed delegation\'s end': { delegation: left - 1 },
    'the terms\' end without a session': { delegated: false, terms: iso(left - 1) }, 'the row\'s end without a session': { delegated: false, row: iso(left - 1) } })) assert.throws(check(options), tooShort, name);
  for (const unreadable of [null, 'soon', '2030-01-01', Infinity]) {
    for (const end of ['terms', 'row', 'session', 'delegation']) assert.throws(check({ [end]: unreadable }), tooShort, `${end}: ${unreadable}`);
  }
  assert.throws(check({ row: iso(left - 1) }), { message: `${lessThanSeven}; prepare a new purchase` });
});
// The read below moves the clock from eight minutes before the end to one millisecond too late, so only the check after it can refuse.
const EIGHT_MINUTES = 8 * 60_000, runsOut = (w) => { w.clock = NOW + EIGHT_MINUTES - PAYMENT_MIN_LEFT_MS + 1; };
test('time that runs out while the handoff reads the wallet\'s number saves no number and pays nothing', async (t) => {
  const w = await retainedLaneWorld(t, standIns), p = await w.seedCommitted('TEST-number-read', { expiresAt: new Date(NOW + EIGHT_MINUTES).toISOString() }), request = { operationId: p.operationId, token: p.token };
  const { challengeId, message } = await w.service.issueApprovalChallenge({ ...request, address: w.wallet.address }), { getAddressNonce } = w.chain;
  w.chain.getAddressNonce = async (...args) => { runsOut(w); return getAddressNonce(...args); };
  const refused = await w.service.approve({ ...request, challengeId, signature: w.wallet.signHex(message) });
  assert.deepEqual([refused.refused, refused.refusal, refused.payload], ['payment_time_too_short', `${lessThanSeven}; prepare a new purchase`, null]);
  assert.deepEqual([w.operation(p).status, w.coordinates.get(p.operationId), w.sends()], ['approved', null, 0]);
});
test('a seller session that ends while the lane is read keeps the payment from the wallet and the purchase held', async (t) => {
  const w = await retainedLaneWorld(t, standIns), p = await w.handOff('TEST-lane-read'), read = w.chain.getTransactionFees;
  seedSession(w, p, { session: NOW + EIGHT_MINUTES });
  w.chain.getTransactionFees = async (...args) => { w.clock = NOW + EIGHT_MINUTES; return read(...args); };
  await assert.rejects(w.service.nativePaymentLane({ operationId: p.operationId, token: p.token, key: p.key }), { code: 'session_key_expired', message: /may have been sent: do not pay again/ });
  assert.deepEqual([w.operation(p).status, w.operation(p).state.protocol.nativePaymentLaneIssued, w.sends()], ['payment_handoff', undefined, 0], 'the wallet guard was not handed out');
});
