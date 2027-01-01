// `listing publish` stopped by the operator: SIGINT or SIGTERM is the command's own graceful stop, which refuses seller_stopped
// with the host-closed reason and records no operation suspension, so a rerun in a new process finishes from the stored stages
// and the lane history; a KILL entry is the plain seller_stopped the effect boundary records as the operation's suspension.
// Signals run in child processes, because the stop flag lasts for the whole process; every rerun runs in this process, which
// was never stopped. The world that builds the client wallet is imported first, as in cli-listing-publish-stages.test.mjs.
import test from 'node:test';
import { twoSidedTest } from './helpers/two-sided-cases.mjs';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chainFile, commandWorld, fixtureIdentity, openedPublication, serveDomainLinks, storeDraft, storeIntent } from './helpers/listing-publish-command-world.mjs';

const { canonicalize, sha256Hex } = await import('@kynesyslabs/dacs');
const { TP1_APPROVED_IDENTITY_RECORD, WireError } = await import('@kynesyslabs/dacs/wire');
const { sink, writeConfig } = await import('./helpers/listing-publish-world.mjs');
const { readListingPublication } = await import('../src/cli/listing-publication-record.mjs');
const { runListingPublish } = await import('../src/cli/listing-publish.mjs');
const { main } = await import('../src/cli/main.mjs');
const { assertRetainedKitSignaturesReusable } = await import('../src/cli/seller-composition.mjs');
const { openDurableWalletJournal } = await import('@kynesyslabs/dacs-client/wallet/durable-journal');
const { COMPOSITION_JOURNAL } = await import('./helpers/seller-node-wallet-world.mjs');
const { createEffectHistory } = await import('../src/dacs/effect-history.mjs');
const { attachListingSignature, listingSigningMessage, logicalListingAddress } = await import('../src/dacs/listing.mjs');
const { createOperationSuspensions, suspensionState } = await import('../src/dacs/operation-suspension.mjs');
const { createRetainedCreateRecovery, recoveryKeyOf } = await import('../src/devnet-demo/retained-create-recovery.mjs');
const { HOST_CLOSED } = await import('../src/host-effect-gate.mjs');
const { createStopCheck } = await import('../src/kill-switch.mjs');

// Only the two-sided build takes `ownCredentials` in seller.json.
const testTwoSided = twoSidedTest(import.meta.url);
const stopChild = fileURLToPath(new URL('./helpers/listing-operator-stop-child.mjs', import.meta.url));
const CHILD_TIMEOUT_MS = 120_000;
// The microtask, after a stop read answered false, at which a stop lands after the boundary's post-await admission check and
// before its synchronous tail, so the pass's current authorization sees it first.
const AFTER_CHECK_DEPTH = 4;
const NOTHING = Object.freeze({ presentation: 0, listing: 0, creates: 0, confirms: 0, broadcasts: 0 });
const ONE_OF_EACH = Object.freeze({ presentation: 1, listing: 1, creates: 1, confirms: 1, broadcasts: 1 });

/** Runs the stop child over `w`'s data directory: resolves `{ code, signal, stderr, result }`, `result` being its RESULT line. */
function runStopChild(w, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [stopChild, w.dataDirectory, JSON.stringify(options)], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`the stop child did not finish\n${stderr}`)); }, CHILD_TIMEOUT_MS);
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      const line = stdout.split('\n').find((text) => text.startsWith('RESULT '));
      resolve({ code, signal, stderr, result: line === undefined ? null : JSON.parse(line.slice('RESULT '.length)) });
    });
  });
}

/** A new world with its intent stored, and the stop child's outcome over it for `options`; the child must have cut and exited 0. */
async function cutAt(t, options) {
  const w = await commandWorld(t);
  await storeIntent(w);
  const child = await runStopChild(w, options);
  assert.equal(child.code, 0, child.stderr);
  assert.equal(child.result.cut, true, `the cut was reached: ${JSON.stringify(options)}`);
  return { w, child, outcome: child.result };
}

/** What `w`'s world signed and sent, counting what earlier processes sent to its node. */
function effectsOf(w) {
  const chain = existsSync(chainFile(w.dataDirectory)) ? JSON.parse(readFileSync(chainFile(w.dataDirectory), 'utf8')) : { confirms: [], broadcasts: [] };
  return { presentation: w.keySignatures.presentation, listing: w.keySignatures.listing, creates: w.signatures.length, confirms: chain.confirms.length,
    broadcasts: chain.broadcasts.length };
}
/** The stored stages of `w`'s Listing. */
const storedStages = (w) => readListingPublication(w.dataDirectory, w.config.listing.listingId);
/** True when `outcome`'s refusal, or an error of its cause chain, is seller_stopped with own reason host-closed. */
const markedStop = (outcome) => [outcome, ...(outcome.causes ?? [])].some((error) => error.code === 'seller_stopped' && error.reason === HOST_CLOSED);

// The operation ids a Listing publication's passes run under.
const presentationOperation = (intent) => `listing-presentation-${intent.bundleHash}`;
const listingOperation = (draft) => `listing-signature-${sha256Hex(listingSigningMessage(draft))}`;
const createOperation = (w, logicalAddress) => `demo/artifact/${sha256Hex(canonicalize([TP1_APPROVED_IDENTITY_RECORD.network, TP1_APPROVED_IDENTITY_RECORD.chainIdentity,
  w.claim, logicalAddress]))}`;
/** The logical address of the Listing `w`'s stored draft and Listing signature make. */
async function storedLogicalAddress(w) {
  const stages = await storedStages(w);
  return logicalListingAddress(attachListingSignature(stages[2].draft, stages[3].signature.value));
}

/** Asserts that `w`'s data directory holds no operation suspension at all, then that each of `operations` reads back null. */
async function assertNoSuspension(w, operations, label) {
  assert.deepEqual(await suspensionState(w.dataDirectory), [], `${label}: no suspension`);
  const suspensions = createOperationSuspensions({ dataDirectory: w.dataDirectory, now: Date.now });
  for (const operationId of operations) assert.equal(await suspensions.latest(operationId), null, `${label}: ${operationId}`);
}

// The plain stop codes KILL refuses with: the kit boundary's and the pass's, and the client boundary's.
const KILL_CAUSES = ['seller_stopped', 'writes_stopped'];

/**
 * Runs `earlyPublicationRunning` over each of `directories` in a child process that was asked to stop first (the stop flag is
 * process-wide and never resets): resolves one `{ answer }` or `{ code, reason }` per directory, in order.
 */
