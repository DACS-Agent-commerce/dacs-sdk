// The command line's composition pieces over the seller wallet-session world: the client's scripted TP-1 node, the real port,
// stages and state lock. Retained Listing CREATE histories come from a real runCreate pass of the anchor-shaped CREATE, stopped
// before anything is broadcast; every test counts the node's confirmTx and broadcastTx bodies and the transaction signatures.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import fs, { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { canonicalize, contentHash, generateCanonicalJobId, listingAddress, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_DOMAINS, assertTp1Authority, TESTNET_PROFILE_TP1 } from '@kynesyslabs/dacs/wire';
import { ARTIFACT_JOURNAL, COMPOSITION_JOURNAL, ENDPOINT, T0, jsonResponse, ok, privateDataDirectory, replayNode, spyTransactionSignatures } from './helpers/seller-node-wallet-world.mjs';
import { createSellerWalletSession, mnemonicSigner, portOptions, walletSessionWorld } from './helpers/seller-wallet-session-world.mjs';
import { listingCreateRequest, pendingNode } from './helpers/listing-create-fixture.mjs';
import { railSteward } from './helpers/rail-authority-fixture.mjs';
import { DEPLOYMENT_OBSERVED_AT } from './helpers/recorded-testnet-node.mjs';

// Client modules load after the helpers, which install the client's purchase-hold test hook first.
const { DEVNET_DEMO_ARTIFACT_KIND, tp1AuthorityLabel } = await import('@kynesyslabs/dacs-client/node-wallet');
const composition = await import('../src/cli/seller-composition.mjs');
const { sellerWithheldReopen } = await import('../src/devnet-demo/seller-wallet-session.mjs');
const { SELLER_TRANSPORT_AUTHORITY } = await import('../src/devnet-demo/connection-authority.mjs');
const { composeSellerApproval, createExactOperatorApproval } = await import('../src/devnet-demo/operator-approval.mjs');
const { readPackagedDeploymentRecord } = await import('../src/devnet-demo/deployment-qualification.mjs');
const { publishListingStage } = await import('../src/cli/listing-publication-record.mjs');
const { logicalListingAddress } = await import('../src/dacs/listing.mjs');
const { listingPin } = await import('../src/dacs/purchase-protocol.mjs');
const { createEffectBoundary } = await import('../src/dacs/effect-boundary.mjs');
const { createEffectHistory } = await import('../src/dacs/effect-history.mjs');
const { createOperationSuspensions } = await import('../src/dacs/operation-suspension.mjs');
const { createSellerCreatePass } = await import('../src/devnet-demo/create-pass.mjs');
const { createEffectHistory: createClientEffectHistory } = await import('../../dacs-client/src/wallet/effect-history.mjs');
const { openSellerStages } = await import('../src/dacs/host-stages.mjs');
const { TP1_PROFILE, testWalletSession } = await import('./helpers/kit-wallet-session.mjs');
const { createPassiveListingReader } = await import('../src/devnet-demo/passive-listing-reader.mjs');
const { buyer, seller } = await import('./helpers/protocol-fixture.mjs');
const { OperationError } = await import('../src/operations.mjs');
const { fixtureListing } = await import('./fixtures/listings.mjs');

const KIT = fileURLToPath(new URL('../', import.meta.url));
const REPOSITORY = fileURLToPath(new URL('../../../', import.meta.url));
const SELLER_WALLET_JOURNAL = 'seller-wallet.sqlite';
const DAY_MS = 86_400_000;
const CREATE_OP = 'demo/artifact/TEST-retained-listing';
const BUILD_CODES = ['node_build_unverified', 'node_build_drift', 'node_build_unavailable', 'node_build_timeout', 'node_build_fixture'];

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const sent = (node) => ({ confirms: node.confirms.length, broadcasts: node.broadcasts.length });
// SHA-256 of every file of the two opened journals (the database and its side files), by name.
const journalHashes = (directory) => Object.fromEntries(readdirSync(directory).filter((name) => name.startsWith(COMPOSITION_JOURNAL) || name.startsWith(ARTIFACT_JOURNAL))
  .sort().map((name) => [name, sha(readFileSync(join(directory, name)))]));

