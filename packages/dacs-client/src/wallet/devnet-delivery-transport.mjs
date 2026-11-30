// The installed delivery-transport entry: the Deliverable publication transport, handed out only behind the held facade.
import { canonicalize } from '@kynesyslabs/dacs';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { readAdmission } from '../public-admission.mjs';
import { createDevnetDeliveryTransport as constructDeliveryTransport, DEVNET_NODE2_BLOCK_LAYOUT, DEVNET_NODE2_BLOCK_ZERO_ERROR_ENVELOPE,
  TP1_REVIEWED_BLOCK_TWO_HASH } from './devnet-native-transport.mjs';
import { createHeldTransportFacade } from './node-wallet-session.mjs';

/**
 * The reviewed TP-1 Node2 source options, deep-frozen, to spread into `createDevnetDeliveryTransport`: the literal-error
 * block-zero fallback with the approved record's documentation, the four-field block-zero error envelope, the block-one
 * layout and the reviewed block-two hash. They admit nothing alone: the transport still binds only when the node's answers
 * match them, and refuses a missing or changed option.
 */
export const TP1_DELIVERY_SOURCE_OPTIONS = Object.freeze({
  fallback: Object.freeze({ blockZeroUnavailable: 'literal-error', documentation: TP1_APPROVED_IDENTITY_RECORD.provenance.documentation }),
  blockZeroErrorEnvelope: DEVNET_NODE2_BLOCK_ZERO_ERROR_ENVELOPE,
  blockOneLayout: DEVNET_NODE2_BLOCK_LAYOUT,
  reviewedBlockTwoHash: TP1_REVIEWED_BLOCK_TWO_HASH,
});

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
