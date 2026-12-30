// The operator's approval of a job's commitment CREATE is taken before its create pass, through the shipped job caller (the seller
// agent's commitOnSignature) over the production wallet-session port, the client's scripted node and the kit's real manual or
// policy approval ledger. A stop, a guard re-hold, a lost job hold or a taken nonce after the approval signs nothing; the policy
// logs each decision once, outside any pass; an open ask holds no lock, so another publication of the wallet is asked beside it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { privateDataDirectory, replayNode, spyTransactionSignatures, T0 } from './helpers/seller-node-wallet-world.mjs';
import { approvalLedgerLines, forkUntilKilled } from './helpers/seller-wallet-session-world.mjs';
import { jobCallerWorld } from './helpers/seller-job-caller-world.mjs';

// Imported after the world helpers, which install the client's purchase-admission hook first.
const { railAuthority } = await import('./helpers/effect-path-controls.mjs');
const { JOBS } = await import('./helpers/d5-policy-fixtures.mjs');
const { JOB } = await import('./helpers/protocol-fixture.mjs');
const { createDevnetDemoListingPublisher } = await import('../src/devnet-demo/listing.mjs');
const { fixtureListing } = await import('./fixtures/listings.mjs');
const guard = await import('../src/kit-operation-guard.mjs');

const SIGN_FORMAT = 'dacs-node2-seller-policy-sign-authorization/v1';
const CRASH_CHILD = new URL('./helpers/seller-approval-crash-child.mjs', import.meta.url);
const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const chainOf = (error) => { const links = []; for (let link = error; link instanceof Error && links.length < 16; link = link.cause) links.push(link); return links; };
// A settled commitment: its value, or its error with the codes and the messages of its cause chain.
const settled = (promise) => promise.then((value) => ({ value }),
  (error) => ({ error, codes: chainOf(error).map(({ code }) => code), text: chainOf(error).map(({ code, message }) => `${code}: ${message}`).join(' <- ') }));
const NOTHING = Object.freeze({ signatures: 0, confirmTx: 0, broadcastTx: 0 });
// The bound on a test that waits for a product step to reach a hook; a genuine hang fails with the test's name.
const JOB_CALLER_TEST_TIMEOUT_MS = 300_000;

const WAIT_POLL_MS = 5;

// Re-reads `check` on a short timer until it holds. There is no limit on the reads, so a loaded machine cannot decide the
// test; the test's own timeout aborts the wait.
async function waitUntil(check, signal) {
  while (!check()) {
    if (signal?.aborted) throw new Error('TEST-the-wait-was-aborted');
    await new Promise((resolve) => setTimeout(resolve, WAIT_POLL_MS));
  }
}

// The job caller with the transaction signatures counted; `effects()` counts signatures and execute stages, `intent()` reads the
// commitment's stored intent from the anchor journal.
async function jobWorld(t, options = {}) {
  const signatures = await spyTransactionSignatures(t.mock);
  const job = await jobCallerWorld(t, options);
  job.effects = () => ({ signatures: signatures.length, confirmTx: job.world.node.confirms.length, broadcastTx: job.world.node.broadcasts.length });
  job.intent = async () => (await job.session.artifactJournal.entries()).find(([key, row]) => key.startsWith('demo/artifact/') && row?.input?.artifactKind === 'FinalityCommitmentRecord')?.[1] ?? null;
  return job;
}
// The refusal of a commitment that signed nothing: the agent's commitment_failed, carrying `code` in its cause chain, with no
// signature, confirmation or broadcast.
function assertRefusedUnsigned(job, outcome, code, label) {
  assert.equal(outcome.error?.code, 'commitment_failed', `${label}: ${outcome.text ?? 'resolved'}`);
  assert.ok(outcome.text.includes(code), `${label}: the cause chain carries ${code}: ${outcome.text}`);
  assert.deepEqual([job.effects(), job.world.executeStages()], [NOTHING, 0], `${label}: nothing signed or sent`);
}
// A stop check that answers false to the create pass's final stop read of the sign phase, and runs `then` in a microtask right
// after, so only the pass's final synchronous check is left to see it. The final stop is found by its caller, not a call count.
function finalStopCut(stop, then) {
  stop.armed = true;
  return () => {
    if (stop.armed && new Error().stack.includes('finalStop')) { stop.armed = false; queueMicrotask(then); return false; }
    return stop.flag;
  };
}

