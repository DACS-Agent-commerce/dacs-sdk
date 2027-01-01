// Child process for kit-operation-guard.test.mjs and kit-operation-switch.test.mjs: runs one named case against
// the real modules and prints its answer as one line of JSON. The parent starts it through runProbe
// (kit-guard-sites.mjs), which picks the held, admitted or no guard preload.
import fs from 'node:fs';
import https from 'node:https';
import tls from 'node:tls';
import { mkdtempSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contentHash } from '@kynesyslabs/dacs';
import { seller } from './protocol-fixture.mjs';
import { anchorFixture, recordCommitmentApprovals, signSdkCreate } from './anchor-isolated-fixture.mjs';
import { KEY_FORMAT, LOCAL, SELLER_SEED_BYTE, cryptoCalls, derivationDouble, discoveryPayload, importSellerKey, keyRecordBytes, mnemonicFor, testBinding, validateMnemonic, walletFor, wire } from './seller-key-fixture.mjs';

const WATCHED_FS_CALLS = ['openSync', 'mkdirSync', 'lstatSync', 'realpathSync', 'writeFileSync', 'readFileSync', 'readdirSync', 'statSync'];
const LOCAL_RECORD_DOMAIN = 'dacs-chatgpt-plugin:offline-seller-state:v1:';
const ARTIFACT_JOB = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const SECOND_JOB = '01ARZ3NDEKTSV4RRFFQ69G5FAX';
const [caseName, ...caseArguments] = process.argv.slice(2);

const refusalOf = async (run) => {
  try { await run(); return null; } catch (error) { return { name: error.name, code: error.code, entry: error.entry, message: error.message }; }
};
const privateTemporaryDirectory = () => realpathSync(mkdtempSync(join(tmpdir(), 'TEST-kit-guard-')));

async function startWithHostileOptions() {
  const fsCalls = [];
  let counting = false;
  for (const name of WATCHED_FS_CALLS) { const original = fs[name]; fs[name] = (...args) => { if (counting) fsCalls.push(name); return original(...args); }; }
  syncBuiltinESMExports();
  const { startSellerHost } = await import('../../src/host.mjs');
  const optionReads = [];
  const recorder = new Proxy({}, new Proxy({}, { get: (_target, trap) => (...args) => { optionReads.push(trap); return Reflect[trap](...args); } }));
  counting = true;
  const refusal = await refusalOf(() => startSellerHost(recorder));
  counting = false;
  return { refusal, optionReads, fsCalls };
}

async function concurrentStarts([dataDirectory]) {
  const { startSellerHost } = await import('../../src/host.mjs');
  const results = await Promise.all([startSellerHost({ dataDirectory }), startSellerHost({ dataDirectory })].map((started) => refusalOf(() => started)));
  return { results, entries: readdirSync(dataDirectory) };
}

async function namedGuardInputs() {
  const { startSellerHost } = await import('../../src/host.mjs');
  const { kitOperationAdmitted } = await import('../../src/kit-operation-guard.mjs');
  const options = { kitOperationGuard: 'testnet-tp1', guard: 'testnet-tp1', DACS_KIT_GUARD: 'testnet-tp1' };
  return { admitted: kitOperationAdmitted(), refusal: await refusalOf(() => startSellerHost(options)), argv: process.argv.slice(2), environment: process.env.DACS_KIT_GUARD };
}

async function guardValues() {
  const { assertKitOperationAdmitted, kitOperationAdmitted, setKitOperationGuardForTest } = await import('../../src/kit-operation-guard.mjs');
  const answers = [];
  for (const value of ['testnet-tp1', '', 'TESTNET-TP1', 'on', 'testnet-tp1 ', undefined, null, true, 1]) {
    setKitOperationGuardForTest(value);
    answers.push({ value: String(value), admitted: kitOperationAdmitted(), refusal: await refusalOf(() => assertKitOperationAdmitted('probe')) });
  }
  return answers;
}

async function fixtureAdmits() {
  const guard = await import('../../src/kit-operation-guard.mjs');
  const { startSellerHost } = await import('../../src/host.mjs');
  const refusal = await refusalOf(() => startSellerHost({}));
  return { exports: Object.keys(guard).sort(), guard: guard.KIT_OPERATION_GUARD, admitted: guard.kitOperationAdmitted(), startRefusal: refusal?.code ?? null, startMessage: refusal?.message };
}

