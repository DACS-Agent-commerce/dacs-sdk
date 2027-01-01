import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// These orders are written by the private build, so it is chosen before the SDK is loaded.
await import('../../../test/wire/privateProfile.mjs');
const { api, at, world } = await import('./helpers/two-sided-service.mjs');
const { createEphemeralWallet } = await import('./fixtures/wallet.mjs');

test('a damaged check marker cannot turn an elapsed two-sided purchase into an ordinary expiry', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'expiry-marker-'));
  const file = join(dir, 'purchases.sqlite');
  const parties = { buyer: createEphemeralWallet(), seller: createEphemeralWallet() };
  let w = world(null, file, { parties });
  t.after(() => { w.db.close(); rmSync(dir, { recursive: true, force: true }); });
  const row = w.seed('agreement_pending', { end: at });
  const { token } = w.request;
  // An order that still waits for its Agreement has no seller commitment; the startup check refuses such a pair.
  w.db.prepare("UPDATE operations SET state = json_set(json_remove(state, '$.protocol.commitment', '$.protocol.agreement'), '$.protocol.stage', 'agreement-signing') WHERE id = ?").run(row.id);
  const reopen = () => {
    w.db.close();
    w = world(null, file, { parties, reopen: true });
    w.request = w.requestFor(row.id);
  };
  const act = () => w.service.portalOperation(row.id, token);
  const expiries = () => w.ops.history(row.id).filter(event => event.type === 'expired').length;
  w.db.prepare("UPDATE operations SET terms = json_set(terms, '$.protocol.partyCheck', NULL) WHERE id = ?").run(row.id);
  for (let i = 0; i < 2; i++) {
    w.proof = false;
    assert.throws(act, { code: 'unresolved_payment' });
    assert.equal(w.get().status, 'agreement_pending');
    assert.equal(expiries(), 0);
  }
  // Startup separately rejects the changed terms hash, before opening a service.
  assert.throws(() => api.createPurchaseService(w.options), { code: 'previous_purchase_open' });
  assert.equal(expiries(), 0);

  w.db.prepare('UPDATE operations SET terms = ? WHERE id = ?').run(JSON.stringify(row.terms), row.id);
  reopen();
  w.proof = false;
  assert.equal(act().status, 'agreement_pending');
  await assert.rejects(w.prepare(), { code: 'unpaid_purchase_account_limit' });
  w.proof = true;
  assert.equal(act().status, 'expired');
  assert.equal(act().status, 'expired');
  reopen();
  assert.equal(act().status, 'expired');
  assert.equal(expiries(), 1);
  assert.equal((await w.prepare()).created, true);
});
