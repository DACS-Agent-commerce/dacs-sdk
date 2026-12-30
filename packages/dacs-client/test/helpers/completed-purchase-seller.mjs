import assert from 'node:assert/strict';
import { join } from 'node:path';
import { ARTIFACT_SEPARATORS, canonicalize, contentHash, logicalToStorageProgramName, sha256Hex, signComponentArtifact } from '@kynesyslabs/dacs';
import { createNodeTransportOwner } from '../../src/wallet/node-wallet-session.mjs';
import { createDevnetSettlementTransport, DEVNET_SETTLEMENT_POLICY } from '../../src/wallet/devnet-native-transport.mjs';
import { PAID_WRITE_FEE_CEILING_OS } from '../../src/index.mjs';
import { networkInfo } from './network-info.mjs';
import { readOnlyBoundary } from './read-only-boundary.mjs';
import { KIT_TP1_VET_MODE } from '../../../dacs-seller/test/helpers/seller-vet-mode.mjs';
import { agreementInput, listingPin } from '../../../dacs-seller/src/dacs/purchase-protocol.mjs';
import { createDemosSr2Adapter, createInMemoryDemosSr2Journal } from '../../../dacs-seller/src/dacs/demos-sr2-adapter.mjs';
import { createDemDeliveryContext } from '../../../dacs-seller/src/dacs/dem-delivery-context-consumer.mjs';
import { createPaymentEvidenceWalletJournal } from '../../../dacs-seller/src/dacs/payment-evidence-wallet-journal.mjs';
import { createNativePaymentEvidenceConsumer } from '../../../dacs-seller/src/dacs/native-payment-evidence-consumer.mjs';
import { buildStorageProgramCreatePayload, deriveStorageAddress } from '../../../dacs-seller/src/dacs/wallet-transactions.mjs';
import { createOperatorBuyerAccess } from '../../../dacs-seller/src/devnet-demo/buyer-access.mjs';
import { createDevnetDemoDeliveryCapability } from '../../../dacs-seller/src/devnet-demo/native-delivery.mjs';
import { createDevnetPurchasedReportProducer } from '../../../dacs-seller/src/devnet-demo/deliverable.mjs';
import { SELLER_REQUIREMENT } from '../../../dacs-seller/src/devnet-demo/agreement-context.mjs';
import { buyer, seller } from '../../../dacs-seller/test/helpers/protocol-fixture.mjs';
import { fixtureListing } from '../../../dacs-seller/test/fixtures/listings.mjs';
import { anchorFixture, memoryJournal, signSdkCreate } from '../../../dacs-seller/test/helpers/anchor-isolated-fixture.mjs';
import { integrityRoleOf, readOnlyRoleOf } from '../../../dacs-seller/test/helpers/agent-signing.mjs';
import { FIXTURE_ENDPOINT } from '../../../dacs-seller/test/helpers/wire-buyer.mjs';
import { enrollment, testWalletSession } from '../../../dacs-seller/test/helpers/kit-wallet-session.mjs';
import { HOST_CONTEXT_CALLBACKS } from '../../../dacs-seller/test/helpers/host-context-callbacks.mjs';
import { createSessionAdmissionFixture } from '../../../dacs-seller/test/helpers/session-admission-fixture.mjs';
import { proxyListener } from '../../../dacs-seller/test/helpers/listener-host.mjs';
import { railSteward } from '../../../dacs-seller/test/helpers/rail-authority-fixture.mjs';
import { readInactiveForkNetworkInfo } from '../../../dacs-seller/test/helpers/network-info.mjs';

const authority = 'TEST-completed-purchase';
const vetMode = KIT_TP1_VET_MODE;
const vetKind = 'CompositeVerificationRecord';
const commitmentKind = 'FinalityCommitmentRecord';
const evidenceKind = 'SettlementEvidence';

/** Opens a read source over the world's node. Its owner and source close with the supplied registrar. */
export function readSource({ node, now, journal, register }) {
  const { endpoint, transportAuthority } = node.expected;
  const owner = createNodeTransportOwner({ endpoint, transportAuthority, fetchImpl: node.fetch });
  register('owner', () => owner.close());
  const source = createDevnetSettlementTransport({ transportOwner: owner, journal, now, fetchImpl: node.fetch,
    expected: node.expected, boundary: readOnlyBoundary, settlementPublication: { artifactKind: evidenceKind, authority,
      phase: 'pay-dem', phaseIndex: 2, policy: DEVNET_SETTLEMENT_POLICY, railId: 'demos-native:DEM' } });
  register('source', () => source.close());
  return source;
}

