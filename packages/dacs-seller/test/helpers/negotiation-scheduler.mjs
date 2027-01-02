import { parseTurnPacket } from '../../src/dacs/negotiation/order.mjs';
import { createTalkScheduler } from '../../src/dacs/negotiation/scheduler.mjs';

export const T = 300_000, A = 10_000_000, B = A + 90 * 60_000;
const jobId = 'talk', role = 'seller', channelId = 'channel';

export function turn(sequence, type, repliesTo, reason, sender = sequence === 2 || sequence === 102 ? role : 'buyer') {
  const envelope = { sequence, type, sender, channelId, sentAt: A, body: { reason },
    refs: repliesTo ? { repliesTo } : undefined, signature: { value: 'sig' } };
  return { kind: 'turn', packetVersion: '1', packetId: 'p' + sequence, jobId, channelId, sender,
    recipient: sender === role ? 'buyer' : role, message: Buffer.from(JSON.stringify(envelope)).toString('base64url') };
}

export function envelope(packet) {
  const { unsigned, messageHash } = parseTurnPacket(packet);
  return { ...unsigned, messageHash };
}

export function world() {
  const state = {
    wall: A, elapsed: 0, events: [], writes: [], sends: [], errors: [], wake: null, denied: null,
    saved: { revision: 1, role, jobId, B, lastClock: A, stopped: false, paused: false,
      staged: [], evidence: [], submissions: {}, proofs: {}, first: {} },
    record: { storeVersion: 2, role, jobId, channelId, revision: 1, transcript: [], outbox: [],
      session: { timeoutMs: T, startedAt: A, awaitingSince: A, status: 'open' } },
  };
  state.queue = (type, queuedAt = A, submitted = null, reason = 'withdrawn') => {
    const packet = turn(type === 'abort' ? 102 : 2, type, undefined, reason);
    state.record.outbox.push({ packet, queuedAt, updatedAt: queuedAt,
      attempts: submitted === null ? 0 : 1, state: submitted === null ? 'pending' : 'indeterminate' });
    if (submitted !== null) state.saved.submissions[packet.packetId] = submitted;
    return packet;
  };
  state.receipt = (id, verifiedAt) => {
    state.saved.proofs[id] = { disposition: 'acknowledged', verifiedAt };
  };
  state.reply = (packet, verifiedAt, verdict = 'pass') => {
    state.saved.staged.push(packet);
    state.saved.proofs.p2 = packet;
    state.saved.first[envelope(packet).messageHash] ??= { verdict, verifiedAt };
  };
  state.hold = (packet, verifiedAt = A) => {
    state.saved.heldAbort = packet;
    state.saved.first[envelope(packet).messageHash] = { verdict: 'pass', verifiedAt };
  };
  const save = (name, work) => {
    state.interrupt?.('before', name);
    work();
    state.events.push(name);
    state.interrupt?.('after', name);
  };
  const talk = {
    load: () => ({ status: 'ok', record: structuredClone(state.saved) }),
    compareAndSwap(r, id, revision, record) {
      if (r !== role || id !== jobId || revision !== state.saved.revision || record.revision !== revision + 1) {
        return { status: 'stale' };
      }
      save('talk', () => {
        state.saved = structuredClone(record);
        state.writes.push(state.saved);
      });
      return { status: 'written', record };
    },
  };
  const confirm = id => {
    const item = state.record.outbox.find(entry => entry.packet.packetId === id);
    item.state = 'acknowledged';
    state.record.session.awaitingSince = Math.max(state.wall, state.saved.lastClock);
    if (envelope(item.packet).type === 'abort') state.record.session.status = 'aborted';
    if (envelope(item.packet).type === 'accept') state.record.session.status = 'accepted';
    state.record.revision++;
  };
  const consume = packet => {
    const number = envelope(packet).sequence;
    const index = state.saved.staged.findIndex(message => envelope(message).sequence === number);
    if (index >= 0) state.saved.staged.splice(index, 1);
    state.record.revision++;
  };
  const receive = packet => {
    const { sequence, refs, type } = envelope(packet);
    const head = Math.min(...state.saved.staged.map(message => envelope(message).sequence));
    if (head < sequence) throw new Error('order_conflict');
    save('receive ' + sequence, () => {
      if (type === 'abort') {
        for (const item of state.record.outbox) {
          if (item.state === 'pending' && state.saved.submissions[item.packet.packetId] == null) item.state = 'rejected';
        }
        state.record.session.status = 'aborted';
        state.record.transcript.push(packet);
        delete state.saved.heldAbort;
      }
      if (refs?.repliesTo === 2 && state.record.outbox[0]?.state === 'indeterminate') confirm('p2');
      consume(packet);
    });
    return { status: 'ready', record: state.record };
  };
  const applySavedProof = (job, id, proof) => {
    if (job !== jobId || !proof) throw new Error('missing proof');
    save('confirm ' + id, () => confirm(id));
    return { status: 'ready', record: state.record };
  };
  state.options = {
    jobId, talk, applySavedProof, receive, withJob: (id, run) => run(),
    wall: () => state.wall, elapsed: () => state.elapsed,
    setTimer(fn, delay) {
      state.wake = { delay, fn() { state.wake = null; return fn(); } };
      return state.wake;
    },
    clearTimer(handle) { if (handle === state.wake) state.wake = null; },
    onError: error => state.errors.push(error),
    deadlineOf: record => (record.agreementProposal?.arrivedAt ?? record.session.awaitingSince) + T,
    readLocked: saved => ({
      record: structuredClone(state.record), timeoutMs: T, issuedAt: saved.issuedAt,
      waiting: saved.staged.map(packet => envelope(packet).sequence), commitmentWork: state.work ?? false,
      proposalId: saved.proposalId ?? null, heldAbort: saved.heldAbort,
      preStopDeadline: saved.preStopDeadline, numberFloor: () => 0, envelope,
      firstSubmitted: id => saved.submissions[id] ?? null, firstArrival: id => saved.arrivals[id] ?? null,
      firstRead: hash => saved.first[hash] ?? null, proofFor: id => saved.proofs[id] ?? null,
      mayConfirmReply: hash => saved.first[hash]?.verdict === 'pass' && !state.refuseReply,
      mayRetry: packet => packet.packetId !== state.denied,
    }),
    withSubmission: (saved, id, at) => ({ ...saved, submissions: { ...saved.submissions, [id]: at } }),
    attempt: async (packet, signal) => {
      const id = packet.packetId ?? 'draft';
      state.sends.push({ id, bytes: packet.message, submitted: state.saved.submissions[id] });
      return state.send?.(id, signal) ?? { status: 'indeterminate', reason: id };
    },
  };
  state.start = (overrides = {}) => {
    state.scheduler?.cancel();
    state.shutdown = new AbortController();
    const result = createTalkScheduler({ ...state.options, startWall: state.wall,
      signal: state.shutdown.signal, ...overrides });
    state.scheduler = result.value;
    return state.scheduler;
  };
  return state;
}
