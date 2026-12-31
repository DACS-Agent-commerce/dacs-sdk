// The ordinary host leaves these records to their own readers, including after retirement.
// The start check itself must leave every copy unchanged. Test the directed payment separately.
import '../../dacs-seller/test/helpers/kit-guard-fixture.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { canonicalize, contentHash, generateCanonicalJobId, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS, wireOperationId } from '@kynesyslabs/dacs/wire';
import { buyer, seller } from '../../dacs-seller/test/helpers/protocol-fixture.mjs';
import { createTwoSidedStore, startTwoSidedOrder } from '../../dacs-seller/test/helpers/two-sided-order.mjs';
import { FIXTURE_PROFILE } from '../../dacs-seller/test/helpers/wire-authority-fixture.mjs';
import { finish } from './helpers/purchase-start-delivery.mjs';
import { twoSidedProfile } from './helpers/two-sided-order.mjs';
import { createSellerDurableState, SELLER_STATE_SIGNING_DOMAIN } from '../../dacs-seller/src/dacs/seller-durable-state.mjs';
import { requestIdentity } from '../../dacs-seller/src/dacs/seller-transport-body.mjs';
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
  assert.equal(count(purchase.w.dataDirectory, 'kit_purchase_profiles', 'job', purchase.job), paid ? 1 : 0);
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
  const starts = (change, label) => {
    const dir = copy(change), before = digest(dir);
    try { assert.deepEqual(checkSellerStart(dir), new Set(), label); }
    finally { assert.deepEqual(digest(dir), before, label); }
  };
  return { copy, starts };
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

test('an ordinary delivered purchase leaves damaged retirement records to the seller readers', { timeout: 300_000 }, async t => {
  const { w, p, tx, job } = await retiredPurchase(t, { paid: true, ended: 'finalised' });
  await w.restart();
  const again = await p.claim(tx);
  assert.deepEqual([again.status, again.delivery?.status], ['payment-evidenced', 'delivered'], JSON.stringify(again));
  await w.restart();
  await w.host().close();
  const { copy, starts } = checks(t, w);
  starts();

  // This host fixture has no CLI configuration. Phase 0 reads it before taking a lock.
  const open = copy(inTransport('DELETE FROM kit_terminal_closures WHERE jobId = ?', job)), before = digest(open);
  const child = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--disable-warning=UNDICI-EHPA', worker, 'seller', open], { encoding: 'utf8' });
  assert.deepEqual([child.stdout, child.stderr], ['', '{"code":"seller_data_directory_unavailable","reason":"ENOENT"}\n']);
  assert.ok(child.status > 0);
  assert.deepEqual(digest(open), before);

  // Neither the retirement row nor its absence makes this a two-sided order.
  starts(inTransport('DELETE FROM kit_slot_retirements WHERE job = ?', job), 'not retired');
  starts(inTransport('UPDATE kit_slot_retirements SET job_retired = 0 WHERE job = ?', job), 'only its context is retired');

  starts(inTransport('DELETE FROM kit_terminal_closures WHERE jobId = ?', job), 'no closure');
  starts(inTransport("UPDATE kit_terminal_closures SET state = 'aborted-by-other' WHERE jobId = ?", job), 'another closure');
  starts(inState('DELETE FROM seller_jobs WHERE job = ?', job), 'a payment row and no delivery');
  starts(inState('DELETE FROM seller_settlements WHERE job = ?', job), 'no settlement');
  starts(inState("UPDATE seller_jobs SET value = replace(value, 'delivered', 'delivery') WHERE job = ?", job), 'an unreadable session');
  starts(inState("UPDATE seller_settlements SET value = '{}' WHERE job = ?", job), 'an unreadable settlement');
  starts(dir => rmSync(state(dir)), 'no seller state');
  starts(dir => { for (const { path } of paymentAnswerFiles(dir)) if (path.endsWith('.done')) rmSync(path); }, 'no saved answer');

  starts(resigned(w, 'seller_jobs', job, body => { body.session.stage = 'delivery-ready'; }), 'the session says less than the answer');
  starts(resigned(w, 'seller_jobs', job, body => { delete body.session.deliveryReady; }), 'the session has no delivery');
  starts(resigned(w, 'seller_settlements', job, body => { body.contested = true; }), 'the settlement is contested');
  starts(dir => {
    const files = paymentAnswerFiles(dir);
    assert.equal(files.length, 2);
    for (const { path, record, answer } of files) {
      answer.delivery.contentHash = '0'.repeat(64);
      record.outcome.textBytes = Buffer.from(JSON.stringify(answer)).toString('base64url');
      writeFileSync(path, JSON.stringify(record));
    }
  }, 'the answer names another delivery');
});

