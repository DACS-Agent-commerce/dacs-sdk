import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import { DACS_SELLER_SESSION_PATHS } from '@kynesyslabs/dacs/wire';

await import('../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { delegatedBuyerWorld } = await import('./helpers/delegated-buyer-world.mjs');
const { purchaseNext } = await import('../src/index.mjs');

const message = "The seller's challenge expired. Nothing was paid. Start a new purchase when you are ready.";
const expired = { code: 'context_challenge_expired', message };
const ends = (w, id) => w.events(id).filter(e => e.data.stage === 'bootstrap-failed').length;
const purchases = w => w.db.prepare("SELECT count(*) AS n FROM operations WHERE kind = 'purchase'").get().n;

async function challenge(w) {
  const p = w.purchase();
  const begin = await p.call('agreementBeginRequest', { address: w.address });
  await p.call('agreementBeginAccept', { buyerProofSignature: w.walletSign(begin.message) });
  const identity = await p.call('agreementIdentity', { address: w.address });
  const delegationSignature = w.walletSign(identity.delegation.message);
  const presentation = await p.call('agreementDelegation', { delegationSignature });
  const presentationSignature = w.walletSign(presentation.message);
  return { ...p, delegationSignature, presentationSignature, expiresAt: w.stored(p.id).state.protocol.challenge.expiresAt };
}

function checkStatus(w, p) {
  const row = w.stored(p.id);
  assert.equal(row.status, 'agreement_rejected');
  assert.equal(row.state.protocol.stage, 'bootstrap-failed');
  assert.deepEqual(row.state.protocol.bootstrapEnd, { kind: 'failed-bootstrap', code: expired.code, local: true });
  assert.equal(row.state.protocol.buyerBundle, undefined);
  const status = w.service.status(row.accountId, p.id, p.token);
  assert.equal(status.next, message);
  assert.equal(status.protocol.next, message);
  assert.equal(w.service.portalEvidence(p.id, p.token).next, message);
  assert.equal(ends(w, p.id), 1);
}

test('the buyer distinguishes a seller session conflict from local challenge expiry', async t => {
  const w = await delegatedBuyerWorld(t, { ownClocks: true, paidHost: { capabilities: (built) => ({ ...built, maxStartsPerHour: 12 }) } });
  const remote = await challenge(w);
  w.advanceBoth(remote.expiresAt - w.now() - 10);
  w.setSellerBehind(-10);
  await assert.rejects(remote.call('agreementIdentityAccept', { presentationSignature: remote.presentationSignature }), { code: 'seller_session_request_conflict' });
  assert.equal(w.stored(remote.id).status, 'agreement_pending');
  assert.ok(w.stored(remote.id).state.protocol.buyerBundle);
  assert.equal(ends(w, remote.id), 0);
  w.setSellerBehind(0);
  const local = await challenge(w);
  w.advanceBoth(local.expiresAt - w.now());
  await assert.rejects(local.call('agreementIdentityAccept', { presentationSignature: local.presentationSignature }), expired);
  checkStatus(w, local);
  assert.equal(w.sent(DACS_SELLER_SESSION_PATHS.identity).length, 1);
  assert.equal(purchases(w), 2);
});

test('two requests on the same saved start read one end and the same expiry guidance across restart', async t => {
  const w = await delegatedBuyerWorld(t), p = await challenge(w);
  const rival = w.secondService().service;
  w.advanceBoth(p.expiresAt - w.now());
  await Promise.all([
    assert.rejects(p.call('agreementDelegation', { delegationSignature: p.delegationSignature }), expired),
    assert.rejects(rival.agreementDelegation({ operationId: p.id, token: p.token, delegationSignature: p.delegationSignature }), expired),
  ]);
  w.restart();
  await assert.rejects(p.call('agreementPlan', { signature: p.presentationSignature }), expired);
  checkStatus(w, p);
  assert.equal(purchases(w), 1);
  assert.equal(w.sent(DACS_SELLER_SESSION_PATHS.bootstrap).length, 1);
  assert.equal(w.sent(DACS_SELLER_SESSION_PATHS.identity).length, 0);
});

test('payment and Agreement evidence determine the expiry guidance', async t => {
  const w = await delegatedBuyerWorld(t), p = await challenge(w);
  w.advanceBoth(p.expiresAt - w.now());
  w.seedProtocol(p.id, { paymentRequest: 'handed to the wallet' });
  await assert.rejects(p.call('agreementPlan', { signature: p.presentationSignature }), { code: 'unresolved_payment' });
  assert.equal(w.stored(p.id).status, 'agreement_pending');
  assert.equal(ends(w, p.id), 0);
  w.seedProtocol(p.id, { paymentRequest: 'no payment request yet' });
  await assert.rejects(p.call('agreementPlan', { signature: p.presentationSignature }), expired);
  checkStatus(w, p);
  for (const patch of [{ paymentRequest: null }, { nativePaymentLaneIssued: true }, { signatures: {} }, { agreement: {} },
    { commitment: {} }, { planned: {} }, { sessionBegin: null }, { buyerBundle: {} }, { challenge: null }]) {
    const row = w.stored(p.id);
    Object.assign(row.state.protocol, patch);
    assert.match(purchaseNext(row), /not known yet/);
    assert.doesNotMatch(purchaseNext(row), /nothing was paid|start a new purchase/i);
  }
  w.seedProtocol(p.id, { signatures: { agreement: 'TEST' } });
  await assert.rejects(p.call('agreementDelegation', { delegationSignature: p.delegationSignature }), { code: expired.code, message: /not known yet/ });
  assert.equal(purchases(w), 1);
});

for (const point of ['before', 'after']) {
  test(`an expiry saved once survives a process stop ${point} commit`, async t => {
    const w = await delegatedBuyerWorld(t), p = await challenge(w);
    w.advanceBoth(p.expiresAt - w.now());
    const child = fork(new URL('./helpers/expired-challenge-child.mjs', import.meta.url), [w.db.location(), w.stored(p.id).accountId, p.id, point]);
    assert.deepEqual(await once(child, 'exit'), [null, 'SIGKILL']);
    w.restart();
    assert.equal(ends(w, p.id), point === 'before' ? 0 : 1);
    assert.equal(w.stored(p.id).status, point === 'before' ? 'agreement_pending' : 'agreement_rejected');
    await assert.rejects(p.call('agreementDelegation', { delegationSignature: p.delegationSignature }), expired);
    w.restart();
    checkStatus(w, p);
    assert.equal(purchases(w), 1);
    assert.equal(w.sent(DACS_SELLER_SESSION_PATHS.bootstrap).length, 1);
    assert.equal(w.sent(DACS_SELLER_SESSION_PATHS.identity).length, 0);
  });
}
