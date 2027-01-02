// The Deliverable wallet journal's admission and withheld CREATE on its own: a delegated payment's CREATE is signed only under the
// seller's private admission of that job, is kept with a marker before any send approval is asked, and is marked withheld only when
// its send stopped before the broadcast was invoked. A withheld (or never invoked) CREATE is sent only under the matching explicit
// resume scope; a send that may have reached the node is read back only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import DatabaseSync from 'better-sqlite3';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { createDeliverableWalletJournal } from '../src/index.mjs';
import { createPaymentCreateMarkers } from '../src/dacs/payment-create-markers.mjs';
import { createSignedCreateJournal } from '../src/dacs/payment-evidence-wallet-journal.mjs';
import { withDelegatedPaymentCreate, withDirectPaymentCreate } from '../src/dacs/seller-payment-resume.mjs';
import { OutboundError } from '../src/util/http.mjs';
import { deliverableInput, walletChain } from './helpers/payment-evidence-wallet-chain.mjs';
import { stopOnWriterWait, withWalletClockPaused } from './helpers/payment-resume-events.mjs';
import { readInactiveForkNetworkInfo } from './helpers/network-info.mjs';

const allow = () => true;
// For a test that waits for a deadline to pass. Every other journal keeps the default of 10 seconds, so a slow machine can't reach it.
const SHORT_DEADLINE = Object.freeze({ readTimeoutMs: 200 });
const OTHER_JOB = '01J8N4YV7YVYQ4DB7M8T4C7W0B';
const declined = () => Object.assign(new Error('TEST the operator declined the send'), { code: 'approval_required' });

// A seller wallet that approves ahead. `grant.send` decides each send approval: 'declined' rejects approval_required with no hold,
// 'hang' waits until the approval wait ends, 'open' grants it. `faults.broadcast` takes 'throw' (the answer is lost after the
// node may have received it) or 'hang' (no answer). `steps` records each wallet step in order, the send approval with the journal's
// marker and the answer of the authorization it was given.
function approvingWallet(t, { make } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-payment-resume-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return walletAt(join(dir, 'journal.sqlite'), make);
}

function walletAt(path, make = createDeliverableWalletJournal) {
  const node = walletChain(), steps = [], calls = { sign: 0, broadcast: 0 }, grant = { send: 'declined' }, faults = { broadcast: [] };
  const marker = (address) => {
    const db = new DatabaseSync(path, { readonly: true });
    try { const row = db.prepare('SELECT value FROM journal_meta WHERE key = ?').get(`payment-create:${address}`); return row ? JSON.parse(row.value) : null; } finally { db.close(); }
  };
  // Another writer moves the marker to `disposition` behind the journal's back.
  const rewriteMarker = (address, disposition) => {
    const db = new DatabaseSync(path);
    try { db.prepare('UPDATE journal_meta SET value = ? WHERE key = ?').run(JSON.stringify({ ...marker(address), disposition }), `payment-create:${address}`); } finally { db.close(); }
  };
  const open = (overrides = {}) => make({ path, readNetworkInfo: readInactiveForkNetworkInfo, ...(make === createDeliverableWalletJournal ? {} : { table: 'deliverable_creates' }),
    approveAhead: async () => { steps.push('approveAhead'); return { approval: { release: async () => { steps.push('releaseSignature'); } } }; },
    signCreate: async (asked, { authorize }) => { assert.equal(authorize(), true); if (grant.beforeSign) await grant.beforeSign(); calls.sign++; steps.push('sign'); return node.signCreate(asked); },
    approveSendAhead: async (retained, { signal, authorize }) => {
      steps.push({ approveSendAhead: marker(JSON.parse(retained.signedTransaction).content.data[1].metadata.logicalAddress), authorized: authorize() });
      if (grant.atSendApproval) await grant.atSendApproval();
      if (grant.send === 'declined') throw declined();
      if (grant.send === 'hang') { grant.waiting?.(); return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })); }
      return { approval: { release: async () => {} } };
    },
    broadcast: async ({ txHash }) => {
      calls.broadcast++; steps.push('broadcast');
      const fault = faults.broadcast.shift();
      if (fault === 'hang') return new Promise(() => {});
      node.land(txHash);
      if (fault === 'throw') throw new Error('TEST the broadcast answer was lost');
    },
    readAccountNonce: async () => ({ nonce: node.accountNonce(), blockHeight: node.accountNonce() }),
    readTransactionState: async ({ txHash }) => node.readState(txHash), ...overrides });
  return { node, path, steps, calls, grant, faults, marker, rewriteMarker, open, input: (extra) => deliverableInput(node.claim, extra) };
}

// The journal's two calls as the agent makes them: under the seller's admission of `admitted.jobId`, naming `mode`.
const named = (journal, input, mode) => ({ ...input, ...(mode === null ? {} : { paymentCreateAdmission: mode }), expectedJournalId: journal.journalId });
const delegated = (journal, input, { jobId = input.jobId, scope = null, mode = 'delegated', authorize = allow, resume = false } = {}) =>
  withDelegatedPaymentCreate({ jobId, explicitResumeScope: scope }, () => journal[resume ? 'resume' : 'submitAuthorized'](named(journal, input, mode), authorize));
const waitForSend = (journal, input, options) => withWalletClockPaused(() => delegated(journal, input, options));
const direct = (journal, input, { resume = false } = {}) => withDirectPaymentCreate({ jobId: input.jobId }, () => journal[resume ? 'resume' : 'submitAuthorized'](named(journal, input, 'direct'), allow));
const scopeOf = (journal, input) => journal.readWithheldCreateScope({ logicalAddress: input.logicalAddress, jobId: input.jobId, expectedJournalId: journal.journalId });

function otherOrder(w, first) {
  const report = { ...first.report, jobId: OTHER_JOB }, hash = sha256Hex(canonicalize(report));
  return w.input({ jobId: OTHER_JOB, report, logicalAddress: `dacs4:deliverable:${OTHER_JOB}`, receiptContentHash: hash,
    deliveryBinding: { ...first.deliveryBinding, jobId: OTHER_JOB, payloadHash: hash } });
}

// Hold the second job inside its signing transaction while the first receives send approval.
async function overlap(w, onBroadcast, options = {}) {
  const first = w.input(), other = otherOrder(w, first);
  const asking = Promise.withResolvers(), grant = Promise.withResolvers(), signing = Promise.withResolvers(), signature = Promise.withResolvers();
  const stop = new AbortController(), seen = [];
  const journal = w.open({
    approvalSignal: stop.signal,
    approveSendAhead: async () => { asking.resolve(); await grant.promise; return { approval: { release: async () => {} } }; },
    signCreate: (input) => {
      if (input.jobId !== OTHER_JOB) { w.calls.sign++; return w.node.signCreate(input); }
      signing.resolve();
      return signature.promise;
    },
    broadcast: async (signed) => {
      w.calls.broadcast++;
      const marker = w.marker(first.logicalAddress);
      seen.push(marker.disposition);
      return onBroadcast?.(signed, marker, first.jobId);
    },
    ...options,
  });
  const send = delegated(journal, first);
  await Promise.race([asking.promise, send]);
  const second = delegated(journal, other);
  await Promise.race([signing.promise, second]);
  grant.resolve();
  await nextTurn();
  return { journal, first, other, send, second, signature, stop, seen };
}

async function endSignature({ second, signature }) {
  const ended = assert.rejects(second, /TEST signature declined/);
  signature.reject(new Error('TEST signature declined'));
  await ended;
}

if (process.argv[2] === 'stop-during-signature') {
  const { seen } = await overlap(walletAt(process.argv[3]));
  writeFileSync(process.argv[4], JSON.stringify(seen));
  process.kill(process.pid, 'SIGKILL');
}

test('a retained delegated CREATE withheld before broadcast survives reopen without sending', async (t) => {
  const w = approvingWallet(t), input = w.input();
  let journal = w.open();
  t.after(() => journal.close());
  const refusals = [
    ['delegated admission outside any admission', () => journal.submitAuthorized(named(journal, input, 'delegated'), allow)],
    ['delegated admission under another job', () => delegated(journal, input, { jobId: OTHER_JOB })],
    ['no admission named', () => delegated(journal, input, { mode: null })],
    ['a malformed admission', () => delegated(journal, input, { mode: 'Delegated' })],
    ['a copied direct admission with no direct call', () => journal.submitAuthorized(named(journal, input, 'direct'), allow)],
    ['direct admission under a delegated call', () => delegated(journal, input, { mode: 'direct' })],
  ];
  for (const [leg, call] of refusals) await assert.rejects(call(), { code: 'session_scope_refused' }, leg);
  assert.deepEqual([w.calls.sign, w.calls.broadcast, w.steps], [0, 0, []], 'every refusal comes before the signature approval');
  await assert.rejects(delegated(journal, input), { code: 'approval_required', message: 'TEST the operator declined the send' }, 'the send approval refusal reaches the caller unchanged');
  const kept = await journal.readSignedProjection(input), hash = kept.hash;
  assert.deepEqual(w.steps, ['approveAhead', 'sign', 'releaseSignature', { approveSendAhead: { jobId: input.jobId, hash, disposition: 'prepared' }, authorized: true }],
    'approval, one signature and the kept CREATE with its marker come before the send approval, whose authorization still holds');
  assert.deepEqual(w.marker(input.logicalAddress), { jobId: input.jobId, hash, disposition: 'withheld' });
  journal.close();
  journal = w.open();
  assert.equal(JSON.stringify(await journal.readSignedProjection(input)), JSON.stringify(kept), 'the same bytes and nonce after reopen');
  assert.deepEqual(await scopeOf(journal, input), { operationId: journal.journalId, lane: input.logicalAddress, hash });
  await assert.rejects(delegated(journal, input, { resume: true }), { code: 'explicit_resume_required' }, 'an unscoped retry sends nothing');
  await assert.rejects(direct(journal, input, { resume: true }), { code: 'explicit_resume_required' }, 'a direct caller sends nothing either');
  assert.deepEqual([w.calls.sign, w.calls.broadcast], [1, 0]);
});

test('a delegated send records its disposition independently of another job rolling back', async (t) => {
  for (const [approval, disposition, broadcasts] of [['declined', 'withheld', 0], ['open', 'sending', 1]]) {
    const w = approvingWallet(t), journal = w.open(), input = w.input();
    t.after(() => journal.close());
    const other = otherOrder(w, input);
    let reach, release;
    const asked = new Promise((resolve) => { reach = resolve; }), writing = new Promise((resolve) => { release = resolve; });
    w.grant.send = approval;
    w.grant.atSendApproval = () => { reach(); return writing; };
    const first = delegated(journal, input);
    await Promise.race([asked, first]);
    // Finish the first job's approval while the second holds the writer lock until the next turn.
    w.grant.beforeSign = async () => {
      release();
      await new Promise((resolve) => setImmediate(resolve));
      throw new Error('TEST second job ends before signing');
    };
    const rollback = assert.rejects(delegated(journal, other), /TEST second job ends before signing/);
    if (approval === 'declined') await assert.rejects(first, { code: 'approval_required' });
    else await first;
    await rollback;
    assert.deepEqual([w.marker(input.logicalAddress).disposition, w.calls.sign, w.calls.broadcast], [disposition, 1, broadcasts]);
  }
});

test('a direct paid CREATE signs and sends through the approval pair with no marker', async (t) => {
  const w = approvingWallet(t), input = w.input(), journal = w.open();
  t.after(() => journal.close());
  w.grant.send = 'open';
  assert.equal((await direct(journal, input)).status, 'accepted');
  assert.deepEqual([w.calls.sign, w.calls.broadcast, w.marker(input.logicalAddress), await scopeOf(journal, input)], [1, 1, null, null]);
});

