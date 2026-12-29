// End-to-end purchase through the public buyer entries and composed seller host under active,
// inactive, and mid-purchase-switching signatureDomain configurations on the shared fixture node.
import test from 'node:test';
import assert from 'node:assert/strict';
import { paymentLane } from '../../packages/dacs-client/src/wallet/payment-key-end.mjs';
import { keyCallLane, walletLaneKey } from '../../packages/dacs-client/src/wallet/wallet-lane.mjs';
import { captureServers } from '../../packages/dacs-seller/test/helpers/listener-host.mjs';
import { railSteward } from '../../packages/dacs-seller/test/helpers/rail-authority-fixture.mjs';
import { BARE_HASH_DOMAIN, signatureDomainFromNetworkInfo } from '../../packages/dacs-seller/src/dacs/signature-domain.mjs';
import { verifyTransactionSignature } from '../../packages/dacs-seller/src/dacs/transaction-signature.mjs';
import { NOW, beginCompletedPurchase, completedWorld, driveCompletedPurchase, openCompletedBuyerWorld, payCompletedPurchase, savedOperation, submitCompletedAgreement } from './client-purchase.mjs';
import { sharedPurchaseNode } from './shared-purchase-node.mjs';

const ACTIVE_FORK = Object.freeze({ activated: true, activationHeight: 0 });
const INACTIVE_FORK = Object.freeze({ activated: false });
const ACTIVE_DOMAIN = signatureDomainFromNetworkInfo({ forks: { osDenomination: { activated: true }, signatureDomain: ACTIVE_FORK }, chainId: 1337 });
// How long a wallet uses a getNetworkInfo answer that shows the fork inactive: 30 s in the SDK, a minute in the native transport.
const KEPT_ANSWER_MS = 60_000;
// How long the seller leaves an unfinished payment command to the attempt that holds it.
const ATTEMPT_LEASE_MS = 300_000;

// One clock for the node, the buyer and the seller host, which stands still until the test lets time pass.
function movingClock() {
  let passed = 0;
  return { clock: { now: () => NOW + passed }, pass: (ms) => { passed += ms; } };
}

function assertSingleConfirmAndBroadcastPerTx(node) {
  const applied = [...node.applied.values()];
  assert.ok(applied.length >= 5, `expected Agreement, Commitment, Payment, SettlementEvidence and Deliverable; got ${applied.length}`);
  assert.equal(node.confirms.length, applied.length, 'exactly one confirmTx per applied transaction');
  assert.equal(node.broadcasts.length, applied.length, 'exactly one broadcastTx per applied transaction');
  assert.equal(new Set(node.broadcasts.map((tx) => tx.hash)).size, applied.length, 'every broadcast has a distinct transaction hash');
}

async function assertWalletsFree(world, node, operation) {
  const { network, buyer: { wallet }, domain: { chainIdentity }, protocol: { jobId } } = operation.terms;
  const pins = { network, chainIdentity };
  const rows = new Map(await world.journal.entries());
  // Both key calls stay recorded. Match each to its own settled purchase and applied bytes before checking all other lanes.
  assert.equal(operation.status, 'settled_verified');
  const createHash = operation.state.protocol.agreement.anchorReceipt.transactionRef.value;
  const { reportedTxHash, payloadHash } = world.coordinates.get(operation.id);
  for (const hash of [createHash, reportedTxHash]) {
    const { content } = node.applied.get(hash);
    assert.equal(content.from, wallet);
    const key = hash === createHash
      ? walletLaneKey(keyCallLane({ ...pins, address: wallet, nativeAddress: content.to }))
      : paymentLane({ pins }, content).key;
    const call = rows.get(key);
    assert.deepEqual([call.stage, call.hash, call.nonce], ['key-called', hash, content.nonce]);
    assert.deepEqual(JSON.parse(call.contentJson), content);
    if (hash === reportedTxHash) assert.deepEqual([call.operationId, call.createHash, call.requestHash], [operation.id, createHash, payloadHash]);
    rows.delete(key);
  }
  const entries = [...rows];
  const unfinished = entries.filter(([, value]) => value && typeof value === 'object' && typeof value.stage === 'string'
    && !['broadcast-accepted', 'observed', 'verified', 'failed', 'retired'].includes(value.stage));
  assert.deepEqual(unfinished, [], 'buyer wallet journal holds no unfinished lanes');
  assert.deepEqual(await node.sellerPort.artifactAnchor.withheldCreates({ jobId }), [], 'seller wallet holds no withheld creates');
}

