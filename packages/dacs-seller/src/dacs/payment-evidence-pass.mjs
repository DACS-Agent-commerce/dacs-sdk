// The kit's effect pass around the client's payment-evidence adapter. The operator's approval is asked ahead, in no pass; the
// signature and the send then run in one 'payment-evidence' pass each, with the approval hold as the kit boundary's approval
// and the caller's check as the pass's current authorization. A replacement of a CREATE the chain never executed is signed under an
// operation of its own, which a stop of the first one also refuses.
import { sha256Hex } from '@kynesyslabs/dacs';
import { runAheadApproval, runAheadOperation } from '../devnet-demo/create-operation.mjs';
import { assertKitOperationAdmitted } from '../kit-operation-guard.mjs';
import { OperationError } from '../operations.mjs';
import { askInTurn, keptBytesAskWindow } from './payment-ask-turns.mjs';

const OPERATION_CLASS = 'payment-evidence';

function assertAuthorization(authorize) {
  if (typeof authorize !== 'function') {
    throw new OperationError('context_authorization_required', 'a payment-evidence wallet call needs its current-authorization check; nothing was asked, signed or sent');
  }
}

function assertApprovalHold(approval) {
  if (approval === null || typeof approval !== 'object' || typeof approval.revision !== 'function') {
    throw new OperationError('approval_required', 'a payment-evidence signature or send needs an approval taken before its pass; nothing was signed or sent');
  }
}

/**
 * Builds the payment-evidence pass over `runCreate` (an issued createSellerCreatePass runCreate) and `adapter` (the client's
 * payment-evidence adapter). Returns a frozen `{ approveAhead, signCreate, approveSendAhead, broadcast, readAccountNonce,
 * readTransactionState }`:
 * - `approveAhead(input, { signal, authorize, connectionId })` and `approveSendAhead(retained, { signal, authorize })` ask the adapter's
 *   approval outside every pass and resolve its answer (`{ approval }`, or `{ answer }` for bytes it already holds); in a payment
 *   claim the first waits for the order's turn (payment-ask-turns.mjs), the second does not;
 * - `signCreate(input, { signal, approval, authorize, attempt, connectionId })` resolves `{ signedTransaction, txHash, nonce }` (`attempt` counts the
 *   signatures of the record, 1 for the first) and `broadcast(retained, { signal, approval, authorize, jobId })` the adapter's send answer. Each runs the adapter's call once,
 *   in one runCreate pass on the job's lane, with `approval` (the hold) as the pass's approval and `authorize` as its
 *   current-authorization check, which the pass runs again right before the signature or each request;
 * - `readAccountNonce` and `readTransactionState` are the adapter's own reads.
 * Every effect member first checks the kit operation guard (kit_operation_guard_off), then refuses an `authorize` that is not a
 * function (`context_authorization_required`); `signCreate` and `broadcast` also refuse an `approval` without `revision()`
 * (`approval_required`). Each refusal comes before any approval, fence, signature or send. Otherwise each rejects with the
 * pass's or the adapter's own error.
 */
export function createPaymentEvidencePass({ runCreate, adapter }) {
  // The payment evidence has a journal file of its own. In the wallet journals these passes only overwrite the signer reservation, whose
  // row is always kept, so they need no room there.
  const passFor = (operationId, lane, authorize, approval) => ({ operationId, lane, operationClass: OPERATION_CLASS, currentAuthorization: authorize, approvalRef: approval, addsNoRow: true, resumesAfterStop: true });
  const signOperation = (logicalAddress, attempt) => {
    const first = `payment-evidence-sign-${sha256Hex(logicalAddress)}`;
    return attempt === 1 ? { operationId: first } : { operationId: `${first}-${attempt}`, suspensionOf: [first] };
  };
  // An operator ask made ahead of the pass belongs to the caller's call: it ends once `signal` aborts or `authorize` stops answering true.
  const askedAhead = (signal, authorize, ask, askWindowMs) => runAheadOperation({ operationId: null, operationClass: OPERATION_CLASS, currentAuthorization: authorize, askWindowMs },
    () => runAheadApproval({ signal }, ask));
  return Object.freeze({
    async approveAhead(input, { signal, authorize, connectionId } = {}) {
      assertKitOperationAdmitted('paymentEvidence.approveAhead');
      assertAuthorization(authorize);
      return askInTurn(() => askedAhead(signal, authorize, () => adapter.approveAhead(input, { signal, connectionId })));
    },
    async signCreate(input, { signal, approval, authorize, attempt = 1, connectionId } = {}) {
      assertKitOperationAdmitted('paymentEvidence.signCreate');
      assertAuthorization(authorize);
      assertApprovalHold(approval);
      const { operationId, ...suspension } = signOperation(input.logicalAddress, attempt), op = { ...passFor(operationId, `job-${input.jobId}`, authorize, approval), ...suspension };
      return runCreate(op, () => { signal.throwIfAborted(); return adapter.signCreate(input, { signal, approval, connectionId }); });
    },
    async approveSendAhead(retained, { signal, authorize } = {}) {
      assertKitOperationAdmitted('paymentEvidence.approveSendAhead');
      assertAuthorization(authorize);
      return askedAhead(signal, authorize, () => adapter.approveSendAhead(retained, { signal }), keptBytesAskWindow());
    },
    async broadcast(retained, { signal, approval, authorize, jobId, afterRefusal } = {}) {
      assertKitOperationAdmitted('paymentEvidence.broadcast');
      assertAuthorization(authorize);
      assertApprovalHold(approval);
      const op = passFor(`payment-evidence-send-${retained.txHash}`, `job-${jobId}`, authorize, approval);
      return runCreate(op, () => { signal.throwIfAborted(); return adapter.broadcast(retained, { signal, approval, ...(afterRefusal ? { afterRefusal: true } : {}) }); });
    },
    readAccountNonce: adapter.readAccountNonce,
    readTransactionState: adapter.readTransactionState,
  });
}
