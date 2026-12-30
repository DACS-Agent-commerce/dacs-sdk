import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { canonicalize, finalityCommitmentAddress, logicalToStorageProgramName } from '@kynesyslabs/dacs';
import { installPurchaseAdmissionHook, loadAdmissionDouble } from './helpers/purchase-admission-hook.mjs';

installPurchaseAdmissionHook();
(await loadAdmissionDouble()).setPurchaseAdmission('testnet-tp1');
const { createPaidOrderCheck } = await import('../src/dacs/open-paid-orders.mjs');
const { sameDemosAddress } = await import('../src/dacs/read-only-address.mjs');
const { usedByAgreementCreate } = await import('../src/dacs/paid-order-create.mjs');
const { claimForAddress } = await import('../src/signatures.mjs');
const { assertSigningStatus } = await import('../src/wallet/approval-hold.mjs');
const { PURCHASE_STATE_SCHEMA } = await import('../src/purchase-state-schema.mjs');
const { createPurchaseOperations } = await import('../src/host/purchase-ops.mjs');
const { createSqlitePurchaseStore } = await import('../src/seams/purchase-store-not-wired.mjs');
const { createCoordinateStore } = await import('../src/dacs/wallet-transactions.mjs');
const { withTransaction } = await import('../src/dacs/transfer-record.mjs');
const { createPurchaseService } = await import('../src/purchases.mjs');
const { OFFLINE_AGREEMENT_MODE, OFFLINE_AGREEMENT_PROFILE, createProtocolPurchases } = await import('../src/dacs/protocol-purchases.mjs');
const { NATIVE_AGREEMENT_PAYMENT } = await import('../src/dacs/native-agreement-payment-consumer.mjs');
const { SELLER_SR2_PUBLIC_PROJECTION } = await import('../src/dacs/seller-sr2-agreement-consumer.mjs');

const accountId = 'TEST-buyer', wallet = '0x' + 'a'.repeat(64), other = '0x' + 'c'.repeat(64);
const JOB = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
const seller = 'TEST-seller', payee = '0x' + 'b'.repeat(64), listingId = 'TEST-listing';
const price = { amount: '1', amountOs: '1000000000', currency: 'DEM' };
const domain = { network: 'testnet', rail: 'demos-native:DEM', chainIdentity: 'd'.repeat(64), mode: 'public-chain-read' };
const native = { profile: OFFLINE_AGREEMENT_PROFILE, nativePayment: NATIVE_AGREEMENT_PAYMENT, sellerAgreementProjection: SELLER_SR2_PUBLIC_PROJECTION };
const request = { accountId, seller, listingId, version: 2, protocol: OFFLINE_AGREEMENT_MODE, idempotencyKey: 'TEST-new' };
const txHash = 'f'.repeat(64), contentHash = 'e'.repeat(64);
const hashOf = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

// Retain the fee record a payment handoff reads. All calls use local data.
function protocolState() {
  const debit = { type: 'balance', operation: 'remove', account: wallet, amount: 1 };
  const content = { from: wallet, transaction_fee: { network_fee: 1, rpc_fee: 1, additional_fee: 0 }, gcr_edits: [debit, debit] };
  const hash = hashOf(content);
  const terms = { payoutBindings: [{ payeeAddress: payee }], price, deadline: Date.now() + 600000 };
  return {
    stage: 'agreement-signing',
    planned: { plan: { agreementHash: hash }, agreementMessage: 'TEST-agreement', draft: { terms } },
    agreement: { hash, signedProjection: { hash, content }, anchorReceipt: { transactionRef: { value: hash } } },
    commitment: { contentHash, signer: seller },
  };
}

function world(t, reopen, nonceSlotProof, maxUnpaidPerWallet = 1) {
  const dir = mkdtempSync(join(tmpdir(), 'open-orders-'));
  const w = { fence: 6, issued: 0 };
  const chain = {
    ...domain, pinnedIdentity: domain.chainIdentity, networkIdentity: () => ({ identity: domain.chainIdentity, mode: domain.mode }),
    getAddressNonce: () => w.fence, getAddressBalance: () => 100000000000n, getTransactionFees: () => 1n,
    observeTransfer: hash => ({ status: 'included', txHash: hash, payer: wallet, payee, amountOs: price.amountOs, blockNumber: 8 }),
    getTransaction: hash => ({ hash, status: 'confirmed', blockNumber: 8, content: { from: wallet, from_ed25519_address: wallet, nonce: 7 } }),
  };
  function open() {
    const db = new DatabaseSync(join(dir, 'orders.sqlite'));
    db.exec('PRAGMA synchronous = EXTRA');
    db.exec(PURCHASE_STATE_SCHEMA);
    const store = createSqlitePurchaseStore(), coordinates = createCoordinateStore({ db });
    const ops = createPurchaseOperations({ db, store, handoffSecret: 'TEST-local-only-'.repeat(3), handoffTtlMs: 600000 });
    const protocol = createProtocolPurchases({ db, ops, coordinates, chain, store });
    const service = createPurchaseService({
      db, ops, coordinates, chain, store, feeCeilingOs: '18000000000',
      config: { nonceSlotProof, demAmountEncoding: 'os-string', publicOrigin: 'https://test.invalid',
        purchaseLimits: { maxUnpaidPerAccount: 2, maxUnpaidPerWallet, maxStartsPerHour: 5 } },
      accounts: { listWallets: () => [{ address: wallet }] },
      verifier: { verify: () => ({ transactable: true, checks: [], evidence: { chainMode: domain.mode }, contentHash, payee, price, anchor: {} }) },
      purposes: { APPROVE_PURCHASE: 'TEST-approval' },
      challenges: { issue: () => ++w.issued, verifyAndConsume: () => assert.fail('unexpected approval') },
      protocol: {
        available: true, supportsMode: () => true, prepareTerms: () => ({ terms: native, state: protocolState() }),
        planRequest: async operation => ({ operation, request: await protocol.signRequest(operation) }),
        recheck: operation => operation, recheckCommitment() {}, assertSellerReceiptReservation() {},
        withNativePaymentLane: (operation, work) => work(), nativePaymentTermsCancelled: () => false,
      },
    });
    Object.assign(w, { db, ops, coordinates, service, protocol, chain });
  }
  open();
  t.after(() => { w.db.close(); rmSync(dir, { recursive: true, force: true }); });
  for (const id of [accountId, 'TEST-other']) {
    w.db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run(id, 'TEST', id, new Date().toISOString());
  }
  w.restart = () => { if (reopen) { w.db.close(); open(); } };
  w.prepare = options => w.service.prepare({ ...request, ...options });
  w.auth = id => ({ operationId: id, token: w.ops.handoffTokenFor(id) });
  w.ack = (id, ...operationIds) => {
    let reviewedOrders;
    try { reviewedOrders = createPaidOrderCheck(w).list(w.get(id)); }
    catch (error) {
      // Still exercise the service's own refusal when the fixture is unreadable.
      if (error.code !== 'open_paid_order_unknown') throw error;
    }
    return w.service.acknowledgePaidOrders({ ...w.auth(id), operationIds }, reviewedOrders);
  };
  w.plan = id => w.service.agreementPlan(w.auth(id));
  w.handoff = id => w.service.prepareHandoff(w.auth(id));
  w.get = id => w.ops.get(accountId, id);
  return w;
}

function bindTransfer({ chain }, to = payee) {
  const transaction = chain.getTransaction;
  chain.getTransaction = hash => {
    const body = transaction(hash);
    return { ...body, content: { ...body.content, to, amount: price.amountOs } };
  };
  chain.observeTransfer = hash => withTransaction({ status: 'included', execution: 'executed', nonce: 7,
    txHash: hash, payer: wallet, payee: to, amountOs: price.amountOs, blockNumber: 8 }, chain.getTransaction(hash));
}

