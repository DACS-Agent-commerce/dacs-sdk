// The payment receipts of an ordinary purchase in the completed world, read over the world's own signed native source on the
// shared node. Kept apart from purchase-record.test.mjs, whose process replaces the buyer's Agreement and commitment readbacks.
import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, contentHash, finalityCommitmentAddress, sha256Hex } from '@kynesyslabs/dacs';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { createDemosPublicChainReader } from '../../packages/dacs-client/src/substrate/demos.mjs';
import { addressForClaim } from '../../packages/dacs-client/src/dacs/read-only-address.mjs';
import { PURCHASE_CREATE_CHECKPOINTS } from '../../packages/dacs-client/src/index.mjs';
import { spyTransactionSignatures } from '../../packages/dacs-seller/test/helpers/seller-node-wallet-world.mjs';
import { NOW, beginCompletedPurchase, completedWorld, crashCut, driveCompletedPurchase, openCompletedBuyerWorld, payCompletedPurchase, protocolStatus, readBuyerEvents,
  resumeCompletedPurchase, savedOperation, sendNativePayment, submitCompletedAgreement } from './client-purchase.mjs';

const receiptsOf = (world, purchase) => { const { payment, paymentRecovery } = protocolStatus(world, purchase); return { payment, paymentRecovery }; };
const kinds = (path) => readBuyerEvents(path).map((frame) => frame.kind);
const isNativeBroadcast = (row) => row.body?.params?.[0]?.extra === 'broadcastTx' && row.body.params[0].data.response.data.transaction.content.type === 'native';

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

