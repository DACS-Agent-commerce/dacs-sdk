import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { appendFile, mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sha256Hex } from '@kynesyslabs/dacs';
import { seller, buyer, T0, JOBS, requestFor } from './helpers/d5-policy-fixtures.mjs';
import { phasePolicy } from './helpers/phase-policy.mjs';
import { createSellerContextAdmission, releaseSellerContextHolds, parsePolicyLedger, withContextHolds, heldPolicyBudget, SELLER_LEDGER_HEADER_FORMAT, SELLER_ISSUANCE_JOURNALS } from '../src/devnet-demo/operator-approval.mjs';
import { JOB } from './helpers/protocol-fixture.mjs';
const effect = 'a'.repeat(64), otherJob = JOB.slice(0,-1) + 'B';
const EVIDENCE = 'dacs-node2-operator-approval-evidence/v1', SIGN = 'dacs-node2-seller-policy-sign-authorization/v1', ATTEMPT = 'dacs-node2-seller-policy-attempt/v1';
async function fixture(t, limits = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'TEST-context-budget-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const evidencePath = join(dir, 'approval.jsonl'), config = { evidencePath, sellerApproval: { mode: 'policy', maxWriteTotalOs: '4', maxWritesPerHour: 100, maxTotalOsPerHour: '400', ...limits }, now: () => 300 };
  return { dir, evidencePath, config, admission: createSellerContextAdmission(config), reserve: { jobId: JOB, effect, writes: 1, hold: 'TEST hold' } };
}
const text = async f => readFile(f.evidencePath, 'utf8');
const budget = async (f, at = 300) => heldPolicyBudget(withContextHolds(parsePolicyLedger(await text(f)).rows), at);
const id = (series, index) => `00000000-0000-4000-800${series}-${String(index + 1).padStart(12,'0')}`;
const requestOf = artifactKind => JSON.stringify({ content: { jobId: JOB, artifactKind, debit: { totalOs: '4' } } });
function attempt(index, released = false) {
  const attemptId = id(0, index), reservationId = id(1, index);
  const requestBytes = requestOf('Deliverable'), approvalHash = sha256Hex(requestBytes);
  const rows = [{ format: EVIDENCE, decision: 'rejected', approvalMode: 'policy', policyReason: 'seller-record-missing', attemptId, requestBytes, approvalHash, recordedAt: 100 },
    { format: EVIDENCE, decision: 'approved', attemptId, requestBytes, approvalHash, recordedAt: 101 },
    { format: SIGN, attemptId, reservationId, requestBytes, approvalHash, totalOs: '4', recordedAt: 102 }];
  if (released) rows.push({ format: ATTEMPT, attemptId, reservationId, approvalHash, outcome: 'released', reason: 'wallet-released', recordedAt: 200 });
  return rows;
}
// The lines of one held Vet attempt in the order the approval path writes them.
function vetAttempt([opened, manual, signed, confirmed, spent], index = 0) {
  const attemptId = id(2, index), reservationId = id(3, index), requestBytes = requestOf('CompositeVerificationRecord'), approvalHash = sha256Hex(requestBytes);
  return [
    ['opened', { format: EVIDENCE, decision: 'rejected', approvalMode: 'policy', policyReason: 'seller-record-missing', attemptId, requestBytes, approvalHash, recordedAt: opened }],
    ['manual', { format: EVIDENCE, decision: 'approved', attemptId, requestBytes, approvalHash, recordedAt: manual }],
    ['signed', { format: SIGN, attemptId, reservationId, requestBytes, approvalHash, totalOs: '4', recordedAt: signed }],
    ['confirmed', { format: EVIDENCE, decision: 'approved', approvalMode: 'policy', policyHold: 'seller-record-missing', confirmation: true, attemptId, reservationId, requestBytes, approvalHash, totalOs: '4', recordedAt: confirmed }],
    ['spent', { format: ATTEMPT, attemptId, reservationId, approvalHash, outcome: 'spent', recordedAt: spent }],
  ];
}
// A policy-approved Vet write with no held attempt.
function vetWrite(index, recordedAt) {
  const requestBytes = requestOf('CompositeVerificationRecord');
  return { format: SIGN, reservationId: id(4, index), requestBytes, approvalHash: sha256Hex(requestBytes), totalOs: '4', recordedAt };
}
const encode = rows => rows.map(row => JSON.stringify(row)).join('\n') + '\n';
for (const [count, released] of [[3,false],[6,true]]) test(`context job budget counts ${count} manual attempts once (released=${released})`, async t => {
  const f = await fixture(t); await writeFile(f.evidencePath, encode(Array.from({ length: count }, (_, i) => attempt(i, released)).flat()));
  assert.equal(await f.admission.reserve(f.reserve), null); assert.doesNotThrow(() => parsePolicyLedger(fs.readFileSync(f.evidencePath,'utf8')));
});
test('identical hold retries across reload are idempotent and exact scope reuse is refused', async t => {
  const f = await fixture(t); assert.equal(await f.admission.reserve(f.reserve), null); const before = await text(f);
  assert.equal(await createSellerContextAdmission(f.config).reserve(f.reserve), null); assert.equal(await text(f), before);
  for (const change of [{ jobId: otherJob }, { effect: 'b'.repeat(64) }, { writes: 2 }]) assert.equal(await f.admission.reserve({ ...f.reserve, ...change }), 'hold-conflict');
  const otherFee = createSellerContextAdmission({ ...f.config, sellerApproval: { ...f.config.sellerApproval, maxWriteTotalOs: '5' } });
  assert.equal(await otherFee.reserve(f.reserve), 'hold-conflict');
  assert.equal(await text(f), before);
});
test('released hold identity cannot be reopened or corrupt the ledger', async t => {
  const f = await fixture(t); await f.admission.reserve(f.reserve); await f.admission.release({ jobId: JOB, hold: f.reserve.hold }); const before = await text(f);
  assert.equal(await f.admission.reserve(f.reserve), 'hold-released'); assert.equal(await text(f), before); assert.equal(parsePolicyLedger(before).rows[0].released, true);
});
test('a release naming another job ends nothing', async t => {
  const f = await fixture(t); await f.admission.reserve(f.reserve); const before = await text(f);
  await f.admission.release({ jobId: otherJob, hold: f.reserve.hold });
  assert.equal(await text(f), before); assert.equal(parsePolicyLedger(before).rows[0].released, false);
});
test('reserving after a header without its final newline preserves both lines', async t => {
  const f = await fixture(t), header = { format: SELLER_LEDGER_HEADER_FORMAT, journals: Object.fromEntries(SELLER_ISSUANCE_JOURNALS.map(name => [name, 'a'.repeat(32)])), recordedAt: 100 };
  await writeFile(f.evidencePath, JSON.stringify(header)); await f.admission.reserve(f.reserve);
  assert.equal(parsePolicyLedger(await text(f)).rows.length, 1);
});
test('release after a hold without its final newline preserves both lines', async t => {
  const f = await fixture(t); await f.admission.reserve(f.reserve); await writeFile(f.evidencePath, (await text(f)).trimEnd());
  await f.admission.release({ jobId: JOB, hold: f.reserve.hold }); assert.equal(parsePolicyLedger(await text(f)).rows[0].released, true);
});
test('sync failure prevents admission success; exact retry syncs retained state', async t => {
  const f = await fixture(t), original = fs.fsyncSync, cause = Object.assign(new Error('TEST fsync failed'), { code: 'EIO' }); let syncs = 0;
  try { fs.fsyncSync = () => { throw cause; }; syncBuiltinESMExports(); await assert.rejects(f.admission.reserve(f.reserve), error => error === cause); }
  finally { fs.fsyncSync = original; syncBuiltinESMExports(); }
  try { fs.fsyncSync = fd => { syncs++; return original(fd); }; syncBuiltinESMExports(); assert.equal(await f.admission.reserve(f.reserve), null); }
  finally { fs.fsyncSync = original; syncBuiltinESMExports(); }
  assert(syncs >= 2); assert.equal(parsePolicyLedger(await text(f)).rows.length, 1);
});
for (const [limits, expected] of [[{ maxWritesPerHour: 1 }, 'hourly-write-limit'], [{ maxTotalOsPerHour: '4' }, 'hourly-dem-limit']]) test(`admission enforces ${expected} and exact release restores capacity`, async t => {
  const f = await fixture(t, limits); await f.admission.reserve(f.reserve); const second = { ...f.reserve, jobId: otherJob, hold: 'TEST second' };
  assert.equal(await f.admission.reserve(second), expected); await f.admission.release({ jobId: JOB, hold: f.reserve.hold }); assert.equal(await f.admission.reserve(second), null);
});
test('six live distinct writes enforce the job cap', async t => {
  const f = await fixture(t); await writeFile(f.evidencePath, encode(Array.from({ length: 6 }, (_, i) => attempt(i)).flat()));
  assert.equal(await f.admission.reserve(f.reserve), 'job-write-limit');
});
test('bad clocks and unreadable ledgers fail before appending with their cause', async t => {
  const f = await fixture(t); await writeFile(f.evidencePath, '{\n'); const before = await text(f);
  await assert.rejects(f.admission.reserve(f.reserve), error => error.code === 'seller_context_ledger_unreadable' && error.cause instanceof SyntaxError); assert.equal(await text(f), before);
  await writeFile(f.evidencePath, ''); const bad = createSellerContextAdmission({ ...f.config, now: () => -1 }); await assert.rejects(bad.reserve(f.reserve)); assert.equal(await text(f), '');
});
test('a bad clock refuses the exact retry of a retained hold too', async t => {
  const f = await fixture(t); await f.admission.reserve(f.reserve); const before = await text(f);
  for (const at of [-1, 1.5, NaN]) await assert.rejects(createSellerContextAdmission({ ...f.config, now: () => at }).reserve(f.reserve), RangeError);
  assert.equal(await text(f), before); assert.equal(await f.admission.reserve(f.reserve), null);
});
test('backward release clock cannot append an invalid completion', async t => {
  const f = await fixture(t); await f.admission.reserve(f.reserve); const before = await text(f);
  await assert.rejects(releaseSellerContextHolds({ ...f.config, jobId: JOB, now: () => 299 })); assert.equal(await text(f), before);
});

