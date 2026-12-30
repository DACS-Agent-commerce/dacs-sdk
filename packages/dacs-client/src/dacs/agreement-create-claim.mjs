// A purchase's one Agreement CREATE: the claim it takes before the wallet may be asked, the trigger that releases a plan whose
// purchase closed, and the readback of a CREATE that was claimed before its purchase closed.
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { createClaimTransaction } from './agreement-create-hook.mjs';
import { approvalWindowElapsed, expireElapsed, expiryClock } from '../host/purchase-ops.mjs';
import { OperationError } from '../client-errors.mjs';
import { claimForAddress } from '../signatures.mjs';
import { SELLER_SR2_PUBLIC_PROJECTION } from './seller-sr2-agreement-consumer.mjs';
import { failedCreates } from './failed-agreement.mjs';
import { createPathOf, DemosSr2BridgeError } from './demos-sr2-wallet-bridge.mjs';
import { awaitsDelivery, awaitsProof } from './prepared-create-end.mjs';
import { agreementTerms, fixedPriceAgreementLogicalAddress, plainJson } from './purchase-protocol.mjs';

// The event that records a purchase's one claim on its Agreement CREATE.
const CREATE_CLAIMED = 'protocol_wallet_anchor_claimed';
// Cancellation allows another evidence check. Changed terms allow one retry after a single state refusal.
const RELEASE_REFUSED = 'protocol_wallet_anchor_release_refused';
// Why an Agreement is not written though its purchase is still open.
export const TOO_LATE_FOR_AGREEMENT = "too little time is left for the seller's commitment or the payment: cancel this purchase and prepare a new one";
export const failedCreateHelp = failure =>
  `The Agreement CREATE failed in block ${failure.blockNumber}. Nothing was paid to the seller. You can prepare a new purchase.`;

const recordedRefusal = (error) => error instanceof OperationError && !awaitsProof(error) && (error.code === 'invalid_state' || error.code.startsWith('agreement_'));

/**
 * Whether the purchase `row` closed, or its approval was `withdrawn`, after it claimed its Agreement CREATE and before that CREATE was
 * read back or proven unsent.
 */
export const createReadbackDue = ({ status, state }, withdrawn = false) => (withdrawn || status !== 'agreement_pending') && state?.protocol?.walletAnchorClaimed === true
  && Boolean(state.protocol.walletAnchor) && !state.protocol.agreement && !state.protocol.walletAnchorFailure
  && (!state.protocol.walletAnchorReceipt || (status !== 'agreement_pending' && state.protocol.walletAnchorDelivery === true));

// A saved receipt and a cleared intent each have their own next step. A missing
// field alone says nothing about whether the wallet signed the request.
export function endedCreateHelp(p) {
  const end = 'This purchase has ended. Nothing was paid to the seller.';
  if (p.walletAnchorReceipt || p.agreement) return 'This purchase has ended. Nothing was paid to the seller. The Agreement CREATE was read back. There is nothing more to sign.';
  if (p.walletAnchor === null) return `${end} The Agreement CREATE request is closed. If the wallet is still held, repeat retireUnsentAgreementPlan to finish checking the saved plan.`;
  if (p.walletAnchor === undefined && p.walletAnchorClaimed !== true) return 'This purchase has ended. Nothing was paid. Prepare a new purchase if you still want it.';
  if (p.walletAnchorClaimed !== true) return `${end} Check any unused Agreement CREATE plan with retireUnsentAgreementPlan.`;
  return `${end} Do not sign or send the Agreement CREATE again. Re-open the purchase status and re-check the original request against the wallet and chain. If the wallet never signed it, call retireUnsentAgreementPlan. If the wallet is still held, it is freed only when those checks succeed.`;
}

