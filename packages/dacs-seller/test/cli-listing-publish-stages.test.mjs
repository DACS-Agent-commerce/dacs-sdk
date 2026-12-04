// `dacs-seller listing publish` publishing a new Listing through its stages and resuming it, and the effects it opens for one
// publication (the seller key, the exact approval, the wallet-session port, the host stages and the Listing publisher), through
// the real command, key, approval, publisher, port and stages over the client's scripted TP-1 node, which confirms, applies and
// serves what it is sent. The world that builds the client wallet is imported first: it installs the client's purchase-hold hook
// before any client module links, and the wallet loads the chain SDK before anything else in this process does.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chainFile, commandWorld, fixtureIdentity, openedPublication, stopCallKind, storeDraft, storeIntent } from './helpers/listing-publish-command-world.mjs';

const { canonicalize, sha256Hex } = await import('@kynesyslabs/dacs');
const { LISTING_ID, RPC_URL, directorySnapshot, sink } = await import('./helpers/listing-publish-world.mjs');
const { seller } = await import('./helpers/protocol-fixture.mjs');
const { readListingPublication } = await import('../src/cli/listing-publication-record.mjs');
const { runListingPublish } = await import('../src/cli/listing-publish.mjs');
const { main } = await import('../src/cli/main.mjs');
const { attachIdentityPresentation, attachListingSignature, logicalListingAddress } = await import('../src/dacs/listing.mjs');
const { createEffectHistory } = await import('../src/dacs/effect-history.mjs');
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

test('for each canonical base64url text, 0x hex text and byte signer answer, the real Listing publisher writes stage 4 with publishListingStage, reloads its signature, publishes exactly one authenticated finalized Listing whose signature verifies for the seller and makes exactly one CREATE; a rerun returns the stored value with zero new Listing signatures or CREATEs; an answer that verifies in no form sends no CREATE', async (t) => {
  const forms = { base64url: (bytes) => Buffer.from(bytes).toString('base64url'), hex: (bytes) => `0x${Buffer.from(bytes).toString('hex')}`, bytes: (bytes) => bytes,
    unverifiable: () => Buffer.alloc(64, 7).toString('base64url') };
  for (const [label, form] of Object.entries(forms)) {
    const w = await commandWorld(t);
    await storeIntent(w);
    const openKey = async (input) => {
      const key = await openSellerKey(input);
      return { ...key, sign: (bytes) => (Buffer.from(bytes).toString('latin1').startsWith('dacs-listing:v1:') ? form(key.sign(bytes)) : key.sign(bytes)) };
    };
    const opened = await openedPublication(w, { openKey });
    try {
      await opened.effects.signPresentation(opened.intent);
      const draft = await storeDraft(w);
      if (label === 'unverifiable') {
        await assert.rejects(opened.effects.publisher(draft));
        assert.equal(existsSync(stagePath(w.dataDirectory, '4-listing-signature.json')), false, 'no stage 4 holds it');
        assert.deepEqual({ creates: w.signatures.length, confirms: w.node.confirms.length }, { creates: 0, confirms: 0 });
        continue;
      }
      w.answer = false;
      await assert.rejects(opened.effects.publisher(draft), undefined, `${label}: the declined CREATE`);
      const [, , , stage4] = await storedStages(w);
      assert.match(stage4.signature.value, /^[A-Za-z0-9_-]{86}$/, label);
      assert.equal(stage4.signature.signer, w.claim, label);
      w.answer = true;
      const published = await opened.effects.publisher(draft);
      assert.equal(published.listing.signature.value, stage4.signature.value, `${label}: the stored signature was reused`);
      assert.deepEqual({ listing: w.keySignatures.listing, creates: w.signatures.length, broadcasts: w.node.broadcasts.length }, { listing: 1, creates: 1, broadcasts: 1 }, label);
      assert.equal(published.readback.receipt.state, 'finalized', label);
    } finally { await opened.close(); }
  }
});

test('a failed stage-file write after a component signer answers exposes no signature to the next stage, and the rerun signs the stored bytes once under a fresh pass', async (t) => {
  for (const name of ['2-presentation.json', '4-listing-signature.json']) {
    const w = await commandWorld(t);
    await storeIntent(w);
    const link = fsp.link;
    fsp.link = async (existing, newPath) => { if (String(newPath).endsWith(name)) throw Object.assign(new Error('TEST link failed'), { code: 'EIO' }); return link(existing, newPath); };
    syncBuiltinESMExports();
    const failing = await openedPublication(w);
    try {
      await assert.rejects(publishThrough(w, failing), { code: 'listing_durability_failed' }, name);
    } finally {
      fsp.link = link;
      syncBuiltinESMExports();
      await failing.close();
    }
    assert.equal(existsSync(stagePath(w.dataDirectory, name)), false, name);
    const kind = name.startsWith('2') ? 'presentation' : 'listing';
    assert.equal(w.keySignatures[kind], 1, `${name}: signed once`);
    assert.deepEqual({ creates: w.signatures.length, confirms: w.node.confirms.length }, { creates: 0, confirms: 0 }, `${name}: nothing was sent`);
    const rerun = await openedPublication(w);
    try { await publishThrough(w, rerun); } finally { await rerun.close(); }
    assert.equal(w.keySignatures[kind], 2, `${name}: the rerun signed the stored bytes once more`);
    assert.deepEqual({ creates: w.signatures.length, broadcasts: w.node.broadcasts.length }, { creates: 1, broadcasts: 1 }, name);
  }
});

