import test from 'node:test';
import assert from 'node:assert/strict';
import { channelWorld, jobOperation, unpaidPurchase } from './helpers/approval-channel-world.mjs';
import { address, requestFor, seller, sourceBinding } from './helpers/d5-policy-fixtures.mjs';
import { createApprovalHold, takeApprovalHold } from '../src/devnet-demo/approval-hold.mjs';

const hour = 3_600_000;
const requestForCommitment = () => requestFor({ artifactKind: 'FinalityCommitmentRecord' });

async function obtain(world, mode) {
  const request = requestForCommitment(), approve = world.composed(mode === 'manual' ? 'manual' : 'policy');
  const decision = jobOperation(world.channel.endSignal).run(() => approve(request));
  const start = world.clock.wallMs;
  if (mode !== 'policy') {
    const id = await world.nextAsk();
    await world.decide(id, world.summary(id).approvalHash);
    world.clock.wallMs += 250;
    await world.tick();
  }
  assert.equal(await decision, true);
  const attempt = { expired: () => approve.expired(request) };
  const hold = createApprovalHold({ requestText: JSON.stringify(request), attempt, stopped: () => false,
    settle: () => approve.settle(request, 'released'), settleSent: () => assert.fail('no send') });
  return { hold, start };
}

for (const mode of ['manual', 'policy', 'held']) {
  test(`${mode} approval lasts until the hour from the answer, including time waiting for publication locks`, async t => {
    const world = await channelWorld(t, { resolvePurchase: () => ({ ...unpaidPurchase(), prePaymentOpen: mode === 'policy' ? true : null }) });
    const { hold, start } = await obtain(world, mode);
    world.clock.wallMs = start + hour - 1;
    assert.equal(hold.revision(), hold.approvalHash);
    world.clock.wallMs++;
    assert.equal(hold.revision(), null);
    world.clock.wallMs++;
    assert.equal(takeApprovalHold(hold), null);
    await hold.release();
    assert.equal(world.ledgerLines().at(-1).reason, 'approval-expired');
    assert.equal(world.ledger().rows.some(row => row.signAuthorized && row.outcome === null), false);
    await world.reopen();
    const next = await obtain(world, mode);
    assert.equal(next.hold.revision(), next.hold.approvalHash);
    assert.equal(world.seen.length, mode === 'policy' ? 0 : 2);
    await next.hold.release();
  });
}

test('a pass that took the approval one millisecond before the hour checks it again before signing', async t => {
  const world = await channelWorld(t), { hold, start } = await obtain(world, 'manual');
  world.clock.wallMs = start + hour - 1;
  assert.ok(takeApprovalHold(hold));
  world.clock.wallMs += 2;
  assert.equal(hold.revision(), null);
});

test('an invalid clock ends the approval through subsequent valid readings', async t => {
  const world = await channelWorld(t), { hold, start } = await obtain(world, 'manual');
  world.clock.wallMs = NaN;
  assert.equal(hold.revision(), null);
  world.clock.wallMs = start + 1;
  assert.equal(hold.revision(), null);
  await hold.release();
  assert.equal(world.ledgerLines().at(-1).reason, 'approval-expired');
});

test('concurrent releases of one expired manual approval share one ledger entry', async t => {
  const world = await channelWorld(t), request = requestForCommitment(), approve = world.composed('manual');
  const decision = jobOperation(world.channel.endSignal).run(() => approve(request));
  const id = await world.nextAsk();
  await world.decide(id, world.summary(id).approvalHash);
  await world.tick();
  assert.equal(await decision, true);
  world.clock.wallMs += hour;
  assert.equal(approve.expired(request), true);
  await Promise.all([approve.settle(request, 'released'), approve.settle(request, 'released')]);
  await approve.settle(request, 'released');
  assert.equal(world.ledgerLines().filter(line => line.reason === 'approval-expired').length, 1);
});

test('a clock that throws ends a manual approval through subsequent valid readings', async t => {
  const world = await channelWorld(t), { hold, start } = await obtain(world, 'manual');
  Object.defineProperty(world.clock, 'wallMs', { get() { throw new Error('clock unavailable'); } });
  assert.equal(hold.revision(), null);
  Object.defineProperty(world.clock, 'wallMs', { value: start + 1, writable: true });
  assert.equal(hold.revision(), null);
  await hold.release();
  assert.equal(world.ledgerLines().at(-1).reason, 'approval-expired');
});

test('an unpolled manual decision expires on release and leaves its history available', async t => {
  const world = await channelWorld(t), { hold, start } = await obtain(world, 'manual');
  const scope = { seller, address, sourceBinding };
  const approvals = () => world.manual.approvedCreateRequests(scope);
  const [first] = await approvals();
  assert.ok(first);
  world.clock.wallMs = start + hour;
  await hold.release();
  assert.equal(world.ledgerLines().at(-1).reason, 'approval-expired');
  assert.deepEqual(await approvals(), []);
  await world.reopen();
  assert.deepEqual(await approvals(), []);
  const history = await world.manual.approvedCreateRequests({ ...scope, writesTo: first.request.content.logicalAddress });
  assert.equal(history.some(entry => entry.approved), true);
  await obtain(world, 'manual');
  assert.equal((await approvals()).length, 1);
});

test('the policy records expiry when the first check at the hour is release', async t => {
  const world = await channelWorld(t, { resolvePurchase: () => ({ ...unpaidPurchase(), prePaymentOpen: true }) });
  const approve = world.composed(), request = requestForCommitment();
  assert.equal(await jobOperation(world.channel.endSignal).run(() => approve(request)), true);
  world.clock.wallMs += hour;
  await approve.settle(request, 'released');
  assert.equal(world.ledgerLines().at(-1).reason, 'approval-expired');
});

test('a sign line stays open on an unrecognised release reason', async t => {
  const world = await channelWorld(t, { resolvePurchase: () => ({ ...unpaidPurchase(), prePaymentOpen: true }) });
  const approve = world.composed(), request = requestForCommitment();
  assert.equal(await jobOperation(world.channel.endSignal).run(() => approve(request)), true);
  const before = world.ledgerLines();
  await assert.rejects(approve.releaseUnsent(request, 'unknown'), TypeError);
  assert.deepEqual(world.ledgerLines(), before);
  assert.equal(world.ledger().rows.some(row => row.signAuthorized && row.outcome === null), true);
});
