import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, contentHash } from '@kynesyslabs/dacs/canonical';
import {
  createFixedPriceAgreementSigningPlan, deriveRfqAgreement, durableRfqLifecycleBindingHash, openRfqSession,
} from '@kynesyslabs/dacs/negotiate';
import { talkWindow } from '../src/dacs/negotiation-clock.mjs';
import { createBuyerDriver } from '../src/dacs/negotiation-driver.mjs';
import { view } from '../src/dacs/negotiation-view.mjs';
import { accepted } from './helpers/negotiation-agreement.mjs';
import { addressForClaim } from '../src/dacs/read-only-address.mjs';
import { buyerTalkService, cancelStopped } from '../src/dacs/rfq-adoption.mjs';
import { current, hash, jobId } from './helpers/negotiation-gate.mjs';
import { buyer, now, seller } from './helpers/negotiation-limits.mjs';
import { machine, offered } from './helpers/negotiation-peer.mjs';
import { bytes, sign, withdrawal } from './helpers/negotiation-wire.mjs';

const signatures = s => s.events.filter(event => event === 'sign agreement').length;
const marked = s => s.facts.talk.closedAt;
const final = s => s.facts.lifecycle.agreement?.finalized;
const last = s => s.facts.lifecycle.outbox.at(-1);
const nonComplete = n => ({ directVersion: '1', kind: 'propose', agreement: { n } });
const completes = s => s.facts.talk.incoming.filter(row => row.kind === 'complete');
// Whatever isn't clearly a complete is answered with an error and leaves the whole saved state as it was.
async function refused(s, frame = nonComplete(1)) {
  const saved = structuredClone(s.facts);
  assert.equal(await s.worker.stage(s.input('complete', frame)), 'error');
  assert.deepEqual(s.facts, saved);
}
async function closes(s) {
  assert.equal(await s.complete(), 'saved');
  await s.worker.status();
  assert.equal(marked(s), s.time);
  assert.equal(s.facts.talk.terminalCause, undefined);
  assert.equal(last(s).state, 'acknowledged');
}
const unpaid = s => {
  assert.equal(marked(s), undefined);
  assert.equal(s.facts.talk.purchase, undefined);
  assert.equal(view(s.facts).agreedPrice, undefined);
  assert.equal(s.facts.payment, undefined);
};

test('Strict end waits at preparation and plans once the clock passes it', async () => {
  const s = await accepted('rules', 3600);
  assert.equal((await s.worker.run()).sentence, 'Waiting to prepare the Agreement.');
  assert.equal(s.facts.talk.plan, undefined);
  assert.equal(signatures(s), 0);
  s.time++;
  await s.worker.run();
  assert.equal(s.facts.talk.plan.generatedAt, now + 1);
  assert.equal(signatures(s), 1);
  assert.equal(s.sent.length, 1);
});

test('One draft requires approval of the saved hash at the current revisions', async () => {
  const s = await accepted('ask');
  await s.worker.run();
  const { plan } = s.facts.talk;
  assert.equal(plan.approvalUntil, now + 300000);
  assert.equal(plan.draft.terms.price.amount, '8');
  assert.equal(signatures(s), 0);
  for (const request of [{ revision: current(s), approveAgreement: hash('other') },
    { revision: { ...current(s), talk: 0 }, approveAgreement: plan.agreementHash }]) {
    assert.equal((await s.worker.approveAgreement(request.revision, request.approveAgreement)).ok, false);
    assert.equal(signatures(s), 0);
  }
  const late = await accepted('ask');
  await late.worker.run();
  late.time += 300001;
  assert.equal((await late.worker.approveAgreement(current(late), late.facts.talk.plan.agreementHash)).ok, false);
  await late.worker.status();
  assert.equal(late.facts.talk.terminalCause, 'late');
  assert.equal(signatures(late), 0);
  s.time += 300000;
  await s.approve();
  assert.equal(signatures(s), 1);
  assert.equal(s.facts.talk.plan.approvedAgreementHash, plan.agreementHash);
  assert.equal(view(s.facts).state, 'signed');
  await s.resume();
  await s.worker.run();
  assert.equal(s.sent.length, 1);
  assert.equal((await s.go()).ok, true);
  await s.worker.run();
  assert.equal(s.sent.length, 2);
  assert.deepEqual(s.sent[1], s.sent[0]);
  assert.equal(signatures(s), 1);
  assert.equal(s.events.filter(event => event === 'plan').length, 1);
  unpaid(s);
});

test('One draft keeps a mismatching complete in the talk and holds a later match', async () => {
  for (const change of [
    draft => draft.generatedAt++,
    draft => { draft.terms.price.amount = '9'; },
    draft => { draft.signatures[0].value = 'other'; },
    draft => { draft.signatures[1].value = 'other'; },
  ]) {
    const s = await accepted();
    await s.worker.run();
    const previous = structuredClone(s.facts.lifecycle);
    await refused(s);
    await s.complete(change);
    await s.worker.status();
    assert.equal(s.facts.talk.terminalCause, 'agreement');
    assert.equal(await s.complete(), 'deferred');
    await s.resume();
    assert.equal(completes(s).length, 1);
    assert.deepEqual(s.facts.lifecycle, previous);
    const status = view({ ...s.facts, unpaidClosed: true });
    assert.equal(status.state, 'held');
    assert.equal(status.sentence, 'Check the saved job.');
    unpaid(s);
  }
  const proper = await accepted();
  await proper.worker.run();
  await refused(proper);
  await closes(proper);
});

test('Silence reads the clock after durable final at the queue limit and one millisecond later', async () => {
  for (const delta of [-1, 0, 1]) {
    const s = await accepted();
    s.time += 280000;
    await s.worker.run();
    assert.equal(last(s).queuedAt, now + 280000);
    s.time = now + 580000;
    await s.complete();
    s.afterFinal = () => { s.time = now + 610000 + delta; };
    await s.worker.status();
    assert.ok(final(s));
    if (delta > 0) {
      assert.equal(s.facts.talk.terminalCause, 'timeout');
      unpaid(s);
    } else {
      assert.equal(marked(s), s.time);
      assert.equal(last(s).state, 'acknowledged');
      assert.equal(view(s.facts).state, 'complete');
    }
  }
});

