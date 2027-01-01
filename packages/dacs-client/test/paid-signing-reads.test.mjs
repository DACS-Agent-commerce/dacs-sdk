import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { canonicalize } from '@kynesyslabs/dacs';
import { ownWalletDelivery } from '../src/dacs/own-wallet-delivery.mjs';
import { closeUncalledCreate } from '../src/dacs/uncalled-create.mjs';
import { BARE_HASH_DOMAIN } from '../src/dacs/transaction-signature-domain.mjs';
import { buildNativeTransferPayload, payloadHash } from '../src/dacs/wallet-transactions.mjs';
import { EmbeddedWalletError } from '../src/public/portal/embedded-wallet/sdk-provider.mjs';
import { DEVNET_AGREEMENT_KIND } from '../src/wallet/devnet-native-transport.mjs';
import { openDurableWalletJournal } from '../src/wallet/durable-journal.mjs';
import { withOpenCreate } from '../src/wallet/key-calls.mjs';
import { createPaidApproval } from '../src/wallet/paid-approval.mjs';
import { armPayment, duringPayment, paymentKeyCall } from '../src/wallet/payment-key.mjs';
import { bindPaymentProof } from '../src/wallet/payment-proof.mjs';
import { nativePayloadDigest } from '../src/wallet/payload-helpers.mjs';
import { setPaymentTime } from '../src/wallet/payment-time.mjs';
import { createWalletLaneView, walletLane, walletLaneKey } from '../src/wallet/wallet-lane.mjs';
import { buyer as from, pins } from './helpers/paid-create-nonce.mjs';

const feeCeilingOs = '50000000000', lane = walletLane({ ...pins, address: from });
const info = { nodeVersion: { version: '0.9.8' }, forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } } };
const answers = { getNetworkInfo: info, getAddressNonce: 0, getNetworkParameters: { networkFee: 1, rpcFee: 0 }, getLastBlockNumber: 1 };
const reads = Object.keys(answers);

function wallet(t) {
  const dir = mkdtempSync(join(tmpdir(), 'paid-reads-')), path = join(dir, 'journal.sqlite');
  const w = { takes: [], effects: [], coords: new Map(), reopen() { w.journal.close(); open('open'); } };
  function open(mode) {
    w.journal = openDurableWalletJournal({ path, mode });
    bindPaymentProof(w.journal, { history: () => [{ type: 'payment_handoff' }] }, w.coords);
    const { put } = w.journal;
    w.journal.put = async (key, value) => {
      await put(key, value);
      const row = value.call ?? value;
      if (row.stage === 'request-taken') w.takes.push({ key, row, value });
    };
  }
  open('create');
  t.after(() => { w.journal.close(); rmSync(dir, { recursive: true, force: true }); });
  return w;
}

async function payment(source, number, to, coordinates) {
  const { journal } = source, amountOs = '1000000000', jobId = 'job-' + number, hash = String(number).repeat(64);
  const payload = buildNativeTransferPayload({ from, to, amountOs, nonce: 1, timestamp: 1000, encoding: 'os-string' });
  const create = { metadata: { artifactKind: 'Agreement' }, data: { jobId } };
  await journal.put(walletLaneKey(lane), { stage: 'broadcast-accepted', lane, signatureDomain: BARE_HASH_DOMAIN, hash,
    signedTransaction: { hash, content: { data: ['storageProgram', create] } } });
  const protocol = { agreement: { anchorReceipt: { transactionRef: { value: hash } } } };
  const operation = { id: 'purchase-' + number, status: 'payment_handoff', terms: { buyer: { wallet: from }, protocol: { jobId } }, state: { protocol } };
  const coords = { operationId: operation.id, payload, payloadHash: payloadHash(payload), from, target: to, amountOs, expectedNonce: 1, nonceFence: 0 };
  coordinates.set(operation.id, coords);
  Object.assign(protocol, await armPayment(source, journal, operation, coords), { nativePaymentLaneIssued: true });
  return { payload, purchases: { findByJobId: id => id === jobId ? operation : null } };
}

