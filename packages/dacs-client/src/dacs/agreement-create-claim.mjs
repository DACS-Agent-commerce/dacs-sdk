// A purchase's one Agreement CREATE: the claim it takes before the wallet may be asked, the trigger that releases a plan whose
// purchase closed, and the readback of a CREATE that was claimed before its purchase closed.
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { approvalWindowElapsed, expireElapsed } from '../host/purchase-ops.mjs';
import { OperationError } from '../client-errors.mjs';
import { claimForAddress } from '../signatures.mjs';
import { createPathOf, DemosSr2BridgeError } from './demos-sr2-wallet-bridge.mjs';
import { fixedPriceAgreementLogicalAddress, plainJson } from './purchase-protocol.mjs';

// The event that records a purchase's one claim on its Agreement CREATE.
const CREATE_CLAIMED = 'protocol_wallet_anchor_claimed';
// The event that records why a closed purchase's plan was not released. A later submission can check the same plan again after cancellation.
const RELEASE_REFUSED = 'protocol_wallet_anchor_release_refused';
// Why an Agreement is not written though its purchase is still open.
export const TOO_LATE_FOR_AGREEMENT = "too little time is left for the seller's commitment or the payment: cancel this purchase and prepare a new one";
const recordedRefusal = (error) => error instanceof OperationError && (error.code === 'invalid_state' || error.code.startsWith('agreement_'));

/**
 * Whether the purchase `row` closed, or its approval was `withdrawn`, after it claimed its Agreement CREATE and before that CREATE was
 * read back or proven unsent.
 */
export const createReadbackDue = ({ status, state }, withdrawn = false) => (withdrawn || status !== 'agreement_pending') && state?.protocol?.walletAnchorClaimed === true
  && Boolean(state.protocol.walletAnchor) && !state.protocol.agreement && !state.protocol.walletAnchorReceipt;

/**
 * Creates the claim, release and readback steps of the protocol factory's Agreement CREATEs over its own store. `pins` are the native
 * source's network and chain identity, `isStopped()` and `isEnded(row)` say whether purchases are stopped and whether a purchase is
 * over, `isTooLate(row)` whether an Agreement written now would leave no time for its commitment or payment, `sameProgress(a, b)` and `nextProgress(row)` compare and move on a row's saved progress, `bridgeFor(operation)` gives the
 * purchase's wallet bridge, `preparedPlans(writer)` lists that wallet's prepared Agreement plans, and `retire(row, currentId)` releases
 * the unsent plan of a closed purchase or rejects; `currentId` names the purchase whose submission is running.
 */
