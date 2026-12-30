// The room the seller keeps in its wallet journals for the orders it has accepted: the real wallet session and its artifact anchor
// over real journal files with a small limit, a real purchase capacity and the scripted node. Every test counts the transaction
// signatures made and the broadcasts the node got.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { DACS_SELLER_HTTP_PATHS as PATHS } from '@kynesyslabs/dacs/wire';
import { windowDeployment } from './helpers/asked-line-deployment.mjs';
import { jobId, jobRecords, journalRows } from './helpers/wallet-journal-room-world.mjs';
import { roomShop } from './helpers/wallet-journal-room-shop.mjs';
import { T0, evidenceInput, jsonResponse, replayNode } from './helpers/seller-node-wallet-world.mjs';
import { scriptedNode } from '../../dacs-client/test/helpers/tp1-node-fixture.mjs';
import { dueDrop, showDrop } from './helpers/dropped-create.mjs';

const { openSignLineWorld, sellerFiles, openLines, signLines } = await import('./helpers/open-sign-line-world.mjs');
const { losingNode, passWindow, spendNumber } = await import('./helpers/lost-write-node.mjs');
const { evidenceAt } = await import('./helpers/effect-path-controls.mjs');
const { signInPass } = await import('../src/devnet-demo/wallet-signature-pass.mjs');
const { buyer } = await import('./helpers/protocol-fixture.mjs');
const { canonicalize, sha256Hex } = await import('@kynesyslabs/dacs');
const { EXECUTION_WINDOW_BLOCKS } = await import('@kynesyslabs/dacs/substrate');
const { commitmentSweep } = await import('../src/devnet-demo/commitment-sweep.mjs');
const { fullWindowEnd, historyFor } = await import('../src/devnet-demo/journal-filing.mjs');
const { signedHistoryReader } = await import('../src/devnet-demo/signed-judge.mjs');
const { compactUnpaidDispatch } = await import('../src/devnet-demo/unpaid-dispatch.mjs');

const JOURNAL_FULL = 'seller_wallet_journal_full';
// One order with no delivery evidence: four writes of six rows, each with eighteen rows kept for it.
const ORDER_ROWS = 72, WRITE_ROWS = 18, STRAIGHT_ROWS = 6;
const GIGABYTE = 1024 ** 3, MEGABYTE = 1024 ** 2;

const historyRows = (shop) => journalRows(shop.world.directory).history.length;
const since = (shop, before) => { const { signed, sent } = shop.counts(); return { signed: signed - before.signed, sent: sent - before.sent }; };
const setAside = (report) => report.stores.map(({ rowsSetAside, bytesSetAside }) => ({ rows: rowsSetAside, bytes: bytesSetAside }));
const minus = (left, right) => left.map((store, at) => ({ rows: store.rows - right[at].rows, bytes: store.bytes - right[at].bytes }));

// A shop whose clock moves. After a refused confirmation the seller waits ten minutes, and twice as long after each further one:
// `waitAfter(stops)` lets the wait after the write's stop number `stops` pass. The node is of a build that names its reference block
// rule, since the seller confirms the kept bytes of a stopped write again only there.
async function clockedShop(t, manualOperator) {
  let at = T0;
  const node = Object.assign(replayNode(), { version: '1.0.0-rc.33', room10: true });
  const shop = await roomShop(t, { node, manualOperator, options: { ...windowDeployment(t), clock: { now: () => at } } });
  return { shop, waitAfter: (stops) => { at += 600_000 * 2 ** (stops - 1); } };
}

// A first broadcast (no refused confirmation) can still have one exact
// resend after a drop within the signed window.
function dropShop(t, options) {
  const node = Object.assign(replayNode(), { version: '1.0.0-rc.33', room10: true });
  return roomShop(t, { ...options, node, options: windowDeployment(t), afterCommitmentSeed: dueDrop });
}

