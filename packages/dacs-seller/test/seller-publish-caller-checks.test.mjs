// Each real caller's own CREATE check, through the production seller host and real HTTP admission: the caller's CREATE is
// parked at its final authority read, the one fact its check binds is moved, and the read is released. Each row runs in its own
// child process under the refusal-record hook, which records which check refused first; the row asserts that record, the
// refused CREATE's effects and the host's answer here. With SELLER_REFUSAL_REVERT set to a row id, that row's child runs with the
// row's check removed instead, and the row must fail.
import test from 'node:test';
import assert from 'node:assert/strict';
import { compositeVerificationAddress, finalityCommitmentAddress } from '@kynesyslabs/dacs';
import { ENDPOINT, T0 } from './helpers/seller-node-wallet-world.mjs';
import { shippedEvidenceReader } from './helpers/shipped-build-evidence.mjs';
import { buyer } from './helpers/protocol-fixture.mjs';
import { createSellerSessionHostWorld } from './helpers/seller-session-host-world.mjs';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { REFUSAL_MODES, SERVED_URLS, assertFirstRefusal, assertRefusedWithoutEffects, initialize, load as loadHook, resolve as resolveHook, runRefusalChild } from './helpers/seller-refusal-record-hook.mjs';

const { deliverableAddress, deliveryEvidenceAddress } = await import('../src/dacs/purchase-protocol.mjs');
const { stopRequested } = await import('../src/devnet-demo/stop-request.mjs');

// Each test runs host worlds and child processes with full jobs; a hold that never ends fails the test here instead of hanging.
const CALLER_TEST = Object.freeze({ timeout: 300_000 });
const RECORD_CHILD = new URL('./helpers/seller-refusal-record-child.mjs', import.meta.url);
const JOB_ID = '01J8N4YV7YVYQ4DB7M8TRRRRRR';
// The one signature and one confirmTx a CREATE refused at its broadcast's final check has made, and nothing more.
const ALLOW = Object.freeze({ sign: 1, 'node:confirmTx': 1 });
const HEX64 = /^[0-9a-f]{64}$/;
const CREATE_ID = /^demo\/artifact\/[0-9a-f]{64}$/;
// The host's answer to a request whose CREATE was refused before its broadcast. A refusal the wallet's own gate raises before
// its transport runs is recorded as withheld, and the rows that stop there (the commitment and Deliverable checks, the
// evidence owner check and the process stop) answer stopped; every other row answers uncertain.
const UNCERTAIN = Object.freeze({ status: 503, code: 'operation_uncertain' });
const STOPPED = Object.freeze({ status: 503, code: 'seller_stopped' });
// Each row: its lane, the first refusal its record must show, and the revert that removes that check.
const ROWS = Object.freeze({
  'commitment-owner': { lane: 'commitment', caller: 'commitment', code: 'seller_state_fenced', revert: { mode: 'revert-check', caller: 'commitment' }, answer: STOPPED },
  'commitment-revision': { lane: 'commitment', caller: 'commitment', code: 'job_revision_changed', revert: { mode: 'revert-revision', caller: 'commitment' }, answer: STOPPED },
  'vet-seller-lease': { lane: 'vet-seller', caller: 'vet-seller', code: 'not-pending', revert: { mode: 'revert-check', caller: 'vet-seller' } },
  'vet-buyer-lease': { lane: 'vet-buyer', caller: 'vet-buyer', code: 'not-pending', revert: { mode: 'revert-check', caller: 'vet-buyer' } },
  'vet-seller-k1': { lane: 'vet-seller', caller: 'vet-seller', code: 'not-pending', revert: { mode: 'revert-k1', caller: null } },
  'vet-buyer-k1': { lane: 'vet-buyer', caller: 'vet-buyer', code: 'not-pending', revert: { mode: 'revert-k1', caller: null } },
  'deliverable-owner': { lane: 'deliverable', caller: 'deliverable', code: 'seller_state_fenced', revert: { mode: 'revert-check', caller: 'deliverable' }, answer: STOPPED },
  'deliverable-revision': { lane: 'deliverable', caller: 'deliverable', code: 'job_revision_changed', revert: { mode: 'revert-revision', caller: 'deliverable' }, answer: STOPPED },
  'evidence-owner': { lane: 'evidence', caller: 'evidence', code: 'seller_state_fenced', revert: { mode: 'revert-check', caller: 'evidence' }, answer: STOPPED },
  'evidence-revision': { lane: 'evidence', caller: 'evidence', code: 'job_revision_changed', revert: { mode: 'revert-revision', caller: 'evidence' } },
  'evidence-claim': { lane: 'evidence', caller: 'evidence', code: 'settlement_collision', revert: { mode: 'revert-check', caller: 'evidence' } },
  stop: { lane: 'commitment', caller: 'process-stop', code: 'seller_stopped', revert: { mode: 'revert-check', caller: 'process-stop' }, answer: STOPPED },
});

