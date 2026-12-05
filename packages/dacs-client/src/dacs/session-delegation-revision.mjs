// The revision of a retained, wallet-signed seller session delegation: the value a keyless seller request's
// approval reference names. It changes when a renewal replaces the signed pair and with nothing else, so it never
// follows the purchase row's own revision, which request records advance.
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { OperationError } from '../client-errors.mjs';

const unreadable = (cause) => new OperationError('approval_unreadable', 'the signed seller session delegation cannot be read for its revision', undefined,
  cause === undefined ? undefined : { cause });

/**
 * Returns the lowercase hex SHA-256 of the UTF-8 JCS text of `{ payload, signature }`, taken from the retained delegation as stored:
 * neither member is decoded, rebuilt or normalized first.
 * @throws {OperationError} approval_unreadable for a payload that is not an object, a signature that is not a non-empty string,
 * or a value JCS refuses (kept as the cause).
 */
export function sessionDelegationRev(delegation) {
  const payload = delegation?.payload, signature = delegation?.signature;
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload) || typeof signature !== 'string' || signature === '') throw unreadable();
  let text;
  try { text = canonicalize({ payload, signature }); } catch (cause) { throw unreadable(cause); }
  return sha256Hex(text);
}
