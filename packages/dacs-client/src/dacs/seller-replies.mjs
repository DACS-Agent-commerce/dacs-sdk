import timers from 'node:timers/promises';
import { admitRawJson, canonicalize, checkPresentation, identityBundleHash, isInTime, sha256Hex, vetKey } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_LIMITS, DACS_SELLER_HTTP_PATHS, DACS_SELLER_SESSION_PATHS } from '@kynesyslabs/dacs/wire';
import { OperationError } from '../client-errors.mjs';
import { claimForAddress } from '../signatures.mjs';
import { SELLER_DELEGATION_SAFETY_MARGIN_MS, sellerSessionEnd } from './protocol-purchases.mjs';
import { isRecord } from './chain.mjs';
import { sessionRequest, sessionRequestKey } from './seller-session-records.mjs';

const RETRY_AFTER_MS = 3_000;
const STILL_OPEN_WAIT_MS = 5_000;
const RECORD_WAIT_MS = 1_000;
const QUICK_REPLY_MS = 1_000;
const MAX_ANSWER_BYTES = 61_440;
const MAX_STILL_OPEN_REPLIES = 20;
const PENDING_ERROR = 'context_attempt_pending';
const NEVER_ASKED = ['too-large', 'malformed', 'too-many', 'sender-unknown'];
const admitted = () => ({ refusal: null });
const malformed = () => ({ refusal: 'malformed', reply: { status: 400, code: 'bad_json' } });
const isPendingAnswer = answer => answer?.status === 503 && answer?.body?.error === PENDING_ERROR;
const isPacedAnswer = answer => ['present', 'unattempted'].includes(answer?.body?.status) || isPendingAnswer(answer);

function countPendingReplies(protocol, requestId) {
  const prefix = sessionRequestKey(requestId + '-reply-');
  let count = 0;
  for (const [key, entry] of Object.entries(protocol.sellerRequests ?? {})) {
    if (!key.startsWith(prefix) || !/^[1-9][0-9]*$/.test(key.slice(prefix.length)) || typeof entry?.bodyB64 !== 'string') continue;
    const body = admitRawJson(Buffer.from(entry.bodyB64, 'base64url'));
    if (isPendingAnswer(body?.answer)) count++;
  }
  return count;
}

function readReply(bytes, { jobId, buyer, seller }) {
  try {
    const message = admitRawJson(bytes, { maxBytes: DACS_SELLER_HTTP_LIMITS.maxRequestBodyBytes });
    if (message?.jobId !== jobId || canonicalize(message) !== Buffer.from(bytes).toString()) return null;
    const size = Object.keys(message).length;
    if (message.kind === 'none') return size === 2 ? message : null;
    if (message.buyer !== buyer || message.seller !== seller) return null;
    if (message.kind === 'challenge') return size === 5 && Object.hasOwn(message, 'idempotencyKey') ? message : null;
    if (['identity', 'record'].includes(message.kind) && size === 6 && isRecord(message.identityBundle) && Object.hasOwn(message, 'requirement')) return message;
  } catch { /* The presentation limit counts unreadable messages too. */ }
  return null;
}

function requestFor(protocol, index, answer) {
  const { sessionBegin, sessionCommandCapability, sessionDelegation: { payload, signature } } = protocol;
  if (answer && Buffer.byteLength(canonicalize(answer.body)) > MAX_ANSWER_BYTES) throw new OperationError('seller_request_invalid', 'the reply answer exceeds its byte limit');
  const body = { requestId: sessionBegin.requestId + '-reply-' + index, jobId: sessionBegin.scope.jobId,
    capability: sessionCommandCapability.token, delegation: { payload, signature }, answer };
  sessionRequest(body, canonicalize(body));
  return body;
}

