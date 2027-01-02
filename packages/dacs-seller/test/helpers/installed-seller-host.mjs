// Runs inside a temporary application that installed the packed core and
// seller tarballs. It is copied there and started with a clean `node` (no
// flags or NODE_OPTIONS), so every import below resolves through that
// application's node_modules, never through this repository. The host run
// needs the unshipped guard loader, which the test passes as NODE_OPTIONS.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes, sign, verify } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as core from '@kynesyslabs/dacs';
import * as wire from '@kynesyslabs/dacs/wire';
import * as seller from '@kynesyslabs/dacs-seller';
// Copied next to this file by the test; it imports through package names and the installed seller's files.
import { sellerSource, signedBuyerClient } from './signed-buyer-driver.mjs';

// The kit's own modules, which the package does not export, are read from the installed package's files for this test's
// composition only: an installed copy of the package has no supported import of them.
const { createSellerAgent } = await sellerSource('src/dacs/seller-agent.mjs');
const { assertAnswerPurpose } = await sellerSource('src/dacs/answer-body-check.mjs');
const { createEffectBoundary } = await sellerSource('src/dacs/effect-boundary.mjs');
const { createEffectHistory } = await sellerSource('src/dacs/effect-history.mjs');
const { createOperationSuspensions } = await sellerSource('src/dacs/operation-suspension.mjs');
const { createSellerTransportStore } = await sellerSource('src/dacs/seller-transport-auth.mjs');
const { AGREEMENT_CONTEXT_SOURCE } = await sellerSource('src/dacs/agreement-context-consumer.mjs');
const { purchaseSupport } = await sellerSource('src/dacs/listing.mjs');
const { createDemDeliveryContext } = await sellerSource('src/dacs/dem-delivery-context-consumer.mjs');
const { KIT_TP1_VET_MODE } = await sellerSource('src/host.mjs');
const { createNativeDemDeliveryCapability } = await sellerSource('src/dacs/native-dem-delivery-consumer.mjs');
const { createNativePaymentEvidenceConsumer } = await sellerSource('src/dacs/native-payment-evidence-consumer.mjs');

const require = createRequire(import.meta.url);
const packageRoot = dirname(require.resolve('@kynesyslabs/dacs-seller/package.json'));
const out = { environment: { execArgv: process.execArgv, nodeOptions: process.env.NODE_OPTIONS ?? null }, packageRoot: relative(process.cwd(), packageRoot) };
// While the installed kit's guard is off (no fixture loader), the run only
// proves that the host refuses to start, and ends there.
const guard = await sellerSource('src/kit-operation-guard.mjs');
if (!guard.kitOperationAdmitted()) {
  let refusal = null;
  try { await seller.startSellerHost({}); } catch (error) { refusal = { name: error.name, code: error.code, entry: error.entry }; }
  out.guardOff = { guard: guard.KIT_OPERATION_GUARD, start: refusal };
  process.stdout.write(`${JSON.stringify(out)}\n`);
  process.exit(0);
}
// `--second <dataDirectory>`: another process tries to host on a live host's state.
const { onWindowDeployment } = await import('test:order-deployment');
const second = process.argv[2] === '--second' ? process.argv[3] : null;
// `--readme`: run the packed README's host example against doubles instead of the negotiation run.
const readmeMode = process.argv[2] === '--readme';
// `--early-route-probe`: ask a started host for the early commitment route and the ordinary commitment route instead of the negotiation run.
const earlyRouteProbe = process.argv[2] === '--early-route-probe';
// `--retirement-probe`: retire two key rows (one intact, one damaged) through the public sessions entry and report what it wrote and read.
const retirementProbe = process.argv[2] === '--retirement-probe';

// Every installed module, each imported by itself.
if (second === null) {
  const modules = [];
  const walk = (dir) => { for (const name of readdirSync(dir)) { const path = join(dir, name); if (statSync(path).isDirectory()) walk(path); else if (name.endsWith('.mjs')) modules.push(path); } };
  walk(join(packageRoot, 'src'));
  out.imports = [];
  for (const path of modules.sort()) {
    try { await import(pathToFileURL(path).href); out.imports.push({ file: relative(packageRoot, path), loaded: true }); }
    catch (error) { out.imports.push({ file: relative(packageRoot, path), loaded: false, code: error.code ?? null, message: String(error.message).slice(0, 300) }); }
  }
  out.exports = Object.keys(seller).sort();
  out.kitModules = {
    artifactAnchor: typeof (await sellerSource('src/devnet-demo/artifact-anchor.mjs')).createDevnetDemoArtifactAnchor,
    contextRoute: typeof seller.createSellerContextRoute,
  };
}

// Wallet-shaped keys: the wallet signs raw UTF-8 messages and answers 0x-hex.
function key(tag){const seed=new Uint8Array(32).fill(tag),privateKey=core.privateKeyFromSeed(seed),publicKey=core.publicKeyFromSeed(seed),raw=core.rawPublicKey(publicKey);return{address:'0x'+Buffer.from(raw).toString('hex'),claim:'did:demos:agent:'+Buffer.from(raw).toString('hex'),privateKey,publicKey,sign:bytes=>sign(null,Buffer.from(bytes),privateKey),signWallet:message=>'0x'+sign(null,Buffer.from(message),privateKey).toString('hex')};}
const identityFor = (party, presentedAt) => {
  const unsigned = seller.buildUnsignedIdentityBundle({ address: party.address, presentedAt, sessionSeed: 'installed-package' });
  return seller.attachIdentityPresentation(unsigned, party.signWallet(unsigned.message));
};

const sellerKey=key(17),buyerKey=key(12),now=1780000000000;
let nextJob=0;const freshJob=()=>'01J8N4YV7YVYQ4DB7M8T'+String(++nextJob).padStart(6,'0');
// A TEST rail steward and its signed demos-native:DEM definition (PA-1, in-code):
// the host selects the rail only from this authority.
const steward = key(23), stewardPublicKey = steward.publicKey.export({ format: 'jwk' }).x;
const stewardClaim = `did:demos:agent:${Buffer.from(stewardPublicKey, 'base64url').toString('hex')}`;
const unsignedRail = { railVersion: 1, railId: 'demos-native:DEM', railType: 'demos-native', asset: { kind: 'native-dem', symbol: 'DEM', decimals: 9 }, network: { kind: 'demos' },
  phaseHandler: 'pay-dem', parameters: {}, availability: 'live', governance: { proposedBy: stewardClaim, acceptedAt: 1, anchoring: 'in-code' } };
const railAuthority = { rail: { ...unsignedRail, signature: { algorithm: 'ed25519', signer: stewardClaim,
  value: sign(null, Buffer.from(`dacs-rail:v1:${core.contentHash(unsignedRail)}`, 'ascii'), steward.privateKey).toString('base64url') } }, stewardClaim, stewardPublicKey, railRegistryVersion: 1, production: false };
