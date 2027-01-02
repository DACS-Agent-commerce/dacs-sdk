import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { agentEffectOperation } from '../src/dacs/agent-effect-signer.mjs';
import { createSellerAuthority } from '../src/dacs/negotiation/authority.mjs';
import { signingTarget } from '../src/dacs/negotiation/signing-target.mjs';
import { initial, jobId } from './helpers/negotiation-store.mjs';
import { proposalFor, world } from './helpers/negotiation-authority.mjs';

const hash = body => sha256Hex(canonicalize(body));
const now = initial().lastClock;
const { buyer, seller } = initial().binding;
const channelId = hash('channel');
const messageHash = hash('first');
const socket = { action: 'history', live: true, session: hash('socket'), peerKey: buyer.slice(-64),
  nodeKey: hash('node'), l2psUid: 'dacs-p2-testnet', timestamp: now };

test('the opening commits to the buyer opening and each socket proof names a live action, peer and time', () => {
  const row = initial();
  row.binding.account = seller.slice(-64);
  row.entry = { unsigned: { expiresAt: now } };
  row.openings = { buyer: { role: 'buyer', signature: 'first' } };
  const unsigned = { role: 'seller', openVersion: '1', prior: hash(row.openings.buyer),
    contextHash: hash('context'), lockKey: hash('lock'), fresh: hash('fresh') };
  row.openings.seller = { unsigned };
  const open = () => signingTarget(row, null, 'opening', {}, null, now);
  assert.equal(open().slot.bytes, 'dacs-x-rfq-open:v1:' + hash(unsigned));
  row.openings.buyer.signature = 'second';
  assert.equal(open(), null);
  for (const [value, signs] of [['proof', true], ['', false], [undefined, false]]) {
    row.openings.buyer.signature = { signatureVersion: '1', algorithm: 'ed25519', signer: buyer, value };
    unsigned.prior = hash(row.openings.buyer);
    assert.equal(open() !== null, signs);
  }
  const proof = patch => signingTarget(row, null, 'proof', {}, { ...socket, ...patch }, now);
  for (const action of ['register', 'history']) {
    const subject = action === 'register' ? row.binding.account : socket.peerKey;
    assert.equal(proof({ action }).slot.bytes, ['l2ps-im:v2', action, '0x' + socket.nodeKey, socket.session,
      socket.l2psUid, subject, now].join(':'));
  }
  for (const patch of [{ action: 'hello' }, { live: false }, { session: null }, { timestamp: now + 1 },
    { peerKey: seller.slice(-64) }]) assert.equal(proof(patch), null);
  assert.notEqual(proof({}).id, proof({ session: hash('other') }).id);
});

test('each receipt matches the consumed channel, number and hash', () => {
  const row = initial();
  row.processedMessages = [{ sequence: 3, messageHash }];
  const receipt = patch => signingTarget(row, { role: 'seller', jobId, channelId }, 'receipt',
    { channelId, sequence: 3, messageHash, ...patch }, null, now);
  const target = { channelReceiptVersion: '1', channelId, sequence: 3, messageHash, receiver: seller };
  assert.equal(receipt({}).slot.bytes, 'dacs-channel-receipt:v1:' + hash(target));
  for (const patch of [{ channelId: hash('other') }, { sequence: 4 }, { messageHash: hash('other') }]) {
    assert.equal(receipt(patch), null);
  }
  row.processedMessages = [];
  assert.equal(receipt({}), null);
});

