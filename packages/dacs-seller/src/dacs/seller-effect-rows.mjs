// The command rows of a delegated seller host that reach the Base effect routes: the proposal, the commitment, the payment, the
// two bundle routes and, on a host that commits on signature, the signature commitment. Each forwards the buyer's payload to its Base route as sent, and names the Agreement hash the seller's internal
// request carries: the Agreement the agent retains for the job, or, for a first proposal, the draft the proposal carries. A
// commitment or payment answer of status 200 offers the buyer the seller's own signed CREATEs, as a direct answer of those routes
// does, before the command stores and signs it.
import { canonicalize, contentHash, createFixedPriceAgreementSigningPlan } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_LIMITS, DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { signedProjectionOfText } from './commit-on-signature.mjs';
import { resumeRequired } from './explicit-resume.mjs';
import { DELEGATED_COMMAND_REFUSALS, withSignedCreateTexts } from './seller-delegated-command.mjs';
import { isPendingPaymentAnswer } from './seller-agent.mjs';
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
 * The effect command rows of a delegated host, over the host's `agent` (its `transportAgreementOf`) and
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
 * The payment's `afterEffect` answers a command for the job's own retained payment claim, while `agent.paymentWithheldNeverInvoked(jobId)`
 * reports a Deliverable CREATE withheld before any broadcast, with 503 `{ error: 'seller_stopped', message,
 * cause: 'explicit_resume_required' }` and the retained resume scope, for the answers a withheld CREATE produces: the route's own
 * refusal or uncertain answer, a 200 whose payment is not final, or the wire's replay refusal of a stored pending request. Any other
 * Base answer, including the live-attempt refusal seller_effect_pending (503), is kept as it is.
 * With `commitOnSignature` true there is a sixth row, `commitmentSignature`, for the commitment signature route, with no
 * `afterEffect`. Its payload carries the buyer's signed CREATE only as `signedProjectionText`, which the row forwards as text so the
 * command's canonical bytes never reorder the CREATE's keys; its `rebuild` refuses bad_request (400) for a payload with a
 * `signedProjection` member or a text that does not parse to a plain object. Throws a TypeError unless `commitOnSignature` is a boolean.
 */
export function createEffectCommandRows({ agent, publicSignedCreates, commitOnSignature = false }) {
  if (typeof commitOnSignature !== 'boolean') throw new TypeError('commitOnSignature must be boolean');
  const retainedHash = (jobId) => { const retained = agent.transportAgreementOf(jobId); return retained === null ? null : contentHash(retained); };
  const asSent = async ({ jobId, payload }) => ({ wireBody: payload, agreementHash: retainedHash(jobId) });
  const signatureSent = async (hookCtx) => {
    if (Object.hasOwn(hookCtx.payload, 'signedProjection') || signedProjectionOfText(hookCtx.payload.signedProjectionText) === undefined) throw new SellerTransportError('bad_request', 400);
    return asSent(hookCtx);
  };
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
  const { proposals, commitments, commitmentSignature, payments, bundleRequest, bundleCountersignature } = DACS_SELLER_HTTP_PATHS;
  // True for the answers the Base route gives when the journal's withheld CREATE stopped the payment: its own signed 503 seller_stopped
  // with cause explicit_resume_required, the uncertain answer another assembly classifies it as, a 200 whose payment is not final, or
  // the wire's replay refusal of a stored pending request, which is the suspension again while the CREATE was never sent.
  const withheldCreate = (outcome) => {
    if (outcome.status !== 200 && outcome.status !== 409 && outcome.status !== 503) return false;
    try { const answer = JSON.parse(outcome.text); return outcome.status === 200 ? isPendingPaymentAnswer(answer)
      : outcome.status === 409 ? answer?.error === 'peer_request_replayed'
      : answer?.error === 'operation_uncertain' || (answer?.error === 'seller_stopped' && answer?.cause === 'explicit_resume_required'); } catch { return false; }
  };
  // The job's own retained claim answers the closed seller_stopped refusal while its Deliverable CREATE is withheld and never
  // broadcast, with the retained resume scope; any other Base answer, including seller_effect_pending and another claim's, stays as it is.
  const paymentAnswer = async (hookCtx, outcome) => {
    if (!withheldCreate(outcome) || agent.paymentWithheldNeverInvoked?.(hookCtx.jobId) !== true
        || !agent.retainsPaymentClaim(hookCtx.jobId, hookCtx.payload)) return pointAnswer(payments)(hookCtx, outcome);
    const resumeScope = await agent.retainedPaymentCreate(hookCtx.jobId);
    const { code, message, cause } = resumeRequired();
    return { status: 503, text: JSON.stringify({ error: code, message, cause }), resumeScope };
  };
  return Object.freeze({
    proposal: row(proposals, proposed),
    commitment: row(commitments, asSent, { afterEffect: pointAnswer(commitments) }),
    payment: row(payments, asSent, { afterEffect: paymentAnswer }),
    bundleRequest: row(bundleRequest, asSent),
    countersignature: row(bundleCountersignature, asSent),
    ...(commitOnSignature ? { commitmentSignature: row(commitmentSignature, signatureSent) } : {}),
  });
}
