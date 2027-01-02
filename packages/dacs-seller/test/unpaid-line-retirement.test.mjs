// SQLite retirement with the wire, session and proof readers fixed at the purchase boundary.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS as paths, wireOperationBinding, wireOperationId, wireRequestHash } from '@kynesyslabs/dacs/wire';
import { FIXTURE_PROFILE } from './helpers/wire-authority-fixture.mjs';
import { recordPaymentRefusal } from '../src/dacs/refused-payment-reports.mjs';
import { createContextAdmissionTransaction } from '../src/dacs/seller-admission-transaction.mjs';
import { createPurchaseCapacity } from '../src/dacs/seller-purchase-capacity.mjs';
import { createSellerTransportStore, sellerStoreInternals } from '../src/dacs/seller-transport-auth.mjs';
import { closeUnpaidOrderWithin, lineCompleted, lineKeeps, lineRequests } from '../src/dacs/unpaid-order-line.mjs';

const jobId = '01M5YKPJG0248H248H248H248H', otherJob = '01M5YKPJG048H248H248H248H2', seller = 'TEST-seller', buyer = 'TEST-buyer';
const listingPin = { listingId: 'TEST-listing', version: 1, contentHash: sha256Hex('listing') };
const routes = [paths.context, paths.proposals, paths.commitments];
const now = () => 10_000_000;
// Whether the place is back, the job rows, the accounting rows, the lines and the indexed requests.
const HELD = [false, 1, 3, 0, 0], RETURNED = [true, 0, 0, 1, 3];
const answered = ({ path }) => routes.includes(path) ? { state: 'completed', closed: path === paths.commitments } : { state: 'none' };
const keyOf = (job, path) => sha256Hex(job === jobId ? path : job + path);

function fixture(t, inspect, { jobs = [jobId], dir = mkdtempSync(join(tmpdir(), 'TEST-retirement-')), seed = true, units, purchase, ...options } = {}) {
  const { seller, buyer, agreementHash } = purchase ?? { seller: 'TEST-seller', buyer: 'TEST-buyer', agreementHash: sha256Hex('agreement') };
  const store = createSellerTransportStore({
    path: join(dir, 'transport.sqlite'), now, contextSessionState: () => 'aborted-by-self',
    wireOperationView: inspect ?? answered,
    keepsPurchase: () => true, retainsCommitmentWork: () => false, holdsPayment: () => false, retainsOrder: () => true, ...options,
  });
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const { db, sessionState, transaction, retireSlots, closeUnpaidOrder } = sellerStoreInternals(store);
  const capacity = createPurchaseCapacity({ store, sessionState, now, ...(units === undefined ? {} : { maxRecords: units }) });
  const run = (sql, ...args) => db.prepare(sql).run(...args);
  const pin = JSON.stringify(listingPin);
  if (seed) for (const job of jobs) transaction(() => {
    run('INSERT INTO kit_job_holds VALUES (?, ?, ?, ?, 1)', job, buyer, seller, pin);
    run('INSERT INTO kit_job_owners VALUES (?, ?, ?, ?, ?, 0)', job, buyer, seller, pin, agreementHash);
    run('INSERT INTO peer_jobs VALUES (?, ?)', job, JSON.stringify({ jobId: job, buyer, seller, listingPin, agreementHash }));
    run("INSERT INTO kit_purchase_profiles VALUES (?, '{}', 1)", job);
    run("INSERT INTO kit_context_admissions VALUES (?, ?, 1, 'settled', 4, ?)", job, buyer,
      JSON.stringify({ jobId: job, seller, buyer, listingPin, cleanup: { releasePending: false, holdCall: 'none', cause: null } }));
    capacity.allocateWithin({ jobId: job, buyer, seller, listingPin });
    for (const path of routes) {
      run("INSERT INTO kit_reservations VALUES (?, ?, ?, ?, ?, NULL, 'general', ?, 1, 'new', NULL, 1)",
        keyOf(job, path), buyer, job, wireOperationId({ jobId: job, seller, path }), path, sha256Hex('request ' + path));
      run("INSERT INTO kit_reservation_results VALUES (?, '{}')", keyOf(job, path));
    }
  });
  const retire = () => retireSlots(now(), jobId, { capacity: true, jobs: [] });
  const prove = proven => closeUnpaidOrder(id => id === jobId ? { jobId, seller, proof: sha256Hex('proof'), proven } : undefined);
  const count = table => db.prepare(`SELECT count(*) n FROM ${table}`).get().n;
  const state = () => [store.jobSlotReleased(jobId), count('peer_jobs'), count('kit_reservations'), count('kit_unpaid_order_lines'), lineRequests(db).length];
  // Every row of every table: accounting, index, counters, place, owner, units and closure.
  const everything = () => Object.fromEntries(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all()
    .map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()]));
  return { db, dir, retire, prove, state, capacity, store, everything };
}
// The records of orders that a reader names and whose session is known to have ended, with their units still live: what a check that does
// not pass must leave as it is.
function endedRecords({ store, capacity, everything }, jobs = [jobId]) {
  sellerStoreInternals(store).closeUnpaidOrder(id => ({ jobId: id, seller, proof: sha256Hex('proof'), proven: () => false }));
  for (const job of jobs) assert.equal(store.sessionTerminal(job), true);
  assert.deepEqual(capacity.capacityReport().allocations.map(({ state }) => state), jobs.map(() => 'live'));
  return everything();
}

// The saves of an order's transaction. As a child of the stop case this file ends its process directly after one of them.
const SAVES = {
  'its place is marked': 'INSERT ON main.kit_slot_retirements',
  'its owner row is closed': 'UPDATE ON main.kit_job_owners',
  'its retirement names the owner': 'UPDATE ON main.kit_slot_retirements',
  'its job row is gone': 'DELETE ON main.peer_jobs',
  'its units are released': 'UPDATE ON main.kit_allocations',
  'its line is written': 'INSERT ON main.kit_unpaid_order_lines',
  'its index is written': 'INSERT ON main.kit_unpaid_keys',
  'its count is written': 'INSERT ON main.kit_unpaid_totals',
  'its results are gone': 'DELETE ON main.kit_reservation_results',
  'its last row is gone, before the commit': 'DELETE ON main.kit_reservations WHEN NOT EXISTS (SELECT 1 FROM kit_reservations)',
};
if (process.argv[2] === 'stop') {
  const [dir, point] = process.argv.slice(3), { db, prove, retire } = fixture({ after() {} }, undefined, { dir, seed: false });
  const stop = () => { process.kill(process.pid, 'SIGKILL'); return null; };
  db.function('test_stop', stop);
  if (point in SAVES) db.exec(`CREATE TEMP TRIGGER stop_here AFTER ${SAVES[point]} BEGIN SELECT test_stop(); END`);
  prove(() => true);
  retire();
  if (point === 'committed') stop();
  process.exit(3);
}

