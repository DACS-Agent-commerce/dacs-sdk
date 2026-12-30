import { BARE_HASH_DOMAIN } from '../src/dacs/transaction-signature-domain.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildNativeTransferPayload, payloadHash } from '../src/dacs/wallet-transactions.mjs';
import { openDurableWalletJournal, walletLane, walletLaneKey } from '../src/wallet/durable-journal.mjs';
import { createEffectHistory, nativeWalletLaneKey } from '../src/wallet/effect-history.mjs';
import { bindPaymentProof } from '../src/wallet/payment-proof.mjs';
import { noPaymentCopy } from '../src/devnet-demo/issued-readback.mjs';
import { armPayment, duringPayment, paymentKeyCall, retainedRefusal } from '../src/wallet/payment-key.mjs';

const from = '0x' + '1'.repeat(64), to = '0x' + '2'.repeat(64);
const pins = { network: 'testnet', chainIdentity: 'a'.repeat(64), pinVersion: 'test' };
const payload = buildNativeTransferPayload({ from, to, nonce: 3, amountOs: '1000000000', encoding: 'os-string', timestamp: 1000 });
const request = { method: 'sendTransaction', params: [payload] };
const hash = 'b'.repeat(64), lane = walletLane({ ...pins, address: from });
const coords = { operationId: 'purchase', payload, payloadHash: payloadHash(payload), from, target: to, amountOs: '1000000000', expectedNonce: 3, nonceFence: 2 };
const failure = code => ({ success: false, data: null, error: { code, message: 'private detail' } });
const refusal = 'payment_refused_before_signature';

async function setup(t, { absent, issued = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'payment-key-'));
  const path = join(dir, 'journal.sqlite');
  const source = { pins, nativeTransferRefused: async () => null, journal: openDurableWalletJournal({ path, mode: 'create' }) };
  t.after(() => { source.journal.close(); rmSync(dir, { recursive: true, force: true }); });
  if (absent === null) {
    const { get } = source.journal;
    source.journal.get = async key => (await get(key)) ?? null;
  }
  const create = { metadata: { artifactKind: 'Agreement' }, data: { jobId: 'job' } };
  await source.journal.put(walletLaneKey(lane), { stage: 'broadcast-accepted', lane, signatureDomain: BARE_HASH_DOMAIN, hash, signedTransaction: { hash, content: { data: ['storageProgram', create] } } });
  const protocol = { agreement: { anchorReceipt: { transactionRef: { value: hash } } } };
  const operation = { id: 'purchase', status: 'payment_handoff', terms: { buyer: { wallet: from }, protocol: { jobId: 'job' } }, state: { protocol } };
  const purchases = { findByJobId: id => id === 'job' ? operation : null };
  const events = [{ type: 'payment_handoff' }];
  const bind = () => bindPaymentProof(source.journal, { history: () => events }, { get: () => coords });
  bind();
  if (issued) Object.assign(protocol, await armPayment(source, source.journal, operation, coords), { nativePaymentLaneIssued: true });
  const key = (await source.journal.entries()).find(([k]) => k.startsWith('devnet/payment-key/'))?.[0];
  if (issued) assert.ok(key);
  const run = (send, input = request) => duringPayment(source, purchases, input, send);
  const read = () => retainedRefusal(source, operation, coords, () => events);
  let calls = 0;
  const call = () => paymentKeyCall(source, payload.content, () => {}, () => { calls++; return { result: null }; });
  return { source, key, run, read, call, operation, events, calls: () => calls,
    anotherHandle() {
      const journal = openDurableWalletJournal({ path, mode: 'open' });
      t.after(() => journal.close());
      const other = { ...source, journal };
      return { source: other, run: send => duringPayment(other, purchases, request, send) };
    },
    restart() { source.journal.close(); source.journal = openDurableWalletJournal({ path, mode: 'open' }); bind(); } };
}

