import { PHASE1_PROFILE_REVISION } from '@kynesyslabs/dacs/ingress/v1';
import { checkBuyerStart as check } from '../../src/dacs/buyer-start.mjs';
import { journalOf } from '../../src/dacs/protocol-purchases.mjs?wallet-flow';

// Only the scripted wallet can restart under the same private revision. The
// separate migration probe uses the shipped revision list on every call.
export const sameRevision = new WeakSet();
export function checkBuyerStart(db, source, now) {
  const journal = source.dacsProtocol?.walletAgreement?.journal ?? journalOf(source.protocol);
  check(db, { journal }, now, sameRevision.has(db) ? [PHASE1_PROFILE_REVISION] : undefined);
}
