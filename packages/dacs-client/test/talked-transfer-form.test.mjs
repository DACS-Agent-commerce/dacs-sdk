// A negotiated price must name its transfer exactly or is refused before the payment clock and fence. Fixed-price behavior is unchanged.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bindFixture } from './fixtures/tp1-authority-reader.mjs';
import './helpers/effect-boundary-fixture.mjs';

const { nativeWorld } = await import('./helpers/native-effect-world.mjs');
const { nativePayloadDigest } = await import('../src/wallet/payload-helpers.mjs');
const { timeForPayment } = await import('./helpers/payment-time.mjs');
const { passContext, runInPassContext } = await import('../src/wallet/pass-context.mjs');

async function world(t) {
  const w = nativeWorld(t, { bound: await bindFixture(), agreement: true });
  w.open({}, { fetchImpl: (url, init) => w.node.fetch(url, init) });
  const tx = w.signedTransfer(1), { content } = tx;
  const transfer = { nonce: 1, to: content.to, amountOs: String(content.amount), payloadDigest: await nativePayloadDigest(content) };
  const binding = await w.bind();
  const bad = { null: null, empty: {}, extra: { ...transfer, extra: true }, zero: { ...transfer, nonce: 0 }, minus: { ...transfer, nonce: -1 },
    zeroAmount: { ...transfer, amountOs: '0' }, listDigest: { ...transfer, payloadDigest: [transfer.payloadDigest] }, payee: { ...transfer, to: 'x' } };
  const ask = (named) => w.transport().binding({ phase: 'signature', address: w.address, binding, transfer: named });
  return { w, tx, transfer, bad, ask };
}
const talked = (work) => runInPassContext(passContext({ talked: true }), work);

for (const clock of [false, true]) test(`a talked price refuses every malformed transfer before the fence, ${clock ? 'with' : 'without'} a payment clock`, async t => {
  const { w, tx, transfer, bad, ask } = await world(t);
  if (clock) await timeForPayment(w.journal(), tx);
  const before = w.fence.acquired;
  for (const [name, form] of Object.entries(bad)) await assert.rejects(talked(() => ask(form)), { code: 'transfer_unreadable' }, name);
  assert.equal(w.fence.acquired, before);
  if (!clock) return;
  const { leaseId } = await talked(() => ask(transfer));
  await w.release(leaseId);
});

test('a fixed price without a payment clock keeps the baseline lease for the same forms', async t => {
  const { w, bad, ask } = await world(t);
  for (const [name, form] of Object.entries(bad)) {
    const before = w.fence.acquired, { leaseId } = await ask(form);
    assert.equal(typeof leaseId, 'string', name);
    assert.equal(w.fence.acquired, before + 1, name);
    await w.release(leaseId);
  }
});

test('a fixed price with a payment clock keeps the baseline refusal for the same forms', async t => {
  const { w, tx, bad, ask } = await world(t), before = w.fence.acquired;
  await timeForPayment(w.journal(), tx);
  for (const [name, form] of Object.entries(bad)) await assert.rejects(ask(form), { code: 'transfer_unreadable' }, name);
  assert.equal(w.fence.acquired, before);
});
