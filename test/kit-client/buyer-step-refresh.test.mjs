import test from 'node:test';
import assert from 'node:assert/strict';
import { world } from './buyer-step-world.mjs';

for (const problem of ['missing credential read', 'malformed credential read', 'missing accepted presentation']) {
  test('refresh holds on a ' + problem + ' and resumes with the original evidence', async t => {
    const w = await world(t);
    const refresh = () => w.protocol.refreshCredentials(w.get());
    assert.equal(await refresh(), true);
    w.db.exec('CREATE TEMP TABLE saved_reads AS SELECT * FROM credential_reads');
    if (problem === 'missing credential read') {
      w.db.exec('DELETE FROM credential_reads');
    } else if (problem === 'malformed credential read') {
      w.db.prepare('UPDATE credential_reads SET answer=?').run('{');
    } else {
      const row = w.db.prepare('SELECT answer FROM credential_reads').get();
      const earlier = JSON.parse(row.answer);
      earlier.credentials = [{ standing: 'checked', claim: 'lei:example', readFor: 'previous',
        decision: 'pass', reason: 'checked', validUntil: w.at - 1, countsUntil: w.at - 1 }];
      w.db.prepare('UPDATE credential_reads SET answer=?').run(JSON.stringify(earlier));
      w.db.exec('CREATE TEMP TABLE saved_answers AS SELECT * FROM identity_challenges; DELETE FROM identity_challenges');
    }
    await assert.rejects(refresh(), { code: 'credential_state_unknown' });
    assert.equal(w.get().status, 'agreement_pending');
    w.db.exec('INSERT OR REPLACE INTO credential_reads SELECT * FROM saved_reads');
    if (problem === 'missing accepted presentation') w.db.exec('INSERT INTO identity_challenges SELECT * FROM saved_answers');
    assert.equal(await refresh(), true);
    assert.equal(await w.step(() => true), true);
  });
}
