// A seller write the node lost goes out again as the same signed bytes, one growing gap after the last try, until it lands; then the
// wallet is free for the next write. The production wallet session, transport and journals run over a scripted node and the test's
// clock. seller-node-wallet-world.mjs comes first: it installs the purchase hold before any wallet module loads.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { T0, jsonResponse, ok } from './helpers/seller-node-wallet-world.mjs';
import { losingNode, NOT_FOUND } from './helpers/lost-write-node.mjs';
import { listingWorld, publishListing } from './helpers/seller-publish-listing.mjs';
import { nodeTransactionAnswer } from '../../../test/helpers/node-transaction-answer.mjs';

const { fixtureListing } = await import('./fixtures/listings.mjs');
const { readHeldWrite } = await import('../src/cli/held-write-report.mjs');

const MINUTE = 60_000, GAP = 10 * MINUTE, ROW_TIMEOUT_MS = 120_000;
// The pass asks the check of a read last before each transmission, so it answers at once.
const allowed = { resend: true, authorizeResend: () => true };

// A Listing world on a clock the test moves, its losing node, the writes it signed and the next write of the seller.
async function lostWorld(t, options) {
  const clock = { time: T0 }, { world, session, listing } = await listingWorld(t, { options: { clock: { now: () => clock.time } } });
  const { node } = world, control = losingNode(world, options);
  const artifact = fixtureListing(world.signer, { now: T0, listingId: 'fixture-next' });
  return { world, session, listing, node, control, clock,
    publish: () => publishListing(world, listing, () => true),
    publishNext: () => publishListing(world, { logicalAddress: 'dacs1:listing:fixture-next:1', artifact, artifactKind: 'Listing' }, () => true),
    signatures: () => world.trace.events().filter((event) => event === 'sign').length };
}

test('a write whose resend is lost three times lands at the fourth as one write', { timeout: 2 * ROW_TIMEOUT_MS }, async (t) => {
  for (const [form, notFound] of Object.entries(NOT_FOUND)) {
    const w = await lostWorld(t, { notFound });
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

const READS = {
  publish: (w) => w.publish(),
  read: (w) => w.world.port.artifactAnchor.read(w.listing, allowed),
  readRetained: (w) => w.world.port.artifactAnchor.readRetained(w.listing, allowed),
};
for (const [method, call] of Object.entries(READS)) {
  test(`${method} sends a refused CREATE's stored bytes again while its nonce is free`, { timeout: ROW_TIMEOUT_MS }, async (t) => {
    const w = await lostWorld(t, { next: 'refused' });
    await w.publish();
    const [refused] = structuredClone(w.node.broadcasts);
    assert.equal((await w.session.transport.journal.get(`devnet/native-transfer/${refused.hash}`)).stage, 'broadcast-answered');
    w.control.next = 'lands';
    w.clock.time += GAP - 1000;
    assert.notEqual((await call(w)).status, 'present');
    assert.equal(w.node.broadcasts.length, 1, 'nothing is sent inside the gap');
    w.clock.time += 1000;
    assert.equal((await call(w)).status, 'present');
    assert.deepEqual(w.node.broadcasts, [refused, refused]);
    assert.equal(w.signatures(), 1);
  });
}

test('the next write of another job sends a refused or unanswered write again and then goes through', { timeout: 2 * ROW_TIMEOUT_MS }, async (t) => {
  for (const next of ['refused', 'unanswered']) {
    const w = await lostWorld(t, { next });
    await w.publish();
    const [lost] = structuredClone(w.node.broadcasts), due = new Date(T0 + GAP).toISOString();
    w.control.next = 'lands';
    await assert.rejects(w.publishNext(), (error) => {
      assert.equal(error.code, 'indeterminate');
      assert.match(error.message, /requires readback \(pending\)/);
      for (const part of [lost.hash, due]) assert.ok(error.message.includes(part), `${next}: the refusal names ${part}`);
      return true;
    });
    assert.deepEqual([w.signatures(), w.node.broadcasts.length], [1, 1], `${next}: inside the gap nothing is signed or sent`);
    w.clock.time += GAP;
    assert.equal((await w.publishNext()).status, 'present', next);
    assert.deepEqual(w.node.broadcasts.slice(0, 2), [lost, lost], next);
    assert.deepEqual([w.signatures(), w.node.broadcasts.length], [2, 3], next);
  }
});

test('the refusal of the next write names the reason of the last try, and a write without a mark is never sent', { timeout: ROW_TIMEOUT_MS }, async (t) => {
  const w = await lostWorld(t);
  await w.publish();
  const [lost] = w.node.broadcasts, key = `devnet/native-transfer/${lost.hash}`;
  // What the status command reads from the same journals while the seller runs.
  const held = async (rest) => assert.deepEqual(await readHeldWrite(w.world.directory), { state: 'held', write: { hash: lost.hash, kind: 'Listing', nonce: lost.content.nonce, ...rest } });
  await held({ tries: 0, lastTryAt: T0, reason: 'none' });
  w.clock.time += GAP;
  await assert.rejects(w.publishNext(), /last try: sent_again/);
  await held({ tries: 1, lastTryAt: T0 + GAP, reason: 'sent_again' });
  assert.equal(w.node.broadcasts.length, 2);
  for (const [name, row] of await w.session.transport.journal.entries()) {
    if (row?.hash !== lost.hash) continue;
    const old = { ...row };
    delete old.storageWriteTries;
    await w.session.transport.journal.put(name, old);
  }
  w.clock.time += 100 * GAP;
  const reads = w.node.confirms.length;
  await assert.rejects(w.publishNext(), /last try: saved_before_resend_rule/);
  await held({ tries: undefined, lastTryAt: undefined, reason: 'saved_before_resend_rule' });
  assert.equal((await w.publish()).status, 'indeterminate');
  assert.deepEqual([w.node.broadcasts.length, w.node.confirms.length, w.signatures()], [2, reads, 1]);
  assert.equal(Object.hasOwn(await w.session.transport.journal.get(key), 'storageWriteTries'), false, 'nothing adds the mark');
});

test('a write the node lists as failed in a block holds the wallet with reason failed_in_block', { timeout: ROW_TIMEOUT_MS }, async (t) => {
  const w = await lostWorld(t);
  await w.publish();
  const [lost] = w.node.broadcasts;
  // Trigger one resend so the recovery row first holds sent_again.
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
  assert.deepEqual([w.signatures(), w.node.broadcasts.length], [1, 2], 'the wallet stays held and nothing is signed or sent again');
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const row = readme.split('\n').find((line) => line.startsWith('| `failed_in_block` |'));
  assert.ok(row, 'README documents failed_in_block in the held-write table');
  assert.match(row, /wallet stays held/i);
  assert.match(row, /look the write up by its hash/i);
});
