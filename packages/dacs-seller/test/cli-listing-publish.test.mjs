// `dacs-seller listing publish` over retained stage records: the stage files, their reader and writer, the shared Listing
// checks and the command's rows that confirm a stored publication from the chain. Every confirmation reads through the
// production passive Listing reader over a scripted TP-1 node holding the seller's genuinely signed CREATE; the wallet
// session, the durable wallet journal and the artifact anchor factories are traps in this process.
import { DEFAULT_AGE_REPORT } from './helpers/credential-age-report.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, existsSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync, chmodSync } from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { registerListingConfirmationTraps, trappedCalls } from './helpers/listing-confirmation-trap.mjs';
import { heldNodeOptions } from './helpers/kit-guard-fixture-register.mjs';

registerListingConfirmationTraps();
const { contentHash, listingAddress, logicalToStorageProgramName, sha256Hex } = await import('@kynesyslabs/dacs');
const { TP1_APPROVED_IDENTITY_RECORD } = await import('@kynesyslabs/dacs/wire');
const world = await import('./helpers/listing-publish-world.mjs');
const { LISTING_ID, NOW, RPC_URL, SCAN_PAGE_LIMIT, adoptedStageFields, completeConfig, directorySnapshot, installNodeFetch, publishedCreate, scriptedNode, sellerDataDirectory, signedListing, sink, writeConfig } = world;
const { buyer, seller } = await import('./helpers/protocol-fixture.mjs');
const { identityDouble } = await import('./helpers/init-identity-fixture.mjs');
const { anchorFixture } = await import('./helpers/anchor-isolated-fixture.mjs');
const { publishListingStage, readListingPublication, validateListingStageRecord } = await import('../src/cli/listing-publication-record.mjs');
const { scanListingHistory } = await import('../src/cli/listing-history-scan.mjs');
const { assertTp1ListingTerms, runListingPublish } = await import('../src/cli/listing-publish.mjs');
const { logicalListingAddress } = await import('../src/dacs/listing.mjs');
const { listingTermsFromConfig } = await import('../src/cli/config.mjs');
const { main } = await import('../src/cli/main.mjs');
const { authenticatedListingReadback, signedListingValid } = await import('../src/devnet-demo/listing.mjs');
const { createPassiveListingReader } = await import('../src/devnet-demo/passive-listing-reader.mjs');
const { acquireSellerStateLock } = await import('../src/devnet-demo/seller-state-lock.mjs');
const { SELLER_WALLET_LANE } = await import('../src/devnet-demo/artifact-anchor.mjs');
const { DEFAULT_HISTORY_IO, createEffectHistory, initHistory } = await import('../src/dacs/effect-history.mjs');
const guard = await import('../src/kit-operation-guard.mjs');

const packageDirectory = fileURLToPath(new URL('..', import.meta.url));
const binPath = fileURLToPath(new URL('../bin/dacs-seller.mjs', import.meta.url));
const refuseOpensUrl = new URL('./helpers/refuse-data-directory-opens.mjs', import.meta.url).href;
const closeFailsChild = fileURLToPath(new URL('./helpers/listing-publish-close-fails-child.mjs', import.meta.url));
const crashChild = fileURLToPath(new URL('./helpers/listing-publish-crash-child.mjs', import.meta.url));
const CHILD_TIMEOUT_MS = 60_000;
// The stage reader's byte bound: one byte more is an oversized stage file.
const STAGE_MAX_BYTES = 131_072;
// The reads the passive reader and the history scan make; anything else (a broadcast, a confirm, a nonce read) would be a
// send or a write path.
const READ_MESSAGES = new Set(['getBlockByNumber', 'getChainIdentity', 'getNetworkInfo', 'getTransactionHistory', 'getTransactionStatus', 'getTxByHash', 'searchStoragePrograms']);
const RECORD = TP1_APPROVED_IDENTITY_RECORD;
const identity = identityDouble(world.SELLER_SEED);

const refusal = (promise) => promise.then(() => assert.fail('expected a refusal'), (error) => error);
// The refusal report a bin run writes to stderr: its one JSON line. Node may also warn there about the wallet's node:sqlite import.
const reportLine = (stderr) => JSON.parse(stderr.split('\n').find((line) => line.startsWith('{')));
const report = (logicalAddress, version = 1) => `listing: ${logicalAddress}\nversion: ${version}\nThis Listing asks buyers for no credential.\n${DEFAULT_AGE_REPORT}`;
const stagePath = (dataDirectory, name) => join(dataDirectory, 'listing', LISTING_ID, name);

/** A seller data directory and a scripted node that holds its signed version-1 Listing, the node installed as `fetch`. */
async function publishWorld(t, { holds = true } = {}) {
  const directory = await sellerDataDirectory(t);
  const built = signedListing(directory.config);
  const published = publishedCreate(built.listing);
  const node = scriptedNode(holds ? published : null);
  installNodeFetch(t, node);
  return { ...directory, built, published, node, logicalAddress: published.logicalAddress };
}

/** Publishes `listing` (the world's by default) as an adopted stage 5, read once through the production reader. */
async function storeAdopted(w, listing = w.built.listing, changes = {}) {
  const fields = { ...(await adoptedStageFields(w.node, listing)), ...changes };
  const record = await publishListingStage(w.dataDirectory, LISTING_ID, 5, fields);
  w.node.calls.length = 0;
  return record;
}

/** Publishes stages 1 to 5 of `built` with origin local-stages and the CREATE's signed projection, read through the production reader. */
async function storeLocalStages(w, built = w.built, { projection = w.published.projection, stage5Listing = built.listing } = {}) {
  await publishListingStage(w.dataDirectory, LISTING_ID, 1, built.intent);
  await publishListingStage(w.dataDirectory, LISTING_ID, 2, { presentationSignature: built.presentationSignature });
  await publishListingStage(w.dataDirectory, LISTING_ID, 3, { draft: built.draft });
  await publishListingStage(w.dataDirectory, LISTING_ID, 4, { signature: built.signature });
  const fields = { ...(await adoptedStageFields(w.node, built.listing)), origin: 'local-stages', signedProjection: projection,
    listing: stage5Listing, contentHash: contentHash(stage5Listing) };
  await publishListingStage(w.dataDirectory, LISTING_ID, 5, fields);
  w.node.calls.length = 0;
}

/** Runs the command in this process: `{ stdout, error }`. */
async function publish(w) {
  const stdout = sink();
  try { await runListingPublish({ dataDirectory: w.dataDirectory, stdout, identity }); return { stdout: stdout.text, error: null }; }
  catch (error) { return { stdout: stdout.text, error }; }
}

/** Runs the dispatcher in this process: `{ status, stdout, stderr }`. */
async function dispatch(argv, options = {}) {
  const stdout = sink(), stderr = sink();
  const status = await main(argv, { stdout, stderr, identity, ...options });
  return { status, stdout: stdout.text, stderr: stderr.text };
}
const dispatchPublish = (w, options) => dispatch(['listing', 'publish', '--data-dir', w.dataDirectory], options);

/** Asserts the node saw reads only and no trapped factory ran. */
function assertSentNothing(w) {
  assert.deepEqual(w.node.calls.filter((message) => !message.startsWith('GET /storage-program/') && !READ_MESSAGES.has(message)), []);
  assert.deepEqual(trappedCalls(), []);
}

/**
 * Records each `fs/promises` open, each sync made through a handle it returned and each link, as `open <path>`,
 * `sync <path>` and `link <new path>`, in `events`; `failSync(path)` and `failLink(newPath)` may throw to fail one. The kit's
 * directory syncs and file publication go through `fs/promises`. `events.restore()` (also run after the test) puts `open` and
 * `link` back.
 */
function recordFileHandles(t, { failSync = () => {}, failLink = () => {} } = {}) {
  const events = [], original = { open: fsp.open, link: fsp.link };
  const recording = async (path, ...rest) => {
    const handle = await original.open(path, ...rest);
    events.push(`open ${path}`);
    const sync = handle.sync.bind(handle);
    handle.sync = async () => { events.push(`sync ${path}`); failSync(path); return sync(); };
    return handle;
  };
  const linking = async (existing, newPath) => { events.push(`link ${newPath}`); failLink(newPath); return original.link(existing, newPath); };
  Object.assign(fsp, { open: recording, link: linking });
  syncBuiltinESMExports();
  Object.defineProperty(events, 'restore', { value: () => { if (fsp.open === recording) { Object.assign(fsp, original); syncBuiltinESMExports(); } } });
  t.after(events.restore);
  return events;
}

/** Runs the bin in a child with `nodeOptions` and the open-refusing preload: `{ status, stdout, stderr }`. */
function runBin(dataDirectory, nodeOptions, extraImports = []) {
  const child = spawnSync(process.execPath, [`--import=${refuseOpensUrl}`, ...extraImports.map((url) => `--import=${url}`), binPath, 'listing', 'publish', '--data-dir', dataDirectory],
    { cwd: packageDirectory, encoding: 'utf8', timeout: CHILD_TIMEOUT_MS, env: { ...process.env, NODE_OPTIONS: nodeOptions } });
  return { status: child.status, stdout: child.stdout, stderr: child.stderr };
}