test('a process killed after a component signer answers and before its stage file is linked leaves no stage and sends nothing, and the restart signs the stored bytes once and publishes once', async (t) => {
  for (const stage of ['2-presentation.json', '4-listing-signature.json']) {
    const first = await commandWorld(t);
    await storeIntent(first);
    const killed = await runEffectsChild('kill', first.dataDirectory, { stage });
    assert.equal(killed.signal, 'SIGKILL', `${stage}: ${killed.stderr}`);
    assert.equal(existsSync(stagePath(first.dataDirectory, stage)), false, stage);
    const w = await commandWorld(t, { dataDirectory: first.dataDirectory });
    assert.deepEqual({ confirms: w.node.confirms.length, broadcasts: w.node.broadcasts.length }, { confirms: 0, broadcasts: 0 }, `${stage}: the killed process sent nothing`);
    const opened = await openedPublication(w);
    try { await publishThrough(w, opened); } finally { await opened.close(); }
    const kind = stage.startsWith('2') ? 'presentation' : 'listing';
    assert.equal(w.keySignatures[kind], 1, `${stage}: the restart signed once`);
    assert.deepEqual({ creates: w.signatures.length, broadcasts: w.node.broadcasts.length }, { creates: 1, broadcasts: 1 }, stage);
  }
});

test('a failure while the publication\'s effects open, after the key, approval, port and stages are open, closes the key once and signs and sends nothing, and the next opening publishes', async (t) => {
  const w = await commandWorld(t);
  await storeIntent(w);
  let closes = 0;
  const openKey = async (input) => {
    const key = await openSellerKey(input);
    return { ...key, close: () => { closes += 1; return key.close(); } };
  };
  // The wallet session refuses a missing state lock inside the stages' finalize, after the port and stages are open.
  await assert.rejects(openedPublication(w, { openKey, stateLock: null }), { code: 'state_ownership_required' });
  assert.equal(closes, 1, 'the key closed once');
  assert.deepEqual(effectsOf(w), NOTHING);
  const opened = await openedPublication(w);
  try { await publishThrough(w, opened); } finally { await opened.close(); }
  assert.deepEqual({ creates: w.signatures.length, broadcasts: w.node.broadcasts.length }, { creates: 1, broadcasts: 1 });
});

test('openListingPublication passes one injected now function to the wallet session clock, the exact approver and stages.finalize: with a fixed clock the approval ledger lines carry that clock\'s value; omitting now uses Date.now; a non-function now refuses listing_input_invalid with zero key, port or stage opens', async (t) => {
  const w = await commandWorld(t);
  await storeIntent(w);
  const before = directorySnapshot(w.dataDirectory);
  await assert.rejects(openedPublication(w, { now: 'TEST-clock' }), { code: 'listing_input_invalid' });
  assert.deepEqual(directorySnapshot(w.dataDirectory), before, 'nothing was opened');
  // Ahead of the wall clock, so the deployment evidence observed now is never in this clock's future.
  const fixed = Date.now() + 60_000;
  const opened = await openedPublication(w, { now: () => fixed });
  try { await publishThrough(w, opened); } finally { await opened.close(); }
  const lines = approvalLines(w);
  assert.ok(lines.length > 0);
  assert.deepEqual([...new Set(lines.map((line) => line.recordedAt))], [fixed]);
  const later = await commandWorld(t);
  await storeIntent(later);
  const start = Date.now();
  const defaulted = await openedPublication(later);
  try { await publishThrough(later, defaulted); } finally { await defaulted.close(); }
  assert.ok(approvalLines(later).every((line) => line.recordedAt >= start && line.recordedAt <= Date.now()), 'the default clock is Date.now');
});

test('a direct import of authenticatedListingReceipt accepts a finalized established receipt only when its logical address, writer, content hash, seller signature and fresh verification all agree; mutating each condition makes it refuse', async (t) => {
  const w = await commandWorld(t);
  await storeIntent(w);
  const opened = await openedPublication(w);
  let published;
  try { published = await publishThrough(w, opened); } finally { await opened.close(); }
  const { listing, readback: { reference, signedProjection } } = published;
  const logicalAddress = logicalListingAddress(listing);
  const reader = createPassiveListingReader({ endpoint: RPC_URL, fetchImpl: w.node.fetch });
  t.after(() => reader.close());
  const { receipt } = await reader.readPublishedListing({ logicalAddress, writer: w.claim, signedProjection, nativeAddress: reference.nativeAddress });
  const verified = [];
  const anchor = (answer = 'valid') => ({ verifyReceipt: async (input) => { verified.push(input.fresh); return answer; } });
  const check = (changes = {}) => authenticatedListingReceipt({ anchor: anchor(changes.answer), logicalAddress: changes.logicalAddress ?? logicalAddress,
    listing: changes.listing ?? listing, result: { receipt: { ...receipt, ...changes.receipt }, signedProjection } });
  assert.equal(await check(), true);
  assert.deepEqual(verified, [true], 'the verification is fresh');
  const unsigned = structuredClone(listing);
  unsigned.signature.value = `${unsigned.signature.value.startsWith('A') ? 'B' : 'A'}${unsigned.signature.value.slice(1)}`;
  for (const [label, changes] of Object.entries({ state: { receipt: { state: 'included' } }, disposition: { receipt: { observationDisposition: 'pending' } },
    address: { logicalAddress: `${logicalAddress}0` }, writer: { receipt: { writer: seller.claim } }, hash: { receipt: { contentHash: 'f'.repeat(64) } },
    signature: { listing: unsigned }, verification: { answer: 'invalid' } })) {
    assert.equal(await check(changes), false, label);
  }
});

