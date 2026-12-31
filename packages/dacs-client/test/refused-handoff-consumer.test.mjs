import '../../../test/wire/privateProfile.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { endsOnce, held, refused, standIns } from './helpers/refused-handoff.mjs';

const { retainedLaneWorld } = await import('./helpers/retained-native-lane-world-two-sided.mjs');
const read = (s, protocol = s.one.protocol) => protocol.nativePaymentRefused(s.one.operation(s.p),
  s.one.coordinates.get(s.p.operationId), { consumer: true });

test('an unsigned refused handoff ends once for another confirmed transfer after restart', async t => {
  const s = await refused(t);
  await s.retain();
  s.land();
  await endsOnce(s, await s.open());
});

test('unsigned alone does not account for a used number', async t => {
  const s = await refused(t);
  s.node.nonce = s.prepared.nonce;
  const answer = await read(s);
  assert.deepEqual([answer.unsigned, answer.consumer], [true, null]);
  await held(s, 'payment_uncertain');
  await s.retain();
  s.land();
  await endsOnce(s, await s.open());
});

test('a same-terms write follows ordinary payment verification', async t => {
  const s = await refused(t);
  await s.retain(s.twin);
  s.node.lands(s.twin.hash, s.twin.content);
  assert.equal((await read(s)).consumer.sameTerms, true);
  assert.equal((await s.one.cancel(s.p)).cancelled, false);
  assert.deepEqual(s.one.events(s.p, 'handoff_nonce_consumed').map(e => e.data), [{ txHash: s.twin.hash, sameTerms: true }]);
  assert.deepEqual(s.one.events(s.p, 'cancelled'), []);
  assert.deepEqual(s.node.broadcasts, []);
});

test('a closing relay keeps its existing proof requirement', async t => {
  const s = await refused(t);
  await s.retain();
  s.land();
  const client = await retainedLaneWorld(t, standIns, {
    existing: { directory: s.w.directory, wallet: s.w.wallet }, fileBacked: true,
    signedLane: () => 'unsigned', closePayment: () => assert.fail('an unsigned relay needs no close'),
  });
  client.chainNonce = s.node.nonce;
  const answer = await read(s, client.protocol);
  assert.equal(answer.consumer.sameTerms, false);
  assert.notEqual(answer.unsigned, true);
  const result = await client.service.cancel({ accountId: client.accountId, operationId: s.p.operationId });
  assert.equal(result.cancelled, false);
  assert.deepEqual(s.blocking(s.one), [s.p.operationId]);
});

test('an ordinary order still needs its own kept hashes even beside a two-sided order', async t => {
  const s = await refused(t, false);
  await s.w.seedApproval('TEST-neighbour', { twoSided: true });
  await s.retain();
  s.land();
  assert.equal(Object.hasOwn(await read(s), 'unsigned'), false);
  await held(s);
  assert.equal((await (await s.open()).cancel(s.p)).cancelled, false);
  assert.deepEqual(s.one.events(s.p, 'cancel_deferred').map(e => e.data.consumedBy), [s.other.hash, s.other.hash]);
});