test('an attempted broadcast is readback only after a crash or unknown result', async (t) => {
  // Stopped while the send approval was awaited: nothing was invoked, so the CREATE stays resumable, and only its scope sends it.
  const w = approvingWallet(t), input = w.input();
  let journal = w.open();
  t.after(() => journal.close());
  w.grant.send = 'hang';
  const waiting = new Promise((resolve) => { w.grant.waiting = () => resolve(true); });
  const stopped = delegated(journal, input);
  assert.equal(await Promise.race([waiting, stopped.then(() => false, () => false)]), true, 'the send approval is awaited');
  journal.close();
  await assert.rejects(stopped, { code: 'operator_closing' });
  journal = w.open();
  const scope = await scopeOf(journal, input);
  assert.equal(w.marker(input.logicalAddress).disposition, 'prepared', 'the stop wrote nothing after the kept CREATE');
  assert.deepEqual(scope, { operationId: journal.journalId, lane: input.logicalAddress, hash: w.marker(input.logicalAddress).hash });
  await assert.rejects(delegated(journal, input, { resume: true }), { code: 'explicit_resume_required' });
  w.grant.send = 'open';
  assert.deepEqual(await waitForSend(journal, input, { resume: true, scope }), { status: 'rebroadcast', txHash: scope.hash }, 'the matching scope sends the kept bytes once');
  assert.deepEqual(await delegated(journal, input, { resume: true }), { status: 'applied', txHash: scope.hash }, 'applied readback needs no scope and sends nothing');
  assert.deepEqual([w.calls.sign, w.calls.broadcast, w.marker(input.logicalAddress).disposition], [1, 1, 'applied']);

  // Invoked with no answer, or with a lost answer: the send may have reached the node, so nothing sends it again.
  for (const fault of ['hang', 'throw']) {
    const u = approvingWallet(t), unknown = u.input();
    // The send must start before this deadline passes, so it is longer than SHORT_DEADLINE.
    let held = u.open(fault === 'hang' ? { readTimeoutMs: 1_000 } : {});
    t.after(() => held.close());
    u.grant.send = 'open';
    u.faults.broadcast.push(fault);
    await assert.rejects(delegated(held, unknown), fault === 'hang' ? { code: 'wallet_broadcast_timeout', message: /its fate is not known/ } : /TEST the broadcast answer was lost/);
    const hash = u.marker(unknown.logicalAddress).hash;
    assert.equal(u.marker(unknown.logicalAddress).disposition, 'sending', `${fault}: never relabeled withheld`);
    held.close();
    held = u.open();
    assert.equal(await scopeOf(held, unknown), null, `${fault}: an unknown send gives no resume scope`);
    const forged = { operationId: held.journalId, lane: unknown.logicalAddress, hash };
    if (fault === 'hang') {
      assert.equal((await delegated(held, unknown, { resume: true })).status, 'pending', 'an unscoped call reads back only');
      await assert.rejects(delegated(held, unknown, { resume: true, scope: forged }), { code: 'session_scope_refused' }, 'a scope cannot send an unknown send');
      await assert.rejects(direct(held, unknown), { code: 'payment_create_unresolved' }, 'a fresh call cannot send it either');
      assert.deepEqual([u.calls.sign, u.calls.broadcast], [1, 1]);
    } else {
      assert.deepEqual(await delegated(held, unknown, { resume: true }), { status: 'applied', txHash: hash }, 'passive applied readback completes it');
      assert.deepEqual([u.calls.sign, u.calls.broadcast, u.marker(unknown.logicalAddress).disposition], [1, 1, 'applied']);
    }
  }

  // Proven supersession clears the CREATE through the journal's own answer, and a resume call signs nothing new.
  const s = approvingWallet(t), overtaken = s.input(), journalS = s.open();
  t.after(() => journalS.close());
  await assert.rejects(delegated(journalS, overtaken), { code: 'approval_required' });
  const scopeS = await scopeOf(journalS, overtaken);
  s.node.other();
  await assert.rejects(delegated(journalS, overtaken, { resume: true, scope: scopeS }), { code: 'wallet_journal_conflict', message: /stays held, nothing is signed again/ }, 'a used number supersedes nothing');
  s.node.proveOver(scopeS.hash);
  assert.equal((await delegated(journalS, overtaken, { resume: true, scope: scopeS })).status, 'unsigned');
  s.grant.send = 'open';
  await assert.rejects(delegated(journalS, overtaken, { scope: scopeS }), { code: 'session_scope_refused' }, 'a resume scope never signs anew');
  assert.deepEqual([s.calls.sign, s.calls.broadcast], [1, 0]);
});

test('withheld CREATE scope checks retain journal ownership and storage bounds', async (t) => {
  const w = approvingWallet(t), input = w.input(), journal = w.open();
  t.after(() => journal.close());
  await assert.rejects(delegated(journal, input), { code: 'approval_required' });
  const scope = await scopeOf(journal, input), base = { logicalAddress: input.logicalAddress, jobId: input.jobId, expectedJournalId: journal.journalId };
  await assert.rejects(journal.readWithheldCreateScope({ ...base, expectedJournalId: 'TEST-another-journal' }), { code: 'session_scope_refused' }, 'another journal');
  await assert.rejects(journal.readWithheldCreateScope({ ...base, jobId: OTHER_JOB }), { code: 'session_scope_refused' }, 'another job');
  for (const [leg, wrong] of [['another address', { lane: `dacs4:deliverable:${OTHER_JOB}` }], ['another hash', { hash: '0'.repeat(64) }], ['another journal id', { operationId: 'TEST-another-journal' }]]) {
    await assert.rejects(journal.requireWithheldCreateScope({ ...base, scope: { ...scope, ...wrong } }), { code: 'session_scope_refused' }, leg);
    w.grant.send = 'open';
    await assert.rejects(delegated(journal, input, { resume: true, scope: { ...scope, ...wrong } }), { code: 'session_scope_refused' }, `${leg} sends nothing`);
    w.grant.send = 'declined';
  }
  await journal.requireWithheldCreateScope({ ...base, scope });
  assert.equal(JSON.stringify(Object.keys(scope)), JSON.stringify(['operationId', 'lane', 'hash']), 'a scope names the CREATE and carries none of its bytes');
  // An authorization lost before the send: nothing was invoked, the CREATE stays withheld and nothing completes.
  w.grant.send = 'open';
  await assert.rejects(delegated(journal, input, { resume: true, scope, authorize: () => false }), { code: 'wallet_not_authorized' });
  assert.deepEqual([w.calls.sign, w.calls.broadcast, w.marker(input.logicalAddress).disposition], [1, 0, 'withheld']);
  // The `sending` write fails because the marker changed after the decision: the broadcast is never invoked and nothing completes.
  w.grant.atSendApproval = () => { w.grant.atSendApproval = null; w.rewriteMarker(input.logicalAddress, 'prepared'); };
  const failedWrite = await delegated(journal, input, { resume: true, scope });
  assert.deepEqual([failedWrite.status, /marker changed/.test(failedWrite.reason)], ['pending', true], JSON.stringify(failedWrite));
  assert.deepEqual([w.calls.sign, w.calls.broadcast, w.marker(input.logicalAddress).disposition], [1, 0, 'prepared']);
  assert.deepEqual(await scopeOf(journal, input), scope, 'still resumable: no broadcast was invoked');
  // The `withheld` write fails after a refused send approval: the marker stays `prepared`, which still reads as never invoked.
  w.rewriteMarker(input.logicalAddress, 'withheld');
  Object.assign(w.grant, { send: 'declined', atSendApproval: () => { w.grant.atSendApproval = null; w.rewriteMarker(input.logicalAddress, 'prepared'); } });
  assert.equal((await delegated(journal, input, { resume: true, scope })).status, 'pending');
  assert.deepEqual([w.calls.sign, w.calls.broadcast, w.marker(input.logicalAddress).disposition], [1, 0, 'prepared']);
  assert.deepEqual(await scopeOf(journal, input), scope, 'still resumable after the failed write');

  // The marker is bounded before anything is signed: a job id that would pass 4096 bytes, or one that is no string, is refused.
  const c = approvingWallet(t, { make: createSignedCreateJournal });
  let core = c.open();
  t.after(() => core.close());
  const coreInput = (jobId) => { const { report, ...rest } = c.input(); return { ...rest, artifact: report, artifactKind: 'Deliverable', jobId }; };
  const markerOverhead = JSON.stringify({ jobId: '', hash: '0'.repeat(64), disposition: 'withheld' }).length;
  const guarded = (jobId) => withDelegatedPaymentCreate({ jobId, explicitResumeScope: null },
    () => core.guardedCreate({ ...coreInput(jobId), paymentCreateAdmission: 'delegated', expectedJournalId: core.journalId, authorize: allow }, { resume: false }));
  for (const jobId of [7, 'J'.repeat(4097 - markerOverhead)]) await assert.rejects(guarded(jobId), TypeError);
  assert.deepEqual([c.calls.sign, c.steps], [0, []], 'refused before the approval and the signature');
  const longest = 'J'.repeat(4096 - markerOverhead);
  await assert.rejects(guarded(longest), { code: 'approval_required' });
  core.close();
  core = c.open();
  assert.deepEqual(c.marker(coreInput(longest).logicalAddress), { jobId: longest, hash: c.marker(coreInput(longest).logicalAddress).hash, disposition: 'withheld' });
  assert.equal((await core.readWithheldCreateScope({ logicalAddress: coreInput(longest).logicalAddress, jobId: longest, expectedJournalId: core.journalId })).operationId, core.journalId);
});

for (const outcome of ['commits', 'rolls back']) {
  test(`a declined send is withheld after another signature ${outcome}`, async (t) => {
    const w = approvingWallet(t), first = w.input(), other = otherOrder(w, first);
    const asking = Promise.withResolvers(), decision = Promise.withResolvers();
    const signing = Promise.withResolvers(), finish = Promise.withResolvers();
    const journal = w.open({
      approveSendAhead: () => { asking.resolve(); return decision.promise; },
      signCreate: async (input) => {
        if (input.jobId === other.jobId) { signing.resolve(); await finish.promise; }
        return w.node.signCreate(input);
      },
    });
    t.after(() => journal.close());
    const send = delegated(journal, first);
    await Promise.race([asking.promise, send]);
    const second = delegated(journal, other);
    await Promise.race([signing.promise, second]);
    let returned = false;
    const refusal = assert.rejects(send, { code: 'approval_required' }).then(() => { returned = true; });
    decision.reject(declined());
    await nextTurn();
    assert.equal(returned, false, 'the refusal waits for the writer');
    assert.equal(w.marker(first.logicalAddress).disposition, 'prepared');
    if (outcome === 'commits') {
      finish.resolve();
      await assert.rejects(second, { code: 'approval_required' });
      assert.equal(w.marker(other.logicalAddress).disposition, 'withheld');
    } else {
      finish.reject(new Error('TEST signature declined'));
      await assert.rejects(second, /TEST signature declined/);
      assert.equal(w.marker(other.logicalAddress), null);
    }
    await refusal;
    assert.equal(journal.withheldMarkerOf(first), 'withheld');
    assert.equal((await scopeOf(journal, first)).hash, w.marker(first.logicalAddress).hash);
    assert.equal(w.calls.broadcast, 0);
  });
}

test('a declined send waits one read deadline for the writer and keeps the prepared CREATE', async (t) => {
  const w = approvingWallet(t), first = w.input(), other = otherOrder(w, first);
  const asking = Promise.withResolvers(), decision = Promise.withResolvers();
  const signing = Promise.withResolvers(), signature = Promise.withResolvers();
  const journal = w.open({ ...SHORT_DEADLINE, approveSendAhead: () => { asking.resolve(); return decision.promise; } });
  t.after(() => journal.close());
  const send = delegated(journal, first);
  await Promise.race([asking.promise, send]);
  const prepared = w.marker(first.logicalAddress);
  assert.equal(prepared.disposition, 'prepared');
  w.grant.beforeSign = () => { signing.resolve(); return signature.promise; };
  const second = delegated(journal, other);
  await Promise.race([signing.promise, second]);

  // Advance only the refusal's timer while the other job holds the writer.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const reason = declined();
  let refusal;
  const result = send.catch((error) => { refusal = error; });
  try {
    decision.reject(reason);
    await nextTurn();
    t.mock.timers.tick(199);
    await nextTurn();
    assert.equal(refusal, undefined);
    t.mock.timers.tick(1);
    await nextTurn();
    assert.equal(refusal, reason);
  } finally {
    t.mock.timers.reset();
    await endSignature({ second, signature });
    await result;
  }
  await assert.rejects(delegated(journal, first, { resume: true }), { code: 'explicit_resume_required' });
  assert.deepEqual(w.marker(first.logicalAddress), prepared);
  assert.equal((await scopeOf(journal, first)).hash, prepared.hash);
  assert.deepEqual(w.calls, { sign: 1, broadcast: 0 });
});

