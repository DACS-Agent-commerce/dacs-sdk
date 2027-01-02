import { canonicalize, isCanonicalJobId, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_LIMITS, DACS_SELLER_HTTP_PATHS, DACS_SELLER_SESSION_PATHS } from '@kynesyslabs/dacs/wire';
import { readStopPredicate } from '../kill-switch.mjs';
import { SellerTransportError } from './seller-transport-auth.mjs';
import { isHex64 } from './seller-saved-request.mjs';
import { twoSidedProfile } from './session-admission.mjs';

const REQUEST_ID = /^[A-Za-z0-9_-]{1,128}$/;
const HOLDING_BEGIN_SQL = 'SELECT * FROM seller_delegated_answers WHERE seller = ? AND jobId = ? AND route = ? AND job_hold = 1';
const refuse = (code, status) => { throw new SellerTransportError(code, status); };
const requestInvalid = () => refuse('seller_session_request_invalid', 400);
const conflict = () => refuse('seller_session_request_conflict', 409);
const isPlainObject = (value) => value !== null && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const exactKeys = (value, keys) => isPlainObject(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const isRequestId = (value) => typeof value === 'string' && REQUEST_ID.test(value);
const canonicalText = (value) => { try { return canonicalize(value); } catch { return requestInvalid(); } };
const path = DACS_SELLER_SESSION_PATHS.replies;
const unavailable = () => refuse('seller_session_answer_unavailable', 503);
const expired = () => refuse('seller_session_answer_expired', 408);
const questionMs = 10000;
const questionKeys = ['jobId', 'buyer', 'seller'];
const maxBytes = DACS_SELLER_HTTP_LIMITS.maxRequestBodyBytes;

// Keep the request and its private state together across a restart. No
// capability or delegation bytes are copied into the question.
function encode(rules, { requestId, requestHash }, entry) {
  const binding = sha256Hex(canonicalText({ rules, requestId, requestHash, entry }));
  return canonicalText({ ...entry, binding });
}

// The old writer stored either the question alone or a complete answered row.
// Neither format contained an expiry. A bound row missing just its binding is damaged.
function legacyQuestion(saved, question, row) {
  if (canonicalText(saved) !== row.body) return false;
  if (saved !== question && (!exactKeys(saved, ['question', 'answer', 'hash', 'taken'])
    || !isHex64(saved.hash) || typeof saved.taken !== 'boolean'
    || !exactKeys(saved.answer, ['to', 'status', 'body']) || saved.answer.to !== row.requestId
    || !isPlainObject(saved.answer.body))) return false;
  const keys = ['kind', ...questionKeys];
  if (question.kind === 'challenge') return exactKeys(question, [...keys, 'idempotencyKey']);
  return ['identity', 'record'].includes(question.kind) && exactKeys(question, [...keys, 'identityBundle', 'requirement'])
    && isPlainObject(question.identityBundle);
}

function admit(body, rawBody) {
  if (!exactKeys(body, ['requestId', 'jobId', 'capability', 'delegation', 'answer']) || !isCanonicalJobId(body.jobId)
    || !isRequestId(body.requestId) || !/.-reply-[1-9][0-9]*$/.test(body.requestId) || !Buffer.from(canonicalText(body)).equals(rawBody)) requestInvalid();
  const { answer } = body;
  if (answer === null) return;
  if (!exactKeys(answer, ['to', 'status', 'body']) || !isRequestId(answer.to) || !isPlainObject(answer.body)
    || Buffer.byteLength(canonicalText(answer.body)) > 61440) requestInvalid();
  if (answer.status !== 200 && !(Number.isInteger(answer.status) && answer.status >= 400 && answer.status <= 599
    && exactKeys(answer.body, ['error']) && typeof answer.body.error === 'string' && answer.body.error.length)) requestInvalid();
}

const binders = new WeakMap();

export function bindSellerReplies(handler, options) {
  const bind = binders.get(handler);
  if (!bind) throw new TypeError('seller replies handler required');
  return bind(options);
}

// The single row holds the last question and, once received, its answer.
// Only the canonical question goes on the wire.
export function createSellerReplies(options) {
  let bound = options?.internals ? options : null;
  const requireBound = () => {
    if (!bound) unavailable();
    return bound;
  };
  const requests = new Map(), questions = new Map();
  const time = () => {
    const at = requireBound().now();
    if (!Number.isSafeInteger(at) || at < 0) unavailable();
    return at;
  };
  // The wire tuple can be reconstructed. Only this job's own stored profile selects extra checks.
  const savedTwoSided = (db, jobId) => {
    const kept = db.prepare('SELECT profile FROM kit_purchase_profiles WHERE job = ?').get(jobId);
    if (!kept) return false;
    const profile = JSON.parse(kept.profile);
    if (!profile || canonicalize(profile) !== kept.profile) unavailable();
    return twoSidedProfile(profile);
  };
  const readRow = (jobId, buyer, seller) => {
    const { internals: { db, readSession }, wire } = requireBound();
    const begin = db.prepare(HOLDING_BEGIN_SQL).get(seller, jobId, DACS_SELLER_SESSION_PATHS.begin);
    if (!begin || (begin.buyer !== undefined && begin.buyer !== buyer)) conflict();
    const twoSided = savedTwoSided(db, jobId);
    const profile = wire.binding?.profile, policy = wire.policyDigest;
    if (twoSided && (typeof readSession !== 'function' || !isPlainObject(profile) || typeof wire.tuple !== 'function'
      || (policy !== null && !isHex64(policy)))) unavailable();
    if (twoSided && (begin.buyer !== buyer || !isRequestId(begin.requestId) || !isHex64(begin.bodyHash)
      || !isHex64(begin.scopeHash) || typeof begin.claim !== 'string' || !begin.claim)) conflict();
    const session = readSession?.(jobId);
    if (twoSided && (!Number.isSafeInteger(session?.generation) || session.generation < 0
      || !Number.isSafeInteger(session.expiresAt) || session.scope?.jobId !== jobId)) conflict();
    if (readSession && (session?.status !== 'live' || session.claim !== begin.claim || session.scope.buyer !== buyer
      || session.scope.seller !== seller || session.expiresAt <= time())) conflict();
    const purchase = wire.tuple?.(jobId);
    if (twoSided && purchase !== null && !isPlainObject(purchase)) unavailable();
    const rules = sha256Hex(canonicalText({
      begin: begin.bodyHash ?? null, scope: begin.scopeHash ?? null, claim: begin.claim ?? null, generation: session?.generation ?? null,
      profile: profile ?? null, purchase: purchase ?? null, policy: policy ?? null,
    }));
    const row = db.prepare('SELECT * FROM seller_replies WHERE jobId = ?').get(jobId);
    if (!row) return { begin, rules, twoSided };
    const { binding, ...saved } = JSON.parse(row.body);
    const question = saved.question ?? saved;
    if (question.jobId !== jobId || question.buyer !== buyer || question.seller !== seller
      || row.requestId !== begin.requestId + '-reply-' + row.requestId.split('-').at(-1) || row.status !== 200) conflict();
    const reply = saved.answer ? saved : null;
    if (reply && reply.answer.to !== row.requestId) conflict();
    const text = canonicalText(question);
    // Older rows can replay the question but cannot prove an answer window or rules.
    if (binding === undefined) {
      if (twoSided && !legacyQuestion(saved, question, row)) conflict();
      return { begin, row, text };
    }
    if (!Number.isSafeInteger(saved.expiresAt) || encode(rules, row, saved) !== row.body) conflict();
    return { begin, rules, row, saved, reply, text, twoSided };
  };
  const update = ({ row, rules }, entry) => {
    const result = requireBound().internals.db.prepare('UPDATE seller_replies SET body = ? WHERE jobId = ? AND requestId = ? AND body = ?')
      .run(encode(rules, row, entry), row.jobId, row.requestId, row.body);
    if (result.changes !== 1) conflict();
  };
  const checkOpen = () => { if (readStopPredicate(requireBound().wire.stopped).stopped) refuse('seller_stopped', 503); };

  const meet = (jobId) => {
    const request = requests.get(jobId), question = questions.get(jobId);
    if (!question) return;
    let committedRules, closeOnFailure = false;
    try {
      checkOpen();
      if (request && (question.buyer !== request.buyer || question.seller !== request.seller)) conflict();
      const { internals: { db, transaction, assertLease }, hostLease } = requireBound();
      const answer = transaction(() => {
        assertLease(hostLease);
        closeOnFailure = request?.twoSided;
        const state = readRow(jobId, question.buyer, question.seller);
        const { row, rules, reply, text } = state;
        if (state.twoSided) closeOnFailure = true;
        if (!rules || (question.rules && question.rules !== rules)) conflict();
        if (state.twoSided) committedRules = rules;
        else question.rules = rules;
        if (reply && !reply.taken && text === question.text) {
          update(state, { ...reply, taken: true });
          return reply.answer;
        }
        if (!request) return;
        // A stale poll or a rolled-back insert can be retried with the same question.
        closeOnFailure = false;
        if (request.rules !== rules || request.previous !== row?.requestId || (reply && request.requestHash !== reply.hash)) conflict();
        if (time() >= question.expiresAt) {
          if (state.twoSided) return null;
          expired();
        }
        const body = encode(rules, request, { question: JSON.parse(question.text), expiresAt: question.expiresAt });
        const result = db.prepare('INSERT OR REPLACE INTO seller_replies VALUES (?, ?, ?, 200, ?)').run(jobId, request.requestId, request.requestHash, body);
        if (result.changes !== 1) conflict();
      });
      // An unseen expiry ends the question. The poll can still take a fresh one.
      if (answer === null) return question.finish();
      if (committedRules) question.rules = committedRules;
      if (answer) question.finish(answer);
      else request?.finish(question.text);
    } catch (error) {
      if (request) request.fail(error);
      if (!request || closeOnFailure) question.finish();
    }
  };

  const ask = (kind) => async (input, { signal } = {}) => {
    requireBound();
    const keys = kind === 'challenge' ? [...questionKeys, 'idempotencyKey'] : [...questionKeys, 'identityBundle', 'requirement'];
    if (!exactKeys(input, keys) || signal?.aborted) unavailable();
    const { jobId, buyer, seller } = input, text = canonicalize({ kind, ...input });
    const pending = questions.get(jobId);
    if (Buffer.byteLength(text) > maxBytes || (pending && pending.text !== text)) unavailable();
    return new Promise((resolve, reject) => {
      // One question, timeout and transactional take. Each caller can leave independently.
      const waiters = pending?.waiters ?? new Set();
      const cancel = () => settle();
      function settle(answer) {
        signal?.removeEventListener('abort', cancel);
        waiters.delete(settle);
        if (!waiters.size) {
          clearTimeout(question.timer);
          questions.delete(jobId);
        }
        if (answer?.status === 200) resolve(structuredClone(answer.body));
        else reject(new Error('buyer answer unavailable'));
      }
      const finish = answer => { for (const waiter of waiters) waiter(answer); };
      const question = pending ?? { buyer, seller, text, waiters, finish, expiresAt: time() + questionMs, timer: setTimeout(finish, questionMs) };
      waiters.add(settle);
      signal?.addEventListener('abort', cancel, { once: true });
      if (!pending) {
        questions.set(jobId, question);
        meet(jobId);
      }
    });
  };

  const wait = (request, signal) => new Promise((resolve, reject) => {
    const { jobId } = request;
    requests.get(jobId)?.finish();
    const cancel = () => finish(null);
    const timer = setTimeout(() => finish(), 5000);
    function finish(text = canonicalize({ kind: 'none', jobId }), error) {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      requests.delete(jobId);
      if (text === null) reject(error);
      else resolve(text);
    }
    requests.set(jobId, { ...request, finish, fail: (error) => finish(null, error) });
    signal?.addEventListener('abort', cancel, { once: true });
    meet(jobId);
  });

  const handle = async ({ body, rawBody, signal }) => {
    const { internals, capabilityStore, hostLease, wire, publicEndpoint, now } = requireBound();
    const { transaction } = internals;
    checkOpen();
    admit(body, rawBody);
    const { jobId, requestId, capability, delegation, answer } = body, requestHash = sha256Hex(rawBody);
    const gate = capabilityStore.requireDelegatedCapability({ capability, delegation, requestId, route: DACS_SELLER_HTTP_PATHS.context,
      bodyHash: requestHash, now: now(), lease: hostLease });
    if (gate.jobId !== jobId) conflict();
    const { buyer, seller } = gate.scope;
    if (signal?.aborted) unavailable();
    const { row, rules, text: prior, twoSided } = transaction(() => {
      const state = readRow(jobId, buyer, seller);
      const { begin, row: saved, reply } = state;
      if (saved?.requestId === requestId) {
        if (saved.requestHash !== requestHash) conflict();
        return state;
      }
      if ((answer?.to ?? null) !== (saved?.requestId ?? null)) conflict();
      const next = saved ? Number(saved.requestId.split('-').at(-1)) + 1 : 1;
      if (!Number.isSafeInteger(next) || requestId !== `${begin.requestId}-reply-${next}`) conflict();
      if (!answer && requests.has(jobId) && state.twoSided) conflict();
      if (answer) {
        if (!state.saved || requests.has(jobId) || (reply && reply.hash !== requestHash)) conflict();
        if (!reply) {
          const at = time();
          // A late answer is never used. While a two-sided purchase has a new question open, the request only fetches that question.
          // A person's approval can take longer than one question lasts, and the buyer cannot take back a saved answer.
          if (at >= state.saved.expiresAt) {
            if (!state.twoSided || !questions.has(jobId)) expired();
          } else {
            if (at < state.saved.expiresAt - questionMs) unavailable();
            update(state, { ...state.saved, answer, hash: requestHash, taken: false });
          }
        }
      }
      return state;
    });
    const replay = row?.requestId === requestId;
    const text = replay ? prior : await wait({ jobId, buyer, seller, requestId, requestHash, rules, twoSided, previous: row?.requestId }, signal);
    const status = replay ? row.status : 200, bodyBytes = Buffer.from(text);
    const { signSessionAnswer } = await import('./seller-session-answer.mjs');
    checkOpen();
    internals.assertLease(hostLease);
    // A seller with a price range signs inside the scope of the buyer's delegation.
    const parties = wire?.range ? wire.bootstrap?.enter(Buffer.from(canonicalize({ delegation }), 'utf8').toString('base64url'), path) : null;
    try {
      const proofHeader = await signSessionAnswer({ wire, publicEndpoint, path, requestId, requestBytes: rawBody, status, bodyBytes, jobId, buyer, now });
      return { status, bodyBytes, proofHeader };
    } finally { parties?.end(); }
  };

  const handler = async (input) => {
    const { capabilityStore, messageLimit } = requireBound();
    const { body: { capability, jobId }, connection } = input;
    const digest = typeof capability === 'string' ? sha256Hex(Buffer.from(capability)) : null;
    if (!messageLimit) unavailable();
    const message = messageLimit.enter({ connection, jobId, opens: (id) => capabilityStore.readCapabilityJob(digest)?.jobId === id });
    let status = 503;
    try {
      const result = await handle(input);
      status = result.status;
      return result;
    } catch (error) {
      if (error?.status < 500 || error?.code === 'seller_stopped') { status = error.status; throw error; }
      // The buyer's answer names no cause. The operator's line takes the cause's known code from here (createRefusalDiagnostics).
      throw Object.assign(new SellerTransportError('seller_session_answer_unavailable', 503, { cause: error }), { keepsAnswer: true });
    } finally { message.answered(status); }
  };

  const counterparty = Object.freeze({ issueChallenge: ask('challenge'), evaluate: ask('identity'), readRecord: ask('record') });
  const result = Object.freeze({ handler, counterparty });
  binders.set(handler, (next) => {
    if (bound) throw new TypeError('seller replies already bound');
    if (!next?.internals) throw new TypeError('seller replies options required');
    bound = next;
    return result;
  });
  return result;
}
