// The seller's start with a purchase that the host itself retired: retirement deletes the purchase's profile and keeps its payment rows
// and seller records. Each case checks a copy of the closed host's own stores, with at most one record changed.
import '../../dacs-seller/test/helpers/kit-guard-fixture.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { canonicalize } from '@kynesyslabs/dacs';
import { SELLER_STATE_SIGNING_DOMAIN } from '../../dacs-seller/src/dacs/seller-durable-state.mjs';
import { checkSellerStart } from '../../dacs-seller/src/dacs/seller-start.mjs';
import { digest, directory, edit, refusal, state, transport } from './helpers/purchase-start-files.mjs';

const { nativePaymentWorld } = await import('../../dacs-seller/test/helpers/native-payment-wire-fixture.mjs');
const RETENTION_MS = 2 * 60 * 60 * 1000;
const worker = fileURLToPath(new URL('./helpers/purchase-start-child.mjs', import.meta.url));
const named = job => ({ code: refusal.code, message: `${refusal.message} Purchase: ${job.slice(0, 10)}...` });
const count = (dir, table, column, job) => edit(transport(dir), db => db.prepare(`SELECT count(*) AS n FROM ${table} WHERE ${column} = ?`).get(job).n);

// A purchase the host retired after it ended as `ended`: delivered when `paid`, otherwise only proposed.
async function retiredPurchase(t, { paid, ended }) {
  const purchase = await retireWith(t, nativePaymentWorld, { paid, ended });
  assert.equal(count(purchase.w.dataDirectory, 'kit_purchase_profiles', 'job', purchase.job), 0);
  return purchase;
}

async function retireWith(t, world, { paid, ended, deferred = false, retry = false }) {
  let beforeDelivery, watched;
  const states = new Map(), w = await world(t, {
    contextSessionState: ({ jobId }) => states.get(jobId) ?? null,
    onEvent(name, detail) {
      if (watched && name === 'write' && detail.address === 'dacs4:deliverable:' + watched) {
        beforeDelivery = edit(state(w.dataDirectory), db => db.prepare('SELECT revision, value FROM seller_jobs WHERE job=?').get(watched));
      }
    },
  });
  const p = await w.purchase({ commit: paid }), tx = paid ? p.pay() : null;
  if (paid) {
    if (world !== nativePaymentWorld && !deferred) watched = p.jobId;
    if (retry) {
      // Stop after deliveryReady and publication, before the wire answer is saved.
      w.faults.responseSignature = 1;
      const cut = await p.send(tx);
      assert.deepEqual([cut.status, cut.body.error], [503, 'operation_uncertain']);
      assert.equal(w.wireState(p).state, 'pending');
      assert.equal(w.deliveryEvidenceWrites(p), 1);
      w.advance(1000);
    }
    const answer = await p.claim(tx);
    if (deferred) {
      assert.deepEqual([answer.status, answer.delivery?.status, answer.delivery?.evidencePublication],
        ['payment-evidenced', 'delivery-ready', 'deferred-to-explicit-sdk-finaliser'], JSON.stringify(answer));
    } else {
      assert.deepEqual([answer.status, answer.delivery?.status], ['payment-evidenced', 'delivered'], JSON.stringify(answer));
    }
  }
  states.set(p.jobId, ended);
  w.advance(RETENTION_MS);
  await w.restart();
  const dir = w.dataDirectory;
  assert.deepEqual(edit(transport(dir), db => ({ ...db.prepare('SELECT job_retired, context_retired FROM kit_slot_retirements WHERE job = ?').get(p.jobId) })),
    { job_retired: 1, context_retired: 1 });
  assert.equal(count(dir, 'kit_payment_transactions', 'jobId', p.jobId), paid ? 1 : 0);
  assert.equal(edit(state(dir), db => db.prepare('SELECT count(*) AS n FROM seller_jobs WHERE job = ?').get(p.jobId).n), 1);
  return { w, p, tx, job: p.jobId, beforeDelivery };
}

