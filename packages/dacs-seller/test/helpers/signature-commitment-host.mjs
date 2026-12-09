// Unshipped test helper: a seller host with commitment on signature. startSellerHost takes no commitOnSignature option, so a test
// that needs the signature route composes the host's own agent, purchase capacity, HTTP handler, delegated effect rows and
// delegated session routes with `commitOnSignature: true` itself, through signature-commitment-host-hook.mjs; everything else is the
// shipped host. Importing this module registers the hook, so a test imports it before the host module is loaded. A host started
// outside `withCommitmentOnSignature` is the shipped host.
import { register } from 'node:module';

export { signatureCommitmentOptions, withCommitmentOnSignature } from './signature-commitment-options.mjs';

register('./signature-commitment-host-hook.mjs', import.meta.url, { data: { optionsUrl: new URL('./signature-commitment-options.mjs', import.meta.url).href } });
