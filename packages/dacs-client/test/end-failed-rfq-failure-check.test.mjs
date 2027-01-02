import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { registerHooks } from 'node:module';
import { canonicalize, contentHash } from '@kynesyslabs/dacs';
import { closesPayments } from '../src/dacs/protocol-purchases.mjs';
import { hasRfqPaymentTerms } from '../src/dacs/rfq-payment-record.mjs';
import { buildNativeTransferPayload } from '../src/dacs/wallet-transactions.mjs';

const TX_HASH = createHash('sha256').update('rfq-failed-tx').digest('hex');
const NOW_MS = Date.UTC(2026, 5, 1, 12, 0, 0);

const fakeFailureRead = 'data:text/javascript,' + encodeURIComponent(
  `import { canonicalize } from ${JSON.stringify(new URL('../../../dist/canonical/index.js', import.meta.url).href)};`
  + `export async function readPaymentForCancel(operation, coords, { coordinates }) {`
  + `  return { operation, ended: canonicalize(coordinates.get(operation.id)), numberExplained: false };`
  + `}`
);
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === './dacs/payment-failure-read.mjs' && context.parentURL?.endsWith('/src/purchases.mjs')) {
      return { shortCircuit: true, url: fakeFailureRead };
    }
    return next(specifier, context);
  },
});
const { world } = await import('./helpers/restart-world.mjs');
hook.deregister();

function setupFailedPurchase(t, { rfq = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'TEST-end-failed-'));
  const w = world(join(dir, 'buyer.sqlite'), { twoSided: false });
  t.after(() => { w.close(); rmSync(dir, { recursive: true, force: true }); });
  assert.equal(closesPayments(w.protocol), false, 'host must not close payments');
  const req = w.seed('payment', null, rfq ? 'rfq-failed' : 'ordinary-failed');
  let op = w.ops.get(req.accountId, req.operationId);
  if (rfq) {
    const terms = { ...op.terms, protocol: { ...op.terms.protocol, substrate: 'source-pinned-native-rfq' } };
    assert.equal(terms.protocol.partyCheck, undefined, 'must not rely on partyCheck');
    w.db.prepare('UPDATE operations SET terms = ?, terms_hash = ? WHERE id = ?')
      .run(JSON.stringify(terms), contentHash(terms), op.id);
    op = w.ops.get(req.accountId, req.operationId);
    assert.equal(hasRfqPaymentTerms(op), true, 'operation must satisfy hasRfqPaymentTerms');
  } else {
    assert.equal(hasRfqPaymentTerms(op), false);
  }
  const from = op.terms.buyer.wallet, target = op.terms.seller.payee, amountOs = op.terms.price.amountOs;
  const nonceFence = 10, expectedNonce = 11;
  const payload = buildNativeTransferPayload({ from, to: target, amountOs, nonce: expectedNonce, timestamp: NOW_MS, encoding: 'os-string' });
  const { payloadHash } = w.coordinates.save({ operationId: op.id, kind: 'dem-transfer', network: op.terms.network, from, nonceFence, expectedNonce, target, amountOs, payload });
  w.db.prepare('UPDATE write_coordinates SET reported_tx_hash = ?, observation = ? WHERE operation_id = ?')
    .run(TX_HASH, canonicalize({ txHash: TX_HASH, txStatus: 'failed', txNonce: expectedNonce, slotConsumed: false }), op.id);
  w.ops.transition(op.id, op.status, 'payment_handoff', { data: { nonceFence, expectedNonce, payloadHash } });
  w.ops.transition(op.id, 'payment_handoff', 'payment_uncertain', { data: { reason: 'failed', txHash: TX_HASH } });
  return { ...w, req, op, nonceFence };
}

test('endFailed records payment_failure_checked for an RFQ payment on a non-closing non-two-sided host', async (t) => {
  const w = setupFailedPurchase(t, { rfq: true });
  const result = await w.service.cancel(w.req);
  assert.equal(result.cancelled, true);
  assert.equal(w.ops.get(w.req.accountId, w.req.operationId).status, 'cancelled');
  const checks = w.ops.history(w.req.operationId).filter((e) => e.type === 'payment_failure_checked');
  assert.deepEqual(checks.map((e) => e.data), [{ txHash: TX_HASH, nonceFence: w.nonceFence }]);
});

test('endFailed does not record payment_failure_checked for an ordinary fixed-price purchase on a non-closing host', async (t) => {
  const w = setupFailedPurchase(t, { rfq: false });
  const result = await w.service.cancel(w.req);
  assert.equal(result.cancelled, true);
  assert.equal(w.ops.get(w.req.accountId, w.req.operationId).status, 'cancelled');
  const checks = w.ops.history(w.req.operationId).filter((e) => e.type === 'payment_failure_checked');
  assert.deepEqual(checks, []);
});
