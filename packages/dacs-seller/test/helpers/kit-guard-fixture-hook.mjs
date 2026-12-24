// Module-customization hook behind kit-guard-fixture-register.mjs. It serves the guard module's own source with the
// switch declaration replaced by a variable that starts at the value the guard's URL was registered with ('off' or
// 'testnet-tp1') and a test-only setter, so the substitute can never drift from the real guard's functions and error
// class. It lives outside `files` and `src`: the package ships no way to admit.
const SHIPPED_DECLARATION = /^export const KIT_OPERATION_GUARD = '(?:off|testnet-tp1)';$/gm;
const SUBSTITUTED_DECLARATION = /^export let KIT_OPERATION_GUARD = /m;
const SETTER = 'export function setKitOperationGuardForTest(value) { KIT_OPERATION_GUARD = value; }';
const initialByUrl = new Map();

/**
 * Receives the guard URLs and the initial value of a `register(..., { data })` call. Throws, registering none of them,
 * if one URL is already served with another initial value, so a later registration cannot change an earlier one.
 */
export async function initialize({ guardUrls, initial }) {
  for (const url of guardUrls) {
    if (initialByUrl.has(url) && initialByUrl.get(url) !== initial) throw new Error(`the guard fixture already serves ${url} starting at '${initialByUrl.get(url)}', not '${initial}'`);
  }
  for (const url of guardUrls) initialByUrl.set(url, initial);
}

/**
 * Serves a registered guard module with its one shipped switch declaration, 'off' or 'testnet-tp1', replaced by a
 * variable that starts at the URL's registered value, plus the setter; every other module loads unchanged. A source
 * already substituted (the hook registered twice) is returned as it is. Throws unless there is exactly one shipped
 * declaration.
 */
export async function load(url, context, nextLoad) {
  const loaded = await nextLoad(url, context);
  if (!initialByUrl.has(url)) return loaded;
  const source = String(loaded.source);
  if (SUBSTITUTED_DECLARATION.test(source)) return loaded;
  const declarations = source.match(SHIPPED_DECLARATION) ?? [];
  if (declarations.length !== 1) throw new Error(`the guard fixture cannot find the switch declaration in ${url}`);
  return { ...loaded, source: source.replace(declarations[0], `export let KIT_OPERATION_GUARD = '${initialByUrl.get(url)}';\n${SETTER}`) };
}
