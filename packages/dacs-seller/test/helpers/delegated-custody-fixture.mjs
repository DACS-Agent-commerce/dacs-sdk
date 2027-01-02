import { onWindowDeployment } from './order-deployment.mjs';
// Test worlds for the seller's delegated session key custody: an isolated custody over a real state lock and transport store, a
// real host whose custody the test captures through a source rewrite of host.mjs, a counter of random draws, and the buyer-side
// check that a delegated signature opens as the wire opens a request.
import crypto from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_DOMAINS, TP1_APPROVED_IDENTITY_RECORD, bindTp1Profile, openWireEnvelope, wireEnvelopeSigningBytes } from '@kynesyslabs/dacs/wire';
import { openDelegatedCustody } from '../../src/dacs/seller-delegated-keys.mjs';
import { acquireSellerStateLock } from '../../src/devnet-demo/seller-state-lock.mjs';
import { KIT_TP1_VET_MODE } from './seller-vet-mode.mjs';
import { createSellerTransportStore } from './bound-transport-store.mjs';
import { commitmentFixture, paymentEvidenceFor, withoutPaymentEvidence } from './commitment-fixture.mjs';
import { hostAuthority } from './kit-wallet-session.mjs';
import { proxyListener } from './listener-host.mjs';
import { privateModule, privateModuleUrl } from './private-module.mjs';
import { NOW, buyer, seller } from './protocol-fixture.mjs';
import { FIXTURE_PROFILE, TEST_CONNECTION, authorityReader } from './wire-authority-fixture.mjs';
import { FIXTURE_ENDPOINT } from './wire-buyer.mjs';

export { NOW, buyer, seller };
export const KEY = Buffer.alloc(32, 0x5a);
export const OTHER_KEY = Buffer.alloc(32, 0x33);
export const PIN = Object.freeze({ listingId: 'TEST-delegated-listing', version: 1, contentHash: sha256Hex('TEST delegated listing') });
export const LIFETIME_MS = 600000;
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
/** The `n`th canonical test job ID, in ascending order. */
export const jobOf = (n) => `01J8N4YV7YVYQ4DB7M8T4C${[3, 2, 1, 0].map((shift) => CROCKFORD[(n >> (shift * 5)) & 31]).join('')}`;
export const privateDirectory = (t) => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-delegated-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
};
export const transportPath = (dataDirectory) => join(dataDirectory, 'transport', 'transport.sqlite');
/** Every key row, read through a separate connection. */
export const keyRows = (path) => withDatabase(path, (db) => db.prepare('SELECT * FROM seller_delegated_keys ORDER BY jobId').all());
/** Every report row, read through a separate connection. */
export const reportRows = (path) => withDatabase(path, (db) => db.prepare('SELECT * FROM seller_delegated_retirement_reports ORDER BY jobId').all());
export function withDatabase(path, work) {
  const db = new Database(path);
  try { return work(db); } finally { db.close(); }
}
export const fileBytes = (path) => readFileSync(path);

/** A wire request for `scope` (`jobId`, `buyer`, `seller`, `listingPin`), expiring at `expiresAt`, with `change` applied. */
export const requestFor = ({ jobId, buyer: buyerClaim = buyer.claim, seller: sellerClaim = seller.claim, listingPin = PIN }, expiresAt, change = {}) => ({
  version: '1', kind: 'request', method: 'POST', path: '/dacs/v1/agreements/proposals', bodyHash: sha256Hex('{}'), jobId, buyer: buyerClaim, seller: sellerClaim,
  listingPin, agreementHash: sha256Hex('TEST agreement'), nonce: Buffer.from('TEST-delegated-nonce-0001').toString('base64url'), expiresAt, profile: FIXTURE_PROFILE, ...change });

/** A WireSigner for one request through the handle: it refuses any bytes but that request's signing bytes. */
export const wireSignerFor = (internals, input) => ({ claim: internals.readSession(input.jobId).claim, sign(bytes) {
  if (!Buffer.from(bytes).equals(wireEnvelopeSigningBytes(input.request))) throw new Error('TEST the delegated signer signs only its own request');
  return internals.signDelegatedRequest(input).signature;
} });