function earlyChecksAfterStop(directories) {
  const effects = new URL('../src/cli/listing-publish-effects.mjs', import.meta.url).href;
  const stopRequest = new URL('../src/devnet-demo/stop-request.mjs', import.meta.url).href;
  const code = `import { earlyPublicationRunning } from ${JSON.stringify(effects)};
import { requestStop } from ${JSON.stringify(stopRequest)};
requestStop();
const outcomes = ${JSON.stringify(directories)}.map((directory) => {
  try { return { answer: earlyPublicationRunning(directory) }; } catch (error) { return { code: error.code, reason: error.reason }; }
});
process.stdout.write('RESULT ' + JSON.stringify(outcomes) + '\\n');`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', timeout: CHILD_TIMEOUT_MS });
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout.split('\n').find((text) => text.startsWith('RESULT ')).slice('RESULT '.length));
}

/** Asserts that `w`'s data directory holds exactly one suspension, of `operationId` with a plain KILL cause, and returns it. */
async function assertOneKillSuspension(w, operationId, label) {
  const state = await suspensionState(w.dataDirectory);
  assert.deepEqual(state.map((item) => [item.operationId, item.state]), [[operationId, 'suspended']], `${label}: ${JSON.stringify(state)}`);
  assert.ok(KILL_CAUSES.includes(state[0].cause), `${label}: ${state[0].cause}`);
  const record = await createOperationSuspensions({ dataDirectory: w.dataDirectory, now: Date.now }).latest(operationId);
  assert.deepEqual({ state: record?.state, operationId: record?.operationId, cause: record?.cause }, { state: 'suspended', operationId, cause: state[0].cause }, label);
  return record;
}

/** A clean rerun of `w`'s command in this process, which was never stopped: `{ w, stdout, error }` over a world of the same directory. */
async function rerun(t, w) {
  const again = await commandWorld(t, { dataDirectory: w.dataDirectory });
  try { return { w: again, stdout: await again.run(), error: null }; } catch (error) { return { w: again, stdout: '', error }; }
}

/** The real dispatcher's `listing publish` over `w`'s data directory and world, in this process: `{ w, status, stderr }`. */
async function mainRerun(t, w) {
  const again = await commandWorld(t, { dataDirectory: w.dataDirectory });
  const stdout = sink(), stderr = sink();
  const run = (input) => runListingPublish({ ...input, authorize: again.authorize, ...again.evidence(), readPackagedListingEvidence: null, fetchImpl: again.node.fetch,
    historyScanner: again.historyScanner });
  const status = await main(['listing', 'publish', '--data-dir', w.dataDirectory], { stdout, stderr, identity: fixtureIdentity, commands: { 'listing publish': { run } } });
  return { w: again, status, stderr: stderr.text };
}

/**
 * Asserts that a clean rerun of `w` publishes stage 5 with exactly the `added` key signatures, CREATE signatures and node
 * confirmations and broadcasts (each 0 when not given), and that a second rerun signs and sends nothing.
 */
async function assertRerunCompletes(t, w, added, label) {
  const before = effectsOf(w);
  const { w: again, error } = await rerun(t, w);
  assert.equal(error, null, `${label}: ${error?.code} ${error?.detail} ${error?.message}`);
  assert.equal((await storedStages(again)).length, 5, `${label}: stage 5`);
  const expected = { presentation: added.presentation ?? 0, listing: added.listing ?? 0, creates: added.creates ?? 0, confirms: before.confirms + (added.confirms ?? 0),
    broadcasts: before.broadcasts + (added.broadcasts ?? 0) };
  assert.deepEqual(effectsOf(again), expected, label);
  await again.run();
  assert.deepEqual(effectsOf(again), expected, `${label}: the repeat signs and sends nothing`);
}

/** Asserts that a KILL at the cut of `options` refuses plainly and records exactly one suspension, of `operationOf(w)`. */
async function assertKillSuspends(t, options, operationOf, label) {
  const { w, outcome } = await cutAt(t, { ...options, cut: 'kill' });
  assert.equal(markedStop(outcome), false, `${label}: KILL is the plain seller_stopped: ${JSON.stringify(outcome)}`);
  return { w, outcome, record: await assertOneKillSuspension(w, await operationOf(w), `${label} KILL`) };
}
const presentationOf = async (w) => presentationOperation((await storedStages(w))[0]);
const listingOf = async (w) => listingOperation((await storedStages(w))[2].draft);
const createOf = async (w) => createOperation(w, await storedLogicalAddress(w));

/** The Listing CREATE history of `w`'s stored stage 4, read through freshly opened effects. */
async function createHistory(t, w) {
  const reader = await commandWorld(t, { dataDirectory: w.dataDirectory });
  const opened = await openedPublication(reader);
  try { return await opened.effects.readCreateHistory(await storedLogicalAddress(w)); } finally { await opened.close(); }
}
/** The states of the Listing CREATE history of `w`'s stored stage 4. */
const createStates = async (t, w) => (await createHistory(t, w)).records.map((record) => record.state);

/** The number of kit stop reads made before `w`'s presentation signature, from a publication of it that never stops. */
async function kitReadsBeforePresentation(t) {
  let reads = 0, atSignature = null;
  const w = await commandWorld(t, { onKeySign: (kind) => { if (kind === 'presentation') atSignature ??= reads; } });
  await storeIntent(w);
  const kitRead = (stack) => !stack.includes('approval-hold.mjs') && !stack.includes('create-pass.mjs') && !stack.includes('/dacs-client/');
  const opened = await openedPublication(w, { isStopped: () => { if (kitRead(new Error().stack)) reads += 1; return false; } });
  try { await opened.effects.signPresentation(opened.intent); } finally { await opened.close(); }
  return atSignature;
}

