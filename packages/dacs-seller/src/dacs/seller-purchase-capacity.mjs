// Purchase capacity on the transport store's one SQLite owner. An admitted purchase holds one allocation with a slot of 17
// reservation units per route; a charged request spends one unit of its slot, or one general unit, as the accounting row it commits.
// `used` is the accounting rows that still count (a refused row or a settled repeat stops counting once its request has expired, and
// every expired row of a retired job does unless its effect is unresolved), `allotted` the unspent units of the open slots of
// live allocations, and `free` is what is left of `maxRecords`. Nothing here signs, sends or deletes a journal file.
import { randomUUID } from 'node:crypto';
import { canonicalize, isCanonicalJobId } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS as PATHS, wireOperationId } from '@kynesyslabs/dacs/wire';
import { SellerTransportError, pinValid, sellerStoreInternals } from './seller-transport-auth.mjs';

/** The reservation units one route's slot of an allocation holds. */
export const SLOT_UNITS = 17;
const DEFAULT_MAX_RECORDS = 10000;
const STORE_CAPACITY_CODE = 'peer_store_capacity';
const BASE_ROUTES = Object.freeze([PATHS.context, PATHS.proposals, PATHS.commitments, PATHS.payments]);
const OPERATION_STATES = Object.freeze(['none', 'pending', 'ended', 'completed']);
const GENERAL = Object.freeze({ class: 'general' });
const HASH = /^[0-9a-f]{64}$/;
const SCHEMA = `CREATE TABLE IF NOT EXISTS kit_allocations (jobId TEXT PRIMARY KEY, allocationId TEXT NOT NULL UNIQUE,
    state TEXT NOT NULL CHECK (state IN ('live', 'released')), rev INTEGER NOT NULL, record TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS kit_capacity_exhaustion (allocationId TEXT NOT NULL, route TEXT NOT NULL, operationId TEXT NOT NULL,
    jobId TEXT NOT NULL, cause TEXT NOT NULL, refusals INTEGER NOT NULL, PRIMARY KEY (allocationId, route));
  CREATE INDEX IF NOT EXISTS kit_reservations_allocation ON kit_reservations(allocationId)`;
// A capacity belongs to the one store it was built on; admission asks before it serves.
const owners = new WeakMap();

const isUint = (value) => Number.isSafeInteger(value) && value >= 0;
const fail = (code, status) => { throw new SellerTransportError(code, status); };
const sameParties = (allocation, purchase) => allocation.buyer === purchase.buyer && allocation.seller === purchase.seller
  && canonicalize(allocation.listingPin) === canonicalize(purchase.listingPin);
/** The units `slot` (`{ state, spent }`) still holds back: what is left of SLOT_UNITS while it is open, 0 once it is closed. */
export const unspent = (slot) => (slot.state === 'open' ? Math.max(0, SLOT_UNITS - slot.spent) : 0);
function requirePurchase(purchase) {
  if (!isCanonicalJobId(purchase?.jobId) || typeof purchase.buyer !== 'string' || typeof purchase.seller !== 'string' || !pinValid(purchase.listingPin)) {
    throw new TypeError('a purchase is a canonical job, exact buyer and seller strings and a valid Listing pin');
  }
  return purchase;
}

/** Whether `capacity` is the capacity `createPurchaseCapacity` built on `store`. */
export function ownsPurchaseCapacity(store, capacity) {
  return typeof capacity === 'object' && capacity !== null && owners.get(capacity) === store;
}

/**
 * Creates the purchase capacity on `store`'s SQLite owner (one per store and `maxRecords`); `sessionState` must be that store's own
 * observation adapter (`sellerStoreInternals(store).sessionState`) and `now` its clock. With `journalRoom` (createWalletJournalRoom) it
 * gives that room its open orders, each live allocation's job and open routes, and a new purchase must fit there too. The cleanup closes a two-sided job
 * that `finishedOrder(jobId)` answers true for as `finalised`; its reads stay answered while its profile is kept. It binds the store's terminal cleanup, so a
 * terminal job's closure and the release of its allocation commit together. `terminalSession(jobId)` and `flushTerminalObservations()`
 * forward to the store's check and pending-observation barrier. Throws TypeError for an option it cannot use, or a store that already has
 * a capacity. The `Within` methods run in the
 * store's open transaction and throw TypeError outside it; every snapshot is detached and frozen. A return is a compare-and-swap on the
 * allocation's one revision: it answers the units it freed, and 0 for a stale, repeated or unknown one. Refusals are SellerTransportErrors.
 */
