import {
  assertPositiveAmount, baseUnits, canonicalize, contentHash, isCanonicalJobId,
} from '@kynesyslabs/dacs';
import { agreementTerms } from '../purchase-protocol.mjs';
import { isHex64 } from '../seller-saved-request.mjs';

export const SELLER_B_MARGIN_MS = 1_800_000;
export const SELLER_CUTOFF_MS = 1_260_000;
export const LAST_SIGN_MARGIN_MS = 30_000;

const DEM_DECIMALS = 9;
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const validTime = value => Number.isSafeInteger(value) && value >= 0;
const positiveInt = value => Number.isSafeInteger(value) && value >= 1;
const same = (left, right) => { try { return canonicalize(left) === canonicalize(right); } catch { return false; } };
const refuse = code => ({ ok: false, code });
const success = value => ({ ok: true, value });

export function proposalArrivalOf(row, record) {
  const proposalId = record?.agreementProposal?.packet?.packetId;
  const arrival = record?.agreementProposal?.arrivedAt ?? (proposalId ? row?.arrivals?.[proposalId] : null);
  return validTime(arrival) ? arrival : null;
}

/**
 * The saved talk state that bars complete and the purchase, or null. The store never saves closedAt on a talk
 * with a contradiction, held abort or stop, so on a closed talk these came later and are evidence only.
 * An ending or a lifecycle failure shows no such order and always bars. The seller's own Stop is read apart.
 */
export function talkBlocker(row, record) {
  if (row.terminalCause !== undefined) return row.terminalCause;
  if (row.contradiction || record.failure) return 'channel-failure';
  if (validTime(row.closedAt)) return null;
  if ((row.contradictions ?? []).length > 0) return 'channel-failure';
  if (row.heldAbort) return 'aborted';
  if (row.stopped) return 'stopped';
  return row.closedAt == null ? 'not_closed' : 'invalid';
}

/**
 * Require durable closedAt after a verified finalized Agreement, inside the proposal wait and B,
 * with nothing in the saved talk that bars it. Never infers closure from updatedAt.
 */
export function hasRequiredPublishState(row, record) {
  if (!row || !record || record.agreement?.finalized === undefined) return refuse('missing');
  const blocker = talkBlocker(row, record);
  if (blocker) return refuse(blocker);
  if (!validTime(row.closedAt) || !validTime(row.B) || row.closedAt > row.B) return refuse('invalid');
  const T = record.session?.timeoutMs;
  const arrival = proposalArrivalOf(row, record);
  if (!validTime(T) || arrival === null) return refuse('indeterminate');
  const limit = arrival + T;
  if (!validTime(limit) || row.closedAt < arrival || row.closedAt > Math.min(row.B, limit)) {
    return refuse(row.B < limit ? 'late' : 'timeout');
  }
  return success(row.closedAt);
}

/**
 * Enforce the seller's strict range deadline checks against the Agreement's deadline
 * and verify generatedAt stayed inside F = B - T - 30 s.
 */
export function checkSellerEnds(agreement, ends, B, timeoutMs) {
  const generatedAt = agreement?.generatedAt;
  const deadline = agreement?.terms?.deadline;
  if (!validTime(generatedAt) || !validTime(deadline) || !validTime(B) || !validTime(timeoutMs)) {
    return refuse('agreement');
  }
  if (!validTime(B + SELLER_B_MARGIN_MS) || ends?.session !== B + SELLER_B_MARGIN_MS) {
    return refuse('changed');
  }
  if (B < timeoutMs + LAST_SIGN_MARGIN_MS || generatedAt > B - timeoutMs - LAST_SIGN_MARGIN_MS) {
    return refuse('late');
  }
  for (const key of ['session', 'delegation', 'command']) {
    if (!validTime(ends?.[key]) || ends[key] >= deadline) return refuse('agreement');
  }
  return success(true);
}

/**
 * Build the seller agent session record created on retention after closedAt.
 * Leaves session.agreement and session.agreementHash unset.
 */
export function buildSessionRecord(jobId, buyerBundle, buyerBundleHash, railPin) {
  if (!isCanonicalJobId(jobId) || !buyerBundle || typeof buyerBundle !== 'object' || !isHex64(buyerBundleHash)) {
    return null;
  }
  return {
    jobId,
    buyerBundle: structuredClone(buyerBundle),
    buyerBundleHash,
    proposal: null,
    stage: 'proposed',
    ...(railPin !== undefined ? { railPin: structuredClone(railPin) } : {}),
  };
}

/**
 * Validate the single live delegated capability row returned by readCapabilityJob({ jobId, lease }).
 */
