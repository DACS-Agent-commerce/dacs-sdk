import test from 'node:test';
import assert from 'node:assert/strict';
import { bytes, conflict, next, restartQuestion } from './helpers/seller-replies-store.mjs';

for (const separate of [false, true]) {
  test('18. Only a matching answer reaches both waiters after ' + (separate ? 'a process handoff' : 'restart'), async t => {
    const w = await restartQuestion(t, separate);
    const foreign = await w.makeRequest(2), reply = next(w.request);
    const saved = w.rows(), signatures = w.roles.counts.readOnly;
    const count = () => w.db.prepare('SELECT count(*) AS n FROM kit_refused_messages').get().n;
    const prior = count();
    assert.equal(prior, 1);
    const controller = new AbortController();
    const left = w.ask(controller.signal);
    const first = w.ask();
    controller.abort();
    await assert.rejects(left, /buyer answer unavailable/);
    const second = w.ask();
    await assert.rejects(w.ask(undefined, { ...w.challenge, idempotencyKey: 'other' }), { status: 503 });
    await assert.rejects(w.send({ ...reply, capability: foreign.capability, delegation: foreign.delegation }), conflict);
    const wrong = { ...reply, answer: { ...reply.answer, to: foreign.requestId } };
    for (let i = 0; i < 128; i++) {
      await assert.rejects(w.send(wrong, undefined, 'other'), i < 20 ? conflict : { code: 'refused_message_limit' });
    }
    assert.equal(count() - prior, 21);
    assert.deepEqual(w.rows(), saved);
    assert.equal(w.roles.counts.readOnly, signatures);

    const waiting = w.send(reply);
    const [a, b] = await Promise.all([first, second]);
    assert.deepEqual(a, reply.answer.body);
    assert.deepEqual(b, a);
    assert.notEqual(a, b);
    const taken = w.rows();
    assert.equal(JSON.parse(taken[0].body).taken, true);
    await assert.rejects(w.send(reply), conflict);
    await assert.rejects(w.send(next(w.request, { issued: 'other' })), conflict);
    assert.deepEqual(w.rows(), taken);
    const again = w.ask();
    assert.deepEqual((await waiting).bodyBytes, bytes({ kind: 'challenge', ...w.challenge }));
    w.control.abort();
    await assert.rejects(again, /buyer answer unavailable/);
  });
}
