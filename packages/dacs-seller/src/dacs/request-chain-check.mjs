// Direct wire routes and delegated commands can share chain checks while the handler runs. A payment that continues
// after its command is answered checks each read anew. An approval's payment reading has its own check.
import { AsyncLocalStorage } from 'node:async_hooks';

const SHARED_FOR_MS = 60_000;
const requests = new AsyncLocalStorage(), identities = new WeakMap();

/** Keep the request live until its handler settles, including when it rejects. */
export async function asOneRequest(work) {
  const request = Object.freeze({});
  identities.set(request, new Map());
  try { return await requests.run(request, work); }
  finally { identities.delete(request); }
}

/** The object that stands for the running request, or undefined outside one. */
export function requestChainCheck() {
  const request = requests.getStore();
  return identities.has(request) ? request : undefined;
}

/**
 * A live request can reuse the expected identity from the same observer and connection for up to 60 seconds.
 * Without a live request or a connection ID, ask the observer each time.
 */
export async function identityForRequest({ request, observer, connectionId, expected, observe }) {
  const observations = identities.get(request);
  if (!observations || connectionId === undefined) return observe();
  const known = observations.get(observer), startedAt = performance.now();
  if (known && known.connectionId === connectionId && known.identity === expected && startedAt - known.startedAt < SHARED_FOR_MS) return known.identity;
  const identity = await observe();
  if (identity === expected) observations.set(observer, { connectionId, identity, startedAt });
  return identity;
}
