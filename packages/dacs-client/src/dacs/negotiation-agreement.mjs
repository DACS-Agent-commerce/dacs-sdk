import {
  canonicalDemosAgentPublicKey, buildNegotiationMessage, createFixedPriceAgreementSigningPlan, deriveRfqAgreement,
  finalizeFixedPriceAgreementContributions,
} from './negotiation-core.mjs';
import { decode, encode } from './negotiation-bytes.mjs';
import { withBuyerLock } from './negotiation-store.mjs';
import { admitRawJson, baseUnits, canonicalize } from '@kynesyslabs/dacs/canonical';
import { buyerWait, proposal, rangeDeadline } from './negotiation-agreement-time.mjs';
import { admission, same, signingTarget } from './negotiation-authority.mjs';
import { alignedStop, firstSubmitted, invalidTurnOwed, owedStop } from './negotiation-clock.mjs';
import { clearlyComplete } from './negotiation-evidence.mjs';
import { reading, write } from './negotiation-inbox.mjs';
import { cutoff, ended, history, hooks, reserved, stop } from './negotiation-order.mjs';
import { unconfirmed } from './negotiation-view.mjs';

const held = { ok: false, code: 'changed' };
const finalLimit = 16380;
const signaturePattern = /^[A-Za-z0-9_-]{85}[AQgw]$/;
const revision = ({ talk, life }) => ({ talk: talk.revision, lifecycle: life.revision });
const slot = talk => talk.slots?.find(item => item.kind === 'agreement');
const complete = talk => (talk.incoming ?? []).filter(row => row.kind === 'complete' && !row.done);
const deadline = (talk, at) => rangeDeadline('buyer', talk.binding, at, talk.terms.deadlineSecAfterCommit);
const approval = plan => ({ agreementHash: plan.agreementHash, generatedAt: plan.generatedAt });
const success = result => result?.ok === true && Object.keys(result).length === 2;

function fits(talk, draft) {
  const signatures = [talk.binding.buyer, talk.binding.seller]
    .map(party => ({ party, algorithm: 'ed25519', value: 'A'.repeat(86) }));
  const bytes = new TextEncoder().encode(canonicalize({
    directVersion: '1', channelId: talk.channelId, kind: 'complete',
    agreement: { ...draft, signatures },
  }));
  return bytes.length <= finalLimit;
}

const rowBytes = row => decode(row.message);
function isClearComplete(row) {
  try { return clearlyComplete(admitRawJson(rowBytes(row))); } catch { return false; }
}

function matches(talk, life, plan, generatedAt) {
  const local = createFixedPriceAgreementSigningPlan(deriveRfqAgreement({
    ...life.authority, session: life.session, generatedAt,
  }));
  const { price, deadline: end } = local.draft.terms;
  return same(plan, local) && end === deadline(talk, generatedAt) &&
    price.currency === 'DEM' && price.amount === life.session.agreed.amount &&
    BigInt(baseUnits(price.amount, 9)) <= BigInt(baseUnits(talk.limits.topPrice, 9));
}

function savedProposal(talk, life) {
  try {
    const { plan, contributions } = life.agreement ?? {};
    const entry = proposal(life);
    const saved = slot(talk);
    const sig = contributions?.[0]?.signature?.value;
    return Boolean(plan && sig && talk.plan && talk.agreementApproval && entry && entry.state !== 'rejected' &&
      saved?.signature?.length === 64 &&
      saved.jobId === talk.jobId && saved.channelId === talk.channelId && saved.signer === talk.binding.buyer &&
      saved.bytes === new TextDecoder().decode(Uint8Array.from(plan.signedBytes)) && same(saved.approval, talk.agreementApproval) &&
      same(talk.agreementApproval, approval(talk.plan)) && same(entry.packet?.plan, plan) &&
      same(entry.packet.buyerContribution, contributions[0]) &&
      encode(saved.signature) === sig &&
      talk.plan.agreementHash === plan.agreementHash && same(talk.plan.draft, plan.draft) &&
      (talk.limits.answerMode === 'rules' || talk.plan.approvedAgreementHash === plan.agreementHash) &&
      matches(talk, life, plan, talk.plan.generatedAt) && fits(talk, plan.draft));
  } catch { return false; }
}

