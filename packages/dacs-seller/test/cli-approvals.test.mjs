// The host's approval channel: asks published under approvals/pending/, decisions read only for live asks under their own
// random approvalId, and every undecided ending an OPERATOR_CLOSING that grants nothing. The rows here run the real channel
// with the real policy and manual approvers (approval-channel-world.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import fs, { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { openApprovalChannel } from '../src/cli/approval-channel.mjs';
import { APPROVAL_ASK_MAX_LIFETIME_MS, APPROVAL_DECISION_TTL_MS, approvalPaths, decisionRecord } from '../src/cli/approval-files.mjs';
import { REPORT_DIRECTORY_MAX_ENTRIES } from '../src/cli/report-limits.mjs';
import { currentCreateOperation, runAheadApproval, runAheadOperation, runCreateOperation } from '../src/devnet-demo/create-operation.mjs';
import { currentAuthorizationFor } from '../src/devnet-demo/create-pass.mjs';
import { OPERATOR_CLOSING } from '../src/devnet-demo/operator-approval.mjs';
import { channelWorld, jobOperation, privateDirectory, until, watched } from './helpers/approval-channel-world.mjs';
import { JOBS, requestFor } from './helpers/d5-policy-fixtures.mjs';
import { anchorFixture } from './helpers/anchor-isolated-fixture.mjs';
import { finalityCommitmentAddress } from '@kynesyslabs/dacs';

const commitment = () => requestFor({ artifactKind: 'FinalityCommitmentRecord' });
const closing = (detail) => ({ code: OPERATOR_CLOSING, detail });
const signLines = (world) => world.ledger()?.rows.filter((row) => row.signAuthorized) ?? [];
const answersOf = (world, decision) => world.ledgerLines().filter((line) => line.approvalMode === 'manual' && line.decision === decision);
const attemptsOf = (world) => [...(world.ledger()?.attempts.values() ?? [])];

// A policy-held commitment asked through the composed approver in `job`'s ahead scope. Resolves the watched answer, the new
// ask's approvalId and its pending summary.
async function heldAsk(world, job = jobOperation(world.channel.endSignal)) {
  const known = world.pendingIds(), answer = watched(job.run(() => world.composed('policy')(commitment())));
  const approvalId = await world.nextAsk(known);
  return { answer, approvalId, summary: world.summary(approvalId), job };
}
// Publishes the approve decision of `ask`, polls once and resolves its settled answer.
async function approveAsk(world, ask) {
  await world.decide(ask.approvalId, ask.summary.approvalHash);
  await world.tick();
  await until(() => ask.answer.settled, 'the answer');
  return ask.answer;
}
const decisionFile = (world, approvalId) => join(world.paths.decisions, `${approvalId}.json`);

test('a decision for another approvalId or hash, an expired decision, a decision with an over-long or non-positive lifetime, an unsafe timestamp or a malformed or oversized file signs nothing', async (t) => {
  const world = await channelWorld(t);
  const ask = await heldAsk(world), { approvalId } = ask, approvalHash = ask.summary.approvalHash, now = world.clock.wallMs;
  const own = decisionRecord({ approvalId, approvalHash, decision: 'approve', decidedAt: now }), text = JSON.stringify(own);
  for (const [label, bytes] of [
    ['another approvalId', JSON.stringify({ ...own, approvalId: randomUUID() })],
    ['another hash', JSON.stringify({ ...own, approvalHash: 'f'.repeat(64) })],
    ['an expired decision', JSON.stringify(decisionRecord({ approvalId, approvalHash, decision: 'approve', decidedAt: now - APPROVAL_DECISION_TTL_MS }))],
    ['an over-long lifetime', JSON.stringify({ ...own, expiresAt: now + APPROVAL_DECISION_TTL_MS + 1 })],
    ['a non-positive lifetime', JSON.stringify({ ...own, expiresAt: now })],
    ['an unsafe timestamp', JSON.stringify({ ...own, decidedAt: 2 ** 53, expiresAt: 2 ** 53 + 1 })],
    ['an unknown decision', JSON.stringify({ ...own, decision: 'yes' })],
    ['an extra member', JSON.stringify({ ...own, note: 'TEST' })],
    ['a malformed file', `${text.slice(0, -1)},}`],
    ['an oversized file', `${text}${' '.repeat(4_096)}`],
  ]) {
    writeFileSync(decisionFile(world, approvalId), bytes);
    await world.tick();
    assert.equal(ask.answer.settled, false, `${label}: the ask stays open`);
    assert.deepEqual(world.pendingIds(), [approvalId], `${label}: its pending summary stays`);
    rmSync(decisionFile(world, approvalId));
  }
  assert.deepEqual([signLines(world).length, answersOf(world, 'approved').length], [0, 0], 'no answer was recorded and nothing was authorized to sign');
  assert.equal((await approveAsk(world, ask)).value, true, 'the control: its own current decision approves');
  assert.equal(signLines(world).length, 1);
});

