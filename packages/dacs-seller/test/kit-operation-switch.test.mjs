// The kit operation guard switched on: each guarded seller entry proceeds on valid input in its own world
// (helpers/kit-guard-admitted-worlds.mjs), and the same call in the same world refuses kit_operation_guard_off, signing and
// sending nothing, once the guard is off. Each group runs in a probe child under the admitted or the held preload, and in one with
// no guard or client hook, where the shipped constants admit. The worlds own exactly the inventory (helpers/kit-guard-sites.mjs),
// which names exactly the literal guards the source makes. The re-hold tests after it switch the guard off at a point of an
// admitted effect and check that nothing more is signed or sent, and that a later switch on resumes nothing by itself.
// The client's purchase-admission double is installed first, so every source module this process loads links after it.
import '../../dacs-client/test/helpers/tp1-node-fixture.mjs';
import { windowDeployment } from './helpers/asked-line-deployment.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compositeVerificationAddress, finalityCommitmentAddress, generateCanonicalJobId } from '@kynesyslabs/dacs';
import { DACS_SELLER_DISCOVERY_PATH, DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { ADMITTED_GROUPS } from './helpers/kit-guard-admitted-worlds.mjs';
import { GUARD_SITES, SEPARATELY_PROBED_GUARD_ENTRIES, probeCommand, runProbe } from './helpers/kit-guard-sites.mjs';

const { setKitOperationGuardForTest: setGuard } = await import('../src/kit-operation-guard.mjs');
const { suspensionState } = await import('../src/dacs/operation-suspension.mjs');
const { SIGNED_BYTES, ebWorld } = await import('./helpers/effect-boundary-fixture.mjs');
const { admittedJob, post, switchHost } = await import('./helpers/kit-switch-host.mjs');
const { hostBuyer } = await import('./helpers/host-context-client.mjs');
const { pendingCreate } = await import('./helpers/retained-create-recovery.mjs');
const { NOW } = await import('./helpers/protocol-fixture.mjs');
const { PAST_LEASE_MS, assertResumeSent, assertWithheld, ownKeyWorld, resumeHostWorld, resumeJob, resumeSnapshot } = await import('./helpers/seller-resume-host-world.mjs');
const { storeOver } = await import('./helpers/suspension-world.mjs');

const GUARD_CODE = 'kit_operation_guard_off';
// The guarded entries the worlds cover, pinned apart from the worlds and from the inventory. `createSellerWireClientAuth` is no
// longer a guarded entry: the signed-request setup it gave moved to the signed-buyer test driver.
const BASE_GUARD_ENTRIES = ['sellerDirectedVet', 'startSellerHost', 'createSellerAgent', 'createSellerHttpHandler', 'createSellerAgentClient', 'issue', 'begin', 'runningCheck', 'reserveContext',
  'complete', 'compensate', 'recheckBuyer', 'reserveAccounted', 'reserveCoordinated', 'terminalSession', 'signOnce', 'anchor', 'anchorEvidence', 'reconcilePaymentEvidence', 'ensureEvidence',
  'guardedCreate', 'createNativePaymentEvidenceConsumer', 'submitNativeDemDelivery', 'createDevnetDemoDeliveryCapability.submit', 'signatureCommitmentAnchor', 'signAnchorWrite',
  'createDevnetDemoAgreementContextProvider', 'createDevnetDemoListingPublisher', 'effectBoundary', 'publish', 'storageWriteRpcSigner', 'createSellerNodeWallet',
  'createSellerWalletSession', 'sellerWalletSession.finalize', 'sellerKey.sign', 'sellerKey.readOnlyAnswerSigner',
  'sellerDelegatedKey.sign', 'twoSidedHost.readVetPair'];
const REMOVED_GUARD_ENTRIES = ['createSellerWireClientAuth'];
const CLIENT_METHODS = ['propose', 'agreementState', 'commit', 'commitOnSignature', 'submitPayment', 'bundleRequest', 'countersign', 'confirmBuyerCopy', 'agreementContext',
  'contextChallenge'];
// The Vet provider's and the kit client's methods, the three TP-1 token constructors and the listing publish command, pinned the same way.
const CAPABILITY_AND_COMMAND_GUARD_ENTRIES = ['agreementContextProvider.resolveBuyer', 'agreementContextProvider.recoverBuyer', 'agreementContextProvider.resolveSeller',
  ...CLIENT_METHODS.map((method) => `sellerAgentClient.${method}`), 'createDemDeliveryContext', 'createNativeDemDeliveryCapability', 'createDevnetDemoDeliveryCapability',
  'runListingPublish', 'postDirectoryHint'];
const PAYMENT_EFFECTS = ['approveAhead', 'signCreate', 'approveSendAhead', 'broadcast'];
const PAYMENT_OWNERS = ['paymentEvidence', 'paymentEvidenceAdapter'];
// The payment-evidence pass's and the wallet adapter's effect members and the issued wallet's own approveAhead, pinned the same way.
const PAYMENT_GUARD_ENTRIES = [...PAYMENT_OWNERS.flatMap((owner) => PAYMENT_EFFECTS.map((member) => `${owner}.${member}`)), 'approveAhead'];
const START_ENTRIES = ['createSellerCapabilityFactory', 'createSellerEnrollmentSource', 'runStart', 'createTestnetAdmission'];
// The start command's entries and the two explicit resumes of a withheld CREATE, pinned the same way.
const START_AND_RESUME_GUARD_ENTRIES = [...START_ENTRIES, 'resumeRetained', 'resumeDevnetDemoListingPublication'];
const RECORDED_APPROVAL_ENTRIES = ['approveRecorded', 'releaseRecordedUnsent'];
// The Vet provider's resume of a withheld Vet, the withheld-broadcast reopen and the issued wallet's recorded approval, pinned the same way.
const WITHHELD_AND_RECORDED_GUARD_ENTRIES = ['agreementContextProvider.resumeWithheldVet', 'withheldReopen.register', 'withheldReopen.registerListingSignedHeld', 'withheldReopen.reopen',
  ...RECORDED_APPROVAL_ENTRIES];
// The entries the off-state probe cannot reach, in order: the capability-only and token entries, then the Vet provider's, the kit
// client's and the wallet adapter's, then the Vet resume, the withheld-reopen members and the issued wallet's own approveAhead,
// approveRecorded and releaseRecordedUnsent.
const SEPARATELY_PROBED = ['sellerDirectedVet', 'twoSidedHost.readVetPair', 'complete', 'terminalSession', 'sellerWalletSession.finalize', 'createDemDeliveryContext', 'createNativeDemDeliveryCapability',
  'createDevnetDemoDeliveryCapability', 'agreementContextProvider.resolveBuyer', 'agreementContextProvider.recoverBuyer', 'agreementContextProvider.resolveSeller',
  ...CLIENT_METHODS.map((method) => `sellerAgentClient.${method}`),
  ...PAYMENT_EFFECTS.map((member) => `paymentEvidenceAdapter.${member}`),
  'agreementContextProvider.resumeWithheldVet', 'withheldReopen.register', 'withheldReopen.registerListingSignedHeld', 'withheldReopen.reopen', 'approveAhead',
  ...RECORDED_APPROVAL_ENTRIES];
const PAYMENT_GROUPS = ['payment-pass', 'payment-adapter'];
const START_AND_RESUME_GROUPS = ['cli-factory', 'resume'];
const WITHHELD_AND_RECORDED_GROUPS = ['vet-resume', 'withheld-reopen', 'recorded-approval'];
const GROUPS = ['host', 'admission', 'state', 'journal', 'evidence', 'agreement', 'boundary', 'anchor', 'wallet', 'key', 'delegated-key', 'vet-pair', 'context-provider', 'agent-client', 'authority',
  'listing-publish', ...PAYMENT_GROUPS, ...START_AND_RESUME_GROUPS, ...WITHHELD_AND_RECORDED_GROUPS];
// The members the start command's capability factory hands the host.
const FACTORY_MEMBERS = ['afterFinalize', 'artifactAnchor', 'buyerAccess', 'deliverableProducer', 'deliverySchemaVerifier', 'listener', 'listing', 'maxJobs', 'maxRecords', 'newOrdersUntil',
  'now', 'participantImplementations', 'receiptFeeCeilings', 'signer', 'walletSession'];
// The held start child: the bin exits 1 with the closed projection of the guard's refusal, before it listens, reads the node,
// reads the packaged evidence or seller.json, or signs.
const HELD_START_CHILD = { exit: { code: 1, signal: null }, listened: false, stderr: '{"code":"kit_operation_guard_off"}\n',
  effects: { packagedEvidenceReads: 0, configReads: 0, signatures: 0 }, preloads: { kitGuardFixture: true, clientAdmission: true } };
// The preloads each start child is given: the held and admitted children keep the kit guard fixture and the client admission
// preload, and the shipped child has neither.
const START_PRELOADS = { held: { kitGuardFixture: true, clientAdmission: true }, admitted: { kitGuardFixture: true, clientAdmission: true },
  shipped: { kitGuardFixture: false, clientAdmission: false } };
// The client's admission as its own two readers see it in a shipped child, once every fixture of a group has loaded.
const SHIPPED_CLIENT = { state: 'testnet-tp1', admitted: true };
// The payment answers: an approval taken ahead is a hold on the exact request the ledger recorded, which is the fixture's own request, and
// the approval of a send also names the signed CREATE's bytes; a signature is that recorded CREATE at the account's next nonce; a send is
// accepted and applied on the node under the signed hash.
const APPROVAL_HOLD = { answers: ['approval'], hold: true, text: true, names: true };
const PAYMENT_ADMITTED = { approveAhead: { outcome: APPROVAL_HOLD, signs: 0, sends: 0 },
  signCreate: { outcome: { answers: ['nonce', 'signedTransaction', 'txHash'], sameHash: true, nonce: 1, recordedCreate: true }, signs: 1, sends: 0 },
  approveSendAhead: { outcome: { ...APPROVAL_HOLD, createBytes: true }, signs: 0, sends: 0 }, broadcast: { outcome: { status: 'accepted', sameHash: true, applied: true }, signs: 0, sends: 1 } };
// Every group's children start with the client admitted, so a world that crosses the client's purchase gate (the evidence and
// wallet worlds compose the node wallet) is never measured under the client's hold, and a new world cannot be left out.
const ADMITTED_CLIENT = 'testnet-tp1:true';
// What each entry's valid call answers with the guard on, and the signatures and sends it made.
const ADMITTED = {
  startSellerHost: { outcome: { listening: true, closed: true }, signs: 0, sends: 0 },
  createSellerAgent: { outcome: { receivesProposals: true }, signs: 0, sends: 0 },
  createSellerHttpHandler: { outcome: { status: 200 }, signs: 0, sends: 0 },
  createSellerAgentClient: { outcome: { answer: { ok: true }, reads: 1 }, signs: 0, sends: 0 },
  issue: { outcome: { issued: true }, signs: 0, sends: 0 },
  sellerDirectedVet: { outcome: { decision: 'pass' }, signs: 0, sends: 0 },
  begin: { outcome: { state: 'admitted' }, signs: 0, sends: 0 },
  runningCheck: { outcome: { running: true }, signs: 0, sends: 0 },
  reserveContext: { outcome: { state: 'running' }, signs: 0, sends: 0 },
  complete: { outcome: { state: 'settled' }, signs: 0, sends: 0 },
  recheckBuyer: { outcome: { state: 'admitted' }, signs: 0, sends: 0 },
  compensate: { outcome: { state: 'aborted' }, signs: 0, sends: 0 },
  reserveAccounted: { outcome: { state: 'new' }, signs: 0, sends: 0 },
  reserveCoordinated: { outcome: { state: 'new' }, signs: 0, sends: 0 },
  terminalSession: { outcome: { terminal: true, state: 'finalised' }, signs: 0, sends: 0 },
  signOnce: { outcome: { signatureMatches: true }, signs: 1, sends: 0 },
  anchor: { outcome: { receipt: 'finalized', hasAnchor: true }, signs: 0, sends: 1 },
  anchorEvidence: { outcome: { status: 'submitted' }, signs: 1, sends: 1 },
  reconcilePaymentEvidence: { outcome: { status: 'applied' }, signs: 0, sends: 0 },
  ensureEvidence: { outcome: { status: 'applied' }, signs: 0, sends: 0 },
  guardedCreate: { outcome: { status: 'accepted' }, signs: 1, sends: 1 },
  createNativePaymentEvidenceConsumer: { outcome: { disposition: 'indeterminate', nodeRead: true, pinnedEndpoint: true }, signs: 0, sends: 0 },
  submitNativeDemDelivery: { outcome: { status: 'accepted' }, signs: 0, sends: 1 },
  'createDevnetDemoDeliveryCapability.submit': { outcome: { status: 'accepted' }, signs: 0, sends: 1 },
  signAnchorWrite: { outcome: { receipt: 'finalized' }, signs: 1, sends: 0 },
  signatureCommitmentAnchor: { outcome: { anchored: 'TEST anchored' }, signs: 0, sends: 1 },
  createDevnetDemoAgreementContextProvider: { outcome: { disposition: 'present' }, signs: 2, sends: 2 },
  createDevnetDemoListingPublisher: { outcome: { listingPinned: true }, signs: 1, sends: 1 },
  effectBoundary: { outcome: { transmitted: 'accepted' }, signs: 1, sends: 1 },
  publish: { outcome: { status: 'indeterminate', unsignedRows: 1, capturedRequests: 1 }, signs: 0, sends: 1 },
  storageWriteRpcSigner: { outcome: { hexSignature: true }, signs: 1, sends: 0 },
  createSellerNodeWallet: { outcome: { address: true, clientRequestAnswered: true }, signs: 0, sends: 0 },
  createSellerWalletSession: { outcome: { finalize: true }, signs: 0, sends: 0 },
  'sellerWalletSession.finalize': { outcome: { finalized: true }, signs: 0, sends: 0 },
  'sellerKey.sign': { outcome: { signatureBytes: 64 }, signs: 1, sends: 0 },
  'sellerKey.readOnlyAnswerSigner': { outcome: { readyTrueSignatureBytes: 64 }, signs: 1, sends: 0 },
  'sellerDelegatedKey.sign': { outcome: { signatureBytes: 64 }, signs: 1, sends: 0 },
  'twoSidedHost.readVetPair': { outcome: { ownRecord: true, peerReceipt: { from: 'chain', state: 'finalized' }, reads: { own: 1, peer: 1 }, snapshot: true }, signs: 0, sends: 0 },
  'agreementContextProvider.resolveBuyer': { outcome: { disposition: 'present', sameScope: true }, signs: 2, sends: 2 },
  'agreementContextProvider.recoverBuyer': { outcome: { disposition: 'present', sameContext: true }, signs: 0, sends: 0 },
  'agreementContextProvider.resolveSeller': { outcome: { disposition: 'present', sameContext: true }, signs: 0, sends: 0 },
  ...Object.fromEntries(CLIENT_METHODS.map((method) => [`sellerAgentClient.${method}`, { outcome: { answer: { ok: true, method } }, signs: 0, sends: 1 }])),
  createDemDeliveryContext: { outcome: { labelled: true }, signs: 0, sends: 0 },
  createNativeDemDeliveryCapability: { outcome: { labelled: true }, signs: 0, sends: 0 },
  createDevnetDemoDeliveryCapability: { outcome: { labelled: true, submits: true }, signs: 0, sends: 0 },
  runListingPublish: { outcome: { reported: true, origin: 'adopted', listingVersion: 1 }, signs: 0, sends: 1 },
  postDirectoryHint: { outcome: { outcome: 'registered', status: 200 }, signs: 0, sends: 1 },
  ...Object.fromEntries(PAYMENT_OWNERS.flatMap((owner) => PAYMENT_EFFECTS.map((member) => [`${owner}.${member}`, PAYMENT_ADMITTED[member]]))),
  approveAhead: PAYMENT_ADMITTED.approveAhead,
  createSellerCapabilityFactory: { outcome: { phase: 'running', members: FACTORY_MEMBERS }, signs: 0, sends: 0 },
  createSellerEnrollmentSource: { outcome: { frozen: true, signedSet: true }, signs: 0, sends: 0 },
  runStart: { outcome: { ready: 200, exit: { code: 0, signal: null } }, signs: 0, sends: 0 },
  createTestnetAdmission: { outcome: { frozen: true, passedThrough: true, readStatus: 'ok', records: 1 }, signs: 0, sends: 0 },
  // The probe resumes immediately. The guard admits it, but the saved confirmation is not due.
  resumeRetained: { refusal: { name: 'Error', code: 'indeterminate' }, outcome: null, signs: 0, sends: 0 },
  resumeDevnetDemoListingPublication: { outcome: { stored: true, retainedTx: true, retainedSent: true }, signs: 0, sends: 1 },
  // The five-minute request lease expires halfway through the Vet confirmation interval.
  'agreementContextProvider.resumeWithheldVet': { refusal: { name: 'Error', code: 'seller_stopped' }, outcome: null, signs: 0, sends: 0 },
  'withheldReopen.register': { outcome: { frozenCapability: true, eligibility: 'never-transmitted' }, signs: 0, sends: 0 },
  'withheldReopen.registerListingSignedHeld': { outcome: { frozenCapability: true, eligibility: 'never-transmitted' }, signs: 0, sends: 0 },
  'withheldReopen.reopen': { outcome: { disposition: 'included', retainedSent: true }, signs: 0, sends: 1 },
  // The key was asked. Outside a job-resume pass neither a new question nor
  // release of unused approvals can replace or end this sign line.
  approveRecorded: { outcome: { answers: ['answer'], hold: false, earlierReleased: false, openNew: false }, signs: 0, sends: 0 },
  releaseRecordedUnsent: { outcome: { openBefore: 1, openAfter: 1, earlierReleased: false }, signs: 0, sends: 0 },
};
// The approval asks of each payment call: each approval taken ahead of a CREATE asks once (the send's reopens the CREATE's), and
// a call the guard refuses asks nothing.
const paymentAsks = (entries, admitted) => Object.fromEntries(entries.map((entry) => [entry, admitted && entry.endsWith('approveAhead') ? 1 : 0]));
// A structured copy of the approved binding, which bindTp1Profile never made: the boundary and the key's read-only role refuse it,
// and a token-bearing constructor refuses it as another binding than the token's.
const COPIED_BINDING = { boundary: { name: 'WireError', code: 'tp1_binding_required' }, key: { name: 'SellerKeyError', code: 'seller_key_role_refused' },
  authority: { name: 'OperationError', code: 'authority_unbound' } };

const groupChild = (group, guard, clientAdmission = true) => runProbe('admittedGroup', { guard, args: [group], clientAdmission });
// The groups whose setup withholds a CREATE by re-holding the client through its test seam. Their shipped child keeps the kit
// guard as shipped and admits the client through that seam; every other group's shipped child reads both shipped constants.
const CLIENT_SEAM_GROUPS = ['resume', 'vet-resume', 'withheld-reopen', 'recorded-approval'];
const shippedChild = (group) => (CLIENT_SEAM_GROUPS.includes(group)
  ? runProbe('admittedGroup', { guard: 'shipped', args: [group, 'client-seam'], clientSeam: true }) : runProbe('admittedGroup', { guard: 'shipped', args: [group] }));

const sourceDirectory = fileURLToPath(new URL('../src/', import.meta.url));
const LITERAL_GUARD = /assertKitOperationAdmitted\('([^']+)'\)/g;
const sorted = (names) => [...names].sort();
const distinct = (names) => [...new Set(names)];
// The entries of the literal assertKitOperationAdmitted('<entry>') calls of each module under src/, once per module and keyed as
// GUARD_SITES keys its modules. A module may name an entry another module also guards, such as the two listing publish commands.
const literalGuardsByModule = () => Object.fromEntries(readdirSync(sourceDirectory, { recursive: true }).filter((name) => name.endsWith('.mjs'))
  .map((name) => [`src/${name}`, sorted(distinct([...readFileSync(join(sourceDirectory, name), 'utf8').matchAll(LITERAL_GUARD)].map(([, entry]) => entry)))])
  .filter(([, entries]) => entries.length > 0));
