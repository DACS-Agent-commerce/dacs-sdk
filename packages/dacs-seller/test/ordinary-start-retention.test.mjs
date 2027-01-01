import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalize } from '@kynesyslabs/dacs';
import { loadRecoveryStart } from './helpers/seller-recovery-profile.mjs';

await loadRecoveryStart();
const { FIXTURE_PROFILE } = await import('./helpers/wire-authority-fixture.mjs');
const { ordinaryStarts } = await import('./helpers/ordinary-start.mjs');

test('a new begin three hours later leaves the earlier ordinary answer, key and report intact', async t => {
  const w = await ordinaryStarts(t);
  const { body } = await w.begin(1);
  const marked = (await w.begin(5)).body, broken = (await w.begin(6)).body;
  w.saveProfile(marked.scope.jobId, canonicalize(FIXTURE_PROFILE));
  w.saveProfile(broken.scope.jobId, '{');
  const check = () => {
    assert.equal(w.row(broken.requestId)?.state, 'completed');
    assert.equal(w.row(body.requestId)?.state, 'completed');
    assert.ok(w.sessions().state(body.scope.jobId));
    assert.ok(w.sessions().reports().items.some(r => r.jobId === body.scope.jobId));
  };
  w.sessions().sweep();
  w.advance(10_800_000 - 1);
  await w.begin(2);
  check();
  assert.ok(w.row(marked.requestId));
  w.advance(1);
  await w.begin(3);
  check();
  assert.equal(w.row(marked.requestId), undefined);
  assert.equal(w.sessions().state(marked.scope.jobId), null);
  assert.ok(!w.sessions().reports().items.some(r => r.jobId === marked.scope.jobId));
  await w.reopen();
  await w.begin(4);
  check();
});
