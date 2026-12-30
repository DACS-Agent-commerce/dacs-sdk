// What a buyer sends and believes when it reports a payment after its session ended, and what still stops that report. The seller is the
// real host; a test changes only the answer on its way back, or the buyer's own approval record.
import '../../dacs-seller/test/helpers/kit-guard-fixture.mjs';
import assert from 'node:assert/strict';
import { readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';

const { ask, askToEnd, assertLateDelivery, COMMANDS, committedPurchase, effectsOf, outcomeOf, paidReportLost, PAYMENTS, protocolOf, recheck, recheckForReceipt, savedReport, viewOf } = await import('./helpers/paid-access-world.mjs');
const { assertReceiptHeld, entriesOn } = await import('./helpers/paid-receipt-steps.mjs');
const { buyerTransfers, described } = await import('./helpers/paid-order-steps.mjs');
const { sessionRequestKey } = await import('../src/dacs/seller-session-records.mjs');

const PROOF = 'x-dacs-session-answer', PEER = 'x-dacs-seller-peer', PAID_AND_OPEN = /^paid, delivery not confirmed yet; do not pay again \(/;
// The payment commands the seller's endpoint received, in order: whether each was a lookup, and its exact bytes.
const reports = (b) => b.sent(COMMANDS).map(({ headers, body }) => ({ lookup: headers['x-dacs-replay-only'] === '1', text: body.toString('utf8') })).filter(({ text }) => JSON.parse(text).body.route === PAYMENTS);
// The seller's answer to the next report, after the lookup before it, reaches the buyer as `change(answer)`.
const changeReport = (b, change) => b.changeNext(PAYMENTS, (lookup) => { b.changeNext(PAYMENTS, change); return lookup; });
const lastAttempt = (b, p) => protocolOf(b, p).attempts.at(-1);
const lastCode = (b, p) => b.events(p.id).filter(({ type }) => type === 'protocol_native-evidence').at(-1).data.code;
function assertPaidAndOpen(b, p, label) {
  const { next, layers } = viewOf(b, p);
  assert.match(next, PAID_AND_OPEN, label);
  assert.equal(layers.service, 'not-confirmed', label);
}

for (const trigger of ['status', 'buyer restart', 'expired delegation']) for (const asked of [false, true]) {
  const recovery = asked ? 'waits for the saved buyer report on seller restart' : 'finishes on seller restart before another buyer report';
  test(`a saved first late payment ${recovery} after ${trigger}`, async t => {
    let stop, cut = false;
    const interrupt = () => {
      if (cut) return;
      cut = true;
      writeFileSync(stop, '');
      if (asked) throw new Error('TEST stop after saving the payment');
      throw Object.assign(new Error('TEST stop after saving the payment'), { code: 'operator_closing' });
    };
    // workSaved is inside signCreate. Only an interruption before that call
    // leaves proof that the wallet was never asked for a signature.
    const hold = { approval: { release: async () => {} } };
    const nativeOptions = asked ? { onEvent(name) { if (name === 'workSaved') interrupt(); } } : {
      walletApprovals: { approveAhead: async () => { interrupt(); return hold; }, approveSendAhead: async () => hold },
    };
    const w = await paidReportLost(t, { approved: 8, paid: 9, world: { paidHost: { nativeOptions } } });
    const { b, p, txHash } = w, { sessionCommandCapability, sessionDelegation } = protocolOf(b, p);
    stop = join(b.native.dataDirectory, 'KILL');
    w.minute(11);
    assert.ok(b.now() >= sessionCommandCapability.expiresAt);
    const before = reports(b).length;
    await p.call('protocolRecheck');
    assert.deepEqual(reports(b).slice(before).map(r => r.lookup), [true]);
    w.minute(12);
    b.gate(PAYMENTS, 'lose-answer');
    await outcomeOf(() => p.call('protocolRecheck'));
    assert.equal(cut, true);
    assert.deepEqual(reports(b).slice(before).map(r => r.lookup), [true, false]);
    const saved = b.host.agent().durableSessionOf(p.jobId);
    assert.equal(saved.nativeEvidenceWork.txHash, txHash);
    assert.equal(saved.nativeEvidenceWork.evidenceSigning, asked ? true : undefined);
    assert.equal(saved.latePaymentReport.includedBefore, sessionDelegation.payload.expiresAt);
    assert.ok(saved.nativeEvidenceWork.intake.settlementIdentity.includedAt < saved.latePaymentReport.includedBefore);
    assert.deepEqual(effectsOf(b, p), { transfers: 1, evidenceSigned: 0, evidenceSent: 0, evidence: 0, deliverable: 0, deliveryEvidence: 0 });
    if (trigger !== 'status') b.restart();
    w.minute(trigger === 'expired delegation' ? 31 : 13);
    if (trigger === 'expired delegation') assert.ok(b.now() >= sessionDelegation.payload.expiresAt);
    assert.equal(b.service.status(b.stored(p.id).accountId, p.id, p.token).operation.status, 'settled_verified');
    assert.equal(reports(b).length, before + 2);
    rmSync(stop);
    await b.host.restart();
    await b.host.agent().initialPaymentPass;
    assert.equal(reports(b).length, before + 2);
    if (asked) {
      assert.equal(await b.host.agent().openPaymentProblem(p.jobId), 'the wallet was asked to sign the payment evidence');
      assert.deepEqual(effectsOf(b, p), { transfers: 1, evidenceSigned: 0, evidenceSent: 0, evidence: 0, deliverable: 0, deliveryEvidence: 0 });
    } else {
      assert.deepEqual(effectsOf(b, p), { transfers: 1, evidenceSigned: 1, evidenceSent: 1, evidence: 1, deliverable: 1, deliveryEvidence: 1 });
    }
    await recheck(b, p);
    assertReceiptHeld(b, p);
    if (asked) assert.deepEqual(reports(b).slice(before + 2).filter(r => !r.lookup), [reports(b)[before + 1]]);
    await recheck(b, p);
    assertReceiptHeld(b, p);
  });
}

function assertHeldOnRestart(b, p) {
  const saved = b.stored(p.id), sent = b.commandSends().length;
  assert.equal(saved.status, 'settled_verified');
  assert.throws(() => b.openAnother(), { code: 'previous_purchase_open' });
  const reopened = b.readAfterReopen(p.id);
  assert.deepEqual(reopened, saved, 'the refused start changed no part of the purchase');
  assert.equal(b.commandSends().length, sent, 'a refused start sent no command');
  assertPaidAndOpen({ now: b.now, stored: () => reopened }, p, 'paid and still open on disk');
}

test('a late report looks up the saved command and sends it again as it is, and a new command is saved only when there is none', async (t) => {
  const w = await paidReportLost(t, { approved: 8, paid: 9 }), { b, p } = w, text = savedReport(b);
  w.minute(31);
  await recheckForReceipt(b, p);
  assertReceiptHeld(b, p);
  assert.deepEqual(reports(b).slice(0, 3), [{ lookup: false, text }, { lookup: true, text }, { lookup: false, text }]);
  assert.deepEqual([reports(b).every((sent) => sent.text === text), entriesOn(b, p).length], [true, 1]);
  // The buyer stopped after it saw its payment on the chain and before it saved a command for it.
  const second = await w.purchaseAgain();
  w.minute(40);
  await b.handOff(second);
  b.failWrites(({ event }) => event === 'protocol_seller_command_saved');
  const txHash = b.buyerPays(second), before = reports(b).length;
  await outcomeOf(() => second.call('reportWalletResult', { txHash }));
  b.failWrites(null);
  assert.deepEqual([b.stored(second.id).status, entriesOn(b, second).length, reports(b).length], ['settled_verified', 0, before]);
  w.minute(62);
  await recheckForReceipt(b, second);
  assert.deepEqual([protocolOf(b, second).stage, effectsOf(b, second).deliverable, entriesOn(b, second).length, reports(b)[before].lookup], ['delivered', 1, 1, false]);
});

const without = (record, key) => Object.fromEntries(Object.entries(record).filter(([name]) => name !== key));
test('a late answer is used only under the seller\'s own proof over the exact command and answer, and an answer in time never carries that proof', async (t) => {
  const w = await paidReportLost(t, { approved: 8, paid: 9 }), { b, p } = w, { sellerKey, buyerKey } = b.native;
  w.minute(31);
  const proved = (answer, { request = {}, proof = {}, key = sellerKey } = {}) => {
    const signed = without(JSON.parse(answer.headers[PROOF]), 'signature'), outer = JSON.parse(answer.body);
    const body = Buffer.from(canonicalize({ ...outer, request: { ...outer.request, ...request } })), next = { ...signed, bodyHash: sha256Hex(body), ...proof };
    return { ...answer, body, headers: { ...answer.headers, [PROOF]: canonicalize({ ...next, signature: Buffer.from(key.signBytes(Buffer.from(`dacs-session-answer:v1:${canonicalize(next)}`))).toString('base64url') }) } };
  };
  const other = 'ab'.repeat(32), entries = canonicalize(entriesOn(b, p));
  for (const [label, change] of [
    ['no proof', ({ status, body, headers }) => ({ status, body, headers: without(headers, PROOF) })],
    ['a proof of another key', (answer) => proved(answer, { key: buyerKey })],
    ['a proof over other request bytes', (answer) => proved(answer, { proof: { requestHash: other } })],
    ['a proof over other answer bytes', (answer) => ({ ...answer, body: Buffer.from(canonicalize({ ...JSON.parse(answer.body), extra: 1 })) })],
    ['a valid proof with another job', (answer) => proved(answer, { request: { jobId: '01J8N4YV7YVYQ4DB7M8T4C0099' } })],
    ['a valid proof with another route', (answer) => proved(answer, { request: { route: DACS_SELLER_HTTP_PATHS.commitments } })],
    ['a valid proof with another request ID', (answer) => proved(answer, { request: { requestId: '00000000-0000-4000-8000-000000000099' } })],
    ['a valid proof with another body hash', (answer) => proved(answer, { request: { bodyHash: other } })],
  ]) {
    let changed = 0;
    changeReport(b, (answer) => { changed++; return change(answer); });
    await recheck(b, p);
    assert.deepEqual([changed, protocolOf(b, p).stage, protocolOf(b, p).delivery ?? null, canonicalize(entriesOn(b, p))], [1, 'payment-observed', null, entries], label);
    assertPaidAndOpen(b, p, label);
  }
  // The proof stands for the seller's signature only on a late report: a lookup that comes back with it is no answer.
  const finished = await askToEnd(b, savedReport(b)), { status, text, proof } = finished, before = reports(b).length;
  assertLateDelivery(finished);
  b.changeNext(PAYMENTS, () => ({ status, headers: { 'content-type': 'application/json', [PROOF]: proof }, body: Buffer.from(text) }));
  await recheck(b, p);
  assertReceiptHeld(b, p);
  assert.deepEqual(reports(b).slice(before, before + 2).map(({ lookup }) => lookup), [true, false]);
  const second = await w.purchaseAgain(), from = b.relayed(PAYMENTS).length;
  w.minute(33);
  await b.handOff(second);
  await second.call('reportWalletResult', { txHash: b.buyerPays(second) });
  const inTime = b.relayed(PAYMENTS).slice(from);
  assert.ok(inTime.length > 0 && inTime.every(({ host: { headers } }) => typeof headers[PEER] === 'string' && headers[PROOF] === undefined), 'signed by the session key and by nothing else');
});

test("the buyer's own program is never refused for its number of requests from a late report to the delivery, also after a restart", async (t) => {
  // The saved progress pause elapses on the clock shared by the buyer and seller, including across restart.
  const w = await paidReportLost(t, { approved: 8, paid: 9, hold: true, world: { paidHost: { ticking: true } } });
  const { b, p } = w, before = b.relayed(PAYMENTS).length;
  const answers = () => b.relayed(PAYMENTS).slice(before).map(({ host }) => host.status);
  // A full progress pause is 30 s. It passes on that shared clock, and not in the time this test waits below.
  const timer = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback, ms, ...args) => {
    if (!new Error().stack.includes('at pollPayment (')) return timer(callback, ms, ...args);
    b.advanceBoth(ms);
    return setImmediate(callback);
  });
  w.minute(31);
  const held = w.hold(), first = ask(b, savedReport(b));
  let asking = null;
  try {
    await held.reached;
    // Each progress check looks up the payment and reports it again while the seller is working.
    for (const count of [10, 20]) {
      asking = outcomeOf(() => p.call('protocolRecheck'));
      for (const end = Date.now() + 45_000; answers().length < count && !answers().includes(429) && Date.now() < end;) await new Promise((resolve) => { setTimeout(resolve, 25); });
      assert.ok(answers().length >= count, `${count} answers: ${answers()}`);
      if (count === 10) { assertHeldOnRestart(b, p); await asking; }
    }
  } finally { held.release(); }
  await first;
  await asking;
  await recheckForReceipt(b, p);
  assertReceiptHeld(b, p);
  b.restart();
  await recheckForReceipt(b, p);
  assertReceiptHeld(b, p, 'after a restart with verified delivery');
  assert.deepEqual(answers().filter((status) => status === 429), []);
});