/**
 * Publishes a new Listing with a stop check that never stops and returns, for the presentation, Listing and CREATE signatures,
 * the number of the last stop check call (an approval hold's synchronous reads not counted) before each.
 */
async function stopCheckNumbers(t) {
  const calls = [], numbers = {};
  const mark = (name) => { numbers[name] ??= calls.findLastIndex((kind) => kind !== 'hold') + 1; };
  const w = await commandWorld(t, { onKeySign: (kind) => { if (kind !== 'other') mark(kind); } });
  w.onTransactionSigned = () => mark('create');
  await storeIntent(w);
  const opened = await openedPublication(w, { isStopped: () => { calls.push(stopCallKind(new Error().stack)); return false; } });
  try { await publishThrough(w, opened); } finally { await opened.close(); }
  return numbers;
}

/** The stop child's outcome over a new world with its intent stored, when its `at`-th stop check stops in `window` before `target`. */
async function stoppedAt(t, target, window, at) {
  const w = await commandWorld(t);
  await storeIntent(w);
  const child = await runEffectsChild('stop', w.dataDirectory, { target, window, at, depth: AFTER_CHECK_DEPTH });
  assert.equal(child.code, 0, child.stderr);
  return child.result;
}

test('a stop while the final stop check is pending, and a stop after it resolved false and before the continuation, each refuse before the presentation, Listing and CREATE signatures with zero new inner signer calls: for the two component signatures the first carries the local hook\'s own reason host-closed after the awaited check and the second seller_stopped{listing-command-stopped} from the pass\'s currentAuthorization with no host-closed reason, and the CREATE\'s refusal reaches the publisher\'s caller as the core\'s failed publication caused by the effect gate\'s refusal; with no command stop the stop check\'s failure, timeout and non-boolean answers keep their own codes through the composed stop check', async (t) => {
  const numbers = await stopCheckNumbers(t);
  const signed = { presentation: (o) => o.keySignatures.presentation, listing: (o) => o.keySignatures.listing, create: (o) => o.transactions };
  for (const target of ['presentation', 'listing', 'create']) {
    const pending = await stoppedAt(t, target, 'pending', numbers[target]);
    const after = await stoppedAt(t, target, 'after', numbers[target]);
    assert.equal(signed[target](pending), 0, `${target} pending: no signature`);
    assert.equal(signed[target](after), 0, `${target} after: no signature`);
    if (target === 'create') {
      for (const outcome of [pending, after]) assert.ok(outcome.causes.some((cause) => cause.includes('the effect gate refused; nothing was signed or sent')), JSON.stringify(outcome));
      continue;
    }
    assert.deepEqual({ code: pending.code, reason: pending.reason }, { code: 'seller_stopped', reason: 'host-closed' }, `${target} pending: ${JSON.stringify(pending)}`);
    assert.deepEqual({ code: after.code, detail: after.detail, reason: after.reason }, { code: 'seller_stopped', detail: 'listing-command-stopped', reason: null }, `${target} after: ${JSON.stringify(after)}`);
  }
  const w = await commandWorld(t);
  await storeIntent(w);
  const failing = () => { throw new Error('TEST the stop check failed'); };
  const rejecting = async () => { throw new Error('TEST the stop check failed'); };
  for (const [answer, code] of [[failing, 'stop_check_failed'], [rejecting, 'stop_check_failed'], [() => 'TEST-yes', 'stop_check_invalid']]) {
    const opened = await openedPublication(w, { isStopped: answer });
    try { await assert.rejects(opened.effects.signPresentation(opened.intent), { code }); } finally { await opened.close(); }
  }
  // A stop check that never answers: the boundary's own deadline passes on mocked timers.
  let reached;
  const asked = new Promise((resolve) => { reached = resolve; });
  const opened = await openedPublication(w, { isStopped: () => { reached(); return new Promise(() => {}); } });
  try {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const signing = opened.effects.signPresentation(opened.intent);
    await asked;
    t.mock.timers.tick(STOP_CHECK_DEADLINE_MS);
    await assert.rejects(signing, { code: 'stop_check_timeout' });
  } finally {
    t.mock.timers.reset();
    await opened.close();
  }
  assert.deepEqual(effectsOf(w), NOTHING);
});

// The command: a new Listing published through every stage, its restarts and its stops.

const NEW_LISTING_VALIDITY_MS = 30 * 24 * 3600_000;
const ONE_OF_EACH = Object.freeze({ presentation: 1, listing: 1, creates: 1, confirms: 1, broadcasts: 1 });
// The node request after the CREATE's transaction signature at which the client has written its signed record and not yet
// its confirmation's started record.
const SIGNED_ONLY_REQUEST = 4;
const report = (logicalAddress, version = 1) => `listing: ${logicalAddress}\nversion: ${version}\n`;

/** Runs the dispatcher in this process: `{ status, stdout, stderr }`. */
async function dispatch(argv, options = {}) {
  const stdout = sink(), stderr = sink();
  const status = await main(argv, { stdout, stderr, identity: fixtureIdentity, ...options });
  return { status, stdout: stdout.text, stderr: stderr.text };
}
/** Runs `w`'s command: `{ stdout, error }`. */
async function runCommand(w, options) {
  try { return { stdout: await w.run(options), error: null }; } catch (error) { return { stdout: '', error }; }
}
/** The Listing CREATE history of `w`'s stored stage 4, read through freshly opened effects. */
async function createHistory(w) {
  const stages = await storedStages(w);
  const listing = attachListingSignature(stages[2].draft, stages[3].signature.value);
  const opened = await openedPublication(w);
  try { return await opened.effects.readCreateHistory(logicalListingAddress(listing)); } finally { await opened.close(); }
}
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

