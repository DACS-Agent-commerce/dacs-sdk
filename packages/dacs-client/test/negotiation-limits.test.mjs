import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs/canonical';
import {
  buildNegotiationMessage, createDurableRfqLifecycleClient, createInMemoryDurableRfqLifecycleStore,
  durableRfqLifecycleBindingHash,
} from '@kynesyslabs/dacs/negotiate';
import { answerSeller, BUYER_SENTENCES } from '../src/dacs/negotiation-buyer-rules.mjs';
import { buyer, seller, fixture, limits, now, signature } from './helpers/negotiation-limits.mjs';

const ok = { ok: true };
const signed = { ok: true, signature };
const refused = code => ({ ok: false, code });
const hash = value => sha256Hex(canonicalize(value));
function reseal(saved) {
  delete saved.hash;
  saved.hash = hash(saved);
}
async function approved(input = limits) {
  const f = fixture();
  f.view.fundsCheckedFor = input.topPrice;
  const gate = f.gate();
  assert.deepEqual(await gate.approve(input), ok);
  return { ...f, ...gate };
}
async function prepared(input) {
  const f = await approved(input);
  f.accepted();
  const plan = f.plan();
  const approval = { generatedAt: now, approvedAgreementHash: plan.agreementHash };
  assert.deepEqual(await f.prepareAgreement(), { ok: true, approval });
  return { ...f, plan, approval, bytes: Uint8Array.from(plan.signedBytes) };
}

test('one local approval binds the wallet, job, listing, item, time and channel before the first turn', async () => {
  const f = fixture();
  const gate = f.gate();
  assert.deepEqual(await gate.mayBuyerSign(f.draft('offer', '8')), refused('buyer_sign_no_approval'));
  assert.deepEqual(await gate.approve(limits), refused('buyer_sign_open'));
  assert.equal(f.events.length, 0);
  for (const change of [
    { firstOffer: '9.500000001' }, { topPrice: '7' }, { until: now + 86400001 },
    { item: 'Different' }, { currency: 'USD' }, { answerMode: 'ask' }, { extra: true },
  ]) assert.equal((await fixture().gate().approve({ ...limits, ...change })).ok, false);
  const a = await approved();
  const { approval, limitsHash } = a.view.saved;
  assert.equal(limitsHash, hash(approval));
  assert.equal(approval.approvedAt, now);
  assert.equal(approval.channelId, a.talk.channelId);
  assert.deepEqual(approval.limits, limits);
  assert.deepEqual(await a.approve(limits), refused('buyer_sign_open'));
  const b = fixture();
  b.view.fundsCheckedFor = '8';
  assert.deepEqual(await b.gate().approve(limits), refused('buyer_sign_funds'));
});

test('each local limit and identity check supplies a distinct refusal at the key', async () => {
  for (const [change, code] of [
    [v => { v.saved.approval.limits.topPrice = '9.6'; }, 'buyer_sign_damaged'],
    [v => { v.listing.version++; }, 'buyer_sign_listing'],
    [v => { v.seller = buyer; }, 'buyer_sign_seller'],
    [v => { v.talk.jobId = '01KD9Q0V3M0000000000000002'; }, 'buyer_sign_talk'],
    [v => { v.bothChecksPassed = false; }, 'buyer_rule_checks_failed'],
    [v => { v.sellerOnOwnList = false; }, 'buyer_rule_seller_not_listed'],
    [v => { v.talk.outbox.push({ state: 'indeterminate' }); }, 'buyer_rule_unclear_message'],
    [v => { v.unclearMessage = true; }, 'buyer_rule_unclear_message'],
    [v => { v.unlocked = false; }, 'buyer_sign_resume'],
  ]) {
    const f = await approved();
    change(f.view);
    assert.deepEqual(await f.mayBuyerSign(f.draft('offer', '8')), refused(code));
    assert.equal(f.events.length, 0);
  }
  const f = await approved();
  const message = f.draft('offer', '8');
  f.host.nowMs = () => limits.until + 1;
  const next = f.gate();
  assert.deepEqual(await next.goOn(), refused('buyer_rule_expired'));
  assert.equal(f.events.length, 0);
  f.host.nowMs = () => limits.until;
  assert.deepEqual(await f.gate().goOn(), refused('buyer_rule_expired'));
  f.host.nowMs = () => limits.until - 1;
  const last = f.gate();
  assert.deepEqual(await last.goOn(), ok);
  assert.deepEqual(await last.mayBuyerSign(message), signed);
});

