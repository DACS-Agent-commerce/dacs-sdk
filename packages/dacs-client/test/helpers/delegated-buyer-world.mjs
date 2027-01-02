import { fixtureApproval } from './approval-reader.mjs';
// A buyer of the real delegated seller host: the public purchase service and protocol over a durable purchase store, a seller
// transport whose delegated resolver names the Listing's endpoint, and the real pinned HTTPS connector, which reaches the host
// through a loopback TLS front. The buyer and the seller share one clock. The front counts each request by path and can lose a
// request or its answer, or answer in place of the host.
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { canonicalize, contentHash, demosSignedTransactionProofHash, logicalToStorageProgramName, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS, TP1_APPROVED_IDENTITY_RECORD, bindTp1Profile } from '@kynesyslabs/dacs/wire';
import { FIXTURE_RECEIPT_LIMITS, setPurchaseAdmission } from './wire-client-fixture.mjs';
import { withSeller } from './seller-stand-in.mjs';
import { answerDiscovery } from './discovery-connector-loader.mjs';
import { nativePaymentContent, signedTransaction } from '../../../../test/helpers/node-transaction-answer.mjs';
import { rc35NetworkInfo } from '../../../../test/helpers/rc35-node-answer.mjs';

// Everything that loads client or seller source comes after the admission hook and the stored-flow loader above.
const { openDatabase } = await import('./purchase-integrity-database.mjs');
const { createOperationStore } = await import('./purchase-integrity-operations.mjs');
const { passiveNativeWorld, IDENTITY } = await import('./passive-native-world.mjs');
const { requestBoundary } = await import('./request-boundary.mjs');
const { nativeWalletLaneKey } = await import('../../src/wallet/effect-history.mjs');
const { startHttpsSeller } = await import('./seller-https-rig.mjs');
const { paidDelegatedHostWorld } = await import('../../../dacs-seller/test/helpers/delegated-host.mjs');
const { jobOf } = await import('../../../dacs-seller/test/helpers/delegated-session-routes-world.mjs');
const { fetchAsHost } = await import('../../../dacs-seller/test/helpers/listener-host.mjs');
const { TEST_CONNECTION, authorityReader } = await import('../../../dacs-seller/test/helpers/wire-authority-fixture.mjs');
const { ordersForReview } = await import('./order-review.mjs');
const { purchaseSupport } = await import('../../../dacs-seller/src/dacs/listing.mjs');
const { listingPin } = await import('../../../dacs-seller/src/dacs/purchase-protocol.mjs');
const { createCoordinateStore, createDemDeliveryContextRouteCaller, createProtocolPurchases, createPurchaseService, createSourceDemoSellerTransport, createSqlitePurchaseStore,
  OperationError, PAID_WRITE_FEE_CEILING_OS } = await import('../../src/index.mjs');
const { NO_PAYMENT_REQUEST } = await import('../../src/dacs/unpaid-closing.mjs');
const { createProtocolPurchases: createInternalProtocolPurchases, createSellerRequestRecords, OFFLINE_AGREEMENT_PROFILE } = await import('../../src/dacs/protocol-purchases.mjs');
const { bindHostStop } = await import('../../src/host-stop.mjs');
const { keepPolicyRecord } = await import('../../src/dacs/two-sided-vet.mjs');
const { signedGasAndFeesOs } = await import('../../src/wallet/signed-write-fees.mjs');
const { transferClaimsKey } = await import('../../src/wallet/devnet-native-transport.mjs');
const { createSellerHttpsConnector } = await import('../../src/dacs/seller-https-connector.mjs');
const { createNativePaymentEvidenceConsumer, createPurchaseChallenges } = await import('../../src/index.mjs');
const { createDevnetAgreementTransport, createDevnetSettlementTransport, DEVNET_SETTLEMENT_POLICY } = await import('../../src/wallet/devnet-native-transport.mjs');
const { createDevnetNativeCommitmentCapability, DEVNET_NATIVE_COMMITMENT_MARKER } = await import('../../src/devnet-demo/commitment-consumer.mjs');
const { SELLER_SR2_PUBLIC_PROJECTION } = await import('../../src/dacs/seller-sr2-agreement-consumer.mjs');
const { NATIVE_AGREEMENT_PAYMENT } = await import('../../src/dacs/native-agreement-payment-consumer.mjs');
const { NATIVE_PAYMENT_EVIDENCE } = await import('../../src/dacs/native-payment-evidence-consumer.mjs');
const { createNativeDemDeliveryCapability } = await import('../../src/dacs/native-dem-delivery-consumer.mjs');
const { routeEntries, savedAnswer, savedCommandBody } = await import('../../src/dacs/delegated-commands.mjs');
const { useFixtureReceiptReadProfile } = await import('../../src/dacs/receipt-label-read-profile.mjs');
const { registerCreatePath } = await import('../../src/dacs/demos-sr2-wallet-bridge.mjs');
const { readOnlyBoundary } = await import('./read-only-boundary.mjs');
const { RECEIPT_FEE_CEILINGS } = await import('../../../dacs-seller/test/helpers/protocol-fixture.mjs');
const { recordingApproval } = await import('./payment-evidence-approval-double.mjs');
const { createDeliverableWalletJournal } = await import('../../../dacs-seller/src/index.mjs');
const { createNativeDemDeliveryCapability: createSellerDemDeliveryCapability } = await import('../../../dacs-seller/src/dacs/native-dem-delivery-consumer.mjs');
const { commandRows } = await import('../../../dacs-seller/test/helpers/delegated-command-world.mjs');
const { transportPath } = await import('../../../dacs-seller/test/helpers/delegated-custody-fixture.mjs');
const { DEMOS_SR2_FIXTURE_CHAIN_IDENTITY } = await import('../../../dacs-seller/src/dacs/demos-sr2-adapter.mjs');
const { INACTIVE_FORK_NETWORK_INFO } = await import('../../../dacs-seller/test/helpers/network-info.mjs');
const { EXPLICIT_RESUME_SCOPE_HEADER } = await import('../../../dacs-seller/src/dacs/explicit-resume.mjs');
const { REPLAY_ONLY_HEADER } = await import('../../../dacs-seller/src/dacs/seller-delegated-commands.mjs');
const { agreementRequestHash, sendRequest } = await import('../../src/dacs/agreement-create-delivery.mjs');
const { DEVNET_AGREEMENT_KIND } = await import('../../src/wallet/devnet-native-transport.mjs');
const { bindRequestFeeCeiling } = await import('../../src/wallet/signed-write-fees.mjs');
const { DEM_DELIVERY_CONTEXT_SOURCE } = await import('../../src/dacs/dem-delivery-context-consumer.mjs');

// What a stand-in wallet tells the purchase's claim about the CREATE it is about to send, built like the wallet bridge's createIdentity: the
// sendTransaction call with its bound fee limit, and the hash of its create request.
const claimedCreate = (wanted, { network, chainIdentity }, { planId, nonce, nativeAddress, feeCeilingOs, content = { nonce, to: nativeAddress } }) => {
  const envelopeHash = sha256Hex(canonicalize(wanted.artifact));
  const request = sendRequest(network, wanted, DEVNET_AGREEMENT_KIND, { contentHash: wanted.receiptContentHash, envelopeHash,
    unsignedTransaction: { content: { ...content, network, chainIdentity } } });
  if (feeCeilingOs !== undefined) bindRequestFeeCeiling(request, feeCeilingOs);
  return { planId, nonce, nativeAddress, feeCeilingOs, request, requestHash: agreementRequestHash(request.params[0]),
    scope: { jobId: wanted.jobId, writer: wanted.writer, logicalAddress: wanted.logicalAddress, agreementHash: wanted.receiptContentHash, envelopeHash, network, chainIdentity } };
};