test('Two saves reverify a durable final on restart and use only the fresh reading', async () => {
  for (const delay of [100, 330000, 330001]) {
    const s = await accepted();
    await s.worker.run();
    await s.complete();
    s.crash = 'after final';
    await assert.rejects(s.worker.status(), /after final/);
    const saved = structuredClone(s.facts.lifecycle);
    assert.ok(final(s));
    unpaid(s);
    if (delay === 100) {
      s.verdict = 'invalid';
      await s.resume();
      unpaid(s);
      assert.deepEqual(s.facts.lifecycle, saved);
    }
    const checks = [];
    s.host.verifyPrimary = (party, data, value) => { checks.push(value); return 'valid'; };
    s.time += delay;
    await s.resume();
    if (delay === 330001) {
      assert.equal(s.facts.talk.terminalCause, 'timeout');
      assert.deepEqual(s.facts.lifecycle, saved);
      unpaid(s);
    } else {
      assert.deepEqual(checks, saved.agreement.finalized.signatures.map(item => item.value));
      assert.equal(marked(s), s.time);
      assert.equal(last(s).state, 'acknowledged');
      s.time++;
      await s.resume();
      assert.equal(marked(s), s.time - 1);
    }
    assert.equal(s.sent.length, 1);
  }
});

test('Go on restores one target across every plan, approval, signature, proposal and send interruption', async () => {
  for (const point of ['plan', 'approval', 'slot', 'key', 'signature', 'proposal', 'send']) {
    for (const side of ['before', 'after']) {
      const s = await accepted('ask');
      s.crash = side + ' ' + point;
      await assert.rejects(async () => {
        await s.worker.run();
        await s.approve();
      }, /interrupted|signature unavailable/);
      const prior = structuredClone(s.facts.talk.plan);
      const sent = s.sent.length;
      const calls = signatures(s);
      await s.resume();
      await s.worker.run();
      assert.equal(s.facts.talk.paused, true);
      assert.equal(s.sent.length, sent);
      assert.equal(signatures(s), calls);
      assert.equal((await s.go()).ok, true);
      await s.worker.run();
      if (!s.facts.talk.plan.approvedAgreementHash) await s.approve();
      assert.equal(s.sent.length, sent + 1);
      assert.deepEqual(s.sent.at(-1), s.sent[0]);
      const { slots, plan, agreementApproval } = s.facts.talk;
      assert.equal(slots.length, 1);
      assert.deepEqual(slots[0].approval, agreementApproval);
      assert.equal(last(s).packet.plan.agreementHash, prior?.agreementHash ?? plan.agreementHash);
      assert.equal(last(s).packet.plan.draft.generatedAt, now);
      assert.equal(signatures(s), ['after key', 'before signature'].includes(side + ' ' + point) ? 2 : 1);
      unpaid(s);
    }
  }
});

test('Two saves recover final with its acknowledgement and the closing mark independently', async () => {
  for (const point of ['final', 'mark']) {
    for (const side of ['before', 'after']) {
      const s = await accepted();
      await s.worker.run();
      await s.complete();
      s.crash = side + ' ' + point;
      await assert.rejects(s.worker.status(), /interrupted/);
      const prior = marked(s);
      assert.equal(prior != null, point === 'mark' && side === 'after');
      s.time++;
      await s.resume();
      if (!final(s)) {
        assert.equal((await s.go()).ok, true);
        await s.worker.status();
      }
      assert.equal(marked(s), prior ?? s.time);
      assert.equal(last(s).state, 'acknowledged');
      assert.equal(s.sent.length, 1);
      assert.equal(signatures(s), 1);
    }
  }
});

test('Stop between our signature and closedAt stays unpaid on restart and releases no purchase step', async () => {
  for (const point of ['signature', 'proposal', 'final', 'mark']) {
    const s = await accepted();
    s.crash = 'after ' + point;
    await assert.rejects(async () => {
      await s.worker.run();
      await s.complete();
      await s.worker.status();
    }, /interrupted|signature unavailable/);
    const saved = structuredClone(s.facts.lifecycle);
    const sent = s.sent.length;
    assert.equal((await s.worker.stop()).ok, true);
    await s.resume();
    assert.equal((await s.go()).ok, false);
    await s.worker.run();
    assert.equal(s.facts.talk.terminalCause, 'stopped');
    assert.equal(s.facts.talk.purchase, undefined);
    assert.deepEqual(s.facts.lifecycle, saved);
    assert.equal(signatures(s), 1);
    assert.equal(s.sent.length, sent);
    if (point !== 'mark') unpaid(s);
    else assert.equal(marked(s), now);
  }
});

test('Two saves apply peer stops and contradictions before the mark and preserve a marked deal', async () => {
  for (const point of ['slot', 'signature', 'proposal', 'final', 'mark']) {
    for (const kind of ['collision', 'order', 'receipt', 'abort', 'malformed']) {
      const s = await accepted();
      s.crash = 'after ' + point;
      await assert.rejects(async () => {
        await s.worker.run();
        await s.complete();
        await s.worker.status();
      }, /interrupted|signature unavailable/);
      const prior = structuredClone(s.facts.lifecycle);
      const peer = ['abort', 'malformed'].includes(kind);
      const item = peer ? s.turn(6, 'abort', null, kind === 'abort' ? withdrawal : {})
        : kind === 'receipt' ? s.receipt(1, hash('other')) : s.turn(kind === 'order' ? 3 : 5);
      assert.equal(await s.worker.stage(item), 'saved');
      const sent = s.sent.length;
      await s.resume();
      await s.worker.run();
      assert.equal(s.sent.length, sent);
      const { talk, lifecycle } = s.facts;
      assert.equal(talk.purchase, undefined);
      if (point !== 'mark') unpaid(s);
      if (point === 'proposal') {
        const { failure } = lifecycle;
        assert.equal(failure.class, 'aborted');
        assert.equal(failure.reason, peer ? kind === 'abort' ? 'withdrawn' : 'unspecified' : 'channel-failure');
        const id = talk.incoming.at(-1).packetId;
        assert.equal(failure.packetId, peer ? id : undefined);
        assert.deepEqual(lifecycle.inboxPacketIds, [...prior.inboxPacketIds, ...(peer ? [id] : [])]);
        assert.deepEqual(lifecycle.agreement, prior.agreement);
      } else if (point === 'mark') {
        assert.equal(marked(s), now);
        assert.equal(talk.terminalCause, undefined);
        assert.deepEqual(final(s), prior.agreement.finalized);
      } else {
        assert.equal(talk.terminalCause, peer ? 'aborted' : 'channel-failure');
        assert.deepEqual(lifecycle, prior);
      }
    }
  }
});