test('only the numbered saved draft with the exact channel domain can reach the key', async () => {
  const f = await approved();
  const message = f.draft('offer', '8');
  for (const input of [
    'dacs-agreement:v1:', 'dacs-pay:', 'dacs-transaction:', 'dacs-bundle:', 'dacs-commitment:',
    'l2ps-im:', 'received', 'opening', new Uint8Array([0]), { ...message, extra: true },
    { ...message, channelId: '9'.repeat(64) }, { ...message, sequence: 2 }, { ...message, sender: seller },
  ]) assert.equal((await f.mayBuyerSign(input)).ok, false);
  assert.equal(f.events.length, 0);
  assert.deepEqual(await f.mayBuyerSign(message), signed);
  assert.deepEqual(f.events, [[...buildNegotiationMessage(message).signedBytes]]);
  assert.deepEqual(await f.mayBuyerSign(message), signed);
  assert.equal(f.events.length, 1);
});

test('opening suggestions use the approved range and ceiling', async () => {
  for (const amount of ['7.5', '9']) {
    const f = await approved();
    const answer = answerSeller({
      limits, range: { lower: '7', upper: '11' }, turnsLeft: f.talk.session.maxTurns,
      suggestion: { action: 'offer', amount },
      state: {
        now, jobId: limits.jobId, seller, listing: limits.listing, limitsUnchanged: true,
        bothChecksPassed: true, sellerOnOwnList: true, stopped: false, unclearMessage: false,
      },
    });
    assert.deepEqual(answer, { action: 'offer', amount });
    const input = f.draft(answer.action, answer.amount);
    assert.deepEqual(await f.mayBuyerSign(input), signed);
    assert.deepEqual(f.events, [[...buildNegotiationMessage(input).signedBytes]]);
  }
  const f = await approved({ ...limits, topPrice: '8.999999999' });
  const result = await f.mayBuyerSign(f.draft('offer', '9'));
  assert.deepEqual(result, refused('buyer_rule_above_ceiling'));
  assert.equal(BUYER_SENTENCES[result.code], "This price is above your limit, so it wasn't sent.");
  assert.equal(f.events.length, 0);
});

test('counter, decline and stop use the checked turn and closed reason lists', async () => {
  for (const [type, value, allowed] of [
    ['counter', '9.5', true], ['counter', '9.500000001', false], ['counter', '10', false],
    ['reject', 'price', true], ['reject', 'unknown', false],
    ['abort', 'unspecified', true], ['abort', 'unknown', false],
  ]) {
    const f = await approved();
    f.counter('10');
    f.view.stopped = type === 'abort';
    const message = f.draft(type, value);
    assert.equal((await f.mayBuyerSign(message)).ok, allowed);
    assert.deepEqual(f.events, allowed ? [[...buildNegotiationMessage(message).signedBytes]] : []);
  }
  const f = await approved();
  f.receive('offer', '8', buyer);
  assert.equal((await f.mayBuyerSign(f.draft('reject', 'other'))).ok, false);
  assert.equal((await f.mayBuyerSign(f.draft('abort', 'withdrawn'))).ok, true);
});

test('accept checks the saved seller message and its price to the smallest unit', async () => {
  const f = await approved();
  f.counter('9.500000001');
  assert.deepEqual(await f.mayBuyerSign(f.draft('accept', 1)), refused('buyer_rule_accept_mismatch'));
  assert.deepEqual(await f.mayBuyerSign(f.draft('accept', 2)), refused('buyer_rule_above_ceiling'));
  f.talk.session.standingProposal.price.amount = '9.5';
  assert.deepEqual(await f.mayBuyerSign(f.draft('accept', 2)), refused('buyer_sign_turn'));
  assert.equal(f.events.length, 0);
});

test('restart and unlock wait for the person, and stop is checked after the wait', async () => {
  const f = await approved();
  const next = f.gate();
  f.counter();
  const message = f.draft('accept', 2);
  assert.deepEqual(await next.mayBuyerSign(message), refused('buyer_sign_resume'));
  assert.deepEqual(await next.goOn(), ok);
  f.view.unlocked = false;
  assert.deepEqual(await next.mayBuyerSign(message), refused('buyer_sign_resume'));
  f.view.unlocked = true;
  assert.deepEqual(await next.mayBuyerSign(message), refused('buyer_sign_resume'));
  assert.deepEqual(await next.goOn(), ok);
  const replace = f.store.replace;
  f.store.replace = (...args) => { f.view.stopped = true; return replace(...args); };
  assert.deepEqual(await next.mayBuyerSign(message), refused('buyer_rule_stopped'));
  assert.equal(f.events.length, 0);
});

