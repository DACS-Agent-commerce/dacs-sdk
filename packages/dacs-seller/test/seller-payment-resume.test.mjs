// The Deliverable wallet journal's admission and withheld CREATE on its own: a delegated payment's CREATE is signed only under the
// seller's private admission of that job, is kept with a marker before any send approval is asked, and is marked withheld only when
// its send stopped before the broadcast was invoked. A withheld (or never invoked) CREATE is sent only under the matching explicit
// resume scope; a send that may have reached the node is read back only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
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
  const open = (overrides = {}) => make({ path, readTimeoutMs: 200, readNetworkInfo: readInactiveForkNetworkInfo, ...(make === createDeliverableWalletJournal ? {} : { table: 'deliverable_creates' }),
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
    readTransactionState: async ({ txHash }) => ({ state: node.transactionState(txHash), checkedThroughBlock: node.accountNonce() }), ...overrides });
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
async function overlap(w, onBroadcast) {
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
    let held = u.open();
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
  const journal = w.open({ approveSendAhead: () => { asking.resolve(); return decision.promise; } });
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
  const w = approvingWallet(t), { journal, first, seen, signature, second, send } = await overlap(w);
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

test('complete absence through an overtaken nonce permits a new delegated CREATE', async (t) => {
  const w = approvingWallet(t), input = w.input(), journal = w.open({ broadcast: async () => { w.calls.broadcast++; } });
  t.after(() => journal.close());
  w.grant.send = 'open';
  const first = await waitForSend(journal, input);
  assert.equal((await delegated(journal, input, { resume: true })).status, 'pending');
  assert.equal(w.marker(input.logicalAddress).disposition, 'sending');
  w.node.other();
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
