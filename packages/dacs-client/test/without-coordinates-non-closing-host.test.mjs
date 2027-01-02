import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerHooks } from 'node:module';
import { closesPayments, OFFLINE_AGREEMENT_MODE } from '../src/dacs/protocol-purchases.mjs';

const WALLET = '0x' + 'a'.repeat(64);
const OTHER_WALLET = '0x' + 'c'.repeat(64);
const PAYEE = '0x' + 'b'.repeat(64);
const OPEN_PAID_ORDERS_MSG = 'Resolve the outstanding wallet payment before signing.';

const captured = new Map();
const realLookups = new URL('../src/dacs/payment-proof-lookups.mjs', import.meta.url).href;
const wrapperLookups = 'data:text/javascript,' + encodeURIComponent(
  `import { createPaymentProofs as real } from ${JSON.stringify(realLookups)};`
  + `export { paymentChecks, startAtHandoff } from ${JSON.stringify(realLookups)};`
  + `export function createPaymentProofs(options) {`
  + `  globalThis.__testCapturedBlockers?.set(options.db, options.blockers);`
  + `  return real(options);`
  + `}`
);
globalThis.__testCapturedBlockers = captured;
globalThis.__testAccounts = {
  listWallets: () => [{ address: WALLET }, { address: OTHER_WALLET }],
};
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === './dacs/payment-proof-lookups.mjs' && context.parentURL?.endsWith('/src/purchases.mjs')) {
      return { shortCircuit: true, url: wrapperLookups };
    }
    return next(specifier, context);
  },
  load(url, context, next) {
    const loaded = next(url, context);
    if (url.endsWith('/src/purchases.mjs')) {
      const source = Buffer.from(loaded.source).toString('utf8');
      const target = 'export function createPurchaseService({ db, config, ops, coordinates, accounts,';
      if (source.includes(target)) {
        return {
          ...loaded,
          source: source.replace(target, 'export function createPurchaseService({ db, config, ops, coordinates, accounts = globalThis.__testAccounts,'),
        };
      }
    }
    return loaded;
  },
});
const { world } = await import('./helpers/restart-world.mjs');
hook.deregister();

function makeWorld(t, { twoSided = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'TEST-without-coords-'));
  const path = join(dir, 'buyer.sqlite');
  const w = world(path, { twoSided });
  t.after(() => {
    captured.delete(w.db);
    w.close();
    rmSync(dir, { recursive: true, force: true });
  });
  assert.equal(closesPayments(w.protocol), false, 'host must not close payments');
  w.protocol.supportsMode = (mode) => mode === OFFLINE_AGREEMENT_MODE;
  const blockers = captured.get(w.db);
  assert.equal(typeof blockers, 'function', 'captured blockers from createPurchaseService');
  const setStatusWithoutCoords = (request, status) => {
    const op = w.ops.get(request.accountId, request.operationId);
    w.ops.transition(op.id, op.status, 'payment_handoff', { data: { nonceFence: 1, expectedNonce: 2 } });
    if (status === 'payment_uncertain') {
      w.ops.transition(op.id, 'payment_handoff', 'payment_uncertain', { data: { reason: 'missing_coords' } });
    }
    w.db.prepare('DELETE FROM write_coordinates WHERE operation_id = ?').run(op.id);
    assert.equal(w.db.prepare('SELECT count(*) AS n FROM write_coordinates WHERE operation_id = ?').get(op.id).n, 0);
  };
  const prepareRequest = (key, walletAddress = WALLET) => ({
    accountId: 'local',
    listingId: 'fixture',
    version: 1,
    seller: 'did:demos:agent:' + PAYEE.slice(2),
    idempotencyKey: key,
    walletAddress,
    protocol: OFFLINE_AGREEMENT_MODE,
  });
  return { ...w, blockers, setStatusWithoutCoords, prepareRequest };
}

