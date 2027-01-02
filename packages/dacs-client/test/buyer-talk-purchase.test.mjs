import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { jobId, purchaseWorld } from './helpers/buyer-talk-purchase-world.mjs';
// The helper selects the Phase 1 wire, so the SDK loads after it.
const { DACS_SELLER_HTTP_PATHS } = await import('@kynesyslabs/dacs/wire');
const { connectTalkPurchase } = await import('../src/host/buyer-talk-purchase.mjs');
const { REASK_GAP_MS } = await import('../src/dacs/delegated-commands.mjs');

const route = DACS_SELLER_HTTP_PATHS.commitments, adoptedEvent = 'protocol_agreement_adopted';

// The talk helpers sign with inert bytes. Everything around the signatures is checked.
async function world(t) {
  const verify = t.mock.method(crypto, 'verify', () => true);
  syncBuiltinESMExports();
  t.after(() => { verify.mock.restore(); syncBuiltinESMExports(); });
  return purchaseWorld(t);
}
const commands = w => Object.values(w.read().state.protocol.delegatedCommandHandoffs ?? {}).filter(entry => entry.route === route);
function unpriced(w) {
  assert.equal(w.read().terms.price, undefined);
  assert.equal(w.events(adoptedEvent).length, 0);
}
function adoptedOnce(w) {
  const { terms, state: { protocol: p } } = w.read();
  assert.deepEqual(w.talk().purchase, w.pointer);
  assert.equal(terms.agreementHash, w.agreementHash);
  assert.deepEqual(terms.price, w.terms.price);
  assert.deepEqual(p.agreement, { hash: w.agreementHash, terms: w.terms });
  assert.equal(w.events(adoptedEvent).length, 1);
}
function committedOnce(w) {
  const { status, state: { protocol: p } } = w.read();
  assert.equal(status, 'awaiting_approval');
  assert.equal(p.stage, 'seller-committed');
  assert.deepEqual(p.chainReadback, { [p.commitment.address]: w.create }, 'the payment report reads the commitment again with it');
  assert.equal(p.commitment.record.agreementHash, w.agreementHash);
  assert.equal(p.sellerReceipt.agreementHash, w.agreementHash);
  assert.equal(p.transfer, undefined);
  assert.equal(w.events('protocol_range_commitment_verified').length, 1);
}

test('The accepted price is adopted once and its commitment is asked for once', async t => {
  const w = await world(t);
  const revision = w.talk().revision;
  const adopted = await w.adopt();
  assert.equal(adopted.ok, true, adopted.code);
  adoptedOnce(w);
  assert.equal(w.talk().revision, revision + 1);
  assert.equal(w.sent.length, 0);

  const result = await w.commit();
  assert.equal(result.ok, true, result.code);
  committedOnce(w);
  assert.equal(w.sent.length, 1);
  assert.deepEqual(w.sent[0].body, { route, jobId, payload: { jobId } });
  assert.equal(w.sent[0].scope.agreementHash, w.agreementHash);
  assert.ok(w.node.sites().includes('getBlockByNumber'), 'the commitment was read on the buyer node');

  // A repeat of each step changes and sends nothing.
  const saved = [w.read(), w.talk()];
  assert.equal((await w.adopt()).ok, true);
  const repeated = await w.commit();
  assert.equal(repeated.ok, true, repeated.code);
  // The delivery check needs a saved transfer. This purchase has none.
  assert.deepEqual(await w.recheck(), { ok: false, code: 'changed' });
  assert.deepEqual([w.read(), w.talk()], saved);
  assert.equal(w.sent.length, 1);
});

test('Two adoptions at the same time save one pointer and one price', async t => {
  const w = await world(t), first = w.adopt, second = w.open().adopt;
  const results = await Promise.all([first(), second()]);
  assert.deepEqual(results.map(result => result.ok), [true, true], JSON.stringify(results));
  adoptedOnce(w);
});

