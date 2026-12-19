// Test-only module hook for the testnet buy command's packaged-seller purchase: it serves the client's internal pinned
// HTTPS connector from a substitute whose `send` forwards to the test's injected `fetchImpl`, so a scripted seller
// responder answers the seller routes without a public TLS connection. Nothing else loads differently, and the
// substitute is never shipped. Register it with the connector URL:
// `register('./testnet-buy-https-loader.mjs', import.meta.url, { data: { url: CONNECTOR_URL } })`, and set
// `globalThis.__dacsTestnetBuyFetchImpl` to the same fetch the command is given before the purchase starts.
const adapterSource = replayTimeoutMs => `
const DEFAULT_DEADLINE_MS = 10_000;
const REPLAY_TIMEOUT_MS = ${JSON.stringify(replayTimeoutMs)};

/** The substitute connector error, kept name-compatible with the client's own class. */
export class SellerHttpsConnectorError extends Error {
  constructor(phase, causeCode, message, cause) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = 'SellerHttpsConnectorError';
    this.code = causeCode === 'tls' ? 'seller_tls_unusable' : 'seller_https_failed';
    this.causeCode = causeCode;
    this.phase = phase;
    this.dispatched = ['resolve', 'admit', 'connect', 'tls', 'prepare'].includes(phase) ? false : 'unknown';
  }
}

/** Returns a connector whose send reads the test's injected fetch and maps one response to {status, headers, body}. */
export function createSellerHttpsConnector() {
  return Object.freeze({
    async send(options) {
      const fetchImpl = globalThis.__dacsTestnetBuyFetchImpl;
      if (typeof fetchImpl !== 'function') throw new SellerHttpsConnectorError('admit', 'other', 'no test fetch is installed');
      const controller = new AbortController();
      const command = REPLAY_TIMEOUT_MS && options.body && JSON.parse(Buffer.from(options.body)).body?.route;
      const timer = setTimeout(() => controller.abort(new DOMException('the seller read exceeded its deadline', 'AbortError')), command ? options.deadlineMs : REPLAY_TIMEOUT_MS ?? options.deadlineMs ?? DEFAULT_DEADLINE_MS);
      try {
        try { options.beforeTransmit?.(); }
        catch (cause) { throw new SellerHttpsConnectorError('prepare', 'other', 'seller request stopped before transmission', cause); }
        const answer = await fetchImpl(new URL(options.path, options.origin).href, { method: options.method ?? 'GET',
          headers: options.headers, body: options.body, signal: controller.signal, redirect: 'error' });
        const bytes = new Uint8Array(await answer.arrayBuffer());
        const body = options.maxResponseBytes === undefined ? bytes : bytes.subarray(0, options.maxResponseBytes);
        return { status: answer.status, headers: Object.fromEntries(answer.headers), body };
      } finally { clearTimeout(timer); }
    },
  });
}
`;

let connectorUrl, source;

/** Receives the URL of the one connector module this hook serves. */
export async function initialize({ url, replayTimeoutMs }) {
  connectorUrl = url;
  source = adapterSource(replayTimeoutMs);
}

/** Serves the fetch-backed substitute for the connector module; every other module loads unchanged. */
export async function load(url, context, nextLoad) {
  if (url !== connectorUrl) return nextLoad(url, context);
  return { format: 'module', shortCircuit: true, source };
}
