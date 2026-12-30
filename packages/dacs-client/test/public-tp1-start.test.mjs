import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { contentHash, generateCanonicalJobId } from '@kynesyslabs/dacs';
import {
  assertPeerProfile, assertPurchaseProfile, assertTp1Authority, bindTp1Profile, isKnownProfile,
  TP1_APPROVED_IDENTITY_RECORD as record, TESTNET_PROFILE_TP1, TP1_WIRE_PROFILE_KEYS,
} from '@kynesyslabs/dacs/wire';
import { PHASE1_PROFILE_REVISION } from '@kynesyslabs/dacs/ingress/v1';
import { seller, buyer } from '../../dacs-seller/test/helpers/protocol-fixture.mjs';
import { authorityReader, TEST_CONNECTION as local } from '../../dacs-seller/test/helpers/wire-authority-fixture.mjs';
import { createSellerTransportStore, sellerStoreInternals } from '../../dacs-seller/src/dacs/seller-transport-auth.mjs';
import { createSellerDurableState } from '../../dacs-seller/src/dacs/seller-durable-state.mjs';
import { acquireSellerStateLock } from '../../dacs-seller/src/devnet-demo/seller-state-lock.mjs';
import { assertBuyerStoreReady } from '../src/wallet/durable-journal.mjs';
import { saveBuyer } from './helpers/purchase-start-buyer.mjs';
import { directory, paths, inspect, transport, edit } from './helpers/purchase-start-files.mjs';

// The released wire and store format, independent of this build's active revision.
const profile = { id: 'dacs-testnet-tp1', revision: 'TP-1', base: 'd45c0a292006b2fd2e40d2dbe0cd7ed518ad0f20',
  chainIdentity: record.chainIdentity, pinVersion: record.pinVersion };
const refused = { code: 'previous_purchase_open' };
// Phase 0 wrote no row about the other side. Only an order without one is taken as its own.
const withPeer = change => (p, ...rest) => { p.versionAdmission = { role: 'seller' }; change?.(p, ...rest); };

test('the public wire emits only the released tuple and checks all five fields and the separate authority modules', async () => {
  let wrong = false;
  const read = authorityReader();
  const binding = await bindTp1Profile({ record, local, readAuthority(scope) {
    const decision = read(scope);
    if (wrong && decision.participants.length) decision.participants[0].modules = { ...TESTNET_PROFILE_TP1.tuple, CORE: '99.0' };
    return decision;
  } });
  assert.deepEqual(binding.profile, profile);
  assert.deepEqual(TP1_WIRE_PROFILE_KEYS, Object.keys(profile));
  await assertPeerProfile(profile, binding);
  await assertPurchaseProfile(profile, binding);
  const parties = [buyer.claim, seller.claim], job = generateCanonicalJobId();
  await assertTp1Authority(binding, local, parties, job, profile);
  for (const other of [{ ...profile, revision: PHASE1_PROFILE_REVISION, modules: TESTNET_PROFILE_TP1.tuple },
    { ...profile, modules: TESTNET_PROFILE_TP1.tuple }, { ...profile, base: '0'.repeat(40) },
    { ...profile, pinVersion: 'other' }, { ...profile, chainIdentity: 'a'.repeat(64) }, { ...profile, id: 'other' }]) {
    assert.equal(isKnownProfile(other, binding.profile), false);
    await assert.rejects(assertPeerProfile(other, binding), { code: other.revision === 'TP-1' ? 'tp1_profile_mismatch' : 'tp1_profile_revision_unknown' });
    await assert.rejects(assertPurchaseProfile(other, binding), { code: 'tp1_purchase_profile_mismatch' });
  }
  wrong = true;
  await assert.rejects(assertTp1Authority(binding, local, parties, job, profile), { code: 'tp1_participant_profile_mismatch' });
});

async function releasedBuyer(t, stage, change = () => {}) {
  const root = directory(t);
  await saveBuyer(root, [stage]);
  edit(paths(root)[0], db => {
    const row = db.prepare('SELECT * FROM operations').get();
    const terms = JSON.parse(row.terms), state = JSON.parse(row.state);
    terms.protocol.wireProfile = { ...profile };
    delete state.protocol.paymentRequest;
    change(state.protocol, terms.protocol.wireProfile, db, row.id);
    db.prepare('UPDATE operations SET terms = ?, terms_hash = ?, state = ?').run(JSON.stringify(terms), contentHash(terms), JSON.stringify(state));
  });
  return root;
}

for (const stage of ['finished', 'unpaid']) test('released buyer store starts read-only with full proof of ' + stage, async t => {
  const root = await releasedBuyer(t, stage);
  inspect('buyer', root);
  assert.equal(typeof await assertBuyerStoreReady(...paths(root)), 'function');
});

