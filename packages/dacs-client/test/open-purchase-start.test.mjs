import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import Database from 'better-sqlite3';
import { StatementSync } from 'node:sqlite';
import { Socket } from 'node:net';
import { canonicalize, contentHash, generateCanonicalJobId, sha256Hex } from '@kynesyslabs/dacs';
import { TESTNET_PROFILE_TP1 } from '@kynesyslabs/dacs/wire';
import { PHASE1_MODULE_VERSIONS, PHASE1_PROFILE_REVISION } from '@kynesyslabs/dacs/ingress/v1';
import { buyer, seller } from '../../dacs-seller/test/helpers/protocol-fixture.mjs';
import { PUBLIC_PROFILE } from '../../dacs-seller/test/helpers/wire-authority-fixture.mjs';
import { createSellerTransportStore, sellerStoreInternals } from '../../dacs-seller/src/dacs/seller-transport-auth.mjs';
import { createSellerDurableState } from '../../dacs-seller/src/dacs/seller-durable-state.mjs';
import { checkSellerStart } from '../../dacs-seller/src/dacs/seller-start.mjs';
import { acquireSellerStateLock } from '../../dacs-seller/src/devnet-demo/seller-state-lock.mjs';
import { assertBuyerStoreReady } from '../src/wallet/durable-journal.mjs';
import { saveBuyer } from './helpers/purchase-start-buyer.mjs';
import { digest, directory, edit, paths, state, transport } from './helpers/purchase-start-files.mjs';

const refused = { code: 'previous_purchase_open' };
// The seller start checks two-sided orders only and leaves an ordinary one to its own reader (81a87773cc; join 9, decision 3).
const twoSided = { ...PUBLIC_PROFILE, revision: PHASE1_PROFILE_REVISION, modules: PHASE1_MODULE_VERSIONS, recordWrites: 'before-agreement/v1' };

async function saveSeller(root, stage = 'proposed', profile = PUBLIC_PROFILE) {
  const jobId = generateCanonicalJobId();
  const listingPin = { listingId: 'restart', version: 1, contentHash: contentHash({ test: 'listing' }) };
  mkdirSync(join(root, 'transport'), { mode: 0o700 });
  const store = createSellerTransportStore({ path: transport(root) });
  const durable = await createSellerDurableState({ dir: join(root, 'seller'),
    integritySigner: { claim: seller.claim, sign: seller.signBytes }, listingPin });
  try {
    store.bind({ seller: seller.claim, listingPin });
    const { transaction, keepPurchaseProfileWithin } = sellerStoreInternals(store);
    transaction(() => keepPurchaseProfileWithin(jobId, profile));
    await durable.withJob(jobId, () => durable.saveSession({
      jobId, stage, buyerBundle: { presentedBy: buyer.claim }, commitCreatedAt: Date.now(),
      ...(profile.modules && { twoSidedProfile: sha256Hex(canonicalize(profile)) }),
    }));
  } finally { durable.close(); store.close(); }
  return jobId;
}

// The seller lock keeps process liveness records outside the purchase stores.
function stores(root) {
  return digest(root).filter(([name]) => name !== 'holders' && !name.startsWith('holders/'));
}

async function start(side, root) {
  const before = stores(root);
  try {
    if (side === 'two-sided') return [...checkSellerStart(root, [PHASE1_PROFILE_REVISION])];
    else if (side === 'buyer') assert.equal(typeof await assertBuyerStoreReady(...paths(root)), 'function');
    else {
      const lock = await acquireSellerStateLock(root);
      try { assert.ok(lock.held()); } finally { lock.release(); }
    }
  } finally { assert.deepEqual(stores(root), before); }
}

function alterProfile(side, root, profile) {
  if (side === 'seller') return edit(transport(root), db => {
    db.prepare('UPDATE kit_purchase_profiles SET profile=?').run(canonicalize(profile));
  });
  edit(paths(root)[0], db => {
    const terms = JSON.parse(db.prepare('SELECT terms FROM operations').get().terms);
    terms.protocol.wireProfile = profile;
    db.prepare('UPDATE operations SET terms=?, terms_hash=?').run(JSON.stringify(terms), contentHash(terms));
  });
}