function verifiesUnder(tx, domain) {
  const address = tx.content.from_ed25519_address ?? tx.content.from;
  return verifyTransactionSignature({ address, hash: tx.hash, signature: tx.signature.data, domain });
}

test('a whole purchase with signatureDomain active from block 0 (chainId 1337) completes with one signature and send per transaction and frees both wallets', async (t) => {
  const node = sharedPurchaseNode({ signatureDomain: ACTIVE_FORK, chainId: 1337, enforceSignatureDomain: true });
  const { world } = await completedWorld(t, { node, created: captureServers(t) });
  const result = await driveCompletedPurchase(world);
  const operation = savedOperation(world, result.operationId);

  assert.equal(result.status, 'settled_verified');
  assert.equal(result.checkpoint, 'delivery-ready');
  assert.equal(operation.state.protocol.stage, 'delivery-ready');
  assertSingleConfirmAndBroadcastPerTx(node);
  for (const tx of node.applied.values()) {
    assert.equal(verifiesUnder(tx, ACTIVE_DOMAIN), true, `tx ${tx.hash} verifies under demos-tx:v1:1337`);
    assert.equal(verifiesUnder(tx, BARE_HASH_DOMAIN), false, `tx ${tx.hash} does not verify as bare hash`);
  }
  await assertWalletsFree(world, node, operation);
});

test('a whole purchase with signatureDomain inactive accepts only bare-hash signatures and frees both wallets', async (t) => {
  const node = sharedPurchaseNode({ signatureDomain: INACTIVE_FORK, chainId: 1337, enforceSignatureDomain: true });
  const { world } = await completedWorld(t, { node, created: captureServers(t) });
  const result = await driveCompletedPurchase(world);
  const operation = savedOperation(world, result.operationId);

  assert.equal(result.status, 'settled_verified');
  assert.equal(result.checkpoint, 'delivery-ready');
  assert.equal(operation.state.protocol.stage, 'delivery-ready');
  assertSingleConfirmAndBroadcastPerTx(node);
  for (const tx of node.applied.values()) {
    assert.equal(verifiesUnder(tx, BARE_HASH_DOMAIN), true, `tx ${tx.hash} verifies as bare hash`);
    assert.equal(verifiesUnder(tx, ACTIVE_DOMAIN), false, `tx ${tx.hash} does not verify under demos-tx:v1:1337`);
  }
  await assertWalletsFree(world, node, operation);
});

test('a purchase signed and paid while signatureDomain is inactive finishes without a second buyer signature when the fork activates before readback', async (t) => {
  const time = movingClock();
  const node = sharedPurchaseNode({ clock: time.clock, signatureDomain: INACTIVE_FORK, chainId: 1337, enforceSignatureDomain: true });
  const { world } = await completedWorld(t, { clock: time.clock, node, created: captureServers(t), changes: { now: time.clock.now } });
  const buyerAddress = world.wallet.getPublicAccount().address;

  const purchase = await beginCompletedPurchase(world);
  await submitCompletedAgreement(world, purchase);
  const { sent } = await payCompletedPurchase(world, purchase);
  const buyerBroadcastsBeforeSwitch = node.broadcasts.filter((tx) => tx.content.from === buyerAddress);
  assert.equal(buyerBroadcastsBeforeSwitch.length, 2, 'buyer sent Agreement CREATE and native Payment before switch');

  // Fork activates at block 2 before payment readback, payment evidence, delivery and buyer readback.
  node.setSignatureDomain({ activated: true, activationHeight: 2 }, 1337, { nextBlock: 2 });
  time.pass(KEPT_ANSWER_MS);

  const request = { operationId: purchase.operationId, token: purchase.token };
  let answer = await world.service.reportWalletResult({ ...request, txHash: sent.data.hash });
  for (let attempt = 0; attempt < 8 && answer.operation.state.protocol?.stage !== 'delivery-ready'; attempt++) {
    answer = await world.service.protocolRecheck(request);
  }
  assert.equal(answer.operation.status, 'settled_verified');
  assert.equal(answer.operation.state.protocol.stage, 'delivery-ready');

  const buyerBroadcastsAfter = node.broadcasts.filter((tx) => tx.content.from === buyerAddress);
  assert.equal(buyerBroadcastsAfter.length, 2, 'no second buyer signature or send after fork activation');
  assertSingleConfirmAndBroadcastPerTx(node);
  for (const tx of node.applied.values()) {
    const block = node.blockOf(tx);
    assert.equal(verifiesUnder(tx, block < 2 ? BARE_HASH_DOMAIN : ACTIVE_DOMAIN), true, `tx ${tx.hash} at block ${block} matches block signature domain`);
  }
  await assertWalletsFree(world, node, savedOperation(world, purchase.operationId));
});

