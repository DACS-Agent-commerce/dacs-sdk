import { saveTwoSidedChallenge } from './helpers/saved-two-sided-order.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { contextWireWorld, directed, T0 } from './helpers/context-wire-world.mjs';

// As in phase 0, a provider failure before any Vet write ends an ordinary order at once. A two-sided one keeps its place.
for (const [mode, code, expired, ends] of [
  ['directed', 'counterparty_vet_unavailable', true, false],
  ['directed', 'provider_failed', false, false],
  ['ordinary', 'counterparty_vet_unavailable', false, true],
  ['ordinary', 'counterparty_vet_unavailable', true, true],
  ['delegated', 'counterparty_vet_unavailable', false, true],
  ['delegated', 'counterparty_vet_unavailable', true, true],
  ['ordinary', 'provider_failed', false, true],
]) {
  test(`${mode} ${code} ${expired ? 'at expiry' : 'before expiry'} ${ends ? 'ends' : 'keeps'} the admission`, async t => {
    const w = await contextWireWorld(t), delegated = mode === 'delegated';
    const lifetimeMs = 20_000;
    const request = await w.startContext({ signOptions: { delegated }, delegation: w.delegationFor({ lifetimeMs }) });
    if (mode === 'directed') saveTwoSidedChallenge(w, request);
    const send = mode === 'directed' ? directed(w, () => {}) : w.post;
    w.behaviour.provider = () => {
      const end = delegated ? T0 + lifetimeMs : w.challengeOf(request.nonce).expiresAt;
      w.state.time = expired ? end : end - 1;
      throw Object.assign(new Error('provider stopped'), { code });
    };
    const answer = await send(request);
    await w.settleJob();
    assert.equal(answer.status, 503, answer.text);
    assert.deepEqual([w.counts.resolves, w.counts.vetWrites, w.completions.length], [1, 0, 0]);
    assert.deepEqual([w.rowOf().state, w.openHolds().length], ends ? ['aborted', 0] : ['running', 1]);
  });
}
