// A purchase whose payment the host's relay began and that never got further: which cancel closes and ends it, and what keeps it open
// with nothing written. Everything runs through the real purchase service, protocol, stores, wallet journal and native transport;
// closing-relay.mjs stands in for the host. Keys, the seller and the node are synthetic, and nothing leaves this machine.
import { BOUND_PIN_VERSION, NOW, confirmPayment, leasePayment, openPaymentRelay, sendPayment, signPayment } from './helpers/native-payment-relay.mjs'; // first: it installs the purchase-admission hook
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs';
import './helpers/wire-client-fixture.mjs';
import { beginPayment, closePayment, signedLane } from './helpers/closing-relay.mjs';
import { networkInfoBeforeNonceFork, networkInfoWithoutHashRule, releaseNetworkInfo } from './helpers/network-info.mjs';
import { ownNetwork } from './helpers/own-network.mjs';
import { PAYEE, PAYER, passiveNativeWorld } from './helpers/passive-native-world.mjs';
import { createEphemeralWallet } from './fixtures/wallet.mjs';
import { installRetainedReadbackStandIns } from './helpers/retained-native-readback-stand-ins.mjs';
import { inTransaction } from './helpers/sqlite-engine-floor.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld } = await import('./helpers/retained-native-lane-world-two-sided.mjs');
const { decideWalletRelease, paymentToClose } = await import('../src/devnet-demo/issued-readback.mjs');
const { BUYER_CANCEL, finishPaymentClose } = await import('../src/dacs/protocol-purchases.mjs');
const { nativeWalletLaneKey } = await import('../src/wallet/devnet-native-transport.mjs');
const { OperationError } = await import('../src/client-errors.mjs');
const { purchaseCommitment } = await import('../src/dacs/retained-native-lane-proof.mjs');
const { checkpoint } = await import('./helpers/payment-proof-world.mjs');

// Each rule below is checked for an ordinary and for a two-sided order.
function forBoth(name, run) {
  for (const twoSided of [false, true]) test(`${name} (${twoSided ? 'two-sided' : 'ordinary'} order)`, (t) => run(t, { twoSided }));
}

const HELD = 'This payment is still unresolved. The wallet remains held.';
const OTHER = 'b2'.repeat(32), OTHER_WALLET = `0x${'c3'.repeat(32)}`;
const failureUnproven = (hash) => `Not cancelled: this payment, transaction ${hash}, failed on the chain, but either nothing proves that it is never applied again, or another `
  + 'write of this wallet is still open. The payment stays held and the wallet cannot start another purchase. No second payment is sent for this purchase.';
const PROOF = 'closed-before-signing';
const iso = (ms) => new Date(ms).toISOString();
const code = (expected) => (error) => error?.code === expected;
const uncertain = code('payment_recovery_uncertain');

// A payment handed to the wallet whose relay took the first signed step. `relay.read` and `relay.close` replace the host's reader and
// close while a test sets them, and `asked` lists every question the close got.
async function begun(t, { twoSided = false, ...options } = {}) {
  const relay = { read: null, close: null }, asked = [];
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true, pinVersion: BOUND_PIN_VERSION, ownRpc: false, signedLane: (question) => (relay.read ?? signedLane)(w.db, question),
    closePayment: (question) => { asked.push(question); return (relay.close ?? closePayment)(w.db, question); }, ...options });
  const p = await w.handOff('TEST-begun');
  if (twoSided) saveTwoSided(w, p);
  await w.service.nativePaymentLane({ operationId: p.operationId, token: p.token, key: p.key }); // the one-time wallet guard
  p.expectedNonce = w.coordinates.get(p.operationId).expectedNonce;
  w.lastCreate = p.createNonce;
  beginPayment(w.db, p.operationId);
  const { transfer } = await signPayment(w, p);
  for (const name of Object.keys(LISTS)) await putList(w, name, []);
  return { w, p, relay, asked, transfer };
}
// The world hands out an ordinary order. A two-sided handoff also saves its party check in the terms, and the start of the payment proof
// in its handoff event; the approval and that event name the same terms.
function saveTwoSided(w, p) {
  const { terms } = w.operation(p), { data } = w.history(p).find((event) => event.type === 'payment_handoff');
  terms.protocol.partyCheck = 'two-sided';
  const termsHash = contentHash(terms);
  w.db.prepare('UPDATE operations SET terms = ?, terms_hash = ? WHERE id = ?').run(JSON.stringify(terms), termsHash, p.operationId);
  w.db.prepare('UPDATE approvals SET terms_hash = ? WHERE operation_id = ?').run(termsHash, p.operationId);
  w.db.prepare("UPDATE operation_events SET data = ? WHERE operation_id = ? AND type = 'payment_handoff'")
    .run(JSON.stringify({ ...data, commitment: purchaseCommitment(w.operation(p)), proofStart: checkpoint(0) }), p.operationId);
}
const cancel = (w, p) => w.service.cancel({ accountId: w.accountId, operationId: p.operationId });
const eventsOf = (w, p, type) => w.history(p).filter((event) => event.type === type);
// Another purchase is refused at the handoff. Its CREATE keeps the number of the last one, because the wallet writes no second transaction
// at a number that a payment used, and the payer number that the chain answers stays as it was.
async function blocked(w, why) {
  const { chainNonce } = w;
  try { await assert.rejects(w.handOff(`TEST-blocked-${blocks++}`, { createNonce: w.lastCreate }), code('unresolved_payment'), why); } finally { w.chainNonce = chainNonce; }
}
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

