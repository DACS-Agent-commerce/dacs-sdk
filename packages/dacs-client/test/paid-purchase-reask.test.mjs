// A paid buyer whose seller could not finish the first claim asks again until it has its receipt. The answers here are the running
// seller's own: the front only relays them, and only the scripted node stops answering. An answer without a result is undecided and not signed.
import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalize, finalityCommitmentAddress } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';

await import('../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { delegatedBuyerWorld } = await import('./helpers/delegated-buyer-world.mjs');
const { approvedPaidPurchase, assertReceiptHeld, assertUndecidedAnswer, entriesOn, paymentHeaders, plannedPaidPurchase, protocolOf, sentOn } = await import('./helpers/paid-receipt-steps.mjs');
const { REASK_GAP_MS, savedCommandBody } = await import('../src/dacs/delegated-commands.mjs');

const { commitments: COMMITMENTS, payments: PAYMENTS } = DACS_SELLER_HTTP_PATHS;
/** Longer than the seller's work lease: work that a failed claim left open is free again. */
const PAST_THE_LEASE_MS = 301_000;

/** The seller's own answers on `route` so far, each its status and its code or result; an undecided one is not signed and has only a code. */
const sellerAnswers = (b, route) => b.relayed(route).map(({ host }) => {
  const { error, result } = JSON.parse(host.body.toString('utf8'));
  return `${host.status} ${error ?? result.answer.error ?? result.answer.status}`;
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
 * Asserts that every later command on `route` is a new request that names the first and carries its payload byte for byte. With `resent`
 * the first command itself went out once more, byte for byte, before any new one; no command is sent twice otherwise.
 */
function assertAskedAgain(b, p, route, { resent = false } = {}) {
  const [[firstId, first], ...later] = entriesOn(b, p, route), payload = canonicalize(savedCommandBody(first).body.payload);
  assert.ok(later.length > 0, 'the seller was asked again');
  for (const [requestId, entry] of later) {
    assert.deepEqual([requestId === firstId, entry.reaskOf, canonicalize(savedCommandBody(entry).body.payload)], [false, firstId, payload]);
  }
  const [firstSent, ...laterSent] = sentOn(b, route);
  if (resent) assert.equal(laterSent.shift(), firstSent, 'the first command goes out once more, byte for byte, before any new one');
  if (route === PAYMENTS) {
    const headers = paymentHeaders(b).map((header) => header['x-dacs-replay-only']);
    assert.deepEqual(headers, [undefined, ...(resent ? ['1'] : []), ...laterSent.map(() => undefined)]);
  }
  const ids = [firstSent, ...laterSent].map((text) => JSON.parse(text).requestId);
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
    assertUndecidedAnswer(b, p, PAYMENTS, /^503 [a-z_]+$/, {}, name);
    assert.equal(b.relayed(PAYMENTS).length, 1, 'the seller gave one answer without a result');
    assert.deepEqual([b.stored(p.id).status, protocolOf(b, p).stage], ['settled_verified', 'payment-observed'], 'the payment stands and its order is open');
    const signatures = b.signatures();
    await between(b);
    await checkUntil(b, p, 'delivered');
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
  assertAskedAgain(b, p, PAYMENTS, { resent: true });
});

test('a buyer whose seller answered the commitment with no result asks again and may then pay', async (t) => {
  const b = await delegatedBuyerWorld(t, { paid: true }), { p, signature } = await plannedPaidPurchase(b);
  const restoreNode = failOneRead(b, COMMITMENTS, (address) => address.startsWith('dacs3:commit:') || address === '');
  await p.call('agreementSubmit', signature);
  assert.equal(restoreNode(), true, 'the chosen read failed');
  assert.match(sellerAnswers(b, COMMITMENTS).join(), /^503 [a-z_]+$/, 'the seller gave one answer without a result');
  assertUndecidedAnswer(b, p, COMMITMENTS, /^503 [a-z_]+$/);
  assert.deepEqual([b.stored(p.id).status, protocolOf(b, p).stage], ['agreement_pending', 'agreement-anchored'], 'nothing can be paid yet');
  await p.call('protocolRecheck');
  assert.equal(b.commandSends(COMMITMENTS).length, 1, 'a check inside the gap sends nothing');
  b.restart();
  await checkUntil(b, p, 'seller-committed');
  assert.deepEqual([b.stored(p.id).status, protocolOf(b, p).stage], ['awaiting_approval', 'seller-committed'], 'the seller committed');
  assertAskedAgain(b, p, COMMITMENTS, { resent: true });
  assert.equal(b.native.createsAt(finalityCommitmentAddress(p.jobId)), 1, 'one commitment was written');
});

test('a paid buyer can explicitly resume one pending payment from signed Agreement state', async (t) => {
  const { protocolView } = await import('../src/dacs/protocol-purchases.mjs');
  const b = await delegatedBuyerWorld(t, { paid: true, sendControl: true }), p = await approvedPaidPurchase(b);
  b.approval.script.push('refuse');
  await p.call('reportWalletResult', { txHash: b.buyerPays(p) });
  const [[requestId, report]] = entriesOn(b, p), scope = await b.withheldScope(p.jobId);
  assert.deepEqual([sellerAnswers(b, PAYMENTS), report.stage, protocolOf(b, p).sellerSuspension], [['503 operation_uncertain'], 'pending', undefined]);
  const view = () => protocolView(b.stored(p.id), { now: b.now });
  assert.equal(view().resumeSuspensionId, requestId);
  const state = DACS_SELLER_HTTP_PATHS.state, reads = b.commandSends(state).length;
  const act = (resumeSuspensionId) => p.call('protocolRecheck', { resumeSuspensionId });
  await act('unrelated');
  assert.deepEqual([b.commandSends(state).length, paymentHeaders(b).length], [reads, 1]);
  b.gate(state, 'unsigned-refusal');
  await assert.rejects(act(requestId), { code: 'seller_command_answer_invalid' });
  assert.deepEqual([view().resumeSuspensionId, paymentHeaders(b).length], [requestId, 1]);
  await act(requestId);
  const [, [resumeId, resumed]] = entriesOn(b, p);
  assert.notEqual(resumeId, requestId);
  assert.deepEqual([resumed.resumeOf, resumed.explicitResumeScope, savedCommandBody(resumed).body], [requestId, scope, savedCommandBody(report).body]);
  assert.equal(b.commandSends(state).length, reads + 2);
  assert.equal(view().resumeSuspensionId, undefined);
  await b.restart();
  await act(requestId);
  assert.equal(paymentHeaders(b).length, 2);
  assert.equal(paymentHeaders(b).filter((h) => h['x-dacs-explicit-resume-scope']).length, 1);
  await p.call('protocolRecheck');
  assertReceiptHeld(b, p);
});
