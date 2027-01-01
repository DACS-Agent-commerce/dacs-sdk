// Local relay, read-only row readers, tally builder, and inert challenge-judging
// HTTP roles for mutual identity presentation tests.
import { readFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { canonicalize, compositeVerificationAddress, sha256Hex } from '@kynesyslabs/dacs';
import { CHECK_OUTCOMES, DIRECTIONS, judgeAnswer } from '../../dist/identity/presentationContract.js';

const SESSION_ANSWER_HEADER = 'x-dacs-session-answer';
const IDENTITY_PATH = '/dacs/v1/sessions/identity';
const REPLIES_PATH = '/dacs/v1/sessions/replies';
const HEX_64 = /^[0-9a-f]{64}$/;
const REPLY_KINDS = new Set(['challenge', 'record', 'identity', 'none']);
const QUESTION_KINDS = new Set(['challenge', 'record', 'identity']);
const CHALLENGE_STATES = new Set(['issued', 'attempted', 'accepted']);
const REFUSAL_SOURCE_PREFIXES = Object.freeze(['job ', 'connection ']);

const WALLET_PREFIX_KINDS = Object.freeze([
  ['dacs-session-begin:v1:', 'begin'],
  ['dacs-seller-http:v1:delegation:', 'delegation'],
  ['dacs-bundle-presentation:v1:', 'identity'],
  ['dacs-composite:v1:', 'record'],
  ['dacs-agreement:v1:', 'agreement'],
]);

const isPlainRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isNonEmptyString = (value) => typeof value === 'string' && value.length > 0;
const isBytes = (value) => value instanceof Uint8Array;
const isSafeIndex = (value, max) => Number.isSafeInteger(value) && value >= 0 && value <= max;

function readJsonRecord(bytes, label) {
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(bytes).toString('utf8'));
  } catch (cause) {
    throw new Error(`${label} is not valid JSON`, { cause });
  }
  if (!isPlainRecord(parsed)) throw new Error(`${label} must be a JSON object`);
  return parsed;
}

function tryJsonRecord(bytes) {
  try {
    const parsed = JSON.parse(Buffer.from(bytes).toString('utf8'));
    return isPlainRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function requestIdFromBody(bytes) {
  const parsed = tryJsonRecord(bytes);
  return parsed !== null && typeof parsed.requestId === 'string' ? parsed.requestId : '';
}

function kindFromReplyBody(bytes) {
  const parsed = tryJsonRecord(bytes);
  return parsed !== null && typeof parsed.kind === 'string' && REPLY_KINDS.has(parsed.kind) ? parsed.kind : null;
}

function readStreamBytes(stream) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    stream.on('data', (chunk) => chunks.push(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

function writeReply(res, reply) {
  const body = Buffer.from(reply.body);
  const headers = { 'content-type': 'application/json', 'content-length': String(body.length) };
  if (reply.header !== null && reply.header !== undefined) headers[SESSION_ANSWER_HEADER] = reply.header;
  res.writeHead(reply.status, headers);
  res.end(body);
}

function headerValue(headers) {
  const value = headers[SESSION_ANSWER_HEADER];
  return typeof value === 'string' ? value : null;
}

function forwardExchange({ targetUrl, method, path, rawHeaders, body, activeSockets }) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: targetUrl.hostname,
        port: Number(targetUrl.port) || 80,
        method,
        path,
        headers: [...rawHeaders],
      },
      async (upstreamRes) => {
        try {
          const responseBody = await readStreamBytes(upstreamRes);
          resolve({
            status: upstreamRes.statusCode ?? 0,
            rawHeaders: upstreamRes.rawHeaders,
            header: headerValue(upstreamRes.headers),
            body: responseBody,
          });
        } catch (error) {
          reject(error);
        }
      },
    );
    req.on('socket', (socket) => {
      activeSockets.add(socket);
      socket.on('close', () => activeSockets.delete(socket));
    });
    req.on('error', reject);
    req.end(body);
  });
}