// A scripted provider uses the actual paid gate, both journal protocols and a counting transaction key.
// `twoSided` marks the write as one of a two-sided order: a payment by its payment time, a CREATE by the seller's record from the buyer.
async function prepare(w, kind, number = 1, { twoSided = false } = {}) {
  const { journal } = w, native = kind === 'payment', lanes = createWalletLaneView({ journal });
  // The desktop buyer hands over only these three methods, each a function of its own.
  const store = w.forwarding ? { get: key => lanes.get(key), put: (key, row) => lanes.put(key, row), withWalletLock: (key, work) => lanes.withWalletLock(key, work) } : lanes;
  const to = native ? '0x' + String(number + 1).repeat(64) : 'stor-' + String(number).repeat(40);
  const run = { early: [], later: [], failures: 0 };
  const before = w.takes.length;
  let entered = false;
  const read = async body => {
    const { message } = body.params[0];
    if (entered) {
      (w.takes.length === before ? run.early : run.later).push(message);
      if (message === run.fail && run.failures-- > 0) throw new Error('test read');
      if (w.takes.length > before && message === run.lateFailure) throw new Error('test fresh read');
    }
    return { result: 200, response: (entered && run.answers?.[message]) || answers[message] };
  };
  const source = { journal, pins, nativeTransferRefused: async () => null, inspectWalletNonceLane: async () => null,
    observeBinding: async () => ({}), readRpc: (_path, body) => read(body), rpc: read };
  const { payload, purchases } = native ? await payment(source, number, to, w.coords) : {
    payload: { kind: 'CREATE', transaction: { content: { type: 'storageProgram', from, to, nonce: 1, amount: '1', data: ['storageProgram', {}] } } },
  };
  if (twoSided && native) setPaymentTime(store, from, await nativePayloadDigest(payload.content), () => 30_000);
  if (twoSided && !native) {
    Object.assign(payload, { kind: DEVNET_AGREEMENT_KIND, owner: from });
    payload.transaction.content.data[1] = { data: { parties: [{ role: 'seller', vetRecordRef: { signer: from } }] } };
  }
  const content = { ...(native ? payload : payload.transaction).content, reference_block: 1, gcr_edits: [],
    transaction_fee: { network_fee: '1', rpc_fee: '0', additional_fee: '0', rpc_address: null } };
  const request = { method: 'sendTransaction', params: [payload] };
  const callback = { method: request.method, address: from, purpose: kind, content };
  const approval = createPaidApproval({ session: { getPublicAccount: () => ({ address: from }) }, transport: source, journal: store,
    EmbeddedWalletError, clock: { now: () => 1000 }, feeCeilingOs, projectPaidWrite: async () => ({ callback, signedContent: content }) });
  const signing = approval.paidSigning;
  const provider = async () => {
    if (run.stop) throw new Error('stop after take');
    approval.approvalCheck(callback, info);
    const resume = AsyncLocalStorage.snapshot();
    run.saveCall = () => resume(() => signing.saveKeyCall(content));
    const head = await signing.readHead().catch(async error => {
      await run.onFailedRead?.();
      if (run.sendError) throw run.sendError;
      return error;
    });
    if (head instanceof Error) return { success: false, data: null, error: { code: 'sdk_error' } };
    const check = () => signing.checkContent(content, {}, head);
    const start = () => {
      check();
      signing.keyCallStarts();
      approval.keyCallStarts(content);
      w.effects.push('signature');
      if (run.refuseKey) throw new Error('key refused');
    };
    if (native) await paymentKeyCall(source, content, check, start);
    else {
      check();
      await signing.saveKeyCall(content);
      await signing.withKeyCall(content, start);
    }
    w.effects.push('confirm', 'send');
    return { success: true };
  };
  const view = approval.viewFor(store, copy => duringPayment(source, purchases, copy, () => store.withWalletLock(lane, async () => {
    try { return await provider(); } catch (error) {
      if (run.stop || error === run.sendError) throw error;
      await signing.abandon(content);
      return { success: false, data: null, error: { code: 'sdk_error' } };
    }
  })));
  const preview = await view.preparePaidWrite(request, { feeCeilingOs });
  const paidApproval = await view.authorizePaidWrite(preview.prepared, preview.content);
  entered = true;
  return Object.assign(run, { content, purchases, send: () => view.request(request, { paidApproval }) });
}

