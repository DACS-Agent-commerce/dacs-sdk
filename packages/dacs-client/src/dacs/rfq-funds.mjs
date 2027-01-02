import { contentHash } from '@kynesyslabs/dacs';
import { exactKeys, same } from './agreement-context-consumer.mjs';
import { Refusal, requireThat, os } from './rfq-values.mjs';
import { rangeApprovalMatches } from './rfq-approval.mjs';

export { Refusal, requireThat, os };

// Host readRfqCommitment runs under the already-held job lock (no withJob re-entry)
// and reads any persisted handedOffAt from the saved job/payment.
async function verifiedGuard(host, row) {
  const { terms: t, state: { protocol: p } } = row;
  requireThat(p.stage === 'seller-committed' && p.sessionBegin?.approvalSnapshot?.signedRev
    && rangeApprovalMatches(row, p.sessionBegin.approvalSnapshot, host.feeLimits)
    && t.price && !p.anchorWrite && !p.plan && !p.planned);
  const read = await host.readRfqCommitment(t.protocol.jobId, t.agreementHash, 'pay');
  requireThat(read?.ok === true, read?.code ?? 'commitment');
  const { terms, commitment, output } = read.value;
  requireThat(output?.agreementHash === t.agreementHash && same(terms, p.agreement.terms));
  const { contentHash: commitmentHash, signer, committedAt } = p.commitment ?? {};
  requireThat(commitment?.record && commitmentHash === contentHash(commitment.record)
    && commitment.record.jobId === t.protocol.jobId && commitment.record.agreementHash === t.agreementHash
    && signer === terms.seller && signer === commitment.record.signature?.signer
    && Number.isSafeInteger(committedAt) && committedAt === commitment.committedAt
    && commitment.anchorReceipt?.state === 'finalized'
    && commitment.anchorReceipt.observationDisposition === 'established'
    && same(p.commitment.anchorReceipt, commitment.anchorReceipt)
    && p.commitment.chain === t.domain.chainIdentity, 'commitment');
  requireThat(exactKeys(p.sellerReceipt, ['agreementHash', 'reservedMaximumOs'])
    && p.sellerReceipt.agreementHash === t.agreementHash && await host.verifyReceipt(row) === true, 'commitment');
  const guard = { agreementHash: t.agreementHash, commitmentHash, signer, committedAt };
  requireThat(await host.checkGuard(guard, row) === true, 'runtime');
  return guard;
}

// The account snapshot excludes this operation's own hold from all three available amounts
// and excludes this payment's own entry from journalClear.
export async function paymentQuote(host, row) {
  const guard = await verifiedGuard(host, row);
  const { terms: t, state: { protocol: p } } = row;
  const { feeCeilingOs, receiptFeeCeilings, buyerMandateCapOs } = host.feeLimits;
  let limit, funds;
  try {
    limit = os(await host.paymentFeeCeilingOs(row, feeCeilingOs));
    funds = await host.funds(row);
  } catch (error) { throw new Refusal(error?.code === 'write-fee-cap' ? 'budget' : 'payment'); }
  requireThat(funds?.journalClear === true, funds?.journalClear === false ? 'busy' : 'payment');
  const { nonceFence, chain, feeOs, gasOs } = funds;
  requireThat(typeof chain === 'string' && chain && chain === t.domain.chainIdentity && t.network === t.domain.network && t.rail === t.domain.rail);
  requireThat(Number.isSafeInteger(nonceFence) && nonceFence >= 0 && Number.isSafeInteger(nonceFence + 1)
    && Number.isSafeInteger(funds.usedThrough) && funds.usedThrough >= 0 && nonceFence >= funds.usedThrough, 'payment');
  const principal = os(t.price.amountOs), fee = os(feeOs), gas = os(gasOs);
  const reserve = os(p.sellerReceipt.reservedMaximumOs), ceiling = os(receiptFeeCeilings.payFeeCeilingOs);
  const total = principal + fee;
  requireThat(principal > 0n && principal <= BigInt(Number.MAX_SAFE_INTEGER) && fee >= gas, 'payment');
  requireThat(total <= reserve && reserve <= principal + ceiling && reserve <= os(buyerMandateCapOs), 'budget');
  const allowed = [limit, ceiling, os(feeCeilingOs), os(funds.remainingFeeOs)].reduce((a, b) => a < b ? a : b);
  requireThat(fee <= allowed && os(funds.balanceOs) >= total, 'budget');
  const hold = principal + allowed;
  requireThat(hold <= os(funds.purchaseRemainingOs) && hold <= os(funds.dayRemainingOs), 'budget');
  return { purpose: 'pay', operationId: row.id, termsHash: row.termsHash, guard, chain, payer: t.buyer.wallet,
    payee: t.seller.payee, amountOs: t.price.amountOs, nonce: nonceFence + 1, feeOs, gasOs,
    totalOs: String(total), holdOs: String(hold), feeAllowanceOs: String(allowed - gas) };
}
