// Per-purchase request places and raw-byte code lookup for the seller HTTP handler.
// Requests carrying a recognized purchase code use their purchase's allowance; all other requests share the general allowance.
import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';

const CAPABILITY = /^[A-Za-z0-9_-]{43}$/;
const CLAIM = /^did:demos:agent:[0-9a-f]{64}$/;
const MAX_ENTRIES = 1024;
const MAX_READING = 256;
// A command in a 64 KiB body has far fewer. A body with more is a general request.
const MAX_TOKENS = 8192;
// While a payment is in progress the buyer's program asks again every second, and after the approval it also looks up
// each answer first. The counts of a signed order leave twice that pace, also right after a restart. Its six places at once
// hold the running payment, the four reports that may wait for it, and one more that is told it is in progress.
const STAGE_LIMITS = Object.freeze({
  started: Object.freeze({ requests: 30, atOnce: 2 }),
  open: Object.freeze({ requests: 60, atOnce: 3 }),
  signed: Object.freeze({ requests: 240, atOnce: 6 }),
  ended: Object.freeze({ requests: 240, atOnce: 2 }),
});

// Scan literal field names and string values in the bounded body once. Ignore payload data,
// including quoted field names. The route still admits the JSON and verifies every proof.
function requestFields(bytes) {
  if (!isUtf8(bytes)) return null;
  const text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8');
  const tokens = /"((?:[^"\\]|\\.)*)"([ \t\r\n]*:)?|[{}[\],]|"/g;
  const stack = [], fields = Object.create(null);
  let key = null, name = null, count = 0;
  for (const [token, string, colon] of text.matchAll(tokens)) {
    if (token === '"' || ++count > MAX_TOKENS) return null;
    if (colon) {
      key = string;
      if (stack.length === 1 && (key === 'claim' || key === 'capability')) name = key;
      if (key === 'jobId') {
        if (stack.length === 1) name = 'reply';
        if (stack.length === 2 && (stack[1] === 'scope' || stack[1] === 'body')) name = stack[1];
        if (stack.length === 3 && stack[1] === 'delegation' && stack[2] === 'payload') name = 'delegation';
      }
      continue;
    }
    if (name !== null) {
      if (string === undefined || Object.hasOwn(fields, name)) return null;
      fields[name] = string;
    }
    if (token === '{' || token === '[') stack.push(token === '[' ? null : key);
    if (token === '}' || token === ']') stack.pop();
    key = null;
    name = null;
  }
  if (!fields.scope && !fields.reply) return null;
  try { JSON.parse(text); } catch { return null; }
  return fields;
}

// The custody tables are initialized lazily by the session store. Read only the indexed
// projection needed for admission, including the live generation in the same statement.
export function createJobLook({ db, now }, paths) {
  let byDigest, byStart;
  return (rawBody, path) => {
    // A reply names its job beside the capability; a command names it in its scope and body.
    const reply = path === paths.replies, command = path === paths.commands;
    if (!command && !reply && path !== paths.bootstrap && path !== paths.identity) return null;
    if (!(rawBody instanceof Uint8Array) || rawBody.byteLength === 0) return null;
    const fields = requestFields(rawBody);
    const jobId = reply ? fields?.reply : fields?.scope;
    if (!jobId) return null;
    if (!command && !reply) {
      if (fields.capability !== undefined || !CLAIM.test(fields.claim)) return null;
      byStart ??= db.prepare(`SELECT 1 FROM seller_delegated_keys
        WHERE jobId = ? AND claim = ? AND status = 'live' AND generation = 0 AND expiresAt > ?`);
      return byStart.get(jobId, fields.claim, now()) ? { jobId, stage: 'started' } : null;
    }
    if (!CAPABILITY.test(fields.capability) || (command && fields.body !== jobId) || fields.delegation !== jobId) return null;
    const digest = createHash('sha256').update(fields.capability, 'utf8').digest('hex');
    byDigest ??= db.prepare(`SELECT c.jobId, c.agreementHash, c.expiresAt, c.delegation_expires_at
      FROM seller_delegated_capabilities c JOIN seller_delegated_keys k ON k.jobId = c.jobId AND k.generation = c.generation
      WHERE c.capabilityDigest = ? AND k.status = 'live'`);
    const row = byDigest.get(digest);
    if (!row || row.jobId !== jobId) return null;
    const time = now();
    if (row.expiresAt > time && row.delegation_expires_at > time) {
      return { jobId, stage: row.agreementHash === null ? 'open' : 'signed' };
    }
    return row.agreementHash === null ? null : { jobId, stage: 'ended' };
  };
}