// The Listing's endpoint, the listener's public origin and the discovery document's origin are one origin.
const wireEndpoint = 'https://seller.example.invalid';
const listener = { mode: 'proxy', host: '127.0.0.1', port: 0, publicOrigin: wireEndpoint };
const draft = seller.buildListingDraft({ identityBundle: identityFor(sellerKey, now - 1000), displayName: 'Installed seller', publicEndpoint: wireEndpoint,
  listingId: 'installed-report', listingVersion: 1, title: 'Installed package report', description: 'A report served by the installed seller package.',
  expectedSizeBytes: 1024, category: 'services.market-report', tags: ['installed'], priceDem: '2.5', notBefore: now - 60000 });
draft.offering.deliverable.expectedSizeBytes=1024;
const listing = seller.attachListingSignature(draft, sellerKey.signWallet(seller.listingSigningMessage(draft)));
const pin = seller.listingPin(listing);
out.sellerClaim = sellerKey.claim;
assert.equal((await seller.validateListing(listing, { now: () => now, revocationSurfaces: [{ kind: 'catalog', status: 'active', readStatus: 'ok', catalogObservedAt: now }], readMarker: async () => null, railAuthority })).disposition, 'verified');

// Operator capabilities. Negotiation needs only the Vet context, so every other
// one records and refuses if it is reached.
const reached = [];
const refuse = (name) => async () => { reached.push(name); throw new Error(`${name} is not reached while negotiating`); };
// The seller admits one session per challenge it issued: the buyer asks the wire's
// challenge route for a random one per job and presents it through the public
// builder's `sessionNonce` on the context route. The replayed job's presentation
// carries a nonce the host never issued and is never sent; the bare job's carries
// no session nonce at all (DACS-1 §6.3.2).
const jobId = freshJob(), unvettedJobId = freshJob(), fabricatedJobId = freshJob(), replayedJobId = freshJob(), bareJobId = freshJob();
const issuedNonces = new Map(), ownBundles = new Map();
const presentFor = (id, presentedAt) => {
  const unsigned = seller.buildUnsignedIdentityBundle({ address: buyerKey.address, presentedAt, ...(issuedNonces.has(id) ? { sessionNonce: issuedNonces.get(id) } : { sessionSeed: 'installed-package' }) });
  if (id !== bareJobId) return ownBundles.set(id, seller.attachIdentityPresentation(unsigned, buyerKey.signWallet(unsigned.message)));
  const { sessionNonce: _nonce, ...bundle } = unsigned.bundle, bundleHash = core.sha256Hex(core.canonicalize(bundle));
  ownBundles.set(id, seller.attachIdentityPresentation({ bundle, bundleHash }, buyerKey.signWallet(unsigned.message.replace(unsigned.bundleHash, bundleHash))));
};
const bundleFor = (id) => ownBundles.get(id);
// The operator's seller-owned session admission: the counterparty-verified
// CompositeVerificationRecords it keeps (DACS-2 §7.7.2: the buyer's signed by
// the seller, the seller's by the buyer), readers for its Listing's revocation
// surfaces (one fresh catalog reading that lists it active; the host decides
// with core checkListingRevocation) and both parties under the package's exact
// profile. The presentation challenge is the host's own.
const vetRecords = new Map(), admissionCalls = [];
const vetReceipt = (ref) => ({ receiptVersion: '1', substrate: 'demos', finalityProfile: 'TEST-installed', logicalAddress: ref.anchor.locator, nativeAddress: `TEST-native-${ref.contentHash.slice(0, 16)}`,
  contentHash: ref.contentHash, transactionRef: { kind: 'demos', value: core.sha256Hex(`installed vet tx ${ref.contentHash}`) }, writer: ref.signer, state: 'finalized', observationDisposition: 'established',
  observedAt: now, blockRef: { id: 'TEST-block', height: '1', timestamp: now }, evidence: { kind: 'TEST', value: 'installed' } });
// The host's TP-1 G3 orchestrator mode: the seller verifies both parties' records.
const vetRef = async (jobId, party, bundle) => {
  const verifier = sellerKey;
  const record = await core.signComponentArtifact({ recordVersion: '1', jobId, evaluatedParty: party, bundleHash: core.identityBundleHash(bundle), requirementHash: core.sha256Hex(core.canonicalize(listing.buyerRequirement)),
    freshness: [], supplementary: [], dealSpecific: [], overallDecision: 'pass', generatedAt: now }, core.ARTIFACT_SEPARATORS.CompositeVerificationRecord, { algorithm: 'ed25519', signer: verifier.claim, sign: verifier.sign });
  vetRecords.set(core.contentHash(record), record);
  return { anchor: { kind: 'storage-program', locator: core.compositeVerificationAddress(jobId, party) }, contentHash: core.contentHash(record), signer: verifier.claim };
};
const sessionAdmission = {
  readRevocationSurfaces: async () => [{ kind: 'catalog', status: 'active', readStatus: 'ok', catalogObservedAt: now }],
  readRevocationMarker: refuse('sessionAdmission.readRevocationMarker'),
  admit: async (query) => {
    admissionCalls.push(query.jobId);
    return { disposition: 'admitted', jobId: query.jobId, buyer: query.buyer, buyerBundleHash: query.buyerBundleHash, listingPin: query.listingPin,
      participants: [{ role: 'buyer', claim: query.buyer, ...query.profile }, { role: 'seller', claim: query.seller, ...query.profile }] };
  },
  resolveVetRecord: async ({ ref }) => { if (!vetRecords.has(ref.contentHash)) throw new Error('no Vet record at this reference'); return structuredClone(vetRecords.get(ref.contentHash)); },
  verifyVetAnchorReceipt: async ({ ref, receipt }) => (vetRecords.has(ref.contentHash) && receipt?.logicalAddress === ref.anchor.locator && receipt.contentHash === ref.contentHash && receipt.evidence?.value === 'installed' ? 'valid' : 'invalid'),
  readVetAnchorReceipt: async ({ ref }) => { if (!vetRecords.has(ref.contentHash)) throw new Error('no SR-2 receipt at this reference'); return vetReceipt(ref); },
};
// The Agreement derivation input both parties use, with the Vet references.
const inputs = new Map();
const vettedInput = (jobId) => inputs.get(jobId) ?? inputs.set(jobId, (async () => {
  const input = seller.agreementInput({ jobId, listing, buyerBundle: bundleFor(jobId), generatedAt: now });
  return { ...input, buyer: { ...input.buyer, vetRecordRef: await vetRef(jobId, buyerKey.claim, bundleFor(jobId)) }, seller: { ...input.seller, vetRecordRef: await vetRef(jobId, sellerKey.claim, listing.seller.identity) } };
})()).get(jobId);
// A Vet context that names a hash with no record behind it.
const fabricatedInput = (jobId) => {
  const input = seller.agreementInput({ jobId, listing, buyerBundle: bundleFor(jobId), generatedAt: now });
  const ref = (party) => ({ anchor: { kind: 'storage-program', locator: core.compositeVerificationAddress(jobId, party) }, contentHash: core.sha256Hex(`installed-vet:${jobId}:${party}`), signer: sellerKey.claim });
  return { ...input, buyer: { ...input.buyer, vetRecordRef: ref(buyerKey.claim) }, seller: { ...input.seller, vetRecordRef: ref(sellerKey.claim) } };
};
const fabricatedJobs = new Set();
// One requirement invocation per party Vet record, each naming the seller as verifier.
const invocationsFor = (input) => [['buyer', buyerKey.claim], ['seller', sellerKey.claim]].map(([role, evaluatedParty]) => ({
  vetRecordRef: input[role].vetRecordRef, evaluatedParty, requirement: structuredClone(listing.buyerRequirement), verifier: sellerKey.claim, freshness: [], dealSpecific: [] }));
