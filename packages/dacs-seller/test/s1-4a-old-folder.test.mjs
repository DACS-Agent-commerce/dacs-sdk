// S1-4a: kit data-directory format marker one-way upgrade and four-slot order handling.
import './helpers/signature-commitment-host.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalize, fixedPriceAgreementLogicalAddress, generateCanonicalJobId } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS as PATHS, wireOperationId } from '@kynesyslabs/dacs/wire';
import { KIT_DATA_FORMAT } from '../src/dacs/kit-data-format.mjs';
import { createPurchaseCapacity } from '../src/dacs/seller-purchase-capacity.mjs';
import { createSellerTransportStore, sellerStoreInternals } from '../src/dacs/seller-transport-auth.mjs';
import { acquireSellerStateLock } from '../src/devnet-demo/seller-state-lock.mjs';
import { JOB, buyer, fixtureRecord, seller } from './helpers/protocol-fixture.mjs';
import { privateModule } from './helpers/private-module.mjs';
import { saveTwoSidedAdmission } from './helpers/saved-two-sided-order.mjs';
// The marker as the two-sided build keeps it. The host below runs the ordinary build, whose marker never changes.
const { assertKitDataFormat } = await privateModule(new URL('../src/dacs/kit-data-format.mjs', import.meta.url), [], source => source.replace("TP1_PROFILE_REVISION !== 'TP-1'", 'true'));
const { allocationSlots, earlyHostWorld } = await import('./helpers/early-commitment-host-world.mjs');

const MARKER = 'kit-format.json';
const BASE_ROUTES = [PATHS.commitments, PATHS.context, PATHS.proposals, PATHS.payments].sort();
const EARLY_ROUTES = [...BASE_ROUTES, PATHS.commitmentSignature].sort();
const T0 = Date.UTC(2026, 11, 1, 12);
const PIN = Object.freeze({ listingId: 's1-4a-listing', version: 1, contentHash: 'b'.repeat(64) });
const hash = (value) => createHash('sha256').update(String(value)).digest('hex');
const job = (n) => generateCanonicalJobId({ timestamp: T0, entropy: Buffer.alloc(10, n) });
const tempDir = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'TEST-s1-4a-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const classifyInput = (purchase, route, inspection = { state: 'none' }) => ({
  ...purchase, route, binding: hash('binding'), inspection, retainedWork: true,
});

function recordingSync(log, { failKind = null } = {}) {
  return {
    async file(handle, path) {
      await handle.sync();
      log.push({ kind: 'file', path });
      if (failKind === 'file') throw new Error('TEST injected file sync failure');
    },
    async directory(path) {
      log.push({ kind: 'directory', path });
      if (failKind === 'directory') throw new Error('TEST injected directory sync failure');
    },
  };
}

function storeWorld(t, { maxRecords = 10_000, commitOnSignature = false } = {}) {
  const dir = tempDir(t);
  mkdirSync(join(dir, 'transport'), { mode: 0o700 });
  const path = join(dir, 'transport', 'transport.sqlite');
  let clock = T0, store, internals, capacity, gen = 0, spent = 0;
  function open(enabled) {
    store?.close();
    store = createSellerTransportStore({
      path, now: () => clock, generation: `s1-4a-gen-${++gen}`,
      ready: () => capacity?.fitsNewPurchase() === true,
      contextSessionState: () => null,
    });
    internals = sellerStoreInternals(store);
    capacity = createPurchaseCapacity({ store, now: () => clock, maxRecords, commitOnSignature: enabled, sessionState: internals.sessionState });
  }
  open(commitOnSignature);
  t.after(() => store.close());
  const purchase = (n) => ({ jobId: job(n), buyer: buyer.claim, seller: seller.claim, listingPin: PIN });
  const within = (fn) => internals.transaction(fn);
  const charge = (jobId, route, count, allocationId = null) => {
    internals.db.prepare('INSERT OR IGNORE INTO kit_job_holds VALUES (?, ?, ?, ?, ?)').run(jobId, buyer.claim, seller.claim, canonicalize(PIN), Number(route === PATHS.context));
    for (let i = 0; i < count; i++) {
      internals.db.prepare(`INSERT INTO kit_reservations (key, buyer, jobId, operationId, route, allocationId, class, requestHash, at, state, rev)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'completed', 2)`).run(
        hash(`k-${++spent}`), buyer.claim, jobId, wireOperationId({ seller: seller.claim, jobId, path: route }),
        route, allocationId, allocationId === null ? 'general' : 'purchase', hash('req'), T0,
      );
    }
  };
  return {
    dir,
    reopen: open,
    purchase,
    within,
    charge,
    store: () => store,
    internals: () => internals,
    capacity: () => capacity,
    allocate: (p) => within(() => capacity.allocateWithin(p)),
    report: () => capacity.capacityReport(),
  };
}

