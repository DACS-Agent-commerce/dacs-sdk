// A seller process killed inside a publish through the production port's own anchor, then restarted over the same data
// directory and chain: the stored intent before the wallet is asked, the wallet's answer before the anchor saves it, and the
// CREATE's resend before its confirmation and after its send. A forked child publishes and kills itself at the cut,
// writing its trace to a log first; the parent reads that log, restarts the world and counts effects across both processes.
// The first test shows, in this process, that each kill trigger runs at its own event and before what it precedes.
import { lostDeployment } from './helpers/lost-write-release-world.mjs';
import { losingNode, passWindow, reportDropped } from './helpers/lost-write-node.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { jsonResponse, privateDataDirectory, replayNode, settlingApproval } from './helpers/seller-node-wallet-world.mjs';
import { mnemonicSigner } from './helpers/seller-wallet-session-world.mjs';
import { assertOwnRefusal } from './helpers/seller-publish-trace.mjs';
import { listingWorld, publishListing } from './helpers/seller-publish-listing.mjs';
import { makeResendDue, mirrorSeededTry, seedPendingCreate } from './helpers/seller-publish-seeder.mjs';

const { effectBoundaryBinding, jobPassContext } = await import('../src/dacs/effect-boundary.mjs');

const CRASH_CHILD = new URL('./helpers/seller-publish-crash-child.mjs', import.meta.url);
// The events each authority read logs, one per call of the stages' reader.
const READ_CLASSES = Object.freeze(['kit-read', 'client-read', 'qualify-read', 'other-read', 'test-read']);
// What a CREATE or its resend does to the wallet and the node.
const CREATE_EFFECTS = Object.freeze(['approve', 'sign', 'rpc-sign', 'node:confirmTx', 'node:broadcastTx']);
// The events a CREATE pass makes; the stop check is left out, because the anchor's readback after the pass asks it too.
const PASS_EVENTS = new Set(['kit-read', 'client-read', 'qualify-read', 'ca', 'approve', 'settle', 'sign', 'rpc-sign', 'node:confirmTx', 'node:broadcastTx']);
// The answers the seeder gives for the seeded hash: a status read of a transaction the node does not know yet, a
// transaction read that finds nothing, and the numeric block-0 read in the exact envelope the recovery's binder takes.
const NOT_YET_KNOWN = Object.freeze({ result: 200, response: { state: 'unknown' }, require_reply: false, extra: '' });
const NOT_FOUND = Object.freeze({ result: 400, response: 'error', require_reply: false, extra: null });
const identityBlock = (chainIdentity) => ({ result: 200, response: { number: 0, status: 'confirmed', hash: chainIdentity }, require_reply: false, extra: '' });

const countOf = (events, name) => events.filter((event) => event === name).length;
const countsOf = (events) => Object.fromEntries(CREATE_EFFECTS.map((name) => [name, countOf(events, name)]));
const outcomeOf = (promise) => promise.then((answer) => answer, (error) => error);
const callOf = (row) => row.body?.params?.[0];
const broadcastHashOf = (call) => (call?.extra === 'broadcastTx' ? call.data?.response?.data?.transaction?.hash : undefined);
// The events after the mark `name`, or, with `before`, the ones before it.
const sinceMark = (events, name) => events.slice(events.indexOf(`mark:${name}`) + 1);
const beforeMark = (events, name) => events.slice(0, events.indexOf(`mark:${name}`));
// The chain the scripted node kept in `stateFile`; an absent file means it confirmed and broadcast nothing.
const chainOf = (stateFile) => (existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : { applied: [], confirms: [], broadcasts: [] });

// A traced Listing world over a replay node kept in a new state file. Resolves listingWorld's answer and `stateFile`.
async function tracedWorld(t, options = {}) {
  const stateFile = join(privateDataDirectory(t), 'node-state.json');
  const node = replayNode(stateFile);
  return { ...await listingWorld(t, { node, ...options, options: { ...lostDeployment(t, node), ...options.options } }), stateFile };
}