function previous(w, key, status = 'settled_verified', options = {}) {
  const buyer = { accountId: options.accountId ?? accountId, wallet: options.wallet ?? wallet };
  const terms = { buyer, seller: { claim: options.seller ?? seller, payee }, listing: { listingId: options.listingId ?? listingId, version: 1, contentHash },
    protocol: options.native === false ? {} : native, domain, network: domain.network, rail: domain.rail, price };
  const { operation: { id } } = w.ops.createIdempotent({ accountId: buyer.accountId, idempotencyKey: key, request: { key }, kind: 'purchase',
    status, terms, termsHash: hashOf(terms), state: { protocol: { stage: options.stage ?? 'seller-committed' } }, expiresAt: new Date().toISOString() });
  if (options.coordinates !== false) {
    w.coordinates.save({ operationId: id, kind: 'dem-transfer', network: domain.network, from: buyer.wallet, nonceFence: 6, expectedNonce: 7, target: payee, amountOs: price.amountOs, payload: {} });
    if (status === 'settled_verified') {
      const hash = hashOf(key);
      w.coordinates.reportHash(id, hash);
      w.coordinates.recordObservation(id, { txHash: hash }, true);
    }
  }
  return id;
}

function cancelled(w, options) {
  const id = previous(w, options?.key ?? 'TEST-journal', 'payment_handoff', options);
  w.ops.record(id, 'payment_handoff', { expectedNonce: 7 });
  w.ops.transition(id, 'payment_handoff', 'cancelled', { data: { nonceFence: 6, reason: 'TEST-journal-close' } });
  return id;
}

const warning = (promise, ids, code = 'open_paid_order') => assert.rejects(promise, error => {
  assert.equal(error.code, code);
  assert.deepEqual(error.details.openPaidOrders.map(order => order.operationId), ids);
  return true;
});

for (const reopen of [false, true]) {
  const mode = reopen ? 'after reopening the store' : 'on the same connection';

  test(`the first purchase needs no acknowledgement and other Listings, sellers and verified deliveries stay separate ${mode}`, async t => {
    const w = world(t, reopen);
    previous(w, 'TEST-listing', undefined, { listingId: 'TEST-separate' });
    previous(w, 'TEST-seller', undefined, { seller: 'TEST-separate' });
    previous(w, 'TEST-finished', undefined, { stage: 'delivery-ready' });
    previous(w, 'TEST-unrelated', undefined, { accountId: 'TEST-other', wallet: other });
    w.restart();
    const { operation, openPaidOrders } = await w.prepare();
    assert.deepEqual(openPaidOrders, []);
    assert.equal((await w.plan(operation.id)).request.agreementMessage, 'TEST-agreement');
    const { id } = operation;
    w.ops.transition(id, 'agreement_pending', 'approved');
    assert.equal((await w.handoff(id)).expectedNonce, 7);
    assert.equal((await w.handoff(id)).payload, null);
  });

  test(`a paid earlier version needs a separate token-bound acknowledgement for the exact list ${mode}`, async t => {
    const w = world(t, reopen);
    const older = previous(w, 'TEST-older');
    const sameWallet = previous(w, 'TEST-wallet', 'payment_mismatch', { accountId: 'TEST-other' });
    w.restart();
    const ids = [older, sameWallet];
    const { operation: { id }, openPaidOrders } = await w.prepare({ operationIds: ids });
    assert.deepEqual(openPaidOrders, [
      { operationId: older, listingId, version: 1, payment: 'paid', paidAt: w.coordinates.get(older).verifiedAt, txHash: hashOf('TEST-older') },
      { operationId: sameWallet, listingId, version: 1, payment: 'mismatch', paidAt: null, txHash: null },
    ]);
    assert.deepEqual((await w.prepare()).openPaidOrders, openPaidOrders);
    await warning(w.plan(id), ids);
    await assert.rejects(w.service.acknowledgePaidOrders({ accountId, operationId: id, operationIds: ids }), { code: 'not_found' });
    for (const wrong of [[], [older], [older, older], [...ids, id]]) await warning(w.ack(id, ...wrong), ids);
    await w.ack(id, ...ids);
    w.restart();
    assert.equal((await w.plan(id)).request.agreementMessage, 'TEST-agreement');
    const newer = previous(w, 'TEST-newer');
    w.restart();
    await warning(w.plan(id), [...ids, newer]);
    await warning(w.ack(id, ...ids), [...ids, newer]);
    w.ops.transition(id, 'agreement_pending', 'awaiting_approval');
    await warning(w.service.issueApprovalChallenge({ ...w.auth(id), address: wallet }), [...ids, newer]);
    assert.equal(w.issued, 0);
    await w.ack(id, ...ids, newer);
    assert.equal(await w.service.issueApprovalChallenge({ ...w.auth(id), address: wallet }), 1);
    const later = previous(w, 'TEST-later');
    w.restart();
    await warning(w.service.approve(w.auth(id)), [...ids, newer, later]);
  });

  for (const status of ['payment_handoff', 'broadcast_reported', 'payment_uncertain']) {
    test(`${status} holds the same wallet and includes the orders ${mode}`, async t => {
      const w = world(t, reopen);
      const older = previous(w, 'TEST-old', status);
      w.restart();
      await warning(w.prepare(), [older], 'unresolved_payment');
      assert.equal(w.ops.findByKey(accountId, 'purchase', request.idempotencyKey), null);
    });

    test(`${status} on another wallet requires a fresh acknowledgement when paid ${mode}`, async t => {
      const w = world(t, reopen);
      const older = previous(w, 'TEST-old', status, { wallet: other });
      w.restart();
      const { operation: { id }, openPaidOrders } = await w.prepare();
      assert.equal(openPaidOrders[0].payment, 'unknown');
      await warning(w.plan(id), [older]);
      await w.ack(id, older);
      w.ops.transition(older, status, 'settled_verified', { data: { txHash } });
      w.restart();
      await warning(w.plan(id), [older]);
      assert.equal((await w.prepare()).openPaidOrders[0].payment, 'paid');
    });
  }

  test(`a cancelled transfer on another wallet stays visible and can settle after acknowledgement ${mode}`, async t => {
    const w = world(t, reopen);
    const older = cancelled(w, { wallet: other });
    w.restart();
    const { operation: { id }, openPaidOrders } = await w.prepare();
    assert.equal(openPaidOrders[0].payment, 'unknown');
    await warning(w.plan(id), [older]);
    await w.ack(id, older);
    w.restart();
    assert.equal((await w.plan(id)).request.agreementMessage, 'TEST-agreement');
    w.ops.transition(older, 'cancelled', 'settled_verified', { data: { txHash } });
    w.restart();
    await warning(w.plan(id), [older]);
  });

  test(`a cancelled non-native transfer stays visible for review ${mode}`, async t => {
    const w = world(t, reopen);
    const older = cancelled(w, { native: false });
    w.restart();
    const { operation: { id }, openPaidOrders } = await w.prepare();
    assert.equal(openPaidOrders[0].payment, 'unknown');
    await warning(w.plan(id), [older]);
  });

  test(`a missing coordinate does not clear a recorded handoff ${mode}`, async t => {
    const w = world(t, reopen);
    const older = cancelled(w);
    w.db.prepare('DELETE FROM write_coordinates WHERE operation_id = ?').run(older);
    w.restart();
    const { operation: { id }, openPaidOrders } = await w.prepare();
    assert.equal(openPaidOrders[0].payment, 'unknown');
    await warning(w.plan(id), [older]);
  });

  test(`a cancellation before handoff and a checked failed execution need no acknowledgement ${mode}`, async t => {
    const w = world(t, reopen);
    const unissued = previous(w, 'TEST-unissued', 'approved', { coordinates: false });
    assert.equal((await w.service.cancel({ accountId, operationId: unissued })).cancelled, true);
    const failed = previous(w, 'TEST-failed', 'payment_uncertain');
    w.coordinates.reportHash(failed, txHash);
    w.coordinates.recordObservation(failed, { txHash, txStatus: 'failed' }, false);
    w.ops.record(failed, 'payment_failure_checked', { txHash, nonceFence: 6 });
    w.ops.transition(failed, 'payment_uncertain', 'cancelled', { data: { txHash, nonceFence: 6 } });
    w.fence = 7;
    w.restart();
    assert.deepEqual((await w.prepare()).openPaidOrders, []);
  });

  test(`an unreadable number at preparation retains the warning and the nonce refusal ${mode}`, async t => {
    const w = world(t, reopen);
    const older = cancelled(w);
    w.fence = null;
    w.restart();
    await warning(w.prepare(), [older], 'anchor_nonce_unavailable');
    assert.equal(w.ops.findByKey(accountId, 'purchase', request.idempotencyKey), null);
  });

  for (const fence of [7, undefined]) {
    test(`a cancelled transfer at the same number is shown if the handoff number is ${fence === 7 ? 'different' : 'unreadable'} ${mode}`, async t => {
      const w = world(t, reopen);
      const older = cancelled(w);
      const { operation: { id }, openPaidOrders } = await w.prepare();
      assert.deepEqual(openPaidOrders.map(order => order.operationId), [older]);
      assert.deepEqual((await w.prepare()).openPaidOrders, openPaidOrders);
      await warning(w.plan(id), [older]);
      await w.ack(id, older);
      assert.equal((await w.plan(id)).request.agreementMessage, 'TEST-agreement');
      w.ops.transition(id, 'agreement_pending', 'approved');
      const later = cancelled(w, { key: 'TEST-later' });
      w.restart();
      w.fence = fence;
      await warning(w.handoff(id), [older, later]);
      assert.equal(w.coordinates.get(id), null);
      await w.ack(id, older, later);
      w.restart();
      if (fence === 7) assert.equal((await w.handoff(id)).expectedNonce, 8);
      else await assert.rejects(w.handoff(id), { code: 'nonce_readback_unavailable' });
    });
  }

  test(`a late payment at the shared number settles only the cancelled order ${mode}`, async t => {
    const w = world(t, reopen);
    bindTransfer(w);
    const older = cancelled(w);
    const { operation: { id } } = await w.prepare();
    w.ops.transition(id, 'agreement_pending', 'approved');
    w.restart();
    await warning(w.handoff(id), [older]);
    await w.ack(id, older);
    assert.equal((await w.handoff(id)).expectedNonce, 7);
    const result = await w.service.verifyDeal({ accountId, operationId: older, txHash });
    assert.equal(result.verification.outcome, 'verified');
    w.restart();
    const oldOrder = w.service.status(accountId, older), next = w.service.status(accountId, id);
    assert.equal(oldOrder.operation.status, 'settled_verified');
    assert.equal(oldOrder.coordinates.reportedTxHash, txHash);
    assert.equal(next.operation.status, 'payment_handoff');
    assert.equal(next.coordinates.observation?.supersededBy, undefined);
    assert.ok(!next.next.includes(older));
    assert.equal(next.coordinates.verifiedAt, null);
    for (const order of [oldOrder, next]) assert.doesNotMatch(order.next, /nothing was paid/i);
    await warning(w.prepare({ idempotencyKey: 'TEST-blocked' }), [older, id], 'unresolved_payment');
  });

  test(`an unreadable order refuses preparation without saving and leaves reads and cancellation available ${mode}`, async t => {
    const w = world(t, reopen);
    const older = previous(w, 'TEST-old');
    const pending = previous(w, 'TEST-unpaid', 'approved', { coordinates: false, wallet: other });
    w.db.prepare("UPDATE operations SET state = '{' WHERE id = ?").run(older);
    w.restart();
    await assert.rejects(w.prepare(), { code: 'open_paid_order_unknown' });
    assert.equal(w.ops.findByKey(accountId, 'purchase', request.idempotencyKey), null);
    assert.equal(w.service.status(accountId, pending).operation.status, 'approved');
    assert.equal((await w.service.cancel({ accountId, operationId: pending })).cancelled, true);
  });
}

