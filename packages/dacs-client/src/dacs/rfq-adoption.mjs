import { os, same } from './rfq-values.mjs';
import { createBuyerDriver, stopOwed } from './negotiation-driver.mjs';
import { matchesSellerTurn, openQuestion, suggest, suggestionTarget, wellFormed } from './negotiation-answer.mjs';
import { createTalkLoops, rest, talkEnd } from './negotiation-repeat.mjs';
import { createNegotiationGate } from './negotiation-gate.mjs';
import { startLimits } from './negotiation-buyer-rules.mjs';
import { admission } from './negotiation-authority.mjs';
import { firstTurnDeadline, talkWindow } from './negotiation-clock.mjs';
import { withBuyerLock } from './negotiation-store.mjs';
import { reading, write } from './negotiation-inbox.mjs';
import { refusedProposal, view } from './negotiation-view.mjs';
import { buyerWait, proposal } from './negotiation-agreement-time.mjs';
import { addressForClaim } from './read-only-address.mjs';
import { classifyPurchase, isCanonicalJobId, validateRfqProposal } from './negotiation-core.mjs';
import { DACS_SELLER_HTTP_LIMITS, purchaseDeal } from '@kynesyslabs/dacs/wire';
import { exactKeys } from './agreement-context-consumer.mjs';
import { agreementTerms, purchaseDelivered, deliveryNotice } from './purchase-protocol.mjs';
import { rangeApprovalMatches, valuesDigest } from './rfq-approval.mjs';
import { contentHash, baseUnits } from '@kynesyslabs/dacs/canonical';
import { OperationError } from '../client-errors.mjs';
import { isRange, checkedRange } from './rfq-selection.mjs';

const rangeSelection = (listing, pin) => checkedRange(classifyPurchase, listing, pin);

const EVENT = 'protocol_agreement_adopted';
const CLOCK = 'purchase_clock';
const ADVANCED = new Set(['awaiting_approval', 'approved', 'payment_handoff', 'broadcast_reported', 'payment_uncertain', 'settled_verified']);
const HELD = new Set(['denied', 'changed', 'store', 'held', 'entry']);
const FIELDS = ['jobId', 'agreementHash', 'price', 'payee', 'deadline'];
const refuse = code => ({ ok: false, code });
class Refusal extends Error {}
function requireThat(condition, code = 'changed') {
  if (!condition) throw new Refusal(code);
}

function failure(error, fallback = 'store') {
  if (error instanceof Refusal) return refuse(error.message);
  const code = error?.code;
  if (code === 'approval_missing') return refuse('missing');
  if (code === 'approval_unreadable') return refuse('store');
  if (code === 'approval_renewal_required') return refuse('paused');
  if (code === 'buyer_access_closed') return refuse('denied');
  if (['client_not_wired', 'seller_agent_unavailable', 'tp1_authority_required'].includes(code)) return refuse('runtime');
  if (['approval_withdrawn', 'approval_terminal', 'writes_stopped'].includes(code)) return refuse('stopped');
  if (['session_key_expired', 'peer_delegation_expired', 'seller_authority_timeout', 'stop_check_timeout', 'ETIMEDOUT'].includes(code)
    || error?.name === 'TimeoutError') return refuse('expired');
  if (['ECONNREFUSED', 'ECONNRESET', 'ENETUNREACH', 'EHOSTUNREACH', 'ENOTFOUND'].includes(code ?? error?.cause?.code)) return refuse('offline');
  if (['seller_transport_changed', 'seller_agent_changed'].includes(code) || (typeof code === 'string' && code.startsWith('approval_'))) return refuse('changed');
  return refuse(fallback);
}

function projection(input) {
  requireThat(input != null, 'missing');
  let copy;
  try { copy = structuredClone(input); } catch { throw new Refusal('invalid'); }
  requireThat(exactKeys(copy, FIELDS) && exactKeys(copy.price, ['amount', 'currency']), 'invalid');
  const { jobId, agreementHash, price, payee, deadline } = copy;
  requireThat(isCanonicalJobId(jobId) && typeof agreementHash === 'string' && /^[a-f0-9]{64}$/.test(agreementHash)
    && typeof price.amount === 'string' && /^(0|[1-9][0-9]{0,17})(\.[0-9]{0,8}[1-9])?$/.test(price.amount)
    && price.currency === 'DEM' && Number.isSafeInteger(deadline), 'invalid');
  const amountOs = baseUnits(price.amount, 9);
  requireThat(amountOs !== '0' && BigInt(amountOs) <= BigInt(Number.MAX_SAFE_INTEGER), 'agreement');
  return { jobId, agreementHash, price: { ...price, amountOs }, payee, deadline };
}

function scopeOf(row, feeLimits) {
  requireThat(row, 'missing');
  const p = row.state.protocol, saved = p?.sessionBegin?.approvalSnapshot;
  const pending = row.status === 'agreement_pending';
  if (['cancelled', 'expired', 'terms_changed', 'agreement_rejected'].includes(row.status) && !p?.transfer) throw new Refusal('stopped');
  requireThat(pending || (ADVANCED.has(row.status) && row.terms.price));
  requireThat(!p?.sellerSuspension, 'paused');
  requireThat(row.kind === 'purchase' && isRange(row) && rangeApprovalMatches(row, saved, feeLimits));
  const { generation, expiresAt, scope } = p.sessionCommandCapability ?? {};
  const { jobId, buyer, seller, listingPin, payee, rail } = p.challengeScope;
  requireThat(Number.isSafeInteger(generation) && generation > 0 && scope?.generation === generation
    && scope.expiresAt === expiresAt && scope.agreementHash === null && scope.contextScopeHash === p.contextScopeHash
    && scope.jobId === jobId && scope.buyer === buyer && scope.seller === seller && same(scope.listingPin, listingPin)
    && saved.signedRev && p.sessionDelegation.payload.expiresAt === saved.currentDeadline && expiresAt === saved.currentDeadline);
  if (pending) requireThat(!p.commitment && !p.plan && !p.planned && !p.anchorWrite && p.stage !== 'seller-committed');
  return { jobId, buyer, seller, listing: listingPin, payee, rail: rail.railId, paymentPhaseIndex: 2 };
}

