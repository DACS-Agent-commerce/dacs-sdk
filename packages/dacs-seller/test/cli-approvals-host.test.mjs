// The approval channel on a running host: `start`'s real capability factory over the fixture node (cli-start-purchase-world.mjs),
// with the operator answering by publishing decision files as the operator's command does. Signatures are counted at the
// wallet. The world's scripted node and wallet are the ones seller-node-wallet-world.mjs builds, so that file is imported first.
import './helpers/seller-node-wallet-world.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { existsSync, readdirSync, readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { compositeVerificationAddress, finalityCommitmentAddress, sha256Hex } from '@kynesyslabs/dacs';
import { approverCalls, installFactoryStandIns, resolutions, walletSessionCalls } from './helpers/cli-start-factory-stand-ins.mjs';
import Database from 'better-sqlite3';
import { PAYMENT_EVIDENCE_JOURNAL, journalOverPass } from './helpers/payment-evidence-test-journals.mjs';

// Registered before the composition module is first imported, as cli-start-factory.test.mjs does.
installFactoryStandIns();

const { purchaseWorld } = await import('./helpers/cli-start-purchase-world.mjs');
const { abortRecord, approvalIdOfName, approvalPaths, decisionRecord, parseAskSummary } = await import('../src/cli/approval-files.mjs');
const { publishFileExclusive } = await import('../src/devnet-demo/durable-file.mjs');
const { evidenceInput, sellerWalletWorld, spyTransactionSignatures } = await import('./helpers/seller-node-wallet-world.mjs');
const { createPaymentEvidencePass } = await import('../src/dacs/payment-evidence-pass.mjs');
const { OPERATOR_CLOSING } = await import('../src/devnet-demo/operator-approval.mjs');
const { abortPath, abortServer, channelWorld, privateDirectory, requestAbort, until, watched } = await import('./helpers/approval-channel-world.mjs');
const { approveAsk, runStartChild, startChildWorld } = await import('./helpers/cli-start-child.mjs');
const { contextWireWorld, deferred, JOB } = await import('./helpers/context-wire-world.mjs');
const { createOperatorAbort } = await import('../src/dacs/operator-abort.mjs');
const { runAheadOperation } = await import('../src/devnet-demo/create-operation.mjs');
const { requestFor } = await import('./helpers/d5-policy-fixtures.mjs');
const { HEIGHT_NOTICE, manualSellerApprovers, requestsWithoutNotice } = await import('./helpers/manual-seller-approvers.mjs');
const { SELLER_STATE_LOCK_FILE } = await import('../src/devnet-demo/seller-state-lock.mjs');

// The prototype every fs/promises file handle shares, taken from a handle on this file.
const FileHandlePrototype = await open(new URL(import.meta.url)).then(async (handle) => { await handle.close(); return Object.getPrototypeOf(handle); });

const ATTEMPT_FORMAT = 'dacs-node2-seller-policy-attempt/v1';
const SIGN_FORMAT = 'dacs-node2-seller-policy-sign-authorization/v1';
const ASKED_FORMAT = 'dacs-node2-seller-policy-wallet-asked/v1';
const MANUAL = (config) => ({ ...config, sellerApproval: { mode: 'manual' } });
// How far a test moves the host's monotonic clock to pass an ask's ten-minute deadline.
const PAST_ASK_LIFETIME_MS = 600_001;
// How long a test lets the host's poll (once a second) run before it checks that a late decision changed nothing.
const POLL_SETTLE_MS = 1_100;
// How far a test moves the host's wall clock to pass the wire journal's 300,000 ms attempt lease.
const WIRE_LEASE_LAPSE_MS = 300_001;

// What one ledger line records: a policy decision, a manual answer, a sign authorization, the wallet about to be asked for the
// signature (`asked`) or an attempt's outcome.
function ledgerStep(line) {
  if (line.format === SIGN_FORMAT) return 'sign';
  if (line.format === ASKED_FORMAT) return 'asked';
  if (line.format === ATTEMPT_FORMAT) return line.reason ? `${line.outcome}:${line.reason}` : line.outcome;
  if (line.approvalMode !== 'policy') return `manual:${line.decision}`;
  return line.decision === 'approved' ? 'confirmed' : `refused:${line.policyReason}`;
}
const requestOf = (line) => (line.requestBytes ? JSON.parse(line.requestBytes) : line.request);
// The ledger lines of `jobId`'s write of `artifactKind`, the outcome lines that name it by its hash included.
function writeLines(world, artifactKind, jobId) {
  if (!existsSync(join(world.dataDirectory, 'seller-approvals.jsonl'))) return [];
  const { lines } = world.ledger();
  const hashes = new Set(lines.filter((line) => requestOf(line)?.content?.artifactKind === artifactKind && requestOf(line).content.jobId === jobId).map((line) => line.approvalHash));
  return lines.filter((line) => hashes.has(line.approvalHash));
}
const addressOf = (tx) => tx?.content?.data?.[1]?.metadata?.logicalAddress;
const broadcastsAt = (world, logicalAddress) => world.node.broadcasts.filter((tx) => addressOf(tx) === logicalAddress);

// Waits for the running host's effect: checks every few milliseconds, and fails the test after WAIT_BOUND_MS.
const WAIT_STEP_MS = 25;
const WAIT_BOUND_MS = 30_000;
async function eventually(check, what) {
  for (let waited = 0; waited <= WAIT_BOUND_MS; waited += WAIT_STEP_MS) {
    const answer = await check();
    if (answer) return answer;
    await delay(WAIT_STEP_MS);
  }
  throw new Error(`TEST ${what} was not reached in ${WAIT_BOUND_MS} ms`);
}