test('Stop saves a paused withdrawal and keeps a local ending through an interrupted write', async () => {
  const paused = await accepted('ask');
  await paused.worker.run();
  await paused.resume();
  await paused.worker.stop();
  await paused.resume();
  await paused.worker.run();
  assert.equal(paused.facts.talk.stop.reason, 'withdrawn');
  assert.equal(paused.facts.talk.stop.authorized, false);
  assert.equal(paused.sent.length, 0);
  assert.equal(signatures(paused), 0);
  for (const side of ['before', 'after']) {
    const s = await accepted();
    await s.worker.run();
    s.crash = side + ' end';
    await assert.rejects(s.worker.stop(), /interrupted/);
    await s.resume();
    await s.worker.stop();
    assert.equal(s.facts.talk.terminalCause, 'stopped');
    unpaid(s);
  }
});

test('One draft requires live authority at planning and on return from the signer', async () => {
  const absent = await accepted();
  delete absent.host.directAgreement;
  await absent.worker.run();
  assert.equal(absent.facts.talk.plan, undefined);
  assert.ok(!absent.events.includes('relay'));
  assert.equal(signatures(absent), 0);
  const changed = await accepted();
  changed.onPlan = () => { changed.live.listingVerified = false; };
  await changed.worker.run();
  assert.equal(changed.facts.talk.plan, undefined);
  const s = await accepted();
  const sign = s.host.mayBuyerSign;
  let started;
  const waiting = new Promise(resolve => { started = resolve; });
  let release;
  const lock = s.host.withJobLock;
  s.host.withJobLock = async (...args) => {
    const value = await lock(...args);
    if (release) started();
    return value;
  };
  s.host.mayBuyerSign = (...args) => new Promise(resolve => {
    release = () => resolve(sign(...args));
  });
  const result = s.worker.run();
  await waiting;
  await s.worker.stop();
  release();
  await assert.rejects(result, /signature unavailable/);
  await s.resume();
  assert.equal(s.facts.talk.terminalCause, 'stopped');
  assert.equal(s.facts.lifecycle.agreement, undefined);
  assert.equal(s.sent.length, 0);
  unpaid(s);
});

async function withSchemaUrl(s, schemaUrl) {
  const { talk, lifecycle: life } = s.facts;
  const { authority } = life;
  const { verifiedListing } = authority;
  verifiedListing.listing.offering.deliverable = { kind: 'storage-program', accessModel: 'public', schemaUrl };
  verifiedListing.pin.contentHash = contentHash(verifiedListing.listing);
  const opened = await openRfqSession({
    jobId, buyerNonce: life.buyerNonce, sellerNonce: life.sellerNonce, startedAt: now,
    verifiedListing, buyer: authority.buyer, seller: authority.seller,
  }, () => 'pass');
  assert.equal(opened.decision, 'pass', opened.reason);
  const nextSession = structuredClone(opened.state);
  life.session = nextSession;
  life.channelId = nextSession.channelId;
  life.bindingHash = durableRfqLifecycleBindingHash('buyer', life.session, authority);
  life.transcript = [];
  life.outbox = [];
  talk.channelId = life.channelId;
  talk.binding.authority = structuredClone(authority);
  talk.limits.listing = structuredClone(verifiedListing.pin);
  s.live.binding = structuredClone(talk.binding);
  s.live.limits = structuredClone(talk.limits);
  const offer = s.turn(1, 'offer', null, { rfqBodyVersion: '1', price: { amount: '8', currency: 'DEM' } }, buyer);
  const offerMsg = JSON.parse(Buffer.from(offer.bytes).toString('utf8'));
  const unsigned = { ...offerMsg, channelId: life.channelId };
  delete unsigned.signature;
  const message = Buffer.from(bytes({ ...unsigned, signature: sign(buyer) })).toString('base64url');
  const entry = {
    packet: { packetVersion: '1', jobId, channelId: life.channelId, sender: buyer, recipient: seller, kind: 'turn', message, packetId: hash('offer-' + schemaUrl.length) },
    state: 'pending', attempts: 1, queuedAt: now, updatedAt: now,
  };
  life.transcript = [{ sequence: 1, messageHash: hash(unsigned), message }];
  life.outbox = [{ ...entry, state: 'acknowledged' }];
  life.session.turnCount = 1;
  life.session.lastSequence = 1;
  life.session.lastMessageHash = hash(unsigned);
  life.session.expectedSender = seller;
  life.session.standingProposal = { rfqProposalVersion: '1', price: { amount: '8', currency: 'DEM' }, proposer: buyer, sequence: 1 };
  const accept = { canonicalChannelMessageVersion: '1', channelId: life.channelId, sender: seller, sequence: 5, type: 'accept',
    sentAt: now, body: { rfqBodyVersion: '1', acceptedSequence: 1 }, refs: { repliesTo: 1 }, signature: sign(seller) };
  assert.equal(await s.worker.stage({ kind: 'turn', label: hash(accept), bytes: bytes(accept), observedAt: now }), 'saved');
  await s.worker.status();
  assert.equal(s.facts.lifecycle.session.status, 'accepted');
}

function completeSize(talk, life) {
  const { draft } = createFixedPriceAgreementSigningPlan(deriveRfqAgreement({ ...life.authority, session: life.session, generatedAt: now }));
  const signatures = [talk.binding.buyer, talk.binding.seller].map(party => ({ party, algorithm: 'ed25519', value: 'A'.repeat(86) }));
  return new TextEncoder().encode(canonicalize({ directVersion: '1', channelId: talk.channelId, kind: 'complete', agreement: { ...draft, signatures } })).length;
}

