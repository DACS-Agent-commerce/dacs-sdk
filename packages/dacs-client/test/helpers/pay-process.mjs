import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { api, at, world } from './two-sided-service.mjs';

export function payCases(t, inputs) {
  const dir = mkdtempSync(join(tmpdir(), 'purchase-pay-'));
  t.after(() => rmSync(dir, { recursive: true }));
  return inputs.map((input, i) => ({ ...input, path: join(dir, i + '.sqlite') }));
}

// Every worker seeds or reopens the two-sided profile from two-sided-service.mjs.
export async function payProcess(action, cases, privateBuild = new URL('../../../../test/wire/privateProfile.mjs', import.meta.url).href) {
  const child = fork(new URL(import.meta.url), ['pay-worker'], { execArgv: ['--import', privateBuild], serialization: 'advanced' });
  const exit = once(child, 'exit');
  try {
    const reply = once(child, 'message');
    child.send({ action, cases });
    const [answers] = await Promise.race([reply, exit]);
    assert.ok(Array.isArray(answers), 'expected a reply from the purchase process');
    return answers;
  } finally {
    child.kill('SIGKILL');
    assert.deepEqual(await exit, [null, 'SIGKILL']);
  }
}

async function approve(w, { time, proof, change, cancel, path, duringVerification, afterProof }) {
  if (w.get().status === 'approved') w.time = time;
  const exec = w.db.exec.bind(w.db);
  let consumed = 0, lane = 0;
  w.db.exec = sql => {
    if (sql === 'BEGIN IMMEDIATE') {
      // An invalid clock at entry is a portal authentication failure. To check
      // the payment clock separately, let it fail only after the unpaid read.
      if (afterProof) {
        const read = w.checks.provenUnpaid;
        w.checks.provenUnpaid = row => {
          const answer = read(row);
          w.time = time;
          return answer;
        };
      } else w.time = duringVerification ? time - 1 : time;
      w.proof = proof;
      if (change || cancel) {
        const writer = new DatabaseSync(path);
        try {
          if (cancel) writer.exec("UPDATE operations SET status='cancelled'");
          else writer.prepare('UPDATE operations SET expires_at=?').run(change);
        }
        finally { writer.close(); }
      }
    }
    return exec(sql);
  };
  w.options.challenges.verifyAndConsume = ({ challengeId, consumedBy }) => {
    consumed++;
    if (duringVerification) w.time = time;
    w.db.prepare('UPDATE challenges SET consumed_by=? WHERE id=?').run(consumedBy, challengeId);
    return { challengeId, address: w.wallet };
  };
  w.protocol.withNativePaymentLane = () => { lane++; throw new Error('stop at payment'); };
  let result;
  try {
    const reply = await w.service.approve({ ...w.request, challengeId: 'challenge-1', signature: 'test' });
    result = reply.refused === 'payment_time_too_short' ? reply.refused : reply.operation.status;
  } catch (error) {
    if (error.code === 'not_found' && !Number.isFinite(time) && !afterProof) {
      assert.equal(error.message, 'unknown or invalid approval link');
    } else if (error.message !== api.PURCHASE_HELD && error.code !== 'invalid_state') throw error;
    result = error.code;
  }
  return { result, consumed, lane };
}

async function challengeRead(w, { port, answer }) {
  const service = api.createPurchaseService({ ...w.options, chainReadTimeoutMs: 25 });
  let release, timer, calls = 0, lane = 0;
  w.protocol.withNativePaymentLane = () => { lane++; };
  if (answer === 'elapsed') w.refresh = async () => { await Promise.resolve(); w.time += 1800000; };
  else if (answer === 'clock') w.beforeIssue = () => { w.time = -Infinity; };
  else w.protocol[port] = (_, save) => {
    calls++;
    if (answer === 'throw') throw new Error('test failure');
    if (answer === 'reject') return Promise.reject(new Error('test failure'));
    if (answer === 'pending') return new Promise(() => {});
    if (answer === 'late') return new Promise(resolve => {
      release = () => resolve(port === 'twoSidedStep' ? w.store.transaction(w.db, save) : true);
    });
    if (answer === 'malformed') return { ok: true };
    return undefined;
  };
  let result;
  try {
    result = await Promise.race([
      service.issueApprovalChallenge(w.request),
      new Promise(resolve => { timer = setTimeout(() => resolve('no reply'), 1000); }),
    ]);
  } catch (error) {
    if (error.code !== 'invalid_state' && error.message !== api.PURCHASE_HELD) throw error;
    result = error.code;
  } finally { clearTimeout(timer); }
  release?.();
  await new Promise(resolve => setImmediate(resolve));
  return { id: w.request.operationId, result, calls, lane, status: w.get().status,
    steps: w.calls.filter(([name]) => name === 'step').length,
    issued: w.challenges.length, challenges: w.db.prepare('SELECT count(*) AS n FROM challenges').get().n,
    approvals: w.db.prepare('SELECT count(*) AS n FROM approvals').get().n, coordinates: w.coordinates.get(w.request.operationId) };
}

async function lateRefresh(w, { obey, inspect }) {
  let lane = 0, release, result, aborted;
  w.protocol.withNativePaymentLane = () => { lane++; };
  w.protocol.refreshCredentials = (_, { signal } = {}) => new Promise(resolve => {
    release = () => {
      w.store.transaction(w.db, () => {
        aborted = signal?.aborted;
        // Use the SQLite file's version as a durable marker for the port's write.
        if (!obey || !aborted) w.db.exec('PRAGMA user_version = 1');
      });
      resolve(true);
    };
  });
  if (!inspect) {
    const service = api.createPurchaseService({ ...w.options, chainReadTimeoutMs: 25 });
    try { await service.issueApprovalChallenge(w.request); }
    catch (error) { result = [error.code, error.message]; }
    release();
    await new Promise(resolve => setImmediate(resolve));
  }
  return { result, aborted, lane, steps: w.calls.filter(([name]) => name === 'step').length,
    writes: w.db.prepare('PRAGMA user_version').get().user_version, status: w.get().status,
    challenges: w.db.prepare('SELECT id, consumed_at, consumed_by FROM challenges').all().map(row => ({ ...row })),
    approvals: w.db.prepare('SELECT count(*) AS n FROM approvals').get().n, coordinates: w.coordinates.get(w.request.operationId) };
}

async function run(action, input) {
  const w = world(null, input.path, { reopen: Boolean(input.id) });
  if (!input.id) w.seed('awaiting_approval', { end: at + 1800000 });
  else w.request = w.requestFor(input.id);
  if (action === 'read') return challengeRead(w, input);
  if (action === 'refresh') return lateRefresh(w, input);
  if (action === 'retry') return (await import('./pay-retry.mjs')).retryPay(w, input);
  if (action === 'challenge') {
    await w.issue();
    return w.request.operationId;
  }
  const answer = await approve(w, input);
  const challenge = w.db.prepare('SELECT consumed_by FROM challenges').get();
  const approvals = w.db.prepare('SELECT approved_at FROM approvals').all();
  return { ...answer, status: w.get().status, used: challenge.consumed_by === input.id,
    times: approvals.map(a => Date.parse(a.approved_at)), coordinates: w.coordinates.get(input.id) };
}

if (process.argv[2] === 'pay-worker') {
  const [{ action, cases }] = await once(process, 'message');
  if (action === 'approve') performance.now = () => 0;
  const answers = [];
  for (const input of cases) answers.push(await run(action, input));
  process.send(answers);
  await once(process, 'disconnect');
}