// A crash mid-append leaves the last context line torn: no newline and no complete JSON.
const torn = row => { const line = JSON.stringify({ format: 'dacs-node2-seller-context-admission/v1', ...row }); return line.slice(0, line.length - 12); };
const tornHold = torn({ event: 'hold', holdId: 'TEST hold', jobId: JOB, effect, writes: 1, totalOs: '4', recordedAt: 300 });
const tornRelease = torn({ event: 'release', holdId: 'TEST hold', jobId: JOB, recordedAt: 300 });
test('a hold line torn by a crash is cut and the exact reserve retry reserves once', async t => {
  const f = await fixture(t); await writeFile(f.evidencePath, tornHold);
  assert.equal(await f.admission.reserve(f.reserve), null);
  assert.deepEqual(parsePolicyLedger(await text(f)).rows.map(row => [row.contextHold, row.released]), [['TEST hold', false]]);
});
test('a hold line torn by a crash does not block releasing an earlier hold', async t => {
  const f = await fixture(t), second = { ...f.reserve, jobId: otherJob, hold: 'TEST second' };
  await f.admission.reserve(second); await appendFile(f.evidencePath, tornHold);
  assert.deepEqual(await releaseSellerContextHolds({ ...f.config, jobId: otherJob, now: () => 300 }), ['TEST second']);
  assert.deepEqual(parsePolicyLedger(await text(f)).rows.map(row => [row.contextHold, row.released]), [['TEST second', true]]);
});
test('a release line torn by a crash is cut and the release retry ends the hold', async t => {
  const f = await fixture(t); await f.admission.reserve(f.reserve); await appendFile(f.evidencePath, tornRelease);
  assert.deepEqual(await releaseSellerContextHolds({ ...f.config, jobId: JOB, now: () => 300 }), ['TEST hold']);
  assert.equal(parsePolicyLedger(await text(f)).rows[0].released, true);
});
test('a release line torn by a crash does not block a reserve for another job and keeps the hold open', async t => {
  const f = await fixture(t); await f.admission.reserve(f.reserve); await appendFile(f.evidencePath, tornRelease);
  assert.equal(await f.admission.reserve({ ...f.reserve, jobId: otherJob, hold: 'TEST second' }), null);
  assert.deepEqual(parsePolicyLedger(await text(f)).rows.map(row => [row.contextHold, row.released]), [['TEST hold', false], ['TEST second', false]]);
});
const CONTEXT_PREFIX = '{"format":"dacs-node2-seller-context-admission/v1",';
for (const [label, value] of [['a complete malformed context line', `${tornHold}\n`], ['an unterminated line that has left the context prefix', '{"format":"dacs-node2-operator-appr'],
  ['an unterminated line that leaves the context prefix at its last byte', `${CONTEXT_PREFIX.slice(0, -1)};`]]) test(`${label} is still refused and kept`, async t => {
  const f = await fixture(t); await writeFile(f.evidencePath, value);
  await assert.rejects(f.admission.reserve(f.reserve), error => error.code === 'seller_context_ledger_unreadable');
  await assert.rejects(f.admission.release({ jobId: JOB, hold: f.reserve.hold }));
  assert.equal(await text(f), value);
});

