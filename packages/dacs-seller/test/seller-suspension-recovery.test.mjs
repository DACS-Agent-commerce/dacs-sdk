// The suspension consult of a CREATE pass that carries more than its own operation: an explicit resume's pass and the other
// operation ids it depends on, read under the kit fence before its work, through the production session's runCreate.
import test from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { privateDataDirectory } from './helpers/seller-node-wallet-world.mjs';
import { walletSessionWorld } from './helpers/seller-wallet-session-world.mjs';

const { createStopCheck } = await import('../src/kill-switch.mjs');
const { suspensionState } = await import('../src/dacs/operation-suspension.mjs');

const SUSPENDED = { code: 'seller_stopped', cause: 'operation_suspended' };
const REQUEST_HASH = 'c'.repeat(64);

/**
 * The production session finalized over the real KILL check of a private data directory. `pass(operationId, input, work)` runs
 * the port's runCreate for a job-resume pass of `operationId` with `input` (`resume`, `suspensionOf`) added; `stop(operationId)`
 * has a pass of that id observe KILL at its EB2, then removes KILL; `world.restart()` restarts the host's stages over the same files.
 */
async function suspensionWorld(t) {
  const directory = privateDataDirectory(t), kill = join(directory, 'KILL');
  const world = await walletSessionWorld(t, { directory, stopped: createStopCheck(directory) });
  await world.finalize();
  const pass = (operationId, input, work) => world.port.runCreate({ operationId, lane: 'seller-wallet', operationClass: 'job-resume', currentAuthorization: () => true, ...input }, work);
  return { world, directory, pass,
    async stop(operationId) {
      writeFileSync(kill, '');
      try { await assert.rejects(pass(operationId, {}, async () => {}), { code: 'seller_stopped' }); } finally { rmSync(kill, { force: true }); }
    } };
}

test('a CREATE pass given a verified resume input and associated suspension ids consults its own id and each associated id before work, and a suspended associated id refuses it', async (t) => {
  const s = await suspensionWorld(t);
  const own = 'demo/artifact/TEST-resumed', publication = 'demo/artifact/TEST-publication', signature = 'payment-evidence-sign-TEST', send = 'payment-evidence-send-TEST';
  const resume = { requestHash: REQUEST_HASH, operationId: own };
  let works = 0;
  const work = async () => { works += 1; return 'resumed'; };
  await s.stop(publication);
  await assert.rejects(s.pass(own, { resume, suspensionOf: [publication] }, work), SUSPENDED, 'its one associated id is suspended');
  await assert.rejects(s.pass(own, { resume, suspensionOf: [signature, publication] }, work), SUSPENDED, 'the second of two associated ids is suspended');
  await s.world.restart();
  await assert.rejects(s.pass(own, { resume, suspensionOf: [publication] }, work), SUSPENDED, 'still refused after a restart');
  // The pass's own id is consulted beside its associated ids.
  const stoppedOwn = 'demo/artifact/TEST-own-stopped';
  await s.stop(stoppedOwn);
  await assert.rejects(s.pass(stoppedOwn, { resume: { requestHash: REQUEST_HASH, operationId: stoppedOwn }, suspensionOf: [signature] }, work), SUSPENDED, 'its own id is suspended');
  assert.equal(works, 0, 'no refused pass ran its work');
  // A clear pair lets the unchanged resume pass run once.
  assert.equal(await s.pass(own, { resume, suspensionOf: [signature, send] }, work), 'resumed');
  assert.equal(works, 1);
  assert.deepEqual((await suspensionState(s.directory)).map((item) => item.operationId).sort(), [publication, stoppedOwn].sort(), 'only the stopped operations are suspended');
  // The list names one or two operation ids; anything else is refused before the fence.
  for (const suspensionOf of [[], [signature, send, publication], [''], 'TEST']) {
    await assert.rejects(s.pass(own, { resume, suspensionOf }, work), { code: 'eb_operation_invalid' }, JSON.stringify(suspensionOf));
  }
  assert.equal(works, 1);
});