test('a saved stop can follow a pending offer or accept without a receipt', async () => {
  for (const type of ['offer', 'accept']) {
    const f = await approved();
    if (type === 'accept') f.counter();
    const turn = f.draft(type, type === 'accept' ? 2 : '8');
    assert.deepEqual(await f.mayBuyerSign(turn), signed);
    f.talk.outbox.push({ state: 'pending' });
    f.view.unclearMessage = true;
    f.view.stopped = true;
    const stop = f.draft('abort', 'unspecified');
    assert.deepEqual(await f.mayBuyerSign(stop), signed);
    assert.deepEqual(await f.mayBuyerSign(stop), signed);
    assert.deepEqual(f.events, [turn, stop].map(input => [...buildNegotiationMessage(input).signedBytes]));
  }
});

test('an unlocked stop after restart leaves the agent paused', async () => {
  const f = await approved();
  const gate = f.gate();
  const stop = f.draft('abort', 'unspecified');
  assert.deepEqual(await gate.mayBuyerSign(stop), refused('buyer_sign_resume'));
  f.view.stopped = true;
  f.view.unlocked = false;
  assert.deepEqual(await gate.mayBuyerSign(stop), refused('buyer_sign_resume'));
  f.view.unlocked = true;
  assert.deepEqual(await gate.mayBuyerSign(stop), signed);
  f.view.stopped = false;
  assert.deepEqual(await gate.mayBuyerSign(f.draft('offer', '8')), refused('buyer_sign_resume'));
  assert.deepEqual(f.events, [[...buildNegotiationMessage(stop).signedBytes]]);
});

test('a stop has its own single claim alongside a reserved accept', async () => {
  for (const lostStop of [false, true]) {
    const f = await approved();
    f.counter();
    const accept = f.draft('accept', 2);
    const sign = f.host.sign;
    f.host.sign = bytes => { sign(bytes); throw Error(); };
    const gate = f.gate();
    assert.deepEqual(await gate.goOn(), ok);
    const held = refused('buyer_sign_indeterminate');
    assert.deepEqual(await gate.mayBuyerSign(accept), held);
    assert.deepEqual(await gate.mayBuyerSign(accept), held);
    if (!lostStop) f.host.sign = sign;
    f.view.stopped = true;
    const stop = f.draft('abort', 'unspecified');
    assert.deepEqual(await f.gate().mayBuyerSign(stop), lostStop ? held : signed);
    assert.deepEqual(await f.gate().mayBuyerSign(stop), lostStop ? held : signed);
    assert.equal(f.view.saved.turns[accept.sequence].state, 'signing');
    assert.equal((await f.gate().mayBuyerSign(f.draft('abort', 'withdrawn'))).ok, false);
    assert.deepEqual(f.events, [accept, stop].map(input => [...buildNegotiationMessage(input).signedBytes]));
  }
});

test('a signed or reserved Agreement excludes a stop across restart', async () => {
  for (const lost of [false, true]) {
    const f = await prepared();
    const sign = f.host.sign;
    if (lost) f.host.sign = bytes => { sign(bytes); throw Error(); };
    const gate = f.gate();
    assert.deepEqual(await gate.goOn(), ok);
    assert.deepEqual(await gate.mayBuyerSign(f.bytes), lost ? refused('buyer_sign_indeterminate') : signed);
    f.view.stopped = true;
    const stop = f.draft('abort', 'unspecified');
    const state = lost ? 'buyer_sign_indeterminate' : 'buyer_sign_ended';
    assert.deepEqual(await f.gate().mayBuyerSign(stop), refused(state));
    assert.deepEqual(f.events, [[...f.bytes]]);
  }
});

test('approval, resume and signing use at least the last saved talk time', async () => {
  const f = fixture();
  f.talk.updatedAt = now + 1;
  const gate = f.gate();
  assert.deepEqual(await gate.approve(limits), ok);
  assert.equal(f.view.saved.approval.approvedAt, now + 1);
  f.host.nowMs = () => now + 1;
  const active = f.gate();
  assert.deepEqual(await active.goOn(), ok);
  f.counter();
  const accept = f.draft('accept', 2);
  f.talk.updatedAt = limits.until + 1;
  assert.deepEqual(await f.gate().goOn(), refused('buyer_rule_expired'));
  assert.deepEqual(await active.mayBuyerSign(accept), refused('buyer_rule_expired'));
  assert.equal(f.events.length, 0);
});