// The world's operator, answering by hand: `next(known)` waits for a new pending ask and resolves its summary; `answer(summary,
// decision)` publishes that ask's decision; `approvingAll(work)` approves every ask until `work` settles.
function operatorOf(world) {
  const { pending, decisions } = approvalPaths(world.dataDirectory);
  const ids = () => (existsSync(pending) ? readdirSync(pending).map(approvalIdOfName).filter(Boolean) : []);
  const summaryOf = (approvalId) => parseAskSummary(readFileSync(join(pending, `${approvalId}.json`)));
  const answer = (summary, decision = 'approve', decidedAt = Date.now()) => publishFileExclusive(join(decisions, `${summary.approvalId}.json`),
    JSON.stringify(decisionRecord({ approvalId: summary.approvalId, approvalHash: summary.approvalHash, decision, decidedAt })));
  return {
    ids, answer,
    next: async (known = []) => summaryOf(await eventually(() => ids().find((id) => !known.includes(id)), 'a new pending ask')),
    gone: (approvalId) => eventually(() => !ids().includes(approvalId), 'the pending summary removed'),
    // Answers every new ask (not in `known`) until `work` settles, each first passed to `before(summary)`; resolves `work`'s
    // outcome `{ value }` or `{ error }` and the summaries answered.
    async approvingAll(work, before = () => {}, known = []) {
      let done = false;
      const outcome = work.then((value) => ({ value }), (error) => ({ error })).finally(() => { done = true; }), asked = [];
      for (;;) {
        const found = await eventually(() => done || ids().find((id) => !known.includes(id) && !asked.some((summary) => summary.approvalId === id)), 'an ask or the result');
        if (found === true) return { ...await outcome, asked };
        const summary = summaryOf(found);
        asked.push(summary);
        await before(summary);
        await answer(summary);
      }
    },
  };
}

// Calls `act()` once, synchronously, as the approval ledger's next append after `skip` more opens the file (each append opens
// the ledger 'a+'); with `fail` that append then fails with EIO.
function onceLedgerAppend(t, skip, act, { fail = false } = {}) {
  const { openSync } = fs;
  let left = skip;
  const restore = () => { if (fs.openSync === hooked) { fs.openSync = openSync; syncBuiltinESMExports(); } };
  const hooked = (path, flags, ...rest) => {
    if (flags === 'a+' && left-- === 0) {
      restore();
      act();
      if (fail) throw Object.assign(new Error('TEST ledger append failed'), { code: 'EIO' });
    }
    return openSync(path, flags, ...rest);
  };
  fs.openSync = hooked;
  syncBuiltinESMExports();
  t.after(restore);
}
// Makes the approval ledger's next append after `skip` more fail with EIO, once.
const failLedgerAppend = (t, skip) => onceLedgerAppend(t, skip, () => {}, { fail: true });

// Calls `act()` once, synchronously, as soon as this process has read the bytes of a file that holds `text`.
function onceRead(t, text, act) {
  const original = FileHandlePrototype.read;
  let armed = true;
  t.mock.method(FileHandlePrototype, 'read', async function read(buffer, ...rest) {
    const result = await original.call(this, buffer, ...rest);
    if (armed && Buffer.isBuffer(buffer) && buffer.includes(text)) { armed = false; act(); }
    return result;
  });
}

// Moves the host's monotonic clock (performance.now) `byMs` ahead until the returned function restores it.
function monotonicAhead(t, byMs) {
  const real = performance.now.bind(performance);
  const mocked = t.mock.method(performance, 'now', () => real() + byMs);
  return () => mocked.mock.restore();
}

test('a policy-held pre-payment write is approved, and in a second run declined, through the channel, with the linked ledger attempt and reservation, and one signature or none', async (t) => {
  const world = await purchaseWorld(t);
  world.manual.watch = false;
  const started = await world.start(), operator = operatorOf(world);
  for (const [decision, steps] of [['approve', ['refused:cancellation-unknown', 'manual:approved', 'sign', 'asked', 'confirmed', 'spent']],
    ['decline', ['refused:cancellation-unknown', 'manual:rejected', 'released:manual-declined']]]) {
    const { value: job } = await operator.approvingAll(started.buyer.agree(started.buyer.newJobId()));
    const signatures = world.signatures.length, observed = resolutions.length, known = operator.ids();
    const committing = started.buyer.commit(job.jobId);
    const ask = await operator.next(known);
    // The hold came from the host's own session and a fresh authoritative read that saw no payment.
    const reads = resolutions.slice(observed).filter((resolution) => resolution.jobId === job.jobId);
    assert.ok(reads.length > 0 && reads.every(({ observations }) => observations.every(({ query, reading }) => query.fresh === true && reading.disposition === 'absent')),
      `${decision}: a fresh absence was observed before the hold`);
    const [hold] = writeLines(world, 'FinalityCommitmentRecord', job.jobId);
    assert.deepEqual([ask.approvalHash, ask.attemptId, ask.artifactKind, ask.jobId], [hold.approvalHash, hold.attemptId, 'FinalityCommitmentRecord', job.jobId],
      `${decision}: the pending ask names the held attempt`);
    await operator.answer(ask, decision);
    const answer = await committing;
    const lines = writeLines(world, 'FinalityCommitmentRecord', job.jobId);
    assert.deepEqual(lines.map(ledgerStep), steps, decision);
    assert.ok(lines.every((line) => line.format === ASKED_FORMAT || line.attemptId === hold.attemptId), `${decision}: every line but the wallet-asked one names the held attempt`);
    if (decision === 'approve') {
      assert.equal(answer.body.status, 'committed');
      const [, , sign, asked, confirmed, spent] = lines;
      assert.deepEqual([asked.reservationId, confirmed.reservationId, spent.reservationId], [sign.reservationId, sign.reservationId, sign.reservationId],
        'the wallet-asked line, the confirmation and the completion name the reservation');
    } else assert.equal(answer.status, 503, 'a declined commitment is not committed');
    assert.equal(world.signatures.length - signatures, decision === 'approve' ? 1 : 0, `${decision}: one signature or none`);
    assert.equal(broadcastsAt(world, finalityCommitmentAddress(job.jobId)).length, decision === 'approve' ? 1 : 0);
    await operator.gone(ask.approvalId);
  }
});

