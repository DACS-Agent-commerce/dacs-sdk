import { sendPayment } from './native-payment-relay.mjs';
import { nativePayloadDigest } from '../../src/wallet/payload-helpers.mjs';

// Route the fixture wallet's one transfer through the same journal as its Agreement.
export async function payThroughService(t, { world, purchase, link }) {
  await world.service().nativePaymentLane({ ...link, key: world.buyerWallet.lane });
  const { from, expectedNonce, target, amountOs, payload } = world.coordinates().get(purchase.id);
  const transfer = { nonce: expectedNonce, to: target, amountOs, payloadDigest: await nativePayloadDigest(payload.content) };
  const submit = t.mock.method(world.chain, 'submit', (tx, auth) =>
    sendPayment({ transport: world.chain.capability }, { address: from, transfer, hash: tx.hash, tx, headers: [auth(), auth()] }));
  try { return await world.buyerWallet.payTransfer(purchase.id); } finally { submit.mock.restore(); }
}