function takeHook(hooks, at, entry) {
  for (let index = 0; index < hooks.length; index += 1) {
    const hook = hooks[index];
    if (hook.at !== at) continue;
    let matched;
    try {
      matched = hook.fits(entry);
    } catch (error) {
      hooks.splice(index, 1);
      return { hook, fitError: error };
    }
    if (matched) {
      hooks.splice(index, 1);
      return { hook, fitError: null };
    }
  }
  return null;
}

function applyAction(action, req, res, upstream) {
  if (action === 'lose') {
    res.destroy();
    req.socket?.destroy();
    return;
  }
  if (isPlainRecord(action) && isPlainRecord(action.reply)) {
    writeReply(res, action.reply);
    return;
  }
  if (action === 'pass' && upstream !== null) {
    res.writeHead(upstream.status, upstream.rawHeaders);
    res.end(upstream.body);
    return;
  }
  throw new TypeError(`unsupported relay action: ${String(action)}`);
}

/**
 * Starts a loopback HTTP relay forwarding requests to `target` with method,
 * headers (including Host) and body bytes unchanged.
 * `next(at, fits, act)` intercepts once on the next matching message.
 * `straight(path, request)` sends bytes directly to `target` without
 * passing through `next` hooks or appending to `passed`.
 */
export async function startRelay({ target }) {
  const targetUrl = new URL(target);
  const passed = [];
  const hooks = [];
  const activeSockets = new Set();

  const server = createServer(async (req, res) => {
    const socket = req.socket;
    if (socket !== null) {
      activeSockets.add(socket);
      socket.on('close', () => activeSockets.delete(socket));
    }
    let requestHook = null;
    let replyHook = null;
    try {
      const request = await readStreamBytes(req);
      const entry = {
        path: req.url ?? '',
        requestId: requestIdFromBody(request),
        request,
        kind: null,
        reply: null,
      };
      passed.push(entry);

      const requestMatch = takeHook(hooks, 'request', entry);
      if (requestMatch !== null) {
        requestHook = requestMatch.hook;
        if (requestMatch.fitError !== null) throw requestMatch.fitError;
        const action = await requestHook.act(entry);
        if (action !== 'pass') {
          applyAction(action, req, res, null);
          const done = requestHook;
          requestHook = null;
          done.resolve(entry);
          return;
        }
      }

      const upstream = await forwardExchange({
        targetUrl,
        method: req.method ?? 'POST',
        path: entry.path,
        rawHeaders: req.rawHeaders,
        body: entry.request,
        activeSockets,
      });
      entry.kind = kindFromReplyBody(upstream.body);
      entry.reply = { status: upstream.status, header: upstream.header, body: upstream.body };

      const replyMatch = takeHook(hooks, 'reply', entry);
      if (replyMatch !== null) {
        replyHook = replyMatch.hook;
        if (replyMatch.fitError !== null) throw replyMatch.fitError;
        const action = await replyHook.act(entry);
        applyAction(action, req, res, upstream);
        replyHook.resolve(entry);
        replyHook = null;
        if (requestHook !== null) {
          requestHook.resolve(entry);
          requestHook = null;
        }
        return;
      }

      applyAction('pass', req, res, upstream);
      if (requestHook !== null) {
        requestHook.resolve(entry);
        requestHook = null;
      }
    } catch (error) {
      if (!res.destroyed) res.destroy();
      if (replyHook !== null) replyHook.reject(error);
      if (requestHook !== null) requestHook.reject(error);
    }
  });

  server.on('connection', (socket) => {
    activeSockets.add(socket);
    socket.on('close', () => activeSockets.delete(socket));
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const { port } = server.address();
  const url = `http://127.0.0.1:${port}`;

  function next(at, fits, act) {
    if (at !== 'request' && at !== 'reply') throw new TypeError('relay hook phase must be request or reply');
    if (typeof fits !== 'function' || typeof act !== 'function') throw new TypeError('relay hook needs fits and act functions');
    return new Promise((resolve, reject) => {
      hooks.push({ at, fits, act, resolve, reject });
    });
  }

  async function straight(path, request) {
    const body = Buffer.from(request);
    const upstream = await forwardExchange({
      targetUrl,
      method: 'POST',
      path,
      rawHeaders: [
        'host', targetUrl.host,
        'content-type', 'application/json',
        'content-length', String(body.length),
      ],
      body,
      activeSockets,
    });
    return {
      path,
      requestId: requestIdFromBody(body),
      request: body,
      kind: kindFromReplyBody(upstream.body),
      reply: { status: upstream.status, header: upstream.header, body: upstream.body },
    };
  }

  async function close() {
    while (hooks.length > 0) {
      const hook = hooks.shift();
      hook.reject(new Error('relay closed before matching message'));
    }
    for (const socket of activeSockets) socket.destroy();
    await new Promise((resolve) => server.close(() => resolve()));
  }

  return Object.freeze({ url, port, passed, next, straight, close });
}

function walletKindForPrefix(prefix) {
  for (const [start, kind] of WALLET_PREFIX_KINDS) {
    if (prefix.startsWith(start)) return kind;
  }
  return 'other';
}

/** Reads a per-purchase wallet log file and counts `asked` entries by prefix. */
export function readWalletCounts(walletLog) {
  if (!isNonEmptyString(walletLog)) throw new Error('walletLog path must be a non-empty string');
  const raw = readFileSync(walletLog, 'utf8');
  const counts = { begin: 0, delegation: 0, identity: 0, record: 0, agreement: 0, other: 0 };
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === '') continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch (cause) {
      throw new Error(`wallet log line ${i + 1} is not valid JSON`, { cause });
    }
    if (!isPlainRecord(entry)) throw new Error(`wallet log line ${i + 1} must be an object`);
    if (entry.event !== 'asked' && entry.event !== 'answered') {
      throw new Error(`wallet log line ${i + 1} has invalid event`);
    }
    if (!isNonEmptyString(entry.prefix)) throw new Error(`wallet log line ${i + 1} is missing prefix`);
    if (typeof entry.digest !== 'string' || !HEX_64.test(entry.digest)) {
      throw new Error(`wallet log line ${i + 1} is missing sha256 hex digest`);
    }
    if (entry.event === 'asked') counts[walletKindForPrefix(entry.prefix)] += 1;
  }
  return counts;
}