const vetContextCalls = [];
// The package's wallet journal over the operator's wallet primitives: it
// answers both the evidence anchor and the host's journal question. It is writable state, so a host's factory opens it only under
// the lease, and the host closes it.
const journalDirectory = realpathSync(mkdtempSync(join(tmpdir(), 'dacs-seller-wallet-')));
const walletOperations = { signCreate: refuse('wallet.signCreate'), broadcast: refuse('wallet.broadcast'), readAccountNonce: refuse('wallet.readAccountNonce'),
  readTransactionState: refuse('wallet.readTransactionState'), readNetworkInfo: refuse('wallet.readNetworkInfo') };
const openJournal = (path) => seller.createPaymentEvidenceWalletJournal({ path, ...walletOperations });
const paymentEvidenceIn = (lease) => {
  const journal = openJournal(join(lease.dataDirectory, 'wallet-journal.sqlite'));
  lease.register(() => journal.close());
  return paymentEvidenceOver(journal);
};
const paymentEvidenceOver = (journal) => ({
  nativePaymentEvidence: createNativePaymentEvidenceConsumer({ rpcUrl: 'http://127.0.0.1:9/', anchorEvidence: journal.anchorEvidence, fetchImpl: refuse('nativePaymentEvidence.fetch') }),
  reconcilePaymentEvidence: journal.reconcilePaymentEvidence,
});
// The buyer's own test-only authority, inlined: this file runs alone in the consumer application, where the
// repository's fixture helper is not available. It confirms the approved chain for the connection and
// participants it is asked about.
const approvedRecord = wire.TP1_APPROVED_IDENTITY_RECORD;
const approvedProfile = { id: wire.TP1_PROFILE_ID, revision: wire.TP1_PROFILE_REVISION, base: wire.TP1_BASE_REVISION, chainIdentity: approvedRecord.chainIdentity, pinVersion: approvedRecord.pinVersion };
const buyerNetwork = {
  connection: () => ({ endpoint: 'https://rpc.example.invalid/', transportAuthority: 'installed-authority', connectionId: 'installed-conn-1' }),
  readAuthority: (scope) => ({ local: { ...scope.local }, chainIdentity: approvedRecord.chainIdentity, provenance: 'test-only-independent-authority/v1', sessionId: scope.sessionId,
    participants: scope.participants.map((claim) => ({ claim, profile: approvedProfile, modules: wire.TESTNET_PROFILE_TP1.tuple })) }),
};
// The seller's wallet-session port, inlined: the client that supplies it in a deployment is not installed beside the kit. It
// answers offline: its connection reader confirms the approved chain for this one connection and nothing else, and its node
// read is never reached. Participants come only from the installed kit's production reader and the enrollment below.
const sellerConnection = { endpoint: 'https://rpc.example.invalid/', transportAuthority: 'installed-seller-authority', connectionId: 'installed-seller-conn-1' };
const walletSession = () => ({
  authority: { authorityRpc: refuse('walletSession.authorityRpc'), context: () => ({ network: approvedRecord.network, ...sellerConnection }), connectionGeneration: () => sellerConnection.connectionId },
  connectionAuthority: () => ({ local: { ...sellerConnection }, chainIdentity: approvedRecord.chainIdentity, provenance: 'test-only-installed-connection/v1', sessionId: null, participants: [] }),
  finalize: async () => ({ close: async () => {} }),
});
const enrollmentReads = [];
let buyerEnrolled = true;
const participantImplementations = { entriesFor: (claim) => {
  enrollmentReads.push(claim);
  return buyerEnrolled && claim === buyerKey.claim ? [{ claim, profile: approvedProfile, modules: { ...wire.TESTNET_PROFILE_TP1.tuple }, evidence: 'TEST-installed-enrollment', revoked: false }] : [];
} };
const capabilities = (paymentEvidence) => ({
  listener,
  walletSession: walletSession(),
  participantImplementations,
  readCommitmentReceipt: Object.assign(refuse('readCommitmentReceipt'), { chainIdentity: approvedRecord.chainIdentity }),
  now:()=>now,
  ...paymentEvidence,
  demDeliveryContext: createDemDeliveryContext({ authority: 'TEST-installed-package', vetMode: KIT_TP1_VET_MODE,
    resolveBuyer: async ({ scope }) => { const input = fabricatedJobs.has(scope.jobId) ? fabricatedInput(scope.jobId) : await vettedInput(scope.jobId);
      return { disposition: 'present', value: { scope: structuredClone(scope), input: { jobId: scope.jobId, buyer: { vetRecordRef: input.buyer.vetRecordRef }, seller: { vetRecordRef: input.seller.vetRecordRef } } } }; },
    recoverBuyer: refuse('demDeliveryContext.recoverBuyer'), resumableBuyer: refuse('demDeliveryContext.resumableBuyer'), bindRetainedScope: () => ({ sellerBundlePresentedBy: sellerKey.claim }),
    resolveSeller: async ({ jobId }) => { vetContextCalls.push(jobId); const input = fabricatedJobs.has(jobId) ? fabricatedInput(jobId) : await vettedInput(jobId); return { disposition: 'present', value: { input, vetRequirements: invocationsFor(input) } }; } }),
  nativeDemDelivery: createNativeDemDeliveryCapability({ authority: 'TEST-installed-package', submitAuthorized: refuse('nativeDemDelivery.submit'), reconcile: refuse('nativeDemDelivery.reconcile'),
    read: refuse('nativeDemDelivery.read'), verifyReceipt: refuse('nativeDemDelivery.verifyReceipt') }),
  buyerAccess: seller.createOperatorBuyerAccess({ openBuyerAccess: true, buyerForJob: id => ownBundles.has(id) ? buyerKey.address : null }),
  agreementAnchor: { source: 'installed-package/agreement-readback', readAgreement: refuse('agreementAnchor.readAgreement') },
  artifactAnchor: { writer: sellerKey.claim, source: 'installed-package/artifacts', publish: refuse('artifactAnchor.publish'), readRetained: refuse('artifactAnchor.readRetained'), verifyReceipt: refuse('artifactAnchor.verifyReceipt') },
  deliverySchemaVerifier: { schemaUrl: listing.offering.deliverable.schemaUrl, verify: () => ({ disposition: 'valid' }) },
  deliverableProducer: ({ agreement, settlementId }) => {
    const value = { jobId: agreement.jobId, agreementHash: core.contentHash(agreement), settlementId, body: '' };
    const pad = 1024 - Buffer.byteLength(core.canonicalize(value), 'utf8');
    if (pad > 0) value.body = 'a'.repeat(pad);
    return value;
  },
  observeDemosTransfer: refuse('observeDemosTransfer'),
  railAuthority,
  sessionAdmission,
  receiptFeeCeilings: { payFeeCeilingOs: '7000013', anchorFeeCeilingOs: '300007' },
});
const dataDirectory = second ?? realpathSync(mkdtempSync(join(tmpdir(), 'dacs-seller-host-')));
// Checks the body of a refusal with the seller key's own check, on the answer the signed `bytes` carry; a `refusal` takes no evidence.
const checkRefusal = ({ purpose, body, evidence }, bytes) => {
  if (purpose !== 'refusal' && purpose !== 'delegated-refusal') return;
  if (purpose === 'refusal') assert.equal(evidence, undefined, 'a refusal takes no evidence');
  const text = Buffer.from(bytes).toString('utf8');
  assertAnswerPurpose({ purpose, body, evidence }, JSON.parse(text.slice(text.indexOf('{'))), (reason, cause) => new Error(`read-only role: ${reason}`, { cause }));
};
// The key's roles as the host takes them: the effect signer, the journal integrity role and a single-use read-only answer role.
const rolesOf = (key) => ({ claim: key.claim, sign: key.sign, integritySigner: { claim: key.claim, sign: key.sign },
  readOnlyAnswerSigner: async (scope) => { let used = false; return { claim: key.claim, sign: async (bytes) => { assert.equal(used, false, 'one read-only signature'); used = true; checkRefusal(scope, bytes); return key.sign(bytes); } }; } });
