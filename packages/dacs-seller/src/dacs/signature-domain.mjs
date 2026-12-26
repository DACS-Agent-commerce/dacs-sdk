// The message a Demos transaction signature covers is decided only by the node's own
// `getNetworkInfo` answer: the bare transaction hash while the node's signature-domain
// fork is inactive, `demos-tx:v1:<chain id>:<hash>` for a transaction included at or
// after the fork's `activationHeight`. A transaction in an earlier block, or one not
// yet included, is judged by that block number alone. An answer that cannot be read
// gives no domain, and no caller can name a chain-bound one. A caller that has no node
// answer names BARE_HASH_DOMAIN itself. A selected network profile never supplies the form:
// under one, an answer or a domain that differs from the profile is refused.
import { activeRig } from '@kynesyslabs/dacs/rig';

const TRANSACTION_HASH = /^[0-9a-f]{64}$/;
const SIGNATURE_DOMAIN_PREFIX = 'demos-tx:v1';
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const safeCount = (value) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
// Only domains read from a node answer, and BARE_HASH_DOMAIN, verify anything.
const readFromNode = new WeakSet();

/** Number of blocks after a nonzero activationHeight in which a pool-queued bare-hash transaction remains undecided. */
export const SIGNATURE_DOMAIN_POOL_GRACE_BLOCKS = 50;

/** The domain that allows only the bare transaction hash, as an inactive signature-domain fork does. */
export const BARE_HASH_DOMAIN = Object.freeze({ chainId: null, activationHeight: null });
readFromNode.add(BARE_HASH_DOMAIN);

function unreadable(message) {
  return Object.assign(new Error(`the node's getNetworkInfo answer ${message}`), { code: 'signature_domain_unreadable' });
}

function malformedSaved(message) {
  return Object.assign(new Error(`the saved signature domain ${message}`), { code: 'signature_domain_malformed' });
}

// True unless the selected profile names another domain, or its domain starts after `blockNumber`. A saved domain has no
// activation height and is compared by its chain id.
function allowedByProfile({ chainId, activationHeight }, blockNumber) {
  const rig = activeRig();
  if (!rig) return true;
  return Object.is(chainId, rig.signatureChainId) && (activationHeight === null || Object.is(activationHeight, rig.signatureDomainActivationHeight))
    && (blockNumber === undefined || blockNumber >= rig.signatureDomainActivationHeight);
}

/**
 * The signature domain a node's `getNetworkInfo` answer selects: a frozen value to
 * give `transactionSignatureMessage`. Requires active OS denomination and a
 * boolean `forks.signatureDomain.activated`. An inactive signature-domain
 * fork selects the bare hash without needing `chainId`. An active fork selects the
 * chain-bound message from its `activationHeight` on, and needs `chainId` and
 * `activationHeight` to be safe nonnegative integers.
 * Throws an error with code `signature_domain_unreadable` for any other answer, and
 * for one that differs from the selected profile.
 */
export function signatureDomainFromNetworkInfo(info) {
  if (!object(info) || !object(info.forks) || !object(info.forks.osDenomination) || info.forks.osDenomination.activated !== true) {
    const cause = Object.assign(new Error('active OS denomination is required'), { code: 'os_denomination_required' });
    throw Object.assign(unreadable('does not report the OS denomination fork as active'), { cause });
  }
  const fork = info.forks.signatureDomain;
  if (!object(fork) || typeof fork.activated !== 'boolean') throw unreadable('has a signature-domain fork without an activated flag');
  let chainId = null, activationHeight = null;
  if (fork.activated === true) {
    if (!safeCount(info.chainId)) throw unreadable('names an active signature-domain fork without a safe nonnegative chain id');
    if (!safeCount(fork.activationHeight)) throw unreadable('names an active signature-domain fork without a safe nonnegative activation height');
    chainId = info.chainId;
    activationHeight = fork.activationHeight;
  }
  const domain = Object.freeze({ chainId, activationHeight });
  if (!allowedByProfile(domain)) throw unreadable('differs from the rig signature domain');
  readFromNode.add(domain);
  return domain;
}

/**
 * Creates an in-memory monotonic latch: once a session has observed an active
 * signature domain, it never returns to bare hash or changes `chainId`.
 * Throws `signature_domain_unreadable` if a later reply regresses or changes chain id.
 */
