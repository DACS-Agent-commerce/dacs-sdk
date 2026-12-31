import '../../../test/wire/privateProfile.mjs';
import { handoff } from './helpers/two-sided-order.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setImmediate as flush } from 'node:timers/promises';
import { BASE_REQUIREMENT, canonicalize, identityBundleHash, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_SESSION_PATHS as paths, DACS_SELLER_HTTP_PATHS as routes } from '@kynesyslabs/dacs/wire';
import { openWorld, presentationOf } from './helpers/buyer-presentation-world.mjs';
import { bindFixture } from './fixtures/tp1-authority-reader.mjs';
import { savePaymentApproval } from './helpers/payment-approval.mjs';

const { createBuyerReplies } = await import('../src/dacs/seller-replies.mjs');
const { createSellerRequestRecords, OFFLINE_AGREEMENT_MODE, OFFLINE_AGREEMENT_PROFILE } = await import('../src/dacs/protocol-purchases.mjs');
const { createSellerSessionCommandClient } = await import('../src/dacs/seller-session-command-client.mjs');
const { createPurchaseService } = await import('../src/purchases.mjs');
const { createCoordinateStore } = await import('../src/dacs/wallet-transactions.mjs');
const { createSqlitePurchaseStore } = await import('../src/seams/purchase-store-not-wired.mjs');
const { NATIVE_AGREEMENT_PAYMENT } = await import('../src/dacs/native-agreement-payment-consumer.mjs');
const { withTransaction } = await import('../src/dacs/transfer-record.mjs');
const { confirmedBody } = await import('./helpers/transfer-answers.mjs');
const { binding: { profile: wireProfile } } = await bindFixture();
const endpoint = 'https://seller.example.test', accountId = 'TEST-one';
const limits = { maxUnpaidPerAccount: 1, maxUnpaidPerWallet: 1, maxStartsPerHour: 10 };

// Keep the session, challenge, account, wallet and settlement in the same store.
// The seller and wallet are local fixtures. There is no background retry driver.
function purchases(w) {
  const { db, ops, parties: { seller, buyer } } = w;
  const now = () => w.time.now, coordinates = createCoordinateStore({ db, now });
  const identity = wireProfile.chainIdentity, mode = 'public-chain-read';
  const price = { amount: '1', amountOs: '1000000000' };
  const seen = { status: 'included', execution: 'executed', nonce: 6, payer: buyer.address,
    payee: seller.address, amountOs: price.amountOs, blockNumber: 103 };
  let transfer;
  const chain = { network: 'testnet', pinnedIdentity: identity, evidenceMode: mode,
    networkIdentity: () => ({ identity, mode }), getAddressBalance: () => 10n ** 15n, getTransactionFees: () => 1n,
    getAddressNonce: () => transfer ? 6 : 5, getTransaction: () => transfer,
    observeTransfer: txHash => withTransaction({ ...seen, txHash }, transfer) };
  const service = createPurchaseService({
    db, ops, chain, now, coordinates, store: createSqlitePurchaseStore(), feeCeilingOs: '10000000000',
    config: { demAmountEncoding: 'os-string', publicOrigin: 'https://buyer.invalid', purchaseLimits: limits },
    purposes: { APPROVE_PURCHASE: 'TEST' }, accounts: { listWallets: () => [{ address: buyer.address }] },
    verifier: { verify: () => ({ transactable: true, checks: [], price, payee: seller.address, evidence: { chainMode: mode },
      listing: { seller: {} }, contentHash: 'c'.repeat(64), anchor: { kind: 'storage-program', locator: 'TEST' } }) },
    protocol: { available: true, supportsMode: () => true, vetStep() {}, usePaymentClock() {}, recheck: op => op,
      prepareTerms: () => ({ terms: { partyCheck: 'two-sided', requirement: BASE_REQUIREMENT, profile: OFFLINE_AGREEMENT_PROFILE,
        wireProfile, nativePayment: NATIVE_AGREEMENT_PAYMENT, sellerAgreementProjection: 'public-signed-create' },
        state: { stage: 'identity', attempts: [], paymentRequest: 'no payment request yet' } }),
      readIssuedPaymentForHandoff: () => ({ status: 'issued', hash: transfer.hash, signedTransaction: transfer }) },
    purchaseChecks: { finalResultFrom: 'not-active', admission: () => ({ status: 'ok' }), requiredCredentials: () => 'current',
      provenUnpaid: op => !coordinates.get(op.id), walletFactsSync: () => ({ signed: 'none', claim: 'none' }),
      closeUnpaid: assert.fail, closingText: () => null, proofStart: assert.fail, provePayment: assert.fail },
  });
  const prepare = (key, account = accountId) => service.prepare({ accountId: account, listingId: 'item', version: 1,
    seller: seller.claim, walletAddress: buyer.address, idempotencyKey: key, protocol: OFFLINE_AGREEMENT_MODE });
  async function settle(id) {
    // Stand in for the accepted Agreement, approval and wallet handoff, then use real verifyDeal.
    const op = ops.get(accountId, id), p = op.state.protocol;
    assert.equal(w.rows({ id })[0].state, 'accepted');
    ops.transition(id, 'agreement_pending', 'awaiting_approval', { state: { protocol: { ...p, session: 'settle-pending',
      stage: 'seller-committed', agreement: { artifact: { terms: { deadline: Date.parse(op.expiresAt) } } }, commitment: {} } } });
    savePaymentApproval(db, op, now());
    ops.transition(id, 'awaiting_approval', 'approved');
    transfer = confirmedBody(seen, seen.nonce);
    transfer.content.timestamp = now();
    transfer.hash = sha256Hex(JSON.stringify(transfer.content));
    transfer.signature = { type: 'ed25519', data: buyer.sign(transfer.hash) };
    coordinates.save({ operationId: id, kind: 'dem-transfer', network: chain.network, from: buyer.address,
      target: seller.address, amountOs: price.amountOs, nonceFence: 5, expectedNonce: seen.nonce, payload: { content: transfer.content } });
    ops.transition(id, 'approved', 'payment_handoff', handoff(ops.get(accountId, id), {}));
    const result = await service.verifyDeal({ accountId, operationId: id, txHash: transfer.hash });
    assert.equal(result.verification.outcome, 'verified');
    assert.equal(ops.get(accountId, id).status, 'settled_verified');
    assert.equal(ops.history(id).filter(e => e.type === 'settled_verified').length, 1);
  }
  return { prepare, settle };
}