const signer = rolesOf(sellerKey);
// Every start is in the factory form: the host calls buildCapabilities once it holds the data directory's state lock.
const members = (lease, changes = {}) => ({ signer, listing, ...capabilities(paymentEvidenceIn(lease)), ...changes });
let activeHost=null;const start=async(extra={})=>activeHost=await onWindowDeployment(seller.startSellerHost, {dataDirectory,buildCapabilities:async(lease)=>members(lease,extra)});

// Refused configurations: each names its cause and starts nothing. `build(lease)` is the factory, so everything it opens is opened under
// the lock and closed by the host; a start refused before the lock (a bad directory) or by the lock never calls it.
const refusal = async (build, directory = dataDirectory) => {
  try { const host = await seller.startSellerHost({ dataDirectory: directory, buildCapabilities: async (lease) => build(lease) }); await host.close(); return null; } catch (error) { return `${error.name}: ${error.message}`; }
};
const without = (name) => (lease) => { const { [name]: _omitted, ...rest } = members(lease); return rest; };
// Check the internal constructor without exposing it in the root package API.
// The agent composes sessionAdmission only with the one challenge ledger, so the fixture opens the packed store the host would.
const agentRefusal = async (options) => {
  const store = createSellerTransportStore({ path: join(journalDirectory, 'agent-transport.sqlite'), now: Date.now, generation: 'TEST-installed-agent' });
  // The agent signs only inside an effect boundary, built here over the approved record as the host's stages build it.
  const binding = await wire.bindTp1Profile({ record: approvedRecord, local: buyerNetwork.connection(), readAuthority: buyerNetwork.readAuthority });
  const effectBoundary = createEffectBoundary({ assertLocalEffectAdmission: () => {}, stopped: () => false, binding, currentLocal: () => buyerNetwork.connection(), history: createEffectHistory({ dataDirectory: journalDirectory }),
    clock: { now: () => performance.now(), after: (ms, callback) => { const timer = setTimeout(callback, ms); return () => clearTimeout(timer); } },
    suspensions: createOperationSuspensions({ dataDirectory: journalDirectory, now: Date.now }) });
  try { const agent = await createSellerAgent({ challengeLedger: store.challenges, effectSigner: signer, integritySigner: signer.integritySigner, readOnlyAnswerSigner: signer.readOnlyAnswerSigner, effectBoundary, ...options }); agent.close(); return null; } catch (error) { return `${error.name}: ${error.message}`; } finally { store.close(); }
};
if (second !== null) {
  process.stdout.write(`${JSON.stringify({ secondProcess: await refusal((lease) => members(lease)) })}\n`);
  process.exit(0);
}
if (readmeMode) {
  const readme = readFileSync(join(packageRoot, 'README.md'), 'utf8');
  const call = readme.indexOf('await startSellerHost({'), fence = readme.lastIndexOf('```js', call);
  const example = readme.slice(readme.indexOf('\n', fence) + 1, readme.indexOf('```', call));
  const doubles = capabilities();
  // The unshipped host loader keeps the lease the host gave the example's factory and what the factory returned
  // (globalThis.hostFactoryLeases, globalThis.hostFactoryResults), so the run can ask the host's own readers, which the example
  // takes from its lease, and the buyerAccess it built, about a job the host admitted none for.
  const unknownJobId = 'readme-unknown-job';
  // The names the example leaves to the operator, answered by the same doubles as the negotiation run. Optional ones are left undefined.
  Object.assign(globalThis, {
    walletOperations, signer, listing, contextSessionState: undefined,
    agreementAnchor: doubles.agreementAnchor, publishSignedCreates: false, deliverableProducer: doubles.deliverableProducer, deliverySchemaVerifier: doubles.deliverySchemaVerifier,
    deliveryEvidenceEnabled: false, listener, now: doubles.now, observeDemosTransfer: doubles.observeDemosTransfer, afterPaymentObservation: undefined, newOrdersUntil: undefined,
    paymentEvidenceReads: { rpcUrl: 'http://127.0.0.1:9/', fetchImpl: refuse('nativePaymentEvidence.fetch') },
    deliveryReads: { authority: 'TEST-installed-package', reconcile: refuse('nativeDemDelivery.reconcile'), read: refuse('nativeDemDelivery.read'), verifyReceipt: refuse('nativeDemDelivery.verifyReceipt') },
    demDeliveryContext: doubles.demDeliveryContext, railAuthority, sessionAdmission, readCommitmentReceipt: doubles.readCommitmentReceipt, ...doubles.receiptFeeCeilings,
    participantImplementations, artifactWrites: {}, walletPorts: {},
    createArtifactAnchor: () => ({ ...doubles.artifactAnchor, close() {} }), createExampleWalletSession: () => walletSession(),
    // The two kit constructors the README leaves to a repository checkout, here the installed package's own.
    createNativePaymentEvidenceConsumer, createNativeDemDeliveryCapability,
  });
  // Runs `source` as a module beside the installed packages, on a fresh data directory, and returns its exports.
  let runs = 0;
  const runExample = async (source, directory) => {
    globalThis.dataDirectory = directory;
    const file = join(process.cwd(), `readme-example-${++runs}.mjs`);
    writeFileSync(file, source);
    try { return await onWindowDeployment(() => import(pathToFileURL(file).href)); } finally { rmSync(file, { force: true }); }
  };
  const freshDirectory = () => realpathSync(mkdtempSync(join(tmpdir(), 'dacs-seller-readme-')));
  // The example exactly as the README prints it, with only an export appended to reach its host.
  const started = freshDirectory();
  const { host } = await runExample(`${example}\nexport { host };\n`, started);
  const running = { factoryResults: globalThis.hostFactoryResults?.length ?? 0, url: typeof host.url === 'string', publicOrigin: host.publicOrigin, locked: existsSync(join(started, 'seller-state.lock')) };
  // The lease's two admission readers, which the example's buyerAccess reads: ready while the host runs, answering no buyer for a job it
  // admitted none for, so that job is refused; the buyer of an admitted job is covered by the host's own tests.
  const ready = globalThis.hostFactoryResults[0], lease = globalThis.hostFactoryLeases[0];
  let unknownRefusal = null;
  try { ready.buyerAccess.assertSellerJob(unknownJobId); } catch (error) { unknownRefusal = error.code ?? String(error); }
  const readers = { fromLease: typeof lease.admissionBuyerForJob === 'function' && typeof lease.admissionBuyerLookupReady === 'function', readyWhileRunning: lease.admissionBuyerLookupReady(), buyerOfUnknownJob: lease.admissionBuyerForJob(unknownJobId) };
  await host.close();
  readers.readyAfterClose = lease.admissionBuyerLookupReady();
  const buyerAccess = { ...readers, unknownRefusal };
  // The old form: the same block with its whole `buildCapabilities` property replaced by the capabilities the factory above returned,
  // handed to startSellerHost beside dataDirectory. The host's refusal is read from the same run; its factory is never called.
  const propertyStart = example.indexOf('buildCapabilities: async (lease) => {'), propertyEnd = example.indexOf('\n  },\n});', propertyStart);
  assert.ok(propertyStart > 0 && propertyEnd > propertyStart, 'the example has the factory property the old form replaces');
  const old = freshDirectory(), startsBefore = globalThis.hostStartCalls.length, factoriesBefore = globalThis.hostFactoryResults.length;
  globalThis.readyCapabilities = ready;
  const oldForm = `${example.slice(0, propertyStart)}...readyCapabilities,${example.slice(propertyEnd + '\n  },'.length)}`;
  let refusedCode = null;
  try { await runExample(oldForm, old); } catch (error) { refusedCode = error.code ?? `${error.name}: ${error.message}`; }
  const oldFormRun = { startReached: globalThis.hostStartCalls.length === startsBefore + 1, refusal: refusedCode, factoryRuns: globalThis.hostFactoryResults.length - factoriesBefore, touchedLock: existsSync(join(old, 'seller-state.lock')) };
  out.readme = { ...running, buyerAccess, closed: !existsSync(join(started, 'seller-state.lock')), oldForm: oldFormRun };
  rmSync(started, { recursive: true, force: true });
  rmSync(old, { recursive: true, force: true });
  process.stdout.write(`${JSON.stringify(out.readme)}\n`);
  process.exit(0);
}
if (retirementProbe) {
  const Database = require('better-sqlite3');
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'dacs-seller-retirement-')));
  const storePath = join(directory, 'transport', 'transport.sqlite'), journalDirectory = join(directory, 'wire-journal');
  const encryptionKey = randomBytes(32);
  let authorityRpcCalls = 0, buyerLookups = 0;
  const countedWalletSession = () => {
    const port = walletSession();
    return { ...port, authority: { ...port.authority, authorityRpc: (...args) => { authorityRpcCalls++; return port.authority.authorityRpc(...args); } } };
  };
  const countedBuyerAccess = () => seller.createOperatorBuyerAccess({ openBuyerAccess: true, buyerForJob: (id) => { buyerLookups++; return ownBundles.has(id) ? buyerKey.address : null; } });
  const openHost = () => onWindowDeployment(seller.startSellerHost, { dataDirectory: directory, delegatedSessions: { encryptionKey: Uint8Array.from(encryptionKey) },
    buildCapabilities: async (lease) => members(lease, { walletSession: countedWalletSession(), buyerAccess: countedBuyerAccess() }) });
  const refusalOf = (call) => { try { call(); return null; } catch (error) { return { name: error.name, code: error.code ?? null, status: error.status ?? null, hasCause: error.cause !== undefined }; } };
  const withStore = (work, readonly = true) => { const db = new Database(storePath, { readonly }); try { return work(db); } finally { db.close(); } };
  const reportRows = () => withStore((db) => db.prepare('SELECT jobId, code, at, revision FROM seller_delegated_retirement_reports ORDER BY jobId').all());
  const keyRowCount = () => withStore((db) => db.prepare('SELECT COUNT(*) AS count FROM seller_delegated_keys').get().count);
  const openedPaths = globalThis.__TEST_DATA_OPENS ?? [];
  const journalOpens = () => openedPaths.filter((path) => path === journalDirectory || path.startsWith(journalDirectory + '/')).length;
  const reads = () => ({ authorityRpc: authorityRpcCalls, buyerLookups, journalOpens: journalOpens() });
  const scopeOf = (jobId) => ({ jobId, buyer: buyerKey.claim, listingPin: pin, expiresAt: now + 600_000 });

  const intact = scopeOf(freshJob()), damaged = scopeOf(freshJob());
  let host = await openHost();
  const claims = { intact: host.sessions.begin(intact).claim, damaged: host.sessions.begin(damaged).claim };
  const beforeRetire = reads();
  const report = host.sessions.retireNow(intact.jobId);
  const afterRetire = reads();
  const beforeSweep = reads();
  const swept = host.sessions.sweep();
  const afterSweep = reads();
  const state = { intact: host.sessions.state(intact.jobId), damaged: host.sessions.state(damaged.jobId) };
  await host.close();

  withStore((db) => db.prepare('UPDATE seller_delegated_keys SET ciphertext = ? WHERE jobId = ?').run(Buffer.alloc(48, 1), damaged.jobId), false);
  const persisted = reportRows();
  host = await openHost();
  const reportsAfterRestart = host.sessions.reports().items;
  const stateAfterRestart = { intact: host.sessions.state(intact.jobId), damaged: host.sessions.state(damaged.jobId) };
  const beforeRetireDamaged = reads();
  const damagedReport = host.sessions.retireNow(damaged.jobId);
  const afterRetireDamaged = reads();
  const reportsAfterRetire = host.sessions.reports().items;
  const reportsBeforeRefusals = reportsAfterRetire.map(({ jobId }) => jobId);
  const refusals = {
    unknown: refusalOf(() => host.sessions.retireNow(freshJob())),
    nonString: refusalOf(() => host.sessions.retireNow(7)),
    lowercase: refusalOf(() => host.sessions.retireNow('not-a-job')),
    short: refusalOf(() => host.sessions.retireNow('01J8N4')),
  };
  const reportsAfterRefusals = host.sessions.reports().items.map(({ jobId }) => jobId);
  writeFileSync(join(directory, 'KILL'), '');
  const killed = refusalOf(() => host.sessions.retireNow(intact.jobId));
  const reportsUnderKill = host.sessions.reports().items;
  rmSync(join(directory, 'KILL'));
  await host.close();
  const closed = refusalOf(() => host.sessions.retireNow(intact.jobId));

  const retirement = { claims, report, damagedReport, state, stateAfterRestart, persisted, reportsAfterRestart, reportsAfterRetire, refusals,
    reportsBeforeRefusals, reportsAfterRefusals, killed, closed, reportsUnderKill, swept,
    reads: { beforeRetire, afterRetire, beforeSweep, afterSweep, beforeRetireDamaged, afterRetireDamaged }, keyRows: keyRowCount(), environment: out.environment };
  retirement.keyPrinted = [encryptionKey.toString('hex'), encryptionKey.toString('base64'), encryptionKey.toString('base64url')]
    .some((text) => JSON.stringify(retirement).includes(text));
  out.retirement = retirement;
  rmSync(directory, { recursive: true, force: true });
  process.stdout.write(`${JSON.stringify(out.retirement)}\n`);
  process.exit(0);
}
// The packed Deliverable journal: its resume goes only with a capability made from its guarded submit. A factory opens it under the lease.
const deliveryJournalIn = (lease) => {
  const journal = seller.createDeliverableWalletJournal({ path: join(lease.dataDirectory, 'delivery-wallet-journal.sqlite'), signCreate: refuse('deliveryWallet.signCreate'),
    broadcast: refuse('deliveryWallet.broadcast'), readAccountNonce: refuse('deliveryWallet.readAccountNonce'), readTransactionState: refuse('deliveryWallet.readTransactionState'),
    readNetworkInfo: refuse('deliveryWallet.readNetworkInfo') });
  lease.register(() => journal.close());
  return journal;
};
const journalDelivery = (operations) => createNativeDemDeliveryCapability({ authority: 'TEST-installed-package', reconcile: refuse('nativeDemDelivery.reconcile'),
  read: refuse('nativeDemDelivery.read'), verifyReceipt: refuse('nativeDemDelivery.verifyReceipt'), ...operations });
