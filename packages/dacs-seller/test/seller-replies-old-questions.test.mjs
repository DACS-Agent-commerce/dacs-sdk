import test from 'node:test';
import assert from 'node:assert/strict';
import { sha256Hex } from '@kynesyslabs/dacs';
// Load the restart reader before linking any seller modules.
await import('./helpers/order-revisions.mjs');
const { bytes, conflict, next } = await import('./helpers/seller-replies-store.mjs');
const { savedReplies } = await import('./helpers/saved-replies.mjs');

test('legacy replay requires the exact old question or answered wrapper, including every kind-specific field', async t => {
  let w = await savedReplies(t);
  const control = new AbortController();
  const stopped = assert.rejects(w.ask(control.signal), /buyer answer unavailable/);
  await w.send();
  control.abort();
  await stopped;
  const { binding, ...stripped } = JSON.parse(w.rows()[0].body);
  assert.equal(typeof binding, 'string');
  const { idempotencyKey, ...parties } = w.challenge, reply = next(w.request);
  const wrap = question => ({ question, answer: reply.answer, hash: sha256Hex(bytes(reply)), taken: false });
  for (const restart of [false, true]) {
    if (restart) {
      const previous = w.restart();
      w.close();
      w = await savedReplies(t, previous);
    }
    const replace = body => w.db.prepare('UPDATE seller_replies SET body = ? WHERE jobId = ?').run(bytes(body).toString(), parties.jobId);
    for (const kind of ['challenge', 'identity', 'record']) {
      // A valid capability spends this job's twenty refusals per minute,
      // including after restart. Each kind has at most twenty refusals.
      w.clock.time += 60_000;
      const send = request => w.send(request);
      const base = { kind, ...parties };
      const valid = kind === 'challenge' ? { ...base, idempotencyKey } : { ...base, identityBundle: {}, requirement: {} };
      const bad = kind === 'challenge' ? [base] : [{ ...base, requirement: {} }, { ...base, identityBundle: {} },
        { ...base, identityBundle: null, requirement: {} }];
      for (const damaged of [stripped, { ...wrap(valid), expiresAt: stripped.expiresAt }, { question: valid }, ...bad.flatMap(q => [q, wrap(q)])]) {
        replace(damaged);
        const before = w.rows(), signatures = w.roles.counts.readOnly;
        await assert.rejects(send(), conflict);
        await assert.rejects(send(), conflict);
        assert.equal(w.roles.counts.readOnly, signatures);
        assert.deepEqual(w.rows(), before);
      }
      for (const old of [valid, wrap(valid)]) {
        replace(old);
        const before = w.rows();
        assert.deepEqual((await send()).bodyBytes, bytes(valid));
        await assert.rejects(send(reply), conflict);
        assert.deepEqual(w.rows(), before);
      }
    }
  }
  await w.nextPurchase();
});
