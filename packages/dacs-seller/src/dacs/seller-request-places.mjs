// Per-purchase request places and raw-byte code lookup for the seller HTTP handler.
// Requests carrying a recognized purchase code use their purchase's allowance; all other requests share the general allowance.
import { createHash } from 'node:crypto';

const CAPABILITY = /^[A-Za-z0-9_-]{43}$/;
const CLAIM = /^did:demos:agent:[0-9a-f]{64}$/;
const MAX_ENTRIES = 1024;
const MAX_READING = 256;
const MAX_ENDED_REQUESTS = 60;
const OWN_ENDED_REQUESTS = 2;
const LATE_STAGES = new Set(['ended', 'paid']);
const STAGE_LIMITS = Object.freeze({
  started: Object.freeze({ requests: 10, atOnce: 2 }),
  open: Object.freeze({ requests: 60, atOnce: 3 }),
  signed: Object.freeze({ requests: 60, atOnce: 3 }),
  ended: Object.freeze({ requests: 12, atOnce: 2 }),
  paid: Object.freeze({ requests: 12, atOnce: 2 }),
});

// Scan literal field names and string values in the bounded body once. Ignore payload data,
// including quoted field names. The route still admits the JSON and verifies every proof.
function requestFields(bytes) {
  const text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8');
  const tokens = /"((?:[^"\\]|\\.)*)"([ \t\r\n]*:)?|[{}[\],]|"/g;
  const stack = [], fields = Object.create(null);
  let key = null, name = null;
  for (const [token, string, colon] of text.matchAll(tokens)) {
    if (token === '"') return null;
    if (colon) {
      key = string;
      if (stack.length === 1 && (key === 'claim' || key === 'capability')) name = key;
      if (key === 'jobId') {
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
  return fields;
}

// The custody tables are initialized lazily by the session store. Read only the indexed
// projection needed for admission, including the live generation in the same statement.
export function createJobLook({ db, now, holdsRecordedPayment }, paths) {
  let byDigest, byStart;
  return (rawBody, path) => {
    const command = path === paths.commands;
    if (!command && path !== paths.bootstrap && path !== paths.identity) return null;
    if (!(rawBody instanceof Uint8Array) || rawBody.byteLength === 0) return null;
    const fields = requestFields(rawBody);
    if (!fields?.scope) return null;
    const jobId = fields.scope;
    if (!command) {
      if (fields.capability !== undefined || !CLAIM.test(fields.claim)) return null;
      byStart ??= db.prepare(`SELECT 1 FROM seller_delegated_keys
        WHERE jobId = ? AND claim = ? AND status = 'live' AND generation = 0 AND expiresAt > ?`);
      return byStart.get(jobId, fields.claim, now()) ? { jobId, stage: 'started' } : null;
    }
    if (!CAPABILITY.test(fields.capability) || fields.body !== jobId || fields.delegation !== jobId) return null;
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
    if (row.agreementHash === null) return null;
    return { jobId, stage: holdsRecordedPayment(jobId) === true ? 'paid' : 'ended' };
  };
}

function createBucket(capacity, windowMs, now) {
  const maxScaled = capacity * windowMs;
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
    full: () => refill() === maxScaled,
    ready() {
      refill();
      return scaled >= windowMs;
    },
    draw() {
      scaled -= windowMs;
    },
  };
}

// General requests keep the handler's fixed window. Purchase allowances refill evenly.
export function createRequestPlaces({ now, maxConcurrent, maxRequestsPerWindow, windowMs, jobOf = null }, SellerTransportError) {
  const forOthers = jobOf === null ? maxConcurrent : Math.ceil(maxConcurrent / 2);
  const ceilings = Object.freeze({
    started: forOthers,
    open: maxConcurrent - Math.floor(maxConcurrent / 8),
    signed: maxConcurrent,
    ended: forOthers,
    paid: maxConcurrent,
  });
  const started = createBucket(maxRequestsPerWindow, windowMs, now);
  const endedShared = createBucket(MAX_ENDED_REQUESTS, windowMs, now);
  const reading = new Set();
  let active = 0, windowStart = now(), requests = 0;

  const newEntry = (stage) => {
    const { atOnce, requests } = STAGE_LIMITS[stage];
    return { active: 0, atOnce, requests: createBucket(requests, windowMs, now),
      own: LATE_STAGES.has(stage) ? createBucket(OWN_ENDED_REQUESTS, windowMs, now) : null };
  };

  // Each class has a bounded table. Only fully restored idle entries can be reused.
  // At capacity, a shared bucket limits additional entries as well as requests. Remember
  // their individual draws through a change of stage, including work still in flight.
  const refilled = (entry) => !entry.active && entry.requests.full() && (!entry.own || entry.own.full());
  const capacity = Math.max(MAX_ENTRIES, maxConcurrent);
  const pools = Object.fromEntries(Object.keys(STAGE_LIMITS).map((stage) => [stage, {
    entries: new Map(), overflow: newEntry(stage),
  }]));
  const related = { open: 'signed', signed: 'open', ended: 'paid', paid: 'ended' };
  const entryFor = ({ jobId, stage }) => {
    const pool = pools[stage];
    const current = pool.entries.get(jobId) ?? pools[related[stage]]?.entries.get(jobId);
    if (current) return current;
    if (pool.entries.size >= capacity) {
      for (const [id, entry] of pool.entries) {
        if (refilled(entry)) pool.entries.delete(id);
      }
    }
    // A bucket can admit at most twice its capacity in one window. Keep room for
    // longer-running requests too, even when their buckets have fully refilled.
    if (pool.entries.size >= capacity + 2 * STAGE_LIMITS[stage].requests + maxConcurrent) return null;
    const entry = newEntry(stage);
    entry.pool = pool;
    if (pool.entries.size >= capacity) entry.overflow = pool.overflow;
    return entry;
  };

  const known = (rawBody, path) => {
    if (jobOf === null || rawBody === null) return null;
    try {
      const found = jobOf(rawBody, path);
      return found && typeof found.jobId === 'string' && Object.hasOwn(ceilings, found.stage) ? found : null;
    } catch {
      return null;
    }
  };

  const take = (rawBody, path) => {
    const job = known(rawBody, path);
    let entry = null, overflow = null;
    if (job === null) {
      const time = now();
      if (time - windowStart >= windowMs) { windowStart = time; requests = 0; }
      if (++requests > maxRequestsPerWindow || active >= forOthers) return null;
    } else {
      if (active >= ceilings[job.stage]) return null;
      entry = entryFor(job);
      if (!entry) return null;
      overflow = entry.pool === pools[job.stage] ? entry.overflow : null;
      if (entry.active >= entry.atOnce || (overflow && overflow.active >= overflow.atOnce)) return null;
      const needed = [entry.requests];
      if (overflow) needed.push(overflow.requests);
      if (job.stage === 'started') needed.push(started);
      if (job.stage === 'ended') {
        const own = (overflow ?? entry).own;
        needed.push(own.ready() ? own : endedShared);
      }
      if (!needed.every((one) => one.ready())) return null;
      for (const one of needed) one.draw();
      entry.pool.entries.set(job.jobId, entry);
      entry.active++;
      if (overflow) overflow.active++;
    }
    active++;
    let ended = false;
    return Object.freeze({
      end() {
        if (ended) return;
        ended = true;
        active--;
        if (entry !== null) entry.active--;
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
      chunks.push(chunk);
    };
    const end = () => {
      if (done) return;
      done = true;
      cleanup();
      resolve(Buffer.concat(chunks));
    };
    const timer = setTimeout(() => pauseAndError(new SellerTransportError('body_timeout', 408)), timeoutMs);
    while (reading.size >= MAX_READING) reading.values().next().value.evict();
    reading.add(reader);
    req.on('data', data);
    req.once('end', end);
    req.once('error', error);
    req.once('aborted', aborted);
  });

  return Object.freeze({ take, read });
}