out.deliverableJournal = {
  guarded: await refusal((lease) => { const delivery = deliveryJournalIn(lease); return members(lease, { nativeDemDelivery: journalDelivery({ submitAuthorized: delivery.submitAuthorized }), resumeDeliverableCreate: delivery.resume }); }),
  unguarded: await refusal((lease) => { const delivery = deliveryJournalIn(lease); return members(lease, { nativeDemDelivery: journalDelivery({ submit: delivery.submitAuthorized }), resumeDeliverableCreate: delivery.resume }); }),
};
out.refusedConfigurations = {
  missingReadCommitmentReceipt: await refusal((lease) => members(lease, { readCommitmentReceipt: undefined })),
  invalidReadCommitmentReceipt: await refusal((lease) => members(lease, { readCommitmentReceipt: {} })),
  missingJournal: await refusal(without('reconcilePaymentEvidence')),
  missingSessionAdmission: await refusal(without('sessionAdmission')),
  missingAgreementAnchor: await refusal(without('agreementAnchor')),
  missingDelivery: await refusal(without('nativeDemDelivery')),
  missingRailAuthority: await refusal(without('railAuthority')),
  publicInterface: await refusal((lease) => members(lease, { listener: { ...listener, host: '0.0.0.0' } })),
  unknownOption: await refusal((lease) => members(lease, { anchors: { read: async () => null, write: async () => null } })),
  relativeDirectory: await refusal((lease) => members(lease), 'seller-data'),
  otherSigner: await refusal((lease) => members(lease, { signer: rolesOf(buyerKey) })),
  scriptedJournal: await refusal((lease) => members(lease, { reconcilePaymentEvidence: async () => ({ status: 'unsigned' }) })),
  scriptedAgent: await (async () => {
    const agentJournal = openJournal(join(journalDirectory, 'agent-wallet-journal.sqlite'));
    try {
      const { sessionAdmission: _unadmitted, ...withoutAdmission } = capabilities(paymentEvidenceOver(agentJournal));
      return await agentRefusal({ listing, vetMode: KIT_TP1_VET_MODE, ...withoutAdmission, nativeArtifactAnchor: withoutAdmission.artifactAnchor, durableDirectory: join(journalDirectory, 'agent'),
        reconcilePaymentEvidence: async () => ({ status: 'unsigned' }) });
    } finally { agentJournal.close(); }
  })(),
};

