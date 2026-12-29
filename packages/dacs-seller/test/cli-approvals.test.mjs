// The host's approval channel: asks published under approvals/pending/, decisions read only for live asks under their own
// random approvalId, and every undecided ending an OPERATOR_CLOSING that grants nothing. The rows here run the real channel
// with the real policy and manual approvers (approval-channel-world.mjs); the retained-resume rows ask through it from the real
// wallet session over a withheld Listing CREATE (seller-withheld-world.mjs), and the job-route rows over a withheld commitment
// CREATE of the real host in policy mode (seller-resume-host-world.mjs).
import { windowDeployment } from './helpers/asked-line-deployment.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import fs, { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { finalityCommitmentAddress } from '@kynesyslabs/dacs';
import { assertWithheld, listingResumeWorld, settled } from './helpers/seller-withheld-world.mjs';
import { T0 } from './helpers/seller-node-wallet-world.mjs';

// Imported after the world helpers, which install the client's purchase-admission hook before any client module loads.
const { openApprovalChannel } = await import('../src/cli/approval-channel.mjs');
const { APPROVAL_ASK_MAX_LIFETIME_MS, APPROVAL_DECISION_TTL_MS, abortRecord, approvalPaths, decisionRecord } = await import('../src/cli/approval-files.mjs');
const { createOperatorAbort } = await import('../src/dacs/operator-abort.mjs');
const { contextWireWorld, JOB } = await import('./helpers/context-wire-world.mjs');
const { REPORT_DIRECTORY_MAX_ENTRIES } = await import('../src/cli/report-limits.mjs');
const { currentCreateOperation, runAheadApproval, runAheadOperation, runCreateOperation } = await import('../src/devnet-demo/create-operation.mjs');
const { currentAuthorizationFor } = await import('../src/devnet-demo/create-pass.mjs');
const { OPERATOR_CLOSING, heldPolicyBudget, parsePolicyLedger, withContextHolds } = await import('../src/devnet-demo/operator-approval.mjs');
const { PAST_LEASE_MS, assertRefusedBeforeRegister, assertWithheld: assertJobWithheld, ownKeyWorld, resumeJob } = await import('./helpers/seller-resume-host-world.mjs');
const { APPROVAL_LEDGER } = await import('./helpers/seller-wallet-session-world.mjs');
const { abortPath, abortServer, channelWorld, jobOperation, privateDirectory, requestAbort, until, watched } = await import('./helpers/approval-channel-world.mjs');
const { JOBS, requestFor } = await import('./helpers/d5-policy-fixtures.mjs');
const { anchorFixture } = await import('./helpers/anchor-isolated-fixture.mjs');
const { fixtureListing } = await import('./fixtures/listings.mjs');
const { logicalListingAddress } = await import('../src/dacs/listing.mjs');
const { LISTING_RESUME_ACTION, refusedBeforeRegister } = await import('../src/devnet-demo/retained-resume.mjs');
const { createEffectHistory } = await import('../../dacs-client/src/wallet/effect-history.mjs');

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

test('a seller stop or the manual approver\'s own stop during an open ask, with the channel and the approver on one stop signal as start builds them, ends the ask operator_closing with detail stopped in manual and in policy mode', async (t) => {
  const endings = [['a seller stop', (world) => world.lifecycle.abort()], ['the approver stopped', (world) => world.manual.stop()]];
  for (const [mode, request] of [['manual', () => requestFor({ artifactKind: 'Deliverable' })], ['policy', commitment]]) {
    for (const [ending, end] of endings) {
      const world = await channelWorld(t), job = jobOperation(world.channel.endSignal), known = world.pendingIds();
      const answer = watched(job.run(() => world.composed(mode)(request())));
      await world.nextAsk(known);
      await end(world);
      await answer.done;
      assert.deepEqual([answer.error?.code, answer.error?.detail], [OPERATOR_CLOSING, 'stopped'], `${mode}, ${ending}: ${answer.error?.message}`);
      assert.deepEqual([signLines(world).length, answersOf(world, 'approved').length], [0, 0], `${mode}, ${ending}: nothing was granted or recorded`);
    }
  }
});

