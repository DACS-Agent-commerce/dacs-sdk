import { onWindowDeployment } from './order-deployment.mjs';
// Unshipped test world for purchases through `dacs-seller start`'s capability factory: a data directory `init` made with the
// fixture mnemonic, its seller.json complete for start, the seller's adopted stage 5 on the CLI fixture node, and a buyer that
// drives jobs over loopback HTTP to a host startSellerHost runs with the real createSellerCapabilityFactory.
//
// Each stand-in is here because the real piece cannot run against the scripted node:
// - The Listing is signed for the scripted node's clock (T0): `listing publish` signs at the wall clock, while the scripted
//   node's blocks are at T0. Its deliverable size comes straight from `listingTermsFromConfig`. So stage 5 is adopted from a
//   CREATE this world signs with the fixture key.
// - The buyer's Agreement CREATE is signed here with the buyer's key and served by the fixture node; `node.serve` signs with the
//   seller's key, and the seller's Agreement reader requires the buyer as writer.
// - The buyer's transfer is answered by this world's node reads; the scripted node holds no transfer of its own.
// - The Listing-revocation answer (cli-start-factory-stand-ins.mjs): the scripted node cannot prove a marker absent.
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, chmodSync, watch } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { canonicalize, contentHash, createFixedPriceAgreementSignatureContribution, createFixedPriceAgreementSigningPlan, deriveFixedPriceAgreement, ed25519Sign,
  finalityCommitmentAddress, finalizeFixedPriceAgreementContributions, listingAddress, logicalToStorageProgramName, privateKeyFromSeed, sha256Hex, signedBytes } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS as PATHS, TP1_APPROVED_IDENTITY_RECORD as RECORD } from '@kynesyslabs/dacs/wire';
import { ENDPOINT, FIXTURE_MNEMONIC, T0, blockAfterPayments, jsonResponse, ok, setPurchaseAdmission, spyTransactionSignatures } from './seller-node-wallet-world.mjs';
import { nativeSendEdits, nodeSearchRow, nodeStorageAnswer, nodeTransactionAnswer, signedCreateContent } from '../../../../test/helpers/node-transaction-answer.mjs';
import { shippedEvidenceReader } from './shipped-build-evidence.mjs';
import { sessionBuilds, standInFor, walletSessionCalls } from './cli-start-factory-stand-ins.mjs';
import { listeningOnFreePort } from './cli-start-hooks.mjs';

const { demosNetworkBindingId } = await import('@kynesyslabs/dacs-client/node-wallet');
const { buyer } = await import('./protocol-fixture.mjs');
const { agreementCreateProjection } = await import('./agreement-create-projection.mjs');
const { hostBuyer } = await import('./host-context-client.mjs');
const { wireBuyer } = await import('./wire-buyer.mjs');
const { railSteward } = await import('./rail-authority-fixture.mjs');
const { startCliFixtureNode } = await import('./cli-fixture-node.mjs');
const { answerEnrollmentProofs, FIXTURE_RECEIPT_FEE_CEILINGS, TEST_ENROLLMENT_KEY } = await import('./cli-start-world.mjs');
const { fixtureIdentity } = await import('./listing-publish-command-world.mjs');
const { LISTING_ID, adoptedStageFields, completeConfig, sink, writeConfig } = await import('./listing-publish-world.mjs');
const { parsePolicyLedger } = await import('../../src/devnet-demo/operator-approval.mjs');
const { listingTermsFromConfig, parseSellerConfig, sellerApprovalFromConfig, SELLER_APPROVAL_LEDGER_FILE, SELLER_CONFIG_FILE } = await import('../../src/cli/config.mjs');
const { approvalIdOfName, approvalPaths, decisionRecord, parseAskSummary } = await import('../../src/cli/approval-files.mjs');
const { publishFileExclusive } = await import('../../src/devnet-demo/durable-file.mjs');
const { runInit } = await import('../../src/cli/init.mjs');
const { deriveWalletIdentity } = await import('../../src/cli/node-identity.mjs');
const { publishListingStage, readListingPublication } = await import('../../src/cli/listing-publication-record.mjs');
const { createSellerCapabilityFactory } = await import('../../src/cli/seller-composition.mjs');
const { createSellerEnrollmentSource } = await import('../../src/cli/seller-enrollment-source.mjs');
const { attachIdentityPresentation, buildUnsignedIdentityBundle, rebuildListingDraft } = await import('../../src/dacs/listing.mjs');
const { NATIVE_PAYMENT_EVIDENCE } = await import('../../src/dacs/native-payment-evidence-consumer.mjs');
const { contributionVerifier } = await import('../../src/dacs/purchase-protocol.mjs');
const { buildStorageProgramCreatePayload, deriveStorageAddress } = await import('../../src/dacs/wallet-transactions.mjs');
const { startSellerHost } = await import('../../src/host.mjs');