test('a stop, kit operation guard re-hold or job re-hold after the approval refuses the commitment CREATE, also when it lands after the pass\'s last await and only the pass\'s final synchronous check is left, and nothing is signed or sent', async (t) => {
  t.after(() => guard.setKitOperationGuardForTest('testnet-tp1'));
  const stop = { flag: false, armed: false, check: null };
  const stopped = () => (stop.check ? stop.check() : stop.flag);
  const cuts = [
    ['a stop after the operator\'s yes', () => { stop.flag = true; }, 'seller_stopped'],
    ['guard off after the operator\'s yes', () => guard.setKitOperationGuardForTest('off'), 'kit_operation_guard_off'],
    ['a stop seen only by the final synchronous check', () => { stop.check = finalStopCut(stop, () => { stop.flag = true; }); }, 'write-fee-cap'],
    ['guard off seen only by the final synchronous check', () => { stop.check = finalStopCut(stop, () => guard.setKitOperationGuardForTest('off')); }, 'kit_operation_guard_off'],
    ['the job lock taken away after the final stop read', (job) => { stop.check = finalStopCut(stop, () => job.dropJobLock()); }, 'seller_state_fenced'],
  ];
  for (const [label, cut, code] of cuts) {
    Object.assign(stop, { flag: false, armed: false, check: null });
    guard.setKitOperationGuardForTest('testnet-tp1');
    let job = null;
    job = await jobWorld(t, { manualOperator: async () => { cut(job); return true; }, world: { stopped } });
    assertRefusedUnsigned(job, await settled(job.commit()), code, label);
  }
  // Cut 1 under policy: the stop lands while the policy decides; the approved reservation is settled released once.
  Object.assign(stop, { flag: false, armed: false, check: null });
  guard.setKitOperationGuardForTest('testnet-tp1');
  const job = await jobWorld(t, { world: { stopped } });
  job.hooks.purchaseRead = () => { stop.flag = true; };
  assertRefusedUnsigned(job, await settled(job.commit()), 'seller_stopped', 'a stop while the policy decides');
  const sign = job.ledgerLines().filter((line) => line.format === SIGN_FORMAT && line.reservationId && !line.outcome && !line.confirmation);
  assert.equal(sign.length, 1, 'one sign line');
  assert.deepEqual(job.ledgerLines().filter((line) => line.reservationId === sign[0].reservationId && line.outcome).map(({ outcome }) => outcome), ['released']);
});

