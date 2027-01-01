import test from 'node:test';
import assert from 'node:assert/strict';
import { world } from './buyer-step-world.mjs';

for (const [title, tick, starts] of [
  ["one tick before the job's deadline start the next step", -1, 1],
  ["exactly at the job's deadline are kept and start nothing", 0, 0],
  ["one tick after the job's deadline are kept and start nothing", 1, 0],
]) {
  test('two passes ' + title, async t => {
    const w = await world(t);
    // The payment clock adds the real time that has elapsed. Hold it still so that one tick stays one tick.
    const elapsed = performance.now();
    t.mock.method(performance, 'now', () => elapsed);
    const rows = () => w.db.prepare('SELECT key, value FROM directed_vet_rows ORDER BY key').all();
    const before = rows(), protocol = w.get().state.protocol;
    assert.ok(before.length > 1);
    w.at = Date.parse(w.get().expiresAt) + tick;
    let started = 0;
    const step = w.step(() => { started++; });
    if (starts) await step; else await assert.rejects(step, { code: 'purchase_deadline_passed' });
    assert.equal(started, starts);
    assert.deepEqual(rows(), before);
    assert.deepEqual(w.get().state.protocol, protocol);
    assert.equal(w.get().status, 'agreement_pending');
    assert.deepEqual([w.signatures, w.claims, w.writes], [0, 0, 0]);
  });
}
