import { createHash } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { join, sep } from 'node:path';
import { deepFreeze } from '../../packages/dacs-client/src/util/deep-freeze.mjs';

export const RUN_FORMAT = 'dacs-acceptance-run/v1';
export const OBSERVATION_FORMAT = 'dacs-acceptance-observation/v1';
export const MAX_RUN_BYTES = 1_048_576;
export const MIN_NONCE_LENGTH = 16;
export const PARTIAL_NONCE_LENGTH = 16;

export const OBSERVER_REFUSALS = Object.freeze([
  'observer-live-forbidden',
  'observer-missing-packages',
  'observer-authority-forbidden',
  'observer-oversized-run',
  'observer-secret-in-run',
  'observer-invalid-nonce',
  'observer-package-not-installed',
  'observer-not-installed',
  'observer-run-mismatch',
]);

/** Each leak case of the list, the check that decides it, and the member of the artifacts that it reads. */
export const NONCE_CONTROLS = Object.freeze({
  'nonce-in-logs-and-errors': ['logs-and-errors', 'logsAndErrors'],
  'nonce-in-request-addresses': ['request-addresses', 'requests'],
  'nonce-public-while-challenge-open': ['public-while-open', 'publicRecords'],
  'nonce-in-evidence-for-others': ['evidence-for-others', 'evidenceAndStatus'],
});

// Members of an event and an answer in the run format's order, so equal runs serialize identically.
const EVENT_KEYS = ['event', 'by', 'job', 'happened', 'ref', 'committed', 'comparedWith', 'fee'];
const ANSWER_KEYS = ['job', 'by', 'status', 'kind', 'cause', 'nextStep'];

// Only a session nonce itself belongs in these private columns. Purchase approval challenges use their own nonce.
const PRIVATE_SESSION_NONCES = new Set([
  'buyer:identity_challenges.nonce', 'seller:kit_challenges.nonce',
  'seller:kit_job_bindings.nonce', 'seller:kit_accepted_challenges.nonce',
]);

/** Local private store locations that keep a session nonce on disk and never leave the caller. */
export const KNOWN_LOCAL_NONCE_STORES = Object.freeze([
  'src/agent/vetCore.ts:4683-4706',
  'src/agent/vetCore.ts:4727-4794',
  'src/agent/vetCore.ts:4088-4102',
  'packages/dacs-client/src/dacs/protocol-purchases.mjs:1783',
  'packages/dacs-client/src/dacs/protocol-purchases.mjs:1969',
  'packages/dacs-client/src/dacs/protocol-purchases.mjs:1994',
  'packages/dacs-client/src/dacs/protocol-purchases.mjs:2007',
  'packages/dacs-seller/src/dacs/seller-challenge-ledger.mjs:200-209',
  'packages/dacs-seller/src/dacs/seller-delegated-keys.mjs:340-357',
  'packages/dacs-seller/src/dacs/seller-admission-transaction.mjs:318',
  'packages/dacs-seller/src/dacs/seller-agent.mjs:978',
  'packages/dacs-seller/src/dacs/seller-durable-state.mjs:390',
  'packages/dacs-seller/src/devnet-demo/agreement-context.mjs:573-592',
  'packages/dacs-node/src/sessionBootstrapTransportRuntime.ts:348-364',
]);

/** Raised when an observation violates a boundary; never echoes rejected input or nonces. */
export class ObserverError extends Error {
  constructor(reason, message) {
    super(message);
    this.name = 'ObserverError';
    this.reason = reason;
  }
}

const HASH64 = /^[0-9a-f]{64}$/;
const HEX = /^[0-9a-fA-F]+$/;
const STORAGE_ADDR = /\bstor-[a-z0-9]{16,64}\b/i;

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
// `entry` with the members of `keys` first and in that order; unknown members stay so the run reader refuses them.
const inOrder = (entry, keys) => Object.fromEntries([...keys, ...Object.keys(entry)].filter((key) => entry[key] !== undefined).map((key) => [key, entry[key]]));

