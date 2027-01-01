import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { blocks, changeSource, faults, genesisHash, payments, point, release, signing } from
  '../../../test/substrate/fixtures/validator-change-chain.mjs';
import { checksAt } from './helpers/checked-block-source.mjs';

const { jobId, world } = await checksAt(release);
const { catchUp, provePayment, startFor } = await import('@kynesyslabs/dacs/evidence');
const { advanceStart } = await import('../../../dist/substrate/evidence/start.js');
const proofStart = advanceStart(startFor({ genesisHash }, signing, null), [blocks[0]]);

function open(t, finalResultFrom, fault) {
  const path = mkdtempSync(join(tmpdir(), 'validator-change-'));
  const w = world(path, { parts: { catchUp, provePayment }, provider: { nodeSource: changeSource(fault), recordProof: { finalResultFrom } } });
  t.after(async () => { await w.close(); rmSync(path, { recursive: true, force: true }); });
  return w;
}

for (const { name, finalResultFrom, ...claim } of payments) {
  const listed = (t, fault) => open(t, finalResultFrom, fault).wire.agent.listed({ jobId, ...claim, proofStart, onReached: assert.fail });
  test('the seller proves a payment ' + name, async t => assert.equal(await listed(t), true));
  for (const fault of faults) test('the seller still refuses a payment ' + name + ' with ' + fault, async t => {
    assert.equal(await listed(t, fault), false);
  });
}

test('the seller reads on to a newest block with a validator change', async t => {
  const w = open(t, 'not-active');
  w.addBuyer();
  await w.wire.recover();
  await w.work.drain();
  const row = w.db.prepare('SELECT height, hash FROM checked_blocks WHERE genesis_hash = ?').get(genesisHash);
  assert.deepEqual(row, point(blocks[2]));
});