test('the slot return and its request index commit together', t => {
  const { db, retire, prove, state, capacity } = fixture(t);
  let checked = 0;
  prove(() => {
    assert.equal(db.inTransaction, true);
    assert.equal(capacity.allocationWithin(jobId).state, 'released');
    checked++;
    return true;
  });
  db.exec("CREATE TRIGGER stop_index AFTER INSERT ON kit_unpaid_keys BEGIN SELECT RAISE(ABORT, 'TEST index stop'); END");
  assert.throws(() => retire(), /TEST index stop/);
  assert.deepEqual(state(), [false, 1, 3, 0, 0]);
  assert.equal(lineKeeps(db, sha256Hex(paths.context)), false);
  db.exec('DROP TRIGGER stop_index');
  retire();
  retire();
  assert.deepEqual(state(), [true, 0, 0, 1, 3]);
  assert.equal(checked, 2);
  assert.equal(capacity.capacityReport().used, 0);
  for (const path of routes) {
    const key = sha256Hex(path);
    assert.equal(lineKeeps(db, key), true);
    assert.equal(lineRequests(db).get(key).requestHash, sha256Hex('request ' + path));
  }
});

for (const failures of [1, 2]) for (const full of [false, true]) {
  test(`challenge issue with ${failures} failed order retirements and ${full ? 'no' : 'a'} free context slot`, t => {
    const jobs = [jobId, otherJob].slice(0, failures);
    const freshJob = '01M5YKPJG06CSK6CSK6CSK6CSK';
    const { db, store } = fixture(t, undefined, {
      jobs, maxContextRecords: failures + (full ? 0 : 1),
      contextSessionState: ({ jobId: job }) => jobs.includes(job) ? 'aborted-by-self' : null,
    });
    const { closeUnpaidOrder } = sellerStoreInternals(store);
    closeUnpaidOrder(id => ({ jobId: id, seller, proof: sha256Hex('proof ' + id), proven: () => true }));
    db.exec("CREATE TRIGGER stop_line AFTER INSERT ON kit_unpaid_order_lines BEGIN SELECT RAISE(ABORT, 'TEST retirement write fault'); END");
    const issue = () => store.challenges.issue({ jobId: freshJob, buyer: 'did:demos:agent:' + 'a'.repeat(64) }, sha256Hex('scope'));
    if (full) assert.throws(issue, /TEST retirement write fault/);
    else assert.match(issue().sessionNonce, /^[0-9a-f]{64}$/);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM kit_challenges').get().n, full ? 0 : 1);
    assert.deepEqual(jobs.map(job => store.jobSlotReleased(job)), jobs.map(() => false));
    assert.equal(db.prepare('SELECT COUNT(*) n FROM kit_unpaid_order_lines').get().n, 0);
  });
}

for (const maxChallenges of [1, 2]) test(`failed retirements cannot exceed the ledger's ${maxChallenges} challenge rows`, t => {
  const jobs = [jobId, otherJob];
  const { db, store } = fixture(t, undefined, {
    jobs, maxChallenges, maxContextRecords: 10,
    contextSessionState: ({ jobId: job }) => jobs.includes(job) ? 'aborted-by-self' : null,
  });
  sellerStoreInternals(store).closeUnpaidOrder(id => ({ jobId: id, seller, proof: sha256Hex('proof ' + id), proven: () => true }));
  db.exec(`CREATE TRIGGER stop_line AFTER INSERT ON kit_unpaid_order_lines BEGIN
    SELECT CASE WHEN NEW.jobId = '${jobId}' THEN RAISE(ABORT, 'TEST first retirement fault')
      ELSE RAISE(ABORT, 'TEST second retirement fault') END; END`);
  const issue = index => store.challenges.issue({ jobId: '01M5YKPJG06CSK6CSK6CSK6CSK', buyer: 'did:demos:agent:' + 'a'.repeat(64) }, sha256Hex('scope ' + index));
  for (let index = 0; index < maxChallenges; index++) assert.match(issue(index).sessionNonce, /^[0-9a-f]{64}$/);
  assert.throws(() => issue(maxChallenges), /TEST first retirement fault/);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM kit_challenges').get().n, maxChallenges);
  assert.deepEqual(jobs.map(job => store.jobSlotReleased(job)), [false, false]);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM kit_unpaid_order_lines').get().n, 0);
});

// What the store writes to stderr while `fn` runs, as lines.
function stderrOf(fn) {
  const chunks = [], write = process.stderr.write;
  process.stderr.write = chunk => { chunks.push(String(chunk)); return true; };
  try { fn(); } finally { process.stderr.write = write; }
  return chunks.join('').split('\n').filter(Boolean);
}
const FAULT = /cleanup failed and was not returned to the caller/;