// Forks the crash child at `cut` in a new data directory and waits for it to die by SIGKILL; any other exit fails with its
// stderr. Resolves the directory, the chain file, the child's logged events and, when it seeded, `{ hash, logicalAddress }`.
async function runCrashChild(t, cut) {
  const directory = privateDataDirectory(t), files = privateDataDirectory(t);
  const stateFile = join(files, 'node-state.json'), logFile = join(files, 'crash-log.jsonl');
  const child = fork(CRASH_CHILD, [directory, stateFile, cut, logFile], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  const exited = once(child, 'exit');
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exited; } });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  assert.deepEqual(await exited, [null, 'SIGKILL'], `the child died at ${cut}: ${stderr}`);
  const entries = readFileSync(logFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  return { directory, stateFile, signed: entries.find(entry => entry.signed)?.signed, events: entries.findLast((entry) => entry.events)?.events ?? [], seeded: entries.find((entry) => entry.seeded)?.seeded ?? null };
}

// The world opened again over the killed child's directory and chain file, its journals opened as they are.
function restartedWorld(t, run) {
  const node = replayNode(run.stateFile);
  // A new process must read the seed's approval from the same directory.
  return listingWorld(t, { directory: run.directory, node, manualOperator: run.seeded ? async () => true : null,
    options: { ...(run.seeded && lostDeployment(t, node)), journalMode: 'open' } });
}

// The anchor's retained intent of `listing`'s address in `session`'s artifact journal.
const intentOf = async (session, listing) => [...await session.artifactJournal.entries()].map(([, row]) => row).find((row) => row?.input?.logicalAddress === listing.logicalAddress);

// Gives the seeder's answers for `hash` again on a restarted world's node, in front of its reply: the replay node keeps
// only the chain, and its own answers would fail the resend's absence check. The account nonce the absence check also
// needs is the chain's own, still one below the CREATE's because its broadcast was never applied.
async function installSeededReplies(world, session, hash) {
  const { node } = world, previous = node.reply, chainIdentity = world.stages.binding.profile.chainIdentity;
  node.reply = (row) => {
    const call = callOf(row);
    if (call?.message === 'getTransactionStatus' && call.data?.hash === hash) return jsonResponse(NOT_YET_KNOWN);
    if (call?.message === 'getTxByHash' && call.data?.hash === hash) return jsonResponse(NOT_FOUND);
    if (call?.message === 'getBlockByNumber' && call.data?.blockNumber === 0) return jsonResponse(identityBlock(chainIdentity));
    return previous?.(row);
  };
  const created = await session.transport.journal.get(`devnet/native-transfer/${hash}`);
  assert.equal(node.nonce, created.signedTransaction.content.nonce - 1, 'the chain\'s nonce is still one below the CREATE\'s');
}

