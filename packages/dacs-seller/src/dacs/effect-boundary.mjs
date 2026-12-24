// The kit's effect boundary (K0): every signature that authorizes an effect and every
// transmission passes EB1 to EB9 in order, under one actor-local fence, with its signed
// bytes and dispatch intent durable before anything leaves the process. The seller's wallet
// CREATEs reach it through runCreate (devnet-demo/create-pass.mjs). Errors are WireError
// (code, status, cause kept) or the guard's own error.
import { createHash } from 'node:crypto';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { WireError, assertTp1Binding } from '@kynesyslabs/dacs/wire';
import { HOST_CLOSED } from '../host-effect-gate.mjs';
import { assertKitOperationAdmitted } from '../kit-operation-guard.mjs';
import { sellerDiagnostic } from '../seller-diagnostics.mjs';
import { MAX_SUSPENSION_RECORDS, SUSPENSION_CAUSES, isOperationId, resumeHashOf } from './operation-suspension.mjs';

// Monotonic window in milliseconds: one for the reads of EB1 to EB4, one that starts when the fence is acquired and covers the reads of EB5r to EB8f, and one that starts when each call to a signer passed to signPass or pass, or to the transport, is made. The inner signer of signerFor is not cut off by it.
const EFFECT_READ_DEADLINE_MS = 10000;
// Longest wait for the actor fence, in milliseconds.
const EFFECT_FENCE_TIMEOUT_MS = 10000;
const MAX_SIGNED_BYTES = 262144;
// Stops seen without the fence that may wait to be recorded, the cause-chain depth searched for a stop, and the other ids a pass may consult.
const MAX_PENDING_STOPS = 256, MAX_STOP_CAUSE_DEPTH = 4, MAX_SUSPENSION_OF = 2;
const OPERATION_SUSPENDED = 'operation_suspended';
// The consult's answer for an operation it refuses (suspended, full or unreadable).
const REFUSED = Symbol('refused');
const MAX_CAUSE_MESSAGE_LENGTH = 256;
const UNDESCRIBABLE_CAUSE_MESSAGE = 'the thrown value has no string form';
const STAGES = ['dispatch', 'confirm', 'broadcast'];
const JOB_OPERATION_CLASSES = ['job-create', 'payment-evidence', 'job-resume'];
// Whether the retained bytes may be sent again after an earlier stage may have reached transport (K0 lane policy).
const KINDS = { 'native-transaction': { mayResend: false }, 'seller-create': { mayResend: true }, 'wire-request': { mayResend: true } };
const NOT_STOPPED_STATUS = 503;
/** The wallet journals' per-write ceiling, in OS (10^9 OS per DEM): 50 DEM. A journal compares it with the whole debit of a write: its fees plus the storage and gas burns. The approval policy has its own limit (also 50 DEM by default, `SELLER_POLICY_DEFAULTS`) and the effect boundary takes its limit from its caller; neither reads this constant. */
export const WRITE_FEE_CEILING_OS = 50_000_000_000n;

const assertAdmitted = () => assertKitOperationAdmitted('effectBoundary');
const refuse = (code, detail, cause, status = 500) => new WireError(code, status, detail, cause);
const timeoutCause = (ms) => Object.assign(new Error(`no answer within ${ms} ms`), { name: 'TimeoutError' });
const parseOs = (value) => (typeof value === 'bigint' && value >= 0n ? value : typeof value === 'string' && /^\d+$/.test(value) ? BigInt(value) : null);
const hashOf = (bytes) => createHash('sha256').update(bytes).digest('hex');
// What a history record keeps of a refusal or a transport error: its code (or name) and a bounded message. A thrown value with no string form gets a fixed description.
const describeCause = (error) => {
  try { return { code: String(error?.code ?? error?.name ?? 'Error'), message: String(error?.message ?? error).slice(0, MAX_CAUSE_MESSAGE_LENGTH) }; } catch { return { code: 'Error', message: UNDESCRIBABLE_CAUSE_MESSAGE }; }
};
// The artifact's `${stage}-started` records with no durable withheld record of their own: each may have reached transport.
const unwithdrawnStarts = (records, artifactHash) => records.filter((record) => record.artifactHash === artifactHash && record.state.endsWith('-started')
  && !records.some((other) => other.state === record.state.replace('-started', '-withheld') && other.of === record.seq));

// The artifact's confirmation is established by its own acknowledgement, or by a readback that found that confirm transmission (an `observed` record whose `of` is a `confirm-started` record of the artifact).
const confirmationEstablished = (records, artifactHash) => records.some((record) => record.artifactHash === artifactHash && (record.state === 'confirm-acknowledged'
  || (record.state === 'observed' && records.some((started) => started.seq === record.of && started.state === 'confirm-started' && started.artifactHash === artifactHash))));

// Whether a stored `observed` record holds this result. A result that cannot be written never matches, so the append reports it.
const sameResult = (record, result) => {
  try { return canonicalize({ result: record.result }) === canonicalize({ result }); } catch { return false; }
};

// A pass's job class and private current-authorization check come only from jobPassContext, never from a request.
const contexts = new WeakSet();
const brand = (context) => { contexts.add(context); return Object.freeze(context); };
const PLAIN_CONTEXT = brand({ operationClass: null, currentAuthorization: null });
// The binding each boundary was built over, so a composition can check that a boundary is the host's.
const boundaryBindings = new WeakMap();
// Each fence token, mapped to a reader of its pass's remaining window (effectPassRemainingMs).
const passWindows = new WeakMap();

