// The session and capability stores register their tables under the host lease, which a host started under KILL or a stop request
// does not hold, so each store over the custody's handle is made by `make()` for the first request that reaches it (a stopped host
// refuses before that).
export function deferredStore(make) {
  let store = null;
  return new Proxy(Object.freeze({}), { get: (_, member) => (store ??= make())[member] });
}