test('the approved hash and bytes precede the single Agreement signature and give no payment permission', async () => {
  const f = await prepared();
  assert.deepEqual(f.view.saved.agreement, { state: 'ready', plan: {
    ...f.approval, bytes: [...f.bytes],
  } });
  assert.equal(f.events.length, 0);
  assert.deepEqual(await f.mayBuyerSign(f.bytes), signed);
  assert.deepEqual(await f.mayBuyerSign(f.bytes), signed);
  assert.equal((await f.mayBuyerSign(f.draft('abort', 'unspecified'))).ok, false);
  assert.equal((await f.mayBuyerSign('dacs-payment:v1:')).ok, false);
  assert.deepEqual(f.events, [[...f.bytes]]);
  assert.equal(f.view.saved.agreement.state, 'signed');
  const late = await prepared();
  late.host.nowMs = () => late.plan.draft.terms.deadline + 1;
  assert.deepEqual(await late.gate().goOn(), refused('buyer_rule_expired'));
  assert.equal(late.events.length, 0);
});

test('a change to any Agreement member or saved authority asks the person', async () => {
  const f = await prepared();
  for (const change of [
    d => { d.terms.price.amount = '9.500000001'; }, d => { d.parties[1].primaryClaim = buyer; },
    d => { d.parties[0].primaryClaim = seller; }, d => { d.listingRef.version++; },
    d => { d.terms.deliverable.hash = '1'.repeat(64); }, d => { d.extra = true; },
    d => { d.terms.payoutBindings[0].payeeAddress = 'elsewhere'; }, d => { d.terms.rail.railVersion++; },
    d => { d.terms.price.currency = 'USD'; }, d => { d.generatedAt++; },
    d => { d.derivedFromChannel.lastMessageHash = 'f'.repeat(64); },
  ]) {
    const draft = structuredClone(f.plan.draft);
    change(draft);
    const bytes = new TextEncoder().encode(f.plan.separator + hash(draft));
    assert.deepEqual(await f.mayBuyerSign(bytes), refused('buyer_sign_agreement'));
    assert.equal((await f.mayBuyerSign(draft)).ok, false);
  }
  f.talk.authority.payoutBindings[0].payeeAddress = 'elsewhere';
  assert.deepEqual(await f.mayBuyerSign(f.bytes), refused('buyer_sign_talk'));
  assert.equal(f.events.length, 0);
});

test('one Agreement stays pinned across repeat requests, concurrent calls and restarts', async () => {
  const f = await prepared();
  const next = f.gate();
  assert.deepEqual(await next.goOn(), ok);
  const results = await Promise.all([f.mayBuyerSign(f.bytes), next.mayBuyerSign(f.bytes)]);
  assert.equal(results.filter(result => result.ok).length, 1);
  assert.equal(results.find(result => !result.ok).code, 'buyer_sign_indeterminate');
  const other = f.bytes.slice();
  other[other.length - 1] ^= 1;
  assert.deepEqual(await f.mayBuyerSign(other), refused('buyer_sign_agreement'));
  const restart = f.gate();
  assert.deepEqual(await restart.mayBuyerSign(f.bytes), refused('buyer_sign_resume'));
  assert.deepEqual(await restart.goOn(), ok);
  assert.deepEqual(await restart.mayBuyerSign(other), refused('buyer_sign_agreement'));
  assert.deepEqual(await restart.mayBuyerSign(f.bytes), signed);
  f.view.saved.agreement.plan.approvedAgreementHash = '0'.repeat(64);
  reseal(f.view.saved);
  assert.deepEqual(await restart.prepareAgreement(), refused('buyer_sign_agreement'));
  assert.deepEqual(f.events, [[...f.bytes]]);
});

