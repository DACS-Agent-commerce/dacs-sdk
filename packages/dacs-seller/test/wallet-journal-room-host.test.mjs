// The room kept in the wallet journals as a buyer meets it over HTTP: the production seller host over the real wallet session, real
// journal files with a small limit and the scripted node. The world that builds the wallet is imported first, because it installs the
// client's hooks before any client module links.
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { journalRows, setJournalLimits } from './helpers/wallet-journal-room-world.mjs';
import { jsonResponse, ok } from './helpers/seller-node-wallet-world.mjs';

const { canonicalize, sha256Hex } = await import('@kynesyslabs/dacs');
const { DACS_SELLER_DISCOVERY_PATH, DACS_SELLER_HTTP_PATHS: PATHS } = await import('@kynesyslabs/dacs/wire');
const { classifySellerAnswer } = await import('../../dacs-client/src/dacs/seller-response-class.mjs');
const { deliverableAddress } = await import('../src/dacs/purchase-protocol.mjs');
const { SELLER_APPROVAL_LEDGER_FILE } = await import('../src/cli/config.mjs');
const { APPROVAL_LEDGER } = await import('./helpers/seller-wallet-session-world.mjs');
const { fetchAsHost } = await import('./helpers/listener-host.mjs');
const { PAST_LEASE_MS, resumeHostWorld, resumeJob } = await import('./helpers/seller-resume-host-world.mjs');

// One order of this host: five writes (it publishes delivery evidence) of six rows, each with eighteen rows kept for it. An order that
// is committed has used eighteen rows and keeps the thirty-six of its two last writes.
const ORDER_ROWS = 90, ORDER_ROWS_USED = 30, WRITE_ROWS_USED = 6, DELIVERY = deliverableAddress(resumeJob(1)), COMMITTED_ROWS_USED = 18, COMMITTED_ROWS_KEPT = 36;
const [A, B, C] = [1, 2, 3].map(resumeJob), HOUR = 3_600_000;
const READY = { ready: true, causes: [] }, NO_ROOM = { ready: false, causes: ['kit_capacity_drain'] };
const callOf = (row) => row.body?.params?.[0];

async function hostWithRoom(t, maxRecords, options) {
  t.after(() => setJournalLimits());
  setJournalLimits({ maxRecords });
  let session = null;
  const r = await resumeHostWorld(t, { ...options, afterFinalize: (input, members) => { ({ session } = input); return members; } }), get = (path) => fetchAsHost()(r.world.url + path);
  return Object.assign(r, {
    ready: async () => { const { ready, causes } = await (await get('/ready')).json(); return { ready, causes }; },
    // Whether the signed discovery document, verified as a buyer does, says the seller is ready.
    discoveryReady: async () => (await r.world.driver.http.verifyDiscovery(Buffer.from(await (await get(DACS_SELLER_DISCOVERY_PATH)).arrayBuffer()))).ready,
    // Everything the seller signed, was asked to approve, sent or stored so far; a journal row as its key and the hash of its value.
    state: () => ({ ...r.effects(), signed: r.world.trace.events().filter((event) => ['sign', 'approve', 'agent-sign'].includes(event)).length,
      files: readdirSync(r.files.dataDirectory, { recursive: true }).filter((name) => !/-(?:wal|shm|journal)$/.test(name)).sort(),
      rows: Object.values(journalRows(r.files.dataDirectory)).flat().map(({ key, value }) => `${key} ${sha256Hex(canonicalize(value))}`) }),
    accepted(jobId) {
      const db = new DatabaseSync(join(r.files.dataDirectory, 'transport', 'transport.sqlite'), { readOnly: true });
      try { return db.prepare('SELECT count(*) AS rows FROM kit_allocations WHERE jobId = ?').get(jobId).rows; } finally { db.close(); }
    },
    historyRows: () => { const { rowsUsed, rowsSetAside } = session.journalRoom.report().stores[0]; return { used: rowsUsed, kept: rowsSetAside }; },
    readAgreement: r.state,
    async reopen(rows) { setJournalLimits({ maxRecords: rows }); await r.restart(); },
    // Commits a new order and includes the buyer's transfer for it; r.payment(jobId) then sends its payment request.
    async commitAndPay(jobId) {
      assert.equal((await r.commit(jobId)).body.status, 'committed');
      Object.assign(r.job(jobId), await r.world.payShared([{ jobId }]));
    },
  });
}
// The refusal of a new order, as the seller answers it and as the buyer's own client reads it.
function refusedNewOrder({ signed, status, body }, path) {
  const { answerClass } = classifySellerAnswer({ signed, status, body }, { dispatched: true, path, newPurchase: true, continuation: false });
  assert.deepEqual([status, body.error, answerClass], [503, 'seller_not_ready', 'not-started'], JSON.stringify(body));
}