test('a decision written before a restart does not approve the request asked again after it', async (t) => {
  const world = await channelWorld(t);
  const first = await heldAsk(world);
  await world.decide(first.approvalId, first.summary.approvalHash);
  await world.reopen();
  await first.answer.done;
  assert.equal(first.answer.error?.code, OPERATOR_CLOSING, 'the stop ended the first ask undecided');
  assert.equal(existsSync(decisionFile(world, first.approvalId)), false, 'the restart cleared the earlier run\'s decision');
  const again = await heldAsk(world);
  assert.notEqual(again.approvalId, first.approvalId, 'the request is asked under a fresh approvalId');
  assert.equal(again.summary.approvalHash, first.summary.approvalHash, 'for the same bytes');
  await world.tick();
  assert.equal(again.answer.settled, false, 'the earlier decision approves nothing');
  assert.equal(signLines(world).length, 0);
});

test('after a restart in the same clock tick, and after a backward clock step, an earlier decision never authorizes the new ask', async (t) => {
  const world = await channelWorld(t);
  const first = await heldAsk(world), earlier = JSON.stringify(decisionRecord({ approvalId: first.approvalId, approvalHash: first.summary.approvalHash,
    decision: 'approve', decidedAt: world.clock.wallMs }));
  await world.reopen();
  const again = await heldAsk(world);
  for (const label of ['the same clock tick', 'a backward clock step']) {
    if (label === 'a backward clock step') { world.clock.wallMs -= 3_600_000; world.clock.monoMs -= 500; }
    // The earlier decision, under its own name and copied under the new ask's name.
    for (const name of [first.approvalId, again.approvalId]) writeFileSync(decisionFile(world, name), earlier);
    await world.tick();
    assert.equal(again.answer.settled, false, `${label}: the earlier decision authorizes nothing`);
    for (const name of [first.approvalId, again.approvalId]) rmSync(decisionFile(world, name));
  }
  assert.equal(signLines(world).length, 0);
  assert.equal((await approveAsk(world, again)).value, true, 'the control: a decision for the new ask approves it');
});

test('a backward wall clock cannot extend an ahead job or payment-evidence ask past its 600,000 ms monotonic deadline; expiry aborts the ask, removes pending, ends `approval_ask_expired`, and grants nothing', async (t) => {
  const world = await channelWorld(t);
  const evidence = requestFor({ artifactKind: 'SettlementEvidence', phase: 'pay-dem' }), evidenceSignal = new AbortController();
  const asks = [['job', (job) => job.run(() => world.composed('policy')(commitment()))],
    ['payment-evidence', () => runAheadOperation({ operationId: null, operationClass: 'payment-evidence', currentAuthorization: () => true },
      () => runAheadApproval({ signal: evidenceSignal.signal }, () => world.composed('manual').retained.prepare(evidence)))]];
  for (const [label, ask] of asks) {
    const known = world.pendingIds(), answer = watched(ask(jobOperation(world.channel.endSignal)));
    const approvalId = await world.nextAsk(known), { approvalHash } = world.summary(approvalId), operation = world.seen.at(-1).operation;
    world.clock.wallMs -= 86_400_000;
    world.clock.monoMs += APPROVAL_ASK_MAX_LIFETIME_MS - 1;
    await world.tick();
    assert.equal(answer.settled, false, `${label}: open until its monotonic deadline`);
    world.clock.monoMs += 1;
    await world.decide(approvalId, approvalHash);
    await world.tick();
    await answer.done;
    assert.equal(answer.error?.code, OPERATOR_CLOSING, `${label}: ${answer.error?.message}`);
    assert.equal(answer.error.detail, 'approval_ask_expired', label);
    assert.equal(operation.isOpen(), false, `${label}: expiry ended the ask's operation view`);
    await until(() => !world.pendingIds().includes(approvalId), `${label}: the pending summary removed`);
  }
  assert.deepEqual([signLines(world).length, answersOf(world, 'approved').length, answersOf(world, 'rejected').length], [0, 0, 0], 'nothing was granted or recorded');
  assert.deepEqual(attemptsOf(world).map((attempt) => attempt.reason), ['manual-undecided'], 'the held attempt ended undecided');
});

