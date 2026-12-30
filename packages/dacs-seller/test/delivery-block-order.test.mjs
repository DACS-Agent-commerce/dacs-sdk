// A purchase is committed, paid and delivered in the order of its blocks, whatever the seller's clock shows. The real seller host runs over
// the scripted node of nativePaymentWorld, with block times that do not follow the host's clock.
import test from 'node:test';
import assert from 'node:assert/strict';
import { T0, nativePaymentWorld } from './helpers/native-payment-wire-fixture.mjs';

const SECOND = 1000, MINUTE = 60 * SECOND, DAY = 24 * 60 * MINUTE;
const deliveryBlockEarly = { early: (kind) => (kind === 'Deliverable' ? 15 * SECOND : 0) };

/**
 * A committed purchase. The host's clock is `offBy` ms ahead of the chain's; the block of a `kind` CREATE is stamped `early(kind, now)` ms
 * before it is sent. `wait` ms pass for both between the Agreement and the commitment, as they do while the Agreement's block is awaited.
 * `moveClock(ms)` sets the host's clock that much further from the chain's.
 */
async function committedPurchase(t, { offBy = 0, early = () => 0, wait = 0, ...listing } = {}) {
  let ahead = offBy;
  const world = await nativePaymentWorld(t, { ...listing, startAt: T0 + offBy, stampedAt: (kind, now) => now - ahead - early(kind, now - ahead) });
  const p = await world.purchase({ commit: false });
  if (wait > 0) world.advance(wait);
  const committed = await p.commit();
  const moveClock = (milliseconds) => { ahead += milliseconds; world.setClock(world.clock() + milliseconds); };
  return { world, p, committed, moveClock };
}

const deliveryStatus = ({ body }) => body.delivery?.status ?? body.error;
const records = (world, p) => ({ paymentEvidence: world.evidenceCreates(p), deliverables: world.deliverableWrites(p), deliveryEvidence: world.deliveryEvidenceWrites(p) });

/** One payment evidence, one Deliverable and one delivery evidence, each signed and applied once. */
function assertDeliveredOnce(world, p, answer, { broadcasts = 1 } = {}) {
  assert.equal(answer.status, 200, answer.text);
  assert.ok(['delivery-ready', 'delivered'].includes(deliveryStatus(answer)), answer.text);
  assert.deepEqual(records(world, p), { paymentEvidence: 1, deliverables: 1, deliveryEvidence: 1 });
  const { evidenceSignatures, walletSignatures, walletBroadcasts, resends } = world.counts;
  assert.deepEqual({ evidenceSignatures, walletSignatures, walletBroadcasts, resends }, { evidenceSignatures: 2, walletSignatures: 1, walletBroadcasts: broadcasts, resends: 0 });
}

for (const [name, options] of [
  ["only the Deliverable's block is stamped 15 seconds before the seller's check", deliveryBlockEarly],
  ['every block is stamped 17 seconds early', { early: () => 17 * SECOND, wait: 18 * SECOND }],
  ['every block is stamped 42 seconds early', { early: () => 42 * SECOND, wait: 43 * SECOND }],
  ['every block carries the same time', { early: (_kind, now) => now - T0 }],
  ["the seller's clock is 10 minutes slow", { offBy: -10 * MINUTE }],
  ["the seller's clock is a day slow and the deadline is two days", { offBy: -DAY, deadlineSecAfterCommit: 2 * DAY / SECOND }],
]) {
  test(`a purchase is delivered once when ${name}`, async (t) => {
    const { world, p, committed } = await committedPurchase(t, options);
    assert.equal(committed.status, 200, committed.text);
    assertDeliveredOnce(world, p, await p.send(p.pay()));
  });
}

const answered = ({ body }) => { const delivery = { ...body.delivery }; delete delivery.reason; return delivery; };

for (const [name, stamped] of [
  ['400 ms before the seller\'s check', (now) => now - 400],
  ['a second before the seller\'s check', (now) => now - SECOND],
  ['a minute before the seller\'s check', (now) => now - MINUTE],
  ['at the time of the payment\'s block', (_now, paidAt) => paidAt],
]) {
  test(`a delivery whose block is stamped ${name} is written once, and the same request after a restart gets the same delivery and evidence`, async (t) => {
    let paidAt;
    const { world, p } = await committedPurchase(t, { early: (kind, now) => (kind === 'Deliverable' ? now - stamped(now, paidAt) : 0) });
    const txHash = p.pay();
    paidAt = world.clock();
    world.advance(5 * SECOND);
    const checkedFrom = world.clock(), first = await p.send(txHash);
    assertDeliveredOnce(world, p, first);
    assert.ok(first.body.delivery.anchorReceipt.blockRef.timestamp < checkedFrom, 'the block is stamped before the seller checked the delivery');
    assert.match(first.body.delivery.evidenceHash, /^[0-9a-f]{64}$/);
    await world.restart();
    const again = await p.send(txHash);
    assertDeliveredOnce(world, p, again);
    // `reason` only says which of the seller's reads answered.
    assert.deepEqual(answered(again), answered(first));
  });
}

for (const [name, offBy] of [["after the Agreement's deadline", -DAY], ["before the Agreement's own time", 10 * MINUTE]]) {
  test(`a commitment whose block is ${name} is refused before any payment`, async (t) => {
    const { world, p, committed } = await committedPurchase(t, { offBy });
    assert.equal(committed.status, 503, committed.text);
    assert.equal(world.grantedReceipts(), 0);
    assert.deepEqual(records(world, p), { paymentEvidence: 0, deliverables: 0, deliveryEvidence: 0 });
  });
}

for (const [name, jump] of [['10 minutes ahead', 10 * MINUTE], ['10 minutes back', -10 * MINUTE]]) {
  test(`a paid purchase is delivered once when the seller's clock jumps ${name} after the payment`, async (t) => {
    const { world, p, moveClock } = await committedPurchase(t);
    const txHash = p.pay();
    moveClock(jump);
    assertDeliveredOnce(world, p, await p.send(txHash));
  });
}

test('a paid purchase is delivered once when the seller restarts between an early-stamped delivery and payment evidence', async (t) => {
  const { world, p } = await committedPurchase(t, deliveryBlockEarly);
  const txHash = p.pay();
  world.faults.walletBroadcast = 1;
  const cut = await p.send(txHash);
  assert.equal(cut.body.status, 'held', cut.text);
  assert.deepEqual(records(world, p), { paymentEvidence: 0, deliverables: 1, deliveryEvidence: 0 });
  await world.restart();
  assertDeliveredOnce(world, p, await p.send(txHash), { broadcasts: 2 });
});

test('a paid purchase is delivered once when the seller restarts between an early-stamped delivery and its read-back', async (t) => {
  const { world, p } = await committedPurchase(t, deliveryBlockEarly);
  const { source } = world.anchors, shown = source.binding;
  const isDeliverable = (hash) => world.node.applied.some((entry) => entry.hash === hash && entry.artifactKind === 'Deliverable');
  source.binding = async (query) => {
    if (isDeliverable(query.hash)) throw new Error('TEST the node does not answer');
    return shown(query);
  };
  const txHash = p.pay();
  const cut = await p.send(txHash);
  assert.ok(!['delivery-ready', 'delivered'].includes(deliveryStatus(cut)), cut.text);
  assert.deepEqual(records(world, p), { paymentEvidence: 0, deliverables: 1, deliveryEvidence: 0 });
  source.binding = shown;
  await world.restart();
  assertDeliveredOnce(world, p, await p.send(txHash));
});