/** The names and SHA-256 digests of the `archives` (`{ name, archive }`) from which `appDir` was installed, compared with its lockfile. */
export function readInstalledPackages(appDir, archives) {
  const lock = JSON.parse(readFileSync(join(appDir, 'package-lock.json'), 'utf8'));
  return archives.map(({ name, archive }) => {
    const bytes = readFileSync(archive);
    const entry = lock.packages?.[`node_modules/${name}`];
    const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
    if (entry?.link === true || entry?.integrity !== integrity) throw new ObserverError('observer-package-not-installed', 'a package was not installed from its archive');
    return { name, sha256: sha256(bytes) };
  });
}

function hasValidPackages(packages) {
  return Array.isArray(packages) && packages.length > 0 && packages.every((pkg) =>
    pkg !== null && typeof pkg === 'object' && typeof pkg.name === 'string' && pkg.name.length > 0
    && typeof pkg.sha256 === 'string' && HASH64.test(pkg.sha256));
}

const isJobId = (job) => typeof job === 'string' && job.length > 0;
const percentEncodeAll = (buf) => [...buf].map((b) => `%${b.toString(16).padStart(2, '0')}`).join('');
const hasByteList = (text, bytes) => bytes.length > 0 && text.includes(',')
  && new RegExp(`(?<!\\d)${[...bytes].join('\\s*,\\s*')}(?!\\d)`).test(text);

// Invariant base64/base64url substrings for bytes placed at each of the three offsets mod 3 inside a longer buffer.
function base64Slices(buf, encoding) {
  const out = [];
  for (let pad = 0; pad < 3; pad += 1) {
    const combined = pad === 0 ? buf : Buffer.concat([Buffer.alloc(pad), buf]);
    const enc = combined.toString(encoding).replace(/=+$/, '');
    const start = [0, 2, 3][pad];
    const rem = combined.length % 3;
    const end = rem === 0 ? (combined.length / 3) * 4 : Math.floor(combined.length / 3) * 4 + rem;
    const slice = enc.slice(start, end);
    if (slice.length > 0) out.push(slice);
  }
  return out;
}

function addBufferVariants(set, buf) {
  for (const encoding of ['base64', 'base64url']) {
    const whole = buf.toString(encoding);
    set.add(whole);
    if (encoding === 'base64' && /[+/=]/.test(whole)) set.add(encodeURIComponent(whole));
    for (const slice of base64Slices(buf, encoding)) {
      set.add(slice);
      if (encoding === 'base64' && /[+/=]/.test(slice)) set.add(encodeURIComponent(slice));
    }
  }
}

/** Returns every whole encoding of a recognisable session nonce that must not leak. */
export function nonceVariants(nonce) {
  if (typeof nonce !== 'string' || nonce.length < MIN_NONCE_LENGTH) throw new ObserverError('observer-invalid-nonce', 'recognisable nonce must be at least 16 characters');
  const lower = nonce.toLowerCase();
  const set = new Set([nonce, lower, encodeURIComponent(nonce), encodeURIComponent(lower)]);
  const utf8 = Buffer.from(nonce, 'utf8');
  addBufferVariants(set, utf8);
  set.add(utf8.toString('hex'));
  set.add(percentEncodeAll(utf8));
  if (lower !== nonce) {
    const utf8Lower = Buffer.from(lower, 'utf8');
    addBufferVariants(set, utf8Lower);
    set.add(utf8Lower.toString('hex'));
    set.add(percentEncodeAll(utf8Lower));
  }
  if (nonce.length % 2 === 0 && HEX.test(nonce)) addBufferVariants(set, Buffer.from(nonce, 'hex'));
  return [...set].filter((v) => v.length > 0);
}

/** Every piece of 16 characters of the nonce and of its encodings, used to detect partial leaks while a challenge is open. */
export function nonceParts(nonce) {
  const parts = new Set();
  for (const variant of nonceVariants(nonce)) {
    const lower = variant.toLowerCase();
    for (let i = 0; i + PARTIAL_NONCE_LENGTH <= lower.length; i += 1) parts.add(lower.slice(i, i + PARTIAL_NONCE_LENGTH));
  }
  return [...parts];
}

/**
 * Checks one text surface for a nonce leak without echoing the nonce in the returned record.
 * A nonce cut into separate pieces shorter than `PARTIAL_NONCE_LENGTH` (16 characters) is not found.
 */
