// First broadcast may need a fresh signature domain. A dropped commitment also repeats the node's drop,
// index, nonce and window checks after confirmation. The real transport, boundary and durable journal run
// against a scripted TEST node. No network, chain or funds.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { completePaymentPasses } from '../src/wallet/native-dispatch-history.mjs';
import { boundedCreateWorld } from './helpers/native-create-boundary.mjs';
import { assertIncluded, droppedAt, sendCommitment } from './helpers/dropped-create.mjs';
import { JOB_IDS, NOW } from './helpers/native-create-world.mjs';

// The transport reuses an inactive signature-domain answer for 60 s and a lease lasts 30 s: the second lease starts
// when the first answer is 31 s old, and the broadcast runs just before or when it is 60 s old.
const ANSWER_LIFETIME_MS = 60_000, SECOND_LEASE_AT_MS = 31_000;
// A recovery sends the same bytes again no sooner than one gap after the last send.
const GAP = 10 * 60_000;
const FIRST_REFERENCE_BLOCK = 41, RECONFIRMED_REFERENCE_BLOCK = 43, LATER_REFERENCE_BLOCK = 45;
const dropChecks = ['getTransactionStatus', 'getTxByHash', 'getAddressNonce', 'getNetworkInfo', 'getLastBlockNumber'];

async function droppedCommitment(t, first = FIRST_REFERENCE_BLOCK) {
  const c = await boundedCreateWorld(t);
  c.answer = droppedAt(first);
  const tx = await sendCommitment(c, JOB_IDS[0], first);
  c.answer = droppedAt(Math.max(first, RECONFIRMED_REFERENCE_BLOCK));
  return { c, tx };
}

// Records every request the TEST node receives, in order. `atConfirmation()` runs when the node is asked to confirm.
function recordNodeRequests(c, atConfirmation = () => {}) {
  const seen = [];
  c.nodeHook = async (message) => { seen.push(message); if (message === 'confirmTx') atConfirmation(); };
  return seen;
}
const after = (seen, message) => seen.slice(seen.indexOf(message) + 1);
// All the node may receive after a first confirmation: the one write, preceded by a getNetworkInfo read only when the kept
// signature-domain answer is past its lifetime by then.
const afterConfirmation = (stale) => (stale ? ['getNetworkInfo', 'broadcastTx'] : ['broadcastTx']);
const rows = async (c, tx) => [await c.journal.get(c.world.laneKey), await c.journal.get(`devnet/native-transfer/${tx.hash}`)];

for (const stale of [false, true]) {
  test(`a storage CREATE reads the chain before its confirmation and after it sends only the broadcast, ${stale ? 'with one getNetworkInfo read as the kept answer is past its lifetime' : 'with no read while the kept answer is current'}`, async (t) => {
    const c = await boundedCreateWorld(t), seen = recordNodeRequests(c);
    const earlier = await c.world.lease();
    await c.world.confirm(await c.world.makeCreate(JOB_IDS[1], 1));
    await c.world.release(earlier);
    c.elapsedMs = SECOND_LEASE_AT_MS;
    seen.length = 0;
    c.referenceBlock = FIRST_REFERENCE_BLOCK;
    const tx = await c.world.makeCreate(JOB_IDS[0], 1), lease = await c.world.lease();
    const confirmation = await c.world.confirm(tx);
    c.referenceBlock = LATER_REFERENCE_BLOCK;
    c.elapsedMs = stale ? ANSWER_LIFETIME_MS : ANSWER_LIFETIME_MS - 1;
    const answer = await c.world.broadcast(lease, confirmation, tx.hash);
    assert.ok(seen.slice(0, seen.indexOf('confirmTx')).includes('getBlockByNumber'), 'the chain is read before the confirmation');
    assert.deepEqual(after(seen, 'confirmTx'), afterConfirmation(stale), 'nothing else reaches the node after the confirmation');
    assert.equal(answer.referenceBlock, FIRST_REFERENCE_BLOCK, 'the kept reference block is the confirmation\'s');
    for (const row of await rows(c, tx)) assert.equal(row.storageWriteReferenceBlock, FIRST_REFERENCE_BLOCK);
  });

  test(`a CREATE recovery checks the drop before confirmation and again before the resend, ${stale ? 'with one domain refresh after expiry' : 'with no domain refresh while current'}`, async (t) => {
    const { c, tx } = await droppedCommitment(t);
    c.referenceBlock = RECONFIRMED_REFERENCE_BLOCK;
    c.elapsedMs = GAP;
    const seen = recordNodeRequests(c, () => { if (stale) c.elapsedMs = GAP + ANSWER_LIFETIME_MS; });
    assert.deepEqual(await c.world.recover(tx), { disposition: 'pending', hash: tx.hash, noResend: true, reason: 'sent_again' });
    assert.equal(c.calls.broadcastTx, 2, 'the resend is sent');
    assert.deepEqual(seen.slice(seen.indexOf('getTransactionStatus'), seen.indexOf('confirmTx')), [...dropChecks, 'getNetworkInfo']);
    assert.deepEqual(after(seen, 'confirmTx'), [...(stale ? ['getNetworkInfo'] : []), ...dropChecks, 'broadcastTx']);
    for (const row of await rows(c, tx)) assert.equal(row.storageWriteReferenceBlock, RECONFIRMED_REFERENCE_BLOCK, 'the kept reference block is the reconfirmation\'s');
  });
}

