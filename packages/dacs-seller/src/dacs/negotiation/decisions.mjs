import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { canonicalize } from '@kynesyslabs/dacs/canonical';
import { deriveRfqPriceBand, validateRfqProposal } from '@kynesyslabs/dacs/negotiate';
import { kitOperationAdmitted } from '../../kit-operation-guard.mjs';
import { parseTurnPacket } from './order.mjs';
import { acceptedOffer, acceptedOpening, checkSellerOpening, checkTurn, isOpenQuestion, offerReview } from './policy.mjs';

const OPENING_QUESTION = 'What price do you want to offer?';

const invalid = { ok: false, code: 'invalid' };
const changed = { ok: false, code: 'changed' };
const held = { ok: false, code: 'missing' };
const accepted = { ok: true };
const isOwnStop = row => row.terminalCause === 'stopped' && row.stopped === true;
const abortSlots = row => Object.entries(row.signatureSlots ?? {})
  .filter(([name, slot]) => name.startsWith('turn:') && slot?.target?.type === 'abort');
const hasSignedAbort = row => {
  const slots = abortSlots(row);
  return slots.length > 1 || slots.some(([, slot]) => slot.signature !== undefined);
};
// A stop names the buyer's message it follows, or nothing. The name must be one the saved talk holds.
const followsBuyer = ({ refs, sequence }, { transcript, session }) => refs === undefined ||
  (same(refs, { repliesTo: refs?.repliesTo }) && refs.repliesTo < sequence && transcript.some(entry => {
    if (entry.sequence !== refs.repliesTo) return false;
    const { sender, type } = JSON.parse(Buffer.from(entry.message, 'base64url').toString('utf8'));
    return sender === session.buyer.primaryClaim && !['abort', 'reject'].includes(type);
  }));
const isWithdrawnDraft = (record, talk) => {
  const { draft } = record;
  if (!draft || typeof draft !== 'object' || draft.type !== 'abort' ||
      draft.canonicalChannelMessageVersion !== '1' || draft.body?.rfqBodyVersion !== '1' ||
      draft.body?.reason !== 'withdrawn' || !followsBuyer(draft, record) ||
      !Number.isSafeInteger(draft.sequence) || draft.sequence <= 0 ||
      !Number.isSafeInteger(draft.sentAt) || draft.sentAt < 0 ||
      draft.sequence !== record.numberGiven || draft.channelId !== record.channelId ||
      draft.sender !== record.session.seller.primaryClaim) return false;
  const slots = abortSlots(talk);
  if (slots.length === 0) return true;
  if (slots.length !== 1) return false;
  const [name, slot] = slots[0];
  return name === 'turn:' + draft.sequence && slot.signature === undefined &&
    slot.signer === record.session.seller.primaryClaim && same(slot.target, draft) &&
    slot.approval?.action === 'abort' && slot.approval.sequence === draft.sequence &&
    slot.approval.reason === 'withdrawn';
};
const hasFinishedAbort = record => !Array.isArray(record.outbox) || record.outbox.some(entry =>
  ['acknowledged', 'rejected'].includes(entry?.state) && parseTurnPacket(entry.packet)?.unsigned.type === 'abort');
const clockWithinB = (host, talk) => {
  const now = host.nowMs();
  return Number.isSafeInteger(now) && Number.isSafeInteger(talk.lastClock) && now >= talk.lastClock &&
    Number.isSafeInteger(talk.B) && now <= talk.B;
};
async function canSendAbort(host, jobId, talk, record, signed) {
  try {
    if (typeof host.nowMs !== 'function' || typeof host.live !== 'function' || !clockWithinB(host, talk)) return false;
    if (await host.live(jobId, talk, record) !== true) return false;
    if (signed && (typeof host.terminalAllowed !== 'function' || await host.terminalAllowed(jobId, 'turn') !== true)) {
      return false;
    }
    return clockWithinB(host, talk);
  } catch {
    return false;
  }
};
const decline = reason => ({ action: 'decline', reason: reason ?? 'unspecified' });
const normalized = answer => answer?.action === 'decline' && answer.reason === undefined
  ? { ...answer, reason: 'unspecified' } : answer;