test('listing publish opens and closes the seller key and complete port and stages, uses the injected complete scanner for the empty bounded owner scan and publisher scan, and publishes the paid version 1 with a 30-day validity through the real publisher and pinned signed DEM rail, and reports published only after authenticated finalized readback', async (t) => {
  const w = await commandWorld(t);
  let stage5BeforeReadback = null;
  w.node.reply = (row) => { if (row.body?.params[0].message === 'searchStoragePrograms') stage5BeforeReadback ??= existsSync(stagePath(w.dataDirectory, '5-published.json')); };
  const stdout = await w.run();
  const [intent, , { draft }, , published] = await storedStages(w);
  assert.deepEqual((await storedStages(w)).map((stage) => stage.stage), [1, 2, 3, 4, 5]);
  assert.equal(stdout, report(published.logicalAddress));
  assert.deepEqual({ origin: published.origin, version: published.listingVersion, price: published.listing.pricing.price.currency, rail: published.listing.acceptedRails[0].railId },
    { origin: 'local-stages', version: 1, price: 'DEM', rail: 'demos-native:DEM' });
  assert.deepEqual({ lead: intent.presentedAt - intent.notBefore, validity: intent.notAfter - intent.notBefore }, { lead: 60_000, validity: NEW_LISTING_VALIDITY_MS });
  assert.deepEqual(draft.validity, { notBefore: intent.notBefore, notAfter: intent.notAfter });
  assert.equal(stage5BeforeReadback, false, 'the Listing was read back before stage 5 existed');
  assert.deepEqual(w.scans.map(({ owner }) => owner), [w.address, w.address], 'the command\'s history scan and the publisher\'s scan both used the injected scanner');
  assert.deepEqual(effectsOf(w), ONE_OF_EACH);
  assert.equal(w.asked.length, 1, 'the CREATE was approved once');
  assert.equal(w.asked[0].request.content.artifactKind, 'Listing');
  assert.equal(existsSync(join(w.dataDirectory, 'seller-state.lock')), false, 'the lock was released');
  // The key, port and stages closed: a repeat opens none of them, reads the Listing back and reports it again.
  assert.equal(await w.run(), stdout);
  assert.deepEqual(effectsOf(w), ONE_OF_EACH);
});

test('the real command\'s passive reader and port receive one sellerNodeConnection endpoint and the identical pinned fetch; a fixture fetch and injected complete history scanner succeed while globalThis.fetch is a throwing sentinel', async (t) => {
  const w = await commandWorld(t);
  const sentinel = t.mock.method(globalThis, 'fetch', () => { throw new Error('TEST the global fetch must not be used'); });
  const stdout = await w.run();
  assert.match(stdout, /^listing: .*\nversion: 1\n$/);
  assert.equal(sentinel.mock.callCount(), 0);
  assert.equal(w.scans.length, 2, 'both scans used the injected scanner');
  assert.ok(w.node.reads.includes('searchStoragePrograms'), 'the readback went through the pinned fetch');
});

test('listing publish with the real openSellerKey byte signer persists the intent before the presentation signature and the draft before the Listing signature, stores the unpadded base64url presentation signature, and a rerun reuses both byte for byte', async (t) => {
  const seen = [];
  const names = ['1-intent.json', '2-presentation.json', '3-draft.json', '4-listing-signature.json'];
  const files = (w) => names.filter((name) => existsSync(stagePath(w.dataDirectory, name)));
  let w = null;
  w = await commandWorld(t, { onKeySign: (kind) => { if (kind !== 'other') seen.push([kind, files(w)]); } });
  await w.run();
  assert.deepEqual(seen, [['presentation', ['1-intent.json']], ['listing', ['1-intent.json', '2-presentation.json', '3-draft.json']]]);
  const [, presentation] = await storedStages(w);
  assert.match(presentation.presentationSignature, /^[A-Za-z0-9_-]{86}$/);
  const stored = names.map((name) => readFileSync(stagePath(w.dataDirectory, name)));
  await w.run();
  assert.deepEqual(names.map((name) => readFileSync(stagePath(w.dataDirectory, name))), stored);
  assert.equal(seen.length, 2, 'the rerun signed nothing');
});

test('through the real issued port.runCreate and signRetainedInPass, stage 2 is durably stored before its presentation signature returns, and the kit effect history on seller-listing holds a signed record for listing-presentation-<bundleHash> whose bytes are the stored stage-2 signature', async (t) => {
  const w = await commandWorld(t);
  await w.run();
  const [intent, presentation] = await storedStages(w);
  const records = await createEffectHistory({ dataDirectory: w.dataDirectory }).read('seller-listing');
  const signed = records.filter((record) => record.state === 'signed');
  assert.deepEqual(signed.map((record) => record.operationId), [`listing-presentation-${intent.bundleHash}`]);
  assert.equal(Buffer.from(signed[0].bytes, 'base64').toString('utf8'), presentation.presentationSignature);
});

