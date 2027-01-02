// The seller's signed discovery document, kept in memory: signed through the read-only discovery role, signed again when the
// host's readiness changes or half its lifetime has passed, and never served with another `ready`, issued in the future or
// close to its expiry. Nothing is persisted, so a restart starts with no document.
import { DACS_SELLER_DISCOVERY_FORMAT, DACS_SELLER_HTTP_LIMITS, DACS_SELLER_HTTP_V1, TP1_CAPABILITIES, TP1_RFQ_CAPABILITIES, WireError, assertTp1Authority, assertTp1Binding, signDiscoveryDocument } from '@kynesyslabs/dacs/wire';
import { boundedCall, isBoundedCallTimeout } from './dacs/bounded-call.mjs';
import { SellerTransportError } from './dacs/seller-transport-auth.mjs';

// How long a buyer may keep one document: the wire's limit.
const LIFETIME_MS = DACS_SELLER_HTTP_LIMITS.maxDiscoveryLifetimeMs;
// A cached document is signed again once it is this old.
const REFRESH_AFTER_MS = LIFETIME_MS / 2;
// A document with less time left than this is never served.
const MIN_REMAINING_MS = 30_000;
// One signing attempt, every authority read in it included, settles within this deadline.
const SIGNING_DEADLINE_MS = 10_000;
// A GET's own binding and authority checks finish within this deadline.
const GET_CHECK_DEADLINE_MS = 10_000;
// What `local()` reports of the wallet connection.
const CONNECTION_FIELDS = ['endpoint', 'transportAuthority', 'connectionId'];
// The log names a cause only by a short machine code.
const LOGGED_CAUSE = /^[A-Za-z0-9_.-]{1,64}$/;

const unavailable = (cause) => new SellerTransportError('discovery_unavailable', 503, { cause });
const failureOf = (error) => (error instanceof WireError ? error : unavailable(error));

// A document may be served for `ready` at `at` only with that `ready`, issued no later than `at` and with enough time left.
const servable = (document, ready, at) => document !== null && document.ready === ready && document.issuedAt <= at && document.expiresAt - at >= MIN_REMAINING_MS;

// One stderr line for a failed or timed-out attempt: the answer's code and the cause's own code, name or text, never a message.
function logFailure(failure) {
  const cause = failure.cause;
  const label = [cause?.code, cause?.name, cause].find((value) => typeof value === 'string' && LOGGED_CAUSE.test(value)) ?? 'other';
  process.stderr.write(`seller-discovery: ${failure.code}: ${label}\n`);
}

/**
 * The host's discovery publisher. `seller` is the seller claim, `readSigner(purpose, body, live)` the host's read-only signing path,
 * `binding` and `local()` the host binding and its current connection, `publicOrigin` the admitted listener origin, `listingPin` the
 * host's pin, `readiness` the host readiness, `now()` the wall clock and `monotonicNow()` the deadline clock. Only a host that sells a
 * price range gives `readRange()`, its own Listing as the wire's decision; the document then announces the price talk.
 * Returns a frozen `{ serve(), times(), close() }`. `serve()` checks this GET's binding and discovery authority, then resolves the exact
 * bytes of a document signed for the current readiness: the cached one, or a new one from the one signing attempt in flight. It throws
 * the wire's own refusal with its code and status, or SellerTransportError `discovery_unavailable` 503 whose cause is the failure,
 * `discovery_timeout`, `discovery_ready_changed`, `discovery_superseded` or `discovery_closed`. `times()` is the cached document's
 * frozen `{ issuedAt, expiresAt }`, or null. `close()` settles the attempt in flight as closed and clears its timer; after it `serve()`
 * refuses `discovery_closed`. `close()` is idempotent and never throws.
 */
