// Test world for the delegated session routes: a real host with delegated custody (delegatedHostWorld) reached over real HTTP under
// the Listing's Host, its real session and capability stores, custody, context challenge and delegation verifier seen through
// recorders, and a seller signer whose session-answer role is counted and can be made to fail. Faults run before or after a
// recorded call; nothing is replaced but what a test names.
import { canonicalize, identityBundleHash, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_DOMAINS } from '@kynesyslabs/dacs/wire';
import { AGREEMENT_CONTEXT_SOURCE } from '../../src/dacs/agreement-context-consumer.mjs';
import { addressForClaim } from '../../src/dacs/demos-claims.mjs';
import { DEM_RAIL, purchaseSupport, verifyComponent } from '../../src/dacs/listing.mjs';
import { listingPin } from '../../src/dacs/purchase-protocol.mjs';
import { sellerContextScopeHash } from '../../src/dacs/seller-transport-auth.mjs';
import { LIFETIME_MS, buyer, delegatedHostWorld, jobOf, withDatabase } from './delegated-custody-fixture.mjs';
import { fetchAsHost } from './listener-host.mjs';
import { TEST_BINDING } from './agent-signing.mjs';

export { LIFETIME_MS, buyer, jobOf };
export const BEGIN_PATH = '/dacs/v1/sessions/begin';
export const BOOTSTRAP_PATH = '/dacs/v1/sessions/bootstrap';
export const IDENTITY_PATH = '/dacs/v1/sessions/identity';
export const PROOF_DOMAIN = 'dacs-session-begin:v1:';
const ANSWER_DOMAIN = 'dacs-session-answer:v1:';
const ANSWER_HEADER = 'x-dacs-session-answer';
// `built` with `change` applied: a function maps it, an object replaces the members it names.
const edited = (built, change) => (typeof change === 'function' ? change(built) : { ...built, ...change });
const ROW_COLUMNS = 'requestId, route, bodyHash, state, outcome, status, bodyBytes, request, revision, proofHeader';
// The answer rows `sql` selects; none before the host's session store has made its tables.
const answerRows = (path, sql, ...values) => withDatabase(path, (db) => (db.prepare('SELECT 1 FROM sqlite_master WHERE name = \'seller_delegated_answers\'').get() === undefined
  ? [] : db.prepare(sql).all(...values)));
// The seller's context hash of a challenge scope, or the plain hash of one whose job ID the seller's hash refuses.
const contextHashOf = (challenge) => { try { return sellerContextScopeHash(challenge); } catch { return sha256Hex(canonicalize(challenge)); } };

/**
 * A session routes world. `start()` starts the host (again, over the same files, after a close). `calls` lists every recorded
 * `{ name, input }`: the session and capability stores' members, `sessions.begin`, `signer` (a session-answer signature),
 * `signDelegatedRequest`, `enter` (a bootstrap scope), `answerSigner` (a read-only role signature), `effectSigner` (a signature of
 * the seller key's effect role), and with all their
 * arguments as `input`, `challengeOnWire` and `verify` (the routes' delegation verifier). `faults.before[name]` and
 * `faults.after[name]` run around a recorded call and may throw; a value `faults.after[name]` returns replaces the result, and for
 * the last two, `faults.before[name]` may return a promise the call waits for. `stores` holds each start's unwrapped session
 * store, and `running()` the started host. `hostWrap` adds wraps of delegatedHostWorld's own (`bootstrap`, `handlerOptions`).
 * Each start gives the host `maxStartsPerHour`.
 */