/** Counts distinct question bodies and distinct signed bundles in `passed` from `passedFrom`. */
export function readRelayCounts(passed, passedFrom = 0) {
  if (!Array.isArray(passed)) throw new Error('relay.passed must be an array');
  if (!isSafeIndex(passedFrom, passed.length)) throw new Error('since.passedFrom is out of range');
  const questions = { challenge: new Set(), record: new Set(), identity: new Set() };
  const presentations = { buyer: new Set(), seller: new Set() };

  for (const entry of passed.slice(passedFrom)) {
    if (!isPlainRecord(entry) || typeof entry.path !== 'string' || !isBytes(entry.request)) {
      throw new Error('relay.passed contains an unreadable entry');
    }
    if (entry.path === IDENTITY_PATH) {
      const parsed = readJsonRecord(entry.request, 'identity request body');
      if (isPlainRecord(parsed.buyerIdentityBundle)) {
        presentations.buyer.add(sha256Hex(canonicalize(parsed.buyerIdentityBundle)));
      }
    }
    if (entry.reply !== null) {
      if (!isPlainRecord(entry.reply) || !isBytes(entry.reply.body)) {
        throw new Error('relay.passed reply body is unreadable');
      }
      const isRepliesOk = entry.path === REPLIES_PATH && entry.reply.status === 200;
      if (isRepliesOk && (typeof entry.kind !== 'string' || !REPLY_KINDS.has(entry.kind))) {
        throw new Error(`unknown reply kind on ${REPLIES_PATH}`);
      }
      if (typeof entry.kind === 'string' && QUESTION_KINDS.has(entry.kind)) {
        questions[entry.kind].add(sha256Hex(entry.reply.body));
      }
      if (isRepliesOk && (entry.kind === 'record' || entry.kind === 'identity')) {
        const parsed = readJsonRecord(entry.reply.body, `${entry.kind} reply body`);
        const bundle = Object.hasOwn(parsed, 'identityBundle') ? parsed.identityBundle
          : [parsed.sellerIdentityBundle, parsed.bundle].find(isPlainRecord);
        if (!isPlainRecord(bundle)) {
          throw new Error(`${entry.kind} reply on ${REPLIES_PATH} is missing a known bundle`);
        }
        presentations.seller.add(sha256Hex(canonicalize(bundle)));
      }
    }
  }

  return {
    questions: {
      challenge: questions.challenge.size,
      record: questions.record.size,
      identity: questions.identity.size,
    },
    presentations: {
      buyer: presentations.buyer.size,
      seller: presentations.seller.size,
    },
  };
}