// A failed append must not leave a torn line behind, and a line a crash did tear,
// however short, is cut by the next transaction.
const tearAt = [1, 5, 30, 59, 60, 70];
const contextLine = row => JSON.stringify({ format: 'dacs-node2-seller-context-admission/v1', ...row });
const holdLine = contextLine({ event: 'hold', holdId: 'TEST hold', jobId: JOB, effect, writes: 1, totalOs: '4', recordedAt: 300 });
const releaseLine = contextLine({ event: 'release', holdId: 'TEST hold', jobId: JOB, recordedAt: 300 });
const heldIds = async f => parsePolicyLedger(await text(f)).rows.map(row => [row.contextHold, row.released]);
for (const length of tearAt) test(`a hold line torn at ${length} bytes by a crash is cut and the reserve retry reserves once`, async t => {
  const f = await fixture(t); await writeFile(f.evidencePath, holdLine.slice(0, length));
  assert.equal(await f.admission.reserve(f.reserve), null);
  assert.deepEqual(await heldIds(f), [['TEST hold', false]]);
});
for (const length of tearAt) test(`a release line torn at ${length} bytes by a crash is cut and the release retry ends the hold`, async t => {
  const f = await fixture(t); await f.admission.reserve(f.reserve); await appendFile(f.evidencePath, releaseLine.slice(0, length));
  assert.deepEqual(await releaseSellerContextHolds({ ...f.config, jobId: JOB, now: () => 300 }), ['TEST hold']);
  assert.deepEqual(await heldIds(f), [['TEST hold', true]]);
});
const eio = () => Object.assign(new Error('TEST append failed'), { code: 'EIO' });
// Tears the nth context line written: only `length` bytes reach the file, then EIO.
async function withTornAppend(length, work, nth = 1) {
  const original = fs.writeSync, cause = eio(); let seen = 0;
  fs.writeSync = (fd, buffer, offset, count, position) => {
    if (!Buffer.from(buffer).includes('dacs-node2-seller-context-admission') || ++seen !== nth) return original(fd, buffer, offset, count, position);
    original(fd, buffer, offset, Math.min(length, count)); throw cause;
  };
  syncBuiltinESMExports();
  try { return await work(cause); } finally { fs.writeSync = original; syncBuiltinESMExports(); }
}
for (const length of tearAt) test(`a reserve whose append tears at ${length} bytes leaves the ledger unchanged and the retry reserves once`, async t => {
  const f = await fixture(t);
  await withTornAppend(length, cause => assert.rejects(f.admission.reserve(f.reserve), error => error === cause));
  assert.equal(await text(f).catch(() => ''), '');
  assert.equal(await f.admission.reserve(f.reserve), null);
  assert.deepEqual(await heldIds(f), [['TEST hold', false]]);
});
test('a release whose append tears leaves the hold open and the retry releases it', async t => {
  const f = await fixture(t); await f.admission.reserve(f.reserve); const before = await text(f);
  await withTornAppend(5, cause => assert.rejects(f.admission.release({ jobId: JOB, hold: f.reserve.hold }), error => error === cause));
  assert.equal(await text(f), before);
  assert.deepEqual(await releaseSellerContextHolds({ ...f.config, jobId: JOB, now: () => 300 }), ['TEST hold']);
  assert.equal(await f.admission.reserve({ ...f.reserve, jobId: otherJob, hold: 'TEST second' }), null);
});
test('releasing two holds keeps the first release when the second append tears, and the retry ends the second', async t => {
  const f = await fixture(t);
  await f.admission.reserve({ ...f.reserve, hold: 'TEST first' }); await f.admission.reserve({ ...f.reserve, hold: 'TEST second' });
  await withTornAppend(5, cause => assert.rejects(releaseSellerContextHolds({ ...f.config, jobId: JOB, now: () => 300 }), error => error === cause), 2);
  assert.deepEqual(await heldIds(f), [['TEST first', true], ['TEST second', false]]);
  assert.deepEqual(await releaseSellerContextHolds({ ...f.config, jobId: JOB, now: () => 300 }), ['TEST second']);
});
// The first file sync after a complete context line fails. Whether that line is durable is
// unknown, so it stays on the ledger and an exact retry syncs it instead of appending it twice.
async function withFailedLineSync(operation) {
  const original = fs.fsyncSync, originalWrite = fs.writeSync, cause = eio(); let written = false, failed = false;
  try {
    fs.writeSync = (...args) => { const count = originalWrite(...args); if (Buffer.from(args[1]).includes('dacs-node2-seller-context-admission')) written = true; return count; };
    fs.fsyncSync = fd => { if (written && !failed) { failed = true; throw cause; } return original(fd); };
    syncBuiltinESMExports();
    await assert.rejects(operation(), error => error === cause);
  } finally { fs.fsyncSync = original; fs.writeSync = originalWrite; syncBuiltinESMExports(); }
  assert.equal(failed, true);
}
test('a file sync that fails after a complete hold line keeps the line and the retry reserves once', async t => {
  const f = await fixture(t);
  await withFailedLineSync(() => f.admission.reserve(f.reserve));
  assert.deepEqual(await heldIds(f), [['TEST hold', false]]);
  assert.equal(await f.admission.reserve(f.reserve), null);
  assert.deepEqual(await heldIds(f), [['TEST hold', false]]);
});
test('a file sync that fails after a complete release line keeps the line and the retry does not release twice', async t => {
  const f = await fixture(t); await f.admission.reserve(f.reserve);
  await withFailedLineSync(() => f.admission.release({ jobId: JOB, hold: f.reserve.hold }));
  assert.deepEqual(await heldIds(f), [['TEST hold', true]]);
  await f.admission.release({ jobId: JOB, hold: f.reserve.hold });
  assert.deepEqual(await heldIds(f), [['TEST hold', true]]);
  assert.equal((await text(f)).trim().split('\n').length, 2);
});
test('a failed undo reports the append error and the torn tail is cut by the next transaction', async t => {
  const f = await fixture(t), originalTruncate = fs.ftruncateSync, undoFailure = new Error('TEST undo failed');
  try {
    fs.ftruncateSync = () => { throw undoFailure; }; syncBuiltinESMExports();
    await withTornAppend(5, cause => assert.rejects(f.admission.reserve(f.reserve), error => error === cause && error.rollbackError === undoFailure));
  } finally { fs.ftruncateSync = originalTruncate; syncBuiltinESMExports(); }
  assert.equal(await text(f), '{"for');
  assert.equal(await f.admission.reserve(f.reserve), null);
  assert.deepEqual(await heldIds(f), [['TEST hold', false]]);
  await appendFile(f.evidencePath, '{"for');
  assert.deepEqual(await releaseSellerContextHolds({ ...f.config, jobId: JOB, now: () => 300 }), ['TEST hold']);
});

