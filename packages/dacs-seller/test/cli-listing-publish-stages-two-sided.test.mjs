const { contentHash, ed25519Sign, listingAddress, privateKeyFromSeed, signedBytes } = await import('@kynesyslabs/dacs');
const { signedListing } = await import('./helpers/listing-publish-world.mjs');
const { publishListingStage } = await import('../src/cli/listing-publication-record.mjs');
const { buildListingDraft, buildUnsignedIdentityBundle, identityBundleAtSignedSize, signedListingBytes, verifyComponent } = await import('../src/dacs/listing.mjs');
// `dacs-seller listing publish` publishing a new Listing through its stages and resuming it, and the effects it opens for one
// publication (the seller key, the exact approval, the wallet-session port, the host stages and the Listing publisher), through
// the real command, key, approval, publisher, port and stages over the client's scripted TP-1 node, which confirms, applies and
// serves what it is sent. The world that builds the client wallet is imported first: it installs the client's purchase-hold hook
// before any client module links, and the wallet loads the chain SDK before anything else in this process does.
import { windowDeployment } from './helpers/asked-line-deployment.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chainFile, commandWorld, fixtureIdentity, openedPublication, stopCallKind, storeDraft, storeIntent } from './helpers/listing-publish-command-world.mjs';
import { losingNode, reportDropped } from './helpers/lost-write-node.mjs';
import { jsonResponse, ok } from './helpers/seller-node-wallet-world.mjs';

const { canonicalize, sha256Hex } = await import('@kynesyslabs/dacs');
const { LISTING_ID, RPC_URL, directorySnapshot, sink, writeConfig } = await import('./helpers/listing-publish-world.mjs');
const { retainedCreateAction } = await import('../src/cli/listing-create-history.mjs');
const { seller } = await import('./helpers/protocol-fixture.mjs');
const { readListingPublication } = await import('../src/cli/listing-publication-record.mjs');
const { runListingPublish } = await import('../src/cli/listing-publish.mjs');
const { main } = await import('../src/cli/main.mjs');
const { attachIdentityPresentation, attachListingSignature, listingSigningMessage, logicalListingAddress } = await import('../src/dacs/listing.mjs');
const { createEffectHistory } = await import('../src/dacs/effect-history.mjs');
const { createOperationSuspensions, suspensionState } = await import('../src/dacs/operation-suspension.mjs');
const { authenticatedListingReceipt } = await import('../src/devnet-demo/listing.mjs');
const { createPassiveListingReader } = await import('../src/devnet-demo/passive-listing-reader.mjs');
const { OperationError } = await import('../src/operations.mjs');
const { openSellerKey } = await import('../src/seller-key.mjs');

const effectsChild = fileURLToPath(new URL('./helpers/listing-publish-effects-child.mjs', import.meta.url));
const commandChild = fileURLToPath(new URL('./helpers/listing-publish-command-child.mjs', import.meta.url));
const CHILD_TIMEOUT_MS = 120_000;
// The effect boundary's deadline for one stop check answer.
const STOP_CHECK_DEADLINE_MS = 10_000;
// The microtask, after the stop check answered false, at which a stop lands after the boundary's post-await admission check
// and before its synchronous tail (the third to the fifth do; the fourth is used).
const AFTER_CHECK_DEPTH = 4;
const NOTHING = Object.freeze({ presentation: 0, listing: 0, creates: 0, confirms: 0, broadcasts: 0 });

const stagePath = (dataDirectory, name) => join(dataDirectory, 'listing', LISTING_ID, name);
/** The stored stages of `w`'s Listing. */
const storedStages = (w) => readListingPublication(w.dataDirectory, LISTING_ID);
/** What `w`'s world has signed and sent so far. */
const effectsOf = (w) => ({ presentation: w.keySignatures.presentation, listing: w.keySignatures.listing, creates: w.signatures.length,
  confirms: w.node.confirms.length, broadcasts: w.node.broadcasts.length });