test('the last commercial turn includes the cutoff and a later buyer proposal still qualifies', async t => {
  const { row, life } = await world(t);
  const price = { amount: life.session.pricing.bandCenter.amount, currency: 'DEM' };
  life.session.standingProposal = { sequence: 1, proposer: buyer, price };
  const F = row.B - life.session.timeoutMs - 30_000;
  life.numberGiven = 2;
  life.draft = { canonicalChannelMessageVersion: '1', sender: seller, type: 'accept', sentAt: F,
    sequence: 2, channelId: life.channelId, body: { rfqBodyVersion: '1', acceptedSequence: 1 }, refs: { repliesTo: 1 } };
  const turn = at => signingTarget(row, life, 'turn', { sequence: 2, action: 'accept', price }, null, at);
  assert.equal(turn(F).slot.bytes, 'dacs-canonical-channel-message:v1:' + hash(life.draft));
  assert.equal(turn(F + 1), null);
  life.draft.sentAt = F + 1;
  assert.equal(turn(F), null);
  life.draft.sentAt = F;
  life.session.standingProposal.proposer = seller;
  assert.equal(turn(F), null);
  delete life.session.standingProposal.proposer;
  assert.equal(turn(F), null);
  life.session.standingProposal.proposer = buyer;
  delete life.draft;
  const { draft, agreementHash } = await proposalFor(life, F);
  const proposal = at => signingTarget(row, life, 'agreement', { generatedAt: F, agreementHash }, null, at);
  assert.equal(proposal(F + 1).slot.bytes, 'dacs-payee-bound-agreement:v1:' + hash(draft));
  assert.equal(proposal(F + 2 + life.session.timeoutMs), null);
  life.agreementProposal.arrivedAt = null;
  assert.equal(proposal(F + 1), null);
});

test('the seller reserves exact bytes once, saves the signature and checks authority on replay', async t => {
  const w = await world(t);
  await w.entry();
  const first = w.revision();
  const wrong = Buffer.from(w.bytes);
  wrong[0]++;
  assert.equal((await w.sign(first, wrong)).ok, false);
  assert.equal((await w.sign(first, w.bytes, { entryHash: 'other' })).ok, false);
  assert.equal((await w.sign({ ...first, lifecycle: 0 })).ok, false);
  for (const name of ['effectSigner', 'effectBoundary', 'lifecycle', 'authorize', 'current', 'now']) {
    const gate = createSellerAuthority({ ...w.host, [name]: undefined });
    assert.equal((await gate.maySellerSign(jobId, first, w.kind, w.bytes, w.approved)).code, 'runtime');
  }
  assert.deepEqual(w.events, []);
  const [signed, stale] = await Promise.all([w.sign(first), w.sign(first)]);
  assert.equal(signed.ok, true);
  assert.equal(stale.code, 'changed');
  assert.deepEqual(w.events, ['reserve', 'pass', w.bytes.toString(), 'attach']);
  const { entry } = w.row.signatureSlots;
  assert.equal(entry.signer, seller);
  assert.equal(entry.bytes, w.bytes.toString());
  assert.equal(entry.domain, 'dacs-x-rfq-entry:v1:');
  assert.deepEqual(entry.approval, w.approved);
  assert.deepEqual(entry.target, w.row.entry.unsigned);
  assert.equal(entry.signature, Buffer.from(signed.value).toString('base64url'));
  await w.restart();
  assert.deepEqual(await w.sign(), signed);
  w.live.kill = true;
  assert.equal((await w.sign()).ok, false);
  w.live.kill = false;
  w.approved = { ...w.approved, decisionId: 'other' };
  assert.equal((await w.sign()).ok, false);
  assert.equal(w.events.length, 4);
});

test('each interrupted save and key call resumes only the reserved bytes across two starts', async t => {
  for (const point of ['reserve', 'key', 'attach']) for (const edge of ['before', 'after']) {
    const w = await world(t);
    await w.entry();
    w.cut = edge + ' ' + point;
    assert.equal((await w.sign()).ok, false, w.cut);
    const reserved = w.cut !== 'before reserve';
    const attached = w.cut === 'after attach';
    await w.restart();
    assert.equal(Boolean(w.row.signatureSlots.entry), reserved, w.cut);
    assert.equal(Boolean(w.row.signatureSlots.entry?.signature), attached, w.cut);
    w.cut = null;
    const signed = await w.sign();
    assert.equal(signed.ok, true);
    await w.restart();
    assert.deepEqual(await w.sign(), signed);
    assert.equal(w.events.filter(e => e === 'reserve').length, 1);
    assert.equal(w.events.filter(e => e === 'attach').length, 1);
    assert.equal(w.events.at(-1), 'attach');
    const attempts = w.events.filter(e => e.startsWith('dacs-'));
    const repeat = point === 'key' && edge === 'after' || point === 'attach' && edge === 'before';
    assert.deepEqual(attempts, Array(repeat ? 2 : 1).fill(w.bytes.toString()));
  }
});

