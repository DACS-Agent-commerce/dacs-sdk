// The operator answers an offer with the local command. The worker takes each saved answer once, for exactly the question that
// was shown, checks it by the seller's own rules and sends it. A restart at any point neither loses nor repeats it.
import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { registerHooks } from 'node:module';
import { usePriceTalks } from './helpers/price-talks.mjs';

usePriceTalks();

// As in the SDK list-price tests, admit both initiators in this fixture only. The source lets only the buyer open a talk, at two
// places: the kind of a Listing and the limits of a talk. Only the last case here lets the seller open one.
const ONLY_BUYER = new Map([
  ['/dist/wire/rfqSelection.js', source => [source.replace('RFQ_INITIATOR = literal("buyer")', 'RFQ_INITIATOR = oneOf(["buyer", "seller"])'), "import { oneOf } from '../internal/schema.js';\n"]],
  ['/dist/negotiate/rfq.js', source => [source.replace('params.rfqInitiator !== "seller" &&', ''), '']],
]);
const profile = registerHooks({ load(url, context, next) {
  const result = next(url, context), widen = [...ONLY_BUYER].find(([path]) => url.endsWith(path))?.[1];
  if (!widen) return result;
  const source = Buffer.from(result.source).toString(), [widened, imports] = widen(source);
  assert.notEqual(widened, source, url);
  return { ...result, source: imports + widened };
} });
const { jobId, relay, talkWorld, until } = await import('./helpers/talk-seller.mjs');
profile.deregister();

// Loaded after the helper, which puts the stand-in's relay into the SDK first.
const { SELLER_SENTENCES } = await import('../src/dacs/negotiation-rules.mjs');
const { requestTalkAction, talkReport } = await import('../src/cli/talk-approvals.mjs');
const { parseTalkAction } = await import('../src/cli/talk-requests.mjs');

const ASK = { answerMode: 'ask', lowestPrice: '8' };
const changed = { ok: false, code: 'changed' };
const messages = w => w.signed.filter(text => text.startsWith('dacs-canonical-channel-message:v1:')).length;
const sentMessages = w => new Set(w.peer.turns.map(({ bytes }) => bytes)).size;

// The command and the report read the clock of this machine. Here that is the test's time.
async function atTestTime(t, w, run) {
  const clock = t.mock.method(Date, 'now', w.now);
  try { return await run(); } finally { clock.mock.restore(); }
}
const command = (t, w, ...args) => atTestTime(t, w, () => requestTalkAction(w.dataDirectory, parseTalkAction(args)));
// A signature saved at the same moment hides the question for an instant. The operator asks again then.
const taken = (t, w, ...args) => until(async () => (await command(t, w, ...args)).ok, 'taken command', 10_000);
// A read beside a save of the running seller may find the talk unreadable for an instant. Then the report has no entries, and it is read again.
const view = async w => (await talkReport(w.dataDirectory, w.now(), { negotiation: {} })).entries?.[0];
const question = (w, old) => until(async () => { const v = await view(w); return v?.decisionId && v.decisionId !== old && v; }, 'open question', 40_000);

async function offered(t, amount, settings = ASK) {
  const w = await talkWorld(t, { settings });
  await w.open();
  await w.peer.sendOpening();
  await w.peer.gotReply();
  await w.peer.offer(amount);
  await until(() => w.peer.receipts.length, 'receipt for the offer', 40_000); // Its signature is saved after the question.
  return { w, asked: await question(w) };
}