test('a paid order whose seller gives no usable answer reads as paid and not confirmed, whatever the reason', async (t) => {
  const w = await paidReportLost(t, { approved: 8, paid: 9 }), { b, p } = w, { script } = b.native.node;
  assertPaidAndOpen(b, p, 'the report was lost');
  const unanswered = {
    'nothing arrives': () => b.gate(PAYMENTS, 'lose-request'),
    'the answer is lost': () => changeReport(b, (answer) => { b.gate(PAYMENTS, null); throw new Error(`TEST the answer ${answer.status} is lost`); }),
    'the seller refuses': () => { script.transferRead = () => null; },
    'the delivery comes without its signed CREATE': () => { script.transferRead = null; changeReport(b, ({ status }) => ({ status, headers: { 'content-type': 'application/json' }, body: Buffer.from('{}') })); },
  };
  for (const at of [31, 90]) {
    w.minute(at);
    for (const [label, arrange] of Object.entries(unanswered)) {
      arrange();
      await recheck(b, p);
      script.transferRead = null;
      assertPaidAndOpen(b, p, `${label}, at minute ${at}`);
      assert.match(lastAttempt(b, p).reason, PAID_AND_OPEN, `${label}, at minute ${at}`);
    }
    assertHeldOnRestart(b, p);
    assertPaidAndOpen(b, p, 'after a buyer restart');
  }
  const { transfer } = protocolOf(b, p), { includedAt, ...undated } = transfer;
  assert.ok(Number.isSafeInteger(includedAt));
  b.seedProtocol(p.id, { transfer: undated });
  assertPaidAndOpen(b, p, 'a transfer saved without the time of its block');
});

