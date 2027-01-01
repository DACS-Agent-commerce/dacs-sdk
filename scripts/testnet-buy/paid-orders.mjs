// Read a neighbouring order with the client's own payment and delivery rules. Never open a wallet session here.
import { join } from 'node:path';
import { createCoordinateStore } from '@kynesyslabs/dacs-client';
import { readDurableWalletJournalUsage } from '@kynesyslabs/dacs-client/wallet/durable-journal';
import { createPaidOrderCheck } from '../../packages/dacs-client/src/dacs/open-paid-orders.mjs';
import { maybeSameDemosAddress } from '../../packages/dacs-client/src/dacs/read-only-address.mjs';
import { payloadHash } from '../../packages/dacs-client/src/dacs/wallet-transactions.mjs';
import { purchaseShowsPayment } from '../../packages/dacs-client/src/devnet-demo/issued-readback.mjs';
import { cancelledPaymentsKey, nativeTransferTerms, retainedCancellations } from '../../packages/dacs-client/src/wallet/devnet-native-transport.mjs';
import { nativePayloadDigest } from '../../packages/dacs-client/src/wallet/payload-helpers.mjs';

// Agreement between copies cannot establish that the saved nonce fence is a valid number.
export function matchesHandoffNonce(coords, handoff, end) {
  const { nonceFence, expectedNonce } = coords;
  return Number.isSafeInteger(nonceFence) && nonceFence >= 0
    && Number.isSafeInteger(expectedNonce) && expectedNonce === nonceFence + 1
    && end.nonceFence === nonceFence && handoff.nonceFence === nonceFence && handoff.expectedNonce === expectedNonce;
}

// The open order list conservatively includes a cancelled handoff. For an unissued transfer the source also
// keeps its refusal of that exact payload. Neither a status, a reason nor an unused nonce suffices.
async function cancelledBeforeIssue(db, dir, id, events) {
  const end = events.findLast(event => event.type === 'cancelled')?.data;
  const coords = createCoordinateStore({ db }).get(id);
  if (!end || coords?.kind !== 'dem-transfer' || coords.verifiedAt
    || end.consumedBy || end.confirmedConsumption || purchaseShowsPayment(coords, events)) return false;
  const [handoff, ...more] = events.filter(event => event.type === 'payment_handoff');
  if (!handoff || more.length || handoff.data.payloadHash !== coords.payloadHash || payloadHash(coords.payload) !== coords.payloadHash
    || !matchesHandoffNonce(coords, handoff.data, end) || events.some(event => event.data?.usedNonce > coords.nonceFence)) return false;
  const terms = JSON.parse(db.prepare('SELECT terms FROM operations WHERE id = ?').get(id).terms);
  const payment = nativeTransferTerms(coords.payload.content);
  if (!payment || coords.network !== terms.network || coords.from !== terms.buyer.wallet || coords.payload.content.from !== coords.from
    || coords.payload.content.to !== terms.seller.payee || payment.amountOs !== terms.price.amountOs || payment.nonce !== coords.expectedNonce) return false;
  const key = cancelledPaymentsKey({ network: terms.network, chainIdentity: terms.domain.chainIdentity }, coords.from);
  const digest = await nativePayloadDigest(coords.payload.content);
  return readDurableWalletJournalUsage({ path: join(dir, 'wallet-journal.sqlite'), describe(name, value) {
    return name === key && retainedCancellations(value).some(row => row.operationId === id && row.payloadDigest === digest
      && row.nonce === payment.nonce && row.to === payment.to && row.amountOs === payment.amountOs);
  } }).rows.some(row => row.facts);
}

export async function blocksPurchase(db, dir, intent) {
  // A pending transfer holds the payer across Listings. Without a selector only this general check applies.
  const pending = "FROM operations WHERE kind = 'purchase' AND status IN ('payment_handoff', 'payment_uncertain', 'broadcast_reported')";
  if (db.prepare('SELECT 1 ' + pending + ' LIMIT 1').get()) {
    if (!intent || db.prepare('SELECT terms ' + pending).all().some(row =>
      maybeSameDemosAddress(JSON.parse(row.terms).buyer?.wallet, intent.terms.buyer.wallet))) return true;
  }
  if (!intent) return false;
  const history = id => db.prepare('SELECT type, data FROM operation_events WHERE operation_id = ? ORDER BY seq').all(id)
    .map(event => ({ type: event.type, data: JSON.parse(event.data) }));
  for (const { operationId } of createPaidOrderCheck({ db, ops: { history } }).list(intent)) {
    const { status } = db.prepare('SELECT status FROM operations WHERE id = ?').get(operationId);
    if (status !== 'cancelled' || !await cancelledBeforeIssue(db, dir, operationId, history(operationId))) return true;
  }
  return false;
}
