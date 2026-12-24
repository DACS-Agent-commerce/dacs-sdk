// What a Demos transaction signature covers. While the node reports its
// signatureDomain fork inactive, the sender signs the UTF-8 transaction hash.
// Once it is active, the sender signs `demos-tx:v1:<chainId>:<hash>`, with the
// node's chain id in decimal. The node reports both in getNetworkInfo; an
// answer that does not say whether the fork is active gives no usable domain.
// A selected network profile never supplies the form: under one, an answer or a
// domain that differs from the profile is refused.
import { verifyDemosSignature } from '../signatures.mjs';
import { activeRig, matchesRigDomain } from '../util/network-selection.mjs';

const SIGNATURE_DOMAIN_TAG = 'demos-tx:v1';
const TRANSACTION_HASH = /^[0-9a-f]{64}$/;
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const height = (v) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const fromNetworkInfo = new WeakSet();
const activationHeights = new WeakMap();

/** Number of blocks after a nonzero activationHeight in which a pool-queued bare-hash transaction remains undecided. */
export const SIGNATURE_DOMAIN_POOL_GRACE_BLOCKS = 50;

/** The domain that accepts only the bare transaction hash, matching an inactive signature-domain fork. */
export const BARE_HASH_DOMAIN = Object.freeze({ activated: false, chainId: null });
fromNetworkInfo.add(BARE_HASH_DOMAIN);

function malformed(message) {
  return Object.assign(new Error(`the node's getNetworkInfo answer ${message}`), { code: 'signature_domain_malformed' });
}

/**
 * Parses a node's `getNetworkInfo` reply into a frozen signature domain.
 * Both `forks.osDenomination.activated` and `forks.signatureDomain.activated`
 * must be booleans. An inactive fork selects the bare hash without requiring
 * `chainId`; an active fork requires `chainId` to be a safe nonnegative integer.
 * Throws an Error with code `signature_domain_malformed` for any other reply,
 * and under a selected network profile for a reply that differs from it.
 */
export function signatureDomainFromNetworkInfo(info) {
  if (!isObject(info) || !isObject(info.forks) || !isObject(info.forks.osDenomination) || typeof info.forks.osDenomination.activated !== 'boolean') {
    throw malformed('does not report a boolean osDenomination fork flag');
  }
  const fork = info.forks.signatureDomain;
  if (!isObject(fork) || typeof fork.activated !== 'boolean') {
    throw malformed('does not report a boolean signatureDomain fork flag');
  }
  if (!matchesRigDomain(info)) throw malformed('does not match the signature domain of the selected profile');
  if (!fork.activated) {
    const domain = Object.freeze({ activated: false, chainId: null });
    fromNetworkInfo.add(domain);
    return domain;
  }
  if (!height(info.chainId)) {
    throw malformed('reports an active signatureDomain fork without a safe nonnegative integer chainId');
  }
  const domain = Object.freeze({ activated: true, chainId: info.chainId });
  fromNetworkInfo.add(domain);
  if (height(fork.activationHeight)) activationHeights.set(domain, fork.activationHeight);
  return domain;
}

/**
 * Creates an in-memory latch enforcing that once a transport or session has
 * observed an active signature domain for a chain, it never reverts to the bare
 * hash or switches to a different chain id while it lives.
 */
export function createSignatureDomainLatch() {
  let seenActive = null;
  return Object.freeze({
    observe(info) {
      const next = signatureDomainFromNetworkInfo(info);
      if (seenActive !== null && (!next.activated || next.chainId !== seenActive.chainId)) {
        throw malformed('cannot revert from an active signatureDomain or change chainId');
      }
      if (next.activated) seenActive = next;
      return next;
    },
    current: () => seenActive,
  });
}

/** True when both domains were produced from a node reply and select the same signature form. */
export function sameSignatureDomain(left, right) {
  return fromNetworkInfo.has(left) && fromNetworkInfo.has(right) && left.activated === right.activated && left.chainId === right.chainId;
}

/**
 * Serializes a verified signature domain into the plain frozen shape saved alongside signed bytes.
 * Throws `signature_domain_malformed` when `domain` was not produced from a verified source.
 */
export function savedSignatureDomain(domain) {
  if (!fromNetworkInfo.has(domain)) throw malformed('cannot serialize an unverified signature domain');
  return domain.activated ? Object.freeze({ activated: true, chainId: domain.chainId }) : Object.freeze({ activated: false, chainId: null });
}

/**
 * Restores a signature domain from a saved record's field. An omitted field (`undefined`) maps to
 * `BARE_HASH_DOMAIN`; any malformed value throws `signature_domain_malformed`.
 */
export function signatureDomainFromSavedRecord(saved) {
  if (saved === undefined) return BARE_HASH_DOMAIN;
  if (!isObject(saved) || Object.keys(saved).sort().join() !== 'activated,chainId' || typeof saved.activated !== 'boolean') {
    throw malformed('carries a malformed saved signature domain');
  }
  if (!saved.activated) {
    if (saved.chainId !== null) throw malformed('carries a chainId on an inactive saved signature domain');
    return BARE_HASH_DOMAIN;
  }
  if (!height(saved.chainId)) throw malformed('carries an invalid chainId on an active saved signature domain');
  const domain = Object.freeze({ activated: true, chainId: saved.chainId });
  fromNetworkInfo.add(domain);
  return domain;
}

