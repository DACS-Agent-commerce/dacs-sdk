// The CREATE addresses a wallet session has called its key for, and those it closed before that. This record holds no key and signs
// nothing, so a module that only closes an address does not load the paid-write approval. Internal.

// Per permit and per view's `authorizePaidWrite`: `{called, closed}`, the two address sets of the session that made it.
const keyCalls = new WeakMap();

/** Ties `holder`, a permit or a view's `authorizePaidWrite`, to its session's `calls`. Only `paid-approval.mjs` calls it. */
export function recordKeyCalls(holder, calls) {
  keyCalls.set(holder, calls);
}

/**
 * closeKeyCall(holder, address) closes the key for the CREATE at `address` in the session that made `holder`, a permit or a view's
 * `authorizePaidWrite`: no permit of that session, used or not, signs it afterwards. Returns false and closes nothing for any other
 * holder, and when the key was already called for that address.
 */
export function closeKeyCall(holder, address) {
  const calls = keyCalls.get(holder);
  if (!calls || calls.called.has(address)) return false;
  calls.closed.add(address);
  return true;
}