export function createPurchaseCapacity({ store, now, maxRecords = DEFAULT_MAX_RECORDS, commitOnSignature = false, sessionState, journalRoom = null, finishedOrder = null }) {
  const internals = sellerStoreInternals(store), { db, transaction } = internals;
  if (!isUint(maxRecords) || maxRecords === 0 || typeof commitOnSignature !== 'boolean' || typeof now !== 'function' || sessionState !== internals.sessionState) {
    throw new TypeError("purchase capacity needs a positive maxRecords, a boolean commitOnSignature, a clock and the store's own session-state adapter");
  }
  const routes = commitOnSignature ? [...BASE_ROUTES, PATHS.commitmentSignature] : BASE_ROUTES;
  db.exec(SCHEMA);

  // The spend of a slot is the purchase-class accounting rows naming it, so a unit is spent in the same commit as its row.
  function snapshot(found) {
    const spent = new Map(db.prepare("SELECT route, COUNT(*) AS n FROM kit_reservations WHERE allocationId = ? AND class = 'purchase' GROUP BY route").all(found.allocationId).map((row) => [row.route, row.n]));
    const stored = JSON.parse(found.record);
    return Object.freeze({ ...stored, listingPin: Object.freeze(stored.listingPin), state: found.state, rev: found.rev,
      slots: Object.freeze(Object.fromEntries(Object.entries(stored.slots).map(([route, state]) => [route, Object.freeze({ spent: spent.get(route) ?? 0, state })]))) });
  }
  const byJob = (jobId) => { const found = db.prepare('SELECT * FROM kit_allocations WHERE jobId = ?').get(jobId); return found ? snapshot(found) : null; };
  const byId = (allocationId) => { const found = db.prepare('SELECT * FROM kit_allocations WHERE allocationId = ?').get(allocationId); return found ? snapshot(found) : null; };
  const liveAllocations = () => db.prepare("SELECT * FROM kit_allocations WHERE state = 'live'").all().map(snapshot);
  function totals() {
    const used = internals.retainedReservationCount(now());
    const allotted = liveAllocations().reduce((sum, row) => sum + Object.values(row.slots).reduce((units, slot) => units + unspent(slot), 0), 0);
    return { used, allotted, free: maxRecords - used - allotted };
  }
  const allotment = () => SLOT_UNITS * routes.length;
  journalRoom?.bindOpenOrders(() => liveAllocations().map(({ jobId, slots }) => ({ jobId, openRoutes: Object.keys(slots).filter((route) => slots[route].state === 'open') })));
  function fitsNewPurchase() {
    if (totals().free < allotment()) return false;
    if (journalRoom === null) return true;
    // Filing reads committed retirement proof and commits to a different database.
    if (!db.inTransaction) return journalRoom.fitsNewOrder();
    try { return journalRoom.report().ordersFit > 0; } catch { return false; }
  }
  function requireWithin() {
    if (!db.inTransaction) throw new TypeError('purchase capacity changes run in the store transaction');
  }

  function allocateWithin(purchase) {
    requireWithin();
    requirePurchase(purchase);
    const held = byJob(purchase.jobId);
    if (held !== null) {
      if (!sameParties(held, purchase)) fail('peer_operation_mismatch', 409);
      return held;
    }
    if (!fitsNewPurchase()) fail('seller_not_ready', 503);
    const { jobId, buyer, seller, listingPin } = purchase, allocationId = randomUUID();
    const record = { allocationId, jobId, buyer, seller, listingPin, slots: Object.fromEntries(routes.map((route) => [route, 'open'])) };
    db.prepare("INSERT INTO kit_allocations (jobId, allocationId, state, rev, record) VALUES (?, ?, 'live', 1, ?)").run(jobId, allocationId, JSON.stringify(record));
    return byJob(jobId);
  }
  function allocationWithin(jobId) {
    requireWithin();
    if (!isCanonicalJobId(jobId)) throw new TypeError('an allocation is read by canonical job');
    return byJob(jobId);
  }

  // The route's slot is spendable by an authorized exact-match first execution or by a recovery of an ended or expired attempt.
  function purchaseStage(input, allocation, exactBinding) {
    const slot = allocation?.state === 'live' && sameParties(allocation, input) ? allocation.slots[input.route] : undefined;
    if (!input.retainedWork || slot?.state !== 'open' || slot.spent >= SLOT_UNITS) return false;
    const { inspection } = input;
    if (inspection.state === 'none') return true;
    if (inspection.state === 'ended') return exactBinding;
    return inspection.state === 'pending' && exactBinding && isUint(inspection.leaseUntil) && inspection.leaseUntil <= now();
  }
  function classify(input) {
    const { jobId, route, binding, inspection, retainedWork } = input ?? {};
    requirePurchase(input);
    if (typeof route !== 'string' || !HASH.test(binding) || typeof retainedWork !== 'boolean' || !OPERATION_STATES.includes(inspection?.state)) {
      throw new TypeError('classification needs a route, the binding, an operation view and the retained-work flag');
    }
    const exactBinding = inspection.state !== 'none' && inspection.binding === binding, { free } = totals();
    if (inspection.state === 'completed' && exactBinding && free <= 0) return Object.freeze({ class: 'completed-at-capacity', outcome: Object.freeze(structuredClone(inspection.outcome)) });
    const allocation = byJob(jobId);
    if (purchaseStage(input, allocation, exactBinding)) return Object.freeze({ class: 'purchase-stage', allocationId: allocation.allocationId, allocationRev: allocation.rev, route });
    // Old four-slot orders have no early-commitment slot and must use the ordinary commitment route.
    if (commitOnSignature && route === PATHS.commitmentSignature && inspection.state === 'none'
      && allocation?.state === 'live' && sameParties(allocation, input) && !Object.hasOwn(allocation.slots, route)
      && internals.orderKind(jobId) !== 'ordinary') {
      fail('signature_commitment_disabled', 422);
    }
    if (free < 1) fail(STORE_CAPACITY_CODE, 503);
    return GENERAL;
  }

  // An exhaustion annotation is kept only for a genuine retained operation of a live allocation, at most one per allocation and route.
  function recordExhaustion({ operationId, jobId, route, cause } = {}) {
    if (db.inTransaction) throw new TypeError('an exhaustion record is written after the refused work rolled back');
    if (cause !== STORE_CAPACITY_CODE || !HASH.test(operationId) || !isCanonicalJobId(jobId) || !routes.includes(route)) throw new TypeError('an exhaustion record names a capacity refusal of an enabled route');
    transaction(() => {
      const allocation = byJob(jobId);
      if (allocation?.state !== 'live' || allocation.slots[route]?.state !== 'open' || operationId !== wireOperationId({ seller: allocation.seller, jobId, path: route }) || totals().free >= 1) return;
      if (!db.prepare('SELECT 1 FROM kit_reservations WHERE jobId = ? AND route = ? AND operationId = ? AND buyer = ? LIMIT 1').get(jobId, route, operationId, allocation.buyer)) return;
      db.prepare(`INSERT INTO kit_capacity_exhaustion (allocationId, route, operationId, jobId, cause, refusals) VALUES (?, ?, ?, ?, ?, 1)
        ON CONFLICT (allocationId, route) DO UPDATE SET refusals = refusals + 1`).run(allocation.allocationId, route, operationId, jobId, cause);
    });
  }

  // The one compare-and-swap behind both returns: `route` closes that slot, no route closes every open slot and releases the allocation.
  function returnWithin({ allocationId, allocationRev, refused = false }, route) {
    requireWithin();
    if (typeof allocationId !== 'string' || !isUint(allocationRev)) throw new TypeError('a return names the allocation id and its revision');
    const held = byId(allocationId);
    if (held?.state !== 'live' || held.rev !== allocationRev || (route !== undefined && held.slots[route]?.state !== 'open')) return 0;
    if (route === undefined && refused !== true && internals.orderKind(held.jobId) !== 'ordinary'
      && !internals.finishedOrUnpaid(held.jobId, { allowUncharged: true })) return 0;
    const closing = Object.entries(held.slots).filter(([name, slot]) => slot.state === 'open' && (route === undefined || name === route));
    const closed = new Set(closing.map(([name]) => name));
    const record = { allocationId, jobId: held.jobId, buyer: held.buyer, seller: held.seller, listingPin: held.listingPin,
      slots: Object.fromEntries(Object.entries(held.slots).map(([name, slot]) => [name, closed.has(name) ? 'returned' : slot.state])) };
    const changed = db.prepare('UPDATE kit_allocations SET state = ?, rev = ?, record = ? WHERE allocationId = ? AND rev = ?')
      .run(route === undefined ? 'released' : 'live', allocationRev + 1, JSON.stringify(record), allocationId, allocationRev).changes;
    return changed === 1 ? closing.reduce((units, [, slot]) => units + unspent(slot), 0) : 0;
  }
  function returnRouteSlotWithin(input) {
    if (!routes.includes(input?.route)) throw new TypeError('a slot return names an enabled purchase route');
    return returnWithin(input, input.route);
  }
  const releaseAllWithin = (input) => returnWithin(input);

  // The store's closure writer calls this in its transaction for each job it closes: the job's live allocation, if any, is released once.
  function releaseLiveWithin(jobId) {
    const live = byJob(jobId);
    if (live?.state === 'live') releaseAllWithin({ allocationId: live.allocationId, allocationRev: live.rev });
  }
  // The store's adapter observes each live allocation's job (a closure answers first); a terminal one is closed and released by the
  // store's writer in a transaction of its own, so a failure leaves neither the closure nor the release. A job that `keepOpen({ jobId, seller })`
  // answers true for is not observed at all, so cleanup writes no closure for it and its allocation stays live.
  const canFinishFromDelivery = jobId => finishedOrder !== null && internals.orderKind(jobId) === 'two-sided';
  function releaseTerminalAllocations(keepOpen = () => false) {
    if (db.inTransaction) throw new TypeError('terminal cleanup opens its own transaction');
    for (const { jobId, seller } of liveAllocations()) {
      if (keepOpen({ jobId, seller })) continue;
      try { sessionState({ jobId }, 'cleanup', canFinishFromDelivery(jobId) && finishedOrder(jobId) === true ? 'finalised' : null); }
      catch (error) {
        if (error?.code !== 'session_admission_unavailable' || error.status !== 503) throw error;
      }
    }
  }

  function retainedAllocated(input) {
    requirePurchase(input);
    if (typeof input.stageAuthorized !== 'boolean') throw new TypeError('the retained-stage flag needs the host\'s stageAuthorized boolean');
    const allocation = input.stageAuthorized && routes.includes(input.route) ? byJob(input.jobId) : null;
    return allocation?.state === 'live' && sameParties(allocation, input) && (Object.hasOwn(allocation.slots, input.route) || internals.orderKind(input.jobId) === 'ordinary');
  }
  function capacityReport() {
    const { used, allotted, free } = totals();
    const exhausted = db.prepare(`SELECT e.operationId, e.jobId, e.route, e.cause FROM kit_capacity_exhaustion e
      JOIN kit_allocations a ON a.allocationId = e.allocationId WHERE a.state = 'live' ORDER BY a.rowid, e.route`).all().map((row) => Object.freeze({ ...row }));
    return Object.freeze({ maxRecords, used, allotted, free, allotment: allotment(), ready: fitsNewPurchase(),
      allocations: Object.freeze(db.prepare('SELECT * FROM kit_allocations ORDER BY rowid').all().map(snapshot)), exhausted: Object.freeze(exhausted) });
  }

  // The coordinator's checks, which the store owns: its closure, its observer and its pending-observation barrier.
  const terminalSession = (jobId, route) => internals.terminalSession(jobId, route, canFinishFromDelivery(jobId));
  const flushTerminalObservations = () => internals.flushTerminalObservations();

  const capacity = Object.freeze({ allotment, fitsNewPurchase, allocateWithin, allocationWithin, classify, recordExhaustion,
    returnRouteSlotWithin, releaseAllWithin, releaseTerminalAllocations, terminalSession, flushTerminalObservations, retainedAllocated, capacityReport });
  internals.bindTerminalCleanup(releaseLiveWithin);
  owners.set(capacity, store);
  return capacity;
}