export function validateCapabilityRow(row, jobId, expectedAgreementHash) {
  if (!row || typeof row !== 'object') return refuse('missing');
  if (row.jobId !== jobId || !isHex64(row.capabilityDigest) || !positiveInt(row.generation)) {
    return refuse('changed');
  }
  if (!validTime(row.expiresAt) || !validTime(row.delegationExpiresAt)
      || row.expiresAt !== row.delegationExpiresAt) return refuse('invalid');
  if (row.agreementHash !== null && row.agreementHash !== expectedAgreementHash) return refuse('changed');
  return success(row);
}

/**
 * Verify the result of bindDelegatedAgreement({ jobId, capabilityDigest, agreementHash, expectedGeneration, lease }).
 */
export function validateBoundResult(bound, agreementHash, generation) {
  if (!bound || typeof bound !== 'object') return refuse('store');
  if (bound.agreementHash !== agreementHash || bound.generation !== generation) return refuse('changed');
  return success(bound);
}

/**
 * Derive the single adoption save payload from a verified Agreement.
 * Sets agreementHash, DEM price with decimal amountOs, payee, deadline, termsHash and valuesDigest.
 * Never sets session.agreement (reserved for commitment finalization).
 */
export function buildAdoptedSessionPatch({ agreement, agreementHash, valuesDigest }) {
  if (!agreement || !isHex64(agreementHash) || !isHex64(valuesDigest)) return refuse('invalid');
  if (contentHash({ ...agreement }) !== agreementHash) return refuse('agreement');
  const rawAmount = agreement.terms?.price?.amount;
  if (agreement.terms?.price?.currency !== 'DEM' || typeof rawAmount !== 'string') return refuse('agreement');
  let os;
  try {
    if (assertPositiveAmount(rawAmount) !== rawAmount) return refuse('agreement');
    os = baseUnits(rawAmount, DEM_DECIMALS);
    if (BigInt(os) > MAX_SAFE) return refuse('agreement');
  } catch {
    return refuse('agreement');
  }
  let terms;
  try {
    terms = agreementTerms(agreement);
  } catch {
    return refuse('agreement');
  }
  if (terms.price.amountOs !== os || !validTime(terms.deadline) || typeof terms.payee !== 'string' || !terms.payee) {
    return refuse('agreement');
  }
  return success({
    agreementHash,
    price: terms.price,
    payee: terms.payee,
    deadline: terms.deadline,
    termsHash: contentHash(terms),
    valuesDigest,
  });
}

/**
 * Check that a seller purchase pointer matches { operationId: jobId, jobId, agreementHash }.
 */
export function matchesPointer(pointer, jobId, agreementHash) {
  return Boolean(pointer && pointer.operationId === jobId && pointer.jobId === jobId
    && pointer.agreementHash === agreementHash && isHex64(agreementHash));
}

/**
 * Authenticate the first matching POST /dacs/v1/commitments request shape:
 * body is { jobId } alone, with matching bound hash, session, generation and original scope.
 */
export function validateCommitmentRequest(request, jobId, expected) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) return refuse('invalid');
  if (request.authenticated !== true) return refuse('denied');
  const body = request.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return refuse('invalid');
  const keys = Object.keys(body);
  if (keys.length !== 1 || keys[0] !== 'jobId' || body.jobId !== jobId) return refuse('invalid');
  if (!isHex64(request.agreementHash) || !isHex64(expected?.boundHash)
      || request.agreementHash !== expected.boundHash) return refuse('commitment');
  if (typeof request.sessionId !== 'string' || !request.sessionId || request.sessionId !== expected?.sessionId) {
    return refuse('changed');
  }
  if (!positiveInt(request.generation) || request.generation !== expected?.generation) return refuse('changed');
  if (!isHex64(request.contextScopeHash) || request.contextScopeHash !== expected?.contextScopeHash) {
    return refuse('changed');
  }
  if (expected?.scope !== undefined && (request.scope === undefined || !same(request.scope, expected.scope))) {
    return refuse('changed');
  }
  if (request.scope !== undefined && expected?.scope === undefined) {
    return refuse('changed');
  }
  if (!validTime(request.admittedAt)) return refuse('missing');
  return success(request);
}

/**
 * Check seller adoption cutoff B + 21 min for both arrival and save time.
 */
export function classifyCommitCutoff(admittedAt, nowMs, B) {
  if (!validTime(admittedAt) || !validTime(nowMs) || !validTime(B)) return refuse('runtime');
  const through = B + SELLER_CUTOFF_MS;
  if (!validTime(through)) return refuse('invalid');
  if (admittedAt > through || nowMs > through) return refuse('late');
  return success({ through });
}