/**
 * The private context of a seller job pass: its class ('job-create', 'payment-evidence' or 'job-resume')
 * and `currentAuthorization()`, a synchronous check of settlement credit, job ownership and the validated
 * revision that returns true or throws its cause. A job pass without a usable check refuses. A 'job-resume'
 * context may also carry an explicit resume `{ operationId, requestHash | retainedHash, acknowledged }`: the
 * suspended operation it names (the boundary's id rule), exactly one hash (resumeHashOf: a buyer's request hash or
 * the retained CREATE's hash) and `acknowledged(answer)`, which must return true for what the pass's work resolved
 * with before that operation's suspension is cleared. Throws TypeError for an unknown class or any other resume.
 * Composition code only: the boundary refuses any other object.
 */
export function jobPassContext(operationClass, currentAuthorization, resume = null) {
  if (!JOB_OPERATION_CLASSES.includes(operationClass)) throw new TypeError(`operationClass must be one of ${JOB_OPERATION_CLASSES.join(', ')}`);
  if (resume === null) return brand({ operationClass, currentAuthorization });
  if (operationClass !== 'job-resume') throw new TypeError('only a job-resume pass carries an explicit resume');
  const hash = resumeHashOf(resume);
  if (hash === null || !isOperationId(resume.operationId) || typeof resume.acknowledged !== 'function') {
    throw new TypeError('a resume is { operationId, exactly one of requestHash and retainedHash in 64 lower-case hex, acknowledged: function }');
  }
  return brand({ operationClass, currentAuthorization, operationId: resume.operationId, ...hash, acknowledged: resume.acknowledged });
}

function assertCurrentAuthorization({ operationClass, currentAuthorization }) {
  if (operationClass === null) return;
  if (typeof currentAuthorization !== 'function') throw refuse('context_authorization_required', `a ${operationClass} pass has no current-authorization check`);
  const result = currentAuthorization();
  if (result === true) return;
  if (typeof result?.then === 'function') Promise.resolve(result).catch(() => {});
  throw refuse('context_authorization_refused', typeof result?.then === 'function' ? 'the check answered asynchronously' : 'the check did not return true');
}

// Waits for `work` until the window's deadline: { value } or { timedOut: true }; a late answer is ignored and never unhandled.
function within(clock, deadline, work) {
  return new Promise((resolve, reject) => {
    const remaining = deadline - clock.now();
    if (remaining <= 0) return resolve({ timedOut: true });
    const cancel = clock.after(remaining, () => resolve({ timedOut: true }));
    Promise.resolve().then(work).then(
      (value) => resolve(clock.now() < deadline ? { value } : { timedOut: true }),
      (error) => clock.now() < deadline ? reject(error) : resolve({ timedOut: true }),
    ).finally(cancel);
  });
}

// FIFO actor fence. A waiter that timed out leaves the queue, so a release can never grant it; one that waits Infinity never times out.
function createFence(clock) {
  let holder = null;
  const waiting = [];
  const grantNext = () => {
    while (holder === null && waiting.length > 0) {
      const waiter = waiting.shift();
      waiter.cancel();
      if (clock.now() >= waiter.deadline) {
        waiter.reject(refuse('tp1_fence_timeout', undefined, timeoutCause(EFFECT_FENCE_TIMEOUT_MS)));
        continue;
      }
      holder = waiter.token;
      waiter.resolve(waiter.token);
    }
  };
  return {
    acquire: (waitMs = EFFECT_FENCE_TIMEOUT_MS) => new Promise((resolve, reject) => {
      const waiter = { token: Object.freeze({}), resolve, reject, deadline: clock.now() + waitMs, cancel: () => {} };
      if (waitMs !== Infinity) waiter.cancel = clock.after(waitMs, () => {
        waiting.splice(waiting.indexOf(waiter), 1);
        reject(refuse('tp1_fence_timeout', undefined, timeoutCause(EFFECT_FENCE_TIMEOUT_MS)));
      });
      waiting.push(waiter);
      grantNext();
    }),
    release(token) { if (holder === token) { holder = null; grantNext(); } },
  };
}

// The shape of `op`; a pass also requires it to carry the current pin version (checkOperationPin).
function checkOperation(op) {
  const malformed = (field) => refuse('eb_operation_invalid', `${field} is missing or malformed`);
  if (op === null || typeof op !== 'object') throw malformed('op');
  if (!isOperationId(op.operationId)) throw malformed('operationId');
  if (op.suspensionOf !== undefined && !(Array.isArray(op.suspensionOf) && op.suspensionOf.length > 0 && op.suspensionOf.length <= MAX_SUSPENSION_OF
    && op.suspensionOf.every(isOperationId))) throw malformed('suspensionOf');
  if (typeof op.lane !== 'string' || op.lane === '') throw malformed('lane');
  if (!Object.hasOwn(KINDS, op.kind)) throw malformed('kind');
  if (typeof op.paidWrite !== 'boolean') throw malformed('paidWrite');
  if (op.approvalRef != null && typeof op.approvalRef.revision !== 'function') throw malformed('approvalRef');
  if (op.k1Rev != null && typeof op.k1Rev.current !== 'function') throw malformed('k1Rev');
}

function checkOperationPin(op, pinVersion) {
  if (op.pinVersion !== pinVersion) throw refuse('pin_version_retired', 'the operation is stamped with another pin version');
}

function assertStage(stage) {
  if (!STAGES.includes(stage)) throw refuse('eb_operation_invalid', `stage must be one of ${STAGES.join(', ')}`);
}

