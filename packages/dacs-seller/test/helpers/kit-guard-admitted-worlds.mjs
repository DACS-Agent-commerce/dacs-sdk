// Valid worlds for the kit operation guard's entries, one group per world: each group builds its world, makes the valid call
// of each entry it owns and measures it. Run by kit-guard-probe.mjs's `admittedGroup` case under the admitted or the held
// preload. Admitted, every target runs as is and the guard never changes. Held, an entry whose world must first cross a guarded
// entry (`issued`) is set up while the fixture setter admits, and the guard is set off before the target call; the other
// entries are set up and called off. Every module is imported inside a run, so the module itself links no hook-installing
// fixture. `signs` and `sends` count the world's own signer and its broadcast, publish or write doubles across the target call.
// The group of kit-guard-admitted-worlds-vet-pair.mjs, the groups of kit-guard-admitted-worlds-capabilities.mjs, then those of kit-guard-admitted-worlds-payments.mjs, then those of
// kit-guard-admitted-worlds-start-resume.mjs, then those of kit-guard-admitted-worlds-withheld-recorded.mjs, follow this file's own in
// ADMITTED_GROUPS.
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CAPABILITY_AND_COMMAND_GROUPS } from './kit-guard-admitted-worlds-capabilities.mjs';
import { PAYMENT_EVIDENCE_GROUPS } from './kit-guard-admitted-worlds-payments.mjs';
import { START_AND_RESUME_GROUPS } from './kit-guard-admitted-worlds-start-resume.mjs';
import { WITHHELD_AND_RECORDED_GROUPS } from './kit-guard-admitted-worlds-withheld-recorded.mjs';
import { VET_PAIR_GROUPS } from './kit-guard-admitted-worlds-vet-pair.mjs';
import { privateDirectory, target } from './kit-guard-world-target.mjs';

const ARTIFACT_JOB = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
// The commitment fixture's config members that are not host options (host-lifecycle.test.mjs drops the same ones).
const NOT_HOST_OPTIONS = ['durableDirectory', 'commitOnSignature', 'nativeArtifactAnchor', 'vetMode', 'challengeLedger'];

// The host and its parts: a factory-form host start over host-lifecycle.test.mjs's commitment fixture, a seller agent over the
// isolated agent fixture, an HTTP handler over the challenge-route world answering one signed challenge request, and an
// unauthenticated loopback client whose one read reaches a bounded JSON transport double.
async function hostGroup(context) {
  const { commitmentFixture, paymentEvidenceFor, withoutPaymentEvidence } = await import('./commitment-fixture.mjs');
  const { hostAuthority } = await import('./kit-wallet-session.mjs');
  const { proxyListener } = await import('./listener-host.mjs');
  const { FIXTURE_ENDPOINT } = await import('./wire-buyer.mjs');
  const { agentFixture } = await import('./seller-agent-isolated-fixture.mjs');
  const { agentSigning } = await import('./agent-signing.mjs');
  const { CHALLENGE_PATH, challengeWorld } = await import('./challenge-route-fixture.mjs');
  const { exchange } = await import('./d5-http-fixture.mjs');
  const { KIT_TP1_VET_MODE, startSellerHost } = await import('../../src/host.mjs');
  const { createSellerAgent } = await import('../../src/dacs/seller-agent.mjs');
  const { createSellerAgentClient, createSellerHttpHandler } = await import('../../src/dacs/seller-http.mjs');
  const counts = { signs: 0, sends: 0 };
  const entries = {};
  entries.startSellerHost = await target(context, counts, { issued: true,
    prepare: async () => {
      const { config } = await commitmentFixture(context, { vetMode: KIT_TP1_VET_MODE, publicEndpoint: FIXTURE_ENDPOINT });
      // The host fixes the Vet mode, builds its own ledger and takes the native anchor as its artifact anchor.
      const hostConfig = Object.fromEntries(Object.entries(config).filter(([key]) => !NOT_HOST_OPTIONS.includes(key)));
      const options = { ...withoutPaymentEvidence(hostConfig), artifactAnchor: config.nativeArtifactAnchor, listener: proxyListener() };
      return { dataDirectory: privateDirectory(context), buildCapabilities: async (lease) => ({ ...options, ...paymentEvidenceFor(lease), ...hostAuthority() }) };
    },
    call: async (options) => { const host = await startSellerHost(options); const listening = typeof host.url === 'string'; await host.close(); return { listening, closed: true }; } });
  entries.createSellerAgent = await target(context, counts, { issued: true,
    prepare: async () => { const f = await agentFixture({ memory: true, anchorRows: [] }); context.after(() => f.close()); return f; },
    call: async (f) => {
      const agent = await createSellerAgent({ ...f.config, ...agentSigning(f.config.signer) });
      context.after(() => agent.close());
      return { receivesProposals: typeof agent.receiveProposal === 'function' };
    } });
  entries.createSellerHttpHandler = await target(context, counts, { issued: true, prepare: async () => {
    const w = await challengeWorld(context);
    return { w, request: await w.sign() };
  }, call: async ({ w, request }) => {
    const handler = createSellerHttpHandler(w.agent, { context: w.route, wire: w.makeWire() });
    return { status: (await exchange(handler, { url: CHALLENGE_PATH, header: request.header, text: request.text })).status };
  } });
  // A read, so the transport double counts its calls apart from `sends`.
  let reads = 0;
  const transport = async () => { reads++; return new Response(JSON.stringify({ ok: true }), { headers: { 'content-type': 'application/json' } }); };
  entries.createSellerAgentClient = await target(context, counts, { call: async () => {
    const client = createSellerAgentClient({ url: 'http://127.0.0.1:9', fetchImpl: transport });
    return { answer: await client.agreementState('TEST-transport-identity'), reads };
  } });
  return entries;
}

