import { canonicalize, contentHash, isCanonicalJobId } from '@kynesyslabs/dacs';
import { classifyPurchase, parseRelay, purchaseDeal } from '@kynesyslabs/dacs/wire';
import { kitOperationAdmitted } from '../../kit-operation-guard.mjs';
import { clockTime, time } from './clock.mjs';
import {
  buildAdoptedSessionPatch, buildSessionRecord, checkSellerEnds, classifyCommitCutoff,
  hasRequiredPublishState, matchesPointer, proposalArrivalOf, SELLER_B_MARGIN_MS, SELLER_CUTOFF_MS, talkBlocker,
  validateBoundResult, validateCapabilityRow, validateCommitmentRequest,
} from './purchase-checks.mjs';
import { classifyRepeatedProposal, detectPreClosureBlocker } from './recovery-checks.mjs';

const refuse = code => ({ ok: false, code });
const success = value => ({ ok: true, value });
const same = (left, right) => { try { return canonicalize(left) === canonicalize(right); } catch { return false; } };
const isFn = values => values.every(value => typeof value === 'function');
const validTime = value => Number.isSafeInteger(value) && value >= 0;

function checkBindingSessionEnd(row) {
  return validTime(row?.B) && validTime(row.binding?.session?.expiresAt)
    && validTime(row.B + SELLER_B_MARGIN_MS) && row.binding.session.expiresAt === row.B + SELLER_B_MARGIN_MS;
}

function completeMatches(packet, row, record, agreement) {
  if (!packet || typeof packet !== 'object' || Array.isArray(packet) || packet.kind !== 'complete') return false;
  if (typeof row?.channelId !== 'string' || !row.channelId || packet.channelId !== row.channelId) return false;
  if (record?.channelId !== undefined && packet.channelId !== record.channelId) return false;
  return same(packet.agreement, agreement);
}

async function readBool(fn, jobId) {
  try {
    const value = await fn(jobId);
    return typeof value === 'boolean' ? value : null;
  } catch {
    return null;
  }
}

/**
 * Private seller negotiation purchase coordinator:
 * gates publishing complete behind durable closedAt, restores retention and delegated hash binding
 * before sending or repeating complete through B, adopts via purchaseDeal on the first matching
 * authenticated commitment request through B + 21 min, and closes expired talks unpaid once.
 */
