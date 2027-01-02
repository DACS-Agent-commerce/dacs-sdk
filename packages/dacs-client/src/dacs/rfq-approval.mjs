import { canonicalize, contentHash, sha256Hex, validateRfqProposal } from '@kynesyslabs/dacs';
import { baseUnits } from '@kynesyslabs/dacs/canonical';
import { agreementChallengeScope, same } from './agreement-context-consumer.mjs';
import { isRange, preparedEnd } from './rfq-window.mjs';

export const approvalDigest = value => sha256Hex(canonicalize(value));
// What neither admission digest covers: the terms (seller, recipient, amount, network, window) and the host's fee limits.
export const valuesDigest = ({ terms, termsHash }, feeLimits) => approvalDigest({ terms, termsHash, feeLimits });

export function rangeApprovalEnd(p, original, current) {
  const { sessionBegin: begin, sessionDelegation, sessionCommandCapability: command } = p;
  const ends = [original, current];
  if (begin || sessionDelegation || command) ends.push(begin?.scope?.expiresAt);
  if (begin?.approvalSnapshot) ends.push(begin.approvalSnapshot.originalDeadline, begin.approvalSnapshot.currentDeadline, begin.approvalSnapshot.expiresAt);
  if (sessionDelegation || command || begin?.approvalSnapshot?.signedRev) ends.push(sessionDelegation?.payload?.expiresAt);
  if (command || p.agreementBinding) ends.push(command?.expiresAt);
  return ends.every(Number.isSafeInteger) ? Math.min(...ends) : -Infinity;
}

function projectionMatches(p, challenge, { agreementHash, price, deadline }) {
  const { jobId, listingPin, buyer, seller, payee, rail } = challenge;
  const { generation, expiresAt } = p.sessionCommandCapability;
  const ends = [p.sessionBegin.scope.expiresAt, p.sessionDelegation.payload.expiresAt, expiresAt];
  const { amount, currency } = price;
  validateRfqProposal({ rfqProposalVersion: '1', price: { amount, currency } }, p.listing.pricing);
  const amountOs = baseUnits(amount, 9);
  return Number.isSafeInteger(generation) && Number.isSafeInteger(deadline) && ends.every(end => Number.isSafeInteger(end) && end < deadline)
    && typeof agreementHash === 'string' && /^[0-9a-f]{64}$/.test(agreementHash)
    && same(p.agreementBinding, { agreementHash, generation })
    && BigInt(amountOs) <= BigInt(Number.MAX_SAFE_INTEGER) && same(price, { amount, currency: 'DEM', amountOs })
    && same(p.agreement, { hash: agreementHash, terms: { jobId, listing: listingPin, buyer, seller, payee,
      paymentPhaseIndex: 2, rail: rail.railId, price, deadline } });
}

// Reconstruct the approved bytes independently of the current priced projection.
export function rangeApprovalMatches(row, saved, feeLimits) {
  try {
    const { terms, termsHash, state: { protocol: p } } = row, { scope, challengeScope } = p.sessionBegin;
    const { agreementHash, price, deadline, ...original } = terms;
    const hash = contentHash(original), priced = Object.hasOwn(terms, 'price');
    if (!isRange(row) || hash !== saved.termsHash || contentHash(terms) !== termsHash
      || (row.status === 'agreement_pending' && saved.approved !== null)
      || valuesDigest({ terms: original, termsHash: hash }, feeLimits) !== saved.valuesDigest
      || saved.purchaseId !== row.id || original.buyer.accountId !== row.accountId
      || saved.originalDeadline !== preparedEnd(p.listing, Date.parse(original.preparedAt))
      || original.approvalExpiresAt !== new Date(saved.originalDeadline).toISOString()
      || row.expiresAt !== new Date(saved.currentDeadline).toISOString() || saved.currentDeadline > saved.originalDeadline
      || saved.currentDeadline !== saved.expiresAt || scope.expiresAt !== saved.expiresAt) return false;
    if (priced || saved.signedRev !== null || p.sessionDelegation?.signature) {
      const { payload, signature } = p.sessionDelegation;
      if (typeof signature !== 'string' || !signature || approvalDigest({ payload, signature }) !== saved.signedRev) return false;
    }
    const challenge = agreementChallengeScope({ operation: { terms: original }, listing: p.listing, buyer: saved.buyer });
    if (!same(challenge, challengeScope) || !same(challenge, p.challengeScope) || scope.agreementHash !== null
      || scope.contextScopeHash !== approvalDigest(challenge) || scope.contextScopeHash !== p.contextScopeHash
      || !['jobId', 'buyer', 'seller', 'listingPin'].every(field => same(scope[field], challenge[field]))) return false;
    if (!priced) return termsHash === hash && !Object.hasOwn(terms, 'agreementHash') && !Object.hasOwn(terms, 'deadline')
      && !['valuesDigest', 'agreement', 'agreementBinding', 'plan', 'planned', 'commitment', 'anchorWrite'].some(field => Object.hasOwn(p, field))
      && row.status === 'agreement_pending';
    return p.valuesDigest === valuesDigest(row, feeLimits) && projectionMatches(p, challenge, { agreementHash, price, deadline });
  } catch {
    return false;
  }
}