test('a policy approval logs the exact request bytes and their hash once per decision while no effect pass is open, and the create pass adds no second decision line', async (t) => {
  const job = await jobWorld(t);
  const probes = [];
  job.hooks.purchaseRead = async () => {
    if (probes.length > 0) return;
    const { transport } = job.session;
    probes.push(await transport.withWalletNonceLock({ owner: job.session.address, network: transport.pins.network, chainIdentity: transport.pins.chainIdentity }, () => true));
    const lease = await Promise.race([job.session.acquireConnectionFence(), new Promise((resolve) => setImmediate(() => resolve(null)))]);
    probes.push(lease !== null);
    lease?.release();
  };
  await settled(job.commit());
  assert.deepEqual(probes, [true, true], 'at the decision\'s purchase read the nonce lane ran its work and the fence was granted at once');
  assert.deepEqual(job.effects(), { signatures: 1, confirmTx: 1, broadcastTx: 1 }, 'the commitment is signed, confirmed and broadcast once');
  const lines = job.ledgerLines(), decisions = lines.filter((line) => line.format === SIGN_FORMAT && typeof line.requestBytes === 'string');
  assert.equal(decisions.length, 1, 'one sign line for the commitment');
  const [line] = decisions, request = JSON.parse(line.requestBytes), broadcast = job.world.node.broadcasts[0];
  assert.equal(line.approvalHash, sha256(line.requestBytes), 'the hash is of those exact bytes');
  const sent = JSON.stringify(broadcast);
  for (const field of ['nonce', 'timestamp']) assert.ok(sent.includes(`"${field}":${JSON.stringify(request.params?.[0]?.transaction?.content?.[field] ?? request.content?.[field])}`), `the broadcast carries the approved ${field}`);
  assert.deepEqual(lines.filter((entry) => entry.reservationId === line.reservationId && entry.confirmation !== undefined).length, 1, 'one confirmation line links the reservation');
  assert.deepEqual(lines.filter((entry) => entry.reservationId === line.reservationId && entry.outcome).map(({ outcome }) => outcome), ['spent']);

  const refused = await jobWorld(t, { limits: { maxWriteTotalOs: '1' } });
  const outcome = await settled(refused.commit());
  assertRefusedUnsigned(refused, outcome, 'user_rejected', 'a policy refusal');
  const refusals = refused.ledgerLines().filter((entry) => typeof entry.requestBytes === 'string');
  assert.equal(refusals.length, 1, 'one refusal line');
  assert.equal(refusals[0].approvalHash, sha256(refusals[0].requestBytes));
  assert.equal(refusals[0].policyReason, 'write-fee-cap');
});

test('a job hold lost or a seller wallet nonce taken while the operator decides refuses the commitment CREATE with its existing code, and nothing is signed', async (t) => {
  const lost = await jobWorld(t);
  lost.hooks.purchaseRead = () => lost.dropJobLock();
  const outcome = await settled(lost.commit());
  assertRefusedUnsigned(lost, outcome, 'not-authorized', 'the job hold lost while the policy decides');
  assert.deepEqual([(await lost.intent())?.stage, (await lost.intent())?.error], ['unsigned', 'not-authorized']);

  const lane = await jobWorld(t);
  lane.hooks.purchaseRead = async () => {
    const { transport } = lane.session;
    lane.hooks.purchaseRead = null;
    await transport.withWalletNonceLock({ owner: lane.session.address, network: transport.pins.network, chainIdentity: transport.pins.chainIdentity }, () => { lane.world.node.nonce += 1; });
  };
  assertRefusedUnsigned(lane, await settled(lane.commit()), 'indeterminate: source wallet nonce lane changed during CREATE reservation', 'another write took the nonce while the policy decided');
  assert.deepEqual([(await lane.intent())?.stage, (await lane.intent())?.error], ['unsigned', 'nonce-lane-changed']);
  const sign = lane.ledgerLines().find((line) => line.format === SIGN_FORMAT && line.reservationId && !line.outcome && !line.confirmation);
  assert.deepEqual(lane.ledgerLines().filter((line) => line.reservationId === sign.reservationId && line.outcome).map(({ outcome }) => outcome), ['released']);
});