// The buyer derives the Agreement from the vetted input and signs its contribution.
const proposalFor = async (input) => {
  const plan = core.createFixedPriceAgreementSigningPlan(core.deriveFixedPriceAgreement(input));
  const buyerContribution = await core.createFixedPriceAgreementSignatureContribution(plan, 'buyer', { party: buyerKey.claim, algorithm: 'ed25519', sign: buyerKey.sign });
  const material = { proposalVersion: '1', plan, buyerContribution };
  const proposal = { ...material, proposalHash: core.sha256Hex(core.canonicalize(material)) };
  return { plan, buyerContribution, proposal, transportIdentity: { jobId: input.jobId, planHash: plan.planHash, agreementHash: plan.agreementHash, buyer: buyerKey.claim, seller: sellerKey.claim, proposalHash: proposal.proposalHash } };
};
// Built once the host has admitted the sessions: the vetted job; the same
// buyer on another job over the synthetic not-performed Vet references; on
// another, whose Vet context names hashes no record backs; and a proposal
// on a job whose context was never admitted.
fabricatedJobs.add(fabricatedJobId);
let buyerBundle, plan, buyerContribution, proposal, transportIdentity, unvetted, fabricated, replayed;
// The wire buyer, inlined for the same reason as the authority above: it binds the approved profile, holds the
// seller's signed discovery document and the buyer's endpoint proof of it, signs each request under the wire
// domain and verifies each answer over its exact received bytes.
const wireBuyerSession = async () => {
  const binding = await wire.bindTp1Profile({ record: approvedRecord, local: buyerNetwork.connection(), readAuthority: buyerNetwork.readAuthority });
  const document = await wire.signDiscoveryDocument({ format: wire.DACS_SELLER_DISCOVERY_FORMAT, profile: binding.profile, seller: sellerKey.claim, publicEndpoint: wireEndpoint, transport: [wire.DACS_SELLER_HTTP_V1],
    listings: [pin], capabilities: wire.TP1_CAPABILITIES, ready: true, issuedAt: now, expiresAt: now + 600_000 }, signer, binding, buyerNetwork.connection());
  const listingRecord = { seller: sellerKey.claim, publicEndpoint: wireEndpoint, listingPin: pin };
  const readListingEligibility = () => ({ ...listingRecord, pricingKind: 'fixed', negotiation: 'negotiate-fixed-price', commitPhase: wire.TP1_COMMIT_PHASE, rail: 'pay-dem', delivery: wire.TP1_CAPABILITIES.delivery,
    service: { kind: 'fixed-text' }, output: wire.TP1_CAPABILITIES.output, buyerRequestInput: false, notBefore: now - 86_400_000, expiresAt: now + 86_400_000 });
  const endpointProof = await wire.verifyEndpointProof(document, { listing: listingRecord, binding, local: buyerNetwork.connection(), now, readListingEligibility });
  return { binding, endpointProof };
};
let wireBuyerReady = null;
// `fetch` cannot set `Host`; the host serves only the Host its Listing's endpoint names.
const hostFetch = (input, init = {}) => new Promise((resolve, reject) => {
  const request = httpRequest(new URL(input), { method: init.method ?? 'GET', headers: { host: new URL(wireEndpoint).host, ...init.headers }, signal: init.signal }, (res) => {
    const chunks = [];
    res.on('data', (chunk) => chunks.push(chunk));
    res.on('error', reject);
    res.on('end', () => resolve(new Response(Buffer.concat(chunks), { status: res.statusCode, headers: Object.entries(res.headers).map(([name, value]) => [name, [value].flat().join(', ')]) })));
  });
  request.on('error', reject);
  request.end(init.body);
});
const clientFor = (url, listingPin = pin, agreementHash = plan.agreementHash) => signedBuyerClient({ url, fetchImpl: hostFetch, authentication: {
  request: async (path, body, text) => {
    const { binding, endpointProof } = await (wireBuyerReady ??= wireBuyerSession());
    const jobId = body.transportIdentity?.jobId ?? body.jobId;
    if (listingPin !== pin) {
      // The wire's signer will not name a Listing its endpoint proof does not cover, so a request for another Listing is built by hand.
      const payload = { version: '1', kind: 'request', method: 'POST', path, bodyHash: core.sha256Hex(text), jobId, buyer: buyerKey.claim, seller: sellerKey.claim, listingPin, agreementHash,
        nonce: randomBytes(24).toString('base64url'), expiresAt: now + 30_000, profile: binding.profile };
      const signature = buyerKey.sign(Buffer.from(wire.DACS_SELLER_HTTP_DOMAINS.request + core.canonicalize(payload))).toString('base64url');
      return { payload, header: Buffer.from(core.canonicalize({ payload, signature })).toString('base64url') };
    }
    return wire.signWireRequest({ signer: { claim: buyerKey.claim, sign: buyerKey.sign }, binding, local: buyerNetwork.connection(), endpointProof, publicEndpoint: wireEndpoint, path,
      jobId, text, seller: sellerKey.claim, job: { listingPin, agreementHash, profile: binding.profile }, delegation: null, now, lifetimeMs: 30_000 });
  },
  verifyResponse: async (request, { header, status, responseBytes }) => {
    const { binding } = await wireBuyerReady;
    return wire.verifyWireResponse(request, { header, status, body: responseBytes, now, binding, local: buyerNetwork.connection() });
  },
} });
// The buyer's own signed POST of `body` to `path` for `jobId`, naming `agreementHash`, with no delegation: `{ payload, response }`.
const signedPost = async (url, path, jobId, body, agreementHash) => {
  const { binding, endpointProof } = await (wireBuyerReady ??= wireBuyerSession());
  const text = JSON.stringify(body);
  const { payload, header } = await wire.signWireRequest({ signer: { claim: buyerKey.claim, sign: buyerKey.sign }, binding, local: buyerNetwork.connection(), endpointProof, publicEndpoint: wireEndpoint, path,
    jobId, text, seller: sellerKey.claim, job: { listingPin: pin, agreementHash, profile: binding.profile }, delegation: null, now, lifetimeMs: 30_000 });
  return { payload, response: await hostFetch(url + path, { method: 'POST', headers: { 'content-type': 'application/json', [wire.DACS_SELLER_HTTP_HEADER]: header }, body: text }) };
};
// The buyer's own signed request to a context route: `answer` is the status and parsed body the host sent.
const support = purchaseSupport(listing);
const contextScopeFor = (jobId) => ({ source: AGREEMENT_CONTEXT_SOURCE, wallet: buyerKey.address, jobId, buyer: buyerKey.claim, seller: sellerKey.claim, listingPin: pin,
  rail: { railId: 'demos-native:DEM', railVersion: 1 }, payee: support.payee, price: support.price, generatedAt: now });