test('SIGINT and SIGTERM make the Listing kit stopCheck answer false, then the local hook refuses with HOST_CLOSED; publisher and wallet final stop refuse with HOST_CLOSED and latest(operationId) stays null', async (t) => {
  // A signal while the kit boundary's stop read is awaited: the read answers false, so the local hook right after it is the first
  // to refuse, with the mark and never as stop_check_failed.
  for (const signal of ['SIGINT', 'SIGTERM']) {
    const { w, child, outcome } = await cutAt(t, { flow: 'presentation', read: 'kit', nth: 1, window: 'pending', cut: 'signal', signal });
    assert.deepEqual({ code: outcome.code, reason: outcome.reason }, { code: 'seller_stopped', reason: HOST_CLOSED }, `${signal}: ${JSON.stringify(outcome)}`);
    assert.equal([outcome, ...outcome.causes].some((error) => error.code === 'stop_check_failed'), false, signal);
    assert.equal(outcome.keySignatures.presentation, 0, signal);
    assert.equal(child.stderr.includes('seller-suspension:'), false, signal);
    await assertNoSuspension(w, [presentationOperation((await storedStages(w))[0])], signal);
  }
  // A stop after the last kit read before the presentation signature answered false: the pass's current authorization sees it first.
  const last = await kitReadsBeforePresentation(t);
  const first = await cutAt(t, { flow: 'presentation', read: 'kit', nth: last, window: 'after', depth: AFTER_CHECK_DEPTH, cut: 'signal' });
  assert.deepEqual({ code: first.outcome.code, detail: first.outcome.detail, reason: first.outcome.reason },
    { code: 'seller_stopped', detail: 'listing-command-stopped', reason: HOST_CLOSED }, JSON.stringify(first.outcome));
  assert.equal(first.outcome.keySignatures.presentation, 0);
  await assertNoSuspension(first.w, [presentationOperation((await storedStages(first.w))[0])], 'current authorization');
  // A signal while the wallet's final stop read is awaited before the CREATE signature: that final stop itself refuses, so the
  // wallet's synchronous gate never runs its local hook; it refuses with the mark, as no suspension records it, and nothing is
  // signed. The publisher's core reports the refused CREATE as an indeterminate publication caused by the gate's refusal.
  const wallet = await cutAt(t, { flow: 'publish', read: 'wallet-final', nth: 1, window: 'pending', cut: 'signal', signal: 'SIGTERM' });
  assert.ok(wallet.outcome.causes.some((cause) => cause.message.startsWith('seller_stopped: the effect gate refused')), JSON.stringify(wallet.outcome));
  assert.equal(wallet.outcome.gateHookRuns, 0, 'the wallet\'s final stop refused before its gate ran the local hook');
  assert.deepEqual({ transactions: wallet.outcome.transactions, confirms: wallet.outcome.confirms, broadcasts: wallet.outcome.broadcasts }, { transactions: 0, confirms: 0, broadcasts: 0 });
  const [intent, , { draft }] = await storedStages(wallet.w);
  const logicalAddress = logicalListingAddress(attachListingSignature(draft, (await storedStages(wallet.w))[3].signature.value));
  await assertNoSuspension(wallet.w, [presentationOperation(intent), listingOperation(draft), createOperation(wallet.w, logicalAddress)], 'wallet final stop');
});

testTwoSided('a Listing interrupted after signing and again at broadcast keeps one CREATE and its signed claims', async (t) => {
  const child = fileURLToPath(new URL('./helpers/listing-publish-command-child.mjs', import.meta.url));
  const link = { username: 'a.example.com', recordedAt: 1_700_000_000_000, sourceTransaction: { txHash: '1'.repeat(64), blockNumber: 10 } };
  for (const changed of [[{ ...link, recordedAt: link.recordedAt + 1 }], [], null]) {
    const first = await commandWorld(t);
    const { dataDirectory, config } = first;
    writeConfig(dataDirectory, { ...config, ownCredentials: ['domain:a.example.com'] });
    const interrupt = (at) => {
      const options = { at, requests: 4, links: [link] };
      const result = spawnSync(process.execPath, [child, 'kill', dataDirectory, JSON.stringify(options)], { encoding: 'utf8', timeout: CHILD_TIMEOUT_MS });
      assert.equal(result.signal, 'SIGKILL', result.stderr + result.stdout);
    };
    interrupt('signed-create');
    assert.deepEqual(effectsOf(first), NOTHING);
    const signed = await storedStages(first);
    assert.equal(signed.length, 4);
    const { signed: { tx } } = await createHistory(t, first);
    interrupt('broadcast-applied');
    const again = await commandWorld(t, { dataDirectory });
    const account = serveDomainLinks(again.node, changed);
    const sent = { ...NOTHING, confirms: 1, broadcasts: 1 };
    assert.deepEqual(effectsOf(again), sent);
    assert.equal(again.node.broadcasts[0].hash, tx.hash);
    for (let run = 0; run < 2; run++) {
      assert.match(await again.run(), /^listing: /);
      const published = await storedStages(again);
      assert.deepEqual(published.slice(0, 4), signed);
      assert.deepEqual(published[4].listing.seller.identity.claims, signed[0].unsignedIdentityBundle.claims);
      assert.equal(account.reads, 0);
      assert.deepEqual(effectsOf(again), sent);
    }
  }
});