test('payment evidence taking the released nonce lane during an anchor policy decision is contention, never an operator denial or a second charge', { timeout: JOB_CALLER_TEST_TIMEOUT_MS }, async (t) => {
  let writing = null, endParking = null;
  const parked = new Promise((end) => { endParking = end; });
  // Hooks run in the order they are registered: every exit releases the held confirmation before the world's own cleanup.
  t.after(() => endParking());
  const job = await jobWorld(t);
  const evidence = job.paidEvidence(JOBS[1]), journal = job.session.paymentEvidence;
  const openSignLines = () => job.ledgerLines().filter((line) => line.format === SIGN_FORMAT && line.reservationId && !line.outcome && !line.confirmation);
  // The policy serializes its decisions, so the paid job's evidence is approved ahead on the commitment's nonce before the
  // commitment's decision begins: the node's answer to the commitment's request capture is held while the evidence, through the
  // session's own journal, takes its sign line. The evidence's node confirmation is then held until the commitment has answered,
  // so its sign line stays open meanwhile.
  job.world.node.reply = async (row) => {
    const call = row.body?.params[0], name = call?.message || call?.extra;
    if (name === 'getNetworkParameters' && writing === null) {
      writing = settled(journal.ensureEvidence({ ...evidence, expectedJournalId: journal.journalId, authorize: () => true }));
      await waitUntil(() => openSignLines().length > 0, t.signal);
    } else if (name === 'confirmTx') await parked;
    return undefined;
  };
  const outcome = await settled(job.commit());
  assert.equal(outcome.error?.code, 'commitment_failed', outcome.text ?? 'resolved');
  assert.ok(outcome.text.includes('sign-authorization-open'), `the cause chain carries sign-authorization-open: ${outcome.text}`);
  assert.deepEqual([(await job.intent())?.stage, (await job.intent())?.error], ['unsigned', 'sign-authorization-open'], 'askable, never an operator denial');
  const during = job.ledgerLines();
  assert.deepEqual(during.filter((line) => line.decision === 'rejected').map(({ policyReason, requestBytes }) => [policyReason, JSON.parse(requestBytes).content.jobId]), [['sign-authorization-open', JOB]],
    'the policy logged its own refusal of the commitment, not an operator decision');
  assert.deepEqual(openSignLines().map(({ retained, requestBytes }) => [retained, JSON.parse(requestBytes).content.jobId]), [[true, JOBS[1]]], 'only the payment evidence holds a sign line');

  // The payment evidence then finishes its own CREATE: the one signature, confirmation and broadcast of the test, never a second charge.
  endParking();
  const written = await writing;
  assert.equal(written.error, undefined, written.text);
  assert.deepEqual(job.effects(), { signatures: 1, confirmTx: 1, broadcastTx: 1 }, 'one CREATE is signed, confirmed and broadcast');
  assert.ok(JSON.stringify(job.world.node.broadcasts[0]).includes(JOBS[1]), 'it is the payment evidence\'s CREATE, not the commitment\'s');
  const lines = job.ledgerLines(), reservations = lines.filter((line) => line.format === SIGN_FORMAT && line.reservationId);
  assert.equal(reservations.length, 1, 'one sign line in all');
  assert.equal(lines.filter((line) => line.reservationId === reservations[0].reservationId && line.confirmation !== undefined).length, 1, 'one confirmation line links its reservation');
});

test('a second publication of the same seller wallet is not held back by the first one\'s open operator ask: it stores its own intent and asks its own operator, and nothing is signed until an operator says yes', async (t) => {
  const answers = [];
  const asks = [];
  const asked = [0, 1].map((index) => new Promise((resolve) => { asks[index] = resolve; }));
  const job = await jobWorld(t, { manualOperator: () => {
    const open = new Promise((resolve) => answers.push(resolve));
    asks[answers.length - 1]?.();
    return open;
  } });
  const publish = createDevnetDemoListingPublisher({ anchor: job.world.port.artifactAnchor, sign: (bytes) => job.world.signer.signBytes(bytes),
    scanOwnListings: async () => ({ status: 'ok', anchors: [] }), loadRailResolution: railAuthority, runCreate: job.world.port.runCreate });
  const draft = fixtureListing(job.world.signer, { now: T0 });
  delete draft.signature;
  // An operator ask, or the test's failure when the publication ends without asking.
  const askedBefore = (ask, publication) => Promise.race([ask, publication.then(({ text }) => assert.fail(`ended before its operator was asked: ${text ?? 'resolved'}`))]);
  const first = settled(publish(draft));
  // Learning the exact request takes the wallet for a moment, and a second publication then is refused as busy. So the second
  // starts once the first one's ask is open.
  await askedBefore(asked[0], first);
  const second = settled(job.commit());
  await askedBefore(asked[1], second);
  assert.deepEqual([answers.length, job.effects(), job.ledgerLines().length], [2, NOTHING, 0], 'both asked, with nothing signed, sent or logged');
  assert.notEqual(await job.intent(), null, 'the second stored its intent while the first was asked');
  for (const answer of answers) answer(false);
  assert.ok((await first).error !== undefined && (await second).error !== undefined, 'the operator refused both');
  assert.deepEqual(job.effects(), NOTHING, 'nothing was signed');
});

