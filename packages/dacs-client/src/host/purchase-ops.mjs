// The purchase service's operations store over PURCHASE_STATE_SCHEMA: durable,
// account-scoped operations with idempotency keys, compare-and-swap status
// transitions and an append-only event log. `get` and `findByKey` take the
// account id; `getByHandoff`, the portal's read, needs the operation's token.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { OperationError, requestHashOf } from '../client-errors.mjs';
import { sellerSessionTransitionState } from '../dacs/seller-session-lifecycle.mjs';
import { purchaseStore } from '../seams/purchase-store-not-wired.mjs';
import { newId, sha256Hex } from '../util/ids.mjs';
import { nonSynchronous } from '../util/sqlite-purchase-admission.mjs';
import { publicPurchase } from '../util/public-purchase.mjs';

const MIN_HANDOFF_SECRET_LENGTH = 32;
// A token shorter than this is refused before any comparison.
const MIN_HANDOFF_TOKEN_LENGTH = 16;

const hydrate = row => publicPurchase(storedOperation(row));
function storedOperation(row) {
  if (!row) return null;
  return {
    id: row.id,
    accountId: row.account_id,
    kind: row.kind,
    idempotencyKey: row.idempotency_key,
    requestHash: row.request_hash,
    status: row.status,
    subjectId: row.subject_id,
    terms: JSON.parse(row.terms),
    termsHash: row.terms_hash,
    state: JSON.parse(row.state),
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function checkOptions(handoffSecret, handoffTtlMs) {
  if (typeof handoffSecret !== 'string' || handoffSecret.length < MIN_HANDOFF_SECRET_LENGTH) throw new TypeError('handoff_secret_required');
  if (!Number.isSafeInteger(handoffTtlMs) || handoffTtlMs < 1) throw new TypeError('handoff_ttl_invalid');
}

/**
 * The clock approvals expire on: the later of the service clock `now()` and the wall clock. The wall clock is read directly, as for
 * handoff expiry, so an injected clock cannot hold an elapsed approval open.
 */
export const expiryClock = (now) => Math.max(now(), Date.now());
const paymentClocks = new WeakMap(); // Share fractional elapsed time across service and protocol reads of one open store.
export function paymentClock(db, now) {
  const tick = performance.now(), last = paymentClocks.get(db);
  const time = Math.max(expiryClock(now), last ? last.time + (tick - last.tick) : -Infinity);
  paymentClocks.set(db, { time, tick });
  return Math.floor(time);
}

/** A two-sided purchase can expire only with proof of nonpayment and no pending Agreement CREATE. */
export function approvalWindowElapsed(operation, now, unpaid = false) {
  const pending = operation.status === 'agreement_pending';
  if (!pending && operation.status !== 'awaiting_approval') return false;
  if (operation.terms?.protocol?.partyCheck === 'two-sided' && (unpaid !== true || (pending && operation.state?.protocol?.walletAnchor))) return false;
  return Date.parse(operation.expiresAt) <= expiryClock(now);
}

// Only the saved order chooses the check. Leftover terms or state of the
// two-sided check must never turn a two-sided order into an ordinary one.
// Another marker value alone, as an older version could save, is ordinary.
export function twoSidedOrder(operation) {
  const protocol = operation.terms?.protocol;
  if (protocol?.partyCheck === 'two-sided') return true;
  if (protocol && ['requirementHash', 'credentialLimits'].some(key => Object.hasOwn(protocol, key))
    || operation.state?.protocol?.vet !== undefined) {
    throw new OperationError('unresolved_payment', 'The saved party check cannot be read.');
  }
  return false;
}

/** The kind of an order at a step that hands out a payment: any other marker value is refused there. */
export function paymentOrderKind(operation) {
  const protocol = operation.terms?.protocol;
  if (protocol && Object.hasOwn(protocol, 'partyCheck') && protocol.partyCheck !== 'two-sided') {
    throw new OperationError('unresolved_payment', 'The saved party check cannot be read.');
  }
  return twoSidedOrder(operation);
}

/** Saves the expiry of an operation whose approval window has passed and returns it; any other operation is returned as it is. */
export function expireElapsed(ops, operation, now, provenUnpaid) {
  const twoSided = twoSidedOrder(operation);
  const unpaid = twoSided && provenUnpaid?.(operation) === true;
  if (!approvalWindowElapsed(operation, now, unpaid)) return operation;
  if (twoSided && provenUnpaid?.(operation) !== true) throw new OperationError('unresolved_payment', 'Payment status is unknown. Keep this purchase open and check again.');
  return ops.transition(operation.id, operation.status, 'expired', { data: { reason: 'approval window elapsed' } });
}

/** Create the purchase operations store the purchase service and the protocol factory take as `ops`.
 * Every write runs in `store.transaction`; a portal handoff token is HMAC(handoffSecret, id), never stored,
 * and a purchase's handoff lifetime is `handoffTtlMs` from creation, never extended. With `handoffEndsWithPurchase` it also
 * never lasts longer than the purchase itself: for a price talk that is the talk that the Listing allows and the time to finish.
 * @throws {TypeError} handoff_secret_required, handoff_ttl_invalid; createIdempotent throws operation_kind_unsupported.
 * Preparing the statements throws SQLite's own error for a database without the schema's tables and columns.
 * @throws {NotWiredError} when `store` is not the package's SQLite store.
 */
export function createPurchaseOperations({ db, store, handoffSecret, handoffTtlMs, handoffEndsWithPurchase = false, now = () => Date.now() }) {
  checkOptions(handoffSecret, handoffTtlMs);
  const handoffEnd = expiresAt => new Date(Math.min(now() + handoffTtlMs, handoffEndsWithPurchase ? Date.parse(expiresAt) : Infinity)).toISOString();
  const { transaction, isUniqueViolation } = purchaseStore(store);
  const handoffTokenFor = (id) => createHmac('sha256', handoffSecret).update(`dacs-handoff:${id}`).digest('base64url');
  const hashHandoffToken = (token) => sha256Hex(`dacs-handoff-hash:${token}`);
  const iso = () => new Date(now()).toISOString();
  const insert = db.prepare(`INSERT INTO operations (id, account_id, kind, idempotency_key, request_hash, status, subject_id, terms, terms_hash, state, handoff_token_hash, expires_at, created_at, updated_at, handoff_expires_at, job_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const byKey = db.prepare('SELECT * FROM operations WHERE account_id = ? AND kind = ? AND idempotency_key = ?');
  const byIdForAccount = db.prepare('SELECT * FROM operations WHERE id = ? AND account_id = ?');
  const byId = db.prepare('SELECT * FROM operations WHERE id = ?');
  const byHandoff = db.prepare('SELECT * FROM operations WHERE id = ? AND handoff_token_hash = ?');
  const cas = db.prepare('UPDATE operations SET status = ?, state = ?, updated_at = ? WHERE id = ? AND status = ?');
  const nextSeq = db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM operation_events WHERE operation_id = ?');
  const insertEvent = db.prepare('INSERT INTO operation_events (operation_id, seq, at, type, data) VALUES (?, ?, ?, ?, ?)');
  const events = db.prepare('SELECT seq, at, type, data FROM operation_events WHERE operation_id = ? ORDER BY seq');
  // The approval reader answers from this column; preparing it refuses a store that lacks it here, not at a purchase's first request.
  db.prepare('SELECT withdrawn_at FROM operations LIMIT 0');

  // A bare insert for a transaction the caller already holds.
  function appendEvent(operationId, type, data = {}) {
    const { seq } = nextSeq.get(operationId);
    insertEvent.run(operationId, seq, iso(), type, JSON.stringify(data));
  }

  // Same (account, kind, key) and request: the existing operation.
  // Same key with another request: a conflict, never an overwrite.
  function createIdempotent({ accountId, kind, idempotencyKey, request, status, subjectId = null, terms, termsHash, expiresAt, state = {}, jobId = null }) {
    if (kind !== 'purchase') throw new TypeError('operation_kind_unsupported');
    const requestHash = requestHashOf(request);
    return transaction(db, () => {
      const existing = byKey.get(accountId, kind, idempotencyKey);
      if (existing) {
        if (existing.request_hash !== requestHash) {
          throw new OperationError('idempotency_conflict', 'this idempotency key was already used for a different request');
        }
        return { operation: hydrate(existing), created: false, handoffToken: handoffTokenFor(existing.id) };
      }
      const id = newId('pur');
      const handoffToken = handoffTokenFor(id);
      try {
        insert.run(id, accountId, kind, idempotencyKey, requestHash, status, subjectId, JSON.stringify(terms), termsHash, JSON.stringify(state),
          hashHandoffToken(handoffToken), expiresAt, iso(), iso(), handoffEnd(expiresAt), jobId);
      } catch (error) {
        if (isUniqueViolation(error) && /operations\.job_id/.test(error.message)) throw new OperationError('job_id_collision', 'the job id is already used by a retained operation');
        if (isUniqueViolation(error)) throw new OperationError('idempotency_conflict', 'concurrent request with the same idempotency key');
        throw error;
      }
      appendEvent(id, 'created', { status });
      return { operation: hydrate(byId.get(id)), created: true, handoffToken };
    });
  }

  function getByHandoff(id, token) {
    if (typeof token !== 'string' || token.length < MIN_HANDOFF_TOKEN_LENGTH) return null;
    const expected = Buffer.from(handoffTokenFor(id));
    const given = Buffer.from(token);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
    return hydrate(byHandoff.get(id, hashHandoffToken(token)));
  }

  const transitionHooks = new Set();
  function joinTransition(step) {
    if (typeof step !== 'function' || nonSynchronous(step)) throw new TypeError('synchronous transition hook required');
    transitionHooks.add(step);
    return () => transitionHooks.delete(step);
  }

  // Listeners run after the transition's transaction settled, so a listener
  // re-reads the stored operation before acting; they never change one.
  const transitionListeners = new Set();
  function onTransition(listener) {
    if (typeof listener !== 'function') throw new TypeError('transition listener required');
    transitionListeners.add(listener);
    return () => transitionListeners.delete(listener);
  }
  const notifyTransition = (operation) => {
    if (!transitionListeners.size) return;
    queueMicrotask(() => { for (const listener of transitionListeners) { try { listener(operation); } catch { /* listeners never change an operation */ } } });
  };

  function transition(id, fromStatus, toStatus, { state, event, data } = {}) {
    return transaction(db, () => {
      const current = storedOperation(byId.get(id));
      if (!current) throw new OperationError('not_found', 'operation not found');
      if (current.status !== fromStatus) {
        throw new OperationError('invalid_state', `operation is ${current.status}, expected ${fromStatus}`, { status: current.status });
      }
      const entries = state?.protocol?.delegatedCommandHandoffs, prior = current.state?.protocol?.delegatedCommandHandoffs;
      if (entries && prior) {
        const retain = ([id, entry]) => [id, entry && prior[id]?.refusedAnswer ? { ...entry, refusedAnswer: entry.refusedAnswer === undefined ? prior[id].refusedAnswer : entry.refusedAnswer } : entry];
        state = { ...state, protocol: { ...state.protocol, delegatedCommandHandoffs: Object.fromEntries(Object.entries(entries).map(retain)) } };
      }
      const nextState = sellerSessionTransitionState(current, toStatus, state ? { ...current.state, ...state } : current.state, now());
      const result = cas.run(toStatus, JSON.stringify(nextState), iso(), id, fromStatus);
      if (result.changes !== 1) throw new OperationError('invalid_state', 'operation changed concurrently');
      appendEvent(id, event ?? toStatus, data ?? {});
      const operation = hydrate(byId.get(id));
      if (toStatus !== fromStatus) {
        for (const step of transitionHooks) {
          if (typeof step(operation)?.then === 'function') throw new TypeError('synchronous transition hook required');
        }
      }
      // A save that ends the seller session notifies even when the status stays (a paid purchase that delivers).
      const sessionEnded = operation.state?.protocol?.sellerSessionFinalAt !== undefined && current.state?.protocol?.sellerSessionFinalAt === undefined;
      if (toStatus !== fromStatus || sessionEnded) notifyTransition(operation);
      return operation;
    });
  }

  return Object.freeze({
    createIdempotent,
    findByKey: (accountId, kind, idempotencyKey) => hydrate(byKey.get(accountId, kind, idempotencyKey)),
    get: (accountId, id) => hydrate(byIdForAccount.get(id, accountId)),
    getByHandoff,
    handoffTokenFor,
    transition,
    joinTransition,
    onTransition,
    record: (id, type, data) => { transaction(db, () => appendEvent(id, type, data)); },
    appendEvent,
    history: (id) => events.all(id).map((e) => ({ seq: e.seq, at: e.at, type: e.type, data: JSON.parse(e.data) })),
  });
}