test('A restart around either save adopts the same purchase once', async t => {
  for (const cut of ['before pointer', 'after pointer', adoptedEvent]) {
    const w = await world(t), { revision } = w.talk();
    w.cut = cut;
    assert.equal((await w.adopt()).ok, false, cut);
    unpriced(w);
    assert.deepEqual(w.talk().purchase, cut === 'before pointer' ? undefined : w.pointer, cut);
    w.cut = null;
    w.open();
    const result = await w.adopt();
    assert.equal(result.ok, true, cut + ' ' + result.code);
    adoptedOnce(w);
    assert.equal(w.talk().revision, revision + 1, cut);
  }
});

test('A saved pointer alone gives no permission after a restart', async t => {
  const refusals = {
    denied: w => { w.denied = true; },
    paused: w => w.pause(true),
    stopped: w => { w.stopped = true; },
    late: w => { w.time = w.talkEnd + 1; },
    withdrawn: w => w.db.prepare('UPDATE operations SET withdrawn_at = ? WHERE id = ?').run(new Date(w.time).toISOString(), w.id),
    'another Agreement': w => { const { directAgreement } = w.host; w.host.directAgreement = async (...args) => {
      const result = await directAgreement(...args);
      return { ...result, value: { ...result.value, agreementHash: 'f'.repeat(64) } };
    }; },
  };
  for (const [name, change] of Object.entries(refusals)) {
    const w = await world(t);
    w.cut = 'after pointer';
    assert.equal((await w.adopt()).ok, false, name);
    w.cut = null;
    w.open();
    change(w);
    assert.equal((await w.adopt()).ok, false, name);
    unpriced(w);
    assert.equal(w.sent.length, 0);
  }
});

test('A lost answer is asked for again with the same request, also after a restart', async t => {
  const w = await world(t);
  assert.equal((await w.adopt()).ok, true);
  w.lost = true;
  assert.equal((await w.commit()).ok, false);
  assert.equal(w.read().status, 'agreement_pending');
  assert.equal(commands(w).length, 1);
  w.lost = false;
  w.open();
  const result = await w.commit();
  assert.equal(result.ok, true, result.code);
  committedOnce(w);
  assert.equal(commands(w).length, 1);
  assert.equal(w.sent.length, 2);
  assert.deepEqual(w.sent[0], w.sent[1]);
});

test('A saved answer is used after a restart without another send', async t => {
  const w = await world(t);
  assert.equal((await w.adopt()).ok, true);
  w.cut = 'protocol_range_commitment_verified';
  assert.equal((await w.commit()).ok, false);
  assert.equal(w.read().status, 'agreement_pending');
  w.cut = null;
  w.open();
  const result = await w.commit();
  assert.equal(result.ok, true, result.code);
  committedOnce(w);
  assert.equal(w.sent.length, 1);
});

