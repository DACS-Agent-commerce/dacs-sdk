import assert from 'node:assert/strict';
import test from 'node:test';
import { world, purchase, savedBegin, T0 } from './helpers/wire-client-fixture.mjs';
import { OperationError } from '../src/client-errors.mjs';
import { createSourceDemoSellerTransport, sourceDemoSellerTransportConfig } from '../src/dacs/source-demo-seller-transport.mjs';

const members = () => ({ authority: 'TEST-seller', sessionPolicyFor: () => ({}), endpointProofFor: () => ({}), effectBoundary: { signerFor() {} } });

test('a seller transport given a session signer resolver refuses with session_signer_unsupported before anything else', () => {
  let called = false;
  const signer = () => { called = true; throw Error('TEST signer called'); };
  for (const value of [signer, null, false, 0, '', {}]) {
    assert.throws(() => createSourceDemoSellerTransport({ ...members(), sessionSignerFor: value }), (error) => error instanceof OperationError && error.code === 'session_signer_unsupported');
    assert.throws(() => createSourceDemoSellerTransport({ ...members(), authority: null, sessionSignerFor: value }), (error) => error instanceof OperationError && error.code === 'session_signer_unsupported');
  }
  assert.equal(called, false);
  assert.throws(() => sourceDemoSellerTransportConfig({ ...members() }), TypeError);
});

test('a seller transport without a session signer resolver constructs, and an explicit undefined is the same as none', () => {
  const absent = createSourceDemoSellerTransport(members());
  const explicit = createSourceDemoSellerTransport({ ...members(), sessionSignerFor: undefined });
  assert.deepEqual(absent.declaration, explicit.declaration);
  assert.equal(Object.isFrozen(absent), true);
  assert.equal(Object.isFrozen(explicit), true);
  for (const required of ['effectBoundary', 'sessionPolicyFor', 'endpointProofFor']) {
    const options = members();
    delete options[required];
    assert.throws(() => createSourceDemoSellerTransport(options), TypeError);
  }
});

test('the package root exports no seller session key registry', async () => {
  const root = await import('../src/index.mjs');
  assert.equal(Object.hasOwn(root, 'createSellerSessionKeys'), false);
});

test('the purchase service and protocol purchases expose no session renewal call', async (t) => {
  const { compositionWorld } = await import('./helpers/public-composition-world.mjs');
  const world = await compositionWorld(t);
  for (const service of [world.service, world.protocol]) {
    assert.equal(Object.hasOwn(service, 'sessionRenewal'), false);
    assert.equal(Object.hasOwn(service, 'sessionRenewalAccept'), false);
  }
  for (const name of ['agreementBeginRequest', 'agreementBeginAccept', 'agreementIdentity', 'agreementDelegation', 'agreementIdentityAccept', 'agreementContextAccept']) {
    assert.equal(typeof world.service[name], 'function');
  }
});