/** The exact manual approver in `directory`'s ledger behind composeSellerApproval, with the operator limit `maxTotalOs`; `asked` lists what it was shown. */
function exactApproval(t, directory, answer = true, maxTotalOs = '50000000000') {
  const asked = [], evidencePath = join(directory, 'seller-approvals.jsonl');
  const exact = createExactOperatorApproval({ maxTotalOs, evidencePath, sellerApproval: { mode: 'manual' }, now: () => T0,
    authorize: (shown) => { asked.push(shown); return answer; } });
  t.after(() => exact.stop());
  const ledger = () => (existsSync(evidencePath) ? readFileSync(evidencePath, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []);
  return { approve: composeSellerApproval({ mode: 'manual', policy: exact, manual: exact }), asked, ledger };
}

/**
 * A finalized world whose wallet retained one Listing CREATE: the anchor-shaped request runs in one runCreate pass, which is
 * stopped right after the transaction signature (`stopAt` 'confirm'), right after the node acknowledged the confirmation
 * ('broadcast'), or not at all ('none'). Resolves `{ world, session, logicalAddress, signatures }`.
 */
async function retainedCreate(t, stopAt) {
  let stopped = false;
  const signatures = await spyTransactionSignatures(t.mock, () => { if (stopAt === 'confirm') stopped = true; });
  const world = await walletSessionWorld(t);
  const { session } = await world.finalize();
  const request = listingCreateRequest({ transport: session.transport, address: session.address, signer: world.signer, nonce: world.node.nonce + 1 });
  // A CREATE sent whole is acknowledged and never applied; its status read fails, which ends the transport's inclusion wait at once.
  world.node.reply = stopAt === 'none' ? pendingNode({ statusUnavailable: true })
    : (row) => { if (stopAt === 'broadcast' && row.body?.params[0].extra === 'confirmTx') stopped = true; };
  const wallet = session.walletFactory({ anchorJournal: session.artifactJournal });
  await world.port.runCreate({ operationId: CREATE_OP, lane: 'seller-wallet', operationClass: 'job-create', currentAuthorization: () => !stopped },
    () => wallet.request(request)).catch(() => { /* the stopped pass's refusal; its history is what the tests read */ });
  world.node.reply = null;
  return { world, session, logicalAddress: request.params[0].logicalAddress, signatures };
}

/** Closes `world` and opens the same directory and node again, as one clean restart does. */
async function restart(t, world) {
  await world.stages.close();
  world.lock.release();
  const next = await walletSessionWorld(t, { directory: world.directory, node: world.node, options: { journalMode: 'open' } });
  return { world: next, session: (await next.finalize()).session };
}

/** A retained CREATE after one clean restart, with its history read and the counters zeroed. */
async function restartedRetained(t, stopAt) {
  const first = await retainedCreate(t, stopAt);
  const { world, session } = await restart(t, first.world);
  const history = await composition.readListingCreateHistory({ transport: session.transport, address: session.address, logicalAddress: first.logicalAddress });
  return { world, session, history, signatures: first.signatures, before: sent(world.node), signed: first.signatures.length };
}

const dispatch = (r, approve, changes = {}) => composition.dispatchRetainedListingCreate({ session: r.session, runCreate: r.world.port.runCreate, history: r.history, approve,
  signer: r.world.signer, currentAuthorization: () => true, ...changes });

// `history` with its signed CREATE's amount and fees replaced; its bytes are never sent.
function withSignedFees(history, amount, fees) {
  const tx = structuredClone(history.signed.tx);
  Object.assign(tx.content, { amount, transaction_fee: { ...tx.content.transaction_fee, ...fees } });
  return { ...history, signed: { ...history.signed, tx } };
}

// `history` with `change(edits)` applied to a copy of its signed CREATE's gcr_edits; its bytes are never sent.
function withSignedEdits(history, change) {
  const tx = structuredClone(history.signed.tx);
  change(tx.content.gcr_edits, tx.content);
  return { ...history, signed: { ...history.signed, tx } };
}

// The fixture CREATE's whole signed debit: its 1 DEM network fee, 1 DEM storage fee removal and 1 DEM SDK gas removal.
const WHOLE_DEBIT_OS = '3000000000';
// What the amount and the three signed fees alone add up to for the fixture CREATE: 1 DEM, below its whole debit.
const FEES_ONLY_OS = '1000000000';

// A node reply that answers confirmTx with `answer(tx)` instead of the serving node's valid confirmation.
const confirmWith = (answer) => (row) => {
  const call = row.body?.params[0];
  return call?.extra === 'confirmTx' ? jsonResponse(answer(structuredClone(call.data))) : undefined;
};
// A runCreate over a fresh kit boundary of `r`'s world whose per-write fee ceiling is `ceiling` OS, as a configuration lowered between runs gives.
function kitPassWithCeiling(r, ceiling) {
  const clock = { now: () => 0, after: () => () => {} }, stopped = async () => false;
  const effectBoundary = createEffectBoundary({ assertLocalEffectAdmission: () => {}, stopped, binding: r.world.stages.binding, currentLocal: r.world.stages.local, feeCeilingOs: ceiling,
    history: createEffectHistory({ dataDirectory: r.world.directory }), clock, suspensions: createOperationSuspensions({ dataDirectory: r.world.directory, now: Date.now }) });
  return createSellerCreatePass({ effectBoundary, session: r.session, stopped, feeCeilingOs: ceiling, clock: r.world.options.clock }).runCreate;
}

const validConfirmation = (tx, data = {}) => ok({ data: { valid: true, reference_block: 7, message: 'TEST-valid', gas_operation: null, transaction: tx, ...data } });

test('the CLI\'s full node connection, signing key, loadKeyRecord, exact approval, shared two-journal mode and three publication policies build a production port and stages over the fixture node; sellerNodeConnection imports the sole SELLER_TRANSPORT_AUTHORITY export from connection-authority.mjs and passes that identical value to the port, while its passive reader shares the connection\'s endpoint and pinned fetch; two port openings over the same directory select create then open with both journals kept and preserved; one missing journal or an existing seller-wallet.sqlite refuses seller_capability_unavailable; a non-function fetchImpl throws TypeError; its authority equals tp1AuthorityLabel of the binding, a missing readDeploymentEvidence function is refused before the connection opens, and a non-root rpcUrl is refused transport_mismatch before any wallet or journal file opens', async (t) => {
  const directory = privateDataDirectory(t), node = replayNode();
  assert.throws(() => composition.sellerNodeConnection({ rpcUrl: `${ENDPOINT}rpc` }, { fetchImpl: node.fetch }), { code: 'transport_mismatch' });
  assert.throws(() => composition.sellerNodeConnection({ rpcUrl: ENDPOINT }, { fetchImpl: 'TEST-fetch' }), TypeError);
  assert.deepEqual(readdirSync(directory), [], 'nothing opened in the data directory');
  const connection = composition.sellerNodeConnection({ rpcUrl: ENDPOINT }, { fetchImpl: node.fetch });
  assert.deepEqual(connection, { endpoint: ENDPOINT, transportAuthority: SELLER_TRANSPORT_AUTHORITY, fetchImpl: node.fetch });
  assert.ok(Object.isFrozen(connection));
  const publications = composition.sellerPublications(composition.sellerPublicationAuthority());
  const options = () => ({ ...connection, publications, journalMode: composition.sellerJournalMode(directory), approvalMode: 'manual', approve: exactApproval(t, directory).approve });
  const withoutEvidence = await portOptions(node, async () => new Uint8Array(), { ...options(), readDeploymentEvidence: undefined });
  assert.throws(() => createSellerWalletSession(withoutEvidence), { name: 'TypeError', message: /readDeploymentEvidence/ });
  assert.deepEqual(node.reads, [], 'the refused port opened no connection');
  assert.equal(options().journalMode, 'create');
  const first = await walletSessionWorld(t, { directory, node, options: options() });
  assert.equal(first.options.transportAuthority, SELLER_TRANSPORT_AUTHORITY);
  await first.finalize();
  assert.equal(composition.sellerPublicationAuthority(), tp1AuthorityLabel(first.stages.binding));
  await first.stages.close();
  first.lock.release();
  const created = journalHashes(directory);
  assert.equal(composition.sellerJournalMode(directory), 'open');
  const second = await walletSessionWorld(t, { directory, node, options: options() });
  await second.finalize();
  assert.deepEqual(second.issuanceJournals(), [COMPOSITION_JOURNAL, ARTIFACT_JOURNAL], 'the reopened port kept both journals');
  const reopened = journalHashes(directory);
  for (const name of [COMPOSITION_JOURNAL, ARTIFACT_JOURNAL]) {
    assert.ok(created[name], `${name} was created by the first opening`);
    assert.equal(reopened[name], created[name], `${name} is byte-identical after the second opening`);
  }
  assert.equal(existsSync(join(directory, SELLER_WALLET_JOURNAL)), false);
  for (const present of [[COMPOSITION_JOURNAL], [ARTIFACT_JOURNAL], [COMPOSITION_JOURNAL, ARTIFACT_JOURNAL, SELLER_WALLET_JOURNAL], [SELLER_WALLET_JOURNAL]]) {
    const other = privateDataDirectory(t);
    for (const name of present) writeFileSync(join(other, name), '');
    assert.throws(() => composition.sellerJournalMode(other), { code: 'seller_capability_unavailable', detail: 'walletSession' }, present.join(', '));
  }
  // The passive reader takes the connection's endpoint and pinned fetch, never the global fetch.
  const origins = [];
  const globalFetch = t.mock.method(globalThis, 'fetch', () => { throw new Error('TEST the global fetch must not be used'); });
  const pinned = async (url) => { origins.push(new URL(url).origin); return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } }); };
  const readerConnection = composition.sellerNodeConnection({ rpcUrl: ENDPOINT }, { fetchImpl: pinned });
  const reader = createPassiveListingReader({ endpoint: readerConnection.endpoint, fetchImpl: readerConnection.fetchImpl });
  t.after(() => reader.close());
  await assert.rejects(reader.readPublishedListing({ logicalAddress: listingAddress(seller.claim, 'TEST-new', 1), writer: seller.claim }));
  assert.ok(origins.length > 0, 'the read went through the pinned fetch');
  assert.deepEqual([...new Set(origins)], [new URL(readerConnection.endpoint).origin], 'every read went to the connection\'s endpoint');
  assert.equal(globalFetch.mock.callCount(), 0, 'the global fetch was never called');
});