// The context admission transaction, the challenge ledger and the reservation coordinator over one real transport store and wire
// journal (helpers/reservation-accounting-fixture.mjs), with the policy and wire-completion doubles of
// context-admission-transaction.test.mjs. Each issued target prepares its own job, the same way admitted and held.
async function admissionGroup(context) {
  const { BASE_REQUIREMENT, canonicalize, generateCanonicalJobId, identityBundleHash, sha256Hex } = await import('@kynesyslabs/dacs');
  const { inspectWireOperation } = await import('@kynesyslabs/dacs/wire');
  const fixture = await import('./reservation-accounting-fixture.mjs');
  const { FIXTURE_PROFILE } = await import('./wire-authority-fixture.mjs');
  const { SELLER_PROFILE } = await import('../../src/dacs/session-admission.mjs');
  const { createContextAdmissionTransaction } = await import('../../src/dacs/seller-admission-transaction.mjs');
  const { createPurchaseCapacity } = await import('../../src/dacs/seller-purchase-capacity.mjs');
  const { createReservationCoordinator } = await import('../../src/dacs/seller-reservation-accounting.mjs');
  const { sellerStoreInternals } = await import('../../src/dacs/seller-transport-auth.mjs');
  const job = (index) => generateCanonicalJobId({ timestamp: fixture.T0, entropy: Buffer.alloc(10, index) });
  const terminalJob = job(0x99), buyer = fixture.BUYER.claim, seller = fixture.SELLER.claim;
  const f = await fixture.accountingFixture(context, { leaveCapacityToTest: true, maxContextRecords: 20, contextStartLimits: { maxStartsPerHour: 20, maxStartsPerBuyerPerHour: 20 },
    contextSessionState: ({ jobId }) => (jobId === terminalJob ? 'finalised' : null) });
  const store = f.store(), internals = sellerStoreInternals(store), counts = { signs: 0, sends: 0 };
  const capacity = createPurchaseCapacity({ store, now: f.now, sessionState: internals.sessionState });
  const admission = createContextAdmissionTransaction({ store, buyerCredentials: {}, policy: { reserve: async () => null, release: async () => {} }, capacity,
    effectEvidence: async (row) => [row.vetAddresses.buyer, row.vetAddresses.seller].map((address) => ({ address, kind: 'no-intent' })),
    inspectContextOutcome: () => ({ state: 'none' }), completeWire: () => {}, now: f.now, ready: () => true, stopped: () => false, deadlines: { policyMs: 10000 } });
  const coordinator = createReservationCoordinator({ accounting: store.reservationAccounting, capacity, inspectOperation: (operation) => inspectWireOperation(f.journal, operation) });
  // A context admission input over a fresh challenge, as context-admission-transaction.test.mjs prepares one.
  const prepare = (index) => {
    const jobId = job(index), challengeScopeHash = sha256Hex('challenge-scope');
    const { sessionNonce: nonce } = store.challenges.issue({ jobId, buyer }, challengeScopeHash);
    const bundle = { presentedBy: buyer, sessionNonce: nonce, presentation: { proof: 'TEST-fixture' } }, bundleHash = identityBundleHash(bundle);
    const attempt = { nonce, jobId, buyer, challengeScopeHash, presentationHash: sha256Hex(canonicalize(bundle)), path: 'context' };
    const { owner } = store.challenges.attempt(attempt);
    const accepted = { buyerBundleText: canonicalize(bundle), buyerBundleHash: bundleHash, admission: { disposition: 'admitted', jobId, buyer, buyerBundleHash: bundleHash,
      listingPin: fixture.PIN, participants: [{ role: 'buyer', claim: buyer, ...SELLER_PROFILE }, { role: 'seller', claim: seller, ...SELLER_PROFILE }] },
    firstAdmission: { challengeExpiresAt: f.now() + 600000, generatedAt: f.now(), checkedAt: f.now() } };
    return { jobId, nonce, owner, accepted, seller, buyer, listingPin: fixture.PIN, contextScopeHash: sha256Hex(canonicalize({ agreement: 'context-scope' })),
      presentationHash: attempt.presentationHash, sellerBundlePresentedBy: seller, delegationExpiresAt: f.now() + 3600000, purchaseProfile: FIXTURE_PROFILE };
  };
  let wireAttempt = -1;
  const reserveWire = async () => Object.freeze({ state: 'new', operationId: sha256Hex('wire-operation'), attempt: ++wireAttempt, leaseUntil: f.now() + 300000 });
  const begun = async (index) => { const input = prepare(index); await admission.begin(input); return input; };
  const running = async (index) => { const input = await begun(index); return { input, capability: await admission.reserveContext(input.jobId, reserveWire) }; };
  const stateOf = (jobId) => admission.admissionRecord(jobId)?.state ?? null;
  const entries = {};
  entries.issue = await target(context, counts, { call: () => ({ issued: typeof store.challenges.issue({ jobId: job(0x10), buyer }, sha256Hex('challenge-scope')).sessionNonce === 'string' }) });
  entries.begin = await target(context, counts, { issued: true, prepare: () => prepare(0x11), call: async (input) => { await admission.begin(input); return { state: stateOf(input.jobId) }; } });
  entries.runningCheck = await target(context, counts, { issued: true, prepare: () => running(0x22),
    call: ({ input, capability }) => ({ running: admission.runningCheck(input.jobId, capability.attempt, capability.rev) }) });
  entries.reserveContext = await target(context, counts, { issued: true, prepare: () => begun(0x33),
    call: async (input) => { await admission.reserveContext(input.jobId, reserveWire); return { state: stateOf(input.jobId) }; } });
  entries.complete = await target(context, counts, { issued: true, prepare: () => running(0x44),
    call: async ({ input, capability }) => { await capability.complete({ status: 200, text: '{"disposition":"present"}' }); return { state: stateOf(input.jobId) }; } });
  entries.compensate = await target(context, counts, { issued: true, prepare: () => begun(0x55),
    call: async (input) => { await admission.compensate(input.jobId, 'd'); return { state: stateOf(input.jobId) }; } });
  entries.recheckBuyer = await target(context, counts, { issued: true, prepare: () => begun(0x56),
    call: async input => { await admission.recheckBuyer(input.jobId, input.accepted.buyerBundleHash); return { state: stateOf(input.jobId) }; } });
  const { createSellerDirectedVet } = await import('../../src/dacs/seller-directed-vet.mjs');
  const { createOwnRecord } = await import('../../../../dist/agent/directedVet/ownRecord.js');
  const { expectedEvaluations } = await import('../../../../dist/identity/presentationContract.js');
  const { createInMemoryPartyVetStore } = await import('../../src/devnet-demo/party-vet-store.mjs');
  const { inCodeSessionRegistry } = await import('./session-registry-fixture.mjs');
  // The check needs the job's own recipe snapshot, which the host reads before it decides.
  const vetReady = async () => { const { input } = await running(0x66); return { input, registry: await inCodeSessionRegistry(input.jobId) }; };
  entries.sellerDirectedVet = await target(context, counts, { issued: true, prepare: vetReady, call: async ({ input, registry }) => {
    const session = { job: input.jobId, parties: { buyer, seller }, profile: sha256Hex('profile'), chain: sha256Hex('chain') };
    // As a real two-sided Listing asks: a DID does not meet an empty requirement.
    const requirements = { sellerAboutBuyer: BASE_REQUIREMENT, buyerAboutSeller: BASE_REQUIREMENT };
    const evaluation = expectedEvaluations(session, requirements).evaluations.sellerAboutBuyer;
    const vet = createSellerDirectedVet({ createOwnRecord, store: createInMemoryPartyVetStore(), admission, purchaseOpen() {}, buyerListed() {}, now: f.now });
    const bundle = { bundleVersion: '1', presentedBy: buyer, presentedAt: f.now(), sessionNonce: input.nonce, claims: [{ ref: buyer }],
      presentation: { kind: 'per-claim', signatures: [{ ref: buyer, signature: 'A'.repeat(86) }] } };
    const result = await vet.decide({ session, requirements, registry, presented: { for: evaluation, challenge: sha256Hex('challenge'), bundle } });
    return { decision: result.row.body.overallDecision };
  } });
  entries.reserveAccounted = await target(context, counts, { call: async () => ({ state: (await f.reserve(f.args())).state }) });
  entries.reserveCoordinated = await target(context, counts, { prepare: async () => ({ ...(await f.admit(f.payload({ jobId: fixture.JOB2 }))), newJob: true, contextStart: false,
    paymentTx: null, retainedWork: false }), call: async (request) => ({ state: (await coordinator.reserveCoordinated(request)).state }) });
  entries.terminalSession = await target(context, counts, { call: () => internals.terminalSession(terminalJob) });
  return entries;
}