test('start accepts full manual mode using a finalizable `publishedWorld`/`purchaseWorld` key, composes both approver and wallet in manual mode, and an ahead answer leads to exactly one bounded-pass signature', async (t) => {
  const world = await purchaseWorld(t, { config: MANUAL });
  world.manual.watch = false;
  const started = await world.start(), operator = operatorOf(world);
  const { args: [walletOptions] } = walletSessionCalls().find((call) => call.result === started.walletSession);
  assert.equal(walletOptions.approvalMode, 'manual', 'the wallet is composed in manual mode');
  assert.equal(approverCalls().at(-1).args[0].config.sellerApproval.mode, 'manual', 'and so are the approvers');
  assert.equal(started.host.phase(), 'running');
  // A context admission writes the buyer's and the seller's Vet records; each is asked, then signed once in its own pass.
  const jobId = started.buyer.newJobId();
  let answered = 0;
  const { error, asked } = await operator.approvingAll(started.buyer.admit(jobId), (summary) => {
    assert.deepEqual([summary.artifactKind, summary.jobId, summary.attemptId], ['CompositeVerificationRecord', jobId, null], 'a manual ask names its write and no held attempt');
    assert.equal(world.signatures.length, answered, 'nothing is signed while the operator decides');
    answered += 1;
  });
  assert.equal(error, undefined, 'the admission completes');
  assert.ok(asked.length > 0);
  assert.equal(world.signatures.length, asked.length, 'exactly one signature for each answered ask');
  assert.equal(broadcastsAt(world, compositeVerificationAddress(jobId, world.signer.claim)).length, 1, 'the seller Vet record sent once');
  await started.close();
});

test('in full manual mode the host approves a job write through the ahead channel before its bounded pass; stop and a failed manual-ledger append sign nothing; a changed confirmed transaction is refused before dispatch with no second signature', async (t) => {
  // A failed or refused write leaves the host not ready until its sweep, so each case after the first runs on its own host.
  let world, started, operator;
  const manualHost = async () => {
    world = await purchaseWorld(t, { config: MANUAL });
    world.manual.watch = false;
    started = await world.start();
    operator = operatorOf(world);
  };
  const manualLines = () => (existsSync(join(world.dataDirectory, 'seller-approvals.jsonl')) ? world.ledger().lines.filter((line) => line.approvalMode === 'manual') : []);
  const jobBroadcasts = (jobId) => world.node.broadcasts.filter((tx) => tx.content?.data?.[1]?.metadata?.artifactBinding?.jobId === jobId);

  // Approved through the channel: each answered write signed and sent once.
  await manualHost();
  const approved = started.buyer.newJobId(), first = await operator.approvingAll(started.buyer.admit(approved));
  assert.equal(first.error, undefined);
  assert.deepEqual([world.signatures.length, jobBroadcasts(approved).length], [first.asked.length, first.asked.length], 'each approved write is signed and sent once');

  // A stop while the operator decides: the ask ends undecided, its pending summary goes and nothing is signed.
  const stopped = started.buyer.newJobId(), stopKnown = operator.ids(), signedBeforeStop = world.signatures.length;
  const stoppedAdmit = started.buyer.admit(stopped).then(() => 'admitted', () => 'refused');
  const stopAsk = await operator.next(stopKnown);
  started.host.drain().catch(() => {});
  assert.equal(await stoppedAdmit, 'refused');
  await operator.gone(stopAsk.approvalId);
  assert.equal(world.signatures.length, signedBeforeStop, 'the stop signed nothing');
  await started.close();
  await manualHost();

  // The first answer's own ledger append fails: that answer leaves no durable line and no signature.
  let armed = false;
  const linesBefore = manualLines().length, signedBefore = world.signatures.length;
  const failed = await operator.approvingAll(started.buyer.admit(started.buyer.newJobId()), () => { if (!armed) { armed = true; failLedgerAppend(t, 0); } });
  assert.equal(manualLines().length - linesBefore, failed.asked.length - 1, 'the failed answer has no line');
  assert.equal(world.signatures.length - signedBefore, failed.asked.length - 1, 'and no signature');
  await started.close();

  // The node confirms other bytes than the ones signed: refused before dispatch, with no second signature.
  await manualHost();
  const changed = started.buyer.newJobId(), signedBeforeChange = world.signatures.length;
  let changedConfirms = 0;
  world.node.reply = (row) => {
    const call = row.body?.params?.[0];
    if (call?.extra !== 'confirmTx' || call.data?.content?.data?.[1]?.metadata?.artifactBinding?.jobId !== changed) return undefined;
    changedConfirms += 1;
    const transaction = structuredClone(call.data);
    transaction.content.timestamp += 1;
    return new Response(JSON.stringify({ result: 200, response: { data: { valid: true, reference_block: 1, message: 'TEST-valid', gas_operation: null, transaction },
      signature: { type: 'ed25519', data: `0x${'5'.repeat(128)}` }, rpc_public_key: { type: 'ed25519', data: `0x${'6'.repeat(64)}` } } }), { headers: { 'content-type': 'application/json' } });
  };
  const refusedChange = await operator.approvingAll(started.buyer.admit(changed));
  world.node.reply = null;
  assert.ok(changedConfirms > 0, `the changed confirmation was given (${refusedChange.asked.length} asks; ${refusedChange.error?.message})`);
  assert.equal(world.signatures.length - signedBeforeChange, refusedChange.asked.length, 'each approved write signed once, never twice');
  assert.equal(jobBroadcasts(changed).length, 0, 'and never broadcast');
  // The refusal leaves no retained confirmation, no issued intent and no send record for those bytes: the anchor's row for the write
  // is an unsigned intent with no hash, no signed transaction and no issue time.
  const artifacts = new Database(join(world.dataDirectory, 'seller-artifacts.sqlite'), { readonly: true });
  const changedRows = artifacts.prepare('SELECT value FROM records').all().map(({ value }) => JSON.parse(value)).filter((row) => JSON.stringify(row).includes(changed));
  artifacts.close();
  assert.ok(changedRows.length > 0, 'the changed write is recorded');
  for (const row of changedRows) {
    assert.equal(row.stage, 'unsigned', 'its row is an unsigned intent, never issued');
    assert.deepEqual(['hash', 'issuedAt', 'signedTransaction', 'confirmation'].filter((key) => key in row), [], 'with no hash, issue time, signed transaction or confirmation');
  }
  await started.close();
});

