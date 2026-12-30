import { DACS_SELLER_HTTP_PATHS, DACS_SELLER_SESSION_PATHS } from '@kynesyslabs/dacs/wire';
import { purchaseShowsPayment } from '../devnet-demo/issued-readback.mjs';
import { sessionRequestKey, storedSessionReplay } from './seller-session-records.mjs';

// Only the preparation of a purchase can select the format. No current preparation sets it.
export const separateStart = row => row?.terms?.protocol?.approvalFormat === 'separate-start/v1';
export const restartHelp = "We couldn't confirm the earlier program stopped. Check this purchase before starting another.";
const stopped = 'Stopped after restart. Nothing was paid. A new start may cost the small storage fee again.';
const held = ' The seller may still hold the place for a while.';
export const lookAgain = Object.freeze({ stoppedAfterRestart: 'lookAgain', next: restartHelp });
export const beforePayment = ['agreement_pending', 'awaiting_approval', 'approved'];
const finished = ['result', 'definite', 'failed-bootstrap'];
const unsent = ['not-started', 'not-sent'];
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const record = value => value && typeof value === 'object' && !Array.isArray(value);

// An outstanding commitment can also be answered by its independently verified chain record.
// Other lost answers wait for the original request's saved result. Never replay a command.
function sellerState({ sellerRequests = {}, delegatedCommandHandoffs = {}, sellerSuspension, restartCommitment }) {
  if (!record(sellerRequests) || !record(delegatedCommandHandoffs) || sellerSuspension) return 'unknown';
  const commands = new Map(Object.entries(delegatedCommandHandoffs).map(([id, entry]) => [sessionRequestKey(id), entry]));
  let pending = false;
  for (const [key, request] of Object.entries(sellerRequests)) {
    const entry = commands.get(key);
    commands.delete(key);
    if (!record(request) || (request.path === DACS_SELLER_SESSION_PATHS.commands) !== Boolean(entry)
      || entry?.route === DACS_SELLER_HTTP_PATHS.payments) return 'unknown';
    if (unsent.includes(request.lastClass) && request.attempts === 1 && entry?.stage !== 'pending' && !entry?.answer) continue;
    if (entry?.route === DACS_SELLER_HTTP_PATHS.commitments && entry.stage === 'pending' && request.lastClass === 'unknown') {
      if (typeof request.attemptId !== 'string' || !request.attemptId) return 'unknown';
      if (restartCommitment?.attemptId !== request.attemptId || !digest(restartCommitment.contentHash)) {
        if (pending) return 'unknown';
        pending = request.attemptId;
      }
      continue;
    }
    if (!finished.includes(request.lastClass) || !storedSessionReplay(request, key, request.path)
      || (entry && (entry.stage !== 'answered' || !entry.answer || !finished.includes(entry.answerClass)))) return 'unknown';
  }
  return commands.size ? 'unknown' : pending;
}

export function restartReview(row, coords, history, reader) {
  const closed = row.status === 'cancelled';
  if (!closed && !beforePayment.includes(row.status)) return {};
  if (!history.length || history.some(({ seq, type }, i) => seq !== i + 1 || (type === 'created') !== (i === 0))) return { guidance: lookAgain };
  const p = row.state.protocol;
  const prepared = (row.status === 'agreement_pending' || closed) && p.sessionBegin == null && p.walletAnchor == null
    && !history.some(e => e.type === 'protocol_seller_session_begin_requested' || e.data.stoppedAfterRestart === true);
  const holder = prepared ? 'prepared' : reader.holder(row);
  const normal = ['own', 'ended'].includes(holder);
  const unclaimed = p.walletAnchor != null && !p.walletAnchorClaimed;
  const pending = unclaimed && holder === 'own' ? { ...lookAgain, next: 'The Agreement is pending. Look again to check its progress.' } : lookAgain;
  const wait = normal && !(unclaimed && holder === 'ended')
    ? { holder, ...(p.walletAnchor && !p.agreement && !p.walletAnchorReceipt && { guidance: pending }) } : { guidance: lookAgain };
  if (!prepared && (closed ? holder !== 'closed' : !normal && holder !== 'unproven')) return { guidance: lookAgain };
  if (coords !== null || p.transfer || p.nativePaymentLaneIssued || p.paymentEvidence
    || purchaseShowsPayment({}, history) || history.some(({ type, data }) => ['payment_handoff', 'payment_nonce_used', 'broadcast_reported',
      'payment_uncertain', 'protocol_native_wallet_guard_issued', 'settled_verified'].includes(type) || data.usedNonce !== undefined)) return wait;
  const claims = history.filter(e => e.type === 'protocol_wallet_anchor_claimed');
  if (claims.length !== (p.walletAnchorClaimed === true ? 1 : 0) || (p.walletAnchorClaimed !== undefined && p.walletAnchorClaimed !== true)
    || (claims.length && !digest(p.walletAnchor?.receiptContentHash)) || (!claims.length && (p.agreement || p.walletAnchorReceipt))) return wait;
  if (unclaimed && (holder !== 'ended' || reader.unissued(row, history) !== true)) return wait;
  if (p.agreement && (p.agreement.hash !== p.walletAnchor.receiptContentHash || !digest(p.agreement.anchorReceipt?.transactionRef?.value))) return wait;
  if (p.walletAnchorReceipt && (p.walletAnchorReceipt.contentHash !== p.walletAnchor.receiptContentHash || !digest(p.walletAnchorReceipt.transactionRef?.value))) return wait;
  if (history.some(e => e.type === 'seller_request_recorded') && !Object.keys(p.sellerRequests ?? {}).length) return wait;
  const create = claims.length && !p.agreement && !p.walletAnchorReceipt;
  const seller = sellerState(p);
  if (seller === 'unknown' || (seller && !p.agreement)) return wait;
  if (create || seller) return closed ? wait : { ...wait, create, seller };
  if (prepared) return closed ? {} : { holder, cancellable: true };
  if (normal && !unclaimed) return { holder, cancellable: true };
  const committed = Object.values(p.delegatedCommandHandoffs ?? {}).some(e => e.answer?.result?.answer?.status === 'committed');
  const warning = committed || p.commitment || p.restartCommitment || p.stage === 'seller-committed' ? held : '';
  if (!closed) return { unclaimed, guidance: { stoppedAfterRestart: 'cancel', next: restartHelp + warning } };
  if (!history.some(e => e.type === 'cancelled' && e.data.stoppedAfterRestart === true)) return {};
  return { guidance: { stoppedAfterRestart: 'start', next: stopped + warning } };
}

export async function restartReadback(row, { create, seller }, reader) {
  const patch = {};
  if (create) {
    const result = await reader.observe(row);
    if (result.status !== 'native-read-visible' || !digest(result.receipt?.transactionRef?.value)
      || result.receipt.contentHash !== row.state.protocol.walletAnchor.receiptContentHash) return null;
    patch.walletAnchorReceipt = result.receipt;
  }
  if (seller) {
    const result = await reader.commitment(row);
    if (result.status !== 'verified' || !digest(result.contentHash)) return null;
    patch.restartCommitment = { attemptId: seller, contentHash: result.contentHash };
  }
  return patch;
}
