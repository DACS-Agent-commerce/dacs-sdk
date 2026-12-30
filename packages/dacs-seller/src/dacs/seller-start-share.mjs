// Who gets a busy seller's next start. Starts follow the caller's hourly start allowance over a 75-minute span:
// they come free one by one, and only a wallet that holds the price and has not used its own hourly allowance
// takes part. Nothing is reserved: a wallet that stops asking drops out.
import { createHmac, randomBytes } from 'node:crypto';
import { parseCanonicalClaimReference, sameCanonicalClaimIdentity } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_LIMITS } from '@kynesyslabs/dacs/wire';
import { boundedCall, isBoundedCallTimeout } from './bounded-call.mjs';
import { SellerTransportError } from './seller-transport-auth.mjs';

// Ten minutes for a commitment request after a challenge plus five for reads and block wait.
const START_SPAN_MS = 4_500_000;
const HOUR_MS = 3_600_000;
const ASKED_WITHIN_MS = 30_000;
const HINT_STEP_MS = 60_000;
const MAX_WAITING = 64;
const MAX_FAILED = 1024;
const MAX_FUNDS_READS = 8;
const BALANCE_TIMEOUT_MS = 10_000;

const isTime = (value) => Number.isSafeInteger(value) && value >= 0;
const busy = () => { throw new SellerTransportError('context_challenge_limit', 429); };
const buyerBusy = () => { throw new SellerTransportError('buyer_context_challenge_limit', 429); };

// Whether one more start fits at `at`, after `times` (newest first) and `taking` starts in progress.
const fits = (times, taking, at, burst, every) =>
  times.every((time, index) => (index + 2 + taking - burst) * every <= Math.max(0, at - time));

// Earliest milliseconds from `at` until another start can fit, or at most 0 when one fits now.
const waitUntilFree = (times, taking, at, burst, every) => {
  let wait = taking >= burst ? every : 0;
  for (let index = 0; index < times.length; index += 1) {
    const step = index + 2 + taking - burst;
    if (step > 0) wait = Math.max(wait, times[index] + Math.min(step * every, START_SPAN_MS) - at);
  }
  return wait;
};

// Changes after every start at or above the newest recorded time, including two in the same millisecond.
const drawKey = (times) => (times.length === 0 ? '0' : `${times[0]}:${times.filter((time) => time === times[0]).length}`);
// Canonical identity without advisory query parameters, so one wallet maps to one ticket and failure mark.
const claimKey = (buyer) => {
  const parsed = parseCanonicalClaimReference(buyer);
  return parsed === null ? buyer : `${parsed.identity.scheme}:${parsed.identity.identifier}`;
};

/**
 * Coordinates seller starts over `db`'s `kit_challenges` table for `maxStartsPerHour` starts per 75-minute span
 * (and `maxStartsPerBuyerPerHour` per wallet, default 5). `now()` supplies the clock in milliseconds, `random(n)`
 * supplies at least 32 secret bytes for the in-memory draw, and `holdsPrice(buyer)` resolves to `true` only when
 * the buyer's wallet holds the price. If the clock steps back while a start is in progress, the ledger's hourly
 * limits still hold. The issue callback checks its supplied guard inside the ledger transaction before staging an answer.
 * Returns frozen `{ run({ jobId, buyer }, issue), nextFreeInMs() }`.
 */
