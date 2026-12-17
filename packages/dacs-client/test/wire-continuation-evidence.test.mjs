// The verified commitment readback and the tuple it keeps: a fresh authenticated readback supplies the anchored
// bytes, and keeping them from that readback leaves the same flow's payment answer saved without advancing it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS as PATHS, retainedPurchaseContinuation } from '@kynesyslabs/dacs/wire';
import { world, purchase, party, validReceipt, PUBLIC_ENDPOINT, JOB } from './helpers/wire-client-fixture.mjs';
import { committedPurchase } from './helpers/wire-committed-purchase.mjs';
import { readOnlyBoundary } from './helpers/read-only-boundary.mjs';
const { RETAINED_ROUTES } = await import('../src/dacs/seller-http.mjs');
const { purchaseStore, createSqlitePurchaseStore } = await import('../src/seams/purchase-store-not-wired.mjs');
const { createBuyerChainReadback } = await import('../src/dacs/buyer-chain-readback.mjs');
const { createDevnetAgreementTransport } = await import('../src/wallet/devnet-native-transport.mjs');
const { anchoredTupleMembers, createContinuationEvidence, keepCommitmentTuple, keptTupleBytes } = await import('../src/dacs/continuation-evidence.mjs');

const { transaction } = purchaseStore(createSqlitePurchaseStore());
const canonicalBytes = (value) => Buffer.from(canonicalize(value));

// A committed purchase row (restart is reopening its SQLite file) and a world whose proof verifies its Listing.
async function scenario(t, { ready, validity, bytes = true, committed = true, noReader = false } = {}) {
  const seen = [];
  const readCommitmentReceipt = noReader ? null : Object.assign(async (tuple) => { seen.push(tuple); return 'valid'; }, { chainIdentity: validReceipt.chainIdentity });
  const made = await committedPurchase({ jobId: JOB, publicEndpoint: PUBLIC_ENDPOINT, validity });
  const w = await world(t, { pin: made.pin, agreementHash: made.agreementHash, ready, readCommitmentReceipt });
  const commitment = bytes ? made.summaryWithBytes : made.summary;
  const p = await purchase(t, w, { signedListing: made.listing, protocolPatch: { stage: committed ? 'seller-committed' : 'agreement-anchored', agreement: { artifact: made.agreement, hash: made.agreementHash }, ...(committed ? { commitment } : {}) } });
  return { ...made, w, p, seen };
}
const noReadback = async () => { throw new Error('no readback expected'); };
const evidenceFor = (p, readCommitment = noReadback) => createContinuationEvidence({ readCommitment, keep: (operation, members) => keepCommitmentTuple({ db: p.db, ops: p.ops, transaction }, operation, members) });
const verifiedReadback = (s, anchored = s.anchored) => async () => ({ status: 'verified', contentHash: s.summary.contentHash, signer: s.summary.signer, committedAt: s.summary.committedAt, anchored });

test('the verified commitment readback returns the anchored tuple, whose canonical bytes and hash the commitment summary keeps', async () => {
  const made = await committedPurchase({ jobId: JOB, publicEndpoint: PUBLIC_ENDPOINT }), seller = party(2);
  const projection = { hash: 'b'.repeat(64), content: { from: `0x${seller.raw}`, to: made.anchored.nativeAddress, data: ['storageProgram', { metadata: { logicalAddress: `dacs3:commit:${JOB}`, artifactKind: 'FinalityCommitmentRecord' } }] }, signature: { type: 'ed25519', data: '00' } };
  const receipt = { ...made.anchored.anchorReceipt, writer: seller.claim, transactionRef: { kind: 'demos', value: projection.hash } };
  const sourceCapability = createDevnetAgreementTransport({ boundary: readOnlyBoundary, expected: { network: 'testnet', chainIdentity: 'f'.repeat(64), pinVersion: 'TEST-1', endpoint: 'https://rpc.invalid/', transportAuthority: 'TEST-owner' },
    transportOwner: { getContext() { throw Error('unused'); }, acquireConnectionFence() { throw Error('unused'); } }, journal: { get: async () => null, put: async () => { throw Error('read only'); }, entries: async () => [], withWalletLock: (_key, work) => work() } });
  const reader = { read: async () => ({ status: 'present', artifact: made.anchored.record, artifactKind: 'FinalityCommitmentRecord', receipt }), verifyReceipt: async () => 'valid' };
  const result = await createBuyerChainReadback({ sourceCapability, reader }).readCommitment({ agreement: made.agreement, listing: made.listing, seller: seller.claim, signedProjection: projection });
  assert.equal(result.status, 'verified', JSON.stringify(result));
  assert.deepEqual(result.anchored, { record: made.anchored.record, nativeAddress: made.anchored.nativeAddress, anchorTxRef: result.anchored.anchorTxRef, anchorReceipt: receipt });
  assert.ok(result.anchored.anchorTxRef);
  assert.deepEqual(keptTupleBytes(anchoredTupleMembers(result.anchored)), canonicalBytes(result.anchored));
});

test('keeping the tuple from a fresh readback leaves the same flow\'s payment answer saved', async (t) => {
  const s = await scenario(t, { bytes: false }), snapshot = s.p.get(), revision = snapshot.state.protocol.revision;
  await evidenceFor(s.p, verifiedReadback(s))(snapshot);
  const stored = s.p.get();
  assert.equal(stored.state.protocol.revision, revision);
  assert.equal(stored.state.protocol.stage, snapshot.state.protocol.stage);
  assert.equal(stored.status, snapshot.status);
  assert.ok(stored.state.protocol.commitment.anchoredHash);
});

test('the retained routes accept a wire capability and the payment route refuses it', async (t) => {
  const w = await world(t), seller = party(2), buyer = party(1);
  const scope = (path) => ({ seller: seller.claim, publicEndpoint: PUBLIC_ENDPOINT, listingPin: w.pin, buyer: buyer.claim, jobId: JOB, path, bodyHash: 'a'.repeat(64), kind: 'retry' });
  // Every route the wire mints a capability for is one of the client's retained routes, and no other route is.
  const accepted = Object.values(PATHS).filter((path) => {
    try { retainedPurchaseContinuation(w.binding, scope(path)); return true; } catch (error) { assert.equal(error.code, 'wire_input_invalid', path); return false; }
  });
  assert.deepEqual(accepted.sort(), [...RETAINED_ROUTES].sort());
  assert.throws(() => retainedPurchaseContinuation(w.binding, scope(PATHS.payments)), { code: 'wire_input_invalid' });
});