export function createSignatureDomainLatch() {
  let seenActive = null;
  return Object.freeze({
    observe(info) {
      const domain = signatureDomainFromNetworkInfo(info);
      if (seenActive !== null && (domain.chainId === null || domain.chainId !== seenActive.chainId)) {
        throw unreadable('cannot revert from an active signature-domain fork or change chain id');
      }
      if (domain.chainId !== null) seenActive = domain;
      return domain;
    },
    current: () => seenActive,
  });
}

/** True when both domains were produced from a verified source and select the same signature form. */
export function sameSignatureDomain(left, right) {
  return readFromNode.has(left) && readFromNode.has(right) && left.chainId === right.chainId;
}

/**
 * Serializes a verified signature domain into the plain frozen shape saved alongside signed bytes.
 * Throws `signature_domain_malformed` when `domain` was not produced from a verified source.
 */
export function savedSignatureDomain(domain) {
  if (!readFromNode.has(domain)) throw malformedSaved('is not a verified signature domain');
  return domain.chainId === null ? Object.freeze({ activated: false, chainId: null }) : Object.freeze({ activated: true, chainId: domain.chainId });
}

/**
 * Restores a signature domain from a saved record's field. An omitted field (`undefined`) maps to
 * `BARE_HASH_DOMAIN`; any malformed value throws `signature_domain_malformed`.
 */
export function signatureDomainFromSavedRecord(saved) {
  if (saved === undefined) return BARE_HASH_DOMAIN;
  if (!object(saved) || Object.keys(saved).sort().join() !== 'activated,chainId' || typeof saved.activated !== 'boolean') {
    throw malformedSaved('is malformed');
  }
  if (!saved.activated) {
    if (saved.chainId !== null) throw malformedSaved('carries a chainId while inactive');
    return BARE_HASH_DOMAIN;
  }
  if (!safeCount(saved.chainId)) throw malformedSaved('carries an invalid chainId');
  const domain = Object.freeze({ chainId: saved.chainId, activationHeight: null });
  readFromNode.add(domain);
  return domain;
}

/** True when `domain` is verified and either inactive or carries a safe nonnegative activation height. */
export function hasSignatureDomainActivationHeight(domain) {
  return readFromNode.has(domain) && (domain.chainId === null || safeCount(domain.activationHeight));
}

/**
 * True when `domain` is an active verified domain with a positive `activationHeight` and `blockNumber`
 * falls within `[activationHeight, activationHeight + SIGNATURE_DOMAIN_POOL_GRACE_BLOCKS]`.
 */
export function inSignatureDomainPoolGrace(domain, blockNumber) {
  return readFromNode.has(domain) && domain.chainId !== null && safeCount(domain.activationHeight) && domain.activationHeight > 0
    && safeCount(blockNumber) && blockNumber >= domain.activationHeight && blockNumber <= domain.activationHeight + SIGNATURE_DOMAIN_POOL_GRACE_BLOCKS;
}

/**
 * The exact message a signature over transaction `hash` covers under `domain`, or
 * null when `domain` was not read from a node answer or saved record, `hash` is not
 * 64 lower-case hex digits, or `blockNumber` is given and is not a safe nonnegative
 * integer (or `domain` is active without an `activationHeight`). Under a selected
 * profile it is also null for a domain or a block that differs from the profile.
 * `blockNumber` is the block that includes the transaction: before the fork's
 * activation height the message is the bare hash. Leave it out for a transaction
 * that is not included yet, which will land after the fork's activation.
 */
export function transactionSignatureMessage(domain, hash, blockNumber) {
  if (!readFromNode.has(domain) || typeof hash !== 'string' || !TRANSACTION_HASH.test(hash)) return null;
  if (blockNumber !== undefined && !safeCount(blockNumber)) return null;
  if (!allowedByProfile(domain, blockNumber)) return null;
  if (domain.chainId === null) return hash;
  if (blockNumber !== undefined) {
    if (!safeCount(domain.activationHeight)) return null;
    if (blockNumber < domain.activationHeight) return hash;
  }
  return `${SIGNATURE_DOMAIN_PREFIX}:${domain.chainId}:${hash}`;
}

/** Throws TypeError when `options` names a `signatureChainId`: the node's answer is the only source of the domain. */
export function assertNoCallerSignatureDomain(options) {
  if (options?.signatureChainId !== undefined) throw new TypeError('signatureChainId is not accepted: the signature domain is read from the node\'s getNetworkInfo answer');
}
