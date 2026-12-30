// The shipped standalone host on its native path, from payment evidence to
// delivery: startSellerHost with the package's wallet journal over scripted
// wallet primitives and every other operator capability scripted, and the
// package's own native payment evidence consumer reading a scripted in-memory
// Demos node (marked as the fixture node it requires). The host and the agent
// take the evidence anchor and its reconciliation only from one wallet
// journal, so every wallet fault is one of the journal's primitives. The buyer
// proposes, commits, pays and claims over the authenticated HTTP transport.
// Commitment, payment evidence and the Deliverable are signed storage CREATEs
// on that node, each read back through the package's SR-2 adapter.
import test from 'node:test';
import { Readable } from 'node:stream';
import assert from 'node:assert/strict';
import { causeOf } from './helpers/refusal-body.mjs';
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync,readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import DatabaseSync from 'better-sqlite3';
import {testWallet,NOW,RECEIPT_FEE_CEILINGS}from './helpers/protocol-fixture.mjs';
import { HOST_CONTEXT_CALLBACKS, presentContextAnswer } from './helpers/host-context-callbacks.mjs';
import { agentSigning, integrityRoleOf, readOnlyRoleOf } from './helpers/agent-signing.mjs';
import { hostBuyer } from './helpers/host-context-client.mjs';
import * as core from '@kynesyslabs/dacs';
import {sellerApi as seller}from './helpers/seller-internal-api.mjs';
import { createDemDeliveryContext } from '../src/dacs/dem-delivery-context-consumer.mjs';
import { KIT_TP1_VET_MODE } from '../src/host.mjs';
import { createNativeDemDeliveryCapability, deadRefusedCreate, isDeadRefusedCreate, provenUnsignedAbsence } from '../src/dacs/native-dem-delivery-consumer.mjs';
import { createNativePaymentEvidenceConsumer, NATIVE_PAYMENT_EVIDENCE } from '../src/dacs/native-payment-evidence-consumer.mjs';
import { createDemosSr2Adapter, createInMemoryDemosSr2Journal, DEMOS_SR2_FIXTURE_CHAIN_IDENTITY } from '../src/dacs/demos-sr2-adapter.mjs';
import { buildStorageProgramCreatePayload, deriveStorageAddress } from '../src/dacs/wallet-transactions.mjs';
import { railSteward } from './helpers/rail-authority-fixture.mjs';
import { DACS_SELLER_HTTP_DOMAINS, DACS_SELLER_HTTP_HEADER, DACS_SELLER_HTTP_PATHS, inspectWireOperation } from '@kynesyslabs/dacs/wire';
import { wireRouteFixture } from './helpers/wire-continuation-fixture.mjs';
import { createSessionAdmissionFixture } from './helpers/session-admission-fixture.mjs';
import { createOldDomainRequestSigner } from './helpers/old-domain-request.mjs';
import { wireAuthentication, wireBuyer } from './helpers/wire-buyer.mjs';
import { signedBuyerClient } from './helpers/signed-buyer-driver.mjs';
import { fetchAsHost, proxyListener } from './helpers/listener-host.mjs';
import {finalizedCommitmentReader} from './helpers/finalized-commitment-reader.mjs';
import { INACTIVE_FORK_NETWORK_INFO, readInactiveForkNetworkInfo } from './helpers/network-info.mjs';
import { privateModule, privateModuleUrl } from './helpers/private-module.mjs';
import { createNativeRetrySeam } from './helpers/native-retry-seam.mjs';
import { hostAuthority } from './helpers/kit-wallet-session.mjs';
import { FIXTURE_PROFILE } from './helpers/wire-authority-fixture.mjs';
import { SELLER_REQUIREMENT } from '../src/devnet-demo/agreement-context.mjs';
import { createNodeChainReaders } from '../src/devnet-demo/node-chain-readers.mjs';
import { sdkRegeneratesSignedCreate } from './helpers/payment-evidence-wallet-sdk.mjs';
import { hostJobCapacityTests } from './helpers/host-job-capacity-cases.mjs';
import { contestSettlement, refusedForAnotherOrder } from './helpers/settlement-contest.mjs';

// A paid order that has healed reaches delivery: the seller prepares and sends
// its Deliverable exactly once, and every native refresh reads it back.
const assertDeliveryStage=(answer,w)=>{
  assert.equal(answer.delivery?.status,'delivery-ready',JSON.stringify(answer.delivery));
  assert.deepEqual(w.effects.deliverySubmit,[answer.delivery.logicalAddress],'the Deliverable is submitted once');
};
let jobSequence=0;
const NATIVE_FLOW_TIMEOUT_MS=60_000;
const NATIVE_RECOVERY_TIMEOUT_MS=120_000;
const RPC = 'http://127.0.0.1:9/';
const clone = (value) => structuredClone(value);
const demToOs = (amount) => { const [whole, fraction = ''] = amount.split('.'); return (BigInt(whole) * 10n ** 9n + BigInt(fraction.padEnd(9, '0'))).toString(); };

function key(tag){const wallet=testWallet(tag);return{...wallet,sign:wallet.signBytes,signWallet:message=>'0x'+wallet.signBytes(Buffer.from(message)).toString('hex')};}
const identityFor = (party, presentedAt, sessionSeed = 'host-native-delivery') => {
  const unsigned = seller.buildUnsignedIdentityBundle({ address: party.address, presentedAt, sessionSeed });
  return seller.attachIdentityPresentation(unsigned, party.signWallet(unsigned.message));
};

// One Demos node: confirmed blocks bound to the fixture chain identity, native
// DEM transfers, signed storage CREATEs and the name index over them.
// A scripted fixture, not node2's answers: node2 answers a genesis read
// (`getBlockByNumber {blockNumber:0}`) and a missing `getTxByHash` with 400,
// its `GET /storage-program` omits `createdByTx`/`interactionTxs`, its blocks
// carry `validation_data: {signatures}`, and its name index shows a program
// only once its block is applied. Build no live test on these shapes.
function demosNode(now = () => NOW, payer = key(12)) {
  const ID = DEMOS_SR2_FIXTURE_CHAIN_IDENTITY;
  const blocks = [{ number: 0, status: 'confirmed', hash: ID, content: { timestamp: 0, ordered_transactions: [] }, validation_data: { simulated: true, chainIdentity: ID } }];
  // `nonces`: the last nonce each writer signed; `accountNonces`: the nonce of
  // its last applied transaction (the node's account nonce).
  const txs = new Map(), programs = new Map(), nonces = new Map(), accountNonces = new Map(), creates = [];
  // The name index for a program: `indexDown` does not answer, `indexEmpty`
  // answers no rows, `beforeSearch` runs before it answers. `searches` lists them.
  // `programDown` does not answer the read of a program at its address; `programGone` (by name) answers as a chain without that
  // program does: no program at its address and no row for its name.
  // `block` changes the node's answer to a block read; `answeredHash` names the transaction whose record answers a transaction read.
  const faults = { indexDown: () => false, indexEmpty: () => false, programDown: () => false, programGone: () => false, beforeSearch: async () => {}, block: (block) => block, answeredHash: (hash) => hash }, searches = [];
  // Block time (s): 2 s after the previous block and never before the fixture
  // clock when the transaction lands. A block stamped behind it
  // would predate what the host observed before sending the transaction (the
  // proposal's admission, the delivery's validation): on a busy machine the
  // commitment block then precedes phase 0 of the SessionRecord, and the SDK
  // delivery runner refuses the record as not monotonic.
  let clock = Math.ceil(NOW / 1000);
  const include = (tx) => {
    clock = Math.max(clock + 2, Math.ceil(now() / 1000));
    const number = blocks.length;
    blocks.push({ number, status: 'confirmed', hash: core.sha256Hex(`TEST-block:${number}:${tx.hash}`), content: { timestamp: clock, ordered_transactions: [tx.hash] },
      validation_data: { simulated: true, chainIdentity: ID } });
    // As node 61b8e75 keeps an executed transaction: each execution edit the signer left blank names it.
    const executed = { ...clone(tx), status: 'confirmed', blockNumber: number };
    for (const edit of executed.content.gcr_edits ?? []) if (edit.txhash === '') edit.txhash = tx.hash;
    txs.set(tx.hash, executed);
  };
  const nodeCall = (message, data) => {
    switch (message) {
      case 'getBlockByNumber': return faults.block(clone(blocks[data.blockNumber] ?? null));
      case 'getNetworkInfo': return clone(faults.networkInfo ?? INACTIVE_FORK_NETWORK_INFO);
      case 'getTransactionStatus': { const tx = txs.get(String(data.hash).toLowerCase()); return tx ? { state: 'included', blockNumber: tx.blockNumber } : { state: 'unknown' }; }
      case 'getTxByHash': return clone(txs.get(faults.answeredHash(String(data.hash).toLowerCase())) ?? null);
      case 'searchStoragePrograms': return faults.indexEmpty(data.query) || faults.programGone(data.query) ? []
        : [...programs.values()].filter((p) => p.programName === data.query).map(({ storageAddress, programName }) => ({ storageAddress, programName }));
      default: return undefined;
    }
  };
  const answer = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'x-dacs-simulation': 'fixture' } });
  const fetchImpl = async (url, init = {}) => {
    const { pathname } = new URL(url);
    const program = /^\/storage-program\/(stor-[0-9a-f]{40})$/.exec(pathname);
    if ((init.method ?? 'GET') === 'GET' && program && faults.programDown(program[1])) return answer(503, { error: 'TEST program read unavailable' });
    if ((init.method ?? 'GET') === 'GET' && program) return programs.has(program[1]) && !faults.programGone(programs.get(program[1]).programName) ? answer(200, clone(programs.get(program[1]))) : answer(404, { success: false });
    if (init.method === 'POST' && pathname === '/') {
      const call = JSON.parse(init.body).params[0];
      if (call.message === 'searchStoragePrograms') {
        searches.push(call.data.query);
        await faults.beforeSearch(call.data.query);
        if (faults.indexDown(call.data.query)) return answer(503, { error: 'TEST name index unavailable' });
      }
      if(call.message==='getTxByHash'&&faults.transactionDown?.(call.data.hash))return answer(503,{error:'TEST transaction read unavailable'});
      const response = nodeCall(call.message, call.data ?? {});
      return answer(200, response === undefined ? { result: 400, response: 'unknown method' }
        : { result: 200, response, ...(call.message === 'getTransactionStatus' ? { require_reply: false, extra: null } : {}) });
    }
    return answer(404, { error: 'not found' });
  };
  // The buyer's native DEM transfer.
  const pay = ({ from, to, amountOs }) => {
    const nonce=(nonces.get(from)??0)+1;nonces.set(from,nonce);
    const content = { type: 'native', from, from_ed25519_address: from, to, amount: amountOs, data: ['native', { nativeOperation: 'send', args: [to, amountOs] }], nonce, timestamp: NOW };
    const hash = core.sha256Hex(JSON.stringify(content));
    const tx = { hash, content, signature: { type: 'ed25519', data: payer.signWallet(hash) } };
    include(tx);accountNonces.set(from,nonce);
    return tx.hash;
  };
  // A storage CREATE the writer's wallet signed (Demos: ed25519 over the tx hash).
  // `land: false` signs it without the node applying it (a dropped submission);
  // `rebroadcast(hash)` applies a signed CREATE the node has not applied, once,
  // and only while its nonce is above its writer's account nonce: as on node
  // 61b8e75 (validateTransaction, mempool), a transaction whose nonce a later
  // write of the same account has reached can never be included.
  const pending = new Map();
  // How many times each hash was submitted, including a submission of one the node already applied.
  const submissions = new Map();
  const rebroadcast = (hash) => {
    submissions.set(hash, (submissions.get(hash) ?? 0) + 1);
    const signed = pending.get(hash);
    if (!signed || signed.nonce <= (accountNonces.get(signed.owner) ?? 0)) return;
    pending.delete(hash);
    signed.apply();
  };
  const create = (writer, { logicalAddress, artifact, artifactKind, deliveryBinding }, { land = true } = {}) => {
    const owner = writer.address, programName = core.logicalToStorageProgramName(logicalAddress), nonce = (nonces.get(owner) ?? 0) + 1;
    nonces.set(owner, nonce);
    const storageAddress = deriveStorageAddress(owner, programName, nonce, '');
    const { content } = buildStorageProgramCreatePayload({ from: owner, storageAddress, programName, logicalAddress, signedListing: clone(artifact), nonce, timestamp: NOW });
    const metadata = { logicalAddress, contentHash: (artifactKind === 'Deliverable' ? core.sha256Hex(core.canonicalize(artifact)) : core.contentHash(artifact)), envelopeHash: core.sha256Hex(core.canonicalize(artifact)), artifactKind, ...(deliveryBinding ? { deliveryBinding: clone(deliveryBinding) } : {}) };
    content.data[1].metadata = metadata;
    content.from_ed25519_address = owner;
    // What demosdk 4.0.18 sign adds to a storage CREATE (checked against the SDK below): the node's fee, and the
    // execution edits its GCRGeneration writes before the hash exists: the storage fee burn (1 DEM per started
    // 10240 bytes of the program's JSON), the storage program, the gas burn and the nonce increment.
    content.transaction_fee = { network_fee: 2, rpc_fee: 3, additional_fee: 0, rpc_address: null };
    const op = content.data[1], storageFee = Math.max(1, Math.ceil(Buffer.byteLength(JSON.stringify(op.data)) / 10_240));
    content.gcr_edits = [{ type: 'balance', operation: 'remove', isRollback: false, account: owner, txhash: '', amount: storageFee },
      { type: 'storageProgram', target: storageAddress, isRollback: false, txhash: '', context: { operation: 'CREATE_STORAGE_PROGRAM', sender: owner, data: { variables: clone(op), metadata: clone(op.metadata) } } },
      { type: 'balance', account: owner, operation: 'remove', amount: 1, txhash: '', isRollback: false }, { type: 'nonce', operation: 'add', account: owner, amount: 1, txhash: '', isRollback: false }];
    const hash = core.sha256Hex(JSON.stringify(content)), signed = { hash, content, signature: { type: 'ed25519', data: writer.signWallet(hash) } };
    pending.set(hash, { owner, nonce, apply: () => {
      include(signed);
      accountNonces.set(owner, nonce);
      programs.set(storageAddress, { success: true, storageAddress, owner, programName, data: clone(artifact), metadata: clone(metadata), createdByTx: hash, interactionTxs: [hash] });
      creates.push({ logicalAddress, artifactKind, hash });
    } });
    if (land) rebroadcast(hash);
    return clone(signed);
  };
  // Reads and block inclusion share the host's clock, including lease lapses.
  const reader = createDemosSr2Adapter({ rpcUrl: RPC, journal: createInMemoryDemosSr2Journal(), fetchImpl, now:()=>faults.observedAt??now() });
  // A transfer's block and inclusion time (ms), as the pay-dem observer reads them.
  const inclusion = (hash) => { const { blockNumber } = txs.get(hash); return { blockNumber, includedAt: blocks[blockNumber].content.timestamp * 1000 }; };
  // The wallet's chain reads: its account nonce, and whether a transaction was
  // applied (this node keeps no mempool, so anything else is absent).
  const accountNonce = (owner) => accountNonces.get(owner) ?? 0;
  const transactionState = (hash) => (txs.has(String(hash).toLowerCase()) ? 'applied' : 'absent');
  const submissionsOf = (hash) => submissions.get(hash) ?? 0;
  // `proveOver(hash)` makes the chain prove that this signed transaction can never be executed. `readState(hash, fence)` is a wallet
  // reader's answer about it: that proof, or its state with the members `fence`.
  const over = new Set();
  const proveOver = (hash) => { assert.equal(transactionState(hash), 'absent', 'only a transaction in no block is proven over'); assert.ok(pending.delete(hash), 'the transaction was signed'); over.add(hash); };
  const readState = (hash, fence) => (over.has(hash) ? { state: 'never-executed', numberUsedBy: null, sameLogicalAddress: false } : { state: transactionState(hash), ...fence });
  // A block of somebody else's transaction.
  const otherBlock = () => include({ hash: core.sha256Hex(`TEST-other:${blocks.length}`), content: {} });
  return { fetchImpl, pay, create, otherBlock, rebroadcast, submissionsOf, reader, creates, programs, faults, searches, inclusion, accountNonce, transactionState, over, proveOver, readState, blockHeight: () => blocks.length - 1, latestBlockMs: () => blocks.at(-1).content.timestamp * 1000 };
}

