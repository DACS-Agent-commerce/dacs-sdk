import test from 'node:test';
import assert from 'node:assert/strict';
import { setPurchaseAdmission } from './helpers/wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld } = await import('./helpers/retained-native-lane-world.mjs');
const { world: continuationWorld } = await import('./helpers/two-sided-service.mjs');
const { retainedLaneWorld: paired } = await import('./helpers/retained-native-lane-world-two-sided.mjs');
const { contentHash } = await import('@kynesyslabs/dacs');
const { purchaseCommitment } = await import('../src/dacs/retained-native-lane-proof.mjs');
const { checkpoint } = await import('./helpers/payment-proof-world.mjs');

// Match the saved two-sided handoff in payment-close-two-sided, including the proof start.
function saveBothSides(w, p) {
  const { terms } = w.operation(p);
  const { data } = w.history(p).find(event => event.type === 'payment_handoff');
  terms.protocol.partyCheck = 'two-sided';
  const termsHash = contentHash(terms);
  w.db.prepare('UPDATE operations SET terms = ?, terms_hash = ? WHERE id = ?').run(JSON.stringify(terms), termsHash, p.operationId);
  w.db.prepare('UPDATE approvals SET terms_hash = ? WHERE operation_id = ?').run(termsHash, p.operationId);
  w.db.prepare("UPDATE operation_events SET data = ? WHERE operation_id = ? AND type = 'payment_handoff'")
    .run(JSON.stringify({ ...data, commitment: purchaseCommitment(w.operation(p)), proofStart: checkpoint(0) }), p.operationId);
}

const hash = 'ab'.repeat(32);
const reasonCode = 'payment_details_missing';
const warning = id => `Do not pay again. The saved details of this payment are missing, so it can't be checked here. It may have been sent. Your wallet stays held for this order. Contact the seller and give them this purchase ID: ${id}.`;
const open = (t, both = false) => (both ? paired : retainedLaneWorld)(t, standIns, {
  fileBacked: true, signedLane: () => 'signed', closePayment: () => 'pending',
});

function setStatus(w, { operationId }, status) {
  if (status === 'payment_handoff') return;
  if (status === 'payment_uncertain') {
    w.ops.transition(operationId, 'payment_handoff', status, { data: { reason: 'confirmation lost' } });
    return;
  }
  w.coordinates.reportHash(operationId, hash);
  w.ops.transition(operationId, 'payment_handoff', 'broadcast_reported', { data: { txHash: hash } });
  if (status === 'settled_verified') w.ops.transition(operationId, 'broadcast_reported', status, { data: { txHash: hash } });
}

async function refused(call) {
  try {
    const { refused, refusal, reasonCode, payload, cancelled, message } = await call();
    return { refused, refusal, reasonCode, payload, cancelled, message };
  } catch (error) {
    return { code: error.code, message: error.message, reasonCode: error.details?.reasonCode };
  }
}