for (const side of ['buyer', 'seller']) {
  async function saved(t) {
    const root = directory(t);
    if (side === 'buyer') await saveBuyer(root, ['uncertain'], PUBLIC_PROFILE);
    else await saveSeller(root);
    return root;
  }

  test(side + ' default start admits only intact current orders', async t => {
    const root = await saved(t);
    await start(side, root);
    for (const change of [{ revision: 'TP-0' }, { revision: 'future' }, { base: '0'.repeat(40) }, { pinVersion: 'other' },
      { id: 'other' }, { chainIdentity: 'a'.repeat(64) }, { modules: TESTNET_PROFILE_TP1.tuple }]) {
      alterProfile(side, root, { ...PUBLIC_PROFILE, ...change });
      if (side === 'seller' && !change.modules) await start(side, root);
      else await assert.rejects(start(side, root), refused);
    }
    alterProfile(side, root, PUBLIC_PROFILE);
    await start(side, root);
    if (side === 'buyer') {
      for (const sql of [
        "UPDATE operations SET state=json_set(state,'$.protocol.stage','unknown')",
        "UPDATE operations SET status='unknown'",
        "UPDATE operations SET terms_hash='broken'",
        "UPDATE write_coordinates SET payload='{}'",
        "UPDATE operation_events SET data='?'",
      ]) {
        const copy = await saved(t);
        edit(paths(copy)[0], db => assert.ok(db.prepare(sql).run().changes));
        await assert.rejects(start(side, copy), refused, sql);
      }
      // Phase 0 never asks for the first event. An order with a row about the other side still needs it.
      edit(paths(root)[0], db => db.exec("DELETE FROM operation_events WHERE type='created'"));
      await start(side, root);
      edit(paths(root)[0], db => db.exec("UPDATE operations SET state=json_set(state,'$.protocol.versionAdmission',json('{}'))"));
      await assert.rejects(start(side, root), refused);
      return;
    }
    const unknown = directory(t);
    await saveSeller(unknown, 'unknown');
    await start(side, unknown);
    // A two-sided order carries a mark of its own profile. A changed one is held by name and does not stop the others (11449b37b6).
    const older = directory(t), job = await saveSeller(older, undefined, twoSided);
    assert.deepEqual(await start('two-sided', older), []);
    for (const change of [{ revision: 'TP-0' }, { revision: 'future' }, { base: '0'.repeat(40) }, { pinVersion: 'other' },
      { id: 'other' }, { chainIdentity: 'a'.repeat(64) }, { modules: { ...PHASE1_MODULE_VERSIONS, CORE: '99.0' } }, { recordWrites: 'other' }]) {
      alterProfile(side, older, { ...twoSided, ...change });
      assert.deepEqual(await start('two-sided', older), [job], JSON.stringify(change));
    }
    alterProfile(side, older, twoSided);
    assert.deepEqual(await start('two-sided', older), []);
    edit(transport(older), db => {
      const row = db.prepare("SELECT value FROM peer_meta WHERE key='config'").get();
      db.prepare("UPDATE peer_meta SET value=? WHERE key='config'").run(canonicalize({ ...JSON.parse(row.value), storeVersion: '0' }));
    });
    await assert.rejects(start('two-sided', older), refused);
    const changed = directory(t);
    await saveSeller(changed, undefined, twoSided);
    edit(state(changed), db => db.exec('UPDATE seller_jobs SET revision=revision+1'));
    await assert.rejects(start('two-sided', changed), refused);
  });

  test(side + ' reopening an open order neither signs, sends nor starts another payment', async t => {
    const root = await saved(t);
    const calls = { signatures: 0, sends: 0, payments: 0 };
    const stop = key => () => { calls[key]++; throw new Error('unexpected ' + key); };
    for (const party of [buyer, seller]) t.mock.method(party, 'signBytes', stop('signatures'));
    t.mock.method(globalThis, 'fetch', stop('sends'));
    t.mock.method(Socket.prototype, 'connect', stop('sends'));
    // A handoff or payment reservation has to write its coordinates or transaction first.
    const db = new Database(':memory:');
    const sellerStatement = Object.getPrototypeOf(db.prepare('SELECT 1'));
    db.close();
    for (const prototype of [StatementSync.prototype, sellerStatement]) {
      const run = prototype.run;
      t.mock.method(prototype, 'run', function (...args) {
        if (/\b(write_coordinates|kit_payment_transactions|kit_payment_attempts|kit_reservations)\b/i.test(this.sourceSQL ?? this.source)) stop('payments')();
        return run.apply(this, args);
      });
    }
    const sign = t.mock.method(crypto, 'sign', stop('signatures'));
    syncBuiltinESMExports();
    try { await start(side, root); }
    finally { sign.mock.restore(); syncBuiltinESMExports(); }
    assert.deepEqual(calls, { signatures: 0, sends: 0, payments: 0 });
  });
}