test('an ordinary unpaid retirement and a conflicting payment row do not stop the seller start', { timeout: 300_000 }, async t => {
  const { w, job } = await retiredPurchase(t, { paid: false, ended: 'aborted-by-self' });
  await w.restart();
  await w.host().close();
  const { starts } = checks(t, w);
  starts();
  starts(inTransport('DELETE FROM kit_slot_retirements WHERE job = ?', job), 'not retired');
  starts(inTransport('DELETE FROM kit_terminal_closures WHERE jobId = ?', job), 'no closure');
  const paid = inTransport('INSERT INTO kit_payment_transactions(jobId, tx, operationId) VALUES (?, ?, ?)', job, '1'.repeat(64), 'TEST-operation');
  starts(paid, 'a payment row and no delivery');
  starts(dir => { paid(dir); inTransport("UPDATE kit_terminal_closures SET state = 'finalised' WHERE jobId = ?", job)(dir); }, 'only the closure says finalised');
  starts(resigned(w, 'seller_jobs', job, body => { body.session.commitCreatedAt = 1; }), 'the session has commitment work');
});

// Use the release's SDK, host, wallet fixture, journals and retirement code. Only
// third-party dependencies come from this checkout.
async function releaseHost(t) {
  const revision = '9c5c3cb057cf08e1ab9f1cb00e9786723bd82987';
  const repo = fileURLToPath(new URL('../../../', import.meta.url));
  const parent = directory(t), cwd = join(parent, 'release'), archive = join(parent, 'release.tar');
  mkdirSync(cwd);
  execFileSync('git', ['archive', '--output', archive, revision, '--', '.', ':(exclude)**/*.test.*', ':(exclude)docs', ':(exclude)examples'], { cwd: repo });
  execFileSync('tar', ['-xf', archive], { cwd });
  symlinkSync(join(repo, 'node_modules'), join(parent, 'node_modules'), 'junction');
  const scope = join(cwd, 'node_modules/@kynesyslabs');
  mkdirSync(scope, { recursive: true });
  symlinkSync(cwd, join(scope, 'dacs'), 'junction');
  for (const name of ['dacs-client', 'dacs-seller', 'dacs-node']) symlinkSync(join(cwd, 'packages', name), join(scope, name), 'junction');
  // Each wallet loader must see its own first import of demosdk. Sharing the checkout's
  // cached modules makes the release refuse node_wallet_sdk_preloaded on the first CREATE.
  cpSync(join(repo, 'node_modules/@kynesyslabs/demosdk'), join(scope, 'demosdk'), { recursive: true });
  // The released seller imports @kynesyslabs/dacs-node/secrets from the archived host build.
  for (const project of ['tsconfig.build.json', 'packages/dacs-node/tsconfig.build.json']) {
    execFileSync(process.execPath, [join(repo, 'node_modules/typescript/bin/tsc'), '-p', project, '--sourceMap', 'false', '--declarationMap', 'false'], { cwd });
  }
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
    const { starts, copy } = checks(t, w), dir = copy();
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
    starts(changed(r => { r.observedAt++; }), 'time disagrees with its proof');
    starts(changed(r => { r.transactionRef.value = 'b'.repeat(64); }), 'another transaction');
    starts(changed(r => { r.blockRef.id = 'c'.repeat(64); }), 'another block');
    starts(changed(r => {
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
    const { starts } = checks(t, w);
    starts();
    starts(inTransport('DELETE FROM peer_jobs WHERE job=?', job), 'missing peer');
    starts(inTransport('UPDATE peer_jobs SET context=? WHERE job=?', '{}', job), 'different peer identity');
    starts(inTransport('DELETE FROM kit_payment_transactions WHERE jobId=?', job), 'missing payment');
    starts(changePaymentAnswer(a => { delete a.delivery.anchorReceipt; }), 'missing Deliverable receipt');
    if (closed) starts(inTransport('UPDATE kit_terminal_closures SET state=? WHERE jobId=?', 'aborted-by-self', job), 'conflicting closure');
  });

  await t.test('published with every receipt, including at transport open without a payment reader', async t => {
    const { w, job, beforeDelivery } = await retireWith(t, world, { paid: true, ended: 'finalised' });
    await w.host().close();
    const { starts, copy } = checks(t, w);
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
    starts(change(s => { delete s.nativeEvidenceWork.nativeReceipt; }), 'missing payment receipt');
    starts(change(s => { delete payment(s).anchorReceipt; }), 'missing phase receipt');
    starts(change(s => { payment(s).anchorReceipt.writer = 'another'; }), 'different phase receipt');
    starts(change(s => { delete s.deliveryReady.anchorReceipt; }), 'missing Deliverable receipt');
    starts(change(s => { delete s.deliveryEvidenceWork.receipt; }), 'missing publication receipt');
    starts(change(s => { s.deliveryEvidenceWork.receipt.evidence.value = 'unreadable'; }), 'corrupt publication proof');
    starts(change(s => { delete s.deliveryEvidenceWork; s.stage = 'delivery-ready'; }), 'discarded publication');
    const paid = JSON.parse(beforeDelivery.value).payload.body.session;
    assert.ok(paid.nativeEvidenceWork.nativeReceipt);
    assert.equal(paid.deliveryReady, undefined);
    starts(inState('UPDATE seller_jobs SET revision=?, value=? WHERE job=?', beforeDelivery.revision, beforeDelivery.value, job), 'paid without delivery');
    starts(change(s => { s.nativeEvidenceWork.deliveryFirst = false; }), 'only one flow mark');
    starts(change(s => { s.nativeEvidenceWork.deliveryEvidenceRequired = null; }), 'null is not absence');
    starts(change(s => { delete s.nativeEvidenceWork.deliveryEvidenceRecord; }), 'wrong release marker');
    starts(change(s => { s.nativeEvidenceWork.publicSignedProjectionJson = '{'; }), 'unreadable projection');
    starts(inTransport('DELETE FROM kit_payment_transactions WHERE jobId=?', job), 'missing payment');
    starts(inTransport('DELETE FROM kit_purchase_profiles WHERE job=?', job), 'missing release profile');
    starts(inTransport('UPDATE kit_payment_transactions SET operationId=? WHERE jobId=?', 'different', job), 'other operation');
    starts(inTransport('DELETE FROM kit_terminal_closures WHERE jobId=?', job), 'no final closure');
    starts(inTransport('DELETE FROM kit_slot_retirements WHERE job=?', job), 'neither peer nor retirement');
    starts(inState('DELETE FROM seller_settlements WHERE job=?', job), 'missing settlement');
    starts(resigned(w, 'seller_settlements', job, s => { s.claims[0].phaseIndex++; }), 'another phase');
    starts(inState('DELETE FROM seller_effects WHERE id=?', 'signature:' + session.deliveryEvidenceSigning.bytesHash), 'missing signed effect');
    starts(changePaymentAnswer(answer => { delete answer.delivery.evidenceReceipt; }), 'no publication answer');
    starts(changePaymentAnswer(answer => { delete answer.anchorReceipt; }), 'no payment answer receipt');
    starts(dir => rmSync(join(dir, 'seller/sdk-receipts/seller-receipts.json')), 'no permit store');
  });

  await t.test('an explicit deferral is the only finish without publication', async t => {
    const { w, job } = await retireWith(t, deferred, { paid: true, ended: 'finalised', deferred: true });
    await w.host().close();
    const { starts } = checks(t, w);
    starts();
    starts(changePaymentAnswer(answer => { delete answer.delivery.evidencePublication; }), 'missing decision');
    starts(changePaymentAnswer(answer => { answer.delivery.evidencePublication = 'held-readback-only'; }), 'held');
    starts(resigned(w, 'seller_jobs', job, ({ session }) => { session.deliveryEvidenceWork = {}; }), 'unfinished publication');
  });

  await t.test('ordinary unpaid purchase with and without its closure', async t => {
    const { w, job } = await retireWith(t, world, { paid: false, ended: 'aborted-by-self' });
    await w.host().close();
    const { starts } = checks(t, w);
    starts();
    starts(inTransport('DELETE FROM kit_terminal_closures WHERE jobId=?', job), 'no closure');
  });
});

