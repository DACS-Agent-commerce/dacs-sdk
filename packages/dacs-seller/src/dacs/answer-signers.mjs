// Which of the seller key's roles signs each wire answer. A read answer and a refusal use the closed read-only role, one
// single-use signer per answer. A delegated refusal needs a final command answer or the journal's proof of suspension.
// Payment progress keeps its stop checks. Every other success on an effect or context route waits for the fence.
import { sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS, isReadRoute, rememberNetwork } from '@kynesyslabs/dacs/wire';
import { wireRefusalCheck } from './delegated-answer.mjs';

const REFUSAL_STATUS_MIN = 400;
const REFUSAL_STATUS_MAX = 599;
const isSuccess = (status) => status >= 200 && status <= 299;

/**
 * Builds the answer signer over `roles` (the seller key's roles: `claim`, `sign` and `readOnlyAnswerSigner`), the host's
 * `effectBoundary` built over `binding`, and `local()` (the current connection). Signing an answer creates nothing; the
 * returned `signAnswer` signs only through those roles.
 * `signAnswer({ request, status, text, live, assertUnexpired, evidence }, signWith)` picks one signer and resolves `signWith(signer)`: the
 * read-only role with purpose `read-answer` for a 2xx answer on a read route, the same role with purpose `refusal` for status 400 to
 * 599, or `delegated-refusal` when a delegated command's `evidence` (seller-key.mjs) is given with it, with purpose `payment-progress` for the fixed answer that a payment is in progress, once the boundary's checks passed, and
 * otherwise the effect role through `effectBoundary.signerFor` inside a `withFence` pass of its own. A stop refuses the answer to a payment claim, verified
 * or not, only while it lasts; the stop of any other effect answer is recorded as its suspension. `live()` is whether the progress
 * answer is still wanted. Before signing, `assertUnexpired()` checks the admitted payment's expiry and any required claim or
 * journal evidence. A refreshed suspension also checks its stored revision. Rejects with the role's refusal (whose `cause` is what `assertUnexpired` or `live` threw), the
 * boundary's, or `signWith`'s own error.
 */
export function createAnswerSigners({ roles, effectBoundary, binding, local }) {
  const network = rememberNetwork();
  const readOnly = (purpose, text, live, evidence) => roles.readOnlyAnswerSigner({ purpose, binding, local: local(), body: text, live, evidence });
  async function signAnswer({ request, status, text, live, assertUnexpired, evidence }, signWith) {
    if (isSuccess(status) && isReadRoute(request.path)) { network.assertSame(); return signWith(await readOnly('read-answer', text)); }
    if (status >= REFUSAL_STATUS_MIN && status <= REFUSAL_STATUS_MAX) {
      network.assertSame();
      const unexpired = wireRefusalCheck(request, status, text, () => { network.assertSame(); assertUnexpired(); return true; });
      return signWith(await (evidence === undefined ? readOnly('refusal', text, unexpired) : readOnly('delegated-refusal', text, unexpired, evidence)));
    }
    network.assertWrite();
    const op = { operationId: `answer-${sha256Hex(text)}`, lane: `job-${request.jobId}`, kind: 'wire-request', paidWrite: false, debitOs: null, approvalRef: null, k1Rev: null,
      pinVersion: binding.profile.pinVersion, resumesAfterStop: request.path === DACS_SELLER_HTTP_PATHS.payments };
    if (request.path === DACS_SELLER_HTTP_PATHS.payments && status === 200 && JSON.parse(text)?.result?.answer?.reason === 'payment_in_progress') {
      const current = await effectBoundary.checkPaymentProgress(op);
      return signWith(await readOnly('payment-progress', text, () => { network.assertSame(); return current() && live(); }));
    }
    const effectRole = { claim: roles.claim, sign: (bytes) => { network.assertWrite(); assertUnexpired(); return roles.sign(bytes); } };
    return effectBoundary.withFence(op, (held) => { network.assertWrite(); return signWith(effectBoundary.signerFor(held, effectRole)); });
  }
  return Object.freeze({ signAnswer });
}
