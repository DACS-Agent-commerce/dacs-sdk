// A buyer's explicit resume of a withheld seller CREATE. The HTTP prefix only carries the bounded `x-dacs-seller-resume` header;
// the wire verifies and uses up the proof inside the request's owned execution, and only then is it an action the anchor accepts.
// A delegated buyer holds no session key to sign that proof: its payment command names the withheld CREATE with the unsigned
// `x-dacs-explicit-resume-scope` pointer instead, on the command path only.
import { canonicalize } from '@kynesyslabs/dacs';
import { assertNewText } from '../util/combining.mjs';
import { DACS_SELLER_HTTP_LIMITS, DACS_SELLER_HTTP_PATHS as PATHS, DACS_SELLER_RESUME_HEADER, verifyExplicitCreateResume, WireError } from '@kynesyslabs/dacs/wire';
import { refusedBeforeRegister } from '../devnet-demo/retained-resume.mjs';
import { SellerTransportError } from './seller-transport-auth.mjs';

const HEADER_TEXT = /^[A-Za-z0-9_-]+$/;
const REFUSAL_DETAIL_MAX = 240;
const RESUME_REQUIRED = 'explicit_resume_required';
// The artifact kinds each effect route resumes. A buyer never reads the signature route's answer, so its hint names the ordinary route.
// The payments route sends the Deliverable and the delivery SettlementEvidence; the context route sends the seller's and buyer's Vets.
const ROUTE_KINDS = Object.freeze({ [PATHS.commitments]: Object.freeze(['FinalityCommitmentRecord']), [PATHS.commitmentSignature]: Object.freeze(['FinalityCommitmentRecord']),
  [PATHS.payments]: Object.freeze(['Deliverable', 'SettlementEvidence']), [PATHS.context]: Object.freeze(['CompositeVerificationRecord']) });
const KIND_ROUTE = Object.freeze({ FinalityCommitmentRecord: PATHS.commitments, Deliverable: PATHS.payments, SettlementEvidence: PATHS.payments,
  CompositeVerificationRecord: PATHS.context });
const actions = new WeakSet(), answers = new WeakSet();

/** Node `headers`' resume header, or null; throws WireError explicit_resume_invalid (401) unless it is one bounded base64url string. */
export function carryResumeHeader(headers) {
  const value = headers[DACS_SELLER_RESUME_HEADER];
  if (value === undefined) return null;
  if (typeof value !== 'string' || value.length > DACS_SELLER_HTTP_LIMITS.maxHeaderLength || !HEADER_TEXT.test(value)) throw new WireError('explicit_resume_invalid', 401);
  return value;
}

/** The header a delegated buyer's payment command carries to name the withheld CREATE it resumes (carryResumeScope). */
export const EXPLICIT_RESUME_SCOPE_HEADER = 'x-dacs-explicit-resume-scope';
const SCOPE_KEYS = ['hash', 'lane', 'operationId'];
const HASH_TEXT = /^[0-9a-f]{64}$/;
const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
// The scope `{ operationId, lane, hash }` a pointer's text names, or null when it is not exactly that object as canonical JSON.
function scopeOf(text) {
  let scope;
  try { scope = JSON.parse(text); } catch { return null; }
  if (scope === null || typeof scope !== 'object' || Array.isArray(scope) || JSON.stringify(Object.keys(scope).sort()) !== JSON.stringify(SCOPE_KEYS)) return null;
  const { operationId, lane, hash } = scope;
  if (typeof operationId !== 'string' || operationId === '' || typeof lane !== 'string' || lane === '' || typeof hash !== 'string' || !HASH_TEXT.test(hash)) return null;
  // A lone surrogate is valid JSON text but has no canonical form: canonicalize throws for it.
  // Check the combining-mark limit before canonicalize normalizes untrusted header strings.
  try { assertNewText(scope); return canonicalize({ operationId, lane, hash }) === text ? Object.freeze({ operationId, lane, hash }) : null; } catch { return null; }
}
/**
 * Node `headers`' explicit resume scope pointer as the frozen `{ operationId, lane, hash }` it names, or null without one. The value
 * is the unpadded base64url of the scope's canonical UTF-8 JSON, at most the header limit long. Throws SellerTransportError
 * bad_request (400) for any other value. The pointer is no authority: the seller compares it with its own kept CREATE.
 */
