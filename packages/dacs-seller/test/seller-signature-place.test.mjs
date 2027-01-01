// signRetainedInPass and signInPass for a two-sided order while another pass holds the wallet's one place, over the real runCreate and effect
// boundary on a manual clock: they ask again after tp1_fence_timeout, sign once, and stop at the end of the authorization, at
// the end the caller sets, at the total limit and once the signer was called.
import test from 'node:test';
import assert from 'node:assert/strict';
import { signInPass, signRetainedInPass } from '../src/devnet-demo/wallet-signature-pass.mjs';
import { testEffectBoundary, testRunCreate } from './helpers/agent-signing.mjs';

const FENCE_WAIT_MS = 10_000;
const fenceTimeout = () => Object.assign(new Error('TEST'), { code: 'tp1_fence_timeout' });
const turns = async (count = 200) => { for (let turn = 0; turn < count; turn += 1) await new Promise((resolve) => setImmediate(resolve)); };

function manualClock() {
  let now = 0;
  const timers = new Set();
  return {
    now: () => now,
    after(ms, callback) { const timer = { at: now + ms, callback }; timers.add(timer); return () => timers.delete(timer); },
    advance(ms) { now += ms; for (const timer of [...timers].sort((a, b) => a.at - b.at)) if (timer.at <= now && timers.delete(timer)) timer.callback(); },
  };
}

// Both functions as `(op, signer) => Promise`, where `signer()` is the wallet's call.
const WAYS = {
  signRetainedInPass: (op, signer) => signRetainedInPass(op, signer),
  signInPass: (op, signer) => signInPass(op, signer, Buffer.from('TEST')),
};

// A world whose place is held by another pass until `release()`. `sign(authorization, signer)` starts the signature; `state` follows it.
async function heldPlace(t, way) {
  const clock = manualClock();
  t.mock.method(performance, 'now', clock.now);
  const { runCreate } = testRunCreate({ effectBoundary: testEffectBoundary({ clock }).effectBoundary });
  let release, taken;
  const held = new Promise((resolve) => { release = resolve; }), holding = new Promise((resolve) => { taken = resolve; });
  const write = runCreate({ operationId: 'TEST-own-write', lane: 'seller-wallet', operationClass: 'job-create', currentAuthorization: () => true }, () => { taken(); return held; });
  await holding;
  const state = { calls: 0, settled: false, value: undefined, error: undefined };
  const sign = (currentAuthorization, signer = async () => 'TEST-signature', waitEnd = undefined) => {
    const op = { runCreate, operationId: 'TEST-presentation', lane: 'job-TEST', operationClass: 'job-create', currentAuthorization, twoSided: true, waitEnd };
    return WAYS[way](op, () => { state.calls += 1; return signer(); })
      .then((value) => { state.value = value; }, (error) => { state.error = error; }).finally(() => { state.settled = true; });
  };
  return { clock, state, sign, write, release: () => { release(); return write; } };
}

for (const way of Object.keys(WAYS)) {
  test(`${way}: a place held for 12 s is asked for again and the wallet signs exactly once`, async (t) => {
    const w = await heldPlace(t, way), signing = w.sign(() => true);
    await turns();
    w.clock.advance(FENCE_WAIT_MS);
    await turns();
    assert.deepEqual({ settled: w.state.settled, calls: w.state.calls }, { settled: false, calls: 0 }, 'still waiting after the first refusal');
    w.clock.advance(2_000);
    await w.release();
    await signing;
    assert.equal(w.state.value, 'TEST-signature', String(w.state.error));
    w.clock.advance(20 * FENCE_WAIT_MS);
    await turns();
    assert.equal(w.state.calls, 1, 'signed once, also later');
  });

  test(`${way}: an authorization that ended during the wait signs nothing, before the next ask and after the place is free`, async (t) => {
    for (const freed of [false, true]) {
      await t.test(freed ? 'ended while the second ask waits' : 'ended before the first refusal', async (st) => {
        const w = await heldPlace(st, way);
        let open = true;
        const signing = w.sign(() => { if (!open) throw Object.assign(new Error('TEST ended'), { code: 'not-pending' }); return true; });
        await turns();
        if (!freed) open = false;
        w.clock.advance(FENCE_WAIT_MS);
        await turns();
        assert.equal(w.state.settled, !freed);
        open = false;
        await w.release();
        await signing;
        assert.deepEqual({ code: w.state.error?.code, calls: w.state.calls }, { code: 'not-pending', calls: 0 });
      });
    }
    await t.test('an answer that is not true keeps the refusal', async (st) => {
      const w = await heldPlace(st, way), signing = w.sign(() => false);
      await turns();
      w.clock.advance(FENCE_WAIT_MS);
      await signing;
      assert.deepEqual({ code: w.state.error?.code, calls: w.state.calls }, { code: 'tp1_fence_timeout', calls: 0 });
      await w.release();
    });
  });

  test(`${way}: once the signer was called its own tp1_fence_timeout is not asked again`, async (t) => {
    const w = await heldPlace(t, way);
    await w.release();
    const error = fenceTimeout();
    await w.sign(() => true, async () => { throw error; });
    assert.equal(w.state.error, error);
    assert.equal(w.state.calls, 1);
  });

  test(`${way}: the wait ends at the caller's end in the middle of an ask, and nothing is signed when the place comes free`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const w = await heldPlace(t, way), ended = Object.assign(new Error('TEST challenge ended'), { code: 'TEST_ended' });
    const signing = w.sign(() => true, undefined, { inMs: 14_000, error: () => ended });
    await turns();
    w.clock.advance(FENCE_WAIT_MS);
    t.mock.timers.tick(13_999);
    await turns();
    assert.equal(w.state.settled, false, 'still waiting just before the end');
    t.mock.timers.tick(1);
    await signing;
    assert.deepEqual({ error: w.state.error, calls: w.state.calls }, { error: ended, calls: 0 });
    await w.release();
    await turns();
    assert.equal(w.state.calls, 0, 'the ask left behind signs nothing');
  });

  test(`${way}: a signer already called is waited for beyond the caller's end`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const w = await heldPlace(t, way);
    await w.release();
    let answer, called;
    // A retained signature first reads and syncs its history on the disk, so the call itself is awaited, not a number of turns.
    const asked = new Promise((resolve) => { called = resolve; });
    const signing = w.sign(() => true, () => new Promise((resolve) => { answer = resolve; called(); }), { inMs: 1_000, error: () => new Error('TEST ended') });
    await Promise.race([asked, signing]);
    assert.equal(w.state.calls, 1);
    t.mock.timers.tick(1_000);
    await turns();
    assert.equal(w.state.settled, false);
    answer('TEST-signature');
    await signing;
    assert.equal(w.state.value, 'TEST-signature', String(w.state.error));
  });

  test(`${way}: a place that never comes free refuses tp1_fence_timeout at the total limit of 130 s with no signature`, async (t) => {
    const w = await heldPlace(t, way), signing = w.sign(() => true);
    for (let waited = FENCE_WAIT_MS; waited <= 130_000; waited += FENCE_WAIT_MS) {
      await turns();
      assert.equal(w.state.settled, false, `still waiting before ${waited} ms`);
      w.clock.advance(FENCE_WAIT_MS);
    }
    await signing;
    assert.deepEqual({ code: w.state.error?.code, calls: w.state.calls }, { code: 'tp1_fence_timeout', calls: 0 });
    await w.release();
    await turns();
    assert.equal(w.state.calls, 0, 'nothing is signed after the refusal');
  });
}
