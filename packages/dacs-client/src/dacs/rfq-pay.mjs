import { contentHash } from '@kynesyslabs/dacs';
import { exactKeys, same } from './agreement-context-consumer.mjs';
import { paymentQuote, os, Refusal, requireThat } from './rfq-funds.mjs';
import { isRange } from './rfq-window.mjs';
import { HANDED_TO_WALLET, NO_PAYMENT_REQUEST } from './unpaid-closing.mjs';

const ok = value => ({ ok: true, value });
const refuse = code => ({ ok: false, code });
const text = value => typeof value === 'string' && value.length > 0;
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const checking = payment => ok({ stage: 'checking', txHash: payment.signed?.txHash ?? null });
const coordinates = ({ chain, payer, payee, amountOs, nonce, feeOs }) => ({ chain, payer, payee, amountOs, nonce, feeOs });

function approvalMatches(proof, quote, time, ttl) {
  requireThat(exactKeys(proof, ['purpose', 'challengeId', 'signature', 'signer', 'approvedAt', 'approvalHash'])
    && proof.purpose === 'pay' && text(proof.challengeId) && text(proof.signature)
    && proof.signer === quote.payer && proof.approvalHash === contentHash(quote), 'denied');
  requireThat(Number.isSafeInteger(proof.approvedAt) && proof.approvedAt <= time && time - proof.approvedAt < ttl, 'expired');
}

// The person has two minutes for the second approval, in the payment window of the page and at the terminal. With less than
// SIGN_LEAST_MS left it is not asked for at all.
export const SIGN_WITHIN_MS = 120_000;
const SIGN_LEAST_MS = 30_000;
// How long the approval of a two-sided order allows its payment (payLeft in purchases.mjs).
const APPROVAL_SIGNS_MS = 900_000;
/** The last moment for the signature: never after `cutoff`, the last safe start of the payment, or the time of the first approval. */
export const signLimit = (cutoff, approvedAt) => Math.min(cutoff, approvedAt + APPROVAL_SIGNS_MS);

function leaseEnd(kind, { signWithinMs }, requested, sessionEnd, cutoff, approvedAt) {
  requireThat(['page', 'node'].includes(kind) && Number.isSafeInteger(signWithinMs) && signWithinMs > 0
    && Number.isSafeInteger(requested + signWithinMs), 'payment');
  const wanted = Math.min(signWithinMs, SIGN_WITHIN_MS), least = requested + Math.min(wanted, SIGN_LEAST_MS);
  const safeEnd = Math.min(sessionEnd, cutoff), limit = signLimit(safeEnd, approvedAt);
  requireThat(safeEnd >= least, 'late');
  requireThat(limit >= least, 'expired');
  return Math.min(requested + wanted, limit);
}

// Only a verified read of this exact transfer can charge the reservation.
// The reader checks inclusion and supplies the shared outcome for late blocks.
async function reconcile(host, row, payment, save, now) {
  const { target, signed } = payment;
  const found = await host.readPayment(row, target, signed?.txHash);
  const t = row.terms;
  if (payment.quote.termsHash !== contentHash(t) || row.termsHash !== payment.quote.termsHash
    || target.payer !== t.buyer.wallet || target.payee !== t.seller.payee || target.chain !== t.domain.chainIdentity
    || target.amountOs !== t.price.amountOs || payment.approvedAmountOs !== target.amountOs) return checking(payment);
  if (found?.status === 'verified' || found?.status === 'failed') {
    const { txHash, transfer, feeOs, outcome } = found;
    // A matching payment can settle a lost handoff. A failed transfer at the
    // same nonce only ends our hold if it is the transaction we signed: the
    // saved one, or the one that the ended purchase itself names.
    if (found.status === 'failed' && !signed && found.ended !== true) return checking(payment);
    if (!hash(txHash) || (signed && txHash !== signed.txHash) || !same(transfer, target)
      || !text(outcome) || os(feeOs) > os(target.feeOs)) return checking(payment);
    const charge = os(feeOs) + (found.status === 'verified' ? os(target.amountOs) : 0n);
    const result = { stage: outcome, txHash };
    await save({ stage: 'settled', result, chargeOs: String(charge), holdOs: '0', used: true }, outcome);
    return ok(result);
  }
  // The cancelled purchase itself proves that nothing was signed. Nothing is charged.
  if (found?.status === 'unsigned' && found.outcome === 'cancelled' && row.status === 'cancelled' && payment.stage === 'handed' && !signed) {
    const result = { stage: 'cancelled', txHash: null };
    await save({ stage: 'settled', result, chargeOs: '0', holdOs: '0' });
    return ok(result);
  }
  if (found?.used === true && !payment.used) await save({ used: true });
  if (found?.status === 'absent' && payment.stage === 'handed' && !signed && !payment.used && found.used === false
    && now() >= row.state.protocol.sessionBegin.scope.expiresAt
    && await host.judge?.(row, payment) === 'unsigned') {
    await save({ stage: 'late', holdOs: '0' }, 'expired');
    return refuse('late');
  }
  return checking(payment);
}

