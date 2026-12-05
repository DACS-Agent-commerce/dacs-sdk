// The two approvers `dacs-seller start` composes and the approval cell its wallet session is given. The policy approver and the
// exact manual approver share one approval ledger and one per-write ceiling, and composeSellerApproval combines them. The policy
// checks every write against the finalized session's network binding, which exists only once the host has finalized the wallet
// session this cell was given. So every member that authorizes a write refuses until bindSourceBinding installs that binding.
// The members a restart's recovery calls while the wallet is built (retained open and settle, revocationGeneration), the
// read-only approvedCreateRequests and reconcile (which only completes approvals the chain shows included) read the ledger by exact
// bytes or id and never read the binding: they are forwarded from the start.
import { join } from 'node:path';
import { addressForClaim } from '../dacs/demos-claims.mjs';
import { listingPin, protocolSupport } from '../dacs/purchase-protocol.mjs';
import { SELLER_POLICY_DEFAULTS, composeSellerApproval, createExactOperatorApproval } from '../devnet-demo/operator-approval.mjs';
import { sellerRecordsPurchaseResolver } from '../devnet-demo/seller-purchase-source.mjs';
import { SELLER_APPROVAL_LEDGER_FILE } from './config.mjs';
import { listingRefusal } from './listing-publication-record.mjs';

/**
 * Returns OperationError `seller_capability_unavailable` for the capability named `capability`, which it carries as `capability`
 * (the diagnostic context) and as `detail`, with `cause` when given.
 */
export function capabilityUnavailable(capability, cause) {
  return Object.assign(listingRefusal('seller_capability_unavailable', { detail: capability, cause }), { capability });
}

/**
 * Builds the policy approver and the exact manual approver over `<dataDirectory>/seller-approvals.jsonl`, both with the per-write
 * ceiling `config.sellerApproval.maxWriteTotalOs` (the policy default when unset), and returns frozen `{ approve, bindSourceBinding,
 * stop }`:
 * - The policy decides for the seller `claim` and its address, with `artifactAuthority`, the pin and the payment and delivery phase
 *   indexes of the confirmed `listing`, and a purchase resolver over `sellerSessions.durableSessionOf`, `buyerAccess`, `now` and
 *   `observePayment`. The manual approver asks `authorizeManual`, and its asks end when `manualApprovalSignal` aborts.
 * - `approve` is composeSellerApproval's approval in policy mode, with the same members. `approve.retained.open`,
 *   `approve.retained.settle`, `approve.retained.revocationGeneration`, `approve.approvedCreateRequests` and `approve.reconcile`
 *   are forwarded at once.
 *   `approve` itself, `confirm`, `settle`, `releaseUnsent` and the retained `prepare`, `reopen` and `confirm` reject
 *   seller_capability_unavailable{approval} until the binding is installed, then forward.
 * - `bindSourceBinding(binding)` installs the finalized session's exact transport binding, by reference, once. Throws
 *   seller_capability_unavailable{approval} for a binding that is not an object, a second bind, or a bind after `stop()`.
 * - `stop()` stops both approvers, each even when the other fails, and rejects with the first failure.
 * Throws OperationError `seller_manual_approval_unavailable` for manual mode, before either approver is built, and the
 * approvers' own TypeErrors.
 */
export function createSellerApprovers({ config, dataDirectory, claim, listing, buyerAccess, sellerSessions, observePayment, artifactAuthority, authorizeManual,
  manualApprovalSignal, now }) {
  if (config.sellerApproval.mode !== 'policy') throw listingRefusal('seller_manual_approval_unavailable');
  const evidencePath = join(dataDirectory, SELLER_APPROVAL_LEDGER_FILE);
  const maxTotalOs = config.sellerApproval.maxWriteTotalOs ?? SELLER_POLICY_DEFAULTS.maxWriteTotalOs;
  const { phases } = protocolSupport(listing), pin = listingPin(listing);
  // The policy reads `sourceBinding` from this object on every decision; until the binding it is an inert frozen value.
  const policyInputs = { address: addressForClaim(claim), seller: claim, sourceBinding: Object.freeze({}), artifactAuthority, listingPin: () => pin,
    resolvePurchase: sellerRecordsPurchaseResolver({ sessionOf: sellerSessions.durableSessionOf, buyerAccess: () => buyerAccess, now, observePayment }),
    paymentPhaseIndex: () => phases.payment, deliveryPhaseIndex: () => phases.delivery };
  const policy = createExactOperatorApproval({ maxTotalOs, evidencePath, sellerApproval: config.sellerApproval, policy: policyInputs, now });
  const manual = createExactOperatorApproval({ maxTotalOs, evidencePath, sellerApproval: { mode: 'manual' }, authorize: authorizeManual,
    signal: manualApprovalSignal, now });
  const composed = composeSellerApproval({ mode: 'policy', policy, manual });
  let bound = false, stopped = false;
  const gated = (member) => async (...args) => {
    if (!bound) throw capabilityUnavailable('approval');
    return member(...args);
  };
  const { retained } = composed;
  const approve = gated(composed);
  Object.assign(approve, { confirm: gated(composed.confirm), settle: gated(composed.settle), releaseUnsent: gated(composed.releaseUnsent),
    approvedCreateRequests: composed.approvedCreateRequests, reconcile: composed.reconcile,
    retained: Object.freeze({ prepare: gated(retained.prepare), open: retained.open, reopen: gated(retained.reopen), confirm: gated(retained.confirm),
      settle: retained.settle, revocationGeneration: retained.revocationGeneration }) });
  const bindSourceBinding = (binding) => {
    if (bound || stopped || binding === null || typeof binding !== 'object') throw capabilityUnavailable('approval');
    policyInputs.sourceBinding = binding;
    bound = true;
  };
  const stop = async () => {
    stopped = true;
    const failed = (await Promise.allSettled([policy.stop(), manual.stop()])).find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;
  };
  return Object.freeze({ approve: Object.freeze(approve), bindSourceBinding, stop });
}
