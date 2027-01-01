import test from 'node:test';
import assert from 'node:assert/strict';
import { world } from './buyer-step-world.mjs';

test('only the two exact checked receipt references can be carried from seller context to the saved plan', async t => {
  const w = await world(t);
  const { contextAcceptance } = w.get().state.protocol;
  const { input } = contextAcceptance.resolved;
  assert.equal(input.seller.vetRecordRef.signer, w.buyer.claim);
  assert.equal(input.buyer.vetRecordRef.signer, w.seller.claim);
  const checks = await w.step(mutual => {
    assert.equal(w.db.isTransaction, true);
    return mutual;
  });
  assert.deepEqual(checks.buyerAboutSeller.receipt, input.seller.vetRecordRef);
  assert.deepEqual(checks.sellerAboutBuyer.receipt, input.buyer.vetRecordRef);
  for (const role of ['buyer', 'seller']) {
    const changed = structuredClone(contextAcceptance);
    changed.resolved.input[role].vetRecordRef.contentHash = 'f'.repeat(64);
    w.patch({ contextAcceptance: changed });
    await assert.rejects(w.plan(), { code: 'agreement_context_held' });
    assert.equal(w.get().state.protocol.planned, undefined);
  }
  w.patch({ contextAcceptance });
  const { request } = await w.plan();
  const { planned } = w.get().state.protocol;
  assert.equal(request.agreementMessage, planned.agreementMessage);
  for (const party of planned.draft.parties) assert.deepEqual(party.vetRecordRef, input[party.role].vetRecordRef);
  assert.deepEqual([w.signatures, w.exchanges, w.writes], [0, 0, 0]);
});