// The hold is taken at 300. Each clock gives the attempt's five lines their times.
const clocks = { earlier: [290, 291, 292, 293, 294], forward: [290, 305, 310, 311, 312], equal: [300, 300, 300, 300, 300], later: [310, 311, 312, 313, 314], backward: [330, 320, 310, 290, 310] };
for (const [clock, times] of Object.entries(clocks)) {
  test(`a Vet attempt opened before a hold never takes its slot as it is approved, signed and spent (${clock} clock)`, async t => {
    const f = await fixture(t, { maxWritesPerHour: 2, maxTotalOsPerHour: '8' }), [opened, ...steps] = vetAttempt(times), second = { ...f.reserve, jobId: otherJob, hold: 'TEST second' };
    await writeFile(f.evidencePath, encode([opened[1]]));
    assert.equal(await f.admission.reserve(f.reserve), null);
    assert.deepEqual(await budget(f), { writes: 2, totalOs: 8n }, 'hold');
    for (const [step, row] of steps) {
      await appendFile(f.evidencePath, encode([row]));
      assert.deepEqual(await budget(f), { writes: 2, totalOs: 8n }, step);
      assert.equal(await f.admission.reserve(second), 'hourly-write-limit', step);
    }
    await f.admission.release({ jobId: JOB, hold: f.reserve.hold });
    assert.deepEqual(await budget(f), { writes: 1, totalOs: 4n }, 'released');
    assert.equal(await f.admission.reserve(second), null);
  });
  test(`a Vet attempt opened after a hold takes exactly one slot as it is approved, signed and spent (${clock} clock)`, async t => {
    const f = await fixture(t, { maxWritesPerHour: 2, maxTotalOsPerHour: '8' });
    assert.equal(await f.admission.reserve({ ...f.reserve, writes: 2 }), null);
    for (const [step, row] of vetAttempt(times)) {
      await appendFile(f.evidencePath, encode([row]));
      assert.deepEqual(await budget(f), { writes: 2, totalOs: 8n }, step);
    }
    await f.admission.release({ jobId: JOB, hold: f.reserve.hold });
    assert.deepEqual(await budget(f), { writes: 1, totalOs: 4n }, 'released');
  });
}
test('an earlier build\'s held confirmation of an attempt opened before a hold never takes its slot', async t => {
  const f = await fixture(t, { maxWritesPerHour: 2, maxTotalOsPerHour: '8' }), [[, opened], , , [, linked]] = vetAttempt(clocks.forward);
  await writeFile(f.evidencePath, encode([opened]));
  assert.equal(await f.admission.reserve(f.reserve), null);
  await appendFile(f.evidencePath, encode([{ ...linked, reservationId: id(5, 0) }]));
  assert.deepEqual(await budget(f), { writes: 2, totalOs: 8n });
  assert.equal(await f.admission.reserve({ ...f.reserve, jobId: otherJob, hold: 'TEST second' }), 'hourly-write-limit');
});
for (const released of ['TEST first', 'TEST second']) test(`two open holds of one job convert one slot per Vet write, and releasing ${released} keeps outstanding writes counted`, async t => {
  const f = await fixture(t);
  assert.equal(await f.admission.reserve({ ...f.reserve, writes: 2, hold: 'TEST first' }), null);
  assert.equal(await f.admission.reserve({ ...f.reserve, writes: 2, hold: 'TEST second' }), null);
  await appendFile(f.evidencePath, encode([vetWrite(0, 299)]));
  assert.deepEqual(await budget(f), { writes: 4, totalOs: 16n });
  await f.admission.release({ jobId: JOB, hold: released });
  assert.deepEqual(await budget(f), { writes: 3, totalOs: 12n });
});
test('two open holds of one job still exhaust its six-write cap', async t => {
  const f = await fixture(t);
  assert.equal(await f.admission.reserve({ ...f.reserve, writes: 3, hold: 'TEST first' }), null);
  assert.equal(await f.admission.reserve({ ...f.reserve, writes: 3, hold: 'TEST second' }), null);
  await appendFile(f.evidencePath, encode([vetWrite(0, 299)]));
  assert.equal(await f.admission.reserve({ ...f.reserve, hold: 'TEST third' }), 'job-write-limit');
});