function accept(w) {
  const { life } = w;
  w.active = life;
  w.kind = 'turn';
  life.numberGiven = 2;
  const price = { amount: life.session.pricing.bandCenter.amount, currency: 'DEM' };
  life.session.standingProposal = { sequence: 1, proposer: buyer, price };
  w.approved = { action: 'accept', sequence: 2, price };
  life.draft = { canonicalChannelMessageVersion: '1', sender: seller, type: 'accept', sentAt: now,
    sequence: 2, channelId: life.channelId, body: { rfqBodyVersion: '1', acceptedSequence: 1 }, refs: { repliesTo: 1 } };
  w.bytes = Buffer.from('dacs-canonical-channel-message:v1:' + hash(life.draft));
}

test('an old view and a pending accept yield to Stop at the key and before release', async t => {
  const changes = [
    w => { w.live.kill = true; }, w => { w.live.kill = undefined; }, w => { w.live.stop = undefined; },
    w => { w.live.stop = true; }, w => { w.live.shutdown = true; }, w => { w.live.revoked = true; },
    w => { w.live.settingsRevision = 'new'; }, w => { w.active.revision++; }, w => { w.at++; w.until = now; },
    w => { w.listed = false; }, w => { w.live.decision.mutual = null; },
  ];
  for (const stage of ['beforeKey', 'afterKey', 'release']) for (const change of changes) {
    const w = await world(t);
    const old = w.revision();
    accept(w);
    assert.equal((await w.sign(old)).ok, false);
    w.events.length = 0;
    if (stage === 'release') w.afterWrite = label => { if (label === 'attach') change(w); };
    else w[stage] = () => change(w);
    const answer = await w.sign();
    if (answer.ok) w.events.push('send');
    assert.equal(answer.ok, false, stage);
    const expected = ['reserve', 'pass'];
    if (stage !== 'beforeKey') expected.push(w.bytes.toString());
    if (stage === 'release') expected.push('attach');
    assert.deepEqual(w.events, expected, stage);
    assert.equal(w.row.closedAt, undefined);
  }
  const w = await world(t);
  accept(w);
  w.live.stop = true;
  assert.equal((await w.sign()).ok, false);
  assert.deepEqual(w.events, ['admit']);
});

function withdraw(w, sequence) {
  w.kind = 'turn';
  w.active = w.life;
  w.life.numberGiven = sequence;
  w.approved = { action: 'abort', sequence, reason: 'withdrawn' };
  w.life.draft = { canonicalChannelMessageVersion: '1', sender: seller, type: 'abort', sentAt: w.at,
    sequence, channelId: w.life.channelId, body: { rfqBodyVersion: '1', reason: 'withdrawn' } };
  w.bytes = Buffer.from('dacs-canonical-channel-message:v1:' + hash(w.life.draft));
}

// A saved closure as the store keeps it, with its approved and signed Agreement.
function closing(agreementHash) {
  const approval = { generatedAt: now, agreementHash };
  const domain = 'dacs-payee-bound-agreement:v1:';
  return { closedAt: now, agreementApproval: approval, signatureSlots: {
    agreement: { domain, target: approval, approval, bytes: domain + agreementHash, signer: seller, signature: 'proof' } } };
}

// The gate decides on the row it reads. This row is shown to it without a save.
function show(w, patch) { w.row = { ...w.row, ...patch }; }

async function agreement(w) {
  w.active = w.life;
  delete w.life.draft;
  const plan = await proposalFor(w.life, now);
  w.at = now + 1;
  w.kind = 'agreement';
  w.approved = { generatedAt: now, agreementHash: plan.agreementHash };
  w.bytes = Buffer.from(plan.signedBytes);
}