testTwoSided('a stop before saving publication preserves the sent claims through readback and repeat publication', async (t) => {
  const { dataDirectory, config } = await commandWorld(t);
  const links = [{ username: 'a.example.com', recordedAt: 1_700_000_000_000, sourceTransaction: { txHash: '1'.repeat(64), blockNumber: 10 } }];
  writeConfig(dataDirectory, { ...config, ownCredentials: ['domain:a.example.com'] });
  const child = fileURLToPath(new URL('./helpers/listing-publish-command-child.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [child, 'kill', dataDirectory, JSON.stringify({ at: 'stage5', links })],
    { encoding: 'utf8', timeout: CHILD_TIMEOUT_MS });
  assert.equal(result.signal, 'SIGKILL', result.stderr);
  const again = await commandWorld(t, { dataDirectory });
  const account = serveDomainLinks(again.node, null), stages = await storedStages(again);
  assert.equal(stages.length, 4);
  const sent = effectsOf(again);
  assert.deepEqual(sent, { ...NOTHING, confirms: 1, broadcasts: 1 });
  for (let run = 0; run < 2; run++) {
    assert.match(await again.run(), /^listing: /);
    const published = await storedStages(again);
    assert.deepEqual(published.slice(0, 4), stages);
    assert.deepEqual(published[4].listing.seller.identity.claims, stages[0].unsignedIdentityBundle.claims);
    assert.equal(account.reads, 0);
    assert.deepEqual(again.asked, []);
    assert.deepEqual(effectsOf(again), sent);
  }
});

test('a Listing publish stopped by the command resumes once from retained stages and lane history in a new process without another signature or an unsafe resend', async (t) => {
  // An unsent signed CREATE: the stop withholds its first confirmation, so the rerun confirms the retained bytes and sends them once.
  const unsent = await cutAt(t, { flow: 'publish', read: 'client-held', after: 'transaction', nth: 3, window: 'pending', cut: 'signal' });
  assert.deepEqual(await createStates(t, unsent.w), ['signed', 'confirm-started', 'confirm-withheld']);
  await assertNoSuspension(unsent.w, [await createOf(unsent.w)], 'unsent');
  await assertRerunCompletes(t, unsent.w, { confirms: 1, broadcasts: 1 }, 'unsent signed CREATE');
  // An acknowledged confirmation: the stop withholds the broadcast, so the rerun asks the node to confirm again before its one send.
  const confirmed = await cutAt(t, { flow: 'publish', read: 'client-held', after: 'transaction', nth: 5, window: 'pending', cut: 'signal', signal: 'SIGTERM' });
  const states = await createStates(t, confirmed.w);
  assert.ok(states.includes('confirm-acknowledged') && states.at(-1) === 'dispatch-withheld', states.join(','));
  await assertNoSuspension(confirmed.w, [await createOf(confirmed.w)], 'confirmed');
  await assertRerunCompletes(t, confirmed.w, { confirms: 1, broadcasts: 1 }, 'acknowledged confirmation');
  // An earlier possible broadcast: the stop lands while the node's answer is held, so the rerun only reads the Listing back.
  const sent = await cutAt(t, { flow: 'publish', read: 'broadcastTx', cut: 'signal' });
  assert.equal(sent.outcome.broadcasts, 1);
  await assertNoSuspension(sent.w, [await createOf(sent.w)], 'sent');
  await assertRerunCompletes(t, sent.w, {}, 'possible broadcast');
});

test('Listing stop adapters preserve KILL and ordinary stop-check failures while an operator signal remains distinguishable', async (t) => {
  // KILL and a signal together: KILL wins at the kit boundary and at the wallet's final stop before the CREATE signature.
  const atKit = await cutAt(t, { flow: 'presentation', read: 'kit', nth: 2, window: 'pending', cut: 'both' });
  assert.deepEqual({ code: atKit.outcome.code, reason: atKit.outcome.reason }, { code: 'seller_stopped', reason: null }, JSON.stringify(atKit.outcome));
  await assertOneKillSuspension(atKit.w, await presentationOf(atKit.w), 'KILL and signal at the kit boundary');
  const atWallet = await cutAt(t, { flow: 'publish', read: 'wallet-final', nth: 1, window: 'pending', cut: 'both' });
  assert.equal(atWallet.outcome.transactions, 0);
  await assertOneKillSuspension(atWallet.w, await createOf(atWallet.w), 'KILL and signal at the wallet final stop');
  // KILL seen by the client boundary's check of a withheld confirmation: the request's refusal records one plain suspension.
  const atClient = await assertKillSuspends(t, { flow: 'publish', read: 'client-held', after: 'transaction', nth: 3, window: 'pending' }, createOf, 'client check');
  assert.deepEqual({ transactions: atClient.outcome.transactions, confirms: atClient.outcome.confirms }, { transactions: 1, confirms: 0 });
  // KILL that cannot be read, or a data directory that is not one, counts as KILL, never as the command's signal.
  const w = await commandWorld(t);
  writeFileSync(join(w.parent, 'TEST-not-a-directory'), '');
  // The check runs after the command was asked to stop: a readable data directory without KILL refuses with the command's own
  // marked stop, and an unreadable one answers true like KILL.
  assert.deepEqual(earlyChecksAfterStop([w.dataDirectory, join(w.parent, 'TEST-missing'), join(w.parent, 'TEST-not-a-directory')]),
    [{ code: 'seller_stopped', reason: HOST_CLOSED }, { answer: true }, { answer: true }]);
  // With no signal, a stop check that throws, rejects or answers a non-boolean keeps its own outcome: at the kit boundary its own
  // code; at the wallet's final stop the error itself, which carries no stop code and is not recorded, or stop_check_invalid,
  // which is recorded as the CREATE's suspension.
  const answers = { throws: [() => { throw new Error('TEST the stop check failed'); }, 'stop_check_failed', null],
    rejects: [async () => { throw new Error('TEST the stop check failed'); }, 'stop_check_failed', null], invalid: [() => 'TEST-yes', 'stop_check_invalid', 'stop_check_invalid'] };
  for (const [label, [answer, code, walletRecord]] of Object.entries(answers)) {
    const kit = await commandWorld(t);
    await storeIntent(kit);
    const kitOpened = await openedPublication(kit, { isStopped: answer });
    try {
      await assert.rejects(kitOpened.effects.signPresentation(kitOpened.intent), (error) => error.code === code && !Object.hasOwn(error, 'reason'), label);
    } finally { await kitOpened.close(); }
    const wallet = await commandWorld(t);
    await storeIntent(wallet);
    const isStopped = createStopCheck(wallet.dataDirectory);
    const finalStopRead = (stack) => stack.includes('create-pass.mjs') && !stack.includes('approval-hold.mjs');
    const walletOpened = await openedPublication(wallet, { isStopped: () => (finalStopRead(new Error().stack) ? answer() : isStopped()) });
    try {
      await walletOpened.effects.signPresentation(walletOpened.intent);
      await assert.rejects(walletOpened.effects.publisher(await storeDraft(wallet)), undefined, label);
    } finally { await walletOpened.close(); }
    assert.equal(wallet.signatures.length, 0, `${label}: no CREATE signature`);
    const state = await suspensionState(wallet.dataDirectory);
    assert.deepEqual(state.map((item) => [item.operationId, item.cause]), walletRecord === null ? [] : [[await createOf(wallet), walletRecord]], `${label}: ${JSON.stringify(state)}`);
  }
});

test('a KILL during Listing publish records one plain seller_stopped suspension using the supplied clock, read back by `latest(operationId)` with that clock\'s `observedAt`, and refuses the rerun', async (t) => {
  const FIXED_NOW = Date.parse('2026-01-02T03:04:05.000Z');
  const w = await commandWorld(t);
  const intent = await storeIntent(w);
  const isStopped = createStopCheck(w.dataDirectory);
  let kitReads = 0;
  // KILL is written while the second kit stop read of the presentation pass runs.
  const killing = () => {
    const stack = new Error().stack;
    if (!['/dacs-client/', 'create-pass.mjs', 'approval-hold.mjs'].some((caller) => stack.includes(caller))) {
      kitReads += 1;
      if (kitReads === 2) writeFileSync(join(w.dataDirectory, 'KILL'), '');
    }
    return isStopped();
  };
  const opened = await openedPublication(w, { isStopped: killing, now: () => FIXED_NOW });
  try {
    await assert.rejects(opened.effects.signPresentation(opened.intent), (error) => error.code === 'seller_stopped' && !Object.hasOwn(error, 'reason'));
  } finally { await opened.close(); }
  const operationId = presentationOperation(intent);
  const record = await assertOneKillSuspension(w, operationId, 'KILL');
  assert.equal(record.cause, 'seller_stopped');
  assert.equal(record.observedAt, FIXED_NOW, 'the suspension carries the supplied clock\'s time');
  rmSync(join(w.dataDirectory, 'KILL'));
  const refused = await rerun(t, w);
  assert.deepEqual({ code: refused.error?.code, cause: refused.error?.cause }, { code: 'seller_stopped', cause: 'operation_suspended' });
  assert.deepEqual(effectsOf(refused.w), NOTHING, 'the suspended rerun signs and sends nothing');
  assert.equal((await createOperationSuspensions({ dataDirectory: w.dataDirectory, now: Date.now }).latest(operationId))?.state, 'suspended', 'removing KILL clears nothing');
});

test('before a Listing publication signature, SIGINT refuses without suspension, a fresh rerun completes once, and KILL at that cut ends as it does without this change', async (t) => {
  const last = await kitReadsBeforePresentation(t);
  const cuts = {
    presentation: [{ flow: 'publish', read: 'kit', nth: last, window: 'pending' }, presentationOf, ONE_OF_EACH],
    listing: [{ flow: 'publish', read: 'kit', after: 'presentation', nth: 2, window: 'pending' }, listingOf, { listing: 1, creates: 1, confirms: 1, broadcasts: 1 }],
    create: [{ flow: 'publish', read: 'wallet-final', nth: 1, window: 'pending' }, createOf, { creates: 1, confirms: 1, broadcasts: 1 }],
  };
  for (const [label, [cut, operationOf, added]] of Object.entries(cuts)) {
    const { w, child, outcome } = await cutAt(t, { ...cut, cut: 'signal', signal: 'SIGINT' });
    if (label === 'create') assert.equal(outcome.gateHookRuns, 0, `${label}: the wallet's final stop refused first`);
    else assert.ok(markedStop(outcome), `${label}: ${JSON.stringify(outcome)}`);
    const signed = { presentation: outcome.keySignatures.presentation, listing: outcome.keySignatures.listing, create: outcome.transactions };
    assert.equal(signed[label], 0, `${label}: no signature after the stop`);
    assert.equal(child.stderr.includes('seller-suspension:'), false, label);
    await assertNoSuspension(w, [await operationOf(w)], label);
    await assertRerunCompletes(t, w, added, label);
    await assertKillSuspends(t, cut, operationOf, label);
  }
  // KILL written after the wallet's first final stop read answered false, before the CREATE signature: the gate's own synchronous
  // check refuses with write-fee-cap, nothing is signed or sent, and no suspension is recorded.
  const killed = await cutAt(t, { flow: 'publish', read: 'wallet-final', nth: 1, window: 'after', cut: 'kill' });
  assert.equal(markedStop(killed.outcome), false, JSON.stringify(killed.outcome));
  assert.ok(killed.outcome.causes.some((error) => error.message.startsWith('write-fee-cap')), JSON.stringify(killed.outcome));
  assert.deepEqual({ transactions: killed.outcome.transactions, confirms: killed.outcome.confirms, broadcasts: killed.outcome.broadcasts, gateHookRuns: killed.outcome.gateHookRuns },
    { transactions: 0, confirms: 0, broadcasts: 0, gateHookRuns: 1 });
  await assertNoSuspension(killed.w, [await createOf(killed.w)], 'KILL before the CREATE signature');
});

test('after the Listing and CREATE signatures before CREATE transmission, SIGTERM retains signed bytes without suspension, a fresh rerun completes once, and KILL at that cut suspends', async (t) => {
  const cut = { flow: 'publish', read: 'client-held', after: 'transaction', nth: 3, window: 'pending' };
  const { w, outcome } = await cutAt(t, { ...cut, cut: 'signal', signal: 'SIGTERM' });
  assert.deepEqual({ listing: outcome.keySignatures.listing, transactions: outcome.transactions, confirms: outcome.confirms, broadcasts: outcome.broadcasts },
    { listing: 1, transactions: 1, confirms: 0, broadcasts: 0 });
  assert.deepEqual(await createStates(t, w), ['signed', 'confirm-started', 'confirm-withheld'], 'the signed bytes are retained and nothing was sent');
  await assertNoSuspension(w, [await createOf(w)], 'SIGTERM');
  await assertRerunCompletes(t, w, { confirms: 1, broadcasts: 1 }, 'retained signed bytes');
  await assertKillSuspends(t, cut, createOf, 'before transmission');
});

test('while a CREATE confirmation node call is awaited, SIGINT refuses without suspension after a usable acknowledgement, a fresh rerun completes once, and KILL at that cut suspends', async (t) => {
  const { w, outcome } = await cutAt(t, { flow: 'publish', read: 'confirmTx', cut: 'signal' });
  assert.deepEqual({ confirms: outcome.confirms, broadcasts: outcome.broadcasts }, { confirms: 1, broadcasts: 0 }, 'refused before the broadcast');
  const states = await createStates(t, w);
  assert.ok(states.includes('confirm-acknowledged') && !states.includes('dispatch-acknowledged'), states.join(','));
  await assertNoSuspension(w, [await createOf(w)], 'confirmation answer');
  await assertRerunCompletes(t, w, { confirms: 1, broadcasts: 1 }, 'fresh confirmation, one broadcast');
  // The paired window: a signal while the wallet's final stop of the confirmation request is read refuses at that final stop. The
  // wallet records only its host's local admission refusal as not sent, so this pass is recorded unknown; no suspension is
  // recorded, and the rerun refuses the confirmation as unresolved and sends and signs nothing.
  const paired = await cutAt(t, { flow: 'publish', read: 'wallet-final', after: 'transaction', nth: 1, window: 'pending', cut: 'signal' });
  assert.equal(paired.outcome.gateHookRuns, 0, 'the wallet\'s final stop refused first');
  assert.equal((await createStates(t, paired.w)).at(-1), 'confirm-unknown');
  await assertNoSuspension(paired.w, [await createOf(paired.w)], 'paired');
  const before = effectsOf(paired.w);
  const unresolved = await rerun(t, paired.w);
  assert.deepEqual({ code: unresolved.error?.code, detail: unresolved.error?.detail }, { code: 'listing_publication_unresolved', detail: 'confirmation-unknown' });
  assert.deepEqual(effectsOf(unresolved.w), before, 'the unresolved rerun signs and sends nothing');
  await assertKillSuspends(t, { flow: 'publish', read: 'confirmTx' }, createOf, 'confirmation answer');
});

test('after CREATE transmission before Listing readback, SIGTERM refuses without suspension, a fresh rerun reads back once, and KILL at that cut suspends', async (t) => {
  const { w, child, outcome } = await cutAt(t, { flow: 'publish', read: 'broadcastTx', cut: 'signal', signal: 'SIGTERM' });
  assert.equal(outcome.broadcasts, 1);
  assert.ok(markedStop(outcome) || outcome.message !== undefined, `the accepted broadcast is not reported published: ${JSON.stringify(outcome)}`);
  assert.equal((await createStates(t, w)).at(-1), 'dispatch-acknowledged', 'the acknowledgement stays recorded');
  assert.equal(child.stderr.includes('seller-suspension:'), false);
  const reader = await commandWorld(t, { dataDirectory: w.dataDirectory });
  const opened = await openedPublication(reader);
  let hash;
  try { hash = (await opened.effects.readCreateHistory(await storedLogicalAddress(w))).signed.tx.hash; } finally { await opened.close(); }
  const operations = [await createOf(w), recoveryKeyOf(hash)];
  await assertNoSuspension(w, operations, 'after the broadcast');
  await assertRerunCompletes(t, w, {}, 'readback only');
  await assertNoSuspension(w, operations, 'after the rerun');
  const killed = await assertKillSuspends(t, { flow: 'publish', read: 'broadcastTx' }, createOf, 'broadcast answer');
  assert.equal(killed.outcome.broadcasts, 1, 'KILL sends nothing again');

  // The retained CREATE's read-time resend, with the wallet's stop check refusing as it does for the command's signal before the
  // recovery pass and again after its authorization: nothing is resent and the recovery id is not suspended.
  const signedTransaction = { hash: 'a'.repeat(64), content: { type: 'storageProgram', data: ['storageProgram', { metadata: { logicalAddress: 'TEST-listing',
    artifactBinding: { authority: 'TEST-authority', logicalAddress: 'TEST-listing', writer: 'TEST-claim' } } }] } };
  const marked = () => Object.assign(new WireError('seller_stopped', 503, 'listing-command-stopped'), { reason: HOST_CLOSED });
  for (const [label, stopAt, stopError, recorded] of [['before the pass', 1, marked, 0], ['after the authorization', 2, marked, 0],
    ['an unmarked failure', 1, () => new Error('TEST the stop check failed'), 1]]) {
    const queued = [], passes = [];
    let reads = 0;
    const runCreate = Object.assign(async () => { passes.push(label); return { resent: true }; }, { recordStoppedBeforePass: (stop) => queued.push(stop) });
    const recovery = createRetainedCreateRecovery({ journal: { withWalletLock: (key, work) => work(), get: async () => null, put: async () => {} },
      sourceCapability: { demoArtifactPublication: { authority: 'TEST-authority' }, recoverStorageWrite: async () => ({ resent: true }) }, runCreate,
      stopped: () => { reads += 1; if (reads === stopAt) throw stopError(); return false; }, qualify: async () => {}, signRpc: async () => 'TEST-signature',
      claim: 'TEST-claim', keyFor: (address) => `demo/artifact/${address}`, projectionAuthentic: () => true, lane: 'seller-wallet', canResend: async () => true });
    await recovery.resendIfEligible(signedTransaction.hash, signedTransaction, { disposition: 'pending' }, { resend: true, refused: false, authorizeResend: async () => true,
      currentAuthorization: () => true });
    assert.deepEqual({ reads, passes: passes.length, queued: queued.length }, { reads: stopAt, passes: 0, queued: recorded }, label);
    if (recorded) assert.deepEqual(queued[0], { operationId: recoveryKeyOf(signedTransaction.hash), cause: 'stop_check_failed' }, label);
  }
});

// SIGTERM while the client decides whether to hold the Listing CREATE it has just recorded signed: `signed` then `signed-held`.
const CLIENT_HELD = Object.freeze({ flow: 'publish', read: 'client-held', after: 'transaction', nth: 1, window: 'pending', cut: 'signal', signal: 'SIGTERM' });
// The Listing CREATE's whole signed debit, in OS: the 1 DEM network fee the wallet fills in, plus the storage fee and the SDK gas
// the CREATE's own edits remove from the sender.
const LISTING_CREATE_DEBIT_OS = '3000000000';
const EMPTY_CREATE_HISTORY = Object.freeze({ signed: null, records: [], submission: null });
const isRetainedSignature = (error) => error.code === 'listing_publication_held' && error.detail === 'retained-signature';

/** A world whose first run the client held right after it recorded the Listing CREATE signed, with that run's checks made. */
async function clientHeld(t) {
  const held = await cutAt(t, CLIENT_HELD);
  assert.deepEqual({ transactions: held.outcome.transactions, confirms: held.outcome.confirms, broadcasts: held.outcome.broadcasts }, { transactions: 1, confirms: 0, broadcasts: 0 });
  assert.deepEqual(await createStates(t, held.w), ['signed', 'signed-held']);
  await assertNoSuspension(held.w, [await createOf(held.w)], 'signed-held');
  return held.w;
}

test('a clean rerun after the client held the Listing CREATE it had just signed asks one approval for the identical retained bytes and debit, confirms and broadcasts those bytes once with no new signature and publishes stage 5, and a third run does nothing', async (t) => {
  const first = await clientHeld(t);
  const { tx } = (await createHistory(t, first)).signed, before = effectsOf(first);
  const { w, error } = await rerun(t, first);
  assert.equal(error, null, `${error?.code} ${error?.detail} ${error?.message}`);
  assert.equal((await storedStages(w)).length, 5, 'stage 5 after the authenticated readback');
  const sentOnce = { ...NOTHING, confirms: before.confirms + 1, broadcasts: before.broadcasts + 1 };
  assert.deepEqual(effectsOf(w), sentOnce, 'one node confirmation and one broadcast, and no new signature');
  const chain = JSON.parse(readFileSync(chainFile(w.dataDirectory), 'utf8'));
  assert.deepEqual([chain.confirms.at(-1), chain.broadcasts.at(-1)], [tx, tx], 'the node was sent the identical retained bytes');
  assert.equal(w.asked.length, 1, 'one approval prompt, not the first run\'s recorded one');
  const { content } = w.asked[0].request;
  assert.deepEqual({ hash: content.hash, nonce: content.nonce, debit: content.debit }, { hash: tx.hash, nonce: tx.content.nonce, debit: { totalOs: LISTING_CREATE_DEBIT_OS } });
  await w.run();
  assert.deepEqual(effectsOf(w), sentOnce, 'a third run signs and sends nothing');
  assert.equal(w.asked.length, 1, 'and asks nothing');
});

test('a crash right after the client durably held the Listing CREATE it had just signed leaves no dispatch mark, and one clean rerun asks one approval, confirms and broadcasts the identical retained bytes once, signs nothing new and publishes stage 5', async (t) => {
  const w = await commandWorld(t);
  await storeIntent(w);
  const crashed = await runStopChild(w, { ...CLIENT_HELD, exit: 'signedHeld' });
  assert.deepEqual({ code: crashed.code, signal: crashed.signal, exited: crashed.result?.exited }, { code: 0, signal: null, exited: true }, crashed.stderr);
  assert.deepEqual({ transactions: crashed.result.transactions, confirms: crashed.result.confirms, broadcasts: crashed.result.broadcasts, asked: crashed.result.asked },
    { transactions: 1, confirms: 0, broadcasts: 0, asked: 1 }, 'the crashed run signed the CREATE once, asked its approval once and sent nothing');
  assert.deepEqual(await createStates(t, w), ['signed', 'signed-held'], 'the signed bytes and the hold are durable, with no dispatch mark');
  const { tx } = (await createHistory(t, w)).signed, before = effectsOf(w);
  assert.equal(before.creates, 0, 'the parent world signed nothing');
  const { w: again, error } = await rerun(t, w);
  assert.equal(error, null, `${error?.code} ${error?.detail} ${error?.message}`);
  assert.equal((await storedStages(again)).length, 5, 'stage 5 after the authenticated readback');
  const sentOnce = { ...NOTHING, confirms: before.confirms + 1, broadcasts: before.broadcasts + 1 };
  assert.deepEqual(effectsOf(again), sentOnce, 'one node confirmation and one broadcast, and no new signature');
  const chain = JSON.parse(readFileSync(chainFile(again.dataDirectory), 'utf8'));
  assert.deepEqual([chain.confirms, chain.broadcasts].map((sent) => sent.length), [1, 1]);
  assert.deepEqual([chain.confirms[0], chain.broadcasts[0]], [tx, tx], 'the node was sent the identical retained bytes');
  assert.equal(again.asked.length, 1, 'one approval prompt');
  const { content } = again.asked[0].request;
  assert.deepEqual({ hash: content.hash, nonce: content.nonce, debit: content.debit }, { hash: tx.hash, nonce: tx.content.nonce, debit: { totalOs: LISTING_CREATE_DEBIT_OS } });
  assert.equal((await createHistory(t, w)).signed.tx.hash, tx.hash, 'the retained CREATE is the one the crashed run signed');
  await again.run();
  assert.deepEqual(effectsOf(again), sentOnce, 'a third run signs and sends nothing');
  assert.equal(again.asked.length, 1, 'and asks nothing');
});

test('a declined approval of the resumed send, and an approval the operator\'s stop withdraws before the send, confirm and broadcast nothing and leave the Listing CREATE unsent', async (t) => {
  const declined = await clientHeld(t), before = effectsOf(declined);
  const again = await commandWorld(t, { dataDirectory: declined.dataDirectory });
  again.answer = false;
  await assert.rejects(again.run(), (error) => error.code === 'listing_publication_held' && error.detail === 'not-authorized');
  assert.equal(again.asked.length, 1, 'one approval prompt');
  assert.deepEqual(effectsOf(again), { ...NOTHING, confirms: before.confirms, broadcasts: before.broadcasts }, 'declined: nothing confirmed or broadcast');
  assert.deepEqual(await createStates(t, again), ['signed', 'signed-held'], 'declined: the held pass is kept as it was');

  const withdrawn = await clientHeld(t);
  const stopped = await runStopChild(withdrawn, { flow: 'retained', signedHeld: true, read: 'wallet-final', nth: 1, window: 'pending', cut: 'signal' });
  assert.equal(stopped.code, 0, stopped.stderr);
  assert.deepEqual({ cut: stopped.result.cut, asked: stopped.result.asked, confirms: stopped.result.confirms, broadcasts: stopped.result.broadcasts },
    { cut: true, asked: 1, confirms: 0, broadcasts: 0 }, JSON.stringify(stopped.result));
  assert.ok(markedStop(stopped.result), `the operator's stop refused the send: ${JSON.stringify(stopped.result)}`);
  // The stop lands at the wallet's final check of the confirmation request. The wallet records only its host's local admission
  // refusal as not sent, so this pass is recorded confirm-unknown and a rerun refuses it as unresolved and sends nothing.
  assert.deepEqual((await createStates(t, withdrawn)).slice(2), ['signed', 'confirm-started', 'confirm-unknown']);
  const after = await rerun(t, withdrawn);
  assert.deepEqual({ code: after.error?.code, detail: after.error?.detail }, { code: 'listing_publication_unresolved', detail: 'confirmation-unknown' });
  assert.equal(after.w.asked.length, 0, 'withdrawn: no approval is asked again');
  assert.deepEqual(effectsOf(after.w), NOTHING, 'withdrawn: nothing is signed, confirmed or broadcast');
});

test('a crash while the node holds the resumed send\'s broadcast leaves its dispatch start unpaired: a rerun only reads back and, with nothing on chain, refuses listing_publication_unresolved with no approval, signature, confirmation or broadcast', async (t) => {
  const held = await clientHeld(t);
  const crashed = await runStopChild(held, { flow: 'retained', signedHeld: true, exit: 'broadcastTx' });
  assert.deepEqual({ code: crashed.code, exited: crashed.result?.exited, asked: crashed.result?.asked }, { code: 0, exited: true, asked: 1 }, crashed.stderr);
  assert.equal((await createStates(t, held)).at(-1), 'dispatch-started', 'the dispatch start is unpaired');
  const before = effectsOf(held);
  const { w, error } = await rerun(t, held);
  assert.equal(error?.code, 'listing_publication_unresolved', `${error?.code} ${error?.detail} ${error?.message}`);
  assert.equal(w.asked.length, 0, 'no approval is asked');
  assert.deepEqual(effectsOf(w), { ...NOTHING, confirms: before.confirms, broadcasts: before.broadcasts }, 'nothing is signed, confirmed or broadcast again');
});

test('a rerun over an unreadable client history after the client held the Listing CREATE refuses listing_publication_unresolved with history-unavailable and asks, signs, confirms and broadcasts nothing', async (t) => {
  const held = await clientHeld(t);
  const { signed } = await createHistory(t, held), before = effectsOf(held);
  // A record whose body does not match its key makes the client's history reader refuse the whole lane.
  const journal = openDurableWalletJournal({ path: join(held.dataDirectory, COMPOSITION_JOURNAL), mode: 'open' });
  try { await journal.put(`eb/${encodeURIComponent(signed.lane)}/${signed.artifactHash}/p9/confirm-started`, { TEST: 'not a history record' }); } finally { journal.close(); }
  const { w, error } = await rerun(t, held);
  assert.deepEqual({ code: error?.code, detail: error?.detail }, { code: 'listing_publication_unresolved', detail: 'history-unavailable' });
  assert.equal(w.asked.length, 0, 'no approval is asked');
  assert.deepEqual(effectsOf(w), { ...NOTHING, confirms: before.confirms, broadcasts: before.broadcasts });
});

test('a presentation or Listing signature the kit held back right after making it is reused with no new key signature while no Listing CREATE is stored, then the CREATE takes its approval and one send', async (t) => {
  const retained = {
    listing: [{ flow: 'publish', read: 'kit', after: 'listing', nth: 1, window: 'pending', cut: 'signal' }, async (w) => listingOperation((await storedStages(w))[2].draft), listingOf,
      { creates: 1, confirms: 1, broadcasts: 1 }],
    presentation: [{ flow: 'presentation', read: 'kit', after: 'presentation', nth: 1, window: 'pending', cut: 'signal' }, async () => 'seller-listing', presentationOf,
      { listing: 1, creates: 1, confirms: 1, broadcasts: 1 }],
  };
  for (const [label, [cut, laneOf, operationOf, added]] of Object.entries(retained)) {
    const { w, outcome } = await cutAt(t, cut);
    assert.deepEqual({ transactions: outcome.transactions, confirms: outcome.confirms, broadcasts: outcome.broadcasts }, { transactions: 0, confirms: 0, broadcasts: 0 }, label);
    const operationId = await operationOf(w);
    const records = await createEffectHistory({ dataDirectory: w.dataDirectory }).read(await laneOf(w));
    assert.deepEqual(records.filter((record) => record.operationId === operationId).map((record) => record.state), ['signed', 'signed-held'], label);
    await assertNoSuspension(w, [operationId], label);
    if (label === 'listing') {
      // The CREATE history is read at the address the stored Listing has, derived from stage 1.
      const addresses = [];
      await assertRetainedKitSignaturesReusable({ dataDirectory: w.dataDirectory, stages: await storedStages(w), readCreateHistory: async (address) => { addresses.push(address); return EMPTY_CREATE_HISTORY; } });
      assert.deepEqual(addresses, [await storedLogicalAddress(w)]);
    }
    await assertRerunCompletes(t, w, added, label);
  }
});

test('a held kit signature is not reused when a Listing CREATE is stored or may have been sent, when the CREATE history cannot be read, when it differs from its stored step, or when its lane cannot be read', async (t) => {
  const { w } = await cutAt(t, { flow: 'presentation', read: 'kit', after: 'presentation', nth: 1, window: 'pending', cut: 'signal' });
  const stages = await storedStages(w);
  const reusable = (changes) => assertRetainedKitSignaturesReusable({ dataDirectory: w.dataDirectory, stages, readCreateHistory: async () => EMPTY_CREATE_HISTORY, ...changes });
  await reusable({});
  const histories = {
    'a stored CREATE': { ...EMPTY_CREATE_HISTORY, signed: { tx: { hash: 'a'.repeat(64) } }, records: [{ state: 'signed' }, { state: 'signed-held' }] },
    'a possible broadcast': { ...EMPTY_CREATE_HISTORY, signed: { tx: { hash: 'a'.repeat(64) } }, records: [{ state: 'signed' }, { state: 'dispatch-started' }] },
    'a broadcast answer': { ...EMPTY_CREATE_HISTORY, submission: 'accepted' },
  };
  for (const [label, history] of Object.entries(histories)) await assert.rejects(reusable({ readCreateHistory: async () => history }), isRetainedSignature, label);
  const unavailable = Object.assign(new Error('TEST history'), { code: 'listing_publication_unresolved', detail: 'history-unavailable' });
  await assert.rejects(reusable({ readCreateHistory: async () => { throw unavailable; } }), (error) => error === unavailable, 'an unreadable CREATE history');
  const changed = stages.map((record) => (record.stage === 2 ? { ...record, presentationSignature: 'A'.repeat(record.presentationSignature.length) } : record));
  await assert.rejects(reusable({ stages: changed }), isRetainedSignature, 'a stored presentation that differs');
  assert.deepEqual(effectsOf(w), NOTHING);

  // A kit signature lane that cannot be read holds, with the read error kept as the cause, also through the real dispatcher.
  const report = `${JSON.stringify({ code: 'listing_publication_held', detail: 'retained-signature' })}\n`;
  const unreadable = await commandWorld(t);
  await storeIntent(unreadable);
  const opened = await openedPublication(unreadable);
  try { await opened.effects.signPresentation(opened.intent); } finally { await opened.close(); }
  writeFileSync(join(unreadable.dataDirectory, 'effects', 'seller-listing', '00000001.json'), 'TEST not a record');
  await assert.rejects(assertRetainedKitSignaturesReusable({ dataDirectory: unreadable.dataDirectory, stages: await storedStages(unreadable), readCreateHistory: async () => EMPTY_CREATE_HISTORY }),
    (error) => isRetainedSignature(error) && error.cause?.code === 'eb_history_unavailable');
  const refused = await mainRerun(t, unreadable);
  assert.deepEqual({ status: refused.status, stderr: refused.stderr }, { status: 1, stderr: report });
  assert.deepEqual(effectsOf(refused.w), NOTHING);
});

test('a held Listing signature is not reused when a Listing CREATE is stored or may have been sent, when the CREATE history cannot be read, when its stored step differs or is missing, or when its lane cannot be read', async (t) => {
  const { w } = await cutAt(t, { flow: 'publish', read: 'kit', after: 'listing', nth: 1, window: 'pending', cut: 'signal' });
  const stages = await storedStages(w);
  const reusable = (changes) => assertRetainedKitSignaturesReusable({ dataDirectory: w.dataDirectory, stages, readCreateHistory: async () => EMPTY_CREATE_HISTORY, ...changes });
  await reusable({});
  const histories = {
    'a stored CREATE': { ...EMPTY_CREATE_HISTORY, signed: { tx: { hash: 'a'.repeat(64) } }, records: [{ state: 'signed' }, { state: 'signed-held' }] },
    'a possible broadcast': { ...EMPTY_CREATE_HISTORY, signed: { tx: { hash: 'a'.repeat(64) } }, records: [{ state: 'signed' }, { state: 'dispatch-started' }] },
    'a broadcast answer': { ...EMPTY_CREATE_HISTORY, submission: 'accepted' },
  };
  for (const [label, history] of Object.entries(histories)) await assert.rejects(reusable({ readCreateHistory: async () => history }), isRetainedSignature, label);
  const unavailable = Object.assign(new Error('TEST history'), { code: 'listing_publication_unresolved', detail: 'history-unavailable' });
  await assert.rejects(reusable({ readCreateHistory: async () => { throw unavailable; } }), (error) => error === unavailable, 'an unreadable CREATE history');
  const changed = stages.map((record) => (record.stage === 4 ? { ...record, signature: { ...record.signature, value: 'A'.repeat(record.signature.value.length) } } : record));
  await assert.rejects(reusable({ stages: changed }), isRetainedSignature, 'a stored Listing signature that differs');
  await assert.rejects(reusable({ stages: stages.filter((record) => record.stage !== 4) }), isRetainedSignature, 'a Listing signature with no stored step');
  assert.deepEqual(effectsOf(w), NOTHING);

  // A Listing signature lane that cannot be read holds, with the read error kept as the cause, also through the real dispatcher.
  writeFileSync(join(w.dataDirectory, 'effects', await listingOf(w), '00000001.json'), 'TEST not a record');
  await assert.rejects(reusable({}), (error) => isRetainedSignature(error) && error.cause?.code === 'eb_history_unavailable');
  const refused = await mainRerun(t, w);
  assert.deepEqual({ status: refused.status, stderr: refused.stderr }, { status: 1, stderr: `${JSON.stringify({ code: 'listing_publication_held', detail: 'retained-signature' })}\n` });
  assert.deepEqual(effectsOf(refused.w), NOTHING);
});

test('KILL at a publisher early check reaches the next boundary pass and records a suspension', async (t) => {
  // KILL and the command's signal both arrive right before the publisher's first early check: the early check lets KILL through,
  // and the Listing signature's pass records it at its first boundary.
  const { w, outcome } = await cutAt(t, { flow: 'publish', read: 'publisher', cut: 'both' });
  assert.deepEqual({ code: outcome.code, reason: outcome.reason, listing: outcome.keySignatures.listing }, { code: 'seller_stopped', reason: null, listing: 0 }, JSON.stringify(outcome));
  await assertOneKillSuspension(w, await listingOf(w), 'early KILL');
  assert.equal((await suspensionState(w.dataDirectory))[0].boundary, 'EB2');
  assert.deepEqual(earlyChecksAfterStop([w.dataDirectory]), [{ answer: true }], 'with KILL present the early check does not refuse, even after a stop request');
});
