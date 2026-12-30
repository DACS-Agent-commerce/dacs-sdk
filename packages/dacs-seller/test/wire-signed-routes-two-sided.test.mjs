// P11a1a: the signed read, proposal and commitment routes on `./wire`. Every request is opened and every answer signed by
// the wire; reservation accounting commits before the wire journal publishes each effect. The handler runs over a real transport store, a bound TP1
// profile and a counting stub agent; the buyer signs with `signWireRequest` (helpers/wire-buyer.mjs).
//
// Journal-opening cases need a runner where `/` is root-owned (K5-J0).
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import DatabaseSync from 'better-sqlite3';
import { canonicalize } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_DOMAINS, DACS_SELLER_HTTP_HEADER, TP1_CAPABILITIES, inspectWireOperation, wireOperationBinding, wireOperationId } from '@kynesyslabs/dacs/wire';
import { PROFILE_JOB_HELD_MESSAGE } from '../src/dacs/seller-saved-request.mjs';
import { exchange } from './helpers/d5-http-fixture.mjs';
import { contextWireWorld } from './helpers/context-wire-world.mjs';
import { NOW, buyer, seller } from './helpers/protocol-fixture.mjs';
import { TEST_CONNECTION, authorityReader } from './helpers/wire-authority-fixture.mjs';
import { SellerAgentError } from '../src/dacs/seller-agent.mjs';
import { createSellerHttpHandler } from '../src/dacs/seller-http.mjs';
import { signedBuyerClient } from './helpers/signed-buyer-driver.mjs';
import { WIRE_ROUTE_PATHS, createWireContext, wireAuthenticator } from '../src/dacs/seller-wire-requests.mjs';
import { sellerStoreInternals } from '../src/dacs/seller-transport-auth.mjs';
import { createOldDomainRequestSigner, oldDomainHeader } from './helpers/old-domain-request.mjs';
import { createSellerTransportStore } from './helpers/bound-transport-store.mjs';
import { readOnlyRoleOf, testEffectBoundary } from './helpers/agent-signing.mjs';

import { PATHS, CONTINUING, answeredStatus, continuingWorld, BUYER, session, SESSION, PIN, stubAgent, CLAIM_PREFIX, MAX_RESPONSE_BYTES, MAX_BODY_BYTES, MAX_HEADER_CHARS, MAX_REQUEST_LIFETIME_MS, MAX_SIGNED_LIFETIME_MS, SKEW_MS, DAY_MS, JOURNAL_LEASE_MS, derive, jobFor, MUTATING, identityBody, statementsDuring, world, proposeJob } from './helpers/wire-routes-world.mjs';
import { heldNodeOptions } from './helpers/kit-guard-fixture-register.mjs';

const OLD_PIN_VERSION = 'dacs-demos-testnet-identity/2026-10-15';
// The buyer's key as a wire signer with all of its roles: another seller than the agent's.
const BUYER_ROLES = { ...BUYER, readOnlyAnswerSigner: readOnlyRoleOf(BUYER) };

