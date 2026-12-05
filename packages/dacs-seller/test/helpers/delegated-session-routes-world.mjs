// Test world for the delegated begin route: a real host with delegated custody (delegatedHostWorld) reached over real HTTP under
// the Listing's Host, its real session store and custody seen through recorders, and a seller signer whose session-answer role
// is counted and can be made to fail. Faults run before or after a recorded call; nothing is replaced but what a test names.
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { AGREEMENT_CONTEXT_SOURCE } from '../../src/dacs/agreement-context-consumer.mjs';
import { addressForClaim } from '../../src/dacs/demos-claims.mjs';
import { DEM_RAIL, purchaseSupport, verifyComponent } from '../../src/dacs/listing.mjs';
import { listingPin } from '../../src/dacs/purchase-protocol.mjs';
import { sellerContextScopeHash } from '../../src/dacs/seller-transport-auth.mjs';
import { LIFETIME_MS, buyer, delegatedHostWorld, jobOf, withDatabase } from './delegated-custody-fixture.mjs';
import { fetchAsHost } from './listener-host.mjs';

export { LIFETIME_MS, buyer, jobOf };
export const BEGIN_PATH = '/dacs/v1/sessions/begin';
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
 * A begin world. `start()` starts the host (again, over the same files, after a close). `calls` lists every recorded
 * `{ name, input }`: the session store's members, `sessions.begin` and `signer` (a session-answer signature). `faults.before[name]`
 * and `faults.after[name]` run around a recorded call and may throw. `stores` holds each start's unwrapped session store, and
 * `running()` the started host.
 */
export async function beginWorld(t) {
  const calls = [], faults = { before: {}, after: {} }, stores = [];
  const recorded = (name, run) => (input) => {
    calls.push({ name, input });
    faults.before[name]?.(input);
    const result = run(input);
    faults.after[name]?.(input, result);
    return result;
  };
  const wrap = {
    custody: (custody) => ({ ...custody, sessions: Object.freeze({ ...custody.sessions, begin: recorded('sessions.begin', custody.sessions.begin) }) }),
    store: (store) => {
      stores.push(store);
      return Object.freeze(Object.fromEntries(Object.entries(store).map(([name, member]) => [name, typeof member === 'function' ? recorded(name, member) : member])));
    },
  };
  const host = await delegatedHostWorld(t, wrap);
  const base = host.options.signer;
  const sessionRole = recorded('signer', () => Object.freeze({ claim: base.claim, sign: (bytes) => base.sign(bytes) }));
  const signer = { ...base, readOnlyAnswerSigner: async (request) => (request.purpose === 'session-answer' ? sessionRole(request.evidence) : base.readOnlyAnswerSigner(request)) };
  const listing = host.options.listing, seller = listing.seller.identity.presentedBy;
  const fetch = fetchAsHost();
  let running = null;
  const start = async (options = {}) => { running = await host.start({ signer, ...options }); return running; };
  const lease = () => host.captured.at(-1).hostLease;
  const count = (name) => calls.filter((call) => call.name === name).length;
  return {
    ...host, calls, faults, stores, listing, seller, start, lease, count, running: () => running,
    clear: () => { calls.length = 0; },
    /** POSTs `text` (the canonical body by default) to the begin path; `{ status, bytes, json, header }`. */
    post: async (body, { text = canonicalize(body), path = BEGIN_PATH } = {}) => {
      const response = await fetch(`${running.url}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: text });
      const bytes = Buffer.from(await response.arrayBuffer());
      return { status: response.status, bytes, json: JSON.parse(bytes.toString('utf8')), header: response.headers.get(ANSWER_HEADER) };
    },
    /** Runs the started host's begin handler directly with `signal`, as the HTTP handler does. */
    handle: (body, signal) => host.routes.at(-1).handlers[BEGIN_PATH]({ rawBody: Buffer.from(canonicalize(body), 'utf8'), body, signal }),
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
    /** True when `answer`'s header is the seller's signature over its status and exact body for `body`'s exact bytes. */
    signedFor: (body, answer) => {
      const { signature, ...signed } = JSON.parse(answer.header);
      return signed.requestHash === sha256Hex(canonicalize(body)) && signed.bodyHash === sha256Hex(answer.bytes) && signed.status === answer.status
        && signed.path === BEGIN_PATH && verifyComponent({ signedBytes: Buffer.from(ANSWER_DOMAIN + canonicalize(signed), 'utf8'),
          signature: { algorithm: 'ed25519', signer: seller, value: signature } });
    },
  };
}
