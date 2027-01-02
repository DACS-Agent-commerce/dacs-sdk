import { isCanonicalJobId } from '@kynesyslabs/dacs';
import { kitOperationAdmitted } from '../../kit-operation-guard.mjs';
import { clockTime, time } from './clock.mjs';
import { parseTurnPacket } from './order.mjs';
import {
  canPruneEntrySecret, classifyDurablePoint, detectPreClosureBlocker, findTimelyProof, orderStaged, repairMarkers, validateSavedPair,
} from './recovery-checks.mjs';

const MINUTE = 60_000;
const PROOF_FAIL_STATUSES = new Set([
  'unavailable', 'corrupt', 'stale', 'conflict', 'indeterminate', 'rejected', 'missing', 'unsupported',
]);
const refuse = (code, reason) => (reason ? { ok: false, code, reason } : { ok: false, code });
const success = value => ({ ok: true, value });
const validTime = value => Number.isSafeInteger(value) && value >= 0;
const isFn = values => values.every(value => typeof value === 'function');
const hasAbortWork = (row, record) => Boolean(
  row.signatureSlots?.abort
  || record?.draft?.type === 'abort'
  || (record?.outbox ?? []).some(entry => entry.packet?.kind === 'turn'
    && parseTurnPacket(entry.packet)?.unsigned.type === 'abort'),
);

/**
 * Recover one seller talk job under its job lock following the durable-point order.
 * Never infers closure from updatedAt, never writes closedAt to an ended talk, and
 * refuses before any effect when a required dependency is absent.
 */