const persisted = value => JSON.parse(canonicalize(value));
const textOf = bytes => typeof bytes === 'string' ? bytes : Buffer.from(bytes ?? []).toString();

class StoreError extends Error {}
class StaleRevision extends Error {}

function failure(error) {
  if (error instanceof StaleRevision) return changed;
  return error instanceof StoreError ? { ok: false, code: 'store' } : held;
}

async function access(operation) {
  let result;
  try {
    result = await operation();
  } catch {
    throw new StoreError();
  }
  if (!result || result.status === 'corrupt' || result.status === 'unavailable') throw new StoreError();
  return result;
}

async function load(store, jobId) {
  const result = await access(() => store.load('seller', jobId));
  if (result.status !== 'ok' || result.record.jobId !== jobId) throw new Error('Missing job');
  return result.record;
}

// Called under the host's job lock. live checks both revisions, pending endings and Stop.
async function context(host, jobId, action) {
  const { store, rules, lifecycle } = host;
  let talk = await load(store.talk, jobId);
  const prior = action && talk.consumed?.find(entry => entry.action.decisionId === action.decisionId);
  if (prior && !same(action, prior.action)) return { result: changed };
  if (prior && (action.kind !== 'decline' || !isOwnStop(talk) ||
      talk.reviewTarget?.decisionId !== action.decisionId)) return { result: prior.result };
  const record = await load(store.lifecycle, jobId);
  const { session, agreementProposal } = record;
  const required = [host.readSettings, host.live, host.talkAllowed, host.nowMs, host.deadlineOf, host.directAgreement, host.proposalBytes,
    host.reserveAgreement, rules.answerOffer, rules.checkAnswer, lifecycle.sendCounter, lifecycle.sendAccept,
    lifecycle.sendReject, lifecycle.sendAbort, lifecycle.receive, store.talk.compareAndSwap];
  if (!required.every(fn => typeof fn === 'function') || !rules.SELLER_SENTENCES) return { result: held };
  const readSettings = async () => persisted(await access(() => host.readSettings(jobId)));
  const settings = await readSettings();
  if (!settings) return { result: held };
  if (!Number.isSafeInteger(talk.B) || !Number.isSafeInteger(session.timeoutMs)) return { result: held };
  const expiresAt = Math.min(talk.B, agreementProposal
    ? agreementProposal.arrivedAt + session.timeoutMs : host.deadlineOf(record));
  const lastSignAt = talk.B - session.timeoutMs - 30_000;

  function inTime(start = 0, end = expiresAt) {
    const now = host.nowMs();
    return Number.isSafeInteger(now) && now >= talk.lastClock && now >= start &&
      Number.isSafeInteger(end) && now <= end && Number.isSafeInteger(expiresAt) && now <= expiresAt;
  }

  function mayAnswer(action, draft) {
    const end = action === 'decline' ? expiresAt : Math.min(expiresAt, lastSignAt);
    if (draft && (!Number.isSafeInteger(draft.sentAt) || draft.sentAt < 0 || draft.sentAt > end)) return false;
    return inTime(0, end);
  }

  async function live(snapshot = talk) {
    if (snapshot.stopped || snapshot.paused !== false || snapshot.closedAt != null || snapshot.purchase || record.failure || record.agreement ||
        snapshot.signatureSlots?.abort || abortSlots(snapshot).length > 0 || record.draft?.type === 'abort' ||
        record.outbox.some(entry => ['pending', 'indeterminate'].includes(entry.state)) ||
        snapshot.terminalCause ||
        await host.talkAllowed(jobId) !== true || await host.live(jobId, snapshot, record) !== true ||
        !same(settings, await readSettings())) return false;
    return inTime(snapshot.lastClock);
  }

  async function save(patch) {
    if (!await live()) return false;
    const next = { ...talk, ...patch, revision: talk.revision + 1 };
    const result = await access(() => store.talk.compareAndSwap('seller', jobId, talk.revision, next));
    if (result.status === 'stale') throw new StaleRevision();
    if (result.status !== 'written') return false;
    if (!same(result.record, next)) throw new StoreError();
    talk = result.record;
    if (isOwnStop(patch)) return true;
    return live();
  }

  if (isOwnStop(talk)) {
    if (prior) {
      return { result: await withdraw({ talk, record, host, jobId, save }, action) };
    }
    return { host, jobId, rules, record, talk, settings, fresh: false, current: talk.reviewTarget, live, save, publish: () => held };
  }
  if (!await live()) return { result: prior?.result ?? held };
  if (!talk.terminalCause && (!same(settings, talk.settings) || !talk.settingsRevision)) {
    const reconsider = talk.reviewTarget?.hash ?? talk.reconsider ?? null;
    if (!await save({ settings, settingsRevision: randomUUID(), reviewTarget: null, reconsider })) return { result: held };
  }
  const { revision, settingsRevision, reviewTarget: current } = talk;
  const target = { settingsRevision, lifecycleRevision: record.revision, expiresAt };
  const kept = current && current.settingsRevision === settingsRevision &&
    current.lifecycleRevision === record.revision && current.expiresAt === expiresAt;
  const fresh = kept && (current.revision === revision || isOpenQuestion(current));
  // A person's approved answer that was not sent before the next save. It is saved again, not asked again.
  const approved = kept && !fresh && current.source === 'person' && current.approved === true && Boolean(current.answer);
  if (action && (!fresh || action.decisionId !== current.decisionId)) return { result: changed };

  async function publish(fields, result) {
    const reviewTarget = { ...fields, ...target, revision: talk.revision + 1, decisionId: randomUUID() };
    const patch = { reviewTarget };
    if (reviewTarget.answer) patch.answerReview = reviewTarget;
    if (action?.kind === 'suggest') patch.suggestedHash = reviewTarget.hash;
    if (result) patch.consumed = [...(talk.consumed ?? []), { action, result }];
    if (!await save(patch)) return held;
    return result ?? reviewTarget;
  }

  // Only other entries of the talk moved on. The question keeps its ID, and the person's answer to it stays.
  async function renew() {
    const reviewTarget = { ...current, revision: talk.revision + 1 };
    return await save({ reviewTarget, ...(reviewTarget.answer && { answerReview: reviewTarget }) }) ? reviewTarget : held;
  }
  return { host, jobId, rules, record, talk, settings, fresh, kept, approved, current, live, save, publish, renew, lastSignAt, inTime, mayAnswer };
}

