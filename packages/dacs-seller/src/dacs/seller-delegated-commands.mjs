// The command mount of a delegated seller host (one started with `delegatedSessions`). Such a host serves its Base routes only to
// a dispatched command: a direct request to a Base path is refused, and `POST /dacs/v1/sessions/commands` hands the admitted
// command to the host's `command` function, which may dispatch it to one mapped Base path once, through a one-use grant that only
// this closure makes, spends and reads. The command signs the Base answer through `signCommandAnswer`, which signs only a request
// the dispatched Base route opened, and the mount writes what the command returns.
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS, DACS_SELLER_HTTP_HEADER, DACS_SELLER_HTTP_LIMITS, openWireEnvelope, wireRequestHash } from '@kynesyslabs/dacs/wire';
import { DELEGATED_COMMAND_ROUTES } from './seller-delegated-capabilities.mjs';
import { delegatedSessionRows } from './seller-delegated-keys.mjs';
import { SellerTransportError } from './seller-transport-auth.mjs';
import { twoSidedProfile } from './session-admission.mjs';
import { checkStoredSuspension } from './stored-payment-suspension.mjs';

const { refuse, isPlainObject, exactKeys } = delegatedSessionRows;

/** The path of the delegated command mount. */
export const DELEGATED_COMMANDS_PATH = '/dacs/v1/sessions/commands';
/** The longest `x-dacs-derived-request` header a command answer may carry, in characters; the envelope inside keeps the wire's own limit. */
export const SELLER_DERIVED_REQUEST_HEADER_MAX_LENGTH = 8192;
/** The header, with the value `1`, that makes a payment command a lookup of what the seller stored for it (carryReplayOnly). */
export const REPLAY_ONLY_HEADER = 'x-dacs-replay-only';
const DERIVED_REQUEST_HEADER = 'x-dacs-derived-request';
const ANSWER_KEYS = ['status', 'text', 'derivedHeader', 'peerHeader'];
const SESSION_ANSWER_HEADER = 'x-dacs-session-answer';
// The answer of a late payment report, which no session key signed a request for: it carries the seller's session proof alone.
const LATE_ANSWER_KEYS = ['status', 'text', 'sessionAnswer'];
const isLateAnswer = (result) => exactKeys(result, LATE_ANSWER_KEYS) && result.status === 200 && typeof result.text === 'string'
  && Buffer.byteLength(result.text) <= DACS_SELLER_HTTP_LIMITS.maxResponseBodyBytes
  && typeof result.sessionAnswer === 'string' && result.sessionAnswer.length <= DACS_SELLER_HTTP_LIMITS.maxHeaderLength;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

const identityRequired = () => refuse('seller_session_identity_required', 403);
/** Whether a command request's `headers` ask for a lookup only. Any value of the header but `1` is refused bad_request (400). */
export function carryReplayOnly(headers) {
  const value = headers[REPLAY_ONLY_HEADER];
  return value === undefined ? false : value === '1' || refuse('bad_request', 400);
}
const responseOpen = (res) => () => { if (res.destroyed || res.writableEnded) refuse('response_closed', 503); };
// The value `text` is the canonical JSON of, or undefined when it is not canonical JSON.
const canonicalValue = (text) => { try { const value = JSON.parse(text); return canonicalize(value) === text ? value : undefined; } catch { return undefined; } };
// True when `derivedHeader` is the strict unpadded base64url of the canonical `{ envelope: { payload, signature, delegation }, request }`
// within its limit, `text` is the canonical `{ request, result }`, and both carry the same request.
function derivedProofMatches(derivedHeader, text) {
  if (typeof derivedHeader !== 'string' || derivedHeader.length > SELLER_DERIVED_REQUEST_HEADER_MAX_LENGTH || !BASE64URL.test(derivedHeader)) return false;
  const bytes = Buffer.from(derivedHeader, 'base64url');
  if (bytes.toString('base64url') !== derivedHeader) return false;
  let proof;
  try { proof = canonicalValue(STRICT_UTF8.decode(bytes)); } catch { return false; }
  const answer = canonicalValue(text);
  return exactKeys(proof, ['envelope', 'request']) && exactKeys(proof.envelope, ['payload', 'signature', 'delegation']) && exactKeys(answer, ['request', 'result'])
    && canonicalize(proof.request) === canonicalize(answer.request);
}
// True when `result` is a command answer the mount may write: a status, a text within the response limit, a peer header within the
// header limit and a derived proof that matches the text, plus, only on a replay, an `answerPass` with a function `send`.
function writableAnswer(result, freshPass) {
  const replay = isPlainObject(result) && Object.hasOwn(result, 'answerPass');
  return exactKeys(result, replay ? [...ANSWER_KEYS, 'answerPass'] : ANSWER_KEYS) && Number.isSafeInteger(result.status) && result.status >= 200 && result.status <= 599
    && typeof result.text === 'string' && Buffer.byteLength(result.text) <= DACS_SELLER_HTTP_LIMITS.maxResponseBodyBytes
    && typeof result.peerHeader === 'string' && result.peerHeader.length > 0 && result.peerHeader.length <= DACS_SELLER_HTTP_LIMITS.maxHeaderLength
    && derivedProofMatches(result.derivedHeader, result.text) && (!replay || (typeof result.answerPass?.send === 'function' && freshPass === null));
}

