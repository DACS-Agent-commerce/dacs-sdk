import { same } from './negotiation-authority.mjs';
import { alignedStop, firstSubmitted, invalidTurnOwed, milliseconds } from './negotiation-clock.mjs';
import { inspect, restore, stage } from './negotiation-evidence.mjs';
import { conflict, cutoff, ended, hooks, nextStep, reserved, stop } from './negotiation-order.mjs';

const check = result => {
  if (result.status !== 'written') throw new Error('Unconfirmed write');
};

export function reading(host, talk) {
  return Math.max(milliseconds(talk.lastClock), milliseconds(host.clock.read(talk.lastClock)));
}

export async function write(host, before, talk) {
  if (same(before, talk)) return;
  talk.revision = milliseconds(before.revision + 1);
  const result = await host.store.talk.compareAndSwap('buyer', talk.jobId, before.revision, structuredClone(talk));
  check(result);
  if (!same(result.record, talk)) throw new Error('Different talk');
}

export async function saveInput(host, lock, input) {
  async function save(facts, row) {
    const talk = structuredClone(facts.talk);
    talk.lastClock = reading(host, talk);
    const decision = stage(talk, facts.lifecycle, row);
    if (decision === 'duplicate') talk.lastClock = facts.talk.lastClock;
    if (decision === 'saved' || decision === 'duplicate') await write(host, facts.talk, talk);
    return decision;
  }
  const pending = await lock(facts => {
    if (!facts.lifecycle) return 'deferred';
    const row = inspect(facts, input, host.readNegotiationEnvelope);
    if (row.decision) return row.decision;
    if (!row.check) return save(facts, row);
    return { row, peer: structuredClone(facts.peer), channelId: facts.talk.channelId };
  });
  if (typeof pending === 'string') return pending;
  const { row, peer, channelId } = pending;
  const verdict = await host.verifyPrimary(...row.check);
  if (verdict !== 'valid') return verdict === 'invalid' ? 'fail' : 'indeterminate';
  delete row.check;
  return lock(facts => {
    if (!facts.lifecycle || facts.talk.channelId !== channelId || !facts.peer || !same(peer, facts.peer) ||
        !same(peer, facts.talk.peer)) return 'indeterminate';
    return save(facts, row);
  });
}

async function failContribution(host, talk, life) {
  const recordedAt = Math.max(talk.lastClock, life.updatedAt);
  const failure = { failureVersion: '1', class: 'aborted', reason: 'channel-failure', recordedAt };
  const next = { ...life, failure, revision: life.revision + 1, updatedAt: recordedAt };
  check(await host.store.lifecycle.compareAndSwap('buyer', talk.jobId, life.revision, next));
  return next;
}