/** The approval ledger's lines in `w`'s data directory. */
const approvalLines = (w) => readFileSync(join(w.dataDirectory, 'seller-approvals.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));

/** Signs the stored presentation and publishes the stored draft through `opened`'s effects; resolves the publication. */
async function publishThrough(w, opened) {
  await opened.effects.signPresentation(opened.intent);
  return opened.effects.publisher(await storeDraft(w));
}

/** Runs the effects child in `mode`: resolves `{ code, signal, stderr, result }`, `result` being its RESULT line, or null. */
function runEffectsChild(mode, dataDirectory, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [effectsChild, mode, dataDirectory, JSON.stringify(options)], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`the effects child did not finish\n${stderr}`)); }, CHILD_TIMEOUT_MS);
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      const line = stdout.split('\n').find((text) => text.startsWith('RESULT '));
      resolve({ code, signal, stderr, result: line === undefined ? null : JSON.parse(line.slice('RESULT '.length)) });
    });
  });
}

/**
 * Publishes a new Listing with a stop check that never stops (with `retained`, sends a retained signed-only CREATE through the
 * effects' retained dispatch instead) and returns, for the presentation, Listing and CREATE signatures and the CREATE's
 * confirmation and broadcast requests, the number of the last stop check call (an approval hold's synchronous reads not
 * counted) before each.
 */
async function stopCheckNumbers(t, { retained = false } = {}) {
  const calls = [], numbers = {};
  const mark = (name) => { numbers[name] ??= calls.findLastIndex((kind) => kind !== 'hold') + 1; };
  const w = retained ? await killedAt(t, 'signed-create', { requests: SIGNED_ONLY_REQUEST }) : await commandWorld(t, { onKeySign: (kind) => { if (kind !== 'other') mark(kind); } });
  w.onTransactionSigned = () => mark('create');
  w.node.reply = (row) => { const stage = row.body?.params[0].extra; if (stage === 'confirmTx') mark('confirm'); if (stage === 'broadcastTx') mark('broadcast'); };
  if (!retained) await storeIntent(w);
  const opened = await openedPublication(w, { isStopped: () => { calls.push(stopCallKind(new Error().stack)); return false; } });
  try {
    if (retained) await opened.effects.dispatchRetained(await opened.effects.readCreateHistory(await storedLogicalAddress(w)));
    else await publishThrough(w, opened);
  } finally { await opened.close(); }
  return numbers;
}

/**
 * The stop child's outcome, and its world, when its `at`-th stop check stops in `window` before `target`: over a new world with
 * its intent stored, or with `retained`, over one whose signed CREATE alone was retained, sent through the retained dispatch.
 */
async function stoppedAt(t, target, window, at, { retained = false } = {}) {
  const w = retained ? await killedAt(t, 'signed-create', { requests: SIGNED_ONLY_REQUEST }) : await commandWorld(t);
  if (!retained) await storeIntent(w);
  const child = await runEffectsChild('stop', w.dataDirectory, { target, window, at, depth: AFTER_CHECK_DEPTH, retained });
  assert.equal(child.code, 0, child.stderr);
  return { w, outcome: child.result };
}

// The command: a new Listing published through every stage, its restarts and its stops.

const NEW_LISTING_VALIDITY_MS = 30 * 24 * 3600_000;
const ONE_OF_EACH = Object.freeze({ presentation: 1, listing: 1, creates: 1, confirms: 1, broadcasts: 1 });
// The node request after the CREATE's transaction signature at which the client has written its signed record and not yet
// its confirmation's started record.
const SIGNED_ONLY_REQUEST = 4;
// The node request after the node answered the CREATE's confirmation at which the client has written its confirm-acknowledged
// record and nothing of the broadcast.
const CONFIRMED_ONLY_REQUEST = 1;
// A valid node confirmation of `transaction` that differs from the scripted node's own (`data` replaces its members), so a test
// can tell which answer a broadcast carried.
const freshConfirmation = (transaction, data = {}) => ok({ data: { valid: true, reference_block: 2, message: 'TEST-fresh-confirmation', gas_operation: null, transaction, ...data },
  signature: { type: 'ed25519', data: `0x${'7'.repeat(128)}` }, rpc_public_key: { type: 'ed25519', data: `0x${'6'.repeat(64)}` } });
