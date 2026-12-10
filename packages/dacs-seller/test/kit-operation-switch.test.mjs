// The kit operation guard switched on: each guarded seller entry proceeds on valid input in its own world
// (helpers/kit-guard-admitted-worlds.mjs), and the same call in the same world refuses kit_operation_guard_off, signing and
// sending nothing, once the guard is off. Each group runs in a probe child under the admitted or the held preload. The worlds own
// exactly the inventory (helpers/kit-guard-sites.mjs), which names exactly the literal guards the source makes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ADMITTED_GROUPS } from './helpers/kit-guard-admitted-worlds.mjs';
import { GUARD_SITES, SEPARATELY_PROBED_GUARD_ENTRIES, probeCommand, runProbe } from './helpers/kit-guard-sites.mjs';

const GUARD_CODE = 'kit_operation_guard_off';
// The guarded entries the worlds cover, pinned apart from the worlds and from the inventory. `createSellerWireClientAuth` is no
// longer a guarded entry: the signed-request setup it gave moved to the signed-buyer test driver.
const BASE_GUARD_ENTRIES = ['startSellerHost', 'createSellerAgent', 'createSellerHttpHandler', 'createSellerAgentClient', 'issue', 'begin', 'runningCheck', 'reserveContext',
  'complete', 'compensate', 'reserveAccounted', 'reserveCoordinated', 'terminalSession', 'signOnce', 'anchor', 'anchorEvidence', 'reconcilePaymentEvidence', 'ensureEvidence',
  'guardedCreate', 'createNativePaymentEvidenceConsumer', 'submitNativeDemDelivery', 'createDevnetDemoDeliveryCapability.submit', 'signatureCommitmentAnchor', 'signAnchorWrite',
  'createDevnetDemoAgreementContextProvider', 'createDevnetDemoListingPublisher', 'effectBoundary', 'publish', 'storageWriteRpcSigner', 'createSellerNodeWallet',
  'createSellerWalletSession', 'sellerWalletSession.finalize', 'sellerKey.sign', 'sellerKey.readOnlyAnswerSigner',
  'sellerDelegatedKey.sign'];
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
const SEPARATELY_PROBED = ['complete', 'terminalSession', 'sellerWalletSession.finalize', 'createDemDeliveryContext', 'createNativeDemDeliveryCapability',
  'createDevnetDemoDeliveryCapability', 'agreementContextProvider.resolveBuyer', 'agreementContextProvider.recoverBuyer', 'agreementContextProvider.resolveSeller',
  ...CLIENT_METHODS.map((method) => `sellerAgentClient.${method}`),
  ...PAYMENT_EFFECTS.map((member) => `paymentEvidenceAdapter.${member}`),
  'agreementContextProvider.resumeWithheldVet', 'withheldReopen.register', 'withheldReopen.registerListingSignedHeld', 'withheldReopen.reopen', 'approveAhead',
  ...RECORDED_APPROVAL_ENTRIES];
const PAYMENT_GROUPS = ['payment-pass', 'payment-adapter'];
const START_AND_RESUME_GROUPS = ['cli-factory', 'resume'];
const WITHHELD_AND_RECORDED_GROUPS = ['vet-resume', 'withheld-reopen', 'recorded-approval'];
const GROUPS = ['host', 'admission', 'state', 'journal', 'evidence', 'agreement', 'boundary', 'anchor', 'wallet', 'key', 'delegated-key', 'context-provider', 'agent-client', 'authority',
  'listing-publish', ...PAYMENT_GROUPS, ...START_AND_RESUME_GROUPS, ...WITHHELD_AND_RECORDED_GROUPS];
// The members the start command's capability factory hands the host.
const FACTORY_MEMBERS = ['afterFinalize', 'artifactAnchor', 'buyerAccess', 'deliverableProducer', 'deliverySchemaVerifier', 'listener', 'listing', 'maxJobs', 'maxRecords', 'now',
  'participantImplementations', 'receiptFeeCeilings', 'signer', 'walletSession'];
