// Unshipped test helper: a seller host with commitment on signature. startSellerHost reads `commitOnSignature` from its capability
// factory's result, and the installed start's factory returns none, so a test that starts the host through that factory and needs
// the signature route sets the host's setting to true itself, through signature-commitment-host-hook.mjs; everything else is the
// shipped host. Importing this module registers the hook, so a test imports it before the host module is loaded. A host started
// outside `withCommitmentOnSignature` is the shipped host.
import { register } from 'node:module';

export { signatureCommitmentOptions, withCommitmentOnSignature } from './signature-commitment-options.mjs';

register('./signature-commitment-host-hook.mjs', import.meta.url, { data: { optionsUrl: new URL('./signature-commitment-options.mjs', import.meta.url).href } });