async function makeListing(signer, produce, now, version = 1) {
  const draft = structuredClone(fixtureListing(seller, { version, now: now() }));
  delete draft.signature;
  draft.seller.publicEndpoint = FIXTURE_ENDPOINT;
  delete draft.offering.deliverable.schemaUrl;
  const sample = produce({ agreement: { jobId: '0'.repeat(26), listingRef: listingPin(draft) }, listing: draft, settlementId: 'demos:' + '0'.repeat(64) });
  draft.offering.deliverable.expectedSizeBytes = Buffer.byteLength(canonicalize(sample));
  return signComponentArtifact(draft, ARTIFACT_SEPARATORS.Listing, { signer: signer.claim, algorithm: 'ed25519', sign: signer.sign });
}

async function openAnchor({ source, reader, node, register, now, events, kept }) {
  const anchors = await anchorFixture({ writer: { claim: seller.claim, sign: seller.signBytes }, now, vetMode,
    artifactKinds: [commitmentKind, vetKind, 'Deliverable', evidenceKind], pins: source.pins, transportBinding: source.transportBinding });
  for (const name of ['journal', 'sourceJournal']) {
    for (const [key, row] of kept.rows?.[name] ?? []) anchors[name].rows.set(key, row);
    register(name, () => anchors[name].rows.clear());
  }
  kept.copyRows = () => Object.fromEntries(['journal', 'sourceJournal'].map(name => [name, structuredClone([...anchors[name].rows])]));
  anchors.controls.reader = reader;
  anchors.source.readRpc = async (_path, body) => {
    events.anchorReads = (events.anchorReads ?? 0) + 1;
    return { result: 200, response: body.params[0].message === 'getNetworkInfo' ? networkInfo() : node.accountNonce(seller.address), require_reply: false, extra: null };
  };
  anchors.source.binding = async ({ hash }) => ({ disposition: node.applied.has(hash) ? 'included' : 'absent' });
  anchors.source.observeBinding = async () => source.observeBinding();
  anchors.controls.request = async ({ transaction }) => {
    const signed = await signSdkCreate(transaction, { writer: seller, postFork: true });
    const kind = signed.content.data[1].metadata.artifactKind;
    events.creates.push(kind);
    if (events.fault === 'publish' || (events.fault === 'delivery' && kind === 'Deliverable')) throw Error('publication refused');
    await anchors.sourceJournal.put('source/' + signed.hash, { stage: 'observed', hash: signed.hash, signedTransaction: signed });
    node.receive(JSON.stringify(signed));
    events.published.push(kind);
    if (kind === commitmentKind) events.reach?.('during');
    return { success: true, data: { hash: signed.hash, writeProof: { disposition: 'included' } } };
  };
  return anchors.open();
}

function paymentJournal({ lease, now, node, source, events }) {
  return createPaymentEvidenceWalletJournal({ path: join(lease.dataDirectory, 'payment.sqlite'), now,
    async signCreate({ logicalAddress, artifact, artifactKind }) {
      const from = seller.address, nonce = node.accountNonce(from) + 1;
      const programName = logicalToStorageProgramName(logicalAddress);
      const storageAddress = deriveStorageAddress(from, programName, nonce);
      const { content } = buildStorageProgramCreatePayload({ from, storageAddress, programName, logicalAddress, signedListing: artifact, nonce, timestamp: now() });
      Object.assign(content, { network: source.pins.network, chainIdentity: node.chainIdentity, from_ed25519_address: from });
      content.data[1].metadata = { logicalAddress, contentHash: contentHash(artifact), envelopeHash: sha256Hex(canonicalize(artifact)),
        artifactKind, networkBinding: structuredClone(source.transportBinding) };
      const signed = await signSdkCreate({ content }, { writer: seller, postFork: true });
      events.signed = signed.hash;
      assert.ok(!node.applied.has(signed.hash));
      return { signedTransaction: JSON.stringify(signed), txHash: signed.hash, nonce };
    },
    async broadcast({ signedTransaction, txHash }) {
      if (events.fault === 'broadcast') throw Error('broadcast refused');
      assert.equal(JSON.parse(signedTransaction).hash, txHash);
      node.receive(signedTransaction);
      events.broadcast = txHash;
    },
    readAccountNonce: async () => ({ nonce: node.accountNonce(seller.address), blockHeight: node.blockHeight() }),
    readTransactionState: async ({ txHash }) => ({ state: node.transactionState(txHash), checkedThroughBlock: node.blockHeight() }),
    readNetworkInfo: readInactiveForkNetworkInfo });
}

