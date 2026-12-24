import { activeRig, selectedTransactionMessage } from '../util/network-selection.mjs';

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

// The DACS proofs this wallet can sign byte for byte inside its effect boundary.
export function isDacsProof(message) {
  return typeof message === 'string' && (/^dacs-(?:bundle-presentation|agreement|payee-bound-agreement|listing|evidence|verifyresult|composite|finality-commitment):v1:[0-9a-f]{64}$/.test(message)
    || message.startsWith('dacs-seller-http:v1:delegation:{')
    || message.startsWith('dacs-session-begin:v1:{'));
}
