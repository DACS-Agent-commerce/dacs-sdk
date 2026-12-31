import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { canonicalize, DACS_STANDARD_PIN, sha256Hex } from '@kynesyslabs/dacs';
import { PHASE1_MODULE_VERSIONS, PHASE1_PROFILE_REVISION } from '@kynesyslabs/dacs/ingress/v1';
import { DACS_SELLER_HTTP_PATHS as PATHS } from '@kynesyslabs/dacs/wire';
import { createSellerTransportStore, sellerStoreInternals } from '../src/dacs/seller-transport-auth.mjs';
import { createPurchaseCapacity } from '../src/dacs/seller-purchase-capacity.mjs';
import { BUYER, JOB, SELLER, PIN, T0 } from './helpers/reservation-accounting-fixture.mjs';

const purchase = { buyer: BUYER.claim, seller: SELLER.claim, listingPin: PIN, jobId: JOB };
const now = () => T0;
function setup(t, directed, options = {}, transport = null) {
  const dir = mkdtempSync(join(tmpdir(), 'TEST-ordinary-returns-'));
  const store = (transport?.createSellerTransportStore ?? createSellerTransportStore)({ path: join(dir, 'transport.sqlite'), now, holdsPayment: () => false,
    wireOperationView: () => ({ state: 'none' }), readPaymentState: () => { throw Error('unavailable'); }, ...options });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const { db, sessionState, transaction, orderKind } = (transport?.sellerStoreInternals ?? sellerStoreInternals)(store);
  if (directed) {
    const bytes = Buffer.from('{}');
    const admission = canonicalize({ jobId: JOB, party: BUYER.claim, role: 'buyer', admittedAt: T0,
      pin: { base: DACS_STANDARD_PIN, revision: PHASE1_PROFILE_REVISION, modules: PHASE1_MODULE_VERSIONS } });
    db.prepare('INSERT INTO kit_saved_requests VALUES (?, ?, ?, ?, ?, ?)').run(JOB, bytes, sha256Hex(bytes), sha256Hex('policy'), admission, T0);
  }
  assert.equal(orderKind(JOB), directed ? 'two-sided' : 'ordinary');
  if (transport) return transport.sellerStoreInternals(store);
  const capacity = createPurchaseCapacity({ store, now, sessionState, commitOnSignature: true });
  const allocation = transaction(() => capacity.allocateWithin(purchase));
  return { store, db, capacity, transaction, allocation };
}

test('a four-slot allocation keeps ordinary classification and returns, while a two-sided one needs proof', t => {
  for (const directed of [false, true]) {
    const { capacity, db, allocation, transaction } = setup(t, directed);
    const route = PATHS.commitmentSignature;
    const record = JSON.parse(db.prepare('SELECT record FROM kit_allocations WHERE jobId = ?').get(JOB).record);
    delete record.slots[route];
    db.prepare('UPDATE kit_allocations SET record = ? WHERE jobId = ?').run(JSON.stringify(record), JOB);
    const input = { ...purchase, route, binding: sha256Hex('binding'), retainedWork: true, inspection: { state: 'none' } };
    if (directed) assert.throws(() => capacity.classify(input), { code: 'signature_commitment_disabled' });
    else assert.equal(capacity.classify(input).class, 'general');
    assert.equal(capacity.retainedAllocated({ ...input, stageAuthorized: true }), !directed);
    const returned = transaction(() => capacity.releaseAllWithin({ allocationId: allocation.allocationId, allocationRev: allocation.rev }));
    assert.equal(returned, directed ? 0 : 68);
  }
});

import { privateModule } from './helpers/private-module.mjs';
const { createContextAdmissionTransaction, admissionTransactionInternals } = await privateModule(
  new URL('../src/dacs/seller-admission-transaction.mjs', import.meta.url), [],
  source => source.replace('Object.freeze({ ownedIntent })', 'Object.freeze({ ownedIntent, closeWithin })'));