// The application's Deliverable producer: a report bound to the job, its
// Agreement and its settlement; `change` replaces any of its fields.
const report = (change = {}) => ({ agreement, settlementId }) => ({ reportVersion: '1', kind: 'TEST-host-native-delivery/report', jobId: agreement.jobId,
  agreementHash: core.contentHash(agreement), settlementId, body: ['TEST report delivered by the standalone host.'], ...change });

// `schemaUrl: false`: the Listing's deliverable names no schema, so the SDK
// runs no schema verifier over the prepared Deliverable.
// The seller wallet is the package's createPaymentEvidenceWalletJournal over
// the wallet's sign, broadcast and chain-read primitives on this node; a plain
// Demos wallet signs a new CREATE whenever it is asked (the node checks only
// the nonce-derived storage address, so a second CREATE under one name lands).
// `faults.signCreate`: 'throw' before signing, or a function awaited while the
// wallet signs; `faults.broadcast`: 'drop' (the
// node never applies it), 'lost' (applied, then the answer is lost) or 'other'
// (the node applies instead a seller-signed CREATE of evidence naming another
// transfer, as another tool holding the seller's key could write);
// `faults.readAccountNonce`: 'throw'. `restartWallet()` reopens the journal.
// The host requires the journal's question (reconcilePaymentEvidence);
// `reconcile: false` leaves it out. `projectionReader: false` composes the
// evidence consumer as the README does, without a reader of its own.
// `sellerPresentation`: 'session' gives the Vet context a fresh seller
// presentation of the Listing identity, 'forged' one not signed by the seller;
// the host's orchestrator mode refuses both. `faults.sign`: 'throw-evidence' fails
// the seller signer's next SettlementEvidence signature; `faults.deliverySubmit`: 'fail' refuses
// before signing, 'land-lose-lock' lands the Deliverable and then the job's
// seller-state lock row is lost, so nothing after it is recorded; 'sign-then-lose'
// signs and keeps the CREATE, then fails before it is broadcast; 'refuse-broadcast' signs and keeps it and the node refuses it (see refusedCreates);
// 'ask-unanswered' ends the operator's ask unanswered before anything is signed, 'sign-then-ask-unanswered' after the CREATE is signed
// and kept, and 'refuse-then-ask-unanswered' after the node refused the signed CREATE.
async function world(t, { guardedDelivery = true, deliveryJournal = false, buyerRequirement = null, agentTransform = null, deliverableProducer = null, schemaUrl = true, reconcile = true, projectionReader = true, sellerPresentation = null, deliverableExtension = {}, deliverySchemaVerifier = undefined, maxJobs = 10000, deliveryEvidenceEnabled = false, compatibilityObserver = true, idempotentArtifacts = true, omitExpectedSize = false, buyerAccessOptions = { openBuyerAccess: true }, contextSessionState = () => null, hostOptions = {}, deadlineSecAfterCommit, walletClock = false } = {}) {
  // `walletClock`: the wallet's journal runs on the host's clock, as the shipped session's does.
  // Armed by the 'reservation-before-work' cut: the next payment claim is reserved and then lost before any work, as by a process that
  // died there. The 'work-before-completion' cut loses the response of the claim whose work is done, so nothing completes it.
  let lostBeforeWork = false, lostBeforeCompletion = false;
  let interruptedCalls = 0;
  const beforeWork = (work) => (...args) => {
    if (lostBeforeWork) { interruptedCalls++; throw new Error('TEST process lost before the work'); }
    return work(...args);
  };
  let hostAgent, hostWire;
  // The wire context is made for this exact agent object, so the cut wraps its two entries in place.
  const cutAgent = (agent, wire) => { hostAgent = agent; hostWire = wire; return Object.assign(agent, { submitPayment: beforeWork(agent.submitPayment), reconcileTransport: beforeWork(agent.reconcileTransport) }); };
  const agentUrl = agentTransform ? await privateModuleUrl(new URL('../src/dacs/seller-agent.mjs', import.meta.url), [], agentTransform) : null;
  const hostModule = await privateModule(new URL('../src/host.mjs', import.meta.url), ['setCutAgent'], source => {
    const cut = source.replace('const KIT_JOURNAL_LEASE_MS =', 'let cutAgent = (agent) => agent; function setCutAgent(value) { cutAgent = value; }\nconst KIT_JOURNAL_LEASE_MS =')
      .replace('createSellerHttpHandler(agent, { wire, context, ', 'createSellerHttpHandler(cutAgent(agent, wire), { wire, context, ');
    return agentUrl === null ? cut : cut.replace("from './dacs/seller-agent.mjs'", `from '${agentUrl}'`);
  });
  hostModule.setCutAgent(cutAgent);
  const startHost = hostModule.startSellerHost;
  const sellerKey = key(17), buyerKey = key(12), now = NOW, steward = railSteward(), node = demosNode(() => clock(), buyerKey);
  // The host's and the buyer client's clock: wall time, never behind the
  // node's latest block (the node stamps its blocks at least 2 s apart, so
  // they can run ahead of wall time). `advance` moves it and the counter that
  // stands in for the monotonic clock (this base has none) by the same amount.
  let advancedMs = 0, wallTime = NOW;
  const clock = () => Math.max(wallTime, node.latestBlockMs());
  const advance = (milliseconds) => { wallTime = clock() + milliseconds; advancedMs += milliseconds; };
  const admission = createSessionAdmissionFixture({ seller: sellerKey, buyer: buyerKey,now:clock });
  const draft = seller.buildListingDraft({ identityBundle: identityFor(sellerKey, now - 1000), displayName: 'Native host seller', publicEndpoint: 'https://seller.invalid',
    listingId: 'host-native-delivery', listingVersion: 1, title: 'Native host report', description: 'Payment evidence to delivery through the standalone host.',
    category: 'services.market-report', tags: ['native'], priceDem: '2.5', notBefore: now - 60000, ...(deadlineSecAfterCommit === undefined ? {} : { deadlineSecAfterCommit }) });
  if (buyerRequirement) draft.buyerRequirement = clone(buyerRequirement);
  if (!schemaUrl) delete draft.offering.deliverable.schemaUrl;
  // All binding strings have fixed canonical lengths. Declare the exact
  // output size for this test producer unless exercising the unsupported path.
  const sample = (deliverableProducer ?? report())({ agreement: { jobId: '0'.repeat(26) }, listing: draft, settlementId: `demos:${'0'.repeat(64)}` });
  if (!omitExpectedSize) draft.offering.deliverable.expectedSizeBytes = sample && typeof sample.then !== 'function'
    ? Buffer.byteLength(core.canonicalize(sample)) : 1024;
  Object.assign(draft.offering.deliverable, deliverableExtension);
  const listing = seller.attachListingSignature(draft, sellerKey.signWallet(seller.listingSigningMessage(draft))), pin = seller.listingPin(listing);
  // One buyer presentation per job, of the challenge the host issued for it
  // (CORE SN-1..SN-4: a session nonce admits one session).
  const buyerBundles = new Map();
  const buyerBundleFor = async (jobId) => {
    if (!buyerBundles.has(jobId)) {
      buyerBundles.set(jobId, await (await hostBuyer(host, listing, { jobId, buyer: buyerKey, seller: sellerKey, clock })).admit(jobId));
    }
    return buyerBundles.get(jobId);
  };
  // What each operator capability did. `faults` script the next answers;
  // `beforeDeliveryReconcile` runs before the delivery capability reconciles.
  // `effects.signCreate` lists the address of each signature asked of the
  // wallet, `signed` the hash of each it gave, `broadcast` each sent payload.
  const effects = { deliverySubmit: [], deliveryResends: [], published: [], publishCalls: [], retainedReads: [], retainedResends: [], signCreate: [], signed: [], broadcast: [], componentSigns: [], deliverySignCreate: [], deliverySigned: [], deliveryBroadcast: [] };
  const faults = { deliveryResendable: false, beforeDeliveryResendCheck: null, deliverySubmit: [], deliverySignCreate: [], deliveryBroadcast: [], deliveryRead: [], deliveryProofReason: null, deliveryReconcile: [], signCreate: [], broadcast: [], readAccountNonce: [], sign: [], beforeDeliveryReconcile: async () => {}, agreementRead: [], artifactPublish: [], artifactRead: [], verifyReceipt: null, readRetainedThrowKind: null, readRetainedEvidenceHang: null, artifactApproval: null, evidenceReadAbsence: null, evidencePending: false, commitmentPending: false, beforeCommitmentResendCheck: null };
  const evidenceBytes = (bytes) => Buffer.from(bytes).toString('utf8').startsWith(core.ARTIFACT_SEPARATORS.SettlementEvidence);
  const sellerSigner = { claim: sellerKey.claim, sign: (bytes) => {
    if (lostBeforeCompletion && Buffer.from(bytes).toString('utf8').startsWith(DACS_SELLER_HTTP_DOMAINS.response)) throw new Error('TEST process lost before the response');
    effects.componentSigns.push(Buffer.from(bytes).toString('utf8'));
    if (faults.sign[0] === 'throw-evidence' && evidenceBytes(bytes)) { faults.sign.shift(); throw new Error('TEST the seller signer failed'); }
    return sellerKey.sign(bytes);
  } };
  sellerSigner.integritySigner = integrityRoleOf(sellerSigner);
  sellerSigner.readOnlyAnswerSigner = readOnlyRoleOf(sellerSigner);
  // A seller bundle for the session: the Listing identity presented afresh.
  const sessionSeller = (signerKey) => {
    const { presentation: _publication, ...identity } = listing.seller.identity;
    const bundle = { ...identity, presentedAt: now, sessionNonce: core.sha256Hex('TEST seller session') };
    const signature = signerKey.sign(Buffer.from(`dacs-bundle-presentation:v1:${core.identityBundleHash(bundle)}`)).toString('base64url');
    return { ...bundle, presentation: { kind: 'per-claim', signatures: [{ ref: sellerKey.claim, signature }] } };
  };

  // The operator's Vet context for each job: references to the records its
  // session admission keeps, both verified by the seller as orchestrator (the
  // host's TP-1 G3 mode).
  const inputs = new Map();
  const vettedInput = async (jobId) => {
    if (!inputs.has(jobId)) {
      const buyerBundle = await buyerBundleFor(jobId), input = seller.agreementInput({ jobId, listing, buyerBundle, generatedAt: clock() });
      const sellerBundle = sellerPresentation ? sessionSeller(sellerPresentation === 'forged' ? buyerKey : sellerKey) : listing.seller.identity;
      inputs.set(jobId, { ...input, buyer: { ...input.buyer, vetRecordRef: await admission.vetRecord(jobId, buyerKey.claim, buyerBundle, { requirement: listing.buyerRequirement }) },
        seller: { identityBundle: sellerBundle, vetRecordRef: await admission.vetRecord(jobId, sellerKey.claim, sellerBundle, { requirement: SELLER_REQUIREMENT, verifier: sellerKey }) } });
    }
    return clone(inputs.get(jobId));
  };
  // The buyer's Agreement CREATEs, read back by the seller.
  const agreements = new Map();
  const agreementAnchor = { source: 'TEST-host-native-delivery/agreement',
    readAgreement: async ({ logicalAddress }) => {
      if (faults.agreementRead.shift() === 'throw') throw new Error('TEST Agreement reader unavailable');
      return (agreements.has(logicalAddress)
      ? { disposition: 'present', artifact: clone(agreements.get(logicalAddress)), ref: { anchor: { kind: 'storage-program', locator: logicalAddress }, contentHash: core.contentHash(agreements.get(logicalAddress)) },
        native: { source: 'TEST-host-native-delivery/agreement', evidenceMode: 'TEST-scripted', nativeAddress: 'TEST-native-agreement', txRef: { kind: 'demos', txHash: 'c3'.repeat(32), blockNumber: 1 } } }
      : { disposition: 'absent', reason: 'TEST not anchored' }); } };
  // Seller CREATEs, by logical address; each is read back through the SR-2 adapter.
  const signedCreates = new Map(), written = new Map();
  const finalized=finalizedCommitmentReader(node.reader,sellerKey,{substrate:'demos'});
  const readBack = async (logicalAddress, artifactKind, deliveryBinding) => {
    const signed = signedCreates.get(logicalAddress);
    if (!signed) return { status: 'absent', reason: 'TEST no seller CREATE at this address' };
    const read = await (artifactKind==='FinalityCommitmentRecord'?finalized:node.reader).read(logicalAddress, { expectedWriter: sellerKey.claim, expectedArtifactKind: artifactKind, signedProjection: clone(signed),
      ...(deliveryBinding ? { expectedDeliveryBinding: deliveryBinding } : {}) });
    if (read.status !== 'present') return { status: read.status, reason: 'TEST seller CREATE did not read back' };
    return { status: 'present', artifact: read.artifact, receipt: read.receipt, txRef: { kind: 'demos', txHash: signed.hash, blockNumber: read.demosEvidence.blockNumber },
      signedProjection: clone(signed), demosEvidence: read.demosEvidence };
  };
  const recordFinality=(logicalAddress,artifact,artifactKind)=>{if(artifactKind==='FinalityCommitmentRecord'){const signedProjection=signedCreates.get(logicalAddress),included=node.inclusion(signedProjection.hash);finalized.record({logicalAddress,artifact,signedProjection,blockRef:{id:core.sha256Hex('TEST-finalized-block:'+included.blockNumber),height:String(included.blockNumber),timestamp:included.includedAt}});}};
  // A CREATE the node refused (`faults.deliverySubmit` 'refuse-broadcast', `faults.artifactPublish` 'SettlementEvidence:refuse') is signed
  // and never applied. Like the shipped anchor, a read of it answers `rejected`, marked dead once the chain proves that this very CREATE
  // can never be executed (`node.proveOver`), and a new write replaces it only then. Once another write used its nonce, and before that
  // proof, it answers `indeterminate` and stays held.
  const refusedCreates = new Map();
  const refusedRead = (logicalAddress) => {
    const refused = refusedCreates.get(logicalAddress);
    if (!refused || signedCreates.get(logicalAddress) !== refused) return null;
    if (node.over.has(refused.hash)) return deadRefusedCreate('TEST the chain proves that the refused CREATE can never be executed');
    return node.accountNonce(sellerKey.address) >= refused.content.nonce ? { status: 'indeterminate', reason: 'TEST the nonce of the refused CREATE is used, which does not prove its end' }
      : { status: 'rejected', reason: 'broadcast_rejected: TEST the node refused the broadcast' };
  };
  const refuseCreate = (logicalAddress, artifact, artifactKind, deliveryBinding) => {
    const signed = node.create(sellerKey, { logicalAddress, artifact, artifactKind, deliveryBinding }, { land: false });
    signedCreates.set(logicalAddress, signed); refusedCreates.set(logicalAddress, signed); written.set(logicalAddress, clone(artifact));
  };
  const writeOnce = (logicalAddress, artifact, artifactKind, deliveryBinding) => {
    const refused = refusedRead(logicalAddress);
    if (refused) {
      assert.ok(isDeadRefusedCreate(refused), 'a refused CREATE is replaced only once it is dead');
      signedCreates.delete(logicalAddress);
    }
    if (!signedCreates.has(logicalAddress)) {
      signedCreates.set(logicalAddress, node.create(sellerKey, { logicalAddress, artifact, artifactKind, deliveryBinding }));
      written.set(logicalAddress, clone(artifact));
      recordFinality(logicalAddress,artifact,artifactKind);
    }
  };
  const artifactAnchor = { writer: sellerKey.claim, source: 'TEST-host-native-delivery/artifacts',
    publish: async ({ logicalAddress, artifact, artifactKind, authorize, authorizeSigning, currentAuthorization }) => {
      effects.publishCalls.push({ artifactKind, logicalAddress });
      // As the shipped anchor: `authorize` before the intent, then the wallet's approval wait
      // (`faults.artifactApproval`), then `authorizeSigning` (when given) right before the CREATE.
      const permitCreate = async () => {
        if (authorize && authorize() !== true) throw new Error('TEST the seller withdrew this write');
        await faults.artifactApproval?.(artifactKind);
        // The job pass's own check, which the kit boundary asks right before the signature (only when a test turns it on).
        if (faults.runPassCheck && artifactKind === 'FinalityCommitmentRecord' && currentAuthorization() !== true) throw new Error('TEST the commitment pass check refused');
        if (authorizeSigning && authorizeSigning() !== true) throw new Error('TEST the seller withdrew this write at signing');
      };
      // A plain wallet creates a new program on every call. Exercise that
      // operator contract too, so the seller must prevent a duplicate call.
      if (!idempotentArtifacts) {
        await permitCreate();
        effects.published.push(artifactKind);
        signedCreates.set(logicalAddress, node.create(sellerKey, { logicalAddress, artifact, artifactKind }));
        written.set(logicalAddress, clone(artifact));
        recordFinality(logicalAddress,artifact,artifactKind);
        if (faults.artifactPublish.shift() === artifactKind + ':land-throw') throw new Error('TEST publication response lost after CREATE');
        return readBack(logicalAddress, artifactKind);
      }
      if (faults.artifactPublish[0] === artifactKind + ':land-throw') { faults.artifactPublish.shift(); effects.published.push(artifactKind); writeOnce(logicalAddress, artifact, artifactKind); throw new Error('TEST publication response lost after CREATE'); }
      if (faults.artifactPublish[0] === artifactKind) { faults.artifactPublish.shift(); throw new Error('TEST publisher unavailable before intent'); }
      if (faults.artifactPublish[0] === artifactKind + ':refuse') {
        faults.artifactPublish.shift();
        await permitCreate();
        effects.published.push(artifactKind); refuseCreate(logicalAddress, artifact, artifactKind);
        return { status: 'indeterminate', reason: 'broadcast_rejected: TEST the node refused the broadcast' };
      }
      if (!signedCreates.has(logicalAddress) || refusedRead(logicalAddress)) {
        await permitCreate();
        effects.published.push(artifactKind);
        writeOnce(logicalAddress, artifact, artifactKind);
      }
      return readBack(logicalAddress, artifactKind);
    },
    readRetained: async ({ logicalAddress, artifactKind, proofOfNoIntent = false }, options) => {
      effects.retainedReads.push({ artifactKind, logicalAddress, resend: options?.resend });
      const refused = refusedRead(logicalAddress);
      if (refused) {
        // As for a pending CREATE: `beforeEvidenceResendCheck` runs between a dead refused CREATE's read and the new write it leads to.
        if (isDeadRefusedCreate(refused) && faults.beforeEvidenceResendCheck) { const hook = faults.beforeEvidenceResendCheck; faults.beforeEvidenceResendCheck = null; await hook(); }
        return refused;
      }
      if (faults.readRetainedThrowKind === artifactKind) { faults.readRetainedThrowKind = null; throw null; }
      if (artifactKind === 'SettlementEvidence' && faults.readRetainedEvidenceHang) return faults.readRetainedEvidenceHang(options);
      // A retained evidence CREATE the node accepted but cannot show yet: like the shipped capability, a read broadcasts it again only when it asks for a resend and its own check answers true.
      // The commitment read works the same way: `faults.commitmentPending` leaves its retained CREATE pending.
      if (((artifactKind === 'SettlementEvidence' && faults.evidencePending) || (artifactKind === 'FinalityCommitmentRecord' && faults.commitmentPending)) && signedCreates.has(logicalAddress)) {
        const check = options?.resend === true && typeof options.authorizeResend === 'function' ? options.authorizeResend : null;
        if (check && artifactKind === 'FinalityCommitmentRecord' && faults.beforeCommitmentResendCheck) { const hook = faults.beforeCommitmentResendCheck; faults.beforeCommitmentResendCheck = null; await hook(); }
        if (check && artifactKind === 'SettlementEvidence' && faults.beforeEvidenceResendCheck) { const hook = faults.beforeEvidenceResendCheck; faults.beforeEvidenceResendCheck = null; await hook(); }
        if (check && await check() === true) effects.retainedResends.push({ artifactKind, logicalAddress });
        return { status: 'indeterminate', reason: 'TEST retained CREATE is pending' };
      }
      if (artifactKind === 'SettlementEvidence' && faults.evidenceReadAbsence) {
        const absence = faults.evidenceReadAbsence; faults.evidenceReadAbsence = null;
        return absence === 'unbranded' ? { ...provenUnsignedAbsence('TEST serialized proof is not authoritative') } : { status: 'absent', reason: 'TEST lagging name index' };
      }
      const fault = faults.artifactRead.shift();
      if (fault === 'unknown') return { status: 'indeterminate', reason: 'TEST uncertain retained CREATE' };
      if (fault === 'absent') return { status: 'absent', reason: 'TEST lagging name index' };
      if (fault === 'unbranded') return { ...provenUnsignedAbsence('TEST serialized proof is not authoritative') };
      let read = await readBack(logicalAddress, artifactKind);
      if(artifactKind==='SettlementEvidence'&&read.status==='present'&&faults.evidenceRead)read=faults.evidenceRead(clone(read));
      // Like the shipped capability: only a requested no-intent proof is
      // branded, and only when neither journal retains a signed CREATE.
      return read.status === 'absent' && proofOfNoIntent && !signedCreates.has(logicalAddress) ? provenUnsignedAbsence(read.reason) : read;
    },
    verifyReceipt: async (input, options) => {
      if (faults.verifyReceipt) {
        const forced = await faults.verifyReceipt(input, options);
        if (forced !== undefined) return forced;
      }
      const { logicalAddress, artifact, artifactKind, receipt, signedProjection } = input;
      return (artifactKind==='FinalityCommitmentRecord'?finalized:node.reader).verifyReceipt({ receipt, logicalAddress, artifact, expectedWriter: sellerKey.claim, artifactKind, signedProjection });
    },
  };
  // The seller wallet's payment-evidence journal (DACS-4 PC-7(b)).
  const walletDirectory = realpathSync(mkdtempSync(join(tmpdir(), 'seller-host-wallet-')));
  // Another tool with the seller's key lands its own CREATE at the address:
  // seller-signed evidence naming another transfer.
  const landOther = async (signed) => {
    const op = signed.content.data[1], logicalAddress = op.metadata.logicalAddress;
    const { signature: _signature, ...unsigned } = clone(op.data);
    unsigned.paymentTxRefs = [{ ...unsigned.paymentTxRefs[0], txHash: 'd4'.repeat(32) }];
    const artifact = await core.signComponentArtifact(unsigned, core.ARTIFACT_SEPARATORS.SettlementEvidence, { algorithm: 'ed25519', signer: sellerKey.claim, sign: sellerKey.sign });
    signedCreates.set(logicalAddress, node.create(sellerKey, { logicalAddress, artifact, artifactKind: 'SettlementEvidence' }));
    written.set(logicalAddress, clone(artifact));
  };
  // `passConfirmationWait()` lets the ten minutes pass after which the wallet may send the same signed record again.
  let walletWaitedMs = 0;
  const passConfirmationWait = () => { walletWaitedMs += 600_000; };
  const openJournal = (file = 'wallet-journal.sqlite') => seller.createPaymentEvidenceWalletJournal({ path: join(walletDirectory, file), now: () => (walletClock ? clock() : Date.now()) + walletWaitedMs,
    signCreate: async ({ logicalAddress, artifact, artifactKind }) => {
      effects.signCreate.push(logicalAddress);
      const fault=faults.signCreate.shift();
      if (typeof fault === 'function') await fault();
      if (fault === 'throw') throw Object.assign(new Error('TEST wallet failed before signing'), { code: 'TEST-wallet-failed' });
      if (fault === 'invalid') return {signedTransaction:'TEST invalid transaction',txHash:'e'.repeat(64),nonce:1};
      const signed = node.create(sellerKey, { logicalAddress, artifact, artifactKind }, { land: false });
      signedCreates.set(logicalAddress, signed); written.set(logicalAddress, clone(artifact)); effects.signed.push(signed.hash);
      return { signedTransaction: JSON.stringify(signed), txHash: signed.hash, nonce: signed.content.nonce };
    },
    readAccountNonce: async () => {
      const fault = faults.readAccountNonce.shift();
      if (typeof fault === 'function') await fault();
      if (fault === 'throw') throw new Error('TEST account nonce read failed');
      const nonce = node.accountNonce(sellerKey.address);
      return faults.plainWalletReads ? nonce : { nonce, blockHeight: node.blockHeight() };
    },
    readNetworkInfo: async () => node.faults.networkInfo ?? readInactiveForkNetworkInfo(),
    readTransactionState: async ({ txHash }) => node.readState(txHash, faults.plainWalletReads ? {} : { checkedThroughBlock: node.blockHeight() }),
    broadcast: async ({ signedTransaction, txHash }) => {
      effects.broadcast.push(signedTransaction);
      const fault = faults.broadcast.shift();
      if (fault === 'drop') return;
      if (fault === 'other') return landOther(JSON.parse(signedTransaction));
      if (JSON.parse(signedTransaction).hash === txHash) node.rebroadcast(txHash);
      if (fault === 'lost') throw new Error('TEST broadcast answer lost after the node applied it');
    } });
  let journal = openJournal();
  // Reopens the wallet's journal: the host started after it anchors with the new one.
  const restartWallet = () => { journal.close(); journal = openJournal(); if (deliveryJournalWallet) replaceDeliveryWallet(); };
  // Another journal file (the earlier one lost, moved or misconfigured).
  const replaceWallet = (file) => { journal.close(); journal = openJournal(file); };
  const evidenceConsumer = (anchorEvidence) => createNativePaymentEvidenceConsumer({ rpcUrl: RPC, fetchImpl: node.fetchImpl, anchorEvidence, now: clock,
    ...(projectionReader ? { readSignedProjection: async ({ logicalAddress }) => (signedCreates.has(logicalAddress) ? clone(signedCreates.get(logicalAddress)) : undefined) } : {}) });
  const demDeliveryContext = createDemDeliveryContext({ authority: 'TEST-host-native-delivery', vetMode: KIT_TP1_VET_MODE,
    resolveBuyer: async (input) => presentContextAnswer(input), ...HOST_CONTEXT_CALLBACKS,
    resolveSeller: async ({ jobId }) => {
      const input = await vettedInput(jobId);
      // One requirement invocation per Vet record the Agreement references,
      // each naming the seller as verifier.
      const invocation = (party, claim, verifier) => ({ vetRecordRef: input[party].vetRecordRef, evaluatedParty: claim, requirement: clone(party === 'buyer' ? listing.buyerRequirement : SELLER_REQUIREMENT),
        verifier, freshness: [], dealSpecific: [] });
      return { disposition: 'present', value: { input, vetRequirements: [invocation('buyer', buyerKey.claim, sellerKey.claim), invocation('seller', sellerKey.claim, sellerKey.claim)] } };
    } });
  // The seller's Deliverable CREATE and its public readback.
  const deliverable = async (input) => readBack(input.logicalAddress, 'Deliverable', input.deliveryBinding);
  // The seller wallet's Deliverable journal (`deliveryJournal: true`), over the
  // same scripted node. Its `submitAuthorized` is the capability's, its `resume`
  // the host's `resumeDeliverableCreate`; the capability's reader then returns no
  // proof of its own, so only the journal's answer can authorize a new signature.
  // `faults.beforeDeliveryNonce` runs while the journal reads the account nonce.
  // `faults.deliverySignCreate`: 'throw' before signing; `faults.deliveryBroadcast`:
  // 'throw' (after signing, nothing broadcast), 'drop' (the node never applies it)
  // or 'lost' (applied, then the answer is lost); `faults.deliveryRead`: 'throw'
  // (the read failed), 'proven-unsigned' (the reader kept no CREATE) or 'name-index-miss'/'native-address-miss' (the adapter's
  // complete miss, thrown with its observation); `faults.deliveryReconcile`:
  // the same values thrown by the capability's reconcile, or 'absent' (it finds no CREATE).
  const openDeliveryJournal = (file = 'delivery-wallet-journal.sqlite') => seller.createDeliverableWalletJournal({ path: join(walletDirectory, file),
    signCreate: async ({ logicalAddress, artifact, artifactKind, deliveryBinding }) => {
      effects.deliverySignCreate.push(logicalAddress);
      if (faults.deliverySignCreate.shift() === 'throw') throw new Error('TEST delivery wallet failed before signing');
      const signed = node.create(sellerKey, { logicalAddress, artifact, artifactKind, deliveryBinding }, { land: false });
      signedCreates.set(logicalAddress, signed); written.set(logicalAddress, clone(artifact)); effects.deliverySigned.push(signed.hash);
      return { signedTransaction: JSON.stringify(signed), txHash: signed.hash, nonce: signed.content.nonce };
    },
    readAccountNonce: async () => {
      await faults.beforeDeliveryNonce?.();
      return { nonce: node.accountNonce(sellerKey.address), blockHeight: node.blockHeight() };
    },
    readNetworkInfo: readInactiveForkNetworkInfo,
    readTransactionState: async ({ txHash }) => node.readState(txHash, { checkedThroughBlock: node.blockHeight() }),
    broadcast: async ({ signedTransaction, txHash }) => {
      effects.deliveryBroadcast.push(signedTransaction);
      const fault = faults.deliveryBroadcast.shift();
      if (fault === 'throw') throw new Error('TEST delivery broadcast failed');
      if (fault !== 'drop') node.rebroadcast(txHash);
      if (fault === 'lost') throw new Error('TEST delivery broadcast answer lost after the node applied it');
    } });
  let deliveryJournalWallet = deliveryJournal ? openDeliveryJournal() : null;
  // The host composes the journal only while this is set; a restart may drop or restore it.
  let journalInUse = deliveryJournalWallet !== null;
  const replaceDeliveryWallet = (file) => { deliveryJournalWallet.close(); deliveryJournalWallet = openDeliveryJournal(file); };
  // A new capability each time, over the wallet's current journal (the host
  // takes the journal's `submitAuthorized` and `resume` as a pair).
  const submitDelivery = async (input, authorize) => {
      // As the shipped capability: checked before the intent, again after the approval wait right before
      // signing (which holds the settlement until this returns), then signed.
      await faults.beforeDeliverySubmit?.();
      if (authorize && authorize('intent') !== true) throw new Error('TEST delivery authorization refused');
      await faults.deliveryApproval?.();
      if (authorize && authorize('signing') !== true) throw new Error('TEST delivery authorization refused at signing');
      await faults.afterSigningCheck?.();
      effects.deliverySubmit.push(input.logicalAddress);
      const fault = faults.deliverySubmit.shift();
      if (fault === 'fail') throw new Error('TEST delivery wallet refused before signing');
      if (fault === 'refuse') return { status: 'rejected', reason: 'TEST capability refused before signing' };
      if (fault === 'ask-unanswered') return { status: 'indeterminate', reason: 'operator_closing: TEST the ask ended unanswered' };
      if (fault === 'refuse-then-ask-unanswered') { refuseCreate(input.logicalAddress, input.report, 'Deliverable', input.deliveryBinding); return { status: 'indeterminate', reason: 'operator_closing: TEST the ask ended unanswered' }; }
      if (fault === 'refuse-broadcast') { refuseCreate(input.logicalAddress, input.report, 'Deliverable', input.deliveryBinding); return { status: 'indeterminate', reason: 'broadcast_rejected: TEST the node refused the broadcast' }; }
      // Signed and kept, then the answer is lost before anything is broadcast.
      if (['sign-then-lose', 'sign-then-ask-unanswered'].includes(fault)) signedCreates.set(input.logicalAddress, node.create(sellerKey, { logicalAddress: input.logicalAddress, artifact: input.report, artifactKind: 'Deliverable', deliveryBinding: input.deliveryBinding }, { land: false }));
      if (fault === 'sign-then-lose') throw new Error('TEST delivery wallet failed after signing');
      if (fault === 'sign-then-ask-unanswered') return { status: 'indeterminate', reason: 'operator_closing: TEST the ask ended unanswered' };
      writeOnce(input.logicalAddress, input.report, 'Deliverable', input.deliveryBinding);
      if (fault === 'land-lose-lock') loseJobLock(input.logicalAddress.slice('dacs4:deliverable:'.length));
      return { status: 'accepted', reconciliationId: signedCreates.get(input.logicalAddress).hash };
    };
  // The host starts with the capability chosen by `useGuardedDelivery`; a restart may change it.
  let guardedStart = guardedDelivery;
  const deliveryCapability = (guarded = guardedStart) => createNativeDemDeliveryCapability({ authority: 'TEST-host-native-delivery',
    ...(journalInUse ? { submitAuthorized: deliveryJournalWallet.submitAuthorized }
      : guarded ? { submitAuthorized: submitDelivery } : { submit: submitDelivery }),
    reconcile: async (input) => {
      await faults.beforeDeliveryReconcile();
      const refused = refusedRead(input.logicalAddress);
      if (refused) return { status: isDeadRefusedCreate(refused) ? 'absent' : 'indeterminate', reason: refused.reason };
      if (Array.isArray(faults.deliveryReconcile)) {
        const fault = faults.deliveryReconcile.shift();
        if (fault === 'throw') throw new Error('TEST delivery reconcile unavailable');
        if (fault === 'absent') return { status: 'absent', reason: 'TEST the capability finds no CREATE' };
        if (fault === 'name-index-miss' || fault === 'native-address-miss') throw Object.assign(new Error(`TEST delivery reconcile missed: ${fault}`), { observation: fault });
      }
      const read = await deliverable(input);
      return read.status === 'present' ? { status: 'complete', reconciliationId: read.receipt.transactionRef.value, observedAt: read.receipt.observedAt } : { status: 'absent', reason: read.reason };
    },
    // The capability's contract (README): a reader that kept no signed CREATE
    // for the address returns the proven unsigned absence; a miss for a CREATE
    // it did sign (a lagging index, an unbroadcast one) is a plain absence. With
    // the journal, the reader keeps no CREATE of its own and reports plain absence.
    // `faults.deliveryResendable`: a signed CREATE that has not landed is, like the shipped capability's, sent again by a read
    // only when the read asks for a resend and its own check answers true (`faults.beforeDeliveryResendCheck` runs before the check).
    read: async (input, options) => {
      const refused = refusedRead(input.logicalAddress);
      if (refused) return refused;
      if (Array.isArray(faults.deliveryRead)) {
        const fault = faults.deliveryRead.shift();
        if (fault === 'throw') throw new Error('TEST delivery node unreachable');
        // A reader that claims it kept no CREATE for the address, whatever another wallet signed.
        if (fault === 'proven-unsigned') return provenUnsignedAbsence('TEST the reader kept no CREATE');
        // The SR-2 adapter's complete miss: an error the node's name index or
        // native-address search reported, not a failure to ask (CORE §5.1).
        if (fault === 'name-index-miss' || fault === 'native-address-miss') throw Object.assign(new Error(`TEST delivery read missed: ${fault}`), { observation: fault });
      }
      let read, notYetReadable = null;
      try { read = await deliverable(input); } catch (error) { if (!(faults.deliveryResendable && signedCreates.has(input.logicalAddress))) throw error; notYetReadable = error; }
      if (faults.deliveryResendable && (notYetReadable || read.status === 'absent') && signedCreates.has(input.logicalAddress)) {
        const check = options?.resend === true && typeof options.authorizeResend === 'function' ? options.authorizeResend : null;
        if (check && faults.beforeDeliveryResendCheck) { const hook = faults.beforeDeliveryResendCheck; faults.beforeDeliveryResendCheck = null; await hook(); }
        if (check && await check() === true) {
          effects.deliveryResends.push(input.logicalAddress);
          node.rebroadcast(signedCreates.get(input.logicalAddress).hash);
          read = await deliverable(input);
        } else if (notYetReadable) throw notYetReadable;
      }
      if(read.status==='present'&&typeof faults.deliveryRead==='function')return faults.deliveryRead(clone(read));
      return read.status === 'absent' && !signedCreates.has(input.logicalAddress) && !journalInUse ? provenUnsignedAbsence(faults.deliveryProofReason ? faults.deliveryProofReason(read.reason) : read.reason) : read;
    },
    // `faults.beforeDeliveryVerify` runs before each check of a Deliverable receipt, with the check's own input.
    verifyReceipt: async ({ logicalAddress, report, receipt, receiptContentHash, deliveryBinding, signedProjection }) => {
      faults.beforeDeliveryVerify?.({ logicalAddress, signedProjection });
      return node.reader.verifyReceipt({ receipt, logicalAddress, artifact: report,
        expectedWriter: sellerKey.claim, artifactKind: 'Deliverable', deliveryBinding, receiptContentHash, signedProjection: signedProjection ?? clone(signedCreates.get(logicalAddress)) });
    },
  });
  const producer = deliverableProducer ?? report();

  const dataDirectory = realpathSync(mkdtempSync(join(tmpdir(), 'seller-host-native-')));
  // The job's seller-state lock row is lost (a raw DELETE): its holder records nothing more.
  const loseJobLock = (jobId) => { const db = new DatabaseSync(join(dataDirectory, 'seller', 'seller-state.sqlite')); try { db.prepare('DELETE FROM seller_locks WHERE job=?').run(jobId); } finally { db.close(); } };
  // The job's settlement is contested by another payment phase of its own, so it loses its credit.
  const contestSettlementOf = (jobId) => contestSettlement({ path: join(dataDirectory, 'seller', 'seller-state.sqlite'), sign: sellerKey.sign }, jobId);
  const rails = { authority: steward.railAuthority() };
  const hosts = [];
  // An agent composed over a stopped host's state takes the host's own challenge ledger, its transport store.
  const ledgerStores = [];
  const hostLedger = () => { const store = seller.createSellerTransportStore({ path: join(dataDirectory, 'transport', 'transport.sqlite'), now: clock }); ledgerStores.push(store); return store.challenges; };
  t.after(async () => {try{for (const host of hosts) await host.close();}finally{for (const store of ledgerStores) store.close();journal.close();deliveryJournalWallet?.close();rmSync(dataDirectory,{recursive:true,force:true});rmSync(walletDirectory,{recursive:true,force:true});} });
  const readCommitmentReceipt = Object.assign(async (commitment) => artifactAnchor.verifyReceipt({
    logicalAddress: commitment.anchorReceipt.logicalAddress, artifact: commitment.record, artifactKind: 'FinalityCommitmentRecord',
    receipt: commitment.anchorReceipt, signedProjection: clone(signedCreates.get(commitment.anchorReceipt.logicalAddress)),
  }), { chainIdentity: FIXTURE_PROFILE.chainIdentity });
  const evidenceFor = async (path, jobId) => {
    if (!['/dacs/v1/payments', '/dacs/v1/bundles/request', '/dacs/v1/bundles/countersignature', '/dacs/v1/bundles/buyer-copy'].includes(path)) return {};
    const row = await readBack(`dacs3:commit:${jobId}`, 'FinalityCommitmentRecord');
    return { commitment: Buffer.from(JSON.stringify({ record: row.artifact, nativeAddress: row.receipt.nativeAddress, anchorTxRef: row.txRef, anchorReceipt: row.receipt })),
      agreement: Buffer.from(JSON.stringify(agreements.get(core.fixedPriceAgreementLogicalAddress(jobId)))), signedListing: Buffer.from(JSON.stringify(listing)) };
  };
  // Every request reaches the host under the Host its Listing's endpoint names.
  const hostFetch = fetchAsHost({ authority: new URL(listing.seller.publicEndpoint).host });
  const capabilities = () => ({ readCommitmentReceipt, signer: sellerSigner, listing, receiptFeeCeilings: RECEIPT_FEE_CEILINGS,
    buyerAccess: seller.createOperatorBuyerAccess({ buyerForJob: jobId => buyerBundles.has(jobId) ? buyerKey.address : null, ...buyerAccessOptions }), agreementAnchor, deliverableProducer: producer, maxJobs, deliveryEvidenceEnabled,
    deliverySchemaVerifier: deliverySchemaVerifier ?? { schemaUrl: listing.offering.deliverable.schemaUrl, verify: ({ cleartextPayload: p }) => ({ disposition: p.reportVersion === '1' && typeof p.kind === 'string' && Array.isArray(p.body) && p.body.every(v => typeof v === 'string') ? 'valid' : 'invalid' }) },
    ...(compatibilityObserver ? { observeDemosTransfer: async () => { throw new Error('TEST the native profile observes transfers through native payment evidence'); } } : {}),
    nativePaymentEvidence: evidenceConsumer(journal.anchorEvidence), demDeliveryContext, nativeDemDelivery: deliveryCapability(), railAuthority: rails.authority,
    sessionAdmission: admission.sessionAdmission, ...hostAuthority(), listener: proxyListener({ publicOrigin: listing.seller.publicEndpoint }), now: clock, contextSessionState, ...(reconcile ? { reconcilePaymentEvidence: journal.reconcilePaymentEvidence } : {}),
    ...(journalInUse ? { resumeDeliverableCreate: deliveryJournalWallet.resume } : {}) });
  const start = async () => {
    // The factory builds the capabilities, the wallet-session port among them, once the host holds the state lock.
    const host = await startHost({ dataDirectory, buildCapabilities: async () => ({ ...capabilities(), artifactAnchor, ...hostOptions }) });
    hosts.push(host);
    return host;
  };
  let host = await start();

  // One buyer purchase: the buyer signs, finalizes and anchors the Agreement,
  // asks the seller to commit, and pays the Agreement's payee.
  const purchase = async ({ commit = true, expectSigned = true, anchored = true } = {}) => {
    const jobId = '01J8N4YV7YVYQ4DB7M8T'+String(++jobSequence).padStart(6,'0');
    const plan = core.createFixedPriceAgreementSigningPlan(core.deriveFixedPriceAgreement(await vettedInput(jobId)));
    const buyerContribution = await core.createFixedPriceAgreementSignatureContribution(plan, 'buyer', { party: buyerKey.claim, algorithm: 'ed25519', sign: buyerKey.sign });
    const material = { proposalVersion: '1', plan, buyerContribution }, proposal = { ...material, proposalHash: core.sha256Hex(core.canonicalize(material)) };
    const transportIdentity = { jobId, planHash: plan.planHash, agreementHash: plan.agreementHash, buyer: buyerKey.claim, seller: sellerKey.claim, proposalHash: proposal.proposalHash };
    // Every route used by this purchase is signed and verified through wire.
    const client = () => {
      const api = signedBuyerClient({ url: host.url, timeoutMs:NATIVE_FLOW_TIMEOUT_MS, fetchImpl: hostFetch, authentication: wireAuthentication(
      { buyer: buyerKey, seller: sellerKey, listingPin: pin, clock, evidenceFor, readCommitmentReceipt, publicEndpoint: listing.seller.publicEndpoint }, () => plan.agreementHash) });
      return { ...api, commit: (...args) => { retrySeam.beforeRetry(); return api.commit(...args); } };
    };
    const proposalRequest = { proposal, transportIdentity, buyerIdentityBundle: await buyerBundleFor(jobId) };
    const answer = await client().propose(proposalRequest);
    if (!expectSigned) return answer;
    assert.equal(answer.disposition, 'complete', `the seller signs the vetted Agreement: ${JSON.stringify(answer)}`);
    const agreement = await core.finalizeFixedPriceAgreementContributions(plan, [buyerContribution, answer.contribution], seller.contributionVerifier);
    const anchor = () => agreements.set(core.fixedPriceAgreementLogicalAddress(jobId), agreement);
    if (anchored) anchor();
    if (commit) assert.equal((await client().commit(jobId)).status, 'committed');
    const payout = agreement.terms.payoutBindings[0], amountOs = demToOs(agreement.terms.price.amount);
    return { jobId, agreement, anchor, agreementHash: plan.agreementHash, transportIdentity, payout, amountOs, client, proposalRequest, proposalAnswer: answer,
      pay: () => node.pay({ from: buyerKey.address, to: payout.payeeAddress, amountOs }),
      // A claim sent while an earlier attempt of the same payment is open first waits out that attempt's lease.
      claim: async (txHash) => { retrySeam.beforeRetry(); try { return await client().submitPayment({ jobId, txHash, payerPayingKey: buyerKey.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE }); }
        catch (error) { return { error: error.code, status: error.status, causeCode:error.causeCode }; } } };
  };
  const stop = async () => {
    await host.close();
    const index = hosts.indexOf(host);
    if (index !== -1) hosts.splice(index, 1);
  };
  const restart = async () => { await stop(); host = await start(); };
  // The operator's read-only view of a job's retained session (durableSessionOf),
  // read with the host stopped, from the host's own durable state.
  const retainedSession = async (jobId) => {
    await stop();
    const agent = await seller.createSellerAgent({ ...capabilities(), ...agentSigning(sellerSigner, { historyDirectory: dataDirectory }), vetMode: KIT_TP1_VET_MODE, durableDirectory: join(dataDirectory, 'seller'), nativeArtifactAnchor: artifactAnchor, challengeLedger: hostLedger(), closedBootstrapGate: () => null });
    try { return agent.durableSessionOf(jobId); } finally { agent.close(); }
  };
  const PAYMENTS_PATH = '/dacs/v1/payments';
  const claimBody = (p, txHash) => ({ jobId: p.jobId, txHash, payerPayingKey: buyerKey.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE });
  const wireState = (p, path = PAYMENTS_PATH) => inspectWireOperation(hostWire.journal, { seller: sellerKey.claim, jobId: p.jobId, path });
  // The journal-specific setup of each cut, behind the seam. 'reservation-before-work' sends the claim to the running host, which
  // reserves its attempt in the wire journal and is then lost before any work: the attempt stays open. 'work-before-completion'
  // lets the work finish and loses the response, so nothing completes the attempt until the cut ends.
  const establishCut = async ({ point }) => {
    if (point === 'work-before-completion') { lostBeforeCompletion = true; return; }
    lostBeforeWork = true;
  };
  // The end of the latest lease of an attempt no end record closed, read from the wire journal's own attempt files; null when none is open.
  const openLeaseUntil = () => {
    const directory = join(dataDirectory, 'wire-journal');
    if (!existsSync(directory)) return null;
    const names = readdirSync(directory);
    const leases = names.filter((name) => /^o-[0-9a-f]+-\d+$/.test(name) && !names.includes(`${name}.end`)).map((name) => JSON.parse(readFileSync(join(directory, name), 'utf8')).leaseUntil);
    return leases.length === 0 ? null : Math.max(...leases);
  };
  // A claim's retry waits out the open attempt's lease: the wire answers it as pending until then.
  const retrySeam = createNativeRetrySeam({ wallNow: clock, monotonicNow: () => advancedMs, advance, leaseUntil: openLeaseUntil, mode: 'wire', establishCut });
  const cutClaim = async (point, p, txHash) => {
    if (!hosts.includes(host)) await restart();
    await retrySeam.establishCut({ point, jobId: p.jobId, path: PAYMENTS_PATH, rawBody: Buffer.from(JSON.stringify(claimBody(p, txHash))) });
    if (point === 'reservation-before-work') {
      const calls = interruptedCalls;
      const lost = await p.claim(txHash);
      assert.ok(lost.error, `the claim is reserved and lost before its work: ${JSON.stringify(lost)}`);
      assert.equal(interruptedCalls, calls + 1, 'the host reached the reserved agent call');
      lostBeforeWork = false;
    }
  };
  // A host process that died in the middle of a buyer's payment claim: the 'reservation-before-work' cut, then the host starts again.
  const crashMidClaim = async (p, txHash) => {
    await cutClaim('reservation-before-work', p, txHash);
    const pending = wireState(p);
    assert.equal(pending.state, 'pending', 'the cut leaves an open wire attempt');
    await restart();
    assert.deepEqual(wireState(p), pending, 'restart keeps the same attempt and lease');
  };
  // Ends the 'work-before-completion' cut: the next response is signed.
  const endFinishCut = () => { lostBeforeCompletion = false; };
  // startSellerHost over these capabilities with `changes` (for refusals).
  const startShipped = async ({ dataDirectory: directory = dataDirectory, ...changes } = {}) => {
    const running = await startHost({ dataDirectory: directory, buildCapabilities: async () => ({ ...capabilities(), artifactAnchor, ...changes }) });
    hosts.push(running);
    return running;
  };
  // The host stopped and its agent composed over the same state (the caller closes it).
  const agentFor = async ({ stopHost = true, readIssued = null, deliveryEvidenceEnabled: publishEvidence = deliveryEvidenceEnabled, beforePublish = null } = {}) => {
    if (stopHost) await stop();
    const anchor = beforePublish ? { ...artifactAnchor, publish: async input => { await beforePublish(); return artifactAnchor.publish(input); } } : artifactAnchor;
    return seller.createSellerAgent({ ...capabilities(), ...agentSigning(sellerSigner, { historyDirectory: dataDirectory }), vetMode: KIT_TP1_VET_MODE, durableDirectory: join(dataDirectory, 'seller'), nativeArtifactAnchor: anchor, readIssued, deliveryEvidenceEnabled: publishEvidence, challengeLedger: hostLedger(), closedBootstrapGate: () => null });
  };
  // Model an authenticated checkpoint written by an older agent before its
  // adapter recovery fix, using the store's own fenced save and signature.
  const editRetainedSession = async (jobId, edit) => {
    await stop();
    const { createSellerDurableState } = await import('../src/dacs/seller-durable-state.mjs');
    const state = await createSellerDurableState({ dir: join(dataDirectory, 'seller'), integritySigner: sellerSigner, listingPin: pin });
    try { await state.withJob(jobId, (session) => { edit(session); state.saveSession(session); }); }
    finally { state.close(); }
    host = await start();
  };
  // A buyer-signed payment claim as the transport authenticates it.
  const signedClaim = async (p, txHash) => {
    retrySeam.beforeRetry();
    const body = { jobId: p.jobId, txHash, payerPayingKey: buyerKey.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE }, text = JSON.stringify(body);
    const buyerWire = await wireBuyer({ buyer: buyerKey, seller: sellerKey, listingPin: pin, clock, evidenceFor, readCommitmentReceipt, publicEndpoint: listing.seller.publicEndpoint });
    const { payload, header } = await buyerWire.signRequest('/dacs/v1/payments', body, { jobId: p.jobId, agreementHash: p.agreementHash, text });
    return { request: payload, header, body, rawBody: Buffer.from(text) };
  };
  const createsAt = (logicalAddress) => node.creates.filter((entry) => entry.logicalAddress === logicalAddress).length;
  const signedCreate = (logicalAddress) => clone(signedCreates.get(logicalAddress));
  const writtenAt = (logicalAddress) => clone(written.get(logicalAddress));
  // Native readback is an agent operation. Completed wire requests replay the
  // journal's outcome; a local refresh checks the current source independently.
  const refreshPayment = async (p, txHash) => {
    const before = wireState(p);
    assert.equal(before.state, 'completed', 'native refresh follows wire completion');
    try { return await hostAgent.submitPayment(claimBody(p, txHash)); }
    finally { assert.deepEqual(wireState(p), before, 'native refresh leaves the wire outcome unchanged'); }
  };
  // Another write of the seller's account takes the nonce a kept CREATE signed.
  const overtakeWallet = () => node.create(sellerKey, { logicalAddress: 'dacs4:TEST-other-write', artifact: { TEST: 'another write of the seller wallet' }, artifactKind: 'TEST-other' });
  // The running host agent's own view of a job's session, read with the host still serving.
  const liveDurableSession = (jobId) => hostAgent.durableSessionOf(jobId);
  return { node, effects, faults, hostFetch, purchase, restart, restartWallet, passConfirmationWait, replaceWallet, replaceDeliveryWallet, openDeliveryJournal, overtakeWallet, deliveryWallet: () => deliveryJournalWallet, retainedSession, liveDurableSession, crashMidClaim, cutClaim, endFinishCut, beforeRetry: retrySeam.beforeRetry, startShipped, evidenceConsumer, openJournal, walletJournal: () => journal,
    host: () => host, capabilities, dataDirectory, loseJobLock, contestSettlementOf, createsAt, signedCreate, writtenAt, sellerKey, buyerKey, listing, rails, otherRail: () => railSteward().railAuthority(), agentFor, signedClaim, refreshPayment, wireState, advance, editRetainedSession,
    unguardedCapability: () => deliveryCapability(false), useGuardedDelivery: (guarded) => { guardedStart = guarded; },
    useDeliveryJournal: (on) => { journalInUse = on; } };
}