async function answer(ctx, action) {
  const { rules, record, talk, current, settings, fresh, kept, publish, renew } = ctx;
  if (record.draft || talk.terminalCause) return held;
  const base = offerReview(rules, record, settings);
  if (!base.input) return base;
  if (!action) {
    if (fresh && current.hash === base.hash) return current;
    if (kept && current.code && current.hash === base.hash && same(current.input, base.input)) return renew();
    if (talk.reconsider === base.hash) {
      return publish({ ...base, code: base.code ?? 'ask_mode', answer: null, source: null, requiresPerson: true });
    }
    return publish(base);
  }
  if (current.hash !== base.hash || !same(current.input, base.input)) return changed;
  if (action.kind === 'suggest') {
    if (talk.suggestedHash === base.hash || !base.answer || current.code || current.source === 'person') return changed;
    return publish(offerReview(rules, record, settings, normalized(action.candidate)));
  }
  if (current.approved || !current.code || !['answer', 'decline'].includes(action.kind)) return changed;
  const choice = action.kind === 'decline' ? decline(action.reason) : normalized(action.answer);
  const selected = { ...current, answer: choice, source: 'person', approved: true };
  delete selected.refused;
  const result = checkTurn(rules, record, settings, selected);
  return publish(result.ok === true ? selected : { ...current, refused: result.code }, result);
}

