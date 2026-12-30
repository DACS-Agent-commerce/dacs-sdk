// The checks behind the buyer's stored seller session requests (protocol-purchases.mjs, createSellerRequestRecords).
// A session request is stored in the purchase row under `session:<requestId>`, as the canonical JSON bytes of its body.
// After the caller has authenticated the seller's answer it may store an answer snapshot beside the request: the status,
// the response bytes and only the proof headers of that route. A later start of the same ID returns the snapshot and
// sends nothing.
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_HEADER, DACS_SELLER_HTTP_LIMITS, DACS_SELLER_HTTP_PATHS, DACS_SELLER_SESSION_PATHS } from '@kynesyslabs/dacs/wire';
import { OperationError } from '../client-errors.mjs';
import { isRecord } from './chain.mjs';

const SESSION_KEY_PREFIX = 'session:';
/** The record key of the seller session request with `requestId`. */
export const sessionRequestKey = (requestId) => `${SESSION_KEY_PREFIX}${requestId}`;
/** The seller's request ID rule: 1 to 128 ASCII letters, digits, `_` or `-`. */
const REQUEST_ID = /^[A-Za-z0-9_-]{1,128}$/;
const MAX_REQUEST_BYTES = DACS_SELLER_HTTP_LIMITS.maxRequestBodyBytes;
/** The most session requests one purchase keeps after combining superseded payment progress checks. */
const MAX_SESSION_RECORDS = 1024;
/** The most characters of stored session strings one purchase keeps, so its row stays readable. */
const SESSION_RECORDS_MAX_BYTES = 16 * 1024 * 1024;
const MAX_ANSWER_BODY_B64 = Math.ceil(DACS_SELLER_HTTP_LIMITS.maxResponseBodyBytes / 3) * 4;
const MIN_STATUS = 200;
const MAX_STATUS = 599;
/** A derived request header nests a whole wire envelope header, so it gets twice the envelope's bound. */
const DERIVED_HEADER_MAX_BYTES = 8192;
const SESSION_ANSWER_HEADER = 'x-dacs-session-answer';
const DERIVED_REQUEST_HEADER = 'x-dacs-derived-request';
const ANSWER_NAMES = ['bodyB64', 'hash', 'headers', 'status'];
const answerProof = Object.freeze({ [SESSION_ANSWER_HEADER]: { maxBytes: DACS_SELLER_HTTP_LIMITS.maxHeaderLength } });
// The proof headers an answer keeps, by route, with each value's UTF-8 byte bound and grammar.
const RETAINED_HEADERS = Object.freeze({
  [DACS_SELLER_SESSION_PATHS.begin]: answerProof,
  [DACS_SELLER_SESSION_PATHS.bootstrap]: answerProof,
  [DACS_SELLER_SESSION_PATHS.identity]: answerProof,
  [DACS_SELLER_SESSION_PATHS.replies]: answerProof,
  [DACS_SELLER_SESSION_PATHS.commands]: Object.freeze({
    [DACS_SELLER_HTTP_HEADER]: { maxBytes: DACS_SELLER_HTTP_LIMITS.maxHeaderLength, grammar: /^[A-Za-z0-9_-]+$/ },
    [DERIVED_REQUEST_HEADER]: { maxBytes: DERIVED_HEADER_MAX_BYTES },
  }),
});

const invalid = (message) => new OperationError('seller_request_invalid', message);
const corrupt = (reason) => new OperationError('stored_request_corrupt', `the stored seller session request ${reason}`);
const sameNames = (value, names) => isRecord(value) && Object.keys(value).sort().join() === [...names].sort().join();
const isStatus = (value) => Number.isSafeInteger(value) && value >= MIN_STATUS && value <= MAX_STATUS;

/**
 * The record key and stored text of a session request: `session:<requestId>` and the body's canonical JSON. `canonical`
 * is the caller's already admitted canonical text of `body`. Throws seller_request_invalid for a missing or malformed
 * request ID, or a canonical text over the request byte limit.
 */
export function sessionRequest(body, canonical) {
  if (typeof body?.requestId !== 'string' || !REQUEST_ID.test(body.requestId)) throw invalid('the session request ID is not 1 to 128 letters, digits, _ or -');
  if (Buffer.byteLength(canonical) > MAX_REQUEST_BYTES) throw invalid('the session request exceeds the request byte limit');
  return { key: sessionRequestKey(body.requestId), text: canonical };
}

function storedLength(value) {
  if (typeof value !== 'string') throw corrupt('is malformed');
  return value.length;
}
function answerLength(answer) {
  if (answer === undefined) return 0;
  if (!isRecord(answer) || !isRecord(answer.headers)) throw corrupt('answer is malformed');
  return Object.values(answer.headers).reduce((sum, value) => sum + storedLength(value), storedLength(answer.bodyB64));
}
const sessionRecords = (protocol) => Object.entries(protocol.sellerRequests ?? {}).filter(([key]) => key.startsWith(SESSION_KEY_PREFIX)).map(([, record]) => record);
const requestLengths = (records) => records.reduce((sum, record) => sum + storedLength(record?.bodyB64), 0);

