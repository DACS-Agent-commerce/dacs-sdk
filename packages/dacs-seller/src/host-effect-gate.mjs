// The seller host's effect gate: open while the host runs, closed for good once it closes. Every effect boundary built under the
// host takes its stop check and its synchronous hook, so an effect whose stop answer came before the close is still refused at the
// last synchronous check before its signer or transport call.
import { WireError } from '@kynesyslabs/dacs/wire';

/** The one reason a refusal caused by a closed host gate carries, as its own `reason` property. */
export const HOST_CLOSED = 'host-closed';

/** True when `error` is an object whose own `reason` is HOST_CLOSED; false for anything else. Never throws. */
export const isHostClosed = (error) => error !== null && typeof error === 'object' && Object.hasOwn(error, 'reason') && error.reason === HOST_CLOSED;

/**
 * Returns a frozen `{ stopCheck, assertLocalEffectAdmission, close }` over the host's `stopCheck` (KILL and the process stop flag).
 * `close()` closes the gate for good. `stopCheck()` resolves true while the gate is closed, without asking; otherwise it awaits
 * `stopCheck()` and resolves true if the gate closed meanwhile, else that answer unchanged, and its rejection passes through.
 * `assertLocalEffectAdmission()` never awaits: once the gate is closed it throws a new WireError `seller_stopped` (503, detail
 * 'host-closed') whose own `reason` is HOST_CLOSED.
 */
export function createHostEffectGate(stopCheck) {
  let closed = false;
  return Object.freeze({
    async stopCheck() {
      if (closed) return true;
      const answer = await stopCheck();
      return closed ? true : answer;
    },
    assertLocalEffectAdmission() {
      if (closed) throw Object.assign(new WireError('seller_stopped', 503, HOST_CLOSED), { reason: HOST_CLOSED });
    },
    close() { closed = true; },
  });
}