test('an ordinary payment with a retained peer starts without flow marks', { timeout: 300_000 }, async t => {
  const w = await nativePaymentWorld(t, { contextSessionState: () => null }), p = await w.purchase();
  const answer = await p.claim(p.pay());
  assert.deepEqual([answer.status, answer.delivery?.status], ['payment-evidenced', 'delivered']);
  await w.host().close();
  assert.equal(count(w.dataDirectory, 'peer_jobs', 'job', p.jobId), 1);
  const { starts } = checks(t, w);
  starts();
  starts(resigned(w, 'seller_jobs', p.jobId, ({ session }) => {
    const work = session.nativeEvidenceWork;
    assert.deepEqual([typeof work.deliveryFirst, typeof work.deliveryEvidenceRequired], ['boolean', 'boolean']);
    delete work.deliveryFirst;
    delete work.deliveryEvidenceRequired;
  }), 'current work with both marks removed');
});

test('an ordinary retired payment starts without flow marks', { timeout: 300_000 }, async t => {
  const { w, job } = await retireWith(t, nativePaymentWorld, { paid: true, ended: 'finalised' });
  await w.host().close();
  const { starts } = checks(t, w);
  starts();
  starts(resigned(w, 'seller_jobs', job, ({ session }) => {
    assert.equal(typeof session.nativeEvidenceWork.deliveryFirst, 'boolean');
    assert.equal(typeof session.nativeEvidenceWork.deliveryEvidenceRequired, 'boolean');
    delete session.nativeEvidenceWork.deliveryFirst;
    delete session.nativeEvidenceWork.deliveryEvidenceRequired;
  }), 'both flow marks removed');
});