test('the approval attempt is recorded before the wallet send and the grant and send after it returns', async (t) => {
  const { node, world, paths } = await completedWorld(t);
  const seenAt = {};
  node.reply = async (row) => { if (isNativeBroadcast(row)) seenAt.nodeSend = kinds(paths.buyerEventsPath); return undefined; };
  const hooks = { afterWalletReturned: async () => { seenAt.walletReturned = kinds(paths.buyerEventsPath); }, afterEventsWritten: async () => { seenAt.eventsWritten = kinds(paths.buyerEventsPath); } };
  let prepared = null;
  const result = await driveCompletedPurchase(world, { hooks, onPrepared: (ids) => { prepared = ids; } });
  assert.deepEqual(prepared, { operationId: result.operationId, token: result.token }, 'onPrepared named the purchase');
  assert.deepEqual(seenAt, { nodeSend: ['guard-issue', 'approval-attempt'], walletReturned: ['guard-issue', 'approval-attempt'],
    eventsWritten: ['guard-issue', 'approval-attempt', 'approval-grant', 'send'] });
  const [guard, ...payment] = readBuyerEvents(paths.buyerEventsPath);
  const requestHash = sha256Hex(canonicalize(world.coordinates.get(result.operationId).payload));
  assert.deepEqual(guard, { seq: 1, kind: 'guard-issue', operationId: result.operationId, requestHash, approvalAttemptId: null, txHash: null });
  const [{ approvalAttemptId }] = payment;
  assert.match(approvalAttemptId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(payment, ['approval-attempt', 'approval-grant', 'send'].map((kind, index) => ({ seq: index + 2, kind, operationId: result.operationId, requestHash, approvalAttemptId, txHash: null })));
});

test('a wallet refusal leaves an approval attempt with no grant, no send and no node send', async (t) => {
  const { node, world, paths, fixture } = await completedWorld(t);
  const { operationId, payload } = await driveCompletedPurchase(world, { until: 'handoff' });
  // Reopen with the saved handoff and a fresh approver that has granted no requests.
  await world.close();
  const reopened = await openCompletedBuyerWorld({ ...paths, fixture, now: () => NOW, node });
  t.after(() => reopened.close());
  const answer = await sendNativePayment(reopened, { method: 'sendTransaction', params: [payload] }, { operationId });
  assert.deepEqual({ success: answer.success, code: answer.error?.code }, { success: false, code: 'user_rejected' });
  assert.equal(reopened.approver.seen.length, 1);
  assert.equal(reopened.approver.seen.at(-1).granted, false);
  const frames = readBuyerEvents(paths.buyerEventsPath);
  assert.deepEqual(frames.map(({ kind }) => kind), ['guard-issue', 'approval-attempt'], 'one attempt and nothing after the refusal');
  assert.equal(frames[1].requestHash, sha256Hex(canonicalize(payload)), 'the attempt names the payload the wallet was asked');
  assert.equal(node.broadcasts.filter((tx) => tx.content.type === 'native').length, 0, 'no node send');
});

test('a changed recipient stops the payment before the wallet asks for approval', async (t) => {
  const signed = [];
  await spyTransactionSignatures(t.mock, (tx) => { if (tx.content.type === 'native') signed.push(tx.hash); });
  const { node, world, paths } = await completedWorld(t);
  const { operationId, payload } = await driveCompletedPurchase(world, { until: 'handoff' });
  const { target, amountOs } = world.coordinates.get(operationId);
  const before = structuredClone(world.approver.seen);
  const changed = structuredClone(payload);
  changed.content.to = `0x${'1'.repeat(64)}`;
  changed.content.data[1].args[0] = changed.content.to;
  const answer = await sendNativePayment(world, { method: 'sendTransaction', params: [changed] }, { operationId });
  assert.deepEqual({ success: answer.success, code: answer.error?.code }, { success: false, code: 'paid_approval_used' });
  assert.deepEqual(world.approver.seen, before, 'no payment approval was requested');
  const frames = readBuyerEvents(paths.buyerEventsPath);
  assert.deepEqual(frames.map(({ kind }) => kind), ['guard-issue', 'approval-attempt'], 'one attempt and nothing after the refusal');
  assert.equal(frames[1].requestHash, sha256Hex(canonicalize(changed)), 'the attempt names the payload the wallet was asked');
  assert.equal(node.broadcasts.filter((tx) => tx.content.type === 'native').length, 0, 'no node send');
  assert.deepEqual(signed, []);

  const retry = () => sendNativePayment(world, { method: 'sendTransaction', params: [payload] }, { operationId });
  const sent = await retry();
  assert.equal(sent.success, true);
  const assertSentOnce = () => {
    assert.equal(world.approver.seen.length, before.length + 1);
    assert.equal(world.approver.seen.at(-1).granted, true);
    const payments = node.broadcasts.filter((tx) => tx.content.type === 'native');
    assert.equal(payments.length, 1);
    const [{ hash, content }] = payments;
    assert.deepEqual(signed, [hash]);
    assert.deepEqual([content.to, content.amount], [target, amountOs]);
    assert.deepEqual(content.data[1].args, [target, amountOs]);
  };
  assertSentOnce();
  const repeated = await retry();
  assert.deepEqual({ success: repeated.success, code: repeated.error?.code }, { success: false, code: 'paid_approval_used' });
  assertSentOnce();
});

// The CREATE roles of a checkpoint stage this world writes to the ledger: the two verification records are kept by the seller-side
// test producer in memory and never broadcast, so they are left out here.
const LEDGER_ROLES = (stage) => PURCHASE_CREATE_CHECKPOINTS[stage].filter(({ role }) => !['buyer-verification', 'seller-verification'].includes(role));
const BUYER_ROLES = new Set(['agreement']);

// Matches the CREATEs the node applied after `before` to the roles of `stage`, one each by artifact kind, and checks each one's writer,
// logical address, content hash, signature and inclusion.
function assertCheckpoint(node, before, stage, { jobId, buyer, seller }) {
  const known = new Set(before.hashes), observed = node.snapshot().creates.filter(({ hash }) => !known.has(hash));
  const roles = LEDGER_ROLES(stage);
  assert.deepEqual(observed.map(({ artifactKind }) => artifactKind).sort(), roles.map(({ artifactKind }) => artifactKind).sort(), `the ${stage} CREATEs`);
  for (const { role, artifactKind } of roles) {
    const create = observed.find((entry) => entry.artifactKind === artifactKind), tx = node.applied.get(create.hash), op = tx.content.data[1];
    assert.equal(create.from, BUYER_ROLES.has(role) ? buyer : seller, `${role} writer`);
    assert.ok(create.logicalAddress.includes(jobId), `${role} names the job`);
    if (role === 'finality-commitment') assert.equal(create.logicalAddress, finalityCommitmentAddress(jobId));
    assert.equal(op.metadata.contentHash, contentHash(op.data), `${role} content hash`);
    assert.equal(typeof tx.signature?.data, 'string', `${role} is signed`);
  }
}

test('positive and crash CREATE checkpoints match fixed named roles after the purchase snapshot', async (t) => {
  await t.test('a purchase at delivery-ready', async (t) => {
    const { node, world, fixture } = await completedWorld(t);
    const before = node.snapshot(), result = await driveCompletedPurchase(world);
    assertCheckpoint(node, before, 'delivery-ready', { jobId: result.jobId, buyer: world.wallet.getPublicAccount().address, seller: addressForClaim(fixture.sellerClaim) });
  });
  await t.test('a purchase cut after its payment was issued and before the seller observed it', { timeout: 60_000 }, async (t) => {
    const run = await crashCut(t, { hold: { method: 'broadcastTx', phase: 'response' } });
    const world = await run.reopen();
    assertCheckpoint(run.node, run.before, 'post-issue-pre-observation', { jobId: savedOperation(world, run.operationId).terms.protocol.jobId,
      buyer: world.wallet.getPublicAccount().address, seller: addressForClaim(run.fixture.sellerClaim) });
  });
});
