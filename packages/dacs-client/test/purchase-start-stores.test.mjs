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
import { createTwoSidedStore, startTwoSidedOrder } from '../../dacs-seller/test/helpers/two-sided-order.mjs';
import { createSellerDurableState } from '../../dacs-seller/src/dacs/seller-durable-state.mjs';
import { createPaymentEvidenceWalletJournal } from '../../dacs-seller/src/dacs/payment-evidence-wallet-journal.mjs';
import { openPartyVetStore } from '../../dacs-seller/src/devnet-demo/party-vet-store.mjs';
import { seller, buyer } from '../../dacs-seller/test/helpers/protocol-fixture.mjs';
import { PUBLIC_PROFILE } from '../../dacs-seller/test/helpers/wire-authority-fixture.mjs';
import { handoffSecret, saveBuyer as writeBuyer } from './helpers/purchase-start-buyer.mjs';
import { inspectLaterBuyer } from './helpers/later-buyer-start.mjs';
import { finish } from './helpers/purchase-start-delivery.mjs';
import { paths, directory, edit, state, transport, inspect, concurrent, restart, refusal } from './helpers/purchase-start-files.mjs';

const retainedProfile = { ...PUBLIC_PROFILE, revision: PHASE1_PROFILE_REVISION, modules: PHASE1_MODULE_VERSIONS, recordWrites: 'before-agreement/v1' };
const kept = [PHASE1_PROFILE_REVISION];
const saveBuyer = (root, stages) => writeBuyer(root, stages, PUBLIC_PROFILE);
// The seller start checks two-sided orders only and leaves an ordinary one to its own reader (81a87773cc; join 9, decision 3).
// The seller cases below therefore save a two-sided order. It goes on while its revision is kept and is held otherwise, paid or not.
const goesOn = (dir, now) => inspect('seller', dir, now, kept);

// Each mixed store writes its sole unresolved purchase last. A damaged terms hash removes the seller reference.
function openRefusal(side, dir, fault) {
  if (side === 'seller') return refusal;
  const { id } = edit(paths(dir)[0], db => db.prepare('SELECT id FROM operations ORDER BY rowid DESC LIMIT 1').get());
  const label = fault === 'record' ? 'An unreadable purchase record'
    : 'Open purchase ' + id + (fault === 'version' ? '' : ' (' + seller.claim + ')');
  return { code: 'previous_purchase_open', message: label + ' must be finished or ended with the previous version first. Nothing was changed.' };
}

// The CLI reads seller.json before locking. These standalone stores have no CLI configuration.
const missingConfig = '{"code":"seller_data_directory_unavailable","reason":"ENOENT"}';
const listingPin = { contentHash: contentHash({ test: 'listing' }) };

function admit(store, jobId, profile) {
  startTwoSidedOrder(store, { jobId, buyer: buyer.claim, seller: seller.claim, listingPin, profile }, Date.now());
}

function openSeller(root, signaturesNameJob = true) {
  return createSellerDurableState({ dir: join(root, 'seller'), integritySigner: { claim: seller.claim, sign: seller.signBytes },
    listingPin, signaturesNameJob });
}