test('each kill-point trigger runs at its own event, before the read, signature, settlement or node answer it precedes', async (t) => {
  // The admission read and the write's settlement, in one publish of a fresh Listing input.
  const settlements = [];
  const approve = settlingApproval(), settle = approve.settle;
  const admission = await tracedWorld(t, { approve });
  approve.settle = async (request, outcome) => {
    const sent = admission.world.node.broadcasts.at(-1)?.hash;
    settlements.push({ method: request.method, broadcastLogged: admission.world.trace.events().includes('node:broadcastTx'), applied: admission.world.node.applied.has(sent) });
    return settle(request, outcome);
  };
  const { world, session, listing } = admission;
  const since = world.trace.baseline(), nodeReadsAtRegistration = world.node.reads.length;
  let atRead = null;
  world.trace.onEvent({ event: 'kit-read' }, ({ index }) => {
    // The journal reads synchronously when it is called, so its answer is the state at this event.
    atRead = { index, authorityReads: world.authorityReads, events: world.trace.events(), nodeReads: world.node.reads.slice(nodeReadsAtRegistration), rows: session.artifactJournal.entries() };
  });
  assert.equal((await publishListing(world, listing, () => true)).status, 'present');
  assert.equal(atRead?.index, atRead.events.length - 1, 'the callback ran with its kit read the last logged event');
  assert.deepEqual(['approve', 'sign', 'rpc-sign'].map((name) => countOf(atRead.events.slice(since), name)), [1, 0, 0], 'the approval was asked before the pass, and nothing was signed before the read');
  assert.ok(atRead.nodeReads.includes('getAddressNonce'), 'the anchor\'s own reads ran before it');
  const intent = [...await atRead.rows].map(([, row]) => row).find((row) => row?.input?.logicalAddress === listing.logicalAddress);
  assert.equal(intent?.stage, 'intent', 'the anchor had stored its intent');
  const readsFromEvent = world.trace.events().slice(atRead.index).filter((event) => READ_CLASSES.includes(event)).length;
  assert.equal(world.authorityReads - atRead.authorityReads, readsFromEvent, 'the admission read reached the reader only after the callback');
  assert.deepEqual(settlements.filter(({ method }) => method === 'sendTransaction'), [{ method: 'sendTransaction', broadcastLogged: true, applied: true }],
    'the write settles once, after the node applied its broadcast');

  // A callback that throws at the admission read reaches the publish's caller, and the read is never made.
  const thrown = await tracedWorld(t);
  let atThrow = null;
  thrown.world.trace.onEvent({ event: 'kit-read' }, ({ index }) => {
    atThrow = { index, authorityReads: thrown.world.authorityReads };
    throw Object.assign(new Error('TEST-trigger'), { code: 'TEST-trigger' });
  });
  assertOwnRefusal(await outcomeOf(publishListing(thrown.world, thrown.listing, () => true)), 'TEST-trigger');
  const readsAfterThrow = thrown.world.trace.events().slice(atThrow.index + 1).filter((event) => READ_CLASSES.includes(event)).length;
  assert.equal(thrown.world.authorityReads - atThrow.authorityReads, readsAfterThrow, 'the read the callback threw at was never counted');

  // The resend's first RPC-authentication signature and the node's receipt of its broadcast.
  let realSigns = 0;
  const signer = await mnemonicSigner();
  const resend = await tracedWorld(t, { options: { signer: { ...signer, sign: (bytes) => { realSigns += 1; return signer.sign(bytes); } } } });
  const { hash } = await seedPendingCreate(resend.world, resend.listing);
  const recovery = `demo/recovery/${hash}`, { trace, node } = resend.world;
  await mirrorSeededTry(resend.session, hash);
  reportDropped(node, hash);
  trace.mark('seeded');
  let atSign = null, otherFired = false, atBroadcast = null;
  trace.onEvent({ event: 'rpc-sign', operationId: 'TEST-other-operation' }, () => { otherFired = true; });
  trace.onEvent({ event: 'rpc-sign', operationId: recovery }, ({ index }) => {
    atSign = { index, events: trace.events(), realSigns, row: resend.session.artifactJournal.get(recovery), intent: resend.session.transport.journal.get(`devnet/native-transfer/${hash}`) };
    queueMicrotask(() => { atSign.realSignsAfter = realSigns; });
  });
  const previous = node.reply;
  node.reply = (row) => {
    if (broadcastHashOf(callOf(row)) !== hash) return previous?.(row);
    return (async () => {
      await Promise.resolve();
      atBroadcast = { broadcasts: countOf(node.broadcasts.map((tx) => tx.hash), hash), saved: countOf(chainOf(resend.stateFile).broadcasts.map((tx) => tx.hash), hash),
        applied: node.applied.has(hash), last: trace.events().at(-1) };
      return previous?.(row);
    })();
  };
  await publishListing(resend.world, resend.listing, () => true);
  assert.equal(otherFired, false, 'a trigger for another operation id never ran');
  assert.equal(atSign?.index, atSign.events.length - 1, 'the callback ran with its signature the last logged event');
  assert.deepEqual({ row: (await atSign.row)?.stage, tries: (await atSign.intent)?.storageWriteTries?.count, resends: (await atSign.intent)?.storageWriteResends ?? 0, confirms: countOf(sinceMark(atSign.events, 'seeded'), 'node:confirmTx') },
    { row: 'intent', tries: 1, resends: 0, confirms: 0 }, 'inside the recovery pass, after the try is counted and before the confirmation and the send');
  assert.equal(atSign.realSignsAfter, atSign.realSigns + 1, 'the signer ran only after the callback, in the same call');
  assert.deepEqual(atBroadcast, { broadcasts: 2, saved: 2, applied: false, last: 'node:broadcastTx' }, 'the node recorded and saved the resend, the trace logged it, and nothing was applied');
});

