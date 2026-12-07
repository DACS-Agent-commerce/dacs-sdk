// The Deliverable wallet journal's admission and withheld CREATE on its own: a delegated payment's CREATE is signed only under the
// seller's private admission of that job, is kept with a marker before any send approval is asked, and is marked withheld only when
// its send stopped before the broadcast was invoked. A withheld (or never invoked) CREATE is sent only under the matching explicit
// resume scope; a send that may have reached the node is read back only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import DatabaseSync from 'better-sqlite3';
import { createDeliverableWalletJournal } from '../src/index.mjs';
import { createSignedCreateJournal } from '../src/dacs/payment-evidence-wallet-journal.mjs';
import { withDelegatedPaymentCreate, withDirectPaymentCreate } from '../src/dacs/seller-payment-resume.mjs';
import { deliverableInput, walletChain } from './helpers/payment-evidence-wallet-chain.mjs';
import { readInactiveForkNetworkInfo } from './helpers/network-info.mjs';

const allow = () => true;
const OTHER_JOB = '01J8N4YV7YVYQ4DB7M8T4C7W0B';
const declined = () => Object.assign(new Error('TEST the operator declined the send'), { code: 'approval_required' });

// A seller wallet that approves ahead. `grant.send` decides each send approval: 'declined' rejects approval_required with no hold,
// 'hang' waits until the approval wait ends, 'open' grants it. `faults.broadcast` takes 'throw' (the answer is lost after the
// node may have received it) or 'hang' (no answer). `steps` records each wallet step in order, the send approval with the journal's
// marker and the answer of the authorization it was given.
function approvingWallet(t, { make = createDeliverableWalletJournal } = {}) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-payment-resume-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const node = walletChain(), path = join(dir, 'journal.sqlite'), steps = [], calls = { sign: 0, broadcast: 0 }, grant = { send: 'declined' }, faults = { broadcast: [] };
  const marker = (address) => {
    const db = new DatabaseSync(path, { readonly: true });
    try { const row = db.prepare('SELECT value FROM journal_meta WHERE key = ?').get(`payment-create:${address}`); return row ? JSON.parse(row.value) : null; } finally { db.close(); }
  };
  // Another writer moves the marker to `disposition` behind the journal's back.
  const rewriteMarker = (address, disposition) => {
    const db = new DatabaseSync(path);
    try { db.prepare('UPDATE journal_meta SET value = ? WHERE key = ?').run(JSON.stringify({ ...marker(address), disposition }), `payment-create:${address}`); } finally { db.close(); }
  };
  const open = () => make({ path, readTimeoutMs: 200, readNetworkInfo: readInactiveForkNetworkInfo, ...(make === createDeliverableWalletJournal ? {} : { table: 'deliverable_creates' }),
    approveAhead: async () => { steps.push('approveAhead'); return { approval: { release: async () => { steps.push('releaseSignature'); } } }; },
    signCreate: async (asked, { authorize }) => { assert.equal(authorize(), true); calls.sign++; steps.push('sign'); return node.signCreate(asked); },
    approveSendAhead: async (retained, { signal, authorize }) => {
      steps.push({ approveSendAhead: marker(JSON.parse(retained.signedTransaction).content.data[1].metadata.logicalAddress), authorized: authorize() });
      grant.atSendApproval?.();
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
    readTransactionState: async ({ txHash }) => ({ state: node.transactionState(txHash), checkedThroughBlock: node.accountNonce() }) });
  return { node, path, steps, calls, grant, faults, marker, rewriteMarker, open, input: (extra) => deliverableInput(node.claim, extra) };
}

// The journal's two calls as the agent makes them: under the seller's admission of `admitted.jobId`, naming `mode`.
const named = (journal, input, mode) => ({ ...input, ...(mode === null ? {} : { paymentCreateAdmission: mode }), expectedJournalId: journal.journalId });
const delegated = (journal, input, { jobId = input.jobId, scope = null, mode = 'delegated', authorize = allow, resume = false } = {}) =>
  withDelegatedPaymentCreate({ jobId, explicitResumeScope: scope }, () => journal[resume ? 'resume' : 'submitAuthorized'](named(journal, input, mode), authorize));
const direct = (journal, input, { resume = false } = {}) => withDirectPaymentCreate({ jobId: input.jobId }, () => journal[resume ? 'resume' : 'submitAuthorized'](named(journal, input, 'direct'), allow));
const scopeOf = (journal, input) => journal.readWithheldCreateScope({ logicalAddress: input.logicalAddress, jobId: input.jobId, expectedJournalId: journal.journalId });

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
  assert.deepEqual(await delegated(journal, input, { resume: true, scope }), { status: 'rebroadcast', txHash: scope.hash }, 'the matching scope sends the kept bytes once');
  assert.deepEqual(await delegated(journal, input, { resume: true }), { status: 'applied', txHash: scope.hash }, 'applied readback needs no scope and sends nothing');
  assert.deepEqual([w.calls.sign, w.calls.broadcast, w.marker(input.logicalAddress).disposition], [1, 1, 'applied']);

  // Invoked with no answer, or with a lost answer: the send may have reached the node, so nothing sends it again.
  for (const fault of ['hang', 'throw']) {
    const u = approvingWallet(t), unknown = u.input();
    let held = u.open();
    t.after(() => held.close());
    u.grant.send = 'open';
    u.faults.broadcast.push(fault);
    await assert.rejects(delegated(held, unknown), fault === 'hang' ? { code: 'wallet_broadcast_timeout' } : /TEST the broadcast answer was lost/);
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
