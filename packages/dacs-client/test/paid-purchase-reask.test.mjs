// A paid buyer whose seller could not finish the first claim asks again until it has its receipt. The answers here are the running
// seller's own: the front only relays them, and only the scripted node stops answering.
import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalize, finalityCommitmentAddress } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';

await import('../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { delegatedBuyerWorld } = await import('./helpers/delegated-buyer-world.mjs');
const { approvedPaidPurchase, assertReceiptHeld, entriesOn, plannedPaidPurchase, protocolOf } = await import('./helpers/paid-receipt-steps.mjs');
const { REASK_GAP_MS, savedCommandBody } = await import('../src/dacs/delegated-commands.mjs');

const { commitments: COMMITMENTS, payments: PAYMENTS } = DACS_SELLER_HTTP_PATHS;
/** Longer than the seller's work lease: work that a failed claim left open is free again. */
const PAST_THE_LEASE_MS = 301_000;

/** The seller's own answers on `route` so far, each its status and its code or result. */
const sellerAnswers = (b, route) => b.relayed(route).map(({ host }) => {
  const { answer } = JSON.parse(host.body.toString('utf8')).result;
  return `${host.status} ${answer.error ?? answer.status}`;
});
/** While the seller works on its first command on `route`, the first node read that `matches(address, earlier)` accepts is not answered. */
function failOneRead(b, route, matches) {
  const { script } = b.native.node, earlier = [];
  let failed = false;
  script.programRead = (record) => {
    if (failed || b.commandSends(route).length === 0 || b.relayed(route).length > 0) return record;
    const address = record?.metadata.logicalAddress ?? '';
    failed = matches(address, earlier);
    earlier.push(address);
    if (failed) throw new Error('TEST the node does not answer');
    return record;
  };
  return () => { script.programRead = null; return failed; };
}
/** Checks once per gap, then once the seller's lease is over, until purchase `p` reaches `stage`. */
async function checkUntil(b, p, stage) {
  for (const wait of [REASK_GAP_MS, REASK_GAP_MS, PAST_THE_LEASE_MS]) {
    b.advanceBoth(wait);
    await p.call('protocolRecheck');
    if (protocolOf(b, p).stage === stage) return;
  }
}
/**
 * One check that is still asking when the seller's lease ends. The shared clock stands still while a call runs, so it is moved past the lease
 * once the buyer has saved two answers that the payment is in progress, in the pause before it asks again; the same call must then bring the order.
 */
async function checkPastTheLease(b, p) {
  b.advanceBoth(REASK_GAP_MS);
  const saved = () => entriesOn(b, p, PAYMENTS).filter(([, entry]) => entry.stage === 'answered').length;
  const before = b.relayed(PAYMENTS).length, savedBefore = saved(), asked = () => sellerAnswers(b, PAYMENTS).slice(before);
  let over = false;
  const check = p.call('protocolRecheck').finally(() => { over = true; });
  check.catch(() => {});
  for (let tries = 0; !over && saved() < savedBefore + 2 && tries < 2_400; tries += 1) await new Promise((resolve) => { setTimeout(resolve, 25); });
  assert.deepEqual(asked().slice(0, 2), ['200 held', '200 held'], 'two answers within a minute that the payment is in progress, while the seller holds its lease');
  assert.deepEqual([over, protocolOf(b, p).stage], [false, 'payment-observed'], 'the call is still asking and nothing is delivered before the lease ends');
  b.advanceBoth(PAST_THE_LEASE_MS);
  await check;
  assert.equal(protocolOf(b, p).stage, 'delivered');
}
/** Asserts that every later command on `route` is a new request that names the first and carries its payload byte for byte. */
function assertAskedAgain(b, p, route) {
  const [[firstId, first], ...later] = entriesOn(b, p, route), payload = canonicalize(savedCommandBody(first).body.payload);
  assert.ok(later.length > 0, 'the seller was asked again');
  for (const [requestId, entry] of later) {
    assert.deepEqual([requestId === firstId, entry.reaskOf, canonicalize(savedCommandBody(entry).body.payload)], [false, firstId, payload]);
  }
  const ids = b.commandSends(route).map(({ requestId }) => requestId);
  assert.equal(new Set(ids).size, ids.length, 'no command was sent twice');
}

const DELIVERABLE_READ = (address) => address.startsWith('dacs4:deliverable:');
const FAILED_READS = [
  ['its Deliverable cannot be read back', DELIVERABLE_READ, () => {}],
  ['its Deliverable cannot be read back, and the buyer restarts', DELIVERABLE_READ, (b) => b.restart()],
  ['its Deliverable cannot be read back, and the seller restarts', DELIVERABLE_READ, (b) => b.host.restart()],
];
for (const [name, matches, between] of FAILED_READS) {
  test(`a paid buyer receives its order after the seller answered the first claim with no result: ${name}`, async (t) => {
    const b = await delegatedBuyerWorld(t, { paid: true }), p = await approvedPaidPurchase(b), restoreNode = failOneRead(b, PAYMENTS, matches);
    await p.call('reportWalletResult', { txHash: b.buyerPays(p) });
    assert.equal(restoreNode(), true, 'the chosen read failed');
    assert.match(sellerAnswers(b, PAYMENTS).join(), /^503 [a-z_]+$/, 'the seller signed one answer without a result');
    assert.deepEqual([b.stored(p.id).status, protocolOf(b, p).stage], ['settled_verified', 'payment-observed'], 'the payment stands and its order is open');
    const signatures = b.signatures();
    await between(b);
    await checkPastTheLease(b, p);
    assertReceiptHeld(b, p, name);
    assertAskedAgain(b, p, PAYMENTS);
    assert.equal(b.signatures(), signatures, 'no wallet signature was asked for');
  });
}

test('a paid buyer whose seller cannot read the finished order\'s commitment again for its answer is told that the payment is in progress, and receives its order in the same call', async (t) => {
  const b = await delegatedBuyerWorld(t, { paid: true }), p = await approvedPaidPurchase(b);
  const restoreNode = failOneRead(b, PAYMENTS, (address, earlier) => address.startsWith('dacs3:commit:') && earlier.some((read) => read.startsWith('dacs4:evidence:')));
  const report = p.call('reportWalletResult', { txHash: b.buyerPays(p) });
  while (b.relayed(PAYMENTS).length === 0) await new Promise((resolve) => { setTimeout(resolve, 25); });
  assert.equal(restoreNode(), true, 'the chosen read failed');
  assert.deepEqual(sellerAnswers(b, PAYMENTS), ['200 held'], 'the seller signed that the payment is in progress');
  b.advanceBoth(PAST_THE_LEASE_MS);
  await report;
  assertReceiptHeld(b, p);
  assertAskedAgain(b, p, PAYMENTS);
});

test('a buyer whose seller answered the commitment with no result asks again and may then pay', async (t) => {
  const b = await delegatedBuyerWorld(t, { paid: true }), { p, signature } = await plannedPaidPurchase(b);
  const restoreNode = failOneRead(b, COMMITMENTS, (address) => address.startsWith('dacs3:commit:') || address === '');
  await p.call('agreementSubmit', signature);
  assert.equal(restoreNode(), true, 'the chosen read failed');
  assert.match(sellerAnswers(b, COMMITMENTS).join(), /^503 [a-z_]+$/, 'the seller signed one answer without a result');
  assert.deepEqual([b.stored(p.id).status, protocolOf(b, p).stage], ['agreement_pending', 'agreement-anchored'], 'nothing can be paid yet');
  await p.call('protocolRecheck');
  assert.equal(b.commandSends(COMMITMENTS).length, 1, 'a check inside the gap sends nothing');
  b.restart();
  await checkUntil(b, p, 'seller-committed');
  assert.deepEqual([b.stored(p.id).status, protocolOf(b, p).stage], ['awaiting_approval', 'seller-committed'], 'the seller committed');
  assertAskedAgain(b, p, COMMITMENTS);
  assert.equal(b.native.createsAt(finalityCommitmentAddress(p.jobId)), 1, 'one commitment was written');
});
