// Load with --import before a child of seller-own-delivery.test.mjs: the private build, and a host in the `counterparty` Vet mode that finishes
// open payments on its own. The release values of the two-sided host (network, recipes, block proof) are not in the native world. So the
// host does not ask for them at its start, keeps the fixture's Listing, and does not start the check stores that need them: the session
// admission fixture answers the pair of Vet records instead. The rest of the host and the whole agent are the shipped ones.
import { registerHooks } from 'node:module';
import '../../../../test/wire/privateProfile.mjs';

const source = (path) => new URL(`../../src/${path}`, import.meta.url).href;
// The shipped admission rules over a list that has whoever opens an order, as the native world's own buyer access is open. With it the store
// keeps the opening request and the admission of each order.
const ADMISSION = `((pin) => {
  const expected = (jobId, buyer) => ownRun.expectParticipant([{ party: buyer, pin, addedAt: 0 }], pin, { jobId, party: buyer, role: 'buyer' }).value;
  return { expected, admitted: (jobId, buyer, at) => ownRun.admitParticipant(expected(jobId, buyer), { jobId, party: buyer, role: 'buyer' }, at).value };
})({ base: ownRunBase, revision: ownRun.PHASE1_PROFILE_REVISION, modules: ownRun.PHASE1_MODULE_VERSIONS })`;
const CHANGES = new Map([
  [source('host.mjs'), [
    ['export const KIT_TP1_VET_MODE = SELLER_FULFILMENT_VET_MODES.tp1G3Orchestrator;', 'export const KIT_TP1_VET_MODE = SELLER_FULFILMENT_VET_MODES.counterparty;'],
    ['if (KIT_TP1_VET_MODE === SELLER_FULFILMENT_VET_MODES.counterparty) await assertTwoSidedStart();', ''],
    ['const counterparty = KIT_TP1_VET_MODE === SELLER_FULFILMENT_VET_MODES.counterparty;', 'const counterparty = false;'],
    ["import { ordinaryOrder, twoSidedProfile } from './dacs/session-admission.mjs';", "import { ordinaryOrder, twoSidedProfile } from './dacs/session-admission.mjs'; import * as ownRun from '@kynesyslabs/dacs/ingress/v1'; import { DACS_STANDARD_PIN as ownRunBase } from '@kynesyslabs/dacs';"],
    ['counterparty ? { expected: (...args) => checks.buyerAdmission.expected(...args), admitted: (...args) => checks.buyerAdmission.admitted(...args) } : null', ADMISSION],
    // The same answers as in counterparty-payment-recovery.test.mjs: every transfer the node includes counts as listed.
    ['twoSided: counterparty ? () => checks.agent : null,', "twoSided: () => ({ beforeSigning() {}, commitmentStart: () => ({ height: 0 }), finalResultFrom: 'not-active', listed: async () => true }),"],
    ['custody === null && !counterparty ? () => {} : createOpenPaymentPass({ agent, wire, direct: counterparty,', 'createOpenPaymentPass({ agent, wire, direct: true,'],
  ]],
  [source('dacs/host-start-options.mjs'), [
    ['assertOneVetMode(KIT_TP1_VET_MODE, LISTING_VET_MODE);', ''],
    ["if (KIT_TP1_VET_MODE === 'counterparty') sellerNetworkRelease(networkIdentityRecord().chainIdentity);", ''],
  ]],
]);
function changed(url, text) {
  for (const [from, to] of CHANGES.get(url)) {
    if (text.split(from).length !== 2) throw new Error(`expected once in ${url}: ${from}`);
    text = text.replace(from, () => to);
  }
  return text;
}
/** The same host for a world that rewrites the host's source itself and so does not load it through the hook (delegated-host.mjs, `hostSource`). */
export const twoSidedHostSource = (text) => changed(source('host.mjs'), String(text));
registerHooks({ load(url, context, next) {
  const loaded = next(url, context);
  return CHANGES.has(url) ? { ...loaded, source: changed(url, Buffer.from(loaded.source).toString('utf8')) } : loaded;
} });