const LISTING_LEAD_MS = 60_000;
const LISTING_LIFETIME_MS = 7 * 24 * 3600_000;
const PRESENTATION_LEAD_MS = 1000;
const ED25519_SEED_BYTES = 32;
// Generated job ids: this stem and a six-digit sequence, a canonical job id.
const JOB_STEM = '01J8N4YV7YVYQ4DB7M8T';
// The buyer's Agreement CREATEs and transfers are each included in their own block, numbered from these on, apart from the
// fixture node's served records (block 7) and the identity blocks the port reads.
const FIRST_AGREEMENT_BLOCK = 30;
const FIRST_PAYMENT_BLOCK = 60;
const TRANSFER_READS = new Set(['getTransactionStatus', 'getTxByHash']);
const CHAIN_FILE = 'chain.json';
// The seller's own connection as its Listing CREATE records it; a reader compares only the network, chain identity and pin version.
const LISTING_BINDING = Object.freeze({ network: RECORD.network, chainIdentity: RECORD.chainIdentity, pinVersion: RECORD.pinVersion,
  endpoint: 'https://seller-node.example.invalid/', transportAuthority: 'dacs-seller-tp1-node' });
// The binding members a buyer's own Agreement CREATE carries: the seller's chain tuple with the buyer's endpoint and authority.
const BINDING_CORE_KEYS = ['source', 'bindingVersion', 'network', 'chainIdentity', 'pinVersion'];
const BUYER_CONNECTION = Object.freeze({ endpoint: 'https://buyer-node.test.invalid/', transportAuthority: 'TEST-buyer' });

// A new private data directory `init` made with the fixture mnemonic, and its seller.json (written), complete for start and
// changed by `change(config)`.
export async function newDataDirectory(t, change) {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-start-purchase-')));
  chmodSync(parent, 0o700);
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const dataDirectory = join(parent, 'seller');
  await runInit({ dataDirectory, identity: fixtureIdentity, stdout: sink() });
  const initial = completeConfig(dataDirectory);
  const config = change({ ...initial, enrollmentAttestationKey: TEST_ENROLLMENT_KEY.trustedNode.publicKey, receiptFeeCeilings: { ...FIXTURE_RECEIPT_FEE_CEILINGS } });
  writeConfig(dataDirectory, config);
  return { dataDirectory, config };
}

const signHash = (signer, tx) => {
  tx.hash = sha256Hex(JSON.stringify(tx.content));
  tx.signature = { type: 'ed25519', data: `0x${signer.signBytes(Buffer.from(tx.hash)).toString('hex')}` };
};

// The fixture mnemonic's key as a test signer `{ claim, address, signBytes }`, derived by the kit's own derivation.
async function fixtureSigner() {
  const identity = await deriveWalletIdentity(FIXTURE_MNEMONIC);
  const privateKey = privateKeyFromSeed(Uint8Array.from(identity.privateKey.subarray(0, ED25519_SEED_BYTES)));
  identity.privateKey.fill(0);
  return { claim: identity.claim, address: identity.address, signBytes: (bytes) => Buffer.from(ed25519Sign(bytes, privateKey)) };
}

// The seller's signed Listing for seller.json's terms, valid around T0; with `sessionNonce` its identity carries it, which a start accepts.
function purchaseListing(config, signer, { claims, sessionNonce }) {
  const unsigned = buildUnsignedIdentityBundle({ address: signer.address, claims, presentedAt: T0 - PRESENTATION_LEAD_MS, sessionNonce });
  const identityBundle = attachIdentityPresentation(unsigned, signer.signBytes(Buffer.from(unsigned.message)).toString('base64url'));
  const terms = listingTermsFromConfig(config, signer.claim, 1);
  const draft = rebuildListingDraft({ ...terms, identityBundle, listingVersion: 1, notBefore: T0 - LISTING_LEAD_MS, notAfter: T0 + LISTING_LIFETIME_MS });
  return { ...structuredClone(draft), signature: { algorithm: 'ed25519', signer: signer.claim, value: signer.signBytes(signedBytes('dacs-listing:v1:', contentHash(draft))).toString('base64url') } };
}

