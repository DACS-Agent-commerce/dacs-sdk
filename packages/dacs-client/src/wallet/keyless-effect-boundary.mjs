// The effect boundary of a seller transport that holds no buyer key. It signs only seller-wire requests, each with the
// session key of one purchase from one guarded registry, and checks that purchase's approval when a request enters,
// after each await and at the last synchronous check before the first byte.
import { canonicalize } from '@kynesyslabs/dacs';
import { OperationError } from '../client-errors.mjs';
import { createEffectBoundary } from './effect-boundary.mjs';
import { brandBinding, isGuardedRegistry, registerApprovalPort, registerBoundaryStop, registryOfBoundaryStop } from '../dacs/keyless-brands.mjs';
import { approvalScope, closedCode, hasOnlyDataKeys } from '../dacs/approval-answer.mjs';
import { sessionDelegationRev } from '../dacs/session-delegation-revision.mjs';
import { requireBrandedSources } from './keyless-source-brand.mjs';

const REQUIRED_OPTIONS = ['binding', 'currentLocal', 'stopped', 'history', 'fence', 'approval', 'now', 'stopSession'];
const OPTIONS = new Set([...REQUIRED_OPTIONS, 'clock']);
const CURRENT_ANSWER = ['current', 'purchaseId', 'buyer', 'binding', 'signedDelegation', 'rev', 'originalDeadline', 'currentDeadline', 'approvedAt', 'approvedAmountOs', 'terminal', 'withdrawn'];
// The refusals after which the purchase's session key is stopped.
const KEY_ENDING_CODES = new Set(['approval_terminal', 'approval_withdrawn', 'session_key_expired', 'approval_scope_changed']);
const DECIMAL = /^(0|[1-9][0-9]*)$/;

const isFunction = (value) => typeof value === 'function';
const refusal = (code, cause) => new OperationError(code, `the keyless seller request refused: ${code}`, undefined, cause === undefined ? undefined : { cause });

// Whether `answer` has exactly the members of a current approval, each of its type.
function isCurrentAnswer(answer) {
  return hasOnlyDataKeys(answer, CURRENT_ANSWER) && answer.current === true && typeof answer.rev === 'string'
    && Number.isSafeInteger(answer.originalDeadline) && Number.isSafeInteger(answer.currentDeadline)
    && (answer.approvedAt === null || Number.isSafeInteger(answer.approvedAt))
    && (answer.approvedAmountOs === null || (typeof answer.approvedAmountOs === 'string' && DECIMAL.test(answer.approvedAmountOs)))
    && typeof answer.terminal === 'boolean' && typeof answer.withdrawn === 'boolean'
    && Number.isSafeInteger(answer.signedDelegation?.payload?.expiresAt);
}

// Reads the options' own keys and descriptors before any value, then each value's shape; returns the guarded registry of `stopSession`.
function checkOptions(options) {
  if (typeof options !== 'object' || options === null || ![Object.prototype, null].includes(Object.getPrototypeOf(options))) throw new TypeError('keyless_options_invalid');
  const descriptors = Object.getOwnPropertyDescriptors(options), names = Reflect.ownKeys(descriptors);
  if (names.some((name) => !OPTIONS.has(name) || !Object.hasOwn(descriptors[name], 'value')) || REQUIRED_OPTIONS.some((name) => !names.includes(name))) {
    throw new TypeError('keyless_options_invalid');
  }
  const { binding, currentLocal, stopped, history, fence, approval, now, stopSession, clock } = options;
  if (typeof binding !== 'object' || binding === null || Array.isArray(binding)) throw new TypeError('keyless_binding_invalid');
  if (![currentLocal, stopped, now].every(isFunction)) throw new TypeError('keyless_callback_invalid');
  if (clock !== undefined && !['now', 'setTimer', 'clearTimer'].every((name) => isFunction(clock?.[name]))) throw new TypeError('keyless_clock_invalid');
  if (!isFunction(history?.append) || !isFunction(history.readOperation)) throw new TypeError('keyless_history_invalid');
  if (!isFunction(fence?.withFence) || !isFunction(fence.replaceConnection) || !Number.isSafeInteger(fence.connectionGeneration)) throw new TypeError('keyless_fence_invalid');
  if (!isFunction(approval?.read) || !isFunction(approval.readForStart)) throw new TypeError('keyless_approval_invalid');
  const registry = registryOfBoundaryStop(stopSession);
  if (!isGuardedRegistry(registry)) throw new TypeError('keyless_stop_invalid');
  return registry;
}

