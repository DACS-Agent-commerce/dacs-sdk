// A buyer of the real delegated seller host: the public purchase service and protocol over a durable purchase store, a seller
// transport whose delegated resolver names the Listing's endpoint, and the real pinned HTTPS connector, which reaches the host
// through a loopback TLS front. The buyer and the seller share one clock. The front counts each request by path and can lose a
// request or its answer, or answer in place of the host.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contentHash } from '@kynesyslabs/dacs';
import { TP1_APPROVED_IDENTITY_RECORD, bindTp1Profile } from '@kynesyslabs/dacs/wire';
import { setPurchaseAdmission } from './wire-client-fixture.mjs';
import { withSeller } from './seller-stand-in.mjs';
import { answerDiscovery } from './discovery-connector-loader.mjs';

// Everything that loads client or seller source comes after the admission hook and the stored-flow loader above.
const { openDatabase } = await import('./purchase-integrity-database.mjs');
const { createOperationStore } = await import('./purchase-integrity-operations.mjs');
const { passiveNativeWorld, IDENTITY } = await import('./passive-native-world.mjs');
const { requestBoundary } = await import('./request-boundary.mjs');
const { startHttpsSeller } = await import('./seller-https-rig.mjs');
const { paidDelegatedHostWorld } = await import('../../../dacs-seller/test/helpers/delegated-host.mjs');
const { jobOf } = await import('../../../dacs-seller/test/helpers/delegated-session-routes-world.mjs');
const { fetchAsHost } = await import('../../../dacs-seller/test/helpers/listener-host.mjs');
const { TEST_CONNECTION, authorityReader } = await import('../../../dacs-seller/test/helpers/wire-authority-fixture.mjs');
const { purchaseSupport } = await import('../../../dacs-seller/src/dacs/listing.mjs');
const { listingPin } = await import('../../../dacs-seller/src/dacs/purchase-protocol.mjs');
const { createCoordinateStore, createDemDeliveryContextRouteCaller, createProtocolPurchases, createPurchaseService, createSourceDemoSellerTransport, createSqlitePurchaseStore,
  OperationError, PAID_WRITE_FEE_CEILING_OS } = await import('../../src/index.mjs');
const { createProtocolPurchases: createInternalProtocolPurchases, OFFLINE_AGREEMENT_PROFILE } = await import('../../src/dacs/protocol-purchases.mjs');
const { createSellerHttpsConnector } = await import('../../src/dacs/seller-https-connector.mjs');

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
const ANSWER_HEADERS = ['content-type', 'x-dacs-session-answer'];
// A session claim of the right form for the counting signer double; nothing ever signs with it.
const SIGNER_CLAIM = `did:demos:agent:${'d'.repeat(64)}`;

/**
 * The world. `resolvers` is `'both'` (delegated resolver and a counting session signer double), `'delegated-only'` or `'none'`.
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
 * - `beforeConnect(hook)`: `hook()` runs once inside the connector's address lookup, after the request is reserved and before it is sent;
 * - `setEndpoint(resolve)`: `delegatedCommandsFor` answers `resolve(operation)` from now on;
 * - `setLocal(local)`, `setBuyerAccessClosed(on)`, `setStopped(on)`, `advanceBoth(ms)` (both clocks), `now()`, `signerCalls()`, `host`
 *   (the paid delegated host world) and `post(path, body)` (a raw POST of the canonical body to the host).
 */
