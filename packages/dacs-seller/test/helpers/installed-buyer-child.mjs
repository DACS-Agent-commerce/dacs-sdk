// Unshipped test child: the buyer of one job from an installed seller, as a program of its own buys it. startInstalledBuyer
// (installed-cli-world.mjs) runs it under a cliFixtureLoader environment with an IPC channel. It imports the installed packages
// only, by absolute URL under DACS_SELLER_APP, derives the buyer's key from the test seed `open` is given, and returns no key
// bytes. Each message `{ id, operation, input }` is
// answered `{ id, result }`, or `{ id, refusal: { code, message } }` with the thrown error's code. It reaches the fixture node
// over HTTPS and the seller's listener over loopback HTTP with the Listing's public Host.
//
// The buyer's authority reader is the client's createAuthorityReader: it relates the seller to a job only through the buyer's
// own purchase row for that job, and takes each participant's enrollment from the node's signed answers. Its commitment
// receipt reader is this file's own, since the SDK has no buyer-side one: it authenticates only the commitment of a job this
// buyer opened, through the node's finality readback, and answers `indeterminate` for any other anchor.
import { request } from 'node:http';
import { connect } from 'node:net';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const installed = (path) => import(pathToFileURL(join(process.env.DACS_SELLER_APP, 'node_modules', '@kynesyslabs', path)).href);
const [core, wire, { createAuthorityReader }, { createNodeObserver, createNodeTransportOwner, demosNetworkBindingId }, { DEMOS_NETWORK_BINDING_VERSION },
  { DEVNET_AGREEMENT_SOURCE }, { SELLER_TRANSPORT_AUTHORITY }, { createNodeAuthorityReader },
  { openVerifiedEnrollmentReader }, { createDemosSr2Adapter, createInMemoryDemosSr2Journal, refuseSimulatedReply }, { logicalListingAddress, purchaseSupport },
  { contributionVerifier, listingPin }, { AGREEMENT_CONTEXT_SOURCE }, { NATIVE_PAYMENT_EVIDENCE }, { buildStorageProgramCreatePayload, deriveStorageAddress }] = await Promise.all([
  installed('dacs/dist/index.js'), installed('dacs/dist/wire/index.js'), installed('dacs-client/src/index.mjs'), installed('dacs-client/src/wallet/node-wallet-session.mjs'),
  installed('dacs-client/src/dacs/network-binding.mjs'), installed('dacs-client/src/wallet/devnet-native-transport.mjs'),
  installed('dacs-seller/src/devnet-demo/connection-authority.mjs'), installed('dacs-seller/src/devnet-demo/seller-wallet-session.mjs'),
  installed('dacs-seller/src/devnet-demo/seller-enrollment-reader.mjs'), installed('dacs-seller/src/dacs/demos-sr2-adapter.mjs'), installed('dacs-seller/src/dacs/listing.mjs'),
  installed('dacs-seller/src/dacs/purchase-protocol.mjs'), installed('dacs-seller/src/dacs/agreement-context-consumer.mjs'),
  installed('dacs-seller/src/dacs/native-payment-evidence-consumer.mjs'), installed('dacs-seller/src/dacs/wallet-transactions.mjs')]);

const RECORD = wire.TP1_APPROVED_IDENTITY_RECORD, PATHS = wire.DACS_SELLER_HTTP_PATHS;
const DEM_RAIL = Object.freeze({ railId: 'demos-native:DEM', railVersion: 1 });
// The buyer's two transactions, in order: its Agreement CREATE, then its payment.
const AGREEMENT_NONCE = 1, TRANSFER_NONCE = 2;
const REQUEST_LIFETIME_MS = 30_000;
// A seller answer waits at most this long (a commitment waits for the operator's approval) and is at most this large.
const REPLY_TIMEOUT_MS = 120_000;
const MAX_REPLY_BYTES = 1024 * 1024;
// The chain identity of the third signing mutant's receipt reader: not the approved chain.
const OTHER_CHAIN = core.sha256Hex('TEST another chain');