export function carryResumeScope(headers) {
  const value = headers[EXPLICIT_RESUME_SCOPE_HEADER];
  if (value === undefined) return null;
  const bytes = typeof value === 'string' && value.length <= DACS_SELLER_HTTP_LIMITS.maxHeaderLength && HEADER_TEXT.test(value) ? Buffer.from(value, 'base64url') : null;
  let text = null;
  try { if (bytes !== null && bytes.toString('base64url') === value) text = STRICT_UTF8.decode(bytes); } catch { /* not UTF-8: refused below */ }
  const scope = text === null ? null : scopeOf(text);
  if (scope === null) throw new SellerTransportError('bad_request', 400);
  return scope;
}

/** Returns `{ admitterFor({ header, request, delegation }) }` over the host's wire context and durable proof `ledger`. Its `admit` is
 * one-use: the first call verifies and claims the proof for the opened request (verifyExplicitCreateResume; a refusal leaves it
 * unused) and resolves the frozen action `{ jobId, path, buyer, agreementHash, requestHash, operationId, lane, hash }` of the
 * verified proof; a later call rejects explicit_resume_used (409). */
export function createExplicitResume({ wire, ledger }) {
  return Object.freeze({
    admitterFor({ header, request, delegation }) {
      let called = false;
      return async () => {
        if (called) throw new WireError('explicit_resume_used', 409);
        called = true;
        const p = await verifyExplicitCreateResume(header, { binding: wire.binding, local: wire.local(), request, delegation, time: wire.now(), ledger });
        const action = Object.freeze({ jobId: p.jobId, path: p.path, buyer: p.buyer, agreementHash: p.agreementHash, requestHash: p.requestHash, operationId: p.operationId, lane: p.lane, hash: p.hash });
        actions.add(action);
        return action;
      };
    },
  });
}

/** True only for an action `admit` resolved, never for a copy. */
export const isResumeAction = (value) => actions.has(value);
/** The artifact kinds a resume on route `path` may send; empty for any other path. */
export const resumeRouteKinds = (path) => ROUTE_KINDS[path] ?? [];
/** The route a withheld CREATE of `artifactKind` is resumed on, or null. */
export const resumeRouteOf = (artifactKind) => KIND_ROUTE[artifactKind] ?? null;

const resumeAnswer = (cause, message) => {
  const answer = new SellerTransportError('seller_stopped', 503, { cause });
  answer.message = message;
  answers.add(answer);
  return answer;
};
/** The answer of a resume that registered nothing: seller_stopped (503) whose cause is the refusal's code (explicit_resume_refused
 * without one) and whose message is `explicit_resume_refused: <code>: <message>`. */
export function refuseResume(cause) {
  const code = typeof cause?.code === 'string' ? cause.code : 'explicit_resume_refused';
  return resumeAnswer(code, `explicit_resume_refused: ${code}: ${String(cause?.message ?? cause).slice(0, REFUSAL_DETAIL_MAX)}`);
}
/** The withheld answer: seller_stopped (503), cause explicit_resume_required. */
export const resumeRequired = () => resumeAnswer(RESUME_REQUIRED, `${RESUME_REQUIRED}: this request's CREATE was withheld before any possible transmission; send`
  + ' an explicit resume once this attempt\'s lease has ended (an earlier one is answered seller_effect_pending and its proof is not used)');
/** True only for an answer refuseResume or resumeRequired made. */
export const isResumeAnswer = (error) => answers.has(error);

/** Asks `check()` (optional) and `currentAuthorization()` (must return true), then `admit()`, then resolves `resume(action)`. A failed
 * check or `admit`, and a `resume` rejection refusedBeforeRegister reports, reject as refuseResume of it; others pass through. */
export async function runExplicitResume({ check, currentAuthorization, admit, resume }) {
  let action;
  try {
    await check?.();
    if (currentAuthorization() !== true) throw Object.assign(new Error('the lane\'s current authorization did not answer true'), { code: 'not-authorized' });
    action = await admit();
  } catch (error) { throw refuseResume(error); }
  try { return await resume(action); } catch (error) { throw refusedBeforeRegister(error) ? refuseResume(error) : error; }
}
