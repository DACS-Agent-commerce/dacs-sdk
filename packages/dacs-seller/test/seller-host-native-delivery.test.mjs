import { onWindowDeployment } from './helpers/order-deployment.mjs';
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
import { unprovedNativeSends } from '../../../test/helpers/unproved-native-sends.mjs';
import { nativeSendEdits } from '../../../test/helpers/node-transaction-answer.mjs';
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
import { journalStore, reserveEffect } from '../../../dist/wire/journal.js';
import { completeWireEffect } from '@kynesyslabs/dacs/wire';
import { sellerStoreInternals } from '../src/dacs/seller-transport-auth.mjs';
import { KIT_TP1_VET_MODE } from './helpers/seller-vet-mode.mjs';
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
import { demToOs, identityFor } from './helpers/party-identity.mjs';
import { contestSettlement, refusedForAnotherOrder } from './helpers/settlement-contest.mjs';
import { createTalkStore } from '../src/dacs/negotiation/store.mjs';
import { binding as talkBinding, request as talkRequest } from './helpers/negotiation-places.mjs';
import { initial as initialTalk } from './helpers/negotiation-store.mjs';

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

function key(tag){const wallet=testWallet(tag);return{...wallet,sign:wallet.signBytes,signWallet:message=>'0x'+wallet.signBytes(Buffer.from(message)).toString('hex')};}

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
      if (call.message === 'getTxByHash' && response?.content?.type === 'native') faults.paymentReply?.(response.content);
      return answer(200, response === undefined ? { result: 400, response: 'unknown method' }
        : { result: 200, response, ...(call.message === 'getTransactionStatus' ? { require_reply: false, extra: null } : {}) });
    }
    return answer(404, { error: 'not found' });
  };
  // The buyer's native DEM transfer.
  const pay = ({ from, to, amountOs }, change) => {
    const nonce=(nonces.get(from)??0)+1;nonces.set(from,nonce);
    const content = { type: 'native', from, to, amount: amountOs, data: ['native', { nativeOperation: 'send', args: [to, amountOs] }], nonce, timestamp: NOW,
      transaction_fee: { network_fee: '1000000000', rpc_fee: '0', additional_fee: '0', rpc_address: null }, from_ed25519_address: from,
      gcr_edits: nativeSendEdits({ payer: from, payee: to, amount: amountOs }) };
    change?.(content);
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
  const startHost = options => onWindowDeployment(hostModule.startSellerHost, options);
  const sellerKey = key(17), buyerKey = key(12), now = NOW, steward = railSteward(), node = demosNode(() => clock(), buyerKey);
  // The host's and the buyer client's clock: wall time, never behind the
  // node's latest block (the node stamps its blocks at least 2 s apart, so
  // they can run ahead of wall time). `advance` moves it and the counter that
  // stands in for the monotonic clock (this base has none) by the same amount.
  let advancedMs = 0, wallTime = NOW;
  const clock = () => Math.max(wallTime, node.latestBlockMs());
  const advance = (milliseconds) => { wallTime = clock() + milliseconds; advancedMs += milliseconds; };
  const admission = createSessionAdmissionFixture({ seller: sellerKey, buyer: buyerKey,now:clock });
  const draft = seller.buildListingDraft({ identityBundle: identityFor(sellerKey, now - 1000, 'host-native-delivery'), displayName: 'Native host seller', publicEndpoint: 'https://seller.invalid',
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
      pay: change => node.pay({ from: buyerKey.address, to: payout.payeeAddress, amountOs }, change),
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
  return { wire: () => hostWire, node, effects, faults, hostFetch, purchase, restart, restartWallet, passConfirmationWait, replaceWallet, replaceDeliveryWallet, openDeliveryJournal, overtakeWallet, deliveryWallet: () => deliveryJournalWallet, retainedSession, liveDurableSession, crashMidClaim, cutClaim, endFinishCut, beforeRetry: retrySeam.beforeRetry, startShipped, evidenceConsumer, openJournal, walletJournal: () => journal,
    host: () => host, capabilities, dataDirectory, loseJobLock, contestSettlementOf, createsAt, signedCreate, writtenAt, sellerKey, buyerKey, listing, rails, otherRail: () => railSteward().railAuthority(), agentFor, signedClaim, refreshPayment, wireState, advance, editRetainedSession,
    unguardedCapability: () => deliveryCapability(false), useGuardedDelivery: (guarded) => { guardedStart = guarded; },
    useDeliveryJournal: (on) => { journalInUse = on; } };
}

const paymentAddress = (p) => core.paymentEvidenceAddress(p.jobId, p.payout.railId, p.payout.phaseIndex);
const shown = (answer) => JSON.stringify(answer);

hostJobCapacityTests(world, { twoSided: false });

// A host must refuse presence before any Agreement signature or payment effect.
for (const placement of ['required', 'oneOf']) {
  const member = { scheme: 'did', verificationRequired: false };
  const buyerRequirement = { requirementVersion: '1', required: placement === 'required' ? [member] : [],
    ...(placement === 'oneOf' ? { oneOf: [[member]] } : {}), preferredPresentation: 'any' };
  for (const deliveryEvidenceEnabled of [false, true]) test(`presence-only ${placement} purchase is refused before and after restart with evidence ${deliveryEvidenceEnabled}`, async t => {
    const w = await world(t, { buyerRequirement, deliveryEvidenceEnabled });
    for (let attempt = 0; attempt < 2; attempt++) {
      const answer = await w.purchase({ expectSigned: false });
      assert.equal(answer.disposition, 'rejected');
      assert.equal(answer.contribution, undefined);
      assert.match(answer.reason, /core delivery cannot finalize presence-only/);
      assert.equal(w.effects.componentSigns.filter(bytes => bytes.startsWith('dacs-payee-bound-agreement:v1:')).length, 0);
      assert.equal(w.effects.deliverySubmit.length, 0);
      assert.equal(w.effects.published.length, 0);
      assert.equal(w.effects.broadcast.length, 0);
      await w.restart();
    }
  });
}

for (const [label, change] of unprovedNativeSends) {
  test(`a signed transfer with ${label} leaves the claim open without evidence or delivery`, async t => {
    const w = await world(t), p = await w.purchase(), tx = p.pay(change);
    for (const restart of [false, true]) {
      if (restart) await w.restart();
      const answer = await p.claim(tx);
      assert.equal(answer.status, 'indeterminate', shown(answer));
      assert.deepEqual(signedEvidence(w), []);
      assert.equal(w.createsAt(paymentAddress(p)), 0);
      assert.deepEqual(w.effects.deliverySubmit, []);
    }
  });

  // Changing signed edits changes the hash. A bad reply about a real payment
  // can heal at the same hash only when the node returns the original body.
  for (const restart of [false, true]) test(`a reply with ${label} heals at the same hash (restart=${restart})`, async t => {
    const w = await world(t), p = await w.purchase(), tx = p.pay();
    w.node.faults.paymentReply = change;
    const open = await p.claim(tx);
    assert.equal(open.status, 'indeterminate', shown(open));
    assert.deepEqual(signedEvidence(w), []);
    assert.equal(w.createsAt(paymentAddress(p)), 0);
    assert.deepEqual(w.effects.deliverySubmit, []);
    if (restart) await w.restart();
    w.node.faults.paymentReply = null;
    const done = await p.claim(tx);
    assert.equal(done.status, 'payment-evidenced', shown(done));
    assertDeliveryStage(done, w);
    assert.equal((await p.claim(tx)).status, 'payment-evidenced');
    assert.equal(w.createsAt(paymentAddress(p)), 1);
    assert.equal(w.effects.deliverySubmit.length, 1);
    assert.equal(w.node.accountNonce(w.buyerKey.address), 1);
  });
}

test('the host takes a native payment to anchored, read-back payment evidence and hands the order to delivery; the confirmed anchor is never sent again', async (t) => {
  const w = await world(t);
  const p = await w.purchase(), tx = p.pay(), address = paymentAddress(p);
  const answer = await p.claim(tx);
  assert.equal(answer.status, 'payment-evidenced', shown(answer));
  assert.equal(answer.evidenceAddress, address);
  assert.deepEqual([answer.finality, Object.hasOwn(answer, 'anchorAttempt')], ['one-node-included-view-not-independent', false]);
  assertDeliveryStage(answer,w);
  // The evidence CREATE reads back as this payment's seller-signed SettlementEvidence.
  const read = await w.node.reader.read(address, { expectedWriter: w.sellerKey.claim, expectedArtifactKind: 'SettlementEvidence', signedProjection: answer.signedProjection });
  assert.equal(read.status, 'present');
  assert.equal(core.contentHash(read.artifact), answer.evidenceHash);
  assert.equal(read.artifact.jobId, p.jobId);
  assert.deepEqual(read.artifact.paymentTxRefs.map((ref) => ref.txHash), [tx]);
  assert.deepEqual(w.effects.signCreate, [address]);
  // While the delivery is not final, each claim runs the retained work again,
  // also on a restarted host: it reads the confirmed anchor back and sends nothing.
  assert.equal((await p.claim(tx)).status, 'payment-evidenced');
  await w.restart();
  assert.equal((await p.claim(tx)).status, 'payment-evidenced');
  assert.deepEqual(w.effects.signCreate, [address], 'a confirmed anchor is not signed again');
  assert.equal(w.effects.broadcast.length, 1, 'nor sent again');
  assert.equal(w.createsAt(address), 1);
});

test('a commitment CREATE through agent.commit passes the job pass\'s current-authorization check, which binds the Agreement hash', async (t) => {
  const w = await world(t);
  w.faults.runPassCheck = true;
  const p = await w.purchase();
  assert.deepEqual(w.effects.published.filter((kind) => kind === 'FinalityCommitmentRecord'), ['FinalityCommitmentRecord']);
  assert.equal((await p.client().commit(p.jobId)).status, 'committed');
});

test('an anchor whose answer was lost after the write is read back, not sent again', async (t) => {
  const w = await world(t);
  const p = await w.purchase(), tx = p.pay(), address = paymentAddress(p);
  w.faults.broadcast.push('lost');
  const answer = await p.claim(tx);
  assert.equal(answer.status, 'payment-evidenced', shown(answer));
  assert.equal((await p.claim(tx)).status, 'payment-evidenced');
  assert.deepEqual(w.effects.signCreate, [address]);
  assert.equal(w.effects.broadcast.length, 1);
  assert.equal(w.createsAt(address), 1);
});

test('an indeterminate readback sends nothing: the anchor is sent again only on a proven absence', async (t) => {
  const w = await world(t);
  const p = await w.purchase(), tx = p.pay(), address = paymentAddress(p);
  w.faults.signCreate.push('throw');
  assert.equal((await p.claim(tx)).status, 'held');
  w.node.faults.indexDown = (programName) => programName === core.logicalToStorageProgramName(address);
  const unknown = await p.claim(tx);
  assert.equal(unknown.status, 'held', shown(unknown));
  assert.equal(unknown.readback, 'indeterminate');
  assert.deepEqual(w.effects.signCreate, [address], 'nothing is asked or sent while the readback is unknown');
  w.node.faults.indexDown = () => false;
  assert.equal((await p.claim(tx)).status, 'payment-evidenced');
  assert.deepEqual(w.effects.signCreate, [address, address]);
  assert.equal(w.effects.signed.length, 1);
  assert.equal(w.createsAt(address), 1);
});

test('a confirmed anchor is not sent again when the node later shows no program of it', async (t) => {
  const w = await world(t);
  const p = await w.purchase(), tx = p.pay(), address = paymentAddress(p);
  assert.equal((await p.claim(tx)).status, 'payment-evidenced');
  w.node.faults.programGone = (programName) => programName === core.logicalToStorageProgramName(address);
  await p.claim(tx);
  w.node.faults.programGone = () => false;
  assert.equal((await p.claim(tx)).status, 'payment-evidenced');
  assert.deepEqual(w.effects.signCreate, [address]);
  assert.equal(w.effects.broadcast.length, 1);
  assert.equal(w.createsAt(address), 1);
});

// DACS-4 PC-7(b) is write-once and a name-index miss is no proof of absence
// (CORE §5.1): the node answers its name search only for programs already
// applied in a block and, besides a nonce its writer's account has reached,
// rejects only an existing storage address, which is nonce-derived, so a
// second CREATE under the same name lands. An anchor that was sent (or whose
// answer was lost) and does not read back yet is waited for: the journal
// broadcasts the same signed bytes again and nothing is signed anew.
for (const [label, fault] of [['an anchor the wallet sent', undefined], ['an anchor whose answer was lost after the write', 'lost']]) {
  test(`${label} is not sent again while the node shows no program of it: one CREATE (DACS-4 PC-7(b) write-once)`, async (t) => {
    const w = await world(t);
    const p = await w.purchase(), tx = p.pay(), address = paymentAddress(p), name = core.logicalToStorageProgramName(address);
    w.node.faults.programGone = (programName) => programName === name;
    if (fault) w.faults.broadcast.push(fault);
    for (const claim of [1, 2, 3]) {
      const held = await p.claim(tx);
      assert.deepEqual([held.status, held.readback], ['held', 'indeterminate'], shown(held));
      if (!fault) assert.equal(held.anchorOutcome, 'sent');
      else if (claim === 1) {
        assert.equal(held.anchorOutcome, 'unknown', 'a write whose answer was lost is not told as unsent');
        assert.match(held.anchorError.message, /broadcast answer lost/, 'the lost answer is named');
      }
    }
    await w.restart();
    assert.equal((await p.claim(tx)).status, 'held', 'restart preserves the one CREATE');
    assert.deepEqual(w.effects.signCreate, [address], 'the wallet is asked to sign once');
    assert.equal(new Set(w.effects.broadcast).size, 1, 'every broadcast is the same signed bytes');
    assert.equal(w.createsAt(address), 1, 'one CREATE at the payment address');
    // The node catches up: the one CREATE reads back and the order goes on.
    w.node.faults.programGone = () => false;
    const answer = await p.claim(tx);
    assert.equal(answer.status, 'payment-evidenced', shown(answer));
    assertDeliveryStage(answer,w);
    assert.deepEqual(w.effects.signCreate, [address]);
    assert.equal(w.createsAt(address), 1);
  });
}

test('the host does not start without the wallet\'s journal question: a paid order whose anchor outcome is unknown would have no way on', async (t) => {
  await assert.rejects(world(t, { reconcile: false }), { name: 'TypeError', message: /requires reconcilePaymentEvidence$/ });
});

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

test('the host takes the evidence anchor and its reconciliation only from one wallet journal: a scripted \'refused\' or \'unsigned\' answer cannot authorize a second signature', async (t) => {
  const w = await world(t);
  const journal = w.walletJournal(), other = w.openJournal('other-journal.sqlite');
  t.after(() => other.close());
  const refused = async () => ({ status: 'refused', reason: 'TEST a wallet that says it sent nothing' });
  const unsigned = async () => ({ status: 'unsigned', reason: 'TEST a wallet that says nothing can land' });
  for (const [label, nativeAnchor, reconcilePaymentEvidence] of [['a scripted anchor and reconciliation', refused, unsigned],
    ['the journal\'s anchor with a scripted reconciliation', journal.anchorEvidence, unsigned], ['a scripted anchor with the journal\'s reconciliation', refused, journal.reconcilePaymentEvidence],
    ['the anchor and the reconciliation of two journals', journal.anchorEvidence, other.reconcilePaymentEvidence], ['the reconciliation as the anchor', journal.reconcilePaymentEvidence, journal.reconcilePaymentEvidence]]) {
    await assert.rejects(w.startShipped({ dataDirectory: unheldDirectory(t), nativePaymentEvidence: w.evidenceConsumer(nativeAnchor), reconcilePaymentEvidence }),
      { name: 'TypeError', message: /only from one createPaymentEvidenceWalletJournal/ }, label);
  }
  // The running host's own journal still takes the order to delivery, signed once.
  const p = await w.purchase(), tx = p.pay(), address = paymentAddress(p);
  assert.equal((await p.claim(tx)).status, 'payment-evidenced');
  assert.equal(w.effects.signed.length, 1);
  assert.equal(w.createsAt(address), 1);
});

// DACS-4 PC-7(b): after the evidence checkpoint the agent's retained work
// decides what a retry may send. A readback that fails on the buyer's retry
// (the node's name index answers 503 once) is a held answer with its cause,
// never an uncertain effect that only a read-only reconciliation can reach.
test('a readback outage on the buyer\'s retry keeps the paid order a retry: once the node answers, the evidence is anchored once and the order is delivered, also across a restart', async (t) => {
  for (const [label, kind, fault, restart] of [['signing threw', 'signCreate', 'throw', false], ['a dropped broadcast, across a restart', 'broadcast', 'drop', true]]) {
    const w = await world(t);
    const p = await w.purchase(), tx = p.pay(), address = paymentAddress(p);
    w.faults[kind].push(fault);
    assert.equal((await p.claim(tx)).status, 'held', label);
    let outage = 1;
    w.node.faults.indexDown = query => query !== core.logicalToStorageProgramName(`dacs3:commit:${p.jobId}`) && outage-- > 0;
    const down = await p.claim(tx);
    assert.equal(down.status, 'held', `${label}: ${shown(down)}`);
    assert.equal(down.readback, 'indeterminate', label);
    assert.match(down.reason, /^(seller-commitment-readback-unavailable: |SR-2 observation unavailable: )/, `${label}: the cause is kept`);
    assert.equal(typeof down.nativeReadCode, 'string', label);
    if (restart) await w.restart();
    w.passConfirmationWait();
    let answer = down;
    for (let claim = 0; claim < 3 && answer.status !== 'payment-evidenced'; claim++) answer = await p.claim(tx);
    assert.equal(answer.status, 'payment-evidenced', `${label}, restart ${restart}: ${shown(answer)}`);
    assertDeliveryStage(answer,w);
    assert.equal(w.createsAt(address), 1, `${label}: one CREATE`);
    assert.equal(w.effects.signed.length, 1, `${label}: signed once`);
  }
});

// The same, after a crash: a host that died during a payment claim
// leaves the claim reserved and never finished in its transport journal. The
// restarted host runs the retained work again through reconciliation (read
// back first; the journal decides any resend), never sends twice, and hands
// the claim back to the ordinary retry until the order is delivered.
test('a payment claim a crash left reserved and unfinished is not stranded: the restarted host runs the retained work again, anchors once and delivers', async (t) => {
  for (const [label, kind, fault] of [['signing threw', 'signCreate', 'throw'], ['the broadcast was dropped', 'broadcast', 'drop']]) {
    const w = await world(t);
    const p = await w.purchase(), tx = p.pay(), address = paymentAddress(p);
    w.faults[kind].push(fault);
    assert.equal((await p.claim(tx)).status, 'held', label);
    await w.crashMidClaim(p, tx);
    w.beforeRetry();
    w.passConfirmationWait();
    let answer = { status: 'not-claimed' };
    for (let claim = 0; claim < 3 && answer.status !== 'payment-evidenced'; claim++) answer = await p.claim(tx);
    assert.equal(answer.status, 'payment-evidenced', `${label}: ${shown(answer)}`);
    assertDeliveryStage(answer,w);
    assert.equal(w.createsAt(address), 1, `${label}: one CREATE`);
    assert.equal(w.effects.signed.length, 1, `${label}: signed once`);
    assert.equal(new Set(w.effects.broadcast).size, 1, `${label}: every broadcast is the same signed bytes`);
    assert.equal((await p.claim(tx)).status, 'payment-evidenced', `${label}: the delivered order answers again`);
    assert.equal(w.createsAt(address), 1);
  }
});

test('a paid outside buyer recovers an uncertain payment after access closes and restart, with one signed evidence CREATE', async (t) => {
  // The job-bound buyer lookup is world's own: open admission admits the
  // proposal, and every later operation joins the job's retained buyer.
  const paidJobs = new Set();
  const access = { openBuyerAccess: true, custodyBuyer: key().claim, paymentObserved: jobId => paidJobs.has(jobId) };
  const w = await world(t, { buyerAccessOptions: access });
  const p = await w.purchase(), tx = p.pay(), address = paymentAddress(p);
  w.faults.broadcast.push('drop');
  assert.equal((await p.claim(tx)).status, 'held');
  const retained = await w.retainedSession(p.jobId);
  assert.equal(retained.nativeEvidenceWork.txHash, tx, 'the seller verified this payment before closure');
  paidJobs.add(p.jobId); // The operator's trusted job-scoped paid observation.
  access.openBuyerAccess = false;
  w.restartWallet();
  await w.crashMidClaim(p, tx);
  w.beforeRetry();
  w.passConfirmationWait();
  assert.equal(w.capabilities().buyerAccess.allowsWallet(w.buyerKey.address), false);
  const signed = await w.signedClaim(p, tx);
  const response = await w.hostFetch(`${w.host().url}/dacs/v1/payments`, { method: 'POST',
    headers: { 'content-type': 'application/json', [DACS_SELLER_HTTP_HEADER]: signed.header }, body: signed.rawBody });
  const pending = await response.json();
  assert.equal(response.status, 200, shown(pending));
  assert.equal(pending.status, 'payment-evidenced', 'the rebroadcast is read back on this retry');
  assert.equal(pending.delivery?.status, 'delivery-ready', shown(pending.delivery));
  const answer = await p.claim(tx);
  assert.equal(answer.status, 'payment-evidenced', shown(answer));
  assert.equal(answer.delivery?.status, 'delivery-ready', shown(answer));
  const again = await p.claim(tx);
  assert.equal(again.delivery?.status, 'delivery-ready', shown(again));
  assert.equal(again.evidenceHash, answer.evidenceHash);
  assert.deepEqual(w.effects.signCreate, [address], 'one signature, including before the crash');
  assert.equal(w.createsAt(address), 1);
  assert.equal(new Set(w.effects.broadcast).size, 1, 'all broadcasts use the retained signed bytes');
});

test('closed-access recovery uses paid-job authority for reconcile and resume; unpaid outsiders only inspect issued unknown writes', async (t) => {
  for (const paid of [true, false]) {
    const paidJobs = new Set();
    const access = { openBuyerAccess: true, custodyBuyer: key().claim, paymentObserved: jobId => paidJobs.has(jobId) };
    const w = await world(t, { buyerAccessOptions: access });
    const p = await w.purchase(), tx = paid ? p.pay() : core.sha256Hex('TEST-unpaid-claim'), address = paymentAddress(p);
    if (paid) {
      w.faults.signCreate.push('throw');
      assert.equal((await p.claim(tx)).status, 'held');
      paidJobs.add(p.jobId);
    }
    access.openBuyerAccess = false;
    let reads = 0;
    const unknown = { status: 'TEST-issued-unknown-readback' };
    let issued = unknown;
    const recovery = await w.agentFor({ readIssued: async (jobId, options) => {
      assert.equal(jobId, p.jobId); assert.deepEqual(options, { unknownOnly: true }); reads++; return issued;
    } });
    try {
      const result = await recovery.reconcile({ jobId: p.jobId });
      if (paid) {
        assert.notDeepEqual(result, unknown);
        const resumed = await recovery.resume({ jobId: p.jobId });
        assert.equal(resumed.delivery?.status, 'delivery-ready', shown(resumed));
        assert.equal(reads, 0, 'paid recovery bypasses the unpaid read-only exception');
        assert.deepEqual(w.effects.signCreate, [address, address], 'the first call threw before signing');
        assert.equal(w.effects.signed.length, 1);
        assert.equal(w.createsAt(address), 1);
      } else {
        const signedUnknown = await w.signedClaim(p, tx), signedClosed = await w.signedClaim(p, tx);
        const before = clone(w.effects), searches = [...w.node.searches];
        assert.deepEqual(result, unknown);
        assert.deepEqual(await recovery.resume({ jobId: p.jobId }), unknown);
        assert.equal((await recovery.reconcileTransport(signedUnknown)).disposition, 'indeterminate');
        assert.equal(reads, 3, 'only issued unknown writes are inspected');
        issued = null;
        await assert.rejects(recovery.reconcile({ jobId: p.jobId }), { code: 'buyer_access_closed' });
        await assert.rejects(recovery.resume({ jobId: p.jobId }), { code: 'buyer_access_closed' });
        const held = await recovery.reconcileTransport(signedClosed);
        assert.equal(held.disposition, 'indeterminate');
        assert.match(held.reason, /buyer_access_closed; no unknown issued write/);
        assert.equal(reads, 6);
        assert.deepEqual(w.node.searches, searches, 'no native read outside the issued-write exception');
        assert.deepEqual(w.effects, before, 'no new seller effects for an unpaid outside buyer');
        assert.equal(w.effects.signed.length, 0);
        assert.equal(w.createsAt(address), 0);
      }
    } finally { recovery.close(); }
  }
});

// The same before the evidence checkpoint: a host that died during the
// buyer's first payment claim, before the agent retained any work, sent
// nothing (everything before the checkpoint is free of external effects and
// replay-idempotent). The restarted host runs that claim again from its start
// through reconciliation and hands it back to the ordinary retry: the paid
// order is anchored once and delivered, and a repeated claim answers the same.
test('a crash during the first payment claim, before any work is retained, does not strand the paid order: the restarted host runs the claim again, anchors once and delivers', async (t) => {
  const w = await world(t);
  const p = await w.purchase(), tx = p.pay(), address = paymentAddress(p);
  await w.crashMidClaim(p, tx);
  assert.equal((await w.retainedSession(p.jobId)).nativeEvidenceWork, undefined, 'no work was retained before the crash');
  await w.restart();
  w.beforeRetry();
  let answer = { status: 'not-claimed' };
  for (let claim = 0; claim < 3 && answer.status !== 'payment-evidenced'; claim++) answer = await p.claim(tx);
  assert.equal(answer.status, 'payment-evidenced', shown(answer));
  assertDeliveryStage(answer,w);
  assert.equal(w.createsAt(address), 1, 'one CREATE');
  assert.equal(w.effects.signed.length, 1, 'signed once');
  const again = await p.claim(tx);
  assert.equal(again.status, 'payment-evidenced', 'the repeated claim answers the same');
  assert.equal(again.evidenceHash, answer.evidenceHash);
  assert.equal(w.createsAt(address), 1);
  assert.equal(w.effects.signed.length, 1);
});

// DACS-4 PC-7(b) with the package's own wallet journal: the exact signed
// CREATE is kept before it is broadcast, so after a throw before signing, a
// dropped broadcast or a lost answer, and a restart of both the host and the
// wallet, the order is delivered with one CREATE, signed once, and every
// broadcast carries the same signed bytes.
test('the shipped wallet journal takes a paid order to delivery with one CREATE after a throw before signing, a dropped broadcast or a lost answer, across a restart of the host and the wallet', async (t) => {
  for (const [label, kind, fault] of [['signing threw', 'signCreate', 'throw'], ['the broadcast was dropped', 'broadcast', 'drop'], ['the broadcast answer was lost', 'broadcast', 'lost']]) {
    const w = await world(t);
    const p = await w.purchase(), tx = p.pay(), address = paymentAddress(p);
    w.faults[kind].push(fault);
    const first = await p.claim(tx);
    if (fault !== 'lost') assert.equal(first.status, 'held', `${label}: ${shown(first)}`);
    w.restartWallet();
    await w.restart();
    w.passConfirmationWait();
    let answer = first;
    for (let claim = 0; claim < 3 && answer.status !== 'payment-evidenced'; claim++) answer = await p.claim(tx);
    assert.equal(answer.status, 'payment-evidenced', `${label}: ${shown(answer)}`);
    assertDeliveryStage(answer,w);
    assert.equal(w.createsAt(address), 1, `${label}: one CREATE`);
    assert.equal(w.effects.signed.length, 1, `${label}: signed once`);
    assert.equal(new Set(w.effects.broadcast).size, 1, `${label}: every broadcast is the same signed bytes`);
  }
});

// DACS-4 PC-7(b) with the shipped journal when the kept CREATE's broadcast was
// dropped and another job's commitment, a later write of the same seller
// wallet, landed above its nonce. That holds the claim: nothing is signed or
// sent. Once the chain proves that this very CREATE can never be executed, the
// same evidence is signed anew once: one evidence CREATE, and the order is delivered.
test('the shipped wallet journal holds an evidence CREATE whose nonce another write of the seller wallet used, and signs it anew, once, after the chain proves it over: one CREATE and delivery, also across a restart of the host and the wallet', async (t) => {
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
    for (const claim of [1, 2]) {
      const waiting = await p.claim(tx);
      assert.deepEqual([waiting.status, waiting.anchorError?.code, waiting.delivery], ['held', 'wallet_journal_conflict', undefined], `restart ${restart}, claim ${claim}: ${shown(waiting)}`);
    }
    assert.equal(w.effects.signed.length, 1, 'a used nonce signs nothing anew');
    assert.equal(w.effects.broadcast.length, 1, 'and sends nothing');
    w.node.proveOver(overtaken.hash);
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

// DACS-4 PC-7(b): the anchor retry catches up, idempotent on the payment
// address. An attempt that was sent or whose outcome is unknown and does not
// read back is resolved by the wallet's own journal (reconcilePaymentEvidence):
// only 'unsigned' lets the same evidence be anchored again; a rebroadcast of
// the one signed transaction is waited for. A throw from the wallet is not a
// refusal: the anchor's own answer never lets it be sent again.
test('a wallet that threw before signing is asked its journal: nothing signed, so the same evidence is sent once more and the order is delivered, also after a restart', async (t) => {
  for (const restart of [false, true]) {
    const w = await world(t);
    const p = await w.purchase(), tx = p.pay(), address = paymentAddress(p);
    w.faults.signCreate.push('throw');
    const held = await p.claim(tx);
    assert.equal(held.status, 'held', shown(held));
    assert.equal(w.createsAt(address), 0, 'a thrown signing call has no landed CREATE');
    assert.equal(held.anchorError?.code, 'TEST-wallet-failed', 'the wallet error keeps its cause');
    assert.equal(held.readback, 'indeterminate', 'the first claim only reads back');
    assert.deepEqual(w.effects.signCreate, [address]);
    if (restart) await w.restart();
    const answer = await p.claim(tx);
    assert.equal(answer.status, 'payment-evidenced', shown(answer));
    assertDeliveryStage(answer,w);
    assert.deepEqual(w.effects.signCreate, [address, address], 'asked again once, after the journal proved nothing signed');
    assert.equal(w.effects.signed.length, 1, 'signed once');
    assert.equal(w.createsAt(address), 1, 'one CREATE');
    assert.equal((await p.claim(tx)).status, 'payment-evidenced');
    assert.equal(w.effects.signCreate.length, 2, 'once read back, never sent again');
  }
});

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

test('a sent anchor the node dropped is broadcast again as the same signed transaction, never signed anew: one CREATE, then delivery', async (t) => {
  const w = await world(t);
  const p = await w.purchase(), tx = p.pay(), address = paymentAddress(p);
  w.faults.broadcast.push('drop');
  const held = await p.claim(tx);
  assert.equal(held.status, 'held', shown(held));
  assert.equal(held.anchorOutcome, 'sent');
  assert.equal(w.createsAt(address), 0, 'the node did not apply it');
  const signed = w.signedCreate(address);
  await w.restart();
  await waitForDroppedAnchor(w, p, tx, signed);
  const pending = await p.claim(tx);
  assert.equal(pending.status, 'payment-evidenced', 'the retained CREATE is freshly authenticated after broadcast');
  assertDeliveryStage(pending, w);
  assert.equal(w.effects.broadcast.length, 2, 'the journal broadcast it again');
  assert.equal(w.createsAt(address), 1, 'the same signed CREATE landed');
  assert.deepEqual(w.signedCreate(address), signed, 'the exact signed bytes, not a new transaction');
  const answer = await p.claim(tx);
  assert.equal(answer.status, 'payment-evidenced', shown(answer));
  assert.deepEqual(w.effects.signCreate, [address], 'the wallet is asked to sign once');
  assert.equal(new Set(w.effects.broadcast).size, 1, 'every broadcast is the same signed bytes');
  assert.equal(w.createsAt(address), 1);
  assertDeliveryStage(answer, w);
});


// Payment evidence signed over the hash alone that is in no block when the fork activates: a block up to the activation height + 50
// may still hold it, so it is neither sent again nor replaced, and the buyer is told that the claim is held, not that it is rejected.
// `faults.plainWalletReads`: the wallet's reads name no block, as the shipped payment evidence adapter answers.
for (const [name, plain] of [['prove it absent only through a block of the activation window', false], ['name no block', true]]) {
  test(`payment evidence signed before the fork activates and in no block is held, not rejected, while the wallet's reads ${name}`, async (t) => {
    const w = await world(t);
    const p = await w.purchase(), tx = p.pay(), address = paymentAddress(p);
    w.faults.broadcast.push('drop');
    assert.equal((await p.claim(tx)).status, 'held');
    const signed = w.signedCreate(address);
    w.faults.plainWalletReads = plain;
    // The buyer's transfer is in a block before the activation, where a signature over the hash alone is the valid form.
    w.node.otherBlock();
    w.node.faults.networkInfo = { forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight: w.node.blockHeight() } }, chainId: 7 };
    for (const restart of [false, true]) {
      if (restart) { w.restartWallet(); await w.restart(); }
      const held = await p.claim(tx);
      assert.equal(held.status, 'held', shown(held));
      assert.equal(held.anchorError?.code, 'wallet_journal_conflict', shown(held));
      assert.equal(held.anchorOutcome, 'sent');
      assert.equal(held.delivery, undefined, 'nothing is delivered on it');
    }
    assert.deepEqual(w.effects.signCreate, [address], 'nothing is signed again');
    assert.equal(w.effects.broadcast.length, 1, 'nothing is sent again');
    assert.deepEqual(w.signedCreate(address), signed);
    assert.equal(w.createsAt(address), 0);
  });
}

test('a journal that cannot read a kept CREATE\'s fate signs nothing anew: the claim stays held, also once the read answers that its nonce is used, and after the chain proves it over the evidence is signed anew once and delivered', async (t) => {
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
  const used = await p.claim(tx);
  assert.deepEqual([used.status, used.anchorError?.code], ['held', 'wallet_journal_conflict'], shown(used));
  assert.equal(w.effects.signed.length, 1, 'a used nonce signs nothing anew');
  w.node.proveOver(overtaken.hash);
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

// The kept CREATE's fate is read before a successor is signed. Credit lost to a contest
// of the settlement during that read signs nothing and broadcasts nothing.
test('settlement credit lost while the wallet reads the account nonce signs no successor and keeps the claim held', async (t) => {
  const w = await world(t);
  const p = await w.purchase(), tx = p.pay(), address = paymentAddress(p);
  w.faults.broadcast.push('drop');
  assert.equal((await p.claim(tx)).status, 'held');
  await w.purchase();
  // The chain proves the kept CREATE over, so only the lost credit stops a successor.
  w.node.proveOver(w.signedCreate(address).hash);
  let contested = null;
  w.faults.readAccountNonce.push(async () => { contested = w.contestSettlementOf(p.jobId); });
  const answer = await p.claim(tx);
  assert.equal(contested?.contested, true, 'the settlement was contested during the nonce read');
  assert.notEqual(answer.status, 'payment-evidenced', shown(answer));
  assert.equal(w.effects.signed.length, 1, 'no successor is signed once the credit is contested');
  assert.equal(new Set(w.effects.broadcast).size, 1, 'only the kept bytes were ever broadcast');
  assert.equal(w.createsAt(address), 0);
});

test('a transfer that stops verifying while the wallet reads the account nonce sends no payment evidence', async (t) => {
  const w = await world(t);
  const p = await w.purchase(), tx = p.pay(), address = paymentAddress(p), plain = (hash) => String(hash).toLowerCase().replace(/^0x/, '');
  w.faults.broadcast.push('drop');
  assert.equal((await p.claim(tx)).status, 'held');
  assert.equal(w.effects.broadcast.length, 1);
  let stopped = false;
  w.faults.readAccountNonce.push(async () => { stopped = true; w.node.faults.transactionDown = (hash) => plain(hash) === plain(tx); });
  const answer = await p.claim(tx);
  assert.ok(stopped, 'the wallet read the account nonce after the transfer was verified');
  assert.equal(answer.status, 'held', shown(answer));
  assert.equal(answer.anchorError?.code, 'outcome_unknown', shown(answer));
  assert.equal(w.effects.broadcast.length, 1, `no payment evidence is sent once the transfer no longer verifies; the claim answered ${shown(answer)}`);
  assert.equal(w.createsAt(address), 0, 'no payment evidence CREATE lands once the transfer no longer verifies');
});

test('a transfer that stops verifying while the wallet signs the payment evidence sends nothing and keeps the claim held', async (t) => {
  const w = await world(t);
  const p = await w.purchase(), tx = p.pay(), address = paymentAddress(p), plain = (hash) => String(hash).toLowerCase().replace(/^0x/, '');
  w.faults.signCreate.push(async () => { w.node.faults.transactionDown = (hash) => plain(hash) === plain(tx); });
  const answer = await p.claim(tx);
  assert.equal(w.effects.signed.length, 1, 'the wallet signed the payment evidence after the transfer was verified');
  assert.equal(answer.status, 'held', shown(answer));
  assert.equal(answer.anchorError?.code, 'payment_readback_required', shown(answer));
  assert.equal(w.effects.broadcast.length, 0, 'no payment evidence is sent once the transfer no longer verifies');
  assert.equal(w.createsAt(address), 0);
});

// One transfer pays one job. Job A's failed anchor leaves its checkpoint bound
// to the transfer; job B's claim of it is refused, and job A is anchored and
// delivered.
test('settlement credit: a transfer another job also claims is anchored and delivered for the first job only', async (t) => {
  const w = await world(t);
  const a = await w.purchase(), b = await w.purchase(), tx = a.pay();
  w.faults.signCreate.push('throw');
  assert.equal((await a.claim(tx)).status, 'held');
  assert.deepEqual(await b.claim(tx), refusedForAnotherOrder(a.jobId));
  const answer = await a.claim(tx);
  assert.equal(answer.delivery?.status, 'delivery-ready', shown(answer));
  assert.deepEqual(await b.claim(tx), refusedForAnotherOrder(a.jobId), 'and refused after the delivery');
  const creates = (p) => [w.createsAt(paymentAddress(p)), w.createsAt(`dacs4:deliverable:${p.jobId}`)];
  assert.deepEqual([creates(a), creates(b)], [[1, 1], [0, 0]], 'the first job is delivered once and the other not at all');
});

// Settlement credit (SB-2): a transfer claimed for two payment phases gives
// neither credit. The job reads nothing back, sends nothing and gets no answer.
test('settlement credit: a contested transfer is neither read back nor anchored, and its job gets no answer', async (t) => {
  const w = await world(t);
  const a = await w.purchase(), tx = a.pay(), address = paymentAddress(a);
  w.faults.signCreate.push('throw');
  assert.equal((await a.claim(tx)).status, 'held');
  w.contestSettlementOf(a.jobId);
  const reads = w.node.searches.length;
  assert.equal((await a.claim(tx)).error, 'seller_unavailable', 'no answer for a job whose credit is contested');
  assert.deepEqual(w.node.searches.slice(reads).filter((name) => name === core.logicalToStorageProgramName(address)), [], 'the contested checkpoint is not read back');
  assert.deepEqual(w.effects.signCreate, [address], 'nothing is anchored once the credit is contested');
  assert.equal(w.createsAt(address), 0);
});

test('settlement credit is checked again right before the anchor is sent: a contest during the readback stops it', async (t) => {
  const w = await world(t);
  const a = await w.purchase(), tx = a.pay(), address = paymentAddress(a), name = core.logicalToStorageProgramName(address);
  w.faults.signCreate.push('throw');
  assert.equal((await a.claim(tx)).status, 'held');
  let contested = null;
  w.node.faults.beforeSearch = async (programName) => { if (programName === name && contested === null) contested = w.contestSettlementOf(a.jobId); };
  assert.equal((await a.claim(tx)).error, 'seller_unavailable');
  assert.equal(contested?.contested, true, 'the settlement was contested while the job read back');
  assert.deepEqual(w.effects.signCreate, [address], 'the job sends nothing once its credit is contested');
  assert.equal(w.createsAt(address), 0);
});

// Another tool holding the seller's key landed its own CREATE at the payment
// address, of seller-signed evidence naming another transfer, in place of the
// journal's: the program at the address was not created by the CREATE the
// seller's journal keeps, so it is not this payment's evidence.
test('a readback that is not this payment\'s evidence is refused before delivery', async (t) => {
  const w = await world(t);
  const p = await w.purchase(), tx = p.pay(), address = paymentAddress(p);
  w.faults.broadcast.push('other');
  const answer = await p.claim(tx);
  assert.equal(answer.status, 'held', shown(answer));
  assert.deepEqual([answer.reason, answer.nativeReadCode], ['native creation provenance names another transaction', 'invalid']);
  assert.equal(answer.delivery, undefined, 'no delivery is attempted');
  assert.equal((await p.claim(tx)).status, 'held');
  await w.restart();
  const again = await p.claim(tx);
  assert.deepEqual([again.status, again.delivery], ['held', undefined], shown(again));
  assert.deepEqual(w.effects.signCreate, [address], 'a CREATE that is present is never sent again');
  assert.equal(w.effects.broadcast.length, 1);
});

// Delivery. Each party's Vet record is verified by its counterparty (DACS-2
// §7.7.2), as the core delivery runner checks in the audit source.
test('a native payment is delivered: the Deliverable CREATE reads back bound to the Agreement and the settlement', async (t) => {
  const w = await world(t);
  const p = await w.purchase(), tx = p.pay(), deliverable = `dacs4:deliverable:${p.jobId}`;
  // Payment evidence, the settlement credit on the payment permit, then the Deliverable.
  const answer = await p.claim(tx);
  assert.equal(answer.status, 'payment-evidenced', shown(answer));
  assert.equal(answer.delivery?.status, 'delivery-ready', shown(answer.delivery));
  // The durable fulfilment runner captures claim, inspectPermit and consumePermit
  // from the seller's receipt store; a wrapper missing any of them answers
  // durable-dependencies-invalid before any delivery work. This claim reaching
  // delivery-ready proves all three are callable.
  assert.doesNotMatch(JSON.stringify(answer), /durable-dependencies-invalid/, shown(answer));
  assert.equal(answer.delivery.logicalAddress, deliverable);
  assert.deepEqual(w.effects.signCreate, [paymentAddress(p)]);
  assert.deepEqual(w.effects.deliverySubmit, [deliverable]);
  assert.equal(w.createsAt(deliverable), 1);
  // The CREATE reads back as the seller's Deliverable for this job, Agreement and settlement.
  const binding = answer.delivery.deliveryBinding;
  assert.deepEqual([binding.jobId, binding.agreementHash], [p.jobId, core.contentHash(p.agreement)]);
  const read = await w.node.reader.read(deliverable, { expectedWriter: w.sellerKey.claim, expectedArtifactKind: 'Deliverable', signedProjection: w.signedCreate(deliverable),
    expectedDeliveryBinding: binding });
  assert.equal(read.status, 'present');
  assert.equal(core.contentHash(read.artifact), answer.delivery.contentHash);
  assert.deepEqual([read.artifact.jobId, read.artifact.agreementHash, read.artifact.settlementId], [p.jobId, core.contentHash(p.agreement), answer.settlementId]);
  // A later claim, also on a restarted host, reads the delivery back and sends nothing.
  assert.equal((await p.claim(tx)).delivery?.status, 'delivery-ready');
  await w.restart();
  const again = await p.claim(tx);
  assert.equal(again.delivery?.status, 'delivery-ready', shown(again.delivery));
  assert.equal(again.delivery.contentHash, answer.delivery.contentHash);
  assert.deepEqual(w.effects.deliverySubmit, [deliverable], 'the Deliverable is sent once');
  assert.equal(w.createsAt(deliverable), 1);
});

test('a Deliverable the producer does not bind to this job, Agreement and settlement is not sent', async (t) => {
  const changes = { 'another job': { jobId: '01J8N4YV7YVYQ4DB7M8T'+String(++jobSequence).padStart(6,'0') }, 'another Agreement': { agreementHash: core.sha256Hex('TEST another Agreement') },
    'another settlement': { settlementId: core.sha256Hex('TEST another settlement') } };
  for (const [label, change] of Object.entries(changes)) {
    let unbound = false;
    const w = await world(t, { deliverableProducer: (input) => report(unbound ? change : {})(input) });
    const p = await w.purchase(), tx = p.pay(), deliverable = `dacs4:deliverable:${p.jobId}`;
    unbound = true;
    const answer = await p.claim(tx);
    assert.equal(answer.status, 'payment-evidenced', `${label}: ${shown(answer)}`);
    assert.equal(answer.delivery?.status, 'held', `${label}: ${shown(answer.delivery)}`);
    assert.match(answer.delivery.reason, /the application deliverable is not bound to this Agreement and settlement/, label);
    assert.deepEqual(w.effects.deliverySubmit, [], `${label}: nothing is sent`);
    assert.equal(w.createsAt(deliverable), 0, label);
  }
});

// Each cut uses the real seller, SDK and test wallet. Only the paid settlement
// counts, since the proposal and commitment use a placeholder.
for (const cut of ['ordinary', 'reconcile', 'schema', 'before signature', 'before broadcast', 'after broadcast', 'after completion']) {
  test(`one paid report through a restart at ${cut}`, async (t) => {
    const answers = [], schemaUrl = 'urn:TEST:paid-report';
    let paying = false, unavailable = cut === 'schema';
    const w = await world(t, { deliveryJournal: true, schemaUrl: cut !== 'reconcile',
      ...(cut === 'schema' ? { deliverableExtension: { schemaUrl }, deliverySchemaVerifier: { schemaUrl, verify: () =>
        paying && unavailable ? { disposition: 'indeterminate', reason: 'TEST schema unavailable' } : { disposition: 'valid' } } } : {}),
      deliverableProducer: (input) => {
        const number = cut === 'ordinary' ? 1 : answers.length + 1;
        const value = report({ body: ['TEST report ' + String(number).padStart(8, '0')] })(input);
        if (paying && input.settlementId !== 'demos:' + '0'.repeat(64)) answers.push(core.canonicalize(value));
        return value;
      } });
    const p = await w.purchase(), tx = p.pay(), address = `dacs4:deliverable:${p.jobId}`;
    paying = true;
    if (cut === 'reconcile') w.faults.deliveryReconcile.push('throw');
    if (cut === 'before signature') w.faults.deliverySignCreate.push('throw');
    if (cut === 'before broadcast') w.faults.deliveryBroadcast.push('throw');
    if (cut === 'after broadcast') w.faults.deliveryBroadcast.push('lost');
    const first = await p.claim(tx);
    if (cut === 'ordinary' || cut === 'after completion') assert.equal(first.delivery?.status, 'delivery-ready', shown(first));
    else assert.notEqual(first.delivery?.status, 'delivery-ready', shown(first));
    assert.equal(answers.length, 1);
    const saved = await w.retainedSession(p.jobId);
    if (cut === 'reconcile' || cut === 'schema') {
      assert.equal(saved.nativeEvidenceWork.reportDraft, answers[0]);
      assert.equal(saved.deliverySentReport, undefined);
      assert.deepEqual(w.effects.deliverySignCreate, []);
    } else assert.equal(saved.deliverySentReport.canonical, answers[0]);
    unavailable = false;
    w.restartWallet();
    await w.restart();
    if (cut === 'before broadcast') assert.equal((await p.claim(tx)).delivery?.status, 'held');
    const done = await p.claim(tx);
    assert.equal(done.delivery?.status, 'delivery-ready', shown(done));
    assert.equal(done.delivery.contentHash, core.sha256Hex(answers[0]));
    assert.equal(core.canonicalize(w.writtenAt(address)), answers[0]);
    assert.equal((await p.claim(tx)).delivery.contentHash, done.delivery.contentHash);
    assert.equal(answers.length, 1);
    assert.equal(w.effects.deliverySigned.length, 1);
    // The test wallet's first call at this cut throws before reaching the node.
    assert.equal(w.effects.deliveryBroadcast.length, cut === 'before broadcast' ? 2 : 1);
    assert.equal(new Set(w.effects.deliveryBroadcast).size, 1);
    assert.equal(w.node.submissionsOf(w.effects.deliverySigned[0]), 1);
    assert.equal(w.createsAt(address), 1);
  });
}

test('a stop after permit consumption but before saving submission keeps the paid text', async (t) => {
  let calls = 0;
  const w = await world(t, { deliverableProducer: (input) => {
    if (input.settlementId !== 'demos:' + '0'.repeat(64)) calls++;
    return report({ body: [calls > 1 ? 'TEST second' : 'TEST first!'] })(input);
  } });
  const p = await w.purchase(), tx = p.pay(), address = `dacs4:deliverable:${p.jobId}`;
  w.faults.beforeDeliverySubmit = async () => w.loseJobLock(p.jobId);
  assert.equal((await p.claim(tx)).error, 'seller_unavailable');
  assert.deepEqual(w.effects.deliverySubmit, []);
  w.faults.beforeDeliverySubmit = null;
  // Restore just the seller's preceding checkpoint. Leave the SDK's consumed
  // permit and handoff intact, as on a stop between the two stores.
  await w.editRetainedSession(p.jobId, (session) => {
    session.nativeEvidenceWork.reportDraft = session.deliverySentReport.canonical;
    delete session.deliverySentReport;
    delete session.deliverySubmitted;
    delete session.deliveryAdapter;
  });
  const done = await p.claim(tx);
  assert.equal(done.delivery?.status, 'delivery-ready', shown(done));
  assert.equal(calls, 1);
  assert.deepEqual(w.writtenAt(address).body, ['TEST first!']);
  assert.deepEqual(w.effects.deliverySubmit, [address]);
  assert.equal(w.createsAt(address), 1);
});

// A fresh paid order keeps its first valid answer, including when the
// application would generate a different answer on every call.
for (const schemaUrl of [true, false]) for (const restart of [false, true]) {
  test(`a changing producer delivers only the first paid text once (schema=${schemaUrl}, restart=${restart})`, async (t) => {
    const paid = [];
    let calls = 0;
    const w = await world(t, { schemaUrl, deliverableProducer: (input) => {
      const value = report({ body: [`TEST report, answer ${String(++calls).padStart(8, '0')}`] })(input);
      if (input.settlementId !== 'demos:' + '0'.repeat(64)) paid.push(core.canonicalize(value));
      return value;
    } });
    const p = await w.purchase(), tx = p.pay(), address = `dacs4:deliverable:${p.jobId}`;
    for (const claim of ['first', 'second', 'repeat']) {
      if (restart && claim !== 'first') await w.restart();
      const answer = await p.claim(tx);
      assert.equal(answer.delivery?.status, 'delivery-ready', shown(answer));
      assert.equal(paid.length, 1, claim);
      assert.equal(answer.delivery.contentHash, core.sha256Hex(paid[0]), claim);
      assert.deepEqual(w.effects.deliverySubmit, [address], claim);
      assert.equal(core.canonicalize(w.writtenAt(address)), paid[0], claim);
      assert.equal(w.node.submissionsOf(w.signedCreate(address).hash), 1, claim);
      assert.equal(w.createsAt(address), 1, claim);
    }
  });
}

// On a payment from an older seller the original text may already be lost.
// Preserve both schema variants and the original hold and recovery checks.
test('a producer that answers differently on every call holds the paid order, and once corrected the bytes it prepared are delivered once, also after a restart', async (t) => {
  for (const schemaUrl of [true, false]) for (const restart of [false, true]) {
    let answers = 0, corrected = false;
    const w = await world(t, { schemaUrl, deliverableProducer: (input) => report({ body: [`TEST report, answer ${corrected ? 'the same' : String(++answers).padStart(8, '0')}`] })(input) });
    const p = await w.purchase(), tx = p.pay(), deliverable = `dacs4:deliverable:${p.jobId}`, label = `schema ${schemaUrl}, restart ${restart}`;
    w.faults.deliveryReconcile.push('throw');
    assert.notEqual((await p.claim(tx)).delivery?.status, 'delivery-ready');
    await w.editRetainedSession(p.jobId, (session) => {
      assert.equal(typeof session.nativeEvidenceWork.reportDraft, 'string');
      assert.equal(session.deliverySubmitted, undefined);
      delete session.nativeEvidenceWork.reportDraft;
    });
    for (const claim of ['first', 'second']) {
      const held = await p.claim(tx);
      assert.notEqual(held.delivery?.status, 'delivery-ready', `${label}, ${claim}: ${shown(held)}`);
      assert.deepEqual(w.effects.deliverySubmit, [], `${label}, ${claim}: nothing is sent`);
      assert.equal(w.createsAt(deliverable), 0, `${label}, ${claim}`);
      if (restart) await w.restart();
    }
    corrected = true;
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

for (const restart of [false, true]) test(`a capability refusal after the permit is spent is not final: the same candidate is delivered once on the next claim (restart=${restart})`, async (t) => {
  const w = await world(t), p = await w.purchase(), tx = p.pay(), deliverable = `dacs4:deliverable:${p.jobId}`;
  w.faults.deliverySubmit.push('refuse');
  const refused = await p.claim(tx);
  assert.notEqual(refused.delivery?.status, 'delivery-ready', shown(refused));
  if (restart) {
    // retainedSession closes the host; the restart below opens it again.
    const held = await w.retainedSession(p.jobId);
    assert.equal(held.deliveryHold?.result?.decision, 'indeterminate', shown(held.deliveryHold));
    assert.notEqual(held.deliveryHold?.result?.code, 'delivery-rejection-unreconciled', shown(held.deliveryHold));
    await w.restart();
  }
  const done = await p.claim(tx);
  assert.equal(done.delivery?.status, 'delivery-ready', shown(done));
  assert.equal(core.sha256Hex(core.canonicalize(w.writtenAt(deliverable))), done.delivery.contentHash);
  assert.equal(w.createsAt(deliverable), 1);
  assert.equal(w.effects.deliverySubmit.length, 2, 'asked again once, after the read proved nothing was signed');
});

test('without a schema in the Listing, a native payment is delivered', async (t) => {
  const w = await world(t, { schemaUrl: false });
  const p = await w.purchase(), tx = p.pay(), deliverable = `dacs4:deliverable:${p.jobId}`;
  const answer = await p.claim(tx);
  assert.equal(answer.delivery?.status, 'delivery-ready', shown(answer.delivery));
  assert.deepEqual(w.effects.deliverySubmit, [deliverable]);
  assert.equal(w.createsAt(deliverable), 1);
});

// Settlement credit (SB-2) on the payment permit: job A's settlement is
// contested after A's delivery has read its audit source and before A's permit
// is consumed. A's permit is refused, not spent, and A's Deliverable is not
// sent. The SDK receipt store holds no other claim of the transfer: only the
// seller's credit check refuses A's permit.
test('settlement credit is checked again before the Deliverable is sent: a contest during the delivery stops it', async (t) => {
  const w = await world(t);
  const a = await w.purchase(), tx = a.pay(), deliverable = `dacs4:deliverable:${a.jobId}`, { blockNumber, includedAt } = w.node.inclusion(tx);
  const evidenceInput = (p) => ({ evidenceVersion: '1', jobId: p.jobId, phase: 'pay-dem', outcome: 'success', paymentTxRefs: [{ kind: 'demos', txHash: tx, blockNumber }],
    paymentAmount: clone(p.agreement.terms.price), settlementFinality: { model: 'bft-final', finalityObservedAt: includedAt }, observedAt: includedAt });
  let contested = null;
  w.faults.beforeDeliveryReconcile = async () => { if (contested === null) contested = w.contestSettlementOf(a.jobId); };
  assert.equal((await a.claim(tx)).error, 'seller_unavailable', 'no answer for a job whose credit is contested');
  assert.equal(contested?.contested, true, 'the settlement was contested during job A\'s delivery');
  assert.deepEqual(w.effects.signCreate, [paymentAddress(a)], 'job A\'s payment evidence was anchored before the contest');
  assert.deepEqual(w.effects.deliverySubmit, [], 'job A\'s Deliverable is not sent');
  assert.equal(w.createsAt(deliverable), 0);
  // A's anchored evidence is the payment's own.
  const { signature: _signature, ...anchored } = w.writtenAt(paymentAddress(a));
  assert.deepEqual(anchored, evidenceInput(a));
  const retained = await w.retainedSession(a.jobId);
  assert.equal(retained.settlementCredit, 'indeterminate');
  assert.deepEqual([retained.deliveryHold?.result?.decision, retained.deliveryHold?.result?.code], ['rejected', 'payment-permit-invalid'], shown(retained.deliveryHold));
});

for (const restart of [false, true]) test(`settlement credit contested during native submission prevents a CREATE, including restart=${restart}`, async (t) => {
  const w = await world(t), a = await w.purchase(), tx = a.pay();
  if (restart) await w.restart();
  let contested;
  w.faults.beforeDeliverySubmit = async () => { contested = w.contestSettlementOf(a.jobId); };
  assert.equal((await a.claim(tx)).error, 'seller_unavailable');
  assert.equal(contested?.contested, true);
  assert.equal(w.createsAt(`dacs4:deliverable:${a.jobId}`), 0);
  assert.deepEqual(w.effects.deliverySubmit, [], 'authorization runs before native signing');
});

// The capability's last check is after the wallet's approval wait: a contest of
// the settlement during that wait leaves no Deliverable, also after a restart.
for (const restart of [false, true]) test(`settlement credit contested while the wallet waits for approval prevents a CREATE, including restart=${restart}`, async (t) => {
  const w = await world(t), a = await w.purchase(), tx = a.pay();
  if (restart) await w.restart();
  let contested;
  w.faults.deliveryApproval = async () => { contested = w.contestSettlementOf(a.jobId); };
  assert.equal((await a.claim(tx)).error, 'seller_unavailable');
  assert.equal(contested?.contested, true);
  assert.equal(w.createsAt(`dacs4:deliverable:${a.jobId}`), 0);
  assert.deepEqual(w.effects.deliverySubmit, [], 'nothing is signed after the contest');
});

// Past that check the settlement is held until the submission returns: a claim
// on another job waits and is then refused; normal return makes one CREATE, a throw makes none.
for (const throws of [false, true]) test(`a claim on another job made after the signing check is refused only once the submission has ${throws ? 'thrown' : 'returned'}`, async (t) => {
  const w = await world(t), a = await w.purchase(), b = await w.purchase(), tx = a.pay();
  let contested = null, during = null;
  w.faults.afterSigningCheck = async () => {
    // The gate a claim waits on is the promise it reads from the agent's map of settlements being submitted.
    const read = Map.prototype.get;
    const waiting = new Promise((resolve) => {
      Map.prototype.get = function get(key) {
        const value = read.call(this, key);
        if (value instanceof Promise && key === `demos:${tx}`) {
          return { then(onFulfilled, onRejected) {
            resolve('waiting');
            return value.then(onFulfilled, onRejected);
          } };
        }
        return value;
      };
    });
    try {
      // Sent without `claim`'s wait for an open attempt, which would end job A's lease here.
      contested = b.client().submitPayment({ jobId: b.jobId, txHash: tx, payerPayingKey: w.buyerKey.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE });
      during = await Promise.race([contested.then(() => 'answered'), waiting]);
    } finally { Map.prototype.get = read; }
    if (throws) throw new Error('TEST delivery submission failed after its signing check');
  };
  const answer = await a.claim(tx);
  assert.equal(during, 'waiting', 'the other job\'s claim waits while this one is past its signing check');
  assert.deepEqual(await contested, refusedForAnotherOrder(a.jobId));
  if (throws) assert.notEqual(answer.delivery?.status, 'delivery-ready', shown(answer));
  else assert.equal(answer.delivery?.status, 'delivery-ready', shown(answer));
  assert.equal(w.createsAt(`dacs4:deliverable:${a.jobId}`), throws ? 0 : 1);
  assert.equal(w.createsAt(`dacs4:deliverable:${b.jobId}`), 0);
});

test('a native capability without guarded submission is refused when the host starts, before any Agreement is signed', async (t) => {
  await assert.rejects(world(t, { guardedDelivery: false }), { name: 'TypeError', message: /requires guarded submission/ });
});

test('a refused unguarded start opens no seller state and releases the lock for a guarded start', async (t) => {
  const w = await world(t), dataDirectory = realpathSync(mkdtempSync(join(tmpdir(), 'seller-host-refused-')));
  t.after(() => rmSync(dataDirectory, { recursive: true, force: true }));
  await assert.rejects(w.startShipped({ dataDirectory, nativeDemDelivery: w.unguardedCapability() }), { name: 'TypeError', message: /requires guarded submission/ });
  assert.equal(existsSync(join(dataDirectory, 'seller', 'seller-state.sqlite')), false);
  await (await w.startShipped({ dataDirectory })).close();
});

test('a restart with an unguarded capability is refused while a paid order is undelivered, and a guarded restart delivers it once', async (t) => {
  const w = await world(t), p = await w.purchase(), tx = p.pay();
  w.faults.deliverySubmit.push('fail');
  assert.equal((await p.claim(tx)).error, 'seller_unavailable');
  assert.equal(w.createsAt(`dacs4:deliverable:${p.jobId}`), 0);
  w.useGuardedDelivery(false);
  await assert.rejects(w.restart(), { name: 'TypeError', message: /requires guarded submission/ });
  w.useGuardedDelivery(true);
  await w.restart();
  const answer = await p.claim(tx);
  assert.equal(answer.delivery?.status, 'delivery-ready', shown(answer));
  assert.equal(w.createsAt(`dacs4:deliverable:${p.jobId}`), 1);
  assert.equal(w.effects.deliverySubmit.length, 2, 'the refused attempt and the delivering one');
});

test('a job fence lost during native submission prevents signing and recovers once after restart', async (t) => {
  const w = await world(t), p = await w.purchase(), tx = p.pay(), address = `dacs4:deliverable:${p.jobId}`;
  w.faults.beforeDeliverySubmit = async () => { w.loseJobLock(p.jobId); };
  assert.equal((await p.claim(tx)).error, 'seller_unavailable');
  assert.equal(w.createsAt(address), 0);
  assert.deepEqual(w.effects.deliverySubmit, []);
  w.faults.beforeDeliverySubmit = null;
  await w.restart();
  assert.equal((await p.claim(tx)).delivery?.status, 'delivery-ready');
  assert.equal(w.createsAt(address), 1);
  assert.equal((await p.claim(tx)).delivery?.status, 'delivery-ready');
  assert.equal(w.createsAt(address), 1);
});

// A crash during a first claim that is not a valid payment (a transfer the
// node does not have, or an underpaid one): the restarted host runs it again
// from its start; it keeps nothing, so its effect is released as on the
// ordinary path and the buyer's corrected claim is delivered.
test('a crash during a first claim that keeps nothing does not bind the job to it: the corrected claim after the restart is delivered', async (t) => {
  const w = await world(t);
  for (const [label, wrong] of [['a transfer the node does not have', () => 'ab'.repeat(32)], ['an underpaid transfer', (p) => w.node.pay({ from: w.buyerKey.address, to: p.payout.payeeAddress, amountOs: '1' })]]) {
    const p = await w.purchase(), first = wrong(p);
    await w.crashMidClaim(p, first);
    w.beforeRetry();
    const reconciled = await p.claim(first);
    assert.ok(['indeterminate', 'rejected'].includes(reconciled.status), `${label}: ${shown(reconciled)}`);
    const tx = p.pay(), answer = await p.claim(tx);
    assert.equal(answer.status, 'payment-evidenced', `${label}: ${shown(answer)}`);
    assert.equal(answer.delivery?.status, 'delivery-ready', `${label}: ${shown(answer.delivery)}`);
    assert.equal((await p.claim(first)).error, 'payment_already_recorded', `${label}: a completed delivery answers only its own claim and refuses a claim naming another transfer`);
    assert.equal(w.createsAt(paymentAddress(p)), 1, label);
  }
});

// The README composes the evidence consumer with only the journal's anchor;
// the agent reads the signed CREATE's public projection from that journal.
for (const [position, place] of [['first', 0], ['last', 2]]) {
  test(`a damaged saved talk ${position} in reading order: the ordinary paid order is delivered exactly once`, async (t) => {
    const w = await world(t);
    const { talk } = await createTalkStore({ dataDirectory: w.dataDirectory });
    const folders = [];
    for (const index of [1, 2, 3]) {
      const scope = talkRequest(index);
      const row = { ...initialTalk(), jobId: scope.jobId, binding: { ...initialTalk().binding, ...talkBinding(scope) } };
      assert.equal((await talk.create(row)).status, 'created');
      folders.push(join(w.dataDirectory, 'seller', 'negotiation', core.sha256Hex('seller\0' + scope.jobId)));
    }
    const damaged = join(folders.sort()[place], 'talk.json');
    writeFileSync(damaged, '{"body":');
    await w.restart();
    const p = await w.purchase(), tx = p.pay();
    const answer = await p.claim(tx);
    assert.equal(answer.status, 'payment-evidenced', shown(answer));
    assertDeliveryStage(answer, w);
    await w.restart();
    assertDeliveryStage(await p.claim(tx), w);
    assert.equal(readFileSync(damaged, 'utf8'), '{"body":', 'the damaged talk stays as it was');
  });
}
test('a consumer composed as the README shows, without a projection reader, takes a paid order to delivery: the agent reads the projection from the wallet journal', async (t) => {
  const w = await world(t, { projectionReader: false });
  const p = await w.purchase(), tx = p.pay();
  const answer = await p.claim(tx);
  assert.equal(answer.status, 'payment-evidenced', shown(answer));
  assert.equal(answer.delivery?.status, 'delivery-ready', shown(answer.delivery));
  assert.deepEqual(answer.signedProjection, w.signedCreate(paymentAddress(p)), 'the journal\'s exact signed CREATE');
  await w.restart();
  assert.equal((await p.claim(tx)).delivery?.status, 'delivery-ready');
  assert.deepEqual(w.effects.signCreate, [paymentAddress(p)]);
  assert.deepEqual(await w.walletJournal().readSignedProjection({ logicalAddress: paymentAddress(p) }), w.signedCreate(paymentAddress(p)));
  assert.equal(await w.walletJournal().readSignedProjection({ logicalAddress: `${paymentAddress(p)}:TEST-other` }), null);
});

// A Deliverable that landed while the seller's records after it were lost: a
// later run reads it back first and never submits it again on a name-index miss.
test('a landed Deliverable whose records were lost is not submitted again while its readback lags: one CREATE, then delivery', async (t) => {
  const w = await world(t);
  const p = await w.purchase(), tx = p.pay(), deliverable = `dacs4:deliverable:${p.jobId}`, name = core.logicalToStorageProgramName(deliverable);
  w.faults.deliverySubmit.push('land-lose-lock');
  w.node.faults.indexEmpty = (programName) => programName === name;
  // A retained CREATE can bypass the name index; keep its transaction unreadable too.
  w.node.faults.transactionDown = (hash) => hash === w.signedCreate(deliverable)?.hash;
  assert.equal((await p.claim(tx)).error, 'seller_unavailable', 'the job lost its lock during the submission');
  await w.restart();
  for (const claim of [1, 2]) {
    const held = await p.claim(tx);
    assert.notEqual(held.delivery?.status, 'delivery-ready', `claim ${claim}: ${shown(held)}`);
  }
  assert.deepEqual(w.effects.deliverySubmit, [deliverable], 'the Deliverable is submitted once');
  w.node.faults.indexEmpty = () => false;
  w.node.faults.transactionDown = () => false;
  const answer = await p.claim(tx);
  assert.equal(answer.delivery?.status, 'delivery-ready', shown(answer));
  assert.deepEqual(w.effects.deliverySubmit, [deliverable]);
  assert.equal(w.createsAt(deliverable), 1);
});

// The Deliverable's submission is recorded before the capability is asked, so a
// failure or a death before anything is signed leaves a record with no CREATE.
// A reader that kept no signed CREATE proves that absence, and the paid order is
// then submitted again, once (README: the delivery capability's contract).
test('a Deliverable submission that fails before anything is signed does not strand the paid order: the next claim submits it once, with and without a restart', async (t) => {
  for (const restart of [false, true]) {
    const w = await world(t);
    const p = await w.purchase(), tx = p.pay(), deliverable = `dacs4:deliverable:${p.jobId}`;
    w.faults.deliverySubmit.push('fail');
    assert.equal((await p.claim(tx)).error, 'seller_unavailable', `restart ${restart}: the first submission failed`);
    assert.deepEqual(w.effects.deliverySubmit, [deliverable]);
    assert.equal(w.createsAt(deliverable), 0, 'nothing was signed');
    if (restart) await w.restart();
    const answer = await p.claim(tx);
    assert.equal(answer.delivery?.status, 'delivery-ready', `restart ${restart}: ${shown(answer)}`);
    assert.deepEqual(w.effects.deliverySubmit, [deliverable, deliverable], 'asked again after the proven absence');
    assert.equal(w.createsAt(deliverable), 1, 'exactly one CREATE');
    assert.equal((await p.claim(tx)).delivery?.status, 'delivery-ready');
    assert.equal(w.createsAt(deliverable), 1);
  }
});

test('a Deliverable submission whose operator ask ended unanswered is progress only when the reader proves that nothing was signed', async (t) => {
  const w = await world(t);
  const p = await w.purchase(), tx = p.pay(), deliverable = `dacs4:deliverable:${p.jobId}`;
  w.faults.deliverySubmit.push('ask-unanswered');
  const held = await p.claim(tx);
  assert.deepEqual([held.status, held.delivery?.status], ['payment-evidenced', 'held'], shown(held));
  assert.equal((await p.claim(tx)).delivery?.status, 'delivery-ready');
  assert.deepEqual([w.effects.deliverySubmit, w.createsAt(deliverable)], [[deliverable, deliverable], 1], 'the next claim asks again');
  // A signature may exist: the reader fails for the first CREATE, and answers for the second one without a proof.
  for (const fault of ['sign-then-ask-unanswered', 'refuse-then-ask-unanswered']) {
    const signed = await w.purchase(), signedTx = signed.pay(), address = `dacs4:deliverable:${signed.jobId}`;
    w.faults.deliverySubmit.push(fault);
    assert.equal((await signed.claim(signedTx)).error, 'seller_unavailable', `${fault}: the submission is ambiguous`);
    await signed.claim(signedTx);
    assert.deepEqual(w.effects.deliverySubmit.filter((submitted) => submitted === address), [address], `${fault}: it is not asked for again`);
  }
});

// `faults.deliveryProofReason` maps the reason a reader's proven unsigned absence carries.
test('a proven absence with no reason or an empty reason does not strand the paid order: the next claim submits it once', async (t) => {
  for (const [form, proofReason] of [['no reason', () => undefined], ['an empty reason', () => '']]) {
    const w = await world(t);
    w.faults.deliveryProofReason = proofReason;
    const p = await w.purchase(), tx = p.pay(), deliverable = `dacs4:deliverable:${p.jobId}`;
    w.faults.deliverySubmit.push('fail');
    assert.equal((await p.claim(tx)).error, 'seller_unavailable', `${form}: the first submission failed`);
    assert.equal(w.createsAt(deliverable), 0, 'nothing was signed');
    const answer = await p.claim(tx);
    assert.equal(answer.delivery?.status, 'delivery-ready', `${form}: ${shown(answer)}`);
    assert.deepEqual(w.effects.deliverySubmit, [deliverable, deliverable], `${form}: asked again after the proven absence`);
    assert.equal(w.createsAt(deliverable), 1, 'exactly one CREATE');
  }
});

// Regression (delivery recovery): the recorded delivery hold must not let a
// retry skip the fresh payment-evidence check. A submission that failed before
// signing leaves an ambiguous hold; while the buyer's payment evidence cannot
// be read back, every retry is held and asks for no Deliverable. Only a fresh
// authenticated payment read may drive recovery.
test('a failed delivery does not skip the payment-evidence check: an unreadable payment holds it with no second submission', async (t) => {
  const w = await world(t);
  const p = await w.purchase(), tx = p.pay(), deliverable = `dacs4:deliverable:${p.jobId}`;
  w.faults.deliverySubmit.push('fail');
  assert.equal((await p.claim(tx)).error, 'seller_unavailable', 'the first submission failed before signing');
  assert.deepEqual(w.effects.deliverySubmit, [deliverable]);
  assert.equal(w.createsAt(deliverable), 0, 'nothing was signed');
  w.node.faults.transactionDown = (hash) => hash === w.signedCreate(paymentAddress(p)).hash;
  for (const attempt of [1, 2]) {
    const held = await p.claim(tx);
    assert.equal(held.status, 'held', `attempt ${attempt}: ${shown(held)}`);
    assert.notEqual(held.delivery?.status, 'delivery-ready', `attempt ${attempt}: ${shown(held)}`);
  }
  assert.deepEqual(w.effects.deliverySubmit, [deliverable], 'the Deliverable is asked for once');
  assert.equal(w.createsAt(deliverable), 0);
  w.node.faults.transactionDown = () => false;
  const answer = await p.claim(tx);
  assert.equal(answer.delivery?.status, 'delivery-ready', shown(answer));
  assert.deepEqual(w.effects.deliverySubmit, [deliverable, deliverable], 'asked again only after the payment is read back');
  assert.equal(w.createsAt(deliverable), 1);
});

// Without a Deliverable wallet journal the proof is the capability's: a CREATE
// it signed and kept, whose answer was lost before it was broadcast, reads back
// as a plain absence. The host holds it and never asks again, since the kept
// bytes may still land (with the journal the host sends them again: below).
test('a Deliverable a capability without a wallet journal signed but lost is held, never submitted again, whatever the read says', async (t) => {
  const w = await world(t);
  const p = await w.purchase(), tx = p.pay(), deliverable = `dacs4:deliverable:${p.jobId}`;
  w.faults.deliverySubmit.push('sign-then-lose');
  assert.equal((await p.claim(tx)).error, 'seller_unavailable');
  for (const restart of [false, true]) {
    if (restart) await w.restart();
    for (const claim of [1, 2]) {
      const held = await p.claim(tx);
      assert.notEqual(held.delivery?.status, 'delivery-ready', `restart ${restart}, claim ${claim}: ${shown(held)}`);
    }
  }
  assert.deepEqual(w.effects.deliverySubmit, [deliverable], 'the Deliverable is asked for once');
});

// The same kept CREATE, when the capability's read can send it again (a pending one
// the shipped capability resends once on a read that asks for it and is authorized):
// the restart finishes it, through the seller-state check, without a second signature.
for (const restart of [false, true]) {
  test(`a Deliverable CREATE signed and kept before a crash is sent again as the same bytes and delivered${restart ? ', across a restart of the host' : ''}`, async (t) => {
    const w = await world(t);
    const p = await w.purchase(), tx = p.pay(), deliverable = `dacs4:deliverable:${p.jobId}`;
    w.faults.deliverySubmit.push('sign-then-lose');
    assert.equal((await p.claim(tx)).error, 'seller_unavailable');
    w.faults.deliveryResendable = true;
    if (restart) await w.restart();
    const answer = await p.claim(tx);
    assert.equal(answer.delivery?.status, 'delivery-ready', shown(answer));
    assert.deepEqual(w.effects.deliveryResends, [deliverable], 'the kept bytes were sent again once');
    assert.deepEqual(w.effects.deliverySubmit, [deliverable], 'never signed or asked again');
    await w.restart();
    assert.equal((await p.claim(tx)).delivery?.status, 'delivery-ready');
    assert.equal(w.effects.deliveryResends.length, 1, 'a delivered order sends nothing on a later restart');
    assert.equal(w.createsAt(deliverable), 1);
  });
}

test('a kept Deliverable CREATE is not sent again once the seller-state check, asked right before the resend, fails', async (t) => {
  const w = await world(t);
  const p = await w.purchase(), tx = p.pay(), deliverable = `dacs4:deliverable:${p.jobId}`;
  w.faults.deliverySubmit.push('sign-then-lose');
  assert.equal((await p.claim(tx)).error, 'seller_unavailable');
  w.faults.deliveryResendable = true;
  // The settlement is contested between the restart's read starting and the resend.
  w.faults.beforeDeliveryResendCheck = async () => assert.equal(w.contestSettlementOf(p.jobId).contested, true);
  const held = await p.claim(tx);
  assert.equal(w.faults.beforeDeliveryResendCheck, null, 'the check was asked');
  assert.notEqual(held.delivery?.status, 'delivery-ready', shown(held));
  assert.deepEqual(w.effects.deliveryResends, [], 'a failed check sends nothing');
  assert.equal(w.createsAt(deliverable), 0);
  assert.deepEqual(w.effects.deliverySubmit, [deliverable]);
});

// A Deliverable CREATE the node refused stays held, also once another write of the seller has used its nonce. After the chain proves that
// it can never be executed, the paid order signs one replacement through the same seller-state check as the first send.
for (const restart of [false, true]) {
  test(`a refused Deliverable CREATE whose nonce another write took is held, and once the chain proves it over it is signed again once and delivered${restart ? ', across a restart of the host' : ''}`, async (t) => {
    const w = await world(t);
    const p = await w.purchase(), tx = p.pay(), deliverable = `dacs4:deliverable:${p.jobId}`;
    w.faults.deliverySubmit.push('refuse-broadcast');
    assert.equal((await p.claim(tx)).error, 'seller_unavailable');
    assert.notEqual((await p.claim(tx)).delivery?.status, 'delivery-ready', 'held while its nonce is free');
    assert.deepEqual(w.effects.deliverySubmit, [deliverable]);
    w.overtakeWallet();
    if (restart) await w.restart();
    assert.notEqual((await p.claim(tx)).delivery?.status, 'delivery-ready', 'held while only its nonce is used');
    assert.deepEqual(w.effects.deliverySubmit, [deliverable], 'a used nonce signs nothing');
    w.node.proveOver(w.signedCreate(deliverable).hash);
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

test('a refused Deliverable CREATE is not signed again once the seller-state check, asked right before the new signature, fails', async (t) => {
  const w = await world(t);
  const p = await w.purchase(), tx = p.pay(), deliverable = `dacs4:deliverable:${p.jobId}`;
  w.faults.deliverySubmit.push('refuse-broadcast');
  assert.equal((await p.claim(tx)).error, 'seller_unavailable');
  w.overtakeWallet();
  w.node.proveOver(w.signedCreate(deliverable).hash);
  // The settlement is contested between the restart's read and the new signature.
  let asked = false;
  w.faults.beforeDeliverySubmit = async () => { asked = true; assert.equal(w.contestSettlementOf(p.jobId).contested, true); };
  const held = await p.claim(tx);
  assert.ok(asked, 'the check was asked');
  assert.notEqual(held.delivery?.status, 'delivery-ready', shown(held));
  assert.deepEqual(w.effects.deliverySubmit, [deliverable], 'a failed check signs nothing');
  assert.equal(w.createsAt(deliverable), 0);
});

test('a refused Deliverable CREATE whose replacement was refused too is held: nothing is signed a third time', async (t) => {
  const w = await world(t);
  const p = await w.purchase(), tx = p.pay(), deliverable = `dacs4:deliverable:${p.jobId}`;
  w.faults.deliverySubmit.push('refuse-broadcast', 'refuse-broadcast');
  assert.equal((await p.claim(tx)).error, 'seller_unavailable');
  w.overtakeWallet();
  w.node.proveOver(w.signedCreate(deliverable).hash);
  assert.equal((await p.claim(tx)).error, 'seller_unavailable');
  for (let i = 0; i < 2; i++) assert.notEqual((await p.claim(tx)).delivery?.status, 'delivery-ready');
  assert.deepEqual(w.effects.deliverySubmit, [deliverable, deliverable]);
  assert.equal(w.createsAt(deliverable), 0);
});

// CORE §5.1 (and the retry rule of DACS-4 PC-7(b) applied to the Deliverable):
// with the Deliverable wallet journal the signed CREATE is kept
// before it is broadcast, so a plain absence of a submitted Deliverable is
// answered by sending the same bytes again, never by a second signature. When
// the call that signed it fails ('throw'), the next claim sends it again; when
// the node accepted the submission and then dropped it ('drop'), the
// reconciliation of the same call does. It holds until the CREATE reads back, and
// the claim after that delivers.
for (const [label, fault, claimsToResend] of [['whose broadcast failed after signing', 'throw', 2], ['whose broadcast the node dropped', 'drop', 1]]) {
  for (const restart of [false, true]) {
    test(`a Deliverable CREATE ${label} is sent again as the same bytes and delivered, signed once${restart ? ', across a restart of the host and the wallet' : ''}`, async (t) => {
      const w = await world(t, { deliveryJournal: true });
      const p = await w.purchase(), tx = p.pay(), deliverable = `dacs4:deliverable:${p.jobId}`;
      w.faults.deliveryBroadcast.push(fault);
      let sent = await p.claim(tx);
      assert.notEqual(sent.delivery?.status, 'delivery-ready', 'the Deliverable was signed, not on the chain');
      if (restart) { w.restartWallet(); await w.restart(); }
      if (claimsToResend === 2) sent = await p.claim(tx);
      assert.equal(sent.delivery?.status, 'held', shown(sent));
      assert.match(sent.delivery.reason, /rebroadcast/, 'the kept CREATE was sent again');
      const answer = await p.claim(tx);
      assert.equal(answer.delivery?.status, 'delivery-ready', shown(answer));
      assert.deepEqual(w.effects.deliverySignCreate, [deliverable], 'the wallet signed the Deliverable once');
      assert.equal(new Set(w.effects.deliveryBroadcast).size, 1, 'every broadcast is the same signed bytes');
      assert.equal(w.createsAt(deliverable), 1);
      assert.equal((await p.claim(tx)).delivery?.status, 'delivery-ready');
      assert.equal(w.createsAt(deliverable), 1, 'a delivered order sends nothing more');
    });
  }
}

// The journal keeps the signed CREATE, so a failed rebroadcast is not a
// delivery: the order is held, and the held cause is the journal's own
// (a refused broadcast is told apart from a timeout or a lost answer).
test('a kept Deliverable CREATE whose rebroadcast fails is held with the journal\'s cause, signed once', async (t) => {
  const w = await world(t, { deliveryJournal: true });
  const p = await w.purchase(), tx = p.pay(), deliverable = `dacs4:deliverable:${p.jobId}`;
  w.faults.deliveryBroadcast.push('throw', 'throw');
  assert.notEqual((await p.claim(tx)).delivery?.status, 'delivery-ready', 'the first broadcast failed');
  const held = await p.claim(tx);
  assert.equal(held.delivery?.status, 'held', shown(held));
  assert.match(held.delivery.reason, /TEST delivery broadcast failed/, 'the journal\'s cause is kept, not replaced by a bare status');
  assert.equal(w.effects.deliveryBroadcast.length, 2, 'the kept bytes were sent again once');
  assert.deepEqual(w.effects.deliverySignCreate, [deliverable], 'the wallet signed the Deliverable once');
  const resent = await p.claim(tx);
  assert.equal(resent.delivery?.status, 'held', shown(resent));
  assert.match(resent.delivery.reason, /rebroadcast/, 'the next claim sends the kept bytes again');
  const answer = await p.claim(tx);
  assert.equal(answer.delivery?.status, 'delivery-ready', shown(answer));
  assert.equal(w.createsAt(deliverable), 1);
});

test('a Deliverable CREATE the node applied whose answer was lost is read back, not broadcast again', async (t) => {
  const w = await world(t, { deliveryJournal: true });
  const p = await w.purchase(), tx = p.pay(), deliverable = `dacs4:deliverable:${p.jobId}`;
  w.faults.deliveryBroadcast.push('lost');
  assert.equal((await p.claim(tx)).error, 'seller_unavailable');
  const answer = await p.claim(tx);
  assert.equal(answer.delivery?.status, 'delivery-ready', shown(answer));
  assert.equal(w.effects.deliveryBroadcast.length, 1, 'broadcast once');
  assert.deepEqual(w.effects.deliverySignCreate, [deliverable]);
  assert.equal(w.createsAt(deliverable), 1);
});

test('a Deliverable read that fails does not ask the wallet journal: nothing is sent while the readback is unknown', async (t) => {
  const w = await world(t, { deliveryJournal: true });
  const p = await w.purchase(), tx = p.pay();
  w.faults.deliveryBroadcast.push('throw');
  assert.equal((await p.claim(tx)).error, 'seller_unavailable');
  w.faults.deliveryRead.push('throw');
  const held = await p.claim(tx);
  assert.equal(held.delivery?.status, 'held', shown(held));
  assert.match(held.delivery.reason, /TEST delivery node unreachable/, 'the read failure is the cause');
  assert.equal(w.effects.deliveryBroadcast.length, 1, 'the kept CREATE is not sent again on an unreadable answer');
});

// A thrown complete miss (the node's name index or native-address search found
// nothing) is not a read failure: with the journal it is a plain absence, so the
// journal sends the kept signed bytes again. The same bytes, signed once.
for (const observation of ['name-index-miss', 'native-address-miss']) {
  test(`a Deliverable read that throws ${observation} asks the journal: the kept bytes are sent again once, signed once`, async (t) => {
    const w = await world(t, { deliveryJournal: true });
    const p = await w.purchase(), tx = p.pay(), deliverable = `dacs4:deliverable:${p.jobId}`;
    w.faults.deliveryBroadcast.push('throw');
    assert.equal((await p.claim(tx)).error, 'seller_unavailable');
    w.faults.deliveryRead.push(observation);
    const held = await p.claim(tx);
    assert.equal(held.delivery?.status, 'held', shown(held));
    assert.match(held.delivery.reason, /rebroadcast/, 'the journal asked for the kept bytes to be sent again');
    assert.equal(w.effects.deliveryBroadcast.length, 2, 'exactly one resend');
    assert.equal(new Set(w.effects.deliveryBroadcast).size, 1, 'the same signed bytes');
    assert.deepEqual(w.effects.deliverySignCreate, [deliverable], 'the wallet signed the Deliverable once');
    const answer = await p.claim(tx);
    assert.equal(answer.delivery?.status, 'delivery-ready', shown(answer));
    assert.equal(w.createsAt(deliverable), 1);
  });
}

// The same complete miss thrown by the capability's reconcile is also only a
// plain absence: the journal, not the adapter, decides whether to send again.
for (const observation of ['name-index-miss', 'native-address-miss']) {
  test(`a Deliverable reconcile that throws ${observation} asks the journal: the kept bytes are sent again once, signed once`, async (t) => {
    const w = await world(t, { deliveryJournal: true });
    const p = await w.purchase(), tx = p.pay(), deliverable = `dacs4:deliverable:${p.jobId}`;
    w.faults.deliveryBroadcast.push('drop');
    w.faults.deliveryReconcile.push(observation);
    const held = await p.claim(tx);
    assert.equal(held.delivery?.status, 'held', shown(held));
    assert.match(held.delivery.reason, /rebroadcast/, 'the journal asked for the kept bytes to be sent again');
    assert.equal(w.effects.deliveryBroadcast.length, 2, 'exactly one resend');
    assert.equal(new Set(w.effects.deliveryBroadcast).size, 1, 'the same signed bytes');
    assert.deepEqual(w.effects.deliverySignCreate, [deliverable], 'the wallet signed the Deliverable once');
    const answer = await p.claim(tx);
    assert.equal(answer.delivery?.status, 'delivery-ready', shown(answer));
    assert.equal(w.createsAt(deliverable), 1);
  });
}

// The journal, not the reader, authorizes a new signature: a submission that
// failed before the wallet signed anything is answered `unsigned`.
test('a Deliverable submission that failed before signing is signed once by the next claim on the journal\'s answer', async (t) => {
  const w = await world(t, { deliveryJournal: true });
  const p = await w.purchase(), tx = p.pay(), deliverable = `dacs4:deliverable:${p.jobId}`;
  w.faults.deliverySignCreate.push('throw');
  assert.equal((await p.claim(tx)).error, 'seller_unavailable');
  assert.equal(w.createsAt(deliverable), 0, 'nothing was signed');
  assert.equal((await w.retainedSession(p.jobId)).deliveryWalletJournal, w.deliveryWallet().journalId, 'the journal was recorded for the order before anything was signed');
  await w.restart();
  const answer = await p.claim(tx);
  assert.equal(answer.delivery?.status, 'delivery-ready', shown(answer));
  assert.equal(w.effects.deliverySigned.length, 1);
  assert.equal(w.createsAt(deliverable), 1);
});

// The journal checks the job's fence and settlement credit itself, right
// before it sends the kept CREATE again, after its chain reads: a contest of
// the job's settlement, or a lost job fence, while the journal reads the
// account nonce stops the broadcast. 'throw': the recovery of a failed
// submission; 'drop': the reconciliation of an accepted one.
for (const [label, fault] of [['a failed submission', 'throw'], ['an accepted submission the node dropped', 'drop']]) {
  for (const withdrawal of ['a contest of the settlement', 'a lost job fence']) {
    test(`${withdrawal} while the Deliverable journal reads the nonce for ${label} sends nothing more and delivers nothing`, async (t) => {
      const w = await world(t, { deliveryJournal: true }), a = await w.purchase(), tx = a.pay(), deliverable = `dacs4:deliverable:${a.jobId}`;
      w.faults.deliveryBroadcast.push(fault);
      let contested;
      const withdraw = async () => {
        if (contested !== undefined) return;
        contested = withdrawal.startsWith('a contest') ? w.contestSettlementOf(a.jobId) : (w.loseJobLock(a.jobId), null);
      };
      if (fault === 'drop') w.faults.beforeDeliveryNonce = withdraw;
      const first = await a.claim(tx);
      assert.notEqual(first.delivery?.status, 'delivery-ready', shown(first));
      if (fault === 'throw') { w.faults.beforeDeliveryNonce = withdraw; await a.claim(tx); }
      assert.notEqual(contested, undefined, 'the authorization was withdrawn during the journal\'s nonce read');
      if (contested) assert.equal(contested.contested, true);
      assert.equal(w.effects.deliveryBroadcast.length, 1, 'the kept CREATE is not sent again');
      assert.equal(w.effects.deliverySigned.length, 1, 'nor signed again');
      assert.equal(w.createsAt(deliverable), 0, 'no Deliverable is applied');
      if (contested) {
        assert.notEqual((await a.claim(tx)).delivery?.status, 'delivery-ready');
        assert.equal(w.effects.deliveryBroadcast.length, 1, 'nor on a later claim');
      }
    });
  }
}

test('a kept Deliverable CREATE whose nonce another write of the wallet used is held, and once the chain proves it over it is signed anew once and never lands', async (t) => {
  const w = await world(t, { deliveryJournal: true });
  const p = await w.purchase(), tx = p.pay(), deliverable = `dacs4:deliverable:${p.jobId}`;
  w.faults.deliveryBroadcast.push('throw');
  assert.equal((await p.claim(tx)).error, 'seller_unavailable');
  const [overtaken] = w.effects.deliverySigned;
  w.overtakeWallet();
  const held = await p.claim(tx);
  assert.equal(held.delivery?.status, 'held', shown(held));
  assert.match(held.delivery.reason, /wallet_journal_conflict: .*stays held, nothing is signed again/);
  assert.equal(w.effects.deliverySigned.length, 1, 'a used nonce signs nothing anew');
  w.node.proveOver(overtaken);
  const answer = await p.claim(tx);
  assert.equal(answer.delivery?.status, 'delivery-ready', shown(answer));
  assert.equal(w.effects.deliverySigned.length, 2, 'one new signature');
  assert.equal(w.node.transactionState(overtaken), 'absent', 'the overtaken CREATE did not execute');
  assert.equal(w.createsAt(deliverable), 1);
});

// The SDK keeps an accepted submission as its outcome, so it never submits it
// again: a CREATE that was accepted and dropped stays held once its nonce is
// used, and also after the chain proves it over.
test('an accepted Deliverable CREATE the node dropped and another write of the wallet overtook stays held: no second signature', async (t) => {
  const w = await world(t, { deliveryJournal: true });
  const p = await w.purchase(), tx = p.pay(), deliverable = `dacs4:deliverable:${p.jobId}`;
  w.faults.deliveryBroadcast.push('drop', 'drop');
  assert.match((await p.claim(tx)).delivery?.reason, /rebroadcast/, 'sent again, and dropped again');
  w.overtakeWallet();
  const [dropped] = w.effects.deliverySigned;
  for (const [claim, cause] of [[1, /stays held, nothing is signed again/], [2, /stays held, nothing is signed again/], [3, /can never be executed/], [4, /can never be executed/]]) {
    if (claim === 3) w.node.proveOver(dropped);
    const held = await p.claim(tx);
    assert.equal(held.delivery?.status, 'held', `claim ${claim}: ${shown(held)}`);
    assert.match(held.delivery.reason, cause, `claim ${claim}: the journal\'s cause is kept`);
  }
  assert.equal(w.effects.deliverySigned.length, 1, 'never signed a second time');
  assert.equal(w.createsAt(deliverable), 0, 'nothing landed');
});

// A journal file that is not the one that kept the submission (lost, replaced,
// or none recorded) keeps nothing of it: it is not asked, and nothing is signed.
test('a replaced Deliverable wallet journal is not asked: the order is held and signs nothing until the file is restored', async (t) => {
  const w = await world(t, { deliveryJournal: true });
  const p = await w.purchase(), tx = p.pay(), deliverable = `dacs4:deliverable:${p.jobId}`;
  w.faults.deliveryBroadcast.push('throw');
  assert.equal((await p.claim(tx)).error, 'seller_unavailable');
  w.replaceDeliveryWallet('replaced-delivery-journal.sqlite'); await w.restart();
  for (const claim of [1, 2]) {
    const held = await p.claim(tx);
    assert.equal(held.delivery?.status, 'held', `claim ${claim}: ${shown(held)}`);
    assert.match(held.delivery.reason, /wallet_journal_changed/);
  }
  assert.deepEqual(w.effects.deliverySignCreate, [deliverable], 'nothing is signed by the other journal');
  w.replaceDeliveryWallet('delivery-wallet-journal.sqlite'); await w.restart();
  await p.claim(tx);
  assert.equal((await p.claim(tx)).delivery?.status, 'delivery-ready');
  assert.equal(w.effects.deliverySigned.length, 1);
  assert.equal(w.createsAt(deliverable), 1);
});

test('a Deliverable submission recorded with no wallet journal is not asked of the configured one', async (t) => {
  const w = await world(t, { deliveryJournal: true });
  const p = await w.purchase(), tx = p.pay();
  w.faults.deliveryBroadcast.push('throw');
  assert.equal((await p.claim(tx)).error, 'seller_unavailable');
  await w.editRetainedSession(p.jobId, (session) => { delete session.deliveryWalletJournal; });
  const held = await p.claim(tx);
  assert.equal(held.delivery?.status, 'held', shown(held));
  assert.match(held.delivery.reason, /wallet_journal_changed/);
  assert.equal(w.effects.deliveryBroadcast.length, 1, 'the kept CREATE is not sent again');
});

// An order recorded for a journal is signed only through it: another capability
// is never asked to sign it, so the journal's record of what it signed stays complete.
const claimUntilReady = async (p, tx) => { let answer; for (let claim = 0; claim < 3 && answer?.delivery?.status !== 'delivery-ready'; claim++) answer = await p.claim(tx); return answer; };

test('an order recorded for the Deliverable journal is held, and no other capability signs it, when the host restarts without the journal', async (t) => {
  const w = await world(t, { deliveryJournal: true });
  const p = await w.purchase(), tx = p.pay(), deliverable = `dacs4:deliverable:${p.jobId}`;
  w.faults.deliverySignCreate.push('throw');
  assert.equal((await p.claim(tx)).error, 'seller_unavailable');
  w.useDeliveryJournal(false); await w.restart();
  for (const claim of [1, 2]) {
    assert.equal((await p.claim(tx)).error, 'seller_unavailable', `claim ${claim}`);
    assert.match((await w.retainedSession(p.jobId)).deliveryHold?.reason, /wallet_journal_changed/, `claim ${claim}: the hold names the journal`);
    await w.restart();
  }
  assert.deepEqual(w.effects.deliverySubmit, [], 'the plain capability is never asked');
  w.useDeliveryJournal(true); await w.restart();
  const answer = await claimUntilReady(p, tx);
  assert.equal(answer.delivery?.status, 'delivery-ready', shown(answer));
  assert.equal(w.effects.deliverySigned.length, 1, 'the journal signs the order once');
  assert.equal(w.createsAt(deliverable), 1);
});

test('a Deliverable CREATE the journal kept is not signed again by a capability whose reader proves nothing was signed, once the host restarts without the journal', async (t) => {
  const w = await world(t, { deliveryJournal: true });
  const p = await w.purchase(), tx = p.pay(), deliverable = `dacs4:deliverable:${p.jobId}`;
  w.faults.deliveryBroadcast.push('throw');
  assert.equal((await p.claim(tx)).error, 'seller_unavailable');
  w.useDeliveryJournal(false); await w.restart();
  w.faults.deliveryReconcile.push('absent', 'absent');
  w.faults.deliveryRead.push('proven-unsigned', 'proven-unsigned');
  await p.claim(tx);
  assert.deepEqual(w.effects.deliverySubmit, [], 'the plain capability signs no second CREATE');
  w.faults.deliveryReconcile.length = 0; w.faults.deliveryRead.length = 0;
  w.useDeliveryJournal(true); await w.restart();
  const answer = await claimUntilReady(p, tx);
  assert.equal(answer.delivery?.status, 'delivery-ready', shown(answer));
  assert.deepEqual(w.effects.deliverySignCreate, [deliverable], 'the kept CREATE is sent again; no second signature');
  assert.equal(w.createsAt(deliverable), 1);
});

test('a fulfilment this seller never submitted is asked of the journal as unsigned when the journal is enabled after a failed submission by another capability', async (t) => {
  const w = await world(t, { deliveryJournal: true });
  const p = await w.purchase(), tx = p.pay(), deliverable = `dacs4:deliverable:${p.jobId}`;
  w.useDeliveryJournal(false); await w.restart();
  w.faults.deliverySubmit.push('fail');
  assert.equal((await p.claim(tx)).error, 'seller_unavailable');
  await w.editRetainedSession(p.jobId, (session) => { delete session.deliverySentReport; delete session.deliverySubmitted; delete session.deliveryAdapter; });
  w.useDeliveryJournal(true); await w.restart();
  const answer = await claimUntilReady(p, tx);
  assert.equal(answer.delivery?.status, 'delivery-ready', shown(answer));
  assert.deepEqual(w.effects.deliverySignCreate, [deliverable], 'the journal signs the order once');
  assert.equal(w.createsAt(deliverable), 1);
});

test('a Deliverable wallet journal that fails when asked keeps the order held with its cause, and the order is delivered once it answers', async (t) => {
  const w = await world(t, { deliveryJournal: true });
  const p = await w.purchase(), tx = p.pay(), deliverable = `dacs4:deliverable:${p.jobId}`;
  w.faults.deliveryBroadcast.push('throw');
  assert.equal((await p.claim(tx)).error, 'seller_unavailable');
  w.deliveryWallet().close();
  const held = await p.claim(tx);
  assert.equal(held.delivery?.status, 'held', shown(held));
  assert.match(held.delivery.reason, /not open/, 'the journal\'s own error is the cause');
  w.replaceDeliveryWallet('delivery-wallet-journal.sqlite'); await w.restart();
  await p.claim(tx);
  assert.equal((await p.claim(tx)).delivery?.status, 'delivery-ready');
  assert.deepEqual(w.effects.deliverySignCreate, [deliverable]);
});

test('the host takes the Deliverable resume only from the journal whose guarded submit the capability is: a scripted answer, another journal, the evidence journal or an unguarded capability is refused', async (t) => {
  const w = await world(t, { deliveryJournal: true }), plain = await world(t);
  const other = w.openDeliveryJournal('other-delivery-journal.sqlite');
  t.after(() => other.close());
  const journal = w.deliveryWallet(), capability = (operations) => createNativeDemDeliveryCapability({ authority: 'TEST-host-native-delivery',
    reconcile: async () => ({}), read: async () => ({}), verifyReceipt: async () => 'valid', ...operations });
  for (const [label, changes] of [['a scripted resume', { resumeDeliverableCreate: async () => ({ status: 'unsigned' }) }],
    ['another journal\'s resume', { resumeDeliverableCreate: other.resume }],
    ['the evidence journal\'s question', { resumeDeliverableCreate: w.walletJournal().reconcilePaymentEvidence }],
    ['the journal\'s resume over a capability that is not its submit', { nativeDemDelivery: plain.capabilities().nativeDemDelivery }],
    ['the journal\'s capability without its resume', { resumeDeliverableCreate: undefined }],
    ['a capability whose submitAuthorized is a wrapper', { nativeDemDelivery: capability({ submit: journal.submitAuthorized, submitAuthorized: (input, authorize) => journal.submitAuthorized(input, authorize) }) }],
    ['a capability with no guarded submit', { nativeDemDelivery: capability({ submit: journal.submitAuthorized }) }],
    ['a capability whose submit is not the guarded one', { nativeDemDelivery: capability({ submitAuthorized: journal.submitAuthorized, submit: async () => ({ status: 'accepted', reconciliationId: 'TEST' }) }) }]]) {
    await assert.rejects(w.startShipped({ dataDirectory: unheldDirectory(t), ...changes }), { name: 'TypeError', message: /resumeDeliverableCreate/ }, label);
  }
});

// Under the host's TP-1 G3 orchestrator mode the seller's identity is the
// Listing's own bundle exactly: a fresh session presentation is refused, whether
// the seller signed it or not.
test('the host takes only the Listing seller bundle to delivery and refuses a session presentation, signed or forged', async (t) => {
  const w = await world(t);
  const p = await w.purchase(), tx = p.pay();
  const seller = p.agreement.parties.find((party) => party.role === 'seller');
  assert.equal(seller.bundleHash, core.identityBundleHash(w.listing.seller.identity), 'the Agreement carries the Listing bundle');
  const answer = await p.claim(tx);
  assert.equal(answer.delivery?.status, 'delivery-ready', shown(answer));
  for (const sellerPresentation of ['session', 'forged']) {
    const presented = await world(t, { sellerPresentation });
    await assert.rejects(presented.purchase(), /the seller signs the vetted Agreement: .*seller identity differs: the seller bundle is not exactly the Listing identity/, sellerPresentation);
  }
});

// A signer that fails while signing the payment evidence released no
// signature: the next claim signs the same evidence and the order is delivered.
test('a seller signer failure while signing the payment evidence does not strand the paid order, also across a restart', async (t) => {
  const w = await world(t);
  for (const restart of [false, true]) {
    const p = await w.purchase(), tx = p.pay();
    w.faults.sign.push('throw-evidence');
    const refused = await p.claim(tx);
    assert.deepEqual([refused.status, refused.reason, refused.step], ['indeterminate', 'seller_native_evidence_not_started', 'evidence-signing'], shown(refused));
    if (restart) await w.restart();
    const answer = await p.claim(tx);
    assert.equal(answer.delivery?.status, 'delivery-ready', `restart ${restart}: ${shown(answer)}`);
    assert.equal(w.createsAt(paymentAddress(p)), 1);
  }
});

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

// The claim binds the settlement to the job before it writes its checkpoint. A
// claim that stops between the two leaves the settlement bound and no payment in
// the session, and the payment observer then must not answer that no payment exists.
test('a payment claim that stopped between the settlement bind and its checkpoint never reads as absent after a restart', async (t) => {
  const w = await world(t), p = await w.purchase(), tx = p.pay();
  w.faults.sign.push('throw-evidence');
  const refused = await p.claim(tx);
  assert.deepEqual([refused.status, refused.reason], ['indeterminate', 'seller_native_evidence_not_started'], shown(refused));
  const view = await w.retainedSession(p.jobId);
  assert.equal(view.settlementBound, true);
  for (const member of ['payment', 'paymentWork', 'nativeEvidenceWork']) assert.equal(view[member], undefined, member);
  const { observe, reads } = paymentObserverOver(w, () => view);
  const refusal = await observe(p.jobId, view.agreementHash);
  assert.deepEqual([refusal.code, refusal.message], ['payment_unverified', 'a settlement is bound to the job without its payment reference'], shown(refusal));
  assert.deepEqual([reads.identity, reads.transfer], [0, 0], 'no chain read');
  await w.restart();
  const answer = await p.claim(tx);
  assert.equal(answer.status, 'payment-evidenced', shown(answer));
  assert.equal(w.createsAt(paymentAddress(p)), 1, 'one CREATE');
  assert.ok((await w.retainedSession(p.jobId)).nativeEvidenceWork, 'the retry wrote the checkpoint');
});

test('the durable session view reports no bound settlement before any payment, without storing the flag', async (t) => {
  const w = await world(t), p = await w.purchase();
  const before = storedSessionRow(w, p.jobId);
  const view = await w.retainedSession(p.jobId);
  assert.ok(Object.hasOwn(view, 'settlementBound'));
  assert.equal(view.settlementBound, false);
  assert.equal(storedSessionRow(w, p.jobId), before, 'reading the view changed nothing');
  assert.ok(!before.includes('settlementBound'), 'the stored session has no such member');
});

test('the durable session view sees a settlement bound by the running seller without a restart', async (t) => {
  const w = await world(t), p = await w.purchase(), tx = p.pay();
  assert.equal(w.liveDurableSession(p.jobId).settlementBound, false);
  w.faults.sign.push('throw-evidence');
  assert.equal((await p.claim(tx)).status, 'indeterminate');
  assert.equal(w.liveDurableSession(p.jobId).settlementBound, true, 'the bind is seen on the next read');
  await w.retainedSession(p.jobId);
  assert.ok(!storedSessionRow(w, p.jobId).includes('settlementBound'), 'the stored session has no such member');
});

test('an unreadable settlement table makes the view throw and the payment observer refuse', async (t) => {
  const w = await world(t), p = await w.purchase();
  const failure = new Error('TEST settlement table unreadable'), prepare = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function (sql, ...args) { if (sql === 'SELECT 1 FROM seller_settlements WHERE job=?') throw failure; return prepare.call(this, sql, ...args); };
  try {
    assert.throws(() => w.liveDurableSession(p.jobId), (error) => error === failure);
    const { observe, reads } = paymentObserverOver(w, (jobId) => w.liveDurableSession(jobId));
    const refusal = await observe(p.jobId, p.agreementHash);
    assert.deepEqual([refusal.code, refusal.cause], ['payment_unverified', failure], shown(refusal));
    assert.deepEqual([reads.identity, reads.transfer], [0, 0]);
  } finally { DatabaseSync.prototype.prepare = prepare; }
});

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

for (const [label, unread, told] of UNREAD_BLOCKS) test(`a Deliverable receipt whose block ${label} at its last check signs no delivery evidence, and the next claim finishes the order once`, async (t) => {
  const w = await world(t, { deliveryEvidenceEnabled: true }), p = await w.purchase(), tx = p.pay();
  // The Deliverable reads back whole; only the check of its receipt after that read, which names no projection, meets the unread block.
  w.faults.beforeDeliveryVerify = ({ logicalAddress, signedProjection }) => { if (signedProjection === undefined) unreadBlockOf(w, logicalAddress, unread); };
  const held = await p.claim(tx);
  assert.deepEqual([held.status, held.delivery?.status], ['payment-evidenced', 'held'], shown(held));
  assert.ok(held.delivery.reason.includes(`native delivery receipt is ${told} at its last check`), shown(held.delivery));
  assert.deepEqual(signedEvidence(w), [held.evidenceHash], 'only the payment evidence is signed');
  assert.deepEqual(w.effects.published.filter((kind) => kind === 'SettlementEvidence'), [], 'no delivery evidence is sent');
  w.faults.beforeDeliveryVerify = null; readBlocks(w);
  assertFinishedOnce(w, p, await p.claim(tx), { deliveryEvidence: true });
  assert.equal(w.effects.published.filter((kind) => kind === 'SettlementEvidence').length, 1, 'one delivery evidence record');
});

// A claim that ends after the payment evidence is on chain and retained, and before the Deliverable is signed.
const claimWithoutDelivery = async (w, p, tx) => {
  w.faults.deliverySubmit.push('refuse');
  const first = await p.claim(tx);
  assert.notEqual(first.delivery?.status, 'delivery-ready', shown(first));
  assert.deepEqual([w.createsAt(paymentAddress(p)), w.createsAt(deliverableOf(p))], [1, 0]);
};

test('a retained payment evidence receipt whose block is unread at its own check keeps the paid order held, and the next claim finishes it once', async (t) => {
  const w = await world(t), p = await w.purchase(), tx = p.pay();
  await claimWithoutDelivery(w, p, tx);
  // The evidence is read and its fresh receipt checked first; the third read of its block is the retained receipt's own.
  const { blockNumber } = w.node.inclusion(w.signedCreate(paymentAddress(p)).hash);
  let reads = 0;
  w.node.faults.block = (block) => (block?.number === blockNumber && ++reads === 3 ? { ...block, status: 'derived' } : block);
  const held = await p.claim(tx);
  assert.deepEqual([held.status, held.readback, held.reason], ['held', 'indeterminate', 'native-retained-receipt-unconfirmed-or-different'], shown(held));
  readBlocks(w);
  assertFinishedOnce(w, p, await p.claim(tx));
});

// Changes the permits in the seller's own store. Returns what puts the store back as it was.
const editPermits = (w, edit) => {
  const file = join(w.dataDirectory, 'seller', 'sdk-receipts', 'seller-receipts.json'), kept = readFileSync(file, 'utf8'), state = JSON.parse(kept);
  edit(state);
  writeFileSync(file, JSON.stringify(state));
  return () => writeFileSync(file, kept);
};

for (const restart of [false, true]) test(`a permit row the seller's store does not have keeps the paid order held, and the order is finished once with the row back${restart ? ', also across a restart' : ''}`, async (t) => {
  const w = await world(t), p = await w.purchase(), tx = p.pay();
  await claimWithoutDelivery(w, p, tx);
  const restorePermits = editPermits(w, (state) => { state.records = {}; state.permits = {}; });
  if (restart) await w.restart();
  const held = await p.claim(tx);
  assert.deepEqual([held.status, held.readback, held.reason], ['held', 'indeterminate', 'seller_native_evidence_permit_unread'], shown(held));
  assert.equal(w.createsAt(deliverableOf(p)), 0, 'nothing is delivered');
  restorePermits();
  if (restart) await w.restart();
  assertFinishedOnce(w, p, await p.claim(tx));
});

test('a permit that was read and carries another authorization stays refused', async (t) => {
  const w = await world(t), p = await w.purchase(), tx = p.pay();
  await claimWithoutDelivery(w, p, tx);
  editPermits(w, (state) => { for (const { selected, consumed } of Object.values(state.records)) (consumed?.claim ?? selected).authorization.railRegistryVersion += 1; });
  const refused = await p.claim(tx);
  assert.deepEqual([refused.status, refused.readback, refused.reason], ['held', 'rejected', 'seller_native_evidence_permit_mismatch'], shown(refused));
  assert.equal(w.createsAt(deliverableOf(p)), 0, 'nothing is delivered');
});

test('a retained signed projection that does not parse keeps the paid order held, and the order is finished once with the projection readable again', async (t) => {
  const w = await world(t), p = await w.purchase(), tx = p.pay();
  await claimWithoutDelivery(w, p, tx);
  let retained;
  await w.editRetainedSession(p.jobId, ({ nativeEvidenceWork: work }) => { retained = work.publicSignedProjectionJson; work.publicSignedProjectionJson = retained.slice(0, -1); });
  const held = await p.claim(tx);
  assert.deepEqual([held.status, held.readback, held.reason], ['held', 'indeterminate', 'seller_native_evidence_projection_unreadable'], shown(held));
  await w.editRetainedSession(p.jobId, ({ nativeEvidenceWork: work }) => { work.publicSignedProjectionJson = retained; });
  assertFinishedOnce(w, p, await p.claim(tx));
});

test('a retained signed projection that parses and differs from the one on chain stays refused', async (t) => {
  const w = await world(t), p = await w.purchase(), tx = p.pay();
  await claimWithoutDelivery(w, p, tx);
  await w.editRetainedSession(p.jobId, ({ nativeEvidenceWork: work }) => {
    const projection = JSON.parse(work.publicSignedProjectionJson);
    projection.content.nonce += 1;
    work.publicSignedProjectionJson = JSON.stringify(projection);
  });
  const refused = await p.claim(tx);
  assert.deepEqual([refused.status, refused.readback, refused.reason], ['held', 'rejected', 'seller_native_evidence_projection_bytes_mismatch'], shown(refused));
  assert.equal(w.createsAt(deliverableOf(p)), 0, 'nothing is delivered');
});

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

for (const restart of [false, true]) test(`a settlement row that cannot be read after the payment verified leaves the claim open, and the buyer's next claim finishes the order once${restart ? ', also across a restart' : ''}`, async (t) => {
  const w = await world(t), p = await w.purchase(), tx = p.pay();
  failNextCreditRead(t);
  const open = await p.claim(tx);
  assert.deepEqual([open.status, open.reason, open.step], ['indeterminate', 'seller_native_evidence_not_started', 'payment-intake'], shown(open));
  assert.deepEqual(signedEvidence(w), [], 'nothing is signed');
  assert.equal(w.effects.signCreate.length, 0);
  if (restart) await w.restart();
  assertFinishedOnce(w, p, await p.claim(tx));
});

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
for (const [label, answerOther] of OTHER_ANSWERS) for (const restart of [false, true]) test(`a transfer read answered with ${label} leaves the claim open, and the buyer's next claim finishes the order once${restart ? ', also across a restart' : ''}`, async (t) => {
  const w = await world(t), p = await w.purchase(), tx = p.pay();
  answerOther(w, tx);
  const open = await p.claim(tx);
  assert.deepEqual([open.status, open.reason], ['indeterminate', 'demos-unavailable'], shown(open));
  assert.deepEqual(signedEvidence(w), [], 'nothing is signed');
  assert.equal(w.effects.signCreate.length, 0);
  if (restart) await w.restart();
  readBlocks(w); w.node.faults.answeredHash = (hash) => hash;
  assertFinishedOnce(w, p, await p.claim(tx));
});

test('an observation the payment intake cannot classify leaves the claim open, and the buyer\'s next claim finishes the order once', async (t) => {
  let unclassified = true;
  const w = await world(t, { hostOptions: { afterPaymentObservation: async ({ observation }) => { if (unclassified) observation.status = 'TEST-unclassified'; } } });
  const p = await w.purchase(), tx = p.pay();
  const open = await p.claim(tx);
  assert.deepEqual([open.status, open.reason], ['indeterminate', 'demos-observation-invalid-result'], shown(open));
  assert.deepEqual(signedEvidence(w), [], 'nothing is signed');
  unclassified = false;
  await w.restart();
  assertFinishedOnce(w, p, await p.claim(tx));
});

test('a transfer that was read and does not pay the Agreement stays refused', async (t) => {
  const w = await world(t, { hostOptions: { afterPaymentObservation: async ({ observation }) => { observation.amountOs = String(BigInt(observation.amountOs) - 1n); } } });
  const p = await w.purchase(), tx = p.pay();
  for (const claim of [1, 2]) {
    const refused = await p.claim(tx);
    assert.deepEqual([refused.status, refused.reason], ['rejected', 'payment-amount-mismatch'], `claim ${claim}: ${shown(refused)}`);
  }
  assert.deepEqual(signedEvidence(w), [], 'nothing is signed');
});

// Every signature and send goes through the seller's own durable stores and both wallet journals.
test('a paid order whose reads come late, across restarts, is delivered exactly once and never asks the buyer to pay again', async (t) => {
  const w = await world(t, { deliveryJournal: true, deliveryEvidenceEnabled: true }), p = await w.purchase(), tx = p.pay();
  const transfer = w.node.inclusion(tx).blockNumber;
  for (const [label, unread] of UNREAD_BLOCKS) {
    w.node.faults.block = (block) => (block?.number === transfer ? unread(block) : block);
    const open = await p.claim(tx);
    assert.equal(open.status, 'indeterminate', `the transfer's block ${label}: ${shown(open)}`);
  }
  assert.deepEqual(signedEvidence(w), [], 'nothing is signed about a payment not read yet');
  await w.restart(); readBlocks(w);
  failNextCreditRead(t);
  assert.equal((await p.claim(tx)).status, 'indeterminate');
  w.faults.beforeDeliveryVerify = ({ logicalAddress, signedProjection }) => { if (signedProjection === undefined) unreadBlockOf(w, logicalAddress, () => null); };
  const held = await p.claim(tx);
  assert.deepEqual([held.status, held.delivery?.status], ['payment-evidenced', 'held'], shown(held));
  w.restartWallet(); await w.restart();
  w.faults.beforeDeliveryVerify = null; readBlocks(w);
  const done = await p.claim(tx);
  assertFinishedOnce(w, p, done, { deliveryEvidence: true });
  assert.deepEqual([w.effects.signed.length, w.effects.broadcast.length], [1, 1], 'the payment evidence CREATE is signed and sent once');
  assert.deepEqual([w.effects.deliverySigned.length, w.effects.deliveryBroadcast.length], [1, 1], 'the Deliverable CREATE is signed and sent once');
  assert.deepEqual(await p.claim(tx), done, 'a repeated claim answers the same');
});

// The transport admits a 0x-prefixed transaction hash; the agent reads it as
// core payment intake does.
test('a payment claimed with a 0x-prefixed transaction hash is delivered, its evidence naming the plain hash', async (t) => {
  const w = await world(t);
  const p = await w.purchase(), tx = p.pay();
  const answer = await p.claim(`0x${tx}`);
  assert.equal(answer.delivery?.status, 'delivery-ready', shown(answer));
  assert.equal(w.writtenAt(paymentAddress(p)).paymentTxRefs[0].txHash, tx);
  assert.equal((await p.claim(`0x${tx}`)).delivery?.status, 'delivery-ready');
});

// A held paid claim whose next run a gate refuses (a rotated steward key
// refuses its pinned rail) keeps its effect and slot: a different claim in the
// meantime is refused, never bound to the job, and the paid claim is delivered.
test('a gate that refuses a held paid claim for now keeps it bound to the job: another claim cannot take it, and the claim is delivered once the gate passes', async (t) => {
  const w = await world(t);
  const p = await w.purchase(), tx = p.pay(), name = core.logicalToStorageProgramName(paymentAddress(p)), original = w.rails.authority;
  w.node.faults.indexEmpty = (programName) => programName === name;
  // A retained CREATE can bypass the name index; keep its transaction unreadable too.
  w.node.faults.transactionDown = (hash) => hash === w.signedCreate(paymentAddress(p))?.hash;
  assert.equal((await p.claim(tx)).status, 'held');
  w.rails.authority = w.otherRail(); await w.restart();
  assert.equal((await p.claim(tx)).error, 'seller_unavailable', 'the pinned rail is refused for now');
  w.rails.authority = original; await w.restart();
  const second = p.pay();
  const signedBefore = w.effects.signCreate.length;
  assert.equal((await p.claim(`0x${tx}`)).status, 'held', 'the normalized transaction resumes the same retained claim');
  assert.equal((await p.claim(second)).error, 'seller_unavailable', 'a different transaction cannot replace retained work');
  assert.equal(w.effects.signCreate.length, signedBefore, 'neither retry signs another evidence CREATE');
  w.node.faults.indexEmpty = () => false;
  w.node.faults.transactionDown = () => false;
  const answer = await p.claim(tx);
  assert.equal(answer.delivery?.status, 'delivery-ready', shown(answer));
  await w.restart();
  assert.equal((await p.claim(tx)).delivery?.status, 'delivery-ready');
});

// DACS-4 PC-7(b): a lost or replaced wallet-journal file keeps nothing of the
// anchor already sent; the agent never asks it about that attempt, so nothing
// is signed twice, and the order goes on once the one CREATE reads back.
test('a replaced wallet-journal file never signs a second evidence CREATE for an anchor the earlier one sent', async (t) => {
  const w = await world(t);
  const p = await w.purchase(), tx = p.pay(), address = paymentAddress(p), name = core.logicalToStorageProgramName(address);
  w.node.faults.indexEmpty = (programName) => programName === name;
  // Keep the original signed CREATE pending so reconciliation must consult its owning journal.
  w.faults.broadcast.push('drop');
  assert.equal((await p.claim(tx)).anchorOutcome, 'sent');
  w.replaceWallet('replaced-wallet-journal.sqlite'); await w.restart();
  for (const claim of [1, 2]) {
    const held = await p.claim(tx);
    assert.ok(['held','payment-evidenced'].includes(held.status),shown(held));
    assert.equal(held.anchorError?.code, 'wallet_journal_changed', shown(held));
  }
  // The original bytes can still land after the journal file was replaced.
  w.node.rebroadcast(w.signedCreate(address).hash);
  assert.deepEqual(w.effects.signCreate, [address], 'signed once');
  assert.equal(w.createsAt(address), 1);
  w.node.faults.indexEmpty = () => false;
  assert.equal((await p.claim(tx)).delivery?.status, 'delivery-ready');
  assert.equal(w.createsAt(address), 1);
});

// The agent's own reconciliation of an uncertain payment claim for a request
// whose session delegation expired (readOnly) runs nothing that can sign or send.
test('read-only reconciliation of a held payment claim neither signs nor sends: it is not run again', async (t) => {
  const w = await world(t);
  const p = await w.purchase(), tx = p.pay(), address = paymentAddress(p), name = core.logicalToStorageProgramName(address);
  w.node.faults.indexEmpty = (programName) => programName === name;
  // A retained signed projection reads its transaction directly, independently
  // of the name index. Keep that read unavailable so this is still held work.
  w.node.faults.transactionDown = (hash) => hash === w.signedCreate(address)?.hash;
  assert.equal((await p.claim(tx)).status, 'held');
  const agent = await w.agentFor();
  try {
    const before = { signCreate: [...w.effects.signCreate], broadcast: w.effects.broadcast.length };
    const proof = await agent.reconcileTransport({ ...(await w.signedClaim(p, tx)), readOnly: true });
    assert.equal(proof.disposition, 'indeterminate', shown(proof));
    assert.match(proof.reason, /peer_delegation_expired/);
    assert.deepEqual({ signCreate: w.effects.signCreate, broadcast: w.effects.broadcast.length }, before, 'nothing signed or broadcast');
    assert.equal((await agent.reconcileTransport(await w.signedClaim(p, tx))).disposition, 'retry', 'control: a live request runs the retained work');
  } finally { agent.close(); }
});

// The payment-evidence consumer refuses a bare non-loopback origin; only an exact
// opaque source capability can authorize its pinned origin. A delivery capability
// refuses an authority that is not a TEST- label or a bound TP-1 token.
test('a bare non-loopback node endpoint, an unregistered source and a non-TEST authority are refused', () => {
  for (const rpcUrl of ['https://node2.demos.sh/', 'http://node2.demos.sh/', 'http://localhost:53550/', 'http://127.0.0.1:9/node']) {
    assert.throws(() => createNativePaymentEvidenceConsumer({ rpcUrl }), { name: 'TypeError', message: /owned literal loopback or the exact opaque source/ }, rpcUrl);
  }
  assert.throws(() => createNativePaymentEvidenceConsumer({ rpcUrl: 'https://node2.demos.sh/', sourceCapability: {} }), { name: 'TypeError', message: /exact opaque SettlementEvidence source capability/ });
  const operations = { submit: async () => null, reconcile: async () => null, read: async () => null, verifyReceipt: async () => null };
  assert.throws(() => createNativeDemDeliveryCapability({ authority: 'node2.demos.sh', ...operations }), { name: 'TypeError', message: /explicit TEST authority/ });
  assert.doesNotThrow(() => createNativeDemDeliveryCapability({ authority: 'TEST-scope', ...operations }));
});

test('a paid native order with an additive signature field in its DeliverableSpec reaches delivery, including restart', async (t) => {
  const w = await world(t, { deliverableExtension: { signature: { format: 'TEST-spec-extension' } } });
  const p = await w.purchase(), tx = p.pay();
  const answer = await p.claim(tx);
  assert.equal(answer.status, 'payment-evidenced', shown(answer));
  assert.equal(answer.delivery?.status, 'delivery-ready', shown(answer));
  await w.restart();
  assert.equal((await p.claim(tx)).delivery?.status, 'delivery-ready');
  assert.equal(w.createsAt(`dacs4:deliverable:${p.jobId}`), 1);
});

test('a supersession decision lost before the agent checkpoint replays after restart and delivers once', async (t) => {
  const w = await world(t), p = await w.purchase(), tx = p.pay(), address = paymentAddress(p);
  w.faults.broadcast.push('drop');
  assert.equal((await p.claim(tx)).status, 'held');
  const old = w.signedCreate(address);
  await w.purchase(); // Its commitment overtakes the dropped evidence nonce.
  const kept = await w.retainedSession(p.jobId); // Stop the host before the cut.
  const reconcile = () => w.walletJournal().reconcilePaymentEvidence({ logicalAddress: address,
    artifact: kept.nativeEvidenceWork.evidence, writer: w.sellerKey.claim, artifactKind: 'SettlementEvidence', jobId: p.jobId,
    receiptContentHash: kept.nativeEvidenceWork.intake.evidenceHash,
    attempt: { outcome: kept.nativeEvidenceWork.anchorOutcome, answer: { txHash: old.hash } } });
  await assert.rejects(reconcile(), { code: 'wallet_journal_conflict', message: /stays held, nothing is signed again/ }, 'a used nonce supersedes nothing');
  w.node.proveOver(old.hash);
  const answer = await reconcile();
  assert.equal(answer.status, 'unsigned');
  assert.equal(answer.txHash, old.hash);
  // Process death here: the wallet decision is durable, the agent saw none of it.
  w.restartWallet(); await w.restart();
  const delivered = await p.claim(tx);
  assert.equal(delivered.delivery?.status, 'delivery-ready', shown(delivered));
  assert.equal(w.createsAt(address), 1);
  assert.equal(w.effects.signed.length, 2);
});

test('a commitment readback outage holds the first payment claim before dispatch and recovers', async (t) => {
  const w = await world(t), p = await w.purchase(), tx = p.pay();
  let outage = 1;
  w.node.faults.programDown = () => outage-- > 0;
  const held = await p.claim(tx);
  assert.equal(outage, 0, 'the commitment was asked for once');
  assert.deepEqual(held, { error: 'seller_unavailable', status: undefined, causeCode: 'client-sign' });
  assert.equal(w.effects.signCreate.length, 0);
  await w.restart();
  const answer = await p.claim(tx);
  assert.equal(answer.delivery?.status, 'delivery-ready', shown(answer));
  assert.equal(w.createsAt(paymentAddress(p)), 1);
});

test('a commitment the chain no longer has holds a payment claim: no evidence is signed and nothing is delivered until it is back', async (t) => {
  const w = await world(t), p = await w.purchase(), tx = p.pay(), name = core.logicalToStorageProgramName(`dacs3:commit:${p.jobId}`);
  w.node.faults.programGone = (programName) => programName === name;
  for (const restart of [false, true]) {
    if (restart) await w.restart();
    const answer = await p.claim(tx);
    assert.equal(answer.error, 'seller_unavailable', shown(answer));
    assert.deepEqual([w.effects.signCreate, w.effects.broadcast.length, w.effects.deliverySubmit], [[], 0, []], 'nothing is signed, sent or delivered');
  }
  w.node.faults.programGone = () => false;
  assert.equal((await p.claim(tx)).status, 'payment-evidenced');
  assert.equal(w.createsAt(paymentAddress(p)), 1);
});

// The commitment is read at the address the seller's own records name and authenticated there. The name index is asked after it, only for
// a second program of the same owner, and a search that does not answer takes nothing from a record that was authenticated.
test('a name index that does not answer holds no payment claim whose commitment reads back at its known address', async (t) => {
  const w = await world(t), p = await w.purchase(), tx = p.pay(), name = core.logicalToStorageProgramName(`dacs3:commit:${p.jobId}`);
  let refused = 0;
  w.node.faults.indexDown = (programName) => programName === name && (refused += 1) > 0;
  const answer = await p.claim(tx);
  assert.ok(refused > 0, 'the search for the commitment was refused');
  assert.equal(answer.status, 'payment-evidenced', shown(answer));
  assert.equal(w.createsAt(paymentAddress(p)), 1);
});


test('a paid order resumes once after restart with a rotated steward and trusted historical key; new orders pin the new steward', async (t) => {
  const w = await world(t);
  const p = await w.purchase(), tx = p.pay(), address = paymentAddress(p);
  w.faults.signCreate.push('throw');
  assert.notEqual((await p.claim(tx)).status, 'payment-evidenced');
  const previous = w.rails.authority;
  w.rails.authority = { ...w.otherRail(), historicalStewards: [{ stewardClaim: previous.stewardClaim, stewardPublicKey: previous.stewardPublicKey }] };
  await w.restart();
  const answer = await p.claim(tx);
  assert.equal(answer.status, 'payment-evidenced', shown(answer));
  assert.equal(answer.delivery?.status, 'delivery-ready', shown(answer));
  await w.restart();
  assert.equal((await p.claim(tx)).delivery?.status, 'delivery-ready');
  assert.equal(w.createsAt(address), 1);
  assert.equal(w.createsAt(`dacs4:deliverable:${p.jobId}`), 1);
  const next = await w.purchase();
  const session = await w.retainedSession(next.jobId);
  assert.equal(session.railPin.rail.signature.signer, w.rails.authority.stewardClaim);
  assert.notEqual(session.railPin.rail.signature.signer, previous.stewardClaim);
});

test('complete payload digest includes a top-level signature and survives restart', async (t) => {
  const w = await world(t, { deliverableProducer: report({ signature: { application: 'opaque report data' } }) });
  const p = await w.purchase(), tx = p.pay();
  const first = await p.claim(tx);
  assert.equal(first.delivery?.status, 'delivery-ready', shown(first));
  const payload = w.writtenAt(`dacs4:deliverable:${p.jobId}`), digest = core.sha256Hex(core.canonicalize(payload));
  assert.notEqual(digest, core.contentHash(payload));
  assert.equal(first.delivery.contentHash, digest);
  assert.equal(first.delivery.deliveryBinding.payloadHash, digest);
  await w.restart();
  assert.equal((await p.claim(tx)).delivery?.contentHash, digest);
  assert.equal(w.effects.deliverySubmit.length, 1);
});

test('a Promise producer gives a clear deterministic synchronous contract error', async (t) => {
  let asynchronous = false;
  const w = await world(t, { deliverableProducer: (input) => (asynchronous ? Promise.resolve(report()(input)) : report()(input)) });
  const p = await w.purchase();
  asynchronous = true;
  const answer = await p.claim(p.pay());
  assert.equal(answer.delivery?.status, 'held', shown(answer));
  assert.match(answer.delivery.reason, /must synchronously return deterministic JSON/);
  assert.deepEqual(w.effects.deliverySubmit, []);
});

test('declared delivery schema is enforced before publication; conforming payload is delivered', async (t) => {
  const schemaUrl = 'urn:TEST:report-with-mustHave';
  const deliverySchemaVerifier = { schemaUrl, verify: ({ cleartextPayload }) => ({ disposition: typeof cleartextPayload.mustHave === 'string' ? 'valid' : 'invalid' }) };
  for (const valid of [false, true]) {
    let conforming = true;
    const w = await world(t, { deliverableExtension: { schemaUrl }, deliverySchemaVerifier, deliverableProducer: (input) => report(conforming ? { mustHave: 'present' } : {})(input) });
    const p = await w.purchase();
    conforming = valid;
    const answer = await p.claim(p.pay());
    assert.equal(answer.delivery?.status, valid ? 'delivery-ready' : 'held', shown(answer));
    assert.equal(w.effects.deliverySubmit.length, valid ? 1 : 0);
  }
  const w = await world(t);
  const agent = await w.agentFor(); agent.close();
  await assert.rejects(w.startShipped({ deliverySchemaVerifier: null }), /unsupported delivery schema/);
  await assert.rejects(w.startShipped({ deliverySchemaVerifier: { ...deliverySchemaVerifier, schemaUrl: 'urn:wrong' } }), /unsupported delivery schema/);
});

test('foreign same-name binary programs do not obstruct authentic seller evidence or delivery', async (t) => {
  const w = await world(t), p = await w.purchase(), tx = p.pay();
  const address = 'stor-' + 'fa'.repeat(20);
  w.node.programs.set(address, { success: true, storageAddress: address, owner: w.buyerKey.address, programName: core.logicalToStorageProgramName(paymentAddress(p)), data: 'binary program', metadata: null });
  const answer = await p.claim(tx);
  assert.equal(answer.delivery?.status, 'delivery-ready', shown(answer));
  assert.equal(w.effects.deliverySubmit.length, 1);
});

test('an unavailable schema verifier preserves the permit and recovers on retry, including after restart', async (t) => {
  for (const restart of [false, true]) {
    let available = true;
    const schemaUrl = 'urn:TEST:temporarily-unavailable-schema';
    const w = await world(t, { deliverableExtension: { schemaUrl }, deliverySchemaVerifier: {
      schemaUrl, verify: () => available ? { disposition: 'valid' } : { disposition: 'indeterminate', reason: 'TEST schema authority unavailable' },
    } });
    const p = await w.purchase(), tx = p.pay();
    available = false;
    const held = await p.claim(tx);
    assert.equal(held.delivery?.status, 'held', shown(held));
    assert.match(held.delivery.reason, /TEST schema authority unavailable/);
    assert.equal(w.effects.deliverySubmit.length, 0);
    if (restart) await w.restart();
    available = true;
    const done = await p.claim(tx);
    assert.equal(done.delivery?.status, 'delivery-ready', shown(done));
    assert.equal(w.effects.deliverySubmit.length, 1);
    assert.equal(w.createsAt(paymentAddress(p)), 1, 'recovery uses the original payment');
  }
});

// The application's schema verifier is awaited only until its deadline. A
// verifier that never answers, answers late, throws, or answers malformed or
// invalid holds the paid order before the permit is spent; the request (and
// so host.close) is not kept waiting, a late answer changes nothing, and the
// fixed verifier delivers the same order once.
for (const kind of ['never-settles', 'late', 'throws', 'malformed', 'invalid']) test(`a schema verifier that ${kind} holds the paid order with its permit unspent, and the fixed verifier delivers it once`, async (t) => {
  const schemaUrl = `urn:TEST:verifier-${kind}`;
  let fixed = true, aborted = 0;
  const broken = { 'never-settles': (_input, { signal }) => { signal.addEventListener('abort', () => aborted++); return new Promise(() => {}); },
    late: () => new Promise((resolve) => setTimeout(() => resolve({ disposition: 'valid' }), 400)),
    throws: () => { throw new Error('TEST verifier crashed'); },
    malformed: () => ({ disposition: 'valid', extra: true }),
    invalid: () => ({ disposition: 'invalid', reason: 'TEST not conforming' }) }[kind];
  const w = await world(t, { deliverableExtension: { schemaUrl }, deliverySchemaVerifier: { schemaUrl, timeoutMs: 200,
    verify: (input, options) => fixed ? { disposition: 'valid' } : broken(input, options) } });
  const p = await w.purchase(), tx = p.pay();
  fixed = false;
  const started = Date.now();
  const held = await p.claim(tx);
  assert.equal(held.delivery?.status, 'held', shown(held));
  assert.ok(Date.now() - started < 10_000, 'the claim is answered at the verifier deadline');
  if (kind === 'never-settles') assert.equal(aborted, 1, 'the abandoned verifier call is aborted');
  if (kind === 'late') await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(w.effects.deliverySubmit.length, 0);
  // retainedSession closes the host (it does not wait for the abandoned verifier); the restart opens it again.
  assert.equal((await w.retainedSession(p.jobId)).deliveryHold?.result?.code, 'delivery-preparation-indeterminate');
  await w.restart();
  fixed = true;
  const done = await p.claim(tx);
  assert.equal(done.delivery?.status, 'delivery-ready', shown(done));
  assert.equal(w.effects.deliverySubmit.length, 1);
  assert.equal(w.createsAt(`dacs4:deliverable:${p.jobId}`), 1);
});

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

test('an unspecified-size Listing with oversized actual output is refused before any Agreement', async (t) => {
  const producer = (input) => {
    const payload = report({ body: [''] })(input);
    payload.body[0] = 'a'.repeat(131073 - Buffer.byteLength(core.canonicalize(payload)));
    return payload;
  };
  const w = await world(t, { deliverableProducer: producer, omitExpectedSize: true });
  await assertInlineSizeRefused(w);
  await w.restart(); // The Listing can still reopen its retained state for recovery.
});

test('inline delivery refuses oversized Listings before signing and delivers the exact storage CREATE boundary', async (t) => {
  await assert.rejects(world(t, { deliverableExtension: { expectedSizeBytes: 132283 } }), /unsupported Listing: inline storage delivery/);
  await assert.rejects(world(t, { deliverableExtension: { expectedSizeBytes: 131073 } }), /unsupported Listing: inline storage delivery/);
  const size = 16384;
  const producer = (input) => {
    const payload = report({ body: [''] })(input);
    payload.body[0] = 'a'.repeat(size - Buffer.byteLength(core.canonicalize(payload)));
    return payload;
  };
  const w = await world(t, { deliverableExtension: { expectedSizeBytes: size }, deliverableProducer: producer });
  const p = await w.purchase(), answer = await p.claim(p.pay());
  assert.equal(answer.delivery?.status, 'delivery-ready', shown(answer));
  assert.equal(Buffer.byteLength(core.canonicalize(w.writtenAt(`dacs4:deliverable:${p.jobId}`))), size);
});

test('inline size admission accepts feasible minimal reports and refuses impossible declared sizes', async (t) => {
  const producer = ({ agreement, settlementId }) => ({ jobId: agreement.jobId, agreementHash: core.contentHash(agreement), settlementId });
  const w = await world(t, { schemaUrl: false, deliverableProducer: producer });
  const p = await w.purchase(), done = await p.claim(p.pay());
  assert.equal(done.delivery?.status, 'delivery-ready', shown(done));
  const size = Buffer.byteLength(core.canonicalize(w.writtenAt(`dacs4:deliverable:${p.jobId}`)));
  for (const expectedSizeBytes of [0, size - 1, size + 1, size + 4]) {
    const small = await world(t, { schemaUrl: false, deliverableProducer: producer, deliverableExtension: { expectedSizeBytes } });
    await assertInlineSizeRefused(small);
  }
  const extended = await world(t, { schemaUrl: false, deliverableProducer: input => ({ ...producer(input), '': 0 }) });
  const extra = await extended.purchase(), delivered = await extra.claim(extra.pay());
  assert.equal(delivered.delivery?.status, 'delivery-ready', shown(delivered));
  assert.equal(Buffer.byteLength(core.canonicalize(extended.writtenAt(`dacs4:deliverable:${extra.jobId}`))), size + 5);
});

test('producer size mismatches hold the paid permit and recover with corrected bytes, including restart', async (t) => {
  for (const [declared, actual] of [[16000, 4000], [4000, 131073]]) for (const restart of [false, true]) {
    let size = declared;
    const producer = (input) => {
      const payload = report({ body: [''] })(input);
      payload.body[0] = 'a'.repeat(size - Buffer.byteLength(core.canonicalize(payload)));
      return payload;
    };
    const w = await world(t, { deliverableExtension: { expectedSizeBytes: declared }, deliverableProducer: producer });
    const p = await w.purchase(), tx = p.pay();
    size = actual;
    const held = await p.claim(tx);
    assert.equal(held.delivery?.status, 'held', shown(held));
    assert.equal(w.effects.deliverySubmit.length, 0);
    if (restart) await w.restart();
    size = declared;
    const done = await p.claim(tx);
    assert.equal(done.delivery?.status, 'delivery-ready', shown(done));
    assert.match(held.delivery.reason, /inline delivery size/);
    assert.equal(Buffer.byteLength(core.canonicalize(w.writtenAt(`dacs4:deliverable:${p.jobId}`))), declared);
    assert.equal(w.effects.deliverySubmit.length, 1);
    assert.equal(w.createsAt(paymentAddress(p)), 1);
  }
});

test('host maxJobs above the default transport cap admits job 10001 with the ordinary nonce budget', async (t) => {
  const w = await world(t, { maxJobs: 20000 });
  const db = new DatabaseSync(join(w.dataDirectory, 'transport', 'transport.sqlite'));
  try {
    db.exec('BEGIN');
    const job = db.prepare('INSERT INTO peer_jobs VALUES (?, ?)');
    const profile = db.prepare('INSERT INTO kit_purchase_profiles VALUES (?, ?, ?)');
    for (let i = 0; i < 10000; i++) {
      const id = '01J8N4YV7YVYQ4DB7M8T'+String(++jobSequence).padStart(6,'0');
      job.run(id, '{}');
      profile.run(id, core.canonicalize(FIXTURE_PROFILE), w.capabilities().now());
    }
    db.exec('COMMIT');
    assert.equal(db.prepare('SELECT count(*) AS count FROM kit_purchase_profiles').get().count, 10000);
    assert.equal(db.prepare('SELECT count(*) AS count FROM peer_effects').get().count, 0);
  } finally { db.close(); }
  const p = await w.purchase();
  assert.equal((await p.claim(p.pay())).delivery?.status, 'delivery-ready');
});



test('a delivery evidence publisher outage remains retryable through crash reconciliation until publication completes', async (t) => {
  const w = await world(t, { deliveryEvidenceEnabled: true });
  const p = await w.purchase(), tx = p.pay();
  w.faults.artifactPublish.push('SettlementEvidence');
  const first = await p.claim(tx);
  assert.equal(first.delivery?.evidencePublication, 'held-readback-only', shown(first));
  await w.crashMidClaim(p, tx);
  w.beforeRetry();
  w.faults.artifactPublish.push('SettlementEvidence');
  const held = await p.claim(tx);
  assert.equal(held.delivery?.evidencePublication, 'held-readback-only', shown(held));
  await w.restart();
  const done = await p.claim(tx);
  assert.equal(done.delivery?.status, 'delivered', shown(done));
  assert.equal(done.delivery?.evidencePublication, 'native-read-back', shown(done));
  assert.equal(w.effects.published.filter(kind => kind === 'SettlementEvidence').length, 1);
  assert.equal(w.createsAt(paymentAddress(p)), 1);
  assert.equal(w.effects.deliverySubmit.length, 1);
});

test('ordinary commitments recover after Agreement-read and pre-publication failures, across restart, and never repeat a CREATE', async (t) => {
  for (const failure of ['agreement', 'publisher']) {
    const w = await world(t), p = await w.purchase({ commit: false });
    if (failure === 'agreement') w.faults.agreementRead.push('throw');
    else w.faults.artifactPublish.push('FinalityCommitmentRecord');
    await assert.rejects(p.client().commit(p.jobId));
    assert.equal(w.effects.published.length, 0);
    await w.restart();
    assert.equal((await p.client().commit(p.jobId)).status, 'committed', failure);
    assert.equal((await p.client().commit(p.jobId)).status, 'committed', failure);
    assert.equal(w.effects.published.filter(kind => kind === 'FinalityCommitmentRecord').length, 1);
  }
});

test('a commitment CREATE is not requested when the seller loses the job during the wallet\'s approval wait', async (t) => {
  const w = await world(t), p = await w.purchase({ commit: false });
  w.faults.artifactApproval = async (kind) => { if (kind === 'FinalityCommitmentRecord') w.loseJobLock(p.jobId); };
  await assert.rejects(p.client().commit(p.jobId));
  assert.equal(w.effects.published.filter(kind => kind === 'FinalityCommitmentRecord').length, 0, 'the wallet was asked for the commitment CREATE after the job was lost');
});

test('the native host delivers without the unused compatibility observer', async (t) => {
  const w = await world(t, { compatibilityObserver: false });
  const p = await w.purchase();
  assert.equal((await p.claim(p.pay())).delivery?.status, 'delivery-ready');
});


test('an uncertain commitment CREATE only reads back after restart and is never published twice', async t => {
 const w = await world(t), p = await w.purchase({ commit: false });
 w.faults.artifactPublish.push('FinalityCommitmentRecord:land-throw');
 await assert.rejects(p.client().commit(p.jobId));
 assert.equal(w.effects.published.length, 1);
 await w.restart();
 w.faults.artifactRead.push('unknown');
 await assert.rejects(p.client().commit(p.jobId));
 assert.equal(w.effects.published.length, 1, 'uncertainty authorizes no new publication');
 assert.equal((await p.client().commit(p.jobId)).status, 'committed');
 assert.equal(w.effects.published.length, 1);
});

test('a non-idempotent commitment publisher is called once despite a lagging index and restart', async (t) => {
  const w = await world(t, { idempotentArtifacts: false }), p = await w.purchase({ commit: false });
  const address = core.finalityCommitmentAddress(p.jobId);
  w.faults.artifactPublish.push('FinalityCommitmentRecord:land-throw');
  await assert.rejects(p.client().commit(p.jobId));
  w.faults.artifactRead.push('absent');
  await assert.rejects(p.client().commit(p.jobId));
  await w.restart();
  w.faults.artifactRead.push('unbranded');
  await assert.rejects(p.client().commit(p.jobId));
  const agent = await w.agentFor();
  try {
    w.faults.artifactRead.push('absent');
    await assert.rejects(agent.resume({ jobId: p.jobId }), { code: 'commitment_failed' });
    assert.equal((await agent.resume({ jobId: p.jobId })).status, 'committed');
  } finally { agent.close(); }
  assert.equal(w.effects.published.filter(kind => kind === 'FinalityCommitmentRecord').length, 1);
  assert.equal(w.createsAt(address), 1);
});

test('read-only commitment reconciliation cannot start provably unsent work', async t => {
 const w = await world(t), p = await w.purchase({ commit: false });
 w.faults.artifactPublish.push('FinalityCommitmentRecord');
 await assert.rejects(p.client().commit(p.jobId));
 const agent = await w.agentFor();
 try {
  const body = { jobId: p.jobId }, text = JSON.stringify(body);
  const { payload } = await createOldDomainRequestSigner({ buyerSigner: { claim: w.buyerKey.claim, sign: w.buyerKey.sign }, seller: w.sellerKey.claim,
   resolveJob: () => ({ listingPin: seller.listingPin(w.listing), agreementHash: p.agreementHash }), now: w.capabilities().now }).request('/dacs/v1/commitments', body, text);
  const answer = await agent.reconcileTransport({ request: payload, body, rawBody: Buffer.from(text), readOnly: true });
  assert.equal(answer.disposition, 'indeterminate');
  assert.equal(w.effects.published.length, 0);
 } finally { agent.close(); }
 await w.restart();
 assert.equal((await p.client().commit(p.jobId)).status, 'committed');
 assert.equal(w.effects.published.length, 1);
});

test('commitment transport reconciliation reads an uncertain retained commitment back without a resend', async t => {
 const w = await world(t), p = await w.purchase({ commit: false });
 w.faults.artifactPublish.push('FinalityCommitmentRecord:land-throw');
 await assert.rejects(p.client().commit(p.jobId));
 const agent = await w.agentFor();
 try {
  const body = { jobId: p.jobId }, text = JSON.stringify(body);
  const { payload } = await createOldDomainRequestSigner({ buyerSigner: { claim: w.buyerKey.claim, sign: w.buyerKey.sign }, seller: w.sellerKey.claim,
   resolveJob: () => ({ listingPin: seller.listingPin(w.listing), agreementHash: p.agreementHash }), now: w.capabilities().now }).request('/dacs/v1/commitments', body, text);
  const readsBefore = w.effects.retainedReads.length;
  w.faults.artifactRead.push('unknown');
  await agent.reconcileTransport({ request: payload, body, rawBody: Buffer.from(text) });
  const reads = w.effects.retainedReads.slice(readsBefore).filter(read => read.artifactKind === 'FinalityCommitmentRecord');
  assert.ok(reads.length > 0, 'the reconciliation reads the commitment back');
  assert.deepEqual(reads.filter(read => read.resend !== false), []);
  assert.equal(w.effects.published.length, 1);
 } finally { agent.close(); }
});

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

test('a pending commitment CREATE is sent again once, through the seller-state check asked right before the resend', async t => {
  const { w, p } = await resumeWithPendingCommitment(t, () => {});
  assert.equal(commitmentResends(w, p), 1);
  assert.equal(w.createsAt(core.finalityCommitmentAddress(p.jobId)), 1, 'the node holds one commitment CREATE');
});

test('a pending commitment CREATE is not sent again once the seller-state check, asked right before the resend, fails', async t => {
  const { w, p } = await resumeWithPendingCommitment(t, (current, purchase) => current.loseJobLock(purchase.jobId));
  assert.equal(commitmentResends(w, p), 0, 'a failed check sends nothing');
});

// The host issues challenges only through its signed challenge route, and a presentation of one is first admitted by the context route.
test('the host has no operator issuance and accepts a buyer presentation of the challenge its wire issued', async (t) => {
  const w = await world(t);
  assert.equal(Object.hasOwn(w.host(), 'issueSessionChallenge'), false);
  const purchase = await w.purchase({ commit: false });
  assert.match(purchase.agreementHash, /^[0-9a-f]{64}$/, 'the seller accepted the presentation and signed its Agreement');
});


// Agreement reads during execution must never replace the object the job holder
// is updating. A cached transport success still needs current durable credit.
test('concurrent Agreement state reads cannot hide settlement collisions from cached delivery answers', async (t) => {
  for (const concurrentRead of [false, true]) {
    const w = await world(t);
    const a = await w.purchase(), tx = a.pay();
    let observed = false;
    w.node.faults.beforeSearch = async () => {
      if (!observed) {
        observed = true;
        if (concurrentRead) {
          const state = await a.client().agreementState(a.transportIdentity);
          assert.equal(state.proposal.proposalHash, a.transportIdentity.proposalHash);
        }
      }
    };
    assert.equal((await a.claim(tx)).delivery?.status, 'delivery-ready');
    assert.equal(observed, true);
    w.node.faults.beforeSearch = async () => {};
    assert.equal((await a.claim(tx)).delivery?.status, 'delivery-ready', 'uncontested cached success is allowed');
    w.contestSettlementOf(a.jobId);
    assert.equal((await a.claim(tx)).error, 'seller_unavailable', `concurrent read ${concurrentRead}: suspended credit cannot disclose cached success`);
    await assert.rejects(a.client().agreementState(a.transportIdentity), { code: 'seller_unavailable' });
    await w.restart();
    assert.equal((await a.claim(tx)).error, 'seller_unavailable');
    assert.equal(w.createsAt(`dacs4:deliverable:${a.jobId}`), 1);
  }
});

test('a landed Deliverable with a lost adapter checkpoint recovers on immediately successful readback with one CREATE', async (t) => {
  for (const checkpoint of ['current-intent', 'legacy-intent', 'legacy-resolution-pending', 'legacy-submission-ambiguous']) {
    const w = await world(t);
    const p = await w.purchase(), tx = p.pay(), address = `dacs4:deliverable:${p.jobId}`;
    w.faults.deliverySubmit.push('land-lose-lock');
    assert.equal((await p.claim(tx)).error, 'seller_unavailable');
    if (checkpoint === 'current-intent') await w.restart();
    else await w.editRetainedSession(p.jobId, (session) => {
      delete session.deliveryAdapter;
      if (checkpoint !== 'legacy-intent') {
        const { disposition, fulfilment, reason, permitId, ...authorization } = session.nativeEvidenceWork.intake;
        session.deliveryHold = { reason: `indeterminate:${checkpoint === 'legacy-resolution-pending' ? 'delivery-resolution-pending' : 'delivery-submission-ambiguous'}:canonical delivery is absent`, result: {
          decision: 'indeterminate', code: checkpoint === 'legacy-resolution-pending' ? 'delivery-resolution-pending' : 'delivery-submission-ambiguous',
          fulfilmentId: session.deliverySubmitted[0], safeToRetryDelivery: false,
          recovery: { action: 'reconcile-delivery', reconciliationId: w.signedCreate(address).hash }, consumedPaymentAuthorization: authorization,
        } };
      }
    });
    const answer = await p.claim(tx);
    assert.equal(answer.delivery?.status, 'delivery-ready', `${checkpoint}: ${shown(answer.delivery)}`);
    for (let i = 0; i < 2; i++) assert.equal((await p.claim(tx)).delivery?.status, 'delivery-ready');
    await w.restart();
    assert.equal((await p.claim(tx)).delivery?.status, 'delivery-ready');
    assert.deepEqual(w.effects.deliverySubmit, [address]);
    assert.equal(w.createsAt(address), 1);
  }
});

// Recovery must answer a definite hold when the capability's answer cannot be
// authenticated, and when the retained authority or adapter binding differs
// from the payment intake: a missing answer, a throwing read, a `present`
// answer with no transaction reference, an answer that is not present, a
// changed payment authorization, a changed adapter binding and an older
// adapter checkpoint with no delivery binding. None of these may become a
// thrown seller_unavailable or another submission.
test('native delivery recovery holds on an unauthenticated or mismatched recovery state', async (t) => {
  const cases = [
    ['a missing readback', { read: () => null }],
    ['a throwing readback', { read: () => { throw new Error('TEST native read unavailable'); }, reason: /readback is unavailable: unknown: TEST native read unavailable$/ }],
    ['a readback that throws a coded error', { read: () => { throw Object.assign(new Error('TEST native read timed out'), { code: 'TEST_TIMEOUT' }); }, reason: /readback is unavailable: TEST_TIMEOUT: TEST native read timed out$/ }],
    ['a present readback without a transaction reference', { read: () => ({ status: 'present' }) }],
    ['a readback that is not present', { read: () => ({ status: 'absent', reason: 'TEST lagging index' }), reason: /^TEST lagging index$/ }],
    ['a readback with an overlong reason', { read: () => ({ status: 'indeterminate', reason: 'r'.repeat(1000) }), reason: /^r{360}$/ }],
    ['a readback whose reason is not a string', { read: () => ({ status: 'indeterminate', reason: { TEST: 'object' } }), reason: /^\[object Object\]$/ }],
    ['a present readback whose bytes differ from the report', { read: (present) => ({ ...present, artifact: { ...present.artifact, body: [...present.artifact.body, 'TEST tampered readback'] } }) }],
    ['a changed payment authorization', { edit: (session) => { session.deliveryHold.result.consumedPaymentAuthorization = { jobId: 'TEST-another-job' }; } }],
    ['a changed adapter binding', { edit: (session) => { session.deliveryAdapter = { fulfilmentId: session.deliverySubmitted[0], deliveryBinding: { version: '9' } }; } }],
    ['an older adapter checkpoint without a delivery binding', { edit: (session) => { session.deliveryAdapter = { fulfilmentId: session.deliverySubmitted[0] }; } }],
  ];
  for (const [label, { read, edit, reason: heldReason }] of cases) {
    const w = await world(t);
    const p = await w.purchase(), tx = p.pay(), address = `dacs4:deliverable:${p.jobId}`;
    w.faults.deliverySubmit.push('land-lose-lock');
    assert.equal((await p.claim(tx)).error, 'seller_unavailable', label);
    await w.editRetainedSession(p.jobId, (session) => {
      delete session.deliveryAdapter;
      const { disposition, fulfilment, reason, permitId, ...authorization } = session.nativeEvidenceWork.intake;
      session.deliveryHold = { reason: 'indeterminate:delivery-resolution-pending:canonical delivery is absent', result: {
        decision: 'indeterminate', code: 'delivery-resolution-pending', fulfilmentId: session.deliverySubmitted[0], safeToRetryDelivery: false,
        recovery: { action: 'reconcile-delivery', reconciliationId: w.signedCreate(address).hash }, consumedPaymentAuthorization: authorization,
      } };
      if (edit) edit(session);
    });
    if (read) w.faults.deliveryRead = read;
    const held = await p.claim(tx);
    assert.equal(held.status, 'payment-evidenced', `${label}: ${shown(held)}`);
    assert.equal(held.delivery?.status, 'held', `${label}: ${shown(held)}`);
    if (heldReason) assert.match((await w.retainedSession(p.jobId)).deliveryHold.reason, heldReason, label);
    assert.deepEqual(w.effects.deliverySubmit, [address], `${label}: no second submission`);
    assert.equal(w.createsAt(address), 1, label);
  }
});


test('settlement disclosure checks durable payment identities even when this agent only cached the unpaid proposal', async (t) => {
  const w = await world(t);
  const a = await w.purchase(), tx = a.pay();
  const stale = await w.agentFor({ stopHost: false });
  t.after(() => stale.close());
  assert.equal((await a.claim(tx)).delivery?.status, 'delivery-ready');
  assert.doesNotThrow(() => stale.assertSettlementCredit(a.jobId), 'one uncontested settlement remains allowed');
  assert.throws(() => stale.deliveryStateOf(a.jobId), { code: 'seller_state_unverified' }, 'a synchronous getter cannot authenticate another instance\'s changed session');
  assert.throws(() => stale.stageOf(a.jobId), { code: 'seller_state_unverified' });
  const current = await w.agentFor({ stopHost: false });
  try {
    assert.equal(typeof current.deliveryStateOf(a.jobId).fulfilmentId, 'string');
    assert.equal(current.stageOf(a.jobId), 'delivery-ready');
  } finally { current.close(); }
  w.contestSettlementOf(a.jobId);
  assert.throws(() => stale.assertSettlementCredit(a.jobId), { code: 'settlement_collision' });
  assert.throws(() => stale.agreementState(a.transportIdentity), { code: 'settlement_collision' });
  assert.throws(() => stale.deliveryStateOf(a.jobId), { code: 'settlement_collision' });
  assert.throws(() => stale.stageOf(a.jobId), { code: 'seller_state_unverified' });
  assert.throws(() => stale.durableSessionOf(a.jobId), { code: 'seller_state_unverified' });
  const reconciled = await w.agentFor({ stopHost: false });
  try {
    assert.equal(reconciled.stageOf(a.jobId), 'settlement-indeterminate');
    assert.equal(reconciled.durableSessionOf(a.jobId).settlementCredit, 'indeterminate');
  } finally { reconciled.close(); }
});
for(const value of [undefined,null,0,{}])test(`missing or malformed journal identity ${JSON.stringify(value)} cannot release another journal's pending CREATE`,async t=>{
 const w=await world(t,{projectionReader:false}),p=await w.purchase(),tx=p.pay(),address=paymentAddress(p),name=core.logicalToStorageProgramName(address);w.node.faults.transactionDown=hash=>hash===w.signedCreate(address)?.hash;w.node.faults.indexEmpty=program=>program===name;w.faults.broadcast.push('lost');assert.equal((await p.claim(tx)).status,'held');await w.editRetainedSession(p.jobId,session=>{if(value===undefined)delete session.nativeEvidenceWork.walletJournal;else session.nativeEvidenceWork.walletJournal=value;});await w.host().close();w.replaceWallet('TEST-replacement.sqlite');await w.restart();w.node.faults.transactionDown=()=>false;for(let i=0;i<2;i++)assert.notEqual((await p.claim(tx)).status,'payment-evidenced');assert.equal(w.createsAt(address),1);assert.equal(w.effects.signCreate.filter(x=>x===address).length,1);
});
for(const damage of ['proof','order','deliveryReady'])test(`authenticated checkpoint ${damage} cannot return unauthenticated evidence or deliver again`,async t=>{
 const w=await world(t),p=await w.purchase(),tx=p.pay();assert.equal((await p.claim(tx)).status,'payment-evidenced');const delivered=w.effects.deliverySubmit.length;await w.editRetainedSession(p.jobId,session=>{
  const work=session.nativeEvidenceWork;if(damage==='proof')work.nativeReceipt.evidence.value='TEST-broken-proof';else if(damage==='order'){const projection=JSON.parse(work.publicSignedProjectionJson);projection.content=Object.fromEntries(Object.entries(projection.content).reverse());work.publicSignedProjectionJson=JSON.stringify(projection);}else session.deliveryReady={status:'delivery-ready'};
 });const answer=await w.refreshPayment(p,tx);
 if(['proof','order'].includes(damage))assert.notEqual(answer.status,'payment-evidenced');else{assert.equal(answer.status,'payment-evidenced',shown(answer));assert.equal(answer.delivery.status,'held');}
 assert.equal(w.effects.deliverySubmit.length,delivered,'the Deliverable is sent once');assert.equal(w.createsAt(paymentAddress(p)),1);
});

// The agent authenticates retained payment evidence on a refresh. The wire
// refuses a repeated signed request, and a new claim on a completed delivery is put to the agent again.
test('a retained delivery is rechecked by the agent while a repeated wire request is refused without work', async (t) => {
  const w = await world(t);
  const p = await w.purchase(), tx = p.pay(), deliverable = `dacs4:deliverable:${p.jobId}`;
  const signed = await w.signedClaim(p, tx);
  const post = async (expectedStatus = 200) => {
    const response = await w.hostFetch(`${w.host().url}/dacs/v1/payments`, { method: 'POST',
      headers: { 'content-type': 'application/json', [DACS_SELLER_HTTP_HEADER]: signed.header }, body: signed.rawBody });
    assert.equal(response.status, expectedStatus);
    return response.json();
  };
  const first = await post();
  assert.equal(first.delivery?.status, 'delivery-ready', shown(first));
  const evidenceCreate = w.signedCreate(paymentAddress(p)).hash;
  w.node.faults.transactionDown = (hash) => hash === evidenceCreate;
  const beforeReplay = clone(w.effects);
  assert.equal((await post(409)).error, 'peer_request_replayed', 'the wire refuses the same signed request');
  const refusalSigns = w.effects.componentSigns.slice(beforeReplay.componentSigns.length);
  assert.equal(refusalSigns.length, 1, 'only the refusal response is signed');
  assert.ok(refusalSigns[0].startsWith(DACS_SELLER_HTTP_DOMAINS.response));
  assert.deepEqual({ ...w.effects, componentSigns: beforeReplay.componentSigns }, beforeReplay, 'a replay runs no native work');
  assert.equal((await w.refreshPayment(p, tx)).status, 'held', 'a native refresh');
  assert.equal((await p.claim(tx)).error, 'seller_unavailable', 'a completed delivery is signed again only after its sources are read again: the saved success is withheld while the source is down');
  const agent = await w.agentFor();
  try {
    const retry = await agent.submitPayment({ jobId: p.jobId, txHash: tx, payerPayingKey: w.buyerKey.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE });
    assert.equal(retry.status, 'held', 'a direct retry');
  } finally { agent.close(); }
  w.node.faults.transactionDown = () => false;
  const restarted = await w.agentFor({ stopHost: false });
  try {
    const again = await restarted.submitPayment({ jobId: p.jobId, txHash: tx, payerPayingKey: w.buyerKey.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE });
    assert.equal(again.delivery?.status, 'delivery-ready', shown(again));
  } finally { restarted.close(); }
  assert.deepEqual(w.effects.deliverySubmit, [deliverable], 'the Deliverable is sent once');
  assert.equal(w.createsAt(deliverable), 1);
});

// The Deliverable is what the seller first sent. A producer that answers
// differently later (here after a restart, or after the answer to the first
// CREATE was lost with the job's records) never changes what is read back.
test('a delivery is read back from the bytes that were sent, not from what the producer answers after a restart', async (t) => {
  let body = 'TEST report body old';
  const w = await world(t, { deliverableProducer: (input) => report({ body: [body] })(input) });
  const p = await w.purchase(), tx = p.pay();
  const first = await p.claim(tx);
  assert.equal(first.delivery?.status, 'delivery-ready', shown(first));
  body = 'TEST report body new';
  const agent = await w.agentFor();
  try {
    const again = await agent.submitPayment({ jobId: p.jobId, txHash: tx, payerPayingKey: w.buyerKey.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE });
    assert.equal(again.delivery?.status, 'delivery-ready', shown(again));
    assert.equal(again.delivery.contentHash, first.delivery.contentHash, 'the original bytes are verified');
  } finally { agent.close(); }
  assert.equal(w.effects.deliverySubmit.length, 1);
});

test('a Deliverable that landed while the job\'s records were lost is recovered from the bytes that were sent, whatever the producer answers after the restart', async (t) => {
  let body = 'TEST report body old';
  const w = await world(t, { deliverableProducer: (input) => report({ body: [body] })(input) });
  const p = await w.purchase(), tx = p.pay(), deliverable = `dacs4:deliverable:${p.jobId}`;
  w.faults.deliverySubmit.push('land-lose-lock');
  assert.equal((await p.claim(tx)).error, 'seller_unavailable', 'the job lost its lock during the submission');
  body = 'TEST report body new';
  await w.restart();
  const answer = await p.claim(tx);
  assert.equal(answer.delivery?.status, 'delivery-ready', shown(answer));
  assert.deepEqual(w.effects.deliverySubmit, [deliverable], 'the Deliverable is submitted once');
  assert.equal(w.createsAt(deliverable), 1);
  assert.equal(core.sha256Hex(core.canonicalize(w.writtenAt(deliverable))), answer.delivery.contentHash, 'the original bytes are verified');
});


// Delivery evidence publication (deliveryEvidenceEnabled): the SettlementEvidence
// of a delivered order is one native CREATE, read back before the answer says
// `delivered`, and only ever read back once it was asked.
const evidenceAddress = (p) => `dacs4:evidence:${p.jobId}`;
const publishedEvidence = (w) => w.effects.published.filter((kind) => kind === 'SettlementEvidence').length;
const resumed = async (w, p, options) => {
  const agent = await w.agentFor(options);
  try { return await agent.resume({ jobId: p.jobId }); } finally { agent.close(); }
};

test('without delivery evidence enabled a delivered order is delivery-ready and its evidence is left to the SDK finaliser', async (t) => {
  const w = await world(t);
  const p = await w.purchase(), answer = await p.claim(p.pay());
  assert.equal(answer.delivery?.status, 'delivery-ready', shown(answer));
  assert.equal(answer.delivery.evidencePublication, 'deferred-to-explicit-sdk-finaliser');
  assert.equal(publishedEvidence(w), 0);
  assert.equal(w.createsAt(evidenceAddress(p)), 0);
});

test('with delivery evidence enabled the SettlementEvidence is published once and read back: the answer is delivered, and repeats and a restart send nothing', async (t) => {
  const w = await world(t, { deliveryEvidenceEnabled: true });
  const p = await w.purchase(), tx = p.pay(), address = evidenceAddress(p);
  const answer = await p.claim(tx);
  assert.equal(answer.delivery?.status, 'delivered', shown(answer));
  assert.equal(answer.delivery.evidencePublication, 'native-read-back');
  assert.equal(answer.delivery.evidenceRef.anchor.locator, address);
  assert.equal(w.createsAt(address), 1);
  assert.equal((await p.claim(tx)).delivery?.status, 'delivered');
  const again = await resumed(w, p);
  assert.equal(again.delivery?.status, 'delivered', shown(again));
  assert.equal(publishedEvidence(w), 1);
  assert.equal(w.createsAt(address), 1);
  assert.deepEqual(w.effects.deliverySubmit, [`dacs4:deliverable:${p.jobId}`], 'the Deliverable is sent once');
});

test('a delivery evidence CREATE whose answer was lost is only read back: held while the readback is unknown, then delivered with one CREATE, across a restart', async (t) => {
  const w = await world(t, { deliveryEvidenceEnabled: true });
  const p = await w.purchase(), tx = p.pay(), address = evidenceAddress(p);
  w.faults.artifactPublish.push('SettlementEvidence:land-throw');
  const lost = await p.claim(tx);
  assert.equal(lost.delivery?.status, 'delivery-ready', shown(lost));
  assert.equal(lost.delivery.evidencePublication, 'held-readback-only');
  assert.equal(w.createsAt(address), 1, 'the CREATE landed before the answer was lost');
  const evidenceCreate = w.signedCreate(address).hash;
  w.node.faults.transactionDown = (hash) => hash === evidenceCreate;
  const unknown = await p.claim(tx);
  assert.equal(unknown.delivery?.evidencePublication, 'held-readback-only', shown(unknown));
  assert.equal(publishedEvidence(w), 1, 'an unknown readback sends nothing');
  w.node.faults.transactionDown = () => false;
  await w.restart();
  const done = await p.claim(tx);
  assert.equal(done.delivery?.status, 'delivered', shown(done));
  assert.equal(publishedEvidence(w), 1, 'the CREATE was asked once');
  assert.equal(w.createsAt(address), 1);
  assert.equal(w.effects.deliverySubmit.length, 1);
  assert.equal(w.effects.publishCalls.filter((call) => call.logicalAddress === address && call.artifactKind === 'SettlementEvidence').length, 1,
    'a lost answer never asked the artifact capability for the evidence twice');
});

// The evidence CREATE's answer is lost after the node applied it. Every later step only reads that CREATE back.
const evidenceAnswerLost = async (w, p, tx) => {
  w.faults.artifactPublish.push('SettlementEvidence:land-throw');
  const lost = await p.claim(tx);
  assert.equal(lost.delivery?.evidencePublication, 'held-readback-only', shown(lost));
  assert.equal(w.createsAt(evidenceAddress(p)), 1, 'the CREATE landed before its answer was lost');
};
const evidenceSends = (w, p) => ({ publishes: evidencePublishes(w, p), creates: w.createsAt(evidenceAddress(p)), resends: w.effects.retainedResends.length });

test('lost delivery evidence CREATE response uses fresh authenticated readback without resend', async (t) => {
  const w = await world(t, { deliveryEvidenceEnabled: true });
  const p = await w.purchase(), tx = p.pay(), address = evidenceAddress(p);
  await evidenceAnswerLost(w, p, tx);
  const signed = w.signedCreate(address), evidence = w.writtenAt(address);
  await w.restart();
  // The restarted host's receipt checks, recorded and then answered by the node's own verification.
  const verified = [];
  w.faults.verifyReceipt = async (input) => { if (input.artifactKind === 'SettlementEvidence') verified.push(clone(input)); };
  const readsBefore = w.effects.retainedReads.length;
  const done = await p.claim(tx);
  assert.equal(done.delivery?.status, 'delivered', shown(done));
  const reads = w.effects.retainedReads.slice(readsBefore).filter((read) => read.logicalAddress === address);
  assert.ok(reads.length > 0 && reads.every((read) => read.artifactKind === 'SettlementEvidence'), 'the restarted seller reads the retained evidence CREATE back');
  const checked = new Set(verified.map(({ artifact, signedProjection, receipt }) => JSON.stringify([core.canonicalize(artifact), signedProjection.hash, receipt.transactionRef.value])));
  assert.deepEqual([...checked], [JSON.stringify([core.canonicalize(evidence), signed.hash, signed.hash])], 'every check authenticates that exact artifact and the receipt of its one CREATE');
  assert.deepEqual(done.delivery.evidenceReceipt, verified.at(-1).receipt, 'the answer carries the receipt it authenticated');
  assert.deepEqual(evidenceSends(w, p), { publishes: 1, creates: 1, resends: 0 }, 'one CREATE, asked once');
  assert.equal(w.node.submissionsOf(signed.hash), 1, 'the node was sent that CREATE once');
});

test('a seller cut after a valid delivery evidence readback and before its save answers one receipt after restart and sends no second CREATE', async (t) => {
  const w = await world(t, { deliveryEvidenceEnabled: true });
  const p = await w.purchase(), tx = p.pay(), address = evidenceAddress(p);
  await evidenceAnswerLost(w, p, tx);
  const { hash } = w.signedCreate(address);
  // The node's own verdict on each readback is recorded and passed on unchanged.
  const verdicts = [];
  w.faults.verifyReceipt = async ({ logicalAddress, artifact, artifactKind, receipt, signedProjection }) => {
    if (artifactKind !== 'SettlementEvidence') return undefined;
    const verdict = await w.node.reader.verifyReceipt({ receipt, logicalAddress, artifact, expectedWriter: w.sellerKey.claim, artifactKind, signedProjection });
    verdicts.push(verdict);
    return verdict;
  };
  // The seller is lost as it saves the delivered answer: only that write of the job row fails.
  const state = new DatabaseSync(join(w.dataDirectory, 'seller', 'seller-state.sqlite'));
  try {
    state.exec(`CREATE TRIGGER cut_delivered_save BEFORE UPDATE ON seller_jobs WHEN NEW.job='${p.jobId}' AND instr(NEW.value,'"stage":"delivered"')>0 BEGIN SELECT RAISE(ABORT,'TEST seller lost before it saved the delivered answer'); END`);
    const cutAnswer = await p.claim(tx);
    assert.deepEqual({ error: cutAnswer.error, causeCode: cutAnswer.causeCode }, { error: 'seller_unavailable', causeCode: 'status-5xx' }, shown(cutAnswer));
    assert.ok(verdicts.length > 0 && verdicts.every((verdict) => verdict === 'valid'), `the readback was valid before the cut: ${shown(verdicts)}`);
    state.exec('DROP TRIGGER cut_delivered_save');
  } finally { state.close(); }
  await w.restart();
  const answers = [await p.claim(tx), await p.claim(tx)];
  assert.deepEqual(answers.map((answer) => answer.delivery?.status), ['delivered', 'delivered'], shown(answers));
  const [{ evidenceReceipt }] = answers.map((answer) => answer.delivery);
  assert.deepEqual(answers[1].delivery.evidenceReceipt, evidenceReceipt, 'the repeated readback answers the same receipt');
  assert.deepEqual(evidenceSends(w, p), { publishes: 1, creates: 1, resends: 0 }, 'no second CREATE');
  assert.equal(w.node.submissionsOf(hash), 1, 'the node was sent that CREATE once');
  assert.equal(w.effects.deliverySubmit.length, 1, 'the Deliverable is sent once');
  const saved = await w.retainedSession(p.jobId);
  assert.deepEqual([saved.stage, saved.deliveryEvidenceWork.receipt], ['delivered', evidenceReceipt], 'the job settles delivered once, with that one receipt');
});

test('a delivery evidence publication that never reached the wallet is published again, once', async (t) => {
  const w = await world(t, { deliveryEvidenceEnabled: true });
  const p = await w.purchase(), tx = p.pay(), address = evidenceAddress(p);
  w.faults.artifactPublish.push('SettlementEvidence');
  const held = await p.claim(tx);
  assert.equal(held.delivery?.evidencePublication, 'held-readback-only', shown(held));
  assert.equal(w.createsAt(address), 0, 'nothing was created');
  const done = await p.claim(tx);
  assert.equal(done.delivery?.status, 'delivered', shown(done));
  assert.equal(publishedEvidence(w), 1);
  assert.equal(w.createsAt(address), 1);
});

// The wallet's approval wait comes after the publisher's first check: a contest of the settlement during
// that wait must stop the evidence CREATE, for the first publish and for the one that sends it again.
test('a delivery evidence CREATE is not requested when the settlement is contested during the wallet\'s approval wait', async (t) => {
  const w = await world(t, { deliveryEvidenceEnabled: true });
  const a = await w.purchase(), tx = a.pay();
  let contested = null;
  w.faults.artifactApproval = async (kind) => { if (kind === 'SettlementEvidence') contested = w.contestSettlementOf(a.jobId); };
  await a.claim(tx);
  assert.equal(contested?.contested, true);
  assert.equal(publishedEvidence(w), 0, 'the wallet was asked for the evidence CREATE after the collision');
  assert.equal(w.createsAt(evidenceAddress(a)), 0);
});

test('a resent delivery evidence CREATE is not requested when the settlement is contested during the wallet\'s approval wait', async (t) => {
  const w = await world(t, { deliveryEvidenceEnabled: true });
  const a = await w.purchase(), tx = a.pay();
  w.faults.artifactPublish.push('SettlementEvidence');
  assert.equal((await a.claim(tx)).delivery?.evidencePublication, 'held-readback-only', 'the first publish never reached the wallet');
  let contested = null;
  w.faults.artifactApproval = async (kind) => { if (kind === 'SettlementEvidence') contested = w.contestSettlementOf(a.jobId); };
  await a.claim(tx);
  assert.equal(contested?.contested, true);
  assert.equal(publishedEvidence(w), 0, 'the wallet was asked for the evidence CREATE after the collision');
  assert.equal(w.createsAt(evidenceAddress(a)), 0);
});

// resume() under publication switched off: the option gates new effects only,
// so retained evidence work is still read back and authenticated.
const evidencePublishes = (w, p) => w.effects.publishCalls.filter((call) => call.logicalAddress === evidenceAddress(p) && call.artifactKind === 'SettlementEvidence').length;

test('resume with publication off reads back an evidence CREATE whose answer was lost: delivered, with one CREATE', async (t) => {
  const w = await world(t, { deliveryEvidenceEnabled: true });
  const p = await w.purchase(), address = evidenceAddress(p);
  w.faults.artifactPublish.push('SettlementEvidence:land-throw');
  const lost = await p.claim(p.pay());
  assert.equal(lost.delivery?.evidencePublication, 'held-readback-only', shown(lost));
  assert.equal(w.createsAt(address), 1);
  const done = await resumed(w, p, { deliveryEvidenceEnabled: false });
  assert.equal(done.delivery?.status, 'delivered', shown(done));
  assert.equal(done.delivery.evidencePublication, 'native-read-back');
  assert.equal(w.createsAt(address), 1);
  assert.equal(evidencePublishes(w, p), 1);
});

test('resume with publication off answers a delivered order with its first evidence receipt', async (t) => {
  const w = await world(t, { deliveryEvidenceEnabled: true });
  const p = await w.purchase(), address = evidenceAddress(p);
  const first = await p.claim(p.pay());
  assert.equal(first.delivery?.status, 'delivered', shown(first));
  const again = await resumed(w, p, { deliveryEvidenceEnabled: false });
  assert.equal(again.delivery?.status, 'delivered', shown(again));
  assert.deepEqual(again.delivery.evidenceReceipt, first.delivery.evidenceReceipt);
  assert.deepEqual(again.delivery.evidenceRef, first.delivery.evidenceRef);
  assert.equal(w.createsAt(address), 1);
  assert.equal(evidencePublishes(w, p), 1);
});

test('resume with publication off never publishes evidence that never reached the wallet; turning it on does, once', async (t) => {
  const w = await world(t, { deliveryEvidenceEnabled: true });
  const p = await w.purchase(), address = evidenceAddress(p);
  w.faults.artifactPublish.push('SettlementEvidence');
  const held = await p.claim(p.pay());
  assert.equal(held.delivery?.evidencePublication, 'held-readback-only', shown(held));
  assert.equal(w.createsAt(address), 0);
  const asked = evidencePublishes(w, p);
  const off = await resumed(w, p, { deliveryEvidenceEnabled: false });
  assert.equal(off.delivery?.evidencePublication, 'held-readback-only', shown(off));
  assert.equal(w.createsAt(address), 0, 'publication off sends nothing');
  assert.equal(evidencePublishes(w, p), asked);
  const on = await resumed(w, p, { stopHost: false, deliveryEvidenceEnabled: true });
  assert.equal(on.delivery?.status, 'delivered', shown(on));
  assert.equal(w.createsAt(address), 1);
});

test('resume with publication off holds while the evidence readback is unknown, then delivers with one CREATE', async (t) => {
  const w = await world(t, { deliveryEvidenceEnabled: true });
  const p = await w.purchase(), address = evidenceAddress(p);
  w.faults.artifactPublish.push('SettlementEvidence:land-throw');
  await p.claim(p.pay());
  assert.equal(w.createsAt(address), 1);
  const evidenceCreate = w.signedCreate(address).hash;
  w.node.faults.transactionDown = (hash) => hash === evidenceCreate;
  const unknown = await resumed(w, p, { deliveryEvidenceEnabled: false });
  assert.equal(unknown.delivery?.evidencePublication, 'held-readback-only', shown(unknown));
  assert.equal(w.createsAt(address), 1);
  w.node.faults.transactionDown = () => false;
  const done = await resumed(w, p, { stopHost: false, deliveryEvidenceEnabled: false });
  assert.equal(done.delivery?.status, 'delivered', shown(done));
  assert.equal(w.createsAt(address), 1);
  assert.equal(evidencePublishes(w, p), 1);
});

// The anchor rebroadcasts a retained CREATE it cannot read back unless the read is passive.
const evidenceResends = (w, p) => w.effects.retainedResends.filter((read) => read.logicalAddress === evidenceAddress(p)).length;
const evidencePendingAfterLostAnswer = async (w, p) => {
  w.faults.artifactPublish.push('SettlementEvidence:land-throw');
  await p.claim(p.pay());
  w.faults.evidencePending = true;
};

test('a pending evidence CREATE is not broadcast again when the host restarts with publication off, and the claim stays held', async (t) => {
  const w = await world(t, { deliveryEvidenceEnabled: true });
  const p = await w.purchase(), address = evidenceAddress(p);
  await evidencePendingAfterLostAnswer(w, p);
  const resendsBefore = evidenceResends(w, p);
  const off = await resumed(w, p, { deliveryEvidenceEnabled: false });
  assert.equal(off.delivery?.evidencePublication, 'held-readback-only', shown(off));
  assert.notEqual(off.delivery?.status, 'delivered');
  assert.equal(evidenceResends(w, p), resendsBefore, 'publication off reads the evidence back and sends nothing');
  assert.equal(w.createsAt(address), 1);
  assert.equal(evidencePublishes(w, p), 1);
});

test('a pending evidence CREATE is still read back with the one authorized resend while publication is on and the claim holds its lock', async (t) => {
  const w = await world(t, { deliveryEvidenceEnabled: true });
  const p = await w.purchase();
  await evidencePendingAfterLostAnswer(w, p);
  const on = await resumed(w, p, { deliveryEvidenceEnabled: true });
  assert.equal(on.delivery?.evidencePublication, 'held-readback-only', shown(on));
  assert.equal(evidenceResends(w, p), 1);
});

test('a pending evidence CREATE is not broadcast again once the seller-state check, asked right before the resend, fails', async (t) => {
  const w = await world(t, { deliveryEvidenceEnabled: true });
  const p = await w.purchase();
  await evidencePendingAfterLostAnswer(w, p);
  const resendsBefore = evidenceResends(w, p);
  // The settlement is contested between the read starting and the resend.
  w.faults.beforeEvidenceResendCheck = async () => assert.equal(w.contestSettlementOf(p.jobId).contested, true);
  await assert.rejects(resumed(w, p, { deliveryEvidenceEnabled: true }), { code: 'settlement_collision' }, 'no answer for a job whose credit is contested');
  assert.equal(w.faults.beforeEvidenceResendCheck, null, 'the check was asked');
  assert.equal(evidenceResends(w, p), resendsBefore, 'a failed check sends nothing');
});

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
for (const restart of [false, true]) {
  test(`a refused evidence CREATE whose nonce another write took is held, and once the chain proves it over it is published again once and delivered${restart ? ', across a restart of the host' : ''}`, async (t) => {
    const w = await world(t, { deliveryEvidenceEnabled: true });
    const p = await w.purchase(), address = evidenceAddress(p), tx = await evidenceRefusedAndProvenOver(w, p);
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

test('a refused evidence CREATE is not published again while delivery evidence is off, or once the seller-state check fails', async (t) => {
  const w = await world(t, { deliveryEvidenceEnabled: true });
  const p = await w.purchase(), address = evidenceAddress(p);
  await evidenceRefusedAndProvenOver(w, p);
  const off = await resumed(w, p, { deliveryEvidenceEnabled: false });
  assert.equal(off.delivery?.evidencePublication, 'held-readback-only', shown(off));
  assert.equal(publishedEvidence(w), 1, 'publication off signs nothing');
  // The settlement is contested before the new signature.
  w.faults.beforeEvidenceResendCheck = async () => assert.equal(w.contestSettlementOf(p.jobId).contested, true);
  await assert.rejects(resumed(w, p, { deliveryEvidenceEnabled: true }), { code: 'settlement_collision' }, 'no answer for a job whose credit is contested');
  assert.equal(w.faults.beforeEvidenceResendCheck, null, 'the check was asked');
  assert.equal(publishedEvidence(w), 1, 'a failed check signs nothing');
  assert.equal(w.createsAt(address), 0);
});

test('a paid claim reads the commitment back passively: the readback-only commit never asks for a resend', async (t) => {
  const w = await world(t), p = await w.purchase();
  const readsBeforeClaim = w.effects.retainedReads.length;
  const claim = await p.claim(p.pay());
  assert.equal(claim.delivery?.status, 'delivery-ready', shown(claim));
  const commitmentReads = w.effects.retainedReads.slice(readsBeforeClaim).filter((read) => read.artifactKind === 'FinalityCommitmentRecord');
  assert.ok(commitmentReads.length > 0, 'the claim reads the commitment back');
  assert.deepEqual(commitmentReads.filter((read) => read.resend !== false), []);
});

test('resume with publication never on keeps a delivery-ready order retained and sends no evidence', async (t) => {
  const w = await world(t);
  const p = await w.purchase(), address = evidenceAddress(p);
  assert.equal((await p.claim(p.pay())).delivery?.status, 'delivery-ready');
  const answer = await resumed(w, p, { deliveryEvidenceEnabled: false });
  assert.equal(answer.status, 'retained', shown(answer));
  assert.equal(w.createsAt(address), 0);
});

for (const absence of ['absent', 'unbranded']) test(`an evidence readback that cannot prove nothing was signed (${absence}) is held, never published twice`, async (t) => {
  const w = await world(t, { deliveryEvidenceEnabled: true, idempotentArtifacts: false });
  const p = await w.purchase(), tx = p.pay(), address = evidenceAddress(p);
  w.faults.artifactPublish.push('SettlementEvidence:land-throw');
  const lost = await p.claim(tx);
  assert.equal(lost.delivery?.evidencePublication, 'held-readback-only', shown(lost));
  assert.equal(w.createsAt(address), 1, 'the first CREATE landed before its answer was lost');
  // A lagging readback may say 'absent' (or carry a proof that does not survive
  // serialization) while a signed CREATE exists. That is not proof that nothing
  // was signed: asking a non-idempotent capability again would sign a second
  // CREATE at the same logical address.
  w.faults.evidenceReadAbsence = absence;
  const held = await p.claim(tx);
  assert.equal(held.delivery?.status, 'delivery-ready', shown(held));
  assert.equal(held.delivery?.evidencePublication, 'held-readback-only', shown(held));
  assert.equal(w.createsAt(address), 1, 'an unproven absence never asks the capability again');
  assert.equal(w.effects.publishCalls.filter((call) => call.logicalAddress === address).length, 1, 'one publish, not two');
  const done = await p.claim(tx);
  assert.equal(done.delivery?.status, 'delivered', shown(done));
  assert.equal(w.createsAt(address), 1);
});

test('enabling publication after a delivery-ready order changes nothing: a replay of the stored answer publishes no evidence', async (t) => {
  const w = await world(t), p = await w.purchase(), tx = p.pay(), address = evidenceAddress(p);
  const first = await p.claim(tx);
  assert.equal(first.delivery?.status, 'delivery-ready', shown(first));
  assert.equal(first.delivery.evidencePublication, 'deferred-to-explicit-sdk-finaliser');
  assert.equal(w.createsAt(address), 0);

  await w.host().close();
  const on = await w.startShipped({ deliveryEvidenceEnabled: true }); t.after(() => on.close());
  const post = async () => { const wireRequest = await w.signedClaim(p, tx);  const res = await w.hostFetch(`${on.url}/dacs/v1/payments`, { method: 'POST', headers: { 'content-type': 'application/json', [DACS_SELLER_HTTP_HEADER]: wireRequest.header }, body: wireRequest.rawBody }); assert.equal(res.status, 200); return res.json(); };
  const done = await post();
  assert.equal(done.delivery?.status, 'delivery-ready', shown(done));
  assert.equal(done.delivery.evidencePublication, 'deferred-to-explicit-sdk-finaliser');
  assert.equal(w.createsAt(address), 0, 'a replay reads its sources and sends no evidence');
  assert.equal(w.effects.deliverySubmit.length, 1, 'the Deliverable is not submitted again');
});

test('a delivery-ready session retained without its own evidence copy is replayed from its stored answer and publishes nothing', async (t) => {
  const w = await world(t), p = await w.purchase(), tx = p.pay(), address = evidenceAddress(p);
  assert.equal((await p.claim(tx)).delivery?.status, 'delivery-ready');

  // Simulate a delivery-ready session written before this seller retained its
  // own copy: the SDK checkpoint still holds the exact signed evidence.
  await w.editRetainedSession(p.jobId, (session) => { delete session.deliveryReady.evidence; });
  await w.host().close();
  const on = await w.startShipped({ deliveryEvidenceEnabled: true }); t.after(() => on.close());
  const post = async () => { const wireRequest = await w.signedClaim(p, tx);  const res = await w.hostFetch(`${on.url}/dacs/v1/payments`, { method: 'POST', headers: { 'content-type': 'application/json', [DACS_SELLER_HTTP_HEADER]: wireRequest.header }, body: wireRequest.rawBody }); assert.equal(res.status, 200); return res.json(); };
  const done = await post();
  assert.equal(done.delivery?.status, 'delivery-ready', shown(done));
  assert.equal(done.delivery.evidencePublication, 'deferred-to-explicit-sdk-finaliser');
  assert.equal(w.createsAt(address), 0, 'a replay does not recover the evidence from the SDK checkpoint');
  assert.equal(w.effects.deliverySubmit.length, 1);
});

test('a delivery evidence verifier that throws leaves a held delivery-ready native refresh', async (t) => {
  const w = await world(t, { deliveryEvidenceEnabled: true }), p = await w.purchase(), tx = p.pay(), address = evidenceAddress(p);
  assert.equal((await p.claim(tx)).delivery?.status, 'delivered');
  w.faults.verifyReceipt = ({ artifactKind, logicalAddress }) => {
    if (artifactKind === 'SettlementEvidence' && logicalAddress === address) throw new Error('TEST receipt read timed out');
  };
  const held = await w.refreshPayment(p, tx);
  assert.equal(held.status, 'payment-evidenced', shown(held));
  assert.equal(held.delivery?.status, 'delivery-ready', shown(held));
  assert.equal(held.delivery?.evidencePublication, 'held-readback-only', shown(held));
  assert.match(held.delivery?.reason ?? '', /receipt read timed out/);
  assert.equal(w.createsAt(address), 1, 'a verifier failure never asks the wallet again');
  w.faults.verifyReceipt = null;
  assert.equal((await w.refreshPayment(p, tx)).delivery?.status, 'delivered');
  assert.equal(w.createsAt(address), 1);
});

test('an indeterminate delivery evidence verdict is reported as unavailable, not as differing evidence', async (t) => {
  const w = await world(t, { deliveryEvidenceEnabled: true }), p = await w.purchase(), tx = p.pay(), address = evidenceAddress(p);
  assert.equal((await p.claim(tx)).delivery?.status, 'delivered');
  w.faults.verifyReceipt = ({ artifactKind, logicalAddress }) =>
    artifactKind === 'SettlementEvidence' && logicalAddress === address ? 'indeterminate' : undefined;
  const held = await w.refreshPayment(p, tx);
  assert.equal(held.status, 'payment-evidenced');
  assert.equal(held.delivery?.status, 'delivery-ready', shown(held));
  assert.equal(held.delivery?.evidencePublication, 'held-readback-only');
  assert.match(held.delivery?.reason ?? '', /unavailable/);
  assert.doesNotMatch(held.delivery?.reason ?? '', /differs/);
  w.faults.verifyReceipt = null;
  const done = await w.refreshPayment(p, tx);
  assert.equal(done.delivery?.status, 'delivered');
  assert.equal(w.createsAt(address), 1);
});

test('retained delivery evidence that was changed, and a readback or receipt that differs, are each held with their own reason and send nothing', async (t) => {
  const w = await world(t, { deliveryEvidenceEnabled: true }), p = await w.purchase(), tx = p.pay(), address = evidenceAddress(p);
  assert.equal((await p.claim(tx)).delivery?.status, 'delivered');
  const saved = clone(await w.retainedSession(p.jobId)), { evidence } = saved.deliveryReady;
  // Evidence the seller itself signed, so that only the changed member is wrong; its hash is kept with it.
  const signed = async (change) => {
    const unsigned = { ...evidence };
    delete unsigned.signature;
    const changed = await core.signComponentArtifact({ ...unsigned, ...change }, core.ARTIFACT_SEPARATORS.SettlementEvidence, { signer: w.sellerKey.claim, algorithm: 'ed25519', sign: w.sellerKey.signBytes });
    return (session) => { session.deliveryReady.evidence = changed; session.deliveryReady.evidenceHash = core.contentHash(changed); };
  };
  const otherJob = await signed({ jobId: '01ARZ3NDEKTSV4RRFFQ69G5FAV' }), otherReport = await signed({ deliverableContentHash: 'a'.repeat(64) });
  const otherSignature = `${evidence.signature.value[0] === 'A' ? 'B' : 'A'}${evidence.signature.value.slice(1)}`;
  const EVIDENCE = 'retained delivery evidence differs from the verified Deliverable', WORK = 'retained delivery evidence work differs from the verified Deliverable';
  const READBACK = 'delivery evidence readback differs', RECEIPT = 'retained delivery evidence receipt differs';
  // The evidence verifier's own refusal has no row: no edit found here passes the first check and fails that verifier.
  const table = [
    ['an extra field', EVIDENCE, (session) => { session.deliveryReady.evidence.note = 'TEST'; }],
    ['evidence of another job', EVIDENCE, otherJob],
    ['evidence of another report', EVIDENCE, otherReport],
    ['a changed signature', EVIDENCE, (session) => { session.deliveryReady.evidence.signature.value = otherSignature; }],
    ['another evidence hash', EVIDENCE, (session) => { session.deliveryReady.evidenceHash = 'a'.repeat(64); }],
    ['another work address', WORK, (session) => { session.deliveryEvidenceWork.address = `${address}-other`; }],
    ['another work hash', WORK, (session) => { session.deliveryEvidenceWork.evidenceHash = 'a'.repeat(64); }],
    ['another kept receipt', RECEIPT, (session) => { session.deliveryEvidenceWork.receipt.transactionRef.value = 'a'.repeat(64); }],
    ['a substituted readback artifact', READBACK, null, { evidenceRead: (read) => ({ ...read, artifact: { ...read.artifact, observedAt: read.artifact.observedAt + 1 } }) }],
    ['an invalid receipt verdict', READBACK, null, { verifyReceipt: ({ artifactKind }) => (artifactKind === 'SettlementEvidence' ? 'invalid' : undefined) }],
  ];
  for (const [label, reason, edit, faults = {}] of table) {
    if (edit) await w.editRetainedSession(p.jobId, edit);
    Object.assign(w.faults, faults);
    const held = await w.refreshPayment(p, tx);
    assert.equal(held.delivery?.status, 'delivery-ready', `${label}: ${shown(held)}`);
    assert.equal(held.delivery.evidencePublication, 'held-readback-only', label);
    assert.equal(held.delivery.reason, reason, label);
    Object.assign(w.faults, { evidenceRead: null, verifyReceipt: null });
    if (edit) await w.editRetainedSession(p.jobId, (session) => { Object.assign(session, clone({ deliveryReady: saved.deliveryReady, deliveryEvidenceWork: saved.deliveryEvidenceWork })); });
  }
  assert.equal((await w.refreshPayment(p, tx)).delivery?.status, 'delivered');
  assert.equal(w.createsAt(address), 1);
  assert.equal(publishedEvidence(w), 1);
});

test('a delivery evidence capability that rejects without an Error leaves a held native refresh', async (t) => {
  const w = await world(t, { deliveryEvidenceEnabled: true }), p = await w.purchase(), tx = p.pay(), address = evidenceAddress(p);
  assert.equal((await p.claim(tx)).delivery?.status, 'delivered');
  // A capability may reject with no Error object at all; the native refresh
  // still resolves with a retryable held readback.
  w.faults.readRetainedThrowKind = 'SettlementEvidence';
  const held = await w.refreshPayment(p, tx);
  assert.equal(held.status, 'payment-evidenced');
  assert.equal(held.delivery?.status, 'delivery-ready', shown(held));
  assert.equal(held.delivery?.evidencePublication, 'held-readback-only', shown(held));
  assert.equal((await w.refreshPayment(p, tx)).delivery?.status, 'delivered');
  assert.equal(w.createsAt(address), 1);
});

// A reader that never answers is given up on at its local deadline: the claim is a held readback, and the next claim delivers.
for (const hung of ['retained read', 'receipt verification']) test(`a delivery evidence ${hung} that never answers is a held readback, and the next claim delivers`, async (t) => {
  const w = await world(t, { deliveryEvidenceEnabled: true }), p = await w.purchase(), tx = p.pay(), address = evidenceAddress(p);
  assert.equal((await p.claim(tx)).delivery?.status, 'delivered');
  let asked; const reached = new Promise((resolve) => { asked = resolve; });
  // The host waits for a reader that ignores its signal when it closes, so this one stops when the deadline aborts it.
  const never = (options) => { asked(); return new Promise((resolve) => options?.signal?.addEventListener('abort', () => resolve('indeterminate'))); };
  if (hung === 'retained read') w.faults.readRetainedEvidenceHang = never;
  else w.faults.verifyReceipt = ({ artifactKind, logicalAddress }, options) => (artifactKind === 'SettlementEvidence' && logicalAddress === address ? never(options) : undefined);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = w.refreshPayment(p, tx);
  assert.equal(await Promise.race([reached.then(() => 'asked'), pending.then(() => 'answered')]), 'asked', 'the refresh must reach the reader that never answers');
  t.mock.timers.tick(10_000);
  const held = await pending;
  t.mock.timers.reset();
  assert.equal(held.status, 'payment-evidenced', shown(held));
  assert.equal(held.delivery?.evidencePublication, 'held-readback-only', shown(held));
  assert.match(held.delivery?.reason ?? '', /deadline expired/);
  w.faults.readRetainedEvidenceHang = null; w.faults.verifyReceipt = null;
  assert.equal((await w.refreshPayment(p, tx)).delivery?.status, 'delivered');
  assert.equal(w.createsAt(address), 1);
});

// A claim that dies after the permit was consumed and before the seller kept
// what it would send: the seller's own record holds no report, and the SDK
// hands back the candidate it prepared and retained at consumption. The
// producer may answer differently by then; the retained candidate is what is
// delivered, bound to this job, Agreement and settlement, and checked against
// the schema again.
for (const schemaUrl of [true, false]) test(`a paid order is delivered with the candidate retained at permit consumption, whatever the producer answers after the restart (schema ${schemaUrl})`, async (t) => {
  let body = 'TEST report body old';
  const w = await world(t, { schemaUrl, deliverableProducer: (input) => report({ body: [body] })(input) });
  const p = await w.purchase(), tx = p.pay(), deliverable = `dacs4:deliverable:${p.jobId}`;
  w.faults.beforeDeliverySubmit = async () => { w.loseJobLock(p.jobId); };
  assert.equal((await p.claim(tx)).error, 'seller_unavailable', 'the claim died before it sent anything');
  assert.deepEqual(w.effects.deliverySubmit, []);
  w.faults.beforeDeliverySubmit = null;
  // The process died before the seller kept what it was about to send.
  await w.editRetainedSession(p.jobId, (session) => { delete session.deliverySentReport; delete session.deliverySubmitted; delete session.deliveryAdapter; });
  body = 'TEST report body new';
  await w.restart();
  const answer = await p.claim(tx);
  assert.equal(answer.delivery?.status, 'delivery-ready', shown(answer));
  assert.deepEqual(w.effects.deliverySubmit, [deliverable], 'the Deliverable is submitted once');
  assert.equal(w.createsAt(deliverable), 1);
  assert.deepEqual(w.writtenAt(deliverable).body, ['TEST report body old'], 'the candidate retained at consumption is sent');
  assert.equal(core.sha256Hex(core.canonicalize(w.writtenAt(deliverable))), answer.delivery.contentHash);
});

test('a completed delivery whose delivery-ready checkpoint is gone is withheld, never rebuilt by a replay, and sends nothing again', async (t) => {
  let body = 'TEST report body old';
  const w = await world(t, { deliverableProducer: (input) => report({ body: [body] })(input) });
  const p = await w.purchase(), tx = p.pay(), deliverable = `dacs4:deliverable:${p.jobId}`;
  const first = await p.claim(tx);
  assert.equal(first.delivery?.status, 'delivery-ready', shown(first));
  await w.editRetainedSession(p.jobId, (session) => { delete session.deliveryReady; session.stage = 'native-payment-evidenced'; });
  body = 'TEST report body new';
  await w.restart();
  const again = await p.claim(tx);
  assert.equal(again.error, 'seller_unavailable', 'the stored answer is withheld while its checkpoint cannot be read');
  assert.deepEqual(w.effects.deliverySubmit, [deliverable], 'the Deliverable is submitted once');
  assert.equal(w.createsAt(deliverable), 1);
});

test('deterministic fixture job IDs stay distinct across independent worlds', async t=>{
  const first=await world(t),second=await world(t);
  assert.notEqual((await first.purchase()).jobId,(await second.purchase()).jobId);
});

test('the fixture node signs storage CREATEs with the fee and execution edits the pinned SDK writes', async () => {
  const node = demosNode(), writer = key(12);
  for (const artifact of [{ TEST: 'evidence' }, { TEST: 'e'.repeat(12_000) }]) {
    const { content } = node.create(writer, { logicalAddress: 'dacs4:payment:TEST-job:demos-native:DEM:2', artifact, artifactKind: 'SettlementEvidence' }, { land: false });
    assert.equal(await sdkRegeneratesSignedCreate(content), true, `${Buffer.byteLength(JSON.stringify(artifact))} bytes`);
  }
});

test('deterministic fixture transfers advance the payer nonce',()=>{
  const node=demosNode(),from=key(12).address,to=key(17).address,input={from,to,amountOs:'2500000000'};
  assert.notEqual(node.pay(input),node.pay(input));
  assert.equal(node.accountNonce(from),2);
});

test('a rejected signing answer with no retained CREATE recovers from the owning journal after restart',async t=>{
 const w=await world(t),p=await w.purchase(),tx=p.pay(),address=paymentAddress(p);w.faults.signCreate.push('invalid');
 const first=await p.claim(tx);assert.equal(first.status,'held');assert.equal(await w.walletJournal().readSignedProjection({logicalAddress:address}),null);
 await w.restart();const done=await p.claim(tx);assert.equal(done.status,'payment-evidenced',shown(done));assert.equal(w.effects.signCreate.length,2);assert.equal(w.createsAt(address),1);
});
test('an unreadable signing journal holds only until its original owner recovers',async t=>{
 const w=await world(t),p=await w.purchase(),tx=p.pay(),address=paymentAddress(p);w.walletJournal().close();
 assert.equal((await p.claim(tx)).status,'held');w.restartWallet();await w.restart();const again=await p.claim(tx);
 assert.equal(again.status,'payment-evidenced',shown(again));assert.equal(w.effects.signCreate.length,1);assert.equal(w.createsAt(address),1);
});

for(const projectionReader of [false,true])for(const code of ['SQLITE_BUSY','SQLITE_IOERR','resolver-timeout'])test(`rejected signing and ${code} projection read recover through the same owner, consumer reader=${projectionReader}`,async t=>{
 const w=await world(t,{projectionReader}),p=await w.purchase(),tx=p.pay(),address=paymentAddress(p);w.faults.signCreate.push('throw');
 const prepare=DatabaseSync.prototype.prepare;
 DatabaseSync.prototype.prepare=function(sql,...args){if(sql==='SELECT tx_hash, nonce, signed_transaction FROM evidence_creates WHERE logical_address = ? AND superseded_at IS NULL'&&w.effects.signCreate.length>0)throw Object.assign(new Error('TEST temporary projection storage failure'),{code});return prepare.call(this,sql,...args);};
 let first;try{first=await p.claim(tx);}finally{DatabaseSync.prototype.prepare=prepare;}
 assert.equal(first.status,'held',shown(first));assert.equal(first.nativeReadCode,code);assert.equal(w.effects.signCreate.length,1);assert.equal(w.createsAt(address),0);
 w.restartWallet();await w.restart();const done=await p.claim(tx);assert.equal(done.status,'payment-evidenced',shown(done));assertDeliveryStage(done,w);
 assert.equal(w.effects.signCreate.length,2);assert.equal(w.createsAt(address),1);
});

test('an unchanged owner recovers a retained unknown checkpoint without catch-time unsigned permission',async t=>{
 const w=await world(t,{projectionReader:false}),p=await w.purchase(),tx=p.pay(),address=paymentAddress(p);w.faults.signCreate.push('throw');assert.equal((await p.claim(tx)).status,'held');
 await w.editRetainedSession(p.jobId,session=>{session.nativeEvidenceWork.anchorOutcome='unknown';delete session.nativeEvidenceWork.journalVersion;delete session.nativeEvidenceWork.anchorAnswer;});
 w.restartWallet();await w.restart();const done=await p.claim(tx);assert.equal(done.status,'payment-evidenced',shown(done));assert.equal(w.createsAt(address),1);assertDeliveryStage(done,w);
});

for(const [kind,fault] of [['signCreate','throw'],['broadcast','drop']])test(`a missing evidence artifact cannot ${kind==='signCreate'?'sign':'rebroadcast'} while the original transfer is unverified`,async t=>{
 const w=await world(t),p=await w.purchase(),tx=p.pay(),address=paymentAddress(p);w.faults[kind].push(fault);assert.equal((await p.claim(tx)).status,'held');
 const signed=w.effects.signCreate.length,broadcasts=w.effects.broadcast.length;w.node.faults.transactionDown=hash=>hash===tx;
 const retry=await p.claim(tx);assert.equal(retry.status,'held',shown(retry));assert.equal(retry.anchorError?.code,'payment_readback_required');
 assert.equal(w.effects.signCreate.length,signed);assert.equal(w.effects.broadcast.length,broadcasts);assert.equal(w.createsAt(address),0);
 w.node.faults.transactionDown=()=>false;await w.restart();w.passConfirmationWait();const done=await p.claim(tx);assert.equal(done.status,'payment-evidenced',shown(done));assert.equal(w.createsAt(address),1);assertDeliveryStage(done,w);
});

test('a plain evidence signer failure preserves its bounded stage before any wallet effect',async t=>{
 const w=await world(t),p=await w.purchase(),tx=p.pay();w.faults.sign.push('throw-evidence');const answer=await p.claim(tx);
 assert.equal(answer.status,'indeterminate',shown(answer));assert.equal(answer.step,'evidence-signing');assert.equal(answer.cause,'evidence-signing-failed');assert.equal(w.effects.signCreate.length,0);assert.equal(w.effects.deliverySubmit.length,0);
});

for(const field of ['artifact','missing-artifact','projection','receipt'])test(`completed native delivery authenticates fresh ${field} before answering a repeated claim`,async t=>{
 const w=await world(t),p=await w.purchase(),tx=p.pay();
 const first=await p.claim(tx);assert.equal(first.delivery?.status,'delivery-ready');await w.restart();
 w.faults.deliveryRead=read=>{if(field==='artifact')read.artifact.body=['TEST different bytes'];else if(field==='missing-artifact')delete read.artifact;else if(field==='projection')read.signedProjection.content.nonce++;else read.receipt.evidence.value='TEST changed proof';return read;};
 assert.equal((await w.refreshPayment(p,tx)).delivery?.status,'held');assert.equal((await w.refreshPayment(p,tx)).delivery?.status,'held');
 w.faults.deliveryRead=null;assert.equal((await w.refreshPayment(p,tx)).delivery?.status,'delivery-ready');assert.equal(w.effects.deliverySubmit.length,1);assert.deepEqual(await p.claim(tx),first,'the wire outcome is unchanged');
});
for(const size of [16385,131072])test(`a ${size}-byte Listing above the CREATE cap is refused before an Agreement or payment`,async t=>{
 const producer=input=>{const value=report({body:['']})(input);value.body[0]='a'.repeat(size-Buffer.byteLength(core.canonicalize(value)));return value;};
 const w=await world(t,{deliverableProducer:producer,deliverableExtension:{expectedSizeBytes:size}});
 await assertInlineSizeRefused(w);
 await w.restart();
 await assertInlineSizeRefused(w);
});

for(const restart of [false,true])test(`a corrected schema-invalid producer report keeps the same paid order retryable${restart?' after restart':''}`,async t=>{
 let valid=true;
 const schemaUrl='urn:TEST:correctable-schema',w=await world(t,{deliverableExtension:{schemaUrl},
  deliverableProducer:input=>report({mustHave:valid?'present':'missing'})(input),
  deliverySchemaVerifier:{schemaUrl,verify:({cleartextPayload})=>cleartextPayload.mustHave==='present'?{disposition:'valid'}:{disposition:'invalid',reason:'TEST schema rejects the current seller report'}}});
 const p=await w.purchase(),tx=p.pay();valid=false;assert.equal((await p.claim(tx)).delivery?.status,'held');assert.equal(w.effects.deliverySubmit.length,0);
 if(restart)await w.restart();valid=true;
 const done=await p.claim(tx);assert.equal(done.delivery?.status,'delivery-ready',shown(done));
 assert.equal(w.effects.deliverySubmit.length,1);assert.equal(w.createsAt(paymentAddress(p)),1);
});

test('native integration claims use the filesystem-flow deadline and preserve its classified timeout cause',async t=>{
 const w=await world(t),p=await w.purchase(),tx=p.pay(),deadlines=[],timeout=AbortSignal.timeout.bind(AbortSignal);
 t.mock.method(AbortSignal,'timeout',ms=>{if(ms!==NATIVE_FLOW_TIMEOUT_MS)return timeout(ms);deadlines.push(ms);return AbortSignal.abort(new DOMException('TEST deadline','TimeoutError'));});
 t.mock.method(globalThis,'fetch',async(_url,input)=>{throw input.signal.reason;});
 const answer=await p.claim(tx);
 assert.deepEqual({causeCode:answer.causeCode,timeoutMs:deadlines[0]},{causeCode:'timeout',timeoutMs:60_000});
});

for(const fault of ['malformed','malformed-valid','throw'])test(`a ${fault} schema answer leaves the paid report correctable`,async t=>{
 let available=true;const schemaUrl='urn:TEST:retryable-schema-answer';
 const w=await world(t,{deliverableExtension:{schemaUrl},deliverySchemaVerifier:{schemaUrl,verify:()=>{
  if(available)return{disposition:'valid'};if(fault==='throw')throw new Error('TEST schema reader stopped');return fault==='malformed-valid'?{disposition:'valid',extra:'TEST unexpected member'}:{disposition:'unknown'};
 }}}),p=await w.purchase(),tx=p.pay();
 available=false;
 assert.equal((await p.claim(tx)).delivery?.status,'held');assert.equal(w.effects.deliverySubmit.length,0);
 available=true;assert.equal((await p.claim(tx)).delivery?.status,'delivery-ready');assert.equal(w.effects.deliverySubmit.length,1);
});

test('one exact prepared candidate uses one successful schema verdict within the delivery run',async t=>{
 let calls=0,paying=false;const schemaUrl='urn:TEST:single-candidate-check';
 const w=await world(t,{deliverableExtension:{schemaUrl},deliverySchemaVerifier:{schemaUrl,verify:()=>!paying||++calls===1?{disposition:'valid'}:{disposition:'invalid',reason:'TEST inconsistent second answer'}}});
 const p=await w.purchase();paying=true;
 const done=await p.claim(p.pay());assert.equal(done.delivery?.status,'delivery-ready',shown(done));assert.equal(calls,1);
});

test('a held paid claim after a restart asks the schema verifier once: the payment\'s own commitment readback starts no other check',async t=>{
 let calls=0,paying=false;const schemaUrl='urn:TEST:held-claim-one-check';
 const w=await world(t,{deliverableExtension:{schemaUrl},deliverySchemaVerifier:{schemaUrl,verify:()=>{if(!paying)return{disposition:'valid'};calls++;return{disposition:'indeterminate',reason:'TEST schema authority unavailable'};}}});
 const p=await w.purchase(),tx=p.pay();await w.restart();paying=true;
 assert.equal((await p.claim(tx)).delivery?.status,'held');
 // Longer than the open order's check waits before it starts.
 await new Promise(resolve=>setTimeout(resolve,2_500));
 assert.equal(calls,1);
});

for(const failure of ['unavailable','changed'])test(`cached delivered claims reauthenticate ${failure} delivery evidence across restart`,async t=>{
 const w=await world(t,{deliveryEvidenceEnabled:true}),p=await w.purchase(),tx=p.pay(),address=evidenceAddress(p);
 const first=await p.claim(tx);assert.equal(first.delivery?.status,'delivered');await w.restart();
 if(failure==='unavailable')w.node.faults.transactionDown=hash=>hash===w.signedCreate(address).hash;
 else w.faults.evidenceRead=read=>{read.receipt.transactionRef.value='e'.repeat(64);return read;};
 const held=await w.refreshPayment(p,tx);assert.notEqual(held.delivery?.status,'delivered');assert.equal(held.delivery?.evidencePublication,'held-readback-only',shown(held));
 w.node.faults.transactionDown=()=>false;w.faults.evidenceRead=null;assert.equal((await w.refreshPayment(p,tx)).delivery?.status,'delivered');assert.equal(w.createsAt(address),1);
});
test('delivery evidence returns its first authenticated receipt across later observations and restart',async t=>{
 const w=await world(t,{deliveryEvidenceEnabled:true}),p=await w.purchase(),tx=p.pay(),address=evidenceAddress(p);
 const first=await p.claim(tx);assert.equal(first.delivery?.status,'delivered');const receipt=first.delivery.evidenceReceipt;
 w.node.faults.observedAt=receipt.observedAt+1;
 assert.deepEqual((await p.claim(tx)).delivery?.evidenceReceipt,receipt);await w.restart();
 assert.deepEqual((await w.refreshPayment(p,tx)).delivery?.evidenceReceipt,receipt);
 const saved=await w.retainedSession(p.jobId);assert.deepEqual(saved.deliveryEvidenceWork.receipt,receipt);assert.equal(w.createsAt(address),1);
});

for(const failure of ['none','unavailable','changed'])test(`disabling evidence publication preserves authenticated delivered facts with ${failure} readback after restart`,async t=>{
 const w=await world(t,{deliveryEvidenceEnabled:true}),p=await w.purchase(),tx=p.pay(),address=evidenceAddress(p);
 const first=await p.claim(tx);assert.equal(first.delivery?.status,'delivered',shown(first));
 const signed=await w.signedClaim(p,tx);await w.host().close();
 const off=await w.startShipped({deliveryEvidenceEnabled:false});t.after(()=>off.close());
 const post=async(request)=>{request ??= await w.signedClaim(p,tx);const res=await w.hostFetch(`${off.url}/dacs/v1/payments`,{method:'POST',headers:{'content-type':'application/json',[DACS_SELLER_HTTP_HEADER]:request.header},body:request.rawBody});return{status:res.status,body:await res.json()};};
 if(failure==='unavailable')w.node.faults.transactionDown=hash=>hash===w.signedCreate(address).hash;
 if(failure==='changed')w.faults.evidenceRead=read=>{read.receipt.transactionRef.value='e'.repeat(64);return read;};
 const observed=await post();
 if(failure==='none'){assert.equal(observed.status,200);assert.equal(observed.body.delivery?.status,'delivered',shown(observed.body));}
 else{assert.deepEqual([observed.status,observed.body.error],[503,'seller_source_unavailable'],shown(observed.body));assert.equal(causeOf(observed.body),failure);}
 w.node.faults.transactionDown=()=>false;w.faults.evidenceRead=null;
 for(let refresh=0;refresh<2;refresh++){
  const done=await w.refreshPayment(p,tx);assert.equal(done.delivery?.status,'delivered',shown(done));
  assert.deepEqual(done.delivery.evidenceRef,first.delivery.evidenceRef);assert.deepEqual(done.delivery.evidenceReceipt,first.delivery.evidenceReceipt);
 }
 assert.equal(w.createsAt(address),1);assert.equal(w.effects.deliverySubmit.length,1);
});

test('disabling publication recovers an already landed evidence CREATE with a lost answer by readback',async t=>{
 const w=await world(t,{deliveryEvidenceEnabled:true}),p=await w.purchase(),tx=p.pay(),address=evidenceAddress(p);
 w.faults.artifactPublish.push('SettlementEvidence:land-throw');const held=await p.claim(tx);
 assert.equal(held.delivery?.evidencePublication,'held-readback-only');assert.equal(w.createsAt(address),1);
 const signed=await w.signedClaim(p,tx);await w.host().close();const off=await w.startShipped({deliveryEvidenceEnabled:false});t.after(()=>off.close());
 const response=await w.hostFetch(`${off.url}/dacs/v1/payments`,{method:'POST',headers:{'content-type':'application/json',[DACS_SELLER_HTTP_HEADER]:signed.header},body:signed.rawBody});
 assert.equal(response.status,200);const done=await response.json();assert.equal(done.delivery?.status,'delivered',shown(done));
 assert.equal(done.delivery.evidenceRef.anchor.locator,address);assert.equal(w.createsAt(address),1);
});

test('disabling publication holds absent prior work without a new CREATE and enabling resumes it once',async t=>{
 const w=await world(t,{deliveryEvidenceEnabled:true}),p=await w.purchase(),tx=p.pay(),address=evidenceAddress(p);
 w.faults.artifactPublish.push('SettlementEvidence');assert.equal((await p.claim(tx)).delivery?.evidencePublication,'held-readback-only');assert.equal(w.createsAt(address),0);
 await w.host().close();let running=await w.startShipped({deliveryEvidenceEnabled:false});t.after(()=>running.close());
 const post=async()=>{const signed=await w.signedClaim(p,tx);const response=await w.hostFetch(`${running.url}/dacs/v1/payments`,{method:'POST',headers:{'content-type':'application/json',[DACS_SELLER_HTTP_HEADER]:signed.header},body:signed.rawBody});assert.equal(response.status,200);return response.json();};
 for(let attempt=0;attempt<2;attempt++){const held=await post();assert.equal(held.delivery?.evidencePublication,'held-readback-only',shown(held));assert.equal(w.createsAt(address),0);}
 await running.close();running=await w.startShipped({deliveryEvidenceEnabled:true});assert.equal((await post()).delivery?.status,'delivered');assert.equal(w.createsAt(address),1);
});

// A native read is authenticated whole: a projection that conflicts with the
// receipt it arrived with is not a delivery, on the first claim as on a repeat.
test('a native delivery read whose signed projection conflicts with its receipt is held',async t=>{
 const w=await world(t),p=await w.purchase(),tx=p.pay(),deliverable=`dacs4:deliverable:${p.jobId}`;
 w.faults.deliveryRead=read=>{read.signedProjection.content.nonce++;return read;};
 const held=await p.claim(tx);
 assert.equal(held.delivery?.status,'held',shown(held));
 w.faults.deliveryRead=null;
 const done=await p.claim(tx);
 assert.equal(done.delivery?.status,'delivery-ready',shown(done));
 assert.equal(w.createsAt(deliverable),1);
});

// The storage CREATE writer refuses JSON nested past 64 levels before it builds
// a transaction. A report that deep is refused at preparation, so the payment
// permit is never spent and a corrected producer still delivers this order.
test('a report nested past the storage CREATE depth is held before the permit is spent and recovers with corrected bytes',async t=>{
 let deep=false;
 // Both answers are the same canonical size, as the Listing declares.
 const producer=input=>{const value=report({body:['a'.repeat(172)]})(input);
  if(deep){let node=['a'.repeat(32)];for(let level=0;level<70;level++)node=[node];value.body=node;}
  return value;};
 const w=await world(t,{schemaUrl:false,deliverableProducer:producer});
 const p=await w.purchase(),tx=p.pay(),deliverable=`dacs4:deliverable:${p.jobId}`;
 deep=true;
 const held=await p.claim(tx);
 assert.equal(held.delivery?.status,'held',shown(held));
 assert.match(held.delivery.reason,/nests deeper than one storage CREATE can carry/);
 assert.equal(w.createsAt(deliverable),0,'the deep report never reaches the CREATE writer');
 deep=false;
 const done=await p.claim(tx);
 assert.equal(done.delivery?.status,'delivery-ready',shown(done));
 assert.equal(w.createsAt(deliverable),1);
});

// The payment was accepted, so the age of its request does not stop it; the delegation of this request outlives the attempt's lease, and
// an attempt whose lease has ended sends nothing. No expired request is answered with a signature. The short delegation ends well inside
// the lease, so only its own end is under test: it decides whether the payment is accepted, as the request's does, and stops nothing after that.
for (const stage of ['entry', 'restore', 'publish', 'approval']) for (const expiry of ['delegation', 'short delegation', 'request']) test(expiry !== 'delegation' ? `payment recovery held during agent ${stage} finishes once after its ${expiry} expired`
  : `payment recovery held during agent ${stage} sends nothing after its delegation expired and its lease ended`, { timeout: NATIVE_RECOVERY_TIMEOUT_MS }, async (t) => {
  const w = await world(t), p = await w.purchase(), tx = p.pay(), address = evidenceAddress(p);
  assert.equal((await p.claim(tx)).delivery?.status, 'delivery-ready');
  assert.equal(w.createsAt(address), 0);
  let enter, release;
  const entered = new Promise(resolve => { enter = resolve; });
  const released = new Promise(resolve => { release = resolve; });
  let pauseRestore = false;
  const admission = w.capabilities().sessionAdmission, resolveVetRecord = admission.resolveVetRecord;
  admission.resolveVetRecord = async query => {
    if (pauseRestore) { pauseRestore = false; enter(); await released; }
    return resolveVetRecord(query);
  };
  const agent = await w.agentFor({ deliveryEvidenceEnabled: true,
    beforePublish: stage === 'publish' ? async () => { enter(); await released; } : null });
  // 'approval': the wallet's approval wait, after the publisher's first check passed.
  if (stage === 'approval') w.faults.artifactApproval = async (kind) => { if (kind === 'SettlementEvidence') { enter(); await released; } };
  const session = agent.durableSessionOf(p.jobId), sessionKey = key(99);
  const now = w.capabilities().now, pin = agent.listingPin;
  const store = seller.createSellerTransportStore({ path: join(w.dataDirectory, 'transport', 'transport.sqlite'), now });
  t.after(() => { agent.close(); store.close(); });
  let started = 0;
  const facade = { ...agent, submitPayment: async (body, options) => {
    started += 1;
    if (stage === 'entry') { enter(); await released; }
    return agent.submitPayment(body, options);
  } };
  const { wire, createBuyer } = await wireRouteFixture(t, { agent: facade, listing: w.listing, buyer: w.buyerKey, seller: w.sellerKey, store, now,
    readCommitmentReceipt: w.capabilities().readCommitmentReceipt, requireDelegation: true });
  const handler = seller.createSellerHttpHandler(facade, { wire });
  const body = { jobId: p.jobId, txHash: tx, payerPayingKey: w.buyerKey.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE };
  const rawBody = JSON.stringify(body);
  const signedRequest = async (delegationMs = 600000) => {
    const time = now();
    const payload = { version: '1', kind: 'seller-session-delegation', buyer: w.buyerKey.claim,
      sessionPublicKey: sessionKey.claim.slice('did:demos:agent:'.length), seller: w.sellerKey.claim,
      listingPin: pin, jobId: p.jobId, notBefore: time - 1000, expiresAt: Math.min(time + delegationMs, session.agreement.terms.deadline), profile: wire.binding.profile };
    const delegation = { payload, signature: w.buyerKey.sign(Buffer.from(DACS_SELLER_HTTP_DOMAINS.delegation + core.canonicalize(payload))).toString('base64url') };
    const signed = await (await createBuyer()).signRequest('/dacs/v1/payments', body, { jobId: p.jobId, agreementHash: session.agreementHash, delegation, signer: sessionKey, text: rawBody });
    return { ...signed, delegationExpiry: payload.expiresAt };
  };
  const post = async (signed) => {
    const req = Readable.from([Buffer.from(rawBody)]);
    Object.assign(req, { url: '/dacs/v1/payments', method: 'POST', headers: { 'content-type': 'application/json', [DACS_SELLER_HTTP_HEADER]: signed.header },
      headersDistinct: { 'content-type': ['application/json'], [DACS_SELLER_HTTP_HEADER]: [signed.header] }, socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' } });
    const res = { destroyed: false, writableEnded: false, headersSent: false,
      writeHead(status, headers) { this.status = status; this.headers = headers; this.headersSent = true; }, end(text) { this.body = JSON.parse(text); this.writableEnded = true; } };
    await handler(req, res);
    return res;
  };
  // What the order wrote, and the one transfer its retained payment work and settlement credit name.
  const outcome = () => { agent.assertSettlementCredit(p.jobId); return { payment: agent.durableSessionOf(p.jobId).nativeEvidenceWork.txHash,
    paymentProof: w.createsAt(paymentAddress(p)), proofSignatures: w.effects.signed.length, deliverable: w.createsAt(`dacs4:deliverable:${p.jobId}`),
    deliveries: w.effects.deliverySubmit.length, deliveryEvidence: w.createsAt(address) }; };
  const once = { payment: tx, paymentProof: 1, proofSignatures: 1, deliverable: 1, deliveries: 1, deliveryEvidence: 1 };
  const signed = await signedRequest(expiry === 'short delegation' ? 60000 : undefined);
  pauseRestore = stage === 'restore';
  const pending = post(signed);
  await entered;
  const inspect = () => inspectWireOperation(wire.journal, { seller: w.sellerKey.claim, jobId: p.jobId, path: '/dacs/v1/payments' }), accepted = inspect();
  assert.equal(accepted.state, 'pending', 'the payment is accepted before its request or delegation ends');
  assert.deepEqual(outcome(), { ...once, deliveryEvidence: 0 });
  w.advance((expiry === 'request' ? signed.payload.expiresAt : signed.delegationExpiry) + 1 - now());
  assert.equal(now() < accepted.leaseUntil, expiry !== 'delegation', 'only the long delegation outlives the lease');
  release();
  const refused = await pending, finished = expiry !== 'delegation';
  assert.equal(w.createsAt(address), finished ? 1 : 0, 'the missing evidence CREATE is sent only under a live lease');
  assert.deepEqual([refused.status, refused.body.error, DACS_SELLER_HTTP_HEADER in refused.headers], [408, 'peer_expired', false], shown(refused.body));
  const repeated = await post(signed);
  assert.equal(repeated.status, 408, shown(repeated.body));
  assert.equal(repeated.body.error, 'peer_expired', 'an expired envelope cannot refresh the saved success');
  assert.equal(w.createsAt(address), finished ? 1 : 0);
  const attempt = inspect();
  assert.equal(attempt.state, finished ? 'completed' : 'pending');
  if (!finished) assert.ok(attempt.leaseUntil <= now(), 'the attempt that sent nothing had lost its lease');
  const fresh = await signedRequest();
  assert.equal((await post(fresh)).body.delivery?.status, 'delivered', 'a live request reads or finishes the retained delivery');
  assert.equal((await post(await signedRequest())).body.delivery?.status, 'delivered');
  assert.equal(w.createsAt(address), 1, 'the authorized retry publishes exactly once');
  assert.deepEqual(outcome(), once, 'one payment, one proof and one delivery');
  if (finished) assert.deepEqual([inspect().binding, started], [accepted.binding, 1], 'the accepted attempt alone did the work');
});


test('wire-payment-retained-work-before-finish', async (t) => {
  for (const checkpoint of ['claim', 'evidence-create', 'delivery-checkpoint']) {
    const w = await world(t);
    const p = await w.purchase(), tx = p.pay(), address = paymentAddress(p);
    if (checkpoint === 'claim') w.faults.signCreate.push('throw');
    if (checkpoint === 'evidence-create') w.faults.broadcast.push('drop');
    await w.cutClaim('work-before-completion', p, tx);
    const interrupted = await p.claim(tx);
    assert.ok(interrupted.error || interrupted.status !== 'payment-evidenced', shown(interrupted));
    assert.equal(w.wireState(p).state, 'pending', 'a signing failure publishes no outcome or end');
    w.endFinishCut();
    const retained = await w.retainedSession(p.jobId);
    assert.ok(retained.nativeEvidenceWork, `${checkpoint}: exact claim is durable before HTTP finish`);
    if (checkpoint === 'evidence-create') assert.equal(w.effects.signed.length, 1, 'signed evidence was retained before the lost answer');
    if (checkpoint === 'delivery-checkpoint') assert.ok(retained.deliveryReady, 'delivery checkpoint precedes HTTP finish');
    await w.restart();
    w.beforeRetry();
    if (checkpoint === 'evidence-create') await waitForDroppedAnchor(w, p, tx, w.signedCreate(address));
    let result;
    for (let attempt = 0; attempt < 3; attempt++) { result = await p.claim(tx); if (result.status === 'payment-evidenced') break; }
    assert.equal(result.status, 'payment-evidenced', `${checkpoint}: ${shown(result)}`);
    assertDeliveryStage(result, w);
    assert.equal(w.wireState(p).state, 'completed', 'recovery publishes the final wire outcome');
    assert.equal(w.createsAt(address), 1, `${checkpoint}: same payment evidence`);
    assert.equal(w.effects.signed.length, 1, `${checkpoint}: one evidence signature`);
    assert.equal(w.effects.broadcast.length, checkpoint === 'evidence-create' ? 2 : 1, `${checkpoint}: only a dropped submission is retried`);
    assert.equal(new Set(w.effects.broadcast).size, 1, `${checkpoint}: exact retained broadcast`);
    const delivered = w.effects.deliverySubmit.length;
    await w.restart();
    assert.equal((await p.claim(tx)).status, 'payment-evidenced');
    assert.equal(w.effects.deliverySubmit.length, delivered, 'no repeated delivery start');
  }
});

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

test('a default host frees the units of a purchase whose proposal the seller refused an hour after its admission, retaining no Agreement, and keeps them before', async (t) => {
  const member = { scheme: 'did', verificationRequired: false };
  const buyerRequirement = { requirementVersion: '1', required: [member], preferredPresentation: 'any' };
  const w = await world(t, { contextSessionState: null, buyerRequirement });
  assert.equal((await w.purchase({ expectSigned: false })).disposition, 'rejected');
  const db = new DatabaseSync(join(w.dataDirectory, 'transport', 'transport.sqlite'), { readonly: true });
  let allocations;
  try { allocations = db.prepare('SELECT jobId, state FROM kit_allocations').all(); } finally { db.close(); }
  assert.equal(allocations.length, 1);
  const [{ jobId }] = allocations;
  assert.notEqual(w.wireState({ jobId }, DACS_SELLER_HTTP_PATHS.proposals).state, 'none', 'the refused proposal leaves an operation in the journal');
  assert.equal(allocationOf(w, jobId), 'live');
  w.advance(ABANDONED_PURCHASE_MS / 2);
  await w.restart();
  assert.equal(allocationOf(w, jobId), 'live', 'the purchase is not yet an hour old');
  w.advance(ABANDONED_PURCHASE_MS);
  await w.restart();
  assert.equal(allocationOf(w, jobId), 'released');
});

test('a default host frees the units of a purchase that stopped after its proposal once the Agreement deadline has passed', async (t) => {
  const w = await world(t, { contextSessionState: null }), p = await w.purchase({ commit: false });
  assert.equal(allocationOf(w, p.jobId), 'live');
  await restartPastDeadline(w, p, -MARGIN_MS);
  assert.equal(allocationOf(w, p.jobId), 'live', 'the buyer can still commit until the deadline');
  w.advance(2 * MARGIN_MS);
  await w.restart();
  assert.equal(allocationOf(w, p.jobId), 'released');
});

// The two-sided rule, where a final payment answer alone ends nothing, is covered in abandoned-purchase.test.mjs.
test('an older ordinary proposal with a stored final payment answer ends as it always did', async t => {
  const w = await world(t, { contextSessionState: null }), p = await w.purchase({ commit: false });
  // An older local snapshot only remembers the proposal. The wire journal still has the final payment.
  const { journal, store } = w.wire();
  const target = { jobId: p.jobId, seller: w.sellerKey.claim, path: DACS_SELLER_HTTP_PATHS.payments };
  const effect = reserveEffect(journalStore(journal), { ...target, key: core.contentHash({ target }),
    binding: core.contentHash(target), requestHash: core.contentHash({ jobId: p.jobId }) });
  completeWireEffect(journal, effect, { status: 200, text: JSON.stringify({ status: 'delivered' }) });
  assert.equal(w.wireState(p).state, 'completed');
  w.advance(p.agreement.terms.deadline - NOW + ABANDONED_PURCHASE_MS);
  const port = sellerStoreInternals(store);
  assert.equal(port.orderKind(p.jobId), 'ordinary');
  assert.deepEqual(port.terminalSession(p.jobId, DACS_SELLER_HTTP_PATHS.payments), { terminal: true, state: 'aborted-by-self' });
  assert.equal(allocationOf(w, p.jobId), 'released');
});

test('a default host keeps the units of a committed, unpaid purchase long past its Agreement deadline, and a payment made before the deadline is still accepted when claimed late', async (t) => {
  const w = await world(t, { contextSessionState: null }), p = await w.purchase();
  w.advance(p.agreement.terms.deadline - NOW - 5 * 60_000);
  const tx = p.pay();
  await restartPastDeadline(w, p, 2 * ABANDONED_PURCHASE_MS);
  assert.equal(allocationOf(w, p.jobId), 'live', 'a payment included before the deadline may still be claimed');
  const answer = await p.claim(tx);
  assert.equal(answer.status, 'payment-evidenced', shown(answer));
  assert.equal(allocationOf(w, p.jobId), 'released');
});

test('a default host keeps the units of a purchase whose payment claim was cut short, long after its Agreement deadline, and the buyer\'s retry is delivered', async (t) => {
  const w = await world(t, { contextSessionState: null }), p = await w.purchase(), tx = p.pay();
  await w.crashMidClaim(p, tx);
  await restartPastDeadline(w, p, 10 * ABANDONED_PURCHASE_MS);
  assert.equal(allocationOf(w, p.jobId), 'live');
  w.beforeRetry();
  assert.equal((await p.claim(tx)).status, 'payment-evidenced');
});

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

test('a default host gives back the units of a purchase whose commitment was refused with no effect once its Agreement deadline has passed, with no restart, and admits the next buyer', async (t) => {
  const { w, sweep } = await oneRoomHost(t);
  const p = await w.purchase({ commit: false, anchored: false });
  await assert.rejects(p.client().commit(p.jobId), (error) => error.code === 'agreement_not_anchored');
  assert.notEqual(w.wireState(p, DACS_SELLER_HTTP_PATHS.commitments).state, 'none', 'the refused commitment leaves an operation in the journal');
  await assert.rejects(w.purchase({ commit: false }), (error) => error.code === 'seller_not_ready', 'the first purchase\'s units leave none for a second');
  w.advance(p.agreement.terms.deadline - NOW - MARGIN_MS);
  await sweep();
  assert.equal(allocationOf(w, p.jobId), 'live', 'the buyer can still anchor and commit until the deadline');
  w.advance(2 * MARGIN_MS);
  await sweep(() => allocationOf(w, p.jobId) === 'released');
  p.anchor();
  await assert.rejects(p.client().commit(p.jobId), 'a commitment after the deadline is not accepted, since it could not be paid');
  assert.equal((await w.purchase({ commit: false })).proposalAnswer.disposition, 'complete', 'the next buyer is admitted');
});

test('a commitment made after the Agreement deadline but within an hour of admission is refused with 409, leaves no pending attempt, and its units are given back after the hour', async (t) => {
  const { w, sweep } = await oneRoomHost(t, { deadlineSecAfterCommit: ABANDONED_PURCHASE_MS / 2000 });
  const p = await w.purchase({ commit: false });
  const lateBy = 1_000;
  assert.ok(p.agreement.terms.deadline - NOW + lateBy < ABANDONED_PURCHASE_MS, 'the commitment comes within an hour of admission');
  w.advance(p.agreement.terms.deadline - NOW + lateBy);
  await assert.rejects(p.client().commit(p.jobId), (error) => error.code === 'agreement_deadline_passed' && error.status === 409);
  assert.equal(w.wireState(p, DACS_SELLER_HTTP_PATHS.commitments).state, 'ended', 'the refusal had no effect, so its attempt is not left pending');
  assert.equal(allocationOf(w, p.jobId), 'live', 'an hour has not passed since admission');
  w.advance(ABANDONED_PURCHASE_MS);
  await sweep(() => allocationOf(w, p.jobId) === 'released');
  assert.equal((await w.purchase({ commit: false })).proposalAnswer.disposition, 'complete', 'the next buyer is admitted');
});

test('a commitment refused with no effect is made once the buyer anchors the Agreement, and its units stay long after the deadline', async (t) => {
  const { w, sweep } = await oneRoomHost(t);
  const p = await w.purchase({ commit: false, anchored: false });
  await assert.rejects(p.client().commit(p.jobId), (error) => error.code === 'agreement_not_anchored');
  p.anchor();
  assert.equal((await p.client().commit(p.jobId)).status, 'committed');
  w.advance(p.agreement.terms.deadline - NOW + 3 * ABANDONED_PURCHASE_MS);
  await sweep();
  assert.equal(allocationOf(w, p.jobId), 'live', 'a committed purchase keeps its units, since a payment made before the deadline may be claimed late');
});

test('a report restored from its hash is checked once and a different text is reported once', async (t) => {
  const { default: fs } = await import('node:fs');
  const { write } = fs, lines = [];
  t.mock.method(fs, 'write', (fd, ...rest) => {
    if (fd !== 2) return write.call(fs, fd, ...rest);
    if (String(rest[0]).startsWith('seller-deliverable:')) lines.push(String(rest[0]));
    if (typeof rest[1] === 'function') setImmediate(rest[1]);
  });
  let calls = 0, varying = false;
  const w = await world(t, { deliveryEvidenceEnabled: true, deliverableProducer: (input) => {
    calls++;
    const body = varying ? (calls % 2 ? 'TEST report body two' : 'TEST report body six') : 'TEST report body one';
    return report({ body: [body] })(input);
  } });
  const p = await w.purchase(), tx = p.pay();
  assert.equal((await p.claim(tx)).delivery.status, 'delivered');
  await w.editRetainedSession(p.jobId, (session) => { delete session.deliverySentReport; });
  calls = 0;
  varying = true;
  for (let attempt = 1; attempt <= 2; attempt++) {
    assert.equal((await w.refreshPayment(p, tx)).delivery.status, 'held');
    assert.equal(calls, attempt);
  }
  assert.equal(lines.length, 1);
  assert.match(lines[0], /correct the service module/);
  varying = false;
  assert.equal((await w.refreshPayment(p, tx)).delivery.status, 'delivered');
  assert.equal(calls, 3);
  assert.equal(w.createsAt(`dacs4:deliverable:${p.jobId}`), 1);
});
