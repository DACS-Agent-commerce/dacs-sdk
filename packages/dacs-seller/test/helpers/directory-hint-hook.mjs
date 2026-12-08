// Module-customization hook behind directory-hint-routing.mjs. It serves three unshipped substitutes, each built on the real
// module (loaded under the REAL query): the public TLS dependency pair, which answers through the pair a test routes or else the
// production one; the admitted-connection helper, which a test may wrap; and, for a `?limit=<n>` URL only, the Directory hint
// module with its byte bound set to n. It lives outside `files` and `src`.
const REAL = '?directory-hint-real';
const SLOT = "globalThis[Symbol.for('dacs.test.directoryHint')]";
const BOUND_DECLARATION = 'const DIRECTORY_HINT_MAX_BYTES = 16384;';
let urls = {};

/** Receives `{ dependencies, helper, hint }`, the URLs of the three modules, from `register(..., { data })`. */
export async function initialize(data) {
  urls = data;
}

const servedModule = (source) => ({ format: 'module', source, shortCircuit: true });
const SUBSTITUTES = {
  dependencies: (real) => `import { PUBLIC_TLS_DEPENDENCIES as real } from ${real};
const pair = () => ${SLOT}?.pair ?? real;
export const PUBLIC_TLS_DEPENDENCIES = Object.freeze({ resolveHost: (hostname) => pair().resolveHost(hostname), connectTls: (input) => pair().connectTls(input) });`,
  helper: (real) => `import { withAdmittedTlsConnection as real } from ${real};
export function withAdmittedTlsConnection(options, dependencies, useSocket) {
  const wrap = ${SLOT}?.wrapHelper;
  return wrap ? wrap(real, options, dependencies, useSocket) : real(options, dependencies, useSocket);
}`,
};

/** Serves the substitutes; every other module, the REAL copies included, loads unchanged. Throws if the bound line changed shape. */
export async function load(url, context, nextLoad) {
  const substitute = Object.keys(SUBSTITUTES).find((name) => urls[name] === url);
  if (substitute !== undefined) return servedModule(SUBSTITUTES[substitute](JSON.stringify(url + REAL)));
  const [path, query] = url.split('?');
  if (path !== urls.hint || !/^limit=\d+$/.test(query ?? '')) return nextLoad(url, context);
  const loaded = await nextLoad(url, context);
  const source = String(loaded.source);
  if (!source.includes(BOUND_DECLARATION)) throw new Error(`the Directory hint bound declaration is missing from ${path}`);
  return { ...loaded, source: source.replace(BOUND_DECLARATION, `const DIRECTORY_HINT_MAX_BYTES = ${query.slice('limit='.length)};`) };
}
