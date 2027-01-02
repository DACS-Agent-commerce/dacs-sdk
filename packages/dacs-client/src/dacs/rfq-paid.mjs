import { canonicalSellerSettlementId, paymentEvidenceAddress } from '@kynesyslabs/dacs';
import { signedCreateBytes, signedCreateFor } from './buyer-chain-readback.mjs';
import { readDemDeliveryReady } from './dem-delivery-consumer.mjs';
import { nativeDemDeliveryConfig } from './native-dem-delivery-consumer.mjs';
import { NATIVE_PAYMENT_EVIDENCE } from './native-payment-evidence-consumer.mjs';
import { Refusal, requireThat } from './rfq-funds.mjs';
import { retainedDeal } from './rfq-purchase-checks.mjs';
import { negotiatedPurchase } from './rfq-purchase.mjs';
import { same } from './agreement-context-consumer.mjs';

// Only this delivery check may use the verified transfer as the buyer's paid mark.
function deliveryHost(host, row, hash) {
  const { local } = host;
  if (!local || typeof local.read !== 'function') return host;
  async function read(id) {
    const job = await local.read(id);
    if (job?.role !== 'buyer' || job.operationId !== row.id || job.commitment?.agreementHash !== hash) return;
    return { ...job, paid: true };
  }
  const buyer = Object.create(local, { read: { value: read } });
  return Object.create(host, { local: { value: buyer } });
}

// The caller owns the verified transfer and persists the resulting evidence together.
export async function readPaidPurchase(host, operation) {
  try {
    const row = structuredClone(operation), p = row.state.protocol;
    const deal = retainedDeal(row);
    requireThat(deal && row.status === 'settled_verified', 'payment');
    const { seller, buyer, rail, paymentPhaseIndex, jobId } = deal.terms;
    const { txHash, blockNumber } = p.transfer;
    const settlementId = canonicalSellerSettlementId({ kind: 'demos', txHash });
    requireThat(settlementId && Number.isSafeInteger(blockNumber) && blockNumber >= 0, 'payment');
    requireThat(typeof host.verifiedPaid === 'function' && typeof host.verifiedClaim === 'function'
      && typeof host.evidence?.readEvidence === 'function' && typeof host.chainReadback?.readDeliverable === 'function'
      && typeof host.chainReadback.readDeliveryEvidence === 'function' && host.nativeDemDelivery
      && (p.sellerAnswer || typeof host.submitPayment === 'function'), 'runtime');
    requireThat(nativeDemDeliveryConfig(host.nativeDemDelivery), 'runtime');
    requireThat(await host.verifiedPaid(row, deal.hash) === true, 'payment');
    const checked = await negotiatedPurchase(deliveryHost(host, row, deal.hash)).recheck(row);
    requireThat(checked.ok, checked.code);
    requireThat(same({ ...checked.value, verifiedAt: p.commitment.verifiedAt }, p.commitment), 'commitment');
    const answer = p.sellerAnswer ?? await host.submitPayment({ jobId, txHash, payerPayingKey: buyer,
      nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE }, p.agreementBinding);
    requireThat(answer?.settlementId === settlementId && await host.verifiedClaim(row, answer) === true, 'payment');
    const address = paymentEvidenceAddress(jobId, rail, paymentPhaseIndex);
    const retained = signedCreateFor(address, { retained: p.chainReadback });
    const signedProjection = retained ?? answer.signedProjection;
    const proof = await host.evidence.readEvidence({ purchase: row, writer: seller, txHash, blockNumber,
      committedAt: p.commitment.committedAt,
      ...(signedProjection ? { signedProjection, projectionAttribution: retained ? 'retained-payment-projection' : 'seller-answer' } : {}) });
    requireThat(proof.disposition === 'present' && proof.ref.anchor.kind === 'storage-program'
      && proof.receipt.state === 'finalized' && proof.receipt.observationDisposition === 'established'
      && proof.ref.anchor.locator === address && proof.receipt.logicalAddress === address
      && proof.receipt.contentHash === proof.ref.contentHash && proof.receipt.writer === seller && proof.signedProjection, 'proof');
    const paymentEvidence = { ref: proof.ref, anchorReceipt: proof.receipt, txHash, blockNumber };
    const delivered = await readDemDeliveryReady({ purchase: row, listing: p.listing, seller, answer,
      nativeDemDelivery: host.nativeDemDelivery, chainReadback: host.chainReadback, retainedSignedCreates: p.chainReadback });
    requireThat(delivered.disposition !== 'rejected', 'proof');
    return { ok: true, value: { paymentEvidence, sellerAnswer: answer, delivered,
      chainReadback: { ...p.chainReadback, [address]: signedCreateBytes(proof.signedProjection), ...delivered.chainSignedCreates } } };
  } catch (error) { return { ok: false, code: error instanceof Refusal ? error.message : 'proof' }; }
}
