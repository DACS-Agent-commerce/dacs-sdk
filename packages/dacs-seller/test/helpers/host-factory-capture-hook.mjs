// Module-customization hook behind the packed README run. It serves the installed host source with records added and nothing else
// changed: `globalThis.hostStartCalls` counts each call of startSellerHost that reached its option check, and
// `globalThis.hostFactoryLeases` and `globalThis.hostFactoryResults` keep the lease each capability factory was given and what it
// returned. The README example then runs unchanged, and the run reads the lease and the capabilities the host was actually given.
// Unshipped, like the guard hook.
let hostUrl = null;

/** Receives the URL of the installed host module a `register(..., { data })` call asks this hook to serve. */
export async function initialize(data) {
  hostUrl = data.hostUrl;
}

// The one anchor is the host's single call that admits the start options, whatever else the destructuring around it names. The
// admitted options are passed through `hostCapture`, which wraps the factory the host will call, so the records do not depend on
// how the host sequences its startup around that call.
const ANCHOR = '= admitStartOptions(options);';
const REPLACEMENT = '= (globalThis.hostStartCalls ??= []).push(true) && hostCapture(admitStartOptions(options));';
const HELPER = `
function hostCapture(admitted) {
  const factory = admitted.buildCapabilities;
  return {
    ...admitted,
    buildCapabilities: (lease) => {
      (globalThis.hostFactoryLeases ??= []).push(lease);
      return Promise.resolve(factory(lease)).then((result) => {
        (globalThis.hostFactoryResults ??= []).push(result);
        return result;
      });
    },
  };
}
`;

/** Serves the listed host module with its records; every other module loads unchanged. Throws if the anchor is not found once. */
export async function load(url, context, nextLoad) {
  const loaded = await nextLoad(url, context);
  if (url !== hostUrl) return loaded;
  const source = String(loaded.source);
  if (source.split(ANCHOR).length !== 2) throw new Error(`the host capture cannot find, once, in ${url}: ${ANCHOR}`);
  return { ...loaded, source: source.replace(ANCHOR, () => REPLACEMENT) + HELPER };
}
