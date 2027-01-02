import { canonicalize, sha256Hex } from '@kynesyslabs/dacs/canonical';
import { isCanonicalJobId, rfqLifecyclePacketId } from './negotiation-core.mjs';
import {
  confirmationState, createTalkClock, invalidTurnOwed, milliseconds, owedStop, packetDeadline, talkWindow,
} from './negotiation-clock.mjs';

const role = 'buyer';
const copy = value => JSON.parse(canonicalize(value));
const same = (left, right) => canonicalize(left) === canonicalize(right);
const text = value => typeof value === 'string' && value.length > 0;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const present = value => object(value) && Object.keys(value).length > 0;
const held = code => ({ ok: false, code });
const saved = value => ({ ok: true, value });

// A personal withdrawal already has its own durable stop and delivery rules.
function purchaseStop(record, stopped) {
  const own = record?.stop;
  if (own?.reason === 'withdrawn' && own.displaced === false && own.authorized === true && !record.buyerStopped) return record;
  if (!record || (stopped !== true && !record.buyerStopped)) return record;
  if (record.buyerStopped && record.paused) return record;
  return { ...record, buyerStopped: true, paused: true };
}

export function withBuyerLock(host, jobId, action) {
  return host.withJobLock(jobId, async facts => {
    const { talk } = facts;
    if (talk?.jobId !== jobId || (host.accountId && talk.accountId !== host.accountId)) return action(facts);
    const next = purchaseStop(talk, facts.stopped);
    if (next === talk) return action(facts);
    next.revision = milliseconds(talk.revision + 1);
    const saved = await host.store.talk.compareAndSwap(role, jobId, talk.revision, copy(next));
    if (saved?.status !== 'written' || !same(saved.record, next)) throw new Error('Unconfirmed buyer stop');
    return action({ ...facts, talk: next });
  });
}

// The account supplies separate authenticated stores. The host owns the locks
// across lifecycle, talk and purchase writes, including calls from the wire.
export function createTalkStore(account) {
  function bind(store) {
    return {
      load: store.load.bind(store),
      create: store.create.bind(store),
      compareAndSwap: store.compareAndSwap.bind(store),
    };
  }
  if (account.lifecycle === account.talk) throw new TypeError('Separate talk stores required');
  return { lifecycle: bind(account.lifecycle), talk: bind(account.talk) };
}

function initial(accountId, facts, now) {
  const { operationId, jobId, limits, consent, binding, terms } = facts;
  if (!text(operationId) || !isCanonicalJobId(jobId) || limits?.jobId !== jobId ||
      !present(binding) || !present(consent) || !present(terms)) throw new TypeError('Incomplete talk binding');
  return {
    storeVersion: 1, revision: 0, role, accountId, jobId, operationId, limits, consent, binding, terms,
    ...talkWindow(terms, limits.until), lastClock: now, paused: false, submissions: [], boxes: {},
  };
}

export function validBuyerTalk(record, accountId, jobId) {
  try {
    return matchesBinding(record, accountId, jobId);
  } catch {
    return false;
  }
}

function matchesBinding(record, accountId, jobId) {
  const base = initial(accountId, record, milliseconds(record.lastClock));
  const { revision, paused, lastClock, submissions, boxes, openedAt, channelId } = record;
  if (record.jobId !== jobId || typeof paused !== 'boolean' || lastClock < base.terms.preparedAt ||
      !Array.isArray(submissions) || !object(boxes)) return false;
  milliseconds(revision);
  for (const field of Object.keys(base)) {
    if (!['revision', 'paused', 'submissions', 'boxes'].includes(field) && !same(record[field], base[field])) return false;
  }
  if (channelId !== undefined || openedAt !== undefined || submissions.length) {
    if (!text(channelId) || milliseconds(openedAt) > lastClock || openedAt < base.terms.preparedAt) return false;
  }
  const seen = new Set();
  for (const item of submissions) {
    const { packetId, proof, expired } = item;
    if (!text(packetId) || seen.has(packetId) || !Object.hasOwn(boxes, packetId) || !text(boxes[packetId]) ||
        item.boxHash !== sha256Hex(boxes[packetId]) ||
        milliseconds(item.firstSubmitted) > lastClock || item.firstSubmitted < openedAt ||
        (expired !== undefined && expired !== true)) return false;
    if (proof !== undefined && (!object(proof) || milliseconds(proof.verifiedAt) > lastClock ||
        proof.verifiedAt < item.firstSubmitted)) return false;
    seen.add(packetId);
  }
  return true;
}

