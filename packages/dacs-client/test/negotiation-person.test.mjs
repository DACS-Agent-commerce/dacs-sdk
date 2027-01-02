import test from 'node:test';
import assert from 'node:assert/strict';
import * as modules from 'node:module';
import { contentHash } from '@kynesyslabs/dacs/canonical';
import { eventually, forward, jobId, resetClock, supported, time, world } from './helpers/buyer-talk-world.mjs';

// The world names its relay before the wire code loads. This one therefore comes after it.
const { buyerTalkService } = await import('../src/dacs/rfq-adoption.mjs');

const options = { skip: !supported && 'needs WebSocket and module hooks' };
test.beforeEach(resetClock);
const MINUTE = 60_000;
const accept = { action: 'accept', amount: '9', repliesTo: 2 };

// The SDK relay keeps its last clock reading at module scope. Give just the
// wire adapter, its barrel and that relay one module instance per scenario.
let scenario = 0;
async function freshRelay() {
  const tag = '?scenario=' + ++scenario;
  const hooks = modules.registerHooks({
    resolve(specifier, context, next) {
      const result = next(specifier, context);
      if (context.parentURL?.endsWith(tag) && ['@kynesyslabs/dacs/wire', './talkRelay.js'].includes(specifier)) {
        return { ...result, url: result.url + tag };
      }
      return result;
    },
  });
  try { return (await import('../src/host/buyer-talk-wire.mjs' + tag)).openRelay; }
  finally { hooks.deregister(); }
}

// The purchase service over the real connection, driver, lifecycle and key check, with a running clock.
// Only the relay, the seller, the purchase row and the saved records are stand-ins.
async function purchase(t, mode = 'ask') {
  const open = await freshRelay();
  const s = await world();
  for (const place of [s.talk, s.live, s.facts.talk]) place.limits.answerMode = mode;
  const { binding, operationId, accountId, terms: timing, sessionEnd } = s.talk;
  const { listing, pin } = binding.authority.verifiedListing;
  const wallet = claim => '0x' + claim.split(':').at(-1);
  const terms = { listing: pin, preparedAt: new Date(timing.preparedAt).toISOString(),
    buyer: { accountId, wallet: wallet(binding.buyer) }, seller: { claim: binding.seller, payee: wallet(binding.seller) },
    protocol: { jobId, partyCheck: 'two-sided', substrate: 'source-pinned-native-rfq' } };
  const row = { accountId, id: operationId, status: 'agreement_pending', kind: 'purchase', terms,
    termsHash: contentHash(terms), expiresAt: new Date(sessionEnd).toISOString(), state: { protocol: { listing } } };
  let service, wires = [];
  // The service keeps its own connection. It has to end with the run that opened it.
  const hangUp = () => { for (const wire of wires) wire.close(); wires = []; };
  const begin = () => {
    s.host.openRelay = async (...args) => { const wire = await open(...args); wires.push(wire); return wire; };
    s.host.savedJob = () => s.facts;
    service = buyerTalkService({ host: s.host,
      unpaid: { get: () => structuredClone(row), transaction: run => run(), provenUnpaid: () => true }, read: () => structuredClone(row), entry: async () => s.entry(),
    cancel() { row.status = 'cancelled'; }, purchase: { adopt: assert.fail, commit: assert.fail } });
  };
  begin();
  s.end = async () => { await service.close?.(); hangUp(); s.close(); };
  t.after(s.end);
  s.step = (action, more) => service.talkStep({ operationId, jobId, token: 'local', action, ...more });
  // What the person sees, and the message that the shown price came from.
  s.view = async () => {
    const { ok, code, value } = await s.step('status');
    assert.equal(ok, true, code);
    const { lastSequence, lastMessageHash } = s.facts.lifecycle.session;
    return { ...value, target: { sequence: lastSequence, hash: lastMessageHash ?? null } };
  };
  s.restartService = () => { hangUp(); s.restart(); begin(); };
  s.turnsSigned = () => s.signed.filter(text => text.startsWith('dacs-canonical-channel-message:v1:')).length;
  s.runUntil = async check => {
    let last;
    for (let i = 0; i < 8 && !check(); i++) { last = await s.step('run').catch(error => error.message); await eventually(check); }
    assert.ok(check(), 'reached in time, last answer ' + JSON.stringify(last));
  };
  return s;
}
const say = ({ revision, target }, answer) => ({ request: { revision, confirmed: { ...target, answer } } });

