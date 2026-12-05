// A loopback HTTPS root between a buyer process and the shared fixture node. It forwards each request to the node unchanged and
// can hold one chosen request, before forwarding it or after forwarding it, so a test can stop a buyer process at that request.
// It never answers in the node's place: a held request is either never forwarded or never answered.
import { createServer } from 'node:https';

// The parsed JSON of a request body, or null when it is not JSON.
function parsedBody(body) {
  try { return JSON.parse(body); } catch { return null; }
}

// The node method a parsed request body names: a nodeCall message, or an execute stage such as confirmTx or broadcastTx.
function methodOf(parsed) {
  const call = parsed?.params?.[0];
  return call?.message || call?.extra || null;
}

/**
 * Starts the proxy on 127.0.0.1 with the TLS `key` and `cert`, forwarding to `nodeFetch` (the shared node's `fetch`). Resolves
 * `{ endpoint, requests, hold, close }`: `endpoint` is the https root, `requests` lists `{ method, forwarded }` for each request
 * in arrival order, `hold({ method, phase, matches })` arms one hold of the next request naming `method` whose parsed body
 * `matches(body)` accepts (every such request when `matches` is not given; `phase` 'request' holds it unforwarded, 'response'
 * forwards it and keeps the answer) and resolves `{ method, phase, body }` once it holds one, and `close()` destroys every open
 * connection, held ones included, and stops listening. Throws a TypeError without a key and cert.
 */
export async function startBuyerRpcProxy({ nodeFetch, key, cert }) {
  if (!key || !cert) throw new TypeError('the buyer proxy needs a TLS key and certificate');
  const requests = [], armed = [];
  const server = createServer({ key, cert }, async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('utf8'), parsed = parsedBody(body), method = methodOf(parsed), seen = { method, forwarded: false };
    requests.push(seen);
    const index = armed.findIndex((entry) => entry.method === method && entry.matches(parsed)), hold = index === -1 ? null : armed.splice(index, 1)[0];
    const report = () => hold.report({ method, phase: hold.phase, body: parsed });
    if (hold?.phase === 'request') return report();
    seen.forwarded = true;
    let answer;
    try {
      const forwarded = await nodeFetch(new URL(request.url, endpoint).href, { method: request.method, headers: { 'content-type': 'application/json' }, ...(body ? { body } : {}) });
      answer = { status: forwarded.status, type: forwarded.headers.get('content-type') ?? 'application/json', bytes: Buffer.from(await forwarded.arrayBuffer()) };
    } catch {
      answer = { status: 502, type: 'text/plain', bytes: Buffer.alloc(0) };
    }
    if (hold?.phase === 'response') return report();
    response.writeHead(answer.status, { 'content-type': answer.type }).end(answer.bytes);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const endpoint = `https://127.0.0.1:${server.address().port}/`;
  const hold = ({ method, phase, matches = () => true }) => {
    if (!['request', 'response'].includes(phase)) throw new TypeError('phase must be request or response');
    return new Promise((report) => { armed.push({ method, phase, matches, report }); });
  };
  const close = () => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
  return { endpoint, requests, hold, close };
}