/** Opens `request` signed with `signature` as the wire does, under a buyer delegation naming the session `claim`; rejects otherwise. */
export async function openDelegatedRequest({ request, claim, signature, profile = FIXTURE_PROFILE }) {
  const binding = await bindTp1Profile({ record: TP1_APPROVED_IDENTITY_RECORD, local: TEST_CONNECTION, readAuthority: authorityReader() });
  const payload = { version: '1', kind: 'seller-session-delegation', buyer: request.buyer, seller: request.seller, sessionPublicKey: claim.split(':').at(-1),
    listingPin: request.listingPin, jobId: request.jobId, notBefore: request.expiresAt - LIFETIME_MS, expiresAt: request.expiresAt, profile };
  const delegation = { payload, signature: buyer.signBytes(Buffer.from(DACS_SELLER_HTTP_DOMAINS.delegation + canonicalize(payload))).toString('base64url') };
  const header = Buffer.from(canonicalize({ payload: request, signature, delegation })).toString('base64url');
  return openWireEnvelope(header, 'request', { binding, local: TEST_CONNECTION, purchaseProfile: profile });
}

/**
 * Records the first argument of each `crypto[name]` call made inside `during(work)`, a synchronous window, in `calls` (the size,
 * for `randomBytes`). The builtin and its ESM export are restored after the test.
 */
export function builtinCalls(t, name) {
  const original = crypto[name], calls = [];
  let counting = false;
  crypto[name] = (...args) => { if (counting) calls.push(args[0]); return original(...args); };
  syncBuiltinESMExports();
  t.after(() => { crypto[name] = original; syncBuiltinESMExports(); });
  return { during(work) { calls.length = 0; counting = true; try { return work(); } finally { counting = false; } }, calls };
}

/**
 * The custody the host opens, alone: a real state lock and a store with the key tables over `dataDirectory`, the protocol fixture's
 * seller, `listingPin` (PIN unless given), and a clock the test moves. `close()` closes the host side (store, then lock); `stop(value)`
 * sets the stop check.
 */
export async function custodyWorld(t, { key = KEY, dataDirectory = privateDirectory(t), listingPin = PIN } = {}) {
  const clock = { time: NOW }, flags = { closing: false, stopped: false };
  const lock = await acquireSellerStateLock(dataDirectory);
  mkdirSync(join(dataDirectory, 'transport'), { recursive: true, mode: 0o700 });
  const path = transportPath(dataDirectory);
  const store = createSellerTransportStore({ path, now: () => clock.time, delegatedKeys: true });
  const custody = openDelegatedCustody({ store, lockHeld: lock.held, stopped: () => flags.stopped, closing: () => flags.closing, now: () => clock.time,
    encryptionKey: Uint8Array.from(key), seller: seller.claim, listingPin });
  const close = () => { if (flags.closing) return; flags.closing = true; store.close(); lock.release(); };
  t.after(close);
  return { dataDirectory, path, store, lock, custody, clock, close, stop: (value) => { flags.stopped = value; } };
}