test('a new lease that continues a storage CREATE\'s signed operation reads the chain under the fence it takes over', async (t) => {
  const events = [], c = await boundedCreateWorld(t, { events });
  const tx = await c.world.makeCreate(JOB_IDS[0], 1), earlier = await c.world.lease();
  await c.world.confirm(tx);
  await c.world.release(earlier);
  const lease = await c.world.lease();
  c.nodeHook = async (message) => { events.push({ kind: message }); };
  const start = events.length, confirmation = await c.world.confirm(tx);
  const during = events.slice(start).map((event) => event.kind);
  assert.ok(during.includes('fence'), 'the new lease takes over the signed operation\'s fence');
  assert.ok(during.lastIndexOf('fence') < during.indexOf('getBlockByNumber'), 'the chain is read after the takeover');
  await c.world.broadcast(lease, confirmation, tx.hash);
  assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 1 });
});

test('the reference block of a storage CREATE confirmation is kept on its lane and intent rows', async (t) => {
  const c = await boundedCreateWorld(t);
  c.referenceBlock = FIRST_REFERENCE_BLOCK;
  const { tx } = await c.send(JOB_IDS[0], 1);
  for (const row of await rows(c, tx)) assert.equal(row.storageWriteReferenceBlock, FIRST_REFERENCE_BLOCK);
});

test('the wallet request result of a storage CREATE broadcast carries the kept reference block', async (t) => {
  const c = await boundedCreateWorld(t);
  c.referenceBlock = FIRST_REFERENCE_BLOCK;
  const { answer } = await c.send(JOB_IDS[0], 1);
  assert.equal(answer.referenceBlock, FIRST_REFERENCE_BLOCK);
});

test('readback of a storage CREATE that is not yet included carries its reference block across a restart', async (t) => {
  const c = await boundedCreateWorld(t);
  c.referenceBlock = FIRST_REFERENCE_BLOCK;
  const { tx } = await c.send(JOB_IDS[0], 1);
  assert.deepEqual(await c.world.readback(tx.hash), { disposition: 'pending', hash: tx.hash, nonce: 1, noResend: true, referenceBlock: FIRST_REFERENCE_BLOCK, tries: { count: 0, nextAt: NOW + GAP } });
  c.restart();
  assert.equal((await c.world.readback(tx.hash)).referenceBlock, FIRST_REFERENCE_BLOCK);
});

test('a storage CREATE confirmed without a reference block reports it absent and never fills it from a height', async (t) => {
  const c = await boundedCreateWorld(t);
  c.referenceBlock = null;
  const { tx, answer } = await c.send(JOB_IDS[0], 1);
  assert.equal(answer.referenceBlock, null);
  for (const row of await rows(c, tx)) assert.equal(row.storageWriteReferenceBlock, null);
  assert.equal((await c.world.readback(tx.hash)).referenceBlock, null);
});

test('a CREATE recovery replaces the kept reference block with its exact-byte reconfirmation', async (t) => {
  const { c, tx } = await droppedCommitment(t);
  c.referenceBlock = RECONFIRMED_REFERENCE_BLOCK;
  c.elapsedMs = GAP;
  await c.world.recover(tx);
  assert.equal(c.calls.broadcastTx, 2);
  for (const row of await rows(c, tx)) assert.equal(row.storageWriteReferenceBlock, RECONFIRMED_REFERENCE_BLOCK);
  assert.equal((await c.world.readback(tx.hash)).referenceBlock, RECONFIRMED_REFERENCE_BLOCK);
});

