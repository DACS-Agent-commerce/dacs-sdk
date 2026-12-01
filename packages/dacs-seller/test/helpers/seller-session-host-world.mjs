// Unshipped test helper: the production seller host, started by startSellerHost over the registered wallet-session port on the
// client's scripted node. The host takes the port and its own anchor handle and no payment-evidence pair, so it runs its
// production branch. One seller key, the port's, signs everything: the host's three signer roles, the Listing and its
// identity bundle, the Vet provider's records and the deliverable producer's claim. A publish trace watches the node, the
// approvals and the transaction signatures from before the port is built.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { canonicalize, contentHash } from '@kynesyslabs/dacs';
import { T0, keyRecordBytes, privateDataDirectory, replayNode, sellerApproval, setPurchaseAdmission } from './seller-node-wallet-world.mjs';
import { createPublishTrace } from './seller-publish-trace.mjs';
import { RECEIPT_FEE_CEILINGS, buyer } from './protocol-fixture.mjs';

const { createSellerWalletSession, portOptions } = await import('./seller-wallet-session-world.mjs');
const { integrityRoleOf, readOnlyRoleOf } = await import('./agent-signing.mjs');
const { enrollment } = await import('./kit-wallet-session.mjs');
const { proxyListener } = await import('./listener-host.mjs');
const { FIXTURE_ENDPOINT } = await import('./wire-buyer.mjs');
const { railSteward } = await import('./rail-authority-fixture.mjs');
const { KIT_TP1_VET_MODE, startSellerHost } = await import('../../src/host.mjs');
const { isSellerWalletSession } = await import('../../src/devnet-demo/seller-wallet-session.mjs');
const { createDevnetDemoAgreementContextProvider } = await import('../../src/devnet-demo/agreement-context.mjs');
const { createDevnetDemoDeliveryCapability } = await import('../../src/devnet-demo/native-delivery.mjs');
const { createDevnetPurchasedReportProducer } = await import('../../src/devnet-demo/deliverable.mjs');
const { createOperatorBuyerAccess } = await import('../../src/devnet-demo/buyer-access.mjs');
const { openPartyVetStore } = await import('../../src/devnet-demo/party-vet-store.mjs');
const { createDemDeliveryContext } = await import('../../src/dacs/dem-delivery-context-consumer.mjs');
const { addressForClaim } = await import('../../src/dacs/demos-claims.mjs');
const { attachIdentityPresentation, attachListingSignature, buildListingDraft, buildUnsignedIdentityBundle, listingSigningMessage } = await import('../../src/dacs/listing.mjs');

/** The receipt fee ceilings the host world's seller declares: the protocol fixture's frozen `RECEIPT_FEE_CEILINGS`. */
export const HOST_RECEIPT_FEE_CEILINGS = RECEIPT_FEE_CEILINGS;

const CONTEXT_AUTHORITY = 'TEST-seller-session-host-world';
const PRICE_DEM = '2.5';
const LISTING_LEAD_MS = 60_000;
const PRESENTATION_LEAD_MS = 1000;
// A test stand-in for the Agreement readback: nothing is anchored.
const AGREEMENT_READBACK = Object.freeze({ source: 'TEST-seller-session-host-world/agreement',
  readAgreement: async () => ({ disposition: 'absent', reason: 'TEST no Agreement is anchored' }) });

// The seller's signed Listing over `signer` (`{ claim, signBytes }`), sized for the report `produce` makes.
function sellerListing(signer, produce) {
  const signWallet = (message) => `0x${signer.signBytes(Buffer.from(message)).toString('hex')}`;
  const unsigned = buildUnsignedIdentityBundle({ address: addressForClaim(signer.claim), presentedAt: T0 - PRESENTATION_LEAD_MS, sessionSeed: 'seller-session-host-world' });
  const draft = buildListingDraft({ identityBundle: attachIdentityPresentation(unsigned, signWallet(unsigned.message)), displayName: 'Session host seller',
    publicEndpoint: FIXTURE_ENDPOINT, listingId: 'seller-session-host-world', listingVersion: 1, title: 'Session host report',
    description: 'A paid report from the seller session host world.', category: 'services.market-report', tags: ['session'], priceDem: PRICE_DEM, notBefore: T0 - LISTING_LEAD_MS });
  delete draft.offering.deliverable.schemaUrl;
  const listingRef = { listingId: draft.listingId, version: draft.listingVersion, contentHash: contentHash(draft) };
  const sample = produce({ agreement: { jobId: '0'.repeat(26), listingRef }, listing: draft, settlementId: `demos:${'0'.repeat(64)}` });
  draft.offering.deliverable.expectedSizeBytes = Buffer.byteLength(canonicalize(sample));
  return attachListingSignature(draft, signWallet(listingSigningMessage(draft)));
}