test('publication stage inputs admit no buyer: entriesFor is inert with no retained job, a not-yet-published version has a pin without a content hash, and a published Listing uses listingPin(listing); malformed claim, listingId or version throws TypeError; a signed null-hash delegation cannot reach bootstrap.enter on this publication path', async (t) => {
  const signer = await mnemonicSigner(), listing = fixtureListing(signer, { listingId: 'TEST-published', now: T0 });
  const unpublished = composition.sellerStageInputs({ claim: signer.claim, listingId: 'TEST-new', version: 2 });
  assert.deepEqual(Object.keys(unpublished).sort(), ['listingPin', 'participantImplementations', 'sellerClaim']);
  assert.deepEqual(unpublished.listingPin, { listingId: 'TEST-new', version: 2, contentHash: null });
  assert.equal(unpublished.sellerClaim, signer.claim);
  assert.deepEqual(await unpublished.participantImplementations.entriesFor(signer.claim, { sessionId: 'TEST-session' }), [], 'no buyer is enrolled');
  const published = composition.sellerStageInputs({ claim: signer.claim, listingId: listing.listingId, version: listing.listingVersion, listing });
  assert.deepEqual(published.listingPin, listingPin(listing));
  for (const input of [{ claim: null, listingId: 'TEST-new', version: 1 }, { claim: signer.claim, listingId: 7, version: 1 }, { claim: signer.claim, listingId: 'TEST-new', version: 0 },
    { claim: signer.claim, listingId: 'TEST-new', version: 1.5 }]) assert.throws(() => composition.sellerStageInputs(input), TypeError, JSON.stringify(input));
  // The stages a publication opens from these inputs answer no buyer, for an unpublished version and for a published Listing.
  const jobId = generateCanonicalJobId({ timestamp: T0, entropy: Buffer.alloc(10, 7) });
  // `enter` registers a scope only through its async-local store, so a call count there shows whether anything entered one.
  const entered = t.mock.method(AsyncLocalStorage.prototype, 'enterWith');
  for (const [label, inputs] of [['unpublished', composition.sellerStageInputs({ claim: seller.claim, listingId: 'TEST-new', version: 1 })],
    ['published', composition.sellerStageInputs({ claim: signer.claim, listingId: listing.listingId, version: listing.listingVersion, listing })]]) {
    const entriesBefore = entered.mock.callCount();
    const stages = await openSellerStages({ walletSession: testWalletSession().walletSession, ...inputs, retainedJob: () => null, maxConcurrent: 1 });
    t.after(() => stages.close());
    assert.equal(stages.bootstrap.current(jobId), null, `${label}: the publication enters no scope`);
    await assert.rejects(assertTp1Authority(stages.binding, stages.local(), [buyer.claim, inputs.sellerClaim], jobId), { code: 'tp1_participant_profile_mismatch' }, label);
    assert.equal(entered.mock.callCount(), entriesBefore, `${label}: opening the stages and the authority check enter no scope`);
    // The host's request path (called here directly) opens a scope for a buyer-signed delegation naming the stage's own pin, a null
    // content hash included; that scope still enrolls no buyer.
    const delegated = party(1), delegatedJob = generateCanonicalJobId({ timestamp: T0, entropy: Buffer.alloc(10, 9) });
    const payload = { version: '1', kind: 'seller-session-delegation', buyer: delegated.claim, sessionPublicKey: party(3).raw, seller: inputs.sellerClaim, listingPin: inputs.listingPin,
      jobId: delegatedJob, notBefore: T0 - 30000, expiresAt: T0 + 3600000, profile: { ...TP1_PROFILE, modules: TESTNET_PROFILE_TP1.tuple, recordWrites: 'before-agreement/v1' } };
    const signature = delegated.signBytes(Buffer.from(DACS_SELLER_HTTP_DOMAINS.delegation + canonicalize(payload))).toString('base64url');
    const header = Buffer.from(canonicalize({ payload: {}, signature: 'A'.repeat(86), delegation: { payload, signature } })).toString('base64url');
    const handle = stages.bootstrap.enter(header);
    try {
      assert.equal(entered.mock.callCount(), entriesBefore + 1, `${label}: the counter sees the direct entry`);
      assert.equal(handle.scope?.jobId, delegatedJob, `${label}: the signed delegation opens its scope`);
      await assert.rejects(assertTp1Authority(stages.binding, stages.local(), [delegated.claim, inputs.sellerClaim], delegatedJob), { code: 'tp1_participant_profile_mismatch' }, `${label}: the delegated buyer is still refused`);
    } finally { handle.end(); }
  }
});

// An Ed25519 party from a one-byte seed: its claim, raw public key and signer.
function party(seed) {
  const key = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.alloc(32, seed)]), format: 'der', type: 'pkcs8' });
  const raw = createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
  return { claim: `did:demos:agent:${raw}`, raw, signBytes: (bytes) => sign(null, bytes, key) };
}

test('the signed rail adapter rejects unsigned, fixture, disabled and non-live rail definitions before signing and returns PA-1 resolution with a detached copy of listingDefinition for the verified live DEM rail', () => {
  const steward = railSteward('composition adapter');
  const load = composition.sellerListingRailResolution(steward.railAuthority());
  const resolution = load();
  assert.deepEqual(resolution, { trustPhase: 'PA-1', trustPolicyAcceptsPA1: true, registry: { state: 'not-used', entries: [], definitions: [] },
    inCodeDefinitions: [{ railId: 'demos-native:DEM', railVersion: 1, phaseHandler: 'pay-dem', governanceAnchoring: 'in-code', signatureValid: true }] });
  resolution.inCodeDefinitions[0].railId = 'TEST-changed';
  assert.equal(load().inCodeDefinitions[0].railId, 'demos-native:DEM', 'each resolution is a detached copy');
  const refused = { unsigned: { ...steward.railAuthority(), rail: steward.unsignedRail() }, fixture: null, simulated: { simulatedFixture: true },
    disabled: steward.railAuthority({ changes: { availability: 'disabled' } }), gated: steward.railAuthority({ changes: { availability: 'gated' } }),
    mocked: steward.railAuthority({ changes: { availability: 'mocked' } }) };
  for (const [label, record] of Object.entries(refused)) assert.throws(() => composition.sellerListingRailResolution(record), { code: 'listing_evidence_invalid' }, label);
});

test('the retained local pin view counts distinct stage-5 pins by canonical bytes, treats the same pin on resume as idempotent, and refuses history-unavailable for a symlink, duplicate listing id, unreadable directory or invalid stage record', async (t) => {
  const signer = await mnemonicSigner();
  const publish = (directory, listingId, listing = fixtureListing(signer, { listingId, now: T0 })) => publishListingStage(directory, listingId, 5, { origin: 'adopted', listing,
    logicalAddress: logicalListingAddress(listing), listingVersion: listing.listingVersion, reference: { nativeAddress: 'TEST-native', transactionRef: { value: 'a'.repeat(64) } },
    signedProjection: { TEST: 'projection' }, contentHash: contentHash(listing), observedAt: T0 }).then(() => listing);
  const directory = privateDataDirectory(t);
  assert.deepEqual(await composition.readRetainedListingPins(directory), new Set(), 'no listing directory is an empty view');
  const listings = [await publish(directory, 'TEST-a'), await publish(directory, 'TEST-b')];
  mkdirSync(join(directory, 'listing', 'TEST-in-progress'));
  const pins = await composition.readRetainedListingPins(directory);
  assert.deepEqual(pins, new Set(listings.map((listing) => canonicalize(listingPin(listing)))));
  assert.ok(pins.has(canonicalize({ contentHash: contentHash(listings[0]), version: 1, listingId: 'TEST-a' })), 'the same pin on resume is already counted');
  const refusals = {
    symlink: (d) => symlinkSync(join(d, 'listing', 'TEST-a'), join(d, 'listing', 'TEST-link')),
    'duplicate listing id': (d) => publish(d, 'TEST-c', listings[0]),
    'unreadable directory': (d) => { rmSync(join(d, 'listing'), { recursive: true }); writeFileSync(join(d, 'listing'), 'TEST-not-a-directory'); },
    'invalid stage record': (d) => { mkdirSync(join(d, 'listing', 'TEST-bad')); writeFileSync(join(d, 'listing', 'TEST-bad', '5-published.json'), '{"stage":5}\n'); },
  };
  for (const [label, damage] of Object.entries(refusals)) {
    const damaged = privateDataDirectory(t);
    await publish(damaged, 'TEST-a');
    await damage(damaged);
    await assert.rejects(composition.readRetainedListingPins(damaged), { code: 'listing_publication_unresolved', detail: 'history-unavailable' }, label);
  }
});