/** A transport store over its own file that belongs to no seller yet, closed when the test ends. */
const freshTransportStore = async (t, w) => {
  const directory = await mkdtemp(join(tmpdir(), 'TEST-wire-store-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const store = createSellerTransportStore({ path: join(directory, 'transport.sqlite'), now: w.clock });
  t.after(() => store.close());
  return store;
};


/** The authority reads a request makes before its agent runs: its last one is the final recheck before the reservation. */
async function readsBeforeAgent(w, run) {
  const start = w.state.authorityReads;
  let atAgent = null;
  w.agent.onWork = () => { atAgent = w.state.authorityReads; };
  await run();
  w.agent.onWork = () => {};
  return atAgent - start;
}


// P11a1b: real durable continuation artifacts, counting effects and injected clocks.
const EFFECTS = [PATHS.proposals, PATHS.commitments, PATHS.commitmentSignature, ...CONTINUING];
const assertRefusedWithoutWork = async (w, path, work, code) => {
  const before = w.journalFiles(), calls = { ...w.agent.calls };
  const answer = await work();
  assert.equal(answer.body.error, code, `${path}: ${JSON.stringify(answer.body)}`);
  assert.deepEqual(w.journalFiles(), before, 'no journal change');
  assert.deepEqual(w.agent.calls, calls, 'no agent effects');
  return answer;
};

async function heldState(t, evidence, options) {
  const w = await world(t, { ...options, readOnly: true });
  const { jobId, agreementHash, body } = await proposeJob(w, 'held-state');
  await w.agent.receiveProposal(body);
  const operation = wireOperationId({ seller: seller.claim, jobId, path: PATHS.payments });
  const source = `
    import Database from 'better-sqlite3';
    const [file, job, evidence, operation, route, buyer, seller, pin, agreement] = process.argv.slice(1);
    const db = new Database(file);
    db.transaction(() => {
      db.prepare('INSERT INTO kit_job_owners VALUES (?, ?, ?, ?, ?, 0)').run(job, buyer, seller, pin, agreement);
      if (evidence === 'claim') db.prepare('INSERT INTO kit_payment_transactions VALUES (?, ?, ?)').run('c'.repeat(64), job, operation);
      if (evidence === 'retired') db.prepare('INSERT INTO kit_slot_retirements VALUES (?, 1, 1, NULL)').run(job);
      if (evidence === 'reservation') {
        db.prepare('INSERT INTO kit_job_holds VALUES (?, ?, ?, ?, 0)').run(job, buyer, seller, pin);
        db.prepare('INSERT INTO kit_reservations VALUES (?, ?, ?, ?, ?, NULL, ?, ?, 1, ?, NULL, 1)')
          .run(['test', 'row'].join('-'), buyer, job, operation, route, 'general', operation, 'reserving');
      }
    })();
    process.kill(process.pid, 'SIGKILL');`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', source, w.storePath, jobId, evidence, operation,
    PATHS.payments, buyer.claim, seller.claim, canonicalize(PIN), agreementHash]);
  assert.equal(child.signal, 'SIGKILL', child.stderr.toString());
  return { ...w, jobId, agreementHash, request: () => w.post(PATHS.state, identityBody(jobId, agreementHash), { jobId, agreementHash }) };
}

async function checkMissingProfile(w, held, unreadable = false) {
  for (const restart of [false, true]) {
    if (restart) w.reopen();
    const { db } = sellerStoreInternals(w.handle.store);
    if (unreadable) db.exec('CREATE TEMP TABLE kit_payment_transactions (unavailable)');
    const changes = () => db.prepare('SELECT total_changes() AS n').get().n;
    const error = held ? 'PROFILE-JOB-HELD' : 'tp1_purchase_profile_mismatch';
    const calls = w.signing.calls;
    if (held && !restart) {
      const before = changes();
      const first = await assertRefusedWithoutWork(w, PATHS.state, w.request, error);
      assert.deepEqual([first.status, first.signed, first.text], [503, false, JSON.stringify({ error, message: PROFILE_JOB_HELD_MESSAGE })]);
      assert.equal(changes(), before + 1);
      assert.equal(db.prepare('SELECT job FROM kit_profile_holds').get()?.job, w.jobId);
    }
    const writes = changes();
    const answer = await assertRefusedWithoutWork(w, PATHS.state, w.request, error);
    assert.equal(answer.status, held ? 503 : 500);
    assert.equal(answer.text, JSON.stringify({ error, message: held ? PROFILE_JOB_HELD_MESSAGE : error }));
    assert.equal(answer.signed, !held);
    if (held) assert.equal(w.handle.store.jobSlotReleased(w.jobId), false);
    if (held) assert.equal(w.signing.calls, calls);
    else await w.verified(answer);
    assert.equal(db.prepare('SELECT total_changes() AS n').get().n, writes);
  }
}

test('without a payment reader a matching payment binding still needs a kept profile', async t => {
  let binding;
  const w = await heldState(t, 'claim', { wireOperationView: () => ({ state: 'ended', binding }) });
  binding = wireOperationBinding({ buyer: buyer.claim, agreementHash: w.agreementHash, profile: w.buyerWire.binding.profile });
  await checkMissingProfile(w, false);
});