test('A committed price can still be paid by a program that started again', async t => {
  const committed = async () => {
    const w = await world(t);
    for (const step of ['adopt', 'commit']) assert.equal((await w[step]()).ok, true, step);
    return w;
  };
  // The permission that the payment part reads before the approval, before the handoff and before the signature.
  const mayPay = async w => {
    const { payment } = w.host.purchase, { ok, code } = await payment.withJob(jobId, () => payment.readRfqCommitment(jobId, w.agreementHash, 'pay'));
    return ok || code;
  };
  const move = (w, ...path) => path.forEach(to => w.ops.transition(w.id, w.read().status, to, { event: 'test' }));
  const w = await committed();
  assert.equal(await mayPay(w), true);
  await w.restart();
  const before = w.read();
  assert.equal(await mayPay(w), true, 'awaiting_approval');
  move(w, 'approved');
  assert.equal(await mayPay(w), true, 'approved');
  move(w, 'payment_handoff');
  assert.equal(await mayPay(w), 'denied', 'a handoff that this program did not save');
  w.host.purchase.payment.handedOut(w.id);
  assert.equal(await mayPay(w), true, 'payment_handoff');
  assert.deepEqual(w.read().state, before.state, 'nothing was saved');
  assert.equal(w.sent.length, 1);

  // Only the connection may differ. Another node, other approved values or a withdrawn approval still refuse.
  const snapshot = change => w => {
    const { protocol } = w.read().state, { sessionBegin } = protocol;
    w.ops.transition(w.id, w.read().status, w.read().status, { event: 'test',
      state: { protocol: { ...protocol, sessionBegin: { ...sessionBegin, approvalSnapshot: { ...sessionBegin.approvalSnapshot, ...change } } } } });
  };
  for (const [name, change, local] of [
    ['another node', () => {}, { endpoint: 'https://other.example.invalid/' }],
    ['another journal', snapshot({ recoveryDigest: 'b'.repeat(64) })],
    ['other approved values', snapshot({ valuesDigest: 'b'.repeat(64) })],
    ['withdrawn', w => { w.approval = { current: false, code: 'approval_withdrawn' }; }],
  ]) {
    const w = await committed();
    await w.restart(local);
    change(w);
    assert.equal(await mayPay(w), 'denied', name);
  }
});

test('A refusal without a result is asked again only after the wait', async t => {
  const w = await world(t);
  assert.equal((await w.adopt()).ok, true);
  w.refusal = [503, 'unavailable'];
  assert.equal((await w.commit()).ok, false);
  w.refusal = null;
  assert.equal((await w.commit()).ok, false);
  assert.equal(w.sent.length, 1);
  w.time += REASK_GAP_MS;
  const result = await w.commit();
  assert.equal(result.ok, true, result.code);
  committedOnce(w);
  assert.equal(w.sent.length, 2);
  assert.notEqual(w.sent[0].requestId, w.sent[1].requestId);
});

test('Nothing is asked for without the current permission', async t => {
  for (const change of [w => { w.denied = true; }, w => w.pause(true), w => { w.stopped = true; }, w => { w.approval = { current: false, code: 'approval_withdrawn' }; }]) {
    const w = await world(t);
    assert.equal((await w.commit()).ok, false);
    assert.equal((await w.adopt()).ok, true);
    change(w);
    assert.equal((await w.commit()).ok, false);
    assert.equal(w.sent.length, 0);
    assert.equal(commands(w).length, 0);
    assert.equal(w.read().status, 'agreement_pending');
  }
});

test('A stop between the saved command and its send holds the command', async t => {
  const w = await world(t);
  assert.equal((await w.adopt()).ok, true);
  const admit = w.host.purchase.admitCommand;
  const { negotiatedPurchase } = await import('../src/dacs/rfq-purchase.mjs');
  const purchase = negotiatedPurchase({ ...w.host.purchase, adoption: { adopt() {} }, admitCommand(...args) { const id = admit(...args); w.stopped = true; return id; } });
  assert.equal((await purchase.commit(w.read())).ok, false);
  assert.equal(commands(w).length, 1);
  assert.equal(w.sent.length, 0);
});

test('A commitment that the buyer node does not confirm is not saved', async t => {
  const changes = {
    'no signed CREATE': w => { w.host.readCommitmentCreate = async () => null; },
    'no port for it': w => { delete w.host.readCommitmentCreate; },
    'another CREATE': w => { w.host.readCommitmentCreate = async () => ({ ...w.create, hash: 'f'.repeat(64) }); },
    'node down': w => { w.node.fail('getTxByHash', 500); },
  };
  for (const [name, change] of Object.entries(changes)) {
    const w = await world(t);
    assert.equal((await w.adopt()).ok, true);
    change(w);
    assert.equal((await w.commit()).ok, false, name);
    assert.equal(w.read().status, 'agreement_pending', name);
    assert.equal(w.read().state.protocol.commitment, undefined, name);
    assert.equal(w.events('protocol_range_commitment_verified').length, 0, name);
  }
});