const paymentAddress = (p) => core.paymentEvidenceAddress(p.jobId, p.payout.railId, p.payout.phaseIndex);
const shown = (answer) => JSON.stringify(answer);

hostJobCapacityTests(world);

// DACS-4 PC-7(b): the answer that lets the agent sign the same evidence again
// ('unsigned' from the reconciliation; no answer of the anchor does) is taken
// only from one package wallet journal, which keeps every signed CREATE and
// reads its fate from the chain. A wallet that would answer falsely never
// reaches the host (nor an agent composed directly: seller-settlement-profile).
// The host refuses a malformed capability after it holds the state lock, so a refused start needs a directory no running host holds.
const unheldDirectory = (t) => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'seller-host-refused-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
};

// A successful submission starts the wallet's own wait. Restarting the host or losing
// the HTTP answer cannot shorten it, even when the node dropped the submission.
async function waitForDroppedAnchor(w, p, tx, signed) {
  const early = await p.claim(tx);
  assert.deepEqual([early.status, early.anchorError?.code], ['held', 'outcome_unknown'], shown(early));
  assert.deepEqual(w.effects.signed, [signed.hash]);
  assert.deepEqual(w.effects.broadcast, [JSON.stringify(signed)]);
  assert.equal(w.createsAt(paymentAddress(p)), 0);
  assert.deepEqual(w.effects.deliverySubmit, []);
  w.passConfirmationWait();
}