test('a retirement fault that a new challenge does not return is shown once per job, and the challenge is still issued', t => {
  const freshJob = '01M5YKPJG06CSK6CSK6CSK6CSK';
  const jobs = [jobId, otherJob];
  const { db, store } = fixture(t, undefined, {
    jobs, maxContextRecords: 10,
    contextSessionState: ({ jobId: job }) => jobs.includes(job) ? 'aborted-by-self' : null,
  });
  sellerStoreInternals(store).closeUnpaidOrder(id => ({ jobId: id, seller, proof: sha256Hex('proof ' + id), proven: () => true }));
  const trigger = (first, second) => db.exec(`CREATE TRIGGER stop_line AFTER INSERT ON kit_unpaid_order_lines BEGIN
    SELECT CASE WHEN NEW.jobId = '${jobId}' THEN RAISE(ABORT, '${first}') ELSE RAISE(ABORT, '${second}') END; END`);
  trigger('TEST first retirement fault', 'TEST second retirement fault');
  const issue = index => store.challenges.issue({ jobId: freshJob, buyer: 'did:demos:agent:' + 'a'.repeat(64) }, sha256Hex('scope ' + index));
  let issued = [];
  const first = stderrOf(() => { issued.push(issue(0)); });
  assert.match(issued[0].sessionNonce, /^[0-9a-f]{64}$/);
  const shown = first.filter(line => FAULT.test(line));
  assert.equal(shown.length, 2);
  assert.match(shown[0], new RegExp(`^Seller order "${jobId}" ${FAULT.source}: \\S+ .*TEST first retirement fault$`));
  assert.match(shown[1], new RegExp(`^Seller order "${otherJob}" ${FAULT.source}: \\S+ .*TEST second retirement fault$`));
  // Once per job: the same fault again, and a different error of the same job, print nothing more.
  db.exec('DROP TRIGGER stop_line');
  trigger('TEST changed retirement fault', 'TEST changed retirement fault');
  issued = [];
  const again = stderrOf(() => { issued.push(issue(1)); });
  assert.match(issued[0].sessionNonce, /^[0-9a-f]{64}$/);
  assert.equal(again.filter(line => FAULT.test(line)).length, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM kit_challenges').get().n, 2);
  assert.deepEqual(jobs.map(job => store.jobSlotReleased(job)), [false, false]);
});

test('a fault that the full ledger returns is not also shown, and the other faults are', t => {
  const jobs = [jobId, otherJob];
  const { db, store } = fixture(t, undefined, {
    jobs, maxContextRecords: 2,
    contextSessionState: ({ jobId: job }) => jobs.includes(job) ? 'aborted-by-self' : null,
  });
  sellerStoreInternals(store).closeUnpaidOrder(id => ({ jobId: id, seller, proof: sha256Hex('proof ' + id), proven: () => true }));
  db.exec(`CREATE TRIGGER stop_line AFTER INSERT ON kit_unpaid_order_lines BEGIN
    SELECT CASE WHEN NEW.jobId = '${jobId}' THEN RAISE(ABORT, 'TEST first retirement fault')
      ELSE RAISE(ABORT, 'TEST second retirement fault') END; END`);
  const lines = stderrOf(() => assert.throws(() => store.challenges.issue({ jobId: '01M5YKPJG06CSK6CSK6CSK6CSK',
    buyer: 'did:demos:agent:' + 'a'.repeat(64) }, sha256Hex('scope')), /TEST first retirement fault/));
  const shown = lines.filter(line => FAULT.test(line));
  assert.equal(shown.length, 1);
  assert.match(shown[0], /TEST second retirement fault/);
  assert.doesNotMatch(lines.join('\n'), /TEST first retirement fault/);
});

test('the printed error is one line of limited length without control characters', t => {
  const { db, store } = fixture(t, undefined, { maxContextRecords: 10, contextSessionState: ({ jobId: job }) => job === jobId ? 'aborted-by-self' : null });
  sellerStoreInternals(store).closeUnpaidOrder(id => ({ jobId: id, seller, proof: sha256Hex('proof ' + id), proven: () => true }));
  db.exec(`CREATE TRIGGER stop_line AFTER INSERT ON kit_unpaid_order_lines BEGIN
    SELECT RAISE(ABORT, 'TEST long
fault ${'x'.repeat(600)}'); END`);
  const lines = stderrOf(() => store.challenges.issue({ jobId: '01M5YKPJG06CSK6CSK6CSK6CSK', buyer: 'did:demos:agent:' + 'a'.repeat(64) }, sha256Hex('scope')));
  const shown = lines.filter(line => FAULT.test(line));
  assert.equal(shown.length, 1);
  assert.ok(shown[0].length < 500, `line is ${shown[0].length} characters`);
  assert.match(shown[0], /TEST long fault x+$/);
  assert.doesNotMatch(shown[0], /[^\x20-\x7e]/);
});

// Two failed retirements (one line write fails for both orders) and a store that can still issue; `options` and `setup` vary the store.
function faultedStore(t, options = {}, setup = () => {}) {
  const jobs = [jobId, otherJob];
  const { db, store } = fixture(t, undefined, {
    jobs, maxContextRecords: 10, contextSessionState: ({ jobId: job }) => jobs.includes(job) ? 'aborted-by-self' : null, ...options,
  });
  sellerStoreInternals(store).closeUnpaidOrder(id => ({ jobId: id, seller, proof: sha256Hex('proof ' + id), proven: () => true }));
  setup(db);
  db.exec(`CREATE TRIGGER stop_line AFTER INSERT ON kit_unpaid_order_lines BEGIN
    SELECT CASE WHEN NEW.jobId = '${jobId}' THEN RAISE(ABORT, 'TEST first retirement fault')
      ELSE RAISE(ABORT, 'TEST second retirement fault') END; END`);
  const issue = index => store.challenges.issue({ jobId: '01M5YKPJG06CSK6CSK6CSK6CSK', buyer: 'did:demos:agent:' + 'a'.repeat(64) }, sha256Hex('scope ' + index));
  return { db, store, jobs, issue };
}
// What `fn` does while the write of the fault line throws (other writes are taken and dropped); the original write is always restored.
function withBrokenStderr(fn) {
  const write = process.stderr.write;
  process.stderr.write = chunk => { if (FAULT.test(String(chunk))) throw new Error('TEST stderr write failed'); return true; };
  try { return fn(); } finally { process.stderr.write = write; }
}
// A challenge row of another job inside the rolling hour, so that the next issue is refused for the hourly limit (not for capacity).
const otherChallenge = db => db.prepare("INSERT INTO kit_challenges (nonce, jobId, buyer, challengeScopeHash, issuedAt, expiresAt, state) VALUES (?, ?, ?, ?, ?, ?, 'issued')")
  .run('f'.repeat(64), '01M5YKPJG0ZZZZZZZZZZZZZZZZ', 'did:demos:agent:' + 'b'.repeat(64), sha256Hex('other scope'), now(), now() + 600_000);
const hourlyLimit = { contextStartLimits: { maxStartsPerHour: 1, maxStartsPerBuyerPerHour: 10 } };

test('a failing write of the fault line does not replace an issued challenge, and the report is tried again next time', t => {
  const { db, store, jobs, issue } = faultedStore(t);
  const issued = withBrokenStderr(() => issue(0));
  assert.match(issued.sessionNonce, /^[0-9a-f]{64}$/);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM kit_challenges WHERE nonce = ?').get(issued.sessionNonce).n, 1);
  assert.deepEqual(jobs.map(job => store.jobSlotReleased(job)), [false, false]);
  // The failed write did not mark the jobs as shown: the next issue prints both.
  const again = stderrOf(() => { assert.match(issue(1).sessionNonce, /^[0-9a-f]{64}$/); });
  assert.equal(again.filter(line => FAULT.test(line)).length, 2);
});

test('a failing write of the fault line does not replace a refusal that is not about capacity', t => {
  const { db, issue } = faultedStore(t, hourlyLimit, otherChallenge);
  assert.throws(() => withBrokenStderr(() => issue(0)), error => error.code === 'context_challenge_limit');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM kit_challenges').get().n, 1);
});

test('a refusal that is not about capacity reaches the caller, and the retirement faults are shown', t => {
  const { issue } = faultedStore(t, hourlyLimit, otherChallenge);
  const lines = stderrOf(() => assert.throws(() => issue(0), error => error.code === 'context_challenge_limit'));
  const shown = lines.filter(line => FAULT.test(line));
  assert.equal(shown.length, 2);
  assert.match(shown[0], /TEST first retirement fault$/);
  assert.match(shown[1], /TEST second retirement fault$/);
});

test('nothing is shown about faults when no retirement fails', t => {
  const { store } = fixture(t, undefined, { maxContextRecords: 10, contextSessionState: ({ jobId: job }) => job === jobId ? 'aborted-by-self' : null });
  sellerStoreInternals(store).closeUnpaidOrder(id => ({ jobId: id, seller, proof: sha256Hex('proof ' + id), proven: () => true }));
  const issue = index => store.challenges.issue({ jobId: '01M5YKPJG06CSK6CSK6CSK6CSK', buyer: 'did:demos:agent:' + 'a'.repeat(64) }, sha256Hex('scope ' + index));
  const lines = stderrOf(() => { assert.match(issue(0).sessionNonce, /^[0-9a-f]{64}$/); });
  assert.equal(store.jobSlotReleased(jobId), true);
  assert.equal(lines.filter(line => FAULT.test(line)).length, 0);
  // A store with no order reader has no retirement to fail.
  const { store: plain } = fixture(t, undefined, { maxContextRecords: 10, contextSessionState: () => null });
  const quiet = stderrOf(() => { plain.challenges.issue({ jobId: '01M5YKPJG06CSK6CSK6CSK6CSK', buyer: 'did:demos:agent:' + 'a'.repeat(64) }, sha256Hex('scope')); });
  assert.equal(quiet.length, 0);
});

test('slot retirement visits another order before reporting a failed line write', t => {
  const { db, store } = fixture(t, target => target.jobId === otherJob && target.path === paths.payments
    ? { state: 'completed' } : answered(target), { jobs: [jobId, otherJob] });
  const { closeUnpaidOrder, retireSlots } = sellerStoreInternals(store);
  closeUnpaidOrder(id => id === jobId ? { jobId: id, seller, proof: sha256Hex('proof'), proven: () => true } : undefined);
  db.exec(`CREATE TRIGGER stop_line AFTER INSERT ON kit_unpaid_order_lines
    BEGIN SELECT RAISE(ABORT, 'TEST retirement write fault'); END`);
  assert.throws(() => retireSlots(now()), /TEST retirement write fault/);
  assert.equal(store.jobSlotReleased(jobId), false);
  assert.equal(store.jobSlotReleased(otherJob), true);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM peer_jobs').get().n, 1);
});

test('a later proof check leaves the records of an already retired place intact', t => {
  const { db, store, prove, retire, state } = fixture(t);
  prove(() => false);
  retire();
  assert.deepEqual(state(), [false, 1, 3, 0, 0]);
  // An earlier version returned this place and kept the rows.
  sellerStoreInternals(store).transaction(() => {
    db.prepare('INSERT INTO kit_slot_retirements(job, job_retired, context_retired) VALUES (?, 1, 1)').run(jobId);
    db.prepare('UPDATE kit_job_owners SET closed = 1 WHERE job = ?').run(jobId);
    db.prepare('DELETE FROM peer_jobs WHERE job = ?').run(jobId);
  });
  prove(() => true);
  retire();
  assert.deepEqual(state(), [true, 0, 3, 0, 0]);
});

test('a payment claim saved with retirement keeps the purchase records', t => {
  const { db, prove, retire, state } = fixture(t);
  const claim = () => db.prepare('INSERT INTO kit_payment_transactions VALUES (?, ?, ?)').run(sha256Hex('payment'), jobId,
    wireOperationId({ jobId, seller, path: paths.payments }));
  // In the order's own transaction, directly before the accounting is checked, and then saved before it.
  prove(() => claim().changes === 1);
  retire();
  assert.deepEqual(state(), [false, 1, 3, 0, 0]);
  claim();
  prove(() => true);
  retire();
  assert.deepEqual(state(), [false, 1, 3, 0, 0]);
});

for (const record of ['answer', 'proof']) test(`an order waits for its saved ${record} while another order is admitted`, t => {
  const messages = [];
  t.mock.method(process.stderr, 'write', text => { messages.push(String(text)); return true; });
  let readable = false;
  const { db, prove, state, capacity, store, retire } = fixture(t, ({ path }) => {
    if (!readable && record === 'answer' && path === paths.context) throw new Error('TEST saved answer unavailable');
    return routes.includes(path) ? { state: 'completed', closed: path === paths.commitments } : { state: 'none' };
  });
  db.prepare("UPDATE kit_reservations SET state = 'completed' WHERE route = ?").run(paths.context);
  prove(() => {
    if (!readable && record === 'proof') throw new Error('TEST saved proof unavailable');
    return true;
  });
  const rows = () => db.prepare('SELECT * FROM kit_reservations ORDER BY rowid').all();
  const allocation = () => capacity.capacityReport().allocations.find(row => row.jobId === jobId);
  const before = rows(), held = allocation();
  assert.equal(held.state, 'live');
  const { transaction, reserveAdmissionWithin, admissionCounts } = sellerStoreInternals(store);
  capacity.releaseTerminalAllocations();
  retire();
  transaction(() => reserveAdmissionWithin({ jobId: '01M5YKPJG048H248H248H248H2', buyer: 'TEST-next', seller, listingPin }, now()));
  assert.deepEqual(state(), [false, 1, 3, 0, 0]);
  assert.deepEqual(rows(), before);
  assert.deepEqual(allocation(), held);
  assert.equal(admissionCounts().contextRecords, 1);
  assert.equal(db.prepare('SELECT closed FROM kit_job_owners WHERE job = ?').get(jobId).closed, 0);
  assert.ok(messages.some(text => text.includes(jobId) && /restore/i.test(text)));
  readable = true;
  capacity.releaseTerminalAllocations();
  retire();
  assert.deepEqual(state(), [true, 0, 0, 1, 3]);
});

test('a key kept by a line preserves a later refusal and its accounting', t => {
  const { db, prove, state, retire } = fixture(t);
  const key = sha256Hex('prior request'), other = '01M5YKPJG048H248H248H248H2';
  const original = [key, wireOperationId({ jobId: other, seller, path: paths.context }), sha256Hex('saved context'), 'new'];
  db.prepare('INSERT INTO kit_unpaid_order_lines VALUES (?, ?, ?)').run(other, sha256Hex('saved proof'), JSON.stringify([original]));
  db.prepare(`INSERT INTO kit_reservations SELECT ?, buyer, jobId, operationId, route, allocationId, class,
    ?, at, 'refused', 'peer_request_replayed', rev FROM kit_reservations WHERE route = ?`).run(key, sha256Hex('next context'), paths.context);
  prove(() => true);
  retire();
  assert.deepEqual(state(), [false, 1, 4, 1, 1]);
  assert.equal(lineRequests(db).get(key).operationId, original[1]);
  assert.equal(db.prepare('SELECT state FROM kit_reservations WHERE key = ?').get(key).state, 'refused');
});

test('the line identifies the completed operation for its own order', t => {
  const { db, prove, retire } = fixture(t);
  const completed = wireOperationId({ jobId, seller, path: paths.context });
  db.prepare("UPDATE kit_reservations SET state = 'completed' WHERE operationId = ?").run(completed);
  prove(() => true);
  retire();
  assert.equal(lineCompleted(db, jobId, completed), true);
  assert.equal(lineCompleted(db, jobId, wireOperationId({ jobId, seller, path: paths.proposals })), false);
  assert.equal(lineCompleted(db, '01M5YKPJG048H248H248H248H2', completed), false);
});

test('a payment reservation keeps the rows even with every operation answered', t => {
  const { db, prove, retire, state } = fixture(t, () => ({ state: 'completed' }));
  db.prepare("INSERT INTO kit_reservations VALUES (?, ?, ?, ?, ?, NULL, 'general', ?, 1, 'new', NULL, 1)")
    .run(sha256Hex('payment key'), buyer, jobId, wireOperationId({ jobId, seller, path: paths.payments }), paths.payments, sha256Hex('payment request'));
  prove(() => true);
  retire();
  assert.deepEqual(state(), [false, 1, 4, 0, 0]);
});

const changes = {
  'a delegated payment command': db => {
    db.exec('CREATE TABLE delegated_command_requests (jobId TEXT, route TEXT)');
    return db.prepare('INSERT INTO delegated_command_requests VALUES (?, ?)').run(jobId, paths.payments);
  },
  'no purchase profile': db => db.prepare('DELETE FROM kit_purchase_profiles WHERE job = ?').run(jobId),
  'no terminal closure': db => db.prepare('DELETE FROM kit_terminal_closures WHERE jobId = ?').run(jobId),
  'a counting request': db => db.prepare('UPDATE kit_reservations SET at = ? WHERE route = ?').run(now(), paths.context),
};

for (const [name, change] of Object.entries(changes)) test(`an order with ${name} keeps its rows at the final accounting check`, t => {
  const f = fixture(t), { db, prove, retire, state, everything } = f, before = endedRecords(f);
  // The change is made in the order's own transaction, directly before the accounting is checked.
  let changed;
  prove(() => { changed = change(db).changes; return true; });
  retire();
  assert.equal(changed, 1);
  assert.deepEqual(state(), [false, 1, 3, 0, 0]);
  assert.deepEqual(everything(), before);
});

const unreadable = () => { throw new Error('TEST record unavailable'); };
for (const [name, check] of Object.entries({
  'answers false': () => false,
  'gives no answer': () => undefined,
  'answers another value than true': () => 'true',
  'answers with a promise': () => Promise.resolve(true),
  throws: unreadable,
})) test(`a final check that ${name} leaves every record as it was until a later one passes`, t => {
  const messages = [];
  t.mock.method(process.stderr, 'write', text => { messages.push(String(text)); return true; });
  const f = fixture(t), { db, prove, retire, state, capacity, everything } = f, before = endedRecords(f);
  let checked = 0;
  prove(() => { checked++; return check(); });
  for (let pass = 1; pass <= 2; pass++) {
    capacity.releaseTerminalAllocations();
    retire();
    assert.equal(checked, pass);
    assert.equal(db.inTransaction, false);
    assert.deepEqual(everything(), before);
  }
  assert.deepEqual(state(), HELD);
  assert.equal(messages.filter(text => text.includes(jobId)).length, 1, 'the held order is named once');
  prove(() => true);
  retire();
  assert.deepEqual(state(), RETURNED);
});

test('a returned place stays returned once when cleanup runs again', t => {
  const { prove, retire, state, capacity, everything } = fixture(t);
  let checked = 0;
  prove(() => { checked++; return true; });
  retire();
  assert.deepEqual(state(), RETURNED);
  const after = everything();
  retire();
  capacity.releaseTerminalAllocations();
  retire();
  assert.deepEqual(everything(), after);
  assert.equal(checked, 1);
});

test('the transaction of other work leaves an unpaid order to its own', t => {
  const f = fixture(t), { store, prove, retire, state, everything } = f, before = endedRecords(f);
  const { transaction, retireSlotsWithin } = sellerStoreInternals(store);
  let checked = 0;
  prove(() => { checked++; return true; });
  transaction(() => retireSlotsWithin(now(), jobId, { capacity: true, jobs: [] }));
  transaction(() => retireSlotsWithin(now()));
  assert.deepEqual(everything(), before);
  assert.equal(checked, 0);
  retire();
  assert.deepEqual(state(), RETURNED);
});

test('an unpaid order that cannot be read, is named for another order or has no usable proof keeps its place', t => {
  const f = fixture(t), { store, retire, everything } = f, before = endedRecords(f), { closeUnpaidOrder, retireSlots } = sellerStoreInternals(store);
  const order = { jobId, seller, proof: sha256Hex('proof'), proven: () => true };
  for (const read of [unreadable, () => ({}), () => ({ ...order, jobId: otherJob }), () => ({ ...order, seller: 'TEST-other' }),
    () => ({ ...order, proof: 'no digest' }), () => ({ ...order, proven: undefined })]) {
    closeUnpaidOrder(read);
    retire();
    retireSlots(now());
    assert.deepEqual(everything(), before, String(read));
  }
});

for (const [name, run] of Object.entries({
  'the periodic sweep': admission => admission.sweep({ startup: false }),
  'the capacity check': admission => assert.equal(admission.fitsNewPurchase(), true),
})) test(`${name} returns the place and units of a proven unpaid order`, async t => {
  // One purchase holds 68 units, so a second does not fit beside it.
  const { store, capacity, prove, state } = fixture(t, undefined, { units: 100 });
  const admission = createContextAdmissionTransaction({ store, capacity, policy: { reserve: unreadable, release: unreadable }, effectEvidence: unreadable,
    inspectContextOutcome: unreadable, completeWire: unreadable, now, ready: () => true, stopped: () => false, deadlines: { policyMs: 1000 } });
  prove(() => false);
  assert.equal(admission.fitsNewPurchase(), false);
  await admission.sweep({ startup: false });
  assert.deepEqual(state(), HELD);
  prove(() => true);
  await run(admission);
  assert.deepEqual(state(), RETURNED);
  assert.equal(capacity.capacityReport().allocations[0].state, 'released');
});

for (const [name, { step, ...options }] of Object.entries({
  'a completed payment step': { step: () => ({ state: 'completed' }) },
  'an open payment attempt': { step: () => ({ state: 'pending' }) },
  'an ended payment attempt': { step: () => ({ state: 'ended' }) },
  'a verified delivery': { step: () => ({ state: 'none', delivered: true }) },
  'a delivery after an ended attempt': { step: () => ({ state: 'ended', delivered: true }) },
  'a payment step without a state': { step: () => ({}) },
  'no view of its payment step': { step: () => null },
  'a payment step that cannot be read': { step: unreadable },
  'a recorded payment': { holdsPayment: () => true },
  'a payment record that gives no answer': { holdsPayment: () => undefined },
  'a payment record that cannot be read': { holdsPayment: unreadable },
})) test(`an order with ${name} never returns its place as unpaid`, t => {
  const inspect = target => target.path === paths.payments && step ? step() : answered(target);
  const f = fixture(t, inspect, options), { store, prove, retire, capacity, everything } = f, before = endedRecords(f);
  prove(() => true);
  for (let pass = 0; pass < 2; pass++) {
    capacity.releaseTerminalAllocations();
    retire();
    sellerStoreInternals(store).retireSlots(now());
  }
  assert.deepEqual(everything(), before);
});

for (const held of [jobId, otherJob]) for (const [name, { check, raise }] of Object.entries({
  'a final check that answers false': { check: () => false },
  'a final check that throws': { check: unreadable },
  'a refused write': { raise: 'ABORT' },
  'a write that ends the transaction': { raise: 'ROLLBACK' },
})) test(`of two orders, the ${held === jobId ? 'first' : 'second'} with ${name} stays held and the other returns its place`, t => {
  const jobs = [jobId, otherJob], free = jobs.find(job => job !== held);
  const f = fixture(t, undefined, { jobs }), { db, store } = f, { closeUnpaidOrder, retireSlots } = sellerStoreInternals(store);
  const recordsOf = job => Object.fromEntries(Object.entries(f.everything()).map(([table, rows]) => [table, rows.filter(row => [row.jobId, row.job].includes(job))]));
  const name = checkOf => closeUnpaidOrder(id => ({ jobId: id, seller, proof: sha256Hex('proof ' + id), proven: checkOf(id) }));
  endedRecords(f, jobs);
  const before = recordsOf(held);
  name(id => id === held && check ? check : () => true);
  if (raise) {
    db.exec(`CREATE TRIGGER stop_line AFTER INSERT ON kit_unpaid_order_lines WHEN NEW.jobId = '${held}' BEGIN SELECT RAISE(${raise}, 'TEST line stop'); END`);
    assert.throws(() => retireSlots(now()), /TEST line stop/);
    db.exec('DROP TRIGGER stop_line');
  } else retireSlots(now());
  assert.equal(db.inTransaction, false);
  assert.deepEqual(recordsOf(held), before);
  assert.deepEqual([held, free].map(job => store.jobSlotReleased(job)), [false, true]);
  assert.deepEqual([recordsOf(free).kit_reservations.length, recordsOf(free).kit_unpaid_order_lines.length, lineRequests(db).length], [0, 1, 3]);
  name(() => () => true);
  retireSlots(now());
  assert.deepEqual([store.jobSlotReleased(held), lineRequests(db).length], [true, 6]);
});

test('a process that stops at a save before the commit leaves the order held, and after the commit its place is returned once', { concurrency: 4 }, async t => {
  await Promise.all([...Object.keys(SAVES), 'committed'].map(point => t.test(point, async t => {
    const first = fixture(t), before = endedRecords(first);
    first.store.close();
    const ended = await new Promise(resolve => execFile(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), 'stop', first.dir, point],
      error => resolve(error?.signal ?? error)));
    assert.equal(ended, 'SIGKILL');
    const { state, prove, retire, everything } = fixture(t, undefined, { dir: first.dir, seed: false });
    if (point !== 'committed') assert.deepEqual(everything(), before);
    assert.deepEqual(state(), point === 'committed' ? RETURNED : HELD);
    let checked = 0;
    prove(() => { checked++; return true; });
    retire();
    assert.deepEqual(state(), RETURNED);
    assert.equal(checked, point === 'committed' ? 0 : 1);
  })));
});