const intentOf = async (w, p, { hash, tx }) => ({ stage: 'failed', hash, nonce: p.expectedNonce, signedTransaction: tx, networkBinding: await w.native.source.observeBinding() });

// ---- the two answers of the close ----

const WRONG = [['throws', () => { throw new Error('TEST-refused'); }], ['is a promise of the right word', (right) => Promise.resolve(right)], ['is a promise that rejects', () => Promise.reject(new Error('TEST-late'))],
  ['is the other step\'s word', (right) => (right === 'closed' ? 'checked' : 'closed')], ['is true', () => true], ['is missing', () => undefined], ['is an object', (right) => ({ answer: right })]];

// ---- a payment the relay never took, whose number another write used ----

const { transferContent } = await import('./helpers/retained-native-lane-world-two-sided.mjs');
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
// Once a check read the payer number as used, a two-sided purchase also saves that its proof explains that use (ruling 1).
function failedOnce({ w, p, asked, hash }) {
  const { nonceFence } = w.coordinates.get(p.operationId), [checked, ended] = w.history(p).slice(-2);
  const twoSided = w.operation(p).terms.protocol?.partyCheck === 'two-sided';
  const used = w.history(p).some(({ data }) => data?.nonce > nonceFence || data?.usedNonce > nonceFence);
  assert.deepEqual([checked.type, checked.data], ['payment_failure_checked', { txHash: hash, nonceFence, ...(twoSided && used && { numberExplained: true }) }]);
  assert.deepEqual([ended.type, ended.data], ['cancelled', { reason: FAILED, txHash: hash, nonceFence }]);
  assert.deepEqual([w.operation(p).status, failureChecks(w, p).length, eventsOf(w, p, 'cancelled').length, eventsOf(w, p, 'payment_close_checked'), asked], ['cancelled', 1, 1, [], []]);
}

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
const cancelElsewhere = (w, p, options, onLine) => child('payment-close-child-two-sided', { directory: w.directory, wallet: w.wallet.address, operationId: p.operationId, chainNonce: w.chainNonce, ...options }, onLine);


