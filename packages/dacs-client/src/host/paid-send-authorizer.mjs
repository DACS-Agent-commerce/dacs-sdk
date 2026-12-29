// Turns one host answer into one wallet-view paid-write permit. It asks the host once per preview with the wallet's own
// read-only preview, and authorizes that preview only on the exact answer `true`. It never signs, sends or keeps a permit.
import { OperationError } from '../client-errors.mjs';
import { createHostStop, stopRefuses } from '../host-stop.mjs';
import { POSITIVE_OS_AMOUNT } from '../public-admission.mjs';
import { nonSynchronous } from '../util/sqlite-purchase-admission.mjs';

const stoppedRefusal = () => new OperationError('writes_stopped', 'writes are stopped; no paid-send permit was returned');

/**
 * createPaidSendAuthorizer({approval, stopped}) returns `authorizePaidSend(wallet, request, {feeCeilingOs})`, which resolves one permit of the
 * wallet view for `request`. Each call checks `stopped()`, makes a `wallet.preparePaidWrite(request, {feeCeilingOs})` preview, asks
 * `approval(preview.content)` once, checks `stopped()` again and calls `wallet.authorizePaidWrite(preview.prepared, preview.content)` only when
 * the answer is exactly `true`. It checks `stopped()` again after the wallet rechecks the write and before returning the permit.
 * A changed value allows one fresh preview and a new ask before any permit exists. It rejects OperationError(writes_stopped) while stopped (before any wallet call when stopped at the start),
 * TypeError(paid_send_input_invalid) for a wallet without both methods or a fee ceiling that is not a positive decimal OS amount, and
 * OperationError(paid_send_declined) for any other answer or a failed ask; wallet errors pass through unchanged.
 * Construction throws TypeError(paid_authorizer_invalid) unless `approval` is a function and `stopped` a synchronous function.
 */
export function createPaidSendAuthorizer({ approval, stopped } = {}) {
  if (typeof approval !== 'function' || typeof stopped !== 'function' || nonSynchronous(stopped)) throw new TypeError('paid_authorizer_invalid');
  const gate = createHostStop(stopped);
  return async function authorizePaidSend(wallet, request, options) {
    if (stopRefuses(gate)) throw stoppedRefusal();
    const feeCeilingOs = options?.feeCeilingOs;
    if (typeof wallet?.preparePaidWrite !== 'function' || typeof wallet.authorizePaidWrite !== 'function' || typeof feeCeilingOs !== 'string' || !POSITIVE_OS_AMOUNT.test(feeCeilingOs)) {
      throw new TypeError('paid_send_input_invalid');
    }
    // Only the read-only approval step can be repeated. Never retry a wallet request.
    async function approvePreview(allowRefresh) {
      const preview = await wallet.preparePaidWrite(request, { feeCeilingOs });
      let answer;
      try { answer = await approval(preview.content); } catch (cause) { throw new OperationError('paid_send_declined', 'the host approval failed; no permit was made', undefined, { cause }); }
      if (answer !== true) throw new OperationError('paid_send_declined', 'the host did not approve this paid send; no permit was made');
      if (stopRefuses(gate)) throw stoppedRefusal();
      let permit;
      try { permit = await wallet.authorizePaidWrite(preview.prepared, preview.content); } catch (error) {
        if (!allowRefresh || error?.code !== 'paid_approval_stale') throw error;
        if (stopRefuses(gate)) throw stoppedRefusal();
        return approvePreview(false);
      }
      if (stopRefuses(gate)) throw stoppedRefusal();
      return permit;
    }
    return approvePreview(true);
  };
}