// The payment-evidence and Deliverable wallet journals over one scripted account (helpers/payment-evidence-wallet-chain.mjs), as
// payment-evidence-wallet-journal.test.mjs and deliverable-wallet-journal.test.mjs open them. Reconcile and ensure read a CREATE
// the journal already anchored; their setup anchors it (a repeat once the anchor target applied it).
async function journalGroup(context) {
  const { evidenceInput, deliverableInput, walletChain } = await import('./payment-evidence-wallet-chain.mjs');
  const { readInactiveForkNetworkInfo } = await import('./network-info.mjs');
  const { createPaymentEvidenceWalletJournal } = await import('../../src/dacs/payment-evidence-wallet-journal.mjs');
  const { createDeliverableWalletJournal } = await import('../../src/dacs/deliverable-wallet-journal.mjs');
  const { withDirectPaymentCreate } = await import('../../src/dacs/seller-payment-resume.mjs');
  const directory = privateDirectory(context), node = walletChain(), counts = { signs: 0, sends: 0 };
  const options = (name) => ({ path: join(directory, name), readTimeoutMs: 200, readNetworkInfo: readInactiveForkNetworkInfo,
    signCreate: async (asked) => { counts.signs++; return node.signCreate(asked); },
    broadcast: async ({ txHash }) => { counts.sends++; node.land(txHash); },
    readAccountNonce: async () => ({ nonce: node.accountNonce(), blockHeight: node.accountNonce() }),
    readTransactionState: async ({ txHash }) => ({ state: node.transactionState(txHash), checkedThroughBlock: node.accountNonce() }) });
  const evidence = createPaymentEvidenceWalletJournal(options('evidence.sqlite'));
  const deliverable = createDeliverableWalletJournal(options('deliverable.sqlite'));
  context.after(() => { evidence.close(); deliverable.close(); });
  const input = evidenceInput(node.claim), anchored = () => evidence.anchorEvidence(input);
  const statusOf = async (answer) => ({ status: (await answer).status });
  return {
    anchorEvidence: await target(context, counts, { call: () => statusOf(evidence.anchorEvidence(input)) }),
    reconcilePaymentEvidence: await target(context, counts, { issued: true, prepare: anchored, call: () => statusOf(evidence.reconcilePaymentEvidence(input)) }),
    ensureEvidence: await target(context, counts, { issued: true, prepare: anchored,
      call: () => statusOf(evidence.ensureEvidence({ ...input, expectedJournalId: evidence.journalId })) }),
    guardedCreate: await target(context, counts, {
      call: () => { const created = deliverableInput(node.claim);
        return statusOf(withDirectPaymentCreate({ jobId: created.jobId }, () => deliverable.submitAuthorized(
          { ...created, paymentCreateAdmission: 'direct', expectedJournalId: deliverable.journalId }, () => true))); } }),
  };
}