test('marker handles all four setting and marker combinations and keeps the switch forward only', async (t) => {
  // 1. New folder, setting unset -> defaults to false (network default at S1-4a).
  const newUnset = tempDir(t);
  assert.equal(await assertKitDataFormat(newUnset), false);
  const offText = readFileSync(join(newUnset, MARKER), 'utf8');
  assert.deepEqual(JSON.parse(offText), { format: KIT_DATA_FORMAT });

  // 2. Existing off folder, setting unset -> keeps false without rewriting.
  const keepOffLog = [];
  assert.equal(await assertKitDataFormat(newUnset, recordingSync(keepOffLog)), false);
  assert.deepEqual(keepOffLog, []);
  assert.equal(readFileSync(join(newUnset, MARKER), 'utf8'), offText);

  // 3. Existing off folder, setting false -> keeps false without rewriting.
  const sameOffLog = [];
  assert.equal(await assertKitDataFormat(newUnset, recordingSync(sameOffLog), false), false);
  assert.deepEqual(sameOffLog, []);
  assert.equal(readFileSync(join(newUnset, MARKER), 'utf8'), offText);

  // 4. Existing off folder, setting true -> switches once forward under the folder lock, synced file before rename, synced dir after.
  const lock = await acquireSellerStateLock(newUnset);
  try {
    const upgradeLog = [];
    assert.equal(await assertKitDataFormat(newUnset, recordingSync(upgradeLog), true), true);
    assert.deepEqual(upgradeLog.map((e) => e.kind), ['file', 'directory']);
  } finally { lock.release(); }
  const onText = readFileSync(join(newUnset, MARKER), 'utf8');
  assert.deepEqual(JSON.parse(onText), { format: KIT_DATA_FORMAT, commitOnSignature: true });

  // 5. Existing on folder, setting true -> keeps true without rewriting.
  const sameOnLog = [];
  assert.equal(await assertKitDataFormat(newUnset, recordingSync(sameOnLog), true), true);
  assert.deepEqual(sameOnLog, []);
  assert.equal(readFileSync(join(newUnset, MARKER), 'utf8'), onText);

  // 6. Existing on folder, setting unset -> keeps true without rewriting.
  const keepOnLog = [];
  assert.equal(await assertKitDataFormat(newUnset, recordingSync(keepOnLog)), true);
  assert.deepEqual(keepOnLog, []);
  assert.equal(readFileSync(join(newUnset, MARKER), 'utf8'), onText);

  // 7. Existing on folder, setting false -> refused, marker untouched.
  await assert.rejects(assertKitDataFormat(newUnset, undefined, false), { code: 'commit_on_signature_invalid' });
  assert.equal(readFileSync(join(newUnset, MARKER), 'utf8'), onText);

  // 8. Invalid non-boolean setting -> refused.
  for (const bad of [null, 'true', 1, {}]) {
    await assert.rejects(assertKitDataFormat(newUnset, undefined, bad), { code: 'commit_on_signature_invalid' });
  }
});

