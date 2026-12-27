// Unshipped test helper: the shipped job caller, the seller agent's commitOnSignature, over the production wallet-session port.
// The agent opens over the commitment fixture with the session's own seller key, and its native anchor is the port's artifact
// anchor, so its FinalityCommitmentRecord CREATE runs through the anchor's publish, the real session and the port's approval.
// The policy approval is the kit's real policy ledger in the world's directory, with an open, unpaid purchase for each job.
import { bindCommitmentWindow } from '../../src/devnet-demo/commitment-window.mjs';
import { join } from 'node:path';
import { canonicalize } from '@kynesyslabs/dacs';
import { privateDataDirectory, sellerPublications, T0 } from './seller-node-wallet-world.mjs';
import { APPROVAL_LEDGER, approvalLedgerLines, mnemonicSigner, walletSessionWorld } from './seller-wallet-session-world.mjs';

// The helpers that reach the seller source are imported after the world helpers, which install the client's purchase-admission
// hook first.
const { evidenceInputFor, policyApprovalFor } = await import('./seller-node-wallet-ledger-world.mjs');
const { PAYMENT_TX_REF, sourceBinding: buyerBindingBase } = await import('./d5-policy-fixtures.mjs');
const { commitmentFixture } = await import('./commitment-fixture.mjs');
const { buyer, JOB } = await import('./protocol-fixture.mjs');
const { agreementCreateProjection } = await import('./agreement-create-projection.mjs');
const { default: Database } = await import('better-sqlite3');
const { createOperatorBuyerAccess } = await import('../../src/devnet-demo/buyer-access.mjs');
const { listingPin } = await import('../../src/dacs/purchase-protocol.mjs');

const CLAIM_PREFIX = 'did:demos:agent:';
// The binding members a buyer's Agreement shares with the seller's source binding.
const SHARED_BINDING_MEMBERS = ['network', 'chainIdentity', 'pinVersion', 'bindingVersion'];
/** The amount of each job's purchase, in OS. */
export const PURCHASE_AMOUNT_OS = '1000000000';

/**
 * Builds the job caller over the production port in a new private directory and finalizes it. `manualOperator` selects the
 * kit's manual approval (walletSessionWorld's option); otherwise the approval is the policy over `approvals.jsonl` with `limits`,
 * and `onDecided(accepted)`, when given, is awaited after each policy decision, before the wallet hears it. `directory` is the
 * data directory (a new private one by default). `world` options (`node`, `stopped`, `options`) pass to walletSessionWorld. Resolves
 * `{ world, session, fixture, agent, agreement, policy, purchases, hooks, commit(), paidEvidence(), ledgerLines(), dropJobLock() }`: `agent` is the
 * fixture's agent with the proposal for JOB admitted and its Agreement signed; `commit()` calls `agent.commitOnSignature` for
 * that Agreement; `paidEvidence(jobId)` makes `jobId` a paid purchase for the policy to read and returns the pay-dem
 * SettlementEvidence input for it, which the session's payment-evidence adapter approves; `purchases` maps each job to the purchase the policy reads (JOB's is open and unpaid; a test may change it);
 * `hooks.purchaseRead(jobId)`, when set, is awaited at each of the policy's purchase reads, before it answers; `dropJobLock()`
 * deletes JOB's row from the agent's durable lock table, as a lost job hold.
 */
export async function jobCallerWorld(t, { manualOperator = null, limits = {}, onDecided = null, directory = privateDataDirectory(t), world: worldOptions = {} } = {}) {
  const seller = await mnemonicSigner(), jobs = new Set([JOB]), purchases = new Map(), hooks = { purchaseRead: null };
  const state = { pin: null };
  // The source binding stands in for the seller transport's own until the session is finalized, and is then replaced by it.
  const inputs = { address: `0x${seller.claim.slice(CLAIM_PREFIX.length)}`, seller: seller.claim, sourceBinding: { ...buyerBindingBase },
    artifactAuthority: sellerPublications().demoArtifactPublication.authority, listingPin: () => state.pin, paymentPhaseIndex: () => 2, deliveryPhaseIndex: () => 3,
    deliveredPayloadHash: () => null, resolvePurchase: async (jobId) => { await hooks.purchaseRead?.(jobId); return purchases.get(jobId) ?? null; } };
  const clock = worldOptions.options?.clock ?? { now: () => T0 };
  const policy = manualOperator === null ? policyApprovalFor({ t, evidencePath: join(directory, APPROVAL_LEDGER), inputs, now: () => clock.now(), limits }) : null;
  const buyerAccess = createOperatorBuyerAccess({ openBuyerAccess: true, buyerForJob: (jobId) => (jobs.has(jobId) ? buyer.address : null) });
  const approve = policy === null || onDecided === null ? policy?.approve
    : Object.assign(async (request) => { const accepted = await policy.approve(request); await onDecided(accepted); return accepted; }, policy.approve);
  const world = await walletSessionWorld(t, { ...worldOptions, directory, manualOperator,
    options: { ...(policy === null ? {} : { approve, approvalMode: 'policy' }), buyerAccess, ...worldOptions.options } });
  const { session } = await world.finalize();
  const sellerBinding = JSON.parse(canonicalize(session.transport.transportBinding));
  inputs.sourceBinding = sellerBinding;
  const fixture = await commitmentFixture(t, { early: true, publisher: world.port.artifactAnchor, seller });
  state.pin = listingPin(fixture.listing);
  const { agent, request, agreement } = await fixture.prepare();
  const buyerBinding = { ...buyerBindingBase, ...Object.fromEntries(SHARED_BINDING_MEMBERS.map((key) => [key, sellerBinding[key]])) };
  purchases.set(JOB, { jobId: JOB, seller: seller.claim, buyer: buyer.claim, listingPin: state.pin, agreementHash: request.proposal.plan.agreementHash,
    sourceBinding: buyerBinding, verifiedAgreementBinding: { ...buyerBinding }, amountOs: PURCHASE_AMOUNT_OS, paymentObserved: false, paymentTxRef: null, prePaymentOpen: true });
  const paidEvidence = (jobId) => {
    purchases.set(jobId, { ...purchases.get(JOB), jobId, paymentObserved: true, paymentTxRef: { ...PAYMENT_TX_REF }, prePaymentOpen: false });
    return evidenceInputFor(seller.claim, jobId);
  };
  bindCommitmentWindow(session.artifactJournal, (job) => job === JOB ? { agreement, agreementHash: request.proposal.plan.agreementHash } : null, fixture.config.now);
  const commit = () => agent.commitOnSignature({ jobId: JOB, agreement, signedProjection: agreementCreateProjection(agreement) });
  const dropJobLock = () => {
    const db = new Database(join(fixture.dir, 'seller-state.sqlite'));
    try { db.prepare('DELETE FROM seller_locks WHERE job=?').run(JOB); } finally { db.close(); }
  };
  return { world, session, fixture, agent, agreement, policy: policy?.policy ?? null, purchases, hooks, commit, paidEvidence, dropJobLock, ledgerLines: () => approvalLedgerLines(directory) };
}
