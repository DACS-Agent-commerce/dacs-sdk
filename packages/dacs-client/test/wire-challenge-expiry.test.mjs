import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import { DACS_SELLER_SESSION_PATHS } from '@kynesyslabs/dacs/wire';

await import('../../dacs-seller/test/helpers/kit-guard-fixture.mjs');
const { delegatedBuyerWorld } = await import('./helpers/delegated-buyer-world.mjs');
const { challenge, ends, purchases } = await import('./helpers/challenge-expiry.mjs');
const { purchaseNext } = await import('../src/index.mjs');

// On an ordinary order the call that records the end gives its cause. Later calls read the saved stage.
const expired = { code: 'context_challenge_expired', message: 'the seller challenge expired before the identity presentation was accepted' };
const ended = { code: expired.code, message: 'The purchase bootstrap ended. Start a new purchase to try again, with a new job, seller challenge and wallet delegation. The earlier attempt may have done seller work.' };

function checkStatus(w, p) {
  const row = w.stored(p.id);
  assert.equal(row.status, 'agreement_rejected');
  assert.equal(row.state.protocol.stage, 'bootstrap-failed');
  assert.deepEqual(row.state.protocol.bootstrapEnd, { kind: 'failed-bootstrap', code: expired.code, local: true });
  assert.equal(row.state.protocol.buyerBundle, undefined);
  const status = w.service.status(row.accountId, p.id, p.token);
  assert.equal(status.next, ended.message);
  assert.equal(status.protocol.next, ended.message);
  assert.equal(w.service.portalEvidence(p.id, p.token).next, ended.message);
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

test('two requests on the same saved start record one expiry and read its saved guidance across restart', async t => {
  const w = await delegatedBuyerWorld(t), p = await challenge(w);
  const rival = w.secondService().service;
  w.advanceBoth(p.expiresAt - w.now());
  await Promise.all([
    assert.rejects(p.call('agreementDelegation', { delegationSignature: p.delegationSignature }), expired),
    assert.rejects(rival.agreementDelegation({ operationId: p.id, token: p.token, delegationSignature: p.delegationSignature }), ended),
  ]);
  w.restart();
  await assert.rejects(p.call('agreementPlan', { signature: p.presentationSignature }), ended);
  checkStatus(w, p);
  assert.equal(purchases(w), 1);
  assert.equal(w.sent(DACS_SELLER_SESSION_PATHS.bootstrap).length, 1);
  assert.equal(w.sent(DACS_SELLER_SESSION_PATHS.identity).length, 0);
});

test('ordinary expiry guidance stays the same with payment or Agreement evidence', async t => {
  const w = await delegatedBuyerWorld(t), marked = await challenge(w), p = await challenge(w);
  w.advanceBoth(p.expiresAt - w.now());
  // The corresponding two-sided order stays open in wire-challenge-expiry-two-sided.test.mjs.
  w.seedProtocol(marked.id, { paymentRequest: 'handed to the wallet' });
  await assert.rejects(marked.call('agreementPlan', { signature: marked.presentationSignature }), expired);
  assert.equal(ends(w, marked.id), 1);
  await assert.rejects(p.call('agreementPlan', { signature: p.presentationSignature }), expired);
  checkStatus(w, p);
  for (const patch of [{ paymentRequest: null }, { nativePaymentLaneIssued: true }, { signatures: {} }, { agreement: {} },
    { commitment: {} }, { planned: {} }, { sessionBegin: null }, { buyerBundle: {} }, { challenge: null }]) {
    const row = w.stored(p.id);
    Object.assign(row.state.protocol, patch);
    assert.equal(purchaseNext(row), ended.message);
  }
  w.seedProtocol(p.id, { signatures: { agreement: 'TEST' } });
  await assert.rejects(p.call('agreementDelegation', { delegationSignature: p.delegationSignature }), ended);
  assert.equal(purchases(w), 2);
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
    await assert.rejects(p.call('agreementDelegation', { delegationSignature: p.delegationSignature }), point === 'before' ? expired : ended);
    w.restart();
    checkStatus(w, p);
    assert.equal(purchases(w), 1);
    assert.equal(w.sent(DACS_SELLER_SESSION_PATHS.bootstrap).length, 1);
    assert.equal(w.sent(DACS_SELLER_SESSION_PATHS.identity).length, 0);
  });
}