class BuyerRefusal extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// The wallet of a 32-byte hex `seed`: `{ claim, address, sign(bytes) }`.
function walletOf(seed) {
  const bytes = Buffer.from(seed, 'hex'), privateKey = core.privateKeyFromSeed(bytes), hex = Buffer.from(core.rawPublicKey(core.publicKeyFromSeed(bytes))).toString('hex');
  return { claim: `did:demos:agent:${hex}`, address: `0x${hex}`, sign: (message) => Buffer.from(core.ed25519Sign(message, privateKey)) };
}

// `transaction` hashed over its content and signed by `wallet`, as a Demos wallet signs it.
function signedBy(wallet, transaction) {
  transaction.hash = core.sha256Hex(JSON.stringify(transaction.content));
  transaction.signature = { type: 'ed25519', data: `0x${wallet.sign(Buffer.from(transaction.hash)).toString('hex')}` };
  return transaction;
}

let buyer = null;

// The buyer's clock: the real time plus the offset advanceClock moved it by, so it can keep time with a seller whose clock a test
// moved forward.
const now = () => Date.now() + (buyer?.clockOffsetMs ?? 0);

// One request to the seller's listener with the public Host: `{ status, bytes, header }`, the body at most MAX_REPLY_BYTES. Its
// socket is opened by host and port alone, the destination form the loader's network trap admits.
const toSeller = (method, path, { text, header } = {}) => new Promise((resolve, reject) => {
  const headers = { host: buyer.publicHost, ...(text === undefined ? {} : { 'content-type': 'application/json', [wire.DACS_SELLER_HTTP_HEADER]: header }) };
  const { hostname, port } = new URL(buyer.listenerUrl);
  const sent = request(new URL(path, buyer.listenerUrl), { method, headers, signal: AbortSignal.timeout(REPLY_TIMEOUT_MS),
    createConnection: () => connect({ host: hostname, port: Number(port) }) }, (reply) => {
    const chunks = [];
    let size = 0;
    reply.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_REPLY_BYTES) reply.destroy(new BuyerRefusal('TEST-buyer:reply-too-large', path));
      else chunks.push(chunk);
    });
    reply.on('error', reject);
    reply.on('end', () => resolve({ status: reply.statusCode, bytes: Buffer.concat(chunks), header: reply.headers[wire.DACS_SELLER_HTTP_HEADER.toLowerCase()] ?? null }));
  });
  sent.on('error', reject);
  sent.end(text);
});

// The buyer's authority reader over its node connection, the seller as the one registered Listing and the verified enrollment
// reader as its source of each participant's enrollment, for a buyer whose purchase rows are `findByJobId`.
const authorityReaderFor = (findByJobId) => createAuthorityReader({ authority: createNodeAuthorityReader({ owner: buyer.owner, claim: () => buyer.wallet.claim }).authority,
  identityRecord: RECORD, claim: () => buyer.wallet.claim, listings: { isRegistered: (claim) => claim === buyer.sellerClaim }, purchases: { findByJobId },
  participantImplementations: { entriesFor: (claim) => buyer.enrollment.entriesFor(claim) } });

// The binding and endpoint proof of a buyer whose purchase rows are `findByJobId` and whose commitment receipt reader is
// `readCommitmentReceipt` (none when null), over the discovery bytes the seller served.
async function buyerSession({ findByJobId, readCommitmentReceipt }) {
  const { owner, sellerClaim, verifiedListing, discovery, readListingEligibility } = buyer;
  const readAuthority = authorityReaderFor(findByJobId);
  const binding = await wire.bindTp1Profile({ record: RECORD, local: owner.currentLocal(), readAuthority });
  const endpointProof = await wire.verifyEndpointProof(discovery, { listing: verifiedListing, binding, local: owner.currentLocal(), now: now(), readListingEligibility,
    ...(readCommitmentReceipt === null ? {} : { readCommitmentReceipt }) });
  return { binding, endpointProof };
}