test('one withdrawn abort and the single Agreement reservation exclude each other across restart', async t => {
  const w = await world(t);
  await agreement(w);
  w.cut = 'after reserve';
  assert.equal((await w.sign()).ok, false);
  await w.restart();
  const intent = w.row.signatureSlots.agreement;
  assert.deepEqual(w.row.agreementApproval, w.approved);
  assert.equal(intent.signature, undefined);
  assert.equal(w.row.closedAt, undefined);
  w.cut = null;
  withdraw(w, 103);
  assert.equal((await w.sign()).ok, false);
  await agreement(w);
  const returned = await w.sign();
  assert.equal(returned.ok, true);
  assert.deepEqual(await w.sign(), returned);
  assert.equal(w.row.closedAt, undefined);
  assert.deepEqual(w.events, ['admit', 'reserve', 'pass', intent.bytes, 'attach']);
  const other = await world(t);
  withdraw(other, 103);
  assert.equal((await other.sign()).ok, true);
  await other.restart();
  await agreement(other);
  assert.equal((await other.sign()).ok, false);
  await other.save({ stopped: true });
  other.live.stop = true;
  withdraw(other, 103);
  other.life.draft.sentAt = now;
  other.bytes = Buffer.from('dacs-canonical-channel-message:v1:' + hash(other.life.draft));
  assert.equal((await other.sign()).ok, true);
  withdraw(other, 203);
  assert.equal((await other.sign()).ok, false);
  assert.equal(other.events.filter(e => e === 'pass').length, 1);
});

test('the first commitment request checks Stop on both sides of the purchase pointer', async t => {
  for (const stop of [{ kill: true }, { stop: undefined }, { stop: true }, { shutdown: true }, { liveChain: 'other' }]) {
    const w = await world(t);
    await w.save(closing(hash('closed')));
    w.at = w.row.B + 1_260_000;
    const purchase = { jobId, operationId: jobId, agreementHash: hash('closed') };
    const adopt = during => w.talk.withJob(jobId, async () => {
      if (!w.allowed()) return;
      await during();
      if (!w.allowed()) return;
      await w.save({ purchase });
      if (w.allowed()) w.price = 'adopted';
    });
    const before = { ...w.live };
    await adopt(() => Object.assign(w.live, stop));
    assert.equal(w.row.purchase, undefined);
    assert.equal(w.price, undefined);
    Object.assign(w.live, before);
    w.afterWrite = () => { w.live.purchaseStop = true; };
    await adopt(() => {});
    assert.deepEqual(w.row.purchase, purchase);
    assert.equal(w.price, undefined);
    await w.restart();
    assert.equal(w.allowed(), false);
    w.live.stop = true;
    w.live.purchaseStop = false;
    assert.equal(w.allowed(), true);
    w.live.commitment = true;
    assert.equal(w.allowed(), false);
  }
});

function setProof(w, at = w.at) {
  w.live.socket = { action: 'history', live: true, session: hash('socket-' + at), peerKey: buyer.slice(-64),
    nodeKey: hash('node'), l2psUid: 'dacs-p2-testnet', timestamp: at };
  w.kind = 'proof';
  w.approved = {};
  w.bytes = Buffer.from(['l2ps-im:v2', 'history', '0x' + w.live.socket.nodeKey, w.live.socket.session,
    w.live.socket.l2psUid, w.live.socket.peerKey, at].join(':'));
}

test('storage errors during signing return store and talk signatures use a separate lane', async t => {
  const lanes = [];
  const w = await world(t);
  await w.entry();
  const signPass = w.host.effectBoundary.signPass;
  w.host.effectBoundary.signPass = (op, inner) => { lanes.push(op.lane); return signPass(op, inner); };
  w.gate = createSellerAuthority(w.host);
  assert.equal((await w.sign()).ok, true);
  assert.deepEqual(lanes, ['talk-' + jobId]);
  assert.equal(agentEffectOperation({ jobId, operationId: 'op', pinVersion: 'one' }).lane, 'job-' + jobId);
  for (const fault of ['load', 'lifecycle', 'cas', 'reload']) {
    const f = await world(t);
    await f.entry();
    if (fault === 'load') f.talk.load = async () => { throw new Error('EIO'); };
    if (fault === 'lifecycle') f.host.lifecycle.load = async () => { throw new Error('EIO'); };
    if (fault === 'cas') f.talk.compareAndSwap = async () => { throw new Error('EIO'); };
    if (fault === 'reload') {
      const orig = f.talk.load;
      let calls = 0;
      f.talk.load = async (...args) => { if (++calls >= 2) throw new Error('EIO'); return orig(...args); };
    }
    f.gate = createSellerAuthority(f.host);
    const result = await f.sign();
    assert.equal(result.ok, false, fault);
    assert.equal(result.code, 'store', fault);
  }
  const badPin = await world(t);
  await badPin.entry();
  badPin.gate = createSellerAuthority({ ...badPin.host, pinVersion: 'other' });
  assert.equal((await badPin.sign()).code, 'denied');
});

