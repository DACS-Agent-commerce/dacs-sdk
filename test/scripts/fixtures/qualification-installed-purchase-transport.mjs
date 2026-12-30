import { createServer } from "node:http";
import { randomUUID } from "node:crypto";

const LIMIT = 2 << 20;
const deadline = 20_000;
const worlds = new Map();

async function bytes(stream) {
  const chunks = [];
  let length = 0;
  for await (const chunk of stream) {
    length += chunk.length;
    if (length > LIMIT) throw new Error("fixture_exchange_oversized");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** Opens the world's local bridge. Only the leased child can reach the three fixture origins. */
export async function openBridge({ origins, route, fresh, node, after }) {
  const worldToken = randomUUID(), pending = new Set();
  let active, launched = false;
  async function handle(request, response) {
    const encoded = await bytes(request);
    const call = JSON.parse(encoded);
    if (!active || call.lease !== active.id || request.url !== "/" + worldToken || request.method !== "POST") throw Error("fixture_lease_invalid");
    node.exchanges.push(encoded.length);
    const { origin, pathname } = new URL(call.url);
    node.routes.push({ origin, path: pathname, method: call.method });
    if (!Object.values(origins).includes(origin)) throw Error("fixture_origin_invalid");
    const result = await route(call, active);
    const payload = JSON.stringify({ status: result.status, headers: Object.fromEntries(result.headers),
      body: (await bytes(result.body)).toString("base64"), clockAheadMs: node.buyerClockAheadMs });
    if (Buffer.byteLength(payload) > LIMIT) throw Error("fixture_exchange_oversized");
    node.exchanges.push(Buffer.byteLength(payload));
    response.writeHead(200, { "content-type": "application/json" });
    response.end(payload);
  }
  const server = createServer((req, res) => {
    const task = handle(req, res).catch(() => res.destroy()).finally(() => pending.delete(task));
    pending.add(task);
  });
  after(async () => {
    worlds.delete(worldToken);
    active?.release?.();
    server.closeAllConnections();
    await new Promise(done => server.close(done));
    await Promise.all(pending);
  });
  await new Promise((done, reject) => server.once("error", reject).listen(0, "127.0.0.1", done));
  worlds.set(worldToken, signalAfter => {
    if (active) throw Error("fixture_child_active");
    if (!launched) fresh();
    launched = true;
    node.feeReadback = false;
    active = { id: randomUUID(), signalAfter };
    return { current: active, async end() {
      active.release?.();
      await Promise.all(pending);
      active = undefined;
    } };
  });
  return Object.freeze({ bridgeUrl: "http://127.0.0.1:" + server.address().port, worldToken, origins });
}

/** Acquires a single launch lease or rejects simultaneous use. */
export function leaseFor(loader, signalAfter) {
  return worlds.get(loader.worldToken)(signalAfter);
}

/** Installs the bounded, local-only child dispatcher and returns its seller connector. */
export function installFixtureTransport({ bridgeUrl, worldToken, origins, lease }) {
  const localFetch = globalThis.fetch, clock = Date.now;
  // A world that sets `buyerClockAheadMs` moves the child's Date.now with its next answer.
  let aheadMs = 0;
  Date.now = () => clock() + aheadMs;
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(input);
    if (!Object.values(origins).includes(url.origin)) throw Error("fixture_origin_invalid");
    const body = JSON.stringify({ lease, url: url.href, method: init.method ?? "GET", headers: Object.fromEntries(new Headers(init.headers)),
      body: init.body == null ? undefined : Buffer.from(init.body).toString("base64") });
    if (Buffer.byteLength(body) > LIMIT) throw Error("fixture_exchange_oversized");
    const timeout = AbortSignal.timeout(deadline);
    const response = await localFetch(bridgeUrl + "/" + worldToken, { method: "POST", body, redirect: "error",
      signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout });
    const answer = JSON.parse(await bytes(response.body));
    aheadMs = answer.clockAheadMs ?? 0;
    return new Response(Buffer.from(answer.body, "base64"), { status: answer.status, headers: answer.headers });
  };
  return async call => {
    await call.prepareTransmit?.();
    call.beforeTransmit?.();
    const response = await fetch(call.origin + call.path, { method: call.method, headers: call.headers, body: call.body, signal: call.signal });
    return { status: response.status, headers: Object.fromEntries(response.headers), body: new Uint8Array(await bytes(response.body)) };
  };
}
