import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { NEVER_DISPATCHED } from '../devnet-demo/withheld-vet.mjs';
import { PASSIVE_RETAINED_READ, isDeadRefusedCreate, isProvenUnsignedAbsence } from './native-dem-delivery-consumer.mjs';

const { proposals, commitments, commitmentSignature, payments } = DACS_SELLER_HTTP_PATHS;
const PAYMENT_ROUTES = [proposals, commitments, commitmentSignature, payments];
// Admission has no retained order against which to check a completed answer.
const KNOWN_ATTEMPT_STATES = new Set(['none', 'pending', 'ended']);
const CHANGED_RECORD = 'vet.record_changed';

function readBoolFact(read) {
  try {
    const value = read();
    if (value === true) return 'present';
    if (value === false) return 'none';
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

export function sellerPaymentFacts({ jobId, seller, retainsCommitmentWork, retainsPaymentWork, holdsRecordedPayment, inspectWireOperation }) {
  const commitment = readBoolFact(() => retainsCommitmentWork(jobId));
  const retainedPayment = readBoolFact(() => retainsPaymentWork(jobId));
  const recordedPayment = readBoolFact(() => holdsRecordedPayment(jobId));
  const payment = [retainedPayment, recordedPayment].includes('unknown') ? 'unknown'
    : [retainedPayment, recordedPayment].includes('present') ? 'present' : 'none';
  let attempt = 'none';
  for (const path of PAYMENT_ROUTES) {
    let state;
    try { state = inspectWireOperation({ jobId, seller, path })?.state; }
    catch { attempt = 'unknown'; break; }
    if (!KNOWN_ATTEMPT_STATES.has(state)) { attempt = 'unknown'; break; }
    if (state === 'pending') attempt = 'present';
  }
  return Object.freeze({ commitment, payment, attempt });
}

/** Whether a settled admission row ended without a context. These are the only such outcomes the admission saves. */
export const settledWithoutContext = row => row?.state === 'settled' && ['none', 'other', 'vet-non-pass'].includes(row.contextOutcome);

function reservationEnded(row) {
  return row?.state === 'aborted' || row?.state === 'compensating' || settledWithoutContext(row);
}

export function createUnpaidReservation({ admission, seller, retainsCommitmentWork, retainsPaymentWork, holdsRecordedPayment, inspectWireOperation }) {
  const facts = (jobId) => sellerPaymentFacts({ jobId, seller, retainsCommitmentWork, retainsPaymentWork, holdsRecordedPayment, inspectWireOperation });
  async function end(jobId) {
    const proof = facts(jobId);
    if (proof.commitment !== 'none' || proof.payment !== 'none' || proof.attempt !== 'none') {
      return Object.freeze({ ended: false, facts: proof });
    }
    // Compensation fences synchronously. Its reconciliation waits for the job lease.
    await admission.compensate(jobId, 'd');
    return Object.freeze({ ended: reservationEnded(admission.admissionRecord(jobId)), facts: proof });
  }
  return Object.freeze({ facts, end });
}

export function createCheckEnd({ reservation, directedVet, seller, track, onError = () => {} }) {
  return (jobId, { sign }) => {
    const ending = reservation.end(jobId);
    const rest = track(async () => {
      const { ended } = await ending;
      if (ended && sign) await directedVet.finish(seller, jobId);
    });
    Promise.all([ending, rest]).catch((error) => onError(jobId, error));
  };
}

export function createSellerVetRowState({ directedVet, admission, seller }) {
  return async (jobId) => {
    let kept, row;
    try { kept = admission.vetOperation(jobId); } catch { return 'unknown'; }
    if (kept !== null && (typeof kept !== 'string' || !kept)) return 'unknown';
    try { row = await directedVet.saved(seller, jobId); } catch (error) {
      return error?.code === CHANGED_RECORD ? 'corrupt' : 'unknown';
    }
    if (row === null) return kept === null ? 'interrupted' : 'corrupt';
    const decision = row?.body?.overallDecision;
    return decision === 'pass' ? 'pass' : ['fail', 'indeterminate', 'error'].includes(decision) ? 'not-passed' : 'unknown';
  };
}

// Compensation's evidence for the two Vet sink addresses of a context row. The seller's own journals are asked first (`unsignedProof`, when the
// anchor has it): their proof that nothing was signed or saved for the address needs no buyer access, as a compensating row names no buyer. Without
// that proof the anchor's own fresh, passive readback answers: its proof that the node refused the CREATE and it can no longer be included, or a
// present Vet whose receipt for this address is finalized and verifies. Its proof that no CREATE intent was kept reads no approval ledger, so it
// counts only from an anchor without `unsignedProof`, which the reader of the kit's own anchor (vetCleanupReader) always has. Any other answer
// proves nothing, so the row keeps its hold and its slot.
export const createVetAddressEvidence = ({ anchor, kitCleanup = false }) => (row) => Promise.all([row.vetAddresses.buyer, row.vetAddresses.seller].map(async (address) => {
  const artifactKind = 'CompositeVerificationRecord';
  if (isProvenUnsignedAbsence(await anchor.unsignedProof?.({ logicalAddress: address, artifactKind }))) return { address, kind: 'proven-unsigned' };
  const read = await anchor.readRetained({ logicalAddress: address, artifactKind, fresh: true, proofOfNoIntent: true }, PASSIVE_RETAINED_READ);
  if (kitCleanup === true && read === NEVER_DISPATCHED) return { address, kind: 'never-dispatched' };
  if (!anchor.unsignedProof && isProvenUnsignedAbsence(read)) return { address, kind: 'proven-unsigned' };
  if (isDeadRefusedCreate(read)) return { address, kind: 'retired' };
  const landed = read?.status === 'present' && read.receipt?.logicalAddress === address && read.receipt.state === 'finalized'
    && await anchor.verifyReceipt({ logicalAddress: address, artifact: read.artifact, artifactKind, receipt: read.receipt, fresh: true }) === 'valid';
  return { address, kind: landed ? 'executed' : 'undetermined' };
}));

// Startup waits for cleanup. The host tracks the remaining work through shutdown.
export async function recoverSellerVetAtStartup({ admission, directedVet, track, stopped = () => false, sweep = () => admission.sweep({ startup: true }), onEntryError = () => {} }) {
  await sweep();
  const finished = track(async () => {
    const answers = [];
    for (const entry of await directedVet.unsigned()) {
      if (stopped()) break;
      if ('damaged' in entry) {
        onEntryError(null, Object.assign(new Error('Damaged Vet record'), { code: CHANGED_RECORD, cause: entry.damaged }));
        continue;
      }
      const { evaluator, jobId } = entry;
      try {
        // A sweep can leave a pass or a payment-exposed job open.
        if (!reservationEnded(admission.admissionRecord(jobId))) {
          const saved = await directedVet.saved(evaluator, jobId);
          if (saved?.body?.overallDecision !== 'pass') onEntryError(jobId, new Error('Seller check held.'));
          continue;
        }
        await directedVet.finish(evaluator, jobId);
        answers.push({ jobId, ok: true });
      } catch (error) {
        onEntryError(jobId, error);
        answers.push({ jobId, ok: false, code: error?.code ?? 'unknown' });
      }
    }
    return Object.freeze(answers);
  });
  finished.catch((error) => onEntryError(null, error));
  return Object.freeze({ finished });
}
