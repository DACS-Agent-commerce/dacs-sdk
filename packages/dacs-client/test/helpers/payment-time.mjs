import { nativePayloadDigest } from '../../src/wallet/payload-helpers.mjs';
import { setPaymentTime } from '../../src/wallet/payment-time.mjs';

export async function timeForPayment(journal, { content }, left = () => 30_000) {
  setPaymentTime(journal, content.from, await nativePayloadDigest(content), left);
}