// The payment-evidence consumer built over the Node wallet's own source capability and pinned endpoint (node-wallet-composition.test.mjs
// builds it so), its reads answered by native-payment-evidence-consumer.test.mjs's readback, with a counted anchorEvidence; native delivery over delivery-capabilities.test.mjs's report and anchor doubles; the signature-commitment
// wrapper over an anchor double; and one writer signature that the local anchor fixture accepts.
async function evidenceGroup(context) {
  const { ARTIFACT_SEPARATORS, contentHash, paymentEvidenceAddress, signComponentArtifact } = await import('@kynesyslabs/dacs');
  const { JOB, NOW, buyer, protocolFixture, seller } = await import('./protocol-fixture.mjs');
  const { readbackFixture } = await import('./sr2-readback-fixture.mjs');
  const { FIXTURE_SIGNED_NONCE } = await import('./confirmed-native-transfer-fixture.mjs');
  const { localAnchor, signAnchorWrite } = await import('./local-anchor-fixture.mjs');
  const { createNativePaymentEvidenceConsumer } = await import('../../src/dacs/native-payment-evidence-consumer.mjs');
  const { nodeConnection, privateDataDirectory, walletOptions } = await import('./seller-node-wallet-world.mjs');
  const { productionObserveIdentity, registeredSource } = await import('./sr2-live-fixture.mjs');
  const { acquireSellerStateLock } = await import('../../src/devnet-demo/seller-state-lock.mjs');
  const { createSellerNodeWallet } = await import('../../src/devnet-demo/seller-node-wallet.mjs');
  const { nativeDemDeliverySubmitsOf, submitNativeDemDelivery } = await import('../../src/dacs/native-dem-delivery-consumer.mjs');
  const { signatureCommitmentAnchor } = await import('../../src/dacs/commit-on-signature.mjs');
  const { createDevnetPurchasedReportProducer } = await import('../../src/devnet-demo/deliverable.mjs');
  const { createDevnetDemoDeliveryCapability } = await import('../../src/devnet-demo/native-delivery.mjs');
  const counts = { signs: 0, sends: 0 };
  const f = await protocolFixture();
  const json = (value) => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json', 'x-dacs-simulation': 'fixture' } });
  const observed = { ...f.observed, txHash: f.observed.txHash.replace(/^0x/, '') };
  const artifact = await signComponentArtifact({ evidenceVersion: '1', jobId: f.agreement.jobId, phase: 'pay-dem', outcome: 'success', observedAt: NOW,
    paymentTxRefs: [{ kind: 'demos', ...observed }], paymentAmount: { amount: '2.5', currency: 'DEM' }, settlementFinality: { model: 'bft-final', finalityObservedAt: NOW } },
  ARTIFACT_SEPARATORS.SettlementEvidence, { algorithm: 'ed25519', signer: seller.claim, sign: seller.signBytes });
  const readback = readbackFixture({ logicalAddress: paymentEvidenceAddress(f.agreement.jobId, 'demos-native:DEM', 2), artifact, metadata: { artifactKind: 'SettlementEvidence' },
    respond: async (url, init) => {
      if (new URL(url).pathname !== '/') return undefined;
      const { message, data } = JSON.parse(init.body).params[0];
      if (message === 'getTransactionStatus') return json({ result: 200, response: { state: 'included', blockNumber: observed.blockNumber } });
      if (message === 'getTxByHash') return json({ result: 200, response: { hash: observed.txHash, status: 'confirmed', blockNumber: observed.blockNumber, content: { type: 'native', from: buyer.address, from_ed25519_address: buyer.address,
        to: seller.address, amount: '2500000000', nonce: FIXTURE_SIGNED_NONCE, data: ['native', { nativeOperation: 'send', args: [seller.address, '2500000000'] }] } } });
      if (message === 'getBlockByNumber' && data.blockNumber === observed.blockNumber) return json({ result: 200, response: { number: observed.blockNumber, status: 'confirmed',
        content: { timestamp: NOW / 1000, ordered_transactions: [observed.txHash] } } });
      return undefined;
    } });
  const entries = {};
  // The wallet is built through the guarded composition, so a held child builds it while admitted and turns the guard off before the target.
  entries.createNativePaymentEvidenceConsumer = await target(context, counts, { issued: true, prepare: async () => {
    const directory = privateDataDirectory(context), connection = await nodeConnection(), stateLock = await acquireSellerStateLock(directory);
    context.after(async () => { await connection.owner.close(); stateLock.release(); });
    const wallet = await createSellerNodeWallet(await walletOptions({ connection, directory, stateLock }));
    context.after(() => wallet.close());
    return { ...connection, wallet };
  }, call: async (world) => {
    const sourceCapability = registeredSource(world, { fixture: readback });
    const consumer = createNativePaymentEvidenceConsumer({ rpcUrl: sourceCapability.pins.endpoint, sourceCapability, binding: world.admission.binding,
      observeIdentity: productionObserveIdentity(world), now: () => NOW, anchorEvidence: async () => { counts.sends++; } });
    const read = await consumer.readEvidence({ agreement: f.agreement, writer: seller.claim, ...observed, committedAt: NOW - 1000, signedProjection: readback.signed, answerProjectionOnly: true });
    // Only the source branch accepts the wallet's pinned, non-loopback endpoint.
    return { disposition: read.disposition, nodeRead: readback.calls.length > 0, pinnedEndpoint: consumer.rpcOrigin === new URL(sourceCapability.pins.endpoint).origin };
  } });
  const report = createDevnetPurchasedReportProducer({ producer: seller.claim, produce: () => 'TEST purchased report' })({ agreement: f.agreement, listing: f.listing, settlementId: 'TEST-settlement' });
  const deliveryBinding = { jobId: JOB, payloadHash: contentHash(report), agreementHash: report.agreementHash, listing: report.listing, fulfilmentId: 'TEST-fulfilment' };
  const delivery = { jobId: JOB, seller: seller.claim, logicalAddress: `dacs4:deliverable:${JOB}`, receiptContentHash: contentHash(report), settlementId: report.settlementId,
    listing: report.listing, fulfilmentId: 'TEST-fulfilment', agreementHash: report.agreementHash, deliveryBinding, report };
  const retained = { status: 'present', artifact: report, deliveryBinding, receipt: { writer: seller.claim, transactionRef: { value: 'TEST-write' }, blockRef: { timestamp: NOW } } };
  const anchor = { authority: 'TEST-native', writer: seller.claim, read: async () => retained, readRetained: async () => retained, verifyReceipt: async () => 'valid',
    publish: async () => { counts.sends++; return { status: 'present', receipt: { transactionRef: { value: 'TEST-write' } } }; } };
  const capability = createDevnetDemoDeliveryCapability({ authority: anchor.authority, anchor });
  entries.submitNativeDemDelivery = await target(context, counts, { call: async () => ({ status: (await submitNativeDemDelivery(capability, delivery)).status }) });
  entries['createDevnetDemoDeliveryCapability.submit'] = await target(context, counts, { call: async () => ({ status: (await nativeDemDeliverySubmitsOf(capability).submit(delivery)).status }) });
  const agreementAnchor = { onCreateAuthorized() {}, async anchorAgreement() { counts.sends++; return 'TEST anchored'; } };
  entries.signatureCommitmentAnchor = await target(context, counts, { call: async () => ({
    anchored: await signatureCommitmentAnchor(agreementAnchor, { async commitOnSignature() {} }, true).anchorAgreement({ artifact: f.agreement }) }) });
  entries.signAnchorWrite = await target(context, counts, { call: async () => {
    const logicalAddress = `dacs4:evidence:${JOB}`, written = { TEST: 'anchored artifact' };
    const writerSignature = signAnchorWrite((bytes) => { counts.signs++; return seller.signBytes(bytes); }, logicalAddress, contentHash(written));
    const receipt = await localAnchor({ now: () => NOW }).write({ logicalAddress, artifact: written, writer: seller.claim, writerSignature });
    return { receipt: receipt.state };
  } });
  return entries;
}