test('terminal ends bar unrelated abort turns while allowing matching ends and socket proofs', async t => {
  for (const cause of ['max-turns', 'timeout', 'late', 'aborted', 'rejected', 'denied']) {
    const w = await world(t);
    await w.save({ terminalCause: cause });
    withdraw(w, 105);
    assert.equal(signingTarget(w.row, w.life, 'turn', w.approved, null, w.at), null, cause);
    assert.equal((await w.sign()).code, 'denied', cause);
  }
  const stopped = await world(t);
  await stopped.save({ terminalCause: 'stopped', stopped: true });
  stopped.live.stop = true;
  withdraw(stopped, 105);
  assert.equal((await stopped.sign()).ok, true);
  setProof(stopped);
  assert.equal((await stopped.sign()).ok, true);

  const failed = await world(t);
  await failed.save({ terminalCause: 'channel-failure' });
  failed.active = failed.life;
  failed.life.numberGiven = 106;
  failed.kind = 'turn';
  failed.approved = { action: 'abort', sequence: 106, reason: 'channel-failure' };
  failed.life.draft = { canonicalChannelMessageVersion: '1', sender: seller, type: 'abort', sentAt: failed.at,
    sequence: 106, channelId: failed.life.channelId, body: { rfqBodyVersion: '1', reason: 'channel-failure' } };
  failed.bytes = Buffer.from('dacs-canonical-channel-message:v1:' + hash(failed.life.draft));
  assert.equal((await failed.sign()).ok, true);
  setProof(failed);
  assert.equal((await failed.sign()).ok, true);

  const invalid = await world(t);
  await invalid.save({ terminalCause: 'aborted' });
  invalid.active = invalid.life;
  invalid.life.failure = { code: 'invalid' };
  invalid.life.numberGiven = 107;
  invalid.kind = 'turn';
  invalid.approved = { action: 'abort', sequence: 107, reason: 'invalid-message' };
  invalid.life.draft = { canonicalChannelMessageVersion: '1', sender: seller, type: 'abort', sentAt: invalid.at,
    sequence: 107, channelId: invalid.life.channelId, body: { rfqBodyVersion: '1', reason: 'invalid-message' } };
  invalid.bytes = Buffer.from('dacs-canonical-channel-message:v1:' + hash(invalid.life.draft));
  const deadline = invalid.life.session.awaitingSince + invalid.life.session.timeoutMs;
  invalid.cut = 'after reserve';
  assert.equal((await invalid.sign()).ok, false);
  await invalid.restart();
  assert.equal(invalid.row.preStopDeadline, deadline);
  assert.equal(invalid.row.signatureSlots['turn:107'].signature, undefined);
  invalid.cut = null;
  assert.equal((await invalid.sign()).ok, true);
  assert.equal(invalid.row.preStopDeadline, deadline);
  invalid.at = deadline + 1;
  assert.equal(invalid.gate.terminalAllowed(jobId, 'turn'), false);
  assert.equal((await invalid.sign()).ok, false);
});