// Writes are assigned to holds by the line they started on, whatever order the
// parsed rows are listed in (an open attempt is listed last).
const hold = (f, writes, name) => f.admission.reserve({ ...f.reserve, writes, hold: name });
const append = (f, ...rows) => appendFile(f.evidencePath, encode(rows));
const strict = (f, maxWritesPerHour) => createSellerContextAdmission({ ...f.config, sellerApproval: { ...f.config.sellerApproval, maxWritesPerHour } });
const otherJobHold = { jobId: otherJob, effect, writes: 1, hold: 'TEST other job' };
test('a write after two holds takes the earlier slot, not the one an attempt opened between them is owed', async t => {
  const f = await fixture(t, { maxWritesPerHour: 3 }), [[, opened]] = vetAttempt(clocks.forward);
  await hold(f, 1, 'TEST first'); await append(f, opened); await hold(f, 1, 'TEST second'); await append(f, vetWrite(0, 299));
  assert.deepEqual(await budget(f), { writes: 2, totalOs: 8n });
  assert.equal(await createSellerContextAdmission(f.config).reserve(otherJobHold), null);
});
test('an attempt opened between two holds and signed after a later write still converts one slot', async t => {
  const f = await fixture(t), [[, opened], [, manual], [, signed]] = vetAttempt(clocks.forward);
  await hold(f, 1, 'TEST first'); await append(f, opened, manual); await hold(f, 1, 'TEST second'); await append(f, vetWrite(0, 299), signed);
  assert.deepEqual(await budget(f), { writes: 2, totalOs: 8n });
});
test('an earlier build\'s held confirmation between two holds and a later write still converts one slot', async t => {
  const f = await fixture(t), [[, opened], , , [, linked]] = vetAttempt(clocks.forward);
  await hold(f, 1, 'TEST first'); await append(f, opened); await hold(f, 1, 'TEST second'); await append(f, vetWrite(0, 299), { ...linked, reservationId: id(5, 0) });
  assert.deepEqual(await budget(f), { writes: 2, totalOs: 8n });
});
test('writes and attempts spread over two holds never count more than the job\'s six writes', async t => {
  const f = await fixture(t), [first, second, fourth] = [0, 1, 2].map(index => vetAttempt(clocks.forward, index)[0][1]);
  await hold(f, 3, 'TEST first'); await append(f, first, second); await hold(f, 3, 'TEST second');
  await append(f, vetWrite(0, 299), vetWrite(1, 299), vetWrite(2, 299), fourth);
  assert.deepEqual(await budget(f), { writes: 6, totalOs: 24n });
});
test('releasing the hold a write may have used keeps the other hold\'s slot counted', async t => {
  const f = await fixture(t);
  await hold(f, 2, 'TEST first'); await hold(f, 1, 'TEST second'); await append(f, vetWrite(0, 299));
  await f.admission.release({ jobId: JOB, hold: 'TEST first' });
  assert.deepEqual(await budget(f), { writes: 2, totalOs: 8n });
  assert.equal(await strict(f, 2).reserve(otherJobHold), 'hourly-write-limit');
});
test('releasing a later hold keeps the earlier hold\'s slot counted behind a write', async t => {
  const f = await fixture(t);
  await hold(f, 1, 'TEST first'); await hold(f, 1, 'TEST second'); await append(f, vetWrite(0, 299));
  await f.admission.release({ jobId: JOB, hold: 'TEST second' });
  assert.deepEqual(await budget(f), { writes: 2, totalOs: 8n });
  assert.equal(await strict(f, 2).reserve(otherJobHold), 'hourly-write-limit');
});
test('a write that starts after a hold was released never uses that hold', async t => {
  const f = await fixture(t);
  await hold(f, 1, 'TEST first'); await f.admission.release({ jobId: JOB, hold: 'TEST first' }); await hold(f, 1, 'TEST second'); await append(f, vetWrite(0, 299));
  assert.deepEqual(await budget(f), { writes: 1, totalOs: 4n });
});