export function createTalkPurchase(host = {}) {
  const {
    talk, lifecycle, directAgreement, agent, capabilityStore, acquireLease, readEnds,
    readAcceptedPresentation, readValuesDigest, readAuthority, readStop, readPurchaseStop,
    talkAllowed, authorized, verifyFinal, verifyEndEvidence, verifyTurn, inspect,
    releasePlace, sendComplete, wall, elapsed, startWall,
  } = host;
  if (!Number.isSafeInteger(startWall) || startWall < 0 || !isFn([
    talk?.withJob, talk?.load, talk?.compareAndSwap, lifecycle?.load, directAgreement,
    agent?.retainTalkAgreement, agent?.transportAgreementOf, agent?.saveAdoptedSession, agent?.readAdoptedSession,
    capabilityStore?.readCapabilityJob, capabilityStore?.bindDelegatedAgreement,
    acquireLease, readEnds, readAcceptedPresentation, readValuesDigest, readAuthority,
    readStop, readPurchaseStop, talkAllowed, authorized, verifyFinal, verifyEndEvidence,
    verifyTurn, inspect, releasePlace, sendComplete, wall, elapsed,
  ])) return refuse('runtime');

  const freshClock = row => clockTime(row.lastClock, wall(), startWall, elapsed());
  const readOnlyDirectHost = row => Object.freeze({
    role: 'seller',
    lifecycle: Object.freeze({ load: (...args) => lifecycle.load(...args) }),
    talk: Object.freeze({ load: (...args) => talk.load(...args), parseRelay, classifyPurchase }),
    nowMs: () => freshClock(row),
    talkAllowed: id => talkAllowed(id) === true,
    ...(typeof host.verifyAgreementContribution === 'function'
      ? { verifyAgreementContribution: host.verifyAgreementContribution }
      : {}),
  });

  async function saveTalk(jobId, saved, patch, at = freshClock(saved)) {
    const next = { ...saved, ...patch, revision: time(saved.revision + 1), lastClock: Math.max(time(saved.lastClock), at) };
    const written = await talk.compareAndSwap('seller', jobId, saved.revision, next);
    return written.status === 'written' ? (written.record ?? next) : null;
  }

  async function loadPair(jobId) {
    const loaded = await talk.load('seller', jobId);
    if (loaded.status !== 'ok' || loaded.record?.storeVersion !== 1
        || loaded.record.role !== 'seller' || loaded.record.jobId !== jobId) return null;
    const life = await lifecycle.load('seller', jobId);
    if (life.status !== 'ok' || life.record?.storeVersion !== 2
        || life.record.role !== 'seller' || life.record.jobId !== jobId) return null;
    return { row: loaded.record, record: life.record };
  }

  async function ensurePlaceReleased(jobId, row) {
    if (row.placeReleased === true) return success(row);
    await releasePlace(jobId);
    const saved = await saveTalk(jobId, row, { placeReleased: true });
    return saved ? success(saved) : refuse('store');
  }

  async function retainAndBindLocked(jobId, row, record) {
    const finalized = record.agreement?.finalized;
    if (!finalized) return refuse('missing');
    if (!checkBindingSessionEnd(row)) return refuse('changed');
    const agreementHash = contentHash({ ...finalized });
    const resolved = await directAgreement(readOnlyDirectHost(row), jobId, 'resolve', { agreementHash });
    if (resolved?.ok !== true || resolved.value?.agreementHash !== agreementHash
        || !same(resolved.value.agreement, finalized)) return refuse(resolved?.code ?? 'agreement');
    const ends = readEnds(jobId);
    const endsCheck = checkSellerEnds(resolved.value.agreement, ends, row.B, record.session?.timeoutMs);
    if (!endsCheck.ok) return endsCheck;
    const stopped = await readBool(readStop, jobId);
    if (stopped === null) return refuse('store');
    if (stopped) return refuse('stopped');
    const presentation = readAcceptedPresentation(jobId);
    const sessionRecord = buildSessionRecord(jobId, presentation?.buyerBundle, presentation?.buyerBundleHash, presentation?.railPin);
    if (!sessionRecord) return refuse('missing');
    const retained = await agent.retainTalkAgreement({ jobId, sessionRecord, agreement: resolved.value.agreement, agreementHash });
    if (retained?.ok === false) return refuse(retained.code ?? 'store');
    const observed = agent.transportAgreementOf(jobId);
    if (!observed || !same(observed, resolved.value.agreement)) return refuse('store');
    let cap;
    let lease;
    try {
      lease = await acquireLease(jobId);
      cap = capabilityStore.readCapabilityJob({ jobId, lease });
    } catch {
      return refuse('store');
    }
    const capCheck = validateCapabilityRow(cap, jobId, agreementHash);
    if (!capCheck.ok) return capCheck;
    if (cap.expiresAt !== ends.session) return refuse('changed');
    let bound;
    try {
      bound = capabilityStore.bindDelegatedAgreement({
        jobId, capabilityDigest: cap.capabilityDigest, agreementHash, expectedGeneration: cap.generation, lease,
      });
    } catch {
      return refuse('changed');
    }
    const boundCheck = validateBoundResult(bound, agreementHash, cap.generation);
    if (!boundCheck.ok) return boundCheck;
    // The agent names the bound Agreement only from its own record. An agent without this port names none.
    const kept = await agent.saveTalkBinding?.({ jobId, agreementHash, generation: bound.generation });
    if (typeof agent.saveTalkBinding === 'function' && kept?.ok !== true) return refuse(kept?.code ?? 'store');
    let current = row;
    if (row.boundHash !== agreementHash || row.boundGeneration !== bound.generation) {
      current = await saveTalk(jobId, row, { boundHash: agreementHash, boundGeneration: bound.generation });
      if (!current) return refuse('store');
    }
    return success({ row: current, agreementHash, generation: bound.generation, resolved: resolved.value });
  }

  const blockerChecks = {
    verifyTurn,
    verifyEndEvidence(row, record, item) {
      if (item?.kind === 'contradiction') return { blocker: true, cause: 'channel-failure' };
      if (item?.kind === 'abort-before-closure' || item?.kind === 'peer-abort') return { blocker: true, cause: 'aborted' };
      return verifyEndEvidence(row, record, item);
    },
  };

  async function publishLocked(jobId, row, record, packet) {
    if (row.terminalCause !== undefined) return refuse(row.terminalCause);
    if (!record.agreement?.finalized) return refuse('missing');
    if (!completeMatches(packet, row, record, record.agreement.finalized)) return refuse('agreement');
    let current = row;
    let activeRecord = record;
    if (current.closedAt == null) {
      const durableStop = await readBool(readStop, jobId);
      if (durableStop === null) return refuse('store');
      let blocker;
      try { blocker = await detectPreClosureBlocker(current, activeRecord, durableStop, blockerChecks); }
      catch { return refuse('store'); }
      if (blocker) {
        if (!await saveTalk(jobId, current, blocker)) return refuse('store');
        return refuse(blocker.terminalCause);
      }
      let finalOk;
      try {
        const verified = await verifyFinal(current, activeRecord);
        finalOk = verified === true || verified?.ok === true;
      } catch { finalOk = false; }
      if (!finalOk) return refuse('agreement');
      const reloaded = await loadPair(jobId);
      if (!reloaded) return refuse('store');
      const stopAfterVerify = await readBool(readStop, jobId);
      if (stopAfterVerify === null) return refuse('store');
      if (reloaded.row.terminalCause !== undefined) return refuse(reloaded.row.terminalCause);
      if (reloaded.row.closedAt != null) return refuse('changed');
      let blockerAfter;
      try { blockerAfter = await detectPreClosureBlocker(reloaded.row, reloaded.record, stopAfterVerify, blockerChecks); }
      catch { return refuse('store'); }
      if (blockerAfter) {
        if (!await saveTalk(jobId, reloaded.row, blockerAfter)) return refuse('store');
        return refuse(blockerAfter.terminalCause);
      }
      if (reloaded.row.revision !== current.revision || reloaded.record.revision !== activeRecord.revision) {
        return refuse('changed');
      }
      current = reloaded.row;
      activeRecord = reloaded.record;
      const arrival = proposalArrivalOf(current, activeRecord);
      const T = activeRecord.session?.timeoutMs;
      if (!validTime(arrival) || !validTime(T)) return refuse('indeterminate');
      const arrivalLimit = arrival + T;
      if (!validTime(arrivalLimit)) return refuse('invalid');
      const freshNow = freshClock(current);
      if (freshNow > Math.min(current.B, arrivalLimit)) {
        const cause = current.B < arrivalLimit ? 'late' : 'timeout';
        if (!await saveTalk(jobId, current, { terminalCause: cause }, freshNow)) return refuse('store');
        return refuse(cause);
      }
      current = await saveTalk(jobId, current, { closedAt: freshNow }, freshNow);
      if (!current) return refuse('store');
    }
    const publishState = hasRequiredPublishState(current, activeRecord);
    if (!publishState.ok) return publishState;
    const stopNow = await readBool(readStop, jobId);
    if (stopNow === null) return refuse('store');
    if (stopNow) return refuse('stopped');
    if (freshClock(current) > current.B) return refuse('late');
    const bound = await retainAndBindLocked(jobId, current, activeRecord);
    if (!bound.ok) return bound;
    const stopBeforeSend = await readBool(readStop, jobId);
    if (stopBeforeSend === null) return refuse('store');
    if (stopBeforeSend) return refuse('stopped');
    if (talkAllowed(jobId) !== true) return refuse('denied');
    if (freshClock(bound.value.row) > bound.value.row.B) return refuse('late');
    if (!completeMatches(packet, bound.value.row, activeRecord, bound.value.resolved.agreement)) return refuse('agreement');
    const sent = await sendComplete(jobId, packet);
    if (sent?.ok !== true) return refuse(sent?.code ?? 'offline');
    return success({ closedAt: bound.value.row.closedAt, agreementHash: bound.value.agreementHash, generation: bound.value.generation, sent: true });
  }

  async function finishAdopted(jobId, row, agreement, agreementHash) {
    const released = await ensurePlaceReleased(jobId, row);
    if (!released.ok) return released;
    const purchaseStop = await readBool(readPurchaseStop, jobId);
    if (purchaseStop === null) return refuse('store');
    if (purchaseStop) return refuse('stopped');
    const valuesDigest = readValuesDigest(jobId, agreementHash);
    const patchCheck = buildAdoptedSessionPatch({ agreement, agreementHash, valuesDigest });
    if (!patchCheck.ok) return patchCheck;
    const existing = await agent.readAdoptedSession(jobId);
    if (existing != null) {
      // A finalized commitment adds these two to the same record later. The adopted values themselves never change.
      const { ...values } = existing;
      delete values.commitment;
      delete values.agreement;
      return same(values, patchCheck.value)
        ? success({ pointer: released.value.purchase, adopted: existing, replayed: true })
        : refuse('changed');
    }
    const saved = await agent.saveAdoptedSession(jobId, patchCheck.value);
    if (saved?.ok === false) return refuse(saved.code ?? 'store');
    return success({ pointer: released.value.purchase, adopted: patchCheck.value, replayed: false });
  }

  async function publishComplete(jobId, packet) {
    if (!kitOperationAdmitted()) return refuse('kit_operation_guard_off');
    if (!isCanonicalJobId(jobId) || !packet) return refuse('invalid');
    return talk.withJob(jobId, async () => {
      const pair = await loadPair(jobId);
      return pair ? publishLocked(jobId, pair.row, pair.record, packet) : refuse('store');
    });
  }

  async function handleRepeatProposal(jobId, packetId, completePacket) {
    if (!kitOperationAdmitted()) return refuse('kit_operation_guard_off');
    if (!isCanonicalJobId(jobId) || typeof packetId !== 'string' || !packetId) return refuse('invalid');
    return talk.withJob(jobId, async () => {
      const pair = await loadPair(jobId);
      if (!pair) return refuse('store');
      const { row, record } = pair;
      const verdict = classifyRepeatedProposal(row, record, packetId);
      if (!verdict.send) {
        if (verdict.action === 'evidence-only') {
          const evidence = [...(row.evidence ?? []), { kind: 'propose', packetId, repeat: true }];
          if (!await saveTalk(jobId, row, { evidence })) return refuse('store');
        }
        return success({ action: verdict.action, sent: false });
      }
      if (!completePacket) return refuse('invalid');
      return publishLocked(jobId, row, record, completePacket);
    });
  }

  async function closeExpired(jobId) {
    if (!kitOperationAdmitted()) return refuse('kit_operation_guard_off');
    if (!isCanonicalJobId(jobId)) return refuse('invalid');
    return talk.withJob(jobId, async () => {
      const pair = await loadPair(jobId);
      if (!pair) return refuse('store');
      let current = pair.row;
      if (current.purchase !== undefined) return refuse('changed');
      if (current.terminalCause !== undefined) {
        const released = await ensurePlaceReleased(jobId, current);
        return released.ok ? success({ terminalCause: current.terminalCause, closedUnpaid: true }) : released;
      }
      const nowMs = freshClock(current);
      const cutoff = current.closedAt != null ? current.B + SELLER_CUTOFF_MS : current.B;
      if (!validTime(cutoff)) return refuse('invalid');
      if (nowMs <= cutoff) return refuse('not_expired');
      const checked = await inspect(structuredClone(current));
      const proof = checked?.value;
      if (checked?.ok !== true || proof?.noIssue !== true || proof.openAttempt !== false
          || proof.commitmentWork !== false || proof.payment !== false) return refuse('uncertain');
      const cause = current.closedAt == null && current.stopped ? 'stopped' : 'late';
      current = await saveTalk(jobId, current, { terminalCause: cause }, nowMs);
      if (!current) return refuse('store');
      const released = await ensurePlaceReleased(jobId, current);
      return released.ok ? success({ terminalCause: cause, closedUnpaid: true }) : released;
    });
  }

  async function adoptOnCommitmentRequest(jobId, request) {
    if (!kitOperationAdmitted()) return refuse('kit_operation_guard_off');
    if (!isCanonicalJobId(jobId)) return refuse('invalid');
    const pre = await talk.withJob(jobId, async () => {
      const pair = await loadPair(jobId);
      if (!pair) return refuse('store');
      const { row, record } = pair;
      const expected = {
        boundHash: row.boundHash,
        sessionId: row.binding?.session?.id,
        generation: row.boundGeneration,
        contextScopeHash: row.binding?.contextScopeHash,
        ...(row.binding?.scope !== undefined ? { scope: row.binding.scope } : {}),
      };
      const reqCheck = validateCommitmentRequest(request, jobId, expected);
      if (!reqCheck.ok) return reqCheck;
      if (row.purchase !== undefined) {
        if (!matchesPointer(row.purchase, jobId, request.agreementHash)) return refuse('changed');
        const released = await ensurePlaceReleased(jobId, row);
        if (!released.ok) return released;
        const resolved = await directAgreement(readOnlyDirectHost(released.value), jobId, 'resolve', { agreementHash: request.agreementHash });
        if (resolved?.ok !== true) return refuse(resolved?.code ?? 'agreement');
        return { done: true, result: await finishAdopted(jobId, released.value, resolved.value.agreement, request.agreementHash) };
      }
      const blocker = talkBlocker(row, record);
      if (blocker) return refuse(blocker);
      const cutoff = classifyCommitCutoff(request.admittedAt, freshClock(row), row.B);
      if (!cutoff.ok) return cutoff.code === 'late' ? { late: true } : cutoff;
      const stopped = await readBool(readStop, jobId);
      if (stopped === null) return refuse('store');
      if (stopped) return refuse('stopped');
      return { done: false, arrival: proposalArrivalOf(row, record) };
    });
    if (pre?.ok === false) return pre;
    if (pre.late) {
      await closeExpired(jobId);
      return refuse('late');
    }
    if (pre.done) return pre.result;

    let pendingSwap = null;
    let committedRow = null;
    let swapFailure = null;
    const rowRef = { current: null };
    const jobViewRef = { current: null };
    const dealHost = {
      withJob: (id, run) => talk.withJob(id, async () => {
        const pair = await loadPair(id);
        if (!pair) return refuse('store');
        const { row, record } = pair;
        const authority = readAuthority(id);
        const ends = readEnds(id);
        const stop = await readBool(readStop, id);
        const purchaseStop = await readBool(readPurchaseStop, id);
        if (!authority || !ends || stop === null || purchaseStop === null) return refuse('missing');
        const blocker = talkBlocker(row, record);
        if (blocker) return refuse(blocker);
        if (row.purchase !== undefined) return refuse('changed');
        if (row.boundHash !== request.agreementHash || row.boundGeneration !== request.generation) return refuse('changed');
        if (!checkBindingSessionEnd(row) || !validTime(ends.session) || ends.session !== row.B + SELLER_B_MARGIN_MS) {
          return refuse('changed');
        }
        rowRef.current = row;
        jobViewRef.current = {
          priceTalk: true, role: 'seller', operationId: id, jobId: id, authority,
          lifecycle: { revision: record.revision, session: record.session, finalized: record.agreement?.finalized },
          talk: { revision: row.revision, endsAt: row.B, closedAt: row.closedAt, terminal: row.terminalCause, purchase: row.purchase },
          stopped: row.purchase ? purchaseStop : stop,
          ends, arrivedAt: pre.arrival, boundHash: row.boundHash,
          admission: { agreementHash: request.agreementHash, admittedAt: request.admittedAt },
        };
        const result = await run();
        if (result.ok !== true || !pendingSwap) return result;
        const latest = await loadPair(id);
        if (!latest) { swapFailure = 'store'; return refuse('store'); }
        if (latest.row.revision !== pendingSwap.rev || latest.record.revision !== pendingSwap.lifeRev) {
          swapFailure = 'changed'; return refuse('changed');
        }
        const latestBlocker = talkBlocker(latest.row, latest.record);
        if (latestBlocker) { swapFailure = latestBlocker; return refuse(latestBlocker); }
        if (latest.row.purchase !== undefined || latest.row.boundHash !== request.agreementHash
            || latest.row.boundGeneration !== request.generation || !checkBindingSessionEnd(latest.row)) {
          swapFailure = 'changed'; return refuse('changed');
        }
        const recheckStop = await readBool(readStop, id);
        const recheckPurchaseStop = await readBool(readPurchaseStop, id);
        if (recheckStop === null || recheckPurchaseStop === null) { swapFailure = 'store'; return refuse('store'); }
        if (recheckStop || recheckPurchaseStop) { swapFailure = 'stopped'; return refuse('stopped'); }
        const latestAuthority = readAuthority(id);
        const latestEnds = readEnds(id);
        if (!latestAuthority || !latestEnds) { swapFailure = 'missing'; return refuse('missing'); }
        if (!same(latestAuthority, jobViewRef.current.authority)) { swapFailure = 'changed'; return refuse('changed'); }
        if (!validTime(latestEnds.session) || latestEnds.session !== latest.row.B + SELLER_B_MARGIN_MS) {
          swapFailure = 'changed'; return refuse('changed');
        }
        const deadline = result.value?.agreement?.terms?.deadline;
        if (!validTime(deadline) || ['session', 'delegation', 'command'].some(k => !validTime(latestEnds[k]) || latestEnds[k] >= deadline)) {
          swapFailure = 'agreement'; return refuse('agreement');
        }
        const latestView = {
          priceTalk: true, role: 'seller', operationId: id, jobId: id, authority: latestAuthority,
          lifecycle: { revision: latest.record.revision, session: latest.record.session, finalized: latest.record.agreement?.finalized },
          talk: { revision: latest.row.revision, endsAt: latest.row.B, closedAt: latest.row.closedAt, terminal: latest.row.terminalCause, purchase: latest.row.purchase },
          stopped: recheckStop || recheckPurchaseStop,
          ends: latestEnds, arrivedAt: pre.arrival, boundHash: latest.row.boundHash,
          admission: { agreementHash: request.agreementHash, admittedAt: request.admittedAt },
        };
        if (authorized(latestView, request.agreementHash, 'adopt') !== true || talkAllowed(id) !== true) {
          swapFailure = 'denied'; return refuse('denied');
        }
        const at = freshClock(latest.row);
        const rowCutoff = latest.row.B + SELLER_CUTOFF_MS;
        if (!validTime(rowCutoff)) { swapFailure = 'invalid'; return refuse('invalid'); }
        // The wire window also ends one millisecond before credential expiry.
        // Only crossing the seller cutoff takes precedence over expired credentials.
        if (at > rowCutoff) { swapFailure = 'late'; return refuse('late'); }
        const expires = Math.min(latestEnds.session, latestEnds.delegation, latestEnds.command);
        if (at >= expires) { swapFailure = 'expired'; return refuse('expired'); }
        if (at > pendingSwap.through) { swapFailure = 'changed'; return refuse('changed'); }
        const commitmentRequest = {
          agreementHash: request.agreementHash,
          sessionId: request.sessionId,
          generation: request.generation,
          contextScopeHash: request.contextScopeHash,
          admittedAt: request.admittedAt,
          ...(request.scope !== undefined ? { scope: structuredClone(request.scope) } : {}),
        };
        const saved = await saveTalk(id, latest.row, { purchase: pendingSwap.pointer, commitmentRequest }, at);
        if (!saved) { swapFailure = 'store'; return refuse('store'); }
        committedRow = saved;
        return result;
      }),
      read: id => {
        if (!jobViewRef.current) return undefined;
        const freshAuthority = readAuthority(id);
        const freshEnds = readEnds(id);
        if (!freshAuthority || !freshEnds) return undefined;
        jobViewRef.current = { ...jobViewRef.current, authority: freshAuthority, ends: freshEnds };
        return jobViewRef.current;
      },
      clock: () => freshClock(rowRef.current),
      authorized: (job, hash, purpose) => authorized(job, hash, purpose) === true,
      talkAllowed: id => talkAllowed(id) === true,
      resolve: (id, op, input) => directAgreement(readOnlyDirectHost(rowRef.current), id, op, input),
      swap: (job, pointer, through) => {
        if (pendingSwap || job.talk.purchase || job.talk.terminal) return false;
        pendingSwap = { pointer, through, rev: job.talk.revision, lifeRev: job.lifecycle.revision };
        return true;
      },
    };

    const deal = await purchaseDeal(dealHost, jobId, request.agreementHash, 'adopt');
    if (deal.ok !== true) {
      if ((deal.code === 'late' || swapFailure === 'late') && !committedRow) await closeExpired(jobId);
      return refuse(swapFailure ?? deal.code);
    }
    return talk.withJob(jobId, async () => {
      const pair = await loadPair(jobId);
      if (!pair || !matchesPointer(pair.row.purchase, jobId, request.agreementHash)) return refuse('store');
      return finishAdopted(jobId, pair.row, deal.value.agreement, request.agreementHash);
    });
  }

  return success(Object.freeze({
    publishComplete, handleRepeatProposal, adoptOnCommitmentRequest, closeExpired,
  }));
}