test('stop between temp write and rename or before directory sync leaves a whole marker', async (t) => {
  // Failure at file sync (before rename): old off marker stays whole, no temp file left, retry switches cleanly.
  const dir1 = tempDir(t);
  await assertKitDataFormat(dir1, undefined, false);
  const oldBytes = readFileSync(join(dir1, MARKER), 'utf8');
  const failFileLog = [];
  await assert.rejects(assertKitDataFormat(dir1, recordingSync(failFileLog, { failKind: 'file' }), true), /file sync failure/);
  assert.deepEqual(failFileLog.map((e) => e.kind), ['file']);
  assert.equal(readFileSync(join(dir1, MARKER), 'utf8'), oldBytes);
  assert.deepEqual(readdirSync(dir1), [MARKER]);
  assert.equal(await assertKitDataFormat(dir1, undefined, true), true);
  assert.equal(JSON.parse(readFileSync(join(dir1, MARKER), 'utf8')).commitOnSignature, true);

  // Failure at directory sync (after atomic rename): new on marker is already whole, retry does not rewrite.
  const dir2 = tempDir(t);
  await assertKitDataFormat(dir2, undefined, false);
  const failDirLog = [];
  await assert.rejects(assertKitDataFormat(dir2, recordingSync(failDirLog, { failKind: 'directory' }), true), /directory sync failure/);
  assert.deepEqual(failDirLog.map((e) => e.kind), ['file', 'directory']);
  const newBytes = readFileSync(join(dir2, MARKER), 'utf8');
  assert.deepEqual(JSON.parse(newBytes), { format: KIT_DATA_FORMAT, commitOnSignature: true });
  const retryLog = [];
  assert.equal(await assertKitDataFormat(dir2, recordingSync(retryLog), true), true);
  assert.deepEqual(retryLog, []);
  assert.equal(readFileSync(join(dir2, MARKER), 'utf8'), newBytes);
  await assert.rejects(assertKitDataFormat(dir2, undefined, false), { code: 'commit_on_signature_invalid' });

  // Unpublished leftover temp file beside old marker (simulating SIGKILL between write and rename): old marker still read whole.
  const dir3 = tempDir(t);
  await assertKitDataFormat(dir3, undefined, false);
  writeFileSync(join(dir3, `${MARKER}.99999.deadbeef.tmp`), '{"format":"half');
  assert.equal(await assertKitDataFormat(dir3), false);
  assert.equal(JSON.parse(readFileSync(join(dir3, MARKER), 'utf8')).format, KIT_DATA_FORMAT);
  assert.equal(existsSync(join(dir3, MARKER)), true);
});

test('old four-slot two-sided order survives switch to on, uses ordinary commitment, and new orders take 85 units (117 vs 147 at 10000)', (t) => {
  const w = storeWorld(t, { maxRecords: 10_000, commitOnSignature: false });
  assert.equal(w.capacity().allotment(), 68);
  assert.equal(Math.floor(w.report().maxRecords / w.capacity().allotment()), 147);

  const oldOrder = w.purchase(1);
  const oldAlloc = w.allocate(oldOrder);
  saveTwoSidedAdmission(w.internals().db, oldOrder.jobId, buyer.claim, T0);
  assert.deepEqual(Object.keys(oldAlloc.slots).sort(), BASE_ROUTES);
  assert.equal(w.report().allotted, 68);

  // Switch store capacity to commitOnSignature: true.
  w.reopen(true);
  assert.equal(w.capacity().allotment(), 85);
  assert.equal(Math.floor(w.report().maxRecords / w.capacity().allotment()), 117);
  assert.equal(w.report().allotted, 68);

  // Missing slot on old four-slot order is read without throwing and refuses early commitment.
  assert.equal(w.capacity().retainedAllocated({ ...oldOrder, route: PATHS.commitmentSignature, stageAuthorized: true }), false);
  assert.equal(w.capacity().retainedAllocated({ ...oldOrder, route: PATHS.commitments, stageAuthorized: true }), true);
  assert.equal(w.within(() => w.capacity().returnRouteSlotWithin({ allocationId: oldAlloc.allocationId, allocationRev: oldAlloc.rev, route: PATHS.commitmentSignature })), 0);
  assert.throws(
    () => w.capacity().classify(classifyInput(oldOrder, PATHS.commitmentSignature)),
    (error) => error.code === 'signature_commitment_disabled' && error.status === 422,
  );
  // Ordinary commitment still uses its retained slot.
  assert.equal(w.capacity().classify(classifyInput(oldOrder, PATHS.commitments)).class, 'purchase-stage');

  // New order takes 85 units (5 slots).
  const newOrder = w.purchase(2);
  const newAlloc = w.allocate(newOrder);
  assert.deepEqual(Object.keys(newAlloc.slots).sort(), EARLY_ROUTES);
  assert.equal(w.report().allotted, 68 + 85);

  // Release old order (nothing signed, nothing paid) -> frees its 68 units.
  const freed = w.within(() => w.capacity().releaseAllWithin({ allocationId: oldAlloc.allocationId, allocationRev: oldAlloc.rev }));
  assert.equal(freed, 68);
  assert.equal(w.report().allotted, 85);
});