test('the last local read controls Agreement permission, even with a higher suggested ceiling', async () => {
  for (const [change, code] of [
    [v => { v.stopped = true; }, 'buyer_rule_stopped'],
    [v => { v.sellerOnOwnList = false; }, 'buyer_rule_seller_not_listed'],
    [v => { v.bothChecksPassed = false; }, 'buyer_rule_checks_failed'],
    [v => { v.fundsCheckedFor = '10'; }, 'buyer_sign_funds'],
    [v => { v.unlocked = false; }, 'buyer_sign_resume'],
    [v => { v.saved.approval.limits.topPrice = '11'; }, 'buyer_sign_indeterminate'],
  ]) {
    const f = await prepared();
    const replace = f.store.replace;
    f.store.replace = (...args) => {
      const result = replace(...args);
      change(f.view);
      return result;
    };
    assert.deepEqual(await f.mayBuyerSign(f.bytes), refused(code));
    assert.equal(f.events.length, 0);
  }
  const f = await prepared();
  f.view.saved.approval.limits.topPrice = '11';
  reseal(f.view.saved);
  assert.deepEqual(await f.mayBuyerSign(f.bytes), refused('buyer_rule_limits_changed'));
  const local = await approved();
  local.accepted('10');
  local.view.topPrice = '11';
  assert.deepEqual(await local.prepareAgreement(), refused('buyer_rule_above_ceiling'));
  assert.equal(local.events.length, 0);
  const ask = await prepared();
  ask.view.saved.approval.limits.answerMode = 'ask';
  ask.view.saved.limitsHash = hash(ask.view.saved.approval);
  reseal(ask.view.saved);
  assert.deepEqual(await ask.gate().goOn(), refused('buyer_rule_mode'));
  assert.equal(ask.events.length, 0);
});

test('a missing durable answer keeps the signature reserved', async () => {
  for (const failure of ['read', 'claim', 'key', 'result']) {
    const f = await prepared();
    const replace = f.store.replace;
    const read = f.store.read;
    if (failure === 'read') f.store.read = () => { throw Error(); };
    if (failure === 'key') f.host.sign = bytes => { f.events.push([...bytes]); throw Error(); };
    f.store.replace = (before, after) => {
      if (failure === 'claim' || (failure === 'result' && after.agreement.state === 'signed')) return false;
      return replace(before, after);
    };
    const next = f.gate();
    if (failure !== 'read') assert.deepEqual(await next.goOn(), ok);
    assert.deepEqual(await next.mayBuyerSign(f.bytes), refused('buyer_sign_indeterminate'));
    f.store.read = read;
    if (['key', 'result'].includes(failure)) {
      assert.deepEqual(await next.mayBuyerSign(f.bytes), refused('buyer_sign_indeterminate'));
      assert.deepEqual(f.events, [[...f.bytes]]);
    } else assert.equal(f.events.length, 0);
  }
});

test('a signed stop closes even a ready Agreement', async () => {
  const f = await prepared();
  f.view.stopped = true;
  const stop = f.draft('abort', 'unspecified');
  assert.deepEqual(await f.mayBuyerSign(stop), signed);
  delete f.talk.draft;
  f.view.stopped = false;
  assert.deepEqual(await f.mayBuyerSign(f.bytes), refused('buyer_sign_ended'));
  assert.deepEqual(f.events, [[...buildNegotiationMessage(stop).signedBytes]]);
});

for (const [type, value] of [
  ['offer', '8'], ['counter', '9.5'], ['accept', 2], ['reject', 'price'], ['Agreement'],
]) {
  test(`${type} signing requires time before approval expires`, async () => {
    for (const offset of [-1, 0, 1]) {
      const approval = { ...limits, until: now + 60_000 };
      const f = type === 'Agreement' ? await prepared(approval) : await approved(approval);
      if (type !== 'offer' && !f.bytes) f.counter(type === 'accept' ? '9.5' : '10');
      const input = f.bytes ?? f.draft(type, value);
      const bytes = f.bytes ?? buildNegotiationMessage(input).signedBytes;
      f.talk.updatedAt = approval.until + offset;
      assert.deepEqual(await f.mayBuyerSign(input), offset < 0 ? signed : refused('buyer_rule_expired'));
      assert.deepEqual(f.events, offset < 0 ? [[...bytes]] : []);
    }
  });
}

test('a turn must be inside its own time window even with a longer approval', async () => {
  for (const offset of [-1, 900_000, 900_001]) {
    const f = await approved({ ...limits, until: now + 1_000_000 });
    f.counter();
    f.talk.session.awaitingSince = now + 1;
    f.talk.updatedAt = now + 1 + offset;
    const accept = f.draft('accept', 2);
    const allowed = offset === f.talk.session.timeoutMs;
    assert.deepEqual(await f.mayBuyerSign(accept), allowed ? signed : refused('buyer_rule_expired'));
    assert.equal(f.events.length, Number(allowed));
  }
});

