// The effects `dacs-seller listing publish` opens for one publication of a new Listing (the seller key, the exact approval, the
// wallet-session port, the host stages and the Listing publisher), driven directly through the real key, approval, publisher,
// port and stages over the client's scripted TP-1 node, which confirms, applies and serves what it is sent. The world that builds
// the client wallet is imported first: it installs the client's purchase-hold hook before any client module links, and the
// wallet loads the chain SDK before anything else in this process does.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { commandWorld, openedPublication, stopCallKind, storeDraft, storeIntent } from './helpers/listing-publish-command-world.mjs';

const { LISTING_ID, RPC_URL, directorySnapshot } = await import('./helpers/listing-publish-world.mjs');
const { seller } = await import('./helpers/protocol-fixture.mjs');
const { readListingPublication } = await import('../src/cli/listing-publication-record.mjs');
const { logicalListingAddress } = await import('../src/dacs/listing.mjs');
const { authenticatedListingReceipt } = await import('../src/devnet-demo/listing.mjs');
const { createPassiveListingReader } = await import('../src/devnet-demo/passive-listing-reader.mjs');
const { openSellerKey } = await import('../src/seller-key.mjs');

const effectsChild = fileURLToPath(new URL('./helpers/listing-publish-effects-child.mjs', import.meta.url));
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