/**
 * Creates the claim, release and readback steps of the protocol factory's Agreement CREATEs over its own store. `pins` are the native
 * source's network and chain identity, `isStopped()` and `isEnded(row)` say whether purchases are stopped and whether a purchase is
 * over, `isTooLate(row)` whether an Agreement written now would leave no time for its commitment or payment, `sameProgress(a, b)` and `nextProgress(row)` compare and move on a row's saved progress, `bridgeFor(operation)` gives the
 * purchase's wallet bridge, `preparedPlans(writer)` lists that wallet's candidates for release, and `retire(row, currentId, check)` checks and releases
 * the unsent plan of a closed purchase or rejects; `currentId` names the purchase whose submission is running.
 */
export function createAgreementCreateClaim({ db, ops, transaction, onAgreementCreateClaimed, now, provenUnpaid, withAttempt, pins, unsentAnchorProof, isStopped, isSuspended = (row) => Boolean(row.state?.protocol?.sellerSuspension), isTooLate = () => false, isEnded, sameProgress, nextProgress, bridgeFor, preparedPlans, retire }) {
  const { run, hookRefused } = createClaimTransaction(db, transaction, onAgreementCreateClaimed);
  // The host can inspect its own cause on the submission that failed. It is
  // attached after persistence and stays out of JSON and subsequent reads.
  function withHookCause(row, error) {
    if (hookRefused(error)) Object.defineProperty(row.state.protocol.attempts.at(-1), 'cause', { value: error.cause });
    return row;
  }
  const latest = (operation) => ops.get(operation.accountId, operation.id);
  const isWithdrawn = (row) => db.prepare('SELECT withdrawn_at FROM operations WHERE id = ?').get(row.id).withdrawn_at !== null;
  const saveStep = (row, patch, event, data) => ops.transition(row.id, row.status, row.status, { state: { protocol: { ...row.state.protocol, ...patch, ...nextProgress(row) } }, event, data });
  // The saved claim's data, or null when this CREATE was never claimed. The event is saved with the row's walletAnchorClaimed mark.
  const claimOf = (row) => ops.history(row.id).find((event) => event.type === CREATE_CLAIMED)?.data ?? null;
  const needsDelivery = row => row.state.protocol?.walletAnchorDelivery === true;
  // Passive reads require both the mark and exactly one event. The delivery flag stays local to the reader.
  const soleClaimOf = (row) => {
    const claims = row.state.protocol?.walletAnchorClaimed === true ? ops.history(row.id).filter((event) => event.type === CREATE_CLAIMED) : [];
    if (claims.length !== 1 || !claims[0].data) return null;
    return needsDelivery(row) ? { ...claims[0].data, hostDelivery: true } : claims[0].data;
  };
  // Undefined means no host request. A missing or ambiguous claim cannot establish delivery.
  const hostClaimOf = row => needsDelivery(row) && (row.state.protocol.walletAnchorClaimed || claimOf(row)) ? soleClaimOf(row) : undefined;
  // Only an ended purchase with the saved host release may look for an issued CREATE outside the wallet's history.
  function readbackClaimOf(row) {
    const claim = soleClaimOf(row);
    if (!claim?.hostDelivery || !isEnded(row) || !ops.history(row.id).some(event => event.type === 'protocol_wallet_anchor_not_issued' && event.data?.hostDeliveryId)) return claim;
    const { hostDeliveryId, savedReason, logicalAddress, agreementHash } = unsentAnchorProof(row);
    return typeof hostDeliveryId === 'string' && hostDeliveryId && savedReason === 'handoff-never-signed' && claim.logicalAddress === logicalAddress && claim.agreementHash === agreementHash
      ? { ...claim, hostDeliveryId } : claim;
  }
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

  // Refusing a late CREATE does not require the nonpayment proof needed to expire the purchase.
  const claimWindowPassed = row => row.terms?.protocol?.partyCheck === 'two-sided'
    ? !(Date.parse(row.expiresAt) > expiryClock(() => now(row))) : approvalWindowElapsed(row, now);

  // Claims the exact CREATE the wallet lock is about to issue, in its own transaction on the latest row, and returns that row. The
  // purchase must still be able to ask: purchases open, purchase open, inside its approval window with time left to pay, its approval not withdrawn, not
  // suspended and never claimed before. A claim is never taken back: from then on its CREATE is only read back. A throw issues nothing.
  function claim(operation, { planId, nonce, nativeAddress, requestHash, feeCeilingOs, scope, request }) {
    return run((notify) => {
      const row = latest(operation), intent = row.state.protocol.walletAnchor;
      const saved = intent && { jobId: intent.jobId, writer: intent.writer, logicalAddress: intent.logicalAddress, agreementHash: intent.receiptContentHash,
        envelopeHash: sha256Hex(canonicalize(intent.artifact)), network: pins.network, chainIdentity: pins.chainIdentity };
      const refusal = stopped() ? 'purchases are stopped'
        : row.status !== 'agreement_pending' ? `the purchase is ${row.status}` : claimWindowPassed(row) ? 'the approval window has passed'
        : isWithdrawn(row) ? 'the approval was withdrawn'
        : suspended(row) ? 'the purchase is suspended'
        : checkRefuses(isTooLate, row) ? TOO_LATE_FOR_AGREEMENT
        : !sameProgress(operation, row) ? 'another check saved newer progress' : claimOf(row) ? 'it was claimed before'
          : !saved || canonicalize(scope) !== canonicalize(saved) ? 'it differs from the saved intent' : null;
      if (refusal) throw new DemosSr2BridgeError('create-not-claimed', `${refusal}; the Agreement CREATE was not issued`);
      const data = { planId, nonce, nativeAddress, logicalAddress: saved.logicalAddress, agreementHash: saved.agreementHash, requestHash,
        ...(feeCeilingOs === undefined ? {} : { feeCeilingOs }) };
      const claimed = saveStep(row, { walletAnchorClaimed: true }, CREATE_CLAIMED, data);
      notify?.(row, saved.jobId, data, request);
      return claimed;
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

  // A prepared plan can expire with its purchase. An issued plan needs an already ended purchase and its
  // sole matching claim. Retirement checks the row and signed history again under the wallet lock.
  const closedPurchaseOf = (plan) => transaction(db, () => {
    if (stopped() || !['prepared', 'handoff-issued'].includes(plan?.stage) || typeof plan.planId !== 'string' || !plan.planId) return null;
    const key = db.prepare('SELECT id, account_id FROM operations WHERE job_id = ?').get(plan.artifact?.jobId), row = key && ops.get(key.account_id, key.id);
    const { planned, walletAnchor: intent } = row?.state.protocol ?? {};
    if (!planned || claimForAddress(row.terms.buyer.wallet) !== plan.writer || plan.logicalAddress !== fixedPriceAgreementLogicalAddress(row.terms.protocol.jobId)
      || plan.hash !== planned.plan.agreementHash || (intent && sha256Hex(canonicalize(intent.artifact)) !== plan.envelopeHash)) return null;
    if (plan.stage === 'handoff-issued') {
      const claim = soleClaimOf(row);
      return isEnded(row) && claim?.planId === plan.planId && claim.requestHash === plan.requestHash
        && claim.nonce === plan.nonce && claim.nativeAddress === plan.nativeAddress && claim.agreementHash === plan.hash
        && claim.logicalAddress === plan.logicalAddress ? row : null;
    }
    const current = expireElapsed(ops, row, now, provenUnpaid), claimed = claimOf(current);
    const claimMatches = claimed ? claimed.planId === plan.planId : !current.state.protocol.walletAnchorClaimed;
    return isEnded(current) && claimMatches ? current : null;
  });

  // One state refusal on a purchase with changed terms allows the evidence checks to run once.
  // Earlier versions recorded temporary delivery answers. The per-submission set still limits each plan to one attempt.
  const mayRetire = (row, plan, savingCode) => {
    const refusals = ops.history(row.id).filter(({ type, data }) => type === RELEASE_REFUSED && data?.planId === plan.planId
      && (!needsDelivery(row) || data.code === savingCode || !['agreement_handoff_issued', 'agreement_delivery_unproven'].includes(data.code)));
    return !refusals.length || (row.status === 'terms_changed' && refusals.length === 1 && refusals[0].data.code === 'invalid_state');
  };

  // Asks for the release of each candidate plan of `writer` whose purchase has closed. `retire` alone decides, under the wallet lane
  // lock. A plan it refuses keeps the wallet, and that answer is saved once. Any other failure is thrown and leaves the release to a
  // later submission. While purchases are stopped or held nothing is saved or released. `checked` belongs to one submission: a plan is
  // asked for once in it, and the next submission asks again.
  async function releaseUnusedPlans(writer, currentId, checked = new Set()) {
    if (stopped()) return;
    for (const plan of await preparedPlans(writer)) {
      if (stopped()) return;
      const row = closedPurchaseOf(plan);
      const mayCheck = current => current && (current.status === 'cancelled' || mayRetire(current, plan));
      if (checked.has(plan.planId) || !mayCheck(row)) continue;
      if (stopped()) return;
      checked.add(plan.planId);
      await retire(row, currentId, async work => {
        if (stopped() || !mayCheck(latest(row))) return;
        try { await work(); } catch (error) {
          // Leave the plan in place for the wallet fence, without caching a temporary host answer.
          if (awaitsDelivery(error)) return;
          if (!recordedRefusal(error)) throw error;
          transaction(db, () => {
            const current = latest(row);
            if (mayRetire(current, plan, error.code)) saveStep(current, {}, RELEASE_REFUSED, { planId: plan.planId, code: error.code });
          });
        }
      });
    }
  }

  // Reads the claimed CREATE of `operation` back from its retained plan and the chain. It never plans, asks or sends.
  function progressCheck(operation) {
    const hostClaim = readbackClaimOf(operation), intent = operation.state.protocol.walletAnchor;
    return () => {
      const row = latest(operation);
      if (stopped() || !sameProgress(operation, row) || canonicalize(readbackClaimOf(row)) !== canonicalize(hostClaim)
        || canonicalize(row.state.protocol.walletAnchor) !== canonicalize(intent)) {
        throw new OperationError('agreement_anchor_unproven', 'the claimed request changed during readback');
      }
    };
  }
  // Commit the ended purchase first. The wallet can then replace its unused proof without losing the receipt on a stop.
  const saveClosed = (operation, check) => receipt => saveReceipt(operation, { status: 'native-read-visible', receipt }, { check }).state.protocol.walletAnchorReceipt;
  async function observe(path, operation) {
    if (!path) return { status: 'indeterminate', code: 'this wallet bridge cannot read the claimed CREATE back' };
    const check = progressCheck(operation);
    return path.observe(claimOf(operation).planId, operation.state.protocol.walletAnchor, readbackClaimOf(operation), check, saveClosed(operation, check));
  }

  // Read a prepared host claim before resuming the exchange. This call ends at
  // the verified Agreement and asks neither the seller nor the wallet to act.
  async function readBackPrepared(operation, intentFits, note) {
    const protocol = operation.state.protocol;
    if (operation.status !== 'agreement_pending' || !protocol?.walletAnchorClaimed || protocol.agreement || protocol.walletAnchorReceipt
      || !needsDelivery(operation) || !intentFits(operation, protocol.walletAnchor)) return null;
    const claim = soleClaimOf(operation), intent = protocol.walletAnchor;
    if (!claim) return operation;
    let result;
    try {
      if (!(await preparedPlans(intent.writer)).some(plan => plan.stage === 'prepared' && plan.planId === claim.planId)) return null;
      result = await observe(createPathOf(bridgeFor(operation)), operation);
    } catch { return operation; }
    return saveReceipt(operation, result, { anchor: row => {
      progressCheck(operation)();
      const publish = row.terms.protocol.sellerAgreementProjection === SELLER_SR2_PUBLIC_PROJECTION;
      if (publish && (!result.signedProjection || result.signedProjection.hash !== result.receipt.transactionRef.value)) return row;
      const { artifact, logicalAddress, receiptContentHash: hash } = intent;
      const ref = { anchor: { kind: 'storage-program', locator: logicalAddress }, contentHash: hash };
      return note(row, 'agreement', 'anchored', null, { stage: 'agreement-anchored',
        agreement: { artifact, hash, ref, anchorReceipt: plainJson(result.receipt), terms: agreementTerms(artifact),
          ...(publish ? { signedProjection: plainJson(result.signedProjection) } : {}) } });
    } });
  }

  // A verified receipt or a proven failure frees the wallet. A closed purchase keeps its status.
  // An open withdrawn purchase can end on proof of failure. Its withdrawal stays in force.
  // An inconclusive read changes nothing and can be repeated without a wallet or seller request.
  async function readBackClosed(operation, withdrawn = false) {
    let result;
    try { result = await observe(createPathOf(bridgeFor(operation)), operation); } catch { return latest(operation); }
    // A stop can close the key request before the rejected purchase can retire
    // its handoff. On ordinary recheck, run the full proof under its Agreement lock.
    if (operation.status === 'agreement_rejected' && result.neverSigned === true
      && result.plan?.stage === 'handoff-issued' && !stopped()) {
      try { await retire(operation, null, work => work()); }
      catch { /* An incomplete proof leaves the handoff for a later check. */ }
      return latest(operation);
    }
    return saveReceipt(operation, result, { withdrawn });
  }

  function saveReceipt(operation, result, { anchor, check, withdrawn = false }) {
    return transaction(db, () => {
      const row = latest(operation);
      if (row.state.protocol?.agreement || row.state.protocol?.walletAnchorReceipt) return row;
      const failure = failedCreates.get(result);
      if (failure || result.status === 'native-read-visible') check?.();
      if (failure) {
        const p = row.state.protocol;
        try {
          if (!p?.walletAnchor || canonicalize(p.walletAnchor) !== canonicalize(operation.state.protocol.walletAnchor)) return row;
        } catch { return row; }
        if (p.walletAnchorFailure || p.agreement || p.walletAnchorReceipt || soleClaimOf(row)?.planId !== failure.planId) return row;
        const open = row.status === 'agreement_pending';
        const attempts = withAttempt(p, { at: new Date(now()).toISOString(), step: 'agreement', outcome: 'rejected', reason: failedCreateHelp(failure) });
        return ops.transition(row.id, row.status, open ? 'agreement_rejected' : row.status, {
          state: { protocol: { ...p, ...nextProgress(row), attempts, walletAnchorFailure: failure, ...(open ? { stage: 'agreement-rejected' } : {}) } },
          event: 'protocol_wallet_anchor_failed', data: failure });
      }
      if (result.status !== 'native-read-visible') return row;
      const { receipt } = result;
      const receiptOnly = withdrawn || (row.status === 'agreement_pending' && isWithdrawn(row));
      if (anchor && row.status === 'agreement_pending' && !receiptOnly) return anchor(row);
      if (!createReadbackDue(row, receiptOnly)) return row;
      const { nativeAddress, transactionRef } = receipt;
      return saveStep(row, { walletAnchorReceipt: plainJson(receipt) }, 'protocol_wallet_anchor_read_back', { planId: claimOf(row).planId, nativeAddress, transactionHash: transactionRef.value });
    });
  }

  return { claimOf, soleClaimOf, hostClaimOf, readbackClaimOf, isWithdrawn, claim, hookRefused, withHookCause, dropUnissuedIntent, releaseUnusedPlans, observe, readBackClosed, readBackPrepared, saveReceipt, saveClosed };
}