test('a delegated broadcast observes committed sending after another signature rolls back', async (t) => {
  const w = approvingWallet(t), pair = await overlap(w);
  const { journal, first, seen, send } = pair;
  t.after(() => journal.close());
  await endSignature(pair);
  await send;
  assert.deepEqual(seen, ['sending']);
  assert.equal(w.marker(first.logicalAddress).disposition, 'sending');
  assert.equal(await scopeOf(journal, first), null);
  assert.equal((await delegated(journal, first, { resume: true })).status, 'pending');
  assert.equal(seen.length, 1);
});

test('a restart during another signature sends the prepared CREATE once with its scope', async (t) => {
  const w = approvingWallet(t), input = w.input();
  const checkpoint = w.path + '.broadcasts';
  const child = spawnSync(process.execPath, ['--experimental-vm-modules', fileURLToPath(import.meta.url), 'stop-during-signature', w.path, checkpoint],
    { encoding: 'utf8', timeout: 60000 });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  const seen = JSON.parse(readFileSync(checkpoint, 'utf8')), journal = w.open();
  t.after(() => journal.close());
  assert.deepEqual([seen, w.marker(input.logicalAddress).disposition], [[], 'prepared']);
  const scope = await scopeOf(journal, input);
  w.grant.send = 'open';
  assert.equal((await waitForSend(journal, input, { resume: true, scope })).status, 'rebroadcast');
  assert.equal((await delegated(journal, input, { resume: true })).status, 'pending');
  assert.deepEqual([seen.length + w.calls.broadcast, w.calls.sign, w.marker(input.logicalAddress).disposition], [1, 0, 'sending']);
});

test('a stop during the writer wait keeps the delegated CREATE unsent', async (t) => {
  const w = approvingWallet(t), pair = await overlap(w);
  const { journal, first, seen, send, stop } = pair;
  t.after(() => journal.close());
  const stopped = assert.rejects(send, { code: 'operator_closing' });
  stop.abort();
  await endSignature(pair);
  await stopped;
  assert.deepEqual([seen.length, w.marker(first.logicalAddress).disposition], [0, 'prepared']);
  assert.ok(await scopeOf(journal, first));
});

test('a busy SQLite writer cannot start a send after the broadcast timeout', async (t) => {
  const w = approvingWallet(t), input = w.input();
  let writer = null;
  const journal = w.open({
    ...SHORT_DEADLINE,
    approveSendAhead: async () => {
      writer.exec('BEGIN IMMEDIATE');
      return { approval: { release: async () => writer.exec('ROLLBACK') } };
    },
  });
  writer = new DatabaseSync(w.path);
  t.after(() => { writer.close(); journal.close(); });
  await assert.rejects(delegated(journal, input), { code: 'wallet_broadcast_timeout' });
  await assert.rejects(delegated(journal, input, { resume: true }), { code: 'explicit_resume_required' });
  assert.deepEqual([w.calls.broadcast, w.marker(input.logicalAddress).disposition], [0, 'prepared']);
});

test('a signature waiting for a queued send and the send both end at their deadlines', async (t) => {
  const w = approvingWallet(t), { journal, first, seen, signature, second, send } = await overlap(w, undefined, SHORT_DEADLINE);
  t.after(() => journal.close());
  signature.resolve(send);
  // Keep the 200 ms timers from running until the writer wait has used the whole broadcast budget.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 220);
  await Promise.all([assert.rejects(second, { code: 'wallet_sign_timeout' }), assert.rejects(send, { code: 'wallet_broadcast_timeout', message: /This call did not start a broadcast/ })]);
  assert.deepEqual([seen.length, w.marker(first.logicalAddress).disposition], [0, 'prepared']);
  assert.ok(await scopeOf(journal, first));
});

test('a busy sending commit leaves the signed CREATE prepared when the reader releases', async (t) => {
  const w = approvingWallet(t), input = w.input();
  const journal = w.open({
    approveSendAhead: async () => {
      reader.exec('BEGIN');
      reader.prepare('SELECT value FROM journal_meta').get();
      return { approval: { release: async () => reader.exec('ROLLBACK') } };
    },
  });
  const reader = new DatabaseSync(w.path, { readonly: true });
  t.after(() => { reader.close(); journal.close(); });
  await assert.rejects(delegated(journal, input), { code: 'SQLITE_BUSY' });
  assert.equal(journal.withheldMarkerOf(input), 'prepared');
  assert.equal((await scopeOf(journal, input)).hash, w.marker(input.logicalAddress).hash);
  assert.deepEqual(w.calls, { sign: 1, broadcast: 0 });
});

test('a stop or a passed time limit during the wait for a refused sending commit rolls the row back', async (t) => {
  const { exec } = DatabaseSync.prototype, { now } = performance;
  t.after(() => { DatabaseSync.prototype.exec = exec; performance.now = now; });
  for (const [end, code] of [['stop', 'operator_closing'], ['time limit', 'wallet_broadcast_timeout']]) {
    const w = approvingWallet(t), input = w.input(), stop = new AbortController(), steps = [], ended = Promise.withResolvers();
    const journal = w.open({ approvalSignal: stop.signal });
    t.after(() => journal.close());
    w.grant.send = 'open';
    // One short read refuses the commit that keeps `sending`. The microtask runs once the journal waits for its next try.
    DatabaseSync.prototype.exec = function execBesideReader(sql) {
      const run = () => Reflect.apply(exec, this, [sql]);
      if (this.name !== w.path) return run();
      if (sql === 'ROLLBACK' && steps.length > 0) { steps.push(sql); ended.resolve(); return run(); }
      const kept = sql === 'COMMIT' && this.prepare('SELECT value FROM journal_meta WHERE key = ?').get(`payment-create:${input.logicalAddress}`);
      if (!kept || JSON.parse(kept.value).disposition !== 'sending') return run();
      steps.push(sql);
      if (steps.length > 1) { ended.resolve(); return run(); }
      const reader = new DatabaseSync(w.path, { readonly: true });
      Reflect.apply(exec, reader, ['BEGIN']);
      reader.prepare('SELECT value FROM journal_meta').get();
      try { return run(); }
      finally {
        reader.close();
        queueMicrotask(() => { if (end === 'stop') stop.abort(); else performance.now = () => Reflect.apply(now, performance, []) + 60_000; });
      }
    };
    await assert.rejects(delegated(journal, input), { code }, end);
    await ended.promise;
    DatabaseSync.prototype.exec = exec;
    performance.now = now;
    assert.deepEqual(steps, ['COMMIT', 'ROLLBACK'], `${end}: no commit follows the refused one`);
    assert.equal(w.marker(input.logicalAddress).disposition, 'prepared', end);
    assert.deepEqual(w.calls, { sign: 1, broadcast: 0 }, end);
  }
});

test('a final authorization refusal keeps the CREATE for explicit resume', async (t) => {
  const w = approvingWallet(t), input = w.input(), journal = w.open();
  t.after(() => journal.close());
  w.grant.send = 'open';
  let approved = false;
  const checks = [];
  w.grant.atSendApproval = () => { approved = true; };
  const authorize = () => {
    if (!approved) return true;
    const { disposition } = w.marker(input.logicalAddress);
    checks.push(disposition);
    return disposition !== 'sending';
  };
  await assert.rejects(delegated(journal, input, { authorize }), { code: 'wallet_not_authorized' });
  assert.deepEqual(checks, ['prepared', 'sending']);
  const marker = w.marker(input.logicalAddress), scope = await scopeOf(journal, input);
  assert.deepEqual(scope, { operationId: journal.journalId, lane: input.logicalAddress, hash: marker.hash });
  await assert.rejects(delegated(journal, input, { resume: true }), { code: 'explicit_resume_required' });
  assert.deepEqual([w.calls.broadcast, marker.disposition], [0, 'withheld']);
  assert.deepEqual(await delegated(journal, input, { resume: true, scope }), { status: 'rebroadcast', txHash: marker.hash });
  assert.deepEqual(w.calls, { sign: 1, broadcast: 1 });
  assert.equal(await scopeOf(journal, input), null);
});

test('an interrupted authorization keeps the signed CREATE prepared for the next eligible report', async (t) => {
  const wait = (code, cause) => Object.assign(new Error(code, { cause }), { code });
  for (const error of [wait('SQLITE_BUSY'), wait('journal-busy'), wait('tp1_authority_timeout'), wait('operator_closing'),
    wait('stop_check_failed', wait('SQLITE_LOCKED')), wait('stop_check_timeout'),
    Object.assign(wait('seller_stopped'), { reason: 'host-closed' })]) {
    for (const stage of ['prepared', 'sending']) {
      const w = approvingWallet(t), input = w.input(), journal = w.open();
      t.after(() => journal.close());
      let approved = false;
      Object.assign(w.grant, { send: 'open', atSendApproval: () => { approved = true; } });
      const authorize = () => {
        if (approved && w.marker(input.logicalAddress).disposition === stage) throw error;
        return true;
      };
      await assert.rejects(delegated(journal, input, { authorize }), (refusal) =>
        refusal.code === 'wallet_not_authorized' && refusal.cause === error);
      assert.equal(journal.withheldMarkerOf(input), 'prepared');
      assert.deepEqual(w.calls, { sign: 1, broadcast: 0 });
      const scope = await scopeOf(journal, input);
      assert.deepEqual(await delegated(journal, input, { scope, resume: true }), { status: 'rebroadcast', txHash: scope.hash });
      assert.deepEqual(w.calls, { sign: 1, broadcast: 1 });
      assert.equal(await scopeOf(journal, input), null);
    }
  }
});

// The wallet's gate names a route check that ran out of time like every other timeout before a send.
test('after a timeout at the gate the seller sends the same signed CREATE once, and only while its order is open', async (t) => {
  for (const open of [true, false]) {
    const w = approvingWallet(t), input = w.input(), journal = w.open();
    t.after(() => journal.close());
    const saved = () => {
      const db = new DatabaseSync(w.path, { readonly: true });
      try { return db.prepare('SELECT tx_hash, signed_transaction FROM deliverable_creates WHERE logical_address = ?').all(input.logicalAddress); } finally { db.close(); }
    };
    let approved = false;
    Object.assign(w.grant, { send: 'open', atSendApproval: () => { approved = true; } });
    await assert.rejects(delegated(journal, input, { authorize: () => {
      if (approved) throw Object.assign(new Error('the effect pass deadline passed'), { code: 'tp1_authority_timeout' });
      return true;
    } }), { code: 'wallet_not_authorized' });
    const rows = saved(), txHash = rows[0].tx_hash, scope = await scopeOf(journal, input);
    assert.deepEqual([journal.withheldMarkerOf(input), scope.hash, w.calls], ['prepared', txHash, { sign: 1, broadcast: 0 }]);
    const next = delegated(journal, input, { scope, resume: true, authorize: () => open });
    if (open) assert.deepEqual(await next, { status: 'rebroadcast', txHash });
    else await assert.rejects(next, { code: 'wallet_not_authorized' });
    assert.deepEqual(w.calls, { sign: 1, broadcast: open ? 1 : 0 });
    assert.deepEqual(saved(), rows, 'the signed bytes stay as they were');
    if (open) {
      await Promise.allSettled([delegated(journal, input, { scope, resume: true })]);
      assert.deepEqual(w.calls, { sign: 1, broadcast: 1 }, 'a second request sends nothing');
    }
  }
});

test('authorization requires a synchronous true answer before sending', async (t) => {
  const busy = Object.assign(new Error('waiting'), { code: 'SQLITE_BUSY' });
  for (const answer of [() => false, () => busy, () => Promise.resolve(true), () => { throw true; },
    () => { throw Object.assign(new Error('stopped'), { code: 'seller_stopped' }); }]) {
    const w = approvingWallet(t), input = w.input(), journal = w.open();
    t.after(() => journal.close());
    let approved = false;
    Object.assign(w.grant, { send: 'open', atSendApproval: () => { approved = true; } });
    await assert.rejects(delegated(journal, input, { authorize: () => approved ? answer() : true }), { code: 'wallet_not_authorized' });
    assert.equal(journal.withheldMarkerOf(input), 'withheld');
    assert.deepEqual(w.calls, { sign: 1, broadcast: 0 });
  }
});

