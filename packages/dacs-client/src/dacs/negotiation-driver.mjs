import { withBuyerLock } from './negotiation-store.mjs';
import { negotiationChannelId } from './negotiation-core.mjs';
import { proposal, rangeDeadline } from './negotiation-agreement-time.mjs';
import { createBuyerAgreement } from './negotiation-agreement.mjs';
import { answer } from './negotiation-answer.mjs';
import { admission, same } from './negotiation-authority.mjs';
import { alignedStop, firstSubmitted, firstTurnDeadline, invalidTurnOwed, milliseconds, owedStop } from './negotiation-clock.mjs';
import { createNegotiationGate } from './negotiation-gate.mjs';
import { opening } from './negotiation-evidence.mjs';
import { reading, saveInput, settle, write } from './negotiation-inbox.mjs';
import { cutoff, history, hooks, reserved } from './negotiation-order.mjs';

const requireMethods = (object, names) => {
  if (!names.every(name => typeof object?.[name] === 'function')) throw new TypeError('Incomplete buyer runtime');
};
const revision = ({ talk, lifecycle }) => ({ talk: talk.revision, lifecycle: lifecycle?.revision ?? null });
const methods = ['open', 'receive', 'getStatus', 'applySavedProof', 'sendAbort', 'resumeOutbox',
  'sendOffer', 'sendCounter', 'sendReject', 'sendAccept'];
export const stopOwed = (talk, life, state, now, bumping = false) => {
  const aborts = state?.sent.filter(entry => entry.type === 'abort');
  const stop = bumping ? alignedStop(talk, life, aborts) : talk?.stop;
  const target = stop === talk?.stop ? talk : { ...talk, stop };
  if (!owedStop(target, life, { now, aborts })) return false;
  return stop.reason !== 'invalid-message' || invalidTurnOwed(life, stop, aborts);
};
const openingLimit = talk => {
  const entryLimit = !talk.channelId || talk.entry ? Math.min(talk.signBy, milliseconds(talk.entry.expiresAt)) : talk.signBy;
  return talk.channelId && talk.openedAt <= entryLimit ? firstTurnDeadline(talk) : entryLimit;
};

