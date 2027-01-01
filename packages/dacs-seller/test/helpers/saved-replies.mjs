import assert from 'node:assert/strict';
import { bytes, openReplies } from './seller-replies-store.mjs';
import { FIXTURE_PROFILE } from './wire-authority-fixture.mjs';

export const unavailable = { status: 503, code: 'seller_session_answer_unavailable' };

export async function savedReplies(t, previous) {
  const w = await openReplies(t, previous);
  w.wire.policyDigest = null;
  const keep = ({ jobId }) => w.db.prepare('INSERT INTO kit_purchase_profiles VALUES (?, ?, ?)')
    .run(jobId, bytes(FIXTURE_PROFILE).toString(), w.clock.time);
  if (!previous) keep(w.request);
  const nextPurchase = async () => {
    const next = await w.makeRequest(2);
    keep(next);
    const input = { ...w.challenge, jobId: next.jobId };
    const asking = w.ask(undefined, input);
    const ended = assert.rejects(asking, /buyer answer unavailable/);
    assert.deepEqual((await w.send(next)).bodyBytes, bytes({ kind: 'challenge', ...input }));
    w.control.abort();
    await ended;
  };
  return { ...w, keep, nextPurchase };
}