// Checks copies of the closed host's directory: `change(dir)` edits the copy first, and the check itself writes nothing.
function checks(t, w) {
  const copy = change => {
    const dir = directory(t);
    cpSync(w.dataDirectory, dir, { recursive: true });
    change?.(dir);
    return dir;
  };
  const read = dir => { const before = digest(dir); try { checkSellerStart(dir); } finally { assert.deepEqual(digest(dir), before); } };
  return { copy, starts: change => read(copy(change)), refuses: (expected, change, label) => assert.throws(() => read(copy(change)), expected, label) };
}

// The seller's own record of `job` in `table`, changed and signed again with the seller's key.
const resigned = (w, table, job, change) => dir => edit(state(dir), db => {
  const { value } = db.prepare(`SELECT value FROM ${table} WHERE job = ?`).get(job), record = JSON.parse(value);
  change(record.payload.body);
  record.signature = Buffer.from(w.sellerKey.sign(Buffer.from(SELLER_STATE_SIGNING_DOMAIN + canonicalize(record.payload)))).toString('base64url');
  assert.equal(db.prepare(`UPDATE ${table} SET value = ? WHERE job = ?`).run(JSON.stringify(record), job).changes, 1);
});
const inTransport = (sql, ...values) => dir => edit(transport(dir), db => assert.equal(db.prepare(sql).run(...values).changes, 1, sql));
const inState = (sql, ...values) => dir => edit(state(dir), db => assert.equal(db.prepare(sql).run(...values).changes, 1, sql));

// The saved payment answer of the wire journal's only completed payment operation, in its two files.
const paymentAnswerFiles = dir => {
  const journal = join(dir, 'wire-journal'), of = record => JSON.parse(Buffer.from(record.outcome.textBytes, 'base64url').toString('utf8'));
  return readdirSync(journal).filter(name => /\.(done|end)$/.test(name)).map(name => ({ path: join(journal, name), record: JSON.parse(readFileSync(join(journal, name), 'utf8')) }))
    .filter(({ record }) => record.outcome?.textBytes !== undefined && of(record).status === 'payment-evidenced').map(file => ({ ...file, answer: of(file.record) }));
};

test('a retired, delivered purchase lets the seller start again, and one record less or another one refuses with its name', { timeout: 300_000 }, async t => {
  const { w, p, tx, job } = await retiredPurchase(t, { paid: true, ended: 'finalised' });
  await w.restart();
  const again = await p.claim(tx);
  assert.deepEqual([again.status, again.delivery?.status], ['payment-evidenced', 'delivered'], JSON.stringify(again));
  await w.restart();
  await w.host().close();
  const { copy, starts, refuses } = checks(t, w), expected = named(job);
  assert.ok(!expected.message.includes(job), 'the name is shortened');
  starts();

  // The seller's command prints the same text and changes nothing.
  const open = copy(inTransport('DELETE FROM kit_terminal_closures WHERE jobId = ?', job)), before = digest(open);
  const child = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--disable-warning=UNDICI-EHPA', worker, 'seller', open], { encoding: 'utf8' });
  assert.deepEqual([child.stdout, child.stderr], ['', expected.message + '\n']);
  assert.ok(child.status > 0);
  assert.deepEqual(digest(open), before);

  // Without the retirement's own row the purchase has no profile and no explanation.
  refuses(refusal, inTransport('DELETE FROM kit_slot_retirements WHERE job = ?', job), 'not retired');
  refuses(refusal, inTransport('UPDATE kit_slot_retirements SET job_retired = 0 WHERE job = ?', job), 'only its context is retired');

  refuses(expected, inTransport('DELETE FROM kit_terminal_closures WHERE jobId = ?', job), 'no closure');
  refuses(expected, inTransport("UPDATE kit_terminal_closures SET state = 'aborted-by-other' WHERE jobId = ?", job), 'another closure');
  refuses(expected, inState('DELETE FROM seller_jobs WHERE job = ?', job), 'a payment row and no delivery');
  refuses(expected, inState('DELETE FROM seller_settlements WHERE job = ?', job), 'no settlement');
  refuses(expected, inState("UPDATE seller_jobs SET value = replace(value, 'delivered', 'delivery') WHERE job = ?", job), 'an unreadable session');
  refuses(expected, inState("UPDATE seller_settlements SET value = '{}' WHERE job = ?", job), 'an unreadable settlement');
  refuses(expected, dir => rmSync(state(dir)), 'no seller state');
  refuses(expected, dir => { for (const { path } of paymentAnswerFiles(dir)) if (path.endsWith('.done')) rmSync(path); }, 'no saved answer');

  refuses(expected, resigned(w, 'seller_jobs', job, body => { body.session.stage = 'delivery-ready'; }), 'the session says less than the answer');
  refuses(expected, resigned(w, 'seller_jobs', job, body => { delete body.session.deliveryReady; }), 'the session has no delivery');
  refuses(expected, resigned(w, 'seller_settlements', job, body => { body.contested = true; }), 'the settlement is contested');
  refuses(expected, dir => {
    const files = paymentAnswerFiles(dir);
    assert.equal(files.length, 2);
    for (const { path, record, answer } of files) {
      answer.delivery.contentHash = '0'.repeat(64);
      record.outcome.textBytes = Buffer.from(JSON.stringify(answer)).toString('base64url');
      writeFileSync(path, JSON.stringify(record));
    }
  }, 'the answer names another delivery');
});

