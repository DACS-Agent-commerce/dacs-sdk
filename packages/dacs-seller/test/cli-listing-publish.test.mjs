// `dacs-seller listing publish` over retained stage records: the stage files, their reader and writer, the shared Listing
// checks and the command's rows that confirm a stored publication from the chain. Every confirmation reads through the
// production passive Listing reader over a scripted TP-1 node holding the seller's genuinely signed CREATE; the wallet
// session, the durable wallet journal and the artifact anchor factories are traps in this process.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, existsSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, chmodSync } from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { registerListingConfirmationTraps, trappedCalls } from './helpers/listing-confirmation-trap.mjs';

registerListingConfirmationTraps();
const { contentHash, listingAddress, sha256Hex } = await import('@kynesyslabs/dacs');
const { TP1_APPROVED_IDENTITY_RECORD } = await import('@kynesyslabs/dacs/wire');
const world = await import('./helpers/listing-publish-world.mjs');
const { LISTING_ID, NOW, RPC_URL, adoptedStageFields, directorySnapshot, installNodeFetch, publishedCreate, scriptedNode, sellerDataDirectory, signedListing, sink, writeConfig } = world;
const { buyer, seller } = await import('./helpers/protocol-fixture.mjs');
const { identityDouble } = await import('./helpers/init-identity-fixture.mjs');
const { anchorFixture } = await import('./helpers/anchor-isolated-fixture.mjs');
const { publishListingStage, readListingPublication, validateListingStageRecord } = await import('../src/cli/listing-publication-record.mjs');
const { runListingPublish } = await import('../src/cli/listing-publish.mjs');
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
const CHILD_TIMEOUT_MS = 60_000;
// The stage reader's byte bound: one byte more is an oversized stage file.
const STAGE_MAX_BYTES = 131_072;
// The reads the passive reader makes; anything else (a broadcast, a confirm, a nonce read) would be a send or a write path.
const READ_MESSAGES = new Set(['getBlockByNumber', 'getNetworkInfo', 'getTxByHash', 'searchStoragePrograms']);
const RECORD = TP1_APPROVED_IDENTITY_RECORD;
const identity = identityDouble(world.SELLER_SEED);

const refusal = (promise) => promise.then(() => assert.fail('expected a refusal'), (error) => error);
const report = (logicalAddress, version = 1) => `listing: ${logicalAddress}\nversion: ${version}\n`;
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
 * Records each `fs/promises` open and each sync made through a handle it returned, as `open <path>` and `sync <path>`, in
 * `events`; `failSync(path)` may throw to fail a sync. The kit's directory syncs open through `fs/promises`. `events.restore()`
 * (also run after the test) puts `open` back.
 */
function recordFileHandles(t, { failSync = () => {} } = {}) {
  const events = [], original = fsp.open;
  const recording = async (path, ...rest) => {
    const handle = await original(path, ...rest);
    events.push(`open ${path}`);
    const sync = handle.sync.bind(handle);
    handle.sync = async () => { events.push(`sync ${path}`); failSync(path); return sync(); };
    return handle;
  };
  fsp.open = recording;
  syncBuiltinESMExports();
  Object.defineProperty(events, 'restore', { value: () => { if (fsp.open === recording) { fsp.open = original; syncBuiltinESMExports(); } } });
  t.after(events.restore);
  return events;
}

/** Runs the bin in a child with `nodeOptions` and the open-refusing preload: `{ status, stdout, stderr }`. */
function runBin(dataDirectory, nodeOptions, extraImports = []) {
  const child = spawnSync(process.execPath, [`--import=${refuseOpensUrl}`, ...extraImports.map((url) => `--import=${url}`), binPath, 'listing', 'publish', '--data-dir', dataDirectory],
    { cwd: packageDirectory, encoding: 'utf8', timeout: CHILD_TIMEOUT_MS, env: { ...process.env, NODE_OPTIONS: nodeOptions } });
  return { status: child.status, stdout: child.stdout, stderr: child.stderr };
}
const withoutGuardFixture = () => (process.env.NODE_OPTIONS ?? '').split(' ').filter((option) => option !== '' && !option.includes('kit-guard-fixture.mjs')).join(' ');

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
  const bin = runBin(w.dataDirectory, withoutGuardFixture());
  assert.equal(bin.status, 1, bin.stderr);
  assert.deepEqual(JSON.parse(bin.stderr), { code: 'kit_operation_guard_off' });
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
  assert.deepEqual(JSON.parse(bin.stderr), { code: 'runtime_unsupported' }, 'no config or key file was opened first');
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

