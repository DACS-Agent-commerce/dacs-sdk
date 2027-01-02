// What the talk command says when a talk or its purchase ends. The money sentence stands only with the saved proof.
// The saved order is real. The purchase service is a stand-in, so no seller, key, network or payment is needed.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { OWN_LIST_TABLE } from '../../packages/dacs-client/src/host/own-list-store.mjs';
import { TEXT, createTalk, withoutMoneyPart } from '../../scripts/testnet-buy/talk.mjs';

const NOW = Date.parse('2027-01-01T09:00:00Z'), TALK_ENDS = Date.parse('2027-01-01T11:00:00Z'), ENDS = '2027-01-01T12:00:00.000Z';
const MONEY = /Nothing (was|is|new was|paid)/, PRICE = { amount: '2.4', currency: 'DEM' };
const refused = code => ({ ok: false, code });
const coded = code => Object.assign(new Error('text of an error'), { code });
const unresolved = () => { throw coded('unresolved_payment'); };

/** One saved purchase and the command on it. `type` lists the person's answers, `step` and `cancel` stand in for the service. */
function saved(t, { status = 'agreement_pending', price, proven = true, protocol = {}, talk = { end: TALK_ENDS }, lifecycle = null, type = [], step, cancel, service = {} }) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE operations (id, kind, status, terms, state); CREATE TABLE write_coordinates (operation_id);
    CREATE TABLE operation_events (operation_id, type, reason); CREATE TABLE buyer_talks (job_id, talk, lifecycle);
    CREATE TABLE buyer_payments (operation_id, payment); ${OWN_LIST_TABLE}`);
  const terms = { price, approvalExpiresAt: ENDS, protocol: { jobId: 'job', partyCheck: 'two-sided' } };
  const state = { protocol: { listing: { pricing: { kind: 'negotiable' } }, paymentRequest: 'no payment request yet', ...protocol } };
  db.prepare("INSERT INTO operations VALUES ('purchase', 'purchase', ?, ?, ?)").run(status, JSON.stringify(terms), JSON.stringify(state));
  if (talk) db.prepare("INSERT INTO buyer_talks VALUES ('job', ?, ?)").run(JSON.stringify({ limits: { topPrice: '2.45' }, ...talk }), lifecycle && JSON.stringify(lifecycle));
  if (!proven) db.prepare("INSERT INTO operation_events VALUES ('purchase', 'payment_uncertain', NULL)").run();
  const get = () => { const row = db.prepare('SELECT * FROM operations').get(); return { ...row, expiresAt: ENDS, terms: JSON.parse(row.terms), state: JSON.parse(row.state) }; };
  const s = { lines: [], status: value => { db.prepare('UPDATE operations SET status = ?').run(value); },
    talk: more => { db.prepare('UPDATE buyer_talks SET talk = json_patch(talk, ?)').run(JSON.stringify(more)); } };
  const answers = [...type];
  const buyer = { db, ops: { get, history: () => db.prepare('SELECT type, reason FROM operation_events').all().map(e => ({ type: e.type, data: { reason: e.reason } })) },
    purchase: { wallet: { getPublicAccount: () => ({ address: 'buyer' }), request: () => assert.fail('a signature') }, accountId: 'account', handoffTokenFor: () => 'token',
      purchaseService: { async cancel() { return cancel ? cancel(s) : assert.fail('cancel'); },
        async talkStep({ action }) { return step ? step(action, s) : assert.fail('step ' + action); }, prepare: async () => ({ operation: get() }), ...service } } };
  let pauses = 0;
  s.command = createTalk({ buyer, chosen: { listing: { offering: { title: 'Report' }, terms: { deadlineSecAfterCommit: 3600 } }, seller: 'demos:0x' + 'ab'.repeat(32) }, shared: {}, now: () => NOW,
    guardPayment: async () => ({ delivered() {} }),
    choice: { range: { lower: '1', upper: '5' } },
    limits: { remaining: () => ({ remainingFeeOs: '1000000000', purchaseRemainingOs: '9000000000', dayRemainingOs: '9000000000' }) },
    latch: { stopped: () => false }, say: text => s.lines.push(text), pause: async () => { assert.ok(pauses++ < 50, 'it has to end'); },
    async ask() { assert.ok(answers.length, 'an unexpected question'); const next = answers.shift(); return typeof next === 'function' ? next(s) : next; } });
  s.run = async () => { assert.equal(await s.command.run(get()), false); assert.deepEqual(answers, [], 'questions that never came'); return s.lines; };
  return s;
}
const last = lines => lines.at(-1);

const early = { talk: null };
const open = { protocol: { sessionCommandCapability: {}, contextAcceptance: { resolved: {} } } };
const agreed = { status: 'awaiting_approval', price: PRICE };

test('an early start that was ended names the money only with the proof, and an error still stops the command', async t => {
  const cancel = s => s.status('cancelled');
  assert.equal(last(await saved(t, { ...early, cancel }).run()), TEXT.closedEarly);
  assert.equal(last(await saved(t, { ...early, cancel, proven: false }).run()),
    'The program was closed before the talk began. That start was ended. Start the command again for a new talk.');
  await assert.rejects(saved(t, { ...early, cancel() { throw new Error('broken'); } }).run(), /broken/);
});
test('a stopped talk names the money only with the proof, and "bought" only without a deal', async t => {
  const stop = more => saved(t, { ...open, type: ['stop'], step(action, s) { assert.equal(action, 'stop'); s.status('cancelled'); return refused('stopped'); }, ...more }).run().then(last);
  assert.equal(await stop(), 'The talk is stopped. Nothing was bought or paid.');
  assert.equal(await stop({ proven: false }), 'The talk is stopped.');
  assert.equal(await stop({ lifecycle: { agreement: { finalized: {} } } }), 'The talk is stopped.');
  assert.equal(await stop({ protocol: { ...open.protocol, commitmentRequest: {} } }), 'The talk is stopped.');
});
test('the talk is called stopped only when the answer shows the saved Stop', async t => {
  const stop = answer => saved(t, { ...open, type: ['stop'], step(action) { assert.equal(action, 'stop'); return answer(); } }).run();
  for (const answer of [() => refused('stopped'), () => ({ ok: true, value: { state: 'stopped' } })]) {
    assert.equal(last(await stop(answer)), 'The talk is stopped. Nothing was bought or paid.');
  }
  const unsaved = [() => refused('changed'), () => refused('busy'), () => refused('held'), () => refused('store'), () => { throw coded('locked'); },
    () => ({ ok: true, value: { state: 'waiting' } }), () => ({ ok: true, value: null })];
  for (const answer of unsaved) {
    const lines = await stop(answer);
    assert.equal(last(lines), 'The Stop could not be saved now, so the talk may still be open. Start the same command again to stop it.', String(answer));
    assert.doesNotMatch(lines.join('\n'), /is stopped/);
    assert.doesNotMatch(last(lines), MONEY);
  }
});

// Every other money sentence, with the proof and without it.
const offer = code => action => { assert.equal(action, 'offer'); return refused(code); };
const places = [
  ['late before the person goes on', TEXT.late, { ...open, talk: { end: NOW }, cancel: s => s.status('expired') }],
  ['late when the order ended before the payment', TEXT.late, { ...agreed, type: [s => { s.status('expired'); return 'yes'; }] }],
  ['late when a talk expired', TEXT.late, { ...open, type: [s => { s.status('agreement_pending'); return 'yes'; }], step(action, s) { s.status('expired'); return refused('changed'); } }],
  ['a talk that ended', 'The talk ended. Nothing was bought or paid.', { ...open, type: ['yes'], step(action, s) { s.status('cancelled'); return refused('changed'); } }],
  ['the time of one approval', TEXT.approvalOver, { ...agreed, type: ['yes', 'no'], step: offer('expired') }],
  ['both have signed', TEXT.agreedBefore, { ...agreed, type: [''] }],
  ['ended by the person', TEXT.endedByYou, { ...agreed, type: ['stop'], cancel: s => s.status('cancelled') }],
  ['not ended by the person', 'This purchase could not be ended now. Nothing was paid. It ends by itself at 12:00:00 UTC.', { ...agreed, type: ['stop'], cancel() { throw coded('invalid_state'); } }],
  ['the payment is left', 'Nothing was paid. The purchase ends by itself at 12:00:00 UTC. Until then, start the same command again to pay or to end it.', { ...agreed, type: ['yes', 'no'], step: offer('denied') }],
  ['a refused step', 'This step was not approved, or it is blocked. Nothing was paid.', { ...agreed, type: ['yes', 'no'], step: offer('denied') }],
  ['a limit', 'The price and the highest fee do not fit in your limits or in the balance of the wallet. Nothing was paid.', { ...agreed, type: ['yes', 'no'], step: offer('budget') }],
  ['no connection', 'The connection is unavailable. Nothing was paid.', { ...open, type: ['yes'], step: () => refused('offline') }],
  ['an unknown code', 'This step did not work (odd_code). Nothing was paid.', { ...open, type: ['yes'], step: () => refused('odd_code') }],
  ['no talk opened', 'The seller did not open the talk. Nothing was bought or paid. Try again later.', { ...open, type: ['yes'], step: () => refused('entry') }],
];
for (const [name, text, more] of places) {
  test(`the money sentence follows the saved proof: ${name}`, async t => {
    const proven = await saved(t, more).run();
    assert.ok(proven.includes(text), proven.join('\n'));
    const unproven = await saved(t, { ...more, proven: false }).run(), rest = text.replace(/ ?Nothing was (bought or )?paid( yet)?\./, '').trim();
    assert.ok(unproven.includes(rest), unproven.join('\n'));
    assert.doesNotMatch(unproven.join('\n'), MONEY);
  });
}

test('after unresolved_payment no sentence speaks of money, although the saved order has the proof', async t => {
  const left = await saved(t, { ...agreed, type: ['yes', 'no'], step: offer('unresolved_payment') }).run();
  assert.doesNotMatch(left.slice(left.indexOf(TEXT.agreedBefore) + 1).join('\n'), MONEY);
  assert.equal(last(left), 'The purchase ends by itself at 12:00:00 UTC. Until then, start the same command again to pay or to end it.');
  const kept = await saved(t, { ...agreed, type: ['stop'], cancel: unresolved }).run();
  assert.equal(last(kept), 'This purchase could not be ended now. It ends by itself at 12:00:00 UTC.');
  const over = saved(t, { ...open, talk: { end: NOW }, cancel: unresolved });
  await assert.rejects(over.run(), { code: 'unresolved_payment' });
  assert.equal(last(over.lines), 'The time for this price talk is over.');
  assert.equal(over.command.ending(TEXT.approvalOver), 'The time for this approval is over.');
  const begun = saved(t, { ...early, cancel: unresolved });
  await assert.rejects(begun.run(), { code: 'unresolved_payment' });
  assert.equal(begun.command.ending(TEXT.late), 'The time for this price talk is over.');
});

test('after unresolved_payment the sentences of the saved talk lose their money part too', async t => {
  const sentences = ['Both checks must first be read from the network again. Nothing new was signed or paid. Try again in a moment.',
    'Price agreed. Nothing paid.', 'Both signed. Nothing is paid.'];
  const left = sentences.map(text => withoutMoneyPart(text));
  assert.deepEqual(left, ['Both checks must first be read from the network again. Try again in a moment.', 'Price agreed.', 'Both signed.']);
  assert.equal(withoutMoneyPart('Nothing new was signed or paid. Nothing paid. Nothing is paid. The rest.'), 'The rest.');
  // The refused pause carries the code. The talk goes on, and each sentence is read after it.
  const show = code => {
    const states = ['paused', ...sentences];
    return saved(t, { ...open, type: ['yes'], step(action, s) {
      if (action === 'pause') return refused(code);
      assert.equal(action, 'status');
      if (!states.length) { s.status('cancelled'); return refused('changed'); }
      s.talk({ channelId: states.length });
      const next = states.shift();
      return { ok: true, value: next === 'paused' ? { state: next } : { state: 'waiting', sentence: next } };
    } }).run();
  };
  const ordinary = await show('busy'), after = await show('unresolved_payment');
  for (const [index, sentence] of sentences.entries()) {
    assert.ok(ordinary.includes(sentence), ordinary.join('\n'));
    assert.ok(after.includes(left[index]), after.join('\n'));
  }
  assert.doesNotMatch(after.join('\n'), MONEY);
});

test('a refused start with unresolved_payment is noticed although the cancel after it fails', async t => {
  const begin = code => saved(t, { type: ['2', '3', 'yes'], cancel() { throw coded('busy'); }, service: { startTalk: async () => refused(code) } });
  const after = async code => {
    const s = begin(code);
    await assert.rejects(s.command.run(), { code: 'busy' });
    return s.command.ending(TEXT.approvalOver);
  };
  assert.equal(await after('unresolved_payment'), 'The time for this approval is over.');
  assert.equal(await after('denied'), TEXT.approvalOver);
});

test('a payment that was handed out is never called unpaid at its end', async t => {
  const handed = { price: PRICE, proven: false, protocol: { paymentRequest: 'handed to the wallet', sessionBegin: { scope: { expiresAt: NOW } } } };
  const late = 'The time for this price talk is over.';
  const ended = await saved(t, { ...handed, status: 'payment_handoff', step: () => ({ ok: true, value: {} }), cancel: s => { s.status('cancelled'); return { cancelled: true }; } }).run();
  assert.deepEqual(ended, [TEXT.paidBefore, late]);
  for (const code of ['late', 'expired']) {
    assert.deepEqual(await saved(t, { ...handed, status: 'broadcast_reported', step: () => refused(code) }).run(), [TEXT.paidBefore, late]);
  }
});

test('without an open order there is no proof, and the rest of a sentence stays whole', t => {
  const { command } = saved(t, {});
  assert.equal(command.ending(TEXT.late), 'The time for this price talk is over.');
  assert.equal(withoutMoneyPart('Nothing was paid. The rest.'), 'The rest.');
  assert.equal(withoutMoneyPart(TEXT.agreedBefore), 'Both sides have signed this price. You can still pay, once, or end this purchase.');
  assert.equal(withoutMoneyPart(TEXT.closedPayment), TEXT.closedPayment);
});
