import test from 'node:test';
import assert from 'node:assert/strict';
import { address, BUYER, SELLER, orchestratorFixture } from './helpers/vet-orchestrator-fixture.mjs';
import { liveAdapter, liveReadbackFixture, registeredSource, sellerWalletWorld } from './helpers/sr2-live-fixture.mjs';

test('ordinary recovery reads only its two seller-authored records, in Phase 0 order', async t => {
  const f = await orchestratorFixture(t, { disk: true });
  const first = await f.run();
  assert.equal(first.disposition, 'present');
  const expected = [address(SELLER), address(BUYER)];
  for (const provider of [f.provider(), f.fresh()]) {
    f.controls.reads.length = 0;
    assert.deepEqual(await provider.recoverBuyer(f.input), first);
    assert.deepEqual(f.controls.reads, expected);
  }
  assert.deepEqual(f.controls.creates, expected);
  assert.equal(f.controls.counterpartyCalls, 0);
});

test('ordinary active read with a signed projection needs no public pointer or peer transaction read', async t => {
  const world = await sellerWalletWorld(t);
  const fixture = liveReadbackFixture(world);
  assert.equal(Object.hasOwn(fixture.state.native, 'createdByTx'), false);
  const adapter = liveAdapter(world, registeredSource(world, { fixture }));
  const result = await adapter.read(fixture.logicalAddress, { expectedWriter: fixture.expectedWriter, signedProjection: fixture.signed });
  assert.equal(result.status, 'present');
  const requests = fixture.state.calls.map(({ path, init }) => init.body ? JSON.parse(init.body).params[0].message : path);
  assert.equal(requests.filter(name => name === 'getTxByHash').length, 1);
  assert.equal(requests.filter(name => name === 'searchStoragePrograms').length, 1);
  assert.equal(requests.includes('getTransactionHistory'), false);
  assert.equal(requests.includes('getStorageProgramsByOwner'), false);
});