test('a retired purchase that never paid lets the seller start again, and a payment row refuses with its name', { timeout: 300_000 }, async t => {
  const { w, job } = await retiredPurchase(t, { paid: false, ended: 'aborted-by-self' });
  await w.restart();
  await w.host().close();
  const { starts, refuses } = checks(t, w);
  starts();
  refuses(refusal, inTransport('DELETE FROM kit_slot_retirements WHERE job = ?', job), 'not retired');
  refuses(named(job), inTransport('DELETE FROM kit_terminal_closures WHERE jobId = ?', job), 'no closure');
  const paid = inTransport('INSERT INTO kit_payment_transactions(jobId, tx, operationId) VALUES (?, ?, ?)', job, '1'.repeat(64), 'TEST-operation');
  refuses(named(job), paid, 'a payment row and no delivery');
  refuses(named(job), dir => { paid(dir); inTransport("UPDATE kit_terminal_closures SET state = 'finalised' WHERE jobId = ?", job)(dir); }, 'only the closure says finalised');
  refuses(named(job), resigned(w, 'seller_jobs', job, body => { body.session.commitCreatedAt = 1; }), 'the session has commitment work');
});

// Use the release's SDK, host, wallet fixture, journals and retirement code. Only
// third-party dependencies come from this checkout (the lockfile is identical).
async function releaseHost(t) {
  const revision = '9c5c3cb057cf08e1ab9f1cb00e9786723bd82987';
  const repo = fileURLToPath(new URL('../../../', import.meta.url));
  const parent = directory(t), cwd = join(parent, 'release'), archive = join(parent, 'release.tar');
  mkdirSync(cwd);
  execFileSync('git', ['archive', '--output', archive, revision], { cwd: repo });
  execFileSync('tar', ['-xf', archive], { cwd });
  symlinkSync(join(repo, 'node_modules'), join(parent, 'node_modules'), 'junction');
  const scope = join(cwd, 'node_modules/@kynesyslabs');
  mkdirSync(scope, { recursive: true });
  symlinkSync(cwd, join(scope, 'dacs'), 'junction');
  for (const name of ['dacs-client', 'dacs-seller', 'dacs-node']) symlinkSync(join(cwd, 'packages', name), join(scope, name), 'junction');
  execFileSync(process.execPath, [join(repo, 'node_modules/typescript/bin/tsc'), '-p', 'tsconfig.build.json'], { cwd });
  const load = name => import(pathToFileURL(join(cwd, 'packages/dacs-seller', name)));
  await load('test/helpers/kit-guard-fixture.mjs');
  const { nativePaymentWorld: world } = await load('test/helpers/native-payment-wire-fixture.mjs');
  const { startSellerHost } = await load('src/host.mjs');
  const deferred = (t, options) => world(t, { ...options, startHost: ({ dataDirectory, buildCapabilities }) =>
    startSellerHost({ dataDirectory, buildCapabilities: async lease => ({ ...await buildCapabilities(lease), deliveryEvidenceEnabled: false }) }) });
  return { world, deferred };
}

