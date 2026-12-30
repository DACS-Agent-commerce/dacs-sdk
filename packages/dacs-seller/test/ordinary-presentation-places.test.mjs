import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { createRefusedMessageLimit } from '../src/dacs/seller-presentation.mjs';
import { sellerStoreInternals } from '../src/dacs/seller-transport-auth.mjs';
import { custodyWorld, buyer, jobOf } from './helpers/delegated-custody-fixture.mjs';
import { FIXTURE_PROFILE, PUBLIC_PROFILE } from './helpers/wire-authority-fixture.mjs';

test('ordinary identity messages take no two-sided places beside a full connection', async t => {
  let world = await custodyWorld(t);
  const scope = sha256Hex('terms');
  const issue = (n, profile) => {
    const party = { buyer: buyer.claim, jobId: jobOf(n) };
    const evaluationInputs = canonicalize({ ...party, profile, challengeScopeHash: scope });
    return world.store.challenges.issue(party, scope, { evaluationInputs, assertStillLive() {} }).sessionNonce;
  };
  issue(1, PUBLIC_PROFILE);
  const live = issue(2, FIXTURE_PROFILE);
  const open = () => createRefusedMessageLimit({ ...sellerStoreInternals(world.store), now: () => world.clock.time });
  let limit = open();
  const send = (n, code = '0'.repeat(64), status = 409) =>
    limit.enter({ connection: '127.0.0.1', jobId: jobOf(n), code }).answered(status);
  for (let i = 0; i < 20; i++) send(2);
  assert.throws(() => send(2), { code: 'refused_message_limit' });
  send(1);
  const { dataDirectory } = world;
  world.close();
  world = await custodyWorld(t, { dataDirectory });
  limit = open();
  send(1);
  assert.throws(() => send(2), { code: 'refused_message_limit' });
  send(2, live, 200);
  send(3, issue(3, PUBLIC_PROFILE));
  const rows = sellerStoreInternals(world.store).db.prepare('SELECT source FROM kit_refused_messages').all();
  assert.equal(rows.length, 20);
  assert.ok(rows.every(row => row.source === 'connection 127.0.0.1'));
});