test('learning the exact request before the pass signs no transaction and sends nothing, leaves only the stored intent and no ledger line, and a wallet refusal before its approval is publish\'s answer with no prompt', async (t) => {
  let seen = null;
  const job = await jobWorld(t, { manualOperator: async () => {
    seen = { effects: job.effects(), execute: job.world.executeStages(), lines: job.ledgerLines().length, rows: (await job.session.artifactJournal.entries()).filter(([key]) => key.startsWith('demo/artifact/')),
      issuance: (await job.session.transport.journal.entries()).length };
    return false;
  } });
  const issuanceBefore = (await job.session.transport.journal.entries()).length;
  await settled(job.commit());
  assert.deepEqual([seen.effects, seen.execute, seen.lines], [NOTHING, 0, 0], 'by the time the operator is asked nothing was signed, sent or logged');
  assert.deepEqual(seen.rows.map(([, row]) => row.stage), ['intent'], 'one stored intent, askable');
  assert.equal(seen.issuance, issuanceBefore, 'the transport journal gained no issuance record');

  let asked = 0, nonceReads = 0;
  const stale = await jobWorld(t, { manualOperator: async () => { asked += 1; return true; } });
  stale.world.node.reply = (row) => {
    if ((row.body?.params[0].message || row.body?.params[0].extra) === 'getAddressNonce' && ++nonceReads === 2) stale.world.node.nonce += 1;
    return undefined;
  };
  assertRefusedUnsigned(stale, await settled(stale.commit()), 'stale_plan', 'a nonce that moved before the approval ask');
  assert.deepEqual([asked, stale.ledgerLines().length], [0, 0], 'no prompt and no ledger line');
  assert.deepEqual([(await stale.intent())?.stage, (await stale.intent())?.error], ['unsigned', 'stale_plan']);
});

test('a seller process killed after the policy approved a CREATE and before its create pass signs and sends nothing, and the restart releases that reservation as never signed, so the job\'s commitment is signed and sent once at the same nonce', async (t) => {
  const directory = privateDataDirectory(t), stateFile = join(privateDataDirectory(t), 'TEST-node-state.json');
  await forkUntilKilled(t, CRASH_CHILD, [directory, stateFile, 'approved']);
  assert.equal(existsSync(stateFile), false, 'the killed process confirmed and broadcast nothing');
  const open = approvalLedgerLines(directory).filter((line) => line.format === SIGN_FORMAT && line.reservationId && !line.outcome && !line.confirmation);
  assert.equal(open.length, 1, 'one open sign line');
  const job = await jobWorld(t, { directory, world: { node: replayNode(stateFile), options: { journalMode: 'open' } } });
  assert.deepEqual(job.ledgerLines().filter((line) => line.outcome).map(({ reservationId, approvalHash, outcome, reason }) => ({ reservationId, approvalHash, outcome, reason })),
    [{ reservationId: open[0].reservationId, approvalHash: open[0].approvalHash, outcome: 'released', reason: 'never-signed' }], 'the restart ended exactly that reservation');
  assert.deepEqual(await job.policy.reconcile(), { released: [], held: [] }, 'nothing is left to reconcile');
  assert.equal((await job.intent())?.stage, 'intent', 'the stored intent is the one the killed process prepared');
  assert.deepEqual(job.effects(), NOTHING, 'the restart itself signed and sent nothing');
  await settled(job.commit());
  assert.deepEqual(job.effects(), { signatures: 1, confirmTx: 1, broadcastTx: 1 }, 'the commitment is signed, confirmed and broadcast once');
  const nonces = job.ledgerLines().filter((line) => line.format === SIGN_FORMAT).map(({ requestBytes }) => JSON.parse(requestBytes).content.nonce);
  assert.deepEqual([nonces.length, new Set(nonces).size], [2, 1], 'at the number the ended line had held');
});