/** A private temporary directory standing in for a data directory, for the stage record tests. */
function recordDirectory(t) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-listing-stages-')));
  chmodSync(directory, 0o700);
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('listing publish refuses with the guard off before any file opens or signer call, through the bin and through a direct import', async (t) => {
  const w = await publishWorld(t);
  await storeAdopted(w);
  const before = directorySnapshot(w.dataDirectory);
  const bin = runBin(w.dataDirectory, heldNodeOptions());
  assert.equal(bin.status, 1, bin.stderr);
  assert.deepEqual(reportLine(bin.stderr), { code: 'kit_operation_guard_off' });
  assert.equal(bin.stdout, '');

  const events = recordFileHandles(t);
  guard.setKitOperationGuardForTest('off');
  t.after(() => guard.setKitOperationGuardForTest('testnet-tp1'));
  const direct = await publish(w);
  guard.setKitOperationGuardForTest('testnet-tp1');
  assert.deepEqual({ name: direct.error?.name, code: direct.error?.code, entry: direct.error?.entry }, { name: 'KitOperationGuardError', code: 'kit_operation_guard_off', entry: 'runListingPublish' });
  assert.deepEqual(events, [], 'no file was opened');
  assert.equal(direct.stdout, '');
  assert.deepEqual(w.node.calls, [], 'nothing was read or sent');
  assert.equal(existsSync(join(w.dataDirectory, 'seller-state.lock')), false);
  assert.deepEqual(directorySnapshot(w.dataDirectory), before);
  assertSentNothing(w);
});

test('listing publish repeated after success re-reads, reports the published version and sends nothing', async (t) => {
  const w = await publishWorld(t);
  const stored = await storeAdopted(w);
  const before = directorySnapshot(w.dataDirectory);
  for (let run = 0; run < 2; run += 1) {
    w.node.calls.length = 0;
    const { stdout, error } = await publish(w);
    assert.equal(error, null, error?.stack);
    assert.equal(stdout, report(w.logicalAddress));
    assert.ok(w.node.calls.includes('getTxByHash'), 'each repeat read the CREATE again');
    assertSentNothing(w);
    assert.deepEqual(directorySnapshot(w.dataDirectory), before);
  }
  assert.equal(readFileSync(stagePath(w.dataDirectory, '5-published.json'), 'utf8'), `${JSON.stringify(stored)}\n`);
  assert.equal(existsSync(join(w.dataDirectory, 'seller-state.lock')), false, 'the lock was released');
});

test('listing publish refuses changed terms for a listingId that is already published', async (t) => {
  const w = await publishWorld(t);
  await storeAdopted(w);
  writeConfig(w.dataDirectory, { ...w.config, listing: { ...w.config.listing, title: 'TEST changed title' } });
  const before = directorySnapshot(w.dataDirectory);
  const { stdout, error } = await publish(w);
  assert.equal(error?.code, 'listing_already_published');
  assert.equal(stdout, '');
  assert.deepEqual(w.node.calls, [], 'the terms are compared before any read');
  assert.deepEqual(directorySnapshot(w.dataDirectory), before);
});

test('listing publish refuses seller_state_locked while a real acquireSellerStateLock holder owns the data directory, then succeeds after that holder releases it', async (t) => {
  const w = await publishWorld(t);
  await storeAdopted(w);
  const holder = await acquireSellerStateLock(w.dataDirectory);
  const locked = await publish(w);
  assert.equal(locked.error?.code, 'seller_state_locked');
  assert.equal(locked.stdout, '');
  assert.deepEqual(w.node.calls, [], 'nothing was read under another holder');
  assert.equal(holder.held(), true, 'the refused run left the holder\'s lock alone');
  holder.release();
  const { stdout, error } = await publish(w);
  assert.equal(error, null, error?.stack);
  assert.equal(stdout, report(w.logicalAddress));
});

test('listing publish reads seller.json through the bound config reader: it refuses a config naming another directory and an incomplete config before the lock, and publishes with a complete one', async (t) => {
  const w = await publishWorld(t);
  await storeAdopted(w);
  const holder = await acquireSellerStateLock(w.dataDirectory);
  writeConfig(w.dataDirectory, { ...w.config, dataDirectory: '/TEST-elsewhere', keyPath: '/TEST-elsewhere/seller-key.json' });
  const elsewhere = await publish(w);
  writeConfig(w.dataDirectory, { ...w.config, rpcUrl: null });
  const incomplete = await publish(w);
  assert.deepEqual([elsewhere, incomplete].map(({ stdout, error }) => ({ stdout, code: error?.code, field: error?.field })),
    [{ stdout: '', code: 'seller_config_directory_mismatch', field: 'dataDirectory' }, { stdout: '', code: 'seller_config_incomplete', field: 'rpcUrl' }],
    'each refusal is the config\'s, not the held lock\'s');
  assert.deepEqual(w.node.calls, [], 'nothing was read');
  assert.equal(holder.held(), true);
  holder.release();
  writeConfig(w.dataDirectory, w.config);
  const { stdout, error } = await publish(w);
  assert.equal(error, null, error?.stack);
  assert.equal(stdout, report(w.logicalAddress));
});

test('two concurrent listing publish runs: one publishes, the other refuses seller_state_locked', async (t) => {
  const w = await publishWorld(t);
  await storeAdopted(w);
  let open;
  w.node.gate = new Promise((resolve) => { open = resolve; });
  const first = publish(w);
  while (w.node.calls.length === 0) await nextTurn();
  const second = await publish(w);
  assert.equal(second.error?.code, 'seller_state_locked');
  assert.equal(second.stdout, '');
  open();
  const { stdout, error } = await first;
  assert.equal(error, null, error?.stack);
  assert.equal(stdout, report(w.logicalAddress));
  assertSentNothing(w);
});

test('listing publish refuses an unsupported runtime before opening any file', async (t) => {
  const w = await publishWorld(t);
  const oldRuntime = `data:text/javascript,${encodeURIComponent("Object.defineProperty(process, 'version', { value: 'v20.0.0' });")}`;
  const bin = runBin(w.dataDirectory, process.env.NODE_OPTIONS ?? '', [oldRuntime]);
  assert.equal(bin.status, 1, bin.stderr);
  assert.deepEqual(reportLine(bin.stderr), { code: 'runtime_unsupported' }, 'no config or key file was opened first');
  assert.equal(bin.stdout, '');
  assert.equal(existsSync(join(w.dataDirectory, 'seller-state.lock')), false);
});

test('a seller.json naming another data directory is refused before the state lock is taken', async (t) => {
  const w = await publishWorld(t);
  const other = join(w.parent, 'other');
  writeConfig(w.dataDirectory, { ...w.config, dataDirectory: other, keyPath: join(other, 'seller-key.json') });
  const { stdout, error } = await publish(w);
  assert.deepEqual({ code: error?.code, field: error?.field }, { code: 'seller_config_directory_mismatch', field: 'dataDirectory' });
  assert.equal(stdout, '');
  assert.equal(existsSync(join(w.dataDirectory, 'seller-state.lock')), false);
  assert.equal(existsSync(join(w.dataDirectory, 'holders')), false, 'no process lease was taken');
});