function checkedAgreement(row, input, feeLimits) {
  const scope = scopeOf(row, feeLimits), p = row.state.protocol;
  const { jobId, agreementHash, price, payee, deadline } = input;
  requireThat(jobId === scope.jobId && payee === scope.payee);
  const { timeoutSec } = rangeSelection(p.listing, scope.listing);
  try {
    validateRfqProposal({ rfqProposalVersion: '1', price: { amount: price.amount, currency: price.currency } }, p.listing.pricing);
  } catch { throw new Refusal('agreement'); }
  const end = p.sessionBegin.scope.expiresAt, through = end - 1_800_000;
  const generatedAt = deadline - p.listing.terms.deadlineSecAfterCommit * 1000;
  requireThat(end < deadline && generatedAt >= Date.parse(row.terms.preparedAt)
    && generatedAt <= through - timeoutSec * 1000 - 30_000, 'agreement');
  const agreement = { hash: agreementHash, terms: { ...scope, price, deadline } };
  if (row.terms.price) requireThat(same(agreement, p.agreement));
  return { agreement, generatedAt, through };
}

function pricedRow(row, agreement, feeLimits, approvalSnapshot) {
  const p = row.state.protocol, { price, payee, deadline } = agreement.terms;
  const agreementBinding = { agreementHash: agreement.hash, generation: p.sessionCommandCapability.generation };
  const terms = { ...row.terms, agreementHash: agreement.hash, price, seller: { ...row.terms.seller, payee }, deadline };
  const termsHash = contentHash(terms), revision = p.revision ?? 0;
  const protocol = { ...p, agreement, agreementBinding, valuesDigest: valuesDigest({ terms, termsHash }, feeLimits),
    revision: revision + 1, progressGeneration: (p.progressGeneration ?? revision) + 1 };
  if (approvalSnapshot) protocol.sessionBegin = { ...p.sessionBegin, approvalSnapshot };
  const next = { ...row, terms, termsHash, state: { ...row.state, protocol } };
  requireThat(rangeApprovalMatches(next, protocol.sessionBegin.approvalSnapshot, feeLimits));
  return next;
}

function eventOf(row) {
  const { agreementBinding, valuesDigest } = row.state.protocol;
  return { jobId: row.terms.protocol.jobId, ...agreementBinding, termsHash: row.termsHash, valuesDigest };
}