// A lost turn leaves both a pending packet and an unconfirmed review. They describe the same
// send only when the saved signing slot binds that review to this exact submitted turn.
function reviewedTurn(talk, waiting) {
  const { packet, sequence, type } = waiting;
  if (talk.reviewResult !== 'unconfirmed' || talk.review?.sequence !== sequence - 1 ||
      !talk.boxes?.[packet.packetId] || firstSubmitted(talk, packet.packetId) === null) return false;
  try {
    const saved = talk.slots?.find(item => same(item.id, ['turn', sequence]));
    const { signature, ...unsigned } = admitRawJson(rowBytes(packet), { maxBytes: 4096 });
    return saved?.kind === type && saved.jobId === talk.jobId && saved.channelId === talk.channelId &&
      saved.signer === talk.binding.buyer && same(saved.approval, talk.review) &&
      saved.bytes === new TextDecoder().decode(buildNegotiationMessage(unsigned).signedBytes) &&
      saved.signature?.length === 64 && encode(saved.signature) === signature.value;
  } catch { return false; }
}

// The store counts every message without an answer as unclear, also the buyer's own signed Agreement that waits for the seller.
// Only that one saved proposal, or the one message that Go on names, may wait. Anything else without an answer still holds the talk.
function unclear({ talk, lifecycle: life, unclearMessage }, waiting) {
  if (unclearMessage === false) return false;
  if (unclearMessage !== true || !life) return true;
  const own = waiting ? life.outbox.find(entry => entry.packet.packetId === waiting.packet.packetId)
    : life.agreement && savedProposal(talk, life) && proposal(life);
  if (!own) return true;
  const remaining = waiting && reviewedTurn(talk, waiting) ? { ...talk, reviewResult: null } : talk;
  return unconfirmed({ talk: remaining, lifecycle: { ...life, outbox: life.outbox.filter(entry => entry !== own) } });
}

function rejectedProposal(lifecycle, next) {
  const before = proposal(lifecycle);
  const after = proposal(next);
  return Boolean(lifecycle.agreement && !lifecycle.agreement.finalized && !lifecycle.failure &&
    before && before.state !== 'rejected' && before.state !== 'acknowledged' &&
    after?.state === 'rejected' && same(after.packet, before.packet) &&
    same(next.agreement, lifecycle.agreement) && same(next.session, lifecycle.session) &&
    same(next.inboxPacketIds, lifecycle.inboxPacketIds) &&
    same(next.outbox.filter(entry => entry.packet.kind !== 'agreement-proposal'),
      lifecycle.outbox.filter(entry => entry.packet.kind !== 'agreement-proposal')) &&
    next.failure?.failureVersion === '1' && next.failure?.class === 'transport' &&
    next.failure?.packetId === after.packet.packetId);
}