test('an unanswered non-Listing ask that expires ends undecided through OPERATOR_CLOSING, with no rejected evidence line, no user_rejected result and a held attempt released as manual-undecided; a later explicit request re-asks the same retained artifact through the real wallet and anchor, without a reaskDenied override, under a fresh approvalId that a fresh decision approves, and the old decision file neither authorizes nor blocks it', async (t) => {
  const world = await purchaseWorld(t);
  world.manual.watch = false;
  const started = await world.start(), operator = operatorOf(world);
  const { value: job } = await operator.approvingAll(started.buyer.agree(started.buyer.newJobId()));
  const signatures = world.signatures.length, committing = started.buyer.commit(job.jobId);
  const first = await operator.next();
  const restore = monotonicAhead(t, PAST_ASK_LIFETIME_MS);
  await operator.gone(first.approvalId);
  restore();
  const expired = await committing;
  assert.equal(expired.status, 503, 'the expired ask is not committed');
  assert.doesNotMatch(JSON.stringify(expired.body), /user_rejected/, 'and is not a rejection');
  const lines = writeLines(world, 'FinalityCommitmentRecord', job.jobId);
  assert.deepEqual(lines.map(ledgerStep), ['refused:cancellation-unknown', 'released:manual-undecided'], 'no rejected evidence line; the attempt ended undecided');
  // The anchor kept the intent askable: an undecided ending is no denial, and nothing was signed for it.
  const retained = await started.walletSession.artifactAnchor.readRetained({ logicalAddress: finalityCommitmentAddress(job.jobId), artifactKind: 'FinalityCommitmentRecord' });
  assert.equal(retained.status, 'absent', JSON.stringify(retained));
  assert.match(retained.reason, /publishing it asks again/, 'the intent ended undecided, never denied');
  assert.equal(world.signatures.length - signatures, 0, 'nothing was signed');
  assert.equal(broadcastsAt(world, finalityCommitmentAddress(job.jobId)).length, 0);
  // The expired ask's own decision, published late, grants nothing: no pending ask returns and nothing is signed or sent.
  await operator.answer(first);
  await delay(2 * POLL_SETTLE_MS);
  assert.deepEqual(operator.ids(), [], 'a late decision opens no ask');
  assert.equal(world.signatures.length - signatures, 0, 'a late decision signs nothing');
  assert.equal(broadcastsAt(world, finalityCommitmentAddress(job.jobId)).length, 0);
  // A later explicit request asks again, with no override of a denial: the old decision file is still in the decisions directory.
  const lateFile = join(approvalPaths(world.dataDirectory).decisions, `${first.approvalId}.json`);
  assert.ok(existsSync(lateFile), 'the old decision file is still there');
  // The host's wire journal holds the earlier attempt's operation until its lease (300 s) lapses on the host's wall clock.
  world.wall.offsetMs = WIRE_LEASE_LAPSE_MS;
  const again = await operator.approvingAll(started.buyer.commit(job.jobId), (summary) => {
    assert.notEqual(summary.approvalId, first.approvalId, 'the new ask has a fresh approvalId');
    assert.equal(world.signatures.length - signatures, 0, 'the old decision signed nothing before the fresh answer');
  });
  assert.equal(again.error, undefined, JSON.stringify(again.error));
  assert.equal(again.asked.length, 1, `one fresh ask ${JSON.stringify(again.value)}`);
  assert.equal(again.value.body.status, 'committed', 'the fresh decision approves the same retained artifact');
  assert.equal(world.signatures.length - signatures, 1, 'signed once');
  assert.equal(broadcastsAt(world, finalityCommitmentAddress(job.jobId)).length, 1, 'and sent once');
});

test('an ahead job ask may wait up to the channel\'s ten-minute monotonic deadline without taking `approvalQueueKey` or a connection fence; a commit whose ask expires answers 503 with no approval or signature; a second job write reaches its own preparation/policy check without waiting behind the first ask (a nonce conflict may refuse promptly); the increase in signatures matches the number of broadcasts for the second job', async (t) => {
  const world = await purchaseWorld(t);
  world.manual.watch = false;
  const started = await world.start(), operator = operatorOf(world);
  const { value: job } = await operator.approvingAll(started.buyer.agree(started.buyer.newJobId()));
  const signatures = world.signatures.length, committing = started.buyer.commit(job.jobId).then((answer) => answer.status);
  const first = await operator.next();
  // With the host's monotonic clock past a ten-second pass window, another job's write reaches its own policy check and asks
  // while the first ask is open, and the poll that answers it leaves the first ask open.
  const restoreShort = monotonicAhead(t, 10_001);
  const other = started.buyer.newJobId(), admitted = await operator.approvingAll(started.buyer.admit(other), () => {}, [first.approvalId]);
  restoreShort();
  assert.equal(admitted.error, undefined, 'the second job was admitted');
  assert.ok(admitted.asked.length > 0 && admitted.asked.every((ask) => ask.jobId === other), 'the second job\'s write was asked, not queued behind the first ask');
  assert.ok(operator.ids().includes(first.approvalId), 'the first ask outlives a pass window');
  const otherWrites = world.node.broadcasts.filter((tx) => tx.content?.data?.[1]?.metadata?.artifactBinding?.jobId === other).length;
  assert.ok(otherWrites > 0, 'the second job\'s writes were sent');
  assert.equal(world.signatures.length - signatures, otherWrites, 'the increase in signatures matches the number of broadcasts for the second job, with the first ask still open');
  const signedWithFirstOpen = world.signatures.length;
  // The first ask expires by the monotonic clock: no approval and no signature.
  const restore = monotonicAhead(t, PAST_ASK_LIFETIME_MS);
  await operator.gone(first.approvalId);
  restore();
  assert.equal(await committing, 503);
  assert.equal(writeLines(world, 'FinalityCommitmentRecord', job.jobId).filter((line) => ledgerStep(line) === 'manual:approved' || line.format === SIGN_FORMAT).length, 0,
    'no approval line and no sign authorization');
  assert.equal(world.signatures.length, signedWithFirstOpen, 'the expired ask signed nothing');
});