test('Preflight rejects a final Agreement over 16380 bytes and allows 16380 exactly', async () => {
  const probe = await accepted();
  await withSchemaUrl(probe, 'https://example.test/a');
  const base = completeSize(probe.facts.talk, probe.facts.lifecycle);
  for (const target of [16380, 16381]) {
    const s = await accepted();
    await withSchemaUrl(s, 'https://example.test/' + 'a'.repeat(1 + target - base));
    assert.equal(completeSize(s.facts.talk, s.facts.lifecycle), target);
    const result = await s.worker.run();
    if (target === 16380) {
      assert.equal(signatures(s), 1);
      assert.equal(s.sent.length, 1);
    } else {
      assert.deepEqual(result, { ok: false, code: 'size' });
      assert.equal(s.facts.talk.plan, undefined);
      assert.equal(signatures(s), 0);
      assert.equal(s.sent.length, 0);
      unpaid(s);
    }
  }
});

test('Late seller abort after buyerWait expiry loses to timeout while timely abort wins', async () => {
  for (const delta of [0, 1]) {
    const s = await accepted();
    await s.worker.run();
    const limit = now;
    last(s).queuedAt = limit - s.facts.talk.timeoutMs - 30_000;
    const item = s.turn(6, 'abort', null, withdrawal);
    item.observedAt = limit + delta;
    s.time = delta > 0 ? limit + 5_000 : limit;
    assert.equal(await s.worker.stage(item), 'saved');
    await s.worker.status();
    if (delta > 0) {
      assert.equal(s.facts.talk.terminalCause, 'timeout');
      assert.equal(s.facts.lifecycle.failure, undefined);
      assert.equal(view(s.facts).state, 'expired');
      assert.equal(view(s.facts).sentence, 'Time ran out.');
      assert.equal(view({ ...s.facts, unpaidClosed: true }).sentence, 'Time ran out. Nothing was bought or paid.');
    } else {
      assert.equal(s.facts.lifecycle.failure.class, 'aborted');
      assert.equal(s.facts.lifecycle.failure.reason, 'withdrawn');
      assert.equal(view(s.facts).state, 'stopped');
      assert.equal(view(s.facts).sentence, 'The talk stopped.');
    }
    unpaid(s);
  }
  const late = await accepted();
  await late.worker.run();
  late.facts.talk.heldPeerAbort = 'stale-abort';
  late.facts.talk.terminalCause = 'late';
  assert.equal(view(late.facts).state, 'expired');
  assert.equal(view(late.facts).sentence, 'Too little time was left to finish the purchase.');
  late.facts.talk.terminalCause = 'agreement';
  assert.equal(view({ ...late.facts, unpaidClosed: true }).state, 'held');
  assert.equal(view({ ...late.facts, unpaidClosed: true }).sentence, 'Check the saved job.');
});

test('Transport rejected on propose is saved as rejected without throwing or retrying', async () => {
  const s = await accepted();
  const baseCreate = s.host.createDurableRfqLifecycleClient;
  let wireCalls = 0;
  s.host.createDurableRfqLifecycleClient = options => {
    const inner = baseCreate(options);
    const wrap = method => async (...args) => {
      const result = await inner[method](...args);
      if (result?.disposition !== 'rejected') return result;
      const { record } = await options.store.load('buyer', jobId);
      const index = record.outbox.findIndex(entry => entry.packet.kind === 'agreement-proposal');
      const packetId = record.outbox[index].packet.packetId;
      const next = structuredClone(record);
      next.outbox[index] = { ...next.outbox[index], state: 'rejected', attempts: next.outbox[index].attempts + 1, updatedAt: s.time, reason: result.reason };
      next.failure = { failureVersion: '1', class: 'transport', packetId, reason: result.reason, recordedAt: s.time };
      next.revision++;
      next.updatedAt = s.time;
      const written = await options.store.compareAndSwap('buyer', jobId, record.revision, next);
      assert.equal(written.status, 'written');
      return { status: 'rejected', reason: result.reason, record: written.record };
    };
    return { ...inner, startAgreement: wrap('startAgreement'), resumeOutbox: wrap('resumeOutbox') };
  };
  const baseOpen = s.host.openRelay;
  s.host.openRelay = async (...args) => {
    const wire = await baseOpen(...args);
    const refuse = async () => { wireCalls++; return { disposition: 'rejected', reason: 'relay refused' }; };
    return { ...wire, publish: refuse, reconcile: refuse };
  };
  s.worker = createBuyerDriver(s.host)(jobId);
  await s.worker.run();
  assert.equal(wireCalls, 1);
  assert.equal(last(s).state, 'rejected');
  assert.equal(s.facts.lifecycle.failure.class, 'transport');
  assert.equal(s.facts.lifecycle.failure.packetId, last(s).packet.packetId);
  await s.worker.run();
  assert.equal(wireCalls, 1);
  unpaid(s);
});

test('Transient signature check unavailability holds a valid complete and retries while invalid ends unpaid', async () => {
  for (const firstVerdict of ['indeterminate', 'invalid']) {
    const s = await accepted();
    const baseCreate = s.host.createDurableRfqLifecycleClient;
    s.host.createDurableRfqLifecycleClient = options => {
      const inner = baseCreate(options);
      return {
        ...inner,
        async receive(input) {
          if (input.kind !== 'agreement-contribution') return inner.receive(input);
          try { return await inner.receive(input); } catch (cause) {
            const { record } = await options.store.load('buyer', jobId);
            return { status: 'rejected', reason: cause.message, record };
          }
        },
      };
    };
    s.worker = createBuyerDriver(s.host)(jobId);
    await s.worker.run();
    await s.complete();
    s.host.verifyPrimary = () => firstVerdict;
    await s.worker.status();
    if (firstVerdict === 'invalid') {
      assert.equal(s.facts.talk.terminalCause, 'agreement');
      unpaid(s);
    } else {
      assert.equal(s.facts.talk.terminalCause, undefined);
      assert.equal(s.facts.talk.incoming.find(row => row.kind === 'complete').done, undefined);
      s.host.verifyPrimary = () => 'valid';
      await s.worker.status();
      assert.equal(marked(s), s.time);
      assert.equal(last(s).state, 'acknowledged');
    }
  }
});