test('a new order without room is refused before anything is stored or signed, the open order goes on, and the same order goes through once there is room', async (t) => {
  // Room for one order beside the rows of a finished one.
  const r = await hostWithRoom(t, ORDER_ROWS + ORDER_ROWS_USED), { http } = r.world.driver;
  assert.deepEqual([await r.ready(), await r.discoveryReady()], [READY, true]);
  const early = await http.challenge(B);
  assert.equal(early.status, 200);
  await r.commitAndPay(A);
  assert.deepEqual([await r.ready(), await r.discoveryReady()], [NO_ROOM, false]);
  const before = r.state();
  refusedNewOrder(await http.context(B, early.body.sessionNonce), PATHS.context);
  refusedNewOrder(await http.challenge(C), PATHS.contextChallenge);
  assert.deepEqual(r.state(), before);
  assert.deepEqual([r.accepted(A), r.accepted(B), r.world.reservationCount(B), r.accepted(C)], [1, 0, 0, 0]);
  const delivered = await r.payment(A);
  assert.equal(delivered.status, 200, JSON.stringify(delivered.body));
  assert.equal(r.broadcasts(A, DELIVERY).length, 1);
  assert.deepEqual(await r.ready(), READY);
  assert.equal((await r.commit(B)).body.status, 'committed');
});

test('only unretired orders use room and every filed row stays readable across restart', async (t) => {
  const r = await hostWithRoom(t, ORDER_ROWS);
  assert.equal((await r.pay(A)).body.delivery.status, 'delivered');
  const { dataDirectory } = r.files;
  const signed = journalRows(dataDirectory).history;
  function slotsRetired() {
    const db = new DatabaseSync(join(dataDirectory, 'transport', 'transport.sqlite'), { readOnly: true });
    try {
      return db.prepare('SELECT 1 FROM kit_slot_retirements WHERE job = ? AND job_retired = 1 AND context_retired = 1').get(A) !== undefined;
    } finally { db.close(); }
  }
  // Keep the complete manual ledger at the seller's path for both readiness checks.
  copyFileSync(join(dataDirectory, APPROVAL_LEDGER), join(dataDirectory, SELLER_APPROVAL_LEDGER_FILE));
  assert.deepEqual([signed.length, await r.ready()], [ORDER_ROWS_USED, NO_ROOM]);
  assert.equal(slotsRetired(), false);
  assert.deepEqual(r.historyRows(), { used: ORDER_ROWS_USED, kept: 0 });
  const { orderRows, checkFiledRows } = await import('./helpers/filed-order-rows.mjs');
  const saved = orderRows(dataDirectory, [A]);
  assert.equal(saved.filter(row => row.history).length, ORDER_ROWS_USED);
  assert.equal(saved.filter(row => !row.history).length, 10);
  assert.ok(saved.every(row => !row.archived));
  r.clock.advance(2 * HOUR);
  assert.deepEqual(await r.ready(), READY);
  assert.equal(slotsRetired(), true);
  assert.deepEqual(r.historyRows(), { used: 0, kept: 0 });
  checkFiledRows(dataDirectory, [A], saved);
  for (const extra of [0, ORDER_ROWS_USED - 1, ORDER_ROWS_USED]) {
    await r.reopen(ORDER_ROWS + extra);
    assert.deepEqual([r.historyRows(), journalRows(dataDirectory).history], [{ used: 0, kept: 0 }, signed]);
    checkFiledRows(dataDirectory, [A], saved);
    assert.deepEqual(await r.ready(), READY);
  }
  // B's Agreement starts two hours after A's. Its commitment block must also
  // reflect that time for the Listing's deadline to cover the new Agreement.
  r.node.blockAt = r.clock.now();
  const next = await r.commit(B);
  assert.equal(next.body.status, 'committed', JSON.stringify(next.body));
  assert.equal(r.broadcasts(B).length, 1);
  copyFileSync(join(dataDirectory, APPROVAL_LEDGER), join(dataDirectory, SELLER_APPROVAL_LEDGER_FILE));
  // An open commitment consumes its own history and reserves the two remaining writes.
  for (const extra of [0, COMMITTED_ROWS_USED + COMMITTED_ROWS_KEPT - 1, COMMITTED_ROWS_USED + COMMITTED_ROWS_KEPT]) {
    await r.reopen(ORDER_ROWS + extra);
    assert.deepEqual(r.historyRows(), { used: COMMITTED_ROWS_USED, kept: COMMITTED_ROWS_KEPT });
    assert.deepEqual(await r.ready(), extra === COMMITTED_ROWS_USED + COMMITTED_ROWS_KEPT ? READY : NO_ROOM);
    checkFiledRows(dataDirectory, [A], saved);
  }
});

