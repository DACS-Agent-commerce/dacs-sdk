// The payment ports of a real negotiation host over its real talk store and the relay's stand-in.
import assert from 'node:assert/strict';
import test from 'node:test';
import { talkWorld } from './helpers/talk-seller.mjs';

const { createRangePaymentCheck, isRangeOrder } = await import('../src/dacs/negotiation/range-payment.mjs');
const refused = message => ({ code: 'payment_readback_required', message });
const check = (host, more = {}) => createRangePaymentCheck({ seller: 'did:demos:agent:' + 'a'.repeat(64), listingPin: {}, ports: () => host && { ...host.payment, ...more },
  error: message => Object.assign(new Error(message), { code: 'payment_readback_required' }) });

test('the host reads its own talk, chain and KILL, and the payment is refused while another part supplies no port', async t => {
  const w = await talkWorld(t), host = await w.open(), { jobId } = await w.row();
  assert.equal(host.payment.readKill(), false);
  assert.match(host.payment.liveBinding(), /^[0-9a-f]{64}$/);
  assert.equal((await host.payment.readTalk(jobId)).jobId, jobId);
  const session = { jobId };
  for (const run of ['current', 'verified']) {
    const ask = async (...args) => check(...args)[run](session);
    await assert.rejects(ask(null), refused('range payment held: port liveBinding is missing'));
    await assert.rejects(ask(host), refused('range payment held: port boundAgreementHashOf is missing'));
    await assert.rejects(ask(host, { boundAgreementHashOf: () => null }), refused('range payment held: port verifyCommitment is missing'));
    await assert.rejects(ask(host, { boundAgreementHashOf: () => null, verifyCommitment: async () => ({ valid: true }) }), refused('range payment held: agreement'));
  }
  await w.stop();
  assert.equal(host.payment.readKill(), true);
});

test('one mark is enough to read a saved order as a talked price, and a fixed-price order has none', () => {
  for (const session of [{ agreement: { derivedFromPattern: 'rfq' } }, { commitment: { record: { pattern: 'rfq' } } }, { rangeDeal: {} }]) assert.equal(isRangeOrder(session), true);
  for (const session of [undefined, null, {}, { agreement: { derivedFromPattern: 'fixed-price' }, commitment: { record: { pattern: 'fixed-price' } } }]) assert.equal(isRangeOrder(session), false);
});
