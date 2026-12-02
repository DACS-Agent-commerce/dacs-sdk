// The seller host's one owner of its state lock and of everything opened under it. The host adopts each resource as it
// opens it and tracks each request it serves; release() waits for that work, closes the resources newest first, and frees
// the lock last, and only when every closer resolved. A closer that fails is no proof that its writer stopped, so its
// resource, the store under it and the lock stay held: the process exit is what frees them for the next start.
// The lease also carries two read-only readers the host binds as it starts, which answer only while it holds its state.

const STORE = 'store';
const STATE_LOCK = 'state-lock';

const closedError = () => Object.assign(new Error('the seller host is releasing its state: nothing more can be adopted, tracked or registered'),
  { code: 'host_ownership_closed' });
const isThenable = (value) => value !== null && (typeof value === 'object' || typeof value === 'function') && typeof value.then === 'function';

/**
 * Returns a frozen `{ lease(dataDirectory), adopt(name, close, settled), track(work), trackedCount(), settled(), release(),
 * bindSellerSessions(read), bindAdmissionBuyerLookup(read) }` over `lock`, the handle `acquireSellerStateLock` returned.
 * - `adopt(name, close, settled)` takes one resource: `close()` (sync or async) closes it, and the optional thenable `settled`
 *   stands for its work still running.
 * - `lease(dataDirectory)` returns a frozen `{ dataDirectory, register(close, settled), sellerSessions, admissionBuyerForJob(jobId),
 *   admissionBuyerLookupReady() }`. `register` adopts a resource as `lease:<n>`, numbered from 1, and throws a TypeError when
 *   `close` is not a function or a given `settled` is not a thenable.
 * - `bindSellerSessions(read)` makes the lease's frozen `sellerSessions.durableSessionOf(jobId)` answer `read(jobId)`, and
 *   `bindAdmissionBuyerLookup(read)` makes `admissionBuyerForJob(jobId)` answer `read(jobId)`, called again on every call. Before its
 *   bind and once release() began each answers `null`; `admissionBuyerLookupReady()` is true only between that bind and release().
 * - `track(work)` holds the promise `work` until it settles and returns it; `trackedCount()` is the number still held, and
 *   `settled()` resolves once none is left, work started meanwhile included.
 * - `release()`, the one path that frees the lock, runs once and returns the same promise to every call. It waits for the
 *   tracked work, then closes the resources newest first. Before it closes the store it closes every registration not
 *   closed yet, newest first, and waits for the `settled` of each whose closer resolved, so a registered writer finishes
 *   its last write while the store is open. A resource whose closer failed is not waited for; when it is a registration
 *   the store is left open. The other closers still run. The `settled` of every other closer that resolved is awaited
 *   before the lock is released, with no deadline.
 * Once release() began, `adopt`, `track`, `register` and both binds throw an Error with code `host_ownership_closed` and change nothing.
 * release() rejects, keeping the lock, with an AggregateError 'seller host cleanup failed' whose `cause` is the first
 * error and whose frozen `pending` names each resource whose closer failed, then `store` when it was left open, then
 * `state-lock`; the same holds when the lock's own release throws, with `pending` `['state-lock']`.
 */
export function createHostOwnership(lock) {
  const adopted = [];
  const tracked = new Set();
  let registrations = 0;
  let releasing = null;
  let readSession = null;
  let readAdmissionBuyer = null;
  const assertOpen = () => { if (releasing !== null) throw closedError(); };
  // A bound reader answers only while the host holds its state: before its bind and once release() began it answers null.
  const whileHeld = (read, jobId) => (read === null || releasing !== null ? null : read(jobId));
  const sellerSessions = Object.freeze({ durableSessionOf: (jobId) => whileHeld(readSession, jobId) });
  const admissionBuyerForJob = (jobId) => whileHeld(readAdmissionBuyer, jobId);
  const admissionBuyerLookupReady = () => readAdmissionBuyer !== null && releasing === null;

  const adopt = (name, close, settled) => {
    assertOpen();
    adopted.push({ name, close, settled, registered: false, done: false });
  };
  const register = (close, settled) => {
    if (typeof close !== 'function') throw new TypeError('lease.register needs a close function');
    if (settled !== undefined && !isThenable(settled)) throw new TypeError('lease.register takes a settled promise, when one is given');
    assertOpen();
    registrations += 1;
    adopted.push({ name: `lease:${registrations}`, close, settled, registered: true, done: false });
  };
  const track = (work) => {
    assertOpen();
    tracked.add(work);
    const forget = () => { tracked.delete(work); };
    work.then(forget, forget);
    return work;
  };
  const settled = async () => { while (tracked.size > 0) await Promise.allSettled([...tracked]); };

  const release = () => releasing ??= (async () => {
    await settled();
    const errors = [], pending = [], writerWaits = [], waits = [];
    let writerFailed = false;
    // Closes one resource once. A closer that resolved leaves its settled promise to wait for; one that failed is recorded.
    const closeOne = async (entry) => {
      entry.done = true;
      try { await entry.close(); } catch (error) {
        errors.push(error);
        pending.push(entry.name);
        writerFailed ||= entry.registered;
        return;
      }
      (entry.registered ? writerWaits : waits).push(entry.settled);
    };
    const newestFirst = [...adopted].reverse();
    for (const entry of newestFirst) {
      if (entry.done) continue;
      if (entry.name === STORE) {
        for (const writer of newestFirst) if (writer.registered && !writer.done) await closeOne(writer);
        await Promise.allSettled(writerWaits);
        // A writer whose closer failed may still be writing: the store stays open under it.
        if (writerFailed) { pending.push(STORE); continue; }
      }
      await closeOne(entry);
    }
    await Promise.allSettled([...writerWaits, ...waits]);
    if (errors.length === 0) {
      try { lock.release(); } catch (error) { errors.push(error); }
    }
    if (errors.length > 0) {
      throw Object.assign(new AggregateError(errors, 'seller host cleanup failed', { cause: errors[0] }), { pending: Object.freeze([...pending, STATE_LOCK]) });
    }
  })();

  return Object.freeze({
    lease: (dataDirectory) => Object.freeze({ dataDirectory, register, sellerSessions, admissionBuyerForJob, admissionBuyerLookupReady }),
    adopt,
    track,
    trackedCount: () => tracked.size,
    settled,
    release,
    bindSellerSessions: (read) => { assertOpen(); readSession = read; },
    bindAdmissionBuyerLookup: (read) => { assertOpen(); readAdmissionBuyer = read; },
  });
}

/**
 * The startup failure whose cleanup did not finish: an AggregateError of `cleanupError.errors` with code `host_start_unsettled`,
 * `cause` the startup error and `pending` the names `cleanupError` left held, the state lock among them.
 */
export function hostStartUnsettled(cause, cleanupError) {
  const message = `host_start_unsettled: startup failed and ${cleanupError.pending.join(', ')} could not be proven closed; the state lock is kept`;
  return Object.assign(new AggregateError(cleanupError.errors, message, { cause }), { code: 'host_start_unsettled', pending: cleanupError.pending });
}
