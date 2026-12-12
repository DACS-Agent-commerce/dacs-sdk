// Opt-in admission of the answers a Node child fetches through the `undici` package. npm's bundled node-gyp downloads its
// headers that way, outside the http and https modules bounded-npm-http.cjs wraps, so each `fetch` it makes gets the
// same limits: response bytes, gzip expansion and a per-request deadline that moves with every chunk.
const Module = require("node:module");
const { Readable } = require("node:stream");
const { NPM_HTTP_TIMEOUT_MS, NPM_TARBALL_MAX_BYTES, NPM_TARBALL_MAX_UNPACKED_BYTES, readBoundedResponse } = require("./bounded-npm-http.cjs");

const timeoutError = () => Object.assign(new Error("ETIMEDOUT npm HTTP deadline"), { code: "ETIMEDOUT" });
const WITHOUT_BODY = new Set([101, 204, 205, 304]);

/** Returns `fetch` with the limits above. Its answer is read whole and handed back as a new Response with the same status, headers and url. */
function boundFetch(fetch) {
  return async function boundedFetch(input, init = {}) {
    const abort = new AbortController();
    if (init.signal?.aborted) abort.abort(init.signal.reason);
    else init.signal?.addEventListener("abort", () => abort.abort(init.signal.reason), { once: true });
    let timer, stream;
    const arm = () => { clearTimeout(timer); timer = setTimeout(() => abort.abort(timeoutError()), NPM_HTTP_TIMEOUT_MS); };
    arm();
    try {
      const headers = new Headers(init.headers);
      headers.set("accept-encoding", "identity");
      const response = await fetch(input, { ...init, headers, signal: abort.signal });
      if (WITHOUT_BODY.has(response.status) || !response.body) return response;
      stream = Object.assign(Readable.fromWeb(response.body), { headers: Object.fromEntries(response.headers) });
      const bytes = await readBoundedResponse(stream, NPM_TARBALL_MAX_BYTES, true, NPM_TARBALL_MAX_UNPACKED_BYTES, abort.signal, arm);
      const admitted = new Response(bytes, { status: response.status, statusText: response.statusText, headers: response.headers });
      return Object.defineProperty(admitted, "url", { value: response.url });
    } finally {
      clearTimeout(timer);
      stream?.destroy();
    }
  };
}

if (process.env.DACS_BOUNDED_NPM_HTTP === "1") {
  const load = Module._load, bounded = new WeakMap();
  Module._load = function (request, ...rest) {
    const loaded = load.call(this, request, ...rest);
    if (request !== "undici" || typeof loaded?.fetch !== "function") return loaded;
    if (!bounded.has(loaded)) bounded.set(loaded, Object.create(loaded, { fetch: { value: boundFetch(loaded.fetch), enumerable: true } }));
    return bounded.get(loaded);
  };
}
module.exports = { boundFetch };
