import './helpers/kit-guard-fixture.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { dirname } from 'node:path';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { FIXTURE_PROFILE } from './helpers/wire-authority-fixture.mjs';
// Load the restart reader before linking any seller modules.
await import('./helpers/order-revisions.mjs');
const { listingPin } = await import('../src/dacs/purchase-protocol.mjs');
const { checkSellerStart } = await import('../src/dacs/seller-start.mjs');
const { sellerStoreInternals } = await import('../src/dacs/seller-transport-auth.mjs');
const { commitmentFixture } = await import('./helpers/commitment-fixture.mjs');
const { buyer, JOB, NOW, seller } = await import('./helpers/protocol-fixture.mjs');

test('seller restart holds only the two-sided peer whose saved opening disappeared', async t => {
  const f = await commitmentFixture(t, { vetMode: 'counterparty', recoveryProfile: FIXTURE_PROFILE });
  f.config.twoSided = () => ({ beforeSigning() {}, commitmentStart: () => ({ height: 7 }) });
  const { agent } = await f.prepare();
  const next = JOB.slice(0, -1) + 'B';
  const stage = agent.stageOf(JOB);
  await agent.close();

  const { db } = sellerStoreInternals(f.store);
  const payload = { jobId: JOB, buyer: buyer.claim, seller: seller.claim, profile: FIXTURE_PROFILE };
  const signature = buyer.signBytes(Buffer.from(canonicalize(payload))).toString('base64url');
  const bytes = Buffer.from(canonicalize({ payload, signature }));
  const restore = () => db.prepare('INSERT INTO kit_saved_requests VALUES (?, ?, ?, ?, NULL, ?)').run(
    JOB, bytes, sha256Hex(bytes), sha256Hex('policy'), NOW);
  restore();
  db.prepare('INSERT INTO peer_jobs VALUES (?, ?)').run(JOB, canonicalize({
    jobId: JOB, buyer: buyer.claim, seller: seller.claim, listingPin: listingPin(f.listing), agreementHash: null,
  }));
  assert.equal(checkSellerStart(dirname(f.dir)).size, 0);
  assert.equal(db.prepare('DELETE FROM kit_saved_requests WHERE job = ?').run(JOB).changes, 1);

  for (let turn = 0; turn < 2; turn++) {
    const restarted = await f.open();
    assert.throws(() => restarted.durableSessionOf(JOB), { code: 'PROFILE-JOB-HELD' });
    await assert.rejects(restarted.commit({ jobId: JOB }), { code: 'PROFILE-JOB-HELD' });
    assert.deepEqual(checkSellerStart(dirname(f.dir)), new Set([JOB]));
    if (!turn) assert.equal((await restarted.receiveProposal(await f.proposal(restarted, next))).disposition, 'complete');
    assert.equal(restarted.durableSessionOf(next).jobId, next);
    await restarted.close();
  }
  restore();
  const recovered = await f.open();
  assert.equal(recovered.stageOf(JOB), stage);
  assert.equal(recovered.durableSessionOf(next).jobId, next);
});
