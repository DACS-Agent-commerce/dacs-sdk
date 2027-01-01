// A purchase whose payment the host's relay began and that never got further: which cancel closes and ends it, and what keeps it open
// with nothing written. Everything runs through the real purchase service, protocol, stores, wallet journal and native transport;
// closing-relay.mjs stands in for the host. Keys, the seller and the node are synthetic, and nothing leaves this machine.
import { BOUND_PIN_VERSION, NOW, confirmPayment, leasePayment, openPaymentRelay, sendPayment, signPayment } from './helpers/native-payment-relay.mjs'; // first: it installs the purchase-admission hook
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import './helpers/wire-client-fixture.mjs';
import { beginPayment, closePayment, signedLane } from './helpers/closing-relay.mjs';
import { networkInfoBeforeNonceFork, networkInfoWithoutHashRule, releaseNetworkInfo } from './helpers/network-info.mjs';
import { ownNetwork } from './helpers/own-network.mjs';
import { PAYEE, PAYER, passiveNativeWorld } from './helpers/passive-native-world.mjs';
import { createEphemeralWallet } from './fixtures/wallet.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';
import { inTransaction } from './helpers/sqlite-engine-floor.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld } = await import('./helpers/retained-native-lane-world.mjs');
const { decideWalletRelease, paymentToClose } = await import('../src/devnet-demo/issued-readback.mjs');
const { BUYER_CANCEL, finishPaymentClose } = await import('../src/dacs/protocol-purchases.mjs');
const { nativeWalletLaneKey } = await import('../src/wallet/devnet-native-transport.mjs');
const { OperationError } = await import('../src/client-errors.mjs');

const HELD = 'This payment is still unresolved. The wallet remains held.';
const detailsMissing = (id) => `Do not pay again. The saved details of this payment are missing, so it can't be checked here. It may have been sent. Your wallet stays held for this order. Contact the seller and give them this purchase ID: ${id}.`;
const OTHER = 'b2'.repeat(32), OTHER_WALLET = `0x${'c3'.repeat(32)}`;
const failureUnproven = (hash) => `Not cancelled: this payment, transaction ${hash}, failed on the chain, but either nothing proves that it is never applied again, or another `
  + 'write of this wallet is still open. The payment stays held and the wallet cannot start another purchase. No second payment is sent for this purchase.';
const PROOF = 'closed-before-signing';
const iso = (ms) => new Date(ms).toISOString();
const code = (expected) => (error) => error?.code === expected;
const uncertain = code('payment_recovery_uncertain');

// A payment handed to the wallet whose relay took the first signed step. `relay.read` and `relay.close` replace the host's reader and
// close while a test sets them, and `asked` lists every question the close got.
async function begun(t, options = {}) {
  const relay = { read: null, close: null }, asked = [];
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true, pinVersion: BOUND_PIN_VERSION, ownRpc: false, signedLane: (question) => (relay.read ?? signedLane)(w.db, question),
    closePayment: (question) => { asked.push(question); return (relay.close ?? closePayment)(w.db, question); }, ...options });
  const p = await w.issue('TEST-begun');
  beginPayment(w.db, p.operationId);
  const { transfer } = await signPayment(w, p);
  for (const name of Object.keys(LISTS)) await putList(w, name, []);
  return { w, p, relay, asked, transfer };
}
const cancel = (w, p) => w.service.cancel({ accountId: w.accountId, operationId: p.operationId });
const eventsOf = (w, p, type) => w.history(p).filter((event) => event.type === type);
const blocked = (w, why) => assert.rejects(w.handOff(`TEST-blocked-${blocks++}`, { createNonce: w.chainNonce }), code('unresolved_payment'), why);
let blocks = 0;

// The payer's three lists in the source's journal.
const LISTS = { claims: ['transfer-claims', 'transferClaims', 'native-transfer-claims/v1', 'claims'], refusals: ['refused-transfers', 'refusedTransfers', 'refused-native-transfers/v1', 'refusals'],
  cancelled: ['cancelled-payments', 'cancelledPayments', 'cancelled-native-payments/v2', 'transfers'] };
const listKey = (w, name) => `devnet/${LISTS[name][0]}/${JSON.stringify([w.native.source.pins.network, w.native.source.pins.chainIdentity, w.wallet.address])}`;
const listOf = (name, rows) => ({ [LISTS[name][1]]: `dacs-chatgpt-plugin/${LISTS[name][2]}`, [LISTS[name][3]]: rows });
const putList = (w, name, rows) => w.durable.put(listKey(w, name), listOf(name, rows));
const cancellations = async (w) => (await w.durable.get(listKey(w, 'cancelled'))).transfers;
const claimOf = (transfer, change) => ({ ...transfer, leaseId: 'TEST-lease', expiresAt: iso(NOW - 60_000), ...change });
const refusalOf = (transfer, change) => ({ ...transfer, gate: 'signature', refusedAt: iso(NOW - 60_000), ...change });
const cancellationOf = (transfer, operationId, change) => ({ ...transfer, operationId, cancelledAt: iso(NOW - 60_000), ...change });

// Every saved row: the purchase file, the relay's row and the wallet journal.
const stateOf = async (w) => JSON.stringify([w.rows(), w.table('TEST_relay'), await w.durable.entries()]);
// The cancel answers that the payment is unresolved, and the purchase as it is stored.
async function staysHeld(w, p, why) {
  const { cancelled, message, operation, ...more } = await cancel(w, p);
  assert.deepEqual([cancelled, message, more, operation], [false, HELD, {}, w.operation(p)], why);
}
async function waitsForJournal(w, p) {
  const before = w.operation(p);
  await assert.rejects(cancel(w, p), { code: 'purchase_store_failed', message: /saving.*held/i });
  assert.deepEqual(w.operation(p), before);
}
// The purchase is ended: one entry of the source, one confirmed close and one end, and the next purchase is handed out.
async function endedOnce(w, p, why) {
  assert.equal(w.operation(p).status, 'cancelled', why);
  assert.equal((await cancellations(w)).filter((entry) => entry.operationId === p.operationId).length, 1, why);
  const { payloadHash, nonceFence } = w.coordinates.get(p.operationId), [checked, ended] = w.history(p).slice(-2);
  assert.deepEqual([checked.type, checked.data, ended.type, ended.data.nonceFence], ['payment_close_checked', { payloadHash, nonceFence }, 'cancelled', nonceFence], why);
  assert.deepEqual([eventsOf(w, p, 'payment_close_checked').length, eventsOf(w, p, 'cancelled').length], [1, 1], why);
}

// ---- the cancel that ends it ----

for (const reported of [false, true]) {
  test(`a payment that stopped before it was signed is closed, kept as cancelled and then ended, and the next purchase is paid once, wallet error reported: ${reported}`, async (t) => {
    const { w, p, relay, asked, transfer } = await begun(t), steps = [], { put } = w.native.journal;
    if (reported) assert.equal((await w.reportWalletError(p)).operation.status, 'payment_uncertain');
    await blocked(w);
    // Another purchase's cancellation with the same terms, and this payment's refusal at the lease for it.
    const earlier = cancellationOf({ ...transfer, payloadDigest: OTHER }, 'TEST-other-purchase');
    await putList(w, 'cancelled', [earlier]);
    await putList(w, 'refusals', [refusalOf(transfer)]);
    relay.read = (db, question) => { steps.push('read'); return signedLane(db, question); };
    relay.close = (db, question) => { steps.push(question.step, w.operation(p).status); return closePayment(db, question); };
    w.native.journal.put = async (key, value) => { await put(key, value); steps.push(key === listKey(w, 'cancelled') ? 'entry' : key); };
    const { status } = w.operation(p), { cancelled, operation, ...more } = await cancel(w, p);
    assert.deepEqual([cancelled, operation.status, more], [true, 'cancelled', {}]);
    assert.deepEqual(steps, ['read', 'read', 'close', status, 'entry', 'finish', status]);
    const { payloadHash, nonceFence } = w.coordinates.get(p.operationId), { network, chainIdentity } = w.native.source.pins;
    const question = { operationId: p.operationId, accountId: w.accountId, payer: w.wallet.address, network, chainIdentity, payloadHash, payloadDigest: transfer.payloadDigest, nonceFence, ownEntry: null };
    assert.deepEqual(asked, [{ step: 'close', ...question }, { step: 'finish', ...question }]);
    assert.deepEqual(await cancellations(w), [earlier, cancellationOf(transfer, p.operationId, { cancelledAt: iso(NOW) })]);
    await endedOnce(w, p);
    // A repeated cancel changes nothing.
    const saved = await stateOf(w);
    await assert.rejects(cancel(w, p), code('invalid_state'));
    assert.equal(await stateOf(w), saved);
    // The next purchase uses a later nonce and is paid once.
    const next = await w.issue('TEST-next', { createNonce: p.expectedNonce }), request = await signPayment(w, next), sender = openPaymentRelay(w.durable, { nonce: () => w.chainNonce });
    try { await sendPayment(sender, request); } finally { await sender.transport.close(); }
    assert.deepEqual([sender.confirms, sender.broadcasts, w.sends()], [[request.hash], [request.hash], 0]);
    w.node.set(next, { hash: request.hash, mode: 'executed', content: request.tx.content, signature: request.tx.signature });
    w.chainNonce = next.expectedNonce;
    assert.equal((await w.reportPortal(next, request.hash)).operation.status, 'settled_verified');
    assert.deepEqual([w.operation(p).status, asked.length], ['cancelled', 2]);
  });
}

test('the transfer of a purchase ended this way gets no lease, no confirmation and no broadcast, also while it is closed, after a restart and from another process', async (t) => {
  const { w, p, relay } = await begun(t), request = await signPayment(w, p);
  let sender = openPaymentRelay(w.durable, { nonce: () => w.chainNonce }), late = null;
  // On a busy machine the wait for the wallet's lane can end first (`unavailable`, no lease): then it is asked again, until it is decided.
  const lease = () => leasePayment(sender, request).then(() => 'leased', (error) => (error.code === 'unavailable' ? lease() : error.code));
  relay.close = (db, question) => { late ??= lease(); return closePayment(db, question); };
  assert.equal((await cancel(w, p)).cancelled, true);
  assert.equal(await late, 'payment_cancelled', 'a lease asked for during the close waits for the source\'s entry');
  for (const restarted of [false, true]) {
    if (restarted) { await sender.transport.close(); await w.restart(); sender = openPaymentRelay(w.durable, { nonce: () => w.chainNonce }); }
    await assert.rejects(leasePayment(sender, request), code('payment_cancelled'));
    // A lease that names no transfer is granted, and the signed bytes are then refused at each gate under it.
    const { address, hash, tx, headers } = request, { binding } = await sender.transport.binding({ phase: 'bind', address });
    const { leaseId } = await sender.transport.binding({ phase: 'signature', address, binding });
    await assert.rejects(confirmPayment(sender, request), code('payment_cancelled'));
    await assert.rejects(sender.transport.binding({ phase: 'broadcast', address, leaseId, hash }));
    const confirmation = { result: 200, response: { data: { valid: true, gas_operation: null, transaction: tx } }, require_reply: false, extra: null };
    await assert.rejects(sender.transport.rpc({ method: 'execute', params: [{ extra: 'broadcastTx', data: confirmation }] }, headers.shift()));
    await sender.transport.binding({ phase: 'release', address, leaseId });
    assert.deepEqual([sender.confirms, sender.broadcasts], [[], []]);
  }
  await sender.transport.close();
  const { stdout, stderr } = await child('payment-relay-child', { journalPath: w.journalPath, clock: NOW, request: await signPayment(w, p) });
  assert.equal(stdout, JSON.stringify({ outcome: 'payment_cancelled', confirms: [], broadcasts: [] }), stderr);
});