test('the published Listing\'s identity bundle is the stored stage-2 bundle byte for byte', async (t) => {
  const w = await commandWorld(t);
  await w.run();
  const [intent, presentation, { draft }, , published] = await storedStages(w);
  const bundle = attachIdentityPresentation({ bundle: intent.unsignedIdentityBundle, bundleHash: intent.bundleHash }, presentation.presentationSignature);
  assert.equal(canonicalize(published.listing.seller.identity), canonicalize(bundle));
  assert.equal(canonicalize(draft.seller.identity), canonicalize(bundle));
  assert.equal(published.listing.seller.publicEndpoint, w.config.publicOrigin, 'the endpoint is the config\'s publicOrigin verbatim');
});

test('the Listing CREATE approval binds the exact approval hash; any other answer signs nothing', async (t) => {
  const w = await commandWorld(t);
  for (const answer of ['yes', 1, 'TEST-hash', false]) {
    w.answer = answer === 'TEST-hash' ? undefined : answer;
    w.onAsk = answer === 'TEST-hash' ? (shown) => { w.answer = shown.approvalHash; } : null;
    const { error } = await runCommand(w);
    assert.ok(error !== null, `the answer ${String(answer)} published nothing`);
    assert.deepEqual({ creates: w.signatures.length, confirms: w.node.confirms.length }, { creates: 0, confirms: 0 }, String(answer));
  }
  w.answer = true;
  w.onAsk = null;
  await w.run();
  assert.equal(w.asked.length, 5);
  for (const { approvalHash, request } of w.asked) assert.equal(approvalHash, sha256Hex(JSON.stringify(request)));
  assert.deepEqual(effectsOf(w), ONE_OF_EACH);
});

test('with the guard admitted and a publication branch selected, the real dispatcher passes the evidence loader to the command, which reads the packaged rail files and refuses listing_evidence_unavailable with zero key and wallet openings; a node_build_* deployment refusal from the loader reports deployment_unqualified with that cause as its detail', async (t) => {
  const w = await commandWorld(t);
  await storeIntent(w);
  const opens = recordEvidenceOpens(t);
  const before = directorySnapshot(w.dataDirectory);
  const result = await dispatch(['listing', 'publish', '--data-dir', w.dataDirectory]);
  assert.deepEqual({ status: result.status, report: JSON.parse(result.stderr) }, { status: 1, report: { code: 'listing_evidence_unavailable' } });
  assert.ok(opens.some((path) => path.endsWith('testnet-records/rail-record.json')), 'the loader looked for the packaged rail record');
  assert.deepEqual(directorySnapshot(w.dataDirectory), before, 'no key, wallet journal, effect history or approval ledger was opened');
  const unqualified = Object.assign(new OperationError('deployment_unqualified', 'TEST the node build drifted', 'node_build_drift'), { cause: new Error('TEST drift') });
  const run = (input) => runListingPublish({ ...input, readPackagedListingEvidence: async () => { throw unqualified; } });
  const refused = await dispatch(['listing', 'publish', '--data-dir', w.dataDirectory], { commands: { 'listing publish': { run, effect: true } } });
  assert.deepEqual(JSON.parse(refused.stderr), { code: 'deployment_unqualified', detail: 'node_build_drift' });
  assert.deepEqual(directorySnapshot(w.dataDirectory), before, 'the refused deployment opened nothing');
});

test('a crash before the intent leaves nothing and signs nothing; a crash after it makes the rerun sign the stored presentation bytes once', async (t) => {
  const beforeIntent = await killedAt(t, 'scan');
  assert.equal(existsSync(join(beforeIntent.dataDirectory, 'listing')), false, 'the crash before the intent left no stage');
  assert.equal(existsSync(chainFile(beforeIntent.dataDirectory)), false, 'nothing reached the node');
  await beforeIntent.run();
  assert.deepEqual(effectsOf(beforeIntent), ONE_OF_EACH);

  const afterIntent = await killedAt(t, 'presentation');
  const [intent] = await storedStages(afterIntent);
  assert.deepEqual((await storedStages(afterIntent)).map((stage) => stage.stage), [1], 'the crash before the presentation signature kept only the intent');
  const storedIntent = readFileSync(stagePath(afterIntent.dataDirectory, '1-intent.json'));
  await afterIntent.run();
  assert.deepEqual(effectsOf(afterIntent), ONE_OF_EACH, 'the rerun signed the presentation once');
  assert.deepEqual(readFileSync(stagePath(afterIntent.dataDirectory, '1-intent.json')), storedIntent);
  const [, presentation] = await storedStages(afterIntent);
  assert.doesNotThrow(() => attachIdentityPresentation({ bundle: intent.unsignedIdentityBundle, bundleHash: intent.bundleHash }, presentation.presentationSignature),
    'the signature is over the stored presentation message');
});

test('a crash after the presentation signature is stored, with the clock moved forward and then backward before restart, keeps the stored times and makes one presentation signature in total', async (t) => {
  const first = await commandWorld(t);
  const killed = await runCommandChild('kill', first.dataDirectory, { at: 'listing' });
  assert.equal(killed.signal, 'SIGKILL', killed.stderr);
  const names = ['1-intent.json', '2-presentation.json', '3-draft.json'];
  const stored = names.map((name) => readFileSync(stagePath(first.dataDirectory, name)));
  assert.deepEqual((await storedStages(first)).map((stage) => stage.stage), [1, 2, 3], 'stages 1 to 3 were stored before the crash');
  const rerun = await commandWorld(t, { dataDirectory: first.dataDirectory });
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 7 * 24 * 3600_000 });
  t.mock.timers.setTime(Date.now() - 14 * 24 * 3600_000);
  try { await rerun.run(); } finally { t.mock.timers.reset(); }
  const [intent, , { draft }, , published] = await storedStages(rerun);
  assert.deepEqual(names.map((name) => readFileSync(stagePath(first.dataDirectory, name))), stored);
  assert.deepEqual(published.listing.validity, { notBefore: intent.notBefore, notAfter: intent.notAfter });
  assert.deepEqual(published.listing.validity, draft.validity);
  assert.equal(rerun.keySignatures.presentation, 0, 'one presentation signature in total: the killed run\'s');
});

