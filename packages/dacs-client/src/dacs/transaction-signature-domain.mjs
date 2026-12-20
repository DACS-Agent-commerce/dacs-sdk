import { activeRig, matchesRigDomain, selectedTransactionMessage } from '../util/network-selection.mjs';
// What a Demos transaction signature covers. While the node reports its
// signatureDomain fork inactive, the sender signs the UTF-8 transaction hash.
// Once it is active, the sender signs `demos-tx:v1:<chainId>:<hash>`, with the
// node's chain id in decimal. The node reports both in getNetworkInfo; an
// answer that does not say whether the fork is active gives no usable domain.
const SIGNATURE_DOMAIN_TAG = 'demos-tx:v1';
const height = (v) => Number.isSafeInteger(v) && v >= 0;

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
  return inclusionHeight < fork.activationHeight ? '' : `${SIGNATURE_DOMAIN_TAG}:${info.chainId}:`;
}

const SIGNATURE_DOMAIN = Buffer.from('demos-tx:v1:');
const CHAIN_ID_FIELD = /^[0-9]+:$/;
const TRANSACTION_HASH_SHAPE = /^(?:demos-tx:v1:[0-9]+:)?[0-9a-f]{64}$/i;

// Whether `message` is what demosdk signs for a transaction with this hash: the bare hash, or, once the
// node's signatureDomain fork is active, `demos-tx:v1:<decimal chain id>:<hash>`.
export function signsTransactionHash(message, hash) {
  if (activeRig()) return Buffer.from(message).equals(Buffer.from(selectedTransactionMessage(hash)));
  const signed = Buffer.from(message), hashBytes = Buffer.from(hash, 'utf8');
  if (signed.equals(hashBytes)) return true;
  const hashStart = signed.length - hashBytes.length;
  return hashStart > SIGNATURE_DOMAIN.length && signed.subarray(0, SIGNATURE_DOMAIN.length).equals(SIGNATURE_DOMAIN)
    && signed.subarray(hashStart).equals(hashBytes) && CHAIN_ID_FIELD.test(signed.subarray(SIGNATURE_DOMAIN.length, hashStart).toString('latin1'));
}

// Whether `message` has the shape of a transaction signature's input: a bare SHA-256 hex hash, or that hash after the signatureDomain prefix.
// A transaction signature is the same Ed25519 signature over those bytes, so a general request to sign them would hand out a spendable signature.
export function hasTransactionHashShape(message) {
  return TRANSACTION_HASH_SHAPE.test(Buffer.from(message).toString('latin1'));
}