function openReadOnly(dbPath) {
  if (!isNonEmptyString(dbPath)) throw new Error('database path must be a non-empty string');
  return new Database(dbPath, { readonly: true, fileMustExist: true });
}

function requireTable(db, name) {
  const row = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  if (row === undefined) throw new Error(`missing required table: ${name}`);
}

function readRefusals(db, table, jobId, sincePlace) {
  requireTable(db, table);
  let rows;
  if (sincePlace === undefined) {
    rows = db.prepare(`SELECT source, place FROM ${table}`).all();
  } else {
    if (!Number.isSafeInteger(sincePlace) || sincePlace < 0) {
      throw new Error(`invalid refusal place offset for ${table}`);
    }
    rows = db.prepare(`SELECT source, place FROM ${table} WHERE place > ?`).all(sincePlace);
  }
  let connection = 0;
  let job = 0;
  const jobSource = `job ${jobId}`;
  for (const row of rows) {
    if (!isNonEmptyString(row.source) || !Number.isSafeInteger(row.place)) {
      throw new Error(`unreadable refusal row in ${table}`);
    }
    const prefix = REFUSAL_SOURCE_PREFIXES.find(
      (start) => row.source.startsWith(start) && row.source.length > start.length,
    );
    if (prefix === undefined) {
      throw new Error(`unknown refusal source in ${table}`);
    }
    if (row.source === jobSource) job += 1;
    else if (prefix === 'connection ') connection += 1;
  }
  return { connection, job };
}

/** Reads buyer-side database rows for `jobId` read-only. */
export function readBuyerRows(dbPath, jobId, sincePlace) {
  const db = openReadOnly(dbPath);
  try {
    requireTable(db, 'operations');
    const operation = db.prepare('SELECT id FROM operations WHERE job_id = ?').get(jobId);
    if (operation === undefined || !isNonEmptyString(operation.id)) {
      throw new Error(`missing operations row for job ${jobId}`);
    }

    requireTable(db, 'identity_challenges');
    const byOperation = db.pragma('table_info(identity_challenges)').some(({ name }) => name === 'operation_id');
    const challengeRows = byOperation
      ? db.prepare('SELECT state, why AS refusal FROM identity_challenges WHERE operation_id = ? ORDER BY position').all(operation.id)
      : db.prepare('SELECT state, refusal FROM identity_challenges WHERE job = ? ORDER BY place, rowid').all(jobId);
    const buyerChallenges = challengeRows.map((row) => {
      if (row.state === 'failed') {
        if (!isNonEmptyString(row.refusal)) throw new Error('null or empty refusal on failed identity_challenges row');
        return `failed:${row.refusal}`;
      }
      if (typeof row.state === 'string' && CHALLENGE_STATES.has(row.state)) return row.state;
      throw new Error(`unreadable identity_challenges state: ${String(row.state)}`);
    });

    const refusedAtBuyer = readRefusals(db, 'identity_refusals', jobId, sincePlace);
    return { buyerChallenges, refusedAtBuyer };
  } finally {
    db.close();
  }
}