// Use a signed opening and the settled Vet admission before signing the payment. Check a
// retained peer and a retired order independently of the ordinary host's wire revision.
for (const retired of [false, true]) test('missing flow marks stop a two-sided payment ' + (retired ? 'after retirement' : 'with a retained peer'), async t => {
  const dir = directory(t), job = generateCanonicalJobId(), profile = twoSidedProfile(FIXTURE_PROFILE);
  const listingPin = { contentHash: contentHash({ test: 'listing' }) };
  const order = { jobId: job, buyer: buyer.claim, seller: seller.claim, listingPin, profile };
  mkdirSync(join(dir, 'transport'), { mode: 0o700 });
  const store = createTwoSidedStore({ path: transport(dir) });
  try { startTwoSidedOrder(store, order, Date.now()); } finally { store.close(); }
  const durable = await createSellerDurableState({ dir: join(dir, 'seller'), listingPin, signaturesNameJob: true,
    integritySigner: { claim: seller.claim, sign: seller.signBytes } });
  let agreementHash;
  try {
    await durable.withJob(job, () => {
      const bytes = Buffer.from('TEST-proposal-' + job), key = 'signature:' + sha256Hex(bytes);
      durable.signOnce(key, bytes, seller.signBytes);
      agreementHash = finish(dir, durable, job, key, 'delivered', undefined, { recordPayment: true }).authorization.agreementHash;
    });
  } finally { durable.close(); }
  edit(transport(dir), db => {
    if (retired) {
      db.prepare('INSERT INTO kit_slot_retirements (job, job_retired) VALUES (?, 1)').run(job);
      db.prepare('INSERT INTO kit_terminal_closures VALUES (?, ?, ?, ?)').run(job, 'finalised', 0, 'cleanup');
    } else db.prepare('INSERT INTO peer_jobs VALUES (?, ?)').run(job, canonicalize(requestIdentity({ ...order, agreementHash })));
  });
  const read = () => checkSellerStart(dir, [profile.revision]);
  assert.deepEqual(read(), new Set());
  resigned({ sellerKey: { sign: seller.signBytes } }, 'seller_jobs', job, ({ session }) => {
    const work = session.nativeEvidenceWork;
    assert.deepEqual([typeof work.deliveryFirst, typeof work.deliveryEvidenceRequired], ['boolean', 'boolean']);
    delete work.deliveryFirst;
    delete work.deliveryEvidenceRequired;
  })(dir);
  const before = digest(dir), expected = named(job);
  assert.ok(!expected.message.includes(job), 'the name is shortened');
  assert.throws(read, expected);
  assert.deepEqual(digest(dir), before);
});