const literalGuardEntries = () => Object.values(literalGuardsByModule()).flat();
// Fails unless each module of `sites` names each of its entries once, the distinct entries are exactly the entries the worlds own
// (each owned by one group), and each module's row is exactly the literal guards that module makes.
function assertFullInventory(sites) {
  for (const [module, entries] of Object.entries(sites)) assert.equal(new Set(entries).size, entries.length, `${module} names each of its entries once`);
  assert.deepEqual(sorted(Object.values(ADMITTED_GROUPS).flatMap(({ entries }) => entries)), sorted(distinct(Object.values(sites).flat())), 'each guarded entry is owned by exactly one world');
  assert.deepEqual(literalGuardsByModule(), Object.fromEntries(Object.entries(sites).map(([module, entries]) => [module, sorted(entries)])),
    'each module\'s literal guards are its guarded entries, and each guarded entry is a literal guard of its module');
}

test('with the guard on, each seller inventory path proceeds under the approved binding', () => {
  const inventory = Object.values(GUARD_SITES).flat();
  assert.deepEqual(Object.keys(ADMITTED_GROUPS), GROUPS);
  assertFullInventory(GUARD_SITES);
  assert.equal(literalGuardEntries().filter((entry) => entry === 'approveAhead').length, 1, 'the issued wallet\'s approveAhead is one literal guard, apart from the two qualified ones');
  const owned = GROUPS.flatMap((group) => ADMITTED_GROUPS[group].entries);
  const pinned = [...BASE_GUARD_ENTRIES, ...CAPABILITY_AND_COMMAND_GUARD_ENTRIES, ...PAYMENT_GUARD_ENTRIES, ...START_AND_RESUME_GUARD_ENTRIES, ...WITHHELD_AND_RECORDED_GUARD_ENTRIES];
  for (const entry of pinned) {
    assert.ok(inventory.includes(entry), `${entry} is a guarded entry`);
    assert.equal(owned.filter((name) => name === entry).length, 1, `${entry} has exactly one world`);
  }
  for (const entry of owned) assert.ok(pinned.includes(entry) && inventory.includes(entry), `${entry} is a pinned guarded entry`);
  for (const entry of REMOVED_GUARD_ENTRIES) assert.equal(inventory.includes(entry), false, `${entry} is no longer guarded`);
  assert.deepEqual(SEPARATELY_PROBED_GUARD_ENTRIES, SEPARATELY_PROBED);
  for (const entry of SEPARATELY_PROBED_GUARD_ENTRIES) assert.ok(inventory.includes(entry), `${entry} is a guarded entry`);

  // The groups that re-hold the client through its test seam cannot read the shipped readers after their fixtures load, so both
  // shipped constants and the client's two real readers are read once here, in a child that has no seam.
  assert.deepEqual(runProbe('shippedConstants', { guard: 'shipped' }), { client: SHIPPED_CLIENT, kit: { guard: 'testnet-tp1', admitted: true } },
    'the shipped client and kit constants admit, through the real readers');
  for (const group of GROUPS) {
    const { entries } = ADMITTED_GROUPS[group];
    // The shipped child has no kit guard loader and no client admission preload: the shipped constants alone admit its calls.
    const admitted = groupChild(group, 'admitted'), held = groupChild(group, 'held'), shipped = shippedChild(group);
    assert.deepEqual([admitted.guard, held.guard, shipped.guard], ['admitted', 'held', 'shipped'], group);
    assert.deepEqual([Object.keys(admitted.entries), Object.keys(held.entries), Object.keys(shipped.entries)], [entries, entries, entries], `${group} measured every entry it owns`);
    // The client stays admitted in the held child too, so the refusal there is the kit guard's and not the client's hold.
    assert.deepEqual([admitted.clientStates, held.clientStates], [[ADMITTED_CLIENT], [ADMITTED_CLIENT]], `${group}: the client is admitted before each target`);
    // Shipped, the client's own readers, linked before any fixture, read the shipped constant before each target and after the last fixture.
    assert.deepEqual([shipped.clientStates, shipped.shippedClient], [[ADMITTED_CLIENT], CLIENT_SEAM_GROUPS.includes(group) ? undefined : SHIPPED_CLIENT],
      `${group}: the shipped client admits and no fixture changed it`);
    for (const entry of entries) {
      assert.deepEqual(admitted.entries[entry], { refusal: null, ...ADMITTED[entry] }, `${group} › ${entry} proceeds with the guard on`);
      assert.deepEqual(shipped.entries[entry], { refusal: null, ...ADMITTED[entry] }, `${group} › ${entry} proceeds under the shipped guard`);
      assert.deepEqual(held.entries[entry], { refusal: { name: 'KitOperationGuardError', code: GUARD_CODE, entry }, outcome: null, signs: 0, sends: 0 },
        `${group} › ${entry} refuses with the guard off, before it signs or sends`);
    }
    if (Object.hasOwn(COPIED_BINDING, group)) {
      for (const run of [admitted, shipped]) {
        assert.deepEqual(run.controls.copiedBinding, { refusal: COPIED_BINDING[group], outcome: null, signs: 0, sends: 0 }, `${group} (${run.guard}): a copied binding refuses`);
      }
    }
    if (group === 'vet-pair') {
      assert.deepEqual([admitted.controls.reads, shipped.controls.reads, held.controls.reads], [{ own: 1, peer: 1 }, { own: 1, peer: 1 }, { own: 0, peer: 0 }],
        'vet-pair: the pair is read once from the chain, and the guard refuses before any read');
    }
    if (PAYMENT_GROUPS.includes(group)) {
      assert.deepEqual([admitted.controls.asked, shipped.controls.asked, held.controls.asked], [paymentAsks(entries, true), paymentAsks(entries, true), paymentAsks(entries, false)],
        `${group}: each approval taken ahead asks once, and the guard refuses before any ask`);
    }
    if (group === 'payment-pass') {
      // Asked ahead again for an input whose CREATE it already signed, the pass answers those stored bytes instead of a new approval.
      for (const run of [admitted, shipped]) {
        assert.deepEqual(run.controls.storedBytes, { refusal: null, outcome: { sameBytes: true, nonce: 1 }, signs: 0, sends: 0 },
          `payment-pass (${run.guard}): approveAhead on a signed input answers its stored CREATE`);
      }
    }
    if (group === 'cli-factory') {
      const reads = (read) => Object.fromEntries(START_ENTRIES.map((entry) => [entry, read]));
      assert.deepEqual([admitted.controls.read, shipped.controls.read, held.controls.read], [reads(true), reads(true), reads(false)],
        'cli-factory: each call reads the node, and the guard refuses before any read');
      assert.deepEqual(held.controls.startChild, HELD_START_CHILD, 'cli-factory: the held start child refuses before it listens, reads or signs');
      // The counters are wired: the admitted and shipped children, which run the same code, read the packaged evidence and seller.json.
      for (const run of [admitted, shipped]) {
        const { effects, exit, listened } = run.controls.startChild;
        assert.deepEqual([exit, listened], [{ code: 0, signal: null }, true], `cli-factory: the ${run.guard} start child listens and exits cleanly`);
        assert.ok(effects.packagedEvidenceReads > 0 && effects.configReads > 0, `cli-factory: the ${run.guard} start child is counted reading: ${JSON.stringify(effects)}`);
      }
      // The guarded start child keeps both preloads in its two modes; only the shipped child runs without them.
      for (const run of [held, admitted, shipped]) assert.deepEqual(run.controls.startChild.preloads, START_PRELOADS[run.guard], `cli-factory: the ${run.guard} start child's preloads`);
    }
  }

  // Ordering control: without the client preload the same wallet child links the client's real state, which admits as shipped,
  // so the wallet's request through the client gate proceeds.
  const unpreloaded = groupChild('wallet', 'admitted', false);
  assert.deepEqual(unpreloaded.clientStates, [ADMITTED_CLIENT], 'the client reads its shipped state');
  assert.equal(unpreloaded.entries.createSellerNodeWallet.refusal, null, 'the shipped client admits the wallet request');
});

