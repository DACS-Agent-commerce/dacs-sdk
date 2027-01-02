// The buyer's Stop against the hand-over of a negotiated payment. Another program saves the Stop on its own connection, once
// before every single write transaction of the offer and of the payment. Saved before the hand-over mark it means no question,
// no signature and no payment. Saved after the mark it stops and frees nothing.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { halt, sent, world } from './helpers/rfq-payment-world.mjs';

const { view } = await import('../src/dacs/negotiation-view.mjs');

const holdOs = '4300000010';

async function programs(t, mode) {
  const f = await world(t), w = await f.open(), other = new DatabaseSync(w.db.location());
  t.after(() => other.close());
  function change(edit) {
    other.exec('BEGIN IMMEDIATE');
    const { talk } = other.prepare('SELECT talk FROM buyer_talks').get();
    other.prepare('UPDATE buyer_talks SET talk = ?').run(JSON.stringify({ ...JSON.parse(talk), ...edit }));
    other.exec('COMMIT');
  }
  change({ limits: { ...JSON.parse(other.prepare('SELECT talk FROM buyer_talks').get().talk).limits, answerMode: mode } });
  const stop = saved => change({ buyerStopped: saved, paused: saved });
  // Runs `step` while the other program saves the Stop right before write transaction number `at` of this one.
  async function stoppedAt(at, step) {
    const exec = w.db.exec.bind(w.db);
    let count = 0, saved = false;
    w.db.exec = sql => {
      if (sql === 'BEGIN IMMEDIATE' && ++count === at) { stop(true); saved = true; }
      // Until this transaction has ended, the other program cannot save a Stop.
      if (sql === 'COMMIT') assert.throws(() => stop(true), /database is locked/);
      return exec(sql);
    };
    try { return { ...await step(), saved }; } finally { delete w.db.exec; }
  }
  const questions = () => w.db.prepare('SELECT COUNT(*) AS n FROM challenges').get().n;
  return { f, w, stop, stoppedAt, questions };
}

const uncertain = (f, w) => w.ops.transition(f.operationId, w.read().status, 'payment_uncertain', { data: { reason: 'TEST no clear answer' } });
for (const [name, counts, arrange, after] of [
  ['signed and not sent', [1, 0, 0], (f, w) => halt(w, 'signed')],
  ['signed, not sent and uncertain', [1, 0, 0], (f, w) => halt(w, 'signed'), uncertain],
  ['sent without an answer', [1, 1, 1], f => { f.node.mode = 'drop'; }],
]) {
  test(`a Stop beside a payment that is ${name} is saved, answers held and frees nothing`, async t => {
    const f = await world(t), { accountId, operationId } = f;
    let w = await f.open();
    const proof = await w.approved();
    arrange(f, w);
    assert.equal((await w.step('pay', proof)).value.stage, 'checking');
    w.db.exec('DROP TRIGGER IF EXISTS halt');
    after?.(f, w);
    const talk = () => JSON.parse(w.db.prepare('SELECT talk FROM buyer_talks').get().talk);
    const facts = () => [w.read().status, w.record(), w.coords(), w.events('cancelled').length, sent(f)], before = facts();
    assert.ok(['payment_handoff', 'broadcast_reported', 'payment_uncertain'].includes(w.read().status));
    assert.deepEqual([w.saved().holdOs, sent(f), talk().buyerStopped], [holdOs, counts, undefined]);

    assert.deepEqual(await w.step('stop'), { ok: false, code: 'held' });
    assert.deepEqual([talk().buyerStopped, talk().paused], [true, true]);
    assert.equal((await w.service.cancel({ accountId, operationId }, true)).cancelled, false);
    assert.deepEqual(facts(), before, 'the order, its payment and the held amount are as before the Stop');

    for (let round = 0; round < 2; round++) {
      w = await w.restart();
      for (const action of ['offer', 'pay', 'run', 'stop']) await w.step(action, action === 'pay' ? proof : undefined);
      assert.deepEqual([sent(f), w.events('payment_handoff').length, w.events('cancelled').length, talk().buyerStopped], [counts, 1, 0, true]);
      if (!counts[2]) assert.equal(w.saved().holdOs, holdOs);
    }
  });
}