// ---- one doubt at a time ----

const sql = (w, text, ...values) => w.db.prepare(text).run(...values);
// Each doubt sets one thing and returns what takes it back. `cell` replaces one stored value of the purchase.
const cell = (table, column, change) => ({ w, p }) => {
  const id = table === 'operations' ? 'id' : 'operation_id', { value } = w.db.prepare(`SELECT ${column} AS value FROM ${table} WHERE ${id} = ?`).get(p.operationId);
  const set = (next) => sql(w, `UPDATE ${table} SET ${column} = ? WHERE ${id} = ?`, next, p.operationId);
  set(change(value));
  return () => set(value);
};
const json = (change) => (text) => { const value = JSON.parse(text); change(value); return JSON.stringify(value); };
const event = (type, data) => ({ w, p }) => {
  const seq = w.history(p).length + 1, last = w.history(p).findLast((found) => found.type === type);
  sql(w, 'INSERT INTO operation_events VALUES (?, ?, ?, ?, ?)', p.operationId, seq, iso(NOW), type, JSON.stringify(data ?? last.data));
  return () => sql(w, 'DELETE FROM operation_events WHERE operation_id = ? AND seq = ?', p.operationId, seq);
};
const lostEvent = ({ w, p }) => {
  const row = w.db.prepare('SELECT rowid AS place, * FROM operation_events WHERE operation_id = ? AND seq = 2').get(p.operationId);
  sql(w, 'DELETE FROM operation_events WHERE operation_id = ? AND seq = 2', p.operationId);
  return () => sql(w, 'INSERT INTO operation_events (rowid, operation_id, seq, at, type, data) VALUES (?, ?, ?, ?, ?, ?)', row.place, row.operation_id, row.seq, row.at, row.type, row.data);
};
const list = (name, rows) => async (world) => { await putList(world.w, name, rows(world)); return () => putList(world.w, name, []); };
const listValue = (name, value) => async ({ w }) => { await w.durable.put(listKey(w, name), value); return () => putList(w, name, []); };
const reads = (read) => ({ relay }) => { relay.read = read; return () => { relay.read = null; }; };
const journalGetFails = ({ w }) => { const { get } = w.native.journal; w.native.journal.get = async () => { throw new Error('TEST-get-failed'); }; return () => { w.native.journal.get = get; }; };

const DOUBTS = [
  ['an observation is saved', cell('write_coordinates', 'observation', () => '{"status":"pending"}')],
  ['its history holds a hash', event('TEST-later', { txHash: OTHER })],
  ['its history says that a hash was named', event('TEST-later', { hashNamed: true })],
  ['its history holds a nonce above the saved one', event('TEST-later', { nonce: 99 })],
  ['an event of its history is lost', lostEvent],
  ['it was handed over twice', event('payment_handoff')],
  ['its approval is of other terms', cell('approvals', 'terms_hash', () => 'd'.repeat(64))],
  ['another wallet approved it', cell('approvals', 'signer_address', () => OTHER_WALLET)],
  ['its terms name another price', cell('operations', 'terms', json((terms) => { terms.price.amountOs = '1'; }))],
  ['its terms name another chain', cell('operations', 'terms', json((terms) => { terms.domain.chainIdentity = OTHER; }))],
  ['its saved payload is another one', cell('write_coordinates', 'payload', json((payload) => { payload.content.timestamp += 1; }))],
  ['a live claim names it', list('claims', ({ transfer }) => [claimOf(transfer, { expiresAt: iso(NOW + 60_000) })])],
  ['an expired claim names it', list('claims', ({ transfer }) => [claimOf(transfer)])],
  ['an expired claim names its terms with another payload', list('claims', ({ transfer }) => [claimOf(transfer, { payloadDigest: OTHER })])],
  ['a claim names its payload under other terms', list('claims', ({ transfer }) => [claimOf(transfer, { nonce: 99 })])],
  ['the claims have another version', listValue('claims', { ...listOf('claims', []), transferClaims: 'TEST-v2' })],
  ['it was refused after its signature', async (world) => {
    await putList(world.w, 'cancelled', [cancellationOf({ ...world.transfer, payloadDigest: OTHER }, 'TEST-other-purchase')]);
    const undo = await list('refusals', ({ transfer }) => [refusalOf(transfer, { gate: 'confirmTx' })])(world);
    return async () => { await undo(); await putList(world.w, 'cancelled', []); };
  }],
  ['it was refused for a cancellation that is not kept', list('refusals', ({ transfer }) => [refusalOf(transfer)])],
  ['the refusals hold a malformed row', list('refusals', ({ transfer }) => [refusalOf(transfer, { nonce: 99, payloadDigest: OTHER, gate: 'TEST-gate' })])],
  ['the cancellations hold a malformed row', list('cancelled', ({ transfer }) => [cancellationOf({ ...transfer, payloadDigest: 'TEST-digest' }, 'TEST-other-purchase')])],
  ['another purchase\'s cancellation names its payload under other terms', list('cancelled', ({ transfer }) => [cancellationOf({ ...transfer, nonce: 99 }, 'TEST-other-purchase')])],
  ['the source keeps its cancellation twice', list('cancelled', ({ p, transfer }) => [cancellationOf(transfer, p.operationId), cancellationOf(transfer, p.operationId)])],
  ['the source keeps its cancellation with other terms', list('cancelled', ({ p, transfer }) => [cancellationOf({ ...transfer, nonce: 99, payloadDigest: OTHER }, p.operationId)])],
  ['another purchase has two different cancellations', list('cancelled', ({ transfer }) => [1, 2].map((n) => cancellationOf({ ...transfer, nonce: 90 + n, payloadDigest: String(n).repeat(64) }, 'TEST-other-purchase')))],
  ['the source keeps its cancellation while the payment is open', list('cancelled', ({ p, transfer }) => [cancellationOf(transfer, p.operationId)]), 1],
  ['the source\'s journal cannot be read', ({ w }) => { w.failEntries(); return () => {}; }, 0, waitsForJournal],
  ['the source\'s lists cannot be read', journalGetFails, 0, waitsForJournal],
  ['the relay reader throws', reads(() => { throw new Error('TEST-reader-failed'); })],
  ['the relay reader answers a promise', reads(async () => 'signed')],
  ['the relay reader answers a promise that rejects', reads(() => Promise.reject(new Error('TEST-late-reader')))],
  ['the relay reader answers a word it does not have', reads(() => 'unknown')],
  ['the relay reader answers nothing', reads(() => undefined)],
];
const chainAnswers = (name, answer) => ({ w }) => { const read = w.chain[name]; w.chain[name] = answer; return () => { w.chain[name] = read; }; };
const FIRST = [
  ['the payer nonce is below the saved one', ({ w, p }) => { w.chainNonce = p.createNonce - 1; return () => { w.chainNonce = p.createNonce; }; }],
  ['the payer nonce has no answer', chainAnswers('getAddressNonce', async () => null)],
  ['the payer nonce cannot be read', chainAnswers('getAddressNonce', async () => { throw new Error('TEST-node-down'); })],
  ['the node is on another chain', ({ w }) => { const { observedIdentity } = w; w.observedIdentity = OTHER; return () => { w.observedIdentity = observedIdentity; }; }],
  ['the relay reader answers signed only at its second read', (world) => { const answers = ['unsigned']; return reads(() => answers.shift() ?? 'signed')(world); }],
  ['the relay reader answers unsigned and then throws', (world) => { const answers = ['unsigned']; return reads(() => { if (answers.length) return answers.shift(); throw new Error('TEST-reader-failed'); })(world); }],
];
const SECOND = [
  ['its status changed', cell('operations', 'status', () => 'payment_uncertain')],
  ['its saved row changed', cell('write_coordinates', 'saved_at', () => iso(NOW + 1))],
  ['the relay reader answers unsigned', reads(() => 'unsigned')],
];
// Runs `work` once, after the first pass of the next cancel: when it asks for the payer's lane lock, before the lock is taken.
function betweenPasses(w, work) {
  const { withWalletLock } = w.native.journal, lane = nativeWalletLaneKey(w.native.source.pins, w.wallet.address);
  w.native.journal.withWalletLock = async (key, inside) => {
    if (key === lane) { w.native.journal.withWalletLock = withWalletLock; await work(); }
    return withWalletLock(key, inside);
  };
}

for (const [when, doubts] of [['before the cancel', [...DOUBTS, ...FIRST]], ['between its two passes', [...DOUBTS, ...SECOND]]]) {
  test(`a single doubt ${when} keeps the purchase and its wallet held with nothing written, and without one the same purchase is ended`, async (t) => {
    const world = await begun(t), { w, p, asked } = world;
    await blocked(w);
    for (const [doubt, set, questions = 0, check = staysHeld] of doubts) {
      await t.test(doubt, async () => {
        const saved = await stateOf(w), before = asked.length;
        let undo = null;
        if (when === 'before the cancel') undo = await set(world); else betweenPasses(w, async () => { undo = await set(world); });
        try { await check(w, p); } finally { await undo?.(); }
        assert.equal(await stateOf(w), saved, 'nothing is written');
        assert.equal(asked.length - before, questions, 'the payment is not closed');
      });
    }
    await blocked(w);
    assert.equal((await cancel(w, p)).cancelled, true);
    await endedOnce(w, p);
  });
}

const intentOf = async (w, p, { hash, tx }) => ({ stage: 'failed', hash, nonce: p.expectedNonce, signedTransaction: tx, networkBinding: await w.native.source.observeBinding() });
for (const [evidence, leave] of [
  ['the wallet signed it', (w, p, { tx }) => w.recordPasses(tx, [['p1', 'signed']])],
  ['the wallet signed it and kept the bytes', (w, p, { tx }) => w.recordPasses(tx, [['p1', 'signed'], ['p1', 'signed-held']])],
  ['it was signed under another pin version', (w, p, { tx }) => w.recordPasses(tx, [['p1', 'signed']], { signedUnder: 'TEST-retired-pin' })],
  ['only the payer lane names it', (w, p, { hash }) => w.sendRecorded(p, { hash, laneOnly: true, stage: 'failed' })],
  ['only a send intent names it', async (w, p, request) => w.durable.put(`devnet/native-transfer/${request.hash}`, await intentOf(w, p, request))],
  ['another write of its payer is not read back', (w, p) => w.sendRecorded(p, { hash: OTHER, nonce: p.expectedNonce + 1 })],
]) {
  test(`a payment stays held when ${evidence}, before the cancel or between its two passes`, async (t) => {
    for (const between of [false, true]) {
      const { w, p, asked } = await begun(t, { fileBacked: false }), request = await signPayment(w, p), rows = w.rows(), entries = async () => (await w.durable.entries()).length;
      w.node.set(p, { hash: request.hash, mode: 'not-found' });
      let left = null;
      const work = async () => { await leave(w, p, request); left = await entries(); };
      if (between) betweenPasses(w, work); else await work();
      await staysHeld(w, p);
      assert.deepEqual([w.rows(), await entries(), asked], [rows, left, []]);
      await blocked(w);
    }
  });
}

