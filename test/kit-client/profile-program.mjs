import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { mock, test } from 'node:test';
import { pathToFileURL } from 'node:url';

const [, , root, step, stage] = process.argv;
const load = name => import(pathToFileURL(resolve(name + '.mjs')));
const kit = name => load('test/kit-client/' + name);
const buyer = join(root, 'buyer'), dataDirectory = join(root, 'seller');
const paths = { directory: buyer, dbPath: join(buyer, 'purchases.sqlite'), journalPath: join(buyer, 'wallet-journal.sqlite'), buyerEventsPath: join(buyer, 'events.bin') };
const snapshot = join(root, 'snapshot.json');
const handoffSecret = ['TEST', 'handoff'].join('-').repeat(4);
const stop = () => process.kill(process.pid, 'SIGKILL');

async function pendingWrites() {
  const { createOperationStore } = await load('packages/dacs-client/test/helpers/purchase-integrity-operations');
  const { createSellerTransportStore, sellerStoreInternals } = await load('packages/dacs-seller/src/dacs/seller-transport-auth');
  const { FIXTURE_PROFILE } = await load('packages/dacs-seller/test/helpers/wire-authority-fixture');
  const { generateCanonicalJobId } = await import(pathToFileURL(resolve('dist/index.js')));
  const db = new DatabaseSync(paths.dbPath);
  const ops = createOperationStore({ db, handoffSecret });
  const store = createSellerTransportStore({ path: join(dataDirectory, 'transport/transport.sqlite') });
  const { transaction, keepPurchaseProfileWithin } = sellerStoreInternals(store);
  db.exec('BEGIN IMMEDIATE');
  ops.appendEvent(db.prepare('SELECT id FROM operations').get().id, 'TEST-interrupted');
  transaction(() => {
    keepPurchaseProfileWithin(generateCanonicalJobId(), FIXTURE_PROFILE);
    if (step === 'interrupt') stop();
  }, true);
  db.exec('ROLLBACK');
  db.close();
  store.close();
}

async function localStores() {
  const { openDatabase } = await load('packages/dacs-client/test/helpers/purchase-integrity-database');
  const { openDurableWalletJournal } = await load('packages/dacs-client/src/wallet/durable-journal');
  const { createSellerTransportStore, sellerStoreInternals } = await load('packages/dacs-seller/src/dacs/seller-transport-auth');
  const { createSellerDurableState } = await load('packages/dacs-seller/src/dacs/seller-durable-state');
  const { seller } = await load('packages/dacs-seller/test/helpers/protocol-fixture');
  const { FIXTURE_PROFILE } = await load('packages/dacs-seller/test/helpers/wire-authority-fixture');
  const { generateCanonicalJobId, contentHash } = await import(pathToFileURL(resolve('dist/index.js')));
  openDatabase(paths.dbPath).close();
  openDurableWalletJournal({ path: paths.journalPath, mode: stage === 'empty' ? 'create' : 'open' }).close();
  mkdirSync(join(dataDirectory, 'transport'), { recursive: true, mode: 0o700 });
  const store = createSellerTransportStore({ path: join(dataDirectory, 'transport/transport.sqlite') });
  const durable = await createSellerDurableState({ dir: join(dataDirectory, 'seller'), integritySigner: { claim: seller.claim, sign: seller.signBytes },
    listingPin: { contentHash: contentHash({ test: 'listing' }) } });
  if (stage === 'reserved') {
    const { transaction, keepPurchaseProfileWithin } = sellerStoreInternals(store);
    transaction(() => keepPurchaseProfileWithin(generateCanonicalJobId(), FIXTURE_PROFILE));
  }
  durable.close();
  store.close();
  stop();
}