test('Listing publication continues after a wallet message signature and a restart', async (t) => {
  const first = await walletSessionWorld(t), { session: initial } = await first.finalize();
  const wallet = initial.walletFactory({ anchorJournal: initial.artifactJournal });
  const pass = { lane: 'seller-wallet', operationClass: 'job-create', currentAuthorization: () => true };
  const answer = await first.port.runCreate({ ...pass, operationId: 'demo/artifact/TEST-message' },
    () => wallet.request({ method: 'sign', params: ['TEST general message'] }));
  assert.equal(answer.success, true);
  const { world, session } = await restart(t, first);
  const { transport, address } = session;
  assert.ok((await transport.journal.entries()).some(([, row]) => row?.kind === 'signature' && row.state === 'signed'));
  const request = listingCreateRequest({ transport, address, signer: world.signer, nonce: world.node.nonce + 1 });
  const read = () => composition.readListingCreateHistory({ transport, address, logicalAddress: request.params[0].logicalAddress });
  assert.deepEqual(await read(), { signed: null, records: [], submission: null });
  const publisher = session.walletFactory({ anchorJournal: session.artifactJournal });
  await world.port.runCreate({ ...pass, operationId: CREATE_OP }, () => publisher.request(request));
  assert.equal((await read()).signed.operationId, CREATE_OP);
  assert.equal(world.node.broadcasts.length, 1);
});

test('Listing history excludes only the exact wallet message signature record', async () => {
  const operationId = 'wallet-message:38ebf47c-8e04-4ac7-8c39-a3faa01dbff9';
  const encoded = (text) => ({ artifactHash: sha(text), bytes: Buffer.from(text).toString('base64') });
  const signature = { lane: operationId, operationId, kind: 'signature', paidWrite: false, pinVersion: TP1_PROFILE.pinVersion,
    passId: 'p1', state: 'signed', ...encoded('ab'.repeat(64)) };
  const read = async (change) => {
    const rows = [];
    const journal = { entries: async () => rows, withOwnedOrAcquiredLane: (lane, work) => work(), appendUnderLock: (lane, key, row) => rows.push([key, row]) };
    await createClientEffectHistory({ journal }).append({ ...signature, ...change });
    return composition.readListingCreateHistory({ transport: { journal }, address: seller.address, logicalAddress: listingAddress(seller.claim, 'TEST-new', 1) });
  };
  assert.deepEqual(await read({}), { signed: null, records: [], submission: null });
  for (const change of [
    { operationId: 'another' }, { lane: 'other', operationId: 'other' }, { kind: 'native' }, { paidWrite: true },
    { pinVersion: null }, { passId: 'p2' }, { debitOs: '1' }, { artifactHash: '0'.repeat(64) },
    { bytes: signature.bytes + '!' }, encoded('ab'.repeat(63)), encoded('z'.repeat(128)),
  ]) await assert.rejects(read(change), { code: 'listing_publication_unresolved', detail: 'history-unavailable' });
});

test('the Listing CREATE history read returns the one signed Listing CREATE of this writer and logical address with every record of its artifact in commit order and the matching lane/intent answer class, an empty history when there is none, and refuses listing_publication_unresolved{history-unavailable} for an unreadable journal, a malformed or conflicting answer pair, two Listing CREATEs or two operations; the two opened journals are byte-identical before and after and seller-wallet.sqlite remains absent', async (t) => {
  const { world, session, logicalAddress } = await retainedCreate(t, 'broadcast');
  const read = (transport = session.transport, at = logicalAddress) => composition.readListingCreateHistory({ transport, address: session.address, logicalAddress: at });
  assert.deepEqual(await read(session.transport, `${logicalAddress}-TEST-other`), { signed: null, records: [], submission: null });
  const before = journalHashes(world.directory), reads = world.node.reads.length;
  const history = await read();
  assert.deepEqual(journalHashes(world.directory), before, 'the read changed no journal file');
  assert.equal(world.node.reads.length, reads, 'the read asked the node nothing');
  assert.equal(existsSync(join(world.directory, SELLER_WALLET_JOURNAL)), false);
  assert.equal(history.signed.operationId, CREATE_OP);
  assert.equal(history.signed.tx.content.data[1].metadata.logicalAddress, logicalAddress);
  assert.equal(history.signed.artifactHash, sha(JSON.stringify(history.signed.tx)));
  assert.deepEqual(history.records.map((record) => record.state), ['signed', 'confirm-started', 'confirm-acknowledged', 'signed', 'dispatch-started', 'dispatch-withheld']);
  assert.equal(history.submission, null);
  const rows = await session.transport.journal.entries();
  const over = (changed) => read({ journal: { entries: async () => changed } });
  const { tx, lane } = history.signed;
  const pair = (stage, submission, signed = tx) => [lane, `devnet/native-transfer/${tx.hash}`].map((key) => [key, { stage, hash: tx.hash, signedTransaction: signed,
    storageWriteSubmission: submission, storageWriteSubmissionProfile: 'hash-or-validator-relay/v3' }]);
  assert.equal((await over([...rows, ...pair('broadcast-answered', 'unknown')])).submission, 'not-accepted');
  assert.equal((await over([...rows, ...pair('broadcast-accepted', 'accepted')])).submission, 'accepted');
  const signedRow = rows.find(([, value]) => value?.state === 'signed' && value.artifactHash === history.signed.artifactHash);
  const secondTx = { ...structuredClone(tx), hash: 'f'.repeat(64) }, secondBytes = Buffer.from(JSON.stringify(secondTx));
  const secondCreate = { ...signedRow[1], artifactHash: sha(secondBytes), bytes: secondBytes.toString('base64') };
  const otherOperation = { ...signedRow[1], passId: 'TEST-other-pass', operationId: 'demo/artifact/TEST-other' };
  const keyOf = (record) => `eb/${encodeURIComponent(record.lane)}/${record.artifactHash}/${encodeURIComponent(record.passId)}/${encodeURIComponent(record.state)}`;
  const nullBytes = Buffer.from('null'), nullHash = sha(nullBytes);
  const nonListingBytes = Buffer.from(JSON.stringify({ hash: 'e'.repeat(64), content: { type: 'storageProgram', from: session.address, nonce: 2, data: ['storageProgram', { operation: 'CREATE_STORAGE_PROGRAM', metadata: { logicalAddress: `${logicalAddress}-other`, artifactKind: 'Deliverable' } }] } }));
  const nonListingHash = sha(nonListingBytes);
  const refused = {
    'unreadable journal': { entries: async () => { throw new Error('TEST-journal-closed'); } },
    'malformed answer pair': { entries: async () => [...rows, pair('broadcast-answered', 'unknown')[0]] },
    'conflicting answer pair': { entries: async () => [...rows, ...pair('broadcast-answered', 'unknown', secondTx)] },
    'two Listing CREATEs': { entries: async () => [...rows, [keyOf(secondCreate), secondCreate]] },
    'two operations': { entries: async () => [...rows, [keyOf(otherOperation), otherOperation]] },
    'malformed record key': { entries: async () => [...rows, [`eb/${encodeURIComponent(lane)}/${history.signed.artifactHash}/TEST-extra/part/signed`, signedRow[1]]] },
    'corrupt lane key': { entries: async () => [['eb/badkey', { state: 'signed' }]] },
    'undecodable signed bytes': { entries: async () => [[signedRow[0], { ...signedRow[1], bytes: '!!!not-base64!!!' }]] },
    'non-object signed JSON': { entries: async () => [[`eb/${encodeURIComponent(lane)}/${nullHash}/TEST-null/signed`, { lane, artifactHash: nullHash, passId: 'TEST-null', state: 'signed', operationId: 'op-null', bytes: nullBytes.toString('base64') }]] },
    'mismatched non-Listing record': { entries: async () => [[`eb/${encodeURIComponent(lane)}/${nonListingHash}/TEST-other/signed`, { lane: 'other-lane', artifactHash: nonListingHash, passId: 'TEST-other', state: 'signed', operationId: 'op-other', bytes: nonListingBytes.toString('base64') }]] },
  };
  for (const [label, journal] of Object.entries(refused)) {
    await assert.rejects(read({ journal }), (error) => error.code === 'listing_publication_unresolved' && error.detail === 'history-unavailable' && error.cause !== undefined, label);
  }
});