// The operation lock authenticates the page. A local buyer holds the job lock across
// both the pointer swap and the purchase transaction. Only the latter writes a price.
export function createBuyerAdoption({ db, ops, transaction, now, feeLimits, verify, check }) {
  const steady = performance.now(), started = now();
  function clock(row, history, observed) {
    const tick = performance.now();
    let at = Math.max(observed, Date.parse(row.updatedAt), now(), Math.floor(performance.timeOrigin + tick),
      started + Math.floor(tick - steady));
    for (const event of history) if (event.type === CLOCK) at = Math.max(at, event.data.lastClock);
    requireThat(Number.isSafeInteger(at), 'runtime');
    return at;
  }

  function recordClock(id, history, at) {
    if (!history.some(event => event.type === CLOCK && event.data?.lastClock >= at)) {
      ops.record(id, CLOCK, { lastClock: at });
    }
  }

  function timeCheck(row, observed, through, end, persist = true) {
    const history = ops.history(row.id), at = clock(row, history, observed);
    const replay = Boolean(row.terms.price);
    const limit = replay ? end - 1 : through;
    if (at <= limit) return { at, code: null };
    if (persist) recordClock(row.id, history, at);
    return { at, code: replay ? 'expired' : 'late' };
  }

  function checkAfter(fallback, observed, through, end) {
    const latest = ops.get(fallback.accountId, fallback.id) ?? fallback;
    return timeCheck(latest, observed, through, end, true);
  }

  function runChecked(row, observed, through, end, persist) {
    const pre = timeCheck(row, observed, through, end, persist);
    if (pre.code) return { at: pre.at, code: pre.code };
    let approvalSnapshot;
    try { approvalSnapshot = check(row, pre.at); }
    catch (error) {
      const post = timeCheck(row, pre.at, through, end, persist);
      if (post.code) return { at: post.at, code: post.code };
      throw error;
    }
    const post = timeCheck(row, pre.at, through, end, persist);
    if (post.code) return { at: post.at, code: post.code };
    return { at: post.at, code: null, approvalSnapshot };
  }

  function load({ accountId, id }) {
    const row = ops.get(accountId, id);
    scopeOf(row, feeLimits);
    const owner = db.prepare('SELECT job_id, withdrawn_at FROM operations WHERE account_id = ? AND id = ?').get(accountId, id);
    requireThat(owner?.job_id === row.terms.protocol.jobId);
    requireThat(owner.withdrawn_at === null, 'stopped');
    return row;
  }

  async function save(before, input, current, local) {
    const { agreement, through, generatedAt } = checkedAgreement(before, input, feeLimits);
    if (local) requireThat(same(local.terms, agreement.terms));
    const end = Date.parse(before.expiresAt);
    const initial = timeCheck(before, 0, through, end, true);
    let observed = initial.at;
    if (initial.code) return refuse(initial.code);
    try { await verify(before, input.deadline); }
    catch (error) {
      const after = checkAfter(before, observed, through, end);
      if (after.code) return refuse(after.code);
      return failure(error, 'proof');
    }
    const verified = checkAfter(before, observed, through, end);
    observed = verified.at;
    if (verified.code) return refuse(verified.code);
    if (local) {
      let rechecked;
      try { rechecked = await local.recheck(); }
      catch (error) {
        const after = checkAfter(before, observed, through, end);
        if (after.code) return refuse(after.code);
        throw error;
      }
      observed = Math.max(observed, rechecked);
      const after = checkAfter(before, observed, through, end);
      observed = after.at;
      if (after.code) return refuse(after.code);
    }
    function write(reload) {
      const row = load(before), p = row.state.protocol, { generation } = p.sessionCommandCapability;
      const replay = Boolean(row.terms.price);
      requireThat(generation === before.state.protocol.sessionCommandCapability.generation
        && p.sessionBegin.approvalSnapshot.signedRev === before.state.protocol.sessionBegin.approvalSnapshot.signedRev);
      if (replay) requireThat(same(p.agreement, agreement));
      else requireThat(!reload && same(row, before));
      const history = ops.history(row.id);
      const ends = history.filter(e => e.type === 'purchase_talk_end');
      requireThat(ends.length === 1 && same(ends[0].data, { jobId: input.jobId, talkEnd: through, expiresAt: through + 1_800_000 }));
      const events = history.filter(e => e.type === EVENT);
      requireThat(replay ? events.length === 1 && same(events[0].data, eventOf(row)) : !events.length);
      const checked = runChecked(row, observed, through, end, false);
      observed = checked.at;
      if (checked.code) throw new Refusal(checked.code);
      const { approvalSnapshot } = checked;
      if (!local) {
        const { jobId, agreementHash, price: { amount, currency }, payee, deadline } = input;
        let allowed;
        try {
          allowed = current({ accountId: row.accountId, operationId: row.id, jobId, generation },
            { jobId, agreementHash, price: { amount, currency }, payee, deadline }) === true;
        } catch (error) {
          const after = timeCheck(row, observed, through, end, false);
          observed = after.at;
          if (after.code) throw new Refusal(after.code);
          throw error;
        }
        const after = timeCheck(row, observed, through, end, false);
        observed = after.at;
        if (after.code) throw new Refusal(after.code);
        requireThat(allowed, 'denied');
      }
      if (!replay) {
        const next = pricedRow(row, agreement, feeLimits, approvalSnapshot), at = observed;
        requireThat(local || generatedAt - at <= DACS_SELLER_HTTP_LIMITS.maxClockSkewMs, 'offline');
        const result = db.prepare(`UPDATE operations SET terms = ?, terms_hash = ?, state = ?, updated_at = ?
          WHERE account_id = ? AND id = ? AND job_id = ? AND kind = 'purchase' AND status = 'agreement_pending'
          AND withdrawn_at IS NULL AND expires_at = ? AND terms_hash = ? AND terms = ? AND state = ?`)
          .run(JSON.stringify(next.terms), next.termsHash, JSON.stringify(next.state), new Date(at).toISOString(),
            row.accountId, row.id, input.jobId, row.expiresAt, row.termsHash, JSON.stringify(row.terms), JSON.stringify(row.state));
        if (result.changes === 0) return write(true);
        requireThat(result.changes === 1);
        ops.appendEvent(row.id, EVENT, eventOf(next));
        const afterEvent = timeCheck(row, at, through, end, false);
        observed = afterEvent.at;
        if (afterEvent.code) throw new Refusal(afterEvent.code);
        if (observed > at) ops.appendEvent(row.id, CLOCK, { lastClock: observed });
        const afterClock = timeCheck(row, observed, through, end, false);
        observed = afterClock.at;
        if (afterClock.code) throw new Refusal(afterClock.code);
      }
      return { ok: true, value: agreement };
    }
    try { return transaction(db, () => write(false)); }
    catch (error) {
      // The clock survives a rollback of the price and its adoption event.
      if (error instanceof Refusal && (error.message === 'late' || error.message === 'expired')) {
        checkAfter(before, observed, through, end);
      }
      throw error;
    }
  }

  async function project(holder, operation, handoff) {
    try {
      if (arguments.length !== 3 || !operation?.accountId || !operation.id) return refuse('invalid');
      if (typeof holder?.withOperation !== 'function') return refuse('runtime');
      const input = projection(handoff), { accountId, id } = operation;
      let saved;
      const answer = await holder.withOperation(accountId, id, async current => {
        requireThat(typeof current === 'function', 'runtime');
        saved = await save(load({ accountId, id }), input, current);
        return saved;
      });
      requireThat(saved && same(answer, saved), 'runtime');
      return saved;
    } catch (error) { return failure(error); }
  }

  async function adopt(host, operation, hash) {
    if (arguments.length !== 3 || !operation?.accountId || !operation.id) return refuse('invalid');
    const hooks = ['withJob', 'read', 'authorized', 'clock', 'resolve', 'swap'];
    if (hooks.some(name => typeof host?.[name] !== 'function')) return refuse('runtime');
    try {
      const { accountId, id } = operation, { jobId } = load({ accountId, id }).terms.protocol;
      const run = async () => {
        const row = load({ accountId, id }), end = Date.parse(row.expiresAt), cutoff = end - 1_800_000;
        requireThat(row.terms.protocol.jobId === jobId);
        const pointer = { operationId: row.id, jobId, agreementHash: hash };
        const adopted = row.terms.price && { agreementHash: row.terms.agreementHash, amountOs: row.terms.price.amountOs };
        const pre = runChecked(row, 0, cutoff, end, true);
        if (pre.code) return refuse(pre.code);
        let seen, rejected;
        function snapshot(job) {
          requireThat(job, 'missing');
          requireThat(!job.adopted || same(job.adopted, adopted));
          return job;
        }
        function retained(job) {
          snapshot(job);
          requireThat(job.stopped === false, 'stopped');
          if (seen.commitment) requireThat(same(job.commitment, seen.commitment), 'commitment');
          if (job.commitment) {
            requireThat(adopted && job.commitment.pattern === 'rfq' && job.commitment.agreementHash === hash, 'commitment');
          } else if (job.talk?.terminal) throw new Refusal(job.talk.terminal);
          return job;
        }
        const gate = {
          withJob: (_, run) => run(),
          read: async id => {
            try { seen = snapshot(await host.read(id)); }
            catch (error) { rejected = failure(error); throw error; }
            return { ...seen, priceTalk: true, ...(adopted && { adopted }) };
          },
          clock: async id => {
            let at;
            try { at = await host.clock(id); }
            catch (error) {
              const latest = ops.get(accountId, row.id);
              if (latest) timeCheck(latest, 0, cutoff, end, true);
              throw error;
            }
            const latest = ops.get(accountId, row.id);
            if (!latest || !Number.isSafeInteger(at)) return at;
            return timeCheck(latest, at, cutoff, end, true).at;
          },
          talkAllowed: typeof host.talkAllowed === 'function' ? id => host.talkAllowed(id) : undefined,
          resolve: (...args) => host.resolve(...args),
          authorized: (job, ...args) => job.role === 'buyer' && job.operationId === row.id
            && job.preparedAt === Date.parse(row.terms.preparedAt) && job.talk?.endsAt === cutoff
            && ['session', 'approval', 'command', 'delegation'].every(field => job.ends?.[field] === end)
            && same(job.authority?.verifiedListing?.listing, row.state.protocol.listing)
            && host.authorized(job, ...args),
          swap(job, purchase, through) {
            try {
              const latest = load(row);
              const checked = runChecked(latest, 0, cutoff, end, true);
              if (checked.code) throw new Refusal(checked.code);
              return same(latest, row) && host.swap(job, purchase, through);
            } catch (error) { rejected = failure(error); throw error; }
          },
        };
        const result = await purchaseDeal(gate, jobId, hash, 'adopt');
        if (!result.ok) {
          const latest = ops.get(accountId, row.id);
          const after = latest ? timeCheck(latest, 0, cutoff, end, true) : null;
          if (after?.code) return refuse(after.code);
          return rejected ?? result;
        }
        const terms = agreementTerms(result.value.agreement);
        const { amount, currency } = terms.price;
        const input = projection({ jobId, agreementHash: hash, price: { amount, currency }, payee: terms.payee, deadline: terms.deadline });
        async function recheck() {
          const pointed = retained(await host.read(jobId));
          requireThat(await gate.authorized(pointed, hash, 'adopt') === true, 'denied');
          if (!pointed.commitment) requireThat(await gate.talkAllowed(jobId) === true, 'denied');
          const observed = await gate.clock(jobId);
          requireThat(Number.isSafeInteger(observed), 'runtime');
          const latest = retained(await host.read(jobId));
          requireThat(same(latest.talk?.purchase, pointer) && latest.lifecycle?.revision === seen.lifecycle.revision
            && latest.talk.revision === seen.talk.revision + (seen.talk.purchase ? 0 : 1));
          return observed;
        }
        return save(row, input, null, { terms, recheck });
      };
      let saved;
      const answer = await host.withJob(jobId, async () => {
        saved = await run();
        return saved;
      });
      requireThat(saved && same(answer, saved), 'runtime');
      return saved;
    } catch (error) { return failure(error); }
  }
  return { adopt, project };
}

