import assert from 'node:assert/strict';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { mock } from 'node:test';
import { deserialize, serialize } from 'node:v8';
import { sourceText, useNextProfile } from './next-profile.mjs';

const file = (name) => join(process.argv[2], name);
const mode = process.argv[3];
if (mode !== 'ordinary') await import('../../../../test/wire/privateProfile.mjs');
if (mode === 'ordinary' || mode === 'ordinary-update') await ordinary(mode === 'ordinary-update');
else await updatedPurchase();

// Keep both ordinary processes independent of the two-sided seller's module hooks.
async function ordinary(updated) {
  if (updated) useNextProfile(null);
  const { TP1_APPROVED_IDENTITY_RECORD, TP1_BASE_REVISION, TP1_PROFILE_ID, TP1_PROFILE_REVISION } = await import('@kynesyslabs/dacs/wire');
  assert.equal(TP1_PROFILE_REVISION, updated ? 'TEST-next' : 'TP-1');
  const { connect, START } = await import('./payment-time-world.mjs');
  const { chainIdentity, pinVersion } = TP1_APPROVED_IDENTITY_RECORD;
  const profile = { id: TP1_PROFILE_ID, revision: 'TP-1', base: TP1_BASE_REVISION, chainIdentity, pinVersion };
  const path = file('buyer.sqlite');
  if (updated) {
    const { openDatabase } = await import('./purchase-integrity-database.mjs');
    openDatabase(path, { twoSided: true }).close();
  }
  const w = connect(path, START, false, profile);
  try {
    if (!updated) {
      w.db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)')
        .run(w.accountId, 'TEST', w.accountId, new Date(START).toISOString());
      w.request = w.open('awaiting_approval', START + 3_600_000);
      // The released format has no request mark, as in tp1-unpaid-restart.
      w.db.exec("UPDATE operations SET state=json_remove(state,'$.protocol.paymentRequest')");
      assert.equal(Object.hasOwn(w.row().terms.protocol, 'partyCheck'), false);
      assert.equal(w.count(), 0);
      writeFileSync(file('start'), serialize({ request: w.request, order: w.row(), events: w.events() }));
      return;
    }
    const { request, order, events } = deserialize(readFileSync(file('start')));
    w.request = request;
    const { twoSidedProfile } = await import('./two-sided-order.mjs');
    const { twoSidedBuyer } = await import('./two-sided-buyer.mjs');
    const { joinTwoSidedVet } = await import('../../src/dacs/two-sided-vet.mjs');
    const { createSqlitePurchaseStore } = await import('../../src/seams/purchase-store-not-wired.mjs');
    const current = twoSidedProfile(profile), now = () => START;
    const buyer = twoSidedBuyer({ accountId: w.accountId, profile: current, now });
    const store = createSqlitePurchaseStore(), ops = buyer.orders({ db: w.db, store, handoffSecret: 'TEST-'.repeat(8), handoffTtlMs: 3_600_000 });
    const parts = { db: w.db, ops, store, journal: { entriesSync: () => [] }, claimsKey: () => 'TEST-claims' };
    const { twoSidedVet } = buyer.join(parts);
    const joined = joinTwoSidedVet(twoSidedVet, { ...parts, transaction: store.transaction, binding: { profile: current }, now, freeEndedPlans: () => [] });
    assert.deepEqual(await joined.usePaymentClock(now), []);
    assert.deepEqual(w.row(), order);
    assert.deepEqual(w.events(), events);
    assert.equal(w.status(), 'awaiting_approval');
    const challenge = await w.service.issueApprovalChallenge({ ...request, address: w.wallet });
    assert.ok(challenge.challengeId);
    assert.deepEqual([w.asks, w.consumed, w.count(), w.status()], [1, 0, 0, 'awaiting_approval']);
  } finally { w.db.close(); }
}

