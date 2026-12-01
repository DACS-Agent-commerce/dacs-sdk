// Unshipped test helper: the shipped job caller, the seller agent's commitOnSignature, over the production wallet-session port.
// The agent opens over the commitment fixture with the session's own seller key, and its native anchor is the port's artifact
// anchor, so its FinalityCommitmentRecord CREATE runs through the anchor's publish, the real session and the port's approval.
// The policy approval is the kit's real policy ledger in the world's directory, with an open, unpaid purchase for each job.
import { join } from 'node:path';
import { canonicalize } from '@kynesyslabs/dacs';
import { privateDataDirectory, sellerPublications, T0 } from './seller-node-wallet-world.mjs';
import { APPROVAL_LEDGER, approvalLedgerLines, mnemonicSigner, walletSessionWorld } from './seller-wallet-session-world.mjs';
import { policyApprovalFor } from './seller-node-wallet-ledger-world.mjs';
import { sourceBinding as buyerBindingBase } from './d5-policy-fixtures.mjs';
import { commitmentFixture } from './commitment-fixture.mjs';
import { buyer, JOB } from './protocol-fixture.mjs';
import { agreementCreateProjection } from './agreement-create-projection.mjs';

const { createOperatorBuyerAccess } = await import('../../src/devnet-demo/buyer-access.mjs');
const { listingPin } = await import('../../src/dacs/purchase-protocol.mjs');

const CLAIM_PREFIX = 'did:demos:agent:';
// The binding members a buyer's Agreement shares with the seller's source binding.
const SHARED_BINDING_MEMBERS = ['network', 'chainIdentity', 'pinVersion', 'bindingVersion'];
/** The amount of each job's purchase, in OS. */
export const PURCHASE_AMOUNT_OS = '1000000000';

/**
 * Builds the job caller over the production port in a new private directory and finalizes it. `manualOperator` selects the
 * kit's manual approval (walletSessionWorld's option); otherwise the approval is the policy over `approvals.jsonl` with `limits`.
 * `world` options (`node`, `stopped`, `options`, `nodeScript`) pass to walletSessionWorld. Resolves
 * `{ world, session, fixture, agent, agreement, policy, purchases, commit(), ledgerLines() }`: `agent` is the fixture's agent with
 * the proposal for JOB admitted and its Agreement signed; `commit()` calls `agent.commitOnSignature` for that Agreement;
 * `purchases` maps each job to the purchase the policy reads (JOB's is open and unpaid; a test may change it).
 */
export async function jobCallerWorld(t, { manualOperator = null, limits = {}, world: worldOptions = {} } = {}) {
  const directory = privateDataDirectory(t), seller = await mnemonicSigner(), jobs = new Set([JOB]), purchases = new Map();
  const state = { pin: null };
  const inputs = { address: `0x${seller.claim.slice(CLAIM_PREFIX.length)}`, seller: seller.claim, sourceBinding: null,
    artifactAuthority: sellerPublications().demoArtifactPublication.authority, listingPin: () => state.pin, paymentPhaseIndex: () => 2, deliveryPhaseIndex: () => 3,
    deliveredPayloadHash: () => null, resolvePurchase: async (jobId) => purchases.get(jobId) ?? null };
  const clock = worldOptions.options?.clock ?? { now: () => T0 };
  const policy = manualOperator === null ? policyApprovalFor({ t, evidencePath: join(directory, APPROVAL_LEDGER), inputs, now: () => clock.now(), limits }) : null;
  const buyerAccess = createOperatorBuyerAccess({ openBuyerAccess: true, buyerForJob: (jobId) => (jobs.has(jobId) ? buyer.address : null) });
  const world = await walletSessionWorld(t, { ...worldOptions, directory, manualOperator,
    options: { ...(policy === null ? {} : { approve: policy.approve, approvalMode: 'policy' }), buyerAccess, ...worldOptions.options } });
  const { session } = await world.finalize();
  const sellerBinding = JSON.parse(canonicalize(session.transport.transportBinding));
  inputs.sourceBinding = sellerBinding;
  const fixture = await commitmentFixture(t, { early: true, publisher: world.port.artifactAnchor, seller });
  state.pin = listingPin(fixture.listing);
  const { agent, request, agreement } = await fixture.prepare();
  purchases.set(JOB, { jobId: JOB, seller: seller.claim, buyer: buyer.claim, listingPin: state.pin, agreementHash: request.proposal.plan.agreementHash,
    sourceBinding: { ...buyerBindingBase, ...Object.fromEntries(SHARED_BINDING_MEMBERS.map((key) => [key, sellerBinding[key]])) },
    amountOs: PURCHASE_AMOUNT_OS, paymentObserved: false, paymentTxRef: null, prePaymentOpen: true });
  const commit = () => agent.commitOnSignature({ jobId: JOB, agreement, signedProjection: agreementCreateProjection(agreement) });
  return { world, session, fixture, agent, agreement, policy: policy?.policy ?? null, purchases, commit, ledgerLines: () => approvalLedgerLines(directory) };
}