function contexts({ signer, listing, artifactAnchor, now, events, kept }) {
  const admission = kept.admission ??= createSessionAdmissionFixture({ buyer, seller: signer, now });
  const retained = kept.retained ??= new Map();
  const parties = [['buyer', buyer.claim, listing.buyerRequirement], ['seller', seller.claim, SELLER_REQUIREMENT]];
  const demDeliveryContext = createDemDeliveryContext({ authority, vetMode, ...HOST_CONTEXT_CALLBACKS,
    async recoverBuyer({ scope, buyerIdentityBundle }) {
      const saved = retained.get(scope.jobId);
      if (!saved) return null;
      assert.deepEqual(scope, saved.scope);
      assert.deepEqual(buyerIdentityBundle, saved.input.buyer.identityBundle);
      return { disposition: "present", value: structuredClone(saved) };
    },
    async resolveBuyer({ scope, buyerIdentityBundle }) {
      const { jobId, generatedAt } = scope;
      const previous = retained.get(jobId);
      if (previous) {
        assert.deepEqual(scope, previous.scope);
        assert.deepEqual(buyerIdentityBundle, previous.input.buyer.identityBundle);
        return { disposition: 'present', value: structuredClone(previous) };
      }
      const input = agreementInput({ jobId, listing, buyerBundle: buyerIdentityBundle, generatedAt });
      for (const [role, claim, requirement] of parties) {
        const bundle = role === 'buyer' ? buyerIdentityBundle : listing.seller.identity;
        const ref = await admission.vetRecord(jobId, claim, bundle, { requirement, verifier: signer, receipt: null });
        const artifact = await admission.sessionAdmission.resolveVetRecord({ ref });
        const saved = await artifactAnchor.publish({ logicalAddress: ref.anchor.locator, artifact, artifactKind: vetKind });
        assert.equal(saved.status, 'present', saved.reason);
        if (events.wrongSigner && role === 'seller') ref.signer = buyer.claim;
        input[role] = { identityBundle: bundle, vetRecordRef: ref };
      }
      retained.set(jobId, structuredClone({ scope, input }));
      return { disposition: 'present', value: { scope, input } };
    },
    async resolveSeller({ jobId, buyerIdentityBundle, generatedAt }) {
      const { input, scope } = retained.get(jobId);
      assert.equal(generatedAt, scope.generatedAt);
      assert.deepEqual(buyerIdentityBundle, input.buyer.identityBundle);
      const vetRequirements = parties.map(([role, evaluatedParty, requirement]) => ({
        vetRecordRef: input[role].vetRecordRef, evaluatedParty, requirement, verifier: seller.claim, freshness: [], dealSpecific: [] }));
      return { disposition: 'present', value: structuredClone({ input, vetRequirements }) };
    } });
  const readVet = async ({ ref }) => {
    const read = await artifactAnchor.readRetained({ logicalAddress: ref.anchor.locator, artifactKind: vetKind });
    assert.equal(read.status, 'present');
    assert.equal(contentHash(read.artifact), ref.contentHash);
    return read;
  };
  const sessionAdmission = { ...admission.sessionAdmission,
    resolveVetRecord: async query => (await readVet(query)).artifact,
    readVetAnchorReceipt: async query => (await readVet(query)).receipt,
    verifyVetAnchorReceipt: async ({ ref, record, receipt }) => artifactAnchor.verifyReceipt({ logicalAddress: ref.anchor.locator, artifact: record,
      artifactKind: vetKind, receipt, signedProjection: (await readVet({ ref })).signedProjection }) };
  const buyerAccess = createOperatorBuyerAccess({ openBuyerAccess: true, buyerForJob: id => retained.has(id) ? buyer.address : null });
  return { demDeliveryContext, sessionAdmission, buyerAccess };
}

function agreementReader(node, reader, events) {
  return { source: authority, async readAgreement({ logicalAddress }) {
    const signedProjection = [...node.applied.values()].find(tx => tx.content.data?.[1]?.metadata?.logicalAddress === logicalAddress);
    if (!signedProjection) return { disposition: 'absent' };
    events.reach?.('before');
    const read = await reader.read(logicalAddress, { expectedWriter: buyer.claim, expectedArtifactKind: 'Agreement', signedProjection });
    assert.equal(read.status, 'present');
    return { disposition: 'present', artifact: read.artifact, ref: { anchor: { kind: 'storage-program', locator: logicalAddress }, contentHash: contentHash(read.artifact) },
      native: { source: authority, evidenceMode: read.evidenceMode, nativeAddress: read.receipt.nativeAddress,
        txRef: { kind: 'demos', txHash: signedProjection.hash, blockNumber: node.inclusion(signedProjection.hash).blockNumber } } };
  } };
}

