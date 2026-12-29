// A lost Deliverable can retry on a growing gap. A Listing needs a proven drop and permits just one exact resend. After inclusion the
// wallet is free for the next write. The production wallet session, transport and journals run over a scripted node and the test's
// clock. seller-node-wallet-world.mjs comes first: it installs the purchase hold before any wallet module loads.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { lostWorld } from './helpers/lost-write-release-world.mjs';
import { showDrop } from './helpers/dropped-create.mjs';
import { T0, jsonResponse, ok } from './helpers/seller-node-wallet-world.mjs';
import { losingNode, NOT_FOUND } from './helpers/lost-write-node.mjs';
import { jobId, jobRecords, roomWorld } from './helpers/wallet-journal-room-world.mjs';
import { publishListing } from './helpers/seller-publish-listing.mjs';
import { nodeTransactionAnswer } from '../../../test/helpers/node-transaction-answer.mjs';

const { fixtureListing } = await import('./fixtures/listings.mjs');
const { readHeldWrite } = await import('../src/cli/held-write-report.mjs');

const MINUTE = 60_000, GAP = 10 * MINUTE, ROW_TIMEOUT_MS = 120_000;
// The pass asks the check of a read last before each transmission, so it answers at once.
const allowed = { resend: true, authorizeResend: () => true };

// Preserve the complete four-retry schedule on a seller write that supports it.
async function lostDelivery(t, options) {
  const clock = { time: T0 }, world = await roomWorld(t, { trace: true, options: { clock: { now: () => clock.time } } });
  await world.finalize();
  const { delivery } = await jobRecords(world.signer, jobId(1), { report: 'Fixture report' });
  const { node } = world, control = losingNode(world, options);
  const artifact = fixtureListing(world.signer, { now: T0, listingId: 'fixture-next' });
  return { world, node, control, clock,
    publish: () => publishListing(world, delivery, () => true),
    publishNext: () => publishListing(world, { logicalAddress: 'dacs1:listing:fixture-next:1', artifact, artifactKind: 'Listing' }, () => true),
    signatures: () => world.trace.events().filter((event) => event === 'sign').length };
}

test('a Deliverable whose resend is lost three times lands at the fourth as one write', { timeout: 2 * ROW_TIMEOUT_MS }, async (t) => {
  for (const [form, notFound] of Object.entries(NOT_FOUND)) {
    const w = await lostDelivery(t, { notFound });
    assert.equal((await w.publish()).status, 'indeterminate');
    const [lost] = structuredClone(w.node.broadcasts);
    for (const [resend, minutes] of [10, 20, 40, 80].entries()) {
      w.clock.time += minutes * MINUTE - 1000;
      assert.equal((await w.publish()).status, 'indeterminate');
      assert.equal(w.node.broadcasts.length, 1 + resend, `${form}: nothing is sent before ${minutes} minutes are over`);
      w.clock.time += 1000;
      if (resend === 3) w.control.next = 'lands';
      assert.equal((await w.publish()).status, resend === 3 ? 'present' : 'indeterminate', form);
      assert.deepEqual(w.node.broadcasts, Array(2 + resend).fill(lost), `${form}: every send is the same signed write`);
      if (resend === 1) await w.world.restart();
    }
    assert.equal(w.signatures(), 1, 'signed once');
    assert.deepEqual([...w.node.applied.keys()], [lost.hash], 'one storage object');
    assert.deepEqual(await readHeldWrite(w.world.directory), { state: 'free' });
    assert.equal((await w.publishNext()).status, 'present', 'the wallet is free');
    assert.deepEqual([w.signatures(), w.node.broadcasts.length, w.node.broadcasts.at(-1).content.nonce], [2, 6, lost.content.nonce + 1]);
  }
});

