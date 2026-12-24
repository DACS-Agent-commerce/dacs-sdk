// A paid order's Deliverable CREATE that the node accepted and then lost: a claim sends the same bytes again once they are due. A stop
// that meets that resend only delays it: once KILL is removed, the buyer's next claim makes it, or, when the wallet had already
// counted the try, a claim after the next gap.
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

const { resumeHostWorld, resumeJob } = await import('./helpers/seller-resume-host-world.mjs');
const { AFTER_LEASE_MS, brief, claimMoments } = await import('./helpers/claim-moments.mjs');
const { jsonResponse } = await import('./helpers/seller-node-wallet-world.mjs');
const { TP1_APPROVED_IDENTITY_RECORD } = await import('@kynesyslabs/dacs/wire');
const { suspensionState } = await import('../src/dacs/operation-suspension.mjs');
const { deliverableAddress } = await import('../src/dacs/purchase-protocol.mjs');
const { setKitOperationGuardForTest: setGuard } = await import('../src/kit-operation-guard.mjs');

const TEST = { timeout: 300_000 };
const UNAVAILABLE = { result: 503, response: 'TEST-unavailable', require_reply: false, extra: null };
const NOT_YET_KNOWN = { result: 200, response: { state: 'unknown' }, require_reply: false, extra: '' };
const NOT_FOUND = { result: 400, response: 'error', require_reply: false, extra: null };
const FIRST_BLOCK = { result: 200, response: { number: 0, status: 'confirmed', hash: TP1_APPROVED_IDENTITY_RECORD.chainIdentity }, require_reply: false, extra: '' };

// Where a stop can meet the resend, each as the first such node request of the claim that makes it: the status read is the claim's
// readback, the transaction read is the resend pass's own, and the network read after the confirmation comes with the resend already
// authenticated. The wallet counts the try after that transaction read and before it checks the stop for the confirmation.
const BEFORE_THE_PASS = 'getTransactionStatus', IN_THE_PASS = 'getTxByHash', AT_THE_CONFIRMATION = 'confirmTx', AFTER_THE_AUTHENTICATION = 'getNetworkInfo';
// Past the wait before the first try, and past the wait after it, in whole seconds as block times are.
const FIRST_GAP_MS = 601_000, SECOND_GAP_MS = 1_201_000;

// Pays a new order whose Deliverable CREATE the node accepts and loses: it knows nothing of that CREATE until the same bytes come again,
// and applies those. The next claim comes when they are due, and `stop()` runs once, at its first `name` for them. `claim(ms)` is the
// buyer's claim `ms` later, by default past the lease.
async function stoppedResend(t, name, stop) {
  const r = await resumeHostWorld(t), moments = claimMoments(r), jobId = resumeJob(1), address = deliverableAddress(jobId), seen = new Set();
  let hash = null, lost = false, due = false, stopped = false, statusReads = 0;
  const meet = (event) => {
    if (!due) return;
    if (event === name && !seen.has(event)) { stopped = true; stop(r); }
    seen.add(event);
  };
  const reply = (row) => {
    const call = row.body?.params?.[0], sent = call?.extra === 'broadcastTx' ? call.data?.response?.data?.transaction : undefined;
    if (hash === null && sent?.content?.data?.[1]?.metadata?.logicalAddress === address) { hash = sent.hash; lost = true; return jsonResponse({ result: 200, response: null, require_reply: false, extra: { confirmationBlock: 2, lastBlockNumber: 1, published: true, hash, disposition: 'mempool' } }); }
    if (sent?.hash === hash) lost = false;
    if (!lost) return undefined;
    if (call?.message === 'getBlockByNumber' && call.data?.blockNumber === 0) return jsonResponse(FIRST_BLOCK);
    if (call?.message === 'getNetworkInfo' && seen.has('confirmTx')) meet('getNetworkInfo');
    if (call?.data?.hash !== hash) return undefined;
    const request = call.extra ?? call.message;
    meet(request);
    if (request === 'getTransactionStatus') return jsonResponse(statusReads++ === 0 ? UNAVAILABLE : NOT_YET_KNOWN);
    return request === 'getTxByHash' ? jsonResponse(NOT_FOUND) : undefined;
  };
  r.world.addReply(reply);
  const held = await r.pay(jobId), sends = () => r.broadcasts(jobId, address);
  assert.equal(sends().length, 1, brief(held));
  const claim = (ms = AFTER_LEASE_MS) => { r.clock.advance(ms); return r.payment(jobId); };
  assert.notEqual((await claim()).body?.delivery?.status, 'delivered');
  assert.equal(sends().length, 1, 'nothing is sent again before it is due');
  due = true;
  const refused = await claim(FIRST_GAP_MS - AFTER_LEASE_MS);
  assert.ok(stopped, brief(refused));
  assert.equal(sends().length, 1, 'nothing is sent again after the stop');
  return { r, sends, claim,
    recoveries: async () => (await suspensionState(r.files.dataDirectory)).filter(({ operationId }) => operationId === `demo/recovery/${hash}`).map(({ state, cause }) => [state, cause]),
    async restart() { await moments.restart(); r.world.addReply(reply); } };
}
const killFile = (r) => join(r.files.dataDirectory, 'KILL');

for (const [title, moment, restart, counted] of [
  ['before its pass', BEFORE_THE_PASS, true, false],
  ['inside its pass, before its first request', IN_THE_PASS, true, true],
  ['at its confirmation, before its send', AT_THE_CONFIRMATION, false, true],
  ['once it is authenticated, before its send', AFTER_THE_AUTHENTICATION, true, true],
]) {
  test(`KILL that meets the resend of a paid order's lost Deliverable ${title} delays it, and once KILL is removed the same bytes are sent once more${counted ? ', after the next gap' : ''}`, TEST, async (t) => {
    const w = await stoppedResend(t, moment, (r) => writeFileSync(killFile(r), ''));
    assert.deepEqual(await w.recoveries(), []);
    rmSync(killFile(w.r));
    if (restart) await w.restart();
    let answer = await w.claim();
    if (counted) {
      assert.notEqual(answer.body?.delivery?.status, 'delivered', brief(answer));
      assert.equal(w.sends().length, 1, 'the counted try waits for its next gap');
      answer = await w.claim(SECOND_GAP_MS - AFTER_LEASE_MS);
    }
    assert.equal(answer.body?.delivery?.status, 'delivered', brief(answer));
    const [first, second, ...more] = w.sends();
    assert.deepEqual([second, more], [first, []], 'the same signed bytes, once more');
  });
}

test('the operation guard switched off before the resend of a paid order\'s lost Deliverable suspends that resend, which stays suspended once the guard is on again', TEST, async (t) => {
  t.after(() => setGuard('testnet-tp1'));
  const w = await stoppedResend(t, BEFORE_THE_PASS, () => setGuard('off'));
  setGuard('testnet-tp1');
  assert.deepEqual(await w.recoveries(), [['suspended', 'kit_operation_guard_off']]);
  const answer = await w.claim();
  assert.notEqual(answer.body?.delivery?.status, 'delivered', brief(answer));
  assert.equal(w.sends().length, 1);
});