const ACCOUNT_ID = 'TEST-buyer';
const HANDOFF_SECRET = 'TEST-delegated-buyer-'.repeat(2);
// The begin scope and delegation last two hours: past a ten-minute move of both clocks they still hold the five-minute margin.
export const SESSION_LIFETIME_MS = 2 * 60 * 60 * 1000;
const PURCHASE_WINDOW_MS = 4 * 60 * 60 * 1000;
const HANDOFF_TTL_MS = 24 * 60 * 60 * 1000;
// A leg may hold several unpaid purchases of one buyer open at once.
const PURCHASE_LIMITS = Object.freeze({ maxUnpaidPerAccount: 20, maxUnpaidPerWallet: 20, maxStartsPerHour: 50 });
// Jobs the paid world's own session steps never reach.
const FIRST_JOB = 100;
const DOMAIN = Object.freeze({ network: 'testnet', rail: 'demos-native:DEM', mode: 'public-chain-read', chainIdentity: IDENTITY });
const ANSWER_HEADERS = ['content-type', 'x-dacs-session-answer', 'x-dacs-seller-peer', 'x-dacs-derived-request'];
const COMMANDS_PATH = '/dacs/v1/sessions/commands';
// The key a test names a request by: the path, or for a seller command the Base route it carries.
const routeOf = (record) => (record.path === COMMANDS_PATH ? JSON.parse(record.body.toString('utf8')).body.route : record.path);
const PUBLIC_ORIGIN = 'https://portal.example.invalid';
const APPROVE_PURPOSE = 'TEST-approve';
const APPROVAL_TTL_MS = 5 * 60 * 1000;
// The paid buyer's sources pin this endpoint and reach the paid host's scripted node through its own fetch.
const PAID_RPC = 'https://rpc.invalid/';
const COMMITMENT_AUTHORITY = 'TEST-RUN-delegated-buyer';
const DELIVERY_AUTHORITY = 'TEST-delegated-buyer-delivery';
// The four protocol terms of a paid native purchase: the seller's native commitment, read from the buyer's public signed CREATE,
// and the native payment with its evidence.
const PAID_TERMS = Object.freeze({ sellerCommitment: DEVNET_NATIVE_COMMITMENT_MARKER, sellerAgreementProjection: SELLER_SR2_PUBLIC_PROJECTION,
  nativePayment: NATIVE_AGREEMENT_PAYMENT, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE });
// The buyer's receipt limits: the paid host's own fee ceilings, so the seller's reservation fits them exactly, and the fixture's mandate cap.
const PAID_RECEIPT_LIMITS = Object.freeze({ receiptFeeCeilings: { ...RECEIPT_FEE_CEILINGS }, buyerMandateCapOs: FIXTURE_RECEIPT_LIMITS.buyerMandateCapOs });

// The finalized receipt of the buyer's Agreement CREATE `signed` once the node included it, with the write proof
// decodeDemosAnchorReceiptProof reads.
function agreementReceipt(node, signed, { logicalAddress, writer, receiptContentHash }, chainIdentity) {
  const { blockNumber, includedAt } = node.inclusion(signed.hash), [, operation] = signed.content.data;
  const proof = { proofVersion: '1', chainIdentity, writer, operation: 'create', signedTransactionHash: demosSignedTransactionProofHash(signed),
    finalityProofHash: sha256Hex(`TEST-final:${signed.hash}`), nativeRead: { programName: logicalToStorageProgramName(logicalAddress), valueHash: sha256Hex(`TEST-value:${signed.hash}`), observedAt: includedAt } };
  return { receiptVersion: '1', substrate: 'demos', finalityProfile: 'demos-bft-confirmed-native-read', state: 'finalized', observationDisposition: 'established', logicalAddress,
    nativeAddress: operation.storageAddress, contentHash: receiptContentHash, transactionRef: { kind: 'demos-storage-program', value: signed.hash }, writer, nonce: String(signed.content.nonce),
    observedAt: includedAt, blockRef: { id: sha256Hex(`TEST-block:${blockNumber}:${signed.hash}`), height: String(blockNumber), timestamp: includedAt },
    evidence: { kind: 'demos-bft-write-proof-v1', value: Buffer.from(canonicalize(proof)).toString('base64url') } };
}

/**
 * The paid buyer's side on the paid host's scripted node. It is built before the host, so it reaches the host's native world only
 * through `nativeOf()`, once a call needs it. `stored(id)` reads a purchase row, `seed(id, patch)` edits its protocol state and `sends()`
 * is the number of seller commands so far. Returns the buyer's Agreement source and the read-only evidence source (each closed after
 * the test), `sourceBinding` (the network, chain and transport binding the host's CREATEs must bind), the `dacsProtocol` members of a
 * paid purchase, the service's `chain`, the refused calls `anchorCalls` (commitment anchor) and `deliveryCalls` (delivery capability),
 * `holdAgreementWrite()` (the world member of that name), and the timed binding edit:
 * `editBindingAfterAnchor(id, patch)`, `transitioned(id, write)` for the store and `edits` (`{ fired, at }`). `stallNode(on)` makes
 * each later node read of the buyer's sources wait, unanswered, until its own signal aborts. `chainReadTimeoutMs`, when given, is
 * the Agreement source's own read deadline.
 */
