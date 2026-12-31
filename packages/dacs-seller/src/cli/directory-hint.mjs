// The Directory hint `listing publish` posts once a Listing is published: one unsigned JSON POST of the seller's claim, display
// name and Listing anchor to the configured Directory, so the Listing shows up before the Directory's own chain crawl finds it.
// The POST runs on the one admitted TLS socket withAdmittedTlsConnection hands out, bounded in both directions and under one
// deadline from before the DNS lookup to the end of the answer. It signs nothing and stores nothing.
import http from 'node:http';
import https from 'node:https';
import { RawJsonAdmissionError, admitRawJson } from '@kynesyslabs/dacs';
import { activeRig } from '@kynesyslabs/dacs/rig';
import { TP1_PROFILE_REVISION, rememberNetwork } from '@kynesyslabs/dacs/wire';
import { KitOperationGuardError, assertKitOperationAdmitted } from '../kit-operation-guard.mjs';
import { withAdmittedTlsConnection } from './public-tls.mjs';
import { PUBLIC_TLS_DEPENDENCIES } from './public-tls-dependencies.mjs';

const DIRECTORY_HINT_PATH = '/api/dacs/register';
// The request body and the answer body are each refused above this many bytes.
const DIRECTORY_HINT_MAX_BYTES = 16384;
// One absolute deadline, from before the DNS lookup to the end of the answer body.
const DIRECTORY_HINT_DEADLINE_MS = 10000;
// The Directory accepts a display name of at most this many UTF-16 code units.
const MAX_DISPLAY_NAME_UNITS = 100;
const CLAIM = /^did:demos:agent:[0-9a-f]{64}$/;
const NATIVE_ADDRESS = /^stor-[0-9a-f]{40}$/;
// The Directory's exact answer to a registration it already holds; only this 403 counts as done.
const ALREADY_REGISTERED = 'this agent is already registered — updates must be signed by its key';
const DIRECTORY_HINT_CAUSES = Object.freeze(['input-invalid', 'request-too-large', 'public-tls-dns-unavailable', 'public-tls-dns-empty',
  'public-tls-address-unsafe', 'public-tls-dns-timeout', 'public-tls-handshake-timeout', 'public-tls-timeout', 'tls', 'connection', 'redirect',
  'encoding', 'response-too-large', 'response-not-json', 'response-shape', 'status', 'callback']);
// The connection helper's codes that name the failed phase; they are reported as they are, ahead of the callback's own failure.
const PHASE_CODES = new Set(['public-tls-dns-unavailable', 'public-tls-dns-empty', 'public-tls-address-unsafe', 'public-tls-dns-timeout',
  'public-tls-handshake-timeout', 'public-tls-timeout']);
// Platform certificate failures, reported as `tls` with their code; every other connection failure is `connection`.
const CERTIFICATE_CODES = new Set(['ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'CERT_REVOKED', 'CERT_UNTRUSTED',
  'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'UNABLE_TO_VERIFY_FIRST_CERT',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE']);
const REPORTABLE_TLS_CODE = /^[A-Z0-9_]{1,64}$/;

// A failed hint: `code` is directory_hint_failed and `cause` one of DIRECTORY_HINT_CAUSES, with `status` for an answer's status
// and `tlsCode` for a certificate failure. The original exception, if any, is the non-enumerable `sourceError`.
class DirectoryHintError extends Error {
  constructor(cause, { status, tlsCode, sourceError } = {}) {
    if (!DIRECTORY_HINT_CAUSES.includes(cause)) throw new TypeError(`unknown Directory hint cause: ${cause}`);
    super(`the Directory hint failed: ${cause}`, { cause });
    this.name = 'DirectoryHintError';
    this.code = 'directory_hint_failed';
    if (status !== undefined) this.status = status;
    if (tlsCode !== undefined) this.tlsCode = tlsCode;
    if (sourceError !== undefined) Object.defineProperty(this, 'sourceError', { value: sourceError });
  }
}

const matches = (pattern, value) => typeof value === 'string' && pattern.test(value);

// The names of settings for a source of trust, compared without case, `-` and `_`.
const plainName = (name) => name.replace(/[-_]/g, '').toLowerCase();
const AUTHORITY_NAMES = new Set([
  'trustedNode', 'trustedBlock', 'trustRoot', 'trustRoots', 'trustSource',
].map(plainName));

