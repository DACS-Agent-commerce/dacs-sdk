import { isDeepStrictEqual as same } from 'node:util';
import { OperationError, requestHashOf } from '../client-errors.mjs';
import { maybeSameDemosAddress } from '../dacs/read-only-address.mjs';
import { hasRfqPaymentTerms } from '../dacs/rfq-payment-record.mjs';
import { noPaymentCopy, purchaseShowsPayment } from '../devnet-demo/issued-readback.mjs';
import { journalHolders, registeredJournal } from './journal-identity.mjs';
import { UNSIGNED_END } from './payment-proof-lane.mjs';
import { walletLane } from './wallet-lane.mjs';

// Each open handle of the same durable file can consult the live stores. Keep every binding until its handle closes.
const readers = new WeakMap();

/** Associate the purchase stores with this open wallet journal for the duration of this handle. */
export function bindPaymentProof(journal, ops, coordinates, laneStore = journal, db) {
  const holder = registeredJournal(journal) ? journalHolders.get(journal).holder : journal;
  const stores = readers.get(holder) ?? [];
  if (!stores.some(s => s.ops === ops && s.coordinates === coordinates && s.db === db)) stores.push({ ops, coordinates, laneStore, db });
  readers.set(holder, stores);
}

// Only the operation reader paired with these coordinates on this journal can
// vouch for a cancellation at guard issue.
export function paymentProofStores(journal, coordinates) {
  // The stores can be bound through another open handle of the same durable file.
  for (const peer of journalHolders.get(journal)?.peers ?? [journal]) {
    const stores = (readers.get(peer) ?? []).find(store => store.coordinates === coordinates);
    if (stores) return stores;
  }
  return undefined;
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

// Private agreements have no CREATE row. Read their guards from the purchase store
// even if the wallet journal and the saved transfer coordinates have lost their rows.
function checkRfqGuards(peers, { pins, payer, check }) {
  const seen = new Set();
  for (const peer of peers) {
    for (const { db, ops, coordinates } of readers.get(peer) ?? []) {
      if (!db || seen.has(db)) continue;
      seen.add(db);
      const rows = db.prepare(`SELECT id, status, terms, state FROM operations
        WHERE kind = 'purchase' AND (json_type(state, '$.protocol.nativePaymentRequestHash') IS NOT NULL
          OR json_type(state, '$.protocol.nativePaymentLaneIssued') IS NOT NULL)
          AND json_extract(terms, '$.network') = ? AND json_extract(terms, '$.domain.chainIdentity') = ?`)
        .all(pins.network, pins.chainIdentity);
      for (const row of rows) {
        const terms = JSON.parse(row.terms), state = JSON.parse(row.state);
        if (hasRfqPaymentTerms({ terms, state }) && maybeSameDemosAddress(terms.buyer?.wallet, payer)) {
          const hash = state.protocol.nativePaymentRequestHash;
          if (state.protocol.nativePaymentLaneIssued !== true || typeof hash !== 'string') held();
          const coords = coordinates.get(row.id);
          if (coords?.operationId !== row.id || coords.payloadHash !== hash || requestHashOf(coords.payload) !== hash) held();
          // The status alone proves nothing. The saved check of the complete wallet record must name this same transfer.
          const unsigned = row.status === 'expired' && !coords.reportedTxHash && !coords.verifiedAt && !coords.observation
            && ops.history(row.id).some(({ type, data }) => type === UNSIGNED_END && data?.payloadHash === hash && data.nonceFence === coords.nonceFence);
          check(row.status, hash, coords.observation, unsigned);
        }
      }
    }
  }
}

// With no key row, check the lane for an outstanding RFQ guard. With an owner,
// check its exact handoff synchronously before saving or returning a decision.
export function checkPaymentEvents(journal, own, retained) {
  if (own === null) return checkRfqGuards(journalHolders.get(journal)?.peers ?? [journal], retained);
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
export async function noCopies(source, payload, operationId, cancelled = false) {
  const from = payload.content.from, lane = walletLane({ ...source.pins, address: from });
  const claims = await source.journal.get('devnet/transfer-claims/' + lane);
  if (claims != null && !same(claims, { transferClaims: 'dacs-chatgpt-plugin/native-transfer-claims/v1', claims: [] })) return false;
  if (!same(await source.nativeTransferRefused(from, payload), cancelled ? { cancelled: true, refusal: null } : null)) return false;
  return noPaymentCopy(source, { from, payload, operationId });
}