async function withdraw(ctx, action) {
  const { record, host, jobId, save } = ctx;
  let { talk } = ctx;
  const patch = { terminalCause: 'stopped', stopped: true };
  if (action) patch.consumed = [...(talk.consumed ?? []), { action, result: accepted }];
  if (!talk.terminalCause) {
    if (!await save(patch)) return held;
    talk = { ...talk, ...patch, revision: talk.revision + 1 };
  } else if (!isOwnStop(talk)) {
    return held;
  }
  if (!talk.signatureSlots?.agreement && !talk.agreementApproval && !talk.signatureSlots?.abort &&
      talk.closedAt == null && !talk.purchase && !record.failure && !record.agreement &&
      talk.paused === false && ['open', 'accepted'].includes(record.session.status) &&
      !hasFinishedAbort(record)) {
    const slots = abortSlots(talk);
    const signed = hasSignedAbort(talk);
    const mayRetry = signed
      ? slots.length === 1 && slots[0][1].signature !== undefined && slots[0][1].target?.body?.reason === 'withdrawn'
      : (record.draft?.type !== 'abort' && slots.length === 0) || isWithdrawnDraft(record, talk);
    if (mayRetry && await canSendAbort(host, jobId, talk, record, signed)) {
      const result = await host.lifecycle.sendAbort(jobId, 'withdrawn');
      if (result.status !== 'ready' && result.status !== 'duplicate') return held;
    }
  }
  return action ? accepted : held;
}

function openingRange(record) {
  const { minimum, maximum } = deriveRfqPriceBand(record.session.pricing);
  if (minimum.currency !== 'DEM' || maximum.currency !== 'DEM') return null;
  return { lower: minimum.amount, upper: maximum.amount };
}

async function opening(ctx, action) {
  const { record, talk, current, settings, fresh, publish } = ctx;
  const { session } = record;
  if (session.initiator !== 'seller' || session.turnCount !== 0 || session.status !== 'open' ||
      session.expectedSender !== session.seller.primaryClaim || record.transcript.length !== 0 ||
      record.draft) return held;
  if (isOwnStop(talk)) return withdraw(ctx);
  if (talk.terminalCause) return held;
  let range;
  try { range = openingRange(record); } catch { return held; }
  if (!range) return held;
  const sameOpening = current?.hash === null && current.sequence === 0 && same(current.input, { range, settings });
  const auto = checkSellerOpening(range, settings);
  if (!action) {
    if (sameOpening && current.approved === true && current.answer?.action === 'offer') {
      if (fresh) return current;
      if (ctx.approved) return ctx.renew();
    }
    if (auto.ok) {
      if (fresh && sameOpening && current.answer?.action === 'offer' && current.answer.amount === auto.value) return current;
      return publish({ sequence: 0, hash: null, input: { range, settings },
        answer: { action: 'offer', amount: auto.value }, source: 'rules', approved: false });
    }
    if (auto.code === 'changed') return changed;
    if (fresh && sameOpening && current.code === 'ask' && !current.answer) return current;
    return publish({ sequence: 0, hash: null, input: { range, settings }, code: 'ask',
      question: OPENING_QUESTION, answer: null, source: null, requiresPerson: true });
  }
  if (!sameOpening) return changed;
  if (action.kind === 'decline') return withdraw(ctx, action);
  if (action.kind !== 'answer' || current.approved || auto.code === 'changed') return changed;
  const hasOffer = action.answer && typeof action.answer === 'object' && !Array.isArray(action.answer)
    && action.answer.action === 'offer'
    && Object.getOwnPropertySymbols(action.answer).length === 0
    && Object.keys(action.answer).every(k => k === 'action' || k === 'amount');
  const amount = hasOffer ? action.answer.amount : (action.answer === undefined ? action.amount : null);
  const checked = checkSellerOpening(range, settings, amount === undefined ? null : amount);
  if (!checked.ok) {
    return checked.code === 'changed' ? changed : publish(current, checked);
  }
  return publish({ sequence: 0, hash: null, input: { range, settings },
    answer: { action: 'offer', amount: checked.value }, source: 'person', approved: true }, accepted);
}

