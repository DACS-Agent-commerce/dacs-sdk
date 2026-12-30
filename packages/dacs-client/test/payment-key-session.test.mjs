import { BARE_HASH_DOMAIN } from '../src/dacs/transaction-signature-domain.mjs';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { entropyToMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { api, T0 } from './helpers/tp1-node-fixture.mjs';
import { openPass } from './helpers/effect-gate-world.mjs';
import { spiedWorld } from './helpers/node-wallet-signing-spy.mjs';

const { buildNativeTransferPayload, payloadHash } = await import('../src/dacs/wallet-transactions.mjs');
const { walletLane, walletLaneKey } = await import('../src/wallet/wallet-lane.mjs');
const { armPayment } = await import('../src/wallet/payment-key.mjs');
const { bindPaymentProof } = await import('../src/wallet/payment-proof.mjs');
const { passContext } = await import('../src/wallet/pass-context.mjs');
const refused = 'payment_refused_before_signature';

async function paymentSession(t, separate = false) {
  const seed = randomBytes(32);
  t.after(() => seed.fill(0));
  const jobId = '01M5YKPJG0248H248H248H248H', hash = 'a'.repeat(64);
  let purchase, approvals = 0, approve = () => true;
  const purchases = { findByJobId: id => id === jobId ? purchase : null };
  const w = await spiedWorld(t, {
    createSession: api.createNodeWalletSession,
    sessionOptionsFor: async () => ({ key: new TextEncoder().encode(entropyToMnemonic(seed, wordlist)),
      purchases, approve: async () => { approvals++; return approve(); } }),
  });
  const { from, to } = w.request.params[0].content, { pins } = w.session.transport;
  const lane = walletLane({ ...pins, address: from }), deadline = T0 + 300_000, expiry = new Date(deadline).toISOString();
  const terms = { deadline, payoutBindings: [{ payeeAddress: to }] };
  const data = ['storageProgram', { metadata: { artifactKind: 'Agreement' }, data: { jobId, terms } }];
  const agreement = { lane, stage: 'broadcast-accepted', signatureDomain: BARE_HASH_DOMAIN, hash, nonce: 1,
    signedTransaction: { hash, content: { type: 'storageProgram', from, nonce: 1, data } } };
  if (!separate || separate === 'both') await w.journal().put(walletLaneKey(lane), agreement);
  w.node.nonce = 1;
  const protocol = { agreement: { terms, artifact: { terms }, anchorReceipt: { transactionRef: { value: hash } } } };
  purchase = { id: 'purchase', status: 'payment_handoff', expiresAt: expiry,
    terms: { buyer: { wallet: from }, approvalExpiresAt: expiry, protocol: { jobId } }, state: { protocol } };
  const amountOs = '1000000000';
  const payload = buildNativeTransferPayload({ from, to, amountOs, nonce: 2, timestamp: T0, encoding: 'os-string' });
  const coords = { operationId: purchase.id, payload, payloadHash: payloadHash(payload), from, target: to, amountOs, expectedNonce: 2, nonceFence: 1 };
  if (separate) {
    const { openDurableWalletJournal } = await import('../src/wallet/durable-journal.mjs');
    const store = openDurableWalletJournal({ path: w.path + '.purchase', mode: 'create' });
    t.after(() => store.close());
    await store.put(walletLaneKey(lane), agreement);
    let saved = coords;
    bindPaymentProof(w.journal(), { history: () => [{ type: 'payment_handoff' }] }, { get: () => {
      if (saved instanceof Error) throw saved;
      return saved;
    } }, store);
    const guard = await armPayment(w.session.transport, store, purchase, coords);
    assert.deepEqual(guard, {});
    protocol.nativePaymentLaneIssued = true;
    const send = request => w.session.wallet.request({ method: 'sendTransaction', params: [request] });
    return { w, coords, send, save(value) { saved = value; } };
  }
  const bind = () => bindPaymentProof(w.journal(), { history: () => [{ type: 'payment_handoff' }] }, { get: () => coords });
  bind();
  Object.assign(protocol, await armPayment(w.session.transport, w.journal(), purchase, coords), { nativePaymentLaneIssued: true });
  assert.equal(protocol.nativePaymentRequestHash, coords.payloadHash);
  const [[key]] = (await w.journal().entries()).filter(([k]) => k.startsWith('devnet/payment-key/'));
  const send = () => w.session.wallet.request({ method: 'sendTransaction', params: [payload] });
  const row = () => w.journal().get(key);
  const stage = async () => {
    const saved = await row();
    return saved.call?.stage ?? saved.stage;
  };
  const repeat = async code => {
    const journal = w.journal(), before = await journal.entries(), count = approvals, calls = w.node.calls.length;
    const spy = t.mock.method(journal, 'put');
    const answer = await send();
    assert.equal(answer.error.code, code);
    assert.equal(spy.mock.callCount(), 0);
    spy.mock.restore();
    assert.deepEqual(await journal.entries(), before);
    assert.equal(approvals, count);
    assert.equal(w.node.calls.length, calls);
    if (code === 'paid_approval_used') assert.match(answer.error.message, /outcome is open.*check/i);
    return answer;
  };
  return { w, protocol, send, repeat, stage, row, onApprove(fn) { approve = fn; }, async restart() { await w.restart(); bind(); } };
}

for (const code of ['payload_mismatch', 'upstream_unavailable', 'sdk_error', 'writes_stopped', 'stop_check_failed', 'stop_check_invalid', 'stop_check_timeout']) {
  test('the session retains ' + code + ' at the first signature check and reads it after restart', async t => {
    const { w, send, stage, restart, repeat } = await paymentSession(t);
    let checks = 0;
    const gate = await openPass(w, { pass: { context: passContext(), synchronousChecks: [({ phase }) => {
      if (phase === 'sign') {
        checks++;
        throw Object.assign(new Error('TEST stop'), { code });
      }
    }] } });
    const answer = await gate.run(send);
    assert.equal(checks, 1);
    assert.equal(answer.error?.code, refused);
    assert.equal(answer.error.causeCode, code);
    assert.equal(await stage(), 'key-closed');
    assert.equal(w.signsInsideSign, 0);
    const before = await w.journal().entries();
    assert.ok(before.some(([k]) => k.startsWith('devnet/transfer-claims/')));
    await restart();
    assert.deepEqual(await repeat(refused), answer);
    assert.deepEqual(await w.journal().entries(), before);
    assert.equal(w.node.broadcasts.length, 0);
  });
}

test('the session waits for an active request and keeps a call to the key held across restart', async t => {
  const { w, onApprove, send, stage, row, repeat, restart } = await paymentSession(t);
  const sign = w.nodeDemosPrototype.sign;
  let signed;
  t.mock.method(w.nodeDemosPrototype, 'sign', async function signOnce(...args) {
    signed = structuredClone(await Reflect.apply(sign, this, args));
    throw new Error('TEST stopped after signing');
  });
  const entered = Promise.withResolvers(), proceed = Promise.withResolvers();
  onApprove(() => { entered.resolve(); return proceed.promise; });
  const pending = send();
  try {
    await Promise.race([entered.promise, pending.then(() => assert.fail('approval required'))]);
    assert.equal(await stage(), 'request-taken');
    await repeat('paid_approval_used');
  } finally { proceed.resolve(true); }
  const answer = await pending;
  assert.equal(answer.error?.code, 'sdk_error');
  assert.match(answer.error.message, /outcome is open.*check/i);
  assert.equal(w.signsInsideSign, 1);
  assert.equal(await stage(), 'key-called');
  // The row names the transaction that was signed, not the request before the wallet completed it.
  const { hash, contentJson, referenceBlock } = await row(), { content } = signed;
  assert.ok(Number.isSafeInteger(referenceBlock));
  assert.deepEqual([hash, contentJson, referenceBlock], [signed.hash, JSON.stringify(content), content.reference_block]);
  await repeat('paid_approval_used');
  await restart();
  await repeat('paid_approval_used');
  assert.equal(w.node.broadcasts.length, 0);
});

test('an issued purchase waits for its payment key record before approval', async t => {
  const { w, repeat } = await paymentSession(t);
  const journal = w.journal(), get = journal.get;
  t.mock.method(journal, 'get', key => key.startsWith('devnet/payment-key/') ? undefined : get(key));
  await repeat('paid_approval_used');
  assert.equal(w.signsInsideSign, 0);
  assert.equal(w.node.broadcasts.length, 0);
});

test('the signature gate requires the issued request hash at the key', async t => {
  const { w, protocol, onApprove, send, stage } = await paymentSession(t);
  onApprove(() => { protocol.nativePaymentRequestHash = 'c'.repeat(64); return true; });
  const answer = await send();
  assert.equal(answer.error?.code, 'paid_approval_used');
  assert.match(answer.error.message, /outcome is open.*check/i);
  assert.doesNotMatch(answer.error.message, /nothing was (signed|sent)/i);
  assert.equal(await stage(), 'request-taken');
  assert.equal(w.signsInsideSign, 0);
  assert.equal(w.node.broadcasts.length, 0);
});

test('a purchase with two journals refuses a changed transaction timestamp before the key', async t => {
  const { w, coords, send } = await paymentSession(t, true);
  const sign = w.nodeDemosPrototype.sign;
  const changed = t.mock.method(w.nodeDemosPrototype, 'sign', function changeTime(transaction, options) {
    transaction.content.timestamp++;
    return Reflect.apply(sign, this, [transaction, options]);
  });
  const answer = await send(structuredClone(coords.payload));
  assert.equal(changed.mock.callCount(), 1);
  assert.equal(answer.error?.code, 'paid_approval_used');
  assert.equal(w.signsInsideSign, 0);
  assert.equal(w.node.broadcasts.length, 0);
});

for (const change of ['exact', 'amount', 'number', 'timestamp', 'missing', 'unreadable', 'saved hash', 'saved number']) {
  test('a purchase with two journals checks its saved request at the key for ' + change, async t => {
    const { w, coords, send, save } = await paymentSession(t, change === 'amount' ? 'both' : true);
    const request = structuredClone(coords.payload), { content } = request;
    if (change === 'amount') content.amount = content.data[1].args[1] = '2000000000';
    if (change === 'number') { content.nonce++; w.node.nonce++; }
    if (change === 'timestamp') content.timestamp++;
    if (change === 'missing') save(null);
    if (change === 'unreadable') save(new Error('TEST-coordinates-unavailable'));
    if (change === 'saved hash') save({ ...coords, payloadHash: 'b'.repeat(64) });
    if (change === 'saved number') save({ ...coords, expectedNonce: 3 });
    const answer = await send(request);
    assert.equal(answer.success, change === 'exact', answer.error?.code);
    if (!['exact', 'unreadable'].includes(change)) assert.equal(answer.error.code, 'paid_approval_used');
    assert.equal(w.signsInsideSign, change === 'exact' ? 1 : 0);
    assert.equal(w.node.broadcasts.length, change === 'exact' ? 1 : 0);
    assert.equal((await w.journal().entries()).some(([key]) => key.startsWith('devnet/payment-key/')), false);
  });
}