// The cuts the reachability test runs first: the process stop, the commitment owner, each lane's revision, and both Vet roles'
// lease and K1 moves. Each row reuses its run.
const PROBED_ROWS = Object.freeze(['stop', 'commitment-owner', 'commitment-revision', 'deliverable-revision', 'evidence-revision',
  'vet-seller-lease', 'vet-buyer-lease', 'vet-seller-k1', 'vet-buyer-k1']);

const readDeploymentEvidence = shippedEvidenceReader({ endpoint: ENDPOINT, clock: { now: () => T0 } });
const laneAddresses = (seller) => ({ commitment: finalityCommitmentAddress(JOB_ID), 'vet-seller': compositeVerificationAddress(JOB_ID, seller),
  'vet-buyer': compositeVerificationAddress(JOB_ID, buyer.claim), deliverable: deliverableAddress(JOB_ID), evidence: deliveryEvidenceAddress(JOB_ID) });

let unchanged = null;
// Each lane's `{ index, length }` and address, measured once per file on one unchanged job in a fresh world of this process,
// run as a subtest of the first test that asks.
function unchangedLanes(t) {
  unchanged ??= (async () => {
    let measured;
    await t.test('an unchanged job in another fresh world measures each lane\'s window', CALLER_TEST, async (control) => {
      const world = await createSellerSessionHostWorld(control, { readDeploymentEvidence });
      await world.job.runTo('commitment', { jobId: JOB_ID });
      await world.payShared([{ jobId: JOB_ID }]);
      await world.job.runTo('evidence', { jobId: JOB_ID });
      const addresses = laneAddresses(world.signer.claim);
      measured = { addresses, calibrations: Object.fromEntries(Object.entries(addresses).map(([lane, address]) => [lane, world.authorityCalibration(address)])) };
    });
    return measured;
  })();
  return unchanged;
}

const runs = new Map();
// The record child's result for `row`, run once per file in record mode; or, when SELLER_REFUSAL_REVERT names the row, run in
// the row's revert mode.
async function rowResult(t, row) {
  const reverting = process.env.SELLER_REFUSAL_REVERT === row;
  if (!reverting && runs.has(row)) return runs.get(row);
  const { calibrations } = await unchangedLanes(t);
  const { mode, caller } = reverting ? ROWS[row].revert : { mode: 'record', caller: null };
  const result = await runRefusalChild(t, { entry: RECORD_CHILD, kind: 'refusal-record-result',
    args: { row, mode, caller, jobId: JOB_ID, calibration: calibrations[ROWS[row].lane] } });
  if (!reverting) runs.set(row, result);
  return result;
}