// An order recorded for a journal is signed only through it: another capability
// is never asked to sign it, so the journal's record of what it signed stays complete.
const claimUntilReady = async (p, tx) => { let answer; for (let claim = 0; claim < 3 && answer?.delivery?.status !== 'delivery-ready'; claim++) answer = await p.claim(tx); return answer; };

// The seller's payment observer over a chain stand-in that counts the reads it makes.
const BOUND_CHAIN_IDENTITY = 'a1'.repeat(32), OBSERVED_AT = NOW + 1000;
function paymentObserverOver(w, sessionOf) {
  const reads = { identity: 0, transfer: 0 };
  const chain = { binding: { profile: { chainIdentity: BOUND_CHAIN_IDENTITY } }, observeIdentity: async () => { reads.identity++; return BOUND_CHAIN_IDENTITY; }, clock: { now: () => NOW },
    transport: { chainReader: () => ({ observeTransfer: async () => { reads.transfer++; return { status: 'not-found' }; } }) } };
  const readers = createNodeChainReaders({ claim: () => w.sellerKey.claim, chain: () => chain, sessionOf });
  const observe = (jobId, agreementHash) => readers.observePayment({ jobId, agreementHash, observedAt: OBSERVED_AT }, { timeoutMs: 10_000, maxBytes: 1024 }).then((answer) => answer, (error) => error);
  return { observe, reads };
}
// The session row as stored, read with its own read-only connection.
function storedSessionRow(w, jobId) {
  const db = new DatabaseSync(join(w.dataDirectory, 'seller', 'seller-state.sqlite'), { readonly: true });
  try { return db.prepare('SELECT value FROM seller_jobs WHERE job=?').get(jobId).value; } finally { db.close(); }
}