test('an Agreement signature uses the ten minute window of the saved plan', async () => {
  for (const age of [600_000, 600_001]) {
    const f = await prepared({ ...limits, until: now + 900_000 });
    f.talk.updatedAt = now + age;
    const allowed = age === 600_000;
    assert.deepEqual(await f.mayBuyerSign(f.bytes), allowed ? signed : refused('buyer_rule_expired'));
    assert.equal(f.events.length, Number(allowed));
  }
});

test('the saved accept names and prices the standing proposal before Agreement approval', async () => {
  for (const [index, change] of [
    [-1, message => { message.refs.repliesTo = 1; message.body.acceptedSequence = 1; }],
    [-2, message => { message.body.price.amount = '9.499999999'; }],
  ]) {
    const f = await approved();
    f.accepted();
    const { session, transcript } = f.talk;
    const entry = transcript.at(index);
    const { signature: proof, ...fields } = JSON.parse(Buffer.from(entry.message, 'base64url'));
    change(fields);
    const { messageHash } = buildNegotiationMessage(fields);
    entry.message = Buffer.from(canonicalize({ ...fields, signature: proof })).toString('base64url');
    entry.messageHash = messageHash;
    if (index === -1) session.lastMessageHash = session.agreed.messageHash = messageHash;
    const result = await f.prepareAgreement();
    if (result.ok) await f.mayBuyerSign(Uint8Array.from(f.plan().signedBytes));
    assert.equal(f.events.length, 0);
    assert.deepEqual(result, refused('buyer_sign_agreement'));
  }
});

test('the approval pins the authority even for a consistent talk binding', async () => {
  const f = await approved();
  const { session, authority } = f.talk;
  authority.payoutBindings[0].payeeAddress = 'elsewhere';
  f.talk.bindingHash = durableRfqLifecycleBindingHash('buyer', session, authority);
  assert.deepEqual(await f.mayBuyerSign(f.draft('offer', '8')), refused('buyer_sign_talk'));
  assert.equal(f.events.length, 0);
});

for (const scenario of [
  { name: 'after approval expires', at: 600_001, until: 600_000 },
  { name: 'while an offer awaits its receipt', offer: 800_000, pending: true, at: 901_000 },
  { name: 'at the last read for a pending offer', offer: 800_000, pending: true, at: 1_730_000 },
  { name: 'after seller silence during the last read', offer: 0, at: 900_001 },
  { name: 'with the clock before approval', approvedAt: 1, at: 0 },
  { name: 'with a new live Listing version', change: view => { view.listing.version++; } },
  { name: 'with a different live seller', change: view => { view.seller = buyer; } },
  { name: 'before approval', unapproved: true },
  { name: 'after the last read', offer: 800_000, pending: true, at: 1_730_001, ended: true },
]) {
  test(`lifecycle stop ${scenario.name}`, async t => {
    const f = fixture();
    const { jobId } = f.talk;
    const store = createInMemoryDurableRfqLifecycleStore();
    assert.equal(store.create(f.talk).status, 'created');
    let clock = now + (scenario.approvedAt ?? 0);
    f.host.nowMs = () => clock;
    f.store.read = () => ({ ...f.view, talk: store.load('buyer', jobId).record });
    const gate = f.gate();
    if (!scenario.unapproved) {
      assert.deepEqual(await gate.approve({ ...limits, until: now + (scenario.until ?? 1_800_000) }), ok);
    }

    // Accept the synthetic signature only for bytes recorded by this fixture.
    const verify = t.mock.method(crypto, 'verify', (_, bytes, _key, value) =>
      value.toString('base64url') === signature && f.events.some(event => Buffer.from(event).equals(bytes)));
    syncBuiltinESMExports();
    t.after(() => { verify.mock.restore(); syncBuiltinESMExports(); });
    const attempts = [];
    const client = createDurableRfqLifecycleClient({
      role: 'buyer', store, nowMs: f.host.nowMs,
      agreementSigner: { party: buyer, algorithm: 'ed25519', sign: assert.fail },
      verifyAgreementContribution: assert.fail,
      async signChannelMessage({ message, signedBytes }) {
        const result = await gate.mayBuyerSign(message);
        attempts.push({ message, signedBytes, result });
        if (!result.ok) throw new Error(result.code);
        return { signer: buyer, algorithm: 'ed25519', signatureVersion: '1', value: result.signature };
      },
      transport: {
        publish: () => scenario.pending && !f.view.stopped
          ? { disposition: 'indeterminate', reason: 'waiting for receipt' }
          : { disposition: 'acknowledged' },
        reconcile: assert.fail,
      },
    });
    if (scenario.offer !== undefined) {
      clock = now + scenario.offer;
      const sent = await client.sendOffer(jobId, { rfqProposalVersion: '1', price: { amount: '8', currency: 'DEM' } });
      assert.equal(sent.status, scenario.pending ? 'indeterminate' : 'ready', sent.reason);
      assert.equal(sent.record.outbox[0].queuedAt, clock);
      f.view.unclearMessage = !!scenario.pending;
    }
    clock = now + (scenario.at ?? 0);
    scenario.change?.(f.view);
    f.view.stopped = true;
    const before = f.events.length;
    const stopped = await client.sendAbort(jobId, 'unspecified');
    if (scenario.ended) {
      assert.equal(stopped.record.session.status, 'timed-out');
      assert.equal(attempts.length, before);
      assert.equal(f.events.length, before);
      return;
    }
    const { message, signedBytes, result } = attempts.at(-1);
    assert.equal(message.type, 'abort');
    if (scenario.unapproved) {
      assert.deepEqual(result, refused('buyer_sign_no_approval'));
      assert.deepEqual(f.events, []);
      return;
    }
    assert.deepEqual(result, signed);
    assert.deepEqual(f.events.slice(before), [[...signedBytes]]);
    assert.equal(stopped.record.session.status, 'aborted', stopped.reason);
    assert.deepEqual(await gate.mayBuyerSign(message), refused('buyer_sign_ended'));
    assert.equal((await client.sendAbort(jobId, 'unspecified')).status, 'rejected');
    assert.equal(f.events.length, before + 1);
  });
}