const verbs = {
  counter: { offer: '7.5', args: ['counter', '9'], type: 'counter', check: body => assert.equal(body.price.amount, '9') },
  accept: { offer: '8.5', args: ['accept'], type: 'accept', check: body => assert.ok(body.acceptedSequence > 0) },
  decline: { offer: '7.5', args: ['decline', 'price'], type: 'reject', check: body => assert.equal(body.reason, 'price') },
};
const cuts = ['before decision', 'after decision', 'after draft answer', 'after number for turn', 'after signature of turn', 'after signed answer'];
for (const [verb, at] of [['counter', null], ...cuts.map(cut => ['counter', cut]), ['accept', 'after decision'], ['decline', 'after decision']]) {
  test(`the operator's ${verb} is sent once${at ? `, with a restart ${at}` : ''}`, { timeout: 200_000 }, async t => {
    const { offer, args, type, check } = verbs[verb], { w, asked } = await offered(t, offer);
    assert.deepEqual([asked.buyerPrice, messages(w)], [offer, 0]);
    if (!at) assert.deepEqual(await command(t, w, asked.decisionId, 'offer', '9'), changed);
    if (at) w.cut(at);
    await taken(t, w, asked.decisionId, ...args);
    if (at) {
      await until(() => w.wasCut, 'cut', 40_000);
      await w.stop();
      assert.equal(w.peer.turns.length, 0);
      await w.open();
    }
    const [turn] = await until(() => w.peer.turns.length && w.peer.turns, 'answer', 60_000);
    assert.equal(turn.value.type, type);
    check(turn.value.body);
    assert.equal(turn.value.refs.repliesTo, (await w.life()).transcript[0].sequence);
    await w.peer.take(turn);
    await w.peer.receipt(turn);
    await until(async () => (await w.life()).outbox[0]?.state === 'acknowledged', 'confirmed answer', 40_000);
    // The same command again only repeats the verdict. Another answer to the same question is refused.
    await taken(t, w, asked.decisionId, ...args);
    assert.deepEqual(await command(t, w, asked.decisionId, 'decline', 'quantity'), changed);
    await wait(6000);
    assert.deepEqual([messages(w), sentMessages(w)], [1, 1]);
    assert.deepEqual((await w.row()).consumed.map(({ result }) => result), [{ ok: true }]);
    assert.deepEqual(w.errors, []);
  });
}

test('an answer saved while the seller is down is taken after the restart', { timeout: 200_000 }, async t => {
  const { w, asked } = await offered(t, '7.5');
  await w.stop();
  await taken(t, w, asked.decisionId, 'counter', '9');
  await w.open();
  const [turn] = await until(() => w.peer.turns.length && w.peer.turns, 'answer', 60_000);
  assert.equal(turn.value.body.price.amount, '9');
  assert.equal(messages(w), 1);
  assert.deepEqual(w.errors, []);
});

test('an answer outside the seller\'s own price band is refused, and the question is open again', { timeout: 200_000 }, async t => {
  const { w, asked: first } = await offered(t, '7.5');
  let asked = first;
  for (const [args, code] of [[['accept'], 'rule_below_lowest'], [['counter', '7.6'], 'rule_below_lowest'],
    [['counter', '99999'], 'rule_outside_range']]) {
    const { decisionId } = asked;
    await taken(t, w, decisionId, ...args);
    asked = await question(w, decisionId);
    assert.equal(asked.detail, SELLER_SENTENCES[code]);
    assert.deepEqual(await command(t, w, decisionId, ...args), { ok: false, code });
    assert.deepEqual((await w.row()).consumed.at(-1).result, { ok: false, code });
  }
  await wait(6000);
  assert.equal((await question(w)).detail, SELLER_SENTENCES.rule_outside_range, 'later rounds keep the reason');
  assert.deepEqual([messages(w), w.peer.turns.length], [0, 0]);
  await taken(t, w, asked.decisionId, 'counter', '8');
  const [turn] = await until(() => w.peer.turns.length && w.peer.turns, 'answer', 60_000);
  assert.equal(turn.value.body.price.amount, '8');
  assert.equal(messages(w), 1);
  assert.deepEqual(w.errors, []);
});

test('an answer to a question that changed meanwhile is refused with a sentence and nothing is sent', { timeout: 200_000 }, async t => {
  const { w, asked } = await offered(t, '8.5');
  await w.stop();
  await taken(t, w, asked.decisionId, 'accept');
  w.settings = { ...ASK, lowestPrice: '8.2' };
  await w.open();
  const again = await question(w, asked.decisionId);
  await until(async () => (await view(w))?.detail === SELLER_SENTENCES.changed, 'sentence', 40_000);
  await wait(6000);
  assert.deepEqual([messages(w), w.peer.turns.length], [0, 0]);
  assert.deepEqual((await w.row()).consumed, [{ action: parseTalkAction([asked.decisionId, 'accept']), result: changed }]);
  assert.deepEqual(await command(t, w, asked.decisionId, 'accept'), changed);
  await taken(t, w, (await question(w)).decisionId, 'accept');
  await until(() => w.peer.turns.length, 'answer', 60_000);
  assert.equal(w.peer.turns[0].value.type, 'accept');
  assert.notEqual(again.decisionId, asked.decisionId);
  assert.deepEqual([messages(w), w.errors], [1, []]);
});

