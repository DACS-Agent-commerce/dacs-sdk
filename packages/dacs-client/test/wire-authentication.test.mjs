import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_DOMAINS, DACS_SELLER_HTTP_PATHS, createExplicitResumeLedger, verifyExplicitCreateResume, wireRequestHash } from '@kynesyslabs/dacs/wire';
import { world, request } from './helpers/wire-client-fixture.mjs';

test('wire authentication signs the kept job and purchase profile', async (t) => {
  const w = await world(t);
  const signed = await request(w);
  assert.equal(signed.payload.jobId, w.job.jobId);
  assert.deepEqual(signed.payload.profile, w.binding.profile);
  assert.deepEqual(w.state.signs, [Buffer.from(DACS_SELLER_HTTP_DOMAINS.request + canonicalize(signed.payload))]);
});

test('wire authentication refuses every route that needs commitment evidence before signing, because it takes none', async (t) => {
  const w = await world(t);
  const { payments, bundleRequest, bundleCountersignature, bundleBuyerCopy } = DACS_SELLER_HTTP_PATHS;
  for (const path of [payments, bundleRequest, bundleCountersignature, bundleBuyerCopy]) {
    await assert.rejects(request(w, path), { code: 'continuation_commitment_invalid' }, path);
  }
  assert.equal(w.state.signs.length, 0);
});

test('resumeProof signs the selected authenticated hint scope and refuses a missing scope', async (t) => {
  const w = await world(t);
  const path = DACS_SELLER_HTTP_PATHS.commitments, body = { jobId: w.job.jobId };
  const signed = await w.auth.request(path, body, JSON.stringify(body));
  const scope = { operationId: 'TEST-retained-operation', lane: 'TEST-seller-wallet-lane', hash: 'e'.repeat(64) };
  const opened = await verifyExplicitCreateResume(await w.auth.resumeProof(signed, { scope }),
    { binding: w.binding, local: w.local, request: signed.payload, delegation: w.delegation.payload, time: w.state.time, ledger: createExplicitResumeLedger() });
  assert.deepEqual([opened.operationId, opened.lane, opened.hash], [scope.operationId, scope.lane, scope.hash]);
  assert.equal(opened.requestHash, wireRequestHash(signed.payload), 'the scoped proof stays bound to its request');
  const signs = w.state.signs.length;
  for (const guards of [{}, { scope: null }, { scope: {} }, { scope: { ...scope, hash: 'E'.repeat(64) } }, { scope: { ...scope, lane: '' } }]) {
    await assert.rejects(w.auth.resumeProof(signed, guards), { code: 'explicit_resume_invalid' });
  }
  assert.equal(w.state.signs.length, signs, 'nothing is signed for a missing or malformed scope');
});

for (const [label, patch] of [
  ['approval reference', { approvalRef: {} }], ['route proof', { proofForRoute() {} }],
  ['committed route', { committedRoute() {} }], ['unknown option', { extraUnknown: true }],
  ['evidence callback', { evidence: 'invalid' }], ['stop callback', { assertNotStopped: 'invalid' }],
]) test(`wire authentication refuses malformed fixture ${label} before signing`, async (t) => {
  const w = await world(t);
  assert.throws(() => w.signedPeerAuthentication({ ...w.options, ...patch }), TypeError);
  assert.equal(w.state.signs.length, 0);
});

for (const [label, configure] of [
  ['symbol option', (options) => ({ ...options, [Symbol('unknown')]: true })],
  ['inherited options', (options) => Object.create(options)],
  ['non-plain options', (options) => Object.assign(new Date(0), options)],
]) test(`wire authentication refuses fixture ${label} before signing`, async (t) => {
  const w = await world(t);
  assert.throws(() => w.signedPeerAuthentication(configure(w.options)), TypeError);
  assert.equal(w.state.signs.length, 0);
});

test('wire authentication keeps its three-member interface with optional callbacks', async (t) => {
  const w = await world(t);
  let checks = 0;
  const authentication = w.signedPeerAuthentication({ ...w.options, evidence: () => ({}), assertNotStopped: () => { checks++; } });
  assert.deepEqual(Object.keys(authentication).sort(), ['request', 'resumeProof', 'verifyResponse']);
  assert.equal(Object.isFrozen(authentication), true);
  await authentication.request(DACS_SELLER_HTTP_PATHS.proposals, { jobId: w.job.jobId }, JSON.stringify({ jobId: w.job.jobId }));
  assert.ok(checks > 0);
  assert.equal(w.state.signs.length, 1);
});