export function findNonceLeak(text, nonce, { partial = false } = {}) {
  if (typeof text !== 'string' || text.length === 0) return { leaked: false, matchKind: null };
  const lower = text.toLowerCase();
  const noWsLower = /\s/.test(lower) ? lower.replace(/\s+/g, '') : lower;
  for (const variant of nonceVariants(nonce)) {
    const vLower = variant.toLowerCase();
    if (text.includes(variant) || lower.includes(vLower) || noWsLower.includes(vLower)) return { leaked: true, matchKind: 'full' };
  }
  if (hasByteList(text, Buffer.from(nonce, 'utf8'))) return { leaked: true, matchKind: 'full' };
  if (nonce.length % 2 === 0 && HEX.test(nonce) && hasByteList(text, Buffer.from(nonce, 'hex'))) return { leaked: true, matchKind: 'full' };
  const collapsedNonce = nonce.toLowerCase().replace(/[-\s]+/g, '');
  const collapsedText = lower.replace(/[-\s]+/g, '');
  if (collapsedNonce.length >= MIN_NONCE_LENGTH && collapsedText.includes(collapsedNonce)) return { leaked: true, matchKind: 'full' };
  if (partial) {
    for (const part of nonceParts(nonce)) {
      if (lower.includes(part) || noWsLower.includes(part)) return { leaked: true, matchKind: 'partial' };
    }
    if (collapsedNonce.length >= PARTIAL_NONCE_LENGTH) {
      for (let i = 0; i + PARTIAL_NONCE_LENGTH <= collapsedNonce.length; i += 1) {
        if (collapsedText.includes(collapsedNonce.slice(i, i + PARTIAL_NONCE_LENGTH))) return { leaked: true, matchKind: 'partial' };
      }
    }
  }
  return { leaked: false, matchKind: null };
}

/**
 * Scans the surfaces that were handed in at all four privacy boundaries; unreadable ones fail closed. `ok` speaks only for
 * these surfaces: whether anything was handed in at all is decided by `buildObservation`.
 */
export function checkNoncePrivacy(artifacts, nonces) {
  if (nonces.length === 0) throw new ObserverError('observer-invalid-nonce', 'a scan needs the nonce it looks for');
  for (const nonce of nonces) nonceVariants(nonce);
  const failures = [];
  const safeSurface = (surface) => {
    if (typeof surface !== 'string') return 'unnamed';
    for (const nonce of nonces) {
      if (findNonceLeak(surface, nonce, { partial: true }).leaked) return 'redacted-surface';
    }
    return surface;
  };
  const checkSurface = (check, surface, partial) => {
    const out = safeSurface(surface);
    if (typeof surface === 'string' && out !== surface) {
      for (const nonce of nonces) {
        const hit = findNonceLeak(surface, nonce, { partial });
        if (hit.leaked) { failures.push({ check, surface: out, matchKind: hit.matchKind }); return { out, leaked: true }; }
      }
    }
    return { out, leaked: false };
  };
  const scanText = (check, surface, text, partial, { checkName = true, privateNonce = false } = {}) => {
    const checked = checkName ? checkSurface(check, surface, partial) : { out: safeSurface(surface), leaked: false };
    if (checked.leaked) return;
    if (typeof text !== 'string') { failures.push({ check, surface: checked.out, matchKind: 'unreadable' }); return; }
    for (const nonce of nonces) {
      if (privateNonce && text === nonce) continue;
      const hit = findNonceLeak(text, nonce, { partial });
      if (hit.leaked) { failures.push({ check, surface: checked.out, matchKind: hit.matchKind }); return; }
    }
  };
  const scanItems = (check, items, partial) => {
    for (const item of items ?? []) {
      if (item.unreadable === true) { failures.push({ check, surface: safeSurface(item.surface), matchKind: 'unreadable' }); continue; }
      scanText(check, item.surface, item.text, partial);
    }
  };
  scanItems('logs-and-errors', artifacts.logsAndErrors, false);
  if (artifacts.stores !== undefined) {
    for (const [check] of Object.values(NONCE_CONTROLS)) {
      const partial = check === 'public-while-open';
      if (check !== 'logs-and-errors') scanItems(check, artifacts.logsAndErrors, partial);
      if (!artifacts.stores?.length) failures.push({ check, surface: 'stores', matchKind: 'not observed' });
      for (const table of artifacts.stores ?? []) {
        if (table.status !== 'observed') {
          failures.push({ check, surface: safeSurface(table.surface), matchKind: table.status });
          continue;
        }
        table.forEachText((text, column) => scanText(check, table.surface, text, partial, {
          privateNonce: PRIVATE_SESSION_NONCES.has(table.surface + '.' + column),
        }));
      }
    }
  }
  for (const req of artifacts.requests ?? []) {
    if (req.unreadable === true) { failures.push({ check: 'request-addresses', surface: safeSurface(req.surface ?? 'request'), matchKind: 'unreadable' }); continue; }
    const name = checkSurface('request-addresses', req.surface ?? 'request', false).out;
    scanText('request-addresses', `${name}:url`, req.url, false, { checkName: false });
    scanText('request-addresses', `${name}:query`, req.query ?? '', false, { checkName: false });
    scanText('request-addresses', `${name}:redirect`, req.redirectLocation ?? '', false, { checkName: false });
    scanText('request-addresses', `${name}:referer`, req.referer ?? '', false, { checkName: false });
  }
  for (const pub of artifacts.publicRecords ?? []) {
    if (pub.unreadable === true) { failures.push({ check: 'public-while-open', surface: safeSurface(pub.surface), matchKind: 'unreadable' }); continue; }
    if (pub.challengeOpen !== false) scanText('public-while-open', pub.surface, pub.text, true);
  }
  for (const item of artifacts.evidenceAndStatus ?? []) {
    if (item.unreadable === true) { failures.push({ check: 'evidence-for-others', surface: safeSurface(item.surface), matchKind: 'unreadable' }); continue; }
    if (item.kind === 'evidence' || (item.recipient !== 'buyer' && item.recipient !== 'seller')) scanText('evidence-for-others', item.surface, item.text, false);
  }
  return deepFreeze({ ok: failures.length === 0, failures });
}