test('of two new orders at the same moment with room for one, one is accepted', async (t) => {
  const r = await hostWithRoom(t, ORDER_ROWS), { http } = r.world.driver, nonces = [];
  for (const jobId of [A, B]) nonces.push((await http.challenge(jobId)).body.sessionNonce);
  const answers = await Promise.all([A, B].map((jobId, at) => http.context(jobId, nonces[at])));
  assert.deepEqual(answers.map(({ status }) => status).sort(), [200, 503], JSON.stringify(answers.map(({ body }) => body.error)));
  refusedNewOrder(answers.find(({ status }) => status === 503), PATHS.context);
  assert.equal(r.accepted(A) + r.accepted(B), 1);
  assert.equal(r.effects().broadcastTx, 2, 'the accepted order\'s two Vet records');
});

// Node replies that take the order's Deliverable CREATE and do not show it. The first status read is a node error, which ends the seller's
// wait for it at once.
function deliveryNotShown() {
  let hash = null, reads = 0;
  return (row) => {
    const call = callOf(row), transaction = call?.extra === 'broadcastTx' ? call.data.response.data.transaction : null;
    if (transaction?.content?.data?.[1]?.metadata?.logicalAddress === DELIVERY) ({ hash } = transaction);
    if (hash === null || call?.data?.hash !== hash) return undefined;
    if (call.message === 'getTransactionStatus') return jsonResponse(reads++ === 0 ? { result: 503, response: 'TEST-unavailable', require_reply: false, extra: null } : ok({ state: 'unknown' }));
    return call.message === 'getTxByHash' ? jsonResponse({ result: 400, response: 'error', require_reply: false, extra: null }) : undefined;
  };
}

test('a paid order whose delivery is pending keeps its room after its session has ended and after a restart, and is delivered', async (t) => {
  let ended = false;
  // One row less than a new order needs beside the rows this order used and keeps.
  const r = await hostWithRoom(t, COMMITTED_ROWS_USED + COMMITTED_ROWS_KEPT + ORDER_ROWS - 1, { contextSessionState: ({ jobId }) => (ended && jobId === A ? 'settle-failed' : null) });
  const keepsItsRoom = async (when) => assert.deepEqual([r.accepted(A), r.historyRows(), await r.ready()],
    [1, { used: COMMITTED_ROWS_USED + WRITE_ROWS_USED, kept: COMMITTED_ROWS_KEPT - WRITE_ROWS_USED }, NO_ROOM], when);
  await r.commitAndPay(A);
  // Until the restart.
  r.world.addReply(deliveryNotShown());
  assert.equal((await r.payment(A)).status, 503);
  await keepsItsRoom('the delivery was sent and is not shown');
  r.clock.advance(PAST_LEASE_MS);
  const pending = await r.payment(A);
  assert.deepEqual([pending.status, pending.body.status, pending.body.delivery.status], [200, 'payment-evidenced', 'held']);
  await keepsItsRoom('the seller answered that the delivery is pending');
  ended = true;
  assert.equal((await r.readAgreement(A)).status, 200);
  await keepsItsRoom('its session has ended');
  await r.restart();
  await keepsItsRoom('after a restart');
  r.clock.advance(PAST_LEASE_MS);
  const delivered = await r.payment(A);
  assert.equal(delivered.status, 200, JSON.stringify(delivered.body));
  assert.deepEqual([r.broadcasts(A, DELIVERY).length, r.historyRows().kept, await r.ready()], [1, 0, READY]);
});

test('a committed order that the operator\'s reader calls ended keeps its room, and a buyer who paid in time and reports late gets the goods', async (t) => {
  let ended = false;
  // One row less than a new order needs beside the rows this order used and keeps.
  const r = await hostWithRoom(t, COMMITTED_ROWS_USED + COMMITTED_ROWS_KEPT + ORDER_ROWS - 1,
    { deadlineSecAfterCommit: 1800, contextSessionState: ({ jobId }) => (ended && jobId === A ? 'settle-failed' : null) });
  // The readiness check retires what it can, so the rows are read after it.
  const keepsItsRoom = async (when) => assert.deepEqual([await r.ready(), r.historyRows(), await r.ready()], [NO_ROOM, { used: COMMITTED_ROWS_USED, kept: COMMITTED_ROWS_KEPT }, NO_ROOM], when);
  await r.commitAndPay(A);
  ended = true;
  // The deadline and the retention windows are over: the seller looks at the ended orders for free places.
  r.clock.advance(2 * HOUR);
  await keepsItsRoom('while the seller looks for free places');
  await r.restart();
  await keepsItsRoom('after a restart');
  refusedNewOrder(await r.world.driver.http.challenge(B), PATHS.contextChallenge);
  const delivered = await r.payment(A);
  assert.equal(delivered.status, 200, JSON.stringify(delivered.body));
  assert.deepEqual([delivered.body.delivery.status, r.broadcasts(A, DELIVERY).length, r.historyRows().kept, await r.ready()], ['delivered', 1, 0, READY]);
});