test('omitting the wallet approveAhead guard from the inventory fails the full guard equality', () => {
  assertFullInventory(GUARD_SITES);
  const inventory = Object.values(GUARD_SITES).flat();
  const omitted = Object.fromEntries(Object.entries(GUARD_SITES).map(([module, entries]) => [module, entries.filter((entry) => entry !== 'approveAhead')]));
  assert.deepEqual(inventory.filter((entry) => !Object.values(omitted).flat().includes(entry)), ['approveAhead'], 'only the wallet\'s approveAhead is left out; both qualified approveAhead entries stay');
  assert.throws(() => assertFullInventory(omitted), assert.AssertionError);
  // Each module's own literal guards are compared, so an entry another module also guards cannot stand in for one left out here.
  const listing = { ...GUARD_SITES, 'src/cli/main.mjs': [] };
  assert.throws(() => assertFullInventory(listing), assert.AssertionError);
});

test('a shipped probe starts without the client preload however it is asked, so it reads the client\'s real state', () => {
  const preloaded = (guard, clientAdmission) => probeCommand('admittedGroup', { guard, args: ['wallet'], clientAdmission }).args.some((argument) => argument.includes('kit-guard-client-admitted.mjs'));
  assert.deepEqual([preloaded('shipped', true), preloaded('shipped', false), preloaded('admitted', true), preloaded('held', true), preloaded('admitted', false)], [false, false, true, true, false]);
});

