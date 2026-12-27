import { isDeepStrictEqual } from 'node:util';
import { canonicalize } from '@kynesyslabs/dacs/canonical';
import { assertNewText } from './combining.mjs';

// Received JSON may use another spelling of the saved text. The SDK's
// canonicalizer uses bounded NFC for long runs and preserves member names.
export function isSavedText(value, saved) {
  if (saved === undefined || saved === null || value === undefined) return false;
  if (isDeepStrictEqual(value, saved)) return true;
  try { return canonicalize(value) === canonicalize(saved); }
  catch { return false; }
}

/** Applies the combining-mark limit to `value`, unless it is the `saved` value. Throws canonical.combining_mark_limit. */
export function assertUnsavedText(value, saved) {
  try { assertNewText(value); } catch (error) { if (!isSavedText(value, saved)) throw error; }
}

/** The Agreement a retained job holds: the anchored one, or the co-signed one of its proposal, or undefined before both have signed. */
export function savedAgreementOf(session) {
  if (session?.agreement !== undefined) return session.agreement;
  const plan = session?.proposal?.plan, buyer = session?.proposal?.buyerContribution, seller = session?.sellerContribution;
  if (!plan?.draft || !Array.isArray(plan.requiredSigners) || !buyer?.signature || !seller?.signature) return undefined;
  const byRole = { buyer: buyer.signature, seller: seller.signature };
  const signatures = plan.requiredSigners.map((signer) => byRole[signer.role]);
  return signatures.some((signature) => !signature) ? undefined : { ...plan.draft, signatures };
}
