// Unshipped test seam: runs seller tests against a copy of this package instead of the checkout. When DACS_SELLER_UNDER_TEST
// names the copy's root, a process that preloads this file with --import resolves every import of the checkout's src/ or bin/ to
// the same file in the copy, refuses to load any checkout src/ or bin/ module, and admits the copy's operation guard as
// kit-guard-fixture.mjs admits the checkout's. It also appends evidence lines to UNDER_TEST_EVIDENCE in the copy's root:
// `{ entry }`, the main script of each process that preloads it, and `{ src }`, each module it loaded from the copy. Child
// processes inherit the preload, so a `dacs-seller start` child records its bin too. Without the variable it changes nothing.
import { appendFileSync } from 'node:fs';
import { register } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isMainThread } from 'node:worker_threads';

/** The variable naming the root of the package copy under test. */
export const PACKAGE_UNDER_TEST_ENV = 'DACS_SELLER_UNDER_TEST';
/** The file, in the copy's root, of what each process loaded from the copy. */
export const UNDER_TEST_EVIDENCE = 'under-test.jsonl';
/** The package parts a copy holds: what its modules import or read relative to themselves. */
export const PACKAGE_PARTS = ['bin', 'src', 'vectors', 'package.json'];
const CHECKOUT = new URL('../../', import.meta.url).href;
const REDIRECTED = ['src/', 'bin/'].map((part) => CHECKOUT + part);
const fromCheckout = (url) => REDIRECTED.some((prefix) => url.startsWith(prefix));
let hooks = null;
const loadedFromCopy = new Set();

const record = (evidence, entry) => appendFileSync(evidence, `${JSON.stringify(entry)}\n`);

/** Hook entry: keeps the copy's root URL and evidence file. */
export async function initialize(data) {
  hooks = data;
}

/** Hook entry: resolves a checkout src/ or bin/ module to the copy's file. */
export async function resolve(specifier, context, nextResolve) {
  const resolved = await nextResolve(specifier, context);
  return fromCheckout(resolved.url) ? { ...resolved, url: hooks.copy + resolved.url.slice(CHECKOUT.length) } : resolved;
}

/** Hook entry: refuses a checkout src/ or bin/ module, so nothing falls back to the checkout; records each module of the copy once. */
export async function load(url, context, nextLoad) {
  if (fromCheckout(url)) throw new Error(`TEST ${url} would load from the checkout, not the package under test`);
  if (url.startsWith(hooks.copy) && !loadedFromCopy.has(url)) {
    loadedFromCopy.add(url);
    record(hooks.evidence, { src: url });
  }
  return nextLoad(url, context);
}

const root = process.env[PACKAGE_UNDER_TEST_ENV];
// The hooks thread loads this file too; only the process's own thread installs the hooks.
if (isMainThread && root !== undefined) {
  const data = { copy: pathToFileURL(join(root, '/')).href, evidence: join(root, UNDER_TEST_EVIDENCE) };
  register(import.meta.url, { data });
  record(data.evidence, { entry: process.argv[1] ?? null });
  const { registerKitGuardFixture } = await import('./kit-guard-fixture.mjs');
  registerKitGuardFixture([new URL('src/kit-operation-guard.mjs', data.copy).href]);
}