// Grant the send during the other signature. Observe the commit from a second connection inside broadcast.
// The time limits stand still here, so the case waits for its events and not for the machine's speed.
async function interruptBroadcast(w, checkpoint) {
  return withWalletClockPaused(() => interruptedBroadcast(w, checkpoint));
}

async function interruptedBroadcast(w, checkpoint) {
  const entered = Promise.withResolvers(), answer = Promise.withResolvers();
  const { journal, first, other, send, second, signature, seen } = await overlap(w, ({ txHash }, marker, jobId) => {
    assert.deepEqual(marker, { jobId, hash: txHash, disposition: 'sending' });
    if (checkpoint) {
      writeFileSync(checkpoint, JSON.stringify({ marker, calls: w.calls, chain: w.node.chain }));
      process.kill(process.pid, 'SIGKILL');
    }
    entered.resolve(marker);
    return answer.promise;
  });
  try {
    assert.deepEqual(seen, [], 'the open signature holds the writer');
    signature.reject(new Error('TEST second signature refused'));
    await assert.rejects(second, /TEST second signature refused/);
    const marker = await Promise.race([entered.promise, send]);
    assert.deepEqual(w.marker(first.logicalAddress), marker);
    assert.equal(w.marker(other.logicalAddress), null);
    assert.equal(await scopeOf(journal, first), null);
    return marker;
  } finally {
    answer.resolve();
    try { await send; } finally { journal.close(); }
  }
}

if (process.argv[2] === 'stop-during-broadcast') {
  await interruptBroadcast(walletAt(process.argv[3]), process.argv[4]);
  assert.fail('the broadcast must reach the checkpoint');
}

async function settleAfterRestart(t, w, marker) {
  const input = w.input(), reads = [];
  const journal = w.open({ readTransactionState: async ({ txHash }) => {
    reads.push(txHash);
    return { state: w.node.transactionState(txHash), checkedThroughBlock: w.node.accountNonce() };
  } });
  t.after(() => journal.close());
  w.grant.send = 'open';
  assert.deepEqual(w.marker(input.logicalAddress), marker);
  assert.equal(await scopeOf(journal, input), null);
  const scope = { operationId: journal.journalId, lane: input.logicalAddress, hash: marker.hash };
  const before = w.steps.length;
  assert.equal((await delegated(journal, input, { resume: true })).status, 'pending');
  assert.deepEqual(reads, [marker.hash]);
  await assert.rejects(delegated(journal, input, { resume: true, scope }), { code: 'session_scope_refused' });
  assert.deepEqual(w.marker(input.logicalAddress), marker);
  w.node.land(marker.hash);
  assert.deepEqual(await delegated(journal, input, { resume: true }), { status: 'applied', txHash: marker.hash });
  assert.deepEqual(w.marker(input.logicalAddress), { ...marker, disposition: 'applied' });
  assert.deepEqual(w.steps.slice(before), [], 'no approval, signature or send on restart');
  assert.deepEqual(w.calls, { sign: 1, broadcast: 1 });
}

test('a delegated CREATE waits for another signature to fail and reopens for readback', async (t) => {
  const w = approvingWallet(t);
  await settleAfterRestart(t, w, await interruptBroadcast(w));
});

test('a process killed inside a delegated broadcast reopens for readback only', async (t) => {
  const w = approvingWallet(t), checkpoint = w.path + '.sent';
  const child = spawnSync(process.execPath, ['--experimental-vm-modules', fileURLToPath(import.meta.url), 'stop-during-broadcast', w.path, checkpoint],
    { encoding: 'utf8', timeout: 60000 });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  const { marker, calls, chain } = JSON.parse(readFileSync(checkpoint, 'utf8'));
  Object.assign(w.calls, calls);
  Object.assign(w.node.chain, chain);
  await settleAfterRestart(t, w, marker);
});

test('an applied CREATE stays held across a complete absence answer at its nonce', async (t) => {
  const w = approvingWallet(t), input = w.input();
  let journal = w.open();
  w.grant.send = 'open';
  const { reconciliationId: hash } = await waitForSend(journal, input);
  assert.deepEqual(await delegated(journal, input, { resume: true }), { status: 'applied', txHash: hash });
  journal.close();
  journal = w.open({ readTransactionState: async () => ({ state: 'absent', checkedThroughBlock: w.node.accountNonce() }) });
  t.after(() => journal.close());
  const before = w.steps.length;
  await assert.rejects(delegated(journal, input), { code: 'wallet_journal_conflict' });
  assert.deepEqual(w.marker(input.logicalAddress), { jobId: input.jobId, hash, disposition: 'applied' });
  assert.deepEqual(w.steps.slice(before), []);
  assert.deepEqual(w.calls, { sign: 1, broadcast: 1 });
});

test('send approval requires the retained CREATE to remain live', async (t) => {
  const w = approvingWallet(t), input = w.input(), journal = w.open();
  t.after(() => journal.close());
  w.grant.send = 'open';
  w.grant.atSendApproval = () => {
    const db = new DatabaseSync(w.path);
    try { assert.equal(db.prepare('DELETE FROM deliverable_creates WHERE logical_address = ?').run(input.logicalAddress).changes, 1); }
    finally { db.close(); }
  };
  await assert.rejects(delegated(journal, input), { code: 'wallet_journal_conflict' });
  assert.equal(await scopeOf(journal, input), null);
  assert.deepEqual(w.calls, { sign: 1, broadcast: 0 });
});

test('the marker store refuses both replacement and send of a live sending CREATE', async (t) => {
  const w = approvingWallet(t), input = w.input(), journal = w.open({ broadcast: async () => { w.calls.broadcast++; } });
  t.after(() => journal.close());
  w.grant.send = 'open';
  const { reconciliationId: txHash } = await waitForSend(journal, input);
  const marker = w.marker(input.logicalAddress), db = new DatabaseSync(w.path);
  t.after(() => db.close());
  const store = createPaymentCreateMarkers({ db, table: 'deliverable_creates', journalId: journal.journalId });
  assert.throws(() => store.keepPrepared(input, 'a'.repeat(64)), { code: 'wallet_journal_conflict' });
  const send = store.markedSend({
    activeRig: () => false, network: { assertWrite() {} }, locked: (run) => run(), assertLiveRow() {},
    approvalWait: new AbortController().signal, readTimeoutMs: 200, withDeadline: (run) => run(new AbortController().signal),
    broadcast: () => { w.calls.broadcast++; },
  });
  await assert.rejects(send({ txHash }, allow, input, undefined, marker), { code: 'payment_create_unresolved' });
  assert.deepEqual(w.marker(input.logicalAddress), marker);
  assert.deepEqual(w.calls, { sign: 1, broadcast: 1 });
});

test('a stop during SQLite writer contention ends the send wait before broadcast', async (t) => {
  const w = approvingWallet(t), input = w.input(), stop = new AbortController();
  let writer = null;
  const journal = w.open({
    approvalSignal: stop.signal,
    approveSendAhead: async () => stopOnWriterWait(writer, stop),
  });
  writer = new DatabaseSync(w.path);
  t.after(() => { writer.close(); journal.close(); });
  await assert.rejects(waitForSend(journal, input), { code: 'operator_closing' });
  assert.equal(w.marker(input.logicalAddress).disposition, 'prepared');
  assert.deepEqual(w.calls, { sign: 1, broadcast: 0 });
});

test('a sending marker without its signed row blocks a new signature', async (t) => {
  const w = approvingWallet(t), input = w.input(), journal = w.open({ broadcast: async () => { w.calls.broadcast++; } });
  t.after(() => journal.close());
  w.grant.send = 'open';
  const { reconciliationId: hash } = await waitForSend(journal, input);
  const db = new DatabaseSync(w.path);
  try { assert.equal(db.prepare('DELETE FROM deliverable_creates WHERE tx_hash = ?').run(hash).changes, 1); }
  finally { db.close(); }
  await assert.rejects(delegated(journal, input, { resume: true }), { code: 'wallet_journal_conflict' });
  await assert.rejects(delegated(journal, input), { code: 'wallet_journal_conflict' });
  await assert.rejects(direct(journal, input), { code: 'wallet_journal_conflict' });
  assert.deepEqual(w.marker(input.logicalAddress), { jobId: input.jobId, hash, disposition: 'sending' });
  assert.deepEqual(w.calls, { sign: 1, broadcast: 1 });
});

test('a delegated CREATE waits for its own proof before replacement', async (t) => {
  const w = approvingWallet(t), input = w.input(), journal = w.open({ broadcast: async () => { w.calls.broadcast++; } });
  t.after(() => journal.close());
  w.grant.send = 'open';
  const first = await waitForSend(journal, input);
  assert.equal((await delegated(journal, input, { resume: true })).status, 'pending');
  assert.equal(w.marker(input.logicalAddress).disposition, 'sending');
  w.node.other();
  await assert.rejects(delegated(journal, input, { resume: true }), { code: 'wallet_journal_conflict' });
  assert.deepEqual(w.calls, { sign: 1, broadcast: 1 });
  w.node.proveOver(first.reconciliationId);
  assert.equal((await delegated(journal, input, { resume: true })).status, 'unsigned');
  assert.equal(await scopeOf(journal, input), null);
  const second = await waitForSend(journal, input);
  assert.notEqual(second.reconciliationId, first.reconciliationId);
  assert.deepEqual(w.marker(input.logicalAddress), { jobId: input.jobId, hash: second.reconciliationId, disposition: 'sending' });
  assert.deepEqual(w.calls, { sign: 2, broadcast: 2 });
});

test('an applied delegated CREATE needs no send approval after a failed read', async (t) => {
  const w = approvingWallet(t), input = w.input();
  let journal = w.open();
  w.grant.send = 'open';
  const { reconciliationId: hash } = await waitForSend(journal, input);
  assert.deepEqual(await delegated(journal, input, { resume: true }), { status: 'applied', txHash: hash });
  journal.close();
  journal = w.open({ readTransactionState: async () => { throw new Error('TEST no transaction answer'); } });
  t.after(() => journal.close());
  const before = w.steps.length;
  for (const grant of ['declined', 'open']) {
    w.grant.send = grant;
    assert.equal((await delegated(journal, input, { resume: true })).status, 'pending');
    assert.deepEqual(w.marker(input.logicalAddress), { jobId: input.jobId, hash, disposition: 'applied' });
    assert.equal(await scopeOf(journal, input), null);
  }
  assert.deepEqual(w.steps.slice(before), []);
  assert.deepEqual(w.calls, { sign: 1, broadcast: 1 });
});