for (const operation of ['distinct hold', 'identical hold', 'context release']) test(`a second process cannot perform ${operation} while a ledger transaction is reading`, { timeout: 15_000 }, async t => {
  const f = await fixture(t, { maxWritesPerHour: 1, maxTotalOsPerHour: '4' });
  const child = fork(new URL('./helpers/context-budget-worker.mjs', import.meta.url), [], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) { const exited = once(child, 'exit'); child.kill('SIGKILL'); await exited; } });
  const reading = once(child, 'message'); child.send({ config: f.config, reserve: f.reserve });
  assert.deepEqual((await reading)[0], { type: 'reading' });
  const work = () => operation === 'context release' ? f.admission.release({ jobId: JOB, hold: f.reserve.hold })
    : f.admission.reserve({ ...f.reserve, ...(operation === 'distinct hold' ? { jobId: otherJob, hold: 'TEST second' } : {}) });
  await assert.rejects(work(), error => error.code === 'seller_state_locked');
  await assert.rejects(readFile(f.evidencePath), error => error.code === 'ENOENT');
  const result = once(child, 'message'), exited = once(child, 'exit'); child.send({ type: 'continue' });
  assert.deepEqual((await result)[0], { type: 'result', value: null }); assert.equal((await exited)[0], 0);
  const retained = await text(f);
  assert.deepEqual(await budget(f), { writes: 1, totalOs: 4n });
  assert.equal(await f.admission.reserve(f.reserve), null); assert.equal(await text(f), retained);
  assert.equal(await f.admission.reserve({ ...f.reserve, jobId: otherJob, hold: 'TEST second' }), 'hourly-write-limit');
  await f.admission.release({ jobId: JOB, hold: f.reserve.hold });
  assert.equal(await f.admission.reserve({ ...f.reserve, jobId: otherJob, hold: 'TEST second' }), null);
});