// ---------------------------------------------------------------- re-holding: the guard switched off during admitted work

const SUSPENDED = { code: 'seller_stopped', cause: 'operation_suspended' };
const RESUME_TEST = { timeout: 300_000 };
const CONFIRMATION_GAP_MS = 600_000;

test('with the guard on, a fresh explicit commitment resume sends the retained CREATE once when confirmation is due', RESUME_TEST, async t => {
  const r = await ownKeyWorld(t, { deployment: windowDeployment(t) }), jobId = resumeJob(36), address = finalityCommitmentAddress(jobId);
  const retained = await assertWithheld(r, jobId, await r.commit(jobId, { withhold: true }));
  const before = await resumeSnapshot(r, jobId, address);
  r.clock.advance(CONFIRMATION_GAP_MS);
  const answer = await r.commit(jobId, { resume: true });
  assert.deepEqual([answer.status, answer.body.status], [200, 'committed'], JSON.stringify(answer.body));
  await assertResumeSent(r, jobId, address, retained, before);
  const read = await r.world.port.artifactAnchor.readRetained({ logicalAddress: address, artifactKind: 'FinalityCommitmentRecord' });
  assert.deepEqual([read.status, read.artifact !== undefined, read.receipt !== undefined], ['present', true, true]);
});

test('with the guard on, a fresh explicit Vet resume sends the retained CREATE once when confirmation is due', RESUME_TEST, async t => {
  const r = await ownKeyWorld(t, { vetResume: true, deployment: windowDeployment(t) }), jobId = resumeJob(37);
  const address = compositeVerificationAddress(jobId, r.world.signer.claim);
  const { answer, body } = await r.firstContext(jobId, { withhold: address });
  const retained = await assertWithheld(r, jobId, answer, address);
  const before = await resumeSnapshot(r, jobId, address);
  r.clock.advance(CONFIRMATION_GAP_MS);
  const resumed = await r.send(DACS_SELLER_HTTP_PATHS.context, jobId, body, { resume: true, address });
  assert.deepEqual([resumed.status, resumed.body.disposition], [200, 'present'], JSON.stringify(resumed.body));
  // Finishing the context also signs the buyer's Vet. The retained seller Vet is never signed again.
  await assertResumeSent(r, jobId, address, retained, before, { signedAfter: 1 });
});

