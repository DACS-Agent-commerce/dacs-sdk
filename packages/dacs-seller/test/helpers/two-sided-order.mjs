// A real two-sided order in the transport store. The store tells it from an ordinary one by the buyer's admission, which the context route
// saves beside the buyer's signed opening request (seller-transport-auth.mjs, orderKind). Everything here goes through the product's own
// steps: the list check, the admission, the saved request and the store's own write.
import assert from 'node:assert/strict';
import { canonicalize, DACS_STANDARD_PIN, sha256Hex } from '@kynesyslabs/dacs';
import { admitParticipant, expectParticipant, PHASE1_MODULE_VERSIONS, PHASE1_PROFILE_REVISION } from '@kynesyslabs/dacs/ingress/v1';
import { DACS_SELLER_HTTP_DOMAINS, DACS_SELLER_HTTP_PATHS as PATHS } from '@kynesyslabs/dacs/wire';
import { savedRequestFor } from '../../src/dacs/seller-saved-request.mjs';
import { sellerStoreInternals } from '../../src/dacs/seller-transport-auth.mjs';
import { createSellerTransportStore } from './bound-transport-store.mjs';
import { testWallet } from './protocol-fixture.mjs';
import { FIXTURE_PROFILE } from './wire-authority-fixture.mjs';

const own = Object.freeze({ base: DACS_STANDARD_PIN, revision: PHASE1_PROFILE_REVISION, modules: PHASE1_MODULE_VERSIONS });
const wallets = new Map(Array.from({ length: 32 }, (_, i) => testWallet(i + 1)).map(wallet => [wallet.claim, wallet]));
const checked = answer => { assert.equal(answer.ok, true, JSON.stringify(answer.error)); return answer.value; };
const ask = (jobId, party) => ({ jobId, party, role: 'buyer' });
const expected = (jobId, buyer) => checked(expectParticipant([{ party: buyer, pin: own, addedAt: 0 }], own, ask(jobId, buyer)));

/** The two checks a two-sided seller gives its store, over an own list that names the buyer. */
export const buyerAdmission = Object.freeze({ expected,
  admitted: (jobId, buyer, time) => checked(admitParticipant(expected(jobId, buyer), ask(jobId, buyer), time)) });

/** A store opened as a two-sided seller opens it: the check before the start runs first. */
export const createTwoSidedStore = options => createSellerTransportStore({ buyerAdmission, ...options });

/** The buyer's signed opening request in the form the context route saves. `buyer` must be a test wallet. */
function openingOf({ jobId, buyer, seller, listingPin, profile }, at) {
  const payload = { version: '1', kind: 'request', method: 'POST', path: PATHS.context, jobId, buyer, seller, listingPin, profile,
    agreementHash: sha256Hex('TEST context scope'), nonce: 'A'.repeat(32), bodyHash: sha256Hex('{}'), expiresAt: at + 30000 };
  const signature = wallets.get(buyer).signBytes(Buffer.from(DACS_SELLER_HTTP_DOMAINS.request + canonicalize(payload))).toString('base64url');
  return savedRequestFor(sha256Hex('TEST policy'), { payload, delegation: null }, Buffer.from(JSON.stringify({ payload, signature })).toString('base64url'));
}

/**
 * Saves the buyer's admission, the opening request and the profile of `order`, as the accepted opening does. It joins an open store
 * transaction. The admission must be saved before the order's proposal, which is why an order that already has a profile keeps its rows.
 */
export function saveBuyerAdmission(store, order, at) {
  const { db, transaction, keepPurchaseProfileWithin, orderKind } = sellerStoreInternals(store);
  const { jobId, buyer, profile = FIXTURE_PROFILE } = order;
  const save = () => keepPurchaseProfileWithin(jobId, profile, at, openingOf({ ...order, profile }, at), buyerAdmission.admitted(jobId, buyer, at));
  if (db.inTransaction) save(); else transaction(save);
  assert.equal(orderKind(jobId), 'two-sided', 'the store reads the order as two-sided');
}

/** The settled start of `order`, with its Vet operation, as the admission transaction leaves it. */
export function settledStart(order, at) {
  return { ...order, state: 'settled', admittedAt: at, rev: 1, contextOutcome: 'success', vetOperationId: 'TEST-vet-' + order.jobId };
}

/** Starts a two-sided order that has no Agreement yet: its owner, its settled start and its saved admission. Repeating it changes nothing. */
export function startTwoSidedOrder(store, order, at) {
  const { db, transaction, reserveAdmissionWithin } = sellerStoreInternals(store);
  const start = () => {
    if (!db.prepare('SELECT 1 FROM kit_context_admissions WHERE jobId = ?').get(order.jobId)) {
      reserveAdmissionWithin(order, at);
      db.prepare('INSERT INTO kit_context_admissions VALUES (?, ?, ?, ?, 1, ?)').run(order.jobId, order.buyer, at, 'settled', JSON.stringify(settledStart(order, at)));
    }
    saveBuyerAdmission(store, order, at);
  };
  if (db.inTransaction) start(); else transaction(start);
}

/**
 * The readers of the seller's own records, which the host gives its store together. `facts(jobId)` answers `{ started, paid }`, whether
 * commitment work and a payment are kept, and `view(target)` is the wire journal's view of a step. The payment reader is not among them.
 */
export const sellerRecords = (facts, view = () => ({ state: 'none' })) => ({ wireOperationView: view, retainsOrder: () => true,
  retainsCommitmentWork: jobId => facts(jobId).started, holdsPayment: jobId => facts(jobId).paid });
