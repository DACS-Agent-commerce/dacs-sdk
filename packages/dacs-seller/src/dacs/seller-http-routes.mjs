// The routes of the seller HTTP handler, with the capacity class and the evidence of each.
import { SellerTransportError } from './seller-transport-auth.mjs';
import { COSIGNATURE_ANSWER } from './cosignature-answer.mjs';
import { commitmentBody } from './commit-on-signature.mjs';

// Unfinished proposals (`waiting` or `indeterminate`) retain their retry
// slot and resume through the durable responder on a fresh request nonce.
// Payment answers that are not final are never cached as final. Before the
// evidence checkpoint the agent keeps nothing and answers `indeterminate`
// (for example a transfer not yet included): a no-effect answer, so the same
// claim reaches intake again. After it, the agent retains its work and its
// next call reads back first, so a `held` evidence answer or a delivery that
// is not done yet runs the route again (journal retry). The agent sends its
// evidence anchor again only when that readback proves it absent. A claim
// whose effect a thrown error or a crash left uncertain runs again through
// reconciliation, from that retained work or, when the claim ended before the
// checkpoint (nothing sent), from its start, and goes back to the retry (or,
// when that run kept nothing and answered `rejected` or `indeterminate`, is
// released as a no-effect answer). Whether a claim's effect may be released
// is the agent's retained payment work for the job (retainsPaymentWork),
// never its answer alone: once work is retained, no answer or refusal of any
// claim for the job ends its attempt with no outcome, so another claim cannot
// take it. A final answer is stored only after its sources are read again.
export const PROPOSAL_PATH = '/dacs/v1/agreements/proposals';
export const PAYMENT_PATH = '/dacs/v1/payments';
export const COMMITMENT_PATH = '/dacs/v1/commitments';
export const COMMITMENT_SIGNATURE_PATH = '/dacs/v1/commitments/signature';
// The answer pass of a completed proposal answer served from the cache, when that answer carries the Agreement
// co-signature: the one the agent names for the same proposal. A co-signature the agent no longer names is refused.
export function cachedCosignature(agent, path, { status, text }, body) {
  if (path !== PROPOSAL_PATH || status !== 200 || typeof JSON.parse(text)?.contribution?.signature?.value !== 'string') return undefined;
  const cosignature = agent.agreementState(body.transportIdentity)?.[COSIGNATURE_ANSWER];
  if (cosignature === undefined) throw new SellerTransportError('cosignature_answer_unavailable', 409);
  return cosignature;
}

// What the agent holds for a table route's job, for the row's end rule. The agent settles inside its job lock, so a route
// that retains nothing has no worker either. A route the agent cannot answer for is `unknown`, never `none`.
export function routeEvidence(agent, path, jobId, outcome) {
  const commitment = path === COMMITMENT_PATH || path === COMMITMENT_SIGNATURE_PATH;
  let work;
  try {
    work = path === PROPOSAL_PATH ? agent.retainsProposalWork?.(jobId) : commitment ? agent.retainsCommitmentWork?.(jobId) : agent.retainsUnfinishedWork?.({ jobId, path });
    // Any payment work of the job retains it, whatever transaction or payer this request names.
    if (path === PAYMENT_PATH && work === false) work = agent.retainsPaymentWork?.(jobId);
  } catch { work = undefined; }
  const retained = work === true ? 'work' : work === false ? 'none' : 'unknown';
  // Settlement checks the explicit resume answer inside the job lock.
  const stopped = outcome.status === 503 && outcome.value?.error === 'seller_stopped' && outcome.value.cause === 'explicit_resume_required';
  let withheldNeverInvoked = false;
  try { withheldNeverInvoked = path === PAYMENT_PATH && agent.paymentWithheldNeverInvoked?.(jobId, stopped) === true; } catch { /* not proved */ }
  return Object.freeze({ retained, workerQuiescent: retained === 'none', signatureIntent: path === PROPOSAL_PATH && retained === 'work', createIntent: commitment && retained === 'work',
    final: outcome.status === 200 && !outcome.retry && !outcome.noEffect, withheldNeverInvoked });
}

export const ROUTES = {
  '/dacs/v1/agreements/proposals': (agent, body, options) => agent.receiveProposal(body, options),
  // A state answer with a proposal also carries, on the same object, the read-only hint of the job's one withheld CREATE.
  '/dacs/v1/agreements/state': async (agent, { transportIdentity }) => {
    const state = agent.agreementState(transportIdentity), hint = state?.proposal ? await agent.resumeHint?.(transportIdentity) : null;
    return hint ? Object.assign(state, { resumeHint: hint }) : state;
  },
  '/dacs/v1/commitments': (agent, body, options) => agent.commit(commitmentBody(body), options),
  '/dacs/v1/payments': (agent, body, options) => agent.submitPayment(body, options),
  '/dacs/v1/bundles/request': (agent, body, options) => agent.bundleRequest(body, options),
  '/dacs/v1/bundles/countersignature': (agent, body, options) => agent.countersign(body, options),
  '/dacs/v1/bundles/buyer-copy': (agent, body, options) => agent.confirmBuyerCopy(body, options),
};
// The routes whose successful answers may carry publicSignedCreates; the buyer takes pointers only from these answers. The host's
// callback adds the commitment's signed CREATE to the commit answer, and the Deliverable's and the delivery evidence's to a payments
// answer that reports its delivery ready (public-signed-creates.mjs). The buyer never reads the answer to
// /dacs/v1/commitments/signature (DACS_COMMIT_ON_SIGNATURE=on sends it without waiting); its commitment pointer comes with the ordinary
// commit answer that follows its own Agreement readback, so the early route is not pointed.
export const POINTED_ROUTES = new Set(['/dacs/v1/commitments', '/dacs/v1/payments']);
// Registered only with DACS_COMMIT_ON_SIGNATURE=on; off keeps main's route table.
export const SIGNATURE_ROUTES = { ...ROUTES, '/dacs/v1/commitments/signature': (agent, body, options) => agent.commitOnSignature(commitmentBody(body), options) };

export function capacityClassOf(row) {
  if (row.class === 'purchase' && typeof row.allocationId === 'string') return { class: 'purchase-stage', allocationId: row.allocationId, route: row.route };
  if (row.class === 'general') return { class: 'general' };
  throw new SellerTransportError('wire_input_invalid', 500);
}