test('adoption and every stage-5 reader refuse an on-chain Listing with another seller, changed terms, a reference that differs from the retained one, a retained signedProjection the chain does not match, an adopted stage 5 beside earlier stages, and local stages whose Listing differs from stage 5; the two adoption terms variants refuse listing_already_published before readback and leave stage 5 absent; a direct checker double with a matching Listing and receipt but differing signed transaction pins the projection comparison', async (t) => {
  const refusedRun = async (w, expected) => {
    const before = directorySnapshot(w.dataDirectory);
    const { stdout, error } = await publish(w);
    assert.deepEqual({ code: error?.code, detail: error?.detail }, expected);
    assert.equal(stdout, '');
    assert.deepEqual(directorySnapshot(w.dataDirectory), before, 'the records stay as they were');
    assertSentNothing(w);
    return error;
  };

  const foreign = await publishWorld(t);
  const foreignListing = signedListing(foreign.config, { signer: buyer }).listing;
  const realFields = await adoptedStageFields(foreign.node, foreign.built.listing);
  await publishListingStage(foreign.dataDirectory, LISTING_ID, 5, { ...realFields, listing: foreignListing,
    logicalAddress: listingAddress(buyer.claim, LISTING_ID, 1), contentHash: contentHash(foreignListing) });
  foreign.node.calls.length = 0;
  await refusedRun(foreign, { code: 'listing_already_published', detail: undefined });

  const changedOnChain = await publishWorld(t);
  await storeAdopted(changedOnChain);
  changedOnChain.node.published = publishedCreate(signedListing(changedOnChain.config, { listing: { title: 'TEST chain title' } }).listing);
  const changedRead = await refusedRun(changedOnChain, { code: 'listing_publication_unconfirmed', detail: 'read-failed' });
  assert.equal(changedRead.cause?.code, 'invalid', 'the program differs from the signed CREATE stage 5 keeps');

  const otherReference = await publishWorld(t);
  const fields = await adoptedStageFields(otherReference.node, otherReference.built.listing);
  await publishListingStage(otherReference.dataDirectory, LISTING_ID, 5, { ...fields,
    reference: { ...fields.reference, transactionRef: { ...fields.reference.transactionRef, value: sha256Hex('TEST another CREATE') } } });
  otherReference.node.calls.length = 0;
  await refusedRun(otherReference, { code: 'listing_publication_unconfirmed', detail: 'reference-differs' });

  const otherProjection = await publishWorld(t);
  const projection = structuredClone(otherProjection.published.projection);
  projection.content.timestamp += 1;
  projection.hash = sha256Hex(JSON.stringify(projection.content));
  projection.signature.data = `0x${seller.signBytes(Buffer.from(projection.hash)).toString('hex')}`;
  await storeLocalStages(otherProjection, otherProjection.built, { projection });
  await refusedRun(otherProjection, { code: 'listing_publication_unconfirmed', detail: 'read-failed' });

  const adoptedBesideStages = await publishWorld(t);
  const { built } = adoptedBesideStages;
  await publishListingStage(adoptedBesideStages.dataDirectory, LISTING_ID, 1, built.intent);
  await publishListingStage(adoptedBesideStages.dataDirectory, LISTING_ID, 2, { presentationSignature: built.presentationSignature });
  await publishListingStage(adoptedBesideStages.dataDirectory, LISTING_ID, 3, { draft: built.draft });
  await publishListingStage(adoptedBesideStages.dataDirectory, LISTING_ID, 4, { signature: built.signature });
  await storeAdopted(adoptedBesideStages);
  await refusedRun(adoptedBesideStages, { code: 'listing_records_disagree', detail: undefined });

  const differentListing = await publishWorld(t);
  const changed = signedListing(differentListing.config, { listing: { description: 'TEST another description' } }).listing;
  await storeLocalStages(differentListing, differentListing.built, { stage5Listing: changed });
  await refusedRun(differentListing, { code: 'listing_records_disagree', detail: undefined });

  // Adoption: the scanned Listing has another seller, or terms other than the config's, and nothing is read back.
  const scanned = {
    'another seller': (w) => { w.node.published = publishedCreate(signedListing(w.config, { signer: buyer }).listing, { logicalAddress: w.logicalAddress }); },
    'changed terms': (w) => writeConfig(w.dataDirectory, { ...w.config, listing: { ...w.config.listing, title: 'TEST changed title' } }),
  };
  for (const [label, change] of Object.entries(scanned)) {
    const w = await publishWorld(t);
    change(w);
    await refusedRun(w, { code: 'listing_already_published', detail: undefined });
    assert.ok(w.node.calls.includes('searchStoragePrograms'), `${label}: the history was scanned`);
    assert.equal(w.node.calls.includes('getTxByHash'), false, `${label}: nothing was read back`);
    assert.equal(existsSync(stagePath(w.dataDirectory, '5-published.json')), false, `${label}: stage 5 is absent`);
  }

  // The checker itself: a reader double answers the authenticated Listing and receipt with another signed transaction.
  const real = await publishWorld(t);
  const reader = createPassiveListingReader({ endpoint: RPC_URL, fetchImpl: real.node.fetch });
  t.after(() => reader.close());
  const answer = await reader.readPublishedListing({ logicalAddress: real.logicalAddress, writer: seller.claim, signedProjection: real.published.projection });
  const input = { logicalAddress: real.logicalAddress, listing: real.built.listing, expectedReference: null, signedProjection: real.published.projection };
  const double = (signedTransaction) => ({ readPublishedListing: async () => ({ ...answer, demosEvidence: { ...answer.demosEvidence, signedTransaction } }) });
  assert.equal((await authenticatedListingReadback({ ...input, reader: double(answer.demosEvidence.signedTransaction) })).receipt, answer.receipt, 'the control passes');
  const differing = await refusal(authenticatedListingReadback({ ...input, reader: double(JSON.stringify(projection)) }));
  assert.deepEqual({ code: differing.code, detail: differing.detail }, { code: 'listing_publication_unconfirmed', detail: 'mismatch' });
  const otherListing = signedListing(real.config, { listing: { title: 'TEST chain title' } }).listing;
  const listed = await refusal(authenticatedListingReadback({ ...input, reader: { readPublishedListing: async () => ({ ...answer, listing: otherListing }) } }));
  assert.deepEqual({ code: listed.code, detail: listed.detail }, { code: 'listing_publication_unconfirmed', detail: 'mismatch' });
});

test('a Listing whose component signature is missing, malformed, by another signer or cryptographically invalid, inside an authentically signed CREATE served through the production passive reader\'s fixture transport, is refused listing_publication_unconfirmed by adoption with stage 5 left absent, and by a repeat over a stage 5 that holds it with stage 5 left unchanged; the CREATE receipt itself authenticates in each variant, and the valid control adopts', async (t) => {
  const variants = {
    missing: (listing) => { delete listing.signature; },
    malformed: (listing) => { listing.signature = { algorithm: 'ed25519', signer: seller.claim, value: 'TEST-not-a-signature' }; },
    'another signer': (listing) => {
      const { signature, ...draft } = listing;
      const value = buyer.signBytes(Buffer.from(`dacs-listing:v1:${contentHash(draft)}`)).toString('base64url');
      listing.signature = { ...signature, signer: buyer.claim, value };
    },
    invalid: (listing) => { listing.signature = { ...listing.signature, value: seller.signBytes(Buffer.from('TEST other bytes')).toString('base64url') }; },
  };
  for (const [name, change] of Object.entries(variants)) {
    const w = await publishWorld(t);
    const listing = structuredClone(w.built.listing);
    change(listing);
    assert.equal(signedListingValid(listing, seller.claim), false, name);
    w.node.published = publishedCreate(listing);
    const reader = createPassiveListingReader({ endpoint: RPC_URL, fetchImpl: w.node.fetch });
    const outer = await reader.readPublishedListing({ logicalAddress: w.logicalAddress, writer: seller.claim });
    await reader.close();
    assert.deepEqual({ status: outer.status, state: outer.receipt.state, disposition: outer.receipt.observationDisposition }, { status: 'present', state: 'finalized', disposition: 'established' }, `${name}: the CREATE authenticates`);
    const adoption = await publish(w);
    assert.deepEqual({ code: adoption.error?.code, detail: adoption.error?.detail }, { code: 'listing_publication_unconfirmed', detail: 'listing-invalid' }, `${name}: adoption`);
    assert.equal(adoption.stdout, '');
    assert.equal(existsSync(stagePath(w.dataDirectory, '5-published.json')), false, `${name}: stage 5 is absent`);
    assertSentNothing(w);
    await storeAdopted(w, listing);
    const stored = readFileSync(stagePath(w.dataDirectory, '5-published.json'), 'utf8');
    const { stdout, error } = await publish(w);
    assert.deepEqual({ code: error?.code, detail: error?.detail }, { code: 'listing_publication_unconfirmed', detail: 'listing-invalid' }, name);
    assert.equal(stdout, '');
    assert.equal(readFileSync(stagePath(w.dataDirectory, '5-published.json'), 'utf8'), stored, `${name}: stage 5 is unchanged`);
    assertSentNothing(w);
  }
  const control = await publishWorld(t);
  assert.equal(signedListingValid(control.built.listing, seller.claim), true);
  assert.equal((await publish(control)).stdout, report(control.logicalAddress));
  assert.equal((await readListingPublication(control.dataDirectory, LISTING_ID)).at(-1).origin, 'adopted');
  assert.equal((await publish(control)).stdout, report(control.logicalAddress), 'the repeat over that stage 5 reports it too');
});

test('with no stage files, a fixture CREATE recorded through the anchor\'s runCreate path for this Listing address in the seller-wallet lane refuses listing_records_disagree; an unreadable lane refuses with its own cause', async (t) => {
  const w = await publishWorld(t);
  const fixture = await anchorFixture({ artifactKinds: ['Listing'], pins: { network: RECORD.network, chainIdentity: RECORD.chainIdentity } });
  const operations = [];
  fixture.controls.runCreate = async (operation) => { operations.push(operation); throw new Error('TEST capture the CREATE operation only'); };
  await fixture.open().publish({ logicalAddress: w.logicalAddress, artifact: w.built.listing, artifactKind: 'Listing', writer: seller.claim }).catch(() => {});
  assert.equal(operations.length, 1, 'the anchor reached its runCreate');
  assert.equal(operations[0].lane, SELLER_WALLET_LANE);
  const history = createEffectHistory({ dataDirectory: w.dataDirectory });
  await history.append(SELLER_WALLET_LANE, { state: 'dispatch-started', operationId: operations[0].operationId, pinVersion: RECORD.pinVersion, artifactHash: sha256Hex('TEST dispatch') });
  const before = directorySnapshot(w.dataDirectory);
  const { stdout, error } = await publish(w);
  assert.equal(error?.code, 'listing_records_disagree');
  assert.equal(stdout, '');
  assert.deepEqual(directorySnapshot(w.dataDirectory), before);
  assertSentNothing(w);

  const unreadable = await publishWorld(t);
  mkdirSync(join(unreadable.dataDirectory, 'effects', SELLER_WALLET_LANE), { recursive: true, mode: 0o700 });
  writeFileSync(join(unreadable.dataDirectory, 'effects', SELLER_WALLET_LANE, '00000001.json'), '{', { mode: 0o600 });
  const refused = await publish(unreadable);
  assert.equal(refused.error?.code, 'eb_history_unavailable');
  assert.ok(refused.error.cause instanceof SyntaxError, 'the lane\'s own cause is kept');
  assert.equal(refused.stdout, '');
});