// This buyer's purchase row for `jobId`, as the client saves one: the job, the buyer's wallet and the held Listing. Null for a
// job this buyer did not open.
const ownPurchase = (jobId) => (buyer.jobs.has(jobId) ? { terms: { protocol: { jobId }, buyer: { wallet: buyer.wallet.address } },
  state: { protocol: { listing: structuredClone(buyer.signedListing) } } } : null);

// The buyer's commitment receipt reader on `chainIdentity`: `valid` only for the commitment of a job this buyer opened whose
// receipt the node's finality readback authenticates for the seller.
const receiptReaderOn = (chainIdentity) => Object.defineProperty(async ({ record, anchorReceipt }) => {
  if (!buyer.jobs.has(record.jobId) || anchorReceipt.logicalAddress !== core.finalityCommitmentAddress(record.jobId)) return 'indeterminate';
  return buyer.chain.verifyReceipt({ receipt: anchorReceipt, logicalAddress: anchorReceipt.logicalAddress, artifact: record, expectedWriter: buyer.sellerClaim,
    artifactKind: 'FinalityCommitmentRecord' });
}, 'chainIdentity', { value: chainIdentity });

// Signs `body` for `path` on `job` under `session` (the buyer's own by default), with `evidence` for a continuing route.
function signRequest(path, job, body, { session = buyer.session, evidence = {} } = {}) {
  return wire.signWireRequest({ signer: { claim: buyer.wallet.claim, sign: buyer.wallet.sign }, binding: session.binding, local: buyer.owner.currentLocal(),
    endpointProof: session.endpointProof, publicEndpoint: buyer.verifiedListing.publicEndpoint, path, jobId: job.jobId, text: JSON.stringify(body), seller: buyer.sellerClaim,
    job: { listingPin: buyer.verifiedListing.listingPin, agreementHash: job.agreementHash, profile: session.binding.profile }, ...evidence, delegation: null, now: now(),
    lifetimeMs: REQUEST_LIFETIME_MS });
}

// Posts `text` under the signed request `{ payload, header }`, then verifies the seller's signed answer over its exact bytes at the
// buyer's time: `{ status, body, expiresAt }`, with the expiry the seller signed into its answer.
async function deliver(path, { payload, header }, text) {
  const reply = await toSeller('POST', path, { text, header });
  await wire.verifyWireResponse(payload, { header: reply.header, status: reply.status, body: reply.bytes, now: now(), binding: buyer.session.binding, local: buyer.owner.currentLocal() });
  const answered = JSON.parse(Buffer.from(reply.header, 'base64url').toString('utf8')).payload;
  return { status: reply.status, body: JSON.parse(reply.bytes.toString('utf8')), expiresAt: answered.expiresAt };
}

// Signs and posts `body` (deliver).
const post = async (path, job, body, options) => deliver(path, await signRequest(path, job, body, options), JSON.stringify(body));

const refused = (step, answer) => new BuyerRefusal(`TEST-buyer:${step}`, `${answer.status} ${JSON.stringify(answer.body)}`);

/**
 * Opens the buyer: its wallet from `buyerSeed`, a node connection to `rpcUrl`, the verified enrollment reader pinned to
 * `attestationKey`, the held Listing read back from the node for `sellerClaim`, and the seller's discovery document served at
 * `listenerUrl` for `publicOrigin`. A copy of that document with its signature changed is refused before the buyer posts
 * anything. Resolves `{ claim, address, discoveredSeller, tamperedRefusal, sellerEntries, discoveryParticipants }`: the entries the
 * node signed for the seller and the claims the discovery authority selected, both read before the endpoint proof is verified.
 */