test('no way out of the close leaves its savepoint open', t => {
  const { db } = fixture(t), order = { jobId, seller, proof: sha256Hex('proof'), proven: () => true };
  const close = (change, release = () => {}, inspect = answered) => closeUnpaidOrderWithin({ db, inspect }, { ...order, ...change }, release);
  const finish = close => close({ where: '1', cutoff: 0 });
  for (const run of [
    () => assert.equal(close({}, undefined, unreadable), null),
    () => assert.throws(() => close({}, unreadable), /TEST record unavailable/),
    () => assert.equal(close({ proven: unreadable }), null),
    () => assert.equal(finish(close({ proven: () => undefined })), false),
    () => assert.equal(finish(close({})), false),
    () => { db.exec('DROP TABLE kit_payment_transactions'); assert.throws(() => finish(close({})), /no such table/); },
  ]) {
    db.exec('BEGIN IMMEDIATE');
    try { run(); assert.throws(() => db.exec('RELEASE unpaid_release'), /no such savepoint/); } finally { db.exec('ROLLBACK'); }
  }
});


test('ordinary payment admission and a fresh-nonce retry keep one transaction claim', async t => {
  const { buyer, seller } = await import('./helpers/protocol-fixture.mjs');
  const { db, store } = fixture(t, undefined, { jobs: [], contextSessionState: () => null });
  const path = paths.payments, body = { payerPayingKey: buyer.claim, txHash: sha256Hex('ordinary payment') };
  const request = { version: '1', kind: 'request', method: 'POST', path, bodyHash: sha256Hex(canonicalize(body)),
    buyer: buyer.claim, seller: seller.claim, jobId, listingPin, agreementHash: sha256Hex('order'), expiresAt: now() + 30000, profile: FIXTURE_PROFILE };
  const operationId = wireOperationId(request);
  let reservations = 0;
  const checked = { body, reserve: async () => ++reservations === 1 ? { state: 'new', operationId, attempt: 0, leaseUntil: now() + 1000 }
    : { state: 'completed', outcome: { status: 200, text: '{"status":"delivered"}' } } };
  const reserve = n => store.reservationAccounting.reserveAccounted({ payload: { ...request, nonce: Buffer.alloc(24, n).toString('base64url') },
    checked, paymentTx: body.txHash, route: path, operationId, keepProfile: request.profile });
  assert.equal((await reserve(1)).state, 'new');
  await assert.rejects(reserve(1), { code: 'peer_request_replayed' });
  assert.equal((await reserve(2)).state, 'completed');
  assert.equal(reservations, 2);
  assert.deepEqual(db.prepare('SELECT * FROM kit_payment_transactions').all(), [{ tx: body.txHash, jobId, operationId }]);
  assert.equal(db.prepare('SELECT count(*) FROM peer_jobs').pluck().get(), 1);
});

