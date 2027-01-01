import { setTimeout as delay } from 'node:timers/promises';
import { OperationError } from '../client-errors.mjs';

export const MAX_START_WAIT_MS = 480_000;
const MAX_HINT_MS = 4_500_000;
const RETRY_MS = 10_000;

// A public hint can defer the first signature only. An unreadable hint leaves admission to the seller.
export async function checkStartHint(connector, origin) {
  let ms;
  try {
    const reply = await connector.send({ origin, path: '/status', method: 'GET', headers: { accept: 'application/json' },
      deadlineMs: 5_000, maxResponseBytes: 1024, maxResponseHeaderBytes: 8192 });
    if (reply.status !== 200) return;
    ms = JSON.parse(Buffer.from(reply.body).toString('utf8'))?.nextStartFreeInMs;
  } catch { return; }
  if (Number.isSafeInteger(ms) && ms > MAX_START_WAIT_MS && ms <= MAX_HINT_MS) {
    const minutes = Math.ceil(ms / 60_000);
    throw Object.assign(new OperationError('seller_start_waiting', `This seller is busy. Its next free start is in about ${minutes} minutes. Nothing was signed and nothing was paid.`), { httpStatus: 202 });
  }
}

// An unsigned hint is display-only. It cannot change the local deadline or authorize another request.
export function busyBootstrap(answer, now) {
  const hint = answer.headers['retry-after'];
  let ms;
  if (typeof hint === 'string' && /^\d+$/.test(hint)) ms = Number(hint) * 1000;
  else if (typeof hint === 'string' && Number.isFinite(Date.parse(hint)) && new Date(hint).toUTCString() === hint) ms = Date.parse(hint) - now();
  else {
    try { ms = JSON.parse(Buffer.from(answer.body).toString('utf8'))?.nextStartFreeInMs; } catch { /* optional */ }
  }
  const seconds = Number.isSafeInteger(ms) && ms > 0 ? Math.ceil(ms / 1000) : 0;
  const wait = seconds ? ` The seller suggests waiting ${seconds} second${seconds === 1 ? '' : 's'}.` : '';
  return Object.assign(new OperationError('seller_start_waiting',
    `This seller is busy.${wait} Nothing was paid. The wallet only signed its request to start. Choose Check status to try again.`,
    { manualRetry: true }), { httpStatus: 202 });
}

// Each retry uses the same saved bootstrap request and goes through the normal dispatch checks.
export async function untilStartFree(ask, now, generatedAt, expire) {
  const deadline = generatedAt + MAX_START_WAIT_MS;
  for (let left = 5; ; left--) {
    if (now() >= deadline) return expire();
    let answer;
    try { answer = await ask(); } catch (error) {
      if (error?.code !== 'seller_start_waiting' || error.details?.manualRetry) throw error;
      if (now() >= deadline) return expire();
      if (left === 0) throw error;
      await delay(RETRY_MS);
      continue;
    }
    return now() >= deadline ? expire() : answer;
  }
}

export async function finishTwoSidedBootstrap(gate, operation, challenge, now, expire, save) {
  const deadline = operation.state.protocol.sessionBegin.challengeScope.generatedAt + MAX_START_WAIT_MS;
  if (now() >= deadline) return expire();
  const result = await gate.identityStep(operation, prepare => {
    const { patch, message } = prepare(challenge);
    if (now() >= deadline) return null;
    return { operation: save(patch), message };
  });
  // Expiry records a rejection and throws. Keep that write outside the identity transaction.
  return result === null ? expire() : result;
}
