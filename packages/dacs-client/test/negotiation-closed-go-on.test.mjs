// A restart pauses every talk, also one that both have signed. Go on then clears the pause for adoption and commitment only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createNegotiationGate } from '../src/dacs/negotiation-gate.mjs';
import { accepted } from './helpers/negotiation-agreement.mjs';
import { current, hash, jobId } from './helpers/negotiation-gate.mjs';

const denied = { ok: false, code: 'denied' };
const effects = s => [s.events.filter(event => event.startsWith('sign')).length, s.sent.length];

// Both signatures are saved and the talk is closed. The program then starts again.
async function restarted(change = () => {}) {
  const s = await accepted();
  await s.worker.run();
  assert.equal(await s.complete(), 'saved');
  await s.worker.status();
  assert.equal(s.facts.talk.closedAt, s.time);
  s.restart();
  await s.worker.status();
  assert.equal(s.facts.talk.paused, true);
  change(s.facts, s);
  s.allowed = () => createNegotiationGate(s.host).talkAllowed(jobId);
  return s;
}
const point = ({ talk }) => {
  talk.purchase = { operationId: talk.operationId, jobId, agreementHash: talk.plan.agreementHash };
};

test('Go on clears the pause of a closed talk, before and after its purchase pointer, and signs and sends nothing', async () => {
  for (const change of [undefined, point]) {
    const s = await restarted(change), before = structuredClone(s.facts), count = effects(s);
    assert.deepEqual(await s.allowed(), denied);
    assert.equal((await s.worker.goOn({ ...current(s), talk: current(s).talk - 1 })).ok, false, 'an older state');
    assert.equal(s.facts.talk.paused, true);
    assert.deepEqual(await s.go(), { ok: true, value: null });
    const { talk, lifecycle } = s.facts;
    assert.deepEqual(lifecycle, before.lifecycle);
    assert.deepEqual({ ...talk, revision: 0, lastClock: 0 }, { ...before.talk, paused: false, revision: 0, lastClock: 0 });
    assert.deepEqual(await s.allowed(), { ok: true, value: null });

    // A repeat has nothing to clear. The talk itself does not go on.
    assert.equal((await s.go()).ok, false);
    await s.worker.run();
    assert.equal(s.facts.talk.closedAt, before.talk.closedAt);
    assert.deepEqual(effects(s), count);

    // The next restart pauses it again.
    s.restart();
    await s.worker.status();
    assert.deepEqual(await s.allowed(), denied);
    assert.equal((await s.go()).ok, true);
    assert.deepEqual(await s.allowed(), { ok: true, value: null });
    assert.deepEqual(effects(s), count);
  }
});

test('Go on refuses a closed talk that is not one finished deal', async () => {
  for (const [label, change] of [
    ['own stop', f => { f.talk.buyerStopped = true; }],
    ['stop of the purchase', f => { f.stopped = true; }],
    ['failure', f => { f.lifecycle.failure = { class: 'aborted', reason: 'timeout', recordedAt: 1 }; }],
    ['ended', f => { f.talk.terminalCause = 'agreement'; }],
    ['channel failure', f => { f.talk.terminalCause = 'channel-failure'; }],
    ['no final Agreement', f => { delete f.lifecycle.agreement.finalized; }],
    ['closed after the end', f => { f.talk.closedAt = f.talk.end + 1; }],
    ['pointer without a closed talk', f => { point(f); delete f.talk.closedAt; }],
    ['pointer to another Agreement', f => { point(f); f.talk.purchase.agreementHash = hash('b'); }],
    ['pointer to another order', f => { point(f); f.talk.purchase.operationId = 'other'; }],
    ['a commitment', f => { f.payment = 'committed'; }],
  ]) {
    const s = await restarted(change), count = effects(s);
    assert.equal((await s.go()).ok, false, label);
    assert.equal(s.facts.talk.paused, true, label);
    assert.equal((await s.allowed()).ok, false, label);
    assert.deepEqual(effects(s), count, label);
  }
});