function refusedReport(db, source, { buyer, seller, agreementHash, profile, binding }) {
  const path = paths.payments, txHash = sha256Hex('other transfer');
  const wireBody = canonicalize({ txHash, payerPayingKey: buyer });
  const nonce = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYX';
  const payload = { version: '1', kind: 'request', method: 'POST', path, bodyHash: sha256Hex(wireBody),
    jobId, buyer, seller, listingPin, agreementHash, nonce, expiresAt: 30001, profile };
  const operationId = wireOperationId(payload), requestHash = wireRequestHash(payload);
  const paymentKey = sha256Hex(canonicalize({ buyer, seller, profile, nonce }));
  const payment = { state: 'ended', binding, requestHash, attempt: 0, superseded: 0 };
  db.prepare('UPDATE kit_purchase_profiles SET profile = ? WHERE job = ?').run(canonicalize(profile), jobId);
  db.prepare("INSERT INTO kit_reservations VALUES (?, ?, ?, ?, ?, NULL, 'general', ?, 1, 'new', NULL, 2)")
    .run(paymentKey, buyer, jobId, operationId, path, requestHash);
  db.prepare('INSERT INTO kit_payment_attempts VALUES (?, ?, 0, 10000, ?)').run(paymentKey, binding, 'test');
  db.prepare('INSERT INTO kit_payment_transactions VALUES (?, ?, ?)').run(txHash, jobId, operationId);
  const requestId = 'report', bodyHash = sha256Hex('command');
  const request = { requestId, route: path, jobId, buyer, seller, agreementHash, bodyHash, wireBodyHash: payload.bodyHash, nonce };
  const refusal = { status: 'rejected', reason: 'payment-amount-mismatch' };
  if (source === 'direct') {
    recordPaymentRefusal(db, payload, 0, txHash, JSON.stringify(refusal));
    return { payment, payload, txHash };
  }
  db.exec('CREATE TABLE delegated_command_requests (jobId, route, state, status, text, envelope, wireBody, peerHeader, derivedHeader, requestId, bodyHash, wireBodyHash, nonce, pointer, resumedBy)');
  db.prepare("INSERT INTO delegated_command_requests VALUES (?, ?, 'completed', 200, ?, ?, ?, 'signed', 'derived', ?, ?, ?, ?, NULL, NULL)")
    .run(jobId, path, canonicalize({ request, result: { answer: refusal } }), canonicalize({ payload }), wireBody, requestId, bodyHash, payload.bodyHash, nonce);
  return { payment, payload, txHash };
}