const changePaymentAnswer = change => dir => {
  const files = paymentAnswerFiles(dir);
  assert.equal(files.length, 2);
  for (const { path, record, answer } of files) {
    change(answer);
    record.outcome.textBytes = Buffer.from(JSON.stringify(answer)).toString('base64url');
    writeFileSync(path, JSON.stringify(record));
  }
};

test('startup reads retired orders written by the released TP-1 seller', { timeout: 600_000 }, async t => {
  const { world, deferred } = await releaseHost(t);
  await t.test('a retry answers with a new observation of the original Deliverable', async t => {
    const { w, p, job } = await retireWith(t, world, { paid: true, ended: 'finalised', retry: true });
    await w.host().close();
    assert.deepEqual([w.deliverableWrites(p), w.deliveryEvidenceWrites(p)], [1, 1]);
    const { starts, refuses, copy } = checks(t, w), dir = copy();
    const ready = edit(state(dir), db => JSON.parse(db.prepare('SELECT value FROM seller_jobs WHERE job=?').get(job).value).payload.body.session.deliveryReady);
    const done = paymentAnswerFiles(dir).find(file => file.path.endsWith('.done'));
    assert.equal(done.record.attempt, 1);
    const receipt = done.answer.delivery.anchorReceipt;
    assert.ok(receipt.observedAt > ready.anchorReceipt.observedAt);
    assert.notEqual(receipt.evidence.value, ready.anchorReceipt.evidence.value);
    assert.deepEqual(receipt.transactionRef, ready.anchorReceipt.transactionRef);
    assert.deepEqual(receipt.blockRef, ready.anchorReceipt.blockRef);
    starts();
    const changed = change => changePaymentAnswer(answer => change(answer.delivery.anchorReceipt));
    refuses(named(job), changed(r => { r.observedAt++; }), 'time disagrees with its proof');
    refuses(named(job), changed(r => { r.transactionRef.value = 'b'.repeat(64); }), 'another transaction');
    refuses(named(job), changed(r => { r.blockRef.id = 'c'.repeat(64); }), 'another block');
    refuses(named(job), changed(r => {
      const proof = JSON.parse(Buffer.from(r.evidence.value, 'base64url').toString('utf8'));
      proof.chainIdentity = 'd'.repeat(64);
      r.evidence.value = Buffer.from(canonicalize(proof)).toString('base64url');
    }), 'another chain in the fresh proof');
  });

  for (const closed of [false, true]) await t.test('finished with its peer still retained, terminal observation ' + closed, async t => {
    const w = await world(t, { contextSessionState: () => null }), p = await w.purchase(), job = p.jobId;
    const answer = await p.claim(p.pay());
    assert.deepEqual([answer.status, answer.delivery?.status], ['payment-evidenced', 'delivered']);
    if (closed) await w.closeJob(p, 'finalised');
    assert.equal(w.closure(p), closed ? 'finalised' : null);
    await w.host().close();
    assert.equal(count(w.dataDirectory, 'peer_jobs', 'job', job), 1);
    assert.equal(count(w.dataDirectory, 'kit_slot_retirements', 'job', job), 0);
    const { starts, refuses } = checks(t, w);
    starts();
    refuses(named(job), inTransport('DELETE FROM peer_jobs WHERE job=?', job), 'missing peer');
    refuses(named(job), inTransport('UPDATE peer_jobs SET context=? WHERE job=?', '{}', job), 'different peer identity');
    refuses(named(job), inTransport('DELETE FROM kit_payment_transactions WHERE jobId=?', job), 'missing payment');
    refuses(named(job), changePaymentAnswer(a => { delete a.delivery.anchorReceipt; }), 'missing Deliverable receipt');
    if (closed) refuses(named(job), inTransport('UPDATE kit_terminal_closures SET state=? WHERE jobId=?', 'aborted-by-self', job), 'conflicting closure');
  });

  await t.test('published with every receipt, including at transport open without a payment reader', async t => {
    const { w, job, beforeDelivery } = await retireWith(t, world, { paid: true, ended: 'finalised' });
    await w.host().close();
    const { starts, refuses, copy } = checks(t, w), expected = named(job);
    const dir = copy();
    assert.equal(count(dir, 'kit_purchase_profiles', 'job', job), 1);
    const session = edit(state(dir), db => JSON.parse(db.prepare('SELECT value FROM seller_jobs WHERE job=?').get(job).value).payload.body.session);
    assert.equal(session.nativeEvidenceWork.deliveryEvidenceRecord, 1);
    for (const key of ['deliveryFirst', 'deliveryEvidenceRequired']) assert.equal(Object.hasOwn(session.nativeEvidenceWork, key), false);
    starts();
    const before = digest(dir);
    checkSellerStart(dir, undefined, { path: transport(dir), readPaymentState: null });
    assert.deepEqual(digest(dir), before);

    const change = fn => resigned(w, 'seller_jobs', job, ({ session }) => fn(session));
    const payment = s => s.phaseResults[s.nativeEvidenceWork.intake.phaseIndex].result;
    refuses(expected, change(s => { delete s.nativeEvidenceWork.nativeReceipt; }), 'missing payment receipt');
    refuses(expected, change(s => { delete payment(s).anchorReceipt; }), 'missing phase receipt');
    refuses(expected, change(s => { payment(s).anchorReceipt.writer = 'another'; }), 'different phase receipt');
    refuses(expected, change(s => { delete s.deliveryReady.anchorReceipt; }), 'missing Deliverable receipt');
    refuses(expected, change(s => { delete s.deliveryEvidenceWork.receipt; }), 'missing publication receipt');
    refuses(expected, change(s => { s.deliveryEvidenceWork.receipt.evidence.value = 'unreadable'; }), 'corrupt publication proof');
    refuses(expected, change(s => { delete s.deliveryEvidenceWork; s.stage = 'delivery-ready'; }), 'discarded publication');
    const paid = JSON.parse(beforeDelivery.value).payload.body.session;
    assert.ok(paid.nativeEvidenceWork.nativeReceipt);
    assert.equal(paid.deliveryReady, undefined);
    refuses(expected, inState('UPDATE seller_jobs SET revision=?, value=? WHERE job=?', beforeDelivery.revision, beforeDelivery.value, job), 'paid without delivery');
    refuses(expected, change(s => { s.nativeEvidenceWork.deliveryFirst = false; }), 'only one flow mark');
    refuses(expected, change(s => { s.nativeEvidenceWork.deliveryEvidenceRequired = null; }), 'null is not absence');
    refuses(expected, change(s => { delete s.nativeEvidenceWork.deliveryEvidenceRecord; }), 'wrong release marker');
    refuses(expected, change(s => { s.nativeEvidenceWork.publicSignedProjectionJson = '{'; }), 'unreadable projection');
    refuses(expected, inTransport('DELETE FROM kit_payment_transactions WHERE jobId=?', job), 'missing payment');
    refuses(expected, inTransport('DELETE FROM kit_purchase_profiles WHERE job=?', job), 'missing release profile');
    refuses(expected, inTransport('UPDATE kit_payment_transactions SET operationId=? WHERE jobId=?', 'different', job), 'other operation');
    refuses(expected, inTransport('DELETE FROM kit_terminal_closures WHERE jobId=?', job), 'no final closure');
    refuses(expected, inTransport('DELETE FROM kit_slot_retirements WHERE job=?', job), 'neither peer nor retirement');
    refuses(expected, inState('DELETE FROM seller_settlements WHERE job=?', job), 'missing settlement');
    refuses(expected, resigned(w, 'seller_settlements', job, s => { s.claims[0].phaseIndex++; }), 'another phase');
    refuses(expected, inState('DELETE FROM seller_effects WHERE id=?', 'signature:' + session.deliveryEvidenceSigning.bytesHash), 'missing signed effect');
    refuses(expected, changePaymentAnswer(answer => { delete answer.delivery.evidenceReceipt; }), 'no publication answer');
    refuses(expected, changePaymentAnswer(answer => { delete answer.anchorReceipt; }), 'no payment answer receipt');
    refuses(expected, dir => rmSync(join(dir, 'seller/sdk-receipts/seller-receipts.json')), 'no permit store');
  });

  await t.test('an explicit deferral is the only finish without publication', async t => {
    const { w, job } = await retireWith(t, deferred, { paid: true, ended: 'finalised', deferred: true });
    await w.host().close();
    const { starts, refuses } = checks(t, w);
    starts();
    refuses(named(job), changePaymentAnswer(answer => { delete answer.delivery.evidencePublication; }), 'missing decision');
    refuses(named(job), changePaymentAnswer(answer => { answer.delivery.evidencePublication = 'held-readback-only'; }), 'held');
    refuses(named(job), resigned(w, 'seller_jobs', job, ({ session }) => { session.deliveryEvidenceWork = {}; }), 'unfinished publication');
  });

  await t.test('unpaid with its closure, and refused without it', async t => {
    const { w, job } = await retireWith(t, world, { paid: false, ended: 'aborted-by-self' });
    await w.host().close();
    const { starts, refuses } = checks(t, w);
    starts();
    refuses(named(job), inTransport('DELETE FROM kit_terminal_closures WHERE jobId=?', job), 'no closure');
  });
});

