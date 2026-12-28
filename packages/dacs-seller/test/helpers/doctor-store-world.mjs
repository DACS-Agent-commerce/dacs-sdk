// Unshipped transport store fixtures for the doctor's readiness check: the real store, purchase capacity and admission transaction
// made at <dataDirectory>/transport/transport.sqlite on a test clock, the startup reconciliation row a first start leaves, and raw
// writes of the persisted rows each readiness hold reads.
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalize, generateCanonicalJobId } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS as PATHS, wireOperationId } from '@kynesyslabs/dacs/wire';
import { createContextAdmissionTransaction } from '../../src/dacs/seller-admission-transaction.mjs';
import { createPurchaseCapacity } from '../../src/dacs/seller-purchase-capacity.mjs';
import { createSellerTransportStore, sellerStoreInternals } from '../../src/dacs/seller-transport-auth.mjs';

const hash = (text) => createHash('sha256').update(String(text)).digest('hex');
/** The seller every fixture row names. */
export const STORE_SELLER = `did:demos:agent:${hash('TEST-doctor-seller')}`;
const BUYER = `did:demos:agent:${hash('TEST-doctor-buyer')}`;
const PIN = Object.freeze({ listingId: 'TEST-doctor-listing', version: 1, contentHash: hash('TEST-doctor-listing') });
// The startup reconciliation's table, as a first start makes it.
const RECONCILIATION_SCHEMA = `CREATE TABLE IF NOT EXISTS kit_accounting_reconciliation (id INTEGER PRIMARY KEY CHECK (id = 1),
  state TEXT NOT NULL CHECK (state IN ('consistent', 'mismatch')), cause TEXT)`;

/** The canonical job id the fixtures use for `index`, made at `timestamp`. */
export const storeJob = (index, timestamp = Date.UTC(2026, 10, 4, 12)) => generateCanonicalJobId({ timestamp, entropy: Buffer.alloc(10, index) });

/**
 * Opens the live store under `dataDirectory` as the host does, with its purchase capacity of `maxRecords` and an admission transaction,
 * all on `clock.now`, and records a consistent startup reconciliation unless `reconciled` is false. Returns `{ store, capacity,
 * admission, db, admit, allocate, charge, exhaust, close }`; the row writers are described where they are defined.
 */
export function openLiveStore(dataDirectory, { clock, maxRecords, reconciled = true }) {
  const transport = join(dataDirectory, 'transport');
  mkdirSync(transport, { recursive: true, mode: 0o700 });
  const store = createSellerTransportStore({ path: join(transport, 'transport.sqlite'), maxRecords, now: () => clock.now });
  const internals = sellerStoreInternals(store), { db } = internals;
  const capacity = createPurchaseCapacity({ store, now: () => clock.now, maxRecords, sessionState: internals.sessionState });
  const admission = createContextAdmissionTransaction({ store, capacity, now: () => clock.now, ready: () => true, stopped: () => false,
    policy: { async reserve() { return null; }, async release() {} }, effectEvidence: async () => [], inspectContextOutcome: () => ({ state: 'none' }),
    completeWire: () => {}, deadlines: { policyMs: 10000 } });
  if (reconciled) {
    db.exec(RECONCILIATION_SCHEMA);
    db.prepare("INSERT INTO kit_accounting_reconciliation (id, state, cause) VALUES (1, 'consistent', NULL)").run();
  }
  const world = { store, capacity, admission, db, close: () => store.close() };
  // An admission row of `jobId` in `state`, admitted at `admittedAt` (any stored value), with `cleanup` merged into a settled cleanup.
  world.admit = (jobId, { state = 'admitted', admittedAt = clock.now, cleanup = {} } = {}) => db.prepare(`INSERT INTO kit_context_admissions
    (jobId, buyer, admittedAt, state, rev, record) VALUES (?, ?, ?, ?, 1, ?)`).run(jobId, BUYER, admittedAt, state,
    JSON.stringify({ cleanup: { releasePending: false, holdCall: 'settled', cause: null, tries: 0, ...cleanup } }));
  // A live allocation of `jobId` through the capacity itself; returns its snapshot.
  world.allocate = (jobId) => internals.transaction(() => capacity.allocateWithin({ jobId, buyer: BUYER, seller: STORE_SELLER, listingPin: PIN }));
  // `count` committed accounting rows of `jobId` on `route` at `at` in `state`, purchase units of `allocationId` when given.
  world.charge = (jobId, route, count, { allocationId = null, at = clock.now, state = 'completed' } = {}) => {
    db.prepare('INSERT OR IGNORE INTO kit_job_holds VALUES (?, ?, ?, ?, ?)').run(jobId, BUYER, STORE_SELLER, canonicalize(PIN), Number(route === PATHS.context));
    for (let n = 0; n < count; n++) {
      db.prepare(`INSERT INTO kit_reservations (key, buyer, jobId, operationId, route, allocationId, class, requestHash, at, state, rev)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 2)`).run(hash(`${jobId}-${route}-${at}-${state}-${n}-${allocationId}`), BUYER, jobId, wireOperationId({ seller: STORE_SELLER, jobId, path: route }),
        route, allocationId, allocationId === null ? 'general' : 'purchase', hash('TEST-request'), at, state);
    }
  };
  // The capacity refusal annotation of `allocation` (a snapshot) on `route`; returns the operation id it names.
  world.exhaust = (allocation, route) => {
    const operationId = wireOperationId({ seller: STORE_SELLER, jobId: allocation.jobId, path: route });
    db.prepare("INSERT INTO kit_capacity_exhaustion VALUES (?, ?, ?, ?, 'peer_store_capacity', 1)").run(allocation.allocationId, route, operationId, allocation.jobId);
    return operationId;
  };
  return world;
}
