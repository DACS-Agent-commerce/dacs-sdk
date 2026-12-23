// The read-time resend of a retained CREATE: the one place an accepted CREATE is sent again, as its exact stored bytes, at
// most once, in a kit pass under its own recovery id that also consults the operations the signed CREATE belongs to.
import { canonicalize, isCanonicalJobId, paymentEvidenceAddress, sha256Hex } from '@kynesyslabs/dacs';
import { isHostClosed } from '../host-effect-gate.mjs';
import { kitOperationAdmitted } from '../kit-operation-guard.mjs';
import { readStopPredicate } from '../kill-switch.mjs';

/** The recovery row of a resend the transport reported as never dispatched: its one resend is still unused. */
export const UNSENT_RECOVERY_STAGE = 'unsent';
// The codes a stop gives inside runCreate: the kit boundary and the pass (seller_stopped), the client boundary (writes_stopped).
const STOP_REFUSALS = new Set(['seller_stopped', 'writes_stopped']);
// The kinds of CREATE only a paid order has.
const PAID_ORDER_KINDS = new Set(['Deliverable', 'SettlementEvidence']);
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };

/** The anchor journal key and kit operation id of the one resend of the retained CREATE `hash`. Never throws. */
export const recoveryKeyOf = (hash) => `demo/recovery/${hash}`;

/**
 * The read-time resend over the artifact anchor's own parts: `journal`, `sourceCapability`, `runCreate` (createSellerCreatePass's,
 * with its `recordStoppedBeforePass`), `stopped`, `qualify`, `signRpc`, `claim`, `keyFor`, `projectionAuthentic` and `lane`.
 * Returns `{ resendIfEligible(hash, projection, observed, { resend, refused, authorizeResend, currentAuthorization }) }`. It
 * resolves false, asking and sending nothing, unless the read asked for a resend, its readback `observed` is pending (or
 * absent for a CREATE the node `refused`), there is an RPC signer and `projection` is a storage CREATE. A stop, checked first,
 * or the guard switched off then also resolves false, after queuing the suspension of the recovery id (its record may still be
 * pending when the read answers; a graceful close, the shutdown flag without KILL, records nothing, and neither does a stop of a paid
 * order's CREATE, which a read after the stop resends). Otherwise it runs the resend step and resolves true, so the caller reads back again; the
 * step rejects `indeterminate` for a CREATE that does not authenticate for `hash` or belongs to no operation it can consult,
 * `invalid` for a recovery row of other bytes, and with the caller's check's or runCreate's own error.
 */