test('valid stages 1 through 5 written by this test through publishListingStage, including the presentation signature and the stage-5 reference and projection; after one clean restart readListingPublication accepts the exact files and cross-checks, then listing publish re-reads the chain, reports the retained version and sends and signs nothing', async (t) => {
  const w = await publishWorld(t);
  await storeLocalStages(w);
  const files = ['1-intent.json', '2-presentation.json', '3-draft.json', '4-listing-signature.json', '5-published.json'];
  const texts = files.map((name) => readFileSync(stagePath(w.dataDirectory, name), 'utf8'));
  const restarted = spawnSync(process.execPath, ['--input-type=module', '-e', `
    const { readListingPublication } = await import(${JSON.stringify(new URL('../src/cli/listing-publication-record.mjs', import.meta.url).href)});
    const stages = await readListingPublication(${JSON.stringify(w.dataDirectory)}, ${JSON.stringify(LISTING_ID)});
    console.log(JSON.stringify(stages.map((stage) => JSON.stringify(stage) + '\\n')));`], { cwd: packageDirectory, encoding: 'utf8', timeout: CHILD_TIMEOUT_MS });
  assert.equal(restarted.status, 0, restarted.stderr);
  assert.deepEqual(JSON.parse(restarted.stdout), texts, 'the restarted reader accepts the exact stored files');
  const stages = await readListingPublication(w.dataDirectory, LISTING_ID);
  assert.deepEqual(stages.map((stage) => stage.stage), [1, 2, 3, 4, 5]);
  assert.equal(stages[1].presentationSignature, w.built.presentationSignature);
  assert.deepEqual(stages[4].signedProjection, w.published.projection);
  const before = directorySnapshot(w.dataDirectory);
  const { stdout, error } = await publish(w);
  assert.equal(error, null, error?.stack);
  assert.equal(stdout, report(w.logicalAddress));
  assert.ok(w.node.calls.includes('getTxByHash'));
  assertSentNothing(w);
  assert.deepEqual(directorySnapshot(w.dataDirectory), before);
});

test('the stage reader refuses a gap, a link, an oversized or malformed stage file and a stage for another listingId with listing_records_disagree, and syncs or writes nothing; with local stages, a stage 1 version or terms differing from stage 5, a stage 2 signature invalid for stage 1\'s seller or message, and a rebuilt stage 2 identity bundle differing from stage 3 each refuse listing_records_disagree', async (t) => {
  const config = world.completeConfig('/TEST-seller'), built = signedListing(config);
  const published = publishedCreate(built.listing), node = scriptedNode(published);
  const adopted = await adoptedStageFields(node, built.listing);
  const text = (stage, fields, listingId = LISTING_ID) => `${JSON.stringify({ format: 'dacs-seller-listing-stage/v1', stage, listingId, ...fields })}\n`;
  const withFiles = (t, files) => {
    const directory = recordDirectory(t), stages = join(directory, 'listing', LISTING_ID);
    mkdirSync(stages, { recursive: true, mode: 0o700 });
    for (const [name, content] of Object.entries(files)) {
      if (typeof content === 'function') content(join(stages, name));
      else writeFileSync(join(stages, name), content, { mode: 0o600 });
    }
    return directory;
  };
  const refusedRead = async (directory, label) => {
    const before = directorySnapshot(directory);
    const events = recordFileHandles(t);
    const error = await refusal(readListingPublication(directory, LISTING_ID));
    events.restore();
    assert.equal(error.code, 'listing_records_disagree', label);
    assert.deepEqual(events.filter((event) => event.startsWith('sync ')), [], `${label}: nothing was synced`);
    assert.deepEqual(directorySnapshot(directory), before, `${label}: nothing was written`);
  };
  const intentText = text(1, built.intent);
  await refusedRead(withFiles(t, { '1-intent.json': intentText, '3-draft.json': text(3, { draft: built.draft }) }), 'gap');
  await refusedRead(withFiles(t, { 'target.json': intentText, '1-intent.json': (path) => symlinkSync(join(dirname(path), 'target.json'), path) }), 'link');
  await refusedRead(withFiles(t, { '5-published.json': `${' '.repeat(STAGE_MAX_BYTES)}${text(5, adopted)}` }), 'oversized');
  await refusedRead(withFiles(t, { '5-published.json': '{"format":' }), 'malformed');
  await refusedRead(withFiles(t, { '5-published.json': text(5, adopted, 'TEST-another') }), 'another listingId');
  await refusedRead(withFiles(t, { '5-published.json': text(5, { ...adopted, signedProjection: null }) }), 'an adopted Listing without its signed CREATE');
  assert.equal((await readListingPublication(withFiles(t, { '5-published.json': text(5, adopted) }), LISTING_ID)).length, 1, 'the adopted control is accepted');
  await refusedRead(withFiles(t, { '5-published.json': (path) => mkdirSync(path) }), 'not a regular file');
  assert.deepEqual(await readListingPublication(recordDirectory(t), LISTING_ID), [], 'no stages is an empty publication');
  assert.throws(() => validateListingStageRecord({ format: 'dacs-seller-listing-stage/v1', stage: 4, listingId: LISTING_ID, signature: { ...built.signature, extra: true } }));
  assert.throws(() => validateListingStageRecord({ format: 'dacs-seller-listing-stage/v1', stage: '4', listingId: LISTING_ID, signature: built.signature }), 'a stage is a number');
  assert.equal(validateListingStageRecord({ format: 'dacs-seller-listing-stage/v1', stage: 4, listingId: LISTING_ID, signature: built.signature }).stage, 4);

  const local = (overrides) => {
    const stages = { 1: built.intent, 2: { presentationSignature: built.presentationSignature }, 3: { draft: built.draft }, 4: { signature: built.signature },
      5: { ...adopted, origin: 'local-stages', signedProjection: published.projection }, ...overrides };
    const names = ['1-intent.json', '2-presentation.json', '3-draft.json', '4-listing-signature.json', '5-published.json'];
    return withFiles(t, Object.fromEntries(names.map((name, index) => [name, text(index + 1, stages[index + 1])])));
  };
  assert.equal((await readListingPublication(local({}), LISTING_ID)).length, 5, 'the control is accepted');
  await refusedRead(local({ 1: { ...built.intent, listingVersion: 2 } }), 'stage 1 version');
  await refusedRead(local({ 1: { ...built.intent, terms: { ...built.intent.terms, title: 'TEST other title' } } }), 'stage 1 terms');
  const otherSigner = signedListing(config, { signer: buyer });
  await refusedRead(local({ 2: { presentationSignature: otherSigner.presentationSignature } }), 'stage 2 by another signer');
  await refusedRead(local({ 2: { presentationSignature: seller.signBytes(Buffer.from('TEST another message')).toString('base64url') } }), 'stage 2 over another message');
  const later = signedListing(config, { presentedAt: NOW - 500 });
  await refusedRead(local({ 3: { draft: later.draft }, 4: { signature: later.signature },
    5: { ...adopted, origin: 'local-stages', signedProjection: published.projection, listing: later.listing, contentHash: contentHash(later.listing) } }), 'stage 3 identity bundle');
});

test('initHistory calls io.chmod only for directories whose mkdir succeeded in this run; an existing directory is not chmodded and is synced', async (t) => {
  const directory = recordDirectory(t), steps = [];
  const io = { ...DEFAULT_HISTORY_IO,
    mkdir: async (path) => { steps.push(['mkdir', path]); return DEFAULT_HISTORY_IO.mkdir(path); },
    chmod: async (path) => { steps.push(['chmod', path]); return DEFAULT_HISTORY_IO.chmod(path); },
    sync: { ...DEFAULT_HISTORY_IO.sync, directory: async (path) => { steps.push(['sync', path]); return DEFAULT_HISTORY_IO.sync.directory(path); } } };
  const created = join(directory, 'created');
  const umask = process.umask(0o077);
  try { await initHistory(created, io); } finally { process.umask(umask); }
  assert.deepEqual(steps, [['mkdir', created], ['chmod', created], ['sync', created], ['sync', directory]]);
  steps.length = 0;
  await initHistory(created, io);
  assert.deepEqual(steps, [['mkdir', created], ['sync', created], ['sync', directory]], 'an existing directory is synced and not chmodded');
});

test('publishing a stage that already exists with other bytes refuses listing_stage_conflict and leaves the stored stage unchanged', async (t) => {
  const directory = recordDirectory(t);
  const built = signedListing(world.completeConfig('/TEST-seller'));
  const stored = await publishListingStage(directory, LISTING_ID, 2, { presentationSignature: built.presentationSignature });
  const text = readFileSync(stagePath(directory, '2-presentation.json'), 'utf8');
  assert.equal(text, `${JSON.stringify(stored)}\n`);
  assert.deepEqual(await publishListingStage(directory, LISTING_ID, 2, { presentationSignature: built.presentationSignature }), stored, 'the same stage again returns the stored record');
  const other = seller.signBytes(Buffer.from('TEST other presentation')).toString('base64url');
  const error = await refusal(publishListingStage(directory, LISTING_ID, 2, { presentationSignature: other }));
  assert.equal(error.code, 'listing_stage_conflict');
  assert.equal(readFileSync(stagePath(directory, '2-presentation.json'), 'utf8'), text);
});