/** Makes `w`'s node answer each confirmation with `answer(transaction)` and records what it answered and what each broadcast carried. */
function answerConfirmations(w, answer) {
  const seen = { answered: [], carried: [] };
  w.node.reply = (row) => {
    const call = row.body?.params[0];
    if (call?.extra === 'broadcastTx') seen.carried.push(structuredClone(call.data));
    if (call?.extra !== 'confirmTx') return undefined;
    const answered = answer(call.data);
    seen.answered.push(answered);
    return jsonResponse(answered);
  };
  return seen;
}
const report = (logicalAddress, version = 1) => `listing: ${logicalAddress}\nversion: ${version}\n`;

/** Runs the dispatcher in this process: `{ status, stdout, stderr }`. */
async function dispatch(argv, options = {}) {
  const stdout = sink(), stderr = sink();
  const status = await main(argv, { stdout, stderr, identity: fixtureIdentity, ...options });
  return { status, stdout: stdout.text, stderr: stderr.text };
}
// What the command prints for a Listing that was not sent and that no later run sends.
const NOT_SENT = 'This Listing was not sent, and no later run sends it. Set a new listingId in seller.json, then run the command again.\n';
const NOT_SENT_HELD = 'This Listing was not sent, and no later run sends it. The wallet stays held by the unsent write; a new listingId cannot be published while it holds the wallet.\n';
const NOT_SENT_UNKNOWN = 'This Listing was not sent, and no later run sends it. Whether a retained write still holds the wallet could not be read; run dacs-seller status before publishing a new listingId.\n';
/** Runs `w`'s command: `{ stdout, error }`. */
async function runCommand(w, options) {
  const stdout = sink();
  try { await w.run({ ...options, stdout }); return { stdout: stdout.text, error: null }; } catch (error) { return { stdout: stdout.text, error }; }
}
/** The logical address of the Listing `w`'s stored draft and Listing signature make. */
async function storedLogicalAddress(w) {
  const stages = await storedStages(w);
  return logicalListingAddress(attachListingSignature(stages[2].draft, stages[3].signature.value));
}
/** The Listing CREATE history of `w`'s stored stage 4, read through freshly opened effects. */
async function createHistory(w) {
  const logicalAddress = await storedLogicalAddress(w);
  const opened = await openedPublication(w);
  try { return await opened.effects.readCreateHistory(logicalAddress); } finally { await opened.close(); }
}
/** The states of a CREATE history's records, in commit order. */
const statesOf = (history) => history.records.map((record) => record.state);
/** Each record file of the kit's effect history and every stage file, with its bytes, for comparing what a run kept. */
const retainedEvidence = (w) => directorySnapshot(w.dataDirectory).filter(([name]) => name.startsWith('listing') || name.startsWith('effects'));

/** Runs the command child: resolves `{ code, signal, stderr, result }`, `result` being its RESULT line, or null. */
function runCommandChild(mode, dataDirectory, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [commandChild, mode, dataDirectory, JSON.stringify(options)], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`the command child did not finish\n${stderr}`)); }, CHILD_TIMEOUT_MS);
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      const line = stdout.split('\n').find((text) => text.startsWith('RESULT '));
      resolve({ code, signal, stderr, result: line === undefined ? null : JSON.parse(line.slice('RESULT '.length)) });
    });
  });
}
/** A new world whose command child was killed at `at` (with the child's other `options`), and the world of its restart. */
async function killedAt(t, at, options = {}) {
  const first = await commandWorld(t);
  const killed = await runCommandChild('kill', first.dataDirectory, { at, ...options });
  assert.equal(killed.signal, 'SIGKILL', `the child died at ${at}: ${killed.stderr}`);
  return commandWorld(t, { dataDirectory: first.dataDirectory });
}
/** The confirmations and broadcasts the node received before this world's run, from the chain an earlier process left. */
const chainSends = (w) => {
  if (!existsSync(chainFile(w.dataDirectory))) return { confirms: 0, broadcasts: 0 };
  const chain = JSON.parse(readFileSync(chainFile(w.dataDirectory), 'utf8'));
  return { confirms: chain.confirms.length, broadcasts: chain.broadcasts.length };
};