// The rows and bytes the records in `rows` that belong to one write take, per store, given what was stored before it.
function written(before, after) {
  const fresh = (store) => after[store].filter(({ key }) => !before[store].some((row) => row.key === key) && !/^(?:demo\/wallet|devnet\/(?:native-wallet|signer-reservation))\//.test(key));
  return ['history', 'native', 'artifact'].map((store) => ({ rows: fresh(store).length, bytes: fresh(store).reduce((sum, { bytes }) => sum + bytes, 0) }));
}

for (const deliveryEvidence of [false, true]) {
  test(`every kind of write stays inside the room kept for it, straight and sent twice${deliveryEvidence ? ', with delivery evidence on' : ''}`, async (t) => {
    const shop = deliveryEvidence ? await roomShop(t, { deliveryEvidence }) : await dropShop(t), { world } = shop;
    // What the seller keeps for each kind, read from its own account while an accepted order gives its slots back unused.
    const nothing = setAside(shop.report());
    assert.equal(shop.accept(1), true);
    const whole = setAside(shop.report());
    shop.returned(1, PATHS.context);
    const vetDone = setAside(shop.report());
    shop.returned(1, PATHS.commitments);
    const committed = setAside(shop.report());
    shop.finish(1);
    assert.deepEqual(setAside(shop.report()), nothing, 'a finished order keeps nothing');
    const vets = minus(whole, vetDone), kept = { buyerVet: vets.map(({ rows, bytes }) => ({ rows: rows / 2, bytes: bytes / 2 })), commitment: minus(vetDone, committed) };
    kept.sellerVet = kept.buyerVet;
    const paid = minus(committed, nothing);
    if (!deliveryEvidence) kept.delivery = paid;

    const largest = await jobRecords(world.signer, jobId(2));
    const inside = async (name, record, room, passes, how) => {
      const before = journalRows(world.directory);
      const answer = await shop.publishRecord(record, how);
      assert.equal(answer.status, 'present', `${name}: ${answer.message ?? answer.code ?? answer.reason}`);
      const used = written(before, journalRows(world.directory));
      assert.deepEqual(used.map(({ rows }) => rows), how?.twice ? [2 * STRAIGHT_ROWS, 1, 2] : [STRAIGHT_ROWS, 1, 1], `${name}: rows written`);
      for (const [at, store] of ['history', 'native', 'artifact'].entries()) {
        assert.ok(used[at].rows <= room[at].rows, `${name}: ${used[at].rows} ${store} rows of ${room[at].rows}`);
        // One straight write takes at most its share: a third of the bytes kept for an order's write, half of a Listing's history bytes.
        const share = how?.twice ? room[at].bytes : room[at].bytes / (store === 'history' ? passes : 3);
        assert.ok(used[at].bytes <= share, `${name}: ${used[at].bytes} ${store} bytes of ${share}`);
      }
    };
    if (deliveryEvidence) {
      // The delivery's room is known from the run without delivery evidence; here the rest of the paid order's room is the evidence's.
      const plain = await roomShop(t);
      const empty = setAside(plain.report());
      plain.accept(1);
      plain.returned(1, PATHS.context);
      plain.returned(1, PATHS.commitments);
      kept.evidence = minus(paid, minus(setAside(plain.report()), empty));
      await inside('evidence', largest.evidence, kept.evidence, 3);
      await inside('evidence sent twice', (await jobRecords(world.signer, jobId(3))).evidence, kept.evidence, 3, { twice: true });
      return;
    }
    const again = await jobRecords(world.signer, jobId(3));
    for (const name of ['buyerVet', 'sellerVet', 'commitment', 'delivery']) {
      assert.equal(kept[name][0].rows, WRITE_ROWS, `${name}: history rows kept`);
      await inside(name, largest[name], kept[name], 3);
      await inside(`${name} sent twice`, again[name], kept[name], 3, { twice: true });
    }
    // A Listing's room is held from the start of its publication: what it used so far plus what is still set aside for it.
    const before = journalRows(world.directory), idle = setAside(shop.report());
    await shop.missingListing({ size: 'largest', listingId: 'TEST-largest' });
    const used = written(before, journalRows(world.directory)), left = minus(setAside(shop.report()), idle);
    const listing = used.map(({ rows, bytes }, at) => ({ rows: rows + left[at].rows, bytes: bytes + left[at].bytes }));
    assert.deepEqual(listing.map(({ rows }) => rows), [12, 1, 2], 'the rows kept for a Listing');
    assert.ok(used[0].bytes <= listing[0].bytes / 2 && used[1].bytes <= listing[1].bytes / 3 && used[2].bytes <= listing[2].bytes / 3, JSON.stringify({ used, listing }));
  });
}

test('an order accepted earlier is delivered however many later orders ask for room', async (t) => {
  const shop = await roomShop(t, { limits: { maxRecords: 120 } });
  assert.equal(shop.accept(1), true);
  await shop.prepare(1);
  for (let index = 2; index <= 7; index += 1) {
    if (!shop.accept(index)) continue;
    for (const name of ['buyerVet', 'sellerVet', 'commitment']) await shop.write(index, name);
  }
  const before = shop.counts();
  assert.equal((await shop.deliver(1)).status, 'present');
  assert.deepEqual(since(shop, before), { signed: 1, sent: 1 });
});

for (const [label, how, accepted, rows] of [['straight', {}, 4, 96], ['with every write sent twice', { twice: true }, 3, 144]]) {
  test(`every accepted order is delivered in reverse order, ${label}, and the next new order is refused before anything is signed`, async (t) => {
    const shop = await (how.twice ? dropShop : roomShop)(t, { limits: { maxRecords: 200 } }), open = [];
    for (let index = 1; index <= 12 && shop.accept(index); index += 1) { await shop.prepare(index, how); open.push(index); }
    assert.equal(open.length, accepted, 'orders accepted');
    const before = shop.counts();
    assert.equal(shop.accept(20), false, 'the next new order is refused');
    assert.deepEqual(since(shop, before), { signed: 0, sent: 0 });
    for (const index of open.reverse()) assert.equal((await shop.deliver(index, how)).status, 'present', `order ${index} is delivered`);
    assert.deepEqual(since(shop, before), { signed: accepted, sent: how.twice ? 2 * accepted : accepted });
    assert.equal(historyRows(shop), rows);
  });
}

test('the room kept for an order is the same before and after a restart at every stage', async (t) => {
  const { shop, waitAfter } = await clockedShop(t), kept = [];
  const sameAfterRestart = async (stage) => {
    const { stores, ordersFit } = shop.report();
    await shop.restart();
    const again = shop.report();
    assert.deepEqual({ stores: again.stores, ordersFit: again.ordersFit }, { stores, ordersFit }, stage);
    kept.push(stores[0].rowsSetAside);
  };
  await sameAfterRestart('no order');
  shop.accept(1);
  await sameAfterRestart('accepted');
  await shop.write(1, 'buyerVet');
  await sameAfterRestart('one Vet record');
  await shop.write(1, 'sellerVet');
  shop.returned(1, PATHS.context);
  await sameAfterRestart('both Vet records');
  await shop.write(1, 'commitment', { stop: true });
  await sameAfterRestart('a commitment stopped at its last check');
  waitAfter(1);
  await shop.write(1, 'commitment');
  shop.returned(1, PATHS.commitments);
  await sameAfterRestart('the commitment');
  await shop.write(1, 'delivery', { stop: true });
  await sameAfterRestart('a delivery stopped at its last check');
  waitAfter(1);
  assert.equal((await shop.deliver(1)).status, 'present');
  await sameAfterRestart('delivered');
  assert.deepEqual(kept, [0, 72, 66, 36, 33, 18, 15, 0]);
});

test('a write and its resend go out only when all their rows fit, and are never left signed and unsent', async (t) => {
  const shop = await roomShop(t);
  shop.accept(1);
  await shop.prepare(1);
  shop.accept(2);
  await shop.prepare(2);
  for (let free = 0; free < STRAIGHT_ROWS; free += 1) {
    await shop.restart({ maxRecords: historyRows(shop) + free });
    const before = shop.counts(), rows = journalRows(shop.world.directory);
    const refused = await shop.write(1, 'delivery');
    assert.deepEqual([refused.status, refused.code], ['refused', JOURNAL_FULL], `${free} free rows: ${refused.message ?? refused.reason}`);
    assert.deepEqual(since(shop, before), { signed: 0, sent: 0 }, `${free} free rows`);
    assert.deepEqual(journalRows(shop.world.directory), rows, `${free} free rows: nothing was stored`);
  }
  await shop.restart({ maxRecords: historyRows(shop) + STRAIGHT_ROWS });
  const straight = shop.counts();
  assert.equal((await shop.write(1, 'delivery')).status, 'present', 'six free rows');
  assert.deepEqual(since(shop, straight), { signed: 1, sent: 1 });

  // A resend signs no transaction: it sends the kept bytes, so the node's confirmations are counted too.
  await shop.restart({});
  await shop.missingDelivery(2);
  for (const free of [0, 5]) {
    await shop.restart({ maxRecords: historyRows(shop) + free });
    const before = shop.counts(), rows = historyRows(shop), confirms = shop.world.node.confirms.length;
    assert.equal((await shop.write(2, 'delivery')).code, JOURNAL_FULL, `${free} free rows for a resend`);
    assert.deepEqual([since(shop, before), historyRows(shop), shop.world.node.confirms.length], [{ signed: 0, sent: 0 }, rows, confirms]);
  }
  await shop.restart({ maxRecords: historyRows(shop) + STRAIGHT_ROWS });
  const resend = shop.counts();
  await shop.write(2, 'delivery');
  assert.deepEqual(since(shop, resend), { signed: 0, sent: 1 }, 'six free rows: the kept bytes are sent again');
});

test('a Listing never takes room kept for an open order', async (t) => {
  // One order's room and one row less than a Listing needs beside it.
  const shop = await dropShop(t, { limits: { maxRecords: ORDER_ROWS + 11 } });
  shop.accept(1);
  assert.equal((await shop.listing()).code, JOURNAL_FULL);
  assert.deepEqual(shop.counts(), { signed: 0, sent: 0 });
  await shop.restart({ maxRecords: ORDER_ROWS + 12 });
  assert.equal((await shop.listing()).status, 'present');
  await shop.prepare(1, { twice: true });
  assert.equal((await shop.deliver(1, { twice: true })).status, 'present');
});

for (const short of ['history', 'native', 'artifact']) {
  test(`a journal short of ${short} rows refuses a new order and a Listing and still delivers the open order`, async (t) => {
    const shop = await roomShop(t);
    shop.accept(1);
    await shop.prepare(1);
    const report = shop.report().stores, maxRecords = 200;
    // Every row of this store that is neither used nor kept for the open order is taken.
    const store = report.find((entry) => entry.store === short);
    await shop.fill(short, maxRecords - store.rowsUsed - store.rowsSetAside, { messages: true });
    await shop.restart({ maxRecords });
    const before = shop.counts();
    assert.equal(shop.accept(2), false);
    assert.equal(shop.report().short, short);
    assert.equal((await shop.listing()).code, JOURNAL_FULL);
    assert.deepEqual(since(shop, before), { signed: 0, sent: 0 });
    assert.equal((await shop.deliver(1, { twice: true })).status, 'present');
  });
}

test('a new order leaves room for the wallet\'s own rows before they are written', async (t) => {
  // The rows of one order in the store, and the wallet's own that are overwritten in place.
  for (const [store, orderRows, ownRows] of [['native', 4, 2], ['artifact', 8, 1]]) {
    const maxRecords = 100, shop = await roomShop(t, { limits: { maxRecords } });
    await shop.fill(store, maxRecords - orderRows - ownRows);
    assert.equal(shop.fits(), true, store);
    await shop.fill(store, 1);
    assert.equal(shop.accept(1), false, store);
    assert.equal(shop.report().short, store);
  }
});

test('too little free disk space refuses a new order and a write before anything is signed', async (t) => {
  const shop = await roomShop(t), { statfsSync } = fs;
  shop.accept(1);
  const freeDisk = (bytes) => { fs.statfsSync = () => ({ bavail: bytes, bsize: 1 }); syncBuiltinESMExports(); };
  t.after(() => { fs.statfsSync = statfsSync; syncBuiltinESMExports(); });
  freeDisk(GIGABYTE);
  assert.equal(shop.fits(), true);
  freeDisk(64 * MEGABYTE);
  assert.equal(shop.accept(2), false);
  assert.equal(shop.report().short, 'disk');
  assert.equal((await shop.write(1, 'buyerVet')).status, 'present', 'an open order goes on');
  freeDisk(8 * MEGABYTE - 1);
  const before = shop.counts();
  assert.equal((await shop.write(1, 'sellerVet')).code, JOURNAL_FULL);
  assert.deepEqual(since(shop, before), { signed: 0, sent: 0 });
  freeDisk(8 * MEGABYTE);
  assert.equal((await shop.write(1, 'sellerVet')).status, 'present');
});

test('payment evidence of a paid order is accepted when no free room is left, and a new order is refused before anything is signed', async (t) => {
  // Three open orders with their commitments made: eighteen rows used and eighteen kept for each, which is the limit.
  const shop = await roomShop(t), { world } = shop;
  for (const index of [1, 2, 3]) { shop.accept(index); await shop.prepare(index); }
  await shop.restart({ maxRecords: 3 * 2 * WRITE_ROWS });
  const evidenceOf = async (label) => {
    const before = shop.counts();
    const answer = await evidenceAt(world.session.paymentEvidence, evidenceInput({ wallet: world.session }, label));
    assert.deepEqual(since(shop, before), { signed: 1, sent: 1 }, `the payment evidence ${label} is signed and sent once: ${JSON.stringify(answer)}`);
  };
  const refused = shop.counts();
  assert.equal(shop.accept(4), false, 'a new order is refused');
  assert.deepEqual(since(shop, refused), { signed: 0, sent: 0 });
  await evidenceOf('a');
  await evidenceOf('b');
  // A signature with no send, as a Vet record's or a presentation's, adds no row and is made too.
  let signed = 0;
  await signInPass({ runCreate: world.port.runCreate, operationId: 'TEST-vet-signature', lane: `job-${jobId(1)}`, operationClass: 'job-create', currentAuthorization: () => true },
    (bytes) => { signed += 1; return world.signer.signBytes(bytes); }, Buffer.from('TEST-vet-record'));
  assert.equal(signed, 1);
  await shop.restart();
  await evidenceOf('c');
  assert.equal(shop.accept(4), false, 'a new order is still refused');
  for (const index of [1, 2, 3]) {
    const before = shop.counts();
    assert.equal((await shop.deliver(index)).status, 'present', `order ${index} is delivered`);
    assert.deepEqual(since(shop, before), { signed: 1, sent: 1 });
  }
});

test('a Listing with room for its write but not for its resend is refused before it is stored and before the operator is asked', async (t) => {
  let asked = 0;
  const shop = await roomShop(t, { limits: { maxRecords: 11 }, manualOperator: () => { asked += 1; return true; } });
  assert.equal((await shop.listing()).code, JOURNAL_FULL);
  assert.deepEqual([asked, shop.counts(), journalRows(shop.world.directory)], [0, { signed: 0, sent: 0 }, { history: [], native: [], artifact: [] }]);
  await shop.restart({ maxRecords: 12 });
  assert.equal((await shop.listing()).status, 'present');
  assert.deepEqual([asked, shop.counts()], [1, { signed: 1, sent: 1 }]);
});

test('a Listing that is missing on the chain keeps its room while orders are accepted, and its resend blocks no delivery', async (t) => {
  // Six rows used and six kept for the Listing, and one order's room.
  const shop = await dropShop(t, { manualOperator: () => true, limits: { maxRecords: 12 + ORDER_ROWS } }), { node } = shop.world, answers = node.reply;
  const { hash } = await shop.missingListing();
  await dueDrop(shop.world, hash);
  await shop.restart({ maxRecords: 12 + ORDER_ROWS - 1 });
  assert.equal(shop.accept(1), false, 'an order never takes the Listing\'s room');
  await shop.restart({ maxRecords: 12 + ORDER_ROWS });
  assert.equal(shop.accept(1), true);
  assert.equal(shop.accept(2), false);
  // The order's first write settles the wallet's lane: it sends the Listing again, and then the chain has it.
  const missing = node.reply, before = shop.counts();
  node.reply = (row) => {
    if (row.body?.params?.[0]?.extra !== 'broadcastTx') return missing(row);
    node.reply = answers;
    return answers?.(row);
  };
  await shop.prepare(1);
  assert.equal((await shop.deliver(1)).status, 'present');
  assert.deepEqual(since(shop, before), { signed: 4, sent: 5 }, 'four writes and the Listing\'s one resend');
});

// Two paid orders whose commitments are made, and a limit of just their room. Order 1's delivery then stops at its last check five
// times, with the same bytes each time: fifteen rows, so one more pass would go past the eighteen kept for it.
async function stoppedFiveTimes(t) {
  const { shop, waitAfter } = await clockedShop(t, () => true);
  for (const index of [1, 2]) { shop.accept(index); await shop.prepare(index); }
  const limit = historyRows(shop) + 2 * WRITE_ROWS;
  await shop.restart({ maxRecords: limit });
  keepClosedBlocks(shop.world.node);
  const beforeStops = shop.counts();
  for (let stops = 1; stops <= 5; stops += 1) { await shop.write(1, 'delivery', { stop: true }); waitAfter(stops); }
  assert.equal(historyRows(shop), limit - 2 * WRITE_ROWS + 15);
  assert.deepEqual(since(shop, beforeStops), { signed: 1, sent: 0 });
  return { shop, limit, waitAfter };
}

function keepClosedBlocks(node) {
  // The default replay node lists every applied hash in every block. Keep
  // closed blocks unchanged when the next order's replacement lands.
  const prior = node.reply;
  node.blockOf = tx => tx.content.reference_block === 1 ? 1 : tx.content.reference_block + 1;
  node.reply = row => {
    const call = row.body?.params?.[0];
    if (call?.extra === 'broadcastTx') node.head = Math.max(node.head, node.blockOf(call.data.response.data.transaction));
    if (call?.message !== 'getBlockByNumber' || !call.data.blockNumber) return prior?.(row);
    const block = scriptedNode();
    block.applied = new Map([...node.applied].filter(([, tx]) => node.blockOf(tx) === call.data.blockNumber));
    return block.fetch(row.url, { body: JSON.stringify(row.body) });
  };
}

// Use all eighteen rows of one write: two stops, one lost first dispatch and one replacement.
async function recoverWithEveryRow(shop, waitAfter, name) {
  const write = () => name === 'delivery' ? shop.deliver(2) : shop.write(2, name);
  const { node } = shop.world, start = shop.counts();
  for (let stops = 1; stops <= 2; stops += 1) {
    const stopped = await shop.write(2, name, { stop: true });
    assert.equal(stopped.status, 'indeterminate', JSON.stringify(stopped));
    assert.deepEqual(since(shop, start), { signed: 1, sent: 0 }, JSON.stringify(stopped));
    waitAfter(stops);
  }
  const control = losingNode(shop.world);
  const first = node.confirms.at(-1);
  assert.equal((await write()).status, 'indeterminate');
  assert.deepEqual(node.broadcasts.slice(start.sent), [first]);
  control.next = 'lands';
  waitAfter(3);
  const saved = await shop.world.session.transport.journal.get('devnet/native-transfer/' + first.hash);
  assert.equal(saved.storageWriteReopened, true);
  // Even a positive drop cannot authorize a second send after reopening.
  const unknown = node.reply;
  showDrop(node, first.hash);
  assert.equal((await write()).status, 'indeterminate');
  assert.deepEqual(since(shop, start), { signed: 1, sent: 1 });
  node.reply = unknown;
  const reference = first.content.reference_block;
  for (node.head of [reference + 11, reference + 26]) {
    const answer = await write();
    assert.equal(answer.status, 'indeterminate', JSON.stringify(answer));
    assert.deepEqual(since(shop, start), { signed: 1, sent: 1 });
  }
  node.head = reference + 27;
  const answer = await write();
  assert.equal(answer.status, 'present', JSON.stringify(answer));
  assert.deepEqual(since(shop, start), { signed: 2, sent: 2 });
  const replacement = node.broadcasts.at(-1);
  assert.notEqual(replacement.hash, first.hash);
  assert.equal(replacement.content.nonce, first.content.nonce);
  assert.deepEqual(replacement.content.data, first.content.data);
}

test('a lost Listing and a reopened commitment each need their own proof before one replacement beside two orders', async t => {
  const { shop, waitAfter } = await clockedShop(t, () => true);
  const { node } = shop.world, original = node.reply;
  await shop.missingListing();
  await shop.restart({ maxRecords: 12 + 2 * ORDER_ROWS });
  assert.equal(shop.accept(1), true);
  assert.equal(shop.accept(2), true);
  assert.equal(shop.accept(3), false);
  node.reply = original;
  keepClosedBlocks(node);
  losingNode(shop.world, { next: 'lands' });
  for (node.head of [12, 27]) {
    assert.equal((await shop.listing()).status, 'indeterminate');
    assert.deepEqual(shop.counts(), { signed: 1, sent: 1 });
  }
  node.head = 28;
  const listed = await shop.listing();
  assert.equal(listed.status, 'present', JSON.stringify(listed));
  assert.deepEqual(shop.counts(), { signed: 2, sent: 2 });
  const [lost, replacement] = node.broadcasts;
  assert.notEqual(replacement.hash, lost.hash);
  assert.deepEqual(replacement.content.data, lost.content.data);
  assert.equal(historyRows(shop), 12);
  await shop.prepare(1);
  for (const name of ['buyerVet', 'sellerVet']) assert.equal((await shop.write(2, name)).status, 'present');
  for (const path of [PATHS.context, PATHS.proposals]) shop.returned(2, path);
  const before = historyRows(shop);
  await recoverWithEveryRow(shop, waitAfter, 'commitment');
  assert.equal(historyRows(shop) - before, WRITE_ROWS);
  shop.returned(2, PATHS.commitments);
  for (const index of [2, 1]) assert.equal((await shop.deliver(index)).status, 'present');
  assert.deepEqual(shop.counts(), { signed: 11, sent: 11 });
});

// The seller has proved the order unpaid. Model that caller's saved mark and
// returned slots here, after the wallet itself proved and replaced the lost CREATE.
async function unpaidShop(t, lost) {
  let at = T0;
  const node = Object.assign(replayNode(), { version: '1.0.0-rc.33', room10: true });
  const shop = await roomShop(t, { node, deliveryEvidence: true, manualOperator: () => true,
    options: { ...windowDeployment(t), clock: { now: () => at } } });
  const { world } = shop, empty = journalRows(world.directory), idle = shop.report();
  assert.equal(shop.accept(1), true);
  const need = minus(setAside(shop.report()), setAside(idle));
  assert.deepEqual(need.map(store => store.rows), [90, 5, 10]);
  keepClosedBlocks(node);
  for (const name of ['buyerVet', 'sellerVet', 'commitment']) {
    const write = () => shop.write(1, name);
    if (name === lost) {
      const control = losingNode(world);
      const first = await write();
      assert.equal(first.status, 'indeterminate', JSON.stringify(first));
      control.next = 'lands';
      at += 600_000;
      await passWindow(node, async () => {
        const closing = await write();
        assert.equal(closing.status, 'indeterminate', JSON.stringify(closing));
      });
    }
    const answer = await write();
    assert.equal(answer.status, 'present', JSON.stringify(answer));
    if (name === 'sellerVet') for (const route of [PATHS.context, PATHS.proposals]) shop.returned(1, route);
  }
  shop.returned(1, PATHS.commitments);
  const writes = lost ? 4 : 3;
  assert.deepEqual(shop.counts(), { signed: writes, sent: writes });
  const artifacts = world.session.artifactJournal;
  const [key, row] = (await artifacts.entries()).find(([, value]) => value.input?.artifactKind === 'FinalityCommitmentRecord');
  const proof = { scope: sha256Hex(jobId(1)), closingBlock: { number: 200, hash: node.blockHash(200), account: 1,
    build: '1.0.0-rc.33 [[true,null],[null,null]]' }, head: 216, first: 1, last: 1 };
  await artifacts.put(key, { ...row, unpaidClose: { ...proof, digest: sha256Hex(canonicalize(proof)) } });
  shop.finish(1);
  const measure = () => written(empty, journalRows(world.directory));
  t.diagnostic('room ' + JSON.stringify({ lost, need, idle: idle.stores, before: measure(), active: shop.report().stores }));
  return { shop, world, measure };
}

async function unpaidPass(world, current) {
  const { transport, artifactJournal: artifacts } = world.session;
  let result, failure;
  const sweep = commitmentSweep(artifacts, async (key, row) => {
    try {
      result = await compactUnpaidDispatch({ transport, artifacts, key, row, seller: world.signer.claim,
        buyer: buyer.claim, owner: row.signedProjection.content.from, current });
    } catch (error) { failure = error; }
  }, new Map());
  await sweep(false);
  if (failure) throw failure;
  return result;
}

async function savedOrder(world) {
  const { transport, artifactJournal } = world.session;
  const source = transport.journal;
  for (const journal of [source, artifactJournal]) assert.ok(journal.usage(() => null).rows.every(row => !row.archived));
  return { entries: await source.entries(), artifacts: await artifactJournal.entries() };
}

for (const lost of [null, 'commitment', 'sellerVet']) {
  test(`an unpaid order${lost ? ' with a replaced ' + lost : ''} keeps only the necessary passes, also after both journals reopen`, async t => {
    const { shop, world, measure } = await unpaidShop(t, lost);
    const before = await savedOrder(world), counts = shop.counts(), room = shop.report().stores;
    const retained = lost ? 12 : 6;
    assert.equal(room[0].rowsUsed, retained + 12);
    const original = before.artifacts.find(([, row]) => row.supersedes);
    assert.equal(!!original, !!lost);
    const keep = ([key, record]) => !key.startsWith('eb/') || record.operationId === original?.[0];
    for (const restart of [false, true]) {
      if (restart) await shop.restart();
      let checked = 0;
      assert.equal(await unpaidPass(world, () => { checked++; return false; }), false);
      assert.equal(checked, 1, 'stopped at the final check before commit');
      assert.deepEqual(await savedOrder(world), before);
      assert.deepEqual(shop.report().stores, room);
    }
    assert.equal(await unpaidPass(world, () => true), true);
    const after = await savedOrder(world), reduced = shop.report().stores;
    t.diagnostic('shortened ' + JSON.stringify({ lost, after: measure(), active: reduced }));
    assert.equal(reduced[0].rowsUsed, retained);
    assert.equal(reduced[0].rowsFree, room[0].rowsFree + 12);
    assert.deepEqual(reduced.slice(1), room.slice(1));
    assert.deepEqual(after.artifacts, before.artifacts);
    assert.deepEqual(after.entries.filter(keep), before.entries.filter(keep));
    for (const restart of [false, true]) {
      if (restart) await shop.restart();
      assert.equal(await unpaidPass(world, () => assert.fail('already shortened')), true);
      const saved = await savedOrder(world);
      assert.deepEqual(saved, after);
      assert.deepEqual(shop.report().stores, reduced);
      const readSigned = signedHistoryReader([...saved.entries, ...saved.artifacts]);
      const history = id => saved.entries.filter(([key, row]) => key.startsWith('eb/') && row.operationId === id)
        .map(([key, facts]) => ({ key, facts }));
      for (const [key, row] of saved.artifacts.filter(([key]) => key.startsWith('demo/artifact/'))) {
        const operation = row.supersedes ? 'demo/replacement/' + row.supersedes.hash : key;
        const passes = history(operation);
        assert.deepEqual(passes.map(({ facts }) => facts.state), ['signed', 'observed']);
        assert.deepEqual(readSigned(passes[0].facts), row.signedProjection);
        assert.equal(passes[1].facts.audit.hash, row.hash);
        if (!row.supersedes) continue;
        const old = new Map(saved.entries).get('devnet/native-transfer/' + row.supersedes.hash);
        assert.equal(history(key).length, 6);
        const reference = historyFor(history(key), readSigned, old.signedTransaction, key, old.networkBinding);
        assert.equal(fullWindowEnd(old, reference), true);
      }
      assert.deepEqual(shop.counts(), counts);
    }
  });
}

test('a replaced CREATE without its full closing proof keeps all four histories across reopen', async t => {
  const { shop, world } = await unpaidShop(t, 'commitment');
  const { artifacts } = await savedOrder(world);
  const prior = artifacts.find(([, row]) => row.supersedes)[1].supersedes;
  const key = 'devnet/native-transfer/' + prior.hash;
  const old = await world.session.transport.journal.get(key);
  const number = old.signedTransaction.content.reference_block + EXECUTION_WINDOW_BLOCKS - 1;
  for (const change of [
    { closing: { block: old.closing.block } },
    { closing: { ...old.closing, block: { ...old.closing.block, number } }, failure: { ...old.failure, blockNumber: number } },
    { storageWriteReferenceBlock: old.closing.block.number },
  ]) {
    await world.session.transport.journal.put(key, { ...old, ...change });
    const before = await savedOrder(world), room = shop.report().stores;
    assert.equal(room[0].rowsUsed, 24);
    for (const restart of [false, true]) {
      if (restart) await shop.restart();
      assert.equal(await unpaidPass(world, () => assert.fail('cannot commit without proof')), false);
      assert.deepEqual(await savedOrder(world), before);
      assert.deepEqual(shop.report().stores, room);
    }
  }
});

test('an order whose write keeps stopping takes no room of another paid order', async (t) => {
  const { shop, limit, waitAfter } = await stoppedFiveTimes(t), before = shop.counts();
  assert.equal((await shop.write(1, 'delivery')).code, JOURNAL_FULL, 'its next pass is refused before it signs');
  assert.equal(shop.accept(3), false, 'a new order is refused');
  assert.deepEqual(since(shop, before), { signed: 0, sent: 0 });
  // The refused confirmation still owns the number. Let order 2 check
  // order 1's own closing block and keep waiting until the full proof.
  const { node } = shop.world, original = node.confirms.at(-1);
  losingNode(shop.world, { next: 'lands', unsent: original.hash });
  for (node.head of [12, 27]) {
    const blocked = await shop.write(2, 'delivery');
    assert.equal(blocked.status, 'indeterminate', JSON.stringify(blocked));
    assert.match(blocked.reason, new RegExp(original.hash));
    assert.deepEqual(since(shop, before), { signed: 0, sent: 0 });
  }
  node.head = 28;
  await recoverWithEveryRow(shop, waitAfter, 'delivery');
  assert.equal(historyRows(shop), limit - 3, 'only the three rows order 1 has left are free');
  const after = shop.counts();
  const short = await shop.write(1, 'delivery');
  assert.equal(short.code, JOURNAL_FULL, JSON.stringify(short));
  assert.deepEqual(since(shop, after), { signed: 0, sent: 0 });
});

test('an order past its own room goes ahead from free room alone, and another paid order keeps its own', async (t) => {
  const { shop, limit, waitAfter } = await stoppedFiveTimes(t);
  await shop.restart({ maxRecords: limit + 3 });
  const before = shop.counts(), retained = shop.world.node.confirms.at(-1);
  assert.equal((await shop.deliver(1)).status, 'present', 'three free rows beside its last three are a whole pass');
  assert.deepEqual(since(shop, before), { signed: 0, sent: 1 });
  assert.deepEqual(shop.world.node.broadcasts.at(-1), retained);
  await recoverWithEveryRow(shop, waitAfter, 'delivery');
  assert.equal(historyRows(shop), limit + 3);
});

test('a new order leaves room for one more pass of an open order whose write keeps stopping', async (t) => {
  const { shop, waitAfter } = await clockedShop(t);
  shop.accept(1);
  await shop.prepare(1);
  for (let stops = 1; stops <= 5; stops += 1) { await shop.write(1, 'delivery', { stop: true }); waitAfter(stops); }
  // Three of the eighteen rows are left, which is less than the six of a pass.
  const enough = historyRows(shop) + STRAIGHT_ROWS + ORDER_ROWS;
  await shop.restart({ maxRecords: enough - 1 });
  assert.equal(shop.accept(2), false);
  await shop.restart({ maxRecords: enough });
  assert.equal(shop.accept(2), true);
  assert.equal((await shop.deliver(1)).status, 'present');
});

test('the room a running pass has taken counts until the pass ends', async (t) => {
  const shop = await dropShop(t, { manualOperator: () => true }), { node } = shop.world, original = node.reply;
  // Lose one ordinary send and its single in-window resend. They use the full twelve rows.
  const { hash } = await shop.missingListing();
  await dueDrop(shop.world, hash);
  const missing = node.reply;
  node.reply = (row) => (row.body?.params?.[0]?.extra === 'broadcastTx'
    ? jsonResponse({ result: 200, response: null, require_reply: false, extra: { confirmationBlock: 2, lastBlockNumber: 1, published: true, hash, disposition: 'mempool' } }) : missing(row));
  assert.equal((await shop.listing()).status, 'indeterminate');
  assert.deepEqual(node.broadcasts.map(tx => tx.hash), [hash, hash]);
  assert.equal(historyRows(shop), 12);
  node.reply = original;
  losingNode(shop.world, { next: 'lands' });
  for (node.head of [12, 27]) {
    const held = await shop.listing();
    assert.equal(held.status, 'indeterminate', JSON.stringify(held));
    assert.deepEqual(shop.counts(), { signed: 1, sent: 2 });
  }
  node.head = 28;
  await shop.restart({ maxRecords: 12 + ORDER_ROWS + STRAIGHT_ROWS - 1 });
  assert.equal(shop.fits(), true, 'an order fits before the pass');
  let reached, release;
  const atConfirm = new Promise((resolve) => { reached = resolve; }), held = new Promise((resolve) => { release = resolve; }), answers = node.reply;
  node.reply = async (row) => {
    if (row.body?.params?.[0]?.extra === 'confirmTx') { reached(); await held; }
    return answers?.(row);
  };
  const pass = shop.listing({ stop: true });
  const early = await Promise.race([atConfirm, pass]);
  assert.equal(early, undefined, JSON.stringify(early));
  assert.equal(shop.accept(1), false, 'not while the pass may still write');
  release();
  const refused = await pass;
  node.reply = answers;
  assert.equal(shop.accept(1), true, 'the stopped pass gave its room back');
  const replacement = node.confirms.at(-1);
  assert.match(refused.reason, /confirm_rejected/);
  assert.notEqual(replacement.hash, hash);
  assert.deepEqual(replacement.content.data, node.broadcasts[0].content.data);
  assert.equal(replacement.content.nonce, node.broadcasts[0].content.nonce);
  assert.deepEqual(shop.counts(), { signed: 2, sent: 2 });
  losingNode(shop.world, { next: 'lands', unsent: replacement.hash });
  for (node.head of [39, 54]) {
    const held = await shop.write(1, 'buyerVet');
    assert.equal(held.status, 'indeterminate', JSON.stringify(held));
    assert.match(held.reason, new RegExp(replacement.hash));
    assert.deepEqual(shop.counts(), { signed: 2, sent: 2 });
  }
  node.head = 55;
  const open = await shop.write(1, 'buyerVet');
  assert.equal(open.status, 'present', JSON.stringify(open));
  await shop.prepare(1);
  assert.equal((await shop.deliver(1)).status, 'present');
  assert.deepEqual(shop.counts(), { signed: 6, sent: 6 });
});

test('a write whose room was taken while the operator decided is refused before it is signed', async (t) => {
  // Another writer of the same journal takes one row while the operator decides, so the pass asks again before it opens.
  const shop = await roomShop(t, { limits: { maxRecords: 12 }, manualOperator: async () => { await shop.fill('history', 1); return true; } });
  assert.equal((await shop.listing()).code, JOURNAL_FULL);
  assert.deepEqual(shop.counts(), { signed: 0, sent: 0 });
});

// Two paid orders whose commitments are made, and a limit of just their room. Order 1's delivery then stops at its last check five
// times, with the same bytes each time: fifteen rows, so one more pass would go past the eighteen kept for it.
async function stoppedFiveTimesWithLedger(t) {
  let at = T0, seller;
  const waitAfter = stops => { at += 600_000 * 2 ** (stops - 1); };
  const shop = await roomShop(t, { openWorld: async () => {
    seller = await openSignLineWorld(t, sellerFiles(t), { now: () => at, deployment: windowDeployment(t),
      script: node => {
        Object.assign(node, { version: '1.0.0-rc.33', room10: true });
        // The default scripted block lists every applied write. Later writes must not change earlier blocks.
        const fetch = node.fetch;
        node.fetch = async (url, init) => {
          const result = await fetch(url, init), call = JSON.parse(init?.body ?? 'null')?.params?.[0];
          if (call?.message !== 'getBlockByNumber' || call.data.blockNumber === 0) return result;
          const answer = await result.json(), block = answer.response;
          block.content.ordered_transactions = block.content.ordered_transactions.filter(hash => node.blockOf(node.applied.get(hash)) === block.number);
          return jsonResponse(answer);
        };
      } });
    return seller.world;
  } });
  for (const index of [1, 2]) {
    assert.equal(shop.accept(index), true);
    await seller.agree(jobId(index));
    await shop.prepare(index);
    await seller.pay(jobId(index));
  }
  const limit = historyRows(shop) + 2 * WRITE_ROWS;
  await shop.restart({ maxRecords: limit });
  for (let stops = 1; stops <= 5; stops += 1) { await shop.write(1, 'delivery', { stop: true }); waitAfter(stops); }
  assert.equal(historyRows(shop), limit - 2 * WRITE_ROWS + 15);
  assert.equal(openLines(shop.world.directory).length, 1);
  return { shop, limit, waitAfter };
}
// Order 2 uses all eighteen of its rows: four stops and the write. Its bytes are signed at the first stop and sent once.
async function deliverWithEveryRow(shop, waitAfter) {
  const first = shop.counts();
  for (let stops = 1; stops <= 4; stops += 1) { await shop.write(2, 'delivery', { stop: true }); waitAfter(stops); }
  assert.deepEqual(since(shop, first), { signed: 1, sent: 0 }, 'four stops sign once and send nothing');
  const before = shop.counts();
  assert.equal((await shop.deliver(2)).status, 'present', 'order 2 is delivered');
  assert.deepEqual(since(shop, before), { signed: 0, sent: 1 });
}

test('with the approval ledger and four stops, an order whose write keeps stopping takes no room of another paid order', async (t) => {
  const { shop, limit, waitAfter } = await stoppedFiveTimesWithLedger(t), before = shop.counts();
  assert.equal((await shop.write(1, 'delivery')).code, JOURNAL_FULL, 'its next pass is refused before it signs');
  assert.equal(shop.accept(3), false, 'a new order is refused');
  assert.deepEqual(since(shop, before), { signed: 0, sent: 0 });
  // Another transaction takes the number. That alone cannot free the first order's signature.
  const { node, directory } = shop.world, original = node.confirms.at(-1);
  const [line] = openLines(directory);
  spendNumber(node, original.content.from);
  losingNode({ node }, { next: 'lands', unsent: original.hash });
  await passWindow(node, async () => {
    const waiting = await shop.write(2, 'delivery');
    assert.equal(waiting.status, 'indeterminate', waiting.message ?? waiting.reason);
    assert.deepEqual(since(shop, before), { signed: 0, sent: 0 });
    assert.equal(openLines(directory)[0]?.reservationId, line.reservationId);
  });
  const nextBlock = ++node.head;
  node.blockOf = tx => tx.content.nonce > original.content.nonce ? nextBlock : 1;
  await deliverWithEveryRow(shop, waitAfter);
  assert.equal(node.broadcasts.at(-1).content.nonce, original.content.nonce + 1);
  assert.equal(historyRows(shop), limit - 3, 'only the three rows order 1 has left are free');
  const after = shop.counts();
  const final = await shop.write(1, 'delivery');
  assert.equal(final.code, JOURNAL_FULL, final.message ?? final.reason ?? 'which is not a whole pass');
  assert.equal(signLines(directory).ended.find(row => row.reservationId === line.reservationId)?.reason, 'never-executed');
  assert.deepEqual(since(shop, after), { signed: 0, sent: 0 });
});

test('with the approval ledger and four stops, an order past its own room goes ahead from free room alone, and another paid order keeps its own', async (t) => {
  const { shop, limit, waitAfter } = await stoppedFiveTimesWithLedger(t);
  await shop.restart({ maxRecords: limit + 3 });
  const before = shop.counts();
  assert.equal((await shop.deliver(1)).status, 'present', 'three free rows beside its last three are a whole pass');
  assert.deepEqual(since(shop, before), { signed: 0, sent: 1 }, 'the bytes of its first stop are sent');
  await deliverWithEveryRow(shop, waitAfter);
  assert.equal(historyRows(shop), limit + 3);
});
