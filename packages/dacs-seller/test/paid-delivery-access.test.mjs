import assert from 'node:assert/strict';
import test from 'node:test';
import { jobId, jobRecords, roomWorld } from './helpers/wallet-journal-room-world.mjs';
import { publishListing } from './helpers/seller-publish-listing.mjs';
import { buyer, seller } from './helpers/protocol-fixture.mjs';
import { createOperatorBuyerAccess, keepPaidJobs } from '../src/devnet-demo/buyer-access.mjs';
import { operatorClosingError } from '../src/devnet-demo/operator-approval.mjs';
import { expiryWorld, ONE_OF_EACH, PAST_LEASE_MS } from './helpers/payment-expiry-world.mjs';
import { nativePaymentWorld } from './helpers/native-payment-wire-fixture.mjs';

const closedTo = (address) => createOperatorBuyerAccess({ openBuyerAccess: false, custodyBuyer: seller.claim, buyerForJob: () => address });

for (const source of ['the operator', 'the seller records']) test(`closed access lets the seller sign only the paid job of two orders from the same outside buyer, as ${source} name it`, async t => {
  const paid = jobId(1), unpaid = jobId(2);
  const buyerAccess = createOperatorBuyerAccess({
    openBuyerAccess: false, custodyBuyer: seller.claim,
    buyerForJob: id => [paid, unpaid].includes(id) ? buyer.address : null,
    ...(source === 'the operator' ? { paymentObserved: id => id === paid } : {}),
  });
  if (source !== 'the operator') keepPaidJobs(buyerAccess, id => id === paid);
  const world = await roomWorld(t, { trace: true, options: { buyerAccess } });
  await world.finalize();
  const record = async id => (await jobRecords(world.signer, id, { report: 'Fixture report' })).delivery;
  const first = await record(paid), other = await record(unpaid);
  const publish = input => publishListing(world, input, () => true);
  const closed = { code: 'buyer_access_closed' };
  assert.throws(() => buyerAccess.assertWallet(buyer.address), closed);
  await assert.rejects(publish(other), closed);
  assert.equal(world.node.broadcasts.length, 0);

  const answer = await publish(first);
  assert.equal(answer.status, 'present', answer.reason);
  const { hash } = world.node.broadcasts[0];
  assert.equal(answer.receipt.transactionRef.value, hash);
  await world.restart();
  await assert.rejects(world.port.artifactAnchor.readRetained(other), closed);
  const kept = await world.port.artifactAnchor.readRetained({ ...first, fresh: true });
  assert.equal(kept.status, 'present', kept.reason);
  assert.equal(kept.receipt.transactionRef.value, hash);
  assert.deepEqual(world.node.broadcasts.map(tx => tx.hash), [hash]);
  assert.equal(world.trace.events().filter(name => name === 'sign').length, 1);
});

test('an order paid before its buyer lost access is delivered after a restart, once', async t => {
  let approve = false, access = null;
  const w = await expiryWorld(t, {
    capabilities: built => (access === null ? built : { ...built, buyerAccess: access }),
    nativeOptions: { walletApprovals: {
      approveAhead: async () => { if (!approve) throw operatorClosingError('approval_ask_expired'); return { approval: { release: async () => {} } }; },
      approveSendAhead: async () => ({ approval: { release: async () => {} } }),
    } },
  });
  await w.pay('first');
  assert.equal(w.effects().evidenceSigned, 0, 'the payment is verified, its evidence not signed');
  access = closedTo(w.native.buyerKey.address);
  await w.restart();
  assert.throws(() => access.assertWallet(w.native.buyerKey.address), { code: 'buyer_access_closed' });
  assert.throws(() => access.assertSellerJob(jobId(9)), { code: 'buyer_access_closed' }, 'another order of the same buyer is not paid');
  approve = true;
  w.advance(PAST_LEASE_MS);
  const answer = await w.pay('retry');
  assert.deepEqual(w.effects(), ONE_OF_EACH, answer.text);
});

test('an order not yet paid when its buyer lost access starts no payment work', async t => {
  const w = await nativePaymentWorld(t), order = await w.purchase();
  const access = closedTo(w.buyerKey.address);
  w.accessWith(access);
  await w.restart();
  assert.throws(() => access.assertSellerJob(order.jobId), { code: 'buyer_access_closed' });
  const answer = await order.claim(order.pay());
  assert.notEqual(answer.status, 'delivered');
  assert.deepEqual([w.evidenceCreates(order), w.deliverableWrites(order), w.deliveryEvidenceWrites(order)], [0, 0, 0]);
  assert.equal(w.counts.walletSignatures, 0);
});