test('a Listing needs a positive drop for its one resend, then its own complete window for one replacement', { timeout: 2 * ROW_TIMEOUT_MS }, async t => {
  for (const [form, notFound] of Object.entries(NOT_FOUND)) {
    const w = await lostWorld(t, { notFound });
    const lost = await w.lose(), { node } = w, beforeDrop = node.reply;
    w.clock.time += GAP;
    assert.equal((await w.publish()).status, 'indeterminate');
    assert.deepEqual(w.effects(), [1, 1], form + ': a miss alone is not a drop');
    showDrop(node, lost.hash);
    assert.equal((await w.publish()).status, 'indeterminate');
    assert.deepEqual(node.broadcasts, [lost, lost]);
    await w.world.restart();
    for (const minutes of [20, 40, 80]) {
      w.clock.time += minutes * MINUTE;
      assert.equal((await w.publish()).status, 'indeterminate');
      assert.deepEqual(w.effects(), [1, 2], 'no further resend even after the gap');
    }
    node.reply = beforeDrop;
    w.control.next = 'lands';
    w.control.notFound = NOT_FOUND.searched;
    for (node.head of [12, 27]) {
      assert.equal((await w.publish()).status, 'indeterminate');
      assert.deepEqual(w.effects(), [1, 2]);
    }
    node.head = 28;
    assert.equal((await w.publish()).status, 'present');
    const replacement = node.broadcasts.at(-1);
    assert.notEqual(replacement.hash, lost.hash);
    assert.equal(replacement.content.nonce, lost.content.nonce);
    assert.deepEqual(replacement.content.data, lost.content.data);
    assert.deepEqual(w.programs(), [replacement.hash]);
    assert.deepEqual(w.effects(), [2, 3]);
    assert.deepEqual(await w.held(), { state: 'free' });
    assert.equal((await w.publishNext()).status, 'present');
    assert.deepEqual([...w.effects(), node.broadcasts.at(-1).content.nonce], [3, 4, lost.content.nonce + 1]);
  }
});

const READS = {
  publish: (w) => w.publish(),
  read: (w) => w.world.port.artifactAnchor.read(w.listing, allowed),
  readRetained: (w) => w.world.port.artifactAnchor.readRetained(w.listing, allowed),
};
for (const [method, call] of Object.entries(READS)) {
  test(`${method} sends a refused CREATE's stored bytes again after the node reports it dropped with its nonce free`, { timeout: ROW_TIMEOUT_MS }, async (t) => {
    const w = await lostWorld(t, { next: 'refused' });
    await w.publish();
    const [refused] = structuredClone(w.node.broadcasts);
    assert.equal((await w.world.session.transport.journal.get(`devnet/native-transfer/${refused.hash}`)).stage, 'broadcast-answered');
    showDrop(w.node, refused.hash);
    w.control.next = 'lands';
    w.clock.time += GAP - 1000;
    assert.notEqual((await call(w)).status, 'present');
    assert.equal(w.node.broadcasts.length, 1, 'nothing is sent inside the gap');
    w.clock.time += 1000;
    assert.equal((await call(w)).status, 'present');
    assert.deepEqual(w.node.broadcasts, [refused, refused]);
    assert.equal(w.effects()[0], 1);
  });
}

test('the next write of another job sends a refused or unanswered write again and then goes through', { timeout: 2 * ROW_TIMEOUT_MS }, async (t) => {
  for (const next of ['refused', 'unanswered']) {
    const w = await lostWorld(t, { next });
    await w.publish();
    const [lost] = structuredClone(w.node.broadcasts), due = new Date(T0 + GAP).toISOString();
    showDrop(w.node, lost.hash);
    w.control.next = 'lands';
    await assert.rejects(w.publishNext(), (error) => {
      assert.equal(error.code, 'indeterminate');
      assert.match(error.message, /requires readback \(pending\)/);
      for (const part of [lost.hash, due]) assert.ok(error.message.includes(part), `${next}: the refusal names ${part}`);
      return true;
    });
    assert.deepEqual(w.effects(), [1, 1], `${next}: inside the gap nothing is signed or sent`);
    w.clock.time += GAP;
    assert.equal((await w.publishNext()).status, 'present', next);
    assert.deepEqual(w.node.broadcasts.slice(0, 2), [lost, lost], next);
    assert.deepEqual(w.effects(), [2, 3], next);
  }
});