async function agreement(ctx, agreed, action, permission) {
  const { host, jobId, record, rules, settings, talk, current, fresh, kept, live, publish } = ctx;
  if (record.session.status !== 'accepted') return held;
  if (isOwnStop(talk)) return withdraw(ctx);
  const saved = talk.answerReview;
  const directOpen = record.session.initiator === 'seller' && record.session.turnCount === 1 &&
    record.session.standingProposal?.proposer === record.session.seller.primaryClaim;
  const unchanged = saved?.settingsRevision === talk.settingsRevision;
  const timely = time => Number.isSafeInteger(time) && time >= 0 && time <= ctx.lastSignAt;
  let source;
  let check;
  if (directOpen) {
    const verified = acceptedOpening(record, settings, agreed, saved);
    if (!verified || !Number.isSafeInteger(ctx.lastSignAt)
        || !timely(verified.proposalSentAt) || !timely(verified.acceptSentAt)) return { ok: false, code: 'agreement' };
    if (unchanged && !same(saved.input.settings, settings)) return changed;
    if (verified.manual.code === 'rule_below_lowest') return withdraw(ctx);
    if (verified.manual.code === 'changed' || !verified.manual.ok) return held;
    source = unchanged && saved.source === 'rules' && verified.auto.ok && verified.auto.value === agreed.amount
      ? 'rules' : 'person';
    check = () => verified.manual;
  } else {
    const { proposalSentAt, acceptSentAt, ...input } = acceptedOffer(rules, record, agreed, saved) ?? {};
    if (!Number.isSafeInteger(ctx.lastSignAt) || !timely(proposalSentAt) || !timely(acceptSentAt)) {
      return { ok: false, code: 'agreement' };
    }
    if (unchanged && !same(saved.input.settings, settings)) return changed;
    source = unchanged ? saved.source : 'person';
    check = () => rules.checkAnswer({ ...input, settings, source, answer: { action: 'accept' } });
    const verdict = check();
    if (verdict.code === 'rule_below_lowest') return withdraw(ctx);
    if (verdict.ok !== true) return held;
  }
  const proposal = record.agreementProposal;
  if (!proposal) return held;
  const { packet, arrivedAt } = proposal;
  const { agreementHash, draft: { generatedAt } } = packet.plan;
  const approval = { agreementHash, generatedAt };
  const slot = talk.signatureSlots.agreement;
  const matchesSlot = savedSlot => same(savedSlot?.target, approval) && same(savedSlot.approval, approval) &&
    savedSlot.signer === record.session.seller.primaryClaim && savedSlot.domain === packet.plan.separator &&
    textOf(savedSlot.bytes) === textOf(packet.plan.signedBytes);
  if ((slot || talk.agreementApproval) && (!same(approval, talk.agreementApproval) || !matchesSlot(slot))) return changed;
  const bytes = await host.proposalBytes(packet.packetId);
  if (!bytes || !await live()) return held;
  const decoded = await host.directAgreement(host, jobId, 'decode', bytes);
  if (!decoded || decoded.refusalOnly || !await live()) return held;
  const plan = await host.directAgreement(host, jobId, 'plan', { generatedAt });
  if (!plan || !await live()) return held;
  const sessionEnd = talk.B + 30 * 60_000;
  if (!same(decoded, packet) || !same(plan, packet.plan) || packet.jobId !== jobId ||
      typeof plan.separator !== 'string' || !plan.separator || !Array.isArray(plan.signedBytes) || !plan.signedBytes.length ||
      !Number.isSafeInteger(sessionEnd) || !Number.isSafeInteger(plan.draft.terms.deadline) ||
      sessionEnd >= plan.draft.terms.deadline ||
      packet.channelId !== record.channelId || packet.kind !== 'agreement-proposal' ||
      packet.sender !== record.session.buyer.primaryClaim || packet.recipient !== record.session.seller.primaryClaim ||
      !Number.isSafeInteger(arrivedAt) || arrivedAt < 0 || !Number.isSafeInteger(generatedAt) || generatedAt < 0 ||
      generatedAt > ctx.lastSignAt || Math.abs(generatedAt - arrivedAt) > 600000) return { ok: false, code: 'agreement' };
  if (!ctx.inTime(generatedAt)) return ctx.inTime() ? { ok: false, state: 'waiting' } : held;

  const fields = { sequence: agreed.sequence, hash: agreed.messageHash, packetId: packet.packetId, approval, source };
  const reserved = slot && current?.approved && current.settingsRevision === talk.settingsRevision;
  // The person's approval of exactly this draft stays when only the clock or another entry was saved since, also after a restart.
  const exact = (fresh || reserved || (kept && current.approved)) && current.hash === fields.hash && current.packetId === fields.packetId &&
    current.sequence === fields.sequence && same(current.approval, approval);
  if (action) {
    if (!exact || current.approved) return changed;
    if (action.kind === 'decline') return withdraw(ctx, action);
    if (action.kind !== 'approveAgreement' || action.agreementHash !== agreementHash) return changed;
    const result = await publish({ ...fields, approved: true }, accepted);
    if (result.ok === true && ctx.inTime(generatedAt)) await host.lifecycle.receive(packet);
    return result;
  }
  if (source === 'person' && !(exact && current.approved)) return exact ? current : publish(fields);
  if (!permission || check().ok !== true || !ctx.inTime(generatedAt)) return held;
  const intent = { revision: talk.revision, lifecycleRevision: record.revision, settingsRevision: talk.settingsRevision,
    source, approval, plan };
  if (await host.reserveAgreement(jobId, intent) !== true) return held;
  const updated = await load(host.store.talk, jobId);
  return same(updated.agreementApproval, approval) && matchesSlot(updated.signatureSlots.agreement) &&
    updated.settingsRevision === talk.settingsRevision && !updated.terminalCause && await live(updated) && ctx.inTime(generatedAt);
}