test('a delegated CREATE kept prepared across a separate writer process or a stop sends the kept bytes once on resume', async (t) => {
  // Separate process holding the SQLite writer lock during the send wait.
  const w = approvingWallet(t), input = w.input(), sent = [];
  let journal = w.open({ broadcast: async (signed) => { w.calls.broadcast++; sent.push(signed.signedTransaction); w.node.land(signed.txHash); } });
  t.after(() => journal.close());
  let holder = null;
  const holdInChild = async () => {
    const code = "import DatabaseSync from 'better-sqlite3';const db=new DatabaseSync(process.argv[1]);db.exec('BEGIN IMMEDIATE');process.stdout.write('locked\\n');process.stdin.resume();process.stdin.once('end',()=>{db.exec('ROLLBACK');db.close();});";
    holder = spawn(process.execPath, ['--input-type=module', '-e', code, w.path], { stdio: ['pipe', 'pipe', 'pipe'] });
    await new Promise((resolve, reject) => {
      holder.once('error', reject);
      holder.stdout.once('data', resolve);
      holder.once('exit', (status) => reject(new Error(`holder exited early: ${status}`)));
    });
  };
  const releaseChild = async () => {
    if (!holder) return;
    const child = holder; holder = null;
    await new Promise((resolve) => { child.once('close', resolve); child.stdin.end(); });
  };
  t.after(releaseChild);
  journal.close();
  journal = w.open({
    ...SHORT_DEADLINE,
    approveSendAhead: async () => {
      await holdInChild();
      return { approval: { release: releaseChild } };
    },
    broadcast: async (signed) => { w.calls.broadcast++; sent.push(signed.signedTransaction); w.node.land(signed.txHash); },
  });
  await assert.rejects(delegated(journal, input), { code: 'wallet_broadcast_timeout' });
  const kept = await journal.readSignedProjection(input);
  assert.equal(w.marker(input.logicalAddress).disposition, 'prepared');
  assert.deepEqual([w.calls.sign, w.calls.broadcast], [1, 0]);
  journal.close();
  journal = w.open({ broadcast: async (signed) => { w.calls.broadcast++; sent.push(signed.signedTransaction); w.node.land(signed.txHash); } });
  w.grant.send = 'open';
  const scope = await scopeOf(journal, input);
  assert.equal((await waitForSend(journal, input, { resume: true, scope })).status, 'rebroadcast');
  assert.deepEqual([w.calls.sign, w.calls.broadcast, sent.length], [1, 1, 1]);
  assert.deepEqual(JSON.parse(sent[0]), kept);

  // Stop and reopen during the writer wait; release the lock before withhold runs.
  const s = approvingWallet(t), sInput = s.input(), sSent = [];
  const stop = new AbortController();
  let writer = null;
  let sJournal = s.open({
    approvalSignal: stop.signal,
    approveSendAhead: async () => stopOnWriterWait(writer, stop),
    broadcast: async (signed) => { s.calls.broadcast++; sSent.push(signed.signedTransaction); s.node.land(signed.txHash); },
  });
  writer = new DatabaseSync(s.path);
  t.after(() => { writer.close(); sJournal.close(); });
  await assert.rejects(waitForSend(sJournal, sInput), { code: 'operator_closing' });
  const sKept = await sJournal.readSignedProjection(sInput);
  assert.equal(s.marker(sInput.logicalAddress).disposition, 'prepared');
  sJournal.close();
  sJournal = s.open({ broadcast: async (signed) => { s.calls.broadcast++; sSent.push(signed.signedTransaction); s.node.land(signed.txHash); } });
  s.grant.send = 'open';
  const sScope = await scopeOf(sJournal, sInput);
  assert.equal((await waitForSend(sJournal, sInput, { resume: true, scope: sScope })).status, 'rebroadcast');
  assert.deepEqual([s.calls.sign, s.calls.broadcast, sSent.length], [1, 1, 1]);
  assert.deepEqual(JSON.parse(sSent[0]), sKept);
});

test('a commit error after sending is saved leaves the CREATE readback only, and an unplaced error withholds', async (t) => {
  for (const code of ['SQLITE_BUSY', 'SQLITE_IOERR']) {
    const w = approvingWallet(t), input = w.input(), journal = w.open();
    t.after(() => journal.close());
    await assert.rejects(delegated(journal, input), { code: 'approval_required' });
    w.rewriteMarker(input.logicalAddress, 'prepared');
    const db = new DatabaseSync(w.path);
    t.after(() => db.close());
    const store = createPaymentCreateMarkers({ db, table: 'deliverable_creates', journalId: journal.journalId });
    const marker = w.marker(input.logicalAddress);
    let broadcasts = 0, failedOnce = false;
    const send = store.markedSend({
      activeRig: () => false, network: { assertWrite() {} }, assertLiveRow() {},
      locked: async (run) => {
        if (!failedOnce) { failedOnce = true; run(); throw Object.assign(new Error(`TEST ${code}`), { code }); }
        return run();
      },
      authorizationOf: (permit) => () => { permit(); return true; },
      approvalWait: new AbortController().signal,
      keptUnsent: (txHash, cause) => Object.assign(new Error('kept unsent', { cause }), { code: 'operator_closing', txHash }),
      approvesAhead: true, approveSendAhead: async () => ({ approval: { release: async () => {} } }),
      readSignatureDomain: async () => null, readTimeoutMs: 200,
      withDeadline: (run) => run(new AbortController().signal),
      broadcast: async () => { broadcasts++; },
    });
    await assert.rejects(send({ signedTransaction: '{}', txHash: marker.hash }, allow, input, undefined, marker), { code });
    assert.equal(w.marker(input.logicalAddress).disposition, 'sending');
    assert.equal(await scopeOf(journal, input), null);
    assert.equal(journal.withheldMarkerOf(input), null);
    assert.deepEqual(store.sendDecision(input, { live: { txHash: marker.hash }, applied: false }, null, 'delegated'), { readback: true });
    assert.equal(broadcasts, 0);
  }
  const u = approvingWallet(t), uInput = u.input(), uJournal = u.open();
  t.after(() => uJournal.close());
  await assert.rejects(delegated(uJournal, uInput), { code: 'approval_required' });
  u.rewriteMarker(uInput.logicalAddress, 'prepared');
  const uDb = new DatabaseSync(u.path);
  t.after(() => uDb.close());
  const uStore = createPaymentCreateMarkers({ db: uDb, table: 'deliverable_creates', journalId: uJournal.journalId });
  const uMarker = u.marker(uInput.logicalAddress);
  const uSend = uStore.markedSend({
    activeRig: () => false, network: { assertWrite() {} }, assertLiveRow() {},
    locked: async (run) => run(),
    authorizationOf: (permit) => () => { permit(); return true; },
    approvalWait: new AbortController().signal,
    keptUnsent: (txHash, cause) => Object.assign(new Error('kept unsent', { cause }), { code: 'operator_closing', txHash }),
    approvesAhead: true, approveSendAhead: async () => { throw Object.assign(new Error('TEST unplaced'), { code: 'unexpected_fault' }); },
    readSignatureDomain: async () => null, readTimeoutMs: 200,
    withDeadline: (run) => run(new AbortController().signal),
    broadcast: async () => { throw new Error('must not broadcast'); },
  });
  await assert.rejects(uSend({ signedTransaction: '{}', txHash: uMarker.hash }, allow, uInput, undefined, uMarker), { code: 'unexpected_fault' });
  assert.equal(u.marker(uInput.logicalAddress).disposition, 'withheld');
});

test('an approval or authorization refusal during a stop writes withheld', async (t) => {
  for (const code of ['user_rejected', 'wallet_not_authorized', 'approval_required', 'approval_refused', 'approval_mismatch', 'context_authorization_required', 'session_scope_refused']) {
    const w = approvingWallet(t), input = w.input(), stop = new AbortController();
    const journal = w.open({
      approvalSignal: stop.signal,
      approveSendAhead: async () => {
        stop.abort();
        throw Object.assign(new Error(`TEST ${code}`), { code });
      },
    });
    t.after(() => journal.close());
    await assert.rejects(delegated(journal, input), (error) => {
      assert.equal(error?.code, 'operator_closing');
      assert.equal(error?.cause?.code, code);
      return true;
    });
    assert.equal(w.marker(input.logicalAddress).disposition, 'withheld');
    assert.equal(journal.withheldMarkerOf(input), 'withheld');
    assert.deepEqual(w.calls, { sign: 1, broadcast: 0 });
  }
  const w = approvingWallet(t), input = w.input(), stop = new AbortController();
  const journal = w.open({
    approvalSignal: stop.signal,
    approveSendAhead: async () => {
      const leaf = Object.assign(new Error('TEST user_rejected'), { code: 'user_rejected' });
      const inner = Object.assign(new Error('TEST inner stop', { cause: leaf }), { code: 'operator_closing' });
      stop.abort(inner);
      throw inner;
    },
  });
  t.after(() => journal.close());
  await assert.rejects(delegated(journal, input), { code: 'operator_closing' });
  assert.equal(w.marker(input.logicalAddress).disposition, 'withheld');
  assert.deepEqual(w.calls, { sign: 1, broadcast: 0 });
});

test('operator_closing leaves prepared only when its cause is absent, an abort, or a wait or lock interruption', async (t) => {
  const runMarked = async (error, { abortDuringAsk = false, expected } = {}) => {
    const w = approvingWallet(t), input = w.input(), journal = w.open();
    t.after(() => journal.close());
    await assert.rejects(delegated(journal, input), { code: 'approval_required' });
    w.rewriteMarker(input.logicalAddress, 'prepared');
    const db = new DatabaseSync(w.path);
    t.after(() => db.close());
    const store = createPaymentCreateMarkers({ db, table: 'deliverable_creates', journalId: journal.journalId });
    const marker = w.marker(input.logicalAddress);
    const stop = new AbortController();
    const send = store.markedSend({
      activeRig: () => false, network: { assertWrite() {} }, assertLiveRow() {},
      locked: async (run) => run(),
      authorizationOf: (permit) => () => { permit(); return true; },
      approvalWait: stop.signal,
      keptUnsent: (txHash, cause) => Object.assign(new Error('kept unsent', { cause }), { code: 'operator_closing', txHash }),
      approvesAhead: true,
      approveSendAhead: async () => { if (abortDuringAsk) stop.abort(); throw error; },
      readSignatureDomain: async () => null, readTimeoutMs: 200,
      withDeadline: (run) => run(new AbortController().signal),
      broadcast: async () => { throw new Error('must not broadcast'); },
    });
    await assert.rejects(send({ signedTransaction: '{}', txHash: marker.hash }, allow, input, undefined, marker), { code: 'operator_closing' });
    assert.equal(w.marker(input.logicalAddress).disposition, expected, String(error?.code ?? error?.name));
  };
  for (const code of ['unexpected_fault', 'SQLITE_IOERR', 'retained_transaction_invalid', 'kit_operation_guard_off', 'profile_not_admitted', 'transaction_already_executed', 'not-authorized']) {
    await runMarked(Object.assign(new Error(`TEST ${code}`), { code }), { abortDuringAsk: true, expected: 'withheld' });
  }
  await runMarked(Object.assign(new Error('TEST nested', { cause: Object.assign(new Error('TEST leaf'), { code: 'unexpected_fault' }) }), { code: 'operator_closing' }), { abortDuringAsk: true, expected: 'withheld' });
  const cycle = Object.assign(new Error('TEST cycle'), { code: 'operator_closing' });
  cycle.cause = cycle;
  await runMarked(cycle, { expected: 'withheld' });
  await runMarked(Object.assign(new Error('TEST no cause'), { code: 'operator_closing' }), { expected: 'prepared' });
  await runMarked(Object.assign(new Error('TEST abort', { cause: new DOMException('aborted', 'AbortError') }), { code: 'operator_closing' }), { expected: 'prepared' });
  await runMarked(Object.assign(new Error('TEST abort err', { cause: Object.assign(new Error('aborted'), { code: 'ABORT_ERR' }) }), { code: 'operator_closing' }), { expected: 'prepared' });
  await runMarked(Object.assign(new Error('TEST busy'), { code: 'wallet_journal_busy' }), { abortDuringAsk: true, expected: 'prepared' });
});

test('waiting, busy, locked, and unreadable domain errors before sending keep the CREATE prepared', async (t) => {
  const runMarked = async (code, { activeRig = false, domainError = null, expected = 'prepared' } = {}) => {
    const w = approvingWallet(t), input = w.input(), journal = w.open();
    t.after(() => journal.close());
    await assert.rejects(delegated(journal, input), { code: 'approval_required' });
    w.rewriteMarker(input.logicalAddress, 'prepared');
    const db = new DatabaseSync(w.path);
    t.after(() => db.close());
    const store = createPaymentCreateMarkers({ db, table: 'deliverable_creates', journalId: journal.journalId });
    const marker = w.marker(input.logicalAddress);
    let failedOnce = false;
    const send = store.markedSend({
      activeRig: () => activeRig, network: { assertWrite() {} }, assertLiveRow() {},
      locked: async (run) => {
        if (!domainError && !failedOnce) { failedOnce = true; throw Object.assign(new Error(`TEST ${code}`), { code }); }
        return run();
      },
      authorizationOf: (permit) => () => { permit(); return true; },
      approvalWait: new AbortController().signal,
      keptUnsent: (txHash, cause) => Object.assign(new Error('kept unsent', { cause }), { code: 'operator_closing', txHash }),
      approvesAhead: true, approveSendAhead: async () => ({ approval: { release: async () => {} } }),
      readSignatureDomain: async () => { if (domainError) throw domainError; return null; }, readTimeoutMs: 200,
      withDeadline: (run) => run(new AbortController().signal),
      broadcast: async () => { throw new Error('must not broadcast'); },
    });
    await assert.rejects(send({ signedTransaction: '{}', txHash: marker.hash }, allow, input, undefined, marker), { code });
    assert.equal(w.marker(input.logicalAddress).disposition, expected, code);
  };
  await runMarked('wallet_signature_domain_unreadable', {
    activeRig: true,
    domainError: Object.assign(new Error('TEST domain read timed out', { cause: new Error('timed out') }), { code: 'wallet_signature_domain_unreadable' }),
  });
  for (const code of ['wallet_journal_busy', 'SQLITE_LOCKED', 'SQLITE_BUSY_RECOVERY', 'SQLITE_BUSY_SNAPSHOT', 'SQLITE_LOCKED_SHAREDCACHE', 'SQLITE_LOCKED_VTAB']) {
    await runMarked(code);
  }
  await runMarked('SQLITE_BUSYISH', { expected: 'withheld' });
});

