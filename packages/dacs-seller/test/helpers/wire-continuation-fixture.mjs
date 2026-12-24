// Unshipped continuation fixture: a real durable agent commits to a deterministic SR-2 test source.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWireContext } from '../../src/dacs/seller-wire-requests.mjs';
import { listingPin } from '../../src/dacs/purchase-protocol.mjs';
import { wireBuyer } from './wire-buyer.mjs';
import { readOnlyRoleOf, testEffectBoundary } from './agent-signing.mjs';
import assert from 'node:assert/strict';
import { contentHash } from '@kynesyslabs/dacs';
import { TP1_APPROVED_IDENTITY_RECORD, admitWireArtifact, inspectWireOperation, openWireRequestJournal } from '@kynesyslabs/dacs/wire';
import { createOrdinaryCompletionPort } from '../../src/dacs/seller-http.mjs';
import { createReservationCoordinator } from '../../src/dacs/seller-reservation-accounting.mjs';
import { boundPurchaseOf } from './bound-transport-store.mjs';
import { commitmentFixture } from './commitment-fixture.mjs';
import { agreementCreateProjection } from './agreement-create-projection.mjs';
import { NOW, seller } from './protocol-fixture.mjs';

export function receiptReader(read = () => 'valid') {
  return Object.assign(read, { chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity });
}

/**
 * `early: true` commits on the buyer's signature, so the job holds an early commitment and no ordinary one. `notAfter`, when
 * given, ends the window of the Listing the agent commits against.
 */
export async function wireContinuationFixture(t, { early = false, notAfter } = {}) {
  const f = await commitmentFixture(t, { publicEndpoint: 'https://seller.example.invalid', early, notAfter });
  const rows = new Map(), publications = [];
  const readRetained = async ({ logicalAddress }) => structuredClone(rows.get(logicalAddress) ?? { status: 'absent' });
  f.config.nativeArtifactAnchor = {
    writer: seller.claim, source: 'TEST-wire-continuation', readRetained,
    verifyReceipt: async ({ logicalAddress, artifact, receipt }) => rows.get(logicalAddress)?.receipt.contentHash === contentHash(artifact) && receipt.contentHash === contentHash(artifact) ? 'valid' : 'invalid',
    publish: async ({ logicalAddress, artifact }) => {
      assert.equal(rows.has(logicalAddress), false, 'immutable CREATE is sent once');
      publications.push(logicalAddress);
      const hash = contentHash(artifact);
      const receipt = { receiptVersion: '1', substrate: 'demos', finalityProfile: 'TEST-wire', logicalAddress,
        nativeAddress: `TEST-native-${hash.slice(0, 12)}`, contentHash: hash, writer: seller.claim,
        transactionRef: { kind: 'demos', value: hash }, state: 'finalized', observationDisposition: 'established', observedAt: NOW,
        blockRef: { id: hash, height: '1', timestamp: NOW }, evidence: { kind: 'TEST-source', value: 'fixture' }, nonce: '1' };
      rows.set(logicalAddress, { status: 'present', artifact: structuredClone(artifact), receipt, txRef: { kind: 'demos', txHash: hash, blockNumber: 1 } });
      return readRetained({ logicalAddress });
    },
  };
  const prepared = await f.prepare();
  let agent = prepared.agent;
  const { jobId } = prepared.agreement;
  if (early) assert.equal((await agent.commitOnSignature({ jobId, agreement: prepared.agreement, signedProjection: agreementCreateProjection(prepared.agreement) })).status, 'commitment-held');
  else assert.equal((await agent.commit({ jobId })).status, 'committed');
  t.after(() => agent.close());
  const controls = { verdict: 'valid', calls: 0 };
  const readCommitmentReceipt = receiptReader((commitment) => {
    controls.calls++;
    assert.equal(contentHash(commitment.record), rows.get(commitment.anchorReceipt.logicalAddress).receipt.contentHash);
    if (controls.verdict instanceof Error) throw controls.verdict;
    return controls.verdict;
  });
  return { ...f, ...prepared, listing: f.listing, publications, rows, controls, readCommitmentReceipt,
    agent: () => agent, reopen: async () => { agent.close(); agent = await f.open(); } };
}

/**
 * The wire context of a seller over `store` and `agent`, made by `createWireContext` as the handler requires, with the buyer that signs for it.
 * `publicEndpoint` is the endpoint the seller's discovery document (`buyerWire.document`) is signed for; the Listing's own origin by default.
 */
export async function wireRouteFixture(t, { agent, listing, buyer, seller, store, now, readCommitmentReceipt = receiptReader(), leaseMs = 300000, requireDelegation = false,
  publicEndpoint = new URL(listing.seller.publicEndpoint).origin, readAuthority }) {
  const directory = await mkdtemp(join(tmpdir(), 'TEST-wire-fixture-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const evidenceFor = async (path, id) => {
    if (!['/dacs/v1/payments', '/dacs/v1/bundles/request', '/dacs/v1/bundles/countersignature', '/dacs/v1/bundles/buyer-copy'].includes(path)) return {};
    const texts = agent.continuationEvidenceOf(id);
    return { commitment: Buffer.from(texts.commitmentText), agreement: Buffer.from(texts.agreementText), signedListing: Buffer.from(JSON.stringify(listing)) };
  };
  const createBuyer = () => wireBuyer({ buyer, seller, listingPin: listingPin(listing), clock: now, publicEndpoint, readCommitmentReceipt, evidenceFor, readAuthority });
  const buyerWire = await createBuyer();
  const signedListing = admitWireArtifact(Buffer.from(JSON.stringify(listing)));
  const journal = openWireRequestJournal(directory, { leaseMs, clock: now });
  const { store: rawStore, capacity } = boundPurchaseOf(store);
  const reservations = createReservationCoordinator({ accounting: store.reservationAccounting, capacity, inspectOperation: (target) => inspectWireOperation(journal, target) });
  const wire = createWireContext({ binding: buyerWire.binding, tp1Network: { connection: buyerWire.connection }, signer: { ...seller, readOnlyAnswerSigner: readOnlyRoleOf(seller) },
    effectBoundary: testEffectBoundary({ binding: buyerWire.binding, currentLocal: buyerWire.connection }).effectBoundary, store, ready: () => true, stopped: () => false, now, agent, requireDelegation,
    journal, signedListing, readCommitmentReceipt, reservations, completion: createOrdinaryCompletionPort({ journal, store: rawStore, capacity }) });
  return { wire, buyerWire, createBuyer };
}
