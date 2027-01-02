import { OperationError } from '../client-errors.mjs';
import { assertWriteWithinFeeCeiling, paymentFeeCeilingOs } from '../public-admission.mjs';
import { same } from './agreement-context-consumer.mjs';
import { rangeApprovalMatches } from './rfq-approval.mjs';
import { PAYMENT_SIGN_MIN_LEFT_MS } from '../wallet/approval-hold.mjs';
import { rfqPaymentRecord } from './rfq-payment-record.mjs';
import { buildNativeTransferPayload } from './wallet-transactions.mjs';

export const GUARD_ISSUED = 'protocol_native_wallet_guard_issued';

function requireLane(condition) {
  if (!condition) throw new OperationError('native_payment_lane_held', 'The negotiated payment needs a current approved wallet request. Check the saved job.');
}

function transfer(row, coordinates) {
  const saved = coordinates.get(row.id);
  const { network, buyer, seller, price } = row.terms;
  const timestamp = saved?.payload?.content?.timestamp;
  requireLane(saved?.operationId === row.id && saved.kind === 'dem-transfer' && saved.network === network
    && saved.handoffs === 1 && !saved.reportedTxHash && !saved.verifiedAt && Number.isSafeInteger(timestamp)
    && Number.isSafeInteger(saved.expectedNonce) && saved.expectedNonce > 0 && saved.expectedNonce === saved.nonceFence + 1
    && same(saved.payload, buildNativeTransferPayload({ from: buyer.wallet, to: seller.payee, amountOs: price.amountOs,
      nonce: saved.expectedNonce, timestamp, encoding: 'os-string' })));
  return saved;
}

// The screen confirms support for the four fields and a live, separately approved
// request for this fee and nonce. It sees no wallet guard before the commit.
export async function issueRfqPaymentGuard({ operation, current, key, screen, nativePayment, chain, feeLimits,
  db, ops, coordinates, transaction, save, paidOrders, readProof, assertOpen, assertReservation, now, end }) {
  const { id, accountId, terms, termsHash, state: { protocol } } = current;
  const payer = terms.buyer.wallet;
  function active() {
    assertOpen();
    const time = now();
    requireLane(Number.isSafeInteger(time) && Number.isSafeInteger(end) && end - time >= PAYMENT_SIGN_MIN_LEFT_MS && !protocol.sellerSuspension
      && db.prepare('SELECT withdrawn_at FROM operations WHERE id = ?').get(id)?.withdrawn_at === null);
  }

  requireLane(typeof screen === 'function' && same(current, operation) && current.status === 'payment_handoff'
    && chain?.network === terms.network && chain.pinnedIdentity === terms.domain.chainIdentity
    && current.kind === 'purchase' && rangeApprovalMatches(current, protocol.sessionBegin?.approvalSnapshot, feeLimits));
  active();
  const saved = transfer(current, coordinates);
  const record = await nativePayment.readLane(current, key).catch(error => paidOrders.laneRefusal(current, error));
  requireLane(same(record, rfqPaymentRecord(current)));
  const fee = await assertWriteWithinFeeCeiling(paymentFeeCeilingOs(current, feeLimits.feeCeilingOs), chain);
  assertReservation(current, fee);
  const balance = await chain.getAddressBalance(payer);
  requireLane(typeof balance === 'bigint' && balance >= BigInt(terms.price.amountOs) + fee);
  const fence = await chain.getAddressNonce(payer);
  requireLane(fence === saved.nonceFence);

  active();
  paidOrders.check(current);
  const confirmed = screen({ operationId: id, termsHash, nonce: saved.expectedNonce, feeOs: String(fee) });
  if (typeof confirmed?.then === 'function') Promise.resolve(confirmed).catch(() => {});
  requireLane(confirmed === true);
  active();
  // Do not arm a different transfer if the coordinates changed during the live checks.
  requireLane(same(saved, coordinates.get(id)));
  const payment = await nativePayment.armPayment(current).catch(error => paidOrders.laneRefusal(current, error));
  requireLane(typeof payment?.nativePaymentRequestHash === 'string' && payment.nativePaymentRequestHash === saved.payloadHash);
  transaction(db, () => {
    requireLane(same(current, ops.get(accountId, id)) && same(saved, coordinates.get(id))
      && coordinates.walletConsumedSenderNonce(payer, terms.network, saved.expectedNonce).length === 0);
    paidOrders.check(current);
    active();
    save(current, { nativePaymentLaneIssued: true, ...payment }, { event: GUARD_ISSUED, data: record });
    // The issuing transaction must already satisfy the restart reader, including
    // the unique adoption, handoff, approval, nonce, payload and source binding.
    requireLane(same(readProof().rfq, record));
  });
  active();
  return record;
}
