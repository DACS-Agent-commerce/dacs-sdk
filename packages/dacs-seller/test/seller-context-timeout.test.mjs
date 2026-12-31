import { once } from 'node:events';
import { Worker, workerData } from 'node:worker_threads';
import test from 'node:test';
import assert from 'node:assert/strict';
import { savedEvaluationFor } from '../src/dacs/seller-context-route.mjs';
import { contextWireWorld, directed, T0 } from './helpers/context-wire-world.mjs';

// As in phase 0, a provider failure before any Vet write ends an ordinary order at once. A two-sided one keeps its place.
for (const [mode, code, expired, ends] of [
  ['directed', 'counterparty_vet_unavailable', true, false],
  ['directed', 'provider_failed', false, false],
  ['ordinary', 'counterparty_vet_unavailable', false, true],
  ['ordinary', 'counterparty_vet_unavailable', true, true],
  ['delegated', 'counterparty_vet_unavailable', false, true],
  ['delegated', 'counterparty_vet_unavailable', true, true],
  ['ordinary', 'provider_failed', false, true],
]) {
  const name = `${mode} ${code} ${expired ? 'at expiry' : 'before expiry'} ${ends ? 'ends' : 'keeps'} the admission`;
  if (workerData && workerData !== name) continue;
  test(name, async t => {
    // The SDK selects its wire at module load. Leave ordinary cases on the released build.
    if (mode === 'directed' && !workerData) {
      const profile = new URL('../../../test/wire/privateProfile.mjs', import.meta.url).href;
      // Keep the worker's test output for diagnostics without reporting its case twice.
      const worker = new Worker(new URL(import.meta.url), {
        workerData: name, execArgv: [...process.execArgv.filter(flag => flag === '--experimental-vm-modules' || flag.startsWith('--import=')), '--import', profile],
        stdout: true, env: { ...process.env, NODE_TEST_CONTEXT: '' },
      });
      let output = '';
      worker.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
      assert.deepEqual(await once(worker, 'exit'), [0], output);
      assert.ok(output.includes(name), output);
      return;
    }
    const w = await contextWireWorld(t), delegated = mode === 'delegated';
    const lifetimeMs = 20_000;
    const request = await w.startContext({ signOptions: { delegated }, delegation: w.delegationFor({ lifetimeMs }) });
    w.behaviour.savedEvaluation = savedEvaluationFor({ store: w.store });
    const send = mode === 'directed' ? directed(w, ({ session }) => {
      w.admission.keepVetOperation(session.job, 'TEST-vet-' + session.job);
    }) : w.post;
    w.behaviour.provider = () => {
      const end = delegated ? T0 + lifetimeMs : w.challengeOf(request.nonce).expiresAt;
      w.state.time = expired ? end : end - 1;
      throw Object.assign(new Error('provider stopped'), { code });
    };
    const answer = await send(request);
    await w.settleJob();
    assert.equal(answer.status, 503, answer.text);
    assert.deepEqual([w.counts.resolves, w.counts.vetWrites, w.completions.length], [1, 0, 0]);
    assert.equal(w.admission.vetOperation(request.scope.jobId), mode === 'directed' ? 'TEST-vet-' + request.scope.jobId : null);
    assert.deepEqual([w.rowOf().state, w.openHolds().length], ends ? ['aborted', 0] : ['running', 1]);
  });
}