function pending(w, operation) {
  const { id, terms, state: { protocol } } = operation, expiresAt = Date.parse(operation.expiresAt);
  const scope = { jobId: terms.protocol.jobId, buyer: w.parties.buyer.claim, seller: terms.seller.claim };
  const command = randomUUID(), begin = randomUUID();
  w.ops.transition(id, 'agreement_pending', 'agreement_pending', { event: 'context_requested', state: { protocol: {
    ...protocol, session: 'vet-pending', sessionBegin: { scope: { ...scope, expiresAt }, requestId: begin,
      approvalSnapshot: { purchaseId: id, buyer: scope.buyer, bindingDigest: 'a'.repeat(64), signedRev: null,
        approved: null, originalDeadline: expiresAt, currentDeadline: expiresAt, expiresAt } },
    sessionCommandCapability: { token: 'TEST-capability', expiresAt },
    sessionDelegation: { payload: { expiresAt }, signature: 'TEST-delegation' },
    delegatedCommandHandoffs: { [command]: { stage: 'pending', route: routes.context } }, contextAcceptance: { requestId: command },
    sellerRequests: { ['session:' + command]: { path: paths.commands, bodyB64: Buffer.from('{}').toString('base64url') } },
  } } });
  return { scope, begin };
}

function replySession(w, id, answer) {
  const { db, ops, time, parties: { seller } } = w, now = () => time.now;
  const control = new AbortController();
  const clientFor = initial => {
    let current = initial;
    const holder = { get: () => current, set: value => { current = value; } };
    const requestRecords = createSellerRequestRecords({ db, ops, holder, now, transaction: (_, fn) => w.transaction(fn) });
    const connector = { async send(call) {
      call.beforeTransmit();
      const request = JSON.parse(call.body);
      const body = Buffer.from(canonicalize(answer(request, control)));
      const proof = { version: '1', seller: seller.claim, endpoint, path: paths.replies, requestId: request.requestId,
        requestHash: sha256Hex(call.body), bodyHash: sha256Hex(body), status: 200, issuedAt: now(), expiresAt: now() + 10_000 };
      const signature = seller.sign('dacs-session-answer:v1:' + canonicalize(proof));
      return { status: 200, body, headers: { 'x-dacs-session-answer': canonicalize({ ...proof, signature }) } };
    } };
    return createSellerSessionCommandClient({ endpoint, seller: seller.claim, connector, requestRecords, now,
      admission: { binding: {}, currentLocal: () => ({}) }, assertNotStopped: requestRecords.assertNotStopped });
  };
  const replies = createBuyerReplies({ db, ops, clock: () => time, clientFor });
  let record;
  return { control, run: () => replies({ operation: ops.get(accountId, id), presentation: w, signal: control.signal,
    savedRecord: () => record ?? null, signedRecord() {
      assert.equal(record, undefined);
      const { jobId } = ops.get(accountId, id).terms.protocol;
      return record = { jobId, evaluatedParty: seller.claim, bundleHash: identityBundleHash(w.accepted(jobId).presented.bundle),
        signature: { signer: w.parties.buyer.claim, value: 'TEST-record' } };
    } }) };
}