/** Classifies a physical outbound node HTTP request below retry, redirect and batching layers. */
export function classifyNodeRequest({ method, url, body = '', credentialAddresses = [] }) {
  let parsedUrl;
  try { parsedUrl = new URL(url, 'http://127.0.0.1'); } catch { return 'other'; }
  const upper = String(method ?? 'GET').toUpperCase();
  const path = parsedUrl.pathname;
  const asksForCredential = (text) => credentialAddresses.length > 0
    ? credentialAddresses.some((addr) => text.includes(addr))
    : STORAGE_ADDR.test(text);
  let parsedBody;
  try { parsedBody = body ? JSON.parse(body) : null; } catch { parsedBody = null; }
  const calls = Array.isArray(parsedBody) ? parsedBody : [parsedBody];
  if (upper === 'POST' && calls.some((call) => call?.method === 'gcr_routine' && call.params?.[0]?.method === 'getIdentities')) return 'credential-record';
  const rpcCall = parsedBody?.params?.[0]?.message ?? parsedBody?.params?.[0]?.extra ?? parsedBody?.method ?? null;
  if (upper === 'POST' && rpcCall === 'getStorageProof' && asksForCredential(body)) return 'credential-proof';
  if (upper === 'GET' && path.startsWith('/storage-program/') && asksForCredential(path)) return 'credential-record';
  if (asksForCredential(`${path}${parsedUrl.search}${body}`)) return 'credential-other';
  if (rpcCall === 'broadcastTx' || rpcCall === 'confirmTx') return 'write-or-payment';
  return 'other';
}

/**
 * Forward-only loopback proxy that records every physical request and response without altering bytes. `onRequest` gets each
 * request before it is forwarded, so a request without an answer is known too. When the node gives no answer, the proxy closes
 * the connection without replying instead of answering for the node. A program sees that closed connection as "unknown whether
 * it was sent" (not as a refused connection), so cases with a node that is switched off must not use the proxy.
 */
