// End-to-end purchase through the public buyer entries and composed seller host under active,
// inactive, and mid-purchase-switching signatureDomain configurations on the shared fixture node.
import test from 'node:test';
import assert from 'node:assert/strict';
import { captureServers } from '../../packages/dacs-seller/test/helpers/listener-host.mjs';
import { BARE_HASH_DOMAIN, signatureDomainFromNetworkInfo } from '../../packages/dacs-seller/src/dacs/signature-domain.mjs';
import { verifyTransactionSignature } from '../../packages/dacs-seller/src/dacs/transaction-signature.mjs';
import { NOW, beginCompletedPurchase, completedWorld, driveCompletedPurchase, payCompletedPurchase, savedOperation, submitCompletedAgreement } from './client-purchase.mjs';
import { sharedPurchaseNode } from './shared-purchase-node.mjs';

const ACTIVE_FORK = Object.freeze({ activated: true, activationHeight: 0 });
const INACTIVE_FORK = Object.freeze({ activated: false });
const ACTIVE_DOMAIN = signatureDomainFromNetworkInfo({ forks: { osDenomination: { activated: true }, signatureDomain: ACTIVE_FORK }, chainId: 1337 });

function assertSingleConfirmAndBroadcastPerTx(node) {
  const applied = [...node.applied.values()];
  assert.ok(applied.length >= 5, `expected Agreement, Commitment, Payment, SettlementEvidence and Deliverable; got ${applied.length}`);
  assert.equal(node.confirms.length, applied.length, 'exactly one confirmTx per applied transaction');
  assert.equal(node.broadcasts.length, applied.length, 'exactly one broadcastTx per applied transaction');
  assert.equal(new Set(node.broadcasts.map((tx) => tx.hash)).size, applied.length, 'every broadcast has a distinct transaction hash');
}

async function assertWalletsFree(world, node) {
  const entries = await world.journal.entries();
  const unfinished = entries.filter(([, value]) => value && typeof value === 'object' && typeof value.stage === 'string'
    && !['broadcast-accepted', 'observed', 'verified', 'failed', 'retired'].includes(value.stage));
  assert.deepEqual(unfinished, [], 'buyer wallet journal holds no unfinished lanes');
  assert.deepEqual(await node.sellerPort.artifactAnchor.withheldCreates(), [], 'seller wallet holds no withheld creates');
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
  await assertWalletsFree(world, node);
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
  await assertWalletsFree(world, node);
});

test('a purchase signed and paid while signatureDomain is inactive finishes without a second buyer signature when the fork activates before readback', async (t) => {
  const node = sharedPurchaseNode({ clock: { now: () => NOW }, signatureDomain: INACTIVE_FORK, chainId: 1337, enforceSignatureDomain: true });
  const { world } = await completedWorld(t, { node, created: captureServers(t) });
  const buyerAddress = world.wallet.getPublicAccount().address;

  const purchase = await beginCompletedPurchase(world);
  await submitCompletedAgreement(world, purchase);
  const { sent } = await payCompletedPurchase(world, purchase);
  const buyerBroadcastsBeforeSwitch = node.broadcasts.filter((tx) => tx.content.from === buyerAddress);
  assert.equal(buyerBroadcastsBeforeSwitch.length, 2, 'buyer sent Agreement CREATE and native Payment before switch');

  // Fork activates at block 2 before payment readback, payment evidence, delivery and buyer readback.
  node.setSignatureDomain({ activated: true, activationHeight: 2 }, 1337, { nextBlock: 2 });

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
  await assertWalletsFree(world, node);
});
