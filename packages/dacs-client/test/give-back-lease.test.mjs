import { test } from 'node:test';
import assert from 'node:assert/strict';
import { relayFixture, sha } from './helpers/lease-relay.mjs';

const held = reason => ({ ended:false, reason });
const claimRow = rows => [...rows.values()].find(row => row.transferClaims);
for (const kind of ['CREATE', 'payment']) {
  test(kind + ' give-back ends only the exact unused lease and blocks subsequent confirmation', async t => {
    const { wallet, relay, node, rows } = await relayFixture(t), own = wallet(), other = wallet();
    const { tx, transfer } = await own.payment();
    const { leaseId } = await own.lease(kind === 'payment' ? transfer : undefined);
    const before = structuredClone(rows);
    assert.deepEqual(await other.give(leaseId), held('unknown-lease'));
    assert.deepEqual(await own.give(leaseId + '0'), held('unknown-lease'));
    assert.deepEqual(await relay.giveBackLease({ address:own.address, leaseHash:sha(leaseId), leaseId }), held('unknown-lease'));
    assert.deepEqual(rows, before);
    assert.deepEqual(await own.give(leaseId), { ended:true });
    assert.deepEqual(await own.give(leaseId), { ended:true });
    assert.deepEqual(await other.give(leaseId), held('unknown-lease'));
    assert.deepEqual(await own.give(leaseId + '0'), held('unknown-lease'));
    assert.deepEqual(await relay.giveBackLease({ address:own.address, leaseHash:sha(leaseId), leaseId }), held('unknown-lease'));
    if (kind === 'payment') assert.deepEqual(claimRow(rows).claims, []);
    await assert.rejects(own.confirm(tx), { code:'network_binding_required' });
    await assert.rejects(own.claim(leaseId, tx.hash), { code:'network_binding_required' });
    const next = await own.lease();
    assert.deepEqual(await own.give(leaseId), { ended:true });
    assert.deepEqual(await own.give(next.leaseId), { ended:true });
    assert.deepEqual([node.confirms.length, node.broadcasts.length], [0, 0]);
  });
}

test('a late broadcast claim leaves the current unused payment lease returnable', async t => {
  const { wallet, node, rows } = await relayFixture(t), own = wallet();
  const previous = await own.lease();
  assert.deepEqual(await own.give(previous.leaseId), { ended:true });
  const { tx, transfer } = await own.payment(), { leaseId } = await own.lease(transfer);
  const before = structuredClone(rows);
  await assert.rejects(own.claim(previous.leaseId, tx.hash), { code:'native_confirmation_required' });
  assert.deepEqual(rows, before);
  assert.deepEqual(await own.give(leaseId), { ended:true });
  assert.deepEqual(claimRow(rows).claims, []);
  assert.deepEqual([node.confirms.length, node.broadcasts.length], [0, 0]);
});

test('only the last 256 proven returns are remembered and a retry leaves a new payment claim alone', async t => {
  const { wallet, rows, journal } = await relayFixture(t), own = wallet();
  const first = await own.lease();
  assert.deepEqual(await own.give(first.leaseId), { ended:true });
  for (let i = 1; i < 256; i++) {
    const { leaseId } = await own.lease();
    assert.deepEqual(await own.give(leaseId), { ended:true });
  }
  const current = await own.lease((await own.payment()).transfer);
  const before = structuredClone(rows);
  assert.deepEqual(await journal.withWalletLock(own.lane, () => own.give(first.leaseId)), { ended:true });
  assert.deepEqual(rows, before);
  assert.deepEqual(await own.give(current.leaseId), { ended:true });
  assert.deepEqual(await own.give(first.leaseId), held('unknown-lease'));
  assert.deepEqual(await own.give(current.leaseId), { ended:true });
});

