// What a Demos transaction signature covers. While the node reports its
// signatureDomain fork inactive, the sender signs the UTF-8 transaction hash.
// Once it is active, the sender signs `demos-tx:v1:<chainId>:<hash>`, with the
// node's chain id in decimal. The node reports both in getNetworkInfo; an
// answer that does not say whether the fork is active gives no usable domain.
import { verifyDemosSignature } from '../signatures.mjs';

const SIGNATURE_DOMAIN_TAG = 'demos-tx:v1';
const TRANSACTION_HASH = /^[0-9a-f]{64}$/;
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const height = (v) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const fromNetworkInfo = new WeakSet();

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
 * Throws an Error with code `signature_domain_malformed` for any other reply.
 */
export function signatureDomainFromNetworkInfo(info) {
  if (!isObject(info) || !isObject(info.forks) || !isObject(info.forks.osDenomination) || typeof info.forks.osDenomination.activated !== 'boolean') {
    throw malformed('does not report a boolean osDenomination fork flag');
  }
  const fork = info.forks.signatureDomain;
  if (!isObject(fork) || typeof fork.activated !== 'boolean') {
    throw malformed('does not report a boolean signatureDomain fork flag');
  }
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
 * Returns the exact message a transaction signature over `hash` covers under
 * `domain`, or null if `domain` was not produced from a node reply or `hash`
 * is not 64 lowercase hex digits.
 */
export function transactionSignatureMessage(domain, hash) {
  if (!fromNetworkInfo.has(domain) || typeof hash !== 'string' || !TRANSACTION_HASH.test(hash)) return null;
  return domain.activated ? `${SIGNATURE_DOMAIN_TAG}:${domain.chainId}:${hash}` : hash;
}

/**
 * Verifies an Ed25519 transaction signature by `address` over the one message
 * `domain` allows for `hash`. Never accepts both bare and chain-bound forms;
 * never throws.
 */
export function verifyTransactionSignature({ address, hash, signature, domain }) {
  const message = transactionSignatureMessage(domain, hash);
  return message !== null && verifyDemosSignature({ address, message, signature });
}

/** Throws TypeError when `options` supplies a caller-chosen `signatureChainId`. */
export function assertNoCallerSignatureDomain(options) {
  if (options?.signatureChainId !== undefined) {
    throw new TypeError('signatureChainId is not accepted: the signature domain comes from the node\'s getNetworkInfo reply');
  }
}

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
  if (typeof info?.forks?.osDenomination?.activated !== 'boolean') return null;
  const fork = info.forks.signatureDomain;
  if (typeof fork?.activated !== 'boolean') return null;
  if (!fork.activated) return '';
  if (!height(info.chainId) || !height(fork.activationHeight) || !height(inclusionHeight)) return null;
  return inclusionHeight < fork.activationHeight ? '' : `${SIGNATURE_DOMAIN_TAG}:${info.chainId}:`;
}
