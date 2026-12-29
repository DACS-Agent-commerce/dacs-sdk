import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BARE_HASH_DOMAIN } from '../src/dacs/transaction-signature-domain.mjs';
import { buildNativeTransferPayload, payloadHash } from '../src/dacs/wallet-transactions.mjs';
import { EmbeddedWalletError } from '../src/public/portal/embedded-wallet/sdk-provider.mjs';
import { openDurableWalletJournal } from '../src/wallet/durable-journal.mjs';
import { createPaidApproval } from '../src/wallet/paid-approval.mjs';
import { armPayment, duringPayment, paymentKeyCall } from '../src/wallet/payment-key.mjs';
import { bindPaymentProof } from '../src/wallet/payment-proof.mjs';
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
async function prepare(w, kind, number = 1) {
  const { journal } = w, native = kind === 'payment', store = createWalletLaneView({ journal });
  const to = native ? '0x' + String(number + 1).repeat(64) : 'stor-' + String(number).repeat(40);
  const run = { early: [], later: [], failures: 0 };
  const before = w.takes.length;
  let entered = false;
  const read = async body => {
    const { message } = body.params[0];
    if (entered) {
      (w.takes.length === before ? run.early : run.later).push(message);
      if (message === run.fail && run.failures-- > 0) throw new Error('test read');
    }
    return { result: 200, response: answers[message] };
  };
  const source = { journal, pins, nativeTransferRefused: async () => null, inspectWalletNonceLane: async () => null,
    observeBinding: async () => ({}), readRpc: (_path, body) => read(body), rpc: read };
  const { payload, purchases } = native ? await payment(source, number, to, w.coords) : {
    payload: { kind: 'CREATE', transaction: { content: { type: 'storageProgram', from, to, nonce: 1, amount: '1', data: ['storageProgram', {}] } } },
  };
  const content = { ...(native ? payload : payload.transaction).content, reference_block: 1, gcr_edits: [],
    transaction_fee: { network_fee: '1', rpc_fee: '0', additional_fee: '0', rpc_address: null } };
  const request = { method: 'sendTransaction', params: [payload] };
  const callback = { method: request.method, address: from, purpose: kind, content };
  const approval = createPaidApproval({ session: { getPublicAccount: () => ({ address: from }) }, transport: source, journal: store,
    EmbeddedWalletError, clock: { now: () => 1000 }, feeCeilingOs, projectPaidWrite: async () => ({ callback, signedContent: content }) });
  const signing = approval.paidSigning;
  const provider = async () => {
    approval.approvalCheck(callback, info);
    const head = await signing.readHead();
    const check = () => signing.checkContent(content, {}, head);
    const start = () => {
      check();
      signing.keyCallStarts();
      approval.keyCallStarts(content);
      w.effects.push('signature');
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
  const view = approval.viewFor(store, copy => duringPayment(source, purchases, copy, () => store.withWalletLock(lane, provider)));
  const preview = await view.preparePaidWrite(request, { feeCeilingOs });
  const paidApproval = await view.authorizePaidWrite(preview.prepared, preview.content);
  entered = true;
  return Object.assign(run, { send: () => view.request(request, { paidApproval }) });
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