/**
 * Records each attempt to open a packaged evidence file (under `vectors/testnet-records/`) until the test ends, and answers
 * it as a missing file; the loader opens them through node:fs/promises.
 */
function missingEvidenceOpens(t) {
  const opened = [], original = fsp.open;
  fsp.open = async (path, ...rest) => {
    if (!String(path).includes('testnet-records')) return original(path, ...rest);
    opened.push(String(path));
    throw Object.assign(new Error(`TEST ${path} is missing`), { code: 'ENOENT' });
  };
  syncBuiltinESMExports();
  t.after(() => { fsp.open = original; syncBuiltinESMExports(); });
  return opened;
}


const { listingTermsFromConfig } = await import('../src/cli/config.mjs');
const { MAX_STORAGE_ARTIFACT_BYTES } = await import('../src/dacs/wallet-transactions.mjs');

/**
 * A world whose seller.json gives a Listing of `signedBytes` bytes once signed, over one storage CREATE's limit, with stages 1 to
 * `last` of its attempt stored: the intent, the presentation, the draft and the Listing signature the seller's key made.
 */
async function storedOversizedAttempt(t, signedBytes, last) {
  const w = await commandWorld(t, { listing: { category: 'test.a' } }), { listing } = w.config;
  const draftOf = ({ terms, listingVersion, notBefore, notAfter }, identityBundle) => buildListingDraft({ ...terms, category: 'test.a', identityBundle, listingVersion, notBefore, notAfter });
  const now = Date.now(), { bundle } = buildUnsignedIdentityBundle({ address: w.address, presentedAt: now });
  const smallest = draftOf({ terms: listingTermsFromConfig(w.config, w.claim, 1), listingVersion: 1, notBefore: now, notAfter: now }, identityBundleAtSignedSize(bundle));
  listing.category = `test.${'a'.repeat(signedBytes - await signedListingBytes(smallest) + 1)}`;
  writeConfig(w.dataDirectory, w.config);
  const intent = await storeIntent(w);
  if (last === 1) return w;
  let key;
  const opened = await openedPublication(w, { openKey: async (input) => { key = await openSellerKey(input); return key; } });
  try {
    const presentation = await opened.effects.signPresentation(intent);
    const draft = draftOf(intent, attachIdentityPresentation({ bundle: intent.unsignedIdentityBundle, bundleHash: intent.bundleHash }, presentation));
    draft.offering.category = listing.category;
    if (last >= 3) await publishListingStage(w.dataDirectory, LISTING_ID, 3, { draft });
    if (last >= 4) {
      const value = Buffer.from(await key.sign(Buffer.from(`dacs-listing:v1:${contentHash(draft)}`))).toString('base64url');
      await publishListingStage(w.dataDirectory, LISTING_ID, 4, { signature: { algorithm: 'ed25519', signer: w.claim, value } });
    }
  } finally { await opened.close(); }
  return w;
}