test('non-abort turns are blocked after Agreement reservation and sentAt is bounded by now and F', async t => {
  const w = await world(t);
  await agreement(w);
  w.cut = 'after reserve';
  assert.equal((await w.sign()).ok, false);
  w.cut = null;
  await w.restart();
  const price = { amount: w.life.session.pricing.bandCenter.amount, currency: 'DEM' };
  w.life.session.standingProposal = { sequence: 1, proposer: buyer, price };
  w.life.numberGiven = 2;
  for (const [type, body, approved] of [
    ['reject', { rfqBodyVersion: '1', reason: 'price' }, { action: 'reject', sequence: 2, reason: 'price' }],
    ['counter', { rfqBodyVersion: '1', price }, { action: 'counter', sequence: 2, price }],
    ['accept', { rfqBodyVersion: '1', acceptedSequence: 1 }, { action: 'accept', sequence: 2, price }],
  ]) {
    w.life.draft = { canonicalChannelMessageVersion: '1', sender: seller, type, sentAt: w.at,
      sequence: 2, channelId: w.life.channelId, body, refs: { repliesTo: 1 } };
    assert.equal(signingTarget(w.row, w.life, 'turn', approved, null, w.at), null, type);
  }

  const open = await world(t);
  const F = open.row.B - open.life.session.timeoutMs - 30_000;
  open.life.numberGiven = 2;
  open.life.session.turnCount = 1;
  open.life.session.standingProposal = { sequence: 1, proposer: buyer, price };
  open.life.draft = { canonicalChannelMessageVersion: '1', sender: seller, type: 'offer', sentAt: open.at,
    sequence: 2, channelId: open.life.channelId, body: { rfqBodyVersion: '1', price } };
  assert.equal(signingTarget(open.row, open.life, 'turn', { action: 'offer', sequence: 2, price }, null, open.at), null);
  open.life.draft = { canonicalChannelMessageVersion: '1', sender: seller, type: 'counter', sentAt: open.at + 1,
    sequence: 2, channelId: open.life.channelId, body: { rfqBodyVersion: '1', price }, refs: { repliesTo: 1 } };
  assert.equal(signingTarget(open.row, open.life, 'turn', { action: 'counter', sequence: 2, price }, null, open.at), null);
  open.life.draft.sentAt = F;
  assert.ok(signingTarget(open.row, open.life, 'turn', { action: 'counter', sequence: 2, price }, null, F));
  assert.equal(signingTarget(open.row, open.life, 'turn', { action: 'counter', sequence: 2, price: { amount: '1', currency: 'DEM' } }, null, F), null);
  open.life.numberGiven = 3;
  assert.equal(signingTarget(open.row, open.life, 'turn', { action: 'counter', sequence: 2, price }, null, F), null);
  open.life.numberGiven = 2;
  open.life.failure = { code: 'invalid' };
  assert.equal(signingTarget(open.row, open.life, 'turn', { action: 'counter', sequence: 2, price }, null, F), null);
  delete open.life.failure;
  open.row.signatureSlots['turn:9'] = { target: { type: 'abort' } };
  assert.equal(signingTarget(open.row, open.life, 'turn', { action: 'counter', sequence: 2, price }, null, F), null);
});

test('socket proofs remain allowed after closedAt through B while other kinds refuse', async t => {
  const w = await world(t);
  await w.entry();
  await w.save(closing(hash('closed')));
  assert.equal((await w.sign()).code, 'denied');
  setProof(w);
  assert.equal((await w.sign()).ok, true);
  w.at = w.row.B;
  setProof(w, w.at);
  assert.equal((await w.sign()).ok, true);
  w.at = w.row.B + 1;
  setProof(w, w.at);
  assert.equal((await w.sign()).code, 'denied');
  w.at = now;
  await w.save({ purchase: { jobId, operationId: jobId, agreementHash: hash('closed') } });
  setProof(w);
  assert.equal((await w.sign()).code, 'denied');
});

test('entry, opening and agreement checks enforce bounds and reject malformed inputs', async t => {
  const { row, life } = await world(t);
  row.openings = { buyer: {} };
  row.entry = { unsigned: { expiresAt: row.B } };
  row.openings.seller = { unsigned: { role: 'seller', openVersion: '1', prior: hash(row.openings.buyer),
    contextHash: hash('context'), lockKey: hash('lock'), fresh: hash('fresh') } };
  assert.equal(signingTarget(row, null, 'opening', {}, null, now), null);
  row.openings.buyer = { role: 'buyer', signature: 'sig' };
  row.openings.seller.unsigned.prior = hash(row.openings.buyer);
  row.entry.unsigned.expiresAt = row.B + 1;
  assert.equal(signingTarget(row, null, 'opening', {}, null, now), null);
  assert.equal(signingTarget(row, life, 'agreement', {}, null, now), null);

  const gen = now;
  const plan = await proposalFor(life, gen);
  const okAt = gen + 1;
  const check = at => signingTarget(row, life, 'agreement', { generatedAt: gen, agreementHash: plan.agreementHash }, null, at);
  assert.ok(check(okAt));
  assert.equal(check(gen + 1 + life.session.timeoutMs + 1), null);
  life.agreementProposal.arrivedAt = gen + 600_000;
  assert.ok(check(life.agreementProposal.arrivedAt));
  life.agreementProposal.arrivedAt = gen + 600_001;
  assert.equal(check(life.agreementProposal.arrivedAt), null);
  life.agreementProposal.arrivedAt = gen + 1;
  row.binding.session.expiresAt = plan.draft.terms.deadline;
  assert.equal(check(okAt), null);
  row.binding.session.expiresAt = row.B + 1_800_000;
  const savedPayout = life.authority.payoutBindings;
  life.authority.payoutBindings = [{ railId: 'dem', phaseIndex: 2, payeeAddress: '0x00' }];
  assert.equal(check(okAt), null);
  life.authority.payoutBindings = savedPayout;
  const savedRail = life.authority.selectedRail;
  life.authority.selectedRail = { railId: 'other' };
  assert.equal(check(okAt), null);
  life.authority.selectedRail = savedRail;
  const savedContribution = life.agreementProposal.packet.buyerContribution;
  life.agreementProposal.packet.buyerContribution = { ...savedContribution, party: seller };
  assert.equal(check(okAt), null);
  life.agreementProposal.packet.buyerContribution = savedContribution;
});