// The row's assertions: its own caller refused first with its code, the CREATE was confirmed and never sent, the host answered,
// and the artifact is not on the chain.
async function assertCallerRefused(t, row) {
  const { caller, code } = ROWS[row];
  const { record, facts } = await rowResult(t, row);
  assertFirstRefusal(record, { caller, code });
  assertRefusedWithoutEffects(facts.refusalChain, { effects: facts.effects, allow: ALLOW });
  assert.equal(facts.released.ending, 'refusal', `the released CREATE was refused before its broadcast: ${JSON.stringify(facts.released)}`);
  assert.deepEqual(facts.answer, ROWS[row].answer ?? UNCERTAIN, 'the host\'s answer to the refused CREATE\'s request');
  assert.notEqual(facts.readBack, 'present', 'the refused artifact is not on the chain');
  assert.deepEqual(facts.cleanupErrors, [], 'the child closed its world cleanly');
  return facts;
}

test('each caller-bound cut is reached on the unchanged host path: the CREATE held by its operation id at its final authority read, its fact moved there, and nothing sent', CALLER_TEST, async (t) => {
  const { addresses, calibrations } = await unchangedLanes(t);
  const facts = {};
  for (const row of PROBED_ROWS) facts[row] = (await rowResult(t, row)).facts;
  for (const [row, fact] of Object.entries(facts)) {
    const address = addresses[ROWS[row].lane];
    assert.deepEqual([fact.reached.logicalAddress, fact.reached.index], [address, calibrations[ROWS[row].lane].index], `${row} held its own CREATE's calibrated read`);
    assert.equal(fact.createIds[address], fact.operationId, `${row}'s held CREATE is picked by its operation id`);
    assert.match(fact.operationId, CREATE_ID);
    assert.equal(fact.sent.broadcast.includes(address), false, `${row}'s CREATE was not sent`);
  }
  // The process stop is requested in the child only; the owner row is replaced by one statement inside the store's busy wait.
  assert.deepEqual(facts.stop.moved, { stopRequested: true });
  assert.equal(stopRequested(), false, 'the stop was requested in the child, not here');
  assert.equal(facts['commitment-owner'].moved, null, 'the owner row was replaced without a busy refusal');
  for (const lane of ['commitment', 'deliverable', 'evidence']) {
    const { before, after } = facts[`${lane}-revision`].moved;
    assert.ok(HEX64.test(before) && HEX64.test(after) && before !== after, `${lane}'s bound hash moved to another hash`);
  }
  // Both Vet roles: the host clock moved past the lease, and the K1 row kept its running attempt with a new revision.
  for (const role of ['seller', 'buyer']) {
    assert.ok(facts[`vet-${role}-lease`].moved.now > T0, `the host clock moved forward while the ${role}-role Vet CREATE was held`);
    const { oldRev, newRev, state } = facts[`vet-${role}-k1`].moved;
    assert.deepEqual({ newRev, state }, { newRev: oldRev + 1, state: 'running' }, `the ${role}-role K1 row moved one revision and is still running`);
  }
  // The two Vet CREATE ids differ from each other and from each role's component signature id; the seller-role CREATE ends
  // before the buyer-role one is held.
  const buyerRow = facts['vet-buyer-lease'], sellerId = buyerRow.createIds[addresses['vet-seller']];
  assert.match(sellerId, CREATE_ID);
  assert.notEqual(sellerId, buyerRow.operationId, 'the two Vet CREATEs have their own operation ids');
  assert.equal(buyerRow.vetSignatureIds.length, 2);
  for (const id of buyerRow.vetSignatureIds) assert.ok(/^vet-signature-[0-9a-f]{64}$/.test(id) && ![sellerId, buyerRow.operationId].includes(id), `${id} is a component signature id`);
  assert.deepEqual(buyerRow.sent.broadcast, [addresses['vet-seller']], 'only the seller-role Vet CREATE was sent');
});