test('at full capacity, recordExhaustion ignores missing slot on old order without crashing', (t) => {
  const w = storeWorld(t, { maxRecords: 68, commitOnSignature: false });
  const oldOrder = w.purchase(1);
  w.allocate(oldOrder);
  assert.equal(w.report().free, 0);
  assert.equal(w.capacity().fitsNewPurchase(), false);

  w.reopen(true);
  assert.equal(w.report().free, 0);
  assert.equal(w.capacity().fitsNewPurchase(), false);
  assert.throws(() => w.allocate(w.purchase(2)), (error) => error.code === 'seller_not_ready' && error.status === 503);

  // Calling recordExhaustion for missing commitmentSignature slot on old four-slot order must not throw TypeError.
  w.capacity().recordExhaustion({
    operationId: wireOperationId({ seller: seller.claim, jobId: oldOrder.jobId, path: PATHS.commitmentSignature }),
    jobId: oldOrder.jobId,
    route: PATHS.commitmentSignature,
    cause: 'peer_store_capacity',
  });
  assert.deepEqual(w.report().exhausted, []);

  // Old order's ordinary commitment slot still classifies as purchase-stage even with free === 0.
  assert.equal(w.capacity().classify(classifyInput(oldOrder, PATHS.commitments)).class, 'purchase-stage');
});

test('an ordinary host takes the setting for one run: the marker never changes, and an open four-slot order commits in general room as before', { timeout: 240_000 }, async (t) => {
  const w = await earlyHostWorld(t);
  const hostOff = await w.start({ commitOnSignature: false });
  const oldJob = await w.agree(hostOff, JOB);
  await hostOff.close();
  assert.deepEqual(allocationSlots(w.dataDirectory, oldJob.jobId), BASE_ROUTES);

  // Restart with setting unset: keeps off.
  const hostKeptOff = await w.start({});
  const unmounted = await w.rawEarly(hostKeptOff, oldJob, { jobId: oldJob.jobId, agreement: oldJob.agreement, signedProjection: oldJob.signedCreate });
  assert.equal(unmounted.status, 404);
  await hostKeptOff.close();
  assert.equal(JSON.parse(readFileSync(join(w.dataDirectory, MARKER), 'utf8')).commitOnSignature, undefined);

  // Restart with true: the setting holds for this run, and the marker stays.
  const hostOn = await w.start({ commitOnSignature: true });
  assert.equal(JSON.parse(readFileSync(join(w.dataDirectory, MARKER), 'utf8')).commitOnSignature, undefined);
  const beforeSigs = w.commitmentSignatures();

  // An ordinary four-slot order has no early slot; its request takes one general unit and is signed once.
  const onClient = w.clientFor(hostOn, oldJob);
  assert.equal((await onClient.commitOnSignature(oldJob.jobId, oldJob.agreement, oldJob.signedCreate)).status, 'commitment-held');
  assert.equal(w.commitmentSignatures(), beforeSigs + 1);
  assert.deepEqual(allocationSlots(w.dataDirectory, oldJob.jobId), BASE_ROUTES);

  // Old order finishes on the ordinary commitment route.
  w.f.controls.agreement = fixtureRecord(fixedPriceAgreementLogicalAddress(oldJob.jobId), oldJob.agreement, buyer);
  const committed = await onClient.commit(oldJob.jobId, oldJob.signedCreate);
  assert.equal(committed.status, 'committed');

  // New order opened after upgrade gets five slots.
  const newJobId = `${JOB.slice(0, -1)}B`;
  const newJob = await w.agree(hostOn, newJobId);
  await hostOn.close();
  assert.deepEqual(allocationSlots(w.dataDirectory, oldJob.jobId), BASE_ROUTES);
  assert.deepEqual(allocationSlots(w.dataDirectory, newJob.jobId), EARLY_ROUTES);

  // Restart with setting false: accepted again, because no choice was saved.
  await (await w.start({ commitOnSignature: false })).close();
  assert.equal(JSON.parse(readFileSync(join(w.dataDirectory, MARKER), 'utf8')).commitOnSignature, undefined);
});