for (const both of [false, true]) for (const status of ['payment_handoff', 'broadcast_reported', 'payment_uncertain']) {
  test(`${both ? 'two-sided' : 'ordinary'} missing ${status} details stay held across restart`, async t => {
    const w = await open(t, both);
    const p = await w.handOff('TEST-missing-payment', { createNonce: 1 });
    const { operationId, token } = p, request = { accountId: w.accountId, operationId, token };
    const reason = warning(operationId);
    if (both) saveBothSides(w, p);
    setStatus(w, p, status);
    w.db.prepare('DELETE FROM write_coordinates WHERE operation_id = ?').run(operationId);
    const sign = t.mock.method(w.wallet, 'signHex');
    for (const restart of [false, true]) {
      if (restart) await w.restart();
      const s = w.service;
      const check = (name, fn) => t.test(`${restart ? 'reopened' : 'live'} ${name}`, fn);
      for (const [name, read] of [['status', () => s.status(w.accountId, operationId)], ['portal', () => s.portalEvidence(operationId, token)]]) {
        await check(name, () => {
          const view = read();
          assert.deepEqual([view.next, view.reasonCode], [reason, reasonCode]);
        });
        await check(name + ' stage', () => {
          const { protocol } = read();
          assert.deepEqual([protocol.next, protocol.reasonCode], [reason, reasonCode]);
        });
      }
      await check('verify without hash', async () => {
        assert.deepEqual((await s.verifyDeal(request)).verification, { outcome: 'chain_unavailable', reason, reasonCode });
      });
      const invalid = { code: 'invalid_state', message: reason, reasonCode };
      await check('verify with hash', async () => {
        assert.deepEqual(await refused(() => s.verifyDeal({ ...request, txHash: hash })), invalid);
      });
      await check('continue', async () => {
        assert.equal((await s.protocolRecheck(request)).verification, null);
        assert.equal(s.continuePurchase, undefined);
        assert.equal(s.readApprovalPrompt(w.accountId, operationId), null);
      });
      await check('retry', async () => {
        const retry = await refused(() => s.prepareHandoff(request));
        if (status === 'payment_handoff') {
          assert.deepEqual([retry.payload, retry.refused, retry.refusal, retry.reasonCode], [null, both ? 'payment_state_unknown' : 'native_payment_already_issued', reason, reasonCode]);
        } else assert.deepEqual(retry, invalid);
      });
      await check('cancel', async () => {
        const answer = await refused(() => s.cancel(request));
        if (status === 'broadcast_reported') assert.deepEqual(answer, invalid);
        else assert.deepEqual([answer.cancelled, answer.message, answer.reasonCode], [false, reason, reasonCode]);
      });
      await check('held without signing or sending', () => {
        assert.equal(w.operation(p).status, status);
        assert.equal(w.coordinates.get(operationId), null);
        assert.deepEqual([sign.mock.callCount(), w.sends()], [0, 0]);
      });
    }
    const next = await w.seedCommitted('TEST-next', { status: 'approved', createNonce: 2 });
    await assert.rejects(w.service.prepareHandoff(next), { code: 'unresolved_payment' });
    assert.equal(w.coordinates.get(next.operationId), null);
    assert.deepEqual([sign.mock.callCount(), w.sends()], [0, 0]);
  });
}

for (const both of [false, true]) for (const status of ['payment_handoff', 'broadcast_reported', 'payment_uncertain', 'settled_verified']) {
  test(`${both ? 'two-sided' : 'ordinary'} saved seller-committed ${status} never asks for approval again`, async t => {
    const w = await open(t, both);
    const p = await w.handOff('TEST-saved', { createNonce: 1 });
    if (both) saveBothSides(w, p);
    setStatus(w, p, status);
    await w.restart();
    const view = w.service.status(w.accountId, p.operationId);
    assert.equal(view.operation.status, status);
    assert.equal(view.protocol.stage, 'seller-committed');
    assert.ok(view.coordinates);
    t.diagnostic([status, view.next, view.protocol.next].join('\t'));
    assert.equal('reasonCode' in view || 'reasonCode' in view.protocol, false);
    assert.doesNotMatch(view.protocol.next, /Separately approve/);
    assert.equal(view.protocol.next, view.next);
    // The same saved Agreement without the explicit transport uses the native approval variant.
    w.db.prepare("UPDATE operations SET terms = json_remove(terms, '$.protocol.transportBinding') WHERE id = ?").run(p.operationId);
    assert.equal(w.service.status(w.accountId, p.operationId).protocol.next, view.next);
    assert.equal(w.sends(), 0);
  });
}

for (const status of ['awaiting_approval', 'cancelled', 'expired']) {
  test(`no missing-payment notice for ${status} before handoff`, async t => {
    const w = await open(t);
    const p = await w.seedCommitted('TEST-unpaid', { status });
    const view = w.service.status(w.accountId, p.operationId);
    assert.equal(view.operation.status, status);
    assert.equal(view.coordinates, null);
    for (const result of [view, view.protocol, (await w.service.verifyDeal({ accountId: w.accountId, operationId: p.operationId })).verification]) {
      assert.equal('reasonCode' in result, false);
      assert.doesNotMatch(result.next ?? result.reason ?? '', /saved details of this payment/);
    }
    if (status === 'awaiting_approval') {
      assert.match(view.protocol.next, /Separately approve the exact native DEM debit/);
      w.db.prepare("UPDATE operations SET terms = json_remove(terms, '$.protocol.transportBinding') WHERE id = ?").run(p.operationId);
      assert.match(w.service.status(w.accountId, p.operationId).protocol.next, /Separately approve the exact native DEM payment/);
    }
  });
}