// A private journal transaction checks both revisions, exchanges the account hold,
// consumes the Pay challenge on approval and saves the purchase and payment together.
// Host readPayment, signOnly, confirm and broadcast should enforce time limits because
// both locks stay held while they run.
export function negotiatedPayments(host, paymentPossibleUntil, approvalTtlMs) {
  async function locked(action, identity, proof) {
    const { accountId, id, terms } = identity;
    const load = () => host.read(accountId, id);
    let before = await load();
    const { row } = before ?? {};
    requireThat(row && before.payment && Number.isSafeInteger(before.revision), 'missing');
    requireThat(row.accountId === accountId && row.id === id && row.kind === 'purchase' && isRange(row)
      && row.terms.protocol.jobId === terms.protocol.jobId && row.terms.buyer.wallet === terms.buyer.wallet);
    const p = row.state.protocol;
    let payment = before.payment, handingOut = false;
    const now = () => {
      const time = host.now();
      requireThat(Number.isSafeInteger(time) && time >= payment.updatedAt, 'store');
      return time;
    };
    async function save(change, status = before.row.status) {
      const next = { ...payment, ...change, updatedAt: now() };
      const protocol = { ...before.row.state.protocol };
      if (change.stage === 'handed') {
        handingOut = true;
        protocol.paymentRequest = HANDED_TO_WALLET;
      }
      const updated = { ...before.row, status, state: { ...before.row.state, protocol } };
      requireThat(await host.compareAndSwap(before, updated, next) === true, 'store');
      const current = await load();
      requireThat(current?.revision === before.revision + 1 && same(current.payment, next) && same(current.row, updated), 'store');
      before = current;
      payment = next;
    }

    // The wallet of the page asks for its one guard before it signs. Everything that was agreed and approved is compared again.
    async function openGuard() {
      requireThat(payment.stage === 'handed' && !payment.signed && row.status === 'payment_handoff'
        && p.paymentRequest === HANDED_TO_WALLET && row.termsHash === identity.termsHash, 'payment');
      proof = payment.approval;
      await recheck();
      return ok(await host.issueGuard(payment.unsigned, payment.quote.guard, payment.signBefore));
    }

    if (action === 'guard') return openGuard();
    if (payment.stage === 'settled') return ok(payment.result);
    if (payment.stage === 'late') return refuse('late');
    if (Object.hasOwn(payment, 'handedOffAt')) {
      if (action !== 'recover' || p.paymentRequest !== HANDED_TO_WALLET || !payment.target
        || !same(payment.target, coordinates(payment.quote))) return checking(payment);
      try { return await reconcile(host, row, payment, save, now); } catch { return checking(payment); }
    }
    if (['expired', 'cancelled', 'terms_changed', 'agreement_rejected'].includes(row.status)
      && p.paymentRequest === NO_PAYMENT_REQUEST && !payment.signed
      && ['open', 'offered', 'approved'].includes(payment.stage)) {
      await save({ stage: 'late', holdOs: '0' });
      return refuse('late');
    }
    requireThat(p.paymentRequest === NO_PAYMENT_REQUEST && ['open', 'offered', 'approved'].includes(payment.stage)
      && !payment.signed && row.status === (payment.stage === 'approved' ? 'approved' : 'awaiting_approval'), 'payment');
    const cutoff = paymentPossibleUntil(row);
    requireThat(Number.isSafeInteger(row.terms.deadline) && row.terms.deadline > p.sessionBegin?.scope?.expiresAt);
    requireThat(Number.isSafeInteger(cutoff));
    async function endLate() {
      await save({ stage: 'late', holdOs: '0' }, 'expired');
      return refuse('late');
    }
    if (now() > cutoff) return endLate();
    if (action === 'recover') return ok({ stage: 'paused' });
    if (identity.termsHash !== undefined) requireThat(row.termsHash === identity.termsHash);

    function active() {
      requireThat(!p.sellerSuspension && host.running(before.row) === true, 'stopped');
      const time = now();
      if (payment.handedOffAt === undefined) requireThat(time <= cutoff, 'late');
      else requireThat(time < payment.signBefore, 'expired');
      if (proof) approvalMatches(proof, payment.quote, time, approvalTtlMs);
      return time;
    }
    async function recheck() {
      const fresh = await load();
      requireThat(same(fresh, before));
      const quote = await paymentQuote(host, fresh.row);
      if (action !== 'offer') {
        requireThat(same(quote, payment.quote) && quote.holdOs === payment.holdOs);
        approvalMatches(proof, quote, now(), approvalTtlMs);
        requireThat(Number.isSafeInteger(payment.offeredAt) && proof.approvedAt >= payment.offeredAt, 'denied');
        requireThat(await host.verifyApproval(proof, quote, payment.approval) === true, 'denied');
        if (payment.stage !== 'offered') {
          requireThat(same(payment.approval, proof) && payment.approvedAmountOs === quote.amountOs
            && same(payment.target, coordinates(quote)) && same(await host.decode(payment.unsigned), payment.target), 'payment');
          if (payment.signed) {
            const { bytes, txHash } = payment.signed;
            // The quoted fee is the limit. The node may have asked for less when the transfer was signed.
            const { feeOs, ...transfer } = await host.decode(bytes) ?? {}, { feeOs: limit, ...target } = payment.target;
            requireThat(text(bytes) && hash(txHash) && same(transfer, { ...target, txHash }) && os(feeOs) <= os(limit), 'payment');
          }
        }
      }
      active();
      return quote;
    }

    try {
      if (action === 'offer') {
        requireThat(payment.stage !== 'approved', 'denied');
        const quote = await recheck();
        await save({ stage: 'offered', offeredAt: active(), quote, holdOs: quote.holdOs });
        active();
        return ok(quote);
      }
      requireThat(['offered', 'approved'].includes(payment.stage), 'denied');
      const quote = await recheck();
      if (payment.stage === 'offered') {
        const target = coordinates(quote), unsigned = await host.encode(target);
        requireThat(text(unsigned) && same(await host.decode(unsigned), target), 'payment');
        active();
        await save({ stage: 'approved', approval: proof, approvedAmountOs: quote.amountOs, target, unsigned }, 'approved');
      }
      const requested = active(), endOf = lease => leaseEnd(host.kind, lease, requested, p.sessionBegin.scope.expiresAt, cutoff, proof.approvedAt);
      // Too little time is found before the terminal asks its person for the transfer.
      endOf({ signWithinMs: SIGN_WITHIN_MS });
      const signBefore = endOf(await host.lease(payment.unsigned));
      await recheck();
      const handedOffAt = active();
      requireThat(handedOffAt < signBefore, 'expired');
      await save({ stage: 'handed', handedOffAt, signBefore }, 'payment_handoff');
      await recheck();
      active();
      // The page gets the saved request once, in this answer. Every later call only reads back.
      if (host.handOver) return ok({ stage: 'handed', txHash: null, request: host.handOver(payment.unsigned, quote.guard, signBefore) });
      const signed = structuredClone(await host.signOnly(payment.unsigned, quote.guard, signBefore));
      requireThat(exactKeys(signed, ['bytes', 'txHash']) && text(signed.bytes) && hash(signed.txHash), 'payment');
      await save({ stage: 'signed', signed });
      await recheck();
      active();
      await save({ stage: 'issued' });
      await recheck();
      active();
      requireThat(await host.confirm(signed.bytes, signBefore) === true, 'denied');
      await recheck();
      active();
      await host.broadcast(signed.bytes, signBefore);
      return checking(payment);
    } catch (error) {
      if (handingOut) return checking(payment);
      if (now() > cutoff) return endLate();
      if (action === 'pay' && error instanceof Refusal
        && ['changed', 'budget', 'payment', 'expired', 'commitment'].includes(error.message)) {
        await save({ stage: 'open', approval: null, approvedAmountOs: null, offeredAt: null,
          quote: null, target: null, unsigned: null }, 'awaiting_approval');
      }
      throw error;
    }
  }

  async function run(action, identity, proof) {
    try {
      const hooks = ['withPayer', 'withJob', 'now', 'read', 'compareAndSwap', 'readPayment'];
      if (action !== 'recover') hooks.push('running', 'readRfqCommitment', 'verifyReceipt', 'checkGuard', 'paymentFeeCeilingOs',
        'funds', 'verifyApproval', 'encode', 'decode', 'lease', ...(host?.handOver || action === 'guard' ? ['handOver', 'issueGuard'] : ['signOnly', 'confirm', 'broadcast']));
      requireThat(hooks.every(name => typeof host?.[name] === 'function'), 'runtime');
      identity = structuredClone(identity);
      requireThat(text(identity?.accountId) && text(identity?.id)
        && text(identity?.terms?.buyer?.wallet) && text(identity?.terms?.protocol?.jobId), 'invalid');
      const copy = structuredClone(proof);
      return await host.withPayer(identity.terms.buyer.wallet, () =>
        host.withJob(identity.terms.protocol.jobId, () => locked(action, identity, copy)));
    } catch (error) {
      return refuse(error instanceof Refusal ? error.message : 'store');
    }
  }
  return { offer: row => run('offer', row), pay: (row, proof) => run('pay', row, proof), guard: row => run('guard', row), recover: row => run('recover', row) };
}