test('every stage-5 reader refuses an on-chain Listing with another seller, changed terms, a reference that differs from the retained one, a retained signedProjection the chain does not match, an adopted stage 5 beside earlier stages, and local stages whose Listing differs from stage 5; a direct checker double with a matching Listing and receipt but differing signed transaction pins the projection comparison', async (t) => {
  const refusedRun = async (w, expected) => {
    const before = directorySnapshot(w.dataDirectory);
    const { stdout, error } = await publish(w);
    assert.deepEqual({ code: error?.code, detail: error?.detail }, expected);
    assert.equal(stdout, '');
    assert.deepEqual(directorySnapshot(w.dataDirectory), before, 'the records stay as they were');
    assertSentNothing(w);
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
  await refusedRun(changedOnChain, { code: 'listing_publication_unconfirmed', detail: 'mismatch' });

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
});

test('a Listing whose component signature is missing, malformed, by another signer or cryptographically invalid, inside an authentically signed CREATE served through the production passive reader\'s fixture transport, is refused listing_publication_unconfirmed by a repeat over a stage 5 that holds it with stage 5 left unchanged; the CREATE receipt itself authenticates in each variant, and the valid control reports published', async (t) => {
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
  await storeAdopted(control);
  assert.equal((await publish(control)).stdout, report(control.logicalAddress));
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

test('with no stages, no lane record for this Listing and no Listing on chain, or with stages 1 to 4 and no stage 5, listing publish refuses listing_publication_unresolved and signs and sends nothing', async (t) => {
  const empty = await publishWorld(t, { holds: false });
  const before = directorySnapshot(empty.dataDirectory);
  const none = await publish(empty);
  assert.deepEqual({ code: none.error?.code, detail: none.error?.detail }, { code: 'listing_publication_unresolved', detail: undefined });
  assert.equal(none.stdout, '');
  assert.deepEqual(directorySnapshot(empty.dataDirectory), before);
  assertSentNothing(empty);

  const partial = await publishWorld(t);
  const { built } = partial;
  await publishListingStage(partial.dataDirectory, LISTING_ID, 1, built.intent);
  await publishListingStage(partial.dataDirectory, LISTING_ID, 2, { presentationSignature: built.presentationSignature });
  await publishListingStage(partial.dataDirectory, LISTING_ID, 3, { draft: built.draft });
  await publishListingStage(partial.dataDirectory, LISTING_ID, 4, { signature: built.signature });
  const stagesBefore = directorySnapshot(partial.dataDirectory);
  const stopped = await publish(partial);
  assert.equal(stopped.error?.code, 'listing_publication_unresolved');
  assert.equal(stopped.stdout, '');
  assert.deepEqual(directorySnapshot(partial.dataDirectory), stagesBefore);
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
  await refusedWith(differs, { code: 'listing_publication_unconfirmed', detail: 'mismatch' });

  const moved = await publishWorld(t);
  const fields = await adoptedStageFields(moved.node, moved.built.listing);
  await publishListingStage(moved.dataDirectory, LISTING_ID, 5, { ...fields, reference: { ...fields.reference, transactionRef: { ...fields.reference.transactionRef, value: 'f'.repeat(64) } } });
  await refusedWith(moved, { code: 'listing_publication_unconfirmed', detail: 'reference-differs' });

  // The two readback answers the production reader never gives reach the dispatcher through the checker itself.
  const answered = await publishWorld(t);
  const reader = createPassiveListingReader({ endpoint: RPC_URL, fetchImpl: answered.node.fetch });
  t.after(() => reader.close());
  const answer = await reader.readPublishedListing({ logicalAddress: answered.logicalAddress, writer: seller.claim });
  for (const [detail, reply] of [['absent', { ...answer, status: 'absent' }], ['not-final', { ...answer, receipt: { ...answer.receipt, state: 'included' } }]]) {
    const run = () => authenticatedListingReadback({ reader: { readPublishedListing: async () => reply }, logicalAddress: answered.logicalAddress, listing: answered.built.listing,
      expectedReference: null, signedProjection: null });
    await refusedWith(answered, { code: 'listing_publication_unconfirmed', detail }, { commands: { 'listing publish': { run, effect: true } } });
  }

  const blocked = await publishWorld(t);
  writeFileSync(join(blocked.dataDirectory, 'listing'), '', { mode: 0o600 });
  await refusedWith(blocked, { code: 'seller_data_directory_unavailable', reason: 'ENOTDIR' });

  const partial = await publishWorld(t);
  await publishListingStage(partial.dataDirectory, LISTING_ID, 1, partial.built.intent);
  await refusedWith(partial, { code: 'listing_publication_unresolved' });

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
