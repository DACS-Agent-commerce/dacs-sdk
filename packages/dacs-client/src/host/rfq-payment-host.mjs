// The buyer host for the payment of a negotiated price, first part. It keeps the payment record, reads
// funds and fee, asks for the payment approval and links the handoff to the one-time wallet guard.
// It holds no key and sends nothing. The key, the wallet's confirmation, the broadcast and the readback are `ports`.
// With `kind` 'page' the wallet of the web page has the key: the request leaves here once and its guard once.
import { contentHash } from '@kynesyslabs/dacs';
import { canonicalize } from '@kynesyslabs/dacs/canonical';
import { requestHashOf } from '../client-errors.mjs';
import { exactKeys, same } from '../dacs/agreement-context-consumer.mjs';
import { usesNativeAgreementPayment } from '../dacs/native-agreement-payment-consumer.mjs';
import { purchaseCommitment, sellerCommitmentWitness } from '../dacs/retained-native-lane-proof.mjs';
import { rfqPaymentRecord } from '../dacs/rfq-payment-record.mjs';
import { isRange } from '../dacs/rfq-window.mjs';
import { HANDED_TO_WALLET, NO_PAYMENT_REQUEST } from '../dacs/unpaid-closing.mjs';
import { buildNativeTransferPayload } from '../dacs/wallet-transactions.mjs';
import { paymentFeeCeilingOs } from '../public-admission.mjs';
import { verifyDemosSignature } from '../signatures.mjs';
import { newId } from '../util/ids.mjs';
import { canRepeatPayment } from '../wallet/rfq-payment-reuse.mjs';
import { SDK_GAS_OS } from '../wallet/signed-write-fees.mjs';

const SPEND = ['dayRemainingOs', 'purchaseRemainingOs', 'remainingFeeOs'];
const iso = time => new Date(time).toISOString();

function ensure(condition, what) {
  if (!condition) throw new Error('Negotiated payment held: ' + what);
}

// The saved unsigned transfer. The chain and the fee are kept beside the payload, which cannot carry them.
function encode({ chain, payer, payee, amountOs, nonce, feeOs }, timestamp) {
  return canonicalize({ chain, feeOs, payload: buildNativeTransferPayload({ from: payer, to: payee, amountOs, nonce, timestamp, encoding: 'os-string' }) });
}
function readUnsigned(text) {
  let value;
  try { value = JSON.parse(text); } catch { return null; }
  if (!exactKeys(value, ['chain', 'feeOs', 'payload'])) return null;
  const { chain, feeOs, payload } = value, { from: payer, to: payee, amount: amountOs, nonce, timestamp } = payload?.content ?? {};
  const target = { chain, payer, payee, amountOs, nonce, feeOs };
  ensure(Number.isSafeInteger(timestamp) && encode(target, timestamp) === text, 'transfer');
  return { payload, target };
}

