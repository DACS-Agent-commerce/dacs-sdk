import assert from 'node:assert/strict';
import test from 'node:test';
import { waitingPurchase, world } from './helpers/wire-client-fixture.mjs';

test('ordinary bootstrap still needs the seller answer at eight minutes, also after reopening', async t => {
  const w = await world(t);
  t.mock.method(Date, 'now', () => w.state.time);
  const sent = [];
  const seller = async (_url, init) => {
    sent.push(init.body);
    return new Response('{}', { status: 429 });
  };
  const ask = async p => {
    const { delegation } = await p.service.identityRequest(p.get(), w.buyer.address);
    const signature = w.buyer.sign(Buffer.from(delegation.message)).toString('base64url');
    await assert.rejects(p.service.agreementDelegation(p.get(), signature), { code: 'seller_session_answer_invalid' });
    assert.equal(p.get().status, 'agreement_pending');
  };
  const first = await waitingPurchase(t, w, seller);
  w.state.time += 480_000;
  await ask(first);
  first.reopen();
  await assert.rejects(first.service.agreementDelegation(first.get()), { code: 'seller_session_answer_invalid' });
  assert.equal(first.get().status, 'agreement_pending');
  assert.equal(sent.length, 2);
  assert.equal(sent[1], sent[0]);
  const next = await waitingPurchase(t, w, seller);
  await ask(next);
  assert.equal(sent.length, 3);
});