for (const [label, stage, change] of [
  ['coordinates', 'uncertain'], ['wallet claim', 'claim'], ['incomplete delivery', 'paid'],
  ['issued lane', 'unpaid', p => { p.nativePaymentLaneIssued = true; }],
  ['explicit invalid mark', 'unpaid', p => { p.paymentRequest = null; }],
  ['unexpected profile field', 'unpaid', (_, wp) => { wp.other = 'x'; }],
  ['module profile without a mark', 'unpaid', (_, wp) => { wp.modules = TESTNET_PROFILE_TP1.tuple; }],
  ...['payment_handoff', 'protocol_native_wallet_guard_issued', 'broadcast_reported', 'payment_uncertain'].map(type => [type, 'unpaid', (_, __, db, id) => {
    db.prepare("INSERT INTO operation_events(operation_id,seq,at,type,data) VALUES (?,100,?,?,'{}')").run(id, new Date().toISOString(), type);
  }]),
]) for (const peer of [false, true]) test('buyer checks current and retired startup with ' + label + ' and no valid payment mark' + (peer ? ' beside a peer row' : ''), async t => {
  const root = await releasedBuyer(t, stage, peer ? withPeer(change) : change);
  assert.throws(() => inspect('buyer', root), refused);
  if (peer ? label !== 'wallet claim' : ['unexpected profile field', 'module profile without a mark'].includes(label)) {
    await assert.rejects(assertBuyerStoreReady(...paths(root)), refused);
  } else {
    assert.equal(typeof await assertBuyerStoreReady(...paths(root)), 'function');
  }
});

for (const status of ['agreement_pending', 'awaiting_approval', 'approved']) {
  for (const field of ['coordinates', 'transfer', 'claim', 'paymentEvidence', 'nativeEvidence']) {
    test(`${status} with a peer row refuses ${field} before handoff on every restart, an order of phase 0 goes on`, async t => {
      const saved = field === 'coordinates' ? 'uncertain' : 'unpaid', change = (p, _, db) => {
        db.prepare('UPDATE operations SET status=?').run(status);
        if (status !== 'agreement_pending') p.stage = 'seller-committed';
        if (field !== 'coordinates') p[field] = { txHash: 'a'.repeat(64) };
      };
      assert.equal(typeof await assertBuyerStoreReady(...paths(await releasedBuyer(t, saved, change))), 'function');
      const root = await releasedBuyer(t, saved, withPeer(change));
      const reopen = () => assertBuyerStoreReady(...paths(root));
      for (let attempt = 0; attempt < 2; attempt++) {
        await assert.rejects(reopen(), refused);
        assert.throws(() => inspect('buyer', root), refused);
      }
      // Restore the original pre-handoff record only in this test store.
      edit(paths(root)[0], db => {
        if (field === 'coordinates') db.exec('DELETE FROM write_coordinates');
        else db.prepare('UPDATE operations SET state=json_remove(state, ?)').run('$.protocol.' + field);
      });
      assert.equal(typeof await reopen(), 'function');
      assert.equal(typeof await reopen(), 'function');
    });
  }
}

test('the current seller continues a valid open proposal that a later revision refuses', async t => {
  const root = directory(t), job = generateCanonicalJobId();
  fs.mkdirSync(join(root, 'transport'), { mode: 0o700 });
  const store = createSellerTransportStore({ path: transport(root) });
  const durable = await createSellerDurableState({ dir: join(root, 'seller'), integritySigner: { claim: seller.claim, sign: seller.signBytes },
    listingPin: { contentHash: contentHash({ test: 'listing' }) } });
  try {
    const { transaction, keepPurchaseProfileWithin } = sellerStoreInternals(store);
    transaction(() => keepPurchaseProfileWithin(job, profile));
    inspect('seller', root);
    await durable.withJob(job, () => durable.saveSession({ jobId: job, stage: 'proposed', buyerBundle: { presentedBy: buyer.claim }, commitCreatedAt: Date.now() }));
  } finally { durable.close(); store.close(); }
  assert.throws(() => inspect('seller', root), refused);
  const lock = await acquireSellerStateLock(root);
  try { assert.equal(lock.held(), true); }
  finally { lock.release(); }
  assert.equal(fs.existsSync(join(root, 'seller-state.lock')), false);
});