test('a withdrawn or changed approval and a stopped host still hold a late report, and nothing is sent', async (t) => {
  const w = await paidReportLost(t, { approved: 8, paid: 9 }), { b, p } = w, sends = () => b.commandSends().length;
  const otherPair = (answer) => { const signedDelegation = { ...answer.signedDelegation, signature: 'different' }; return { ...answer, signedDelegation, rev: sha256Hex(canonicalize(signedDelegation)) }; };
  w.minute(31);
  for (const [change, code] of [[() => ({ current: false, code: 'approval_withdrawn' }), 'approval_withdrawn'], [() => ({ current: false, code: 'approval_terminal' }), 'approval_terminal'],
    [(answer) => ({ ...answer, buyer: 'other' }), 'approval_scope_changed'], [otherPair, 'approval_revision_changed'],
    [(answer) => ({ ...answer, currentDeadline: answer.currentDeadline + 1 }), 'approval_deadline_changed']]) {
    const before = sends();
    b.control.change = (_method, _id, answer) => change(answer);
    await recheck(b, p);
    assert.deepEqual([sends(), lastCode(b, p)], [before, code]);
    assertPaidAndOpen(b, p, code);
  }
  b.control.change = null;
  b.setStopped(true);
  const before = sends();
  await outcomeOf(() => p.call('protocolRecheck'));
  assert.deepEqual([sends(), effectsOf(b, p).deliverable], [before, 0], 'a stopped host');
});