test('Non-complete direct frames are dropped without ending unpaid while malformed complete ends unpaid', async () => {
  const frames = [
    { directVersion: '1', kind: 'propose', agreement: {} },
    { directVersion: '1', agreement: {} },
    { directVersion: '2', kind: 'complete', agreement: {} },
    { directVersion: '1', kind: 'complete', canonicalChannelMessageVersion: '1', agreement: {} },
    { directVersion: '1', kind: 'complete', openVersion: '1', agreement: {} },
    { directVersion: '1', kind: 'complete', channelReceiptVersion: '1', agreement: {} },
  ];
  for (const frame of frames) {
    const s = await accepted();
    await s.worker.run();
    await refused(s, frame);
    await s.worker.status();
    assert.equal(s.facts.talk.terminalCause, undefined);
    assert.deepEqual(completes(s), []);
    s.time = last(s).queuedAt + s.facts.talk.timeoutMs + 30_001;
    await s.worker.status();
    assert.equal(s.facts.talk.terminalCause, 'timeout');
    unpaid(s);
    const proper = await accepted();
    await proper.worker.run();
    await refused(proper, frame);
    await closes(proper);
  }
  const bad = await accepted();
  await bad.worker.run();
  assert.equal(await bad.worker.stage(bad.input('complete', { directVersion: '1', channelId: 'other', kind: 'complete', agreement: {} })), 'saved');
  await bad.worker.status();
  assert.equal(bad.facts.talk.terminalCause, 'agreement');
  unpaid(bad);
});

test('First clear complete decides across both arrival orders and restarts', async () => {
  const malformed = draft => { draft.terms.price.amount = '9'; };
  const stageKind = async (s, item) => {
    if (item === 'valid') return s.complete();
    if (item === 'malformed') return s.complete(malformed);
    await refused(s);
    return 'error';
  };
  const pairs = [
    ['valid', 'nonComplete', 'closed', 'saved', 'error'],
    ['nonComplete', 'valid', 'closed', 'error', 'saved'],
    ['valid', 'malformed', 'closed', 'saved', 'deferred'],
    ['malformed', 'valid', 'agreement', 'saved', 'deferred'],
    ['malformed', 'nonComplete', 'agreement', 'saved', 'error'],
    ['nonComplete', 'malformed', 'agreement', 'error', 'saved'],
  ];
  for (const [first, second, outcome, ...answers] of pairs) {
    for (const restartAt of ['none', 'beforeStatus', 'afterFinal']) {
      const s = await accepted();
      await s.worker.run();
      assert.equal(await stageKind(s, first), answers[0]);
      assert.equal(await stageKind(s, second), answers[1]);
      if (restartAt === 'beforeStatus') {
        await s.resume();
        assert.equal(s.facts.talk.paused, true, `${first},${second},${restartAt}`);
        assert.equal(marked(s), undefined, `${first},${second},${restartAt}`);
        assert.equal(s.facts.talk.terminalCause, undefined, `${first},${second},${restartAt}`);
        assert.equal((await s.go()).ok, true, `${first},${second},${restartAt}`);
        await s.worker.status();
      } else if (restartAt === 'afterFinal' && outcome === 'closed') {
        s.crash = 'after final';
        await assert.rejects(s.worker.status(), /after final/);
        assert.ok(final(s));
        assert.equal(marked(s), undefined);
        await s.resume();
      } else await s.worker.status();
      if (outcome === 'closed') {
        assert.equal(s.facts.talk.terminalCause, undefined, `${first},${second},${restartAt}`);
        assert.equal(marked(s), s.time, `${first},${second},${restartAt}`);
        assert.equal(last(s).state, 'acknowledged');
        assert.equal(view(s.facts).state, 'complete');
      } else {
        assert.equal(s.facts.talk.terminalCause, 'agreement', `${first},${second},${restartAt}`);
        assert.equal(view({ ...s.facts, unpaidClosed: true }).state, 'held');
        assert.equal(view({ ...s.facts, unpaidClosed: true }).sentence, 'Check the saved job.');
        unpaid(s);
      }
    }
  }
  for (const kind of ['valid', 'malformed']) {
    const s = await accepted();
    await s.worker.run();
    assert.equal(await stageKind(s, kind), 'saved');
    assert.equal(await stageKind(s, kind), 'duplicate');
    await s.worker.status();
    assert.equal(await stageKind(s, kind), 'duplicate');
    await s.resume();
    if (kind === 'valid') {
      assert.equal(marked(s), s.time);
      assert.equal(last(s).state, 'acknowledged');
    } else {
      assert.equal(s.facts.talk.terminalCause, 'agreement');
      unpaid(s);
    }
  }
  const raced = await accepted();
  await raced.worker.run();
  const baseOpen = raced.host.openRelay;
  raced.host.openRelay = async (...args) => {
    const wire = await baseOpen(...args);
    await refused(raced);
    return wire;
  };
  raced.facts.talk.paused = true;
  assert.equal((await raced.go()).ok, true);
  raced.worker = createBuyerDriver(raced.host)(jobId);
  await raced.worker.run();
  assert.equal(raced.sent.length, 2);
});

test('goOn resumes paused open talk and sealed lower box under held peer abort only', async () => {
  const open = await machine();
  offered(open);
  open.facts.talk.paused = true;
  assert.equal((await open.worker.goOn(current(open))).ok, true);
  assert.equal(open.facts.talk.paused, false);

  // The buyer's store calls the talk unclear while an own turn has no receipt. Go on is what sends that turn again.
  const unsent = await machine();
  unsent.own(1, 'offer', true);
  Object.assign(unsent.facts, { unclearMessage: true });
  unsent.facts.talk.paused = true;
  assert.equal((await unsent.worker.goOn(current(unsent))).ok, true);
  assert.equal(unsent.facts.talk.paused, false);
  // Only that one message may wait. A second one without a receipt, or an own stop, keeps the talk paused.
  for (const [seq, type] of [[2, 'counter'], [2, 'abort']]) {
    const two = await machine();
    two.own(1, 'offer', true);
    two.own(seq, type, true);
    Object.assign(two.facts, { unclearMessage: true });
    two.facts.talk.paused = true;
    assert.equal((await two.worker.goOn(current(two))).ok, false, 'a second message without a receipt: ' + type);
    assert.equal(two.facts.talk.paused, true);
  }
  const unclear = await machine();
  offered(unclear);
  Object.assign(unclear.facts, { unclearMessage: true });
  unclear.facts.talk.paused = true;
  assert.equal((await unclear.worker.goOn(current(unclear))).ok, false, 'unclear for another reason');

  const held = await machine();
  held.own(1, 'offer', true);
  assert.equal(await held.worker.stage(held.turn(101, 'abort', null, withdrawal)), 'saved');
  await held.worker.status();
  assert.ok(held.facts.talk.heldPeerAbort);
  held.facts.talk.paused = true;
  delete held.host.directAgreement;
  assert.equal((await held.worker.goOn(current(held))).ok, true);
  assert.equal(held.facts.talk.paused, false);
  held.events.length = 0;
  await held.worker.run();
  assert.ok(held.events.includes('retry 1'));

  const unsealed = await machine();
  const { packetId } = unsealed.own(1, 'offer', true);
  delete unsealed.facts.talk.boxes[packetId];
  assert.equal(await unsealed.worker.stage(unsealed.turn(101, 'abort', null, withdrawal)), 'saved');
  await unsealed.worker.status();
  unsealed.facts.talk.paused = true;
  assert.equal((await unsealed.worker.goOn(current(unsealed))).ok, false);
});