async function cancellation() {
  const { createPurchaseOperations, createCoordinateStore, createSqlitePurchaseStore } = await load('packages/dacs-client/src/index');
  const { createPurchaseService } = await load('packages/dacs-client/src/purchases');
  const { NOW } = await load('packages/dacs-seller/test/helpers/protocol-fixture');
  const readOnly = step === 'read-cancelled';
  const db = new DatabaseSync(paths.dbPath, { readOnly }), now = () => NOW, store = createSqlitePurchaseStore();
  mock.method(Date, 'now', now);
  if (!readOnly) db.exec('PRAGMA synchronous=EXTRA');
  const ops = createPurchaseOperations({ db, store, now, handoffSecret, handoffTtlMs: 86400000 });
  const coordinates = createCoordinateStore({ db, now });
  const service = createPurchaseService({ db, ops, store, coordinates, now, config: {}, purposes: { APPROVE_PURCHASE: 'approve-purchase' } });
  const row = db.prepare('SELECT id AS operationId, account_id AS accountId FROM operations').get();
  assert.equal(coordinates.get(row.operationId), null);
  if (readOnly) {
    assert.equal(service.status(row.accountId, row.operationId).operation.status, 'cancelled');
    db.close();
    return;
  }
  const { cancelled, operation } = await service.cancel(row);
  assert.ok(cancelled && operation.status === 'cancelled');
  db.close();
  stop();
}

