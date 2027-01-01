import { once } from 'node:events';
import { Worker, workerData } from 'node:worker_threads';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createWireSellerContextRoute, savedEvaluationFor } from '../src/dacs/seller-context-route.mjs';
import { SellerTransportError } from '../src/dacs/seller-transport-auth.mjs';
import { contextWireWorld, directed, T0 } from './helpers/context-wire-world.mjs';

const timeout = 'counterparty_vet_unavailable';

// Count only the route's reads after the provider fails. Compensation still reads its own evidence.
function sender(w, twoSided, reads) {
  const { now, ledger } = w.routeOptions;
  const routeOptions = {
    ...w.routeOptions,
    now() { if (reads.failed) reads.clock++; return now(); },
    ledger: { ...ledger, retained(nonce) { if (reads.failed) reads.challenge++; return ledger.retained(nonce); } },
  };
  if (twoSided) return directed({ ...w, routeOptions }, ({ session }) => {
    w.admission.keepVetOperation(session.job, 'TEST-vet-' + session.job);
  });
  const wire = w.makeWire({ capacity: w.capacity, reservations: w.coordinator });
  const route = createWireSellerContextRoute({ ...routeOptions, wire });
  return ({ text, header, url }) => route.handleContext({ rawBody: Buffer.from(text), header, method: 'POST', path: url });
}

for (const wrapped of [false, true]) {
  for (const [mode, twoSided, delegated, expired] of [
    ['ordinary before challenge expiry', false, false, false],
    ['ordinary before delegation expiry', false, true, false],
    ['two-sided before expiry', true, false, false],
    ['two-sided at expiry', true, false, true],
  ]) {
    const name = `${mode} receives a ${wrapped ? 'wrapped' : 'direct'} provider timeout`;
    if (workerData && workerData !== name) continue;
    test(name, async t => {
      // The SDK selects its wire at module load. Leave ordinary cases on the released build.
      if (twoSided && !workerData) {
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
      const w = await contextWireWorld(t), lifetimeMs = 20_000;
      const request = await w.startContext({ signOptions: { delegated }, delegation: w.delegationFor({ lifetimeMs }) });
      w.behaviour.savedEvaluation = savedEvaluationFor({ store: w.store });
      const reads = { failed: false, clock: 0, challenge: 0 };
      const send = sender(w, twoSided, reads);
      w.behaviour.provider = () => {
        const end = delegated ? T0 + lifetimeMs : w.challengeOf(request.nonce).expiresAt;
        w.state.time = expired ? end : end - 1;
        reads.failed = true;
        if (wrapped) throw Object.assign(new Error('provider stopped'), { code: timeout });
        throw new SellerTransportError(timeout, 503);
      };
      const answer = await send(request);
      await w.settleJob();
      assert.equal(answer.status, 503, answer.text);
      assert.deepEqual(JSON.parse(answer.text), wrapped
        ? { error: 'operation_uncertain', message: `operation_uncertain (cause: ${timeout})` }
        : { error: timeout, message: timeout });
      assert.deepEqual(reads, { failed: true, clock: 0, challenge: 0 });
      assert.deepEqual([w.counts.resolves, w.counts.vetWrites, w.counts.agreementSignatures, w.completions.length], [1, 0, 0, 0]);
      const slot = w.internals.db.prepare('SELECT state FROM kit_allocations WHERE jobId = ?').get(request.body.scope.jobId);
      assert.equal(w.admission.vetOperation(request.scope.jobId), twoSided ? 'TEST-vet-' + request.scope.jobId : null);
      assert.deepEqual([w.rowOf().state, slot.state, w.openHolds().length, w.counts.releases.length],
        twoSided ? ['running', 'live', 1, 0] : ['aborted', 'released', 0, 1]);
    });
  }
}

if (!workerData) test('an ordinary timeout cannot release a hold with unresolved Vet evidence', async t => {
  const w = await contextWireWorld(t), request = await w.startContext();
  w.behaviour.evidenceKind = 'signed';
  w.behaviour.afterFirstWrite = () => { throw new SellerTransportError(timeout, 503); };
  const answer = await w.post(request);
  await w.settleJob();
  assert.deepEqual([answer.status, answer.body.error], [503, timeout]);
  assert.deepEqual([w.rowOf().state, w.openHolds().length, w.counts.releases.length, w.counts.vetWrites], ['compensating', 1, 0, 1]);
});
