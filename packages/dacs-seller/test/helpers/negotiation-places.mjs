import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateCanonicalJobId, sha256Hex } from '@kynesyslabs/dacs';
import { createTalkStore } from '../../src/dacs/negotiation/store.mjs';
import { createTalkReservations } from '../../src/dacs/negotiation/reservations.mjs';
import { addressForClaim } from '../../src/dacs/demos-claims.mjs';
import { createSellerTransportStore, sellerStoreInternals } from '../../src/dacs/seller-transport-auth.mjs';
import { createPurchaseCapacity } from '../../src/dacs/seller-purchase-capacity.mjs';
import { createAccountingReconciler } from '../../src/dacs/accounting-reconciliation.mjs';
import { createHostReadiness } from '../../src/readiness.mjs';
import { initial } from './negotiation-store.mjs';

export const minute = 60_000;
export const start = initial().lastClock;
export const B = start + 90 * minute;
export const units = 68;
export const ok = (value) => ({ ok: true, value });
export const clear = { noIssue: true, openAttempt: false, commitmentWork: false, payment: false };

export function request(index, person = index) {
  const jobId = generateCanonicalJobId({ timestamp: start, entropy: Buffer.alloc(10, index) });
  const buyer = 'did:demos:agent:' + sha256Hex('buyer-' + person);
  const listingPin = { listingId: 'quote', version: index, contentHash: sha256Hex('pin-' + index) };
  return { jobId, buyer, seller: initial().binding.seller, listingPin, contextScopeHash: sha256Hex(jobId), continuation: false };
}

export function binding({ jobId, buyer, seller, listingPin, contextScopeHash }) {
  return { jobId, buyer, seller, listingPin, contextScopeHash, wallet: addressForClaim(buyer), operationId: 'op-' + jobId,
    session: { id: 's-' + jobId, expiresAt: B + 30 * minute } };
}

export async function world(t, options = {}) {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'TEST-places-'));
  const directory = join(dataDirectory, 'transport');
  await mkdir(directory, { mode: 0o700 });
  const w = { dataDirectory, time: start, elapsed: 0, proofs: new Map(), events: [], ordinary: () => 'aborted-by-self' };
  t.mock.getter(performance, 'timeOrigin', () => start);
  t.mock.method(performance, 'now', () => w.elapsed);
  const now = () => w.time;
  t.after(async () => { w.store?.close(); await rm(dataDirectory, { recursive: true, force: true }); });

  w.restart = async (overrides = {}) => {
    w.store?.close();
    const { talk } = await createTalkStore({ dataDirectory });
    assert.ok(talk);
    w.talk = talk;
    const host = { talk, now, listing: { validity: {}, pipeline: [{ parameters: { timeoutSec: 300, maxTurns: 4 } }] },
      maxOpenTalks: 3, maxOpenPerBuyer: 2, settings: { answerMode: 'ask' }, settingsRevision: 'one',
      admissionKind(jobId) {
        const saved = w.internal.db.prepare('SELECT record FROM kit_context_admissions WHERE jobId = ?').get(jobId);
        if (!saved) return null;
        return Object.hasOwn(JSON.parse(saved.record), 'price') ? 'fixed' : 'rfq';
      },
      readBinding: async (input) => ok(binding(input)),
      inspect: async (row) => w.proofs.get(row.jobId) ?? ok({ ...clear, commitmentWork: Boolean(w.commitment(row)) }),
      cleanup: (target, source) => {
        w.events.push('cleanup');
        return w.internal.sessionState(target, source);
      }, ...options, ...overrides };
    w.host = host;
    w.places = createTalkReservations(target => w.ordinary(target), host);
    w.store = createSellerTransportStore({ path: join(directory, 'transport.sqlite'), now,
      wireOperationView: host.wireOperationView, retainsCommitmentWork: host.retainsCommitmentWork, holdsPayment: host.holdsPayment,
      contextSessionState: w.places.sessionState, maxJobs: host.maxJobs ?? 100 });
    w.internal = sellerStoreInternals(w.store);
    w.internal.db.exec('CREATE TABLE IF NOT EXISTS test_commitments (jobId TEXT PRIMARY KEY, record TEXT)');
    w.capacity = createPurchaseCapacity({ store: w.store, sessionState: w.internal.sessionState, now,
      maxRecords: host.maxReservationUnits ?? 1000, journalRoom: host.journalRoom ?? null });
  };
  await w.restart();
  w.commitment = ({ jobId }) => JSON.parse(w.internal.db.prepare('SELECT record FROM test_commitments WHERE jobId = ?').get(jobId)?.record ?? 'null');
  w.commit = async (input, amountOs) => {
    const { purchase } = await w.row(input);
    const record = { jobId: input.jobId, agreementHash: purchase.agreementHash, amountOs, createdAt: now(), deadline: now() + 21600_000 };
    w.internal.db.prepare('INSERT INTO test_commitments VALUES (?, ?)').run(input.jobId, JSON.stringify(record));
    return record;
  };
  w.row = async ({ jobId }) => (await w.talk.load('seller', jobId)).record;
  w.save = async (input, patch) => {
    const row = await w.row(input);
    const next = { ...row, revision: row.revision + 1, lastClock: now(), ...patch };
    assert.equal((await w.talk.compareAndSwap('seller', row.jobId, row.revision, next)).status, 'written');
  };
  w.allocate = (input) => w.internal.transaction(() => {
    w.internal.reserveAdmissionWithin(input, now());
    w.internal.db.prepare('INSERT INTO kit_context_admissions VALUES (?, ?, ?, ?, ?, ?)').run(
      input.jobId, input.buyer, now(), 'settled', 1, JSON.stringify(input));
    return w.capacity.allocateWithin(input);
  });
  w.begin = async (input) => {
    assert.equal(await w.places.reserveTalk(input), true);
    return w.allocate(input);
  };
  w.closure = ({ jobId }) => w.internal.db.prepare('SELECT state FROM kit_terminal_closures WHERE jobId = ?').get(jobId)?.state;
  w.sweep = async () => {
    const result = await w.places.sweep();
    assert.equal(result.ok, true, result.code);
    w.capacity.releaseTerminalAllocations();
    w.internal.transaction(() => w.internal.retireSlotsWithin(now()));
    return [result.value.used, w.capacity.capacityReport().allotted / units];
  };
  w.readiness = () => createHostReadiness({ draining: () => false, kill_present: () => false, journal_unavailable: () => false,
    kit_admission_cleanup_pending: () => false, kit_journal_accounting_mismatch: () => false, deployment_record_ending: () => false,
    kit_operation_guard_off: () => false, kit_capacity_drain: () => !w.capacity.fitsNewPurchase() }).current();
  w.consistent = () => {
    createAccountingReconciler({ store: w.store, capacity: w.capacity, journal: {}, inspectOperation: () => ({ state: 'none' }) });
    w.internal.db.prepare("INSERT INTO kit_accounting_reconciliation VALUES (1, 'consistent', NULL)").run();
  };
  return w;
}
