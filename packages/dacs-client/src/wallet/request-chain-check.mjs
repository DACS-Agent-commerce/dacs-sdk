// Passive reads can reuse a successful chain check by naming the same request object. A read without a request makes
// its own check. Wallet binding, signature and confirmation use their own checks.
const SHARED_FOR_MS = 60_000;
const CONNECTION = ['network', 'endpoint', 'transportAuthority', 'connectionId'];

/**
 * The chain checks of one transport, by request. `context()` resolves the connection in use or rejects, `now()` is the clock the
 * network bindings are stamped with and `monotonicNow()` one that is never set back.
 * - `kept(request)` resolves the network binding kept for `request`, or null: none was made, the connection is another one, or the
 *   binding is past its own expiry or 60 seconds old. For `undefined` it resolves null and asks nothing.
 * - `check(request, bind)` resolves that binding, else the one `bind()` makes now, which it keeps for `request`. It keeps nothing
 *   for `undefined`, nor when `bind` rejects: the next read checks again.
 * Both reject a TypeError for a request that is neither an object nor undefined.
 */
export function createRequestChainChecks({ context, now, monotonicNow }) {
  const checks = new WeakMap();
  async function kept(request) {
    if (request === undefined) return null;
    if (request === null || typeof request !== 'object') throw new TypeError('chainCheck is the object that stands for one request');
    const connection = await context(), found = checks.get(request), at = now();
    const usable = found && monotonicNow() - found.startedAt < SHARED_FOR_MS && at >= found.binding.observedAt && at < found.binding.expiresAt
      && CONNECTION.every((key) => found.binding[key] === connection[key]);
    return usable ? found.binding : null;
  }
  async function check(request, bind) {
    const found = await kept(request);
    if (found) return found;
    const startedAt = monotonicNow(), binding = await bind();
    if (request !== undefined) checks.set(request, { startedAt, binding });
    return binding;
  }
  return Object.freeze({ kept, check });
}
