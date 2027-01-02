import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { kitOperationAdmitted } from '../../kit-operation-guard.mjs';
import { isHex64 } from '../seller-saved-request.mjs';
import { savedProposal } from './talk-schema.mjs';
import { verifySavedAgreement } from './agreement-step.mjs';
import { inTime, jobTime, safeTime, time } from './clock.mjs';
import {
  buildFourHooks, checkClosureEligibility, classifyInput, evaluateProposalSkew,
  highestProcessedOf, openChannelSeed, parseTurnPacket, recordContradiction,
  recordProcessed, turnMessageHash,
} from './order.mjs';
import { isAbortPacket, nextStep, owedItems, ownTurnLimit, pendingTurnsOf, stopDeadline, timelyProof, waitEnd } from './wait-end.mjs';

const refuse = code => ({ ok: false, code });
const success = value => ({ ok: true, value });
const isFn = values => values.every(value => typeof value === 'function');
const NO_NUMBER = 'RFQ message has no number left';
// A buyer sends one proposal. A few other ones are kept, more are refused.
const MAX_PROPOSALS = 4;
const VALID_RECEIPT_VERDICT = new Set(['error', 'fail', 'indeterminate']);
// The store keeps JSON only, so raw bytes are kept as text.
const savable = value => (value instanceof Uint8Array ? Buffer.from(value).toString('base64url') : value);
const TERMINAL_CAUSES = new Set(['timeout', 'late', 'aborted', 'channel-failure', 'rejected', 'max-turns']);

function openingBody(opening) {
  if (!opening || typeof opening !== 'object' || Array.isArray(opening)) return null;
  const { unsigned, signature } = opening;
  if (!signature || typeof signature !== 'object' || Array.isArray(signature)) return null;
  if (!Object.hasOwn(opening, 'unsigned')) return opening;
  return unsigned && typeof unsigned === 'object' && !Array.isArray(unsigned) ? unsigned : null;
}

const validOpening = (opening, role, prior) => {
  const b = openingBody(opening);
  return Boolean(b && b.openVersion === '1' && b.role === role && isHex64(b.contextHash) && isHex64(b.fresh) && isHex64(b.lockKey) && b.prior === prior);
};
const hasEntryLimit = row => safeTime(row.B) && safeTime(row.entry?.unsigned?.expiresAt);
const hasAbortSlot = row => Boolean(row?.signatureSlots?.abort) || Object.values(row?.signatureSlots ?? {}).some(s => s?.target?.type === 'abort');
const isDurableConsume = (res, hash, allowWrong = false) => Boolean(res && typeof res === 'object'
  && (res.status === 'ready' || res.status === 'ignored' || (allowWrong && res.status === 'rejected' && res.record?.wrongMessage?.messageHash === hash)));
const failureCodeOf = res => (!res || res.status === 'unavailable' || res.status === 'corrupt' || res.reason === 'store' ? 'store' : (res.status ?? 'store'));

/**
 * Connect channel opening, the four synchronous lifecycle hooks, ordered proof,
 * contradiction and crossing-stop handling, proposal skew, and the post-write closedAt check.
 * Refuses before any effect if any required dependency is absent.
 */
