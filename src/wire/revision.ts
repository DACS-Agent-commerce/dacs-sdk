// Build selection only. Neither a peer nor stored order data can switch the wire revision.
// The Phase 1 revision means both sides understand early commitment; it is not a promise to use it.
export const phaseOneWire = false;