test('a process killed between the stored intent and the wallet request leaves an intent that neither causes a second CREATE nor blocks a proven-unsigned retry', async (t) => {
  const run = await runCrashChild(t, 'crash-1');
  const killed = sinceMark(run.events, 'publish');
  assert.deepEqual(killed.slice(-2), ['kit-read', 'mark:cut:crash-1'], 'the child died at its admission read');
  assert.equal(countOf(killed, 'kit-read'), 1, 'it was the publish\'s first kit read');
  assert.deepEqual(countsOf(killed), { ...countsOf([]), approve: 1 }, 'the approval was asked before the pass; nothing was signed or sent before the read');

  const { world, session, listing } = await restartedWorld(t, run);
  assert.equal((await intentOf(session, listing))?.stage, 'intent', 'the killed publish left its intent');
  const since = world.trace.baseline();
  assert.equal((await publishListing(world, listing, () => true)).status, 'present');
  const restarted = world.trace.events().slice(since);
  assert.deepEqual(countsOf([...killed, ...restarted]), { approve: 2, sign: 1, 'rpc-sign': 0, 'node:confirmTx': 1, 'node:broadcastTx': 1 }, 'one CREATE across both processes; the restarted publish asks its approval again');
  assert.equal(chainOf(run.stateFile).applied.length, 1, 'the chain holds one applied transaction');
});