// Whether a member of `value`, at any depth, has such a name. Only member names count, never text.
// The client and the seller package each hold this list and function; test/fixtures/directory-authority-names.json tests both.
function namesAuthority(value) {
  const open = [value];
  while (open.length > 0) {
    const next = open.pop();
    if (next === null || typeof next !== 'object') continue;
    for (const [name, member] of Object.entries(next)) {
      if (AUTHORITY_NAMES.has(plainName(name))) return true;
      open.push(member);
    }
  }
  return false;
}

// The trimmed name, cut to the longest prefix of whole code points that fits MAX_DISPLAY_NAME_UNITS.
function shortDisplayName(displayName) {
  let name = '';
  for (const point of displayName.trim()) {
    if (name.length + point.length > MAX_DISPLAY_NAME_UNITS) break;
    name += point;
  }
  return name;
}

// The origin's URL and the request body, rebuilt from the hint's three members. Throws input-invalid for an origin that is not an
// exact https origin, a claim that is not canonical, a blank name or anything but one native storage address, and
// request-too-large for a body over the bound.
function hintRequest(directoryOrigin, hint) {
  let url = null;
  try { url = new URL(directoryOrigin); } catch { /* refused below */ }
  const { primaryClaim, displayName, listingAnchors } = hint ?? {};
  const name = typeof displayName === 'string' ? shortDisplayName(displayName) : '';
  const rig = activeRig();
  const admitted = rig ? rig.directoryOrigins.includes(directoryOrigin) : url?.protocol === 'https:' && url.origin === directoryOrigin;
  if (!admitted || !matches(CLAIM, primaryClaim) || name === '' || !Array.isArray(listingAnchors)
    || listingAnchors.length !== 1 || !matches(NATIVE_ADDRESS, listingAnchors[0])) throw new DirectoryHintError('input-invalid');
  const body = Buffer.from(JSON.stringify({ primaryClaim, displayName: name, listingAnchors: [listingAnchors[0]] }));
  if (body.byteLength > DIRECTORY_HINT_MAX_BYTES) throw new DirectoryHintError('request-too-large');
  return { url, body };
}

// Resolves the answer's whole body once it has arrived. Refuses a redirect, an encoded body and a body over the bound, declared or
// counted, at the first byte over it; reads nothing else.
function readAnswer(response, fail, resolve) {
  const { statusCode: status, headers } = response;
  if (status >= 300 && status < 400) return fail(new DirectoryHintError('redirect'));
  const encoding = headers['content-encoding'];
  if (encoding !== undefined && encoding.trim().toLowerCase() !== 'identity') return fail(new DirectoryHintError('encoding'));
  if (Number(headers['content-length'] ?? 0) > DIRECTORY_HINT_MAX_BYTES) return fail(new DirectoryHintError('response-too-large'));
  const chunks = [];
  let size = 0;
  response.on('data', (chunk) => {
    size += chunk.byteLength;
    if (size > DIRECTORY_HINT_MAX_BYTES) fail(new DirectoryHintError('response-too-large'));
    else chunks.push(chunk);
  });
  response.on('end', () => resolve({ status, bytes: Buffer.concat(chunks) }));
  response.on('error', (error) => fail(new DirectoryHintError('connection', { sourceError: error })));
  response.on('close', () => { if (!response.complete) fail(new DirectoryHintError('connection')); });
  return undefined;
}

// Sends the one POST on `socket` and resolves `{ status, bytes }` once the whole answer has arrived. The guard is checked again
// immediately before the request is sent. Each failure is handed to `record` before the promise rejects with it; an abort of
// `signal` or a socket failure is `connection`.
function exchange(socket, signal, { url, body }, record) {
  return new Promise((resolve, reject) => {
    // TP-1 must reuse the admitted TLS socket (even agent:false would skip it).
    // Only a listed rig IP can open a direct, single-use connection here.
    const transport = url.protocol === 'http:' ? http : https;
    const connection = socket ? { hostname: url.hostname, createConnection: () => socket } :
      { hostname: url.hostname.replace(/^\[(.*)\]$/, '$1'), agent: false, rejectUnauthorized: true };
    const request = transport.request({ protocol: url.protocol, port: url.port || (url.protocol === 'http:' ? 80 : 443), path: DIRECTORY_HINT_PATH, method: 'POST',
      ...connection, headers: { host: url.host, 'content-type': 'application/json', accept: 'application/json', 'content-length': body.byteLength } });
    let settled = false;
    const settle = (finish, value) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', abort);
      finish(value);
    };
    const fail = (error) => {
      record(error);
      request.destroy();
      settle(reject, error);
    };
    const abort = () => fail(new DirectoryHintError('connection', { sourceError: signal.reason }));
    request.on('error', (error) => fail(new DirectoryHintError('connection', { sourceError: error })));
    request.on('response', (response) => readAnswer(response, fail, (answer) => settle(resolve, answer)));
    signal.addEventListener('abort', abort, { once: true });
    try { assertKitOperationAdmitted('postDirectoryHint'); } catch (error) { fail(error); return; }
    request.end(body);
  });
}