forBoth('a payment the relay never took ends once another write is read back at its number and its own signed payment is proven over, as without a close, and the next purchase goes through', async (t, order) => {
  const ends = [];
  // Compare both decisions for one buyer in independent stores.
  const buyerWallet = createEphemeralWallet(), hash = OTHER;
  for (const options of [{}, { closePayment: undefined }]) {
    // The other write alone says nothing about this payment, also at a second cancel.
    const open = await overtaken(t, { ...order, ...options, buyerWallet });
    for (const when of ['first', 'second']) await staysOpen(open, when);
    const world = await overtaken(t, { own: true, ...order, ...options, buyerWallet }), { w, p, reads } = world, before = w.history(p).length;
    await blocked(w);
    await endsNow(world);
    const { type, data } = w.history(p).at(-1);
    assert.deepEqual([usedNonces(w, p), w.history(p).length - before], [onRecord(p, options), 2], 'over a close the number that was read is saved, then the end');
    if (!('closePayment' in options)) assert.deepEqual(deferred(w, p), [p.expectedNonce]);
    assert.deepEqual([type, data.reason, data.consumedBy, data.nonce, data.nonceFence], ['cancelled', REFUSED, hash, p.expectedNonce, p.createNonce]);
    // Only a two-sided order saves this proof (display-source-cancel.test.mjs).
    assert.deepEqual(data.sourceCancelProof, order.twoSided ? { kind: 'operator-source-refused-consumed', payloadHash: w.coordinates.get(p.operationId).payloadHash,
      nonceFence: p.createNonce, expectedNonce: p.expectedNonce, chainNonce: p.expectedNonce, consumedBy: hash } : undefined);
    ends.push([{ ...data, ...(order.twoSided && { sourceCancelProof: { ...data.sourceCancelProof, payloadHash: 'checked above' } }) }, reads.length]);
    await assert.rejects(w.handOff('TEST-review', { createNonce: p.expectedNonce }), code('open_paid_order'));
    await w.handOff('TEST-next', { createNonce: p.expectedNonce }, p); // the buyer acknowledged the ended order first
  }
  assert.deepEqual(ends[0][0], ends[1][0]);
  assert.deepEqual(ends.map(([, reads]) => reads), [2, 0], 'the reader is asked for the decision and again for the end');
});

forBoth('while the write at its number is not read back yet the purchase stays open, and it ends once that write is and its own signed payment is proven over', async (t, order) => {
  const answers = [];
  for (const options of [{}, { closePayment: undefined }]) {
    const world = await overtaken(t, { write: { stage: 'submitted' }, own: true, ...order, ...options }), { w, p, saveWrite } = world;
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
    await endsNow(world);
  }
  assert.equal(answers[0], answers[1]);
});

test('without saved coordinates cancellation before handoff remains possible and a handoff stays held even without a close', async (t) => {
  for (const twoSided of [false, true]) {
    // An order that waits for its approval has no handoff, and the buyer's own records show nothing sent.
    const w = await retainedLaneWorld(t, standIns, { pinVersion: BOUND_PIN_VERSION, ownRpc: false, signedLane: (question) => signedLane(w.db, question), closePayment: (question) => closePayment(w.db, question) });
    const p = await w.seedCommitted('TEST-unpaid', { twoSided }), service = w.serviceWith(w.protocol, { purchaseChecks: { provenUnpaid: () => true } });
    assert.equal((await service.cancel({ accountId: w.accountId, operationId: p.operationId })).cancelled, true, `awaiting_approval, two-sided: ${twoSided}`);
    assert.equal(w.operation(p).status, 'cancelled');
    await w.handOff('TEST-next', { createNonce: p.createNonce });
  }
  for (const status of ['payment_handoff', 'payment_uncertain', 'broadcast_reported']) {
    const { w, p } = await begun(t, { twoSided: true, fileBacked: false, closePayment: undefined });
    cell('operations', 'status', () => status)({ w, p });
    sql(w, 'DELETE FROM write_coordinates WHERE operation_id = ?', p.operationId);
    if (status !== 'broadcast_reported') await staysHeld(w, p, status);
    await blocked(w, status);
    assert.equal(w.operation(p).status, status);
    assert.equal(w.sends(), 0);
  }
});

forBoth('repeated cancellation ends a failed payment once, on its own proof, without closing the relay', async (t, order) => {
  const world = await failedPayment(t, order), { w, p } = world;
  assert.equal((await cancel(w, p)).cancelled, true);
  failedOnce(world);
  const rows = w.rows();
  await assert.rejects(cancel(w, p), code('invalid_state'));
  assert.equal(w.rows(), rows);
  await walletFree(w);
});

forBoth('without a relay close a failed payment also ends on its own proof', async (t, order) => {
  for (const closePayment of [undefined, null]) {
    const { w, p, hash, asked } = await failedPayment(t, { ...order, fileBacked: false, closePayment }), { nonceFence } = w.coordinates.get(p.operationId);
    assert.equal((await cancel(w, p)).cancelled, true);
    assert.deepEqual([w.operation(p).status, eventsOf(w, p, 'cancelled').map(({ data }) => data), asked], ['cancelled', [{ reason: FAILED, txHash: hash, nonceFence }], []]);
    await walletFree(w);
  }
});

