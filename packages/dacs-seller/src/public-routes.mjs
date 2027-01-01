// The seller's public GET routes: the signed discovery document, and the unsigned health, readiness and status answers a
// monitor reads. None of them names a job, buyer, path, key or count.
import { DACS_SELLER_DISCOVERY_PATH } from '@kynesyslabs/dacs/wire';
import { SellerTransportError } from './dacs/seller-transport-auth.mjs';

// A health, readiness or status body stays far under this; one over it is refused, never sent.
const MAX_STATUS_BODY_BYTES = 1024;
const HEALTH_PATH = '/health';
const READY_PATH = '/ready';
const STATUS_PATH = '/status';
const PATHS = new Set([DACS_SELLER_DISCOVERY_PATH, HEALTH_PATH, READY_PATH, STATUS_PATH]);

function statusBody(status, body) {
  const bytes = Buffer.from(JSON.stringify(body), 'utf8');
  if (bytes.byteLength > MAX_STATUS_BODY_BYTES) throw new SellerTransportError('seller_status_too_large', 500);
  return { status, bytes };
}

/**
 * The public routes over the host's `readiness`, its discovery publisher (`discovery`) and its `listingPin`.
 * Returns a frozen `{ serves(path), answer(path) }`. `serves(path)` is true only for the exact discovery path, `/health`, `/ready` and
 * `/status` (no query, trailing slash, case variant or encoded alias). `answer(path)` resolves `{ status, bytes }`: discovery 200 with
 * the publisher's bytes; `/health` 200 `{"serving":true}`, which reads no readiness; `/ready` 200 when ready, else 503, with
 * `{ ready, causes }`; `/status` 200 with `{ ready, causes, listingPin, discovery }`, `discovery` being the cached document's times or
 * null. A delegated host includes nextStartFreeInMs when available. It throws the publisher's refusal, or SellerTransportError `seller_status_too_large` 500 for a body over 1 KiB.
 */
export function createPublicRoutes({ readiness, discovery, listingPin, nextStartFreeInMs }) {
  return Object.freeze({
    serves: (path) => PATHS.has(path),
    async answer(path) {
      if (path === DACS_SELLER_DISCOVERY_PATH) return { status: 200, bytes: await discovery.serve() };
      if (path === HEALTH_PATH) return statusBody(200, { serving: true });
      const { ready, causes } = readiness.current();
      if (path === READY_PATH) return statusBody(ready ? 200 : 503, { ready, causes });
      const status = { ready, causes, listingPin, discovery: discovery.times() };
      try { status.nextStartFreeInMs = nextStartFreeInMs?.(); } catch { /* The hint is optional. */ }
      return statusBody(200, status);
    },
  });
}
