import assert from 'node:assert/strict';
import test from 'node:test';
import { api, world } from './helpers/tp1-node-fixture.mjs';
import { inPass, sellerPublications } from './helpers/effect-gate-world.mjs';
import { listingCreate, signingWallet } from './helpers/seller-facade-confirm.mjs';
import { nativeWorld, PINS } from './helpers/native-effect-world.mjs';
import { bindFixture } from './fixtures/tp1-authority-reader.mjs';
import { createEffectHistory, nativeWalletLaneKey } from '../src/wallet/effect-history.mjs';

test('a held Listing can reopen while its caller holds the wallet lane', async t => {
  const w = await world(t, { createSession: api.createNodeSellerComposition,
    sessionOptions: { approveConfirmedWrite: null, publications: sellerPublications() } });
  const wallet = await signingWallet(w), tx = listingCreate(w, wallet);
  const { transport, effectBoundary, withheldReopen } = w.session;
  const lane = nativeWalletLaneKey(transport.pins, wallet.address), operationId = 'TEST-held-listing';
  const pass = { operationId, lane, kind: 'create', paidWrite: true, debitOs: '0', pinVersion: transport.pins.pinVersion };
  await effectBoundary.signPass(pass, () => Buffer.from(JSON.stringify(tx)));
  const history = createEffectHistory({ journal: w.journal() });
  const [{ passId, artifactHash }] = await history.readOperation(pass);
  await history.append({ ...pass, passId, artifactHash, state: 'signed-held', cause: { code: 'seller_stopped' } });

  const capability = withheldReopen.registerListingSignedHeld({ operationId, lane, hash: tx.hash,
    operationClass: 'job-create', currentAuthorization: () => true });
  const stop = new Error('stop after the grant, before RPC authentication');
  await w.journal().withWalletLock(lane, () => inPass(w, () =>
    assert.rejects(withheldReopen.reopen({ capability, signRpc: () => { throw stop; } }), error => error === stop)));
  assert.equal(w.node.confirms.length, 0);
  assert.equal(w.node.broadcasts.length, 0);
});

for (const declared of [false, true]) {
  test(`an ordinary signature ${declared ? 'with' : 'without'} a transfer keeps its lock path and reads no intent`, async t => {
    const w = nativeWorld(t, { bound: await bindFixture(), agreement: true });
    const base = w.journal(), lane = nativeWalletLaneKey(PINS, w.address);
    let locks = 0;
    w.open({}, { journal: { ...base,
      get(key) {
        assert.ok(!key.startsWith('devnet/native-transfer/'), key);
        return base.get(key);
      },
      withWalletLock(key, work) {
        if (key === lane) locks++;
        return base.withWalletLock(key, work);
      }
    } });
    const transfer = declared ? { nonce: 1, to: '0x' + '7'.repeat(64), amountOs: '100', payloadDigest: 'a'.repeat(64) } : undefined;
    const lease = await w.signature(await w.bind(), w.address, transfer);
    assert.equal(typeof lease.leaseId, 'string');
    assert.equal(locks, declared ? 1 : 0);
    assert.equal('signWithinMs' in lease, declared);
    await w.release(lease.leaseId);
    assert.equal(w.fence.released, w.fence.acquired);
  });
}