// The answers of a node that cannot show a block yet: none, one it has not confirmed, or one without the transaction, each with what a
// receipt check then says of the receipt.
const UNREAD_BLOCKS = [['is missing', () => null, 'indeterminate'], ['is not confirmed yet', (block) => ({ ...block, status: 'derived' }), 'unconfirmed or different'],
  ['does not list the transaction yet', (block) => ({ ...block, content: { ...block.content, ordered_transactions: [] } }), 'unconfirmed or different']];
const deliverableOf = (p) => `dacs4:deliverable:${p.jobId}`;
// Makes the node answer `unread` for the block of the signed CREATE at `address`; `readBlocks` ends it.
const unreadBlockOf = (w, address, unread) => {
  const { blockNumber } = w.node.inclusion(w.signedCreate(address).hash);
  w.node.faults.block = (block) => (block?.number === blockNumber ? unread(block) : block);
};
const readBlocks = (w) => { w.node.faults.block = (block) => block; };
// The hashes of the evidence records the seller signed, in order.
const signedEvidence = (w) => w.effects.componentSigns.filter((bytes) => bytes.startsWith(core.ARTIFACT_SEPARATORS.SettlementEvidence))
  .map((bytes) => bytes.slice(core.ARTIFACT_SEPARATORS.SettlementEvidence.length));