test('the source takes the payer\'s three lists only whole, with each row as it writes one', async (t) => {
  const { source, journal } = passiveNativeWorld(), w = { native: { source }, wallet: { address: PAYER }, durable: journal };
  const content = { type: 'native', from: PAYER, to: PAYEE, amount: '1000000000', nonce: 7, timestamp: NOW, data: ['native', { nativeOperation: 'send', args: [PAYEE, '1000000000'] }] };
  const closing = (change) => source.cancelNativeTransfer({ address: PAYER, operationId: 'TEST-purchase', payload: { content }, closing: true, unissued: async () => true, ...change });
  const transfer = { nonce: 99, to: PAYEE, amountOs: '1000000000', payloadDigest: OTHER };
  const rows = { claims: claimOf(transfer, { confirmTxAt: iso(NOW) }), refusals: refusalOf(transfer), cancelled: cancellationOf(transfer, 'TEST-other-purchase') };
  const shared = [{ nonce: -1 }, { nonce: '99' }, { to: PAYEE.toUpperCase() }, { to: 7 }, { amountOs: '0' }, { amountOs: 1000000000 }, { payloadDigest: 'TEST-digest' }, { payloadDigest: null }, { more: true }];
  const own = { claims: [{ leaseId: '' }, { expiresAt: 'TEST-soon' }, { confirmTxAt: 'TEST-soon' }], refusals: [{ gate: 'TEST-gate' }, { refusedAt: '2026' }], cancelled: [{ operationId: '' }, { operationId: 7 }, { cancelledAt: null }] };
  for (const name of Object.keys(LISTS)) {
    await t.test(name, async () => {
      const whole = listOf(name, [rows[name]]), [, version, , member] = LISTS[name], short = { ...rows[name] };
      delete short.nonce;
      const malformed = [null, [], { ...whole, more: true }, { ...whole, [version]: 'TEST-v9' }, { [member]: whole[member] }, { ...whole, [member]: {} }, listOf(name, [null]), listOf(name, [short]),
        ...[...shared, ...own[name]].map((change) => listOf(name, [rows[name], { ...rows[name], ...change }]))];
      for (const value of malformed) {
        await journal.put(listKey(w, name), value);
        // The ordinary claim check comes first, and it cannot read claims that are no list.
        await assert.rejects(closing(), (error) => error.code === 'journal_error' || (name === 'claims' && error instanceof TypeError), JSON.stringify(value));
        assert.deepEqual(await journal.get(listKey(w, name)), value);
      }
      await journal.put(listKey(w, name), whole);
    });
  }
  for (const change of [{ closing: 'yes' }, { closing: 1 }, { closing: null }]) await assert.rejects(closing(change), code('invalid_params'));
  assert.deepEqual(await closing(), { cancelled: true, claimed: null, proof: PROOF });
  assert.deepEqual((await cancellations(w)).map(({ operationId }) => operationId), ['TEST-other-purchase', 'TEST-purchase']);
});

test('the decision itself refuses a payment that the source holds a claim on or that was signed', async (t) => {
  const { w, p } = await begun(t, { fileBacked: false }), coordinates = w.coordinates.get(p.operationId), approval = w.db.prepare('SELECT * FROM approvals WHERE operation_id = ?').get(p.operationId);
  const decide = () => decideWalletRelease({ sourceCapability: w.native.source, signedLane: () => 'signed', operation: w.operation(p), coordinates, events: w.history(p), closing: { approval, original: coordinates } });
  assert.equal((await decide()).proof, 'close-required');
  await w.claimRow(p);
  await assert.rejects(decide(), uncertain);
  await putList(w, 'claims', []);
  assert.equal((await decide()).proof, 'close-required');
  const request = await signPayment(w, p);
  await w.recordPasses(request.tx, [['p1', 'signed']]);
  w.node.set(p, { hash: request.hash, mode: 'not-found' });
  await assert.rejects(decide(), uncertain);
});

test('a used payer nonce is put on record and keeps the purchase held, whatever the chain answers later', async (t) => {
  const { w, p, asked } = await begun(t, { fileBacked: false });
  w.chainNonce = p.expectedNonce;
  await staysHeld(w, p);
  w.chainNonce = p.createNonce;
  await staysHeld(w, p);
  assert.deepEqual([eventsOf(w, p, 'payment_nonce_used').map(({ data }) => data), asked, await cancellations(w)], [[{ nonce: p.expectedNonce }], [], []]);
});

// ---- the exact conditions of the payment to close ----

test('the payment to close is named only from one intact handoff, its approval and this source\'s own network', async (t) => {
  const { w, p } = await begun(t, { fileBacked: false }), sourceCapability = w.native.source;
  const rows = () => structuredClone({ operation: w.operation(p), coordinates: w.coordinates.get(p.operationId), events: w.history(p), original: w.coordinates.get(p.operationId),
    approval: { ...w.db.prepare('SELECT * FROM approvals WHERE operation_id = ?').get(p.operationId) } });
  const handoff = ({ events }) => events.find(({ type }) => type === 'payment_handoff');
  // Changes the saved payment wherever it is kept, so that only the changed member differs from the terms.
  const payment = (change) => (r) => {
    for (const saved of [r.coordinates, r.original]) { change(saved); saved.payloadHash = sha256Hex(canonicalize(saved.payload)); }
    handoff(r).data.payloadHash = r.coordinates.payloadHash;
  };
  const both = (change) => (r) => { change(r.coordinates); change(r.original); };
  const { network, chainIdentity } = sourceCapability.pins, { payloadHash, nonceFence } = w.coordinates.get(p.operationId);
  const named = { proof: 'close-required', status: 'payment_handoff', identity: { operationId: p.operationId, accountId: w.accountId, payer: w.wallet.address, network, chainIdentity, payloadHash, nonceFence } };
  assert.deepEqual(paymentToClose({ sourceCapability, ...rows() }), named);
  for (const [doubt, change] of [
    ['the saved row is not the one the cancel began with', (r) => { r.coordinates.savedAt = iso(NOW + 1); }],
    ['an event is missing', (r) => { r.events.splice(1, 1); }],
    ['the events are out of order', (r) => { r.events.at(-1).seq += 1; }],
    ['an event has no record of data', (r) => { r.events[0].data = null; }],
    ['there is no handoff', (r) => { handoff(r).type = 'TEST-handoff'; }],
    ['there are two handoffs', (r) => { r.events.push({ ...handoff(r), seq: r.events.length + 1 }); }],
    ['the handoff names another payload', (r) => { handoff(r).data.payloadHash = OTHER; }],
    ['the handoff names another nonce fence', (r) => { handoff(r).data.nonceFence += 1; }],
    ['the handoff names another payment nonce', (r) => { handoff(r).data.expectedNonce += 1; }],
    ['there is no approval', (r) => { r.approval = undefined; }],
    ['the approval is of other terms', (r) => { r.approval.terms_hash = OTHER; }],
    ['the approval is another wallet\'s', (r) => { r.approval.signer_address = OTHER_WALLET; }],
    ['the payload is not the hashed one', both((saved) => { saved.payload.more = true; })],
    ['the payload has another nonce', payment(({ payload }) => { payload.content.nonce += 1; })],
    ['the payload is paid by another wallet', payment(({ payload }) => { payload.content.from = OTHER_WALLET; })],
    ['the payload pays another wallet', payment(({ payload }) => { payload.content.to = OTHER_WALLET; payload.content.data[1].args[0] = OTHER_WALLET; })],
    ['the payload pays another amount', payment(({ payload }) => { payload.content.amount = '1'; payload.content.data[1].args[1] = '1'; })],
    ['the payment and its terms are of another network', (r) => { both((saved) => { saved.network = 'TEST-net'; })(r); r.operation.terms.network = 'TEST-net'; }],
    ['only its terms are of another network', (r) => { r.operation.terms.network = 'TEST-net'; }],
    ['its terms name another chain', (r) => { r.operation.terms.domain.chainIdentity = OTHER; }],
    ['its terms name another source', (r) => { r.operation.terms.protocol.transportBinding = { ...r.operation.terms.protocol.transportBinding, more: true }; }],
  ]) {
    await t.test(doubt, () => {
      const changed = rows();
      change(changed);
      assert.throws(() => paymentToClose({ sourceCapability, ...changed }), uncertain);
    });
  }
});

// ---- the two answers of the close ----

const WRONG = [['throws', () => { throw new Error('TEST-refused'); }], ['is a promise of the right word', (right) => Promise.resolve(right)], ['is a promise that rejects', () => Promise.reject(new Error('TEST-late'))],
  ['is the other step\'s word', (right) => (right === 'closed' ? 'checked' : 'closed')], ['is true', () => true], ['is missing', () => undefined], ['is an object', (right) => ({ answer: right })]];

test('only the exact answer closes the payment: any other keeps the purchase held with nothing written', async (t) => {
  const { w, p, relay, asked } = await begun(t), saved = await stateOf(w);
  for (const [name, answer] of WRONG) {
    await t.test(`the answer ${name}`, async () => {
      asked.length = 0;
      relay.close = () => answer('closed');
      await staysHeld(w, p);
      assert.deepEqual([await stateOf(w), asked.map(({ step }) => step)], [saved, ['close']]);
    });
  }
  relay.close = null;
  assert.equal((await cancel(w, p)).cancelled, true);
});

test('only the exact confirmation ends the purchase: any other leaves the purchase file as it was, and the next cancel finishes the same close once', async (t) => {
  const { w, p, relay, asked } = await begun(t), saved = w.rows();
  for (const [name, answer] of WRONG) {
    await t.test(`the confirmation ${name}`, async () => {
      asked.length = 0;
      relay.close = (db, question) => (question.step === 'close' ? closePayment(db, question) : answer('checked'));
      await staysHeld(w, p);
      assert.deepEqual([w.rows(), (await cancellations(w)).length, asked.map(({ step }) => step)], [saved, 1, ['close', 'finish']]);
    });
  }
  relay.close = null;
  await blocked(w);
  const [ownEntry] = await cancellations(w);
  asked.length = 0;
  assert.equal((await cancel(w, p)).cancelled, true);
  assert.deepEqual(asked.map((question) => question.ownEntry), [ownEntry, ownEntry]);
  await endedOnce(w, p);
});

test('an entry of the source that cannot be saved or read back ends nothing, and the next cancel finishes the same close once', async (t) => {
  const { w, p } = await begun(t), rows = w.rows(), { put } = w.native.journal;
  w.native.journal.put = async (key, value) => { await put(key, key === listKey(w, 'cancelled') ? listOf('cancelled', []) : value); };
  await waitsForJournal(w, p);
  w.native.journal.put = async () => { throw new Error('TEST-put-failed'); };
  await waitsForJournal(w, p);
  assert.deepEqual([w.rows(), await cancellations(w)], [rows, []]);
  w.native.journal.put = put;
  assert.equal((await cancel(w, p)).cancelled, true);
  await endedOnce(w, p);
});

// ---- the status transaction ----