test('a cancelled payment verified during review needs a new decision before signing', async t => {
  const w = world(t, true), earlier = cancelled(w);
  const { operation: { id }, openPaidOrders } = await w.prepare();
  const review = { ...w.auth(id), operationIds: [earlier] };
  assert.equal(openPaidOrders[0].payment, 'unknown');
  bindTransfer(w);
  const result = await w.service.verifyDeal({ accountId, operationId: earlier, txHash });
  assert.equal(result.verification.outcome, 'verified');
  w.restart();
  const paid = [{ ...openPaidOrders[0], payment: 'paid', paidAt: w.coordinates.get(earlier).verifiedAt, txHash }];
  const before = w.ops.history(id);
  await assert.rejects(w.service.acknowledgePaidOrders(review, openPaidOrders), error => {
    assert.equal(error.code, 'open_paid_order');
    assert.deepEqual(error.details.openPaidOrders, paid);
    return true;
  });
  assert.deepEqual(w.ops.history(id), before);
  assert.equal(w.get(id).state.acknowledgedPaidOrders, undefined);
  await warning(w.plan(id), [earlier]);
  assert.equal(w.coordinates.get(id), null);
  assert.equal(w.get(earlier).status, 'settled_verified');

  const refreshed = (await w.prepare()).openPaidOrders;
  assert.deepEqual(refreshed, paid);
  await w.service.acknowledgePaidOrders(review, refreshed);
  assert.deepEqual(w.get(id).state.acknowledgedPaidOrders, paid);
  assert.equal(w.ops.history(id).filter(event => event.type === 'paid_orders_acknowledged').length, 1);
  assert.equal((await w.plan(id)).request.agreementMessage, 'TEST-agreement');
  w.db.prepare("UPDATE operations SET terms = json_set(terms, '$.listing.version', 2) WHERE id = ?").run(earlier);
  await warning(w.plan(id), [earlier]);
  assert.equal(w.coordinates.get(id), null);
});

test('the full ordered review is required even with every purchase number', async t => {
  const w = world(t, false);
  const ids = [previous(w, 'TEST-first'), previous(w, 'TEST-second')];
  const { operation: { id }, openPaidOrders } = await w.prepare();
  const review = { ...w.auth(id), operationIds: ids };
  const [first, second] = openPaidOrders;
  for (const shown of [undefined, [first], [second, first], ...Object.keys(first).map(field => {
    const row = { ...first };
    delete row[field];
    return [row, second];
  })]) {
    await warning(w.service.acknowledgePaidOrders(review, shown), ids);
  }
  assert.equal(w.get(id).state.acknowledgedPaidOrders, undefined);
  assert.equal(w.ops.history(id).some(event => event.type === 'paid_orders_acknowledged'), false);
});

test('an unreadable order at review leaves the existing handoff and guard hold intact', async t => {
  const w = world(t, true), earlier = cancelled(w);
  const { operation: { id }, openPaidOrders } = await w.prepare();
  const review = { ...w.auth(id), operationIds: [earlier] };
  w.ops.transition(id, 'agreement_pending', 'approved');
  await w.service.acknowledgePaidOrders(review, openPaidOrders);
  await w.handoff(id);
  w.coordinates.reportHash(earlier, txHash);
  await warning(w.service.acknowledgePaidOrders(review, openPaidOrders), [earlier]);
  const refreshed = (await w.prepare()).openPaidOrders;
  assert.equal(refreshed[0].txHash, txHash);
  const held = () => [w.get(id), w.ops.history(id), w.coordinates.get(id), w.ops.history(earlier), w.coordinates.get(earlier)];
  const before = held();
  w.db.prepare("UPDATE operations SET terms = json_remove(terms, '$.listing.version') WHERE id = ?").run(earlier);
  w.restart();
  await assert.rejects(w.service.acknowledgePaidOrders(review, refreshed), { code: 'open_paid_order_unknown' });
  assert.throws(() => createPaidOrderCheck(w).check(w.get(id)), { code: 'open_paid_order_unknown' });
  assert.deepEqual(held(), before);
  assert.equal(w.get(earlier).status, 'cancelled');
});