test('a decision arriving after stop, after cancellation or after compensation of its job grants nothing and signs nothing', async (t) => {
  for (const ending of ['stop', 'cancellation', 'compensation']) {
    const world = await channelWorld(t), cancel = new AbortController();
    const job = jobOperation(AbortSignal.any([world.channel.endSignal, cancel.signal]));
    const ask = await heldAsk(world, job);
    if (ending === 'stop') world.lifecycle.abort();
    if (ending === 'cancellation') cancel.abort();
    if (ending === 'compensation') job.close();
    await world.tick();
    await ask.answer.done;
    assert.equal(ask.answer.error?.code, OPERATOR_CLOSING, `${ending}: the ask ended undecided`);
    await until(() => world.pendingIds().length === 0, `${ending}: the pending summary removed`);
    await world.decide(ask.approvalId, ask.summary.approvalHash);
    await world.tick();
    assert.deepEqual([signLines(world).length, answersOf(world, 'approved').length], [0, 0], `${ending}: the late decision granted nothing`);
    assert.deepEqual(attemptsOf(world).map((attempt) => attempt.reason), ['manual-undecided'], `${ending}: the held attempt released as manual-undecided`);
  }
});

test('a crash during decision publication leaves only an unpublished temporary never read as authority, and a crash after synchronous acceptance but before signature never replays that approval', async (t) => {
  const world = await channelWorld(t);
  const ask = await heldAsk(world), record = decisionRecord({ approvalId: ask.approvalId, approvalHash: ask.summary.approvalHash, decision: 'approve', decidedAt: world.clock.wallMs });
  // What a publication killed before its link leaves: the synced temporary beside the final name.
  writeFileSync(`${decisionFile(world, ask.approvalId)}.4242.a1b2c3d4e5f6.tmp`, JSON.stringify(record));
  await world.tick();
  assert.equal(ask.answer.settled, false, 'the temporary is never read as a decision');
  // An accepted answer whose host dies before anything signs it.
  world.afterAnswer = () => { world.lifecycle.abort(); };
  assert.equal((await approveAsk(world, ask)).error?.code, OPERATOR_CLOSING, 'the stop after acceptance left the answer unrecorded');
  world.afterAnswer = null;
  await world.reopen();
  const again = await heldAsk(world);
  writeFileSync(decisionFile(world, ask.approvalId), JSON.stringify(record));
  writeFileSync(decisionFile(world, again.approvalId), JSON.stringify(record));
  await world.tick();
  assert.equal(again.answer.settled, false, 'the accepted decision is not replayed for the new ask');
  assert.deepEqual([signLines(world).length, answersOf(world, 'approved').length], [0, 0]);
});

test('a crash after a decision is accepted and before its ledger line or signature is not replayed: the restarted host asks again under a fresh approvalId and the earlier decision grants nothing', async (t) => {
  const world = await channelWorld(t);
  const ask = await heldAsk(world);
  world.afterAnswer = (answer) => { assert.equal(answer, true, 'the channel accepted the decision'); world.lifecycle.abort(); };
  await approveAsk(world, ask);
  world.afterAnswer = null;
  assert.equal(answersOf(world, 'approved').length, 0, 'the host died before the approver recorded its line');
  const kept = decisionRecord({ approvalId: ask.approvalId, approvalHash: ask.summary.approvalHash, decision: 'approve', decidedAt: world.clock.wallMs });
  await world.reopen();
  assert.deepEqual([world.pendingIds(), readdirSync(world.paths.decisions)], [[], []], 'the startup cleanup cleared the dead pending and decision files');
  const again = await heldAsk(world);
  assert.notEqual(again.approvalId, ask.approvalId);
  writeFileSync(decisionFile(world, ask.approvalId), JSON.stringify(kept));
  await world.tick();
  assert.equal(again.answer.settled, false, 'a copy of the earlier decision under its old name grants nothing');
  assert.deepEqual([signLines(world).length, answersOf(world, 'approved').length], [0, 0]);
  assert.equal((await approveAsk(world, again)).value, true, 'the control: the new ask\'s own decision approves it');
});