function createBucket(capacity, windowMs, now) {
  let maxScaled = capacity * windowMs;
  let scaled = maxScaled;
  let at = now();
  const refill = () => {
    const time = Math.max(at, now());
    const dt = Math.min(windowMs, Math.max(0, time - at));
    scaled = Math.min(maxScaled, scaled + dt * capacity);
    at = time;
    return scaled;
  };
  return {
    ready() {
      refill();
      return scaled >= windowMs;
    },
    draw() {
      scaled -= windowMs;
    },
    // A larger capacity from now on. What was drawn stays drawn.
    grow(larger) {
      refill();
      scaled += (larger - capacity) * windowMs;
      capacity = larger;
      maxScaled = larger * windowMs;
    },
  };
}

// General requests keep the handler's fixed window. Purchase allowances refill evenly.
export function createRequestPlaces({ now, maxConcurrent, maxRequestsPerWindow, windowMs, jobOf = null }, SellerTransportError) {
  const general = { active: 0, limit: maxConcurrent };
  const totals = {
    started: { active: 0, limit: maxConcurrent },
    open: { active: 0, limit: 2 * maxConcurrent - Math.floor(maxConcurrent / 4) },
  };
  const started = createBucket(maxRequestsPerWindow, windowMs, now);
  const reading = new Set();
  let windowStart = now(), requests = 0;

  const newEntry = (stage) => {
    const { atOnce, requests } = STAGE_LIMITS[stage];
    return { active: 0, atOnce, requests: createBucket(requests, windowMs, now) };
  };

  // Only starts and unsigned orders use the shared overflow allowance. An overflow
  // bucket can admit at most twice its capacity per window plus work still active.
  const capacity = Math.max(MAX_ENTRIES, 2 * maxConcurrent);
  const pools = Object.fromEntries(['started', 'open', 'signed', 'ended'].map((stage) => [stage, {
    entries: new Map(), idle: new Map(), overflow: totals[stage] ? newEntry(stage) : null,
  }]));
  // The idle queue is in release order. Reclaim a bounded number per visit, even
  // after a long pause. A request removes its entry from this queue until it ends.
  const reclaim = (pool, time) => {
    let removed = 0;
    for (const [id, since] of pool.idle) {
      if (time - since < windowMs || removed === 4) break;
      pool.idle.delete(id);
      pool.entries.delete(id);
      removed++;
    }
  };
  const entryFor = ({ jobId, stage }) => {
    const pool = pools[stage];
    const time = now();
    for (const table of Object.values(pools)) reclaim(table, time);
    if (stage === 'signed' && pools.open.entries.has(jobId)) {
      const entry = pools.open.entries.get(jobId);
      pools.open.entries.delete(jobId);
      pools.open.idle.delete(jobId);
      entry.pool = pool;
      entry.overflow = null;
      entry.atOnce = STAGE_LIMITS.signed.atOnce;
      entry.requests.grow(STAGE_LIMITS.signed.requests);
      pool.entries.set(jobId, entry);
      if (!entry.active) pool.idle.set(jobId, time);
    }
    const current = pool.entries.get(jobId) ?? (stage === 'open' ? pools.signed.entries.get(jobId) : null);
    if (current) return current;
    if (pool.overflow && pool.entries.size >= capacity + 2 * STAGE_LIMITS[stage].requests + 2 * maxConcurrent) return null;
    const entry = newEntry(stage);
    entry.pool = pool;
    if (pool.entries.size >= capacity) entry.overflow = pool.overflow;
    return entry;
  };

  const known = (rawBody, path) => {
    if (jobOf === null || rawBody === null) return null;
    try {
      const found = jobOf(rawBody, path);
      if (!found || typeof found.jobId !== 'string' || !found.jobId) return null;
      return typeof found.stage === 'string' && Object.hasOwn(STAGE_LIMITS, found.stage) ? found : null;
    } catch {
      return null;
    }
  };

  // Only an order saved as two-sided shares its running command; an ordinary order, or one whose profile cannot be read, does not.
  const savedTwoSided = (twoSidedCommand, jobId) => {
    try { return twoSidedCommand(jobId) === true; } catch { return false; }
  };

  const take = (rawBody, path, twoSidedCommand = null) => {
    const job = known(rawBody, path);
    const total = job === null ? general : totals[job.stage];
    // A run that started before the signature keeps its entry when the order becomes signed, so its repeat still finds it.
    const command = (job?.stage === 'open' || job?.stage === 'signed') && twoSidedCommand !== null;
    let entry = null, overflow = null;
    if (job === null) {
      const time = now();
      if (time - windowStart >= windowMs) { windowStart = time; requests = 0; }
      if (++requests > maxRequestsPerWindow || general.active >= general.limit) return null;
    } else {
      entry = entryFor(job);
      if (!entry) return null;
      overflow = entry.overflow;
      // Only a run that passed the capability and session checks can share. Each
      // arrival still spends its rate allowance and faces the same checks again.
      const joining = command && entry.commands?.some(bytes => bytes.equals(rawBody)) && savedTwoSided(twoSidedCommand, job.jobId);
      if (!joining && ((total && total.active >= total.limit) || entry.active >= entry.atOnce || (overflow && overflow.active >= overflow.atOnce))) return null;
      const needed = [entry.requests];
      if (overflow) needed.push(overflow.requests);
      if (job.stage === 'started') needed.push(started);
      if (!needed.every((one) => one.ready())) return null;
      for (const one of needed) one.draw();
      if (joining) return Object.freeze({ end() {} });
      entry.pool.idle.delete(job.jobId);
      entry.pool.entries.set(job.jobId, entry);
      entry.active++;
      if (overflow) overflow.active++;
    }
    if (total) total.active++;
    let ended = false;
    // An order's first command saves its kind only while it runs. So every command names its run here, and `savedTwoSided`
    // decides when an equal one arrives.
    const shareCommand = id => {
      if (ended || id !== job.jobId) return;
      const bytes = Buffer.from(rawBody);
      (entry.commands ??= []).push(bytes);
      return () => { entry.commands = entry.commands.filter(item => item !== bytes); };
    };
    return Object.freeze({
      ...(command && { shareCommand }),
      end() {
        if (ended) return;
        ended = true;
        if (total) total.active--;
        if (entry !== null && --entry.active === 0) entry.pool.idle.set(job.jobId, now());
        if (overflow) overflow.active--;
      },
    });
  };

  const read = (req, { timeoutMs, maxBytes }) => new Promise((resolve, reject) => {
    let total = 0;
    let done = false;
    const chunks = [];
    const reader = { evict: () => pauseAndError(new SellerTransportError('body_timeout', 408)) };
    const cleanup = () => {
      reading.delete(reader);
      clearTimeout(timer);
      req.off('data', data);
      req.off('end', end);
      req.off('error', error);
      req.off('aborted', aborted);
    };
    const error = (cause) => {
      if (done) return;
      done = true;
      cleanup();
      reject(cause);
    };
    const pauseAndError = (cause) => {
      if (done) return;
      done = true;
      cleanup();
      req.pause();
      reject(cause);
    };
    const aborted = () => error(new SellerTransportError('body_interrupted', 408));
    const data = (chunk) => {
      total += chunk.byteLength;
      if (total > maxBytes) {
        pauseAndError(new SellerTransportError('body_too_large', 413));
        return;
      }
      if (chunk.byteLength) {
        reading.delete(reader);
        reading.add(reader);
        chunks.push(chunk);
      }
    };
    const end = () => {
      if (done) return;
      done = true;
      cleanup();
      resolve(Buffer.concat(chunks));
    };
    const timer = setTimeout(() => pauseAndError(new SellerTransportError('body_timeout', 408)), timeoutMs);
    // Readers are ordered by the last byte received, or arrival for an empty
    // body. A full set ends the one that waited longest, never the new one.
    if (reading.size >= MAX_READING) reading.values().next().value.evict();
    reading.add(reader);
    req.on('data', data);
    req.once('end', end);
    req.once('error', error);
    req.once('aborted', aborted);
  });

  return Object.freeze({ take, read });
}