// One payment by the buyer, one payment evidence record on chain and one Deliverable. The seller signs that record once and its
// delivery evidence once, which it publishes only with delivery evidence enabled.
const assertFinishedOnce = (w, p, answer, { deliveryEvidence = false } = {}) => {
  assert.equal(answer.status, 'payment-evidenced', shown(answer));
  assert.equal(answer.delivery?.status, deliveryEvidence ? 'delivered' : 'delivery-ready', shown(answer.delivery));
  assert.equal(w.createsAt(paymentAddress(p)), 1, 'one payment evidence record');
  assert.equal(w.createsAt(deliverableOf(p)), 1, 'one Deliverable');
  assert.equal(w.effects.signCreate.length, 1, 'the payment evidence CREATE is signed once');
  assert.deepEqual(signedEvidence(w), [answer.evidenceHash, w.liveDurableSession(p.jobId).deliveryReady.evidenceHash], 'each evidence record is signed once');
  assert.equal(w.node.accountNonce(w.buyerKey.address), 1, 'the buyer paid once');
};

// A claim that ends after the payment evidence is on chain and retained, and before the Deliverable is signed.
const claimWithoutDelivery = async (w, p, tx) => {
  w.faults.deliverySubmit.push('refuse');
  const first = await p.claim(tx);
  assert.notEqual(first.delivery?.status, 'delivery-ready', shown(first));
  assert.deepEqual([w.createsAt(paymentAddress(p)), w.createsAt(deliverableOf(p))], [1, 0]);
};

