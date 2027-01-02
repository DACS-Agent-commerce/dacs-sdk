// The command rows of a delegated seller host that open the Agreement context, and the gates that tie a capability to the
// Agreement its buyer agreed. The context challenge and the context step are rebuilt only from what the session stored: the
// challenge scope the begin request froze and the identity presentation the identity step kept. The caller sends an empty
// payload. The proposal, commitment and payment rows hold read-only gates and the hook that binds the Agreement to the
// capability once the Base has retained it.
import { canonicalize, contentHash, identityBundleHash, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { readStopPredicate } from '../kill-switch.mjs';
import { DELEGATED_COMMAND_REFUSALS } from './seller-delegated-command.mjs';
import { delegatedSessionRows } from './seller-delegated-keys.mjs';
import { SellerTransportError, sellerContextScopeHash } from './seller-transport-auth.mjs';

const { refuse, isPlainObject } = delegatedSessionRows;
const { contextChallenge: CHALLENGE_PATH, context: CONTEXT_PATH } = DACS_SELLER_HTTP_PATHS;
const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

const scopeRefused = () => refuse('session_scope_refused', 403);
// The command refusal `code`, with its status and fixed text.
const refusal = (code) => Object.assign(new SellerTransportError(code, DELEGATED_COMMAND_REFUSALS[code].status), { message: DELEGATED_COMMAND_REFUSALS[code].message });
// The command refusal `code` as a Base outcome, stored and answered in place of the outcome it replaces.
const refusedOutcome = (code) => ({ status: DELEGATED_COMMAND_REFUSALS[code].status, text: canonicalize({ error: code, message: DELEGATED_COMMAND_REFUSALS[code].message }) });
// Refuses bad_request unless `payload` is a plain object with no own member; reads no member of it.
const assertEmptyPayload = (payload) => { if (!isPlainObject(payload) || Reflect.ownKeys(payload).length !== 0) refuse('bad_request', 400); };
// A context row's handler: the Base route, run once.
const runBase = async ({ run }) => { const { status, text } = await run(); return { status, text }; };
// The top-level `disposition` of a Base answer text, or null when the text is not a JSON object with a string `disposition`.
function dispositionOf(text) {
  try {
    const value = JSON.parse(text);
    return isPlainObject(value) && typeof value.disposition === 'string' ? value.disposition : null;
  } catch { return null; }
}
// The value of `bytes` when they are canonical strict UTF-8 JSON, else undefined.
function canonicalValue(bytes) {
  try {
    const text = STRICT_UTF8.decode(bytes), value = JSON.parse(text);
    return canonicalize(value) === text ? value : undefined;
  } catch { return undefined; }
}

/**
 * The context commands and the Agreement gates of a delegated host, over the host's own pieces: `context` its context route (its
 * `path` and `challengePath`), `wire`, `agent` (its `transportAgreementOf`), `listing`, `sessionStore` (sellerSessionStore, its
 * `readFrozenBegin`), `capabilityStore` (sellerCapabilityStore, its `readIdentityPresentation` and `bindDelegatedAgreement`), `lease`
 * the host lease, `admissionRecord(jobId)` the context admission reader and `endpointProof` the host's endpoint proof. Returns the
 * frozen rows createDelegatedCommand's `rows` takes:
 * - `contextChallenge` and `context`, each `{ path, shape, rebuild, handler }`: `shape` refuses bad_request (400) for a payload that is
 *   not `{}`; `rebuild` builds the Base body from the challenge scope the begin request froze and, for `context`, the stored identity
 *   presentation byte for byte, and refuses session_scope_refused (403) when either is missing or no longer agrees with the
 *   capability; `handler` runs the Base route once. `contextChallenge` also has `afterEffect`, which answers
 *   session_context_nonce_changed (409) in place of a challenge answered with another nonce than the one the session saved.
 * - `proposal: { precheck, afterEffect }`: `precheck` refuses session_context_required (409) unless the job's admission settled with
 *   the context this capability presented, and session_agreement_mismatch (409) for a proposal of another Agreement than the bound
 *   one; `afterEffect` binds the proposal's Agreement to the capability once the Base answered it complete and retains that same
 *   Agreement, and resolves with the outcome and the bound `agreementHash`; any other outcome passes unchanged.
 * - `commitment`, `commitmentSignature` and `payment`, each `{ precheck }`, which refuses session_agreement_unbound (409) while no
 *   Agreement is bound and session_agreement_mismatch (409) when the agent retains no Agreement or another one. The host mounts
 *   `commitmentSignature` only where it has the signature commitment row. A range seller's `commitment` also has
 *   `acceptedContextHash(hookCtx)`: the hash of the job's accepted context, under which its talk is saved.
 * Throws a TypeError when an argument is missing or the context route does not serve the two context paths.
 */
export function createContextCommandRows({ context, wire, agent, talkAllowed = jobId => agent.talkAllowed?.(jobId), listing, sessionStore, capabilityStore, lease, admissionRecord, endpointProof }) {
  if ([wire, listing, sessionStore, capabilityStore, lease, endpointProof].some((value) => value === undefined || value === null) || typeof admissionRecord !== 'function'
    || typeof agent?.transportAgreementOf !== 'function' || context?.path !== CONTEXT_PATH || context.challengePath !== CHALLENGE_PATH) {
    throw new TypeError('the context command rows need the host\'s context route, wire, agent, Listing, session and capability stores, lease, admission reader and endpoint proof');
  }
  // The challenge scope the begin row holding the job froze for the session's claim, refused unless its hash is the capability's.
  const frozenChallengeScope = ({ jobId, scope, session }) => {
    const frozen = sessionStore.readFrozenBegin({ seller: scope.seller, jobId, claim: session.claim, lease });
    if (frozen === null || sellerContextScopeHash(frozen.challengeScope) !== scope.contextScopeHash) scopeRefused();
    return frozen.challengeScope;
  };
  const savedNonce = ({ jobId, capabilityDigest }) => capabilityStore.readIdentityPresentation({ jobId, capabilityDigest, lease }).nonce;
  // The identity bundle the capability stores, refused unless its bytes have the capability's hash, are canonical and carry its nonce.
  const storedBundle = ({ jobId, scope, capabilityDigest }) => {
    const { presentationBytes, presentationHash, nonce } = capabilityStore.readIdentityPresentation({ jobId, capabilityDigest, lease });
    const bundle = canonicalValue(presentationBytes);
    if (presentationHash !== scope.identityPresentationHash || sha256Hex(presentationBytes) !== presentationHash || !isPlainObject(bundle)
      || bundle.sessionNonce !== nonce) scopeRefused();
    return bundle;
  };
  // The hash of the Agreement the agent retains for the job, read fresh, or null.
  const retainedHash = (jobId) => { const retained = agent.transportAgreementOf(jobId); return retained === null ? null : contentHash(retained); };

  const contextChallenge = Object.freeze({
    path: CHALLENGE_PATH,
    shape: assertEmptyPayload,
    rebuild: async (hookCtx) => {
      assertEmptyPayload(hookCtx.payload);
      const scope = frozenChallengeScope(hookCtx);
      return { wireBody: { scope }, agreementHash: sellerContextScopeHash(scope) };
    },
    handler: runBase,
    afterEffect: async (hookCtx, outcome) => {
      if (outcome.status !== 200) return outcome;
      return JSON.parse(outcome.text).sessionNonce === savedNonce(hookCtx) ? outcome : refusedOutcome('session_context_nonce_changed');
    },
  });
  const contextStep = Object.freeze({
    path: CONTEXT_PATH,
    shape: assertEmptyPayload,
    rebuild: async (hookCtx) => {
      assertEmptyPayload(hookCtx.payload);
      const scope = { ...frozenChallengeScope(hookCtx) }, bundle = storedBundle(hookCtx);
      scope.buyerBundleHash = identityBundleHash(bundle);
      return { wireBody: { scope, buyerIdentityBundle: bundle }, agreementHash: sellerContextScopeHash(scope) };
    },
    handler: runBase,
  });

  // A proposal passes once the Base settled the job's admission with the context this capability presented, and only for the
  // Agreement already bound, if one is.
  const settledContext = (hookCtx) => {
    const { jobId, scope } = hookCtx, record = admissionRecord(jobId);
    if (record?.state !== 'settled' || record.contextOutcome !== 'success' || record.nonce !== savedNonce(hookCtx) || record.presentationHash !== scope.identityPresentationHash
      || record.buyer !== scope.buyer || record.seller !== scope.seller || canonicalize(record.listingPin) !== canonicalize(scope.listingPin)) throw refusal('session_context_required');
    return record;
  };
  const proposalGate = async (hookCtx) => {
    settledContext(hookCtx);
    const { scope, agreementHash } = hookCtx;
    if (scope.agreementHash !== null && scope.agreementHash !== agreementHash) throw refusal('session_agreement_mismatch');
  };
  // Binds the signed proposal's Agreement once the Base answered it complete and retains that same Agreement; the outcome text is
  // returned as the Base wrote it.
  const bindOnComplete = async ({ jobId, capabilityDigest, generation, request }, outcome) => {
    const retained = retainedHash(jobId);
    if (outcome.status !== 200 || dispositionOf(outcome.text) !== 'complete' || retained === null || retained !== request.agreementHash) return outcome;
    const bound = capabilityStore.bindDelegatedAgreement({ jobId, capabilityDigest, agreementHash: retained, expectedGeneration: generation, lease });
    return { status: outcome.status, text: outcome.text, agreementHash: bound.agreementHash };
  };
  // A commitment or payment passes only for the bound Agreement, which the agent must still retain.
  const boundAgreement = async ({ jobId, scope }) => {
    if (scope.agreementHash === null) throw refusal('session_agreement_unbound');
    if (retainedHash(jobId) !== scope.agreementHash) throw refusal('session_agreement_mismatch');
  };

  // A command right names the challenge the session began with. A talk is saved under the whole accepted context, which also names the
  // buyer's identity. This gives that context's hash when the saved acceptance joins the two, and refuses otherwise.
  const acceptedContextHash = (hookCtx) => {
    const { jobId, scope } = hookCtx, record = settledContext(hookCtx), ledger = wire.store.challenges;
    const accepted = ledger?.acceptedForEntry?.({ jobId, buyer: scope.buyer, nonce: record.nonce,
      presentationHash: record.presentationHash, challengeScopeHash: scope.contextScopeHash }) === true && ledger.retained?.(record.nonce)?.accepted;
    if (!accepted || record.jobId !== jobId || sellerContextScopeHash({ ...frozenChallengeScope(hookCtx),
      buyerBundleHash: accepted.buyerBundleHash }) !== record.contextScopeHash) throw refusal('session_context_required');
    return record.contextScopeHash;
  };

  const entry = Object.freeze({
    path: DACS_SELLER_HTTP_PATHS.entry,
    shape: payload => { if (!delegatedSessionRows.exactKeys(payload, ['jobId'])) refuse('bad_request', 400); },
    rebuild(hookCtx) {
      const { jobId, payload } = hookCtx;
      if (payload.jobId !== jobId) scopeRefused();
      const agreementHash = acceptedContextHash(hookCtx);
      if (readStopPredicate(wire.stopped).stopped || readStopPredicate(() => talkAllowed(jobId) !== true).stopped) refuse('seller_stopped', 503);
      return { wireBody: { jobId }, agreementHash };
    },
    handler: runBase,
  });

  return Object.freeze({ ...(wire.range && { entry }), contextChallenge, context: contextStep, proposal: Object.freeze({ precheck: proposalGate, afterEffect: bindOnComplete }),
    commitment: Object.freeze({ precheck: boundAgreement, ...(wire.range && { acceptedContextHash }) }), commitmentSignature: Object.freeze({ precheck: boundAgreement }), payment: Object.freeze({ precheck: boundAgreement }) });
}