/**
 * A purchase on a node whose fork is inactive until `activate()`, at block 2. `reopen()` closes the buyer program and opens it again over
 * the same files. `finish(world, purchase)` pays once, rechecks until the delivery and checks that each transaction was signed once, in
 * the form of its block. With `loseFirstAnswer` the node applies the first broadcast, answers nothing and shows no transaction of its
 * hash, `lost()`, until its inclusion is released.
 */
async function forkingPurchase(t, { loseFirstAnswer = false } = {}) {
  const time = movingClock();
  const node = sharedPurchaseNode({ clock: time.clock, signatureDomain: INACTIVE_FORK, chainId: 1337, enforceSignatureDomain: true });
  const { fetch } = node;
  let lost = null;
  if (loseFirstAnswer) node.fetch = async (url, init) => {
    const answer = await fetch(url, init), call = typeof init?.body === 'string' ? JSON.parse(init.body).params?.[0] : undefined;
    if (lost !== null || call?.extra !== 'broadcastTx') return answer;
    lost = call.data.response.data.transaction.hash;
    node.holdInclusion(lost);
    throw new TypeError('TEST the answer was lost');
  };
  const { fixture, paths, world } = await completedWorld(t, { clock: time.clock, node, created: captureServers(t), changes: { now: time.clock.now } });
  const buyerAddress = world.wallet.getPublicAccount().address;
  const buyerSends = () => node.broadcasts.filter((tx) => tx.content.from === buyerAddress).map((tx) => tx.content.type);
  return { node, world, buyerSends, lost: () => lost,
    activate() { node.setSignatureDomain({ activated: true, activationHeight: 2 }, 1337, { nextBlock: 2 }); time.pass(KEPT_ANSWER_MS); },
    async reopen() {
      await world.close();
      const next = await openCompletedBuyerWorld({ ...paths, fixture, now: time.clock.now, node });
      t.after(() => next.close());
      return next;
    },
    async finish(current, purchase) {
      const request = { operationId: purchase.operationId, token: purchase.token };
      const { sent } = await payCompletedPurchase(current, purchase);
      let { operation } = await current.service.reportWalletResult({ ...request, txHash: sent.data.hash });
      for (let attempt = 0; attempt < 8 && operation.state.protocol.stage !== 'delivery-ready'; attempt++) ({ operation } = await current.service.protocolRecheck(request));
      assert.deepEqual([operation.status, operation.state.protocol.stage], ['settled_verified', 'delivery-ready']);
      assert.deepEqual(buyerSends(), ['storageProgram', 'native'], 'the buyer signed the Agreement CREATE and the payment once each');
      assertSingleConfirmAndBroadcastPerTx(node);
      for (const tx of node.applied.values()) {
        assert.equal(verifiesUnder(tx, node.blockOf(tx) < 2 ? BARE_HASH_DOMAIN : ACTIVE_DOMAIN), true, `tx ${tx.hash} is signed in the form of its block`);
      }
      assert.equal(node.blockOf({ hash: sent.data.hash }), 2, 'the payment is signed after the fork');
      await assertWalletsFree(current, node, savedOperation(current, purchase.operationId));
    } };
}

test('a buyer that restarts before its payment while the fork activates signs the payment once, in the form after the fork', async (t) => {
  const w = await forkingPurchase(t), purchase = await beginCompletedPurchase(w.world);
  await submitCompletedAgreement(w.world, purchase);
  assert.equal(savedOperation(w.world, purchase.operationId).status, 'awaiting_approval');
  w.activate();
  const current = await w.reopen();
  assert.equal(savedOperation(current, purchase.operationId).status, 'awaiting_approval');
  await w.finish(current, purchase);
});

