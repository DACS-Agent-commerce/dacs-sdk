// Entry preload for a shipped guard probe child: links the client's two admission readers, public-admission.mjs and
// action-admission.mjs (the only modules that import the hold constant's module), before any fixture can install the
// client's test resolve hook, so every client module the worlds load later reads the shipped constant through them. It
// installs no hook and sets nothing. Added by runProbe (kit-guard-sites.mjs) for the 'shipped' guard state only.
import * as state from '../../../dacs-client/src/dacs/purchase-admission-state.mjs';
import { purchaseActionsAdmitted } from '../../../dacs-client/src/public-admission.mjs';
import { assertPurchaseActionsAdmitted } from '../../../dacs-client/src/dacs/action-admission.mjs';

/** The client's admission as the two readers see it now: `{ state, admitted }`, `admitted` true only when both readers admit. */
export function shippedClientAdmission() {
  let asserted = true;
  try { assertPurchaseActionsAdmitted(); } catch { asserted = false; }
  return { state: state.PURCHASE_ADMISSION, admitted: purchaseActionsAdmitted() && asserted };
}
