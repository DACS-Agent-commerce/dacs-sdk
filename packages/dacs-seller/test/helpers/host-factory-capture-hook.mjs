// Module-customization hook behind the packed README run. It serves the installed host source with two records and nothing else
// changed: `globalThis.hostStartCalls` counts each call of startSellerHost that reached its option check, and
// `globalThis.hostFactoryLeases` and `globalThis.hostFactoryResults` keep the lease each capability factory was given and what it
// returned. The README example then runs unchanged, and the run reads the lease and the capabilities the host was actually given.
// Unshipped, like the guard hook.
let hostUrl = null;

/** Receives the URL of the installed host module a `register(..., { data })` call asks this hook to serve. */
export async function initialize(data) {
  hostUrl = data.hostUrl;
}

// Each edit's text must occur exactly once in the host source, so a changed host fails here instead of loading unrecorded.
const EDITS = [
  ['const { dataDirectory, buildCapabilities } = admitStartOptions(options);',
    '(globalThis.hostStartCalls ??= []).push(true);\n  const { dataDirectory, buildCapabilities } = admitStartOptions(options);'],
  ['const result = await buildCapabilities(ownership.lease(dataDirectory));',
    'const lease = ownership.lease(dataDirectory);\n    (globalThis.hostFactoryLeases ??= []).push(lease);\n    const result = await buildCapabilities(lease);\n    (globalThis.hostFactoryResults ??= []).push(result);'],
];

/** Serves the listed host module with its records; every other module loads unchanged. Throws if an edit's text is not found once. */
export async function load(url, context, nextLoad) {
  const loaded = await nextLoad(url, context);
  if (url !== hostUrl) return loaded;
  let source = String(loaded.source);
  for (const [from, to] of EDITS) {
    if (source.split(from).length !== 2) throw new Error(`the host capture cannot find, once, in ${url}: ${from}`);
    source = source.replace(from, () => to);
  }
  return { ...loaded, source };
}
