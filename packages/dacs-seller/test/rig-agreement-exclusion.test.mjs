import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { withRigProfile } from '@kynesyslabs/dacs/rig';
import { makeProfile } from '../../../scripts/rig/make-profile.mjs';
import { createSellerTransportStore, sellerStoreInternals } from '../src/dacs/seller-transport-auth.mjs';
import { JOBS } from './helpers/d5-policy-fixtures.mjs';
import { PUBLIC_PROFILE } from './helpers/wire-authority-fixture.mjs';
import { activationHeight, replacement, signed, windowProof } from './helpers/agreement-exclusion.mjs';
import { fakeNode, silentStderr } from './helpers/rig-test-fixture.mjs';

async function profile(t) {
  const node = await fakeNode(t, {}, { generate: false });
  node.info.forks.signatureDomain.activationHeight = activationHeight;
  await makeProfile(node.options);
  return node;
}

test('a used number frees nothing on any node version, and only a complete room-10 proof frees the place', async t => {
  const node = await profile(t);
  const complete = { resultCommittedInBlock: 105, checkedThroughBlock: 105 };
  const used = [
    ['window open on room-10', replacement(104, complete, { head: 115, room10: true })],
    ['room-10 inactive', replacement(104, complete, { head: 116, room10: false })],
    ['0.9.8 node', replacement(104, complete, { head: 116, version: '0.9.8', room10: false })],
    ['unknown node', replacement(104, complete, { head: 116, version: 'unknown', room10: true })],
  ];
  const early = windowProof({ head: 115, through: 115, usedBlock: 104 });
  const shortThrough = windowProof({ head: 116, through: 115, usedBlock: 104 });
  const ready = windowProof({ head: 116, through: 116, usedBlock: 104 });
  await withRigProfile(node.options.out, async () => {
    for (const [name, tx] of used) assert.equal(await tx.read(signed), null, name);
    assert.equal(await early.read(signed), null, 'head one block too early');
    assert.equal(await shortThrough.read(signed), null, 'checkedThroughBlock one block too early');
    assert.deepEqual(await ready.read(signed), ready.proof);
  }, silentStderr());
  for (const [name, tx] of used) assert.equal(await tx.read(signed), null, name);
  assert.equal(await early.read(signed), null, 'head one block too early');
  assert.equal(await shortThrough.read(signed), null, 'checkedThroughBlock one block too early');
  assert.deepEqual(await ready.read(signed), ready.proof);
});

test('the buyer place stays held until the room-10 window proof completes and closes once across process exits', async t => {
  const node = await profile(t);
  // The request route normally retains the purchase profile before the worker saves its first session.
  const dir = join(node.dir, 'transport');
  await mkdir(dir, { mode: 0o700 });
  const transport = createSellerTransportStore({ path: join(dir, 'transport.sqlite') });
  try {
    const { transaction, keepPurchaseProfileWithin } = sellerStoreInternals(transport);
    transaction(() => keepPurchaseProfileWithin(JOBS[0], PUBLIC_PROFILE));
  } finally { transport.close(); }
  const worker = fileURLToPath(new URL('./helpers/agreement-exclusion-restart.mjs', import.meta.url));
  for (const step of ['reserve', 'incomplete', 'final', 'reopen']) {
    const child = spawnSync(process.execPath, [worker, node.options.out, join(node.dir, 'state'), step], { encoding: 'utf8' });
    assert.ifError(child.error);
    assert.equal(child.signal ?? child.status, step === 'reopen' ? 0 : 'SIGKILL', step + '\n' + child.stderr);
  }
});