/**
 * Builds the kit's effect boundary over `{ stopped, binding, currentLocal, assertLocalEffectAdmission, feeCeilingOs, history, clock, suspensions }`:
 * `stopped()` the required stop check (boolean or promise of one), `binding` from bindTp1Profile,
 * `currentLocal()` the actor's connection, `assertLocalEffectAdmission()` the host's required synchronous admission (it throws to refuse,
 * unchanged; called around every stop check's await and with no await before every signer and transport call), `feeCeilingOs` the per-write ceiling in OS (decimal string or
 * bigint; null refuses paid writes with fee_ceiling_required), `history` a createEffectHistory(), `clock`
 * `{ now(), after(ms, callback) -> cancel }` on a monotonic source. The kit guard is read at every check.
 * Throws TypeError for a missing or malformed input. An `op` is `{ operationId, lane, kind, paidWrite,
 * debitOs, approvalRef, k1Rev, pinVersion, suspensionOf, resumesAfterStop, resumesUnsigned }`: `kind` is 'native-transaction' (never sent twice in a
 * stage), 'seller-create' or 'wire-request' (retained bytes may be sent again by a new pass);
 * `approvalRef` null or `{ revision() }` (null once the hold is gone); `k1Rev` null or `{ expected, current() }`.
 * `suspensions` is a createOperationSuspensions(); `suspensionOf` is absent or one or two other operation ids.
 * `resumesAfterStop: true` marks a paid order's operation: a stop refuses it only while the stop lasts and is not recorded as its
 * suspension, so its next pass after the stop runs. The guard switched off is recorded for it as for any other operation.
 * `resumesUnsigned: true` marks an operation that no record shows as signed: a stop of its pass is recorded with the mark
 * `unsigned: true` unless that pass ran its last check before an effect, and its next pass clears a suspension with that mark before
 * its work. A pass whose stop has the mark can no longer pass that check. The guard switched off never gets the mark.
 * A stop refusal (SUSPENSION_CAUSES; a stop-check timeout only at EB2) that a pass observes is recorded under the fence as the
 * operation's suspension before the refusal leaves, or logged once as `seller-suspension:` on stderr when it cannot be. Each
 * `withFence` pass refuses `seller_stopped` (503, cause 'operation_suspended') while its operation or a `suspensionOf` id is
 * suspended, at its lane's bound or unreadable. The one exception is a pass whose jobPassContext resume names its own suspended
 * operation: it runs its full pass, and once its work resolves with an answer the context's `acknowledged` returns true for, the
 * suspension it read under the fence is cleared by compare-and-set before the fence is released. A lost or failed clear keeps the
 * suspension, is logged once as `seller-suspension:` (seller_suspension_resume_lost), and the pass's answer stands.
 * Every method rejects (`signerFor` throws) with a WireError naming K0's refusal code, keeping its cause; a
 * callback's own error (a signer, a transport, `currentAuthorization`) is passed through unchanged. A signer
 * given to `signPass` or `pass`, or a transport, that has not answered 10,000 ms after it was called refuses
 * `eb_sign_timeout` or `eb_send_timeout` and the fence is released; the inner signer of `signerFor` has no
 * time limit of its own and holds the fence until it answers. A send that timed out is recorded as the
 * stage's `-unknown` state, and until it settles every other signing (also through `signerFor`) or dispatch
 * refuses `eb_send_in_flight`.
 * - `withFence(op, work, { context })` runs EB1 to EB5, then `work(held)` with `held.capability`, and releases.
 * - `signPass(op, innerSign, { context })` runs EB5r to EB7; resolves `{ bytes, artifactHash }`, signing only when nothing is retained.
 * - `dispatchPass(held, innerSend, { stage })` runs EB8 to EB9 for the bytes `signPass(held)` returned; resolves the send's answer.
 * - `pass(op, innerSign, innerSend, { stage, context })` is both under one fence; resolves `{ bytes, answer }`.
 * - `signerFor(held, inner)` is a wire signer that runs EB5r's final tail inside `sign`.
 * - `refresh(held)` runs the pre-checks (guard, stop, fee and approval hold, binding) again on the pass's own window.
 * - `checkNow(held)` runs the synchronous tail (guard, approval hold, connection, K1 revision, current authorization)
 *   and returns true. Both refuse `tp1_fence_not_owned` for a `held` that is not a live fence owner.
 * - `recordObserved(op, stage, result)` records a readback that found the stage's transmission; for 'confirm' it
 *   counts as the acknowledgement a broadcast requires. It refuses an `op` stamped with another pin version, and
 *   when `op` already has an `observed` record of the transmission with the same result it returns that record
 *   (`created: false`) instead of adding another.
 * - `replaceConnection(replace, capability)` replaces the connection under the fence and bumps `connectionGeneration()`.
 * - `recordFinalStop(held, error)` records a stop the pass's own final stop check refused with, then rethrows `error`.
 * - `recordClientStop(held, error)` records a stop on the cause chain of a request the client wallet refused inside the pass,
 *   and resolves without changing the wallet's answer.
 * - `recordStoppedBeforePass({ operationId, cause })` queues the suspension of an operation whose pass a caller did not start
 *   because it saw a stop (`cause`, one of SUSPENSION_CAUSES) first: it is written at EB1 under the fence once the fence is
 *   free, or logged once when the pending stops are at their bound. A graceful close (the shutdown flag, no KILL) records nothing.
 *   Returns nothing and starts no pass. Throws `eb_operation_invalid` for an operation id or cause the boundary refuses.
 */