/** @param {import('@kynesyslabs/dacs/wire').Tp1WireProfile} [profile] */
async function saveSeller(root, stages, profile = retainedProfile) {
  mkdirSync(join(root, 'transport'), { mode: 0o700 });
  const store = createTwoSidedStore({ path: transport(root) });
  const durable = await openSeller(root);
  try {
    for (const stage of stages) {
      const jobId = generateCanonicalJobId();
      admit(store, jobId, profile);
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

// An unpaid order whose place was given back has no open work, whatever its revision.
function retire(dir) {
  return edit(transport(dir), db => {
    const { job } = db.prepare('SELECT job FROM kit_purchase_profiles').get();
    db.prepare('INSERT INTO kit_slot_retirements (job, job_retired) VALUES (?, 1)').run(job);
    db.prepare('INSERT INTO kit_terminal_closures VALUES (?, ?, ?, ?)').run(job, 'aborted-by-self', 0, 'cleanup');
    return { job, refusal: { ...refusal, message: refusal.message + ' Purchase: ' + job.slice(0, 10) + '...' } };
  });
}

async function stopAfter(dir, job, step) {
  const worker = fileURLToPath(new URL('./helpers/purchase-start-write.mjs', import.meta.url));
  // Both writers need the same continuation list. An inspection without that revision must still refuse.
  const run = (action, part) => spawnSync(process.execPath, [worker, dir, job, action, part, JSON.stringify(kept), 'two-sided'], { encoding: 'utf8' });
  const child = run(step, '');
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  const recovered = run('recover', step);
  assert.equal(recovered.status, 0, recovered.stderr);
}

test('ordinary signature records omit the job and leave startup to the ordinary reader', async t => {
  const dir = directory(t), job = generateCanonicalJobId(), durable = await openSeller(dir, false);
  const bytes = Buffer.from('TEST-proposal-' + job), key = 'signature:' + sha256Hex(bytes);
  try { await durable.withJob(job, () => durable.signOnce(key, bytes, seller.signBytes)); }
  finally { durable.close(); }
  const row = edit(state(dir), db => db.prepare('SELECT value FROM seller_effects WHERE id = ?').get(key));
  assert.deepEqual(JSON.parse(row.value).payload.body, { kind: 'signature', bytesHash: sha256Hex(bytes), state: 'complete',
    signature: Buffer.from(seller.signBytes(bytes)).toString('base64url') });
  assert.deepEqual(inspect('seller', dir), new Set());
});

for (const step of ['intent', 'complete']) test('seller holds a signature across restart after ' + step, async t => {
  const dir = directory(t);
  await saveSeller(dir, ['unpaid']);
  const job = edit(transport(dir), db => db.prepare('SELECT job FROM kit_purchase_profiles').get().job);
  goesOn(dir);
  await stopAfter(dir, job, step);
  const effect = edit(state(dir), db => db.prepare('SELECT value FROM seller_effects').get());
  assert.equal(JSON.parse(effect.value).payload.body.state, step);
  assert.equal(JSON.parse(effect.value).payload.body.jobId, job);
  checkSellerStart(dir, kept);
  assert.throws(() => checkSellerStart(dir), refusal);
  assert.throws(() => inspect('seller', dir), refusal);
  restart('seller', dir, missingConfig);
  restart('seller-orders', dir);
  if (step === 'complete') {
    await stopAfter(dir, job, 'finish');
    inspect('seller', dir);
    const other = generateCanonicalJobId();
    const store = createTwoSidedStore({ path: transport(dir) });
    try { admit(store, other, retainedProfile); } finally { store.close(); }
    await stopAfter(dir, other, 'complete');
    assert.throws(() => inspect('seller', dir), refusal);
  }
});

for (const step of ['reserve', 'anchor']) test('seller holds a proposal across restart after ' + step, async t => {
  const dir = directory(t);
  await saveSeller(dir, ['unpaid']);
  const job = edit(transport(dir), db => db.prepare('SELECT job FROM kit_purchase_profiles').get().job);
  await stopAfter(dir, job, 'proposal');
  goesOn(dir);
  await stopAfter(dir, job, step);
  checkSellerStart(dir, kept);
  assert.throws(() => checkSellerStart(dir), refusal);
  assert.throws(() => checkSellerStart(dir, ['TP-2']), refusal);
  assert.throws(() => inspect('seller', dir), refusal);
  if (step === 'reserve') {
    await stopAfter(dir, job, 'release');
    goesOn(dir);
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
for (const [name, open] of Object.entries(sellerJournals)) test('seller checks tables before opening ' + name, async t => {
  const dir = directory(t), path = join(dir, name + '.sqlite');
  await saveSeller(dir, ['unpaid']);
  open({ path, mode: 'create' }).close();
  goesOn(dir);
  edit(path, db => db.exec('CREATE TABLE other_work (job TEXT)'));
  assert.throws(() => goesOn(dir), refusal);
});

for (const side of ['buyer', 'seller']) {
  const stores = new Map(), cleanups = [], intact = side === 'seller' ? kept : [];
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
  // While TP-1 is the revision new orders get, its open orders go on (d5d1d69943).
  test(side + ' continues an open TP-1 purchase on the public build', async t => {
    const dir = directory(t);
    await (side === 'buyer' ? writeBuyer : saveSeller)(dir, ['unpaid', 'uncertain'], PUBLIC_PROFILE);
    assert.equal(TP1_PROFILE_REVISION, 'TP-1');
    assert.deepEqual(TP1_PROFILE_REVISIONS, ['TP-1']);
    inspect(side, dir, Date.now, [...TP1_PROFILE_REVISIONS]);
    if (side === 'buyer') assert.equal(typeof await assertBuyerStoreReady(...paths(dir)), 'function');
    else assert.deepEqual([...checkSellerStart(dir)], []);
  });
  test(side + ' admits an absent store and a proven unpaid purchase', async t => {
    inspect(side, directory(t));
    if (side === 'buyer') return inspect(side, await save('unpaid'));
    const dir = directory(t);
    await saveSeller(dir, ['unpaid']);
    assert.throws(() => inspect(side, dir), refusal);
    retire(dir);
    inspect(side, dir);
  });
  for (const stage of ['paid', 'uncertain']) test(side + ' holds an open purchase next to an unpaid one when payment is ' + stage, async () => {
    const dir = await save('unpaid', stage);
    assert.throws(() => inspect(side, dir), openRefusal(side, dir));
  });
  test(side + ' holds on an unknown clock', async () => {
    const dir = await save('unpaid');
    inspect(side, dir, Date.now, intact);
    assert.throws(() => inspect(side, dir, () => NaN, intact), refusal);
  });
  const databases = side === 'buyer' ? { purchases: dir => paths(dir)[0], journal: dir => paths(dir)[1] } : { state, transport };
  for (const [name, file] of Object.entries(databases)) test(side + ' holds an unknown table in ' + name, async t => {
    const dir = directory(t);
    cpSync(await save('unpaid'), dir, { recursive: true });
    const check = side === 'buyer' && name === 'purchases' ? () => inspectLaterBuyer(dir) : () => inspect(side, dir, Date.now, intact);
    check();
    edit(file(dir), db => db.exec('CREATE TABLE other_work (job TEXT)'));
    const expected = name === 'purchases' ? { ...refusal, message: 'Unknown or changed purchase table "other_work". Nothing was changed.' } : refusal;
    assert.throws(check, expected);
  });
  if (side === 'buyer') test('buyer starts again over the tables of its price talks and their payments', async t => {
    const dir = directory(t);
    cpSync(await save('unpaid'), dir, { recursive: true });
    for (const name of ['buyer_talks', 'buyer_payments']) edit(paths(dir)[0], db => db.exec('CREATE TABLE IF NOT EXISTS ' + name + ' (job_id TEXT)'));
    inspectLaterBuyer(dir);
  });
  test(side + ' admits no unreadable record, missing profile or damaged file set', async t => {
    for (const fault of ['record', 'version', 'missing', 'wal']) {
      const dir = directory(t);
      cpSync(await save('unpaid'), dir, { recursive: true });
      const isBuyer = side === 'buyer', file = isBuyer ? paths(dir)[0] : transport(dir);
      // Without its session file the seller cannot show that a place was given back unpaid. A kept order goes on (672b509f30).
      if (fault === 'missing' && !isBuyer) {
        const { refusal: named } = retire(dir);
        inspect(side, dir);
        rmSync(state(dir));
        assert.throws(() => inspect(side, dir), named, fault);
        continue;
      }
      if (fault === 'missing') rmSync(paths(dir)[1]);
      if (fault === 'wal') copyFileSync(file, file + '-wal');
      if (fault === 'version') edit(file, db => db.exec(isBuyer ? "UPDATE operations SET terms=json_remove(terms,'$.protocol.wireProfile.revision')"
        : "UPDATE kit_purchase_profiles SET profile=json_remove(profile,'$.revision')"));
      if (fault === 'record') edit(file, db => db.exec(isBuyer ? "UPDATE operations SET state='?'" : 'UPDATE kit_purchase_profiles SET profile=substr(profile,1,length(profile)-1)'));
      // The seller names the order whose own profile cannot be read.
      const expected = !['record', 'version'].includes(fault) ? refusal : isBuyer ? openRefusal(side, dir, fault)
        : { ...refusal, message: refusal.message + ' Purchase: ' + edit(file, db => db.prepare('SELECT job FROM kit_purchase_profiles').get().job).slice(0, 10) + '...' };
      assert.throws(() => inspect(side, dir, Date.now, intact), expected, fault);
    }
  });
  test(side + ' preserves all files across a concurrent start, kill and restart', async () => {
    const dir = await save('unpaid', 'uncertain');
    if (side === 'seller') restart('seller', dir, missingConfig);
    await concurrent(side, dir, openRefusal(side, dir), side === 'seller' ? 'seller-orders' : side);
  });
}

// The ordinary readback has no start check. It opens the unfinished purchase and stops at its missing preparation time.
test('an ordinary buyer readback opens an unfinished purchase as in Phase 0', async t => {
  const dir = directory(t);
  await saveBuyer(dir, ['uncertain']);
  writeFileSync(join(dir, 'handoff-secret'), handoffSecret, { mode: 0o600 });
  assert.throws(() => inspect('buyer', dir), openRefusal('buyer', dir));
  restart('buyer', dir, openRefusal('buyer', dir).message);
  restart('buyer-ordinary', dir, 'buyer_readback_window_invalid');
});

test('buyer holds a live wallet claim before a payment request', async t => {
  // Keep the 60-second claim live even when creating the two stores takes longer.
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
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

function race(side, dir, stop = false, expected = side === 'buyer' ? openRefusal(side, dir) : refusal) {
  const worker = fileURLToPath(new URL('./helpers/purchase-start-race.mjs', import.meta.url));
  // Only the passphrase race precedes a fresh scan. Later writes invalidate the rollback-journal snapshot.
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
  const { refusal: named } = retire(dir);
  inspect('seller', dir);
  race('seller', dir, false, named);
  restart('seller', dir, missingConfig);
  restart('seller-orders', dir, named.message);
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
  const { job: unpaidJob, refusal: named } = retire(nonPayment);
  insertReservation(nonPayment, unpaidJob, '/dacs/v1/agreements/proposals');
  inspect('seller', nonPayment);

  insertReservation(nonPayment, unpaidJob, '/dacs/v1/payments');
  assert.throws(() => inspect('seller', nonPayment), named);

  const missingProfile = directory(t);
  await saveSeller(missingProfile, ['unpaid']);
  const withoutProfile = generateCanonicalJobId();
  insertReservation(missingProfile, withoutProfile, '/dacs/v1/payments');
  edit(transport(missingProfile), db => db.prepare("INSERT INTO peer_jobs VALUES (?, '{}')").run(withoutProfile));
  // An order without its profile is held by name and does not stop the others (join 9, decision 3).
  assert.deepEqual([...goesOn(missingProfile)], [withoutProfile]);
});