// Real two-sided order with a signed opening, settled Vet admission, and optional paid/delivered/deferred/retired records.
async function twoSidedOrder(t, { paid = true, retired = true, deferred = false } = {}) {
  const dir = directory(t), job = generateCanonicalJobId(), profile = twoSidedProfile(FIXTURE_PROFILE);
  const listingPin = { contentHash: contentHash({ test: 'listing' }) };
  const order = { jobId: job, buyer: buyer.claim, seller: seller.claim, listingPin, profile };
  mkdirSync(join(dir, 'transport'), { mode: 0o700 });
  const store = createTwoSidedStore({ path: transport(dir) });
  try { startTwoSidedOrder(store, order, Date.now()); } finally { store.close(); }
  const durable = await createSellerDurableState({ dir: join(dir, 'seller'), listingPin, signaturesNameJob: true,
    integritySigner: { claim: seller.claim, sign: seller.signBytes } });
  let agreementHash, beforeDelivery, deliverySigningKey;
  try {
    await durable.withJob(job, () => {
      const bytes = Buffer.from('TEST-proposal-' + job), key = 'signature:' + sha256Hex(bytes);
      durable.signOnce(key, bytes, seller.signBytes);
      if (paid) {
        const claim = finish(dir, durable, job, key, deferred ? 'finish' : 'delivered', deferred ? undefined : 'delivery', { recordPayment: true });
        agreementHash = claim.authorization.agreementHash;
        deliverySigningKey = deferred ? key : 'signature:' + sha256Hex(Buffer.from(['delivery', job].join('-')));
      } else {
        const sellerContribution = { signature: { algorithm: 'ed25519', signer: seller.claim, value: durable.signature(key).value } };
        const agreement = { jobId: job, sellerContribution };
        agreementHash = contentHash(agreement);
        durable.saveSession({ jobId: job, stage: 'proposed', buyerBundle: { presentedBy: buyer.claim }, agreement, sellerContribution });
      }
    });
  } finally { durable.close(); }
  const twoSidedResigned = (table, targetJob, change) => resigned({ sellerKey: { sign: seller.signBytes } }, table, targetJob, change);
  if (paid) {
    const row = edit(state(dir), db => db.prepare('SELECT revision, value FROM seller_jobs WHERE job = ?').get(job));
    const held = JSON.parse(row.value);
    delete held.payload.body.session.deliveryReady;
    delete held.payload.body.session.deliveryEvidenceWork;
    held.payload.body.session.stage = 'native-payment-evidence-held';
    held.signature = Buffer.from(seller.signBytes(Buffer.from(SELLER_STATE_SIGNING_DOMAIN + canonicalize(held.payload)))).toString('base64url');
    beforeDelivery = { revision: row.revision, value: JSON.stringify(held) };
    let txHash;
    twoSidedResigned('seller_jobs', job, ({ session }) => {
      txHash = session.nativeEvidenceWork.txHash;
      session.deliveryEvidenceSigning = { bytesHash: deliverySigningKey.slice('signature:'.length) };
      if (session.deliveryEvidenceWork?.receipt) {
        session.deliveryEvidenceWork.receipt.evidence = { value: Buffer.from(canonicalize({ chainIdentity: profile.chainIdentity })).toString('base64url') };
      }
    })(dir);
    const opId = wireOperationId({ seller: seller.claim, jobId: job, path: DACS_SELLER_HTTP_PATHS.payments });
    edit(transport(dir), db => {
      db.prepare('INSERT INTO kit_payment_transactions (tx, jobId, operationId) VALUES (?, ?, ?)').run(txHash, job, opId);
    });
    changePaymentAnswer(answer => {
      answer.delivery.evidencePublication = deferred ? 'deferred-to-explicit-sdk-finaliser' : 'native-read-back';
    })(dir);
  }
  edit(transport(dir), db => {
    if (retired) {
      db.prepare('INSERT INTO kit_slot_retirements (job, job_retired) VALUES (?, 1)').run(job);
      db.prepare('INSERT INTO kit_terminal_closures VALUES (?, ?, ?, ?)').run(job, paid ? 'finalised' : 'aborted-by-self', 0, 'cleanup');
    } else {
      db.prepare('INSERT INTO peer_jobs VALUES (?, ?)').run(job, canonicalize(requestIdentity({ ...order, agreementHash })));
    }
  });
  const check = (kept, change, label, expected) => {
    const target = directory(t);
    cpSync(dir, target, { recursive: true });
    change?.(target);
    const before = digest(target);
    try {
      if (expected === undefined) assert.deepEqual(checkSellerStart(target, kept), new Set(), label);
      else assert.throws(() => checkSellerStart(target, kept), expected, label);
    } finally { assert.deepEqual(digest(target), before, label); }
  };
  return { dir, job, profile, beforeDelivery, resigned: twoSidedResigned,
    starts: (kept, change, label) => check(kept, change, label, undefined),
    refuses: (expected, change, label, kept = [profile.revision]) => check(kept, change, label, expected) };
}

