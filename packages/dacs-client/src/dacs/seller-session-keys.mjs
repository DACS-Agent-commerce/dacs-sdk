// Seller session keys, held in process memory only.
//
// A key is created by an explicit `start`, lives in this registry's private map and dies with the process or with `stop`.
// Nothing here reads or derives from the wallet's recovery phrase, and no key is ever written to a file, a database,
// a journal, an event or a log. After a restart the registry is empty: a purchase whose delegation names a key from
// before the restart answers `session_gone_reapprove`, and the buyer approves a new session key (`sessionRenewal`).
//
// A guarded registry ties each key to one purchase's approval: it starts a key only through an approval port registered
// for it, and a key lives no longer than the approval deadline, the retained delegation's expiry and the purchase's
// seller session. Every refusal that ends the key zero-fills its seed before it throws.
import { createPrivateKey, createPublicKey, randomFillSync, sign } from 'node:crypto';
import { canonicalize } from '@kynesyslabs/dacs';
import { OperationError } from '../client-errors.mjs';
import { brandRegistrySigner, isRegisteredApprovalPort, registerRegistry } from './keyless-brands.mjs';

const CLAIM_PREFIX = 'did:demos:agent:';
const SEED_BYTES = 32;
const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const PUBLIC_KEY_BYTES = 32;
// The longest delay setTimeout honours; a later deadline re-arms when the timer fires.
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;
// Closed approval codes passed through as they are; any other closed code is approval_unreadable.
const CLOSED_APPROVAL_CODES = new Set(['approval_missing', 'approval_withdrawn', 'approval_terminal']);

const privateKeyOf = (seed) => createPrivateKey({ key: Buffer.concat([PKCS8_ED25519_PREFIX, seed]), format: 'der', type: 'pkcs8' });
const claimOf = (seed) => `${CLAIM_PREFIX}${createPublicKey(privateKeyOf(seed)).export({ format: 'der', type: 'spki' }).subarray(-PUBLIC_KEY_BYTES).toString('hex')}`;
const gone = () => new OperationError('session_gone_reapprove', 'the seller session key is no longer held by this process; the buyer must approve a new session key');
const notLive = (operation) => operation.state?.protocol?.sessionDelegation
  ? gone() : new OperationError('session_not_started', 'no seller session key was started for this purchase');
const refusal = (code, cause) => new OperationError(code, `the seller session key refused: ${code}`, undefined, cause === undefined ? undefined : { cause });