export async function startObservationProxy({ forward, key, cert, credentialAddresses = [], onRequest }) {
  const requests = [];
  const handler = async (req, res) => {
    const chunks = [];
    try {
      for await (const chunk of req) chunks.push(chunk);
    } catch {
      const entry = { method: req.method, url: req.url, classification: 'other', unreadable: true };
      requests.push(entry);
      onRequest?.(entry);
      res.destroy();
      return;
    }
    const bodyBuf = Buffer.concat(chunks);
    const bodyText = bodyBuf.toString('utf8');
    const rawUrl = req.url ?? '/';
    const queryIndex = rawUrl.indexOf('?');
    const entry = {
      method: req.method ?? 'GET',
      url: queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex),
      query: queryIndex === -1 ? '' : rawUrl.slice(queryIndex),
      referer: typeof req.headers.referer === 'string' ? req.headers.referer : '',
      redirectLocation: '',
      classification: classifyNodeRequest({ method: req.method, url: rawUrl, body: bodyText, credentialAddresses }),
      bodyBytes: bodyBuf.byteLength,
    };
    requests.push(entry);
    if (onRequest) onRequest(entry);
    let reply;
    try {
      reply = await forward({ method: req.method ?? 'GET', url: rawUrl, headers: req.headers, body: bodyBuf });
    } catch {
      (res.socket ?? req.socket)?.destroy();
      return;
    }
    const location = reply.headers?.location ?? reply.headers?.Location ?? '';
    entry.redirectLocation = Array.isArray(location) ? location.join('\n') : location;
    res.writeHead(reply.status, reply.headers ?? {}).end(reply.body);
  };
  const server = key && cert ? createHttpsServer({ key, cert }, handler) : createHttpServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const proto = key && cert ? 'https' : 'http';
  const endpoint = `${proto}://127.0.0.1:${server.address().port}/`;
  const close = () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); });
  return { endpoint, requests, close };
}

/**
 * Creates a passive acceptance observer that records runs without judgment, keys or execution power. `nonces` are the ones of
 * this run; a case without a challenge says so with an empty list. An installed run also names `appDir`, where its packages are.
 */