// The service's own chain and the source's node each read the payer number. One of them reads it as used; later answers show it unused.
// With the fork active the failed payment itself used the number, so its proof explains that use. When the source's node reads it, its fork
// is not active: a failed payment uses no number there, so nothing explains the use. That holds a two-sided order. An ordinary order ends on
// the proven failure alone, because its cancel does not read the payer number again (payment-close.test.mjs has the same cases).
forBoth('a failed payment whose number was once read as used ends an ordinary order, and a two-sided one only when its own proof explains that use, whatever its node or another one answers later, also at a higher block and after a restart', async (t, order) => {
  for (const options of [{}, { closePayment: undefined }]) {
    for (const [by, other] of [['chainNonce', 'sourceNonce'], ['sourceNonce', 'chainNonce']]) {
      const why = `${by}, ${'closePayment' in options ? 'without' : 'with'} a close`;
      await t.test(why, async (t) => {
        const { w, p, asked, hash } = await failedPayment(t, { ...order, ...options }), explained = by === 'chainNonce' || !order.twoSided;
        if (by === 'sourceNonce') w.networkInfo = networkInfoBeforeNonceFork();
        w[other] = p.createNonce; // the other node is behind and never sees the use
        w[by] = p.expectedNonce;
        const first = await cancel(w, p);
        assert.deepEqual([first.cancelled, first.message], explained ? [true, undefined] : [false, failureUnproven(hash)], why);
        if (!explained) {
          const read = w.history(p).filter(({ data }) => data?.nonce === p.expectedNonce || data?.usedNonce === p.expectedNonce);
          assert.ok(read.length > 0, `${why}: the number is on record`);
        }
        for (const when of ['at once', 'at a higher block', 'after a restart']) {
          if (when === 'at a higher block') w.head = 1_000_000;
          if (when === 'after a restart') await w.restart();
          w[by] = p.createNonce;
          if (explained) {
            await assert.rejects(cancel(w, p), code('invalid_state'), `${why}, ${when}`);
            assert.deepEqual([w.operation(p).status, eventsOf(w, p, 'cancelled').length, asked], ['cancelled', 1, []], `${why}, ${when}`);
            continue;
          }
          const { cancelled, message } = await cancel(w, p);
          assert.deepEqual([cancelled, message], [false, failureUnproven(hash)], `${why}, ${when}`);
          assert.deepEqual([w.operation(p).status, eventsOf(w, p, 'cancelled'), failureChecks(w, p), asked], ['payment_uncertain', [], [], []], `${why}, ${when}`);
          assert.equal(w.history(p).filter(({ data }) => data?.usedNonce === p.expectedNonce).length <= 1, true, `${why}, ${when}: saved once`);
          await blocked(w, `${why}, ${when}`);
        }
      });
    }
  }
});

forBoth('while the fork is not active a record that also names the block of a used reading holds a two-sided failed payment and no ordinary one', async (t, order) => {
  for (const options of [{}, { closePayment: undefined }]) {
    const { w, p, hash } = await failedPayment(t, { ...order, ...options });
    w.networkInfo = networkInfoBeforeNonceFork();
    event('cancel_deferred', { reason: 'the payer nonce was read as used by this block', usedNonce: p.expectedNonce, readBy: 1 })({ w, p });
    const { cancelled, message } = await cancel(w, p);
    if (!order.twoSided) {
      assert.deepEqual([cancelled, message, w.operation(p).status, eventsOf(w, p, 'cancelled').length], [true, undefined, 'cancelled', 1]);
      await walletFree(w);
      continue;
    }
    assert.deepEqual([cancelled, message, w.operation(p).status, eventsOf(w, p, 'cancelled')], [false, failureUnproven(hash), 'payment_uncertain', []]);
    await blocked(w);
  }
});