test('many closed decision files and many pending files are read only up to REPORT_DIRECTORY_MAX_ENTRIES, beyond which the section is incomplete', async (t) => {
  // Closed decisions an earlier run left: the startup cleanup reads up to the bound, removes nothing and starts.
  const directory = privateDirectory(t), { decisions, pending } = approvalPaths(directory);
  mkdirSync(decisions, { recursive: true, mode: 0o700 });
  fs.chmodSync(join(directory, 'approvals'), 0o700);
  for (let index = 0; index <= REPORT_DIRECTORY_MAX_ENTRIES; index += 1) writeFileSync(join(decisions, `${randomUUID()}.json`), '{}');
  const reported = [];
  t.mock.method(process.stderr, 'write', (text) => { reported.push(String(text)); return true; });
  const world = await channelWorld(t, { dataDirectory: directory });
  t.mock.restoreAll();
  assert.equal(readdirSync(decisions).length, REPORT_DIRECTORY_MAX_ENTRIES + 1, 'nothing was removed past an incomplete read');
  assert.equal(reported.filter((line) => line.includes('"report_limit_exceeded"')).length, 1, 'the incomplete section is reported once');
  const ask = await heldAsk(world);
  assert.equal((await approveAsk(world, ask)).value, true, 'the host starts and a fresh decision answers a fresh ask');
  await world.channel.close();

  // Pending asks over the bound refuse the start before any file is removed.
  for (let index = 0; index <= REPORT_DIRECTORY_MAX_ENTRIES; index += 1) writeFileSync(join(pending, `${randomUUID()}.json`), '{}');
  const before = readdirSync(pending).length;
  await assert.rejects(openApprovalChannel({ dataDirectory: directory, signal: new AbortController().signal }),
    (error) => error.code === 'report_limit_exceeded' && error.cause === 'report_limit_exceeded');
  assert.equal(readdirSync(pending).length, before, 'no pending file was removed');
});

test('through the real approver and wallet composition the channel receives the operation context: for a policy hold its attemptId, operation identity and revision; in full manual mode the operation identity and revision with no attemptId; and a bare approver given the same call never reads it as a confirmation', async (t) => {
  const world = await channelWorld(t);
  let revision = 7;
  const bound = currentAuthorizationFor({ held: () => true, revision: { expected: 7, current: () => revision } });
  const manualWrite = requestFor({ artifactKind: 'Deliverable' });
  for (const [mode, request, operationId] of [['policy', commitment(), 'TEST-held-commitment'], ['manual', manualWrite, 'TEST-manual-deliverable']]) {
    revision = 7;
    const job = jobOperation(world.channel.endSignal, { operationId, currentAuthorization: bound });
    const known = world.pendingIds(), answer = watched(job.run(() => world.composed(mode)(request)));
    const approvalId = await world.nextAsk(known), record = world.seen.at(-1);
    assert.equal(record.operation.operationId, operationId, `${mode}: the operation identity`);
    assert.equal(record.operation.operationClass, 'job-create');
    if (mode === 'policy') {
      assert.match(record.attemptId, /^[0-9a-f-]{36}$/, 'the hold\'s attemptId');
      assert.equal(world.summary(approvalId).attemptId, record.attemptId, 'the pending summary names the held attempt');
    } else assert.equal(Object.hasOwn(record, 'attemptId'), false, 'full manual mode has no held attempt');
    assert.equal(record.operation.isOpen(), true, `${mode}: open at its bound revision`);
    revision = 8;
    assert.equal(record.operation.isOpen(), false, `${mode}: a lane-revision advance closes it`);
    await world.tick();
    await answer.done;
    assert.equal(answer.error?.detail, 'operation_closed', `${mode}: the ask ended with its operation`);
  }
  // A payment-evidence ask carries its ahead call's view; an ask outside every operation asks nothing.
  const evidence = requestFor({ artifactKind: 'SettlementEvidence', phase: 'pay-dem' }), known = world.pendingIds();
  const evidenceAnswer = watched(runAheadOperation({ operationId: null, operationClass: 'payment-evidence', currentAuthorization: () => true },
    () => runAheadApproval({ signal: world.channel.endSignal }, () => world.composed('manual').retained.prepare(evidence))));
  await world.nextAsk(known);
  assert.deepEqual([world.seen.at(-1).operation.operationClass, world.seen.at(-1).operation.operationId], ['payment-evidence', null]);
  world.lifecycle.abort();
  await evidenceAnswer.done;
  const outside = await channelWorld(t);
  await assert.rejects(outside.composed('manual')(manualWrite), closing('operation_closed'), 'an ask outside a pass and an ahead call');
  assert.deepEqual(outside.pendingIds(), [], 'nothing was published for it');
  // The bare policy approver given an operation-shaped second argument treats it as a confirmation, and refuses it.
  const operationShaped = { operation: world.seen[0].operation, attemptId: world.seen[0].attemptId };
  assert.equal(await outside.policy(commitment(), operationShaped), false, 'never read as a confirmation');
  assert.equal(signLines(outside).length, 0);
});

