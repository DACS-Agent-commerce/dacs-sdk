// The command path of a delegated seller host: what `POST /dacs/v1/sessions/commands` (seller-delegated-commands.mjs) runs for one
// admitted command, and the handlers of the two read routes a command may reach, the Agreement state and the buyer copy. A command
// names one mapped Base path. The seller checks the body's form, the buyer's capability and the scope the buyer supplies, reads its
// own endpoint proof, keeps one durable row per capability and request ID, derives the internal request's nonce and expiry once,
// signs that request once with the job's session key under that proof (seller-endpoint-proof.mjs), stores the signed request,
// dispatches it to the Base route, and stores the signed answer before it is sent.
// A retry with the same body reuses the stored row and never signs a second time; another body under the same request ID is refused.
// A completed answer is sent again only after its route's replay checks pass on the current agent. A final refusal
// (final-command-refusal.mjs) is stored before it is signed, and a repeat gets exactly that stored text.
import { canonicalize, contentHash, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_LIMITS, DACS_SELLER_HTTP_PATHS, inspectWireOperation, wireOperationBinding, wireOperationId, wireRequestHash } from '@kynesyslabs/dacs/wire';
import { requestNonceKey } from './seller-reservation-accounting.mjs';
import { createRefusalDiagnostics, writeDiagnosticLine } from '../seller-diagnostics.mjs';
import { boundedCall } from './bounded-call.mjs';
import { commitmentReplay } from './commitment-replay.mjs';
import { COSIGNATURE_ANSWER } from './cosignature-answer.mjs';
import { resumeRequired } from './explicit-resume.mjs';
import { commandNonce, isFinalRefusal } from './final-command-refusal.mjs';
import { isFinalPaymentAnswer, paymentTxHash } from './seller-agent.mjs';
import { DELEGATED_COMMANDS_PATH, SELLER_DERIVED_REQUEST_HEADER_MAX_LENGTH } from './seller-delegated-commands.mjs';
import { delegatedSessionRows } from './seller-delegated-keys.mjs';
import { isPaymentInProgress, PAYMENT_ANSWER_WAIT_MS, PAYMENT_IN_PROGRESS } from './seller-payment-dispatch.mjs';
import {
  BIND_SQL, OWNS_PAYMENT_SQL, RESUMABLE_SQL, RESUMING_SQL, UNANSWERED_SQL,
  HAS_HELD_PARENT_SQL, PROGRESS_OWNER_SQL, REBIND_PROGRESS_SQL, PROGRESS_ANSWER_SQL,
} from './seller-resume-rows.mjs';
import { signSessionAnswer } from './seller-session-answer.mjs';
import { SellerTransportError } from './seller-transport-auth.mjs';
import { storedPaymentSuspension } from './stored-payment-suspension.mjs';

const { refuse, isPlainObject, exactKeys } = delegatedSessionRows;

const COMMAND_KEYS = ['capability', 'requestId', 'bodyHash', 'scope', 'delegation', 'body'];
const SCOPE_KEYS = ['buyer', 'seller', 'jobId', 'listingPin', 'contextScopeHash', 'agreementHash', 'route', 'expiresAt'];
const BODY_KEYS = ['route', 'jobId', 'payload'];
// The members of a buyer's session delegation and of its payload, as the wire's delegation has them.
const DELEGATION_KEYS = ['payload', 'signature'];
const DELEGATION_PAYLOAD_KEYS = ['version', 'kind', 'buyer', 'sessionPublicKey', 'seller', 'listingPin', 'jobId', 'notBefore', 'expiresAt', 'profile'];
// The header bounds are checked before signing with a stand-in for the signature, which is always 86 base64url characters, and
// for an Agreement hash not yet known.
const STAND_IN_SIGNATURE = 'A'.repeat(86);
const STAND_IN_HASH = '0'.repeat(64);
// How long a replayed 200 waits for the agent's credit check, as a Base route waits before it sends a 200.
const SETTLEMENT_CREDIT_TIMEOUT_MS = 10000;
// How long a late payment report may take until the chain has proven its payment; one that needs longer is refused and starts nothing.
const LATE_PAYMENT_READ_MAX_MS = 8000;
// The effect routes whose completed answer the agent reads again from its retained sources before it is replayed.
const REVALIDATED_ROUTES = new Set([DACS_SELLER_HTTP_PATHS.proposals, DACS_SELLER_HTTP_PATHS.commitments, DACS_SELLER_HTTP_PATHS.payments]);
const SCHEMA_ID = 'delegated-command-requests';
// The most characters of a suspended row's canonical resume scope: the journal id, the job's Deliverable address and a transaction hash.
const RESUME_SCOPE_MAX_LENGTH = 8192;
// One row per capability digest and request ID. `envelope` is the signed internal request, stored before it is dispatched; a
// completed row keeps the exact answer with its two headers. A signed suspension also keeps the withheld CREATE's scope. An
// unsigned one stays pending with no answer or scope. A new payment command can name that CREATE with its canonical pointer.
// It holds matching rows as resuming under its request ID. A 200 other than payment_in_progress moves them to resumed.
// A signed suspension restores pending or suspended. Other answers, including a replay refusal, leave them resuming.
// A stored unsigned commitment replay has two null headers and can only repeat the same refusal.
const SCHEMA = `CREATE TABLE IF NOT EXISTS delegated_command_requests (capabilityDigest TEXT NOT NULL, requestId TEXT NOT NULL,
  jobId TEXT NOT NULL, route TEXT NOT NULL, bodyHash TEXT NOT NULL, wireBody TEXT NOT NULL, wireBodyHash TEXT NOT NULL, generation INTEGER NOT NULL,
  nonce TEXT NOT NULL, expiresAt INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('prepared', 'pending', 'completed', 'suspended', 'resuming', 'resumed')), envelope TEXT,
  status INTEGER, text TEXT, derivedHeader TEXT CHECK (length(derivedHeader) <= ${SELLER_DERIVED_REQUEST_HEADER_MAX_LENGTH}),
  peerHeader TEXT CHECK (length(peerHeader) <= ${DACS_SELLER_HTTP_LIMITS.maxHeaderLength}), pointer TEXT,
  scope TEXT CHECK (scope IS NULL OR length(scope) <= ${RESUME_SCOPE_MAX_LENGTH}), resumedBy TEXT,
  revision INTEGER NOT NULL CHECK (revision >= 1), PRIMARY KEY (capabilityDigest, requestId))`;
// A held row with a signed suspension replays it under its own ID.
const SUSPENSIONS = new Set(['suspended', 'resuming', 'resumed']);
const signedSuspension = (row) => SUSPENSIONS.has(row?.state) && row.text !== null;

/** The payment commands the store behind `handle` keeps with their signed request: `jobs()` lists their jobs, none before the first command
 * made the table, and `ofJob(jobId)` each one's `{ wireBody, envelope, includedBefore }`, the newest first.
 * `includedBefore` is the wallet delegation's verified end from the command's capability. Read only. */
export function keptPaymentCommands({ db, readSession }) {
  const path = DACS_SELLER_HTTP_PATHS.payments, from = 'FROM delegated_command_requests AS r WHERE route = ? AND envelope IS NOT NULL';
  return Object.freeze({
    jobs: () => (hasCommands({ db }) ? db.prepare(`SELECT DISTINCT jobId ${from} ORDER BY jobId`).all(path).map(({ jobId }) => jobId) : []),
    ofJob: (jobId) => db.prepare(`SELECT wireBody, envelope,
      (SELECT c.delegation_expires_at FROM seller_delegated_capabilities AS c
       WHERE c.capabilityDigest = r.capabilityDigest AND c.jobId = r.jobId AND c.generation = r.generation) AS includedBefore
      ${from} AND jobId = ? ORDER BY expiresAt DESC`).all(path, jobId),
    // Whether the job's session has ended at `at`, so that its buyer sends no new command. A session that is not kept has not.
    sessionEnded: (jobId, at) => { const session = readSession(jobId); return session !== null && session.expiresAt <= at; },
  });
}

const badRequest = () => refuse('bad_request', 400);
const scopeRefused = () => refuse('session_scope_refused', 403);
const conflict = () => refuse('seller_session_request_conflict', 409);
const uncertain = () => refuse('operation_uncertain', 503);
const encoded = (value) => Buffer.from(canonicalize(value), 'utf8').toString('base64url');