// A canonical job id of this file's own, one per test.
const jobOf = (seed) => generateCanonicalJobId({ timestamp: NOW, entropy: Buffer.alloc(10, seed) });
const statesOf = async (history, lane) => (await history.read(lane)).map((record) => record.state);
const latestOf = async (dataDirectory, operationId) => {
  const { seq, state, cause, boundary } = await storeOver(dataDirectory).latest(operationId);
  return { seq, state, cause, boundary };
};
const carriesCosignature = (answer) => typeof JSON.parse(answer.bytes)?.contribution?.signature?.value === 'string';

test('guard on to off between admission and signature signs nothing', async (t) => {
  t.after(() => setGuard('testnet-tp1'));
  const e = await ebWorld(t), first = e.build();
  // The pass's authority read comes after its entry checks admitted it and before its signature: the guard goes off there.
  e.control.readHook = (n, scope, base) => { setGuard('off'); return base(scope); };
  await assert.rejects(first.boundary.pass(e.op(), e.sign(), e.send()), { code: GUARD_CODE });
  assert.deepEqual([e.counts.signer, e.counts.transport], [0, 0], 'nothing was signed or sent');
  assert.equal((await statesOf(first.history, 'lane-1')).includes('signed'), false, 'no signed record');
  assert.deepEqual(await latestOf(e.dataDirectory, 'op-1'), { seq: 1, state: 'suspended', cause: GUARD_CODE, boundary: 'EB5r' }, 'one suspension, for the guard');
  // On again and restarted, the operation stays suspended and is refused before its signer.
  e.control.readHook = null;
  setGuard('testnet-tp1');
  await assert.rejects(e.build().boundary.pass(e.op(), e.sign(), e.send()), SUSPENDED);
  assert.equal(e.counts.signer, 0, 'the signer was never called');
});

