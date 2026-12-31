import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { directory, edit, paths, state, transport } from '../../packages/dacs-client/test/helpers/purchase-start-files.mjs';
import { readRows } from './released-purchase.mjs';
import { buildWriter, copyStore, program, releasedPayment } from './profile-build.mjs';
import { checkStart } from './profile-start.mjs';

function damage(file, sql) {
  const record = edit(file, db => db.prepare(sql).get().record);
  const bytes = readFileSync(file), offset = bytes.indexOf(record.slice(0, 64));
  assert.ok(offset > 0 && bytes[offset] === 123);
  bytes[offset] ^= 1;
  writeFileSync(file, bytes);
  assert.ok(edit(file, db => db.prepare(sql).get().record) === 'z' + record.slice(1));
}

test('one damaged byte holds a purchase; the seller start leaves its delivery to its reader', t => {
  const { buyer, host, file } = releasedPayment(t);
  checkStart('seller', host);
  damage(file, 'SELECT state AS record FROM operations');
  damage(state(host), 'SELECT value AS record FROM seller_jobs');
  checkStart('buyer', buyer, true, true);
  checkStart('seller', host);
});

async function interrupted(t, writer, root, stage) {
  const buyer = join(root, 'buyer'), host = join(root, 'seller'), [file] = paths(buyer);
  // Use rollback journals on the closed copy, as in the released snapshot.
  if (stage === 'finished') edit(file, db => db.exec('PRAGMA journal_mode = DELETE'));
  await t.test('buyer before interruption', () => checkStart('buyer', buyer, true));
  await t.test('seller before interruption', () => checkStart('seller', host));
  const files = [file, transport(host)], beforeWrite = files.map(readRows);
  program(writer, root, 'interrupt', stage, true);
  for (const path of files) assert.ok(statSync(path + '-journal').size > 0);
  checkStart('buyer', buyer, true);
  checkStart('seller', host);
  program(writer, root, 'recover', stage);
  for (const path of files) assert.equal(existsSync(path + '-journal'), false);
  assert.deepEqual(files.map(readRows), beforeWrite);
  await t.test('buyer after recovery', () => checkStart('buyer', buyer, true));
  await t.test('seller after recovery', () => checkStart('seller', host));
}

test('purchases from the pinned writer', async group => {
  const writer = buildWriter(group);
  await group.test('both stores preserve interrupted transactions until recovery', t => interrupted(t, writer, releasedPayment(t).root, 'paid'));

  await group.test('a purchase reopens with its writer and the installed profile at each saved step', async t => {
    for (const stage of ['paid', 'finished', 'handed', 'approved', 'prepared', 'cancelled', 'empty']) {
      await t.test(stage, async child => {
        const root = directory(child);
        program(writer, root, 'write', stage, true);
        // Before the handoff nothing was given to the wallet, so a later version can prove that nothing was paid.
        // This finished purchase still waits for the seller's evidence record, which a later version reads first.
        await child.test('buyer startup', () => checkStart('buyer', join(root, 'buyer'), ['handed', 'paid', 'finished'].includes(stage)));
        await child.test('seller startup', () => checkStart('seller', join(root, 'seller')));
        if (stage === 'finished') {
          await child.test('one damaged byte holds a finished buyer purchase', async c => {
            const buyer = join(copyStore(c, root), 'buyer');
            await c.test('buyer before damage', () => checkStart('buyer', buyer, true));
            damage(paths(buyer)[0], 'SELECT state AS record FROM operations');
            checkStart('buyer', buyer, true, true);
          });
          await child.test('an interrupted write holds a finished purchase until recovery', c => interrupted(c, writer, copyStore(c, root), stage));
        }
        await child.test('installed program', c => program(process.cwd(), copyStore(c, root), 'resume', stage));
        await child.test('original writer', () => program(writer, root, 'resume', stage));
      });
    }
  });

  await group.test('the released payment finishes from its retained report after refusal', t => {
    const { root, buyer } = releasedPayment(t);
    checkStart('buyer', buyer, true);
    program(writer, root, 'resume', 'paid');
  });
});