test('seller checks again after publishing the lock and releases it on refusal', async t => {
  const root = directory(t), link = fs.linkSync, lock = join(root, 'seller-state.lock');
  let published = false;
  const mock = t.mock.method(fs, 'linkSync', (from, to) => {
    link(from, to);
    if (to !== lock) return;
    published = true;
    fs.mkdirSync(join(root, 'transport'), { mode: 0o700 });
    fs.writeFileSync(transport(root), 'unreadable');
  });
  syncBuiltinESMExports();
  try { await assert.rejects(acquireSellerStateLock(root), refused); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
  assert.equal(published, true);
  assert.equal(fs.existsSync(lock), false);
});

test('seller accepts a context retirement but refuses a non-binary job retirement', async t => {
  const root = directory(t), job = generateCanonicalJobId();
  fs.mkdirSync(join(root, 'transport'), { mode: 0o700 });
  const store = createSellerTransportStore({ path: transport(root) });
  try {
    const { transaction, keepPurchaseProfileWithin } = sellerStoreInternals(store);
    transaction(() => keepPurchaseProfileWithin(job, profile));
  } finally { store.close(); }
  const set = value => edit(transport(root), db => db.prepare(
    'INSERT OR REPLACE INTO kit_slot_retirements(job, job_retired, context_retired) VALUES (?,?,1)').run(job, value));
  for (const invalid of [2, -1, 0.5, 'unknown']) {
    set(invalid);
    await assert.rejects(acquireSellerStateLock(root), refused);
  }
  set(0);
  (await acquireSellerStateLock(root)).release();
});

for (const [status, stage, saved, mark] of [
  ...['broadcast_reported', 'payment_uncertain', 'payment_failed', 'payment_mismatch', 'settled_verified']
    .map(status => [status, 'seller-committed', 'unpaid']),
  ['payment_handoff', 'seller-committed', 'uncertain', 'no payment request yet'],
  ['settled_verified', 'identity', 'paid'],
  ['payment_handoff', 'agreement-signing', 'uncertain'],
  ['approved', 'completed', 'unpaid'],
  ['awaiting_approval', 'payment-observed', 'unpaid'],
  ['agreement_pending', 'delivery-ready', 'unpaid'],
]) test('inconsistent purchase records refuse ' + status + ' at ' + stage + ' beside a peer row, an order of phase 0 goes on', async t => {
  const change = (p, _, db) => {
    p.stage = stage;
    if (mark) p.paymentRequest = mark;
    db.prepare('UPDATE operations SET status=?').run(status);
  };
  await assert.rejects(assertBuyerStoreReady(...paths(await releasedBuyer(t, saved, withPeer(change)))), refused);
  assert.equal(typeof await assertBuyerStoreReady(...paths(await releasedBuyer(t, saved, change))), 'function');
});

for (const [label, change] of [
  ['a two-sided mark', terms => { terms.protocol.partyCheck = 'two-sided'; }],
  ['a damaged two-sided mark', terms => { terms.protocol.partyCheck = null; }],
  ['a separate start', terms => { terms.protocol.approvalFormat = 'separate-start/v1'; }],
]) test('an order with ' + label + ' is not taken as one of phase 0', async t => {
  const root = await releasedBuyer(t, 'uncertain');
  const reopen = () => assertBuyerStoreReady(...paths(root));
  assert.equal(typeof await reopen(), 'function');
  edit(paths(root)[0], db => {
    const terms = JSON.parse(db.prepare('SELECT terms FROM operations').get().terms);
    change(terms);
    db.prepare('UPDATE operations SET terms = ?, terms_hash = ?').run(JSON.stringify(terms), contentHash(terms));
  });
  await assert.rejects(reopen(), refused);
});

// The checks phase 0 makes itself before it goes on with a saved transfer (assertHandoff).
for (const [label, sql] of [
  ['payload', "UPDATE write_coordinates SET payload='{}'"], ['payer', "UPDATE write_coordinates SET from_address='0x'"],
  ['payee', "UPDATE write_coordinates SET target='0x'"], ['network', "UPDATE write_coordinates SET network='other'"],
  ['amount', "UPDATE write_coordinates SET amount_os='2'"], ['event', "UPDATE operation_events SET data='?'"],
]) test('an order of phase 0 whose saved ' + label + ' is not its own stops the start', async t => {
  const root = await releasedBuyer(t, 'uncertain');
  edit(paths(root)[0], db => assert.ok(db.prepare(sql).run().changes));
  await assert.rejects(assertBuyerStoreReady(...paths(root)), refused);
});

for (const [status, stage] of [
  ['approved', 'seller-committed'], ['payment_handoff', 'seller-committed'],
  ['broadcast_reported', 'seller-committed'], ['payment_uncertain', 'seller-committed'],
  ['settled_verified', 'seller-committed'], ['settled_verified', 'payment-observed'],
]) test('released purchase can resume ' + status + ' at ' + stage, async t => {
  const root = await releasedBuyer(t, status === 'approved' ? 'unpaid' : 'uncertain', (p, _, db) => {
    p.stage = stage;
    db.prepare('UPDATE operations SET status=?').run(status);
  });
  assert.equal(typeof await assertBuyerStoreReady(...paths(root)), 'function');
});