test('guard on to off between signature and transmission keeps the signature signed-held', RESUME_TEST, async (t) => {
  t.after(() => setGuard('testnet-tp1'));
  // The effect boundary's own pass: the guard goes off as the signer returns, after the signature is recorded and before dispatch.
  const e = await ebWorld(t), first = e.build();
  const signThenOff = () => { const bytes = e.sign()(); setGuard('off'); return bytes; };
  await assert.rejects(first.boundary.pass(e.op(), signThenOff, e.send()), { code: GUARD_CODE });
  assert.deepEqual([e.counts.signer, e.counts.transport], [1, 0], 'signed once, nothing sent');
  const held = await first.history.read('lane-1');
  assert.deepEqual(held.map((record) => record.state), ['signed', 'signed-held'], 'the signature was recorded, then held');
  assert.equal(held[1].cause.code, GUARD_CODE, 'it was held for the guard');
  assert.equal(held[1].artifactHash, held[0].artifactHash, 'the held record names the signed bytes');
  assert.deepEqual(Buffer.from(held[0].bytes, 'base64'), Buffer.from(SIGNED_BYTES), 'the stored bytes are the signed ones');
  setGuard('testnet-tp1');
  await assert.rejects(e.build().boundary.pass(e.op(), e.sign(), e.send()), SUSPENDED);
  assert.deepEqual([e.counts.signer, e.counts.transport], [1, 0], 'on again, a retry signs and sends nothing by itself');

  // The seller's Agreement co-signature, signed and kept with the proposal's answer: re-held, the state read that would carry it
  // is a signed refusal that carries no co-signature and signs nothing; on again, the answer stays suspended and nothing is signed anew.
  const w = await switchHost(t), host = await w.start();
  const job = await admittedJob(w, host, jobOf(0x31));
  assert.equal((await job.propose()).status, 200);
  const open = await job.cosignedState();
  assert.equal(carriesCosignature(open), true, 'admitted, the read carries the co-signature');
  setGuard('off');
  const effects = w.counts.effect, readOnly = w.counts.readOnly;
  for (let repeat = 0; repeat < 2; repeat += 1) {
    const refused = await job.cosignedState();
    assert.equal(refused.status, 503, refused.bytes.toString());
    await job.verify(refused);
    assert.equal(carriesCosignature(refused), false, 'no co-signature was transmitted');
  }
  assert.ok(w.counts.readOnly > readOnly, 'the refusals are signed by the read-only role');
  setGuard('testnet-tp1');
  const again = await job.cosignedState();
  await job.verify(again);
  assert.equal(carriesCosignature(again), false, 'on again, the co-signature answer is not sent by itself');
  assert.equal(w.counts.effect, effects, 'no effect signature after the guard went off');
});