// The read routes' wire body is the payload as sent. Its Agreement hash is the retained Agreement's, else the planned Agreement's,
// else null; a planned Agreement that cannot be read is refused.
async function rebuildRead({ wire, agent, jobId, payload }) {
  const retained = agent.transportAgreementOf(jobId);
  if (retained !== null) return { wireBody: payload, agreementHash: contentHash(retained) };
  const planned = await wire.plannedAgreementOf(jobId);
  if (planned?.kind === 'unavailable') throw new SellerTransportError('seller_source_unavailable', 503, { cause: planned.cause });
  return { wireBody: payload, agreementHash: planned?.kind === 'present' ? planned.retained.agreementHash : null };
}
// A read route's handler: the Base route, run once.
const runBaseRead = ({ run }) => run();
// The rebuild of each Base path this module has a row for, keyed by that path, which is also the command's `body.route`.
const REBUILDS = Object.freeze({ [DACS_SELLER_HTTP_PATHS.state]: rebuildRead, [DACS_SELLER_HTTP_PATHS.bundleBuyerCopy]: rebuildRead });
// The labels of this module's own rows, which a hook row may not take.
const OWN_LABELS = ['state', 'bundleBuyerCopy'];

/**
 * The refusals a hook row raises or answers, by code: each with its HTTP status and the fixed text sent as its message.
 */
export const DELEGATED_COMMAND_REFUSALS = Object.freeze({
  session_context_required: Object.freeze({ status: 409, message: 'The Agreement context has not been accepted for this session.' }),
  session_context_nonce_changed: Object.freeze({ status: 409, message: 'The context challenge was answered with a different nonce.' }),
  session_agreement_unbound: Object.freeze({ status: 409, message: 'No Agreement is bound to this session.' }),
  session_agreement_mismatch: Object.freeze({ status: 409, message: 'The Agreement differs from the one bound to this session.' }),
  signed_create_unavailable: Object.freeze({ status: 503, message: 'signed_create_unavailable' }),
});

/**
 * `answer` with each signed CREATE it carries as its exact signed JSON text: every `publicSignedCreates` value, and a payment
 * answer's `signedProjection`. A command answer is canonical JSON, which sorts object keys, while a CREATE's hash covers its content
 * in the key order it was signed in; a string keeps that order. Returns any other answer, and a `null` projection, unchanged.
 */
export function withSignedCreateTexts(answer) {
  if (!isPlainObject(answer)) return answer;
  const texts = {};
  if (isPlainObject(answer.publicSignedCreates)) {
    texts.publicSignedCreates = Object.fromEntries(Object.entries(answer.publicSignedCreates).map(([address, create]) => [address, JSON.stringify(create)]));
  }
  if (isPlainObject(answer.signedProjection)) texts.signedProjection = JSON.stringify(answer.signedProjection);
  return { ...answer, ...texts };
}

// Refuses bad_request unless `body` is the closed command, with a closed delegation, sent as its own canonical bytes, whose
// `bodyHash` is the hash of the canonical body without that member.
function admitCommandForm(rawBody, body) {
  if (!exactKeys(body, COMMAND_KEYS)) badRequest();
  let canonical = null;
  try { canonical = canonicalize(body); } catch { badRequest(); }
  if (Buffer.compare(Buffer.from(rawBody), Buffer.from(canonical, 'utf8')) !== 0) badRequest();
  const { scope, delegation, body: inner } = body;
  if (!exactKeys(scope, SCOPE_KEYS) || !exactKeys(inner, BODY_KEYS) || typeof inner.route !== 'string' || typeof inner.jobId !== 'string'
    || !isPlainObject(inner.payload)) badRequest();
  if (!exactKeys(delegation, DELEGATION_KEYS) || typeof delegation.signature !== 'string' || !exactKeys(delegation.payload, DELEGATION_PAYLOAD_KEYS)) badRequest();
  const unhashed = { ...body };
  delete unhashed.bodyHash;
  if (body.bodyHash !== sha256Hex(canonicalize(unhashed))) badRequest();
}
// Refuses session_scope_refused unless each supplied scope member but the expiry equals the capability gate's.
function assertSuppliedScope({ scope, body }, { jobId, scope: held }) {
  if (scope.buyer !== held.buyer || scope.seller !== held.seller || scope.jobId !== jobId || body.jobId !== jobId
    || canonicalize(scope.listingPin) !== canonicalize(held.listingPin) || scope.contextScopeHash !== held.contextScopeHash
    || scope.agreementHash !== held.agreementHash || scope.route !== body.route) scopeRefused();
}

// The command's request as its answer and derived header carry it: the fifteen members, from the row and the capability's scope.
const projectionOf = (row, scope) => ({ requestId: row.requestId, method: 'POST', path: row.route, route: row.route, bodyHash: row.bodyHash,
  wireBodyHash: row.wireBodyHash, jobId: row.jobId, buyer: scope.buyer, seller: scope.seller, listingPin: scope.listingPin, contextScopeHash: scope.contextScopeHash,
  agreementHash: scope.agreementHash, nonce: row.nonce, expiresAt: row.expiresAt, generation: row.generation });
// The internal Base request for `row`, which the job's session key signs.
const internalRequest = (row, scope, agreementHash, profile) => ({ version: '1', kind: 'request', method: 'POST', path: row.route, bodyHash: row.wireBodyHash,
  jobId: row.jobId, buyer: scope.buyer, seller: scope.seller, listingPin: scope.listingPin, agreementHash, nonce: row.nonce, expiresAt: row.expiresAt, profile });
// Refuses bad_request when the encoded envelope would pass the wire's header limit or the derived header its own.
function assertHeaderBounds(payload, delegation, request) {
  const envelope = { payload, signature: STAND_IN_SIGNATURE, delegation };
  if (encoded(envelope).length > DACS_SELLER_HTTP_LIMITS.maxHeaderLength || encoded({ envelope, request }).length > SELLER_DERIVED_REQUEST_HEADER_MAX_LENGTH) badRequest();
}
// The refusal of a dispatch that refused before its Base route opened the request, with the Base answer's own code and status.
function unopenedRefusal({ status, text }) {
  let code = null;
  try { code = JSON.parse(text).error; } catch { /* no code: operation_uncertain below */ }
  return typeof code === 'string' ? new SellerTransportError(code, status) : new SellerTransportError('operation_uncertain', 503);
}

// Resolves once the agent's current credit check for `jobId` passes within its deadline; a failure, a rejection or a missed deadline
// refuses operation_uncertain, and a result that comes later releases nothing.
const creditHeld = (agent, jobId) => boundedCall(() => agent.assertSettlementCredit(jobId), { timeoutMs: SETTLEMENT_CREDIT_TIMEOUT_MS }).catch(uncertain);
// The co-signature pass the agent names now for a completed proposal answer (`stored`) that carries the Agreement co-signature, or
// undefined for any other answer. Refuses cosignature_answer_unavailable (409) when the agent names none, and operation_uncertain
// (503) when the lookup throws.
function currentPass(agent, row, stored) {
  if (row.route !== DACS_SELLER_HTTP_PATHS.proposals || typeof stored?.contribution?.signature?.value !== 'string') return undefined;
  let state;
  try { state = agent.agreementState(JSON.parse(row.wireBody).transportIdentity); } catch { uncertain(); }
  return state?.[COSIGNATURE_ANSWER] ?? refuse('cosignature_answer_unavailable', 409);
}
// The answer pass of a replayed co-signature answer, which the mount calls once around its write: the current credit check, then
// the agent's own pass, whose recheck runs `live()` (unless the signature's earlier transmission was acknowledged) and then the
// mount's own check, with no wait before the write.
const answerPassFor = (agent, row, pass, live) => Object.freeze({
  send: async ({ recheck, write }) => {
    await creditHeld(agent, row.jobId);
    await pass.send({ recheck: ({ readback }) => { if (!readback) live(); recheck({ readback }); }, write });
  },
});
// Refuses a stored payment 200 as the Base payment route refuses a cached one: on a host not assembled for authenticated payment
// (the agent's own refusal), and with payment_already_recorded (409) while the payment work the agent retains for the job is not
// this row's claim, its transaction and payer.
function assertPaymentClaim(agent, row) {
  agent.assertAuthenticatedPayment?.();
  if (agent.retainsPaymentWork(row.jobId) && !agent.retainsPaymentClaim(row.jobId, JSON.parse(row.wireBody))) refuse('payment_already_recorded', 409);
}
// The stored answer of a completed row, replayed only after its route's checks run on the current agent. None of the checks
// writes, signs or dispatches anything. A stored payment 200 first passes the payment claim check. A stored 200 of a proposal,
// commitment or payment is read again from the agent's retained sources (their typed refusals pass through); a proposal answer
// that carries the co-signature then goes out through `answerPass`, and every other 200 only after the current credit check.
function storedAnswer(row) {
  if (row.route === DACS_SELLER_HTTP_PATHS.commitments && row.status === 409 && row.peerHeader === null) {
    if (!commitmentReplay.matches(row)) uncertain();
    refuse('peer_request_replayed', 409);
  }
  let answer;
  try { answer = JSON.parse(row.text)?.result?.answer; } catch { uncertain(); }
  if (!isPlainObject(answer)) uncertain();
  return answer;
}

