import assert from 'node:assert/strict';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { mock } from 'node:test';
import { deserialize, serialize } from 'node:v8';
import { sourceText, useNextProfile } from './next-profile.mjs';

const file = (name) => join(process.argv[2], name);
const { order, delegation, directories, railAuthority, now, stop, fault, held } = deserialize(readFileSync(file('start')));
const retained = deserialize(readFileSync(file('chain')));
const earlier = delegation.payload.profile;
const record = (event) => appendFileSync(file('events'), event + '\n');
useNextProfile(earlier);
if (stop === 'read') registerHooks({ load(url, context, next) {
  const loaded = next(url, context);
  if (!url.endsWith('/protocol-purchases.mjs')) return loaded;
  const line = 'paid.txHash = await readPaidAgain(holder.get());';
  return { ...loaded, source: sourceText(loaded.source).replace(line, line + ' globalThis.stopAfterRead(paid.txHash);') };
} });

await import('../../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { delegatedBuyerWorld } = await import('./delegated-buyer-world.mjs');
const { APPROVAL_MS, effectsOf, ONE_OF_EACH, protocolOf, savedReport, PAYMENTS, recheck, viewOf } = await import('./paid-access-world.mjs');
const { plannedPaidPurchase } = await import('./paid-receipt-steps.mjs');
const { workEnded } = await import('../../../dacs-seller/test/helpers/payment-expiry-world.mjs');
const { PAYMENT_NOT_READ_BACK } = await import('../../src/dacs/delegated-commands.mjs');
const { DACS_SELLER_SESSION_PATHS, DACS_SELLER_HTTP_PATHS } = await import('@kynesyslabs/dacs/wire');
const cleanups = [], t = { mock, after: (fn) => cleanups.push(fn) };
const paidHost = { deadlineSecAfterCommit: 3600, nativeOptions: { directories, retained }, capabilities: (built) => ({ ...built, railAuthority, maxStartsPerHour: 12 }) };
const b = await delegatedBuyerWorld(t, { paid: true, paidHost, sessionLifetimeMs: APPROVAL_MS, savedBuyer: file('buyer.sqlite') });
b.native.setClock(now);
const p = { ...order, call: (method, args = {}) => b.service[method]({ operationId: order.id, token: order.token, ...args }) };
const state = () => protocolOf(b, p);
const row = () => b.stored(p.id);
const routes = new Set([...Object.values(DACS_SELLER_SESSION_PATHS), ...Object.values(DACS_SELLER_HTTP_PATHS)]);
const requests = () => [...routes].reduce((n, path) => n + b.sent(path).length, 0);
let before;
const { node } = b.native;
let txHash = retained.payment;
function saved(point) {
  if (stop !== point) return;
  writeFileSync(file('chain'), serialize({ ...b.native.retain(), payment: txHash }));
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

try {
  assert.equal(b.admission.binding.profile.revision, 'TEST-next');
  assert.deepEqual(state().sessionDelegation, delegation);
  if (row().status === 'awaiting_approval') {
    // Advance the world's deterministic job counter over the restored purchase.
    assert.equal(b.purchase().id, p.id);
    const { p: next } = await plannedPaidPurchase(b);
    assert.notEqual(next.jobId, p.jobId);
    assert.deepEqual(protocolOf(b, next).sessionDelegation.payload.profile, b.admission.binding.profile);
    assert.ok(protocolOf(b, next).sessionDelegation.signature);
    record('started');
    await b.handOff(p);
    assert.equal(b.approvalSignatures(), 1);
    record('approved');
    saved('handoff');
  }
  before = requests();
  if (!txHash) {
    assert.equal(row().status, 'payment_handoff');
    txHash = b.buyerPays(p);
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
      assert.deepEqual(peer.payload.profile, earlier);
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
  record('accepted');
} finally {
  for (const cleanup of cleanups.reverse()) await cleanup();
}