test('a change between the close and the status keeps the purchase held, and the next cancel finishes it once', async (t) => {
  const world = await begun(t), { w, p } = world;
  sql(w, 'INSERT INTO accounts SELECT ?, auth_issuer, ?, display_name, created_at FROM accounts', 'TEST-other-account', 'TEST-other');
  for (const [change, set, refused] of [
    ['its history holds a hash', event('pointer_rejected', { txHash: OTHER })],
    ['an observation is saved', cell('write_coordinates', 'observation', () => '{"status":"pending"}')],
    ['its status changed', cell('operations', 'status', () => 'payment_uncertain')],
    ['its saved row changed', cell('write_coordinates', 'saved_at', () => iso(NOW + 1))],
    ['its approval changed', cell('approvals', 'terms_hash', () => 'd'.repeat(64))],
    ['an event of its history is lost', lostEvent],
    ['it belongs to another account', cell('operations', 'account_id', () => 'TEST-other-account'), 'not_found'],
  ]) {
    await t.test(change, async () => {
      const rows = w.rows();
      let undo = null, changed = null;
      // Set once the payment is closed: the source's entry and the status transaction come after it.
      world.relay.close = (db, question) => { const answer = closePayment(db, question); if (question.step === 'close') { undo = set(world); changed = w.rows(); } return answer; };
      try {
        if (refused) await assert.rejects(cancel(w, p), code(refused)); else { const { cancelled, message } = await cancel(w, p); assert.deepEqual([cancelled, message], [false, HELD]); }
        assert.equal(w.rows(), changed, 'the cancel writes nothing to the purchase');
      } finally { world.relay.close = null; undo?.(); }
      assert.equal(w.rows(), rows);
    });
  }
  await blocked(w);
  assert.equal((await cancel(w, p)).cancelled, true);
  await endedOnce(w, p);
});

test('the confirmed close and the end are saved together or not at all', async (t) => {
  const { w, p } = await begun(t), rows = w.rows();
  for (const [name, when] of [['the confirmed close', "INSERT ON operation_events WHEN NEW.type = 'payment_close_checked'"], ['the status', 'UPDATE OF status ON operations'], ['the event of the end', "INSERT ON operation_events WHEN NEW.type = 'cancelled'"]]) {
    await t.test(`${name} cannot be saved`, async () => {
      w.db.exec(`CREATE TRIGGER TEST_refuse BEFORE ${when} BEGIN SELECT RAISE(ABORT, 'TEST-refused'); END`);
      await assert.rejects(cancel(w, p), (error) => error?.code === 'purchase_store_failed' && /saving/i.test(error.message) && /held/i.test(error.message) && /TEST-refused/.test(error.cause?.message ?? ''));
      w.db.exec('DROP TRIGGER TEST_refuse');
      assert.equal(w.rows(), rows);
    });
  }
  assert.equal((await cancel(w, p)).cancelled, true);
  await endedOnce(w, p);
});

test('only the result of the source and the protocol themselves ends a purchase', async (t) => {
  let result = null;
  const { w, p, asked } = await begun(t, { sourceMembers: (source) => ({ cancelNativeTransfer: (input) => (result ?? source.cancelNativeTransfer)(input) }) }), rows = w.rows();
  const after = (answer) => async ({ unissued }) => { assert.equal(await unissued({ payloadDigest: OTHER, ownEntry: null }), true); return answer; };
  for (const [name, answer, steps = ['close']] of [['has no proof', after({ cancelled: true, claimed: null })], ['has another proof', after({ cancelled: true, claimed: null, proof: 'nothing-signed' })],
    ['is not a cancellation', after({ cancelled: false, claimed: null, proof: PROOF })], ['comes without asking for the close', async () => ({ cancelled: true, claimed: null, proof: PROOF }), []]]) {
    await t.test(`the source's result ${name}`, async () => {
      result = answer;
      asked.length = 0;
      await staysHeld(w, p);
      assert.deepEqual([w.rows(), asked.map(({ step }) => step)], [rows, steps]);
    });
  }
  result = null;
  const service = w.serviceWith({ ...w.protocol, cancelNativePayment: async () => ({ cancelled: true, claimed: null, proof: PROOF }) }, { withStop: false });
  await assert.rejects(service.cancel({ accountId: w.accountId, operationId: p.operationId }), uncertain);
  const held = await w.protocol.cancelNativePayment(w.operation(p), w.coordinates.get(p.operationId), w.chainNonce, BUYER_CANCEL);
  assert.deepEqual(held, { cancelled: true, claimed: null, proof: PROOF });
  assert.throws(() => finishPaymentClose({ ...held }, {}), uncertain);
  assert.equal(w.rows(), rows);
  assert.equal((await cancel(w, p)).cancelled, true);
});

// ---- who may close, and what stays as it is ----

test('a report, a readback, a recheck and a direct call of the protocol never close a payment', async (t) => {
  const { w, p, asked } = await begun(t), direct = (...caller) => w.protocol.cancelNativePayment(w.operation(p), w.coordinates.get(p.operationId), w.chainNonce, ...caller);
  for (const caller of [[], [null], [true], ['buyer-cancel'], [Symbol('buyer-cancel')]]) assert.deepEqual(await direct(...caller), { cancelled: false, claimed: null });
  await w.reportWalletError(p);
  await assert.rejects(w.recheck(p), uncertain);
  await w.service.verifyDeal({ accountId: w.accountId, operationId: p.operationId }).catch(() => {});
  await assert.rejects(w.service.cancel({ accountId: 'TEST-other', operationId: p.operationId }), code('not_found'));
  assert.deepEqual([asked, await cancellations(w), w.operation(p).status], [[], [], 'payment_uncertain']);
});

test('a stop of the host is passed on and is no answer about the payment', async (t) => {
  const { w, p, asked } = await begun(t, { fileBacked: false });
  for (const refusal of ['writes_stopped', 'profile_not_admitted'].map((name) => new OperationError(name, 'TEST-stopped'))) {
    const read = w.chain.getAddressNonce;
    w.chain.getAddressNonce = async () => { throw refusal; };
    await assert.rejects(cancel(w, p), (error) => error === refusal);
    w.chain.getAddressNonce = read;
  }
  assert.deepEqual([w.operation(p).status, asked, await cancellations(w)], ['payment_handoff', [], []]);
});

// ---- a payment the relay never took, whose number another write used ----

const { transferContent } = await import('./helpers/retained-native-lane-world.mjs');
const REFUSED = 'native payment refused by the operator source (a cancelled payment\'s terms), and its own signed payment is proven never executed';
const deferred = (w, p) => eventsOf(w, p, 'cancel_deferred').map(({ data }) => data.usedNonce);
// Puts a used number on record as a check that decided nothing does.
const noted = (usedNonce) => event('cancel_deferred', { reason: 'the payer nonce is used and nothing is decided about it yet', usedNonce });
const usedNonces = (w, p) => eventsOf(w, p, 'payment_nonce_used').map(({ data }) => data);

// A payment that its relay never took, which the source refuses for another purchase's cancelled terms. Its payer nonce is used by the
// write OTHER in the source's journal, read back included; `write` changes that row and null leaves it out, `sameTerms` gives it the payment's own terms.
// With `own` the wallet's history keeps the payment that was signed for this purchase, and the source has proven that it can never run.
async function overtaken(t, { write = {}, sameTerms = false, refused = true, own = false, ...options } = {}) {
  let signed = null;
  const proven = (source) => ({ binding: async (request) => (request.phase === 'readback' && request.hash === signed ? { disposition: 'failed', hash: signed, resolved: true, neverExecuted: true } : source.binding(request)) });
  const begin = await begun(t, { fileBacked: false, ...(own ? { sourceMembers: proven } : {}), ...options }), { w, p, relay, transfer } = begin, reads = [];
  if (own) {
    const { tx } = await signPayment(w, p);
    signed = tx.hash;
    await w.recordPasses(tx, [['p1', 'signed']]);
  }
  relay.read = () => { reads.push('unsigned'); return 'unsigned'; };
  const terms = transferContent({ ...w.coordinates.get(p.operationId), ...(sameTerms ? {} : { amountOs: '1000000000' }) });
  const content = { ...terms, data: ['native', { nativeOperation: 'send', args: [terms.to, terms.amount] }] };
  const saveWrite = async (change) => w.durable.put(`devnet/native-transfer/${OTHER}`, { stage: 'observed', hash: OTHER, nonce: p.expectedNonce,
    signedTransaction: { hash: OTHER, content, signature: { type: 'ed25519', data: 'TEST' } }, networkBinding: await w.native.source.observeBinding(), ...change });
  if (refused) await putList(w, 'cancelled', [cancellationOf(transfer, 'TEST-other-purchase')]);
  if (write) await saveWrite(write);
  w.chainNonce = p.expectedNonce;
  return { ...begin, reads, saveWrite };
}
// The source's next read of the transfers it refused runs `work` first, after the reader answered and before the source names a write.
function whileDeciding(w, work) {
  const { get } = w.native.journal;
  w.native.journal.get = async (key) => {
    if (key === listKey(w, 'refusals')) { w.native.journal.get = get; await work(); }
    return get(key);
  };
}
const endsNow = async ({ w, p, asked }, why) => {
  const { cancelled } = await cancel(w, p);
  assert.deepEqual([cancelled, w.operation(p).status, eventsOf(w, p, 'cancelled').length, asked], [true, 'cancelled', 1, []], why);
};
// The write OTHER at its number says nothing about the payment: the purchase stays open, the answer names that write, and the wallet starts no other.
const staysOpen = async ({ w, p, asked }, why) => {
  const { cancelled, message } = await cancel(w, p);
  assert.match(message, new RegExp(`^Not cancelled: transaction ${OTHER} used this payment's wallet transaction number, .* no hash of this payment is known or proven over\\. ${p.operationId} stays open\\.`), why);
  assert.deepEqual([cancelled, w.operation(p).status, eventsOf(w, p, 'cancelled').length, asked], [false, 'payment_handoff', 0, []], why);
  await blocked(w, why);
};
// Without a close the first cancel puts the used number on record, as ever.
const onRecord = (p, options) => ('closePayment' in options ? [{ nonce: p.expectedNonce }] : []);

test('a payment the relay never took stays open when another write is read back at its number, with and without a close, also after a second cancel', async (t) => {
  for (const options of [{}, { closePayment: undefined }]) {
    const world = await overtaken(t, options), { w, p } = world;
    await blocked(w);
    for (const when of ['first', 'second']) await staysOpen(world, when);
    assert.deepEqual([usedNonces(w, p), await cancellations(w).then((rows) => rows.filter(({ operationId }) => operationId === p.operationId))], [onRecord(p, options), []]);
    if (!('closePayment' in options)) assert.deepEqual(deferred(w, p), [p.expectedNonce]);
  }
});

test('a payment the relay never took ends once its own signed payment is proven over, as without a close, and the next purchase goes through', async (t) => {
  const ends = [], buyerWallet = createEphemeralWallet();
  for (const options of [{}, { closePayment: undefined }]) {
    const world = await overtaken(t, { own: true, ...options, buyerWallet }), { w, p, reads } = world, before = w.history(p).length;
    await blocked(w);
    await endsNow(world);
    const { type, data } = w.history(p).at(-1);
    assert.deepEqual([usedNonces(w, p), w.history(p).length - before], [onRecord(p, options), 2], 'over a close the number that was read is saved, then the end');
    if (!('closePayment' in options)) assert.deepEqual(deferred(w, p), [p.expectedNonce]);
    assert.deepEqual([type, data.reason, data.consumedBy, data.nonce, data.nonceFence], ['cancelled', REFUSED, OTHER, p.expectedNonce, p.createNonce]);
    ends.push([data, reads.length]);
    await assert.rejects(w.handOff('TEST-review', { createNonce: p.expectedNonce }), code('open_paid_order'));
    await w.handOff('TEST-next', { createNonce: p.expectedNonce }, p);
  }
  assert.deepEqual(ends[0][0], ends[1][0]);
  assert.deepEqual(ends.map(([, reads]) => reads), [2, 0], 'the reader is asked for the decision and again for the end');
});