test('the watcher rechecks the exact saved proof and order in the retirement transaction', t => watchOrder(t));
test('a saved delegated rejection allows the full unpaid review and retains its nonce', t => watchOrder(t, 'delegated'));
test('an ended direct payment report requires its saved rejection and the unpaid proof', t => watchOrder(t, 'direct'));

for (const deferred of [false, true]) test(`a returned order retries its failed dispatch read${deferred ? ' after open orders' : ''}`, async () => {
  const { watchUnpaidCommitments } = await import('../src/devnet-demo/unpaid-commitment.mjs');
  const seller = 'did:demos:agent:' + 'a'.repeat(64);
  const key = 'demo/artifact/returned-order';
  const row = { input: { artifact: { jobId: 'returned-order' } }, unpaidClose: { digest: 'saved-proof' }, signedProjection: { content: 'saved' } };
  const db = { prepare: () => ({ get: () => ({ retired: 1 }) }) };
  let reads = 0, filed;
  const failure = new Error('TEST dispatch read failed');
  const transport = { pins: { network: 'testnet', chainIdentity: 'b'.repeat(64) }, journal: { async get() {
    if (++reads === 1) throw failure;
    return { state: 'observed' };
  } } };
  const watch = watchUnpaidCommitments({ db, seller, held: () => assert.fail('observed dispatch needs no proof review') });
  const turn = deferred ? { afterOrders: callback => { filed = callback; } } : {};
  const check = async () => {
    filed = undefined;
    watch.begin();
    await watch.check({ key, row, transport }, turn);
    if (filed) await filed();
  };
  await assert.rejects(check, error => error === failure);
  await check();
  assert.equal(reads, 2);
  await check();
  assert.equal(reads, 2, 'a successful observed dispatch is not read again');
});