test('a crash after the draft is stored, and one after the Listing signature is stored, each end with one Listing signature and one CREATE in total', async (t) => {
  const afterDraft = await killedAt(t, 'listing');
  await afterDraft.run();
  assert.deepEqual(effectsOf(afterDraft), { presentation: 0, listing: 1, creates: 1, confirms: 1, broadcasts: 1 });

  const afterSignature = await killedAt(t, 'approval');
  assert.deepEqual((await storedStages(afterSignature)).map((stage) => stage.stage), [1, 2, 3, 4]);
  assert.deepEqual(chainSends(afterSignature), { confirms: 0, broadcasts: 0 });
  await afterSignature.run();
  assert.deepEqual(effectsOf(afterSignature), { presentation: 0, listing: 0, creates: 1, confirms: 1, broadcasts: 1 }, 'the stored Listing signature was reused');
});

test('a crash after the signed CREATE is persisted and before dispatch intent transmits the retained bytes once on rerun, without calling the publisher', async (t) => {
  const w = await killedAt(t, 'signed-create', { requests: SIGNED_ONLY_REQUEST });
  const history = await createHistory(w);
  assert.deepEqual(history.records.map((record) => record.state), ['signed'], 'only the signed CREATE was retained');
  const before = chainSends(w);
  await w.run();
  assert.deepEqual(effectsOf(w), { presentation: 0, listing: 0, creates: 0, confirms: before.confirms + 1, broadcasts: before.broadcasts + 1 });
  assert.equal(w.scans.length, 0, 'the publisher, which scans first, was not called');
  assert.equal(w.node.broadcasts.at(-1).hash, history.signed.tx.hash, 'the retained bytes were sent');
  assert.equal((await storedStages(w))[4].origin, 'local-stages');
});

test('a declined approval of the send of the retained CREATE refuses listing_publication_held and sends nothing, and the next approved run sends the retained bytes once', async (t) => {
  const w = await killedAt(t, 'signed-create', { requests: SIGNED_ONLY_REQUEST });
  const before = chainSends(w);
  w.answer = false;
  const { error } = await runCommand(w);
  assert.equal(error?.code, 'listing_publication_held', JSON.stringify({ code: error?.code, detail: error?.detail }));
  assert.equal(w.asked.length, 1, 'the operator was asked once');
  assert.deepEqual(effectsOf(w), { presentation: 0, listing: 0, creates: 0, ...before }, 'nothing was signed, confirmed or sent');
  assert.equal(existsSync(stagePath(w.dataDirectory, '5-published.json')), false);
  w.answer = true;
  await w.run();
  assert.deepEqual(effectsOf(w), { presentation: 0, listing: 0, creates: 0, confirms: before.confirms + 1, broadcasts: before.broadcasts + 1 });
});

test('a crash after dispatch intent reads back on rerun and never signs or builds a second CREATE', async (t) => {
  const w = await killedAt(t, 'broadcast-applied');
  const before = chainSends(w);
  const stdout = await w.run();
  assert.equal(stdout, report((await storedStages(w))[4].logicalAddress));
  assert.deepEqual(effectsOf(w), { presentation: 0, listing: 0, creates: 0, confirms: before.confirms, broadcasts: before.broadcasts });
});

test('an unknown outcome that readback cannot settle refuses listing_publication_unresolved and sends nothing', async (t) => {
  const w = await killedAt(t, 'broadcast-unapplied');
  const before = { ...chainSends(w), evidence: retainedEvidence(w) };
  for (let run = 0; run < 2; run += 1) {
    const { error } = await runCommand(w);
    assert.equal(error?.code, 'listing_publication_unresolved');
    assert.deepEqual(effectsOf(w), { presentation: 0, listing: 0, creates: 0, confirms: before.confirms, broadcasts: before.broadcasts });
    assert.equal(existsSync(stagePath(w.dataDirectory, '5-published.json')), false);
    assert.deepEqual(retainedEvidence(w), before.evidence, 'every stage file and kit record is kept');
  }
});

test('an explicit node rejection of the Listing CREATE broadcast, such as an expired reference block, is never reported published; the rerun reads back only, sends nothing and refuses listing_publication_unresolved{broadcast-not-accepted}', async (t) => {
  const w = await commandWorld(t);
  w.node.reply = (row) => (row.body?.params[0].extra === 'broadcastTx' ? Response.json({ result: 400, response: 'TEST the reference block expired' }) : undefined);
  const rejected = await runCommand(w);
  assert.ok(rejected.error !== null, 'the rejected CREATE is not reported published');
  w.node.reply = null;
  const history = await createHistory(w);
  assert.equal(history.submission, 'not-accepted', 'the answered broadcast is kept with an unknown submission');
  const sent = effectsOf(w), evidence = retainedEvidence(w);
  assert.deepEqual(sent, ONE_OF_EACH);
  for (let run = 0; run < 2; run += 1) {
    const { error } = await runCommand(w);
    assert.deepEqual({ code: error?.code, detail: error?.detail }, { code: 'listing_publication_unresolved', detail: 'broadcast-not-accepted' });
    assert.deepEqual(effectsOf(w), sent, 'the rerun signed and sent nothing');
    assert.deepEqual(retainedEvidence(w), evidence, 'every stage file and kit record is kept');
  }
});