function paidBuyer(t, { nativeOf, now, stored, seed, sends, chainReadTimeoutMs, agreementStore, chainIdentity }) {
  let stalled = false;
  const nodeOf = () => nativeOf().node, fetchImpl = (url, options = {}) => (stalled
    ? new Promise((_resolve, reject) => options.signal?.addEventListener('abort', () => reject(options.signal.reason), { once: true })) : nodeOf().fetchImpl(url, options));
  const expected = { network: 'testnet', chainIdentity, pinVersion: 'TEST-pin', endpoint: PAID_RPC, transportAuthority: 'TEST-owner' };
  const context = { network: expected.network, endpoint: PAID_RPC, transportAuthority: expected.transportAuthority, connectionId: 'TEST-connection' };
  const records = new Map(), locks = new Map();
  const journal = agreementStore?.journal ?? { get: async (key) => structuredClone(records.get(key)), entriesSync: () => structuredClone([...records]), entries: async () => structuredClone([...records]),
    put: async (key, value) => { records.set(key, structuredClone(value)); },
    withWalletLock: async (key, work) => {
      const prior = locks.get(key) ?? Promise.resolve();
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      locks.set(key, prior.then(() => gate));
      await prior;
      try { return await work(); } finally { release(); }
    } };
  // Both sources observe the node's chain under the same read connection; neither signs or sends anything.
  const transportOwner = { getContext: () => ({ ...context }), acquireConnectionFence: async () => ({ context: { ...context }, release() {} }) };
  const source = createDevnetAgreementTransport({ boundary: readOnlyBoundary, expected, journal, now, fetchImpl, transportOwner, ...(chainReadTimeoutMs ? { timeoutMs: chainReadTimeoutMs } : {}) });
  t.after(() => source.close());
  const sourceBinding = { network: expected.network, chainIdentity: expected.chainIdentity, transportBinding: source.transportBinding };
  const evidenceJournal = { get: async () => null, entries: async () => [], put: async () => { throw new Error('TEST the evidence source writes nothing'); }, withWalletLock: (_key, work) => work() };
  const evidenceSource = createDevnetSettlementTransport({ boundary: readOnlyBoundary, expected, journal: evidenceJournal, now, fetchImpl, transportOwner,
    settlementPublication: { policy: DEVNET_SETTLEMENT_POLICY, artifactKind: 'SettlementEvidence', phase: 'pay-dem', railId: 'demos-native:DEM', phaseIndex: 2, authority: 'TEST-delegated-buyer-settlement' } });
  t.after(() => evidenceSource.close());

  // The seller commitment and delivery capabilities. The buyer reads the commitment and the Deliverable from the chain, so their
  // operations refuse and count.
  const anchorCalls = { readRetained: 0, verifyReceipt: 0 }, deliveryCalls = { submit: 0, reconcile: 0, read: 0, verifyReceipt: 0 };
  const refused = (calls, name) => () => { calls[name]++; throw new Error(`TEST the buyer reads from the chain, not through the capability's ${name}`); };
  const commitment = createDevnetNativeCommitmentCapability({ authority: COMMITMENT_AUTHORITY });
  const delivery = createNativeDemDeliveryCapability({ authority: DELIVERY_AUTHORITY,
    ...Object.fromEntries(Object.keys(deliveryCalls).map((name) => [name, refused(deliveryCalls, name)])) });

  // The timed binding edit: armed for one purchase, it waits for that purchase's anchored Agreement save and then applies at the
  // next read of the wallet journal, which the commitment step makes before it sends.
  let armed = null;
  const edits = { fired: 0, at: null };
  const editBindingAfterAnchor = (id, patch) => { if (armed) throw new Error('TEST a binding edit is already armed'); armed = { id, patch, anchored: false }; };
  const transitioned = (id, write) => { if (armed?.id === id && write?.event === 'protocol_agreement' && write.data?.outcome === 'anchored') armed.anchored = true; };
  const walletJournal = { ...journal, entries: async () => {
    if (armed?.anchored) { const { id, patch } = armed; armed = null; seed(id, patch); edits.fired++; edits.at = sends(); }
    return journal.entries();
  } };

  // The Agreement wallet. The seller takes the Agreement in from the stored proposal's two contributions and must keep exactly the
  // Agreement the buyer anchors; then the buyer's signed CREATE reaches the node and its verified record the wallet journal.
  const answers = agreementStore?.answers ?? new Map();
  const takeIn = async (id, { jobId, artifact }) => {
    const p = stored(id).state.protocol, plan = p.planned?.plan, [, entry] = routeEntries(p, DACS_SELLER_HTTP_PATHS.proposals).find(([, saved]) => saved.answer && !saved.refusal) ?? [];
    if (entry === undefined) throw new Error('TEST the Agreement wallet needs an answered proposal');
    const buyerContribution = savedCommandBody(entry).body.payload.proposal.buyerContribution, sellerContribution = savedAnswer(entry).contribution;
    if (sellerContribution === undefined) throw new Error('TEST the proposal answer carries no seller contribution');
    if (plan === undefined || buyerContribution.planHash !== plan.planHash || sellerContribution.planHash !== plan.planHash) throw new Error('TEST the contributions are not the stored plan\'s');
    nativeOf().takeBuyerBundle(jobId, p.buyerBundle);
    const kept = await nativeOf().takeAgreement(jobId, plan, [buyerContribution, sellerContribution]);
    if (canonicalize(kept) !== canonicalize(artifact)) throw new Error('TEST the seller keeps another Agreement than the buyer anchors');
  };
  // The buyer's CREATE binds the source as the shipped artifact anchor binds a CREATE.
  const writeAgreement = async (id, wanted, limitOs, claim) => {
    await takeIn(id, wanted);
    await heldAnchor(wanted);
    const node = nodeOf(), signed = node.create(nativeOf().buyerKey, { logicalAddress: wanted.logicalAddress, artifact: wanted.artifact, artifactKind: 'Agreement' }, sourceBinding);
    const cost = signedGasAndFeesOs(signed.content.transaction_fee);
    if (limitOs !== undefined && (cost === null || cost > BigInt(limitOs))) throw new Error('TEST the Agreement CREATE costs more than its limit');
    claim?.(claimedCreate(wanted, source.pins, { planId: signed.hash, nonce: signed.content.nonce, nativeAddress: signed.content.to, feeCeilingOs: limitOs, content: signed.content }));
    node.apply(signed);
    await node.committed(signed.hash);
    await journal.put(`sr2/adapter/${signed.hash}`, { stage: 'verified', authorizationProfile: 'embedded-storage-anchor-create', logicalAddress: wanted.logicalAddress, writer: wanted.writer,
      transactionHash: signed.hash, hash: wanted.receiptContentHash, authorizedTransaction: signed });
    return { status: 'native-read-visible', artifact: wanted.artifact, receipt: agreementReceipt(node, signed, wanted, chainIdentity) };
  };
  const anchored = async (id, wanted, limitOs, claim) => {
    if (!answers.has(wanted.logicalAddress)) answers.set(wanted.logicalAddress, await writeAgreement(id, wanted, limitOs, claim));
    return structuredClone(answers.get(wanted.logicalAddress));
  };
  // The armed hold of the next Agreement write: it waits after the seller's intake and before the node write, until released.
  let anchorHold = null;
  const holdAgreementWrite = () => {
    if (anchorHold !== null) throw new Error('TEST an Agreement write hold is already armed');
    let reach, release;
    const reached = new Promise((resolve) => { reach = resolve; }), released = new Promise((resolve) => { release = resolve; });
    anchorHold = { reach, released };
    return { reached, release: (error) => release(error) };
  };
  const heldAnchor = async (wanted) => {
    const hold = anchorHold;
    if (hold === null) return;
    anchorHold = null;
    hold.reach(wanted);
    const error = await hold.released;
    if (error !== undefined) throw error;
  };
  // The bridge keeps the fee limit it is given: a CREATE that costs more is neither claimed nor applied to the node.
  const bridgeFor = (operation) => registerCreatePath({ keepsFeeLimit: () => true, anchor: (wanted, limitOs) => anchored(operation.id, wanted, limitOs), resume: (wanted) => anchored(operation.id, wanted),
    verifyReceipt: async ({ receipt, logicalAddress }) => (answers.has(logicalAddress) && canonicalize(answers.get(logicalAddress).receipt) === canonicalize(receipt) ? 'valid' : 'invalid') },
  { anchor: (wanted, claim, limitOs) => anchored(operation.id, wanted, limitOs, claim),
    observe: async (_planId, { logicalAddress }) => (answers.has(logicalAddress) ? structuredClone(answers.get(logicalAddress)) : { status: 'indeterminate', code: 'handoff-not-issued' }) });

  const reader = source.chainReader();
  const chain = { network: 'testnet', evidenceMode: 'public-chain-read', pinnedIdentity: chainIdentity, networkIdentity: async () => ({ identity: chainIdentity, mode: 'public-chain-read' }),
    getAddressBalance: async () => 10n ** 20n, getTransactionFees: async () => 1n, getAddressNonce: async (address) => nodeOf().accountNonce(address),
    observePurchaseTransfer: (hash, options) => reader.observePurchaseTransfer(hash, options), observeTransfer: (hash, options) => reader.observeTransfer(hash, options),
    getTransaction: (hash, options) => reader.getTransaction(hash, options), findTransferAtNonce: (address, nonce, options) => reader.findTransferAtNonce(address, nonce, options) };
  const dacsProtocol = { walletAgreement: { sourceCapability: source, network: 'testnet', rpcUrl: PAID_RPC, journal: agreementStore?.journal ?? walletJournal, bridgeFor },
    nativeSellerCommitment: commitment, nativeAgreementPayment: source, nativeDemDelivery: delivery,
    nativePaymentEvidence: createNativePaymentEvidenceConsumer({ rpcUrl: PAID_RPC, sourceCapability: evidenceSource, fetchImpl, now }) };
  let lastBinding = null;
  const captureBinding = async () => { lastBinding = await source.observeBinding(); };
  const recordPayment = (tx) => {
    const signedTransaction = { ...structuredClone(tx), status: '', blockNumber: null };
    const networkBinding = structuredClone(lastBinding);
    const row = { stage: 'broadcast-accepted', hash: tx.hash, nonce: tx.content.nonce, networkBinding, signedTransaction };
    records.set(`devnet/native-transfer/${tx.hash}`, row);
    // A wallet that keeps its lane moves it to the payment.
    const lane = networkBinding && nativeWalletLaneKey(networkBinding, tx.content.from);
    if (records.has(lane)) records.set(lane, structuredClone(row));
  };
  return { source, sourceBinding, dacsProtocol, chain, anchorCalls, deliveryCalls, editBindingAfterAnchor, transitioned, edits, holdAgreementWrite, captureBinding, recordPayment, stallNode: (on) => { stalled = on; } };
}

/**
 * The paid host's Deliverable wallet under the world's send control: the seller's guarded Deliverable journal over the node of the
 * native world `holder.native` names once it exists, signing with the seller key and binding `sourceBinding` as the host's own
 * Deliverable signer does. Each send approval is one manual decision of `approval`: a `'refuse'` script entry refuses it
 * (approval_required, nothing broadcast), a pending script function holds it, and otherwise it is given. Returns `withJournal(built)`,
 * which gives a host start the journal's delivery capability and resume, `withheldScope(jobId)`, the journal's resume scope of
 * the job's withheld Deliverable CREATE, or null, `keptDeliverable(jobId)`, the exact signed CREATE the journal keeps for the job, or
 * null, and `markKilledBeforeSend(jobId)`, which puts that CREATE's marker back to `prepared`, as a seller leaves it that is killed
 * after the CREATE was signed and before its send was decided.
 */
