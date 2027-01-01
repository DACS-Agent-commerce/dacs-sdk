import { twoSidedProfile } from './helpers/two-sided-order.mjs';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { canonicalize, contentHash, generateCanonicalJobId, sha256Hex } from '@kynesyslabs/dacs';

const kept = ['TP-2'];
// Match purchase-start-child.mjs: override the continuation list only in startup readers.
registerHooks({ resolve(name, context, next) {
  if (name !== '@kynesyslabs/dacs/wire' || !/\/(buyer-start|seller-start|seller-state-lock|durable-journal)\.mjs$/.test(context.parentURL)) return next(name, context);
  const source = `export * from '${next(name, context).url}'; export const TP1_PROFILE_REVISIONS = Object.freeze(${JSON.stringify(kept)});`;
  return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) };
} });
const { SELLER_STATE_LOCK_REFUSALS } = await import('../../dacs-seller/src/devnet-demo/seller-state-lock.mjs');
const { createSellerDurableState, SELLER_STATE_SIGNING_DOMAIN } = await import('../../dacs-seller/src/dacs/seller-durable-state.mjs');
const { checkSellerStart } = await import('../../dacs-seller/src/dacs/seller-start.mjs');
const { createSellerTransportStore, sellerStoreInternals } = await import('../../dacs-seller/src/dacs/seller-transport-auth.mjs');
const { seller } = await import('../../dacs-seller/test/helpers/protocol-fixture.mjs');
const { FIXTURE_PROFILE } = await import('../../dacs-seller/test/helpers/wire-authority-fixture.mjs');
const { finish } = await import('./helpers/purchase-start-delivery.mjs');
const { digest, directory, edit, refusal, state, transport } = await import('./helpers/purchase-start-files.mjs');
const bytes = job => Buffer.from('TEST-proposal-' + job);
const effectId = job => 'signature:' + sha256Hex(bytes(job));
const worker = name => fileURLToPath(new URL('./helpers/purchase-start-' + name + '.mjs', import.meta.url));

function profile(dir, revision) {
  const job = generateCanonicalJobId();
  mkdirSync(join(dir, 'transport'), { recursive: true, mode: 0o700 });
  const store = createSellerTransportStore({ path: transport(dir) });
  const { transaction, keepPurchaseProfileWithin } = sellerStoreInternals(store);
  try { transaction(() => keepPurchaseProfileWithin(job, { ...twoSidedProfile(FIXTURE_PROFILE), revision })); }
  finally { store.close(); }
  return job;
}

async function stop(dir, step, revision = 'TP-2', part = '', checkLocked = false) {
  const job = profile(dir, revision);
  const child = spawnSync(process.execPath, [worker('write'), dir, job, step, part, JSON.stringify(kept), 'two-sided'], { encoding: 'utf8' });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  if (checkLocked) {
    start(dir, kept, true);
    start(dir, [], false);
  }
  const durable = await createSellerDurableState({ dir: join(dir, 'seller'), integritySigner: { claim: seller.claim, sign: seller.signBytes },
    listingPin: { contentHash: contentHash({ test: 'listing' }) } });
  try {
    assert.deepEqual(durable.releaseStaleLocks().map(row => row.job), [job]);
    const saved = durable.loadSession(job);
    if (step === 'paid') assert.equal(saved.stage, 'native-payment-evidence-held');
    else if (step === 'delivered') assert.equal(saved.stage, step);
    else assert.equal(saved, null);
    const result = durable.signature(effectId(job));
    if (step === 'intent') assert.equal(result.disposition, 'indeterminate');
    else assert.equal(result.value, Buffer.from(seller.signBytes(bytes(job))).toString('base64url'));
  } finally { durable.close(); }
  return job;
}

function start(dir, revisions, allowed) {
  const before = digest(dir);
  const child = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--disable-warning=UNDICI-EHPA',
    worker('child'), 'profiles', dir, ...revisions], { encoding: 'utf8' });
  assert.deepEqual(digest(dir), before);
  assert.equal(child.stdout, '');
  assert.equal(child.stderr, allowed ? '' : refusal.message + '\n');
  assert.equal(child.status, allowed ? 0 : 1);
}