test('an internal invocation without explicit signed rail or deployment-evidence function refuses before effects, signatures and sends; a fixture-signed rail and fixture evidence function enable only that test invocation', async (t) => {
  // No stage, no lane record and no Listing on chain: a new Listing, which needs the rail and deployment evidence before its intent.
  const empty = await publishWorld(t, { holds: false });
  const before = directorySnapshot(empty.dataDirectory);
  const none = await publish(empty);
  assert.deepEqual({ code: none.error?.code, detail: none.error?.detail }, { code: 'listing_evidence_unavailable', detail: undefined });
  assert.equal(none.stdout, '');
  assert.ok(empty.node.calls.includes('searchStoragePrograms'), 'the refusal follows a complete scan of an empty history');
  assert.equal(empty.node.calls.includes('getTxByHash'), false);
  assert.deepEqual(directorySnapshot(empty.dataDirectory), before, 'no intent was written');
  assertSentNothing(empty);
  // A mixed set, the loader beside an explicit rail, refuses the same way.
  const mixed = await refusal(runListingPublish({ dataDirectory: empty.dataDirectory, stdout: sink(), identity, railAuthority: {}, readPackagedListingEvidence: async () => assert.fail('TEST the loader is not read') }));
  assert.equal(mixed.code, 'listing_evidence_unavailable');
  assert.deepEqual(directorySnapshot(empty.dataDirectory), before);

  // Stages 1 to 4 and no stage 5: the resume refuses before it opens the key, the wallet or any effect.
  const partial = await publishWorld(t);
  const { built } = partial;
  await publishListingStage(partial.dataDirectory, LISTING_ID, 1, built.intent);
  await publishListingStage(partial.dataDirectory, LISTING_ID, 2, { presentationSignature: built.presentationSignature });
  await publishListingStage(partial.dataDirectory, LISTING_ID, 3, { draft: built.draft });
  await publishListingStage(partial.dataDirectory, LISTING_ID, 4, { signature: built.signature });
  const stagesBefore = directorySnapshot(partial.dataDirectory);
  const stopped = await publish(partial);
  assert.equal(stopped.error?.code, 'listing_evidence_unavailable');
  assert.equal(stopped.stdout, '');
  assert.deepEqual(directorySnapshot(partial.dataDirectory), stagesBefore, 'no journal, effect history or approval ledger was opened');
  assert.deepEqual(partial.node.calls, []);
  assertSentNothing(partial);
});

test('listing publish keeps the state lock when closing the passive reader fails, exits 1 with no listing or version on stdout and seller_diagnostic_unknown on stderr, and a later run takes the lock over only after that process has exited', async (t) => {
  const w = await publishWorld(t);
  await storeAdopted(w);
  const child = spawn(process.execPath, [closeFailsChild, w.dataDirectory], { cwd: packageDirectory, stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => child.kill());
  const exited = new Promise((resolve) => child.on('exit', resolve));
  let output = '';
  const answer = await new Promise((resolve, reject) => {
    child.stdout.on('data', (chunk) => { output += chunk; if (output.includes('\n')) resolve(JSON.parse(output.split('\n')[0])); });
    child.on('exit', () => reject(new Error(`the child exited before answering: ${output}`)));
  });
  assert.equal(answer.status, 1);
  assert.equal(answer.stdout, '', 'no listing or version was reported');
  assert.deepEqual(JSON.parse(answer.stderr), { code: 'seller_diagnostic_unknown' });
  assert.equal(existsSync(join(w.dataDirectory, 'seller-state.lock')), true, 'the lock was kept');
  const whileAlive = await publish(w);
  assert.equal(whileAlive.error?.code, 'seller_state_locked');
  child.stdin.end();
  await exited;
  const { stdout, error } = await publish(w);
  assert.equal(error, null, error?.stack);
  assert.equal(stdout, report(w.logicalAddress));
});

test('the dispatcher runs listing publish as a two-word command and still refuses a third word and unknown names with exit 2 before any file opens', async (t) => {
  const w = await publishWorld(t);
  await storeAdopted(w);
  const ran = await dispatchPublish(w);
  assert.deepEqual(ran, { status: 0, stdout: report(w.logicalAddress), stderr: '' });
  const events = recordFileHandles(t);
  for (const argv of [['listing', 'publish', 'now', '--data-dir', w.dataDirectory], ['listing', '--data-dir', w.dataDirectory], ['listing', 'withdraw', '--data-dir', w.dataDirectory],
    ['publish', 'listing', '--data-dir', w.dataDirectory], ['init', 'listing', '--data-dir', w.dataDirectory]]) {
    const refused = await dispatch(argv);
    assert.equal(refused.status, 2, JSON.stringify(argv));
    assert.match(refused.stderr, /unknown command|unexpected argument/);
  }
  assert.deepEqual(events, [], 'no file was opened');
  assert.match((await dispatch(['--help'])).stdout, /listing publish/);
});

test('every listing publish refusal reaches stderr with its own code; readback refusals carry their detail, and listing_durability_failed carries its filesystem reason', async (t) => {
  const refusedWith = async (w, expected, options) => {
    const result = await dispatchPublish(w, options);
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, '');
    assert.deepEqual(JSON.parse(result.stderr), expected);
  };
  const locked = await publishWorld(t);
  const holder = await acquireSellerStateLock(locked.dataDirectory);
  await refusedWith(locked, { code: 'seller_state_locked' });
  holder.release();

  const changed = await publishWorld(t);
  await storeAdopted(changed);
  writeConfig(changed.dataDirectory, { ...changed.config, listing: { ...changed.config.listing, priceDem: '2' } });
  await refusedWith(changed, { code: 'listing_already_published' });

  const invalid = await publishWorld(t);
  const unsigned = structuredClone(invalid.built.listing);
  delete unsigned.signature;
  await storeAdopted(invalid, unsigned);
  await refusedWith(invalid, { code: 'listing_publication_unconfirmed', detail: 'listing-invalid' });

  const gone = await publishWorld(t);
  await storeAdopted(gone);
  gone.node.published = null;
  await refusedWith(gone, { code: 'listing_publication_unconfirmed', detail: 'read-failed' });

  const differs = await publishWorld(t);
  await storeAdopted(differs);
  differs.node.published = publishedCreate(signedListing(differs.config, { listing: { tags: ['other'] } }).listing);
  await refusedWith(differs, { code: 'listing_publication_unconfirmed', detail: 'read-failed' });

  const moved = await publishWorld(t);
  const fields = await adoptedStageFields(moved.node, moved.built.listing);
  await publishListingStage(moved.dataDirectory, LISTING_ID, 5, { ...fields, reference: { ...fields.reference, transactionRef: { ...fields.reference.transactionRef, value: 'f'.repeat(64) } } });
  await refusedWith(moved, { code: 'listing_publication_unconfirmed', detail: 'reference-differs' });

  // Readback answers that no scripted chain above gives reach the dispatcher through the checker itself.
  const answered = await publishWorld(t);
  const reader = createPassiveListingReader({ endpoint: RPC_URL, fetchImpl: answered.node.fetch });
  t.after(() => reader.close());
  const answer = await reader.readPublishedListing({ logicalAddress: answered.logicalAddress, writer: seller.claim });
  const otherListing = signedListing(answered.config, { listing: { tags: ['other'] } }).listing;
  for (const [detail, reply] of [['absent', { ...answer, status: 'absent' }], ['not-final', { ...answer, receipt: { ...answer.receipt, state: 'included' } }], ['mismatch', { ...answer, listing: otherListing }]]) {
    const run = () => authenticatedListingReadback({ reader: { readPublishedListing: async () => reply }, logicalAddress: answered.logicalAddress, listing: answered.built.listing,
      expectedReference: null, signedProjection: null });
    await refusedWith(answered, { code: 'listing_publication_unconfirmed', detail }, { commands: { 'listing publish': { run, effect: true } } });
  }

  const blocked = await publishWorld(t);
  writeFileSync(join(blocked.dataDirectory, 'listing'), '', { mode: 0o600 });
  await refusedWith(blocked, { code: 'seller_data_directory_unavailable', reason: 'ENOTDIR' });

  const partial = await publishWorld(t);
  await publishListingStage(partial.dataDirectory, LISTING_ID, 1, partial.built.intent);
  await refusedWith(partial, { code: 'listing_evidence_unavailable' }, { commands: { 'listing publish': { run: runListingPublish, effect: true } } });

  const beside = await publishWorld(t);
  await publishListingStage(beside.dataDirectory, LISTING_ID, 1, beside.built.intent);
  await storeAdopted(beside);
  await refusedWith(beside, { code: 'listing_records_disagree' });

  const conflict = await publishWorld(t);
  await publishListingStage(conflict.dataDirectory, LISTING_ID, 2, { presentationSignature: conflict.built.presentationSignature });
  const conflicting = () => publishListingStage(conflict.dataDirectory, LISTING_ID, 2, { presentationSignature: seller.signBytes(Buffer.from('TEST other')).toString('base64url') });
  await refusedWith(conflict, { code: 'listing_stage_conflict' }, { commands: { 'listing publish': { run: conflicting, effect: true } } });

  const lane = await publishWorld(t);
  mkdirSync(join(lane.dataDirectory, 'effects', SELLER_WALLET_LANE), { recursive: true, mode: 0o700 });
  writeFileSync(join(lane.dataDirectory, 'effects', SELLER_WALLET_LANE, '00000002.json'), '{}', { mode: 0o600 });
  await refusedWith(lane, { code: 'eb_history_unavailable' });

  const unsynced = await publishWorld(t);
  await storeAdopted(unsynced);
  const eio = Object.assign(new Error('TEST sync failed'), { code: 'EIO' });
  recordFileHandles(t, { failSync: (path) => { if (path === unsynced.parent) throw eio; } });
  await refusedWith(unsynced, { code: 'listing_durability_failed', reason: 'EIO' });
});