export function createDiscoveryPublisher({ seller, readSigner, binding, local, publicOrigin, listingPin, readiness, now, monotonicNow, readRange }) {
  let cached = null, inFlight = null, generation = 0, closed = false;

  // Only the in-flight attempt, still running and inside its deadline, may sign, cache or answer.
  const isCurrent = (attempt) => inFlight === attempt && attempt.state === 'running' && monotonicNow() < attempt.deadlineAt;
  // The first settle wins: it clears the attempt's timer and its own slot, and answers its waiters.
  const settle = (attempt, state, outcome) => {
    if (attempt.state !== 'running') return;
    attempt.state = state;
    clearTimeout(attempt.timer);
    if (inFlight === attempt) inFlight = null;
    attempt.answer(outcome);
  };

  const sign = async (attempt) => {
    const live = () => isCurrent(attempt);
    try {
      const inner = await readSigner('discovery', undefined, live);
      if (!live()) return;
      // The fence: no signature is asked for, or handed on, once the attempt is no longer current.
      const fenced = { claim: seller, async sign(bytes) {
        if (!live()) throw unavailable('discovery_superseded');
        const signature = await inner.sign(bytes);
        if (!live()) throw unavailable('discovery_superseded');
        return signature;
      } };
      const payload = { format: DACS_SELLER_DISCOVERY_FORMAT, profile: binding.profile, seller, publicEndpoint: publicOrigin, transport: [DACS_SELLER_HTTP_V1],
        listings: [listingPin], capabilities: readRange ? TP1_RFQ_CAPABILITIES : TP1_CAPABILITIES, ready: attempt.ready, issuedAt: attempt.issuedAt, expiresAt: attempt.issuedAt + LIFETIME_MS };
      const bytes = await signDiscoveryDocument(payload, fenced, binding, local(), readRange);
      if (!live()) return;
      const document = Object.freeze({ bytes: Buffer.from(bytes), ready: payload.ready, issuedAt: payload.issuedAt, expiresAt: payload.expiresAt, generation: attempt.generation });
      if (servable(document, readiness.current().ready, now()) && (cached === null || document.generation > cached.generation)) cached = document;
      settle(attempt, 'signed', { document, error: null });
    } catch (error) {
      if (!live()) return;
      const failure = failureOf(error);
      logFailure(failure);
      settle(attempt, 'failed', { document: null, error: failure });
    }
  };

  // Starts the one attempt for `ready`, superseding a running older one.
  const start = (ready) => {
    if (inFlight !== null) settle(inFlight, 'superseded', { document: null, error: unavailable('discovery_superseded') });
    const attempt = { generation: ++generation, ready, issuedAt: now(), deadlineAt: monotonicNow() + SIGNING_DEADLINE_MS, state: 'running' };
    attempt.result = new Promise((resolve) => { attempt.answer = resolve; });
    // Every settle clears this timer, so it fires only for an attempt still running.
    attempt.timer = setTimeout(() => {
      const failure = unavailable('discovery_timeout');
      logFailure(failure);
      settle(attempt, 'timed-out', { document: null, error: failure });
    }, SIGNING_DEADLINE_MS);
    attempt.timer.unref();
    inFlight = attempt;
    void sign(attempt);
    return attempt;
  };

  // Refuses unless the wallet connection is still the one `checked`, so bytes are never served for a connection that changed while
  // this GET waited.
  const assertStillConnected = (checked) => {
    try {
      const current = local();
      if (CONNECTION_FIELDS.some((field) => current[field] !== checked[field])) throw new WireError('tp1_local_binding_changed', 500);
    } catch (error) {
      throw failureOf(error);
    }
  };

  // This GET's own connection and discovery authority, read fresh before any bytes are served, the cached ones included. Each read
  // takes the connection as it is then. Resolves the connection the authority was read for, which must still be current when the
  // reads end.
  const checkThisGet = async () => {
    try {
      return await boundedCall(async () => {
        await assertTp1Binding(binding, local());
        const checked = local();
        await assertTp1Authority(binding, checked, [seller], DACS_SELLER_DISCOVERY_FORMAT);
        assertStillConnected(checked);
        return checked;
      }, { timeoutMs: GET_CHECK_DEADLINE_MS });
    } catch (error) {
      throw isBoundedCallTimeout(error) ? unavailable('discovery_timeout') : failureOf(error);
    }
  };

  const refuseIfClosed = () => { if (closed) throw unavailable('discovery_closed'); };

  return Object.freeze({
    async serve() {
      refuseIfClosed();
      // A close() during these reads answers `discovery_closed` once they settle or time out.
      let checked;
      try { checked = await checkThisGet(); } catch (error) { refuseIfClosed(); throw error; }
      refuseIfClosed();
      const ready = readiness.current().ready, at = now();
      if (servable(cached, ready, at) && at - cached.issuedAt < REFRESH_AFTER_MS) return cached.bytes;
      const attempt = inFlight !== null && isCurrent(inFlight) && inFlight.ready === ready ? inFlight : start(ready);
      const { document, error } = await attempt.result;
      refuseIfClosed();
      assertStillConnected(checked);
      // Readiness and time are read again after the wait: only a document that still qualifies is served.
      const readyNow = readiness.current().ready, atNow = now();
      if (document !== null && servable(document, readyNow, atNow)) return document.bytes;
      if (error instanceof WireError) throw error;
      if (servable(cached, readyNow, atNow)) return cached.bytes;
      throw error ?? unavailable('discovery_ready_changed');
    },
    times() {
      return cached === null ? null : Object.freeze({ issuedAt: cached.issuedAt, expiresAt: cached.expiresAt });
    },
    close() {
      closed = true;
      if (inFlight !== null) settle(inFlight, 'closed', { document: null, error: unavailable('discovery_closed') });
    },
  });
}