// Puts `listing`'s CREATE, signed by `signer` and recording `binding`, on `node` as a TP-1 node holds it once confirmed in block 1.
// Returns the live count `{ reads }` of the node's answers to the Listing program's read.
function publishListing(node, listing, signer, binding) {
  const logicalAddress = listingAddress(signer.claim, listing.listingId, listing.listingVersion), programName = logicalToStorageProgramName(logicalAddress);
  const storageAddress = deriveStorageAddress(signer.address, programName, 1);
  const tx = buildStorageProgramCreatePayload({ from: signer.address, storageAddress, programName, logicalAddress, signedListing: listing, nonce: 1, timestamp: T0 });
  Object.assign(tx.content, { from_ed25519_address: signer.address, network: RECORD.network, chainIdentity: RECORD.chainIdentity });
  tx.content.data[1].metadata = { logicalAddress, artifactKind: 'Listing', contentHash: contentHash(listing), envelopeHash: sha256Hex(canonicalize(listing)), networkBinding: structuredClone(binding) };
  tx.content = signedCreateContent(tx.content, { referenceBlock: 0 });
  signHash(signer, tx);
  node.applied.set(tx.hash, structuredClone(tx));
  const programReads = { reads: 0 }, answerOthers = node.intercept;
  node.intercept = (row) => {
    if (row.body === null && new URL(row.url).pathname === `/storage-program/${storageAddress}`) programReads.reads += 1;
    return answerOthers(row);
  };
  return programReads;
}

// The buyer's own transport binding for a purchase on `sellerBinding`'s chain: the same tuple, the buyer's endpoint and authority.
function buyerBindingFor(sellerBinding) {
  const pinned = { ...Object.fromEntries(BINDING_CORE_KEYS.map((key) => [key, sellerBinding[key]])), ...BUYER_CONNECTION };
  return { ...pinned, bindingId: demosNetworkBindingId(pinned) };
}

// The buyer-signed Agreement CREATE of `agreement` on `binding`, included in block `blockNumber`, as the fixture node serves it.
function agreementRecord(agreement, binding, blockNumber) {
  const projection = agreementCreateProjection(agreement);
  Object.assign(projection.content, { network: binding.network, chainIdentity: binding.chainIdentity, timestamp: T0 });
  projection.content.data[1].metadata.networkBinding = structuredClone(binding);
  signHash(buyer, projection);
  const native = nodeStorageAnswer(projection);
  return { projection, tx: nodeTransactionAnswer(projection, { blockNumber }), state: { rows: [nodeSearchRow(native)] }, native,
    block: { number: blockNumber, status: 'confirmed', hash: sha256Hex(`TEST agreement block ${blockNumber}`), content: { timestamp: T0 / 1000, ordered_transactions: [projection.hash] },
      validation_data: { simulated: true } } };
}