// The held start child: the bin exits 1 with the closed projection of the guard's refusal, before it listens, reads the node,
// reads the packaged evidence or seller.json, or signs.
const HELD_START_CHILD = { exit: { code: 1, signal: null }, listened: false, stderr: '{"code":"kit_operation_guard_off"}\n',
  effects: { packagedEvidenceReads: 0, configReads: 0, signatures: 0 } };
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
  begin: { outcome: { state: 'admitted' }, signs: 0, sends: 0 },
  runningCheck: { outcome: { running: true }, signs: 0, sends: 0 },
  reserveContext: { outcome: { state: 'running' }, signs: 0, sends: 0 },
  complete: { outcome: { state: 'settled' }, signs: 0, sends: 0 },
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
  resumeRetained: { outcome: { status: 'present', artifact: true, receipt: true, retainedSent: true }, signs: 0, sends: 1 },
  resumeDevnetDemoListingPublication: { outcome: { stored: true, retainedTx: true, retainedSent: true }, signs: 0, sends: 1 },
  'agreementContextProvider.resumeWithheldVet': { outcome: { status: 'present', retainedSent: true }, signs: 0, sends: 1 },
  'withheldReopen.register': { outcome: { frozenCapability: true, eligibility: 'never-transmitted' }, signs: 0, sends: 0 },
  'withheldReopen.registerListingSignedHeld': { outcome: { frozenCapability: true, eligibility: 'never-transmitted' }, signs: 0, sends: 0 },
  'withheldReopen.reopen': { outcome: { disposition: 'included', retainedSent: true }, signs: 0, sends: 1 },
  // On a withheld commitment CREATE whose attempt left an open unsent sign line in the policy ledger: a new approval of the recorded
  // request ends that line and opens one new line for the exact request, and the release alone ends the one open line.
  approveRecorded: { outcome: { answers: ['approval'], hold: true, earlierReleased: true, openNew: true }, signs: 0, sends: 0 },
  releaseRecordedUnsent: { outcome: { openBefore: 1, openAfter: 0, earlierReleased: true }, signs: 0, sends: 0 },
};
// The approval asks of each payment call: each approval taken ahead of a CREATE asks once (the send's reopens the CREATE's), and
// a call the guard refuses asks nothing.
const paymentAsks = (entries, admitted) => Object.fromEntries(entries.map((entry) => [entry, admitted && entry.endsWith('approveAhead') ? 1 : 0]));
// A structured copy of the approved binding, which bindTp1Profile never made: the boundary and the key's read-only role refuse it,
// and a token-bearing constructor refuses it as another binding than the token's.
const COPIED_BINDING = { boundary: { name: 'WireError', code: 'tp1_binding_required' }, key: { name: 'SellerKeyError', code: 'seller_key_role_refused' },
  authority: { name: 'OperationError', code: 'authority_unbound' } };

const groupChild = (group, guard, clientAdmission = true) => runProbe('admittedGroup', { guard, args: [group], clientAdmission });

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

  for (const group of GROUPS) {
    const { entries } = ADMITTED_GROUPS[group];
    const admitted = groupChild(group, 'admitted'), held = groupChild(group, 'held');
    assert.deepEqual([admitted.guard, held.guard], ['admitted', 'held'], group);
    assert.deepEqual([Object.keys(admitted.entries), Object.keys(held.entries)], [entries, entries], `${group} measured every entry it owns`);
    // The client stays admitted in the held child too, so the refusal there is the kit guard's and not the client's hold.
    assert.deepEqual([admitted.clientStates, held.clientStates], [[ADMITTED_CLIENT], [ADMITTED_CLIENT]], `${group}: the client is admitted before each target`);
    for (const entry of entries) {
      assert.deepEqual(admitted.entries[entry], { refusal: null, ...ADMITTED[entry] }, `${group} › ${entry} proceeds with the guard on`);
      assert.deepEqual(held.entries[entry], { refusal: { name: 'KitOperationGuardError', code: GUARD_CODE, entry }, outcome: null, signs: 0, sends: 0 },
        `${group} › ${entry} refuses with the guard off, before it signs or sends`);
    }
    if (Object.hasOwn(COPIED_BINDING, group)) {
      assert.deepEqual(admitted.controls.copiedBinding, { refusal: COPIED_BINDING[group], outcome: null, signs: 0, sends: 0 }, `${group}: a copied binding refuses`);
    }
    if (PAYMENT_GROUPS.includes(group)) {
      assert.deepEqual([admitted.controls.asked, held.controls.asked], [paymentAsks(entries, true), paymentAsks(entries, false)],
        `${group}: each approval taken ahead asks once, and the guard refuses before any ask`);
    }
    if (group === 'payment-pass') {
      // Asked ahead again for an input whose CREATE it already signed, the pass answers those stored bytes instead of a new approval.
      assert.deepEqual(admitted.controls.storedBytes, { refusal: null, outcome: { sameBytes: true, nonce: 1 }, signs: 0, sends: 0 },
        'payment-pass: approveAhead on a signed input answers its stored CREATE');
    }
    if (group === 'cli-factory') {
      const reads = (read) => Object.fromEntries(START_ENTRIES.map((entry) => [entry, read]));
      assert.deepEqual([admitted.controls.read, held.controls.read], [reads(true), reads(false)], 'cli-factory: each call reads the node, and the guard refuses before any read');
      assert.deepEqual(held.controls.startChild, HELD_START_CHILD, 'cli-factory: the held start child refuses before it listens, reads or signs');
      // The counters are wired: the admitted child, which runs the same code, reads the packaged evidence and seller.json.
      const { effects } = admitted.controls.startChild;
      assert.ok(effects.packagedEvidenceReads > 0 && effects.configReads > 0, `cli-factory: the admitted start child is counted reading: ${JSON.stringify(effects)}`);
    }
  }

  // Ordering control: without the client preload the same wallet child links the client's real hold, so the wallet's request through the client gate refuses.
  const unadmitted = groupChild('wallet', 'admitted', false);
  assert.deepEqual(unadmitted.clientStates, ['held:false'], 'the client reads its held state');
  assert.equal(unadmitted.entries.createSellerNodeWallet.refusal?.code, 'profile_not_admitted', 'the client hold refuses the wallet request');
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
