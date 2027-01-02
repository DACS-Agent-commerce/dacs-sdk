// The two approvers `dacs-seller start` composes and the approval cell its wallet session is given. The policy approver and the
// exact manual approver share one approval ledger and one per-write ceiling, and composeSellerApproval combines them. The policy
// checks every write against the finalized session's network binding, which exists only once the host has finalized the wallet
// session this cell was given. So every member that authorizes a write refuses until bindSourceBinding installs that binding.
// The members a restart's recovery calls while the wallet is built (retained open and settle, revocationGeneration), the
// read-only approvedCreateRequests and reconcile (which only completes approvals the chain shows included, and releases a sign line
// the wallet proves was never signed) read the ledger by exact bytes or id and never read the binding: they are forwarded from the start.
import { join } from 'node:path';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { addressForClaim } from '../dacs/demos-claims.mjs';
import { listingPin, protocolSupport } from '../dacs/purchase-protocol.mjs';
import { PAYMENT_EVIDENCE_CREATE_KIND, SELLER_POLICY_DEFAULTS, composeSellerApproval, createExactOperatorApproval, operatorClosingError } from '../devnet-demo/operator-approval.mjs';
import { sellerRecordsPurchaseResolver } from '../devnet-demo/seller-purchase-source.mjs';
import { askTerminalApproval, terminalApprovalAvailable } from '../devnet-demo/terminal-approval-prompt.mjs';
import { TESTNET_ADMISSION_KINDS, createTestnetListingAdmission, createTestnetListingAdmissionLog } from '../devnet-demo/testnet-listing-admission.mjs';
import { openApprovalChannel } from './approval-channel.mjs';
import { SELLER_APPROVAL_LEDGER_FILE } from './config.mjs';
import { keptCreatesIn } from './held-write-report.mjs';
import { listingRefusal } from './listing-publication-record.mjs';

/**
 * Returns OperationError `seller_capability_unavailable` for the capability named `capability`, which it carries as `capability`
 * (the diagnostic context) and as `detail`, with `cause` when given.
 */
export function capabilityUnavailable(capability, cause) {
  return Object.assign(listingRefusal('seller_capability_unavailable', { detail: capability, cause }), { capability });
}

// The manual approver's asks on this process's terminal, ended by `signal`. An ask that belongs to no create operation is
// refused unasked.
const terminalAsks = (signal) => ({ approvalHash, request, notice, operation }) => (operation
  ? askTerminalApproval({ approvalHash, request, notice, operation, signal, input: process.stdin, output: process.stderr })
  : Promise.reject(operatorClosingError('operation_closed')));

// The line shown with a payment evidence's request, on the terminal and in the channel's summary. It is no part of the approved bytes.
const HEIGHT_NOTICE = 'Only the block height is not in this approval. The wallet fills it in when it signs. Everything else stays as shown.';
const sellerNotice = (request) => (request?.content?.kind === PAYMENT_EVIDENCE_CREATE_KIND ? HEIGHT_NOTICE : null);

// The one diagnostic line a request refused by the same-job fence writes; it names no part of the request.
const IN_FLIGHT_LINE = 'seller-testnet-admission refused: {"reason":"testnet-admission-in-flight"}\n';

// True when `stage5` is the retained stage-5 record of the confirmed `listing`: the same signed Listing, a known origin, a complete
// CREATE reference and a signed projection.
const stage5Matches = (stage5, listing) => canonicalize(stage5?.listing ?? null) === canonicalize(listing)
  && typeof stage5.reference?.nativeAddress === 'string' && typeof stage5.reference.transactionRef?.value === 'string'
  && ['adopted', 'local-stages'].includes(stage5.origin) && stage5.signedProjection !== null && typeof stage5.signedProjection === 'object';