test('compensation or cancellation while an ahead ask is open, and after the decision file is read but before synchronous transfer, closes the ask, removes pending, records `operation_closed`, and leaves zero signatures', async (t) => {
  for (const [ending, when] of [['compensation', 'open'], ['cancellation', 'open'], ['compensation', 'read'], ['cancellation', 'read']]) {
    const world = await channelWorld(t), cancel = new AbortController();
    let checks = 0, closeAt = Infinity;
    const job = jobOperation(AbortSignal.any([world.channel.endSignal, cancel.signal]), { currentAuthorization: () => {
      checks += 1;
      // The poll checks the operation, reads the decision file, then checks again in its transfer step.
      if (checks >= closeAt && ending === 'cancellation') cancel.abort();
      if (checks >= closeAt && ending === 'compensation') throw Object.assign(new Error('TEST compensated'), { code: 'context_admission_closed' });
      return true;
    } });
    const ask = await heldAsk(world, job);
    if (when === 'open') { if (ending === 'cancellation') cancel.abort(); else closeAt = 0; }
    else {
      await world.decide(ask.approvalId, ask.summary.approvalHash);
      // A cancellation lands during the poll's first check and is seen at the second; a compensation throws at the second.
      closeAt = checks + (ending === 'cancellation' ? 1 : 2);
    }
    await world.tick();
    await ask.answer.done;
    assert.deepEqual([ask.answer.error?.code, ask.answer.error?.detail], [OPERATOR_CLOSING, 'operation_closed'], `${ending} ${when}`);
    await until(() => world.pendingIds().length === 0, `${ending} ${when}: pending removed`);
    assert.deepEqual([signLines(world).length, answersOf(world, 'approved').length], [0, 0], `${ending} ${when}: zero signatures`);
  }
});

// Makes the approval ledger's append after `skip` more fail with EIO, once: each append opens the ledger 'a+'.
function failLedgerAppend(t, skip) {
  const { openSync } = fs;
  let left = skip;
  const restore = () => { if (fs.openSync === failing) { fs.openSync = openSync; syncBuiltinESMExports(); } };
  const failing = (path, flags, ...rest) => {
    if (flags === 'a+' && left-- === 0) { restore(); throw Object.assign(new Error('TEST ledger append failed'), { code: 'EIO' }); }
    return openSync(path, flags, ...rest);
  };
  fs.openSync = failing;
  syncBuiltinESMExports();
  t.after(restore);
}

