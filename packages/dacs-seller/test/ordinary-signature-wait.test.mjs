// While another pass holds the wallet's one place, an ordinary signature is refused after 10 s, as in Phase 0. Only a signature for a
// two-sided order is asked for again. Over the real runCreate and effect boundary on a manual clock.
import test from 'node:test';
import assert from 'node:assert/strict';
import { signInPass, signRetainedInPass } from '../src/devnet-demo/wallet-signature-pass.mjs';
import { testEffectBoundary, testRunCreate } from './helpers/agent-signing.mjs';
import { JOB, seller } from './helpers/protocol-fixture.mjs';
import { productionFixture } from './helpers/vet-production-fixture.mjs';

const FENCE_WAIT_MS = 10_000;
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

// A runCreate whose place another pass holds until `release()`.
async function heldPlace(t) {
  const clock = manualClock();
  t.mock.method(performance, 'now', clock.now);
  const { runCreate } = testRunCreate({ effectBoundary: testEffectBoundary({ clock }).effectBoundary });
  let release, taken;
  const held = new Promise((resolve) => { release = resolve; }), holding = new Promise((resolve) => { taken = resolve; });
  const write = runCreate({ operationId: 'TEST-own-write', lane: 'seller-wallet', operationClass: 'job-create', currentAuthorization: () => true }, () => { taken(); return held; });
  await holding;
  return { clock, runCreate, release: () => { release(); return write; } };
}

const follow = (work) => {
  const state = { settled: false, code: undefined };
  state.done = work.then(() => {}, (error) => { state.code = error?.code; }).finally(() => { state.settled = true; });
  return state;
};

for (const [way, sign] of [
  ['signRetainedInPass', (op, signer) => signRetainedInPass(op, signer)],
  ['signInPass', (op, signer) => signInPass(op, signer, Buffer.from('TEST'))],
]) {
  test(`${way}: an ordinary signature is refused after 10 s and is not asked for again`, async (t) => {
    const place = await heldPlace(t);
    let calls = 0;
    const state = follow(sign({ runCreate: place.runCreate, operationId: 'TEST-listing', lane: 'TEST-listing', operationClass: 'job-create', currentAuthorization: () => true },
      async () => { calls += 1; return 'TEST-signature'; }));
    await turns();
    place.clock.advance(FENCE_WAIT_MS - 1);
    await turns();
    assert.equal(state.settled, false, 'still waiting just before 10 s');
    place.clock.advance(1);
    await turns();
    assert.deepEqual({ settled: state.settled, code: state.code }, { settled: true, code: 'tp1_fence_timeout' });
    await place.release();
    await turns();
    assert.equal(calls, 0, 'nothing is signed when the place comes free');
  });
}

for (const directed of [false, true]) {
  test(`the seller presentation of ${directed ? 'a two-sided order keeps waiting' : 'an ordinary order is refused'} after 10 s`, async (t) => {
    const f = productionFixture();
    t.after(() => f.base.close());
    const place = await heldPlace(t);
    f.config.runCreate = place.runCreate;
    const provider = await f.provider(), incarnation = 'TEST-incarnation';
    const job = { jobId: JOB, binding: { buyerIdentityBundle: f.input().buyerIdentityBundle, ...(directed ? { directed: true } : {}) }, incarnation, open: () => true, writeStarted: false };
    await provider.state.update(JOB, () => ({ binding: job.binding, writeStarted: false, lifecycle: { incarnation, epoch: 0, state: 'open', times: [] } }));
    const state = follow(provider.sellerSession(job));
    await turns(1000);
    assert.equal((await provider.state.read(JOB)).presentation?.signing?.state, 'pending', 'the signature was asked for');
    place.clock.advance(FENCE_WAIT_MS);
    await turns(1000);
    assert.deepEqual({ settled: state.settled, code: state.code, signs: f.controls.signs },
      directed ? { settled: false, code: undefined, signs: 0 } : { settled: true, code: 'tp1_fence_timeout', signs: 0 });
    await place.release();
    await state.done;
    assert.equal(f.controls.signs, directed ? 1 : 0);
    const { signing, bundle } = (await provider.state.read(JOB)).presentation;
    assert.equal(signing.state, directed ? 'complete' : 'prepared', 'an unsigned reservation is given back');
    assert.equal(bundle.presentedBy, seller.claim);
  });
}