for (const kind of ['no-intent', 'never-dispatched']) test(`compensation after ${kind} requires additional proof only for a two-sided order`, t => {
  for (const directed of [false, true]) {
    const { store, capacity, transaction, db } = setup(t, directed);
    const noop = () => null;
    const api = createContextAdmissionTransaction({ store, capacity, policy: { reserve: noop, release: noop },
      effectEvidence: noop, inspectContextOutcome: noop, completeWire: noop, now, ready: noop, stopped: noop, deadlines: { policyMs: 100 } });
    const row = { ...purchase, rev: 1, admittedAt: null, state: 'compensating', compensation: { evidence: [{ kind }] } };
    db.prepare('INSERT INTO kit_context_admissions VALUES (?, ?, NULL, ?, 1, ?)').run(JOB, BUYER.claim, row.state, JSON.stringify(row));
    if (kind === 'never-dispatched') db.prepare('INSERT INTO peer_jobs VALUES (?, ?)').run(JOB, '{}');
    const close = () => transaction(() => admissionTransactionInternals(api).closeWithin(row, { state: 'aborted' }));
    if (directed) assert.throws(close, { code: 'context_compensation_undetermined' });
    else assert.equal(close().state, 'aborted');
    assert.equal(capacity.capacityReport().allotted, directed ? 85 : 0);
  }
});

test('a later retirement pass leaves the ordinary peer binding in place', async t => {
  // Both jobs have already passed terminal checks. Only the cleanup decision differs.
  const transport = await privateModule(new URL('../src/dacs/seller-transport-auth.mjs', import.meta.url), [],
    source => source.replace(/const terminalForReclamation = jobId => .*;/, 'const terminalForReclamation = () => true;'));
  for (const directed of [false, true]) {
    const { db, transaction, retireSlotsWithin } = setup(t, directed, { keepsPurchase: () => true }, transport);
    db.prepare('INSERT INTO peer_jobs VALUES (?, ?)').run(JOB, '{}');
    db.prepare('INSERT INTO kit_slot_retirements (job, job_retired, context_retired) VALUES (?, 1, 1)').run(JOB);
    db.prepare('INSERT INTO kit_job_holds VALUES (?, ?, ?, ?, 0)').run(JOB, BUYER.claim, SELLER.claim, canonicalize(PIN));
    db.prepare('INSERT INTO kit_reservations VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, NULL, 1)')
      .run('res-1', BUYER.claim, JOB, 'op-1', PATHS.payments, 'general', sha256Hex('req'), T0, 'completed');
    db.prepare('INSERT INTO kit_payment_requests VALUES (?, ?, ?)').run('res-1', '{}', '{}');
    transaction(() => retireSlotsWithin(T0, JOB, { jobs: [], contexts: [] }));
    assert.equal(Boolean(db.prepare('SELECT job FROM peer_jobs WHERE job = ?').get(JOB)), !directed);
    assert.equal(Boolean(db.prepare('SELECT key FROM kit_payment_requests WHERE key = ?').get('res-1')), true);
  }
});

test('an unreadable unpaid line gives only an ordinary job the provisional check, and neither job a release', async t => {
  const transport = await privateModule(new URL('../src/dacs/seller-transport-auth.mjs', import.meta.url), [],
    source => source.replace('storeInternals.set(store, Object.freeze({', 'storeInternals.set(store, Object.freeze({ retireUnpaidOrder,')
      .replace('retireSlotsWithin(time, job, { capacity: true, jobs: [] });', 'return finalCheck;'));
  for (const directed of [false, true]) {
    const port = setup(t, directed, {}, transport);
    port.closeUnpaidOrder(() => { throw Error('unreadable'); });
    assert.equal(port.retireUnpaidOrder(JOB, T0), directed ? null : JOB);
    assert.equal(port.db.prepare('SELECT job FROM kit_slot_retirements').get(), undefined);
  }
});
