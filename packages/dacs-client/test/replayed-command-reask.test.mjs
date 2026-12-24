// A commitment or payment command answered with a signed 409 peer_request_replayed after a seller stop is asked again under a new ID
// and completes against the real seller host with one write of each artifact on the node.
import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalize, paymentEvidenceAddress } from '@kynesyslabs/dacs';

await import('../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { COMMITMENTS, PAYMENTS, approvedPurchase, asksAgain, assertDeliveredOnce, buyerTransfers, described, paidWorld, plannedPurchase, protocolOf, stopSellerDuringNext, submitAgreement } = await import('./helpers/paid-order-steps.mjs');
const { entriesOn } = await import('./helpers/paid-receipt-steps.mjs');
const { savedCommandBody } = await import('../src/dacs/delegated-commands.mjs');
const { sessionRequestKey } = await import('../src/dacs/seller-session-records.mjs');

test('a commitment answered signed 409 peer_request_replayed after a seller stop is asked under a new ID and writes one commitment on the node', async (t) => {
  const b = await paidWorld(t), { p } = await plannedPurchase(b), stopped = stopSellerDuringNext(b, COMMITMENTS);
  await submitAgreement(b, p);
  const beforeRestart = b.relayed(COMMITMENTS).length;
  assert.equal(beforeRestart, 1, 'one commitment request ran before the seller stopped');
  assert.notEqual(protocolOf(b, p).stage, 'seller-committed');

  await stopped.restart();
  const asked = await asksAgain(b, p, COMMITMENTS, 'seller-committed');
  const afterRestart = b.relayed(COMMITMENTS).slice(beforeRestart);
  assert.equal(described(afterRestart[0]), 'signed 409 peer_request_replayed', asked);
  assert.deepEqual([b.stored(p.id).status, protocolOf(b, p).stage], ['awaiting_approval', 'seller-committed'], asked);
  assert.equal(protocolOf(b, p).sellerReceipt?.agreementHash, protocolOf(b, p).agreement.hash, 'sellerReceipt is saved');

  const entries = entriesOn(b, p, COMMITMENTS);
  assert.equal(entries.length, 2, asked);
  const [[id1, first], [id2, second]] = entries;
  assert.deepEqual([first.stage, first.refusal?.status, first.refusal?.error], ['answered', 409, 'peer_request_replayed'], asked);
  assert.notEqual(id1, id2);
  assert.deepEqual([second.stage, second.reaskOf, canonicalize(savedCommandBody(second).body.payload)],
    ['answered', id1, canonicalize(savedCommandBody(first).body.payload)], asked);
  assert.equal(b.native.node.applied.filter(({ artifactKind }) => artifactKind === 'FinalityCommitmentRecord').length, 1,
    'exactly one commitment written on the node');
});

test('a payment answered signed 409 peer_request_replayed after a seller stop is asked under a new ID and delivers once on the node', async (t) => {
  const b = await paidWorld(t), p = await approvedPurchase(b), stopped = stopSellerDuringNext(b, PAYMENTS);
  await p.call('reportWalletResult', { txHash: b.buyerPays(p) });
  const beforeRestart = b.relayed(PAYMENTS).length;
  assert.equal(beforeRestart, 1, 'one payment request ran before the seller stopped');
  assert.notEqual(protocolOf(b, p).stage, 'delivered');

  await stopped.restart();
  // Keep the first payment command eligible for same-ID resend so the restarted seller answers it with its signed 409 peer_request_replayed.
  const [[firstId]] = entriesOn(b, p, PAYMENTS), key = sessionRequestKey(firstId);
  const requests = protocolOf(b, p).sellerRequests;
  b.seedProtocol(p.id, { sellerRequests: { ...requests, [key]: { ...requests[key], clearAttempts: requests[key].attempts - 1 } } });

  const asked = await asksAgain(b, p, PAYMENTS, 'delivered');
  const afterRestart = b.relayed(PAYMENTS).slice(beforeRestart);
  assert.equal(described(afterRestart[0]), 'signed 409 peer_request_replayed', asked);
  assertDeliveredOnce(b, p, asked);
  const proto = protocolOf(b, p);
  assert.deepEqual([b.stored(p.id).status, proto.stage, proto.delivery?.status, proto.nativeEvidence?.nativeReadback],
    ['settled_verified', 'delivered', 'delivered', 'present'], asked);

  const { railId, phaseIndex } = b.native.agreementOf(p.jobId).terms.payoutBindings[0];
  const evidenceAddress = paymentEvidenceAddress(p.jobId, railId, phaseIndex);
  assert.equal(buyerTransfers(b), 1, 'exactly one payment transfer on the node');
  assert.equal(b.native.node.applied.filter(({ artifactKind, logicalAddress }) => artifactKind === 'SettlementEvidence' && logicalAddress === evidenceAddress).length, 1,
    'exactly one payment evidence written on the node');
  assert.equal(b.native.node.applied.filter(({ artifactKind }) => artifactKind === 'Deliverable').length, 1,
    'exactly one Deliverable written on the node');

  const entries = entriesOn(b, p, PAYMENTS), [[id1, first], ...later] = entries;
  assert.deepEqual([first.stage, first.refusal?.status, first.refusal?.error], ['answered', 409, 'peer_request_replayed'], asked);
  assert.ok(later.length >= 1, 'the buyer asked again under a new ID');
  for (const [requestId, entry] of later) {
    assert.notEqual(requestId, id1);
    assert.deepEqual([entry.reaskOf, canonicalize(savedCommandBody(entry).body.payload)],
      [id1, canonicalize(savedCommandBody(first).body.payload)], asked);
  }
  assert.deepEqual([later.at(-1)[1].stage, later.at(-1)[1].refusal ?? null], ['answered', null], asked);
});
