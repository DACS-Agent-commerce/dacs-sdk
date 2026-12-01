// Unshipped test helper: the seller's chain readers over a seller wallet world whose source serves a revocation marker for the
// identity the stored node proof vectors commit (seller claim `fixture.sellerClaim`, Listing `proof-fixture` v1, nonce 7), so
// the readers ask for exactly the stored native address and a stored proof can verify for their own writer and logical address.
import { readFileSync } from 'node:fs';
import { sellerWalletWorld } from './sr2-live-fixture.mjs';

// The world's client fixtures install the purchase-admission double first, so every module that reaches the client loads after it.
const { canonicalize, contentHash, ed25519Sign, encodeAddressSegment, privateKeyFromSeed, publicKeyFromSeed, rawPublicKey, sha256Hex, signComponentArtifact } =
  await import('@kynesyslabs/dacs');
const { productionObserveIdentity, registeredSource } = await import('./sr2-live-fixture.mjs');
const { readbackFixture } = await import('./sr2-readback-fixture.mjs');
const { NOW } = await import('./protocol-fixture.mjs');
const { createNodeChainReaders } = await import('../../src/devnet-demo/node-chain-readers.mjs');
const { buildStorageProgramCreatePayload } = await import('../../src/dacs/wallet-transactions.mjs');

/** The stored node proof vectors: `fixture` (the identity they commit) and `vectors` by name. */
export const PROOF_VECTORS = JSON.parse(readFileSync(new URL('../vectors/revocation-proof-node.json', import.meta.url), 'utf8'));
const IDENTITY = PROOF_VECTORS.fixture;

// The published Ed25519 test seed of RFC 8032 section 7.1, test 1; its public key is the stored vectors' seller.
const VECTOR_SELLER_SEED = new Uint8Array(Buffer.from('9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60', 'hex'));
const vectorSellerKey = privateKeyFromSeed(VECTOR_SELLER_SEED);
const signBytes = (bytes) => Buffer.from(ed25519Sign(bytes, vectorSellerKey));
if (`0x${Buffer.from(rawPublicKey(publicKeyFromSeed(VECTOR_SELLER_SEED))).toString('hex')}` !== IDENTITY.owner) {
  throw new Error('the vector seller seed does not belong to the stored vectors\' seller');
}

/** The stored pin of `vector` as the readers take it from the operator: with `chainIdentity`, its `source` and `pinnedAt`. */
export const pinOf = (vector, chainIdentity) => ({ chainIdentity, ...structuredClone(vector.pin), source: 'stored node proof vectors', pinnedAt: '2026-01-01T00:00:00Z' });

/**
 * A seller wallet world whose source serves the vector seller's signed revocation marker for Listing `proof-fixture` v1 in a
 * CREATE at nonce 7, read back through the SR-2 readback fixture. `change(fixture)` changes the fixture after it is signed, and
 * with `storageMiss` the node answers every native storage read 404. As in `markerWorld`, each `readRpc` call of the readers is
 * recorded in `world.rpc`, `world.answer(path, body, options)` answers a call first unless it returns undefined, and
 * `world.readers({ trustedFinality, diagnostics })` builds the chain readers with the vector seller's claim over the world's
 * bound chain, whose identity is `world.chainIdentity`.
 */
export async function vectorWorld(t, { change = () => {}, storageMiss = false } = {}) {
  const world = await sellerWalletWorld(t), source = world.wallet.sourceCapability, claim = IDENTITY.sellerClaim, owner = IDENTITY.owner;
  const listingPin = { listingId: IDENTITY.listingId, version: IDENTITY.version, contentHash: sha256Hex('TEST proof-fixture listing') };
  const logicalAddress = `dacs1-revoked:${encodeAddressSegment(claim)}:${listingPin.listingId}:v${listingPin.version}`;
  const marker = await signComponentArtifact({ listingId: listingPin.listingId, listingVersion: listingPin.version, listingContentHash: listingPin.contentHash,
    revokedAt: NOW - 1, reason: 'TEST withdrawn' }, 'dacs-revocation:v1:', { algorithm: 'ed25519', signer: claim, sign: signBytes });
  const signed = buildStorageProgramCreatePayload({ from: owner, storageAddress: IDENTITY.storageAddress, programName: IDENTITY.programName, logicalAddress,
    signedListing: marker, nonce: IDENTITY.membershipNonce, timestamp: NOW });
  Object.assign(signed.content, { from_ed25519_address: owner, network: source.pins.network, chainIdentity: source.pins.chainIdentity });
  signed.content.data[1].metadata = { logicalAddress, artifactKind: 'RevocationMarker', contentHash: contentHash(marker), envelopeHash: sha256Hex(canonicalize(marker)),
    networkBinding: structuredClone(source.transportBinding) };
  signed.hash = sha256Hex(JSON.stringify(signed.content));
  signed.signature = { type: 'ed25519', data: `0x${signBytes(Buffer.from(signed.hash)).toString('hex')}` };
  const f = readbackFixture({ signedTransaction: signed, observedAt: NOW });
  f.native.owner = owner;
  f.block.validation_data = { simulated: true };
  change(f);
  Object.assign(world, { fixture: f, listingPin, marker, logicalAddress, rpc: [], answer: null, chainIdentity: world.admission.binding.profile.chainIdentity });
  const served = registeredSource(world, { fixture: f });
  const readRpc = async (path, body, options) => {
    world.rpc.push({ path, body: structuredClone(body), options });
    const answered = await world.answer?.(path, body, options);
    if (answered !== undefined) return answered;
    if (storageMiss && path.startsWith('/storage-program/')) throw Object.assign(new Error('TEST storage program not found'), { status: 404 });
    return served.readRpc(path, body, options);
  };
  const chain = () => Object.freeze({ anchor: null, transport: registeredSource(world, { readRpc }), binding: world.admission.binding,
    observeIdentity: productionObserveIdentity(world), clock: { now: () => NOW } });
  world.readers = ({ trustedFinality, diagnostics } = {}) => createNodeChainReaders({ claim: () => claim, chain, trustedFinality, diagnostics });
  return world;
}
