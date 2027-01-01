import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { paymentProgressStatus } from '@kynesyslabs/dacs/evidence';
import { connect, testBuyer } from './helpers/approval-world.mjs';

test('a measured Pay retry keeps its own proof start and blocks a second purchase across restart', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'approval-handoff-'));
  const path = join(dir, 'orders.sqlite'), buyer = testBuyer(randomBytes(32));
  let w;
  t.after(() => {
    if (w?.db.isOpen) w.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  w = await connect(path, buyer);
  const { id, terms } = w.seed(), input = w.step(id);
  w.config.measured = false;
  await assert.rejects(w.send(input), { code: 'payment_margin_unmeasured' });
  assert.equal(w.claims(id).length + w.signed.length + w.sends.length, 0);
  w.config.measured = true;
  await w.send(input);
  assert.equal(w.sends.length, 1);
  const handoffs = () => w.ops.history(id).filter(e => e.type === 'payment_handoff');
  const before = handoffs();
  assert.equal(before.length, 1);
  assert.equal(paymentProgressStatus({ genesisHash: terms.domain.chainIdentity }, before[0].data.proofStart), 'whole');

  w.db.close();
  w = await connect(path, buyer);
  await assert.rejects(w.send(input), { code: 'challenge_replayed' });
  const next = w.seed('awaiting_approval', {}, 'next');
  await assert.rejects(w.send(w.step(next.id)), { code: 'unresolved_payment' });
  assert.equal(w.coordinates.get(next.id), null);
  assert.equal(w.signed.length + w.sends.length, 0);
  assert.deepEqual(handoffs(), before);
});
