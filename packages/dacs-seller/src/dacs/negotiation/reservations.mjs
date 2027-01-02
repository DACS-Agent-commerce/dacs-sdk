import { canonicalize, isCanonicalJobId, sameCanonicalClaimIdentity } from '@kynesyslabs/dacs';
import { boundedCall } from '../bounded-call.mjs';
import { addressForClaim } from '../demos-claims.mjs';
import { pinValid, TERMINAL_CONTEXT_STATES } from '../seller-transport-auth.mjs';
import { sellerWindow } from './clock.mjs';
import { bindingAdvances } from './talk-schema.mjs';
import { kitOperationAdmitted } from '../../kit-operation-guard.mjs';

const minute = 60_000;
const unpaidEnds = new Set(['denied', 'rejected', 'stopped', 'aborted', 'timeout', 'late', 'max-turns', 'channel-failure']);
const uint = (value) => Number.isSafeInteger(value) && value >= 0;
const text = (value) => typeof value === 'string' && value.length > 0;
const hash = (value) => text(value) && /^[a-f0-9]{64}$/.test(value);
const same = (left, right) => canonicalize(left) === canonicalize(right);
const ok = (value) => ({ ok: true, value });
const refuse = (code) => ({ ok: false, code });
const held = Object.freeze(refuse('store'));
const invalidClock = new RangeError('invalid clock');
const cutoff = row => row.closedAt === undefined ? row.B : row.B + 21 * minute;
const requestFields = ['jobId', 'buyer', 'seller', 'listingPin', 'contextScopeHash', 'continuation'];
const read = work => boundedCall(work, { timeoutMs: 10_000 }).catch(() => refuse('unknown'));

function validSettings(settings) {
  return settings !== null && typeof settings === 'object' && !Array.isArray(settings)
    && (settings.answerMode === 'ask' || settings.answerMode === 'rules')
    && Object.keys(settings).every(name => ['answerMode', 'lowestPrice', 'aimPrice'].includes(name));
}

function validBinding(binding) {
  return isCanonicalJobId(binding?.jobId) && text(binding.operationId) && pinValid(binding.listingPin)
    && hash(binding.contextScopeHash) && text(binding.session?.id)
    && addressForClaim(binding.buyer) === binding.wallet && addressForClaim(binding.seller) !== binding.wallet;
}

function validRecord(row) {
  const { jobId, binding, B, lastClock, reservation, closedAt, purchase } = row;
  return row.storeVersion === 1 && row.role === 'seller' && uint(row.revision)
    && validBinding(binding) && binding.jobId === jobId && uint(binding.session.expiresAt)
    && uint(B) && B === binding.session.expiresAt - 30 * minute
    && uint(reservation?.at) && reservation.at <= B && uint(lastClock) && lastClock >= reservation.at
    && row.paused === false && typeof row.stopped === 'boolean' && text(row.settingsRevision) && validSettings(row.settings)
    && (row.terminalCause === undefined || unpaidEnds.has(row.terminalCause))
    && (closedAt === undefined || (uint(closedAt) && closedAt >= reservation.at && closedAt <= B && closedAt <= lastClock
      && (row.terminalCause === undefined
        || (purchase === undefined && (row.terminalCause === 'late' || row.terminalCause === 'stopped')))))
    && (purchase === undefined || (closedAt !== undefined && purchase?.jobId === jobId
      && purchase.operationId === jobId && hash(purchase.agreementHash)));
}

function endOf(row, evidence, at) {
  if (row.purchase) return null;
  if (row.closedAt === undefined && row.stopped && (!row.terminalCause || row.terminalCause === 'stopped')) return 'stopped';
  if (row.closedAt !== undefined) {
    if (row.terminalCause === 'late' || row.terminalCause === 'stopped') return row.terminalCause;
    return at > cutoff(row) ? 'late' : null;
  }
  if (row.terminalCause !== undefined) return row.terminalCause === evidence.terminalCause ? row.terminalCause : null;
  if (evidence.terminalCause !== undefined) return unpaidEnds.has(evidence.terminalCause) ? evidence.terminalCause : null;
  return at > cutoff(row) ? 'late' : null;
}

// The context route accepts only true. Local callers can also read a refusal or the saved ending.
function outcome(row, created = false) {
  return ok({ created, resume: (row.closedAt !== undefined || !row.stopped) && !row.terminalCause && !row.purchase,
    terminalCause: row.terminalCause ?? null, revision: row.revision });
}

/**
 * Bind once under the account lease. Without a talk host the ordinary reader remains in charge.
 * admissionKind reads the trusted purchase kind synchronously. readBinding authenticates the
 * full saved scope and session. inspect verifies ending evidence and
 * reconciles attempts and possible issue under the job lock. cleanup observes the terminal state
 * through the transport store's synchronous session adapter.
 */