// Changes the permits in the seller's own store. Returns what puts the store back as it was.
const editPermits = (w, edit) => {
  const file = join(w.dataDirectory, 'seller', 'sdk-receipts', 'seller-receipts.json'), kept = readFileSync(file, 'utf8'), state = JSON.parse(kept);
  edit(state);
  writeFileSync(file, JSON.stringify(state));
  return () => writeFileSync(file, kept);
};

// Fails the next `settlementJob` read of the durable state, the credit check right after a payment verified, as a busy or broken store does.
const failNextCreditRead = (t) => {
  const prepare = DatabaseSync.prototype.prepare;
  const restore = () => { DatabaseSync.prototype.prepare = prepare; };
  t.after(restore);
  DatabaseSync.prototype.prepare = function (sql, ...args) {
    if (sql === 'SELECT * FROM seller_settlements WHERE id=?' && new Error().stack.includes('settlementJob')) {
      restore();
      throw Object.assign(new Error('TEST database is locked'), { code: 'SQLITE_BUSY' });
    }
    return prepare.call(this, sql, ...args);
  };
};

// A node that answers a read of the transfer with something other than what was asked for.
const OTHER_ANSWERS = [
  ['a later block than asked', (w, tx) => {
    const { blockNumber } = w.node.inclusion(tx);
    w.node.faults.block = (block) => (block?.number === blockNumber ? { ...block, number: blockNumber + 1 } : block);
  }],
  ['the record of another transaction', (w, tx) => {
    const [{ hash: other }] = w.node.creates;
    w.node.faults.answeredHash = (hash) => (hash === tx ? other : hash);
  }],
];

// The host refuses unusable inline sizes at the context step before any Vet signature or chain write.
async function assertInlineSizeRefused(w) {
  await assert.rejects(w.purchase({ expectSigned: false }), {
    status: 409, code: 'unsupported_inline_delivery', message: /the context request was refused/,
    detail: 'unsupported Listing: inline storage delivery requires expectedSizeBytes equal to 209 or between 214 and 16384',
  });
  // The seller signs its own saved state, its discovery document and its HTTP answers; it signs nothing else.
  const own = ['dacs-chatgpt-plugin:offline-seller-state:v1:', DACS_SELLER_HTTP_DOMAINS.discovery, DACS_SELLER_HTTP_DOMAINS.response];
  assert.deepEqual(w.effects.componentSigns.filter((bytes) => !own.some((domain) => bytes.startsWith(domain))), [], 'no Vet or Agreement signature is made');
  assert.equal(w.effects.published.length, 0, 'no chain write is published');
  assert.equal(w.effects.publishCalls.length, 0, 'no chain publish is attempted');
  assert.equal(w.effects.signCreate.length, 0, 'no CREATE is signed');
  assert.equal(w.effects.deliverySubmit.length, 0, 'no delivery is submitted');
}

const commitmentResends = (w, p) => w.effects.retainedResends.filter((read) => read.logicalAddress === core.finalityCommitmentAddress(p.jobId)).length;

// A commitment CREATE whose publish answer was lost, which the node cannot show yet, when the restarted seller resumes the job.
const resumeWithPendingCommitment = async (t, beforeResendCheck) => {
  const w = await world(t), p = await w.purchase({ commit: false });
  w.faults.artifactPublish.push('FinalityCommitmentRecord:land-throw');
  await assert.rejects(p.client().commit(p.jobId));
  await w.restart();
  w.faults.commitmentPending = true;
  w.faults.beforeCommitmentResendCheck = () => beforeResendCheck(w, p);
  const agent = await w.agentFor();
  try { await assert.rejects(agent.resume({ jobId: p.jobId })); } finally { agent.close(); }
  assert.equal(w.faults.beforeCommitmentResendCheck, null, 'the commitment read asked for the check');
  return { w, p };
};


// Delivery evidence publication (deliveryEvidenceEnabled): the SettlementEvidence
// of a delivered order is one native CREATE, read back before the answer says
// `delivered`, and only ever read back once it was asked.
const evidenceAddress = (p) => `dacs4:evidence:${p.jobId}`;
const publishedEvidence = (w) => w.effects.published.filter((kind) => kind === 'SettlementEvidence').length;
const resumed = async (w, p, options) => {
  const agent = await w.agentFor(options);
  try { return await agent.resume({ jobId: p.jobId }); } finally { agent.close(); }
};

// The evidence CREATE's answer is lost after the node applied it. Every later step only reads that CREATE back.
const evidenceAnswerLost = async (w, p, tx) => {
  w.faults.artifactPublish.push('SettlementEvidence:land-throw');
  const lost = await p.claim(tx);
  assert.equal(lost.delivery?.evidencePublication, 'held-readback-only', shown(lost));
  assert.equal(w.createsAt(evidenceAddress(p)), 1, 'the CREATE landed before its answer was lost');
};
const evidenceSends = (w, p) => ({ publishes: evidencePublishes(w, p), creates: w.createsAt(evidenceAddress(p)), resends: w.effects.retainedResends.length });

// resume() under publication switched off: the option gates new effects only,
// so retained evidence work is still read back and authenticated.
const evidencePublishes = (w, p) => w.effects.publishCalls.filter((call) => call.logicalAddress === evidenceAddress(p) && call.artifactKind === 'SettlementEvidence').length;

// The anchor rebroadcasts a retained CREATE it cannot read back unless the read is passive.
const evidenceResends = (w, p) => w.effects.retainedResends.filter((read) => read.logicalAddress === evidenceAddress(p)).length;
const evidencePendingAfterLostAnswer = async (w, p) => {
  w.faults.artifactPublish.push('SettlementEvidence:land-throw');
  await p.claim(p.pay());
  w.faults.evidencePending = true;
};

// A refused evidence CREATE is held, also once another write took its nonce. After the chain proves it over it is published again once,
// through the same check as the first send.
const evidenceRefusedAndProvenOver = async (w, p) => {
  const tx = p.pay();
  w.faults.artifactPublish.push('SettlementEvidence:refuse');
  assert.notEqual((await p.claim(tx)).delivery?.status, 'delivered');
  assert.notEqual((await p.claim(tx)).delivery?.status, 'delivered', 'held while its nonce is free');
  assert.equal(publishedEvidence(w), 1);
  w.overtakeWallet();
  assert.notEqual((await p.claim(tx)).delivery?.status, 'delivered', 'held while only its nonce is used');
  assert.equal(publishedEvidence(w), 1);
  w.node.proveOver(w.signedCreate(evidenceAddress(p)).hash);
  return tx;
};

// A default host (no operator `contextSessionState`) reads a purchase that has paid nothing as abandoned once its Agreement's deadline has passed.
const ABANDONED_PURCHASE_MS = 3_600_000;
const MARGIN_MS = 5 * 60_000;
const allocationOf = (w, jobId) => {
  const db = new DatabaseSync(join(w.dataDirectory, 'transport', 'transport.sqlite'), { readonly: true });
  try { return db.prepare('SELECT state FROM kit_allocations WHERE jobId = ?').get(jobId)?.state ?? null; } finally { db.close(); }
};
// Moves the host clock to `afterDeadlineMs` past the purchase's Agreement deadline and restarts, which releases the units of every ended purchase.
const restartPastDeadline = async (w, p, afterDeadlineMs) => {
  w.advance(p.agreement.terms.deadline - NOW + afterDeadlineMs);
  await w.restart();
};

// A host with room for one purchase's units, whose periodic sweep the test runs by hand.
const ONE_PURCHASE_UNITS = 100;
async function oneRoomHost(t, worldOptions = {}) {
  const timers = [], setInterval = globalThis.setInterval;
  t.mock.method(globalThis, 'setInterval', (callback, ms, ...rest) => { timers.push({ callback, ms }); return setInterval(callback, ms, ...rest); });
  const w = await world(t, { contextSessionState: null, hostOptions: { maxReservationUnits: ONE_PURCHASE_UNITS }, ...worldOptions });
  // Runs the periodic sweep once and lets it settle, then waits until `done()` holds.
  const sweep = async (done = () => true) => {
    timers.filter(({ ms }) => ms === 60_000).at(-1).callback();
    for (let turn = 0; turn < 200 && (turn < 20 || !done()); turn++) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(done(), true, 'the sweep did not finish its work');
  };
  return { w, sweep };
}



// A refused evidence CREATE whose nonce another write took is published again once, through the same check as the first send.
const evidenceRefusedAndOvertaken = async (w, p) => {
  const tx = p.pay();
  w.faults.artifactPublish.push('SettlementEvidence:refuse');
  assert.notEqual((await p.claim(tx)).delivery?.status, 'delivered');
  assert.notEqual((await p.claim(tx)).delivery?.status, 'delivered', 'held while its nonce is free');
  assert.equal(publishedEvidence(w), 1);
  w.overtakeWallet();
  return tx;
};


// DACS-4 PC-7(b) with the shipped journal when the kept CREATE can no longer
// be included: its broadcast was dropped and another job's commitment, a later
// write of the same seller wallet, landed above its nonce. The journal reads
// that from the chain, answers 'unsigned', and the same evidence is signed
// anew once: one evidence CREATE, and the order is delivered.
test('the shipped wallet journal signs anew, once, an evidence CREATE another write of the seller wallet overtook: one CREATE and delivery, also across a restart of the host and the wallet', async (t) => {
  for (const restart of [false, true]) {
    const w = await world(t);
    const p = await w.purchase(), tx = p.pay(), address = paymentAddress(p);
    w.faults.broadcast.push('drop');
    const held = await p.claim(tx);
    assert.equal(held.status, 'held', shown(held));
    assert.equal(w.createsAt(address), 0, 'the node did not apply it');
    const overtaken = w.signedCreate(address);
    await w.purchase();
    assert.ok(w.node.accountNonce(w.sellerKey.address) > overtaken.content.nonce, 'another job\'s commitment landed above the kept nonce');
    if (restart) { w.restartWallet(); await w.restart(); }
    let answer = held;
    for (let claim = 0; claim < 3 && answer.status !== 'payment-evidenced'; claim++) answer = await p.claim(tx);
    assert.equal(answer.status, 'payment-evidenced', `restart ${restart}: ${shown(answer)}`);
    assertDeliveryStage(answer,w);
    assert.equal(w.createsAt(address), 1, 'one evidence CREATE');
    assert.equal(w.effects.signed.length, 2, 'signed anew once');
    assert.notEqual(w.signedCreate(address).hash, overtaken.hash, 'the applied CREATE is the new signature');
    assert.equal(w.node.transactionState(overtaken.hash), 'absent', 'the overtaken CREATE never lands');
    assert.equal((await p.claim(tx)).status, 'payment-evidenced');
    assert.equal(w.effects.signed.length, 2, 'once read back, never signed again');
    assert.equal(w.createsAt(address), 1);
  }
});