for (const [label, signedBytes, last] of [['an intent', MAX_STORAGE_ARTIFACT_BYTES + 1, 1], ['a signed presentation', MAX_STORAGE_ARTIFACT_BYTES + 1, 2], ['a draft', MAX_STORAGE_ARTIFACT_BYTES + 1, 3],
  ['a signed Listing', MAX_STORAGE_ARTIFACT_BYTES + 1, 4], ['a signed Listing that no reader accepts', MAX_STORAGE_ARTIFACT_BYTES + 1000, 4]]) {
  test(`a restart with ${label} stored that is too large for one storage CREATE signs, stores, asks and sends nothing, says to use a new listingId, and publishes a shorter Listing under one`, async (t) => {
    const w = await storedOversizedAttempt(t, signedBytes, last), made = effectsOf(w);
    assert.deepEqual((await storedStages(w)).map(({ stage }) => stage), [1, 2, 3, 4].slice(0, last));
    const publish = async () => {
      const stdout = sink(), stderr = sink();
      const status = await main(['listing', 'publish', '--data-dir', w.dataDirectory], { stdout, stderr, identity: fixtureIdentity,
        commands: { 'listing publish': { run: (input) => w.run({ stdout: input.stdout }), effect: true } } });
      return { status, stdout: stdout.text, report: stderr.text === '' ? null : JSON.parse(stderr.text) };
    };
    const refused = { status: 1, stdout: `This stored Listing is ${signedBytes} bytes with its signature, over the 16384 bytes one storage CREATE carries. `
      + (last === 4 ? 'Its signature is saved locally. This run will not sign it or send a storage CREATE again. ' : 'It was not sent, and no later run signs or sends it. ')
      + 'Shorten its text and set a new listingId in seller.json, then run the command again.\n',
    report: { code: 'listing_too_large', hint: 'publish-with-new-listing-id', unsignedBytes: signedBytes - 225, signedBytes, limitBytes: MAX_STORAGE_ARTIFACT_BYTES } };
    const kept = directorySnapshot(w.dataDirectory);
    assert.deepEqual([await publish(), await publish()], [refused, refused]);
    assert.deepEqual(directorySnapshot(w.dataDirectory), kept);
    assert.deepEqual([effectsOf(w), w.asked, w.scans], [made, [], []]);

    const shorter = { ...w.config, listing: { ...w.config.listing, category: 'test.a' } };
    writeConfig(w.dataDirectory, shorter);
    assert.deepEqual(await publish(), refused, 'a shorter text does not continue the stored attempt');
    assert.deepEqual([effectsOf(w), w.asked, w.scans], [made, [], []]);

    writeConfig(w.dataDirectory, { ...shorter, listing: { ...shorter.listing, listingId: 'TEST-shorter' } });
    const { status, stdout } = await publish();
    assert.equal(status, 0);
    assert.equal(stdout, report(listingAddress(w.claim, 'TEST-shorter', 1)));
    assert.deepEqual(effectsOf(w), { presentation: made.presentation + 1, listing: made.listing + 1, creates: 1, confirms: 1, broadcasts: 1 });
  });
}

test('seller startup requires proof of exit for every journal holder and leaves reclamation to the journal', async (t) => {
  const { openDurableWalletJournal } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');
  const { spawnJournalChild } = await import('../../dacs-client/test/helpers/journal-child-process.mjs');
  const { checkSellerStart } = await import('../src/dacs/seller-start.mjs');
  const { dataDirectory } = await commandWorld(t);
  const check = () => checkSellerStart(dataDirectory);
  const refused = () => assert.throws(check, { code: 'previous_purchase_open' });
  for (const name of ['node2-transport.sqlite', 'seller-artifacts.sqlite']) {
    const path = join(dataDirectory, name);
    const journal = openDurableWalletJournal({ path, mode: 'create' });
    t.after(() => journal.close());
    const child = await spawnJournalChild(t, { path });
    const lane = ['TEST', 'listing'].join('/');
    child.request('hold', { key: lane });
    await child.event('locked');
    const [live] = journal.inspectLocks();
    assert.equal(live.instance, child.instance);
    assert.equal(live.pid, child.pid);
    assert.equal(live.holder, 'live');
    refused();
    child.kill();
    assert.equal(await child.exited, 'SIGKILL');
    const exited = { ...live, holder: 'exited' };
    assert.deepEqual(journal.inspectLocks(), [exited]);
    await journal.withWalletLock(lane + '/other', refused);
    const db = new (process.getBuiltinModule('node:sqlite').DatabaseSync)(path);
    try {
      const set = db.prepare('UPDATE locks SET instance = ?, pid = ?, acquired_at = ?');
      const otherNamespace = live.instance.replace(/:(\d+)\./, (_, ns) => ':' + (BigInt(ns) + 1n) + '.');
      for (const [instance, pid, at] of [
        [live.instance, live.pid + 1, live.acquiredAt],
        [otherNamespace, live.pid, live.acquiredAt],
        [live.instance, live.pid, new Date(Date.now() + 86_400_000).toISOString()],
      ]) {
        set.run(instance, pid, at);
        refused();
      }
      set.run(live.instance, live.pid, live.acquiredAt);
    } finally { db.close(); }
    const lease = join(dataDirectory, 'holders', child.instance.split(':')[2] + '.sqlite');
    await fsp.rename(lease, lease + '.away');
    refused();
    await fsp.rename(lease + '.away', lease);
    assert.doesNotThrow(check);
    assert.deepEqual(journal.inspectLocks(), [exited]);
    await journal.withWalletLock(lane, () => assert.ok(journal.inspectLocks()[0].fence > live.fence));
    assert.deepEqual(journal.inspectLocks(), []);
  }
});

