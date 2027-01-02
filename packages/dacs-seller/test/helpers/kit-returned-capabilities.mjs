// Builds, with the guard on, the capability each constructor in RETURNED_CLASSIFICATION returns, over fixtures that already build
// it, so kit-operation-guard.test.mjs can enumerate what each one hands out. Keys are '<file>#<constructor>', and
// '<file>#<constructor>.<method>()' for the capability a returned method resolves.
// The importing test installs the client's purchase-admission hook before it loads this module: this module's static imports
// link before any of them runs, so a hook installed by one of them comes too late for the others.
import { walletSessionWorld } from './seller-wallet-session-world.mjs';
import { sessionCapabilityInputs, startCliFixtureNode } from './cli-fixture-node.mjs';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { DACS_SELLER_SESSION_PATHS, inspectWireOperation, openWireRequestJournal, TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { contextWireWorld } from './context-wire-world.mjs';
import { countedKeyRoles } from './counted-key-roles.mjs';
import { durableFixture } from './durable-state-fixture.mjs';
import { HOST_CONTEXT_CALLBACKS } from './host-context-callbacks.mjs';
import { contextHostFixture } from './host-context-client.mjs';
import { SELLER as VET_SELLER, orchestratorFixture } from './vet-orchestrator-fixture.mjs';
import { anchorFixture } from './anchor-isolated-fixture.mjs';
import { agentFixture } from './seller-agent-isolated-fixture.mjs';
import { sellerWalletWorld } from './seller-node-wallet-world.mjs';
import { readOnlyRoleOf, TEST_BINDING, testEffectBoundary, testRunCreate } from './agent-signing.mjs';
import { world as wireWorld } from './wire-routes-world.mjs';
import { TEST_CONNECTION } from './wire-authority-fixture.mjs';
import { seller } from './protocol-fixture.mjs';
import { createAbandonedPurchaseState, createOrderProof } from '../../src/dacs/abandoned-purchase.mjs';
import { createAccountingReconciler } from '../../src/dacs/accounting-reconciliation.mjs';
import { createAgentEffectSigner } from '../../src/dacs/agent-effect-signer.mjs';
import { createAnswerSigners } from '../../src/dacs/answer-signers.mjs';
import { createSellerAuthorityReader } from '../../src/dacs/authority-reader.mjs';
import { createBootstrapScopes } from '../../src/dacs/bootstrap-scope.mjs';
import { signatureCommitmentAnchor } from '../../src/dacs/commit-on-signature.mjs';
import { createSignatureDomainLatch } from '../../src/dacs/signature-domain.mjs';
import { createContextEffectEvidence } from '../../src/dacs/compensation-proof.mjs';
import { createContextWorkRegistry } from '../../src/dacs/context-work-registry.mjs';
import { createCheckEnd, createSellerVetRowState, createUnpaidReservation, createVetAddressEvidence } from '../../src/dacs/unpaid-reservation.mjs';
import { createCosignatureAnswer } from '../../src/dacs/cosignature-answer.mjs';
import { createDeliverableWalletJournal, deliverableJournalFor } from '../../src/dacs/deliverable-wallet-journal.mjs';
import { createDemDeliveryContext, demDeliveryContextHost } from '../../src/dacs/dem-delivery-context-consumer.mjs';
import { createDemosSr2Adapter, createInMemoryDemosSr2Journal } from '../../src/dacs/demos-sr2-adapter.mjs';
import { createAppendOnlyLanes, createEffectHistory } from '../../src/dacs/effect-history.mjs';
import { createExplicitResume } from '../../src/dacs/explicit-resume.mjs';
import { createHostOwnership } from '../../src/dacs/host-ownership.mjs';
import { startSellerHost } from '../../src/host.mjs';
import { createHostEffectGate } from '../../src/host-effect-gate.mjs';
import { world as schedulerWorld } from './negotiation-scheduler.mjs';
import { initial } from './negotiation-store.mjs';
import { createOwnedWork } from '../../src/host-owned-work.mjs';
import { createHostPhases } from '../../src/host-phases.mjs';
import { createResumeProofLedger } from '../../src/dacs/resume-proof-ledger.mjs';
import { createOperationSuspensions } from '../../src/dacs/operation-suspension.mjs';
import { createFixtureSettlement } from '../../src/dacs/fixture-settlement.mjs';
import { createNativeDemDeliveryCapability } from '../../src/dacs/native-dem-delivery-consumer.mjs';
import { createNativePaymentEvidenceConsumer } from '../../src/dacs/native-payment-evidence-consumer.mjs';
import { createPaymentAdmissions } from '../../src/dacs/payment-create-admission.mjs';
import { evidenceConfirmation } from '../../src/dacs/confirmation-wait.mjs';
import { createPaymentCreateMarkers } from '../../src/dacs/payment-create-markers.mjs';
import { createPaymentAskTurns } from '../../src/dacs/payment-ask-turns.mjs';
import { createPaymentEvidencePass } from '../../src/dacs/payment-evidence-pass.mjs';
import { createReplacements } from '../../src/dacs/payment-evidence-replacements.mjs';
import { createPaymentEvidenceWalletJournal, createSignedCreateJournal, paymentEvidenceWalletJournalOf } from '../../src/dacs/payment-evidence-wallet-journal.mjs';
import { takeLease } from '../../src/dacs/process-lease.mjs';
import { openLateReports } from '../../src/dacs/refused-payment-reports.mjs';
import { createApprovalHold, takeApprovalHold } from '../../src/devnet-demo/approval-hold.mjs';
import { commitmentReader } from '../../src/dacs/purchase-protocol.mjs';
import { createOwnRecord } from '../../../../dist/agent/directedVet/ownRecord.js';
import { createSellerDirectedVet } from '../../src/dacs/seller-directed-vet.mjs';
import { admissionRecordReader, admissionTransactionInternals, createContextAdmissionTransaction } from '../../src/dacs/seller-admission-transaction.mjs';
import { createOperatorAbort } from '../../src/dacs/operator-abort.mjs';
import { createOwnListStore } from '../../src/dacs/own-list-store.mjs';
import { createRefusedMessageLimit } from '../../src/dacs/seller-presentation.mjs';
import { createSellerChallengeLedger } from '../../src/dacs/seller-challenge-ledger.mjs';
import { createCompletionRecords } from '../../src/dacs/seller-completion-records.mjs';
import { createContextAttempt } from '../../src/dacs/seller-context-attempt.mjs';
import { createAcceptedContinuation, createContextOutcomeRevalidation, createContinuationCheck } from '../../src/dacs/seller-context-continuation.mjs';
import { resumeContext } from '../../src/dacs/seller-context-recovery.mjs';
import { createContextRestart } from '../../src/dacs/seller-context-restart.mjs';
import { completedContextOutcome, contextOperationView, createSellerContextRecords, createSellerContextRoute, savedEvaluationFor } from '../../src/dacs/seller-context-route.mjs';
import { createRefusalDiagnostics } from '../../src/seller-diagnostics.mjs';
import { createStopCheck } from '../../src/kill-switch.mjs';
import { createHostReadiness } from '../../src/readiness.mjs';
import { wireJournalState } from '../../src/journal-directory-state.mjs';
import { createPublicRoutes } from '../../src/public-routes.mjs';
import { createSellerEffectRoutes } from '../../src/dacs/seller-effect-routes.mjs';
import { createCompletedOutcomeReader, createOrdinaryCompletionPort, createSellerAgentClient } from '../../src/dacs/seller-http.mjs';
import { createOpenPaymentPass } from '../../src/dacs/seller-open-payments.mjs';
import { createPaymentDispatch } from '../../src/dacs/seller-payment-dispatch.mjs';
import { createPlannedAgreementReader } from '../../src/dacs/seller-planned-agreement.mjs';
import { createPurchaseCapacity } from '../../src/dacs/seller-purchase-capacity.mjs';
import { createAgreementReader } from '../../src/dacs/negotiation/agreement-step.mjs';
import { createTalkAnswers } from '../../src/dacs/negotiation/answering.mjs';
import { createTalkConnection } from '../../src/dacs/negotiation/connection.mjs';
import { createSellerAuthority } from '../../src/dacs/negotiation/authority.mjs';
import { buildFourHooks, openChannelSeed } from '../../src/dacs/negotiation/order.mjs';
import { createTalkPlacePorts } from '../../src/dacs/negotiation/place-ports.mjs';
import { createTalkReservations } from '../../src/dacs/negotiation/reservations.mjs';
import { createTalkStore } from '../../src/dacs/negotiation/store.mjs';
import { createTalkPurchase } from '../../src/dacs/negotiation/purchase.mjs';
import { createClosedDeal } from '../../src/dacs/negotiation/closed-deal.mjs';
import { createRangeRecord } from '../../src/dacs/seller-range-record.mjs';
import { createTalkCommitment } from '../../src/dacs/negotiation/commitment.mjs';
import { openTalkCommitment } from '../../src/dacs/negotiation/commitment-ports.mjs';
import { createRangePaymentCheck } from '../../src/dacs/negotiation/range-payment.mjs';
import { createPrivateDeal } from '../../src/dacs/negotiation/private-delivery.mjs';
import { createTalkCheckPorts } from '../../src/dacs/negotiation/check-ports.mjs';
import { createFirstRequest } from '../../src/dacs/negotiation/first-request.mjs';
import { openSellerNegotiation } from '../../src/dacs/negotiation/host.mjs';
import { createSellerTalk } from '../../src/dacs/negotiation.mjs';
import { runTalks as runLoop } from '../../src/dacs/negotiation/loop.mjs';
import { createTalkWorker, runTalks } from '../../src/dacs/negotiation/worker.mjs';
import { createStartShare } from '../../src/dacs/seller-start-share.mjs';
import { createLiveAttemptGate, createReservationAccounting } from '../../src/dacs/seller-reservation-accounting.mjs';
import { createJobLook, createRequestPlaces } from '../../src/dacs/seller-request-places.mjs';
import { takeLease as takeStateLease } from '../../src/dacs/seller-state-holder.mjs';
import { createSellerTransportStore, sellerStoreInternals, SellerTransportError } from '../../src/dacs/seller-transport-auth.mjs';
import { openTransportDatabase } from '../../src/dacs/seller-transport-file.mjs';
import { createLedgerSources, createOrderReads, createReclaimPlans } from '../../src/dacs/seller-transport-reads.mjs';
import { sellerCapabilityStore } from '../../src/dacs/seller-delegated-capabilities.mjs';
import { copyDelegatedKey, openDelegatedCustody, sellerDelegatedKeyInternals, sellerDelegatedKeyProbe, sellerSessionStore } from '../../src/dacs/seller-delegated-keys.mjs';
import { createSellerReplies } from '../../src/dacs/seller-replies.mjs';
import { createDelegatedSessionRoutes } from '../../src/dacs/seller-delegated-sessions.mjs';
import { createDelegatedCommand, keptPaymentCommands } from '../../src/dacs/seller-delegated-command.mjs';
import { createDelegatedCommands } from '../../src/dacs/seller-delegated-commands.mjs';
import { createSellerEndpointProof } from '../../src/dacs/seller-endpoint-proof.mjs';
import { createContextCommandRows } from '../../src/dacs/seller-delegated-context.mjs';
import { createEffectCommandRows } from '../../src/dacs/seller-effect-rows.mjs';
import { openWireRequest, wireAuthenticator } from '../../src/dacs/seller-wire-requests.mjs';
import { createOperatorBuyerAccess } from '../../src/devnet-demo/buyer-access.mjs';
import { currentAuthorizationFor, lateSellerCreatePass } from '../../src/devnet-demo/create-pass.mjs';
import { createDevnetPurchasedReportProducer } from '../../src/devnet-demo/deliverable.mjs';
import { createVerifiedDeploymentEvidenceReader } from '../../src/devnet-demo/deployment-qualification.mjs';
import { createDevnetDemoListingPublisher } from '../../src/devnet-demo/listing.mjs';
import { createDevnetDemoDeliveryCapability } from '../../src/devnet-demo/native-delivery.mjs';
import { createConnectionAuthorityReader } from '../../src/devnet-demo/connection-authority.mjs';
import { openDoctorNode } from '../../src/devnet-demo/doctor-node.mjs';
import { createNodeAuthorityReader, createReadOnlyEvidenceFetch, sellerRecordProof } from '../../src/devnet-demo/seller-wallet-session.mjs';
import { directedPairReader } from '../../src/devnet-demo/agreement-context.mjs';
import { bindSellerProvider, sellerPairReader } from '../../src/dacs/two-sided-host.mjs';
import { createNodeChainReaders, createReadOnlyDemosSr2Journal } from '../../src/devnet-demo/node-chain-readers.mjs';
import { createNeverSignedProof } from '../../src/devnet-demo/never-signed-line.mjs';
import { composeSellerApproval, createExactOperatorApproval, createSellerContextAdmission } from '../../src/devnet-demo/operator-approval.mjs';
import { lateWriteWatchOpen } from '../../src/devnet-demo/late-write-watch.mjs';
import { createPrivateDirectory } from '../../src/private-directory.mjs';
import { acquireSellerBackupLock } from '../../src/devnet-demo/seller-state-lock.mjs';
import { createInMemoryPartyVetStore, openPartyVetStore } from '../../src/devnet-demo/party-vet-store.mjs';
import { createPassiveListingReader } from '../../src/devnet-demo/passive-listing-reader.mjs';
import { boundedArtifactReads } from '../../src/bounded-artifact-reads.mjs';
import { createListingHistoryScanner } from '../../src/cli/listing-history-scan.mjs';
import { buildSessionCapabilities } from '../../src/cli/testnet-capabilities.mjs';
import { createTestnetAdmission } from '../../src/cli/testnet-admission.mjs';
import { openVerifiedEnrollmentReader } from '../../src/devnet-demo/seller-enrollment-reader.mjs';
import { createSellerEnrollmentSource } from '../../src/cli/seller-enrollment-source.mjs';
import { parseSellerConfig } from '../../src/cli/config.mjs';
import { createSellerApprovers } from '../../src/cli/seller-approvers.mjs';
import { createTestnetListingAdmission, createTestnetListingAdmissionLog } from '../../src/devnet-demo/testnet-listing-admission.mjs';
import { openApprovalChannel } from '../../src/cli/approval-channel.mjs';
import { currentCreateOperation, runCreateOperation } from '../../src/devnet-demo/create-operation.mjs';
import { createSellerCapabilityFactory } from '../../src/cli/seller-composition.mjs';
import { loadServiceProducer } from '../../src/cli/service-producer.mjs';
import { completeConfig } from './listing-publish-world.mjs';
import { fixtureListing } from '../fixtures/listings.mjs';
import { sellerRecordsPurchaseResolver } from '../../src/devnet-demo/seller-purchase-source.mjs';
import { testOnlyNodeKey, trustedNodeFor } from './enrollment-signing.mjs';
import { storageWriteRpcSigner } from '../../src/devnet-demo/storage-write-recovery.mjs';
import { signedHistoryReader } from '../../src/devnet-demo/signed-judge.mjs';
import { createWalletJournalRoom } from '../../src/devnet-demo/wallet-journal-room.mjs';
import { takeWindow } from '../../src/devnet-demo/locked-window.mjs';
import { createWriteExclusionRule } from '../../src/devnet-demo/write-exclusion.mjs';
import { createAnchorProjectionChecker } from '../../src/devnet-demo/artifact-projection-check.mjs';
import { createRetainedCreateRecovery } from '../../src/devnet-demo/retained-create-recovery.mjs';
import { loadKeyFile } from '../../src/seller-key.mjs';
import { createImmutableReadbacks } from '../../src/util/immutable-readbacks.mjs';

const privateDirectory = (t) => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-returned-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
};
const POLICY = Object.freeze({ mode: 'policy' });
const never = (name) => () => { throw new Error(`TEST the inventory never calls ${name}`); };
const twoSidedProvider = ({ vet }) => vet.provider({ vetMode: 'counterparty', anchor: { writer: VET_SELLER.claim, vetMode: 'counterparty', hasIntent: never('hasIntent') } });
const journalOptions = (directory, name) => ({ path: join(directory, name), signCreate: never('signCreate'), broadcast: never('broadcast'), readAccountNonce: never('readAccountNonce'),
  readTransactionState: never('readTransactionState'), readNetworkInfo: never('readNetworkInfo') });