test('an owner cancellation keeps the payment open until its own proof', async t => {
  const w = world(t, true, 'account');
  const earlier = previous(w, 'TEST-owner', 'payment_handoff', { native: false });
  w.ops.transition(earlier, 'payment_handoff', 'cancelled', { data: { nonceFence: 6, reason: 'cancelled by account owner' } });
  const proved = previous(w, 'TEST-slot', 'payment_handoff', { native: false });
  w.fence = 7;
  w.chain.findTransferAtNonce = () => ({ status: 'found', hash: txHash });
  bindTransfer(w, wallet);
  const answer = await w.service.cancel({ accountId, operationId: proved });
  assert.equal(answer.cancelled, false);
  assert.equal(answer.slotTxHash, txHash);
  w.restart();
  assert.equal(w.get(proved).status, 'payment_uncertain');
  assert.equal(w.ops.history(proved).at(-1).data.consumedBy, undefined);
  await warning(w.prepare(), [earlier, proved], 'unresolved_payment');
  w.ops.transition(proved, 'payment_uncertain', 'cancelled', { data: { nonceFence: 6, consumedBy: txHash } });
  w.restart();
  const { operation, openPaidOrders } = await w.prepare();
  assert.deepEqual(openPaidOrders.map(order => order.operationId), [earlier, proved]);
  await warning(w.plan(operation.id), [earlier, proved]);
});

test('a fixed payment number preserves the exact acknowledgement alongside a paid order', async t => {
  const w = world(t, true);
  const paid = previous(w, 'TEST-paid', 'settled_verified', { wallet: other });
  const held = cancelled(w);
  const { operation: { id } } = await w.prepare();
  await warning(w.plan(id), [paid, held]);
  await w.ack(id, paid, held);
  w.ops.transition(id, 'agreement_pending', 'approved');
  w.restart();
  assert.equal((await w.handoff(id)).expectedNonce, 7);
  assert.equal((await w.handoff(id)).payload, null);
});

test('the wallet guard accepts the remaining unchanged orders and requires review of changes', async t => {
  const w = world(t, true);
  const first = previous(w, 'TEST-first'), second = previous(w, 'TEST-second', 'payment_mismatch');
  const { operation: { id } } = await w.prepare();
  await w.ack(id, first, second);
  w.ops.transition(first, 'settled_verified', 'settled_verified', { state: { protocol: { stage: 'delivered' } } });
  await warning(w.plan(id), [second]);
  await w.ack(id, second);
  const third = previous(w, 'TEST-third');
  await w.ack(id, second, third);
  w.ops.transition(id, 'agreement_pending', 'approved');
  assert.equal((await w.handoff(id)).expectedNonce, 7);
  w.ops.transition(third, 'settled_verified', 'settled_verified', { state: { protocol: { stage: 'delivered' } } });
  w.restart();
  const guard = () => createPaidOrderCheck(w).check(w.get(id));
  assert.doesNotThrow(guard);
  w.coordinates.reportHash(second, txHash);
  assert.throws(guard, { code: 'open_paid_order' });
  const added = previous(w, 'TEST-added');
  await warning(w.ack(id, second), [second, added]);
  await w.ack(id, second, added);
  assert.doesNotThrow(guard);
  assert.equal((await w.handoff(id)).payload, null);
});

for (const status of ['cancelled', 'expired', 'settled_verified', 'payment_handoff', 'payment_uncertain', 'broadcast_reported', 'superseded']) {
  test(`a ${status} purchase retains its state and history on an acknowledgement request`, async t => {
    const w = world(t, false);
    const earlier = previous(w, 'TEST-paid', 'settled_verified', { wallet: other });
    const id = previous(w, 'TEST-current', status);
    if (status === 'payment_handoff') {
      const { operation } = await w.ack(id, earlier);
      assert.equal(operation.status, status);
      assert.deepEqual(operation.state.acknowledgedPaidOrders.map(order => order.operationId), [earlier]);
      w.ops.transition(id, status, status, { state: { protocol: { ...operation.state.protocol, nativePaymentLaneIssued: true } } });
    }
    const row = w.get(id), events = w.ops.history(id);
    await assert.rejects(w.ack(id, earlier), { code: 'invalid_state' });
    assert.deepEqual(w.get(id), row);
    assert.deepEqual(w.ops.history(id), events);
  });
}

test('review saves elapsed approval expiry and requires a native Agreement', async t => {
  const w = world(t, true);
  const earlier = previous(w, 'TEST-paid');
  const elapsed = previous(w, 'TEST-elapsed', 'awaiting_approval', { coordinates: false });
  const legacy = previous(w, 'TEST-other', 'approved', { native: false, coordinates: false });
  const events = w.ops.history(legacy);
  await assert.rejects(w.ack(elapsed, earlier), { code: 'invalid_state' });
  await assert.rejects(w.ack(legacy, earlier), { code: 'agreement_required' });
  w.restart();
  assert.equal(w.get(elapsed).status, 'expired');
  assert.equal(w.get(elapsed).state.acknowledgedPaidOrders, undefined);
  assert.deepEqual(w.ops.history(legacy), events);
});

for (const conflict of [false, true]) {
  test(`prepare rechecks the key under the write lock for a concurrent ${conflict ? 'conflict' : 'replay'}`, async t => {
    const w = world(t, false);
    const waiting = Promise.withResolvers(), resume = Promise.withResolvers();
    w.chain.getAddressNonce = () => { waiting.resolve(); return resume.promise; };
    const second = w.prepare({ version: conflict ? 3 : request.version });
    await waiting.promise;
    w.chain.getAddressNonce = () => w.fence;
    const { operation } = await w.prepare();
    const blocking = previous(w, 'TEST-blocking', 'payment_handoff');
    resume.resolve(w.fence);
    if (conflict) await assert.rejects(second, { code: 'idempotency_conflict' });
    else {
      const replay = await second;
      assert.equal(replay.operation.id, operation.id);
      assert.equal(replay.created, false);
      assert.deepEqual(replay, await w.prepare());
    }
    await warning(w.plan(operation.id), [blocking], 'unresolved_payment');
  });
}

test('a cancellation without a fence uses the recorded purchase history', async t => {
  const w = world(t, true);
  const ready = previous(w, 'TEST-ready', 'approved', { coordinates: false });
  w.ops.transition(ready, 'approved', 'cancelled');
  const sent = previous(w, 'TEST-sent', 'approved', { coordinates: false });
  w.ops.transition(sent, 'approved', 'payment_handoff');
  w.ops.transition(sent, 'payment_handoff', 'cancelled');
  const unknown = previous(w, 'TEST-no-end', 'cancelled', { coordinates: false });
  w.restart();
  assert.deepEqual((await w.prepare()).openPaidOrders.map(order => order.operationId), [sent, unknown]);
});

test('a journal cancellation with a reason and fence alone remains visible', async t => {
  const w = world(t, true);
  const id = previous(w, 'TEST-source', 'payment_handoff');
  const reason = 'native payment cancelled before issue; chain nonce and source journal show nothing sent, and the source refuses this transfer';
  w.ops.transition(id, 'payment_handoff', 'cancelled', { data: { reason, nonceFence: 6 } });
  w.fence = 7;
  w.restart();
  const result = await w.prepare();
  assert.deepEqual(result.openPaidOrders.map(order => order.operationId), [id]);
  await warning(w.plan(result.operation.id), [id]);
});

for (const field of ['buyer', 'listing', 'seller']) {
  test(`an unreadable ${field} on a matching order refuses review and preparation`, async t => {
    const w = world(t, true);
    const { operation: { id } } = await w.prepare();
    const earlier = previous(w, 'TEST-paid', 'settled_verified', { wallet: other });
    w.db.prepare('UPDATE operations SET terms = json_remove(terms, ?) WHERE id = ?').run(`$.${field}`, earlier);
    w.restart();
    await assert.rejects(w.ack(id, earlier), { code: 'open_paid_order_unknown' });
    await assert.rejects(w.prepare(), { code: 'open_paid_order_unknown' });
    await assert.rejects(w.plan(id), { code: 'open_paid_order_unknown' });
    assert.equal(w.get(id).state.acknowledgedPaidOrders, undefined);
  });
}