export function createStartShare({ db, now, holdsPrice, maxStartsPerHour, maxStartsPerBuyerPerHour = 5, random = randomBytes, paced = true }) {
  if (typeof db?.prepare !== 'function') throw new TypeError('db must provide prepare');
  if (typeof now !== 'function') throw new TypeError('now must be a function');
  if (typeof holdsPrice !== 'function') throw new TypeError('holdsPrice must be a function');
  if (typeof random !== 'function') throw new TypeError('random must be a function');
  if (!Number.isSafeInteger(maxStartsPerHour) || maxStartsPerHour < 1) throw new TypeError('maxStartsPerHour must be a positive integer');
  if (!Number.isSafeInteger(maxStartsPerBuyerPerHour) || maxStartsPerBuyerPerHour < 1) throw new TypeError('maxStartsPerBuyerPerHour must be a positive integer');
  const rawSecret = random(32);
  if (!ArrayBuffer.isView(rawSecret) || rawSecret.byteLength < 32) throw new TypeError('random must return at least 32 bytes');
  const secret = Buffer.from(rawSecret.buffer.slice(rawSecret.byteOffset, rawSecret.byteOffset + rawSecret.byteLength));
  const burst = Math.max(1, Math.floor(maxStartsPerHour / 4));
  const every = Math.ceil(START_SPAN_MS / (maxStartsPerHour - burst + 1));
  const recent = db.prepare('SELECT issuedAt, buyer FROM kit_challenges WHERE issuedAt > ? ORDER BY issuedAt DESC');
  const open = db.prepare("SELECT 1 FROM kit_challenges WHERE jobId = ? AND state = 'issued' AND expiresAt > ?");
  const waiting = new Map(), failed = new Map(), starting = new Set();
  let taking = 0, reading = 0, issuedEpoch = 0;

  const readNow = () => {
    const at = now();
    if (!isTime(at)) throw new SellerTransportError('peer_clock_invalid', 503);
    return at;
  };
  const funded = async (buyer) => {
    if (reading >= MAX_FUNDS_READS) busy();
    reading += 1;
    try { return await boundedCall(() => holdsPrice(buyer), { timeoutMs: BALANCE_TIMEOUT_MS }); } catch (cause) {
      throw new SellerTransportError('seller_session_unavailable', 503, { cause });
    } finally {
      reading -= 1;
    }
  };
  const ticket = (buyer, draw) => createHmac('sha256', secret).update(`${draw}:`).update(buyer).digest('hex');
  // A failed start changes no draw; its wallet stands behind every other wallet until the next start.
  const standBehind = (buyer, draw) => {
    for (const [other, failedIn] of failed) if (failedIn !== draw) failed.delete(other);
    failed.delete(buyer);
    if (failed.size >= MAX_FAILED) failed.delete(failed.keys().next().value);
    failed.set(buyer, draw);
  };
  // Picks the draw's winner among wallets still asking, evicting expired entries and future times after a clock setback.
  const winner = (draw, at) => {
    for (const [buyer, askedAt] of waiting) if (at - askedAt >= ASKED_WITHIN_MS || askedAt > at) waiting.delete(buyer);
    const order = [...waiting.keys()]
      .map((buyer) => [`${failed.get(buyer) === draw ? 1 : 0}${ticket(buyer, draw)}`, buyer])
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    if (order.length > MAX_WAITING) waiting.delete(order.at(-1)[1]);
    return order[0][1];
  };
  const buyerStarts = (rows, at, buyer) =>
    rows.filter((row) => row.issuedAt > at - HOUR_MS && sameCanonicalClaimIdentity(row.buyer, buyer)).length;

  return Object.freeze({
    nextFreeInMs() {
      const at = readNow(), times = recent.all(at - START_SPAN_MS).map((row) => row.issuedAt);
      const wait = waitUntilFree(times, taking, at, burst, every);
      return wait <= 0 ? 0 : Math.ceil(wait / HINT_STEP_MS) * HINT_STEP_MS;
    },
    async run({ jobId, buyer }, issue) {
      const firstAt = readNow();
      if (open.get(jobId, firstAt) !== undefined) return issue(() => {});
      if (typeof buyer !== 'string' || buyer.length === 0) busy();
      if (buyerStarts(recent.all(firstAt - START_SPAN_MS), firstAt, buyer) >= maxStartsPerBuyerPerHour) buyerBusy();
      if (await funded(buyer) !== true) busy();
      const at = readNow(), rows = recent.all(at - START_SPAN_MS), times = rows.map((row) => row.issuedAt);
      if (buyerStarts(rows, at, buyer) >= maxStartsPerBuyerPerHour) buyerBusy();
      const who = claimKey(buyer), draw = paced ? `${drawKey(times)}:${issuedEpoch}` : null;
      if (starting.has(who)) busy();
      if (paced) {
        waiting.set(who, at);
        if (winner(draw, at) !== who) busy();
        if (taking >= burst || !fits(times, taking, at, burst, every)) busy();
        waiting.delete(who);
      } else if (times.filter(time => time > at - HOUR_MS).length + taking >= maxStartsPerHour) busy();
      starting.add(who);
      taking += 1;
      let active = true;
      const assertActive = () => { if (!active) throw new SellerTransportError('seller_session_unavailable', 503); };
      try {
        const result = await boundedCall(() => issue(assertActive), { timeoutMs: DACS_SELLER_HTTP_LIMITS.maxSignedLifetimeMs });
        issuedEpoch += 1;
        return result;
      } catch (error) {
        if (paced) standBehind(who, draw);
        if (isBoundedCallTimeout(error)) throw new SellerTransportError('seller_session_unavailable', 503, { cause: error });
        throw error;
      } finally {
        active = false;
        starting.delete(who);
        taking -= 1;
      }
    },
  });
}
