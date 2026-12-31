// The proof that the open step of an accepted payment, its payment evidence or its Deliverable, was never signed. It is read only from
// the seller's own records. A record that is missing, from before it was kept, or that cannot be read proves nothing.
import { isProvenUnsignedAbsence } from './native-dem-delivery-consumer.mjs';
import { NATIVE_READ_MISSES } from './native-payment-evidence-consumer.mjs';

/** The open steps that can be proven unsigned. */
export const PAYMENT_EVIDENCE_STEP = 'payment-evidence', DELIVERABLE_STEP = 'deliverable';

/** Whether a read of the payment evidence found that the chain shows none, which is not a failed read. */
export const isEvidenceMissing = (read) => read.disposition === 'absent'
  || (read.disposition === 'indeterminate' && NATIVE_READ_MISSES.includes(read.nativeObservation));

const deliveryEvidenceStarted = (session) => Boolean(session.deliveryReady || session.deliveryEvidenceWork || session.deliveryEvidenceSigning);
const deliverableStarted = (session) => Boolean(session.deliverySubmitted?.length || session.deliveryAdapter || session.deliverySentReport);
const keepsSigned = async (journal, logicalAddress) => await journal.readSignedProjection({ logicalAddress }) !== null;

async function paymentEvidenceProblem({ session, work, walletJournal }) {
  if (work.evidenceSignRecord !== 1) return 'the order keeps no record of whether its payment evidence was signed';
  if (!walletJournal || work.journalVersion !== 1 || work.walletJournal !== walletJournal.journalId) return 'the wallet journal of the payment evidence is another one';
  if (work.evidenceSigning !== undefined || !Number.isSafeInteger(work.anchorAttempts) || work.anchorAttempts < 0 ||
      work.anchorOutcome !== 'not-sent' || work.anchorAnswer || work.nativeReceipt || work.publicSignedProjection || work.publicSignedProjectionJson) return 'the wallet was asked to sign the payment evidence';
  if (deliverableStarted(session) || deliveryEvidenceStarted(session)) return 'the delivery was started before the payment evidence was read back';
  try { return await keepsSigned(walletJournal, work.address) ? 'the wallet journal keeps signed payment evidence' : null; }
  catch { return 'the wallet journal of the payment evidence cannot be read'; }
}

async function deliverableProblem({ session, deliverableJournal, deliverableAddress, readUnasked }) {
  if (deliveryEvidenceStarted(session)) return 'the delivery evidence may have been signed before';
  if (deliverableStarted(session)) return 'the Deliverable may have been signed before';
  try {
    if (!isProvenUnsignedAbsence(await readUnasked())) return 'the Deliverable may have been signed before';
    return deliverableJournal !== null && await keepsSigned(deliverableJournal, deliverableAddress) ? 'the wallet journal keeps a signed Deliverable' : null;
  } catch { return 'the record of the Deliverable cannot be read'; }
}

/**
 * Resolves `{ step }` when the seller's own records prove that the open step of `session`'s accepted payment was never signed, else
 * `{ problem }`, a fixed text for the operator. `paid` is the read-only read of the payment evidence. `readUnasked()` is the artifact
 * anchor's passive read before the first Deliverable submission. The caller handles submitted work separately.
 * Signs, sends and saves nothing.
 */
export async function readUnsignedStep({ paid, ...records }) {
  const evidenceIsPresent = paid.disposition === 'present';
  if (!evidenceIsPresent && !isEvidenceMissing(paid)) return { problem: 'the payment evidence is not read back' };
  const found = await (evidenceIsPresent ? deliverableProblem(records) : paymentEvidenceProblem(records));
  return found === null ? { step: evidenceIsPresent ? DELIVERABLE_STEP : PAYMENT_EVIDENCE_STEP } : { problem: found };
}