function sendWallet(t, holder, approval, sourceBinding) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-send-control-')));
  let journal = null;
  t.after(() => { journal?.close(); rmSync(dir, { recursive: true, force: true }); });
  const node = () => holder.native.node, key = () => holder.native.sellerKey;
  const signedDeliverable = ({ logicalAddress, artifact, artifactKind, deliveryBinding }) => {
    const { content: { gcr_edits: edits, ...members } } = node().create(key(), { logicalAddress, artifact, artifactKind }, sourceBinding);
    // The seller's wallet signs sorted members, then the edits, with the amount, the fees and the debits as text in OS.
    const { network_fee: networkFee, rpc_fee: rpcFee, additional_fee: additionalFee } = members.transaction_fee, signed = { ...members, amount: String(members.amount),
      transaction_fee: { ...members.transaction_fee, network_fee: String(networkFee), rpc_fee: String(rpcFee), additional_fee: String(additionalFee) } };
    const content = { ...Object.fromEntries(Object.keys(signed).sort().map((member) => [member, signed[member]])), gcr_edits: edits.map((edit) => (edit.type === 'balance' ? { ...edit, amount: String(BigInt(edit.amount) * 1_000_000_000n) } : edit)) };
    content.data[1].metadata.deliveryBinding = structuredClone(deliveryBinding);
    content.gcr_edits[1].context.data = { variables: structuredClone(content.data[1]), metadata: structuredClone(content.data[1].metadata) };
    const hash = sha256Hex(JSON.stringify(content));
    return { signedTransaction: JSON.stringify({ hash, content, signature: { type: 'ed25519', data: key().signWallet(hash) } }), txHash: hash, nonce: content.nonce };
  };
  const approveSend = async ({ txHash }) => {
    const grant = await approval.prepare({ txHash });
    if (grant === null) throw Object.assign(new Error('TEST the operator refused the send'), { code: 'approval_required' });
    await approval.settle(grant, 'approved');
    return { approval: { release: async () => {} } };
  };
  const open = () => createDeliverableWalletJournal({ path: join(dir, 'deliverable.sqlite'), readTimeoutMs: 5000, readNetworkInfo: async () => INACTIVE_FORK_NETWORK_INFO,
    approveAhead: async () => ({ approval: { release: async () => {} } }),
    signCreate: async (input, { authorize }) => { if (authorize() !== true) throw new Error('TEST the signature was not authorized'); return signedDeliverable(input); },
    approveSendAhead: (retained) => approveSend(retained),
    broadcast: async ({ signedTransaction }) => { node().receive(signedTransaction); },
    readAccountNonce: async () => ({ nonce: node().accountNonce(key().address), blockHeight: node().blockHeight() }),
    readTransactionState: async ({ txHash }) => ({ state: node().transactionState(txHash), checkedThroughBlock: node().blockHeight() }) });
  // The Deliverable as the node reads it back, authenticated against the exact signed CREATE the journal kept.
  const readBack = async ({ logicalAddress, deliveryBinding }) => {
    const signedProjection = await journal.readSignedProjection({ logicalAddress });
    if (signedProjection === null) return { status: 'absent', reason: 'TEST the journal keeps no Deliverable CREATE' };
    const read = await node().reader.read(logicalAddress, { expectedWriter: key().claim, expectedArtifactKind: 'Deliverable', signedProjection, expectedDeliveryBinding: deliveryBinding });
    return read.status === 'present' ? { status: 'present', artifact: read.artifact, receipt: read.receipt, signedProjection, demosEvidence: read.demosEvidence }
      : { status: 'absent', reason: 'TEST the Deliverable did not read back' };
  };
  const withJournal = (built) => {
    journal ??= open();
    const nativeDemDelivery = createSellerDemDeliveryCapability({ authority: 'TEST-send-control', submitAuthorized: journal.submitAuthorized, read: readBack,
      reconcile: async (input) => { const read = await readBack(input); return read.status === 'present' ? { status: 'complete', reconciliationId: read.receipt.transactionRef.value, observedAt: read.receipt.observedAt } : read; },
      verifyReceipt: async ({ logicalAddress, report, receipt, receiptContentHash, deliveryBinding, signedProjection }) => node().reader.verifyReceipt({ receipt, logicalAddress, artifact: report,
        expectedWriter: key().claim, artifactKind: 'Deliverable', deliveryBinding, receiptContentHash, signedProjection: signedProjection ?? await journal.readSignedProjection({ logicalAddress }) }) });
    return { ...built, deliveryEvidenceEnabled: false, nativeDemDelivery, resumeDeliverableCreate: journal.resume };
  };
  const withheldScope = (jobId) => journal.readWithheldCreateScope({ logicalAddress: `dacs4:deliverable:${jobId}`, jobId, expectedJournalId: journal.journalId });
  const keptDeliverable = (jobId) => journal.readSignedProjection({ logicalAddress: `dacs4:deliverable:${jobId}` });
  const markKilledBeforeSend = (jobId) => {
    const db = new DatabaseSync(join(dir, 'deliverable.sqlite'));
    try {
      const { changes } = db.prepare("UPDATE journal_meta SET value = replace(value, '\"withheld\"', '\"prepared\"') WHERE key = ? AND value LIKE '%\"withheld\"%'").run(`payment-create:dacs4:deliverable:${jobId}`);
      if (changes !== 1) throw new Error('TEST the job has no withheld Deliverable CREATE');
    } finally { db.close(); }
  };
  return { withJournal, withheldScope, keptDeliverable, markKilledBeforeSend };
}