test('on the whole readback-only run a not-found, malformed or mismatched answer from the production passive reader leaves the record unpublished, makes zero new signatures or sends and preserves retained Listing evidence', async (t) => {
  const w = await killedAt(t, 'broadcast-applied');
  const before = { ...chainSends(w), evidence: retainedEvidence(w) };
  const json = (body) => new Response(body, { headers: { 'content-type': 'application/json' } });
  const answers = {
    'not found': () => Response.json({ result: 400, response: 'error' }),
    malformed: () => json('{"result":200,"response":{'),
    mismatched: () => json(JSON.stringify({ result: 200, response: { ...w.node.applied.values().next().value, hash: 'f'.repeat(64), status: 'confirmed', blockNumber: 1 } })),
  };
  for (const [label, answer] of Object.entries(answers)) {
    w.node.reply = (row) => (row.body?.params[0].message === 'getTxByHash' ? answer() : undefined);
    const { error } = await runCommand(w);
    assert.equal(error?.code, 'listing_publication_unresolved', label);
    assert.deepEqual(effectsOf(w), { presentation: 0, listing: 0, creates: 0, confirms: before.confirms, broadcasts: before.broadcasts }, label);
    assert.deepEqual(retainedEvidence(w), before.evidence, label);
  }
  w.node.reply = null;
  await w.run();
  assert.equal((await storedStages(w)).length, 5, 'the authenticated answer publishes stage 5');
});

test('a receiver that accepts the CREATE and loses the answer leads to readback, stage 5 and no second CREATE', async (t) => {
  const w = await commandWorld(t);
  w.node.reply = (row) => {
    const call = row.body?.params[0];
    if (call?.extra !== 'broadcastTx') return undefined;
    const tx = call.data.response.data.transaction;
    w.node.applied.set(tx.hash, structuredClone(tx));
    w.node.nonce = tx.content.nonce;
    throw new Error('TEST the answer was lost');
  };
  const lost = await runCommand(w);
  assert.ok(lost.error !== null, 'the lost answer is not reported published');
  w.node.reply = null;
  const stdout = await w.run();
  assert.equal(stdout, report((await storedStages(w))[4].logicalAddress));
  assert.deepEqual(effectsOf(w), ONE_OF_EACH);
});

test('a crash after authenticated readback and before stage 5, and a failed stage-5 write, are completed on rerun with no signature and no CREATE', async (t) => {
  const crashed = await killedAt(t, 'stage5');
  const sent = chainSends(crashed);
  await crashed.run();
  assert.deepEqual(effectsOf(crashed), { presentation: 0, listing: 0, creates: 0, confirms: sent.confirms, broadcasts: sent.broadcasts });
  assert.equal((await storedStages(crashed))[4].origin, 'local-stages');

  const failed = await commandWorld(t);
  const link = fsp.link;
  fsp.link = async (existing, newPath) => { if (String(newPath).endsWith('5-published.json')) throw Object.assign(new Error('TEST link failed'), { code: 'EIO' }); return link(existing, newPath); };
  syncBuiltinESMExports();
  let refused;
  try { refused = await runCommand(failed); } finally { fsp.link = link; syncBuiltinESMExports(); }
  assert.equal(refused.error?.code, 'listing_durability_failed');
  assert.equal(existsSync(stagePath(failed.dataDirectory, '5-published.json')), false);
  await failed.run();
  assert.deepEqual(effectsOf(failed), ONE_OF_EACH, 'the rerun signed and sent nothing more');
});

test('a SIGINT at the Listing signature leaves its retained evidence and transmits nothing, and the rerun, which finds that operation suspended by the stop, signs and sends nothing and keeps every stage file; a SIGINT after the CREATE reached the node keeps that send as a possible dispatch, and the rerun only reads back and publishes; no stop deletes a stage file or lane record', async (t) => {
  const first = await commandWorld(t);
  const atSignature = await runCommandChild('signal', first.dataDirectory, { at: 'listing' });
  assert.equal(atSignature.code, 0, atSignature.stderr);
  assert.deepEqual({ code: atSignature.result.code, detail: atSignature.result.detail }, { code: 'seller_stopped', detail: 'listing-command-stopped' });
  assert.deepEqual({ transactions: atSignature.result.transactions, confirms: atSignature.result.confirms, broadcasts: atSignature.result.broadcasts }, { transactions: 0, confirms: 0, broadcasts: 0 });
  const kept = await commandWorld(t, { dataDirectory: first.dataDirectory });
  assert.deepEqual((await storedStages(kept)).map((stage) => stage.stage), [1, 2, 3, 4]);
  const stageFiles = () => directorySnapshot(kept.dataDirectory).filter(([name]) => name.startsWith('listing'));
  const stored = stageFiles();
  const suspended = await runCommand(kept);
  assert.equal(suspended.error?.code, 'seller_stopped');
  assert.deepEqual(effectsOf(kept), NOTHING, 'the suspended rerun signed and sent nothing');
  assert.deepEqual(stageFiles(), stored);

  const second = await commandWorld(t);
  const afterSend = await runCommandChild('signal', second.dataDirectory, { at: 'broadcast-applied' });
  assert.equal(afterSend.code, 0, afterSend.stderr);
  assert.equal(afterSend.result.broadcasts, 1);
  // The stopped command reports the stop, not a publication; the send stays a possible dispatch for the rerun.
  assert.deepEqual({ stdout: afterSend.result.stdout, code: afterSend.result.code }, { stdout: undefined, code: 'seller_stopped' }, JSON.stringify(afterSend.result));
  const after = await commandWorld(t, { dataDirectory: second.dataDirectory });
  const records = (await createHistory(after)).records.map((record) => record.state);
  assert.ok(records.includes('dispatch-started'), 'the send is kept as a possible dispatch');
  await after.run();
  assert.deepEqual(effectsOf(after), { presentation: 0, listing: 0, creates: 0, confirms: 1, broadcasts: 1 }, 'the rerun only read back');
});

