// The installed delivery-transport entry: the Deliverable publication transport, handed out only behind the held facade.
import { canonicalize } from '@kynesyslabs/dacs';
import { readAdmission } from '../public-admission.mjs';
import { createDevnetDeliveryTransport as constructDeliveryTransport } from './devnet-native-transport.mjs';
import { createHeldTransportFacade } from './node-wallet-session.mjs';

/**
 * Builds the Deliverable publication transport from `transportOptions` (the transport owner, journal, effect boundary, pins and
 * the exact `settlementPublication` and `deliveryPublication` policies) and returns only its held facade, registered so
 * `isDevnetSettlementTransport` accepts it. `admission` is `{binding, currentLocal}` of the same owner. Active members reject
 * `profile_not_admitted` while purchase actions are held; passive members keep their behaviour. Throws TypeError(admission_required,
 * admission_input_untrusted or admission_owner_mismatch) before anything is built, and the transport's TypeError for a missing or
 * wrong publication policy or authority. The admission names another owner when its current connection differs from the
 * transport owner's, or its binding from the transport's `authorityBinding`.
 */
export function createDevnetDeliveryTransport(options = {}) {
  const { binding, currentLocal } = readAdmission(options);
  const { admission, ...transportOptions } = options;
  const { transportOwner, authorityBinding } = transportOptions;
  if (typeof transportOwner?.currentLocal === 'function'
    && (canonicalize(currentLocal()) !== canonicalize(transportOwner.currentLocal()) || canonicalize(binding) !== canonicalize(authorityBinding ?? null))) {
    throw new TypeError('admission_owner_mismatch');
  }
  return createHeldTransportFacade({ admission, transport: constructDeliveryTransport(transportOptions) });
}