test('a request of another kind does not leave once the approval has ended, also for a paid purchase', async (t) => {
  const w = await committedPurchase(t, { world: { sendControl: true } }), { b, p } = w;
  w.minute(3);
  await b.handOff(p);
  b.approval.script.push('refuse');
  await outcomeOf(() => p.call('reportWalletResult', { txHash: b.buyerPays(p) }));
  const { resumeSuspensionId } = viewOf(b, p), before = b.commandSends().length;
  w.minute(9);
  assert.equal(resumeSuspensionId, entriesOn(b, p)[0][0]);
  // Approval ends while the buyer connects for the signed state read.
  let ended = 0;
  b.beforeConnect(() => { ended++; w.minute(31); });
  await outcomeOf(() => p.call('protocolRecheck', { resumeSuspensionId }));
  assert.deepEqual([ended, b.commandSends().slice(before)], [1, []]);
});

test('a payment that is not verified on the chain opens nothing after the end', async (t) => {
  const w = await committedPurchase(t), { b, p } = w, { script } = b.native.node, sends = () => b.commandSends(PAYMENTS).length;
  w.minute(20);
  await b.handOff(p);
  const txHash = b.buyerPays(p);
  for (const [label, read] of [['the node does not answer', () => { throw new Error('TEST the node cannot be reached'); }], ['the node does not know it', () => null], ['it failed on the chain', (_hash, record) => record && { ...record, status: 'failed' }]]) {
    script.transferRead = read;
    await outcomeOf(() => p.call('reportWalletResult', { txHash }));
    if (b.now() < w.start + 31 * 60_000) w.minute(31);
    await outcomeOf(() => p.call('protocolRecheck'));
    assert.notEqual(b.stored(p.id).status, 'settled_verified', label);
    assert.equal(sends(), 0, label);
  }
});

