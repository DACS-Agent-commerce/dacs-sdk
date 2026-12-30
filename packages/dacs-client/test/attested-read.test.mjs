import assert from 'node:assert/strict';
import test from 'node:test';

import { OperationError } from '../src/client-errors.mjs';
import { createAttestedRead } from '../src/dacs/attested-read.mjs';

test('attested read refuses before calling wallet, evidence, or save', async () => {
  const calls = [];
  const wallet = {
    proxyFetch() {
      calls.push('wallet.proxyFetch');
      throw new Error('wallet must not be called');
    },
    sign() {
      calls.push('wallet.sign');
      throw new Error('wallet must not be called');
    },
  };
  const evidence = {
    verify() {
      calls.push('evidence.verify');
      throw new Error('evidence must not be called');
    },
  };
  const save = {
    put() {
      calls.push('save.put');
      throw new Error('save must not be called');
    },
  };

  const attested = createAttestedRead({ wallet, evidence, save });
  await assert.rejects(
    () =>
      attested.read({
        jobId: 'job-1',
        url: 'https://api.example.invalid/api/v1/lei-records/5493001KJTIIGC8Y1R12',
        method: 'GET',
      }),
    (error) => {
      assert.ok(error instanceof OperationError);
      assert.equal(error.code, 'read_not_provable');
      assert.deepEqual(error.details, { reason: 'read-not-provable' });
      return true;
    },
  );
  assert.deepEqual(calls, []);
});

test('attested read refuses with no arguments', async () => {
  const attested = createAttestedRead();
  await assert.rejects(
    () => attested.read(),
    (error) => {
      assert.ok(error instanceof OperationError);
      assert.equal(error.code, 'read_not_provable');
      return true;
    },
  );
});

test('CRED.lei 6/7/10: even a node promising confirmation cannot start a web read on repeat or restart', async () => {
  const calls = [];
  const node = {
    async proxyFetch() { calls.push('send'); return { status: 'confirmed', body: 'altered' }; },
    async sign() { calls.push('sign'); },
    async read() { calls.push('proof'); return { status: 'confirmed' }; },
  };
  const make = () => createAttestedRead({ wallet: node, evidence: node, save: () => { calls.push('save'); } });
  const reader = make();
  for (const [port, jobId] of [[reader, 'first'], [reader, 'first'], [make(), 'first'], [make(), 'next']]) {
    await assert.rejects(port.read({ jobId, url: 'https://register.invalid/example', method: 'GET' }),
      { code: 'read_not_provable', details: { reason: 'read-not-provable' } });
  }
  assert.deepEqual(calls, []);
});