for (const code of ['payload_mismatch', 'upstream_unavailable', 'sdk_error', 'writes_stopped']) {
  test(code + ' before the payment key is saved and readable on reopening', async t => {
    const w = await setup(t);
    const answer = await w.run(() => failure(code));
    assert.equal(answer.error.code, refusal);
    assert.equal(answer.error.causeCode, code);
    assert.equal(answer.data, null);
    assert.doesNotMatch(JSON.stringify([answer, await w.source.journal.entries()]), /private detail/);
    w.restart();
    assert.deepEqual(await w.read(), answer.error);
    assert.deepEqual(await w.run(() => assert.fail('the saved answer completes the request')), answer);
    await assert.rejects(w.call(), { code: 'paid_approval_used' });
    assert.equal(w.calls(), 0);
  });

  test(code + ' after the payment key keeps the original answer and hold', async t => {
    const w = await setup(t);
    assert.deepEqual(await w.run(async () => { await w.call(); return failure(code); }), failure(code));
    w.restart();
    assert.equal(await w.read(), null);
    await assert.rejects(w.call(), { code: 'paid_approval_used' });
    assert.equal(w.calls(), 1);
  });
}

test('a stop after taking the request waits for the saved refusal', async t => {
  const w = await setup(t);
  await assert.rejects(w.run(() => { throw new Error('interrupted'); }), /interrupted/);
  w.restart();
  assert.equal(await w.read(), null);
  await assert.rejects(w.call(), { code: 'paid_approval_used' });
  assert.equal(w.calls(), 0);
});

