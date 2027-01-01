// The buyer's side of a real two-sided order, for the worlds that seed a prepared purchase. The own list, the terms and the saved admission
// of the seller come from the product's own steps. A test that uses it selects the private profile first (test/wire/privateProfile.mjs).
import assert from 'node:assert/strict';
import { buyerPolicyDigest, createTwoSidedVet, joinTwoSidedVet } from '../../src/dacs/two-sided-vet.mjs';
import { createOwnListStore } from '../../src/host/own-list-store.mjs';
import { createPurchaseOperations } from '../../src/host/purchase-ops.mjs';
import { composePurchaseChecks } from '../../src/host/purchase-checks.mjs';

const unused = (name) => () => assert.fail('TEST the check has no ' + name + ' before the identity presentation');

/**
 * `seller` is the party the buyer's own list names and `profile` the profile both sides run. Returns:
 * - `orders(options)`: the product's own order store, whose transitions the check joins;
 * - `join({ db, store, ops, journal, claimsKey, chain })`: `{ twoSidedVet, purchaseChecks }` for one open store, as a two-sided host gives them;
 * - `prepare(parts, listing)`: puts the seller on the own list and asks the check for new terms, as the preparation of a purchase does.
 *   It resolves to `(jobId) => ({ terms, state })`, the members a two-sided order adds to `terms.protocol` and to its saved protocol state.
 */
export function twoSidedBuyer({ accountId, seller, profile, now }) {
  const join = ({ db, store, ops, journal, claimsKey, chain }) => {
    const { twoSidedPorts, purchaseChecks } = composePurchaseChecks({ db, store, ops, journal, claimsKey, now, accountId, chain, currentProfile: profile,
      finalResultFrom: 'not-active', credentialAges: () => undefined, networkName: 'testnet' });
    const twoSidedVet = createTwoSidedVet({ ...twoSidedPorts, clock: () => ({ now: now(), uncertainty: 0 }), registry: unused('registry'), write: unused('write'),
      signatures: { verify: unused('signature'), resolvePublicKey: unused('signature') }, replies: unused('reply'), records: { fetch: unused('record') } });
    return { twoSidedVet, purchaseChecks };
  };
  const prepare = async (parts, listing) => {
    createOwnListStore({ db: parts.db, accountId }).add(seller, now());
    const joined = joinTwoSidedVet(join(parts).twoSidedVet, { ...parts, transaction: parts.store.transaction, binding: { profile }, now, freeEndedPlans: () => [] });
    await joined.usePaymentClock(now);
    const { terms, forJob } = await joined.prepareTerms(accountId, seller, listing);
    assert.equal(terms.partyCheck, 'two-sided');
    assert.equal(terms.policyDigest, buyerPolicyDigest(profile));
    return (jobId) => ({ terms: structuredClone(terms), state: { ...forJob(jobId), session: 'vet-pending' } });
  };
  return { join, prepare, orders: (options) => createPurchaseOperations({ ...options, now }) };
}
