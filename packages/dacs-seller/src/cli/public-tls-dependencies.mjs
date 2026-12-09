// The production DNS lookup and TLS connection withAdmittedTlsConnection uses: no environment, CA or address override.
import { isIP } from 'node:net';
import tls from 'node:tls';
import { resolveDacsPublicHostV1 } from '@kynesyslabs/dacs-node/public-json';

/**
 * Opens a fresh platform TLS connection to `address` and `port` for `hostname`, and resolves with the socket on
 * `secureConnect` only, after platform TLS has verified the chain and the host. A DNS name is sent as SNI and checked as the
 * host; an IP literal sends no SNI, and the host checked is `address`, which for a literal is the literal itself. On an error
 * or an abort of `signal` the socket is destroyed and the promise rejects with the platform error or the abort reason.
 */
function connectTls({ address, hostname, port, signal }) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const socket = tls.connect({ host: address, port, ...(isIP(hostname) === 0 ? { servername: hostname } : {}), rejectUnauthorized: true });
    const settle = () => {
      signal.removeEventListener('abort', abort);
      socket.off('error', fail);
      socket.off('secureConnect', ready);
    };
    const fail = (error) => {
      settle();
      socket.destroy();
      reject(error);
    };
    const abort = () => fail(signal.reason);
    const ready = () => {
      settle();
      resolve(socket);
    };
    signal.addEventListener('abort', abort, { once: true });
    socket.once('error', fail);
    socket.once('secureConnect', ready);
  });
}

/**
 * The production pair `{ resolveHost, connectTls }`: `resolveHost` is the public DNS lookup (an IP literal resolves to itself),
 * `connectTls` the platform TLS connection above. Frozen.
 */
export const PUBLIC_TLS_DEPENDENCIES = Object.freeze({ resolveHost: resolveDacsPublicHostV1, connectTls });
