import { randomUUID } from 'node:crypto';
import { canonicalize, signedBytes } from '@kynesyslabs/dacs';
import { createDurableRfqLifecycleClient, deadlineOf } from '@kynesyslabs/dacs/negotiate';
import { readIncomingTurn, readReceipt } from '@kynesyslabs/dacs/wire';
import { outdatedTalkActions, pendingTalkAction, readStop, stopRequested } from '../../cli/talk-requests.mjs';
import * as rules from '../negotiation-rules.mjs';
import { createAgreementReader, endEvidence, signedByClaim, verifyAgreementContribution, verifySavedAgreement } from './agreement-step.mjs';
import { safeTime } from './clock.mjs';
import { createClosedDeal } from './closed-deal.mjs';
import { contextOf, createTalkConnection, followStore, hash, keyOf, member, signatureOf } from './connection.mjs';
import { mayCosign, maySignAnswer, review, sendAnswer, sendStop } from './decisions.mjs';
import { lastReceipt, lastStop } from './last-receipt.mjs';
import { buildFourHooks, parseTurnPacket } from './order.mjs';
import { isOpenQuestion } from './policy.mjs';
import { recoverTalkJob } from './recovery.mjs';
import { createTalkScheduler } from './scheduler.mjs';
import { ownTurnLimit, pendingTurnsOf } from './wait-end.mjs';
import { createTalkWorker } from './worker.mjs';

const ok = value => ({ ok: true, value });
const refuse = code => ({ ok: false, code });
const none = () => false;
const over = row => row.terminalCause !== undefined || Boolean(row.purchase);
const closed = row => !over(row) && row.closedAt !== undefined;
const ended = row => over(row) || row.closedAt !== undefined;
const STOP_REASONS = ['withdrawn', 'timeout', 'channel-failure', 'invalid-message', 'unspecified'];

