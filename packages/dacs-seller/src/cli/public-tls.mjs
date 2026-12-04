// One TLS connection to a seller's public origin, held open for a caller: the origin's host is resolved once, every answer
// must be a public address, and one fresh socket to the first answer is handed to the caller's callback and destroyed after
// it. One deadline runs from before the lookup to the end of the callback.
import { isDacsPublicAddressV1 } from '@kynesyslabs/dacs-node/public-json';
import { isPublicEndpoint } from '@kynesyslabs/dacs/wire';
import { PUBLIC_TLS_DEPENDENCIES } from './public-tls-dependencies.mjs';

const HTTPS_PORT = 443;
const MAX_DEADLINE_MS = 60_000;
// More addresses than a host's DNS answer plausibly holds; a longer answer is refused rather than checked.
const MAX_DNS_ANSWERS = 32;
// The code a deadline reached in each phase fails with.
const TIMEOUT_CODES = Object.freeze({ dns: 'public-tls-dns-timeout', handshake: 'public-tls-handshake-timeout', callback: 'public-tls-timeout' });

class PublicTlsError extends Error {
  constructor(code, cause) {
    super(code, cause === undefined ? undefined : { cause });
    this.name = 'PublicTlsError';
    this.code = code;
  }
}

/** The hostname, as a bare literal for an IP, and the port of a canonical https origin; refuses anything else. */
function originTarget(origin) {
  if (!isPublicEndpoint(origin) || new URL(origin).origin !== origin) throw new PublicTlsError('public-tls-origin-invalid');
  const url = new URL(origin);
  const hostname = url.hostname.startsWith('[') ? url.hostname.slice(1, -1) : url.hostname;
  return { hostname, port: url.port === '' ? HTTPS_PORT : Number(url.port) };
}

/**
 * Settles as `pending` does while `signal` is live, and rejects with the signal's reason once it aborts. A value that arrives
 * after the abort goes to `discardLate`, and a late rejection is observed, so neither is used nor left unhandled.
 */
function untilAborted(signal, pending, discardLate = () => {}) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    pending.then((value) => {
      signal.removeEventListener('abort', abort);
      if (signal.aborted) discardLate(value);
      else resolve(value);
    }, (error) => {
      signal.removeEventListener('abort', abort);
      reject(error);
    });
  });
}

async function admittedAddress(hostname, resolveHost, signal) {
  let answers;
  try {
    answers = await untilAborted(signal, Promise.resolve().then(() => resolveHost(hostname)));
  } catch (error) {
    if (signal.aborted) throw error;
    throw new PublicTlsError('public-tls-dns-unavailable', error);
  }
  const addresses = [...new Set(answers)];
  if (addresses.length === 0) throw new PublicTlsError('public-tls-dns-empty');
  if (addresses.length > MAX_DNS_ANSWERS) throw new PublicTlsError('public-tls-dns-oversized');
  if (!addresses.every(isDacsPublicAddressV1)) throw new PublicTlsError('public-tls-address-unsafe');
  return addresses[0];
}

/**
 * Opens one TLS connection to `origin` and awaits `useSocket(socket, signal)` while it stays open, then destroys the socket and
 * returns the callback's value. `origin` must be a canonical https origin. `dependencies` is `{ resolveHost(hostname),
 * connectTls({ address, hostname, port, signal }) }`, production DNS and platform TLS by default. Every resolved address must
 * be public; the connection goes to the first. `deadlineMs` bounds the whole run from before the lookup, and aborting the
 * optional `signal` cancels it. A result that arrives after a timeout or cancellation is discarded, a late socket destroyed.
 * Throws a `public-tls-*` coded error for an invalid origin, a failed, empty, oversized or non-public DNS answer, a timeout
 * (`-dns-timeout`, `-handshake-timeout`, or `public-tls-timeout` in the callback) or a cancellation (`public-tls-cancelled`,
 * with the caller's reason as cause). A platform TLS failure, a socket error and the callback's own error are thrown as they
 * are. Throws TypeError for a deadline that is not an integer from 1 to 60,000 ms.
 */
export async function withAdmittedTlsConnection({ origin, deadlineMs, signal }, dependencies = PUBLIC_TLS_DEPENDENCIES, useSocket) {
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs <= 0 || deadlineMs > MAX_DEADLINE_MS) throw new TypeError('public TLS deadline is out of range');
  const { hostname, port } = originTarget(origin);
  const controller = new AbortController();
  let phase = 'dns', socket;
  const timer = setTimeout(() => controller.abort(new PublicTlsError(TIMEOUT_CODES[phase])), deadlineMs);
  const cancel = () => controller.abort(new PublicTlsError('public-tls-cancelled', signal.reason));
  if (signal?.aborted) cancel();
  else signal?.addEventListener('abort', cancel, { once: true });
  try {
    if (controller.signal.aborted) throw controller.signal.reason;
    const address = await admittedAddress(hostname, dependencies.resolveHost, controller.signal);
    phase = 'handshake';
    const connecting = Promise.resolve().then(() => dependencies.connectTls({ address, hostname, port, signal: controller.signal }));
    socket = await untilAborted(controller.signal, connecting, (late) => late.destroy());
    phase = 'callback';
    socket.on('error', (error) => controller.abort(error));
    return await untilAborted(controller.signal, Promise.resolve().then(() => useSocket(socket, controller.signal)));
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
    socket?.destroy();
  }
}
