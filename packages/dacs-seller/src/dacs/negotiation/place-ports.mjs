import { canonicalize } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { addressForClaim } from '../demos-claims.mjs';
import { sellerPaymentFacts } from '../unpaid-reservation.mjs';
import { savedProposal } from './talk-schema.mjs';
import { CLOSE_GRACE_MS, provenEnd } from './proven-end.mjs';

const same = (a, b) => canonicalize(a) === canonicalize(b);
const ok = value => ({ ok: true, value });
const refuse = code => ({ ok: false, code });

/**
 * The two readers behind a talk's place, answered from the seller's saved records on every call. They supply no relay,
 * worker or live view of a running talk, so the host keeps refusing those. `readSession(jobId)` is the delegated custody's
 * row, `admissionRecord(jobId)` the saved context admission, `records` the readers of `sellerPaymentFacts` and `lifecycle`
 * the store of the talk's turns. The caller of `inspect` holds the job lock.
 * The binding holds what is known before the checks; both check records are not part of it.
 */
export function createTalkPlacePorts({ account, seller, now, readSession, admissionRecord, records, lifecycle }) {
  function readBinding({ jobId, buyer, seller: named, listingPin, contextScopeHash, continuation }) {
    const session = readSession(jobId), row = admissionRecord(jobId);
    if (session?.status !== 'live' || named !== seller || now() >= session.expiresAt) return refuse('missing');
    if (!same(session.scope, { jobId, buyer, seller, listingPin })) return refuse('changed');
    // The route authenticated a first request's scope. From then on the saved admission decides.
    if (row === null ? continuation : row.buyer !== buyer || row.seller !== seller
      || row.contextScopeHash !== contextScopeHash || !same(row.listingPin, listingPin)) return refuse('changed');
    return ok({ jobId, operationId: jobId, role: 'seller', account, buyer, seller, wallet: addressForClaim(buyer), listingPin,
      contextScopeHash, session: { id: session.claim, expiresAt: session.expiresAt } });
  }

  // A signed deal whose buyer never asked for the commitment in time: its last time has passed, the talk holds no request,
  // pointer or intent, and the request journal holds no commitment request in any state. The two work facts are checked beside it.
  // A talk that was signed but never closed waits for the same time: no talk is closed after B, and without a close it has no purchase.
  function neverAsked({ jobId, B, purchase, commitmentRequest, commitmentIntent }, at) {
    return at > B + CLOSE_GRACE_MS && [purchase, commitmentRequest, commitmentIntent].every(value => value === undefined)
      && [DACS_SELLER_HTTP_PATHS.commitments, DACS_SELLER_HTTP_PATHS.commitmentSignature]
        .every(path => records.inspectWireOperation({ jobId, seller, path }).state === 'none');
  }

  // An entry request that was cut off stays open in the journal for good: after B no answer to it can be signed or sent.
  // Every own signature saves its slot before the key is asked, so a talk without any slot was never signed and handed
  // nothing out. Only a later attempt may drop a slot that the key was perhaps asked for, so only the first one is proof.
  const neverAnswered = ({ B, signatureSlots, agreementApproval }, { attempt, leaseUntil }, at) => at > B + CLOSE_GRACE_MS
    && at >= leaseUntil && attempt === 0 && agreementApproval === undefined && Object.keys(signatureSlots).length === 0;

  async function inspect(row) {
    const { jobId, signatureSlots, agreementApproval, closedAt } = row;
    const life = await lifecycle.load('seller', jobId), at = now();
    if (!['ok', 'missing'].includes(life.status)) return refuse('unknown');
    const facts = sellerPaymentFacts({ jobId, seller, ...records });
    const entry = records.inspectWireOperation({ jobId, seller, path: DACS_SELLER_HTTP_PATHS.entry });
    if (Object.values(facts).includes('unknown') || !['none', 'pending', 'ended', 'completed'].includes(entry.state)) return refuse('unknown');
    const unsigned = agreementApproval === undefined && !Object.hasOwn(signatureSlots, 'agreement');
    if (row.staged !== undefined && !Array.isArray(row.staged)) return refuse('unknown');
    const legacy = row.staged?.some(item => item.kind === 'propose' ? !savedProposal(item) : item.observedAt !== undefined);
    const unasked = !unsigned && !legacy && row.terminalCause !== 'timeout' && neverAsked(row, at);
    // For a signed talk that was never closed this is the whole proof, whichever ending was saved.
    const terminalCause = unsigned || closedAt !== undefined ? provenEnd(row, life.status === 'ok' ? life.record : null, at)
      : unasked ? row.terminalCause : undefined;
    return ok({ noIssue: unsigned || unasked,
      openAttempt: facts.attempt === 'present' || (entry.state === 'pending' && !neverAnswered(row, entry, at)), commitmentWork: facts.commitment === 'present',
      payment: facts.payment === 'present', ...(terminalCause && { terminalCause }) });
  }

  return Object.freeze({ readBinding, inspect });
}
