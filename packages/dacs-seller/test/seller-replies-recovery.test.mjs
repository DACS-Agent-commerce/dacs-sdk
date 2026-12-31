import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize } from '@kynesyslabs/dacs';
import { FIXTURE_PROFILE } from './helpers/wire-authority-fixture.mjs';
import { bytes, conflict, next, openReplies, restartQuestion } from './helpers/seller-replies-store.mjs';

const late = { status: 408, code: 'seller_session_answer_expired' };

for (const separate of [false, true]) {
  const mode = separate ? 'two processes' : 'one process';
  test('19. A timely answer survives disconnect and restart and is taken only under the same rules, ' + mode, async t => {
    const w = await restartQuestion(t, separate, true);
    const saved = w.rows(), reply = next(w.request);
    w.clock.time += 2; // The first submission was in time. Recovery is later.
    w.wire.binding = { ...w.binding, profile: { ...w.binding.profile, revision: 'other' } };
    await assert.rejects(w.send(reply), conflict);
    await assert.rejects(w.ask(), /buyer answer unavailable/);
    w.wire.binding = w.binding;
    assert.deepEqual(w.rows(), saved);
    assert.deepEqual((await w.send()).bodyBytes, bytes({ kind: 'challenge', ...w.challenge }));
    const signatures = w.roles.counts.readOnly;
    for (let i = 0; i < 80; i++) {
      const wrong = next(w.request, { issued: String(i) });
      await assert.rejects(w.send(wrong, undefined, 'other'), i < 20 ? conflict : { code: 'refused_message_limit' });
    }
    assert.equal(w.roles.counts.readOnly, signatures);
    assert.deepEqual(w.rows(), saved);
    w.db.exec('CREATE TRIGGER no_take BEFORE UPDATE ON seller_replies BEGIN SELECT RAISE(IGNORE); END');
    await assert.rejects(w.ask(), /buyer answer unavailable/);
    assert.deepEqual(w.rows(), saved);
    w.db.exec('DROP TRIGGER no_take');
    assert.deepEqual(await w.ask(), reply.answer.body);
    assert.equal(JSON.parse(w.rows()[0].body).taken, true);
    w.close();

    const after = await openReplies(t, w.restart());
    const first = after.ask(), second = after.ask();
    const repeated = await after.send(reply);
    assert.deepEqual(repeated.bodyBytes, bytes({ kind: 'challenge', ...w.challenge }));
    const fresh = next(reply, { issued: 'fresh' });
    const sending = after.send(fresh);
    assert.deepEqual(await Promise.all([first, second]), [fresh.answer.body, fresh.answer.body]);
    const taken = after.rows();
    await assert.rejects(after.send(fresh), conflict);
    await assert.rejects(after.send(next(reply)), conflict);
    assert.deepEqual(after.rows(), taken);
    const following = { ...after.challenge, idempotencyKey: 'next' };
    const pending = after.ask(undefined, following);
    assert.deepEqual((await sending).bodyBytes, bytes({ kind: 'challenge', ...following }));
    after.control.abort();
    await assert.rejects(pending, /buyer answer unavailable/);
  });

  test('19. Restart and an exact replay cannot extend the deadline, ' + mode, async t => {
    const w = await restartQuestion(t, separate);
    const saved = w.rows();
    w.clock.time += 9999;
    assert.deepEqual((await w.send()).bodyBytes, bytes({ kind: 'challenge', ...w.challenge }));
    const signatures = w.roles.counts.readOnly;
    w.clock.time++;
    await assert.rejects(w.send(next(w.request)), late);
    w.clock.time++;
    await assert.rejects(w.send(next(w.request)), late);
    assert.deepEqual(w.rows(), saved);
    assert.equal(w.roles.counts.readOnly, signatures);
  });
}

for (const twoSided of [true, false]) {
  test('19. A late answer is never used; ' + (twoSided ? 'a two-sided purchase fetches the question that is open now' : 'an ordinary purchase stays refused'), async t => {
    const w = await openReplies(t), first = new AbortController(), reply = next(w.request, { issued: 'late' });
    const fresh = { ...w.challenge, idempotencyKey: 'fresh' };
    if (twoSided) w.db.prepare('INSERT INTO kit_purchase_profiles VALUES (?, ?, ?)').run(w.request.jobId, canonicalize(FIXTURE_PROFILE), w.clock.time);
    const unanswered = w.ask(first.signal);
    assert.deepEqual((await w.send()).bodyBytes, bytes({ kind: 'challenge', ...w.challenge }));
    first.abort();
    await assert.rejects(unanswered, /buyer answer unavailable/);
    w.clock.time += 10_001;
    const saved = w.rows();
    await assert.rejects(w.send(reply), late); // No question is open.
    const asked = w.ask(undefined, fresh);
    if (!twoSided) {
      await assert.rejects(w.send(reply), late);
      assert.deepEqual(w.rows(), saved);
      w.control.abort();
      return assert.rejects(asked, /buyer answer unavailable/);
    }
    assert.deepEqual((await w.send(reply)).bodyBytes, bytes({ kind: 'challenge', ...fresh }));
    assert.equal(w.rows()[0].requestId, reply.requestId);
    assert.equal(JSON.stringify(w.rows()).includes('late'), false);
    const following = next(reply, { issued: 'fresh' }), control = new AbortController(), polling = w.send(following, control.signal);
    assert.deepEqual(await asked, following.answer.body);
    control.abort();
    await assert.rejects(polling, { code: 'seller_session_answer_unavailable' });
  });
}
