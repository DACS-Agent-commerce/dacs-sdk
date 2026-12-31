import assert from 'node:assert/strict';
import { fork, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const privateBuild = new URL('../../../test/wire/privateProfile.mjs', import.meta.url).href;
await import(privateBuild);
const evidence = await import('@kynesyslabs/dacs/evidence');
const { PAYMENT_NODE_ONLY } = await import('../src/dacs/payment-inclusion.mjs');
const { finalBasis, paymentBasis } = await import('../src/dacs/payment-proof-display.mjs');
const { paymentProofChecks } = await import('../src/host/payment-proof-checks.mjs');
const { wallet, world } = await import('./helpers/payment-proof-world.mjs');
const { chain, proof, saved, signing, target, txHash } = await import('./helpers/payment-checkpoint-chain.mjs');

const worker = fileURLToPath(new URL('./helpers/payment-checkpoint-worker.mjs', import.meta.url));
const progress = 'payment_look_up_reached', inclusion = 'payment_in_signed_block';
const directory = t => {
  const path = mkdtempSync(join(tmpdir(), 'payment-checkpoint-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
};

function run(path, step = 'finish', limit = target) {
  const child = spawnSync(process.execPath, ['--import', privateBuild, worker, path, step, String(limit)], { encoding: 'utf8' });
  if (['start', 'save', 'lane'].includes(step)) {
    assert.equal(child.signal, 'SIGKILL', step + child.stderr + child.stdout);
    return step === 'save' ? JSON.parse(child.stdout) : null;
  }
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout);
}

const idOf = w => w.db.prepare('SELECT id FROM operations').get().id;
const handoff = w => w.event(idOf(w), 'payment_handoff')[0].data;
const advances = w => w.event(idOf(w), progress).map(e => e.data);
const proofs = w => w.event(idOf(w), inclusion).map(e => e.data).filter(p => p.txHash === txHash);

function replace(w, type, data) {
  const update = w.db.prepare('UPDATE operation_events SET data = ? WHERE operation_id = ? AND type = ?');
  assert.equal(update.run(JSON.stringify(data), idOf(w), type).changes, 1);
}

async function check(w, paid, writes = paid ? 2 : 1) {
  const id = idOf(w), op = w.get(id), coords = w.coordinates.get(id);
  assert.equal(w.event(id, 'payment_handoff').length, 1);
  assert.equal(op.status, 'settled_verified');
  assert.deepEqual(proofs(w), paid ? [proof] : []);
  assert.equal(w.held(), !paid);
  assert.equal(w.writes(), writes);
  const basis = paymentBasis(op, coords, w.ops.history(id), (current, row) =>
    current.state.protocol.transfer.txHash === row.reportedTxHash && row.observation.txHash === txHash);
  assert.equal(finalBasis(basis), paid);
  const service = w.service();
  if (paid) {
    w.proofs.assertNoUnresolved(wallet);
    assert.equal(coords.observation.observation.blockNumber, target);
    assert.equal(op.state.protocol.transfer.blockNumber, target);
    await service.completionRequest(w.args(id));
  } else {
    assert.throws(() => w.proofs.assertNoUnresolved(wallet), { code: 'unresolved_payment' });
    for (const method of ['completionRequest', 'completionCountersign']) {
      await assert.rejects(service[method](w.args(id)), { code: 'payment_state_unknown' });
    }
    assert.equal(w.stats.completion, 0);
  }
}

test('each payment checkpoint restarts through a validator change', async t => {
  const uninterrupted = directory(t);
  const complete = run(uninterrupted);
  assert.deepEqual(complete.reads, [2877]);
  assert.equal(complete.continuation, 1);
  const baseline = world(t, uninterrupted);
  await check(baseline, true);

  const path = directory(t);
  run(path, 'start');
  const w = world(t, path);
  assert.deepEqual(handoff(w).proofStart, saved(2877));
  const expected = [];
  for (const height of [2879, 2880, 2881]) {
    const reads = run(path, 'save', height);
    assert.equal(reads[0], expected.at(-1)?.height ?? 2877);
    expected.push(saved(height));
    assert.deepEqual(advances(w), expected);
    await check(w, false);
  }
  run(path, 'lane');
  await check(w, false, 2);
  assert.deepEqual(run(path, 'save'), [2881]);
  assert.deepEqual(proofs(w), proofs(baseline));
  assert.deepEqual(handoff(w).proofStart, saved(2877));
  assert.deepEqual(run(path).reads, []);
  await check(w, true);
});

const changes = {
  genesisHash: txHash, height: 2878, hash: txHash, refreshBlocks: saved(2880).refreshBlocks, digest: txHash,
};
const partial = ({ genesisHash, height, hash }) => ({ genesisHash, height, hash });

test('each damaged advance and a partial row restart at the saved payment start', async t => {
  const stopped = directory(t);
  run(stopped, 'save', 2879);
  for (const field of [...Object.keys(changes), 'partial']) {
    const path = directory(t);
    cpSync(stopped, path, { recursive: true });
    const w = world(t, path);
    const [record] = advances(w);
    assert.deepEqual(record, saved(2879));
    replace(w, progress, field === 'partial' ? partial(record) : { ...record, [field]: changes[field] });
    await check(w, false);
    const result = run(path);
    assert.equal(result.reached, null, field);
    assert.deepEqual(result.reads, [2877], field);
    assert.equal(result.continuation, 1);
    await check(w, true);
  }
});

test('an unreadable payment start allows seller continuation and holds audit with a reason', async t => {
  const path = directory(t);
  run(path, 'save', 2879);
  const w = world(t, path), id = idOf(w);
  const original = handoff(w), before = w.get(id);
  const { observation, verifiedAt } = w.coordinates.get(id);
  replace(w, progress, { ...saved(2879), digest: txHash });
  w.ops.record(id, inclusion, { ...proof, txHash: 'e'.repeat(64) });
  for (const [field, value] of Object.entries(changes)) {
    replace(w, 'payment_handoff', { ...original, proofStart: { ...original.proofStart, [field]: value } });
    const answer = run(path);
    assert.equal(answer.continuation, 1, field);
    assert.deepEqual(answer.reads, [], field);
    // A missing block proof keeps the single-node observation and its limits.
    assert.deepEqual(answer.verification, {
      ...observation, verifiedAt, observationScope: 'single-rpc', finality: 'not-established',
      attribution: 'tuple-only', fulfillment: 'not-triggered', nativeNonceResolved: false,
      nativeReadback: 'unavailable',
      nextStep: 'Native source reconciliation is unavailable in this host. Reconcile the retained journal in the original qualified host.',
      outcome: 'not-proven', reason: PAYMENT_NODE_ONLY,
    });
    await check(w, false);
    assert.deepEqual(w.get(id), before);
  }
  await w.look(id);
  assert.match(w.stats.warnings[0][1], /saved payment start/);
  replace(w, 'payment_handoff', original);
  assert.deepEqual(run(path).reads, [2877]);
  await check(w, true);
});

test('two processes resume the same payment and release the lane once', async t => {
  const path = directory(t);
  run(path, 'save', 2879);
  const w = world(t, path);
  const children = [1, 2].map(() => fork(worker, [path, 'race', String(target)], { silent: true, execArgv: [...process.execArgv, '--import', privateBuild] }));
  t.after(() => children.forEach(child => { if (child.exitCode === null) child.kill(); }));
  const exits = children.map(child => once(child, 'close'));
  const outputs = ['', ''];
  children.forEach((child, i) => child.stdout.on('data', data => { outputs[i] += data; }));
  await Promise.all(children.map((child, i) => Promise.race([once(child, 'message'), exits[i].then(() => assert.fail('early exit'))])));
  await check(w, false);
  children.forEach(child => child.send('go'));
  for (const result of await Promise.all(exits)) assert.deepEqual(result, [0, null]);
  for (const output of outputs) {
    const answer = JSON.parse(output);
    assert.deepEqual(answer.reached, saved(2879));
    assert.deepEqual(answer.reads, [2879]);
  }
  await check(w, true);
});

test('the host requires whole payment records before selecting a checkpoint', async () => {
  const start = saved(2877), advance = saved(2879);
  let row = start;
  const checks = paymentProofChecks({ chain, signing, readCheckedBlock: () => row }, {
    ...evidence, provePayment: ({ start }) => start.checkpoint.height,
  });
  assert.deepEqual(checks.proofStart(), start);
  const request = { proofStart: start, reached: advance, txHash, blockNumber: target };
  assert.equal(await checks.provePayment(request), 2879);
  for (row of [partial(start), { ...start, digest: txHash }, { ...start, refreshBlocks: [] }]) {
    assert.equal(checks.proofStart(), null);
    assert.equal((await checks.provePayment({ ...request, proofStart: row })).state, 'not-checked');
  }
  assert.equal(await checks.provePayment({ ...request, reached: partial(advance) }), 2877);
});
