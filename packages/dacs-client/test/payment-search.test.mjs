import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// These orders are written by the private build, so it is chosen before the SDK is loaded.
const privateBuild = new URL('../../../test/wire/privateProfile.mjs', import.meta.url).href;
await import(privateBuild);
// The searches after a full handout need both passed Vet records: that order is made by the whole two-sided purchase.
const { afterHandout } = await import('../../../test/kit-client/whole-purchase-case.mjs');
const { searchWorld, txHash, blockNumber, at } = await import('./fixtures/payment-search.mjs');
const { readDisplayFacts } = await import('../src/dacs/purchase-display-facts.mjs');
const { displayNext, moneyFacts, paymentShown } = await import('../src/dacs/purchase-display.mjs');
const { paidText } = await import('../src/dacs/delegated-commands.mjs');
const { paymentReceipts } = await import('../src/dacs/purchase-completion.mjs');
const { SEND_FOUND_PAYMENT_CLAIM, BLOCKS_PURCHASE } = await import('../src/purchases.mjs');
const { setPurchaseAdmission } = await import('./helpers/wire-client-fixture.mjs');
const day = 86400000;
const expired = at + 8 * day;
const transfer = { txHash, blockNumber, includedAt: at };
const events = (history, type) => history.filter(e => e.type === type);
const nothingRead = w => assert.deepEqual([w.journal, w.reads, w.requests], [0, 0, 0]);
const fileFor = t => {
  const dir = mkdtempSync(join(tmpdir(), 'payment-search-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'purchase.sqlite');
};
async function open(t, options) {
  const w = await searchWorld(options);
  t.after(() => { if (w.db.isOpen) w.db.close(); setPurchaseAdmission('held'); });
  return w;
}

test('the owner finds the journal payment after a restart and the end of the link', t => afterHandout(t, 'search-owner'));

test('another account and an unknown purchase give the same refusal', t => afterHandout(t, 'search-account'));

test('owner and token checks precede any payment read', async t => {
  const w = await open(t), before = w.rows();
  w.now = expired;
  for (const request of [{ ...w.owner, accountId: 'TEST-other' }, { ...w.owner, operationId: 'TEST-missing' },
    { ...w.owner, token: undefined }, { ...w.link, token: 'TEST-wrong' }, { ...w.owner, ...w.link, token: 'TEST-wrong' }]) {
    await assert.rejects(w.service.protocolRecheck(request), { code: 'not_found' });
  }
  // An ended link hands out no payment.
  await assert.rejects(w.service.prepareHandoff(w.link), { code: 'not_found' });
  assert.equal(w.rows(), before);
  nothingRead(w);
  w.empty = true;
  assert.equal((await w.look()).verification.outcome, 'no_transaction_reported');
  assert.equal(w.rows(), before);
  held(w);
  w.empty = false;
  assert.equal((await w.look()).operation.status, 'settled_verified');
  // The ended link still reads back a payment whose delivery is due. It changes nothing and asks the seller nothing.
  const settled = w.rows();
  assert.equal((await w.service.protocolRecheck(w.link)).verification.txHash, txHash);
  assert.equal(w.rows(), settled);
  assert.equal(w.requests, 0);
  await assert.rejects(w.service.reportWalletResult({ ...w.link, txHash }), { code: 'not_found' });
});

test('the ended link reads but never acts before or after an owner search', t => afterHandout(t, 'search-link'));

test('two owner searches settle a single transfer once', t => afterHandout(t, 'search-twice'));

test('the decision transaction rechecks settlement when both readers have the body', async t => {
  const w = await open(t);
  const barrier = Promise.withResolvers();
  let arrived = 0;
  w.onBody = () => { if (++arrived === 2) barrier.resolve(); return barrier.promise; };
  const answers = await Promise.all([w.look(), w.look()]);
  assert.deepEqual(answers.map(a => a.operation.status), ['settled_verified', 'settled_verified']);
  assert.equal(events(w.history(), 'settled_verified').length, 1);
  assert.equal(arrived, 2);
});

test('no issued transfer leaves the purchase and wallet held', t => afterHandout(t, 'search-unpaid', false));

test('only a native payment handoff or settlement is searched and elapsed approvals project expiry', async t => {
  for (const status of ['agreement_pending', 'awaiting_approval', 'approved', 'cancelled', 'expired', 'payment_handoff']) {
    const w = await open(t, { status, native: status !== 'payment_handoff' }), before = w.rows();
    assert.deepEqual(await w.look(), { operation: w.get(), verification: null });
    if (status === 'awaiting_approval') {
      w.now = expired;
      const operation = { ...w.get(), status: 'expired' };
      assert.deepEqual(await w.look(), { operation, verification: null });
      w.closed = { code: 'buyer_access_closed' };
      assert.deepEqual(await w.look(), { operation, verification: { outcome: 'readback_only' } });
      w.closed.details = { buyerAccessMissing: true };
      await assert.rejects(w.look(), { code: 'buyer_access_closed' });
    }
    assert.equal(w.rows(), before);
    nothingRead(w);
  }
});

test('a stopped host refuses a search without changing the purchase', async t => {
  const w = await open(t), before = w.rows();
  w.stopped = true;
  await assert.rejects(w.look(), { code: 'writes_stopped' });
  assert.equal(w.rows(), before);
  nothingRead(w);
});

test('a missing or unreadable handout cannot match a payment', async t => {
  for (const change of ['DELETE FROM write_coordinates', ...[
    'expected_nonce = 9', "expected_nonce = ''", "payload = '{'", "saved_at = 'bad'", "target = 'other'",
    "from_address = 'other'", "network = 'other'", "amount_os = '2'", "payload_hash = 'other'",
  ].map(edit => 'UPDATE write_coordinates SET ' + edit)]) {
    const w = await open(t);
    w.db.exec(change);
    const before = w.rows();
    assert.deepEqual((await w.look()).verification, { outcome: 'not_matched_yet' }, change);
    assert.equal(w.rows(), before);
    nothingRead(w);
  }
});

function report(w, hash = txHash) {
  w.coordinates.reportHash(w.owner.operationId, hash);
  w.ops.transition(w.owner.operationId, 'payment_handoff', 'broadcast_reported', { data: { txHash: hash, source: 'verify_deal' } });
}
const held = w => assert.equal(w.coordinates.unresolvedForSender(w.coords().from, '', BLOCKS_PURCHASE).length, 1);
const early = 'the transfer is from before the payment details were handed out';

for (const path of ['journal', 'reported', 'interrupted', 'concurrent']) {
  test('an earlier block is refused for the ' + path + ' pointer', async t => {
    const w = await open(t);
    w.timestamp = at + 1;
    w.includedAt = at - 1000;
    if (path === 'reported') report(w);
    if (path === 'interrupted') w.coordinates.reportHash(w.owner.operationId, txHash);
    if (path === 'concurrent') w.onJournal = () => report(w, 'de'.repeat(32));
    const { verification, operation } = await w.look();
    assert.equal(verification.outcome, 'pointer_rejected');
    assert.equal(verification.rejectedReason, early);
    assert.equal(events(w.history(), 'pointer_rejected')[0].data.reason, early);
    assert.equal(operation.status, 'payment_uncertain');
    assert.equal(w.coords().reportedTxHash, null);
    assert.equal(w.requests, 0);
    held(w);
    if (path === 'journal') {
      await assert.rejects(w.look(), { code: 'payment_recovery_uncertain' });
      assert.equal(w.coords().reportedTxHash, null);
    }
  });
}

test('an absent block time keeps a pointer with a different signed time unconfirmed', async t => {
  const w = await open(t);
  w.timestamp = at + 1;
  w.includedAt = undefined;
  assert.equal((await w.look()).verification.outcome, 'transaction_unconfirmed');
  assert.equal(w.coords().reportedTxHash, txHash);
  assert.equal(w.coords().verifiedAt, null);
  held(w);
});

test('only the saved signed payment settles, whatever its block time', async t => {
  for (const [includedAt, timestamp] of [[at - 456, at + 1], [at - 60000, at]]) {
    const w = await open(t);
    Object.assign(w, { includedAt, timestamp });
    const { operation, verification } = await w.look();
    if (timestamp === at) { assert.equal(operation.status, 'settled_verified'); continue; }
    // In the handout's own second, but with another signed time than the saved payment.
    assert.equal(operation.status, 'payment_uncertain');
    assert.deepEqual(verification.mismatches, ['transaction is not the saved signed payment']);
    assert.equal(w.coords().verifiedAt, null);
    held(w);
  }
});

test('the open link reads a transfer independently of the handout time', async t => {
  const w = await open(t, { paired: false });
  w.timestamp = at + 1;
  w.includedAt = at - 1000;
  assert.equal((await w.service.protocolRecheck(w.link)).operation.status, 'settled_verified');
  assert.equal(w.requests, 1);
});

test('an owner search verifies the payment without asking the seller or taking a supplied hash', async t => {
  const w = await open(t);
  assert.equal(SEND_FOUND_PAYMENT_CLAIM, false);
  const result = await w.service.protocolRecheck({ ...w.owner, txHash: 'ee'.repeat(32), resumeSuspensionId: 'TEST' });
  assert.equal(result.verification.outcome, 'verified');
  assert.equal(result.verification.txHash, txHash);
  assert.equal(w.requests, 0);
});
function display(w) {
  const operation = w.get(), coords = w.coords(), history = w.history();
  const receipts = paymentReceipts({ operation, coordinates: coords, history });
  const input = { db: w.db, operation, coords, history, receipts, nowMs: w.now };
  const { paymentFinal, paymentHeld, delivery } = readDisplayFacts(input);
  if (!paymentFinal) return { receipts, paymentFinal };
  const facts = moneyFacts({ ...input, final: paymentFinal, held: paymentHeld });
  const payment = paymentShown(facts);
  const { actions } = displayNext({ ...facts, delivery }, payment);
  return { receipts, paymentFinal, payment: { state: payment.state, txHash: payment.txHash }, delivery, actions };
}

function paid(w, source) {
  const { receipts, ...projection } = display(w);
  assert.deepEqual(projection, { paymentFinal: true, payment: { state: 'paid', txHash }, delivery: 'due', actions: ['check status', 'fetch delivery'] });
  assert.deepEqual(receipts.paymentRecovery, { txHash, nonce: 7, source });
  assert.equal(receipts.payment.txHash, txHash);
  assert.equal(w.requests, 0);
}

test('the payment block at the approval deadline calls for release by the seller', async t => {
  const w = await open(t);
  const { operation } = await w.look();
  const { transfer } = operation.state.protocol;
  const message = expiresAt => paidText({ transfer, sessionDelegation: { payload: { expiresAt } } });
  assert.match(message(at), /A person at the seller must release the delivery\./);
  assert.match(message(at + 1), /ask again later/);
});

test('a conflicting source disposition leaves payment finality unknown', async t => {
  const w = await open(t);
  await w.look();
  assert.equal(display(w).paymentFinal, true);
  w.db.exec("UPDATE write_coordinates SET observation = json_set(observation, '$.observation.sourceDisposition', 'unknown')");
  assert.equal(display(w).paymentFinal, false);
});

test('the first settlement commit includes the transfer and the payment receipts survive restart', async t => {
  const file = fileFor(t), w = await open(t, { file });
  const lifetime = db => db.prepare('SELECT handoff_expires_at FROM operations').get().handoff_expires_at;
  const end = lifetime(w.db);
  w.now = expired;
  const saved = w.get().state.protocol, result = await w.look();
  assert.equal(result.operation.status, 'settled_verified');
  assert.deepEqual(result.operation.state.protocol, { ...saved, stage: 'payment-observed', transfer, revision: 6, progressGeneration: 4 });
  assert.equal(events(w.history(), 'protocol_native_transfer_observed').length, 0);
  paid(w, 'retained-native-journal');
  w.db.close();
  const after = await open(t, { file }), before = after.rows();
  after.now = expired;
  paid(after, 'retained-native-journal');
  assert.equal((await after.look()).verification.txHash, txHash);
  assert.equal(lifetime(after.db), end);
  assert.equal(after.rows(), before);
  nothingRead(after);
});

async function interruptedReport(t, file) {
  const w = await open(t, { file });
  w.onBody = () => { w.stopped = true; };
  await w.service.reportWalletResult({ ...w.link, txHash });
  const p = w.get().state.protocol;
  assert.equal(w.get().status, 'settled_verified');
  assert.equal(p.stage, 'seller-committed');
  assert.ok(p.sellerSuspension);
  assert.equal(p.transfer, undefined);
  assert.deepEqual(display(w), { receipts: {}, paymentFinal: false });
  assert.equal(w.requests, 0);
  w.db.close();
  return p;
}

test('an owner reads a suspended settlement and records its transfer only once', async t => {
  const file = fileFor(t), p = await interruptedReport(t, file);
  for (let attempt = 0; attempt < 2; attempt++) {
    const w = await open(t, { file }), before = w.rows();
    w.now = expired;
    const { verification, operation } = await w.look();
    assert.equal(verification.outcome, 'verified');
    assert.equal(verification.txHash, txHash);
    assert.deepEqual(operation.state.protocol, { ...p, stage: 'payment-observed', transfer, revision: p.revision + 1, progressGeneration: p.progressGeneration + 1 });
    paid(w, 'portal');
    assert.equal(events(w.history(), 'protocol_native_transfer_observed').length, 1);
    if (attempt) assert.equal(w.rows(), before);
    nothingRead(w);
    w.db.close();
  }
});

test('saved confirmation binds the transfer and both receipts through an owner search and restart', async t => {
  for (const [field, value] of [['txStatus', 'failed'], ['txNonce', 8], ['slotConsumed', false], ['mismatches', ['amount']],
    ['chainMode', 'unknown'], ['observation.payer', txHash], ['observation.payee', txHash], ['observation.amountOs', '1'],
    ['observation.sourceDisposition', 'failed'], ['observation.sourceDisposition', 'unknown']]) {
    const file = fileFor(t);
    await interruptedReport(t, file);
    const w = await open(t, { file });
    w.db.prepare('UPDATE write_coordinates SET observation = json_set(observation, ?, json(?))').run('$.' + field, JSON.stringify(value));
    const before = w.rows();
    const check = reader => {
      assert.equal(reader.get().status, 'settled_verified');
      assert.equal(reader.get().state.protocol.transfer, undefined, field);
      assert.deepEqual(display(reader), { receipts: {}, paymentFinal: false });
      assert.equal(reader.rows(), before, field);
      nothingRead(reader);
    };
    check(w);
    const result = await w.look();
    check(w);
    assert.equal(result.verification.outcome, 'not_matched_yet');
    w.db.close();
    if (field === 'txStatus') killAt(file, 'uncertain');
    const restarted = await open(t, { file });
    await restarted.look();
    check(restarted);
  }
});

test('public payment receipts require a confirmed saved observation beside the transfer', async t => {
  const file = fileFor(t), w = await open(t, { file });
  await w.look();
  paid(w, 'retained-native-journal');
  w.db.exec("UPDATE write_coordinates SET observation = json_set(observation, '$.txStatus', 'failed')");
  const before = w.rows();
  assert.deepEqual(display(w), { receipts: {}, paymentFinal: false });
  await w.look();
  assert.equal(w.rows(), before);
  w.db.close();
  killAt(file, 'uncertain');
  const restarted = await open(t, { file });
  assert.deepEqual(display(restarted), { receipts: {}, paymentFinal: false });
  assert.equal(restarted.rows(), before);
});

test('a later stage or incomplete saved observation leaves protocol state untouched', async t => {
  for (const change of ["operations SET state = json_set(state, '$.protocol.stage', 'delivered')",
    "write_coordinates SET observation = json_remove(observation, '$.observation.blockNumber')",
    "write_coordinates SET observation = json_set(observation, '$.observation.blockNumber', -1)",
    "write_coordinates SET observation = json_set(observation, '$.observation.txHash', 'other')"]) {
    const file = fileFor(t);
    await interruptedReport(t, file);
    const w = await open(t, { file });
    w.db.exec('UPDATE ' + change);
    const before = w.rows();
    await w.look();
    assert.equal(w.rows(), before, change);
    nothingRead(w);
  }
});

const child = fileURLToPath(new URL('./fixtures/payment-search.mjs', import.meta.url));
function killAt(file, step) {
  const result = spawnSync(process.execPath, ['--import', privateBuild, child, file, step], { encoding: 'utf8' });
  assert.equal(result.signal, 'SIGKILL', result.stderr);
}

test('a restart at each saved step completes one transfer and one settlement', async t => {
  const file = fileFor(t);
  for (const step of ['pointer', 'reported', 'observed', 'settled']) {
    killAt(file, step);
    const w = await open(t, { file });
    // The hash and the status are saved in one transaction, so a stop between them leaves neither.
    assert.equal(w.coords().reportedTxHash, step === 'pointer' ? null : txHash);
    assert.equal(w.get().status, step === 'pointer' ? 'payment_handoff' : step === 'settled' ? 'settled_verified' : 'broadcast_reported');
    assert.equal(events(w.history(), 'broadcast_reported').length, step === 'pointer' ? 0 : 1);
    if (step === 'observed') held(w);
    if (step === 'settled') {
      assert.deepEqual(w.get().state.protocol.transfer, transfer);
      paid(w, 'retained-native-journal');
      await w.look();
      assert.equal(events(w.history(), 'settled_verified').length, 1);
      nothingRead(w);
    }
    w.db.close();
  }
});

test('a restart keeps a rejected pointer detached and the wallet held', async t => {
  const file = fileFor(t);
  killAt(file, 'rejected');
  const w = await open(t, { file });
  await assert.rejects(w.look(), { code: 'payment_recovery_uncertain' });
  assert.equal(w.get().status, 'payment_uncertain');
  assert.equal(w.coords().reportedTxHash, null);
  assert.equal(events(w.history(), 'pointer_rejected').length, 1);
  held(w);
  assert.equal(w.reads, 0);
});

test('a restart after recording a suspended transfer needs no second save', async t => {
  const file = fileFor(t);
  await interruptedReport(t, file);
  killAt(file, 'repair');
  const w = await open(t, { file }), before = w.rows();
  paid(w, 'portal');
  await w.look();
  assert.equal(w.rows(), before);
  nothingRead(w);
});