test('a stop requires a reason body even after approval expires', async () => {
  for (const body of [{ price: { amount: '8', currency: 'DEM' } }, { reason: 'price-not-accepted' }]) {
    const f = await approved();
    f.view.stopped = true;
    f.talk.updatedAt = limits.until + 1;
    const stop = f.draft('abort', 'unspecified');
    f.talk.draft.body = { rfqBodyVersion: '1', ...body };
    assert.deepEqual(await f.mayBuyerSign(stop), refused('buyer_sign_turn'));
    assert.deepEqual(await f.mayBuyerSign(f.talk.draft), refused('buyer_sign_input'));
    assert.deepEqual(f.events, []);
  }
});

test('a saved stop requires an unfinished talk and a number issued to the buyer', async () => {
  for (const [change, code] of [
    [talk => { talk.failure = { recordedAt: now }; }, 'buyer_sign_ended'],
    [talk => { talk.agreement = {}; }, 'buyer_sign_ended'],
    [talk => { talk.session.status = 'timed-out'; talk.session.terminalReason = 'No answer in time.'; }, 'buyer_sign_ended'],
    [talk => { talk.session.listingPin.version++; }, 'buyer_sign_listing'],
    [talk => { talk.session.seller.primaryClaim = buyer; }, 'buyer_sign_seller'],
    [talk => { talk.draft.sender = seller; }, 'buyer_sign_turn'],
    [talk => { talk.numberGiven++; }, 'buyer_sign_turn'],
    [talk => { talk.draft.channelId = '9'.repeat(64); }, 'buyer_sign_turn'],
  ]) {
    const f = await approved();
    f.view.stopped = true;
    f.draft('abort', 'unspecified');
    change(f.talk);
    assert.deepEqual(await f.gate().mayBuyerSign(f.talk.draft), refused(code), String(change));
    assert.equal(f.events.length, 0);
  }
});

test('the last proposal allows a decision but no further counter', async () => {
  for (const [type, value] of [['counter', '9'], ['accept', 4], ['reject', 'price']]) {
    const f = await approved();
    f.counter('10');
    f.receive('counter', '8.5', buyer);
    f.receive('counter', '9.5', seller);
    const input = f.draft(type, value);
    const blocked = type === 'counter';
    assert.deepEqual(await f.mayBuyerSign(input), blocked ? refused('buyer_rule_last_turn') : signed);
    assert.deepEqual(f.events, blocked ? [] : [[...buildNegotiationMessage(input).signedBytes]]);
  }
});

