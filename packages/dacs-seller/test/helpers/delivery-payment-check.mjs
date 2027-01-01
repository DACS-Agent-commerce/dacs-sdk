import assert from 'node:assert/strict';
import { join } from 'node:path';
import { sha256Hex } from '@kynesyslabs/dacs';
import { createDeliverableWalletJournal } from '../../src/dacs/deliverable-wallet-journal.mjs';
import { createNativeDemDeliveryCapability } from '../../src/dacs/native-dem-delivery-consumer.mjs';
import { NATIVE_PAYMENT_EVIDENCE } from '../../src/dacs/native-payment-evidence-consumer.mjs';
import { transportOutcome } from '../../src/dacs/seller-agent.mjs';
import { SELLER_EFFECT_ROUTES } from '../../src/dacs/seller-effect-routes.mjs';
import { readInactiveForkNetworkInfo } from './network-info.mjs';
import { JOB, buyer } from './protocol-fixture.mjs';

export function deliveryPaymentCheck({ phase, directory, current, signed, writes, onKept, state = { sends: 0 } }) {
  const unsigned = phase === 'unsigned';
  const losePayment = () => {
    current().node.script.transferRead = (hash, record) => {
      if (hash === state.txHash) {
        if (phase === 'kept') {
          state.intent = true;
          onKept();
        }
        throw new Error('transfer unavailable');
      }
      return record;
    };
  };
  const wallet = createDeliverableWalletJournal({
    path: join(directory, 'delivery.sqlite'),
    readNetworkInfo: readInactiveForkNetworkInfo,
    readAccountNonce: async () => ({ nonce: current().node.accountNonce(current().sellerKey.address), blockHeight: current().node.blockHeight() }),
    readTransactionState: async ({ txHash }) => ({ state: current().node.transactionState(txHash), checkedThroughBlock: current().node.blockHeight() }),
    signCreate: async input => {
      if (phase === 'before signing') onKept();
      const tx = current().node.create(current().sellerKey, input);
      const signedTransaction = JSON.stringify(tx);
      signed.push(sha256Hex(signedTransaction));
      (state.signatures ??= []).push(sha256Hex(signedTransaction));
      if (phase !== 'included') losePayment();
      return { signedTransaction, txHash: tx.hash, nonce: tx.content.nonce };
    },
    broadcast: async ({ signedTransaction }) => {
      state.sends++;
      (state.sent ??= []).push(sha256Hex(signedTransaction));
      assert.equal(sha256Hex(signedTransaction), signed[0]);
      assert.equal(current().node.receive(signedTransaction), true);
      if (phase === 'included') onKept();
    },
  });
  let reads = 0;
  const read = async ({ logicalAddress, deliveryBinding, report }) => {
    const projection = await wallet.readSignedProjection({ logicalAddress });
    if (phase === 'reconcile' || phase === 'resume') state.readingDelivery = true;
    if (phase === 'own') {
      if (++reads === 2) return { status: 'indeterminate', reason: 'read unavailable' };
      // The unsigned case supplies a positive first observation independently of the local journal.
      if (!projection) return { status: 'present', artifact: report, receipt: { observed: true } };
    }
    // The node does not show the Deliverable, so the seller asks its wallet journal about the kept bytes.
    if (phase === 'ask') return { status: 'absent', reason: 'not included' };
    const { node, sellerKey } = current();
    if (!projection || !node.hasTransaction(projection.hash)) return { status: 'absent', reason: 'not included' };
    const result = await node.reader.read(logicalAddress, { expectedWriter: sellerKey.claim, expectedArtifactKind: 'Deliverable',
      expectedDeliveryBinding: deliveryBinding, signedProjection: projection });
    return { ...result, signedProjection: projection };
  };
  const capability = authority => createNativeDemDeliveryCapability({
    authority, submitAuthorized: wallet.submitAuthorized, read,
    reconcile: async input => {
      if (unsigned) losePayment();
      const result = await read(input);
      if (result.status !== 'present') return result;
      return { status: 'complete', reconciliationId: result.receipt.transactionRef.value, observedAt: result.receipt.observedAt };
    },
    verifyReceipt: async ({ logicalAddress, report, receipt, receiptContentHash, deliveryBinding, signedProjection }) =>
      phase === 'own' && receipt.observed ? 'valid' : current().node.reader.verifyReceipt({ logicalAddress, artifact: report, receipt, receiptContentHash, deliveryBinding,
        signedProjection: signedProjection ?? await wallet.readSignedProjection({ logicalAddress }),
        expectedWriter: current().sellerKey.claim, artifactKind: 'Deliverable' }),
  });
  async function claim(agent, txHash = state.txHash) {
    state.txHash = txHash;
    if (phase === 'recheck') losePayment();
    const path = '/dacs/v1/payments';
    const answer = await agent.submitPayment({ jobId: JOB, txHash, payerPayingKey: buyer.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE });
    const outcome = transportOutcome(path, { answer }, { recovering: !['signed', 'unsigned'].includes(phase) });
    const decision = SELLER_EFFECT_ROUTES[path].endAfter({ ...outcome, text: JSON.stringify(outcome.value) },
      { retained: 'work', final: outcome.status === 200 && !outcome.retry && !outcome.noEffect });
    const session = agent.durableSessionOf(JOB);
    const projection = await wallet.readSignedProjection({ logicalAddress: `dacs4:deliverable:${JOB}` });
    assert.equal(current().grantedReceipts(), 1);
    if (phase === 'complete') {
      assert.equal(session.stage, 'delivered', answer.reason ?? answer.delivery?.reason);
      assert.ok(session.nativeEvidenceWork.nativeReceipt);
      assert.deepEqual(writes, ['deliverable', 'payment', 'evidence']);
      assert.equal(signed.length, 3);
      assert.equal(state.sends, 1);
      assert.equal(decision.kind, 'outcome');
    } else {
      assert.equal(session.deliveryHold.result.code, state.intent ? 'delivery-reconciliation-pending' : 'delivery-submission-ambiguous');
      assert.equal(session.nativeEvidenceWork.nativeReceipt, undefined);
      assert.equal(answer.status, 'held');
      if (phase !== 'resend') assert.equal(answer.reason, 'payment_readback_required');
      assert.equal(signed.length, unsigned ? 0 : 1);
      if (unsigned) assert.equal(projection, null);
      else assert.equal(sha256Hex(JSON.stringify(projection)), signed[0]);
      assert.equal(state.sends, phase === 'resend' ? 1 : 0);
      assert.deepEqual(writes, phase === 'resend' ? ['deliverable'] : []);
      assert.equal(decision.kind, unsigned ? 'no-effect' : 'open');
    }
    return decision;
  }
  return { wallet, state, capability, claim };
}