// The buyer's transfers, each answered on `node` by its hash and its own block. `include` resolves the transfer's hash.
function transferReads(node) {
  const transfers = new Map(), blocks = new Map(), answerOthers = node.intercept, otherHashes = node.blockHash;
  // The node's other blocks and these name each other's hashes.
  node.blockHash = (number) => (blocks.has(number) ? sha256Hex(`TEST-payment-block:${number}`) : otherHashes(number));
  const answer = (row) => {
    const { message, data } = row.body?.params?.[0] ?? {};
    if (message === 'getBlockByNumber' && blocks.has(data?.blockNumber)) {
      const block = blocks.get(data.blockNumber);
      return jsonResponse(ok({ number: block.number, status: 'confirmed', hash: node.blockHash(block.number),
        content: { timestamp: block.includedAt / 1000, previousHash: node.blockHash(block.number - 1), ordered_transactions: [block.txHash] }, validation_data: { simulated: true } }));
    }
    const transfer = TRANSFER_READS.has(message) ? transfers.get(data?.hash) : undefined;
    if (!transfer) return undefined;
    return jsonResponse(ok(message === 'getTransactionStatus' ? { state: 'included', blockNumber: transfer.blockNumber } : nodeTransactionAnswer(transfer, { blockNumber: transfer.blockNumber })));
  };
  node.intercept = async (row) => answer(row) ?? answerOthers(row);
  node.blockOf = blockAfterPayments;
  const include = ({ payee, amountOs, includedAt }) => {
    const blockNumber = FIRST_PAYMENT_BLOCK + blocks.size;
    const content = { type: 'native', from: buyer.address, to: payee, amount: amountOs,
      data: ['native', { nativeOperation: 'send', args: [payee, amountOs] }], nonce: transfers.size + 1, timestamp: includedAt,
      transaction_fee: { network_fee: '1000000000', rpc_fee: '0', additional_fee: '0', rpc_address: null }, from_ed25519_address: buyer.address,
      gcr_edits: nativeSendEdits({ payer: buyer.address, payee, amount: amountOs }) };
    const transfer = { content, blockNumber };
    signHash(buyer, transfer);
    const txHash = transfer.hash;
    transfers.set(txHash, transfer);
    blocks.set(blockNumber, { number: blockNumber, includedAt, txHash });
    return txHash;
  };
  return { include };
}