async function open({ rpcUrl, listenerUrl, publicOrigin, sellerClaim, listing, buyerSeed, attestationKey }) {
  const wallet = walletOf(buyerSeed), pin = listingPin(listing);
  const owner = createNodeTransportOwner({ endpoint: rpcUrl, transportAuthority: SELLER_TRANSPORT_AUTHORITY, fetchImpl: globalThis.fetch });
  const readOwner = createNodeTransportOwner({ endpoint: rpcUrl, transportAuthority: 'TEST-buyer-chain-reader', fetchImpl: async (url, options) => {
    const response = await globalThis.fetch(url, options);
    await refuseSimulatedReply(response);
    return response;
  } });
  const observer = createNodeObserver({ owner: readOwner, reviewedNodeReplies: true });
  const chain = createDemosSr2Adapter({ rpcUrl, journal: createInMemoryDemosSr2Journal(), fetchImpl: readOwner.fetchImpl, identityRecord: RECORD,
    observeIdentity: async ({ signal }) => (await observer.observe({ signal })).chainIdentity });
  const enrollment = openVerifiedEnrollmentReader({ endpoint: rpcUrl, transportAuthority: SELLER_TRANSPORT_AUTHORITY, fetchImpl: owner.fetchImpl, claim: sellerClaim,
    listingPin: pin, trustedNode: { chainIdentity: RECORD.chainIdentity, publicKey: attestationKey }, clock: { now } });
  buyer = { wallet, owner, readOwner, chain, enrollment, sellerClaim, rpcUrl, listenerUrl, publicHost: new URL(publicOrigin).host, jobs: new Map(), clockOffsetMs: 0 };
  // The Listing's eligibility comes from the signed Listing the node holds, authenticated by its finality readback.
  const held = await chain.read(logicalListingAddress(listing), { expectedWriter: sellerClaim, expectedArtifactKind: 'Listing' });
  if (held.status !== 'present' || core.canonicalize(held.artifact) !== core.canonicalize(listing)) throw new BuyerRefusal('TEST-buyer:listing-readback', held.status);
  const signedListing = held.artifact, verifiedListing = { seller: sellerClaim, publicEndpoint: signedListing.seller.publicEndpoint, listingPin: pin };
  const readListingEligibility = () => ({ ...verifiedListing, pricingKind: signedListing.pricing.kind, negotiation: 'negotiate-fixed-price', commitPhase: wire.TP1_COMMIT_PHASE,
    rail: 'pay-dem', delivery: wire.TP1_CAPABILITIES.delivery, service: { kind: 'fixed-text' }, output: wire.TP1_CAPABILITIES.output, buyerRequestInput: false,
    notBefore: signedListing.validity.notBefore, expiresAt: signedListing.validity.notAfter });
  const served = await servedDiscovery();
  Object.assign(buyer, { signedListing, verifiedListing, readListingEligibility, support: purchaseSupport(signedListing) });
  // Before the endpoint proof is verified: the entries the node signed for the seller, and the discovery authority's participants.
  const sellerEntries = await enrollment.entriesFor(sellerClaim);
  const discoveryAuthority = await authorityReaderFor(ownPurchase)({ local: owner.currentLocal(), sessionId: wire.DACS_SELLER_DISCOVERY_FORMAT, participants: [sellerClaim] });
  const tampered = JSON.parse(served.toString('utf8'));
  tampered.signature = `${tampered.signature.startsWith('A') ? 'B' : 'A'}${tampered.signature.slice(1)}`;
  buyer.discovery = Buffer.from(core.canonicalize(tampered));
  const tamperedRefusal = await ownSession().then(() => null, (error) => error.code ?? error.message);
  buyer.discovery = served;
  buyer.session = await ownSession();
  return { claim: wallet.claim, address: wallet.address, discoveredSeller: buyer.session.endpointProof.payload.seller, tamperedRefusal, sellerEntries,
    discoveryParticipants: discoveryAuthority.participants.map(({ claim }) => claim) };
}

/** The entries the node signed for `claim`, read through the verified enrollment reader. */
const entriesFor = ({ claim }) => buyer.enrollment.entriesFor(claim);