const postContextRoute = async (url, path, jobId, body) => {
  const { response } = await signedPost(url, path, jobId, body, core.sha256Hex(core.canonicalize(body.scope)));
  return { status: response.status, body: await response.json() };
};
const requestChallenge = (url, jobId) => postContextRoute(url, wire.DACS_SELLER_HTTP_PATHS.contextChallenge, jobId, { scope: contextScopeFor(jobId) });
const requestContext = (url, jobId) => postContextRoute(url, wire.DACS_SELLER_HTTP_PATHS.context, jobId,
  { scope: { ...contextScopeFor(jobId), buyerBundleHash: core.identityBundleHash(bundleFor(jobId)) }, buyerIdentityBundle: bundleFor(jobId) });
// Independent of the package: node:crypto against the seller's own key.
const independentVerifier = ({ party, algorithm, value, signedBytes }) => {
  if (algorithm !== 'ed25519' || party !== sellerKey.claim && party !== buyerKey.claim) return 'invalid';
  const publicKey = party === sellerKey.claim ? sellerKey.publicKey : buyerKey.publicKey;
  return verify(null, Buffer.from(signedBytes), publicKey, Buffer.from(value, 'base64url')) ? 'valid' : 'invalid';
};
const refusedCode = async (work) => { try { await work(); return null; } catch (error) { return { name: error.name, code: error.code, status: error.status ?? null }; } };

// The probe sends one signed request to each commitment route for a job the host was never offered. The buyer verifies the ordinary
// route's signed answer over its exact bytes here, before anything is reported; the early route's answer carries no signature.
if (earlyRouteProbe) {
  const host = await start(), probeJobId = freshJob(), agreementHash = core.sha256Hex('installed early-route probe');
  const answerOf = async (path, body) => {
    const { payload, response } = await signedPost(host.url, path, probeJobId, body, agreementHash);
    const bytes = Buffer.from(await response.arrayBuffer());
    return { payload, status: response.status, header: response.headers.get(wire.DACS_SELLER_HTTP_HEADER), bytes, body: JSON.parse(bytes.toString('utf8')) };
  };
  const signature = await answerOf(wire.DACS_SELLER_HTTP_PATHS.commitmentSignature, { jobId: probeJobId, agreement: {}, signedProjection: {} });
  const commitment = await answerOf(wire.DACS_SELLER_HTTP_PATHS.commitments, { jobId: probeJobId });
  const commitmentVerified = await wire.verifyWireResponse(commitment.payload, { header: commitment.header, status: commitment.status, body: commitment.bytes, now,
    binding: (await wireBuyerReady).binding, local: buyerNetwork.connection() }).then(() => true, (error) => error.code ?? String(error.message));
  await host.close();
  rmSync(dataDirectory, { recursive: true, force: true });
  rmSync(journalDirectory, { recursive: true, force: true });
  process.stdout.write(`${JSON.stringify({ started: true, signatureStatus: signature.status, signatureBody: signature.body, signatureSigned: signature.header !== null,
    commitmentStatus: commitment.status, commitmentBody: commitment.body, commitmentVerified })}\n`);
  process.exit(0);
}

