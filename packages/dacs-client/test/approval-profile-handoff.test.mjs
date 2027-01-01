import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';
import '../../../test/wire/privateProfile.mjs';

register('./helpers/approval-release.mjs', import.meta.url, { data: {} });
const { world, at } = await import('./helpers/two-sided-service.mjs');
const { composePurchaseChecks } = await import('../src/host/purchase-checks.mjs');
const { contentHash } = await import('@kynesyslabs/dacs');
const { RELEASE_BLOCKS } = await import('@kynesyslabs/dacs/evidence');

test('real profile holds reach the wallet handoff unchanged and expire unpaid', async t => {
  t.mock.method(performance, 'now', () => 0);
  for (const [digest, peer, reason] of [
    [undefined, undefined, /buyer.*profile.*missing/i],
    ['2'.repeat(64), undefined, /policy.*buyer/i],
    [RELEASE_BLOCKS[0].approvedPolicyDigest, undefined, /seller.*profile.*missing/i],
    [RELEASE_BLOCKS[0].approvedPolicyDigest, 'corrupt', /seller.*profile.*verif/i],
  ]) {
    const w = world(t), op = w.seed();
    const { terms, state, id, accountId } = op;
    if (digest !== undefined) terms.protocol.policyDigest = digest;
    if (peer !== undefined) state.protocol.peer = peer;
    w.db.prepare('UPDATE operations SET terms=?, terms_hash=?, state=? WHERE id=?')
      .run(JSON.stringify(terms), contentHash(terms), JSON.stringify(state), id);
    const { purchaseChecks } = composePurchaseChecks({ ...w, accountId, currentProfile: terms.protocol.wireProfile,
      networkName: 'testnet', finalResultFrom: 'not-active', credentialAges: () => undefined, now: () => w.time, claimsKey: () => 'test' });
    w.checks.admission = purchaseChecks.admission;
    for (let i = 0; i < 2; i++) {
      const result = await w.handout();
      assert.equal(result.refused, 'admission_unknown');
      assert.match(result.refusal, reason);
      assert.equal(result.payload, null);
      assert.equal(w.get().status, 'approved');
      assert.equal(w.coordinates.get(id), null);
      assert.deepEqual(w.get().terms, terms);
      assert.deepEqual(w.get().state.protocol.peer, peer);
    }
    w.time = at + 1800001;
    assert.equal(w.status().operation.status, 'expired');
    assert.equal(w.coordinates.get(id), null);
  }
});

test('the simulated release leaves an ordinary approval and its displayed terms alone', async t => {
  const w = world(t, ':memory:', { single: true });
  const { terms, termsHash } = w.seed();
  w.checks.admission = () => assert.fail('an ordinary handoff must not read profile admission');
  const before = w.get();
  assert.equal(termsHash, contentHash(terms));
  assert.equal(Object.hasOwn(terms.protocol, 'policyDigest'), false);
  assert.equal(Object.hasOwn(before.state.protocol, 'peer'), false);
  assert.doesNotMatch(JSON.stringify(w.status()), /policyDigest|"peer"/);
  assert.ok((await w.handout()).payload);
  assert.deepEqual(w.get().terms, terms);
  assert.equal(w.get().termsHash, termsHash);
  assert.equal(Object.hasOwn(w.get().state.protocol, 'peer'), false);
});
