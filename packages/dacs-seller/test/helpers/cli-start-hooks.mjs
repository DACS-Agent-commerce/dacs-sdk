// Unshipped test hooks for seller command tests. `redirectImport` registers this file as a module-customization hook that points
// one shipped module's import of another at a stand-in, so a test can record or replace what the shipped module calls without
// any test-only branch in the package. `recordCalls` builds such a stand-in for one exported function. Register before the
// shipped module is first imported; a module already loaded keeps its imports.
import { register } from 'node:module';

const redirects = [];
const CALL_LOGS = Symbol.for('dacs-seller test: recorded calls');

/**
 * Points every import of the module whose URL ends with `target`, made from a module whose URL ends with `from`, at the module
 * URL `replacement`. Imports made from any other module, the stand-in's own included, resolve unchanged.
 */
export function redirectImport({ target, from, replacement }) {
  register(import.meta.url, { data: { target, from, replacement } });
}

/**
 * Records every call `from`'s module makes to `name`, exported by the module whose URL ends with `target`, and still calls the
 * real export with the same arguments and returns its result. The module's other exports pass through unchanged. Returns the
 * live list of calls `{ args, result }`, in call order; `result` is absent when the real export threw. A test that sets
 * `list.replaceResult = (result) => replacement` makes the caller get the replacement instead; `result` stays the real one.
 */
export function recordCalls({ target, from, name }) {
  const realUrl = new URL(`../..${target}`, import.meta.url).href;
  const logs = (globalThis[CALL_LOGS] ??= {});
  const log = (logs[`${from}->${target}#${name}`] ??= []);
  const key = JSON.stringify(`${from}->${target}#${name}`);
  const source = `import { ${name} as real } from ${JSON.stringify(realUrl)};\nexport * from ${JSON.stringify(realUrl)};\n`
    + `export function ${name}(...args) { const log = globalThis[Symbol.for(${JSON.stringify(CALL_LOGS.description)})][${key}], call = { args }; log.push(call);`
    + ' call.result = real(...args); return log.replaceResult ? log.replaceResult(call.result) : call.result; }\n';
  redirectImport({ target, from, replacement: `data:text/javascript,${encodeURIComponent(source)}` });
  return log;
}

/**
 * The host's capabilities with their listener on port 0, so the host's own listen picks a free port. seller.json takes no port 0, and
 * a free port chosen before the listen can be taken by another process in between.
 */
export const listeningOnFreePort = (capabilities) => ({ ...capabilities, listener: { ...capabilities.listener, port: 0 } });

/** Hook entry: keeps each redirect a `register` call passed. */
export async function initialize(data) {
  redirects.push(data);
}

/** Hook entry: resolves a redirected import to its stand-in; every other import resolves unchanged. */
export async function resolve(specifier, context, nextResolve) {
  const resolved = await nextResolve(specifier, context);
  const parent = context.parentURL ?? '';
  const match = redirects.find((redirect) => parent.endsWith(redirect.from) && resolved.url.endsWith(redirect.target));
  return match ? { ...resolved, url: match.replacement } : resolved;
}