test('pre-send read and lock failures stay prepared, including inside approval_required', async (t) => {
  const runSendError = async (error, { abortDuringAsk = false, expected } = {}) => {
    const w = approvingWallet(t), input = w.input(), journal = w.open();
    t.after(() => journal.close());
    await assert.rejects(delegated(journal, input), { code: 'approval_required' });
    w.rewriteMarker(input.logicalAddress, 'prepared');
    const db = new DatabaseSync(w.path);
    t.after(() => db.close());
    const store = createPaymentCreateMarkers({ db, table: 'deliverable_creates', journalId: journal.journalId });
    const marker = w.marker(input.logicalAddress);
    const stop = new AbortController();
    const send = store.markedSend({
      activeRig: () => false, network: { assertWrite() {} }, assertLiveRow() {},
      locked: async (run) => run(),
      authorizationOf: (permit) => () => { permit(); return true; },
      approvalWait: stop.signal,
      keptUnsent: (txHash, cause) => Object.assign(new Error('kept unsent', { cause }), { code: 'operator_closing', txHash }),
      approvesAhead: true,
      approveSendAhead: async () => { if (abortDuringAsk) stop.abort(); throw error; },
      readSignatureDomain: async () => null, readTimeoutMs: 200,
      withDeadline: (run) => run(new AbortController().signal),
      broadcast: async () => { throw new Error('must not broadcast'); },
    });
    const expectedCode = abortDuringAsk ? 'operator_closing' : error.code;
    await assert.rejects(send({ signedTransaction: '{}', txHash: marker.hash }, allow, input, undefined, marker), (caught) => {
      if (expectedCode !== undefined) assert.equal(caught?.code, expectedCode);
      else assert.equal(caught, error);
      return true;
    });
    assert.equal(w.marker(input.logicalAddress).disposition, expected, String(error?.code ?? error?.kind));
  };
  const retryable = [
    Object.assign(new Error('TEST journal busy'), { code: 'journal-busy' }),
    Object.assign(new Error('TEST authority timeout'), { code: 'tp1_authority_timeout' }),
    Object.assign(new Error('TEST upstream unavailable'), { code: 'upstream_unavailable' }),
    new OutboundError('timeout', 'TEST outbound timeout'),
    new OutboundError('unavailable', 'TEST outbound unavailable'),
  ];
  for (const error of retryable) {
    await runSendError(error, { expected: 'prepared' });
    await runSendError(Object.assign(new Error('TEST wrapped', { cause: error }), { code: 'approval_required' }), { expected: 'prepared' });
  }
  await runSendError(Object.assign(new Error('TEST wrapped', { cause: Object.assign(new Error('TEST busy'), { code: 'journal-busy' }) }), { code: 'approval_required' }), { abortDuringAsk: true, expected: 'prepared' });
  await runSendError(Object.assign(new Error('TEST wrapped closing', { cause: Object.assign(new Error('TEST closing'), { code: 'operator_closing' }) }), { code: 'approval_required' }), { expected: 'prepared' });
  const withheld = [
    new OutboundError('invalid', 'TEST outbound invalid'),
    new OutboundError('not-found', 'TEST outbound not found'),
    Object.assign(new Error('TEST fake kind'), { kind: 'timeout' }),
    Object.assign(new Error('TEST network'), { code: 'network_profile_mismatch' }),
    Object.assign(new Error('TEST transport'), { code: 'transport_mismatch' }),
    Object.assign(new Error('TEST reply'), { code: 'node_reply_invalid' }),
    Object.assign(new Error('TEST executed'), { code: 'transaction_already_executed' }),
    Object.assign(new Error('TEST missing approval'), { code: 'approval_required' }),
    Object.assign(new Error('TEST closed approval', { cause: new Error('the approval is no longer open') }), { code: 'approval_required' }),
    Object.assign(new Error('TEST mismatch', { cause: Object.assign(new Error('TEST mismatch'), { code: 'approval_mismatch' }) }), { code: 'approval_required' }),
    Object.assign(new Error('TEST network', { cause: Object.assign(new Error('TEST network'), { code: 'network_profile_mismatch' }) }), { code: 'approval_required' }),
    Object.assign(new Error('TEST invalid outbound', { cause: new OutboundError('invalid', 'TEST invalid') }), { code: 'approval_required' }),
  ];
  for (const error of withheld) await runSendError(error, { expected: 'withheld' });
  await runSendError(Object.assign(new Error('TEST mismatch', { cause: Object.assign(new Error('TEST mismatch'), { code: 'approval_mismatch' }) }), { code: 'approval_required' }), { abortDuringAsk: true, expected: 'withheld' });
});

test('delegated submit and resume only read back a live CREATE without its marker', async (t) => {
  const w = approvingWallet(t), input = w.input(), journal = w.open({ broadcast: async () => { w.calls.broadcast++; } });
  t.after(() => journal.close());
  w.grant.send = 'open';
  await waitForSend(journal, input);
  const db = new DatabaseSync(w.path);
  try { assert.equal(db.prepare('DELETE FROM journal_meta WHERE key = ?').run(`payment-create:${input.logicalAddress}`).changes, 1); }
  finally { db.close(); }
  assert.equal(await scopeOf(journal, input), null);
  assert.equal((await delegated(journal, input, { resume: true })).status, 'pending');
  await assert.rejects(delegated(journal, input), { code: 'payment_create_unresolved' });
  assert.deepEqual(w.calls, { sign: 1, broadcast: 1 });
});

test('a delegated Deliverable reopens at each saved send decision and delivers its kept bytes once', async (t) => {
  const w = approvingWallet(t), input = w.input();
  let journal = w.open();
  t.after(() => journal.close());
  const reopen = async (state) => {
    journal.close();
    journal = w.open();
    assert.equal(w.marker(input.logicalAddress).disposition, state);
    return scopeOf(journal, input);
  };
  w.grant.send = 'hang';
  const waiting = new Promise((resolve) => { w.grant.waiting = resolve; });
  const first = delegated(journal, input);
  await Promise.race([waiting, first]);
  journal.close();
  await assert.rejects(first, { code: 'operator_closing' });
  journal = w.open();
  const scope = await scopeOf(journal, input);
  assert.equal(w.marker(input.logicalAddress).disposition, 'prepared');
  w.grant.send = 'declined';
  assert.equal((await delegated(journal, input, { scope, resume: true })).status, 'pending');
  assert.deepEqual(await reopen('withheld'), scope);
  assert.deepEqual(w.calls, { sign: 1, broadcast: 0 });
  w.grant.send = 'open';
  assert.deepEqual(await delegated(journal, input, { scope, resume: true }), { status: 'rebroadcast', txHash: scope.hash });
  assert.equal(await reopen('sending'), null);
  const applied = { status: 'applied', txHash: scope.hash };
  assert.deepEqual(await delegated(journal, input, { resume: true }), applied);
  assert.equal(await reopen('applied'), null);
  assert.deepEqual(await delegated(journal, input, { resume: true }), applied);
  assert.deepEqual(w.calls, { sign: 1, broadcast: 1 });
});

test('two seller processes share one send decision for a withheld Deliverable', async (t) => {
  const w = approvingWallet(t), input = w.input(), journal = w.open();
  t.after(() => journal.close());
  await assert.rejects(delegated(journal, input), { code: 'approval_required' });
  const scope = await scopeOf(journal, input), db = new DatabaseSync(w.path, { readonly: true });
  let signed, other;
  try { signed = db.prepare('SELECT signed_transaction FROM deliverable_creates WHERE tx_hash = ?').get(scope.hash).signed_transaction; }
  finally { db.close(); }
  w.grant.send = 'open';
  w.grant.atSendApproval = () => {
    const child = fileURLToPath(new URL('./helpers/deliverable-resume-child.mjs', import.meta.url));
    other = JSON.parse(execFileSync(process.execPath, [child], { input: JSON.stringify({ path: w.path, input, scope }), encoding: 'utf8', timeout: 30_000 }));
  };
  const waiting = await delegated(journal, input, { scope, resume: true });
  assert.deepEqual(other, { answer: { status: 'rebroadcast', txHash: scope.hash }, sent: [signed] });
  assert.equal(waiting.status, 'pending');
  assert.equal(w.marker(input.logicalAddress).disposition, 'sending');
  assert.equal((await delegated(journal, input, { resume: true })).status, 'pending');
  w.node.land(scope.hash);
  assert.deepEqual(await delegated(journal, input, { resume: true }), { status: 'applied', txHash: scope.hash });
  assert.deepEqual(w.calls, { sign: 1, broadcast: 0 });
});

test('a signed replacement keeps its own send scope through restart after the first CREATE has a proven end', async (t) => {
  const w = approvingWallet(t), input = w.input();
  let journal = w.open();
  t.after(() => journal.close());
  await assert.rejects(delegated(journal, input), { code: 'approval_required' });
  const prior = await scopeOf(journal, input);
  w.node.proveOver(prior.hash);
  assert.equal((await delegated(journal, input, { scope: prior, resume: true })).status, 'unsigned');
  await assert.rejects(delegated(journal, input), { code: 'approval_required' });
  const scope = await scopeOf(journal, input);
  assert.notEqual(scope.hash, prior.hash);
  journal.close();
  journal = w.open();
  w.grant.send = 'open';
  await assert.rejects(delegated(journal, input, { scope: prior, resume: true }), { code: 'session_scope_refused' });
  assert.deepEqual(await scopeOf(journal, input), scope);
  assert.deepEqual(w.calls, { sign: 2, broadcast: 0 });
  assert.deepEqual(await delegated(journal, input, { scope, resume: true }), { status: 'rebroadcast', txHash: scope.hash });
  assert.deepEqual(await delegated(journal, input, { resume: true }), { status: 'applied', txHash: scope.hash });
  assert.deepEqual(w.node.chain.applied, [scope.hash]);
  assert.deepEqual(w.calls, { sign: 2, broadcast: 1 });
});

for (const state of ['missing', 'prior hash', 'applied', 'unknown']) {
  test(`a kept delegated Deliverable stays on readback with a ${state} marker`, async (t) => {
    const w = approvingWallet(t), input = w.input(), journal = w.open();
    t.after(() => journal.close());
    await assert.rejects(delegated(journal, input), { code: 'approval_required' });
    const scope = await scopeOf(journal, input), db = new DatabaseSync(w.path);
    try {
      const key = 'payment-create:' + input.logicalAddress, marker = w.marker(input.logicalAddress);
      if (state === 'missing') db.prepare('DELETE FROM journal_meta WHERE key = ?').run(key);
      else {
        const saved = state === 'prior hash' ? { ...marker, hash: 'b'.repeat(64) } : { ...marker, disposition: state };
        db.prepare('UPDATE journal_meta SET value = ? WHERE key = ?').run(JSON.stringify(saved), key);
      }
    } finally { db.close(); }
    w.grant.send = 'open';
    assert.equal(await scopeOf(journal, input), null);
    await assert.rejects(delegated(journal, input, { scope, resume: true }), { code: 'session_scope_refused' });
    assert.equal((await delegated(journal, input, { resume: true })).status, 'pending');
    await assert.rejects(delegated(journal, input), { code: 'payment_create_unresolved' });
    assert.deepEqual(w.calls, { sign: 1, broadcast: 0 });
    w.node.land(scope.hash);
    assert.deepEqual(await delegated(journal, input, { resume: true }), { status: 'applied', txHash: scope.hash });
    assert.deepEqual(w.calls, { sign: 1, broadcast: 0 });
  });
}