test('guard off during restart recovery allows readback only, zero broadcasts. A host started with the guard on and then re-held keeps readback (with its integrity-signed records), read-only answers, signed refusals and discovery with ready:false verifiable under the valid binding, through the actual wire paths; effect signatures and co-signature answers refuse', RESUME_TEST, async (t) => {
  t.after(() => setGuard('testnet-tp1'));
  // A host started with the guard on answers a proposal and keeps the job's commitment CREATE, which an earlier process signed and
  // may have sent: its anchor reads it pending, open to one resend.
  const w = await switchHost(t), first = await w.start();
  const job = await admittedJob(w, first, jobOf(0x41));
  const proposed = await job.propose();
  assert.equal(proposed.status, 200, proposed.bytes.toString());
  await job.anchorAgreement(proposed);
  w.anchor.pending = await pendingCreate(t, () => false);
  await first.close();
  // The restart opens the stores, whose records verify by their integrity signatures, or the host would not start. Its start is
  // itself a guarded entry, so the host is re-held once started and before any request: the retained CREATE's recovery, which a
  // request that reaches the anchor runs, then runs with the guard off.
  const host = await w.start();
  setGuard('off');
  const effects = w.counts.effect, executes = w.executes(), readOnly = w.counts.readOnly;
  const state = await job.state();
  assert.equal(state.status, 200, state.bytes.toString());
  await job.verify(state);
  for (const [label, answer] of [['a commitment', await job.commit()], ['a proposal', await job.propose()], ['a co-signature read', await job.cosignedState()]]) {
    assert.equal(answer.status, 503, `${label}: ${answer.bytes}`);
    await job.verify(answer);
  }
  const discovery = await post(host, DACS_SELLER_DISCOVERY_PATH, { method: 'GET' });
  assert.equal(discovery.status, 200, discovery.bytes.toString());
  assert.equal((await (await hostBuyer(host, w.f.listing, {})).verifyDiscovery(Buffer.from(discovery.bytes))).ready, false, 'discovery is signed ready:false and verifies');
  assert.ok(w.counts.readOnly > readOnly, 'the answers are signed by the read-only role');
  assert.deepEqual(w.anchor.reads.filter((read) => read.resend), [], 'no read asked for a resend');
  assert.deepEqual([w.anchor.pending.resends, w.anchor.publishes], [[], []], 'the retained CREATE was not sent again and nothing was published');
  assert.deepEqual([w.executes(), w.counts.effect], [executes, effects], 'zero broadcasts and zero effect signatures');
});