test('after a normal operator stop and one clean restart, retained dispatch validates the canonical signed amount, each signed network_fee, rpc_fee and additional_fee and the signed storage fee and SDK gas removals before approval and passes that same total as runCreate.debitOs in one paid pass; the exact request has method sendTransaction, artifactKind Listing, logicalAddress, hash and nonce, and content.debit.totalOs equals the signed amount plus all three fees plus both removals for decimal-OS and integer-DEM fee cases; the ledger records that approval hash and total; signed-only, withheld or acknowledged-confirmation history makes exactly one fresh node confirmation of the retained bytes before at most one broadcast, with zero new CREATE signatures; a non-default configured ceiling below that total refuses write-fee-cap before send and this test fails if debitOs is removed; malformed debit, declined approval, possible earlier dispatch, signed-held or unavailable history and a final stop send nothing', async (t) => {
  await t.test('an acknowledged confirmation after a normal operator stop and one clean restart is confirmed by the node once more, then broadcast once', async (t) => {
    const r = await restartedRetained(t, 'broadcast');
    assert.deepEqual(r.history.records.map((record) => record.state).slice(1, 3), ['confirm-started', 'confirm-acknowledged'], 'an old acknowledgement is retained');
    const approval = exactApproval(t, r.world.directory);
    const answer = await dispatch(r, approval.approve);
    assert.equal(answer?.result, 200, JSON.stringify(answer));
    const { tx } = r.history.signed;
    assert.deepEqual(sent(r.world.node), { confirms: r.before.confirms + 1, broadcasts: r.before.broadcasts + 1 }, 'the old acknowledgement is not reused: one fresh confirmation, one broadcast');
    assert.deepEqual(r.world.node.confirms.at(-1), tx, 'the node confirmed the retained bytes');
    assert.deepEqual(r.world.node.broadcasts.at(-1), tx, 'the broadcast carried the retained bytes');
    assert.equal(r.signatures.length, r.signed, 'no transaction was signed again');
    assert.equal(approval.asked.length, 1);
    const { approvalHash, request } = approval.asked[0];
    assert.deepEqual([tx.content.amount, tx.content.transaction_fee.network_fee, tx.content.transaction_fee.rpc_fee, tx.content.transaction_fee.additional_fee],
      ['0', '1000000000', '0', '0'], 'the retained CREATE signs a 1 DEM network fee');
    assert.deepEqual(tx.content.gcr_edits.filter((edit) => edit.type === 'balance').map(({ operation, account, amount }) => ({ operation, account, amount })),
      [{ operation: 'remove', account: r.session.address, amount: '1000000000' }, { operation: 'remove', account: r.session.address, amount: '1000000000' }],
      'the retained CREATE signs a 1 DEM storage fee removal and a 1 DEM SDK gas removal');
    assert.deepEqual({ method: request.method, address: request.address, ...request.content }, { method: 'sendTransaction', address: r.session.address, kind: DEVNET_DEMO_ARTIFACT_KIND,
      action: 'retained DACS storage anchor CREATE', artifactKind: 'Listing', owner: r.world.signer.claim, wallet: r.session.address,
      logicalAddress: tx.content.data[1].metadata.logicalAddress, hash: tx.hash, nonce: tx.content.nonce, timestamp: tx.content.timestamp, debit: { totalOs: WHOLE_DEBIT_OS } });
    const recorded = approval.ledger().filter((line) => line.approvalHash === approvalHash).map(({ decision, totalOs }) => ({ decision, totalOs }));
    assert.deepEqual(recorded, [{ decision: 'approved', totalOs: WHOLE_DEBIT_OS }], 'the ledger records the approval hash and total');
  });

  await t.test('a confirmation a stop withheld confirms the identical bytes once and broadcasts once', async (t) => {
    const r = await restartedRetained(t, 'confirm');
    assert.deepEqual(r.history.records.map((record) => record.state), ['signed', 'confirm-started', 'confirm-withheld']);
    assert.equal((await dispatch(r, exactApproval(t, r.world.directory).approve))?.result, 200);
    assert.deepEqual(sent(r.world.node), { confirms: r.before.confirms + 1, broadcasts: r.before.broadcasts + 1 });
    assert.deepEqual(r.world.node.confirms.at(-1), r.history.signed.tx, 'the node confirmed the identical retained bytes');
    assert.deepEqual(r.world.node.broadcasts.at(-1), r.history.signed.tx);
    assert.equal(r.signatures.length, r.signed);
  });

  await t.test('a history holding a signed-held record, the hold the client keeps for a signature it refused to release, confirms and broadcasts nothing', async (t) => {
    const r = await restartedRetained(t, 'confirm');
    const [signedRecord] = r.history.records;
    // No stop point of the pass writes the hold after a confirmation was refused, so the client's own appender adds it.
    const held = { ...signedRecord };
    delete held.bytes;
    await createClientEffectHistory({ journal: r.session.transport.journal }).append({ ...held, state: 'signed-held', cause: 'seller_stopped' });
    const history = await composition.readListingCreateHistory({ transport: r.session.transport, address: r.session.address, logicalAddress: r.history.signed.tx.content.data[1].metadata.logicalAddress });
    assert.deepEqual(history.records.map((record) => record.state), ['signed', 'confirm-started', 'confirm-withheld', 'signed-held']);
    const approval = exactApproval(t, r.world.directory);
    await assert.rejects(dispatch({ ...r, history }, approval.approve), { code: 'outcome_unknown' });
    assert.deepEqual(sent(r.world.node), r.before, 'nothing was confirmed or broadcast');
    assert.equal(r.signatures.length, r.signed, 'no transaction was signed');
  });

  await t.test('a history holding only the signed record takes one exact approval, one fresh confirmation and one broadcast of the identical bytes with zero new signatures', async (t) => {
    const stopped = await retainedCreate(t, 'confirm');
    const [signedRecord] = (await composition.readListingCreateHistory({ transport: stopped.session.transport, address: stopped.session.address, logicalAddress: stopped.logicalAddress })).records;
    // No stop leaves the signed record alone, so a second world's journal gets only that record through the client's own appender.
    const world = await walletSessionWorld(t);
    const { session } = await world.finalize();
    await createClientEffectHistory({ journal: session.transport.journal }).append(signedRecord);
    const history = await composition.readListingCreateHistory({ transport: session.transport, address: session.address, logicalAddress: stopped.logicalAddress });
    assert.deepEqual(history.records.map((record) => record.state), ['signed']);
    const before = sent(world.node), signed = stopped.signatures.length;
    const approval = exactApproval(t, world.directory);
    const answer = await dispatch({ world, session, history }, approval.approve);
    assert.equal(answer?.result, 200, JSON.stringify(answer));
    const { tx } = history.signed;
    assert.equal(approval.asked.length, 1, 'one approval');
    assert.deepEqual(approval.asked[0].request.content.debit, { totalOs: WHOLE_DEBIT_OS });
    assert.deepEqual(approval.ledger().map(({ decision, totalOs }) => ({ decision, totalOs })), [{ decision: 'approved', totalOs: WHOLE_DEBIT_OS }], 'the ledger records the signed debit');
    assert.deepEqual(sent(world.node), { confirms: before.confirms + 1, broadcasts: before.broadcasts + 1 }, 'one confirmation and one broadcast');
    assert.deepEqual(world.node.confirms.at(-1), tx, 'the confirmation carried the retained bytes');
    assert.deepEqual(world.node.broadcasts.at(-1), tx, 'the broadcast carried the retained bytes');
    assert.equal(stopped.signatures.length, signed, 'no transaction was signed again');
  });

  await t.test('a refused, byte-changed, hash-changed or signed-fee-mismatched fresh confirmation makes zero broadcasts', async (t) => {
    const answers = {
      'refused (expired reference block)': () => ok({ data: { valid: false, message: 'TEST-reference-block-expired', gas_operation: null } }),
      'byte-changed': (tx) => validConfirmation({ ...tx, content: { ...tx.content, timestamp: tx.content.timestamp + 1 } }),
      'hash-changed': (tx) => validConfirmation({ ...tx, hash: 'e'.repeat(64) }),
      'signed-fee-mismatched': (tx) => validConfirmation(tx, { gas_operation: { fees: { network_fee: '5', rpc_fee: '0', additional_fee: '0' } } }),
    };
    for (const [label, answer] of Object.entries(answers)) {
      const r = await restartedRetained(t, 'confirm');
      r.world.node.reply = confirmWith(answer);
      await assert.rejects(dispatch(r, exactApproval(t, r.world.directory).approve), label);
      assert.deepEqual(sent(r.world.node), { confirms: r.before.confirms + 1, broadcasts: r.before.broadcasts }, `${label}: asked once, broadcast nothing`);
      assert.equal(r.signatures.length, r.signed);
    }
  });

  await t.test('the signed debit is the canonical amount, each signed fee and the signed storage fee and gas removals, and a declined approval, a ceiling below it, unavailable history, a final stop or a possible earlier dispatch sends nothing', async (t) => {
    const r = await restartedRetained(t, 'broadcast');
    const asked = (answer) => { const shown = []; const approve = async (request) => { shown.push(request); return answer; }; return { shown, approve }; };
    // Each total adds the CREATE's signed 1 DEM storage fee and 1 DEM gas removals to its amount and fees.
    for (const [amount, fees, totalOs] of [['0', { network_fee: '1500', rpc_fee: '20', additional_fee: '3' }, '2000001523'], [1, { network_fee: 2, rpc_fee: '7', additional_fee: 0 }, '5000000007']]) {
      const declined = asked(false);
      await assert.rejects(dispatch({ ...r, history: withSignedFees(r.history, amount, fees) }, declined.approve), { code: 'not-authorized' });
      assert.equal(declined.shown[0].content.debit.totalOs, totalOs, JSON.stringify(fees));
      // The same vector through the exact approver and one paid pass: the approval, the ledger and the pass's debit carry that total.
      const paid = await restartedRetained(t, 'broadcast'), approval = exactApproval(t, paid.world.directory);
      const debits = [], runCreate = (options, work) => { debits.push(options.debitOs); return paid.world.port.runCreate(options, work); };
      const answer = await dispatch({ ...paid, history: withSignedFees(paid.history, amount, fees) }, approval.approve, { runCreate });
      assert.equal(answer?.result, 200, JSON.stringify(answer));
      assert.equal(approval.asked.length, 1, `${totalOs}: one approval`);
      assert.equal(approval.asked[0].request.content.debit.totalOs, totalOs);
      assert.deepEqual(approval.ledger().map((line) => ({ decision: line.decision, totalOs: line.totalOs })), [{ decision: 'approved', totalOs }], `${totalOs}: the ledger records the signed debit`);
      assert.deepEqual(debits, [totalOs], `${totalOs}: the paid pass carries the same total`);
      assert.deepEqual(sent(paid.world.node), { confirms: paid.before.confirms + 1, broadcasts: paid.before.broadcasts + 1 }, `${totalOs}: one fresh confirmation, one broadcast`);
      assert.equal(paid.signatures.length, paid.signed, `${totalOs}: no new signature`);
    }
    // Why the vectors above change the retained history in memory: the wallet signs a Listing CREATE only with no amount and no fees
    // requested and fills the 1 DEM fee itself, so it never retains the amounts above and a test cannot persist them.
    const signedBefore = r.signatures.length;
    for (const [label, change] of [['an amount', (content) => { content.amount = '1'; }], ['a network fee', (content) => { content.transaction_fee.network_fee = '1500'; }]]) {
      const request = listingCreateRequest({ transport: r.session.transport, address: r.session.address, signer: r.world.signer, nonce: r.world.node.nonce + 2 });
      change(request.params[0].transaction.content);
      const answer = await r.world.port.runCreate({ operationId: `${CREATE_OP}-${label}`, lane: 'seller-wallet', operationClass: 'job-create', currentAuthorization: () => true },
        () => r.session.walletFactory({ anchorJournal: r.session.artifactJournal }).request(request));
      assert.equal(answer?.error?.code, 'invalid_params', `the wallet refuses a CREATE requesting ${label}`);
    }
    assert.equal(r.signatures.length, signedBefore, 'the refused requests signed nothing');
    for (const fees of [{ network_fee: '01' }, { rpc_fee: -1 }, { additional_fee: undefined }, { network_fee: 1.5 }]) {
      const never = asked(true);
      await assert.rejects(dispatch({ ...r, history: withSignedFees(r.history, '0', fees) }, never.approve), { code: 'listing_publication_unresolved', detail: 'history-unavailable' });
      assert.equal(never.shown.length, 0, JSON.stringify(fees));
    }
    // A kit boundary whose ceiling is one OS below the retained CREATE's whole signed 3 DEM debit.
    await assert.rejects(dispatch(r, asked(true).approve, { runCreate: kitPassWithCeiling(r, (BigInt(WHOLE_DEBIT_OS) - 1n).toString()) }), { code: 'write-fee-cap' });
    await assert.rejects(dispatch({ ...r, history: { signed: null, records: [], submission: null } }, asked(true).approve), { code: 'listing_publication_unresolved', detail: 'history-unavailable' });
    await assert.rejects(dispatch(r, asked(true).approve, { currentAuthorization: () => false }));
    assert.deepEqual(sent(r.world.node), r.before, 'nothing was confirmed or broadcast');
    assert.equal((await dispatch(r, asked(true).approve))?.result, 200, 'an approved dispatch that sent nothing leaves the bytes sendable');
    assert.deepEqual(sent(r.world.node), { confirms: r.before.confirms + 1, broadcasts: r.before.broadcasts + 1 }, 'the later dispatch confirmed and broadcast them once');
    const sentEarlier = await restartedRetained(t, 'none');
    await assert.rejects(dispatch(sentEarlier, asked(true).approve), { code: 'outcome_unknown' });
    assert.deepEqual(sent(sentEarlier.world.node), sentEarlier.before, 'a possible earlier dispatch is never sent again');
  });

  await t.test('an approval limit set between runs below the whole debit but above the amount plus fees refuses the retained CREATE and sends nothing', async (t) => {
    const r = await restartedRetained(t, 'confirm');
    const limit = (BigInt(WHOLE_DEBIT_OS) - 1n).toString();
    assert.ok(BigInt(FEES_ONLY_OS) <= BigInt(limit), 'the amount and fees alone fit under the lowered limit');
    const approval = exactApproval(t, r.world.directory, true, limit);
    await assert.rejects(dispatch(r, approval.approve), { code: 'not-authorized' });
    assert.equal(approval.asked.length, 0, 'the operator is never asked for a debit above the limit');
    assert.deepEqual(sent(r.world.node), r.before, 'nothing was confirmed or broadcast');
    assert.equal(r.signatures.length, r.signed, 'no transaction was signed');
  });

  await t.test('a kit ceiling set between runs at the amount plus fees, below the whole debit, refuses write-fee-cap and sends nothing', async (t) => {
    const r = await restartedRetained(t, 'confirm');
    const approval = exactApproval(t, r.world.directory);
    await assert.rejects(dispatch(r, approval.approve, { runCreate: kitPassWithCeiling(r, FEES_ONLY_OS) }), { code: 'write-fee-cap' });
    assert.deepEqual(sent(r.world.node), r.before, 'nothing was confirmed or broadcast');
    assert.equal(r.signatures.length, r.signed, 'no transaction was signed');
  });

  await t.test('a retained CREATE whose signed edits are not its sender\'s storage fee and gas removals is refused before approval and sends nothing', async (t) => {
    const r = await restartedRetained(t, 'confirm');
    const changes = {
      'no edits': (edits, content) => { delete content.gcr_edits; },
      'a missing gas removal': (edits) => { edits.splice(2, 1); },
      'a removal from another account': (edits) => { edits[0].account = `0x${'1'.repeat(64)}`; },
      'an added removal': (edits) => { edits.splice(3, 0, { ...edits[2] }); },
      'a removal that adds': (edits) => { edits[2].operation = 'add'; },
      'a non-canonical storage fee': (edits) => { edits[0].amount = '01'; },
    };
    for (const [label, change] of Object.entries(changes)) {
      const shown = [];
      await assert.rejects(dispatch({ ...r, history: withSignedEdits(r.history, change) }, async (request) => { shown.push(request); return true; }),
        { code: 'listing_publication_unresolved', detail: 'history-unavailable' }, label);
      assert.equal(shown.length, 0, `${label}: no approval was asked`);
    }
    assert.deepEqual(sent(r.world.node), r.before, 'nothing was confirmed or broadcast');
  });
});

