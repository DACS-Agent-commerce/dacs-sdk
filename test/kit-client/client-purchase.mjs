// The client's public purchase entries (createProtocolPurchases, createPurchaseService) composed over a kit host, in two worlds.
// The stand-in world (`purchaseWorld`) keeps stand-ins for what the client takes as inputs: Listing verifier, chain reads, native
// source, the seller transport's resolvers, the payment evidence source and the operator context resolver; its resolver posts the
// context request under the older seller-transport request signer (`clientAuthFor`), so it stops at the plan step. The completed
// world (`openCompletedBuyerWorld`) composes the buyer's own Node wallet over the shared fixture node and reaches the context route
// through the product route caller, so a purchase runs to a verified Deliverable.
import { closeSync, existsSync, fsyncSync, ftruncateSync, mkdtempSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs';
import { createPrivateKey, sign as signWithKey } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { entropyToMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { canonicalize, contentHash, finalityCommitmentAddress, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_HEADER, DACS_SELLER_HTTP_PATHS, TESTNET_PROFILE_TP1, TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { OFFLINE_AGREEMENT_MODE } from '../../packages/dacs-client/src/dacs/protocol-purchases.mjs';
import { createCoordinateStore, createDemDeliveryContextRouteCaller, createLocalPurchaseAccount, createNativeDemDeliveryCapability, createNativePaymentEvidenceConsumer,
  createProtocolPurchases, createPurchaseChallenges, createPurchaseOperations, createPurchaseService, createSourceDemoSellerTransport,
  createSqlitePurchaseStore, PAID_WRITE_FEE_CEILING_OS } from '../../packages/dacs-client/src/index.mjs';
import { admitTp1Authority, composeNodeWalletSession, createNodeTransportOwner, tp1AuthorityLabel } from '../../packages/dacs-client/src/wallet/node-wallet-session.mjs';
import { isTp1AuthorityLabel } from '../../packages/dacs-client/src/dacs/tp1-authority-label.mjs';
import { openDurableWalletJournal } from '../../packages/dacs-client/src/wallet/durable-journal.mjs';
import { walletLane } from '../../packages/dacs-client/src/wallet/wallet-lane.mjs';
import { createPurchaseWalletBridge } from '../../packages/dacs-client/src/purchase/wallet-bridge.mjs';
import { signedCreateBytes, signedCreateFor } from '../../packages/dacs-client/src/dacs/buyer-chain-readback.mjs';
import { createDemosSr2Adapter, createInMemoryDemosSr2Journal } from '../../packages/dacs-client/src/dacs/demos-sr2-adapter.mjs';
import { purchaseSupport } from '../../packages/dacs-client/src/dacs/listing.mjs';
import { addressForClaim } from '../../packages/dacs-client/src/dacs/read-only-address.mjs';
import { claimForAddress } from '../../packages/dacs-client/src/signatures.mjs';
import { deriveWalletIdentity } from '../../packages/dacs-seller/src/cli/node-identity.mjs';
import { enrolled } from '../../packages/dacs-seller/test/helpers/kit-wallet-session.mjs';
import { APPROVED_TP1_SELLER_LABEL, WORLD_RECEIPT_FEE_CEILINGS, sharedPurchaseNode } from './shared-purchase-node.mjs';
import { createDevnetNativeCommitmentCapability } from '../../packages/dacs-client/src/devnet-demo/commitment-consumer.mjs';
import { createDevnetSettlementTransport, DEVNET_SETTLEMENT_POLICY } from '../../packages/dacs-client/src/wallet/devnet-native-transport.mjs';
import { openDatabase } from '../../packages/dacs-client/test/helpers/purchase-integrity-database.mjs';
import { createOperationStore } from '../../packages/dacs-client/test/helpers/purchase-integrity-operations.mjs';
import { IDENTITY, passiveNativeWorld } from '../../packages/dacs-client/test/helpers/passive-native-world.mjs';
import { readOnlyBoundary } from '../../packages/dacs-client/test/helpers/read-only-boundary.mjs';
import { requestBoundary } from '../../packages/dacs-client/test/helpers/request-boundary.mjs';
import { kitEndpointProof } from '../../packages/dacs-client/test/helpers/kit-endpoint-proof.mjs';
import { withSeller } from '../../packages/dacs-client/test/helpers/seller-stand-in.mjs';
import { bindFixture, createAuthorityFixture } from '../../packages/dacs-client/test/fixtures/tp1-authority-reader.mjs';
import { createEphemeralWallet } from '../../packages/dacs-client/test/fixtures/wallet.mjs';
import { NOW, buyer, seller, RECEIPT_FEE_CEILINGS } from '../../packages/dacs-seller/test/helpers/protocol-fixture.mjs';
import { signedBuyerClient } from '../../packages/dacs-seller/test/helpers/signed-buyer-driver.mjs';
import { clientAuthFor } from './kit-host.mjs';
import { FIXTURE_ENDPOINT } from '../../packages/dacs-seller/test/helpers/wire-buyer.mjs';
import { fetchAsHost } from '../../packages/dacs-seller/test/helpers/listener-host.mjs';

// The client runs on the kit fixture's clock, since the kit's Listing validity is fixed around the kit's NOW. The client's portal
// capability also compares each purchase link's expiry with the real clock, so a test that drives this world pins Date.now to NOW.
export { NOW };
const ACCOUNT_ID = 'TEST-buyer';
const COMMITMENT_AUTHORITY = 'TEST-RUN-kitclient0';
const CONTEXT_AUTHORITY = 'test:kit-client-operator';
const HANDOFF_SECRET = 'TEST-'.repeat(8);
const IDEMPOTENCY_KEY = 'TEST-idempotency';
// The buyer's mandate cap: the native composition needs one, and this purchase stops before any payment gate.
const MANDATE_CAP_OS = '100000000000';

/** The purchase world: the public service, the stores it writes and a count of everything it sends or does. */
export async function purchaseWorld(t, { host, listing }) {
  // The fixture authority's answer, with every participant it was asked about (the buyer and seller of the session
  // delegation) on the bound profile.
  const authority = createAuthorityFixture();
  const { binding, currentLocal } = await bindFixture({ readAuthority: async (scope) => ({ ...await authority.read(scope),
    participants: scope.participants.map((claim) => ({ claim, profile: binding.profile, modules: TESTNET_PROFILE_TP1.tuple })) }) });
  const admission = { binding, currentLocal };
  const db = openDatabase(':memory:'), store = createSqlitePurchaseStore();
  t.after(() => db.close());
  const now = () => NOW;
  const ops = createOperationStore({ db, handoffSecret: HANDOFF_SECRET, now });
  const coordinates = createCoordinateStore({ db, now });
  db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run(ACCOUNT_ID, 'TEST', ACCOUNT_ID, new Date(NOW).toISOString());
  const native = passiveNativeWorld();
  const commitment = createDevnetNativeCommitmentCapability({ authority: COMMITMENT_AUTHORITY,
    anchor: { authority: COMMITMENT_AUTHORITY, readRetained() { throw new Error('TEST not used'); }, verifyReceipt() { throw new Error('TEST not used'); } } });
  const chain = { network: 'testnet', pinnedIdentity: IDENTITY, networkIdentity: async () => ({ identity: IDENTITY, mode: 'public-chain-read' }),
    getAddressBalance: async () => 10n ** 20n, getTransactionFees: async () => 1n, getAddressNonce: async () => 0, broadcasts: 0,
    observePassiveTransfer: async () => ({ status: 'not-found' }), broadcastTransaction: async () => { chain.broadcasts++; } };
  const verifier = { verify: async () => ({ transactable: true, payee: seller.address, price: { amount: '2.5', currency: 'DEM', amountOs: '2500000000' }, contentHash: contentHash(listing),
    anchor: { kind: 'storage-program', locator: 'TEST-locator' }, listing, checks: [], evidence: {} }) };
  // Every request this client sends to the host, by path; the host's raw answers to the challenge and context requests.
  const sellerRequests = [], challengeAnswers = [], contextAnswers = [];
  const rawAnswer = async (response) => ({ status: response.status, signed: response.headers.has(DACS_SELLER_HTTP_HEADER), text: await response.clone().text() });
  const sellerClient = signedBuyerClient({ url: host.url, authentication: clientAuthFor(host),
    fetchImpl: async (url, init) => {
      sellerRequests.push(new URL(url).pathname);
      const response = await fetchAsHost()(url, init);
      if (new URL(url).pathname === DACS_SELLER_HTTP_PATHS.context) contextAnswers.push(await rawAnswer(response));
      return response;
    } });
  // What the seller client reported for each failed context exchange: its error class and transport cause label.
  const contextFailures = [];
  const agreementContext = { authority: CONTEXT_AUTHORITY, resolve: async (request) => {
    try { return await sellerClient.agreementContext({ jobId: request.scope.jobId, ...request }); }
    catch (error) { contextFailures.push({ failureClass: error.constructor.name, layer: sellerClient.failureCause }); throw error; }
  } };
  // Prepare admits only terms that declare a seller transport, which needs native payment and its evidence. The purchase
  // stops before any payment evidence read, so the evidence source never runs.
  const unused = (what) => () => { throw new Error(`TEST ${what} not in scope`); };
  const session = createEphemeralWallet();
  const proof = await kitEndpointProof({ binding, local: currentLocal(), listingPin: host.listingPin, now: NOW });
  const sellerTransport = createSourceDemoSellerTransport({ authority: COMMITMENT_AUTHORITY, sessionSignerFor: () => ({ claim: session.claim, sign: (bytes) => session.signBytes(bytes) }),
    sessionPolicyFor: () => ({ expiresAt: NOW + 1_800_000 }), endpointProofFor: () => proof, effectBoundary: requestBoundary(t, { binding, currentLocal }).boundary });
  // The service's own seller requests, answered by the host.
  const reachHost = async (url, init) => {
    const path = new URL(url).pathname;
    sellerRequests.push(path);
    const response = await fetchAsHost()(url.replace(FIXTURE_ENDPOINT, host.url), init);
    if (path === DACS_SELLER_HTTP_PATHS.contextChallenge) challengeAnswers.push(await rawAnswer(response));
    return response;
  };
  const evidenceSource = createDevnetSettlementTransport({ boundary: readOnlyBoundary, journal: native.journal,
    settlementPublication: { policy: DEVNET_SETTLEMENT_POLICY, artifactKind: 'SettlementEvidence', phase: 'pay-dem', railId: 'demos-native:DEM', phaseIndex: 2, authority: COMMITMENT_AUTHORITY },
    expected: { network: 'testnet', chainIdentity: IDENTITY, pinVersion: 'TEST-pin', endpoint: native.source.pins.endpoint, transportAuthority: 'TEST-owner' },
    transportOwner: { getContext: unused('evidence context'), acquireConnectionFence: unused('evidence fence') } });
  // The testnet host's per-write fee ceiling, passed explicitly to both factories.
  const feeCeilingOs = PAID_WRITE_FEE_CEILING_OS;
  const protocol = withSeller(reachHost, () => createProtocolPurchases({ db, ops, coordinates, store, admission, chain, feeCeilingOs, now, buyerAccess: { assertWallet() {} },
    receiptFeeCeilings: RECEIPT_FEE_CEILINGS, buyerMandateCapOs: MANDATE_CAP_OS,
    dacsProtocol: { walletAgreement: { sourceCapability: native.source, network: 'testnet', rpcUrl: native.source.pins.endpoint, journal: native.journal, bridgeFor: () => ({}) },
      nativeSellerCommitment: commitment, nativeAgreementPayment: native.source, sellerTransport,
      nativePaymentEvidence: createNativePaymentEvidenceConsumer({ rpcUrl: native.source.pins.endpoint, sourceCapability: evidenceSource }),
      agreementContext, sellerEndpoint: () => FIXTURE_ENDPOINT } }));
  const service = createPurchaseService({ db, ops, coordinates, store, accounts: { listWallets: () => [{ address: buyer.address }] }, verifier, chain, protocol,
    challenges: {}, config: { demAmountEncoding: 'os-string', publicOrigin: 'https://portal.example.invalid' }, now, purposes: { APPROVE_PURCHASE: 'TEST-approve' }, feeCeilingOs, admission });
  const prepare = () => service.prepare({ accountId: ACCOUNT_ID, listingId: listing.listingId, version: listing.listingVersion, seller: seller.claim,
    idempotencyKey: IDEMPOTENCY_KEY, walletAddress: buyer.address, protocol: OFFLINE_AGREEMENT_MODE });
  return { service, ops, prepare, sellerRequests, challengeAnswers, contextAnswers, contextFailures, native, chain };
}

/**
 * Drives one purchase through the public service until a step fails: prepare, then the start's wallet steps (the seller session
 * delegation; its acceptance with the seller's challenge, which returns the identity presentation; the Agreement plan over that
 * presentation). An earlier step that fails throws. Returns each step's answer, the retained state and the plan's failure, or null.
 * A change that moves the first failure later adds the next step here, with its counters, in the same change (K12, OP-11).
 */
export async function drivePurchase(world) {
  const { operation } = await world.prepare();
  const token = world.ops.handoffTokenFor(operation.id);
  const signText = (text) => `0x${buyer.signBytes(Buffer.from(text, 'utf8')).toString('hex')}`;
  const identity = await world.service.agreementIdentity({ operationId: operation.id, token, address: buyer.address });
  const presentation = await world.service.agreementDelegation({ operationId: operation.id, token, delegationSignature: signText(identity.delegation.message) });
  const failure = await world.service.agreementPlan({ operationId: operation.id, token, signature: signText(presentation.message) })
    .then(() => null, (error) => ({ step: 'plan', error }));
  return { operation, identity, presentation, retained: world.ops.get(ACCOUNT_ID, operation.id), failure };
}

// The completed buyer world.
const BUYER_TRANSPORT_AUTHORITY = 'TEST-buyer-owner';
// The route caller's and the buyer delivery capability's label: a TEST- label, which ignores the binding beside it.
const ROUTE_CONTEXT_AUTHORITY = 'TEST-kit-client-context';
const HANDOFF_TTL_MS = 24 * 60 * 60 * 1000;
const APPROVAL_ORIGIN = 'https://portal.example.invalid';
const APPROVAL_PURPOSE = 'approve-purchase';
const CHALLENGE_TTL_MS = 300_000;
// The seller session key's lifetime; it ends before the Agreement deadline.
const SESSION_LIFETIME_MS = 1_800_000;
const PURCHASE_KEY = 'TEST-completed-purchase';
// The rechecks a purchase may take from its reported payment to its verified Deliverable.
const RECHECK_LIMIT = 8;
const EVENT_KINDS = Object.freeze(['approval-attempt', 'guard-issue', 'approval-grant', 'send']);
/** The largest event frame body, in bytes, a reader accepts and a writer writes. */
export const MAX_EVENT_FRAME_BYTES = 4096;
const FRAME_KEYS = 'approvalAttemptId,kind,operationId,requestHash,seq,txHash';
const EVENT_ID = /^[A-Za-z0-9._:-]{1,128}$/, HASH = /^[0-9a-f]{64}$/;
const CORRUPT_EVENTS = 'buyerEventsPath holds a corrupt event frame';
const TEST_RUN_LABEL = /^TEST-RUN-[A-Za-z0-9._-]{8,80}$/;
const FIXTURE_MEMBERS = Object.freeze(['listing', 'listingPin', 'sellerClaim', 'sellerPublicEndpoint', 'buyerClaim', 'buyerFixtureIdentity', 'profileBinding', 'currentLocal', 'fetchAsHost']);
const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
// The world's private record: its buyer signer, approver expectations, seller requests and seller authority, dropped by close().
const worlds = new WeakMap();
const refuse = (message) => () => { throw new TypeError(message); };

function privateOf(world) {
  const own = worlds.get(world);
  if (!own) throw new TypeError('the world is closed');
  return own;
}

/** Closes each `{ name, close }` of `entries`, last to first, and empties the list. Every close runs; the first error is rethrown after all ran. */
export async function disposeInReverse(entries) {
  let failed = false, failure;
  for (const { close } of entries.splice(0).reverse()) {
    try { await close(); } catch (error) { if (!failed) { failed = true; failure = error; } }
  }
  if (failed) throw failure;
}

/** Throws unless `transport` carries its source pins and a read function and keeps `journal` as its journal. */
export function assertSourcePins(transport, journal) {
  const pins = transport?.pins;
  if (transport?.journal !== journal || typeof transport.readRpc !== 'function' || !pins?.endpoint || !pins.network || !pins.chainIdentity) {
    throw new TypeError('the buyer transport does not expose the source pins');
  }
}

// The complete frames of the event file at `path`, the byte offset after the last one, and whether the scan stopped on a corrupt
// frame. A torn final frame is not a frame.
function scanEvents(path) {
  if (!existsSync(path)) return { frames: [], end: 0, corrupt: false };
  const bytes = readFileSync(path), frames = [];
  let offset = 0;
  while (offset + 4 <= bytes.length) {
    const length = bytes.readUInt32BE(offset);
    if (length > MAX_EVENT_FRAME_BYTES) return { frames, end: offset, corrupt: true };
    if (offset + 4 + length > bytes.length) break;
    let frame;
    try { frame = JSON.parse(bytes.subarray(offset + 4, offset + 4 + length).toString('utf8')); } catch { return { frames, end: offset, corrupt: true }; }
    if (frame === null || typeof frame !== 'object' || Object.keys(frame).sort().join() !== FRAME_KEYS) return { frames, end: offset, corrupt: true };
    frames.push(frame);
    offset += 4 + length;
  }
  return { frames, end: offset, corrupt: false };
}

/** The complete event frames of `path` in order (`[]` for a missing file), stopping before a torn or corrupt frame. */
export const readBuyerEvents = (path) => scanEvents(path).frames;

function frameBody(seq, { kind, operationId, requestHash = null, approvalAttemptId = null, txHash = null, ...unknown }) {
  if (!EVENT_KINDS.includes(kind)) throw new TypeError('unknown event kind');
  if (Object.keys(unknown).length || !EVENT_ID.test(operationId ?? '') || (requestHash !== null && !HASH.test(requestHash)) || (txHash !== null && !HASH.test(txHash))
    || (approvalAttemptId !== null && !EVENT_ID.test(approvalAttemptId))) throw new TypeError('event frame out of bounds');
  const body = Buffer.from(canonicalize({ seq, kind, operationId, requestHash, approvalAttemptId, txHash }), 'utf8');
  if (body.length > MAX_EVENT_FRAME_BYTES) throw new TypeError('event frame out of bounds');
  return body;
}

// Writes one frame after the last complete one (a torn tail is cut off first), fsyncs and closes; returns its seq.
function appendEvent(path, input) {
  const scanned = scanEvents(path);
  if (scanned.corrupt) throw new TypeError(CORRUPT_EVENTS);
  const seq = (scanned.frames.at(-1)?.seq ?? 0) + 1, body = frameBody(seq, input);
  const frame = Buffer.alloc(4 + body.length);
  frame.writeUInt32BE(body.length, 0);
  body.copy(frame, 4);
  const fd = openSync(path, existsSync(path) ? 'r+' : 'wx', 0o600);
  try { ftruncateSync(fd, scanned.end); writeSync(fd, frame, 0, frame.length, scanned.end); fsyncSync(fd); } finally { closeSync(fd); }
  return seq;
}

// The buyer's key for the four wallet texts signed outside the wallet's approval path, derived from the same phrase as the composition wallet.
async function deriveBuyerSigner(mnemonic) {
  const identity = await deriveWalletIdentity(new TextDecoder().decode(mnemonic));
  const der = Buffer.concat([PKCS8_ED25519_PREFIX, identity.privateKey.subarray(0, 32)]);
  try {
    const key = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
    return { claim: identity.claim, sign: (bytes) => signWithKey(null, bytes, key) };
  } finally { der.fill(0); identity.privateKey.fill(0); }
}

/** The completed world's buyer: `{ buyerFixtureIdentity: { mnemonic }, buyerClaim, profileBinding, currentLocal }`, with a fresh phrase copy each call. */
export async function completedWorldBuyer() {
  const mnemonic = new TextEncoder().encode(entropyToMnemonic(new Uint8Array(32).fill(4), wordlist));
  const { claim } = await deriveBuyerSigner(mnemonic);
  const { binding, currentLocal } = await bindFixture();
  return { buyerFixtureIdentity: { mnemonic }, buyerClaim: claim, profileBinding: binding, currentLocal };
}

/** The nine fixture members of a completed world over the host `started` (what `node.startSellerHost` resolved) and `buyer`. */
export const completedWorldFixture = (started, buyer) => ({ listing: started.seller.listing, listingPin: started.seller.listingPin, sellerClaim: started.seller.claim,
  sellerPublicEndpoint: started.seller.listing.seller.publicEndpoint, fetchAsHost, buyerClaim: buyer.buyerClaim, buyerFixtureIdentity: buyer.buyerFixtureIdentity,
  profileBinding: buyer.profileBinding, currentLocal: buyer.currentLocal });

/** The `{ method, path, host }` of every request the host `started` receives from now on, read from the servers `captureServers` filled. */
export function recordHostRequests(created, started) {
  const port = Number(new URL(started.host.url).port), seen = [];
  created.find(({ server }) => server.address()?.port === port).server.on('request', (request) => {
    seen.push({ method: request.method, path: new URL(request.url, started.host.url).pathname, host: request.headers.host });
  });
  return seen;
}

/**
 * The world's one way to the seller: `(url, init) => Response` for a URL under `fixture.sellerPublicEndpoint`, sent to the loopback host
 * `node` started last with the Listing's public `Host`. Throws a TypeError before any connection for another target, a caller `Host`
 * header, no started host or a host serving another public origin; the host's answer and any transport error return unchanged.
 */
export function reachSellerHost({ node, fixture }) {
  const publicOrigin = new URL(fixture.sellerPublicEndpoint).origin, authority = new URL(fixture.sellerPublicEndpoint).host;
  return async (url, init) => {
    let target;
    try { target = new URL(url); } catch (cause) { throw new TypeError('seller request is not for the seller public endpoint', { cause }); }
    if (target.protocol !== 'https:' || target.username !== '' || target.password !== '' || target.origin !== publicOrigin) {
      throw new TypeError('seller request is not for the seller public endpoint');
    }
    if (new Headers(init?.headers).has('host')) throw new TypeError('seller request must not set Host');
    const route = node?.sellerRoute ?? null;
    if (route === null) throw new TypeError('the buyer world has no seller host');
    if (route.publicOrigin !== fixture.sellerPublicEndpoint) throw new TypeError('the seller host serves another public origin');
    return fixture.fetchAsHost({ authority })(route.url + target.pathname + target.search, init);
  };
}

/**
 * The buyer's own commitment receipt reader for the endpoint proof: `{ reader, keep(operation), clear() }`. `keep` saves the signed
 * commitment CREATE the purchase authenticated on chain; `reader(anchored)` answers 'indeterminate' for a job with none, and otherwise
 * the SR-2 adapter's verdict over that saved CREATE. `adapter` defaults to a read-only adapter over `sourceCapability`; one that has no
 * `verifyReceipt` function throws a TypeError.
 */
export function buyerCommitmentReceipts({ sourceCapability, now, sellerClaim, chainIdentity, adapter }) {
  if (adapter !== undefined && typeof adapter?.verifyReceipt !== 'function') throw new TypeError('an SR-2 adapter with verifyReceipt is required');
  const verifier = adapter ?? createDemosSr2Adapter({ rpcUrl: sourceCapability.pins.endpoint, sourceCapability, now,
    journal: { ...createInMemoryDemosSr2Journal(), put: async () => { throw new Error('the buyer commitment reader is read-only'); } } });
  const entries = new Map();
  const reader = async (anchored) => {
    const jobId = anchored.record.jobId, signedProjection = entries.get(jobId);
    if (signedProjection === undefined) return 'indeterminate';
    return verifier.verifyReceipt({ receipt: anchored.anchorReceipt, logicalAddress: finalityCommitmentAddress(jobId), artifact: anchored.record, expectedWriter: sellerClaim,
      artifactKind: 'FinalityCommitmentRecord', receiptContentHash: contentHash(anchored.record), signedProjection });
  };
  Object.defineProperty(reader, 'chainIdentity', { value: chainIdentity, enumerable: true });
  const keep = (operation) => {
    const jobId = operation.terms.protocol.jobId;
    const saved = signedCreateBytes(signedCreateFor(finalityCommitmentAddress(jobId), { retained: operation.state.protocol?.chainReadback }));
    if (saved === undefined) entries.delete(jobId);
    else entries.set(jobId, saved);
  };
  return { reader, keep, clear: () => entries.clear() };
}

/**
 * The completed world's Listing verifier: it answers the fixture Listing's own payee and price for that Listing only. Throws
 * `TypeError('fixture.listing is not the seller Listing')` unless the Listing is the seller's, has a payee and price, and is the pinned one.
 */
export function completedWorldVerifier(fixture) {
  let support, hash;
  try { support = purchaseSupport(fixture.listing); hash = contentHash(fixture.listing); } catch { support = null; }
  if (support === null || fixture.listing.seller?.identity?.presentedBy !== fixture.sellerClaim || support.payee === null || support.price === null || hash !== fixture.listingPin?.contentHash) {
    throw new TypeError('fixture.listing is not the seller Listing');
  }
  const { listing, sellerClaim } = fixture;
  return { verify: async ({ listingId, version, seller }) => (listingId === listing.listingId && version === listing.listingVersion && seller === sellerClaim
    ? { transactable: true, payee: support.payee, price: support.price, contentHash: hash, anchor: { kind: 'storage-program', locator: 'TEST-locator' }, listing, checks: [], evidence: {} }
    : { transactable: false, checks: ['not the fixture Listing'] }) };
}

/** The one seller authority: a TEST-RUN- label as it is, or the token admitted for `binding` for the approved TP-1 label. */
export async function resolveSellerAuthority({ sellerAuthority, binding, currentLocal }) {
  if (TEST_RUN_LABEL.test(sellerAuthority)) return sellerAuthority;
  if (tp1AuthorityLabel(binding) !== APPROVED_TP1_SELLER_LABEL) throw new TypeError('composition binding differs from the approved record');
  return admitTp1Authority({ binding, currentLocal });
}

/**
 * The buyer's three seller capabilities, each built with its own entry of `authorities` and `parts.binding`: the commitment capability
 * over `parts.anchor`, the seller transport over `parts.seller` and the settlement transport (the payment evidence source). Throws the
 * factory's refusal (authority_unbound for a TP-1 label string or a token of another binding) with no capability left open.
 */
export function sellerCapabilities(authorities, { binding, owner, journal, now, anchor, seller }) {
  const commitment = createDevnetNativeCommitmentCapability({ authority: authorities.commitment, binding, anchor });
  const transport = createSourceDemoSellerTransport({ authority: authorities.transport, binding, ...seller });
  const settlement = createDevnetSettlementTransport({ expected: { network: TP1_APPROVED_IDENTITY_RECORD.network, chainIdentity: binding.profile.chainIdentity,
    pinVersion: binding.profile.pinVersion, endpoint: owner.local.endpoint, transportAuthority: owner.local.transportAuthority }, transportOwner: owner, journal,
  boundary: readOnlyBoundary, fetchImpl: owner.fetchImpl, now, authorityBinding: binding,
  settlementPublication: { policy: DEVNET_SETTLEMENT_POLICY, artifactKind: 'SettlementEvidence', phase: 'pay-dem', railId: 'demos-native:DEM', phaseIndex: 2, authority: authorities.settlement } });
  return { settlement, transport, commitment };
}

/** The world's resolved seller authority, its binding, the capability inputs and the three capabilities. Throws `TypeError('the world is closed')` after close. */
export function sellerAuthorityOf(world) {
  const { authority, binding, parts, built } = privateOf(world);
  return { authority, binding, parts, built };
}

/** Every seller request the world sent, in order: `{ path, url, init }`, with `status`, `signed` and `text` once answered. */
export const sellerRequestsOf = (world) => privateOf(world).sellerRequests;

/** The world's saved purchase row `operationId`, as its own account reads it. */
export const savedOperation = (world, operationId) => world.ops.get(privateOf(world).accountId, operationId);

/** The protocol part of the purchase's public status, with its payment receipts. */
export const protocolStatus = (world, { operationId, token }) => world.service.status(privateOf(world).accountId, operationId, token).protocol;

/** The one wallet call of a purchase's payment: the world's wallet asked `request`, nothing else. */
export const sendNativePayment = (world, request) => world.wallet.request(request);

function checkFixture(fixture) {
  for (const member of FIXTURE_MEMBERS) if (fixture?.[member] === undefined || fixture[member] === null) throw new TypeError(`fixture.${member} is required`);
  const { mnemonic } = fixture.buyerFixtureIdentity;
  if (!(mnemonic instanceof Uint8Array) || mnemonic.length === 0) throw new TypeError('fixture.buyerFixtureIdentity is required');
  if (typeof fixture.fetchAsHost !== 'function') throw new TypeError('fixture.fetchAsHost is required');
  let url = null;
  try { url = new URL(fixture.sellerPublicEndpoint); } catch { /* refused below */ }
  if (typeof fixture.sellerPublicEndpoint !== 'string' || url?.protocol !== 'https:' || url.origin !== fixture.sellerPublicEndpoint) {
    throw new TypeError('fixture.sellerPublicEndpoint must be a public origin');
  }
  completedWorldVerifier(fixture);
}

// The effective seller authority, checked before anything opens: a TEST-RUN- label or the approved TP-1 label, and the node's own.
function checkSellerAuthority(given, node) {
  const value = given ?? node?.sellerAuthority;
  if (value === undefined) throw new TypeError('sellerAuthority is required without node');
  const tp1 = typeof value === 'string' && isTp1AuthorityLabel(value);
  if (!tp1 && !(typeof value === 'string' && TEST_RUN_LABEL.test(value))) throw new TypeError('sellerAuthority is not a TEST-RUN- label or a TP-1 label');
  if (tp1 && value !== APPROVED_TP1_SELLER_LABEL) throw new TypeError('sellerAuthority names another TP-1 binding');
  if (node && value !== node.sellerAuthority) throw new TypeError('sellerAuthority differs from node.sellerAuthority');
  return value;
}

function checkWorldInputs({ dbPath, journalPath, buyerEventsPath, fixture, now, node, buyerRpcEndpoint, sellerAuthority, onClose }) {
  const paths = { dbPath, journalPath, buyerEventsPath };
  for (const [name, path] of Object.entries(paths)) {
    if (typeof path !== 'string' || !isAbsolute(path)) throw new TypeError(`${name} must be an absolute path`);
    if (!existsSync(dirname(path))) throw new TypeError(`${name} has no parent directory`);
  }
  if (new Set(Object.values(paths)).size !== 3) throw new TypeError('dbPath, journalPath and buyerEventsPath must be three different paths');
  if (!node && buyerRpcEndpoint === undefined) throw new TypeError('node or buyerRpcEndpoint is required');
  if (buyerRpcEndpoint !== undefined) {
    let url = null;
    try { url = new URL(buyerRpcEndpoint); } catch { /* refused below */ }
    if (typeof buyerRpcEndpoint !== 'string' || url?.href !== buyerRpcEndpoint) throw new TypeError('buyerRpcEndpoint must be a canonical root');
    if (url.protocol !== 'https:') throw new TypeError('buyerRpcEndpoint must be an https root');
  }
  if (onClose !== undefined && !Array.isArray(onClose)) throw new TypeError('onClose must be an array');
  if (typeof now !== 'function' || !Number.isSafeInteger(now())) throw new TypeError('now must return an integer');
  checkFixture(fixture);
  return checkSellerAuthority(sellerAuthority, node);
}

// The approver of the wallet's questions: it grants a sendTransaction for the buyer's address whose content one registered
// expectation matches, records every question, and refuses everything else.
function createApprover(addressOf) {
  const seen = [], contents = [], expected = [];
  const approve = async (question) => {
    const content = question?.content ?? null;
    const granted = question?.method === 'sendTransaction' && question.address === addressOf() && expected.some((matches) => matches(content));
    seen.push({ requestHash: sha256Hex(canonicalize(content)), granted });
    contents.push(structuredClone(content));
    return granted;
  };
  return { approver: { approve, seen, contents }, expect: (matches) => { expected.push(matches); } };
}

// The seller side as the buyer sees it: the port's anchor, read when called, or a pair that refuses for a world with no seller journal.
function sellerAnchor(node, label) {
  if (!node) return { authority: label, readRetained: refuse('the buyer world has no seller journal'), verifyReceipt: refuse('the buyer world has no seller journal') };
  return { authority: label, readRetained: (...args) => node.sellerPort.artifactAnchor.readRetained(...args), verifyReceipt: (...args) => node.sellerPort.artifactAnchor.verifyReceipt(...args) };
}

// Sends each seller request through `reach`, recording it and its answer; with a node, the first request naming a job joins that job to the buyer.
function recordingSeller({ reach, node, address, requests }) {
  return async (url, init) => {
    if (node && typeof init?.body === 'string') {
      try {
        const jobId = JSON.parse(init.body)?.scope?.jobId;
        if (typeof jobId === 'string') node.buyerJobs.set(jobId, address());
      } catch { /* a body that is not JSON joins nothing and is sent unchanged */ }
    }
    const entry = { path: new URL(url).pathname, url: String(url), init };
    requests.push(entry);
    const response = await reach(url, init);
    Object.assign(entry, { status: response.status, signed: response.headers.has(DACS_SELLER_HTTP_HEADER), text: await response.clone().text() });
    return response;
  };
}

/**
 * Opens the completed buyer world over `dbPath`, `journalPath` and `buyerEventsPath` (three absolute paths): the SQLite database, the
 * wallet journal, the buyer's node transport owner (over `node.fetch`, or the process's own fetch for `buyerRpcEndpoint`, an https root)
 * and the buyer's Node wallet composition from `fixture.buyerFixtureIdentity`, then the public protocol and purchase services over them.
 * `node` is a `sharedPurchaseNode()`; `sellerAuthority` is its seller's TEST-RUN- or approved TP-1 label; `onClose` (an array) receives
 * each object's name once its close ran; `chainFor(composition)` replaces the chain reader. Resolves `{ service, protocol, ops, coordinates,
 * wallet, journal, node, approver, events, close() }`. Malformed inputs throw a TypeError before anything opens; a later failure closes
 * what was opened, last to first, and rethrows its own error.
 */
export async function openCompletedBuyerWorld(options) {
  const { dbPath, journalPath, buyerEventsPath, fixture, now, node = null, buyerRpcEndpoint, sellerRequestTimeoutMs, onClose,
    chainFor = (composition) => composition.transport.chainReader() } = options;
  const label = checkWorldInputs({ ...options, node });
  const opened = [], sellerRequests = [];
  const register = (name, close) => opened.push({ name, close: async () => { try { await close(); } finally { onClose?.push(name); } } });
  let address = null;
  const { approver, expect } = createApprover(() => address);
  try {
    const db = openDatabase(dbPath);
    register('database', () => db.close());
    const journal = openDurableWalletJournal({ path: journalPath, mode: existsSync(journalPath) ? 'open' : 'create' });
    register('journal', () => journal.close());
    const owner = createNodeTransportOwner({ endpoint: buyerRpcEndpoint ?? node.endpoint, transportAuthority: BUYER_TRANSPORT_AUTHORITY,
      chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, ...(buyerRpcEndpoint ? {} : { fetchImpl: node.fetch }) });
    let evidenceSource = null;
    register('host', async () => { try { await evidenceSource?.close(); } finally { owner.close(); } });
    const store = createSqlitePurchaseStore();
    const ops = createPurchaseOperations({ db, store, handoffSecret: HANDOFF_SECRET, handoffTtlMs: HANDOFF_TTL_MS, now });
    const coordinates = createCoordinateStore({ db, now });
    const jobRow = db.prepare('SELECT account_id AS accountId, id FROM operations WHERE job_id = ?');
    const composition = await composeNodeWalletSession({ owner, journal, key: Uint8Array.from(fixture.buyerFixtureIdentity.mnemonic), approve: approver.approve, clock: { now },
      stopped: () => false, feeCeilingOs: PAID_WRITE_FEE_CEILING_OS, identityRecord: TP1_APPROVED_IDENTITY_RECORD, listings: { isRegistered: (claim) => claim === fixture.sellerClaim },
      purchases: { findByJobId: (jobId) => { const row = jobRow.get(jobId); return row ? ops.get(row.accountId, row.id) : null; } },
      participantImplementations: { entriesFor: (claim) => (claim === fixture.sellerClaim ? [enrolled(claim)] : []) } });
    register('wallet', () => composition.close());
    address = composition.wallet.getPublicAccount().address;
    const signer = await deriveBuyerSigner(fixture.buyerFixtureIdentity.mnemonic), walletClaim = claimForAddress(address);
    if (signer.claim !== walletClaim || fixture.buyerClaim !== walletClaim) throw new TypeError('the buyer signer is not the composition wallet');
    assertSourcePins(composition.transport, journal);
    const authority = await resolveSellerAuthority({ sellerAuthority: label, binding: composition.binding, currentLocal: owner.currentLocal });
    const { binding } = composition, admission = { binding, currentLocal: owner.currentLocal };
    const chain = chainFor(composition);
    if (typeof chain?.getTransactionFees !== 'function') throw new TypeError('chainFor must return a chain reader');
    const receipts = buyerCommitmentReceipts({ sourceCapability: composition.transport, now, sellerClaim: fixture.sellerClaim, chainIdentity: binding.profile.chainIdentity });
    const proof = typeof node?.sellerEndpointProof === 'function' ? await node.sellerEndpointProof({ binding, local: owner.currentLocal(), listingPin: fixture.listingPin,
      publicEndpoint: fixture.sellerPublicEndpoint, now: now(), readCommitmentReceipt: receipts.reader }) : null;
    const session = createEphemeralWallet();
    const seller = { sessionSignerFor: () => ({ claim: session.claim, sign: (bytes) => session.signBytes(bytes) }), sessionPolicyFor: () => ({ expiresAt: now() + SESSION_LIFETIME_MS }),
      endpointProofFor: (operation) => {
        if (proof === null) throw new TypeError('the buyer world has no seller signer');
        receipts.keep(operation);
        return proof;
      }, effectBoundary: composition.effectBoundary };
    const anchorLabel = typeof authority === 'string' ? authority : authority.label;
    const parts = { binding, owner, journal, now, anchor: sellerAnchor(node, anchorLabel), seller };
    const built = sellerCapabilities({ settlement: authority, transport: authority, commitment: authority }, parts);
    evidenceSource = built.settlement;
    const nativePaymentEvidence = createNativePaymentEvidenceConsumer({ rpcUrl: owner.local.endpoint, sourceCapability: built.settlement, fetchImpl: owner.fetchImpl, now });
    const noSellerJournal = refuse('the buyer world has no seller delivery journal');
    const walletAgreement = { sourceCapability: composition.transport, network: composition.transport.pins.network, rpcUrl: owner.local.endpoint, journal,
      bridgeFor: () => createPurchaseWalletBridge({ walletFactory: () => ({ rpcUrl: owner.local.endpoint, network: composition.transport.pins.network, journal,
        sourceCapability: composition.transport, requestWallet: (walletOptions) => composition.walletFactory(walletOptions) }) }) };
    const fetchSeller = recordingSeller({ reach: reachSellerHost({ node, fixture }), node, address: () => address, requests: sellerRequests });
    const feeCeilingOs = PAID_WRITE_FEE_CEILING_OS;
    const protocol = withSeller(fetchSeller, () => createProtocolPurchases({ db, ops, coordinates, store, admission, chain, feeCeilingOs, now, buyerAccess: { assertWallet() {} },
      receiptFeeCeilings: WORLD_RECEIPT_FEE_CEILINGS, buyerMandateCapOs: MANDATE_CAP_OS,
      dacsProtocol: { walletAgreement, nativeSellerCommitment: built.commitment, nativeAgreementPayment: composition.transport, sellerTransport: built.transport, nativePaymentEvidence,
        demDeliveryContext: createDemDeliveryContextRouteCaller({ authority: ROUTE_CONTEXT_AUTHORITY, binding }),
        nativeDemDelivery: createNativeDemDeliveryCapability({ authority: ROUTE_CONTEXT_AUTHORITY, binding, submit: noSellerJournal, reconcile: noSellerJournal, read: noSellerJournal, verifyReceipt: noSellerJournal }),
        sellerEndpoint: () => fixture.sellerPublicEndpoint, ...(sellerRequestTimeoutMs === undefined ? {} : { sellerRequestTimeoutMs }) } }));
    const account = createLocalPurchaseAccount({ db, store, wallet: address, now });
    const challenges = createPurchaseChallenges({ db, store, origin: APPROVAL_ORIGIN, purpose: APPROVAL_PURPOSE, ttlMs: CHALLENGE_TTL_MS, now });
    const service = createPurchaseService({ db, ops, coordinates, store, accounts: account, verifier: completedWorldVerifier(fixture), chain, protocol, challenges,
      config: { demAmountEncoding: 'os-string', publicOrigin: APPROVAL_ORIGIN }, now, purposes: { APPROVE_PURCHASE: APPROVAL_PURPOSE }, feeCeilingOs, admission });
    node?.buyerEnrollment.entries.set(walletClaim, [enrolled(walletClaim)]);
    if (scanEvents(buyerEventsPath).corrupt) throw new TypeError(CORRUPT_EVENTS);
    const world = { service, protocol, ops, coordinates, wallet: composition.wallet, journal, node, approver, events: { append: (input) => appendEvent(buyerEventsPath, input) } };
    world.close = async () => {
      worlds.delete(world);
      receipts.clear();
      await disposeInReverse(opened);
    };
    worlds.set(world, { signer, address, accountId: account.accountId, fixture, expect, sellerRequests, authority, binding, parts, built,
      lane: walletLane({ network: composition.transport.pins.network, chainIdentity: composition.transport.pins.chainIdentity, address }) });
    return world;
  } catch (error) {
    await disposeInReverse(opened).catch(() => { /* the construction error is the one reported */ });
    throw error;
  }
}

const signedText = (signer, text) => `0x${signer.sign(Buffer.from(text, 'utf8')).toString('hex')}`;
// The two wallet questions the approver grants: the purchase's Agreement CREATE and its one native payment.
const agreementCreate = ({ jobId, contentHash: hash, wallet }) => (content) => content?.action === 'immutable DACS storage anchor CREATE' && content.artifactKind === 'Agreement'
  && content.jobId === jobId && content.contentHash === hash && content.wallet === wallet;
const nativePayment = ({ from, to, amountOs, nonce }) => (content) => content?.action === 'native DEM transfer' && content.from === from && content.to === to
  && content.amountOs === amountOs && content.nonce === nonce;

// What a purchase saved for its payment: the payment hash, the saved payload's hash and the hash of its content data.
function paymentFacts(world, accountId, operationId) {
  const operation = world.ops.get(accountId, operationId), coords = world.coordinates.get(operationId);
  return { status: operation.status, paymentHash: coords?.reportedTxHash ?? null, retainedPayloadHash: coords?.payloadHash ?? null,
    retainedDataHash: coords ? sha256Hex(canonicalize(coords.payload.content.data)) : null };
}

/** The wallet-text signature the buyer gives for `text` (`0x` and hex), by the world's own buyer key. Throws `TypeError('the world is closed')` after close. */
export const signAsBuyer = (world, text) => signedText(privateOf(world).signer, text);

/**
 * The first purchase steps through the public entries: prepare, the seller session delegation, and the plan through the seller's
 * context route. Resolves `{ operationId, token, accountId, jobId, agreementHash, planned }`; throws the first step's refusal.
 */
export async function beginCompletedPurchase(world) {
  const own = privateOf(world);
  const { service, ops } = world, { address, fixture } = own;
  const { operation } = await service.prepare({ accountId: own.accountId, listingId: fixture.listing.listingId, version: fixture.listing.listingVersion, seller: fixture.sellerClaim,
    idempotencyKey: PURCHASE_KEY, walletAddress: address, protocol: OFFLINE_AGREEMENT_MODE });
  const operationId = operation.id, token = ops.handoffTokenFor(operationId), request = { operationId, token };
  const identity = await service.agreementIdentity({ ...request, address });
  const presentation = await service.agreementDelegation({ ...request, delegationSignature: signAsBuyer(world, identity.delegation.message) });
  const planned = await service.agreementPlan({ ...request, signature: signAsBuyer(world, presentation.message) });
  return { operationId, token, accountId: own.accountId, jobId: operation.terms.protocol.jobId, agreementHash: planned.operation.state.protocol.planned.plan.agreementHash, planned };
}

/** Signs and submits the planned Agreement of `purchase` (what `beginCompletedPurchase` resolved); the approver grants exactly its CREATE. */
export async function submitCompletedAgreement(world, purchase) {
  const own = privateOf(world);
  own.expect(agreementCreate({ jobId: purchase.jobId, contentHash: purchase.agreementHash, wallet: own.address }));
  return world.service.agreementSubmit({ operationId: purchase.operationId, token: purchase.token, agreementSignature: signAsBuyer(world, purchase.planned.request.agreementMessage) });
}

/**
 * Approves `purchase` and pays it once: the approval challenge, the handoff `approve` returns, the one-time wallet guard (then one
 * `guard-issue` frame) and one `sendNativePayment` of the handoff's payload, which the approver grants exactly. Resolves
 * `{ handoff, sent, preIssueStatus, preIssueStage }`; throws when the handoff is refused or the wallet does not send.
 */
export async function payCompletedPurchase(world, purchase) {
  const own = privateOf(world);
  const { service, ops, coordinates } = world, request = { operationId: purchase.operationId, token: purchase.token };
  const challenge = await service.issueApprovalChallenge({ ...request, address: own.address });
  const handoff = await service.approve({ ...request, challengeId: challenge.challengeId, signature: signAsBuyer(world, challenge.message) });
  if (!handoff.payload) throw new Error(`the handoff was refused: ${handoff.refused ?? handoff.operation.status}`);
  const saved = ops.get(own.accountId, purchase.operationId);
  await service.nativePaymentLane({ ...request, key: own.lane });
  const coords = coordinates.get(purchase.operationId);
  world.events.append({ kind: 'guard-issue', operationId: purchase.operationId, requestHash: sha256Hex(canonicalize(coords.payload)) });
  own.expect(nativePayment({ from: own.address, to: addressForClaim(own.fixture.sellerClaim), amountOs: coords.amountOs, nonce: handoff.payload.content.nonce }));
  const sent = await sendNativePayment(world, { method: 'sendTransaction', params: [handoff.payload] });
  if (sent?.success !== true) throw new Error(`the wallet did not send the payment: ${JSON.stringify(sent?.error ?? sent)}`);
  return { handoff, sent, preIssueStatus: saved.status, preIssueStage: saved.state.protocol.stage };
}

const deliveryReady = (operation) => operation?.status === 'settled_verified' && operation.state.protocol?.stage === 'delivery-ready';

/**
 * Drives one purchase through the public entries to a verified Deliverable: `beginCompletedPurchase`, `submitCompletedAgreement`,
 * `payCompletedPurchase`, the wallet's report and the rechecks while the purchase is not yet at `delivery-ready`. Throws the first
 * step's refusal, or when the purchase stops short of a verified Deliverable at `delivery-ready`.
 */
export async function driveCompletedPurchase(world) {
  const purchase = await beginCompletedPurchase(world);
  await submitCompletedAgreement(world, purchase);
  const { sent, preIssueStatus, preIssueStage } = await payCompletedPurchase(world, purchase);
  const { operationId, token, accountId, jobId, agreementHash } = purchase, request = { operationId, token };
  let result = await world.service.reportWalletResult({ ...request, txHash: sent.data.hash });
  for (let attempt = 0; attempt < RECHECK_LIMIT && !deliveryReady(result.operation); attempt++) result = await world.service.protocolRecheck(request);
  if (!deliveryReady(result.operation)) throw new Error(`the purchase stopped at ${result.operation.status} / ${result.operation.state.protocol?.stage}`);
  return { operationId, token, jobId, agreementHash, ...paymentFacts(world, accountId, operationId), preIssueStatus, preIssueStage, checkpoint: 'delivery-ready' };
}

/** A fresh private directory, removed when the test ends, and the three world paths in it. */
export function worldPaths(t) {
  const directory = mkdtempSync(join(tmpdir(), 'TEST-completed-world-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return { directory, dbPath: join(directory, 'purchases.sqlite'), journalPath: join(directory, 'wallet.sqlite'), buyerEventsPath: join(directory, 'events.bin') };
}

/**
 * A completed world over `node` (a fresh `sharedPurchaseNode()` by default, closed when the test ends) and the seller host it starts
 * with `changes`, on the kit's clock: Date.now is pinned to NOW for the test, since the client's portal capability reads the real
 * clock. With `created` (what `captureServers(t)` returned before), `seen` records the host's requests. `options` go to the world.
 * Resolves `{ node, started, buyer, fixture, paths, world, seen }`; the world closes when the test ends.
 */
export async function completedWorld(t, { node = sharedPurchaseNode(), changes, created, ...options } = {}) {
  t.mock.method(Date, 'now', () => NOW);
  t.after(() => node.close());
  const started = await node.startSellerHost(t, changes);
  const seen = created ? recordHostRequests(created, started) : null;
  const buyer = await completedWorldBuyer(), fixture = completedWorldFixture(started, buyer), paths = worldPaths(t);
  const world = await openCompletedBuyerWorld({ ...paths, fixture, now: () => NOW, node, ...options });
  t.after(() => world.close());
  return { node, started, buyer, fixture, paths, world, seen };
}

/** Rechecks a finished purchase once in a world opened again: `{ status, paymentHash, recoverySource, retainedPayloadHash, retainedDataHash }`, with no wallet prompt or send. */
export async function resumeCompletedPurchase(world, operationId, token) {
  const own = privateOf(world);
  await world.service.protocolRecheck({ operationId, token });
  const { paymentRecovery } = world.service.status(own.accountId, operationId, token).protocol;
  const { status, paymentHash, retainedPayloadHash, retainedDataHash } = paymentFacts(world, own.accountId, operationId);
  return { status, paymentHash, recoverySource: paymentRecovery?.source ?? null, retainedPayloadHash, retainedDataHash };
}