test('a CREATE signed before a stop with no saved signature retries at the same nonce and lands once', async t => {
  const run = await runCrashChild(t, 'after-sign');
  const killed = sinceMark(run.events, 'publish');
  assert.deepEqual(countsOf(killed), { ...countsOf([]), approve: 1, sign: 1 });
  assert.deepEqual(run.signed.nonces, [1]);
  assert.match(run.signed.operationId, /^demo\/artifact\//);
  assert.equal(chainOf(run.stateFile).broadcasts.length, 0);

  const { world, session, listing } = await restartedWorld(t, run);
  const intent = await intentOf(session, listing);
  assert.equal(intent.stage, 'intent');
  assert.equal(intent.transaction.content.nonce, run.signed.nonces[0]);
  const entries = await session.transport.journal.entries();
  assert.equal(entries.some(([, row]) => row?.signedTransaction ||
    (row?.operationId === run.signed.operationId && row.state === 'signed')), false);
  assert.equal((await publishListing(world, listing, () => true)).status, 'present');
  assert.deepEqual(world.signedNonces, run.signed.nonces);
  const { broadcasts, applied } = chainOf(run.stateFile);
  assert.equal(broadcasts.length, 1);
  assert.equal(broadcasts[0].content.nonce, run.signed.nonces[0]);
  assert.equal(broadcasts[0].content.type, 'storageProgram');
  assert.deepEqual(applied, broadcasts);
});

test('a process killed between the wallet\'s answer and the anchor\'s save reconciles the one existing CREATE across both journals', async (t) => {
  const run = await runCrashChild(t, 'crash-2');
  const killed = sinceMark(run.events, 'publish');
  assert.deepEqual(countsOf(killed), { approve: 1, sign: 1, 'rpc-sign': 0, 'node:confirmTx': 1, 'node:broadcastTx': 1 }, 'the child sent its CREATE once');
  assert.deepEqual({ settle: countOf(killed, 'settle'), last: killed.at(-1) }, { settle: 0, last: 'mark:cut:crash-2' }, 'it died in the write\'s settlement');
  assert.equal(chainOf(run.stateFile).applied.length, 1, 'the node applied the CREATE before the kill');

  const { world, listing } = await restartedWorld(t, run);
  const since = world.trace.baseline();
  assert.equal((await publishListing(world, listing, () => true)).status, 'present');
  const restarted = world.trace.events().slice(since);
  assert.deepEqual(countsOf(restarted), countsOf([]), 'the restart asked, signed and sent nothing');
  assert.deepEqual(countsOf([...killed, ...restarted]), { approve: 1, sign: 1, 'rpc-sign': 0, 'node:confirmTx': 1, 'node:broadcastTx': 1 }, 'one CREATE across both processes');
  assert.equal(chainOf(run.stateFile).applied.length, 1, 'the chain still holds one applied transaction');
});

// The child's log after its seeding, for each kill point of the resend: the effects before the kill, the last two
// events, and the resend broadcasts the chain file holds besides the seed's.
const RESEND_CUTS = Object.freeze([
  { cut: 'crash-3-i', effects: { 'rpc-sign': 1, 'node:confirmTx': 0, 'node:broadcastTx': 0 }, tail: ['rpc-sign', 'mark:cut:crash-3-i'], resent: 0 },
  { cut: 'crash-3-ii', effects: { 'rpc-sign': 2, 'node:confirmTx': 1, 'node:broadcastTx': 1 }, tail: ['node:broadcastTx', 'mark:cut:crash-3-ii'], resent: 1 },
]);
const resendEffects = (events) => Object.fromEntries(['rpc-sign', 'node:confirmTx', 'node:broadcastTx'].map((name) => [name, countOf(events, name)]));

test('a restart between the recovery intent and its completion sends the same bytes at most once when due, then requires window proof for a replacement; the nested RPC authentication shares the fence and the fresh checks', async (t) => {
  for (const { cut, effects, tail, resent } of RESEND_CUTS) {
    const run = await runCrashChild(t, cut);
    const { hash } = run.seeded, recovery = `demo/recovery/${hash}`;
    assert.deepEqual(resendEffects(beforeMark(run.events, 'seeded')), { 'rpc-sign': 0, 'node:confirmTx': 1, 'node:broadcastTx': 1 }, `${cut}: the seed sent once`);
    assert.equal(countOf(beforeMark(run.events, 'seeded'), 'sign'), 1, `${cut}: the seed signed once`);
    const killed = sinceMark(run.events, 'seeded');
    assert.deepEqual({ effects: resendEffects(killed), tail: killed.slice(-2) }, { effects, tail }, `${cut}: the child died at its cut`);
    const broadcasts = chainOf(run.stateFile).broadcasts.length;
    assert.equal(broadcasts, 1 + resent, `${cut}: the chain file holds the seed's broadcast and the resends sent`);

    const { world, session, listing } = await restartedWorld(t, run);
    await installSeededReplies(world, session, hash);
    reportDropped(world.node, hash);
    assert.equal((await session.artifactJournal.get(recovery))?.stage, 'intent', `${cut}: the killed resend left its recovery intent`);
    const since = world.trace.baseline();
    await publishListing(world, listing, () => true);
    assert.deepEqual(resendEffects(world.trace.events().slice(since)), resendEffects([]), `${cut}: the restarted publish does not resend`);
    assert.equal(chainOf(run.stateFile).broadcasts.length, broadcasts, `${cut}: the restart sent nothing`);
    assert.equal((await session.artifactJournal.get(recovery))?.stage, 'intent', `${cut}: the recovery row is unchanged`);

    // The killed try counts before authentication. Reaching broadcast also spends the only exact-byte resend.
    await makeResendDue(session, hash);
    await mirrorSeededTry(session, hash);
    const dueSince = world.trace.baseline();
    for (const publish of [1, 2]) assert.ok(await publishListing(world, listing, () => true), `${cut}: publish ${publish}`);
    const due = world.trace.events().slice(dueSince);
    if (resent) {
      const sent = chainOf(run.stateFile).broadcasts;
      assert.deepEqual(sent, [sent[0], sent[0]], 'the child already sent the same bytes once');
      assert.deepEqual(countsOf(due), countsOf([]), 'no third send or new signature when due');
      losingNode(world, { next: 'lands' });
      await passWindow(world.node, () => world.port.artifactAnchor.readRetained(listing));
      assert.deepEqual(countsOf(world.trace.events().slice(dueSince)), countsOf([]), 'no effects before proof');
      const replacement = await publishListing(world, listing, () => true);
      assert.equal(replacement.status, 'present', replacement.reason);
      assert.equal((await publishListing(world, listing, () => true)).status, 'present');
      const kept = await intentOf(session, listing);
      assert.equal(kept.supersedes.hash, hash);
      assert.notEqual(kept.hash, hash);
      assert.deepEqual([...world.node.applied.keys()], [kept.hash]);
      assert.deepEqual(countsOf(world.trace.events().slice(dueSince)),
        { approve: 1, sign: 1, 'rpc-sign': 0, 'node:confirmTx': 1, 'node:broadcastTx': 1 }, 'one replacement');
    } else {
      assert.deepEqual({ ...resendEffects(due), sign: countOf(due, 'sign') }, { 'rpc-sign': 2, 'node:confirmTx': 1, 'node:broadcastTx': 1, sign: 0 }, `${cut}: one resend once it is due, with no new transaction signature`);
      const sent = chainOf(run.stateFile).broadcasts;
      assert.deepEqual([sent.length, sent.at(-1)], [broadcasts + 1, sent[0]], `${cut}: the same signed bytes`);
    }
  }

  await stopBeforeTheResendSignature(t);
  await resendHoldsTheFence(t);
});

// In one process: the world stop raised when the node receives the resend's transaction read refuses the resend before its
// first RPC-authentication signature; the transport answers pending and the recovery row ends issued, as it cannot tell what was sent.
async function stopBeforeTheResendSignature(t) {
  let stopping = false;
  const { world, session, listing } = await tracedWorld(t, { stopped: () => stopping });
  const { hash } = await seedPendingCreate(world, listing);
  await mirrorSeededTry(session, hash);
  reportDropped(world.node, hash);
  const previous = world.node.reply;
  world.node.reply = (row) => {
    const call = callOf(row);
    if (call?.message === 'getTxByHash' && call.data?.hash === hash) stopping = true;
    return previous?.(row);
  };
  const since = world.trace.baseline();
  await publishListing(world, listing, () => true);
  const events = world.trace.events().slice(since);
  assert.deepEqual({ kitReads: countOf(events, 'kit-read'), ...resendEffects(events) }, { kitReads: 1, 'rpc-sign': 0, 'node:confirmTx': 0, 'node:broadcastTx': 0 },
    'S = 1, no gated phase, no RPC authentication and nothing sent');
  assert.equal((await session.artifactJournal.get(`demo/recovery/${hash}`))?.stage, 'issued', 'the recovery row ends issued');
}

// In one process, with no stop: a fence wait started at the resend's first RPC-authentication signature, inside the
// recovery pass, gets the fence only once the pass has sent and the transport has saved its answer.
async function resendHoldsTheFence(t) {
  const { world, session, effectBoundary, listing } = await tracedWorld(t);
  const { hash } = await seedPendingCreate(world, listing);
  reportDropped(world.node, hash);
  const { trace, node } = world, previous = node.reply;
  // The first send got no clear answer; the resend's broadcast is accepted, and only that answer changes the kept row.
  const key = `devnet/native-transfer/${hash}`;
  await session.transport.journal.put(key, { ...await session.transport.journal.get(key), stage: 'broadcast-answered', storageWriteSubmission: 'unknown' });
  await mirrorSeededTry(session, hash);
  // The node's answer to a write it took: src/libs/network/endpointExecution.ts of node build b4f11efe2.
  const taken = { result: 200, response: null, require_reply: false, extra: { confirmationBlock: 2, lastBlockNumber: 1, published: true, hash, disposition: 'mempool' } };
  node.reply = (row) => (broadcastHashOf(callOf(row)) === hash ? jsonResponse(taken) : previous?.(row));
  const other = { operationId: 'TEST-waiter', lane: 'TEST-other-lane', kind: 'seller-create', paidWrite: false, debitOs: null, approvalRef: null, k1Rev: null,
    pinVersion: effectBoundaryBinding(effectBoundary).profile.pinVersion };
  let waiter = null, submission = null;
  const work = async () => {
    trace.mark('waiter');
    submission = (await session.transport.journal.get(key))?.storageWriteSubmission;
  };
  // The waiter starts outside the recovery's async context, as another operation would.
  const outside = AsyncLocalStorage.snapshot();
  trace.onEvent({ event: 'rpc-sign', operationId: `demo/recovery/${hash}` }, () => {
    waiter = outside(() => trace.asTest(() => effectBoundary.withFence(other, work, { context: jobPassContext('job-create', () => true) })));
  });
  const since = trace.baseline();
  await publishListing(world, listing, () => true);
  await waiter;
  const events = trace.events().slice(since), marker = events.indexOf('mark:waiter');
  assert.ok(marker > events.lastIndexOf('node:broadcastTx'), `the waiter got the fence after the resend's broadcast: ${events.join(' ')}`);
  assert.equal(submission, 'accepted', 'the transport had saved the resend\'s answer');
  assert.deepEqual(events.slice(marker + 1).filter((event) => PASS_EVENTS.has(event)), [], 'no pass event follows the waiter');
  const windows = trace.recoveryWindows(`demo/recovery/${hash}`, { since });
  assert.deepEqual(['S', 'confirm', 'resend'].map((window) => countOf(windows[window], 'kit-read')), [1, 1, 1], 'S = 1, F(confirm) = 1, F(resend) = 1');
  assert.deepEqual(resendEffects(events), { 'rpc-sign': 2, 'node:confirmTx': 1, 'node:broadcastTx': 1 }, 'the resend\'s own counts');
  assert.ok(countOf(events, 'test-read') > 0 && countOf(events, 'kit-read') === 3, 'the waiter\'s read is a test read, not a kit read');
}
