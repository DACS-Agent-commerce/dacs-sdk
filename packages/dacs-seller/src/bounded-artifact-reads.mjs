// A native artifact readback is an operator capability. Every accepted read
// gets the host's shutdown signal and the request deadline, and answers with an
// uncertain result when either fires, so a request waiting on one lets close()
// proceed. The capability's own work is not abandoned: it is tracked separately
// from that early answer, because a readback can still update the journal (the
// stock anchor's readRetained can recover a source transaction through
// observeSource). `drain` therefore waits for that work to settle before the
// journal, agent and state lock are released. A capability that honours the
// signal stops early; one that does not keeps ownership until it finishes.
export function boundedArtifactReads(anchor, { signal, timeoutMs }) {
  const pending = new Set();
  const read = (uncertain, name, method) => (input, options) => {
    const entry = {};
    let done = false;
    let timer;
    pending.add(entry);
    const promise = new Promise((resolve, reject) => {
      const finish = (settle, value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        settle(value);
      };
      const cause = (reason) => (typeof uncertain === 'function' ? uncertain(reason) : uncertain);
      const onAbort = () => finish(resolve, cause('the seller host stopped while the readback was in flight'));
      timer = setTimeout(() => finish(resolve, cause(`the ${name} readback exceeded its ${timeoutMs} ms deadline`)), timeoutMs);
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort, { once: true });
      // Forward the caller's limits and the shutdown signal; a capability that
      // supports cancellation stops, and every other one still runs to the end.
      const workSignal = options?.signal ? AbortSignal.any([options.signal, signal]) : signal;
      entry.work = Promise.resolve().then(() => {
        if (done) return undefined;
        return method.call(anchor, input, { ...(options ?? {}), signal: workSignal });
      });
      entry.work.then(
        (value) => { pending.delete(entry); finish(resolve, value); },
        (error) => { pending.delete(entry); finish(reject, error); },
      );
    });
    entry.promise = promise;
    // Aborted (or past its deadline) before the capability was ever called:
    // there is no underlying work to retain ownership for.
    if (!entry.work) pending.delete(entry);
    return promise;
  };
  // Keep the capability's own shape and its receiver: property access (metadata
  // getters included) is forwarded to the operator's capability, while methods
  // are bound to it. Only the readback operations the capability actually has
  // are replaced; a missing one still reaches the agent's own capability
  // validation instead of becoming a wrapper function.
  const overrides = new Map();
  if (typeof anchor.readRetained === 'function') overrides.set('readRetained', read((reason) => ({ status: 'indeterminate', reason }), 'native artifact', anchor.readRetained));
  if (typeof anchor.unsignedProof === 'function') overrides.set('unsignedProof', read(null, 'own journal', anchor.unsignedProof));
  if (typeof anchor.verifyReceipt === 'function') overrides.set('verifyReceipt', read('indeterminate', 'native artifact receipt', anchor.verifyReceipt));
  // The agent calls publish on this view; keep the operator's capability as
  // the receiver, as it was before the view existed.
  if (typeof anchor.publish === 'function') overrides.set('publish', (...args) => anchor.publish(...args));
  const bound = new Map();
  const receiverMethod = (key, value) => {
    if (typeof value !== 'function' || Object.hasOwn(value, 'prototype')) return value;
    const cached = bound.get(key);
    if (cached?.value === value) return cached.bound;
    const method = value.bind(anchor);
    bound.set(key, { value, bound: method });
    return method;
  };
  const view = new Proxy(Object.create(null), {
    get: (_target, key) => overrides.has(key) ? overrides.get(key) : receiverMethod(key, Reflect.get(anchor, key, anchor)),
    has: (_target, key) => overrides.has(key) || key in anchor,
    getOwnPropertyDescriptor: (_target, key) => {
      if (overrides.has(key)) return { value: overrides.get(key), writable: false, enumerable: true, configurable: true };
      const descriptor = Object.getOwnPropertyDescriptor(anchor, key);
      return descriptor && { ...descriptor, configurable: true };
    },
    ownKeys: () => [...new Set([...Reflect.ownKeys(anchor), ...overrides.keys()])],
    getPrototypeOf: () => anchor,
    // The view is read-only; none of its writes may reach the operator's
    // capability.
    set: () => false,
    defineProperty: () => false,
    deleteProperty: () => false,
    preventExtensions: () => false,
  });
  return {
    anchor: view,
    drain: () => Promise.allSettled([...pending].map((entry) => entry.work)),
  };
}
