import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalize, DACS_STANDARD_PIN, sha256Hex } from '@kynesyslabs/dacs';
import { PHASE1_MODULE_VERSIONS, PHASE1_PROFILE_REVISION } from '@kynesyslabs/dacs/ingress/v1';
import { loadRecoveryStart } from './helpers/seller-recovery-profile.mjs';

await loadRecoveryStart();
const { buyer, NOW } = await import('./helpers/protocol-fixture.mjs');
const { job, openWorld } = await import('./helpers/unpaid-reservation-world.mjs');

const id = job();
const bytes = Buffer.from(canonicalize({ payload: { jobId: id }, signature: 'fixture' }));
const saved = { bytes, hash: sha256Hex(bytes), policyDigest: sha256Hex('policy') };
const admission = { jobId: id, party: buyer.claim, role: 'buyer', admittedAt: NOW,
  pin: { base: DACS_STANDARD_PIN, revision: PHASE1_PROFILE_REVISION, modules: PHASE1_MODULE_VERSIONS } };

test('a lost buyer admission keeps the expired allocation until the original proof is restored', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'expired-admission-'));
  let w;
  t.after(() => { w?.close(); rmSync(dir, { recursive: true, force: true }); });
  const open = async age => {
    w?.close();
    w = await openWorld(dir, { single: true, age });
  };
  const sweep = (startup = false) => w.admission.sweep({ startup });
  const set = value => assert.equal(w.db.prepare('UPDATE kit_saved_requests SET admission = ? WHERE job = ?')
    .run(value, id).changes, 1);
  const held = () => {
    assert.equal(w.allocation(id).state, 'live');
    assert.equal(w.releases(id), 0);
    assert.equal(w.admission.fitsNewPurchase(), false);
  };
  await open(0);
  await w.acceptProfile(id, saved, admission);
  await open(299999);
  await sweep();
  assert.equal(w.row(id).state, 'admitted');
  held();
  set(null);
  await open(300000);
  await sweep();
  held();
  await open(300001);
  await sweep(true);
  held();
  set(canonicalize({ ...admission, admittedAt: NOW + 1 }));
  await sweep();
  held();
  set(canonicalize(admission));
  await sweep();
  assert.equal(w.row(id).state, 'aborted');
  assert.equal(w.row(id).compensation.proof, 'no-effect');
  assert.equal(w.allocation(id).state, 'released');
  assert.equal(w.releases(id), 1);
  const released = w.allocation(id);
  await sweep();
  await open(300002);
  await sweep(true);
  assert.deepEqual(w.allocation(id), released);
  assert.equal(w.releases(id), 1);
  assert.equal(w.admission.fitsNewPurchase(), true);
  await w.start(job(2));
  assert.equal(w.allocation(job(2)).state, 'live');
});