function openingSigned({ signature, ...unsigned }, claim) {
  return signature?.signer === claim && signature.algorithm === 'ed25519' && signedByClaim(claim, signedBytes('dacs-x-rfq-open:v1:', hash(unsigned)), signature.value);
}
// The seller's worker for its talks. `current(jobId)` holds the saved facts of the checks; until it answers, nothing is
// signed or sent. An answer is signed at most once: its number and bytes are reserved in the talk first.
export function createTalkAnswers({ account, relay, chainIdentity, node, settings, wall, ports, talk, lifecycle, authority, runtime, stopped, signal, deal, capabilityOf }) {
  const { rows, lives } = followStore({ talk, lifecycle }), jobs = new Map(), unread = new Map();
  let last = 0;
  // The talk's time, by the same rule as the places: it never runs back while this process lives.
  const now = () => safeTime(wall()) ? last = Math.max(last, wall(), Math.floor(performance.timeOrigin + performance.now())) : NaN;
  const startWall = now(), clock = { wall, startWall, elapsed: () => now() - startWall, setTimer: setTimeout, clearTimer: clearTimeout };
  const talkAllowed = id => authority().talkAllowed(id), terminalAllowed = (id, kind) => authority().terminalAllowed(id, kind);
  function current(jobId) {
    const facts = ports.current?.(jobId, { explainDenial: true }), row = rows.get(jobId);
    if (stopped() || !row) return refuse('runtime');
    if (facts?.ok === false && ['denied', 'unknown'].includes(facts.code)) {
      return { ...refuse(facts.code), reason: facts.reason, ...(facts.checkEnded && { checkEnded: true }) };
    }
    if (facts?.ok !== true) return refuse('runtime');
    // The operator's Stop counts from the moment its file is there: at every decision, at the key and before each send.
    const stop = row.terminalCause === undefined && stopRequested(talk.directoryOf(jobId)) && { stop: true };
    return ok({ revision: { talk: row.revision, lifecycle: lives.get(jobId)?.revision ?? null }, socket: connection.socketOf(jobId), settings, settingsRevision: row.settingsRevision, ...facts.value, ...stop });
  }
  const agreement = createAgreementReader({ talk, lifecycle, now, talkAllowed, readAuthority: id => current(id).value?.authority, readEnds: id => ports.readEnds?.(id) ?? null });
  // What may be signed is read from the saved talk alone: the entry, the draft opening, a message taken, the decided answer and
  // the one checked proposal, for which `intent` holds the decision until its slot is saved.
  function authorize(row, life, kind) {
    const permit = (approval, through) => ok({ approval, through }), denied = refuse('denied'), { action, timestamp } = connection.socketOf(row.jobId) ?? {};
    if (kind === 'entry') return permit({ entryHash: hash(row.entry.unsigned) }, row.entry.unsigned.expiresAt);
    if (kind === 'opening') return permit({ openingHash: hash(row.openings.seller.unsigned) }, row.entry.unsigned.expiresAt);
    if (kind === 'proof') return action ? permit({ action, timestamp }, row.B) : denied;
    if (kind === 'receipt') {
      const target = jobs.get(row.jobId)?.receipt, taken = row.processedMessages?.find(item => item.sequence === target?.sequence && item.messageHash === target.messageHash);
      return taken?.eligibleReceipt === true ? permit(target, row.B) : denied;
    }
    if (kind === 'agreement' && life?.agreementProposal) {
      const { packet: { plan }, arrivedAt } = life.agreementProposal, target = { generatedAt: plan.draft.generatedAt, agreementHash: plan.agreementHash };
      const decided = row.agreementApproval ?? jobs.get(row.jobId)?.intent;
      return decided && canonicalize(decided) === canonicalize(target) ? permit(target, Math.min(arrivedAt + life.session.timeoutMs, row.B)) : denied;
    }
    if (kind !== 'turn' || !life?.draft) return denied;
    const { type, sequence, body } = life.draft, { answer, settingsRevision, expiresAt, code, approved } = row.answerReview ?? {};
    const price = type === 'accept' ? life.session.standingProposal?.price : body.price;
    const approval = { action: type, sequence, ...(price && { price }), ...(body.reason && { reason: body.reason }) };
    if (type === 'abort') {
      const due = { withdrawn: row.terminalCause === 'stopped', 'channel-failure': Boolean(row.contradictions?.length), 'invalid-message': Boolean(life.wrongMessage) };
      return due[body.reason] === true ? permit(approval, row.B) : denied;
    }
    const chosen = answer?.action === 'decline' ? type === 'reject' && answer.reason === body.reason : answer?.action === type && (type === 'accept' || answer.amount === body.price?.amount);
    if (!chosen || (code && !approved) || settingsRevision !== row.settingsRevision) return denied;
    return permit(approval, Math.min(expiresAt, type === 'reject' ? row.B : row.B - life.session.timeoutMs - 30_000));
  }
  // Only a revision that moved in between is asked again. The saved slot keeps one signature for each number.
  async function sign(jobId, kind, bytes, approval, use = 'maySellerSign', again = 2) {
    const revision = { talk: rows.get(jobId)?.revision, lifecycle: lives.get(jobId)?.revision ?? null };
    const signed = await authority()[use](jobId, revision, kind, Buffer.from(bytes), approval);
    return signed.code === 'changed' && again > 0 ? sign(jobId, kind, bytes, approval, use, again - 1) : signed;
  }
  // What has arrived and is not taken yet holds the closing back. It counts first: the loop may take it within this call.
  const count = (id, by) => unread.set(id, Math.max(0, (unread.get(id) ?? 0) + by));
  function push(id, input) {
    count(id, 1);
    const queued = runtime().push(id, input);
    if (!queued.ok) count(id, -1);
    return queued;
  }
  const connection = createTalkConnection({ account, relay, chainIdentity, node, wall, now, talk, rows, sign, signal, push,
    wake: id => runtime().wake(id), allowed: id => talkAllowed(id) || terminalAllowed(id, 'proof') });
  function verifyTurn(row, _record, packet, parsed) {
    if (!parsed) return null;
    const { sender, type, body } = parsed.unsigned, { buyer, seller } = row.binding, peerAbort = type === 'abort';
    const read = readIncomingTurn(Buffer.from(packet.message, 'base64url'), row.channelId, [member(buyer), member(seller)]);
    return { authenticated: read.decision === 'pass' && sender === buyer, reflected: sender === seller, peerAbort, firstReadVerdict: read.decision, verifiedAt: now(),
      abortWellFormed: !peerAbort || (read.refs !== 'unreadable' && STOP_REASONS.includes(body?.reason)) };
  }
  function verifyReceipt({ jobId, channelId, binding: { buyer, seller } }, _record, { bytes }) {
    const { sequence, messageHash } = JSON.parse(Buffer.from(bytes).toString()), target = { channelId, sequence, messageHash };
    const { decision, verifiedAt } = readReceipt(bytes, target, { peer: buyer, nowMs: now, opening: { ...member(buyer), channelId },
      current: () => ({ ...member(buyer), revoked: current(jobId).value?.revoked ?? null }) });
    return { ...target, verdict: decision, receiver: seller, signer: buyer, verifiedAt };
  }
  function verifyOpening(row, buyerOpening, sellerOpening) {
    const { buyer, seller } = row.binding, valid = openingSigned(buyerOpening, buyer) && openingSigned(sellerOpening, seller);
    return valid ? { ok: true, peerKey: keyOf(buyer), algorithm: 'ed25519', contextHash: contextOf(row) } : refuse('proof');
  }
  const hooksOf = jobId => buildFourHooks({ jobId, getRow: id => rows.get(id), getRecord: id => lives.get(id), verifyFirstRead(messageHash) {
    const row = rows.get(jobId), record = lives.get(jobId), first = row?.first?.[messageHash];
    const own = pendingTurnsOf(record).find(item => item.seq === first?.repliesTo), limit = own && ownTurnLimit(row, record, own.entry);
    return { verdict: first?.verdict, inTime: safeTime(limit?.submitted) && first.sequence > first.repliesTo && first.verifiedAt >= limit.submitted && first.verifiedAt <= limit.cutoff };
  } });
  function clientOf(jobId) {
    const job = jobs.get(jobId), { seller } = rows.get(jobId).binding, later = { disposition: 'indeterminate', reason: 'sent by the talk timer' };
    if (job.client) return job.client;
    const client = createDurableRfqLifecycleClient({ role: 'seller', store: lifecycle, nowMs: now, ...hooksOf(jobId),
      // The timer stamps and sends saved messages. Only a stop that ends the talk is passed on from here.
      transport: { reconcile: async () => later, async publish(packet) {
        if (parseTurnPacket(packet)?.unsigned.type === 'abort') job.out.set(packet.packetId, { bytes: Buffer.from(packet.message, 'base64url') });
        return later;
      } },
      async signChannelMessage({ message, signedBytes: bytes }) {
        const { signatureSlots, answerReview } = rows.get(jobId);
        const decided = message.type === 'abort' || signatureSlots['turn:' + message.sequence]?.signature !== undefined
          || await maySignAnswer(decider(jobId), jobId, answerReview?.decisionId, message);
        const permit = decided ? authorize(rows.get(jobId), lives.get(jobId), 'turn') : refuse('denied');
        const signed = permit.ok ? await sign(jobId, 'turn', bytes, permit.value.approval) : permit;
        if (!signed.ok) throw new Error(signed.code);
        return signatureOf(seller, signed.value);
      },
      // The slot was saved by mayCosign. A repeat gets the signature that this slot holds, and never one for another text.
      agreementSigner: { party: seller, algorithm: 'ed25519', async sign(bytes) {
        const signed = await sign(jobId, 'agreement', bytes, rows.get(jobId).agreementApproval);
        if (!signed.ok) throw new Error(signed.code);
        return signed.value;
      } }, verifyAgreementContribution, mayCosign: agreed => mayCosign(decider(jobId), jobId, agreed) });
    // The talk keeps the checked receipt beside its time. The lifecycle takes the time alone.
    return job.client = { ...client, applySavedProof: (id, packetId, { disposition, verifiedAt, ...rest }) => client.applySavedProof(id, packetId, disposition ? { disposition, verifiedAt } : rest) };
  }
  const decider = jobId => ({ store: { talk, lifecycle }, rules, lifecycle: clientOf(jobId), readSettings: () => settings, nowMs: now, deadlineOf, directAgreement: agreement.decide, talkAllowed, terminalAllowed,
    proposalBytes: packetId => agreement.proposalBytes(rows.get(jobId), packetId),
    async reserveAgreement(id, { approval, plan }) {
      const job = jobs.get(id);
      job.intent = approval;
      try { return (await sign(id, 'agreement', plan.signedBytes, approval, 'reserveAgreement')).ok === true; } finally { job.intent = null; }
    },
    live: (id, row, record) => rows.get(id)?.revision === row.revision && lives.get(id)?.revision === record.revision
      && current(id).value?.stop === false && !row.heldAbort && !row.contradictions?.length });
  const made = createTalkWorker({ ...clock, now, talk, lifecycle, deadlineOf, verifyOpening, verifyReceipt, verifyTurn, talkAllowed, maySellerSign: sign, directAgreement: agreement.receive,
    relay: { join: connection.join, received: async (jobId, sequence, messageHash) => jobs.get(jobId).out.set(messageHash, { target: { channelId: rows.get(jobId).channelId, sequence, messageHash } }) },
    createLifecycleClient: ({ jobId }) => clientOf(jobId), verifyAgreementContribution, mayCosign: none, onError() {} });
  if (!made.ok) throw new Error('seller negotiation unavailable');
  const closedDeal = createClosedDeal({ deal, capabilities: capabilityOf, talk, lifecycle, rows, lives, connection, clock, now, current, talkAllowed, verifyTurn, ingest: made.value.ingest });
  // The same message may go out again after 5 seconds, then after 15, then every 30.
  function later({ tries }, id) {
    const round = tries.get(id)?.round ?? 0;
    tries.set(id, { round: round + 1, at: now() + [5_000, 15_000, 30_000][Math.min(round, 2)] });
  }
  function schedulerOf(jobId, job) {
    if (job.scheduler && !job.scheduler.signal.aborted) return job.scheduler;
    const hooks = hooksOf(jobId), { receive, applySavedProof } = clientOf(jobId);
    const envelope = packet => { const { unsigned, messageHash } = parseTurnPacket(packet); return { ...unsigned, messageHash }; };
    return job.scheduler = createTalkScheduler({ ...clock, jobId, talk, withJob: talk.withJob, deadlineOf, signal: job.signal, onError: () => runtime().wake(jobId), receive, applySavedProof,
      async readLocked(row) {
        const { record = null } = await lifecycle.load('seller', jobId);
        return { ...hooks, record, envelope, timeoutMs: record?.session.timeoutMs, issuedAt: row.entry?.issuedAt, heldAbort: row.heldAbort, proposalId: row.proposalId ?? null,
          waiting: (row.staged ?? []).filter(item => item.kind === 'turn').map(item => envelope(item).sequence), commitmentWork: Boolean(row.commitmentRequest || row.commitmentIntent || row.purchase),
          firstRead: id => row.first?.[id] ?? null, proofFor: id => row.proofs?.[id] ?? null, mayRetry: ({ packetId = 'draft' }) => connection.ready(jobId) && !(now() < job.tries.get(packetId)?.at) };
      },
      withSubmission: (row, id, at) => ({ ...row, submissions: { ...row.submissions, [id]: at } }),
      async attempt({ packetId = 'draft', message }) {
        later(job, packetId);
        if (!message) return talk.withJob(jobId, () => clientOf(jobId).resumeOutbox(jobId));
        return { status: 'indeterminate', reason: (await connection.send(jobId, Buffer.from(message, 'base64url'))).code ?? 'sent' };
      } }).value;
  }
  const load = jobId => talk.withJob(jobId, async () => {
    const { status, record } = await talk.load('seller', jobId), life = await lifecycle.load('seller', jobId);
    return status === 'ok' && ['ok', 'missing'].includes(life.status) ? record : null;
  });
  // The operator's Stop ends the talk in its own record before anything else happens to it. A closed talk and one with another
  // end keep theirs. A Stop that can't be read throws: the talk is held and nothing is decided.
  const applyStop = (jobId, denied = null) => talk.withJob(jobId, async () => {
    const row = await load(jobId);
    if (!row || ended(row) || (!denied && !await readStop(talk.directoryOf(jobId), jobId, true))) return row;
    const stop = denied ? { kind: 'access-denied', checkEnded: denied.checkEnded === true } : { kind: 'operator-stop' };
    const next = { ...row, stopped: true, terminalCause: 'stopped', evidence: [...(row.evidence ?? []), stop],
      revision: row.revision + 1, lastClock: Math.max(row.lastClock, now()) };
    return (await talk.compareAndSwap('seller', jobId, row.revision, next)).status === 'written' ? rows.get(jobId) : null;
  });
  const signStop = jobId => talk.withJob(jobId, () => sendStop({ ...decider(jobId), live: (id, row, record) => rows.get(id)?.revision === row.revision
    && lives.get(id)?.revision === record.revision && current(id).ok }, jobId));
  // A numbered draft gets the signature its slot already holds, or its first one while the decision still stands.
  async function restart(jobId, job) {
    if (lives.get(jobId)?.draft) await talk.withJob(jobId, () => clientOf(jobId).resumeOutbox(jobId));
    if (job.recovered) return true;
    const { receive, applySavedProof } = clientOf(jobId), stopNow = id => current(id).value?.stop;
    const recovered = await recoverTalkJob({ ...clock, talk, lifecycle, verifyTurn, readStop: stopNow, verifyFinal: verifySavedAgreement, verifyEndEvidence: endEvidence, receive, applySavedProof }, jobId), row = rows.get(jobId);
    if (!recovered.ok || !row) return false;
    // Changed settings void a decision that has not been signed. The question is asked again.
    if (!ended(row) && canonicalize(row.settings) !== canonicalize(settings)) {
      const next = { ...row, settings, settingsRevision: randomUUID(), reviewTarget: null, reconsider: row.reviewTarget?.hash ?? row.reconsider ?? null, revision: row.revision + 1, lastClock: Math.max(row.lastClock, now()) };
      if ((await talk.compareAndSwap('seller', jobId, row.revision, next)).status !== 'written') return false;
    }
    return job.recovered = true;
  }
  // The lifecycle record of an open talk is made once, from the parties of the saved checks.
  async function openRecord(jobId) {
    const { authority: parties } = current(jobId).value ?? {}, { channelId, buyerNonce, sellerNonce } = rows.get(jobId);
    if (lives.get(jobId) || !parties) return lives.has(jobId);
    return (await talk.withJob(jobId, () => clientOf(jobId).open({ ...parties, jobId, buyerNonce, sellerNonce }))).record?.channelId === channelId;
  }
  // The rules answer at once. Any other answer waits for a person, whose approval is saved in the talk.
  const answer = (jobId, approvedOnly) => talk.withJob(jobId, async () => {
    const row = await load(jobId), record = lives.get(jobId), host = decider(jobId);
    if (!row || ended(row) || row.stopped || record?.draft || record?.session.status !== 'open' || record.session.expectedSender !== row.binding.seller
      || pendingTurnsOf(record).length || row.staged?.some(item => item.kind === 'turn') || (approvedOnly && !row.reviewTarget?.approved)) return false;
    const decided = await review(host, jobId);
    return Boolean(decided?.answer && (!decided.code || decided.approved)) && (await sendAnswer(host, jobId, decided.decisionId))?.record !== undefined;
  });
  const asked = ({ reviewTarget: target, revision }) => Boolean(target?.code) && !target.approved && target.revision === revision;
  // The buyer's proposal: check it, let the rules or a person decide, sign once, save the final and then the closing time.
  async function agree(jobId) {
    if (ended(rows.get(jobId))) return;
    for (const input of lives.get(jobId)?.agreementProposal ? [] : agreement.waiting(rows.get(jobId))) await made.value.ingest(jobId, input);
    const { agreementProposal: proposal, agreement: signed } = lives.get(jobId) ?? {};
    if (proposal && !signed && !ended(rows.get(jobId))) await talk.withJob(jobId, () => clientOf(jobId).receive(proposal.packet));
    if (lives.get(jobId)?.agreement?.finalized && !unread.get(jobId) && current(jobId).value?.stop === false) await made.value.markClosed(jobId);
  }
  // The operator's saved answer to the open question, an offer or the exact Agreement shown, is judged once. One save keeps the
  // verdict beside the question, so a restart goes on from there. An answer to an older question is recorded as refused, and the
  // operator reads why. True once one is taken.
  const takeAnswer = jobId => talk.withJob(jobId, async () => {
    let row = await load(jobId);
    if (!row || ended(row) || !(asked(row) || (row.reviewTarget && isOpenQuestion(row.reviewTarget)))) return false;
    const directory = talk.directoryOf(jobId), outdated = await outdatedTalkActions(directory, row);
    if (outdated.length) {
      const revision = row.revision + 1, consumed = [...(row.consumed ?? []), ...outdated.map(action => ({ action, result: refuse('changed') }))];
      const next = { ...row, consumed, reviewTarget: { ...row.reviewTarget, refused: 'changed', revision }, revision, lastClock: Math.max(row.lastClock, now()) };
      if ((await talk.compareAndSwap('seller', jobId, row.revision, next)).status !== 'written') return false;
      row = rows.get(jobId);
    }
    const action = await pendingTalkAction(directory, row, lives.get(jobId), now());
    return Boolean(action) && action.kind !== 'stop' && (await review(decider(jobId), jobId, action)).ok === true;
  });
  async function flush(jobId, job) {
    for (const [id, { target, bytes }] of job.out) {
      const unsigned = { channelReceiptVersion: '1', ...target, receiver: rows.get(jobId).binding.seller };
      job.receipt = target;
      const signed = target && await sign(jobId, 'receipt', signedBytes('dacs-channel-receipt:v1:', hash(unsigned)), target);
      const content = bytes ?? (signed.ok && Buffer.from(canonicalize({ ...unsigned, signature: signatureOf(unsigned.receiver, signed.value) })));
      if (!content || !(await connection.send(jobId, content)).ok) continue;
      job.out.delete(id);
      later(job, id);
    }
  }
  const owed = jobId => lastReceipt(rows.get(jobId), lives.get(jobId), now()) ?? lastStop(rows.get(jobId), lives.get(jobId), now());
  // Sends the receipt for the buyer's last message, or our own stop, again while it is owed. The saved bytes are read back.
  // Only a stop without a signature is signed here, once. The buyer's receipt for it is saved and ends the repeat.
  async function repeat(jobId, job, input) {
    if (!owed(jobId)) return false;
    await connection.scan(jobId);
    if (owed(jobId)?.bytes === null) await signStop(jobId);
    const { messageHash } = owed(jobId) ?? {}, inputs = messageHash ? [...connection.takeInputs(jobId), ...(input ? [input] : [])] : [];
    const receipt = inputs.find(({ kind, bytes }) => kind === 'receipt' && JSON.parse(Buffer.from(bytes).toString()).messageHash === messageHash);
    if (receipt) await made.value.ingest(jobId, receipt);
    const last = owed(jobId);
    if (last?.bytes && connection.ready(jobId) && terminalAllowed(jobId, last.kind) && !(now() < job.tries.get(last.id)?.at)) {
      job.out.delete(last.id);
      later(job, last.id);
      await connection.send(jobId, last.bytes);
    }
    return last !== null;
  }
  // An ended talk stays in the job list while it owes that message, and until its connection is put away.
  const owes = async ({ jobId, terminalCause, B }) => jobs.has(jobId)
    || (terminalCause !== undefined && now() <= B && await load(jobId) !== null && owed(jobId) !== null);
  async function processJob(jobId, event) {
    if (event.kind === 'push') count(jobId, -1);
    let row = await applyStop(jobId);
    if (!row?.signatureSlots.entry?.signature || row.admission === undefined) return;
    await ports.renew?.(jobId);
    // A denied open talk follows the normal stop path. An unavailable check waits for the next round.
    const access = !ended(row) && current(jobId);
    if (access && !access.ok) {
      if (access.code !== 'denied') return access;
      row = await applyStop(jobId, access);
      if (!row) return refuse('store');
    }
    const life = new AbortController(), fresh = { life, signal: AbortSignal.any([signal, life.signal]), out: new Map(), tries: new Map(), recovered: false, intent: null };
    const job = jobs.get(jobId) ?? fresh;
    jobs.set(jobId, job);
    const open = !ended(row) && await restart(jobId, job) && await applyStop(jobId);
    if (open && !ended(open)) {
      await connection.scan(jobId);
      const opened = await made.value.open(jobId, job.signal);
      if (!row.channelId && rows.get(jobId)?.channelId) { connection.rescan(jobId); await connection.scan(jobId); }
      if (opened.ok && rows.get(jobId)?.channelId && await openRecord(jobId)) {
        await connection.reply(jobId);
        for (const input of [...connection.takeInputs(jobId), ...(event.input ? [event.input] : [])]) {
          if (['store', 'indeterminate'].includes((await made.value.ingest(jobId, input)).code)) connection.rescan(jobId);
        }
        const round = () => made.value.retryRound(jobId, schedulerOf(jobId, job));
        if (event.kind !== 'timer' || !job.scheduler || !asked(rows.get(jobId))) {
          await answer(jobId, true); await round();
          if (await answer(jobId)) await round();
          await agree(jobId);
        }
        if (await takeAnswer(jobId)) {
          if (await answer(jobId, true)) await round();
          await agree(jobId);
        }
      } else if (event.input) connection.rescan(jobId);
    }
    if (rows.get(jobId)?.channelId) await flush(jobId, job);
    // A signature saved since then hides the open question. It is shown again under its ID.
    const { reviewTarget: shown, revision } = rows.get(jobId) ?? {};
    if (shown?.code && !shown.approved && shown.revision !== revision) await answer(jobId);
    if (await closedDeal.run(jobId, job, event)) return;
    const last = rows.get(jobId);
    if (last && (over(last) || (closed(last) && now() > last.B)) && !await repeat(jobId, job, event.input)) { job.life.abort(); connection.leave(jobId); jobs.delete(jobId); }
  }
  const act = async (jobId, revision, action) => (await ports.renew?.(jobId), talk.withJob(jobId, async () => {
    const row = await load(jobId);
    // An answer names its question. Later saves of the clock do not make that question an old one.
    const shown = row?.revision > revision && action?.decisionId !== undefined && row.reviewTarget?.decisionId === action.decisionId;
    if (row?.revision !== revision && !shown) return refuse(row ? 'changed' : 'store');
    return row.channelId && row.closedAt === undefined && jobs.has(jobId) ? review(decider(jobId), jobId, action, null) : refuse('missing');
  }).finally(() => runtime().wake(jobId)));
  return { now, read: id => rows.get(id), resolveAgreement: closedDeal.resolve, current, authorize, owes, connectSocket: connection.connectSocket, processJob, act, resume: async id => await load(id) ? runtime().wake(id) : refuse('store') };
}