function changeOwner(dir, job, owner, authenticate = true) {
  edit(state(dir), db => {
    const id = effectId(job);
    const record = JSON.parse(db.prepare('SELECT value FROM seller_effects WHERE id=?').get(id).value);
    if (owner === undefined) delete record.payload.body.jobId;
    else record.payload.body.jobId = owner;
    if (authenticate) {
      const message = Buffer.from(SELLER_STATE_SIGNING_DOMAIN + canonicalize(record.payload));
      record.signature = Buffer.from(seller.signBytes(message)).toString('base64url');
    }
    db.prepare('UPDATE seller_effects SET value=? WHERE id=?').run(JSON.stringify(record), id);
  });
}

for (const step of ['intent', 'complete', 'bound', 'paid', 'delivered']) test('seller restarts by purchase profile after ' + step, async t => {
  const dir = directory(t);
  const job = await stop(dir, step, 'TP-2', '', true);
  start(dir, kept, true);
  start(dir, [], step === 'delivered');
  if (step === 'bound') {
    const saved = edit(state(dir), db => db.prepare('SELECT id, value FROM seller_settlements').get());
    assert.ok(saved);
    const tampered = JSON.parse(saved.value);
    tampered.signature = (tampered.signature[0] === 'A' ? 'B' : 'A') + tampered.signature.slice(1);
    edit(state(dir), db => db.prepare('UPDATE seller_settlements SET value=? WHERE id=?').run(JSON.stringify(tampered), saved.id));
    assert.throws(() => checkSellerStart(dir, kept), refusal);
    edit(state(dir), db => db.prepare('UPDATE seller_settlements SET value=? WHERE id=?').run(saved.value, saved.id));
    const durable = await createSellerDurableState({ twoSided: true, dir: join(dir, 'seller'), integritySigner: { claim: seller.claim, sign: seller.signBytes },
      listingPin: { contentHash: contentHash({ test: 'listing' }) } });
    try {
      const other = profile(dir, 'TP-2');
      await durable.withJob(job, () => finish(dir, durable, job, effectId(job), 'delivered'));
      await durable.withJob(other, () => assert.equal(durable.bindSettlement(saved.id, other, { phaseIndex: 1, jobId: other }), false));
    } finally { durable.close(); }
    assert.equal(edit(state(dir), db => db.prepare('SELECT count(*) AS n FROM seller_settlements').get().n), 1);
    start(dir, kept, true);
    return;
  }
  const row = edit(state(dir), db => db.prepare('SELECT value FROM seller_effects WHERE id=?').get(effectId(job)));
  const { body } = JSON.parse(row.value).payload;
  assert.equal(body.jobId, job);
  assert.equal(body.state, step === 'intent' ? 'intent' : 'complete');
  changeOwner(dir, job, undefined);
  if (step === 'delivered') checkSellerStart(dir, []);
  else assert.throws(() => checkSellerStart(dir, []), refusal);
  // Without a saved session nothing tells this record from the unnamed one that an old ordinary order leaves, which never stops a start.
  if (step === 'intent' || step === 'complete') assert.deepEqual(checkSellerStart(dir, kept), new Set());
  else assert.throws(() => checkSellerStart(dir, kept), refusal);
});

test('an ended ordinary order can leave an unnamed signature beside an open two-sided order', async t => {
  const dir = directory(t), ended = generateCanonicalJobId();
  const durable = await createSellerDurableState({ dir: join(dir, 'seller'), integritySigner: { claim: seller.claim, sign: seller.signBytes },
    listingPin: { contentHash: contentHash({ test: 'listing' }) } });
  try {
    await durable.withJob(ended, () => {
      durable.signOnce(effectId(ended), bytes(ended), seller.signBytes);
      finish(dir, durable, ended, effectId(ended), 'delivered');
    });
  } finally { durable.close(); }
  const row = edit(state(dir), db => db.prepare('SELECT value FROM seller_effects WHERE id=?').get(effectId(ended)));
  assert.equal(Object.hasOwn(JSON.parse(row.value).payload.body, 'jobId'), false);
  profile(dir, 'TP-2');
  assert.deepEqual(checkSellerStart(dir, kept), new Set());
});