export async function delegatedBuyerWorld(t, { resolvers = 'both' } = {}) {
  setPurchaseAdmission('testnet-tp1');
  t.after(() => setPurchaseAdmission('held'));
  const host = await paidDelegatedHostWorld(t), { native } = host, { listing, buyerKey } = native;
  const endpoint = listing.seller.publicEndpoint, sellerHost = new URL(endpoint).hostname, seller = listing.seller.identity.presentedBy;
  const binding = await bindTp1Profile({ record: TP1_APPROVED_IDENTITY_RECORD, local: { ...TEST_CONNECTION }, readAuthority: authorityReader() });
  const support = purchaseSupport(listing), listingPinOf = listingPin(listing);
  // The Listing verifier the purchase factory reads before a new purchase's first signature is the world's chain Listing.
  const listingVerifier = { verify: async () => ({ transactable: true, checks: [], listing }) };
  // Start reads the seller's signed discovery document at the Listing's endpoint; this world's host serves it.
  answerDiscovery(t, { binding, local: { ...TEST_CONNECTION }, signer: { claim: seller, sign: native.sellerKey.signBytes }, listingPin: listingPinOf, publicEndpoint: endpoint, now: () => native.clock() });
  let local = { ...TEST_CONNECTION }, closed = false, stopped = false, signed = 0, signerCalls = 0, jobs = FIRST_JOB;
  const admission = { binding, currentLocal: () => ({ ...local }) };
  const now = () => native.clock();

  // The front: each request goes to the running host as the seller's own listener receives it, unless a gate takes it.
  const forward = fetchAsHost({ authority: new URL(endpoint).host }), gates = new Map();
  const hostAnswer = async (record) => {
    const reply = await forward(`${native.host().url}${record.path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: record.body });
    return { status: reply.status, headers: Object.fromEntries(ANSWER_HEADERS.filter((name) => reply.headers.has(name)).map((name) => [name, reply.headers.get(name)])),
      body: Buffer.from(await reply.arrayBuffer()) };
  };
  const relay = async (res, record) => {
    const gate = gates.get(record.path);
    gates.delete(record.path);
    if (gate === 'lose-request') return res.socket.destroy();
    if (gate === 'unsigned-refusal') {
      return res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'seller_session_presentation_invalid', message: 'TEST the presentation names another nonce' }));
    }
    const answer = await hostAnswer(record);
    if (gate === 'lose-answer') return res.socket.destroy();
    res.writeHead(answer.status, answer.headers).end(answer.body);
  };
  const tls = await startHttpsSeller(t, (_req, res, record) => { relay(res, record).catch(() => res.destroy()); }, { host: sellerHost });
  const port = Number(new URL(tls.origin).port);
  let connectHook = null;
  const connector = createSellerHttpsConnector({
    resolveHost: async (...args) => { const hook = connectHook; connectHook = null; await hook?.(); return tls.resolveHost(...args); },
    request: (options, callback) => tls.request({ ...options, port, servername: sellerHost }, callback) });

  // The transport: the delegated resolver names the Listing's endpoint; the signer double only counts.
  let resolveEndpoint = () => ({ endpoint });
  const sessionSignerFor = () => { signerCalls++; return { claim: SIGNER_CLAIM, sign() { throw new Error('TEST the session signer double never signs'); } }; };
  const delegatedCommandsFor = (operation) => resolveEndpoint(operation);
  const optional = { both: { sessionSignerFor, delegatedCommandsFor }, 'delegated-only': { delegatedCommandsFor }, none: {} }[resolvers];
  const transport = createSourceDemoSellerTransport({ authority: 'TEST-delegated-buyer', ...optional, sessionPolicyFor: () => ({ expiresAt: now() + SESSION_LIFETIME_MS }),
    endpointProofFor: () => ({ payload: { seller } }), effectBoundary: requestBoundary(t, admission).boundary });
  const source = passiveNativeWorld();
  const chain = { network: 'testnet', pinnedIdentity: IDENTITY, networkIdentity: async () => ({ identity: IDENTITY, mode: 'public-chain-read' }),
    getAddressBalance: async () => 10n ** 20n, getTransactionFees: async () => 1n, getAddressNonce: async () => 0 };
  const buyerAccess = { assertWallet() { if (closed) throw new OperationError('buyer_access_closed', 'TEST buyer access is closed'); } };
  const dacsProtocol = { walletAgreement: { sourceCapability: source.source, network: 'testnet', rpcUrl: source.source.pins.endpoint, journal: source.journal, bridgeFor: () => ({}) },
    sellerTransport: transport, demDeliveryContext: createDemDeliveryContextRouteCaller({ authority: 'TEST-delegated-buyer-context' }) };
  const isStopped = () => stopped;

  // The store: one file, opened again by each restart; the operation store's reads and writes are counted.
  const dir = mkdtempSync(join(tmpdir(), 'TEST-delegated-buyer-')), file = join(dir, 'state.sqlite'), connections = [], calls = { reads: 0, writes: 0 };
  const counted = (ops) => ({ ...ops, get: (...args) => { calls.reads++; return ops.get(...args); }, getByHandoff: (...args) => { calls.reads++; return ops.getByHandoff(...args); },
    ...Object.fromEntries(['transition', 'record', 'appendEvent'].map((name) => [name, (...args) => { calls.writes++; return ops[name](...args); }])) });
  const open = () => {
    const db = openDatabase(file), store = createSqlitePurchaseStore(), raw = createOperationStore({ db, handoffSecret: HANDOFF_SECRET, now }), ops = counted(raw);
    connections.push(db);
    const coordinates = createCoordinateStore({ db, now });
    const options = { db, ops, coordinates, store, admission, stopped: isStopped, chain, feeCeilingOs: PAID_WRITE_FEE_CEILING_OS, now, buyerAccess, dacsProtocol,
      listingVerifier, service: { kind: 'fixed-text' } };
    const { protocol, internalProtocol } = withSeller(connector, () => ({ protocol: createProtocolPurchases(options), internalProtocol: createInternalProtocolPurchases(options) }));
    const service = createPurchaseService({ db, ops, coordinates, store, accounts: { listWallets: () => [{ address: buyerKey.address }] }, chain, protocol, admission,
      verifier: { verify: async () => { throw new Error('TEST no Listing is verified'); } }, challenges: { issue: () => { throw new Error('TEST no approval challenge'); } },
      config: { demAmountEncoding: 'os-string', publicOrigin: 'https://portal.example.invalid', purchaseLimits: PURCHASE_LIMITS }, now, purposes: { APPROVE_PURCHASE: 'TEST-approve' }, stopped: isStopped,
      feeCeilingOs: PAID_WRITE_FEE_CEILING_OS });
    return { db, raw, service, protocol, internalProtocol };
  };
  let current = open();
  t.after(() => {
    for (const db of connections) try { db.close(); } catch { /* already closed by a restart */ }
    rmSync(dir, { recursive: true, force: true });
  });
  current.db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run(ACCOUNT_ID, 'TEST', ACCOUNT_ID, new Date(now()).toISOString());

  const purchase = ({ agreementContext } = {}) => {
    const jobId = jobOf(jobs++);
    const terms = { buyer: { wallet: buyerKey.address }, seller: { claim: seller, payee: support.payee }, listing: listingPin(listing), price: { ...support.price },
      rail: 'demos-native:DEM', domain: DOMAIN, protocol: { jobId, profile: OFFLINE_AGREEMENT_PROFILE, sellerAgent: endpoint, wireProfile: binding.profile,
        sellerTransport: transport.declaration, ...(agreementContext ? { agreementContext } : {}) } };
    // The service also reads purchase and handoff expiry against the wall clock, which the host world's fixed clock does not follow.
    const later = (ms) => new Date(Math.max(Date.now(), now()) + ms).toISOString();
    const { operation } = current.raw.createIdempotent({ accountId: ACCOUNT_ID, kind: 'purchase', idempotencyKey: `TEST-${jobId}`, request: {}, status: 'agreement_pending', terms,
      termsHash: contentHash(terms), state: { protocol: { stage: 'identity', listing, attempts: [] } }, expiresAt: later(PURCHASE_WINDOW_MS) });
    current.db.prepare('UPDATE operations SET handoff_expires_at = ? WHERE id = ?').run(later(HANDOFF_TTL_MS), operation.id);
    const token = current.raw.handoffTokenFor(operation.id);
    return { id: operation.id, jobId, token, call: (method, args = {}) => current.service[method]({ operationId: operation.id, token, ...args }) };
  };
  const stored = (id) => current.raw.get(ACCOUNT_ID, id);
  return {
    get service() { return current.service; },
    get protocol() { return current.protocol; },
    get internalProtocol() { return current.internalProtocol; },
    purchase, stored, host, now, address: buyerKey.address,
    records: (id) => Object.entries(stored(id).state.protocol.sellerRequests ?? {}).filter(([key]) => key.startsWith('session:')),
    storeCalls: () => ({ ...calls }),
    seedProtocol: (id, patch) => {
      const row = stored(id);
      current.raw.transition(id, row.status, row.status, { state: { protocol: { ...row.state.protocol, ...patch } }, event: 'TEST-seeded', data: {} });
    },
    sent: (path) => tls.seen.requests.filter((request) => request.path === path),
    signatures: () => signed,
    signerCalls: () => signerCalls,
    walletSign: (message) => { signed++; return buyerKey.signBytes(Buffer.from(message, 'utf8')).toString('base64url'); },
    gate: (path, kind) => gates.set(path, kind),
    beforeConnect: (hook) => { connectHook = hook; },
    setEndpoint: (resolve) => { resolveEndpoint = resolve; },
    setLocal: (next) => { local = { ...next }; },
    setBuyerAccessClosed: (on) => { closed = on; },
    setStopped: (on) => { stopped = on; },
    advanceBoth: (ms) => host.advance(ms),
    restart: () => { current.db.close(); current = open(); },
    post: (path, body) => fetchAsHost({ authority: new URL(endpoint).host })(`${native.host().url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body }),
  };
}