const changed = () => refuse('changed');
const ok = value => ({ ok: true, value });
const without = (value, ...keys) => Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)));
const untimed = talk => without(talk, 'revision', 'lastClock');
function bound({ id, accountId, terms, state }, { binding, operationId, limits, terms: timing }) {
  const { listingId, version, contentHash } = terms.listing, { pin, listing } = binding.authority.verifiedListing;
  return operationId === id && binding.operationId === id && binding.accountId === accountId
    && binding.jobId === terms.protocol.jobId && binding.seller === terms.seller.claim
    && same(pin, { listingId, version, contentHash }) && same(pin, limits.listing)
    && same(listing, state.protocol.listing) && timing.preparedAt === Date.parse(terms.preparedAt);
}

export async function cancelStopped(host, row, cancel, requested = false) {
  const { jobId } = row.terms.protocol;
  const decision = await withBuyerLock(host, jobId, async ({ talk, lifecycle, stopped, payment }) => {
    if (!talk || talk.operationId !== row.id || typeof stopped !== 'boolean') return 'held';
    if (!requested && !talk.buyerStopped && !talk.stop && !stopped &&
        !talk.incoming?.some(row => row.type === 'abort' && row.eligible)) return null;
    if (!talk.buyerStopped) await write(host, talk, { ...talk, buyerStopped: true, paused: true, lastClock: reading(host, talk) });
    if (['checking', 'paid', 'delivered'].includes(payment) || row.state.protocol.transfer ||
        !['agreement_pending', 'awaiting_approval', 'approved'].includes(row.status)) return 'held';
    return talk.closedAt != null && lifecycle?.agreement?.finalized ? 'cancel' : 'held';
  });
  if (decision !== 'cancel') return decision && refuse(decision);
  if (!cancel) return refuse('held');
  const result = await cancel({ accountId: row.accountId, operationId: row.id }, true);
  return refuse(result?.cancelled === true ? 'stopped' : 'held');
}

