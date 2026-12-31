// Exercise the command and its SQLite transactions with a controlled wire view.
// No keys, endpoint, wallet or network are needed for these store transitions.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { SourceTextModule, SyntheticModule } from 'node:vm';

const payments = '/payments', jobId = 'TEST-job', buyer = 'TEST-buyer', seller = 'TEST-seller';
const listingPin = { version: 1 }, expiresAt = 90000, agreementHash = 'a'.repeat(64);
const scope = { jobId, buyer, seller, listingPin, expiresAt, agreementHash, contextScopeHash: agreementHash, route: payments };
const pointer = { operationId: 'TEST-create', lane: 'TEST-lane', hash: agreementHash };
const delegation = { payload: { version: '1', kind: 'TEST', buyer, sessionPublicKey: 'TEST', seller, listingPin, jobId,
  notBefore: 0, expiresAt, profile: 'TEST' }, signature: 'TEST' };
const sha256Hex = (value) => createHash('sha256').update(value).digest('hex');
const canonicalize = (value) => JSON.stringify(value, (_, item) => item && typeof item === 'object' && !Array.isArray(item)
  ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, item[key]])) : item);
class SellerTransportError extends Error {
  constructor(code, status, options) { super(code, options); this.code = code; this.status = status; }
}
const delegatedSessionRows = {
  refuse(code, status) { throw new SellerTransportError(code, status); },
  isPlainObject: (item) => item !== null && typeof item === 'object' && !Array.isArray(item),
  exactKeys: (item, keys) => Object.keys(item).length === keys.length && keys.every((key) => Object.hasOwn(item, key)),
};
const hashOf = (value) => sha256Hex(canonicalize(value));
const imports = {
  canonicalize, sha256Hex, contentHash: undefined, SellerTransportError, delegatedSessionRows,
  DACS_SELLER_HTTP_PATHS: { payments, state: '/state', bundleBuyerCopy: '/copy', proposals: '/proposals', commitments: '/commitments' },
  DACS_SELLER_HTTP_LIMITS: { maxHeaderLength: 8192, maxSignedLifetimeMs: 30000 },
  inspectWireOperation: (journal) => journal.inspect(), wireRequestHash: hashOf, resumeRequired: () => new SellerTransportError('seller_stopped', 503),
  requestNonceKey: ({ buyer, seller, profile, nonce }) => hashOf({ buyer, seller, profile, nonce }),
  wireOperationId: ({ seller, jobId, path }) => hashOf({ seller, jobId, path }),
  wireOperationBinding: ({ profile, buyer, agreementHash }) => hashOf({ profile, buyer, agreementHash }),
  DELEGATED_COMMANDS_PATH: '/commands', SELLER_DERIVED_REQUEST_HEADER_MAX_LENGTH: 8192,
  isPaymentInProgress: (answer) => answer.reason === 'payment_in_progress', PAYMENT_ANSWER_WAIT_MS: 10000,
  PAYMENT_IN_PROGRESS: { status: 'held', reason: 'payment_in_progress' },
  paymentProgress: () => imports.PAYMENT_IN_PROGRESS,
  watchDelivery: (_, work) => work(),
  createRefusalDiagnostics: () => () => null, writeDiagnosticLine: undefined, boundedCall: (fn) => Promise.resolve(fn()),
  COSIGNATURE_ANSWER: undefined, isFinalPaymentAnswer: undefined, paymentTxHash: undefined, signSessionAnswer: undefined,
  // These sellers keep no two-sided order.
  twoSidedProfile: () => false, savedPaymentOutcome: () => null, sameEarlyAnswer: undefined, rebuiltEarlyAnswer: undefined,
  LatePaymentRefusal: class LatePaymentRefusal extends Error {},
};
const modules = new Map();
function source(path) {
  if (!modules.has(path)) modules.set(path, new SourceTextModule(readFileSync(new URL(path, import.meta.url), 'utf8')));
  return modules.get(path);
}
const commands = source('../../src/dacs/seller-delegated-command.mjs');
const collaborators = new SyntheticModule(Object.keys(imports), function initialize() {
  for (const [name, value] of Object.entries(imports)) this.setExport(name, value);
});
const sources = new Set(['./seller-delegated-payment-rows.mjs', './seller-resume-rows.mjs', './final-command-refusal.mjs', './stored-payment-suspension.mjs', './commitment-replay.mjs', './refused-payment-reports.mjs']);
const answers = source('../../src/dacs/delegated-answer.mjs');
const link = (path) => sources.has(path) || path === './payment-suspension.mjs' ? source(`../../src/dacs/${path.slice(2)}`) : collaborators;
await commands.link(link);
await answers.link(link);
await answers.evaluate();
await commands.evaluate();

export const delivered = { status: 200, text: '{"delivery":{"status":"delivery-ready"}}' };
export const suspended = { status: 503, text: '{"cause":"explicit_resume_required"}' };
export const pending = { status: 503, text: '{"error":"operation_uncertain"}' };

const refusedRole = (details, cause) => Object.assign(new Error('TEST refusal', { cause }), { code: 'seller_key_role_refused', details });