function advance(record, clock, restarting) {
  const rollback = restarting && clock.start < record.lastClock;
  record.paused ||= restarting;
  record.lastClock = clock.read(record.lastClock);
  for (const item of record.submissions) {
    if (confirmationState(record, item, record.lastClock, rollback) === 'expired') item.expired = true;
  }
}

const isFailureStop = record => record.terminalCause === 'channel-failure' &&
  record.stop?.reason === 'channel-failure' && owedStop(record);

function outboxAborts(record, state) {
  const aborts = [];
  for (const entry of state.outbox) {
    if (entry.packet.kind !== 'turn') continue;
    const message = decodeTurn(entry.packet, record.channelId);
    if (!message) return null;
    if (message.type === 'abort') aborts.push({ ...entry, sequence: message.sequence, type: message.type, body: message.body });
  }
  return aborts;
}

function wrongTurnStop(record, state) {
  const aborts = outboxAborts(record, state);
  return aborts !== null && record.stop?.reason === 'invalid-message' &&
    owedStop(record, state, { aborts }) && invalidTurnOwed(state, record.stop, aborts);
}

function decodeTurn(packet, channelId) {
  try {
    const { packetId, ...fields } = packet;
    if (rfqLifecyclePacketId(fields) !== packetId) return null;
    const raw = atob(packet.message.replaceAll('-', '+').replaceAll('_', '/'));
    const bytes = Uint8Array.from(raw, char => char.charCodeAt(0));
    const message = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (message.channelId !== channelId || !Number.isSafeInteger(message.sequence) || message.sequence < 1) return null;
    return message;
  } catch {
    return null;
  }
}

function peerAbortRow(record) {
  const id = record.heldPeerAbort;
  if (!text(id) || !Array.isArray(record.incoming)) return null;
  const row = record.incoming.find(item => item.packetId === id);
  if (!row || row.done || row.kind !== 'turn' || row.type !== 'abort' ||
      !Number.isSafeInteger(row.sequence) || row.sequence < 1) return null;
  return row;
}

function lowestUnproven(record, state) {
  let chosen = null;
  for (const entry of state.outbox) {
    if (entry.packet.kind !== 'turn' || !['pending', 'indeterminate'].includes(entry.state)) continue;
    const message = decodeTurn(entry.packet, record.channelId);
    if (!message) return null;
    const id = entry.packet.packetId;
    const item = record.submissions.find(saved => saved.packetId === id);
    if (item?.proof) continue;
    if (!chosen || message.sequence < chosen.sequence) chosen = { packetId: id, sequence: message.sequence, item };
  }
  return chosen?.item && !chosen.item.expired ? chosen : null;
}

// A live stop permits only the matching abort and the lowest submitted unproven
// turn before it. A held peer abort permits only that lower submitted turn.
function permitsStoppedPacket(record, state, packet, prior) {
  const { stop, heldPeerAbort } = record;
  if (record.agreementApproval || record.slots?.some(slot => slot.kind === 'agreement')) return false;
  if (stop && heldPeerAbort) return false;
  const message = decodeTurn(packet, record.channelId);
  if (!message) return false;
  if (heldPeerAbort) {
    const row = peerAbortRow(record);
    if (!row || message.type === 'abort' || prior === undefined) return false;
    return lowestUnproven(record, state)?.packetId === packet.packetId && message.sequence < row.sequence;
  }
  const aborts = outboxAborts(record, state);
  if (aborts === null || !owedStop(record, state, { aborts, message: message.type === 'abort' ? message : undefined })) {
    return false;
  }
  if (stop.reason === 'invalid-message' && !invalidTurnOwed(state, stop, aborts)) return false;
  const abortSlots = (record.slots ?? []).filter(slot => slot.kind === 'abort');
  if (abortSlots.some(slot => !same(slot.id, ['turn', stop.sequence]) || slot.channelId !== record.channelId)) {
    return false;
  }
  if (message.type === 'abort') return abortSlots.length === 1;
  return prior !== undefined && lowestUnproven(record, state)?.packetId === packet.packetId &&
    message.sequence < stop.sequence;
}