for (const kind of ['CREATE', 'payment']) for (const message of reads) {
  test(kind + ' retries only ' + message + ' before its single take', async t => {
    const w = wallet(t), run = await prepare(w, kind);
    Object.assign(run, { fail: message, failures: 1 });
    assert.deepEqual(await run.send(), { success: true });
    const order = reads.flatMap(name => name === message ? [name, name] : [name]);
    assert.deepEqual(run.early, kind === 'payment' ? [...order, 'getNetworkInfo'] : order);
    assert.deepEqual(run.later, kind === 'payment' ? ['getLastBlockNumber'] : ['getNetworkInfo', 'getLastBlockNumber']);
    assert.equal(w.takes.length, 1);
    assert.deepEqual(w.effects, ['signature', 'confirm', 'send']);
  });

  for (const reopen of [false, true]) test(kind + ' refuses two failures of ' + message + ' and allows a new purchase' + (reopen ? ' after reopening' : ''), async t => {
    const w = wallet(t), run = await prepare(w, kind);
    const before = await w.journal.entries();
    Object.assign(run, { fail: message, failures: 2 });
    const answer = await run.send();
    assert.equal(answer.error.code, 'paid_approval_not_taken');
    assert.match(answer.error.message, /never reached the transaction key/);
    assert.equal((await run.send()).error.code, 'paid_approval_used');
    assert.deepEqual(run.early, [...reads.slice(0, reads.indexOf(message) + 1), message]);
    assert.deepEqual([w.takes, w.effects, await w.journal.entries()], [[], [], before]);
    if (reopen) w.reopen();
    const next = await prepare(w, kind, 2);
    assert.deepEqual(await next.send(), { success: true });
    assert.equal(w.takes.length, 1);
    assert.deepEqual(w.effects, ['signature', 'confirm', 'send']);
  });
}

for (const kind of ['CREATE', 'payment']) {
  test(kind + ' signs once with finite fees', async t => {
    const w = wallet(t), run = await prepare(w, kind);
    run.answers = { getNetworkParameters: { networkFee: 2, rpcFee: 0 } };
    assert.deepEqual(await run.send(), { success: true });
    assert.deepEqual(w.effects, ['signature', 'confirm', 'send']);
  });

  // JSON.parse reads 1e999 as Infinity.
  for (const [name, fees] of [['NaN', { networkFee: NaN, rpcFee: 0 }], ['infinite', JSON.parse('{"networkFee":1,"rpcFee":1e999}')]]) {
    test(kind + ' of a two-sided order refuses a fee answer that is ' + name + ' before the key', async t => {
      const w = wallet(t), run = await prepare(w, kind, 1, { twoSided: true }), before = await w.journal.entries();
      run.answers = { getNetworkParameters: fees };
      assert.equal((await run.send()).error.code, 'paid_approval_not_taken');
      assert.deepEqual([w.takes, w.effects, await w.journal.entries()], [[], [], before]);
    });

    // As in Phase 0: a fee that is not a finite number is an unreadable answer and ends the request before the key.
    test(kind + ' of an ordinary order refuses a fee answer that is ' + name + ' before the key', async t => {
      const w = wallet(t), run = await prepare(w, kind), before = await w.journal.entries(), approved = structuredClone(run.content);
      run.answers = { getNetworkParameters: fees };
      assert.equal((await run.send()).error.code, 'paid_approval_not_taken');
      assert.equal((await run.send()).error.code, 'paid_approval_used');
      assert.deepEqual([w.takes, w.effects, await w.journal.entries(), run.content], [[], [], before, approved]);
    });
  }

  test(kind + ' closes only its own failed fresh head read and a new request can use the wallet', async t => {
    const w = wallet(t), run = await prepare(w, kind);
    run.lateFailure = 'getLastBlockNumber';
    const answer = await run.send();
    assert.equal(answer.success, false);
    assert.deepEqual(w.effects, []);
    const [{ key, row }] = w.takes;
    w.reopen();
    const closed = await w.journal.get(key);
    assert.equal(closed.stage, 'key-closed');
    assert.equal(closed.requestHash, row.requestHash);
    if (kind === 'payment') {
      assert.equal(closed.code, 'payment_refused_before_signature');
      assert.equal(answer.error.code, closed.code);
    } else assert.deepEqual(closed, { stage: 'key-closed', requestHash: row.requestHash });
    const next = await prepare(w, kind, 2);
    assert.deepEqual(await next.send(), { success: true });
    assert.notEqual(w.takes[1].row.requestId, row.requestId);
    assert.notEqual(w.takes[1].row.requestHash, row.requestHash);
    assert.deepEqual(await w.journal.get(key), closed);
    assert.deepEqual(w.effects, ['signature', 'confirm', 'send']);
  });

  for (const fault of ['close', 'stop', 'call save', 'key refusal']) {
    test(kind + ' remains held after ' + fault + ' across a restart', async t => {
      const w = wallet(t), run = await prepare(w, kind);
      let attempted = 0;
      if (fault === 'close') {
        run.lateFailure = 'getLastBlockNumber';
        w.journal.compareAndPut = async () => { attempted++; throw new Error('test close failure'); };
      }
      if (fault === 'call save') {
        const { put } = w.journal;
        w.journal.put = async (key, row) => {
          if (row.stage === 'key-called') { attempted++; throw new Error('test call save failure'); }
          return put(key, row);
        };
      }
      run.refuseKey = fault === 'key refusal';
      run.stop = fault === 'stop';
      if (run.stop) await assert.rejects(run.send(), /stop after take/);
      else assert.equal((await run.send()).success, false);
      if (['close', 'call save'].includes(fault)) assert.equal(attempted, 1);
      const [{ key, value }] = w.takes;
      w.reopen();
      const saved = await w.journal.get(key);
      if (run.refuseKey) assert.equal(saved.stage, 'key-called');
      else if (kind === 'CREATE' && run.stop) assert.deepEqual(saved, { stage: 'key-closed', requestHash: value.requestHash });
      else assert.deepEqual(saved, value);
      // A fresh approval of this exact request cannot replace a take, call or closure.
      if (kind === 'CREATE') assert.equal((await (await prepare(w, kind)).send()).error.code, 'paid_approval_used');
      else {
        const { payload } = w.coords.get('purchase-1');
        const answer = await duringPayment({ journal: w.journal, pins }, run.purchases, { method: 'sendTransaction', params: [payload] }, () => assert.fail('payment reopened'));
        assert.equal(answer.error.code, 'paid_approval_used');
      }
      assert.deepEqual(await w.journal.get(key), saved);
      assert.deepEqual(w.effects, run.refuseKey ? ['signature'] : []);
    });
  }
}