export async function recoverTalkJob(host = {}, jobId) {
  if (!kitOperationAdmitted()) return refuse('kit_operation_guard_off');
  const { talk, lifecycle, wall, elapsed, startWall, readStop, verifyFinal, verifyEndEvidence, verifyTurn } = host;
  if (!Number.isSafeInteger(startWall) || startWall < 0 || !isCanonicalJobId(jobId) || !isFn([
    talk?.withJob, talk?.load, talk?.compareAndSwap, lifecycle?.load,
    wall, elapsed, readStop, verifyFinal, verifyEndEvidence, verifyTurn,
  ])) return refuse('runtime');

  return talk.withJob(jobId, async () => {
    const loaded = await talk.load('seller', jobId);
    if (loaded.status === 'missing') return refuse('missing');
    if (loaded.status === 'unsupported') return refuse('unsupported');
    if (loaded.status !== 'ok') return refuse('store');
    const life = await lifecycle.load('seller', jobId);
    if (life.status === 'unsupported') return refuse('unsupported');
    if (!['ok', 'missing'].includes(life.status)) return refuse('store');
    let current = loaded.record;
    const record = life.status === 'ok' ? life.record : null;

    const valid = validateSavedPair(current, record);
    if (!valid.ok) return valid;

    let durableStop;
    let rawWall;
    let rollback;
    let nowMs;
    try {
      durableStop = await readStop(jobId);
      if (typeof durableStop !== 'boolean') return refuse('store');
    } catch { return refuse('store'); }
    try {
      rawWall = time(wall());
      rollback = rawWall < time(current.lastClock);
      nowMs = clockTime(current.lastClock, rawWall, startWall, elapsed());
    } catch { return refuse('invalid'); }

    const saveTalk = async (patch, at = nowMs) => {
      const next = { ...current, ...patch, revision: time(current.revision + 1), lastClock: Math.max(time(current.lastClock), at) };
      const saved = await talk.compareAndSwap('seller', jobId, current.revision, next);
      if (saved.status !== 'written') return null;
      current = saved.record ?? next;
      return current;
    };

    if (current.purchase !== undefined) {
      return success({ action: 'purchase-recovery', stage: 'purchase-recovery', talkPlaceFree: true,
        purchase: current.purchase, allowComplete: false, sent: false });
    }
    if (current.terminalCause !== undefined) {
      return success({ action: 'ended', stage: 'ended', terminalCause: current.terminalCause,
        closedAt: current.closedAt ?? null, allowComplete: false, sent: false });
    }

    const repaired = repairMarkers(current, record);
    if (repaired.conflict) {
      if (current.closedAt != null) {
        return success({ action: 'evidence-only', stage: 'closed-awaiting-pointer', code: 'number_conflict',
          closedAt: current.closedAt, allowComplete: nowMs <= current.B, sent: false });
      }
      const contradictions = [...(current.contradictions ?? []), { code: 'number_conflict', proofs: [repaired.conflict] }];
      if (!await saveTalk({ contradictions, stopped: true, terminalCause: 'channel-failure' })) return refuse('store');
      return success({ action: 'ended-unpaid-before-closure', stage: classifyDurablePoint(current, record),
        terminalCause: 'channel-failure', closedAt: null, allowComplete: false, sent: false,
        finalKeptAsEvidence: record?.agreement?.finalized !== undefined });
    }
    if (repaired.changed && current.closedAt == null && !await saveTalk(repaired.patch)) return refuse('store');

    if (current.closedAt != null) {
      if (nowMs > time(current.B + 21 * MINUTE)) {
        return success({ action: 'close-unpaid-expired-cutoff', stage: 'closed-awaiting-pointer',
          closedAt: current.closedAt, cutoffPassed: true, allowComplete: false, sent: false });
      }
      return success({ action: 'needs-retain-bind', stage: 'closed-awaiting-pointer',
        closedAt: current.closedAt, completeUntil: current.B, allowComplete: nowMs <= current.B, sent: false });
    }

    if (record?.agreement?.finalized !== undefined) {
      let blocker;
      try { blocker = await detectPreClosureBlocker(current, record, durableStop, { verifyEndEvidence, verifyTurn }); }
      catch { return refuse('store'); }
      if (blocker) {
        if (!await saveTalk(blocker)) return refuse('store');
        return success({ action: 'ended-unpaid-before-closure', stage: 'unmarked-final',
          terminalCause: blocker.terminalCause, closedAt: null, allowComplete: false, sent: false, finalKeptAsEvidence: true });
      }
      let finalOk;
      try {
        const check = await verifyFinal(current, record);
        finalOk = check === true || check?.ok === true;
      } catch { finalOk = false; }
      if (!finalOk) return refuse('agreement');

      let stopNow;
      try {
        stopNow = await readStop(jobId);
        if (typeof stopNow !== 'boolean') return refuse('store');
      } catch { return refuse('store'); }
      if (stopNow === true) {
        if (!await saveTalk({ terminalCause: 'stopped', stopped: true })) return refuse('store');
        return success({ action: 'ended-unpaid-before-closure', stage: 'unmarked-final',
          terminalCause: 'stopped', closedAt: null, allowComplete: false, sent: false, finalKeptAsEvidence: true });
      }

      const proposalId = record.agreementProposal?.packet?.packetId;
      const arrival = record.agreementProposal?.arrivedAt ?? (proposalId ? current.arrivals?.[proposalId] : null);
      const T = record.session?.timeoutMs;
      if (!validTime(arrival)) return refuse('indeterminate');
      if (!validTime(T)) return refuse('invalid');
      let freshNow;
      try { freshNow = clockTime(current.lastClock, wall(), startWall, elapsed()); }
      catch { return refuse('invalid'); }
      const arrivalLimit = time(arrival + T);
      const until = Math.min(time(current.B), arrivalLimit);
      if (freshNow > until) {
        const cause = current.B < arrivalLimit ? 'late' : 'timeout';
        if (!await saveTalk({ terminalCause: cause }, freshNow)) return refuse('store');
        return success({ action: 'ended-unpaid-before-closure', stage: 'unmarked-final',
          terminalCause: cause, closedAt: null, allowComplete: false, sent: false, finalKeptAsEvidence: true });
      }
      if (!await saveTalk({ closedAt: freshNow }, freshNow)) return refuse('store');
      return success({ action: 'marked-closed', stage: 'unmarked-final',
        closedAt: freshNow, allowComplete: true, finalKeptAsEvidence: false, sent: false });
    }

    if (durableStop && !current.stopped && !await saveTalk({ stopped: true })) return refuse('store');

    const pending = findTimelyProof(current, record);
    const lower = pending[0];
    if (lower) {
      if (lower.timelyProof) {
        let appliedJoint = false;
        let result;
        try {
          if (lower.joint && typeof host.receive === 'function') {
            appliedJoint = true;
            result = await host.receive(lower.proof);
          } else if (typeof host.applySavedProof === 'function') {
            result = await host.applySavedProof(jobId, lower.packetId, lower.proof);
          } else {
            return refuse('runtime');
          }
        } catch {
          return refuse('store');
        }
        if (result?.ok === false || PROOF_FAIL_STATUSES.has(result?.status)
            || result?.reason === 'store') return refuse('store');
        return success({ action: 'apply-timely-proof', stage: classifyDurablePoint(current, record),
          packetId: lower.packetId, sequence: lower.sequence, joint: appliedJoint, allowComplete: false, sent: false });
      }
      if (!Number.isFinite(lower.end)
          || (lower.stop && parseTurnPacket(lower.entry.packet)?.unsigned.body?.reason === 'invalid-message'
              && !validTime(current.preStopDeadline))) {
        return refuse('store');
      }
      const heldSeq = parseTurnPacket(current.heldAbort)?.unsigned.sequence;
      if (current.heldAbort && lower.submitted === null && (heldSeq === undefined || lower.sequence < heldSeq)) {
        if (!current.stopped && !await saveTalk({ stopped: true })) return refuse('store');
        return success({ action: 'apply-stop-over-unsent', stage: 'contradiction-or-crossing-stop',
          unsentPacketId: lower.packetId, heldAbort: current.heldAbort, allowComplete: false, sent: false });
      }
      if (rollback || nowMs > lower.cutoff) {
        const ownStopProven = pending.some(item => item.stop && item.timelyProof)
          || (record?.outbox ?? []).some(entry => entry.state === 'acknowledged'
            && entry.packet?.kind === 'turn'
            && parseTurnPacket(entry.packet)?.unsigned.type === 'abort')
          || (record?.transcript ?? []).some(entry => {
            const parsed = parseTurnPacket({ kind: 'turn', message: entry?.message });
            return parsed?.unsigned.type === 'abort' && parsed.unsigned.sender === current.binding.seller;
          });
        const crossing = !lower.stop && (current.heldAbort || ownStopProven);
        const cause = crossing ? 'channel-failure' : (lower.B < lower.end ? 'late' : 'timeout');
        const patch = crossing ? { terminalCause: cause, stopped: true } : { terminalCause: cause };
        if (!await saveTalk(patch)) return refuse('store');
        return success({ action: 'ended-unpaid', stage: classifyDurablePoint(current, record),
          terminalCause: cause, closedAt: null, allowComplete: false, sent: false });
      }
    }

    const stage = classifyDurablePoint(current, record);
    if (current.outboxExhausted) {
      if (!await saveTalk({ terminalCause: 'channel-failure', stopped: true })) return refuse('store');
      return success({ action: 'ended-unpaid', stage, terminalCause: 'channel-failure',
        closedAt: null, allowComplete: false, sent: false, resumeOutbox: false });
    }
    if ((current.contradictions ?? []).length > 0 || current.contradiction) {
      const sendAbortDue = !current.signatureSlots?.agreement && !hasAbortWork(current, record) && !current.stopped;
      if (!await saveTalk({ terminalCause: 'channel-failure', stopped: true })) return refuse('store');
      return success({ action: 'ended-unpaid', stage, terminalCause: 'channel-failure',
        closedAt: null, allowComplete: false, sent: false, sendAbortDue });
    }
    return success({ action: 'resume', stage, staged: orderStaged(current.staged), pending,
      entrySecretReadyToPrune: canPruneEntrySecret(current), resumeOutbox: !current.outboxExhausted && !current.stopped,
      allowComplete: false, sent: false });
  });
}