test('a retired, delivered two-sided order refuses damaged records with its name', { timeout: 300_000 }, async t => {
  const order = await twoSidedOrder(t, { paid: true, retired: true });
  const { job, profile, beforeDelivery, starts, refuses } = order, expected = named(job);
  assert.ok(!expected.message.includes(job), 'the name is shortened');
  starts([profile.revision]);
  const change = fn => order.resigned('seller_jobs', job, ({ session }) => fn(session));

  // Damages restored from the delivered retirement table.
  refuses(expected, inTransport('DELETE FROM kit_terminal_closures WHERE jobId = ?', job), 'no closure');
  refuses(expected, inTransport("UPDATE kit_terminal_closures SET state = 'aborted-by-other' WHERE jobId = ?", job), 'another closure');
  refuses(expected, inState('DELETE FROM seller_jobs WHERE job = ?', job), 'a payment row and no delivery');
  refuses(expected, inState('DELETE FROM seller_settlements WHERE job = ?', job), 'no settlement');
  refuses(expected, inState("UPDATE seller_jobs SET value = replace(value, 'delivered', 'delivery') WHERE job = ?", job), 'an unreadable session');
  refuses(expected, inState("UPDATE seller_settlements SET value = '{}' WHERE job = ?", job), 'an unreadable settlement');
  refuses(expected, dir => rmSync(state(dir)), 'no seller state');
  refuses(expected, dir => { for (const { path } of paymentAnswerFiles(dir)) if (path.endsWith('.done')) rmSync(path); }, 'no saved answer');
  refuses(expected, order.resigned('seller_jobs', job, body => { body.session.stage = 'delivery-ready'; }), 'the session says less than the answer');
  refuses(expected, order.resigned('seller_jobs', job, body => { delete body.session.deliveryReady; }), 'the session has no delivery');
  refuses(expected, order.resigned('seller_settlements', job, body => { body.contested = true; }), 'the settlement is contested');
  refuses(expected, changePaymentAnswer(answer => { answer.delivery.contentHash = '0'.repeat(64); }), 'the answer names another delivery');

  // Damages restored from the published receipt table (no closure and missing settlement covered above).
  refuses(expected, change(s => { delete s.nativeEvidenceWork.nativeReceipt; }), 'missing payment receipt');
  refuses(expected, change(s => { delete s.deliveryReady.anchorReceipt; }), 'missing Deliverable receipt');
  refuses(expected, change(s => { delete s.deliveryEvidenceWork.receipt; }), 'missing publication receipt');
  refuses(expected, change(s => { delete s.deliveryEvidenceWork; s.stage = 'delivery-ready'; }), 'discarded publication');
  refuses(expected, inState('UPDATE seller_jobs SET revision=?, value=? WHERE job=?', beforeDelivery.revision, beforeDelivery.value, job), 'paid without delivery');
  refuses(expected, change(s => { delete s.nativeEvidenceWork.deliveryEvidenceRequired; }), 'only one flow mark');
  refuses(expected, change(s => { s.nativeEvidenceWork.deliveryEvidenceRequired = null; }), 'null is not absence');
  refuses(expected, change(s => { delete s.nativeEvidenceWork.deliveryEvidenceRecord; }), 'wrong release marker');
  refuses(expected, dir => rmSync(join(dir, 'seller/sdk-receipts/seller-receipts.json')), 'no permit store');
});