test('lane contention, missing or malformed evidence and failed claim cleanup preserve the hold for retry', async t => {
  const { wallet, rows, journal } = await relayFixture(t), own = wallet();
  const { transfer } = await own.payment(), { leaseId } = await own.lease(transfer);
  const give = () => own.give(leaseId), original = structuredClone(claimRow(rows)), { put, entries } = journal;
  assert.deepEqual(await journal.withWalletLock(own.lane, give), held('lane-busy'));
  journal.entries = async () => { throw new Error('unreadable'); };
  assert.deepEqual(await give(), held('unreadable'));
  journal.entries = entries;
  const row = claimRow(rows);
  row.claims = [];
  assert.deepEqual(await give(), held('unreadable'));
  row.claims = [null];
  assert.deepEqual(await give(), held('unreadable'));
  row.claims = original.claims;
  row.claims[0].confirmTxAt = new Date().toISOString();
  assert.deepEqual(await give(), held('in-use'));
  delete row.claims[0].confirmTxAt;
  journal.put = async () => { throw new Error('disk full'); };
  assert.deepEqual(await give(), held('unreadable'));
  assert.deepEqual(claimRow(rows), original);
  journal.put = put;
  assert.deepEqual(await give(), { ended:true });
});

for (const stop of ['readback', 'unlock']) {
  test('retry an unused lease after its claim removal failed at ' + stop, async t => {
    const { wallet, rows, journal } = await relayFixture(t), own = wallet();
    const { transfer } = await own.payment(), { leaseId } = await own.lease(transfer);
    const give = () => own.give(leaseId);
    const { get, withWalletLock } = journal;
    if (stop === 'readback') journal.get = async key => {
      const row = await get(key);
      if (row?.claims?.length === 0) throw new Error('readback failed');
      return row;
    };
    else journal.withWalletLock = async (key, work) => {
      const value = await withWalletLock(key, work);
      if (key === own.lane) throw new Error('unlock answer lost');
      return value;
    };
    assert.deepEqual(await give(), held('unreadable'));
    assert.deepEqual(claimRow(rows).claims, []);
    Object.assign(journal, { get, withWalletLock });
    const after = structuredClone(rows);
    rows.set(own.lane, { stage: 'broadcast-started' });
    assert.deepEqual(await give(), held('unreadable'));
    rows.delete(own.lane);
    assert.deepEqual(await give(), { ended: true });
    assert.deepEqual(rows, after);
  });
}

test('a signed record for the operation or unreadable lane history prevents give-back', async t => {
  const { wallet, rows } = await relayFixture(t), own = wallet(), { leaseId } = await own.lease();
  const record = { lane:own.lane, operationId:leaseId, artifactHash:sha('test'), passId:'p1', state:'signed' };
  const key = 'eb/' + encodeURIComponent(own.lane) + '/' + record.artifactHash + '/p1/signed';
  rows.set(key, record);
  assert.deepEqual(await own.give(leaseId), held('signed'));
  rows.set(key, {});
  assert.deepEqual(await own.give(leaseId), held('unreadable'));
  assert.equal(rows.has(key), true);
});

test('in-flight, confirmed and previously attempted calls cannot give back a lease', async t => {
  const { wallet, node, relay } = await relayFixture(t), own = wallet();
  const { tx, transfer } = await own.payment(), { leaseId } = await own.lease(transfer);
  const reached = Promise.withResolvers(), resume = Promise.withResolvers();
  node.intercept = async ({ body }) => {
    if (body?.params[0]?.extra === 'confirmTx') { reached.resolve(); await resume.promise; }
  };
  const confirming = own.confirm(tx);
  await Promise.race([reached.promise, confirming]);
  try { assert.deepEqual(await own.give(leaseId), held('in-use')); }
  finally { resume.resolve(); await confirming; }
  assert.deepEqual(await own.give(leaseId), held('signed'));
  await relay.walletBinding({ phase:'release', address:own.address, leaseId });
  const next = await own.lease();
  await assert.rejects(own.claim(next.leaseId, tx.hash), { code:'native_confirmation_required' });
  assert.deepEqual(await own.give(next.leaseId), held('in-use'));
  assert.deepEqual([node.confirms.length, node.broadcasts.length], [1, 0]);
});