// Whatever stops the run is reported with everything observed before it.
try {
let host = await start();
out.host = { origin: new URL(host.url).origin, listingPin: host.listingPin, timeouts: host.timeouts };
// The buyer asks the wire for each admitted job's challenge and presents it on the context route, where the host admits the session;
// the replayed job gets none, and the bare job's presentation carries no nonce.
const admittedIds = [jobId, unvettedJobId, fabricatedJobId];
for (const [index, id] of admittedIds.entries()) {
  const issued = await requestChallenge(host.url, id);
  assert.equal(issued.status, 200, JSON.stringify(issued));
  issuedNonces.set(id, issued.body.sessionNonce);
  presentFor(id, now - index);
  const admitted = await requestContext(host.url, id);
  assert.equal(admitted.status, 200, JSON.stringify(admitted));
}
for (const [index, id] of [replayedJobId, bareJobId].entries()) presentFor(id, now - admittedIds.length - index);
out.presentsIssuedChallenge = admittedIds.every((id) => /^[0-9a-f]{64}$/.test(issuedNonces.get(id)) && bundleFor(id).sessionNonce === issuedNonces.get(id));
buyerBundle = bundleFor(jobId);
({ plan, buyerContribution, proposal, transportIdentity } = await proposalFor(await vettedInput(jobId)));
unvetted = await proposalFor(seller.agreementInput({ jobId: unvettedJobId, listing, buyerBundle: bundleFor(unvettedJobId), generatedAt: now }));
fabricated = await proposalFor(fabricatedInput(fabricatedJobId));
replayed = await proposalFor(await vettedInput(replayedJobId));
out.issuedChallenge = (({ sessionNonce, expiresAt }) => ({ nonce: /^[0-9a-f]{64}$/.test(sessionNonce), lifetimeMs: expiresAt - now }))((await requestChallenge(host.url, freshJob())).body);
const client = clientFor(host.url);
const first = await client.propose({ proposal, transportIdentity, buyerIdentityBundle: buyerBundle });
out.proposal = { disposition: first.disposition, role: first.contribution?.role ?? null, signer: first.contribution?.party ?? null };
const agreement = await core.finalizeFixedPriceAgreementContributions(plan, [buyerContribution, first.contribution], independentVerifier);
out.agreement = { hash: core.contentHash(agreement), expected: plan.agreementHash, listingRef: agreement.listingRef };
const repeat = await client.propose({ proposal, transportIdentity, buyerIdentityBundle: buyerBundle });
out.repeatSameContribution = core.canonicalize(repeat.contribution) === core.canonicalize(first.contribution);
const state = await client.agreementState(transportIdentity);
out.stateSameContribution = core.canonicalize(state.contribution) === core.canonicalize(first.contribution);
out.refusals = {
  otherListingPin: await refusedCode(() => clientFor(host.url, { ...pin, contentHash: '0'.repeat(64) }).propose({ proposal, transportIdentity, buyerIdentityBundle: buyerBundle })),
  unsigned: await (async () => { const response = await hostFetch(`${host.url}/dacs/v1/agreements/proposals`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ proposal, transportIdentity, buyerIdentityBundle: buyerBundle }) }); return { status: response.status, body: await response.json() }; })(),
  unvettedProposal: await (async () => { try { const answer = await clientFor(host.url, pin, unvetted.plan.agreementHash).propose({ proposal: unvetted.proposal, transportIdentity: unvetted.transportIdentity, buyerIdentityBundle: bundleFor(unvettedJobId) });
    return { disposition: answer.disposition ?? null, contribution: answer.contribution ?? null }; } catch (error) { return { name: error.name, code: error.code ?? null, contribution: null }; } })(),
  fabricatedVetProposal: await (async () => { try { const answer = await clientFor(host.url, pin, fabricated.plan.agreementHash).propose({ proposal: fabricated.proposal, transportIdentity: fabricated.transportIdentity, buyerIdentityBundle: bundleFor(fabricatedJobId) });
    return { disposition: answer.disposition ?? null, contribution: answer.contribution ?? null }; } catch (error) { return { name: error.name, code: error.code ?? null, contribution: null }; } })(),
  replayedPresentation: await refusedCode(() => clientFor(host.url, pin, replayed.plan.agreementHash).propose({ proposal: replayed.proposal, transportIdentity: replayed.transportIdentity, buyerIdentityBundle: bundleFor(replayedJobId) })),
  bareNoNonce: !Object.hasOwn(bundleFor(bareJobId), 'sessionNonce'),
  missingNonce: await requestContext(host.url, bareJobId),
  contextChallenge: await (async () => { const response = await hostFetch(`${host.url}/dacs/v1/agreements/context/challenge`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }); return { status: response.status, body: await response.json() }; })(),
  secondHostSameDirectory: await refusal((lease) => members(lease)),
  secondProcessSameDirectory: JSON.parse(spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--second', dataDirectory], { cwd: process.cwd(), env: process.env, encoding: 'utf8', timeout: 60000 }).stdout.trim().split('\n').at(-1)).secondProcess,
};
// The installed reader read the buyer's enrollment, and with that enrollment withdrawn it refuses the buyer's own signed request.
const readBuyer = enrollmentReads.includes(buyerKey.claim);
buyerEnrolled = false;
out.authority = { readBuyer, withdrawn: await requestChallenge(host.url, freshJob()) };
buyerEnrolled = true;
await host.close();

// Restart on the same state: the retained contribution is answered again.
host = await start();
const restarted = clientFor(host.url);
const afterRestart = await restarted.agreementState(transportIdentity);
const repeatAfterRestart = await restarted.propose({ proposal, transportIdentity, buyerIdentityBundle: buyerBundle });
out.restart = { stateSameContribution: core.canonicalize(afterRestart.contribution) === core.canonicalize(first.contribution),
  repeatSameContribution: core.canonicalize(repeatAfterRestart.contribution) === core.canonicalize(first.contribution) };
await host.close();

// With delegatedSessions the installed host owns the delegated session keys: a key's claim survives a restart on the same key, and
// neither the result nor anything printed carries the key.
const delegatedDirectory = realpathSync(mkdtempSync(join(tmpdir(), 'dacs-seller-delegated-')));
const sessionKey = randomBytes(32);
const startDelegated = async () => activeHost = await onWindowDeployment(seller.startSellerHost, { dataDirectory: delegatedDirectory, delegatedSessions: { encryptionKey: Uint8Array.from(sessionKey) },
  buildCapabilities: async (lease) => members(lease) });
const delegatedScope = { jobId: freshJob(), buyer: buyerKey.claim, listingPin: pin, expiresAt: now + 600000 };
let delegatedHost = await startDelegated();
const firstClaim = delegatedHost.sessions.begin(delegatedScope).claim;
await delegatedHost.close();
delegatedHost = await startDelegated();
out.delegated = { resultKeys: Object.keys(delegatedHost).sort(), sessionKeys: Object.keys(delegatedHost.sessions).sort(),
  claim: /^did:demos:agent:[0-9a-f]{64}$/.test(firstClaim), sameClaim: delegatedHost.sessions.begin(delegatedScope).claim === firstClaim,
  sweep: delegatedHost.sessions.sweep(), codes: delegatedHost.sessions.reports().items.map((item) => item.code) };
await delegatedHost.close();
out.delegated.keyPrinted = [sessionKey.toString('hex'), sessionKey.toString('base64'), sessionKey.toString('base64url')].some((text) => JSON.stringify(out).includes(text));
rmSync(delegatedDirectory, { recursive: true, force: true });
} catch (error) {
  out.hostError = { name: error.name, code: error.code ?? null, message: String(error.message).slice(0, 300) };
  process.exitCode = 1;
}
await activeHost?.close().catch(()=>{});
out.reached = reached;
const label = (id) => id === jobId ? 'vetted' : id === unvettedJobId ? 'unvetted' : id === fabricatedJobId ? 'fabricated' : id === replayedJobId ? 'replayed' : id === bareJobId ? 'bare' : 'other';
out.vetContextJobs = [...new Set(vetContextCalls)].map(label);
out.admittedJobs = [...new Set(admissionCalls)].map(label);
rmSync(dataDirectory, { recursive: true, force: true });
rmSync(journalDirectory, { recursive: true, force: true });
process.stdout.write(`${JSON.stringify(out)}\n`);