test('a retired, unpaid two-sided order refuses missing retirement, missing closure, payment rows and commitment work', { timeout: 300_000 }, async t => {
  const order = await twoSidedOrder(t, { paid: false, retired: true });
  const { job, profile, starts, refuses } = order, expected = named(job);
  starts([profile.revision]);
  // Check upgrade (empty kept list excludes the two-sided revision) so an unretired unpaid order cannot slip through as current.
  refuses(refusal, inTransport('DELETE FROM kit_slot_retirements WHERE job = ?', job), 'not retired', []);
  refuses(expected, inTransport('DELETE FROM kit_terminal_closures WHERE jobId = ?', job), 'no closure');
  const paid = inTransport('INSERT INTO kit_payment_transactions(jobId, tx, operationId) VALUES (?, ?, ?)', job, '1'.repeat(64), 'TEST-operation');
  refuses(expected, paid, 'a payment row and no delivery');
  refuses(expected, dir => { paid(dir); inTransport("UPDATE kit_terminal_closures SET state = 'finalised' WHERE jobId = ?", job)(dir); }, 'only the closure says finalised');
  refuses(expected, order.resigned('seller_jobs', job, body => { body.session.commitCreatedAt = 1; }), 'the session has commitment work');
});

test('a retired, deferred two-sided order refuses held or unfinished publication', { timeout: 300_000 }, async t => {
  const order = await twoSidedOrder(t, { paid: true, retired: true, deferred: true });
  const { job, profile, starts, refuses } = order, expected = named(job);
  starts([profile.revision]);
  refuses(expected, changePaymentAnswer(answer => { answer.delivery.evidencePublication = 'held-readback-only'; }), 'held');
  refuses(expected, order.resigned('seller_jobs', job, ({ session }) => { session.deliveryEvidenceWork = {}; }), 'unfinished publication');
});