test('while the write at its number is not read back yet the purchase stays open, and it stays open once that write is', async (t) => {
  const answers = [];
  for (const options of [{}, { closePayment: undefined }]) {
    const world = await overtaken(t, { write: { stage: 'submitted' }, ...options }), { w, p, saveWrite } = world;
    const { cancelled, message, operation } = await cancel(w, p);
    assert.deepEqual([cancelled, operation.status, w.history(p).at(-1).type, usedNonces(w, p)], [false, 'payment_handoff', 'cancel_deferred', onRecord(p, options)]);
    answers.push(message.replaceAll(p.operationId, 'ID'));
    await blocked(w);
    if (!('closePayment' in options)) {
      await saveWrite({ stage: 'failed' });
      w.chainNonce = p.createNonce;
      await staysHeld(w, p, 'the write failed later and the node gives an older answer');
      await assert.rejects(w.recheck(p), uncertain);
      w.chainNonce = p.expectedNonce;
    }
    await saveWrite({});
    await staysOpen(world);
  }
  assert.equal(answers[0], answers[1]);
});

test('a write with the payment\'s own terms at its number is read back as the payment and never ends the purchase as cancelled', async (t) => {
  const seen = [];
  for (const options of [{}, { closePayment: undefined }]) {
    const { w, p } = await overtaken(t, { sameTerms: true, ...options });
    w.node.set(p, { hash: OTHER, mode: 'executed' });
    const { cancelled, operation } = await cancel(w, p);
    assert.deepEqual([cancelled, eventsOf(w, p, 'handoff_nonce_consumed').map(({ data }) => data)], [false, [{ txHash: OTHER, sameTerms: true }]]);
    assert.equal(w.coordinates.get(p.operationId).reportedTxHash, OTHER);
    await cancel(w, p).catch(() => {});
    assert.deepEqual(eventsOf(w, p, 'cancelled'), []);
    seen.push([operation.status, w.operation(p).status]);
  }
  assert.deepEqual(seen[0], seen[1]);
});

test('without that write, its refusal or the exact answer the purchase is held as before, and only a decided number is put on record', async (t) => {
  const throws = () => { throw new Error('TEST-unread'); };
  for (const [name, options, read, saved] of [
    ['the number was used outside the source', { write: null }, null, true],
    ['the write at the number failed', { write: { stage: 'failed' } }, null, true],
    ['the source does not refuse the transfer', { refused: false }, null, true],
    ['the relay began the payment', {}, () => 'signed', true],
    ['the reader does not know', {}, () => 'unknown', false],
    ['the reader gives nothing', {}, () => undefined, false],
    ['the reader promises the answer', {}, () => Promise.resolve('unsigned'), false],
    ['the reader fails', {}, throws, false],
  ]) {
    const world = await overtaken(t, options), { w, p, relay, asked } = world, before = w.history(p).length, unsigned = relay.read;
    relay.read = read ?? unsigned;
    await staysHeld(w, p, name);
    assert.deepEqual([w.operation(p).status, w.history(p).length - before, usedNonces(w, p), asked], ['payment_handoff', saved && read === null ? 2 : 1, saved ? [{ nonce: p.expectedNonce }] : [], []], name);
    await blocked(w, name);
    if (!saved) { await staysHeld(w, p, `${name}, a second time`); assert.deepEqual(deferred(w, p), [p.expectedNonce], name); }
    relay.read = unsigned;
    if (!saved) {
      w.chainNonce = p.createNonce;
      for (const answer of [unsigned, () => 'signed', unsigned]) { relay.read = answer; await staysHeld(w, p, `${name}, then an older answer of the node`); }
      assert.deepEqual([deferred(w, p), asked], [[p.expectedNonce], []], name);
      w.chainNonce = p.expectedNonce;
    }
    if (!saved) { await staysOpen(world, name); assert.deepEqual(usedNonces(w, p), [], name); continue; }
    if (!options.write) await world.saveWrite({});
    await staysHeld(w, p, name);
    w.chainNonce = p.createNonce;
    await staysHeld(w, p, name);
    assert.equal(w.operation(p).status, 'payment_handoff', name);
  }
});

test('a write that is not this wallet\'s, is not known to the source or is not read back never ends the purchase, with and without a close', async (t) => {
  for (const options of [{}, { closePayment: undefined }]) {
    for (const [name, write, change] of [
      ['a write the source does not know', null],
      ['a write of another wallet at the same number', null, (row) => { row.signedTransaction.content.from = `0x${'9'.repeat(64)}`; }],
      ['a write that is not read back', { stage: 'submitted' }],
    ]) {
      const { w, p, asked, saveWrite } = await overtaken(t, { write, ...options }), why = `${name}, ${'closePayment' in options ? 'without' : 'with'} a close`;
      if (change) {
        await saveWrite({});
        const key = `devnet/native-transfer/${OTHER}`, row = structuredClone(await w.durable.get(key));
        change(row);
        await w.durable.put(key, row);
      }
      for (const number of [p.expectedNonce, p.createNonce, p.expectedNonce]) {
        w.chainNonce = number;
        const { cancelled } = await cancel(w, p).catch(() => ({ cancelled: false }));
        assert.deepEqual([cancelled, eventsOf(w, p, 'cancelled'), asked], [false, [], []], why);
        await blocked(w, why);
      }
    }
  }
});

test('a used number that another check saves while the source keeps the cancellation ends nothing, whatever this cancel read', async (t) => {
  // The relay never took the payment, or it is closed here; meanwhile a second cancel reads the used number and cannot decide.
  for (const [name, answer, held] of [['never taken by the relay', 'unsigned', 'purchase'], ['closed by the relay', 'signed', 'lane']]) {
    let meanwhile = null;
    const { w, p, relay } = await begun(t, { fileBacked: false, sourceMembers: (source) => ({ cancelNativeTransfer: async (input) => {
      const kept = await source.cancelNativeTransfer(input), work = meanwhile;
      meanwhile = null;
      work?.();
      return kept;
    } }) });
    relay.read = () => answer;
    meanwhile = () => event('cancel_deferred', { reason: 'TEST-other-check', usedNonce: p.expectedNonce })({ w, p });
    const { cancelled } = await cancel(w, p);
    assert.deepEqual([cancelled, w.operation(p).status, eventsOf(w, p, 'cancelled'), eventsOf(w, p, 'payment_close_checked')], [false, 'payment_handoff', [], []], `${name}, ${held}`);
    await blocked(w, name);
    await staysHeld(w, p, `${name}, a second time`);
  }
});

test('a cancel that reads the number as used saves that before it waits for the source, so that a cancel with an older answer ends nothing meanwhile', async (t) => {
  let meanwhile = null;
  const { w, p, relay, asked } = await begun(t, { fileBacked: false, sourceMembers: (source) => ({ cancelNativeTransfer: async (input) => {
    const kept = await source.cancelNativeTransfer(input), work = meanwhile;
    meanwhile = null;
    await work?.();
    return kept;
  } }) });
  relay.read = () => 'unsigned';
  let later;
  meanwhile = async () => {
    w.chainNonce = p.expectedNonce;
    later = cancel(w, p); // waits for the payer's lane, which the first cancel holds
    for (let turns = 0; turns < 200 && !deferred(w, p).length; turns += 1) await new Promise(setImmediate);
  };
  assert.equal((await cancel(w, p)).cancelled, false);
  assert.equal((await later).cancelled, false);
  assert.deepEqual([w.operation(p).status, deferred(w, p), eventsOf(w, p, 'cancelled'), asked], ['payment_handoff', [p.expectedNonce], [], []]);
  await blocked(w);
  w.chainNonce = p.createNonce;
  await staysHeld(w, p, 'an older answer of the node');
  await blocked(w);
});

test('a payment that its relay takes while the source keeps the plain cancellation ends nothing, and it ends once when its host closes it', async (t) => {
  for (const [name, answer] of [['signed', 'signed'], ['unknown', 'unknown']]) {
    let meanwhile = null;
    const { w, p, relay, asked } = await begun(t, { fileBacked: false, sourceMembers: (source) => ({ cancelNativeTransfer: async (input) => {
      const kept = await source.cancelNativeTransfer(input), work = meanwhile;
      meanwhile = null;
      work?.();
      return kept;
    } }) });
    relay.read = () => 'unsigned';
    meanwhile = () => { relay.read = () => answer; };
    assert.equal((await cancel(w, p)).cancelled, false, name);
    assert.deepEqual([w.operation(p).status, eventsOf(w, p, 'cancelled'), asked], ['payment_handoff', [], []], name);
    await blocked(w, name);
    relay.read = () => 'signed';
    await staysHeld(w, p, `${name}, while the host refuses to close a payment whose transfer the source already refuses`);
    relay.close = (db, question) => closePayment(db, { ...question, ownEntry: null });
    assert.equal((await cancel(w, p)).cancelled, true, name);
    assert.deepEqual([eventsOf(w, p, 'cancelled').length, eventsOf(w, p, 'payment_close_checked').length], [1, 1], name);
    assert.equal((await cancellations(w)).filter((entry) => entry.operationId === p.operationId).length, 1, name);
  }
});

test('a cancel that another cancel overtook answers with the saved end and saves nothing more', async (t) => {
  for (const answer of ['signed', 'unsigned']) {
    const { w, p, relay } = await begun(t, { fileBacked: false });
    relay.read = () => answer;
    const read = w.chain.getAddressNonce;
    let overtaking = true;
    w.chain.getAddressNonce = async (...input) => {
      const nonce = await read(...input);
      if (overtaking) { overtaking = false; assert.equal((await cancel(w, p)).cancelled, true, answer); }
      return nonce;
    };
    const { cancelled, operation } = await cancel(w, p);
    w.chain.getAddressNonce = read;
    assert.deepEqual([cancelled, operation.status, eventsOf(w, p, 'cancelled').length, eventsOf(w, p, 'payment_close_checked').length], [true, 'cancelled', 1, 1], answer);
  }
});

test('a readback without a hash that finds the number used puts it on record, and an older answer of the node then ends nothing', async (t) => {
  for (const source of ['refuses the transfer', 'cannot be read']) {
    const world = await overtaken(t), { w, p, asked } = world, verify = () => w.service.verifyDeal({ accountId: w.accountId, operationId: p.operationId });
    if (source === 'cannot be read') {
      const restore = await journalGetFails(world);
      await assert.rejects(verify(), source);
      restore();
    } else assert.equal((await verify()).verification.outcome, 'not_broadcast', source);
    assert.deepEqual([w.operation(p).status, deferred(w, p), usedNonces(w, p)], ['payment_handoff', [p.expectedNonce], []], source);
    w.chainNonce = p.createNonce;
    await staysHeld(w, p, `${source}, then an older answer of the node`);
    await blocked(w, source);
    w.chainNonce = p.expectedNonce;
    await staysOpen(world, source);
    assert.deepEqual([deferred(w, p), asked], [[p.expectedNonce], []], source);
  }
});

test('an answer below the saved number shows no used number and ends nothing', async (t) => {
  const world = await overtaken(t), { w, p } = world, before = await stateOf(w);
  w.chainNonce = p.createNonce - 1;
  await staysHeld(w, p);
  assert.equal(await stateOf(w), before);
  w.chainNonce = p.expectedNonce;
  await staysOpen(world);
});