/**
 * The world. `resolvers` is `'both'` (delegated resolver and a counting session signer double), `'delegated-only'` or `'none'`.
 * `operatorContext`, when given, is the operator context provider the buyer is composed with in place of the DEM delivery route caller.
 * The seller answers a context request with the full Agreement input, its own Vet record signed as that buyer's reader requires.
 * Returns:
 * - `service`, `protocol` (the public protocol the service is built over) and `internalProtocol` (the same factory unwrapped, with no
 *   admission wrapper), each rebuilt by `restart()`, which closes the buyer's connection and opens a new one over the same store;
 * - `purchase({ agreementContext })`: seeds a prepared purchase of the next job and returns `{ id, token, call(method, args) }`, where
 *   `call` runs the public service method with the purchase's id and token;
 * - `seedProtocol(id, patch)`: writes `patch` into the stored row's protocol state through the operation store, as no public call would;
 * - `stored(id)` (the row, read without being counted), `storeCalls()` (`{ reads, writes }` of the operation store), `records(id)` (the
 *   purchase's session request records), `sent(path)` (the requests the front received on `path`) and `signatures()`;
 * - `walletSign(message)`: the buyer wallet's base64url signature, counted by `signatures()`;
 * - `gate(path, kind)`: the next request on `path` is `'lose-request'` (dropped unanswered), `'lose-answer'` (the host answers and the
 *   answer is dropped) or `'unsigned-refusal'` (an unsigned refusal in place of the host's answer);
 *   A seller command is named by the Base route it carries in place of its path, here and in the three members below;
 * - `changeNext(route, change)`: the host's next answer on `route` reaches the buyer as `await change(answer)`;
 * - `holdNext(route)`: the next request on `route` waits at the front; returns `{ reached, release() }`;
 * - `relayed(route)` (each `{ host, answer }` the front relayed) and `deadlines(route)` (the deadline of each send the connector made);
 * - `failWrites(match)`: until `failWrites(null)`, a store transition whose `{ state, event, data }` matches throws, as a process
 *   stopped at that write; `events(id)` lists the purchase's stored events;
 * - `holdAuthority(answered = 0)`: the next `answered` authority reads of the binding answer, and every later one never does;
 * - `beforeConnect(hook)`: `hook()` runs once inside the connector's address lookup, after the request is reserved and before it is sent;
 * - `setEndpoint(resolve)`: `delegatedCommandsFor` answers `resolve(operation)` from now on;
 * - `setLocal(local)`, `setBuyerAccessClosed(on)`, `setStopped(on)`, `advanceBoth(ms)` (both clocks), `setSellerBehind(ms)` (with the option
 *   `ownClocks`: the seller's clock alone, that far behind the buyer's and the chain's; 0 sets it right again), `now()`, `endpointProofCalls()`, `host`
 *   (the paid delegated host world), `admission` and `post(path, body)` (a raw POST of the canonical body to the host);
 * - `commandSends(route)`: the `{ route, requestId }` of each seller command the front received, in order, on `route` or on every route;
 * - `connector`: the buyer's pinned connector, through the front;
 * - `secondService()`: `{ service, protocolRechecks() }`, the purchase service of a second connection to the same store and the
 *   number of its protocol's rechecks;
 * - `requestRecords(id)`: the real request records of purchase `id` over its stored row, which test calls may fill;
 * - `whenWritten(match)`: a promise of the first store write after the call, a transition `{ kind: 'transition', state, event, data }`
 *   or a record `{ kind: 'record', event, data }`, that `match` takes; it resolves after the write succeeded;
 * - `writeStore(sql, ...args)`: one raw SQL write on the buyer's store, as no public call would make it, and `db`, its open connection.
 * The front forwards a request's explicit resume scope pointer to the host, and no other request header but `content-type`.
 * `makeService(options, factory)` builds each protocol service with its normal options, allowing tests to retain the composition.
 * `paid: true` makes each purchase a paid native purchase on the paid host's node: its Agreement CREATE is the buyer's real signed
 * CREATE, written once the seller took the Agreement in from the stored proposal's two contributions, and the commitment, approval and
 * payment run against the real host. A paid world also returns `native` (the host's native world), `handOff(p)` (the buyer's approval,
 * which leaves the row in `payment_handoff`), `buyerPays(p)` (the wallet's transfer on the node; its hash), `coordinates(id)`,
 * `anchorCalls` and `deliveryCalls` (the refused calls of the commitment capability's anchor and of the delivery capability, which
 * the buyer never needs because it reads both from the chain), `chainSource` (the buyer's Agreement source, which reads the node),
 * `stallNode(on)` (while on, each node read of the buyer's sources waits unanswered until its signal aborts; `chainReadTimeoutMs`,
 * when given, is that source's own read deadline), `holdAgreementWrite()` (the next Agreement write of the buyer's wallet waits after
 * the seller took the buyer and the Agreement in and before the node write; returns `{ reached, release(error?) }`: `reached` resolves with the anchor's
 * input, whose `artifact` is the Agreement the purchase anchors, `release()` lets it run and `release(error)` makes it reject with
 * `error`; a second arm before the first is reached throws) and `editBindingAfterAnchor(id, patch)`, which arms one edit of
 * purchase `id`'s protocol state: after its next anchored Agreement save, at the commitment step's read of the wallet journal; it
 * counts in `bindingEditFired`, with `bindingEditAt` the number of seller commands sent when it fired, and `sellerCommandRows()`, the
 * host's delegated command rows, read only.
 * `sendControl` (paid worlds only: `true` or `{ capabilities(built) }`) signs and sends the host's Deliverable through a send wallet
 * whose send approvals the test decides: `approval` is a manual `recordingApproval` (push `'refuse'` on `approval.script` to refuse the
 * next send, or a pending function to hold it; an empty script gives it), `withheldScope(jobId)` is the wallet journal's resume scope
 * of the job's withheld Deliverable CREATE, or null, `keptDeliverable(jobId)` is the exact signed CREATE that journal keeps, or null
 * (the host's artifact anchor keeps none, so its answers carry it only through `host.lookupWith`), and `markKilledBeforeSend(jobId)` turns it into one of a seller killed before the send. `capabilities(built)` changes the host's capabilities after the send wallet's.
 * `fixtureReceipts` (default `paid`) marks both protocols' buyer chain readers with the fixture receipt read profile, again at each
 * `restart()`: the host writes its Deliverable through the seller's fixture adapter, whose receipts carry fixture labels where the
 * buyer's own read carries live ones. `fixtureReceipts: false` is the production composition, which rejects those receipts.
 * `paidHost` is spread into the paid host world's options (`{ commitOnSignature: true }` composes its host with commitment on
 * signature). `configure(dacsProtocol)` is called once with the composed `dacsProtocol`, and its result is the one both protocols get
 * at every open, restarts included. `sessionLifetimeMs` (default `SESSION_LIFETIME_MS`) is how long after the buyer's clock the
 * expiry policy puts each begin scope's expiry. `connectionWaitFactor` lets the real connection wait that many times the client's
 * deadline, at most five minutes, for tests about something else than that deadline: the real seller needs about 1.5 s of work for a
 * proposal, which took 11 to 46 s on a busy machine. `deadlines(route)` holds the client's own values either way.
 * `twoSided: true` makes each purchase a real two-sided order: the buyer's own list names the seller, and the terms and
 * the seller's saved admission come from the buyer's check (`two-sided-buyer.mjs`). The test selects the private profile first.
 * `checked: policy` (paid worlds) starts a two-sided order after its check, which this ordinary seller host cannot answer: once the seller
 * committed, `savedAsChecked(p)` saves the mark, the requirement and the seller's admission, and the service then pays by the two-sided rule.
 * The product approves no policy record, so the test takes `policy` from `approved-policy.mjs` and approves it for its own process.
 */
