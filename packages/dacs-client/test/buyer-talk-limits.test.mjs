import test from 'node:test';
import assert from 'node:assert/strict';
// The helper installs the local relay before anything loads the SDK.
const { eventually, jobId, people, supported, world } = await import('./helpers/buyer-talk-world.mjs');
const { baseUnits } = await import('@kynesyslabs/dacs/canonical');
const { buildNegotiationMessage, createFixedPriceAgreementSigningPlan, deriveRfqAgreement } = await import('@kynesyslabs/dacs/negotiate');
const { classifyPurchase } = await import('@kynesyslabs/dacs/wire');
const { savedJob, account } = await import('./helpers/negotiation-gate.mjs');
const { createOfferSigner } = await import('../src/host/buyer-talk-signer.mjs');

const options = { skip: !supported && 'needs WebSocket and module hooks' };
const os = amount => BigInt(baseUnits(amount, 9));

// The saved state right before the key is used: a reserved slot and the draft it belongs to.
async function reserved(type, amount) {
  const { facts: { talk, lifecycle } } = await savedJob();
  const { buyer } = people;
  const price = { amount, currency: 'DEM' }, sequence = 3;
  const body = { rfqBodyVersion: '1', ...(type === 'accept' ? { acceptedSequence: 2 } : { price }) };
  lifecycle.draft = { canonicalChannelMessageVersion: '1', channelId: talk.channelId, sequence, sender: account.buyer,
    sentAt: talk.lastClock, type, body, ...(type !== 'offer' && { refs: { repliesTo: 2 } }) };
  if (type === 'accept') lifecycle.session.standingProposal = { price };
  const bytes = buildNegotiationMessage(lifecycle.draft).signedBytes, approval = { decisionId: 'one' };
  talk.slots = [{ id: ['turn', sequence], kind: type, bytes: Buffer.from(bytes).toString(), approval, signer: buyer.claim }];
  const used = [], ok = record => ({ status: 'ok', record });
  const sign = createOfferSigner({ buyer: buyer.claim, store: { talk: { load: () => ok(talk) }, lifecycle: { load: () => ok(lifecycle) } },
    sign: data => { used.push(data); return (reserved.key ?? buyer).sign(data); } });
  return { talk, lifecycle, bytes, approval, used,
    run: (over = {}) => sign(jobId, over.revision ?? { talk: talk.revision, lifecycle: lifecycle.revision }, over.kind ?? type, over.bytes ?? bytes, approval) };
}

test('the key signs an offer, counter or acceptance up to the approved limit and none above it', async () => {
  for (const type of ['offer', 'counter', 'accept']) {
    const inside = await reserved(type, '9.5');
    assert.equal((await inside.run()).ok, true, type);
    const above = await reserved(type, '9.500000001');
    assert.deepEqual(await above.run(), { ok: false, code: 'denied' });
    assert.equal(above.used.length, 0);
  }
});

test('the key is not used for other bytes, a signed slot, an old revision, a second slot or an Agreement without its own slot', async () => {
  for (const change of [
    s => ({ bytes: Buffer.from(s.bytes.toString() + '0') }), s => { s.talk.slots[0].signature = Array(64).fill(0); },
    () => ({ revision: { talk: 0, lifecycle: 0 } }), s => { s.talk.slots.push(s.talk.slots[0]); }, () => ({ kind: 'agreement' }),
    s => { s.lifecycle.draft.body.price.amount = '9'; }, s => { s.approval.decisionId = 'two'; s.talk.slots[0].approval = {}; },
  ]) {
    const s = await reserved('offer', '8');
    assert.equal((await s.run(change(s))).ok, false);
    assert.equal(s.used.length, 0);
  }
});

// The real saved state at the moment the key is asked for the Agreement, then the same state for another price.
async function agreementState(t) {
  const s = await world();
  t.after(() => s.close());
  assert.equal((await s.host.verifyEntry(jobId, s.entry())).ok, true);
  await s.worker.run();
  assert.ok(await eventually(() => s.seller.turns.length === 1));
  await s.sellerTurn('accept', { acceptedSequence: 1 });
  await s.worker.wait();
  await s.worker.status();
  let saved;
  s.key = { sign(bytes) {
    if (s.facts.talk.slots.at(-1).kind !== 'agreement') return people.buyer.sign(bytes);
    saved = structuredClone(s.facts);
    throw new Error('no key');
  } };
  try { await s.worker.run(); } catch { /* The key gave nothing. */ }
  assert.ok(saved);
  assert.equal(s.facts.lifecycle.agreement, undefined);
  return amount => {
    const { talk, lifecycle } = structuredClone(saved), { session } = lifecycle, slot = talk.slots.at(-1);
    if (amount) {
      for (const price of [session.agreed, session.standingProposal.price]) price.amount = amount;
      const { generatedAt } = talk.plan, { draft, agreementHash, signedBytes } = createFixedPriceAgreementSigningPlan(
        deriveRfqAgreement({ ...lifecycle.authority, session, generatedAt }));
      Object.assign(talk.plan, { draft, agreementHash });
      talk.agreementApproval = slot.approval = { generatedAt, agreementHash };
      slot.bytes = Buffer.from(signedBytes).toString();
    }
    const state = { talk, lifecycle, slot, used: [], stopped: () => false, sign: people.buyer.sign };
    const ok = record => ({ status: 'ok', record });
    state.run = (approval = slot.approval) => createOfferSigner({ buyer: people.buyer.claim, stopped: state.stopped,
      store: { talk: { load: () => ok(talk) }, lifecycle: { load: () => ok(lifecycle) } },
      sign: bytes => { state.used.push(bytes); return state.sign(bytes); },
    })(jobId, { talk: talk.revision, lifecycle: lifecycle.revision }, 'agreement', Buffer.from(slot.bytes), approval);
    return state;
  };
}