// A pending signed CREATE whose publisher died before the source journal: a read would recover it by resending.
async function recoveryWorld() {
  const w = await anchorFixture({ signRpc: async () => 'TEST rpc authentication' }), resends = [];
  recordCommitmentApprovals(w);
  w.source.observeBinding = async () => {};
  w.source.binding = async () => ({ disposition: 'pending' });
  w.source.recoverStorageWrite = async ({ signedTransaction }) => { resends.push(structuredClone(signedTransaction)); };
  w.controls.request = async (request) => {
    const signedTransaction = await signSdkCreate(request.transaction);
    await w.journal.put('demo/wallet/lane', { stage: 'broadcast-started', hash: signedTransaction.hash, signedTransaction });
    throw new Error('TEST interrupted before source journal');
  };
  return { ...w, resends };
}

async function artifactReadRecovery() {
  const { setKitOperationGuardForTest } = await import('../../src/kit-operation-guard.mjs');
  const readWhile = async (guard) => {
    setKitOperationGuardForTest('testnet-tp1');
    const w = await recoveryWorld();
    await w.publish(w.open(), ARTIFACT_JOB).catch(() => null);
    const input = [...w.journal.rows.values()].find((row) => row.input).input;
    setKitOperationGuardForTest(guard);
    // A read rebroadcasts only when asked to and the caller's own check allows it.
    const read = await w.open().read(input, { resend: true, authorizeResend: async () => true });
    return { status: read.status, resends: w.resends.length, walletRequests: w.captured.length };
  };
  return { admitted: await readWhile('testnet-tp1'), off: await readWhile('off') };
}