// Called under the job lock. Passive operations on the lifecycle never enter the transport.
export async function settle(host, facts, bind) {
  let { talk, lifecycle: life } = facts;
  const { jobId } = talk;
  for (;;) {
    const before = talk;
    talk = structuredClone(before);
    talk.lastClock = reading(host, talk);
    talk.lifecycleRevision = life.revision;
    const state = restore(talk, life);
    const bound = hooks(talk, state);
    const step = nextStep(talk, life, state);
    const { row } = step;
    // The lifecycle takes a message that came in time at the latest at the end of its wait. Signing reads its own clock.
    const wait = cutoff(talk, life, state.pending);
    const client = bind(step.action === 'receive' && !bound.mayConfirmReply(row.messageHash)
      ? { ...bound, nowMs: () => Math.min(reading(host, talk), wait) } : bound, talk);
    const crossing = step.action === 'conflict' && row.conflict && talk.heldPeerAbort === row.packetId &&
      state.pending.some(item => item.type === 'abort' && item.sequence === row.sequence) &&
      (state.pending[0].type === 'abort' || firstSubmitted(talk, state.pending[0].packet.packetId) === null);
    if (crossing) talk.terminalCause = 'channel-failure';
    if (life.agreement?.finalized && talk.closedAt == null && !talk.terminalCause &&
        (facts.stopped || talk.stop || life.failure)) talk.terminalCause = 'stopped';
    const prior = talk.closedAt != null || talk.terminalCause || ended(life);
    const finishing = prior && talk.stop && !talk.stop.displaced && talk.closedAt == null && !life.failure;
    if (step.action === 'conflict' && !crossing) {
      conflict(talk, life, state, row, step.conflict);
    } else if (prior && !crossing && row) {
      row.done = true;
    } else if (step.action === 'duplicate') {
      row.done = true;
    } else if ((!prior || finishing) && step.action === 'end') {
      if (!prior) talk.terminalCause = step.cause;
      if (talk.stop) talk.stop.displaced = true;
    } else if (!prior && row?.type === 'abort' && reserved(talk, life) && (!life.agreement || life.agreement.finalized)) {
      talk.terminalCause = 'aborted';
      row.done = true;
    } else if (life.agreement?.finalized && row) {
      row.ignored = true;
      row.done = true;
    } else {
      const aborts = state.sent.filter(entry => entry.type === 'abort');
      if (talk.stop && talk.closedAt == null) talk.stop = alignedStop(talk, life, aborts);
      const stopSeq = talk.stop?.sequence ?? aborts[0]?.sequence ?? (life.draft?.type === 'abort' ? life.draft.sequence : state.floor + 100);
      const wrongEnding = invalidTurnOwed(life, { sequence: stopSeq }, aborts);
      if (life.wrongMessage && !talk.buyerStopped && !talk.terminalCause && talk.closedAt == null && (wrongEnding || talk.stop)) {
        stop(talk, life, state, 'invalid-message');
      }
      if (row?.type === 'reject' && row.reply !== null) {
        const proposal = bound.mayConfirmReply(row.messageHash) && ['offer', 'counter'].includes(state.pending[0]?.type)
          ? state.pending[0] : life.session.standingProposal;
        row.eligible &&= row.reply === proposal?.sequence;
      }
      await write(host, before, talk);
      if (prior && !crossing && !(finishing && step.action === 'confirm')) {
        if (talk.terminalCause === 'channel-failure' && life.agreement && !life.agreement.finalized && !life.failure) {
          life = await failContribution(host, talk, life);
          continue;
        }
        return { talk, life, state, limit: finishing ? step.limit : undefined };
      }
      if (step.action === 'wait' && !crossing) {
        if (life.agreement?.finalized) return { talk, life, state, limit: step.limit };
        const status = await client.getStatus(jobId);
        if (status.status !== 'ok') throw new Error('Missing lifecycle');
        if (status.record.revision === life.revision) return { talk, life, state, limit: step.limit };
        life = status.record;
        continue;
      }
      const result = step.action === 'confirm' ? await client.applySavedProof(jobId, step.id, step.proof)
        : await client.receive(row.packet);
      const limit = cutoff(talk, life, state.pending);
      const held = { talk, life, state, held: true, limit: !life.agreement && !talk.stop ? Math.min(limit, talk.signBy) : limit };
      if (result.status === 'indeterminate') return held;
      if (result.status === 'rejected' && !crossing && !result.record?.wrongMessage) {
        if (!row || !['negotiation.order_conflict', 'negotiation.number_conflict'].includes(result.code)) {
          return held;
        }
        const next = structuredClone(talk);
        conflict(next, life, state, next.incoming.find(item => item.packetId === row.packetId), { code: result.code });
        await write(host, talk, next);
        talk = next;
      }
      const loaded = await host.store.lifecycle.load('buyer', jobId);
      if (loaded.status !== 'ok') throw new Error('Missing lifecycle');
      if (loaded.record.revision === life.revision && (step.action === 'confirm' || crossing || !talk.terminalCause)) return held;
      life = loaded.record;
      continue;
    }
    await write(host, before, talk);
  }
}