test('the refusal assertions accept a row\'s own refusal and reject a wrong first caller, a prerequisite refusal and an extra effect', () => {
  const own = { caller: 'evidence', code: 'seller_state_fenced', message: 'TEST' };
  assertFirstRefusal([own, { caller: 'commitment', code: null, message: 'TEST' }], { caller: 'evidence', code: 'seller_state_fenced' });
  for (const record of [[], [{ ...own, caller: 'commitment' }], [{ ...own, code: 'job_revision_changed' }]]) {
    assert.throws(() => assertFirstRefusal(record, { caller: 'evidence', code: 'seller_state_fenced' }), assert.AssertionError);
  }
  const effects = { sign: 1, 'node:confirmTx': 1, 'node:broadcastTx': 0 }, chain = [{ code: 'operation_uncertain', message: null }];
  assertRefusedWithoutEffects(chain, { effects, allow: ALLOW });
  const prerequisites = [{ code: 'nonce_lane_unavailable', message: null }, { code: 'deployment_unqualified', message: null },
    { code: 'not-authorized', message: 'the wallet cannot check this write right before it signs; no intent was stored and nothing was sent' }];
  for (const link of prerequisites) assert.throws(() => assertRefusedWithoutEffects([link], { effects, allow: ALLOW }), assert.AssertionError, link.code);
  for (const counted of [{ ...effects, 'node:broadcastTx': 1 }, { ...effects, sign: 2 }, { sign: 1, 'node:confirmTx': 1 }]) {
    assert.throws(() => assertRefusedWithoutEffects(chain, { effects: counted, allow: ALLOW }), assert.AssertionError, JSON.stringify(counted));
  }
});

test('the refusal-record hook finds each text it changes exactly once in the shipped sources, in every mode and for every caller', async () => {
  const callers = ['listing', 'process-stop', 'commitment', 'deliverable', 'evidence', 'vet-seller', 'vet-buyer', 'k1'];
  let served = 0;
  for (const mode of REFUSAL_MODES) {
    for (const caller of callers) {
      await initialize({ mode, caller });
      for (const url of SERVED_URLS) {
        const resolved = await resolveHook(url, {}, async (specifier) => ({ url: specifier }));
        if (resolved.url === url) continue;
        const loaded = await loadHook(resolved.url, {}, async (original) => ({ source: readFileSync(fileURLToPath(original)) }));
        assert.equal(loaded.format, 'module', `${mode} ${caller} ${url}`);
        served += 1;
      }
    }
  }
  assert.ok(served >= SERVED_URLS.length * REFUSAL_MODES.length, `every served file is served in each mode, not ${served} times`);
});

test('the refusal-record hook passes every host caller\'s check through unchanged and records nothing when no check refuses', CALLER_TEST, async (t) => {
  const { record, facts } = await runRefusalChild(t, { entry: RECORD_CHILD, kind: 'refusal-record-result', args: { row: 'control', mode: 'record', caller: null, jobId: JOB_ID } });
  assert.deepEqual(facts.answers, [{ status: 200, outcome: 'committed' }, { status: 200, outcome: 'payment-evidenced' }], 'the job committed and was paid');
  for (const lane of Object.keys(laneAddresses('TEST'))) {
    assert.deepEqual(facts.lanes[lane], { sign: 1, 'node:confirmTx': 1, 'node:broadcastTx': 1, readBack: 'present' }, `${lane} signed, confirmed and sent once`);
  }
  // A broadcast on every lane means every final stop check before it passed through the wrapped copy without a record.
  assert.deepEqual(record.filter((entry) => entry.caller === 'process-stop'), [], 'no passing final stop was recorded');
  assert.deepEqual(record, [], 'no check refused');
  assert.deepEqual(facts.cleanupErrors, []);
});

test('on the commitment CREATE, a job whose seller-state owner row is replaced during the final authority await refuses seller_state_fenced with zero broadcasts', CALLER_TEST, async (t) => {
  await assertCallerRefused(t, 'commitment-owner');
});

test('on the commitment CREATE, a changed retained Agreement revision during the final authority await refuses job_revision_changed with zero broadcasts', CALLER_TEST, async (t) => {
  await assertCallerRefused(t, 'commitment-revision');
});

test('on the seller-role Vet CREATE, a context attempt that passes its lease during the final authority await refuses not-pending with zero broadcasts', CALLER_TEST, async (t) => {
  await assertCallerRefused(t, 'vet-seller-lease');
});

