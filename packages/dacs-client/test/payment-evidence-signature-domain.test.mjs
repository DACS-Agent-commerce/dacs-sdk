import test from 'node:test';
import assert from 'node:assert/strict';
import { ok } from './helpers/tp1-node-fixture.mjs';
const { inPass } = await import('./helpers/effect-gate-world.mjs');
const { assertNothingSent, evidenceInput, RECORD_KEY_PREFIX, recordOf, replayWorld, responseOf } = await import('./helpers/payment-evidence-adapter-world.mjs');

const activeInfo = (chainId = 1337, activationHeight = 0) => ({
  forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight } },
  chainId,
});
const inactiveInfo = () => ({
  forks: { osDenomination: { activated: true }, signatureDomain: { activated: false } },
});

const signIn = (w, input, options) => inPass(w, () => w.adapter.signCreate(input, options));
const broadcastIn = (w, retained, options) => inPass(w, () => w.adapter.broadcast(retained, options));

function setNodeNetworkInfo(w, getInfo, { blockNumber = () => 1 } = {}) {
  w.reply = (row) => {
    const call = row.body?.params?.[0];
    if (row.body?.method === 'nodeCall' && call?.message === 'getNetworkInfo') {
      const info = getInfo();
      return responseOf(ok(info));
    }
    if (row.body?.method === 'nodeCall' && call?.message === 'getTransactionStatus') {
      const tx = w.node.applied.get(call.data.hash);
      if (tx) return responseOf(ok({ state: 'included', blockNumber: blockNumber() }));
    }
    if (row.body?.method === 'nodeCall' && call?.message === 'getTxByHash') {
      const tx = w.node.applied.get(call.data.hash);
      if (tx) return responseOf(ok({ ...tx, status: 'confirmed', blockNumber: blockNumber() }));
    }
    if (row.body?.method === 'nodeCall' && call?.message === 'getBlockByNumber' && call.data?.blockNumber === blockNumber() && blockNumber() !== 1) {
      const num = blockNumber();
      return responseOf(ok({
        number: num, status: 'confirmed', hash: 'b'.repeat(64),
        content: { timestamp: Math.floor(Date.now() / 1000), previousHash: '0'.repeat(64), ordered_transactions: [...w.node.applied.keys()] },
      }));
    }
    return undefined;
  };
}

test('payment-evidence adapter active signatureDomain: signCreate, approveSendAhead, broadcast and readTransactionState (with and without reservation) succeed once', async (t) => {
  const w = await replayWorld(t);
  setNodeNetworkInfo(w, () => activeInfo(1337, 0));

  const signed = await signIn(w, evidenceInput(w));
  const rec = await recordOf(w);
  assert.deepEqual(rec.active.signed.signatureDomain, { activated: true, chainId: 1337 });
  assertNothingSent(w);

  // approveSendAhead + broadcast (parseRetained callers #1 and #2)
  const { approval } = await w.adapter.approveSendAhead(signed);
  try {
    const sent = await broadcastIn(w, signed, { approval });
    assert.equal(sent.status, 'accepted');
    assert.equal(sent.txHash, signed.txHash);
  } finally {
    await approval.release();
  }
  assert.equal(w.node.confirms.length, 1);
  assert.equal(w.node.broadcasts.length, 1);

  // readTransactionState with reservation live (parseRetained caller #3)
  assert.equal((await w.adapter.readTransactionState(signed)).state, 'applied');
  assert.equal((await recordOf(w)).active, null, 'reservation consumed after execution');

  // readTransactionState again after reservation ended (Rule a at block height)
  assert.equal((await w.adapter.readTransactionState(signed)).state, 'applied', 'still applied with no reservation left');
});

test('payment-evidence adapter refuses bare-signed retained bytes under active signatureDomain', async (t) => {
  const w = await replayWorld(t);
  setNodeNetworkInfo(w, () => activeInfo(1337, 0));

  // Sign under active domain, then corrupt the kept bytes with a bare signature on a different hash/tx.
  const signed = await signIn(w, evidenceInput(w));
  const tx = JSON.parse(signed.signedTransaction);
  const tampered = { ...signed, signedTransaction: JSON.stringify({ ...tx, signature: { type: 'ed25519', data: `0x${'1'.repeat(128)}` } }) };

  await assert.rejects(w.adapter.approveSendAhead(tampered), { code: 'retained_transaction_invalid' });
  await assert.rejects(broadcastIn(w, tampered), { code: 'retained_transaction_invalid' });
  const state = await w.adapter.readTransactionState(tampered);
  assert.equal(state.state, 'pending');
  assert.equal(w.session.internalCauseOf(state).code, 'retained_transaction_invalid');
  assertNothingSent(w);
});