test('a current payment with a retained peer cannot lose its flow marks', { timeout: 300_000 }, async t => {
  const w = await nativePaymentWorld(t, { contextSessionState: () => null }), p = await w.purchase();
  const answer = await p.claim(p.pay());
  assert.deepEqual([answer.status, answer.delivery?.status], ['payment-evidenced', 'delivered']);
  await w.host().close();
  assert.equal(count(w.dataDirectory, 'peer_jobs', 'job', p.jobId), 1);
  const { starts, refuses } = checks(t, w);
  starts();
  refuses(named(p.jobId), resigned(w, 'seller_jobs', p.jobId, ({ session }) => {
    const work = session.nativeEvidenceWork;
    assert.deepEqual([typeof work.deliveryFirst, typeof work.deliveryEvidenceRequired], ['boolean', 'boolean']);
    delete work.deliveryFirst;
    delete work.deliveryEvidenceRequired;
  }), 'current work with both marks removed');
});

test('a current retired payment with both flow marks removed stays open', { timeout: 300_000 }, async t => {
  const { w, job } = await retireWith(t, nativePaymentWorld, { paid: true, ended: 'finalised' });
  await w.host().close();
  const { starts, refuses } = checks(t, w);
  starts();
  refuses(named(job), resigned(w, 'seller_jobs', job, ({ session }) => {
    assert.equal(typeof session.nativeEvidenceWork.deliveryFirst, 'boolean');
    assert.equal(typeof session.nativeEvidenceWork.deliveryEvidenceRequired, 'boolean');
    delete session.nativeEvidenceWork.deliveryFirst;
    delete session.nativeEvidenceWork.deliveryEvidenceRequired;
  }), 'both flow marks removed');
});