test('a paid report passes the end only with both the verified status and the saved transfer', async (t) => {
  const w = await paidReportLost(t, { approved: 8, paid: 9 }), { b, p } = w, row = b.stored(p.id), { transfer } = protocolOf(b, p);
  // The lookup asks for no work and is not held.
  const sent = () => reports(b).filter(({ lookup }) => !lookup).length, before = sent();
  w.minute(31);
  b.seedProtocol(p.id, { transfer: null });
  await recheck(b, p);
  assert.deepEqual([sent(), lastCode(b, p)], [before, 'session_key_expired'], 'no saved transfer');
  b.seedProtocol(p.id, { transfer });
  // The stored purchase loses its verified status after the report is saved for sending and before its first byte leaves.
  const store = (status) => b.writeStore('UPDATE operations SET status = ? WHERE id = ?', status, p.id);
  let changed = 0;
  b.beforeConnect(() => b.beforeConnect(() => { changed++; store('payment_uncertain'); }));
  await outcomeOf(() => p.call('protocolRecheck'));
  assert.deepEqual([changed, sent()], [1, before], 'the stored purchase is not verified');
  store(row.status);
  await recheckForReceipt(b, p);
  assertReceiptHeld(b, p);
});

for (const [when, sellerBehind] of [['before the session ended', false], ['after the buyer\'s end of the session and before the seller\'s', true]]) {
  test(`a payment whose command the seller answered with a stored 409 peer_request_replayed ${when} is reported late and delivered once`, async (t) => {
    const w = await committedPurchase(t, { world: { ownClocks: true } }), { b, p, minute } = w, { sessionCommandCapability, sessionBegin } = protocolOf(b, p);
    const end = (Math.min(sessionCommandCapability.expiresAt, sessionBegin.scope.expiresAt) - w.start) / 60_000;
    minute(end - 8);
    await b.handOff(p);
    minute(end - 0.5);
    const txHash = b.buyerPays(p);
    minute(end - 0.2);
    if (sellerBehind) b.setSellerBehind(10_000);
    // The seller stops at its first transaction read after it reserved the request, and starts again.
    const { native } = b, taken = () => readdirSync(join(native.dataDirectory, 'wire-journal')).filter((name) => name.startsWith('k-')).length;
    const kill = join(native.dataDirectory, 'KILL'), held = b.holdNext(PAYMENTS), known = taken();
    held.reached.then(() => {
      native.node.script.onRead = () => { if (taken() === known) return; native.node.script.onRead = null; writeFileSync(kill, ''); };
      held.release();
    });
    await outcomeOf(() => p.call('reportWalletResult', { txHash }));
    rmSync(kill);
    await native.restart();
    const from = b.relayed(PAYMENTS).length, askedFrom = b.host.asked.length;
    if (!sellerBehind) {
      const [[firstId]] = entriesOn(b, p, PAYMENTS), key = sessionRequestKey(firstId), { sellerRequests } = protocolOf(b, p);
      b.seedProtocol(p.id, { sellerRequests: { ...sellerRequests, [key]: { ...sellerRequests[key], clearAttempts: sellerRequests[key].attempts - 1 } } });
      await outcomeOf(() => p.call('protocolRecheck'));
    }
    minute(end + 0.05);
    await outcomeOf(() => p.call('protocolRecheck'));
    assert.ok(b.host.asked.slice(askedFrom).some(({ request, status, answer }) => request.route === PAYMENTS && status === 409 && answer.error === 'peer_request_replayed'), 'the seller answered the command with its stored 409');
    assert.deepEqual([...new Set(b.relayed(PAYMENTS).slice(from).filter(({ host }) => host.status !== 200).map(described))], ['unsigned 503 operation_uncertain'], 'that answer decides nothing, so the seller does not sign it');
    if (sellerBehind) b.setSellerBehind(0);
    minute(end + 1);
    await recheckForReceipt(b, p);
    assertReceiptHeld(b, p);
    const { evidenceSigned, deliverable } = effectsOf(b, p);
    assert.deepEqual([protocolOf(b, p).stage, buyerTransfers(b), evidenceSigned, deliverable], ['delivered', 1, 1, 1]);
  });
}