/**
 * Builds the command mount of one delegated host's HTTP handler (seller-http.mjs createSellerHttpHandler), which passes its own
 * pieces: `delegatedCommands` is `{ command, handlers }`, `wire` and `agent` the handler's, `auth` its wire authenticator,
 * `runBaseRoute({ path, header, rawBody, body, request, onOpened })` runs a Base route as a direct request would and resolves with its
 * unsigned answer `{ status, text, creditOk, pass }`, `assertAnswerable(res, request)` is a co-signature pass's recheck, `write(res,
 * status, headers, text)` writes an answer and `refuseUnsigned(res, error)` writes a refusal. `command` is null (every command is
 * refused) or `command(ctx)`, resolving with `{ status, text, derivedHeader, peerHeader }` and, on a replayed answer that carries the
 * Agreement co-signature, `answerPass`; for a payment reported after its session ended it resolves with `{ status, text, sessionAnswer }`,
 * written with that proof and neither of the two headers. `handlers` maps delegated Base paths to `handler(ctx) -> { status, text }`. Returns a frozen
 * `{ admitDelegatedBasePath({ path, dispatch }), serve(res, rawBody, body, { explicitResumeScope, replayOnly }) }`: the first refuses
 * a Base path unless `dispatch` is the spent grant of that path, and the second answers one admitted command, whose frozen context is
 * `{ rawBody, body, wire, agent, dispatchSellerCommand, signCommandAnswer, explicitResumeScope }` (the request's decoded scope
 * pointer, or null). A lookup's context also has `replayOnly: true`. `lookupAnswer` reuses an unexpired stored proof,
 * signing the answer again only when the proof is absent or expired. `routes`
 * (default `DELEGATED_COMMAND_ROUTES`) lists the Base paths a handler may serve and a command may dispatch to. Throws a TypeError for
 * a malformed `delegatedCommands`.
 */