/**
 * Builds the seller under its host lease. Each opened resource closes on startup failure too. `kept` holds what outlives one host in
 * memory here and on disk at a real seller; `kept.copyRows()` copies the wallet journals, and a host built with `kept.rows` starts from them.
 */
export async function createCompletedSellerPorts({ t, node, binding, observeIdentity, now, version = 1,
  events = { calls: [], signatures: [], paths: [], received: [], permits: [], attempts: 0, published: [], creates: [] } }) {
  const kept = {};
  const encryptionKey = new Uint8Array(32).fill(7);
  t.after(() => encryptionKey.fill(0));
  const signer = { claim: seller.claim, sign: seller.signBytes };
  signer.integritySigner = integrityRoleOf(signer);
  const readOnly = readOnlyRoleOf(signer);
  signer.readOnlyAnswerSigner = async request => request.purpose === 'session-answer'
    ? Object.freeze({ claim: seller.claim, sign: seller.signBytes }) : readOnly(request);
  const deliverableProducer = createDevnetPurchasedReportProducer({ producer: seller.claim, produce: () => 'A report bought through the wire handler.' });
  const listing = await makeListing(signer, deliverableProducer, now, version);
  const receiptFeeCeilings = { payFeeCeilingOs: PAID_WRITE_FEE_CEILING_OS, anchorFeeCeilingOs: PAID_WRITE_FEE_CEILING_OS };
  const resources = { opened: [], closed: [], listing, receiptFeeCeilings, encryptionKey };
  async function buildCapabilities(lease) {
    const register = (name, close) => {
      resources.opened.push(name);
      lease.register(async () => { await close(); resources.closed.push(name); });
    };
    const port = testWalletSession({ node });
    register('port', () => port.owner.close());
    events.factoryFault?.(lease);
    const journal = memoryJournal();
    register('memory', () => journal.rows.clear());
    const source = readSource({ node, now, journal, register });
    const options = { rpcUrl: source.pins.endpoint, sourceCapability: source, binding, observeIdentity, fetchImpl: node.fetch, now };
    const reader = createDemosSr2Adapter({ ...options, journal: createInMemoryDemosSr2Journal() });
    const artifactAnchor = await openAnchor({ source, reader, node, register, now, events, kept });
    const payment = paymentJournal({ lease, now, node, source, events });
    register('payment', () => payment.close());
    resources.payment = payment;
    resources.anchor = { ...artifactAnchor, authority };
    const nativePaymentEvidence = createNativePaymentEvidenceConsumer({ ...options,
      anchorEvidence: payment.anchorEvidence, readSignedProjection: payment.readSignedProjection });
    const readCommitmentReceipt = Object.assign(async ({ record, anchorReceipt }) => artifactAnchor.verifyReceipt({
      logicalAddress: anchorReceipt.logicalAddress, artifact: record, artifactKind: commitmentKind, receipt: anchorReceipt,
      signedProjection: await artifactAnchor.retainedSignedCreate({ logicalAddress: anchorReceipt.logicalAddress, artifactKind: commitmentKind })
    }), { chainIdentity: node.chainIdentity });
    return { signer, listing, now, receiptFeeCeilings, railAuthority: (kept.rail ??= railSteward()).railAuthority(),
      walletSession: port.walletSession, participantImplementations: enrollment([buyer.claim, seller.claim]),
      artifactAnchor, agreementAnchor: agreementReader(node, reader, events), readCommitmentReceipt, nativePaymentEvidence,
      reconcilePaymentEvidence: payment.reconcilePaymentEvidence, ...contexts({ signer, listing, artifactAnchor, now, events, kept }),
      deliverableProducer, deliverySchemaVerifier: null, deliveryEvidenceEnabled: true,
      nativeDemDelivery: createDevnetDemoDeliveryCapability({ authority, anchor: resources.anchor, deliveryEvidenceEnabled: true }),
      publishSignedCreates: events.fault !== 'noProjection', listener: proxyListener() };
  }
  return { buildCapabilities, events, resources, kept };
}