for (const [label, evidence, open, readPaymentState, unreadable, delivered] of [
  ['no payment reader', 'retired', false, null],
  ['proposal', 'none', false, () => ({})],
  ['reported payment without a claim or reservation', 'none', true, () => ({ started: true, paid: true })],
  ['retirement', 'retired', true, () => { throw new Error('unavailable'); }],
  ['payment reservation', 'reservation', true, () => ({})],
  ['payment claim', 'claim', true, () => ({ started: true, paid: true })],
  ['unreadable claim', 'none', true, () => ({}), true],
  ['delivery', 'claim', false, () => ({ started: true, paid: true }), false, true],
  ['confirmed nonpayment', 'claim', false, () => ({ started: false, paid: false })],
]) test('missing profile responses across restart with ' + label, async t => {
  const w = await heldState(t, evidence, { readPaymentState });
  if (delivered) w.state.session = ['final', 'ised'].join('');
  await checkMissingProfile(w, open, unreadable);
});

test('a held purchase records one diagnostic per job across repeated requests and restart', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'TEST-held-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import { mock } from 'node:test';
    import { PATHS, world, proposeJob, identityBody } from "${new URL('./helpers/wire-routes-world.mjs', import.meta.url)}";
    const w = await world({ after() {} }, { existingDirectory: process.argv[1], readOnly: true, readPaymentState: () => ({ started: true, paid: true }) });
    const lines = [];
    mock.method(fs, 'write', (fd, line, done) => { assert.equal(fd, 2); lines.push(line.trim()); done(); });
    for (const label of ['first', 'second']) {
      const { jobId, agreementHash, body } = await proposeJob(w, label);
      await w.agent.receiveProposal(body);
      for (let i = 0; i < 2; i++) {
        const answer = await w.post(PATHS.state, identityBody(jobId, agreementHash), { jobId, agreementHash });
        assert.deepEqual([answer.status, answer.body.error, answer.signed], [503, 'PROFILE-JOB-HELD', false]);
      }
    }
    assert.equal(w.signing.calls, 0);
    process.stdout.write(JSON.stringify(lines), () => process.kill(process.pid, 'SIGKILL'));`;
  const expected = ['first', 'second'].map(label => 'seller-profile-gate: ' + JSON.stringify({ code: 'PROFILE-JOB-HELD', jobId: jobFor(label) }));
  for (const lines of [expected, []]) {
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', source, directory]);
    assert.equal(child.signal, 'SIGKILL', child.stderr.toString());
    assert.deepEqual(JSON.parse(child.stdout), lines);
  }
});

test('every wire route checks the payment evidence of a purchase without a kept profile', async t => {
  let held = false;
  const w = await continuingWorld(t, { readPaymentState: () => ({ started: held, paid: held }) });
  const { db } = sellerStoreInternals(w.handle.store);
  assert.equal(new Set(WIRE_ROUTE_PATHS).size, 8);
  assert.equal(db.prepare('DELETE FROM kit_purchase_profiles WHERE job = ?').run(w.jobId).changes, 1);
  db.prepare('INSERT INTO kit_payment_transactions VALUES (?, ?, ?)').run(derive('reported'), w.jobId, wireOperationId({ seller: seller.claim, jobId: w.jobId, path: PATHS.payments }));
  for (const [open, status, error, signed] of [[true, 503, 'PROFILE-JOB-HELD', false], [false, 500, 'tp1_purchase_profile_mismatch', true]]) {
    held = open;
    for (const path of WIRE_ROUTE_PATHS) {
      const calls = w.signing.calls;
      const answer = await assertRefusedWithoutWork(w, path, () => w.request(path), error);
      assert.deepEqual([answer.status, answer.body.error, answer.signed], [status, error, signed], path);
      if (signed) await w.verified(answer);
      else assert.equal(w.signing.calls, calls);
    }
  }
});

for (const [label, closure, claim, readPaymentState, expected, released = false] of [
  ['aborted proposal without payment reader', ['aborted', 'by', 'self'].join('-'), false, null, 'replay'],
  ['finalised payment with null session and without payment reader', ['final', 'ised'].join(''), true, null, 'replay'],
  ['aborted proposal with payment reader on', ['aborted', 'by', 'self'].join('-'), false, () => ({ started: true, paid: true }), 'held'],
  ['finalised payment with null session and payment reader on', ['final', 'ised'].join(''), true, () => ({ started: true, paid: true }), 'held'],
  // A real retirement also removes the saved request, so this ordinary order's place is released.
  ['aborted proposal with its place released and payment reader on', ['aborted', 'by', 'self'].join('-'), false, () => ({ started: false, paid: false }), 'replay', true],
]) test('completed proposal replay of a retired job without its tuple or job row: ' + label, async t => {
  let journal = null;
  const w = await world(t, { readPaymentState, wireOperationView: target => (journal ? inspectWireOperation(journal, target) : null) });
  journal = w.handle.wire.journal;
  const job = await proposeJob(w, 'retired-replay');
  const first = await job.post();
  assert.equal(first.status, 200);
  assert.equal(w.agent.calls.proposals, 1);
  const paymentOp = wireOperationId({ seller: seller.claim, jobId: job.jobId, path: PATHS.payments });
  const txId = [derive('paid-tx').slice(0, 32), derive('paid-tx').slice(32)].join('');
  const retire = `
    import Database from 'better-sqlite3';
    const [file, jobId, closure, claim, txId, paymentOp, at, released] = process.argv.slice(1);
    const db = new Database(file);
    db.transaction(() => {
      db.prepare('INSERT INTO kit_slot_retirements VALUES (?, 1, 1, NULL)').run(jobId);
      db.prepare("INSERT INTO kit_terminal_closures VALUES (?, ?, ?, 'cleanup')").run(jobId, closure, Number(at));
      if (claim === '1') db.prepare('INSERT INTO kit_payment_transactions VALUES (?, ?, ?)').run(txId, jobId, paymentOp);
      db.prepare('DELETE FROM kit_purchase_profiles WHERE job = ?').run(jobId);
      db.prepare('DELETE FROM peer_jobs WHERE job = ?').run(jobId);
      if (released === '1') db.prepare('DELETE FROM kit_saved_requests WHERE job = ?').run(jobId);
    })();
    process.kill(process.pid, 'SIGKILL');`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', retire, w.storePath, job.jobId, closure, claim ? '1' : '0', txId, paymentOp, String(NOW), released ? '1' : '0']);
  assert.equal(child.signal, 'SIGKILL', child.stderr.toString());
  for (const restart of [false, true]) {
    if (restart) { w.reopen(); journal = w.handle.wire.journal; }
    w.state.session = null;
    assert.equal(w.handle.store.jobSlotReleased(job.jobId), released);
    const calls = w.signing.calls;
    const replay = await job.post();
    if (expected === 'replay') {
      assert.deepEqual([replay.status, replay.signed, replay.text], [200, true, first.text]);
      await w.verified(replay);
      assert.equal(w.agent.calls.proposals, 1);
      assert.equal(sellerStoreInternals(w.handle.store).slotReleasedForReplay(job.jobId), true);
    } else {
      assert.deepEqual([replay.status, replay.signed, replay.body.error], [503, false, 'PROFILE-JOB-HELD']);
      assert.equal(w.signing.calls, calls);
      assert.equal(sellerStoreInternals(w.handle.store).slotReleasedForReplay(job.jobId), false);
    }
  }
});

const BARRIER_REQUEST_MS = 10;
/**
 * The final recheck in the deferred wire reservation, after accounting commits. `send` makes one request that expires
 * BARRIER_REQUEST_MS after the check starts; time passes at that request's last authority read before the reservation. One
 * millisecond short of the expiry it is answered, at the expiry it is refused `peer_expired`, and a withdrawn authority there
 * keeps its own code; both stay charged without publishing or reaching the agent.
 */
async function assertFinalBarrier(w, path, send, answeredStatus = 200) {
  const start = w.state.authorityReads;
  assert.equal((await send()).status, answeredStatus, `${path}: the unpaused request is answered`);
  const readsToReservation = w.state.readsAtReserve - start;
  w.state.lapseMs = BARRIER_REQUEST_MS - 1;
  w.state.lapseAtRead = w.state.authorityReads + readsToReservation;
  assert.equal((await send()).status, answeredStatus, `${path}: 1 ms before the expiry`);
  w.state.lapseMs = BARRIER_REQUEST_MS;
  w.state.lapseAtRead = w.state.authorityReads + readsToReservation;
  await assertRefusedWithoutWork(w, path, send, 'peer_expired');
  w.state.lapseAtRead = null;
  w.state.withdrawAtRead = w.state.authorityReads + readsToReservation;
  await assertRefusedWithoutWork(w, path, send, 'tp1_participant_refused');
  w.state.withdrawAtRead = null;
}

function accountingRows(w) {
  const db = new DatabaseSync(w.storePath, { readonly: true });
  try { return db.prepare('SELECT * FROM kit_reservations ORDER BY rowid').all(); } finally { db.close(); }
}