test('neither the finalized session nor the port carries the reopen; the kit src subpath can import sellerWithheldReopen, but it answers only for the exact session this module finalized, and a one-use reopen still checks the whole history and registered currentAuthorization', async (t) => {
  const r = await restartedRetained(t, 'broadcast');
  const reopen = sellerWithheldReopen(r.session);
  assert.equal(typeof reopen?.register, 'function');
  assert.equal(typeof reopen.reopen, 'function');
  for (const holder of [r.session, r.world.port, r.session.transport]) {
    assert.equal(Object.values(holder).includes(reopen), false);
    assert.equal(Object.hasOwn(holder, 'withheldReopen') || Object.hasOwn(holder, 'reopenWithheldBroadcast'), false);
  }
  for (const other of [r.world.port, { ...r.session }, null, undefined, 'TEST-session']) assert.equal(sellerWithheldReopen(other), null);
  assert.equal(Object.hasOwn(await import('../src/index.mjs'), 'sellerWithheldReopen'), false);
  const { tx, lane, operationId } = r.history.signed;
  const signRpc = async (message) => `0x${r.world.signer.signBytes(Buffer.from(message)).toString('hex')}`;
  const inPass = (work) => r.world.port.runCreate({ operationId, lane: 'seller-wallet', operationClass: 'job-create', currentAuthorization: () => true }, work);
  await assert.rejects(inPass(() => reopen.reopen({ capability: reopen.register({ operationId, lane, hash: tx.hash, operationClass: 'job-create', currentAuthorization: () => false }), signRpc })));
  assert.deepEqual(sent(r.world.node), r.before, 'a withdrawn authorization sends nothing');
  const capability = reopen.register({ operationId, lane, hash: tx.hash, operationClass: 'job-create', currentAuthorization: () => true });
  assert.equal((await inPass(() => reopen.reopen({ capability, signRpc })))?.result, 200);
  await assert.rejects(inPass(() => reopen.reopen({ capability, signRpc })), { code: 'reopen_capability_invalid' });
  const again = reopen.register({ operationId, lane, hash: tx.hash, operationClass: 'job-create', currentAuthorization: () => true });
  await assert.rejects(inPass(() => reopen.reopen({ capability: again, signRpc })), { code: 'outcome_unknown' });
  assert.deepEqual(sent(r.world.node), { confirms: r.before.confirms + 1, broadcasts: r.before.broadcasts + 1 }, 'one fresh confirmation and one send in all');
});

