import test from 'node:test';
import assert from 'node:assert/strict';
import { T0, api, inWalletPass, outcomes, preparedWrite, settlingWorld, spyTransactionSignatures } from './helpers/seller-node-wallet-world.mjs';

test('the wallet refuses a fresh CREATE after an hour waiting to enter its pass', async t => {
  let at = T0;
  const world = await settlingWorld(t, { clock: { now: () => at } });
  const { wallet, request } = await preparedWrite(world);
  const { approval } = await wallet.approveAhead(request);
  at += 3_599_999;
  assert.equal(approval.revision(), approval.approvalHash);
  at += 2;
  assert.equal(approval.revision(), null);
  const answer = await wallet.request(request, { approval });
  assert.equal(answer.error.code, 'not-authorized');
  await approval.release();
  assert.deepEqual(outcomes(world), ['released']);
  assert.equal(world.node.broadcasts.length, 0);
});

const minute = 60_000;

for (const [label, elapsed, preReleased] of [['61 minutes', 61 * minute, true], ['a clock rollback', -1, false]]) {
  test(`a recorded decision expires after ${label} and the next resume asks once`, async t => {
    let at = T0;
    const world = await settlingWorld(t, { clock: { now: () => at } });
    const { wallet, request } = await preparedWrite(world);
    const first = await wallet.approveAhead(request);
    const recorded = JSON.parse(first.approval.requestText);
    await first.approval.release();
    at += 61 * minute;
    const resume = () => wallet.approveRecorded(recorded, { preReleased });
    const { approval } = await resume();
    assert.equal(approval.revision(), approval.approvalHash);
    at += elapsed;
    assert.equal(approval.revision(), null);
    assert.equal((await wallet.request(request, { approval })).error.code, 'not-authorized');
    await approval.release();
    assert.deepEqual(outcomes(world), ['released', 'released']);
    assert.deepEqual([world.node.confirms.length, world.node.broadcasts.length], [0, 0]);

    at += minute;
    const asks = world.approve.accepted.length;
    const next = await resume();
    assert.equal(world.approve.accepted.length, asks + 1);
    assert.equal(next.approval.revision(), next.approval.approvalHash);
    await next.approval.release();
  });
}

test('a recorded write uses the hour of its new decision even when the first is older', async t => {
  let at = T0;
  const world = await settlingWorld(t, { clock: { now: () => at } });
  const { wallet, request } = await preparedWrite(world);
  at = T0 - 120 * minute;
  const first = await wallet.approveAhead(request);
  const recorded = JSON.parse(first.approval.requestText);
  await first.approval.release();
  at = T0 - 59 * minute;
  const { approval } = await wallet.approveRecorded(recorded, { preReleased: true });
  at = T0;
  const context = api.passContext({ operationClass: 'job-create', currentAuthorization: () => true });
  const answer = await inWalletPass(world, () => wallet.request(request, { approval }), { context });
  assert.equal(answer.success, true);
  assert.deepEqual([world.node.confirms.length, world.node.broadcasts.length], [1, 1]);
});

for (const [label, pass, failsAtKey, reached] of [
  ['a write refused by the last content check never reached its key', { feeCeilingOs: '1' }, false, false],
  ['a write whose key call fails may have been signed', {}, true, true],
  ['a signed write reached its key', {}, false, true],
]) {
  test(`the approval says whether the key may have signed: ${label}`, async t => {
    let keyCalls = 0;
    const signatures = await spyTransactionSignatures(t.mock, () => {}, { onInnerSign: ({ inTransaction }) => {
      if (!inTransaction) return;
      keyCalls++;
      // Asked in the same step as the key call, so nothing can still say that the key was not used.
      assert.equal(approval.keyReached(), true);
      if (failsAtKey) throw new Error('TEST key failed');
    } });
    const world = await settlingWorld(t);
    const { wallet, request } = await preparedWrite(world);
    const { approval } = await wallet.approveAhead(request);
    assert.equal(approval.keyReached(), false);
    const context = api.passContext({ operationClass: 'job-create', currentAuthorization: () => true });
    const answer = await inWalletPass(world, () => wallet.request(request, { approval }), { context, ...pass });
    assert.equal(answer.success, reached && !failsAtKey, JSON.stringify(answer));
    if (!reached) assert.equal(answer.error.code, 'write-fee-cap', 'the fee check after the seller\'s own last check refused it');
    assert.deepEqual([keyCalls, signatures.length, world.node.broadcasts.length], [reached ? 1 : 0, answer.success ? 1 : 0, answer.success ? 1 : 0]);
    assert.equal(approval.keyReached(), reached);
  });
}

for (const fault of ['throw', 'hour']) {
  test(`wallet approval expiry persists after the clock recovers (${fault})`, async t => {
    let at = T0;
    const world = await settlingWorld(t, { clock: { now() {
      if (at === null) throw new Error('clock unavailable');
      return at;
    } } });
    const { wallet, request } = await preparedWrite(world);
    const { approval } = await wallet.approveAhead(request);
    at = fault === 'throw' ? null : T0 + 60 * minute;
    assert.equal(approval.revision(), null);
    at = T0 + 1;
    assert.equal(approval.revision(), null);
    assert.equal((await wallet.request(request, { approval })).error.code, 'not-authorized');
    await approval.release();
    assert.deepEqual(outcomes(world), ['released']);
    assert.deepEqual([world.node.confirms.length, world.node.broadcasts.length], [0, 0]);
  });
}
