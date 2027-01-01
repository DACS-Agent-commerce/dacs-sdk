import { wireOperationBinding, wireOperationId, wireRequestHash } from '@kynesyslabs/dacs/wire';
import { readAdmissionRow } from './seller-admission-records.mjs';
import { requestNonceKey } from './refused-payment-reports.mjs';
import { SellerTransportError } from './seller-transport-auth.mjs';

function held(cause) {
  return Object.assign(new SellerTransportError('PROFILE-JOB-HELD', 503, { cause }), {
    message: 'This order is on hold because the seller could not confirm that its saved check was never sent.',
  });
}

export async function savedContextDecision(directedVet, seller, jobId) {
  let saved;
  try { saved = await directedVet.saved(seller, jobId); } catch (error) { throw held(error); }
  if (!saved) throw held();
  return saved;
}

// A final receipt proves that the check was written once, so the order goes on without a second write. A check that may have been sent
// without that receipt stays held.
const written = saved => saved.signature !== null && saved.receipt?.state === 'finalized';
const unsent = saved => saved.signature === null && saved.writing === false && saved.receipt === null;

// The host holds the exclusive state lock before it builds the route. Only
// attempts already running then can belong to a previous host. A disconnect
// in this host cannot add a job to this set.
export function createContextRestart({ db, directedVet, checkUnsigned }) {
  const previous = new Map(db.prepare("SELECT jobId, rev FROM kit_context_admissions WHERE state = 'running'")
    .all().map(row => [row.jobId, row.rev]));
  return async (request, admitted, view) => {
    const { jobId, seller, buyer } = request;
    if (!previous.has(jobId) || !admitted.restoreContext) return null;
    const requestHash = wireRequestHash(request);
    if (view.requestHash !== requestHash) return null;
    try {
      // An attempt whose fence is still `open` never had authority to write. One that ended itself is not continued.
      const row = readAdmissionRow(db, jobId);
      const charged = db.prepare('SELECT * FROM kit_reservations WHERE key = ?').get(requestNonceKey(request));
      if (view.state !== 'pending' || view.binding !== wireOperationBinding(request) ||
          row?.state !== 'running' || row.rev !== previous.get(jobId) || row.contextBinding !== view.binding ||
          row.jobId !== jobId || row.buyer !== buyer || row.seller !== seller || row.attempt !== view.attempt ||
          !['open', 'effect-authorized'].includes(row.attemptFence) || row.delegationExpiresAt !== admitted.delegationExpiresAt ||
          charged?.jobId !== jobId || charged.buyer !== buyer || charged.route !== request.path ||
          charged.operationId !== wireOperationId(request) || charged.requestHash !== requestHash ||
          charged.rev !== 2 || charged.state !== (view.attempt === 0 ? 'new' : 'recover')) throw held();

      // saved() checks the body's operation id against the admission mark.
      // finish() will use that same body and the retained signature pass.
      const saved = await directedVet.saved(seller, jobId);
      if (!saved || saved.operationId !== row.vetOperationId || saved.evaluator !== seller ||
          saved.body.jobId !== jobId || saved.body.evaluatedParty !== buyer || saved.body.overallDecision !== 'pass' ||
          !(written(saved) || (unsent(saved) && await checkUnsigned(jobId, buyer) === true))) throw held();
      const effect = await admitted.restoreContext(view.attempt);
      previous.delete(jobId);
      return effect;
    } catch (error) {
      throw held(error);
    }
  };
}