test('a saved send decision needs a live Deliverable at dispatch or a proven end before another signature', async (t) => {
  const w = approvingWallet(t), input = w.input(), journal = w.open();
  t.after(() => journal.close());
  await assert.rejects(delegated(journal, input), { code: 'approval_required' });
  const scope = await scopeOf(journal, input);
  w.grant.send = 'open';
  w.grant.atSendApproval = () => {
    const db = new DatabaseSync(w.path);
    try { db.prepare('DELETE FROM deliverable_creates WHERE tx_hash = ?').run(scope.hash); } finally { db.close(); }
  };
  assert.equal((await delegated(journal, input, { scope, resume: true })).status, 'pending');
  assert.equal(w.marker(input.logicalAddress).disposition, 'withheld');
  assert.equal(await scopeOf(journal, input), null);
  await assert.rejects(delegated(journal, input, { resume: true }), { code: 'payment_create_unresolved' });
  await assert.rejects(delegated(journal, input), { code: 'payment_create_unresolved' });
  assert.deepEqual(w.calls, { sign: 1, broadcast: 0 });
});

function editJournal(w, sql, ...values) {
  const db = new DatabaseSync(w.path);
  try { assert.equal(db.prepare(sql).run(...values).changes, 1); } finally { db.close(); }
}

function otherResume(w, input, options = {}) {
  const child = fileURLToPath(new URL('./helpers/deliverable-resume-child.mjs', import.meta.url));
  return JSON.parse(execFileSync(process.execPath, [child], {
    input: JSON.stringify({ path: w.path, input, scope: null, over: w.node.chain.over, ...options }), encoding: 'utf8', timeout: 30_000,
  }));
}

test('each retained Deliverable needs its own end proof before a replacement across reopen and processes', async (t) => {
  const w = approvingWallet(t), input = w.input();
  let journal = w.open();
  t.after(() => journal.close());
  await assert.rejects(delegated(journal, input), { code: 'approval_required' });
  const scope = await scopeOf(journal, input);
  journal.close();
  editJournal(w, 'UPDATE deliverable_creates SET superseded_at = 1 WHERE tx_hash = ?', scope.hash);
  journal = w.open();
  await assert.rejects(direct(journal, input, { resume: true }), { code: 'wallet_journal_conflict' });
  await assert.rejects(delegated(journal, input), { code: 'wallet_journal_conflict' });
  assert.deepEqual(w.calls, { sign: 1, broadcast: 0 });
  w.node.proveOver(scope.hash);
  const other = otherResume(w, input, { scope });
  assert.deepEqual([other.answer.status, other.answer.txHash, other.sent], ['unsigned', scope.hash, []]);
  assert.equal((await direct(journal, input, { resume: true })).status, 'unsigned');
  await assert.rejects(delegated(journal, input, { scope }), { code: 'session_scope_refused' });
  w.grant.send = 'open';
  const next = await delegated(journal, input);
  assert.notEqual(next.reconciliationId, scope.hash);
  assert.deepEqual(w.node.chain.applied, [next.reconciliationId]);
  assert.deepEqual(w.calls, { sign: 2, broadcast: 1 });
});

test('a saved end accepts only the job, journal, lane and retained hash across processes', async (t) => {
  const w = approvingWallet(t), input = w.input();
  let journal = w.open();
  t.after(() => journal.close());
  await assert.rejects(delegated(journal, input), { code: 'approval_required' });
  const scope = await scopeOf(journal, input);
  w.node.proveOver(scope.hash);
  assert.equal((await delegated(journal, input, { scope, resume: true })).status, 'unsigned');
  journal.close();
  journal = w.open();
  for (const change of [{ operationId: 'other' }, { lane: 'other' }]) {
    const foreign = { ...scope, ...change };
    await assert.rejects(delegated(journal, input, { scope: foreign, resume: true }), { code: 'session_scope_refused' });
    const child = otherResume(w, input, { scope: foreign });
    assert.deepEqual([child.code, child.sent], ['session_scope_refused', []]);
  }
  await assert.rejects(delegated(journal, input, { scope: { ...scope, hash: 'c'.repeat(64) }, resume: true }), { code: 'payment_create_unresolved' });
  assert.equal((await delegated(journal, input, { scope, resume: true })).status, 'unsigned');
  const foreign = { ...w.marker(input.logicalAddress), jobId: OTHER_JOB, hash: 'c'.repeat(64) };
  editJournal(w, 'UPDATE journal_meta SET value = ? WHERE key = ?', JSON.stringify(foreign), 'payment-create:' + input.logicalAddress);
  await assert.rejects(direct(journal, input, { resume: true }), { code: 'session_scope_refused' });
  assert.deepEqual(w.calls, { sign: 1, broadcast: 0 });
});

test('a direct entry awaits readback for a delegated Deliverable without a send decision across processes', async (t) => {
  const w = approvingWallet(t), input = w.input();
  let journal = w.open();
  t.after(() => journal.close());
  await assert.rejects(delegated(journal, input), { code: 'approval_required' });
  const { hash } = await scopeOf(journal, input);
  journal.close();
  editJournal(w, 'DELETE FROM journal_meta WHERE key = ?', 'payment-create:' + input.logicalAddress);
  journal = w.open();
  w.grant.send = 'open';
  const child = otherResume(w, input, { direct: true });
  assert.deepEqual([child.answer.status, child.answer.txHash, child.sent], ['pending', hash, []]);
  assert.match(child.answer.reason, /check.*journal/i);
  await assert.rejects(direct(journal, input), { code: 'payment_create_unresolved' });
  assert.equal((await direct(journal, input, { resume: true })).status, 'pending');
  assert.deepEqual(w.calls, { sign: 1, broadcast: 0 });
  editJournal(w, 'DELETE FROM deliverable_creates WHERE tx_hash = ?', hash);
  await assert.rejects(direct(journal, input, { resume: true }), { code: 'payment_create_unresolved' });
  await assert.rejects(delegated(journal, input), { code: 'payment_create_unresolved' });
  assert.deepEqual(w.calls, { sign: 1, broadcast: 0 });
});

test('a retained CREATE with no admission history waits for application across reopen', async (t) => {
  const w = approvingWallet(t), input = w.input();
  let journal = w.open();
  t.after(() => journal.close());
  await assert.rejects(direct(journal, input), { code: 'approval_required' });
  const { hash } = await journal.readSignedProjection(input);
  journal.close();
  editJournal(w, 'DELETE FROM journal_meta WHERE key = ?', 'payment-admission:' + input.logicalAddress);
  journal = w.open();
  w.grant.send = 'open';
  assert.equal((await direct(journal, input, { resume: true })).status, 'pending');
  assert.equal((await delegated(journal, input, { resume: true })).status, 'pending');
  w.node.land(hash);
  assert.deepEqual(await direct(journal, input, { resume: true }), { status: 'applied', txHash: hash });
  assert.deepEqual(w.calls, { sign: 1, broadcast: 0 });
});

test('an unreadable send decision calls for the original journal across processes and a proven end', async (t) => {
  const w = approvingWallet(t), input = w.input();
  let journal = w.open();
  t.after(() => journal.close());
  await assert.rejects(delegated(journal, input), { code: 'approval_required' });
  const { hash } = await scopeOf(journal, input);
  journal.close();
  editJournal(w, 'UPDATE journal_meta SET value = ? WHERE key = ?', '{', 'payment-create:' + input.logicalAddress);
  journal = w.open();
  const child = otherResume(w, input, { direct: true });
  assert.deepEqual([child.code, child.sent], ['wallet_journal_unreadable', []]);
  assert.match(child.message, /check.*journal/i);
  w.node.proveOver(hash);
  await assert.rejects(direct(journal, input, { resume: true }), { code: 'wallet_journal_unreadable' });
  await assert.rejects(delegated(journal, input), { code: 'wallet_journal_unreadable' });
  assert.deepEqual(w.calls, { sign: 1, broadcast: 0 });
});

test('the exact delegated scope still identifies an earlier prepared CREATE after reopen', async (t) => {
  const w = approvingWallet(t), input = w.input();
  let journal = w.open();
  t.after(() => journal.close());
  await assert.rejects(delegated(journal, input), { code: 'approval_required' });
  const scope = await scopeOf(journal, input);
  journal.close();
  editJournal(w, 'DELETE FROM journal_meta WHERE key = ?', 'payment-admission:' + input.logicalAddress);
  journal = w.open();
  w.grant.send = 'open';
  assert.deepEqual(await scopeOf(journal, input), scope);
  await assert.rejects(direct(journal, input), { code: 'explicit_resume_required' });
  assert.deepEqual(await delegated(journal, input, { scope, resume: true }), { status: 'rebroadcast', txHash: scope.hash });
  assert.deepEqual(w.calls, { sign: 1, broadcast: 1 });
});

test('two processes share one approved direct send of the saved replacement after reopening', async (t) => {
  const w = approvingWallet(t), input = w.input();
  let journal = w.open();
  t.after(() => journal.close());
  await assert.rejects(delegated(journal, input), { code: 'approval_required' });
  const prior = await scopeOf(journal, input);
  w.node.proveOver(prior.hash);
  assert.equal((await direct(journal, input, { resume: true })).status, 'unsigned');
  await assert.rejects(direct(journal, input), { code: 'approval_required' });
  const signed = await journal.readSignedProjection(input);
  assert.notEqual(signed.hash, prior.hash);
  journal.close();
  journal = w.open();
  assert.equal(await scopeOf(journal, input), null);
  assert.equal(journal.withheldMarkerOf(input), null);
  assert.equal((await delegated(journal, input, { resume: true })).status, 'pending');
  await assert.rejects(delegated(journal, input, { scope: prior, resume: true }), { code: 'session_scope_refused' });
  assert.equal((await direct(journal, input, { resume: true })).status, 'pending');
  let child;
  w.grant.send = 'open';
  w.grant.atSendApproval = () => { child = otherResume(w, input, { direct: true }); };
  assert.equal((await direct(journal, input, { resume: true })).status, 'pending');
  assert.deepEqual(child, { answer: { status: 'rebroadcast', txHash: signed.hash }, sent: [JSON.stringify(signed)] });
  w.grant.atSendApproval = null;
  journal.close();
  journal = w.open();
  assert.equal((await direct(journal, input, { resume: true })).status, 'pending');
  await assert.rejects(direct(journal, input), { code: 'payment_create_unresolved' });
  w.node.land(signed.hash);
  assert.deepEqual(await direct(journal, input, { resume: true }), { status: 'applied', txHash: signed.hash });
  assert.deepEqual(w.node.chain.applied, [signed.hash]);
  assert.deepEqual(w.calls, { sign: 2, broadcast: 0 });
});

test('direct recovery needs the saved send decision of its replacement', async (t) => {
  const w = approvingWallet(t), input = w.input();
  let journal = w.open();
  t.after(() => journal.close());
  await assert.rejects(delegated(journal, input), { code: 'approval_required' });
  const prior = await scopeOf(journal, input);
  w.node.proveOver(prior.hash);
  await assert.rejects(direct(journal, input), { code: 'approval_required' });
  journal.close();
  editJournal(w, 'DELETE FROM journal_meta WHERE key = ?', 'payment-create:' + input.logicalAddress);
  journal = w.open();
  w.grant.send = 'open';
  assert.equal((await direct(journal, input, { resume: true })).status, 'pending');
  await assert.rejects(direct(journal, input), { code: 'payment_create_unresolved' });
  assert.deepEqual(w.calls, { sign: 2, broadcast: 0 });
});