// The modules a `help` run of the shipped bin imports, and what that run left in its working directory.
function shippedBinRun(t) {
  const hook = new URL('./helpers/import-closure-hook.mjs', import.meta.url).href, bin = new URL('../bin/dacs-seller.mjs', import.meta.url).href;
  const probe = `import { register } from 'node:module'; import { MessageChannel } from 'node:worker_threads';
    const { port1, port2 } = new MessageChannel(), seen = [];
    port1.on('message', (url) => seen.push(url));
    register(${JSON.stringify(hook)}, { data: { port: port2 }, transferList: [port2] });
    process.argv = [process.argv[0], 'dacs-seller', 'help'];
    await import(${JSON.stringify(bin)});
    await new Promise((resolve) => setTimeout(resolve, 100));
    port1.close();
    console.log(JSON.stringify(seen));`;
  const workDirectory = mkdtempSync(join(tmpdir(), 'TEST-seller-bin-'));
  t.after(() => rmSync(workDirectory, { recursive: true, force: true }));
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', probe], { encoding: 'utf8', cwd: workDirectory });
  const closure = JSON.parse(child.stdout.trim().split('\n').at(-1));
  assert.ok(closure.some((url) => url.endsWith('/src/cli/main.mjs')), 'the hook saw the bin\'s own imports');
  return { closure, left: readdirSync(workDirectory) };
}

test('the reopen is unavailable through the shipped bin: its import closure holds no seller composition, wallet session or Node wallet module, and a run of it opens no key, wallet, journal or lock', (t) => {
  const { closure, left } = shippedBinRun(t);
  assert.deepEqual(closure.filter((url) => /seller-composition\.mjs|seller-wallet-session\.mjs|seller-node-wallet\.mjs/.test(url)), [], 'no module that holds or builds the reopen is loaded');
  assert.deepEqual(left, [], 'the bin run opened no key, wallet, journal or lock');
});

/** The exact bytes of a test-signed rail record, its digest file and steward key file, and the matching pins. */
function railEvidence(record) {
  const railBytes = Buffer.from(JSON.stringify(record)), digest = sha256Hex(railBytes);
  return { railBytes, digestBytes: Buffer.from(`${digest}\n`), keyBytes: Buffer.from(JSON.stringify({ stewardClaim: record.stewardClaim, stewardPublicKey: record.stewardPublicKey })),
    pinnedRailSha256: digest, pinnedStewardPublicKey: record.stewardPublicKey };
}

/**
 * A copy of the kit's src and vectors with this node_modules and no rail record, whose seller-composition.mjs pins
 * `evidence`'s digest and key (null leaves a pin unset).
 */