if (step === 'local') await localStores();
else if (step === 'cancel' || step === 'read-cancelled') await cancellation();
else if (['interrupt', 'recover'].includes(step)) await pendingWrites();
else test('purchase state on disk', async t => {
  const { NOW, completedWorldFixture, completedWorldBuyer, prepareCompletedPurchase, submitCompletedAgreement,
    payCompletedPurchase, signAsBuyer, savedOperation } = await kit('client-purchase');
  const { openProgram, run, requestOf, writesOf, askedOf, complete, finishAgreement, payAndFinish } = await kit('restart-steps');
  const { sharedPurchaseNode } = await kit('shared-purchase-node');
  let time = NOW;
  t.mock.method(Date, 'now', () => time);
  const writing = step === 'write', nextStep = ['next', 'pay-next'].includes(step), unpaid = step.startsWith('free-') || nextStep;
  const saved = writing ? {} : JSON.parse(readFileSync(snapshot));
  const node = sharedPurchaseNode({ initialState: saved.chain });
  t.after(() => node.close());
  const host = { dataDirectory };
  if (writing) {
    mkdirSync(buyer, { mode: 0o700 });
    mkdirSync(dataDirectory, { mode: 0o700 });
  } else {
    host.journalMode = 'open';
    if (saved.listing) host.listing = saved.listing;
    if (saved.purchase) node.buyerJobs.set(saved.purchase.jobId, saved.purchase.address);
    const { createSessionAdmissionFixture } = await load('packages/dacs-seller/test/helpers/session-admission-fixture');
    const admission = createSessionAdmissionFixture({ seller: { claim: '' }, buyer: { claim: '' }, now: () => NOW });
    admission.restore(saved.records);
    host.sessionAdmission = admission.sessionAdmission;
    // The next purchase, and one saved before its Vet, get records of their own from the seller's producer.
    const kept = new Set(saved.records?.records.map(([hash]) => hash));
    if (unpaid || stage === 'prepared') host.sessionAdmission = Object.fromEntries(Object.entries(admission.sessionAdmission).map(([name, call]) =>
      [name, query => (!query?.ref || kept.has(query.ref.contentHash) ? call : node.sellerProducer.sessionAdmission[name])(query)]));
  }
  const started = await node.startSellerHost(t, host);
  const fixture = completedWorldFixture(started, await completedWorldBuyer());
  let numbered = true;
  const chainFor = composition => {
    const reader = composition.transport.chainReader();
    return { ...reader, getAddressNonce: async (...args) => {
      if (!numbered) throw new Error('TEST no account number');
      return reader.getAddressNonce(...args);
    } };
  };
  if (nextStep) time = lastWrite();
  const world = await openProgram(t, { paths, node, fixture, options: { chainFor, ...(unpaid && { now: () => time }) } });
  let purchase = saved.purchase;
  const full = { code: 'unpaid_purchase_account_limit' };
  const next = (key = 'TEST-next') => prepareCompletedPurchase(world, key);
  const nothingSent = () => {
    const { signatures, sends } = askedOf(world, { node }, purchase);
    assert.deepEqual([signatures, sends, writesOf(node).payments], [0, 0, 0]);
    assert.equal(world.coordinates.get(purchase.operationId), null);
  };
  // An unpaid order as its writer saved it, after a restart. It keeps its place until it ends.
  async function freePlace() {
    assert.deepEqual(state(), saved.state);
    const { accountId, operationId } = purchase, way = step.slice('free-'.length);
    const cancel = () => world.service.cancel({ accountId, operationId });
    const { state: { protocol }, terms, expiresAt } = savedOperation(world, operationId), end = Date.parse(expiresAt);
    assert.equal(Object.hasOwn(protocol, 'paymentRequest'), false, 'phase 0 writes no request mark');
    assert.deepEqual([terms.protocol.wireProfile.revision, Object.hasOwn(terms.protocol.wireProfile, 'modules')], ['TP-1', false]);
    await assert.rejects(next(), full);
    if (way === 'expire') {
      time = end - 1;
      await assert.rejects(next(), full);
      time = end;
      if (stage === 'approved') {
        // A signed approval has no end of its own in phase 0. The buyer ends it.
        await assert.rejects(next(), full);
        assert.equal((await cancel()).cancelled, true);
      } else {
        await next();
        await assert.rejects(cancel(), { code: 'invalid_state' });
        assert.equal(state()[0], 'expired');
      }
    } else {
      if (way === 'claim') {
        // Another payment of this wallet may be in progress. This order was handed no payment, so its buyer can still end it.
        const { network, chainIdentity } = terms.domain, key = JSON.stringify([network, chainIdentity, terms.buyer.wallet]);
        await world.journal.put('devnet/transfer-claims/' + key, { claims: [{ expiresAt: new Date(time + 60_000).toISOString() }] });
      }
      if (way === 'close') {
        // The private close never ends an ordinary order. The buyer cancels it.
        assert.deepEqual(await world.service.closeBeforePayment(requestOf(purchase)), { closed: false });
        assert.deepEqual(state(), saved.state);
        await assert.rejects(next(), full);
      }
      for (let i = 0; i < 2; i++) {
        if (i === 0) assert.equal((await cancel()).cancelled, true);
        else await assert.rejects(cancel(), { code: 'invalid_state' });
        assert.equal(state()[0], 'cancelled');
      }
    }
    nothingSent();
  }
  function lastWrite() {
    const db = new DatabaseSync(paths.dbPath, { readOnly: true });
    try { return Math.max(NOW, Date.parse(db.prepare('SELECT max(updated_at) AS at FROM operations').get().at)); } finally { db.close(); }
  }
  // Another restart. The ended order stays ended, the next one opens once and is paid once.
  async function nextPurchase() {
    const old = purchase, ended = state();
    assert.ok(['cancelled', 'expired'].includes(ended[0]));
    purchase = await next();
    assert.notEqual(purchase.operationId, old.operationId);
    assert.equal((await next()).operationId, purchase.operationId);
    await assert.rejects(next('TEST-third'), full);
    nothingSent();
    if (step === 'pay-next') await payNext();
    purchase = old;
    assert.deepEqual([state(), world.coordinates.get(old.operationId)], [ended, null]);
  }
  async function payNext() {
    await run(world, purchase);
    await submitCompletedAgreement(world, purchase);
    await finishAgreement(world, purchase);
    assert.equal(state()[0], 'awaiting_approval', JSON.stringify(savedOperation(world, purchase.operationId).state.protocol.attempts.slice(-2)));
    const { sent } = await payCompletedPurchase(world, purchase);
    await world.service.reportWalletResult({ ...requestOf(purchase), txHash: sent.data.hash });
    for (let i = 0; i < 4 && state()[1] !== 'delivery-ready'; i++) await world.service.protocolRecheck(requestOf(purchase));
    assert.deepEqual([state(), writesOf(node).payments], [['settled_verified', 'delivery-ready'], 1]);
  }
  const state = () => {
    if (!purchase) {
      const db = new DatabaseSync(paths.dbPath, { readOnly: true });
      try { return db.prepare('SELECT count(*) AS n FROM operations').get().n; } finally { db.close(); }
    }
    const { status, state } = savedOperation(world, purchase.operationId);
    return [status, state.protocol.stage];
  };
  const finish = async () => {
    for (let i = 0; i < 4 && state()[1] !== 'delivery-ready'; i++) await world.service.protocolRecheck(requestOf(purchase));
    assert.deepEqual(state(), ['settled_verified', 'delivery-ready']);
    assert.deepEqual(writesOf(node), { agreements: 1, payments: 1 });
  };
  if (writing) {
    if (stage !== 'empty') purchase = await prepareCompletedPurchase(world);
    if (stage === 'cancelled') {
      assert.equal((await world.service.cancel({ accountId: purchase.accountId, operationId: purchase.operationId })).cancelled, true);
    } else if (!['empty', 'prepared'].includes(stage)) {
      await run(world, purchase);
      await submitCompletedAgreement(world, purchase);
      await finishAgreement(world, purchase);
      const request = requestOf(purchase);
      if (stage === 'approved') {
        const { challengeId, message } = await world.service.issueApprovalChallenge({ ...request, address: purchase.address });
        numbered = false;
        await assert.rejects(world.service.approve({ ...request, challengeId, signature: signAsBuyer(world, message) }), /TEST no account number/);
        assert.equal(world.coordinates.get(purchase.operationId), null);
      } else if (stage !== 'awaiting') {
        const { sent } = await payCompletedPurchase(world, purchase);
        if (stage !== 'handed') {
          let held;
          if (stage === 'paid') node.reply = ({ body }) => {
            const call = body?.params?.[0];
            if (held || call?.extra !== 'broadcastTx') return;
            const tx = call.data.response.data.transaction;
            if (tx.content.type === 'storageProgram') { held = tx.hash; node.holdInclusion(held); }
          };
          await world.service.reportWalletResult({ ...request, txHash: sent.data.hash });
          if (stage === 'paid') {
            assert.ok(held);
            assert.notEqual(state()[1], 'delivery-ready');
          } else await finish();
        }
      }
    }
    const statuses = { prepared: 'agreement_pending', awaiting: 'awaiting_approval', approved: 'approved', handed: 'payment_handoff', paid: 'settled_verified',
      finished: 'settled_verified', cancelled: 'cancelled' };
    if (purchase) {
      const { operationId, accountId, token, address, jobId } = purchase;
      purchase = { operationId, accountId, token, address, jobId };
      assert.equal(state()[0], statuses[stage]);
    } else assert.equal(state(), 0);
    writeFileSync(snapshot, JSON.stringify({ purchase, chain: node.exportState(), records: node.sellerProducer.retained(), listing: started.seller.listing, state: state() }), { mode: 0o600 });
  } else if (unpaid) {
    await (nextStep ? nextPurchase : freePlace)();
  } else {
    assert.deepEqual(state(), saved.state);
    if (stage === 'handed') {
      const [payment] = node.snapshot().payments, { nonce, amountOs } = world.coordinates.get(purchase.operationId);
      node.holdInclusion(payment);
      await world.service.protocolRecheck(requestOf(purchase));
      const kept = world.coordinates.get(purchase.operationId);
      assert.deepEqual([kept.nonce, kept.amountOs], [nonce, amountOs]);
      // The wallet's journal holds the sent payment. The recheck attaches it and waits for its block.
      assert.equal(state()[0], 'broadcast_reported');
      assert.deepEqual(askedOf(world, { node }, purchase), { signatures: 0, routes: [], sends: 0, seller: [] });
    }
    if (stage === 'paid' || stage === 'finished') {
      if (stage === 'finished') await world.service.protocolRecheck(requestOf(purchase));
      await finish();
    }
    if (purchase) {
      const { signatures, sends } = askedOf(world, { node }, purchase);
      assert.deepEqual([signatures, sends], [0, 0]);
    }
    assert.equal(writesOf(node).payments, ['handed', 'paid', 'finished'].includes(stage) ? 1 : 0);
    if (stage === 'cancelled') assert.equal(world.service.status(purchase.accountId, purchase.operationId, purchase.token).operation.status, 'cancelled');
    if (stage === 'prepared') await complete(world, purchase, node);
    if (stage === 'approved') await payAndFinish(world, purchase, node, { approved: true });
    if (stage === 'approved') assert.equal(askedOf(world, { node }, purchase).signatures, 1);
  }
  await world.close();
  await started.host.close();
  await node.close();
  if (writing) stop();
});