// clientFor must supply the purchase's approved delegated command client, including its durable request records.
export function createBuyerReplies({ db, ops, clock, clientFor }) {
  if ([db?.prepare, ops?.get, clock, clientFor].some(fn => typeof fn !== 'function')) throw new TypeError('seller_replies_ports_required');
  return async function replies({ operation, presentation, signal, signedRecord, savedRecord }) {
    const { id, accountId, terms } = operation, { jobId } = terms.protocol;
    const buyer = claimForAddress(terms.buyer.wallet), seller = terms.seller.claim;
    const { sessionBegin, contextAcceptance: { requestId: commandId } } = operation.state.protocol;
    const latest = () => db.prepare('SELECT state, challenge, digest FROM identity_challenges WHERE operation_id = ? ORDER BY position DESC LIMIT 1').get(id);
    function challengeOf(row) {
      if (row && sha256Hex(row.challenge) === row.digest) return JSON.parse(row.challenge);
      throw new OperationError('seller_question_invalid', 'The saved challenge cannot be verified.');
    }
    function read() {
      const op = ops.get(accountId, id), p = op?.state.protocol, scope = p?.sessionBegin?.scope;
      const command = p?.delegatedCommandHandoffs?.[commandId];
      if (!db.prepare('SELECT 1 FROM operations WHERE id = ? AND account_id = ? AND job_id = ? AND withdrawn_at IS NULL').get(id, accountId, jobId)
        || op?.status !== 'agreement_pending' || op.terms.protocol.partyCheck !== 'two-sided' || p.session !== 'vet-pending'
        || op.terms.protocol.jobId !== jobId || op.terms.seller.claim !== seller || op.terms.buyer.wallet !== terms.buyer.wallet
        || !terms.protocol.requirement || !op.terms.protocol.requirement || canonicalize(op.terms.protocol.requirement) !== canonicalize(terms.protocol.requirement)
        || scope?.jobId !== jobId || scope.buyer !== buyer || scope.seller !== seller || sessionBegin.requestId !== p.sessionBegin.requestId
        || p.contextAcceptance?.requestId !== commandId || command?.stage !== 'pending' || command.route !== DACS_SELLER_HTTP_PATHS.context
        || p.sellerRequests?.[sessionRequestKey(commandId)]?.path !== DACS_SELLER_SESSION_PATHS.commands || p.sellerSuspension) return null;
      const row = latest(), time = clock();
      return isInTime(time, Math.min(Date.parse(op.expiresAt), sellerSessionEnd(p), p.sessionDelegation.payload.expiresAt - SELLER_DELEGATION_SAFETY_MARGIN_MS))
        && (!row || isInTime(time, challengeOf(row).until)) ? p : null;
    }
    function matches(message) {
      if (!message.identityBundle) return true;
      const row = latest(), bundle = message.identityBundle;
      if (!row || !['issued', 'accepted'].includes(row.state) || bundle.presentedBy !== seller
        || canonicalize(message.requirement) !== canonicalize(terms.protocol.requirement)) return false;
      const challenge = challengeOf(row);
      return challenge.for.session.job === jobId && challenge.for.evaluator === buyer && challenge.for.subject === seller
        && bundle.sessionNonce === challenge.nonce && isInTime(clock(), challenge.until);
    }
    const ok = body => ({ status: 200, body });
    async function lookup(message) {
      const bundle = message.identityBundle, accepted = presentation.accepted(jobId);
      if (accepted && canonicalize(accepted.presented.bundle) !== canonicalize(bundle)) return null;
      const record = await savedRecord();
      if (record) return accepted ? ok({ status: 'present', record }) : null;
      // Linearize the negative answer after the asynchronous reads. A consumed nonce,
      // an operation mark or a decision in this same SQLite snapshot rules it out.
      const row = !accepted && db.prepare(`SELECT c.state, c.challenge, c.digest
        FROM identity_challenges c JOIN operations o ON o.id = c.operation_id
        WHERE o.id = ? AND o.job_id = ? AND o.vet_operation_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM directed_vet_rows WHERE key = ?)
        ORDER BY c.position DESC LIMIT 1`).get(id, jobId, vetKey(buyer, jobId));
      if (row?.state === 'issued' && checkPresentation(bundle, challengeOf(row)).ok) {
        return ok({ status: 'unattempted', issuer: buyer, jobId, bundleHash: identityBundleHash(bundle),
          requirementHash: sha256Hex(canonicalize(message.requirement)) });
      }
      return ok({ status: 'indeterminate' });
    }
    if (signal.aborted || !read()) return null;
    return runSellerReplies({ client: await clientFor(operation), read, commandId, signal, presentation, matches,
      signedRecord: async (_, known) => {
        // Acceptance can commit before the decision. decision(job) reuses a concurrently saved row.
        const record = (known ? await savedRecord() : null) ?? await signedRecord();
        return record && ok(record);
      }, savedRecord: lookup });
  };
}

