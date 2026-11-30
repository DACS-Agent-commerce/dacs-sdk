// Module-customization hook behind listing-confirmation-trap.mjs. For each listed module it serves a substitute that
// re-exports the real module (loaded under the REAL query) and replaces named exports: a `trap` export records its name and
// throws when called; a `close-fails` export returns the real factory's result with a `close()` that closes it and then
// rejects. Unshipped, like the guard and anchor-spy hooks.
const REAL = '?listing-trap-real';
let substitutes = {};

/** Receives `{ substitutes: { [url]: { [exportName]: 'trap' | 'close-fails' } } }` from `register(..., { data })`. */
export async function initialize(data) {
  substitutes = data.substitutes;
}

const replacement = (name, kind) => kind === 'trap'
  ? `export function ${name}() { (globalThis[Symbol.for('dacs.test.listingTraps')] ??= []).push(${JSON.stringify(name)}); throw new Error('TEST trap: ${name} was called'); }`
  : `export function ${name}(...args) { const made = real.${name}(...args); return Object.freeze({ ...made, close: async () => { await made.close(); throw new Error('TEST close failed'); } }); }`;

/** Serves the substitute for a listed module URL; the REAL copy and every other module load unchanged. */
export async function load(url, context, nextLoad) {
  const exports = substitutes[url];
  if (exports === undefined) return nextLoad(url, context);
  const real = JSON.stringify(url + REAL);
  const source = [`export * from ${real};`, `import * as real from ${real};`,
    ...Object.entries(exports).map(([name, kind]) => replacement(name, kind))].join('\n');
  return { format: 'module', source, shortCircuit: true };
}