test('transaction locking preserves one-leaf parent creation and refuses two missing levels', async t => {
  const f = await fixture(t), evidencePath = join(f.dir, 'TEST leaf', 'approval.jsonl');
  assert.equal(await createSellerContextAdmission({ ...f.config, evidencePath }).reserve(f.reserve), null);
  assert.equal(fs.statSync(join(f.dir, 'TEST leaf')).mode & 0o777, 0o700);
  const missing = join(f.dir, 'TEST absent', 'TEST leaf', 'approval.jsonl');
  await assert.rejects(createSellerContextAdmission({ ...f.config, evidencePath: missing }).reserve(f.reserve), error => error.code === 'ENOENT');
});

// A hold id ends exactly that hold. The id of an effect ends every hold taken
// for that effect, whatever the holds are called, and no other effect's.
test('releasing a hold id ends only that hold, and releasing an effect ends only that effect\'s holds',async t=>{
 const f=await fixture(t),other='b'.repeat(64);
 for(const [hold,holdEffect] of [[`${effect}:o1`,effect],[`${effect}:o2`,effect],[`${effect}:x`,other]])assert.equal(await f.admission.reserve({...f.reserve,effect:holdEffect,hold}),null);
 const open=async()=>parsePolicyLedger(await text(f)).rows.filter(row=>row.contextHold&&!row.released).map(row=>row.contextHold);
 await f.admission.release({jobId:JOB,hold:`${effect}:o1`});
 assert.deepEqual(await open(),[`${effect}:o2`,`${effect}:x`]);
 await f.admission.release({jobId:JOB,hold:effect});
 assert.deepEqual(await open(),[`${effect}:x`]);
});

test('an open commitment keeps its start place after both Vets use their slots', async t => {
  const f = await fixture(t), { admission, policy, spend } = phasePolicy(t, f.evidencePath);
  const start = jobId => admission.reserve({ jobId, effect, writes: 2, hold: jobId });
  assert.equal(await start(JOBS[0]), null);
  await spend(requestFor({ artifactKind: 'CompositeVerificationRecord', party: buyer, nonce: 1 }));
  await spend(requestFor({ artifactKind: 'CompositeVerificationRecord', party: seller, nonce: 2 }));
  assert.equal(await policy.prepare(requestFor({ artifactKind: 'FinalityCommitmentRecord', nonce: 3 })), true);
  for (let i = 0; i < 9; i++) assert.equal(await start(JOB.slice(0, -1) + i), null);
  assert.equal(await start(otherJob), 'hourly-write-limit');
});