test('a payment-evidence ask made ahead of its pass through the kit pass and the real adapter ends undecided when its ahead call is cancelled or its authorization ends: pending is removed and a late decision grants nothing; cancellation before prepare settles returns signer_reservation_uncertain and blocks same-byte retry until restart recovery; settled OPERATOR_CLOSING returns public operator_closing, retires the unsigned reservation and leaves no journal terminal row, so an explicit same-byte retry receives a fresh approvalId; neither case signs', async (t) => {
  const signatures = await spyTransactionSignatures(t.mock), operator = await channelWorld(t), approve = operator.composed('manual');
  const world = await sellerWalletWorld(t, { directory: operator.dataDirectory, options: { approve, approvalMode: 'manual' } });
  const pass = () => createPaymentEvidencePass({ runCreate: () => assert.fail('TEST no pass runs'), adapter: world.wallet.paymentEvidenceAdapter });
  const input = evidenceInput(world), asked = [];
  const askAhead = (options) => {
    const answer = watched(pass().approveAhead(input, options));
    return operator.nextAsk(asked).then((approvalId) => { asked.push(approvalId); return { answer, approvalId, approvalHash: operator.summary(approvalId).approvalHash }; });
  };

  // Cancelled while the operator decides: the adapter keeps the reservation it cannot prove unprepared.
  const cancel = new AbortController(), cancelled = await askAhead({ signal: cancel.signal, authorize: () => true });
  assert.deepEqual([operator.seen.at(-1).operation.operationClass, operator.seen.at(-1).operation.operationId], ['payment-evidence', null], 'the ask carries its ahead call\'s view');
  cancel.abort(new Error('TEST the caller cancelled'));
  await cancelled.answer.done;
  assert.equal(cancelled.answer.error?.code, 'signer_reservation_uncertain');
  await operator.tick();
  await until(() => operator.pendingIds().length === 0, 'the cancelled ask\'s pending summary removed');
  await operator.decide(cancelled.approvalId, cancelled.approvalHash);
  await operator.tick();
  await assert.rejects(pass().approveAhead(input, { signal: new AbortController().signal, authorize: () => true }), { code: 'signer_reservation_uncertain' },
    'the same bytes are refused before any ask');
  assert.deepEqual(operator.pendingIds(), [], 'and nothing was asked');

  // Restart recovery retires the reservation; the same bytes are asked afresh, and an authorization that ends closes the ask.
  await world.restart();
  let current = true;
  const ended = await askAhead({ signal: new AbortController().signal, authorize: () => current });
  assert.notEqual(ended.approvalId, cancelled.approvalId, 'a fresh approvalId after restart recovery');
  current = false;
  await operator.tick();
  await ended.answer.done;
  assert.equal(ended.answer.error?.code, 'operator_closing', `the public code of a settled undecided ending: ${ended.answer.error?.message}`);
  assert.equal(ended.answer.error.cause?.code, OPERATOR_CLOSING, 'with the closing error as its cause');
  await until(() => operator.pendingIds().length === 0, 'the ended ask\'s pending summary removed');
  assert.deepEqual(operator.ledgerLines().filter((line) => line.approvalMode === 'manual' && line.decision !== 'approved'), [], 'the undecided ending left no refusal line');

  // Through the payment-evidence wallet journal the same settled ending leaves no row of any kind: nothing was signed or kept.
  const chain = journalOverPass(world), journalFile = join(world.directory, PAYMENT_EVIDENCE_JOURNAL);
  // Every table but the journal's own identity row.
  const journalRows = () => {
    const db = new Database(journalFile, { readonly: true });
    try { return db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name <> 'journal_meta'").all().map(({ name }) => [name, db.prepare(`SELECT COUNT(*) AS n FROM "${name}"`).get().n]).filter(([, n]) => n > 0); } finally { db.close(); }
  };
  let journalCurrent = true;
  const journaled = watched(chain.journal.ensureEvidence({ ...input, expectedJournalId: chain.journal.journalId, authorize: () => journalCurrent }));
  asked.push(await operator.nextAsk(asked));
  journalCurrent = false;
  await operator.tick();
  await journaled.done;
  assert.ok(journaled.error, 'the journal refuses the undecided ending');
  assert.match(`${journaled.error.code} ${journaled.error.cause?.code}`, /operator_closing/i, `the journal's undecided ending: ${journaled.error.code} ${journaled.error.message}`);
  assert.deepEqual(journalRows(), [], 'no journal row, terminal or otherwise, for the undecided ending');
  assert.equal(signatures.length, 0, 'and nothing was signed');
  await until(() => operator.pendingIds().length === 0, 'the journaled ask\'s pending summary removed');

  // The unsigned reservation was retired: the same bytes, asked again, get a fresh approvalId and can proceed.
  const retried = await askAhead({ signal: new AbortController().signal, authorize: () => true });
  await operator.decide(retried.approvalId, retried.approvalHash);
  await operator.tick();
  await retried.answer.done;
  assert.ok(retried.answer.value?.approval, `the retry is approved: ${retried.answer.error?.message}`);
  await retried.answer.value.approval.release();
  // An explicit decline is still a refusal.
  const declined = await askAhead({ signal: new AbortController().signal, authorize: () => true });
  await operator.decide(declined.approvalId, declined.approvalHash, 'decline');
  await operator.tick();
  await declined.answer.done;
  assert.equal(declined.answer.error?.code, 'user_rejected');
  assert.equal(signatures.length, 0, 'neither case signs');
});

test('the person sees the exact request, its hash and the line about the block height', async (t) => {
  const dataDirectory = privateDirectory(t), approvers = await manualSellerApprovers(dataDirectory), operator = operatorOf({ dataDirectory });
  t.after(() => approvers.stop());
  const world = await sellerWalletWorld(t, { directory: dataDirectory, options: { approve: approvers.approve, approvalMode: 'manual' } });
  approvers.bindSourceBinding(world.wallet.sourceCapability.transportBinding);
  const pass = createPaymentEvidencePass({ runCreate: () => assert.fail('TEST no pass runs'), adapter: world.wallet.paymentEvidenceAdapter });
  const asking = pass.approveAhead(evidenceInput(world), { signal: new AbortController().signal, authorize: () => true });
  const evidence = await operator.approvingAll(asking);
  assert.equal(evidence.error, undefined, `the evidence is approved: ${evidence.error?.message}`);
  const { approval } = evidence.value, [shown] = evidence.asked, asked = [shown.approvalId];
  assert.deepEqual([evidence.asked.length, shown.notice], [1, HEIGHT_NOTICE]);
  assert.deepEqual([shown.approvalHash, shown.approvalHash], [approval.approvalHash, sha256Hex(approval.requestText)], 'the summary has the hash of the exact request');
  assert.equal(approval.requestText.includes(HEIGHT_NOTICE), false, 'which does not hold the line');
  assert.deepEqual(await approval.release(), { released: true });
  for (const request of requestsWithoutNotice(requestFor)) {
    const answered = await operator.approvingAll(runAheadOperation({ operationId: 'TEST-operation', operationClass: 'job-create', currentAuthorization: () => true }, () => approvers.approve(request)), () => {}, asked);
    asked.push(...answered.asked.map((summary) => summary.approvalId));
    assert.equal(answered.value, true);
    assert.deepEqual(answered.asked.map((summary) => [summary.artifactKind, summary.approvalHash, summary.notice]), [[request.content.artifactKind, sha256Hex(JSON.stringify(request)), null]]);
  }
});

// The policy's hold of a seller Vet record asked before the seller holds an Agreement, and how its attempt ended.
const VET_HOLD = 'refused:seller-record-missing';
const ABORTED = Object.freeze({ code: 'aborted' });
// The answer for a job whose Vet write the ledger names as approved: the approval keeps the row open, although nothing was signed.
const COMPENSATING = Object.freeze({ code: 'compensating' });

// A started policy host whose first job's pre-payment Vet write is asked of the operator. Resolves `{ world, started, operator,
// jobId, ask, admitted }`: `admitted` resolves null, or the error refusing the job's admission.
async function askedVetWrite(t) {
  const world = await purchaseWorld(t);
  world.manual.watch = false;
  const started = await world.start(), operator = operatorOf(world), jobId = started.buyer.newJobId();
  const admitted = started.buyer.admit(jobId).then(() => null, (error) => error);
  return { world, started, operator, jobId, ask: await operator.next(), admitted };
}
// Asserts that the job's admission was refused and that nothing was signed or sent for its seller Vet record.
async function refusedUnsigned({ world, admitted, jobId }, label) {
  assert.match((await admitted)?.message ?? '', /context request was refused: 503/, `${label}: the admission is refused`);
  assert.deepEqual([world.signatures.length, broadcastsAt(world, compositeVerificationAddress(jobId, world.signer.claim)).length], [0, 0], `${label}: nothing is signed or sent`);
}

test('the operator abort of a job whose pre-payment Vet write is asked compensates its admission on the live host: the ask ends undecided, its pending file is removed, a later decision grants nothing and nothing is signed', async (t) => {
  const asked = await askedVetWrite(t), { world, started, operator, jobId, ask } = asked;
  assert.deepEqual(await started.abortJob(jobId), ABORTED, 'the admission is fenced at once and ends on the proof that nothing was signed for it');
  await operator.gone(ask.approvalId);
  await operator.answer(ask);
  await refusedUnsigned(asked, 'after the abort');
  assert.deepEqual(world.ledger().lines.map(ledgerStep), [VET_HOLD, 'released:manual-undecided'], 'the late decision recorded no answer');
  assert.deepEqual(await started.abortJob(jobId), ABORTED, 'a repeated abort answers the same');
});

test('on the live host, the operator abort of a job after the host read the decision of its pre-payment Vet ask and before the synchronous acceptance closes the ask undecided, removes its pending file and signs nothing', async (t) => {
  const asked = await askedVetWrite(t), { world, started, operator, jobId, ask } = asked;
  let aborted = null;
  onceRead(t, ask.approvalId, () => { aborted = started.abortJob(jobId); });
  await operator.answer(ask);
  await refusedUnsigned(asked, 'an abort between the read and the acceptance');
  assert.deepEqual(await aborted, ABORTED);
  assert.deepEqual(world.ledger().lines.map(ledgerStep), [VET_HOLD, 'released:manual-undecided'], 'the read decision was never accepted');
  assert.deepEqual(operator.ids(), [], 'the pending file is removed');
});

function savedVetStages({ world, jobId }) {
  const address = compositeVerificationAddress(jobId, world.signer.claim);
  const db = new Database(join(world.dataDirectory, 'seller-artifacts.sqlite'), { readonly: true });
  try {
    return db.prepare('SELECT value FROM records').all().map(({ value }) => JSON.parse(value))
      .filter(row => row.input?.logicalAddress === address).map(row => [row.stage, row.error]);
  } finally { db.close(); }
}

test('an operator abort ends an unsigned order on the same host when the manual answer has no ledger entry', async (t) => {
  const asked = await askedVetWrite(t), { world, started, operator, jobId, ask } = asked;
  let aborted;
  onceLedgerAppend(t, 0, () => { aborted = started.abortJob(jobId); }, { fail: true });
  await operator.answer(ask);
  await refusedUnsigned(asked, 'an answer without a ledger entry');
  assert.deepEqual(savedVetStages(asked), [['unsigned', 'EIO']]);
  assert.deepEqual(await aborted, ABORTED);
  assert.deepEqual(world.ledger().lines.map(ledgerStep), [VET_HOLD, 'released:sign-authorization-failed']);
  assert.deepEqual(operator.ids(), []);
  assert.deepEqual(await started.abortJob(jobId), ABORTED);
});

test('an answered Vet ask with no saved approval allows the running host to abort the job', async (t) => {
  const asked = await askedVetWrite(t), { world, started, operator, jobId, ask } = asked;
  failLedgerAppend(t, 0);
  await operator.answer(ask);
  await refusedUnsigned(asked, 'the manual answer has no ledger line');
  assert.deepEqual(savedVetStages(asked), [['unsigned', 'EIO']]);
  await operator.gone(ask.approvalId);
  assert.deepEqual(world.ledger().lines.map(ledgerStep), [VET_HOLD, 'released:sign-authorization-failed']);
  assert.deepEqual(await started.abortJob(jobId), ABORTED);
  assert.deepEqual(await started.abortJob(jobId), ABORTED);
});

test('on the live host, the operator abort of a job after the channel accepted the answer to its pre-payment Vet ask and before its write pass refuses the write: the answer is recorded, the attempt is released and nothing is signed', async (t) => {
  const asked = await askedVetWrite(t), { world, started, operator, jobId, ask } = asked;
  let aborted = null;
  // The manual approver's line for the accepted answer is the first append after the hold.
  onceLedgerAppend(t, 0, () => { aborted = started.abortJob(jobId); });
  await operator.answer(ask);
  await refusedUnsigned(asked, 'an abort after the acceptance');
  assert.deepEqual(await aborted, COMPENSATING);
  assert.deepEqual(world.ledger().lines.map(ledgerStep), [VET_HOLD, 'manual:approved', 'sign', 'released:wallet-released'],
    'the pass refused the compensated write before it signed, and released the attempt');
});

test('on the live host, the operator abort of a job after its sign authorization is recorded and before the write pass last checks that the job is current signs nothing and releases the attempt', async (t) => {
  const asked = await askedVetWrite(t), { world, started, operator, jobId, ask } = asked;
  let aborted = null;
  // The sign authorization is the second append after the hold: the abort lands once the answer is accepted and recorded, with
  // only the pass's own last synchronous check between it and the signature.
  onceLedgerAppend(t, 1, () => { aborted = started.abortJob(jobId); });
  await operator.answer(ask);
  await refusedUnsigned(asked, 'an abort just before the last check');
  assert.notEqual(aborted, null, 'the abort was requested at the sign authorization');
  assert.deepEqual(await aborted, COMPENSATING);
  assert.deepEqual(world.ledger().lines.map(ledgerStep), [VET_HOLD, 'manual:approved', 'sign', 'released:wallet-released'],
    'the pass refused the compensated write at its last check, before it signed, and released the attempt');
});

test('on the live host, the operator abort of a job during the pause after a failed sign authorization of its pre-payment Vet write ends the approval undecided: no second ask or hold, no pending file and nothing signed', async (t) => {
  const asked = await askedVetWrite(t), { world, started, operator, jobId, ask } = asked;
  let aborted = null;
  // The sign authorization is the second append after the hold; it fails, and the abort lands before the retry's pause ends.
  onceLedgerAppend(t, 1, () => { aborted = started.abortJob(jobId); }, { fail: true });
  await operator.answer(ask);
  await refusedUnsigned(asked, 'an abort during the pause');
  assert.deepEqual(await aborted, COMPENSATING);
  assert.deepEqual(world.ledger().lines.map(ledgerStep), [VET_HOLD, 'manual:approved', 'released:sign-authorization-failed'], 'the retry asked nothing and held nothing');
  assert.deepEqual(operator.ids(), [], 'no pending file');
});

// The child rows: a job left mid-admission with its Vet write asked, and a job the host never admitted, whose name sorts first.
const HELD_JOB = '01J8N4YV7YVYQ4DB7M8T000001', UNKNOWN_JOB = '01J8N4YV7YVYQ4DB7M8T000000';
// A child row's bound: its three starts, requests and stops take seconds each.
const CHILD_TIMEOUT_MS = 180_000;
const abortFiles = (dataDirectory) => readdirSync(approvalPaths(dataDirectory).aborts).sort();
const publishAbort = (dataDirectory, jobId) => publishFileExclusive(abortPath(dataDirectory, `${jobId}.json`), JSON.stringify(abortRecord(jobId, Date.now())));
// The fixture node's signing and broadcast requests.
const signingRequests = (world) => world.https.requests.filter(({ message }) => ['confirmTx', 'broadcastTx'].includes(message));

test('a host killed while the operator is asked about a first Vet write leaves a question nobody can answer: the next start ends the job as unsigned and records nothing for the question', { timeout: CHILD_TIMEOUT_MS }, async (t) => {
  const world = await startChildWorld(t), dying = runStartChild(world);
  const buyer = await dying.buyer(), issued = await buyer.challenge(HELD_JOB);
  buyer.context(HELD_JOB, issued.body.sessionNonce).catch(() => {});
  await dying.recorded('manualAsk');
  const { pending, decisions } = approvalPaths(world.dataDirectory);
  const [name] = await eventually(() => { const names = readdirSync(pending).filter((file) => approvalIdOfName(file)); return names.length ? names : null; }, 'the question is published');
  const { approvalId, approvalHash } = parseAskSummary(readFileSync(join(pending, name)));
  // While that host lives it alone holds the seller state: a second start judges nothing.
  const second = runStartChild(world);
  assert.deepEqual({ ...await second.exited, stderr: second.stderr.text }, { code: 1, signal: null, stderr: '{"code":"seller_state_locked"}\n' });
  assert.deepEqual([world.ledger().lines.map(ledgerStep), second.recordsOf('operatorAbort')], [[VET_HOLD], []]);
  dying.signal('SIGKILL');
  assert.deepEqual(await dying.exited, { code: null, signal: 'SIGKILL' });
  assert.deepEqual(world.ledger().lines.map(ledgerStep), [VET_HOLD], 'the question is open');
  await publishAbort(world.dataDirectory, HELD_JOB);
  // The host that ends the job dies before it removes the request: the next start repeats that removal and nothing else.
  const ending = runStartChild(world, { failures: ['killAfterOperatorAbort'] });
  assert.deepEqual(await ending.recorded('operatorAbort'), { event: 'operatorAbort', jobId: HELD_JOB, code: 'aborted' });
  assert.deepEqual(await ending.exited, { code: null, signal: 'SIGKILL' });
  assert.deepEqual([abortFiles(world.dataDirectory), world.ledger().lines.map(ledgerStep)], [[`${HELD_JOB}.json`], [VET_HOLD]]);
  const next = runStartChild(world);
  assert.deepEqual(await next.recorded('operatorAbort'), { event: 'operatorAbort', jobId: HELD_JOB, code: 'aborted' });
  await next.host();
  assert.deepEqual([world.ledger().lines.map(ledgerStep), signingRequests(world), next.recordsOf('transactionSigned')], [[VET_HOLD], [], []]);
  assert.deepEqual(abortFiles(world.dataDirectory), []);
  next.signal('SIGTERM');
  assert.deepEqual(await next.exited, { code: 0, signal: null });
  // An answer to the old question that comes now asks no key, also after two more starts.
  for (const start of ['the first later start', 'the second later start']) {
    const later = runStartChild(world);
    await later.host();
    await publishFileExclusive(join(decisions, `${approvalId}.json`), JSON.stringify(decisionRecord({ approvalId, approvalHash, decision: 'approve', decidedAt: Date.now() })));
    const again = await (await later.buyer()).challenge(HELD_JOB);
    assert.notEqual(again.status, 200, start);
    later.signal('SIGTERM');
    assert.deepEqual(await later.exited, { code: 0, signal: null });
    assert.deepEqual([world.ledger().lines.map(ledgerStep), signingRequests(world), later.recordsOf('transactionSigned')], [[VET_HOLD], [], []], start);
  }
});

test('an abort request is delivered again in the awaited pre-listen pass after a restart and a raced continuation writes nothing; a compensating result keeps its file while the job stays fenced; a call that throws refuses startup as operator_abort_pending and keeps the file', { timeout: CHILD_TIMEOUT_MS }, async (t) => {
  // A host dies once its abort pass delivered the first request and before it removed that file. The other request names a job
  // whose admission is running, its seller Vet write approved by the operator and held just before the key is asked: its authorization
  // has no line that the key was asked, so the next start first ends it as never signed and then ends the job.
  const world = await startChildWorld(t), dying = runStartChild(world, { failures: ['killAfterOperatorAbort'], haltAt: 'signature' });
  const buyer = await dying.buyer(), issued = await buyer.challenge(HELD_JOB);
  assert.equal(issued.status, 200, issued.text);
  buyer.context(HELD_JOB, issued.body.sessionNonce).catch(() => {});
  await approveAsk(world, await dying.recorded('manualAsk'));
  await dying.recorded('halted');
  await publishAbort(world.dataDirectory, UNKNOWN_JOB);
  await publishAbort(world.dataDirectory, HELD_JOB);
  assert.deepEqual(await dying.recorded('operatorAbort'), { event: 'operatorAbort', jobId: UNKNOWN_JOB, code: 'unknown_job' });
  assert.deepEqual(await dying.exited, { code: null, signal: 'SIGKILL' });
  assert.deepEqual(abortFiles(world.dataDirectory), [`${HELD_JOB}.json`, `${UNKNOWN_JOB}.json`].sort(), 'the delivered request was not removed');

  // The next start delivers both again before it listens: both are final and removed, and the start goes on.
  // The buyer races the start, so it does not wait for /ready.
  const restarted = runStartChild(world), racing = await restarted.buyer({ ready: false });
  const challenge = await racing.challenge(HELD_JOB);
  const continuation = challenge.status === 200 ? (await racing.context(HELD_JOB, challenge.body.sessionNonce)).status : challenge.status;
  assert.notEqual(continuation, 200, 'the fenced job serves no challenge or continuation');
  const firstPass = restarted.records().filter(({ event }) => event === 'operatorAbort' || event === 'abortsInitial').slice(0, 3);
  assert.deepEqual(firstPass.map(({ event, jobId, code }) => [event, jobId ?? null, code]),
    [['operatorAbort', UNKNOWN_JOB, 'unknown_job'], ['operatorAbort', HELD_JOB, 'aborted'], ['abortsInitial', null, null]], 'the pass before listen delivered both');
  assert.deepEqual(world.ledger().lines.map(ledgerStep), [VET_HOLD, 'manual:approved', 'sign', 'released:never-signed'], 'the authorization ended before the key was asked');
  assert.deepEqual(abortFiles(world.dataDirectory), [], 'a final result removes its file');
  assert.deepEqual(signingRequests(world), [], 'no write proceeds');
  restarted.signal('SIGTERM');
  assert.deepEqual(await restarted.exited, { code: 0, signal: null });

  // An entry that throws on a request refuses the start before it listens; the server's registered stop ran, and it
  // closed, while the lock was still held.
  await publishAbort(world.dataDirectory, HELD_JOB);
  const refused = runStartChild(world, { failures: ['operatorAbortThrows'] });
  assert.deepEqual(await refused.exited, { code: 1, signal: null });
  assert.equal(refused.stderr.text.trim().split('\n').at(-1), '{"code":"operator_abort_pending"}');
  assert.doesNotMatch(refused.stdout.text, /listening:/);
  assert.deepEqual(refused.recordsOf('abortsInitial'), [{ event: 'abortsInitial', code: 'operator_abort_pending', cause: 'TEST the compensation entry failed' }]);
  assert.deepEqual(refused.records().filter(({ event }) => event === 'abortsStop' || event === 'abortsClosed').map(({ event, lockHeld }) => [event, lockHeld]),
    [['abortsStop', true], ['abortsClosed', true]]);
  assert.deepEqual(abortFiles(world.dataDirectory), [`${HELD_JOB}.json`], 'the undelivered request is kept');
  assert.equal(existsSync(join(world.dataDirectory, SELLER_STATE_LOCK_FILE)), false, 'then the lock was released');

  // A compensating row stays fenced, its request kept, until a later pass finds it final and removes the file.
  const context = await contextWireWorld(t), directory = privateDirectory(t), provider = deferred(), entry = createOperatorAbort(context.admission);
  context.behaviour.provider = () => provider.promise;
  context.behaviour.evidenceKind = 'signed';
  const admitting = context.post(await context.startContext());
  await until(() => context.rowOf()?.state === 'running', 'the running admission');
  requestAbort(directory, JOB);
  const server = abortServer(t, directory, entry);
  await until(() => context.rowOf().state === 'compensating', 'the fenced admission');
  provider.resolve();
  await server.served.initial;
  assert.equal((await admitting).status, 503, 'the fenced admission answers no context');
  assert.deepEqual([context.rowOf().state, existsSync(abortPath(directory, `${JOB}.json`))], ['compensating', true], 'the start goes on with the request kept');
  context.behaviour.evidenceKind = 'no-intent';
  await server.tick();
  assert.deepEqual([context.rowOf().state, existsSync(abortPath(directory, `${JOB}.json`))], ['aborted', false], 'a later pass removes it once final');
});

test('a job whose key was asked for its first Vet write and whose host died before the answer stays compensating at the next start, and its abort request, its line and its number stay', { timeout: CHILD_TIMEOUT_MS }, async (t) => {
  const world = await startChildWorld(t), dying = runStartChild(world, { haltAt: 'signature-lost' });
  const buyer = await dying.buyer(), issued = await buyer.challenge(HELD_JOB);
  buyer.context(HELD_JOB, issued.body.sessionNonce).catch(() => {});
  await approveAsk(world, await dying.recorded('manualAsk'));
  await dying.recorded('halted');
  dying.signal('SIGKILL');
  assert.deepEqual(await dying.exited, { code: null, signal: 'SIGKILL' });
  assert.equal(dying.recordsOf('transactionSigned').length, 1);
  await publishAbort(world.dataDirectory, HELD_JOB);
  for (const start of ['the next start', 'the start after it']) {
    const next = runStartChild(world);
    assert.deepEqual(await next.recorded('operatorAbort'), { event: 'operatorAbort', jobId: HELD_JOB, code: 'compensating' }, start);
    await next.host();
    assert.deepEqual(world.ledger().lines.map(ledgerStep), [VET_HOLD, 'manual:approved', 'sign', 'asked'], start);
    assert.deepEqual([abortFiles(world.dataDirectory), signingRequests(world), next.recordsOf('transactionSigned')], [[`${HELD_JOB}.json`], [], []], start);
    next.signal('SIGTERM');
    assert.deepEqual(await next.exited, { code: 0, signal: null });
  }
});