test('a crash during decision or abort publication leaves only an unpublished temporary never read as authority; a crash after synchronous acceptance but before signature never replays that approval; an abort call repeated before removal remains idempotent', async (t) => {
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

  // An abort publication killed before its link leaves a temporary that no pass serves.
  const context = await contextWireWorld(t), entry = createOperatorAbort(context.admission);
  assert.equal((await context.post(await context.startContext())).status, 200);
  await context.settleJob();
  requestAbort(world.dataDirectory, JOB, { name: `${JOB}.json.4242.a1b2c3d4e5f6.tmp` });
  const torn = abortServer(t, world.dataDirectory, entry);
  await torn.served.initial;
  assert.deepEqual([torn.calls.length, readdirSync(world.paths.aborts)], [0, [`${JOB}.json.4242.a1b2c3d4e5f6.tmp`]], 'the temporary is never served');
  // A host that delivered the abort and died before removing its file: the next host's pass repeats the call harmlessly.
  const row = context.rowOf(), releases = context.counts.releases.length;
  assert.deepEqual(await entry(JOB, { trigger: 'operator-abort' }), { code: 'settled' }, 'the first delivery');
  requestAbort(world.dataDirectory, JOB);
  const next = abortServer(t, world.dataDirectory, entry);
  await next.served.initial;
  assert.deepEqual(next.calls.map(({ jobId }) => jobId), [JOB], 'the request is delivered again');
  assert.equal(existsSync(abortPath(world.dataDirectory, `${JOB}.json`)), false, 'and removed once its code is final');
  assert.deepEqual([context.rowOf(), context.counts.releases.length], [row, releases], 'the repeated call changed no row and released nothing again');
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

test('many closed decision files and many abort files are read only up to REPORT_DIRECTORY_MAX_ENTRIES, beyond which the section is incomplete', async (t) => {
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

  // Abort requests over the bound: queued before a start, the pass the host awaits before it listens refuses with the bound as
  // cause and delivers none; on a running host a later pass delivers none and reports the bound once.
  const queued = privateDirectory(t), later = privateDirectory(t);
  const overBound = (dataDirectory) => { for (let index = 0; index <= REPORT_DIRECTORY_MAX_ENTRIES; index += 1) requestAbort(dataDirectory, JOBS[0], { name: `${index}.json` }); };
  requestAbort(queued, JOBS[0]);
  overBound(queued);
  const starting = abortServer(t, queued);
  await assert.rejects(starting.served.initial, (error) => error.code === 'report_limit_exceeded' && error.cause === 'report_limit_exceeded');
  assert.equal(starting.calls.length, 0, 'no compensation was asked');
  const running = abortServer(t, later);
  await running.served.initial;
  requestAbort(later, JOBS[0]);
  overBound(later);
  const reports = [];
  t.mock.method(process.stderr, 'write', (text) => { reports.push(String(text)); return true; });
  await running.tick();
  await running.tick();
  t.mock.restoreAll();
  assert.equal(running.calls.length, 0, 'a later pass delivers nothing past the bound');
  assert.equal(reports.filter((line) => line.includes('"report_limit_exceeded"')).length, 1, 'and reports the bound once');
});

test('the abort pass ignores an abort file whose name or record is not canonical, leaves it in place and calls no compensation', async (t) => {
  const directory = privateDirectory(t);
  const ignored = [
    ['not-a-job.json', abortRecord('not-a-job', T0)],
    [`${JOBS[1]}.json`, abortRecord(JOBS[2], T0)],
    [`${JOBS[3]}.json`, { ...abortRecord(JOBS[3], T0), note: 'TEST' }],
    [`${JOBS[4]}.json`, abortRecord(JOBS[4], -1)],
  ];
  for (const [name, record] of ignored) requestAbort(directory, JOBS[0], { name, record });
  mkdirSync(abortPath(directory, `${JOBS[2]}.json`));
  requestAbort(directory, JOBS[5]);
  const { served, calls } = abortServer(t, directory);
  await served.initial;
  assert.deepEqual(calls, [{ jobId: JOBS[5], options: { trigger: 'operator-abort' } }], 'only the canonical request is delivered');
  assert.deepEqual(readdirSync(approvalPaths(directory).aborts).sort(), [...ignored.map(([name]) => name), `${JOBS[2]}.json`].sort(), 'every other entry stays in place');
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

// A Listing CREATE withheld at its first broadcast over the real wallet session, dispatch history and node (seller-withheld-world.mjs),
// whose resumes ask the operator through a real approval channel (a channelWorld in its own directory). The manual approval and the
// channel share one stop signal (the channel world's current lifecycle), as `start` builds them. `stop.on` is the seller's
// stop check, and `cw.afterAnswer`, when set, runs once the channel answered and before the wallet takes the answer. `settlements`
// lists each settlement the wallet makes of an approval it holds ('released', 'spent' or 'unknown') and `releases` each release
// of the recorded request's unsent sign lines. `resume(check, extra)` resumes with `check` as the current authorization,
// resolving a watched outcome whose `ask()` resolves its pending ask; `answer(ask, outcome)` approves it through the channel.
async function channelResumeWorld(t) {
  const cw = await channelWorld(t), stop = { on: false }, route = { toChannel: false };
  const operator = async (ask) => {
    if (!route.toChannel) return true;
    const answer = await cw.channel.authorize(ask);
    await cw.afterAnswer?.(answer, ask);
    return answer;
  };
  const w = await listingResumeWorld(t, { stopped: () => stop.on, operator, signal: () => cw.lifecycle.signal });
  const retained = await assertWithheld(w, await w.withhold());
  route.toChannel = true;
  const approve = w.world.options.approve, { settle, releaseUnsent } = approve, settlements = [], releases = [];
  approve.settle = (request, outcome) => { settlements.push(outcome); return settle(request, outcome); };
  approve.releaseUnsent = (request) => { releases.push(request); return releaseUnsent(request); };
  const logicalAddress = await w.logicalAddress();
  return { cw, w, stop, retained, settlements, releases, approve,
    resume(currentAuthorization = () => true, extra = {}) {
      const known = cw.pendingIds();
      const outcome = watched(w.anchor.resumeRetained({ logicalAddress, artifactKind: 'Listing', explicit: LISTING_RESUME_ACTION, currentAuthorization, ...extra }));
      outcome.ask = async () => { const approvalId = await cw.nextAsk(known); return { approvalId, approvalHash: cw.summary(approvalId).approvalHash }; };
      return outcome;
    },
    async answer({ approvalId, approvalHash }, outcome) { await cw.decide(approvalId, approvalHash); await cw.tick(); await outcome.done; },
    dispatches: async () => (await w.history()).filter((record) => record.state === 'dispatch-started').length };
}
// The anchor's publication of another signed Listing by the same seller: a write of another operation.
const otherPublication = (w) => {
  const artifact = fixtureListing(w.world.signer, { listingId: 'TEST-other-listing', now: T0 });
  return w.anchor.publish({ logicalAddress: logicalListingAddress(artifact), artifact, artifactKind: 'Listing', operationClass: 'job-create', currentAuthorization: () => true });
};

test('a retained resume asks with no lock held: another write reaches its own preparation while the answer waits, a second resume of the same operation with the same or other arguments refuses resume_in_progress before any ask or release, and the answer sends the retained CREATE once in one pass whose approval ends spent; a later resume is refused and sends nothing', async (t) => {
  const r = await channelResumeWorld(t), signatures = r.w.signatures.length, dispatches = await r.dispatches();
  const first = r.resume(), ask = await first.ask();
  assert.equal(r.releases.length, 1, 'the earlier decision\'s unsent lines were released once, before the ask');
  const other = await settled(otherPublication(r.w));
  // Its preparation reads the withheld CREATE back under the locks and is held by its account number; a held lock would be journal-busy.
  assert.deepEqual([other.error, other.value?.status, other.value?.noResend], [undefined, 'indeterminate', true], `the other write prepared under the locks while the answer waited: ${other.error?.message}`);
  assert.match(other.value.reason, new RegExp(`^wallet-number-held: the unsent Listing ${r.retained.hash} holds account number ${r.retained.content.nonce} .*no approval was asked$`));
  assert.equal(r.w.signatures.length, signatures, 'the other write signed nothing');
  assert.equal(first.settled, false, 'the answer still waits');
  for (const second of [r.resume(), r.resume(() => true, { expectedAgreementHash: 'f'.repeat(64) })]) {
    await second.done;
    assert.equal(second.error?.code, 'resume_in_progress', second.error?.message);
  }
  assert.deepEqual([r.releases.length, r.cw.pendingIds()], [1, [ask.approvalId]], 'the refused resumes released and asked nothing');
  await r.answer(ask, first);
  assert.equal(first.error, undefined, first.error?.message);
  assert.deepEqual(r.w.node.broadcasts, [r.retained], 'one broadcast of the identical retained transaction');
  assert.deepEqual([r.w.signatures.length, await r.dispatches()], [signatures, dispatches + 1], 'no new signature, and one pass');
  assert.deepEqual(r.settlements, ['spent'], 'the included send spent the hold, which was never released');
  const retry = r.resume();
  await retry.done;
  assert.deepEqual([retry.error?.code, retry.error?.reason], ['not_resumable', 'already-verified'], retry.error?.message);
  assert.deepEqual([r.w.node.broadcasts.length, r.releases.length, r.cw.pendingIds()], [1, 1, []], 'the retry released, asked and sent nothing');
});

test('after the operator answers, a retained resume repeats its checks under its locks: a changed retained row, signed projection, recorded approval, current authorization (withdrawn by an answer or by a throw) or eligibility, or a hold revoked after acceptance, refuses approval_request_changed; an approval ledger or node qualification that cannot be read keeps approval_bytes_mismatch or deployment_unqualified with its read error as cause; each sends nothing and releases the unused hold', async (t) => {
  const r = await channelResumeWorld(t), journal = r.w.session.artifactJournal, auth = { ok: true }, readFailure = new Error('TEST the approval ledger cannot be read'), historyFailure = new Error('TEST the dispatch history cannot be read');
  const changeRow = (test, change) => async () => {
    const [key, row] = (await journal.entries()).find(test);
    await journal.put(key, change(row));
    return () => journal.put(key, row);
  };
  const replaceRead = (read) => () => { const own = r.approve.approvedCreateRequests; r.approve.approvedCreateRequests = read(own); return () => { r.approve.approvedCreateRequests = own; }; };
  const afterAnswer = (change) => () => { r.cw.afterAnswer = change; return () => { r.cw.afterAnswer = null; }; };
  const cases = [
    ['the retained row', changeRow(([key]) => key.startsWith('demo/artifact/'), (row) => ({ ...row, inputHash: 'f'.repeat(64) }))],
    ['the signed projection', changeRow(([key]) => key.startsWith('demo/wallet/'), (row) => ({ ...row, signedTransaction: { ...row.signedTransaction, signature: { ...row.signedTransaction.signature, data: `0x${'0'.repeat(128)}` } } }))],
    ['the recorded approval', replaceRead((own) => async (scope) => (await own(scope)).map((approved) => ({ ...approved, approvalHash: 'f'.repeat(64) })))],
    ['current authorization withdrawn after the answer', afterAnswer(() => { auth.ok = false; })],
    ['current authorization withdrawn by a throw after the answer', afterAnswer(() => { auth.throws = true; })],
    ['a hold revoked after acceptance', afterAnswer(() => { r.stop.on = true; })],
    ['an unreadable approval ledger', replaceRead(() => async () => { throw readFailure; }), 'approval_bytes_mismatch'],
    ['an unreadable node qualification', () => { r.w.controls.evidenceUnavailable = true; return () => { r.w.controls.evidenceUnavailable = false; }; }, 'deployment_unqualified'],
    ['an unreadable dispatch history', () => {
      const transport = r.w.session.transport.journal, own = transport.entries;
      // Only the client's eligibility read of the dispatch history fails; the wallet's other reads of the journal answer.
      transport.entries = function entries(...args) { return new Error().stack.includes('nativeEligibility') ? Promise.reject(historyFailure) : own.apply(this, args); };
      return () => { transport.entries = own; };
    }, 'resume_not_eligible'],
    ['the eligibility', async () => {
      const { operationId, lane, kind, paidWrite, debitOs, pinVersion, artifactHash } = (await r.w.history()).find((record) => record.state === 'signed');
      await createEffectHistory({ journal: r.w.session.transport.journal }).append({ operationId, lane, kind, paidWrite, debitOs, pinVersion, artifactHash,
        passId: 'TEST-unpaired-pass', state: 'dispatch-withheld', cause: { code: 'TEST-unpaired' } });
      return () => {};
    }],
  ];
  for (const [label, change, code = 'approval_request_changed'] of cases) {
    Object.assign(auth, { ok: true, throws: false });
    r.stop.on = false;
    const outcome = r.resume(() => { if (auth.throws) throw new Error('TEST the route withdrew its authorization'); return auth.ok; }), ask = await outcome.ask(), earlier = r.settlements.length;
    const restore = await change();
    await r.answer(ask, outcome);
    await restore();
    assert.equal(outcome.error?.code, code, `${label}: ${outcome.error?.message}`);
    if (code === 'approval_bytes_mismatch') assert.equal(outcome.error.cause, readFailure, `${label}: the read error is the cause`);
    if (code === 'deployment_unqualified') assert.equal(outcome.error.cause?.details, 'node_build_unavailable', `${label}: the read error is the cause`);
    if (code === 'resume_not_eligible') {
      assert.equal(outcome.error.eligibility, 'unavailable', `${label}: the history's own state`);
      const chain = [];
      for (let cause = outcome.error.cause; cause !== undefined && chain.length < 8; cause = cause.cause) chain.push(cause);
      assert.ok(chain.includes(historyFailure), `${label}: the read error is in the cause chain`);
    }
    assert.deepEqual(r.settlements.slice(earlier), ['released'], `${label}: the unused hold was released`);
    assert.deepEqual([r.w.node.broadcasts.length, refusedBeforeRegister(outcome.error)], [0, true], `${label}: nothing was registered or sent`);
  }
});

test('a retained resume whose ask ends undecided gets no hold: expiry after the ask lifetime refuses approval_ask_expired; current authorization withdrawn while the answer is pending, a seller stop and a channel close each refuse operation_closed; each sends nothing', async (t) => {
  const r = await channelResumeWorld(t), auth = { ok: true };
  const endings = [
    ['the ask lifetime passed', () => { r.cw.clock.monoMs += APPROVAL_ASK_MAX_LIFETIME_MS; return r.cw.tick(); }, 'approval_ask_expired'],
    ['current authorization withdrawn while pending', () => { auth.ok = false; return r.cw.tick(); }, 'operation_closed'],
    ['a seller stop', () => r.cw.lifecycle.abort(), 'operation_closed'],
    ['a channel close', () => r.cw.channel.close(), 'operation_closed'],
  ];
  for (const [label, end, code] of endings) {
    auth.ok = true;
    const outcome = r.resume(() => auth.ok);
    await outcome.ask();
    await end();
    await outcome.done;
    assert.equal(outcome.error?.code, code, `${label}: ${outcome.error?.message}`);
    assert.deepEqual([r.settlements, r.w.node.broadcasts.length], [[], 0], `${label}: no hold was given and nothing was sent`);
    await until(() => r.cw.pendingIds().length === 0, `${label}: the ask's pending file removed`);
    if (r.cw.channel.endSignal.aborted) await r.cw.reopen();
  }
});

test('a matching answer whose pass is refused by current authorization at the reopen\'s check before its broadcast releases the unused hold and sends nothing, and the next resume of the same CREATE asks again and sends it once', async (t) => {
  const r = await channelResumeWorld(t), gate = { armed: false, checks: 0 };
  // After the answer, the recheck under the locks sees the authorization once; the pass's check is the next to ask, and is refused.
  const outcome = r.resume(() => !gate.armed || gate.checks++ < 1), ask = await outcome.ask();
  r.cw.afterAnswer = () => { gate.armed = true; };
  await r.answer(ask, outcome);
  r.cw.afterAnswer = null;
  assert.equal(outcome.error?.code, 'context_authorization_refused', outcome.error?.message);
  assert.deepEqual([r.settlements, r.w.node.broadcasts.length, await r.w.eligibility()], [['released'], 0, 'never-transmitted'], 'the unused hold was released and nothing was sent');
  const next = r.resume(), again = await next.ask();
  await r.answer(again, next);
  assert.equal(next.error, undefined, next.error?.message);
  assert.deepEqual([r.w.node.broadcasts, r.settlements], [[r.retained], ['released', 'spent']], 'the next resume sent the retained CREATE once');
});

// The retained CREATE's next confirmation is due ten minutes after its signature, which is later than the end of the attempt's lease.
const PAST_CONFIRMATION_MS = PAST_LEASE_MS + 300_000;

// A job route over the real host in policy mode: the purchase's cancellation is unknown, so the policy holds each write for the
// operator, who is asked through a real channel (`manualAuthorize`). The commitment CREATE of the job is withheld at its first
// broadcast, the host restarted and the attempt's lease ended. `resume()` sends a resume request for it with a fresh proof and
// resolves a watched answer whose `ask()` resolves the pending ask; `answer(ask, outcome)` approves it through the channel.
// `afterAnswer`, when set, runs once the channel answered and before the wallet takes the answer. `asked` lists the records the
// channel received.
async function jobResumeWorld(t, suffix, deployment = null) {
  const cw = await channelWorld(t), route = { toChannel: false }, asked = [], world = { cw, asked, afterAnswer: null };
  const r = await ownKeyWorld(t, { deployment, approval: 'policy', prePaymentOpen: null, manualAuthorize: async (record) => {
    if (!route.toChannel) return true;
    asked.push(record);
    const answer = await cw.channel.authorize(record);
    await world.afterAnswer?.(answer, record);
    return answer;
  } });
  const jobId = resumeJob(suffix), retained = await assertJobWithheld(r, jobId, await r.commit(jobId, { withhold: true }));
  await r.restart();
  // The host reserves the next confirmation before asking. Its first ten-minute gap outlasts the wire lease.
  r.clock.advance(PAST_CONFIRMATION_MS);
  route.toChannel = true;
  const ledger = () => parsePolicyLedger(readFileSync(join(r.files.dataDirectory, APPROVAL_LEDGER), 'utf8'));
  return Object.assign(world, { r, jobId, retained, ledger,
    // The approval lines of the job's commitment CREATE that are still open, and those it spent.
    open: () => ledger().rows.filter((row) => row.policy && row.jobId === jobId && row.artifactKind === 'FinalityCommitmentRecord' && row.decision === 'approved' && row.outcome === null),
    spent: () => ledger().rows.filter((row) => row.jobId === jobId && row.artifactKind === 'FinalityCommitmentRecord' && row.outcome === 'spent'),
    resume() {
      const known = cw.pendingIds(), outcome = watched(r.commit(jobId, { resume: true }));
      outcome.ask = async () => { const approvalId = await cw.nextAsk(known); return { approvalId, approvalHash: cw.summary(approvalId).approvalHash }; };
      return outcome;
    },
    async answer({ approvalId, approvalHash }, outcome) { await cw.decide(approvalId, approvalHash); await cw.tick(); await outcome.done; return outcome.value; } });
}

test('a saved resume question shares a debit only with its exact open wallet authorization', () => {
  const request = commitment(), requestBytes = JSON.stringify(request), totalOs = request.content.debit.totalOs;
  const approvalHash = createHash('sha256').update(requestBytes).digest('hex');
  const reservationId = randomUUID(), attemptId = randomUUID();
  const sign = { format: 'dacs-node2-seller-policy-sign-authorization/v1', operationId: 'original', reservationId, approvalHash, requestBytes, totalOs, recordedAt: T0 };
  const asked = { format: 'dacs-node2-seller-policy-wallet-asked/v1', reservationId, approvalHash, recordedAt: T0 };
  const question = { format: 'dacs-node2-operator-approval-evidence/v1', decision: 'rejected', approvalMode: 'policy', policyReason: 'cancellation-unknown',
    requestBytes, approvalHash, attemptId, resumeOf: reservationId, recordedAt: T0 + 600_000 };
  const answer = { format: question.format, decision: 'approved', requestBytes, approvalHash, attemptId, recordedAt: question.recordedAt };
  const read = (...lines) => parsePolicyLedger(lines.map(line => JSON.stringify(line)).join('\n')).rows;
  const budget = rows => heldPolicyBudget(rows, question.recordedAt, 'before');
  const rows = read(sign, asked, question, answer);
  assert.deepEqual(rows.filter(row => row.policy && row.decision === 'approved').map(row => row.outcome), [null, null]);
  assert.deepEqual(budget(rows), { writes: 1, totalOs: BigInt(totalOs) });
  assert.deepEqual(withContextHolds(rows), [rows[0]], 'one job slot even after the manual answer');
  assert.equal(budget(read(sign, asked, { ...question, resumeOf: undefined })).writes, 2, 'identical bytes alone do not link attempts');
  assert.throws(() => read(sign, question), /malformed/);
  assert.throws(() => read(sign, asked, { ...question, resumeOf: randomUUID() }), /malformed/);
  const otherBytes = JSON.stringify(requestFor({ artifactKind: 'FinalityCommitmentRecord', nonce: 2 }));
  assert.throws(() => read(sign, asked, { ...question, requestBytes: otherBytes, approvalHash: createHash('sha256').update(otherBytes).digest('hex') }), /malformed/);
  const spent = { format: 'dacs-node2-seller-policy-attempt/v1', reservationId, approvalHash, outcome: 'spent', recordedAt: question.recordedAt };
  assert.throws(() => read(sign, asked, spent, question), /malformed/);
  assert.equal(budget(read(sign, asked, question, spent)).writes, 2, 'a question without a live reservation counts in full');
});

test('a due commitment resume counts the original debit once through the question, answer and inclusion', { timeout: 300_000 }, async (t) => {
  const w = await jobResumeWorld(t, 65, windowDeployment(t)), { r, jobId } = w, signatures = r.signatures(jobId).total;
  const [original] = w.open();
  const budget = rows => heldPolicyBudget(rows, r.clock.now(), 'before');
  const counted = () => withContextHolds(w.ledger().rows);
  const before = budget(counted());
  const outcome = w.resume(), ask = await outcome.ask();
  const [sign, question] = w.open();
  assert.equal(sign.walletAsked, true);
  assert.equal(sign.reservationId, original.reservationId);
  assert.equal(question.openAttempt, true);
  assert.equal(question.resumeOf, sign.reservationId);
  assert.equal(question.attemptId, w.asked[0].attemptId);
  assert.notEqual(question.attemptId, sign.attemptId);
  assert.deepEqual(budget(w.open()), { writes: 1, totalOs: BigInt(sign.totalOs) });
  assert.deepEqual(budget([question]), { writes: 1, totalOs: BigInt(question.totalOs) }, 'no discount without the sign line');
  assert.equal(budget([sign, { ...question, resumeOf: undefined }]).writes, 2, 'identical bytes alone do not link two attempts');
  assert.deepEqual(budget(counted()), before);
  w.afterAnswer = () => {
    assert.deepEqual(budget(counted()), before);
    assert.equal(counted().some(row => row.attemptId === question.attemptId), false, 'the answer consumes no second job slot');
  };
  const answer = await w.answer(ask, outcome);
  assert.deepEqual([answer.status, answer.body.status], [200, 'committed'], JSON.stringify(answer.body));
  assert.deepEqual(r.broadcasts(jobId), [w.retained]);
  assert.equal(r.signatures(jobId).total, signatures);
  assert.deepEqual(w.open(), []);
  assert.deepEqual(w.spent().map(row => row.reservationId), [sign.reservationId]);
  assert.deepEqual(budget(counted()), before);
});

async function assertOriginalHeld(w, original, signatures) {
  const { r, jobId } = w;
  assert.equal(original.walletAsked, true);
  assert.equal(r.signatures(jobId).total, signatures);
  assert.deepEqual(r.broadcasts(jobId), []);
  assert.deepEqual(w.open(), [original]);
  assert.deepEqual(w.spent(), []);
  assert.deepEqual((await r.policy().reconcile()).held.map(row => row.reservationId), [original.reservationId]);
}

test('a job-route resume in policy mode asks through the real channel for the held retained CREATE with its attempt, keeps the original sign line through the ask and spends it once on inclusion', { timeout: 300_000 }, async (t) => {
  const w = await jobResumeWorld(t, 61, windowDeployment(t)), { r, jobId } = w, signatures = r.signatures(jobId).total;
  const [earlier, ...others] = w.open();
  assert.deepEqual([typeof earlier.attemptId, others], ['string', []], 'the withheld attempt\'s sign line is the one open before the resume');
  const outcome = w.resume(), ask = await outcome.ask();
  assert.equal(w.asked.length, 1);
  const [record] = w.asked, summary = w.cw.summary(ask.approvalId);
  assert.deepEqual([typeof record.attemptId, summary.jobId, summary.attemptId === record.attemptId, record.operation.operationClass], ['string', jobId, true, 'job-resume']);
  const [sign, question, ...extra] = w.open();
  assert.deepEqual([sign, extra], [earlier, []]);
  assert.equal(sign.walletAsked, true);
  assert.deepEqual([question.attemptId, question.openAttempt, question.resumeOf], [record.attemptId, true, earlier.reservationId]);
  assert.deepEqual(heldPolicyBudget(w.open(), r.clock.now(), 'before'), { writes: 1, totalOs: BigInt(earlier.totalOs) });
  assert.notEqual(record.attemptId, earlier.attemptId, 'the ask is a new hold');
  const answer = await w.answer(ask, outcome);
  assert.deepEqual([answer.status, answer.body.status], [200, 'committed'], JSON.stringify(answer.body));
  assert.deepEqual(r.broadcasts(jobId), [w.retained], 'one broadcast of the identical retained transaction');
  assert.equal(r.signatures(jobId).total, signatures, 'no new signature');
  assert.deepEqual(w.open(), [], 'no sign line is left open');
  assert.deepEqual(w.spent().map(row => row.reservationId), [earlier.reservationId], 'the resumed write is recorded spent once');
  assert.deepEqual((await r.policy().reconcile()).held, [], 'the policy holds nothing outstanding');
});

test('a job-route resume whose admission is compensated while the operator answers sends and signs nothing and keeps only the original sign line held and unspent', { timeout: 300_000 }, async (t) => {
  const w = await jobResumeWorld(t, 62), { r, jobId } = w, signatures = r.signatures(jobId).total, before = r.effects();
  const [original] = w.open();
  const outcome = w.resume(), ask = await outcome.ask();
  w.afterAnswer = async () => { w.afterAnswer = null; await r.world.replaceK1Revision(jobId); };
  const answer = await w.answer(ask, outcome);
  await assertRefusedBeforeRegister(r, jobId, answer, 'approval_required', before);
  await assertOriginalHeld(w, original, signatures);
  assert.equal(w.asked.length, 1, 'the one ask was the only one');
});

test('a job-route resume whose job Agreement binding changes while the operator answers sends and signs nothing and keeps only the original sign line held and unspent', { timeout: 300_000 }, async (t) => {
  const w = await jobResumeWorld(t, 63), { r, jobId } = w, signatures = r.signatures(jobId).total, before = r.effects();
  const [original] = w.open();
  const outcome = w.resume(), ask = await outcome.ask();
  w.afterAnswer = async () => { w.afterAnswer = null; await r.world.replaceSignedJobRevision(jobId, 'commitment'); };
  const answer = await w.answer(ask, outcome);
  await assertRefusedBeforeRegister(r, jobId, answer, 'approval_request_changed', before);
  assert.equal(answer.body.cause, 'approval_request_changed');
  await assertOriginalHeld(w, original, signatures);
});

test('a job-route resume whose buyer is no longer admitted while the operator answers refuses approval_request_changed, sends and signs nothing and keeps only the original sign line held and unspent', { timeout: 300_000 }, async (t) => {
  const w = await jobResumeWorld(t, 64), { r, jobId } = w, signatures = r.signatures(jobId).total, before = r.effects();
  const [original] = w.open();
  const outcome = w.resume(), ask = await outcome.ask();
  w.afterAnswer = async () => { w.afterAnswer = null; r.world.withdrawBuyer(); };
  const answer = await w.answer(ask, outcome);
  r.world.withdrawBuyer(false);
  await assertRefusedBeforeRegister(r, jobId, answer, 'approval_request_changed', before);
  await assertOriginalHeld(w, original, signatures);
});