test('a CREATE recovery whose confirmation fails its checks keeps the first reference block', async (t) => {
  const { c, tx } = await droppedCommitment(t);
  c.referenceBlock = -1;
  c.elapsedMs = GAP;
  assert.equal((await c.world.recover(tx)).reason, 'resend_not_confirmed');
  assert.equal(c.calls.broadcastTx, 1, 'no resend follows a confirmation that fails its checks');
  for (const row of await rows(c, tx)) assert.equal(row.storageWriteReferenceBlock, FIRST_REFERENCE_BLOCK);
});

test('a storage CREATE whose chain read fails before its confirmation sends no confirmation', async (t) => {
  const c = await boundedCreateWorld(t);
  const tx = await c.world.makeCreate(JOB_IDS[0], 1);
  await c.world.lease();
  c.nodeHook = async (message) => { if (message === 'getBlockByNumber') throw new Error('TEST-node-unreachable'); };
  await assert.rejects(c.world.confirm(tx));
  assert.equal(c.calls.confirmTx, 0);
  assert.equal(c.calls.broadcastTx, 0);
});

test('a crash between the count of a resend on the intent and on the lane leaves readback with the reconfirmed reference block, and consumes the only resend', async (t) => {
  const { c, tx } = await droppedCommitment(t);
  c.referenceBlock = RECONFIRMED_REFERENCE_BLOCK;
  c.putFault = (key, value) => key.startsWith('devnet/native-wallet/') && value.storageWriteResends === 1;
  c.elapsedMs = GAP;
  await c.world.recover(tx);
  c.restart();
  assert.equal((await c.world.readback(tx.hash)).referenceBlock, RECONFIRMED_REFERENCE_BLOCK);
  assert.deepEqual((await rows(c, tx)).map(row => row.storageWriteResends ?? 0), [0, 1]);
  for (const elapsed of [GAP, 3 * GAP]) {
    c.elapsedMs = elapsed;
    assert.deepEqual(await c.world.recover(tx), { disposition: 'pending', hash: tx.hash, noResend: true, reason: 'not_sent_again' });
    assert.deepEqual(c.calls, { confirmTx: 2, broadcastTx: 1 }, 'a counted resend never goes out again');
  }
  await assertIncluded(c, tx, RECONFIRMED_REFERENCE_BLOCK + 1);
  assert.deepEqual(c.calls, { confirmTx: 2, broadcastTx: 1 });
});

test('a CREATE confirmation retained before a restart keeps its reference block and the restart broadcasts nothing', async (t) => {
  const c = await boundedCreateWorld(t);
  c.referenceBlock = FIRST_REFERENCE_BLOCK;
  const tx = await c.world.makeCreate(JOB_IDS[0], 1);
  await c.world.lease();
  await c.world.confirm(tx);
  c.restart();
  const retained = (await c.records(tx)).findLast((record) => record.state === 'confirm-acknowledged');
  assert.equal(retained.confirmation.response.data.reference_block, FIRST_REFERENCE_BLOCK);
  assert.equal(c.calls.broadcastTx, 0);
});

test('a broadcast cut off at the node keeps the reference block on its started intent across a restart', async (t) => {
  const c = await boundedCreateWorld(t);
  c.referenceBlock = FIRST_REFERENCE_BLOCK;
  const tx = await c.world.makeCreate(JOB_IDS[0], 1), lease = await c.world.lease();
  const confirmation = await c.world.confirm(tx);
  c.nodeHook = async (message) => { if (message === 'broadcastTx') throw new Error('TEST-process-ended'); };
  await assert.rejects(c.world.broadcast(lease, confirmation, tx.hash));
  const [lane] = await rows(c, tx);
  assert.equal(lane.stage, 'broadcast-started');
  assert.equal(lane.storageWriteReferenceBlock, FIRST_REFERENCE_BLOCK);
  c.restart();
  assert.equal((await c.world.readback(tx.hash)).referenceBlock, FIRST_REFERENCE_BLOCK);
});