/** True when `domain` is verified and either inactive or carries a safe nonnegative activation height. */
export function hasSignatureDomainActivationHeight(domain) {
  return fromNetworkInfo.has(domain) && (!domain.activated || height(activationHeights.get(domain)));
}

/**
 * True when `domain` is an active verified domain with a positive `activationHeight` and `blockNumber`
 * falls within `[activationHeight, activationHeight + SIGNATURE_DOMAIN_POOL_GRACE_BLOCKS]`.
 * Never true under a selected network profile, where only the chain-bound form counts.
 */
export function inSignatureDomainPoolGrace(domain, blockNumber) {
  if (activeRig() || !fromNetworkInfo.has(domain) || !domain.activated || !height(blockNumber)) return false;
  const activationHeight = activationHeights.get(domain);
  return height(activationHeight) && activationHeight > 0 && blockNumber >= activationHeight && blockNumber <= activationHeight + SIGNATURE_DOMAIN_POOL_GRACE_BLOCKS;
}

// Under a selected profile only its own active domain counts, and no block below its activation height. A domain from a
// saved record carries no activation height of its own.
function allowedByProfile(domain, blockNumber) {
  const rig = activeRig();
  if (!rig) return true;
  const { signatureChainId, signatureDomainActivationHeight } = rig;
  return domain.activated && domain.chainId === signatureChainId
    && (activationHeights.get(domain) ?? signatureDomainActivationHeight) === signatureDomainActivationHeight
    && (blockNumber === undefined || blockNumber >= signatureDomainActivationHeight);
}

/**
 * Returns the exact message a transaction signature over `hash` covers under
 * `domain` (and optional `blockNumber` for a block-included transaction), or
 * null if `domain` was not produced from a node reply or saved record, `hash`
 * is not 64 lowercase hex digits, or `blockNumber` is invalid or cannot be
 * judged because an active domain has no `activationHeight`. Under a selected
 * network profile also null for a domain or a block that the profile excludes.
 */
export function transactionSignatureMessage(domain, hash, blockNumber) {
  if (!fromNetworkInfo.has(domain) || typeof hash !== 'string' || !TRANSACTION_HASH.test(hash)) return null;
  if (blockNumber !== undefined && !height(blockNumber)) return null;
  if (!allowedByProfile(domain, blockNumber)) return null;
  if (!domain.activated) return hash;
  if (blockNumber !== undefined) {
    const activationHeight = activationHeights.get(domain);
    if (activationHeight === undefined) return null;
    if (blockNumber < activationHeight) return hash;
  }
  return `${SIGNATURE_DOMAIN_TAG}:${domain.chainId}:${hash}`;
}

/**
 * Verifies an Ed25519 transaction signature by `address` over the one message
 * `domain` allows for `hash` (at optional `blockNumber`). Never accepts both
 * bare and chain-bound forms; never throws.
 */
export function verifyTransactionSignature({ address, hash, signature, domain, blockNumber }) {
  const message = transactionSignatureMessage(domain, hash, blockNumber);
  return message !== null && verifyDemosSignature({ address, message, signature });
}

/** Throws TypeError when `options` supplies a caller-chosen `signatureChainId`. */
export function assertNoCallerSignatureDomain(options) {
  if (options?.signatureChainId !== undefined) {
    throw new TypeError('signatureChainId is not accepted: the signature domain comes from the node\'s getNetworkInfo reply');
  }
}

/** What a signature in the domain form puts before the transaction hash for the chain id `chainId`. */
export const signatureDomainPrefix = (chainId) => `${SIGNATURE_DOMAIN_TAG}:${chainId}:`;

/**
 * Reads the signature domain of the node behind `nodeCall` (the caller's bounded
 * node reader, called as `nodeCall('getNetworkInfo', {})`) and returns what the
 * signature of a transaction included at block `inclusionHeight` puts before
 * the hash: '' for the bare hash, `demos-tx:v1:<chainId>:` for the domain form.
 *
 * The answer counts only when `forks.osDenomination.activated` and
 * `forks.signatureDomain.activated` are booleans. With the fork reported not
 * active, the form is the bare hash. With the fork active, a transaction
 * included below its `activationHeight` is in the bare hash, and one included
 * at or above it is in the domain form.
 *
 * Returns null for any other answer: no usable `forks.osDenomination`, no
 * `forks.signatureDomain` or one without a boolean `activated`, or an active
 * fork without a safe non-negative integer `chainId` and `activationHeight`.
 * Also null when the fork is active and `inclusionHeight` is not a safe
 * non-negative integer. Errors thrown by `nodeCall` propagate unchanged.
 */
export async function readTransactionSignaturePrefix(nodeCall, inclusionHeight) {
  const info = await nodeCall('getNetworkInfo', {});
  if (!matchesRigDomain(info) || typeof info?.forks?.osDenomination?.activated !== 'boolean') return null;
  const fork = info.forks.signatureDomain;
  if (typeof fork?.activated !== 'boolean') return null;
  if (!fork.activated) return '';
  if (!height(info.chainId) || !height(fork.activationHeight) || !height(inclusionHeight)) return null;
  if (activeRig() && inclusionHeight < fork.activationHeight) return null;
  return inclusionHeight < fork.activationHeight ? '' : signatureDomainPrefix(info.chainId);
}
