import { authenticateInCodeRecipeSnapshot, canonicalize, ed25519Verify, publicKeyFromRaw } from '@kynesyslabs/dacs';
import { RELEASE_BLOCKS, startFor } from '@kynesyslabs/dacs/evidence';
import { approvedPolicy, onePolicy } from '@kynesyslabs/dacs/ingress/v1';
import { networkIdentityRecord } from '@kynesyslabs/dacs/rig';
import { TwoSidedStartError } from './two-sided-start-error.mjs';

// With the wider pool, the check of every 720th block also needs the peer lists of the three refresh blocks before it.
const REFRESH_STEP = 720, REFRESH_DEPTH = 3;
const height = n => Number.isSafeInteger(n) && n >= 0;
const hash = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);

function missing(part, code) {
  throw new TwoSidedStartError(part, code, `two-sided seller release missing or invalid: ${part}`);
}
function refuse(part, code, sentence) { throw new TwoSidedStartError(part, code, sentence); }

// The release supplies the signing rules and approved digest alongside the
// checkpoint consumed by startFor and trustFrom. Never take them from the RPC.
export function sellerNetworkRelease(genesisHash) {
  const genesis = typeof genesisHash === 'string' ? genesisHash.toLowerCase() : null;
  const record = RELEASE_BLOCKS.find(entry => typeof entry.genesisHash === 'string' && entry.genesisHash.toLowerCase() === genesis);
  if (!record) missing('network', 'two_sided_release_missing');
  const { signing, approvedPolicyDigest } = record;
  if (!height(signing?.shardSize) || !signing.shardSize) missing('shardSize', 'two_sided_shard_size_missing');
  if (typeof signing.commitLock !== 'boolean') missing('commitLock', 'two_sided_commit_lock_missing');
  if (signing.widePoolFrom !== null && !height(signing.widePoolFrom)) missing('widePoolFrom', 'two_sided_wide_pool_from_missing');
  if (!height(record.height) || !hash(record.hash)) missing('startBlock', 'two_sided_start_block_missing');
  if (!hash(approvedPolicyDigest)) missing('approvedPolicyDigest', 'two_sided_policy_digest_missing');
  if (record.finalResultFrom !== 'not-active' && !height(record.finalResultFrom)) missing('finalResultFrom', 'two_sided_final_result_missing');
  return record;
}

/** Refuses a build whose published Listing asks for other checks than its seller program makes. */
export function assertOneVetMode(program, listing) {
  if (program !== listing) refuse('vetMode', 'two_sided_vet_modes_differ',
    'The seller program and its Listing are built for different checks, so KIT_TP1_VET_MODE and LISTING_VET_MODE must be set to the same mode.');
}

// startFor drops a list that does not fit the start block, so only a list the block walk will use is counted here.
function assertRefreshBlocks(record) {
  const { signing } = record;
  if (signing.widePoolFrom === null) return;
  const last = record.height - record.height % REFRESH_STEP;
  const firstWide = Math.max(last + REFRESH_STEP, Math.ceil(signing.widePoolFrom / REFRESH_STEP) * REFRESH_STEP);
  // The walk itself reads the refresh blocks above the start block.
  let needed = 0;
  for (let i = 1; i <= REFRESH_DEPTH; i++) if (firstWide - i * REFRESH_STEP <= last) needed++;
  const known = startFor({ genesisHash: record.genesisHash }, signing, null).refreshBlocks?.length ?? 0;
  if (known < needed) refuse('refreshBlocks', 'two_sided_refresh_blocks_missing',
    'The release record needs refreshBlocks that fit its start block, because this network uses the wider validator pool.');
}

function assertApproved({ policy, approvedPolicyDigest }) {
  const own = onePolicy(policy === undefined ? [] : [policy]);
  if (!own.ok) refuse('policy', 'two_sided_policy_missing', 'The release record has no policy record that fits this version of the seller.');
  if (own.value.digest !== approvedPolicyDigest) refuse('approvedPolicyDigest', 'two_sided_policy_digest_differs',
    'The approved policy digest in the release record is not the digest of its policy record.');
  if (!approvedPolicy(own.value).ok) refuse('approvedPolicyDigest', 'two_sided_policy_not_approved',
    'The policy digest in the release record is not in the list of approved policy digests, or its policy record is not complete.');
}

/** The release record of this network, refused unless its policy is approved. Every part of the seller that works with the record takes it here. */
export function approvedSellerRelease(genesisHash) {
  const record = sellerNetworkRelease(genesisHash);
  assertApproved(record);
  return record;
}

// The record behind the approved digest must hold the values this seller really uses.
function assertPolicy(record, clock) {
  assertApproved(record);
  const { policy, signing, finalResultFrom } = record;
  const differs = (part) => refuse(part, 'two_sided_policy_value_differs', `The approved policy and this seller have different values for ${part}.`);
  if (canonicalize(policy.signing) !== canonicalize(signing)) differs('signing');
  if (policy.finalResultFrom !== finalResultFrom) differs('finalResultFrom');
  if (clock === undefined) return;
  // The approved clock error is a limit. A machine with a smaller measured error keeps to it.
  if (!(clock.clockUncertaintyMs <= policy.maxClockError)) refuse('clockUncertaintyMs', 'two_sided_policy_value_differs',
    'The setting clockUncertaintyMs is larger than the clock error in the approved policy.');
  if (clock.maxFutureSkewMs !== policy.maxFutureSkewMs) differs('maxFutureSkewMs');
}

async function assertRecipes({ recipes }) {
  if (!recipes) refuse('recipes', 'two_sided_recipes_missing', 'The release record has no signed recipe list, and without it every two-sided order fails.');
  try {
    await authenticateInCodeRecipeSnapshot({ list: recipes.list, signerKey: recipes.signerKey,
      verify: (bytes, signature, key) => ed25519Verify(bytes, signature, publicKeyFromRaw(key)) });
  } catch { refuse('recipes', 'two_sided_recipes_invalid', 'The recipe list in the release record is not validly signed by the key beside it.'); }
}

/**
 * Checks, before a two-sided seller opens anything, that the release record of this network is complete and fits the values in use.
 * `clock` holds seller.json's `{ clockUncertaintyMs, maxFutureSkewMs }`; a host started without seller.json leaves it out.
 * Rejects with a TwoSidedStartError that names the `part`.
 */
export async function assertTwoSidedStart(clock) {
  const record = sellerNetworkRelease(networkIdentityRecord().chainIdentity);
  assertRefreshBlocks(record);
  assertPolicy(record, clock);
  await assertRecipes(record);
}