test('a number that was used while the cancel ran is judged as used and keeps the purchase held', async (t) => {
  const { w, p } = await overtaken(t, { write: null }), request = await signPayment(w, p), { getAddressNonce } = w.chain;
  await w.recordPasses(request.tx, [['p1', 'signed']]);
  w.node.set(p, { hash: request.hash, mode: 'not-found' });
  w.chain.getAddressNonce = async () => { w.chain.getAddressNonce = getAddressNonce; return p.createNonce; };
  await staysHeld(w, p);
  assert.deepEqual([w.operation(p).status, w.history(p).at(-1).type, usedNonces(w, p)], ['payment_handoff', 'payment_nonce_used', [{ nonce: p.expectedNonce }]]);
});

test('the reader is asked again in the transaction that ends the purchase: any answer but the same one writes nothing', async (t) => {
  for (const [name, last] of [['signed', () => 'signed'], ['unknown', () => 'unknown'], ['a promise', () => Promise.reject(new Error('TEST-late'))], ['a throw', () => { throw new Error('TEST-late'); }]]) {
    const world = await overtaken(t, { own: true }), { w, p, relay } = world, unsigned = relay.read, transactionOpen = [];
    noted(p.expectedNonce)(world); // the first read of the used number is saved before the end is tried
    const before = await stateOf(w);
    let asks = 0;
    relay.read = () => { asks += 1; transactionOpen.push(inTransaction(w.db)); return asks === 1 ? 'unsigned' : last(); };
    await staysHeld(w, p, name);
    assert.deepEqual([asks, transactionOpen, await stateOf(w)], [2, [false, true], before], name);
    relay.read = unsigned;
    await endsNow(world, name);
  }
});

test('a change while the source is asked, or a source that cannot be read, ends nothing', async (t) => {
  for (const [name, change, check = staysHeld] of [
    ['a hash was named', event('payment_hash_reported', { txHash: OTHER })],
    ['the number was put on record', (world) => event('payment_nonce_used', { nonce: world.p.expectedNonce })(world)],
    ['the saved payment changed', cell('write_coordinates', 'expected_nonce', (nonce) => nonce + 1)],
    ['the status changed', cell('operations', 'status', () => 'payment_uncertain')],
    ['the source cannot be read', () => { throw new Error('TEST-unread'); }, waitsForJournal],
  ]) {
    const world = await overtaken(t, { own: true }), { w, p } = world;
    let undo;
    whileDeciding(w, async () => { undo = await change(world); });
    await check(w, p, name);
    assert.deepEqual([w.operation(p).status, eventsOf(w, p, 'cancelled')], [name === 'the status changed' ? 'payment_uncertain' : 'payment_handoff', []], name);
    if (!undo) {
      w.chainNonce = p.createNonce;
      await staysHeld(w, p, `${name}, then an older answer of the node`);
      assert.deepEqual(deferred(w, p), [p.expectedNonce], name);
      w.chainNonce = p.expectedNonce;
    }
    await undo?.();
    await endsNow(world, name);
  }
});

test('a handed-over payment whose saved coordinates are missing stays held, and the cancel ends it once they are back', async (t) => {
  for (const status of ['payment_handoff', 'payment_uncertain']) {
    const { w, p, asked } = await begun(t, { fileBacked: false });
    cell('operations', 'status', () => status)({ w, p });
    const row = w.db.prepare('SELECT * FROM write_coordinates WHERE operation_id = ?').get(p.operationId), names = Object.keys(row);
    sql(w, 'DELETE FROM write_coordinates WHERE operation_id = ?', p.operationId);
    const before = await stateOf(w);
    const { operation, ...held } = await cancel(w, p);
    assert.deepEqual([held, operation], [{ cancelled: false, message: detailsMissing(p.operationId), reasonCode: 'payment_details_missing' }, w.operation(p)], status);
    assert.deepEqual([asked, await stateOf(w), w.operation(p).status], [[], before, status]);
    await blocked(w, status);
    sql(w, `INSERT INTO write_coordinates (${names.join()}) VALUES (${names.map(() => '?').join()})`, ...Object.values(row));
    await cancel(w, p);
    await endedOnce(w, p, status);
  }
});

test('without its saved coordinates a purchase that was never handed over is cancelled over a close too, and a handed-over one is held without a close', async (t) => {
  for (const [options, status] of [[{}, 'awaiting_approval'], [{ closePayment: undefined }, 'payment_handoff']]) {
    const { w, p } = await begun(t, { fileBacked: false, ...options });
    cell('operations', 'status', () => status)({ w, p });
    sql(w, 'DELETE FROM write_coordinates WHERE operation_id = ?', p.operationId);
    if ('closePayment' in options) await assert.rejects(w.handOff('TEST-meanwhile', { createNonce: p.createNonce, listingId: 'TEST-meanwhile' }), code('unresolved_payment'));
    // Phase 0 cancelled the handed-over one. It stays held because the buyer could then confirm a second payment while the first may still land.
    const held = 'closePayment' in options, answer = await cancel(w, p);
    assert.equal(answer.cancelled, !held, status);
    if (held) assert.equal(answer.message, detailsMissing(p.operationId));
    assert.equal(w.operation(p).status, held ? status : 'cancelled');
    if (!held) await w.handOff('TEST-next', { createNonce: p.createNonce }, p);
  }
});

test('without a close, or with one the relay never needed, each cancel answers and saves the same', async (t) => {
  const ended = 'native payment cancelled before issue; chain nonce and source journal show nothing sent, and the source refuses this transfer';
  const kept = 'issued native delivery cannot be cancelled/reissued; readback only', claimed = 'cancel refused: the operator source already claimed this native transfer; readback only';
  for (const [name, options, answer, spoil, expected] of [
    ['only the reader, signed', { closePayment: undefined }, 'signed', null, [false, /^Not cancelled: nothing shows that this payment was never sent\./, 'payment_uncertain', kept]],
    ['no close beside the reader, signed', { closePayment: null }, 'signed', null, [false, /^Not cancelled: nothing shows that this payment was never sent\./, 'payment_uncertain', kept]],
    ['only the reader, unsigned', { closePayment: undefined }, 'unsigned', null, [true, null, 'cancelled', ended]],
    ['only the reader, claimed', { closePayment: undefined }, 'signed', (w, p) => w.claimRow(p), [false, /^Not cancelled: the wallet had already started sending this payment/, 'payment_uncertain', claimed]],
    ['a close and an unsigned payment', {}, 'unsigned', null, [true, null, 'cancelled', ended]],
  ]) {
    const { w, p, relay, asked } = await begun(t, { fileBacked: false, ...options }), events = w.history(p);
    relay.read = () => answer;
    await spoil?.(w, p);
    const { cancelled, message = null, operation } = await cancel(w, p);
    const changes = w.history(p).slice(events.length);
    if (cancelled) {
      await endedOnce(w, p, name);
      changes.shift();
    }
    const [status, ...more] = changes;
    if (expected[1]) assert.match(message, expected[1], name); else assert.equal(message, null, name);
    assert.deepEqual([cancelled, operation.status, status.type, status.data.reason, more], [expected[0], expected[2], expected[2], expected[3], []], name);
    assert.deepEqual([asked, (await cancellations(w)).length], [[], cancelled ? 1 : 0], name);
  }
});

async function reportFailure(w, p, signed) {
  w.node.set(p, { ...signed, mode: 'failed' });
  return (await w.reportPortal(p, signed.hash)).verification.outcome;
}

// A begun payment whose reported transfer the chain shows as failed. `then` runs once, after the source kept the cancelled transfer.
async function failedPayment(t, options = {}) {
  const after = { then: null };
  const world = await begun(t, { sourceMembers: (source) => ({ cancelNativeTransfer: async (input) => {
    const held = await source.cancelNativeTransfer(input), { then } = after;
    after.then = null;
    then?.();
    return held;
  } }), ...options }), { w, p } = world;
  const signed = w.signedTransfer(p);
  await w.sendRecorded(p, { hash: signed.hash });
  assert.equal(await reportFailure(w, p, signed), 'execution_failed');
  return { ...world, after, hash: signed.hash };
}
const FAILED = 'native payment execution failed; its exact hash stands as failed in a confirmed block and is never applied again';
// Its amounts and the wallet are free: the next purchase is handed out at the next number.
const walletFree = (w) => w.handOff('TEST-next', { createNonce: w.chainNonce });
const failureChecks = (w, p) => eventsOf(w, p, 'payment_failure_checked').map(({ data }) => data);
// The purchase is ended by its failed transfer: the check is the event right before the end, once, and nothing was closed.
function failedOnce({ w, p, asked, hash }) {
  const { nonceFence } = w.coordinates.get(p.operationId), [checked, ended] = w.history(p).slice(-2);
  assert.deepEqual([checked.type, checked.data], ['payment_failure_checked', { txHash: hash, nonceFence }]);
  assert.deepEqual([ended.type, ended.data], ['cancelled', { reason: FAILED, txHash: hash, nonceFence }]);
  assert.deepEqual([w.operation(p).status, failureChecks(w, p).length, eventsOf(w, p, 'cancelled').length, eventsOf(w, p, 'payment_close_checked'), asked], ['cancelled', 1, 1, [], []]);
}

test('a payment that failed on the chain is cancelled by its own proof: over a host that closes payments that check is saved with the end, and a repeated cancel saves no other', async (t) => {
  const world = await failedPayment(t), { w, p } = world;
  assert.equal((await cancel(w, p)).cancelled, true);
  failedOnce(world);
  const rows = w.rows();
  await assert.rejects(cancel(w, p), code('invalid_state'));
  assert.equal(w.rows(), rows);
  await walletFree(w);
});

test('without a close a payment that failed on the chain ends as before, with no check of its failure', async (t) => {
  for (const closePayment of [undefined, null]) {
    const { w, p, hash } = await failedPayment(t, { fileBacked: false, closePayment }), { nonceFence } = w.coordinates.get(p.operationId);
    assert.equal((await cancel(w, p)).cancelled, true);
    assert.deepEqual([w.operation(p).status, failureChecks(w, p), w.history(p).at(-1).data], ['cancelled', [], { reason: FAILED, txHash: hash, nonceFence }]);
    await walletFree(w);
  }
});

// The service's own chain and the source's node each answer the payer number. One of them answers it as used; later answers show it unused. Neither is read.
test('a failed payment without the node\'s rule for hashes of a block stays held whatever number its node or another one answers, also at a higher block and after a restart, and ends with that rule', async (t) => {
  for (const options of [{}, { closePayment: undefined }]) {
    for (const [by, other] of [['chainNonce', 'sourceNonce'], ['sourceNonce', 'chainNonce']]) {
      const { w, p, asked, hash } = await failedPayment(t, options), why = `${by}, ${'closePayment' in options ? 'without' : 'with'} a close`;
      w.networkInfo = networkInfoWithoutHashRule();
      w[other] = p.createNonce; // the other node is behind and never sees the use
      w[by] = p.expectedNonce;
      const first = await cancel(w, p);
      assert.deepEqual([first.cancelled, first.message], [false, failureUnproven(hash)], why);
      for (const when of ['at once', 'at a higher block', 'after a restart']) {
        if (when === 'at a higher block') w.head = 1_000_000;
        if (when === 'after a restart') await w.restart();
        w[by] = p.createNonce;
        const { cancelled, message } = await cancel(w, p);
        assert.deepEqual([cancelled, message], [false, failureUnproven(hash)], `${why}, ${when}`);
        assert.deepEqual([w.operation(p).status, eventsOf(w, p, 'cancelled'), failureChecks(w, p), asked], ['payment_uncertain', [], [], []], `${why}, ${when}`);
        assert.equal(w.history(p).filter(({ data }) => data?.usedNonce === p.expectedNonce).length, 0, `${why}, ${when}: no number is read`);
        await blocked(w, `${why}, ${when}`);
      }
      w.networkInfo = by === 'sourceNonce' ? networkInfoBeforeNonceFork() : releaseNetworkInfo();
      assert.equal((await cancel(w, p)).cancelled, true, why);
      assert.deepEqual([w.operation(p).status, failureChecks(w, p).length], ['cancelled', 'closePayment' in options ? 0 : 1], why);
    }
  }
});