// The Vet provider over helpers/bilateral-vet-fixture.mjs, which resolves one buyer context, and the Listing publisher over
// signed-listing.test.mjs's anchor double, which signs and publishes one Listing. Each is built with an issued runCreate
// (helpers/agent-signing.mjs's testRunCreate); held, the pass is issued while admitted and only the constructor runs off.
async function agreementGroup(context) {
  const { contentHash, ed25519Sign, privateKeyFromSeed, publicKeyFromSeed, rawPublicKey, storAddress } = await import('@kynesyslabs/dacs');
  const { FIXTURE_FINALITY, FIXTURE_SUBSTRATE, anchorWriteMessage, fixtureWriteHash, verifyFixtureReceipt } = await import('../../src/dacs/fixture-anchors.mjs');
  const { fixtureListing } = await import('../fixtures/listings.mjs');
  const { testRunCreate } = await import('./agent-signing.mjs');
  const { fixture } = await import('./bilateral-vet-fixture.mjs');
  const { createDevnetDemoAgreementContextProvider } = await import('../../src/devnet-demo/agreement-context.mjs');
  const { createDevnetDemoListingPublisher } = await import('../../src/devnet-demo/listing.mjs');
  const NOW = 1_780_000_000_000, privateKey = privateKeyFromSeed(new Uint8Array(32).fill(17));
  const address = `0x${Buffer.from(rawPublicKey(publicKeyFromSeed(new Uint8Array(32).fill(17)))).toString('hex')}`;
  const wallet = { claim: `did:demos:agent:${address.slice(2)}`, signBytes: (bytes) => Buffer.from(ed25519Sign(bytes, privateKey)) };
  const published = { sign: 0, publish: 0 };
  let vet = null;
  const counts = { get signs() { return (vet?.controls.signs ?? 0) + published.sign; }, get sends() { return (vet?.records.size ?? 0) + published.publish; } };
  const createDevnetDemoAgreementContextProviderEntry = await target(context, counts, { issued: true, prepare: () => { vet = fixture(); return vet; }, call: async (w) => {
    const provider = createDevnetDemoAgreementContextProvider(w.config);
    return { disposition: (await provider.resolveBuyer(w.input(), { writable: () => true })).disposition };
  } });
  // The anchor double of signed-listing.test.mjs: it keeps what it publishes and answers a fixture receipt over it.
  let kept;
  const receiptFor = (logicalAddress, artifact) => {
    const hash = contentHash(artifact), writerSignature = wallet.signBytes(Buffer.from(anchorWriteMessage(logicalAddress, hash))).toString('base64url');
    return { receiptVersion: '1', substrate: FIXTURE_SUBSTRATE, finalityProfile: FIXTURE_FINALITY, logicalAddress, nativeAddress: storAddress(logicalAddress), contentHash: hash,
      transactionRef: { kind: 'fixture-sr2-write', value: fixtureWriteHash({ logicalAddress, contentHash: hash, writer: wallet.claim, writerSignature }) }, writer: wallet.claim,
      state: 'finalized', observationDisposition: 'established', observedAt: NOW, blockRef: { id: 'TEST-block', height: '1', timestamp: NOW }, evidence: { kind: 'fixture-writer-signature', value: writerSignature } };
  };
  const anchor = {
    async publish(input) { published.publish++; kept = { status: 'present', artifact: structuredClone(input.artifact), receipt: receiptFor(input.logicalAddress, input.artifact) }; return structuredClone(kept); },
    async read() { return structuredClone(kept); },
    async verifyReceipt(input) { return verifyFixtureReceipt({ receipt: input.receipt, logicalAddress: input.logicalAddress, hash: contentHash(input.artifact), expectedWriter: wallet.claim }); },
  };
  const railAuthority = () => ({ trustPhase: 'PA-1', trustPolicyAcceptsPA1: true, registry: { state: 'not-used', entries: [], definitions: [] },
    inCodeDefinitions: [{ railId: 'demos-native:DEM', railVersion: 1, phaseHandler: 'pay-dem', governanceAnchoring: 'in-code', signatureValid: true }] });
  const draft = Object.fromEntries(Object.entries(fixtureListing(wallet, { now: NOW })).filter(([key]) => key !== 'signature'));
  const createDevnetDemoListingPublisherEntry = await target(context, counts, { issued: true, prepare: () => testRunCreate().runCreate, call: async (runCreate) => {
    const publish = createDevnetDemoListingPublisher({ anchor, sign: (bytes) => { published.sign++; return wallet.signBytes(bytes); }, scanOwnListings: async () => ({ status: 'ok', anchors: [] }),
      loadRailResolution: railAuthority, runCreate });
    const result = await publish(draft);
    return { listingPinned: contentHash(result.listing) === result.listingPin.contentHash };
  } });
  return { createDevnetDemoAgreementContextProvider: createDevnetDemoAgreementContextProviderEntry, createDevnetDemoListingPublisher: createDevnetDemoListingPublisherEntry };
}