for (const revision of ['TP-2', 'TP-1']) test('seller lock acquisition follows holder exit and profile for ' + revision, async t => {
  const dir = directory(t);
  const holder = spawn(process.execPath, [worker('child'), 'lock', dir, 'hold', revision], { stdio: ['ignore', 'pipe', 'pipe'] });
  const exit = once(holder, 'exit');
  const runLock = (mode, allowed) => {
    const before = digest(dir);
    const child = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--disable-warning=UNDICI-EHPA',
      worker('child'), 'lock', dir, mode], { encoding: 'utf8' });
    if (!allowed) {
      const after = digest(dir);
      if (mode === 'take') {
        // Takeover publishes a new lock before checking orders, then releases it on refusal.
        // The only new files are this process's empty lease and the takeover database.
        const leases = after.filter(([name]) => /^holders\/[0-9a-f-]{36}\.sqlite$/.test(name) && !before.some(([old]) => name === old));
        assert.equal(leases.length, 1);
        const empty = sha256Hex(Buffer.alloc(0));
        const expected = before.filter(([name]) => name !== 'seller-state.lock');
        expected.push([leases[0][0], empty], ['holders/takeover.sqlite', empty]);
        assert.deepEqual(after, expected.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
      } else assert.deepEqual(after, before);
    }
    const expected = mode === 'check' ? SELLER_STATE_LOCK_REFUSALS.held + '; lock file: ' + join(dir, 'seller-state.lock') : refusal.message;
    assert.equal(child.stderr, allowed ? '' : expected + '\n');
    assert.equal(child.status, allowed ? 0 : 1);
  };
  try {
    const ready = await Promise.race([once(holder.stdout, 'data').then(([b]) => String(b)), exit.then(() => 'exited')]);
    assert.equal(ready, 'locked');
    runLock('check', false);
  } finally { holder.kill('SIGKILL'); await exit; }
  runLock('take', revision === 'TP-2');
  if (revision === 'TP-2') assert.equal(edit(state(dir), db => db.prepare('SELECT count(*) AS n FROM seller_locks').get().n), 0);
});

for (const step of ['paid', 'delivered']) test('seller checks a retired purchase beside a kept payment at ' + step, async t => {
  const dir = directory(t);
  await stop(dir, 'paid');
  const retired = await stop(dir, step);
  edit(transport(dir), db => {
    const row = db.prepare('SELECT profile FROM kit_purchase_profiles WHERE job=?').get(retired);
    const updated = { ...JSON.parse(row.profile), revision: 'TP-1' };
    db.prepare('UPDATE kit_purchase_profiles SET profile=? WHERE job=?').run(JSON.stringify(updated), retired);
  });
  start(dir, kept, step === 'delivered');
});

for (const part of ['handoff', 'anchor', 'commitment', 'payment', 'delivery']) test('seller matches the retained ' + part + ' signature on delivery', async t => {
  const dir = directory(t);
  await stop(dir, 'delivered', 'TP-2', part);
  const count = edit(state(dir), db => db.prepare('SELECT count(*) AS n FROM seller_effects').get().n);
  assert.equal(count, 2);
  start(dir, [], true);
});

test('seller verifies the job inside the signature record', async t => {
  const dir = directory(t);
  const job = await stop(dir, 'complete'), other = profile(dir, 'TP-2');
  changeOwner(dir, job, other, false);
  // The record's own signature does not cover the changed name. The order it names is set aside; the seller's other orders go on.
  assert.deepEqual(checkSellerStart(dir, kept), new Set([other]));
  assert.throws(() => checkSellerStart(dir, []), refusal);
});

test('seller requires the effect and the session to name the same job', async t => {
  const dir = directory(t);
  const job = await stop(dir, 'delivered');
  changeOwner(dir, job, profile(dir, 'TP-2'));
  start(dir, kept, false);
  start(dir, [], false);
});
