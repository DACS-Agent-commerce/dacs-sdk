import assert from 'node:assert/strict';
import { join } from 'node:path';
import { listingPin } from '../../src/dacs/purchase-protocol.mjs';
import { createSellerDurableState, SELLER_STATE_SIGNING_DOMAIN } from '../../src/dacs/seller-durable-state.mjs';

// Reproduce the signed checkpoint written by 2908e0bdc before any CREATE.
// Stop the first public save before signing it. The intake, bound settlement,
// permit and signed payment evidence come from the actual payment route.
export function priorPaymentCheckpoint(signer, deliveryFirst = false) {
  let capture;
  const integritySigner = { claim: signer.claim, sign(bytes) {
    if (capture) {
      const text = bytes.toString('utf8');
      assert.ok(text.startsWith(SELLER_STATE_SIGNING_DOMAIN));
      const record = JSON.parse(text.slice(SELLER_STATE_SIGNING_DOMAIN.length));
      if (record.kind === 'session' && record.id === capture.jobId && record.body.session.nativeEvidenceWork) {
        capture.keep(record.body.session.nativeEvidenceWork);
        throw new Error('TEST stop at the payment work checkpoint');
      }
    }
    return signer.sign(bytes);
  } };

  // Open the writer before admission, just as the host opens its own store.
  async function open(dataDirectory, listing) {
    const checkpointStore = await createSellerDurableState({ dir: join(dataDirectory, 'seller'),
      integritySigner: signer, listingPin: listingPin(listing) });
    return async (world, agent, request) => {
      const { jobId } = request;
      try {
        let work;
        capture = { jobId, keep(value) { work = value; } };
        let held;
        try { held = await agent.submitPayment(request); } finally { capture = null; }
        assert.equal(held.reason, 'seller_native_evidence_not_started');
        assert.equal(held.step, 'work-checkpoint');
        assert.equal(work.txHash, request.txHash);
        assert.equal(work.intake.disposition, 'verified');
        assert.equal(work.deliveryFirst, deliveryFirst);
        assert.equal(work.nativeReceipt, undefined);
        assert.equal(world.grantedReceipts(), 1);
        assert.equal(world.counts.walletSignatures, 0);
        assert.equal(world.counts.walletBroadcasts, 0);
        await checkpointStore.withJob(jobId, session => {
          assert.equal(session.nativeEvidenceWork, undefined);
          const { phaseIndex: index, evidenceInput } = work.intake;
          const { observedAt: invokedAt, paymentTxRefs: txRefs } = evidenceInput;
          session.phaseResults ??= [];
          assert.equal(session.phaseResults.length, index);
          session.nativeEvidenceWork = { ...work, deliveryFirst: true };
          session.phaseResults.push({ index, step: world.listing.pipeline[index], invokedAt,
            result: { ok: true, txRefs, contextDelta: {} }, contextDelta: {} });
          session.startedAt ??= invokedAt;
          session.lastUpdatedAt = Math.max(session.lastUpdatedAt ?? session.startedAt, invokedAt);
          session.stage = 'native-payment-evidence-held';
          checkpointStore.saveSession(session);
        });
        assert.equal(checkpointStore.loadSession(jobId).nativeEvidenceWork.deliveryFirst, true);
      } finally { checkpointStore.close(); }
    };
  }
  return { integritySigner, open };
}
