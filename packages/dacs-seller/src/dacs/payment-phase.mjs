import { AsyncLocalStorage } from 'node:async_hooks';
import { canonicalize } from '@kynesyslabs/dacs';

function withoutReceipt(phase) {
  const result = { ...phase.result };
  delete result.anchorReceipt;
  delete result.attestationRef;
  return { ...phase, result };
}

const hasBoth = (result) => result.attestationRef != null && result.anchorReceipt != null;
const hasNeither = (result) => !Object.hasOwn(result, 'attestationRef') && !Object.hasOwn(result, 'anchorReceipt');

// Return the entry to keep, or null for a conflicting phase.
export function paymentPhase(saved, offered, work, reference) {
  const { attestationRef, anchorReceipt } = offered.result;
  if (!hasNeither(offered.result) && !hasBoth(offered.result)) return null;
  if (canonicalize(saved) === canonicalize(offered)) return saved;
  if (!work.deliveryFirst || canonicalize(withoutReceipt(saved)) !== canonicalize(withoutReceipt(offered))) return null;
  if (hasBoth(saved.result) && hasNeither(offered.result)) return saved;
  if (!hasNeither(saved.result) || !hasBoth(offered.result) || !work.nativeReceipt ||
      canonicalize(attestationRef) !== canonicalize(reference) || canonicalize(anchorReceipt) !== canonicalize(work.nativeReceipt) ||
      anchorReceipt.logicalAddress !== work.address || anchorReceipt.contentHash !== work.intake.evidenceHash ||
      anchorReceipt.writer !== reference.signer) return null;
  return offered;
}

// Whether a paid order still misses its delivery or one of its records. The permit of the verified payment is saved with the work.
export function owesPaymentEvidence(session) {
  const work = session?.nativeEvidenceWork;
  if (work?.deliveryFirst !== true || work.evidenceDiffers || session.settlementCredit === 'indeterminate') return false;
  return Boolean((session.deliveryReady || session.deliverySubmitted?.length || work.intake?.permitId) &&
    (!session.deliveryReady || !work.nativeReceipt || ((work.deliveryEvidenceRequired || session.deliveryEvidenceWork) && !session.deliveryEvidenceWork?.receipt)));
}

// Only the two-sided native flow keeps this set of delivery records.
export function missingDeliveryRecords(session, deliveryEvidenceEnabled = false) {
  const work = session?.nativeEvidenceWork;
  const withoutJournal = work?.deliveryFirst === true && work.deliveredWithoutJournal === true &&
    work.nativeReceipt && work.publicSignedProjectionJson && session.deliveryWalletJournal === undefined;
  const fields = ['nativeEvidenceWork', ...(withoutJournal ? [] : ['deliveryWalletJournal']), 'deliverySentReport',
    'deliverySubmitted', 'deliveryAdapter', 'deliveryEvidenceSigning', 'deliveryReady'];
  const missing = fields.filter(field => field === 'deliverySubmitted'
    ? !Array.isArray(session?.deliverySubmitted) || !session.deliverySubmitted.length
    : !session?.[field]);
  if (work && !work.nativeReceipt) missing.push('payment receipt');
  const required = deliveryEvidenceEnabled || work?.deliveryEvidenceRequired || session?.deliveryEvidenceWork;
  if ((session?.stage === 'delivered' || (session?.stage === 'delivery-ready' && required)) && !session.deliveryEvidenceWork?.receipt) {
    missing.push('deliveryEvidenceWork');
  }
  return missing;
}

// Whether a paid order is delivered and every record it asks for is read back.
export function hasEveryPaymentRecord(session, deliveryEvidenceEnabled = false, olderOrdinary = false) {
  const work = session?.nativeEvidenceWork;
  if (work?.deliveryFirst && (work.deliveryEvidenceRecord === 1 || deliveryEvidenceEnabled) &&
      missingDeliveryRecords(session, deliveryEvidenceEnabled).length) return false;
  const recorded = work?.deliveryEvidenceRecord === 1 && work.nativeReceipt &&
    (olderOrdinary === true || (work.deliveryFirst === false && typeof work.deliveryEvidenceRequired === 'boolean')) &&
    (!(work.deliveryEvidenceRequired || session.deliveryEvidenceWork) || session.deliveryEvidenceWork?.receipt);
  return Boolean((recorded || (work?.deliveryFirst === true && !owesPaymentEvidence(session))) &&
    !work.evidenceDiffers && session.settlementCredit !== 'indeterminate' &&
    session.deliveryReady && session.stage === (session.deliveryEvidenceWork ? 'delivered' : 'delivery-ready'));
}

// Only a verified delivery or a definite end to this delivery attempt releases the wallet for evidence.
export async function deliverThenRecord(session, { deliver, unsigned, save, warn, evidence, finish, deferred, held }) {
  const work = session.nativeEvidenceWork;
  let delivery;
  if (!work.evidenceDue || session.deliveryReady) {
    delivery = await deliver();
    if (!delivery.pointer) {
      if (session.deliveryReady) return delivery;
      if (!await unsigned()) {
        warn('delivery_unresolved');
        return delivery;
      }
      if (delivery.reason === 'payment_readback_required') return delivery;
      work.evidenceDue = true;
      save();
    }
  }
  const read = await evidence();
  if (read.disposition !== 'present' || !work.nativeReceipt) {
    if (work.deliveryFirst === true && session.deliveryReady && read.disposition === 'rejected') {
      warn('payment_evidence_differs');
      return held('payment_evidence_differs');
    }
    return held(read.reason, read, delivery?.delivery);
  }
  // An unsigned attempt ends this claim. A later claim that started with evidence due can now deliver.
  if (delivery && !delivery.pointer) return deferred(delivery.reason ?? 'delivery_pending');
  delivery ??= await deliver(read);
  return delivery.pointer ? finish(delivery.pointer) : delivery;
}

const listeners = new AsyncLocalStorage();

export function watchDelivery(notify, work) {
  return listeners.run(notify, work);
}

export function deliverySaved() {
  listeners.getStore()?.();
}

export function pendingDelivery(session) {
  const work = session?.nativeEvidenceWork;
  // A delivery is named only with the receipt of its saved record.
  if (!owesPaymentEvidence(session) || !session.deliveryReady?.anchorReceipt || work.nativeReceipt) return null;
  const { fulfilmentId, logicalAddress, contentHash, anchorReceipt, evidenceHash, deliveryBinding, substrate } = session.deliveryReady;
  return { status: 'held', reason: 'payment_evidence_pending', evidenceAddress: work.address, evidenceHash: work.intake.evidenceHash,
    deliveredEvidencePending: { settlementId: work.intake.settlementId, delivery: { status: 'delivery-ready',
      fulfilmentId, logicalAddress, contentHash, anchorReceipt, evidenceHash, deliveryBinding, substrate,
      evidencePublication: 'deferred-to-explicit-sdk-finaliser' } } };
}

// A send already holds the settlement gate. The SDK compares its fresh candidate to the stored winner.
export function retainedPaymentStore(store, permitId) {
  return { ...store, claim: async () => {
    const { status, claim } = await store.inspectPermit(permitId);
    if (!['available', 'already-consumed'].includes(status)) throw new Error('the payment permit is unavailable');
    return { status: status === 'available' ? 'already-claimed' : status, claim, permitId };
  } };
}