async function updatedPurchase() {
  const { order, delegation: original, directories, railAuthority, stop, fault, held } = deserialize(readFileSync(file('start')));
  const retained = deserialize(readFileSync(file('chain')));
  const earlier = original.payload.profile;
  const record = (event) => appendFileSync(file('events'), event + '\n');
  // A fresh read is required only across a change of binding and profile. Update
  // again after the new wallet transfer, keeping both signed profiles readable.
  if (retained.payment) {
    const paidProfile = retained.next.delegation.payload.profile;
    useNextProfile(paidProfile, 'TEST-after', '0.5');
    registerHooks({ load(url, context, next) {
      const loaded = next(url, context);
      if (!url.endsWith('/ingress/v1/profile/policy.js')) return loaded;
      const kept = 'kept: [' + JSON.stringify(paidProfile) + ']';
      const source = sourceText(loaded.source);
      assert.ok(source.includes(kept));
      return { ...loaded, source: source.replace(kept, 'kept: ' + JSON.stringify([earlier, paidProfile])) };
    } });
  } else useNextProfile(earlier);
  if (stop === 'read') registerHooks({ load(url, context, next) {
    const loaded = next(url, context);
    if (!url.endsWith('/protocol-purchases.mjs')) return loaded;
    const line = 'paid.txHash = await readPaidAgain(holder.get());';
    return { ...loaded, source: sourceText(loaded.source).replace(line, line + ' globalThis.stopAfterRead(paid.txHash);') };
  } });

  await import('../../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
  const { planTwoSidedPurchase, runClocks, twoSidedBuyerWorld, twoSidedSeller } = await import('./two-sided-paid-world.mjs');
  const side = twoSidedSeller({ retained: retained.checks });
  const { effectsOf, ONE_OF_EACH, placeOf, protocolOf, savedReport, PAYMENTS, recheck, viewOf } = await import('./paid-access-world.mjs');
  const { untilCommitted } = await import('./paid-receipt-steps.mjs');
  const { DEM_DELIVERY_CONTEXT_SOURCE } = await import('../../src/dacs/dem-delivery-context-consumer.mjs');
  const { workEnded } = await import('../../../dacs-seller/test/helpers/payment-expiry-world.mjs');
  const { PAYMENT_NOT_READ_BACK } = await import('../../src/dacs/delegated-commands.mjs');
  const { DACS_SELLER_SESSION_PATHS, DACS_SELLER_HTTP_PATHS } = await import('@kynesyslabs/dacs/wire');
  const { contentHash } = await import('@kynesyslabs/dacs');
  const cleanups = [], t = { mock, after: (fn) => cleanups.push(fn) };
  const paidHost = { deadlineSecAfterCommit: 3600, nativeOptions: { directories, retained }, capabilities: (built) => ({ ...built, railAuthority, maxStartsPerHour: 12 }) };
  // Restore the wallet before the buyer's startup check reads it.
  const { memoryJournal } = await import('./evidence-write-chain.mjs');
  const journal = memoryJournal();
  journal.entriesSync = () => structuredClone([...journal.rows]);
  for (const [key, value] of retained.wallet) await journal.put(key, value);
  const proof = sellerProof(side, order.jobId, retained, contentHash);
  const b = await twoSidedBuyerWorld(t, side, { paidHost, savedBuyer: file('buyer.sqlite'), agreementStore: { journal } });
  runClocks(t, b.native, retained.now);
  const routes = new Set([...Object.values(DACS_SELLER_SESSION_PATHS), ...Object.values(DACS_SELLER_HTTP_PATHS)]);
  const requests = () => [...routes].reduce((n, path) => n + b.sent(path).length, 0);
  const { node } = b.native;
  const old = () => b.stored(order.id);
  const reason = 'withdrawn by us, reason: the program was updated before the purchase was paid';
  function assertClosed() {
    const { status, state: { protocol } } = old();
    assert.deepEqual([status, protocol.session, protocol.endReason], ['cancelled', 'aborted-by-self', reason]);
    assert.deepEqual(protocol.sessionDelegation, original);
    assert.deepEqual(b.events(order.id).filter(e => e.type === 'closed_unpaid').map(e => e.data),
      [{ session: 'aborted-by-self', reason, facts: { handoff: 'none', signed: 'none', claim: 'none' } }]);
    assert.equal(b.coordinates(order.id) ?? null, null);
    assert.equal(b.events(order.id).some(e => e.type === 'payment_handoff'), false);
  }
  try {
    assert.equal(b.admission.binding.profile.revision, retained.payment ? 'TEST-after' : 'TEST-next');
    assertClosed();
    let next = retained.next;
    if (!next) {
      const before = requests();
      const request = { operationId: order.id, token: order.token };
      await assert.rejects(b.service.issueApprovalChallenge({ ...request, address: b.address }), { code: 'invalid_state' });
      await assert.rejects(b.service.prepareHandoff(request), { code: 'invalid_state' });
      assert.deepEqual([b.signatures(), b.approvalSignatures(), requests() - before], [0, 0, 0]);
      assert.deepEqual(effectsOf(b, order), { transfers: 0, evidenceSigned: 0, evidenceSent: 0, evidence: 0, deliverable: 0, deliveryEvidence: 0 });
      assertClosed();
      record('closed');
      // Advance the world's deterministic job counter over the restored purchase.
      assert.equal(b.purchase().id, order.id);
      assert.deepEqual(placeOf(b, order.jobId), { units: 'live', retired: 0, details: true });
      proof.release(b);
      assert.deepEqual(placeOf(b, order.jobId), { units: 'released', retired: 1, details: true });
      record('released');
      // Before the buyer signs again at the same Listing, it reviews the closed order once, as after every ended order.
      const placed = b.purchase({ agreementContext: DEM_DELIVERY_CONTEXT_SOURCE });
      const { operation: reviewed } = await placed.call('acknowledgePaidOrders', { operationIds: [order.id] });
      assert.deepEqual(reviewed.state.acknowledgedPaidOrders.map(({ operationId, paidAt, txHash }) => [operationId, paidAt, txHash]), [[order.id, null, null]]);
      const { p, signature } = await planTwoSidedPurchase(b, side, placed);
      assert.notEqual(p.id, order.id);
      assert.notEqual(p.jobId, order.jobId);
      await p.call('agreementSubmit', signature);
      await untilCommitted(b, p);
      assert.equal(b.stored(p.id).terms.protocol.partyCheck, 'two-sided');
      const { sessionDelegation: delegation } = protocolOf(b, p);
      assert.deepEqual(delegation.payload.profile, b.admission.binding.profile);
      assert.ok(delegation.signature);
      next = { id: p.id, jobId: p.jobId, token: p.token, delegation };
      record('started');
    }
    const { delegation } = next;
    const p = { ...next, call: (method, args = {}) => b.service[method]({ operationId: next.id, token: next.token, ...args }) };
    const state = () => protocolOf(b, p);
    const row = () => b.stored(p.id);
    assert.deepEqual(state().sessionDelegation, delegation);
    let before, txHash = retained.payment;
    function saved(point) {
      if (stop !== point) return;
      writeFileSync(file('chain'), serialize({ ...b.native.retain(), payment: txHash, next, checks: side.retain(), now: b.now(),
        closing: proof.closing, wallet: journal.entriesSync() }));
      record(point);
      process.kill(process.pid, 'SIGKILL');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    }
    globalThis.stopAfterRead = (hash) => {
      assert.equal(hash, txHash);
      assert.equal(requests() - before, 0);
      saved('read');
    };

    // Only change the buyer's fresh read of a transfer it has already verified.
    const fetch = node.fetchImpl;
    let reads = 0;
    node.fetchImpl = async (url, options) => {
      if (!fault || options?.method !== 'POST' || !state().transfer) return fetch(url, options);
      const request = JSON.parse(options.body), call = request.params?.[0];
      if (!call) return fetch(url, options);
      const { message, data } = call;
      const block = fault === 'block' && message === 'getBlockByNumber' && data.blockNumber === state().transfer.blockNumber + 1;
      if (!block && data?.hash !== txHash) return fetch(url, options);
      reads++;
      if (fault === 'unavailable') throw new Error('TEST read unavailable');
      if (block) data.blockNumber--;
      const answer = await fetch(url, { ...options, body: JSON.stringify(request) });
      const result = await answer.json(), entry = result.response;
      if (fault === 'unknown') result.response = { state: 'not-found' };
      if (fault === 'pending') Object.assign(entry, { checkedThroughBlock: entry.blockNumber, resultCommittedInBlock: null });
      if (fault === 'block') {
        if (block) entry.number++;
        else entry.blockNumber++;
        if (message === 'getTransactionStatus') { entry.checkedThroughBlock++; entry.resultCommittedInBlock++; }
      }
      if (message === 'getTxByHash') {
        const other = '0x' + 'ab'.repeat(32);
        if (fault === 'payer') entry.content.from_ed25519_address = other;
        if (fault === 'payee') entry.content.to = entry.content.data[1].args[0] = other;
        if (fault === 'amount') entry.content.amount = entry.content.data[1].args[1] = String(BigInt(entry.content.amount) + 1n);
        if (fault === 'hash') entry.hash = 'f'.repeat(64);
      }
      return Response.json(result, { headers: answer.headers });
    };
    if (!retained.next) {
      await b.handOff(p);
      assert.equal(b.approvalSignatures(), 1);
      record('approved');
      saved('handoff');
    }
    before = requests();
    if (!txHash) {
      assert.equal(row().status, 'payment_handoff');
      txHash = await pay(b, p, side);
      record('paid');
      saved('transfer');
    }
    if (state().stage !== 'delivered') {
      const check = () => row().status === 'payment_handoff' ? p.call('reportWalletResult', { txHash }) : recheck(b, p);
      if (stop === 'read') {
        await check();
        assert.fail('the process must stop after the fresh transfer read');
      }
      if (held) assert.equal(viewOf(b, p).next, PAYMENT_NOT_READ_BACK);
      await check();
      if (fault) {
        assert.equal(requests() - before, 0, fault);
        assert.ok(reads > 0, fault);
        assert.deepEqual([row().status, state().stage, state().transfer.txHash], ['settled_verified', 'payment-observed', txHash], fault);
        assert.equal(viewOf(b, p).next, PAYMENT_NOT_READ_BACK, fault);
        assert.deepEqual(effectsOf(b, p), { transfers: 1, evidenceSigned: 0, evidenceSent: 0, evidence: 0, deliverable: 0, deliveryEvidence: 0 }, fault);
        assert.deepEqual(state().sessionDelegation, delegation, fault);
        saved(fault);
      }
      for (let turn = 0; turn < 10 && state().stage === 'delivered-evidence-pending'; turn++) {
        await workEnded({ native: b.native, s: { jobId: p.jobId } });
        b.advanceBoth(Math.max(0, state().deliveredPending.retryAt - b.now()));
        await recheck(b, p);
      }
      assert.equal(state().stage, 'delivered', state().attempts.at(-1)?.reason);
      assert.deepEqual(JSON.parse(savedReport(b)).delegation, delegation);
      const answers = b.relayed(PAYMENTS).filter(({ host }) => host.headers['x-dacs-seller-peer']);
      const parsed = answers.map(({ host }) => JSON.parse(host.body.toString('utf8')).result.answer);
      assert.deepEqual(parsed.map((item) => item.status), answers.length === 1 ? ['payment-evidenced'] : ['held', 'payment-evidenced']);
      if (answers.length === 2) assert.equal(parsed[0].reason, 'payment_evidence_pending');
      for (const { host } of answers) {
        const peer = JSON.parse(Buffer.from(host.headers['x-dacs-seller-peer'], 'base64url'));
        assert.ok(peer.signature);
        assert.deepEqual(peer.payload.profile, delegation.payload.profile);
      }
      assert.deepEqual(effectsOf(b, p), ONE_OF_EACH);
      record('answered');
      saved('delivered');
    } else {
      await recheck(b, p);
      assert.equal(requests(), before);
      assert.equal(b.events(p.id).filter(({ type }) => type === 'protocol_delivery_readback').length, 1);
    }
    assert.equal(state().paymentEvidence.txHash, txHash);
    assert.equal(state().delivery.status, 'delivered');
    assert.equal(b.events(p.id).filter(({ type }) => type === 'protocol_delivery').length, 1);
    assert.deepEqual(state().sessionDelegation, delegation);
    assert.equal(effectsOf(b, p).transfers, 1);
    b.host.agent().assertSettlementCredit(p.jobId);
    assertClosed();
    assert.equal(b.events(p.id).filter(e => e.type === 'payment_handoff').length, 1);
    assert.equal(b.approvalSignatures(), retained.next ? 0 : 1);
    record('accepted');
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanup();
  }
}

// This host uses the scripted node instead of a production wallet session. Supply
// its nonpayment reader at the same port. The host still decides abandonment,
// closes the session and retires the allocation in its own transaction.
function sellerProof(side, jobId, retained, contentHash) {
  const makeHost = side.host;
  // Only the prefix through the deadline matters. The new order's payment
  // comes later and must not invalidate this proof on restart.
  function proven() {
    const { closing } = reader;
    if (!closing) return false;
    const chain = side.b ? side.b.native.node.retain() : retained.node;
    const block = chain.blocks[closing.height];
    return block?.hash === closing.hash && block.content.timestamp * 1000 >= closing.deadline
      && !chain.transactions.some(([, tx]) => tx.blockNumber <= closing.height && tx.content.type === 'native');
  }
  const reader = {
    closing: retained.closing,
    ended: id => id === jobId && proven(),
    lineFor: id => reader.ended(id) ? { jobId, seller: reader.closing.seller, proof: contentHash(reader.closing), proven } : undefined,
    release(b) {
      const { node } = b.native, deadline = b.host.agent().retainedAgreementDeadline(jobId);
      assert.ok(Number.isSafeInteger(deadline) && deadline > b.now());
      b.advanceBoth(Math.max(3_600_000, deadline - b.now()));
      node.nextBlock()();
      const height = node.blockHeight(), block = node.retain().blocks[height];
      reader.closing = { jobId, seller: b.host.seller, deadline, height, hash: block.hash };
      assert.ok(proven());
      reader.retire(b.now(), jobId);
    },
  };
  globalThis.unpaidReader = reader;
  side.host = options => {
    const host = makeHost(options);
    return { ...host, hostSource(text) {
      const source = host.hostSource(text);
      const bind = 'if (unpaid) sellerStoreInternals(store).closeUnpaidOrder(unpaid.lineFor);';
      assert.ok(source.includes(bind));
      return source.replace(bind, 'unpaid ??= globalThis.unpaidReader; globalThis.unpaidReader.retire = sellerStoreInternals(store).retireSlots; ' + bind);
    } };
  };
  return reader;
}

// As in committedTwoSidedPurchase, sign the exact handoff and keep the wallet's
// record before the simulated node includes it, even across a kill at transfer.
async function pay(b, p, side) {
  const { nativePaymentContent, signedTransaction } = await import('../../../../test/helpers/node-transaction-answer.mjs');
  const { issuedTransfer, intentFor, laneFor } = await import('./unpaid-world.mjs');
  const { walletLane, walletLaneKey } = await import('../../src/wallet/wallet-lane.mjs');
  const { node, buyerKey } = b.native;
  const { from, target, amountOs, payload, expectedNonce } = b.coordinates(p.id);
  assert.equal(expectedNonce, node.accountNonce(from) + 1);
  const tx = signedTransaction(nativePaymentContent({ from, to: target, amount: amountOs, nonce: expectedNonce, timestamp: payload.content.timestamp }), buyerKey.signWallet);
  const row = issuedTransfer('broadcast-accepted', { ...tx, status: '', blockNumber: null }, await side.source.observeBinding());
  const { network, domain } = b.stored(p.id).terms;
  const lane = walletLane({ network, chainIdentity: domain.chainIdentity, address: from });
  for (const [key, value] of [[intentFor(row), row], [laneFor(row), row], [walletLaneKey(lane), { ...row, lane }]]) await side.journal.put(key, value);
  node.apply(tx);
  return tx.hash;
}