test('with saved details a silent or lagging node still gives its own reason', async t => {
  const w = await open(t);
  const p = await w.handOff('TEST-node', { createNonce: 5 });
  for (const [nonce, reason] of [[undefined, /cannot be read/], [4, /node is behind/]]) {
    w.chainNonce = nonce;
    const { verification } = await w.service.verifyDeal({ accountId: w.accountId, operationId: p.operationId });
    assert.equal(verification.outcome, 'chain_unavailable');
    assert.match(verification.reason, reason);
    assert.equal('reasonCode' in verification, false);
  }
  assert.equal(w.sends(), 0);
});

for (const status of ['payment_handoff', 'broadcast_reported', 'payment_uncertain']) {
  test(`continue refuses a lost ${status} where two-sided continuation is enabled`, async t => {
    setPurchaseAdmission('testnet-tp1');
    t.after(() => setPurchaseAdmission('held'));
    const w = continuationWorld(t);
    const { id } = w.seed();
    assert.ok((await w.handout()).payload);
    setStatus(w, w.request, status);
    w.db.prepare('DELETE FROM write_coordinates WHERE operation_id = ?').run(id);
    for (const action of ['issueContinueChallenge', 'continuePurchase']) {
      assert.deepEqual(await refused(() => w.service[action](w.request)), {
        code: 'invalid_state', message: warning(id), reasonCode,
      });
    }
    assert.equal(w.status().operation.status, status);
    assert.equal(w.coordinates.get(id), null);
  });
}

test('verify restores the exact earlier handoff before checking for lost details', async t => {
  const w = await open(t);
  const p = await w.handOff('TEST-restorable', { createNonce: 1 });
  const { operationId } = p;
  const { payload, payloadHash, expectedNonce } = w.coordinates.get(operationId);
  const { PAYMENT_KEY_PREFIX } = await import('../src/wallet/payment-key-end.mjs');
  await w.durable.put(PAYMENT_KEY_PREFIX + payloadHash, {
    stage: 'key-called', operationId, createHash: p.txHash, nonce: expectedNonce,
    contentJson: JSON.stringify(payload.content), requestHash: payloadHash,
  });
  w.db.prepare('DELETE FROM write_coordinates WHERE operation_id = ?').run(operationId);
  const sign = t.mock.method(w.wallet, 'signHex');
  await w.restart();
  const { verification } = await w.service.verifyDeal({ accountId: w.accountId, operationId });
  assert.equal(w.coordinates.get(operationId)?.payloadHash, payloadHash);
  assert.equal(w.history(p).filter(event => event.type === 'handoff_restored').length, 1);
  assert.equal('reasonCode' in verification, false);
  assert.equal('reasonCode' in w.service.status(w.accountId, operationId), false);
  assert.deepEqual([sign.mock.callCount(), w.sends()], [0, 0]);
});

test('a damaged wallet record cannot replace missing payment details', async t => {
  const w = await open(t);
  const p = await w.handOff('TEST-damaged', { createNonce: 1 });
  const { operationId, token } = p, request = { accountId: w.accountId, operationId, token };
  const sign = t.mock.method(w.wallet, 'signHex');
  await w.durable.put('devnet/payment-key/TEST-damaged', { stage: 'TEST' });
  w.db.prepare('DELETE FROM write_coordinates WHERE operation_id = ?').run(operationId);
  const reason = warning(operationId);
  assert.deepEqual((await w.service.verifyDeal(request)).verification, { outcome: 'chain_unavailable', reason, reasonCode });
  await assert.rejects(w.service.prepareHandoff(request), { code: 'paid_approval_used', message: reason, details: { reasonCode } });
  const answer = await w.service.cancel(request);
  assert.deepEqual([answer.cancelled, answer.message, answer.reasonCode], [false, reason, reasonCode]);
  assert.equal(w.operation(p).status, 'payment_handoff');
  assert.deepEqual([sign.mock.callCount(), w.sends()], [0, 0]);
});