test('a journal that cannot read a kept CREATE\'s fate signs nothing anew: the claim stays held, and once the read answers the evidence is signed anew once and delivered', async (t) => {
  const w = await world(t);
  const p = await w.purchase(), tx = p.pay(), address = paymentAddress(p);
  w.faults.broadcast.push('drop');
  assert.equal((await p.claim(tx)).status, 'held');
  const overtaken = w.signedCreate(address);
  await w.purchase();
  assert.ok(w.node.accountNonce(w.sellerKey.address) > overtaken.content.nonce, 'another job\'s commitment landed above the kept nonce');
  w.faults.readAccountNonce.push('throw', 'throw');
  for (const claim of [1, 2]) {
    const held = await p.claim(tx);
    assert.ok(['held','payment-evidenced'].includes(held.status),shown(held));
    assert.equal(held.anchorOutcome, 'sent', `claim ${claim}`);
  }
  assert.equal(w.effects.signed.length, 1, 'nothing is signed anew while the fate is unread');
  assert.equal(new Set(w.effects.broadcast).size, 1, 'only the kept bytes are broadcast');
  assert.equal(w.createsAt(address), 0);
  let answer = { status: 'not-claimed' };
  for (let claim = 0; claim < 3 && answer.status !== 'payment-evidenced'; claim++) answer = await p.claim(tx);
  assert.equal(answer.status, 'payment-evidenced', shown(answer));
  assert.equal(w.effects.signed.length, 2, 'signed anew once');
  assert.equal(w.createsAt(address), 1);
  const work = (await w.retainedSession(p.jobId)).nativeEvidenceWork;
  assert.equal(work.journalVersion, 1, 'the owning journal decides supersession under its lock');
  assert.equal(work.anchorAnswer.txHash, w.signedCreate(address).hash);
  assert.equal(work.anchorOutcome, 'sent', 'the one new signature was sent');
});

// Another tool holding the seller's key landed its own CREATE at the payment
// address, of seller-signed evidence naming another transfer, in place of the
// journal's: the program at the address was not created by the CREATE the
// seller's journal keeps, so it is not this payment's evidence.
test('a different evidence CREATE keeps a delivered purchase open', async (t) => {
  const w = await world(t);
  const p = await w.purchase(), tx = p.pay(), address = paymentAddress(p);
  w.faults.broadcast.push('other');
  const answer = await p.claim(tx);
  assert.equal(answer.status, 'held', shown(answer));
  assert.equal(answer.reason, 'payment_evidence_differs');
  assert.equal(answer.delivery, undefined);
  assert.equal(w.createsAt(deliverableOf(p)), 1);
  assert.equal((await p.claim(tx)).status, 'held');
  await w.restart();
  const again = await p.claim(tx);
  assert.deepEqual([again.status, again.delivery], ['held', undefined], shown(again));
  assert.deepEqual(w.effects.signCreate, [address], 'a CREATE that is present is never sent again');
  assert.equal(w.effects.broadcast.length, 1);
});

// The SDK submits the candidate it prepared; the seller sends it only if it is
// still the exact report the producer answers for this job and settlement.
// With a schema the SDK's schema verifier compares it too; without one, the
// seller's check at submission is the only one.
// The producer is asked once per preparation: the bytes it answered then are
// the ones delivered, whatever it answers later, with one CREATE (the order is
// never stranded at delivery-rejection-unreconciled).
test('a producer that answers differently on every call is delivered once with the bytes it prepared, also after a restart', async (t) => {
  for (const schemaUrl of [true, false]) for (const restart of [false, true]) {
    let answers = 0;
    const w = await world(t, { schemaUrl, deliverableProducer: (input) => report({ body: [`TEST report, answer ${String(++answers).padStart(8, '0')}`] })(input) });
    const p = await w.purchase(), tx = p.pay(), deliverable = `dacs4:deliverable:${p.jobId}`, label = `schema ${schemaUrl}, restart ${restart}`;
    const done = await p.claim(tx);
    assert.equal(done.delivery?.status, 'delivery-ready', `${label}: ${shown(done)}`);
    assert.equal(core.sha256Hex(core.canonicalize(w.writtenAt(deliverable))), done.delivery.contentHash, label);
    if (restart) await w.restart();
    const again = await p.claim(tx);
    assert.equal(again.delivery?.status, 'delivery-ready', `${label}: ${shown(again)}`);
    assert.equal(again.delivery.contentHash, done.delivery.contentHash, label);
    assert.equal(w.createsAt(deliverable), 1, label);
    assert.equal(w.effects.deliverySubmit.length, 1, label);
  }
});

// A Deliverable CREATE the node refused is not on the chain, and once another write of the seller has taken its nonce it never will be:
// the paid order signs one replacement through the same seller-state check as the first send, instead of reading `rejected` for good.
for (const restart of [false, true]) {
  test(`a refused Deliverable CREATE whose nonce another write took is signed again once and delivered${restart ? ', across a restart of the host' : ''}`, async (t) => {
    const w = await world(t);
    const p = await w.purchase(), tx = p.pay(), deliverable = `dacs4:deliverable:${p.jobId}`;
    w.faults.deliverySubmit.push('refuse-broadcast');
    assert.equal((await p.claim(tx)).error, 'seller_unavailable');
    assert.notEqual((await p.claim(tx)).delivery?.status, 'delivery-ready', 'held while its nonce is free');
    assert.deepEqual(w.effects.deliverySubmit, [deliverable]);
    w.overtakeWallet();
    if (restart) await w.restart();
    const answer = await p.claim(tx);
    assert.equal(answer.delivery?.status, 'delivery-ready', shown(answer));
    assert.deepEqual(w.effects.deliverySubmit, [deliverable, deliverable], 'one new signature, for the replacement');
    assert.equal(w.createsAt(deliverable), 1);
    await w.restart();
    assert.equal((await p.claim(tx)).delivery?.status, 'delivery-ready');
    assert.equal(w.effects.deliverySubmit.length, 2, 'a delivered order signs nothing on a later restart');
    assert.equal(w.createsAt(deliverable), 1);
  });
}

test('a kept Deliverable CREATE another write of the wallet overtook is signed anew once, and the overtaken one never lands', async (t) => {
  const w = await world(t, { deliveryJournal: true });
  const p = await w.purchase(), tx = p.pay(), deliverable = `dacs4:deliverable:${p.jobId}`;
  w.faults.deliveryBroadcast.push('throw');
  assert.equal((await p.claim(tx)).error, 'seller_unavailable');
  const [overtaken] = w.effects.deliverySigned;
  w.overtakeWallet();
  const answer = await p.claim(tx);
  assert.equal(answer.delivery?.status, 'delivery-ready', shown(answer));
  assert.equal(w.effects.deliverySigned.length, 2, 'one new signature');
  assert.equal(w.node.transactionState(overtaken), 'absent', 'the overtaken CREATE did not execute');
  assert.equal(w.createsAt(deliverable), 1);
});
for (const restart of [false, true]) {
  test(`a refused evidence CREATE whose nonce another write took is published again once and delivered${restart ? ', across a restart of the host' : ''}`, async (t) => {
    const w = await world(t, { deliveryEvidenceEnabled: true });
    const p = await w.purchase(), address = evidenceAddress(p), tx = await evidenceRefusedAndOvertaken(w, p);
    if (restart) await w.restart();
    const answer = await p.claim(tx);
    assert.equal(answer.delivery?.status, 'delivered', shown(answer));
    assert.equal(publishedEvidence(w), 2, 'one new signature, for the replacement');
    assert.equal(w.createsAt(address), 1);
    await w.restart();
    assert.equal((await p.claim(tx)).delivery?.status, 'delivered');
    assert.equal(publishedEvidence(w), 2);
    assert.equal(w.createsAt(address), 1);
  });
}

for (const cut of ['submission', 'signature', 'resend']) {
  test(`delivery payment read at ${cut} holds the write until the transfer verifies`, async (t) => {
    const w = await world(t, { deliveryJournal: true });
    const p = await w.purchase(), tx = p.pay();
    const interrupt = () => { w.node.faults.transactionDown = (hash) => hash.toLowerCase().replace(/^0x/, '') === tx.toLowerCase().replace(/^0x/, ''); };
    if (cut === 'submission') w.faults.beforeDeliveryReconcile = interrupt;
    else if (cut === 'signature') w.faults.duringDeliverySign = interrupt;
    else {
      w.faults.deliveryBroadcast.push('throw');
      await p.claim(tx);
      w.restartWallet();
      await w.restart();
      w.faults.beforeDeliveryNonce = interrupt;
    }
    const answer = await p.claim(tx);
    assert.equal(answer.status, 'held', shown(answer));
    assert.equal(answer.reason, 'payment_readback_required');
    assert.equal(w.effects.deliveryBroadcast.length, cut === 'resend' ? 1 : 0);
    if (cut === 'submission') {
      const session = w.liveDurableSession(p.jobId);
      assert.equal(session.deliverySubmitted, undefined);
      assert.equal(session.deliverySentReport, undefined);
      assert.equal(w.effects.deliverySigned.length, 0);
    }
    w.node.faults.transactionDown = null;
    w.faults.beforeDeliveryReconcile = async () => {};
    w.faults.beforeDeliveryNonce = w.faults.duringDeliverySign = null;
    let done = await p.claim(tx);
    if (done.delivery?.status !== 'delivery-ready') done = await p.claim(tx);
    assert.equal(done.delivery?.status, 'delivery-ready', shown(done));
    assert.equal(w.effects.deliverySigned.length, 1);
    assert.equal(new Set(w.effects.deliveryBroadcast).size, 1);
    assert.equal(w.createsAt(paymentAddress(p)), 1);
    assert.equal(w.effects.signed.length, 1);
  });
}

for (const state of ['unsigned', 'sent', 'confirmed']) {
  test(`unmarked payment work stays evidence first from ${state}`, async (t) => {
    let available = true;
    const schemaUrl = 'urn:TEST:resume-schema';
    const w = await world(t, { deliverableExtension: { schemaUrl }, deliverySchemaVerifier: {
      schemaUrl, verify: () => available ? { disposition: 'valid' } : { disposition: 'indeterminate', reason: 'schema pending' },
    } });
    const p = await w.purchase(), tx = p.pay();
    available = false;
    if (state === 'unsigned') w.faults.signCreate.push('throw');
    if (state === 'sent') w.faults.broadcast.push('drop');
    await p.claim(tx);
    assert.equal(w.effects.deliverySubmit.length, 0);
    await w.editRetainedSession(p.jobId, (session) => {
      const work = session.nativeEvidenceWork;
      assert.equal(work.deliveryFirst, true);
      assert.equal(Boolean(work.nativeReceipt), state === 'confirmed');
      for (const key of ['deliveryFirst', 'deliveryEvidenceRequired', 'evidenceDue', 'auditSource']) delete work[key];
      session.phaseResults.length = p.payout.phaseIndex;
    });
    available = true;
    const observed = [];
    w.faults.beforeDeliverySubmit = () => observed.push(w.createsAt(paymentAddress(p)));
    const done = await p.claim(tx);
    assert.equal(done.delivery?.status, 'delivery-ready', shown(done));
    assert.deepEqual(observed, [1]);
    assert.equal(w.liveDurableSession(p.jobId).nativeEvidenceWork.deliveryFirst, undefined);
    assert.equal(w.effects.signed.length, 1);
    assert.equal(w.createsAt(deliverableOf(p)), 1);
  });
}