// The person sends the first offer. The seller answers with a price, which is the second question.
async function priced(t) {
  const s = await purchase(t);
  await s.runUntil(() => s.facts.lifecycle);
  await s.step('run', say(await s.view(), { action: 'offer', amount: s.talk.limits.firstOffer }));
  await s.runUntil(() => s.seller.turns.length === 1);
  await s.sellerTurn('counter', { price: { amount: '9', currency: 'DEM' } });
  // The seller's message is taken while this side listens.
  for (let i = 0; i < 6 && s.facts.lifecycle.session.lastSequence !== 2; i++) {
    await s.step('wait', { signal: AbortSignal.timeout(1500) }).catch(() => null);
    await s.step('run');
  }
  assert.equal(s.facts.lifecycle.session.lastSequence, 2);
  return s;
}

test('an answer counts while the clock runs, once, and the question keeps its id', options, async t => {
  const s = await purchase(t);
  await s.step('run');
  const first = await s.view();
  forward(MINUTE);
  await s.step('run');
  const later = await s.view();
  assert.ok(later.revision.talk > first.revision.talk, 'the clock was saved in between');
  assert.equal(s.turnsSigned(), 0, 'nothing is sent before the answer');
  const request = say(first, { action: 'offer', amount: s.talk.limits.firstOffer });
  await s.step('run', request);
  assert.equal(s.facts.talk.review?.source, 'person');
  await s.runUntil(() => s.seller.turns.length === 1);
  await s.step('run', request);
  assert.deepEqual([s.turnsSigned(), s.seller.turns.length, s.seller.turns[0].type], [1, 1, 'offer']);
  assert.deepEqual([first.question.sequence, first.question.hash, first.question.price], [0, null, null]);
  assert.deepEqual(later.question, first.question);
  assert.equal((await s.view()).question, undefined, 'an answered question is no longer open');
});

test('a new price is a new question. An earlier or different answer does not count for it', options, async t => {
  const s = await priced(t);
  const asked = await s.view();
  assert.deepEqual([asked.question.sequence, asked.question.price], [2, '9']);
  forward(MINUTE);
  const old = { revision: asked.revision, target: { sequence: 0, hash: null } };
  assert.deepEqual(await s.step('run', say(old, { action: 'offer', amount: '8' })), { ok: false, code: 'changed' });
  assert.deepEqual(await s.step('run', say(asked, { ...accept, amount: '8.9' })), { ok: false, code: 'turn' });
  assert.equal(s.turnsSigned(), 1);
  await s.step('run', say(asked, accept));
  await s.runUntil(() => s.seller.turns.length === 2);
  assert.deepEqual([s.turnsSigned(), s.seller.turns[1].type, s.seller.turns[1].body.acceptedSequence], [2, 'accept', 2]);
});

test('a suggestion names the latest seller turn or omits the reference', options, async t => {
  const s = await priced(t);
  const { revision, target } = await s.view();
  const suggestion = { action: 'accept' };
  const counts = () => [s.turnsSigned(), s.relay.sent.length];
  const before = counts();
  for (const fields of [
    { sequence: 0 }, { target: { hash: '0'.repeat(64) } }, { target: { sequence: 1 } },
    { sequence: 1, target }, { sequence: target.sequence, target: { hash: null } },
  ]) {
    assert.deepEqual(await s.step('suggest', { revision, suggestion, ...fields }), { ok: false, code: 'stale' });
    assert.equal(s.facts.talk.suggestion ?? null, null);
    assert.deepEqual(counts(), before);
  }
  for (const fields of [{ sequence: target.sequence }, { target: { hash: target.hash } }, { target }, {}]) {
    const result = await s.step('suggest', { revision, suggestion, ...fields });
    assert.equal(result.value?.sentence, 'Your suggestion was noted.');
  }
  assert.deepEqual(counts(), before);
});

