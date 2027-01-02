import assert from 'node:assert/strict';
import { buildNegotiationMessage, negotiationChannelId, rfqLifecyclePacketId } from '@kynesyslabs/dacs/negotiate';
import { createBuyerDriver } from '../../src/dacs/negotiation-driver.mjs';
import { createBuyerJournal } from '../../src/dacs/negotiation-store.mjs';
import { account, hash, jobId } from './negotiation-gate.mjs';
import { buyer, seller, now } from './negotiation-limits.mjs';
import { bytes, envelope, scene, sign } from './negotiation-wire.mjs';

const copy = structuredClone;
const pending = entry => ['pending', 'indeterminate'].includes(entry.state);
const decode = packet => JSON.parse(Buffer.from(packet.message, 'base64url'));
const pair = packet => {
  const { signature, ...unsigned } = decode(packet);
  assert.ok(signature);
  return { sequence: unsigned.sequence, messageHash: hash(unsigned), message: packet.message };
};

function proposal(session, packet) {
  const { sequence, messageHash } = pair(packet);
  const { sender, body } = decode(packet);
  Object.assign(session, { lastSequence: sequence, lastMessageHash: messageHash,
    expectedSender: sender === buyer ? seller : buyer,
    standingProposal: { rfqProposalVersion: '1', price: body.price, proposer: sender, sequence } });
}

export function offered(s) {
  const { entry } = s.own();
  entry.state = 'acknowledged';
  s.life.transcript.push(pair(entry.packet));
  s.life.session.turnCount = 1;
  proposal(s.life.session, entry.packet);
}

// Replay compares the entire session, including the ending of an open talk.
export function wrongTurnReason(status) {
  const reason = status === 'max-turns' ? 'No more turns.' : 'The negotiation stopped because a message was invalid.';
  return reason + ' Nothing was bought or paid.';
}