// The artifact anchor over helpers/anchor-isolated-fixture.mjs with its default wallet answer, which captures the request without
// signing, and an issued runCreate; and the storage-write RPC signer over the fixture seller. For publish, `signs` counts signed
// rows in the source journal and `sends` counts the wallet requests it captured; the unsigned anchor-journal row it leaves is
// checked separately as `unsignedRows`, and a publish that refuses after adding any anchor-journal row is reported as
// `publish_left_journal_row` instead of its own refusal. `fixture` (optional) replaces the anchor fixture.
async function anchorGroup(context, { fixture } = {}) {
  const { seller } = await import('./protocol-fixture.mjs');
  const anchorFixture = fixture ?? (await import('./anchor-isolated-fixture.mjs')).anchorFixture;
  const { testRunCreate } = await import('./agent-signing.mjs');
  const { storageWriteRpcSigner } = await import('../../src/devnet-demo/storage-write-recovery.mjs');
  let w = null;
  const unsignedRows = () => [...w.journal.rows.values()].filter((row) => row.stage === 'unsigned').length;
  const published = { get signs() { return w?.sourceJournal.rows.size ?? 0; }, get sends() { return w?.captured.length ?? 0; } };
  const publish = await target(context, published, { issued: true,
    prepare: async () => { w = await anchorFixture(); w.controls.runCreate = testRunCreate().runCreate; return { anchor: w.open(), unsigned: unsignedRows(), rows: w.journal.rows.size }; },
    call: async ({ anchor, unsigned, rows }) => {
      let result;
      try { result = await w.publish(anchor, ARTIFACT_JOB); } catch (error) {
        if (w.journal.rows.size !== rows) throw Object.assign(new Error('publish refused but left a row in the anchor journal'), { code: 'publish_left_journal_row' });
        throw error;
      }
      return { status: result.status, unsignedRows: unsignedRows() - unsigned, capturedRequests: w.captured.length };
    } });
  const signed = { signs: 0, sends: 0 };
  const rpcSigner = storageWriteRpcSigner({ claim: seller.claim, sign: (bytes) => { signed.signs++; return seller.signBytes(bytes); } }, seller.claim);
  const storageWriteRpcSignerEntry = await target(context, signed, { call: async () => ({ hexSignature: /^0x[0-9a-f]{128}$/.test(await rpcSigner('TEST exact RPC bytes')) }) });
  return { publish, storageWriteRpcSigner: storageWriteRpcSignerEntry };
}