function pinnedPackageCopy(t, evidence) {
  const root = mkdtempSync(join(tmpdir(), 'TEST-seller-package-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  symlinkSync(join(REPOSITORY, 'node_modules'), join(root, 'node_modules'));
  cpSync(join(KIT, 'src'), join(root, 'src'), { recursive: true });
  cpSync(join(KIT, 'vectors'), join(root, 'vectors'), { recursive: true });
  const module = join(root, 'src', 'cli', 'seller-composition.mjs');
  const source = readFileSync(module, 'utf8'), pinned = source.replace(/^export const PINNED_RAIL_SHA256 = .*;$/m, `export const PINNED_RAIL_SHA256 = ${JSON.stringify(evidence.pinnedRailSha256)};`)
    .replace(/^export const PINNED_STEWARD_PUBLIC_KEY = .*;$/m, `export const PINNED_STEWARD_PUBLIC_KEY = ${JSON.stringify(evidence.pinnedStewardPublicKey)};`);
  assert.notEqual(pinned, source, 'the copy pins its own rail');
  for (const pin of ['PINNED_RAIL_SHA256', 'PINNED_STEWARD_PUBLIC_KEY']) assert.match(source, new RegExp(`^export const ${pin} = .*;$`, 'm'));
  writeFileSync(module, pinned);
  const records = join(root, 'vectors', 'testnet-records');
  rmSync(join(records, 'rail-record.json'));
  writeFileSync(join(records, 'rail.sha256'), evidence.digestBytes);
  writeFileSync(join(records, 'steward-public-key.json'), evidence.keyBytes);
  return { records, load: () => import(pathToFileURL(module).href) };
}

test('readPackagedListingEvidence refuses listing_evidence_unavailable with no installed rail files or unset production pins; test-signed bytes and test pins through the internal byte seam verify the rail, construct the verified deployment reader, await its read before any key, wallet or effect opens, and return that same reader; missing deployment package node_build_unavailable and reader refusals node_build_unverified, node_build_drift, node_build_unavailable, node_build_timeout and node_build_fixture each map to deployment_unqualified with the original code in details and the original error as cause, with zero key, wallet and effect opens; changed digest, key, signature or rail state refuses listing_evidence_invalid; symlink and over-4-MiB fixed-path files refuse at the bounded loader read; the seam is unavailable through the shipped bin', async (t) => {
  const steward = railSteward('composition evidence'), record = steward.railAuthority();
  let now = DEPLOYMENT_OBSERVED_AT + DAY_MS;
  const verify = (evidence, changes = {}) => composition.verifyPackagedListingEvidence({ ...evidence, readDeploymentRecord: readPackagedDeploymentRecord, clock: { now: () => now }, ...changes });
  await assert.rejects(verify(railEvidence(record), { pinnedRailSha256: null }), { code: 'listing_evidence_unavailable' });
  const verified = await verify(railEvidence(record));
  assert.deepEqual(verified.railAuthority, record);
  assert.equal(typeof (await verified.readDeploymentEvidence()), 'object', 'the returned reader verifies the packaged record');
  now = DEPLOYMENT_OBSERVED_AT + 31 * DAY_MS;
  await assert.rejects(verified.readDeploymentEvidence(), { details: 'node_build_unverified' }, 'the returned reader reads on the given clock');
  await assert.rejects(verify(railEvidence(record)), (error) => error.code === 'deployment_unqualified' && error.details === 'node_build_unverified' && error.cause?.code === 'deployment_unqualified',
    'an expired packaged record refuses before return');
  now = DEPLOYMENT_OBSERVED_AT + DAY_MS;
  for (const availability of ['disabled', 'gated']) {
    await assert.rejects(verify(railEvidence(steward.railAuthority({ changes: { availability } }))), { code: 'listing_evidence_invalid' }, availability);
  }
  // A refusal opens no key, wallet or effect store: no file is opened, read, written or made through any fs entry point, and an empty data directory stays empty.
  const dataDirectory = privateDataDirectory(t), opens = [];
  const spied = [[fs, ['openSync', 'readFileSync', 'writeFileSync', 'mkdirSync', 'open', 'readFile', 'writeFile', 'mkdir']], [fs.promises, ['open', 'readFile', 'writeFile', 'mkdir']]];
  for (const [target, names] of spied) for (const name of names) t.mock.method(target, name, (...args) => { opens.push(`${name} ${String(args[0])}`); throw new Error(`TEST unexpected ${name}`); });
  syncBuiltinESMExports();
  try {
    for (const code of BUILD_CODES) {
      for (const thrown of [new OperationError('deployment_unqualified', 'TEST', code), new OperationError(code, 'TEST')]) {
        await assert.rejects(verify(railEvidence(record), { readDeploymentRecord: async () => { throw thrown; } }),
          (error) => error.code === 'deployment_unqualified' && error.details === code && error.cause === thrown, code);
      }
    }
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.deepEqual(opens, [], 'no key, wallet or effect store was opened');
  assert.deepEqual(readdirSync(dataDirectory), [], 'the data directory is untouched');
  const good = railEvidence(record), otherSteward = railSteward('composition other steward');
  const tamperedSignature = { ...record, rail: { ...record.rail, signature: { ...record.rail.signature, value: otherSteward.railAuthority().rail.signature.value } } };
  const changed = {
    digest: { ...good, digestBytes: Buffer.from(`${'0'.repeat(64)}\n`) },
    'digest file without its newline': { ...good, digestBytes: Buffer.from(good.pinnedRailSha256) },
    key: { ...good, keyBytes: Buffer.from(JSON.stringify({ stewardClaim: otherSteward.stewardClaim, stewardPublicKey: otherSteward.stewardPublicKey })) },
    'key pin': { ...good, pinnedStewardPublicKey: otherSteward.stewardPublicKey },
    signature: railEvidence(tamperedSignature),
    'rail state': railEvidence({ ...record, rail: { ...record.rail, availability: 'disabled' } }),
    'malformed bytes': { ...railEvidence(record), railBytes: Buffer.from('{"rail":'), pinnedRailSha256: sha256Hex(Buffer.from('{"rail":')), digestBytes: Buffer.from(`${sha256Hex(Buffer.from('{"rail":'))}\n`) },
  };
  for (const [label, evidence] of Object.entries(changed)) await assert.rejects(verify(evidence), { code: 'listing_evidence_invalid' }, label);
  const unpinned = pinnedPackageCopy(t, { ...good, pinnedRailSha256: null, pinnedStewardPublicKey: null });
  writeFileSync(join(unpinned.records, 'rail-record.json'), good.railBytes);
  await assert.rejects((await unpinned.load()).readPackagedListingEvidence(), { code: 'listing_evidence_unavailable', detail: 'unpinned' });
  const copy = pinnedPackageCopy(t, good), loader = await copy.load();
  const railFile = join(copy.records, 'rail-record.json');
  await assert.rejects(loader.readPackagedListingEvidence(), { code: 'listing_evidence_unavailable', detail: 'missing' });
  writeFileSync(join(copy.records, 'elsewhere.json'), good.railBytes);
  symlinkSync(join(copy.records, 'elsewhere.json'), railFile);
  await assert.rejects(loader.readPackagedListingEvidence(), (error) => error.code === 'listing_evidence_invalid' && error.cause?.code === 'ELOOP', 'symlink');
  rmSync(railFile);
  writeFileSync(railFile, Buffer.alloc(4 * 1024 * 1024 + 1, 0x20));
  await assert.rejects(loader.readPackagedListingEvidence(), { code: 'listing_evidence_invalid' }, 'over 4 MiB');
  // The byte seam and the packaged reader live in the composition module, which the shipped bin never loads.
  const bin = shippedBinRun(t);
  assert.deepEqual(bin.closure.filter((url) => /seller-composition\.mjs/.test(url)), [], 'the shipped bin loads no module that holds the seam');
  assert.deepEqual(bin.left, [], 'the bin run opened no key, wallet or effect store');
});