test('an unreadable order list leaves payment reporting and settlement available', async t => {
  const w = world(t, true);
  bindTransfer(w);
  const { operation: { id } } = await w.prepare();
  w.ops.transition(id, 'agreement_pending', 'approved');
  assert.equal((await w.handoff(id)).expectedNonce, 7);
  const earlier = previous(w, 'TEST-paid', 'settled_verified', { wallet: other });
  w.db.prepare("UPDATE operations SET state = '{' WHERE id = ?").run(earlier);
  w.restart();
  await assert.rejects(w.prepare(), { code: 'open_paid_order_unknown' });
  assert.equal((await w.handoff(id)).payload, null);
  const result = await w.service.reportWalletResult({ ...w.auth(id), txHash });
  assert.equal(result.verification.outcome, 'verified');
  assert.equal(w.service.status(accountId, id).operation.status, 'settled_verified');
});

test('an unresolved wallet still names its blocker when the order list cannot be read', async t => {
  const w = world(t, true);
  const pending = previous(w, 'TEST-pending', 'payment_handoff');
  const earlier = previous(w, 'TEST-paid', 'settled_verified', { wallet: other });
  w.db.prepare("UPDATE operations SET state = '{' WHERE id = ?").run(earlier);
  w.restart();
  await assert.rejects(w.prepare(), error => {
    assert.equal(error.code, 'unresolved_payment');
    assert.deepEqual(error.details, { operationId: pending, status: 'payment_handoff' });
    assert.equal(error.cause.code, 'open_paid_order_unknown');
    return true;
  });
  assert.equal(w.ops.findByKey(accountId, 'purchase', request.idempotencyKey), null);
});

test('a payment first reported after approval stays open until the service is verified', async t => {
  const w = world(t, true);
  bindTransfer(w);
  const { operation: { id } } = await w.prepare();
  w.ops.transition(id, 'agreement_pending', 'approved');
  assert.equal((await w.handoff(id)).expectedNonce, 7);
  w.db.prepare('UPDATE operations SET expires_at = ? WHERE id = ?').run(new Date(Date.now() - 1).toISOString(), id);
  w.restart();
  const next = { idempotencyKey: 'TEST-next' };
  await warning(w.prepare(next), [id], 'unresolved_payment');
  const result = await w.service.reportWalletResult({ ...w.auth(id), txHash });
  assert.equal(result.verification.outcome, 'verified');
  const before = w.ops.history(id);
  const { openPaidOrders } = await w.prepare(next);
  assert.deepEqual(openPaidOrders.map(order => [order.operationId, order.payment, order.txHash]), [[id, 'paid', txHash]]);
  assert.deepEqual(w.ops.history(id), before);
  const protocol = { ...w.get(id).state.protocol, stage: 'delivery-ready' };
  w.ops.transition(id, 'settled_verified', 'settled_verified', { state: { protocol } });
  assert.deepEqual((await w.prepare(next)).openPaidOrders, []);
});

test('the saved signing status and the open order list use the same handoff independently', async t => {
  const w = world(t, true);
  const { operation: { id } } = await w.prepare();
  const otherOrder = previous(w, 'TEST-other-wallet', 'payment_handoff', { wallet: other });
  assert.doesNotThrow(() => assertSigningStatus(w.get(id).status, false));
  assert.doesNotThrow(() => assertSigningStatus(w.get(otherOrder).status, true));
  await warning(w.plan(id), [otherOrder]);
  w.ops.transition(otherOrder, 'payment_handoff', 'broadcast_reported');
  w.restart();
  assert.throws(() => assertSigningStatus(w.get(otherOrder).status, true), { code: 'approval_scope_changed' });
  assert.deepEqual((await w.prepare()).openPaidOrders.map(order => [order.operationId, order.payment]), [[otherOrder, 'unknown']]);
  await warning(w.plan(id), [otherOrder]);
});

test('a cancelled payment stays visible until its consumer is confirmed for the handoff', async t => {
  const w = world(t, true);
  const old = previous(w, 'TEST-awaiting-confirmation', 'payment_handoff');
  w.ops.record(old, 'payment_nonce_used', { nonce: 7 });
  w.ops.transition(old, 'payment_handoff', 'cancelled', { data: { nonce: 7, nonceFence: 6, consumedBy: txHash } });
  w.restart();
  const { operation, openPaidOrders } = await w.prepare();
  assert.deepEqual(openPaidOrders.map(order => [order.operationId, order.payment]), [[old, 'unknown']]);
  await warning(w.plan(operation.id), [old]);
});

test('a saved consumer needs the cancelled transfer’s number', async t => {
  const w = world(t, true);
  const old = previous(w, 'TEST-missing-number', 'payment_handoff');
  w.ops.transition(old, 'payment_handoff', 'cancelled', { data: { consumedBy: txHash, nonceFence: null } });
  w.db.prepare('DELETE FROM write_coordinates WHERE operation_id = ?').run(old);
  w.restart();
  assert.deepEqual((await w.prepare()).openPaidOrders.map(order => [order.operationId, order.payment]), [[old, 'unknown']]);
});

test('review reports an unreadable settlement event when coordinates are absent', async t => {
  const w = world(t, true);
  const old = previous(w, 'TEST-event', 'payment_handoff', { coordinates: false });
  w.ops.transition(old, 'payment_handoff', 'settled_verified', { data: { txHash } });
  w.db.prepare("UPDATE operation_events SET data = 'null' WHERE operation_id = ? AND type = 'settled_verified'").run(old);
  w.restart();
  await assert.rejects(w.prepare(), { code: 'open_paid_order_unknown' });
  assert.equal(w.ops.findByKey(accountId, 'purchase', request.idempotencyKey), null);
});

for (const field of ['seller.claim', 'listing.listingId']) {
  test(`an empty ${field} on an account order refuses preparation and review`, async t => {
    const w = world(t, true, undefined, 2);
    const { operation: { id } } = await w.prepare();
    const old = previous(w, 'TEST-empty', 'settled_verified', { wallet: other });
    w.db.prepare("UPDATE operations SET terms = json_set(terms, ?, '') WHERE id = ?").run(`$.${field}`, old);
    w.restart();
    await assert.rejects(w.prepare({ idempotencyKey: 'TEST-next' }), { code: 'open_paid_order_unknown' });
    assert.equal(w.ops.findByKey(accountId, 'purchase', 'TEST-next'), null);
    await assert.rejects(w.ack(id, old), { code: 'open_paid_order_unknown' });
    assert.equal(w.get(id).state.acknowledgedPaidOrders, undefined);
  });
}

test('the anchor nonce refusal keeps its cause when the order list cannot be read', async t => {
  const w = world(t, false);
  const old = previous(w, 'TEST-unreadable');
  w.db.prepare("UPDATE operations SET state = '{' WHERE id = ?").run(old);
  const cause = new Error('TEST-nonce');
  w.chain.getAddressNonce = () => { throw cause; };
  await assert.rejects(w.prepare(), error => {
    assert.equal(error.code, 'anchor_nonce_unavailable');
    assert.equal(error.cause, cause);
    return true;
  });
  assert.equal(w.ops.findByKey(accountId, 'purchase', request.idempotencyKey), null);
});

test('review saves expiry for an elapsed purchase without a native Agreement', async t => {
  const w = world(t, true);
  const earlier = previous(w, 'TEST-paid');
  const id = previous(w, 'TEST-elapsed', 'awaiting_approval', { native: false, coordinates: false });
  await assert.rejects(w.ack(id, earlier), { code: 'agreement_required' });
  w.restart();
  assert.equal(w.get(id).status, 'expired');
  assert.equal(w.get(id).state.acknowledgedPaidOrders, undefined);
  assert.equal(w.ops.history(id).at(-1).type, 'expired');
});

test('only an unrelated account with a separate recorded sender can have unreadable terms outside the review', async t => {
  const w = world(t, true);
  const old = previous(w, 'TEST-corrupt', 'settled_verified', { accountId: 'TEST-other', wallet: other });
  const held = previous(w, 'TEST-held', 'payment_handoff', { accountId: 'TEST-other', wallet: other });
  w.db.prepare("UPDATE operations SET terms = '{' WHERE id IN (?, ?)").run(old, held);
  w.restart();
  assert.deepEqual((await w.prepare()).openPaidOrders, []);
  w.db.prepare('UPDATE write_coordinates SET from_address = ? WHERE operation_id = ?').run(wallet, old);
  await assert.rejects(w.prepare(), { code: 'open_paid_order_unknown' });
  w.db.prepare('DELETE FROM write_coordinates WHERE operation_id = ?').run(old);
  await assert.rejects(w.prepare(), { code: 'open_paid_order_unknown' });
  w.db.prepare('UPDATE operations SET account_id = ? WHERE id = ?').run(accountId, held);
  w.db.prepare("UPDATE operations SET status = 'expired' WHERE id = ?").run(old);
  await assert.rejects(w.prepare(), { code: 'open_paid_order_unknown' });
});