export function createTalkWorker(host = {}) {
  const {
    talk, lifecycle, relay, directAgreement, createLifecycleClient, talkAllowed, maySellerSign,
    verifyOpening, verifyReceipt, verifyTurn, verifyAgreementContribution, mayCosign,
    deadlineOf, now, wall, elapsed, startWall, setTimer, clearTimer, onError,
  } = host;
  if (!Number.isSafeInteger(startWall) || startWall < 0 || !isFn([
    talk?.load, talk?.compareAndSwap, talk?.withJob, lifecycle?.load,
    relay?.join, relay?.received, directAgreement, createLifecycleClient, talkAllowed, maySellerSign,
    verifyOpening, verifyReceipt, verifyTurn, verifyAgreementContribution, mayCosign,
    deadlineOf, now, wall, elapsed, setTimer, clearTimer, onError,
  ])) return refuse('runtime');

  const snapshots = new Map();
  const clients = new Map();

  const clock = (row, record, raw = wall()) => jobTime(talk, row, raw, startWall, elapsed(), record);
  const freshClock = row => clock(row, snapshots.get(row.jobId)?.record).now;
  const rolledBack = row => snapshots.get(row.jobId)?.rolledBack === true;

  async function saveTalk(jobId, saved, patch, at = freshClock(saved)) {
    const next = { ...saved, ...patch, revision: time(saved.revision + 1), lastClock: Math.max(time(saved.lastClock), at) };
    if (Object.hasOwn(patch, 'heldAbort') && patch.heldAbort === undefined) delete next.heldAbort;
    const written = await talk.compareAndSwap('seller', jobId, saved.revision, next);
    if (written.status !== 'written') return null;
    const result = written.record ?? next;
    snapshots.set(jobId, { ...(snapshots.get(jobId) ?? {}), row: result });
    return result;
  }

  function remember(jobId, row, record) {
    snapshots.set(jobId, { row, record, rolledBack: rolledBack(row) });
  }

  function outboxSequence(entry) {
    const parsed = parseTurnPacket(entry?.packet);
    return parsed?.unsigned.sequence ?? null;
  }

  const cutoffForOwnTurn = (row, record, entry) => { const t = ownTurnLimit(row, record, entry); return t && safeTime(t.submitted) ? t : null; };
  function verifyFirstRead(row, record, messageHash) {
    const first = row?.first?.[messageHash];
    if (!first || first.verdict !== 'pass' || !record) return { verdict: first?.verdict ?? 'indeterminate', inTime: false };
    if (!safeTime(first.verifiedAt) || !Number.isSafeInteger(first.sequence) || !Number.isSafeInteger(first.repliesTo)) {
      return { verdict: first.verdict, inTime: false };
    }
    const pending = (record.outbox ?? []).find(entry => entry.packet?.kind === 'turn'
      && ['pending', 'indeterminate'].includes(entry.state) && outboxSequence(entry) === first.repliesTo);
    if (!pending || first.sequence <= first.repliesTo) return { verdict: first.verdict, inTime: false };
    const bounds = cutoffForOwnTurn(row, record, pending);
    if (!bounds) return { verdict: first.verdict, inTime: false };
    const inTime = first.verifiedAt >= bounds.submitted && first.verifiedAt <= bounds.cutoff;
    return { verdict: first.verdict, inTime };
  }

  const mayConfirm = (row, record) => hash => isHex64(hash) && verifyFirstRead(row, record, hash).inTime;
  const endOf = (row, record, pending, now = freshClock(row)) => waitEnd({ row, record, pending, now, deadlineOf, mayConfirm: mayConfirm(row, record), rolledBack: rolledBack(row) });
  const stepOf = (row, record, confirmed = null, now = freshClock(row)) => nextStep(row, record, { confirmed, now, deadlineOf, mayConfirm: mayConfirm(row, record), rolledBack: rolledBack(row) });

  // Whatever leaves the seller asks the present clock. After B nothing is signed or sent.
  const beforeB = row => safeTime(row.B) && freshClock(row) <= row.B;
  const sendReceipt = async (jobId, row, sequence, hash) => { if (beforeB(row)) await relay.received(jobId, sequence, hash); };

  // Saves the end together with whatever arrived with it.
  async function saveEnd(jobId, row, end, patch = {}, at = freshClock(row)) {
    const stopped = row.stopped || patch.stopped === true || end.cause === 'channel-failure';
    return (await saveTalk(jobId, row, { ...patch, terminalCause: end.cause, stopped }, at)) ? refuse(end.cause) : refuse('store');
  }

  function hooksFor(jobId) {
    return buildFourHooks({
      jobId,
      getRow: id => snapshots.get(id)?.row ?? null,
      getRecord: id => snapshots.get(id)?.record ?? null,
      verifyFirstRead(messageHash) {
        const snap = snapshots.get(jobId);
        const row = snap?.row;
        const record = snap?.record;
        return verifyFirstRead(row, record, messageHash);
      },
    });
  }

  function ensureClient(jobId, channelId) {
    if (clients.has(jobId)) return clients.get(jobId);
    const client = createLifecycleClient({
      role: 'seller', jobId, channelId, hooks: hooksFor(jobId),
      maySellerSign, verifyAgreementContribution, mayCosign,
    });
    clients.set(jobId, client);
    return client;
  }

  async function loadPair(jobId) {
    const loaded = await talk.load('seller', jobId);
    if (loaded.status !== 'ok' || loaded.record.role !== 'seller' || loaded.record.jobId !== jobId) return null;
    const raw = wall();
    const life = await lifecycle.load('seller', jobId);
    if (!['ok', 'missing'].includes(life.status)) return null;
    const record = life.status === 'ok' ? life.record : null;
    const rollback = safeTime(raw) && clock(loaded.record, record, raw).rolledBack;
    snapshots.set(jobId, { row: loaded.record, record, rolledBack: rollback });
    return { row: loaded.record, record };
  }

  const recordEvidence = (row, item) => (Array.isArray(row.evidence) ? [...row.evidence, item] : (row.evidence ? [row.evidence, item] : [item]));
  const hasPendingAgreement = (row, record) => Boolean(row.signatureSlots?.agreement || row.agreementApproval || record?.agreement?.finalized !== undefined);
  const endNoNumber = async (jobId, row) => ((await saveTalk(jobId, row, { terminalCause: 'channel-failure', stopped: true, outboxExhausted: true })) ? refuse('channel-failure') : refuse('store'));
  const finishContradiction = async (jobId, saved, code, patch = {}) => ((await saveTalk(jobId, saved, { ...patch, terminalCause: 'channel-failure' })) ? refuse(code) : refuse('store'));

  // Keeps what came too late as evidence, in one save with the end it came after. What came in time goes first.
  // Null while no end was saved here.
  async function keepLate(jobId, row, record, client, entry) {
    const ctx = newSettleCtx(row, record, client, { late: entry });
    const contradiction = entry.kind === 'late-contradiction';
    const settled = contradiction || endOf(row, record, pendingTurnsOf(record)).ended ? await settleAll(jobId, ctx) : null;
    if (settled?.code === 'store' || !ctx.late) return settled;
    const last = snapshots.get(jobId).row;
    const patch = { first: { ...row.first, ...last.first }, evidence: recordEvidence(last, entry) };
    if (contradiction && !last.terminalCause && last.closedAt == null) return saveEnd(jobId, last, { cause: 'timeout' }, patch);
    const saved = await saveTalk(jobId, last, patch);
    if (!saved) return refuse('store');
    return settled?.ok === false ? settled : null;
  }

  // `read` is the first check of the message or receipt that contradicts. Its saved finish decides about time.
  async function handleContradiction(jobId, row, record, code, proofA, proofB, client, read, peerAbortPacket = null) {
    if (record?.agreement?.finalized !== undefined && proofB?.packet?.kind === 'turn') {
      const staged = withoutStaged(row, proofB.packet, proofB.messageHash);
      return saveEvidence(jobId, { ...row, staged }, { kind: 'turn', packet: proofB.packet, code, proofs: [proofA, proofB] });
    }
    const recorded = peerAbortPacket && row.contradictions?.some(item => item.code === code && item.proofs?.[1]?.messageHash === proofB.messageHash);
    const updated = recorded ? row : recordContradiction(row, code, proofA, proofB);
    if (row.closedAt != null || row.terminalCause !== undefined) {
      return (await saveTalk(jobId, row, { contradictions: updated.contradictions })) ? success({ action: 'evidence-only', code }) : refuse('store');
    }
    const now = freshClock(row);
    const pendingTurns = pendingTurnsOf(record);
    const before = endOf(row, record, pendingTurns, now);
    if (before.saved || !inTime(read, before.until)) {
      return (await keepLate(jobId, row, record, client, { kind: 'late-contradiction', code, proofs: [proofA, proofB] }))
        ?? success({ action: 'evidence-only', code });
    }
    const patch = { contradictions: updated.contradictions, stopped: true };
    const end = endOf({ ...row, ...patch }, record, pendingTurns, now);
    const peerAbortSeq = parseTurnPacket(peerAbortPacket)?.unsigned.sequence ?? null;
    const lower = peerAbortSeq !== null && pendingTurns.some(({ seq, entry }) => seq < peerAbortSeq && row.submissions?.[entry.packet.packetId] != null);
    if (end.ended && (!peerAbortPacket || lower)) {
      const outcome = await saveEnd(jobId, row, end, patch, now);
      return outcome.code === 'store' ? outcome : refuse(code);
    }
    const saved = await saveTalk(jobId, row, patch);
    if (!saved) return refuse('store');
    if (peerAbortPacket && client?.receive) {
      if (lower) {
        if (!saved.heldAbort && !(await saveTalk(jobId, saved, { heldAbort: peerAbortPacket }))) return refuse('store');
        return refuse(code);
      }
      const received = await client.receive(peerAbortPacket);
      if (received?.reason === NO_NUMBER) return endNoNumber(jobId, saved);
      const conflict = received?.status === 'rejected' && received.reason === 'negotiation.number_conflict';
      if (!conflict && !isDurableConsume(received, null, false)) return refuse(failureCodeOf(received));
      return finishContradiction(jobId, saved, code, { staged: withoutStaged(saved, peerAbortPacket, proofB.messageHash),
        evidence: recordEvidence(saved, { kind: 'turn', packet: peerAbortPacket, code }),
        ...(parseTurnPacket(saved.heldAbort)?.messageHash === proofB.messageHash && { heldAbort: undefined }) });
    }
    const abortPending = (record?.outbox ?? []).some(entry => entry.packet?.kind === 'turn'
      && parseTurnPacket(entry.packet)?.unsigned.type === 'abort')
      || record?.draft?.type === 'abort' || hasAbortSlot(saved);
    if (!hasPendingAgreement(saved, record) && !abortPending && !endOf(saved, record, pendingTurns).ended && talkAllowed(jobId) === true && client?.sendAbort) {
      const sent = await client.sendAbort(jobId, 'channel-failure');
      if (sent?.reason === NO_NUMBER) return endNoNumber(jobId, saved);
      if (sent && ['indeterminate', 'unavailable', 'corrupt'].includes(sent.status) || sent?.reason === 'store') {
        return refuse(code);
      }
    }
    return finishContradiction(jobId, saved, code);
  }

  async function open(jobId, signal) {
    if (!kitOperationAdmitted()) return refuse('kit_operation_guard_off');
    const pre = await talk.withJob(jobId, async () => {
      const pair = await loadPair(jobId);
      if (!pair) return refuse('store');
      const { row } = pair;
      if (row.closedAt != null || row.terminalCause !== undefined || row.purchase) return refuse('changed');
      if (talkAllowed(jobId) !== true) return refuse('denied');
      if (row.channelId && row.openings?.buyer && row.openings?.seller) {
        const res = await settleAll(jobId, newSettleCtx(row, pair.record, ensureClient(jobId, row.channelId)));
        return res && !res.ok ? res : success({ done: true, value: { channelId: row.channelId, buyerNonce: row.buyerNonce, sellerNonce: row.sellerNonce } });
      }
      if (!row.entry?.unsigned) return refuse('missing');
      if (!hasEntryLimit(row)) return refuse('invalid');
      const end = endOf(row, null, []);
      return end.ended ? saveEnd(jobId, row, end) : success({ done: false });
    });
    if (!pre.ok) return pre;
    if (pre.value.done) return success(pre.value.value);

    // Release the job lock before waiting on the relay.
    const joined = await relay.join(jobId, signal);
    if (!joined) return refuse('offline');
    if (joined.status === 'waiting') return success({ status: 'waiting' });
    if (joined.status !== 'ready' || !joined.buyerOpening || !joined.sellerOpening) return refuse(joined.code ?? 'offline');

    return talk.withJob(jobId, async () => {
      const pair = await loadPair(jobId);
      if (!pair) return refuse('store');
      const { row } = pair;
      if (row.closedAt != null || row.terminalCause !== undefined || row.purchase) return refuse('changed');
      if (talkAllowed(jobId) !== true) return refuse('denied');
      if (!hasEntryLimit(row)) return refuse('invalid');
      const end = endOf(row, null, []);
      if (end.ended) return saveEnd(jobId, row, end);
      const checked = await verifyOpening(row, joined.buyerOpening, joined.sellerOpening);
      const finished = endOf(row, null, []);
      if (finished.ended) return saveEnd(jobId, row, finished);
      if (checked?.ok !== true || !isHex64(checked.peerKey) || typeof checked.algorithm !== 'string' || !checked.algorithm) {
        return refuse(checked?.code ?? 'proof');
      }
      let derived;
      try { derived = openChannelSeed(row, joined.buyerOpening, joined.sellerOpening); } catch { return refuse('invalid'); }
      const buyerBody = openingBody(joined.buyerOpening);
      const sellerBody = openingBody(joined.sellerOpening);
      if (!validOpening(joined.buyerOpening, 'buyer', null)
          || !validOpening(joined.sellerOpening, 'seller', derived.buyerNonce)
          || buyerBody.contextHash !== sellerBody.contextHash
          || (row.entry?.unsigned?.contextHash !== undefined && buyerBody.contextHash !== row.entry.unsigned.contextHash)
          || (checked.contextHash !== undefined && buyerBody.contextHash !== checked.contextHash)) return refuse('proof');
      if (row.channelId && row.channelId !== derived.channelId) return refuse('changed');
      if (talkAllowed(jobId) !== true) return refuse('denied');
      const saved = await saveTalk(jobId, row, {
        ...derived,
        openings: { ...(row.openings ?? {}), buyer: joined.buyerOpening, seller: joined.sellerOpening },
        peerOpening: { key: checked.peerKey, algorithm: checked.algorithm },
      });
      if (!saved) return refuse('store');
      ensureClient(jobId, derived.channelId);
      return success(derived);
    });
  }

  async function ingestReceipt(jobId, row, record, input, client) {
    if (!isHex64(row.peerOpening?.key) || typeof row.peerOpening?.algorithm !== 'string' || !row.peerOpening.algorithm) {
      return refuse('indeterminate');
    }
    const verified = await verifyReceipt(row, record, input, row.peerOpening);
    if (!verified || VALID_RECEIPT_VERDICT.has(verified.verdict)) {
      const kept = Object.fromEntries(Object.entries(input).map(([name, value]) => [name, savable(value)]));
      const saved = await saveTalk(jobId, row, { evidence: recordEvidence(row, { kind: 'receipt', verdict: verified?.verdict ?? 'indeterminate', input: kept }) });
      return saved ? refuse(verified?.verdict ?? 'indeterminate') : refuse('store');
    }
    if (verified.verdict !== 'pass' || verified.channelId !== row.channelId || verified.receiver !== row.binding.seller
        || (verified.signer !== undefined && verified.signer !== row.binding.buyer)) {
      return refuse('fail');
    }
    const matching = (record?.outbox ?? []).find(entry => outboxSequence(entry) === verified.sequence);
    const expectedHash = matching ? parseTurnPacket(matching.packet)?.messageHash : null;
    if (matching && expectedHash && expectedHash !== verified.messageHash) {
      return handleContradiction(jobId, row, record, 'number_conflict',
        { kind: 'sent', sequence: verified.sequence, messageHash: expectedHash },
        { kind: 'receipt', receipt: verified }, client, { verifiedAt: verified.verifiedAt });
    }
    if (row.closedAt != null || row.terminalCause !== undefined) {
      const saved = await saveTalk(jobId, row, { evidence: recordEvidence(row, { kind: 'receipt', verified }) });
      return saved ? success({ action: 'evidence-only' }) : refuse('store');
    }
    if (!matching) return refuse('missing');
    const existing = row.proofs?.[matching.packet.packetId];
    if (existing) {
      const settled = await settleAll(jobId, newSettleCtx(row, record, client));
      if (settled && !settled.ok) return settled;
      return success({ action: row.heldAbort ? 'evidence-only' : 'duplicate' });
    }
    const bounds = cutoffForOwnTurn(row, record, matching);
    if (!bounds || !safeTime(verified.verifiedAt) || verified.verifiedAt < bounds.submitted || verified.verifiedAt > bounds.cutoff) {
      return (await keepLate(jobId, row, record, client, { kind: 'late-receipt', verified })) ?? refuse('timeout');
    }
    const proofs = { ...(row.proofs ?? {}), [matching.packet.packetId]: { disposition: 'acknowledged', verifiedAt: verified.verifiedAt, receipt: verified } };
    const saved = await saveTalk(jobId, row, { proofs });
    if (!saved) return refuse('store');
    const settled = await settleAll(jobId, newSettleCtx(saved, record, client));
    return settled && !settled.ok ? settled : success({ action: 'proof-saved', verifiedAt: verified.verifiedAt });
  }

  async function ingestProposal(jobId, row, record, input, client) {
    if (typeof input.bytes !== 'string' && !(input.bytes instanceof Uint8Array)) return refuse('invalid');
    const label = sha256Hex(input.bytes), savedProposalId = record?.agreementProposal?.packet?.packetId;
    // The bytes are saved under their own hash. The packet id of the lifecycle joins them after the first check.
    const proposals = (row.staged ?? []).filter(item => item?.kind === 'propose'), kept = proposals.find(item => item.label === label);
    if (proposals.some(item => !savedProposal(item))) return refuse('indeterminate');
    let packetId = kept?.packetId ?? label;
    if (input.packetId !== undefined && input.packetId !== label && input.packetId !== kept?.packetId
        && !(row.closedAt != null && input.packetId === savedProposalId)) return refuse('invalid');
    if (row.terminalCause !== undefined || row.stopped || row.heldAbort) {
      const saved = await saveTalk(jobId, row, { evidence: recordEvidence(row, { kind: 'propose', packetId, bytes: savable(input.bytes) }) });
      return saved ? success({ action: 'evidence-only' }) : refuse('store');
    }
    if (row.closedAt != null) {
      const proposalBytes = record?.agreement?.finalized && record.channelId
        ? canonicalize({ directVersion: '1', channelId: record.channelId, kind: 'propose', agreement: { ...record.agreement.finalized, signatures: record.agreement.finalized.signatures.slice(0, 1) } })
        : null;
      const bytesText = typeof input.bytes === 'string' ? input.bytes : Buffer.from(input.bytes).toString();
      const matchedId = savedProposalId !== undefined && (savedProposalId === packetId || (proposalBytes !== null && bytesText === proposalBytes));
      const sameProposal = row.proposalId === undefined || row.proposalId === savedProposalId;
      const exact = matchedId && sameProposal && freshClock(row) <= row.B;
      return success({ action: exact ? 'repeat-proposal' : 'evidence-only' });
    }
    if ((row.contradictions ?? []).length > 0) {
      const saved = await saveTalk(jobId, row, { evidence: recordEvidence(row, { kind: 'propose', packetId, bytes: savable(input.bytes) }) });
      return saved ? success({ action: 'evidence-only' }) : refuse('store');
    }
    const proposal = record?.agreementProposal;
    const savedArrival = (proposal?.packet?.packetId === packetId ? proposal.arrivedAt : null)
      ?? row.arrivals?.[packetId] ?? kept?.arrivedAt ?? null;
    const arrival = safeTime(savedArrival) ? savedArrival : (safeTime(input.observedAt) ? input.observedAt : null);
    if (arrival === null) return refuse('indeterminate');
    if (row.proposalId && row.proposalId !== packetId) return refuse('changed');
    if (kept?.verdict) {
      // An expired wait ends before a saved verdict is given back. The evidence keeps the saved bytes and that verdict.
      const end = endOf(row, record, pendingTurnsOf(record), freshClock(row));
      if (!end.ended) return refuse(kept.verdict);
      return (await keepLate(jobId, row, record, client, { kind: 'propose', packetId, bytes: kept.bytes, code: kept.verdict })) ?? refuse(end.cause);
    }
    if (!kept && proposals.length >= MAX_PROPOSALS) return refuse('size');
    if (!kept) {
      row = await saveTalk(jobId, row, { staged: [...(row.staged ?? []), { kind: 'propose', label, bytes: savable(input.bytes), arrivedAt: arrival }] });
      if (!row) return refuse('store');
    }
    const staged = changes => row.staged.map(item => (item?.label === label ? { ...item, ...changes } : item));
    const unprovenAccept = (record?.outbox ?? []).some(entry => entry.packet?.kind === 'turn'
      && ['pending', 'indeterminate'].includes(entry.state)
      && parseTurnPacket(entry.packet)?.unsigned.type === 'accept');
    const readOnlyHost = Object.freeze({
      role: 'seller',
      lifecycle: Object.freeze({ load: lifecycle.load.bind(lifecycle) }),
      talk: Object.freeze({ load: talk.load.bind(talk) }),
      nowMs: () => freshClock(row),
      verifyAgreementContribution,
      talkAllowed,
    });
    const decoded = await directAgreement(readOnlyHost, jobId, 'decode', input.bytes);
    if (!decoded || decoded.kind !== 'agreement-proposal' || !decoded.plan
        || (kept?.packetId && decoded.packetId !== undefined && decoded.packetId !== packetId)) {
      // Before our accept is confirmed no proposal can be checked in full. It waits with its first arrival.
      if (unprovenAccept) return success({ action: 'staged' });
      const code = decoded?.ok === false && typeof decoded.code === 'string' && decoded.code.length ? decoded.code : 'indeterminate';
      // Against accepted terms this answer is final. Any other refusal is asked again.
      if (code === 'agreement' && record?.session?.status === 'accepted' && !await saveTalk(jobId, row, { staged: staged({ verdict: code }) })) return refuse('store');
      return refuse(code);
    }
    packetId = decoded.packetId ?? packetId;
    const T = record?.session?.timeoutMs;
    if (!safeTime(T) || !safeTime(row.B) || !safeTime(arrival + T)) return refuse('indeterminate');
    const nowMs = freshClock(row);
    const pending = pendingTurnsOf(record);
    const before = endOf(row, record, pending, nowMs);
    const evidence = { kind: 'propose', packetId, bytes: savable(input.bytes) };
    if (!safeTime(nowMs) || !safeTime(before.until)) return refuse('indeterminate');
    if (before.ended) return (await keepLate(jobId, row, record, client, evidence)) ?? success({ action: 'evidence-only' });
    const skew = evaluateProposalSkew(decoded.plan.draft?.generatedAt, arrival, nowMs, before.until, row.B - T - 30_000);
    if (skew.status === 'hold' || skew.status === 'late') {
      const saved = await saveTalk(jobId, row, { staged: staged({ verdict: skew.code }), evidence: recordEvidence(row, { ...evidence, code: skew.code }) }, nowMs);
      return refuse(saved ? skew.code : 'store');
    }
    const arrivals = { ...(row.arrivals ?? {}), [packetId]: arrival };
    const first = { ...(row.first ?? {}), [packetId]: row.first?.[packetId] ?? { verdict: 'pass', verifiedAt: nowMs } };
    // A clock disagreement needs its original arrival for the lifecycle check. It earns no new review window.
    const checked = skew.status === 'stale' ? {} : { proposalId: packetId, first };
    const current = await saveTalk(jobId, row, { arrivals, ...checked, staged: staged({ packetId }) }, nowMs);
    if (!current) return refuse('store');
    if (endOf(current, record, pending).ended) {
      return (await keepLate(jobId, current, record, client, evidence)) ?? success({ action: 'evidence-only' });
    }
    if (skew.status === 'future') return success({ status: 'waiting', retryAt: skew.retryAt });
    if (unprovenAccept) return success({ action: 'staged' });
    const received = await client.receive(decoded);
    if (received?.status === 'unavailable' || received?.status === 'corrupt' || received?.reason === 'store') {
      return refuse('store');
    }
    if (received?.reason === NO_NUMBER) return endNoNumber(jobId, current);
    if (received?.status === 'rejected' && (received.code === 'negotiation.turn_late' || received.record?.session?.status === 'timed-out')) {
      return saveEnd(jobId, current, { cause: 'timeout' });
    }
    if (received?.status === 'indeterminate') return { ...refuse('indeterminate'), reason: received.reason };
    return success({ action: 'proposal-received', status: received?.status ?? 'ready' });
  }

  async function saveEvidence(jobId, row, entry) {
    const saved = await saveTalk(jobId, row, { evidence: recordEvidence(row, entry) });
    return saved ? success({ action: 'evidence-only' }) : refuse('store');
  }

  async function finalizeConsumed(jobId, current, activeRecord, { sequence, hash, received, eligible, disposition, patch = {} }) {
    const marked = recordProcessed(current, sequence, hash, disposition);
    const saved = await saveTalk(jobId, current, {
      ...patch,
      processedMessages: marked.processedMessages.map(e => e.sequence === sequence ? { ...e, eligibleReceipt: eligible } : e),
      highestProcessed: marked.highestProcessed,
      highestAuthentic: marked.highestAuthentic,
      highestReserved: Math.max(current.highestReserved ?? 0, received?.record?.numberGiven ?? 0),
    });
    if (!saved) return null;
    remember(jobId, saved, activeRecord);
    if (eligible) await sendReceipt(jobId, saved, sequence, hash);
    return saved;
  }

  function withoutStaged(row, packet, hash) {
    return (row.staged ?? []).filter(p => p !== packet && (!p?.packetId || p.packetId !== packet?.packetId) && parseTurnPacket(p)?.messageHash !== hash);
  }

  const samePrimary = (ctx, packet, hash) => Boolean(ctx?.primaryHash && (ctx.primaryHash === hash || (ctx.primaryId && ctx.primaryId === packet?.packetId)));

  function ownConflict(record, sequence, messageHash, peerAbort) {
    if (record?.draft && record.numberGiven === sequence && !(peerAbort && record.draft.type === 'abort')) return { kind: 'own', sequence, draft: record.draft };
    const own = record?.outbox?.find(entry => entry.packet?.kind === 'turn'
      && outboxSequence(entry) === sequence && parseTurnPacket(entry.packet)?.messageHash !== messageHash);
    return own && { kind: 'own', sequence, packet: own.packet };
  }
  async function consumeTurnItem(jobId, ctx, item, isAbortHeld, pendingTurns, remaining) {
    const { row, record, client } = ctx;
    const { packet, parsed } = item;
    const { sequence } = parsed.unsigned;
    const hash = parsed.messageHash;
    const isPrimary = samePrimary(ctx, packet, hash);
    const hasContradiction = (row.contradictions ?? []).length > 0;
    const patchBase = isAbortHeld ? { heldAbort: undefined } : { staged: remaining };
    const stop = outcome => ({ more: false, outcome });
    const prior = (row.processedMessages ?? []).find(entry => entry.sequence === sequence);
    if (prior) {
      if (prior.messageHash !== hash) return stop(await handleContradiction(jobId, row, record, 'number_conflict', prior, { sequence, messageHash: hash, packet }, client, row.first?.[hash]));
      const saved = await saveTalk(jobId, row, isAbortHeld ? { ...patchBase, terminalCause: hasContradiction ? 'channel-failure' : 'aborted' } : patchBase);
      if (!saved) return stop(refuse('store'));
      ctx.row = saved;
      if (prior.eligibleReceipt && !(isAbortHeld && hasContradiction)) await sendReceipt(jobId, saved, sequence, hash);
      if (isPrimary) ctx.outcome = success(isAbortHeld ? { action: 'peer-abort', receipt: prior.eligibleReceipt === true && !hasContradiction } : { action: 'duplicate' });
      return { more: true };
    }
    if (!(isAbortHeld && hasContradiction) && sequence < highestProcessedOf(row)) {
      return stop(await handleContradiction(jobId, row, record, 'order_conflict', { sequence: highestProcessedOf(row) }, { sequence, messageHash: hash, packet }, client, row.first?.[hash]));
    }
    const verified = await verifyTurn(row, record, packet, parsed);
    if (!verified) return stop(refuse('indeterminate'));
    if (verified.authenticated !== true || verified.reflected === true) {
      const saved = await saveTalk(jobId, row, { ...patchBase, evidence: recordEvidence(row, { kind: isAbortHeld ? 'dropped-held-abort' : 'dropped-staged', sequence, messageHash: hash, packet }) });
      if (!saved) return stop(refuse('store'));
      ctx.row = saved;
      return isAbortHeld ? stop(refuse('dropped')) : { more: true };
    }
    const isAbort = isAbortHeld || verified.peerAbort === true;
    const own = (!isAbortHeld || record?.draft && record.numberGiven === sequence) && ownConflict(record, sequence, hash, isAbort);
    if (own) return stop(await handleContradiction(jobId, row, record, 'number_conflict', own,
      { kind: 'peer', sequence, messageHash: hash, packet }, client, row.first?.[hash], isAbort ? packet : null));
    const current = isAbort && !row.stopped ? await saveTalk(jobId, row, { stopped: true }) : row;
    if (!current) return stop(refuse('store'));
    ctx.row = current;
    const received = await client.receive(packet);
    if (received?.reason === NO_NUMBER) return stop(await endNoNumber(jobId, current));
    if (!isDurableConsume(received, hash, !isAbort)) return stop(refuse(failureCodeOf(received)));
    const activeRecord = received?.record ?? record;
    if (activeRecord.wrongMessage?.messageHash === hash || (activeRecord.draft?.type === 'abort'
        && activeRecord.draft.body?.reason === 'invalid-message')) {
      const confirmed = pendingTurns.some(({ entry }) => timelyProof(row, record, entry, mayConfirm(row, record))?.replyHash === hash);
      patchBase.preStopDeadline = stopDeadline(row, confirmed ? activeRecord : record);
      if (patchBase.preStopDeadline === null) return stop(refuse('indeterminate'));
    }
    const eligible = isAbort ? (!hasContradiction && verified.abortWellFormed === true) : (verified.abortWellFormed !== false);
    const disposition = isAbort ? (eligible ? 'applied' : 'malformed-abort') : (received?.status === 'ignored' ? 'ignored' : 'applied');
    const saved = await finalizeConsumed(jobId, current, activeRecord, { sequence, hash, received, eligible, disposition, patch: { ...patchBase, ...(isAbort ? { terminalCause: hasContradiction ? 'channel-failure' : 'aborted' } : {}) } });
    if (!saved) return stop(refuse('store'));
    Object.assign(ctx, { row: saved, record: activeRecord });
    const lowerProof = !isAbort && pendingTurns.find(p => p.seq < sequence && timelyProof(saved, activeRecord, p.entry, mayConfirm(saved, activeRecord))?.replyHash === hash);
    if (lowerProof) ctx.confirmed.add(lowerProof.entry.packet.packetId);
    if (isPrimary || !ctx.outcome) {
      const higherStop = pendingTurns.some(p => p.seq > sequence && isAbortPacket(p.entry.packet));
      ctx.outcome = success(isAbort ? { action: 'peer-abort', receipt: eligible }
        : { action: 'consumed', status: received?.status ?? 'ready', messageHash: turnMessageHash(parsed.unsigned), ...(higherStop || saved.stopped || saved.heldAbort ? { noAnswer: true } : {}) });
    }
    return { more: true };
  }

  async function settleNext(jobId, ctx) {
    if (!ctx.row) {
      const pair = await loadPair(jobId);
      if (!pair) return { more: false, outcome: refuse('store') };
      Object.assign(ctx, pair);
    }
    const { row, record, client } = ctx;
    const stop = outcome => ({ more: false, outcome });
    if (row.closedAt != null || row.terminalCause !== undefined) {
      const { stagedItems } = owedItems(row, record, ctx.confirmed);
      if (!stagedItems.length) return stop(ctx.outcome ?? null);
      const item = stagedItems[0];
      const remaining = withoutStaged(row, item.packet, item.parsed.messageHash);
      const saved = await saveTalk(jobId, row, { staged: remaining, evidence: recordEvidence(row, { kind: 'turn', sequence: item.seq, messageHash: item.parsed.messageHash, packet: item.packet }) });
      if (!saved) return stop(refuse('store'));
      ctx.row = saved;
      if (samePrimary(ctx, item.packet, item.parsed.messageHash)) ctx.outcome = success({ action: 'evidence-only' });
      return { more: remaining.some(p => p?.kind === 'turn'), outcome: ctx.outcome ?? null };
    }
    const { act, item, end, proof, pendingTurns } = stepOf(row, record, ctx.confirmed);
    const ending = act === 'end' || (act === 'idle' && Boolean(ctx.late) && end.ended);
    if (act === 'idle' && !ending) return stop(ctx.outcome ?? null);
    if (act === 'wait') return stop(ctx.outcome ?? ctx.waitOutcome ?? null);
    if (act === 'prove') {
      if (typeof client.applySavedProof !== 'function') return stop(refuse('runtime'));
      const { packetId } = item.entry.packet;
      const applied = await client.applySavedProof(jobId, packetId, proof.proof);
      if (applied?.reason === NO_NUMBER) return stop(await endNoNumber(jobId, row));
      if (!isDurableConsume(applied, null, false)) return stop(refuse(failureCodeOf(applied)));
      ctx.record = applied?.record ?? record;
      ctx.confirmed.add(packetId);
      remember(jobId, row, ctx.record);
      return { more: true };
    }
    const isAbortHeld = item?.kind === 'heldAbort';
    const remaining = !item || isAbortHeld ? (row.staged ?? []) : withoutStaged(row, item.packet, item.parsed.messageHash);
    if (ending) {
      const late = item?.kind === 'staged' ? { kind: isAbortPacket(item.packet) ? 'late-abort' : 'late-turn', sequence: item.seq, messageHash: item.parsed.messageHash, packet: item.packet } : null;
      const evidence = [ctx.late, late].filter(Boolean).reduce((list, entry) => recordEvidence({ evidence: list }, entry), row.evidence);
      const cause = ctx.late?.kind === 'late-contradiction' && !end.saved ? 'timeout' : end.cause;
      const outcome = await saveEnd(jobId, row, { cause }, { ...(late ? { staged: remaining } : {}), ...(late || ctx.late ? { evidence } : {}) });
      if (outcome.code !== 'store') ctx.late = null;
      return stop(outcome);
    }
    return consumeTurnItem(jobId, ctx, item, isAbortHeld, pendingTurns, remaining);
  }

  async function settleAll(jobId, ctx) {
    const maxSteps = Math.max(1, owedItems(ctx.row, ctx.record, ctx.confirmed).open.length + 1);
    for (let step = 0; step < maxSteps; step++) {
      const res = await settleNext(jobId, ctx);
      if (!res.more) return res.outcome;
    }
    return ctx.outcome ?? ctx.waitOutcome ?? null;
  }

  function newSettleCtx(row, record, client, extra = {}) {
    return { row, record, client, confirmed: new Set(), primaryHash: null, primaryId: null, waitOutcome: null, outcome: null, late: null, ...extra };
  }

  async function ingestTurn(jobId, row, record, input, client) {
    const parsed = parseTurnPacket(input.packet);
    const verified = await verifyTurn(row, record, input.packet, parsed);
    const at = safeTime(verified?.verifiedAt) ? verified.verifiedAt : null;
    if (!parsed || parsed.unsigned.channelId !== row.channelId || parsed.unsigned.sender !== row.binding.buyer
        || verified?.authenticated !== true || verified.reflected === true) return refuse('dropped');
    const { sequence, refs } = parsed.unsigned;
    const messageHash = parsed.messageHash;
    const known = row.first?.[messageHash];
    // The finish of the first check decides about time. The save that keeps the message carries it.
    const firstRead = known ?? { verdict: verified.firstReadVerdict ?? 'fail', verifiedAt: at, sequence, repliesTo: Number.isSafeInteger(refs?.repliesTo) ? refs.repliesTo : null };
    let current = { ...row, first: { ...(row.first ?? {}), [messageHash]: firstRead } };
    const pendingTurns = pendingTurnsOf(record);
    const repliedItem = Number.isSafeInteger(refs?.repliesTo) ? (pendingTurns.find(item => item.seq === refs.repliesTo && item.seq < sequence) ?? null) : null;
    const bounds = repliedItem ? cutoffForOwnTurn(current, record, repliedItem.entry) : null;
    const timelyReply = Boolean(bounds && firstRead.verdict === 'pass'
      && safeTime(firstRead.verifiedAt) && firstRead.verifiedAt >= bounds.submitted && firstRead.verifiedAt <= bounds.cutoff);
    const patch = timelyReply && !current.proofs?.[repliedItem.entry.packet.packetId]
      ? { proofs: { ...(current.proofs ?? {}), [repliedItem.entry.packet.packetId]: input.packet } } : {};
    const peerAbort = verified.peerAbort === true;
    // The proof this message brings counts first.
    const now = freshClock(current);
    const end = endOf({ ...current, ...patch, ...(peerAbort && !current.heldAbort ? { heldAbort: input.packet } : {}) }, record, pendingTurns, now);
    const verdict = classifyInput(current, record, { sequence, messageHash }, {
      verifiedAt: firstRead.verifiedAt, until: end.until, authenticated: true, reflected: false,
      peerAbort, receiptConflict: false, exactRepeatProposal: false,
    });
    if (verdict.action === 'drop') return refuse('dropped');
    if (verdict.action === 'evidence-only') return saveEvidence(jobId, current, { kind: 'turn', sequence, messageHash, packet: input.packet });
    if (verdict.action === 'duplicate') {
      if (verdict.eligibleReceipt) await sendReceipt(jobId, current, sequence, messageHash);
      return success({ action: 'duplicate' });
    }
    const ownSameSeq = ownConflict(record, sequence, messageHash, peerAbort);
    if (verdict.action === 'abort-before-closure' && !ownSameSeq) {
      const saved = await saveTalk(jobId, current, { stopped: true, terminalCause: 'aborted', evidence: recordEvidence(current, { kind: 'abort-before-closure', sequence, messageHash, packet: input.packet }) });
      return saved ? refuse('aborted') : refuse('store');
    }
    if (verdict.action === 'contradiction') {
      const prior = (current.processedMessages ?? []).find(entry => entry.sequence === sequence) ?? { sequence: highestProcessedOf(current) };
      return handleContradiction(jobId, current, record, verdict.code, prior, { sequence, messageHash, packet: input.packet }, client, firstRead);
    }
    if (ownSameSeq && current.closedAt == null && current.terminalCause === undefined) {
      return handleContradiction(jobId, current, record, 'number_conflict', ownSameSeq,
        { kind: 'peer', sequence, messageHash, packet: input.packet },
        client, firstRead, peerAbort ? input.packet : null);
    }
    const late = verdict.action === 'timeout';
    // While the wait still runs, a message without a finish gets no credit. Only a stop still freezes the talk.
    // After an end of the lifecycle a later message changes nothing.
    if (late && !end.ended && (!peerAbort || end.over)) return saveEvidence(jobId, current, { kind: 'turn', sequence, messageHash, packet: input.packet });
    const held = current.heldAbort ? parseTurnPacket(current.heldAbort) : null;
    const isStaged = hash => (current.staged ?? []).some(p => parseTurnPacket(p)?.messageHash === hash);
    const sameId = packet => Boolean(packet?.packetId) && (current.staged ?? []).some(p => p?.packetId === packet.packetId);
    const stage = (packet, hash) => { if (!sameId(packet) && !isStaged(hash)) patch.staged = [...(current.staged ?? []), packet]; };
    if (peerAbort) {
      if (held?.unsigned.sequence === sequence && held.messageHash !== messageHash) {
        return handleContradiction(jobId, current, record, 'number_conflict',
          { sequence, messageHash: held.messageHash, packet: current.heldAbort }, { sequence, messageHash, packet: input.packet }, client, firstRead);
      }
      patch.stopped = true;
      if (held && held.unsigned.sequence < sequence) {
        stage(input.packet, messageHash);
        if (patch.staged) patch.evidence = recordEvidence(current, { kind: 'peer-abort', sequence, messageHash, packet: input.packet });
      }
      else {
        patch.heldAbort = input.packet;
        if (held && held.messageHash !== messageHash) stage(current.heldAbort, held.messageHash);
      }
    } else if (!late) stage(input.packet, messageHash);
    // The end that came before this save is kept with the message, so no failed save or restart loses it.
    if (late && end.ended && held?.messageHash !== messageHash && !isStaged(messageHash)) {
      patch.first = { ...current.first, [messageHash]: { ...firstRead, end: { until: end.until, cause: end.cause } } };
    }
    const step = stepOf({ ...current, ...patch }, record, null, now);
    if (step.act === 'end') return saveEnd(jobId, current, step.end, patch, now);
    if ((!known || Object.keys(patch).length) && !(current = await saveTalk(jobId, current, patch, now))) return refuse('store');
    return (await settleAll(jobId, newSettleCtx(current, record, client, {
      primaryHash: messageHash, primaryId: input.packet?.packetId ?? null,
      waitOutcome: success({ action: peerAbort ? 'held-abort' : 'staged' }),
    }))) ?? refuse('store');
  }

  async function ingest(jobId, input) {
    if (!kitOperationAdmitted()) return refuse('kit_operation_guard_off');
    if (!input || typeof input !== 'object') return refuse('invalid');
    return talk.withJob(jobId, async () => {
      const pair = await loadPair(jobId);
      if (!pair) return refuse('store');
      const { row, record } = pair;
      if (!row.channelId) return refuse('missing');
      const client = ensureClient(jobId, row.channelId);
      if (row.closedAt == null && row.terminalCause === undefined && rolledBack(row)) {
        const pending = pendingTurnsOf(record);
        if (pending.some(({ entry }) => !timelyProof(row, record, entry, mayConfirm(row, record)))) {
          const result = await settleAll(jobId, newSettleCtx(row, record, client));
          return result ?? refuse('indeterminate');
        }
      }
      if (input.kind === 'receipt') return ingestReceipt(jobId, row, record, input, client);
      if (input.kind === 'propose') return ingestProposal(jobId, row, record, input, client);
      return input.kind === 'turn' ? ingestTurn(jobId, row, record, input, client) : refuse('invalid');
    });
  }

  async function persistTerminalIfAllowed(jobId, row, code, at) {
    if (row.terminalCause === undefined && TERMINAL_CAUSES.has(code)) {
      const stopped = row.stopped || ['aborted', 'channel-failure'].includes(code);
      const saved = await saveTalk(jobId, row, { terminalCause: code, stopped }, at);
      if (!saved) return refuse('store');
    }
    return refuse(code);
  }

  function hasStagedClosureBlocker(row) {
    const processed = row.processedMessages ?? [];
    const highest = highestProcessedOf(row);
    return (row.staged ?? []).filter(p => p?.kind === 'turn').some(p => {
      const parsed = parseTurnPacket(p);
      if (!parsed) return true;
      if (['abort', 'reject'].includes(parsed.unsigned.type)) return true;
      const { sequence } = parsed.unsigned;
      const prior = processed.find(entry => entry.sequence === sequence);
      return prior ? prior.messageHash !== parsed.messageHash : sequence < highest;
    });
  }

  async function markClosed(jobId) {
    if (!kitOperationAdmitted()) return refuse('kit_operation_guard_off');
    return talk.withJob(jobId, async () => {
      const pair = await loadPair(jobId);
      if (!pair) return refuse('store');
      const { row, record } = pair;
      if (!record) return refuse('missing');
      const rawBefore = wall();
      if (!safeTime(rawBefore)) return refuse('invalid');
      const nowMs = clock(row, record, rawBefore).now;
      const kept = row.closedAt == null && row.terminalCause === undefined ? endOf(row, record, pendingTurnsOf(record), nowMs) : null;
      if (kept?.ended) return persistTerminalIfAllowed(jobId, row, kept.cause, nowMs);
      const check = checkClosureEligibility(row, record, nowMs, row.B, record.session?.timeoutMs);
      if (!check.ok) return persistTerminalIfAllowed(jobId, row, check.code, nowMs);
      if (hasStagedClosureBlocker(row)) return refuse('indeterminate');
      if (!(await verifySavedAgreement(row, record, verifyAgreementContribution))) return refuse('agreement');
      const rawAfter = wall();
      if (!safeTime(rawAfter)) return refuse('invalid');
      const afterMs = clock(row, record, rawAfter).now;
      const after = kept && endOf(row, record, pendingTurnsOf(record), afterMs);
      if (after?.ended) return persistTerminalIfAllowed(jobId, row, after.cause, afterMs);
      const recheck = checkClosureEligibility(row, record, afterMs, row.B, record.session?.timeoutMs);
      if (!recheck.ok) return persistTerminalIfAllowed(jobId, row, recheck.code, afterMs);
      const saved = await saveTalk(jobId, row, { closedAt: recheck.closedAt }, recheck.closedAt);
      return saved ? success({ closedAt: recheck.closedAt }) : refuse('store');
    });
  }

  async function retryRound(jobId, scheduler) {
    if (!kitOperationAdmitted()) return refuse('kit_operation_guard_off');
    if (typeof scheduler?.retry !== 'function') return refuse('runtime');
    const settled = await talk.withJob(jobId, async () => {
      const pair = await loadPair(jobId);
      if (!pair) return refuse('store');
      const { row, record } = pair;
      if (row.outboxExhausted || row.terminalCause !== undefined || row.closedAt != null || row.purchase) return refuse('changed');
      if (!row.channelId) return success(null);
      const ctx = newSettleCtx(row, record, ensureClient(jobId, row.channelId));
      const res = await settleAll(jobId, ctx);
      if (res && !res.ok) return res;
      if (ctx.row.outboxExhausted || ctx.row.terminalCause !== undefined || ctx.row.closedAt != null || ctx.row.purchase) return refuse('changed');
      return success(null);
    });
    if (!settled.ok) return settled;
    return scheduler.retry();
  }

  return success(Object.freeze({ open, ingest, markClosed, retryRound, hooks: hooksFor }));
}

export { runTalks } from './loop.mjs';