test('the command publishes a Listing whose identity has no session nonce, with a presentation that verifies for the seller', async (t) => {
  const w = await commandWorld(t);
  await w.run();
  const { listing } = (await storedStages(w)).at(-1), { presentation, ...unsigned } = listing.seller.identity;
  const sent = JSON.stringify(w.node.broadcasts);
  assert.ok(sent.includes(listing.signature.value), 'the node was sent this Listing');
  assert.equal(sent.includes('sessionNonce'), false, 'the Listing the node was sent has no session nonce');
  assert.deepEqual(Object.keys(unsigned).sort(), ['bundleVersion', 'claims', 'presentedAt', 'presentedBy']);
  assert.equal(verifyComponent({ signedBytes: signedBytes('dacs-bundle-presentation:v1:', sha256Hex(canonicalize(unsigned))),
    signature: { algorithm: 'ed25519', signer: w.claim, value: presentation.signatures[0].signature } }), true);
});

test('an unfinished attempt whose identity has a session nonce is kept and refused after each of its four stages, with nothing signed, asked, sent or written', async (t) => {
  const { address, claim, privateKey } = await fixtureIdentity.deriveWalletIdentity(await fixtureIdentity.generateWalletMnemonic());
  const key = privateKeyFromSeed(privateKey.slice(0, 32)), signer = { address, claim, signBytes: (bytes) => Buffer.from(ed25519Sign(bytes, key)) };
  for (let last = 1; last <= 4; last += 1) {
    const w = await commandWorld(t), presentedAt = Date.now(), notBefore = presentedAt - 60_000;
    const built = signedListing(w.config, { signer, presentedAt, notBefore, notAfter: notBefore + NEW_LISTING_VALIDITY_MS, sessionNonce: 'ab'.repeat(32) });
    const stages = [built.intent, { presentationSignature: built.presentationSignature }, { draft: built.draft }, { signature: built.signature }];
    for (const [index, fields] of stages.slice(0, last).entries()) await publishListingStage(w.dataDirectory, LISTING_ID, index + 1, fields);
    const before = directorySnapshot(w.dataDirectory), signed = effectsOf(w), { stdout, error } = await runCommand(w);
    assert.deepEqual({ code: error?.code, message: error?.message, stdout },
      { code: 'listing_identity_session_nonce', message: 'A Listing\'s identity must not carry a session nonce.', stdout: '' }, `stage ${last}`);
    assert.deepEqual(effectsOf(w), signed, `stage ${last}: nothing signed or sent`);
    assert.deepEqual(w.asked, [], `stage ${last}: the operator was not asked`);
    assert.deepEqual(directorySnapshot(w.dataDirectory), before, `stage ${last}: the attempt is kept unchanged`);
  }
});

test('a seller with credentialAges all set to 30 publishes and reports 30 days without the default line while stating the Listing asks for no credential', async (t) => {
  const w = await commandWorld(t);
  writeConfig(w.dataDirectory, { ...w.config, credentialAges: { all: 30 } });
  const stdout = await w.run();
  const published = (await storedStages(w))[4];
  assert.deepEqual(published.listing.buyerRequirement.required, []);
  const expected = `listing: ${published.logicalAddress}\nversion: 1\n`;
  assert.equal(stdout, expected);
});
