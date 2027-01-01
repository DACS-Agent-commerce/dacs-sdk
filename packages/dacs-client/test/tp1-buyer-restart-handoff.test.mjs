import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { sha256Hex } from '@kynesyslabs/dacs';
import { TP1_PROFILE_REVISION, TP1_PROFILE_REVISIONS } from '@kynesyslabs/dacs/wire';
import { PHASE1_PROFILE_REVISION } from '../../../dist/ingress/v1/profile/policy.js';
import { later } from './helpers/later-buyer-start.mjs';
import { payee, wallet, world } from './helpers/payment-proof-world.mjs';
import { paymentDirectory } from './helpers/settlement-readback.mjs';
import { confirmedBody, transferAnswers } from './helpers/transfer-answers.mjs';

const { assertBuyerStoreReady, openDurableWalletJournal } = await import('../src/wallet/durable-journal.mjs');
const { HANDED_TO_WALLET } = await import('../src/dacs/unpaid-closing.mjs');
const { createPurchaseService } = await import('../src/purchases.mjs');

test('an open TP-1 handoff continues on TP-1 and bars a restart with the Phase 1 revision', async t => {
  assert.equal(TP1_PROFILE_REVISION, 'TP-1');
  assert.deepEqual(TP1_PROFILE_REVISIONS, ['TP-1']);
  assert.notEqual(PHASE1_PROFILE_REVISION, TP1_PROFILE_REVISION);
  const path = paymentDirectory(t), orders = join(path, 'orders.sqlite'), journal = join(path, 'wallet.sqlite');
  openDurableWalletJournal({ path: journal, mode: 'create' }).close();
  const seen = { status: 'included', payer: wallet, payee, amountOs: '100', blockNumber: 104 };
  const { content } = confirmedBody(seen, 6);
  const txHash = sha256Hex(JSON.stringify(content));
  const first = world(null, path);
  let id, history;
  try {
    delete first.protocol.vetStep;
    first.service();
    id = first.approved('tp1', wallet, false);
    const protocol = first.get(id).state.protocol;
    assert.equal(first.get(id).terms.protocol.wireProfile.revision, 'TP-1');
    first.coordinates.save({ operationId: id, kind: 'dem-transfer', network: 'testnet', from: wallet, target: payee,
      amountOs: '100', nonceFence: 5, expectedNonce: 6, payload: { content } });
    first.ops.transition(id, 'approved', 'payment_handoff', { state: { protocol: { ...protocol, paymentRequest: HANDED_TO_WALLET } } });
    history = first.ops.history(id);
  } finally { first.db.close(); first.journal.close(); }

  // The later start rule must refuse even if a caller offers to keep TP-1.
  const kept = [TP1_PROFILE_REVISION, PHASE1_PROFILE_REVISION];
  const refusal = error => error.code === 'previous_purchase_open' && error.message.includes(id);
  assert.throws(() => later.checkBuyerFiles(orders, journal, DatabaseSync, () => [], kept), refusal);
  await assertBuyerStoreReady(orders, journal);

  const reopened = world(t, path);
  delete reopened.protocol.vetStep;
  assert.throws(() => later.checkBuyerStart(reopened.db, {}, Date.now, kept), refusal);
  const service = reopened.service(options => createPurchaseService({ ...options,
    chain: { ...options.chain, evidenceMode: 'public-chain-read', ...transferAnswers(hash => ({ ...seen, txHash: hash }), 6) } }));
  assert.deepEqual(reopened.ops.history(id), history);
  assert.equal(reopened.get(id).status, 'payment_handoff');
  const result = await service.verifyDeal({ accountId: 'account', operationId: id, txHash });
  assert.equal(result.verification.outcome, 'verified');
  assert.equal(result.operation.status, 'settled_verified');
  assert.equal(reopened.coordinates.get(id).reportedTxHash, txHash);
  assert.equal(reopened.event(id, 'payment_handoff').length, 1);
  assert.equal(reopened.event(id, 'settled_verified').length, 1);
  assert.equal(reopened.stats.continuation, 1);
  assert.equal(reopened.stats.nonce, 0);
});
