// The refusal codes that settle the command. A missing prerequisite or a temporary hold leaves it open.
import { canonicalize } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS as PATHS, wireRequestHash } from '@kynesyslabs/dacs/wire';
import { commitmentReplay } from './commitment-replay.mjs';
import { PAYMENT_SUSPENSION } from './payment-suspension.mjs';

const FINAL = new Map([
  [400, new Set(['bad_request', 'bad_json'])],
  [401, new Set(['peer_request_mismatch', 'peer_signature_invalid', 'peer_delegation_invalid', 'peer_delegation_signature_invalid'])],
  [409, new Set([
    'peer_agreement_mismatch', 'peer_agreement_party_mismatch', 'peer_body_invalid', 'peer_context_mismatch',
    'peer_delegation_agreement_mismatch', 'peer_delegation_mismatch', 'peer_delegation_deadline', 'peer_job_conflict',
    'peer_job_invalid', 'peer_job_mismatch', 'peer_listing_mismatch', 'peer_operation_mismatch', 'peer_payment_mismatch',
    'peer_proposal_mismatch', 'context_challenge_consumed', 'context_challenge_expired',
    'context_challenge_failed', 'context_challenge_mismatch', 'context_direct_expired', 'context_scope_invalid',
    'buyer_bundle_unauthenticated', 'session_context_nonce_changed', 'seller_job_bound', 'seller_mismatch', 'job_taken',
    'agreement_deadline_passed', 'seller_native_evidence_conflict', 'native_evidence_selector_invalid',
    'native_evidence_required', 'explicit_resume_mismatch', 'explicit_resume_used', 'unsupported_inline_delivery',
  ])],
  [413, new Set(['body_too_large'])],
  [422, new Set([
    'peer_proposal_invalid', 'signature_agreement_invalid', 'agreement_substituted',
    'buyer_bundle_invalid', 'buyer_bundle_unauthenticated', 'self_dealing', 'job_invalid', 'buyer_mismatch',
    'bundle_invalid', 'payment_tx_hash_invalid',
  ])],
]);

// Bind each checked refusal to the live check of one answer and the hash of its opened request.
const proofs = new WeakMap();
export function wireRefusalCheck(request, status, text, check) {
  const replay = commitmentReplay.take(request, status, text);
  if (replay) {
    const live = () => { const current = check(); replay(); return current; };
    proofs.set(live, { text, requestHash: wireRequestHash(request), path: PATHS.commitments });
    return live;
  }
  if (request.path === PATHS.payments && status === 409 && JSON.parse(text)?.result?.answer?.error === 'payment_already_recorded') {
    proofs.set(check, { text, requestHash: wireRequestHash(request), path: PATHS.payments });
  }
  return check;
}

function finalRefusal({ path, status, requestHash }, text, code, live) {
  if (status === 409 && (code === 'payment_already_recorded' || code === 'peer_request_replayed')) {
    const checked = proofs.get(live);
    return path === (code === 'payment_already_recorded' ? PATHS.payments : PATHS.commitments)
      && checked?.path === path && checked.text === text && checked.requestHash === requestHash;
  }
  if (status === 409 && (code === 'context_job_closed' || code === 'context_session_terminal')) return path !== PATHS.payments;
  return FINAL.get(status)?.has(code) === true;
}

// The wire hash covers the Base request. The command ID, generation, context scope and command body hash are checked
// for form here. The signed response covers their exact bytes and the buyer compares them to its saved command.
export function matchesCommandAnswer(payload, body, request, answer) {
  const { requestId, generation, contextScopeHash, bodyHash, wireBodyHash, expiresAt, agreementHash } = request;
  if (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(requestId) || !Number.isSafeInteger(generation) || generation < 0
    || ![contextScopeHash, bodyHash].every((hash) => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash))) return false;
  const { method, path, jobId, buyer, seller, listingPin, nonce, profile } = payload;
  // Before binding, the proposal and state request sign the plan, and the two context requests sign their respective scopes.
  if (agreementHash !== payload.agreementHash && !(agreementHash === null && (path === PATHS.proposals || path === PATHS.state
    || path === PATHS.context || (path === PATHS.contextChallenge && payload.agreementHash === contextScopeHash)))) return false;
  const common = { method, path, jobId, buyer, seller, listingPin, nonce, expiresAt };
  if (wireRequestHash({ ...common, agreementHash: payload.agreementHash, version: '1', kind: 'request', bodyHash: wireBodyHash, profile }) !== payload.requestHash) return false;
  return body === canonicalize({ request: { ...common, agreementHash, route: path, requestId, bodyHash, wireBodyHash, generation, contextScopeHash },
    result: { answer } });
}

export function matchesCommandRefusal(payload, body, { request, result }, live) {
  if (payload.status === 503 && payload.path === PATHS.payments) return matchesCommandAnswer(payload, body, request, PAYMENT_SUSPENSION);
  const { error, message } = result?.answer ?? {};
  return typeof message === 'string' && message.length > 0 && finalRefusal(payload, body, error, live)
    && matchesCommandAnswer(payload, body, request, { error, message });
}