test('the default seller keeps room for a paid delivery awaiting verification across restart', async t => {
  const r = await hostWithRoom(t, COMMITTED_ROWS_USED + COMMITTED_ROWS_KEPT + ORDER_ROWS - 1);
  await r.commitAndPay(A);
  r.world.addReply(deliveryNotShown());
  assert.equal((await r.payment(A)).status, 503);
  r.clock.advance(PAST_LEASE_MS);
  assert.equal((await r.payment(A)).body.delivery?.status, 'held');
  r.clock.advance(2 * HOUR);
  await r.restart();
  assert.deepEqual(r.historyRows(), { used: COMMITTED_ROWS_USED + WRITE_ROWS_USED, kept: COMMITTED_ROWS_KEPT - WRITE_ROWS_USED });
  assert.deepEqual(await r.ready(), NO_ROOM);
  await r.world.renewBuyer();
  assert.equal((await r.payment(A)).body.delivery?.status, 'delivered');
  assert.equal(r.broadcasts(A, DELIVERY).length, 1);
  assert.equal(r.historyRows().kept, 0);
  assert.deepEqual(await r.ready(), READY);
});

test('a late payment report uses its own delivery room beside another committed order', async t => {
  let ended = false;
  const pair = 2 * (COMMITTED_ROWS_USED + COMMITTED_ROWS_KEPT);
  const r = await hostWithRoom(t, pair + ORDER_ROWS - 1, {
    deadlineSecAfterCommit: 1800, contextSessionState: ({ jobId }) => ended && jobId === A ? 'settle-failed' : null,
  });
  await r.commitAndPay(A);
  const { includedAt, agreement } = r.job(A);
  assert.ok(includedAt < agreement.terms.deadline);
  ended = true;
  await r.restart();
  assert.deepEqual(r.historyRows(), { used: COMMITTED_ROWS_USED, kept: COMMITTED_ROWS_KEPT });
  assert.equal((await r.commit(B)).body.status, 'committed');
  r.clock.advance(2 * HOUR);
  assert.deepEqual(await r.ready(), NO_ROOM);
  assert.deepEqual(r.historyRows(), { used: 2 * COMMITTED_ROWS_USED, kept: 2 * COMMITTED_ROWS_KEPT });
  await r.world.renewBuyer();
  refusedNewOrder(await r.world.driver.http.challenge(C), PATHS.contextChallenge);
  assert.equal(r.accepted(C), 0);
  const delivered = await r.payment(A);
  assert.equal(delivered.body.delivery?.status, 'delivered', JSON.stringify(delivered.body));
  assert.equal(r.broadcasts(A, DELIVERY).length, 1);
  assert.deepEqual(r.historyRows(), { used: ORDER_ROWS_USED + COMMITTED_ROWS_USED, kept: COMMITTED_ROWS_KEPT });
  assert.deepEqual(await r.ready(), READY);
});

test('a seller that starts with full journals serves reads, refuses new orders, accepts payment evidence, signs no write it cannot finish, and delivers once there is room', async (t) => {
  const r = await hostWithRoom(t);
  await r.commitAndPay(A);
  await r.reopen(COMMITTED_ROWS_USED);
  assert.deepEqual([await r.ready(), await r.discoveryReady()], [NO_ROOM, false]);
  refusedNewOrder(await r.world.driver.http.challenge(B), PATHS.contextChallenge);
  assert.equal((await r.readAgreement(A)).status, 200);
  const before = r.effects();
  assert.equal((await r.payment(A)).status, 503);
  // The payment evidence of the paid order is the one record that is signed and sent; its delivery is not started.
  assert.deepEqual(r.effects(), { confirmTx: before.confirmTx + 1, broadcastTx: before.broadcastTx + 1 });
  assert.deepEqual([r.confirms(A, DELIVERY).length, r.historyRows().used], [0, COMMITTED_ROWS_USED]);
  await r.reopen(COMMITTED_ROWS_USED + COMMITTED_ROWS_KEPT);
  r.clock.advance(PAST_LEASE_MS);
  const delivered = await r.payment(A);
  assert.equal(delivered.status, 200, JSON.stringify(delivered.body));
  assert.deepEqual([r.confirms(A, DELIVERY).length, r.broadcasts(A, DELIVERY).length], [1, 1]);
});