test('a cancelled transfer stays visible after payment for another Listing', async t => {
  const w = world(t, true), old = cancelled(w);
  const key = 'TEST-elsewhere', operationId = previous(w, key, 'settled_verified', { listingId: 'TEST-elsewhere' });
  const record = { operationId, from: wallet, network: domain.network, nonce: 7, txHash: hashOf(key) };
  w.coordinates.recordWalletNonceConsumption({ ...record, nonce: 8 });
  w.coordinates.recordWalletNonceConsumption({ ...record, txHash });
  assert.deepEqual((await w.prepare()).openPaidOrders.map(order => order.operationId), [old]);
  w.coordinates.recordWalletNonceConsumption(record);
  w.restart();
  assert.deepEqual((await w.prepare()).openPaidOrders.map(order => order.operationId), [old]);
  assert.equal(w.get(old).status, 'cancelled');
});

test('a missing Listing version leaves the order unreadable', async t => {
  const w = world(t, false), old = previous(w, 'TEST-version');
  w.db.prepare("UPDATE operations SET terms = json_remove(terms, '$.listing.version') WHERE id = ?").run(old);
  await assert.rejects(w.prepare(), { code: 'open_paid_order_unknown' });
  assert.equal(w.ops.findByKey(accountId, 'purchase', request.idempotencyKey), null);
});

test('a cancellation with no transfer or creation record still appears for review', async t => {
  const w = world(t, false), old = previous(w, 'TEST-incomplete', 'approved', { coordinates: false });
  w.ops.transition(old, 'approved', 'cancelled');
  w.db.prepare("DELETE FROM operation_events WHERE operation_id = ? AND type = 'created'").run(old);
  assert.deepEqual((await w.prepare()).openPaidOrders.map(order => order.operationId), [old]);
});

test('a handoff requires review even with matching native payment coordinates and chain terms', async t => {
  const w = world(t, false), old = cancelled(w);
  const { operation: { id } } = await w.prepare();
  w.ops.transition(id, 'agreement_pending', 'approved');
  const terms = w.get(old).terms;
  for (const [field, value] of [
    ['domain.chainIdentity', txHash], ['domain.mode', 'simulated-fixture'], ['network', 'TEST-other'],
    ['rail', 'TEST-other'], ['protocol.nativePayment', 'TEST-other'], ['buyer.wallet', other],
  ]) {
    w.db.prepare('UPDATE operations SET terms = json_set(?, ?, ?) WHERE id = ?').run(JSON.stringify(terms), '$.' + field, value, old);
    await warning(w.handoff(id), [old]);
    assert.equal(w.coordinates.get(id), null);
  }
  w.db.prepare('UPDATE operations SET terms = ? WHERE id = ?').run(JSON.stringify(terms), old);
  w.db.prepare("UPDATE write_coordinates SET kind = 'TEST-other' WHERE operation_id = ?").run(old);
  await warning(w.handoff(id), [old]);
  w.db.prepare("UPDATE write_coordinates SET kind = 'dem-transfer' WHERE operation_id = ?").run(old);
  await warning(w.handoff(id), [old]);
  await w.ack(id, old);
  assert.equal((await w.handoff(id)).expectedNonce, 7);
});

test('the same wallet in another letter case is recognised and needs review of the cancelled order before handoff', async t => {
  const w = world(t, false), old = cancelled(w, { accountId: 'TEST-other', wallet: other });
  const { operation: { id }, openPaidOrders } = await w.prepare();
  assert.deepEqual(openPaidOrders, []);
  w.ops.transition(id, 'agreement_pending', 'approved');
  const savedAs = address => {
    w.db.prepare("UPDATE operations SET terms = json_set(terms, '$.buyer.wallet', ?) WHERE id = ?").run(address, old);
    w.db.prepare('UPDATE write_coordinates SET from_address = ? WHERE operation_id = ?').run(address, old);
  };
  const matchesWallet = () => [w.ops.get('TEST-other', old).terms.buyer.wallet, w.coordinates.get(old).from].map(value => sameDemosAddress(value, wallet));
  savedAs('0x' + 'g'.repeat(64));
  assert.deepEqual(matchesWallet(), [false, false]);
  await warning(w.handoff(id), [old]);
  assert.equal(w.coordinates.get(id), null);
  savedAs('0x' + 'A'.repeat(64));
  assert.deepEqual(matchesWallet(), [true, true]);
  await warning(w.handoff(id), [old]);
  assert.equal(w.coordinates.get(id), null);
  await w.ack(id, old);
  assert.equal((await w.handoff(id)).expectedNonce, 7);
});

test('an Agreement create at the payment number counts for the same wallet in any letter case and for no unreadable address', t => {
  const w = world(t, false), old = cancelled(w), create = previous(w, 'TEST-create', 'agreement_rejected', { coordinates: false });
  const writer = claimForAddress(wallet), logicalAddress = finalityCommitmentAddress(JOB), nativeAddress = 'stor-' + 'a'.repeat(40), observedAt = Date.now();
  const proof = { proofVersion: '1', chainIdentity: domain.chainIdentity, writer, operation: 'create', signedTransactionHash: txHash, finalityProofHash: txHash,
    nativeRead: { programName: logicalToStorageProgramName(logicalAddress), valueHash: txHash, observedAt } };
  const receipt = { receiptVersion: '1', substrate: 'demos', finalityProfile: 'demos-bft-confirmed-native-read', state: 'finalized', observationDisposition: 'established',
    logicalAddress, nativeAddress, contentHash, transactionRef: { kind: 'demos-storage-program', value: txHash }, writer, nonce: '7', observedAt,
    blockRef: { id: txHash, height: '5', timestamp: observedAt }, evidence: { kind: 'demos-bft-write-proof-v1', value: Buffer.from(canonicalize(proof)).toString('base64url') } };
  const state = { protocol: { walletAnchorClaimed: true, walletAnchorReceipt: receipt, walletAnchor: { artifactKind: 'Agreement', writer, logicalAddress, receiptContentHash: contentHash } } };
  w.db.prepare('UPDATE operations SET state = ? WHERE id = ?').run(JSON.stringify(state), create);
  w.ops.record(create, 'protocol_wallet_anchor_claimed', { nonce: 7, nativeAddress, logicalAddress, agreementHash: contentHash });
  const { terms } = w.get(old), upper = '0x' + 'A'.repeat(64), unreadable = '0x' + 'g'.repeat(64);
  const used = (sender, createdBy) => {
    w.db.prepare("UPDATE operations SET terms = json_set(terms, '$.buyer.wallet', ?) WHERE id = ?").run(createdBy, create);
    return usedByAgreementCreate(w.db, w.ops, { id: old, transfer: 'dem-transfer', network: domain.network, sender, fence: 6, expected: 7 }, terms);
  };
  assert.deepEqual([used(wallet, wallet), used(upper, wallet), used(wallet, upper)], [true, true, true]);
  assert.deepEqual([used(unreadable, wallet), used(wallet, unreadable), used(other, wallet), used(wallet, other)], [false, false, false, false]);
});

test('a mixed list includes the same-number cancellation in the handoff refusal', async t => {
  const w = world(t, false), old = cancelled(w);
  const { operation: { id } } = await w.prepare();
  w.ops.transition(id, 'agreement_pending', 'approved');
  const paid = previous(w, 'TEST-other-payment', 'settled_verified', { wallet: other });
  await warning(w.handoff(id), [old, paid]);
  assert.equal(w.coordinates.get(id), null);
});