test('a repeat over an adopted stage 5 syncs the Listing directory, the listing directory, the data directory and its parent before it reports published, and a failed sync refuses listing_durability_failed with nothing reported', async (t) => {
  const w = await publishWorld(t);
  await storeAdopted(w);
  const listingDirectory = join(w.dataDirectory, 'listing');
  const barrier = [join(listingDirectory, LISTING_ID), listingDirectory, w.dataDirectory, w.parent];
  let failing = null;
  const events = recordFileHandles(t, { failSync: (path) => { if (path === failing) throw Object.assign(new Error('TEST sync failed'), { code: 'EIO' }); } });
  const stdout = { write: (text) => { events.push(`report ${text}`); return true; } };
  await runListingPublish({ dataDirectory: w.dataDirectory, stdout, identity });
  const syncs = events.filter((event) => event.startsWith('sync ') || event.startsWith('report '));
  assert.deepEqual(syncs, [...barrier.map((path) => `sync ${path}`), `report ${report(w.logicalAddress)}`]);

  for (const path of barrier) {
    failing = path;
    const { stdout: reported, error } = await publish(w);
    assert.equal(error?.code, 'listing_durability_failed', path);
    assert.equal(error.cause?.code, 'EIO');
    assert.equal(reported, '', `${path}: nothing was reported`);
  }
});

/** A run that must refuse listing_publication_unresolved{history-unavailable} without reading back or writing anything. */
async function assertHistoryUnavailable(w, label, running = publish(w)) {
  const before = directorySnapshot(w.dataDirectory);
  const { stdout, error } = await running;
  assert.deepEqual({ code: error?.code, detail: error?.detail }, { code: 'listing_publication_unresolved', detail: 'history-unavailable' }, label);
  assert.equal(stdout, '');
  assert.equal(w.node.calls.includes('getTxByHash'), false, `${label}: no version was chosen and read back`);
  assert.deepEqual(directorySnapshot(w.dataDirectory), before, `${label}: nothing was written`);
  assertSentNothing(w);
}

const isCandidateRead = (message) => message.startsWith('GET /storage-program/');

test('an oversized, truncated or indeterminate history scan, and a late, oversized or redirected candidate GET, refuse listing_publication_unresolved with history-unavailable instead of choosing a version', async (t) => {
  const scanAnswers = {
    'oversized scan': (w) => { w.node.scanRows = [...w.published.rows, ...Array.from({ length: SCAN_PAGE_LIMIT - 1 }, (_, index) => ({ ...w.published.rows[0], storageAddress: `0x${sha256Hex(`TEST foreign ${index}`)}` }))]; },
    'truncated scan': (w) => { w.node.answer = (message, { call }) => call?.data?.options?.exactMatch === false ? new Response('{"result":200,"response":[{') : undefined; },
    'indeterminate scan': (w) => { w.node.answer = (message, { call }) => call?.data?.options?.exactMatch === false ? new Response('{}', { status: 500 }) : undefined; },
    'chain pin mismatch': (w) => { w.node.answer = (message) => message === 'getChainIdentity' ? Response.json({ result: 200, response: { chainId: null, genesisHash: 'f'.repeat(64), genesisDataHash: 'e'.repeat(64) } }) : undefined; },
    'unreadable candidate': (w) => { w.node.answer = (message) => isCandidateRead(message) ? new Response('{}', { status: 404 }) : undefined; },
    'oversized candidate GET': (w) => { w.node.answer = (message) => isCandidateRead(message) ? Response.json({ ...w.published.native, padding: 'a'.repeat(1024 * 1024) }) : undefined; },
    // The node redirects the candidate read: fetch would follow it unless the request refuses redirects.
    'redirected candidate GET': (w) => { w.node.answer = (message, { init }) => isCandidateRead(message) ? (init.redirect === 'error' ? Promise.reject(new TypeError('fetch failed: redirect')) : Response.json(w.published.native)) : undefined; },
  };
  for (const [label, answer] of Object.entries(scanAnswers)) {
    const w = await publishWorld(t);
    answer(w);
    await assertHistoryUnavailable(w, label);
    if (label === 'oversized scan') assert.equal(w.node.calls.some(isCandidateRead), false, 'the 51st entry refuses before any candidate is read');
  }

  const late = await publishWorld(t);
  late.node.answer = (message) => isCandidateRead(message) ? new Promise(() => {}) : undefined;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const running = publish(late);
  while (!late.node.calls.some(isCandidateRead)) await nextTurn();
  t.mock.timers.tick(15_000);
  await assertHistoryUnavailable(late, 'late candidate GET', running);
  t.mock.timers.reset();

  // A foreign-owned candidate is skipped: the history it alone answers is complete and empty, which starts a new Listing; with no
  // rail and deployment evidence that refuses before the intent.
  const foreign = await publishWorld(t);
  foreign.node.answer = (message) => isCandidateRead(message) ? Response.json({ ...foreign.published.native, owner: buyer.address }) : undefined;
  const skipped = await publish(foreign);
  assert.deepEqual({ code: skipped.error?.code, detail: skipped.error?.detail }, { code: 'listing_evidence_unavailable', detail: undefined });

  // The history rules themselves, over answers the adapter would pass on.
  const claim = seller.claim, owner = seller.address;
  const name = (version) => `${logicalToStorageProgramName(listingAddress(claim, LISTING_ID, 0).slice(0, -1))}${version}`;
  const body = (version, changes = {}) => ({ ...signedListing(completeConfig('/TEST'), { version }).listing, ...changes });
  const anchor = (version, value = body(version)) => ({ address: `0x${sha256Hex(`TEST anchor ${version}`)}`, programName: name(version), value });
  const answers = {
    indeterminate: { status: 'indeterminate', reason: 'TEST lookup failed' },
    'no anchor list': { status: 'ok' },
    'over the bound': { status: 'ok', anchors: Array.from({ length: SCAN_PAGE_LIMIT }, (_, index) => anchor(index + 1)) },
    duplicate: { status: 'ok', anchors: [anchor(1), anchor(1)] },
    gap: { status: 'ok', anchors: [anchor(1), anchor(3)] },
    'nonnumeric suffix': { status: 'ok', anchors: [anchor(1), { ...anchor(2), programName: name('2a') }] },
    'another prefix': { status: 'ok', anchors: [{ ...anchor(1), programName: `x${name(1)}` }] },
    'empty address': { status: 'ok', anchors: [{ ...anchor(1), address: '' }] },
    'another listingId': { status: 'ok', anchors: [anchor(1, body(1, { listingId: 'TEST-other' }))] },
    'another version': { status: 'ok', anchors: [anchor(1, body(2))] },
    'not a Listing': { status: 'ok', anchors: [anchor(1, { listingId: LISTING_ID, listingVersion: 1 })] },
  };
  for (const [label, scan] of Object.entries(answers)) {
    const refused = await refusal(scanListingHistory({ scanOwnedListings: async () => scan, owner, claim, listingId: LISTING_ID }));
    assert.deepEqual({ code: refused.code, detail: refused.detail }, { code: 'listing_publication_unresolved', detail: 'history-unavailable' }, label);
  }
  const prefixes = [];
  const complete = await scanListingHistory({ scanOwnedListings: async ({ prefix }) => { prefixes.push(prefix); return { status: 'ok', anchors: [anchor(2), anchor(1)] }; }, owner, claim, listingId: LISTING_ID });
  assert.deepEqual(complete, { size: 2, highest: { listing: body(2), logicalAddress: listingAddress(claim, LISTING_ID, 2) } });
  assert.deepEqual(prefixes, [listingAddress(claim, LISTING_ID, 0).slice(0, -1)]);
  assert.ok(Object.isFrozen(complete) && Object.isFrozen(complete.highest));
});

