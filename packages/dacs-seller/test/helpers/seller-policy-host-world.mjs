// Unshipped test helper: the installed seller host (startSellerHost with a buildCapabilities factory) over the production wallet-session
// port, with the seller policy over one approval ledger in the data directory and delivery evidence enabled. The finalized hook
// binds the policy to the session's transport binding and builds the delivery capability from a TP-1 token admitted for the
// finalized binding. The policy reads each job's purchase from the buyer's own driven state and the payment the test made, and
// the payload hash of each Deliverable it approved, which is the hash the job's delivery evidence commits to. The operator answers
// each hold the policy refers to it (the Vet record before an Agreement exists) with yes, unless the test answers. A restart closes the host and
// starts it again over the same directories, node, clock and buyer state: a new ledger object and a new wallet session over the same files.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { buyer } from './protocol-fixture.mjs';
import { ENDPOINT, api, fixtureClaim, nodeConnection, privateDataDirectory, replayNode, sellerPublications, setPurchaseAdmission, T0 } from './seller-node-wallet-world.mjs';
import { createSellerSessionHostWorld, paidState } from './seller-session-host-world.mjs';
import { shippedEvidenceReader } from './shipped-build-evidence.mjs';

const { railSteward } = await import('./rail-authority-fixture.mjs');
const { DACS_SELLER_HTTP_PATHS: PATHS } = await import('@kynesyslabs/dacs/wire');
const { composeSellerApproval, createExactOperatorApproval, parsePolicyLedger } = await import('../../src/devnet-demo/operator-approval.mjs');
const { createDevnetDemoDeliveryCapability } = await import('../../src/devnet-demo/native-delivery.mjs');
const { NATIVE_PAYMENT_EVIDENCE } = await import('../../src/dacs/native-payment-evidence-consumer.mjs');
const { SELLER_APPROVAL_LEDGER_FILE } = await import('../../src/cli/config.mjs');

const CLAIM_PREFIX = 'did:demos:agent:';
const POLICY_MAX_TOTAL_OS = '100000000000';
const PAYMENT_PHASE_INDEX = 2;
const DELIVERY_PHASE_INDEX = 3;
const linesOf = (text) => text.split('\n').filter(Boolean).map((line) => JSON.parse(line));

// The buyer's view of `jobId` as the policy's purchase projection: agreed, with the payment the test made once there is one; null before
// the buyer holds an Agreement.
function purchaseOf(state, jobId, sellerClaim, sourceBinding, payment) {
  if (!state?.agreement) return null;
  const { listingId, version, contentHash } = state.agreement.listingRef;
  return { jobId, seller: sellerClaim, buyer: buyer.claim, listingPin: { listingId, version, contentHash }, sourceBinding: { ...sourceBinding },
    verifiedAgreementBinding: { ...sourceBinding }, agreementHash: state.agreementHash, amountOs: state.amountOs, paymentObserved: payment !== undefined,
    paymentTxRef: payment ?? null, prePaymentOpen: true };
}

/**
 * Starts the host and resolves:
 * - `world`: the current seller session host world (seller-session-host-world.mjs); `commit()` drives a new job to its commitment, `pay(jobs)` is
 *   the world's `payShared` and also tells the policy which payment each job made, and `claim(jobId)` sends the job's payments request, which
 *   makes the Deliverable and delivery evidence CREATEs under the policy, again after a restart;
 * - `ledgerPath` and `ledger()` (the approval ledger's lines), `node`, `files`, `clock`, `label` (the TP-1 label the port publishes under)
 *   and `delivery` (each start's `{ token, binding }`); `cutNextSettlement()` makes the next start's recovery read each held write back and end
 *   before it appends the settlement;
 * - `approver()`: another policy approver over the same ledger, with the default limits, as another process would hold it;
 * - `restart()`: closes the host and starts it again over the same files.
 * `limits` are the host's policy limits and `operator(request)` its operator's answer to each hold.
 */
