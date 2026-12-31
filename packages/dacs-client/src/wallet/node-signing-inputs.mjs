import { createSignatureDomainLatch, transactionSignatureMessage } from '../dacs/transaction-signature-domain.mjs';

const TRANSACTION_HASH_SHAPE = /^(?:demos-tx:v1:[0-9]+:)?[0-9a-f]{64}$/i;

// Readability is independent of permission. The denomination gate still requires true.
export function readableSigningNetwork(value) {
  const active = value?.forks?.signatureDomain?.activated;
  return typeof value?.forks?.osDenomination?.activated === 'boolean' && typeof active === 'boolean'
    && (!active || (Number.isSafeInteger(value.chainId) && value.chainId >= 0));
}

// Tracks the latest verified node signature domain observed on each Demos instance through `getNetworkInfo`.
export function createObservedSignatureDomain() {
  const latch = createSignatureDomainLatch(), observed = new WeakMap();
  const isInfo = (request) => request?.method === 'nodeCall' && request.params?.[0]?.message === 'getNetworkInfo';
  return {
    before(instance, request) { if (isInfo(request)) observed.set(instance, null); },
    after(instance, request, data) {
      if (!isInfo(request)) return;
      try { observed.set(instance, data?.result === 200 ? latch.observe(data.response) : null); } catch { observed.set(instance, null); }
    },
    resolve(instance, explicit) { return explicit !== undefined ? explicit : (observed.get(instance) ?? null); },
  };
}

// Whether `message` is the exact transaction signature preimage for `hash` under the verified node `domain`.
export function signsTransactionHash(message, hash, domain) {
  const expected = transactionSignatureMessage(domain, hash);
  return expected !== null && Buffer.from(message).equals(Buffer.from(expected, 'utf8'));
}

// Whether `message` has the shape of a transaction signature's input: a bare SHA-256 hex hash, or that hash after the signatureDomain prefix.
// A transaction signature is the same Ed25519 signature over those bytes, so a general request to sign them would hand out a spendable signature.
export function hasTransactionHashShape(message) {
  return TRANSACTION_HASH_SHAPE.test(Buffer.from(message).toString('latin1'));
}

// Whether `message` is exactly `hash` as a transaction signature's input, bare or after a signatureDomain prefix, whichever of them the node takes.
export function namesTransactionHash(message, hash) {
  return hasTransactionHashShape(message) && Buffer.from(message).toString('latin1').slice(-hash.length) === hash;
}

// The DACS proofs this wallet can sign byte for byte inside its effect boundary.
export function isDacsProof(message) {
  return typeof message === 'string' && (/^dacs-(?:bundle-presentation|agreement|payee-bound-agreement|listing|evidence|verifyresult|composite|finality-commitment):v1:[0-9a-f]{64}$/.test(message)
    || message.startsWith('dacs-seller-http:v1:delegation:{')
    || message.startsWith('dacs-session-begin:v1:{'));
}