export async function delegatedBuyerWorld(t, { resolvers = 'delegated-only', operatorContext, paid = false, fixtureReceipts = paid, sendControl, chainReadTimeoutMs, paidHost = {},
  configure = (composed) => composed, makeService = (options, factory) => factory(options), sessionLifetimeMs = SESSION_LIFETIME_MS, ownClocks = false, connectionWaitFactor = 1, twoSided = false, checked: afterCheck = false, savedBuyer, createBuyer = !savedBuyer, agreementStore, chainIdentity: requestedChainIdentity } = {}) {
  if (sendControl && !paid) throw new TypeError('TEST the send control needs the paid world');
  setPurchaseAdmission('testnet-tp1');
  t.after(() => setPurchaseAdmission('held'));
  // While `answeredReads` is set, that many more authority reads answer and every later one waits unanswered.
  const readAuthority = authorityReader();
  let answeredReads = null;
  const connection = agreementStore?.connection ?? TEST_CONNECTION;
  const binding = await bindTp1Profile({ record: TP1_APPROVED_IDENTITY_RECORD, local: { ...connection },
    readAuthority: (scope) => (answeredReads !== null && answeredReads-- <= 0 ? new Promise(() => {}) : readAuthority(scope)) });
  // The seller's fixture adapter names its own chain. An ordinary paid world without the fixture profile keeps that name, so the production
  // reader still rejects the fixture's Deliverable; every other world runs on the chain of its bound profile.
  const chainIdentity = requestedChainIdentity ?? (paid && !fixtureReceipts && !twoSided && !afterCheck ? DEMOS_SR2_FIXTURE_CHAIN_IDENTITY : binding.profile.chainIdentity);
  // The DEM delivery reader takes Vet records the seller signs; the operator reader takes the seller's own record only from another signer.
  // A paid buyer's sources come first, so the host's CREATEs bind the source the buyer verifies them with.
  let native = null;
  // How far the seller's clock is behind the buyer's and the chain's; with `ownClocks` the blocks carry the chain's time, not the seller's.
  let sellerBehind = 0;
  const now = () => native.clock() + sellerBehind;
  const paidSide = paid ? paidBuyer(t, { nativeOf: () => native, now, stored: (id) => stored(id), seed: (id, patch) => seedProtocol(id, patch), sends: () => commandSends().length, chainReadTimeoutMs, agreementStore, chainIdentity }) : null;
  // The send control: the host's Deliverable goes through the send wallet, whose send approvals the test decides through `approval`.
  const approval = sendControl ? recordingApproval({ manual: true }) : null;
  const wallet = sendControl ? sendWallet(t, { get native() { return native; } }, approval, paidSide.sourceBinding) : null;
  const transform = sendControl?.capabilities ?? ((built) => built);
  const host = await paidDelegatedHostWorld(t, { vettedContext: operatorContext ? 'independent' : 'seller', ...(ownClocks ? { stampedAt: (_kind, at) => at + sellerBehind } : {}), ...paidHost, sourceBinding: paidSide?.sourceBinding ?? null,
    ...(wallet ? { capabilities: (built) => transform(wallet.withJournal(built)) } : {}) });
  native = host.native;
  // A two-sided payment is handed out only when the node names the active settlement rule, as the real 1.0.0-rc.35 does.
  if (twoSided || afterCheck) native.node.script.networkInfo ??= rc35NetworkInfo({ currentHeight: native.node.blockHeight() });
  const openedAt = native.clock();
  // A ticking host counts real time from `Date.now`, so that world keeps the real clock.
  if (!paidHost.ticking) t.mock.method(Date, 'now', () => openedAt);
  const { listing, buyerKey } = native;
  const endpoint = listing.seller.publicEndpoint, sellerHost = new URL(endpoint).hostname, seller = listing.seller.identity.presentedBy;
  const support = purchaseSupport(listing), listingPinOf = listingPin(listing);
  // The Listing verifier the purchase factory reads before a new purchase's first signature is the world's chain Listing.
  const listingVerifier = { verify: async () => ({ transactable: true, checks: [], listing }) };
  // Start reads the seller's signed discovery document at the Listing's endpoint; this world's host serves it.
  answerDiscovery(t, { binding, local: { ...connection }, signer: { claim: seller, sign: native.sellerKey.signBytes }, listingPin: listingPinOf, publicEndpoint: endpoint, now: () => native.clock() });
  let local = { ...connection }, closed = false, stopped = false, signed = 0, approvals = 0, proofCalls = 0, jobs = FIRST_JOB;
  const admission = { binding, currentLocal: () => ({ ...local }) };

  // The front: each request goes to the running host as the seller's own listener receives it, unless a gate takes it.
  const forward = fetchAsHost({ authority: new URL(endpoint).host }), gates = new Map(), changes = new Map(), holds = new Map(), relayed = [];
  // The host receives `content-type` and, when the buyer sent them, its explicit resume scope pointer and its lookup header byte for byte;
  // no other header.
  const hostAnswer = async (record) => {
    const passed = [EXPLICIT_RESUME_SCOPE_HEADER, REPLAY_ONLY_HEADER].filter((name) => record.headers[name] !== undefined);
    const headers = { 'content-type': 'application/json', ...Object.fromEntries(passed.map((name) => [name, record.headers[name]])) };
    const reply = await forward(`${native.host().url}${record.path}`, { method: 'POST', headers, body: record.body });
    return { status: reply.status, headers: Object.fromEntries(ANSWER_HEADERS.filter((name) => reply.headers.has(name)).map((name) => [name, reply.headers.get(name)])),
      body: Buffer.from(await reply.arrayBuffer()) };
  };
  // Takes the one-use entry `map` keeps for `key`.
  const takeFrom = (map, key) => { const value = map.get(key); map.delete(key); return value; };
  const relay = async (res, record) => {
    const gate = takeFrom(gates, routeOf(record)), change = takeFrom(changes, routeOf(record));
    await takeFrom(holds, routeOf(record))?.();
    if (gate === 'lose-request') return res.socket.destroy();
    if (gate === 'unsigned-refusal') {
      return res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'seller_session_presentation_invalid', message: 'TEST the presentation names another nonce' }));
    }
    const host = await hostAnswer(record), answer = change ? await change(host) : host;
    relayed.push({ route: routeOf(record), host, answer });
    if (gate === 'lose-answer') return res.socket.destroy();
    res.writeHead(answer.status, answer.headers).end(answer.body);
  };
  const tls = await startHttpsSeller(t, (_req, res, record) => { relay(res, record).catch(() => res.destroy()); }, { host: sellerHost });
  const port = Number(new URL(tls.origin).port);
  let connectHook = null;
  const pinned = createSellerHttpsConnector({
    resolveHost: async (...args) => { const hook = connectHook; connectHook = null; await hook?.(); return tls.resolveHost(...args); },
    request: (options, callback) => tls.request({ ...options, port, servername: sellerHost }, callback) });
  const deadlines = [];
  const control = { calls: [], change: null, entered: 0, passed: 0 };
  const connector = { send(options) {
    const route = routeOf(options);
    deadlines.push({ route, deadlineMs: options.deadlineMs });
    return pinned.send({ ...options, deadlineMs: Math.min(options.deadlineMs * connectionWaitFactor, 300_000), beforeTransmit() {
      control.entered++;
      control.beforeTransmit?.(route);
      options.beforeTransmit();
      control.passed++;
    } });
  } };

  // The transport: the delegated resolver names the Listing's endpoint.
  let resolveEndpoint = () => ({ endpoint, approval: current.reader });
  const delegatedCommandsFor = (operation) => resolveEndpoint(operation);
  const optional = { 'delegated-only': { delegatedCommandsFor }, none: {} }[resolvers];
  if (!optional) throw new TypeError('TEST unknown resolvers');
  const transport = createSourceDemoSellerTransport({ authority: 'TEST-delegated-buyer', ...optional, sessionPolicyFor: () => ({ expiresAt: now() + sessionLifetimeMs }),
    endpointProofFor: () => { proofCalls++; throw new OperationError('endpoint_proof_unavailable', 'TEST a delegated purchase never reads the endpoint proof'); }, effectBoundary: requestBoundary(t, admission).boundary });
  const source = passiveNativeWorld();
  // The buyer wallet's Agreement CREATE: a stand-in that reads each CREATE back at once under a made-up finalized receipt and verifies
  // only a receipt it made. Nothing reaches the node, so the seller never reads the buyer's Agreement from it.
  const anchored = new Map();
  const anchorVisible = async ({ logicalAddress, artifact, writer, receiptContentHash }) => {
    const at = now(), receipt = { receiptVersion: '1', substrate: 'demos', finalityProfile: 'demos-bft-final', logicalAddress, nativeAddress: 'TEST-agreement', contentHash: receiptContentHash,
      transactionRef: { kind: 'demos', value: 'TEST agreement write' }, writer, nonce: '1', state: 'finalized', observationDisposition: 'established', observedAt: at,
      blockRef: { id: 'TEST-block', height: '1', timestamp: at }, evidence: { kind: 'demos', value: 'TEST agreement finality' } };
    if (!anchored.has(logicalAddress)) anchored.set(logicalAddress, receipt);
    return { status: 'native-read-visible', artifact, receipt: anchored.get(logicalAddress) };
  };
  // It pays no fee, so it keeps every fee limit.
  const agreementWallet = registerCreatePath({ keepsFeeLimit: () => true, anchor: anchorVisible, resume: anchorVisible,
    verifyReceipt: async ({ receipt, logicalAddress }) => (JSON.stringify(anchored.get(logicalAddress)) === JSON.stringify(receipt) ? 'valid' : 'invalid') },
  { anchor: async (wanted, claim, feeCeilingOs) => { claim(claimedCreate(wanted, source.source.pins, { planId: `TEST-plan-${wanted.jobId}`, nonce: 1, nativeAddress: 'TEST-agreement', feeCeilingOs })); return anchorVisible(wanted); },
    observe: (_planId, wanted) => anchorVisible(wanted) });
  const chain = paidSide?.chain ?? { network: 'testnet', pinnedIdentity: binding.profile.chainIdentity, networkIdentity: async () => ({ identity: binding.profile.chainIdentity, mode: 'public-chain-read' }),
    getAddressBalance: async () => 10n ** 20n, getTransactionFees: async () => 1n, getAddressNonce: async () => 0 };
  const buyerAccess = { assertWallet() { if (closed) throw new OperationError('buyer_access_closed', 'TEST buyer access is closed'); } };
  const context = operatorContext ? { agreementContext: operatorContext } : { demDeliveryContext: createDemDeliveryContextRouteCaller({ authority: 'TEST-delegated-buyer-context' }) };
  const dacsProtocol = configure({ ...(paidSide?.dacsProtocol ?? { walletAgreement: { sourceCapability: source.source, network: 'testnet', rpcUrl: source.source.pins.endpoint, journal: source.journal,
    bridgeFor: () => agreementWallet } }), sellerTransport: transport, ...context });
  const isStopped = () => stopped;
  const check = twoSided || afterCheck ? (await import('./two-sided-buyer.mjs')).twoSidedBuyer({ accountId: ACCOUNT_ID, seller, now,
    profile: afterCheck ? (await import('./two-sided-order.mjs')).twoSidedProfile(binding.profile) : binding.profile }) : null;
  const checkParts = ({ db, store, ops }) => ({ db, store, ops, chain,
    journal: dacsProtocol.walletAgreement.journal,
    claimsKey: (address) => transferClaimsKey(dacsProtocol.walletAgreement.sourceCapability.pins, address) });

  // The store: one file, opened again by each restart; the operation store's reads and writes are counted.
  const dir = mkdtempSync(join(tmpdir(), 'TEST-delegated-buyer-')), file = savedBuyer ?? join(dir, 'state.sqlite'), connections = [], calls = { reads: 0, writes: 0 };
  let writeFault = null;
  // The waits of `whenWritten`, each resolved by the first later transition or record its `match` takes.
  const writeWaits = new Set();
  const written = (write) => { for (const wait of writeWaits) if (wait.match(write)) { writeWaits.delete(wait); wait.resolve(write); } };
  const counted = (ops) => ({ ...ops, get: (...args) => { calls.reads++; return ops.get(...args); }, getByHandoff: (...args) => { calls.reads++; return ops.getByHandoff(...args); },
    ...Object.fromEntries(['transition', 'record', 'appendEvent'].map((name) => [name, (...args) => {
      if (name === 'transition' && writeFault?.(args[3])) throw new Error('TEST the process stops at this store write');
      calls.writes++;
      const result = ops[name](...args);
      if (name === 'transition') paidSide?.transitioned(args[0], args[3]);
      if (name === 'transition') written({ kind: name, ...args[3] });
      if (name === 'record') written({ kind: name, event: args[1], data: args[2] });
      return result;
    }])) });
  // `serviceProtocol(protocol)` is the protocol the purchase service is built over.
  const checkedHost = afterCheck ? (await import('./checked-delegated-order.mjs')).checkedDelegatedOrders({ accountId: ACCOUNT_ID, identity: chainIdentity, chain, nodeOf: () => native.node, source: paidSide.source, journal: dacsProtocol.walletAgreement.journal, now }) : null;
  const open = (serviceProtocol = (built) => built) => {
    const db = openDatabase(file, { twoSided: twoSided || afterCheck }), store = createSqlitePurchaseStore(), raw = twoSided ? check.orders({ db, store, handoffSecret: HANDOFF_SECRET, handoffTtlMs: HANDOFF_TTL_MS }) : createOperationStore({ db, handoffSecret: HANDOFF_SECRET, now }), ops = counted(raw);
    connections.push(db);
    const coordinates = createCoordinateStore({ db, now });
    const checked = check?.join(checkParts({ db, store, ops }));
    if (afterCheck) keepPolicyRecord(checked.twoSidedVet, afterCheck);
    const options = { db, ops, coordinates, store, admission, stopped: isStopped, chain, feeCeilingOs: PAID_WRITE_FEE_CEILING_OS, now, buyerAccess, dacsProtocol: checked ? { ...dacsProtocol, twoSidedVet: checked.twoSidedVet } : dacsProtocol,
      listingVerifier, service: { kind: 'fixed-text' }, ...(paid ? PAID_RECEIPT_LIMITS : {}) };
    const { protocol, internalProtocol } = withSeller(connector, () => ({ protocol: makeService(options, createProtocolPurchases), internalProtocol: makeService(options, createInternalProtocolPurchases) }));
    if (fixtureReceipts) for (const built of [protocol, internalProtocol]) useFixtureReceiptReadProfile(built.chainReadback);
    // A paid purchase is approved through real challenges over the purchase's own Listing terms.
    const approval = paid ? { verifier: { verify: async () => ({ transactable: true, payee: support.payee, price: { ...support.price }, contentHash: listingPin(listing).contentHash, checks: [],
      evidence: { chainMode: 'public-chain-read' } }) }, challenges: createPurchaseChallenges({ db, store, origin: PUBLIC_ORIGIN, purpose: APPROVE_PURPOSE, ttlMs: APPROVAL_TTL_MS, now }) }
      : { verifier: { verify: async () => { throw new Error('TEST no Listing is verified'); } }, challenges: { issue: () => { throw new Error('TEST no approval challenge'); } } };
    const timed = checkedHost?.({ db, store, protocol });
    const service = createPurchaseService({ paymentInclusionMarginMs: 180_000, db, ops, coordinates, store, accounts: { listWallets: () => [{ address: buyerKey.address }] }, chain, protocol: serviceProtocol(timed?.protocol ?? protocol), admission, ...approval,
      config: { demAmountEncoding: 'os-string', publicOrigin: PUBLIC_ORIGIN, purchaseLimits: PURCHASE_LIMITS }, now, purposes: { APPROVE_PURCHASE: APPROVE_PURPOSE }, stopped: isStopped,
      feeCeilingOs: PAID_WRITE_FEE_CEILING_OS, ...(checked || timed ? { purchaseChecks: (timed ?? checked).purchaseChecks, networkName: 'testnet' } : {}) });
    return { db, raw, store, service, timed, protocol, internalProtocol, coordinates, reader: fixtureApproval({ db, binding, control }) };
  };
  let current = open();
  t.after(() => {
    for (const db of connections) try { db.close(); } catch { /* already closed by a restart */ }
    rmSync(dir, { recursive: true, force: true });
  });
  if (createBuyer) current.db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run(ACCOUNT_ID, 'TEST', ACCOUNT_ID, new Date(now()).toISOString());

  const checkedOrder = twoSided ? await check.prepare(checkParts({ db: current.db, store: current.store, ops: current.raw }), listing) : null;
  const purchase = ({ agreementContext } = {}) => {
    const jobId = jobOf(jobs++), order = checkedOrder?.(jobId);
    const transportBinding = (paidSide?.source ?? source.source).transportBinding;
    const later = (ms) => new Date(Math.max(Date.now(), now()) + ms).toISOString();
    const approvalExpiresAt = later(PURCHASE_WINDOW_MS);
    const terms = { approvalExpiresAt, buyer: { ...(order && { accountId: ACCOUNT_ID }), wallet: buyerKey.address }, seller: { claim: seller, payee: support.payee }, listing: listingPin(listing), price: { ...support.price },
      rail: 'demos-native:DEM', domain: { ...DOMAIN, chainIdentity: paid ? chain.pinnedIdentity : binding.profile.chainIdentity }, network: DOMAIN.network,
      protocol: { jobId, profile: OFFLINE_AGREEMENT_PROFILE, sellerAgent: endpoint, wireProfile: binding.profile, sellerTransport: transport.declaration, transportBinding,
        ...(agreementContext ? { agreementContext } : {}), ...(paid ? PAID_TERMS : {}), ...order?.terms } };
    if (paid && [terms.network, terms.domain.network, transportBinding.network].some((network) => network !== chain.network)) throw new Error('TEST the paid terms name another network');
    if (paid && [terms.domain.chainIdentity, transportBinding.chainIdentity].some((identity) => identity !== chain.pinnedIdentity)) throw new Error('TEST the paid terms name another chain');
    // The service also reads purchase and handoff expiry against the wall clock, which the host world's fixed clock does not follow.
    const { operation } = current.raw.createIdempotent({ accountId: ACCOUNT_ID, kind: 'purchase', idempotencyKey: `TEST-${jobId}`, request: {}, status: 'agreement_pending', jobId, terms,
      termsHash: contentHash(terms), state: { protocol: { stage: 'identity', ...(order && { paymentRequest: NO_PAYMENT_REQUEST }), listing, attempts: [], ...order?.state } }, expiresAt: approvalExpiresAt });
    current.db.prepare('UPDATE operations SET handoff_expires_at = ? WHERE id = ?').run(later(HANDOFF_TTL_MS), operation.id);
    const token = current.raw.handoffTokenFor(operation.id);
    function call(method, args = {}) {
      const request = { operationId: operation.id, token, ...args };
      if (method === 'acknowledgePaidOrders') {
        const orders = ordersForReview({ db: current.db, ops: current.raw, accountId: ACCOUNT_ID }, operation.id);
        return current.service.acknowledgePaidOrders(request, orders);
      }
      return current.service[method](request);
    }
    return { id: operation.id, jobId, token, call };
  };
  const stored = (id) => current.raw.get(ACCOUNT_ID, id);
  const seedProtocol = (id, patch) => {
    const row = stored(id);
    current.raw.transition(id, row.status, row.status, { state: { protocol: { ...row.state.protocol, ...patch } }, event: 'TEST-seeded', data: {} });
  };
  const commandSends = (route) => tls.seen.requests.filter((request) => request.path === COMMANDS_PATH).map((request) => JSON.parse(request.body.toString('utf8')))
    .map((body) => ({ route: body.body.route, requestId: body.requestId })).filter((sent) => route === undefined || sent.route === route);
  // The buyer approves purchase `p` with its wallet's signature over a real challenge; the row must then wait for the wallet's payment.
  const handOff = async (p) => {
    const request = { operationId: p.id, token: p.token };
    const challenge = await current.service.issueApprovalChallenge({ ...request, address: buyerKey.address });
    approvals++;
    const handoff = await current.service.approve({ ...request, challengeId: challenge.challengeId, signature: buyerKey.signWallet(challenge.message) });
    if (!handoff.payload) throw new Error(`TEST the approval was refused: ${handoff.refused ?? handoff.operation?.status}`);
    if (stored(p.id).status !== 'payment_handoff') throw new Error(`TEST the approval left the purchase ${stored(p.id).status}`);
    await paidSide.captureBinding();
    return handoff;
  };
  return {
    get service() { return current.service; },
    get protocol() { return current.protocol; },
    get internalProtocol() { return current.internalProtocol; },
    control, get reader() { return current.reader; }, get db() { return current.db; },
    purchase, stored, host, now, address: buyerKey.address, seedProtocol, commandSends,
    // How often the armed binding edit fired, and the number of seller commands sent when it last fired (paid worlds only).
    get bindingEditFired() { return paidSide?.edits.fired; },
    get bindingEditAt() { return paidSide?.edits.at; },
    ...(twoSided ? { native } : {}),
    ...(paid ? { native, handOff, anchorCalls: paidSide.anchorCalls, deliveryCalls: paidSide.deliveryCalls, editBindingAfterAnchor: paidSide.editBindingAfterAnchor,
      coordinates: (id) => current.coordinates.get(id), captureBinding: paidSide.captureBinding, savedAsChecked: (p) => current.timed.save(stored(p.id)),
      // The buyer's wallet makes the handoff's transfer on the node and returns its hash, which the purchase learns only when it is reported.
      buyerPays: (p) => {
        const { from, target, amountOs, payload } = current.coordinates.get(p.id);
        if (!afterCheck) return native.node.pay({ from, to: target, amountOs });
        // The wallet signs the saved payment and keeps its record before the node has it.
        const nonce = native.node.accountNonce(from) + 1;
        const transfer = signedTransaction(nativePaymentContent({ from, to: target, amount: amountOs, nonce, timestamp: payload.content.timestamp }), buyerKey.signWallet);
        paidSide.recordPayment(transfer);
        native.node.apply(transfer);
        return transfer.hash;
      },
      sellerCommandRows: () => commandRows({ path: transportPath(native.dataDirectory) }), chainSource: paidSide.source, stallNode: paidSide.stallNode,
      holdAgreementWrite: paidSide.holdAgreementWrite } : {}),
    whenWritten: (match) => new Promise((resolve) => { writeWaits.add({ match, resolve }); }),
    // One raw SQL write on the buyer's store, as no public call would make it.
    writeStore: (sql, ...args) => current.db.prepare(sql).run(...args),
    // A purchase service over a second connection to the same store, counting its protocol's rechecks.
    secondService: () => {
      let rechecks = 0;
      const counting = (built) => bindHostStop({ ...built, recheck: (...args) => { rechecks++; return built.recheck(...args); } }, isStopped);
      return { service: open(counting).service, protocolRechecks: () => rechecks };
    },
    // The real request records of purchase `id`, over its stored row on the current connection.
    requestRecords: (id) => createSellerRequestRecords({ db: current.db, ops: current.raw, transaction: createSqlitePurchaseStore().transaction, holder: { get: () => stored(id), set() {} }, now }),
    ...(sendControl ? { approval, withheldScope: wallet.withheldScope, keptDeliverable: wallet.keptDeliverable, markKilledBeforeSend: wallet.markKilledBeforeSend } : {}),
    connector,
    records: (id) => Object.entries(stored(id).state.protocol.sellerRequests ?? {}).filter(([key]) => key.startsWith('session:')),
    storeCalls: () => ({ ...calls }),
    sent: (path) => tls.seen.requests.filter((request) => request.path === path),
    signatures: () => signed, approvalSignatures: () => approvals,
    endpointProofCalls: () => proofCalls,
    walletSign: (message) => { signed++; return buyerKey.signBytes(Buffer.from(message, 'utf8')).toString('base64url'); },
    gate: (path, kind) => gates.set(path, kind),
    changeNext: (route, change) => changes.set(route, change),
    holdNext: (route) => {
      let arrived, release;
      const reached = new Promise((resolve) => { arrived = resolve; }), released = new Promise((resolve) => { release = resolve; });
      holds.set(route, () => { arrived(); return released; });
      return { reached, release };
    },
    failWrites: (match) => { writeFault = match; },
    holdAuthority: (answered = 0) => { answeredReads = answered; },
    events: (id) => current.raw.history(id),
    relayed: (route) => relayed.filter((entry) => entry.route === route),
    deadlines: (route) => deadlines.filter((entry) => entry.route === route).map((entry) => entry.deadlineMs),
    admission,
    beforeConnect: (hook) => { connectHook = hook; },
    setEndpoint: (resolve) => { resolveEndpoint = resolve; },
    setLocal: (next) => { local = { ...next }; },
    setBuyerAccessClosed: (on) => { closed = on; },
    setStopped: (on) => { stopped = on; },
    advanceBoth: (ms) => host.advance(ms),
    setSellerBehind: (ms) => {
      if (!ownClocks) throw new TypeError('TEST the seller has a clock of its own only with ownClocks');
      native.setClock(now() - ms);
      sellerBehind = ms;
    },
    restart: () => { current.db.close(); current = open(); },
    // A second host must pass the same active startup check. Its refusal leaves the first host running.
    openAnother: () => { const start = connections.length; try { return open(); } catch (error) { connections.splice(start).forEach(db => db.close()); throw error; } },
    readAfterReopen(id) {
      const db = new DatabaseSync(file, { readOnly: true });
      try { return createOperationStore({ db, handoffSecret: HANDOFF_SECRET, now }).get(ACCOUNT_ID, id); }
      finally { db.close(); }
    },
    post: (path, body) => fetchAsHost({ authority: new URL(endpoint).host })(`${native.host().url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body }),
  };
}

/**
 * Runs a DEM delivery context purchase of `w` through the public service to its saved Agreement plan: the begin and delegation
 * exchanges, the identity acceptance, the context acceptance and the plan step. Returns `{ p, signature }`, where `signature` is
 * the wallet presentation signature the plan takes; the purchase then waits for the Agreement signature.
 */
export async function plannedPurchase(w) {
  const p = w.purchase({ agreementContext: DEM_DELIVERY_CONTEXT_SOURCE });
  const begin = await p.call('agreementBeginRequest', { address: w.address });
  await p.call('agreementBeginAccept', { buyerProofSignature: w.walletSign(begin.message) });
  const identity = await p.call('agreementIdentity', { address: w.address });
  const delegation = await p.call('agreementDelegation', { delegationSignature: w.walletSign(identity.delegation.message) });
  const signature = w.walletSign(delegation.message);
  await p.call('agreementIdentityAccept', { presentationSignature: signature });
  await p.call('agreementContextAccept');
  await p.call('agreementPlan', { signature });
  return { p, signature };
}