async function effectEntries() {
  const effects = { signs: 0, sends: 0 };
  const signBytes = (bytes) => { effects.signs++; return seller.signBytes(bytes); };
  const directory = privateTemporaryDirectory();
  const refused = {}, readable = {}, refusedWithoutInput = {};
  const attempt = async (entry, run) => { refused[entry] = await refusalOf(run); };

  const { startSellerHost } = await import('../../src/host.mjs');
  const { createSellerAgent } = await import('../../src/dacs/seller-agent.mjs');
  const { createSellerChallengeLedger } = await import('../../src/dacs/seller-challenge-ledger.mjs');
  const { default: Database } = await import('better-sqlite3');
  const ledgerDb = new Database(':memory:');
  const never = (name) => () => { throw new Error(`the guard must refuse before ${name}`); };
  const ledger = createSellerChallengeLedger({ db: ledgerDb, transaction: never('the transaction'), now: never('the clock'), generation: 'guard-probe',
    sessionState: never('a terminal observation'), admissionCounts: never('the counts'), ready: never('readiness'), stopped: never('the stop check') });
  const { createSellerAgentClient, createSellerHttpHandler } = await import('../../src/dacs/seller-http.mjs');
  const { createSellerDurableState } = await import('../../src/dacs/seller-durable-state.mjs');
  const { createSignedCreateJournal, createPaymentEvidenceWalletJournal } = await import('../../src/dacs/payment-evidence-wallet-journal.mjs');
  const { createNativePaymentEvidenceConsumer } = await import('../../src/dacs/native-payment-evidence-consumer.mjs');
  const { nativeDemDeliverySubmitsOf, submitNativeDemDelivery } = await import('../../src/dacs/native-dem-delivery-consumer.mjs');
  const { signAnchorWrite } = await import('../../src/dacs/fixture-anchors.mjs');
  const { signatureCommitmentAnchor } = await import('../../src/dacs/commit-on-signature.mjs');
  const { createDevnetDemoAgreementContextProvider } = await import('../../src/devnet-demo/agreement-context.mjs');
  const { createDevnetDemoListingPublisher } = await import('../../src/devnet-demo/listing.mjs');
  const { createDevnetDemoDeliveryCapability } = await import('../../src/devnet-demo/native-delivery.mjs');
  const { storageWriteRpcSigner } = await import('../../src/devnet-demo/storage-write-recovery.mjs');
  const { createEffectBoundary } = await import('../../src/dacs/effect-boundary.mjs');
  const { createReservationAccounting, createReservationCoordinator } = await import('../../src/dacs/seller-reservation-accounting.mjs');
  const accounting = createReservationAccounting({ store: {}, now: () => 0,
    limits: { maxRecords: 1, maxJobs: 1, maxContextRecords: 1, maxNoncesPerBuyerPerWindow: 1 } });
  const coordinator = createReservationCoordinator({ accounting, capacity: { classify: never('classification'), recordExhaustion: never('the exhaustion record'),
    terminalSession: never('the terminal check'), flushTerminalObservations: never('the observation flush') },
    inspectOperation: never('the inspection') });

  await attempt('startSellerHost', () => startSellerHost({}));
  const { runListingPublish } = await import('../../src/cli/listing-publish.mjs');
  await attempt('runListingPublish', () => runListingPublish({ dataDirectory: directory, stdout: { write: () => { effects.sends++; } } }));
  const { postDirectoryHint } = await import('../../src/cli/directory-hint.mjs');
  const directoryHintNetwork = { lookups: 0, connects: 0, requests: 0, socketWrites: 0 };
  const request = https.request;
  https.request = (...args) => { directoryHintNetwork.requests++; return Reflect.apply(request, https, args); };
  const socketWrite = tls.TLSSocket.prototype.write;
  tls.TLSSocket.prototype.write = function countedWrite(...args) { directoryHintNetwork.socketWrites++; return Reflect.apply(socketWrite, this, args); };
  await attempt('postDirectoryHint', () => postDirectoryHint({ directoryOrigin: 'https://directory.example.invalid',
    hint: { primaryClaim: seller.claim, displayName: 'TEST probe', listingAnchors: [`stor-${'c'.repeat(40)}`] } },
  { resolveHost: () => { directoryHintNetwork.lookups++; return ['1.2.3.4']; }, connectTls: () => { directoryHintNetwork.connects++; throw new Error('TEST no connection'); } }));
  https.request = request;
  tls.TLSSocket.prototype.write = socketWrite;
  const { createSellerEnrollmentSource } = await import('../../src/cli/seller-enrollment-source.mjs');
  await attempt('createSellerEnrollmentSource', () => createSellerEnrollmentSource({ endpoint: 'https://rpc.example.invalid/', transportAuthority: 'TEST-probe',
    fetchImpl: () => { effects.sends++; }, claim: seller.claim, listingPin: { listingId: 'TEST-probe', version: 1, contentHash: 'b'.repeat(64) },
    trustedNode: { chainIdentity: 'c'.repeat(64), publicKey: 'A'.repeat(43) } }));
  const { createSellerCapabilityFactory } = await import('../../src/cli/seller-composition.mjs');
  await attempt('createSellerCapabilityFactory', () => createSellerCapabilityFactory({}, { now: () => 0, enrollmentSourceFactory: () => { effects.sends++; },
    fetchImpl: () => { effects.sends++; } }));
  const { runStart } = await import('../../src/cli/start.mjs');
  await attempt('runStart', () => runStart({ dataDirectory: directory, stdout: { write: () => { effects.sends++; } } }));
  const { createTestnetAdmission } = await import('../../src/cli/testnet-admission.mjs');
  await attempt('createTestnetAdmission', () => createTestnetAdmission({ sessionAdmission: {}, observeIdentity: () => { effects.sends++; },
    stdout: { write: () => { effects.sends++; } } }));
  await attempt('createSellerAgent', () => createSellerAgent({}));
  await attempt('issue', () => ledger.issue());
  ledgerDb.close();
  const { createContextAdmissionTransaction } = await import('../../src/dacs/seller-admission-transaction.mjs');
  const { createSellerTransportStore: createAdmissionStore, sellerStoreInternals } = await import('../../src/dacs/seller-transport-auth.mjs');
  const admissionStore = createAdmissionStore({ path: join(privateTemporaryDirectory(), 'transport.sqlite') });
  const { createPurchaseCapacity } = await import('../../src/dacs/seller-purchase-capacity.mjs');
  const capacity = createPurchaseCapacity({ store: admissionStore, now: never('the clock'), sessionState: sellerStoreInternals(admissionStore).sessionState });
  const admission = createContextAdmissionTransaction({ store: admissionStore, capacity, buyerCredentials: {}, policy: { reserve: never('the policy'), release: never('the policy') },
    effectEvidence: never('evidence'), inspectContextOutcome: never('the outcome inspection'), completeWire: never('the wire completion'),
    now: never('the clock'), ready: never('readiness'), stopped: never('the stop check'), deadlines: { policyMs: 10000 } });
  await attempt('begin', () => admission.begin());
  await attempt('runningCheck', () => admission.runningCheck());
  await attempt('reserveContext', () => admission.reserveContext());
  await attempt('compensate', () => admission.compensate());
  await attempt('recheckBuyer', () => admission.recheckBuyer());
  admissionStore.close();
  await attempt('createSellerHttpHandler', () => createSellerHttpHandler({}));
  await attempt('createSellerAgentClient', () => createSellerAgentClient({}));
  refusedWithoutInput.createSellerAgent = await refusalOf(() => createSellerAgent());
  refusedWithoutInput.createSellerHttpHandler = await refusalOf(() => createSellerHttpHandler({}, null));
  refusedWithoutInput.createSellerAgentClient = await refusalOf(() => createSellerAgentClient());
  await attempt('reserveAccounted', () => accounting.reserveAccounted({}));
  await attempt('reserveCoordinated', () => coordinator.reserveCoordinated({}));
  await attempt('createNativePaymentEvidenceConsumer', () => createNativePaymentEvidenceConsumer({ anchorEvidence: async () => { effects.sends++; } }));
  await attempt('createDevnetDemoAgreementContextProvider', () => createDevnetDemoAgreementContextProvider({}));
  await attempt('signAnchorWrite', () => signAnchorWrite(signBytes, 'logical', 'hash'));
  await attempt('submitNativeDemDelivery', () => submitNativeDemDelivery({}, {}));
  await attempt('signatureCommitmentAnchor', () => signatureCommitmentAnchor({ onCreateAuthorized: () => { effects.sends++; }, anchorAgreement: async () => { effects.sends++; } }, {}, true).anchorAgreement({}));
  const probeBoundary = createEffectBoundary({ assertLocalEffectAdmission: () => {}, stopped: () => { effects.sends++; return false; }, binding: { profile: { pinVersion: 'probe' }, localDigest: 'probe' }, currentLocal: () => ({}),
    history: { read: async () => { effects.sends++; return []; }, append: async () => { effects.sends++; } }, clock: { now: () => 0, after: () => () => {} },
    suspensions: { latest: async () => { effects.sends++; return null; }, suspend: async () => { effects.sends++; }, resumeIfLatest: async () => { effects.sends++; return null; } } });
  // The publisher is built with an issued runCreate over the probe boundary, so its call, not its construction, reaches the guard.
  const { createSellerCreatePass } = await import('../../src/devnet-demo/create-pass.mjs');
  const probeSession = { acquireConnectionFence: async () => { effects.sends++; }, effectPass: () => { effects.sends++; }, runInEffectPass: async () => { effects.sends++; } };
  const { runCreate } = createSellerCreatePass({ effectBoundary: probeBoundary, session: probeSession, stopped: () => false, feeCeilingOs: null, clock: { now: () => 0 } });
  await attempt('createDevnetDemoListingPublisher', () => createDevnetDemoListingPublisher({ sign: signBytes, scanOwnListings: async () => [], loadRailResolution: async () => null, runCreate,
    anchor: { publish: async () => { effects.sends++; }, read: async () => { effects.sends++; }, verifyReceipt: async () => { effects.sends++; } } })({}));
  const { resumeDevnetDemoListingPublication } = await import('../../src/devnet-demo/listing.mjs');
  await attempt('resumeDevnetDemoListingPublication', () => resumeDevnetDemoListingPublication({ logicalAddress: 'dacs4:probe',
    anchor: { resumeRetained: async () => { effects.sends++; }, read: async () => { effects.sends++; }, verifyReceipt: async () => { effects.sends++; } } }));
  await attempt('effectBoundary', () => probeBoundary.pass({}, () => { effects.signs++; }, () => { effects.sends++; }));
  await attempt('storageWriteRpcSigner', () => storageWriteRpcSigner({ claim: 'writer', sign: signBytes }, 'writer')('message'));
  const { createSellerNodeWallet } = await import('../../src/devnet-demo/seller-node-wallet.mjs');
  await attempt('createSellerNodeWallet', () => createSellerNodeWallet({ dataDirectory: directory, keyRecord: new Uint8Array(1) }));
  // The payment-evidence pass has no construction guard; each effect member refuses before its runCreate or adapter is reached.
  const { createPaymentEvidencePass } = await import('../../src/dacs/payment-evidence-pass.mjs');
  const evidenceAdapter = Object.fromEntries(['approveAhead', 'signCreate', 'approveSendAhead', 'broadcast', 'readAccountNonce', 'readTransactionState']
    .map((name) => [name, async () => { effects.sends++; }]));
  const evidencePass = createPaymentEvidencePass({ runCreate: async () => { effects.signs++; }, adapter: evidenceAdapter });
  for (const member of ['approveAhead', 'signCreate', 'approveSendAhead', 'broadcast']) await attempt(`paymentEvidence.${member}`, () => evidencePass[member]({}, {}));
  const { createSellerWalletSession } = await import('../../src/devnet-demo/seller-wallet-session.mjs');
  await attempt('createSellerWalletSession', () => createSellerWalletSession({ loadKeyRecord: () => { effects.signs++; } }));

  const delivery = { authority: 'TEST-native', writer: seller.claim, publish: async () => { effects.sends++; }, read: async () => ({ status: 'absent' }), readRetained: async () => ({ status: 'absent' }), verifyReceipt: async () => 'valid' };
  await attempt('createDevnetDemoDeliveryCapability.submit', () => nativeDemDeliverySubmitsOf(createDevnetDemoDeliveryCapability({ authority: delivery.authority, anchor: delivery })).submit({}));

  // The store keeps signing its own local records while off (a new store, and each authenticated record it creates or updates); record what it signs so the test can show those carry the local-record domain and that the kit sends nothing.
  const signsBeforeStore = effects.signs; // every refusal above must have signed nothing
  const storeSignatures = [];
  const storeSign = (bytes) => { storeSignatures.push(Buffer.from(bytes).toString().startsWith(LOCAL_RECORD_DOMAIN)); return signBytes(bytes); };
  const store = await createSellerDurableState({ dir: directory, integritySigner: { claim: seller.claim, sign: storeSign }, listingPin: { contentHash: 'a'.repeat(64) } });
  const storeSignaturesAtOpen = [...storeSignatures];
  store.retainContext({ probe: 'local write while off' });
  const storeSignaturesAfterWrite = [...storeSignatures];
  effects.signs = 0; // the refusals below must add none
  readable.durableState = typeof store.retainContext;
  await attempt('signOnce', () => store.signOnce('signature:probe', Buffer.from('bytes'), (bytes) => { effects.signs++; return signBytes(bytes); }));
  // A complete request with a valid external writer signature: only the guard can stop it before it keeps an intent and writes.
  const { anchorWriteMessage } = await import('../../src/dacs/fixture-anchors.mjs');
  const anchorAddress = 'dacs4:probe:anchor', anchorArtifact = { probe: 'artifact' };
  const anchorStore = { write: async () => { effects.sends++; }, read: async () => { effects.sends++; return { status: 'absent' }; } };
  const authorize = () => seller.signBytes(Buffer.from(anchorWriteMessage(anchorAddress, contentHash(anchorArtifact)))).toString('base64url');
  await attempt('anchor', () => store.withJob(ARTIFACT_JOB, () => store.anchor({ jobId: ARTIFACT_JOB, logicalAddress: anchorAddress, artifact: anchorArtifact, anchors: anchorStore, authorize })));
  readable.anchorIntentKept = store.hasAnchor(anchorAddress);
  // The refusal does not depend on the request's shape: no request at all is still the guard's refusal.
  refusedWithoutInput.anchor = await refusalOf(() => store.withJob(SECOND_JOB, () => store.anchor()));
  store.close?.();

  const journalOptions = (name) => ({ path: join(directory, name), signCreate: async () => { effects.signs++; }, broadcast: async () => { effects.sends++; }, readAccountNonce: async () => { effects.sends++; }, readTransactionState: async () => { effects.sends++; }, readNetworkInfo: async () => { effects.sends++; } });
  const evidence = createPaymentEvidenceWalletJournal(journalOptions('evidence.sqlite'));
  await attempt('anchorEvidence', () => evidence.anchorEvidence({}));
  await attempt('reconcilePaymentEvidence', () => evidence.reconcilePaymentEvidence({}));
  await attempt('ensureEvidence', () => evidence.ensureEvidence({}));
  readable.signedProjection = await evidence.readSignedProjection({ logicalAddress: 'dacs4:evidence:probe' });
  evidence.close();
  // Without `anchorEvidence` the consumer only reads, so it stays constructible while off.
  readable.evidenceConsumerWithoutAnchor = typeof createNativePaymentEvidenceConsumer({ rpcUrl: 'http://127.0.0.1:9/', fetchImpl: never('a fetch') }).readEvidence;
  const other = createSignedCreateJournal({ ...journalOptions('other.sqlite'), table: 'probe_creates' });
  await attempt('guardedCreate', () => other.guardedCreate({}, { resume: false }));
  other.close();

  // Opening a key is not an effect and works while off; the key it returns signs nothing.
  const { openSellerKey } = await importSellerKey();
  const keyFile = join(directory, 'seller.key');
  writeFileSync(keyFile, keyRecordBytes(mnemonicFor(SELLER_SEED_BYTE)), { mode: 0o600 });
  const sellerKey = await openSellerKey({ filePath: keyFile, dataDirectory: directory, keyFormat: KEY_FORMAT, listingSeller: walletFor(SELLER_SEED_BYTE).claim,
    validateMnemonic, derive: derivationDouble().derive });
  const keySignaturesBefore = cryptoCalls.signs;
  await attempt('sellerKey.sign', () => sellerKey.sign(Buffer.from('bytes')));
  // A read-only discovery role refuses a `ready: true` document while off, and still signs `ready: false` (the control).
  const discoveryBinding = await testBinding();
  const discoveryRole = () => sellerKey.readOnlyAnswerSigner({ purpose: 'discovery', binding: discoveryBinding, local: LOCAL });
  await attempt('sellerKey.readOnlyAnswerSigner', async () => (await discoveryRole()).sign(wire.discoverySigningBytes(discoveryPayload(discoveryBinding, { ready: true }))));
  const keySignatures = cryptoCalls.signs - keySignaturesBefore;
  await (await discoveryRole()).sign(wire.discoverySigningBytes(discoveryPayload(discoveryBinding)));
  readable.readyFalseSigned = cryptoCalls.signs - keySignaturesBefore - keySignatures;
  sellerKey.close();

  // Making a delegated key is not an effect and works while off; signing with it refuses before any row is read.
  const { openDelegatedCustody } = await import('../../src/dacs/seller-delegated-keys.mjs');
  const { createSellerTransportStore } = await import('../../src/dacs/seller-transport-auth.mjs');
  const { buyer: probeBuyer } = await import('./protocol-fixture.mjs');
  const { sha256Hex } = await import('@kynesyslabs/dacs');
  const custodyStore = createSellerTransportStore({ path: join(directory, 'delegated-keys.sqlite'), delegatedKeys: true });
  const listingPin = { listingId: 'TEST-guard-probe', version: 1, contentHash: sha256Hex('TEST guard probe') };
  const custody = openDelegatedCustody({ store: custodyStore, lockHeld: () => true, stopped: () => false, closing: () => false, now: () => 1,
    encryptionKey: new Uint8Array(32).fill(9), seller: seller.claim, listingPin });
  custody.sessions.begin({ jobId: ARTIFACT_JOB, buyer: probeBuyer.claim, listingPin, expiresAt: 2 });
  const delegatedSignaturesBefore = cryptoCalls.signs;
  await attempt('sellerDelegatedKey.sign', () => custody.internals.signDelegatedRequest({ jobId: ARTIFACT_JOB, request: {}, generation: 0, lease: custody.hostLease }));
  const delegatedKeySignatures = cryptoCalls.signs - delegatedSignaturesBefore;
  custodyStore.close();

  const anchors = await anchorFixture();
  await attempt('publish', () => anchors.publish(anchors.open(), ARTIFACT_JOB));
  const { LISTING_RESUME_ACTION } = await import('../../src/devnet-demo/artifact-anchor.mjs');
  await attempt('resumeRetained', () => anchors.open().resumeRetained({ logicalAddress: 'dacs4:probe', artifactKind: 'Listing', explicit: LISTING_RESUME_ACTION,
    currentAuthorization: () => { effects.sends++; return true; } }));
  readable.anchorRead = (await anchors.open().read({ logicalAddress: 'dacs4:probe', artifactKind: 'FinalityCommitmentRecord', artifact: {} }).catch((error) => ({ error: error.code ?? error.name }))).error ?? 'answered';
  return { refused, refusedWithoutInput, signsBeforeStore, storeSignaturesAtOpen, storeSignaturesAfterWrite, readable, effects, keySignatures, delegatedKeySignatures, walletRequests: anchors.captured.length, anchorJournalRows: anchors.journal.rows.size,
    directoryHintNetwork };
}