export function createBuyerAgreement(host, jobId, gate, create, settle) {
  const lock = fn => withBuyerLock(host, jobId, fn);
  const raw = host.store.lifecycle;
  const direct = (op, input) => host.directAgreement(host, jobId, op, input);

  async function live(facts, passive = false) {
    const { talk, lifecycle: life } = facts;
    const state = history(talk, life);
    if (facts.limitsUnchanged !== true || facts.bothChecksPassed !== true || facts.sellerOnOwnList !== true ||
        ['committed', 'checking', 'paid', 'delivered'].includes(facts.payment) ||
        typeof host.directAgreement !== 'function' || talk.jobId !== jobId || life.session.status !== 'accepted' ||
        talk.purchase || talk.closedAt != null || talk.buyerStopped || talk.heldAbort || talk.abortDraft || talk.ended || talk.terminalCause || talk.stop || talk.heldPeerAbort ||
        facts.stopped !== false || unclear(facts) || life.failure || life.draft ||
        (!passive && talk.paused) || state.queue.length || state.pending.length) return false;
    const current = await host.readAdmission(jobId);
    const now = reading(host, talk);
    return success(current) && !admission(talk, current.value, host, jobId, now) && now <= buyerWait(talk, life).limit;
  }

  async function change(current, fields) {
    return lock(async facts => {
      const { talk, lifecycle: life } = facts;
      if (!fields.terminalCause && !await live(facts)) return held;
      if (!same(revision(current), revision({ talk, life }))) return held;
      await write(host, talk, { ...talk, ...fields, lastClock: reading(host, talk) });
      return { ok: true, value: null };
    });
  }

  async function withdraw() {
    return lock(async ({ talk, lifecycle: life }) => {
      if (talk.purchase) return held;
      if (talk.buyerStopped || talk.heldAbort || talk.abortDraft || talk.ended || talk.heldPeerAbort || talk.stop || talk.terminalCause || (life && ended(life))) return { ok: true, value: null };
      const next = { ...talk, lastClock: reading(host, talk) };
      if (life && talk.channelId && !reserved(talk, life) && !talk.heldPeerAbort) {
        stop(next, life, history(talk, life), 'withdrawn');
        // The same write marks the stop as the person's own. The key asks for this mark.
        if (next.stop) Object.assign(next.stop, { personal: true, authorized: !talk.paused });
      }
      if (!next.stop) next.terminalCause = 'stopped';
      await write(host, talk, next);
      return { ok: true, value: null };
    });
  }

  // A closed talk has only its adoption and its commitment left. The signing check, the saved boxes and the driver all refuse
  // a talk with `closedAt`, so clearing the pause opens nothing else.
  function closedDeal({ talk, lifecycle: life, stopped }) {
    const { closedAt, plan, purchase, operationId } = talk;
    return stopped === false && Number.isSafeInteger(closedAt) && closedAt <= talk.end && !talk.stop && !talk.terminalCause &&
      !talk.heldPeerAbort && Boolean(life.agreement?.finalized) && savedProposal(talk, life) &&
      (!purchase || same(purchase, { operationId, jobId, agreementHash: plan.agreementHash }));
  }

  async function goOn(expected) {
    return lock(async facts => {
      const { talk, lifecycle: life } = facts;
      if (talk.buyerStopped || talk.heldAbort || talk.abortDraft || talk.ended || !life || !Number.isSafeInteger(expected?.talk) || !Number.isSafeInteger(expected?.lifecycle) ||
          !same(expected, revision({ talk, life })) || !talk.paused || life.failure) return held;
      const closed = talk.closedAt != null || Boolean(talk.purchase);
      if (closed && !closedDeal(facts)) return held;
      if (talk.terminalCause && (talk.terminalCause !== 'channel-failure' || talk.stop?.reason !== 'channel-failure')) {
        return held;
      }
      if (facts.limitsUnchanged !== true || facts.bothChecksPassed !== true || facts.sellerOnOwnList !== true ||
          ['committed', 'checking', 'paid', 'delivered'].includes(facts.payment)) return held;
      const current = await host.readAdmission(jobId);
      const now = reading(host, talk);
      // Without a purchase the admission itself ends at talk.end. With one it ends with the session, for the commitment.
      if (!success(current) || admission(talk, current.value, host, jobId, now) || (!closed && now > talk.end)) return held;
      if (closed) {
        await write(host, talk, { ...talk, paused: false, lastClock: now });
        return { ok: true, value: null };
      }
      const state = history(talk, life);
      if (talk.submissions.some(item => item.expired &&
          !state.sent.some(entry => entry.packet.packetId === item.packetId && entry.state === 'acknowledged'))) {
        return held;
      }
      const aborts = state.sent.filter(entry => entry.type === 'abort');
      const stop = alignedStop(talk, life, aborts);
      const checkedTalk = stop === talk.stop ? talk : { ...talk, stop };
      const stopOk = Boolean(stop) &&
        owedStop(checkedTalk, life, { now, aborts, allowUnauthorized: facts.stopped === true || stop.personal === true }) &&
        (stop.reason !== 'invalid-message' || invalidTurnOwed(life, stop, aborts));
      if (talk.terminalCause && !stopOk) return held;
      const lower = state.pending[0];
      const repeatBox = Boolean(talk.heldPeerAbort && !talk.stop && lower && lower.type !== 'abort' &&
        talk.boxes?.[lower.packet.packetId] && firstSubmitted(talk, lower.packet.packetId) !== null &&
        now <= cutoff(talk, life, state.pending));
      if (talk.heldPeerAbort) {
        if (!repeatBox) return held;
      } else if (talk.stop) {
        if (!stopOk) return held;
      // Our own first message without a receipt is what Go on sends again, as saved. Its time is checked here.
      } else if (facts.stopped !== false || unclear(facts, lower?.type === 'abort' ? undefined : lower) ||
          !['open', 'accepted'].includes(life.session.status) || now > cutoff(talk, life, state.pending)) {
        return held;
      }
      const next = { ...talk, paused: false, lastClock: now };
      if (stop !== talk.stop) next.stop = stop;
      if (next.stop?.reason === 'withdrawn') next.stop = { ...next.stop, authorized: true };
      await write(host, talk, next);
      return { ok: true, value: null };
    });
  }

  function bind({ talk, life, state }, wire) {
    const expected = revision({ talk, life });
    const target = approval(talk.plan);
    // The durable lifecycle reserves an Agreement attempt before it calls the
    // signer. Only that one verified revision can advance the signing gate.
    const reserving = !life.agreement && life.agreementSigning === 'unattempted';
    const signers = gate.signers(jobId, reserving ? { ...expected, lifecycle: life.revision + 1 } : expected, target);
    const store = {
      load: (...args) => lock(() => raw.load(...args)), create: raw.create.bind(raw),
      compareAndSwap: (...args) => lock(async facts => {
        const { talk: saved, lifecycle } = facts;
        const next = args[3];
        if (reserving && !next.agreement && next.agreementSigning === 'reserved' && !lifecycle.agreement) {
          if (!same(lifecycle, life) || !same(saved, talk) || args[2] !== life.revision ||
              !Number.isSafeInteger(next.updatedAt) || next.updatedAt < life.updatedAt || next.updatedAt > reading(host, saved) ||
              !same(next, { ...life, agreementSigning: 'reserved', revision: life.revision + 1, updatedAt: next.updatedAt }) ||
              !await live(facts) || !signingTarget(facts, 'agreement', target, reading(host, saved))) {
            throw new Error('Agreement reservation held');
          }
          const result = await raw.compareAndSwap(...args);
          if (result.status === 'written' && same(result.record, next)) expected.lifecycle = next.revision;
          else if (result.status === 'written') throw new Error('Unconfirmed Agreement reservation');
          return result;
        }
        const allowed = savedProposal(saved, next) ||
          (lifecycle.agreement && savedProposal(saved, lifecycle) && rejectedProposal(lifecycle, next));
        if (!await live(facts) || args[2] !== lifecycle.revision || !same(saved.plan, talk.plan) ||
            !allowed) throw new Error('Agreement write held');
        if (!lifecycle.agreement) {
          const writes = slot(talk)?.signature ? 0 : slot(talk) ? 1 : 2;
          if (saved.revision !== expected.talk + writes || lifecycle.revision !== expected.lifecycle ||
              !signingTarget(facts, 'agreement', target, reading(host, saved))) throw new Error('Agreement signature held');
        } else if (next.agreement.finalized && !same(expected, revision({ talk: saved, life: lifecycle }))) {
          throw new Error('Agreement final held');
        }
        return raw.compareAndSwap(...args);
      }),
    };
    const transport = Object.fromEntries(['publish', 'reconcile'].map(method => [method, async packet => {
      const ready = wire && await lock(async facts => {
        const { talk: saved, lifecycle } = facts;
        return await live(facts) && !lifecycle.agreement.finalized && !complete(saved).some(isClearComplete) &&
          savedProposal(saved, lifecycle) && same(packet, proposal(lifecycle).packet);
      });
      const result = ready && await wire[method](packet);
      if (result && result.disposition !== 'acknowledged') return result;
      return { disposition: 'indeterminate', reason: 'Awaiting local Agreement closure' };
    }]));
    const client = create({ role: 'buyer', ...signers, store, transport, ...hooks(talk, state),
      nowMs: () => reading(host, talk) });
    if (typeof client.startAgreement !== 'function' || typeof client.applySavedProof !== 'function') {
      throw new TypeError('Incomplete Agreement runtime');
    }
    return client;
  }

  async function approveAgreement(expected, hash) {
    return lock(async facts => {
      const { talk, lifecycle: life } = facts;
      const { plan } = talk;
      if (!plan || plan.agreementHash !== hash || talk.limits.answerMode !== 'ask') return held;
      if (plan.approvedAgreementHash === hash) return { ok: true, value: null };
      if (!Number.isSafeInteger(expected?.talk) || !Number.isSafeInteger(expected?.lifecycle) ||
          !same(expected, revision({ talk, life })) || !await live(facts) || reserved(talk, life)) return held;
      await write(host, talk, { ...talk, plan: { ...plan, approvedAgreementHash: hash }, lastClock: reading(host, talk) });
      return { ok: true, value: null };
    });
  }

  async function drive(current, wire) {
    const { talk, life } = current;
    if (!life || current.held || typeof host.directAgreement !== 'function' || !await lock(live)) return held;
    if (!talk.plan) {
      if (reserved(talk, life)) return held;
      const generatedAt = reading(host, talk);
      if (!deadline(talk, generatedAt)) return { ...current, sentence: 'Waiting to prepare the Agreement.' };
      let result;
      try { result = await direct('plan', { generatedAt }); } catch { return held; }
      if (!success(result)) return held;
      let matched;
      try { matched = matches(talk, life, result.value, generatedAt); } catch { return held; }
      if (!matched) return held;
      if (!fits(talk, result.value.draft)) return { ok: false, code: 'size' };
      const { draft, agreementHash } = result.value;
      const plan = { generatedAt, draft, agreementHash };
      const until = buyerWait({ ...talk, plan }, life).limit;
      if (reading(host, talk) > until) return held;
      const saved = await change(current, { plan: { ...plan, approvalUntil: until } });
      if (!saved.ok) return saved;
      current = await settle();
    }
    if (!current.talk || !current.life || current.talk.terminalCause || current.held) {
      return current.talk?.terminalCause ? current : held;
    }
    const { plan } = current.talk;
    if (current.talk.limits.answerMode === 'ask' && !plan.approvedAgreementHash) return current;
    if (!await lock(live)) return held;
    const client = bind(current, wire);
    if (current.life.agreement) {
      if (current.life.agreement.finalized || complete(current.talk).some(isClearComplete)) return held;
      return client.resumeOutbox(jobId);
    }
    return client.startAgreement(jobId, { generatedAt: plan.generatedAt, approvedAgreementHash: plan.agreementHash });
  }

  async function mismatch(current) {
    await change(current, { terminalCause: 'agreement' });
    return settle();
  }

  async function dropRows(current, packetIds) {
    return lock(async facts => {
      const { talk, lifecycle: life } = facts;
      if (!same(revision(current), revision({ talk, life })) ||
          !await live(facts, !!life.agreement?.finalized)) return false;
      const now = reading(host, talk);
      if (now > buyerWait(talk, life).limit) return false;
      const next = structuredClone(talk);
      let changed = false;
      for (const packetId of packetIds) {
        const row = next.incoming?.find(item => item.packetId === packetId && !item.done);
        if (!row) continue;
        row.done = true;
        changed = true;
      }
      if (!changed) return false;
      await write(host, talk, { ...next, lastClock: now });
      return true;
    });
  }

  async function sellerInvalid(talk, plan, contribution) {
    if (contribution?.role !== 'seller' || contribution.planHash !== plan.planHash ||
        contribution.party !== talk.binding.seller || contribution.signature?.party !== talk.binding.seller ||
        contribution.signature?.algorithm !== 'ed25519' ||
        !signaturePattern.test(contribution.signature?.value ?? '')) return true;
    const key = canonicalDemosAgentPublicKey(talk.binding.seller);
    if (!key) return false;
    try {
      const verdict = await lock(() => host.verifyPrimary(key, Uint8Array.from(plan.signedBytes), contribution.signature.value));
      return verdict === 'invalid';
    } catch { return false; }
  }

  async function recover(current) {
    let { talk, life } = current;
    if (!talk?.plan || !life?.agreement || current.held || talk.terminalCause || life.failure) return current;
    if (talk.closedAt != null) return current;
    const rows = complete(talk);
    if (!rows.length || !await lock(facts => live(facts, !!life.agreement?.finalized))) return current;
    if (!savedProposal(talk, life)) return held;
    const dropped = [];
    let head;
    for (const row of rows) {
      if (isClearComplete(row)) { head = row; break; }
      dropped.push(row.packetId);
    }
    if (dropped.length) {
      const ok = await dropRows(current, dropped);
      current = await settle();
      if (!ok || !head) return current;
      ({ talk, life } = current);
      if (!talk?.plan || !life?.agreement || current.held || talk.terminalCause || life.failure) return current;
      if (talk.closedAt != null) return current;
      if (complete(talk)[0]?.packetId !== head.packetId) return current;
      if (!await lock(facts => live(facts, !!life.agreement?.finalized))) return current;
      if (!savedProposal(talk, life)) return held;
    }
    const { finalized, contributions, plan } = life.agreement;
    let result;
    try { result = await direct('decode', { kind: 'complete', bytes: rowBytes(head), label: head.label, observedAt: head.observedAt }); } catch { return held; }
    if (!success(result) || result.refusalOnly) return result?.code === 'agreement' ? mismatch(current) : held;
    const packet = result.value;
    if (packet.kind !== 'agreement-contribution' || packet.jobId !== jobId || packet.channelId !== talk.channelId ||
        packet.sender !== talk.binding.seller || packet.recipient !== talk.binding.buyer) {
      return mismatch(current);
    }
    if (!finalized) {
      const response = await bind(current).receive(packet);
      if (response.status === 'rejected') {
        if (response.code === 'negotiation.turn_late' || response.record?.failure || response.record?.agreement?.finalized) {
          return held;
        }
        return await sellerInvalid(talk, plan, packet.sellerContribution) ? mismatch(current) : held;
      }
      const saved = await settle();
      return saved.life?.agreement?.finalized ? recover(saved) : saved;
    }
    if (!life.inboxPacketIds.includes(packet.packetId) || !same(contributions[1], packet.sellerContribution)) return mismatch(current);
    let verified;
    try {
      verified = await finalizeFixedPriceAgreementContributions(plan, contributions,
        input => gate.verifyAgreementContribution(jobId, input));
    } catch { return held; }
    if (!same(verified, finalized)) return mismatch(current);
    await lock(async facts => {
      const saved = facts.talk;
      if (!same(saved, talk) || !same(facts.lifecycle, life) || !await live(facts, true)) return;
      const now = reading(host, saved);
      if (now > buyerWait(saved, life).limit) return;
      const next = structuredClone(saved);
      const row = next.incoming?.find(item => item.packetId === head.packetId && !item.done);
      if (row) row.done = true;
      await write(host, saved, { ...next, lastClock: now, closedAt: now });
    });
    return settle();
  }

  return { drive, recover, withdraw, goOn, approveAgreement };
}