test('payment-evidence adapter recognizes pre-activation bare-signed CREATE read after activation and opens v3 rows without signatureDomain', async (t) => {
  let info = inactiveInfo();
  let blockNum = 99;
  const w = await replayWorld(t);
  setNodeNetworkInfo(w, () => info, { blockNumber: () => blockNum });

  const signed = await signIn(w, evidenceInput(w));
  const beforeRec = await recordOf(w);
  // Strip signatureDomain from stored row to exercise a v3 row without the member.
  const [recordKey] = (await w.journal().entries()).find(([key]) => key.startsWith(RECORD_KEY_PREFIX));
  const legacyRow = structuredClone(beforeRec);
  delete legacyRow.active.signed.signatureDomain;
  await w.journal().put(recordKey, legacyRow);

  // Switch node to active at activationHeight = 100 while the CREATE lands at block 99.
  info = activeInfo(1337, 100);
  const { approval } = await w.adapter.approveSendAhead(signed);
  try {
    const sent = await broadcastIn(w, signed, { approval });
    assert.equal(sent.status, 'accepted');
  } finally {
    await approval.release();
  }
  assert.equal(w.node.broadcasts.length, 1);

  // Read back after activation with reservation live, then again with reservation gone.
  assert.equal((await w.adapter.readTransactionState(signed)).state, 'applied');
  assert.equal((await recordOf(w)).active, null);
  assert.equal((await w.adapter.readTransactionState(signed)).state, 'applied', 'pre-activation block 99 still applied after reservation consumed');
});

// The activation window runs from the activation height 100 to 150, both included.
for (const [blockNum, cause] of [[100, 'readback_unverified'], [150, 'readback_unverified'], [151, 'retained_transaction_invalid']]) {
  test(`payment-evidence adapter keeps the reservation of a bare-signed CREATE included at block ${blockNum} of a fork active from block 100`, async (t) => {
    let info = inactiveInfo();
    const w = await replayWorld(t);
    setNodeNetworkInfo(w, () => info, { blockNumber: () => blockNum });
    const signed = await signIn(w, evidenceInput(w));
    assert.equal((await broadcastIn(w, signed)).status, 'accepted');
    const signs = w.innerSigns.length;

    info = activeInfo(1337, 100);
    const state = await w.adapter.readTransactionState(signed);
    assert.equal(state.state, 'pending');
    assert.equal(w.session.internalCauseOf(state).code, cause);
    assert.equal((await recordOf(w)).active.signed.txHash, signed.txHash, 'the reservation still holds the signed bytes');
    assert.equal(w.innerSigns.length, signs, 'nothing is signed again');
    assert.equal(w.node.broadcasts.length, 1, 'nothing is sent again');
  });
}

test('payment-evidence adapter leaves a consumed bare-signed CREATE pending when its block is in the activation window', async (t) => {
  let info = inactiveInfo();
  const w = await replayWorld(t);
  setNodeNetworkInfo(w, () => info, { blockNumber: () => 120 });
  const signed = await signIn(w, evidenceInput(w));
  await broadcastIn(w, signed);
  assert.equal((await w.adapter.readTransactionState(signed)).state, 'applied');
  assert.equal((await recordOf(w)).active, null);

  info = activeInfo(1337, 100);
  const state = await w.adapter.readTransactionState(signed);
  assert.equal(state.state, 'pending');
  assert.equal(w.session.internalCauseOf(state).code, 'readback_unverified');
});

test('payment-evidence adapter refuses before signing when getNetworkInfo fails or lacks signatureDomain, then proceeds when node recovers', async (t) => {
  let mode = 'throw';
  const w = await replayWorld(t);
  setNodeNetworkInfo(w, () => {
    if (mode === 'throw') throw new Error('TEST-network-info-down');
    if (mode === 'missing') return { forks: { osDenomination: { activated: true } }, chainId: 1337 };
    return activeInfo(1337, 0);
  });

  const signsBefore = w.innerSigns.length;
  await assert.rejects(signIn(w, evidenceInput(w)));
  assert.equal(w.innerSigns.length, signsBefore, '0 key calls when getNetworkInfo fails');
  assert.equal((await recordOf(w)).active, null, 'unsigned reservation retired cleanly');
  assertNothingSent(w);

  mode = 'missing';
  await assert.rejects(signIn(w, evidenceInput(w)), { code: 'node_reply_invalid' });
  assert.equal(w.innerSigns.length, signsBefore, '0 key calls when signatureDomain member is missing');
  assert.equal((await recordOf(w)).active, null);
  assertNothingSent(w);

  // Node recovers: signing, broadcast and execution readback succeed.
  mode = 'active';
  const signed = await signIn(w, evidenceInput(w));
  await broadcastIn(w, signed);
  assert.equal((await w.adapter.readTransactionState(signed)).state, 'applied');
  assert.equal((await recordOf(w)).active, null);

  // After reservation ended, getNetworkInfo failure holds readTransactionState as pending, then recovers.
  mode = 'throw';
  const held = await w.adapter.readTransactionState(signed);
  assert.equal(held.state, 'pending');
  mode = 'active';
  assert.equal((await w.adapter.readTransactionState(signed)).state, 'applied');
});

test('payment-evidence adapter inactive signatureDomain continues to accept bare-hash CREATEs', async (t) => {
  const w = await replayWorld(t);
  setNodeNetworkInfo(w, () => inactiveInfo());

  const signed = await signIn(w, evidenceInput(w));
  const rec = await recordOf(w);
  assert.deepEqual(rec.active.signed.signatureDomain, { activated: false, chainId: null });
  await broadcastIn(w, signed);
  assert.equal((await w.adapter.readTransactionState(signed)).state, 'applied');
  assert.equal((await w.adapter.readTransactionState(signed)).state, 'applied');
});