test('a purchase without delegated commands saves its approval but makes no seller request or payment', async (t) => {
  const w = await world(t);
  const seller = t.mock.fn(async () => { throw new Error('unexpected seller send'); });
  const plain = await purchase(t, w, { seller });
  await assert.rejects(plain.service.identityRequest(plain.get(), w.buyer.address), { code: 'seller_delegation_invalid' });
  assert.equal(plain.get().state.protocol.sessionDelegation == null, true);
  assert.equal(plain.get().state.protocol.sellerRequests == null, true);

  const begin = savedBegin(w);
  const walletSign = t.mock.method(w.buyer, 'sign');
  const seeded = await purchase(t, w, { seller, protocolPatch: { sessionBegin: begin } });
  const requested = await seeded.service.identityRequest(seeded.get(), w.buyer.address);
  const signature = w.buyer.sign(Buffer.from(requested.delegation.message, 'utf8')).toString('base64url');
  const accept = async () => {
    try { return await seeded.service.agreementDelegation(seeded.get(), signature); }
    catch (error) { assert.ok(error instanceof OperationError); throw error; }
  };
  await assert.rejects(accept(), { code: 'seller_agent_unavailable', message: 'this purchase has no delegated seller command channel; nothing was signed or sent to the seller' });
  assert.deepEqual(seeded.get().state.protocol.sessionBegin, begin);
  const accepted = seeded.get().state.protocol.sessionDelegation;
  assert.equal(accepted.signature, signature);
  assert.equal(seeded.get().state.protocol.sellerRequests == null, true);
  const before = JSON.stringify(seeded.get().state.protocol);
  await Promise.all([assert.rejects(accept(), { code: 'seller_agent_unavailable' }), assert.rejects(accept(), { code: 'seller_agent_unavailable' })]);
  assert.equal(JSON.stringify(seeded.get().state.protocol), before);
  seeded.reopen();
  await assert.rejects(accept(), { code: 'seller_agent_unavailable', message: 'this purchase has no delegated seller command channel; nothing was signed or sent to the seller' });
  assert.equal(JSON.stringify(seeded.get().state.protocol), before);

  const paid = await purchase(t, w, { seller, paid: true, status: 'settled_verified', protocolPatch: { stage: 'payment-observed' } });
  const paymentWrite = t.mock.method(paid.config.walletAgreement.journal, 'put');
  await paid.service.recheck(paid.get(), { verifiedAt: 'TEST-verified', reportedTxHash: 'a'.repeat(64), observation: { observation: { blockNumber: 1 } } });
  const row = paid.get();
  assert.equal(row.status, 'settled_verified');
  assert.equal(row.state.protocol.sellerRequests == null, true);
  assert.equal(row.state.protocol.delegatedCommandHandoffs == null, true);
  assert.equal(row.state.protocol.delivery == null, true);
  assert.equal(seller.mock.callCount(), 0);
  assert.equal(walletSign.mock.callCount(), 1, 'only the caller signs its approval');
  assert.equal(w.state.signs.length, 0, 'no seller request is signed');
  assert.equal(paymentWrite.mock.callCount(), 0, 'no payment journal write');
  assert.equal(paid.ops.history(paid.op.id).filter((event) => event.type === 'protocol_native-evidence').at(-1)?.data.code, 'seller_agent_unavailable');
});

test('a saved begin delegation message survives a restart before wallet approval', async (t) => {
  const w = await world(t);
  const p = await purchase(t, w, { protocolPatch: { sessionBegin: { claim: w.session.claim, scope: { expiresAt: T0 + 1_800_000 } } } });
  const first = await p.service.identityRequest(p.get(), w.buyer.address);
  const saved = p.get().state.protocol;
  p.reopen();
  const again = await p.service.identityRequest(p.get(), w.buyer.address);
  assert.deepEqual(again.delegation, first.delegation);
  assert.deepEqual(p.get().state.protocol.sessionDelegation, saved.sessionDelegation);
  assert.equal(p.get().state.protocol.sellerRequests == null, true);
});

for (const [label, listing] of [
  ['missing Listing', undefined], ['null Listing', null], ['missing seller', {}],
  ['missing endpoint', { seller: {} }], ['empty endpoint', { seller: { publicEndpoint: '' } }]
]) {
  test(`a non-delegated purchase reports its ${label} before the missing channel`, async t => {
    const w = await world(t);
    const p = await purchase(t, w, { paid: true, status: 'settled_verified', protocolPatch: { listing, stage: 'payment-observed' } });
    const recheck = async () => {
      await p.service.recheck(p.get(), { verifiedAt: 'TEST-verified', reportedTxHash: 'a'.repeat(64), observation: { observation: { blockNumber: 1 } } });
      const event = p.ops.history(p.op.id).filter(event => event.type === 'protocol_native-evidence').at(-1);
      assert.equal(event.data.code, 'seller_agent_unavailable');
      assert.equal(event.data.reason, 'no seller agent endpoint is known for this seller; nothing was signed or paid');
      assert.equal(p.get().status, 'settled_verified');
    };
    await recheck();
    await recheck();
    p.reopen();
    await recheck();
    assert.equal(p.get().state.protocol.sellerRequests == null, true);
    assert.equal(p.get().state.protocol.delegatedCommandHandoffs == null, true);
  });
}
