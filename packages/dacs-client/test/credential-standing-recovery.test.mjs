import test from 'node:test';
import assert from 'node:assert/strict';
import { at, world } from './helpers/two-sided-service.mjs';

test('CRED.require 28: hold an unreadable decision until the saved proof is current or has ended', async t => {
  t.mock.method(performance, 'now', () => 0);
  for (const end of [at, at - 1]) {
    const w = world(t);
    w.seed();
    const demand = { scheme: 'domain', verificationRequired: true, recipeVersion: 1,
      maxAge: 7776000, parameters: { verificationMethod: 'demos-gcr-domain' } };
    w.requirement = { requirementVersion: '1', primaryClaimSelector: 'did',
      required: [{ scheme: 'did', verificationRequired: false }, demand] };
    const count = () => w.db.prepare('SELECT count(*) AS n FROM write_coordinates').get().n;
    for (let attempt = 0; attempt < 2; attempt++) {
      const held = await w.handout();
      assert.equal(held.refused, 'credential_state_unknown');
      assert.equal(held.payload, null);
      assert.equal(w.get().status, 'approved');
      assert.equal(count(), 0);
    }
    w.read = { jobId: 'job', bundleHash: 'a'.repeat(64), notGiven: [], judgedAt: at - 1000, credentials: [{
      standing: 'checked', claim: 'domain:one.example', decision: 'pass', reason: 'authenticated',
      controlled: true, verifiedAt: at - 2000, validUntil: at + 100000, limitSec: 7776000,
      countsUntil: end, fetchedAt: at - 1000, readFor: 'job', rules: { source: 'in-code', version: 1, signedBy: null },
    }] };
    const result = await w.handout();
    assert.equal(result.refused, end === at ? undefined : 'credential_out_of_date');
    assert.equal(count(), end === at ? 1 : 0);
    assert.equal(w.get().status, end === at ? 'payment_handoff' : 'cancelled');
  }
});