/**
 * The builders, in order: `[key, build(worlds)]`. `worlds` holds the fixtures the builders share, made once by `returnedCapabilities`.
 * A builder answers the capability its constructor returned.
 */
// A hold over an approval attempt that recorded no request, with a stop check that answers false.
const UNUSED_HOLD = Object.freeze({ requestText: '{"method":"sendTransaction"}', attempt: Object.freeze({ requests: [] }), stopped: () => false, settle: async () => {}, settleSent: async () => {} });
// A parsed seller.json complete for `start`, over `dataDirectory`.
const startConfig = (dataDirectory) => parseSellerConfig(Buffer.from(JSON.stringify({ ...completeConfig(dataDirectory),
  enrollmentAttestationKey: trustedNodeFor(testOnlyNodeKey()).publicKey, receiptFeeCeilings: { payFeeCeilingOs: '1', anchorFeeCeilingOs: '1' } })));

export function capabilityBuilders(t) {
  const signer = { claim: seller.claim, sign: seller.signBytes };
  const directory = () => privateDirectory(t);
  const loop = run => {
    const value = run({ account: 'test', nodeKey: 'n', subnet: 'test', socketPool: new Map(),
      connectSocket: async () => ({ ok: false }), listJobs: async () => [], processJob: never('process'),
      now: () => 0, setTimer: () => 1, clearTimer: () => {}, onError: () => {} }).value;
    t.after(() => value.stop());
    return value;
  };
  const onClose = (value) => { t.after(() => value.close?.()); return value; };
  const delegatedStore = () => onClose(createSellerTransportStore({ path: join(directory(), 'transport.sqlite'), delegatedKeys: true }));
  const delegatedCustody = (store = delegatedStore()) => openDelegatedCustody({
    store, lockHeld: () => true, stopped: () => false,
    closing: () => false, now: () => 0, encryptionKey: new Uint8Array(32), seller: seller.claim, listingPin: { listingId: 'TEST-returned', version: 1, contentHash: '0'.repeat(64) } });
  return [
    ['src/devnet-demo/agreement-context.mjs#createDevnetDemoAgreementContextProvider', (w) => w.provider],
    // The shipped provider has no pair reader, so these two read one from a two-sided provider.
    ['src/devnet-demo/agreement-context.mjs#directedPairReader', (w) => directedPairReader(twoSidedProvider(w))],
    ['src/dacs/two-sided-host.mjs#sellerPairReader', (w) => {
      const context = {};
      bindSellerProvider(context, { provider: twoSidedProvider(w) });
      return sellerPairReader(context);
    }],
    ['src/devnet-demo/seller-wallet-session.mjs#sellerRecordProof', () => sellerRecordProof({ wallet: {}, seller: seller.claim })],
    ['src/devnet-demo/seller-wallet-session.mjs#createReadOnlyEvidenceFetch', (w) => createReadOnlyEvidenceFetch(w.nodeWallet.owner)],
    ['src/devnet-demo/seller-wallet-session.mjs#createSellerWalletSession', (w) => w.session.port],
    ['src/devnet-demo/seller-wallet-session.mjs#createSellerWalletSession.finalize()', async (w) => (await w.session.finalize()).session],
    ['src/devnet-demo/seller-wallet-session.mjs#createNodeAuthorityReader', (w) => createNodeAuthorityReader({ owner: w.nodeWallet.owner, claim: () => seller.claim })],
    ['src/devnet-demo/connection-authority.mjs#createConnectionAuthorityReader', (w) => createConnectionAuthorityReader({ owner: w.nodeWallet.owner, claim: () => seller.claim })],
    ['src/devnet-demo/deployment-qualification.mjs#createVerifiedDeploymentEvidenceReader', () => createVerifiedDeploymentEvidenceReader({ recordBytes: new Uint8Array(0),
      evidenceMaxAgeMs: 2_592_000_000, clock: { now: never('clock.now') } })],
    ['src/devnet-demo/doctor-node.mjs#openDoctorNode', (w) => onClose(openDoctorNode({ rpcUrl: 'https://rpc.example.invalid/', sellerClaim: seller.claim, fetchImpl: w.nodeWallet.node.fetch }))],
    ['src/devnet-demo/passive-listing-reader.mjs#createPassiveListingReader', () => onClose(createPassiveListingReader({ endpoint: 'https://rpc.example.invalid/', fetchImpl: never('a fetch') }))],
    ['src/cli/listing-history-scan.mjs#createListingHistoryScanner', () => createListingHistoryScanner({ endpoint: 'https://rpc.example.invalid/' })],
    ['src/cli/testnet-capabilities.mjs#buildSessionCapabilities', async () => buildSessionCapabilities((await sessionCapabilityInputs(t, startCliFixtureNode(t))).inputs)],
    ['src/cli/testnet-admission.mjs#createTestnetAdmission', () => createTestnetAdmission({ sessionAdmission: Object.fromEntries(['admit', 'resolveVetRecord',
      'readVetAnchorReceipt', 'verifyVetAnchorReceipt', 'readRevocationSurfaces', 'readRevocationMarker'].map((name) => [name, never(name)])),
    chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, observeIdentity: never('observeIdentity'), reader: null, logicalAddress: null,
    listing: fixtureListing(seller, { now: 0 }), reference: null, signedProjection: null, endpoint: 'https://rpc.example.invalid/', stdout: null, now: never('now') })],
    ['src/devnet-demo/listing.mjs#createDevnetDemoListingPublisher', () => createDevnetDemoListingPublisher({ anchor: { publish: async () => {}, read: async () => {}, verifyReceipt: async () => {} },
      sign: signer.sign, scanOwnListings: async () => ({ status: 'ok', anchors: [] }), loadRailResolution: async () => null, runCreate: testRunCreate().runCreate })],
    ['src/devnet-demo/create-pass.mjs#createSellerCreatePass', () => testRunCreate()],
    ['src/cli/listing-publish-effects.mjs#openListingPublication', async () => {
      const { commandWorld, openedPublication, storeIntent } = await import('./listing-publish-command-world.mjs');
      const world = await commandWorld(t);
      await storeIntent(world);
      const opened = await openedPublication(world);
      t.after(() => opened.close());
      return opened.effects;
    }],
    ['src/devnet-demo/create-pass.mjs#lateSellerCreatePass', () => lateSellerCreatePass(() => testRunCreate().runCreate)],
    ['src/devnet-demo/create-pass.mjs#currentAuthorizationFor', () => currentAuthorizationFor({ held: () => true, revision: null })],
    ['src/seller-key.mjs#openSellerKey', (w) => w.key.key],
    ['src/seller-key.mjs#loadKeyFile', async () => {
      const keyDirectory = directory(), file = join(keyDirectory, 'seller.key');
      writeFileSync(file, JSON.stringify({ format: 'dacs-seller-key/v1', algorithm: 'ed25519', mnemonic: 'TEST mnemonic seed 2' }), { mode: 0o600 });
      return loadKeyFile(file);
    }],
    ['src/dacs/seller-http.mjs#createSellerAgentClient', () => createSellerAgentClient({ url: 'http://127.0.0.1:1', commitOnSignature: true })],
    ['src/dacs/seller-http.mjs#createSellerHttpHandler', (w) => w.context.handler],
    ['src/dacs/seller-payment-dispatch.mjs#createPaymentDispatch', () => createPaymentDispatch({ agent: {}, now: () => 0, trackWork: (start) => start(), runRoute: async () => {}, send: async () => {}, uncertain: {} })],
    ['src/dacs/seller-open-payments.mjs#createOpenPaymentPass', () => createOpenPaymentPass({ agent: {}, wire: {}, commands: {}, finishAccepted: async () => {}, trackWork: (start) => start() })],
    ['src/bounded-artifact-reads.mjs#boundedArtifactReads', () => boundedArtifactReads({}, { signal: new AbortController().signal, timeoutMs: 1 })],
    ['src/dacs/seller-delegated-command.mjs#keptPaymentCommands', () => keptPaymentCommands({ db: {} })],
    ['src/dacs/seller-http.mjs#createCompletedOutcomeReader', (w) => createCompletedOutcomeReader({ journal: w.context.wire.journal, seller: seller.claim })],
    ['src/dacs/seller-http.mjs#createOrdinaryCompletionPort', (w) => createOrdinaryCompletionPort({ journal: w.context.wire.journal, store: w.context.store, capacity: w.context.capacity })],
    ['src/dacs/answer-signers.mjs#createAnswerSigners', () => createAnswerSigners({ roles: { ...signer, readOnlyAnswerSigner: readOnlyRoleOf(signer) }, effectBoundary: testEffectBoundary().effectBoundary,
      binding: TEST_BINDING, local: () => ({ ...TEST_CONNECTION }) })],
    ['src/dacs/seller-wire-requests.mjs#wireAuthenticator', (w) => wireAuthenticator(w.wire.handle.wire, w.wire.agent)],
    ['src/dacs/seller-wire-requests.mjs#createWireContext', (w) => w.context.wire],
    ['src/dacs/seller-wire-requests.mjs#openWireRequest', async (w) => openWireRequest(w.context.wire, (await w.context.sign({})).header, () => {})],
    ['src/dacs/seller-presentation.mjs#createRefusedMessageLimit', (w) => createRefusedMessageLimit({ ...sellerStoreInternals(w.context.store), now: () => 0 })],
    ['src/dacs/seller-context-route.mjs#createWireSellerContextRoute', (w) => w.context.route],
    ['src/dacs/seller-context-route.mjs#createSellerContextRoute', (w) => createSellerContextRoute({ listing: w.context.listing, assertBuyerAccess: async () => true })],
    ['src/dacs/seller-context-route.mjs#createSellerContextRecords', (w) => createSellerContextRecords({ listing: w.context.listing, admission: () => null, contextOutcome: () => null })],
    ['src/seller-diagnostics.mjs#createRefusalDiagnostics', () => createRefusalDiagnostics(new Set(), () => 0)],
    ['src/kill-switch.mjs#createStopCheck', () => createStopCheck('/TEST-missing-data-directory')],
    ['src/readiness.mjs#createHostReadiness', () => createHostReadiness(Object.fromEntries(['draining', 'kill_present', 'journal_unavailable', 'kit_admission_cleanup_pending',
      'kit_journal_accounting_mismatch', 'kit_capacity_drain', 'deployment_record_ending', 'kit_operation_guard_off'].map((cause) => [cause, () => false])))],
    ['src/journal-directory-state.mjs#wireJournalState', () => {
      const journalDirectory = directory();
      return wireJournalState(journalDirectory, () => openWireRequestJournal(journalDirectory, { leaseMs: 300_000, clock: () => 0 }));
    }],
    // The wire world's publisher signs through its wire context's read-only signing path, over its binding, clocks and readiness.
    ['src/discovery-document.mjs#createDiscoveryPublisher', (w) => w.wire.handle.discovery],
    ['src/public-routes.mjs#createPublicRoutes', (w) => createPublicRoutes({ readiness: w.wire.readiness, discovery: w.wire.handle.discovery, listingPin: w.wire.agent.listingPin })],
    ['src/dacs/seller-context-route.mjs#contextOperationView', (w) => contextOperationView(w.context.wire.journal, seller.claim)],
    ['src/dacs/seller-context-route.mjs#savedEvaluationFor', (w) => savedEvaluationFor({ store: w.context.store })],
    ['src/dacs/seller-context-route.mjs#completedContextOutcome', (w) => completedContextOutcome(w.context.wire.journal, seller.claim)],
    ['src/dacs/seller-context-restart.mjs#createContextRestart', () => createContextRestart({ db: { prepare: () => ({ all: () => [] }) } })],
    ['src/dacs/seller-context-recovery.mjs#resumeContext', (w) => resumeContext(w.provider, w.vet.input)],
    ['src/dacs/seller-context-continuation.mjs#createContextOutcomeRevalidation', (w) => createContextOutcomeRevalidation({ provider: w.provider, retainedBody: w.vet.input })],
    ['src/dacs/seller-context-continuation.mjs#createContinuationCheck', (w) => createContinuationCheck({ ledger: w.context.store.challenges, completedOutcomeOf: () => null })],
    ['src/dacs/seller-context-continuation.mjs#createAcceptedContinuation', (w) => createAcceptedContinuation({ wire: w.context.wire, seller: seller.claim, pin: w.context.pin, checkPolicy: async () => null,
      admissionRecord: () => null, revalidate: async () => null, assertLive: () => {} })],
    ['src/dacs/seller-context-attempt.mjs#createContextAttempt', (w) => createContextAttempt({ jobId: '01ARZ3NDEKTSV4RRFFQ69G5FAV', effect: { leaseUntil: 1 }, capability: { attempt: 1, rev: 1 },
      admissionTransaction: w.context.admission, now: () => 0, monotonicNow: () => 0 })],
    ['src/dacs/seller-planned-agreement.mjs#createPlannedAgreementReader', (w) => createPlannedAgreementReader({ listing: w.context.listing, admissionRecord: () => null, completedOutcomeOf: () => null,
      records: createSellerContextRecords({ listing: w.context.listing, admission: () => null, contextOutcome: () => null }), revalidate: async () => null })],
    ['src/dacs/dem-delivery-context-consumer.mjs#demDeliveryContextHost', (w) => demDeliveryContextHost(w.demContext)],
    ['src/dacs/seller-directed-vet.mjs#createSellerDirectedVet', (w) => createSellerDirectedVet({ createOwnRecord, admission: w.context.admission, buyerListed: never('buyerListed') })],
    ['src/dacs/seller-admission-transaction.mjs#createContextAdmissionTransaction', ({ context }) => createContextAdmissionTransaction({
      store: context.store, capacity: context.capacity, buyerCredentials: {}, policy: { reserve: never('reserve'), release: never('release') },
      effectEvidence: never('evidence'), inspectContextOutcome: never('outcome'), completeWire: never('complete'), now: never('now'),
      ready: never('ready'), stopped: never('stopped'), deadlines: { policyMs: 10000 } })],
    ['src/dacs/seller-admission-transaction.mjs#admissionTransactionInternals', (w) => admissionTransactionInternals(w.context.admission)],
    ['src/dacs/seller-admission-transaction.mjs#admissionRecordReader', (w) => admissionRecordReader(w.context.store)],
    ['src/dacs/seller-admission-records.mjs#admissionRecordReader', (w) => admissionRecordReader(w.context.store)],
    ['src/dacs/seller-transport-reads.mjs#createLedgerSources', () => createLedgerSources({})],
    ['src/dacs/seller-transport-reads.mjs#createOrderReads', () => createOrderReads({})],
    ['src/dacs/seller-transport-reads.mjs#createReclaimPlans', () => createReclaimPlans({})],
    ['src/dacs/operator-abort.mjs#createOperatorAbort', (w) => createOperatorAbort(w.context.admission)],
    ['src/dacs/own-list-store.mjs#createOwnListStore', () => {
      const db = new Database(':memory:');
      t.after(() => db.close());
      return createOwnListStore({ db });
    }],
    ['src/dacs/seller-reservation-accounting.mjs#createReservationCoordinator', (w) => w.context.coordinator],
    ['src/dacs/seller-reservation-accounting.mjs#createReservationAccounting', () => createReservationAccounting({ store: {}, now: () => 0,
      limits: { maxRecords: 1, maxJobs: 1, maxContextRecords: 1, maxNoncesPerBuyerPerWindow: 1 } })],
    ['src/dacs/seller-reservation-accounting.mjs#createLiveAttemptGate', (w) => createLiveAttemptGate({ accounting: w.context.store.reservationAccounting, now: () => 0 })],
    ['src/dacs/seller-transport-auth.mjs#createSellerTransportStore', (w) => w.context.store],
    ['src/dacs/seller-transport-auth.mjs#sellerStoreInternals', (w) => sellerStoreInternals(w.context.store)],
    ['src/dacs/seller-delegated-keys.mjs#openDelegatedCustody', () => delegatedCustody()],
    ['src/dacs/seller-delegated-keys.mjs#sellerDelegatedKeyInternals', () => {
      const store = delegatedStore();
      return sellerDelegatedKeyInternals(store, delegatedCustody(store).hostLease);
    }],
    ['src/dacs/seller-delegated-keys.mjs#sellerSessionStore', () => sellerSessionStore(delegatedCustody().internals)],
    ['src/dacs/seller-delegated-capabilities.mjs#sellerCapabilityStore', () => sellerCapabilityStore(delegatedCustody().internals)],
    ['src/dacs/seller-replies.mjs#createSellerReplies', () => createSellerReplies({ internals: delegatedCustody().internals })],
    ['src/dacs/seller-request-places.mjs#createJobLook', () => createJobLook(delegatedCustody().internals, DACS_SELLER_SESSION_PATHS)],
    ['src/dacs/seller-request-places.mjs#createRequestPlaces', () => createRequestPlaces({ now: () => 0, maxConcurrent: 8,
      maxRequestsPerWindow: 120, windowMs: 60_000 }, SellerTransportError)],
    ['src/dacs/seller-delegated-sessions.mjs#createDelegatedSessionRoutes', (w) => {
      const custody = delegatedCustody();
      return createDelegatedSessionRoutes({ maxStartsPerHour: 4, readBalance: never('readBalance'), listing: w.context.listing, wire: w.context.wire, store: sellerSessionStore(custody.internals), internals: custody.internals,
        sessions: custody.sessions, hostLease: custody.hostLease, publicEndpoint: 'https://seller.example.invalid', now: () => 0,
        context: createSellerContextRoute({ listing: w.context.listing, assertBuyerAccess: async () => true }), capabilityStore: sellerCapabilityStore(custody.internals) });
    }],
    ['src/dacs/seller-delegated-commands.mjs#createDelegatedCommands', (w) => createDelegatedCommands({ delegatedCommands: { command: null, handlers: {} }, wire: w.context.wire,
      agent: {}, auth: {}, runBaseRoute: async () => null, assertAnswerable: () => () => {}, write: () => {}, refuseUnsigned: async () => {} })],
    ['src/dacs/seller-endpoint-proof.mjs#createSellerEndpointProof', (w) => {
      const custody = delegatedCustody();
      return createSellerEndpointProof({ wire: w.context.wire, listing: w.context.listing, publicEndpoint: w.context.listing.seller.publicEndpoint,
        readDiscovery: never('readDiscovery'), handle: custody.internals, hostLease: custody.hostLease });
    }],
    ['src/dacs/seller-delegated-context.mjs#createContextCommandRows', (w) => {
      const custody = delegatedCustody();
      return createContextCommandRows({ context: createSellerContextRoute({ listing: w.context.listing, assertBuyerAccess: async () => true }), wire: w.context.wire,
        agent: { transportAgreementOf: () => null }, listing: w.context.listing, sessionStore: sellerSessionStore(custody.internals),
        capabilityStore: sellerCapabilityStore(custody.internals), lease: custody.hostLease, admissionRecord: () => null, endpointProof: {} });
    }],
    ['src/dacs/seller-effect-rows.mjs#createEffectCommandRows', () => createEffectCommandRows({ agent: { transportAgreementOf: () => null }, publicSignedCreates: null })],
    ['src/dacs/seller-delegated-command.mjs#createDelegatedCommand', (w) => {
      const custody = delegatedCustody();
      const endpointProof = createSellerEndpointProof({ wire: w.context.wire, listing: w.context.listing, publicEndpoint: w.context.listing.seller.publicEndpoint,
        readDiscovery: never('readDiscovery'), handle: custody.internals, hostLease: custody.hostLease });
      return createDelegatedCommand({ handle: custody.internals, hostLease: custody.hostLease, sessions: custody.sessions, sessionStore: sellerSessionStore(custody.internals),
        capabilities: sellerCapabilityStore(custody.internals), listing: w.context.listing, now: () => 0, endpointProof, rows: {} });
    }],
    ['src/dacs/seller-delegated-keys.mjs#copyDelegatedKey', () => copyDelegatedKey({ encryptionKey: new Uint8Array(32) })],
    ['src/dacs/seller-delegated-keys.mjs#sellerDelegatedKeyProbe', () => sellerDelegatedKeyProbe({})],
    ['src/dacs/seller-purchase-capacity.mjs#createPurchaseCapacity', () => {
      const store = onClose(createSellerTransportStore({ path: join(directory(), 'transport.sqlite') }));
      return createPurchaseCapacity({ store, now: () => 0, sessionState: sellerStoreInternals(store).sessionState });
    }],
    ['src/dacs/seller-completion-records.mjs#createCompletionRecords', (w) => createCompletionRecords({ store: w.context.store, capacity: w.context.capacity })],
    ['src/dacs/accounting-reconciliation.mjs#createAccountingReconciler', (w) => createAccountingReconciler({ store: w.context.store, capacity: w.context.capacity, journal: w.context.wire.journal,
      inspectOperation: (target) => inspectWireOperation(w.context.wire.journal, target) })],
    ['src/dacs/seller-challenge-ledger.mjs#createSellerChallengeLedger', () => {
      const db = new Database(':memory:');
      t.after(() => db.close());
      return createSellerChallengeLedger({ db, transaction: (work) => db.transaction(work)(), now: () => 0, generation: 'TEST-inventory', sessionState: () => null,
        admissionCounts: () => ({ challenges: 0 }), ready: () => true, stopped: () => false });
    }],
    ['src/dacs/closed-bootstrap-gate.mjs#createClosedBootstrapGate', (w) => w.context.closedBootstrapGate],
    ['src/dacs/bootstrap-scope.mjs#createBootstrapScopes', (w) => createBootstrapScopes({ sellerClaim: seller.claim, listingPin: w.context.pin, retainedJob: () => null, maxConcurrent: 1 })],
    ['src/dacs/abandoned-purchase.mjs#createOrderProof', () => createOrderProof({ sellerOf: () => 'made-up-seller', hasPurchaseEffect: () => false,
      wireOperationView: () => null, retainsCommitmentWork: () => false, holdsPayment: () => false, retainsOrder: () => false })],
    ['src/dacs/abandoned-purchase.mjs#createAbandonedPurchaseState', () => createAbandonedPurchaseState({ admissionRecord: () => null, operationState: () => null, retainsCommitmentWork: () => false,
      holdsPayment: () => false, agreementDeadline: () => null, now: () => 0 })],
    ['src/dacs/context-work-registry.mjs#createContextWorkRegistry', () => createContextWorkRegistry()],
    ['src/dacs/unpaid-reservation.mjs#createCheckEnd', () => createCheckEnd({})],
    ['src/dacs/unpaid-reservation.mjs#createSellerVetRowState', () => createSellerVetRowState({})],
    ['src/dacs/unpaid-reservation.mjs#createUnpaidReservation', w => createUnpaidReservation({ admission: w.context.admission })],
    ['src/dacs/unpaid-reservation.mjs#createVetAddressEvidence', () => createVetAddressEvidence({})],
    ['src/dacs/signature-domain.mjs#createSignatureDomainLatch', () => createSignatureDomainLatch()],
    ['src/dacs/host-ownership.mjs#createHostOwnership', () => createHostOwnership({ release: never('release') })],
    ['src/host-effect-gate.mjs#createHostEffectGate', () => createHostEffectGate(never('the stop check'))],
    ['src/dacs/negotiation/scheduler.mjs#createTalkScheduler', () => schedulerWorld().start()],
    ['src/dacs/negotiation/purchase.mjs#createTalkPurchase', () => {
      const fn = never('purchase dependency');
      return createTalkPurchase({ talk: { withJob: fn, load: fn, compareAndSwap: fn }, lifecycle: { load: fn },
        directAgreement: fn, agent: { retainTalkAgreement: fn, transportAgreementOf: fn, saveAdoptedSession: fn, readAdoptedSession: fn },
        capabilityStore: { readCapabilityJob: fn, bindDelegatedAgreement: fn }, acquireLease: fn, readEnds: fn,
        readAcceptedPresentation: fn, readValuesDigest: fn, readAuthority: fn, readStop: fn, readPurchaseStop: fn,
        talkAllowed: fn, authorized: fn, verifyFinal: fn, verifyEndEvidence: fn, verifyTurn: fn, inspect: fn,
        releasePlace: fn, sendComplete: fn, wall: fn, elapsed: fn, startWall: 0 }).value;
    }],
    ['src/dacs/negotiation/commitment.mjs#createTalkCommitment', () => {
      const fn = never('commitment dependency');
      return createTalkCommitment({ talk: { withJob: fn, load: fn, compareAndSwap: fn }, lifecycle: { load: fn },
        directAgreement: fn, agent: { readAdoptedSession: fn, saveFinalizedSession: fn },
        provider: { readSource: fn, verifyAnchorReceipt: fn, submit: fn }, signBytes: fn, readListing: fn,
        readEnds: fn, readStop: fn, readPurchaseStop: fn, talkAllowed: fn, readJournal: fn,
        readPublishGates: fn, approveWrite: fn, readCeilings: fn, readNonce: fn, wall: fn, elapsed: fn, startWall: 0 }).value;
    }],
    ['src/dacs/negotiation/commitment-ports.mjs#openTalkCommitment', () => openTalkCommitment({})],
    ['src/dacs/negotiation/range-payment.mjs#createRangePaymentCheck', () => createRangePaymentCheck({ ports: never('payment ports') })],
    ['src/dacs/negotiation/private-delivery.mjs#createPrivateDeal', () => {
      const fn = never('private deal dependency');
      return createPrivateDeal({ boundAgreementHashOf: fn, resolveAgreement: fn });
    }],
    ['src/dacs/negotiation/order.mjs#buildFourHooks', () => buildFourHooks({ jobId: initial().jobId,
      getRow: never('row'), getRecord: never('record'), verifyFirstRead: never('first read') })],
    ['src/dacs/negotiation/order.mjs#openChannelSeed', () => openChannelSeed({ binding: { ...initial().binding, listingPin: { listingId: 'quote', version: 1, contentHash: 'c'.repeat(64) } } },
      { role: 'buyer' }, { role: 'seller' })],
    ['src/dacs/negotiation.mjs#createSellerTalk', () => {
      const fn = never('talk dependency');
      return createSellerTalk({ account: 'test', nodeKey: 'n', subnet: 'test', talk: { load: fn, withJob: fn },
        lifecycle: { load: fn }, entry: fn, act: fn, resume: fn, connectSocket: fn, listJobs: fn, processJob: fn,
        now: fn, setTimer: fn, clearTimer: fn, onError: fn }).value;
    }],
    ['src/dacs/negotiation/worker.mjs#runTalks', () => loop(runTalks)],
    ['src/dacs/negotiation/loop.mjs#runTalks', () => loop(runLoop)],
    ['src/dacs/negotiation/worker.mjs#createTalkWorker', () => {
      const fn = never('worker dependency');
      return createTalkWorker({ talk: { load: fn, compareAndSwap: fn, withJob: fn }, lifecycle: { load: fn },
        relay: { join: fn, received: fn }, directAgreement: fn, createLifecycleClient: fn, talkAllowed: fn,
        maySellerSign: fn, verifyOpening: fn, verifyReceipt: fn, verifyTurn: fn, verifyAgreementContribution: fn,
        mayCosign: fn, deadlineOf: fn, now: fn, wall: fn, elapsed: fn, startWall: 0, setTimer: fn, clearTimer: fn,
        onError: fn }).value;
    }],
    ['src/host-owned-work.mjs#createOwnedWork', () => createOwnedWork()],
    ['src/host-phases.mjs#createHostPhases', () => createHostPhases({ dataDirectory: '/never', gate: createHostEffectGate(never('the stop check')), writers: createOwnedWork() })],
    ['src/dacs/compensation-proof.mjs#createContextEffectEvidence', () => createContextEffectEvidence({ readRetained: async () => ({ status: 'absent' }) })],
    ['src/dacs/cosignature-answer.mjs#createCosignatureAnswer', () => createCosignatureAnswer({ effectBoundary: testEffectBoundary().effectBoundary })],
    ['src/dacs/agent-effect-signer.mjs#createAgentEffectSigner', (w) => createAgentEffectSigner({ effectBoundary: testEffectBoundary().effectBoundary, effectSigner: signer, durable: w.durable.store,
      pinVersion: TEST_BINDING.profile.pinVersion })],
    ['src/dacs/effect-boundary.mjs#createEffectBoundary', () => testEffectBoundary().effectBoundary],
    ['src/dacs/effect-history.mjs#createEffectHistory', () => createEffectHistory({ dataDirectory: directory() })],
    ['src/dacs/negotiation/host.mjs#openSellerNegotiation', () => openSellerNegotiation({
      lease: { dataDirectory: directory(), manualApprovalSignal: new AbortController().signal },
      config: { relay: { nodeKey: 'n', l2psUid: 'test' } },
      wire: { range: {}, now: Date.now, signer: { claim: seller.claim }, binding: { profile: {} } },
    })],
    ['src/dacs/negotiation/first-request.mjs#createFirstRequest', () => createFirstRequest({})],
    ['src/dacs/negotiation/answering.mjs#createTalkAnswers', () => {
      const fn = never('answer dependency'), store = () => ({ load: fn, create: fn, compareAndSwap: fn });
      return createTalkAnswers({ account: 'a'.repeat(64), relay: {}, settings: {}, wall: Date.now, ports: {}, talk: { ...store(), withJob: fn }, lifecycle: store(),
        authority: fn, runtime: fn, stopped: fn, signal: new AbortController().signal });
    }],
    ['src/dacs/negotiation/connection.mjs#createTalkConnection', () => {
      const fn = never('connection dependency');
      return createTalkConnection({ account: 'a'.repeat(64), relay: {}, wall: fn, now: fn, talk: {}, rows: new Map(), sign: fn, allowed: fn, push: fn, wake: fn, signal: new AbortController().signal });
    }],
    ['src/dacs/negotiation/agreement-step.mjs#createAgreementReader', () => {
      const fn = never('agreement dependency');
      return createAgreementReader({ talk: { load: fn }, lifecycle: { load: fn }, now: fn, talkAllowed: fn, readAuthority: fn, readEnds: fn });
    }],
    ['src/dacs/negotiation/closed-deal.mjs#createClosedDeal', () => createClosedDeal({ clock: {} })],
    ['src/dacs/seller-range-record.mjs#createRangeRecord', () => createRangeRecord({})],
    ['src/dacs/negotiation/authority.mjs#createSellerAuthority', () => createSellerAuthority()],
    ['src/dacs/negotiation/check-ports.mjs#createTalkCheckPorts', () => createTalkCheckPorts({
      talk: {}, read: never('read'), wire: { signer, store: {} },
      facts: { checks: never('checks'), listing: {}, agent: { readPayment: never('readPayment') } } })],
    ['src/dacs/negotiation/place-ports.mjs#createTalkPlacePorts', () => {
      const fn = never('place reader');
      return createTalkPlacePorts({ account: 'a'.repeat(64), seller: seller.claim, now: fn, readSession: fn, admissionRecord: fn, records: {}, lifecycle: { load: fn } });
    }],
    ['src/dacs/negotiation/reservations.mjs#createTalkReservations', () => createTalkReservations(() => null)],
    ['src/dacs/negotiation/store.mjs#createTalkStore', () => createTalkStore({ dataDirectory: directory() })],
    ['src/dacs/explicit-resume.mjs#createExplicitResume', () => createExplicitResume({ wire: { binding: TEST_BINDING, local: () => TEST_CONNECTION, now: () => 0 }, ledger: { claim: never('claim') } })],
    ['src/dacs/resume-proof-ledger.mjs#createResumeProofLedger', () => createResumeProofLedger({ dataDirectory: directory() })],
    ['src/dacs/operation-suspension.mjs#createOperationSuspensions', () => createOperationSuspensions({ dataDirectory: directory(), now: () => 0 })],
    ['src/dacs/effect-history.mjs#createAppendOnlyLanes', () => createAppendOnlyLanes({ dataDirectory: directory(), root: ['lanes'], parseRecord: JSON.parse, maxRecords: 1 })],
    ['src/dacs/seller-durable-state.mjs#createSellerDurableState', (w) => w.durable.store],
    ['src/dacs/seller-agent.mjs#createSellerAgent', (w) => w.agent.agent],
    // The agent's own settlement for a simulated fixture: its signer, anchors and durable state are the agent's, never called here.
    ['src/dacs/fixture-settlement.mjs#createFixtureSettlement', (w) => createFixtureSettlement({ listing: w.context.listing, anchors: w.agent.anchors, claim: seller.claim, sign: never('sign'),
      signEvidence: never('signEvidence'), commit: never('commit'), sessionFor: never('sessionFor'), now: () => 0 })],
    ['src/dacs/seller-effect-routes.mjs#createSellerEffectRoutes', () => createSellerEffectRoutes({ commitOnSignature: true })],
    ['src/dacs/commit-on-signature.mjs#signatureCommitmentAnchor', () => signatureCommitmentAnchor({ anchorAgreement: never('anchorAgreement'), onCreateAuthorized: never('onCreateAuthorized') }, signer, true)],
    ['src/dacs/purchase-protocol.mjs#commitmentReader', (w) => commitmentReader(w.agent.anchors, seller.claim)],
    ['src/dacs/payment-evidence-wallet-journal.mjs#createPaymentEvidenceWalletJournal', () => onClose(createPaymentEvidenceWalletJournal(journalOptions(directory(), 'evidence.sqlite')))],
    ['src/dacs/payment-evidence-wallet-journal.mjs#paymentEvidenceWalletJournalOf', () => {
      const journal = onClose(createPaymentEvidenceWalletJournal(journalOptions(directory(), 'evidence.sqlite')));
      return paymentEvidenceWalletJournalOf(journal.anchorEvidence);
    }],
    ['src/dacs/payment-evidence-wallet-journal.mjs#createSignedCreateJournal', () => onClose(createSignedCreateJournal({ ...journalOptions(directory(), 'creates.sqlite'), table: 'inventory_creates' }))],
    ['src/dacs/payment-evidence-replacements.mjs#createReplacements', () => createReplacements({ db: onClose(new Database(':memory:')), table: 'evidence_creates', now: () => 0, readState: never('readState') })],
    ['src/dacs/payment-create-admission.mjs#createPaymentAdmissions', () => createPaymentAdmissions(onClose(new Database(':memory:')))],
    ['src/dacs/confirmation-wait.mjs#evidenceConfirmation', () => evidenceConfirmation({ db: {}, locked: never('locked'), now: () => 0 }, { txHash: 'a'.repeat(64) })],
    ['src/dacs/payment-create-markers.mjs#createPaymentCreateMarkers', () => createPaymentCreateMarkers({ db: onClose(new Database(':memory:')), table: 'deliverable_creates', journalId: 'TEST-inventory' })],
    ['src/dacs/payment-ask-turns.mjs#createPaymentAskTurns', () => createPaymentAskTurns({ keepMs: 1 })],
    ['src/dacs/seller-start-share.mjs#createStartShare', () => {
      const db = onClose(new Database(':memory:'));
      db.exec('CREATE TABLE kit_challenges (nonce TEXT PRIMARY KEY, jobId TEXT NOT NULL, buyer TEXT NOT NULL, issuedAt INTEGER NOT NULL, expiresAt INTEGER NOT NULL, state TEXT NOT NULL)');
      return createStartShare({ db, now: () => 0, holdsPrice: never('holdsPrice'), maxStartsPerHour: 4 });
    }],
    ['src/dacs/payment-evidence-pass.mjs#createPaymentEvidencePass', () => createPaymentEvidencePass({ runCreate: never('runCreate'),
      adapter: Object.fromEntries(['approveAhead', 'signCreate', 'approveSendAhead', 'broadcast', 'readAccountNonce', 'readTransactionState'].map((name) => [name, never(name)])) })],
    ['src/dacs/deliverable-wallet-journal.mjs#createDeliverableWalletJournal', () => onClose(createDeliverableWalletJournal(journalOptions(directory(), 'deliverable.sqlite')))],
    ['src/dacs/deliverable-wallet-journal.mjs#deliverableJournalFor', () => {
      const journal = onClose(createDeliverableWalletJournal(journalOptions(directory(), 'deliverable.sqlite')));
      const capability = createNativeDemDeliveryCapability({ authority: 'TEST-inventory', submitAuthorized: journal.submitAuthorized, reconcile: never('reconcile'), read: never('read'), verifyReceipt: never('verifyReceipt') });
      return deliverableJournalFor(capability, journal.resume);
    }],
    ['src/dacs/native-payment-evidence-consumer.mjs#createNativePaymentEvidenceConsumer', () => {
      const journal = onClose(createPaymentEvidenceWalletJournal(journalOptions(directory(), 'evidence.sqlite')));
      return createNativePaymentEvidenceConsumer({ rpcUrl: 'http://127.0.0.1:9/', fetchImpl: never('a fetch'), anchorEvidence: journal.anchorEvidence, readSignedProjection: journal.readSignedProjection });
    }],
    ['src/dacs/native-dem-delivery-consumer.mjs#createNativeDemDeliveryCapability', () => createNativeDemDeliveryCapability({ authority: 'TEST-inventory', submitAuthorized: never('submit'), reconcile: never('reconcile'),
      read: never('read'), verifyReceipt: never('verifyReceipt') })],
    ['src/dacs/dem-delivery-context-consumer.mjs#createDemDeliveryContext', (w) => w.demContext],
    ['src/devnet-demo/late-write-watch.mjs#lateWriteWatchOpen', () => lateWriteWatchOpen(0, 1)],
    ['src/dacs/refused-payment-reports.mjs#openLateReports', (w) => openLateReports(sellerStoreInternals(w.context.store).db, 'TEST-job', 'TEST-binding')],
    ['src/private-directory.mjs#createPrivateDirectory', () => createPrivateDirectory(join(directory(), 'private'))],
    ['src/dacs/demos-sr2-adapter.mjs#createInMemoryDemosSr2Journal', () => createInMemoryDemosSr2Journal()],
    ['src/devnet-demo/node-chain-readers.mjs#createNodeChainReaders', () => createNodeChainReaders({ claim: () => seller.claim, chain: never('the finalized session') })],
    ['src/devnet-demo/node-chain-readers.mjs#createReadOnlyDemosSr2Journal', () => createReadOnlyDemosSr2Journal()],
    ['src/dacs/demos-sr2-adapter.mjs#createDemosSr2Adapter', () => createDemosSr2Adapter({ rpcUrl: 'http://127.0.0.1:9/', journal: createInMemoryDemosSr2Journal(), fetchImpl: never('a fetch') })],
    ['src/dacs/authority-reader.mjs#createSellerAuthorityReader', (w) => createSellerAuthorityReader({ connectionAuthority: never('the connection reader'), identityRecord: TP1_APPROVED_IDENTITY_RECORD,
      claim: seller.claim, listingPin: w.context.pin, bootstrap: { current: () => null }, retainedJob: () => null, participantImplementations: { entriesFor: () => [] } })],
    ['src/dacs/process-lease.mjs#takeLease', () => onClose(takeLease(directory()))],
    ['src/dacs/seller-state-holder.mjs#takeLease', () => takeStateLease(directory())],
    ['src/dacs/seller-transport-file.mjs#openTransportDatabase', () => { const parent = directory(), opened = openTransportDatabase(join(parent, 'transport.sqlite'), parent, false); onClose(opened.db); return opened; }],
    ['src/dacs/host-stages.mjs#openSellerStages', (w) => w.session.stages],
    ['src/devnet-demo/approval-hold.mjs#createApprovalHold', () => createApprovalHold(UNUSED_HOLD)],
    ['src/devnet-demo/approval-hold.mjs#takeApprovalHold', () => takeApprovalHold(createApprovalHold(UNUSED_HOLD))],
    ['src/devnet-demo/artifact-anchor.mjs#createDevnetDemoArtifactAnchor', (w) => w.anchor.open()],
    ['src/devnet-demo/artifact-projection-check.mjs#createAnchorProjectionChecker', () => createAnchorProjectionChecker({ owner: seller.address, sourceCapability: {} })],
    ['src/devnet-demo/native-delivery.mjs#createDevnetDemoDeliveryCapability', (w) => w.delivery],
    ['src/devnet-demo/buyer-access.mjs#createOperatorBuyerAccess', () => createOperatorBuyerAccess({ openBuyerAccess: false, custodyBuyer: seller.claim })],
    ['src/devnet-demo/deliverable.mjs#createDevnetPurchasedReportProducer', () => createDevnetPurchasedReportProducer({ producer: seller.claim, produce: async () => ({}) })],
    ['src/devnet-demo/never-signed-line.mjs#createNeverSignedProof', () => createNeverSignedProof({ journal: { entries: never('entries') }, pins: TP1_APPROVED_IDENTITY_RECORD,
      address: 'TEST-address', stateLock: { path: '/never', held: never('held') } })],
    ['src/devnet-demo/operator-approval.mjs#composeSellerApproval', (w) => composeSellerApproval({ mode: 'policy', policy: w.approval, manual: async () => true })],
    ['src/devnet-demo/operator-approval.mjs#createExactOperatorApproval', (w) => w.approval],
    ['src/devnet-demo/operator-approval.mjs#createSellerContextAdmission', () => createSellerContextAdmission({ evidencePath: join(directory(), 'approvals.jsonl'), sellerApproval: POLICY })],
    ['src/devnet-demo/party-vet-store.mjs#createInMemoryPartyVetStore', () => createInMemoryPartyVetStore()],
    ['src/devnet-demo/party-vet-store.mjs#openPartyVetStore', () => onClose(openPartyVetStore({ path: join(directory(), 'party.sqlite'), mode: 'create' }))],
    ['src/devnet-demo/seller-node-wallet.mjs#createSellerNodeWallet', (w) => w.nodeWallet.wallet],
    ['src/cli/seller-enrollment-source.mjs#createSellerEnrollmentSource', (w) => onClose(createSellerEnrollmentSource({ endpoint: 'https://rpc.example.invalid/',
      transportAuthority: 'TEST-inventory', fetchImpl: never('a fetch'), claim: seller.claim, listingPin: w.context.pin, trustedNode: trustedNodeFor(testOnlyNodeKey()) }))],
    ['src/cli/seller-composition.mjs#createSellerCapabilityFactory', () => createSellerCapabilityFactory(startConfig(directory()), { identity: {},
      now: never('now'), railAuthority: null, readDeploymentEvidence: never('readDeploymentEvidence'), enrollmentSourceFactory: never('enrollmentSourceFactory'), fetchImpl: never('a fetch') })],
    ['src/cli/seller-approvers.mjs#createSellerApprovers', async () => {
      const dataDirectory = directory();
      const approvers = await createSellerApprovers({ config: startConfig(dataDirectory), dataDirectory, claim: seller.claim, listing: fixtureListing(seller, { now: 0 }),
        buyerAccess: createOperatorBuyerAccess({ openBuyerAccess: true }), sellerSessions: { durableSessionOf: never('durableSessionOf') }, observePayment: never('observePayment'),
        artifactAuthority: 'TEST-inventory', manualApprovalSignal: new AbortController().signal, now: () => 0 });
      t.after(() => approvers.stop());
      return approvers;
    }],
    ['src/devnet-demo/testnet-listing-admission.mjs#createTestnetListingAdmissionLog', () => createTestnetListingAdmissionLog({ dataDirectory: directory() })],
    ['src/devnet-demo/testnet-listing-admission.mjs#createTestnetListingAdmission', () => createTestnetListingAdmission({ stage5: null, session: null, binding: null,
      observeIdentity: never('observeIdentity'), admissionLog: null })],
    ['src/cli/approval-channel.mjs#openApprovalChannel', async () => {
      const channel = await openApprovalChannel({ dataDirectory: directory(), signal: new AbortController().signal });
      t.after(() => channel.close());
      return channel;
    }],
    ['src/devnet-demo/create-operation.mjs#currentCreateOperation', () => runCreateOperation({ operationId: 'TEST-inventory-operation', operationClass: 'job-create',
      currentAuthorization: () => true, approvalRef: null, askWindowMs: () => 0 }, () => currentCreateOperation())],
    ['src/cli/service-producer.mjs#loadServiceProducer', () => loadServiceProducer({ kind: 'fixed-text', text: 'TEST inventory text' }, seller.claim)],
    ['src/devnet-demo/seller-enrollment-reader.mjs#openVerifiedEnrollmentReader', (w) => onClose(openVerifiedEnrollmentReader({ endpoint: 'https://rpc.example.invalid/',
      transportAuthority: 'TEST-inventory', fetchImpl: never('a fetch'), claim: seller.claim, listingPin: w.context.pin, trustedNode: trustedNodeFor(testOnlyNodeKey()) }))],
    ['src/devnet-demo/seller-purchase-source.mjs#sellerRecordsPurchaseResolver', () => sellerRecordsPurchaseResolver({ sessionOf: () => null, buyerAccess: createOperatorBuyerAccess({ openBuyerAccess: false, custodyBuyer: seller.claim }),
      now: () => 0, observePayment: never('observePayment') })],
    ['src/devnet-demo/seller-state-lock.mjs#acquireSellerBackupLock', () => acquireSellerBackupLock(directory())],
    ['src/devnet-demo/seller-state-lock.mjs#acquireSellerStateLock', (w) => w.nodeWallet.stateLock],
    ['src/devnet-demo/storage-write-recovery.mjs#storageWriteRpcSigner', () => storageWriteRpcSigner(signer, seller.claim)],
    ['src/devnet-demo/retained-create-recovery.mjs#createRetainedCreateRecovery', () => createRetainedCreateRecovery({ journal: never('journal'), sourceCapability: {}, runCreate: never('runCreate'),
      stopped: never('stopped'), qualify: never('qualify'), signRpc: never('signRpc'), claim: seller.claim, keyFor: never('keyFor'), projectionAuthentic: never('projectionAuthentic'), lane: 'TEST-lane' })],
    ['src/devnet-demo/locked-window.mjs#takeWindow', () => takeWindow({ get: async () => undefined, put: never('put'), compareAndPut: async () => {} },
      'approval', 'a'.repeat(64), { number: 1, hash: 'b'.repeat(64) }, 1, new AbortController().signal)],
    ['src/devnet-demo/signed-judge.mjs#signedHistoryReader', () => signedHistoryReader([])],
    ['src/devnet-demo/wallet-journal-room.mjs#createWalletJournalRoom', () => createWalletJournalRoom({ transportJournal: { usage: never('usage') },
      artifactJournal: { usage: never('usage') }, dataDirectory: '/never', artifactKinds: [] })],
    ['src/devnet-demo/write-exclusion.mjs#createWriteExclusionRule', () => createWriteExclusionRule({ hash: 'a'.repeat(64), nonce: 1, readRpc: never('readRpc'), readAccountNonce: never('readAccountNonce') })],
    ['src/util/immutable-readbacks.mjs#createImmutableReadbacks', () => createImmutableReadbacks()],
    ['src/host.mjs#startSellerHost', (w) => w.host],
  ];
}