forBoth('while the fork is not active a used number that another check saves while the source reads the failed payment holds a two-sided order and no ordinary one', async (t, order) => {
  for (const options of [{}, { closePayment: undefined }]) {
    const { w, p, after } = await failedPayment(t, { ...order, ...options });
    w.networkInfo = networkInfoBeforeNonceFork();
    w.chainNonce = p.createNonce;
    after.then = () => event('cancel_deferred', { reason: 'TEST-other-check', usedNonce: p.expectedNonce })({ w, p });
    assert.equal((await cancel(w, p)).cancelled, !order.twoSided);
    if (!order.twoSided) {
      assert.deepEqual([w.operation(p).status, eventsOf(w, p, 'cancelled').length, failureChecks(w, p).length], ['cancelled', 1, 'closePayment' in options ? 0 : 1]);
      w.chainNonce = p.expectedNonce;
      await walletFree(w);
      continue;
    }
    assert.deepEqual([w.operation(p).status, eventsOf(w, p, 'cancelled'), failureChecks(w, p)], ['payment_uncertain', [], []]);
    await blocked(w);
  }
});

forBoth('after a failed payment ended its source refuses the same terms at the same number, also after a restart, and takes different terms', async (t, order) => {
  for (const options of [{}, { closePayment: undefined }]) {
    const world = await failedPayment(t, { ...order, ...options }), { w, p } = world;
    assert.equal((await cancel(w, p)).cancelled, true);
    for (const when of ['TEST-same-before', 'TEST-same-after-restart']) {
      if (when !== 'TEST-same-before') await w.restart();
      await assert.rejects(w.handOff(when, { createNonce: p.createNonce }), /payment_terms_cancelled/, when);
      const same = { operationId: w.db.prepare('SELECT id FROM operations WHERE idempotency_key = ?').get(when).id };
      assert.deepEqual([w.coordinates.get(same.operationId), eventsOf(w, same, 'payment_handoff'), w.operation(p).status], [null, [], 'cancelled'], when);
      await cancel(w, same);
    }
    w.price = { amount: '3.5', amountOs: '3500000000' };
    await w.handOff('TEST-other-terms', { createNonce: p.createNonce });
  }
});

forBoth('a failed transaction ends a purchase only when it sends its price to its payee, and only while no other operation names its hash', async (t, order) => {
  const send = (content, args) => ({ ...content, data: ['native', { nativeOperation: 'send', args }] });
  // Every reported transaction stands under the hash of its own signed content, and each is the first report of its order.
  for (const [name, change] of [
    ['another amount', (content) => ({ ...send(content, [content.to, '1']), amount: '1' })],
    ['another payee', (content) => ({ ...send(content, [content.from, content.amount]), to: content.from })],
    ['another payee in the signed call only', (content) => send(content, [content.from, content.amount])],
    ['another payee beside the signed call only', (content) => ({ ...content, to: content.from })],
    ['another call', (content) => ({ ...content, data: ['native', { nativeOperation: 'other', args: content.data[1].args }] })],
    ['another type', (content) => ({ ...content, type: 'storageProgram' })],
  ]) {
    const { w, p } = await begun(t, { ...order, fileBacked: false });
    assert.equal(await reportFailure(w, p, w.signedTransfer(p, change(w.signedTransfer(p).content))), 'pointer_rejected', name);
    await staysHeld(w, p, name);
    assert.deepEqual([failureChecks(w, p), w.operation(p).status], [[], 'payment_uncertain'], name);
  }
  const world = await begun(t, order), { w, p } = world, payment = w.signedTransfer(p);
  p.paymentHash = payment.hash;
  const report = () => reportFailure(w, p, payment);
  // While another operation may own the hash, an ordinary order drops it and a two-sided order refuses the report.
  const reportRefused = async (name) => {
    if (order.twoSided) await assert.rejects(report(), code('hash_conflict'), name); else assert.equal(await report(), 'pointer_rejected', name);
    assert.deepEqual([w.operation(p).status, failureChecks(w, p), eventsOf(w, p, 'cancelled')], ['payment_uncertain', [], []], name);
  };
  await w.sendRecorded(p, payment);
  assert.equal(await report(), 'execution_failed', 'its own');
  world.other = await w.seedCommitted('TEST-other', { createNonce: p.createNonce });
  const reported = { ...w.db.prepare('SELECT * FROM write_coordinates WHERE operation_id = ?').get(p.operationId), operation_id: world.other.operationId, observation: null }, names = Object.keys(reported);
  sql(w, `INSERT INTO write_coordinates (${names.join()}) VALUES (${names.map(() => '?').join()})`, ...Object.values(reported));
  assert.equal((await cancel(w, p)).cancelled, false, 'it is reported on another operation');
  assert.deepEqual(failureChecks(w, p), []);
  await reportRefused('reported on another operation');
  sql(w, 'DELETE FROM write_coordinates WHERE operation_id = ?', world.other.operationId);
  assert.equal(await report(), 'execution_failed', 'its own, reported nowhere else');
  const event = (operationId) => sql(w, "INSERT INTO operation_events (operation_id, seq, at, type, data) VALUES (?, 900, ?, 'cancelled', ?)", operationId, iso(NOW), JSON.stringify({ txHash: p.paymentHash }));
  event(world.other.operationId);
  const refused = await cancel(w, p);
  assert.deepEqual([refused.cancelled, refused.operation.status, failureChecks(w, p)], [false, 'payment_uncertain', []], 'another operation names it');
  await reportRefused('named by an event of another operation');
  sql(w, "INSERT INTO accounts (id, auth_issuer, auth_subject, created_at) SELECT 'TEST-account', 'TEST-issuer', 'TEST-subject', created_at FROM accounts WHERE id = ?", w.accountId);
  sql(w, "UPDATE operations SET account_id = 'TEST-account' WHERE id = ?", world.other.operationId);
  await reportRefused('named by an operation of another account');
  sql(w, 'DELETE FROM operation_events WHERE seq = 900');
  assert.equal(await report(), 'execution_failed', 'its own again');
  assert.equal((await cancel(w, p)).cancelled, true);
  assert.deepEqual([w.operation(p).status, failureChecks(w, p).length], ['cancelled', 1]);
});

