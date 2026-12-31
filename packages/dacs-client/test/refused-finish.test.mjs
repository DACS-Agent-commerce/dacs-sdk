import '../../../test/wire/privateProfile.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { endsOnce, held, refused } from './helpers/refused-handoff.mjs';
import { nativeWalletLaneKey } from '../src/wallet/effect-history.mjs';
import { transferClaimsKey } from '../src/wallet/devnet-native-transport.mjs';
import { nativePayloadDigest } from '../src/wallet/payload-helpers.mjs';

test('a refused payment waits for a concurrent writer and ends once under both wallet locks', async t => {
  const s = await refused(t);
  await s.retain();
  s.land();
  const lane = nativeWalletLaneKey(s.one.source.pins, s.w.wallet.address);
  await s.w.durable.withWalletLock(lane, () => held(s));
  const next = await s.open();
  const { journal } = next, { withWalletLock } = journal;
  let protectedEnd = false;
  journal.withWalletLock = (key, work) => withWalletLock(key, async (...args) => {
    const before = key === s.key && next.operation(s.p).status;
    const value = await work(...args);
    if (before === 'payment_handoff' && next.operation(s.p).status === 'cancelled') {
      const owned = journal.inspectLocks().filter(lock => lock.thisInstance).map(lock => lock.key);
      protectedEnd = owned.includes(lane) && owned.includes(s.key);
    }
    return value;
  });
  await endsOnce(s, next);
  assert.equal(protectedEnd, true);
});

test('a retained claim keeps a refused purchase open until it is reconciled', async t => {
  const s = await refused(t);
  await s.retain();
  s.land();
  const { from, payload, expectedNonce, target, amountOs } = s.one.coordinates.get(s.p.operationId);
  const key = transferClaimsKey(s.one.source.pins, from);
  const list = { transferClaims: 'dacs-chatgpt-plugin/native-transfer-claims/v1', claims: [{
    nonce: expectedNonce, to: target, amountOs, leaseId: 'old', expiresAt: new Date(0).toISOString(),
    payloadDigest: await nativePayloadDigest(payload.content),
  }] };
  await s.w.durable.put(key, list);
  await held(s);
  await held({ ...s, one: await s.open() });
  await s.w.durable.put(key, { ...list, claims: [] });
  await endsOnce(s, await s.open());
});