test('wait wakes at A + 1 when sessionEnd equals A + d', async () => {
  const s = await accepted('rules', 3600);
  assert.equal((await s.worker.run()).sentence, 'Waiting to prepare the Agreement.');
  await s.worker.wait();
  const waited = s.events.find(event => Array.isArray(event) && event[0] === 'wait');
  assert.ok(waited);
  assert.equal(waited[2], now + 1);
});

test('Stop after acceptance keeps min(B, awaitingSince + T) cutoff past F', async () => {
  const s = await accepted('ask');
  s.facts.talk.limits.until = now + 350_000;
  const window = talkWindow(s.facts.talk.terms, s.facts.talk.limits.until);
  Object.assign(s.facts.talk, window);
  const { sessionEnd } = window;
  Object.assign(s.facts.talk.binding, { sessionEnd, approvalEnd: sessionEnd, delegationEnd: sessionEnd, commandKeyEnd: sessionEnd });
  s.live.limits = structuredClone(s.facts.talk.limits);
  s.live.binding = structuredClone(s.facts.talk.binding);
  s.facts.lifecycle.session.awaitingSince = s.facts.talk.signBy - 10_000;
  s.facts.talk.lastClock = s.facts.talk.signBy - 5_000;
  s.time = s.facts.talk.signBy - 5_000;
  assert.equal((await s.worker.stop()).ok, true);
  const expected = Math.min(s.facts.talk.end, s.facts.lifecycle.session.awaitingSince + s.facts.talk.timeoutMs);
  assert.equal(s.facts.talk.stop.cutoff, expected);
  assert.ok(expected > s.facts.talk.signBy);
  s.time = s.facts.talk.signBy + 1;
  s.facts.talk.paused = true;
  assert.equal((await s.go()).ok, true);
  await s.worker.status();
  assert.equal(s.facts.talk.terminalCause, undefined);
});

test('The guards handle bad inputs, thrown direct calls, stale plan time, and unclear Agreement view', async () => {
  const s = await accepted('ask');
  s.host.directAgreement = () => { throw new Error('direct down'); };
  assert.deepEqual(await s.worker.run(), { ok: false, code: 'changed' });

  const slow = await accepted('ask');
  slow.onPlan = () => { slow.time = now + 300_001; };
  await slow.worker.run();
  assert.equal(slow.facts.talk.plan, undefined);

  const ask = await accepted('ask');
  await ask.worker.run();
  assert.deepEqual(await ask.worker.approveAgreement(undefined, ask.facts.talk.plan.agreementHash), { ok: false, code: 'changed' });

  const dec = await accepted();
  await dec.worker.run();
  await dec.complete();
  dec.host.directAgreement = () => { throw new Error('decode down'); };
  assert.deepEqual(await dec.worker.status(), { ok: false, code: 'changed' });

  const shown = await accepted();
  await shown.worker.run();
  assert.equal(view({ ...shown.facts, unclearMessage: true }).state, 'unconfirmed');
});

test('Trailing frames after the first clear complete stay untouched across recovery and after final', async () => {
  const malformed = draft => { draft.terms.price.amount = '9'; };
  const base = await accepted();
  await base.worker.run();
  assert.equal(await base.complete(), 'saved');
  await base.worker.status();
  const baseRev = base.facts.talk.revision;
  const baseClock = base.facts.talk.lastClock;

  const s = await accepted();
  await s.worker.run();
  assert.equal(await s.complete(), 'saved');
  await refused(s);
  await s.worker.status();
  assert.deepEqual(completes(s).map(row => row.done), [true]);
  assert.equal(s.facts.talk.revision, baseRev);
  assert.equal(s.facts.talk.lastClock, baseClock);
  assert.equal(marked(s), s.time);

  const mf = await accepted();
  await mf.worker.run();
  assert.equal(await mf.complete(), 'saved');
  assert.equal(await mf.complete(malformed), 'deferred');
  await mf.worker.status();
  assert.deepEqual(completes(mf).map(row => row.done), [true]);
  assert.equal(mf.facts.talk.revision, baseRev);
  assert.equal(marked(mf), mf.time);

  for (const kind of ['nonComplete', 'malformed']) {
    const af = await accepted();
    await af.worker.run();
    assert.equal(await af.complete(), 'saved');
    af.crash = 'after final';
    await assert.rejects(af.worker.status(), /after final/);
    assert.ok(final(af));
    assert.equal(marked(af), undefined);
    if (kind === 'nonComplete') await refused(af, nonComplete(2));
    else assert.equal(await af.complete(malformed), 'deferred');
    await af.resume();
    assert.deepEqual(completes(af).map(row => row.done), [true], kind);
    assert.equal(marked(af), af.time, kind);
    assert.equal(last(af).state, 'acknowledged', kind);
  }

  const badLead = await accepted();
  await badLead.worker.run();
  assert.equal(await badLead.complete(malformed), 'saved');
  await refused(badLead, nonComplete(3));
  await badLead.worker.status();
  assert.equal(badLead.facts.talk.terminalCause, 'agreement');
  assert.deepEqual(completes(badLead).map(row => row.done), [undefined]);
  unpaid(badLead);

  const mixed = await accepted();
  await mixed.worker.run();
  await refused(mixed, nonComplete(1));
  await refused(mixed, nonComplete(2));
  assert.equal(await mixed.complete(), 'saved');
  await refused(mixed, nonComplete(3));
  await mixed.worker.status();
  assert.deepEqual(completes(mixed).map(row => row.done), [true]);
  assert.equal(marked(mixed), mixed.time);
});

