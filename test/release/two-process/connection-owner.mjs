// Gives the buyer's wallet a second real connection in the middle of a payment. Both owners come from the installed code, and so does
// every fence; only the choice between the two is made here.
import { AsyncLocalStorage } from "node:async_hooks";

/**
 * `owner(create, options)` returns an owner that answers from its first connection. `change()` moves the owner that took the last fence
 * to a second connection: at once in `bypass` mode, and in `fenced` mode as soon as the first connection gives up its fence. It returns
 * the connection that is in use when it returns, `bound` for the first and `changed` for the second. `done` is called after a fenced change.
 */
export function createOwnerChange(mode, done) {
  // A fence asked for inside the payment would share the payment's own fence.
  const outside = AsyncLocalStorage.snapshot();
  let paying;
  return {
    owner(create, options) {
      const first = create(options), state = { first, active: first, second: null, open: () => create(options) };
      const call = name => (...args) => state.active[name](...args);
      return Object.freeze({ get local() { return state.active.local; }, currentLocal: call("currentLocal"), getContext: call("getContext"), fetchImpl: call("fetchImpl"),
        checkRoute: call("checkRoute"),
        acquireConnectionFence() { paying = state; return state.active.acquireConnectionFence(); },
        close() { first.close(); state.second?.close(); } });
    },
    async change() {
      const state = paying, use = () => { state.active = state.second; };
      state.second = state.open();
      if (mode === "bypass") use();
      else outside(() => state.first.acquireConnectionFence()).then(lease => { lease.release(); use(); return done(); }).catch(() => {});
      await new Promise(setImmediate);
      return state.active === state.first ? "bound" : "changed";
    },
  };
}
