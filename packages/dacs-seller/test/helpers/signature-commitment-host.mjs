// Unshipped test helper: a seller host with commitment on signature. startSellerHost reads `commitOnSignature` from its capability
// factory's result, and the installed start's factory returns none, so a test that starts the host through that factory and needs
// the signature route sets the host's setting to true itself, through signature-commitment-host-hook.mjs; everything else is the
// shipped host. Importing this module registers the hook, so a test imports it before the host module is loaded. A host started
// outside `withCommitmentOnSignature` is the shipped host.
import { register } from 'node:module';

let enabled = false;

/** The setting the hooked host reads first: `{ commitOnSignature: true }` while enabled, otherwise none, so the factory's member is read. */
export function signatureCommitmentOptions() {
  return enabled ? { commitOnSignature: true } : {};
}

/** Hosts started from now until the end of test `t` mount the signature route. */
export function withCommitmentOnSignature(t) {
  enabled = true;
  t.after(() => { enabled = false; });
}

register('./signature-commitment-host-hook.mjs', import.meta.url, { data: { optionsUrl: import.meta.url } });
