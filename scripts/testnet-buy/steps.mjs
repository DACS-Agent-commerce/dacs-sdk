// The testnet buy driver's passive readback: one bounded `verifyDeal` then `status` read of the retained purchase through
// a passive-only purchase service, mapped to the result record's closed readback rows. A stored status alone never
// reports a payment as verified, and a verified row covers the reported payment only.
import { classifyStepError } from './limits.mjs';

/** READBACK_DEADLINE_MS bounds one whole readback: 5 minutes, or less when the run's token window ends sooner. */
export const READBACK_DEADLINE_MS = 300_000;

/**
 * READBACK_PASSIVE_METHODS names every function member of the client's passive-only purchase service. readbackPurchase
 * refuses a service with any other function member, so a service that can write or pay is never read back through.
 */
export const READBACK_PASSIVE_METHODS = Object.freeze(['status', 'portalOperation', 'portalEvidence', 'verifyDeal', 'planRunning', 'nativePaymentLaneRead', 'verifyDealPassive']);

const DEADLINE_CAUSE = 'readback_deadline';
const DEADLINE = Symbol('readback deadline');
const REFUSED_OBSERVATIONS = new Set(['failed', 'invalid']);

const sourceCode = (code) => (typeof code === 'string' ? { code } : {});

// The verify-deal row for the passive service's diagnostic answer: only an included observation, with the source not
// reporting failure and the saved terms matching, verifies; a failed or invalid one or a terms mismatch refuses.
function verificationResult(answer) {
  const verification = answer?.verification;
  if (verification?.outcome !== 'readback_only' || verification.authority !== 'unqualified_host') return { result: 'unknown' };
  const observation = verification.observation;
  if (observation === null || typeof observation !== 'object') return { result: 'unknown' };
  const codes = sourceCode(observation.code);
  if (REFUSED_OBSERVATIONS.has(observation.status)) return { result: 'refused', ...codes };
  if (observation.status !== 'included' || observation.sourceDisposition === 'failed') return { result: 'unknown', ...codes };
  if (verification.termsMatch === true) return { result: 'verified', code: 'payment_only' };
  return { result: verification.termsMatch === false ? 'refused' : 'unknown', ...codes };
}

const storedStatusResult = () => ({ result: 'unknown', code: 'stored_status_only' });

// A read that threw: the service's own not_found is the authenticated refusal of the retained tuple; anything else
// leaves the outcome unknown, with its codes kept.
function errorResult(error) {
  if (error?.name === 'AbortError') return { result: 'incomplete', causeCode: DEADLINE_CAUSE };
  if (error?.code === 'not_found') return { result: 'refused', code: 'not_found' };
  const { code, causeCode } = classifyStepError(error);
  return { result: 'unknown', ...sourceCode(code), ...(causeCode === undefined ? {} : { causeCode }) };
}

function assertPassiveService(service) {
  const extra = Object.keys(service).filter((name) => typeof service[name] === 'function' && !READBACK_PASSIVE_METHODS.includes(name));
  if (extra.length > 0) throw Object.assign(new Error(`readback needs a passive-only service; this one also has ${extra.join(', ')}`), { code: 'readback_service_active' });
}

/**
 * readbackPurchase({ service, accountId, operationId, token, clock, tokenWindowEnd }) reads the retained purchase once
 * through a passive-only `service`: `verifyDeal` with the tuple, then `status`. Resolves the two result-record rows
 * `{ read: 'verify-deal' | 'status', result: 'verified' | 'refused' | 'unknown' | 'incomplete', code?, causeCode? }`.
 * Both reads share one deadline on the monotonic `clock` `{ now, setTimer, clearTimer }`: READBACK_DEADLINE_MS, or the
 * optional `tokenWindowEnd` (a `clock.now()` value) when earlier; a read not started or not answered before it is
 * `incomplete` with cause `readback_deadline`, and none starts at or after the end. Rejects Error
 * `readback_service_active`, before any read, for a service with a function member outside READBACK_PASSIVE_METHODS.
 */
export async function readbackPurchase({ service, accountId, operationId, token, clock, tokenWindowEnd = Infinity }) {
  assertPassiveService(service);
  const startedAt = clock.now(), end = Math.min(startedAt + READBACK_DEADLINE_MS, tokenWindowEnd);
  const controller = new AbortController();
  let expire;
  const expired = new Promise((resolve) => { expire = resolve; });
  // The deadline settles before the abort, so a read that rejects on the abort still counts as not answered in time.
  const timer = end > startedAt ? clock.setTimer(() => { expire(DEADLINE); controller.abort(); }, end - startedAt) : undefined;
  const readOnce = async (read, call, resultOf) => {
    if (controller.signal.aborted || clock.now() >= end) return { read, result: 'incomplete', causeCode: DEADLINE_CAUSE };
    try {
      const answer = await Promise.race([Promise.resolve().then(call), expired]);
      return { read, ...(answer === DEADLINE ? { result: 'incomplete', causeCode: DEADLINE_CAUSE } : resultOf(answer)) };
    } catch (error) {
      return { read, ...errorResult(error) };
    }
  };
  try {
    return [
      await readOnce('verify-deal', () => service.verifyDeal({ accountId, operationId, token, signal: controller.signal }), verificationResult),
      await readOnce('status', () => service.status(accountId, operationId, token), storedStatusResult),
    ];
  } finally {
    if (timer !== undefined) clock.clearTimer(timer);
  }
}