/** The fixtures the builders share. */
async function sharedWorlds(t) {
  const vet = await orchestratorFixture(t);
  const session = await walletSessionWorld(t);
  const key = await countedKeyRoles(t);
  const wire = await wireWorld(t);
  const context = await contextWireWorld(t);
  const durable = await durableFixture(t);
  const agent = await agentFixture({ realStoreLayout: true });
  t.after(() => agent.close());
  const anchor = await anchorFixture();
  const nodeWallet = await sellerWalletWorld(t);
  const deliveryAnchor = { authority: 'TEST-inventory', writer: seller.claim, publish: never('publish'), read: async () => ({ status: 'absent' }), readRetained: async () => ({ status: 'absent' }), verifyReceipt: async () => 'valid' };
  const delivery = createDevnetDemoDeliveryCapability({ authority: deliveryAnchor.authority, anchor: deliveryAnchor });
  const demContext = createDemDeliveryContext({ authority: 'TEST-inventory', resolveBuyer: async () => null, resolveSeller: async () => null, ...HOST_CONTEXT_CALLBACKS });
  // The guard fixture's start passes a top-level `delegatedSessions`, so the host result carries the `sessions` capability the
  // returned-member classification covers.
  const hostWorld = await contextHostFixture(t, { startHost: (options) => startSellerHost({ ...options, delegatedSessions: { encryptionKey: new Uint8Array(32) } }) });
  const host = await hostWorld.start();
  const approval = createExactOperatorApproval({ maxTotalOs: '10000000000', evidencePath: join(privateDirectory(t), 'approvals.jsonl'), now: () => 0, sellerApproval: { mode: 'manual' },
    authorize: never('the operator') });
  return { vet, provider: vet.provider(), session, key, wire, context, durable, agent, anchor, nodeWallet, delivery, demContext, host, approval };
}

/** Map of every builder's key to the capability its constructor returned; a builder that fails rejects with its key. */
export async function returnedCapabilities(t, { onFailure = null } = {}) {
  const worlds = await sharedWorlds(t);
  const built = new Map();
  for (const [key, build] of capabilityBuilders(t)) {
    try { built.set(key, await build(worlds)); } catch (error) {
      if (onFailure === null) throw new Error(`TEST could not build ${key}`, { cause: error });
      onFailure(key, error);
    }
  }
  return built;
}
