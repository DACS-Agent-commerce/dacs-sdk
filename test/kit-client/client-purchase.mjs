import { fixtureApproval } from '../../packages/dacs-client/test/helpers/approval-reader.mjs';
// The client's public purchase entries (createProtocolPurchases, createPurchaseService) composed over a kit host, in two worlds.
// The stand-in world (`purchaseWorld`) keeps stand-ins for what the client takes as inputs: Listing verifier, chain reads, native
// source, the seller transport's resolvers, the payment evidence source and the operator context resolver; its resolver posts the
// context request under the older seller-transport request signer (`clientAuthFor`), so it stops at the plan step. The completed
// world (`openCompletedBuyerWorld`) composes the buyer's own Node wallet over the shared fixture node and reaches the context route
// through the product route caller, so a purchase runs to a verified Deliverable.
import { closeSync, existsSync, fsyncSync, ftruncateSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createPrivateKey, randomUUID, sign as signWithKey } from 'node:crypto';
import { createInterface } from 'node:readline';
import tls from 'node:tls';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { entropyToMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { canonicalize, contentHash, finalityCommitmentAddress, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_HEADER, DACS_SELLER_HTTP_PATHS, DACS_SELLER_SESSION_PATHS, TESTNET_PROFILE_TP1, TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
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
import { SellerHttpsConnectorError } from '../../packages/dacs-client/src/dacs/seller-https-connector.mjs';
import { connectorFromFetch } from '../../packages/dacs-client/test/helpers/seller-https-rig.mjs';
import { forwardDiscovery } from '../../packages/dacs-client/test/helpers/discovery-connector-loader.mjs';
import { bindFixture, createAuthorityFixture } from '../../packages/dacs-client/test/fixtures/tp1-authority-reader.mjs';
import { NOW, buyer, seller, RECEIPT_FEE_CEILINGS } from '../../packages/dacs-seller/test/helpers/protocol-fixture.mjs';
import { signedBuyerClient } from '../../packages/dacs-seller/test/helpers/signed-buyer-driver.mjs';
import { clientAuthFor } from './kit-host.mjs';
import { FIXTURE_ENDPOINT } from '../../packages/dacs-seller/test/helpers/wire-buyer.mjs';
import { fetchAsHost } from '../../packages/dacs-seller/test/helpers/listener-host.mjs';
import { hasExactFields } from '../../packages/dacs-seller/test/helpers/seller-user-child.mjs';
import { createLoopbackTestCa } from '../../packages/dacs-client/test/helpers/loopback-test-ca.mjs';
import { startBuyerRpcProxy } from './buyer-rpc-proxy.mjs';

// The client runs on the kit fixture's clock, since the kit's Listing validity is fixed around the kit's NOW. The client's portal
// capability also compares each purchase link's expiry with the real clock, so a test that drives this world pins Date.now to NOW.
export { NOW };
const ACCOUNT_ID = 'TEST-buyer';
const COMMITMENT_AUTHORITY = 'TEST-RUN-kitclient0';
const CONTEXT_AUTHORITY = 'test:kit-client-operator';
const HANDOFF_SECRET = 'TEST-'.repeat(8);
const IDEMPOTENCY_KEY = 'TEST-idempotency';
/** The buyer's mandate cap, in OS: the native composition needs one, and the stand-in world's purchase stops before any payment gate. */
export const MANDATE_CAP_OS = '100000000000';
// The header in which the seller signs a session answer.
const SESSION_ANSWER_HEADER = 'x-dacs-session-answer';
// The name of each seller session path, and the path a delegated command is posted to.
const SESSION_ROUTE_NAMES = new Map([[DACS_SELLER_SESSION_PATHS.begin, 'begin'], [DACS_SELLER_SESSION_PATHS.bootstrap, 'bootstrap'],
  [DACS_SELLER_SESSION_PATHS.identity, 'identity'], [DACS_SELLER_SESSION_PATHS.commands, 'commands']]);

/**
 * The route names of the seller requests `seen`, in order: a `/dacs/v1/sessions/commands` POST maps to the Base route its body
 * carries, the four session paths map to `begin`, `bootstrap`, `identity` and `commands`, and any other path maps to itself.
 */
export function sellerRoutesOf(seen) {
  return seen.map((entry) => {
    const path = entry.path ?? new URL(entry.url).pathname;
    const raw = entry.init?.body ?? entry.body;
    const text = typeof raw === 'string' ? raw : Buffer.isBuffer(raw) ? raw.toString('utf8') : undefined;
    if (path === DACS_SELLER_SESSION_PATHS.commands && text !== undefined) {
      try {
        const route = JSON.parse(text)?.body?.route;
        if (typeof route === 'string') return route;
      } catch { /* a body that is not a command is named by its path */ }
    }
    return SESSION_ROUTE_NAMES.get(path) ?? path;
  });
}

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
  const commitment = createDevnetNativeCommitmentCapability({ authority: COMMITMENT_AUTHORITY });
  const chain = { network: 'testnet', pinnedIdentity: IDENTITY, networkIdentity: async () => ({ identity: IDENTITY, mode: 'public-chain-read' }),
    getAddressBalance: async () => 10n ** 20n, getTransactionFees: async () => 1n, getAddressNonce: async () => 0, broadcasts: 0,
    observePassiveTransfer: async () => ({ status: 'not-found' }), broadcastTransaction: async () => { chain.broadcasts++; } };
  const verifier = { verify: async () => ({ transactable: true, payee: seller.address, price: { amount: '2.5', currency: 'DEM', amountOs: '2500000000' }, contentHash: contentHash(listing),
    anchor: { kind: 'storage-program', locator: 'TEST-locator' }, listing, checks: [], evidence: {} }) };
  // Every request this client sends to the host, with its path and request; the host's raw answers to the bootstrap and to the
  // context command. A session answer is signed in its own proof header, a command answer in the seller peer header.
  const sellerRequests = [], challengeAnswers = [], contextAnswers = [];
  const rawAnswer = async (response) => ({ status: response.status, signed: response.headers.has(DACS_SELLER_HTTP_HEADER) || response.headers.has(SESSION_ANSWER_HEADER),
    text: await response.clone().text() });
  const sellerClient = signedBuyerClient({ url: host.url, authentication: clientAuthFor(host),
    fetchImpl: async (url, init) => {
      sellerRequests.push({ path: new URL(url).pathname, init });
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
  const proof = await kitEndpointProof({ binding, local: currentLocal(), listingPin: host.listingPin, now: NOW });
  const approval = fixtureApproval({ db, binding });
  const sellerTransport = createSourceDemoSellerTransport({ authority: COMMITMENT_AUTHORITY,
    delegatedCommandsFor: () => ({ endpoint: listing.seller.publicEndpoint, approval }),
    sessionPolicyFor: () => ({ expiresAt: NOW + 1_800_000 }), endpointProofFor: () => proof, effectBoundary: requestBoundary(t, { binding, currentLocal }).boundary });
  // The service's own seller requests, answered by the host.
  const reachHost = async (url, init) => {
    const path = new URL(url).pathname;
    sellerRequests.push({ path, init });
    const response = await fetchAsHost()(url.replace(FIXTURE_ENDPOINT, host.url), init);
    const [route] = sellerRoutesOf([{ path, init }]);
    if (route === 'bootstrap' || path === DACS_SELLER_HTTP_PATHS.contextChallenge) challengeAnswers.push(await rawAnswer(response));
    if (route === DACS_SELLER_HTTP_PATHS.context) contextAnswers.push(await rawAnswer(response));
    return response;
  };
  const evidenceSource = createDevnetSettlementTransport({ boundary: readOnlyBoundary, journal: native.journal,
    settlementPublication: { policy: DEVNET_SETTLEMENT_POLICY, artifactKind: 'SettlementEvidence', phase: 'pay-dem', railId: 'demos-native:DEM', phaseIndex: 2, authority: COMMITMENT_AUTHORITY },
    expected: { network: 'testnet', chainIdentity: IDENTITY, pinVersion: 'TEST-pin', endpoint: native.source.pins.endpoint, transportAuthority: 'TEST-owner' },
    transportOwner: { getContext: unused('evidence context'), acquireConnectionFence: unused('evidence fence') } });
  // The service's discovery reads at the Listing's endpoint, answered by the host's own signed discovery route.
  const discovery = forwardDiscovery(t, (url, init) => fetchAsHost()(url.replace(FIXTURE_ENDPOINT, host.url), init));
  // The testnet host's per-write fee ceiling, passed explicitly to both factories.
  const feeCeilingOs = PAID_WRITE_FEE_CEILING_OS;
  // Prepare and the protocol's eligibility reads use the same trusted Listing verifier.
  const protocol = withSeller(reachHost, () => createProtocolPurchases({ db, ops, coordinates, store, admission, chain, feeCeilingOs, now, buyerAccess: { assertWallet() {} },
    receiptFeeCeilings: RECEIPT_FEE_CEILINGS, buyerMandateCapOs: MANDATE_CAP_OS, listingVerifier: verifier, service: { kind: 'fixed-text' },
    dacsProtocol: { walletAgreement: { sourceCapability: native.source, network: 'testnet', rpcUrl: native.source.pins.endpoint, journal: native.journal,
      // The stand-in bridge sends nothing, so no write of it can cost more than the limit.
      bridgeFor: () => ({ keepsFeeLimit: () => true }) },
      nativeSellerCommitment: commitment, nativeAgreementPayment: native.source, sellerTransport,
      nativePaymentEvidence: createNativePaymentEvidenceConsumer({ rpcUrl: native.source.pins.endpoint, sourceCapability: evidenceSource }),
      agreementContext } }));
  const service = createPurchaseService({ paymentInclusionMarginMs: 180_000, db, ops, coordinates, store, accounts: { listWallets: () => [{ address: buyer.address }] }, verifier, chain, protocol,
    challenges: {}, config: { demAmountEncoding: 'os-string', publicOrigin: 'https://portal.example.invalid' }, now, purposes: { APPROVE_PURCHASE: 'TEST-approve' }, feeCeilingOs, admission });
  const prepare = () => service.prepare({ accountId: ACCOUNT_ID, listingId: listing.listingId, version: listing.listingVersion, seller: seller.claim,
    idempotencyKey: IDEMPOTENCY_KEY, walletAddress: buyer.address, protocol: OFFLINE_AGREEMENT_MODE });
  return { service, ops, prepare, sellerRequests, challengeAnswers, contextAnswers, contextFailures, native, chain, discovery };
}

/**
 * Drives one purchase through the public service until a step fails: prepare, then the delegated start (the session begin and its
 * wallet-signed proof, which bootstraps the seller's challenge; the wallet-signed delegation; the identity presentation's acceptance;
 * the context commands) and the Agreement plan over that presentation. An earlier step that fails throws. Returns each step's answer, the retained state and the plan's failure, or null.
 * A change that moves the first failure later adds the next step here, with its counters, in the same change (K12, OP-11).
 */
export async function drivePurchase(world) {
  const { operation } = await world.prepare();
  const token = world.ops.handoffTokenFor(operation.id), request = { operationId: operation.id, token };
  const signText = (text) => `0x${buyer.signBytes(Buffer.from(text, 'utf8')).toString('hex')}`;
  const begin = await world.service.agreementBeginRequest({ ...request, address: buyer.address });
  await world.service.agreementBeginAccept({ ...request, buyerProofSignature: signText(begin.message) });
  const identity = await world.service.agreementIdentity({ ...request, address: buyer.address });
  const presentation = await world.service.agreementDelegation({ ...request, delegationSignature: signText(identity.delegation.message) });
  await world.service.agreementIdentityAccept({ ...request, presentationSignature: signText(presentation.message) });
  await world.service.agreementContextAccept(request);
  const failure = await world.service.agreementPlan({ ...request, signature: signText(presentation.message) })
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
const SELLER_ACCESS_MEMBERS = ['sellerEndpointProof', 'sellerRoute'], SELLER_ROUTE_MEMBERS = ['url', 'publicOrigin'];
const NO_SELLER_SIGNER = 'the buyer world has no seller signer';
// The world's private record: its buyer signer, approver expectations, seller requests, seller authority and wire context, dropped by close().
const worlds = new WeakMap();
const refuse = (message) => () => { throw new TypeError(message); };
// The global the stored-flow loader reads: when set, it is handed each seller client the client's protocol service builds.
const SELLER_CLIENT_TAP = Symbol.for('TEST-seller-client-tap');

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

/**
 * The `{ method, path, host }` of every request the host `started` receives from now on, read from the servers `captureServers` filled.
 * Each record's non-enumerable `body` is the exact request bytes, collected beside the host's own reader.
 */
export function recordHostRequests(created, started) {
  const port = Number(new URL(started.host.url).port), seen = [];
  created.find(({ server }) => server.address()?.port === port).server.on('request', (request) => {
    const chunks = [], record = { method: request.method, path: new URL(request.url, started.host.url).pathname, host: request.headers.host };
    // A request's bytes are read once, by the host's own handler. Attaching our listener when that handler asks for one keeps both
    // readers on the same flowing stream, so neither misses a chunk.
    const on = request.on;
    request.on = function handle(event, listener) {
      if (event === 'data') on.call(this, 'data', (chunk) => chunks.push(chunk));
      return on.call(this, event, listener);
    };
    Object.defineProperty(record, 'body', { enumerable: false, get: () => Buffer.concat(chunks) });
    seen.push(record);
  });
  return seen;
}

/**
 * The world's one way to the seller: `(url, init) => Response` for a URL under `fixture.sellerPublicEndpoint`, sent with the Listing's
 * public `Host` to the loopback host `node` started last or, for a world without `node`, to `sellerAccess.sellerRoute`. Throws a
 * TypeError before any connection for another target, a caller `Host` header, no route or a route serving another public origin; the
 * host's answer and any transport error return unchanged.
 */
export function reachSellerHost({ node, sellerAccess, fixture }) {
  const publicOrigin = new URL(fixture.sellerPublicEndpoint).origin, authority = new URL(fixture.sellerPublicEndpoint).host;
  return async (url, init) => {
    let target;
    try { target = new URL(url); } catch (cause) { throw new TypeError('seller request is not for the seller public endpoint', { cause }); }
    if (target.protocol !== 'https:' || target.username !== '' || target.password !== '' || target.origin !== publicOrigin) {
      throw new TypeError('seller request is not for the seller public endpoint');
    }
    if (new Headers(init?.headers).has('host')) throw new TypeError('seller request must not set Host');
    const route = (node ? node.sellerRoute : sellerAccess?.sellerRoute) ?? null;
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

// The one seller authority: a TEST-RUN- label as it is, or the token admitted for `binding` for the approved TP-1 label.
async function resolveSellerAuthority({ sellerAuthority, binding, currentLocal }) {
  if (TEST_RUN_LABEL.test(sellerAuthority)) return sellerAuthority;
  if (tp1AuthorityLabel(binding) !== APPROVED_TP1_SELLER_LABEL) throw new TypeError('composition binding differs from the approved record');
  return admitTp1Authority({ binding, currentLocal });
}

/**
 * The buyer's three seller capabilities, each built with its own entry of `authorities` and `parts.binding`: the commitment capability,
 * the seller transport over `parts.seller` and the settlement transport (the payment evidence source). Throws the
 * factory's refusal (authority_unbound for a TP-1 label string or a token of another binding) with no capability left open.
 */
export function sellerCapabilities(authorities, { binding, owner, journal, now, seller }) {
  const commitment = createDevnetNativeCommitmentCapability({ authority: authorities.commitment, binding });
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

/**
 * The frozen `{ admission, now }` the world gave its protocol factory: the same wrapper on each call, holding that exact admission
 * object and clock function, for checking a seller answer's wire signature as the buyer does. Throws `TypeError('the world is closed')`
 * for a closed world or any other value.
 */
export const worldWireContext = (world) => privateOf(world).wireContext;

/** Sends this process's own fetch to `node.fetch` for `node.endpoint` until the test ends, so a world opened without `node` reads it. */
export function fetchThroughNode(t, node) {
  const origin = new URL(node.endpoint).origin;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (new URL(url).origin !== origin) throw new TypeError('TEST fetch outside the fixture node');
    return node.fetch(url, init);
  });
}

/** Every seller request the world sent, in order: `{ path, url, init }`, with `status`, `signed` and `text` once answered. */
export const sellerRequestsOf = (world) => privateOf(world).sellerRequests;

/**
 * How the world's seller requests got their proofs: `discoveryReads`, the discovery GETs the client sent to the seller host, and
 * `endpointProofCalls`, the times the seller transport's `endpointProofFor` was asked. Throws `TypeError('the world is closed')` after close.
 */
export function proofReadsOf(world) {
  const { discovery, endpointProofCalls } = privateOf(world);
  return { discoveryReads: discovery.reads.length, endpointProofCalls: endpointProofCalls.count };
}

/** The world's saved purchase row `operationId`, as its own account reads it. */
export const savedOperation = (world, operationId) => world.ops.get(privateOf(world).accountId, operationId);

/** The protocol part of the purchase's public status, with its payment receipts. */
export const protocolStatus = (world, { operationId, token }) => world.service.status(privateOf(world).accountId, operationId, token).protocol;

/**
 * The one wallet call of a purchase's payment: the world's wallet asked `request`, and its answer returned. With no `options`
 * nothing else happens. With `{ operationId, hooks }` it writes an `approval-attempt` frame before the call and, only when the
 * wallet reports the send, calls `hooks.afterWalletReturned`, writes `approval-grant` then `send` and calls
 * `hooks.afterEventsWritten`. The three frames share `operationId`, the payload's canonical hash and one attempt id. A refused
 * or thrown answer writes nothing more: the refusal is returned and the error rethrown.
 */
export async function sendNativePayment(world, request, options) {
  if (options === undefined) return world.wallet.request(request);
  const { operationId, hooks = {} } = options;
  const requestHash = sha256Hex(canonicalize(request.params[0])), approvalAttemptId = randomUUID();
  const record = (kind) => world.events.append({ kind, operationId, requestHash, approvalAttemptId });
  record('approval-attempt');
  const answer = await world.wallet.request(request);
  if (answer?.success !== true) return answer;
  await hooks.afterWalletReturned?.();
  record('approval-grant');
  record('send');
  await hooks.afterEventsWritten?.();
  return answer;
}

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

// The seller access of a world without node: a proof function and a frozen `{ url, publicOrigin }` loopback HTTP route serving the
// Listing's public origin. Nothing is called or fetched here.
function checkSellerAccess(sellerAccess, node, fixture) {
  if (sellerAccess === undefined) return;
  if (node) throw new TypeError('sellerAccess is for a world without node');
  if (!hasExactFields(sellerAccess, SELLER_ACCESS_MEMBERS)) throw new TypeError('sellerAccess must have sellerEndpointProof and sellerRoute');
  if (typeof sellerAccess.sellerEndpointProof !== 'function') throw new TypeError('sellerAccess.sellerEndpointProof must be a function');
  const route = sellerAccess.sellerRoute;
  let url = null;
  try { url = new URL(route.url); } catch { /* refused below */ }
  if (!hasExactFields(route, SELLER_ROUTE_MEMBERS) || !Object.isFrozen(route) || typeof route.url !== 'string' || url?.protocol !== 'http:' || url.hostname !== '127.0.0.1'
    || url.port === '' || url.username !== '' || url.password !== '') throw new TypeError('sellerAccess.sellerRoute must be a loopback route');
  if (route.publicOrigin !== fixture.sellerPublicEndpoint) throw new TypeError('sellerAccess.sellerRoute.publicOrigin must match fixture.sellerPublicEndpoint');
}

function checkWorldInputs({ dbPath, journalPath, buyerEventsPath, fixture, now, node, buyerRpcEndpoint, sellerAuthority, onClose, sellerAccess, protocolFor }) {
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
  checkSellerAccess(sellerAccess, node, fixture);
  const label = checkSellerAuthority(sellerAuthority, node);
  if (typeof protocolFor !== 'function') throw new TypeError('protocolFor must be a function');
  return label;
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
    Object.assign(entry, { status: response.status, signed: response.headers.has(DACS_SELLER_HTTP_HEADER), text: await response.clone().text(), derived: response.headers.get('x-dacs-derived-request') });
    return response;
  };
}

// The stand-in connector with the two checks the real one runs right before the first byte of a request. It has no deadline: the
// seller answers in this process, however slow the disk is.
const guardedConnector = (fetchSeller) => ({ async send({ prepareTransmit, beforeTransmit, ...request }) {
  try { await prepareTransmit?.(); beforeTransmit?.(); } catch (cause) { throw new SellerHttpsConnectorError('prepare', 'other', 'the request was refused before its first byte', cause); }
  return connectorFromFetch(fetchSeller).send({ ...request, deadlineMs: undefined });
} });

/**
 * Opens the completed buyer world over `dbPath`, `journalPath` and `buyerEventsPath` (three absolute paths): the SQLite database, the
 * wallet journal, the buyer's node transport owner (over `node.fetch`, or the process's own fetch for `buyerRpcEndpoint`, an https root)
 * and the buyer's Node wallet composition from `fixture.buyerFixtureIdentity`, then the public protocol and purchase services over them.
 * `node` is a `sharedPurchaseNode()`; `sellerAuthority` is its seller's TEST-RUN- or approved TP-1 label; `onClose` (an array) receives
 * each object's name once its close ran; `chainFor(composition)` replaces the chain reader. A world without `node` reaches its seller
 * through `sellerAccess = { sellerEndpointProof, sellerRoute }`: the proof is made once at open, and seller requests go to the route.
 * Seller commands use the purchase's saved session capability and wallet delegation, including when its files are reopened.
 * With `guardedSeller: true` each seller request passes the client's own checks right before its first byte, as over the real connector.
 * `hostSession` (host-session.mjs) builds the binding, its authority and the purchase source the way a host does; the Node wallet then
 * only signs and sends. `protocolFor` (the public `createProtocolPurchases` by default) builds the protocol service from its options. Resolves `{ service,
 * protocol, ops, coordinates, wallet, journal, node, approver, events, close() }`. Malformed inputs throw a TypeError before anything
 * opens; a later failure closes what was opened, last to first, and rethrows its own error.
 */
export async function openCompletedBuyerWorld(options) {
  const { dbPath, journalPath, buyerEventsPath, fixture, now, node = null, buyerRpcEndpoint, transportAuthority = BUYER_TRANSPORT_AUTHORITY, journalIdentity, sellerRequestTimeoutMs, onClose, sellerAccess,
    chainFor = (composition) => composition.transport.chainReader(), protocolFor = createProtocolPurchases, guardedSeller = false, hostSession } = options;
  const label = checkWorldInputs({ ...options, node, protocolFor });
  const opened = [], sellerRequests = [];
  const register = (name, close) => opened.push({ name, close: async () => { try { await close(); } finally { onClose?.push(name); } } });
  let address = null;
  const { approver, expect } = createApprover(() => address);
  try {
    const db = openDatabase(dbPath);
    register('database', () => db.close());
    const journal = openDurableWalletJournal({ path: journalPath, mode: existsSync(journalPath) ? 'open' : 'create', ...(journalIdentity ? { identity: journalIdentity } : {}) });
    register('journal', () => journal.close());
    const owner = createNodeTransportOwner({ endpoint: buyerRpcEndpoint ?? node.endpoint, transportAuthority,
      chainIdentity: TP1_APPROVED_IDENTITY_RECORD.chainIdentity, ...(buyerRpcEndpoint ? {} : { fetchImpl: node.fetch }) });
    let evidenceSource = null;
    register('host', async () => { try { await evidenceSource?.close(); } finally { owner.close(); } });
    const store = createSqlitePurchaseStore();
    const ops = createPurchaseOperations({ db, store, handoffSecret: HANDOFF_SECRET, handoffTtlMs: HANDOFF_TTL_MS, now });
    const coordinates = createCoordinateStore({ db, now });
    const jobRow = db.prepare('SELECT account_id AS accountId, id FROM operations WHERE job_id = ?');
    const sources = { listings: { isRegistered: (claim) => claim === fixture.sellerClaim },
      purchases: { findByJobId: (jobId) => { const row = jobRow.get(jobId); return row ? ops.get(row.accountId, row.id) : null; } },
      participantImplementations: { entriesFor: (claim) => (claim === fixture.sellerClaim ? [enrolled(claim)] : []) } };
    const composition = await composeNodeWalletSession({ owner, journal, key: Uint8Array.from(fixture.buyerFixtureIdentity.mnemonic), approve: approver.approve, clock: { now },
      stopped: () => false, feeCeilingOs: PAID_WRITE_FEE_CEILING_OS, identityRecord: TP1_APPROVED_IDENTITY_RECORD, ...sources });
    register('wallet', () => composition.close());
    address = composition.wallet.getPublicAccount().address;
    const signer = await deriveBuyerSigner(fixture.buyerFixtureIdentity.mnemonic), walletClaim = claimForAddress(address);
    if (signer.claim !== walletClaim || fixture.buyerClaim !== walletClaim) throw new TypeError('the buyer signer is not the composition wallet');
    assertSourcePins(composition.transport, journal);
    const host = hostSession ? await hostSession({ owner, journal, buyer: walletClaim, sources, feeCeilingOs: PAID_WRITE_FEE_CEILING_OS }) : null;
    if (host) register('host session', host.close);
    const { binding } = host ?? composition, admission = { binding, currentLocal: owner.currentLocal }, source = host?.source ?? composition.transport;
    const authority = host?.authority ?? await resolveSellerAuthority({ sellerAuthority: label, binding, currentLocal: owner.currentLocal });
    const wireContext = Object.freeze({ admission, now });
    const chain = chainFor(composition);
    if (typeof chain?.getTransactionFees !== 'function') throw new TypeError('chainFor must return a chain reader');
    const receipts = buyerCommitmentReceipts({ sourceCapability: source, now, sellerClaim: fixture.sellerClaim, chainIdentity: binding.profile.chainIdentity });
    const endpointProof = sellerAccess ? sellerAccess.sellerEndpointProof : node?.sellerEndpointProof;
    const proof = typeof endpointProof === 'function' ? await endpointProof({ binding, local: owner.currentLocal(), listingPin: fixture.listingPin,
      publicEndpoint: fixture.sellerPublicEndpoint, now: now(), readCommitmentReceipt: receipts.reader }) : null;
    // A node whose seller has no endpoint signer can sign no discovery document, so no seller request of this world could be proved.
    if (node && proof === null) throw new TypeError(NO_SELLER_SIGNER);
    const endpointProofCalls = { count: 0 };
    // The seller derives signed requests from the purchase's delegated commands.
    const approval = fixtureApproval({ db, binding });
    const seller = { delegatedCommandsFor: () => ({ endpoint: fixture.sellerPublicEndpoint, approval }),
      sessionPolicyFor: () => ({ expiresAt: now() + SESSION_LIFETIME_MS }),
      endpointProofFor: (operation) => {
        endpointProofCalls.count++;
        if (proof === null) throw new TypeError('the buyer world has no seller signer');
        receipts.keep(operation);
        return proof;
      }, effectBoundary: composition.effectBoundary };
    const parts = { binding, owner, journal, now, seller };
    const built = sellerCapabilities({ settlement: authority, transport: authority, commitment: authority }, parts);
    evidenceSource = built.settlement;
    const nativePaymentEvidence = createNativePaymentEvidenceConsumer({ rpcUrl: owner.local.endpoint, sourceCapability: built.settlement, fetchImpl: owner.fetchImpl, now });
    const noSellerJournal = refuse('the buyer world has no seller delivery journal');
    const walletAgreement = { sourceCapability: source, network: composition.transport.pins.network, rpcUrl: owner.local.endpoint, journal,
      bridgeFor: () => createPurchaseWalletBridge({ walletFactory: () => ({ rpcUrl: owner.local.endpoint, network: composition.transport.pins.network, journal,
        sourceCapability: source, requestWallet: (walletOptions) => composition.walletFactory(walletOptions) }) }) };
    const fetchSeller = recordingSeller({ reach: reachSellerHost({ node, sellerAccess, fixture }), node, address: () => address, requests: sellerRequests });
    // Discovery reads at the fixture Listing's endpoint reach the seller host's own signed discovery route. The stand-in is taken
    // down with the world, but it is not one of the world's opened objects, so `onClose` does not name it. A world with no seller
    // signer refuses the read with that world's own error, as its first seller request would.
    const discovery = forwardDiscovery({ after: (close) => opened.push({ name: 'discovery', close }) }, proof === null ? refuse(NO_SELLER_SIGNER) : reachSellerHost({ node, sellerAccess, fixture }));
    const feeCeilingOs = PAID_WRITE_FEE_CEILING_OS, verifier = completedWorldVerifier(fixture);
    const protocol = withSeller(guardedSeller ? guardedConnector(fetchSeller) : fetchSeller, () => protocolFor({ db, ops, coordinates, store, admission, chain, feeCeilingOs, now, buyerAccess: { assertWallet() {} },
      receiptFeeCeilings: WORLD_RECEIPT_FEE_CEILINGS, buyerMandateCapOs: MANDATE_CAP_OS, listingVerifier: verifier, service: { kind: 'fixed-text' },
      dacsProtocol: { walletAgreement, nativeSellerCommitment: built.commitment, nativeAgreementPayment: source, sellerTransport: built.transport, nativePaymentEvidence,
        demDeliveryContext: createDemDeliveryContextRouteCaller({ authority: ROUTE_CONTEXT_AUTHORITY, binding }),
        nativeDemDelivery: createNativeDemDeliveryCapability({ authority: ROUTE_CONTEXT_AUTHORITY, binding, submit: noSellerJournal, reconcile: noSellerJournal, read: noSellerJournal, verifyReceipt: noSellerJournal }),
        ...(sellerRequestTimeoutMs === undefined ? {} : { sellerRequestTimeoutMs }) } }));
    const account = createLocalPurchaseAccount({ db, store, wallet: address, now });
    const challenges = createPurchaseChallenges({ db, store, origin: APPROVAL_ORIGIN, purpose: APPROVAL_PURPOSE, ttlMs: CHALLENGE_TTL_MS, now });
    const service = createPurchaseService({ paymentInclusionMarginMs: 180_000, db, ops, coordinates, store, accounts: account, verifier, chain, protocol, challenges,
      config: { demAmountEncoding: 'os-string', publicOrigin: APPROVAL_ORIGIN }, now, purposes: { APPROVE_PURCHASE: APPROVAL_PURPOSE }, feeCeilingOs, admission });
    node?.buyerEnrollment.entries.set(walletClaim, [enrolled(walletClaim)]);
    if (scanEvents(buyerEventsPath).corrupt) throw new TypeError(CORRUPT_EVENTS);
    const world = { service, protocol, ops, coordinates, wallet: composition.wallet, journal, node, approver, events: { append: (input) => appendEvent(buyerEventsPath, input) },
      guardPayment: (purchase, handoff) => guardPayment(world, purchase, handoff) };
    world.close = async () => {
      worlds.delete(world);
      receipts.clear();
      delete globalThis[SELLER_CLIENT_TAP];
      await disposeInReverse(opened);
    };
    worlds.set(world, { signer, address, accountId: account.accountId, fixture, expect, sellerRequests, discovery, endpointProofCalls, authority, binding, parts, built, wireContext,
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
export function signAsBuyer(world, text) {
  const own = privateOf(world);
  own.textSignatures = textSignaturesOf(world) + 1;
  return signedText(own.signer, text);
}

/** How many texts the buyer signed in `world` with `signAsBuyer`. Throws `TypeError('the world is closed')` after close. */
export const textSignaturesOf = (world) => privateOf(world).textSignatures ?? 0;

/** Prepares one purchase of the fixture Listing in the Agreement mode. Resolves `{ operationId, token, accountId, jobId, address }`. */
export async function prepareCompletedPurchase(world, idempotencyKey = PURCHASE_KEY) {
  const { accountId, address, fixture } = privateOf(world);
  const { operation } = await world.service.prepare({ accountId, listingId: fixture.listing.listingId, version: fixture.listing.listingVersion, seller: fixture.sellerClaim,
    idempotencyKey, walletAddress: address, protocol: OFFLINE_AGREEMENT_MODE });
  return { operationId: operation.id, token: world.ops.handoffTokenFor(operation.id), accountId, jobId: operation.terms.protocol.jobId, address };
}

/**
 * The first purchase steps through the public entries: prepare, the delegated session start (begin, delegation, identity and the
 * context commands), and the plan. `onPrepared({ operationId, token })`, when given, is called right after prepare. Resolves `{ operationId, token,
 * accountId, jobId, agreementHash, planned }`; throws the first step's refusal.
 */
export async function beginCompletedPurchase(world, { onPrepared, idempotencyKey } = {}) {
  const { operationId, token, accountId, jobId, address } = await prepareCompletedPurchase(world, idempotencyKey);
  const { service } = world, request = { operationId, token };
  onPrepared?.({ operationId, token });
  const begin = await service.agreementBeginRequest({ ...request, address });
  await service.agreementBeginAccept({ ...request, buyerProofSignature: signAsBuyer(world, begin.message) });
  const identity = await service.agreementIdentity({ ...request, address });
  const presentation = await service.agreementDelegation({ ...request, delegationSignature: signAsBuyer(world, identity.delegation.message) });
  await service.agreementIdentityAccept({ ...request, presentationSignature: signAsBuyer(world, presentation.message) });
  await service.agreementContextAccept(request);
  const planned = await service.agreementPlan({ ...request, signature: signAsBuyer(world, presentation.message) });
  return { operationId, token, accountId, jobId, agreementHash: planned.operation.state.protocol.planned.plan.agreementHash, planned };
}

/**
 * Signs and submits the planned Agreement of `purchase` (what `beginCompletedPurchase` resolved); the approver grants exactly its CREATE.
 * While the seller's commitment is still open the saved submission is resumed up to `rechecks` times.
 */
export async function submitCompletedAgreement(world, purchase, { rechecks = RECHECK_LIMIT } = {}) {
  const own = privateOf(world);
  own.expect(agreementCreate({ jobId: purchase.jobId, contentHash: purchase.agreementHash, wallet: own.address }));
  const request = { operationId: purchase.operationId, token: purchase.token };
  let result = await world.service.agreementSubmit({ ...request, agreementSignature: signAsBuyer(world, purchase.planned.request.agreementMessage) });
  // An anchored Agreement can still be waiting for the seller's commitment.
  // Resume the saved submission without another signature before asking to pay.
  for (let attempt = 0; attempt < rechecks && result.operation.status === 'agreement_pending'; attempt++) {
    const protocol = result.operation.state.protocol;
    if (protocol.stage !== 'agreement-anchored' || protocol.sellerSuspension || protocol.attempts.at(-1)?.outcome !== 'indeterminate') break;
    result = await world.service.agreementSubmit(request);
  }
  return result;
}

// The approval challenge, the handoff `approve` returns, the one-time wallet guard and its `guard-issue` frame, and the approver's
// expectation of exactly the handoff's payment. Resolves `{ handoff, preIssueStatus, preIssueStage }`; throws when the handoff is refused.
async function issueCompletedPayment(world, purchase, approved) {
  const own = privateOf(world);
  const { service } = world, request = { operationId: purchase.operationId, token: purchase.token };
  const challenge = approved ? null : await service.issueApprovalChallenge({ ...request, address: own.address });
  const handoff = approved ? await service.prepareHandoff(request) : await service.approve({ ...request, challengeId: challenge.challengeId, signature: signAsBuyer(world, challenge.message) });
  if (!handoff.payload) throw new Error(`the handoff was refused: ${handoff.refused ?? handoff.operation.status}`);
  return guardPayment(world, purchase, handoff);
}

// The caller can keep the original handoff across a restart and ask the reopened service for its guard.
async function guardPayment(world, purchase, handoff) {
  const own = privateOf(world);
  const { service, ops, coordinates } = world, request = { operationId: purchase.operationId, token: purchase.token };
  const saved = ops.get(own.accountId, purchase.operationId);
  await service.nativePaymentLane({ ...request, key: own.lane });
  const coords = coordinates.get(purchase.operationId);
  world.events.append({ kind: 'guard-issue', operationId: purchase.operationId, requestHash: sha256Hex(canonicalize(coords.payload)) });
  own.expect(nativePayment({ from: own.address, to: addressForClaim(own.fixture.sellerClaim), amountOs: coords.amountOs, nonce: handoff.payload.content.nonce }));
  return { handoff, preIssueStatus: saved.status, preIssueStage: saved.state.protocol.stage };
}

// One `sendNativePayment` of the issued handoff's payload with its three event frames; throws unless the wallet reports the send.
async function sendIssuedPayment(world, purchase, handoff, hooks) {
  const sent = await sendNativePayment(world, { method: 'sendTransaction', params: [handoff.payload] }, { operationId: purchase.operationId, hooks });
  if (sent?.success !== true) throw new Error(`the wallet did not send the payment: ${JSON.stringify(sent?.error ?? sent)}`);
  return sent;
}

/**
 * Approves `purchase` and pays it once: the approval challenge, the handoff `approve` returns, the one-time wallet guard (then one
 * `guard-issue` frame) and one `sendNativePayment` of the handoff's payload, which the approver grants exactly, with its
 * `approval-attempt`, `approval-grant` and `send` frames. `hooks` go to `sendNativePayment`. With `approved` its approval is signed already. Resolves `{ handoff, sent,
 * preIssueStatus, preIssueStage }`; throws when the handoff is refused or the wallet does not send.
 */
export async function payCompletedPurchase(world, purchase, { hooks, approved = false } = {}) {
  const issued = await issueCompletedPayment(world, purchase, approved);
  return { ...issued, sent: await sendIssuedPayment(world, purchase, issued.handoff, hooks) };
}

const deliveryReady = (operation) => operation?.status === 'settled_verified' && operation.state.protocol?.stage === 'delivery-ready';
// An answer whose call went through the seller claim: the payment verified and no recorded seller suspension stopped the continuation.
const madeSellerClaim = (operation) => operation?.status === 'settled_verified' && !operation.state.protocol?.sellerSuspension;

/** The `code` of the error `driveCompletedPurchase` throws, with `stopAfterFirstClaim`, after a first seller claim answer that did not deliver. */
export const FIRST_CLAIM_STOP_CODE = 'driver_stop_after_first_claim';

function checkDriveOptions({ until, stopAfterFirstClaim }) {
  if (until !== undefined && until !== 'handoff') throw new TypeError('until must be handoff');
  if (stopAfterFirstClaim !== undefined && typeof stopAfterFirstClaim !== 'boolean') throw new TypeError('stopAfterFirstClaim must be a boolean');
}

/**
 * Drives one purchase through the public entries to a verified Deliverable: `beginCompletedPurchase`, `submitCompletedAgreement`,
 * `payCompletedPurchase`, the wallet's report and the rechecks while the purchase is not yet at `delivery-ready`. Options:
 * `onPrepared` is called right after prepare with `{ operationId, token }`; `hooks` go to `sendNativePayment`; `until: 'handoff'`
 * stops once the guard is issued and its frame written, before the wallet call, and resolves `{ operationId, token, payload }`
 * (the payload `approve` returned); `stopAfterFirstClaim: true` throws an Error with code FIRST_CLAIM_STOP_CODE at the first answer
 * of the report or a recheck that went through the seller claim and did not deliver, with no further call. Throws a TypeError
 * for another `until` or a `stopAfterFirstClaim` that is not a boolean before any call, the first step's refusal, or when the
 * purchase stops short of a verified Deliverable at `delivery-ready`.
 */
export async function driveCompletedPurchase(world, options = {}) {
  checkDriveOptions(options);
  const { onPrepared, hooks, until, stopAfterFirstClaim = false } = options;
  const purchase = await beginCompletedPurchase(world, { onPrepared, idempotencyKey: options.idempotencyKey });
  await submitCompletedAgreement(world, purchase);
  const { operationId, token, accountId, jobId, agreementHash } = purchase, request = { operationId, token };
  const { handoff, preIssueStatus, preIssueStage } = await issueCompletedPayment(world, purchase);
  if (until === 'handoff') return { operationId, token, payload: handoff.payload };
  const sent = await sendIssuedPayment(world, purchase, handoff, hooks);
  let result = await world.service.reportWalletResult({ ...request, txHash: sent.data.hash });
  for (let attempt = 0; !deliveryReady(result.operation); attempt++) {
    if (stopAfterFirstClaim && madeSellerClaim(result.operation)) throw Object.assign(new Error('the driver stopped after its first seller claim answer'), { code: FIRST_CLAIM_STOP_CODE });
    if (attempt === RECHECK_LIMIT) break;
    result = await world.service.protocolRecheck(request);
  }
  if (!deliveryReady(result.operation)) throw new Error(`the purchase stopped at ${result.operation.status} / ${result.operation.state.protocol?.stage}`);
  return { operationId, token, jobId, agreementHash, ...paymentFacts(world, accountId, operationId), preIssueStatus, preIssueStage, checkpoint: 'delivery-ready' };
}

const READ_PATHS = new Set([DACS_SELLER_HTTP_PATHS.state, DACS_SELLER_HTTP_PATHS.bundleBuyerCopy]);

/**
 * Sends the committed purchase's two read routes on the seller client its own committed payment request uses, right before that
 * request is sent: `agreements/state` with the purchase's full transport identity, then `bundles/buyer-copy`. `onPrepared` is the
 * drive's option that names the purchase, and `beforeReads()` is awaited first. `beforePayment()`, when given, is awaited after
 * both reads settled and before the payment request is sent, so a test may move the clock back to its purchase time for delivery.
 * `settled` resolves `{ at, state, buyerCopy, requests, discoveryReads }` once both reads settled: `at` is the world clock when
 * they were sent, each read is `{ answer }` or `{ error }`, and `requests` (the world's recorded requests on the two read routes)
 * and `discoveryReads` (the discovery GETs) are those sent while the two reads ran. Only the first payment request sends them;
 * the world's close clears the tap.
 */
export function committedKitReads(world, { beforeReads, beforePayment }) {
  const own = privateOf(world), settle = (pending) => pending.then((answer) => ({ answer }), (error) => ({ error }));
  let operationId, fired = false, resolve;
  const settled = new Promise((done) => { resolve = done; });
  globalThis[SELLER_CLIENT_TAP] = (client) => {
    const { submitPayment } = client;
    client.submitPayment = async (body) => {
      if (!fired) {
        fired = true;
        await beforeReads();
        const row = world.ops.get(own.accountId, operationId), jobId = row.terms.protocol.jobId, at = own.parts.now();
        const readsBefore = own.discovery.reads.length, requestsBefore = own.sellerRequests.length;
        const state = await settle(client.agreementState({ jobId, buyer: own.fixture.buyerClaim, seller: row.terms.seller.claim, agreementHash: row.state.protocol.agreement.hash }));
        const buyerCopy = await settle(client.confirmBuyerCopy(jobId));
        await beforePayment?.();
        delete globalThis[SELLER_CLIENT_TAP];
        resolve({ at, state, buyerCopy, requests: own.sellerRequests.slice(requestsBefore).filter((entry) => READ_PATHS.has(sellerRoutesOf([entry])[0])), discoveryReads: own.discovery.reads.length - readsBefore });
      }
      return submitPayment(body);
    };
    return client;
  };
  return { onPrepared: ({ operationId: id }) => { operationId = id; }, settled };
}

/** A fresh private directory, removed when the test ends, and the three world paths in it. */
export function worldPaths(t) {
  const directory = mkdtempSync(join(tmpdir(), 'TEST-completed-world-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return { directory, dbPath: join(directory, 'purchases.sqlite'), journalPath: join(directory, 'wallet.sqlite'), buyerEventsPath: join(directory, 'events.bin') };
}

/**
 * A completed world over `node` (a fresh `sharedPurchaseNode({ clock })` by default, closed when the test ends) and the seller host it
 * starts with `changes`, on `clock` (`{ now() }`, the kit's NOW by default), which is also the world's clock and Date.now for the test,
 * since the client's portal capability reads the real clock. With `created` (what `captureServers(t)` returned before), `seen` records
 * the host's requests. `options` go to the world. Resolves `{ node, started, buyer, fixture, paths, world, seen }`; the world closes
 * when the test ends.
 */
export async function completedWorld(t, { clock = { now: () => NOW }, node = sharedPurchaseNode({ clock }), changes, created, ...options } = {}) {
  t.mock.method(Date, 'now', () => clock.now());
  t.after(() => node.close());
  const started = await node.startSellerHost(t, changes);
  const seen = created ? recordHostRequests(created, started) : null;
  const buyer = await completedWorldBuyer(), fixture = completedWorldFixture(started, buyer), paths = worldPaths(t);
  const world = await openCompletedBuyerWorld({ ...paths, fixture, now: () => clock.now(), node, ...options });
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

// The payment child: a second buyer process that makes only the wallet call of a purchase the parent drove to its handoff.
const INIT_MEMBERS = 'buyerEventsPath,buyerRpcEndpoint,dbPath,fixture,journalPath,now,operationId,payload,sellerAuthority,shape';
const INIT_STRINGS = ['dbPath', 'journalPath', 'buyerEventsPath', 'buyerRpcEndpoint', 'sellerAuthority', 'operationId', 'shape'];
const CHILD_HOOKS = ['afterWalletReturned', 'afterEventsWritten'];
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const parseLine = (line) => { try { return JSON.parse(line); } catch { return null; } };

// Why the child refuses `init`, or null: exactly the ten members with their types, `shape` as canonical JSON bytes, and a
// `payload` whose canonical hash is the requestHash of the one guard-issue frame of `operationId`.
function initRefusal(init) {
  if (!isPlainObject(init) || Object.keys(init).sort().join() !== INIT_MEMBERS) return 'init must hold exactly the child members';
  if (INIT_STRINGS.some((name) => typeof init[name] !== 'string') || !Number.isSafeInteger(init.now) || !isPlainObject(init.fixture) || !isPlainObject(init.payload)) {
    return 'an init member has the wrong type';
  }
  const shape = parseLine(init.shape);
  if (!isPlainObject(shape) || canonicalize(shape) !== init.shape) return 'shape is not canonical JSON';
  const guards = readBuyerEvents(init.buyerEventsPath).filter((frame) => frame.kind === 'guard-issue' && frame.operationId === init.operationId);
  if (guards.length !== 1 || guards[0].requestHash !== sha256Hex(canonicalize(init.payload))) return 'payload is not the guarded payload';
  return null;
}

// Pins this process's whole JS clock to `now`: Date.now and a Date made with no arguments. The journal stamps its lock rows with
// `new Date()`, and the parent reads them on the same pinned clock, so a lock this process leaves when it is killed is proven
// acquired in the past and can be taken over.
function pinClock(now) {
  const RealDate = globalThis.Date;
  globalThis.Date = class extends RealDate {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  };
}

// The child's stdin: its first line, then each `go` and `seen` request as it comes (`seen` is answered at once by `answerSeen`).
function childLines(input, answerSeen) {
  const lines = createInterface({ input });
  let count = 0, takeInit, takeGo;
  const init = new Promise((resolve) => { takeInit = resolve; }), go = new Promise((resolve) => { takeGo = resolve; });
  lines.on('line', (line) => {
    if (count++ === 0) return takeInit(parseLine(line));
    const message = parseLine(line);
    if (message?.type === 'seen') answerSeen();
    if (message?.type === 'go') takeGo(message);
  });
  lines.on('close', () => { takeInit(null); takeGo(null); });
  return { init, go, close: () => lines.close() };
}

/**
 * The payment child's program, run by the entry string `crashCut` starts. `input` gives one JSON `init` line (`dbPath`,
 * `journalPath`, `buyerEventsPath`, `buyerRpcEndpoint`, `now`, `sellerAuthority`, the serialisable `fixture` members,
 * `operationId`, `payload` and `shape`), then `{ type: 'go', stopAt }` and any `{ type: 'seen' }`. It checks `init` before
 * anything opens, pins the JS clock to `now`, opens the world over the three paths through `buyerRpcEndpoint` with no node (so no
 * seller route or signer), registers `shape` as the approver's only expectation, reports `ready`, and on `go` makes the one
 * `sendNativePayment` of `payload`. Each hook reports itself and blocks when it is `stopAt`. `output` gets one JSON line per
 * report: `ready`, `hook`, `seen` (the approver's `seen` and `contents`), then, after the world closed, `returned` with the hash
 * or `refused` with the wallet's code, each with the approver's record. Resolves 0 after that report and 2 for a refused `init`
 * (reported as `init-refused` with its reason), with nothing opened or written.
 */
export async function runPaymentChild(input, output) {
  const say = (value) => output.write(`${JSON.stringify(value)}\n`);
  let world = null;
  const lines = childLines(input, () => say({ type: 'seen', seen: world?.approver.seen ?? [], contents: world?.approver.contents ?? [] }));
  try {
    const init = await lines.init, refusal = initRefusal(init);
    if (refusal) return (say({ type: 'init-refused', reason: refusal }), 2);
    const buyer = await completedWorldBuyer();
    if (buyer.buyerClaim !== init.fixture.buyerClaim) return (say({ type: 'init-refused', reason: 'fixture.buyerClaim is not the child buyer' }), 2);
    const { now, operationId, payload } = init;
    pinClock(now);
    const fixture = { ...init.fixture, buyerFixtureIdentity: buyer.buyerFixtureIdentity, profileBinding: buyer.profileBinding, currentLocal: buyer.currentLocal, fetchAsHost };
    world = await openCompletedBuyerWorld({ dbPath: init.dbPath, journalPath: init.journalPath, buyerEventsPath: init.buyerEventsPath, fixture, now: () => now,
      buyerRpcEndpoint: init.buyerRpcEndpoint, sellerAuthority: init.sellerAuthority });
    privateOf(world).expect(nativePayment(JSON.parse(init.shape)));
    say({ type: 'ready' });
    const go = await lines.go;
    if (go === null) return 2;
    const hook = (name) => async () => { say({ type: 'hook', name }); if (name === go.stopAt) await new Promise(() => { /* held until the parent kills the child */ }); };
    const hooks = Object.fromEntries(CHILD_HOOKS.map((name) => [name, hook(name)]));
    let outcome;
    try {
      const answer = await sendNativePayment(world, { method: 'sendTransaction', params: [payload] }, { operationId, hooks });
      outcome = answer?.success === true ? { type: 'returned', hash: answer.data.hash } : { type: 'refused', code: answer?.error?.code ?? null };
    } catch (error) { outcome = { type: 'refused', code: error?.code ?? null }; }
    await world.close();
    say({ ...outcome, seen: world.approver.seen, contents: world.approver.contents });
    return 0;
  } finally {
    lines.close();
    await world?.close();
  }
}

const CHILD_LOADER_OPTION = `--import=${new URL('./test-loader.mjs', import.meta.url).href}`;
const CHILD_ENTRY = `import { runPaymentChild } from ${JSON.stringify(import.meta.url)};\nprocess.exit(await runPaymentChild(process.stdin, process.stdout));`;
const CHILD_FINAL = new Set(['returned', 'refused', 'init-refused']);
const LEAF_LIFETIME_MS = 3_600_000;

// Starts the payment child with `env`: `messages` collects its stdout lines, `waitFor(wanted, from)` resolves the first message at
// or after index `from` whose type is `wanted` (or that the function `wanted` accepts), null once the child ended without one;
// `send` writes a line and `kill` ends the child with SIGKILL.
function startPaymentChild(env) {
  const child = spawn(process.execPath, [CHILD_LOADER_OPTION, '--input-type=module', '--eval', CHILD_ENTRY], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const messages = [], waiters = [];
  let stderr = '', ended = false;
  const matches = (message, wanted) => (typeof wanted === 'function' ? wanted(message) : message.type === wanted);
  const settle = () => {
    for (const waiter of waiters.splice(0)) {
      const found = messages.slice(waiter.from).find((message) => matches(message, waiter.wanted));
      if (found || ended) waiter.resolve(found ?? null);
      else waiters.push(waiter);
    }
  };
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  createInterface({ input: child.stdout }).on('line', (line) => { messages.push(parseLine(line) ?? { type: 'unreadable', line }); settle(); });
  const exited = new Promise((resolve) => child.on('close', (code, signal) => { ended = true; settle(); resolve({ code, signal, stderr }); }));
  const waitFor = (wanted, from = 0) => new Promise((resolve) => { waiters.push({ wanted, from, resolve }); settle(); });
  const kill = () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); return exited; };
  return { messages, waitFor, exited, kill, send: (value) => child.stdin.write(`${typeof value === 'string' ? value : JSON.stringify(value)}\n`) };
}

// Asks the child for its approver record and resolves the answer (null when the child has ended).
async function childApprover(child) {
  const from = child.messages.length;
  child.send({ type: 'seen' });
  return child.waitFor('seen', from);
}

// Lets this process's own fetch trust the test CA until the test ends, as the child trusts it through NODE_EXTRA_CA_CERTS.
function trustTestCa(t, ca) {
  const previous = tls.getCACertificates('default');
  tls.setDefaultCACertificates([...previous, ca]);
  t.after(() => tls.setDefaultCACertificates(previous));
}

/**
 * One crash cut of a purchase's payment, with the payment in a child process and every seller step in this one. Both processes
 * read the shared node through one loopback HTTPS proxy, so the journal rows the child binds to that root are read back through it.
 * The parent drives a completed world over a fresh shared node to its handoff (`until: 'handoff'`) and closes it; a child started
 * with the test CA opens the world through the proxy with no node and makes only the wallet call. `cut` names where it stops:
 * `hold` (`{ method, phase }`, a proxy hold armed before `go`) or `stopAt` (a hook name); with neither the call runs to its end. At
 * the cut the child's approver record is read and the child is killed. `overrides` (an object, or a function of the `init` line
 * returning one) replaces named members of the child's `init` line, and a `null` value removes the member. Resolves `{ node,
 * fixture, paths, operationId, token, payload, before, proxy, childRequests, reached, held, approverAtCut, broadcastsAtCut,
 * messages, exit, reopen }`: `before` is the node's snapshot taken just before the purchase, `childRequests` the proxy requests
 * from the child's start to its end, `reached` 'held', 'hook', the child's final report type or 'exit', and `reopen()` opens the
 * world again over the node, the proxy and the same paths, closed when the test ends. Needs `tls.setDefaultCACertificates`.
 */
export async function crashCut(t, cut = {}, overrides = {}) {
  // Both TLS ends check the leaf against the real clock, which a pinned Date.now does not show.
  const realNow = Math.round(performance.timeOrigin + performance.now()), caDirectory = worldPaths(t).directory;
  const pki = createLoopbackTestCa(caDirectory), caPath = join(caDirectory, 'ca.pem');
  const leaf = pki.issue(realNow + LEAF_LIFETIME_MS, { startMs: realNow - LEAF_LIFETIME_MS });
  writeFileSync(caPath, pki.ca, { mode: 0o600 });
  trustTestCa(t, pki.ca);
  const node = sharedPurchaseNode(), proxy = await startBuyerRpcProxy({ nodeFetch: node.fetch, key: leaf.key, cert: leaf.cert });
  t.after(() => proxy.close());
  const { fixture, paths, world: driving } = await completedWorld(t, { node, buyerRpcEndpoint: proxy.endpoint });
  const { dbPath, journalPath, buyerEventsPath } = paths;
  const address = driving.wallet.getPublicAccount().address, before = node.snapshot();
  const { operationId, token, payload } = await driveCompletedPurchase(driving, { until: 'handoff' });
  await driving.close();
  const childFrom = proxy.requests.length;
  const nodeOptions = (process.env.NODE_OPTIONS ?? '').split(' ').filter((option) => option && option !== CHILD_LOADER_OPTION).join(' ');
  const child = startPaymentChild({ ...process.env, NODE_OPTIONS: nodeOptions, NODE_EXTRA_CA_CERTS: caPath });
  t.after(() => child.kill());
  const { listing, listingPin, sellerClaim, sellerPublicEndpoint, buyerClaim } = fixture;
  const shape = canonicalize({ action: 'native DEM transfer', from: address, to: payload.content.to, amountOs: payload.content.amount, nonce: payload.content.nonce });
  const init = { dbPath, journalPath, buyerEventsPath, buyerRpcEndpoint: proxy.endpoint, now: NOW, sellerAuthority: node.sellerAuthority,
    fixture: { listing, listingPin, sellerClaim, sellerPublicEndpoint, buyerClaim }, operationId, payload, shape };
  for (const [name, value] of Object.entries(typeof overrides === 'function' ? overrides(init) : overrides)) {
    if (value === null) delete init[name];
    else init[name] = value;
  }
  child.send(init);
  let reached, held = null, approverAtCut = null;
  if (await child.waitFor('ready')) {
    const holding = cut.hold ? proxy.hold(cut.hold).then((report) => { held = report; return 'held'; }) : new Promise(() => { /* no hold */ });
    const hooked = cut.stopAt ? child.waitFor((message) => message.type === 'hook' && message.name === cut.stopAt).then((message) => (message ? 'hook' : 'exit'))
      : new Promise(() => { /* no hook stop */ });
    child.send({ type: 'go', stopAt: cut.stopAt ?? null });
    const ended = child.exited.then(() => child.messages.find((message) => CHILD_FINAL.has(message?.type))?.type ?? 'exit');
    reached = await Promise.race([holding, hooked, ended]);
    if (reached === 'held' || reached === 'hook') approverAtCut = await childApprover(child);
  } else reached = child.messages.find((message) => CHILD_FINAL.has(message?.type))?.type ?? 'exit';
  const broadcastsAtCut = node.broadcasts.length;
  if (reached !== 'held' && reached !== 'hook') await child.exited;
  const exit = await child.kill(), childRequests = proxy.requests.slice(childFrom);
  const reopen = async () => {
    const world = await openCompletedBuyerWorld({ dbPath, journalPath, buyerEventsPath, fixture, now: () => NOW, node, buyerRpcEndpoint: proxy.endpoint });
    t.after(() => world.close());
    return world;
  };
  return { node, fixture, paths, operationId, token, payload, before, proxy, childRequests, reached, held, approverAtCut, broadcastsAtCut, messages: child.messages, exit, reopen };
}