export function createAcceptanceObserver({ catalog, caseId, kind, by, on, appDir, nonces, judged } = {}) {
  if (judged !== undefined) throw new ObserverError('observer-authority-forbidden', 'observer must not set judged');
  if (kind === 'live') throw new ObserverError('observer-live-forbidden', 'live runs belong to the live runner');
  if (kind === 'installed' && !hasValidPackages(on?.packages)) throw new ObserverError('observer-missing-packages', 'installed runs require packed package digests');
  if (!Array.isArray(nonces)) throw new ObserverError('observer-invalid-nonce', 'the nonces of this run must be named');
  for (const nonce of nonces) nonceVariants(nonce);
  const packageRoots = kind === 'installed' ? on.packages.map((pkg) => join(realpathSync(appDir), 'node_modules', pkg.name) + sep) : [];
  const fromPackages = (loaded) => loaded.length > 0 && loaded.every((file) => packageRoots.some((root) => realpathSync(file).startsWith(root)));
  const processes = new Map();
  const gaps = new Set();
  const seen = [];
  const answers = [];
  const readings = new Map();
  const watchKey = (byParty, event) => `${byParty}:${event}`;
  const readingOf = (job, byParty) => {
    const key = `${byParty}:${job}`;
    if (!readings.has(key)) readings.set(key, { calls: 0, questions: 0, saved: false, afterSavedCalls: 0, afterSavedQuestions: 0 });
    return readings.get(key);
  };

  /** `loaded` are the files of the tested packages that this process says it has loaded, each as a full path. */
  function startProcess(byParty, { watchedEvents = [], restart = false, job, loaded = [] } = {}) {
    if (kind === 'installed' && byParty !== 'other' && !fromPackages(loaded)) throw new ObserverError('observer-not-installed', 'a buyer or seller process does not run the installed packages');
    const id = `${byParty}-${processes.size + 1}`;
    const watchedSet = new Set(watchedEvents);
    processes.set(id, { by: byParty, watched: watchedSet, clean: false, unclean: false });
    if (restart) {
      seen.push({ event: 'restart', by: byParty, ...(job ? { job } : {}), happened: 'yes' });
    }
    return id;
  }

  /** `clean` says that the watch lasted until the process was gone, also when the test killed it. */
  function endProcess(processId, { clean = true } = {}) {
    const proc = processes.get(processId);
    if (!proc) return;
    if (clean !== true) proc.unclean = true;
    proc.clean = !proc.unclean;
  }

  function markWatchGap(byParty, event) {
    gaps.add(watchKey(byParty, event));
  }

  function recordEvent(entry) {
    seen.push(inOrder(entry, EVENT_KEYS));
    if (!isJobId(entry.job) || entry.happened !== 'yes' || (entry.event !== 'credential call' && entry.event !== 'credential question')) return;
    const reading = readingOf(entry.job, entry.by);
    const isCall = entry.event === 'credential call';
    reading[isCall ? 'calls' : 'questions'] += 1;
    if (reading.saved) reading[isCall ? 'afterSavedCalls' : 'afterSavedQuestions'] += 1;
  }

  /** The test says this as soon as the reading of one side is in its store. From then on that side reads nothing again. */
  function markReadingSaved(job, byParty) {
    readingOf(job, byParty).saved = true;
  }

  /** Notes a request that asks about a credential. Without `job` it could belong to any job. */
  function recordRequest(request, job, byParty = 'buyer') {
    if (request.unreadable) return markWatchGap(byParty, 'credential question');
    if (request.classification.startsWith('credential-')) recordEvent({ event: 'credential question', by: byParty, job, happened: 'yes' });
  }

  function recordAnswer(entry) {
    answers.push(inOrder(entry, ANSWER_KEYS));
  }

  function computeWatched() {
    const byParty = new Map();
    for (const proc of processes.values()) {
      if (!byParty.has(proc.by)) byParty.set(proc.by, []);
      byParty.get(proc.by).push(proc);
    }
    const watched = [];
    for (const [party, list] of byParty.entries()) {
      const allEvents = new Set();
      for (const proc of list) for (const ev of proc.watched) allEvents.add(ev);
      for (const event of allEvents) {
        let how = 'whole';
        if (!list.every((proc) => proc.watched.has(event))) how = 'in part';
        if (!list.every((proc) => proc.clean)) how = 'in part';
        if (gaps.has(watchKey(party, event))) how = 'in part';
        watched.push({ event, by: party, how });
      }
    }
    return watched;
  }

  function readingSummary(job, byParty) {
    const reading = readings.get(`${byParty}:${job}`) ?? { calls: 0, questions: 0, saved: false, afterSavedCalls: 0, afterSavedQuestions: 0 };
    const watched = computeWatched();
    const bothWhole = ['credential call', 'credential question'].every((event) =>
      watched.some((entry) => entry.event === event && entry.by === byParty && entry.how === 'whole'));
    const allKnown = seen
      .filter((entry) => (entry.event === 'credential call' || entry.event === 'credential question') && (entry.by === byParty || entry.by === undefined))
      .every((entry) => isJobId(entry.job) && entry.happened === 'yes');
    const sawAfterSaved = reading.afterSavedCalls > 0 || reading.afterSavedQuestions > 0;
    if (!bothWhole || !allKnown) {
      return deepFreeze({
        calls: 'unknown', questions: 'unknown', saved: reading.saved,
        afterSavedCalls: 'unknown', afterSavedQuestions: 'unknown', readAgain: sawAfterSaved ? true : 'unknown',
      });
    }
    return deepFreeze({ ...reading, readAgain: sawAfterSaved });
  }

  function buildRun() {
    if (nonces.length === 0 && seen.some((entry) => entry.event === 'challenge')) {
      throw new ObserverError('observer-invalid-nonce', 'a run with a challenge event must name its nonces');
    }
    const run = {
      format: RUN_FORMAT,
      catalog,
      case: caseId,
      kind,
      by,
      on: {
        build: on.build,
        host: on.host,
        ...(on.packages ? { packages: on.packages.map((p) => ({ name: p.name, sha256: p.sha256 })) } : {}),
        ...(on.chain ? { chain: inOrder(on.chain, ['identity', 'block', 'blockHash']) } : {}),
        standIns: [...(on.standIns ?? [])],
      },
      watched: computeWatched(),
      seen: seen.map((e) => ({ ...e })),
      answers: answers.map((a) => ({ ...a })),
    };
    const serialized = JSON.stringify(run);
    if (Buffer.byteLength(serialized, 'utf8') > MAX_RUN_BYTES) throw new ObserverError('observer-oversized-run', 'emitted run exceeds byte limit');
    for (const nonce of nonces) {
      if (findNonceLeak(serialized, nonce, { partial: true }).leaked) throw new ObserverError('observer-secret-in-run', 'emitted run contains a session nonce');
    }
    return deepFreeze(run);
  }

  return deepFreeze({ startProcess, endProcess, markWatchGap, recordEvent, recordRequest, recordAnswer, markReadingSaved, readingSummary, buildRun });
}