test('an answer is not sent when the buyer ended the talk before it was taken', { timeout: 200_000 }, async t => {
  const { w, asked } = await offered(t, '8.5');
  await w.stop();
  await taken(t, w, asked.decisionId, 'accept');
  await w.peer.stop();
  await w.open();
  await until(async () => (await w.row()).terminalCause === 'aborted', 'saved end', 60_000);
  await wait(6000);
  assert.deepEqual([messages(w), w.peer.turns.length], [0, 0]);
  assert.equal((await view(w)).sentence, 'The talk stopped.');
  assert.deepEqual(await command(t, w, asked.decisionId, 'accept'), changed);
  assert.equal(jobId, (await w.row()).jobId);
  assert.deepEqual(w.errors, []);
});

test('offer and counter accept the same canonical DEM amounts', () => {
  const id = 'cabdcafe-1234-4123-8123-a123456789ab';
  for (const verb of ['offer', 'counter']) {
    assert.deepEqual(parseTalkAction([id, verb, '9.25']), { kind: 'answer', decisionId: id, answer: { action: verb, amount: '9.25' } });
    for (const amount of ['', '0', '-1', '9.00', '0.0000000001', '1'.repeat(19)]) {
      assert.throws(() => parseTalkAction([id, verb, amount]), { code: 'cli_usage' });
    }
  }
});

test('seller opening via approvals talk survives a restart after approval and sends the exact offer once', { timeout: 180_000 }, async t => {
  const { main } = await import('../src/cli/main.mjs');
  const { SELLER_CONFIG_FORMAT, SELLER_KEY_FILE } = await import('../src/cli/config.mjs');
  const { writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const w = await talkWorld(t, { settings: ASK, initiator: 'seller' });
  const { dataDirectory } = w;
  await writeFile(join(dataDirectory, 'seller.json'), JSON.stringify({
    format: SELLER_CONFIG_FORMAT, dataDirectory, keyPath: join(dataDirectory, SELLER_KEY_FILE),
    rpcUrl: null, publicOrigin: null, listener: null, directoryOrigin: null, listing: null, service: null, sellerApproval: null,
    negotiation: { settings: ASK, relay, maxOpenTalks: 2, maxOpenPerBuyer: 1 },
  }), { mode: 0o600 });
  const cli = async (...argv) => {
    let output = '';
    const stream = { write(text) { output += text; } };
    const status = await atTestTime(t, w, () => main(argv, { stdout: stream, stderr: stream }));
    return { status, output };
  };
  await w.open();
  await w.peer.sendOpening();
  await w.peer.gotReply();
  const { decisionId } = await question(w);
  const answer = (...args) => cli('approvals', 'talk', decisionId, ...args, '--data-dir', dataDirectory);
  assert.equal((await answer('accept')).status, 1);
  assert.equal((await answer('counter', '9')).status, 1);
  assert.match((await cli('--help')).output, /offer <amount>/);
  w.cut('after decision');
  const requested = await answer('offer', '9.25');
  assert.equal(requested.status, 0, requested.output);
  await until(() => w.wasCut, 'saved decision', 40_000);
  await w.stop();
  assert.equal((await w.row()).reviewTarget.approved, true);
  assert.deepEqual([messages(w), w.peer.turns.length], [0, 0]);
  await w.open();
  const turn = await until(() => w.peer.turns[0], 'opening offer', 60_000);
  assert.equal(turn.value.type, 'offer');
  assert.deepEqual(turn.value.body.price, { amount: '9.25', currency: 'DEM' });
  await w.peer.take(turn);
  await w.peer.receipt(turn);
  await until(async () => (await w.life()).outbox[0]?.state === 'acknowledged', 'confirmed offer', 40_000);
  const sent = w.sent.length;
  assert.deepEqual(await answer('offer', '9.25'), requested);
  w.host.runtime.wake(jobId);
  await wait(2000);
  assert.deepEqual([messages(w), w.peer.turns.length, w.sent.length], [1, 1, sent]);
});