// The caller checks live authority and retry order. This write binds the
// attempt to the saved outbox entry and the original sealed box.
async function attempt(record, request, lifecycle, clock) {
  const { jobId, channelId, boxes } = record;
  const { packetId, revision, cutoff } = request;
  if (!text(packetId) || !text(channelId) || !Object.hasOwn(boxes, packetId) || !text(boxes[packetId])) return 'missing';
  const result = await lifecycle.load(role, jobId);
  if (result.status !== 'ok') return result.status === 'missing' ? 'missing' : 'store';
  const state = result.record;
  if (state.storeVersion !== 2 || state.role !== role || state.jobId !== jobId ||
      state.channelId !== channelId || state.session.timeoutMs !== record.timeoutMs) return 'store';
  if (!Number.isSafeInteger(state.revision) || state.revision < 0) return 'store';
  if (state.revision !== revision.lifecycle) return 'changed';
  const matches = state.outbox.filter(item => item.packet.packetId === packetId);
  if (matches.length > 1) return 'store';
  const [entry] = matches;
  if (entry?.packet.kind !== 'turn' || entry.packet.jobId !== jobId || entry.packet.channelId !== channelId ||
      !['pending', 'indeterminate'].includes(entry.state)) return 'changed';
  if (!text(entry.packet.sender) || entry.packet.sender !== state.session.buyer.primaryClaim ||
      entry.packet.recipient !== state.session.seller.primaryClaim) return 'store';
  if (state.failure || state.agreement ||
      (!['open', 'accepted'].includes(state.session.status) && !wrongTurnStop(record, state))) return 'stopped';
  const { awaitingSince } = state.session;
  if ([entry.queuedAt, awaitingSince, entry.attempts].some(value => !Number.isSafeInteger(value) || value < 0)) {
    return 'store';
  }
  advance(record, clock, false);
  const now = record.lastClock;
  if (entry.queuedAt > now || awaitingSince > now) return 'changed';
  const prior = record.submissions.find(item => item.packetId === packetId);
  if (prior?.expired || now > packetDeadline(record, entry, awaitingSince) || now > milliseconds(cutoff)) return 'late';
  if (prior?.proof || (!prior && entry.attempts > 0) || (prior && prior.firstSubmitted < entry.queuedAt)) return 'changed';
  if (record.stop || record.heldPeerAbort) {
    if (!permitsStoppedPacket(record, state, entry.packet, prior)) return 'stopped';
    if ((record.stop && now > milliseconds(record.stop.cutoff)) ||
        record.submissions.some(item => item.expired)) return 'late';
  }
  if (!prior) record.submissions.push({ packetId, firstSubmitted: now, boxHash: sha256Hex(boxes[packetId]) });
  return null;
}