test('terminalAllowed admits only saved aborts, receipts and proofs after a stop or end within signing limits', async t => {
  const w = await world(t);
  for (const kind of ['turn', 'receipt', 'proof', 'agreement', 'complete', 'commitment', 'entry', 'opening', 'offer', 'counter', 'accept', 'reject', 'other', undefined, null]) {
    assert.equal(w.gate.terminalAllowed(jobId, kind), false, String(kind));
  }
  assert.equal(w.allowed(), true);

  accept(w);
  assert.equal((await w.sign()).ok, true);
  await w.save({ stopped: true });
  w.live.stop = true;
  assert.equal(w.allowed(), false);
  for (const kind of ['entry', 'opening', 'agreement', 'complete', 'commitment', 'offer', 'counter', 'accept', 'reject', 'other', undefined, null]) {
    assert.equal(w.gate.terminalAllowed(jobId, kind), false, String(kind));
  }
  assert.equal(w.gate.terminalAllowed(jobId, 'receipt'), true);
  assert.equal(w.gate.terminalAllowed(jobId, 'proof'), true);
  assert.equal(w.gate.terminalAllowed(jobId, 'turn'), false);
  assert.equal(w.gate.terminalAllowed(jobId, 'turn', { type: 'abort' }), false);

  const priorTurn = w.row.signatureSlots['turn:2'];
  assert.ok(priorTurn);
  withdraw(w, 105);
  assert.equal((await w.sign()).ok, true);
  assert.equal(w.allowed(), false);
  assert.equal(w.gate.terminalAllowed(jobId, 'turn'), true);
  const savedSlots = structuredClone(w.row.signatureSlots);

  const unsignedAbort = structuredClone(savedSlots);
  delete unsignedAbort['turn:105'].signature;
  show(w, { signatureSlots: unsignedAbort });
  assert.equal(w.gate.terminalAllowed(jobId, 'turn'), false);

  const tamperedBytes = structuredClone(savedSlots);
  tamperedBytes['turn:105'].bytes = tamperedBytes['turn:105'].bytes + 'x';
  show(w, { signatureSlots: tamperedBytes });
  assert.equal(w.gate.terminalAllowed(jobId, 'turn'), false);

  const wrongSigner = structuredClone(savedSlots);
  wrongSigner['turn:105'].signer = buyer;
  show(w, { signatureSlots: wrongSigner });
  assert.equal(w.gate.terminalAllowed(jobId, 'turn'), false);

  const twoAborts = structuredClone(savedSlots);
  twoAborts['turn:205'] = structuredClone(savedSlots['turn:105']);
  twoAborts['turn:205'].target.sequence = 205;
  show(w, { signatureSlots: twoAborts });
  assert.equal(w.gate.terminalAllowed(jobId, 'turn'), false);

  show(w, { signatureSlots: savedSlots, agreementApproval: { generatedAt: now, agreementHash: hash('ag') } });
  assert.equal(w.gate.terminalAllowed(jobId, 'turn'), false);
  show(w, { agreementApproval: undefined });
  assert.equal(w.gate.terminalAllowed(jobId, 'turn'), true);

  w.live.kill = true;
  assert.equal(w.gate.terminalAllowed(jobId, 'turn'), false);
  assert.equal(w.gate.terminalAllowed(jobId, 'receipt'), false);
  assert.equal(w.gate.terminalAllowed(jobId, 'proof'), false);
  w.live.kill = false;
  w.live.stop = undefined;
  assert.equal(w.gate.terminalAllowed(jobId, 'turn'), false);
  w.live.stop = true;

  show(w, { closedAt: now });
  assert.equal(w.gate.terminalAllowed(jobId, 'turn'), false);
  assert.equal(w.gate.terminalAllowed(jobId, 'receipt'), false);
  assert.equal(w.gate.terminalAllowed(jobId, 'proof'), true);
  w.at = w.row.B;
  assert.equal(w.gate.terminalAllowed(jobId, 'proof'), true);
  w.at = w.row.B + 1;
  assert.equal(w.gate.terminalAllowed(jobId, 'proof'), false);
  w.at = now;
  show(w, { purchase: { jobId, operationId: jobId, agreementHash: hash('closed') } });
  assert.equal(w.gate.terminalAllowed(jobId, 'proof'), false);

  const failed = await world(t);
  await failed.save({ terminalCause: 'channel-failure' });
  failed.active = failed.life;
  failed.life.numberGiven = 106;
  failed.kind = 'turn';
  failed.approved = { action: 'abort', sequence: 106, reason: 'channel-failure' };
  failed.life.draft = { canonicalChannelMessageVersion: '1', sender: seller, type: 'abort', sentAt: failed.at,
    sequence: 106, channelId: failed.life.channelId, body: { rfqBodyVersion: '1', reason: 'channel-failure' } };
  failed.bytes = Buffer.from('dacs-canonical-channel-message:v1:' + hash(failed.life.draft));
  assert.equal((await failed.sign()).ok, true);
  assert.equal(failed.allowed(), false);
  assert.equal(failed.gate.terminalAllowed(jobId, 'turn'), true);
  failed.live.stop = true;
  assert.equal(failed.gate.terminalAllowed(jobId, 'turn'), false);
  assert.equal(failed.gate.terminalAllowed(jobId, 'receipt'), false);
  assert.equal(failed.gate.terminalAllowed(jobId, 'proof'), false);
  failed.live.stop = false;

  const wrongReason = structuredClone(failed.row.signatureSlots);
  show(failed, { terminalCause: 'aborted' });
  assert.equal(failed.gate.terminalAllowed(jobId, 'turn'), false);
  show(failed, { terminalCause: 'stopped', stopped: false });
  assert.equal(failed.gate.terminalAllowed(jobId, 'turn'), false);
  for (const cause of ['max-turns', 'timeout', 'late', 'rejected', 'denied']) {
    show(failed, { terminalCause: cause, stopped: false, signatureSlots: wrongReason });
    assert.equal(failed.gate.terminalAllowed(jobId, 'turn'), false, cause);
  }

  const inconsistentStop = await world(t);
  withdraw(inconsistentStop, 108);
  assert.equal((await inconsistentStop.sign()).ok, true);
  await inconsistentStop.save({ terminalCause: 'stopped', stopped: false });
  assert.equal(inconsistentStop.gate.terminalAllowed(jobId, 'turn'), false);

  const invalid = await world(t);
  await invalid.save({ terminalCause: 'aborted' });
  invalid.active = invalid.life;
  invalid.life.failure = { code: 'invalid' };
  invalid.life.numberGiven = 107;
  invalid.kind = 'turn';
  invalid.approved = { action: 'abort', sequence: 107, reason: 'invalid-message' };
  invalid.life.draft = { canonicalChannelMessageVersion: '1', sender: seller, type: 'abort', sentAt: invalid.at,
    sequence: 107, channelId: invalid.life.channelId, body: { rfqBodyVersion: '1', reason: 'invalid-message' } };
  invalid.bytes = Buffer.from('dacs-canonical-channel-message:v1:' + hash(invalid.life.draft));
  assert.equal((await invalid.sign()).ok, true);
  assert.equal(invalid.gate.terminalAllowed(jobId, 'turn'), true);
  await invalid.save({ stopped: true });
  assert.equal(invalid.gate.terminalAllowed(jobId, 'turn'), false);

  const throwing = createSellerAuthority({ ...invalid.host, read: () => { throw new Error('boom'); } });
  assert.equal(throwing.terminalAllowed(jobId, 'turn'), false);
});
