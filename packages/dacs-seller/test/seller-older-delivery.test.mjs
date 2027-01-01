import './helpers/kit-guard-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { startSellerHost } from '../src/host.mjs';
import { createSellerDurableState } from '../src/dacs/seller-durable-state.mjs';
import { listingPin } from '../src/dacs/purchase-protocol.mjs';
import { ABANDONED_PURCHASE_MS } from '../src/dacs/abandoned-purchase.mjs';
import { nativePaymentWorld } from './helpers/native-payment-wire-fixture.mjs';

function allocation(world, order) {
  const db = new Database(join(world.dataDirectory, 'transport/transport.sqlite'), { readonly: true });
  try { return db.prepare('SELECT state FROM kit_allocations WHERE jobId = ?').pluck().get(order.jobId); }
  finally { db.close(); }
}

for (const delivered of [true, false]) {
  test(`older paid ordinary order, initially ${delivered ? 'delivered' : 'awaiting delivery'}, survives retry and restart`, async t => {
    let ready = true, upgrade;
    const world = await nativePaymentWorld(t, {
      reportText() {
        if (!ready) throw new Error('TEST awaiting report');
        return 'TEST report';
      },
      startHost: ({ dataDirectory, buildCapabilities }) => startSellerHost({ dataDirectory, async buildCapabilities(lease) {
        const built = await buildCapabilities(lease);
        if (upgrade) {
          // The previous host signed the payment and any delivery together, without flow flags.
          const state = await createSellerDurableState({ dir: join(dataDirectory, 'seller'),
            integritySigner: built.signer, listingPin: listingPin(built.listing) });
          try {
            await state.withJob(upgrade, session => {
              const work = session.nativeEvidenceWork;
              assert.ok(work.nativeReceipt);
              assert.equal(work.deliveryEvidenceRecord, 1);
              assert.equal(Boolean(session.deliveryReady), delivered);
              assert.equal(Object.hasOwn(session, 'twoSidedProfile'), false);
              delete work.deliveryFirst;
              delete work.deliveryEvidenceRequired;
              state.saveSession(session);
            });
          } finally { state.close(); }
          upgrade = undefined;
        }
        return { ...built, maxJobs: 1 };
      } }),
    });
    const order = await world.purchase();
    ready = delivered;
    const tx = order.pay();
    const first = await order.send(tx);
    assert.equal(first.body.delivery?.status, delivered ? 'delivered' : 'held', first.body.error);
    upgrade = order.jobId;
    world.advance(ABANDONED_PURCHASE_MS + 1);
    await world.restart();
    await world.restart();
    if (!delivered) {
      assert.equal(world.closure(order), null);
      assert.equal(allocation(world, order), 'live');
      assert.equal(world.deliverableWrites(order), 0);
      ready = true;
    }
    for (let i = 0; i < 2; i++) {
      const answer = await order.send(tx);
      assert.equal(answer.body.delivery?.status, 'delivered', answer.body.error);
    }
    await world.restart();
    // Let the final payment attempt leave the reservation window before the next start.
    world.advance(ABANDONED_PURCHASE_MS + 1);
    assert.equal(allocation(world, order), 'released');
    const next = await world.purchase();
    assert.notEqual(next.jobId, order.jobId);
    assert.equal(next.committed.status, 'committed');
    assert.deepEqual([world.evidenceCreates(order), world.deliverableWrites(order), world.deliveryEvidenceWrites(order)], [1, 1, 1]);
  });
}