/** Whether `value` is a plain object whose own properties are exactly `keys`, each a data property. */
export function hasOnlyDataKeys(value, keys) {
  if (typeof value !== 'object' || value === null || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return false;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  return Reflect.ownKeys(descriptors).length === keys.length && keys.every((key) => Object.hasOwn(descriptors[key] ?? {}, 'value'));
}
/** Returns the purchase, buyer and canonical binding of a non-terminal approval answer, or null when one is missing or malformed. */
export function approvalScope(answer) {
  if (typeof answer?.purchaseId !== 'string' || typeof answer.buyer !== 'string' || answer.buyer === '' || answer.terminal !== false) return null;
  if (typeof answer.binding !== 'object' || answer.binding === null) return null;
  try { return { purchaseId: answer.purchaseId, buyer: answer.buyer, binding: canonicalize(answer.binding) }; } catch { return null; }
}
const sameScope = (left, right) => left.purchaseId === right.purchaseId && left.buyer === right.buyer && left.binding === right.binding;
/** Returns the refusal code for a closed approval answer's `code`: one of the closed codes as it is, approval_unreadable otherwise. */
export const closedCode = (code) => CLOSED_APPROVAL_CODES.has(code) ? code : 'approval_unreadable';

/**
 * Returns `{start, stop, stopAll, state, signerFor, boundaryStop}` over a registry of random ed25519 session keys held in memory only.
 * Called with no argument, `start(operationId)` makes one key for a purchase and returns `{claim}`, the same claim when one is already live.
 * With `{ guarded: true }`, `start(purchaseId, { approval, now })` takes an approval port registered for this registry and the clock, and
 * the key ends at the approval deadline, at the retained delegation's expiry, at the end of the purchase's seller session or on a withdrawn
 * or unreadable approval. `stop` and `boundaryStop` drop the key, zero-fill its seed and return whether one was live; `stopAll` does that for
 * every key and returns how many. `state` returns `live`, `gone` or `not_started` from the registry and the operation's retained delegation
 * alone. `signerFor` is the `sessionSignerFor` resolver of `createSourceDemoSellerTransport`: it returns `{claim, sign}` for a live key, and
 * throws `OperationError(session_gone_reapprove)` when the operation retains a delegation whose key is not live, or
 * `OperationError(session_not_started)` when it retains none. `sign` rejects `session_gone_reapprove` once its key was stopped. `start` throws
 * `TypeError(session_operation_invalid)` for an id that is not a non-empty string. No key, seed or handle is returned, serialized, logged or written.
 * @throws {TypeError} session_options_invalid for options other than `{ guarded: true }`.
 */
export function createSellerSessionKeys(options) {
  if (options === undefined) return createSellerSessionKeysInternal();
  if (!hasOnlyDataKeys(options, ['guarded']) || options.guarded !== true) throw new TypeError('session_options_invalid');
  return createSellerSessionKeysInternal({ guarded: true });
}

/** The registry factory behind createSellerSessionKeys. `fillRandom(buffer)` fills each new 32-byte seed in place; the registry keeps that buffer. */
export function createSellerSessionKeysInternal({ guarded = false, fillRandom = randomFillSync } = {}) {
  // Per live key: its seed and claim; a guarded key also holds its start record, its latch (the earliest end seen) and its expiry timer.
  const keys = new Map();
  const stop = (operationId) => {
    const key = keys.get(operationId);
    if (!key) return false;
    clearTimeout(key.timer);
    key.seed.fill(0);
    return keys.delete(operationId);
  };
  const stopWith = (purchaseId, code, cause) => { stop(purchaseId); return refusal(code, cause); };
  const newKey = (operationId, record) => {
    const seed = Buffer.alloc(SEED_BYTES);
    fillRandom(seed);
    const key = { seed, claim: claimOf(seed), ...record };
    keys.set(operationId, key);
    return key;
  };
  const checkId = (operationId) => { if (typeof operationId !== 'string' || operationId === '') throw new TypeError('session_operation_invalid'); };

  const arm = (purchaseId, key) => {
    clearTimeout(key.timer);
    key.timer = setTimeout(() => { if (key.start.now() >= key.latch) stop(purchaseId); else arm(purchaseId, key); },
      Math.min(Math.max(key.latch - key.start.now(), 0), MAX_TIMER_DELAY_MS));
    key.timer.unref();
  };
  const lowerLatch = (purchaseId, key, end) => {
    if (!Number.isSafeInteger(end) || end >= key.latch) return;
    key.latch = end;
    arm(purchaseId, key);
  };

  // The scope readForStart answers for `purchaseId`, refused unless the approval is open and the deadline is ahead.
  function startScope(approval, purchaseId, now) {
    let answer;
    try { answer = approval.readForStart(purchaseId); } catch (error) { throw refusal('approval_unreadable', error); }
    if (answer?.current === false) throw refusal(closedCode(answer.code));
    const scope = approvalScope(answer);
    if (!scope || !Number.isSafeInteger(answer.originalDeadline) || !(answer.approvedAt === null || Number.isSafeInteger(answer.approvedAt))) throw refusal('approval_unreadable');
    if (scope.purchaseId !== purchaseId) throw refusal('approval_scope_changed');
    if (answer.approvedAt !== null && answer.approvedAt > answer.originalDeadline) throw refusal('approval_missing');
    if (now() >= answer.originalDeadline) throw refusal('session_start_deadline_passed');
    return { ...scope, originalDeadline: answer.originalDeadline };
  }
  function guardedStart(purchaseId, options) {
    checkId(purchaseId);
    if (options === undefined) throw new TypeError('session_start_guard_required');
    if (!hasOnlyDataKeys(options, ['approval', 'now']) || typeof options.now !== 'function') throw new TypeError('session_start_options_invalid');
    const { approval, now } = options;
    if (!isRegisteredApprovalPort(registry, approval)) throw new TypeError('session_start_approval_unregistered');
    const scope = startScope(approval, purchaseId, now), live = keys.get(purchaseId);
    if (live) {
      if (!sameScope(live.start, scope) || live.start.originalDeadline !== scope.originalDeadline) throw refusal('session_start_scope_conflict');
      return { claim: live.claim };
    }
    const key = newKey(purchaseId, { start: { ...scope, approval, now }, latch: scope.originalDeadline });
    arm(purchaseId, key);
    return { claim: key.claim };
  }

  // Refuses unless the approval port answers current for the started scope; lowers the latch to its current deadline.
  function checkApproval(purchaseId, key) {
    let answer;
    try { answer = key.start.approval.read(purchaseId); } catch (error) { throw stopWith(purchaseId, 'approval_unreadable', error); }
    if (answer?.current === false) throw stopWith(purchaseId, closedCode(answer.code));
    const scope = answer?.current === true && answer.withdrawn === false && Number.isSafeInteger(answer.currentDeadline) ? approvalScope(answer) : null;
    if (!scope) throw stopWith(purchaseId, 'approval_unreadable');
    if (!sameScope(scope, key.start)) throw stopWith(purchaseId, 'approval_scope_changed');
    lowerLatch(purchaseId, key, answer.currentDeadline);
  }
  // Every check runs synchronously before the private key is used.
  function guardedSign(key, operation, bytes) {
    const purchaseId = operation.id;
    if (keys.get(purchaseId) !== key) throw gone();
    const time = key.start.now();
    if (time >= key.latch) throw stopWith(purchaseId, 'session_key_expired');
    const payload = operation.state?.protocol?.sessionDelegation?.payload;
    if (`${CLAIM_PREFIX}${payload?.sessionPublicKey}` !== key.claim || !(payload.notBefore <= time && time < payload.expiresAt)) throw refusal('session_delegation_unavailable');
    checkApproval(purchaseId, key);
    if (time >= key.latch) throw stopWith(purchaseId, 'session_key_expired');
    return sign(null, bytes, privateKeyOf(key.seed));
  }
  function guardedSignerFor(operation) {
    const key = keys.get(operation.id);
    if (!key) throw notLive(operation);
    const protocol = operation.state?.protocol;
    if (protocol?.sellerSessionFinalAt !== undefined) throw stopWith(operation.id, 'approval_terminal');
    for (const delegation of [protocol?.sessionDelegation, protocol?.pendingSessionDelegation]) lowerLatch(operation.id, key, delegation?.payload?.expiresAt);
    if (key.start.now() >= key.latch) throw stopWith(operation.id, 'session_key_expired');
    return brandRegistrySigner({ claim: key.claim, async sign(bytes) { return guardedSign(key, operation, bytes); } }, registry);
  }

  const boundaryStop = Object.freeze((purchaseId) => stop(purchaseId));
  const retainedKeys = (operation) => {
    const protocol = operation?.state?.protocol;
    return [protocol?.sessionDelegation, protocol?.pendingSessionDelegation].filter(Boolean).map((delegation) => `${CLAIM_PREFIX}${delegation.payload?.sessionPublicKey}`);
  };
  const registry = Object.freeze({
    start: guarded ? guardedStart : (operationId) => {
      checkId(operationId);
      return { claim: (keys.get(operationId) ?? newKey(operationId, {})).claim };
    },
    stop,
    stopAll() {
      const count = keys.size;
      for (const operationId of [...keys.keys()]) stop(operationId);
      return count;
    },
    state(operation) {
      const retained = retainedKeys(operation), key = keys.get(operation?.id);
      if (key && retained.every((claim) => claim === key.claim)) return 'live';
      return retained.length > 0 ? 'gone' : 'not_started';
    },
    signerFor: guarded ? guardedSignerFor : (operation) => {
      const operationId = operation.id, key = keys.get(operationId);
      if (!key) throw notLive(operation);
      return { claim: key.claim, async sign(bytes) {
        const current = keys.get(operationId);
        if (!current) throw gone();
        return sign(null, bytes, privateKeyOf(current.seed));
      } };
    },
    boundaryStop,
  });
  registerRegistry(registry, boundaryStop, guarded);
  return registry;
}