async function replayCompleted(agent, row, live, stored = storedAnswer(row)) {
  const answer = { status: row.status, text: row.text, derivedHeader: row.derivedHeader, peerHeader: row.peerHeader };
  if (row.status !== 200) return answer;
  if (row.route === DACS_SELLER_HTTP_PATHS.payments) assertPaymentClaim(agent, row);
  // The answer that a payment was still running names no source to check again.
  if (REVALIDATED_ROUTES.has(row.route) && !(row.route === DACS_SELLER_HTTP_PATHS.payments && isPaymentInProgress(stored))) {
    await agent.revalidateCompletedAnswer({ path: row.route, jobId: row.jobId, outcome: { status: row.status, text: canonicalize(stored) } });
  }
  const pass = currentPass(agent, row, stored);
  if (pass !== undefined) return { ...answer, answerPass: answerPassFor(agent, row, pass, live) };
  await creditHeld(agent, row.jobId);
  return answer;
}

const ROW_SQL = 'SELECT * FROM delegated_command_requests WHERE capabilityDigest = ? AND requestId = ?';
const INSERT_SQL = `INSERT INTO delegated_command_requests (capabilityDigest, requestId, jobId, route, bodyHash, wireBody, wireBodyHash, generation, nonce,
  expiresAt, pointer, state, revision) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'prepared', 1)`;
const PENDING_SQL = `UPDATE delegated_command_requests SET state = 'pending', envelope = ?, revision = revision + 1
  WHERE capabilityDigest = ? AND requestId = ? AND state = 'prepared' AND revision = ?`;
const finishSql = (state) => `UPDATE delegated_command_requests SET state = '${state}', status = ?, text = ?, derivedHeader = ?, peerHeader = ?, scope = ?,
  revision = revision + 1 WHERE capabilityDigest = ? AND requestId = ? AND state = 'pending' AND revision = ?`;
const COMPLETE_SQL = finishSql('completed');
// A final refusal is kept on its pending row, without a signature, before it is signed; only such a pending row has a `text`.
const REFUSE_SQL = `UPDATE delegated_command_requests SET status = ?, text = ?, derivedHeader = ?, revision = revision + 1
  WHERE capabilityDigest = ? AND requestId = ? AND state = 'pending' AND text IS NULL AND revision = ?`;
const SUSPEND_SQL = finishSql('suspended');
const HOLD_PENDING_SQL = `UPDATE delegated_command_requests SET resumedBy = ?
  WHERE capabilityDigest = ? AND requestId = ? AND resumedBy = ? AND scope = ? AND state = 'resuming' AND text IS NULL`;
const DISPATCHING_SQL = `UPDATE delegated_command_requests SET state = 'resuming'
  WHERE capabilityDigest = ? AND resumedBy = ? AND state = 'pending' AND text IS NULL AND scope = ?`;
const heldSql = (set) => `UPDATE delegated_command_requests SET ${set}, revision = revision + 1 WHERE capabilityDigest = ? AND state = 'resuming' AND resumedBy = ?`;
const RESUMED_SQL = `UPDATE delegated_command_requests SET state = CASE WHEN text IS NULL THEN 'pending' ELSE 'resumed' END,
  revision = revision + (text IS NOT NULL) WHERE capabilityDigest = ? AND state = 'resuming' AND resumedBy = ?`;
const RESUSPENDED_SQL = heldSql("state = CASE WHEN text IS NULL THEN 'pending' ELSE 'suspended' END, scope = CASE WHEN text IS NULL THEN NULL ELSE scope END, resumedBy = NULL");
// True for a payment answer that is the seller's signed withheld refusal (seller-effect-rows.mjs), which suspends its row.
const suspends = (route, status, answer) => route === DACS_SELLER_HTTP_PATHS.payments && status === 503 && answer?.cause === 'explicit_resume_required';
const pointerMismatch = () => refuse('explicit_resume_mismatch', 409);
// The canonical scope pointer of a command's context, or null without one.
const pointerOf = (ctx) => (ctx.explicitResumeScope == null ? null : canonicalize(ctx.explicitResumeScope));
// The stored row of `key` ({ capabilityDigest, requestId }) read through `tx`, or null.
const readCommand = (tx, { capabilityDigest, requestId }) => tx.db.prepare(ROW_SQL).get(capabilityDigest, requestId) ?? null;
// Whether the store has the command table, which its first command makes.
const hasCommands = (tx) => tx.db.prepare('SELECT 1 FROM sqlite_master WHERE type = \'table\' AND name = \'delegated_command_requests\'').get() !== undefined;
const resumeKeys = (row) => [row.capabilityDigest, row.jobId, row.route, row.pointer, row.wireBody];
function assertResumeOwner(tx, row) {
  if (row.pointer !== null && !tx.db.prepare(OWNS_PAYMENT_SQL).get(...resumeKeys(row), row.requestId)) scopeRefused();
}

// The caller holds the insertion transaction and the host lease. Only a matching
// wire attempt can identify the unanswered report for the retained CREATE.
const PENDING_PAYMENT_SQL = `SELECT * FROM delegated_command_requests WHERE capabilityDigest = ? AND jobId = ? AND route = ?
  AND wireBody = ? AND ((state IN ('pending', 'resuming') AND text IS NULL) OR ${PROGRESS_ANSWER_SQL}
    OR (pointer IS NOT NULL AND state = 'completed' AND status BETWEEN 400 AND 499))
  AND envelope IS NOT NULL AND (scope IS NULL OR scope = ?) AND (pointer IS NULL OR pointer = ?) ORDER BY resumedBy IS NULL, requestId`;
const SIGNED_PARENT_SQL = `SELECT 1 FROM delegated_command_requests WHERE capabilityDigest = ? AND resumedBy = ?
  AND state = 'resuming' AND text IS NOT NULL`;
function attemptHash(row) {
  let request;
  try { request = JSON.parse(row.envelope)?.payload; } catch { scopeRefused(); }
  if (request?.bodyHash !== row.wireBodyHash || request.jobId !== row.jobId ||
      request.path !== row.route || request.nonce !== row.nonce) scopeRefused();
  return wireRequestHash(request);
}

function paymentRows(tx, row, { wire, seller }) {
  const keys = resumeKeys(row);
  return {
    signed: tx.db.prepare(RESUMABLE_SQL).all(...keys),
    pending: tx.db.prepare(PENDING_PAYMENT_SQL).all(...keys.slice(0, 3), row.wireBody, row.pointer, row.pointer),
    available: tx.db.prepare(UNANSWERED_SQL).all(...keys, row.pointer),
    last: inspectWireOperation(wire.journal, { seller, jobId: row.jobId, path: row.route }),
  };
}