export function createRetainedCreateRecovery({ journal, sourceCapability, runCreate, stopped, qualify, signRpc, claim, keyFor, projectionAuthentic, lane }) {
  // The host's stop check, read before a recovery pass of `hash` would start: a stop queues that recovery's suspension, except a
  // graceful close (a stop check that throws with the host-closed reason) or the stop of a paid order's CREATE, which record nothing.
  // True when stopped.
  function stoppedBeforeRecovery(hash, signedTransaction) {
    let hostClosed = false;
    const stop = readStopPredicate(() => {
      try { return stopped(); } catch (error) {
        hostClosed = isHostClosed(error);
        throw error;
      }
    });
    if (stop.stopped && !hostClosed && !ofPaidOrder(hash, signedTransaction)) runCreate.recordStoppedBeforePass({ operationId: recoveryKeyOf(hash), cause: stop.cause ?? 'seller_stopped' });
    return stop.stopped;
  }

  // The operation ids whose suspension also refuses the resend of `signedTransaction`, beside its recovery id: for a pay-dem
  // SettlementEvidence the payment-evidence adapter signed at this seller's payment address, its sign and send passes; for a
  // CREATE the anchor published under its own binding (a SettlementEvidence only at its job's dacs4:evidence address), its
  // publication. A projection that does not authenticate for `hash`, or a CREATE that is neither, fails indeterminate.
  function operationsOf(hash, signedTransaction) {
    if (!projectionAuthentic(signedTransaction, { transactionRef: { value: hash } })) fail('indeterminate', 'the retained CREATE does not authenticate for its transaction hash; nothing was resent');
    const { metadata, data } = signedTransaction.content.data?.[1] ?? {}, address = metadata?.logicalAddress;
    if (typeof address !== 'string' || address === '') fail('indeterminate', 'the retained CREATE has no signed logical address; nothing was resent');
    const binding = metadata.artifactBinding, payment = sourceCapability.settlementPublication;
    if (binding === undefined && metadata.artifactKind === 'SettlementEvidence' && data?.phase === 'pay-dem' && payment && isCanonicalJobId(data.jobId)
      && address === paymentEvidenceAddress(data.jobId, payment.railId, payment.phaseIndex)) return [`payment-evidence-sign-${sha256Hex(address)}`, `payment-evidence-send-${hash}`];
    if (binding?.authority === sourceCapability.demoArtifactPublication.authority && binding.logicalAddress === address && binding.writer === claim
      && (metadata.artifactKind !== 'SettlementEvidence' || address === `dacs4:evidence:${binding.jobId}`)) return [keyFor(address)];
    return fail('indeterminate', 'the retained CREATE is neither this seller\'s payment evidence nor a publication of this anchor; nothing was resent');
  }

  // Whether `signedTransaction` is a paid order's payment evidence, Deliverable or delivery evidence. A CREATE operationsOf refuses is not.
  function ofPaidOrder(hash, signedTransaction) {
    try { operationsOf(hash, signedTransaction); } catch { return false; }
    return PAID_ORDER_KINDS.has(signedTransaction.content.data[1].metadata.artifactKind);
  }

  // The resend itself, under the recovery lock. Before the caller's check the CREATE must name the operations it belongs to
  // (operationsOf); the pass consults their suspensions with its own. The caller's check is asked once, after the awaited
  // qualification preflight and right before the intent is recorded, so authority that closed during that check sends and records
  // nothing. The host's stop is read again after it, with no await before runCreate. The pass's current-authorization check
  // (publish's own, or for a read the caller's resend check) is asked synchronously before each RPC-authentication signature and
  // transmission. The intent is recorded inside the pass, so a refusal before it leaves the one resend unused. A stop refusal from
  // runCreate (seller_stopped or writes_stopped) ends the resend, and the read answers its readback. A stop seen before the intent
  // is recorded leaves no record and the one resend unused; a stop that appears after it keeps the row, so the one resend counts as
  // used, except for a paid order's CREATE while the transport had not yet announced its resend: it announces one after it has
  // durably reserved it and before the first byte. A transport that cannot announce counts as having sent.
  async function recoverExactRetainedCreate({ hash, signedTransaction, authorizeResend, currentAuthorization }) {
    const recoveryKey = recoveryKeyOf(hash);
    await journal.withWalletLock(recoveryKey, async () => {
      const prior = await journal.get(recoveryKey), projectionHash = sha256Hex(canonicalize(signedTransaction));
      if (prior) {
        if (prior.projectionHash !== projectionHash) fail('invalid', 'retained recovery projection differs');
        // An interrupted or uncertain resend never authorizes another; one the transport said it never dispatched left its slot unused.
        if (prior.stage !== UNSENT_RECOVERY_STAGE) return;
      }
      const suspensionOf = operationsOf(hash, signedTransaction), resumesAfterStop = ofPaidOrder(hash, signedTransaction);
      await qualify({ phase: 'recovery' });
      if (await authorizeResend() !== true) return;
      if (stoppedBeforeRecovery(hash, signedTransaction)) return;
      let answer, announced = typeof sourceCapability.onStorageWriteResend !== 'function';
      const stopListening = announced ? () => {} : sourceCapability.onStorageWriteResend((notice) => { if (notice.hash === hash) announced = true; });
      try {
        answer = await runCreate({ operationId: recoveryKey, lane, operationClass: 'job-create', currentAuthorization, suspensionOf, resumesAfterStop }, async ({ guardedSigner }) => {
          await journal.put(recoveryKey, { stage: 'intent', projectionHash });
          return sourceCapability.recoverStorageWrite({ signedTransaction, signRpc: guardedSigner(signRpc) });
        });
      } catch (error) {
        if (STOP_REFUSALS.has(error?.code)) return;
        throw error;
      } finally {
        stopListening();
      }
      const stoppedUnsent = resumesAfterStop && !announced && readStopPredicate(stopped).stopped;
      await journal.put(recoveryKey, { stage: answer?.resent === false || stoppedUnsent ? UNSENT_RECOVERY_STAGE : 'issued', projectionHash });
    });
  }

  return Object.freeze({
    async resendIfEligible(hash, projection, observed, { resend, refused, authorizeResend, currentAuthorization }) {
      if (!(resend && (observed.disposition === 'pending' || (refused && observed.disposition === 'absent')) && signRpc && projection?.content?.type === 'storageProgram')) return false;
      if (stoppedBeforeRecovery(hash, projection)) return false;
      if (!kitOperationAdmitted()) {
        runCreate.recordStoppedBeforePass({ operationId: recoveryKeyOf(hash), cause: 'kit_operation_guard_off' });
        return false;
      }
      await recoverExactRetainedCreate({ hash, signedTransaction: projection, authorizeResend, currentAuthorization });
      return true;
    },
  });
}
