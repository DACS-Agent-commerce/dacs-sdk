import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createReadOnlyEvidenceFetch } from '../src/devnet-demo/seller-wallet-session.mjs';
import { setKitOperationGuardForTest } from '../src/kit-operation-guard.mjs';
import { jobId, world } from './helpers/seller-checks-world.mjs';

const NODE = 'https://node.example.com/';

function ownerStub() {
  const calls = [];
  let localChecks = 0;
  const owner = {
    currentLocal() {
      localChecks++;
      return { endpoint: NODE };
    },
    async fetchImpl(url, init) {
      calls.push({ url, init });
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  };
  return { owner, calls, localChecks: () => localChecks };
}

test('F1: evidenceFetch allows only required read-only GET and RPC POST calls', async () => {
  const stub = ownerStub();
  const evidenceFetch = createReadOnlyEvidenceFetch(stub.owner);

  const getRes = await evidenceFetch(`${NODE}storage-program/abc123`, { method: 'GET' });
  assert.equal(getRes.status, 200);
  assert.equal(stub.calls[0].init.method, 'GET');
  assert.equal(stub.calls[0].init.redirect, 'error');

  for (const message of ['getFinalizedHead', 'getBlockSegment', 'getValidatorSet', 'getTransactionProof', 'getStorageProof']) {
    const body = JSON.stringify({ method: 'nodeCall', params: [{ message }] });
    const res = await evidenceFetch(NODE, { method: 'POST', body });
    assert.equal(res.status, 200, message);
  }

  const identityBody = JSON.stringify({ method: 'gcr_routine', params: [{ method: 'getIdentities', params: ['0x01'] }] });
  const idRes = await evidenceFetch(NODE, { method: 'post', body: identityBody });
  assert.equal(idRes.status, 200);
  assert.equal(stub.calls.length, 7);
  assert.equal(stub.localChecks(), 7);
  for (const call of stub.calls) assert.equal(call.init.redirect, 'error');
});

test('F1: evidenceFetch refuses non-read HTTP methods, arbitrary POST bodies, bad paths and Request objects', async () => {
  const stub = ownerStub();
  const evidenceFetch = createReadOnlyEvidenceFetch(stub.owner);

  const refused = [
    ['PUT', NODE, { method: 'PUT', body: '{}' }],
    ['DELETE', NODE, { method: 'DELETE' }],
    ['PATCH', NODE, { method: 'PATCH', body: '{}' }],
    ['HEAD', `${NODE}storage-program/abc123`, { method: 'HEAD' }],
    ['GET wrong path', `${NODE}other`, { method: 'GET' }],
    ['GET nested path', `${NODE}storage-program/a/b`, { method: 'GET' }],
    ['GET with query', `${NODE}storage-program/a?x=1`, { method: 'GET' }],
    ['GET with body', `${NODE}storage-program/a`, { method: 'GET', body: '{}' }],
    ['POST wrong path', `${NODE}broadcast`, { method: 'POST', body: JSON.stringify({ method: 'nodeCall', params: [{ message: 'getFinalizedHead' }] }) }],
    ['POST disallowed nodeCall', NODE, { method: 'POST', body: JSON.stringify({ method: 'nodeCall', params: [{ message: 'broadcast' }] }) }],
    ['POST disallowed gcr_routine', NODE, { method: 'POST', body: JSON.stringify({ method: 'gcr_routine', params: [{ method: 'updateIdentity', params: [] }] }) }],
    ['POST raw tx', NODE, { method: 'POST', body: JSON.stringify({ method: 'sendRawTransaction', params: ['0xdead'] }) }],
    ['POST extra key', NODE, { method: 'POST', body: JSON.stringify({ method: 'nodeCall', params: [{ message: 'getFinalizedHead' }], extra: 1 }) }],
    ['POST non-JSON', NODE, { method: 'POST', body: 'not-json' }],
    ['POST missing body', NODE, { method: 'POST' }],
    ['wrong origin', 'https://other.example.com/storage-program/abc', { method: 'GET' }],
    ['Request object', new Request(`${NODE}storage-program/abc`), {}],
  ];

  for (const [label, input, init] of refused) {
    await assert.rejects(() => evidenceFetch(input, init), { code: 'evidence_fetch_refused' }, label);
  }
  assert.equal(stub.calls.length, 0);
});

test('F2: readVetPair checks assertKitOperationAdmitted before reading store or taking locks', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'TEST-f2-guard-'));
  let reads = 0;
  const w = world(directory, {
    provider: {
      policyDigest: 'b'.repeat(64),
      vetStore: {
        read() {
          reads++;
          return null;
        },
        entries() {
          assert.fail('must not scan unrelated contexts');
        },
      },
    },
  });
  t.after(async () => {
    setKitOperationGuardForTest('testnet-tp1');
    await w.close();
    await rm(directory, { recursive: true, force: true });
  });

  setKitOperationGuardForTest('off');
  await assert.rejects(
    w.wire.agent.readVetPair({ jobId, context: { input: { jobId } } }, { signal: w.stop.signal }),
    { code: 'kit_operation_guard_off', entry: 'twoSidedHost.readVetPair' },
  );
  assert.equal(reads, 0);
});
