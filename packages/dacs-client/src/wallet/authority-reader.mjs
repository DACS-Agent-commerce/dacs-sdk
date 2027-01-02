// The client's production TP-1 authority reader. It reads only: the chain through the session's authority seam, and
// local evidence (the Listing registry, saved purchases and enrollment as needed) on every call. It takes no
// connection fence, journal lock or signer, and it keeps no state between calls.
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { canonicalize } from '@kynesyslabs/dacs';
import { DACS_SELLER_DISCOVERY_FORMAT, isKnownProfile, TESTNET_PROFILE_TP1, TP1_BASE_REVISION, TP1_PROFILE_ID, TP1_PROFILE_REVISION } from '@kynesyslabs/dacs/wire';
import { createDemosNetworkBinder, NetworkBindingError } from '../dacs/network-binding.mjs';
import { AUTHORITY_READ_DEADLINE_MS } from '../public-admission.mjs';
import { purchasePeers } from './purchase-peers.mjs';
import { activeRig } from '../util/network-selection.mjs';
import { DEVNET_NODE2_BLOCK_LAYOUT, DEVNET_NODE2_BLOCK_ZERO_ERROR_ENVELOPE, sourceBlockReader, TP1_REVIEWED_BLOCK_TWO_HASH } from './devnet-native-transport.mjs';

const PROVENANCE_PREFIX = 'dacs-client-authority:';
// A node that answers another chain, disagrees with itself or is not the reviewed endpoint cannot be authenticated.
const UNAUTHENTICATED_CODES = ['identity_mismatch', 'conflicting_identity', 'transport_mismatch'];
const REQUIRED_MEMBERS = {
  authority: ['authorityRpc', 'context', 'connectionGeneration'],
  listings: ['isRegistered'],
  purchases: ['findByJobId'],
  participantImplementations: ['entriesFor'],
};

// Where a reader notes the claim it answers for, while `claimAnsweredDuring` runs.
const claimNotes = new AsyncLocalStorage();

/** Runs `work` and resolves the claim the client's reader answered for in it: null for a reader of no wallet, undefined when none answered or its claim is not known yet. Rejects as `work` does. */
export async function claimAnsweredDuring(work) {
  const note = { claim: undefined };
  await claimNotes.run(note, work);
  return note.claim;
}

function noteClaim(claim) {
  const note = claimNotes.getStore();
  if (!note) return;
  try { note.claim = claim(); } catch { /* the session's wallet is not open yet, so its claim stays unknown */ }
}

function requireInputs({ identityRecord, claim, ...sources } = {}) {
  for (const [name, members] of Object.entries(REQUIRED_MEMBERS)) {
    for (const member of members) if (typeof sources[name]?.[member] !== 'function') throw new TypeError(`${name}.${member} is required`);
  }
  if (['network', 'chainIdentity', 'pinVersion'].some(member => typeof identityRecord?.[member] !== 'string')) throw new TypeError('identityRecord is required');
  if (typeof claim !== 'function') throw new TypeError('claim is required as a function');
}

// The actor's own profile, built from the record and the wire's constants as `bindTp1Profile` builds `binding.profile`.
const ownProfile = record => ({ id: TP1_PROFILE_ID, revision: TP1_PROFILE_REVISION, base: TP1_BASE_REVISION, chainIdentity: record.chainIdentity, pinVersion: record.pinVersion,
  ...(TP1_PROFILE_REVISION === 'TP-1' ? {} : { recordWrites: TESTNET_PROFILE_TP1.recordWrites }) });

// The chain identity this connection answers with, or undefined when the connection cannot be authenticated.
// Any other failure (timeout, refusal, transport) is thrown with its original cause.
async function observeChainIdentity(authority, record) {
  const { endpoint, transportAuthority } = authority.context();
  const expected = { network: record.network, chainIdentity: record.chainIdentity, pinVersion: record.pinVersion, endpoint, transportAuthority };
  const documentation = record.provenance?.documentation;
  const fallback = typeof documentation === 'string' ? { blockZeroUnavailable: 'literal-error', documentation } : null;
  const now = () => Date.now();
  // The observation's own reads stop when it ends, so a read that outlives the observation's deadline is cancelled.
  const observation = new AbortController();
  // The node's replies are read under the native transport's reviewed Node2 policy: its four-field block-zero error,
  // its block-one layout and the reviewed block-two hash.
  const reader = sourceBlockReader({ chainIdentity: record.chainIdentity, reviewedReads: {}, fallback, blockZeroErrorEnvelope: DEVNET_NODE2_BLOCK_ZERO_ERROR_ENVELOPE,
    blockOneLayout: DEVNET_NODE2_BLOCK_LAYOUT, reviewedBlockTwoHash: activeRig()?.blockTwoHash ?? TP1_REVIEWED_BLOCK_TWO_HASH, strictEnvelope: false,
    signal: observation.signal, context: async () => authority.context(), post: (body, _headers, { signal }) => authority.authorityRpc(body, { signal }), now });
  try {
    return (await createDemosNetworkBinder({ expected, fallback, now, timeoutMs: AUTHORITY_READ_DEADLINE_MS, reader }).bind()).chainIdentity;
  } catch (error) {
    if (error instanceof NetworkBindingError && UNAUTHENTICATED_CODES.includes(error.code)) return undefined;
    throw error;
  } finally {
    observation.abort();
  }
}

