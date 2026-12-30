import test from 'node:test';
import assert from 'node:assert/strict';
import { agreementCreateWorld } from './helpers/agreement-create-world.mjs';

test('knowing the account never substitutes for the approval link on ordinary recheck', async t => {
  const w = agreementCreateWorld(t);
  const id = w.purchase();
  await w.submit(id);
  assert.equal((await w.reachGuard(id)).issued, true);
  const before = w.row(id), sent = w.sellerCalls;
  const refuse = () => assert.rejects(w.service.protocolRecheck({ accountId: w.accountId, operationId: id }), { code: 'not_found' });
  await refuse();
  w.reopen();
  await refuse();
  assert.deepEqual(w.row(id), before);
  assert.equal(w.sellerCalls, sent);
  await assert.rejects(w.submit(w.purchase()), { code: 'unresolved_payment' });
  assert.deepEqual([w.wallet.requests, w.node.broadcasts], [1, 1]);
});