test('replayed pending question stops at 20, reopens on buyer retry and frees one place after settlement', { timeout: 120000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'reply-restart-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let w = await openWorld({ path: join(dir, 'orders.sqlite'), limits }).present();
  t.after(() => w.close());
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: w.time.now });
  let service = purchases(w);
  const { operation } = await service.prepare('first'), { id } = operation;
  const { scope, begin } = pending(w, operation), { jobId } = scope;
  const get = () => w.ops.get(accountId, id);
  const held = async () => {
    assert.equal(get().status, 'agreement_pending');
    assert.equal(get().state.protocol.session, 'vet-pending');
    assert.equal(w.rows({ id })[0].state, 'issued');
    assert.equal(w.places(), 0);
    await assert.rejects(service.prepare('next'), { code: 'unpaid_purchase_account_limit' });
    await assert.rejects(service.prepare('next', 'TEST-two'), { code: 'unpaid_purchase_wallet_limit' });
  };
  const sent = [];
  let stopAt = 17, nonce;
  const answer = (request, control) => {
    const n = Number(request.requestId.split('-').at(-1));
    sent.push({ request, at: Date.now() });
    if (request.answer?.body.sessionNonce) nonce = request.answer.body.sessionNonce;
    if (n === stopAt) control.abort();
    // Deterministic by ID even across a restart. In particular -22 cannot change into an identity.
    if (n <= 42) return { ...scope, kind: 'challenge', idempotencyKey: begin.slice(0, -4) + String(n).padStart(4, '0') };
    if (n === 43) return { ...scope, kind: 'identity', requirement: BASE_REQUIREMENT, identityBundle: presentationOf(w.parties.seller, nonce) };
    control.abort();
    return { kind: 'none', jobId };
  };
  async function retry(limit) {
    const attempt = replySession(w, id, answer);
    let ended = false, refusal;
    const run = attempt.run().catch(e => { refusal = e; }).finally(() => { ended = true; });
    for (let i = 0; i < 26 && !ended; i++) {
      await flush();
      if (ended) break;
      w.time.now += 5000;
      t.mock.timers.tick(5000);
    }
    attempt.control.abort();
    await run;
    if (limit) assert.equal(refusal?.code, 'seller_reply_repeat_limit', refusal?.stack);
    else if (refusal) throw refusal;
  }
  const restart = async () => {
    const before = sent.length, snapshot = get(), previous = w.db;
    w = await w.restart();
    assert.equal(previous.isOpen, false);
    service = purchases(w);
    await flush();
    t.mock.timers.tick(5000);
    w.time.now += 5000;
    await flush();
    assert.equal(sent.length, before);
    assert.deepEqual(get(), snapshot);
    await held();
  };
  // Interrupted at 15. The next call only has five more places in this round.
  await retry(false);
  assert.equal(sent.at(-1).request.requestId, begin + '-reply-17');
  await restart();
  stopAt = null;
  for (const limit of [20, 40]) {
    const prior = sent.at(-1).request, mark = sent.length;
    await retry(true);
    assert.deepEqual(sent[mark].request, prior);
    assert.equal(sent[mark + 1].request.requestId, begin + (limit === 20 ? '-reply-18' : '-reply-23'));
    assert.equal(sent[mark + 1].request.answer.body.error, 'context_attempt_pending');
    assert.equal(sent.at(-1).request.requestId, begin + '-reply-' + (limit + 2));
    const requests = get().state.protocol.sellerRequests;
    assert.equal(Object.keys(requests).length, limit + 3);
    await held();
    await restart();
  }
  const mark = sent.length;
  await retry(false);
  assert.deepEqual(sent[mark].request, sent[mark - 1].request);
  assert.equal(sent[mark + 1].request.requestId, begin + '-reply-43');
  assert.equal(sent[mark + 1].request.answer.body.error, 'context_attempt_pending');
  assert.equal(sent.at(-1).request.answer.body.jobId, jobId);
  for (const [i, poll] of sent.entries()) {
    if (poll.request.answer?.body.error !== 'context_attempt_pending') continue;
    if (poll.request.requestId === sent[i - 1].request.requestId) continue;
    assert.ok(poll.at - sent[i - 1].at >= 5000);
  }
  await service.settle(id);
  const next = await service.prepare('next');
  assert.equal(next.created, true);
  assert.notEqual(next.operation.id, id);
  assert.notEqual(next.operation.terms.protocol.jobId, jobId);
  assert.equal(next.operation.accountId, accountId);
  assert.equal(next.operation.terms.buyer.wallet, operation.terms.buyer.wallet);
  assert.equal((await service.prepare('next')).operation.id, next.operation.id);
  await assert.rejects(service.prepare('third'), { code: 'unpaid_purchase_account_limit' });
  await assert.rejects(service.prepare('third', 'TEST-two'), { code: 'unpaid_purchase_wallet_limit' });
});