// The seller Node wallet over helpers/seller-node-wallet-world.mjs's scripted node, connection and options, and the production
// wallet-session port over helpers/seller-wallet-session-world.mjs; `finalize` runs on a port that world built while admitted.
// The wallet's one request crosses the client's purchase gate. The client admission is left to the probe's preload: the wallet
// target sets none, so a child started without the preload sees the client held. Both fixture modules install the client
// hook, so they load here.
async function walletGroup(context) {
  const { keyRecordBytes, nodeConnection, privateDataDirectory, replayNode, walletOptions } = await import('./seller-node-wallet-world.mjs');
  const { portOptions, walletSessionWorld } = await import('./seller-wallet-session-world.mjs');
  const { acquireSellerStateLock } = await import('../../src/devnet-demo/seller-state-lock.mjs');
  const { createSellerNodeWallet } = await import('../../src/devnet-demo/seller-node-wallet.mjs');
  const { createSellerWalletSession } = await import('../../src/devnet-demo/seller-wallet-session.mjs');
  let node = null;
  const counts = { signs: 0, get sends() { return node?.broadcasts.length ?? 0; } };
  const createSellerNodeWalletEntry = await target(context, counts, { prepare: async () => {
    const directory = privateDataDirectory(context), connection = await nodeConnection(); node = connection.node;
    const stateLock = await acquireSellerStateLock(directory);
    context.after(async () => { await connection.owner.close(); stateLock.release(); });
    return walletOptions({ connection, directory, stateLock });
  }, call: async (options) => {
    const wallet = await createSellerNodeWallet(options);
    context.after(() => wallet.close());
    // One request through the wallet the client gate checks (node-wallet-composition.test.mjs refuses it while the client is held).
    const answer = await wallet.walletFactory().request({ method: 'sign', params: ['TEST-message'] });
    return { address: typeof wallet.address === 'string', clientRequestAnswered: answer !== undefined };
  } });
  const createSellerWalletSessionEntry = await target(context, counts, { prepare: () => { node = replayNode(); return portOptions(node, async () => keyRecordBytes()); }, call: async (options) => {
    const port = createSellerWalletSession(options);
    context.after(() => port.close());
    return { finalize: typeof port.finalize === 'function' };
  } });
  const finalizeEntry = await target(context, counts, { issued: true, prepare: async () => { const world = await walletSessionWorld(context); node = world.node; return world; },
    call: async (world) => ({ finalized: typeof (await world.finalize()).session === 'object' }) });
  return { createSellerNodeWallet: createSellerNodeWalletEntry, createSellerWalletSession: createSellerWalletSessionEntry, 'sellerWalletSession.finalize': finalizeEntry };
}

// The durable store's two guarded entries over a private directory: its integrity signer is not counted, the signer handed to
// signOnce is, and the anchor double counts its writes.
async function stateGroup(context) {
  const { contentHash } = await import('@kynesyslabs/dacs');
  const { NOW, seller } = await import('./protocol-fixture.mjs');
  const { localAnchor } = await import('./local-anchor-fixture.mjs');
  const { createSellerDurableState } = await import('../../src/dacs/seller-durable-state.mjs');
  const { anchorWriteMessage } = await import('../../src/dacs/fixture-anchors.mjs');
  const store = await createSellerDurableState({ dir: privateDirectory(context), integritySigner: { claim: seller.claim, sign: seller.signBytes }, listingPin: { contentHash: 'a'.repeat(64) } });
  context.after(() => store.close());
  const anchors = localAnchor({ now: () => NOW });
  const counts = { signs: 0, get sends() { return anchors.writes.length; } };
  const bytes = Buffer.from('TEST guard world bytes');
  const signOnce = await target(context, counts, { call: async () => {
    const signature = await store.withJob(ARTIFACT_JOB, () => store.signOnce('signature:probe', bytes, (signed) => { counts.signs++; return seller.signBytes(signed); }));
    return { signatureMatches: Buffer.from(signature).equals(Buffer.from(seller.signBytes(bytes))) };
  } });
  const logicalAddress = 'dacs4:probe:anchor', artifact = { probe: 'artifact' };
  // A valid external writer signature over the anchor write, so only the guard can stop the write.
  const authorize = () => seller.signBytes(Buffer.from(anchorWriteMessage(logicalAddress, contentHash(artifact)))).toString('base64url');
  const anchor = await target(context, counts, { call: async () => {
    const receipt = await store.withJob(ARTIFACT_JOB, () => store.anchor({ jobId: ARTIFACT_JOB, logicalAddress, artifact, anchors, authorize }));
    return { receipt: receipt.state, hasAnchor: store.hasAnchor(logicalAddress) };
  } });
  return { signOnce, anchor };
}

// A pass over the kit's effect boundary with a real history and suspension store, built as helpers/effect-boundary-fixture.mjs
// builds it without its guard setter; the pass's signer and transport are the counted doubles.
async function boundaryGroup(context) {
  const { TP1_APPROVED_IDENTITY_RECORD, bindTp1Profile } = await import('@kynesyslabs/dacs/wire');
  const { createEffectBoundary } = await import('../../src/dacs/effect-boundary.mjs');
  const { createEffectHistory } = await import('../../src/dacs/effect-history.mjs');
  const { createOperationSuspensions } = await import('../../src/dacs/operation-suspension.mjs');
  const { fakeClock, FEE_CEILING_OS, SIGNED_BYTES } = await import('./effect-boundary-fixture.mjs');
  const { TEST_CONNECTION, authorityReader } = await import('./wire-authority-fixture.mjs');
  const counts = { signs: 0, sends: 0 };
  const dataDirectory = privateDirectory(context), clock = fakeClock();
  const binding = await bindTp1Profile({ record: TP1_APPROVED_IDENTITY_RECORD, local: { ...TEST_CONNECTION }, readAuthority: authorityReader() });
  const boundaryOver = (bound) => createEffectBoundary({ stopped: () => false, binding: bound, currentLocal: () => ({ ...TEST_CONNECTION }), assertLocalEffectAdmission: () => {},
    feeCeilingOs: FEE_CEILING_OS, history: createEffectHistory({ dataDirectory }), clock, suspensions: createOperationSuspensions({ dataDirectory, now: () => clock.now() }) });
  const op = (operationId) => ({ operationId, lane: `lane-${operationId}`, kind: 'native-transaction', paidWrite: true, debitOs: '1000', approvalRef: null, k1Rev: null,
    pinVersion: binding.profile.pinVersion });
  const pass = (boundary, operationId) => boundary.pass(op(operationId), () => { counts.signs++; return SIGNED_BYTES; }, () => { counts.sends++; return 'accepted'; });
  const effectBoundary = await target(context, counts, { call: async () => ({ transmitted: (await pass(boundaryOver(binding), 'op-1')).answer }) });
  if (context.guard === 'admitted') context.controls.copiedBinding = await target(context, counts, { call: () => pass(boundaryOver(structuredClone(binding)), 'op-2') });
  return { effectBoundary };
}