test('the seller describes the two ways to resume a kept delegated delivery after reopening', async (t) => {
  const w = approvingWallet(t), input = w.input();
  let journal = w.open();
  t.after(() => journal.close());
  await assert.rejects(delegated(journal, input), { code: 'approval_required' });
  journal.close();
  journal = w.open();
  const guidance = /explicit resume.*verified late payment report/;
  await assert.rejects(direct(journal, input, { resume: true }), { code: 'explicit_resume_required', message: guidance });
  const child = otherResume(w, input);
  assert.deepEqual([child.code, child.sent], ['explicit_resume_required', []]);
  assert.match(child.message, guidance);
  assert.deepEqual(w.calls, { sign: 1, broadcast: 0 });
});

test('scope guidance identifies the current payment call after a delivery broadcast across processes', async (t) => {
  const w = approvingWallet(t), input = w.input();
  let journal = w.open();
  t.after(() => journal.close());
  w.grant.send = 'open';
  const { reconciliationId: hash } = await delegated(journal, input);
  journal.close();
  journal = w.open();
  const scope = { operationId: journal.journalId, lane: 'other', hash };
  const message = 'the seller cannot admit this payment call for the requested job and CREATE scope';
  await assert.rejects(delegated(journal, input, { scope, resume: true }), { code: 'session_scope_refused', status: 403, message });
  assert.deepEqual(otherResume(w, input, { scope }), { code: 'session_scope_refused', message, sent: [] });
  assert.deepEqual(w.calls, { sign: 1, broadcast: 1 });
});

test('a direct CREATE without a saved send decision reports its hold across reopen', async (t) => {
  const w = approvingWallet(t), input = w.input();
  let journal = w.open(SHORT_DEADLINE);
  t.after(() => journal.close());
  w.grant.send = 'open';
  w.faults.broadcast.push('hang');
  await assert.rejects(direct(journal, input), { code: 'wallet_broadcast_timeout' });
  const retained = await journal.readSignedProjection(input);
  journal.close();
  editJournal(w, 'DELETE FROM journal_meta WHERE key = ?', 'payment-admission:' + input.logicalAddress);
  journal = w.open();
  const child = otherResume(w, input, { direct: true });
  assert.deepEqual([child.answer.status, child.answer.txHash, child.sent], ['pending', retained.hash, []]);
  assert.match(child.answer.reason, /held for readback.*original journal/i);
  await assert.rejects(direct(journal, input), { code: 'payment_create_unresolved', message: /held for readback/ });
  assert.deepEqual(await journal.readSignedProjection(input), retained);
  assert.deepEqual(w.calls, { sign: 1, broadcast: 1 });
});

test('a direct successor keeps its exact bytes through repeated send approvals and one claim after reopen', async (t) => {
  const w = approvingWallet(t), input = w.input();
  let journal = w.open();
  t.after(() => journal.close());
  await assert.rejects(direct(journal, input), { code: 'approval_required' });
  const first = await journal.readSignedProjection(input);
  w.node.proveOver(first.hash);
  await assert.rejects(direct(journal, input), { code: 'approval_required' });
  const next = await journal.readSignedProjection(input);
  assert.notEqual(next.hash, first.hash);
  for (const restart of [false, true]) {
    if (restart) { journal.close(); journal = w.open(); }
    const held = await direct(journal, input, { resume: true });
    assert.equal(held.status, 'pending');
    assert.match(held.reason, /operator declined/);
    assert.deepEqual(await journal.readSignedProjection(input), next);
    assert.equal(w.marker(input.logicalAddress).disposition, 'direct');
    assert.equal((await delegated(journal, input, { resume: true })).status, 'pending');
  }
  let other;
  w.grant.send = 'open';
  w.grant.atSendApproval = () => { other = otherResume(w, input, { direct: true }); };
  assert.equal((await direct(journal, input, { resume: true })).status, 'pending');
  assert.deepEqual(other, { answer: { status: 'rebroadcast', txHash: next.hash }, sent: [JSON.stringify(next)] });
  w.grant.atSendApproval = null;
  journal.close();
  journal = w.open();
  assert.equal((await direct(journal, input, { resume: true })).status, 'pending');
  w.node.land(next.hash);
  assert.deepEqual(await direct(journal, input, { resume: true }), { status: 'applied', txHash: next.hash });
  assert.deepEqual(w.calls, { sign: 2, broadcast: 0 });
});

for (const mode of ['direct', 'delegated']) {
  test(`an applied Deliverable found during ${mode} preparation remains complete across reopen`, async (t) => {
    const w = approvingWallet(t, { make: createSignedCreateJournal });
    const { report, ...rest } = w.input(), input = { ...rest, artifact: report, artifactKind: 'Deliverable' };
    let core = w.open();
    t.after(() => core.close());
    const submit = (admission) => {
      const admit = admission === 'direct' ? withDirectPaymentCreate : withDelegatedPaymentCreate;
      return admit({ jobId: input.jobId, explicitResumeScope: null }, () => core.guardedCreate({
        ...input, paymentCreateAdmission: admission, expectedJournalId: core.journalId, authorize: allow,
      }, { resume: false }));
    };
    await assert.rejects(submit('direct'), { code: 'approval_required' });
    const { hash } = await core.readSignedProjection(input);
    core.close();
    core = w.open();
    w.grant.send = 'open';
    w.node.proveOver(hash);
    const read = w.node.readState;
    let reads = 0;
    w.node.readState = (asked) => {
      if (++reads === 2) w.node.land(hash);
      return read(asked);
    };
    const done = { status: 'applied', txHash: hash };
    assert.deepEqual(await submit(mode), done);
    assert.equal(w.marker(input.logicalAddress), null);
    core.close();
    core = w.open();
    w.node.readState = () => { throw new Error('TEST read unavailable'); };
    assert.deepEqual(await submit('direct'), done);
    assert.equal(w.marker(input.logicalAddress), null);
    assert.deepEqual(w.calls, { sign: 1, broadcast: 0 });
  });
}

// Each case reopens the retained row before recovery. The caller brings the exact delegated scope only for a live,
// resumable decision. A saved end without a clear read stays held. A landed row has no end annotation.
const decisions = [
  // Decision, original entry, direct resume, delegated resume, refusal on readable chain state.
  ['withheld', delegated, 'explicit_resume_required', 'rebroadcast'],
  ['sending', delegated, 'pending', 'pending'],
  ['missing', delegated, 'pending', 'pending'],
  ['unreadable', delegated, null, null, 'wallet_journal_unreadable'],
  ['another job', delegated, null, null, 'session_scope_refused'],
  ['unretained hash', delegated, 'pending', 'pending'],
  ['earlier prepared', delegated, 'explicit_resume_required', 'rebroadcast'],
  ['earlier direct', direct, 'pending', 'pending'],
  ['direct admission', direct, 'rebroadcast', 'pending'],
  ['direct replacement', direct, 'rebroadcast', 'pending'],
  ['unreadable admission', direct, null, null, 'wallet_journal_unreadable'],
  ['prior direct admission', direct, 'pending', 'pending'],
  ['earlier withheld with prior admission', delegated, 'pending', 'pending'],
  ['withheld with direct admission', delegated, 'pending', 'pending'],
];

async function retainedDecision(w, input, decision, origin) {
  const journal = w.open();
  const marker = 'payment-create:' + input.logicalAddress, admission = 'payment-admission:' + input.logicalAddress;
  let prior, retained;
  try {
    if (['direct replacement', 'prior direct admission', 'earlier withheld with prior admission'].includes(decision)) {
      await assert.rejects(origin(journal, input), { code: 'approval_required' });
      prior = await journal.readSignedProjection(input);
      w.node.proveOver(prior.hash);
    }
    await assert.rejects(origin(journal, input), { code: 'approval_required' });
    retained = await journal.readSignedProjection(input);
    if (prior) assert.notEqual(retained.hash, prior.hash);
  } finally { journal.close(); }
  if (decision === 'sending') w.rewriteMarker(input.logicalAddress, 'sending');
  if (decision === 'missing' || decision === 'prior direct admission') editJournal(w, 'DELETE FROM journal_meta WHERE key = ?', marker);
  if (decision === 'unreadable') w.rewriteMarker(input.logicalAddress, 7);
  if (decision === 'another job' || decision === 'unretained hash') {
    const change = decision === 'another job' ? { jobId: OTHER_JOB } : { hash: 'c'.repeat(64) };
    const foreign = { ...w.marker(input.logicalAddress), ...change };
    editJournal(w, 'UPDATE journal_meta SET value = ? WHERE key = ?', JSON.stringify(foreign), marker);
  }
  if (decision === 'earlier prepared') w.rewriteMarker(input.logicalAddress, 'prepared');
  if (decision === 'earlier prepared' || decision === 'earlier direct') editJournal(w, 'DELETE FROM journal_meta WHERE key = ?', admission);
  if (decision === 'unreadable admission') editJournal(w, 'UPDATE journal_meta SET value = ? WHERE key = ?', 'direct:', admission);
  if (decision === 'prior direct admission' || decision === 'earlier withheld with prior admission') {
    const mode = origin === direct ? 'direct' : 'delegated';
    editJournal(w, 'UPDATE journal_meta SET value = ? WHERE key = ?', mode + ':' + prior.hash, admission);
  }
  if (decision === 'withheld with direct admission') editJournal(w, 'UPDATE journal_meta SET value = ? WHERE key = ?', 'direct:' + retained.hash, admission);
  return retained;
}

for (const [decision, origin, asDirect, asDelegated, refusal] of decisions) {
  for (const [mode, enter, live] of [['direct', direct, asDirect], ['delegated', delegated, asDelegated]]) {
    for (const state of ['live', 'ended', 'landed', 'uncertain']) {
      test(`${mode} Deliverable recovery after reopen (${state}, ${decision})`, async (t) => {
        const w = approvingWallet(t), input = w.input(), retained = await retainedDecision(w, input, decision, origin);
        const { hash } = retained, signed = w.calls.sign;
        if (state === 'ended') w.node.proveOver(hash);
        if (state === 'landed' || state === 'uncertain') {
          editJournal(w, 'UPDATE deliverable_creates SET superseded_at = 1 WHERE tx_hash = ?', hash);
          if (state === 'landed') w.node.land(hash);
          else w.node.readState = () => { throw new Error('TEST no transaction answer'); };
        }
        const journal = w.open();
        t.after(() => journal.close());
        w.grant.send = 'open';
        const resume = (scope = null) => enter(journal, input, { resume: true, scope });
        const endedConflict = state === 'ended' && decision === 'unretained hash';
        const code = state === 'uncertain' ? 'wallet_journal_conflict' : endedConflict ? 'payment_create_unresolved' : refusal;
        if (code) {
          await assert.rejects(resume(), { code });
          await assert.rejects(enter(journal, input), { code });
        } else if (state === 'landed') {
          assert.deepEqual(await resume(), { status: 'applied', txHash: hash });
          assert.equal((await journal.readSignedProjection(input)).hash, hash);
        } else if (state === 'ended') {
          const ended = await resume();
          assert.deepEqual([ended.status, ended.txHash], ['unsigned', hash]);
          assert.deepEqual(w.calls, { sign: signed, broadcast: 0 });
          const next = await enter(journal, input);
          assert.notEqual(next.reconciliationId, hash);
          assert.deepEqual(w.node.chain.applied, [next.reconciliationId]);
          assert.deepEqual(w.calls, { sign: signed + 1, broadcast: 1 });
          return;
        } else {
          const scope = { operationId: journal.journalId, lane: input.logicalAddress, hash };
          const resumable = asDelegated === 'rebroadcast';
          assert.deepEqual(await scopeOf(journal, input), resumable ? scope : null);
          if (decision === 'earlier withheld with prior admission' || decision === 'withheld with direct admission') {
            assert.equal(journal.withheldMarkerOf(input), null);
            if (enter === delegated) await assert.rejects(resume(scope), { code: 'session_scope_refused' });
          }
          if (live === 'explicit_resume_required') await assert.rejects(resume(), { code: live });
          else {
            const answer = await resume(resumable ? scope : null);
            assert.deepEqual([answer.status, answer.txHash], [live, hash]);
            if (live === 'pending') await assert.rejects(enter(journal, input), { code: 'payment_create_unresolved' });
            else assert.deepEqual(w.node.chain.applied, [hash]);
          }
        }
        assert.deepEqual(w.calls, { sign: signed, broadcast: state === 'live' && live === 'rebroadcast' ? 1 : 0 });
      });
    }
  }
}