for (const reopen of [false, true]) test('a desktop CREATE whose fresh read fails closes its row, and the next purchase signs once ' + (reopen ? 'after a restart' : 'in the same process'), async t => {
  const w = Object.assign(wallet(t), { forwarding: true }), run = await prepare(w, 'CREATE');
  run.lateFailure = 'getLastBlockNumber';
  assert.equal((await run.send()).error.code, 'sdk_error');
  const [{ key, row }] = w.takes, closed = { stage: 'key-closed', requestHash: row.requestHash };
  assert.deepEqual([await w.journal.get(key), w.effects], [closed, []]);
  if (reopen) w.reopen();
  assert.equal((await (await prepare(w, 'CREATE')).send()).error.code, 'paid_approval_used');
  assert.deepEqual([await w.journal.get(key), w.effects], [closed, []]);
  assert.deepEqual(await (await prepare(w, 'CREATE', 2)).send(), { success: true });
  assert.deepEqual([await w.journal.get(key), w.effects], [closed, ['signature', 'confirm', 'send']]);
});

for (const failClose of [false, true]) test('CREATE send throws after a failed head read and the close ' + (failClose ? 'fails' : 'succeeds'), async t => {
  const w = wallet(t), run = await prepare(w, 'CREATE');
  run.lateFailure = 'getLastBlockNumber';
  run.sendError = new Error('send failed after read');
  let attempts = 0;
  if (failClose) {
    w.journal.compareAndPut = async () => { attempts++; throw new Error('test close failure'); };
    await assert.rejects(run.send(), error => error === run.sendError);
    assert.equal(attempts, 1);
  } else await assert.rejects(run.send(), error => error === run.sendError);
  assert.ok(run.later.includes(run.lateFailure));
  assert.equal(w.takes.length, 1);
  const [{ key, row }] = w.takes;
  w.reopen();
  if (failClose) {
    assert.deepEqual(await w.journal.get(key), row);
    assert.equal((await (await prepare(w, 'CREATE')).send()).error.code, 'paid_approval_used');
    assert.deepEqual(await w.journal.get(key), row);
  } else {
    assert.deepEqual(await w.journal.get(key), { stage: 'key-closed', requestHash: row.requestHash });
  }
  assert.deepEqual(w.effects, []);
});