async function watchOrder(t, source) {
  const { scriptedChain, WINDOW_BUILD } = await import('./helpers/asked-line-world.mjs');
  const { buyer: payer, seller: shop } = await import('./helpers/protocol-fixture.mjs');
  const { commitmentKey } = await import('../src/devnet-demo/commitment-window.mjs');
  const { watchUnpaidCommitments } = await import('../src/devnet-demo/unpaid-commitment.mjs');
  const buyer = payer.claim, seller = shop.claim, profile = source ? FIXTURE_PROFILE : {}, deadline = 100_000;
  const agreement = { jobId, listingRef: listingPin, parties: [{ role: 'buyer', primaryClaim: buyer }, { role: 'seller', primaryClaim: seller }],
    terms: { payoutBindings: [{ payeeAddress: shop.address }], price: { amount: '1', currency: 'DEM' }, deadline } };
  const agreementHash = contentHash(agreement), record = { jobId, agreementHash }, logicalAddress = 'TEST-commitment';
  const agreementAnchor = { nativeAddress: 'TEST-agreement', txRef: { kind: 'storage-program', address: 'TEST-agreement', writeTxHash: sha256Hex('agreement') } };
  const hash = sha256Hex('commitment'), receipt = { writer: seller, contentHash: contentHash(record), logicalAddress,
    nativeAddress: 'TEST-address', transactionRef: { value: hash }, blockRef: { height: '2' } };
  const commitment = { logicalAddress, committedAt: 1, record, agreementHash, anchorReceipt: receipt,
    anchorTxRef: { kind: 'storage-program', address: receipt.nativeAddress, writeTxHash: hash } };
  const agent = {
    durableSessionOf: () => ({ jobId, stage: 'committed', settlementBound: false, agreement, agreementHash, agreementAnchor,
      buyerBundle: { presentedBy: buyer }, commitment }),
    retainsPaymentWork: () => false, holdsRecordedPayment: () => false,
    keepPaymentToCheck: async payment => { listed.push(payment); return keep(); },
  };
  let keep = () => true;
  const listed = [];
  const binding = wireOperationBinding({ profile, buyer, agreementHash });
  const answer = { state: 'completed', binding, outcome: { status: 200, text: JSON.stringify({ status: 'committed', address: logicalAddress }) } };
  let report;
  const inspectOperation = ({ path }) => path === paths.payments && report ? report.payment : routes.includes(path) ? answer : { state: 'none' };
  let watch;
  const view = target => ({ ...inspectOperation(target), closed: target.path === paths.commitments && watch?.ended(target.jobId) === true });
  const { db, store, retire, state, everything } = fixture(t, view, { purchase: { buyer, seller, agreementHash },
    ...(source ? { retainsUnfinishedWork: () => false } : {}) });
  if (source) report = refusedReport(db, source, { buyer, seller, agreementHash, profile, binding });
  const held = source ? [false, 1, 4, 0, 0] : HELD;
  const returned = source ? [true, 0, 0, 1, 4] : RETURNED;
  const admissionRecord = () => ({ jobId, seller, buyer, state: 'settled', admittedAt: 1, contextOutcome: 'success' });
  const open = () => watchUnpaidCommitments({ agent, db, admissionRecord, inspectOperation, profile, seller, now, held: () => true });
  const node = scriptedChain({ number: 2, head: 200 });
  node.answer = (message, data) => {
    assert.equal(db.inTransaction, false);
    if (message === 'getBlockByNumber') return { number: data.blockNumber, status: 'confirmed', hash: node.blockHash(data.blockNumber),
      content: { timestamp: 100, ordered_transactions: [] } };
  };
  const pins = { endpoint: 'https://node.invalid', network: 'testnet', chainIdentity: node.identity };
  const content = { from: shop.address, network: pins.network, chainIdentity: pins.chainIdentity, reference_block: 1,
    data: ['storageProgram', { data: record, metadata: { logicalAddress, artifactBinding: { writer: seller } } }] };
  const key = commitmentKey(content), input = { writer: seller, logicalAddress, artifact: record, artifactKind: 'FinalityCommitmentRecord' };
  const digest = value => sha256Hex(canonicalize(value));
  const scope = digest({ jobId, seller, buyer, agreementHash, agreementAnchor, commitment, deadline, admittedAt: 1 });
  const old = { scope, closingBlock: { number: 180, hash: node.blockHash(180), account: 2, time: deadline }, progress: { through: 1 } };
  let row = { stage: 'verified', input, inputHash: digest(input), hash, receipt, signedProjection: { hash, content }, transaction: { content }, unpaidClose: old };
  const attempts = [];
  let tail = Promise.resolve(), writes = 0, stop = true;
  const artifacts = {
    get: async () => structuredClone(row),
    withWalletLock: (_, work) => {
      const result = tail.then(work);
      attempts.push(result);
      tail = result.catch(() => {});
      return result;
    },
    put: async (_, value) => {
      if (stop) throw new Error('TEST stop before save');
      writes++;
      row = structuredClone(value);
    },
    usage: describe => ({ rows: [{ key, facts: describe(key, structuredClone(row)) }] }),
  };
  const turn = { signal: t.signal, check() {}, read: work => work(), progress() {} };
  const check = () => watch.check({ key, row: structuredClone(row), artifacts, chain: node.proof, pins }, turn);
  retire();
  assert.deepEqual(state(), held);
  watch = open();
  if (report) {
    const original = report.payment;
    for (const change of [{ state: 'pending' }, { state: 'completed' }, { state: 'none' }, { binding: sha256Hex('other') },
      { requestHash: sha256Hex('other') }, { superseded: 1 }, { attempt: 1 }]) {
      report.payment = { ...original, ...change };
      await check();
      assert.equal(attempts.length, 0);
    }
    report.payment = original;
    db.exec('SAVEPOINT missing_result');
    db.exec(source === 'delegated' ? "UPDATE delegated_command_requests SET state = 'pending'" : "DELETE FROM kit_reservation_results WHERE result LIKE '%payment-refused%'");
    await check();
    assert.equal(attempts.length, 0);
    db.exec('ROLLBACK TO missing_result; RELEASE missing_result');
  }
  // The reader holds on a failed write. Check the error at the lock boundary.
  await check();
  await assert.rejects(attempts.shift(), /TEST stop before save/);
  assert.equal(watch.ended(jobId), false);
  assert.deepEqual(row.unpaidClose, old);
  watch = open();
  stop = false;
  node.number = 1;
  await check();
  assert.deepEqual(row.unpaidClose, old);
  node.number = 2;
  assert.equal(attempts.length, 0);
  await Promise.all([check(), check()]);
  const results = await Promise.allSettled(attempts);
  assert.equal(results.length, 2);
  assert.equal(writes, 1);
  assert.equal(results.filter(result => result.reason?.message === 'order changed').length, 1);
  const closingBlock = { number: 200, hash: node.blockHash(200), account: 2, time: deadline, build: WINDOW_BUILD };
  assert.deepEqual(row.unpaidClose, { scope, closingBlock });
  node.head += 16;
  const proof = { scope, closingBlock, head: node.head, first: 1, last: 2 };
  row.unpaidClose = { ...proof, digest: digest(proof) };
  if (report) {
    // The seller has this money: a full, unwritable or missing review list keeps the order although its unpaid proof is complete.
    for (const unlisted of [() => false, () => undefined, () => { throw new Error('TEST the list cannot be written'); }]) {
      keep = unlisted;
      await check();
      assert.deepEqual([watch.ended(jobId), watch.lineFor(jobId)], [false, undefined]);
    }
    keep = () => true;
    listed.length = 0;
  }
  await check();
  assert.deepEqual(listed, report ? [{ jobId, txHash: report.txHash, code: 'payment-amount-mismatch' }] : []);
  assert.equal(watch.ended(jobId), true);
  assert.equal(watch.ended(otherJob), false);
  assert.equal(watch.lineFor(jobId).proven(), false);
  retire();
  assert.deepEqual(state(), held);
  sellerStoreInternals(store).closeUnpaidOrder(watch.lineFor);
  const before = everything(), saved = structuredClone(row), reads = node.reads.length;
  for (const change of [
    () => { row.unpaidClose.digest = sha256Hex('other'); },
    () => { row.unpaidClose.closingBlock.build = 'other'; },
    () => { row.unpaidClose.scope = sha256Hex('other'); },
    () => { row = undefined; },
  ]) {
    change();
    retire();
    assert.deepEqual(everything(), before);
    row = structuredClone(saved);
  }
  if (report) {
    db.exec("CREATE TEMP TRIGGER change_attempt AFTER UPDATE ON kit_allocations BEGIN UPDATE kit_payment_attempts SET attempt = 1; END");
    retire();
    assert.deepEqual(everything(), before);
    db.exec('DROP TRIGGER change_attempt');
    // A report whose row or claim is saved after the watcher's check is read under the lock that ends the order.
    for (const added of [`INSERT INTO kit_payment_transactions VALUES ('${sha256Hex('late transfer')}', '${jobId}', '${wireOperationId(report.payload)}')`,
      `INSERT INTO kit_reservations SELECT '${sha256Hex('late report')}', buyer, jobId, operationId, route, allocationId, class, requestHash, at, state, code, rev FROM kit_reservations WHERE route = '${paths.payments}'`]) {
      db.exec(`CREATE TEMP TRIGGER new_report AFTER UPDATE ON kit_allocations BEGIN ${added}; END`);
      retire();
      assert.deepEqual(everything(), before);
      db.exec('DROP TRIGGER new_report');
    }
    // The proof is complete, then the saved answer says that the payment came late: the order stays held.
    db.exec('SAVEPOINT late_answer');
    db.exec(source === 'delegated' ? "UPDATE delegated_command_requests SET text = replace(text, 'payment-amount-mismatch', 'payment-after-deadline')"
      : "UPDATE kit_reservation_results SET result = replace(result, 'payment-amount-mismatch', 'payment-after-deadline')");
    assert.equal(watch.ended(jobId), false);
    db.exec('ROLLBACK TO late_answer; RELEASE late_answer');
  }
  db.exec("CREATE TEMP TRIGGER change_order AFTER UPDATE ON kit_allocations BEGIN UPDATE kit_reservations SET rev = rev + 1; END");
  retire();
  assert.deepEqual(everything(), before);
  db.exec('DROP TRIGGER change_order');
  retire();
  assert.deepEqual(state(), returned);
  assert.equal(db.prepare('SELECT proof FROM kit_unpaid_order_lines').pluck().get(), digest(proof));
  assert.equal(node.reads.length, reads);
  if (report) {
    assert.equal(store.reservationAccounting.reservedRequest(report.payload), true);
    assert.equal(lineCompleted(db, jobId, wireOperationId(report.payload)), false);
    assert.equal(db.prepare('SELECT count(*) FROM kit_payment_transactions').pluck().get(), 1);
    assert.deepEqual(db.prepare('SELECT jobId, tx, reason FROM kit_unpaid_reports').all(), [{ jobId, tx: report.txHash, reason: 'payment-amount-mismatch' }]);
  }
}