test('the refusal of the next write names the reason of the last try, and a write without a mark is never sent', { timeout: ROW_TIMEOUT_MS }, async (t) => {
  const w = await lostWorld(t);
  await w.publish();
  const [lost] = w.node.broadcasts, key = `devnet/native-transfer/${lost.hash}`;
  // What the status command reads from the same journals while the seller runs.
  const held = async (rest) => assert.deepEqual(await readHeldWrite(w.world.directory), { state: 'held', write: { hash: lost.hash, kind: 'Listing', nonce: lost.content.nonce, ...rest } });
  await held({ tries: 0, lastTryAt: T0, reason: 'none' });
  showDrop(w.node, lost.hash);
  w.clock.time += GAP;
  await assert.rejects(w.publishNext(), /last try: sent_again/);
  await held({ tries: 1, lastTryAt: T0 + GAP, reason: 'sent_again' });
  assert.equal(w.node.broadcasts.length, 2);
  for (const [name, row] of await w.world.session.transport.journal.entries()) {
    if (row?.hash !== lost.hash) continue;
    const old = { ...row };
    delete old.storageWriteTries;
    await w.world.session.transport.journal.put(name, old);
  }
  w.clock.time += 100 * GAP;
  const reads = w.node.confirms.length;
  await assert.rejects(w.publishNext(), /last try: saved_before_resend_rule/);
  await held({ tries: undefined, lastTryAt: undefined, reason: 'saved_before_resend_rule' });
  assert.equal((await w.publish()).status, 'indeterminate');
  assert.deepEqual([w.node.broadcasts.length, w.node.confirms.length, w.effects()[0]], [2, reads, 1]);
  assert.equal(Object.hasOwn(await w.world.session.transport.journal.get(key), 'storageWriteTries'), false, 'nothing adds the mark');
});

test('a write the node lists as failed in a block holds the wallet with reason failed_in_block', { timeout: ROW_TIMEOUT_MS }, async (t) => {
  const w = await lostWorld(t);
  await w.publish();
  const [lost] = w.node.broadcasts;
  // Trigger one resend so the recovery row first holds sent_again.
  showDrop(w.node, lost.hash);
  w.clock.time += GAP;
  await assert.rejects(w.publishNext(), /last try: sent_again/);
  assert.equal((await readHeldWrite(w.world.directory)).write.reason, 'sent_again');
  // The node now lists the write as failed in confirmed block 2.
  const base = w.node.reply;
  w.node.reply = (row) => {
    const call = row.body?.params?.[0];
    if (call?.message === 'getTransactionStatus' && call.data?.hash === lost.hash) return jsonResponse(ok({ state: 'failed' }));
    if (call?.message === 'getTxByHash' && call.data?.hash === lost.hash) {
      return jsonResponse(ok(nodeTransactionAnswer(lost, {
        blockNumber: 2,
        status: 'failed',
        attrs: { code: 'TX_FAILED', message: 'failed in block', ...(lost.content.reference_block === undefined ? {} : { reference_block: lost.content.reference_block }) },
      })));
    }
    if (call?.message === 'getBlockByNumber' && call.data?.blockNumber === 2) {
      return jsonResponse(ok({ number: 2, status: 'confirmed', hash: 'b'.repeat(64), content: { ordered_transactions: [lost.hash] } }));
    }
    return base(row);
  };
  await assert.rejects(w.publishNext(), { code: 'indeterminate', message: /requires readback \(failed\)/ });
  assert.deepEqual(await readHeldWrite(w.world.directory), {
    state: 'held',
    write: { hash: lost.hash, kind: 'Listing', nonce: lost.content.nonce, tries: 1, lastTryAt: T0 + GAP, reason: 'failed_in_block' },
  });
  assert.equal((await w.publish()).status, 'indeterminate');
  assert.deepEqual(w.effects(), [1, 2], 'the wallet stays held and nothing is signed or sent again');
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const row = readme.split('\n').find((line) => line.startsWith('| `failed_in_block` |'));
  assert.ok(row, 'README documents failed_in_block in the held-write table');
  assert.match(row, /wallet stays held/i);
  assert.match(row, /look the write up by its hash/i);
});