test('an authenticated equal Listing already on chain, with no local stages, no lane records and every local anchor, source and wallet journal empty, is adopted through the production passive reader: zero presentation, Listing and CREATE signatures, zero transmissions, no journal written, and a complete stage 5 tagged adopted with the Listing, its version, the authenticated reference and the signed CREATE that proved it', async (t) => {
  const w = await publishWorld(t);
  const expected = await adoptedStageFields(w.node, w.built.listing);
  w.node.calls.length = 0;
  const before = directorySnapshot(w.dataDirectory);
  assert.equal(before.some(([name]) => name.startsWith('effects') || name.startsWith('listing')), false, 'no lane record and no stage');
  const { stdout, error } = await publish(w);
  assert.equal(error, null, error?.stack);
  assert.equal(stdout, report(w.logicalAddress));
  const stages = await readListingPublication(w.dataDirectory, LISTING_ID);
  // The receipt's observation time is when this read observed the CREATE, so only its form is fixed.
  assert.ok(Number.isSafeInteger(stages[0]?.observedAt) && stages[0].observedAt >= expected.observedAt);
  assert.deepEqual(stages, [{ format: 'dacs-seller-listing-stage/v1', stage: 5, listingId: LISTING_ID, ...expected, observedAt: stages[0].observedAt }]);
  assert.deepEqual({ origin: stages[0].origin, signedProjection: stages[0].signedProjection, listingVersion: stages[0].listingVersion }, { origin: 'adopted', signedProjection: w.published.projection, listingVersion: 1 });
  const listingEntries = ['listing', `listing/${LISTING_ID}`, `listing/${LISTING_ID}/5-published.json`];
  assert.deepEqual(directorySnapshot(w.dataDirectory).filter(([name]) => !listingEntries.includes(name)), before, 'every journal and record but the new stage is unchanged');
  assert.ok(w.node.calls.includes('getTxByHash'), 'the Listing was read back');
  assertSentNothing(w);
});

test('a crash after the adopted stage 5 is published, then a rerun and a repeat publish with those journals still empty, each re-read it freshly through the passive reader against its retained Listing and reference, report published, sign and send nothing, and leave the journals and data directory unchanged', async (t) => {
  const w = await publishWorld(t);
  const crashed = spawnSync(process.execPath, [crashChild, w.dataDirectory], { cwd: packageDirectory, encoding: 'utf8', timeout: CHILD_TIMEOUT_MS });
  assert.equal(crashed.status, 86, crashed.stderr);
  assert.equal(crashed.stdout, '', 'the crashed run reported nothing');
  const [stored] = await readListingPublication(w.dataDirectory, LISTING_ID);
  assert.equal(stored.origin, 'adopted');
  const before = directorySnapshot(w.dataDirectory);
  for (const run of ['rerun', 'repeat']) {
    w.node.calls.length = 0;
    const { stdout, error } = await publish(w);
    assert.equal(error, null, error?.stack);
    assert.equal(stdout, report(w.logicalAddress), run);
    assert.ok(w.node.calls.includes('getTxByHash'), `${run}: the CREATE was read again`);
    assert.ok(w.node.calls.includes(`GET /storage-program/${stored.reference.nativeAddress}`), `${run}: at the retained reference`);
    assertSentNothing(w);
    assert.deepEqual(directorySnapshot(w.dataDirectory), before, `${run}: nothing changed`);
  }
});

test('an unrelated CREATE in that lane alongside a valid on-chain Listing is adopted', async (t) => {
  const w = await publishWorld(t);
  const other = signedListing(w.config, { listing: { listingId: 'TEST-other' } }).listing;
  const fixture = await anchorFixture({ artifactKinds: ['Listing'], pins: { network: RECORD.network, chainIdentity: RECORD.chainIdentity } });
  const operations = [];
  fixture.controls.runCreate = async (operation) => { operations.push(operation); throw new Error('TEST capture the CREATE operation only'); };
  await fixture.open().publish({ logicalAddress: listingAddress(seller.claim, 'TEST-other', 1), artifact: other, artifactKind: 'Listing', writer: seller.claim }).catch(() => {});
  assert.equal(operations.length, 1, 'the anchor reached its runCreate');
  await createEffectHistory({ dataDirectory: w.dataDirectory }).append(SELLER_WALLET_LANE, { state: 'dispatch-started', operationId: operations[0].operationId, pinVersion: RECORD.pinVersion, artifactHash: sha256Hex('TEST dispatch') });
  const { stdout, error } = await publish(w);
  assert.equal(error, null, error?.stack);
  assert.equal(stdout, report(w.logicalAddress));
  assert.equal((await readListingPublication(w.dataDirectory, LISTING_ID))[0].origin, 'adopted');
  assertSentNothing(w);
});

test('a rerun that finds an empty Listing directory and no stage syncs that directory and its ancestors before it publishes the adopted stage 5', async (t) => {
  const w = await publishWorld(t);
  const listingDirectory = join(w.dataDirectory, 'listing'), stageDirectory = join(listingDirectory, LISTING_ID);
  mkdirSync(stageDirectory, { recursive: true, mode: 0o700 });
  const events = recordFileHandles(t);
  const stdout = { write: (text) => { events.push(`report ${text}`); return true; } };
  await runListingPublish({ dataDirectory: w.dataDirectory, stdout, identity });
  const directories = new Set([stageDirectory, listingDirectory, w.dataDirectory, w.parent]);
  const order = events.filter((event) => event.startsWith('link ') || event.startsWith('report ') || (event.startsWith('sync ') && directories.has(event.slice('sync '.length))));
  assert.deepEqual(order, [`sync ${listingDirectory}`, `sync ${w.dataDirectory}`, `sync ${stageDirectory}`, `sync ${listingDirectory}`,
    `link ${join(stageDirectory, '5-published.json')}`, `sync ${stageDirectory}`,
    `sync ${stageDirectory}`, `sync ${listingDirectory}`, `sync ${w.dataDirectory}`, `sync ${w.parent}`, `report ${report(w.logicalAddress)}`]);
});

test('an adoption whose stage 5 publication fails leaves no stage 5, and the next run adopts again with no signature, CREATE or journal write', async (t) => {
  const w = await publishWorld(t);
  const stage5 = stagePath(w.dataDirectory, '5-published.json');
  let failures = 0;
  const events = recordFileHandles(t, { failLink: (path) => { if (path === stage5 && failures++ === 0) throw Object.assign(new Error('TEST link failed'), { code: 'EIO' }); } });
  const failed = await publish(w);
  assert.equal(failed.error?.code, 'listing_durability_failed');
  assert.equal(failed.error.cause?.code, 'EIO');
  assert.equal(failed.stdout, '');
  assert.deepEqual(readdirSync(dirname(stage5)), [], 'no stage 5 and no temporary file is left');
  const before = directorySnapshot(w.dataDirectory);
  const again = await publish(w);
  assert.equal(again.error, null, again.error?.stack);
  assert.equal(again.stdout, report(w.logicalAddress));
  assert.equal(events.filter((event) => event === `link ${stage5}`).length, 2);
  assert.equal((await readListingPublication(w.dataDirectory, LISTING_ID))[0].origin, 'adopted');
  assert.deepEqual(directorySnapshot(w.dataDirectory).filter(([name]) => !name.endsWith('5-published.json')), before, 'only stage 5 was added');
  assertSentNothing(w);
});

test('a history-unavailable refusal reaches stderr with its detail', (t) => {
  // The bin makes the data directory with its own identity module, then publishes against a node that answers every request
  // with HTTP 500, so the scan cannot finish. Loading the chain SDK resets the exit code as it starts; the bin still exits 1.
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-listing-publish-bin-')));
  chmodSync(parent, 0o700);
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const dataDirectory = join(parent, 'seller');
  const bin = (argv, imports = []) => spawnSync(process.execPath, [...imports.map((url) => `--import=${url}`), binPath, ...argv, '--data-dir', dataDirectory],
    { cwd: packageDirectory, encoding: 'utf8', timeout: CHILD_TIMEOUT_MS });
  const init = bin(['init']);
  assert.equal(init.status, 0, init.stderr);
  writeConfig(dataDirectory, completeConfig(dataDirectory));
  const failingNode = `data:text/javascript,${encodeURIComponent("globalThis.fetch = async () => new Response('{}', { status: 500 });")}`;
  const refused = bin(['listing', 'publish'], [failingNode]);
  assert.equal(refused.status, 1, refused.stderr);
  assert.equal(refused.stdout, '');
  assert.deepEqual(reportLine(refused.stderr), { code: 'listing_publication_unresolved', detail: 'history-unavailable' });
});

/**
 * Records each attempt to open a packaged evidence file (under `vectors/testnet-records/`) until the test ends; the loader
 * opens them through node:fs/promises.
 */
function recordEvidenceOpens(t) {
  const opened = [], original = fsp.open;
  fsp.open = async (path, ...rest) => { if (String(path).includes('testnet-records')) opened.push(String(path)); return original(path, ...rest); };
  syncBuiltinESMExports();
  t.after(() => { fsp.open = original; syncBuiltinESMExports(); });
  return opened;
}

test('through the real dispatcher with the guard off, listing publish refuses kit_operation_guard_off with zero rail and deployment evidence opens; with the guard admitted but production pins unset, it adopts a fixture-held Listing and repeats a retained stage 5 without reading evidence', async (t) => {
  const w = await publishWorld(t);
  const opens = recordEvidenceOpens(t);
  guard.setKitOperationGuardForTest('off');
  t.after(() => guard.setKitOperationGuardForTest('testnet-tp1'));
  const off = await dispatchPublish(w);
  guard.setKitOperationGuardForTest('testnet-tp1');
  assert.deepEqual(JSON.parse(off.stderr), { code: 'kit_operation_guard_off' });
  const adopted = await dispatchPublish(w);
  assert.equal(adopted.status, 0, adopted.stderr);
  const repeated = await dispatchPublish(w);
  assert.equal(repeated.status, 0, repeated.stderr);
  assert.equal(repeated.stdout, adopted.stdout);
  assert.deepEqual(opens, [], 'no evidence file was read');
});

