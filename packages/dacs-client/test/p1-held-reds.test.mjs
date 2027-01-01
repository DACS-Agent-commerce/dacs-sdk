// Regression checks for p1-held-reds: ordinary-order admission/stop ordering and completion hold.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { installPurchaseAdmissionHook, loadAdmissionDouble } from './helpers/purchase-admission-hook.mjs';

installPurchaseAdmissionHook();
const { setPurchaseAdmission } = await loadAdmissionDouble();
const { createProtocolPurchases } = await import('../src/dacs/protocol-purchases.mjs');
const { createSqlitePurchaseStore } = await import('../src/seams/purchase-store-not-wired.mjs');
const { createCoordinateStore } = await import('../src/dacs/wallet-transactions.mjs');
const { openDatabase } = await import('./helpers/purchase-integrity-database.mjs');
const { createOperationStore } = await import('./helpers/purchase-integrity-operations.mjs');
const { compositionWorld, ACCOUNT_ID } = await import('./helpers/public-composition-world.mjs');

const NOW = 1_800_000_000_000;

function makeProtocol(t, { stopped = () => false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'p1-held-reds-'));
  const db = openDatabase(join(dir, 'state.sqlite'));
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const store = createSqlitePurchaseStore();
  const ops = createOperationStore({ db, handoffSecret: 'TEST-'.repeat(8), now: () => NOW });
  const coordinates = createCoordinateStore({ db, store });
  return createProtocolPurchases({ db, ops, coordinates, store, stopped, now: () => NOW, buyerAccess: { assertWallet() {} } });
}

test('signRequest refuses held and stopped before inspecting operation terms or two-sided mode', (t) => {
  setPurchaseAdmission('held');
  t.after(() => setPurchaseAdmission('held'));
  let stopped = false;
  const protocol = makeProtocol(t, { stopped: () => stopped });
  const twoSided = { terms: { protocol: { partyCheck: 'two-sided' } } };

  for (let i = 0; i < 2; i++) {
    assert.throws(() => protocol.signRequest({}), { code: 'profile_not_admitted' });
    assert.throws(() => protocol.signRequest(twoSided), { code: 'profile_not_admitted' });
  }

  setPurchaseAdmission('testnet-tp1');
  stopped = true;
  for (let i = 0; i < 2; i++) {
    assert.throws(() => protocol.signRequest({}), { code: 'writes_stopped' });
    assert.throws(() => protocol.signRequest(twoSided), { code: 'writes_stopped' });
  }

  stopped = false;
  assert.throws(() => protocol.signRequest(twoSided), { code: 'two_sided_check_off' });
});

test('completionRequest and completionCountersign keep native_completion_held for ordinary orders and payment_state_unknown for two-sided orders', async (t) => {
  setPurchaseAdmission('testnet-tp1');
  t.after(() => setPurchaseAdmission('held'));
  const world = await compositionWorld(t);

  const seed = (key, extra = {}) => {
    const { operation } = world.seed({
      status: 'settled_verified',
      key,
      protocolTerms: { jobId: `JOB-${key}`, ...extra },
      state: { protocol: { stage: 'delivered' } },
    });
    world.db.prepare('UPDATE operations SET handoff_expires_at = expires_at WHERE id = ?').run(operation.id);
    return { operationId: operation.id, token: world.ops.handoffTokenFor(operation.id) };
  };

  const ordinary = seed('TEST-ordinary');
  const twoSided = seed('TEST-two-sided', { partyCheck: 'two-sided' });
  assert.equal(world.ops.get(ACCOUNT_ID, ordinary.operationId).status, 'settled_verified');

  for (let i = 0; i < 2; i++) {
    await assert.rejects(world.service.completionRequest(ordinary), { code: 'native_completion_held' });
    await assert.rejects(world.service.completionCountersign(ordinary), { code: 'native_completion_held' });
    await assert.rejects(world.service.completionRequest(twoSided), { code: 'payment_state_unknown' });
    await assert.rejects(world.service.completionCountersign(twoSided), { code: 'payment_state_unknown' });
  }
});

test('expireElapsed keeps unresolved_payment refusal without preloading devnet-native-transport.mjs', async () => {
  const { execFileSync } = await import('node:child_process');
  const script = `
    import assert from 'node:assert/strict';
    import { registerHooks } from 'node:module';
    const loaded = [];
    registerHooks({ resolve(spec, ctx, next) { if (spec.includes('devnet-native-transport')) loaded.push(spec); return next(spec, ctx); } });
    const { expireElapsed } = await import('./src/host/purchase-ops.mjs');
    assert.deepEqual(loaded, []);
    const now = () => 1000, expiresAt = new Date(0).toISOString();
    const twoSided = { id: 'two-sided', status: 'awaiting_approval', expiresAt, terms: { protocol: { partyCheck: 'two-sided' } } };
    const refuses = { transition: () => { throw new Error('no transition expected'); } };
    // Two-sided: unproven stays open; a proof lost before the write is refused, in the same words as before.
    assert.equal(expireElapsed(refuses, twoSided, now, () => false), twoSided);
    let asked = 0;
    assert.throws(() => expireElapsed(refuses, twoSided, now, () => ++asked === 1),
      error => error.code === 'unresolved_payment' && error.message === 'Payment status is unknown. Keep this purchase open and check again.');
    // Ordinary: expires without that proof, as on phase 0.
    const ordinary = { id: 'ordinary', status: 'awaiting_approval', expiresAt, terms: { protocol: {} } };
    const saved = [];
    expireElapsed({ transition: (...args) => saved.push(args) }, ordinary, now, () => false);
    assert.deepEqual(saved, [['ordinary', 'awaiting_approval', 'expired', { data: { reason: 'approval window elapsed' } }]]);
  `;
  execFileSync(process.execPath, ['--input-type=module', '-e', script], { cwd: new URL('..', import.meta.url), stdio: 'pipe' });
});
