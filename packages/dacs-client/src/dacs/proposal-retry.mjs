// The planned request and the first request can ask for the same proposal under two different scopes.
// An unsigned scope reply schedules a read of the first request's result. Only a verified answer decides it.
import { canonicalize } from '@kynesyslabs/dacs';
import { delegatedCommandBody, routeEntries, savedCommandBody, stillUndecided } from './delegated-commands.mjs';
import { sessionRequestKey } from './seller-session-records.mjs';

function firstProposal(p, requestId, body) {
  const { route, payload } = body.body;
  if (!p.sellerRequests?.[sessionRequestKey(requestId)]?.scopeRefused || p.agreementBinding || p.proposalResult || p.agreement
    || body.scope.agreementHash !== p.planned?.plan?.agreementHash) return null;
  const entries = routeEntries(p, route);
  if (entries.length !== 2 || entries[0][0] !== requestId || entries.some(([, entry]) => entry.stage !== 'pending' || entry.answer)) return null;
  const [first, entry] = entries[1], record = p.sellerRequests[sessionRequestKey(first)];
  if (!record?.previousUndecided || record.answer || record.bodyB64 !== entry.bodyB64) return null;
  return canonicalize(savedCommandBody(entry)) === canonicalize(delegatedCommandBody(p, first, route, payload, null)) ? first : null;
}

/** Ask with the saved planned scope, or retry the matching first request after the scope wait. Reuse both request IDs. */
export async function askPlannedProposal(pipe, requestId, body, runCommand, reaskWait) {
  const p = pipe.holder.get().state.protocol, first = firstProposal(p, requestId, body);
  if (first === null) return runCommand(pipe, requestId);
  if (reaskWait(p, requestId) || reaskWait(p, first)) throw stillUndecided();
  try { return await runCommand(pipe, first); }
  catch (error) {
    // The seller may have bound this Agreement while the buyer waited.
    if (error?.code !== 'seller_command_answer_invalid' || error.details?.unsignedStatus !== 403) throw error;
    return runCommand(pipe, requestId);
  }
}
