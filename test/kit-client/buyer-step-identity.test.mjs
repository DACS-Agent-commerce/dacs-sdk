import test from 'node:test';
import assert from 'node:assert/strict';
import { world } from './buyer-step-world.mjs';

const { planAgreementFromInput } = await import('../../packages/dacs-client/src/dacs/purchase-protocol.mjs');
const { attachIdentityPresentation } = await import('../../packages/dacs-client/src/dacs/listing.mjs');

test('only the expected seller can obtain one buyer presentation for a live unpaid job', async t => {
  const w = await world(t, { identityOnly: true });
  const challenge = w.challenge;
  let asked = 0;
  const ask = () => w.identityStep(prepare => {
    assert.equal(w.db.isTransaction, true);
    const { message, patch } = prepare(challenge);
    w.patch(patch);
    asked++;
    return message;
  });
  w.unknown = true;
  await assert.rejects(ask(), { code: 'payment_state_unknown' });
  w.unknown = false;
  w.uncertainty = challenge.expiresAt - w.at;
  await assert.rejects(ask(), { code: 'late' });
  w.uncertainty = 0;
  const message = await ask();
  assert.equal(w.get().state.protocol.identity.message, message);
  await assert.rejects(ask(), { code: 'already-asked' });
  const buyerBundle = attachIdentityPresentation(w.get().state.protocol.identity, w.buyer.signHex(message));
  await w.identityStep(() => w.patch({ buyerBundle }));
  await assert.rejects(ask(), { code: 'already-signed' });
  assert.equal(asked, 1);
  w.list.remove(w.seller.claim);
  await assert.rejects(w.identityStep(assert.fail), { code: 'admission_ended' });
  assert.equal(w.get().status, 'cancelled');
  assert.equal(w.writes, 0);
});

test('an ordinary job on the active service keeps the SDK signing text, seller refs, and one wallet CREATE without a directed read', async t => {
  const w = await world(t, { ordinary: true });
  w.unreadable = true;
  const op = w.get();
  assert.equal(op.terms.protocol.partyCheck, undefined);
  const input = op.state.protocol.contextAcceptance.resolved.input;
  assert.equal(input.seller.vetRecordRef.signer, w.seller.claim);
  assert.equal(input.buyer.vetRecordRef.signer, w.seller.claim);
  const planned = planAgreementFromInput(input);
  const { request } = await w.plan();
  assert.equal(request.agreementMessage, planned.agreementMessage);
  assert.equal(request.agreementHash, planned.plan.agreementHash);
  assert.deepEqual(w.protocol.signRequest(w.get()), request);
  assert.deepEqual(w.passive().signRequest(w.get()), request);
  assert.deepEqual((await w.plan()).request, request);
  await w.submit(w.sign(request));
  assert.deepEqual([w.reads, w.signatures, w.claims, w.writes], [0, 1, 1, 1]);
});