/** A command host on the shared store. Each call goes through admission, preparation and the normal answer writes. */
export function paymentStore(file = ':memory:') {
  const db = new DatabaseSync(file);
  const state = { generation: 1, status: 'live', expiresAt };
  const tx = { db, assertLease: () => controls.lease?.(), readSession: () => state };
  const handle = {
    registerSchema: (_, sql) => db.exec(sql),
    transaction(fn) {
      db.exec('BEGIN IMMEDIATE');
      try { const result = fn(tx); db.exec('COMMIT'); return result; }
      catch (error) { db.exec('ROLLBACK'); throw error; }
    },
  };
  const calls = [], envelopes = [];
  const controls = {
    inspect() {
      const row = db.prepare('SELECT envelope FROM delegated_command_requests WHERE pointer IS NULL AND envelope IS NOT NULL ORDER BY rowid DESC LIMIT 1').get();
      return row ? { state: 'ended', requestHash: hashOf(JSON.parse(row.envelope).payload) } : { state: 'none' };
    },
    retained: () => pointer, prepare: () => {},
    dispatch: () => delivered,
    refusal({ openedRequest, status, text }) {
      const { matchesCommandRefusal, wireRefusalCheck } = answers.namespace;
      const live = wireRefusalCheck(openedRequest, status, text, () => true);
      const payload = { ...openedRequest, status, requestHash: imports.wireRequestHash(openedRequest) };
      if (!matchesCommandRefusal(payload, text, JSON.parse(text), live)) throw refusedRole('refusal-body-invalid');
      let current;
      try { current = live(); } catch (cause) { throw refusedRole('not-live', cause); }
      if (current !== true) throw refusedRole('not-live');
      return 'TEST-signed-refusal';
    },
  };
  const endpoint = 'https://seller.invalid';
  const { commitments } = imports.DACS_SELLER_HTTP_PATHS;
  const gate = () => ({ jobId, generation: 1, scope: { ...scope, endpoint } });
  const { command } = commands.namespace.createDelegatedCommand({
    handle, hostLease: { assertCurrent() {} }, sessions: { state: () => state }, sessionStore: { delegatedDigest: sha256Hex },
    capabilities: { requireDelegatedCapability: gate, requirePaymentReadback: gate },
    listing: { seller: { publicEndpoint: endpoint } }, now: () => 1000,
    endpointProof: { current: () => controls.current?.(), async signEnvelope({ request }) {
      await controls.prepare();
      envelopes.push(request.nonce);
      return { envelope: { payload: request } };
    } },
    rows: { commitment: { path: commitments, rebuild: ({ payload }) => ({ wireBody: payload, agreementHash }) },
      proposal: { path: imports.DACS_SELLER_HTTP_PATHS.proposals, rebuild: ({ payload }) => ({ wireBody: payload, agreementHash }) },
      payments: { path: payments, rebuild: ({ payload }) => ({ wireBody: payload, agreementHash }),
      afterEffect: (_, answer) => ({ ...answer, resumeScope: pointer }) } },
  });
  const ask = (requestId, resume = true, { route = payments, replayOnly = false } = {}) => {
    const body = { capability: 'TEST-capability', scope: { ...scope, route }, delegation, requestId,
      body: { jobId, route, payload: { jobId, txHash: agreementHash, payerPayingKey: buyer } } };
    body.bodyHash = sha256Hex(canonicalize(body));
    return command({
      rawBody: Buffer.from(canonicalize(body)), body, replayOnly, explicitResumeScope: resume ? pointer : null,
      wire: { journal: controls, binding: { profile: 'TEST' } },
      agent: { retainedPaymentCreate: () => controls.retained(pointer), retainsPaymentClaim: () => true,
        paymentWithheldNeverInvoked: (_, check) => controls.withheld?.(check),
        withPaymentResume: (_, run) => run(), retainsPaymentWork: () => true, assertSettlementCredit() {}, revalidateCompletedAnswer() {} },
      async dispatchSellerCommand() {
        calls.push(requestId);
        return { openedRequest: {}, ...await controls.dispatch(requestId) };
      },
      signCommandAnswer: controls.signAnswer ?? (() => 'TEST-answer'),
    });
  };
  const row = (id) => db.prepare('SELECT * FROM delegated_command_requests WHERE requestId = ?').get(id);
  const commit = (requestId, agent, signCommandAnswer) => {
    const body = { capability: 'TEST-capability', scope: { ...scope, route: commitments }, delegation, requestId,
      body: { jobId, route: commitments, payload: { jobId, signedProjectionText: '{}' } } };
    body.bodyHash = hashOf(body);
    return command({ rawBody: Buffer.from(canonicalize(body)), body, agent, signCommandAnswer,
      wire: { journal: controls, binding: { profile: 'TEST' } },
      async dispatchSellerCommand({ request }) {
        calls.push(requestId);
        return { openedRequest: request.payload, ...await controls.dispatch(request.payload) };
      } });
  };
  const reservation = (payload) => ({
    key: imports.requestNonceKey(payload), requestHash: imports.wireRequestHash(payload),
    operationId: imports.wireOperationId(payload), binding: imports.wireOperationBinding(payload),
  });
  return { db, ask, row, controls, calls, envelopes, commit, reservation };
}
