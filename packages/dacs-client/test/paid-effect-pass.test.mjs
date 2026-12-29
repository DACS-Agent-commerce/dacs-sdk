// The keystore's real pass, a scripted node and a clock advanced only by the test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { agreementRequest, networkInfo, ok, T0 } from './helpers/tp1-node-fixture.mjs';
import { buildCountingSigns, keystoreDir, keystoreWorld } from './helpers/keystore-world.mjs';

const { BARE_HASH_DOMAIN } = await import('../src/dacs/transaction-signature-domain.mjs');
const { buildNativeTransferPayload, payloadHash } = await import('../src/dacs/wallet-transactions.mjs');
const { armPayment } = await import('../src/wallet/payment-key.mjs');
const { bindPaymentProof } = await import('../src/wallet/payment-proof.mjs');
const { walletLane, walletLaneKey } = await import('../src/wallet/wallet-lane.mjs');
const feeCeilingOs = '50000000000';

// The issued guard for a purchase whose Agreement was already accepted.
async function payment(w, purchase) {
  const { from, to } = w.request().params[0].content, jobId = '01M5YKPJG0248H248H248H248H', hash = 'a'.repeat(64);
  const lane = walletLane({ ...w.session.transport.pins, address: from }), deadline = T0 + 1_800_000, expiry = new Date(deadline).toISOString();
  const terms = { deadline, payoutBindings: [{ payeeAddress: to }] };
  const data = ['storageProgram', { metadata: { artifactKind: 'Agreement' }, data: { jobId, terms } }];
  await w.journal.put(walletLaneKey(lane), { lane, stage: 'broadcast-accepted', signatureDomain: BARE_HASH_DOMAIN, hash, nonce: 1,
    signedTransaction: { hash, content: { type: 'storageProgram', from, nonce: 1, data } } });
  w.node.nonce = 1;
  const protocol = { agreement: { terms, artifact: { terms }, anchorReceipt: { transactionRef: { value: hash } } } };
  Object.assign(purchase, { id: 'purchase', status: 'payment_handoff', expiresAt: expiry,
    terms: { buyer: { wallet: from }, approvalExpiresAt: expiry, protocol: { jobId } }, state: { protocol } });
  const amountOs = '1000000000';
  const payload = buildNativeTransferPayload({ from, to, amountOs, nonce: 2, timestamp: T0, encoding: 'os-string' });
  const coords = { operationId: purchase.id, payload, payloadHash: payloadHash(payload), from, target: to, amountOs, expectedNonce: 2, nonceFence: 1 };
  bindPaymentProof(w.journal, { history: () => [{ type: 'payment_handoff' }] }, { get: () => coords });
  Object.assign(protocol, await armPayment(w.session.transport, w.journal, purchase, coords), { nativePaymentLaneIssued: true });
  assert.equal(protocol.nativePaymentRequestHash, coords.payloadHash);
  return { method: 'sendTransaction', params: [payload] };
}

async function prepared(t, kind = 'CREATE') {
  const purchase = {}, purchases = { findByJobId: id => id === purchase.terms?.protocol.jobId ? purchase : null };
  const w = await keystoreWorld(t, keystoreDir(t).file(), { purchases });
  const counts = await buildCountingSigns(t, w);
  const request = kind === 'CREATE' ? await agreementRequest(w) : await payment(w, purchase);
  const { session, journal, clock } = w, preview = await session.preparePaidWrite(request, { feeCeilingOs });
  const takes = [], put = journal.put;
  t.mock.method(journal, 'put', async function (key, row) {
    if ((row?.call ?? row)?.stage === 'request-taken') takes.push(key);
    return put.call(this, key, row);
  });
  const authorize = () => session.authorizePaidWrite(preview.prepared, preview.content);
  async function send(paidApproval, onRequestRefusal) {
    const fence = await w.passOwner.acquireConnectionFence();
    try {
      const pass = session.effectPass({ fence, deadline: clock.now() + 10_000, refreshAuthority() {}, finalStop() {},
        synchronousChecks: [], feeCeilingOs, onRequestRefusal });
      return await session.runInEffectPass(pass, () => session.wallet.request(request, { paidApproval }));
    } finally { fence.release(); }
  }
  return Object.assign(w, { authorize, send, counts, takes });
}