export async function policyHostWorld(t, { railAuthority = railSteward().railAuthority(), limits = {}, operator = () => true, files = null, stateFile, saved, purchaseProfile } = {}) {
  setPurchaseAdmission('testnet-tp1');
  const readDeploymentEvidence = shippedEvidenceReader({ endpoint: ENDPOINT, clock: { now: () => T0 } });
  const connection = await nodeConnection();
  t.after(() => connection.owner.close());
  const label = api.tp1AuthorityLabel(connection.admission.binding), claim = await fixtureClaim();
  files ??= { dataDirectory: privateDataDirectory(t), vetDirectory: privateDataDirectory(t) };
  const node = replayNode(stateFile), paid = paidState(saved?.paid), anchored = new Map(saved?.anchored);
  const clock = { at: saved?.at ?? T0, now: () => clock.at }, delivery = [], payments = new Map(saved?.payments), deliverableHashes = new Map(saved?.hashes), kept = new Map(saved?.kept), state = { world: null, cut: null };
  // The buyer's driven state of a job, which a restart keeps: the new host world's driver starts without it.
  const driven = (jobId) => (state.world?.driver.state(jobId)?.agreement ? state.world.driver.state(jobId) : kept.get(jobId));
  const ledgerPath = join(files.dataDirectory, SELLER_APPROVAL_LEDGER_FILE);
  const publications = sellerPublications();
  publications.demoArtifactPublication = { ...publications.demoArtifactPublication, authority: label,
    artifactKinds: [...publications.demoArtifactPublication.artifactKinds, 'SettlementEvidence'] };
  const approvalOver = (sourceBinding) => {
    state.approver = (limitsOf) => {
      const policy = createExactOperatorApproval({ maxTotalOs: POLICY_MAX_TOTAL_OS, evidencePath: ledgerPath, now: clock.now, sellerApproval: { mode: 'policy', ...limitsOf },
        policy: { address: `0x${claim.slice(CLAIM_PREFIX.length)}`, seller: claim, sourceBinding, artifactAuthority: label, listingPin: () => state.pin ?? null,
          paymentPhaseIndex: () => PAYMENT_PHASE_INDEX, deliveryPhaseIndex: () => DELIVERY_PHASE_INDEX, deliveredPayloadHash: (jobId) => deliverableHashes.get(jobId) ?? null,
          ...(purchaseProfile ? { purchaseProfile } : {}),
          resolvePurchase: async (jobId) => {
            const purchase = purchaseOf(driven(jobId), jobId, claim, sourceBinding, payments.get(jobId));
            if (purchase) state.pin = purchase.listingPin;
            return purchase;
          } } });
      t.after(() => policy.stop());
      return policy;
    };
    const composed = composeSellerApproval({ mode: 'policy', policy: state.approver(limits), manual: async (request) => operator(request) });
    // The payload hash of each Deliverable the policy approves is the hash its delivery evidence must commit to; the seller's retained
    // Deliverable would give it again after a restart, so the test keeps it across restarts.
    const approve = Object.assign(async (request) => {
      const answer = await composed(request);
      if (answer === true && request.content?.artifactKind === 'Deliverable') deliverableHashes.set(request.content.jobId, request.content.deliveryBinding.payloadHash);
      return answer;
    }, composed);
    // The next startup recovery reads each held write back and then dies before it appends a settlement: the readback is made and
    // recorded, and the ledger is left as it was.
    approve.reconcile = (included) => {
      const { cut } = state;
      state.cut = null;
      return composed.reconcile(cut && included ? async (request) => { cut.push([request.content.logicalAddress, await included(request)]); return false; } : included);
    };
    return approve;
  };
  const start = async (journalMode) => {
    const sourceBinding = {};
    let opened = null;
    return createSellerSessionHostWorld(t, { node, now: clock.now, files: { ...files, journalMode }, anchored, paid, readDeploymentEvidence, railAuthority, publications,
      approval: () => ({ approve: approvalOver(sourceBinding), approvalMode: 'policy' }),
      onPortOpen: ({ port }) => { opened = port; },
      afterFinalize: async ({ session, binding }, members) => {
        Object.assign(sourceBinding, session.transport.transportBinding);
        const currentLocal = () => {
          const { endpoint, transportAuthority, connectionId } = opened.authority.context();
          return { endpoint, transportAuthority, connectionId };
        };
        const token = await api.admitTp1Authority({ binding, currentLocal });
        delivery.push({ token, binding });
        return { ...members, nativeDemDelivery: createDevnetDemoDeliveryCapability({ authority: token, binding, anchor: opened.artifactAnchor, deliveryEvidenceEnabled: true }) };
      } });
  };
  state.world = await start(saved ? 'open' : 'create');
  const world = () => state.world;
  return { get world() { return world(); }, ledgerPath, files, node, clock, delivery, label,
    snapshot: () => ({ at: clock.at, paid: paid.saved(), anchored: [...anchored], payments: [...payments], hashes: [...deliverableHashes], kept: [...kept] }),
    commit: async () => {
      const { job, outcome } = await world().job.runTo('commitment');
      const { agreement, agreementHash, amountOs } = world().driver.state(job.jobId);
      kept.set(job.jobId, { agreement, agreementHash, amountOs });
      return { job, outcome };
    },
    // The job's payments request, sent over the current host's own buyer, also after a restart.
    claim: async (jobId) => {
      const { http, wire } = world().driver, { agreementHash } = kept.get(jobId), { txHash } = payments.get(jobId);
      const body = { jobId, txHash, payerPayingKey: buyer.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE };
      const answer = await http.post(PATHS.payments, await wire.signRequest(PATHS.payments, body, { jobId, agreementHash }));
      return { status: answer.status, body: answer.body };
    },
    pay: async (jobs) => {
      const result = await world().payShared(jobs);
      const { blockNumber } = new Map(paid.payments.saved().transfers).get(result.txHash);
      for (const job of jobs) payments.set(job.jobId, { kind: 'demos', txHash: result.txHash, blockNumber });
      return result;
    },
    // Arms the cut for the next start; returns the `[logicalAddress, readback]` pairs its recovery made.
    cutNextSettlement: () => { state.cut = []; return state.cut; },
    approver: () => state.approver({}),
    ledger: async () => linesOf(await readFile(ledgerPath, 'utf8')),
    rows: async () => parsePolicyLedger(await readFile(ledgerPath, 'utf8')).rows,
    restart: async () => { await state.world.close(); state.world = await start('open'); } };
}