/** Reads seller-side transport database rows for `jobId` read-only. */
export function readSellerRows(transportDbPath, jobId, sincePlace) {
  const db = openReadOnly(transportDbPath);
  try {
    requireTable(db, 'kit_challenges');
    const challengeRows = db
      .prepare('SELECT state, failure FROM kit_challenges WHERE jobId = ? ORDER BY issuedAt, nonce')
      .all(jobId);
    const sellerChallenges = challengeRows.map((row) => {
      if (row.state === 'failed') {
        if (!isNonEmptyString(row.failure)) throw new Error('null or empty failure on failed kit_challenges row');
        const failure = readJsonRecord(Buffer.from(row.failure, 'utf8'), 'kit_challenges.failure');
        if (!isNonEmptyString(failure.code)) throw new Error('missing failure.code on kit_challenges row');
        return `failed:${failure.code}`;
      }
      if (typeof row.state === 'string' && CHALLENGE_STATES.has(row.state)) return row.state;
      throw new Error(`unreadable kit_challenges state: ${String(row.state)}`);
    });

    const refusedAtSeller = readRefusals(db, 'kit_refused_messages', jobId, sincePlace);

    requireTable(db, 'kit_context_admissions');
    const admission = db.prepare('SELECT state FROM kit_context_admissions WHERE jobId = ?').get(jobId);
    let sellerTold = 'none';
    if (admission !== undefined) {
      if (!isNonEmptyString(admission.state)) throw new Error('unreadable kit_context_admissions.state');
      sellerTold = admission.state;
    }

    return { sellerChallenges, refusedAtSeller, sellerTold };
  } finally {
    db.close();
  }
}

/** Counts CompositeVerificationRecord creates by evaluated party and payments from `paymentsFrom`. */
export function readRecordCounts(snapshot, { jobId, buyerClaim, sellerClaim, paymentsFrom = 0 }) {
  if (!isPlainRecord(snapshot) || !Array.isArray(snapshot.creates) || !Array.isArray(snapshot.payments)) {
    throw new Error('node snapshot is unreadable');
  }
  if (!isSafeIndex(paymentsFrom, snapshot.payments.length)) {
    throw new Error('since.paymentsFrom is out of range');
  }
  const buyerAddress = compositeVerificationAddress(jobId, buyerClaim);
  const sellerAddress = compositeVerificationAddress(jobId, sellerClaim);
  let aboutBuyer = 0;
  let aboutSeller = 0;
  for (const create of snapshot.creates) {
    if (!isPlainRecord(create)) throw new Error('snapshot.creates contains an unreadable entry');
    if (create.artifactKind === 'CompositeVerificationRecord') {
      if (create.logicalAddress === buyerAddress) aboutBuyer += 1;
      else if (create.logicalAddress === sellerAddress) aboutSeller += 1;
    }
  }
  return {
    records: { aboutBuyer, aboutSeller },
    payments: snapshot.payments.slice(paymentsFrom).length,
  };
}

/**
 * Reads all counts for `jobId` read-only across the wallet log, relay log,
 * buyer database, seller transport database, and node snapshot.
 * Throws if any required file, table, operations row, or column is missing or unreadable.
 */