export function createBuyerJournal(account) {
  const { lifecycle, talk } = createTalkStore(account);
  const { accountId } = account;
  const withCapacity = account.withCapacityLock.bind(account);
  const withJob = account.withJobLock.bind(account);
  if (!text(accountId)) throw new TypeError('Buyer account required');
  const clock = createTalkClock({ wallMs: account.wallMs.bind(account), monotonicMs: account.monotonicMs.bind(account) });
  const active = new Map();

  async function write(record, create) {
    const { jobId, revision } = record;
    if (!create) record.revision = milliseconds(revision + 1);
    const result = create ? await talk.create(copy(record))
      : await talk.compareAndSwap(role, jobId, revision, copy(record));
    if (create && result.status === 'busy') return held('busy');
    if (result.status === 'stale' || result.status === 'conflict') {
      const current = await talk.load(role, jobId);
      if (current.status === 'missing') return held('missing');
      return held(current.status === 'ok' && validBuyerTalk(current.record, accountId, jobId) ? 'changed' : 'store');
    }
    if (result.status === 'missing') return held('missing');
    if (result.status !== (create ? 'created' : 'written') && !(create && result.status === 'existing')) {
      return held('store');
    }
    if (!same(result.record, record)) return held('store');
    if (result.status === 'existing') {
      advance(record, clock, true);
      return write(record, false);
    }
    return saved(record);
  }

  async function locked(jobId, request, stopped) {
    const { facts, revision, channelId, packetId } = request;
    const result = await talk.load(role, jobId);
    if (result.status === 'missing') {
      if (!facts || active.has(jobId)) return held('missing');
      const record = purchaseStop(initial(accountId, facts, clock.read(0)), stopped);
      if (record.lastClock < record.terms.preparedAt) return held('changed');
      if (record.lastClock > record.signBy) return held('late');
      active.set(jobId, false);
      const created = await write(record, true);
      if (created.ok) active.set(jobId, true);
      // Capacity was refused before INSERT. Keep the missing-row guard on uncertain writes.
      else if (created.code === 'busy') active.delete(jobId);
      return created;
    }
    if (!active.has(jobId)) active.set(jobId, false);
    if (result.status !== 'ok' || !validBuyerTalk(result.record, accountId, jobId)) return held('store');
    const record = purchaseStop(copy(result.record), stopped);
    if (facts && !same(initial(accountId, record, 0), initial(accountId, facts, 0))) return held('busy');
    advance(record, clock, !active.get(jobId));
    let refusal;
    if (channelId !== undefined || packetId !== undefined) {
      if (record.buyerStopped || record.heldAbort || record.abortDraft || record.ended) refusal = 'stopped';
      else if (record.paused) refusal = 'paused';
      else if ((record.terminalCause && !(packetId !== undefined && isFailureStop(record))) ||
          record.closedAt !== undefined || record.purchase ||
          ((record.stop || record.heldPeerAbort) && packetId === undefined)) refusal = 'stopped';
      else if (revision?.talk !== record.revision) {
        if (same(record.submissions, result.record.submissions)) return held('changed');
        refusal = 'changed';
      } else if (packetId !== undefined) refusal = await attempt(record, request, lifecycle, clock);
      else if (!text(channelId) || revision.lifecycle !== null) refusal = 'changed';
      else if (record.channelId !== undefined) {
        if (record.channelId !== channelId) refusal = 'changed';
      } else if (record.lastClock > record.signBy) refusal = 'late';
      else Object.assign(record, { channelId, openedAt: record.lastClock });
    }
    if (!same(record, result.record)) {
      const committed = await write(record, false);
      if (!committed.ok) return committed;
    }
    active.set(jobId, true);
    if (refusal) return held(refusal);
    if (packetId !== undefined) {
      const now = clock.read(record.lastClock);
      const item = record.submissions.find(entry => entry.packetId === packetId);
      if (now > request.cutoff || confirmationState(record, item, now, false) === 'expired') {
        record.lastClock = now;
        advance(record, clock, false);
        const committed = await write(record, false);
        return committed.ok ? held('late') : committed;
      }
    }
    return saved(record);
  }

  async function run(jobId, input) {
    try {
      if (!isCanonicalJobId(jobId)) return held('missing');
      const request = copy(input);
      const job = () => withJob(jobId, facts => locked(jobId, request, facts?.stopped));
      return await (request.facts ? withCapacity(job) : job());
    } catch (error) {
      return held(error instanceof RangeError ? 'changed' : 'store');
    }
  }

  return {
    start: facts => run(facts?.jobId, { facts }),
    checkpoint: jobId => run(jobId, {}),
    reserveChannel: (jobId, revision, channelId) => run(jobId, { revision, channelId }),
    recordSubmission: (jobId, revision, packetId, cutoff) => run(jobId, { revision, packetId, cutoff }),
  };
}
