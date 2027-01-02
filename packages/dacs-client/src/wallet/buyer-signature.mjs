import { normalizeDemosAddress } from '../signatures.mjs';
import { OperationError } from '../client-errors.mjs';
import { PAYMENT_SIGN_MIN_LEFT_MS, approvalDate, assertNotStoppedNow, assertSigningStatus, paymentSignTooShortMessage } from './approval-hold.mjs';
import { fail } from './approved-record-pins.mjs';
import { paymentBinding } from './payment-key-end.mjs';
import { paymentAgreementRow } from './payment-proof.mjs';
import { walletLane, walletLaneKey } from './wallet-lane.mjs';

function paysAgreement(content, terms) {
  try { return normalizeDemosAddress(content.to) === normalizeDemosAddress(terms?.payoutBindings?.[0]?.payeeAddress); }
  catch (cause) { fail('approval_unreadable', cause); }
}

// A synchronous host can check again at the key. A promise must settle before the final purchase and time checks.
async function plainStop(stopped) {
  try {
    const answer = stopped();
    if (answer === false) return stopped;
    const value = await answer;
    return () => value;
  } catch (cause) { fail('stop_check_failed', cause); }
}

// Every native send needs a readable lane. Plain sessions need the purchase check only for the accepted Agreement's payee.
export async function paymentAgreement({ journal, pins, requirePass, stopped }, content) {
  const lane = walletLane({ ...pins, address: content.from });
  let record;
  try { record = await paymentAgreementRow(journal, walletLaneKey(lane)); } catch (cause) { fail('approval_unreadable', cause); }
  if (record == null) return {};
  if (record.stage !== 'broadcast-accepted' || record.lane !== lane || !record.hash || record.signedTransaction?.hash !== record.hash
    || !record.signedTransaction.content?.data?.[1]?.metadata?.artifactKind) fail('approval_unreadable');
  const create = record.signedTransaction.content.data[1];
  const plainPayment = requirePass === false && create.metadata.artifactKind === 'Agreement' && paysAgreement(content, create.data?.terms);
  return { retained: record, readStop: plainPayment ? () => plainStop(stopped) : null };
}
export function checkBuyerSignature({ stopped, purchases, requirePass }, content, observed, clock) {
  const payment = content.type === 'native', { retained } = observed;
  const plain = requirePass === false;
  if (plain && !payment) return;
  if (!plain) assertNotStoppedNow(stopped);
  const create = (payment ? retained?.signedTransaction.content : content)?.data?.[1];
  const rfqJob = payment && observed.paymentKey?.rfqJobId;
  if (!rfqJob && (create?.metadata?.artifactKind !== 'Agreement' || (payment && !paysAgreement(content, create.data?.terms)))) {
    if (observed.paymentKey) fail('approval_unreadable');
    return;
  }
  const jobId = rfqJob || create.data?.jobId;
  let row;
  try {
    if (plain && purchases === undefined) throw new TypeError('a purchase payment requires purchases.findByJobId');
    row = purchases.findByJobId(jobId);
  } catch (cause) { fail('approval_unreadable', cause); }
  if (typeof row?.then === 'function') { Promise.resolve(row).catch(() => {}); fail('approval_unreadable'); }
  // A standalone Agreement need not belong to a purchase. Once found, its purchase must stay readable.
  if (row === null && !payment && !observed.purchase) return;
  const p = row?.state?.protocol, begin = p?.sessionBegin, saved = begin?.approvalSnapshot, session = [];
  if (!p || !jobId || !row.terms?.buyer) fail('approval_unreadable');
  if (plain) assertNotStoppedNow(observed.plainStop ?? stopped);
  observed.purchase = true;
  if (row.terms.protocol?.jobId !== jobId || row.terms.buyer.wallet !== content.from
    || (payment && !rfqJob && p.agreement?.anchorReceipt?.transactionRef?.value !== retained.hash)) fail('approval_scope_changed');
  assertSigningStatus(row.status, payment);
  if (payment) observed.beforePaymentGuard = !p.nativePaymentLaneIssued;
  if (rfqJob) {
    const binding = paymentBinding(row);
    if (binding?.rfqJobId !== rfqJob || binding.agreementHash !== observed.paymentKey.agreementHash
      || binding.commitmentHash !== observed.paymentKey.commitmentHash || row.terms.seller.payee !== content.to
      || row.withdrawnAt != null || p.sellerSuspension || p.stage !== 'seller-committed') fail('approval_scope_changed');
  }
  if (payment && (observed.paymentKey || Object.hasOwn(p, 'nativePaymentRequestHash'))) {
    if (!observed.paymentKey || p.nativePaymentLaneIssued !== true || observed.paymentKey.requestHash !== p.nativePaymentRequestHash
      || observed.paymentKey.operationId !== row.id || (!rfqJob && observed.paymentKey.createHash !== retained.hash)) fail('paid_approval_used');
  }
  const terms = rfqJob ? p.agreement.terms : create.data?.terms;
  const ends = [approvalDate(row.terms.approvalExpiresAt), row.expiresAt === undefined ? saved?.currentDeadline : approvalDate(row.expiresAt), terms?.deadline];
  if (payment && !rfqJob) ends.push(p.agreement.terms?.deadline, p.agreement.artifact?.terms?.deadline);
  if (row.terms.protocol.sellerTransport?.delegation || begin || p.sessionDelegation || p.sessionCommandCapability) {
    ends.push(saved?.originalDeadline, saved?.currentDeadline);
    session.push(begin?.scope?.expiresAt, saved?.expiresAt, p.sessionDelegation?.payload?.expiresAt);
    // Only the Agreement needs a new commitment. A payment made in time can be reported late.
    if (!payment || rfqJob) session.push(p.sessionCommandCapability?.expiresAt);
  }
  const time = clock.now();
  if (![time, ...ends, ...session].every(value => Number.isSafeInteger(value) && value > 0)) fail('approval_unreadable');
  if (time >= Math.min(...ends)) fail('payment_window_elapsed');
  if (time >= Math.min(...session)) fail('session_key_expired');
  if (payment && Math.min(...ends, ...session) - time < PAYMENT_SIGN_MIN_LEFT_MS) {
    throw new OperationError('payment_time_too_short', `${paymentSignTooShortMessage()} In this attempt nothing was signed or sent, and nothing was paid. Only after cancellation confirms that no payment was sent can you prepare a new purchase.`);
  }
  if (payment && !observed.paymentKey) {
    if (!row.id || !observed.checkPayment) fail('approval_unreadable');
    observed.checkPayment(row);
  }
}