test('A repeated saved frame changes nothing and the talk ends as without it', async () => {
  const accept = s => s.turn(5, 'accept', 1, { rfqBodyVersion: '1', acceptedSequence: 1 });
  const repeats = {
    'not a complete': { frame: s => s.worker.stage(s.input('complete', { directVersion: '1', kind: 'propose' })), answer: 'error' },
    complete: { frame: s => s.complete(), answer: 'duplicate' },
    accept: { frame: s => s.worker.stage(accept(s)), answer: 'duplicate' },
  };
  for (const [name, { frame, answer }] of Object.entries(repeats)) {
    for (const change of [undefined, draft => { draft.terms.price.amount = '9'; }]) {
      if (change && name === 'complete') continue;
      const s = await accepted();
      await s.worker.run();
      assert.equal(await s.complete(change), 'saved');
      if (name === 'accept') await frame(s);
      const { withJobLock } = s.host;
      let inside = false;
      let count = 0;
      s.host.withJobLock = async (...args) => {
        const result = await withJobLock(...args);
        if (inside) return result;
        inside = true;
        s.time++;
        const saved = structuredClone(s.facts);
        assert.equal(await frame(s), answer, name);
        assert.deepEqual(s.facts, saved, name);
        count++;
        inside = false;
        return result;
      };
      await s.worker.status();
      assert.ok(count > 2, name);
      if (change) {
        assert.equal(s.facts.talk.terminalCause, 'agreement', name);
        unpaid(s);
      } else {
        assert.ok(marked(s) > now, name);
        assert.equal(last(s).state, 'acknowledged', name);
      }
    }
  }
  const s = await accepted();
  const { revision } = s.facts.talk;
  s.time++;
  assert.equal(await s.worker.stage(s.turn(7)), 'saved');
  assert.equal(s.facts.talk.lastClock, s.time);
  assert.equal(s.facts.talk.revision, revision + 1);
});

test('One stop of the other side is saved with sixteen frames waiting and ends the talk before the final', async () => {
  const s = await accepted();
  await s.worker.run();
  const settled = s.facts.talk.incoming.length;
  assert.equal(await s.complete(), 'saved');
  for (let n = 6; n <= 20; n++) assert.equal(await s.worker.stage(s.turn(n)), 'saved');
  assert.equal(await s.worker.stage(s.turn(21)), 'size');
  const stop = s.turn(121, 'abort', null, withdrawal);
  assert.equal(await s.worker.stage(stop), 'saved');
  assert.equal(await s.worker.stage(stop), 'duplicate');
  assert.equal(await s.worker.stage(s.turn(122, 'abort', null, withdrawal)), 'size');
  assert.equal(s.facts.talk.incoming.length, settled + 17);
  assert.equal(view(s.facts).state, 'stopped');
  await s.worker.status();
  assert.equal(s.facts.lifecycle.failure.class, 'aborted');
  assert.equal(s.facts.lifecycle.failure.reason, 'withdrawn');
  assert.equal(final(s), undefined);
  assert.equal(view(s.facts).state, 'stopped');
  unpaid(s);
});

test('Non-complete recovery is bounded per call, respects clock limit, and clears the 16-row cap', async () => {
  // Staging refuses such a frame. Recovery still clears a saved record that holds some.
  async function hold(s, n) {
    await refused(s, nonComplete(n));
    const { label, bytes: data } = s.input('complete', nonComplete(n));
    s.facts.talk.incoming.push({ label, kind: 'complete', message: Buffer.from(data).toString('base64url'),
      observedAt: now, packetId: label, verifiedAt: now, firstPass: true });
  }

  const flood = await accepted();
  await flood.worker.run();
  await hold(flood, 1);
  await hold(flood, 2);
  let sawDrop = false;
  let injected = 0;
  const origSwap = flood.host.store.talk.compareAndSwap;
  flood.host.store.talk.compareAndSwap = async (...args) => {
    const res = await origSwap(...args);
    if (args[3].incoming?.some(row => row.kind === 'complete' && row.done)) sawDrop = true;
    return res;
  };
  const origCheckpoint = flood.host.journal.checkpoint;
  flood.host.journal.checkpoint = async id => {
    if (sawDrop && injected < 5) {
      sawDrop = false;
      injected++;
      await hold(flood, 100 + injected);
    }
    return origCheckpoint(id);
  };
  await flood.worker.status();
  assert.equal(injected, 1);
  const floodRows = flood.facts.talk.incoming.filter(row => row.kind === 'complete');
  assert.deepEqual(floodRows.map(row => row.done), [true, true, undefined]);

  const late = await accepted();
  await late.worker.run();
  await hold(late, 1);
  const limit = last(late).queuedAt + late.facts.talk.timeoutMs + 30_000;
  const origRead = late.host.clock.read;
  const origAdmission = late.host.readAdmission;
  let admCalls = 0;
  let readAfterAdm2 = 0;
  late.host.readAdmission = async id => {
    admCalls++;
    return origAdmission(id);
  };
  late.host.clock.read = clock => {
    if (admCalls === 2 && ++readAfterAdm2 === 2) late.time = limit + 1;
    return origRead(clock);
  };
  await late.worker.status();
  assert.equal(late.facts.talk.incoming.find(row => row.kind === 'complete').done, undefined);
  assert.equal(late.facts.talk.terminalCause, 'timeout');
  unpaid(late);

  const capped = await accepted();
  await capped.worker.run();
  for (let i = 0; i < 16; i++) {
    await hold(capped, i);
  }
  assert.equal(await capped.complete(), 'deferred');
  let dropWrites = 0;
  const capSwap = capped.host.store.talk.compareAndSwap;
  capped.host.store.talk.compareAndSwap = async (...args) => {
    if (args[3].incoming?.some(row => row.kind === 'complete' && row.done)) dropWrites++;
    return capSwap(...args);
  };
  await capped.worker.status();
  assert.equal(dropWrites, 1);
  assert.equal(capped.facts.talk.incoming.filter(row => row.kind === 'complete').every(row => row.done), true);
  assert.equal(await capped.complete(), 'saved');
  await capped.worker.status();
  assert.equal(marked(capped), capped.time);
});