function lifecycle(s, options) {
  const { store, transport, numberFloor, firstArrival, firstSubmitted, mayConfirmReply } = options;
  assert.equal(options.role, 'buyer');
  for (const hook of [numberFloor, firstArrival, firstSubmitted, mayConfirmReply]) assert.equal(typeof hook, 'function');
  const read = async () => (await store.load('buyer', jobId)).record;
  async function commit(record) {
    const expected = record.revision++;
    await store.compareAndSwap('buyer', jobId, expected, record);
    return { status: 'ready', record };
  }
  function apply(record, entry) {
    entry.state = 'acknowledged';
    record.transcript.push(pair(entry.packet));
    const { type } = decode(entry.packet);
    if (type === 'accept') record.session.status = 'accepted';
    else if (type === 'abort') record.session.status = 'aborted';
    else { record.session.turnCount++; proposal(record.session, entry.packet); }
    record.session.awaitingSince = s.time;
  }
  async function retry(id, direct = false) {
    assert.equal(id, jobId);
    let result = { status: 'ready', record: await read() };
    const open = result.record.outbox.filter(entry => pending(entry) &&
      (!result.record.wrongMessage || decode(entry.packet).type === 'abort'));
    for (const { packet } of direct ? [] : open) {
      const answer = await transport.reconcile(packet);
      if (['rejected', 'acknowledged'].includes(answer.disposition)) {
        const current = await read();
        const entry = current.outbox.find(item => item.packet.packetId === packet.packetId);
        if (answer.disposition === 'acknowledged') apply(current, entry);
        else entry.state = 'rejected';
        await commit(current);
        if (answer.disposition === 'rejected') return { status: 'rejected', reason: answer.reason };
      }
      if (answer.disposition === 'indeterminate') result = { status: 'indeterminate', reason: answer.reason };
    }
    const current = await read();
    if (current.draft) {
      const signature = await options.signChannelMessage(buildNegotiationMessage(current.draft));
      const message = Buffer.from(bytes({ ...current.draft, signature })).toString('base64url');
      const base = { packetVersion: '1', jobId, channelId: current.channelId, sender: buyer, recipient: seller, kind: 'turn', message };
      const packet = { ...base, packetId: rfqLifecyclePacketId(base) };
      delete current.draft;
      current.outbox.push({ packet, state: 'pending', attempts: 0, queuedAt: s.time, updatedAt: s.time });
      await commit(current);
      await transport.publish(packet);
    }
    return result;
  }
  async function abort(id, reason) {
    const record = await read();
    record.numberGiven = numberFloor(id) + 100;
    record.draft = { canonicalChannelMessageVersion: '1', channelId: record.channelId, sequence: record.numberGiven,
      sender: buyer, sentAt: s.time, type: 'abort', body: { rfqBodyVersion: '1', reason } };
    await commit(record);
    return retry(id, s.direct);
  }
  return {
    async open(input) {
      assert.equal(s.locked, true);
      assert.equal(s.facts.talk.channelId, s.life.channelId);
      assert.deepEqual(input, { jobId, ...s.life.authority, buyerNonce: s.life.buyerNonce, sellerNonce: s.life.sellerNonce });
      s.life.session.startedAt = s.time;
      s.life.session.awaitingSince = s.time;
      await store.create(s.life);
      return { status: 'ready', record: s.life };
    },
    async getStatus(id) {
      assert.equal(s.locked, true);
      assert.equal(id, jobId);
      s.events.push('status');
      return store.load('buyer', id);
    },
    async applySavedProof(id, packetId, proof) {
      assert.equal(s.locked, true);
      assert.equal(id, jobId);
      const record = await read();
      const entry = record.outbox.find(item => item.packet.packetId === packetId);
      if (proof.kind === 'turn') assert.equal(mayConfirmReply(pair(proof).messageHash), true);
      else assert.deepEqual(proof, { disposition: 'acknowledged', verifiedAt: s.facts.talk.submissions.find(i => i.packetId === packetId).proof.verifiedAt });
      s.events.push('confirm ' + pair(entry.packet).sequence);
      apply(record, entry);
      return commit(record);
    },
    async receive(packet) {
      assert.equal(s.locked, true);
      const record = await read();
      const { session } = record;
      const { sequence, messageHash } = pair(packet);
      const { type, body } = decode(packet);
      assert.ok(numberFloor(jobId) >= sequence);
      assert.equal(firstArrival(packet.packetId), now);
      s.events.push('receive ' + sequence);
      const entry = record.outbox.find(pending);
      if (entry && mayConfirmReply(messageHash)) apply(record, entry);
      else if (entry && type === 'abort') {
        if (firstSubmitted(entry.packet.packetId) !== null && decode(entry.packet).type !== 'abort') {
          return { status: 'indeterminate', reason: 'waiting' };
        }
        entry.state = 'rejected';
      }
      record.inboxPacketIds.push(packet.packetId);
      if (record.agreement && type === 'abort') {
        record.failure = { failureVersion: '1', class: 'aborted', packetId: packet.packetId, recordedAt: s.time,
          reason: body.reason === 'withdrawn' ? 'withdrawn' : 'unspecified' };
      } else if (session.status === 'accepted' && type !== 'abort') record.processedMessages.push({ sequence, messageHash });
      else if (type === 'offer' || (type === 'counter' && !body.price)) {
        record.wrongMessage = { ...pair(packet), packetId: packet.packetId };
        session.status = ++session.turnCount > session.maxTurns ? 'max-turns' : 'aborted';
        delete session.standingProposal;
        session.lastSequence = sequence;
        session.lastMessageHash = messageHash;
        session.terminalReason = wrongTurnReason(session.status);
        const next = Math.max(numberFloor(packet.jobId), sequence) + 100;
        if (Number.isSafeInteger(next) && !record.draft && !record.outbox.some(entry => decode(entry.packet).type === 'abort')) {
          record.numberGiven = next;
          record.draft = { canonicalChannelMessageVersion: '1', channelId: record.channelId, sequence: record.numberGiven,
            sender: buyer, sentAt: s.time, type: 'abort', body: { rfqBodyVersion: '1', reason: 'invalid-message' } };
        }
      } else {
        record.transcript.push(pair(packet));
        if (type === 'abort') session.status = 'aborted';
        else if (type === 'reject') session.status = 'rejected';
        else if (type === 'accept') {
          Object.assign(session, { status: 'accepted', lastSequence: sequence, lastMessageHash: messageHash,
            agreed: { ...session.standingProposal.price, sequence, messageHash } });
        } else if (++session.turnCount > session.maxTurns) session.status = 'max-turns';
        else proposal(session, packet);
      }
      return commit(record);
    },
    async sendAbort(id, reason) {
      assert.notEqual(reason, 'invalid-message');
      return abort(id, reason);
    },
    async resumeOutbox(id) {
      const { wrongMessage, draft, outbox } = await read();
      const drafts = wrongMessage && !draft && !outbox.some(entry => decode(entry.packet).type === 'abort');
      return drafts ? abort(id, 'invalid-message') : retry(id);
    },
    sendOffer: assert.fail, sendCounter: assert.fail, sendAccept: assert.fail, sendReject: assert.fail,
  };
}