// The buyer's jobs on `started` (a host the world started), signed on `clock` (the fixture time T0 plus the world's `wall.offsetMs` by default). `newJobId()`
// makes a canonical job id; `admit(jobId)` sends the
// challenge and the context request; `agree(jobId)` admits, proposes, finalizes the Agreement and serves its buyer-signed CREATE
// on the node; `commit(jobId)` sends the commit request with that CREATE, which `signCommit(jobId)` resolves signed anew
// (`{ payload, header, text }`) for a host to be sent; `pay(jobId, { txHash })` includes one transfer for the job (or names the
// transfer `txHash`, one already included) and sends the payment request. `admit` and `agree` resolve the job's state `{ jobId, context, agreement, agreementHash,
// ... }`, the others the host's answer `{ status, body }`; a refused challenge, context request or proposal rejects.
// `moveTo(host)` sends the later requests of the same jobs to `host`, a restart of the seller on a port of its own. `adopt(job)` goes on
// with a job that an earlier process's driver agreed, its state as JSON, and serves its Agreement CREATE on this world's node.
export async function buyerDriver(world, started, { clock = () => T0 + world.wall.offsetMs } = {}) {
  const { walletSession } = started, host = { url: started.host.url, listingPin: started.host.listingPin }, jobs = new Map();
  let sequence = 0, agreements = 0;
  const http = await hostBuyer(host, world.listing, { buyer, seller: world.signer, clock });
  const evidence = new Map();
  const wire = await wireBuyer({ buyer: { claim: buyer.claim, sign: buyer.signBytes }, seller: { claim: world.signer.claim, sign: world.signer.signBytes }, listingPin: host.listingPin,
    clock, publicEndpoint: world.listing.seller.publicEndpoint, readCommitmentReceipt: walletSession.readCommitmentReceipt,
    evidenceFor: async (path, jobId) => (path === PATHS.payments ? evidence.get(jobId) : {}) });
  const post = async (path, signed) => {
    const answer = await http.post(path, signed);
    return { status: answer.status, body: answer.body };
  };
  const send = async (path, job, body) => post(path, await wire.signRequest(path, body, { jobId: job.jobId, agreementHash: job.agreementHash }));
  const refused = (step, answer) => new Error(`TEST the ${step} was refused: ${answer.status} ${answer.text ?? JSON.stringify(answer.body)}`);
  const jobOf = (jobId) => {
    if (!jobs.has(jobId)) jobs.set(jobId, { jobId });
    return jobs.get(jobId);
  };
  const newJobId = () => `${JOB_STEM}${String(++sequence).padStart(6, '0')}`;
  async function admit(jobId = newJobId()) {
    const job = jobOf(jobId), issued = await http.challenge(jobId);
    if (issued.status !== 200) throw refused('challenge', issued);
    const context = await http.context(jobId, issued.body.sessionNonce);
    if (context.status !== 200) throw refused('context request', context);
    job.context = context.body.value;
    return job;
  }
  async function agree(jobId) {
    const job = await admit(jobId), { input, scope } = job.context;
    const plan = createFixedPriceAgreementSigningPlan(deriveFixedPriceAgreement(input));
    const buyerContribution = await createFixedPriceAgreementSignatureContribution(plan, 'buyer', { party: buyer.claim, algorithm: 'ed25519', sign: buyer.signBytes });
    const material = { proposalVersion: '1', plan, buyerContribution }, proposal = { ...material, proposalHash: sha256Hex(canonicalize(material)) };
    Object.assign(job, { agreementHash: plan.agreementHash, amountOs: scope.price.amountOs });
    const transportIdentity = { jobId: job.jobId, planHash: plan.planHash, agreementHash: plan.agreementHash, buyer: buyer.claim, seller: world.signer.claim, proposalHash: proposal.proposalHash };
    const proposed = await send(PATHS.proposals, job, { proposal, buyerIdentityBundle: input.buyer.identityBundle, transportIdentity });
    if (proposed.body.disposition !== 'complete') throw refused('proposal', proposed);
    job.agreement = await finalizeFixedPriceAgreementContributions(plan, [buyerContribution, proposed.body.contribution], contributionVerifier);
    const record = agreementRecord(job.agreement, buyerBindingFor(started.binding), FIRST_AGREEMENT_BLOCK + agreements++);
    world.node.serveRecord(record);
    job.signedProjection = record.projection;
    return job;
  }
  const adopt = (job) => {
    world.node.serveRecord(agreementRecord(job.agreement, buyerBindingFor(started.binding), FIRST_AGREEMENT_BLOCK + agreements++));
    return Object.assign(jobOf(job.jobId), job);
  };
  const signCommit = (jobId) => wire.signRequest(PATHS.commitments, { jobId, signedProjection: jobOf(jobId).signedProjection }, { jobId, agreementHash: jobOf(jobId).agreementHash });
  const commit = async (jobId) => post(PATHS.commitments, await signCommit(jobId));
  // The commitment a payment request carries: the record and receipt the port reads back, and the CREATE that wrote them.
  async function commitmentEvidence(job) {
    const logicalAddress = finalityCommitmentAddress(job.jobId);
    const read = await walletSession.artifactAnchor.readRetained({ logicalAddress, artifactKind: 'FinalityCommitmentRecord' });
    if (read.status !== 'present') throw new Error(`TEST the commitment of ${job.jobId} does not read back: ${read.status}`);
    const created = world.node.broadcasts.find((tx) => tx.content?.data?.[1]?.metadata?.logicalAddress === logicalAddress);
    const anchorTxRef = { kind: 'demos', txHash: created.hash, blockNumber: Number(read.receipt.blockRef.height) };
    evidence.set(job.jobId, { commitment: Buffer.from(JSON.stringify({ record: read.artifact, nativeAddress: read.receipt.nativeAddress, anchorTxRef, anchorReceipt: read.receipt })),
      agreement: Buffer.from(JSON.stringify(job.agreement)), signedListing: Buffer.from(JSON.stringify(world.listing)) });
    return read.receipt.blockRef.timestamp;
  }
  async function pay(jobId, { txHash = null } = {}) {
    const job = jobOf(jobId), [payout] = job.agreement.terms.payoutBindings;
    const finalizedAt = await commitmentEvidence(job);
    job.txHash = txHash ?? world.transfers.include({ payee: payout.payeeAddress, amountOs: job.amountOs, includedAt: Math.max(T0, Math.ceil(finalizedAt / 1000) * 1000) });
    return send(PATHS.payments, job, { jobId, txHash: job.txHash, payerPayingKey: buyer.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE });
  }
  return { admit, adopt, agree, commit, signCommit, pay, newJobId, moveTo: ({ url }) => { host.url = url; } };
}

