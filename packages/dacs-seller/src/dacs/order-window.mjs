// New orders need a verified deployment with a proven execution window. Work already accepted does not.
import { windowVersion } from '@kynesyslabs/dacs/substrate';
import { SellerTransportError } from './seller-transport-auth.mjs';

/** Whether the build of a verified deployment record is known to end a signed write's window. */
export const orderWindowOf = build => windowVersion({ version: build?.reportedVersion, commit: build?.commit, dirty: build?.dirty });

export function refuseUnprovenWindow() {
  const error = new SellerTransportError('seller_not_ready', 503);
  error.message = 'The verified deployment has no proven execution window for new orders.';
  throw error;
}

/** `workReadiness` itself, or with one more cause that keeps new orders out while `windowProven` is not set. */
export const orderReadiness = (workReadiness, windowProven) => windowProven ? workReadiness : { current: () => ({
  ready: false, causes: [...workReadiness.current().causes, 'execution_window_unproven']
}) };