export function openRfqPaymentHost({ lane, ports, db, ops, coordinates, transaction: inTransaction, chain, challenges, purpose, now, open,
  paidOrders, assertNoUnresolved, assertBoundDomain, proofStart, assertReceipt, approvalBinding, paymentPossibleUntil, recheckSeller, sellerRefusal, recoverPayment }) {
  if (!lane || !ports) return {};
  const transaction = run => inTransaction(db, run);
  transaction(() => db.exec(`CREATE TABLE IF NOT EXISTS buyer_payments (
    operation_id TEXT PRIMARY KEY NOT NULL REFERENCES operations(id),
    job_id TEXT UNIQUE NOT NULL REFERENCES operations(job_id),
    account_id TEXT NOT NULL, revision INTEGER NOT NULL, payment TEXT NOT NULL, request_hash TEXT
  ) STRICT`));
  const select = db.prepare('SELECT * FROM buyer_payments WHERE operation_id = ?');
  const byRequest = db.prepare('SELECT * FROM buyer_payments WHERE request_hash = ?');
  const byJob = db.prepare('SELECT * FROM buyer_payments WHERE job_id = ?');
  const approvalOf = db.prepare('SELECT * FROM approvals WHERE operation_id = ?');
  const challengeOf = db.prepare('SELECT * FROM challenges WHERE id = ?');
  const withdrawn = db.prepare('SELECT withdrawn_at FROM operations WHERE id = ?');
  const usedThrough = db.prepare('SELECT COALESCE(MAX(nonce), 0) AS nonce FROM wallet_nonce_consumptions WHERE from_address = ? AND network = ?');

  // The only test after the hand-over: a Stop neither ends nor frees a payment that is handed out or unclear.
  function notWithdrawn({ id }) {
    try { open(); return withdrawn.get(id)?.withdrawn_at === null; } catch { return false; }
  }
  // Before the hand-over the saved talk of this order decides too. A Stop, an end or an unreadable talk means no.
  function running(row) {
    if (!notWithdrawn(row)) return false;
    try {
      const saved = db.prepare('SELECT talk FROM buyer_talks WHERE operation_id = ? AND account_id = ?').get(row.id, row.accountId);
      const talk = JSON.parse(saved.talk);
      return talk.operationId === row.id && talk.jobId === row.terms.protocol.jobId && Number.isSafeInteger(talk.closedAt)
        && !talk.buyerStopped && !talk.stop && !talk.terminalCause && !talk.incoming?.some(item => item.type === 'abort' && item.eligible);
    } catch { return false; }
  }

  // Bookkeeping and the guard's own marks do not belong to the payment decision, so they do not look like a changed purchase.
  // The guard's marks are left out only if they name the request that was saved with the handoff.
  function visible(row, requestHash) {
    const rest = { ...row };
    delete rest.updatedAt;
    const { nativePaymentLaneIssued: issued, nativePaymentRequestHash: hash, ...protocol } = row.state.protocol;
    delete protocol.revision;
    delete protocol.progressGeneration;
    delete protocol.sellerSessionFinalAt;
    if (issued !== undefined || hash !== undefined) ensure(requestHash && issued === true && hash === requestHash, 'guard');
    return { ...rest, state: { ...row.state, protocol } };
  }

  // The payment record, the transfer record and the request hash are one fact. If one is missing or differs, nothing goes on.
  function checkLink(row, payment, requestHash) {
    const coords = coordinates.get(row.id);
    if (payment.handedOffAt === undefined) return ensure(!coords && requestHash === null, 'transfer record');
    const { payload } = readUnsigned(payment.unsigned), handoffs = ops.history(row.id).filter(e => e.type === 'payment_handoff');
    ensure(coords && coords.handoffs === 1 && requestHash === requestHashOf(payload) && coords.payloadHash === requestHash
      && same(coords.payload, payload) && handoffs.length === 1 && handoffs[0].data.payloadHash === requestHash, 'transfer record');
  }

  // Only an agreed purchase that was never handed out starts a payment record. A lost record is never made again.
  function load(accountId, id) {
    return transaction(() => {
      const row = ops.get(accountId, id);
      if (!row || row.kind !== 'purchase' || !isRange(row)) return null;
      const { jobId } = row.terms.protocol;
      if (!select.get(id)) {
        if (row.status !== 'awaiting_approval' || !row.terms.price || row.state.protocol.paymentRequest !== NO_PAYMENT_REQUEST
          || coordinates.get(id) || approvalOf.get(id)) return null;
        db.prepare('INSERT INTO buyer_payments (operation_id, job_id, account_id, revision, payment) VALUES (?, ?, ?, 1, ?)')
          .run(id, jobId, accountId, canonicalize({ stage: 'open', updatedAt: now(), holdOs: '0' }));
      }
      const saved = select.get(id), payment = JSON.parse(saved.payment);
      ensure(saved.account_id === accountId && saved.job_id === jobId && canonicalize(payment) === saved.payment, 'record');
      checkLink(row, payment, saved.request_hash);
      return { row: visible(row, saved.request_hash), payment, revision: saved.revision };
    });
  }

  // The person signs the purchase and this exact quote.
  const binding = (row, quote) => ({ ...approvalBinding(row), 'payment-hash': contentHash(quote), 'payment-nonce': String(quote.nonce),
    'fee-os': quote.feeOs, 'total-os': quote.totalOs });

  function approvalSaved(row, { challengeId, signature, signer, approvedAt }) {
    const saved = approvalOf.get(row.id);
    return saved?.challenge_id === challengeId && saved.signature === signature && saved.signer_address === signer
      && saved.terms_hash === row.termsHash && saved.approved_at === iso(approvedAt) && challengeOf.get(challengeId)?.consumed_by === row.id;
  }

  function verifyApproval(proof, quote, saved) {
    const row = ops.get(select.get(quote.operationId)?.account_id, quote.operationId), ask = challengeOf.get(proof.challengeId);
    if (!row || !ask || ask.purpose !== purpose || ask.account_id !== row.accountId || proof.signer !== row.terms.buyer.wallet) return false;
    const signed = JSON.parse(ask.binding), expected = { ...binding(row, quote), address: proof.signer };
    if (!Object.entries(expected).every(([name, value]) => signed[name] === value)
      || proof.approvedAt < Date.parse(ask.issued_at) || proof.approvedAt >= Date.parse(ask.expires_at)
      || !verifyDemosSignature({ address: proof.signer, message: ask.message, signature: proof.signature })) return false;
    return saved ? approvalSaved(row, proof) : ask.consumed_at === null && !approvalOf.get(row.id);
  }

  // Asks for the approval of the offered quote. An earlier open question for this payment ends here.
  function askApproval({ accountId, id }, quote) {
    return transaction(() => {
      const held = load(accountId, id);
      ensure(held?.payment.stage === 'offered' && same(held.payment.quote, quote) && running(held.row), 'offer');
      ensure(sellerRefusal(ops.get(accountId, id)) === null, 'denied');
      db.prepare(`DELETE FROM challenges WHERE purpose = ? AND account_id = ? AND consumed_at IS NULL
        AND json_extract(binding, '$.operation') = ?`).run(purpose, accountId, id);
      const { challengeId, message, expiresAt } = challenges.issue({ purpose, address: quote.payer, accountId, binding: binding(held.row, quote) });
      return { challengeId, message, expiresAt, approvalHash: contentHash(quote) };
    });
  }

  function unblocked(row, nonce) {
    try {
      assertNoUnresolved(row);
      paidOrders.check(row);
      return coordinates.walletConsumedSenderNonce(row.terms.buyer.wallet, row.terms.network, nonce).length === 0 && proofStart(row) !== null;
    } catch { return false; }
  }
  // A cancelled transfer needs a provably uncalled key. The guard checks again before replacing it.
  async function laneClear(row, nonce) {
    try { await lane.ready(row); } catch { return false; }
    const { buyer: { wallet }, seller: { payee }, price: { amountOs } } = row.terms;
    const payload = buildNativeTransferPayload({ from: wallet, to: payee, amountOs, nonce, timestamp: now(), encoding: 'os-string' });
    const cancelled = await lane.source.nativeTransferCancelled(wallet, payload);
    if (cancelled !== false && !(cancelled === true && await canRepeatPayment(lane.source, { ops, coordinates }, row, payload))) return false;
    return unblocked(row, nonce);
  }

  // A signed request that waits for its next step holds the wallet's one connection. The checks before that step read over it.
  const whileHeld = work => ports.whileHeld ? ports.whileHeld(work) : work();

  async function funds(row) {
    const { wallet } = row.terms.buyer, { network } = row.terms;
    await assertBoundDomain(row);
    const [fee, balance, nonceFence, spend] = await Promise.all([chain.getTransactionFees({ refuseAdditionalFee: true }),
      chain.getAddressBalance(wallet), chain.getAddressNonce(wallet), ports.spend(row)]);
    ensure(typeof fee === 'bigint' && typeof balance === 'bigint' && Number.isSafeInteger(nonceFence) && exactKeys(spend, SPEND), 'funds');
    return { ...spend, journalClear: await laneClear(row, nonceFence + 1), chain: chain.pinnedIdentity, nonceFence,
      usedThrough: usedThrough.get(wallet, network).nonce, feeOs: String(fee), gasOs: String(SDK_GAS_OS), balanceOs: String(balance) };
  }

  // Runs inside the open transaction: transfer record, request hash, handoff event and status are saved together or not at all.
  function handOut(row, { target, unsigned, approval }, move) {
    const { terms: t, state: { protocol: p, preparedVerification } } = row, { payload, target: saved } = readUnsigned(unsigned);
    const agreed = p.agreement.terms, chainMode = preparedVerification?.evidence?.chainMode, start = proofStart(row);
    ensure(running(row) && now() <= paymentPossibleUntil(row) && approvalSaved(row, approval) && unblocked(row, target.nonce)
      && start !== null && typeof chainMode === 'string' && sellerRefusal(row) === null, 'handoff');
    ensure(same(saved, target) && target.amountOs === agreed.price.amountOs && target.amountOs === t.price.amountOs
      && target.payee === agreed.payee && target.payee === t.seller.payee && target.payer === t.buyer.wallet, 'agreed payment');
    const nonceFence = target.nonce - 1, expectedNonce = target.nonce;
    const { payloadHash } = coordinates.save({ operationId: row.id, kind: 'dem-transfer', network: t.network, from: target.payer,
      nonceFence, expectedNonce, target: target.payee, amountOs: target.amountOs, payload });
    ensure(payloadHash === requestHashOf(payload), 'request hash');
    // Written here and not at the approval: an approval that ended before the handoff may be followed by another one.
    ops.appendEvent(row.id, 'approved', { signer: approval.signer, challengeId: approval.challengeId });
    move('payment_handoff', 'payment_handoff', { nonceFence, expectedNonce, payloadHash, recheck: chainMode, commitment: purchaseCommitment(row),
      sellerCommitmentWitness: sellerCommitmentWitness(p.commitment), ...(start === undefined ? {} : { proofStart: start }) });
    return payloadHash;
  }

  // Only the program whose own write saved the handoff goes on with the payment (checkPayer in protocol-purchases.mjs).
  function compareAndSwap(before, updated, next) {
    const written = swap(before, updated, next);
    if (written && next.stage === 'handed' && before.payment.stage !== 'handed') ports.handedOut?.(before.row.id);
    return written;
  }
  function swap(before, updated, next) {
    return transaction(() => {
      const { id, accountId, status, state: { protocol: p } } = before.row, { paymentRequest } = updated.state.protocol;
      if (!same(load(accountId, id), before)) return false;
      // The status and the payment mark are all that a payment step may change in the purchase.
      ensure(same({ ...updated, status, state: { ...updated.state, protocol: { ...updated.state.protocol, paymentRequest: p.paymentRequest } } },
        before.row), 'purchase');
      const row = ops.get(accountId, id), { stage, handedOffAt } = before.payment;
      const move = (to, event, data) => ops.transition(id, status, to, { event, data, state: { protocol: { ...row.state.protocol, paymentRequest } } });
      let requestHash = select.get(id).request_hash;
      if (next.stage === 'handed' && stage !== 'handed') {
        ensure(stage === 'approved' && status === 'approved' && updated.status === 'payment_handoff' && paymentRequest === HANDED_TO_WALLET, 'handoff');
        requestHash = handOut(row, next, move);
      } else {
        ensure(paymentRequest === p.paymentRequest, 'payment mark');
        if (next.stage === 'approved') {
          ensure(stage === 'offered' && status === 'awaiting_approval' && updated.status === 'approved' && running(row)
            && sellerRefusal(row) === null, 'approval');
          const { challengeId, signature, signer, approvedAt } = next.approval;
          challenges.verifyAndConsume({ challengeId, purpose, signature, consumedBy: id, expectedBinding: { ...binding(row, next.quote), address: row.terms.buyer.wallet } });
          db.prepare(`INSERT INTO approvals (id, operation_id, challenge_id, signer_address, terms_hash, signature, approved_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)`).run(newId('apv'), id, challengeId, signer, row.termsHash, signature, iso(approvedAt));
          move('approved', 'negotiated_payment_approved', { signer, challengeId });
        } else if (updated.status !== status && handedOffAt !== undefined) {
          // After the handoff only the readback piece, with its proof, can end the payment and move the purchase.
          ensure(ports.saveOutcome?.(row, next, updated.status) === true, 'outcome');
        } else if (updated.status !== status) {
          ensure(['open', 'late'].includes(next.stage) && updated.status === (next.stage === 'late' ? 'expired' : 'awaiting_approval'), 'status');
          if (next.stage === 'open') db.prepare('DELETE FROM approvals WHERE operation_id = ?').run(id);
          move(updated.status, next.stage === 'late' ? 'expired' : 'negotiated_approval_ended', { reason: next.stage === 'late' ? 'payment time over' : 'payment changed' });
        }
      }
      ensure(db.prepare('UPDATE buyer_payments SET payment = ?, request_hash = ?, revision = revision + 1 WHERE operation_id = ? AND revision = ?')
        .run(canonicalize(next), requestHash, id, before.revision).changes === 1, 'record');
      return true;
    });
  }

  // The saved request that was handed out and still has no guard.
  function handedRequest(unsigned, guard) {
    const { payload, target } = readUnsigned(unsigned), requestHash = requestHashOf(payload), owners = byRequest.all(requestHash);
    ensure(owners.length === 1, 'request');
    const { account_id: accountId, operation_id: id } = owners[0], held = load(accountId, id), row = ops.get(accountId, id);
    ensure(held.payment.stage === 'handed' && held.payment.unsigned === unsigned && same(held.payment.quote.guard, guard)
      && row.state.protocol.nativePaymentLaneIssued === undefined, 'request');
    return { accountId, id, held, row, payload, target, requestHash };
  }

  // Issues the one-time guard for exactly the saved request.
  async function takeGuard(unsigned, guard, signBefore) {
    const { accountId, id, held, row, payload, requestHash } = handedRequest(unsigned, guard);
    ensure(same(await lane.issueGuard(row), guard), 'guard');
    const after = ops.get(accountId, id);
    ensure(same(load(accountId, id), held) && after.state.protocol.nativePaymentRequestHash === requestHash && notWithdrawn(after) && now() < signBefore, 'guard');
    return { request: { operationId: id, requestHash, payload, guard }, after };
  }

  // Gives the guarded request to the key port. Nothing else reaches the port.
  async function signGuarded(unsigned, guard, signBefore) {
    const { request, after } = await takeGuard(unsigned, guard, signBefore);
    return ports.sign(request, signBefore, after);
  }

  // With a page wallet the key is not here. The page gets the request in the form of a fixed price (prepareHandoff).
  const page = ports.kind === 'page';
  function handOver(unsigned, guard, signBefore) {
    const { payload, target } = handedRequest(unsigned, guard);
    return { payload, expectedNonce: target.nonce, paymentFeeCeilingOs: target.feeOs, payLeftMs: signBefore - now() };
  }
  // The time that the page wallet still has for its signature. A payment that was not handed out has none.
  function signLeft({ id }) {
    if (!page) return Infinity;
    const { stage, signBefore } = JSON.parse(select.get(id)?.payment ?? '{}');
    return stage === 'handed' ? Math.max(0, signBefore - now()) : 0;
  }

  // The lock is given back only when no wallet request can still sign or send.
  const withPayer = (address, work) => lane.withPayer(address, async () => {
    try { return await work(); } finally { await ports.finish?.(address); }
  });

  // Until the handoff every read of the commitment first reads the seller's Listing, admission and credentials again.
  async function readRfqCommitment(jobId, ...rest) {
    const { account_id: accountId, operation_id: id, payment } = byJob.get(jobId), row = ops.get(accountId, id);
    const code = ['awaiting_approval', 'approved'].includes(row.status) ? await recheckSeller(row) : null;
    return code === null ? whileHeld(() => ports.readRfqCommitment(jobId, ...rest, JSON.parse(payment).handedOffAt)) : { ok: false, code };
  }

  // Looks for a handed payment with the readback of a fixed price. Once the payer's lock was free, no request of this payment runs any more.
  async function readBack({ accountId, id, terms }) {
    try {
      if (await withPayer(terms.buyer.wallet, () => load(accountId, id)?.payment.handedOffAt) === undefined) return;
      const current = () => ops.get(accountId, id);
      await recoverPayment(current(), current);
    } catch { /* The saved facts decide. Without them the payment stays held. */ }
  }

  return {
    kind: ports.kind, feeLimits: lane.feeLimits, now, running: row => (row.status === 'payment_handoff' ? notWithdrawn : running)(row), withPayer, withJob: ports.withJob, read: load, compareAndSwap, readBack,
    readRfqCommitment: [ports.readRfqCommitment, recheckSeller, sellerRefusal].every(port => typeof port === 'function') ? readRfqCommitment : undefined,
    paymentFeeCeilingOs, verifyApproval, askApproval,
    funds: typeof ports.spend === 'function' ? row => whileHeld(() => funds(row)) : undefined,
    verifyReceipt(row) {
      try { assertReceipt(row, SDK_GAS_OS); return rfqPaymentRecord(row) !== null; } catch { return false; }
    },
    checkGuard: (guard, row) => typeof lane.screen === 'function' && usesNativeAgreementPayment(row) && same(guard, rfqPaymentRecord(row)),
    encode: target => encode(target, now()),
    decode: bytes => readUnsigned(bytes)?.target ?? ports.decodeSigned?.(bytes),
    lease: typeof ports.lease === 'function' ? unsigned => {
      const { payload, target } = readUnsigned(unsigned);
      return ports.lease({ payload, feeOs: target.feeOs });
    } : undefined,
    signOnly: typeof ports.sign === 'function' ? signGuarded : undefined, confirm: ports.confirm, broadcast: ports.broadcast,
    readPayment: ports.readPayment, judge: ports.judge, signLeft,
    ...(page && { handOver, issueGuard: async (...request) => (await takeGuard(...request)).request.guard }),
  };
}

// An offer also carries the question that the person signs. Without that question there is no offer.
export function withPaymentApproval(host, payments) {
  async function offer(row) {
    const result = await payments.offer(row);
    if (!result.ok || result.value.purpose !== 'pay') return result;
    try { return { ...result, approval: host.askApproval(row, result.value) }; } catch { return { ok: false, code: 'store' }; }
  }
  async function recover(row) {
    await host.readBack?.(row);
    return payments.recover(row);
  }
  return { ...payments, offer, recover };
}