// The seller key's two guarded roles over a key file, as the off-state probe opens it; every node:crypto signature is counted.
async function keyGroup(context) {
  const { KEY_FORMAT, LOCAL, SELLER_SEED_BYTE, cryptoCalls, derivationDouble, discoveryPayload, importSellerKey, keyRecordBytes, mnemonicFor, testBinding, validateMnemonic, walletFor,
    wire } = await import('./seller-key-fixture.mjs');
  const { openSellerKey } = await importSellerKey();
  const directory = privateDirectory(context), keyFile = join(directory, 'seller.key');
  writeFileSync(keyFile, keyRecordBytes(mnemonicFor(SELLER_SEED_BYTE)), { mode: 0o600 });
  const sellerKey = await openSellerKey({ filePath: keyFile, dataDirectory: directory, keyFormat: KEY_FORMAT, listingSeller: walletFor(SELLER_SEED_BYTE).claim, validateMnemonic,
    derive: derivationDouble().derive });
  context.after(() => sellerKey.close());
  const counts = { get signs() { return cryptoCalls.signs; }, sends: 0 };
  const binding = await testBinding();
  const discovery = async (bound) => (await sellerKey.readOnlyAnswerSigner({ purpose: 'discovery', binding: bound, local: LOCAL }))
    .sign(wire.discoverySigningBytes(discoveryPayload(binding, { ready: true })));
  const sign = await target(context, counts, { call: async () => ({ signatureBytes: (await sellerKey.sign(Buffer.from('TEST guard world bytes'))).length }) });
  const readOnlyAnswerSigner = await target(context, counts, { call: async () => ({ readyTrueSignatureBytes: (await discovery(binding)).length }) });
  if (context.guard === 'admitted') context.controls.copiedBinding = await target(context, counts, { call: () => discovery(structuredClone(binding)) });
  return { 'sellerKey.sign': sign, 'sellerKey.readOnlyAnswerSigner': readOnlyAnswerSigner };
}

// A delegated session key made for one job, signing that job's request; every node:crypto signature is counted. Making the key is not
// an effect, so it is made the same way in both guard states.
async function delegatedKeyGroup(context) {
  const { cryptoCalls } = await import('./seller-key-fixture.mjs');
  const { openDelegatedCustody } = await import('../../src/dacs/seller-delegated-keys.mjs');
  const { createSellerTransportStore } = await import('../../src/dacs/seller-transport-auth.mjs');
  const { LIFETIME_MS, NOW, PIN, buyer, jobOf, requestFor, seller } = await import('./delegated-custody-fixture.mjs');
  const directory = privateDirectory(context), jobId = jobOf(1), expiresAt = NOW + LIFETIME_MS;
  const store = createSellerTransportStore({ path: join(directory, 'delegated-keys.sqlite'), delegatedKeys: true });
  context.after(() => store.close());
  const custody = openDelegatedCustody({ store, lockHeld: () => true, stopped: () => false, closing: () => false, now: () => NOW,
    encryptionKey: new Uint8Array(32).fill(9), seller: seller.claim, listingPin: PIN });
  custody.sessions.begin({ jobId, buyer: buyer.claim, listingPin: PIN, expiresAt });
  const counts = { get signs() { return cryptoCalls.signs; }, sends: 0 };
  const sign = await target(context, counts, { call: () => ({ signatureBytes: Buffer.from(custody.internals.signDelegatedRequest({ jobId, request: requestFor({ jobId }, expiresAt),
    generation: 0, lease: custody.hostLease }).signature, 'base64url').length }) });
  return { 'sellerDelegatedKey.sign': sign };
}

/** The guard's valid worlds by group, each `{ entries, run }`; `run(context)` resolves `{ <entry>: { refusal, outcome, signs, sends } }`. */
export const ADMITTED_GROUPS = Object.freeze({
  host: { entries: ['startSellerHost', 'createSellerAgent', 'createSellerHttpHandler', 'createSellerAgentClient'], run: hostGroup },
  admission: { entries: ['issue', 'begin', 'runningCheck', 'reserveContext', 'complete', 'compensate', 'recheckBuyer', 'sellerDirectedVet', 'reserveAccounted', 'reserveCoordinated', 'terminalSession'], run: admissionGroup },
  state: { entries: ['signOnce', 'anchor'], run: stateGroup },
  journal: { entries: ['anchorEvidence', 'reconcilePaymentEvidence', 'ensureEvidence', 'guardedCreate'], run: journalGroup },
  evidence: { entries: ['createNativePaymentEvidenceConsumer', 'submitNativeDemDelivery', 'createDevnetDemoDeliveryCapability.submit', 'signatureCommitmentAnchor', 'signAnchorWrite'],
    run: evidenceGroup },
  agreement: { entries: ['createDevnetDemoAgreementContextProvider', 'createDevnetDemoListingPublisher'], run: agreementGroup },
  boundary: { entries: ['effectBoundary'], run: boundaryGroup },
  anchor: { entries: ['publish', 'storageWriteRpcSigner'], run: anchorGroup },
  wallet: { entries: ['createSellerNodeWallet', 'createSellerWalletSession', 'sellerWalletSession.finalize'], run: walletGroup },
  key: { entries: ['sellerKey.sign', 'sellerKey.readOnlyAnswerSigner'], run: keyGroup },
  'delegated-key': { entries: ['sellerDelegatedKey.sign'], run: delegatedKeyGroup },
  ...VET_PAIR_GROUPS,
  ...CAPABILITY_AND_COMMAND_GROUPS,
  ...PAYMENT_EVIDENCE_GROUPS,
  ...START_AND_RESUME_GROUPS,
  ...WITHHELD_AND_RECORDED_GROUPS,
});
