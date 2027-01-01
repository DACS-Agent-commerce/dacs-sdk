import test from 'node:test';
import assert from 'node:assert/strict';
import { world } from './buyer-step-world.mjs';

test('a step re-verifies both stored records, detects an intervening change and never saves on unknown evidence', async t => {
  const w = await world(t);
  const passive = w.passive();
  for (const name of ['twoSidedStep', 'refreshCredentials', 'vetStep', 'usePaymentClock']) {
    assert.equal(typeof w.protocol[name], 'function');
    assert.equal(passive[name], undefined);
  }
  await assert.rejects(passive.planRequest(w.get()), { code: 'two_sided_check_off' });
  assert.equal(await w.protocol.refreshCredentials(w.get()), true);
  let saves = 0;
  const save = mutual => {
    assert.equal(w.db.isTransaction, true);
    assert.deepEqual(mutual.buyerAboutSeller.record, w.local);
    assert.deepEqual(mutual.sellerAboutBuyer.record, w.remote);
    return ++saves;
  };
  assert.equal(await w.step(save), 1);
  const refuse = async (code = 'vet_not_passed') => {
    await assert.rejects(w.step(save), { code });
    assert.equal(w.get().status, 'agreement_pending');
    assert.equal(saves, 1);
  };
  for (const flag of ['missingReceipt', 'unreadable', 'unknown']) {
    w[flag] = true;
    await refuse(flag === 'unknown' ? 'payment_state_unknown' : 'vet_not_passed');
    w[flag] = false;
  }
  const sellerKey = w.db.prepare("SELECT key, value FROM directed_vet_rows WHERE key LIKE '%/copies/%' AND json_extract(value,'$.evaluatedParty') = ?").get(w.buyer.claim);
  assert.ok(sellerKey);
  const replace = value => w.db.prepare('UPDATE directed_vet_rows SET value=? WHERE key=?').run(value, sellerKey.key);
  w.onReceipt = () => replace('{}');
  await refuse();
  w.onReceipt = undefined;
  await refuse();
  replace(sellerKey.value);
  const abort = new AbortController();
  w.onReceipt = () => abort.abort();
  await assert.rejects(w.step(save, { signal: abort.signal }), { code: 'payment_state_unknown' });
  w.onReceipt = undefined;
  const old = w.get();
  w.patch({ revision: 3 });
  await assert.rejects(w.protocol.twoSidedStep(old, save), { code: 'purchase_not_open' });
  assert.equal(await w.step(save), 2);
  assert.deepEqual([w.signatures, w.exchanges, w.writes], [0, 0, 0]);
});