test('the fresh domain can still fail after the take, before the provider', async t => {
  const w = wallet(t), run = await prepare(w, 'CREATE');
  run.lateFailure = 'getNetworkInfo';
  assert.equal((await run.send()).success, false);
  assert.deepEqual(run.later, ['getNetworkInfo']);
  assert.deepEqual(w.effects, []);
  const [{ key, row }] = w.takes;
  assert.deepEqual(await w.journal.get(key), { stage: 'key-closed', requestHash: row.requestHash });
});

for (const change of ['requestId', 'nonce', 'requestHash', 'extra', 'stage', 'lock']) {
  test('the closing transaction refuses a changed ' + change, async t => {
    const w = wallet(t), run = await prepare(w, 'CREATE'), { journal } = w;
    const { compareAndPut } = journal;
    let expected, refused;
    journal.compareAndPut = async (key, row, end, locks) => {
      expected = row;
      if (change === 'lock') {
        const db = new DatabaseSync(journal.path);
        try { db.prepare('DELETE FROM locks WHERE key = ?').run(walletLaneKey(lane)); } finally { db.close(); }
      } else {
        const other = openDurableWalletJournal({ path: journal.path, mode: 'open' });
        expected = { ...row, [change]: change === 'nonce' ? 2 : change === 'stage' ? 'key-called' : 'different' };
        try { await other.put(key, expected); } finally { other.close(); }
      }
      try { await compareAndPut(key, row, end, locks); } catch (error) { refused = error.code; throw error; }
    };
    run.lateFailure = 'getLastBlockNumber';
    assert.equal((await run.send()).success, false);
    assert.equal(refused, 'journal-fenced');
    assert.deepEqual(await journal.get(w.takes[0].key), expected);
    assert.deepEqual(w.effects, []);
  });
}

for (const first of ['close', 'key save']) test('concurrent fresh read failure and key admission, ' + first + ' first', async t => {
  const w = wallet(t), run = await prepare(w, 'CREATE'), { journal } = w;
  const { compareAndPut } = journal;
  let competing, closed = 0;
  run.lateFailure = 'getLastBlockNumber';
  if (first === 'key save') run.onFailedRead = () => { competing = run.saveCall(); };
  journal.compareAndPut = async (...args) => {
    closed++;
    competing = assert.rejects(run.saveCall(), { code: 'paid_approval_used' });
    return compareAndPut(...args);
  };
  assert.equal((await run.send()).success, false);
  assert.ok(competing);
  await competing;
  const saved = await journal.get(w.takes[0].key);
  assert.deepEqual([closed, saved.stage], first === 'close' ? [1, 'key-closed'] : [0, 'key-called']);
  if (first === 'close') {
    await assert.rejects(withOpenCreate(journal, pins, { content: run.content }, () => w.effects.push('signature')), { code: 'paid_approval_used' });
  }
  assert.deepEqual(w.effects, []);
});

test('the closed request still needs exclusive delivery and both history checks without a signing source', async t => {
  const w = wallet(t), run = await prepare(w, 'CREATE');
  run.lateFailure = 'getLastBlockNumber';
  await run.send();
  w.reopen();
  const { journal } = w, [{ key, row: { requestHash } }] = w.takes, closed = await journal.get(key);
  const plan = { owner: from, nativeAddress: run.content.to, nonce: 1 };
  const sourceCapability = { journal, pins, readRpc: () => assert.fail('no history to verify') };
  const checks = [];
  const retire = state => journal.withWalletLock(walletLaneKey(lane), () => closeUncalledCreate({
    plan, journal, sourceCapability, requestHash, expected: canonicalize(closed), write: () => assert.fail('already closed'),
    record(_plan, refused, confirmed, matches) {
      checks.push([state, refused, confirmed]);
      return ownWalletDelivery(({ operationId }) => ({ operationId, complete: true, delivery: { state, requestHash } }),
        { accountId: 'buyer', id: 'purchase' }, requestHash) && matches();
    },
  }));
  await assert.rejects(retire('issued'), { code: 'agreement_handoff_issued' });
  await retire('own-wallet');
  assert.deepEqual(checks, [['issued', true, false], ['own-wallet', true, false], ['own-wallet', true, true]]);
  assert.deepEqual(await journal.get(key), closed);
});
