// Unshipped test helper: the switch of a seller host with commitment on signature, which signature-commitment-host-hook.mjs reads.
// It registers no hook, so a test that composes a rewritten host module itself (a seamed host) can import it with no loader change.
import { withSignatureCommitmentOptions } from './signature-commitment-host-hook.mjs';

let enabled = false;
let ownNetwork = false;

/** Selects the in-process chain for the host's route check. */
export function selectShopNetwork(t) {
  ownNetwork = true;
  t.after(() => { ownNetwork = false; });
}

/** The options the hooked host adds to each composition call: `{ commitOnSignature: true }` while enabled, otherwise none. */
export function signatureCommitmentOptions() {
  return { ownNetwork: enabled || ownNetwork, ...(enabled ? { commitOnSignature: true } : {}) };
}

/** Hosts started from now until the end of test `t` mount the signature route. */
export function withCommitmentOnSignature(t) {
  enabled = true;
  t.after(() => { enabled = false; });
}

/** The host module `source` composed with this module's options, as the hook composes the host module it loads. */
export function signatureCommitmentSource(source) {
  return withSignatureCommitmentOptions(source, import.meta.url);
}