// One group of kit-guard-admitted-worlds.mjs, admitted or held as the preload registered the guard: the mode is read from the
// loaded guard module, never from an argument. With no guard preload the guard module has no setter and the mode is 'shipped':
// the worlds are built and called as admitted, and the shipped constants alone decide. `clientStates` is the client's purchase
// admission seen before each target; shipped, it is read through the client's own readers, which kit-guard-client-shipped.mjs
// linked before any fixture, and `shippedClient` is what they read once every fixture of the group has loaded. A second
// argument 'client-seam' marks a shipped child started with the client admitted through its test seam (runProbe's
// `clientSeam`): its client is read as an admitted child's is. The answer is serialised before the group's cleanups run, in
// reverse order, whether or not a target failed.
async function admittedGroup([name, client]) {
  const guard = await import('../../src/kit-operation-guard.mjs');
  const shipped = typeof guard.setKitOperationGuardForTest !== 'function';
  const mode = shipped ? 'shipped' : guard.kitOperationAdmitted() ? 'admitted' : 'held';
  const readsShipped = shipped && client !== 'client-seam';
  const clientState = readsShipped ? null : await import('../../../dacs-client/src/dacs/purchase-admission-state.mjs');
  const { purchaseActionsAdmitted } = await import('../../../dacs-client/src/public-admission.mjs');
  const { shippedClientAdmission } = readsShipped ? await import('./kit-guard-client-shipped.mjs') : {};
  const clientRead = () => (readsShipped ? Object.values(shippedClientAdmission()).join(':') : `${clientState.PURCHASE_ADMISSION}:${purchaseActionsAdmitted()}`);
  const { ADMITTED_GROUPS } = await import('./kit-guard-admitted-worlds.mjs');
  const cleanups = [], controls = {}, clientStates = new Set();
  const after = (cleanup) => cleanups.push(cleanup);
  // The context stands in for a node:test context in the fixtures a group copies: `after` and `mock.method` collect their cleanups here.
  const mock = { method: (object, name, implementation) => { const original = object[name]; object[name] = implementation; after(() => { object[name] = original; }); } };
  const context = { guard: shipped ? 'admitted' : mode, shipped, setGuard: guard.setKitOperationGuardForTest, after, mock, controls, noteClient: () => clientStates.add(clientRead()) };
  try {
    const entries = await ADMITTED_GROUPS[name].run(context);
    const shippedClient = readsShipped ? shippedClientAdmission() : undefined;
    return JSON.parse(JSON.stringify({ group: name, guard: mode, clientStates: [...clientStates], shippedClient, controls, entries }));
  } finally { for (const cleanup of cleanups.reverse()) await cleanup(); }
}

// The shipped constants alone: the client's two admission readers, which kit-guard-client-shipped.mjs linked before anything
// else, and the kit's guard, with no seam and no fixture in the child.
async function shippedConstants() {
  const { KIT_OPERATION_GUARD, kitOperationAdmitted } = await import('../../src/kit-operation-guard.mjs');
  const { shippedClientAdmission } = await import('./kit-guard-client-shipped.mjs');
  return { client: shippedClientAdmission(), kit: { guard: KIT_OPERATION_GUARD, admitted: kitOperationAdmitted() } };
}

const CASES = { startWithHostileOptions, concurrentStarts, namedGuardInputs, guardValues, fixtureAdmits, artifactReadRecovery, effectEntries, admittedGroup, shippedConstants };
process.stdout.write(JSON.stringify(await CASES[caseName](caseArguments)) + '\n');