/**
 * Opens the approval channel with `openChannel` (openApprovalChannel by default, called once with `{ dataDirectory, signal }`), builds
 * the policy approver and the exact manual approver over `<dataDirectory>/seller-approvals.jsonl`, both with the per-write
 * ceiling `config.sellerApproval.maxWriteTotalOs` (the policy default when unset), and resolves frozen
 * `{ approve, bindSourceBinding, bindFinalizedAdmission, talk, stop }`:
 * - The policy decides for the seller `claim` and its address, with `artifactAuthority`, the pin and the payment and delivery phase
 *   indexes of the confirmed `listing`, and a purchase resolver over `sellerSessions.durableSessionOf`, `buyerAccess`, `now` and
 *   `observePayment`. The manual approver asks on the terminal (askTerminalApproval) when stdin and stderr are both interactive,
 *   and the channel otherwise; its asks end when `manualApprovalSignal` aborts or `stop()` begins.
 * - `approve` is composeSellerApproval's approval in `config.sellerApproval.mode`, with the same members and `endSignal`, the
 *   channel's end signal. `approve.retained.open`,
 *   `approve.retained.settle`, `approve.retained.revocationGeneration`, `approve.approvedCreateRequests` and `approve.reconcile`
 *   are forwarded at once.
 *   `approve` itself, `confirm`, `settle`, `releaseUnsent` and the retained `prepare`, `reopen` and `confirm` reject
 *   seller_capability_unavailable{approval} until the binding is installed, then forward.
 * - `bindSourceBinding(binding)` installs the finalized session's exact transport binding, by reference, once. Throws
 *   seller_capability_unavailable{approval} for a binding that is not an object, a second bind, or a bind after `stop()`.
 * - `bindFinalizedAdmission({ stage5, session, binding, observeIdentity })`, once and after `bindSourceBinding`, gives the policy
 *   its testnet Listing admission (createTestnetListingAdmission) over the finalized session, whose transport binding must be
 *   the one bound, the retained `stage5` record of `listing`, and the admission log `<dataDirectory>/testnet-listing-admissions.jsonl`.
 *   In manual mode it installs nothing. Throws seller_capability_unavailable{approval} before the source binding, for another
 *   session's binding, a stage-5 record of another Listing or without its reference or signed projection, a second bind, or a bind after `stop()`.
 * - While the admission is bound, `approve` fences each job's two pre-payment kinds (TESTNET_ADMISSION_KINDS): a request that
 *   starts while another of the same job is unsettled resolves `false` at once, writes one `seller-testnet-admission refused`
 *   line to stderr and calls nothing else. Every other answer is the composed approval's own.
 * - `talk` serves the price talks. `talk.bind({ resolveLocalAgreement, talkAllowed, verifyCommitment })` installs their readers once and
 *   throws seller_capability_unavailable{approval} for a missing reader, a second bind, or a bind after `stop()`. `talk.ready(jobId,
 *   agreementHash)` tells whether they give this purchase authority now, and `talk.maxWriteTotalOs` is the per-write ceiling.
 * - `stop()` removes the admission, ends the terminal's asks, then stops both approvers and closes the channel, each even when
 *   another fails, and rejects with the first failure.
 * Rejects with the channel's refusals, and with the approvers' own TypeErrors after closing the channel it opened.
 */
export async function createSellerApprovers({ openChannel = openApprovalChannel, ...inputs }) {
  const channel = await openChannel({ dataDirectory: inputs.dataDirectory, signal: inputs.manualApprovalSignal });
  try {
    return composeApprovers(channel, inputs);
  } catch (error) {
    await channel.close();
    throw error;
  }
}