test('a question outlives a restart. While the talk is paused an answer is refused', options, async t => {
  const s = await priced(t);
  const asked = await s.view();
  s.restartService();
  assert.deepEqual(await s.step('run', say(asked, accept)), { ok: false, code: 'paused' });
  assert.equal(s.turnsSigned(), 1);
  // The old revision cannot resume the job or start a repeat that keeps saving the clock.
  assert.equal((await s.step('goOn', { revision: asked.revision })).ok, false);
  const saved = s.writes.length;
  forward(MINUTE);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(s.writes.length, saved);
  assert.equal(s.facts.talk.paused, true);
  s.goOn();
  const again = await s.view();
  assert.deepEqual(again.question, asked.question);
  await s.step('run', say(asked, accept));
  await s.runUntil(() => s.seller.turns.length === 2);
  assert.equal(s.seller.turns[1].type, 'accept');
  assert.equal(s.turnsSigned(), 2);
});

async function offered(t) {
  const s = await purchase(t, 'rules');
  await s.runUntil(() => s.seller.turns.length === 1);
  return s;
}

for (const restarted of [false, true]) {
  test('a personal Stop is sent once ' + (restarted ? 'after restart' : 'without restart'), options, async t => {
    const s = await offered(t);
    const before = s.writes.length;
    assert.equal((await s.step('stop')).value.state, 'stopped');
    const { stop } = s.facts.talk;
    assert.deepEqual([stop.reason, stop.authorized], ['withdrawn', true]);
    assert.ok(s.writes.slice(before).every(field => field === 'talk'));
    assert.equal(s.turnsSigned(), 1);
    if (restarted) { s.restartService(); await s.step('status'); s.goOn(); }
    await s.runUntil(() => s.seller.turns.length === 2);
    const [, abort] = s.seller.turns;
    assert.deepEqual([abort.type, abort.body.reason, abort.sequence], ['abort', 'withdrawn', stop.sequence]);
    forward(30_000);
    await s.step('run');
    assert.equal(s.turnsSigned(), 2, 'a repeat signs nothing');
    assert.equal(s.facts.talk.slots.filter(slot => slot.kind === 'abort').length, 1);
  });
}

test('a Stop saved while paused waits for Go on. Without the saved mark the key refuses', options, async t => {
  const s = await offered(t);
  s.restartService();
  await s.step('status');
  await s.step('stop');
  assert.deepEqual([s.facts.talk.stop.personal, s.facts.talk.stop.authorized], [true, false]);
  await s.step('run');
  assert.equal(s.turnsSigned(), 1);
  const { talk, lifecycle } = s.facts;
  assert.equal((await s.host.withJobLock(jobId, () => s.host.store.talk.load('buyer', jobId))).status, 'ok');
  assert.deepEqual([talk.paused, lifecycle.draft], [true, undefined]);
  const { revision } = await s.view();
  assert.equal((await s.step('goOn', { revision })).ok || (await goOnAtRest(s)), true);
  assert.equal(s.facts.talk.stop.authorized, true);
  const { personal, ...unmarked } = s.facts.talk.stop;
  s.facts.talk.stop = unmarked;
  await s.step('run').catch(() => null);
  assert.equal(s.turnsSigned(), 1);
  s.facts.talk.stop = { ...unmarked, personal };
  await s.runUntil(() => s.seller.turns.length === 2);
  assert.equal(s.seller.turns[1].type, 'abort');
});
// The service saves the clock before it compares the revision for Go on. Another piece corrects that, so ask the worker itself.
async function goOnAtRest(s) {
  await s.worker.status();
  const { talk, lifecycle } = s.facts;
  return (await s.worker.goOn({ talk: talk.revision, lifecycle: lifecycle.revision })).ok;
}

test('an ended question refuses the answer', options, async t => {
  const s = await priced(t);
  const asked = await s.view();
  assert.equal(asked.question.sequence, 2);
  forward(asked.question.end - time() + 1);
  const late = await s.step('run', say(asked, accept));
  assert.deepEqual([late.ok, ['timeout', 'late'].includes(late.code)], [false, true]);
  assert.equal(s.turnsSigned(), 1);
});

test('a new relay can open at the original time after another relay advanced', options, async t => {
  forward(MINUTE);
  const first = await offered(t);
  const later = time();
  await first.end();
  resetClock();
  const next = await offered(t);
  assert.ok(time() < later);
  assert.equal(next.talk.limits.until, first.talk.limits.until);
});