const SEAMS = Symbol.for('TEST-host-seams');
const SESSIONS_MODULE = './dacs/seller-delegated-sessions.mjs';
const COMMAND_MODULE = './dacs/seller-delegated-command.mjs';
// The session routes source with its delegation verifier called through `testVerify`, read from the same global.
const seamedSessions = (source) => {
  const replaced = source.replace('await verifySellerSessionDelegation(', 'await testVerify(verifySellerSessionDelegation, ');
  if (!replaced.includes('testVerify(')) throw new Error('TEST the session routes seam no longer matches seller-delegated-sessions.mjs');
  return `const testVerify = (verify, ...args) => globalThis[Symbol.for('TEST-host-seams')].testVerify(verify, ...args);\n${replaced}`;
};
// The host source with its custody passed through `testCapture`, each session store through `testStore`, its session route
// options through `testRouteOptions` and the routes through `testRoutes`, the session routes module replaced by `sessionsUrl`, its
// periodic admission sweep behind `testSweepBarrier`, its wire's bootstrap scopes through `testBootstrap` and its HTTP handler's
// agent and options through `testHandlerOptions`, its command path factory through `testDelegatedCommand`, its endpoint proof
// factory through `testEndpointProof` and the command module replaced by `commandUrl`, all read from a global the fixture sets,
// so one rewritten module serves every test.
const seamedHost = (sessionsUrl, commandUrl) => (source) => {
  const replaced = source.replace('openDelegatedCustody(custodyOptions)', 'testCapture(openDelegatedCustody(custodyOptions))')
    .replace(`'${COMMAND_MODULE}'`, `'${commandUrl}'`)
    .replace('createDelegatedCommand({', 'testDelegatedCommand({')
    .replace('createSellerEndpointProof({', 'testEndpointProof({')
    .replace('sellerSessionStore(custody.internals)', 'testStore(sellerSessionStore(custody.internals))')
    .replace('sellerCapabilityStore(custody.internals)', 'testCapabilities(sellerCapabilityStore(custody.internals))')
    .replace('createDelegatedSessionRoutes({', 'testRoutes({')
    .replace(`'${SESSIONS_MODULE}'`, `'${sessionsUrl}'`)
    .replace('admission.sweep({ startup: false })', 'testSweepBarrier(() => admission.sweep({ startup: false }))')
    .replace('bootstrap: stages.bootstrap, signer', 'bootstrap: testBootstrap(stages.bootstrap), signer')
    .replace('createSellerHttpHandler(agent, {', 'testHandler(effectBoundary, agent, {');
  if (!['testCapture(', 'testStore(', 'testCapabilities(', 'testRoutes(', sessionsUrl, commandUrl, 'testDelegatedCommand(', 'testEndpointProof(', 'testSweepBarrier(', 'testBootstrap(', 'testHandler(']
    .every((seam) => replaced.includes(seam))) {
    throw new Error('TEST the host seams no longer match host.mjs');
  }
  return `const testCapture = (custody) => globalThis[Symbol.for('TEST-host-seams')].testCapture(custody);
const testStore = (store) => globalThis[Symbol.for('TEST-host-seams')].testStore(store);
const testCapabilities = (store) => globalThis[Symbol.for('TEST-host-seams')].testCapabilities(store);
const testRoutes = (options) => globalThis[Symbol.for('TEST-host-seams')].testRoutes(createDelegatedSessionRoutes(globalThis[Symbol.for('TEST-host-seams')].testRouteOptions(options)));
const testSweepBarrier = (run) => globalThis[Symbol.for('TEST-host-seams')].testSweepBarrier(run);
const testBootstrap = (bootstrap) => globalThis[Symbol.for('TEST-host-seams')].testBootstrap(bootstrap);
const testHandler = (boundary, agent, options) => createSellerHttpHandler(agent, globalThis[Symbol.for('TEST-host-seams')].testHandlerOptions(agent, options, boundary));
const testDelegatedCommand = (options) => globalThis[Symbol.for('TEST-host-seams')].testDelegatedCommand(createDelegatedCommand, options);
const testEndpointProof = (options) => globalThis[Symbol.for('TEST-host-seams')].testEndpointProof(createSellerEndpointProof, options);\n${replaced}`;
};

/**
 * The host module rewritten with the seams above, for any host start. Returns `{ startSellerHost, captured, routes }`: the rewritten
 * module's `startSellerHost`, each started custody's `{ internals, hostLease }` and each started host's session routes. `wrap` takes
 * the members delegatedHostWorld documents, `wrap.sweep(run)` runs each periodic admission sweep in place of `run()`, and
 * `wrap.hostSource(source)` rewrites the host source before the seams are applied. The seam global is deleted after the test.
 */
export async function seamedSellerHost(t, wrap = {}) {
  const captured = [], routes = [];
  globalThis[SEAMS] = {
    testCapture: (custody) => { captured.push({ internals: custody.internals, hostLease: custody.hostLease }); return wrap.custody?.(custody) ?? custody; },
    testStore: (store) => wrap.store?.(store) ?? store,
    testCapabilities: (store) => wrap.capabilities?.(store) ?? store,
    testRouteOptions: (options) => wrap.routeOptions?.(options) ?? options,
    testVerify: (verify, ...args) => (wrap.verify === undefined ? verify(...args) : wrap.verify(verify, ...args)),
    testRoutes: (built) => { routes.push(built); return built; },
    testBootstrap: (scopes) => wrap.bootstrap?.(scopes) ?? scopes,
    testHandlerOptions: (agent, handlerOptions, boundary) => wrap.handlerOptions?.(agent, handlerOptions, boundary) ?? handlerOptions,
    testDelegatedCommand: (create, commandOptions) => (wrap.delegatedCommand === undefined ? create(commandOptions) : wrap.delegatedCommand(create, commandOptions)),
    testEndpointProof: (create, proofOptions) => (wrap.endpointProof === undefined ? create(proofOptions) : wrap.endpointProof(create, proofOptions)),
    testSweepBarrier: (run) => (wrap.sweep === undefined ? run() : wrap.sweep(run)) };
  t.after(() => { delete globalThis[SEAMS]; });
  const hostUrl = new URL('../../src/host.mjs', import.meta.url);
  const sessionsUrl = await privateModuleUrl(new URL(SESSIONS_MODULE, hostUrl), [], seamedSessions);
  const commandUrl = await privateModuleUrl(new URL(COMMAND_MODULE, hostUrl), [], wrap.commandSource);
  const seams = seamedHost(sessionsUrl, commandUrl);
  const api = await privateModule(hostUrl, [], (source) => seams(wrap.hostSource === undefined ? source : wrap.hostSource(source)));
  return { startSellerHost: api.startSellerHost, captured, routes };
}