// Everything `createSellerApprovers` builds over the channel it already holds; a throw leaves the closing to the caller.
function composeApprovers(channel, { config, dataDirectory, claim, listing, buyerAccess, sellerSessions, observePayment, artifactAuthority, purchaseProfile, vetMode,
  manualApprovalSignal, now, purchaseKind, resolveLocalAgreement, talkAllowed, verifyCommitment }) {
  const { mode } = config.sellerApproval, evidencePath = join(dataDirectory, SELLER_APPROVAL_LEDGER_FILE);
  const maxTotalOs = config.sellerApproval.maxWriteTotalOs ?? SELLER_POLICY_DEFAULTS.maxWriteTotalOs;
  const { phases } = protocolSupport(listing), pin = listingPin(listing);
  const admissionLog = createTestnetListingAdmissionLog({ dataDirectory });
  const effectivePurchaseKind = purchaseKind !== undefined ? purchaseKind
    : listing?.pipeline?.[0]?.kind === 'negotiate-rfq' ? 'rfq' : undefined;
  // The price talks open after the approvers. Until they bind their three readers, an agreed price has no authority here.
  let talkReaders = null;
  const readers = effectivePurchaseKind !== 'rfq' ? { resolveLocalAgreement, talkAllowed, verifyCommitment } : {
    resolveLocalAgreement: resolveLocalAgreement ?? ((jobId) => talkReaders?.resolveLocalAgreement(jobId)),
    talkAllowed: talkAllowed ?? ((jobId) => talkReaders?.talkAllowed(jobId) === true),
    verifyCommitment: verifyCommitment ?? ((session) => talkReaders?.verifyCommitment(session)) };
  // The policy reads `sourceBinding` from this object on every decision; until the binding it is an inert frozen value.
  const policyInputs = { purchaseProfile, vetMode, address: addressForClaim(claim), seller: claim, sourceBinding: Object.freeze({}), artifactAuthority, listingPin: () => pin,
    ...(effectivePurchaseKind !== undefined ? { purchaseKind: effectivePurchaseKind } : {}),
    resolvePurchase: sellerRecordsPurchaseResolver({ sessionOf: sellerSessions.durableSessionOf, buyerAccess: () => buyerAccess, now, observePayment,
      ...readers, liveBinding: () => policyInputs.sourceBinding }),
    paymentPhaseIndex: () => phases.payment, deliveryPhaseIndex: () => phases.delivery };
  // In manual mode the policy approver keeps only the ledger's confirmation and settlement.
  const policy = createExactOperatorApproval({ maxTotalOs, evidencePath, sellerApproval: mode === 'policy' ? config.sellerApproval : { mode: 'policy' }, policy: policyInputs, now });
  const askEnd = new AbortController();
  // Every start opens the channel; an interactive one takes its asks on the terminal instead.
  const authorize = terminalApprovalAvailable({ input: process.stdin, output: process.stderr })
    ? terminalAsks(AbortSignal.any([manualApprovalSignal, askEnd.signal])) : channel.authorize;
  const manual = createExactOperatorApproval({ maxTotalOs, evidencePath, sellerApproval: { mode: 'manual' }, authorize, sellerNotice, signal: manualApprovalSignal, now });
  const composed = composeSellerApproval({ mode, policy, manual });
  let bound = false, stopped = false, admissionBound = false;
  const gated = (member) => async (...args) => {
    if (!bound) throw capabilityUnavailable('approval');
    return member(...args);
  };
  // The same-job fence: while the testnet admission is bound, one approval of a job's two pre-payment kinds runs at a time.
  // A second one that starts before the first settles answers false at once and calls nothing.
  const inFlight = new Map(), pinHash = sha256Hex(canonicalize(pin));
  const fenceKey = (request) => {
    const content = request?.content;
    return policyInputs.testnetListingAdmission !== undefined && typeof content?.jobId === 'string' && TESTNET_ADMISSION_KINDS.includes(content.artifactKind)
      ? `${content.jobId}\n${pinHash}` : null;
  };
  const fenced = async (request, ...rest) => {
    const key = fenceKey(request);
    if (key === null) return composed(request, ...rest);
    if (inFlight.has(key)) {
      process.stderr.write(IN_FLIGHT_LINE);
      return false;
    }
    const token = Symbol('approval');
    inFlight.set(key, token);
    try { return await composed(request, ...rest); } finally { if (inFlight.get(key) === token) inFlight.delete(key); }
  };
  const { retained } = composed;
  const approve = gated(fenced);
  Object.assign(approve, { expired: composed.expired, confirm: gated(composed.confirm), settle: gated(composed.settle), releaseUnsent: gated(composed.releaseUnsent),
    approvedCreateRequests: composed.approvedCreateRequests, reconcile: composed.reconcile, proveUnanswered: composed.proveUnanswered, filingApprovals: composed.filingApprovals,
    retained: Object.freeze({ prepare: gated(retained.prepare), open: retained.open, reopen: gated(retained.reopen), confirm: gated(retained.confirm),
      settle: retained.settle, revocationGeneration: retained.revocationGeneration }) });
  const bindSourceBinding = (binding) => {
    if (bound || stopped || binding === null || typeof binding !== 'object') throw capabilityUnavailable('approval');
    policyInputs.sourceBinding = binding;
    bound = true;
  };
  const bindFinalizedAdmission = ({ stage5, session, binding, observeIdentity }) => {
    if (!bound || stopped || admissionBound || session?.transport?.transportBinding !== policyInputs.sourceBinding || !stage5Matches(stage5, listing)) {
      throw capabilityUnavailable('approval');
    }
    admissionBound = true;
    if (mode !== 'policy') return;
    policyInputs.testnetListingAdmission = createTestnetListingAdmission({ stage5, session, binding, observeIdentity, admissionLog,
      keptBy: keptCreatesIn(dataDirectory) });
  };
  const talk = Object.freeze({ maxWriteTotalOs: maxTotalOs,
    bind(given) {
      if (talkReaders !== null || stopped || !['resolveLocalAgreement', 'talkAllowed', 'verifyCommitment'].every((name) => typeof given?.[name] === 'function')) {
        throw capabilityUnavailable('approval');
      }
      talkReaders = { ...given };
    },
    // Asked before the write in both modes, because the manual approver never reads the purchase itself. It approves nothing.
    async ready(jobId, agreementHash) {
      if (!bound || stopped || talkReaders === null) return false;
      const purchase = await policyInputs.resolvePurchase(jobId);
      return Boolean(purchase?.sourceBinding) && purchase.agreementHash === agreementHash;
    } });
  const stop = async () => {
    stopped = true;
    delete policyInputs.testnetListingAdmission;
    inFlight.clear();
    askEnd.abort();
    const failed = (await Promise.allSettled([policy.stop(), manual.stop(), channel.close()])).find((result) => result.status === 'rejected');
    if (failed) throw failed.reason;
  };
  approve.endSignal = channel.endSignal;
  return Object.freeze({ approve: Object.freeze(approve), bindSourceBinding, bindFinalizedAdmission, talk, stop });
}