// The discovery document the seller's listener serves now, as its exact bytes.
async function servedDiscovery() {
  const served = await toSeller('GET', wire.DACS_SELLER_DISCOVERY_PATH);
  if (served.status !== 200) throw new BuyerRefusal('TEST-buyer:discovery', String(served.status));
  return served.bytes;
}

// The buyer's own session (buyerSession with its purchase rows and its receipt reader on the approved chain).
const ownSession = () => buyerSession({ findByJobId: ownPurchase, readCommitmentReceipt: receiptReaderOn(RECORD.chainIdentity) });

/**
 * Moves the buyer's clock forward by `ms` (a positive whole number), then verifies the discovery document the seller serves now
 * at that time; the endpoint proof every later request is signed under is this one. Resolves `{ offsetMs, discoveredSeller }`.
 */
async function advanceClock({ ms }) {
  if (!Number.isSafeInteger(ms) || ms <= 0) throw new BuyerRefusal('TEST-buyer:clock', String(ms));
  buyer.clockOffsetMs += ms;
  buyer.discovery = await servedDiscovery();
  buyer.session = await ownSession();
  return { offsetMs: buyer.clockOffsetMs, discoveredSeller: buyer.session.endpointProof.payload.seller };
}

// The buyer's presentation for the seller's challenge `nonce`, signed over its identity hash.
function presentation(nonce, at) {
  const { claim } = buyer.wallet, bundle = { bundleVersion: '1', presentedBy: claim, presentedAt: at, sessionNonce: nonce, claims: [{ ref: claim }] };
  const signature = buyer.wallet.sign(Buffer.from(`dacs-bundle-presentation:v1:${core.identityBundleHash(bundle)}`)).toString('base64url');
  return { ...bundle, presentation: { kind: 'per-claim', signatures: [{ ref: claim, signature }] } };
}

// The transport binding a client's Agreement CREATE declares for its own node connection: the approved chain's tuple with the
// buyer's endpoint and transport authority, and their binding id.
function agreementTransportBinding(endpoint) {
  const pinned = { network: RECORD.network, chainIdentity: RECORD.chainIdentity, pinVersion: RECORD.pinVersion, endpoint, transportAuthority: SELLER_TRANSPORT_AUTHORITY };
  return { source: DEVNET_AGREEMENT_SOURCE, bindingVersion: DEMOS_NETWORK_BINDING_VERSION, bindingId: demosNetworkBindingId(pinned), ...pinned };
}

// The buyer's signed storage CREATE of `agreement` at its Agreement address on the approved chain, declaring its own binding.
function agreementCreate(agreement) {
  const { address } = buyer.wallet, logicalAddress = core.fixedPriceAgreementLogicalAddress(agreement.jobId), programName = core.logicalToStorageProgramName(logicalAddress);
  const transaction = buildStorageProgramCreatePayload({ from: address, storageAddress: deriveStorageAddress(address, programName, AGREEMENT_NONCE), programName, logicalAddress,
    signedListing: agreement, nonce: AGREEMENT_NONCE, timestamp: now() });
  Object.assign(transaction.content, { from_ed25519_address: address, network: RECORD.network, chainIdentity: RECORD.chainIdentity });
  transaction.content.data[1].metadata = { logicalAddress, artifactKind: 'Agreement', contentHash: core.contentHash(agreement), envelopeHash: core.sha256Hex(core.canonicalize(agreement)),
    networkBinding: agreementTransportBinding(buyer.rpcUrl) };
  return signedBy(buyer.wallet, transaction);
}

/**
 * Opens `jobId` (the buyer's purchase row for it exists from here on), asks the seller's challenge and presents it on the context
 * route, proposes the Agreement the context gives with the buyer's contribution, finalizes it with the seller's, and signs its
 * storage CREATE. Resolves `{ agreement, agreementHash, signedTransaction }`.
 */