// Every entry of the data directory but seller.json, which these tests rewrite.
const withoutConfig = (dataDirectory) => directorySnapshot(dataDirectory).filter(([name]) => name !== 'seller.json');

test('each refused public endpoint form (a path, query, fragment, credentials, http, a missing //, a trailing space, a backslash, a doubled slash) and each invalid price in seller.json, an otherwise valid seller.json with an empty listing.title, and the exported term guard refuse their seller_config_invalid field before any read, signature or send; the empty title parses and refuses at the command\'s term guard', async (t) => {
  const w = await publishWorld(t, { holds: false });
  const before = withoutConfig(w.dataDirectory);
  const endpoints = ['https://seller.example.invalid/path', 'https://seller.example.invalid?a=1', 'https://seller.example.invalid#f', 'https://user@seller.example.invalid',
    'http://seller.example.invalid', 'https:seller.example.invalid', 'https://seller.example.invalid ', 'https://seller\\example.invalid', 'https://seller.example.invalid//'];
  const vectors = [...endpoints.map((publicOrigin) => [{ ...w.config, publicOrigin }, 'publicOrigin']),
    ...['0', '-1', 'TEST', '1e400'].map((priceDem) => [{ ...w.config, listing: { ...w.config.listing, priceDem } }, 'listing.priceDem']),
    [{ ...w.config, listing: { ...w.config.listing, title: '' } }, 'listing.title']];
  for (const [config, field] of vectors) {
    writeConfig(w.dataDirectory, config);
    const { stdout, error } = await publish(w);
    assert.deepEqual({ code: error?.code, field: error?.field }, { code: 'seller_config_invalid', field }, JSON.stringify([config.publicOrigin, config.listing.priceDem]));
    assert.equal(stdout, '');
  }
  assert.deepEqual(w.node.calls, [], 'every refusal came before the history scan and any readback');
  assert.deepEqual(withoutConfig(w.dataDirectory), before, 'no stage, journal or effect history was written');
  assertSentNothing(w);
  const terms = (changes) => ({ ...listingTermsFromConfig(w.config, seller.claim), ...changes });
  assert.doesNotThrow(() => assertTp1ListingTerms(terms({})));
  for (const [changes, field] of [[{ publicEndpoint: 'https://seller.example.invalid/' }, 'publicOrigin'], [{ publicEndpoint: 'http://seller.example.invalid' }, 'publicOrigin'],
    [{ publicEndpoint: 'not a URL' }, 'publicOrigin'], [{ priceDem: '0' }, 'listing.priceDem'], [{ priceDem: '9'.repeat(30) }, 'listing.priceDem'],
    [{ title: '' }, 'listing.title'], [{ title: 'a'.repeat(201) }, 'listing.title']]) {
    assert.throws(() => assertTp1ListingTerms(terms(changes)), { code: 'seller_config_invalid', field }, JSON.stringify(changes));
  }
});

test('a stage-1 intent written with publishListingStage and reloaded through readListingPublication whose terms.seller differs from the opened key\'s claim is refused seller_key_claim_mismatch before any signature', async (t) => {
  const w = await publishWorld(t);
  await publishListingStage(w.dataDirectory, LISTING_ID, 1, { ...w.built.intent, terms: { ...w.built.intent.terms, seller: buyer.claim } });
  const before = directorySnapshot(w.dataDirectory);
  const { stdout, error } = await publish(w);
  assert.equal(error?.code, 'seller_key_claim_mismatch');
  assert.equal(stdout, '');
  assert.deepEqual(directorySnapshot(w.dataDirectory), before, 'the attempt was kept as it is');
  assert.deepEqual(w.node.calls, []);
  assertSentNothing(w);
});

test('the reachable listing publish command under the state lock reads 32 valid retained stage-5 pins and refuses a distinct new Listing with listing_pin_capacity before any intent or signature; repeating a pin already in the set remains allowed, and an unreadable pin view fails closed', async (t) => {
  const w = await publishWorld(t);
  await storeAdopted(w);
  for (let index = 0; index < 31; index += 1) {
    const listingId = `TEST-pin-${index}`, { listing } = signedListing({ ...w.config, listing: { ...w.config.listing, listingId } });
    await publishListingStage(w.dataDirectory, listingId, 5, { origin: 'adopted', listing, logicalAddress: logicalListingAddress(listing), listingVersion: 1,
      reference: { nativeAddress: `0x${sha256Hex(listingId)}`, transactionRef: { value: sha256Hex(`TEST ${listingId}`) } }, signedProjection: { TEST: 'projection' }, contentHash: contentHash(listing), observedAt: 0 });
  }
  const repeat = await publish(w);
  assert.equal(repeat.error, null, repeat.error?.stack);
  assert.equal(repeat.stdout, report(w.logicalAddress), 'the 32nd pin, already published, is read back again');

  writeConfig(w.dataDirectory, { ...w.config, listing: { ...w.config.listing, listingId: 'TEST-new' } });
  w.node.scanRows = [];
  const before = withoutConfig(w.dataDirectory);
  const full = await publish(w);
  assert.equal(full.error?.code, 'listing_pin_capacity');
  assert.ok(w.node.calls.includes('searchStoragePrograms'), 'the capacity is checked once the complete history shows a new Listing');
  assert.deepEqual(withoutConfig(w.dataDirectory), before, 'no intent was written');
  assertSentNothing(w);

  rmSync(join(w.dataDirectory, 'listing', 'TEST-pin-0'), { recursive: true });
  assert.equal((await publish(w)).error?.code, 'listing_evidence_unavailable', 'with a free pin the new Listing goes on to load its rail and deployment evidence');
  writeFileSync(join(w.dataDirectory, 'listing', 'TEST-not-a-directory'), '', { mode: 0o600 });
  const unreadable = await publish(w);
  assert.deepEqual({ code: unreadable.error?.code, detail: unreadable.error?.detail }, { code: 'listing_publication_unresolved', detail: 'history-unavailable' });
});

test('each represented term changed after a stage-5 publication from local stages is refused listing_already_published before any read, and a term changed during an unfinished attempt is refused listing_terms_differ_from_attempt without changing the attempt, also through the real dispatcher\'s refusal report', async (t) => {
  const w = await publishWorld(t);
  await storeLocalStages(w);
  const changes = { title: 'TEST other', description: 'TEST other', displayName: 'TEST other', category: 'test.other', tags: ['other'], priceDem: '2', deadlineSecAfterCommit: 60 };
  for (const config of [...Object.entries(changes).map(([key, value]) => ({ ...w.config, listing: { ...w.config.listing, [key]: value } })),
    { ...w.config, publicOrigin: 'https://other.example.invalid' }]) {
    writeConfig(w.dataDirectory, config);
    const { error } = await publish(w);
    assert.equal(error?.code, 'listing_already_published', JSON.stringify(config.listing));
  }
  assert.deepEqual(w.node.calls, [], 'the terms are compared before any read');

  const attempt = await publishWorld(t);
  const { built } = attempt;
  await publishListingStage(attempt.dataDirectory, LISTING_ID, 1, built.intent);
  await publishListingStage(attempt.dataDirectory, LISTING_ID, 2, { presentationSignature: built.presentationSignature });
  await publishListingStage(attempt.dataDirectory, LISTING_ID, 3, { draft: built.draft });
  await publishListingStage(attempt.dataDirectory, LISTING_ID, 4, { signature: built.signature });
  writeConfig(attempt.dataDirectory, { ...attempt.config, listing: { ...attempt.config.listing, title: 'TEST changed' } });
  const before = directorySnapshot(attempt.dataDirectory);
  const { stdout, error } = await publish(attempt);
  assert.equal(error?.code, 'listing_terms_differ_from_attempt');
  assert.equal(stdout, '');
  assert.deepEqual(directorySnapshot(attempt.dataDirectory), before, 'the attempt was not changed or replaced');
  const reported = await dispatchPublish(attempt);
  assert.deepEqual({ status: reported.status, report: JSON.parse(reported.stderr) }, { status: 1, report: { code: 'listing_terms_differ_from_attempt' } });
  assert.deepEqual(attempt.node.calls, []);
  assertSentNothing(attempt);
});

test('listingPublishReport prints the no-credential line only when the published Listing requires no credential', async (t) => {
  const { privateModule } = await import('./helpers/private-module.mjs');
  const { listingPublishReport } = await privateModule(new URL('../src/cli/listing-publish.mjs', import.meta.url), ['listingPublishReport']);
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-publish-report-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = completeConfig(dir);
  const empty = { logicalAddress: 'dacs1:empty', listingVersion: 1, listing: { buyerRequirement: { required: [] } } };
  assert.equal(listingPublishReport(empty, config), report('dacs1:empty', 1));
  const required = { logicalAddress: 'dacs1:req', listingVersion: 1, listing: { buyerRequirement: { required: [{ scheme: 'domain', verificationRequired: true }] } } };
  assert.equal(listingPublishReport(required, config), `listing: dacs1:req\nversion: 1\n${DEFAULT_AGE_REPORT}`);
});
