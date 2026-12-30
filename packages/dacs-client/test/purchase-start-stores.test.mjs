import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { closeSync, cpSync, mkdirSync, openSync, rmSync, copyFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { contentHash, generateCanonicalJobId, sha256Hex } from '@kynesyslabs/dacs';
import { PHASE1_MODULE_VERSIONS, PHASE1_PROFILE_REVISION } from '@kynesyslabs/dacs/ingress/v1';
import { TP1_PROFILE_REVISIONS, TP1_PROFILE_REVISION } from '@kynesyslabs/dacs/wire';
import { assertBuyerStoreReady, openDurableWalletJournal } from '../src/wallet/durable-journal.mjs';
import { checkSellerStart } from '../../dacs-seller/src/dacs/seller-start.mjs';
import { createSellerTransportStore, sellerStoreInternals } from '../../dacs-seller/src/dacs/seller-transport-auth.mjs';
import { createSellerDurableState } from '../../dacs-seller/src/dacs/seller-durable-state.mjs';
import { createPaymentEvidenceWalletJournal } from '../../dacs-seller/src/dacs/payment-evidence-wallet-journal.mjs';
import { openPartyVetStore } from '../../dacs-seller/src/devnet-demo/party-vet-store.mjs';
import { seller, buyer } from '../../dacs-seller/test/helpers/protocol-fixture.mjs';
import { PUBLIC_PROFILE } from '../../dacs-seller/test/helpers/wire-authority-fixture.mjs';
import { saveBuyer as writeBuyer } from './helpers/purchase-start-buyer.mjs';
import { inspectLaterBuyer } from './helpers/later-buyer-start.mjs';
import { finish } from './helpers/purchase-start-delivery.mjs';
import { paths, directory, edit, state, transport, inspect, concurrent, restart, refusal } from './helpers/purchase-start-files.mjs';

const retainedProfile = { ...PUBLIC_PROFILE, revision: PHASE1_PROFILE_REVISION, modules: PHASE1_MODULE_VERSIONS, recordWrites: 'before-agreement/v1' };
const kept = [PHASE1_PROFILE_REVISION];
const saveBuyer = (root, stages) => writeBuyer(root, stages, PUBLIC_PROFILE);

// Each mixed store writes its sole unresolved purchase last. A damaged terms hash removes the seller reference.
function openRefusal(side, dir, fault) {
  if (side === 'seller') return refusal;
  const { id } = edit(paths(dir)[0], db => db.prepare('SELECT id FROM operations ORDER BY rowid DESC LIMIT 1').get());
  const label = fault === 'record' ? 'An unreadable purchase record'
    : 'Open purchase ' + id + (fault === 'version' ? '' : ' (' + seller.claim + ')');
  return { code: 'previous_purchase_open', message: label + ' must be finished or ended with the previous version first. Nothing was changed.' };
}

function openSeller(root) {
  return createSellerDurableState({ dir: join(root, 'seller'), integritySigner: { claim: seller.claim, sign: seller.signBytes },
    listingPin: { contentHash: contentHash({ test: 'listing' }) } });
}

/** @param {import('@kynesyslabs/dacs/wire').Tp1WireProfile} [profile] */
async function saveSeller(root, stages, profile = PUBLIC_PROFILE) {
  mkdirSync(join(root, 'transport'), { mode: 0o700 });
  const store = createSellerTransportStore({ path: transport(root) });
  const durable = await openSeller(root);
  try {
    const { transaction, keepPurchaseProfileWithin } = sellerStoreInternals(store);
    for (const stage of stages) {
      const jobId = generateCanonicalJobId();
      transaction(() => keepPurchaseProfileWithin(jobId, profile));
      if (stage === 'unpaid') continue;
      await durable.withJob(jobId, () => {
        const session = { jobId, stage: 'proposed', buyerBundle: { presentedBy: buyer.claim }, commitCreatedAt: Date.now() };
        if (stage === 'paid') {
          const bytes = Buffer.from('TEST-proposal-' + jobId), key = 'signature:' + sha256Hex(bytes);
          durable.signOnce(key, bytes, seller.signBytes);
          return finish(root, durable, jobId, key, 'paid');
        }
        durable.saveSession(session);
      });
    }
  } finally { durable.close(); store.close(); }
}

async function stopAfter(dir, job, step) {
  const worker = fileURLToPath(new URL('./helpers/purchase-start-write.mjs', import.meta.url));
  // Both writers need the same continuation list. An inspection without that revision must still refuse.
  const run = (action, part) => spawnSync(process.execPath, [worker, dir, job, action, part, JSON.stringify(kept)], { encoding: 'utf8' });
  const child = run(step, '');
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  const recovered = run('recover', step);
  assert.equal(recovered.status, 0, recovered.stderr);
}

for (const step of ['intent', 'complete']) test('seller holds a signature across restart after ' + step, async t => {
  const dir = directory(t);
  await saveSeller(dir, ['unpaid'], retainedProfile);
  const job = edit(transport(dir), db => db.prepare('SELECT job FROM kit_purchase_profiles').get().job);
  inspect('seller', dir);
  await stopAfter(dir, job, step);
  const effect = edit(state(dir), db => db.prepare('SELECT value FROM seller_effects').get());
  assert.equal(JSON.parse(effect.value).payload.body.state, step);
  checkSellerStart(dir, kept);
  assert.throws(() => checkSellerStart(dir), refusal);
  assert.throws(() => inspect('seller', dir), refusal);
  restart('seller', dir);
  if (step === 'complete') {
    await stopAfter(dir, job, 'finish');
    inspect('seller', dir);
    const other = generateCanonicalJobId();
    const store = createSellerTransportStore({ path: transport(dir) });
    const { transaction, keepPurchaseProfileWithin } = sellerStoreInternals(store);
    try { transaction(() => keepPurchaseProfileWithin(other, retainedProfile)); } finally { store.close(); }
    await stopAfter(dir, other, 'complete');
    assert.throws(() => inspect('seller', dir), refusal);
  }
});

for (const step of ['reserve', 'anchor']) test('seller holds a proposal across restart after ' + step, async t => {
  const dir = directory(t);
  await saveSeller(dir, ['unpaid'], retainedProfile);
  const job = edit(transport(dir), db => db.prepare('SELECT job FROM kit_purchase_profiles').get().job);
  await stopAfter(dir, job, 'proposal');
  inspect('seller', dir);
  await stopAfter(dir, job, step);
  checkSellerStart(dir, kept);
  assert.throws(() => checkSellerStart(dir), refusal);
  assert.throws(() => checkSellerStart(dir, ['TP-2']), refusal);
  assert.throws(() => inspect('seller', dir), refusal);
  if (step === 'reserve') {
    await stopAfter(dir, job, 'release');
    inspect('seller', dir);
    edit(state(dir), db => db.exec("UPDATE seller_effects SET value='?'"));
    assert.throws(() => inspect('seller', dir), refusal);
  }
});

const offline = () => assert.fail('unexpected wallet operation');
const sellerJournals = {
  'node2-transport': openDurableWalletJournal,
  'seller-artifacts': openDurableWalletJournal,
  'seller-party-vet': openPartyVetStore,
  'seller-payment-evidence': ({ path }) => createPaymentEvidenceWalletJournal({ path, signCreate: offline,
    broadcast: offline, readAccountNonce: offline, readTransactionState: offline }),
};
for (const [name, open] of Object.entries(sellerJournals)) test('seller checks tables before opening ' + name, t => {
  const dir = directory(t), path = join(dir, name + '.sqlite');
  open({ path, mode: 'create' }).close();
  inspect('seller', dir);
  edit(path, db => db.exec('CREATE TABLE other_work (job TEXT)'));
  assert.throws(() => inspect('seller', dir), refusal);
});

for (const side of ['buyer', 'seller']) {
  const stores = new Map(), cleanups = [];
  after(() => { for (const close of cleanups) close(); });
  const save = async (...stages) => {
    const name = stages.join('/');
    if (!stores.has(name)) {
      const dir = directory({ after: close => cleanups.push(close) });
      await (side === 'buyer' ? saveBuyer : saveSeller)(dir, stages);
      stores.set(name, dir);
    }
    return stores.get(name);
  };
  test(side + ' continues an explicitly kept profile with an open purchase', async t => {
    const dir = directory(t);
    await (side === 'buyer' ? writeBuyer : saveSeller)(dir, ['unpaid', 'uncertain'], retainedProfile);
    inspect(side, dir, Date.now, kept);
    assert.throws(() => inspect(side, dir), openRefusal(side, dir));
  });
  test(side + ' holds an open TP-1 purchase on the public build', async () => {
    const dir = await save('unpaid', 'uncertain');
    assert.equal(TP1_PROFILE_REVISION, 'TP-1');
    assert.deepEqual(TP1_PROFILE_REVISIONS, ['TP-1']);
    const expected = openRefusal(side, dir);
    assert.throws(() => inspect(side, dir, Date.now, [...TP1_PROFILE_REVISIONS]), expected);
    if (side === 'buyer') await assert.rejects(assertBuyerStoreReady(...paths(dir)), expected);
    else assert.throws(() => checkSellerStart(dir), refusal);
  });
  test(side + ' admits an absent store and a proven unpaid purchase', async t => {
    inspect(side, directory(t));
    inspect(side, await save('unpaid'));
  });
  for (const stage of ['paid', 'uncertain']) test(side + ' holds an open purchase next to an unpaid one when payment is ' + stage, async () => {
    const dir = await save('unpaid', stage);
    assert.throws(() => inspect(side, dir), openRefusal(side, dir));
  });
  test(side + ' holds on an unknown clock', async () => {
    const dir = await save('unpaid');
    assert.throws(() => inspect(side, dir, () => NaN), refusal);
  });
  const databases = side === 'buyer' ? { purchases: dir => paths(dir)[0], journal: dir => paths(dir)[1] } : { state, transport };
  for (const [name, file] of Object.entries(databases)) test(side + ' holds an unknown table in ' + name, async t => {
    const dir = directory(t);
    cpSync(await save('unpaid'), dir, { recursive: true });
    const check = side === 'buyer' && name === 'purchases' ? () => inspectLaterBuyer(dir) : () => inspect(side, dir);
    check();
    edit(file(dir), db => db.exec('CREATE TABLE other_work (job TEXT)'));
    const expected = name === 'purchases' ? { ...refusal, message: 'Unknown or changed purchase table "other_work". Nothing was changed.' } : refusal;
    assert.throws(check, expected);
  });
  test(side + ' admits no unreadable record, missing profile or damaged file set', async t => {
    for (const fault of ['record', 'version', 'missing', 'wal']) {
      const dir = directory(t);
      cpSync(await save('unpaid'), dir, { recursive: true });
      const isBuyer = side === 'buyer', file = isBuyer ? paths(dir)[0] : transport(dir);
      if (fault === 'missing') rmSync(isBuyer ? paths(dir)[1] : state(dir));
      if (fault === 'wal') copyFileSync(file, file + '-wal');
      if (fault === 'version') edit(file, db => db.exec(isBuyer ? "UPDATE operations SET terms=json_remove(terms,'$.protocol.wireProfile.revision')"
        : "UPDATE kit_purchase_profiles SET profile=json_remove(profile,'$.revision')"));
      if (fault === 'record') edit(file, db => db.exec(isBuyer ? "UPDATE operations SET state='?'" : "UPDATE kit_purchase_profiles SET profile='?'"));
      const expected = ['record', 'version'].includes(fault) ? openRefusal(side, dir, fault) : refusal;
      assert.throws(() => inspect(side, dir), expected, fault);
    }
  });
  test(side + ' preserves all files across a concurrent start, kill and restart', async () => {
    const dir = await save('unpaid', 'uncertain');
    await concurrent(side, dir, openRefusal(side, dir));
  });
}

test('buyer holds a live wallet claim before a payment request', async t => {
  const dir = directory(t);
  await saveBuyer(dir, ['claim']);
  assert.throws(() => inspect('buyer', dir), openRefusal('buyer', dir));
});

test('buyer joins verified payment and delivery before accepting completion', async t => {
  const dir = directory(t);
  await saveBuyer(dir, ['finished']);
  inspect('buyer', dir);
  edit(paths(dir)[0], db => db.exec("DELETE FROM operation_events WHERE type='broadcast_reported'"));
  assert.throws(() => inspect('buyer', dir), openRefusal('buyer', dir));
});

function race(side, dir, stop = false) {
  const worker = fileURLToPath(new URL('./helpers/purchase-start-race.mjs', import.meta.url));
  // Only the passphrase race precedes a fresh scan. Later writes invalidate the rollback-journal snapshot.
  const expected = side === 'buyer' ? openRefusal(side, dir) : refusal;
  const input = join(dir, 'input');
  writeFileSync(input, 'TEST');
  const fd = openSync(input, 'r');
  try {
    const child = spawnSync(process.execPath, [worker, side, dir, 'race', expected.message], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe', fd] });
    if (stop) assert.equal(child.signal, 'SIGKILL', child.stderr);
    else assert.equal(child.status, 0, child.stderr);
  } finally { closeSync(fd); }
}

for (const point of ['buyer', 'mode', 'switch', 'testnet']) test('buyer checks a competing payment at ' + point, async t => {
  const dir = directory(t);
  const worker = fileURLToPath(new URL('./helpers/purchase-start-race.mjs', import.meta.url));
  const child = spawnSync(process.execPath, [worker, point, dir, 'setup'], { encoding: 'utf8' });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  inspect('buyer', dir);
  race(point, dir);
});

for (const point of ['empty', 'testnet-empty']) test('buyer leaves an absent purchase file alone when the journal appears at ' + point, t => {
  race(point, directory(t));
});

test('buyer admits an empty purchase file only while the journal is absent', t => {
  const dir = directory(t), [file, journal] = paths(dir);
  writeFileSync(file, '');
  inspect('buyer', dir);
  writeFileSync(journal, 'TEST');
  assert.throws(() => inspect('buyer', dir), refusal);
});

for (const point of ['create', 'resume']) test('buyer commits the checked schema before enabling WAL on ' + point, async t => {
  const dir = directory(t);
  if (point === 'resume') await saveBuyer(dir, ['finished', 'unpaid']);
  race(point, dir, true);
  edit(paths(dir)[0], db => {
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
    assert.equal(db.prepare('SELECT count(*) AS n FROM operations').get().n, point === 'resume' ? 2 : 0);
  });
  if (point === 'create') {
    inspect('buyer', dir);
    edit(paths(dir)[0], db => db.exec("INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) VALUES ('a', 'i', 's', '0')"));
    assert.throws(() => inspect('buyer', dir), refusal);
  }
});

test('seller checks a competing payment under its directory lock', async t => {
  const dir = directory(t);
  await saveSeller(dir, ['unpaid']);
  race('seller', dir);
  restart('seller', dir);
});

test('seller refuses a payment reservation with no profile or on a non-kept job', async t => {
  const insertReservation = (dir, jobId, route) => edit(transport(dir), db => {
    db.prepare('INSERT OR IGNORE INTO kit_job_holds (jobId, buyer, seller, listing_pin, context) VALUES (?, ?, ?, ?, 0)')
      .run(jobId, buyer.claim, seller.claim, 'pin');
    db.prepare('INSERT INTO kit_reservations (key, buyer, jobId, operationId, route, allocationId, class, requestHash, at, state, code, rev) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, 0, ?, NULL, 0)')
      .run('k-' + jobId + '-' + route, buyer.claim, jobId, 'op-' + jobId, route, 'effect', 'hash', 'reserved');
  });

  const nonPayment = directory(t);
  await saveSeller(nonPayment, ['unpaid']);
  const unpaidJob = edit(transport(nonPayment), db => db.prepare('SELECT job FROM kit_purchase_profiles').get().job);
  insertReservation(nonPayment, unpaidJob, '/dacs/v1/agreements/proposals');
  inspect('seller', nonPayment);

  insertReservation(nonPayment, unpaidJob, '/dacs/v1/payments');
  assert.throws(() => inspect('seller', nonPayment), refusal);

  const missingProfile = directory(t);
  await saveSeller(missingProfile, ['unpaid']);
  insertReservation(missingProfile, generateCanonicalJobId(), '/dacs/v1/payments');
  assert.throws(() => inspect('seller', missingProfile), refusal);
});
