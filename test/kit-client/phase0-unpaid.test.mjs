// An unpaid order that phase 0's own program wrote, opened after a restart by this program. No row of the order is made or changed by hand.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { TP1_PROFILE_REVISIONS } from '@kynesyslabs/dacs/wire';
import { assertBuyerStoreReady } from '../../packages/dacs-client/src/wallet/durable-journal.mjs';
import { digest, directory, edit, inspect, paths, state } from '../../packages/dacs-client/test/helpers/purchase-start-files.mjs';
import { buildWriter, copyStore, program } from './profile-build.mjs';

const PHASE0 = 'b38fa65c9d592700d52a9a57b3bf89bdd1c6e14b';
// Phase 0 ends an unpaid order by a cancel or at its approval limit. Closing before payment came later.
const WAYS = { prepared: ['cancel', 'expire'], awaiting: ['close', 'cancel', 'expire', 'claim'], approved: ['close', 'cancel', 'expire'] };
const startSeller = root => inspect('seller', join(root, 'seller'), Date.now, TP1_PROFILE_REVISIONS);

test('an unpaid order of phase 0 keeps its place until it ends, then the next purchase opens', async group => {
  const writer = buildWriter(group, PHASE0);
  for (const [stage, ways] of Object.entries(WAYS)) await group.test(stage, async t => {
    const root = directory(t);
    program(writer, root, 'write', stage, true);
    await t.test('both sides start again and change nothing', async () => {
      for (let i = 0; i < 2; i++) {
        startSeller(root);
        assert.equal(typeof await assertBuyerStoreReady(...paths(join(root, 'buyer'))), 'function');
      }
    });
    if (stage !== 'prepared') await t.test('the seller start leaves a signature without its signed record to the reader of an ordinary order', c => {
      const copy = copyStore(c, root), file = state(join(copy, 'seller'));
      const row = edit(file, db => db.prepare('SELECT * FROM seller_jobs').get());
      edit(file, db => db.exec('DELETE FROM seller_jobs'));
      // The start check holds two-sided orders only; phase 0 has none.
      const before = digest(copy);
      for (let i = 0; i < 2; i++) startSeller(copy);
      assert.deepEqual(digest(copy), before);
      edit(file, db => db.prepare(`INSERT INTO seller_jobs (${Object.keys(row)}) VALUES (${Object.keys(row).map(() => '?')})`).run(...Object.values(row)));
      startSeller(copy);
    });
    for (const way of ways) await t.test(way, c => {
      const copy = copyStore(c, root);
      program(process.cwd(), copy, 'free-' + way, stage);
      program(process.cwd(), copy, way === 'cancel' ? 'pay-next' : 'next', stage);
    });
    await t.test('phase 0 does the same', c => {
      const cancelled = copyStore(c, root);
      program(writer, cancelled, 'free-cancel', stage);
      program(writer, cancelled, 'next', stage);
      program(writer, copyStore(c, root), 'free-expire', stage);
      if (ways.includes('claim')) program(writer, copyStore(c, root), 'free-claim', stage);
    });
  });
});