test('while the number fork is not active a record that also names the block of a used reading keeps no failed payment held', async (t) => {
  for (const options of [{}, { closePayment: undefined }]) {
    const { w, p } = await failedPayment(t, options);
    w.networkInfo = networkInfoBeforeNonceFork();
    event('cancel_deferred', { reason: 'the payer nonce was read as used by this block', usedNonce: p.expectedNonce, readBy: 1 })({ w, p });
    const { cancelled, message } = await cancel(w, p);
    assert.deepEqual([cancelled, message, w.operation(p).status, eventsOf(w, p, 'cancelled').length], [true, undefined, 'cancelled', 1]);
    await walletFree(w);
  }
});

test('while the number fork is not active a used number that another check saves while the source reads the failed payment changes nothing', async (t) => {
  for (const options of [{}, { closePayment: undefined }]) {
    const { w, p, after } = await failedPayment(t, options);
    w.networkInfo = networkInfoBeforeNonceFork();
    w.chainNonce = p.createNonce;
    after.then = () => event('cancel_deferred', { reason: 'TEST-other-check', usedNonce: p.expectedNonce })({ w, p });
    assert.equal((await cancel(w, p)).cancelled, true);
    assert.deepEqual([w.operation(p).status, eventsOf(w, p, 'cancelled').length, failureChecks(w, p).length], ['cancelled', 1, 'closePayment' in options ? 0 : 1]);
    w.chainNonce = p.expectedNonce;
    await walletFree(w);
  }
});

test('a failed transaction reported on another purchase ends nothing there, also after a restart, and that purchase is settled by its own payment', async (t) => {
  for (const [name, answer] of [['its relay signed that payment', 'signed'], ['its relay knows no payment', 'unsigned'], ['the host closes no payments', null]]) {
    const world = await failedPayment(t, answer ? {} : { closePayment: undefined }), { w, p: failed, relay, asked } = world;
    assert.equal((await cancel(w, failed)).cancelled, true);
    if (answer) failedOnce(world);
    w.price = { amount: '3.5', amountOs: '3500000000' };
    const p = await w.handOff('TEST-second', { createNonce: failed.createNonce });
    assert.equal(w.coordinates.get(p.operationId).expectedNonce, w.coordinates.get(failed.operationId).expectedNonce);
    relay.read = () => answer;
    const held = async (when) => {
      const { operation, verification } = await w.reportPortal(p, world.hash);
      assert.deepEqual([operation.status, verification.outcome], ['payment_uncertain', 'pointer_rejected'], `${name}, ${when}`);
      assert.equal((await cancel(w, p)).cancelled, false, `${name}, ${when}`);
      assert.deepEqual([w.operation(p).status, w.coordinates.get(p.operationId).reportedTxHash, failureChecks(w, p), eventsOf(w, p, 'cancelled'), asked], ['payment_uncertain', null, [], [], []], `${name}, ${when}`);
      await blocked(w, `${name}, ${when}`);
    };
    await held('first');
    await w.restart();
    await held('after a restart');
    const { hash } = w.signedTransfer(p);
    w.node.set(p, { hash });
    assert.equal((await w.reportPortal(p, hash)).verification.outcome, 'verified', name);
    assert.deepEqual([w.operation(p).status, w.operation(failed).status], ['settled_verified', 'cancelled'], name);
  }
});

test('after a failed payment is cancelled its source refuses the same terms at the same number, also after a restart, and takes other terms', async (t) => {
  for (const options of [{}, { closePayment: undefined }]) {
    const world = await failedPayment(t, options), { w, p } = world, { expectedNonce } = w.coordinates.get(p.operationId);
    assert.equal((await cancel(w, p)).cancelled, true);
    for (const when of ['TEST-same-before', 'TEST-same-after-restart']) {
      if (when !== 'TEST-same-before') await w.restart();
      await assert.rejects(w.handOff(when, { createNonce: p.createNonce }), /payment_terms_cancelled/, when);
      const same = w.db.prepare('SELECT id FROM operations WHERE idempotency_key = ?').get(when).id;
      assert.deepEqual([w.coordinates.get(same), w.history({ operationId: same }).filter(({ type }) => type === 'payment_handoff')], [null, []], when);
      await w.service.cancel({ accountId: w.accountId, operationId: same });
    }
    w.price = { amount: '3.5', amountOs: '3500000000' };
    const other = await w.handOff('TEST-other-terms', { createNonce: p.createNonce });
    assert.equal(w.coordinates.get(other.operationId).expectedNonce, expectedNonce);
  }
});

test('a failed transaction ends a purchase only when it sends its price to its payee, and only while no other operation names its hash', async (t) => {
  const own = (w, p) => transferContent(w.coordinates.get(p.operationId)), send = (content, args) => ({ ...content, data: ['native', { nativeOperation: 'send', args }] });
  const world = await begun(t), { w, p } = world, content = own(w, p), payer = content.from;
  const ownPayment = w.signedTransfer(p);
  const report = (name, value) => reportFailure(w, p, value === content ? ownPayment : w.signedTransfer(p, value));
  for (const [name, value] of [
    ['another amount', { ...send(content, [content.to, '1']), amount: '1' }],
    ['another payee', { ...send(content, [payer, content.amount]), to: payer }],
    ['another payee in the signed call only', send(content, [payer, content.amount])],
    ['another payee beside the signed call only', { ...content, to: payer }],
    ['another call', { ...content, data: ['native', { nativeOperation: 'other', args: content.data[1].args }] }],
    ['another type', { ...content, type: 'storageProgram' }],
  ]) {
    assert.equal(await report(name, value), 'pointer_rejected', name);
    await staysHeld(w, p, name);
    assert.deepEqual([failureChecks(w, p), w.operation(p).status], [[], 'payment_uncertain'], name);
  }
  await w.sendRecorded(p, ownPayment);
  assert.equal(await report('its own', content), 'execution_failed');
  world.other = await w.seedCommitted('TEST-other', { createNonce: p.createNonce });
  const reported = { ...w.db.prepare('SELECT * FROM write_coordinates WHERE operation_id = ?').get(p.operationId), operation_id: world.other.operationId, observation: null }, names = Object.keys(reported);
  sql(w, `INSERT INTO write_coordinates (${names.join()}) VALUES (${names.map(() => '?').join()})`, ...Object.values(reported));
  assert.equal((await cancel(w, p)).cancelled, false, 'it is reported on another operation');
  assert.deepEqual(failureChecks(w, p), []);
  assert.equal(await report('reported on another operation', content), 'pointer_rejected');
  sql(w, 'DELETE FROM write_coordinates WHERE operation_id = ?', world.other.operationId);
  assert.equal(await report('its own, reported nowhere else', content), 'execution_failed');
  const event = (operationId) => sql(w, "INSERT INTO operation_events (operation_id, seq, at, type, data) VALUES (?, 900, ?, 'cancelled', ?)", operationId, iso(NOW), JSON.stringify({ txHash: ownPayment.hash }));
  event(world.other.operationId);
  const refused = await cancel(w, p);
  assert.deepEqual([refused.cancelled, refused.operation.status, failureChecks(w, p)], [false, 'payment_uncertain', []], 'another operation names it');
  assert.equal(await report('named by an event of another operation', content), 'pointer_rejected');
  sql(w, "INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) SELECT 'TEST-account', 'TEST-issuer', 'TEST-subject', created_at FROM accounts WHERE id = ?", w.accountId);
  sql(w, "UPDATE operations SET account_id = 'TEST-account' WHERE id = ?", world.other.operationId);
  assert.equal(await report('named by an operation of another account', content), 'pointer_rejected');
  sql(w, 'DELETE FROM operation_events WHERE seq = 900');
  assert.equal(await report('its own again', content), 'execution_failed');
  assert.equal((await cancel(w, p)).cancelled, true);
  assert.deepEqual([w.operation(p).status, failureChecks(w, p).length], ['cancelled', 1]);
});

test('a failed transaction whose content cannot be read keeps the reported hash, and ends the purchase once it can', async (t) => {
  const world = await begun(t), { w, p } = world, content = transferContent(w.coordinates.get(p.operationId));
  const send = (args) => ({ ...content, data: ['native', { nativeOperation: 'send', args }] });
  for (const [name, value, expected = 'transaction_unconfirmed'] of [
    ['no signed call', { ...content, data: undefined }, 'chain_unavailable'],
    ['no type', { ...content, type: undefined }, 'chain_unavailable'],
    ['no call name', { ...content, data: ['native', { args: content.data[1].args }] }],
    ['no arguments', send(undefined)],
    ['an amount that is no text', send([content.to, { value: content.amount }])],
    ['a payee that is no address', { ...content, to: null }],
  ]) {
    const signed = w.signedTransfer(p, value);
    assert.equal(await reportFailure(w, p, signed), expected, name);
    assert.deepEqual([w.operation(p).status, w.coordinates.get(p.operationId).reportedTxHash, failureChecks(w, p), eventsOf(w, p, 'pointer_rejected')], ['broadcast_reported', signed.hash, [], []], name);
    await blocked(w, name);
  }
  const signed = w.signedTransfer(p);
  await w.sendRecorded(p, { hash: signed.hash });
  assert.equal(await reportFailure(w, p, signed), 'execution_failed');
  assert.equal((await cancel(w, p)).cancelled, true);
  failedOnce({ ...world, hash: signed.hash });
  await walletFree(w);
});

test('a failed hash that was also reported by mistake on a purchase with another transfer still ends its own purchase', async (t) => {
  for (const [options, fields] of [[{}, ['amount_os', 'target', 'from_address', 'expected_nonce', 'network']], [{ closePayment: undefined }, ['amount_os']]]) {
    for (const field of fields) {
      const { w, p, hash } = await failedPayment(t, options), other = await w.seedCommitted('TEST-other', { createNonce: p.createNonce });
      const saved = w.db.prepare('SELECT * FROM write_coordinates WHERE operation_id = ?').get(p.operationId), names = Object.keys(saved);
      const row = { ...saved, operation_id: other.operationId, observation: null, reported_tx_hash: null };
      sql(w, `INSERT INTO write_coordinates (${names.join()}) VALUES (${names.map(() => '?').join()})`, ...Object.values(row));
      sql(w, "INSERT INTO operation_events (operation_id, seq, at, type, data) VALUES (?, 900, ?, 'pointer_rejected', ?)", other.operationId, iso(NOW), JSON.stringify({ txHash: hash }));
      assert.equal((await cancel(w, p)).cancelled, false, `the same transfer, before ${field}`);
      sql(w, `UPDATE write_coordinates SET ${field} = ? WHERE operation_id = ?`, field === 'expected_nonce' ? saved.expected_nonce + 1 : `${saved[field]}1`, other.operationId);
      await w.reportPortal(p, hash);
      assert.equal((await cancel(w, p)).cancelled, true, field);
    }
  }
});