export function readTally(world, use) {
  if (!isPlainRecord(world) || !isPlainRecord(use)) throw new TypeError('readTally needs world and use objects');
  const { jobId, walletLog, since = {} } = use;
  if (!isNonEmptyString(jobId)) throw new Error('jobId must be a non-empty string');
  if (!isPlainRecord(since)) throw new TypeError('since must be an object');
  const buyerOutcome = use.buyerOutcome ?? world.buyerOutcome;
  if (!isNonEmptyString(buyerOutcome)) throw new Error('missing buyer outcome');
  const dbPath = world.paths?.dbPath;
  const dataDirectory = world.install?.dataDirectory;
  if (!isNonEmptyString(dataDirectory)) throw new Error('missing seller dataDirectory');
  const transportDbPath = join(dataDirectory, 'transport', 'transport.sqlite');

  // The inert roles have no node proxy. Never report a missing observation as zero.
  let approvalQuestions;
  if (world.proxy !== undefined || since.requestsFrom !== undefined) {
    const requests = world.proxy?.requests, from = since.requestsFrom ?? 0;
    if (!Array.isArray(requests)) throw new Error('missing buyer proxy requests');
    if (!isSafeIndex(from, requests.length)) throw new Error('since.requestsFrom is out of range');
    approvalQuestions = requests.slice(from).filter(entry => entry.method === 'getStorageProof'
      || (entry.httpMethod === 'GET' && entry.path.startsWith('/storage-program/'))).length;
  }
  const wallet = readWalletCounts(walletLog);
  const { questions, presentations } = readRelayCounts(world.relay?.passed, since.passedFrom ?? 0);
  const { buyerChallenges, refusedAtBuyer } = readBuyerRows(dbPath, jobId, since.buyerRefusalPlace);
  const { sellerChallenges, refusedAtSeller, sellerTold } = readSellerRows(
    transportDbPath,
    jobId,
    since.sellerRefusalPlace,
  );
  const { records, payments } = readRecordCounts(world.node?.snapshot?.(), {
    jobId,
    buyerClaim: world.buyerIdentity?.claim,
    sellerClaim: world.sellerClaim,
    paymentsFrom: since.paymentsFrom ?? 0,
  });

  return {
    wallet,
    ...(approvalQuestions === undefined ? {} : { approvalQuestions }),
    questions,
    presentations,
    buyerChallenges,
    sellerChallenges,
    refusedAtBuyer,
    refusedAtSeller,
    records,
    payments,
    told: { buyer: buyerOutcome, seller: sellerTold },
  };
}

/**
 * Starts a small local HTTP server that holds one `ChallengeRecord` and calls
 * `judgeAnswer`. It holds no wallet key and performs no signing.
 */
export async function startInertRole({
  direction,
  jobId,
  buyerClaim,
  sellerClaim,
  requirement,
  nonce,
  until,
  uncertainty = 0,
  onOutcome = () => {},
}) {
  if (!DIRECTIONS.includes(direction)) throw new TypeError(`unknown direction: ${String(direction)}`);
  const evaluator = direction === 'buyerAboutSeller' ? buyerClaim : sellerClaim;
  const subject = direction === 'buyerAboutSeller' ? sellerClaim : buyerClaim;
  const path = direction === 'buyerAboutSeller' ? REPLIES_PATH : IDENTITY_PATH;
  let record = {
    challenge: {
      for: {
        session: { job: jobId, parties: { buyer: buyerClaim, seller: sellerClaim } },
        evaluator,
        subject,
        requirement,
      },
      nonce,
      until,
    },
    state: 'issued',
  };

  const server = createServer(async (req, res) => {
    try {
      if (req.method !== 'POST' || req.url !== path) {
        writeReply(res, { status: 404, header: null, body: Buffer.from(JSON.stringify({ error: 'not_found' })) });
        return;
      }
      const body = await readStreamBytes(req);
      const parsed = readJsonRecord(body, 'inert role answer');
      const answer = { sender: parsed.sender ?? null, job: parsed.job, nonce: parsed.nonce };
      const judged = judgeAnswer(record, answer, { now: parsed.time, uncertainty }, false);
      const outcome = judged.state === 'attempted' && judged.refusal === null ? CHECK_OUTCOMES.proved : judged;
      record = { ...record, state: outcome.state };
      onOutcome({ record, outcome, answer, parsed });
      const label = outcome.refusal === 'already-used' ? 'already-used' : outcome.state;
      const response = {
        kind: outcome.refusal === null ? 'identity' : 'none',
        outcome: label,
        state: outcome.state,
        refusal: outcome.refusal,
        job: outcome.job,
        ...(outcome.state === 'accepted' && outcome.refusal === null && isPlainRecord(parsed.bundle)
          ? { bundle: parsed.bundle }
          : {}),
      };
      writeReply(res, {
        status: outcome.refusal === null ? 200 : 409,
        header: null,
        body: Buffer.from(JSON.stringify(response)),
      });
    } catch (error) {
      writeReply(res, {
        status: 400,
        header: null,
        body: Buffer.from(JSON.stringify({ error: error.message })),
      });
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();

  return Object.freeze({
    url: `http://127.0.0.1:${port}`,
    port,
    path,
    record: () => record,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  });
}