test('First clear complete frame decides when multiple complete frames arrive before recovery', async () => {
  const validFirst = await accepted();
  await validFirst.worker.run();
  assert.equal(await validFirst.complete(), 'saved');
  assert.equal(await validFirst.complete(ag => { ag.extra = true; }), 'deferred');
  assert.equal(validFirst.facts.talk.incoming.filter(r => r.kind === 'complete').length, 1);
  await validFirst.worker.status();
  assert.equal(marked(validFirst), validFirst.time);
  assert.equal(validFirst.facts.talk.terminalCause, undefined);
  assert.equal(last(validFirst).state, 'acknowledged');
  assert.ok(validFirst.facts.talk.incoming.filter(r => r.kind === 'complete').every(r => r.done === true));
  await validFirst.resume();
  await validFirst.worker.status();
  assert.equal(marked(validFirst), validFirst.time);
  assert.equal(validFirst.facts.talk.terminalCause, undefined);

  const badFirst = await accepted();
  await badFirst.worker.run();
  assert.equal(await badFirst.complete(ag => { ag.extra = true; }), 'saved');
  assert.equal(await badFirst.complete(), 'deferred');
  assert.equal(badFirst.facts.talk.incoming.filter(r => r.kind === 'complete').length, 1);
  await badFirst.worker.status();
  assert.equal(badFirst.facts.talk.terminalCause, 'agreement');
  assert.equal(marked(badFirst), undefined);
  await badFirst.resume();
  await badFirst.worker.status();
  assert.equal(badFirst.facts.talk.terminalCause, 'agreement');
  assert.equal(marked(badFirst), undefined);
});

// The purchase of this talk as its store keeps it.
function purchaseOf({ facts: { talk } }, status) {
  const { accountId, operationId: id, binding, terms: { preparedAt }, sessionEnd } = talk;
  const { listing, pin } = binding.authority.verifiedListing;
  const terms = { listing: pin, preparedAt: new Date(preparedAt).toISOString(), buyer: { accountId, wallet: addressForClaim(binding.buyer) },
    seller: { claim: binding.seller }, protocol: { jobId, partyCheck: 'two-sided', substrate: 'source-pinned-native-rfq' } };
  return { accountId, id, kind: 'purchase', terms, termsHash: contentHash(terms), status, expiresAt: new Date(sessionEnd).toISOString(),
    state: { protocol: { listing } } };
}
// The person's Stop goes through the talk step, which saves it. The program ends before it can cancel the order.
async function stopStep(s, row) {
  const service = buyerTalkService({ host: s.host, read: () => structuredClone(row) });
  try { return await service.talkStep({ action: 'stop', operationId: row.id, jobId }); } finally { await service.close(); }
}

// Before the second signature the Stop ends the talk itself. A late second signature finishes nothing, and only the unpaid order ends.
async function stoppedEarly(s, row, sent) {
  const calls = [], called = name => () => { calls.push(name); return { ok: false, code: name }; };
  const orders = { transaction: fn => fn(), get: () => structuredClone(row), provenUnpaid: () => true };
  const run = async ports => {
    const service = buyerTalkService({ host: { ...s.host, savedJob: () => structuredClone(s.facts) }, read: orders.get, unpaid: orders,
      purchase: { adopt: called('adoption'), commit: called('commitment') },
      payment: { offer: called('payment'), pay: called('payment'), recover: called('payment') }, ...ports });
    try { return await service.talkStep({ action: 'run', operationId: row.id, jobId }); } finally { await service.close(); }
  };
  const stays = () => {
    assert.equal(s.facts.talk.terminalCause, 'stopped');
    assert.equal(final(s), undefined);
    unpaid(s);
    assert.equal(s.sent.length, sent);
    assert.equal(signatures(s), 1);
    assert.deepEqual(calls, []);
  };
  stays();
  await s.complete();
  stays();
  for (let restart = 0; restart < 2; restart++) {
    await s.resume();
    stays();
    assert.equal((await run()).code, 'stopped');
    stays();
  }
  let releases = 0;
  const cancel = ({ operationId }) => { assert.equal(operationId, row.id); releases++; row.status = 'cancelled'; };
  assert.equal((await run({ cancel })).code, 'stopped');
  assert.equal(releases, 1);
  await run({ cancel });
  assert.equal(releases, 1);
  stays();
}

for (const [phase, status] of [
  ['before the second signature', 'agreement_pending'],
  ['between both signatures and the payment question', 'agreement_pending'],
  ['while the payment question is open', 'awaiting_approval'],
  ['after the payment signature', 'payment_handoff'],
]) {
  test('Stop ' + phase + ' survives restart', async () => {
    const s = await accepted();
    await s.worker.run();
    const sent = s.sent.length;
    const early = phase.startsWith('before');
    const signed = status === 'payment_handoff';
    if (!early) await closes(s);
    const row = purchaseOf(s, status);
    let releases = 0, payments = Number(signed);
    const cancel = (request, unpaidOnly) => {
      assert.equal(unpaidOnly, true);
      assert.equal(request.operationId, row.id);
      assert.ok(marked(s));
      releases++;
      row.status = 'cancelled';
      return { cancelled: true };
    };
    if (signed) s.facts.payment = 'checking';
    await stopStep(s, row);
    await s.resume();
    if (early) return stoppedEarly(s, row, sent);
    assert.equal(s.facts.talk.buyerStopped, true);
    assert.equal(releases, 0);
    for (let restart = 0; restart < 2; restart++) {
      await s.resume();
      const blocked = await cancelStopped(s.host, row, cancel);
      if (!blocked) payments++;
      assert.equal(payments, Number(signed));
      assert.equal(releases, Number(!signed));
      assert.equal(s.sent.length, sent);
      assert.equal(signatures(s), 1);
      assert.equal(final(s).signatures.length, 2);
    }
  });
}

test('a Stop says stopped only after the order was confirmed as cancelled', async () => {
  const s = await accepted();
  await s.worker.run();
  await closes(s);
  const row = { accountId: s.facts.talk.accountId, id: s.facts.talk.operationId,
    terms: { protocol: { jobId } }, status: 'awaiting_approval', state: { protocol: {} } };
  const answer = async result => (await cancelStopped(s.host, row, () => result, true)).code;
  for (const unclear of [undefined, null, {}, { cancelled: false }, { cancelled: 'true' }]) assert.equal(await answer(unclear), 'held', JSON.stringify(unclear));
  assert.equal(await answer({ cancelled: true }), 'stopped');
  assert.equal(s.facts.talk.buyerStopped, true);
});