async function agree({ jobId }) {
  const job = { jobId };
  buyer.jobs.set(jobId, job);
  const { support, wallet, sellerClaim, verifiedListing } = buyer;
  const scope = { source: AGREEMENT_CONTEXT_SOURCE, wallet: wallet.address, jobId, buyer: wallet.claim, seller: sellerClaim, listingPin: verifiedListing.listingPin, rail: { ...DEM_RAIL },
    payee: support.payee, price: support.price, generatedAt: now() };
  const contextPost = (path, body) => post(path, { jobId, agreementHash: core.sha256Hex(core.canonicalize(body.scope)) }, body);
  const issued = await contextPost(PATHS.contextChallenge, { scope });
  if (issued.status !== 200) throw refused('challenge', issued);
  const bundle = presentation(issued.body.sessionNonce, now());
  const context = await contextPost(PATHS.context, { scope: { ...scope, buyerBundleHash: core.identityBundleHash(bundle) }, buyerIdentityBundle: bundle });
  if (context.status !== 200) throw refused('context', context);
  const { input, scope: agreedScope } = context.body.value;
  const plan = core.createFixedPriceAgreementSigningPlan(core.deriveFixedPriceAgreement(input));
  const buyerContribution = await core.createFixedPriceAgreementSignatureContribution(plan, 'buyer', { party: wallet.claim, algorithm: 'ed25519', sign: wallet.sign });
  const material = { proposalVersion: '1', plan, buyerContribution }, proposal = { ...material, proposalHash: core.sha256Hex(core.canonicalize(material)) };
  Object.assign(job, { agreementHash: plan.agreementHash, amountOs: agreedScope.price.amountOs });
  const transportIdentity = { jobId, planHash: plan.planHash, agreementHash: plan.agreementHash, buyer: wallet.claim, seller: sellerClaim, proposalHash: proposal.proposalHash };
  const proposed = await post(PATHS.proposals, job, { proposal, buyerIdentityBundle: input.buyer.identityBundle, transportIdentity });
  if (proposed.status !== 200 || proposed.body.disposition !== 'complete') throw refused('proposal', proposed);
  job.agreement = await core.finalizeFixedPriceAgreementContributions(plan, [buyerContribution, proposed.body.contribution], contributionVerifier);
  job.signedProjection = agreementCreate(job.agreement);
  return { agreement: job.agreement, agreementHash: job.agreementHash, signedTransaction: job.signedProjection };
}

/** Posts the commitment request for `jobId` with its signed Agreement CREATE. Resolves the seller's `{ status, body }`. */
const commit = ({ jobId }) => {
  const job = buyer.jobs.get(jobId);
  return post(PATHS.commitments, job, { jobId, signedProjection: job.signedProjection });
};

/**
 * The commitment of `jobId` the node holds for the seller, read back by name through its finality readback, as a payment request
 * carries it: `{ record, nativeAddress, anchorTxRef, anchorReceipt }`.
 */
async function readCommitment({ jobId }) {
  const read = await buyer.chain.read(core.finalityCommitmentAddress(jobId), { expectedWriter: buyer.sellerClaim, expectedArtifactKind: 'FinalityCommitmentRecord' });
  if (read.status !== 'present') throw new BuyerRefusal('TEST-buyer:commitment-readback', read.status);
  return { record: read.artifact, nativeAddress: read.receipt.nativeAddress, anchorTxRef: { kind: 'demos', txHash: read.receipt.transactionRef.value,
    blockNumber: read.demosEvidence.blockNumber }, anchorReceipt: read.receipt };
}

/** The buyer's signed native DEM send of the job's agreed price to its agreed payee: the transaction. */
function transfer({ jobId }) {
  const job = buyer.jobs.get(jobId), { address } = buyer.wallet, [{ payeeAddress }] = job.agreement.terms.payoutBindings;
  job.transfer = signedBy(buyer.wallet, { content: { type: 'native', from: address, from_ed25519_address: address, to: payeeAddress, amount: job.amountOs,
    data: ['native', { nativeOperation: 'send', args: [payeeAddress, job.amountOs] }], nonce: TRANSFER_NONCE, timestamp: now(),
    transaction_fee: { network_fee: 1, rpc_fee: 0, additional_fee: 0, rpc_address: null }, network: RECORD.network, chainIdentity: RECORD.chainIdentity },
  signature: null, hash: '', status: '', blockNumber: null });
  return job.transfer;
}