export function createAgreementCreateClaim({ db, ops, transaction, now, pins, isStopped, isSuspended = (row) => Boolean(row.state?.protocol?.sellerSuspension), isTooLate = () => false, isEnded, sameProgress, nextProgress, bridgeFor, preparedPlans, retire }) {
  const latest = (operation) => ops.get(operation.accountId, operation.id);
  const isWithdrawn = (row) => db.prepare('SELECT withdrawn_at FROM operations WHERE id = ?').get(row.id).withdrawn_at !== null;
  const saveStep = (row, patch, event, data) => ops.transition(row.id, row.status, row.status, { state: { protocol: { ...row.state.protocol, ...patch, ...nextProgress(row) } }, event, data });
  // The saved claim's data, or null when this CREATE was never claimed. The event is saved with the row's walletAnchorClaimed mark.
  const claimOf = (row) => ops.history(row.id).find((event) => event.type === CREATE_CLAIMED)?.data ?? null;
  // The same for a passive read: only where the row carries that mark and exactly one claim is saved, else null.
  const soleClaimOf = (row) => {
    const claims = row.state.protocol?.walletAnchorClaimed === true ? ops.history(row.id).filter((event) => event.type === CREATE_CLAIMED) : [];
    return claims.length === 1 ? claims[0].data : null;
  };
  // A stop or suspension check that throws or answers anything other than boolean false refuses.
  const checkRefuses = (check, arg) => {
    try {
      const answer = check(arg);
      if (typeof answer?.then === 'function') Promise.resolve(answer).catch(() => {});
      return answer !== false;
    } catch { return true; }
  };
  const stopped = () => checkRefuses(isStopped);
  const suspended = (row) => checkRefuses(isSuspended, row);

  // Claims the exact CREATE the wallet lock is about to issue, in its own transaction on the latest row, and returns that row. The
  // purchase must still be able to ask: purchases open, purchase open, inside its approval window with time left to pay, its approval not withdrawn, not
  // suspended and never claimed before. A claim is never taken back: from then on its CREATE is only read back. A throw issues nothing.
  function claim(operation, { planId, nonce, nativeAddress, requestHash, feeCeilingOs, scope }) {
    return transaction(db, () => {
      const row = latest(operation), intent = row.state.protocol.walletAnchor;
      const saved = intent && { jobId: intent.jobId, writer: intent.writer, logicalAddress: intent.logicalAddress, agreementHash: intent.receiptContentHash,
        envelopeHash: sha256Hex(canonicalize(intent.artifact)), network: pins.network, chainIdentity: pins.chainIdentity };
      const refusal = stopped() ? 'purchases are stopped'
        : row.status !== 'agreement_pending' ? `the purchase is ${row.status}` : approvalWindowElapsed(row, now) ? 'the approval window has passed'
        : isWithdrawn(row) ? 'the approval was withdrawn'
        : suspended(row) ? 'the purchase is suspended'
        : checkRefuses(isTooLate, row) ? TOO_LATE_FOR_AGREEMENT
        : !sameProgress(operation, row) ? 'another check saved newer progress' : claimOf(row) ? 'it was claimed before'
          : !saved || canonicalize(scope) !== canonicalize(saved) ? 'it differs from the saved intent' : null;
      if (refusal) throw new DemosSr2BridgeError('create-not-claimed', `${refusal}; the Agreement CREATE was not issued`);
      return saveStep(row, { walletAnchorClaimed: true }, CREATE_CLAIMED, { planId, nonce, nativeAddress, logicalAddress: saved.logicalAddress, agreementHash: saved.agreementHash, requestHash,
        ...(feeCeilingOs === undefined ? {} : { feeCeilingOs }) });
    });
  }

  // Clears the intent of a CREATE that was never issued, on the latest row; the purchase may have closed meanwhile and stays closed. A
  // claimed intent stays, and so does one under another check's newer progress, which ends this check at its next save. Returns
  // `operation` moved on by this write alone.
  function dropUnissuedIntent(operation, reason) {
    return transaction(db, () => {
      const row = latest(operation), { walletAnchor: intent } = row.state.protocol, same = sameProgress(operation, row);
      if (!intent || claimOf(row) || (!same && row.status === operation.status)) return operation;
      const next = saveStep(row, { walletAnchor: null }, 'protocol_wallet_anchor_not_issued', { logicalAddress: intent.logicalAddress, agreementHash: intent.receiptContentHash, reason });
      return same ? next : operation;
    });
  }

  // The closed purchase in this store that `plan` (still prepared) belongs to, or null. A purchase that claimed this exact plan
  // still qualifies because `retire` verifies under the wallet lane lock that no handoff was issued; a claim naming another plan
  // releases nothing. An approval window that has passed is first saved as the ordinary expiry; a clock alone closes nothing.
  const closedPurchaseOf = (plan) => transaction(db, () => {
    if (stopped() || plan?.stage !== 'prepared' || typeof plan.planId !== 'string' || !plan.planId) return null;
    const key = db.prepare('SELECT id, account_id FROM operations WHERE job_id = ?').get(plan.artifact?.jobId), row = key && ops.get(key.account_id, key.id);
    const { planned, walletAnchor: intent } = row?.state.protocol ?? {};
    if (!planned || claimForAddress(row.terms.buyer.wallet) !== plan.writer || plan.logicalAddress !== fixedPriceAgreementLogicalAddress(row.terms.protocol.jobId)
      || plan.hash !== planned.plan.agreementHash || (intent && sha256Hex(canonicalize(intent.artifact)) !== plan.envelopeHash)) return null;
    const current = expireElapsed(ops, row, now), claimed = claimOf(current);
    const claimMatches = claimed ? claimed.planId === plan.planId : !current.state.protocol.walletAnchorClaimed;
    return isEnded(current) && claimMatches ? current : null;
  });

  // Asks for the release of each prepared plan of `writer` whose purchase has closed. `retire` alone decides, under the wallet lane
  // lock. A plan it refuses keeps the wallet, and that answer is saved once. Any other failure is thrown and leaves the release to a
  // later submission. While purchases are stopped or held nothing is saved or released.
  async function releaseUnusedPlans(writer, currentId) {
    if (stopped()) return;
    for (const plan of await preparedPlans(writer)) {
      if (stopped()) return;
      const row = closedPurchaseOf(plan);
      if (!row) continue;
      const refused = () => ops.history(row.id).some(({ type, data }) => type === RELEASE_REFUSED && data?.planId === plan.planId);
      if (row.status !== 'cancelled' && refused()) continue;
      if (stopped()) return;
      try { await retire(row, currentId); } catch (error) {
        if (!recordedRefusal(error)) throw error;
        transaction(db, () => {
          if (!refused()) saveStep(latest(row), {}, RELEASE_REFUSED, { planId: plan.planId, code: error.code });
        });
      }
    }
  }

  // Reads the claimed CREATE of `operation` back from its retained plan and the chain. It never plans, asks or sends.
  const observe = async (path, operation) => (path ? path.observe(claimOf(operation).planId, operation.state.protocol.walletAnchor)
    : { status: 'indeterminate', code: 'this wallet bridge cannot read the claimed CREATE back' });

  // The readback a closed or `withdrawn` purchase still owes (createReadbackDue). A verified CREATE is recorded once, which also frees
  // the wallet; anything else, a bridge that cannot be built included, changes nothing and can be read again. The purchase keeps its
  // status, and nothing goes to the wallet or the seller. A withdrawal is never taken back, so it still holds after the read.
  async function readBackClosed(operation, withdrawn = false) {
    let result;
    try { result = await observe(createPathOf(bridgeFor(operation)), operation); } catch { return operation; }
    return saveReceipt(operation, result, { withdrawn });
  }

  function saveReceipt(operation, result, { anchor, check, withdrawn = false }) {
    return transaction(db, () => {
      check?.();
      const row = latest(operation);
      if (result.status !== 'native-read-visible') return row;
      const { receipt } = result;
      const receiptOnly = withdrawn || (row.status === 'agreement_pending' && isWithdrawn(row));
      if (anchor && row.status === 'agreement_pending' && !receiptOnly) return anchor(row);
      if (!createReadbackDue(row, receiptOnly)) return row;
      const { nativeAddress, transactionRef } = receipt;
      return saveStep(row, { walletAnchorReceipt: plainJson(receipt) }, 'protocol_wallet_anchor_read_back', { planId: claimOf(row).planId, nativeAddress, transactionHash: transactionRef.value });
    });
  }

  return { claimOf, soleClaimOf, isWithdrawn, claim, dropUnissuedIntent, releaseUnusedPlans, observe, readBackClosed, saveReceipt };
}
