// What the wire context route runs for an accepted admission whose earlier attempt ended without an outcome: read what the provider
// retained, finish from it, or write only the Vets that are still missing.
import { SellerTransportError } from './seller-transport-auth.mjs';

const VET_WRITES = 2;
const PARTY_VET_NON_PASS = 'party_vet_non_pass';

/**
 * The work of a recovery attempt for the retained context `body`, as the function `(options) => answer` that `createContextAttempt` runs.
 * It reads the retained Vet records first with `provider.recoverBuyer`: a present answer or an authenticated Vet non-pass is returned for the
 * route to complete. Next, when the options carry the request's explicit resume (`admitResume`, with the route's `expectedAgreementHash`)
 * and the provider has `resumeWithheldVet`, that resume sends a withheld Vet CREATE once and `provider.resolveBuyer` then finishes from
 * it; a resume that answers null goes on with its proof unused, and a read that failed (a withheld Vet has no record to read back)
 * then throws its own error. Otherwise `provider.resumableBuyer` must prove that one or two writes are
 * missing and nothing else is unresolved;
 * only then `provider.resolveBuyer` runs, under the attempt's own write authority, and writes what is missing. Any other result, an unknown
 * or possibly dispatched write included, throws SellerTransportError `operation_uncertain` (503) with cause `context_recovery_held`, and a
 * failed read throws its own error: the attempt stays open and nothing is written.
 * With `keptStart: true` in the options, a start whose Vet CREATE may have left goes on: `resumableBuyer` is told so and may answer
 * `{ writes: 0, kept }`. `kept: 'landed'` proves both records anchored, so `provider.resolveBuyer` finishes from them and writes nothing;
 * `kept: 'refused'` proves that a CREATE can never land, and the error thrown then carries `vetWriteRefused: true`.
 */
export function resumeContext(provider, body, { twoSided = false } = {}) {
  return async ({ admitResume = null, expectedAgreementHash, keptStart = false, ...options }) => {
    const resumable = admitResume !== null && typeof provider.resumeWithheldVet === 'function';
    let recovered, readFailure = null;
    // A withheld Vet has no record to read back yet: with a resume to try, the read's failure waits for the resume's answer.
    try { recovered = await provider.recoverBuyer(structuredClone(body), options); } catch (error) { if (!resumable) throw error; readFailure = error; }
    if (recovered?.disposition === 'present' || recovered?.code === PARTY_VET_NON_PASS) return recovered;
    if (resumable && await provider.resumeWithheldVet(structuredClone(body), { ...options, admitResume, expectedAgreementHash }) !== null) return provider.resolveBuyer(structuredClone(body), options);
    if (readFailure !== null) throw readFailure;
    const cut = await provider.resumableBuyer(structuredClone(body), keptStart ? { ...options, keptStart } : options);
    const held = () => new SellerTransportError('operation_uncertain', 503, { cause: 'context_recovery_held' });
    if (keptStart && cut?.kept === 'refused') throw Object.assign(held(), { vetWriteRefused: true });
    if (twoSided && cut?.again === true) return provider.resolveBuyer(structuredClone(body), options);
    const landed = keptStart && cut?.kept === 'landed';
    if (!landed && (!Number.isSafeInteger(cut?.writes) || cut.writes < 1 || cut.writes > VET_WRITES)) throw held();
    return provider.resolveBuyer(structuredClone(body), options);
  };
}