// The operator at the approval files: each new pending ask's summary is shown once to `world.manual.answer`, projected to the
// `approvalHash` and `request.content` fields the tests read, and its answer is published as that ask's decision, as the
// operator's command publishes one. Returns the function that stops watching.
function answerAsks(world) {
  const { pending, decisions } = approvalPaths(world.dataDirectory), answered = new Set();
  let scanning = Promise.resolve();
  const answerOne = async (name) => {
    const approvalId = approvalIdOfName(name);
    if (approvalId === null || answered.has(approvalId) || !existsSync(join(pending, name))) return;
    const summary = parseAskSummary(readFileSync(join(pending, name)));
    if (summary === null) return;
    answered.add(approvalId);
    const shown = { ...summary, request: { content: { artifactKind: summary.artifactKind, jobId: summary.jobId } } };
    world.manual.asked.push(shown);
    const decision = (await world.manual.answer(shown)) === true ? 'approve' : 'decline';
    await publishFileExclusive(join(decisions, `${approvalId}.json`), JSON.stringify(decisionRecord({ approvalId, approvalHash: summary.approvalHash, decision, decidedAt: Date.now() })));
    world.manual.decided?.();
  };
  const scan = () => { scanning = scanning.then(async () => { for (const name of readdirSync(pending)) await answerOne(name); }).catch(() => {}); };
  const watcher = watch(pending, scan);
  scan();
  return () => watcher.close();
}

/**
 * The purchase world. Resolves `{ dataDirectory, config, node, signer, listing, stage5, listingProgram, signatures, manual, transfers,
 * ledger(), start() }`:
 * - `config` is the seller.json written, `options.config(config)` changing it first; `node` the CLI fixture node, answering the
 *   enrollment proofs and the buyer's transfers; `signer` the seller key as a test signer; `listing` the adopted Listing and
 *   `stage5` its stored stage-5 record; `listingProgram.reads` counts the node's answers to the Listing program's read;
 * - `signatures` the nonce of each transaction a wallet built after the world signed (spyTransactionSignatures);
 * - `manual` the operator at the approval files while a started host runs: `asked` lists every pending ask shown, and
 *   `answer(shown)` (true by default; a test may replace it) gives the answer, a promise of one included, published as that
 *   ask's decision; `decided()`, when a test sets it, is called after each one. With `manual.watch = false` before `start()`,
 *   asks are left for the test to answer;
 * - `ledger()` resolves `{ rows, lines }`: the approval ledger's policy rows (parsePolicyLedger) and its raw lines, parsed;
 * - `onSigned(tx)` observes each signed transaction when supplied.
 * - `start({ beforeBuild, afterFactory, delegatedSessions })` starts a host over the data directory with the real factory at T0,
 *   the revocation stand-in applied (`beforeBuild` as standInFor takes it) and `afterFactory(result)` called and awaited on the
 *   factory's result before the host takes it. The host listens on a free port of its own choosing, not on seller.json's
 *   (listeningOnFreePort). `delegatedSessions`, when given, is the host's session option, so the host serves
 *   the session routes and refuses direct purchase requests.
 *   It resolves `{ host, walletSession, buyerAccess, approve, binding, buyer, close(), abortJob(jobId) }`:
 *   the host, the factory's port and buyer access, the approval cell the port was given, the finalized seller transport binding,
 *   the buyer driver, and the operator's abort of one job through the compensation entry the host gave its `beforeListen` hook.
 *   The host is closed after the test when `close()` was not called.
 * With `keepChain`, the node keeps its chain in `chainFile` (chain.json beside the data directory), so a later process sees what
 * this one sent. With `dataDirectory`, the world opens that directory as an earlier world left it, as a restart does: no
 * `init`, no seller.json or stage 5 is written (seller.json and stage 5 are read back), and the node reads the chain an earlier
 * process kept in its `chainFile`. The Listing and its CREATE are the same, since both are signed deterministically.
 * The Listing's CREATE records `listingBinding`: by default a binding that shares only the chain tuple with the started session,
 * or, as a seller that published over the same node connection, that session's exact transport binding.
 * `stewardTag` names the rail steward, so that hosts started in two processes pin the same rail; by default each world has its own.
 * With `listingSessionNonce`, the published Listing's identity carries that session nonce.
 * `claims` are the credentials the Listing shows beside the seller's own claim.
 * With `network` (test/kit-client/own-network-world.mjs) the seller runs on that private network without this world's stand-ins: it
 * publishes its Listing with its own command, reads that network's evidence, and the world makes no buyer driver of its own.
 * The test file registers installFactoryStandIns() before this module loads.
 */
