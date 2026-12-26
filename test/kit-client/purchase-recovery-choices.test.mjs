import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, rmSync, writeSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import '../../packages/dacs-client/test/helpers/wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from '../../packages/dacs-client/test/helpers/retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld } = await import('../../packages/dacs-client/test/helpers/retained-native-lane-world.mjs');
const { OperationError } = await import('../../packages/dacs-client/src/index.mjs');

const A = 'a1'.repeat(32), B = 'b2'.repeat(32);
const warning = '; this step wrote and sent nothing, and the payment may have been sent: do not pay again';
const mismatch = "the wallet's payment cannot be recovered: the journal holds no issued transfer for the saved pointer" + warning;
const evidence = "the wallet's payment cannot be recovered from the journal: the purchase's own records show a sign of a payment" + warning;
const unreadable = "the wallet's payment cannot be recovered from the journal: the journal could not be read" + warning;
const rejected = "the wallet's payment cannot be recovered: the readback already rejected the transfer the journal holds" + warning;
const recovered = { txHash: A, source: 'retained-native-journal' };

const choices = [
  { name: 'saved hash with portal source', pointer: 'portal', journal: A, reads: 0, pending: true },
  { name: 'saved hash matches the journal', pointer: 'saved', journal: A, reads: 1, pending: true, attach: true },
  { name: 'saved hash differs from the journal', pointer: 'saved', journal: B, reads: 1, refusal: mismatch },
  { name: 'saved hash with no journal transfer', pointer: 'saved', reads: 1, refusal: evidence },
  { name: 'saved hash with unreadable journal', pointer: 'saved', journal: 'unreadable', reads: 1, refusal: unreadable },
  { name: 'no hash and no journal transfer', reads: 3 },
  { name: 'journal transfer without a saved hash', journal: A, reads: 1, pending: true, attach: true },
  { name: 'journal transfer with a rejected pointer', pointer: 'rejected', journal: A, reads: 1, refusal: rejected },
  { name: 'no hash with unreadable journal', journal: 'unreadable', reads: 1, refusal: unreadable },
  { name: 'already verified payment', pointer: 'verified', journal: A, reads: 0 },
];

// Compare all purchase tables and journal rows across process boundaries without passing their contents to the runner.
async function snapshot(w) {
  return createHash('sha256').update(w.rows()).update(JSON.stringify(await w.durable.entries())).digest('hex');
}

function pending(w) {
  w.node.answer(A, { observation: { status: 'pending', txHash: A }, body: { hash: A, status: 'pending' } });
}

async function seed(w, choice) {
  const p = await w.issue('TEST-recovery-choice');
  if (choice.journal === A || choice.journal === B) await w.sendRecorded(p, { hash: choice.journal });
  if (choice.pointer === 'saved') {
    assert.equal(w.coordinates.reportHash(p.operationId, A), true);
  } else if (choice.pointer === 'portal') {
    pending(w);
    await w.reportPortal(p, A);
  } else if (choice.pointer === 'rejected') {
    const { from, target, amountOs } = w.coordinates.get(p.operationId);
    const content = { from, from_ed25519_address: from, nonce: p.expectedNonce + 1 };
    w.node.answer(A, {
      observation: { status: 'included', txHash: A, payer: from, payee: target, amountOs, blockNumber: 7, sourceDisposition: 'included' },
      body: { hash: A, status: 'confirmed', blockNumber: 7, content },
    });
    assert.equal((await w.reportPortal(p, A)).verification.outcome, 'pointer_rejected');
  } else if (choice.pointer === 'verified') {
    w.node.set(p, { hash: A, mode: 'executed' });
    assert.equal((await w.reportPortal(p, A)).verification.outcome, 'verified');
  }
  return {
    existing: { directory: w.directory, wallet: { address: w.wallet.address } },
    operationId: p.operationId, key: p.key, chainNonce: w.chainNonce,
    agreements: [...standIns.agreements], commitments: [...standIns.commitments],
  };
}

function assertState(w, p, choice, attached) {
  const verified = choice.pointer === 'verified';
  const reported = choice.pointer === 'portal' || attached;
  const status = verified ? 'settled_verified' : reported ? 'broadcast_reported'
    : choice.pointer === 'rejected' ? 'payment_uncertain' : 'payment_handoff';
  const operation = w.operation(p), coords = w.coordinates.get(p.operationId);
  assert.equal(operation.status, status);
  assert.equal(coords.reportedTxHash, reported || verified || choice.pointer === 'saved' ? A : null);
  assert.equal(Boolean(coords.verifiedAt), verified);
  assert.equal(operation.state.protocol.nativePaymentLaneIssued, true);
  const events = (type) => w.history(p).filter((event) => event.type === type).map((event) => event.data);
  assert.equal(events('protocol_native_wallet_guard_issued').length, 1);
  assert.deepEqual(events('pointer_rejected').map(({ txHash }) => txHash), choice.pointer === 'rejected' ? [A] : []);
  const portal = verified || choice.pointer === 'portal' || choice.pointer === 'rejected';
  assert.deepEqual(events('broadcast_reported'), attached ? [recovered] : portal ? [{ txHash: A, source: 'portal' }] : []);
  const { payment, paymentRecovery } = w.protocolStatus(p);
  if (verified) assert.deepEqual({ payment, paymentRecovery }, w.receiptsFor(p, A, 'portal'));
  else assert.deepEqual([payment, paymentRecovery], [undefined, undefined]);
}