export function createBuyerDriver(host) {
  requireMethods(host, ['withJobLock', 'openRelay', 'readAdmission', 'verifyPrimary', 'mayBuyerSign']);
  requireMethods(host.clock, ['read']);
  requireMethods(host.journal, ['checkpoint', 'reserveChannel']);
  requireMethods(host.store.talk, ['compareAndSwap']);
  const raw = host.store.lifecycle;
  const stores = ['load', 'create', 'compareAndSwap'];
  requireMethods(raw, stores);
  const gate = createNegotiationGate(host);
  const create = host.createDurableRfqLifecycleClient;
  const running = new Set();

  function worker(jobId) {
    const lock = fn => withBuyerLock(host, jobId, fn);
    let wire;
    const attempted = new Set();
    function bind(bound, snapshot, active = false) {
      requireMethods({ create }, ['create']);
      requireMethods(bound, ['numberFloor', 'mayConfirmReply', 'firstArrival', 'firstSubmitted']);
      const store = active ? Object.fromEntries(stores.map(method => [method, (...args) => lock(facts => {
        snapshot = facts.talk;
        bound = hooks(snapshot, history(snapshot, facts.lifecycle));
        return raw[method](...args);
      })])) : raw;
      async function allow(facts, id, abort = false) {
        const { talk, lifecycle: life } = facts;
        const state = history(talk, life);
        const lower = state.pending.find(entry => !attempted.has(entry.packet.packetId));
        const live = await host.readAdmission(jobId);
        const now = reading(host, talk);
        if (!active || talk.heldAbort || talk.abortDraft || talk.ended || live?.ok !== true || admission(talk, live.value, host, jobId, now) || talk.paused ||
            talk.closedAt != null || reserved(talk, life) || (talk.stop?.displaced && !talk.heldPeerAbort) || life.failure ||
            (!id && state.queue.some(row => !abort || row.sequence <= (state.pending[0]?.sequence ?? Infinity))) || (id && talk.submissions.some(item => item.packetId === id && (item.proof || item.expired))) ||
            (abort && !talk.stop) ||
            (talk.stop && (!stopOwed(talk, life, state, now, abort) ||
              (!id && !abort) || (id && lower?.type !== 'abort' && firstSubmitted(talk, id) === null))) ||
            (facts.stopped && !talk.stop && !talk.heldPeerAbort) ||
            (!talk.stop && talk.terminalCause) || now > cutoff(talk, life, state.pending) ||
            (talk.heldPeerAbort && (!id || !talk.boxes[id] || lower?.type === 'abort' || firstSubmitted(talk, id) === null)) ||
            lower?.packet.packetId !== id) throw new Error('Buyer work held');
        if (id) attempted.add(id);
      }
      const transport = Object.fromEntries(['publish', 'reconcile'].map(method => [method, async packet => {
        // A lifecycle round can visit the lower packet again while reserving the stop.
        if (attempted.has(packet.packetId)) return { disposition: 'indeterminate', reason: 'waiting' };
        const allowed = await lock(async facts => {
          if (facts.talk.heldPeerAbort && history(facts.talk, facts.lifecycle).pending[0]?.packet.packetId !== packet.packetId) return false;
          await allow(facts, packet.packetId);
          return true;
        });
        if (!allowed) return { disposition: 'indeterminate', reason: 'waiting' };
        const result = await wire[method](packet);
        if (result.disposition === 'absent') attempted.delete(packet.packetId);
        if (result.disposition === 'acknowledged') {
          const proof = await lock(({ talk, lifecycle }) => {
            const { pending, queue } = history(talk, lifecycle);
            const first = pending[0];
            if (first?.packet.packetId !== packet.packetId || queue.some(row => row.sequence < first.sequence)) return null;
            return talk.submissions.find(item => item.packetId === packet.packetId)?.proof;
          });
          if (!proof?.receipt || proof.verifiedAt !== result.verifiedAt) return { disposition: 'indeterminate', reason: 'proof' };
        }
        return result;
      }]));
      const signer = gate.signers(jobId, { talk: snapshot.revision, lifecycle: null }, null);
      const client = create({ role: 'buyer', store, transport, nowMs: () => reading(host, snapshot), ...signer,
        ...Object.fromEntries(Object.keys(bound).map(name => [name, arg => bound[name](arg)])),
        async signChannelMessage(draft) {
          // A passive operation runs under the job lock and never signs.
          if (!active) throw new Error('Buyer work held');
          const current = await lock(async facts => {
            const abort = draft.message.type === 'abort';
            await allow(facts, undefined, abort);
            const { talk, lifecycle } = facts;
            const aborts = history(talk, lifecycle).sent.filter(entry => entry.type === 'abort');
            const nextStop = abort ? alignedStop(talk, lifecycle, aborts) : talk.stop;
            if (abort && nextStop !== talk.stop) {
              const next = { ...talk, stop: nextStop, lastClock: reading(host, talk) };
              await write(host, talk, next);
              facts.talk = next;
            }
            return gate.signers(jobId, revision(facts), abort ? facts.talk.stop : talk.review);
          });
          return current.signChannelMessage(draft);
        } });
      requireMethods(client, methods);
      return { client, transport };
    }

    const prepare = () => lock(({ talk, lifecycle }) => {
      if (talk.jobId !== jobId || (talk.lifecycleRevision != null && (!lifecycle || lifecycle.revision < talk.lifecycleRevision))) {
        throw new Error('Missing buyer state');
      }
      if (lifecycle && (lifecycle.jobId !== jobId || lifecycle.role !== 'buyer' || lifecycle.channelId !== talk.channelId ||
          !same(lifecycle.authority, talk.binding.authority) || negotiationChannelId({
            jobId, buyer: talk.binding.buyer, seller: talk.binding.seller, listingRef: talk.binding.authority.verifiedListing.pin,
            buyerNonce: lifecycle.buyerNonce, sellerNonce: lifecycle.sellerNonce,
          }) !== talk.channelId)) throw new Error('Different lifecycle');
      bind(hooks(talk, lifecycle ? history(talk, lifecycle) : { floor: 0, pending: [], queue: [] }), talk);
    });

    const agreement = createBuyerAgreement(host, jobId, gate, create, settled);
    const status = async () => agreement.recover(await settled());

    async function settled() {
      await prepare();
      const current = await host.journal.checkpoint(jobId);
      if (!current.ok) return current;
      return lock(async facts => {
        if (facts.lifecycle) return settle(host, facts, (options, talk) => bind(options, talk).client);
        const { talk } = facts;
        const now = reading(host, talk);
        const limit = openingLimit(talk);
        if (!talk.terminalCause && now > limit) {
          const code = limit === talk.signBy ? 'late' : 'timeout';
          await write(host, talk, { ...talk, lastClock: now, terminalCause: code });
          return { ok: false, code };
        }
        return { talk, limit };
      });
    }

    async function join() {
      const result = await wire.join(jobId);
      if (!result?.channelId) return result;
      const saved = await lock(facts => {
        return { ...opening(facts.talk, result), revision: revision(facts) };
      });
      if (await host.verifyPrimary(...saved.check) !== 'valid') return { ok: false, code: 'denied' };
      const expired = await lock(({ talk }) => reading(host, talk) > openingLimit(talk));
      if (expired) return status();
      const channel = await host.journal.reserveChannel(jobId, saved.revision, result.channelId);
      if (!channel.ok || !(await gate.talkAllowed(jobId)).ok) return channel.ok ? { ok: false, code: 'denied' } : channel;
      return lock(async ({ talk }) => {
        const limit = openingLimit(talk);
        const now = reading(host, talk);
        if (talk.openedAt > limit || now > limit) {
          const code = limit === talk.signBy ? 'late' : 'timeout';
          if (!talk.terminalCause) await write(host, talk, { ...talk, lastClock: now, terminalCause: code });
          return { ok: false, code };
        }
        if (talk.channelId !== result.channelId || talk.paused || talk.stop) return { ok: false, code: 'late' };
        const { client } = bind(hooks(talk, { floor: 0, pending: [], queue: [] }), talk);
        const opened = await client.open(saved.input);
        if (!['ready', 'duplicate'].includes(opened.status) || opened.record.channelId !== talk.channelId ||
            !same(opened.record.authority, talk.binding.authority)) return { ok: false, code: 'changed' };
        return { ok: true };
      });
    }

    async function receipts(talk) {
      for (const receipt of talk.receipts.filter(item => !item.label)) {
        let label;
        try {
          label = await wire.received(jobId, receipt.sequence, receipt.messageHash);
        } catch (error) {
          if (!talk.stop || talk.stop.displaced) throw error;
          continue;
        }
        await lock(async facts => {
          const next = structuredClone(facts.talk);
          next.receipts.find(item => item.messageHash === receipt.messageHash).label = label;
          next.lastClock = reading(host, next);
          await write(host, facts.talk, next);
        });
      }
    }

    async function drive(signal, request) {
      let current = await status();
      if (request && current.talk?.paused) return { ok: false, code: 'paused' };
      if (!current.talk || current.talk.paused || current.talk.heldAbort || current.talk.abortDraft || current.talk.ended || current.held || current.talk.closedAt != null) return current;
      if (!current.talk.stop && !current.talk.heldPeerAbort && !current.talk.terminalCause) {
        const result = await gate.talkAllowed(jobId);
        if (!result.ok) return result;
      }
      const { talk: saved, life: prior } = current;
      const validStop = Boolean(saved.stop) && stopOwed(saved, prior, current.state);
      if (!prior && (saved.terminalCause || saved.stop)) return current;
      if (((saved.stop && !validStop && !saved.heldPeerAbort) ||
           ((saved.terminalCause || prior?.failure || (prior && !['open', 'accepted'].includes(prior.session.status))) &&
            !validStop && !saved.heldPeerAbort)) && !saved.receipts?.some(item => !item.label)) return current;
      // After the acceptance a host needs its Agreement step before anything goes to the relay.
      if (prior?.session.status === 'accepted' && !saved.stop && !saved.heldPeerAbort && !saved.terminalCause && !prior.failure) {
        if (typeof host.directAgreement !== 'function') return { ok: false, code: 'runtime' };
        requireMethods(bind(hooks(saved, current.state), saved).client, ['startAgreement']);
      }
      wire ??= await host.openRelay(host, signal);
      requireMethods(wire, ['join', 'wait', 'received', 'publish', 'reconcile', 'close']);
      if (!current.life) {
        const result = await join();
        if (!result?.ok) return result;
        current = await status();
      }
      const { talk, state, life, held } = current;
      if (!life || held || talk.paused || talk.closedAt != null) return current;
      await receipts(talk);
      if (talk.stop?.reason === 'withdrawn' && !talk.stop.authorized) return current;
      const { client } = bind(hooks(talk, state), talk, true);
      const lower = state.pending[0];
      if (talk.heldPeerAbort && !talk.terminalCause && lower && lower.type !== 'abort') {
        const result = await client.resumeOutbox(jobId);
        const after = await status();
        if (after.life && !after.talk.paused && after.talk.closedAt == null) await receipts(after.talk);
        return result;
      }
      if (life.session.status === 'accepted' && !talk.stop && !talk.heldPeerAbort && !talk.terminalCause &&
          !life.failure && !state.pending.length && !state.queue.length) return agreement.drive(await settled(), wire);
      if (reserved(talk, life) || life.failure ||
          (talk.stop ? !stopOwed(talk, life, state) : Boolean(talk.terminalCause))) return current;
      const abortStarted = state.sent.some(entry => entry.type === 'abort') ||
        talk.slots?.some(slot => slot.kind === 'abort');
      const staleAbort = life.draft?.type === 'abort' && !talk.slots?.some(slot => slot.kind === 'abort') &&
        (life.draft.sequence <= life.session.lastSequence || life.draft.sentAt < life.session.awaitingSince);
      if (talk.stop && !abortStarted && (staleAbort || life.draft?.type !== 'abort')) {
        if (lower && !life.draft && (lower.type === 'abort' || firstSubmitted(talk, lower.packet.packetId) !== null)) {
          const retry = await client.resumeOutbox(jobId);
          if (!['ready', 'indeterminate'].includes(retry.status)) return retry;
        }
        if (reading(host, talk) > talk.stop.cutoff) return current;
        // The lifecycle alone drafts the stop for a wrong turn, when it resumes.
        const result = await (talk.stop.reason === 'invalid-message' ? client.resumeOutbox(jobId) : client.sendAbort(jobId, talk.stop.reason));
        if (result.reason === 'RFQ message has no number left') await lock(({ talk: before }) =>
          write(host, before, { ...before, terminalCause: 'channel-failure', stop: { ...before.stop, displaced: true } }));
        return result;
      }
      if (life.draft || state.pending.length) return client.resumeOutbox(jobId);
      if (talk.stop || talk.abortDraft || talk.heldPeerAbort || state.queue.length || life.session.status !== 'open') return current;
      return answer({ ...host, client }, jobId, request);
    }
    async function stage(input) {
      await prepare();
      return saveInput(host, lock, input);
    }
    async function run(signal, request) {
      if (running.has(jobId)) return { ok: false, code: 'busy' };
      running.add(jobId);
      try { return await drive(signal, request); } finally { running.delete(jobId); attempted.clear(); }
    }
    async function wait(signal) {
      const current = await status();
      if (!wire || current.limit == null || current.talk.paused) return current;
      const { talk } = current;
      const session = current.life?.session;
      const sent = current.life && proposal(current.life);
      const waitingOnSeller = session?.status === 'open' && session.expectedSender === talk.binding.seller;
      const sellerOpening = !current.life?.transcript.length && session?.initiator === 'seller' && waitingOnSeller;
      const scan = sellerOpening
        ? Math.min(talk.openedAt + talk.timeoutMs, session.startedAt + talk.timeoutMs)
        : (sent?.queuedAt ?? session?.awaitingSince) + talk.timeoutMs;
      const canScan = current.life?.transcript.length || sellerOpening;
      let wake = canScan && !current.state.pending.length && current.limit > scan && scan > talk.lastClock ? scan : current.limit + 1;
      const waitPlan = session?.status === 'accepted' && !talk.plan && !talk.stop && !talk.heldPeerAbort &&
        !talk.terminalCause && !current.life?.failure && !current.state?.pending.length &&
        talk.lastClock === talk.terms.preparedAt &&
        !rangeDeadline('buyer', talk.binding, talk.lastClock, talk.terms.deadlineSecAfterCommit) &&
        talk.terms.preparedAt + 1 <= current.limit;
      if (waitPlan) wake = Math.min(wake, talk.terms.preparedAt + 1);
      const input = await wire.wait(jobId, milliseconds(wake), signal);
      if (!input) return status();
      const decision = await stage(input);
      // The relay keeps every box. A saved message in a new box must not come first at each history read.
      if (decision === 'duplicate') wire?.repeated?.(input.label);
      return decision;
    }
    function close() {
      const current = wire;
      wire = undefined;
      return current?.close();
    }
    return { run, wait, status, stage, stop: agreement.withdraw, goOn: agreement.goOn,
      approveAgreement: agreement.approveAgreement, close };
  }
  return worker;
}
