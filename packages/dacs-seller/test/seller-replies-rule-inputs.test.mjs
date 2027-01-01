import test from 'node:test';
import assert from 'node:assert/strict';
// Load the restart reader before linking any seller modules.
await import('./helpers/order-revisions.mjs');
const { createSellerReplies } = await import('../src/dacs/seller-replies.mjs');
const { ENDPOINT } = await import('./helpers/session-answer-world.mjs');
const { bytes, conflict } = await import('./helpers/seller-replies-store.mjs');
const { savedReplies, unavailable } = await import('./helpers/saved-replies.mjs');

// Change only what the replies reader sees, leaving the real capability and session checks in place.
function route(w, { wire, begin, session }) {
  const real = w.custody.internals;
  const db = { prepare(sql) {
    const statement = real.db.prepare(sql);
    return begin && sql.includes('FROM seller_delegated_answers')
      ? { get: (...args) => ({ ...statement.get(...args), ...begin }) } : statement;
  } };
  const readSession = session === null ? undefined : job => ({ ...real.readSession(job), ...session });
  return createSellerReplies({
    internals: { ...real, db, readSession }, capabilityStore: w.capabilities, hostLease: w.lease, wire: { ...w.wire, ...wire },
    publicEndpoint: ENDPOINT, now: () => w.clock.time, messageLimit: { enter: () => ({ answered() {} }) },
  });
}

test('saved two-sided first question needs typed digests and complete rule inputs before storage or signing', async t => {
  let w = await savedReplies(t);
  for (const restart of [false, true]) {
    if (restart) {
      const previous = w.restart();
      w.close();
      w = await savedReplies(t, previous);
    }
    const before = w.roles.counts.readOnly;
    for (const variant of [
      { wire: { policyDigest: ['a'.repeat(64)] } }, { wire: { policyDigest: undefined } },
      { wire: { binding: {} } }, { wire: { tuple: undefined } }, { wire: { tuple: () => undefined } }, { session: null },
      { begin: { bodyHash: 'unknown' } }, { begin: { scopeHash: 'unknown' } }, { begin: { bodyHash: null } },
      { session: { generation: null } }, { session: { generation: undefined } }, { session: { expiresAt: undefined } },
    ]) {
      const { handler, counterparty } = route(w, variant);
      const control = new AbortController();
      const asking = counterparty.issueChallenge(w.challenge, { signal: control.signal });
      const ended = assert.rejects(asking, /buyer answer unavailable/);
      try {
        const send = () => handler({ body: w.request, rawBody: bytes(w.request), signal: control.signal });
        const error = variant.wire || variant.session === null ? unavailable : conflict;
        await assert.rejects(send(), error);
        await assert.rejects(send(), error);
      } finally { control.abort(); await ended; }
      assert.deepEqual(w.rows(), []);
      assert.equal(w.roles.counts.readOnly, before);
    }
  }
  await w.nextPurchase();
});
