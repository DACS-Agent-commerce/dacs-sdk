// The approved testnet's exception to the Listing revocation read. On testnet the node cannot yet prove a seller's revocation
// marker absent: its marker read answers one unavailable surface whose reason is `name-index-miss`, and admission refuses 503.
// On the approved testnet chain only, that exact answer, and nothing else, becomes an active catalog surface after the seller's
// Listing is read back fresh from the same node, authenticated against the retained Listing and CREATE reference, and one
// admission record (node endpoint, block height, the Listing's exact canonical bytes and their SHA-256) is written to stdout.
// A present revocation marker stays revoked, every other unavailable answer stays unavailable, and any other chain is untouched.
import { canonicalize, decodeDemosAnchorReceiptProof, sha256Hex } from '@kynesyslabs/dacs';
import { networkIdentityRecord } from '@kynesyslabs/dacs/rig';
import { rememberNetwork } from '@kynesyslabs/dacs/wire';
import { listingPin } from '../dacs/purchase-protocol.mjs';
import { authenticatedListingReadback } from '../devnet-demo/listing.mjs';
import { assertKitOperationAdmitted } from '../kit-operation-guard.mjs';

// The one surface the exception admits: the node's revocation read missing the marker's name index.
const NAME_INDEX_MISS = Object.freeze({ kind: 'catalog', status: 'active', readStatus: 'unavailable', readFailureReason: 'name-index-miss' });
const BLOCK_HEIGHT = /^[1-9][0-9]*$/;
// The admission members other than the revocation surface read, passed through by reference.
const PASSED_THROUGH = ['admit', 'resolveVetRecord', 'readVetAnchorReceipt', 'verifyVetAnchorReceipt', 'readRevocationMarker'];

// True when `surfaces` is exactly one surface with exactly the keys and values of NAME_INDEX_MISS.
function isNameIndexMiss(surfaces) {
  if (!Array.isArray(surfaces) || surfaces.length !== 1) return false;
  const [surface] = surfaces, keys = Object.keys(NAME_INDEX_MISS);
  return surface !== null && typeof surface === 'object' && Object.keys(surface).length === keys.length
    && keys.every((key) => Object.hasOwn(surface, key) && surface[key] === NAME_INDEX_MISS[key]);
}

// The receipt's block height as a positive safe integer decimal string; throws for anything else.
function receiptHeight(receipt) {
  const height = receipt?.blockRef?.height;
  if (typeof height !== 'string' || !BLOCK_HEIGHT.test(height) || !Number.isSafeInteger(Number(height))) throw new TypeError('the Listing receipt has no block height');
  return height;
}

// Resolves once `stdout` reports `line` written; rejects with the write's error.
const writeLine = (stdout, line) => new Promise((resolve, reject) => {
  stdout.write(line, (error) => (error ? reject(error) : resolve()));
});

/**
 * Returns the session admission a seller host uses on `chainIdentity`. On any chain identity other than the approved testnet's
 * it returns `sessionAdmission` itself. On the approved testnet it returns a frozen object with the same six methods, five of them
 * `sessionAdmission`'s own; only `readRevocationSurfaces(query, limits)` is new. It calls `sessionAdmission.readRevocationSurfaces`
 * with the same arguments and returns its answer by reference unless that answer is exactly one `name-index-miss` surface. For
 * that answer only it requires, in order: the query's Listing pin equal to `listingPin(listing)`; `observeIdentity({ signal,
 * timeoutMs })` answering the testnet chain identity; one fresh read of `listing` through `reader` that authenticatedListingReadback
 * accepts against `logicalAddress`, `reference` and `signedProjection`, whose receipt proof names the testnet chain and whose
 * block height is a positive decimal; and one admission record written to `stdout` (completion is the write's callback). It then
 * resolves `[{ kind: 'catalog', status: 'active', readStatus: 'ok', catalogObservedAt: now() }]`; when any step fails it resolves
 * the original answer, so admission stays unavailable. Throws KitOperationGuardError while the kit's operation guard is off.
 */
export function createTestnetAdmission({ sessionAdmission, chainIdentity, observeIdentity, reader, logicalAddress, listing, reference, signedProjection, endpoint, stdout, now }) {
  assertKitOperationAdmitted('createTestnetAdmission');
  const network = rememberNetwork();
  if (chainIdentity !== networkIdentityRecord().chainIdentity) return sessionAdmission;
  const pin = canonicalize(listingPin(listing));

  async function admitListing(query, { signal, timeoutMs } = {}) {
    network.assertSame();
    if (canonicalize(query?.listingPin ?? null) !== pin) throw new TypeError('the query names another Listing');
    if (await observeIdentity({ signal, timeoutMs }) !== networkIdentityRecord().chainIdentity) throw new TypeError('the node does not read as the approved testnet');
    const { receipt } = await authenticatedListingReadback({ reader, logicalAddress, listing, expectedReference: reference, signedProjection });
    if (decodeDemosAnchorReceiptProof(receipt).chainIdentity !== networkIdentityRecord().chainIdentity) throw new TypeError('the Listing receipt is for another chain');
    const listingCanonical = canonicalize(listing);
    await writeLine(stdout, `${JSON.stringify({ testnetListingAdmission: { endpoint, blockHeight: receiptHeight(receipt), listingCanonical,
      listingSha256: sha256Hex(Buffer.from(listingCanonical, 'utf8')) } })}\n`);
  }

  async function readRevocationSurfaces(query, limits) {
    const surfaces = await sessionAdmission.readRevocationSurfaces(query, limits);
    if (!isNameIndexMiss(surfaces)) return surfaces;
    try { await admitListing(query, limits); } catch { return surfaces; }
    return [{ kind: 'catalog', status: 'active', readStatus: 'ok', catalogObservedAt: now() }];
  }

  return Object.freeze({ ...Object.fromEntries(PASSED_THROUGH.map((name) => [name, sessionAdmission[name]])), readRevocationSurfaces });
}