forBoth('a failed transaction whose content cannot be read keeps the reported hash, and ends its purchase once it can', async (t, order) => {
  const send = (content, args) => ({ ...content, data: ['native', { nativeOperation: 'send', args }] });
  // Without its call or its type the source cannot read a transfer at all; the other contents are read and prove nothing.
  const unreadable = [
    ['no signed call', (content) => ({ ...content, data: undefined }), 'chain_unavailable'],
    ['no type', (content) => ({ ...content, type: undefined }), 'chain_unavailable'],
    ['no call name', (content) => ({ ...content, data: ['native', { args: content.data[1].args }] })],
    ['no arguments', (content) => send(content, undefined)],
    ['an amount that is no text', (content) => send(content, [content.to, { value: content.amount }])],
    ['a payee that is no address', (content) => ({ ...content, to: null })],
  ];
  const keeps = async (w, p, signed, expected, name) => {
    assert.equal(await reportFailure(w, p, signed), expected, name);
    assert.deepEqual([w.operation(p).status, w.coordinates.get(p.operationId).reportedTxHash, failureChecks(w, p), eventsOf(w, p, 'pointer_rejected')], ['broadcast_reported', signed.hash, [], []], name);
    await blocked(w, name);
  };
  // A transaction signed with such a content stands under the hash of that content.
  for (const [name, change, expected = 'transaction_unconfirmed'] of unreadable) {
    const { w, p } = await begun(t, { ...order, fileBacked: false });
    await keeps(w, p, w.signedTransfer(p, change(transferContent(w.coordinates.get(p.operationId)))), expected, name);
  }
  // The payment's own hash with a content that is not its signed one is no readable answer of the node; its true content is.
  const world = await begun(t, order), { w, p } = world, payment = w.signedTransfer(p);
  await w.sendRecorded(p, payment);
  for (const [name, change] of unreadable) await keeps(w, p, { ...payment, content: change(payment.content) }, 'chain_unavailable', `${name}, under the payment's own hash`);
  assert.equal(await reportFailure(w, p, payment), 'execution_failed');
  assert.equal((await cancel(w, p)).cancelled, true);
  failedOnce({ ...world, hash: payment.hash });
  await walletFree(w);
});

