import assert from 'node:assert/strict';
import test from 'node:test';
import { jobId, jobRecords, roomWorld } from './helpers/wallet-journal-room-world.mjs';
import { publishListing } from './helpers/seller-publish-listing.mjs';
import { buyer, seller } from './helpers/protocol-fixture.mjs';
import { createOperatorBuyerAccess } from '../src/devnet-demo/buyer-access.mjs';

test('closed access lets the seller sign only the paid job of two orders from the same outside buyer', async t => {
  const paid = jobId(1), unpaid = jobId(2);
  const buyerAccess = createOperatorBuyerAccess({
    openBuyerAccess: false, custodyBuyer: seller.claim,
    buyerForJob: id => [paid, unpaid].includes(id) ? buyer.address : null,
    paymentObserved: id => id === paid,
  });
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
