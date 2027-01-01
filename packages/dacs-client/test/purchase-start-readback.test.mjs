import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { backup, DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';

test('direct buyer readback checks the retained purchase before taking a journal lease', async t => {
  const hooks = registerHooks({ resolve(name, context, next) {
    if (name !== '@kynesyslabs/dacs/wire' || !/\/(buyer-start|durable-journal)\.mjs$/.test(context.parentURL)) return next(name, context);
    const source = `export * from '${next(name, context).url}'; export const TP1_PROFILE_REVISIONS = Object.freeze([]);`;
    return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) };
  } });
  t.after(() => hooks.deregister());
  const { world, purchase } = await import('./helpers/unpaid-world.mjs');
  const { directory, paths, openBuyerRefusal } = await import('./helpers/purchase-start-files.mjs');
  const { composeTestnetBuyer, openBuyerReadback, openBuyerState } = await import('../../../scripts/testnet-buy/buyer.mjs');
  const w = world(t), stateDir = directory(t);
  const order = purchase(w, 'payment_handoff');
  const refusal = openBuyerRefusal(order.id);
  const [file, journal] = paths(stateDir);
  await backup(w.db, file);
  const source = new DatabaseSync(join(w.dir, 'journal.sqlite'), { readOnly: true });
  try { await backup(source, journal); } finally { source.close(); }

  let reads = 0;
  const fsOps = { async open() { reads++; throw new Error('test read'); } };
  const options = { stateDir, mode: 'readback', twoSided: true, paymentInclusionMarginMs: 180_000, now: Date.now, fsOps };
  await assert.rejects(composeTestnetBuyer(options), refusal);
  await assert.rejects(openBuyerReadback(options), refusal);
  assert.equal(reads, 0);
  await assert.rejects(openBuyerState(options), { code: 'handoff_secret_invalid' });
  assert.equal(reads, 1);
});