export function createDelegatedCommands({ delegatedCommands, wire, agent, auth, runBaseRoute, assertAnswerable, write, refuseUnsigned, routes = DELEGATED_COMMAND_ROUTES }) {
  const { command, handlers: given } = exactKeys(delegatedCommands, ['command', 'handlers']) ? delegatedCommands : {};
  if ((command !== null && typeof command !== 'function') || !isPlainObject(given)
    || !Object.entries(given).every(([path, handler]) => routes.includes(path) && typeof handler === 'function')) {
    throw new TypeError('delegatedCommands is { command, handlers }: command null or a function, handlers a plain record of delegated Base paths to functions');
  }
  const handlers = Object.freeze(Object.assign(Object.create(null), given));
  // grant -> { path, jobId, requestId, spent }; opened request -> { path, header, signed, status, creditOk }; opened request -> the
  // co-signature pass its answer carries, until its request signs it.
  const grants = new WeakMap(), spentGrants = new WeakSet(), openedRequests = new WeakMap(), passes = new WeakMap();

  const admitDelegatedBasePath = ({ path, dispatch }) => { if (!spentGrants.has(dispatch) || dispatch.path !== path) identityRequired(); };
  const openCommandDispatch = ({ path, jobId, requestId }) => {
    if (!routes.includes(path)) identityRequired();
    const grant = Object.freeze(Object.create(null));
    grants.set(grant, { path, jobId, requestId, spent: false });
    return grant;
  };
  // Spends `grant` once, for its own path, job and request ID, which the command body and the signed request must name too.
  const spendGrant = ({ grant, path, jobId, requestId, boundRequestId, request }) => {
    const record = grants.get(grant);
    if (record === undefined || record.spent || record.path !== path || record.jobId !== jobId || record.requestId !== requestId || requestId !== boundRequestId
      || request?.payload?.path !== record.path || request.payload.jobId !== record.jobId) identityRequired();
    record.spent = true;
    spentGrants.add(record);
    return record;
  };
  // Registers the request a dispatched route opened, before its answer is written; the returned settle records that answer once.
  const recordOpened = ({ record, openedRequest, header }) => {
    const opened = { path: record.path, header, signed: false, status: null, creditOk: false };
    openedRequests.set(openedRequest, opened);
    let settled = false;
    return ({ status, creditOk }) => {
      if (settled) throw new Error('an opened request is settled once');
      settled = true;
      Object.assign(opened, { status, creditOk });
    };
  };
  // The canonical base64url of the signed request envelope, as the wire reads it from its header, and the request that header holds;
  // an envelope that is not canonical JSON, or is over the header limit, is refused.
  const encodeEnvelope = (request) => {
    let header;
    try { header = Buffer.from(canonicalize(request), 'utf8').toString('base64url'); } catch { identityRequired(); }
    if (header.length > DACS_SELLER_HTTP_LIMITS.maxHeaderLength) identityRequired();
    return { header, checked: JSON.parse(Buffer.from(header, 'base64url').toString('utf8')) };
  };

  // One request's dispatch: at most once, and only after its grant is spent; the handler's `run()` reaches the Base route once.
  const dispatchSellerCommand = async (state, boundRequestId, { path, jobId, requestId, body, wire: commandWire, agent: commandAgent, request, command }) => {
    if (state.dispatched) identityRequired();
    state.dispatched = true;
    // The request is read once: the grant is checked against the encoded copy that the Base route then receives.
    const { header, checked } = encodeEnvelope(request);
    const record = spendGrant({ grant: openCommandDispatch({ path, jobId, requestId }), path, jobId, requestId, boundRequestId, request: checked });
    admitDelegatedBasePath({ path, dispatch: record });
    const handler = handlers[path] ?? identityRequired();
    const rawBody = Buffer.from(canonicalize(body), 'utf8');
    let ran = false;
    const run = async () => {
      if (ran) identityRequired();
      ran = true;
      let settle = null;
      const answer = await runBaseRoute({ path, header, rawBody, body, request: checked.payload, ...(command && { command }), onOpened: (openedRequest) => {
        if (state.openedRequest !== null) throw new Error('a dispatched route opens one request');
        state.openedRequest = openedRequest;
        settle = recordOpened({ record, openedRequest, header });
      } });
      settle?.({ status: answer.status, creditOk: answer.creditOk });
      if (state.openedRequest !== null && answer.pass !== null) passes.set(state.openedRequest, answer.pass);
      return { status: answer.status, text: answer.text };
    };
    const { status, text } = await handler(Object.freeze({ path, body, rawBody, header, wire: commandWire, agent: commandAgent, encode: auth.encode, run }));
    return { status, text, openedRequest: state.openedRequest };
  };

  // Signs the final answer of this request's one opened request, once; a 200 only when its route's credit check passed. A final refusal
  // (`refusal`, seller-delegated-command.mjs) is signed under the command's capability and with the `contextScopeHash` of its verified
  // scope; one stored before (`refusal` has its row's `derivedHeader` and `peerHeader` too) is signed for its archived request, as a
  // lookup's answer is.
  const signCommandAnswer = async (state, body, { openedRequest, status, text, refusal }) => {
    const { contextScopeHash, ...stored } = refusal ?? {};
    const evidence = refusal === undefined ? undefined : { capabilityDigest: sha256Hex(body.capability), contextScopeHash };
    if (refusal !== undefined && openedRequest === undefined) return (await lookupAnswer(body, { status, text, ...stored }, evidence)).peerHeader;
    const opened = openedRequests.get(openedRequest);
    if (openedRequest !== state.openedRequest || opened === undefined || opened.signed || openedRequest.path !== opened.path
      || (status === 200 && (opened.status !== 200 || !opened.creditOk))) identityRequired();
    opened.signed = true;
    if (typeof text !== 'string' || Buffer.byteLength(text) > DACS_SELLER_HTTP_LIMITS.maxResponseBodyBytes) refuse('seller_response_too_large', 503);
    state.freshPass = passes.get(openedRequest) ?? null;
    passes.delete(openedRequest);
    // The answer signer reads the job's parties from the request's bootstrap scope, as the route did.
    const scope = wire.bootstrap?.enter(opened.header, opened.path);
    try { return await auth.sign(openedRequest, status, text, evidence); } finally { scope?.end(); }
  };

  // Authenticate the archived request on its own route and check any stored response proof.
  // Reuse a current proof. For a missing or expired proof, sign the same answer for that request
  // even after the request expires, passing the key's evidence for a stored final refusal.
  // Neither the request nor any CREATE is signed again.
  const lookupAnswer = async (body, result, evidence, refresh = false) => {
    const { envelope, request } = JSON.parse(Buffer.from(result.derivedHeader, 'base64url').toString('utf8'));
    const { header } = encodeEnvelope(envelope), scope = wire.bootstrap?.enter(header, body.body.route);
    try {
      const context = { binding: wire.binding, local: wire.local(), purchaseProfile: wire.tuple(body.scope.jobId) };
      const { payload } = await openWireEnvelope(header, 'request', { ...context, principal: body.scope.buyer, requireDelegation: true });
      if (payload.path !== body.body.route || payload.jobId !== body.scope.jobId || payload.seller !== wire.signer.claim
        || canonicalize(JSON.parse(result.text).request) !== canonicalize(request)) identityRequired();
      if (result.peerHeader !== null) {
        const { payload: proof } = await openWireEnvelope(result.peerHeader, 'response', { ...context, principal: wire.signer.claim });
        const expected = { ...payload, kind: 'response', bodyHash: sha256Hex(result.text), expiresAt: proof.expiresAt, requestHash: wireRequestHash(payload), status: result.status };
        if (canonicalize(proof) !== canonicalize(expected)) identityRequired();
        if (proof.expiresAt > wire.now()) return result;
      }
      if (refresh && canonicalize(wire.store.challenges.purchaseProfile(payload.jobId)) !== canonicalize(payload.profile)) identityRequired();
      checkStoredSuspension(result, payload);
      return { ...result, peerHeader: await auth.sign(payload, result.status, result.text, evidence) };
    } finally { scope?.end(); }
  };

  // A read can time out while opening the request, checking its endpoint proof or signing the answer.
  // None of those failures establishes an outcome for the buyer.
  const unsignedFailure = (res, error) => {
    const timedOut = SellerTransportError.isAuthorityTimeout(error);
    return refuseUnsigned(res, timedOut ? new SellerTransportError('operation_uncertain', 503, { cause: error }) : error);
  };

  // Writes `result` once: directly, or inside the co-signature pass it carries (a replay's `answerPass`, or the fresh answer's pass
  // its signature took). A pass that refuses, or resolves without writing, gets only its refusal written.
  const writeAnswer = async (res, result, state) => {
    const proof = isLateAnswer(result) ? { [SESSION_ANSWER_HEADER]: result.sessionAnswer } : { [DACS_SELLER_HTTP_HEADER]: result.peerHeader, [DERIVED_REQUEST_HEADER]: result.derivedHeader };
    const headers = { 'content-type': 'application/json', 'cache-control': 'no-store', ...proof };
    const pass = result.answerPass ?? state.freshPass;
    if (pass === null) return write(res, result.status, headers, result.text);
    let written = false;
    const recheck = result.answerPass === undefined ? assertAnswerable(res, state.openedRequest) : responseOpen(res);
    try {
      await pass.send({ recheck, write: () => { write(res, result.status, headers, result.text); written = true; } });
      if (!written) refuse('operation_uncertain', 503);
    } catch (error) {
      if (!written) await unsignedFailure(res, error);
    }
  };

  // Answers one admitted command. An answer that fails the mount's checks is withheld: the connection closes with nothing written.
  const serve = async (res, rawBody, body, { explicitResumeScope, replayOnly, shareCommand }) => {
    const state = { dispatched: false, openedRequest: null, freshPass: null };
    let result;
    try {
      if (command === null) identityRequired();
      result = await command(Object.freeze({ rawBody, body, wire, agent, ...(shareCommand && { shareCommand }),
        dispatchSellerCommand: (input) => dispatchSellerCommand(state, body.requestId, input),
        signCommandAnswer: (input) => signCommandAnswer(state, body, input), explicitResumeScope, ...(replayOnly ? { replayOnly } : {}) }));
      const stored = result;
      if (replayOnly) result = await lookupAnswer(body, stored);
      else if (stored.peerHeader === null && stored.derivedHeader && body.body.route === DACS_SELLER_HTTP_PATHS.payments
        && twoSidedProfile(wire.store.challenges.purchaseProfile(body.scope.jobId))) {
        result = await lookupAnswer(body, stored, undefined, true);
      }
      checkStoredSuspension(stored);
    } catch (error) {
      return await unsignedFailure(res, error?.code === 'session_scope_refused' ? new SellerTransportError(error.code, 403) : error);
    }
    if (!isLateAnswer(result) && !writableAnswer(result, state.freshPass)) return res.destroy();
    return await writeAnswer(res, result, state);
  };

  return Object.freeze({ admitDelegatedBasePath, serve });
}