export function createEffectBoundary({ stopped, binding, currentLocal, assertLocalEffectAdmission, feeCeilingOs = null, history, clock, suspensions }) {
  for (const [name, value] of Object.entries({ stopped, currentLocal, assertLocalEffectAdmission })) if (typeof value !== 'function') throw new TypeError(`${name} must be a function`);
  if (binding?.profile?.pinVersion === undefined || typeof binding.localDigest !== 'string') throw new TypeError('binding must come from bindTp1Profile');
  if (typeof history?.read !== 'function' || typeof history?.append !== 'function') throw new TypeError('history must be a createEffectHistory()');
  if (typeof clock?.now !== 'function' || typeof clock?.after !== 'function') throw new TypeError('clock must have now() and after()');
  if (!['latest', 'suspend', 'resumeIfLatest'].every((name) => typeof suspensions?.[name] === 'function')) throw new TypeError('suspensions must be a createOperationSuspensions()');
  const ceiling = feeCeilingOs === null ? null : parseOs(feeCeilingOs);
  if (feeCeilingOs !== null && ceiling === null) throw new TypeError('feeCeilingOs must be a non-negative integer in OS');
  const fence = createFence(clock);
  const passes = new WeakMap();
  let generation = 0;

  const newWindow = () => clock.now() + EFFECT_READ_DEADLINE_MS;
  const connectionUnreadable = (cause) => refuse('tp1_local_binding_changed', 'the current connection cannot be read', cause);
  const localDigest = () => {
    try { return sha256Hex(canonicalize(currentLocal())); } catch (cause) { throw connectionUnreadable(cause); }
  };
  const readLocal = () => {
    try { return currentLocal(); } catch (cause) { throw connectionUnreadable(cause); }
  };

  // The local admission runs before the stop check and again once its answer or timeout arrives, outside stop_check_failed.
  async function checkNotStopped(deadline) {
    assertLocalEffectAdmission();
    let outcome;
    try { outcome = await within(clock, deadline, stopped); } catch (cause) { throw refuse('stop_check_failed', undefined, cause, NOT_STOPPED_STATUS); }
    assertLocalEffectAdmission();
    if (outcome.timedOut) throw refuse('stop_check_timeout', undefined, timeoutCause(EFFECT_READ_DEADLINE_MS), NOT_STOPPED_STATUS);
    if (typeof outcome.value !== 'boolean') throw refuse('stop_check_invalid', `the stop check answered ${typeof outcome.value}`, undefined, NOT_STOPPED_STATUS);
    if (outcome.value) throw refuse('seller_stopped', undefined, undefined, NOT_STOPPED_STATUS);
  }

  async function checkBinding(deadline) {
    const outcome = await within(clock, deadline, () => assertTp1Binding(binding, readLocal()));
    if (outcome.timedOut) throw refuse('tp1_authority_timeout', undefined, timeoutCause(EFFECT_READ_DEADLINE_MS));
  }

  // The answer of a signer or transport call that is already running, which must arrive before `deadline`. A late answer is ignored and never unhandled.
  // The call's answer is taken once, so a thenable's `then` runs once. `onTimeout` receives the still-running answer.
  async function answerWithinWindow(deadline, started, code, onTimeout) {
    const answer = Promise.resolve(started);
    answer.catch(() => {});
    const outcome = await within(clock, deadline, () => answer);
    if (outcome.timedOut) {
      onTimeout?.(answer);
      throw refuse(code, undefined, timeoutCause(EFFECT_READ_DEADLINE_MS));
    }
    return outcome.value;
  }

  // A send that timed out may still be running; no other send starts until it has settled.
  let sendInFlight = false;
  const holdSendUntilSettled = (answer) => {
    sendInFlight = true;
    const done = () => { sendInFlight = false; };
    answer.then(done, done);
  };

  // Stop observations: each error object is handled once; a stop seen without the fence stays pending until it is written under it.
  const handledStops = new WeakSet(), pendingStops = new Map();
  const logUnrecorded = (boundary, stopCause) => process.stderr.write(`seller-suspension: ${JSON.stringify(sellerDiagnostic('seller_suspension_unrecorded', { boundary, stopCause }))}\n`);

  // The stop on `error`'s cause chain to record for `op` at `boundary`, `{ cause, guardOff }` (its code, and whether the chain names the
  // guard switched off), or null: none, the consult's own refusal, a timeout of a check whose window other work had spent (all but
  // EB2), an id the boundary refuses, or an error already handled.
  // A refusal that carries the host's graceful-close reason records no suspension. Nor does a stop answered by the check that
  // `stopped.shutdownOnly()` calls a graceful close (the shutdown flag, no KILL), whichever way it is observed; a failed, timed-out
  // or invalid check, or a guard switched off, is recorded. An operation that resumes after a stop records only the guard switched off.
  const gracefulClose = (code) => ['seller_stopped', 'writes_stopped'].includes(code) && stopped.shutdownOnly?.() === true;
  function observedStop(op, boundary, error) {
    const chain = [];
    for (let link = error; link !== null && typeof link === 'object' && chain.length < MAX_STOP_CAUSE_DEPTH; link = link.cause) chain.push(link);
    const stop = chain.find((link) => SUSPENSION_CAUSES.includes(link.code));
    if (stop === undefined || chain.some((link) => Object.hasOwn(link, 'reason') && link.reason === HOST_CLOSED)
      || chain.some((link) => handledStops.has(link)) || !isOperationId(op?.operationId)
      || stop.cause === OPERATION_SUSPENDED || (stop.code === 'stop_check_timeout' && boundary !== 'EB2')) return null;
    if (gracefulClose(stop.code)) return null;
    for (const link of chain) handledStops.add(link);
    const guardOff = chain.some((link) => link.code === 'kit_operation_guard_off');
    return op.resumesAfterStop === true && !guardOff ? null : { cause: stop.code, guardOff };
  }
  const provesUnsigned = (op, { guardOff }, reachedEffect) => op.resumesUnsigned === true && !guardOff && reachedEffect === false;

  // Writes a pending stop under the fence the caller holds; a failed write keeps the entry, logs once and rejects.
  async function writePending(operationId, entry) {
    try { await suspensions.suspend({ operationId, cause: entry.cause, boundary: entry.boundary, unsigned: entry.unsigned }); } catch (error) {
      if (!entry.logged) { entry.logged = true; logUnrecorded(entry.boundary, entry.cause); }
      throw error;
    }
    if (pendingStops.get(operationId) === entry) pendingStops.delete(operationId);
  }

  // Adds the operation's pending stop, or shares the one it has, and starts a drain unless one is running: it takes the fence
  // with no wait bound, in turn with the passes, and writes the entry; it never rejects. Logs at once and returns null at the bound.
  // An entry two stops share keeps the mark only when both carry it.
  function queuePendingStop({ operationId, cause, boundary, unsigned = false }) {
    let entry = pendingStops.get(operationId);
    if (entry === undefined) {
      if (pendingStops.size >= MAX_PENDING_STOPS) { logUnrecorded(boundary, cause); return null; }
      pendingStops.set(operationId, entry = { cause, boundary, unsigned, logged: false, attempted: null });
    } else entry.unsigned &&= unsigned;
    entry.attempted ??= fence.acquire(Infinity).then(async (token) => {
      try { if (pendingStops.get(operationId) === entry) await writePending(operationId, entry); } catch { /* still pending: the next consult retries it */ } finally { entry.attempted = null; fence.release(token); }
    });
    return entry;
  }

  // EB1 and EB2 of a top-level pass, before the fence: the stop is pending at once and the refusal waits for its first write, at most the fence's wait.
  async function noteStopBeforeFence(op, boundary, error) {
    const seen = op?.capability === undefined ? observedStop(op, boundary, error) : null;
    const entry = seen === null ? null : queuePendingStop({ operationId: op.operationId, cause: seen.cause, boundary, unsigned: provesUnsigned(op, seen, false) });
    if (entry === null) return;
    let cancel;
    await Promise.race([entry.attempted, new Promise((resolve) => { cancel = clock.after(EFFECT_FENCE_TIMEOUT_MS, resolve); })]);
    cancel();
  }

  // A stop seen in a pass is written in place under the fence it holds, which is released only after the write settles. A failed
  // write (or a pass already released) leaves the stop pending for the drain and the next consult.
  function noteStop(op, boundary, error) {
    const seen = observedStop(op, boundary, error), pass = passes.get(op.capability);
    if (seen === null) return Promise.resolve();
    const stop = { operationId: op.operationId, cause: seen.cause, boundary, unsigned: provesUnsigned(op, seen, pass?.reachedEffect) };
    if (stop.unsigned) pass.stoppedUnsigned = true;
    if (pass === undefined || pass.released) return Promise.resolve(void queuePendingStop(stop));
    const write = suspensions.suspend(stop).then(() => {}, () => {
      const entry = queuePendingStop(stop);
      if (entry?.logged === false) { entry.logged = true; logUnrecorded(boundary, stop.cause); }
    });
    pass.observing.add(write);
    return write;
  }

  // Runs `check`; a stop it refuses with is recorded in place at `boundary` before the refusal leaves.
  const noting = async (op, boundary, check) => { try { return await check(); } catch (refusal) { await noteStop(op, boundary, refusal); throw refusal; } };

  // Before a pass's work: the pending stops of its ids are written, then none of them may be suspended, full or unreadable. A
  // suspension of its own operation with the mark is cleared here when the operation resumes unsigned. The other
  // exception is a resume context naming the pass's own operation, whose lane is readable and under its bound: the seq of that
  // lane's suspended latest record is returned, for the clear after the pass. Otherwise resolves null.
  async function consultSuspensions(op, context) {
    const ids = [op.operationId, ...(op.suspensionOf ?? [])];
    const suspendedSeq = async () => {
      for (const id of ids) if (pendingStops.has(id)) await writePending(id, pendingStops.get(id));
      let resumable = null;
      for (const [index, id] of ids.entries()) {
        const latest = await suspensions.latest(id);
        if (latest?.seq >= MAX_SUSPENSION_RECORDS) return REFUSED;
        if (latest?.state !== 'suspended') continue;
        if (index === 0 && op.resumesUnsigned === true && await suspensions.resumeIfLatest({ operationId: id, of: latest.seq, unsigned: true }) !== null) continue;
        if (index > 0 || context.operationId !== op.operationId) return REFUSED;
        resumable = latest.seq;
      }
      return resumable;
    };
    const seq = await suspendedSeq().catch(() => REFUSED);
    if (seq === REFUSED) throw refuse('seller_stopped', undefined, OPERATION_SUSPENDED, NOT_STOPPED_STATUS);
    return seq;
  }

  // After a resume pass's work resolved: its context's `acknowledged` must return exactly true for what the work resolved with
  // before the suspension the consult read is cleared by compare-and-set. A lost or failed compare-and-set leaves the operation
  // suspended and is logged once; the pass's own answer stands either way.
  async function clearAcknowledged(op, context, of, answer) {
    let accepted = false;
    try { accepted = context.acknowledged(answer) === true; } catch { /* not acknowledged: nothing is cleared */ }
    if (!accepted) return;
    const resumed = await suspensions.resumeIfLatest({ operationId: op.operationId, of, ...resumeHashOf(context) }).catch(() => null);
    if (resumed === null) process.stderr.write(`seller-suspension: ${JSON.stringify(sellerDiagnostic('seller_suspension_resume_lost'))}\n`);
  }

  // EB3: the policy cap and the approval hold. Returns the hold's revision (null without one); a hold that is gone or has changed refuses.
  function checkFeeAndApproval(op, expectedRevision) {
    if (op.paidWrite) {
      if (ceiling === null) throw refuse('fee_ceiling_required', 'no per-write fee ceiling was supplied');
      const debit = parseOs(op.debitOs);
      if (debit === null || debit > ceiling) throw refuse('write-fee-cap', `above the ${ceiling} OS ceiling per write`);
    }
    return checkApproval(op, expectedRevision);
  }

  function checkApproval(op, expectedRevision) {
    if (op.approvalRef == null) return null;
    const revision = op.approvalRef.revision();
    if (revision === null || revision === undefined || (expectedRevision !== undefined && revision !== expectedRevision)) throw refuse('write-fee-cap', 'above the approved total: the approval hold is gone');
    return revision;
  }

  // EB1 to EB4: the pre-checks, and EB5r's refresh.
  async function preChecks(op, deadline, expectedRevision) {
    assertAdmitted();
    await checkNotStopped(deadline);
    const revision = checkFeeAndApproval(op, expectedRevision);
    await checkBinding(deadline);
    return revision;
  }

  // The connection is still the bound one, and still the one this pass acquired the fence on.
  function checkLocal(pass) {
    const digest = localDigest();
    if (digest !== binding.localDigest || digest !== pass.digest || generation !== pass.generation) throw refuse('tp1_local_binding_changed', 'the connection changed during the pass');
  }

  // The synchronous tail of EB5r and EB8f (approval hold, connection, K1 revision, current authorization, the host's local
  // admission): nothing awaits between it and the signer or the transmission. A pass that got through it counts as possibly signed.
  function recheckNow(pass, op) {
    assertAdmitted();
    checkApproval(op, pass.approvalRevision);
    checkLocal(pass);
    if (op.k1Rev != null && op.k1Rev.current() !== op.k1Rev.expected) throw refuse('context_admission_closed', 'the K1 revision moved');
    assertCurrentAuthorization(pass.context);
    assertLocalEffectAdmission();
    if (pass.stoppedUnsigned) throw refuse('seller_stopped', undefined, OPERATION_SUSPENDED, NOT_STOPPED_STATUS);
    pass.reachedEffect = true;
  }

  function livePass(capability) {
    const pass = passes.get(capability);
    if (pass === undefined || pass.released) throw refuse('tp1_fence_not_owned', 'the capability is not a live fence owner');
    return pass;
  }

  function ownedPass(op) {
    const pass = livePass(op.capability);
    if (pass.operationId !== op.operationId || pass.lane !== op.lane) throw refuse('tp1_fence_not_owned', 'the capability belongs to another operation');
    return pass;
  }

  // EB5: runs `work(held)` while this operation owns the fence, or reuses the owner's capability when `op` presents one. `bind` records the connection digest.
  // A `consult` pass consults the suspensions first and records a stop its work rejects with. The fence is released once every stop write of the pass has settled.
  async function hold(op, context, work, { approvalRevision = null, bind = false, consult = false } = {}) {
    if (op.capability !== undefined) { ownedPass(op); return work(op); }
    const token = await fence.acquire();
    const pass = { operationId: op.operationId, lane: op.lane, generation, digest: null, approvalRevision, context, deadline: newWindow(), released: false, reachedEffect: false, stoppedUnsigned: false, sealed: null, observing: new Set() };
    passes.set(token, pass);
    passWindows.set(token, () => (pass.released ? 0 : pass.deadline - clock.now()));
    try {
      const resumeOf = consult ? await consultSuspensions(op, context) : null;
      if (bind) pass.digest = localDigest();
      const held = Object.freeze({ ...op, capability: token });
      const answer = await (consult ? noting(held, 'EB5r', () => work(held)) : work(held));
      if (resumeOf !== null) await clearAcknowledged(op, context, resumeOf, answer);
      return answer;
    } finally {
      while (pass.observing.size > 0) { const writes = [...pass.observing]; pass.observing.clear(); await Promise.allSettled(writes); }
      pass.released = true; fence.release(token);
    }
  }

  async function withFence(op, work, { context = PLAIN_CONTEXT } = {}) {
    try { assertAdmitted(); } catch (refusal) { await noteStopBeforeFence(op, 'EB1', refusal); throw refusal; }
    checkOperation(op);
    checkOperationPin(op, binding.profile.pinVersion);
    if (!contexts.has(context)) throw refuse('eb_context_invalid', 'the pass context did not come from jobPassContext');
    if (op.capability !== undefined) { ownedPass(op); return work(op); }
    const approvalRevision = await preChecks(op, newWindow()).catch(async (refusal) => {
      await noteStopBeforeFence(op, refusal?.code === 'kit_operation_guard_off' ? 'EB1' : 'EB2', refusal);
      throw refusal;
    });
    return hold(op, context, work, { approvalRevision, bind: true, consult: true });
  }

  function assertLanePin(records) {
    if (records.some((record) => record.pinVersion !== binding.profile.pinVersion)) throw refuse('pin_version_retired', 'the lane holds a record of another pin version');
  }

  const base = (op, artifactHash) => ({ operationId: op.operationId, pinVersion: op.pinVersion, artifactHash });

  function retainedSigned(records, op) {
    const record = records.findLast((entry) => entry.state === 'signed' && entry.operationId === op.operationId);
    if (record === undefined) return null;
    const bytes = new Uint8Array(Buffer.from(record.bytes ?? '', 'base64'));
    if (bytes.length === 0 || hashOf(bytes) !== record.artifactHash) throw refuse('eb_history_unavailable', `the retained bytes of ${op.operationId} do not match their hash`);
    return { bytes, artifactHash: record.artifactHash };
  }

  async function signUnderFence(op, innerSign) {
    const pass = ownedPass(op);
    const { deadline } = pass;
    if (sendInFlight) throw refuse('eb_send_in_flight', 'an earlier send that timed out has not finished');
    const records = await history.read(op.lane);
    assertLanePin(records);
    const retained = retainedSigned(records, op);
    await noting(op, 'EB5r', async () => { await preChecks(op, deadline, pass.approvalRevision); await checkNotStopped(deadline); });
    let produced;
    // The synchronous tail and the signer's call run with nothing awaited between them.
    try { recheckNow(pass, op); produced = retained === null ? innerSign() : null; } catch (refusal) { await noteStop(op, 'EB5r', refusal); throw refusal; }
    const signed = retained?.bytes ?? await noting(op, 'EB5r', () => answerWithinWindow(newWindow(), produced, 'eb_sign_timeout'));
    if (!(signed instanceof Uint8Array) || signed.length === 0 || signed.length > MAX_SIGNED_BYTES) throw refuse('eb_signed_bytes_invalid', `the signer must return 1 to ${MAX_SIGNED_BYTES} bytes`);
    // The pass keeps its own copy: the signer may still hold the array it returned, and the hash, the record and every transmission must use the same bytes.
    const bytes = Uint8Array.from(signed);
    const artifactHash = retained?.artifactHash ?? hashOf(bytes);
    if (retained === null) {
      const approval = pass.approvalRevision === null ? {} : { approval: pass.approvalRevision };
      await history.append(op.lane, { state: 'signed', ...base(op, artifactHash), ...approval, bytes: Buffer.from(bytes).toString('base64') });
    }
    try {
      assertAdmitted();
      await checkNotStopped(deadline);
      await checkBinding(deadline);
      checkApproval(op, pass.approvalRevision);
      checkLocal(pass);
      // The last check before the signature is returned, after the binding read's await.
      assertLocalEffectAdmission();
    } catch (refusal) {
      // Recorded before the signed-held append, whose own failure would hide the stop behind an I/O cause.
      await noteStop(op, 'EB5r', refusal);
      await history.append(op.lane, { state: 'signed-held', ...base(op, artifactHash), cause: describeCause(refusal) })
        .catch((cause) => { throw refuse('eb_persist_failed', `the signed-held record for ${refusal.code} could not be written`, cause); });
      throw refusal;
    }
    pass.sealed = { bytes, artifactHash };
    return { bytes: Uint8Array.from(bytes), artifactHash };
  }

  function signPass(op, innerSign, { context } = {}) {
    return withFence(op, (held) => signUnderFence(held, innerSign), { context });
  }

  async function dispatchPass(op, innerSend, { stage = 'dispatch' } = {}) {
    const pass = ownedPass(op);
    if (pass.sealed === null) throw refuse('eb_dispatch_without_sign_pass', 'dispatchPass follows a signPass under the same fence');
    assertStage(stage);
    const { bytes, artifactHash } = pass.sealed;
    if (sendInFlight) throw refuse('eb_send_in_flight', 'an earlier send that timed out has not finished');
    const records = await history.read(op.lane);
    assertLanePin(records);
    if (!KINDS[op.kind].mayResend && unwithdrawnStarts(records, artifactHash).some((record) => record.state === `${stage}-started`)) throw refuse('lane_readback_only', `${stage} may already have reached transport`);
    if (stage === 'broadcast' && !confirmationEstablished(records, artifactHash)) throw refuse('confirm_not_acknowledged', 'broadcast follows a confirmation that was acknowledged or found by readback');
    const intent = await history.append(op.lane, { state: `${stage}-started`, ...base(op, artifactHash) });
    if (!intent.created) throw refuse('lane_readback_only', `${stage} intent was already recorded by an earlier run`);
    const of = intent.record.seq;
    try {
      await checkNotStopped(pass.deadline);
      recheckNow(pass, op);
    } catch (refusal) {
      // The suspension follows the withheld record, and is recorded even when that record cannot be written.
      await history.append(op.lane, { state: `${stage}-withheld`, ...base(op, artifactHash), of, cause: describeCause(refusal) })
        .catch((cause) => { throw refuse('eb_persist_failed', `the ${stage}-withheld record for ${refusal.code} could not be written`, cause); }).finally(() => noteStop(op, 'EB8f', refusal));
      throw refusal;
    }
    // Whether this artifact's earlier transmission was already acknowledged, so that this send is a readback of it.
    const acknowledged = records.some((record) => record.artifactHash === artifactHash && record.state === `${stage}-acknowledged`);
    let answer;
    try { answer = await answerWithinWindow(newWindow(), innerSend(Uint8Array.from(bytes), { acknowledged }), 'eb_send_timeout', holdSendUntilSettled); } catch (error) {
      await noteStop(op, 'EB8f', error);
      // A missing record leaves `-started`, which already means "possibly sent", so the send's own error is what the caller gets.
      await history.append(op.lane, { state: `${stage}-unknown`, ...base(op, artifactHash), of, cause: describeCause(error) }).catch(() => {});
      throw error;
    }
    await history.append(op.lane, { state: `${stage}-acknowledged`, ...base(op, artifactHash), of });
    return answer;
  }

  // The key independently restricts this read-only answer to payment progress. Run the wire answer's
  // checks without issuing a pass, admitting a write, or flushing pending stops outside the fence.
  async function checkPaymentProgress(op) {
    assertAdmitted();
    checkOperation(op);
    checkOperationPin(op, binding.profile.pinVersion);
    try {
      await preChecks(op, newWindow());
      const snapshot = { generation, digest: localDigest(), context: PLAIN_CONTEXT };
      const latest = await suspensions.latest(op.operationId).catch(() => REFUSED);
      if (latest === REFUSED || latest?.seq >= MAX_SUSPENSION_RECORDS || latest?.state === 'suspended' || pendingStops.has(op.operationId)) {
        throw refuse('seller_stopped', undefined, OPERATION_SUSPENDED, NOT_STOPPED_STATUS);
      }
      if (sendInFlight) throw refuse('eb_send_in_flight');
      await checkNotStopped(newWindow());
      recheckNow(snapshot, op);
      return () => { recheckNow(snapshot, op); return !sendInFlight && !pendingStops.has(op.operationId); };
    } catch (error) {
      await noteStopBeforeFence(op, 'EB2', error);
      throw error;
    }
  }

  const boundary = Object.freeze({
    checkPaymentProgress,
    withFence, signPass, dispatchPass,
    pass: (op, innerSign, innerSend, { stage, context } = {}) => withFence(op, async (held) => {
      const { bytes } = await signUnderFence(held, innerSign);
      return { bytes, answer: await dispatchPass(held, innerSend, { stage }) };
    }, { context }),
    signerFor(op, inner) {
      assertAdmitted();
      const pass = ownedPass(op);
      return Object.freeze({
        claim: inner.claim,
        async sign(bytes) {
          if (sendInFlight) throw refuse('eb_send_in_flight', 'an earlier send that timed out has not finished');
          return noting(op, 'EB5r', async () => {
            await checkNotStopped(pass.deadline);
            ownedPass(op);
            recheckNow(pass, op);
            return inner.sign(bytes);
          });
        },
      });
    },
    async refresh(op) {
      const pass = ownedPass(op);
      // The pass keeps the fence until this settles, even when a caller with its own deadline stops waiting for it.
      const refreshed = noting(op, 'EB5r', () => preChecks(op, pass.deadline, pass.approvalRevision));
      pass.observing.add(refreshed.catch(() => {}));
      await refreshed;
    },
    async recordFinalStop(op, error) {
      ownedPass(op);
      await noteStop(op, 'EB5r', error);
      throw error;
    },
    async recordClientStop(op, error) {
      ownedPass(op);
      await noteStop(op, 'EB5r', error);
    },
    recordStoppedBeforePass({ operationId, cause } = {}) {
      if (!isOperationId(operationId)) throw refuse('eb_operation_invalid', 'operationId is missing or malformed');
      if (!SUSPENSION_CAUSES.includes(cause)) throw refuse('eb_operation_invalid', `cause must be one of ${SUSPENSION_CAUSES.join(', ')}`);
      if (gracefulClose(cause)) return;
      queuePendingStop({ operationId, cause, boundary: 'EB1' });
    },
    checkNow(op) {
      recheckNow(ownedPass(op), op);
      return true;
    },
    async recordObserved(op, stage, result) {
      checkOperation(op);
      checkOperationPin(op, binding.profile.pinVersion);
      assertStage(stage);
      return hold(op, PLAIN_CONTEXT, async () => {
        const records = await history.read(op.lane);
        const retained = retainedSigned(records, op);
        const started = retained === null ? undefined : unwithdrawnStarts(records, retained.artifactHash).findLast((record) => record.state === `${stage}-started`);
        if (started === undefined) throw refuse('eb_observation_unexpected', `no ${stage} transmission of ${op.operationId} to observe`);
        const existing = records.find((record) => record.state === 'observed' && record.operationId === op.operationId && record.of === started.seq && sameResult(record, result));
        if (existing !== undefined) return { record: existing, created: false };
        return history.append(op.lane, { state: 'observed', ...base(op, retained.artifactHash), of: started.seq, result });
      });
    },
    async replaceConnection(replace, capability = null) {
      const replaceAndCount = async () => { try { await replace(); } finally { generation += 1; } };
      if (capability !== null) { livePass(capability); return replaceAndCount(); }
      const token = await fence.acquire();
      try { await replaceAndCount(); } finally { fence.release(token); }
    },
    connectionGeneration: () => generation,
  });
  boundaryBindings.set(boundary, binding);
  return boundary;
}

/** The binding `createEffectBoundary` built `value` over, or undefined for any value it did not return. Never throws. */
export const effectBoundaryBinding = (value) => boundaryBindings.get(value);

/**
 * The kit pass's remaining window in milliseconds on the boundary's own clock, for the `held` a `withFence` work received;
 * 0 or less once the window has run out, and 0 for a released pass or any other value. Never throws. It adds and removes no check.
 */
export function effectPassRemainingMs(held) {
  try { return passWindows.get(held?.capability)?.() ?? 0; } catch { return 0; }
}