export async function beginWorld(t, hostWrap = {}, maxStartsPerHour = 12, { twoSided = false } = {}) {
  const calls = [], faults = { before: {}, after: {} }, stores = [];
  const recorded = (name, run) => (input) => {
    calls.push({ name, input });
    faults.before[name]?.(input);
    const result = run(input);
    return faults.after[name]?.(input, result) ?? result;
  };
  // `run` recorded with all its arguments as `input`; `faults.before[name]` may return a promise the call waits for.
  const recordedAsync = (name, run) => async (...args) => {
    calls.push({ name, input: args });
    await faults.before[name]?.(...args);
    const result = await run(...args);
    faults.after[name]?.(...args, result);
    return result;
  };
  const recordedMembers = (store) => Object.freeze(Object.fromEntries(Object.entries(store).map(([name, member]) => [name, typeof member === 'function' ? recorded(name, member) : member])));
  const wrap = {
    custody: (custody) => ({ ...custody, sessions: Object.freeze({ ...custody.sessions, begin: recorded('sessions.begin', custody.sessions.begin) }) }),
    store: (store) => { stores.push(store); return recordedMembers(store); },
    capabilities: recordedMembers,
    routeOptions: (options) => ({ ...options, ...(twoSided ? { twoSided } : {}),
      internals: Object.freeze({ ...options.internals, signDelegatedRequest: recorded('signDelegatedRequest', options.internals.signDelegatedRequest) }),
      context: { ...options.context, challengeOnWire: recordedAsync('challengeOnWire', options.context.challengeOnWire) },
      wire: Object.freeze({ ...options.wire, bootstrap: Object.freeze({ ...options.wire.bootstrap, enter: recorded('enter', options.wire.bootstrap.enter) }) }) }),
    verify: (verify, ...args) => recordedAsync('verify', verify)(...args),
    ...hostWrap,
  };
  const host = await delegatedHostWorld(t, wrap);
  const base = host.options.signer;
  const sessionRole = recorded('signer', () => Object.freeze({ claim: base.claim, sign: (bytes) => base.sign(bytes) }));
  const answerRole = recorded('answerSigner', (request) => base.readOnlyAnswerSigner(request));
  const signer = { ...base, readOnlyAnswerSigner: async (request) => (request.purpose === 'session-answer' ? sessionRole(request.evidence) : answerRole(request)),
    sign: (...args) => { calls.push({ name: 'effectSigner', input: args }); return base.sign(...args); } };
  const listing = host.options.listing, seller = listing.seller.identity.presentedBy;
  const fetch = fetchAsHost();
  let running = null;
  const start = async (options = {}) => { running = await host.start({ signer, maxStartsPerHour, ...options }); return running; };
  const lease = () => host.captured.at(-1).hostLease;
  const count = (name) => calls.filter((call) => call.name === name).length;
  return {
    ...host, calls, faults, stores, listing, seller, start, lease, count, running: () => running,
    clear: () => { calls.length = 0; },
    /** POSTs `text` (the canonical body by default) to `path` (begin by default) with `headers` added; `{ status, bytes, json, header }`. */
    post: async (body, { text = canonicalize(body), path = BEGIN_PATH, headers = {} } = {}) => {
      const response = await fetch(`${running.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: text });
      const bytes = Buffer.from(await response.arrayBuffer());
      return { status: response.status, bytes, json: JSON.parse(bytes.toString('utf8')), header: response.headers.get(ANSWER_HEADER) };
    },
    /** Runs the started host's handler of `path` (begin by default) directly with `signal`, as the HTTP handler does. */
    handle: (body, signal, path = BEGIN_PATH) => host.routes.at(-1).handlers[path]({ rawBody: Buffer.from(canonicalize(body), 'utf8'), body, signal }),
    /** The stored answer row of `requestId`, read through a separate connection, with its request parsed; null when there is none. */
    row: (requestId) => answerRows(host.path, `SELECT ${ROW_COLUMNS} FROM seller_delegated_answers WHERE requestId = ?`, requestId)
      .map((row) => ({ ...row, request: row.request === null ? null : JSON.parse(row.request) }))[0] ?? null,
    /** Every answer row, read through a separate connection. */
    rows: () => answerRows(host.path, 'SELECT requestId, state, outcome, jobId, buyer, job_hold, revision FROM seller_delegated_answers ORDER BY requestId'),
    /**
     * The begin body for job `jobId` under `requestId`, proven by `signWith` (`actor` by default). `challengeScope`, `scope` and `payload`
     * are members that replace the built ones, or a function from the built value to the one sent; the proof signs what is sent.
     */
    body: ({ requestId = 'TEST-begin-1', jobId = jobOf(1), actor = buyer, challengeScope = {}, scope = {}, payload = {}, signWith = actor } = {}) => {
      const support = purchaseSupport(listing), pin = listingPin(listing);
      const challenge = edited({ source: AGREEMENT_CONTEXT_SOURCE, wallet: addressForClaim(actor.claim), jobId, buyer: actor.claim, seller, listingPin: pin,
        rail: { railId: DEM_RAIL.railId, railVersion: DEM_RAIL.railVersion }, payee: support.payee, price: support.price, generatedAt: host.clock.time }, challengeScope);
      const pre = edited({ buyer: actor.claim, seller, jobId, listingPin: pin, contextScopeHash: contextHashOf(challenge), agreementHash: null,
        route: BEGIN_PATH, expiresAt: host.clock.time + LIFETIME_MS }, scope);
      const proofPayload = edited({ requestId, jobId: pre.jobId, buyer: pre.buyer, seller: pre.seller, listingPin: pre.listingPin, scopeHash: sha256Hex(canonicalize(pre)),
        expiresAt: pre.expiresAt }, payload);
      const signature = signWith.signBytes(Buffer.from(PROOF_DOMAIN + canonicalize(proofPayload), 'utf8')).toString('base64url');
      return { requestId, scope: pre, challengeScope: challenge, buyerProof: { payload: proofPayload, signature } };
    },
    /**
     * The wallet delegation `actor` signs (with `signWith`) to session `claim` for job `jobId`, valid from a second ago for
     * `lifetimeMs`; `payload` replaces the members it names.
     */
    delegation: ({ claim, jobId = jobOf(1), actor = buyer, lifetimeMs = LIFETIME_MS, payload = {}, signWith = actor }) => {
      const signed = edited({ version: '1', kind: 'seller-session-delegation', buyer: actor.claim, sessionPublicKey: claim.split(':').at(-1), seller,
        listingPin: listingPin(listing), jobId, notBefore: host.clock.time - 1000, expiresAt: host.clock.time + lifetimeMs, profile: TEST_BINDING.profile }, payload);
      return { payload: signed, signature: signWith.signBytes(Buffer.from(DACS_SELLER_HTTP_DOMAINS.delegation + canonicalize(signed), 'utf8')).toString('base64url') };
    },
    /** The identity bundle `actor` presents for `sessionNonce`, signed by `signWith`; `change` replaces unsigned members. */
    bundle: ({ sessionNonce, actor = buyer, signWith = actor, change = {} }) => {
      const unsigned = { bundleVersion: '1', presentedBy: actor.claim, presentedAt: host.clock.time, sessionNonce, claims: [{ ref: actor.claim }], ...change };
      const signature = signWith.signBytes(Buffer.from(`dacs-bundle-presentation:v1:${identityBundleHash(unsigned)}`, 'utf8')).toString('base64url');
      return { ...unsigned, presentation: { kind: 'per-claim', signatures: [{ ref: actor.claim, signature }] } };
    },
    /** True when `answer`'s header is the seller's signature over its status and exact body for `body`'s exact bytes sent to `path`. */
    signedFor: (body, answer, path = BEGIN_PATH) => {
      const { signature, ...signed } = JSON.parse(answer.header);
      return signed.requestHash === sha256Hex(canonicalize(body)) && signed.bodyHash === sha256Hex(answer.bytes) && signed.status === answer.status
        && signed.path === path && verifyComponent({ signedBytes: Buffer.from(ANSWER_DOMAIN + canonicalize(signed), 'utf8'),
          signature: { algorithm: 'ed25519', signer: seller, value: signature } });
    },
  };
}
