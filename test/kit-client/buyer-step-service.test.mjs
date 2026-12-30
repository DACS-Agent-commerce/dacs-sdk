import test from 'node:test';
import assert from 'node:assert/strict';
import { world } from './buyer-step-world.mjs';

test('both saved passes authorize the exact Agreement once, with a durable CREATE before the key and readback after restart', async t => {
  const w = await world(t);
  const { request } = await w.plan();
  const reread = await w.text();
  assert.deepEqual(reread, request);
  const { planned } = w.get().state.protocol;
  assert.equal(request.agreementMessage, Buffer.from(planned.plan.signedBytes).toString('utf8'));
  assert.equal(request.agreementHash, planned.plan.agreementHash);
  assert.equal(request.anchorMessage, null);
  const signature = w.sign(request);
  await w.submit(signature);
  const events = () => w.ops.history(w.id).map(e => e.type).filter(type => [
    'protocol_agreement_planned', 'protocol_agreement_signed', 'protocol_wallet_anchor_intent', 'protocol_wallet_anchor_claimed',
  ].includes(type));
  const once = ['protocol_agreement_planned', 'protocol_agreement_signed', 'protocol_wallet_anchor_intent', 'protocol_wallet_anchor_claimed'];
  assert.deepEqual(events(), once, JSON.stringify(w.get().state.protocol.attempts));
  const { walletAnchor, signatures } = w.get().state.protocol;
  assert.equal(signatures.agreement, signature);
  assert.equal(walletAnchor.receiptContentHash, request.agreementHash);
  assert.equal(walletAnchor.writer, w.buyer.claim);
  assert.deepEqual([w.signatures, w.claims, w.writes], [1, 1, 1]);
  await assert.rejects(w.text(), { code: 'invalid_state' });
  await w.reopen();
  w.unreadable = true;
  await w.submit(signature);
  assert.equal(w.resumes, 1);
  assert.deepEqual(events(), once);
  assert.deepEqual(w.get().state.protocol.walletAnchor, walletAnchor);
  assert.deepEqual([w.signatures, w.claims, w.writes], [1, 1, 1]);
});