for (const mode of ['ask', 'rules']) {
  test(`${mode}: a Stop saved at any moment before the question ends the offer without a question`, async t => {
    const { f, w, stop, stoppedAt, questions } = await programs(t, mode);
    let at = 0, answer;
    for (;;) {
      answer = await stoppedAt(++at, () => w.step('offer'));
      if (!JSON.parse(w.db.prepare('SELECT talk FROM buyer_talks').get().talk).buyerStopped) break;
      assert.equal(answer.ok, false, 'transaction ' + at);
      assert.deepEqual([questions(), w.coords(), sent(f)], [0, null, [0, 0, 0]], 'transaction ' + at);
      stop(false);
    }
    t.diagnostic(`moments=${at - 1}`);
    assert.ok(at > 3, 'the offer reads and saves in several transactions');
    assert.deepEqual([answer.ok, questions()], [true, 1]);
  });

  test(`${mode}: the Stop or the hand-over mark comes first, and only the first one counts`, async t => {
    const { f, w, stop, stoppedAt, questions } = await programs(t, mode), proof = await w.approved(), asked = questions();
    let at = 0, answer, last;
    for (;;) {
      answer = await stoppedAt(++at, () => w.step('pay', proof));
      if (w.coords()) break;
      last = answer;
      t.diagnostic(`moment ${at}: ${answer.code ?? answer.value.stage}, order ${w.read().status}, payment ${w.saved().stage}`);
      assert.ok(answer.saved && at < 40, 'every refused payment had its Stop');
      // Stop first: nothing is handed out, and the amount stays held for the still open order.
      assert.deepEqual([w.events('payment_handoff'), sent(f), questions(), w.saved().holdOs], [[], [0, 0, 0], asked, holdOs], 'transaction ' + at);
      assert.ok(['awaiting_approval', 'approved'].includes(w.read().status));
      stop(false);
    }
    t.diagnostic(`moments before the mark=${at - 1}`);
    // The last of them is the transaction of the mark itself: only its own check can have refused.
    assert.deepEqual([last.ok, last.value, w.events('payment_handoff').length], [true, { stage: 'checking', txHash: null }, 1]);

    // Mark first: the Stop is saved, and the payment goes on exactly once.
    const talk = () => JSON.parse(w.db.prepare('SELECT talk FROM buyer_talks').get().talk), { confirms, broadcasts } = f.node;
    assert.equal(talk().buyerStopped, true);
    assert.deepEqual([confirms.length, broadcasts.length], [1, 1]);
    const paid = { record: w.record(), status: w.read().status, sent: sent(f) };
    assert.equal(w.saved().holdOs, holdOs);
    for (const action of ['stop', 'run']) assert.equal((await w.step(action)).ok, false);
    const { accountId, operationId } = f, cancelled = await w.service.cancel({ accountId, operationId });
    assert.equal(cancelled.cancelled, false);
    // The person is never told that nothing was paid: not by the refused cancel, the saved job, or the view of a stopped talk beside a handed out payment.
    const shown = [cancelled.message, (await w.step('status')).value.sentence, view({ talk: talk(), lifecycle: null, payment: 'checking' }).sentence];
    assert.equal(shown[2], 'Payment is being checked.');
    for (const text of shown) assert.doesNotMatch(text, /nothing/i);
    assert.deepEqual({ record: w.record(), status: w.read().status, sent: sent(f) }, paid, 'the Stop frees and sends nothing');
    // A second yes only reads the payment back. The saved Stop does not hide that it was paid.
    assert.equal((await w.step('pay', proof)).value.stage, 'settled_verified');
    assert.deepEqual([w.events('payment_handoff').length, sent(f)], [1, paid.sent]);
  });
}
