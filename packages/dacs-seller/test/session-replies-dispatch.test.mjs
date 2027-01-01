import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';

// The private build can serve replies. Only a job with its own two-sided profile gets through.
await import('../../../test/wire/privateProfile.mjs');
const { canonicalize } = await import('@kynesyslabs/dacs');
const { DACS_SELLER_SESSION_PATHS } = await import('@kynesyslabs/dacs/wire');
const { FIXTURE_PROFILE, ORDINARY_PROFILE } = await import('./helpers/wire-authority-fixture.mjs');
const { testEffectBoundary } = await import('./helpers/agent-signing.mjs');
const { jobOf, PIN } = await import('./helpers/delegated-custody-fixture.mjs');
const { seller, sessionAnswerWorld } = await import('./helpers/session-answer-world.mjs');
const { createWireContext } = await import('../src/dacs/seller-wire-requests.mjs');
const { createSellerHttpHandler } = await import('../src/dacs/seller-http.mjs');

test('HTTP dispatch withholds the replies handler from ordinary orders in a mixed store', async t => {
  const calls = [];
  const path = DACS_SELLER_SESSION_PATHS.replies;
  const sessionRoutes = { handlers: { [path]: async ({ body }) => {
    calls.push(body.jobId);
    return { status: 200, bodyBytes: Buffer.from('{}'), proofHeader: 'test' };
  } } };
  let w = await sessionAnswerWorld(t);
  const mark = (n, value) => w.custody.internals.db.prepare('INSERT OR REPLACE INTO kit_purchase_profiles VALUES (?, ?, ?)')
    .run(jobOf(n), canonicalize(value), w.clock.time);
  mark(1, ORDINARY_PROFILE);
  mark(2, FIXTURE_PROFILE);
  for (const restart of [false, true]) {
    if (restart) w = await w.restart();
    const unused = () => assert.fail('dispatch must not open a command');
    const agent = { claim: seller.claim, listingPin: PIN, transportAgreementOf: unused, continuationEvidenceOf: unused,
      retainsPaymentWork: unused, assertSettlementCredit: unused };
    const wire = createWireContext({ agent, binding: w.binding, tp1Network: { connection: unused },
      effectBoundary: testEffectBoundary({ binding: w.binding }).effectBoundary,
      signer: { claim: seller.claim, sign: unused, readOnlyAnswerSigner: unused }, store: w.store, journal: {}, ready: unused,
      readCommitmentReceipt: unused, stopped: w.wire.stopped, now: () => w.clock.time, requireDelegation: true });
    const server = createServer(createSellerHttpHandler(agent, { wire, sessionRoutes }));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const post = async (n, status) => {
      const result = await fetch('http://127.0.0.1:' + server.address().port + path, { method: 'POST',
        headers: { 'content-type': 'application/json' }, body: canonicalize({ jobId: jobOf(n), requestId: 'test-reply-1' }) });
      const json = await result.json();
      assert.equal(result.status, status);
      if (status !== 200) assert.equal(result.headers.get('x-dacs-session-answer'), null);
      if (status === 404) assert.equal(json.error, 'not_found');
    };
    try {
      await post(1, 404);
      await post(2, 200);
      await post(1, 404);
      mark(2, { ...FIXTURE_PROFILE, modules: [] });
      await post(2, 503);
      await post(3, 404);
      mark(2, FIXTURE_PROFILE);
      await post(2, 200);
    } finally { await new Promise(resolve => server.close(resolve)); }
  }
  assert.deepEqual(calls, Array(4).fill(jobOf(2)));
});