test('a change after the failure was proven keeps the purchase held with no check saved, and the next cancel ends it once', async (t) => {
  const world = await failedPayment(t), { w, p, after } = world, other = await w.seedCommitted('TEST-other', { createNonce: p.createNonce }), observed = (change) => cell('write_coordinates', 'observation', json(change));
  w.chainNonce = p.expectedNonce; // seeding the other purchase moved it back
  for (const [change, set, answer = [false, HELD]] of [
    ['its status changed', cell('operations', 'status', () => 'broadcast_reported')],
    ['another process ended it', cell('operations', 'status', () => 'cancelled'), [true, undefined]],
    ['its payment is verified', cell('write_coordinates', 'verified_at', () => iso(NOW))],
    ['another hash is reported', cell('write_coordinates', 'reported_tx_hash', () => 'd4'.repeat(32))],
    ['the saved observation is of another hash', observed((value) => { value.txHash = 'd4'.repeat(32); })],
    ['the saved observation is no failure', observed((value) => { value.txStatus = 'confirmed'; })],
    ['no observation is saved', cell('write_coordinates', 'observation', () => null)],
    ['another operation names its hash', ({ w, hash }) => { const id = w.operation(other).id; sql(w, "INSERT INTO operation_events (operation_id, seq, at, type, data) VALUES (?, 900, ?, 'cancelled', ?)", id, iso(NOW), JSON.stringify({ txHash: hash })); return () => sql(w, 'DELETE FROM operation_events WHERE seq = 900'); }],
  ]) {
    await t.test(change, async () => {
      let undo = null, changed = null;
      after.then = () => { undo = set(world); changed = w.rows(); };
      try {
        const { cancelled, message } = await cancel(w, p);
        assert.deepEqual([[cancelled, message], failureChecks(w, p)], [answer, []]);
        assert.equal(w.rows(), changed, 'the cancel writes nothing to the purchase');
      } finally { undo?.(); }
    });
  }
  assert.equal((await cancel(w, p)).cancelled, true);
  failedOnce(world);
});

test('a failed payment that cannot be proven failed now, or whose node lacks the rule for hashes of a block, stays open with no check saved', async (t) => {
  for (const [name, set] of [
    ['the chain shows it executed', ({ w, p, hash }) => w.node.set(p, { hash, mode: 'executed' })],
    ['the chain does not show it', ({ w, p, hash }) => w.node.set(p, { hash, mode: 'not-found' })],
    ['the node lacks the rule for hashes of a block', ({ w, p }) => { w.networkInfo = networkInfoWithoutHashRule(); w.chainNonce = p.expectedNonce; }],
    ['the source does not keep the cancelled transfer', ({ w }) => { w.native.journal.put = async () => { throw new Error('TEST-put-failed'); }; }],
  ]) {
    await t.test(name, async (t) => {
      const world = await failedPayment(t, { fileBacked: false }), { w, p } = world;
      await set(world);
      const { cancelled } = await cancel(w, p).catch(() => ({ cancelled: false }));
      assert.deepEqual([cancelled, failureChecks(w, p), eventsOf(w, p, 'cancelled')], [false, [], []]);
    });
  }
});

test('the checked failure and the end are saved together or not at all', async (t) => {
  const world = await failedPayment(t), { w, p } = world;
  for (const [name, when] of [['the check', "INSERT ON operation_events WHEN NEW.type = 'payment_failure_checked'"], ['the status', "UPDATE OF status ON operations WHEN NEW.status = 'cancelled'"], ['the event of the end', "INSERT ON operation_events WHEN NEW.type = 'cancelled'"]]) {
    await t.test(`${name} cannot be saved`, async () => {
      w.db.exec(`CREATE TRIGGER TEST_refuse BEFORE ${when} BEGIN SELECT RAISE(ABORT, 'TEST-refused'); END`);
      await assert.rejects(cancel(w, p), /TEST-refused/);
      w.db.exec('DROP TRIGGER TEST_refuse');
      assert.deepEqual([w.operation(p).status, failureChecks(w, p), eventsOf(w, p, 'cancelled')], ['payment_uncertain', [], []]);
    });
  }
  assert.equal((await cancel(w, p)).cancelled, true);
  failedOnce(world);
});

test('a close is taken only as a function beside a relay reader', async (t) => {
  for (const options of [{ closePayment: () => 'closed' }, { signedLane: () => 'signed', closePayment: 'closed' }, { signedLane: () => 'signed', closePayment: {} }]) {
    await assert.rejects(retainedLaneWorld(t, standIns, options), { name: 'TypeError', message: 'closePayment must be a function given with signedLane' });
  }
});

// ---- a stop at each write, and two processes ----

function child(fixture, input, onLine = () => {}) {
  return new Promise((resolve, reject) => {
    const path = fileURLToPath(new URL(`./fixtures/${fixture}.mjs`, import.meta.url));
    const process_ = spawn(process.execPath, [...process.execArgv, path, JSON.stringify(input)], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, NODE_TEST_CONTEXT: '' } });
    let stdout = '', stderr = '';
    process_.stdout.on('data', (chunk) => { stdout += chunk; if (stdout.includes('\n')) onLine(process_); });
    process_.stderr.on('data', (chunk) => { stderr += chunk; });
    process_.on('error', reject);
    process_.on('close', (_code, signal) => resolve({ signal, stdout, stderr }));
  });
}
const cancelElsewhere = (w, p, options, onLine) => child('payment-close-child', { directory: w.directory, wallet: w.wallet.address, operationId: p.operationId, chainNonce: w.chainNonce, ...options }, onLine);

for (const [at, stop, entries] of [['closed', 'the payment is closed', 0], ['entered', 'the source keeps the cancellation', 1], ['checked', 'the close is confirmed', 1], ['marked', 'that confirmation is written', 1], ['ended', 'the status is saved', 1]]) {
  test(`a process that ends right after ${stop} leaves the purchase ${at === 'ended' ? 'ended' : 'held, and the next cancel finishes it'} once`, async (t) => {
    const { w, p } = await begun(t), rows = w.rows(), { signal, stderr } = await cancelElsewhere(w, p, { at });
    assert.equal(signal, 'SIGKILL', stderr);
    await w.restart();
    assert.deepEqual([w.table('TEST_relay'), (await cancellations(w)).length], [JSON.stringify([{ operation_id: p.operationId, closed: 1 }]), entries]);
    if (at !== 'ended') {
      assert.equal(w.rows(), rows, 'the purchase file is as it was, so the purchase still holds the wallet');
      assert.equal((await cancel(w, p)).cancelled, true);
    }
    await endedOnce(w, p);
    assert.ok(await w.handOff('TEST-after', { createNonce: p.expectedNonce }));
  });
}

test('two processes that cancel the same purchase at once end it once', async (t) => {
  const { w, p, relay } = await begun(t);
  w.db.exec('PRAGMA busy_timeout = 10000');
  let firstPass, here = null;
  const passed = new Promise((resolve) => { firstPass = resolve; });
  relay.read = (db, question) => { firstPass(); return signedLane(db, question); };
  // The other process holds the payer's lane, its entry written, while this one passes its first check and asks for the same lane.
  const there = await cancelElsewhere(w, p, { at: 'entered', wait: true }, (process_) => { here ??= cancel(w, p); passed.then(() => process_.stdin.end()); });
  assert.deepEqual(JSON.parse(there.stdout.split('\n')[1]), { cancelled: true, status: 'cancelled' }, there.stderr);
  const { cancelled, operation } = await here;
  assert.deepEqual([cancelled, operation.status], [true, 'cancelled']);
  await endedOnce(w, p);
});

// ---- under a profile of an own network ----

test('the decision and the source\'s entry hold under an own network\'s profile, and end with it', async (t) => {
  const own = await ownNetwork(t), native = own.run(() => passiveNativeWorld({ pins: { chainIdentity: own.rig.chain.genesisHash, endpoint: own.endpoint } })), { source, writes } = native;
  const world = await begun(t, { fileBacked: false }), { w, p } = world, at = (terms) => ({ ...terms, domain: { ...terms.domain, chainIdentity: own.rig.chain.genesisHash }, protocol: { ...terms.protocol, transportBinding: source.transportBinding } });
  const operation = w.operation(p), coordinates = w.coordinates.get(p.operationId), approval = w.db.prepare('SELECT * FROM approvals WHERE operation_id = ?').get(p.operationId);
  const rows = { operation: { ...operation, terms: at(operation.terms) }, coordinates, events: w.history(p), payerNonce: coordinates.nonceFence, signedLane: () => 'signed', closing: { approval, original: coordinates } };
  const decide = (earlier) => decideWalletRelease({ sourceCapability: source, ...rows, earlier });
  const input = { address: w.wallet.address, operationId: p.operationId, payload: coordinates.payload, closing: true };
  const earlier = await own.run(() => decide());
  assert.deepEqual([earlier.proof, earlier.identity.chainIdentity], ['close-required', own.rig.chain.genesisHash]);
  await assert.rejects(own.run(() => decideWalletRelease({ sourceCapability: source, ...rows, operation })), uncertain, 'terms of another chain');
  const unissued = async () => canonicalize(await decide(earlier)) === canonicalize(earlier);
  assert.deepEqual(await own.run(() => source.cancelNativeTransfer({ ...input, unissued: async () => false })), { cancelled: false, claimed: null });
  assert.deepEqual(writes, []);
  assert.deepEqual(await own.run(() => source.cancelNativeTransfer({ ...input, unissued })), { cancelled: true, claimed: null, proof: PROOF });
  assert.deepEqual([writes.length, await own.run(() => source.nativeTransferCancelled(w.wallet.address, coordinates.payload))], [1, true]);
  await own.close();
  await assert.rejects(own.run(() => source.cancelNativeTransfer({ ...input, operationId: 'TEST-later', unissued: async () => true })));
  await assert.rejects(source.cancelNativeTransfer({ ...input, operationId: 'TEST-later', unissued: async () => true }));
  assert.equal(writes.length, 1);
});

test('cancellation guidance distinguishes a closed payment from a handoff cancelled under older rules', async t => {
  for (const older of [false, true]) {
    const { w, p } = await begun(t);
    if (older) {
      w.ops.transition(p.operationId, 'payment_handoff', 'cancelled', { data: { reason: 'cancelled by account owner', nonceFence: 1 } });
    } else assert.equal((await cancel(w, p)).cancelled, true);
    const { next } = w.service.status(w.accountId, p.operationId, p.token);
    if (older) assert.match(next, /A late payment can still settle it/);
    else assert.equal(next, 'This purchase was cancelled because no payment was sent or because its payment transaction can no longer execute.');
    assert.doesNotMatch(next, /nonce|account number|slot/i);
  }
});

for (const closing of [false, true]) {
  test(`an unissued payment saves its check and cancellation together, relay close available: ${closing}`, async t => {
    const { w, p, relay } = await begun(t, closing ? {} : { closePayment: undefined });
    relay.read = () => 'unsigned';
    const before = w.history(p);
    w.db.exec("CREATE TRIGGER TEST_refuse BEFORE INSERT ON operation_events WHEN NEW.type = 'cancelled' BEGIN SELECT RAISE(ABORT, 'TEST-refused'); END");
    await assert.rejects(cancel(w, p), error => /TEST-refused/.test((error.cause ?? error).message));
    assert.deepEqual(w.history(p), before);
    assert.equal(w.operation(p).status, 'payment_handoff');
    w.db.exec('DROP TRIGGER TEST_refuse');
    assert.equal((await cancel(w, p)).cancelled, true);
    await endedOnce(w, p);
    await w.restart();
    await w.issue('TEST-rebuy', { createNonce: p.expectedNonce });
  });
}
