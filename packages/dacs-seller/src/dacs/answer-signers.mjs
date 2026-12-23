// Which of the seller key's roles signs each wire answer. A read answer and a refusal use the closed read-only role, one
// single-use signer per answer, so a re-held host still answers them. The key also admits exactly the delegated payment progress
// answer, with the stop checks intact. Every other success on an effect or context route waits for the fence.
import { sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS, isReadRoute } from '@kynesyslabs/dacs/wire';

const REFUSAL_STATUS_MIN = 400;
const REFUSAL_STATUS_MAX = 599;
const isSuccess = (status) => status >= 200 && status <= 299;

/**
 * Builds the answer signer over `roles` (the seller key's roles: `claim`, `sign` and `readOnlyAnswerSigner`), the host's
 * `effectBoundary` built over `binding`, and `local()` (the current connection). Signing an answer creates nothing; the
 * returned `signAnswer` signs only through those roles.
 * `signAnswer({ request, status, text, live }, signWith)` picks one signer and resolves `signWith(signer)`: the read-only role with
 * purpose `read-answer` for a 2xx answer on a read route, the same role with purpose `refusal` for status 400 to 599, with purpose
 * `payment-progress` for the fixed answer that a payment is in progress, once the boundary's checks passed, and otherwise the effect
 * role through `effectBoundary.signerFor` inside a `withFence` pass of its own. A stop refuses the answer to a payment claim, verified
 * or not, only while it lasts; the stop of any other effect answer is recorded as its suspension. `live()` is whether the progress
 * answer is still wanted. Rejects with the role's or the boundary's refusal, or with `signWith`'s own error.
 */
export function createAnswerSigners({ roles, effectBoundary, binding, local }) {
  const readOnly = (purpose, text) => roles.readOnlyAnswerSigner({ purpose, binding, local: local(), body: text });
  async function signAnswer({ request, status, text, live }, signWith) {
    if (isSuccess(status) && isReadRoute(request.path)) return signWith(await readOnly('read-answer', text));
    if (status >= REFUSAL_STATUS_MIN && status <= REFUSAL_STATUS_MAX) return signWith(await readOnly('refusal', text));
    const op = { operationId: `answer-${sha256Hex(text)}`, lane: `job-${request.jobId}`, kind: 'wire-request', paidWrite: false, debitOs: null, approvalRef: null, k1Rev: null,
      pinVersion: binding.profile.pinVersion, resumesAfterStop: request.path === DACS_SELLER_HTTP_PATHS.payments };
    if (request.path === DACS_SELLER_HTTP_PATHS.payments && status === 200 && JSON.parse(text)?.result?.answer?.reason === 'payment_in_progress') {
      const current = await effectBoundary.checkPaymentProgress(op);
      return signWith(await roles.readOnlyAnswerSigner({ purpose: 'payment-progress', binding, local: local(), body: text, live: () => current() && live() }));
    }
    return effectBoundary.withFence(op, (held) => signWith(effectBoundary.signerFor(held, roles)));
  }
  return Object.freeze({ signAnswer });
}