test('on the buyer-role Vet CREATE, a context attempt that passes its lease during the final authority await refuses not-pending with zero broadcasts', CALLER_TEST, async (t) => {
  const facts = await assertCallerRefused(t, 'vet-buyer-lease');
  assert.deepEqual(facts.sent.broadcast.length, 1, 'only the completed seller-role Vet CREATE was sent, outside the buyer-role counts');
});

test('on the seller-role Vet CREATE, a changed K1 admission revision during the final authority await refuses not-pending with zero broadcasts', CALLER_TEST, async (t) => {
  await assertCallerRefused(t, 'vet-seller-k1');
});

test('on the buyer-role Vet CREATE, a changed K1 admission revision during the final authority await refuses not-pending with zero broadcasts', CALLER_TEST, async (t) => {
  const facts = await assertCallerRefused(t, 'vet-buyer-k1');
  assert.deepEqual(facts.sent.broadcast.length, 1, 'only the completed seller-role Vet CREATE was sent, outside the buyer-role counts');
});

test('on the Deliverable CREATE, a job whose seller-state owner row is replaced during the final authority await refuses seller_state_fenced with zero broadcasts', CALLER_TEST, async (t) => {
  await assertCallerRefused(t, 'deliverable-owner');
});

test('on the Deliverable CREATE, a changed delivery binding during the final authority await refuses job_revision_changed with zero broadcasts', CALLER_TEST, async (t) => {
  await assertCallerRefused(t, 'deliverable-revision');
});

test('on the delivery SettlementEvidence CREATE, a job whose seller-state owner row is replaced during the final authority await refuses seller_state_fenced with zero broadcasts', CALLER_TEST, async (t) => {
  await assertCallerRefused(t, 'evidence-owner');
});

test('a process stop requested while the real caller is held at its final authority read refuses seller_stopped with zero broadcasts', CALLER_TEST, async (t) => {
  await assertCallerRefused(t, 'stop');
  assert.equal(stopRequested(), false, 'the stop was requested in the child, not here');
});

test('on the delivery SettlementEvidence CREATE, a changed evidence hash during the final authority await refuses job_revision_changed with zero broadcasts', CALLER_TEST, async (t) => {
  await assertCallerRefused(t, 'evidence-revision');
});

test('on the delivery SettlementEvidence CREATE, a second admissible claim for the same settlement whose binding lands during the final authority await refuses settlement_collision with zero broadcasts and no new evidence, and the second claim is answered settlement-collision and never settles', CALLER_TEST, async (t) => {
  const facts = await assertCallerRefused(t, 'evidence-claim');
  const { before, parked, bound } = facts.moved;
  assert.equal(before, null, 'no claim exists while the second job waits at its barrier');
  assert.equal(parked.contested, false, 'the first job is parked holding the only claim');
  assert.deepEqual(parked.claims.map(({ jobId }) => jobId), [JOB_ID]);
  assert.equal(bound.contested, true, 'the second claim bound the settlement during the final authority await');
  assert.equal(bound.claims.length, 2);
  assert.ok(bound.claims.some(({ jobId }) => jobId === JOB_ID), 'the first job\'s claim is still bound');
  assert.equal(facts.claimB.outcome, 'indeterminate', `the second claim's answer is indeterminate, never failed or settled: ${JSON.stringify(facts.claimB)}`);
  assert.equal(facts.claimB.reason, 'settlement-collision', `the second claim is answered settlement-collision: ${JSON.stringify(facts.claimB)}`);
  for (const [address, creates] of Object.entries(facts.claimB.creates)) assert.deepEqual(creates, { intent: false, confirmed: 0, broadcast: 0 }, `the second job has no CREATE at ${address}`);
  assert.deepEqual(facts.claimB.effectsAfterParked, [], 'neither the second job nor the first job\'s refused CREATE approved, signed, settled or sent anything after the first was parked');
});
