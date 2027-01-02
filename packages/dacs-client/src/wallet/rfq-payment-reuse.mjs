import { isDeepStrictEqual as same } from 'node:util';
import { requestHashOf } from '../client-errors.mjs';
import { hasRfqPaymentTerms } from '../dacs/rfq-payment-record.mjs';
import { buildNativeTransferPayload } from '../dacs/wallet-transactions.mjs';
import { cancelledPaymentsKey, nativeTransferTerms, retainedCancellations } from './devnet-native-transport.mjs';
import { registeredJournal } from './journal-identity.mjs';
import { nativePayloadDigest } from './payload-helpers.mjs';
import { knownPaymentCause, paymentKeyState, paymentLane, REFUSED } from './payment-key-end.mjs';
import { checkPaymentEvents, held, noCopies } from './payment-proof.mjs';
import { CANCELLED_CLOSED, CANCELLED_UNISSUED } from './payment-proof-lane.mjs';

// A quote may look past exactly one cancellation. Only the guard of the new,
// separately approved handoff can move that cancellation into history.
function previous(source, { ops, coordinates }, next, payload, rows) {
  const { payer, nonce, to, amountOs } = nativeTransferTerms(payload.content);
  const { key } = paymentLane(source, payload.content);
  const row = rows.get(key), listKey = cancelledPaymentsKey(source.pins, payer), list = rows.get(listKey);
  const matches = retainedCancellations(list).filter(c => c.nonce === nonce && c.to === to && c.amountOs === amountOs);
  const [entry] = matches;
  if (matches.length !== 1 || entry.operationId !== row?.operationId || entry.operationId === next.id
    || !hasRfqPaymentTerms(next) || !['prepared', 'key-closed'].includes(row.stage)
    || row.requestHash === requestHashOf(payload) || (row.stage === 'key-closed' && !knownPaymentCause(row.causeCode))) held();
  const id = entry.operationId, old = ops.get(next.accountId, id), coords = coordinates.get(id);
  if (old?.status !== 'cancelled' || !hasRfqPaymentTerms(old) || old.kind !== 'purchase'
    || !source.transportBinding || !same(old.terms.protocol.transportBinding, source.transportBinding)
    || !same(next.terms.protocol.transportBinding, source.transportBinding)
    || old.terms.protocol.jobId === next.terms.protocol.jobId || old.terms.network !== next.terms.network
    || old.terms.domain.chainIdentity !== source.pins.chainIdentity || old.terms.buyer.wallet !== payer
    || old.terms.seller.payee !== to || old.terms.price.amountOs !== amountOs
    || coords?.kind !== 'dem-transfer' || coords.network !== old.terms.network || coords.handoffs !== 1
    || coords.from !== payer || coords.target !== to || coords.amountOs !== amountOs || coords.verifiedAt
    || !same(coords.payload, buildNativeTransferPayload({ from: payer, to, amountOs, nonce,
      timestamp: coords.payload.content.timestamp, encoding: 'os-string' }))
    || paymentKeyState(row, old, coords.payload) !== 'uncalled') held();
  const events = ops.history(id), ends = events.filter(e => e.type === 'cancelled');
  const hands = events.filter(e => e.type === 'payment_handoff'), end = ends[0]?.data, hand = hands[0]?.data;
  if (ends.length !== 1 || hands.length !== 1 || events.indexOf(ends[0]) <= events.indexOf(hands[0])
    || end?.nonceFence !== coords.nonceFence || ![CANCELLED_UNISSUED, CANCELLED_CLOSED].includes(end.reason)
    || hand?.payloadHash !== row.requestHash || hand.expectedNonce !== nonce || hand.nonceFence !== coords.nonceFence) held();
  if (end.reason === CANCELLED_CLOSED) {
    const checked = events[events.indexOf(ends[0]) - 1];
    if (checked?.type !== 'payment_close_checked' || checked.seq !== ends[0].seq - 1
      || checked.data?.nonceFence !== coords.nonceFence || checked.data.payloadHash !== row.requestHash) held();
  }
  checkPaymentEvents(source.journal, row, { coords, events: () => events });
  return { row, coords, list, listKey, entry };
}

export async function canRepeatPayment(source, stores, operation, payload) {
  try {
    const { row, coords, entry } = previous(source, stores, operation, payload, new Map(await source.journal.entries()));
    return entry.payloadDigest === await nativePayloadDigest(coords.payload.content)
      && await noCopies(source, coords.payload, row.operationId, true);
  } catch { return false; }
}

// Called with the payer and key locks held. The async copy check covers the
// complete journal snapshot. Compare it again inside the IMMEDIATE transaction
// and reread the purchase, coordinates and events there before any write.
export async function replacePayment(source, stores, operation, payload, prepared, { lane, key }) {
  const { journal } = source, snapshot = await journal.entries();
  const { row, coords, entry } = previous(source, stores, operation, payload, new Map(snapshot));
  if (row.requestHash === requestHashOf(payload) || entry.payloadDigest !== await nativePayloadDigest(coords.payload.content)
    || !await noCopies(source, coords.payload, row.operationId, true)) held();
  await registeredJournal(journal).replacePayment(key, row, prepared, [lane, key], records => {
    if (!same(snapshot, records) || !same(stores.ops.get(operation.accountId, operation.id), operation)) held();
    const rows = new Map(records), { list, listKey, entry: cancelled } = previous(source, stores, operation, payload, rows);
    checkPaymentEvents(journal, prepared, { coords: stores.coordinates.get(operation.id), events: () => stores.ops.history(operation.id) });
    const history = 'devnet/closed-payment-key/' + row.operationId;
    if (rows.has(history)) held();
    const closed = row.stage === 'prepared' ? { ...row, stage: 'key-closed', code: REFUSED, causeCode: 'buyer_cancelled' } : row;
    return [[history, { key, row: closed, cancellation: cancelled }],
      [listKey, { ...list, transfers: list.transfers.filter(c => c !== cancelled) }]];
  });
}