test('a payment dispatch needs its latest confirmation to be acknowledged', () => {
  const pass = (passId, kind, answer) => ['signed', `${kind}-started`, ...(answer === null ? [] : [`${kind}-${answer}`])].map(state => ({ passId, state }));
  const ok = pass('p1', 'confirm', 'acknowledged'), send = (passId, answer) => pass(passId, 'dispatch', answer);
  const cases = [
    ['missing confirm end before another confirm and dispatch', [...pass('p1', 'confirm', null), ...pass('p2', 'confirm', 'acknowledged'), ...send('p3', 'unknown')], 'broadcast-started', true],
    ['missing confirm end after accepted confirm before dispatch', [...ok, ...pass('p2', 'confirm', null), ...send('p3', 'acknowledged')], 'broadcast-answered', false],
    ['missing confirm end before dispatch', [...pass('p1', 'confirm', null), ...send('p2', 'acknowledged')], 'broadcast-answered', false],
    ['unknown confirm end after accepted confirm', [...ok, ...pass('p2', 'confirm', 'unknown'), ...send('p3', 'acknowledged')], undefined, false],
    ['withheld confirm end after accepted confirm', [...ok, ...pass('p2', 'confirm', 'withheld'), ...send('p3', 'acknowledged')], undefined, false],
    ['acknowledged confirm end after accepted confirm', [...ok, ...pass('p2', 'confirm', 'acknowledged'), ...send('p3', 'acknowledged')], undefined, true],
    ['missing confirm end as last record', pass('p1', 'confirm', null), 'broadcast-started', false],
    ['missing start after signed', [{ passId: 'p1', state: 'signed' }], 'broadcast-started', false],
    ['missing start on second pass', [...ok, { passId: 'p2', state: 'signed' }], 'broadcast-started', false],
    ['missing earlier dispatch end before retry', [...ok, ...send('p2', null), ...send('p3', 'acknowledged')], 'broadcast-answered', false],
    ['unknown earlier dispatch end before retry', [...ok, ...send('p2', 'unknown'), ...send('p3', 'acknowledged')], 'broadcast-answered', false],
    ['acknowledged earlier dispatch end before retry', [...ok, ...send('p2', 'acknowledged'), ...send('p3', 'acknowledged')], 'broadcast-answered', false],
    ['withheld earlier dispatch end before retry', [...ok, ...send('p2', 'withheld'), ...send('p3', 'acknowledged')], 'broadcast-answered', true],
    ['withheld earlier dispatch end before missing final dispatch end', [...ok, ...send('p2', 'withheld'), ...send('p3', null)], 'broadcast-started', true],
    ['missing final dispatch end at broadcast-started', [...ok, ...send('p2', null)], 'broadcast-started', true],
    ['unknown final dispatch end at broadcast-started', [...ok, ...send('p2', 'unknown')], 'broadcast-started', true],
    ['acknowledged final dispatch end at broadcast-started', [...ok, ...send('p2', 'acknowledged')], 'broadcast-started', true],
    ['withheld final dispatch end at broadcast-started', [...ok, ...send('p2', 'withheld')], 'broadcast-started', false],
    ['missing final dispatch end at broadcast-answered', [...ok, ...send('p2', null)], 'broadcast-answered', false],
    ['unknown final dispatch end at broadcast-answered', [...ok, ...send('p2', 'unknown')], 'broadcast-answered', false],
    ['acknowledged final dispatch end at broadcast-answered', [...ok, ...send('p2', 'acknowledged')], 'broadcast-answered', true],
    ['missing final dispatch end at broadcast-accepted', [...ok, ...send('p2', null)], 'broadcast-accepted', false],
    ['missing final dispatch end without stage', [...ok, ...send('p2', null)], undefined, false],
    ['empty history', [], 'broadcast-started', false],
  ];
  for (const [label, records, stage, expected] of cases) {
    assert.equal(completePaymentPasses(records, () => true, stage), expected, label);
  }
});

test('a CREATE resend keeps the highest confirmed reference block', async t => {
  for (const height of [null, FIRST_REFERENCE_BLOCK]) {
    const { c, tx } = await droppedCommitment(t, LATER_REFERENCE_BLOCK);
    c.referenceBlock = height;
    c.elapsedMs = GAP;
    const answer = await c.world.recover(tx);
    if (height === null) assert.equal(answer.reason, 'resend_not_confirmed');
    assert.equal(c.calls.broadcastTx, height === null ? 1 : 2);
    for (const row of await rows(c, tx)) assert.equal(row.storageWriteReferenceBlock, LATER_REFERENCE_BLOCK);
  }
});

test('late storage inclusion keeps its unsent evidence across repeat and restart', async t => {
  const { c, tx } = await droppedCommitment(t);
  const keys = [`devnet/native-transfer/${tx.hash}`, c.world.laneKey];
  const failure = { unsent: true };
  for (const key of keys) {
    await c.journal.put(key, { ...await c.journal.get(key), stage: 'failed', failure });
  }
  const calls = { ...c.calls };
  for (const restart of [false, true]) {
    if (restart) await c.restart();
    for (let attempt = 0; attempt < 2; attempt++) {
      await assertIncluded(c, tx, FIRST_REFERENCE_BLOCK + 1);
      for (const key of keys) assert.deepEqual((await c.journal.get(key)).failure, failure);
      assert.deepEqual(c.calls, calls);
    }
  }
});
