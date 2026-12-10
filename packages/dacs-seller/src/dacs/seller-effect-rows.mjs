// The command rows of a delegated seller host that reach the Base effect routes: the proposal, the commitment, the payment and the
// two bundle routes. Each forwards the buyer's payload to its Base route as sent, and names the Agreement hash the seller's internal
// request carries: the Agreement the agent retains for the job, or, for a first proposal, the draft the proposal carries. A
// commitment or payment answer of status 200 offers the buyer the seller's own signed CREATEs, as a direct answer of those routes
// does, before the command stores and signs it.
import { canonicalize, contentHash, createFixedPriceAgreementSigningPlan } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_LIMITS, DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { resumeRequired } from './explicit-resume.mjs';
import { DELEGATED_COMMAND_REFUSALS, withSignedCreateTexts } from './seller-delegated-command.mjs';
import { SELLER_DERIVED_REQUEST_HEADER_MAX_LENGTH } from './seller-delegated-commands.mjs';
import { SellerTransportError } from './seller-transport-auth.mjs';

// The command answer wraps the Base answer as the canonical `{"request":<request>,"result":{"answer":<answer>}}`: 33 bytes of fixed
// text plus the request, which the derived request header (base64url, at most SELLER_DERIVED_REQUEST_HEADER_MAX_LENGTH characters)
// carries, so the request is at most three quarters of that length.
const ANSWER_WRAP_RESERVE = Math.floor(SELLER_DERIVED_REQUEST_HEADER_MAX_LENGTH * 3 / 4) + 33;
// The largest decorated answer, in canonical bytes with its signed CREATEs as text, whose wrapped command answer stays within the
// response limit.
const DECORATED_ANSWER_MAX_BYTES = DACS_SELLER_HTTP_LIMITS.maxResponseBodyBytes - ANSWER_WRAP_RESERVE;
const SIGNED_CREATE_UNAVAILABLE = 'signed_create_unavailable';

// The draft a first proposal carries, derived as its signing plan derives it; refuses peer_proposal_invalid (422) as the wire does.
function proposedDraft(payload) {
  try { return createFixedPriceAgreementSigningPlan(payload?.proposal?.plan?.draft).draft; } catch (cause) {
    throw new SellerTransportError('peer_proposal_invalid', 422, { cause });
  }
}
// A row's handler: the Base route, run once.
const runBase = ({ run }) => run();

/**
 * The five effect command rows of a delegated host, over the host's `agent` (its `transportAgreementOf`) and
 * `publicSignedCreates`, the host's signed CREATE callback `(jobId, answer, path)` or null when the host publishes none. Returns
 * the frozen rows `{ proposal, commitment, payment, bundleRequest, countersignature }` createDelegatedCommand's `rows` takes, each
 * `{ path, rebuild, handler }`:
 * - `rebuild` resolves with the payload as the Base body and the hash of the Agreement the agent retains for the job, or null when
 *   it retains none; the proposal's names the draft it carries when nothing is retained, and refuses peer_proposal_invalid (422)
 *   for a draft the signing plan refuses;
 * - `handler` runs the Base route once.
 * `commitment` and `payment` also have `afterEffect`, which adds the job's signed CREATEs to a 200 answer through
 * `publicSignedCreates`. The answer stays as the Base wrote it when there is no callback, the callback adds nothing, or the
 * decorated answer would make the command answer too large to send. A callback that throws refuses signed_create_unavailable (503).
 * The payment's `afterEffect` asks `agent.retainedPaymentCreate(jobId)` only for the job's own retained payment claim, and then
 * answers the closed 503 `{ error: 'seller_stopped', message, cause: 'explicit_resume_required' }` with the retained resume scope.
 */
export function createEffectCommandRows({ agent, publicSignedCreates }) {
  const retainedHash = (jobId) => { const retained = agent.transportAgreementOf(jobId); return retained === null ? null : contentHash(retained); };
  const asSent = async ({ jobId, payload }) => ({ wireBody: payload, agreementHash: retainedHash(jobId) });
  const proposed = async ({ jobId, payload }) => ({ wireBody: payload, agreementHash: retainedHash(jobId) ?? contentHash(proposedDraft(payload)) });
  // The answer of `path` with the job's signed CREATE added; it is what the command stores and signs.
  const pointAnswer = (path) => async ({ jobId }, outcome) => {
    if (publicSignedCreates === null || outcome.status !== 200) return outcome;
    const answer = JSON.parse(outcome.text);
    let decorated;
    try { decorated = await publicSignedCreates(jobId, answer, path); } catch (cause) {
      throw new SellerTransportError(SIGNED_CREATE_UNAVAILABLE, DELEGATED_COMMAND_REFUSALS[SIGNED_CREATE_UNAVAILABLE].status, { cause });
    }
    if (decorated === answer || Buffer.byteLength(canonicalize(withSignedCreateTexts(decorated))) > DECORATED_ANSWER_MAX_BYTES) return outcome;
    return { status: outcome.status, text: JSON.stringify(decorated) };
  };
  const row = (path, rebuild, extra = {}) => Object.freeze({ path, rebuild, handler: runBase, ...extra });
  const { proposals, commitments, payments, bundleRequest, bundleCountersignature } = DACS_SELLER_HTTP_PATHS;
  // A command for the job's own retained payment claim answers the closed seller_stopped refusal with cause explicit_resume_required
  // and the retained resume scope; another claim's answer is stored and replayed as the Base route wrote it.
  const paymentAnswer = async (hookCtx, outcome) => {
    const resumeScope = agent.retainsPaymentClaim(hookCtx.jobId, hookCtx.payload) ? await agent.retainedPaymentCreate(hookCtx.jobId) : null;
    if (resumeScope === null) return pointAnswer(payments)(hookCtx, outcome);
    const { code, message, cause } = resumeRequired();
    return { status: 503, text: JSON.stringify({ error: code, message, cause }), resumeScope };
  };
  return Object.freeze({
    proposal: row(proposals, proposed),
    commitment: row(commitments, asSent, { afterEffect: pointAnswer(commitments) }),
    payment: row(payments, asSent, { afterEffect: paymentAnswer }),
    bundleRequest: row(bundleRequest, asSent),
    countersignature: row(bundleCountersignature, asSent),
  });
}