/**
 * A real host over a private data directory, started through the commitment fixture's capabilities with a clock the test moves.
 * `start({ key, delegatedSessions, withoutCustody, ...capabilityChanges })` starts it with `{ encryptionKey: <a fresh copy of key> }`
 * unless `delegatedSessions` is given, and with no `delegatedSessions` option at all when `withoutCustody` is true. `captured` holds each started custody's `{ internals, hostLease }` and `routes` each started host's
 * session routes; `wrap.custody(custody)`, `wrap.store(store)`, `wrap.capabilities(store)` and `wrap.routeOptions(options)` may
 * return a replacement the host uses instead, and `wrap.verify(verify, ...args)` runs in place of the routes' delegation verifier
 * call. `wrap.bootstrap(scopes)` may return the bootstrap scopes the host's wire uses instead, and `wrap.handlerOptions(agent,
 * options)` the options its HTTP handler is built with. `wrap.delegatedCommand(create, options)` makes the command path in place of
 * `create(options)`, `wrap.endpointProof(create, options)` the endpoint proof in place of `create(options)`, and
 * `wrap.commandSource(source)` rewrites the command module's source. `holdSweep()`
 * makes the next periodic admission sweep wait until the returned release is called, and `heldSweeps()` counts the sweeps that waited.
 * `fixture` is the commitment fixture the host's capabilities come from. `wrap.dataDirectory` names an existing private directory to use.
 */
export async function delegatedHostWorld(t, wrap = {}) {
  const f = await commitmentFixture(t, { vetMode: KIT_TP1_VET_MODE, publicEndpoint: FIXTURE_ENDPOINT });
  // The agent's own options, which the host fixes or builds itself, are not host capabilities.
  const agentOnly = ['durableDirectory', 'commitOnSignature', 'nativeArtifactAnchor', 'vetMode', 'challengeLedger'];
  const config = Object.fromEntries(Object.keys(f.config).filter((key) => !agentOnly.includes(key)).map((key) => [key, f.config[key]]));
  const dataDirectory = wrap.dataDirectory ?? privateDirectory(t), clock = { time: NOW };
  let barrier = null, heldSweeps = 0;
  const sweep = (run) => { if (barrier === null) return run(); heldSweeps++; return barrier.then(run); };
  const { startSellerHost, captured, routes } = await seamedSellerHost(t, { ...wrap, sweep });
  const options = { ...withoutPaymentEvidence(config), artifactAnchor: f.config.nativeArtifactAnchor, listener: proxyListener(), now: () => clock.time };
  const hosts = [];
  t.after(async () => { for (const host of hosts) await host.close().catch(() => {}); });
  const start = async ({ key = KEY, delegatedSessions = { encryptionKey: Uint8Array.from(key) }, withoutCustody = false, ...changes } = {}) => {
    const host = await onWindowDeployment(startSellerHost, { dataDirectory, ...(withoutCustody ? {} : { delegatedSessions }), buildCapabilities: async (lease) => ({ ...options, ...paymentEvidenceFor(lease), ...hostAuthority(), ...changes }) });
    hosts.push(host);
    return host;
  };
  const holdSweep = () => { let release; barrier = new Promise((resolve) => { release = resolve; }); return () => { barrier = null; release(); }; };
  return { start, startSellerHost, dataDirectory, path: transportPath(dataDirectory), clock, captured, routes, holdSweep, heldSweeps: () => heldSweeps,
    options, fixture: f };
}