export function createTalkReservations(ordinary, host) {
  const { talk, now, readBinding, inspect, cleanup, maxOpenTalks, maxOpenPerBuyer, settings, settingsRevision } = host ?? {};
  const states = new Map();
  const cleaned = new Set();
  let complete = host === undefined;

  function sessionState(target) {
    if (states.has(target.jobId)) return complete ? states.get(target.jobId) : null;
    if (!complete) {
      try { if (host.admissionKind?.(target.jobId) !== 'fixed') return null; } catch { return null; }
    }
    return ordinary(target);
  }

  function clock(floor = 0) {
    const time = now();
    const elapsed = performance.now();
    const running = Math.floor(performance.timeOrigin + elapsed);
    if (!uint(time) || elapsed < 0 || !uint(running)) throw invalidClock;
    return Math.max(time, running, floor);
  }

  async function review(saved) {
    const { jobId } = saved;
    const loaded = await talk.load('seller', jobId);
    if (loaded.status !== 'ok' || !validRecord(loaded.record) || !bindingAdvances(saved.binding, loaded.record.binding)
        || loaded.record.revision < saved.revision) throw new Error('store');
    const row = loaded.record;
    const checked = await read(() => inspect(structuredClone(row)));
    const proof = checked?.value;
    if (checked?.ok !== true || proof?.noIssue !== true || proof.openAttempt !== false
        || proof.commitmentWork !== false || proof.payment !== false
        || (proof.terminalCause !== undefined && !unpaidEnds.has(proof.terminalCause))) {
      return { row, counted: !row.purchase, uncertain: true };
    }
    const at = clock(row.lastClock);
    const terminalCause = endOf(row, proof, at);
    const purchaseEnded = Boolean(row.purchase && at >= row.binding.session.expiresAt);
    if (row.terminalCause && row.terminalCause !== terminalCause) return { row, counted: !row.purchase, uncertain: true };
    if (!row.terminalCause && (terminalCause || at > row.lastClock)) {
      const next = { ...row, revision: row.revision + 1, lastClock: at };
      if (terminalCause) next.terminalCause = terminalCause;
      const result = await talk.compareAndSwap('seller', jobId, row.revision, next);
      if (result.status === 'stale' || result.status === 'conflict') {
        const latest = await talk.load('seller', jobId);
        if (latest.status === 'ok' && validRecord(latest.record) && bindingAdvances(row.binding, latest.record.binding)) {
          return { row: latest.record, counted: !latest.record.purchase, uncertain: true };
        }
      }
      if (result.status !== 'written') throw new Error('store');
      return { row: next, counted: !terminalCause && !next.purchase, ended: Boolean(terminalCause) || purchaseEnded };
    }
    return { row, counted: !terminalCause && !row.purchase, ended: Boolean(terminalCause) || purchaseEnded };
  }

  // Publish a synchronous view only after every durable record has been accounted for.
  async function sweepLocked() {
    const inventory = await talk.inventory();
    if (inventory?.ok !== true || !Array.isArray(inventory.value)) throw new Error('store');
    const jobs = new Map();
    for (const row of inventory.value) {
      if (!validRecord(row) || jobs.has(row.jobId)) throw new Error('store');
      jobs.set(row.jobId, row);
    }
    for (const id of states.keys()) if (!jobs.has(id)) throw new Error('store');
    const places = [];
    for (const row of jobs.values()) {
      await talk.withJob(row.jobId, async () => {
        const place = await review(row);
        if (place.row.terminalCause && !place.row.purchase) await talk.reportPlace?.(place.row, !place.counted);
        places.push(place);
      });
    }
    for (const { row, ended } of places) {
      states.set(row.jobId, ended ? 'negotiate-failed' : null);
    }
    complete = true;
    for (const [jobId, state] of states) {
      if (!state || cleaned.has(jobId)) continue;
      if (!kitOperationAdmitted()) throw new Error('store');
      const observed = cleanup({ jobId }, 'cleanup');
      if (!TERMINAL_CONTEXT_STATES.has(observed) || observed === 'finalised') throw new Error('store');
      cleaned.add(jobId);
    }
    return places;
  }

  async function admit(request, places, open) {
    const { continuation, ...scope } = request;
    const { jobId } = scope;
    const authenticated = await read(() => readBinding(structuredClone(request)));
    if (authenticated?.ok !== true) return refuse(authenticated?.code === 'unknown' ? 'unknown' : 'missing');
    let binding;
    try {
      binding = structuredClone(authenticated.value);
      if (!binding?.session) return refuse('missing');
      if (!validBinding(binding)) return refuse('invalid');
      canonicalize(binding);
      const { buyer, seller, listingPin, contextScopeHash } = binding;
      if (!same(scope, { jobId: binding.jobId, buyer, seller, listingPin, contextScopeHash })) return refuse('changed');
    } catch { return refuse('invalid'); }
    const { buyer, seller, operationId, wallet, session } = binding;
    const existing = places.find(({ row }) => row.jobId === jobId);
    // The request knows only the reserved part. The saved row may have gained the later facts since.
    if (existing && !bindingAdvances(binding, existing.row.binding)) return refuse('changed');
    if (places.some(({ row }) => row.jobId !== jobId && row.binding.operationId === operationId)) return refuse('busy');
    if (existing) {
      if (existing.uncertain) return refuse('unknown');
      return talk.withJob(jobId, async () => {
        const latest = await talk.load('seller', jobId);
        if (latest.status !== 'ok' || !same(existing.row, latest.record)) return held;
        if (!existing.row.terminalCause && !existing.row.purchase && clock(existing.row.lastClock) > cutoff(existing.row)) return refuse('late');
        return outcome(existing.row);
      });
    }
    if (continuation || !uint(session.expiresAt)) return refuse('missing');
    // Before the checks, the saved binding has only the pin. Use the seller's
    // own Listing until the complete binding carries its authenticated bytes.
    let windowAt;
    try {
      const listing = binding.listingBytes === undefined ? host.listing : JSON.parse(binding.listingBytes);
      const { timeoutSec, maxTurns } = listing.pipeline[0].parameters;
      const listingEnd = listing.validity.notAfter;
      windowAt = now => sellerWindow({ now, sessionEnd: session.expiresAt, listingEnd, timeoutSec, maxTurns });
      if (!windowAt(clock())) return refuse('late');
    } catch { return refuse('changed'); }
    const byBuyer = open.filter(({ row }) => sameCanonicalClaimIdentity(row.binding.buyer, buyer));
    if (open.length >= maxOpenTalks || byBuyer.length >= maxOpenPerBuyer
        || byBuyer.some(({ row }) => sameCanonicalClaimIdentity(row.binding.seller, seller))
        || open.some(({ row }) => row.binding.wallet === wallet)) return refuse('busy');

    return talk.withJob(jobId, async () => {
      const loaded = await talk.load('seller', jobId);
      if (loaded.status !== 'missing') return held;
      const at = clock();
      const window = windowAt(at);
      if (!window) return refuse('late');
      const { B } = window;
      const record = { storeVersion: 1, role: 'seller', revision: 0, jobId, binding, B, reservation: { at },
        lastClock: at, settings, settingsRevision, stopped: false, paused: false, signatureSlots: {} };
      complete = false;
      const result = await talk.create(record);
      if (result.status !== 'created') {
        if (result.status !== 'existing' && result.status !== 'conflict') return held;
        const found = result.status === 'conflict' ? await talk.load('seller', jobId) : result;
        if (result.status === 'conflict' && found.status !== 'ok') return held;
        if (!validRecord(found.record)) return held;
        if (!same(binding, found.record.binding)) return refuse('changed');
        if (!same(record, found.record)) return held;
      }
      states.set(jobId, null);
      complete = true;
      return outcome(record, result.status === 'created');
    });
  }

  async function run(request) {
    if (![talk?.withCapacity, talk?.withJob, talk?.inventory, talk?.load, talk?.create, talk?.compareAndSwap,
      now, inspect, cleanup, readBinding].every((fn) => typeof fn === 'function')) return refuse('runtime');
    if (!uint(maxOpenTalks) || !uint(maxOpenPerBuyer) || !maxOpenPerBuyer || maxOpenPerBuyer > maxOpenTalks
        || !validSettings(settings) || !text(settingsRevision)) return refuse('invalid');
    try {
      return await talk.withCapacity(async () => {
        const places = await sweepLocked();
        const open = places.filter(({ counted }) => counted);
        return request === undefined ? ok({ used: open.length, limit: maxOpenTalks }) : admit(request, places, open);
      });
    } catch (error) {
      complete = false;
      if (error === invalidClock) return refuse('invalid');
      return held;
    }
  }

  async function reserve(request) {
    try {
      if (!request || typeof request !== 'object' || Reflect.ownKeys(request).length !== requestFields.length
          || !requestFields.every(name => Object.hasOwn(request, name)) || typeof request.continuation !== 'boolean'
          || !pinValid(request.listingPin)) return refuse('invalid');
      canonicalize(request);
      return run(structuredClone(request));
    } catch { return refuse('invalid'); }
  }
  const reserveTalk = async (request) => (await reserve(request)).value?.resume === true;
  return Object.freeze({ sessionState, reserve, reserveTalk, sweep: () => run() });
}