test('SIGTERM stops the real listing publish command like SIGINT: at the Listing signature and at the CREATE approval it refuses seller_stopped and signs and sends no CREATE, and the command removes both signal listeners when it returns', async (t) => {
  for (const at of ['listing', 'approval']) {
    const w = await commandWorld(t);
    const stopped = await runCommandChild('signal', w.dataDirectory, { at, signal: 'SIGTERM' });
    assert.equal(stopped.code, 0, `the SIGTERM at ${at} did not end the process: ${stopped.stderr}`);
    assert.equal(stopped.result.code, 'seller_stopped', `${at}: ${JSON.stringify(stopped.result)}`);
    assert.deepEqual({ transactions: stopped.result.transactions, confirms: stopped.result.confirms, broadcasts: stopped.result.broadcasts }, { transactions: 0, confirms: 0, broadcasts: 0 }, at);
  }
  const listeners = () => ['SIGINT', 'SIGTERM'].map((signal) => process.listenerCount(signal));
  const before = listeners();
  const w = await commandWorld(t);
  await w.run();
  assert.deepEqual(listeners(), before);
});

test('with the real exclusive-publication helper, a failed directory sync while stage 4 is published leaves stage 4 present and the CREATE lane empty; on rerun every directory barrier from listing/<listingId>/ to the parent of the data directory finishes before any new signer or CREATE egress, and a barrier that fails once refuses listing_durability_failed with zero such calls', async (t) => {
  const w = await commandWorld(t);
  const events = [];
  const open = fsp.open;
  let failStage4Sync = true, failBarrier = false;
  fsp.open = async (path, ...rest) => {
    const handle = await open(path, ...rest), sync = handle.sync.bind(handle);
    handle.sync = async () => {
      events.push(`sync ${path}`);
      const directory = String(path) === join(w.dataDirectory, 'listing', LISTING_ID);
      if (directory && failStage4Sync && existsSync(stagePath(w.dataDirectory, '4-listing-signature.json'))) { failStage4Sync = false; throw Object.assign(new Error('TEST sync failed'), { code: 'EIO' }); }
      if (failBarrier && String(path) === w.parent) { failBarrier = false; throw Object.assign(new Error('TEST barrier failed'), { code: 'EIO' }); }
      return sync();
    };
    return handle;
  };
  syncBuiltinESMExports();
  t.after(() => { fsp.open = open; syncBuiltinESMExports(); });
  const refused = await runCommand(w);
  assert.equal(refused.error?.code, 'listing_durability_failed');
  assert.ok(existsSync(stagePath(w.dataDirectory, '4-listing-signature.json')), 'stage 4 was linked');
  assert.deepEqual((await createHistory(w)).records, [], 'no CREATE was retained');
  failBarrier = true;
  const before = effectsOf(w);
  const barrier = await runCommand(w);
  assert.equal(barrier.error?.code, 'listing_durability_failed');
  assert.deepEqual(effectsOf(w), before, 'the failed barrier signed and sent nothing');
  events.length = 0;
  w.node.reply = (row) => { const stage = row.body?.params[0].extra; if (stage) events.push(stage); };
  await w.run();
  const barrierEnd = events.indexOf(`sync ${w.parent}`);
  assert.ok(barrierEnd >= 0 && barrierEnd < events.indexOf('confirmTx'), events.join('\n'));
  assert.deepEqual(effectsOf(w), { ...before, creates: before.creates + 1, confirms: 1, broadcasts: 1 }, 'no new Listing signature');
});

test('a repeat after success confirms through the production passive reader alone and leaves the wallet journals byte-identical, and a readback-only recovery after a crash before stage 5 completes from the passive reader with zero new signatures or sends and no new journal', async (t) => {
  // A journal is a database file of the wallet or the sources; a lock's per-process lease file is not one.
  const journals = (w) => directorySnapshot(w.dataDirectory).filter(([name]) => name.endsWith('.sqlite') && !name.includes('/holders/'));
  const w = await commandWorld(t);
  await w.run();
  const repeated = journals(w);
  await w.run();
  assert.deepEqual(journals(w), repeated, 'a repeat opens no journal');
  const recovered = await killedAt(t, 'stage5');
  const before = journals(recovered);
  const ledger = approvalLines(recovered);
  await recovered.run();
  assert.deepEqual(journals(recovered).map(([name]) => name), before.map(([name]) => name));
  assert.deepEqual(approvalLines(recovered), ledger, 'the recovery adds no approval record');
  assert.deepEqual(effectsOf(recovered), { presentation: 0, listing: 0, creates: 0, ...chainSends(recovered) });
});