async function decide(host, jobId, action) {
  const ctx = await context(host, jobId, action);
  if (ctx.result) return ctx.result;
  if (isOwnStop(ctx.talk)) return action ? held : withdraw(ctx);
  const { session } = ctx.record;
  if (session.status === 'accepted') return agreement(ctx, session.agreed, action, false);
  if (session.initiator === 'seller' && session.turnCount === 0) return opening(ctx, action);
  if (!action && ctx.approved && session.status === 'open' && !ctx.record.draft) return ctx.renew();
  return answer(ctx, action);
}

export async function review(host, jobId, action, view) {
  if (!kitOperationAdmitted()) return { ok: false, code: 'kit_operation_guard_off' };
  let decision;
  if (action !== undefined) {
    try {
      decision = persisted(action);
    } catch {
      return invalid;
    }
    if (typeof decision?.kind !== 'string' || (decision.kind === 'suggest' && decision.candidate === undefined)) return invalid;
  }
  let result;
  try {
    result = await decide(host, jobId, decision);
  } catch (error) {
    result = failure(error);
  }
  return decision?.kind === 'suggest' ? { sentence: 'Your suggestion was noted.', view } : result;
}

export async function sendAnswer(host, jobId, decisionId) {
  if (!kitOperationAdmitted()) return { ok: false, code: 'kit_operation_guard_off' };
  try {
    const ctx = await context(host, jobId);
    if (ctx.result) return ctx.result;
    const { record, fresh, talk, current } = ctx;
    if (!fresh || current.decisionId !== decisionId || record.draft || talk.terminalCause ||
        !current.answer || !same(talk.answerReview, current)) return changed;
    const { answer: choice } = current;
    if (choice.action === 'offer') {
      const now = ctx.host.nowMs();
      if (record.session.initiator !== 'seller' || record.session.turnCount !== 0 ||
          record.session.status !== 'open' || record.session.expectedSender !== record.session.seller.primaryClaim ||
          record.transcript.length !== 0 || record.session.lastSequence !== 0 ||
          typeof host.lifecycle.sendOffer !== 'function') return changed;
      if (!Number.isSafeInteger(now) || now < talk.lastClock || !Number.isSafeInteger(talk.B) ||
          !Number.isSafeInteger(record.session.timeoutMs) || now > talk.B - record.session.timeoutMs - 30_000) return held;
      const range = openingRange(record);
      const verdict = range && checkSellerOpening(range, ctx.settings, current.source === 'person' ? choice.amount : undefined);
      if (!verdict?.ok) return verdict ?? changed;
      if (verdict.value !== choice.amount) return changed;
      const proposal = { rfqProposalVersion: '1', price: { amount: choice.amount, currency: 'DEM' } };
      try { validateRfqProposal(proposal, record.session.pricing); } catch { return changed; }
      return await host.lifecycle.sendOffer(jobId, proposal);
    }
    const result = checkTurn(ctx.rules, record, ctx.settings, current);
    if (result.ok !== true) return result;
    if (!ctx.mayAnswer(choice.action)) return changed;
    if (choice.action === 'accept') return await host.lifecycle.sendAccept(jobId);
    if (choice.action === 'decline') return await host.lifecycle.sendReject(jobId, choice.reason);
    if (choice.action === 'counter') return await host.lifecycle.sendCounter(jobId,
      { rfqProposalVersion: '1', price: { amount: choice.amount, currency: 'DEM' } });
    return changed;
  } catch (error) {
    return failure(error);
  }
}

