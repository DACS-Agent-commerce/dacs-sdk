// The host's listen step: the server listens, or the start fails with a code and a reason the operator can act on.

// The reason for each system error an operator can fix. Every other failure is 'other'.
const REASONS = new Map([['EADDRINUSE', 'address-in-use'], ['EACCES', 'not-permitted'], ['EPERM', 'not-permitted'], ['EADDRNOTAVAIL', 'address-not-available']]);

const listenerUnavailable = (cause) => Object.assign(new Error('listener_unavailable: the host cannot listen on its address', { cause }),
  { code: 'listener_unavailable', reason: REASONS.get(cause.code) ?? 'other' });

/**
 * Makes `server` listen on `host` and `port` and resolves once it does. Rejects with an Error of code `listener_unavailable` when it
 * cannot: its `reason` is `address-in-use`, `not-permitted`, `address-not-available` or `other`, and its `cause` the system's error.
 */
export async function listenOrRefuse(server, { host, port }) {
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen({ host, port, exclusive: true }, () => { server.off('error', reject); resolve(); });
    });
  } catch (cause) { throw listenerUnavailable(cause); }
}