// The outcome of a whole answer: 200 with `ok: true` is registered and the Directory's exact already-registered 403 is done.
// Raw JSON admission runs before any member is read. In the two-sided build an answer that names a source of trust is neither.
function interpret({ status, bytes }) {
  if (status !== 200 && status !== 403) throw new DirectoryHintError('status', { status });
  let value;
  try { value = admitRawJson(bytes, { maxBytes: DIRECTORY_HINT_MAX_BYTES }); } catch (error) {
    if (error instanceof RawJsonAdmissionError) throw new DirectoryHintError('response-not-json', { sourceError: error });
    throw error;
  }
  const record = value !== null && typeof value === 'object' && !Array.isArray(value);
  if (TP1_PROFILE_REVISION !== 'TP-1' && namesAuthority(value)) throw new DirectoryHintError('response-shape', { status });
  if (status === 200) {
    if (record && value.ok === true) return { outcome: 'registered', status };
    throw new DirectoryHintError('response-shape', { status });
  }
  if (record && value.error === ALREADY_REGISTERED) return { outcome: 'already-registered', status };
  throw new DirectoryHintError('status', { status });
}

// The error a failed run is reported with. A phase code of the connection helper comes first; then the callback's own failure,
// whatever the helper wrapped it in: a guard refusal and a hint failure as they are, anything else `callback`; then a certificate
// failure as `tls`; anything else is `connection`.
function hintFailure(error, callbackFailure) {
  if (PHASE_CODES.has(error?.code)) return new DirectoryHintError(error.code, { sourceError: error });
  if (callbackFailure !== null) {
    const original = callbackFailure.error;
    if (original instanceof KitOperationGuardError || original instanceof DirectoryHintError) return original;
    return new DirectoryHintError('callback', { sourceError: original });
  }
  if (CERTIFICATE_CODES.has(error?.code)) {
    return new DirectoryHintError('tls', { tlsCode: REPORTABLE_TLS_CODE.test(error.code) ? error.code : undefined, sourceError: error });
  }
  return new DirectoryHintError('connection', { sourceError: error });
}

/**
 * Posts the unsigned Directory hint `hint` (`{ primaryClaim, displayName, listingAnchors: [nativeAddress] }`) to `directoryOrigin`,
 * an exact https origin, as one `POST /api/dacs/register` on the socket withAdmittedTlsConnection admits through `dependencies`
 * (`{ resolveHost, connectTls }`, the production pair by default). The display name is trimmed and cut to 100 UTF-16 code units.
 * Resolves `{ outcome: 'registered', status: 200 }` or `{ outcome: 'already-registered', status: 403 }`. Throws
 * KitOperationGuardError (kit_operation_guard_off) while the guard is off, checked first and again right before the POST, and
 * otherwise an error with `code` directory_hint_failed whose `cause` names the failure (an input, DNS, address, TLS, connection,
 * timeout, size, redirect, encoding, JSON, shape, status or callback cause), with `status` and `tlsCode` where they apply.
 */
export async function postDirectoryHint({ directoryOrigin, hint }, dependencies = PUBLIC_TLS_DEPENDENCIES) {
  const network = rememberNetwork();
  assertKitOperationAdmitted('postDirectoryHint');
  const request = hintRequest(directoryOrigin, hint);
  network.assertWrite();
  let callbackFailure = null;
  const record = (error) => { callbackFailure ??= { error }; };
  try {
    if (activeRig()) {
      const signal = AbortSignal.timeout(DIRECTORY_HINT_DEADLINE_MS);
      return interpret(await exchange(null, signal, request, record));
    }
    return await withAdmittedTlsConnection({ origin: directoryOrigin, deadlineMs: DIRECTORY_HINT_DEADLINE_MS }, dependencies, async (socket, signal) => {
      network.assertWrite();
      try { return interpret(await exchange(socket, signal, request, record)); } catch (error) {
        record(error);
        throw error;
      }
    });
  } catch (error) {
    if (error?.code === 'rig_profile_invalid' || error?.code === 'network_profile_mismatch') throw error;
    if (activeRig() && error instanceof DirectoryHintError) throw error;
    throw hintFailure(error, callbackFailure);
  }
}