// Called under the host's job lock, once the talk holds the operator's Stop as its end. That end stands whether or not the
// one stop message may still go out. A number and a signature that are saved already are used again.
export async function sendStop(host, jobId) {
  if (!kitOperationAdmitted()) return { ok: false, code: 'kit_operation_guard_off' };
  try {
    const talk = await load(host.store.talk, jobId), record = await load(host.store.lifecycle, jobId);
    return isOwnStop(talk) ? await withdraw({ talk, record, host, jobId }) : held;
  } catch (error) {
    return failure(error);
  }
}

// The lifecycle saves the numbered draft in the next revision before asking the signer. A draft that could not be signed at once
// is shown again; the talk's own revision may have moved on by then, as it does with every save of the clock.
export async function maySignAnswer(host, jobId, decisionId, draft) {
  try {
    const ctx = await context(host, jobId);
    if (ctx.result) return false;
    const { record, talk, current, settings, rules, mayAnswer } = ctx;
    if (!current?.answer || current.decisionId !== decisionId || talk.terminalCause ||
        !(talk.revision >= current.revision) || record.revision !== current.lifecycleRevision + 1 ||
        current.settingsRevision !== talk.settingsRevision || !same(talk.answerReview, current) ||
        !same(draft, record.draft) || draft.sequence !== record.numberGiven || draft.channelId !== record.channelId ||
        talk.staged?.some(packet => parseTurnPacket(packet)?.unsigned.sequence === draft.sequence) ||
        draft.sender !== record.session.seller.primaryClaim) return false;
    if (current.answer.action === 'offer') {
      const now = ctx.host.nowMs();
      if (record.session.initiator !== 'seller' || record.session.turnCount !== 0 ||
          record.session.status !== 'open' || record.session.expectedSender !== record.session.seller.primaryClaim ||
          record.transcript.length !== 0 || record.session.lastSequence !== 0 ||
          !Number.isSafeInteger(now) || now < talk.lastClock || !Number.isSafeInteger(talk.B) ||
          !Number.isSafeInteger(record.session.timeoutMs) || now > talk.B - record.session.timeoutMs - 30_000 ||
          !Number.isSafeInteger(draft.sentAt) || draft.sentAt < 0 || draft.sentAt > talk.B - record.session.timeoutMs - 30_000 ||
          draft.type !== 'offer' || draft.refs !== undefined ||
          !same(draft.body, { rfqBodyVersion: '1', price: { amount: current.answer.amount, currency: 'DEM' } })) return false;
      const range = openingRange(record);
      const verdict = range && checkSellerOpening(range, settings, current.source === 'person' ? current.answer.amount : undefined);
      return verdict?.ok === true && verdict.value === current.answer.amount;
    }
    if (draft.refs?.repliesTo !== current.sequence) return false;
    const { action, amount, reason } = current.answer;
    const body = action === 'counter' ? { price: { amount, currency: 'DEM' } }
      : action === 'accept' ? { acceptedSequence: current.sequence } : { reason };
    return draft.type === (action === 'decline' ? 'reject' : action) &&
      same(draft.body, { rfqBodyVersion: '1', ...body }) && checkTurn(rules, record, settings, current).ok === true &&
      mayAnswer(action, draft);
  } catch {
    return false;
  }
}

// Bind host and jobId once. The lifecycle supplies only its accepted terms.
export async function mayCosign(host, jobId, agreed) {
  try {
    const ctx = await context(host, jobId);
    if (ctx.result) return false;
    if (isOwnStop(ctx.talk)) {
      await withdraw(ctx);
      return false;
    }
    return await agreement(ctx, agreed, undefined, true) === true;
  } catch {
    return false;
  }
}