async function recheck(w, choice, saved) {
  const { operationId, key } = saved;
  const p = { operationId, key, token: w.ops.handoffTokenFor(operationId) };
  const attach = choice.attach && !saved.replayed;
  assert.equal(await snapshot(w), saved.snapshot);
  assertState(w, p, choice, choice.attach && saved.replayed);
  const before = w.history(p), journal = await w.durable.entries();
  const reads = w.counters.entries;
  if (choice.pending) pending(w);
  if (choice.journal === 'unreadable') w.failEntries();
  const answer = w.service.protocolRecheck({ operationId, token: p.token });
  if (choice.refusal) {
    await assert.rejects(answer, (error) => {
      assert.ok(error instanceof OperationError);
      assert.equal(error.code, 'payment_recovery_uncertain');
      assert.equal(error.message, choice.refusal);
      assert.deepEqual(error.details, [evidence, unreadable].includes(choice.refusal) ? { operationId } : undefined);
      assert.deepEqual(error.cause, choice.refusal === unreadable ? new Error('TEST-entries-failed') : undefined);
      return true;
    });
  } else {
    const { operation, verification } = await answer;
    assert.deepEqual(operation, w.operation(p));
    if (choice.pending) {
      assert.equal(verification.outcome, 'awaiting_inclusion');
      assert.equal(verification.txHash, A);
      assert.equal(w.coordinates.get(operationId).observation.observation.status, 'pending');
    } else {
      assert.deepEqual(verification, choice.pointer === 'verified' ? null : { outcome: 'no_transaction_reported' });
    }
  }
  assert.equal(w.counters.entries - reads, choice.attach && saved.replayed ? 0 : choice.reads, 'journal entries reads');
  const history = w.history(p);
  assert.deepEqual(history.slice(0, before.length), before);
  assert.deepEqual(history.slice(before.length).map(({ type, data }) => ({ type, data })),
    attach ? [{ type: 'broadcast_reported', data: recovered }] : []);
  assertState(w, p, choice, choice.attach);
  const code = w.operation(p).status === 'payment_handoff' ? 'native_payment_already_issued' : 'native_payment_lane_held';
  await assert.rejects(w.service.nativePaymentLane(p), { code });
  assert.deepEqual(await w.durable.entries(), journal);
  assert.equal(w.native.writes.length, 0);
  if (!attach) assert.equal(await snapshot(w), saved.snapshot);
  return { ...saved, replayed: true };
}

// Each worker stops with both databases open. Only public fixture identities and readback answers cross the restart.
async function worker({ choice, saved }) {
  let signatures = 0;
  if (saved) {
    saved.existing.wallet.signHex = () => { signatures++; throw new Error('unexpected signature'); };
    for (const [key, value] of saved.agreements) standIns.agreements.set(key, value);
    for (const [key, value] of saved.commitments) standIns.commitments.set(key, value);
  }
  const w = await retainedLaneWorld({ after() {} }, standIns, { fileBacked: true, existing: saved?.existing });
  try {
    if (saved) w.chainNonce = saved.chainNonce;
    const next = saved ? await recheck(w, choice, saved) : await seed(w, choice);
    assert.equal(w.sends(), 0);
    assert.equal(signatures, 0);
    writeSync(1, JSON.stringify({ ...next, snapshot: await snapshot(w) }));
    process.kill(process.pid, 'SIGKILL');
  } catch (error) {
    if (!saved) rmSync(w.directory, { recursive: true, force: true });
    throw error;
  }
}

function run(choice, saved) {
  const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), 'recovery-worker'], {
    input: JSON.stringify({ choice, saved }), encoding: 'utf8',
  });
  if (child.error) throw child.error;
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  return JSON.parse(child.stdout);
}

if (process.argv[2] === 'recovery-worker') {
  await worker(JSON.parse(readFileSync(0, 'utf8')));
} else {
  for (const [index, choice] of choices.entries()) {
    test(`choice ${index + 1} after restart with ${choice.name}`, (t) => {
      const saved = run(choice);
      t.after(() => rmSync(saved.existing.directory, { recursive: true, force: true }));
      const checked = run(choice, saved);
      run(choice, checked);
    });
  }
}
