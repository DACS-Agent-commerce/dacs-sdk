import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { acquirePaymentGuard, finishPaidResume } from '../../scripts/testnet-buy/resume.mjs';

// A delivered price talk names its native terms and keeps its Listing; a fixed price has neither.
const orders = {
  'a fixed price': [{}, {}],
  'a price talk': [{ protocol: { substrate: 'source-pinned-native-rfq' } }, { listing: { pricing: { kind: 'negotiable' } } }],
};
for (const [name, [talkTerms, talkState]] of Object.entries(orders)) test(`only the verified paid resume of ${name} can retire its matching handoff across state parents`, async t => {
  const root = await mkdtemp(join(tmpdir(), 'resume-guard-'));
  const stateDir = join(root, 'first'), home = join(root, 'home'), other = join(root, 'other');
  t.after(() => rm(root, { force: true, recursive: true }));
  for (const dir of [stateDir, home, other]) await mkdir(dir);
  const keystore = join(home, 'unused');
  const terms = { buyer: { wallet: '0x' + 'a'.repeat(64) }, seller: { claim: 'seller' }, listing: { listingId: 'item' }, ...talkTerms };
  const intent = { terms, accountId: 'local:' + terms.buyer.wallet };
  const retained = { ...intent, id: 'first', status: 'payment_uncertain' };
  const start = dir => acquirePaymentGuard({ stateDir: dir, keystore, intent });
  const guard = await start(stateDir);
  guard.reserve(retained.id);
  const record = { success: true, purchaseId: retained.id, stop: { reason: 'none' },
    readback: [{ read: 'verify-deal', result: 'verified' }] };
  const finish = (changes = {}) => finishPaidResume({ stateDir, keystore, retained, record, ...changes });
  try { await assert.rejects(finish(), { code: 'state_dir_busy' }); }
  finally { guard.release(); }
  const store = new DatabaseSync(join(stateDir, 'purchases.sqlite'));
  try {
    store.exec('CREATE TABLE operations (id, account_id, kind, status, state, terms)');
    store.prepare("INSERT INTO operations VALUES (?, ?, 'purchase', 'settled_verified', '{}', ?)").run(
      retained.id, intent.accountId, JSON.stringify(terms));
    assert.equal(await finish(), false);
    store.prepare('UPDATE operations SET state = ?').run(JSON.stringify({ protocol: { stage: 'delivered', ...talkState } }));
    for (const change of [{ success: false }, { purchaseId: 'another' }, { readback: [] },
      { readback: [...record.readback, { result: 'incomplete' }] }]) {
      assert.equal(await finish({ record: { ...record, ...change } }), false);
    }
    assert.equal(await finish({ retained: { ...retained, accountId: 'another' } }), false);
    assert.equal(await finish({ retained: { ...retained, terms: { ...terms, seller: { claim: 'another' } } } }), false);
    assert.equal(await finish(), true);
    assert.equal(await finish(), false);
  } finally { store.close(); }
  await rm(stateDir, { recursive: true });
  const next = await start(join(other, 'next'));
  next.release();
});
