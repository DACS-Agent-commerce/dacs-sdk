import { isDeepStrictEqual as same } from 'node:util';
import { OperationError, requestHashOf } from '../client-errors.mjs';
import { noPaymentCopy, purchaseShowsPayment } from '../devnet-demo/issued-readback.mjs';
import { journalHolders, registeredJournal } from './journal-identity.mjs';
import { walletLane } from './wallet-lane.mjs';

// Each open handle of the same durable file can consult the live stores. Keep every binding until its handle closes.
const readers = new WeakMap();

/** Associate the purchase stores with this open wallet journal for the duration of this handle. */
export function bindPaymentProof(journal, ops, coordinates, laneStore = journal) {
  const holder = registeredJournal(journal) ? journalHolders.get(journal).holder : journal;
  const stores = readers.get(holder) ?? [];
  if (!stores.some(s => s.ops === ops && s.coordinates === coordinates)) stores.push({ ops, coordinates, laneStore });
  readers.set(holder, stores);
}

// The accepted Agreement can be in a separate purchase journal. Never choose between conflicting copies.
export async function paymentAgreementRow(journal, key) {
  let retained = await journal.get(key);
  const peers = journalHolders.get(journal)?.peers ?? [journal];
  const seen = new Set([journal]);
  for (const peer of peers) {
    for (const { laneStore } of readers.get(peer) ?? []) {
      if (seen.has(laneStore)) continue;
      seen.add(laneStore);
      const row = await laneStore.get(key);
      if (row == null) continue;
      if (retained != null && !same(retained, row)) held();
      retained = row;
    }
  }
  return retained;
}

export const openOutcome = 'The payment outcome is open. Check the original purchase and do not pay again.';

export function held() {
  throw new OperationError('paid_approval_used', openOutcome);
}

// Run synchronously under the payer and key locks, immediately before saving or returning a decision.
export function checkPaymentEvents(journal, own, retained) {
  if (retained) return checkEvents(own, retained.coords, retained.events);
  const { holder, peers } = journalHolders.get(journal) ?? { holder: journal, peers: [journal] };
  let checked = false;
  for (const peer of peers) {
    for (const { ops, coordinates } of readers.get(peer) ?? []) {
      checkEvents(own, coordinates.get(own.operationId), () => ops.history(own.operationId));
      checked = true;
    }
  }
  if (!checked) throw new OperationError('paid_approval_used', openOutcome, { paymentReadersRequired: true });
  return { shared: !readers.has(holder) };
}

function checkEvents(own, coords, history) {
  if (!coords || coords.operationId !== own.operationId || coords.payloadHash !== own.requestHash
    || requestHashOf(coords.payload) !== own.requestHash || coords.nonceFence + 1 !== own.nonce || coords.expectedNonce !== own.nonce) held();
  const events = history();
  if (!Array.isArray(events) || !events.some(e => e.type === 'payment_handoff') || purchaseShowsPayment(coords, events)
    || events.some(e => e.data?.usedNonce > coords.nonceFence)) held();
}

// A release on its own says nothing about signing. Check even claims whose time ended.
export async function noCopies(source, payload, operationId) {
  const from = payload.content.from, lane = walletLane({ ...source.pins, address: from });
  const claims = await source.journal.get('devnet/transfer-claims/' + lane);
  if (claims != null && !same(claims, { transferClaims: 'dacs-chatgpt-plugin/native-transfer-claims/v1', claims: [] })) return false;
  if (await source.nativeTransferRefused(from, payload) !== null) return false;
  return noPaymentCopy(source, { from, payload, operationId });
}