for (const restarted of [false, true]) test(`a buyer whose Agreement answer was lost before the fork asks again after it without another signature${restarted ? ', also after a restart' : ''}`, async (t) => {
  const w = await forkingPurchase(t, { loseFirstAnswer: true }), { node } = w, purchase = await beginCompletedPurchase(w.world);
  const request = { operationId: purchase.operationId, token: purchase.token };
  await submitCompletedAgreement(w.world, purchase);
  assert.deepEqual(w.buyerSends(), ['storageProgram']);
  w.activate();
  const current = restarted ? await w.reopen() : w.world, asked = current.approver.seen.length;
  const status = () => savedOperation(current, purchase.operationId).status;
  const askAgain = async () => { await current.service.protocolRecheck(request); };
  for (let again = 0; again < 2; again++) {
    await askAgain();
    assert.equal(status(), 'agreement_pending', 'held while the node shows no such transaction');
    assert.deepEqual([w.buyerSends().length, node.confirms.length, current.approver.seen.length], [1, 1, asked], 'nothing is signed or sent');
  }
  node.releaseInclusion(w.lost());
  for (let again = 0; again < 8 && status() === 'agreement_pending'; again++) await askAgain();
  assert.equal(status(), 'awaiting_approval', 'the Agreement is read back in the form of its own block');
  assert.deepEqual([w.buyerSends().length, current.approver.seen.length], [1, asked], 'the wallet was asked for nothing');
  await w.finish(current, purchase);
});

for (const restarted of [false, true]) test(`a paid purchase whose Deliverable the seller wallet refuses to sign in the form from before the fork is delivered by a later recheck${restarted ? ' after both sides restart' : ''}`, async (t) => {
  const time = movingClock();
  const node = sharedPurchaseNode({ clock: time.clock, signatureDomain: INACTIVE_FORK, chainId: 1337, enforceSignatureDomain: true });
  const host = { now: time.clock.now, railAuthority: railSteward().railAuthority() };
  const { started, fixture, paths, world } = await completedWorld(t, { clock: time.clock, node, created: captureServers(t), changes: host });
  const buyerAddress = world.wallet.getPublicAccount().address;
  const purchase = await beginCompletedPurchase(world);
  await submitCompletedAgreement(world, purchase);
  const { sent } = await payCompletedPurchase(world, purchase);

  // The fork activates while the seller wallet's SDK still uses the answer it read for the commitment.
  node.setSignatureDomain({ activated: true, activationHeight: 2 }, 1337, { nextBlock: 2 });
  const request = { operationId: purchase.operationId, token: purchase.token };
  const held = await world.service.reportWalletResult({ ...request, txHash: sent.data.hash });
  assert.equal(held.operation.status, 'settled_verified', 'the payment is read back in the form of its own block');
  assert.equal(held.operation.state.protocol.stage, 'payment-observed');
  const kinds = () => [...node.applied.values()].map((tx) => tx.content.data[1].metadata?.artifactKind ?? tx.content.type);
  assert.deepEqual(kinds(), ['Agreement', 'FinalityCommitmentRecord', 'native', 'SettlementEvidence']);
  assert.equal(node.confirms.length, 4, 'the Deliverable reached neither a confirmation nor a send');

  let current = world;
  if (restarted) {
    await world.close();
    await started.host.close();
    await node.startSellerHost(t, { ...host, dataDirectory: started.dataDirectory, journalMode: 'open' });
    current = await openCompletedBuyerWorld({ ...paths, fixture, now: time.clock.now, node });
    t.after(() => current.close());
  }
  time.pass(ATTEMPT_LEASE_MS);
  const { operation } = await current.service.protocolRecheck(request);
  assert.equal(operation.status, 'settled_verified');
  assert.equal(operation.state.protocol.stage, 'delivery-ready');
  assert.deepEqual(kinds(), ['Agreement', 'FinalityCommitmentRecord', 'native', 'SettlementEvidence', 'Deliverable']);
  assert.equal(node.broadcasts.filter((tx) => tx.content.from === buyerAddress).length, 2, 'the buyer sent the Agreement CREATE and the one payment only');
  assertSingleConfirmAndBroadcastPerTx(node);
  for (const tx of node.applied.values()) {
    assert.equal(verifiesUnder(tx, node.blockOf(tx) < 2 ? BARE_HASH_DOMAIN : ACTIVE_DOMAIN), true, `tx ${tx.hash} is signed in the form of its block`);
  }
  await assertWalletsFree(current, node, savedOperation(current, purchase.operationId));
});