/**
 * Starts the production seller host over a new registered wallet-session port on `node` and resolves `{ port, node, signer, trace }`:
 * `signer` is the port's seller key (`{ claim, sign, signBytes }`) and `trace` the publish trace (a new one for `trace: true`, or
 * the one given). The trace's signature spy is installed and the node watched before the port is built. `now` is the host's and
 * the port's clock; `readDeploymentEvidence` goes to the port (it is required there); `receiptFeeCeilings` goes to the host
 * unchanged, `null` included. The host's own errors pass through unchanged. `t.after` closes the host, the Vet store, the port and
 * the node watch, also after a start that failed, and then holds the client's purchases again.
 */
export async function createSellerSessionHostWorld(t, { now = () => T0, node = replayNode(), readDeploymentEvidence, trace = true, receiptFeeCeilings = HOST_RECEIPT_FEE_CEILINGS } = {}) {
  const publishTrace = trace === true ? createPublishTrace() : trace;
  let host = null, port = null, vetStore = null, unwatch = () => {};
  // Registered before the directories, so it runs before they are removed.
  t.after(async () => {
    try { await host?.close(); } finally {
      try { vetStore?.close(); await port?.close(); } finally { unwatch(); setPurchaseAdmission('held'); }
    }
  });
  setPurchaseAdmission('testnet-tp1');
  const dataDirectory = privateDataDirectory(t), vetDirectory = privateDataDirectory(t);
  await publishTrace.spySignatures(t.mock);
  unwatch = publishTrace.watchNode(node);
  const participantImplementations = enrollment([buyer.claim]);
  const buyerAccess = createOperatorBuyerAccess({ openBuyerAccess: false, custodyBuyer: buyer.claim, buyerForJob: () => buyer.address });
  const options = await portOptions(node, async () => keyRecordBytes(), { approve: publishTrace.approval(sellerApproval()), clock: { now }, readDeploymentEvidence,
    buyerAccess, participantImplementations });
  const { signer } = options;
  port = createSellerWalletSession(options);
  assert.ok(isSellerWalletSession(port), 'the host world starts the host over the registered production port');
  const sign = publishTrace.wrapSigner(signer.sign), effectRole = { claim: signer.claim, sign };
  const deliverableProducer = createDevnetPurchasedReportProducer({ producer: signer.claim, produce: () => 'A report bought from the seller session host world.' });
  const listing = sellerListing(signer, deliverableProducer);
  vetStore = openPartyVetStore({ path: join(vetDirectory, 'party-vet.sqlite'), mode: 'create' });
  const provider = createDevnetDemoAgreementContextProvider({ anchor: port.artifactAnchor, wallet: { claim: signer.claim, signBytes: sign }, listing, store: vetStore,
    runCreate: port.runCreate, buyerAccess, vetMode: KIT_TP1_VET_MODE, now, log: () => {} });
  const demDeliveryContext = createDemDeliveryContext({ authority: CONTEXT_AUTHORITY, vetMode: provider.vetMode, resolveBuyer: provider.resolveBuyer, resolveSeller: provider.resolveSeller,
    release: provider.release, recoverBuyer: provider.recoverBuyer, resumableBuyer: provider.resumableBuyer, bindRetainedScope: provider.bindRetainedScope });
  host = await startSellerHost({ walletSession: port, artifactAnchor: port.artifactAnchor, dataDirectory, listing, listener: proxyListener(),
    signer: { ...effectRole, integritySigner: integrityRoleOf(effectRole), readOnlyAnswerSigner: readOnlyRoleOf(effectRole) },
    buyerAccess, agreementAnchor: AGREEMENT_READBACK, deliverableProducer, demDeliveryContext, deliveryEvidenceEnabled: true,
    nativeDemDelivery: createDevnetDemoDeliveryCapability({ authority: port.artifactAnchor.authority, anchor: port.artifactAnchor, deliveryEvidenceEnabled: true }),
    railAuthority: railSteward().railAuthority(), sessionAdmission: port.sessionAdmission, participantImplementations, readCommitmentReceipt: port.readCommitmentReceipt,
    receiptFeeCeilings, now });
  return { port, node, signer, trace: publishTrace };
}
