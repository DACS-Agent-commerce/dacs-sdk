import test from 'node:test';
import assert from 'node:assert/strict';
import { DACS_SELLER_HTTP_HEADER, DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { beginCompletedPurchase, completedWorld, prepareCompletedPurchase, reachSellerHost, sellerRequestsOf, sellerRoutesOf } from './client-purchase.mjs';

test('new purchase text is bounded before a buyer starts and before the seller checks a context command', async t => {
  const { world, node, fixture } = await completedWorld(t);
  const limit = 'canonical.combining_mark_limit', marks = n => '\u0315'.repeat(n);
  const requests = sellerRequestsOf(world), before = requests.length;
  await assert.rejects(prepareCompletedPurchase(world, marks(31)), { code: limit });
  assert.equal(requests.length, before);
  await beginCompletedPurchase(world, { idempotencyKey: marks(30) });
  const context = requests[sellerRoutesOf(requests).indexOf(DACS_SELLER_HTTP_PATHS.context)];
  assert.ok(context, 'the buyer reached the context command');
  const reach = reachSellerHost({ node, fixture });

  // Keep the original body hash. Both edits invalidate it. Only the longer run
  // must be refused at HTTP text admission, before the command is verified.
  const ask = async count => {
    const command = JSON.parse(context.init.body);
    command.body.payload.note = marks(count);
    const response = await reach(context.url, { ...context.init, body: JSON.stringify(command) });
    return { status: response.status, signed: response.headers.has(DACS_SELLER_HTTP_HEADER), error: (await response.json()).error };
  };
  assert.deepEqual(await ask(31), { status: 400, signed: false, error: limit });
  const boundary = await ask(30);
  assert.ok(boundary.status >= 400, 'the changed command is still invalid');
  assert.notEqual(boundary.error, limit);
  assert.equal(node.broadcasts.length, 0);
  assert.equal(world.approver.seen.length, 0);
});
