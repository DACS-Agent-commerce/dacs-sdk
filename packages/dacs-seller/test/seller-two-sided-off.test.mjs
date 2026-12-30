import assert from 'node:assert/strict';
import test from 'node:test';
import { beginWorld } from './helpers/delegated-session-routes-world.mjs';
import { KIT_TP1_VET_MODE } from '../src/host.mjs';

test('ordinary start accepts a normal begin and refuses explicit two-sided terms without opening an order', async t => {
  const w = await beginWorld(t);
  await w.start();
  assert.equal(KIT_TP1_VET_MODE, 'tp1-g3-orchestrator');
  w.clear();
  const scope = w.body({ scope: { partyCheck: 'two-sided' } });
  for (const body of [scope, { ...w.body(), partyCheck: 'two-sided' }]) {
    const answer = await w.post(body);
    assert.equal(answer.status, 400);
    assert.equal(answer.json.error, 'seller_session_request_invalid');
    assert.equal(answer.header, null);
  }
  assert.deepEqual(w.rows(), []);
  assert.equal(w.count('sessions.begin'), 0);
  assert.equal(w.count('effectSigner'), 0);
  assert.equal((await w.post(w.body())).status, 200);
});
