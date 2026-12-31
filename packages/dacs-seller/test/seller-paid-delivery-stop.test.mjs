// A paid order whose delivery is not recorded never ends as completed, is never delivered twice, and keeps its place or stands on
// the operator's list with its transaction hash. A child host pays one committed order and is killed (SIGKILL) at a named durable
// step; then the seller starts again over the same files and the buyer asks again. The second half puts an older copy of the
// seller's journal, or none, under the other files. The seller, its stores and its commands are the real ones, the node is scripted.
import test, { after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { installFactoryStandIns } from './helpers/cli-start-factory-stand-ins.mjs';

installFactoryStandIns();
const { purchaseWorld } = await import('./helpers/cli-start-purchase-world.mjs');
const { childContext, fixtureIdentity } = await import('./helpers/listing-publish-command-world.mjs');

const CHILD_MODE = 'pay-and-stop', STEWARD = 'TEST-paid-delivery-stop';
const JOURNAL = join('seller', 'seller-state.sqlite'), TRANSPORT = join('transport', 'transport.sqlite');
// What a killed attempt leaves held, each with a millisecond more: the delivery runner's lease, then the wire attempt's lease.
const LEASES_MS = [60_001, 300_001];

function readRow(file, query, jobId) {
  const db = new Database(file, { readonly: true });
  try { return db.prepare(query).get(jobId); } finally { db.close(); }
}
const placeOf = (directory, jobId) => readRow(join(directory, TRANSPORT), 'SELECT state FROM kit_allocations WHERE jobId = ?', jobId)?.state ?? 'none';
function sessionOf(directory, jobId) {
  const row = readRow(join(directory, JOURNAL), 'SELECT value FROM seller_jobs WHERE job = ?', jobId);
  return row === undefined ? null : JSON.parse(row.value).payload.body.session;
}
const createsOf = (transactions, jobId, kind) => new Set(transactions.filter((tx) => {
  const metadata = tx.content?.data?.[1]?.metadata;
  return metadata?.artifactKind === kind && metadata.logicalAddress.includes(jobId);
}).map((tx) => tx.hash)).size;

// The steps of one paid order, in the order they become durable.
const BEFORE_RECORD = ['payment-saved', 'payment-evidence-sent', 'payment-evidenced', 'delivery-sent'];
const AFTER_RECORD = ['delivery-recorded', 'attempt-ended', 'operation-completed', 'place-returned', 'answered'];

async function payAndStop(dataDirectory, cut) {
  const world = await purchaseWorld(childContext, { dataDirectory, stewardTag: STEWARD });
  const { buyer } = await world.start();
  const orderFile = join(dirname(dataDirectory), 'order.json'), { job } = JSON.parse(fs.readFileSync(orderFile, 'utf8')), { jobId } = job;
  assert.equal(buyer.newJobId(), jobId);
  buyer.adopt(job);
  const { include } = world.transfers;
  world.transfers.include = (transfer) => {
    const hash = include(transfer);
    fs.writeFileSync(orderFile, JSON.stringify({ job, transfer, hash }));
    return hash;
  };
  const reached = [];
  const reach = (step) => {
    if (reached.includes(step)) return;
    reached.push(step);
    fs.writeFileSync(join(dirname(dataDirectory), 'steps.json'), JSON.stringify(reached));
    if (step === cut) process.kill(process.pid, 'SIGKILL');
  };
  const { node } = world, { save } = node;
  node.save = () => {
    save();
    if (createsOf([...node.applied.values()], jobId, 'SettlementEvidence') > 0) reach('payment-evidence-sent');
    if (createsOf([...node.applied.values()], jobId, 'Deliverable') > 0) reach('delivery-sent');
  };
  const { exec } = Database.prototype;
  Database.prototype.exec = function (sql) {
    const result = exec.call(this, sql);
    if (sql !== 'COMMIT') return result;
    if (this.name === join(dataDirectory, JOURNAL)) {
      const session = sessionOf(dataDirectory, jobId);
      if (session.nativeEvidenceWork) reach('payment-saved');
      if (session.stage === 'native-payment-evidenced') reach('payment-evidenced');
      if (session.deliveryReady) reach('delivery-recorded');
    } else if (this.name === join(dataDirectory, TRANSPORT) && reached.includes('operation-completed')) reach('place-returned');
    return result;
  };
  const { linkSync } = fs;
  fs.linkSync = (from, to) => {
    const result = linkSync(from, to);
    if (/^o-[0-9a-f]+-\d+\.end$/.test(basename(to))) reach('attempt-ended');
    if (/^o-[0-9a-f]+\.done$/.test(basename(to))) reach('operation-completed');
    return result;
  };
  syncBuiltinESMExports();
  const answer = await buyer.pay(jobId);
  assert.equal(answer.body?.delivery?.status, 'delivery-ready', JSON.stringify(answer));
  reach('answered');
  process.exit(3);
}

if (process.argv[2] === CHILD_MODE) await payAndStop(...process.argv.slice(3));
else {
  const { runStatus } = await import('../src/cli/status.mjs');
  const { runDoctor } = await import('../src/cli/doctor.mjs');
  const { runDoctorWith } = await import('./helpers/doctor-world.mjs');
  const { SELLER_EFFECT_ROUTES } = await import('../src/dacs/seller-effect-routes.mjs');
  const { NO_EFFECT_ERRORS, SellerAgentError, transportOutcome } = await import('../src/dacs/seller-agent.mjs');
  const { PAYMENT_REVIEW_CODES, PAYMENTS_TO_CHECK_DIRECTORY, recordPaymentToCheck, reviewMissingDeliveries } = await import('../src/dacs/payments-to-check.mjs');
  const { DACS_SELLER_HTTP_PATHS: PATHS } = await import('@kynesyslabs/dacs/wire');

  const cleanups = [];
  after(async () => { for (const cleanup of cleanups.reverse()) await cleanup(); });
  const shared = { after: (cleanup) => cleanups.push(cleanup), mock };

  // Copies of the data directory with the node's chain and the order beside it, each taken while no host runs.
  const images = new Map();
  let live = null;
  const KEPT = () => [basename(live), 'chain.json', 'order.json'];
  function makePrivate(path) {
    const entry = fs.lstatSync(path);
    if (entry.isFile()) fs.chmodSync(path, 0o600);
    if (entry.isDirectory()) {
      fs.chmodSync(path, 0o700);
      for (const name of fs.readdirSync(path)) makePrivate(join(path, name));
    }
  }
  function copyPrivate(from, to) {
    fs.cpSync(from, to, { recursive: true, preserveTimestamps: true });
    makePrivate(to);
  }
  function copyAll(from, to) {
    for (const name of KEPT()) if (fs.existsSync(join(from, name))) copyPrivate(join(from, name), join(to, name));
  }
  function keepImage(name) {
    const image = join(dirname(live), 'images', name);
    fs.mkdirSync(image, { recursive: true, mode: 0o700 });
    copyAll(dirname(live), image);
    images.set(name, image);
  }
  function putBack(name) {
    for (const entry of KEPT()) fs.rmSync(join(dirname(live), entry), { recursive: true, force: true });
    copyAll(images.get(name), dirname(live));
  }

  let committing = null;
  const committedOrder = () => (committing ??= (async () => {
    const world = await purchaseWorld(shared, { keepChain: true, stewardTag: STEWARD });
    live = world.dataDirectory;
    const started = await world.start(), job = await started.buyer.agree(started.buyer.newJobId());
    assert.equal((await started.buyer.commit(job.jobId)).body.status, 'committed');
    await started.close();
    fs.writeFileSync(join(dirname(live), 'order.json'), JSON.stringify({ job }));
    keepImage('committed');
  })());

  // The files a host leaves when it is killed at `cut` while it pays the committed order.
  async function stoppedAt(cut) {
    await committedOrder();
    if (images.has(cut)) return putBack(cut);
    putBack('committed');
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), CHILD_MODE, live, cut], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const signal = await new Promise((resolve) => { child.on('exit', (code, by) => resolve(by)); });
    assert.equal(signal, 'SIGKILL', `the host was not killed at ${cut}\n${stderr.slice(-1500)}`);
    const steps = JSON.parse(fs.readFileSync(join(dirname(live), 'steps.json'), 'utf8'));
    assert.equal(steps.at(-1), cut);
    keepImage(cut);
  }

  async function statusText() {
    let text = '';
    await runStatus({ dataDirectory: live, stdout: { write: (chunk) => { text += chunk; } } });
    return text;
  }

  // Starts the seller over the files as they are. Resolves with what it did and what the operator can read, never with a throw.
  async function startAgain(t) {
    const { job, transfer, hash } = JSON.parse(fs.readFileSync(join(dirname(live), 'order.json'), 'utf8')), { jobId } = job;
    const world = await purchaseWorld(t, { dataDirectory: live, stewardTag: STEWARD });
    assert.equal(world.transfers.include(transfer), hash);
    const seen = { jobId, hash, refused: null }, { write } = process.stderr;
    let stderr = '';
    process.stderr.write = (chunk, ...rest) => { stderr += chunk; return write.call(process.stderr, chunk, ...rest); };
    t.after(() => { process.stderr.write = write; });
    seen.stderr = () => stderr;
    seen.deliveries = () => createsOf([...world.node.applied.values()], jobId, 'Deliverable');
    let started;
    try { started = await world.start(); } catch (error) { seen.refused = error.code ?? String(error); return seen; }
    seen.placeAfterStart = placeOf(live, jobId);
    const { buyer } = started;
    assert.equal(buyer.newJobId(), jobId);
    buyer.adopt(job);
    // The buyer asks at once, and again after each lease while it is told to wait.
    seen.answers = [];
    seen.retry = async () => {
      for (let attempt = 0; ; attempt++) {
        const answer = await buyer.pay(jobId, { txHash: hash }), { body } = answer;
        seen.answers.push([answer.status, body?.error ?? body?.delivery?.status ?? body?.status, body?.message ?? body?.delivery?.reason ?? body?.reason].filter(Boolean).join(' '));
        if (attempt === LEASES_MS.length || (body?.delivery?.status !== 'held' && body?.error !== 'seller_effect_pending')) return answer;
        world.wall.offsetMs += LEASES_MS[attempt];
      }
    };
    // The scripted node dates every block at the world's first instant, and a commitment is never older than its request.
    seen.nextPurchase = async () => {
      world.wall.offsetMs = 0;
      const next = await buyer.agree(buyer.newJobId());
      const { status, body } = await buyer.commit(next.jobId);
      return body.status ?? `${status} ${JSON.stringify(body)}`;
    };
    seen.close = started.close;
    return seen;
  }

  const completedIn = (parent) => fs.readdirSync(join(parent, basename(live), 'wire-journal')).filter((name) => name.endsWith('.done')).length;

  for (const cut of [...BEFORE_RECORD, ...AFTER_RECORD]) {
    test(`a stop at ${cut}: the next start and the buyer's retry deliver the paid order once`, async (t) => {
      await stoppedAt(cut);
      const { job: { jobId } } = JSON.parse(fs.readFileSync(join(dirname(live), 'order.json'), 'utf8'));
      const recorded = Boolean(sessionOf(live, jobId)?.deliveryReady), completed = completedIn(dirname(live)) > completedIn(images.get('committed'));
      t.diagnostic(JSON.stringify({ cut, recorded, completed, place: placeOf(live, jobId) }));
      assert.equal(recorded, AFTER_RECORD.includes(cut));
      assert.ok(!completed || recorded, 'the operation is completed and no delivery is recorded');
      const seen = await startAgain(t);
      assert.equal(seen.refused, null);
      assert.ok(!(await statusText()).includes('delivery-record-missing'), cut);
      if (!recorded) assert.equal(seen.placeAfterStart, 'live', 'a paid order without a recorded delivery keeps its place over the start');
      const answer = await seen.retry();
      t.diagnostic(JSON.stringify({ cut, placeAfterStart: seen.placeAfterStart, answers: seen.answers, deliveries: seen.deliveries(), place: placeOf(live, jobId) }));
      assert.equal(answer.status, 200, seen.answers.join(' | '));
      assert.equal(answer.body.delivery.status, 'delivery-ready');
      assert.equal(seen.deliveries(), 1, 'the order is delivered exactly once');
      assert.ok(sessionOf(live, jobId).deliveryReady, 'the delivery is recorded');
      assert.equal(placeOf(live, jobId), 'released', 'a delivered order gives its place back');
      assert.equal(await seen.nextPurchase(), 'committed');
      await seen.close();
    });
  }

  // The seller's journal as another file: `older` is the copy of that image, null removes the file, and `directory` removes seller/.
  function replaceJournal({ older, directory = false }) {
    if (directory) return fs.rmSync(join(live, 'seller'), { recursive: true });
    fs.rmSync(join(live, JOURNAL));
    if (older !== null) copyPrivate(join(images.get(older), basename(live), JOURNAL), join(live, JOURNAL));
  }

  const REPLACED = [
    { cut: 'answered', name: 'an older journal from before the payment', older: 'committed' },
    { cut: 'answered', name: 'an older journal with the payment and no delivery', older: 'payment-evidenced' },
    { cut: 'operation-completed', name: 'an older journal from before the payment', older: 'committed' },
    { cut: 'delivery-sent', name: 'an older journal from before the payment', older: 'committed' },
    { cut: 'answered', name: 'no journal file', older: null, refuses: 'seller_state_missing_database' },
    { cut: 'delivery-sent', name: 'no journal file', older: null, refuses: 'seller_state_missing_database' },
    { cut: 'answered', name: 'no seller directory', directory: true },
    { cut: 'delivery-sent', name: 'no seller directory', directory: true },
  ];
  for (const { cut, name, refuses = null, ...replacement } of REPLACED) {
    test(`after a stop at ${cut}, ${name}: the start refuses, or the paid order keeps its place or is listed with its transaction`, async (t) => {
      if (replacement.older) await stoppedAt(replacement.older);
      await stoppedAt(cut);
      replaceJournal(replacement);
      const seen = await startAgain(t), { jobId, hash } = seen;
      if (refuses !== null || seen.refused !== null) {
        t.diagnostic(JSON.stringify({ cut, name, refused: seen.refused, place: placeOf(live, jobId) }));
        assert.equal(seen.refused, refuses);
        return;
      }
      const answer = await seen.retry(), place = placeOf(live, jobId), recorded = Boolean(sessionOf(live, jobId)?.deliveryReady);
      const next = await seen.nextPurchase();
      await seen.close();
      const status = await statusText();
      const doctor = await runDoctorWith({ dataDirectory: live, identity: fixtureIdentity, runDoctor });
      const told = { status: status.includes(hash), doctor: doctor.output.includes(hash), stderr: seen.stderr().includes(hash) || seen.stderr().includes(jobId) };
      t.diagnostic(JSON.stringify({ cut, name, placeAfterStart: seen.placeAfterStart, answers: seen.answers, deliveries: seen.deliveries(), place, recorded, told, next,
        payments: status.split('\n').filter((line) => /payments-to-check/.test(line)) }));
      assert.ok(seen.deliveries() <= 1, 'the order is not delivered twice');
      if (cut === 'delivery-sent') assert.equal(told.status, false);
      else {
        assert.ok(status.includes(`order ${jobId} tx=${hash} code=delivery-record-missing`), status);
        assert.ok(doctor.output.includes(`order ${jobId} tx=${hash} code=delivery-record-missing`), doctor.output);
        assert.equal(answer.status, replacement.directory ? 409 : 503);
      }
      if (recorded) assert.equal(answer.body.delivery.status, 'delivery-ready');
      else assert.ok(place === 'live' || told.status, `the paid order ${jobId} lost its place, and the operator's list does not name ${hash}`);
    });
  }

  // How each of those holds ends: the operator stops the seller and puts the journal of the same moment back.
  for (const { cut, name, ...replacement } of [REPLACED[0], REPLACED[5], REPLACED[7]]) {
    test(`after a stop at ${cut}, ${name}: with the right journal put back the order is delivered once and its place is free`, async (t) => {
      if (replacement.older) await stoppedAt(replacement.older);
      await stoppedAt(cut);
      replaceJournal(replacement);
      const wrong = await startAgain(t);
      if (wrong.refused === null) { await wrong.retry(); await wrong.close(); }
      fs.rmSync(join(live, 'seller'), { recursive: true, force: true });
      copyPrivate(join(images.get(cut), basename(live), 'seller'), join(live, 'seller'));
      const seen = await startAgain(t);
      assert.equal(seen.refused, null);
      const answer = await seen.retry();
      t.diagnostic(JSON.stringify({ cut, name, putBack: true, wrong: wrong.refused ?? wrong.answers, answers: seen.answers, deliveries: seen.deliveries(), place: placeOf(live, seen.jobId) }));
      assert.equal(answer.body?.delivery?.status, 'delivery-ready', seen.answers.join(' | '));
      assert.equal(seen.deliveries(), 1);
      assert.equal(placeOf(live, seen.jobId), 'released');
      assert.ok(!(await statusText()).includes('delivery-record-missing'));
      await seen.close();
    });
  }

  test('two starts list a paid order once and leave its restored job lock unchanged', async (t) => {
    await stoppedAt('payment-evidenced');
    await stoppedAt('answered');
    replaceJournal({ older: 'payment-evidenced' });
    const { job: { jobId }, hash, transfer } = JSON.parse(fs.readFileSync(join(dirname(live), 'order.json'), 'utf8'));
    const lock = () => readRow(join(live, JOURNAL), 'SELECT rowid, CAST(job AS BLOB) AS job, CAST(owner AS BLOB) AS owner, pid FROM seller_locks WHERE job = ?', jobId);
    const before = lock(), directory = join(live, 'seller', PAYMENTS_TO_CHECK_DIRECTORY);
    assert.ok(before);
    assert.ok(!fs.existsSync(directory) || fs.readdirSync(directory).length === 0);
    let first;
    for (let i = 0; i < 2; i++) {
      const world = await purchaseWorld(t, { dataDirectory: live, stewardTag: STEWARD });
      assert.equal(world.transfers.include(transfer), hash);
      const started = await world.start();
      assert.deepEqual(lock(), before);
      const files = fs.readdirSync(directory);
      assert.equal(files.length, 1);
      const path = join(directory, files[0]), bytes = fs.readFileSync(path);
      const record = JSON.parse(bytes.toString('utf8'));
      assert.equal(record.jobId, jobId);
      assert.deepEqual(record.payments.map(({ txHash, code }) => ({ txHash, code })), [{ txHash: hash, code: 'delivery-record-missing' }]);
      const saved = { bytes, ino: fs.statSync(path, { bigint: true }).ino };
      if (i === 0) first = saved;
      else assert.deepEqual(saved, first, 'the second start did not replace the review file');
      await started.close();
      assert.deepEqual(lock(), before);
    }
  });

  test('a second start keeps the original review reason, and restoring only the database leaves it even after a read-only replay', async (t) => {
    await stoppedAt('answered');
    replaceJournal({ older: 'committed' });
    const { job: { jobId }, hash, transfer } = JSON.parse(fs.readFileSync(join(dirname(live), 'order.json'), 'utf8'));
    const directory = join(live, 'seller', PAYMENTS_TO_CHECK_DIRECTORY);
    await recordPaymentToCheck({ directory, jobId, txHash: hash, at: Date.now() });
    for (let i = 0; i < 2; i++) {
      const world = await purchaseWorld(t, { dataDirectory: live, stewardTag: STEWARD });
      assert.equal(world.transfers.include(transfer), hash);
      const started = await world.start();
      await started.close();
      const rows = (await statusText()).split('\n').filter(line => line.includes(hash));
      assert.equal(rows.length, 1);
      assert.match(rows[0], /code=demos-amount-unreadable/);
    }
    replaceJournal({ older: 'answered' });
    const seen = await startAgain(t);
    assert.equal((await seen.retry()).body.delivery.status, 'delivery-ready');
    assert.equal(seen.deliveries(), 1);
    assert.ok((await statusText()).includes(hash));
    await seen.close();
  });

  test('a bad review file names the order on stderr and leaves other payments visible in status and doctor', async (t) => {
    await stoppedAt('answered');
    replaceJournal({ older: 'committed' });
    const { job: { jobId }, hash } = JSON.parse(fs.readFileSync(join(dirname(live), 'order.json'), 'utf8'));
    const directory = join(live, 'seller', PAYMENTS_TO_CHECK_DIRECTORY);
    await recordPaymentToCheck({ directory, jobId, txHash: hash, at: 1 });
    const path = join(directory, fs.readdirSync(directory)[0]);
    fs.writeFileSync(path, '{');
    const { generateCanonicalJobId } = await import('@kynesyslabs/dacs');
    const other = 'a'.repeat(64);
    await recordPaymentToCheck({ directory, jobId: generateCanonicalJobId(), txHash: other, at: 2 });
    const seen = await startAgain(t);
    assert.equal(seen.refused, null);
    assert.ok(seen.stderr().includes(jobId) && seen.stderr().includes(hash) && seen.stderr().includes('payments-to-check'));
    await seen.close();
    assert.equal(fs.readFileSync(path, 'utf8'), '{');
    const doctor = await runDoctorWith({ dataDirectory: live, identity: fixtureIdentity, runDoctor });
    for (const text of [await statusText(), doctor.output]) {
      assert.match(text, /payments-to-check: unreadable/);
      assert.ok(text.includes(other));
    }
  });

  test('the startup pass skips finished sessions, isolates unreadable rows and only lists completed payments', async (t) => {
    const db = new Database(':memory:');
    t.after(() => db.close());
    db.exec('CREATE TABLE kit_payment_transactions (tx TEXT PRIMARY KEY, jobId TEXT)');
    const orders = ['delivered', 'bad-session', 'bad-wire', 'bad-list', 'full', 'pending', 'ended', 'none', 'missing'];
    const add = db.prepare('INSERT INTO kit_payment_transactions VALUES (?, ?)');
    for (const job of orders) add.run(job.padStart(64, '0'), job);
    const listed = [], inspected = [], lines = [];
    t.mock.method(process.stderr, 'write', line => { lines.push(line); return true; });
    await reviewMissingDeliveries({ db, stopped: () => false,
      hasRestoredDelivery(job) {
        if (job === 'bad-session') throw new Error('unreadable');
        return job === 'delivered';
      },
      recordReview(record) {
        if (record.jobId === 'bad-list') throw new Error('unreadable');
        if (record.jobId === 'full') return false;
        listed.push(record);
        return true;
      },
      inspectPayment(job) {
        inspected.push(job);
        if (job === 'bad-wire') throw new Error('unreadable');
        return { state: ['none', 'pending', 'ended'].includes(job) ? job : 'completed' };
      },
    });
    assert.deepEqual(inspected, orders.slice(2));
    assert.deepEqual(listed, [{ jobId: 'missing', txHash: 'missing'.padStart(64, '0'), code: 'delivery-record-missing' }]);
    for (const job of orders.slice(1, 5)) assert.ok(lines.some(line => line.includes(job)));
  });

  test('the startup pass yields to a stop request during a long run of delivered orders', async (t) => {
    const db = new Database(':memory:');
    t.after(() => db.close());
    db.exec('CREATE TABLE kit_payment_transactions (tx TEXT PRIMARY KEY, jobId TEXT)');
    const add = db.prepare('INSERT INTO kit_payment_transactions VALUES (?, ?)');
    for (let i = 0; i < 1000; i++) add.run(String(i), String(i));
    let read = 0, stopped = false;
    setImmediate(() => { stopped = true; });
    await reviewMissingDeliveries({ db, stopped: () => stopped, hasRestoredDelivery() { read++; return true; } });
    assert.ok(read > 0 && read < 1000);
    assert.equal(db.inTransaction, false);
  });

  test('on the payments route only a finished delivery is stored as completed, whatever payment work is retained', () => {
    const { endAfter } = SELLER_EFFECT_ROUTES[PATHS.payments];
    const evidenced = (status, evidencePublication) => ({ status: 'payment-evidenced', delivery: { status, evidencePublication } });
    for (const retained of [false, true]) {
      const endOf = (result) => {
        const outcome = transportOutcome(PATHS.payments, result, { retained });
        return endAfter({ ...outcome, text: JSON.stringify(outcome.value) }, { retained: retained ? 'work' : 'none', final: outcome.status === 200 && !outcome.retry && !outcome.noEffect }).kind;
      };
      for (const status of ['delivered', 'delivery-ready']) for (const answer of [{ status }, evidenced(status)]) assert.equal(endOf({ answer }), 'outcome');
      for (const answer of [{ status: 'held' }, { status: 'held', reason: 'payment_in_progress' }, evidenced('held'), evidenced('delivery-ready', 'held-readback-only'), { status: 'payment-evidenced' }]) {
        assert.equal(endOf({ answer }), 'no-effect', JSON.stringify(answer));
      }
      for (const code of NO_EFFECT_ERRORS) assert.notEqual(endOf({ error: new SellerAgentError(code, code) }), 'outcome', code);
      for (const reason of [...PAYMENT_REVIEW_CODES, 'demos-transfer-payee-mismatch', 'payment_belongs_to_another_order', 'settlement-collision', 'seller_native_evidence_not_started']) {
        for (const status of ['indeterminate', 'rejected']) assert.notEqual(endOf({ answer: { status, reason } }), 'outcome', `${status} ${reason}`);
      }
      assert.equal(endOf({ held: 'operation_uncertain' }), 'open');
    }
  });

  test('a delegated payment answered in progress stays open and keeps its place until its one delivery is recorded', async (t) => {
    const { fencedWorld, attempts, PAYMENT_ANSWER_WAIT_MS, assertInProgress, assertReceipt, workEnded, ONE_OF_EACH } = await import('./helpers/payment-expiry-world.mjs');
    const w = await fencedWorld(t), sent = w.pay('in-flight');
    await w.held.reached;
    w.advance(PAYMENT_ANSWER_WAIT_MS);
    await assertInProgress(w, await sent, 'before the delivery');
    assert.deepEqual(attempts(w), [null]);
    assert.equal(placeOf(w.native.dataDirectory, w.s.jobId), 'live');
    w.held.release();
    await workEnded(w);
    await assertReceipt(w, await w.pay('retry'));
    assert.deepEqual(attempts(w), [{ status: 200 }]);
    assert.deepEqual(w.effects(), ONE_OF_EACH);
    assert.equal(placeOf(w.native.dataDirectory, w.s.jobId), 'released');
    await w.restart();
    assert.equal(fs.existsSync(join(w.native.dataDirectory, 'seller', PAYMENTS_TO_CHECK_DIRECTORY)), false);
    assert.deepEqual(w.effects(), ONE_OF_EACH);
  });

  test('a payment held before the wallet signs has no review entry on restart', async (t) => {
    const { nativePaymentWorld } = await import('./helpers/native-payment-wire-fixture.mjs');
    const w = await nativePaymentWorld(t), p = await w.purchase();
    w.faults.walletSignature = 1;
    assert.equal((await p.send(p.pay(), { delegated: true })).body.status, 'held');
    assert.ok(sessionOf(w.dataDirectory, p.jobId).nativeEvidenceWork);
    await w.restart();
    assert.equal(fs.existsSync(join(w.dataDirectory, 'seller', PAYMENTS_TO_CHECK_DIRECTORY)), false);
  });

  test('the earlier payment checkpoint without deliveryEvidenceRecord still has its delivery on restart', async (t) => {
    const { nativePaymentWorld } = await import('./helpers/native-payment-wire-fixture.mjs');
    const w = await nativePaymentWorld(t), p = await w.purchase();
    assert.equal((await p.send(p.pay())).body.status, 'payment-evidenced');
    await w.workWithout(p, 'deliveryEvidenceRecord');
    assert.ok(sessionOf(w.dataDirectory, p.jobId).deliveryReady);
    assert.equal(w.wireState(p).state, 'completed');
    assert.equal(fs.existsSync(join(w.dataDirectory, 'seller', PAYMENTS_TO_CHECK_DIRECTORY)), false);
  });

  test('an order that ended without payment has no review entry on restart', async (t) => {
    const { nativePaymentWorld } = await import('./helpers/native-payment-wire-fixture.mjs');
    const ended = new Set(), w = await nativePaymentWorld(t, { contextSessionState: ({ jobId }) => ended.has(jobId) ? 'settle-failed' : null });
    const p = await w.purchase({ commit: false });
    ended.add(p.jobId);
    w.advance(7_200_000);
    await w.restart();
    assert.equal(w.closure(p), 'settle-failed');
    assert.equal(w.snapshot(p).releases, 1);
    assert.equal(fs.existsSync(join(w.dataDirectory, 'seller', PAYMENTS_TO_CHECK_DIRECTORY)), false);
  });
}