test('guard off with queued work, then on again: the work stays suspended until a new explicit request', RESUME_TEST, async (t) => {
  t.after(() => setGuard('testnet-tp1'));
  const r = await resumeHostWorld(t), jobId = resumeJob(35);
  await r.agree(jobId);
  // The guard goes off as the node answers the commitment CREATE's confirmation: the CREATE is signed and kept, never sent.
  const remove = r.world.addReply((row) => { if (row.body?.params?.[0]?.extra === 'confirmTx') setGuard('off'); return undefined; });
  const stopped = await r.commit(jobId);
  remove();
  assert.equal(stopped.status, 503, JSON.stringify(stopped.body));
  const [suspended, ...others] = (await suspensionState(r.files.dataDirectory)).filter((item) => item.cause === GUARD_CODE);
  assert.deepEqual([others.length, suspended?.state], [0, 'suspended'], 'one operation is suspended for the guard');
  const latest = await latestOf(r.files.dataDirectory, suspended.operationId), sent = r.effects();
  assert.deepEqual([r.confirms(jobId).length, r.broadcasts(jobId)], [1, []], 'the CREATE was signed and confirmed, and never broadcast');

  // On again, then a restart: startup recovery, a due timer and sweep and a continuation sign and send nothing.
  setGuard('testnet-tp1');
  await r.restart();
  r.clock.advance(PAST_LEASE_MS);
  const read = await r.state(jobId);
  assert.equal(read.status, 200, JSON.stringify(read.body));
  // The restarted host's own transaction signatures.
  const signs = () => r.world.trace.events().filter((event) => event === 'sign').length;
  const unchanged = async (label) => {
    assert.deepEqual([r.broadcasts(jobId), r.effects()], [[], sent], `${label}: nothing was confirmed or broadcast`);
    assert.equal(signs(), 0, `${label}: nothing was signed`);
    assert.deepEqual(await latestOf(r.files.dataDirectory, suspended.operationId), latest, `${label}: the guard's suspension is still the latest record, with no resumed record`);
  };
  await unchanged('after the restart');
  // A new buyer-signed request naming the job is answered without a send; its repeat changes nothing.
  for (const label of ['the new request', 'its repeat']) {
    r.clock.advance(PAST_LEASE_MS);
    const answer = await r.commit(jobId);
    assert.deepEqual([answer.status, answer.body?.error], [503, 'operation_uncertain'], `${label}: ${JSON.stringify(answer.body)}`);
    await unchanged(label);
  }
});

test('a held publish that leaves an anchor-journal row is reported, not passed as the guard\'s refusal', async (t) => {
  const { anchorFixture } = await import('./helpers/anchor-isolated-fixture.mjs');
  const cleanups = [];
  const context = { guard: 'held', setGuard: () => {}, after: (cleanup) => cleanups.push(cleanup), mock: {}, controls: {}, noteClient: () => {} };
  t.after(async () => { for (const cleanup of cleanups.reverse()) await cleanup(); });
  const writesThenRefuses = async () => {
    const world = await anchorFixture();
    return { ...world, publish: async () => {
      world.journal.rows.set('TEST-intent', { stage: 'unsigned' });
      const { KitOperationGuardError } = await import('../src/kit-operation-guard.mjs');
      throw new KitOperationGuardError('publish');
    } };
  };
  const entries = await ADMITTED_GROUPS.anchor.run(context, { fixture: writesThenRefuses });
  assert.deepEqual(entries.publish, { refusal: { name: 'Error', code: 'publish_left_journal_row', entry: undefined }, outcome: null, signs: 0, sends: 0 });
});