/**
 * Returns the client's `Tp1AuthorityReader` for `bindTp1Profile` and every later wire check. All inputs are required:
 * - `authority`: the session's stage-one capability, `authorityRpc(body, {signal})`, `context()` and `connectionGeneration()`;
 * - `identityRecord`: the SDK-approved identity record;
 * - `claim()`: the session wallet's current claim, read synchronously;
 * - `listings.isRegistered(seller)`: true for a seller whose Listing this composition chain-verified and registered;
 * - `purchases.findByJobId(jobId)`: returns the saved purchase row for that job synchronously, or `null`. A row counts for participant
 *   lookup only when `terms.buyer.wallet` is the wallet of `claim()` and its seller is the one its Listing at
 *   `state.protocol.listing` names. Its current `status` decides whether that seller still needs an enrollment, and the buyer's signing
 *   check reads it too. For the seller, a row without one counts as open;
 * - `participantImplementations.entriesFor(claim)`: the independently approved enrollment for a claim, as entries
 *   `{claim, profile, modules, evidence, revoked}`.
 * The reader needs no completed binding. Its answer is the connection decision with the participants asked for, in order:
 * the wallet's own claim with its own profile, and a counterparty only when local evidence relates it to the scope (a registered
 * Listing for discovery, the seller of the wallet's own purchase row for a job). For an open payment or verified settlement,
 * the saved seller uses this build's profile and modules. The wire checks the peer's signed profile against it.
 * Unpaid two-sided jobs require the saved seller profile and matching admission. Discovery in a two-sided build uses this build's profile for
 * the registered seller. Discovery in an ordinary build and remaining jobs require one current enrollment. A job
 * with no saved purchase of this wallet's, or whose purchase's Listing names no seller, answers no participants, the wallet's own claim
 * included. Anything else answers with no participants, which the wire refuses as a participant mismatch. A connection that cannot be authenticated
 * (another chain, a conflicting identity, another endpoint) answers nothing. A transport failure rejects with its original error.
 * Throws TypeError at construction when an input is missing.
 */
export function createAuthorityReader(inputs) {
  requireInputs(inputs);
  const { authority, identityRecord, claim, listings, purchases, participantImplementations } = inputs;
  const builtIn = claim => ({ claim, profile: ownProfile(identityRecord), modules: { ...TESTNET_PROFILE_TP1.tuple } });

  // The counterparty claims local evidence relates to this scope for the wallet `own`, or null when it relates none.
  // A saved purchase belongs to the buyer wallet in its terms; another buyer's row relates nobody to this wallet.
  async function relatedPeers({ sessionId, participants }, own) {
    if (sessionId === DACS_SELLER_DISCOVERY_FORMAT) {
      const registered = await Promise.all(participants.map(seller => listings.isRegistered(seller)));
      // The node attests only ordinary profiles. The seller signed its discovery document, and the wire compares the profile in it with this one.
      return registered.every(Boolean) ? { claims: participants, useOwnProfile: TP1_PROFILE_REVISION !== 'TP-1' } : null;
    }
    return purchasePeers(await purchases.findByJobId(sessionId), sessionId, own);
  }

  // The one current, unrevoked enrollment for a claim, as `{claim, profile, modules}`; else null.
  async function enrolledImplementation(peer) {
    const entries = await participantImplementations.entriesFor(peer);
    if (!Array.isArray(entries) || entries.length !== 1) return null;
    const [entry] = entries;
    if (entry?.claim !== peer || entry.revoked !== false || typeof entry.evidence !== 'string' || entry.evidence === '' || !entry.profile || !entry.modules) return null;
    return { claim: peer, profile: entry.profile, modules: entry.modules };
  }

  async function participantsFor(scope) {
    if (scope.sessionId === null) return [];
    const own = claim();
    const related = await relatedPeers(scope, own);
    // A job that is not this wallet's answers no participants, the wallet's own claim included.
    if (related === null && scope.sessionId !== DACS_SELLER_DISCOVERY_FORMAT) return [];
    const entries = await Promise.all(scope.participants.map(asked => {
      if (asked === own) return builtIn(own);
      if (!related?.claims.includes(asked)) return null;
      if (related.sellerProfile) {
        const current = { ...ownProfile(identityRecord), modules: TESTNET_PROFILE_TP1.tuple };
        if (!isKnownProfile(related.sellerProfile, current) || related.sellerProfile.pinVersion !== identityRecord.pinVersion) return null;
        const { modules, ...profile } = related.sellerProfile;
        return { claim: asked, profile, modules };
      }
      return related.useOwnProfile ? builtIn(asked) : enrolledImplementation(asked);
    }));
    return entries.includes(null) ? [] : entries;
  }

  return async function readAuthority(scope) {
    noteClaim(claim);
    const { endpoint, transportAuthority, connectionId } = authority.context();
    const chainIdentity = await observeChainIdentity(authority, identityRecord);
    if (chainIdentity === undefined) return undefined;
    const provenance = PROVENANCE_PREFIX + createHash('sha256').update(canonicalize({ transportAuthority, connectionId, connectionGeneration: authority.connectionGeneration() })).digest('hex');
    return { local: { endpoint, transportAuthority, connectionId }, chainIdentity, provenance, sessionId: scope.sessionId, participants: await participantsFor(scope) };
  };
}