// The payment request of `job` and the continuation evidence it is signed with: the commitment, the Agreement and the Listing.
const paymentRequest = (job, commitment) => ({
  body: { jobId: job.jobId, txHash: job.transfer.hash, payerPayingKey: buyer.wallet.claim, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE },
  evidence: { commitment: Buffer.from(JSON.stringify(commitment)), agreement: Buffer.from(JSON.stringify(job.agreement)), signedListing: Buffer.from(JSON.stringify(buyer.signedListing)) },
});

/**
 * Signs the payment request of `jobId` over `commitment` without sending it: once as the buyer, then under three buyers that
 * differ in one input each (no purchase row for any job, no commitment receipt reader, a receipt reader of another chain).
 * Resolves `{ signed, refusals: { noPurchaseRow, noReceiptReader, otherChainReader } }`: whether the buyer's own request was
 * signed, and each mutant's refusal code (null when it signed).
 */
async function signingMutants({ jobId, commitment }) {
  const job = buyer.jobs.get(jobId), { body, evidence } = paymentRequest(job, commitment);
  const sign = async (session) => signRequest(PATHS.payments, job, body, { session, evidence }).then(() => null, (error) => error.code ?? error.message);
  const signed = (await sign(buyer.session)) === null;
  const mutants = { noPurchaseRow: { findByJobId: () => null, readCommitmentReceipt: receiptReaderOn(RECORD.chainIdentity) },
    noReceiptReader: { findByJobId: ownPurchase, readCommitmentReceipt: null }, otherChainReader: { findByJobId: ownPurchase, readCommitmentReceipt: receiptReaderOn(OTHER_CHAIN) } };
  const refusals = {};
  for (const [name, inputs] of Object.entries(mutants)) refusals[name] = await sign(await buyerSession(inputs));
  return { signed, refusals };
}

/**
 * Signs the payment request of `jobId` over `commitment` with a new nonce, keeps it as the job's last for replayPayment, and posts
 * it. Resolves the seller's `{ status, body, expiresAt }`.
 */
async function pay({ jobId, commitment }) {
  const job = buyer.jobs.get(jobId), { body, evidence } = paymentRequest(job, commitment);
  job.payment = { signed: await signRequest(PATHS.payments, job, body, { evidence }), text: JSON.stringify(body) };
  return deliver(PATHS.payments, job.payment.signed, job.payment.text);
}

/** Posts the last payment request pay signed for `jobId` again: the same body under the same header. Resolves `{ status, body, expiresAt }`. */
function replayPayment({ jobId }) {
  const { payment } = buyer.jobs.get(jobId);
  return deliver(PATHS.payments, payment.signed, payment.text);
}

/** Closes the buyer's connections; the child then leaves its IPC channel and exits. */
async function close() {
  buyer?.enrollment.close();
  await Promise.all([buyer?.owner.close(), buyer?.readOwner.close()]);
  return { closed: true };
}

const OPERATIONS = Object.freeze({ open, entriesFor, agree, commit, readCommitment, transfer, signingMutants, pay, replayPayment, advanceClock, close });

process.on('message', async ({ id, operation, input }) => {
  try {
    if (!Object.hasOwn(OPERATIONS, operation)) throw new BuyerRefusal('TEST-buyer:operation', operation);
    process.send({ id, result: await OPERATIONS[operation](input) });
  } catch (error) {
    process.send({ id, refusal: { code: typeof error?.code === 'string' ? error.code : null, message: String(error?.message ?? error) } });
  }
  if (operation === 'close') process.disconnect();
});
