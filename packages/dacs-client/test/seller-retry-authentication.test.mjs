import test from 'node:test';
import assert from 'node:assert/strict';
import { storedWorld, PATHS, bodyFor } from './helpers/stored-request-fixture.mjs';
import { keylessWorld } from './helpers/keyless-boundary-world.mjs';
const { SellerUnavailableError } = await import('../src/dacs/seller-http.mjs');
const P = PATHS.proposals;
const isUnknown = e => e instanceof SellerUnavailableError && e.answerClass === 'unknown';

test('a seller client without a wire authentication is refused at construction and sends nothing', async t => {
  const s = await storedWorld(t);
  assert.throws(() => s.client({ authentication: undefined }), { name: 'TypeError', message: /wire authentication/ });
  assert.equal(s.fetches.length, 0);
});

test('authenticated callers without request records send once', async t => {
  const s = await storedWorld(t);
  await assert.rejects(s.client({ requestRecords: null, respond: init => s.reply(init, 503, { error: 'seller_effect_pending' }) }).propose(bodyFor(P)));
  assert.equal(s.fetches.length, 1);
});

test('an authenticated stored request sends once, returns its unknown outcome and leaves the attempt unknown', async t => {
  const s = await storedWorld(t);
  await assert.rejects(s.client({ respond: init => s.reply(init, 503, { error: 'seller_effect_pending' }) }).propose(bodyFor(P)), isUnknown);
  assert.equal(s.fetches.length, 1); assert.equal(s.w.state.signs.length, 1);
  assert.equal(s.record(P).lastClass, 'unknown'); assert.equal(s.record(P).attempts, 1);
});

test('through the keyless boundary, a stored request whose answer is lost after the first byte returns its unknown outcome after one start, one signature and one send', async t => {
  const s = await storedWorld(t), k = await keylessWorld(t, { base: s.w });
  const records = s.records();
  let starts = 0, bytes = 0;
  const requestRecords = { ...records, start(...args) { starts++; return records.start(...args); } };
  // The connector runs the request's last checks, counts the first byte, then loses the answer.
  const connector = { async send({ prepareTransmit, beforeTransmit }) {
    await prepareTransmit(); beforeTransmit(); bytes++;
    throw Object.assign(new Error('TEST-answer-lost'), { code: 'ECONNRESET' });
  } };
  await assert.rejects(s.client({ authentication: k.wire(), requestRecords, connector }).propose(bodyFor(P)), e => isUnknown(e) && e.causeCode === 'network');
  assert.deepEqual([starts, k.signatures, bytes], [1, 1, 1]);
  assert.equal(s.record(P).lastClass, 'unknown'); assert.equal(s.record(P).attempts, 1);
});
