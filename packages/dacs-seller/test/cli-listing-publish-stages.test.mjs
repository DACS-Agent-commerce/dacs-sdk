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

test('a stop while the final stop check is pending, and a stop after it resolved false and before the continuation, each refuse before the presentation, Listing and CREATE signatures with zero new inner signer calls: for the two component signatures the first carries the local hook\'s own reason host-closed after the awaited check and the second seller_stopped{listing-command-stopped} from the pass\'s currentAuthorization with that same host-closed reason, and the CREATE\'s refusal reaches the publisher\'s caller as the core\'s failed publication caused by the effect gate\'s refusal; with no command stop the stop check\'s failure, timeout and non-boolean answers keep their own codes through the composed stop check', async (t) => {
  const numbers = await stopCheckNumbers(t);
  const signed = { presentation: (o) => o.keySignatures.presentation, listing: (o) => o.keySignatures.listing, create: (o) => o.transactions };
  for (const target of ['presentation', 'listing', 'create']) {
    const pending = (await stoppedAt(t, target, 'pending', numbers[target])).outcome;
    const after = (await stoppedAt(t, target, 'after', numbers[target])).outcome;
    assert.equal(signed[target](pending), 0, `${target} pending: no signature`);
    assert.equal(signed[target](after), 0, `${target} after: no signature`);
    if (target === 'create') {
      for (const outcome of [pending, after]) assert.ok(outcome.causes.some((cause) => cause.includes('the effect gate refused; nothing was signed or sent')), JSON.stringify(outcome));
      continue;
    }
    assert.deepEqual({ code: pending.code, reason: pending.reason }, { code: 'seller_stopped', reason: 'host-closed' }, `${target} pending: ${JSON.stringify(pending)}`);
    assert.deepEqual({ code: after.code, detail: after.detail, reason: after.reason }, { code: 'seller_stopped', detail: 'listing-command-stopped', reason: 'host-closed' }, `${target} after: ${JSON.stringify(after)}`);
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

test('with the guard admitted and a publication branch selected, the real dispatcher passes the evidence loader to the command, which reads the packaged rail files and, with them missing, refuses listing_evidence_unavailable with zero key and wallet openings; a node_build_* deployment refusal from the loader reports deployment_unqualified with that cause as its detail', async (t) => {
  const w = await commandWorld(t);
  await storeIntent(w);
  const opens = missingEvidenceOpens(t);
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

test('listing publish sends a lost Listing again when it is due, with no new signature or approval', async (t) => {
  const realNow = Date.now, MINUTE = 60_000, deployment = windowDeployment(t);
  for (const lost of ['forgotten', 'refused']) {
    let offset = 0;
    const clock = t.mock.method(Date, 'now', () => realNow() + offset), w = await commandWorld(t, { deployment });
    Object.assign(w.node, { version: '1.0.0-rc.33', room10: true });
    const control = losingNode(w, { next: lost });
    // The node lists no program for a write it does not have.
    const losing = w.node.reply;
    w.node.reply = (row) => (w.node.applied.size === 0 && row.body?.params?.[0]?.message === 'searchStoragePrograms' ? jsonResponse(ok([])) : losing(row));
    assert.ok((await runCommand(w)).error !== null, `${lost}: the lost CREATE is not reported published`);
    assert.deepEqual(effectsOf(w), ONE_OF_EACH, lost);
    const [first] = structuredClone(w.node.broadcasts), asked = w.asked.length, sentBy = Date.now();
    offset = 9 * MINUTE;
    const early = await runCommand(w);
    assert.deepEqual([early.error?.code, early.stdout], ['listing_publication_unresolved', ''], `${lost}: a CREATE that was sent is not called unsent`);
    const messages = [];
    for (let error = early.error; error instanceof Error; error = error.cause) messages.push(error.message);
    const due = messages.map((message) => /its same bytes may be sent again after (\S+Z)/.exec(message)).find((match) => match !== null);
    assert.ok(due !== undefined, `${lost}: the refusal says when the bytes may go out again: ${messages.join(' | ')}`);
    const wait = Date.parse(due[1]) - sentBy;
    assert.ok(wait > 9 * MINUTE && wait <= 10 * MINUTE, `${lost}: ten minutes after the first send`);
    assert.deepEqual(effectsOf(w), ONE_OF_EACH, `${lost}: nothing is signed or sent before that`);
    offset = 10 * MINUTE;
    // Unknown is insufficient even when due. Only a drop with a search through this head permits the resend.
    assert.equal((await runCommand(w)).error?.code, 'listing_publication_unresolved');
    assert.deepEqual(effectsOf(w), ONE_OF_EACH, lost);
    reportDropped(w.node, first.hash);
    control.next = 'lands';
    const landed = await runCommand(w);
    assert.equal(landed.error, null, lost);
    assert.equal(landed.stdout, report((await storedStages(w))[4].logicalAddress), lost);
    assert.deepEqual(w.node.broadcasts, [first, first], `${lost}: the same signed CREATE`);
    assert.deepEqual(effectsOf(w), { ...ONE_OF_EACH, confirms: 2, broadcasts: 2 }, `${lost}: no new signature`);
    assert.equal(w.asked.length, asked, `${lost}: no new approval`);
    clock.mock.restore();
  }
});

test('a stop while the final stop check is pending, and a stop after it answered, before the confirmation of the CREATE and before its broadcast, for a new publication and for a retained-byte dispatch, sends nothing for the stage it guarded and keeps the signed bytes; the client records that stage unknown, never withheld, so the rerun after a stopped confirmation refuses listing_publication_unresolved{confirmation-unknown} and sends nothing, and a stopped broadcast after a successful confirmation is recorded as broadcast-stage, never as a withheld confirmation, and its rerun stays readback-only and is never reported unsent', async (t) => {
  const numbers = { publication: await stopCheckNumbers(t), retained: await stopCheckNumbers(t, { retained: true }) };
  for (const retained of [false, true]) {
    for (const window of ['pending', 'after']) {
      const label = `${retained ? 'retained dispatch' : 'new publication'}, ${window}`;
      const confirm = await stoppedAt(t, 'confirm', window, numbers[retained ? 'retained' : 'publication'].confirm, { retained });
      assert.deepEqual({ confirms: confirm.outcome.confirms, broadcasts: confirm.outcome.broadcasts }, { confirms: 0, broadcasts: 0 }, `${label}: ${JSON.stringify(confirm.outcome)}`);
      const stoppedConfirmation = await createHistory(confirm.w);
      assert.equal(statesOf(stoppedConfirmation).at(-1), 'confirm-unknown', `${label}: ${statesOf(stoppedConfirmation)}`);
      assert.equal(statesOf(stoppedConfirmation).some((state) => state.endsWith('-withheld') || state.startsWith('dispatch-')), false, label);
      const afterConfirm = await commandWorld(t, { dataDirectory: confirm.w.dataDirectory });
      const unresolved = await runCommand(afterConfirm);
      assert.deepEqual({ code: unresolved.error?.code, detail: unresolved.error?.detail }, { code: 'listing_publication_unresolved', detail: 'confirmation-unknown' }, label);
      assert.deepEqual(effectsOf(afterConfirm), { ...NOTHING, ...chainSends(afterConfirm) }, `${label}: the rerun after a stopped confirmation sent nothing`);
      assert.deepEqual(statesOf(await createHistory(afterConfirm)), statesOf(stoppedConfirmation), `${label}: the signed bytes and every record are kept`);

      const broadcast = await stoppedAt(t, 'broadcast', window, numbers[retained ? 'retained' : 'publication'].broadcast, { retained });
      assert.deepEqual({ confirms: broadcast.outcome.confirms, broadcasts: broadcast.outcome.broadcasts }, { confirms: 1, broadcasts: 0 }, `${label}: ${JSON.stringify(broadcast.outcome)}`);
      const stoppedBroadcast = statesOf(await createHistory(broadcast.w));
      assert.ok(stoppedBroadcast.includes('confirm-acknowledged'), `${label}: ${stoppedBroadcast}`);
      assert.equal(stoppedBroadcast.at(-1), 'dispatch-unknown', `${label}: the stopped broadcast is broadcast-stage`);
      assert.equal(stoppedBroadcast.some((state) => state.endsWith('-withheld')), false, `${label}: never a withheld confirmation`);
      const afterBroadcast = await commandWorld(t, { dataDirectory: broadcast.w.dataDirectory });
      const readOnly = await runCommand(afterBroadcast);
      assert.equal(readOnly.error?.code, 'listing_publication_unresolved', `${label}: never reported unsent or published`);
      assert.deepEqual(effectsOf(afterBroadcast), { ...NOTHING, ...chainSends(afterBroadcast) }, `${label}: the rerun after a stopped broadcast only read back`);
      assert.equal(existsSync(stagePath(afterBroadcast.dataDirectory, '5-published.json')), false, label);
    }
  }
});

test('a crash after a durable successful confirmation and before broadcast intent leaves the old confirm-acknowledged in history; a new explicit invocation makes zero new presentation, Listing and CREATE signatures, exactly one node confirmation of the identical retained CREATE and one broadcast carrying that fresh answer byte for byte, then stage 5 only after passive authenticated readback, under the real seller approval composition in policy and manual modes with the policy slot never asked', async (t) => {
  const confirmedOnly = ['signed', 'confirm-started', 'confirm-acknowledged'];
  const policy = await killedAt(t, 'confirmed', { requests: CONFIRMED_ONLY_REQUEST });
  const retained = await createHistory(policy);
  assert.deepEqual(statesOf(retained), confirmedOnly, 'the old acknowledgement is retained');
  const before = chainSends(policy);
  const seen = answerConfirmations(policy, (transaction) => freshConfirmation(transaction));
  const stdout = await policy.run();
  assert.deepEqual(effectsOf(policy), { presentation: 0, listing: 0, creates: 0, confirms: before.confirms + 1, broadcasts: before.broadcasts + 1 }, 'the node is asked once and the bytes are broadcast once');
  assert.equal(canonicalize(policy.node.confirms.at(-1)), canonicalize(retained.signed.tx), 'the node confirmed the identical retained CREATE');
  assert.equal(canonicalize(policy.node.broadcasts.at(-1)), canonicalize(retained.signed.tx), 'the broadcast carries the identical retained CREATE');
  assert.equal(seen.carried.length, 1);
  assert.equal(JSON.stringify(seen.carried[0]), JSON.stringify(seen.answered[0]), 'the broadcast carries the fresh answer byte for byte');
  assert.notEqual(canonicalize(seen.carried[0]), canonicalize(retained.records[2].confirmation), 'the retained answer is not the one broadcast');
  assert.equal(policy.asked.length, 1, 'the operator approved the explicit send');
  assert.ok(policy.node.reads.lastIndexOf('getTxByHash') > policy.node.reads.lastIndexOf('broadcastTx'), 'the passive reader read the CREATE back after the broadcast');
  assert.equal(stdout, report((await storedStages(policy))[4].logicalAddress));
  assert.equal((await storedStages(policy))[4].origin, 'local-stages');

  // Manual mode: a declined approval holds with nothing confirmed or broadcast and the old acknowledgement kept; then approved.
  const manual = await killedAt(t, 'confirmed', { requests: CONFIRMED_ONLY_REQUEST });
  writeConfig(manual.dataDirectory, { ...manual.config, sellerApproval: { mode: 'manual' } });
  const manualBefore = chainSends(manual);
  manual.answer = false;
  const held = await runCommand(manual);
  assert.deepEqual({ code: held.error?.code, detail: held.error?.detail }, { code: 'listing_publication_held', detail: 'not-authorized' });
  assert.deepEqual(effectsOf(manual), { presentation: 0, listing: 0, creates: 0, ...manualBefore }, 'a declined approval confirms and broadcasts nothing');
  assert.deepEqual(statesOf(await createHistory(manual)), confirmedOnly, 'the old acknowledgement is kept and nothing was recorded');
  manual.answer = true;
  await manual.run();
  assert.deepEqual(effectsOf(manual), { presentation: 0, listing: 0, creates: 0, confirms: manualBefore.confirms + 1, broadcasts: manualBefore.broadcasts + 1 });

  // The retained send through the opener in policy mode, with a policy slot that fails the test if it or its confirmation is asked.
  const direct = await killedAt(t, 'confirmed', { requests: CONFIRMED_ONLY_REQUEST });
  const directBefore = chainSends(direct), policyCalls = [];
  const refuse = (name) => () => { policyCalls.push(name); throw new Error(`TEST the policy slot was asked: ${name}`); };
  const policyApproval = Object.assign(refuse('confirm'), { decide: refuse('decide'), prepare: refuse('prepare'), authorizeHeld: refuse('authorizeHeld'),
    releaseHeld: refuse('releaseHeld'), pause: refuse('pause'), settle: async () => {} });
  const opened = await openedPublication(direct, { policyApproval });
  try { await opened.effects.dispatchRetained(await opened.effects.readCreateHistory(await storedLogicalAddress(direct))); } finally { await opened.close(); }
  assert.deepEqual(policyCalls, [], 'the policy slot and its confirmation were never asked');
  assert.deepEqual(effectsOf(direct), { presentation: 0, listing: 0, creates: 0, confirms: directBefore.confirms + 1, broadcasts: directBefore.broadcasts + 1 });
});

test('after an old acknowledged confirmation, a fresh node rejection for an expired reference block, and a malformed, byte-different, hash-mismatched or signed-fee-mismatched fresh answer, each hold the retained CREATE with one node confirmation and zero broadcasts, and the old acknowledgement is kept', async (t) => {
  const answers = {
    'an expired reference block': () => ok({ data: { valid: false, message: 'TEST-reference-block-expired', gas_operation: null } }),
    malformed: () => ok({ data: { valid: true, gas_operation: null } }),
    'byte-different': (tx) => freshConfirmation({ ...tx, content: { ...tx.content, timestamp: tx.content.timestamp + 1 } }),
    'hash-mismatched': (tx) => freshConfirmation({ ...tx, hash: 'e'.repeat(64) }),
    'signed-fee-mismatched': (tx) => freshConfirmation(tx, { gas_operation: { fees: { network_fee: '5', rpc_fee: '0', additional_fee: '0' } } }),
  };
  for (const [label, answer] of Object.entries(answers)) {
    const w = await killedAt(t, 'confirmed', { requests: CONFIRMED_ONLY_REQUEST });
    const before = chainSends(w);
    answerConfirmations(w, answer);
    const { error } = await runCommand(w);
    assert.equal(error?.code, 'listing_publication_held', `${label}: ${error?.code} ${error?.detail}`);
    assert.deepEqual(effectsOf(w), { presentation: 0, listing: 0, creates: 0, confirms: before.confirms + 1, broadcasts: before.broadcasts }, `${label}: asked once, broadcast nothing`);
    assert.equal(existsSync(stagePath(w.dataDirectory, '5-published.json')), false, label);
    assert.deepEqual(statesOf(await createHistory(w)).slice(0, 3), ['signed', 'confirm-started', 'confirm-acknowledged'], `${label}: the old acknowledgement is kept`);
    // A fee refusal follows an answer the node did accept, which a later invocation may use; every other refused answer may have
    // reached the node, so the old acknowledgement no longer selects a send.
    if (label === 'signed-fee-mismatched') continue;
    const states = statesOf(await createHistory(w)), held = effectsOf(w), evidence = retainedEvidence(w);
    w.node.reply = null;
    for (let run = 0; run < 2; run += 1) {
      const rerun = await runCommand(w);
      assert.deepEqual({ code: rerun.error?.code, detail: rerun.error?.detail }, { code: 'listing_publication_unresolved', detail: 'confirmation-not-usable' }, `${label}: ${states.join(' ')}`);
      assert.deepEqual(effectsOf(w), held, `${label}: nothing was confirmed or broadcast again`);
      assert.deepEqual(retainedEvidence(w), evidence, label);
    }
  }
});

test('a crash after the fresh confirmation of a retained dispatch and its broadcast intent, before the broadcast request, keeps both acknowledgements and the started record of the broadcast, and the next invocation reads back only and sends nothing', async (t) => {
  const first = await killedAt(t, 'confirmed', { requests: CONFIRMED_ONLY_REQUEST });
  // The retained dispatch's next node request after its fresh confirmation comes after its broadcast's started record.
  const again = await runCommandChild('kill', first.dataDirectory, { at: 'confirmed', requests: CONFIRMED_ONLY_REQUEST });
  assert.equal(again.signal, 'SIGKILL', again.stderr);
  const w = await commandWorld(t, { dataDirectory: first.dataDirectory });
  const states = statesOf(await createHistory(w)), evidence = retainedEvidence(w);
  assert.equal(states.filter((state) => state === 'confirm-acknowledged').length, 2, String(states));
  assert.equal(states.at(-1), 'dispatch-started', String(states));
  assert.deepEqual(chainSends(w), { confirms: 2, broadcasts: 0 });
  const { error, stdout } = await runCommand(w);
  assert.deepEqual([error?.code, error?.detail], ['listing_publication_unresolved', 'not-sent'], 'the wallet saves a send before the bytes leave, and it holds none');
  assert.equal(stdout, NOT_SENT, 'the seller reads that it was not sent and what to do');
  assert.deepEqual(effectsOf(w), { presentation: 0, listing: 0, creates: 0, confirms: 2, broadcasts: 0 }, 'the rerun only read back');
  assert.deepEqual(retainedEvidence(w), evidence, 'every stage file and kit record is kept');
});

test('a lost confirmation answer, a refused or byte-different confirmation answer, and separately an earlier possible broadcast followed by a withheld confirmation or broadcast replay, never use the acknowledged-confirmation row: the first refuses listing_publication_unresolved{confirmation-unknown} and the second listing_publication_unresolved{confirmation-not-usable}, each with zero confirmation and broadcast calls on rerun; the third stays readback-only; every stage-tagged record is kept', async (t) => {
  const answers = {
    'a lost answer': [() => { throw new Error('TEST the confirmation answer was lost'); }, 'confirmation-unknown'],
    'a refused answer': [(call) => jsonResponse(ok({ data: { valid: false, message: 'TEST-refused', gas_operation: null, transaction: call.data } })), 'confirmation-not-usable'],
    'a byte-different answer': [(call) => jsonResponse(freshConfirmation({ ...call.data, hash: 'f'.repeat(64) })), 'confirmation-not-usable'],
  };
  for (const [label, [answer, detail]] of Object.entries(answers)) {
    const w = await commandWorld(t);
    w.node.reply = (row) => (row.body?.params[0].extra === 'confirmTx' ? answer(row.body.params[0]) : undefined);
    const first = await runCommand(w);
    assert.ok(first.error !== null, label);
    w.node.reply = null;
    const states = statesOf(await createHistory(w));
    const sent = effectsOf(w), evidence = retainedEvidence(w);
    assert.equal(sent.broadcasts, 0, `${label}: nothing was broadcast`);
    for (let run = 0; run < 2; run += 1) {
      const { error, stdout } = await runCommand(w);
      assert.deepEqual({ code: error?.code, detail: error?.detail, stdout }, { code: 'listing_publication_unresolved', detail, stdout: NOT_SENT }, `${label}: ${states.join(' ')}`);
      assert.deepEqual(effectsOf(w), sent, `${label}: nothing was confirmed or broadcast again`);
      assert.deepEqual(retainedEvidence(w), evidence, label);
      assert.deepEqual(statesOf(await createHistory(w)), states, `${label}: every record was kept`);
    }
  }
  // An earlier possible broadcast: the node received it and the process died before its answer. No command path writes a
  // withheld pass after it, so the decision is also asked about that history with one withheld confirmation or broadcast pass added.
  const possible = await killedAt(t, 'broadcast-unapplied');
  const history = await createHistory(possible);
  const pass = (passId, ...states) => states.map((state) => ({ ...history.records[0], passId, state, ...(state.endsWith('-withheld') ? { cause: { code: 'seller_stopped' } } : {}) }));
  for (const replay of [pass('TEST-replay', 'signed', 'confirm-started', 'confirm-withheld'), pass('TEST-replay', 'signed', 'dispatch-started', 'dispatch-withheld')]) {
    assert.deepEqual(retainedCreateAction({ ...history, records: [...history.records, ...replay] }), { action: 'readback' }, replay.at(-1).state);
  }
  const before = { ...chainSends(possible), evidence: retainedEvidence(possible) };
  const { error } = await runCommand(possible);
  assert.equal(error?.code, 'listing_publication_unresolved');
  assert.deepEqual(effectsOf(possible), { presentation: 0, listing: 0, creates: 0, confirms: before.confirms, broadcasts: before.broadcasts }, 'the rerun only read back');
  assert.deepEqual(retainedEvidence(possible), before.evidence);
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

test('a SIGINT at the Listing signature leaves its retained evidence, transmits nothing and suspends no operation, and the rerun reuses the stored Listing signature with no new key signature, sends the one CREATE and keeps every earlier stage file; a SIGINT after the CREATE reached the node keeps that send as a possible dispatch, and the rerun only reads back and publishes; no stop deletes a stage file or lane record', async (t) => {
  const first = await commandWorld(t);
  const atSignature = await runCommandChild('signal', first.dataDirectory, { at: 'listing' });
  assert.equal(atSignature.code, 0, atSignature.stderr);
  assert.deepEqual({ code: atSignature.result.code, detail: atSignature.result.detail }, { code: 'seller_stopped', detail: 'listing-command-stopped' });
  assert.deepEqual({ transactions: atSignature.result.transactions, confirms: atSignature.result.confirms, broadcasts: atSignature.result.broadcasts }, { transactions: 0, confirms: 0, broadcasts: 0 });
  const kept = await commandWorld(t, { dataDirectory: first.dataDirectory });
  assert.deepEqual((await storedStages(kept)).map((stage) => stage.stage), [1, 2, 3, 4]);
  const listingOperation = `listing-signature-${sha256Hex(listingSigningMessage((await storedStages(kept))[2].draft))}`;
  assert.deepEqual(await suspensionState(kept.dataDirectory), [], 'the signal suspended no operation');
  assert.equal(await createOperationSuspensions({ dataDirectory: kept.dataDirectory, now: Date.now }).latest(listingOperation), null);
  const stageFiles = () => directorySnapshot(kept.dataDirectory).filter(([name]) => name.startsWith('listing') && !name.endsWith('5-published.json'));
  const stored = stageFiles();
  const resumed = await runCommand(kept);
  assert.equal(resumed.error, null, `${resumed.error?.code} ${resumed.error?.detail}`);
  assert.deepEqual(effectsOf(kept), { presentation: 0, listing: 0, creates: 1, confirms: 1, broadcasts: 1 }, 'the rerun signed no component and sent one CREATE');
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
  // A process takes one lease file under each lock directory it opens (`holders/<process>.sqlite`) and holds it until it exits,
  // so a rerun in a new process adds its own; those are not journals.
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

test('a complete seller.json published through listing publish carries its exact usable report size with no hand-set size', async (t) => {
  const { contentHash } = await import('@kynesyslabs/dacs');
  const { loadServiceProducer } = await import('../src/cli/service-producer.mjs');
  const { inlineDeliverySizeProblem } = await import('../src/dacs/inline-delivery.mjs');
  const { JOB } = await import('./helpers/protocol-fixture.mjs');

  const w = await commandWorld(t);
  await w.run();
  const stages = await storedStages(w);
  const published = stages[4].listing;
  assert.equal(inlineDeliverySizeProblem(published), null, 'published Listing passes inline size admission');
  const producer = await loadServiceProducer(w.config.service, w.claim);
  const delivered = producer({
    agreement: { jobId: JOB, listingRef: { listingId: published.listingId, version: published.listingVersion, contentHash: contentHash(published) } },
    listing: published,
    settlementId: `demos:${'11'.repeat(32)}`,
  });
  assert.equal(published.offering.deliverable.expectedSizeBytes, Buffer.byteLength(canonicalize(delivered), 'utf8'));
});

test('an unfinished pre-size publication attempt is kept and refused listing_terms_differ_from_attempt without signing or sending', async (t) => {
  const { publishListingStage } = await import('../src/cli/listing-publication-record.mjs');
  const { buildUnsignedIdentityBundle } = await import('../src/dacs/listing.mjs');
  const w = await commandWorld(t);
  const presentedAt = Date.now(), notBefore = presentedAt - 60_000;
  const { bundle, bundleHash, message } = buildUnsignedIdentityBundle({ address: w.address, presentedAt, sessionSeed: `dacs-seller-listing:${LISTING_ID}:1` });
  const preSizeTerms = {
    seller: w.claim, ...w.config.listing, publicEndpoint: w.config.publicOrigin, priceDem: '1',
  };
  await publishListingStage(w.dataDirectory, LISTING_ID, 1, {
    listingVersion: 1, terms: preSizeTerms, presentedAt, notBefore, notAfter: notBefore + 30 * 24 * 3600_000,
    unsignedIdentityBundle: bundle, bundleHash, message,
  });
  const before = directorySnapshot(w.dataDirectory);
  const refused = await runCommand(w);
  assert.equal(refused.error?.code, 'listing_terms_differ_from_attempt');
  assert.deepEqual(effectsOf(w), NOTHING, 'nothing signed or sent');
  assert.deepEqual(directorySnapshot(w.dataDirectory), before, 'the unfinished attempt is kept unchanged');
  const reread = await storedStages(w);
  assert.equal(reread.length, 1);
  assert.equal(Object.hasOwn(reread[0].terms, 'expectedSizeBytes'), false);
});

test('text-module publish works out equal sample sizes without service.expectedSizeBytes, refuses varying or failing samples before signing, accepts explicit service.expectedSizeBytes when varying, and refuses a mismatch naming both numbers', async (t) => {
  const { loadServiceProducer } = await import('../src/cli/service-producer.mjs');
  const { contentHash } = await import('@kynesyslabs/dacs');

  // 1. Equal-size text module: works out exact size without service.expectedSizeBytes, sampling two distinct purchases.
  const equalWorld = await commandWorld(t);
  const equalLog = join(equalWorld.parent, 'equal-calls.json');
  const equalModule = join(equalWorld.parent, 'equal-service.mjs');
  writeFileSync(equalModule, `import { appendFileSync } from 'node:fs';
export default function produce({ agreement, listing, settlementId }) {
  appendFileSync(${JSON.stringify(equalLog)}, JSON.stringify({
    jobId: agreement.jobId,
    buyer: agreement.parties?.find((p) => p.role === 'buyer')?.primaryClaim ?? null,
    generatedAt: agreement.generatedAt,
    deadline: agreement.terms?.deadline ?? null,
    listingHash: agreement.listingRef?.contentHash ?? null,
    settlementId,
    listingId: listing.listingId,
    title: listing.offering?.title ?? null,
    version: listing.listingVersion,
    price: listing.pricing?.price?.amount ?? null,
  }) + '\\n');
  return 'job=' + agreement.jobId + ';title=' + listing.offering.title;
}
`);
  writeConfig(equalWorld.dataDirectory, {
    ...equalWorld.config,
    listing: { ...equalWorld.config.listing, priceDem: 1.5 },
    service: { kind: 'text-module', modulePath: equalModule },
  });
  await equalWorld.run();
  const equalStages = await storedStages(equalWorld);
  const equalPublished = equalStages[4].listing;
  const calls = readFileSync(equalLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(calls.length >= 2, 'at least two sample purchases were called');
  const [first, second] = calls;
  assert.notEqual(first.jobId, second.jobId, 'sample jobIds differ');
  assert.notEqual(first.buyer, second.buyer, 'sample buyers differ');
  assert.notEqual(first.generatedAt, second.generatedAt, 'sample generatedAt times differ');
  assert.notEqual(first.deadline, second.deadline, 'sample deadlines differ');
  assert.notEqual(first.listingHash, second.listingHash, 'sample listing hashes differ');
  assert.notEqual(first.settlementId, second.settlementId, 'sample settlementIds differ');
  for (const sample of [first, second]) {
    assert.equal(sample.listingId, equalWorld.config.listing.listingId);
    assert.equal(sample.title, equalWorld.config.listing.title);
    assert.equal(sample.version, 1);
    assert.equal(sample.price, '1.5');
  }
  const realProducer = await loadServiceProducer({ kind: 'text-module', modulePath: equalModule }, equalWorld.claim);
  const realReport = realProducer({
    agreement: { jobId: '01J8N4YV7YVYQ4DB7M8T123456', listingRef: { listingId: equalPublished.listingId, version: equalPublished.listingVersion, contentHash: contentHash(equalPublished) } },
    listing: equalPublished,
    settlementId: `demos:${'ef'.repeat(32)}`,
  });
  assert.equal(equalPublished.offering.deliverable.expectedSizeBytes, Buffer.byteLength(canonicalize(realReport), 'utf8'));

  // 2. Varying-size module without service.expectedSizeBytes: stops before any store write, network send, or signature.
  const varyingWorld = await commandWorld(t);
  const varyingLog = join(varyingWorld.parent, 'varying-calls.txt');
  const varyingModule = join(varyingWorld.parent, 'varying-service.mjs');
  writeFileSync(varyingModule, `import { appendFileSync } from 'node:fs';
let count = 0;
export default function produce({ agreement }) {
  count += 1;
  appendFileSync(${JSON.stringify(varyingLog)}, agreement.jobId + '\\n');
  return 'x'.repeat(count * 10);
}
`);
  writeConfig(varyingWorld.dataDirectory, { ...varyingWorld.config, service: { kind: 'text-module', modulePath: varyingModule } });
  const beforeVarying = directorySnapshot(varyingWorld.dataDirectory);
  const varyingRefusal = await runCommand(varyingWorld);
  assert.equal(varyingRefusal.error?.code, 'service_report_size_required');
  assert.match(varyingRefusal.error?.message, /service\.expectedSizeBytes/);
  assert.match(varyingRefusal.error?.message, /changes from purchase to purchase/i);
  assert.deepEqual(effectsOf(varyingWorld), NOTHING, 'zero signatures or sends when sample sizes vary');
  assert.deepEqual(directorySnapshot(varyingWorld.dataDirectory), beforeVarying, 'no stage or store file written during sampling');
  assert.equal(readFileSync(varyingLog, 'utf8').trim().split('\n').length, 2, 'module was called twice for the two samples');

  // 3. With service.expectedSizeBytes set on the varying module: publish succeeds with that exact size.
  const explicitSize = 600;
  writeConfig(varyingWorld.dataDirectory, { ...varyingWorld.config, service: { kind: 'text-module', modulePath: varyingModule, expectedSizeBytes: explicitSize } });
  await varyingWorld.run();
  assert.equal((await storedStages(varyingWorld))[4].listing.offering.deliverable.expectedSizeBytes, explicitSize);

  // 4. Module that refuses a sample: stops before signing and names service.expectedSizeBytes.
  const refusingWorld = await commandWorld(t);
  const refusingModule = join(refusingWorld.parent, 'refusing-service.mjs');
  writeFileSync(refusingModule, `export default function produce() { throw new Error('TEST refuses sample'); }\n`);
  writeConfig(refusingWorld.dataDirectory, { ...refusingWorld.config, service: { kind: 'text-module', modulePath: refusingModule } });
  const beforeRefusing = directorySnapshot(refusingWorld.dataDirectory);
  const refusingError = await runCommand(refusingWorld);
  assert.equal(refusingError.error?.code, 'service_report_size_required');
  assert.match(refusingError.error?.message, /service\.expectedSizeBytes/);
  assert.deepEqual(effectsOf(refusingWorld), NOTHING);
  assert.deepEqual(directorySnapshot(refusingWorld.dataDirectory), beforeRefusing);

  // 5. Declared service.expectedSizeBytes differing from worked-out equal size: refuses and names both numbers.
  const mismatchWorld = await commandWorld(t);
  const measured = equalPublished.offering.deliverable.expectedSizeBytes;
  const declared = measured + 7;
  writeConfig(mismatchWorld.dataDirectory, { ...mismatchWorld.config, service: { kind: 'text-module', modulePath: equalModule, expectedSizeBytes: declared } });
  const beforeMismatch = directorySnapshot(mismatchWorld.dataDirectory);
  const mismatchRefusal = await runCommand(mismatchWorld);
  assert.equal(mismatchRefusal.error?.code, 'service_report_size_mismatch');
  assert.match(mismatchRefusal.error?.message, new RegExp(String(declared)));
  assert.match(mismatchRefusal.error?.message, new RegExp(String(measured)));
  assert.deepEqual(mismatchRefusal.error?.details, { declaredBytes: declared, measuredBytes: measured });
  assert.deepEqual(effectsOf(mismatchWorld), NOTHING);
  assert.deepEqual(directorySnapshot(mismatchWorld.dataDirectory), beforeMismatch);
});

test('when a Listing was not sent and the wallet is free a new listingId publishes; when a withheld broadcast\'s later confirmation fails, the command says the wallet stays held and a new listingId is refused', async (t) => {
  // Case 1: after a first-run confirmation-unknown the chain proves the unsent write over, so the wallet is free and a new listingId publishes.
  const free = await commandWorld(t, { deployment: windowDeployment(t) });
  Object.assign(free.node, { version: '1.0.0-rc.33', room10: true });
  losingNode(free, { next: 'lands' });
  const { reply } = free.node;
  free.node.reply = (row) => { if (row.body?.params[0].extra === 'confirmTx') throw new Error('TEST confirm lost'); return reply(row); };
  assert.notEqual((await runCommand(free)).error, null);
  // The node names the block through which it searched for the write that never reached it.
  free.node.reply = reply;
  losingNode(free, { next: 'lands', unsent: free.node.confirms.at(-1).hash });
  const unresolvedFree = await runCommand(free);
  assert.deepEqual({ code: unresolvedFree.error?.code, detail: unresolvedFree.error?.detail, stdout: unresolvedFree.stdout },
    { code: 'listing_publication_unresolved', detail: 'confirmation-unknown', stdout: NOT_SENT });
  writeConfig(free.dataDirectory, { ...free.config, listing: { ...free.config.listing, listingId: `${LISTING_ID}-next` } });
  // Block 12 closes the unsent write's window and block 28 ends its proof; until then its account number stays taken.
  const unsent = effectsOf(free);
  free.node.head = 12;
  assert.equal((await runCommand(free)).error?.code, 'listing_publication_unresolved');
  assert.deepEqual({ creates: effectsOf(free).creates, broadcasts: effectsOf(free).broadcasts }, { creates: unsent.creates, broadcasts: unsent.broadcasts });
  free.node.head = 28;
  const publishedNext = await runCommand(free);
  assert.equal(publishedNext.error, null, `a new listingId publishes when the wallet is free: ${publishedNext.error?.message}`);

  // Case 2: a publish stopped after `demo/wallet/...` reached `broadcast-started` and before the transport lane row was written.
  // When its rerun's fresh confirmation then fails (`confirmation-unknown` or `confirmation-not-usable`), the next rerun prints
  // NOT_SENT_HELD and publishing a new listingId is refused because the unsent write still holds the wallet.
  const { openDurableWalletJournal } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');
  const { SELLER_ISSUANCE_JOURNALS } = await import('../src/devnet-demo/operator-approval.mjs');
  for (const [label, detail, confirmReply] of [
    ['lost fresh confirmation', 'confirmation-unknown', () => { throw new Error('TEST fresh confirm lost'); }],
    ['refused fresh confirmation', 'confirmation-not-usable', (call) => jsonResponse(ok({ data: { valid: false, message: 'TEST-refused', gas_operation: null, transaction: call.data } }))],
  ]) {
    const w = await killedAt(t, 'confirmed', { requests: CONFIRMED_ONLY_REQUEST });
    const history = await createHistory(w), tx = history.signed.tx;
    const artifactJournal = openDurableWalletJournal({ path: join(w.dataDirectory, SELLER_ISSUANCE_JOURNALS[1]), mode: 'open' });
    try {
      await artifactJournal.put(`demo/wallet/${JSON.stringify([tx.content.network, tx.content.chainIdentity, tx.content.from])}`,
        { stage: 'broadcast-started', hash: tx.hash, nonce: tx.content.nonce, signedTransaction: tx });
    } finally {
      await artifactJournal.close();
    }
    // Rerun dispatches the retained CREATE and hits the failing fresh confirmation.
    w.node.reply = (row) => (row.body?.params[0].extra === 'confirmTx' ? confirmReply(row.body.params[0]) : undefined);
    const failedDispatch = await runCommand(w);
    assert.equal(failedDispatch.error?.code, 'listing_publication_held', `${label}: ${failedDispatch.error?.code}`);
    w.node.reply = null;
    // Next rerun hits confirmation-unknown / confirmation-not-usable while the wallet is still held.
    const rerun = await runCommand(w);
    assert.deepEqual({ code: rerun.error?.code, detail: rerun.error?.detail, stdout: rerun.stdout },
      { code: 'listing_publication_unresolved', detail, stdout: NOT_SENT_HELD }, label);
    // Attempting a new listingId is refused because the unsent write still holds the wallet, with zero new creates or broadcasts.
    const before = effectsOf(w);
    writeConfig(w.dataDirectory, { ...w.config, listing: { ...w.config.listing, listingId: `${LISTING_ID}-blocked` } });
    const blocked = await runCommand(w);
    assert.equal(blocked.error?.code, 'listing_publication_unresolved', `${label}: a new listingId is refused while held`);
    assert.deepEqual({ creates: effectsOf(w).creates, broadcasts: effectsOf(w).broadcasts }, { creates: before.creates, broadcasts: before.broadcasts }, label);
  }
});

test('when a Listing was not sent and the held-write check itself fails, the command says the wallet state could not be read', async (t) => {
  const { StatementSync } = await import('node:sqlite');
  const w = await commandWorld(t);
  w.node.reply = (row) => { if (row.body?.params[0].extra === 'confirmTx') throw new Error('TEST confirm lost'); };
  assert.notEqual((await runCommand(w)).error, null);
  w.node.reply = null;
  const { all } = StatementSync.prototype;
  let reads = 0, tripped = 0;
  t.mock.method(StatementSync.prototype, 'all', function failArtifactEntries(...args) {
    const rows = Reflect.apply(all, this, args);
    if (this.sourceSQL === 'SELECT key, value, digest, bytes FROM records ORDER BY seq' && rows.every((row) => !String(row.key).startsWith('eb/')) && ++reads === 2) {
      // The first read is the Listing's own history, the second the held-write check.
      tripped += 1;
      throw new Error('TEST artifact journal read failed');
    }
    return rows;
  });
  const unresolved = await runCommand(w);
  assert.equal(tripped, 1, 'heldWrite read failed once');
  assert.deepEqual({ code: unresolved.error?.code, detail: unresolved.error?.detail, stdout: unresolved.stdout },
    { code: 'listing_publication_unresolved', detail: 'confirmation-unknown', stdout: NOT_SENT_UNKNOWN });
});