test('a new offer requires a recorded outcome for a signed draft', async () => {
  const f = await approved();
  const first = f.draft('offer', '8');
  assert.deepEqual(await f.mayBuyerSign(first), signed);
  const next = f.draft('offer', '9');
  const restarted = f.gate();
  assert.deepEqual(await restarted.goOn(), ok);
  const rejected = message => ({
    state: 'rejected', packet: { kind: 'turn', message: Buffer.from(canonicalize({
      ...message, signature: { signer: buyer, value: signature },
    })).toString('base64url') },
  });
  f.talk.outbox.push(rejected(next));
  assert.deepEqual(await restarted.mayBuyerSign(next), refused('buyer_sign_indeterminate'));
  assert.equal(f.events.length, 1);
  f.talk.outbox[0] = rejected(first);
  assert.deepEqual(await restarted.mayBuyerSign(next), signed);
  assert.deepEqual(f.events, [first, next].map(message => [...buildNegotiationMessage(message).signedBytes]));
});

test('a saved signature applies to just one opening price at its number', async () => {
  const f = await approved();
  const offer = f.draft('offer', '8');
  assert.deepEqual(await f.mayBuyerSign(offer), signed);
  f.talk.draft.body.price.amount = '9';
  assert.deepEqual(await f.mayBuyerSign(f.talk.draft), refused('buyer_sign_turn'));
  assert.deepEqual(f.events, [[...buildNegotiationMessage(offer).signedBytes]]);
});

test('Agreement approval requires reading back the ready plan', async () => {
  const f = await approved();
  f.accepted();
  f.store.replace = () => true;
  assert.deepEqual(await f.prepareAgreement(), refused('buyer_sign_indeterminate'));
  assert.equal(f.view.saved.agreement, null);
  assert.equal(f.events.length, 0);
});

test('an invalid signature result leaves the claim reserved across restart', async () => {
  const f = await approved();
  const offer = f.draft('offer', '8');
  const sign = f.host.sign;
  f.host.sign = bytes => { sign(bytes); return 'invalid'; };
  for (let attempt = 0; attempt < 2; attempt++) {
    const gate = f.gate();
    assert.deepEqual(await gate.goOn(), ok);
    assert.deepEqual(await gate.mayBuyerSign(offer), refused('buyer_sign_indeterminate'));
    assert.equal(f.view.saved.turns[offer.sequence].state, 'signing');
  }
  assert.equal(f.events.length, 1);
});

test('a visible signature also needs a successful save acknowledgement', async () => {
  const f = await prepared();
  const replace = f.store.replace;
  f.store.replace = (before, after) => replace(before, after) && after.agreement.state !== 'signed';
  assert.deepEqual(await f.mayBuyerSign(f.bytes), refused('buyer_sign_indeterminate'));
  assert.equal(f.view.saved.agreement.state, 'signed');
  assert.deepEqual(f.events, [[...f.bytes]]);
});

test('a stop during signing withholds the result on the final read', async () => {
  const f = await prepared();
  const sign = f.host.sign;
  f.host.sign = bytes => { f.view.stopped = true; return sign(bytes); };
  const gate = f.gate();
  assert.deepEqual(await gate.goOn(), ok);
  assert.deepEqual(await gate.mayBuyerSign(f.bytes), refused('buyer_rule_stopped'));
  assert.equal(f.view.saved.agreement.state, 'signed');
  assert.deepEqual(f.events, [[...f.bytes]]);
});

test('each durable boundary survives process death with at most one call for the exact bytes', () => {
  const helper = fileURLToPath(new URL('./helpers/negotiation-limits.mjs', import.meta.url));
  for (const kind of ['message', 'suggestion', 'stop', 'expired-stop', 'agreement']) {
    const expected = fixture();
    const stop = kind === 'stop' || kind === 'expired-stop';
    if (kind === 'agreement') expected.accepted();
    if (stop) expected.draft('offer', '8');
    const input = kind === 'agreement' ? null : stop ? expected.draft('abort', 'unspecified')
      : expected.draft('offer', kind === 'suggestion' ? '7.5' : '8');
    const bytes = kind === 'agreement' ? expected.plan().signedBytes : buildNegotiationMessage(input).signedBytes;
    const points = kind === 'agreement' ? ['ready', 'signing', 'called', 'signed'] : ['approved', 'signing', 'called', 'signed'];
    for (const point of points) {
      const path = mkdtempSync(join(tmpdir(), 'negotiation-'));
      try {
        const run = () => spawnSync(process.execPath, [helper, path, kind, point], { encoding: 'utf8' });
        const first = run();
        assert.equal(first.signal, 'SIGKILL', first.stderr);
        const second = run();
        assert.equal(second.status, 0, second.stderr);
        const calls = join(path, 'calls');
        const log = existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
        assert.deepEqual(log, point === 'signing' ? [] : [[...bytes]]);
      } finally { rmSync(path, { force: true, recursive: true }); }
    }
  }
});
