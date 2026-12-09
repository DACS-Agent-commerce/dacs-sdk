// Registers directory-hint-hook.mjs for this process. Imported before any kit module loads, it lets a test route the production
// public TLS pair (which `listing publish` reaches through the Directory hint) to a harness pair, wrap the admitted-connection
// helper, or load the hint module with a lowered byte bound. Unshipped, like the guard and listing-trap hooks.
import { register } from 'node:module';

const source = (path) => new URL(`../../src/cli/${path}`, import.meta.url).href;
register('./directory-hint-hook.mjs', import.meta.url, { data: { dependencies: source('public-tls-dependencies.mjs'), helper: source('public-tls.mjs'),
  hint: source('directory-hint.mjs') } });
const slot = (globalThis[Symbol.for('dacs.test.directoryHint')] ??= { pair: null, wrapHelper: null });

/** Answers the production TLS pair through `pair.dependencies` (`{ resolveHost, connectTls }`, read at each call) until the test ends. */
export function routeDirectoryHint(t, pair) {
  slot.pair = { resolveHost: (hostname) => pair.dependencies.resolveHost(hostname), connectTls: (input) => pair.dependencies.connectTls(input) };
  t.after(() => { slot.pair = null; });
}

/** Runs withAdmittedTlsConnection as `wrap(real, options, dependencies, useSocket)` until the test ends. */
export function wrapTlsHelper(t, wrap) {
  slot.wrapHelper = wrap;
  t.after(() => { slot.wrapHelper = null; });
}

/** The URL of directory-hint.mjs served with its byte bound set to `limit`. */
export const limitedHintUrl = (limit) => `${source('directory-hint.mjs')}?limit=${limit}`;