// read returns the latest purchase protocol or null once the purchase ends. Abort the outstanding poll when the command ends.
export async function runSellerReplies({ client, read, commandId, signal, presentation, matches, signedRecord, savedRecord }) {
  const current = () => {
    const protocol = signal.aborted ? null : read();
    const command = protocol?.sellerRequests?.[sessionRequestKey(commandId)];
    return command && !command.answer ? protocol : null;
  };
  const initial = current();
  if (!initial) return null;
  const { requestId, scope } = initial.sessionBegin;
  const saved = (protocol, index) => protocol.sellerRequests[sessionRequestKey(requestId + '-reply-' + index)];
  // A retry finishes the current group of 20. Only re-entry at its boundary
  // opens another group, and concurrent polls cannot move this call's limit.
  const pending = countPendingReplies(initial, requestId);
  const pendingLimit = pending + MAX_STILL_OPEN_REPLIES - pending % MAX_STILL_OPEN_REPLIES;
  let index = 1;
  let refusal = null;

  async function answerTo(input, message, previous) {
    if (message?.kind === 'challenge') {
      const given = await presentation.issue(input);
      refusal = given.refusal;
      if (refusal === null) return { status: 200, body: given.challenge };
      if (NEVER_ASKED.includes(refusal)) return null;
      if (refusal === 'still-open') {
        const active = current();
        if (!active) return null;
        if (countPendingReplies(active, requestId) >= pendingLimit) {
          throw new OperationError('seller_reply_repeat_limit', 'The seller repeated a pending question too many times.');
        }
        await timers.setTimeout(STILL_OPEN_WAIT_MS, undefined, { signal });
        if (!current()) return null;
      }
      return { status: given.reply.status, body: { error: given.reply.code } };
    }
    if (message?.kind === 'identity') {
      const accepted = presentation.accepted(message.jobId);
      const known = accepted && canonicalize(accepted.presented.bundle) === canonicalize(message.identityBundle);
      const taken = known ? await presentation.limited(input, admitted) : await presentation.receive(input);
      refusal = taken.refusal;
      if (refusal !== null || !current()) return null;
      return signedRecord(message, known);
    }
    if (message?.kind === 'record') {
      const result = await presentation.limited(input, admitted);
      if (result.refusal !== null || !current()) return null;
      // The prior answer travels in the durable poll, including across restarts.
      if (isPacedAnswer(previous)) {
        await timers.setTimeout(isPendingAnswer(previous) ? STILL_OPEN_WAIT_MS : RECORD_WAIT_MS, undefined, { signal });
        if (!current() || (matches && !matches(message))) return null;
      }
      const record = await savedRecord(message);
      if (record?.body.status !== 'indeterminate') return record;
      await timers.setTimeout(RECORD_WAIT_MS, undefined, { signal });
      return current() ? savedRecord(message) : null;
    }
    const result = await presentation.limited(input, message ? admitted : malformed);
    return message && result.refusal === null ? 'none' : null;
  }

  let next = null;
  for (let protocol = initial; protocol; protocol = current()) {
    // A competing process may have advanced the request while this one waited.
    while (saved(protocol, index + 1)) index++;
    const prior = saved(protocol, index);
    const body = prior ? admitRawJson(Buffer.from(prior.bodyB64, 'base64url')) : next ?? requestFor(protocol, index, null);
    if (prior && (prior.path !== DACS_SELLER_SESSION_PATHS.replies || (index === 1 ? body.answer !== null : body.answer?.to !== requestId + '-reply-' + (index - 1))
      || Buffer.from(canonicalize(requestFor(protocol, index, body.answer))).toString('base64url') !== prior.bodyB64)) {
      throw new OperationError('stored_request_mismatch', 'The saved reply does not match this session.');
    }
    refusal = null;
    let delay = RETRY_AFTER_MS;
    try {
      // The session client commits the ID and exact bytes together before the first write.
      const start = Date.now();
      const reply = await client.replies({ body, signal, current });
      const latest = current();
      if (!latest) return null;
      if (saved(latest, index + 1)) continue;
      const claim = reply.sender();
      const input = { connection: reply.connection, sender: () => claim, bytes: reply.bytes };
      if (claim !== scope.seller) {
        if (!reply.retryable) refusal = (await presentation.limited(input, malformed)).refusal;
      } else {
        const message = readReply(input.bytes, scope);
        const answer = await answerTo(input, message && matches && !matches(message) ? null : message, body.answer);
        const active = current();
        if (!active) return refusal;
        if (saved(active, index + 1)) continue;
        if (answer === 'none') {
          if (Date.now() - start >= QUICK_REPLY_MS) delay = 0;
        } else if (answer) {
          next = requestFor(active, index + 1, { to: body.requestId, ...answer });
          index++;
          continue;
        }
      }
    } catch (error) {
      // Go on only with the reply another process saved here. Without one, the same request would be refused again.
      const latest = !prior && error?.code === 'stored_request_mismatch' ? current() : null;
      if (latest && saved(latest, index)) continue;
      if (error instanceof OperationError && !signal.aborted) throw error;
      if (error?.causeCode === 'oversized') refusal = 'too-large';
    }
    if (!current()) return refusal;
    if (delay) {
      try { await timers.setTimeout(delay, undefined, { signal }); } catch (error) { if (!signal.aborted) throw error; }
    }
  }
  return null;
}