test('a foreign unreadable order follows the recorded wallet across coordinate formats and missing coordinates', async t => {
  const w = world(t, true);
  const old = previous(w, 'TEST-wallet-record', 'settled_verified', { accountId: 'TEST-other', wallet: other });
  w.db.prepare("UPDATE operations SET terms = '{' WHERE id = ?").run(old);
  const sender = w.db.prepare('UPDATE write_coordinates SET kind = ?, from_address = ? WHERE operation_id = ?');
  sender.run('dem-transfer', other.toUpperCase(), old);
  w.restart();
  assert.deepEqual((await w.prepare()).openPaidOrders, []);
  w.db.prepare("UPDATE write_coordinates SET kind = 'other' WHERE operation_id = ?").run(old);
  assert.deepEqual((await w.prepare()).openPaidOrders, []);
  w.db.prepare("UPDATE write_coordinates SET from_address = ? WHERE operation_id = ?").run(wallet.toUpperCase(), old);
  await assert.rejects(w.prepare(), { code: 'open_paid_order_unknown' });
  w.db.prepare('DELETE FROM write_coordinates WHERE operation_id = ?').run(old);
  const consumption = w.db.prepare('INSERT INTO wallet_nonce_consumptions VALUES (?, ?, ?, ?, ?, ?)');
  consumption.run(other, domain.network, 7, hashOf(old), old, new Date().toISOString());
  assert.deepEqual((await w.prepare()).openPaidOrders, []);
  consumption.run(wallet, domain.network, 7, hashOf(old), old, new Date().toISOString());
  await assert.rejects(w.prepare(), { code: 'open_paid_order_unknown' });
});

