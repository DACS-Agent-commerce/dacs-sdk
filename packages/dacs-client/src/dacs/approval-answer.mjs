// How the keyless seller path reads a purchase approval port's answer. The guarded session-key registry and the
// keyless effect boundary both read it this way, so a closed answer gives the same refusal at both.
import { canonicalize } from '@kynesyslabs/dacs';
import { OperationError } from '../client-errors.mjs';

/** The buyer's text of a refusal by the purchase approval. */
export const NOT_AUTHORIZED = 'the current purchase approval does not authorize this seller request';

// Closed approval codes passed through as they are; any other closed code is approval_unreadable.
const CLOSED_APPROVAL_CODES = new Set(['approval_missing', 'approval_withdrawn', 'approval_terminal']);

/** Returns the refusal code for a closed approval answer's `code`: one of the closed codes as it is, approval_unreadable otherwise. */
export const closedCode = (code) => CLOSED_APPROVAL_CODES.has(code) ? code : 'approval_unreadable';

/** Returns the milliseconds of a saved approval date, exactly as `Date.toISOString()` writes one. Throws OperationError approval_unreadable for any other value. */
export function approvalDate(value) {
  const ms = Date.parse(value);
  if (typeof value !== 'string' || !Number.isSafeInteger(ms) || new Date(ms).toISOString() !== value) {
    throw new OperationError('approval_unreadable', NOT_AUTHORIZED, undefined, { cause: value });
  }
  return ms;
}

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