// The boundary's `currentApproval(approvalRef)`: it reads `approval.read(purchaseId)` alone and answers `{ open, rev, approved }`,
// or throws its own named refusal before the boundary's fee check could take a closed answer for a fee refusal. The first
// read of a purchase fixes its original deadline and its key end; the first non-null approval time and amount are fixed too.
function createApprovalCheck({ bindingText, approval, now, stopSession }) {
  const latches = new Map();
  return function currentApproval({ purchaseId, rev }) {
    const refuse = (code, cause) => {
      if (KEY_ENDING_CODES.has(code)) {
        try { stopSession(purchaseId); } catch { /* the refusal is what the caller sees */ }
      }
      return refusal(code, cause);
    };
    let answer;
    try { answer = approval.read(purchaseId); } catch (cause) { throw refuse('approval_unreadable', cause); }
    if (answer?.current === false) throw refuse(closedCode(answer.code));
    if (!isCurrentAnswer(answer)) throw refuse('approval_unreadable');
    if (answer.terminal) throw refuse('approval_terminal');
    if (answer.withdrawn) throw refuse('approval_withdrawn');
    const scope = approvalScope(answer), signedRev = sessionDelegationRev(answer.signedDelegation);
    if (!scope || answer.rev !== signedRev) throw refuse('approval_unreadable');
    if (scope.purchaseId !== purchaseId || scope.buyer !== answer.signedDelegation.payload.buyer || scope.binding !== bindingText) throw refuse('approval_scope_changed');
    if (signedRev !== rev) throw refuse('approval_revision_changed');
    if (!latches.has(purchaseId)) latches.set(purchaseId, { originalDeadline: answer.originalDeadline, keyEnd: answer.signedDelegation.payload.expiresAt });
    const latch = latches.get(purchaseId);
    if (answer.originalDeadline !== latch.originalDeadline) throw refuse('approval_deadline_changed');
    for (const field of ['approvedAt', 'approvedAmountOs']) {
      if (answer[field] === null) continue;
      latch[field] ??= answer[field];
      if (answer[field] !== latch[field]) throw refuse('approval_scope_changed');
    }
    latch.keyEnd = Math.min(latch.keyEnd, answer.originalDeadline, answer.currentDeadline);
    if (now() >= latch.keyEnd) throw refuse('session_key_expired');
    return { open: true, rev, approved: answer.approvedAt !== null && answer.approvedAt <= answer.originalDeadline };
  };
}

/**
 * Returns the full effect boundary of a keyless seller transport, built synchronously from exactly `binding` (from bindTp1Profile),
 * `currentLocal()`, `stopped()` (answers a boolean synchronously; a throw or any other answer refuses), the dispatch `history` and
 * actor `fence` that createKeylessEffectSources built for that same binding object, the purchase `approval` port `{ read(purchaseId), readForStart(purchaseId) }`, `now()` (Unix milliseconds), the
 * `stopSession` (the `boundaryStop` of a guarded session-key registry), and optionally `clock`.
 * The boundary signs only through `signerFor` with a transient seller-wire signer over a key of that registry; any other signer or
 * method that takes a signing callback refuses `keyless_operation_forbidden` before calling it. Before each signature and before the
 * first byte it reads the approval again and refuses `approval_missing`, `approval_unreadable`, `approval_withdrawn`, `approval_terminal`,
 * `approval_revision_changed`, `approval_deadline_changed`, `approval_scope_changed` or `session_key_expired` (at the least of the first
 * signed delegation expiry and the approval's two deadlines); a withdrawn, terminal, expired or changed-scope answer stops the key first,
 * while a revision or deadline change leaves the key live.
 * Once built, the boundary is registered with the registry, so a purchase's key also stops when its seller session ends.
 * @throws {TypeError} keyless_options_invalid, keyless_binding_invalid, keyless_callback_invalid, keyless_clock_invalid,
 * keyless_history_invalid, keyless_fence_invalid, keyless_approval_invalid or keyless_stop_invalid; OperationError keyless_source_foreign for
 * a history or fence createKeylessEffectSources did not build for `binding`. A refusal calls and registers nothing.
 */
export function createKeylessEffectBoundary(options) {
  const registry = checkOptions(options);
  const { binding, currentLocal, stopped, history, fence, approval, now, stopSession, clock } = options;
  requireBrandedSources(history, fence, binding);
  let bindingText;
  try { bindingText = canonicalize(binding); } catch { throw new TypeError('keyless_binding_invalid'); }
  const boundary = createEffectBoundary({ binding: brandBinding(binding), currentLocal, stopped, history, fence, clock, keylessRegistry: registry,
    currentApproval: createApprovalCheck({ bindingText, approval, now, stopSession }) });
  registerBoundaryStop(boundary, stopSession);
  registerApprovalPort(registry, approval);
  return boundary;
}
