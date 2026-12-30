import test from 'node:test';
import assert from 'node:assert/strict';
import { buildNegotiationMessage } from '@kynesyslabs/dacs/negotiate';
import { createBuyerSigningGate } from '../src/dacs/negotiation-limits.mjs';
import { buyer, seller, fixture, limits, now, signature } from './helpers/negotiation-limits.mjs';

const unit = 1_000_000_000;
const decimal = n => (n / unit).toFixed(9).replace(/0+$/, '').replace(/\.$/, '');
const signed = { ok: true, signature };

// Repeated prices can lead to identical snapshots within a group.
async function stopAt(seen, branch, saved = branch.view.saved) {
  const snapshot = JSON.stringify({ ...branch.view, saved });
  if (seen.has(snapshot)) return;
  seen.add(snapshot);
  const fork = fixture();
  Object.assign(fork.talk, branch.talk);
  Object.assign(fork.view, branch.view, { talk: fork.talk, saved, stopped: true });
  const stop = fork.draft('abort', 'unspecified');
  const result = await fork.gate().mayBuyerSign(stop);
  // A proposal outside the public band makes the session checkpoint invalid.
  const outsideBand = Number(fork.talk.session.standingProposal?.price.amount) > 11;
  if (outsideBand || (saved.agreement && saved.agreement.state !== 'ready')) {
    assert.equal(result.ok, false);
    assert.deepEqual(fork.events, []);
  } else {
    assert.deepEqual(result, signed);
    assert.deepEqual(fork.events, [[...buildNegotiationMessage(stop).signedBytes]]);
  }
}

async function signWithStops(seen, branch, gate, input, expected) {
  await stopAt(seen, branch);
  const steps = [];
  const replace = branch.store.replace;
  branch.store.replace = (before, after) => {
    if (!replace(before, after)) return false;
    steps.push(after);
    return true;
  };
  const result = await gate.mayBuyerSign(input);
  assert.equal(steps.length, expected ? 2 : 0);
  for (const step of steps) await stopAt(seen, branch, step);
  return result;
}

// For 20,000 courses set DACS_SLOW_BOUNDARY to 1 and run
// node --test packages/dacs-client/test/negotiation-limits-courses.test.mjs
test('seeded courses check stops at each step and sign only the accepted price within the saved ceiling and only once', async t => {
  const long = process.env.DACS_SLOW_BOUNDARY === '1';
  const kinds = Array(16).fill(0);
  let sellerAccepts = 0;
  let seed = 0x62a19;
  function random(max) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 4294967296) * max);
  }

  let count = 0;
  let agreements = 0;
  for (let group = 0; group < (long ? 100 : 8); group++) {
    const seen = new Set();
    const top = 8 * unit + random(5 * unit);
    const ceiling = Math.min(top, 11 * unit);
    let branch = fixture();
    const gate = createBuyerSigningGate({
      buyer, nowMs: () => now, sign: bytes => branch.host.sign(bytes),
      store: { read: () => branch.store.read(), replace: (...args) => branch.store.replace(...args) },
    });
    branch.view.fundsCheckedFor = decimal(top);
    assert.deepEqual(await gate.approve({ ...limits, topPrice: decimal(top) }), { ok: true });
    const opening = branch.view.saved;

    // The courses in this group share the steps through the opening offer.
    await stopAt(seen, branch);
    const offer = branch.draft('offer', '8');
    assert.deepEqual(await signWithStops(seen, branch, gate, offer, true), signed);
    branch.talk.outbox.push({ state: 'pending' });
    branch.view.unclearMessage = true;
    await stopAt(seen, branch);
    branch = fixture();
    branch.view.saved = opening;
    branch.receive('offer', '8', buyer);
    await stopAt(seen, branch);

    // Fork the same confirmed opening into independent local stores.
    for (let i = 0; i < 200; i++) {
      branch = fixture();
      branch.view.saved = structuredClone(opening);
      const kind = random(16);
      kinds[kind]++;
      const units = [ceiling, ceiling + 1, 7 * unit + random(4 * unit), top][random(4)];
      const amount = decimal(units);
      const allowed = units >= 7 * unit && units <= ceiling;
      let input, expected, bytes;
      if (kind < 12) {
        branch.counter(amount);
        await stopAt(seen, branch);
        const exact = kind < 6;
        input = branch.draft('accept', exact ? 2 : 1);
        expected = exact && allowed;
        if (expected) bytes = [...buildNegotiationMessage(input).signedBytes];
      } else {
        const sellerAccepted = kind === 15 && i % 4 === 0;
        if (sellerAccepted) {
          sellerAccepts++;
          branch.receive('offer', '8', buyer);
          branch.receive('accept', '8', seller);
        } else branch.accepted(amount);
        await stopAt(seen, branch);
        const approval = await gate.prepareAgreement();
        assert.equal(approval.ok, sellerAccepted || allowed);
        if (!approval.ok) {
          assert.equal(branch.events.length, 0);
          continue;
        }
        const plan = branch.plan();
        assert.equal(plan.draft.terms.price.amount, sellerAccepted ? '8' : amount);
        bytes = plan.signedBytes;
        input = Uint8Array.from(bytes);
        expected = kind === 12 || sellerAccepted;
        if (!expected) input[input.length - 1] ^= 1;
        if (expected) agreements++;
      }
      const result = await signWithStops(seen, branch, gate, input, expected);
      assert.equal(result.ok, expected, String(group * 200 + i));
      if (expected) {
        assert.deepEqual(await gate.mayBuyerSign(input), signed);
        count++;
      }
      assert.deepEqual(branch.events, expected ? [bytes] : []);
    }
  }
  const total = kinds.reduce((sum, n) => sum + n, 0);
  t.diagnostic(`${total} courses, kinds 0–15 [${kinds.join(', ')}], seller accepts ${sellerAccepts}`);
  assert.equal(total, long ? 20_000 : 1_600);
  assert.ok(kinds.every(n => n >= 20) && sellerAccepts >= 20);
  assert.equal(count, long ? 5534 : 445);
  assert.equal(agreements, long ? 1011 : 78);
});