function pendingPaymentId(tx, row, { now, inFlight, seller }, { signed, pending, available, last }) {
  const { capabilityDigest, jobId, route, wireBody, pointer } = row;
  const time = now(), active = id => inFlight.has(`${capabilityDigest}:${id}`);
  const known = last.state === 'ended' || (last.state === 'pending' && Number.isSafeInteger(last.leaseUntil));
  const running = last.state === 'pending' && last.leaseUntil > time;
  const matches = payment => payment.wireBodyHash === row.wireBodyHash && payment.generation === row.generation;
  function ownerOf(id) {
    const holder = tx.db.prepare(PROGRESS_OWNER_SQL).get(capabilityDigest, id);
    // A resume that ended in a signed suspension keeps the scope of this same retained CREATE.
    const paused = holder?.state === 'suspended' && holder.scope === pointer;
    if (!holder || holder.nonce !== commandNonce(holder) || !matches(holder) || holder.jobId !== jobId || holder.route !== route || holder.pointer !== pointer ||
        holder.wireBody !== wireBody || !(holder.scope === null || paused) || holder.resumedBy !== null ||
        !Number.isSafeInteger(holder.expiresAt) || holder.expiresAt <= 0) scopeRefused();
    const prepared = holder.state === 'prepared' && holder.revision === 1 && holder.envelope === null;
    const unsigned = holder.text === null && holder.status === null && holder.peerHeader === null && holder.derivedHeader === null;
    const answered = (paused || holder.state === 'completed') && holder.peerHeader && holder.derivedHeader;
    const refused = !paused && answered && holder.status >= 400 && holder.status < 500;
    if (prepared || holder.state === 'pending') {
      if (!unsigned || (!prepared && (holder.revision < 2 || holder.envelope === null))) scopeRefused();
    } else {
      if (!answered || holder.revision < 3 || !(paused || refused || holder.progress === 1)) scopeRefused();
      const answer = storedAnswer(holder);
      if ((refused && typeof answer.error !== 'string') || (paused && !suspends(route, holder.status, answer))) scopeRefused();
    }
    return { holder, prepared, refused, paused };
  }
  // A replacement may stop before reserving the wire. The last attempt can
  // still name an earlier resume of this same retained CREATE.
  const priorAttempt = () => [...signed, ...pending].some(prior => {
    if (prior.pointer !== pointer || !matches(prior) || prior.resumedBy !== null ||
        attemptHash(prior) !== last.requestHash) return false;
    const { holder, paused } = ownerOf(prior.requestId);
    if (!paused && (holder.expiresAt > time || active(holder.requestId))) uncertain();
    return true;
  });
  // An ordinary report can recover the wire after a resume stops. Link the ended
  // report to its predecessor through the two recorded attempts under this lock.
  function reportedAgain(payment, holder) {
    const unanswered = payment.state === 'resuming' && payment.text === null;
    const progress = payment.state === 'completed' && holder.progress === 1;
    if (!(unanswered || progress) || payment.pointer !== null ||
        holder.envelope === null || holder.expiresAt > time || last.state !== 'ended' || !(last.attempt > 0)) return false;
    const report = [...signed, ...pending].find(other => other.pointer === null && other.resumedBy === null &&
      matches(other) && attemptHash(other) === last.requestHash);
    if (!report || active(report.requestId) || !(report.state === 'suspended' && report.scope === pointer ||
        report.state === 'pending' && report.text === null && report.scope === null)) return false;
    // A slow resume can answer with signed progress before the operator declines.
    // An unanswered report cannot replace that owner until both requests expire.
    // Require the same two recorded attempts as for an interrupted dispatch.
    if (progress && report.state !== 'pending') return false;
    if (holder.progress === 1 && report.state === 'pending' &&
        (signed.length || payment.nonce !== commandNonce(payment) || report.revision !== 2 ||
          report.status !== null || report.peerHeader !== null || report.derivedHeader !== null ||
          !Number.isSafeInteger(report.expiresAt) || report.expiresAt <= 0 || report.expiresAt > time ||
          !available.some(candidate => candidate.requestId === report.requestId))) return false;
    const recorded = (command, attempt) => {
      const request = JSON.parse(command.envelope).payload;
      if (request.seller !== seller || command.nonce !== commandNonce(command) || wireOperationBinding(request) !== last.binding) return false;
      return tx.db.prepare(`SELECT 1 FROM kit_payment_attempts a JOIN kit_reservations r ON r.key = a.key
        WHERE r.key = ? AND r.jobId = ? AND r.route = ? AND r.operationId = ? AND r.buyer = ?
          AND r.requestHash = ? AND r.rev = 2 AND r.state IN ('new', 'recover')
          AND a.binding = ? AND a.attempt = ?`).get(requestNonceKey(request), jobId, route,
        wireOperationId(request), request.buyer, attemptHash(command), last.binding, attempt) !== undefined;
    };
    return recorded(report, last.attempt) &&
      (recorded(payment, last.attempt - 1) || recorded(holder, last.attempt - 1));
  }
  // Check the held payment and its owner together, including signed suspensions.
  function checkOwner(payment, initial) {
    if (payment.scope !== pointer) scopeRefused();
    const { holder, prepared, refused, paused } = ownerOf(payment.resumedBy);
    // A signed suspension gives back the rows it held as resuming. Only a completed progress answer still names it.
    if (paused && payment.state !== 'completed') scopeRefused();
    const original = attemptHash(payment) === last.requestHash;
    const dispatched = !prepared && attemptHash(holder) === last.requestHash;
    if (prepared && initial && active(holder.requestId)) scopeRefused();
    // A signed suspension and an unanswered payment under one owner share that CREATE, so either one's attempt names both.
    const companion = [...signed, ...pending].some(other => other.resumedBy === holder.requestId && other.scope === pointer && matches(other) &&
      attemptHash(other) === last.requestHash);
    // After an expired resume the buyer can obtain a fresh signed suspension
    // on an ordinary report. That report now owns the last ended attempt.
    // Both suspensions move together, after checking every signed row below.
    const reported = () => last.state === 'ended' && payment.state === 'resuming' && payment.text !== null &&
      !prepared && (holder.state === 'pending' || holder.progress === 1) && holder.expiresAt <= time &&
      signed.some(other => other.state === 'suspended' && other.pointer === null && other.resumedBy === null &&
        other.scope === pointer && matches(other) && other.nonce === commandNonce(other) &&
        !active(other.requestId) && attemptHash(other) === last.requestHash);
    if (!known || !(original || dispatched || companion || priorAttempt() || reported() || reportedAgain(payment, holder))) scopeRefused();
    // An initial preparation can be replaced immediately. An unanswered row
    // already in resuming keeps its replacement preparation through expiry. A
    // signed suspension proves its own attempt stopped, so it needs no expiry.
    const immediate = (prepared && initial) || paused || (refused && payment.state === 'resuming' && payment.text === null);
    if (running || active(payment.requestId) || active(holder.requestId) || (!immediate && holder.expiresAt > time)) uncertain();
  }
  for (const payment of signed) {
    if (!matches(payment) || !payment.peerHeader || !payment.derivedHeader ||
        !suspends(payment.route, payment.status, storedAnswer(payment))) scopeRefused();
    if (payment.state === 'resuming') checkOwner(payment, true);
  }
  const held = signed.length > 0 || pending.some(payment => payment.resumedBy !== null);
  for (const payment of pending) {
    if (!matches(payment)) continue;
    if (payment.pointer && payment.resumedBy === null && (held || payment.state === 'completed' ||
        tx.db.prepare(HAS_HELD_PARENT_SQL).get(capabilityDigest, payment.requestId))) continue;
    const initial = available.some(({ requestId }) => requestId === payment.requestId);
    if (payment.resumedBy !== null) {
      if (payment.state === 'pending' && !initial) scopeRefused();
      checkOwner(payment, initial);
    } else {
      if (!initial || !known || attemptHash(payment) !== last.requestHash) continue;
      if (running) uncertain();
      if (active(payment.requestId)) scopeRefused();
    }
    return payment.requestId;
  }
  return null;
}

// In the insertion transaction a new resume holds signed suspensions and the matching pending payment. A refusal rolls
// back the insertion. A stored request keeps its original body and pointer.
function insertCommand(tx, row, resume) {
  const stored = readCommand(tx, row);
  if (stored !== null) {
    if (stored.bodyHash !== row.bodyHash) conflict();
    if (stored.pointer !== row.pointer) pointerMismatch();
    if (stored.state === 'prepared') assertResumeOwner(tx, stored);
    return stored;
  }
  tx.db.prepare(INSERT_SQL).run(row.capabilityDigest, row.requestId, row.jobId, row.route, row.bodyHash, row.wireBody, row.wireBodyHash, row.generation,
    row.nonce, row.expiresAt, row.pointer);
  if (row.pointer !== null) {
    const current = paymentRows(tx, row, resume);
    if (canonicalize(current) !== resume.checked) scopeRefused();
    const pending = pendingPaymentId(tx, row, resume, current);
    const signed = tx.db.prepare(RESUMING_SQL).run(row.requestId, ...resumeKeys(row)).changes;
    if (pending === null && signed === 0) scopeRefused();
    if (pending !== null) {
      const parent = current.pending.find(payment => payment.requestId === pending);
      const bound = current.available.some(({ requestId }) => requestId === pending)
        ? tx.db.prepare(BIND_SQL + ' AND requestId = ?').run(row.pointer, row.requestId, ...resumeKeys(row), row.pointer, pending)
        : tx.db.prepare(parent.state === 'completed' ? REBIND_PROGRESS_SQL : HOLD_PENDING_SQL)
          .run(row.requestId, row.capabilityDigest, pending, parent.resumedBy, row.pointer);
      if (bound.changes !== 1) scopeRefused();
    }
  }
  return readCommand(tx, row);
}
// Check the host's saved compensation proof in the transaction that keeps the refusal. Only the host's
// proof of an unsigned address or a retired CREATE counts. The evidence follows buyer, seller order.
function requireAbortedContext({ db }, { jobId, buyer, seller, agreementHash }) {
  try {
    const saved = db.prepare("SELECT rev, record FROM kit_context_admissions WHERE jobId = ? AND buyer = ? AND state = 'aborted'").get(jobId, buyer);
    const row = saved && JSON.parse(saved.record);
    if (row?.state === 'aborted' && row.jobId === jobId && row.buyer === buyer && row.seller === seller && row.contextScopeHash === agreementHash
      && row.rev === saved.rev && row.compensation?.rev === row.rev - 1 && row.compensation.proof === 'no-effect') {
      const { evidence } = row.compensation, addresses = [row.vetAddresses.buyer, row.vetAddresses.seller];
      if (Array.isArray(evidence) && evidence.length === 2 && addresses[0] !== addresses[1] && addresses.every((address, i) =>
        typeof address === 'string' && address.length && evidence[i]?.address === address && ['proven-unsigned', 'retired'].includes(evidence[i].kind))) return;
    }
  } catch { /* Without a readable proof the command stays open. */ }
  uncertain();
}

// Moves `row` on with one compare-and-swap of its state and revision, and returns the row as stored.
function updateCommand(tx, row, sql, values) {
  if (tx.db.prepare(sql).run(...values, row.capabilityDigest, row.requestId, row.revision).changes !== 1) uncertain();
  return readCommand(tx, row);
}