export async function machine(seconds, maxTurns) {
  const s = await scene(seconds, maxTurns);
  const { talk, facts, live, life, events = [] } = s;
  s.events = events;
  s.time = now;
  s.locked = false;
  const { sessionEnd } = talk;
  Object.assign(talk.binding, { sessionEnd, approvalEnd: sessionEnd, delegationEnd: sessionEnd, commandKeyEnd: sessionEnd });
  Object.assign(live, copy({ binding: talk.binding, limits: talk.limits }));
  function point(name) {
    if (s.interrupt === name) throw new Error('interrupted ' + name);
  }
  function store(name) {
    function put(record) {
      assert.equal(s.locked, true);
      const mark = name + ' ' + record.revision;
      point('before ' + mark);
      facts[name] = copy(record);
      point('after ' + mark);
      return copy(record);
    }
    return {
      async load() { return facts[name] ? { status: 'ok', record: copy(facts[name]) } : { status: 'missing' }; },
      async create(record) { return { status: 'created', record: put(record) }; },
      async compareAndSwap(role, id, revision, record) {
        assert.equal(role, 'buyer');
        assert.equal(id, jobId);
        assert.equal(facts[name].revision, revision);
        assert.equal(record.revision, revision + 1);
        return { status: 'written', record: put(record) };
      },
    };
  }
  const wire = {
    async join(id) {
      assert.equal(id, jobId);
      return { channelId: life.channelId, buyerNonce: life.buyerNonce, sellerNonce: life.sellerNonce };
    },
    async wait(id, until) {
      assert.equal(s.locked, false);
      events.push(['wait', id, until]);
      return s.nextInput;
    },
    async received(id, sequence, messageHash) {
      assert.equal(s.locked, false);
      assert.ok(facts.talk.receipts.some(row => row.eligible && row.sequence === sequence && row.messageHash === messageHash));
      events.push('receipt ' + sequence);
      point('receipt');
      return hash([id, sequence, messageHash]);
    },
    async reconcile(packet) {
      assert.equal(s.locked, false);
      assert.ok(facts.talk.boxes[packet.packetId]);
      events.push('retry ' + decode(packet).sequence);
      return { disposition: s.disposition ?? 'indeterminate', reason: 'waiting' };
    },
    async publish(packet) {
      assert.equal(s.locked, false);
      events.push('send ' + decode(packet).sequence);
      return { disposition: 'indeterminate', reason: 'waiting' };
    },
    close() {},
  };
  s.wire = wire;
  const host = s.host = {
    ...account, store: { talk: store('talk'), lifecycle: store('lifecycle') },
    async withJobLock(id, run) {
      assert.equal(id, jobId);
      assert.equal(s.locked, false);
      s.locked = true;
      try { return await run({ ...copy(facts), now: s.time }); } finally { s.locked = false; }
    },
    clock: { read: last => Math.max(s.time, last) },
    readAdmission: () => ({ ok: true, value: copy(live) }),
    readNegotiationEnvelope: envelope,
    verifyPrimary: () => s.verdict ?? 'valid',
    mayBuyerSign(id, revision, kind) {
      assert.equal(id, jobId);
      events.push('sign ' + kind);
      return { ok: true, value: new Uint8Array(64) };
    },
    createDurableRfqLifecycleClient: options => lifecycle(s, options),
    openRelay: async () => { events.push('relay'); return wire; },
  };
  s.restart = () => {
    delete s.interrupt;
    host.journal = createBuyerJournal({ ...host, ...host.store, withCapacityLock: fn => fn(), wallMs: () => s.time, monotonicMs: () => 0 });
    s.worker = createBuyerDriver(host)(jobId);
  };
  s.restart();
  facts.talk = null;
  assert.ok((await host.journal.start(talk)).ok);
  facts.talk = talk;
  return s;
}

export function unopened(s) {
  const { talk, life } = s;
  delete talk.channelId;
  delete talk.openedAt;
  talk.entry = { expiresAt: now + 300_000 };
  talk.opening = { openVersion: '1', contextHash: hash('context'), role: 'buyer', fresh: hash('left'), lockKey: hash('first'), prior: null };
  talk.slots = [{ kind: 'opening', signature: Array(64).fill(0), approval: talk.opening }];
  life.buyerNonce = hash({ ...talk.opening, signature: sign(buyer) });
  talk.peerLockKey = hash('second');
  talk.sellerOpening = { ...talk.opening, role: 'seller', prior: life.buyerNonce, lockKey: talk.peerLockKey, fresh: hash('right'), signature: sign(seller) };
  life.sellerNonce = hash(talk.sellerOpening);
  life.channelId = negotiationChannelId({ jobId, listingRef: life.authority.verifiedListing.pin, buyer, seller,
    buyerNonce: life.buyerNonce, sellerNonce: life.sellerNonce });
  life.session.channelId = life.channelId;
  life.session.expectedSender = seller;
  s.facts.lifecycle = null;
}