test('another process waits for the owner and respects the saved closure', async t => {
  const w = await setup(t);
  const other = () => {
    const result = spawnSync(process.execPath, ['--input-type=module', '--eval', `
      import assert from 'node:assert/strict';
      import { openDurableWalletJournal } from './src/wallet/durable-journal.mjs';
      import { paymentKeyCall } from './src/wallet/payment-key.mjs';
      const journal = openDurableWalletJournal({ path: process.argv[1], mode: 'open' });
      try {
        await assert.rejects(paymentKeyCall({ journal, pins: ${JSON.stringify(pins)} }, ${JSON.stringify(payload.content)},
          () => {}, () => assert.fail('payment is held')), { code: 'paid_approval_used' });
      } finally { journal.close(); }
    `, w.source.journal.path], { cwd: new URL('../', import.meta.url), encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  };
  const answer = await w.run(async () => { other(); assert.equal(await w.read(), null); return failure('sdk_error'); });
  assert.equal(answer.error.code, refusal);
  other();
});

for (const state of ['missing', 'unreadable', 'older', 'changed', 'claimed', 'signed']) {
  test('a ' + state + ' payment record keeps the refusal unclassified', async t => {
    const w = await setup(t), { journal } = w.source, get = journal.get;
    const answer = await w.run(async () => {
      if (state === 'missing' || state === 'unreadable') journal.get = async k => {
        if (k !== w.key) return get(k);
        if (state === 'unreadable') throw new Error('read failed');
      };
      if (state === 'older') await journal.put(w.key, { stage: 'key-closed', requestHash: coords.payloadHash });
      if (state === 'changed') await journal.put(w.key, { ...await get(w.key), operationId: 'different' });
      if (state === 'claimed') await journal.put('devnet/transfer-claims/' + lane, { transferClaims: 'dacs-chatgpt-plugin/native-transfer-claims/v1',
        claims: [{ nonce: 3, to, amountOs: coords.amountOs, expiresAt: new Date(0).toISOString() }] });
      if (state === 'signed') await journal.put('devnet/native-transfer/' + hash, { signedTransaction: payload });
      return failure('payload_mismatch');
    });
    assert.deepEqual(answer, failure('payload_mismatch'));
    journal.get = get;
    assert.equal(await w.read(), null);
    assert.equal(w.calls(), 0);
  });
}

test('a refusal belongs to one exact request and the guard that issued it', async t => {
  const w = await setup(t), other = structuredClone(request);
  other.params[0].content.timestamp++;
  await checkHold(w, other);
  assert.equal(await w.read(), null);
  assert.equal((await w.run(() => failure('sdk_error'))).error.code, refusal);
  w.operation.id = 'other';
  assert.equal(await w.read(), null);
});

test('the final admission after the key record keeps an uncertain stop held', async t => {
  const w = await setup(t);
  const answer = await w.run(async () => {
    await assert.rejects(paymentKeyCall(w.source, payload.content, () => {}, () => {
      throw Object.assign(new Error(), { code: 'writes_stopped' });
    }), { code: 'writes_stopped' });
    return failure('writes_stopped');
  });
  assert.deepEqual(answer, failure('writes_stopped'));
  w.restart();
  assert.equal(await w.read(), null);
  await assert.rejects(w.call(), { code: 'paid_approval_used' });
});

for (const [code, message] of [['writes_stopped', 'nothing was signed or sent'], ['sdk_error', 'nothing was sent']]) {
  test(code + ' before guard issuance keeps the recorded key call open', async t => {
    const w = await setup(t, { issued: false });
    const answer = await w.run(async () => {
      const observed = { retained: true };
      await assert.rejects(paymentKeyCall(w.source, payload.content, () => { observed.beforePaymentGuard = true; },
        () => { throw new Error(code); }, observed), { message: code });
      return Object.freeze({ success: false, data: null, error: Object.freeze({ code, message }) });
    });
    assert.equal(answer.error.code, code);
    assert.match(answer.error.message, /outcome is open.*check/i);
    assert.doesNotMatch(answer.error.message, /nothing was (signed|sent)/i);
    assert.deepEqual((await w.source.journal.entries()).filter(([k]) => k.startsWith('devnet/payment-key/')).map(([, row]) => row),
      [{ stage: 'key-called' }]);
    await assert.rejects(w.call(), { code: 'paid_approval_used' });
  });
}

test('a committed refusal survives loss of its acknowledgement', async t => {
  const w = await setup(t), { journal } = w.source, put = journal.put;
  journal.put = async (key, row) => {
    await put(key, row);
    if (row.stage === 'key-closed') throw new Error('interrupted');
  };
  assert.deepEqual(await w.run(() => failure('sdk_error')), failure('sdk_error'));
  w.restart();
  assert.equal((await w.read()).causeCode, 'sdk_error');
  await assert.rejects(w.call(), { code: 'paid_approval_used' });
});

test('a failed refusal save leaves the request held across restart', async t => {
  const w = await setup(t), { journal } = w.source, put = journal.put;
  journal.put = (key, row) => {
    if (row.stage === 'key-closed') throw new Error('interrupted');
    return put(key, row);
  };
  assert.deepEqual(await w.run(() => failure('sdk_error')), failure('sdk_error'));
  w.restart();
  assert.equal(await w.read(), null);
  await assert.rejects(w.call(), { code: 'paid_approval_used' });
});

test('the payment gate requires its exact retained request before calling the key', async t => {
  const w = await setup(t);
  await w.run(async () => {
    const { journal } = w.source, row = await journal.get(w.key);
    await journal.put(w.key, { ...row, call: { ...row.call, requestId: 'another' } });
    await assert.rejects(w.call(), { code: 'paid_approval_used' });
    return failure('sdk_error');
  });
  assert.equal(w.calls(), 0);
  assert.equal(await w.read(), null);
});

test('the payment code comes only from the saved wallet decision', async t => {
  const w = await setup(t);
  const answer = await w.run(async () => { await w.call(); return failure(refusal); });
  assert.equal(answer.error.code, 'sdk_error');
  assert.equal(await w.read(), null);
  assert.equal(w.calls(), 1);
});

test('number use and an older guard give no payment key proof', async t => {
  const w = await setup(t);
  assert.equal((await w.run(() => failure('upstream_unavailable'))).error.code, refusal);
  assert.equal(await retainedRefusal(w.source, w.operation, coords, () => [{ type: 'payment_handoff' }, { data: { usedNonce: 3 } }]), null);
  delete w.operation.state.protocol.nativePaymentRequestHash;
  assert.equal(await w.read(), null);
});

async function checkHold(w, input = request) {
  const { journal } = w.source, before = await journal.entries();
  let sends = 0;
  const answer = await w.run(() => { sends++; return failure('sdk_error'); }, input);
  assert.equal(sends, 0);
  assert.equal(answer.error.code, 'paid_approval_used');
  assert.match(answer.error.message, /outcome is open.*check/i);
  assert.doesNotMatch(answer.error.message, /nothing was (signed|sent)/i);
  assert.deepEqual(await journal.entries(), before);
}

for (const [status, sends] of [['settled_verified', 1], ['cancelled', 1], ['payment_handoff', 0], ['payment_uncertain', 0], ['broadcast_reported', 0],
  ['payment_failed', 0], ['payment_mismatch', 0], ['expired', 0], ['unknown', 0], [undefined, 0]]) {
  test(`another native send ${sends ? 'goes on' : 'waits'} when the order with the guarded payment is ${status}`, async t => {
    const w = await setup(t), other = { method: 'sendTransaction', params: [buildNativeTransferPayload({ from, to: '0x' + '3'.repeat(64), nonce: 4,
      amountOs: '1000000000', encoding: 'os-string', timestamp: 1000 })] };
    w.operation.status = status;
    if (!sends) return checkHold(w, other);
    let sent = 0;
    assert.deepEqual(await w.run(() => { sent++; return { success: true, data: 'TEST-sent' }; }, other), { success: true, data: 'TEST-sent' });
    assert.equal(sent, 1);
    // The guarded payment itself stays held, also when its own record cannot be found.
    await checkHold(w);
    const { journal } = w.source, { get } = journal;
    journal.get = async key => (key === w.key ? undefined : get(key));
    await checkHold(w);
  });
}

test('a busy wallet asks for a purchase check when the journal is available', async t => {
  const w = await setup(t), { journal } = w.source, lock = journal.withWalletLock;
  const before = await journal.entries();
  journal.withWalletLock = async () => { throw Object.assign(new Error(), { code: 'journal-busy' }); };
  const answer = await w.run(() => assert.fail('waiting for the lock'));
  assert.equal(answer.error.code, 'paid_approval_used');
  assert.match(answer.error.message, /busy.*check the original purchase.*available/i);
  assert.deepEqual(await journal.entries(), before);
  journal.withWalletLock = lock;
  assert.equal((await w.run(() => failure('sdk_error'))).error.code, refusal);
});

for (const stage of ['request-taken', 'key-called', 'read error', 'lock error', 'foreign']) {
  test('the wallet waits before sending on ' + stage, async t => {
    const w = await setup(t), { journal } = w.source;
    if (stage === 'read error') journal.get = async () => { throw new Error('unavailable'); };
    if (stage === 'lock error') journal.withWalletLock = async () => { throw new Error('unavailable'); };
    if (stage === 'foreign') await journal.put(w.key, { ...await journal.get(w.key), operationId: 'other' });
    if (stage === 'key-called') await w.run(async () => { await w.call(); return failure('sdk_error'); });
    if (stage === 'request-taken') {
      await w.run(async () => { await checkHold(w); return failure('sdk_error'); });
    } else await checkHold(w);
  });
}

for (const absent of [null, undefined]) {
  test(String(absent) + ' represents an absent key and an absent claim list', async t => {
    const w = await setup(t, { absent }), input = structuredClone(request);
    input.params[0].content.nonce++;
    await checkHold(w, input);
    input.params[0].content.from = '0x' + '3'.repeat(64);
    let started = 0;
    await w.run(() => paymentKeyCall(w.source, input.params[0].content, () => {}, () => { started++; }), input);
    assert.equal(started, 1);
    assert.equal((await w.run(() => failure('sdk_error'))).error.code, refusal);
  });
}

test('a present unrecognized key or claim list keeps the payment held', async t => {
  const w = await setup(t), { journal } = w.source, get = journal.get;
  for (const value of [false, 0, '', [], {}]) {
    journal.get = async k => k === w.key ? value : get(k);
    await checkHold(w);
    await assert.rejects(w.call(), { code: 'paid_approval_used' });
  }
  journal.get = async k => k === 'devnet/transfer-claims/' + lane ? false : get(k);
  assert.deepEqual(await w.run(() => failure('sdk_error')), failure('sdk_error'));
  assert.equal(await w.read(), null);
});

test('a retained sender in from keeps an unreadable payment number open', async t => {
  const { source } = await setup(t);
  const content = { ...payload.content, from, from_ed25519_address: to, nonce: null };
  await source.journal.put('devnet/native-transfer/' + hash, { signedTransaction: { content } });
  assert.equal(await noPaymentCopy(source, coords), false);
});

for (const field of ['from', 'from_ed25519_address']) {
  test('a native copy with mixed-case ' + field + ' and an unreadable number is uncertain', async t => {
    const { source } = await setup(t), payer = '0x' + 'ab'.repeat(32);
    const original = structuredClone(payload);
    original.content.from = payer;
    const content = { ...original.content, from: to, [field]: '0x' + 'Ab'.repeat(32), nonce: null };
    await source.journal.put('devnet/native-transfer/' + hash, { signedTransaction: { content } });
    assert.equal(await noPaymentCopy(source, { ...coords, from: payer, payload: original }), false);
  });
}

test('each native journal row needs readable transaction content', async t => {
  const w = await setup(t), { journal } = w.source;
  for (const signedTransaction of [null, {}, { content: [] }, { content: {} }]) {
    await journal.put('devnet/native-other/' + hash, { signedTransaction });
    assert.equal(await noPaymentCopy(w.source, coords), false);
  }
  assert.deepEqual(await w.run(() => failure('sdk_error')), failure('sdk_error'));
});

test('a reported payment holds the first wallet request before approval', async t => {
  for (const data of [{ hashNamed: true }, { usedNonce: 3 }]) {
    const w = await setup(t);
    w.events.push({ data });
    await checkHold(w);
  }
});

test('the first wallet request requires the coordinates of the issued payload', async t => {
  const w = await setup(t), changed = structuredClone(payload);
  changed.content.timestamp++;
  let live;
  bindPaymentProof(w.source.journal, { history: () => w.events }, { get: () => live });
  for (const patch of [{ operationId: 'other' }, { payloadHash: hash }, { payload: changed }, { nonceFence: 1 }, { expectedNonce: 4 }]) {
    live = { ...coords, ...patch };
    await checkHold(w);
  }
});

test('the first wallet request requires a payment handoff event', async t => {
  const w = await setup(t);
  w.events[0] = { type: 'approved' };
  await checkHold(w);
});

test('the wallet checks journal registration before taking payment locks', async t => {
  const w = await setup(t), journal = w.source.journal;
  const lock = t.mock.fn(journal.withWalletLock);
  w.source.journal = { ...journal, withWalletLock: lock };
  await checkHold(w);
  assert.equal(lock.mock.callCount(), 0);
});

test('closure requires the same request after the copy check', async t => {
  const w = await setup(t), { journal } = w.source;
  w.source.nativeTransferRefused = async () => {
    const row = await journal.get(w.key);
    await journal.put(w.key, { ...row, call: { ...row.call, requestId: 'changed' } });
    return null;
  };
  assert.deepEqual(await w.run(() => failure('sdk_error')), failure('sdk_error'));
  assert.equal((await journal.get(w.key)).call.requestId, 'changed');
});

test('the wallet rechecks live events after saving a closure', async t => {
  const w = await setup(t), { journal } = w.source, put = journal.put;
  journal.put = async (key, row) => {
    await put(key, row);
    if (key === w.key && row.stage === 'key-closed') w.events.push({ data: { hashNamed: true } });
  };
  assert.equal((await w.run(() => failure('sdk_error'))).error.code, 'paid_approval_used');
  assert.equal(await w.read(), null);
  await checkHold(w);
});

for (const data of [{ txHash: hash }, { hashNamed: true }, { usedNonce: 3 }]) {
  const name = Object.keys(data)[0];
  for (const phase of ['saving', 'replaying', 'reading']) {
    test(name + ' during the copy check holds the payment while ' + phase, async t => {
      const w = await setup(t);
      if (phase !== 'saving') assert.equal((await w.run(() => failure('sdk_error'))).error.code, refusal);
      let checks = 0;
      w.source.nativeTransferRefused = async () => {
        checks++;
        w.events.push({ type: 'payment_observed', data });
        return null;
      };
      if (phase === 'saving') {
        assert.equal((await w.run(() => failure('sdk_error'))).error.code, 'paid_approval_used');
        assert.equal((await w.source.journal.get(w.key)).call.stage, 'request-taken');
      } else if (phase === 'replaying') await checkHold(w);
      else assert.equal(await w.read(), null);
      assert.equal(checks, 1);
      assert.equal(await w.read(), null);
      await checkHold(w);
    });
  }
}

test('wallet replay and passive read both wait for proof of no retained copy', async t => {
  const w = await setup(t);
  assert.equal((await w.run(() => failure('sdk_error'))).error.code, refusal);
  await w.source.journal.put('devnet/native-transfer/' + hash, { signedTransaction: payload });
  await checkHold(w);
  assert.equal(await w.read(), null);
});

test('another open handle reads the live handoff before the first payment', async t => {
  const w = await setup(t), other = w.anotherHandle();
  let calls = 0;
  const answer = await other.run(async () => {
    await paymentKeyCall(other.source, payload.content, () => {}, () => { calls++; });
    return { success: true };
  });
  assert.equal(answer.success, true);
  assert.equal(calls, 1);
  assert.equal((await w.source.journal.get(w.key)).stage, 'key-called');
  await checkHold(w);
});

for (const state of ['named hash', 'claim', 'copy']) {
  test('another open handle waits for the purchase on a retained ' + state, async t => {
    const w = await setup(t), other = w.anotherHandle();
    if (state === 'named hash') w.events.push({ data: { hashNamed: true } });
    if (state === 'claim') await w.source.journal.put('devnet/transfer-claims/' + lane, {
      transferClaims: 'dacs-chatgpt-plugin/native-transfer-claims/v1', claims: [{ nonce: 3, to, amountOs: coords.amountOs }],
    });
    if (state === 'copy') await w.source.journal.put('devnet/native-transfer/' + hash, { signedTransaction: payload });
    await checkHold(other);
  });
}

test('the first payment waits for a live purchase protocol after the issuing handle closes', async t => {
  const w = await setup(t), other = w.anotherHandle();
  const before = await other.source.journal.entries();
  w.source.journal.close();
  const answer = await other.run(() => assert.fail('waiting for the live stores'));
  assert.equal(answer.error.code, 'paid_approval_used');
  assert.match(answer.error.message, /createProtocolPurchases.*journal.*ops.*coordinates/);
  assert.deepEqual(await other.source.journal.entries(), before);
  bindPaymentProof(other.source.journal, { history: () => w.events }, { get: () => coords });
  assert.equal((await other.run(() => failure('sdk_error'))).error.code, refusal);
});

test('a refusal waits for the live stores through the final check', async t => {
  const w = await setup(t), other = w.anotherHandle();
  const answer = await other.run(() => {
    w.source.journal.close();
    return failure('sdk_error');
  });
  assert.equal(answer.error.code, 'paid_approval_used');
  assert.match(answer.error.message, /createProtocolPurchases/);
  const row = await other.source.journal.get(w.key);
  assert.equal(row.call.stage, 'request-taken');
  assert.equal(row.code, undefined);
});

test('each live purchase store must confirm the handoff', async t => {
  const w = await setup(t);
  bindPaymentProof(w.source.journal, { history: () => [{ type: 'payment_handoff' }] }, { get: () => coords });
  w.events.push({ data: { hashNamed: true } });
  await checkHold(w);
});

test('a failed history read keeps the exact request held', async t => {
  const w = await setup(t);
  await w.run(() => {
    bindPaymentProof(w.source.journal, { history() { throw new Error('unavailable'); } }, { get: () => coords });
    return failure('sdk_error');
  });
  assert.equal((await w.source.journal.get(w.key)).call.stage, 'request-taken');
  await checkHold(w);
});

for (const code of ['user_rejected', 'busy', 'locked', 'stale_plan', 'network_binding_unavailable',
  'paid_approval_height', 'paid_approval_mismatch', 'tp1_authority_timeout', 'effect_pass_required']) {
  test(code + ' restores only the same uncalled request', async t => {
    const w = await setup(t), { journal } = w.source, prepared = await journal.get(w.key);
    assert.deepEqual(await w.run(() => failure(code)), failure(code));
    assert.deepEqual(await journal.get(w.key), prepared);
    assert.equal(await w.read(), null);
    await w.run(async () => { await w.call(); return failure(code); });
    assert.equal((await journal.get(w.key)).stage, 'key-called');
    await checkHold(w);
    assert.equal(w.calls(), 1);
  });
}

for (const first of ['reset', 'key']) {
  test('a late request waits for its own saved key call with ' + first + ' first', async t => {
    const w = await setup(t), { journal } = w.source, put = journal.put;
    const resume = Promise.withResolvers();
    let late, saved = false, calls = 0;
    journal.put = async (key, row) => {
      await put(key, row);
      if (key === w.key) saved = row.stage === 'key-called';
    };
    const call = () => paymentKeyCall(w.source, payload.content, () => {}, () => {
      assert.equal(saved, true);
      calls++;
      return { result: null };
    });
    const answer = await w.run(async () => {
      late = resume.promise.then(call);
      if (first === 'key') {
        resume.resolve();
        await late;
      }
      return failure('busy');
    });
    assert.equal(answer.error.code, 'busy');
    if (first === 'reset') {
      assert.equal((await journal.get(w.key)).stage, 'prepared');
      await w.run(async () => {
        resume.resolve();
        await assert.rejects(late, { code: 'paid_approval_used' });
        await call();
        return failure('busy');
      });
    }
    assert.equal(calls, 1);
    assert.equal((await journal.get(w.key)).stage, 'key-called');
    await checkHold(w);
  });
}

for (const state of ['different request', 'unreadable', 'copy', 'used number', 'unknown code']) {
  test('preparation stays held for ' + state, async t => {
    const w = await setup(t), { journal } = w.source, get = journal.get;
    await w.run(async () => {
      if (state === 'different request') {
        const row = await get(w.key);
        await journal.put(w.key, { ...row, call: { ...row.call, requestId: 'other' } });
      }
      if (state === 'unreadable') journal.get = async () => { throw new Error('unavailable'); };
      if (state === 'copy') await journal.put('devnet/native-transfer/' + hash, { signedTransaction: payload });
      if (state === 'used number') w.events.push({ data: { usedNonce: 3 } });
      return failure(state === 'unknown code' ? 'unknown' : 'locked');
    });
    journal.get = get;
    assert.equal((await get(w.key)).call.stage, 'request-taken');
    await checkHold(w);
  });
}

test('only the prepared row can enter a second wallet request', async t => {
  const w = await setup(t);
  await w.run(async () => { await checkHold(w); await w.call(); return failure('sdk_error'); });
  await checkHold(w);
  assert.equal(w.calls(), 1);
});

test('the first synchronous admission precedes the saved key call', async t => {
  const w = await setup(t);
  const answer = await w.run(async () => {
    await assert.rejects(paymentKeyCall(w.source, payload.content, () => { throw new Error('stop'); },
      () => assert.fail('admission required')), /stop/);
    return failure('writes_stopped');
  });
  assert.equal(answer.error.code, refusal);
});

test('a direct call before guard issuance leaves its mark for preparation', async t => {
  const w = await setup(t), { journal } = w.source;
  const earlier = structuredClone(payload);
  earlier.content.nonce = 2;
  let calls = 0;
  const observed = { retained: true };
  await paymentKeyCall(w.source, earlier.content, () => { observed.beforePaymentGuard = true; }, () => { calls++; }, observed);
  assert.equal(calls, 1);
  const op = structuredClone(w.operation);
  delete op.state.protocol.nativePaymentLaneIssued;
  delete op.state.protocol.nativePaymentRequestHash;
  await assert.rejects(armPayment(w.source, journal, op,
    { ...coords, payload: earlier, expectedNonce: 2, nonceFence: 1, payloadHash: payloadHash(earlier) }), { code: 'paid_approval_used' });
});

test('preparation requires one shared durable store and exact guard terms', async t => {
  const w = await setup(t), other = await setup(t);
  const op = structuredClone(w.operation);
  delete op.state.protocol.nativePaymentLaneIssued;
  delete op.state.protocol.nativePaymentRequestHash;
  assert.deepEqual(await armPayment(w.source, other.source.journal, op, coords), {});
  for (const patch of [{ operationId: 'other' }, { payloadHash: hash }, { expectedNonce: 4 }, { nonceFence: 1 },
    { from: to }, { target: from }, { amountOs: '1' }]) {
    await assert.rejects(armPayment(w.source, w.source.journal, op, { ...coords, ...patch }), { code: 'paid_approval_used' });
  }
});

test('closure reads the current purchase while holding the payer and key locks', async t => {
  const w = await setup(t), { journal } = w.source, lock = journal.withWalletLock, held = [];
  const locks = [];
  journal.withWalletLock = (key, work) => lock(key, async owner => {
    held.push(key);
    try { return await work(owner); } finally { held.pop(); }
  });
  w.source.nativeTransferRefused = async () => { locks.push([...held]); return null; };
  const answer = await w.run(async () => { w.operation.id = 'other'; return failure('sdk_error'); });
  assert.deepEqual(locks, [[nativeWalletLaneKey(pins, from), w.key]]);
  assert.notEqual(answer.error.code, refusal);
  assert.equal((await journal.get(w.key)).call.stage, 'request-taken');
});

for (const state of ['refused transfer', 'incomplete history', 'unreadable lane', 'native lane']) {
  test(state + ' keeps the payment open', async t => {
    const w = await setup(t), { journal } = w.source, wallet = nativeWalletLaneKey(pins, from);
    await w.run(async () => {
      if (state === 'refused transfer') w.source.nativeTransferRefused = async () => ({ cancelled: true });
      if (state === 'incomplete history') await createEffectHistory({ journal }).append({
        lane: wallet, artifactHash: hash, operationId: w.operation.id, passId: 'payment', state: 'confirm-started',
      });
      if (state === 'unreadable lane') await journal.put(wallet, { hash });
      if (state === 'native lane') await journal.put(wallet, { hash, signedTransaction: payload });
      return failure('sdk_error');
    });
    assert.equal((await journal.get(w.key)).call.stage, 'request-taken');
    assert.equal(await w.read(), null);
    await checkHold(w);
  });
}