/**
 * The delegated command rows by label, for each label whose route has a row on this host: `contextRows` joined with `effectRows`; a
 * member both have is a TypeError.
 */
export function mergedCommandRows(contextRows, effectRows) {
  return Object.fromEntries(Object.keys({ ...contextRows, ...effectRows }).filter((label) => typeof (effectRows[label] ?? contextRows[label]).path === 'string').map((label) => {
    const gates = contextRows[label] ?? {}, effect = effectRows[label] ?? {};
    if (Object.keys(gates).some((member) => Object.hasOwn(effect, member))) throw new TypeError(`the delegated command row ${label} has a member twice`);
    return [label, Object.freeze({ ...gates, ...effect })];
  }));
}

/**
 * Builds a delegated host's command path over the host's custody: `handle` is its internals handle (`transaction`,
 * `registerSchema`), `hostLease` the lease token, `sessions` its `{ state(jobId) }`, `sessionStore` the host's session store (its
 * `delegatedDigest`), `capabilities` the host's capability store (its `requireDelegatedCapability`), `listing` the host's admitted
 * Listing, `now()` the host clock and `endpointProof` the host's createSellerEndpointProof, the only signer of an internal request.
 * `trackWork(start)` starts a late payment report as the host's own work, which the host waits for before it closes, and
 * `releaseUnits(jobId)` gives back the purchase units of an order that such a report finished.
 * `rows` holds the host's other command rows by command label (seller-delegated-context.mjs), each with these optional members:
 * - `path`, the exact Base path a command names as `body.route` to reach the row;
 * - `shape(payload)`, which runs before the capability gate on the caller's payload alone and throws a SellerTransportError;
 * - `rebuild(hookCtx)`, resolving with `{ wireBody, agreementHash }`, the Base body and the internal request's Agreement hash;
 * - `precheck(hookCtx)`, a read that may throw a SellerTransportError before the endpoint proof, the row and the signature;
 * - `afterEffect(hookCtx, { status, text })`, which runs on the Base outcome before the row completes, on the first dispatch and
 *   on every recovery of a pending row, and resolves with the `{ status, text }` stored and answered (a throw leaves it pending);
 *   a proposal's also resolves with the `agreementHash` it bound, which the answer's request carries (null when it bound none), and a suspended payment's with its `resumeScope`, which its row keeps.
 * `hookCtx` is `{ jobId, scope, generation, capabilityDigest, session, lease, payload, agreementHash, request }`: the gate's job,
 * scope and generation, the capability's digest, the live session, the host lease, the caller's payload, and, for `precheck` the
 * rebuilt and for `afterEffect` the signed Agreement hash, with `request` the signed internal request in `afterEffect` (else null).
 * A label of this module's own state or buyer-copy rows, or a row path of theirs, throws a TypeError.
 * Returns `{ command, handlers }` for createSellerHttpHandler's `delegatedCommands`:
 * - `command(ctx)`, with the mount's frozen `{ rawBody, body, wire, agent, dispatchSellerCommand, signCommandAnswer, explicitResumeScope }`
 *   (the last the request's decoded scope pointer, or null) and, on a lookup, `replayOnly: true`, resolves with
 *   `{ status, text, derivedHeader, peerHeader }`: `text` is the canonical `{ request, result: { answer } }`, `request` the command's
 *   fifteen-member request and `answer` the Base route's answer with its signed CREATEs as text (withSignedCreateTexts);
 *   `derivedHeader` is the unpadded base64url of the canonical
 *   `{ envelope: { payload, signature, delegation }, request }`; `peerHeader` is the seller's signature of the Base answer. The
 *   replay of a completed proposal answer that carries the Agreement co-signature resolves with `answerPass` too, whose
 *   `send({ recheck, write })` runs the credit check and the agent's co-signature pass around the mount's write.
 *   A payment is dispatched inside the agent's delegated admission of its job (`agent.withPaymentResume`). When its row answers
 *   the signed 503 seller_stopped with cause explicit_resume_required (its Deliverable CREATE was withheld before any broadcast),
 *   the row is suspended. A repeat gets the signed answer only while the journal confirms that suspension and its revision.
 *   If the Base reports peer_request_replayed on the first dispatch of an ordinary commitment, the command stays
 *   pending and the mount returns unsigned operation_uncertain (503). On a repeat, the seller signs and stores
 *   peer_request_replayed (409) only while the agent holds the verified proposal with no commitment work, bound
 *   settlement or recorded payment and the first reservation agrees with the wire journal for that request.
 *   The next ID still needs the wire's admission and the agent's recovery.
 *   The buyer's explicit resume is a new payment command with the same body whose pointer names the retained
 *   CREATE. It holds the matching rows (resuming), then runs inside `agent.withPaymentResume({ jobId, scope })`, whose journal
 *   sends the kept CREATE once. A pointer is refused session_scope_refused (403) on another route, when no eligible row of the job
 *   matches that scope and body, or once the CREATE is sending or applied.
 *   For a held report whose signed request or wire attempt can still run, a matching resume receives unsigned 503 operation_uncertain. A
 *   stored ID called with a pointer other
 *   than the one it was first sent with is refused explicit_resume_mismatch (409), writing nothing. A stored payment row left pending
 *   (its host stopped before it answered) is dispatched again as the same signed request, without the agent's early scope
 *   comparison, so the wire answers it as a replay (peer_request_replayed 409); after the request's expiry it is refused
 *   peer_expired (408) with nothing dispatched. No answer is signed for a payment request that has expired, also when it expires while
 *   the signature waits: the command is refused the same way, unsigned, the payment goes on, and it answers the buyer's next command.
 *   With `replayOnly` a payment command is the buyer's lookup of a payment it reported before, also after its session ended. It
 *   needs the stored command's own ID and body and passes every capability check but expiry (`requirePaymentReadback`). It resolves
 *   with the payment's stored final answer, whichever command brought it, with the row's stored refusal, or with `{ status: 'held',
 *   reason: 'payment_in_progress' }`; `peerHeader` is null when the mount has to sign. It accepts, dispatches, signs for the chain
 *   and writes nothing. An ended attempt with a withheld, never invoked CREATE can answer with an unsigned seller_stopped.
 *   Without a stored answer it is refused operation_uncertain (503), after the session
 *   seller_session_expired (408), and with a pointer or for another route session_scope_refused (403).
 *   A payment command without a pointer whose capability or delegation has ended is the buyer's late report, and it alone goes on after
 *   that end. It passes every other capability check, and then the chain decides: the transfer must lie in a block before the end the
 *   buyer's wallet signed. The agent then does the work of the payment that is still missing (`agent.submitLatePayment`), once per job at a
 *   time; the same report made meanwhile is answered `payment_in_progress`. It
 *   resolves with `{ status, text, sessionAnswer }`: `text` is the canonical `{ request: { requestId, route, jobId, bodyHash }, result: { answer } }`
 *   and `sessionAnswer` the seller key's own proof of it (signSessionAnswer), made on every ask and never stored. A report that is not
 *   taken gets the capability gate's refusal, the same for every reason, and the reason goes only to the operator's log. One whose
 *   signature form a person has to check, or whose answer lost its authority read, is refused operation_uncertain (503), unsigned.
 *   It rejects with a SellerTransportError: bad_request (400) for a body that is not the closed canonical command (its delegation
 *   closed too) or whose headers would pass their limits, a row's own `shape`, `rebuild` and `precheck` refusals, the capability
 *   gate's own refusals, session_scope_refused (403) for a supplied scope member that is not the capability's, a capability
 *   endpoint that is not the Listing's or a route with no row here, seller_endpoint_proof_unavailable
 *   (503) before any row when the seller's endpoint proof cannot be read or verified, and the wire's or the custody handle's own
 *   refusal of the signature, seller_session_request_conflict (409) for another body under a stored request ID,
 *   peer_unknown_job (404) while the job has no Agreement (the row stays prepared), seller_command_store_unavailable (503) when the
 *   command row cannot be read or written (or the host stopped before the answer's completion write), and, on the replay of a stored 200,
 *   the agent's own refusal when it reads the answer's sources again (seller_source_unavailable (503) or closed buyer access),
 *   cosignature_answer_unavailable (409) when the agent names no co-signature pass for it, operation_uncertain (503) when the credit
 *   check or the pass lookup fails, and, for a payment's, payment_already_recorded (409) when the agent retains another claim's
 *   payment work for the job and the agent's own refusal on a host not assembled for authenticated payment. The seller key signs a proven
 *   payment suspension. A temporary refusal leaves the row pending for the next retry.
 * - `handlers`, keyed by Base path: the state and buyer-copy handlers, each running its Base route once. The host adds the
 *   handlers of its other rows beside them.
 */