test('a foreign order table holds whenever any wallet record is unreadable or matches this wallet', async t => {
  const addresses = { own: wallet, other, malformed: wallet.slice(2), missing: null };
  for (const readable of [true, false]) {
    for (const [coordKind, coord] of Object.entries(addresses)) {
      for (const [approvalKind, approval] of Object.entries(addresses)) {
        const w = world(t, true);
        const old = previous(w, `TEST-tbl-${readable}-${coordKind}-${approvalKind}`, 'settled_verified',
          { accountId: 'TEST-other', wallet: other, coordinates: false });
        if (!readable) w.db.prepare("UPDATE operations SET terms = '{' WHERE id = ?").run(old);
        if (coord !== null) {
          w.db.prepare('INSERT INTO write_coordinates (operation_id, kind, network, from_address, nonce_fence, expected_nonce, target, amount_os, payload, payload_hash, saved_at) VALUES (?, ?, ?, ?, 1, 2, ?, ?, ?, ?, ?)')
            .run(old, 'dem-transfer', domain.network, coord, payee, price.amountOs, '{}', hashOf(old), new Date().toISOString());
        }
        if (approval !== null) {
          const cid = `TEST-ch-${old}`, nowIso = new Date().toISOString();
          w.db.prepare('INSERT INTO challenges (id, nonce, purpose, account_id, binding, message, issued_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
            .run(cid, `TEST-n-${old}`, 'approve', 'TEST-other', '{}', 'msg', nowIso, nowIso);
          w.db.prepare('INSERT INTO approvals (id, operation_id, challenge_id, signer_address, terms_hash, signature, approved_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
            .run(`TEST-ap-${old}`, old, cid, approval, hashOf(old), 'sig', nowIso);
        }
        const label = `readable=${readable} coord=${coordKind} approval=${approvalKind}`;
        const foreignOnly = coordKind === 'other' && approvalKind === 'other'
          || coordKind === 'other' && approvalKind === 'missing'
          || coordKind === 'missing' && approvalKind === 'other';
        if (readable || foreignOnly) assert.deepEqual((await w.prepare()).openPaidOrders, [], label);
        else await assert.rejects(w.prepare(), { code: 'open_paid_order_unknown' }, label);
      }
    }
  }
});

test('a foreign order with damaged terms and a non-0x nonce consumption stays held', async t => {
  const w = world(t, true);
  const old = previous(w, 'TEST-nonce-no0x', 'settled_verified', { accountId: 'TEST-other', wallet: other });
  w.db.prepare("UPDATE operations SET terms = '{' WHERE id = ?").run(old);
  w.db.prepare('UPDATE write_coordinates SET from_address = ? WHERE operation_id = ?').run(other, old);
  w.db.prepare('INSERT INTO wallet_nonce_consumptions VALUES (?, ?, ?, ?, ?, ?)').run(wallet.slice(2), domain.network, 7, hashOf(old), old, new Date().toISOString());
  w.restart();
  await assert.rejects(w.prepare(), { code: 'open_paid_order_unknown' });
});

test('an unreadable unpaid foreign order uses write coordinates and holds when neither can be read', async t => {
  const addresses = [['other', other], ['own', wallet], ['malformed', 'not-an-address'], ['missing', null]];
  for (const status of ['agreement_pending', 'awaiting_approval', 'approved', 'payment_handoff']) {
    for (const readable of [true, false]) {
      for (const [coordKind, coord] of addresses) {
        for (const [approvalKind, approval] of addresses) {
          const w = world(t, true);
          const old = previous(w, `TEST-unpaid-${status}-${readable}-${coordKind}-${approvalKind}`, status, { accountId: 'TEST-other', wallet: other, coordinates: false });
          // Each database tests a live unpaid order, even when the full matrix takes over a minute.
          const future = new Date(Date.now() + 60_000).toISOString();
          w.db.prepare('UPDATE operations SET expires_at = ? WHERE id = ?').run(future, old);
          if (!readable) w.db.prepare("UPDATE operations SET terms = '{' WHERE id = ?").run(old);
          if (coord !== null) {
            w.db.prepare('INSERT INTO write_coordinates (operation_id, kind, network, from_address, nonce_fence, expected_nonce, target, amount_os, payload, payload_hash, saved_at) VALUES (?, ?, ?, ?, 1, 2, ?, ?, ?, ?, ?)')
              .run(old, 'dem-transfer', domain.network, coord, payee, price.amountOs, '{}', hashOf(old), new Date().toISOString());
          }
          if (approval !== null) {
            const cid = `TEST-ch-${old}`, nowIso = new Date().toISOString();
            w.db.prepare('INSERT INTO challenges (id, nonce, purpose, account_id, binding, message, issued_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
              .run(cid, `TEST-n-${old}`, 'approve', 'TEST-other', '{}', 'msg', nowIso, nowIso);
            w.db.prepare('INSERT INTO approvals (id, operation_id, challenge_id, signer_address, terms_hash, signature, approved_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
              .run(`TEST-ap-${old}`, old, cid, approval, hashOf(old), 'sig', nowIso);
          }
          const label = `status=${status} readable=${readable} coord=${coordKind} approval=${approvalKind}`;
          assert.ok(Date.parse(future) > Date.now(), label);
          const otherOnly = (coordKind === 'other' && approvalKind === 'other')
            || (coordKind === 'other' && approvalKind === 'missing')
            || (coordKind === 'missing' && approvalKind === 'other');
          const ownOnly = (coordKind === 'own' && approvalKind === 'own')
            || (coordKind === 'own' && approvalKind === 'missing')
            || (coordKind === 'missing' && approvalKind === 'own');
          if (status === 'payment_handoff' && coordKind === 'own') await assert.rejects(w.prepare(), { code: 'unresolved_payment' }, label);
          else if (readable || otherOnly) assert.deepEqual((await w.prepare()).openPaidOrders, [], label);
          else if (ownOnly) await assert.rejects(w.prepare(), { code: 'unpaid_purchase_wallet_limit' }, label);
          else await assert.rejects(w.prepare(), { code: 'open_paid_order_unknown' }, label);
        }
      }
    }
  }
});

test('an unreadable payment_uncertain foreign order without coordinates skips withoutCoordinates when approval names another wallet', async t => {
  const w = world(t, true);
  const old = previous(w, 'TEST-no-coords-json-valid', 'payment_uncertain', { accountId: 'TEST-other', wallet: other, coordinates: false });
  w.db.prepare("UPDATE operations SET terms = '{' WHERE id = ?").run(old);
  const cid = `TEST-ch-${old}`, nowIso = new Date().toISOString();
  w.db.prepare('INSERT INTO challenges (id, nonce, purpose, account_id, binding, message, issued_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(cid, `TEST-n-${old}`, 'approve', 'TEST-other', '{}', 'msg', nowIso, nowIso);
  w.db.prepare('INSERT INTO approvals (id, operation_id, challenge_id, signer_address, terms_hash, signature, approved_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(`TEST-ap-${old}`, old, cid, other, hashOf(old), 'sig', nowIso);
  const closingProtocol = createProtocolPurchases({ db: w.db, ops: w.ops, coordinates: w.coordinates, chain: w.chain, store: createSqlitePurchaseStore(),
    dacsProtocol: { signedLane: () => 'signed', closePayment: () => assert.fail('unexpected closePayment') } });
  closingProtocol.supportsMode = () => true;
  const service = createPurchaseService({
    db: w.db, ops: w.ops, coordinates: w.coordinates, chain: w.chain, store: createSqlitePurchaseStore(), feeCeilingOs: '18000000000',
    config: { demAmountEncoding: 'os-string', publicOrigin: 'https://test.invalid',
      purchaseLimits: { maxUnpaidPerAccount: 2, maxUnpaidPerWallet: 1, maxStartsPerHour: 5 } },
    accounts: { listWallets: () => [{ address: wallet }] },
    verifier: { verify: () => ({ transactable: false, checks: [] }) },
    purposes: { APPROVE_PURCHASE: 'TEST-approval' },
    challenges: { issue: () => ++w.issued, verifyAndConsume: () => assert.fail('unexpected approval') },
    protocol: closingProtocol,
  });
  await assert.rejects(service.prepare(request), { code: 'listing_not_transactable' });
});

test('a foreign order matches the buyer wallet regardless of letter case', async t => {
  const w = world(t, true);
  const paid = previous(w, 'TEST-upper-paid', 'settled_verified', { accountId: 'TEST-other', wallet: wallet.toUpperCase() });
  previous(w, 'TEST-upper-other', 'settled_verified', { accountId: 'TEST-other', wallet: other.toUpperCase() });
  w.restart();
  assert.deepEqual((await w.prepare()).openPaidOrders.map(order => order.operationId), [paid]);
  const next = world(t, true, undefined, 2);
  const held = previous(next, 'TEST-upper-held', 'payment_handoff', { accountId: 'TEST-other', wallet: wallet.toUpperCase() });
  next.restart();
  await warning(next.prepare(), [held], 'unresolved_payment');
});

for (const [form, own, foreign] of [
  ['no 0x', wallet.slice(2).toUpperCase(), other.slice(2)],
  ['surrounding spaces', `\t${wallet} \n`, ` ${other}\n`],
]) test(`a wallet saved with ${form} is recognised and another purchase at the same number leaves its cancelled order listed`, async t => {
  const w = world(t, true);
  const paid = previous(w, 'TEST-form-paid', 'settled_verified', { accountId: 'TEST-other', wallet: own });
  previous(w, 'TEST-form-other', 'settled_verified', { accountId: 'TEST-other', wallet: foreign });
  w.restart();
  assert.deepEqual((await w.prepare()).openPaidOrders.map(order => order.operationId), [paid]);
  const next = world(t, true, undefined, 2), held = previous(next, 'TEST-form-held', 'payment_handoff', { accountId: 'TEST-other', wallet: own });
  await warning(next.prepare(), [held], 'unresolved_payment');
  // A different purchase at the same number proves only its own payment.
  const used = world(t, true), old = cancelled(used), key = 'TEST-form-elsewhere';
  const operationId = previous(used, key, 'settled_verified', { listingId: 'TEST-elsewhere' });
  const consumption = { operationId, network: domain.network, nonce: 7, txHash: hashOf(key) };
  used.coordinates.recordWalletNonceConsumption({ ...consumption, from: foreign });
  assert.deepEqual((await used.prepare()).openPaidOrders.map(order => order.operationId), [old]);
  used.coordinates.recordWalletNonceConsumption({ ...consumption, from: own });
  assert.deepEqual((await used.prepare()).openPaidOrders.map(order => order.operationId), [old]);
});

test('an unreadable wallet on an order of another account keeps the notice and the hold', async t => {
  const unreadable = '0x' + 'g'.repeat(64), w = world(t, true);
  const paid = previous(w, 'TEST-unread-paid', 'settled_verified', { accountId: 'TEST-other', wallet: unreadable });
  assert.deepEqual((await w.prepare()).openPaidOrders.map(order => order.operationId), [paid]);
  const next = world(t, true, undefined, 2), held = previous(next, 'TEST-unread-held', 'payment_handoff', { accountId: 'TEST-other', wallet: unreadable });
  await warning(next.prepare(), [held], 'unresolved_payment');
  const used = world(t, true), old = cancelled(used), key = 'TEST-unread-elsewhere';
  const operationId = previous(used, key, 'settled_verified', { listingId: 'TEST-elsewhere' });
  used.coordinates.recordWalletNonceConsumption({ operationId, from: unreadable, network: domain.network, nonce: 7, txHash: hashOf(key) });
  assert.deepEqual((await used.prepare()).openPaidOrders.map(order => order.operationId), [old]);
});

test('a saved non-execution check must match the cancelled payment and its fence', async t => {
  const w = world(t, true);
  const unknown = [];
  for (const label of ['absent', 'another fence', 'another payment', 'checked']) {
    const id = previous(w, label, 'payment_uncertain'), txHash = hashOf(label);
    w.coordinates.reportHash(id, txHash);
    const check = label === 'absent' ? null : { txHash: label === 'another payment' ? hashOf('other') : txHash,
      nonceFence: label === 'another fence' ? 5 : 6 };
    if (check) w.ops.record(id, 'payment_failure_checked', check);
    w.ops.transition(id, 'payment_uncertain', 'cancelled', { data: { txHash, nonceFence: 6, reason: 'payment proven never executed' } });
    if (label !== 'checked') unknown.push(id);
  }
  w.restart();
  assert.deepEqual((await w.prepare()).openPaidOrders.map(order => order.operationId), unknown);
});

test('only a close checked for this transfer with no sign of payment clears the order after restart', async t => {
  const w = world(t, true);
  // Start the purchase before seeding more orders than the hourly start limit.
  const { operation } = await w.prepare();
  const txHash = hashOf('TEST-transfer');
  function closed(key, check = {}, event) {
    const id = previous(w, key, 'payment_handoff');
    const { payloadHash, nonceFence } = w.coordinates.get(id);
    w.ops.record(id, 'payment_handoff', { payloadHash, nonceFence, expectedNonce: 7 });
    if (event) w.ops.record(id, ...event);
    w.ops.record(id, 'payment_close_checked', { payloadHash, nonceFence, ...check });
    w.ops.transition(id, 'payment_handoff', 'cancelled', { data: { nonceFence } });
    return id;
  }
  closed('TEST-unpaid');
  const reported = closed('TEST-reported'), observed = closed('TEST-observed');
  w.coordinates.reportHash(reported, txHash);
  w.coordinates.reportHash(observed, txHash);
  w.coordinates.recordObservation(observed, { txHash }, false);
  w.coordinates.clearRejectedPointer(observed, txHash);
  const ids = [
    reported, observed,
    closed('TEST-payload', { payloadHash: hashOf('TEST-other') }),
    closed('TEST-fence', { nonceFence: 5 }),
    closed('TEST-earlier-report', {}, ['broadcast_reported', { txHash }]),
    closed('TEST-named', {}, ['wallet_error', { hashNamed: true }]),
    closed('TEST-used', {}, ['cancel_deferred', { usedNonce: 7 }]),
    closed('TEST-nonce', {}, ['payment_nonce_used', { nonce: 7 }]),
    previous(w, 'TEST-paid'),
  ];
  w.restart();
  const openPaidOrders = createPaidOrderCheck(w).list(w.get(operation.id));
  assert.deepEqual(openPaidOrders.map(order => order.operationId), ids);
  assert.equal(openPaidOrders.at(-1).payment, 'paid');
  await warning(w.plan(operation.id), ids);
});
