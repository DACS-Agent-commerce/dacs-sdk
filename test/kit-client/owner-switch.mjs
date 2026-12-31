// Preload only for the whole purchase. Its own loader selects the seller host mode, the wallet follows the host.
import { register } from 'node:module';
import { fileURLToPath } from 'node:url';
import { isMainThread } from 'node:worker_threads';

export const switched = isMainThread && process.argv[2] === 'counterparty'
  && process.argv[1] === fileURLToPath(new URL('./whole-purchase.mjs', import.meta.url));

if (switched) {
  // Simulated release selects the private wire before either host binds its profile.
  await import('../wire/privateProfile.mjs');
  const history = process.argv[3];
  if (history === 'early' || history === 'activated') register('./whole-purchase-inputs.mjs', import.meta.url);
  // A complete purchase declares the profile in the loaded copy of the policy table only.
  const declareProfile = history === 'early' || history === 'pending-payment-result' || history === undefined;
  register('./seller-release-fixture.mjs', import.meta.url, { data: { omit: 'complete', early: history === 'early', declareProfile } });
}