const messageOf = row => row.body?.params[0]?.message;
for (const kind of ['CREATE', 'payment']) {
  test(kind + ' completes the four reads and one retry before the signing pass', async t => {
    const w = await prepared(t, kind), reads = [];
    let heads = 0;
    w.node.intercept = row => {
      w.clock.advance(320);
      const message = messageOf(row);
      if (message !== 'getBlockByNumber') reads.push(message);
      if (message === 'getLastBlockNumber' && !heads++) throw new Error('test timeout');
      return null;
    };
    const permit = await w.authorize();
    assert.deepEqual(reads.slice(-5), ['getNetworkInfo', 'getAddressNonce', 'getNetworkParameters', 'getLastBlockNumber', 'getLastBlockNumber']);
    assert.deepEqual([w.takes, w.counts.inSign], [[], 0]);
    const start = w.clock.now(), effects = [];
    w.node.intercept = row => {
      if (row.body?.method === 'execute') effects.push([row.body.params[0].extra, w.clock.now() - start]);
      w.clock.advance(320);
      if (messageOf(row) === 'getLastBlockNumber') heads++;
      return null;
    };
    const sent = await w.send(permit);
    assert.equal(sent.success, true, JSON.stringify(sent));
    assert.deepEqual([w.takes.length, w.counts.inSign, heads], [1, 1, 4]);
    assert.deepEqual(effects.map(([phase]) => phase), ['confirmTx', 'broadcastTx']);
    assert.ok(effects.every(([, elapsed]) => elapsed < 10_000));
    assert.equal((await w.send(permit)).error.code, 'paid_approval_used');
  });

  test(kind + ' cannot take at the deadline after a journal wait', async t => {
    const w = await prepared(t, kind), permit = await w.authorize(), before = await w.journal.entries();
    const get = w.journal.get;
    let waited = false;
    t.mock.method(w.journal, 'get', async function (key) {
      const row = await get.call(this, key);
      if (!waited && (kind === 'CREATE' ? key.includes('stor-') : row?.stage === 'prepared')) {
        waited = true;
        w.clock.advance(10_000);
      }
      return row;
    });
    const answer = await w.send(permit);
    assert.equal(waited, true);
    assert.equal(answer.error.code, 'tp1_authority_timeout');
    assert.deepEqual([w.takes, w.counts.inSign, await w.journal.entries()], [[], 0, before]);
  });
}

test('the early reads still spend the original approval time', async t => {
  const w = await prepared(t);
  w.node.intercept = row => {
    if (messageOf(row) === 'getLastBlockNumber') w.clock.advance(900_000);
    return null;
  };
  await assert.rejects(w.authorize(), { code: 'paid_approval_expired' });
  assert.deepEqual([w.takes, w.counts.inSign], [[], 0]);
});

for (const fault of ['missing domain', 'missing chain id', 'changed domain']) {
  test('CREATE provider read after the take with ' + fault, async t => {
    const w = await prepared(t), permit = await w.authorize();
    let infos = 0;
    w.node.intercept = row => {
      if (messageOf(row) !== 'getNetworkInfo' || ++infos !== 2) return null;
      const info = networkInfo(w.node, { signatureDomain: { activated: true } }).response;
      if (fault === 'missing domain') delete info.forks.signatureDomain;
      if (fault === 'missing chain id') delete info.chainId;
      if (fault === 'changed domain') info.chainId = 7;
      return Response.json(ok(info));
    };
    const answer = await w.send(permit), changed = fault === 'changed domain';
    assert.equal(answer.error.code, changed ? 'paid_approval_mismatch' : 'upstream_unavailable');
    assert.deepEqual([w.takes.length, w.counts.inSign, w.node.broadcasts.length], [1, 0, 0]);
    const row = await w.journal.get(w.takes[0]);
    assert.equal(row.stage, changed ? 'request-taken' : 'key-closed');
    if (!changed) assert.equal(row.reason, 'key-never-called');
  });
}

for (const fault of ['missing once', 'missing twice', 'inactive']) {
  test('early denomination fork ' + fault, async t => {
    const w = await prepared(t);
    let infos = 0;
    w.node.intercept = row => {
      if (messageOf(row) !== 'getNetworkInfo' || ++infos === 1) return null;
      if (fault === 'inactive') return Response.json(networkInfo(w.node, { osDenomination: { activated: false } }));
      return fault === 'missing twice' || infos === 2 ? Response.json(ok({})) : null;
    };
    const permit = await w.authorize();
    assert.equal(infos, fault === 'inactive' ? 2 : 3);
    const answer = await w.send(permit);
    if (fault === 'missing once') {
      assert.deepEqual([answer.success, w.takes.length, w.counts.inSign], [true, 1, 1]);
    } else {
      assert.equal(answer.error.code, fault === 'inactive' ? 'os_denomination_required' : 'paid_approval_not_taken');
      assert.deepEqual([w.takes, w.counts.inSign], [[], 0]);
    }
  });
}

test('a failed early read reports the original timeout privately before the take', async t => {
  const w = await prepared(t), timeout = new Error('test private height timeout'), seen = [];
  let attempts = 0;
  w.node.intercept = row => {
    if (messageOf(row) === 'getLastBlockNumber') { attempts++; throw timeout; }
    return null;
  };
  const permit = await w.authorize();
  assert.equal(attempts, 2);
  const answer = await w.send(permit, async error => { await Promise.resolve(); seen.push(error); });
  assert.deepEqual(answer, { success: false, data: null, error: {
    code: 'paid_approval_not_taken',
    message: 'A node read failed. The wallet did not take this request and the permit never reached the transaction key. Prepare a new approval.',
  } });
  assert.doesNotMatch(JSON.stringify(answer), /before_take|private height/);
  const failure = w.session.internalCauseOf(answer);
  assert.equal(failure.stage, 'before_take');
  assert.equal(failure.code, 'node_wallet_rpc_failed');
  const chain = [];
  for (let error = failure; error; error = error.cause) chain.push(error);
  assert.ok(chain.includes(timeout));
  assert.deepEqual([seen.length, seen[0] === failure, w.takes, w.counts.inSign], [1, true, [], 0]);
  assert.equal((await w.send(permit)).error.code, 'paid_approval_used');
  assert.equal(attempts, 2);
});