test('through the real approver, wallet and channel composition, a sign-authorization append that fails once and then succeeds leads to a second ask under a fresh hold attemptId and a fresh approvalId; both callbacks carry the same operation identity and the bound revision; approving both through the channel gives exactly one signature, and the failed authorization transmits nothing', async (t) => {
  const world = await channelWorld(t);
  const revision = { value: 3 }, bound = currentAuthorizationFor({ held: () => true, revision: { expected: 3, current: () => revision.value } });
  const job = jobOperation(world.channel.endSignal, { operationId: 'TEST-retried-commitment', currentAuthorization: bound });
  let failed = false;
  // The manual answer is appended first; the sign authorization's append after it fails, once.
  world.afterAnswer = () => { if (!failed) { failed = true; failLedgerAppend(t, 1); } };
  const first = await heldAsk(world, job);
  await world.decide(first.approvalId, first.summary.approvalHash);
  await world.tick();
  const secondId = await world.nextAsk([first.approvalId]), second = world.summary(secondId);
  assert.notEqual(secondId, first.approvalId, 'a fresh approvalId');
  assert.notEqual(second.attemptId, first.summary.attemptId, 'a fresh hold attemptId');
  assert.equal(world.seen[1].operation, world.seen[0].operation, 'both asks carry the same operation');
  assert.equal(world.seen[1].operation.operationId, 'TEST-retried-commitment');
  await world.decide(secondId, second.approvalHash);
  await world.tick();
  await until(() => first.answer.settled, 'the retried answer');
  assert.equal(first.answer.value, true);
  assert.equal(signLines(world).length, 1, 'exactly one sign authorization');
  assert.deepEqual(attemptsOf(world).map((attempt) => attempt.reason), ['sign-authorization-failed', null], 'the failed authorization released its attempt unsigned');
  revision.value = 4;
  assert.equal(world.seen[1].operation.isOpen(), false, 'the operation is bound to its revision');
});

test('a cancellation or compensation during the pause after a failed sign authorization ends the approval undecided with OPERATOR_CLOSING: no second ask, no pending file and zero signatures', async (t) => {
  for (const ending of ['cancellation', 'compensation']) {
    const world = await channelWorld(t), cancel = new AbortController();
    const job = jobOperation(AbortSignal.any([world.channel.endSignal, cancel.signal]));
    world.afterAnswer = () => {
      failLedgerAppend(t, 1);
      // The operation ends before the policy's pause is over.
      if (ending === 'cancellation') cancel.abort(); else job.close();
    };
    const ask = await heldAsk(world, job);
    await world.decide(ask.approvalId, ask.summary.approvalHash);
    await world.tick();
    await until(() => ask.answer.settled, `${ending}: the answer`);
    assert.deepEqual([ask.answer.error?.code, ask.answer.error?.detail], [OPERATOR_CLOSING, 'operation_closed'], ending);
    assert.equal(world.seen.length, 1, `${ending}: no second ask`);
    await until(() => world.pendingIds().length === 0, `${ending}: no pending file`);
    assert.equal(signLines(world).length, 0, `${ending}: zero signatures`);
  }
});

test('the wallet ahead decision and the channel poll and transfer run the job authorization in the anchor-captured withJob async scope, without holding the approval lock; a scope that has ended cannot be revived by capture', async (t) => {
  const world = await channelWorld(t), withJob = new AsyncLocalStorage(), seenScopes = [];
  const scope = { jobId: 'TEST-job', finished: false };
  const job = jobOperation(world.channel.endSignal, { currentAuthorization: () => {
    const current = withJob.getStore();
    seenScopes.push(current);
    if (current?.finished !== false) throw Object.assign(new Error('TEST outside the job scope'), { code: 'seller_state_fenced' });
    return true;
  } });
  const ask = await withJob.run(scope, () => heldAsk(world, job));
  assert.equal(withJob.getStore(), undefined, 'the test polls from outside the job scope');
  const reads = seenScopes.length;
  await world.decide(ask.approvalId, ask.summary.approvalHash);
  await world.tick();
  await until(() => ask.answer.settled, 'the answer');
  assert.equal(ask.answer.value, true, 'the poll and the transfer saw the job scope');
  assert.ok(seenScopes.length >= reads + 2 && seenScopes.every((seen) => seen === scope), 'every check ran in the captured job scope');
  // A scope that has ended stays ended for a later ask (in a fresh world: the first write's sign line holds its nonce).
  const other = await channelWorld(t), laterJob = jobOperation(other.channel.endSignal, { currentAuthorization: () => {
    if (withJob.getStore()?.finished !== false) throw Object.assign(new Error('TEST outside the job scope'), { code: 'seller_state_fenced' });
    return true;
  } });
  const later = await withJob.run(scope, () => heldAsk(other, laterJob));
  scope.finished = true;
  await other.tick();
  await later.answer.done;
  assert.equal(later.answer.error?.detail, 'operation_closed', 'the ended scope is not revived by capture');
});