test('buyer resumes an unmarked approved order beside a peer row without asking for payment', async t => {
  const { world, wallet, payee } = await import('./helpers/payment-proof-world.mjs');
  const { paymentDirectory } = await import('./helpers/settlement-readback.mjs');
  const { openDurableWalletJournal } = await import('../src/wallet/durable-journal.mjs');
  const { confirmedBody, transferAnswers } = await import('./helpers/transfer-answers.mjs');
  const { purchaseNext, createPurchaseService } = await import('../src/purchases.mjs');
  const root = paymentDirectory(t), orders = join(root, 'orders.sqlite'), journal = join(root, 'wallet.sqlite');
  openDurableWalletJournal({ path: journal, mode: 'create' }).close();
  const first = world(null, root);
  const seen = { status: 'included', payer: wallet, payee, amountOs: '100', blockNumber: 104 };
  const { content } = confirmedBody(seen, 6);
  const txHash = sha256Hex(JSON.stringify(content));
  let id, waiting, handed;
  try {
    delete first.protocol.vetStep;
    first.service();
    id = first.approved('unmarked', wallet, false);
    waiting = first.approved('waiting', wallet, false);
    first.db.prepare("UPDATE operations SET status='awaiting_approval' WHERE id=?").run(waiting);
    handed = first.approved('handed', wallet, false);
    first.coordinates.save({ operationId: handed, kind: 'dem-transfer', network: 'testnet', from: wallet, target: payee,
      amountOs: '100', nonceFence: 5, expectedNonce: 6, payload: { content } });
    first.ops.transition(handed, 'approved', 'payment_handoff');
    first.db.exec("UPDATE operations SET state=json_set(json_remove(state,'$.protocol.paymentRequest'),'$.protocol.versionAdmission',json('{}'))");
  } finally { first.db.close(); first.journal.close(); }
  assert.equal(typeof await assertBuyerStoreReady(orders, journal), 'function');
  const reopened = world(t, root);
  delete reopened.protocol.vetStep;
  const reads = [];
  const service = reopened.service(options => createPurchaseService({ ...options,
    purchaseChecks: { ...options.purchaseChecks, provenUnpaid: () => false },
    chain: { ...options.chain, evidenceMode: 'public-chain-read', ...transferAnswers(hash => {
      reads.push(hash);
      return { ...seen, txHash: hash };
    }, 6) } }));
  await assert.rejects(service.issueApprovalChallenge({ ...reopened.args(waiting), address: wallet }), { code: 'unresolved_payment' });
  const operation = reopened.get(id);
  assert.equal(operation.status, 'approved');
  // An unmarked order is an ordinary one: it has Phase 0's texts and waits for the wallet's earlier payment.
  const preparing = /^Approved; the portal is preparing the wallet transaction/;
  assert.match(purchaseNext(operation), preparing);
  const status = service.status('account', id);
  assert.match(status.next, preparing);
  assert.match(status.protocol.next, /The handoff is issued once/);
  assert.ok(status.approvalUrl.includes(`/portal/purchase/${id}#`), 'the approved order keeps its link');
  await assert.rejects(service.prepareHandoff(reopened.args(id)), { code: 'unresolved_payment' });
  assert.equal(reopened.coordinates.get(id), null);
  assert.equal(reopened.event(id, 'payment_handoff').length, 0);
  assert.equal(reopened.stats.nonce, 0);
  assert.equal(reopened.get(id).status, 'approved');
  assert.equal((await service.prepareHandoff(reopened.args(handed))).payload, null);
  assert.deepEqual(reads, []);
  const result = await service.verifyDeal({ accountId: 'account', operationId: handed, txHash });
  assert.equal(result.verification.outcome, 'verified');
  assert.ok(reads.includes(txHash));
  assert.equal(reopened.event(handed, 'payment_handoff').length, 1);
  assert.equal(reopened.stats.nonce, 0);
});

test('buyer cannot continue a current order past an unresolved retired order', async t => {
  const root = directory(t);
  await saveBuyer(root, ['uncertain', 'uncertain'], PUBLIC_PROFILE);
  await start('buyer', root);
  edit(paths(root)[0], db => {
    const row = db.prepare('SELECT id, terms FROM operations LIMIT 1').get();
    const terms = JSON.parse(row.terms);
    terms.protocol.wireProfile = { ...PUBLIC_PROFILE, revision: PHASE1_PROFILE_REVISION, modules: PHASE1_MODULE_VERSIONS, recordWrites: 'before-agreement/v1' };
    db.prepare('UPDATE operations SET terms=?, terms_hash=? WHERE id=?').run(JSON.stringify(terms), contentHash(terms), row.id);
  });
  await assert.rejects(start('buyer', root), refused);
});

test('seller retains the proposal without a payment record and does not request payment at start', async t => {
  const root = directory(t);
  const job = await saveSeller(root);
  const count = () => edit(transport(root), db => db.prepare(
    'SELECT count(*) AS n FROM kit_payment_transactions WHERE jobId=?').get(job).n);
  assert.equal(count(), 0);
  await start('seller', root);
  assert.equal(count(), 0);
  assert.equal(edit(state(root), db => db.prepare('SELECT job FROM seller_jobs').get().job), job);
});

test('seller refuses unresolved retired work even beside a current order with a retained profile', async t => {
  const root = directory(t);
  const job = await saveSeller(root, 'committed', twoSided);
  const store = createSellerTransportStore({ path: transport(root) });
  try {
    const { transaction, keepPurchaseProfileWithin } = sellerStoreInternals(store);
    transaction(() => keepPurchaseProfileWithin(generateCanonicalJobId(), twoSided));
  } finally { store.close(); }
  await start('two-sided', root);
  edit(transport(root), db => db.prepare('INSERT INTO kit_slot_retirements(job, job_retired, context_retired) VALUES (?,1,1)').run(job));
  await assert.rejects(start('two-sided', root), refused);
  await assert.rejects(start('seller', root), refused);
  edit(transport(root), db => db.prepare('DELETE FROM kit_purchase_profiles WHERE job=?').run(job));
  assert.deepEqual(await start('two-sided', root), [job]);
});