forBoth('a failed hash that was also reported by mistake on a purchase with another transfer still ends its own purchase', async (t, order) => {
  for (const [options, fields] of [[{}, ['amount_os', 'target', 'from_address', 'expected_nonce', 'network']], [{ closePayment: undefined }, ['amount_os']]]) {
    for (const field of fields) {
      const { w, p, hash } = await failedPayment(t, { ...order, ...options }), other = await w.seedCommitted('TEST-other', { createNonce: p.createNonce });
      const saved = w.db.prepare('SELECT * FROM write_coordinates WHERE operation_id = ?').get(p.operationId), names = Object.keys(saved);
      const row = { ...saved, operation_id: other.operationId, observation: null, reported_tx_hash: null };
      sql(w, `INSERT INTO write_coordinates (${names.join()}) VALUES (${names.map(() => '?').join()})`, ...Object.values(row));
      sql(w, "INSERT INTO operation_events (operation_id, seq, at, type, data) VALUES (?, 900, ?, 'pointer_rejected', ?)", other.operationId, iso(NOW), JSON.stringify({ txHash: hash }));
      assert.equal((await cancel(w, p)).cancelled, false, `the same transfer, before ${field}`);
      sql(w, `UPDATE write_coordinates SET ${field} = ? WHERE operation_id = ?`, field === 'expected_nonce' ? saved.expected_nonce + 1 : `${saved[field]}1`, other.operationId);
      await w.reportPortal(p, hash);
      assert.equal((await cancel(w, p)).cancelled, true, field);
      assert.equal(w.operation(p).status, 'cancelled', field);
    }
  }
});

forBoth('a change after the failure was proven keeps the purchase held with no check saved, and the next cancel ends it once', async (t, order) => {
  const world = await failedPayment(t, order), { w, p, after } = world, other = await w.seedCommitted('TEST-other', { createNonce: p.createNonce }), observed = (change) => cell('write_coordinates', 'observation', json(change));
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
        assert.ok(changed);
        assert.equal(w.rows(), changed, 'the cancel writes nothing to the purchase');
        assert.equal(eventsOf(w, p, 'cancelled').length, 0);
      } finally { after.then = null; undo?.(); }
    });
  }
  assert.equal((await cancel(w, p)).cancelled, true);
  failedOnce(world);
});

forBoth('a failed payment that cannot be proven failed now, or, for a two-sided order, whose payer nonce moved while the fork is not active, stays open with no check saved', async (t, order) => {
  for (const [name, set, ends = false] of [
    ['the chain shows it executed', ({ w, p, hash }) => w.node.set(p, { hash, mode: 'executed' })],
    ['the chain does not show it', ({ w, p, hash }) => w.node.set(p, { hash, mode: 'not-found' })],
    ['the node lacks the rule for hashes of a block', ({ w, p }) => { w.networkInfo = networkInfoWithoutHashRule(); w.chainNonce = p.expectedNonce; }],
    ['the payer nonce moved while the fork is not active', ({ w, p }) => { w.networkInfo = networkInfoBeforeNonceFork(); w.chainNonce = p.expectedNonce; }, !order.twoSided],
    ['the source does not keep the cancelled transfer', ({ w }) => { w.native.journal.put = async () => { throw new Error('TEST-put-failed'); }; }],
  ]) {
    await t.test(name, async (t) => {
      const world = await failedPayment(t, { ...order, fileBacked: false }), { w, p } = world;
      await set(world);
      const { cancelled } = await cancel(w, p).catch(() => ({ cancelled: false }));
      if (ends) { assert.equal(cancelled, true); failedOnce(world); return; }
      assert.deepEqual([cancelled, failureChecks(w, p), eventsOf(w, p, 'cancelled')], [false, [], []]);
    });
  }
});

forBoth('the checked failure of a payment and the end of its purchase are saved together or not at all', async (t, order) => {
  const world = await failedPayment(t, order), { w, p } = world;
  for (const [name, when] of [['the check', "INSERT ON operation_events WHEN NEW.type = 'payment_failure_checked'"], ['the status', "UPDATE OF status ON operations WHEN NEW.status = 'cancelled'"], ['the event of the end', "INSERT ON operation_events WHEN NEW.type = 'cancelled'"]]) {
    await t.test(`${name} cannot be saved`, async () => {
      w.db.exec(`CREATE TRIGGER TEST_refuse BEFORE ${when} BEGIN SELECT RAISE(ABORT, 'TEST-refused'); END`);
      try { await assert.rejects(cancel(w, p), /TEST-refused/); } finally { w.db.exec('DROP TRIGGER TEST_refuse'); }
      assert.deepEqual([w.operation(p).status, failureChecks(w, p), eventsOf(w, p, 'cancelled')], ['payment_uncertain', [], []]);
    });
  }
  assert.equal((await cancel(w, p)).cancelled, true);
  failedOnce(world);
});