/**
 * Admits new session request IDs, one per stored request string `bodyB64s`, on a purchase whose protocol state is `protocol`:
 * at most 1024 session records, and the stored request strings plus the new ones at most 16 MiB (stored answers are not
 * counted, so they never block a new ID). Throws seller_request_limit when either bound would be passed, stored_request_corrupt
 * for a malformed record.
 */
export function admitNewSessionRequest(protocol, ...bodyB64s) {
  admitRequests(protocol, bodyB64s, 0);
}

// A poll must leave room for at least one full-size command per seller route.
export function admitReplyRequest(protocol, bodyB64) {
  admitRequests(protocol, [bodyB64], Object.keys(DACS_SELLER_HTTP_PATHS).length);
}

function admitRequests(protocol, bodyB64s, reserve) {
  const records = sessionRecords(protocol);
  if (records.length + bodyB64s.length + reserve > MAX_SESSION_RECORDS) throw new OperationError('seller_request_limit', 'this purchase holds the most seller session requests it may keep');
  const reservedBytes = reserve * Math.ceil(MAX_REQUEST_BYTES * 4 / 3);
  if (bodyB64s.reduce((sum, bodyB64) => sum + bodyB64.length, requestLengths(records) + reservedBytes) > SESSION_RECORDS_MAX_BYTES) throw new OperationError('seller_request_limit', 'this purchase holds the most seller session request bytes it may keep');
}

/**
 * Whether `answer` still fits beside the stored session requests and answers of `protocol` within the 16 MiB bound.
 * Throws stored_request_corrupt for a malformed record.
 */
export function sessionAnswerFits(protocol, answer) {
  const records = sessionRecords(protocol);
  return requestLengths(records) + records.reduce((sum, record) => sum + answerLength(record.answer), 0) + answerLength(answer) <= SESSION_RECORDS_MAX_BYTES;
}

function headerProblem(path, headers) {
  const rules = RETAINED_HEADERS[path];
  for (const [name, { maxBytes, grammar }] of Object.entries(rules)) {
    const value = headers[name];
    if (typeof value !== 'string' || !value || Buffer.byteLength(value, 'utf8') > maxBytes || (grammar && !grammar.test(value))) return name;
  }
  return null;
}

/**
 * The storable form `{status, headers, bodyB64}` of a connector answer `{status, headers, body}` on session route
 * `path`: only the route's proof headers are kept, every other header is dropped. Throws seller_request_invalid when the
 * status is outside 200 to 599, the body is not a Uint8Array within the response byte limit, or a proof header is
 * missing, empty, over its byte bound or outside its grammar.
 */
export function sessionSnapshot(path, snapshot) {
  const { status, headers, body } = isRecord(snapshot) ? snapshot : {};
  if (!isStatus(status) || !(body instanceof Uint8Array) || body.byteLength > DACS_SELLER_HTTP_LIMITS.maxResponseBodyBytes || !isRecord(headers)) throw invalid('the seller session answer is malformed');
  const missing = headerProblem(path, headers);
  if (missing) throw invalid(`the seller session answer header ${missing} is missing or malformed`);
  const kept = Object.fromEntries(Object.keys(RETAINED_HEADERS[path]).map((name) => [name, headers[name]]));
  return { status, headers: kept, bodyB64: Buffer.from(body).toString('base64url') };
}

const answerHash = (key, path, bodyHash, { status, headers, bodyB64 }) => sha256Hex(canonicalize({ key, path, bodyHash, status, headers, bodyB64 }));

/** The stored answer of a checked `sessionSnapshot` result, bound by its hash to the record key, path and request body hash. */
export const sealedSessionAnswer = (key, path, bodyHash, checked) => ({ ...checked, hash: answerHash(key, path, bodyHash, checked) });

/**
 * The replay `{status, headers, body}` of the stored session record `record` under `key` on `path`, or null when it has
 * no answer. Throws stored_request_corrupt when the answer is malformed, holds other headers than the route's, or does
 * not match its hash.
 */
export function storedSessionReplay(record, key, path) {
  const { answer } = record;
  if (answer === undefined) return null;
  if (!sameNames(answer, ANSWER_NAMES) || !isStatus(answer.status) || typeof answer.bodyB64 !== 'string' || answer.bodyB64.length > MAX_ANSWER_BODY_B64
    || !sameNames(answer.headers, Object.keys(RETAINED_HEADERS[path])) || headerProblem(path, answer.headers)) throw corrupt('answer is malformed');
  const body = Buffer.from(answer.bodyB64, 'base64url');
  if (body.toString('base64url') !== answer.bodyB64 || answer.hash !== answerHash(key, path, record.bodyHash, answer)) throw corrupt('answer does not match its hash');
  return { status: answer.status, headers: { ...answer.headers }, body: new Uint8Array(body) };
}
