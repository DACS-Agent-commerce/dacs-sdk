// The installed operator Agreement context provider: the seller's signed answer on its context route.
//
// A host passes `createAgreementContextResolver({ authority })` as `dacsProtocol.agreementContext`. The context step gives a resolver
// built here one way to reach the seller, `sendContext()`, which asks for the purchase's fixed context through the purchase's own
// authenticated seller session and stored request record. The resolver adds no transport, signer, retry or limit of its own: it
// checks that the seller's answer is present and echoes the scope and seller the purchase sent, and the plan step's consumer then
// checks the Agreement input itself (agreement-context-consumer.mjs).
import { canonicalize } from '@kynesyslabs/dacs';
import { OperationError } from '../client-errors.mjs';
import { RFQ_INPUT_KEYS, contextWireScope, exactKeys, isOperatorContextAuthority, markContextRefusal, same } from './agreement-context-consumer.mjs';
import { heldContextMembers, refusalAnswer } from './bootstrap-outcome.mjs';
import { isRecord } from './chain.mjs';
import { SellerRefusedError, SellerUnavailableError } from './seller-http.mjs';

// The resolve functions this module built: only those are given the context step's seller route.
const routeResolvers = new WeakSet();
// The transport's failure causes the resolver names, with what each says; any other cause is unavailable.
const FAILURE_REFUSALS = Object.freeze({
  'response-auth': ['agreement_context_unauthenticated', 'the seller\'s context answer did not authenticate'],
  oversized: ['agreement_context_oversized', 'the seller\'s context answer is over the response limit'],
  timeout: ['agreement_context_late', 'the seller\'s context answer did not arrive before the deadline'],
});

// Every refusal the resolver makes. The message starts with the code, because the plan step shows only the message.
const refuse = (code, detail, cause) => markContextRefusal(new OperationError(code, `${code}: ${detail}`, undefined, cause === undefined ? undefined : { cause }));

/**
 * Creates the operator Agreement context provider that asks the seller's context route. Returns the frozen `{ authority, resolve }`
 * that `createProtocolPurchases` takes as `dacsProtocol.agreementContext`. The context step sends a durable seller request through
 * the purchase's own seller session; nothing is sent again within a call, and no wallet message is signed. `authority` is the
 * operator's label: one lowercase line of at most 120 characters, with no default. Throws
 * TypeError('agreement_context_authority_invalid') for any other authority and TypeError('agreement context resolver option is not
 * accepted: <name>') for any other option. Construction reads, writes and sends nothing.
 */
export function createAgreementContextResolver({ authority, ...others } = {}) {
  const [other] = Object.keys(others);
  if (other !== undefined) throw new TypeError(`agreement context resolver option is not accepted: ${other}`);
  if (!isOperatorContextAuthority(authority)) throw new TypeError('agreement_context_authority_invalid');
  const resolve = (request, route) => resolveFromSeller(request, route);
  routeResolvers.add(resolve);
  return Object.freeze({ authority, resolve });
}

/** True only for an Agreement context whose `resolve` createAgreementContextResolver built: the context step gives only it the seller route. */
export const isAgreementContextRouteResolver = (config) => routeResolvers.has(config?.resolve);

// request: the purchase's `{ scope, buyerIdentityBundle }`, its scope with the local account and operation ids.
// The route carries sendContext and an optional purchase kind, which defaults to fixed.
async function resolveFromSeller(request, route) {
  const { wireScope, kind } = assertRequest(request, route);
  let answer;
  try {
    answer = await route.sendContext();
  } catch (error) {
    return sellerFailure(error, kind === 'rfq' || route.twoSided === true);
  }
  return checkedAnswer(answer, request.scope, wireScope, kind);
}

function assertRequest(request, route) {
  let wireScope, kind;
  try { canonicalize(request); kind = route?.kind; wireScope = contextWireScope(request.scope, kind, route?.twoSided); } catch { /* refused below */ }
  if (!wireScope || !exactKeys(request, ['buyerIdentityBundle', 'scope']) || !isRecord(request.buyerIdentityBundle) || typeof route?.sendContext !== 'function') {
    throw refuse('agreement_context_request_invalid', 'the plan step\'s request or seller route is malformed');
  }
  return { wireScope, kind };
}

// A refusal of the purchase's own (a host stop or a changed stored command) passes through unchanged.
function sellerFailure(error, twoSided) {
  if (error instanceof OperationError) throw error;
  if (error instanceof SellerRefusedError) {
    const answer = refusalAnswer(error, twoSided);
    if (answer) return answer;
    throw refuse('agreement_context_unavailable', 'the seller\'s refusal has no definite class', error);
  }
  const [code, detail] = (error instanceof SellerUnavailableError && FAILURE_REFUSALS[error.causeCode])
    || ['agreement_context_unavailable', 'the seller\'s context answer is unavailable'];
  throw refuse(code, detail, error);
}

// A present answer must echo the exact wire scope and job the purchase sent, from the seller the purchase names.
function checkedAnswer(answer, scope, wireScope, kind) {
  if (!isRecord(answer)) throw refuse('agreement_context_invalid', 'the seller\'s answer is not an object');
  if (heldContextMembers(answer).errorClass) return { disposition: 'rejected', reason: answer.reason, code: answer.code, errorClass: answer.errorClass };
  if (answer.disposition !== 'present' || !exactKeys(answer, ['disposition', 'value']) || !exactKeys(answer.value, ['input', 'scope']) || !isRecord(answer.value.input)) {
    throw refuse('agreement_context_invalid', 'the seller\'s answer is neither a present context nor a Vet refusal');
  }
  const { input } = answer.value;
  if (!same(answer.value.scope, wireScope) || input.jobId !== scope.jobId
    || (kind === 'rfq' && !exactKeys(input, RFQ_INPUT_KEYS))) {
    throw refuse('agreement_context_request_mismatch', 'the seller answered another scope or job');
  }
  if (input.seller?.identityBundle?.presentedBy !== scope.seller) throw refuse('agreement_context_seller_mismatch', 'the seller\'s answer names another seller');
  return { disposition: 'present', value: { input, scope } };
}
