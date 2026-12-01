// Unshipped test helper: a seller host with commitment on signature. startSellerHost takes no commitOnSignature option, so a test
// that needs the signature route composes the host's own agent, purchase capacity and HTTP handler with `commitOnSignature: true`
// itself, through signature-commitment-host-hook.mjs; everything else is the shipped host. Importing this module registers the hook,
// so a test imports it before the host module is loaded. A host started outside `withCommitmentOnSignature` is the shipped host.
import { register } from 'node:module';

let enabled = false;

/** The options the hooked host adds to each composition call: `{ commitOnSignature: true }` while enabled, otherwise none. */
export function signatureCommitmentOptions() {
  return enabled ? { commitOnSignature: true } : {};
}

/** Hosts started from now until the end of test `t` mount the signature route. */
export function withCommitmentOnSignature(t) {
  enabled = true;
  t.after(() => { enabled = false; });
}

register('./signature-commitment-host-hook.mjs', import.meta.url, { data: { optionsUrl: import.meta.url } });
