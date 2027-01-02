// The steps of a price talk inside one request of the seller's HTTP handler. The handler keeps the signature and the write.
import { SellerTransportError } from '../seller-transport-auth.mjs';

const stopped = () => { throw new SellerTransportError('seller_stopped', 503); };

/** A talk host's routes: every route of `routes` without the proposal route at `proposals`. */
export function talkRoutes(routes, proposals) {
  const served = { ...routes };
  delete served[proposals];
  return served;
}

/** Refuses an entry request that carries one of the headers `names`, which belong to a later request. */
export function refuseScope(headers, names) {
  if (names.some(name => headers[name] !== undefined)) throw new SellerTransportError('session_scope_refused', 403);
}

/** Refuses to repeat a saved answer unless the deal is still there and `same(value)` finds it unchanged. */
export function sameDeal({ status, value }, same) {
  if (status !== 200 || !same(value)) throw new SellerTransportError('seller_source_unavailable', 503, { cause: status === 200 ? 'changed' : 'unavailable' });
}

/**
 * Runs one entry request. Returns its text and `check()`, which the handler calls again right before it writes the signed answer:
 * the talk must still be allowed, the request not past its end, and a command's own check must still pass. `opened()` names the
 * request the entry opened.
 */
export async function runEntry({ talkHost, now, command, input, opened }) {
  if (!talkHost.runtime.running()) stopped();
  const answer = await talkHost.runtime.entry(input, command), request = opened();
  if (answer?.status !== 200 || !request) stopped();
  const check = () => {
    if (!talkHost.talkAllowed(request.jobId)) stopped();
    if (now() >= request.expiresAt) throw new SellerTransportError('peer_expired', 408);
    command?.checkEntry();
  };
  check();
  return { text: answer.text, check };
}

/**
 * The wire outcome of a talk's commitment. The talk host makes this commitment, not the agent. It reads its own CREATE back before it
 * signs or sends anything, so a repeat never sends a second one. A refusal ends the attempt only when the saved talk shows that nothing
 * was signed or sent.
 */
export function dealOutcome(done, uncertain) {
  const base = { settle: true, retry: false, noEffect: false };
  if (done.ok) return { ...base, disposition: 'present', status: 200, value: done.value };
  return done.began ? { ...base, disposition: 'indeterminate', status: 503, value: uncertain }
    : { ...base, disposition: 'no-effect', status: 503, value: { error: 'seller_not_ready', message: String(done.code) }, noEffect: true };
}
