// The payment receipts of an ordinary purchase in the completed world, read over the world's own signed native source on the
// shared node. Kept apart from purchase-record.test.mjs, whose process replaces the buyer's Agreement and commitment readbacks.
import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { createDemosPublicChainReader } from '../../packages/dacs-client/src/substrate/demos.mjs';
import { addressForClaim } from '../../packages/dacs-client/src/dacs/read-only-address.mjs';
import { NOW, beginCompletedPurchase, completedWorld, driveCompletedPurchase, openCompletedBuyerWorld, payCompletedPurchase, protocolStatus, resumeCompletedPurchase,
  savedOperation, submitCompletedAgreement } from './client-purchase.mjs';

const receiptsOf = (world, purchase) => { const { payment, paymentRecovery } = protocolStatus(world, purchase); return { payment, paymentRecovery }; };

test('an ordinary successful public purchase shows both payment receipts at once and after one clean restart', async (t) => {
  const { node, fixture, paths, world } = await completedWorld(t);
  const wallet = world.wallet, sends = [];
  world.wallet = { request: (request) => { sends.push(request.method); return wallet.request(request); } };
  const result = await driveCompletedPurchase(world);
  const purchase = { operationId: result.operationId, token: result.token };
  assert.equal(world.approver.seen.length, 2, 'the wallet asked exactly two questions');
  assert.ok(world.approver.seen.every(({ granted }) => granted), 'both were granted');
  const [create, payment] = world.approver.contents, coords = world.coordinates.get(result.operationId);
  assert.deepEqual({ action: create.action, artifactKind: create.artifactKind, jobId: create.jobId, contentHash: create.contentHash },
    { action: 'immutable DACS storage anchor CREATE', artifactKind: 'Agreement', jobId: result.jobId, contentHash: result.agreementHash });
  assert.deepEqual({ action: payment.action, to: payment.to, amountOs: payment.amountOs, nonce: payment.nonce },
    { action: 'native DEM transfer', to: addressForClaim(fixture.sellerClaim), amountOs: coords.amountOs, nonce: coords.expectedNonce });
  world.approver.seen.forEach(({ requestHash }, index) => assert.equal(requestHash, sha256Hex(canonicalize(world.approver.contents[index]))));
  assert.deepEqual(sends, ['sendTransaction'], 'one payment send, through sendNativePayment');
  const first = receiptsOf(world, purchase);
  assert.equal(first.payment.txHash, result.paymentHash);
  assert.deepEqual(first.paymentRecovery, { txHash: result.paymentHash, nonce: coords.expectedNonce, source: 'portal' });

  await world.close();
  const reopened = await openCompletedBuyerWorld({ ...paths, fixture, now: () => NOW, node });
  t.after(() => reopened.close());
  const resumed = await resumeCompletedPurchase(reopened, result.operationId, result.token);
  assert.deepEqual(resumed, { status: 'settled_verified', paymentHash: result.paymentHash, recoverySource: 'portal', retainedPayloadHash: result.retainedPayloadHash,
    retainedDataHash: result.retainedDataHash });
  assert.deepEqual(receiptsOf(reopened, purchase), first, 'the same two receipts after the restart');
  assert.equal(reopened.approver.seen.length, 0, 'the resumed world asked the wallet nothing');
});

test('an included native transfer is not verified when the buyer chain has no signed native source', async (t) => {
  const { node, fixture, paths, world } = await completedWorld(t);
  const purchase = await beginCompletedPurchase(world);
  await submitCompletedAgreement(world, purchase);
  const { sent } = await payCompletedPurchase(world, purchase);
  const hash = sent.data.hash;
  // The node shows nothing for the transfer yet, so the report leaves the purchase open.
  node.reply = async (row) => (['getTransactionStatus', 'getTxByHash'].includes(row.body?.params?.[0]?.message) && row.body.params[0].data?.hash === hash
    ? new Response(JSON.stringify({ result: 400, response: 'error' }), { status: 200, headers: { 'content-type': 'application/json' } }) : undefined);
  await world.service.reportWalletResult({ ...purchase, txHash: hash });
  node.reply = null;
  const open = savedOperation(world, purchase.operationId).status;
  assert.ok(['broadcast_reported', 'payment_uncertain'].includes(open), `the purchase is open: ${open}`);

  // The payer, the payee, the nonce and the amount of the included transfer, changed one at a time: none verifies.
  const applied = node.applied.get(hash), other = `0x${'1'.repeat(64)}`;
  for (const [field, change] of [['payer', { from: other }], ['payee', { to: other }], ['nonce', { nonce: applied.content.nonce + 1 }], ['amount', { amount: '2500000001' }]]) {
    node.applied.set(hash, { ...applied, content: { ...applied.content, ...change } });
    const result = await world.service.protocolRecheck(purchase).catch((error) => ({ error }));
    node.applied.set(hash, applied);
    assert.notEqual(result.operation?.status ?? savedOperation(world, purchase.operationId).status, 'settled_verified', `a changed ${field} does not verify`);
    assert.equal(Object.hasOwn(protocolStatus(world, purchase), 'payment'), false, `a changed ${field} shows no receipt`);
  }
  await world.close();

  const publicChain = createDemosPublicChainReader({ rpcUrl: node.endpoint, network: 'testnet', pinnedIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, fetchImpl: node.fetch });
  const removed = await openCompletedBuyerWorld({ ...paths, fixture, now: () => NOW, node, chainFor: () => publicChain });
  await removed.service.protocolRecheck(purchase).catch(() => null);
  assert.notEqual(savedOperation(removed, purchase.operationId).status, 'settled_verified', 'without the signed source the transfer stays unverified');
  assert.equal(Object.hasOwn(protocolStatus(removed, purchase), 'payment'), false, 'and shows no receipt');
  await removed.close();

  const control = await openCompletedBuyerWorld({ ...paths, fixture, now: () => NOW, node });
  t.after(() => control.close());
  await control.service.protocolRecheck(purchase);
  assert.equal(savedOperation(control, purchase.operationId).status, 'settled_verified', 'control: the signed source verifies the same transfer');
  const { payment, paymentRecovery } = receiptsOf(control, purchase);
  assert.equal(payment.txHash, hash);
  assert.equal(paymentRecovery.txHash, hash);
});