for (const status of ['payment_handoff', 'payment_uncertain']) {
  test(`negotiated purchase in ${status} without write_coordinates blocks same wallet on non-closing host`, async (t) => {
    const w = makeWorld(t, { twoSided: true });
    const first = w.seed('payment', null, `first-${status}`);
    w.setStatusWithoutCoords(first, status);
    // Without a price range the same purchase is not counted, matching baseline fixed-price behavior.
    assert.deepEqual(w.blockers(WALLET, ''), []);
    w.db.prepare("UPDATE operations SET state = json_set(state, '$.protocol', json_patch(coalesce(json_extract(state, '$.protocol'), '{}'), ?)) WHERE id = ?")
      .run(JSON.stringify({ listing: { pricing: { kind: 'negotiable' } } }), first.operationId);

    const opsBefore = w.db.prepare('SELECT count(*) AS n FROM operations').get().n;
    const coordsBefore = w.db.prepare('SELECT count(*) AS n FROM write_coordinates').get().n;
    const nonceBefore = w.db.prepare('SELECT count(*) AS n FROM wallet_nonce_consumptions').get().n;

    // 1. `blockers` reports the missing-coordinates negotiated purchase for the same wallet only.
    assert.deepEqual(
      w.blockers(WALLET, '').map(({ operationId, status: s }) => ({ operationId, status: s })),
      [{ operationId: first.operationId, status }],
      'blockers must include the negotiated purchase without coordinates',
    );
    assert.deepEqual(w.blockers(OTHER_WALLET, ''), [], 'another wallet must not be blocked');

    // 2. `assertNoUnresolved` (reached by `service.prepare`) refuses the second purchase with `unresolved_payment`.
    await assert.rejects(
      () => w.service.prepare(w.prepareRequest(`second-${status}`, WALLET)),
      (err) => {
        assert.equal(err.code, 'unresolved_payment');
        assert.notEqual(err.message, OPEN_PAID_ORDERS_MSG, 'must be refused by assertNoUnresolved, not open-paid-orders');
        assert.equal(err.details?.operationId, first.operationId);
        assert.equal(err.details?.status, status);
        return true;
      },
    );
    assert.equal(w.db.prepare('SELECT count(*) AS n FROM operations').get().n, opsBefore, 'no operation inserted');
    assert.equal(w.db.prepare('SELECT count(*) AS n FROM write_coordinates').get().n, coordsBefore, 'no coordinates written');
    assert.equal(w.db.prepare('SELECT count(*) AS n FROM wallet_nonce_consumptions').get().n, nonceBefore, 'no number reserved');
    assert.equal(w.counted.handoffs, 0, 'nothing signed or handed off');

    // 3. Another wallet is not held.
    try {
      await w.service.prepare(w.prepareRequest(`other-${status}`, OTHER_WALLET));
    } catch (err) {
      assert.notEqual(err.code, 'unresolved_payment', `other wallet must not be held: ${err.code}: ${err.message}`);
    }
  });
}

for (const status of ['payment_handoff', 'payment_uncertain']) {
  test(`ordinary fixed-price purchase in ${status} without write_coordinates on non-closing host matches baseline`, async (t) => {
    const w = makeWorld(t, { twoSided: false });
    const first = w.seed('payment', null, `ordinary-first-${status}`);
    w.setStatusWithoutCoords(first, status);
    const second = w.seed('payment', null, `ordinary-second-${status}`);

    // For non-closing fixed-price purchases (closesPayments(protocol) === false), `withoutCoordinates` is not counted:
    // `blockers` returns [], `prepare` does not throw `unresolved_payment`,
    // and `prepareHandoff` reaches open-paid-orders.mjs instead of assertNoUnresolved.
    assert.deepEqual(w.blockers(WALLET, second.operationId), []);
    try {
      await w.service.prepare(w.prepareRequest(`ordinary-prep-${status}`, WALLET));
    } catch (err) {
      assert.notEqual(err.code, 'unresolved_payment', `prepare must not refuse ordinary purchase without coordinates: ${err.code}: ${err.message}`);
    }
    await assert.rejects(
      () => w.service.prepareHandoff(second),
      (err) => {
        assert.equal(err.code, 'unresolved_payment');
        assert.equal(err.message, OPEN_PAID_ORDERS_MSG);
        assert.equal(err.details?.operationId, first.operationId);
        assert.equal(err.details?.status, status);
        assert.equal(Array.isArray(err.details?.openPaidOrders), true);
        return true;
      },
    );
  });
}
