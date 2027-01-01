// The two-sided part of the buy driver's buyer: the values a private build brings for its own network, and the joining of both
// directions' checks to the driver's one buyer. Only `composeTestnetBuyer` with `twoSided` loads this file; an ordinary purchase
// never does. The release values come from the build alone, never from an option, a file, a message or the node.
import { RELEASE_BLOCKS } from '@kynesyslabs/dacs/evidence';
import { activeRig, networkIdentityRecord } from '@kynesyslabs/dacs/rig';
import { createAgeSettingStore, transferClaimsKey, TWO_SIDED_PURCHASE_SCHEMA } from '@kynesyslabs/dacs-client';
import { createDemosChainReader } from '../../packages/dacs-client/src/dacs/chain.mjs';
import { createOwnListStore } from '../../packages/dacs-client/src/host/own-list-store.mjs';
import { composeBuyerTwoSided } from '../../packages/dacs-client/src/host/two-sided-composition.mjs';
import { createRecordWriteApproval } from './approval.mjs';

// How long one start holds the recipe snapshot of its order after its last use. Each use renews it. A new start within this time
// is refused with `registry_unknown` before it signs anything, so it is short: long enough for one saved snapshot, no longer.
export const REGISTRY_LEASE_MS = 5_000;
const FEE_READS = ['getTransactionFees', 'getAddressBalance', 'getAddressNonce'];
const refusal = (code, message) => Object.assign(new Error(message), { code });

/**
 * privateBuyerRelease({ clockUncertaintyMs, maxFutureSkewMs, vetFeeCeilingOs, releases }) returns the buyer's two-sided values
 * for the active private network profile, taken from this build's release table. Throws Error `private_network_required`
 * without an active profile, and `two_sided_release_missing` when the build names no complete release for that genesis.
 */
export function privateBuyerRelease({ clockUncertaintyMs, maxFutureSkewMs, vetFeeCeilingOs, releases = RELEASE_BLOCKS }) {
  const rig = activeRig();
  if (!rig) throw refusal('private_network_required', 'a two-sided run needs an active private network profile');
  return buyerRelease({ releases, clockUncertaintyMs, maxFutureSkewMs, vetFeeCeilingOs });
}

// Only the selected network's build record can supply the check and its measured limits.
export function buyerRelease({ releases = RELEASE_BLOCKS, clockUncertaintyMs, maxFutureSkewMs, vetFeeCeilingOs }) {
  const genesisHash = activeRig()?.chain.genesisHash ?? networkIdentityRecord().chainIdentity;
  const found = releases.filter(block => block.genesisHash === genesisHash);
  const [release] = found;
  const maxEncodedWriteBytes = release?.maxEncodedWriteBytes !== undefined ? release.maxEncodedWriteBytes : release?.policy?.maxEncodedWriteBytes;
  if (found.length !== 1 || !release.signing || !release.recipes || release.finalResultFrom === undefined || !release.approvedPolicyDigest
    || !Number.isSafeInteger(maxEncodedWriteBytes) || maxEncodedWriteBytes <= 0) {
    throw refusal('two_sided_release_missing', activeRig() ? 'this build holds no complete two-sided release for the private network' : 'this build holds no complete two-sided release for the selected network');
  }
  return Object.freeze({ recipes: release.recipes, signing: release.signing, finalResultFrom: release.finalResultFrom,
    evidenceChain: Object.freeze({ genesisHash: release.genesisHash }), leaseMs: REGISTRY_LEASE_MS,
    clockUncertaintyMs: clockUncertaintyMs ?? release.clockUncertaintyMs ?? release.policy?.maxClockError,
    maxFutureSkewMs: maxFutureSkewMs ?? release.maxFutureSkewMs ?? release.policy?.maxFutureSkewMs,
    ...(release.paymentInclusionMarginMs !== undefined && { paymentInclusionMarginMs: release.paymentInclusionMarginMs }),
    vetFeeCeilingOs, maxEncodedWriteBytes });
}

/**
 * buyerRelease for a normal start of the command. No option of that start can supply a measured limit, so a release that lacks
 * one is not complete. The refusal also says what the start did.
 */
export function startRelease(options) {
  try {
    const release = buyerRelease(options), { clockUncertaintyMs, maxFutureSkewMs, paymentInclusionMarginMs: margin } = release;
    if (![clockUncertaintyMs, maxFutureSkewMs, margin].every(ms => Number.isSafeInteger(ms) && ms >= 0) || margin < 1 || margin >= 420_000) {
      throw refusal('two_sided_release_missing', 'this build holds no measured time limits in the two-sided release for the selected network');
    }
    return release;
  } catch (error) { error.message += '. This start requested and paid nothing.'; throw error; }
}

// The public reader leaves identity links out. Take them from the full reader and keep the pinned fee reads.
function identityChain(options, feeChain) {
  const members = Object.getOwnPropertyDescriptors(createDemosChainReader(options));
  for (const name of FEE_READS) members[name] = { value: feeChain[name], enumerable: true };
  return Object.freeze(Object.defineProperties({}, members));
}

/** Adds the column and the tables the two-sided service needs to a purchase database this run may write. */
export function prepareTwoSidedStore(db) {
  if (!db.prepare('PRAGMA table_info(operations)').all().some(({ name }) => name === 'vet_operation_id')) {
    db.exec('ALTER TABLE operations ADD COLUMN vet_operation_id TEXT');
  }
  db.exec(TWO_SIDED_PURCHASE_SCHEMA);
}

/**
 * joinTwoSidedBuyer(input) composes both directions' checks over the buyer the driver has already opened. Returns
 * `{ twoSidedVet, purchaseChecks, ownList, start(), stop() }`; `start()` begins the block catch-up once the protocol exists.
 * The buyer's own check record is written only through `createRecordWriteApproval`, so the person approves its exact content.
 */
export async function joinTwoSidedBuyer({ release, approval, session, owner, listingChain, chainOptions, ...input }) {
  const { db, accountId, binding, walletAgreement, now } = input;
  const { obtainPaidWritePermit, walletFactoryForVet } = createRecordWriteApproval({ approval, session, owner, binding, now });
  const controller = new AbortController();
  const selected = await composeBuyerTwoSided({ ...input, ...release, networkName: 'testnet', chain: identityChain(chainOptions, listingChain),
    claimsKey: (address) => transferClaimsKey(walletAgreement.sourceCapability.pins, address), currentProfile: binding.profile,
    credentialAges: createAgeSettingStore({ db, accountId }).read, signal: controller.signal,
    walletAgreement: { ...walletAgreement, obtainPaidWritePermit }, walletFactoryForVet });
  let catchUp = null;
  return Object.freeze({ twoSidedVet: selected.twoSidedVet, purchaseChecks: selected.purchaseChecks, ownList: createOwnListStore({ db, accountId }),
    start() { catchUp ??= selected.startCatchUp(); },
    async stop() {
      let first;
      try { controller.abort(); } catch (error) { first ??= error; }
      try { catchUp?.stop(); } catch (error) { first ??= error; }
      try { await selected.close(); } catch (error) { first ??= error; }
      if (first) throw first;
    } });
}
