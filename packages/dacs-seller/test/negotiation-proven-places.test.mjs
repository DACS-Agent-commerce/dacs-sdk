// The seller's places with its real store and its real place reader. Only the payment readers are answered by the test.
import assert from 'node:assert/strict';
import test from 'node:test';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { talkReport } from '../src/cli/talk-approvals.mjs';
import { addressForClaim } from '../src/dacs/demos-claims.mjs';
import { createTalkPlacePorts } from '../src/dacs/negotiation/place-ports.mjs';
import { createTalkStore } from '../src/dacs/negotiation/store.mjs';
import { B, minute, ok, request, start, world } from './helpers/negotiation-places.mjs';

const conflict = { code: 'order_conflict', proofs: [{ sequence: 2 }, { sequence: 1, messageHash: 'ab'.repeat(32) }] };

async function places(t) {
  const paid = { payment: false }, held = {}, none = { state: 'none' };
  const w = await world(t, { maxOpenTalks: 1, maxOpenPerBuyer: 1, inspect: row => held.ports.inspect(row) });
  const { lifecycle } = await createTalkStore({ dataDirectory: w.dataDirectory }), { seller } = request(1);
  held.ports = createTalkPlacePorts({ account: addressForClaim(seller).slice(2), seller, now: () => w.time, lifecycle, readSession: () => null, admissionRecord: () => null,
    records: { retainsCommitmentWork: () => false, retainsPaymentWork: () => paid.payment, holdsRecordedPayment: () => false, inspectWireOperation: ({ path }) => (path === DACS_SELLER_HTTP_PATHS.entry && paid.entry) || none } });
  return Object.assign(w, { paid });
}

async function checkOpen(w, expected) {
  const report = await talkReport(w.dataDirectory, w.time, { negotiation: {} });
  assert.equal(report.state, 'ok');
  assert.equal(report.held, 0);
  assert.equal(report.open, expected);
}

test('status follows the reservation review when only the payment evidence changes', async t => {
  const w = await places(t), a = request(1);
  await w.begin(a);
  await w.save(a, { terminalCause: 'channel-failure', contradictions: [conflict] });
  const saved = await w.row(a);
  await checkOpen(w, 1);
  for (const payment of [false, true, false]) {
    w.paid.payment = payment;
    const used = payment ? 1 : 0;
    assert.deepEqual(await w.places.sweep(), ok({ used, limit: 1 }));
    await w.restart();
    await checkOpen(w, used);
    assert.deepEqual(await w.row(a), saved);
  }
  // An older review cannot release a newer revision.
  await w.save(a, { stopped: true });
  await checkOpen(w, 1);
});

test('a saved end without its proof keeps the place, and the proof frees both places once', async t => {
  const w = await places(t), a = request(1), b = request(2);
  await w.begin(a);
  w.time = start + 15 * minute;
  await w.save(a, { terminalCause: 'channel-failure', stopped: true });
  for (let round = 0; round < 2; round++) {
    assert.deepEqual(await w.sweep(), [1, 1]);
    await checkOpen(w, 1);
    assert.deepEqual(await w.places.reserve(b), { ok: false, code: 'busy' });
    assert.equal(w.closure(a), undefined);
    await w.restart();
  }
  await w.save(a, { contradictions: [conflict] });
  // A payment that may still land holds the place, whatever end is proved.
  w.paid.payment = true;
  assert.deepEqual(await w.places.reserve(b), { ok: false, code: 'busy' });
  w.paid.payment = false;
  assert.deepEqual(await w.sweep(), [0, 0]);
  assert.equal(w.closure(a), 'negotiate-failed');
  const { revision } = await w.row(a);
  await w.restart();
  assert.equal(await w.places.reserveTalk(b), true);
  assert.deepEqual(await w.places.sweep(), ok({ used: 1, limit: 1 }));
  assert.deepEqual(w.events.filter(name => name === 'cleanup').length, 2, 'one cleanup in each run');
  // The ended job stays ended and takes no second place.
  assert.equal(await w.places.reserveTalk(a), false);
  assert.equal((await w.places.reserve(a)).value.terminalCause, 'channel-failure');
  assert.equal((await w.row(a)).revision, revision);
});

for (const terminalCause of [undefined, 'timeout']) {
  test(`an entry cut off before any signature, with ${terminalCause ?? 'no'} end saved, gives its place back once after B + 21 min`, async t => {
    const w = await places(t), a = request(1), b = request(2);
    await w.begin(a);
    w.paid.entry = { state: 'pending', attempt: 0, leaseUntil: start + 5 * minute };
    if (terminalCause) await w.save(a, { terminalCause });
    for (const time of [start + 15 * minute, B + 1, B + 21 * minute]) {
      w.time = time;
      assert.deepEqual(await w.sweep(), [1, 1], String(time - B));
      await checkOpen(w, 1);
      assert.equal(w.closure(a), undefined);
      await w.restart();
    }
    w.time = B + 21 * minute + 1;
    assert.deepEqual(await w.sweep(), [0, 0]);
    await checkOpen(w, 0);
    const { revision, ...row } = await w.row(a);
    assert.equal(row.terminalCause, terminalCause ?? 'late');
    assert.equal(w.closure(a), 'negotiate-failed');
    await w.restart();
    assert.deepEqual(await w.places.sweep(), ok({ used: 0, limit: 1 }));
    assert.equal((await w.row(a)).revision, revision, 'the end is saved once');
    assert.equal(await w.places.reserveTalk(a), false);
    assert.equal((await w.places.reserve(b)).code, 'late', 'the fixture gives each talk the same last time');
  });
}