export async function purchaseWorld(t, { config: change = (config) => config, onSigned, onInnerSign, deployment = null, dataDirectory: reopened = null, keepChain = reopened !== null, listingBinding = LISTING_BINDING, stewardTag, listingSessionNonce, network = null, claims = [] } = {}) {
  setPurchaseAdmission('testnet-tp1');
  t.after(() => setPurchaseAdmission('held'));
  const { dataDirectory, config } = reopened === null ? await (network?.initialize ?? newDataDirectory)(t, change) : { dataDirectory: reopened, config: JSON.parse(readFileSync(join(reopened, SELLER_CONFIG_FILE), 'utf8')) };
  if (deployment) config.rpcUrl = deployment.endpoint;
  const chainFile = join(dirname(dataDirectory), CHAIN_FILE);
  const { node } = startCliFixtureNode(t, keepChain ? { stateFile: chainFile } : {});
  const signer = await fixtureSigner();
  network?.install(node);
  const listing = network ? await network.publish({ dataDirectory, identity: fixtureIdentity, sellerClaim: signer.claim, fetchImpl: node.fetch }) : purchaseListing(config, signer, { claims, sessionNonce: listingSessionNonce });
  const listingProgram = network ? null : publishListing(node, listing, signer, listingBinding);
  const stage5 = reopened === null && !network ? await publishListingStage(dataDirectory, LISTING_ID, 5, await adoptedStageFields(node, listing))
    : (await readListingPublication(dataDirectory, LISTING_ID)).find((record) => record.stage === 5);
  answerEnrollmentProofs(node);
  const world = { dataDirectory, config, chainFile, node, signer, listing, stage5, listingProgram, transfers: transferReads(node), signatures: await spyTransactionSignatures(t.mock, onSigned, { onInnerSign }),
    manual: { asked: [], answer: () => true }, wall: { offsetMs: 0 } };
  world.ledger = () => {
    const text = readFileSync(join(dataDirectory, SELLER_APPROVAL_LEDGER_FILE), 'utf8');
    return { rows: parsePolicyLedger(text).rows, lines: text.split('\n').filter(Boolean).map((line) => JSON.parse(line)) };
  };
  // One rail steward for every start of this world: a restarted seller still finds the rail its open orders pinned.
  let steward = null;
  world.start = async ({ beforeBuild = null, afterFactory = () => {}, delegatedSessions } = {}) => {
    steward ??= railSteward(stewardTag);
    if (!network) standInFor(t, dataDirectory, { beforeBuild });
    // As runStart does, a null approval setting is resolved to the seller policy defaults before the factory.
    const parsed = parseSellerConfig(Buffer.from(JSON.stringify(config)));
    const build = createSellerCapabilityFactory({ ...parsed, sellerApproval: sellerApprovalFromConfig(parsed) }, { identity: fixtureIdentity, now: () => T0 + world.wall.offsetMs,
      ...(network?.evidence ?? { railAuthority: steward.railAuthority(), readDeploymentEvidence: deployment?.readDeploymentEvidence ?? shippedEvidenceReader({ endpoint: ENDPOINT, clock: { now: () => T0 } }) }),
      enrollmentSourceFactory: createSellerEnrollmentSource, fetchImpl: node.fetch });
    let result = null, requestAdmissionCompensation = null;
    const host = await onWindowDeployment(startSellerHost, { dataDirectory, buildCapabilities: async (lease) => {
      result = await build(lease);
      await afterFactory(result);
      // The fixture reader has no expiry. Use the same order period as the session host fixture.
      if (deployment) return listeningOnFreePort({ ...result, newOrdersUntil: T0 + 7 * 86_400_000 });
      return listeningOnFreePort(network ? network.capabilities(result, stage5, node) : result);
    }, beforeListen: async (entries) => { ({ requestAdmissionCompensation } = entries); },
    ...(delegatedSessions === undefined ? {} : { delegatedSessions }) });
    const stopAnswering = world.manual.watch === false ? () => {} : answerAsks(world);
    let closing = null;
    const close = () => (closing ??= (stopAnswering(), host.close()));
    t.after(close);
    const { args: [inputs] } = sessionBuilds.findLast((call) => call.args[0].walletSession === result.walletSession);
    const { args: [walletOptions] } = walletSessionCalls().find((call) => call.result === result.walletSession);
    const started = { host, walletSession: result.walletSession, buyerAccess: result.buyerAccess, approve: walletOptions.approve, binding: inputs.session.transport.transportBinding, close,
      abortJob: (jobId) => requestAdmissionCompensation(jobId, { trigger: 'operator-abort' }) };
    if (!network) started.buyer = await buyerDriver(world, started);
    return started;
  };
  return world;
}
