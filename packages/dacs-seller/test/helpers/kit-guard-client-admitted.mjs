// Entry preload for a guard probe child whose world crosses the client's purchase gate: installs the client's test-only
// purchase-admission resolve hook and admits purchases on its double before the probe's static graph links any client
// module. Added by runProbe (kit-guard-sites.mjs) with `clientAdmission: true`; never part of a shipped run.
import { installPurchaseAdmissionHook, loadAdmissionDouble } from '../../../dacs-client/test/helpers/purchase-admission-hook.mjs';

installPurchaseAdmissionHook();
(await loadAdmissionDouble()).setPurchaseAdmission('testnet-tp1');