// The artifacts with the nonce put once into the surface of `check`.
function withLeak(artifacts, check, member, nonce) {
  const leak = {
    'logs-and-errors': { surface: 'control', text: nonce }, 'request-addresses': { surface: 'control', url: `/${nonce}` },
    'public-while-open': { surface: 'control', text: nonce, challengeOpen: true }, 'evidence-for-others': { surface: 'control', kind: 'evidence', text: nonce },
  }[check];
  return { ...artifacts, [member]: [...(artifacts[member] ?? []), leak] };
}

// Whether at least one item in a surface was actually subject to `check` (not skipped as closed or party-private).
const SURFACE_SCANNED = Object.freeze({
  'logs-and-errors': (items) => items.length > 0,
  'request-addresses': (items) => items.length > 0,
  'public-while-open': (items) => items.some((pub) => pub.challengeOpen !== false),
  'evidence-for-others': (items) => items.some((item) => item.kind === 'evidence' || (item.recipient !== 'buyer' && item.recipient !== 'seller')),
});

/**
 * The observation of one host in one mode, computed from the observer's own `runs` and the `artifacts` of the same purchases.
 * A leak case is clean only when at least one scannable item of its surface was handed in; its control puts the nonce there once and expects that surface to be named.
 */
export function buildObservation({ catalog, build, host, mode, packages = [], runs, artifacts, nonces }) {
  const kind = { 'recorded-adapter': 'fixture', 'installed-consumer': 'installed' }[mode];
  const samePackages = (run) => kind === 'fixture' || (hasValidPackages(packages) && JSON.stringify(run.on.packages) === JSON.stringify(packages));
  if (runs.length === 0 || !runs.every((run) => run.kind === kind && run.catalog === catalog && run.on.build === build && samePackages(run))) throw new ObserverError('observer-run-mismatch', 'the runs do not belong to this observation');
  const clean = checkNoncePrivacy(artifacts, nonces);
  const noncePrivacyControls = Object.entries(NONCE_CONTROLS).map(([control, [check, member]]) => {
    const lookedAt = SURFACE_SCANNED[check](artifacts[member] ?? []);
    const leaked = checkNoncePrivacy(withLeak(artifacts, check, member, nonces[0]), nonces);
    return {
      control,
      cleanPassed: lookedAt && !clean.failures.some((failure) => failure.check === check),
      leakControlFailedAsExpected: leaked.failures.some((failure) => failure.check === check && failure.surface.startsWith('control')),
    };
  });
  const callsKnown = runs.every((run) =>
    ['buyer', 'seller'].every((side) => run.watched.some((entry) => entry.event === 'credential call' && entry.by === side && entry.how === 'whole'))
    && run.seen.every((event) => event.event !== 'credential call' || (isJobId(event.job) && event.happened === 'yes')));
  const maxCredentialCallsPerJob = callsKnown
    ? Math.max(0, ...runs.flatMap((run) => {
      const jobs = new Set(run.answers.map((answer) => answer.job).concat(run.seen.map((event) => event.job)).filter(isJobId));
      return [...jobs].flatMap((job) => ['buyer', 'seller'].map((side) =>
        run.seen.filter((event) => event.event === 'credential call' && event.by === side && event.job === job).length));
    }))
    : 'unknown';
  const observation = {
    format: OBSERVATION_FORMAT, catalog, build, host, mode, packages,
    runDigests: [...new Set(runs.map((run) => sha256(JSON.stringify(run))))],
    noncePrivacyControls, maxCredentialCallsPerJob,
  };
  if (Buffer.byteLength(JSON.stringify(observation), 'utf8') > MAX_RUN_BYTES) throw new ObserverError('observer-oversized-run', 'the observation exceeds the byte limit');
  return deepFreeze(observation);
}
