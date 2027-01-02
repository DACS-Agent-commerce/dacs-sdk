import { isCanonicalJobId, sha256Hex } from '@kynesyslabs/dacs';
import { matchesRange, rangeEndAllowed } from './seller-range-scope.mjs';
import { SELLER_RFQ_CHALLENGE_SCOPE_KEYS, sellerContextScopeHash } from './seller-transport-auth.mjs';

/** True when a range's challenge scope has exactly its own fields and names the same seller, Listing, job and buyer as `scope`. */
export function rangeChallengeFits(range, scope, challenge) {
  return challenge !== null && typeof challenge === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(challenge))
    && Object.keys(challenge).length === SELLER_RFQ_CHALLENGE_SCOPE_KEYS.length && SELLER_RFQ_CHALLENGE_SCOPE_KEYS.every((key) => Object.hasOwn(challenge, key))
    && matchesRange(range, scope) && matchesRange(range, challenge)
    && isCanonicalJobId(challenge.jobId) && scope.jobId === challenge.jobId && scope.buyer === challenge.buyer && scope.agreementHash === null;
}

/**
 * Prepares `sql` over the session rows of a store. With a range it checks the frozen begin and every later copy before an answer is
 * staged or replayed; without one a row is returned as it is read. `storedJson` and `rowInvalid` are the store's own reader and refusal.
 */
export const scopedRowReader = ({ storedJson, rowInvalid }) => function scopedRows(internals, sql) {
  const statement = internals.db.prepare(sql);
  return { get(...args) {
    const row = statement.get(...args);
    if (internals.range && row && (row.scope !== null || row.outcome !== 'refusal')) {
      const challenge = storedJson(row.challengeScope), scope = storedJson(row.scope);
      if (!rangeChallengeFits(internals.range, scope, challenge) || !rangeEndAllowed(internals.range, scope.expiresAt, row.reserved_at)
        || challenge.jobId !== row.jobId || challenge.seller !== row.seller
        || challenge.buyer !== row.buyer || sellerContextScopeHash(challenge) !== scope.contextScopeHash
        || sha256Hex(row.scope) !== row.scopeHash || scope.expiresAt !== row.scope_expires_at) rowInvalid();
    }
    return row;
  } };
};