export function createDelegatedCommand({ handle, hostLease, sessions, sessionStore, capabilities, listing, now, endpointProof, rows, trackWork = (start) => start(), releaseUnits = () => {} }) {
  if (typeof listing?.seller?.publicEndpoint !== 'string') throw new TypeError('the delegated command needs the host\'s Listing');
  if (typeof endpointProof?.current !== 'function' || typeof endpointProof.signEnvelope !== 'function') throw new TypeError('the delegated command needs the endpoint proof');
  if (!isPlainObject(rows) || OWN_LABELS.some((label) => Object.hasOwn(rows, label)) || Object.values(rows).some((row) => Object.hasOwn(REBUILDS, row.path))) {
    throw new TypeError('rows is a plain record of command rows by label, none of them a state or buyer-copy row');
  }
  // The label of each row that names a Base path, by that exact path.
  const labels = new Map(Object.entries(rows).filter(([, row]) => typeof row.path === 'string').map(([label, row]) => [row.path, label]));
  const hookRowOf = (route) => (labels.has(route) ? rows[labels.get(route)] : undefined);
  // The rebuild of `route`: this module's own, else its row's over `hookCtx`; undefined when it has neither.
  const rebuildOf = (route, hookCtx) => {
    if (Object.hasOwn(REBUILDS, route)) return REBUILDS[route];
    const rebuild = hookRowOf(route)?.rebuild;
    return rebuild === undefined ? undefined : () => rebuild(hookCtx);
  };
  // Answers in progress, by capability digest and request ID: an identical request made meanwhile waits for the same answer.
  const inFlight = new Map();
  const inStore = (fn) => {
    try { return handle.transaction(fn); } catch (error) {
      if (error instanceof SellerTransportError) throw error;
      throw new SellerTransportError('seller_command_store_unavailable', 503, { cause: error });
    }
  };
  const repeatSuspension = (row, agent) => storedPaymentSuspension(row, () => inStore((tx) => {
    tx.assertLease(hostLease);
    return readCommand(tx, row);
  }), agent);
  // The job's session, live at `generation` and unexpired, under the host's current lease.
  const liveSession = (jobId, generation) => {
    hostLease.assertCurrent();
    const session = sessions.state(jobId);
    if (session?.status !== 'live') conflict();
    if (session.generation !== generation) refuse('seller_session_stale', 409);
    if (session.expiresAt <= now()) refuse('seller_session_expired', 408);
    return session;
  };

  // Dispatches `row`'s stored signed request, runs its row's `afterEffect` on the outcome, then signs and stores the answer before
  // returning it.
  const dispatchStored = async ({ wire, agent, dispatchSellerCommand, signCommandAnswer }, row, hookCtx, resent = false) => {
    // A row that keeps a final refusal is never dispatched again: exactly the kept text is signed.
    if (row.text !== null) {
      storedAnswer(row);
      return signRefusal(signCommandAnswer, row, hookCtx.scope);
    }
    // No answer is signed for a payment request that has expired: a stored one is refused here before it is dispatched again, and one
    // whose payment outlasted it after its dispatch; `signCommandAnswer` refuses the same way when it expires while the signature waits.
    // The payment's own attempt keeps the outcome for the buyer's next command.
    const refuseExpired = () => { if (row.route === DACS_SELLER_HTTP_PATHS.payments && row.expiresAt <= now()) refuse('peer_expired', 408); };
    if (resent) refuseExpired();
    const envelope = JSON.parse(row.envelope);
    const dispatch = () => dispatchSellerCommand({ path: row.route, jobId: row.jobId, requestId: row.requestId, body: JSON.parse(row.wireBody), wire, agent,
      request: envelope });
    // A payment runs inside the delegated admission of its job, which its Deliverable CREATE needs (seller-payment-resume.mjs), with the
    // scope its pointer names when it is the buyer's explicit resume.
    const resumed = row.pointer === null ? null : JSON.parse(row.pointer);
    const dispatched = row.route === DACS_SELLER_HTTP_PATHS.payments ? await agent.withPaymentResume({ jobId: row.jobId, scope: resumed, resent }, dispatch) : await dispatch();
    if (dispatched.openedRequest === null) throw unopenedRefusal(dispatched);
    const afterEffect = hookRowOf(row.route)?.afterEffect, signed = envelope.payload;
    const outcome = afterEffect === undefined ? dispatched
      : await afterEffect({ ...hookCtx, agreementHash: signed.agreementHash, request: signed }, { status: dispatched.status, text: dispatched.text });
    const baseAnswer = JSON.parse(outcome.text);
    const closed = row.route === DACS_SELLER_HTTP_PATHS.context && outcome.status === 409 && baseAnswer?.error === 'context_admission_closed';
    const result = closed ? { error: 'context_job_closed', message: 'The context job is closed.' } : withSignedCreateTexts(baseAnswer);
    const finalRefusal = isFinalRefusal(row.route, outcome.status, result);
    // Only a successful proposal or its final refusal replaces the Agreement named by the command.
    const bound = row.route === DACS_SELLER_HTTP_PATHS.proposals && (outcome.status === 200 || finalRefusal)
      ? { agreementHash: outcome.agreementHash ?? null } : {};
    const request = { ...projectionOf(row, hookCtx.scope), ...bound };
    const answer = { status: outcome.status, text: canonicalize({ request, result: { answer: result } }),
      derivedHeader: encoded({ envelope, request }) };
    if (finalRefusal) {
      const kept = storeAnswer((tx) => {
        if (row.route === DACS_SELLER_HTTP_PATHS.context) requireAbortedContext(tx, signed);
        return updateCommand(tx, row, REFUSE_SQL, [answer.status, answer.text, answer.derivedHeader]);
      });
      return signRefusal(signCommandAnswer, kept, hookCtx.scope, dispatched.openedRequest);
    }
    refuseExpired();
    const sign = () => signCommandAnswer({ openedRequest: dispatched.openedRequest, status: answer.status, text: answer.text });
    if (commitmentReplay.applies(row, answer.status, baseAnswer)) {
      if (!resent) uncertain();
      const read = (check) => inStore((tx) => { tx.assertLease(hostLease); return check(tx.db, readCommand(tx, row)); });
      const replay = await commitmentReplay.sign({ row, dispatched, answer, journal: wire.journal, agent, scope: hookCtx.scope, read, sign, uncertain });
      if (replay.saved) return replay.saved;
      answer.peerHeader = replay.peerHeader;
    } else answer.peerHeader = await sign();
    // A signed suspension keeps the scope of its withheld CREATE. In the same transaction, held rows with a signed
    // answer return to suspended and unanswered rows return to pending.
    const suspended = suspends(row.route, answer.status, baseAnswer);
    const kept = suspended ? outcome.resumeScope ?? null : null;
    if (suspended) inStore((tx) => {
      updateCommand(tx, row, SUSPEND_SQL, [answer.status, answer.text, answer.derivedHeader, answer.peerHeader, kept === null ? null : canonicalize(kept)]);
      if (row.pointer !== null) tx.db.prepare(RESUSPENDED_SQL).run(row.capabilityDigest, row.requestId);
    });
    // The seller key admits only final command refusals and the proven suspension. A refused signature leaves the request pending.
    // A resume answered while its payment still runs has not resumed the rows it holds yet.
    else if (answer.status !== 408 && answer.status < 500) {
      completeCommand(row, answer, row.pointer !== null && answer.status === 200 && !isPaymentInProgress(baseAnswer) ? RESUMED_SQL : null);
    }
    return answer;
  };
  // Writes an answer to its row through `write(tx)`. A host that stopped before the write withholds the answer and leaves the row pending.
  const storeAnswer = (write) => {
    try { return inStore((tx) => { tx.assertLease(hostLease); return write(tx); }); } catch (error) {
      throw error?.code === 'seller_stopped' ? new SellerTransportError('seller_command_store_unavailable', 503, { cause: error }) : error;
    }
  };
  // Stores the answer as the row's completion and applies the caller's transition to held rows, if any.
  const completeCommand = (row, answer, held = null) => storeAnswer((tx) => {
    updateCommand(tx, row, COMPLETE_SQL, [answer.status, answer.text, answer.derivedHeader, answer.peerHeader, null]);
    if (held !== null) tx.db.prepare(held).run(row.capabilityDigest, row.requestId);
  });
  // Signs the final refusal `row` keeps and completes the row with it: for `openedRequest`, or, for a refusal kept earlier, for the
  // row's own archived request. A completed row's refusal gets a new signature only once its stored one has run out. The context scope
  // hash the text has to name is the one of `scope`, the scope the capability gate verified for this command, never the text's own.
  const signRefusal = async (signCommandAnswer, row, { contextScopeHash }, openedRequest) => {
    if (!openedRequest && row.route === DACS_SELLER_HTTP_PATHS.context) inStore((tx) => requireAbortedContext(tx, JSON.parse(row.envelope).payload));
    const { status, text, derivedHeader, peerHeader } = row;
    const answer = { status, text, derivedHeader, peerHeader: await signCommandAnswer({ openedRequest, status, text, refusal: { derivedHeader, peerHeader, contextScopeHash } }) };
    if (row.state === 'pending') completeCommand(row, answer);
    return answer;
  };

  // Prepares the row (or reuses `stored`), then, once the job has an Agreement, signs its internal request once and dispatches it.
  const prepareAndSign = async (ctx, { key, stored, gate, session, rebuild, hookCtx, live }) => {
    const { bodyHash, delegation, body: { route, jobId, payload } } = ctx.body;
    const { wireBody, agreementHash } = await rebuild({ wire: ctx.wire, agent: ctx.agent, jobId, payload });
    // The row's read-only gates run before the endpoint proof, the row and the signature.
    await hookRowOf(route)?.precheck?.({ ...hookCtx, agreementHash });
    // The seller's endpoint proof is read before any row is written.
    await endpointProof.current({ path: route, jobId, agreementHash, buyer: gate.scope.buyer });
    const wireText = canonicalize(wireBody);
    const fresh = { ...key, jobId, route, bodyHash, wireBody: wireText, wireBodyHash: sha256Hex(wireText), generation: gate.generation, pointer: pointerOf(ctx),
      nonce: stored?.nonce ?? commandNonce({ ...key, bodyHash, generation: gate.generation }),
      expiresAt: stored?.expiresAt ?? Math.min(now() + DACS_SELLER_HTTP_LIMITS.maxSignedLifetimeMs, session.expiresAt, delegation.payload.expiresAt) };
    assertHeaderBounds(internalRequest(fresh, gate.scope, agreementHash ?? STAND_IN_HASH, ctx.wire.binding.profile), delegation, projectionOf(fresh, gate.scope));
    const resume = { wire: ctx.wire, seller: gate.scope.seller, now, inFlight };
    if (stored === null && fresh.pointer !== null) {
      resume.checked = inStore(tx => { tx.assertLease(hostLease); return canonicalize(paymentRows(tx, fresh, resume)); });
      // The journal names only the job's live, unsent CREATE (prepared or withheld). A stored retry already holds its row.
      if (!ctx.agent.retainsPaymentClaim(jobId, wireBody)) scopeRefused();
      const retained = await ctx.agent.retainedPaymentCreate(jobId);
      const scope = retained === null ? null : canonicalize(retained);
      if (scope !== fresh.pointer || !ctx.agent.retainsPaymentClaim(jobId, wireBody)) scopeRefused();
      fresh.pointer = scope;
    }
    const row = inStore((tx) => {
      tx.assertLease(hostLease);
      if (tx.readSession(jobId)?.generation !== gate.generation) refuse('seller_session_stale', 409);
      return insertCommand(tx, fresh, resume);
    });
    // A row another run already took past prepared is never signed again.
    if (SUSPENSIONS.has(row.state)) return repeatSuspension(row, ctx.agent);
    if (row.state === 'pending') return dispatchStored(ctx, row, hookCtx, row.route === DACS_SELLER_HTTP_PATHS.commitments);
    if (row.state !== 'prepared') return replayCompleted(ctx.agent, row, live);
    if (agreementHash === null) refuse('peer_unknown_job', 404);
    // The handle repeats the live, generation, lease and expiry checks in the same synchronous turn as its signature.
    const liveNow = liveSession(jobId, gate.generation);
    if (row.expiresAt <= now()) refuse('peer_expired', 408);
    const request = internalRequest(row, gate.scope, agreementHash, ctx.wire.binding.profile);
    const signed = await endpointProof.signEnvelope({ request, delegation, session: liveNow, retry: stored !== null });
    const envelope = canonicalize(signed.envelope);
    const pending = inStore((tx) => {
      tx.assertLease(hostLease);
      assertResumeOwner(tx, row);
      if (row.pointer !== null) tx.db.prepare(DISPATCHING_SQL).run(row.capabilityDigest, row.requestId, row.pointer);
      return updateCommand(tx, row, PENDING_SQL, [envelope]);
    });
    return dispatchStored(ctx, pending, hookCtx);
  };

  // A buyer's lookup of a payment it reported during its session, which may have ended since. The buyer proves itself as for any
  // command: the capability, the wallet delegation and the scope of this job, and the exact body stored under this request ID. The
  // answer is read from what the seller stored: the payment's final outcome, whichever command brought it, after its sources read
  // back the same; else that the payment is in progress. It accepts, reserves and dispatches nothing, signs no transaction and
  // writes no command row or table: a store that never had a command has none stored. It resolves as `command` does, with a null
  // `peerHeader` when the mount has to sign the answer.
  const readPayment = async ({ body: sent, wire, agent, replayOnly }) => {
    const { capability, requestId, bodyHash, scope, delegation, body } = sent;
    const gate = capabilities.requirePaymentReadback({ capability, delegation, requestId, route: body.route, bodyHash, now: now(), lease: hostLease });
    assertSuppliedScope(sent, gate);
    if (gate.scope.endpoint !== listing.seller.publicEndpoint) scopeRefused();
    // The live session the gate has just checked.
    const session = sessions.state(gate.jobId);
    if (scope.expiresAt !== Math.min(session.expiresAt, delegation.payload.expiresAt)) scopeRefused();
    const row = inStore((tx) => {
      tx.assertLease(hostLease);
      return hasCommands(tx) ? readCommand(tx, { capabilityDigest: sessionStore.delegatedDigest(Buffer.from(capability, 'utf8')), requestId }) : null;
    });
    if (row !== null && row.bodyHash !== bodyHash) conflict();
    const nothingStored = () => (session.expiresAt <= now() ? refuse('seller_session_expired', 408) : uncertain());
    if (row === null || row.envelope === null) nothingStored();
    const stored = { status: row.status, text: row.text, derivedHeader: row.derivedHeader, peerHeader: row.peerHeader };
    const own = row.state === 'completed' ? storedAnswer(row) : null;
    if (row.state === 'completed' && row.status !== 200) return stored;
    assertPaymentClaim(agent, row);
    const operation = inspectWireOperation(wire.journal, { seller: gate.scope.seller, jobId: row.jobId, path: row.route });
    let answer;
    if (operation.state === 'completed') {
      await agent.revalidateCompletedAnswer({ path: row.route, jobId: row.jobId, outcome: operation.outcome });
      // The payment row's own afterEffect adds the job's signed CREATEs, as it did or would have for the command's answer.
      const outcome = { status: operation.outcome.status, text: operation.outcome.text };
      const { text } = await hookRowOf(row.route)?.afterEffect?.({ jobId: row.jobId, payload: body.payload }, outcome) ?? outcome;
      answer = withSignedCreateTexts(JSON.parse(text));
    } else if (SUSPENSIONS.has(row.state)) return repeatSuspension(row, agent);
    else if (own !== null && !isPaymentInProgress(own)) answer = own;
    else {
      // Accepted and still running with nothing of the payment recorded yet: the job's live attempt is this command's own, or the
      // command was answered in progress, which checked its transaction and payer against the running one.
      const time = now(), running = operation.state === 'pending' && operation.leaseUntil > time &&
        (own !== null || operation.requestHash === wireRequestHash(JSON.parse(row.envelope).payload));
      const ended = operation.state === 'ended' || (operation.state === 'pending' && operation.leaseUntil <= time);
      if (ended) {
        const stillEnded = () => {
          hostLease.assertCurrent();
          const latest = inspectWireOperation(wire.journal, { seller: gate.scope.seller, jobId: row.jobId, path: row.route });
          return latest.state === 'ended' || (latest.state === 'pending' && latest.leaseUntil <= now());
        };
        let unsent;
        try { unsent = await agent.paymentWithheldNeverInvoked?.(row.jobId, stillEnded); } catch { uncertain(); }
        if (unsent === true) {
          // A resume holding a signed suspension reports progress so the buyer can ask for a fresh decision.
          const holdsSignedSuspension = replayOnly && row.pointer !== null && inStore((tx) => {
            tx.assertLease(hostLease);
            return tx.db.prepare(SIGNED_PARENT_SQL).get(row.capabilityDigest, row.requestId);
          });
          if (!holdsSignedSuspension) throw resumeRequired();
        }
      }
      answer = running || agent.retainsPaymentWork(row.jobId) ? PAYMENT_IN_PROGRESS : nothingStored();
    }
    await creditHeld(agent, row.jobId);
    const request = projectionOf(row, gate.scope), text = canonicalize({ request, result: { answer } });
    return text === row.text ? stored : { status: 200, text, derivedHeader: encoded({ envelope: JSON.parse(row.envelope), request }), peerHeader: null };
  };

  // The late reports running in this host, by job: each run's claim and whether its caller has stopped waiting for the chain.
  const lateRuns = new Map();
  const lateDiagnostic = createRefusalDiagnostics(new Set([DELEGATED_COMMANDS_PATH]), now);
  const logLate = (error) => { const line = lateDiagnostic(DELEGATED_COMMANDS_PATH, 408, error); if (line) writeDiagnosticLine(JSON.stringify(line)); };
  // Starts the late payment work of `input` and resolves with its answer, or that it is in progress once PAYMENT_ANSWER_WAIT_MS has passed.
  // Both waits are real time. Work whose payment is not proven within its limit never claims anything, however late its chain read ends.
  const runLatePayment = async (ctx, input) => {
    const { agent } = ctx, { jobId } = input, run = { claim: canonicalize(input), givenUp: false }, timers = [];
    const after = (ms, act) => new Promise((resolve, reject) => { timers.push(setTimeout(() => { try { resolve(act()); } catch (error) { reject(error); } }, ms)); });
    const unproven = after(LATE_PAYMENT_READ_MAX_MS, () => { run.givenUp = true; refuse('late_payment_read_timeout', 408); });
    const waited = after(PAYMENT_ANSWER_WAIT_MS, () => PAYMENT_IN_PROGRESS);
    let answered = false;
    lateRuns.set(jobId, run);
    const work = trackWork(async () => {
      const claimable = (observation) => {
        if (observation?.code !== 'hash-only-signature') clearTimeout(timers[0]);
        return !run.givenUp;
      };
      const answer = await agent.submitLatePayment({ ...input, claimable });
      // The place of a finished order is given back also when its command was already answered; one that fails is left to the next ask.
      if (isFinalPaymentAnswer(answer)) try { releaseUnits(jobId); } catch (error) { logLate(error); }
      return answer;
    }).finally(() => lateRuns.delete(jobId));
    work.catch((error) => { if (answered) logLate(error); });
    try { return await Promise.race([work, unproven, waited]); } catch (error) {
      // The job's own payment is still running in this host, started in time. Before its claim is recorded, the lookup knows this command's.
      if (error?.code === 'seller_state_busy' && (agent.retainsPaymentClaim(jobId, input) || (await readPayment(ctx).catch(() => null))?.status === 200)) return PAYMENT_IN_PROGRESS;
      throw error;
    } finally { answered = true; timers.forEach(clearTimeout); }
  };
  // A payment command whose capability has ended (`ended`, the gate's refusal): the buyer's late report of a payment it made in time.
  const lateReport = async (ctx, ended) => {
    const { rawBody, body: sent, wire, agent } = ctx, { capability, requestId, bodyHash, scope, delegation, body: { route, payload } } = sent;
    const undecided = new SellerTransportError('operation_uncertain', 503);
    try {
      const gate = capabilities.requirePaymentReadback({ capability, delegation, requestId, route, bodyHash, now: now(), lease: hostLease }), { jobId } = gate;
      assertSuppliedScope(sent, gate);
      if (gate.scope.endpoint !== listing.seller.publicEndpoint || payload.jobId !== jobId || payload.payerPayingKey !== gate.scope.buyer
        || scope.expiresAt !== Math.min(sessions.state(jobId).expiresAt, delegation.payload.expiresAt)) scopeRefused();
      const input = { jobId, txHash: paymentTxHash(payload.txHash), payerPayingKey: payload.payerPayingKey, nativePaymentEvidence: payload.nativePaymentEvidence,
        includedBefore: delegation.payload.expiresAt }, running = lateRuns.get(jobId);
      if (running !== undefined && (running.givenUp || running.claim !== canonicalize(input))) refuse('late_payment_busy', 408);
      const paid = running === undefined ? await runLatePayment(ctx, input) : PAYMENT_IN_PROGRESS;
      // Manual review grants no authority for a new signed answer under an expired capability.
      if (paid?.status === 'indeterminate' && paid.reason === 'demos-hash-only-signature') throw undecided;
      // The payment row's own afterEffect adds the job's signed CREATEs, as it does for an answer in time.
      const outcome = { status: 200, text: JSON.stringify(paid) }, decorated = await hookRowOf(route)?.afterEffect?.({ jobId, payload }, outcome) ?? outcome;
      if (decorated.status !== 200) refuse('late_payment_withheld', 408);
      await creditHeld(agent, jobId);
      const text = canonicalize({ request: { requestId, route, jobId, bodyHash }, result: { answer: withSignedCreateTexts(JSON.parse(decorated.text)) } });
      // The seller key signs only for the two parties of the job, whom the buyer's wallet delegation names.
      const parties = wire.bootstrap?.enter(encoded({ delegation }));
      try {
        return { status: 200, text, sessionAnswer: await signSessionAnswer({ wire, publicEndpoint: listing.seller.publicEndpoint, path: DELEGATED_COMMANDS_PATH, requestId,
          requestBytes: Buffer.from(rawBody), status: 200, bodyBytes: Buffer.from(text, 'utf8'), jobId, buyer: gate.scope.buyer, now }) };
      } finally { parties?.end(); }
    } catch (error) {
      if (error === undecided) throw error;
      logLate(error);
      // The late answer's key checks authority after the payment work.
      if (SellerTransportError.isAuthorityTimeout(error)) uncertain();
      throw ended;
    }
  };

  const command = async (ctx) => {
    admitCommandForm(ctx.rawBody, ctx.body);
    const { capability, requestId, bodyHash, scope, delegation, body } = ctx.body;
    // The row's own check of the payload runs before the capability gate reads anything.
    hookRowOf(body.route)?.shape?.(body.payload);
    if (ctx.replayOnly) return body.route === DACS_SELLER_HTTP_PATHS.payments && pointerOf(ctx) === null ? readPayment(ctx) : scopeRefused();
    const requireCapability = () => capabilities.requireDelegatedCapability({ capability, delegation, requestId, route: body.route, bodyHash, now: now(), lease: hostLease });
    let gate;
    try { gate = requireCapability(); } catch (refusal) {
      if (refusal?.code !== 'seller_session_capability_expired' || body.route !== DACS_SELLER_HTTP_PATHS.payments || pointerOf(ctx) !== null) throw refusal;
      return lateReport(ctx, refusal);
    }
    assertSuppliedScope(ctx.body, gate);
    if (gate.scope.endpoint !== listing.seller.publicEndpoint) scopeRefused();
    // Only a payment resumes a withheld CREATE.
    const pointer = pointerOf(ctx);
    if (pointer !== null && body.route !== DACS_SELLER_HTTP_PATHS.payments) scopeRefused();
    const session = liveSession(gate.jobId, gate.generation);
    if (scope.expiresAt !== Math.min(session.expiresAt, delegation.payload.expiresAt)) scopeRefused();
    handle.registerSchema(SCHEMA_ID, SCHEMA);
    const key = { capabilityDigest: sessionStore.delegatedDigest(Buffer.from(capability, 'utf8')), requestId };
    const stored = inStore((tx) => readCommand(tx, key));
    if (stored !== null && stored.bodyHash !== bodyHash) conflict();
    // A stored ID keeps the pointer it was first sent with, except that a suspended payment's own ID replays its suspension either way.
    if (stored !== null && stored.pointer !== pointer && !(stored.pointer === null && signedSuspension(stored))) pointerMismatch();
    // The live check of a replayed co-signature answer whose signature was not yet acknowledged: the capability and its session
    // must still be current when it is written.
    const live = () => { const current = requireCapability(); liveSession(current.jobId, current.generation); };
    if (stored?.state === 'completed') {
      const answer = storedAnswer(stored);
      if (isFinalRefusal(stored.route, stored.status, answer)) {
        return signRefusal(ctx.signCommandAnswer, stored, gate.scope);
      }
      return replayCompleted(ctx.agent, stored, live, answer);
    }
    // A repeat may carry the stored suspension only while the same payment is still withheld.
    if (SUSPENSIONS.has(stored?.state)) return repeatSuspension(stored, ctx.agent);
    const hookCtx = Object.freeze({ jobId: gate.jobId, scope: gate.scope, generation: gate.generation, capabilityDigest: key.capabilityDigest, session,
      lease: hostLease, payload: body.payload, agreementHash: null, request: null });
    const rebuild = rebuildOf(body.route, hookCtx) ?? scopeRefused();
    const flight = `${key.capabilityDigest}:${requestId}`, joined = inFlight.get(flight);
    // The run in progress is never replaced: an identical request joins it and another body or pointer under the ID is a conflict.
    if (joined !== undefined) return joined.bodyHash === bodyHash && joined.pointer === pointer ? joined.answer : conflict();
    const answer = stored?.state === 'pending' ? dispatchStored(ctx, stored, hookCtx, true) : prepareAndSign(ctx, { key, stored, gate, session, rebuild, hookCtx, live });
    inFlight.set(flight, { bodyHash, pointer, answer });
    try { return await answer; } finally { if (inFlight.get(flight)?.answer === answer) inFlight.delete(flight); }
  };

  return { command, handlers: { [DACS_SELLER_HTTP_PATHS.state]: runBaseRead, [DACS_SELLER_HTTP_PATHS.bundleBuyerCopy]: runBaseRead } };
}