test('after an ahead answer the anchor reacquires its locks and compares the stored intent before a fresh pass: an intent changed while the operator answered refuses `approval_request_changed` with no pass, and another job\'s write is asked meanwhile, with no approval lock held', async () => {
  const w = await anchorFixture(), [first, second] = JOBS, passes = [];
  w.controls.request = async (params) => { passes.push(params.jobId); return { success: false, error: { code: 'TEST-unsigned' } }; };
  let answerFirst;
  const firstAnswered = new Promise((resolve) => { answerFirst = resolve; });
  w.controls.approval = async (params) => { if (params.jobId === first) await firstAnswered; };
  const anchor = w.open();
  const firstOutcome = watched(w.publish(anchor, first)), secondOutcome = watched(w.publish(anchor, second));
  await until(() => w.captured.length === 2, 'the second write\'s own ask while the first is open');
  await secondOutcome.done;
  // The first intent's stored row changes while its operator answers.
  const [key, row] = [...w.journal.rows].find(([, value]) => value?.input?.logicalAddress === finalityCommitmentAddress(first));
  w.journal.rows.set(key, { ...row, inputHash: 'f'.repeat(64) });
  answerFirst();
  await firstOutcome.done;
  assert.equal(firstOutcome.error?.code, 'approval_request_changed', firstOutcome.error?.message);
  assert.equal(passes.includes(first), false, 'the changed write never reached a pass');
});

test('a job whose authorization ended while its operator answered, or whose check does not answer true, is refused after the answer before any pass starts, signs nothing and keeps the intent askable', async () => {
  for (const [label, ended, code] of [['a check that throws', () => { throw new Error('TEST job released'); }, 'not-authorized'], ['a check that throws with its own code', () => { throw Object.assign(new Error('TEST job released'), { code: 'TEST-own-code' }); }, 'TEST-own-code'], ['a check that answers false', () => false, 'not-authorized']]) {
    const w = await anchorFixture(), job = JOBS[0], passes = [], signed = [];
    let current = () => true, answerJob;
    const answered = new Promise((resolve) => { answerJob = resolve; });
    w.controls.runCreate = async (input, work) => { passes.push(input.operationId); return work({}); };
    w.controls.request = async (params) => { signed.push(params.jobId); return { success: false, error: { code: 'TEST-unsigned' } }; };
    w.controls.approval = async () => { await answered; };
    const outcome = watched(w.open().publish({ logicalAddress: finalityCommitmentAddress(job), artifact: await w.artifact(job), artifactKind: 'FinalityCommitmentRecord',
      operationClass: 'job-create', currentAuthorization: () => current() }));
    await until(() => w.captured.length === 1, `${label}: the ask`);
    // The job's authorization ends after the question and before the operator's yes.
    current = ended;
    answerJob();
    await outcome.done;
    assert.ok(outcome.error, `${label}: the write is refused`);
    if (code) assert.equal(outcome.error.code, code, `${label}: ${outcome.error.message}`);
    assert.deepEqual([passes, signed], [[], []], `${label}: no pass started and nothing was signed`);
    const [row] = [...w.journal.rows.values()].filter((value) => value?.input?.logicalAddress === finalityCommitmentAddress(job));
    assert.equal(row?.stage, 'intent', `${label}: the intent stays askable`);
  }
});

test('an ahead operation with no approvalRef remains open while its job authorization is current; a null, changed or consumed hold revision at the later pass refuses before signature', async () => {
  const job = { held: true };
  const currentAuthorization = () => { if (!job.held) throw new Error('TEST released'); return true; };
  const view = runAheadOperation({ operationId: 'TEST-ahead', operationClass: 'job-create', currentAuthorization }, () => currentCreateOperation());
  assert.deepEqual([view.isOpen(), view.askWindowMs()], [true, Infinity], 'no approvalRef: open, with no pass window');
  job.held = false;
  assert.equal(view.isOpen(), false, 'closed once its job authorization ends');
  job.held = true;
  for (const [label, revision] of [['current', () => 'a'.repeat(64)], ['null', () => null], ['consumed', () => { throw new Error('TEST hold consumed'); }]]) {
    const pass = runCreateOperation({ operationId: 'TEST-pass', operationClass: 'job-create', currentAuthorization, approvalRef: { revision }, askWindowMs: () => 9_000 },
      () => currentCreateOperation());
    assert.equal(pass.isOpen(), label === 'current', `a ${label} hold revision`);
  }
  assert.equal(currentCreateOperation(), null, 'no operation outside every scope');
});