test('A missing part refuses the purchase', async t => {
  const w = await world(t);
  delete w.host.directAgreement;
  assert.deepEqual(await w.adopt(), { ok: false, code: 'runtime' });
  unpriced(w);
  assert.equal(w.talk().purchase, undefined);
  assert.equal(connectTalkPurchase(w.host, undefined), undefined);
  assert.equal(connectTalkPurchase(w.host, { binding: {} }), undefined);
});

async function committed(t) {
  const w = await world(t);
  assert.equal((await w.adopt()).ok, true);
  assert.equal((await w.commit()).ok, true);
  return w;
}
const mark = (w, status, paymentRequest) => w.db.prepare("UPDATE operations SET status = ?, state = json_set(state, '$.protocol.paymentRequest', ?) WHERE id = ?")
  .run(status, paymentRequest, w.id);

test('After a restart the payment goes on with a proven commitment and the same saved values', async t => {
  const w = await committed(t), first = await w.toPay();
  assert.equal(first.ok, true, first.code);
  const saved = [w.read(), w.talk()], reads = w.node.sites().length;
  w.open({ binding: await w.connection('second') });
  const next = await w.toPay();
  assert.equal(next.ok, true, next.code);
  assert.deepEqual(next.value.commitment, first.value.commitment);
  assert.ok(w.node.sites().length > reads, 'the commitment was proven again on the buyer node');
  assert.deepEqual([w.read(), w.talk(), w.sent.length], [...saved, 1], 'nothing is saved or sent by it');
  // The new connection gets only the payment. Every other step still belongs to the connection that agreed.
  const { authorized } = w.host.purchase;
  assert.deepEqual(['pay', 'commit', 'adopt'].map(step => authorized(w.read(), w.agreementHash, step)), [true, false, false]);
  // The program that took the payment over goes on after its own handoff. A third one only reads back.
  mark(w, 'payment_handoff', 'handed to the wallet');
  assert.deepEqual(await w.toPay(), { ok: false, code: 'denied' });
  w.host.purchase.payment.handedOut(w.id);
  assert.equal((await w.toPay()).ok, true);
  w.open({ binding: await w.connection('third') });
  assert.deepEqual(await w.toPay(), { ok: false, code: 'denied' });
});

test('After a restart the payment is refused when one value, the commitment or the time differs', async t => {
  const second = async (w, more, local) => w.open({ binding: await w.connection('second', local), ...more });
  const refusals = {
    'other fee limits': [w => second(w, { feeCeilingOs: '1' }), 'denied'],
    'another node': [w => second(w, {}, { endpoint: 'https://other.example.invalid/' }), 'denied'],
    'a saved transfer': [w => second(w, { coordinates: { get: () => ({}) } }), 'denied'],
    'a payment request that is not open': [async w => { mark(w, 'awaiting_approval', 'handed to the wallet'); await second(w); }, 'denied'],
    'a withdrawn approval': [async w => { await second(w); w.approval = { current: false, code: 'approval_withdrawn' }; }, 'denied'],
    'the end of the time': [async w => { await second(w); w.time = Date.parse(w.read().expiresAt); }, 'denied'],
    'no saved commitment': [async w => {
      w.db.prepare("UPDATE operations SET state = json_remove(state, '$.protocol.commitment') WHERE id = ?").run(w.id);
      await second(w);
    }, 'denied'],
    'a commitment that the node does not show': [async w => { await second(w); w.host.readCommitmentCreate = async () => null;
      w.db.prepare("UPDATE operations SET state = json_remove(state, '$.protocol.chainReadback') WHERE id = ?").run(w.id); }, 'commitment'],
  };
  for (const [name, [change, code]] of Object.entries(refusals)) {
    const w = await committed(t);
    await change(w);
    const result = await w.toPay();
    assert.deepEqual([result.ok, result.code], [false, code], name);
    assert.equal(w.sent.length, 1, name);
  }
});
