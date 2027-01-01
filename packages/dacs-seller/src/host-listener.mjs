// The checks of the listener address before the seller host starts.
import { isIP } from 'node:net';
import { createSecureContext } from 'node:tls';
import { isPublicEndpoint } from '@kynesyslabs/dacs/wire';
import { PASSIVE_RETAINED_READ, isDeadRefusedCreate, isProvenUnsignedAbsence } from './dacs/native-dem-delivery-consumer.mjs';
import { NEVER_DISPATCHED } from './devnet-demo/withheld-vet.mjs';

const LOOPBACK = new Set(['127.0.0.1', '::1']);
const MAX_PORT = 65535;
const LISTENER_KEYS = Object.freeze({ proxy: Object.freeze(['mode', 'host', 'port', 'publicOrigin']), tls: Object.freeze(['mode', 'host', 'port', 'publicOrigin', 'tls']) });
const TLS_KEYS = Object.freeze(['cert', 'key']);

// Compensation's evidence for the two Vet sink addresses of a context row. The seller's own journals are asked first (`unsignedProof`, when the
// anchor has it): their proof that nothing was signed or saved for the address needs no buyer access, as a compensating row names no buyer. Without
// that proof the anchor's own fresh, passive readback answers: its proof that the node refused the CREATE and it can no longer be included, or a
// present Vet whose receipt for this address is finalized and verifies. Its proof that no CREATE intent was kept reads no approval ledger, so it
// counts only from an anchor without `unsignedProof`, which the reader of the kit's own anchor (vetCleanupReader) always has. Any other answer
// proves nothing, so the row keeps its hold and its slot.
export const vetAddressEvidence = (anchor, kitCleanup, store) => (row) => Promise.all([row.vetAddresses.buyer, row.vetAddresses.seller].map(async (address) => {
  const artifactKind = 'CompositeVerificationRecord';
  if (isProvenUnsignedAbsence(await anchor.unsignedProof?.({ logicalAddress: address, artifactKind }))) return { address, kind: 'proven-unsigned' };
  const read = await anchor.readRetained({ logicalAddress: address, artifactKind, fresh: true, proofOfNoIntent: true }, PASSIVE_RETAINED_READ);
  // An ordinary seller can save an opening too. The admission transaction checks the job's profile and peer before release.
  if (kitCleanup && read === NEVER_DISPATCHED) {
    const { saved, admission } = store.readSavedRequest(row.jobId);
    if (saved !== undefined && admission === null) return { address, kind: 'never-dispatched' };
  }
  if (!anchor.unsignedProof && isProvenUnsignedAbsence(read)) return { address, kind: 'proven-unsigned' };
  if (isDeadRefusedCreate(read)) return { address, kind: 'retired' };
  const landed = read?.status === 'present' && read.receipt?.logicalAddress === address && read.receipt.state === 'finalized'
    && await anchor.verifyReceipt({ logicalAddress: address, artifact: read.artifact, artifactKind, receipt: read.receipt, fresh: true }) === 'valid';
  return { address, kind: landed ? 'executed' : 'undetermined' };
}));

const listenerInvalid = (detail, cause) => Object.assign(new TypeError(`listener_invalid: ${detail}`, cause === undefined ? undefined : { cause }), { code: 'listener_invalid' });
const listenerOriginMismatch = (detail) => Object.assign(new TypeError(`listener_origin_mismatch: ${detail}`), { code: 'listener_origin_mismatch' });
const hasExactKeys = (value, keys) => value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

// The listener capability, checked after the state lock and the capability factory, before a socket or any state of the host's own: a closed set of members for the mode, a bind host the mode allows, a port,
// a `publicOrigin` that the wire accepts as an endpoint and that is the Listing's own endpoint byte for byte, and for `tls` a certificate and
// key that make a usable pair. Returns the mode's bind address, the `Host` the Listing's endpoint names, and the TLS options.
export function admitListener(listener, listing) {
  const keys = typeof listener?.mode === 'string' && Object.hasOwn(LISTENER_KEYS, listener.mode) ? LISTENER_KEYS[listener.mode] : undefined;
  if (keys === undefined || !hasExactKeys(listener, keys)) throw listenerInvalid('the listener is { mode: "proxy", host, port, publicOrigin } or { mode: "tls", host, port, publicOrigin, tls: { cert, key } }');
  const { mode, host, port, publicOrigin } = listener;
  if (mode === 'proxy' && !LOOPBACK.has(host)) throw listenerInvalid('a proxy listener binds only literal loopback (127.0.0.1 or ::1)');
  if (mode === 'tls' && (typeof host !== 'string' || isIP(host) === 0)) throw listenerInvalid('a tls listener binds an IP address literal');
  if (!Number.isSafeInteger(port) || port < 0 || port > MAX_PORT) throw listenerInvalid('port must be an integer from 0 to 65535');
  if (!isPublicEndpoint(publicOrigin)) throw listenerOriginMismatch('publicOrigin is not a public endpoint: https, an authority and nothing after it');
  if (publicOrigin !== listing.seller.publicEndpoint) throw listenerOriginMismatch('publicOrigin differs from the Listing\'s seller.publicEndpoint');
  const admitted = { mode, host, port, publicOrigin, expectedHost: new URL(publicOrigin).host, tls: undefined };
  if (mode === 'proxy') return admitted;
  const pem = (value) => (typeof value === 'string' || Buffer.isBuffer(value)) && value.length > 0;
  if (!hasExactKeys(listener.tls, TLS_KEYS) || !TLS_KEYS.every((key) => pem(listener.tls[key]))) throw listenerInvalid('a tls listener needs tls: { cert, key }');
  try { createSecureContext(listener.tls); } catch (cause) { throw listenerInvalid('the certificate and key are not a usable pair', cause); }
  return { ...admitted, tls: { cert: listener.tls.cert, key: listener.tls.key } };
}