test('the key signs the Agreement for the reserved slot, the approved hash and a price up to the ceiling only', options, async t => {
  const state = await agreementState(t), { limits, binding } = state().talk;
  const { range } = classifyPurchase(binding.authority.verifiedListing), other = 'f'.repeat(64);
  const above = amount => { const n = String(os(amount) + 1n).padStart(10, '0'); return n.slice(0, -9) + '.' + n.slice(-9); };
  for (const amount of [undefined, limits.topPrice]) {
    const s = state(amount);
    assert.equal((await s.run()).ok, true, amount);
    assert.deepEqual(s.used.map(bytes => Buffer.from(bytes).toString()), [s.slot.bytes]);
  }
  const refused = { ok: false, code: 'denied' };
  const higher = state(above(limits.topPrice));
  assert.deepEqual(await higher.run(), refused, 'a higher price');
  // Above the Listing's own upper end the SDK builds no Agreement at all.
  assert.throws(() => state(above(range.upper)));
  const listed = state();
  listed.talk.limits.topPrice = '1000000';
  for (const price of [listed.lifecycle.session.agreed, listed.lifecycle.session.standingProposal.price]) price.amount = above(range.upper);
  assert.deepEqual(await listed.run(), refused, 'a price above the Listing');
  assert.equal(higher.used.length + listed.used.length, 0);

  const target = s => ({ ...s.slot.approval, agreementHash: other });
  for (const change of [
    s => target(s), s => (s.slot.approval = target(s)), s => { s.talk.agreementApproval = target(s); }, s => { s.talk.plan.agreementHash = other; },
    s => { s.slot.bytes = s.slot.bytes.replace(/[0-9a-f]{64}$/, other); }, s => { s.talk.limits.answerMode = 'ask'; },
    s => { s.lifecycle.agreementSigning = 'unattempted'; }, s => { s.slot.id = ['agreement', 2]; }, s => { s.slot.signature = Array(64).fill(0); },
    s => { s.talk.slots.push({ ...s.slot, bytes: 'other' }); }, s => { s.talk.paused = true; }, s => { s.talk.stop = { reason: 'withdrawn' }; },
    s => { s.talk.terminalCause = 'stopped'; }, s => { s.lifecycle.failure = { class: 'timeout' }; }, s => { s.lifecycle.session.status = 'open'; },
    s => { s.stopped = () => true; }, s => { s.stopped = undefined; },
  ]) {
    const s = state(), approval = change(s);
    assert.deepEqual(await s.run(approval), refused, String(change));
    assert.equal(s.used.length, 0, String(change));
  }
});

test('a signature of another key is refused', async () => {
  const s = await reserved('offer', '8');
  reserved.key = people.seller;
  try { assert.equal((await s.run()).ok, false); } finally { delete reserved.key; }
});

test('over a whole talk every signed price stays inside the limit, with one signature per turn', options, async t => {
  const s = await world();
  t.after(() => s.close());
  assert.equal((await s.host.verifyEntry(jobId, s.entry())).ok, true);
  await s.worker.run();
  assert.ok(await eventually(() => s.seller.turns.length === 1));
  for (const amount of ['11', '10.8']) {
    const count = s.seller.turns.length;
    await s.sellerTurn('counter', { price: { amount, currency: 'DEM' } });
    await s.worker.wait();
    await s.worker.run();
    await eventually(() => s.seller.turns.length > count);
  }
  const top = os(s.talk.limits.topPrice);
  assert.ok(s.seller.turns.length >= 2);
  for (const { type, body } of s.seller.turns) {
    assert.notEqual(type, 'accept');
    if (body.price) assert.ok(os(body.price.amount) <= top);
  }
  const turns = s.facts.talk.slots.filter(slot => slot.id[0] === 'turn');
  assert.equal(new Set(turns.map(slot => slot.id[1])).size, turns.length);
  for (const { bytes } of turns) assert.equal(s.signed.filter(item => item === bytes).length, 1);
  assert.equal(s.facts.talk.purchase, undefined);
  assert.equal(s.facts.lifecycle.agreement, undefined);
});
