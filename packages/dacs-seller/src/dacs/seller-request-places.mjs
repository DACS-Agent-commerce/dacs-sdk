// Per-purchase request places and raw-byte code lookup for the seller HTTP handler.
// Requests carrying a live purchase code use their purchase's allowance; all other requests share the general allowance.
import { createHash } from 'node:crypto';
import { SellerTransportError } from './seller-transport-auth.mjs';

const CAPABILITY = /"capability"\s*:\s*"([A-Za-z0-9_-]{43})"/g;
const CLAIM = /"claim"\s*:\s*"(did:demos:agent:[0-9a-f]{64})"/g;
const JOB = /"jobId"\s*:\s*"([^"\\]{1,200})"/g;

const MAX_ENTRIES = 1024;
const MAX_READING = 256;
const STAGE_LIMITS = Object.freeze({
  started: Object.freeze({ requests: 10, atOnce: 2 }),
  open: Object.freeze({ requests: 60, atOnce: 3 }),
  signed: Object.freeze({ requests: 60, atOnce: 3 }),
});

function lastMatch(text, pattern) {
  let found = null;
  pattern.lastIndex = 0;
  for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) found = match[1];
  return found;
}

/**
 * Builds a raw-byte lookup for the job a purchase code belongs to, or null when none applies.
 * Whatever it finds only chooses a queue; the routes still check everything themselves.
 */
export function createJobLook({ capabilityJob, readSession, now }) {
  return (rawBody) => {
    if (!(rawBody instanceof Uint8Array) || rawBody.byteLength === 0) return null;
    const text = Buffer.from(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength).toString('utf8');
    const capability = lastMatch(text, CAPABILITY);
    if (capability !== null) {
      const found = capabilityJob(createHash('sha256').update(capability, 'utf8').digest('hex'));
      if (found !== null && found !== undefined) return found;
    }
    const claim = lastMatch(text, CLAIM);
    const jobId = lastMatch(text, JOB);
    if (claim === null || jobId === null) return null;
    const session = readSession(jobId);
    if (session?.status === 'live' && session.claim === claim && session.expiresAt > now()) return { jobId, stage: 'started' };
    return null;
  };
}

function createBucket(capacity, windowMs, now) {
  const maxScaled = capacity * windowMs;
  let scaled = maxScaled;
  let at = now();
  const refill = () => {
    const time = now();
    const dt = Math.min(windowMs, Math.max(0, time - at));
    scaled = Math.min(maxScaled, scaled + dt * capacity);
    at = time;
  };
  return {
    ready() {
      refill();
      return scaled >= windowMs;
    },
    draw() {
      scaled -= windowMs;
    },
  };
}

/**
 * Tracks per-purchase concurrency and evenly refilled request allowances, plus bounded unfinished body reads.
 * Returns a frozen `{ take(rawBody | null) => { end() } | null, read(req, { timeoutMs, maxBytes }) => Promise<Buffer> }`.
 */
export function createRequestPlaces({ now, maxConcurrent, maxRequestsPerWindow, windowMs, jobOf = null }) {
  const forOthers = jobOf === null ? maxConcurrent : Math.ceil(maxConcurrent / 2);
  const ceilings = Object.freeze({
    started: forOthers,
    open: maxConcurrent - Math.floor(maxConcurrent / 8),
    signed: maxConcurrent,
  });
  const others = createBucket(maxRequestsPerWindow, windowMs, now);
  const started = createBucket(maxRequestsPerWindow, windowMs, now);
  const entries = new Map();
  const reading = new Set();
  let active = 0;

  const entryKey = (job) => `${job.stage === 'started' ? 'started' : 'capability'}:${job.jobId}`;

  const evictIdle = () => {
    for (const [key, value] of entries) {
      if (value.active === 0) {
        entries.delete(key);
        return;
      }
    }
  };

  const known = (rawBody) => {
    if (jobOf === null || rawBody === null) return null;
    try {
      const found = jobOf(rawBody);
      return found && typeof found.jobId === 'string' && Object.hasOwn(ceilings, found.stage) ? found : null;
    } catch {
      return null;
    }
  };

  const take = (rawBody) => {
    const job = known(rawBody);
    const ceiling = job === null ? forOthers : ceilings[job.stage];
    const key = job === null ? null : entryKey(job);
    let entry = key === null ? null : entries.get(key) ?? null;
    if (active >= ceiling || (entry !== null && entry.active >= entry.atOnce)) return null;
    const needed = job === null ? [others] : job.stage === 'started' ? (entry === null ? [started] : [entry.requests, started]) : (entry === null ? [] : [entry.requests]);
    if (!needed.every((one) => one.ready())) return null;
    if (key !== null) {
      if (entry === null) {
        if (entries.size >= MAX_ENTRIES) evictIdle();
        const limits = STAGE_LIMITS[job.stage];
        entry = { active: 0, atOnce: limits.atOnce, requests: createBucket(limits.requests, windowMs, now) };
        needed.push(entry.requests);
        entry.requests.ready();
      } else {
        entries.delete(key);
      }
      entries.set(key, entry);
    }
    for (const one of needed) one.draw();
    active++;
    if (entry !== null) entry.active++;
    let ended = false;
    return Object.freeze({
      end() {
        if (ended) return;
        ended = true;
        active--;
        if (entry !== null) entry.active--;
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