test('a committed order can record payment and deliver beside ten unrelated starts', async t => {
  const f = await fixture(t), sellerPolicy = phasePolicy(t, f.evidencePath);
  const start = jobId => sellerPolicy.admission.reserve({ jobId, effect, writes: 2, hold: jobId });
  assert.equal(await start(JOBS[0]), null);
  const write = (artifactKind, nonce, fields) => requestFor({ artifactKind, nonce, rpcFeeDem: '47', ...fields });
  await sellerPolicy.spend(write('CompositeVerificationRecord', 1, { party: buyer }));
  await sellerPolicy.spend(write('CompositeVerificationRecord', 2, { party: seller }));
  await sellerPolicy.spend(write('FinalityCommitmentRecord', 3));
  for (let i = 0; i < 10; i++) assert.equal(await start(JOB.slice(0, -1) + i), null);
  sellerPolicy.pay();
  await sellerPolicy.spend(write('SettlementEvidence', 4, { phase: 'pay-dem' }));
  await sellerPolicy.spend(write('Deliverable', 5));
  const rows = withContextHolds(parsePolicyLedger(await text(f)).rows);
  assert.deepEqual(heldPolicyBudget(rows, T0, 'before'), { writes: 23, totalOs: 1150000000000n });
  assert.deepEqual(heldPolicyBudget(rows, T0, 'after'), { writes: 2, totalOs: 100000000000n });
  assert.equal(await start(otherJob), 'hourly-write-limit');
});

test('a ledger approval without an artifact kind counts in both phases', async t => {
  const f = await fixture(t), requestBytes = requestOf(undefined);
  await writeFile(f.evidencePath, encode([{ format: SIGN, reservationId: id(1, 0), requestBytes, approvalHash: sha256Hex(requestBytes), totalOs: '4', recordedAt: 100 }]));
  const { admission, policy, pay } = phasePolicy(t, f.evidencePath, { maxWritesPerHour: 1 });
  assert.equal(await admission.reserve(otherJobHold), 'hourly-write-limit');
  pay();
  const decision = await policy.decide(requestFor());
  assert.deepEqual([decision.outcome, decision.reason], ['held', 'hourly-write-limit']);
});

for (const [limits, reason] of [
  [{ maxWritesPerHour: 1 }, 'hourly-write-limit'],
  [{ maxWriteTotalOs: '4000000000', maxTotalOsPerHour: '4000000000' }, 'hourly-dem-limit'],
]) test(`a paid write held at the ${reason} can proceed when a spent write leaves the hour`, async t => {
  const f = await fixture(t), { policy, spend, pay, nextHour, admission } = phasePolicy(t, f.evidencePath, limits);
  pay();
  await spend(requestFor({ artifactKind: 'SettlementEvidence', phase: 'pay-dem' }));
  assert.equal(await admission.reserve(otherJobHold), null);
  const delivery = requestFor({ nonce: 2 }), decision = await policy.decide(delivery);
  assert.deepEqual([decision.outcome, decision.reason], ['held', reason]);
  assert.equal(parsePolicyLedger(await text(f)).rows.filter(row => row.signAuthorized).length, 1);
  await policy.releaseHeld(delivery, 'operator-released');
  nextHour();
  await spend(delivery);
  assert.equal(parsePolicyLedger(await text(f)).rows.filter(row => row.signAuthorized).length, 2);
});

for (const [limits, reason] of [
  [{ maxWritesPerHour: 6 }, 'hourly-write-limit'],
  [{ maxTotalOsPerHour: '24' }, 'hourly-dem-limit'],
]) test(`an explicit six-write ceiling keeps its three-write admission limit for ${reason}`, async t => {
  const f = await fixture(t, limits);
  assert.equal(await f.admission.reserve({ ...f.reserve, writes: 3 }), null);
  assert.equal(await f.admission.reserve(otherJobHold), reason);
  assert.deepEqual(await budget(f), { writes: 3, totalOs: 12n });
});

test('a ledger path that cannot be read is refused with its code and cause by every context operation', async t => {
  const f = await fixture(t); await mkdir(f.evidencePath);
  const unreadable = error => error.code === 'seller_context_ledger_unreadable' && error.cause?.code === 'EISDIR';
  await assert.rejects(f.admission.reserve(f.reserve), unreadable);
  await assert.rejects(f.admission.release({ jobId: JOB, hold: f.reserve.hold }), unreadable);
  await assert.rejects(releaseSellerContextHolds({ ...f.config, jobId: JOB }), unreadable);
  const startup = createSellerContextAdmission({ ...f.config, transportStore: { contextHoldState: () => 'absent' } });
  await assert.rejects(startup.ready, unreadable);
});

test('manual mode releases nothing and never cuts the ledger, and the mode must be named', async t => {
  const f = await fixture(t), manual = { ...f.config, sellerApproval: { mode: 'manual' } };
  await writeFile(f.evidencePath, tornHold);
  assert.deepEqual(await releaseSellerContextHolds({ ...manual, jobId: JOB }), []);
  await createSellerContextAdmission(manual).release({ jobId: JOB, hold: 'TEST hold' });
  assert.throws(() => releaseSellerContextHolds({ evidencePath: f.evidencePath, jobId: JOB }), TypeError);
  assert.equal(await text(f), tornHold);
});