export function buyerTalkService({ host, read, setTalkEnd, entry, checks, purchase, payment, unpaid, cancel, sleep }) {
  if (host.openStore) host = { ...host, ...host.openStore({ checks }) };
  const workers = new Map(), busy = new Set(), checkHolds = new Map();
  let driver;
  function workerOf(jobId) {
    if (!workers.has(jobId)) workers.set(jobId, (driver ??= createBuyerDriver(host))(jobId));
    return workers.get(jobId);
  }
  async function release(jobId) {
    const worker = workers.get(jobId);
    workers.delete(jobId);
    await worker?.close();
  }
  const loops = createTalkLoops({ now: () => host.clock.read(0), sleep, finished: release,
    status: jobId => workers.get(jobId)?.status(), wait: (jobId, signal) => workers.get(jobId)?.wait(signal),
    async step(input, signal) {
      if (owned(input)?.status !== 'agreement_pending') return false;
      try { await stepWithChecks({ ...input, signal }, true); } catch { /* The next repeat takes this step again. */ }
      return workers.has(input.jobId);
    } });
  function owned({ operationId, token, jobId }) {
    const row = read(operationId, token), { terms: t } = row;
    return row.id === operationId && row.kind === 'purchase' && row.accountId === host.accountId
      && t.buyer.accountId === row.accountId && t.buyer.wallet === addressForClaim(host.buyer)
      && t.protocol.jobId === jobId && t.protocol.partyCheck === 'two-sided' && isRange(row)
      && t.protocol.substrate === 'source-pinned-native-rfq' && contentHash(t) === row.termsHash ? row : null;
  }
  async function startTalk(input) {
    const row = owned(input), { operationId, jobId, limits } = input;
    if (row?.status !== 'agreement_pending' || row.terms.price) return changed();
    const listing = row.state.protocol.listing, choice = rangeSelection(listing, row.terms.listing);
    const live = await host.readAdmission(jobId, { operationId, limits, consent: input.consent });
    if (!live?.ok) return refuse('denied');
    const { binding, consent, availableOs } = live.value;
    if (choice.initiator !== 'buyer' || consent?.initiator !== 'buyer' || consent.oneAgreement !== true
        || binding?.buyer !== host.buyer || !limits || !same(limits, live.value.limits)) return changed();
    const terms = { preparedAt: Date.parse(row.terms.preparedAt), timeoutSec: choice.timeoutSec,
      deadlineSecAfterCommit: listing.terms.deadlineSecAfterCommit, listingEnd: listing.validity.notAfter ?? null };
    const facts = { operationId, jobId, limits, consent, binding, terms };
    if (!bound(row, facts)) return changed();
    const { sessionEnd } = talkWindow(terms, limits.until), now = host.clock.read(terms.preparedAt);
    if (sessionEnd !== binding.sessionEnd || !startLimits(limits, choice.range,
      { now, seller: binding.seller, jobId, listing: limits.listing })) return refuse('limits');
    const cost = BigInt(baseUnits(limits.topPrice, 9)) + os(binding.payFeeCeilingOs);
    if (cost > os(binding.capOs) || cost > os(availableOs)) return refuse('budget');
    const saved = await host.journal.start(facts);
    if (!saved.ok) return saved;
    if (saved.value.sessionEnd !== sessionEnd || owned(input)?.termsHash !== row.termsHash) return changed();
    return ok(await setTalkEnd(operationId, jobId, sessionEnd));
  }
  // The seller's accepted context completes both checks. A refused save keeps that context, and the same call saves again.
  async function afterContext(result) {
    const { terms, state: { protocol: p } } = result.operation;
    if (!isRange(result.operation) || p.contextAcceptance?.resolved?.disposition !== 'present') return result;
    const saved = await host.saveChecks(terms.protocol.jobId);
    if (!saved.ok) throw new OperationError('talk_checks_unsaved', 'The results of both checks could not be saved for the price talk. Try again.');
    return result;
  }
  async function finish(input, row, talk, life) {
    const final = life?.agreement?.finalized, hash = talk.plan?.agreementHash, price = final?.terms?.price;
    if (!final || life.failure || talk.buyerStopped || talk.stop || talk.terminalCause ||
        talk.heldPeerAbort || talk.heldAbort || talk.abortDraft || talk.ended ||
        !Number.isSafeInteger(talk.closedAt) || talk.closedAt > talk.end || !bound(row, talk)
        || life.session.status !== 'accepted' || final.jobId !== talk.jobId || contentHash(final) !== hash
        || price?.currency !== 'DEM' || life.session.agreed?.currency !== 'DEM' || price.amount !== life.session.agreed.amount
        || BigInt(baseUnits(price.amount, 9)) > BigInt(baseUnits(talk.limits.topPrice, 9))) return changed();
    if (!row.terms.price) {
      const result = await purchase.adopt(row, hash);
      if (!result.ok) return result;
    }
    const current = owned(input), terms = current?.terms;
    if (input.signal?.aborted || terms?.agreementHash !== hash || !bound(current, talk) ||
        !same(terms.price, { ...price, amountOs: baseUnits(price.amount, 9) })) return changed();
    const result = await purchase.commit(current);
    return result.ok ? ok({ state: 'committed', agreementHash: hash, price: terms.price }) : result;
  }
  async function pay(row, action, proof) {
    const { terms, id: operationId } = row, { jobId } = terms.protocol;
    if (action === 'recover' || ['payment_handoff', 'payment_uncertain', 'broadcast_reported', 'settled_verified'].includes(row.status)) return payment.recover(row);
    if (!terms.price || !['awaiting_approval', 'approved'].includes(row.status)) return changed();
    const confirmed = await host.withJobLock(jobId, ({ talk, stopped, unclearMessage }) =>
      stopped === false && unclearMessage === false && !talk.buyerStopped && !talk.stop && !talk.terminalCause
      && bound(row, talk) && Number.isSafeInteger(talk.closedAt) && talk.jobId === jobId
      && same(talk.plan?.draft?.terms?.price, { amount: terms.price.amount, currency: 'DEM' })
      && talk.closedAt <= talk.end && talk.plan?.agreementHash === terms.agreementHash
      && same(talk.purchase, { operationId, jobId, agreementHash: terms.agreementHash })
      && os(terms.price.amountOs) <= BigInt(baseUnits(talk.limits.topPrice, 9)));
    if (!confirmed) return changed();
    return action === 'offer' ? payment.offer(row) : payment.pay(row, proof);
  }
  async function endUnpaid({ accountId, id: operationId, terms: { protocol: { jobId } } }, code) {
    // The alarm and the job lock are process-local. Only this synchronous transaction excludes another buyer.
    if (cancel) await unpaid.transaction(() => {
      const current = unpaid.get(accountId, operationId);
      if (current.status !== 'agreement_pending' || current.kind !== 'purchase' || current.accountId !== accountId
        || current.id !== operationId || current.terms.price != null || !isRange(current)) return;
      const { protocol } = current.state, { talk, lifecycle } = host.savedJob(jobId);
      if (!talk || !bound(current, talk) || talk.closedAt != null || talk.purchase !== undefined || talkEnd(talk, lifecycle) !== code
        || protocol.commitmentRequest !== undefined || protocol.transfer !== undefined || unpaid.provenUnpaid?.(current) !== true) return;
      return cancel({ accountId, operationId }, current);
    });
    return refuse(code);
  }
  // Failed delivery stops retries. It does not prove that the seller never received the signed proposal.
  const alarms = new Map(), recovering = new Set();
  function drop(jobId) {
    alarms.get(jobId)?.abort();
    alarms.delete(jobId);
  }
  function arm(row, ms, retry = 5000) {
    const { jobId } = row.terms.protocol;
    if (closed || alarms.has(jobId)) return;
    const timer = new AbortController();
    alarms.set(jobId, timer);
    void (sleep ?? rest)(Math.min(ms, 2_147_483_647), timer.signal).then(() => {
      if (closed || alarms.get(jobId) !== timer) return;
      alarms.delete(jobId);
      recover(row, retry);
    });
  }
  function recover(row, retry = 5000) {
    const task = checkDelivery(row).then(result => {
      if (!closed && result?.code === 'timeout') return endUnpaid(row, 'timeout');
    }).catch(() => arm(row, retry, Math.min(300_000, retry * 2)));
    recovering.add(task);
    void task.finally(() => recovering.delete(task));
  }
  async function checkDelivery(row) {
    const lock = host.withSavedJob ?? host.withJobLock, { jobId } = row.terms.protocol;
    return lock(jobId, ({ talk, lifecycle }) =>
      talk && bound(row, talk) ? deliveryHold(row, talk, lifecycle) : drop(jobId));
  }
  async function deliveryHold(row, talk, life) {
    const { jobId } = talk;
    if (talk.closedAt != null || talk.purchase || !refusedProposal(life)) return drop(jobId);
    if (talk.terminalCause) {
      drop(jobId);
      return talk.terminalCause === 'timeout' ? refuse('timeout') : null;
    }
    if (proposal(life)) {
      const now = reading(host, talk), { limit } = buyerWait(talk, life);
      if (now > limit) {
        await write(host, talk, { ...talk, terminalCause: 'timeout', lastClock: now });
        drop(jobId);
        return refuse('timeout');
      }
      arm(row, limit + 1 - now);
    } else drop(jobId);
    return ok({ ...view({ talk, lifecycle: life, end: talk.end }), revision: { talk: talk.revision, lifecycle: life.revision },
      ...(talk.plan && { agreementHash: talk.plan.agreementHash }) });
  }
  async function beforeOpen(expected, action, revision, row) {
    const { jobId } = expected;
    return withBuyerLock(host, jobId, async ({ talk, lifecycle, stopped }) => {
      if (!same(talk, expected)) return changed();
      if (lifecycle) return deliveryHold(row, talk, lifecycle);
      drop(jobId);
      const current = { talk: talk.revision, lifecycle: null };
      if (action === 'status') return ok({ ...view({ talk, end: talk.end }), revision: current });
      if (talk.terminalCause) return refuse(talk.terminalCause);
      const resume = action === 'goOn', live = resume && await host.readAdmission(jobId);
      const now = reading(host, talk), cutoff = talk.channelId ? firstTurnDeadline(talk) : Math.min(talk.signBy, talk.entry?.expiresAt ?? talk.end);
      if (action === 'stop' || now > cutoff) {
        const terminalCause = action === 'stop' ? 'stopped' : cutoff === talk.signBy ? 'late' : 'timeout';
        await write(host, talk, { ...talk, terminalCause, lastClock: now });
        return refuse(terminalCause);
      }
      if (stopped !== false || talk.buyerStopped || talk.stop || talk.heldPeerAbort || talk.heldAbort || talk.abortDraft || talk.ended) return refuse('denied');
      if (!resume) return talk.paused ? refuse('paused') : action === 'run' ? null : refuse('invalid');
      if (!talk.paused || !same(current, revision) || !live?.ok || admission(talk, live.value, host, jobId, now)) return changed();
      await write(host, talk, { ...talk, paused: false, lastClock: now });
      return ok(null);
    });
  }
  // Only while a person has to decide: the question, its price and its end.
  const asked = jobId => host.withJobLock(jobId, facts => { const question = openQuestion(facts); return question && { question }; });
  // A pause never touches a closed deal. Unlocking also only pauses: a person still chooses Go on.
  const hold = jobId => withBuyerLock(host, jobId, ({ talk }) => talk && !talk.paused && talk.closedAt == null && !talk.purchase
    ? write(host, talk, { ...talk, paused: true, lastClock: reading(host, talk) }) : null);
  // Only reads. It needs no open purchase, signs nothing and saves nothing.
  async function show(input) {
    const { jobId } = input, row = owned(input);
    if (!row) return changed();
    const { talk, lifecycle, payment: saved } = await host.withJobLock(jobId, facts => facts);
    if (row.status !== 'agreement_pending' || !talk || talk.purchase || talk.closedAt != null || !refusedProposal(lifecycle)) drop(jobId);
    if (!talk) return refuse('missing');
    if (!bound(row, talk)) return changed();
    if (input.action === 'suggest' && !matchesSellerTurn(input, lifecycle)) return refuse('stale');
    const { status, terms, state: { protocol: p } } = row, closed = ['cancelled', 'expired'].includes(status);
    const unpaidClosed = closed && !terms.price && !p.commitmentRequest && !p.transfer;
    const code = ['payment_failed', 'payment_mismatch'].includes(status) ? 'payment' : status === 'expired' && terms.price ? 'late'
      : !closed && checkHolds.get(jobId);
    // A purchase that ended on its own also ends the shown talk.
    const shown = unpaidClosed && !talkEnd(talk, lifecycle) ? { ...talk, terminalCause: status === 'expired' ? 'expired' : 'stopped' } : talk;
    return ok({ ...view({ talk: shown, lifecycle, end: talk.end, unpaidClosed: unpaidClosed && unpaid?.noDeal?.(row, lifecycle) === true, code,
      payment: purchaseDelivered(row) ? 'delivered' : saved, notice: deliveryNotice(row) }),
    revision: { talk: talk.revision, lifecycle: lifecycle?.revision ?? null }, ...(talk.plan && { agreementHash: talk.plan.agreementHash }),
      ...(status === 'agreement_pending' && !code && await asked(jobId)) });
  }
  // A stale turn is refused. Otherwise the response never says whether the suggestion was used.
  async function suggested(input, row) {
    if (row.status === 'agreement_pending') return suggest(host, input.jobId, input.revision ?? null, input.suggestion, input);
    if (!wellFormed(input.suggestion)) return refuse('turn');
    const shown = await show(input);
    if (!shown.ok) return shown;
    const seen = without(shown.value, 'revision', 'agreementHash');
    return ok({ ...seen, sentence: 'Your suggestion was noted.' });
  }
  async function advance(input, repeating = false) {
    const { jobId, action = 'run', signal, before, request, agreementHash, proof } = input, row = owned(input);
    let { revision } = input;
    if (!row) return changed();
    if (row.status !== 'agreement_pending' && (action === 'stop' ||
        (['awaiting_approval', 'approved'].includes(row.status) && action !== 'recover'))) {
      const result = await cancelStopped(host, row, cancel, action === 'stop');
      if (result) return result;
    }
    if (['offer', 'pay', 'recover'].includes(action)) return pay(row, action, proof);
    if (action === 'suggest' && row.status !== 'agreement_pending') return suggested(input, row);
    if (row.status !== 'agreement_pending') return changed();
    const shown = revision && (await host.store.talk.load('buyer', jobId)).record;
    const saved = await host.journal.checkpoint(jobId);
    if (!saved.ok) return saved;
    let talk = saved.value;
    // The checkpoint saves the time under a new revision. That alone does not outdate what the user was shown.
    const { revision: moved, lastClock } = talk;
    if (shown?.revision === revision?.talk && same({ ...shown, revision: moved, lastClock }, talk)) revision = { ...revision, talk: moved };
    if (!bound(row, talk) || Date.parse(row.expiresAt) !== talk.sessionEnd) return changed();
    // A check that saved only a later clock reading does not make the person's view an old one.
    if (before && revision?.talk === before.revision && same(untimed(before), untimed(talk))) revision = { ...revision, talk: talk.revision };
    // The hash names the whole Agreement that the person saw. The repeats of this program may have saved the talk since then.
    // The worker still compares the lifecycle and checks limits, time, pause and stop before it saves the yes.
    else if (action === 'approveAgreement' && Number.isSafeInteger(revision?.talk) && revision.talk < talk.revision &&
      agreementHash && talk.plan?.agreementHash === agreementHash) revision = { ...revision, talk: talk.revision };
    if (action === 'suggest') return suggested({ ...input, revision }, row);
    if (['pause', 'unlock'].includes(action)) {
      await hold(jobId);
      await release(jobId);
      return show(input);
    }
    if (['run', 'goOn'].includes(action) && !talk.binding.session) {
      const checked = await host.saveChecks(jobId);
      if (checked.ok) talk = checked.value;
    }
    // A closed deal has no worker step for a Stop. It is saved here, and the unpaid order ends.
    if (action === 'stop' && talk.closedAt != null) {
      await release(jobId);
      return cancelStopped(host, row, cancel, true);
    }
    const opening = await beforeOpen(talk, action, revision, row);
    if (opening) {
      // An opening that was already on its way is repeated after Go on.
      if (action === 'goOn' && opening.ok && talk.entry) workerOf(jobId);
      if (!['late', 'timeout', 'stopped'].includes(opening.code)) return opening;
      await release(jobId);
      const end = await endUnpaid(row, opening.code);
      return action === 'status' ? show(input) : end;
    }
    if (!talk.entry && !talk.channelId) {
      const gate = createNegotiationGate(host);
      if (!(await gate.talkAllowed(jobId)).ok) return refuse('denied');
      const answer = await entry(row, jobId, gate), verified = await host.verifyEntry(jobId, answer);
      if (!answer || !verified?.ok || !same(verified.value, answer)) return refuse('entry');
      const stored = await host.journal.checkpoint(jobId);
      if (!stored.ok || !same(answer, stored.value.entry)) return changed();
    }
    if (owned(input)?.termsHash !== row.termsHash) return changed();
    const worker = workerOf(jobId);
    let result;
    switch (action) {
      case 'stop': result = await worker.stop(); break;
      case 'goOn': result = await worker.goOn(revision); break;
      case 'approveAgreement': result = await worker.approveAgreement(revision, agreementHash); break;
      case 'wait': result = await worker.wait(signal); break;
      case 'run': result = await worker.run(signal, request); break;
      case 'status': break;
      default: return refuse('invalid');
    }
    if (result?.ok === false) {
      // A refused Go on must not start a repeat that changes the paused revision again.
      if (action === 'goOn' && talk.paused) await release(jobId);
      return refuse(result.code);
    }
    const current = await worker.status(), { talk: after, life } = current;
    if (!after || current.held) return refuse(current.code ?? 'held');
    const delivery = refusedProposal(life) && await checkDelivery(row);
    if (delivery?.ok) return delivery;
    const ended = delivery?.code ?? talkEnd(after, life);
    // Our own stop goes on until its proof or its last time. Only then does the unpaid purchase end.
    const owed = Boolean(ended && life) && stopOwed(after, life, current.state, reading(host, after));
    // Go on starts an immediate run, including for a closed deal paused on restart.
    if ((ended && !owed) || (after.closedAt != null && action !== 'goOn')) {
      await release(jobId);
      if (action !== 'status' && after.closedAt == null) return endUnpaid(row, ended);
      if (after.closedAt != null && action !== 'status') {
        const result = await cancelStopped(host, row, cancel);
        if (result) return result;
      }
      if (after.closedAt != null && action === 'run') {
        if (signal?.aborted || (repeating && after.paused)) return refuse('paused');
        return finish(input, row, after, life);
      }
    }
    return ok({ ...view({ talk: after, lifecycle: life, end: after.end }), revision: { talk: after.revision,
      lifecycle: life?.revision ?? null }, ...(after.plan && { agreementHash: after.plan.agreementHash }), ...await asked(jobId) });
  }
  // A repeat has no caller to read its refusal. Keep the reason for the buyer's next status reads.
  async function stepWithChecks(input, repeating = false) {
    const { jobId, action = 'run' } = input;
    host.takeRecheck?.(jobId);
    const result = await advance(input, repeating);
    const code = result?.ok === false && (HELD.has(result.code) ? host.takeRecheck?.(jobId) : result.code);
    if (code === 'recheck' || code === 'withdrawn') {
      checkHolds.set(jobId, code);
      return { ...refuse(code), sentence: view({ code }).sentence };
    }
    if (action !== 'status' && action !== 'suggest') checkHolds.delete(jobId);
    return result;
  }
  async function talkStep(input) {
    const { jobId, operationId, token, action = 'run' } = input;
    if (action === 'suggest') input = { ...input, ...suggestionTarget(input) };
    if (action === 'status') {
      const row = owned(input);
      if (!row) return changed();
      // While a step or the repeats run, or once the purchase went on, status only shows what is saved.
      if (checkHolds.has(jobId) || busy.has(jobId) || loops.has(jobId) || row.status !== 'agreement_pending') return show(input);
    }
    if (busy.has(jobId) && action === 'stop') {
      const current = owned(input);
      if (!current) return changed();
      if (current.status !== 'agreement_pending') return cancelStopped(host, current, cancel, true);
    }
    if (busy.has(jobId)) return refuse('busy');
    const from = ['offer', 'pay', 'recover'].includes(action) ? undefined : host.clock?.read(0);
    busy.add(jobId);
    let known = false;
    try {
      if (!owned(input)) return changed();
      known = true;
      const before = input.revision ? (await host.store.talk.load('buyer', jobId)).record : undefined;
      if (loops.has(jobId)) {
        // A person's Stop or pause is saved before the running repeat has ended.
        if (action === 'stop') await workers.get(jobId)?.stop();
        if (['pause', 'unlock'].includes(action)) await hold(jobId);
        await loops.halt(jobId);
      }
      return await stepWithChecks({ ...input, before });
    } finally {
      busy.delete(jobId);
      if (!closed && action !== 'status' && known && workers.has(jobId) && !loops.has(jobId)) {
        loops.start(jobId, { operationId, token, jobId }, from, ['stop', 'goOn', 'approveAgreement'].includes(action));
      }
    }
  }
  // Ends the repeats and the connections of this process. The saved talks stay as they are.
  let closed = false;
  if (cancel) for (const row of host.pendingTalks?.() ?? []) recover(row);
  async function close() {
    closed = true;
    for (const jobId of alarms.keys()) drop(jobId);
    await Promise.all(recovering);
    await Promise.all(loops.jobs().map(loops.halt));
    await Promise.all([...workers.keys()].map(release));
  }
  return { startTalk, talkStep, afterContext, close };
}
