// The buyer host for the payment of a negotiated price, second part: key, confirmation, sending and reading back.
// The wallet request is the one of a fixed price. It runs once and waits before its confirmation and before its broadcast,
// until the payment record was saved again. After a stop or a lost answer nothing here signs or sends: it only reads.
import { sha256Hex } from '@kynesyslabs/dacs';
import { requestHashOf } from '../client-errors.mjs';
import { Refusal } from '../dacs/rfq-funds.mjs';
import { SIGN_WITHIN_MS } from '../dacs/rfq-pay.mjs';
import { noPaymentCopy } from '../devnet-demo/issued-readback.mjs';
import { AUTHORITY_READ_DEADLINE_MS } from '../public-admission.mjs';
import { nativeTransferTerms } from '../wallet/devnet-native-transport.mjs';
import { passContext, talkedHold } from '../wallet/pass-context.mjs';
import { paymentLane } from '../wallet/payment-key-end.mjs';
import { CANCELLED_CLOSED, CANCELLED_UNISSUED, FAILED_FOR_GOOD, NEVER_EXECUTED, UNSIGNED_END } from '../wallet/payment-proof-lane.mjs';
import { bindRequestFeeCeiling, signedGasAndFeesOs } from '../wallet/signed-write-fees.mjs';
import { createWalletLaneView, walletLaneKey } from '../wallet/wallet-lane.mjs';
import { createPaidSendAuthorizer } from './paid-send-authorizer.mjs';

const HELD_PHASES = ['confirmTx', 'broadcastTx'];
const HASH = /^[0-9a-f]{64}$/;

function ensure(condition, what) {
  if (!condition) throw new Error('Negotiated payment held: ' + what);
}

function deferred() {
  const result = {};
  result.promise = new Promise((resolve, reject) => Object.assign(result, { resolve, reject }));
  result.promise.catch(() => {});
  return result;
}

export function openRfqPaymentSend({ wallet, lane, protocol, ops, coordinates, chain, now, marginMeasured }) {
  if (!lane?.source?.journal) return {};
  const { source } = lane, { journal } = source;
  let prepared = null, running = null, judged = null;

  // What the signed bytes themselves say. The wallet and the reader of its journal have checked the signature.
  function decodeSigned(bytes) {
    const { content, hash: txHash } = JSON.parse(bytes), terms = nativeTransferTerms(content), feeOs = signedGasAndFeesOs(content.transaction_fee);
    ensure(HASH.test(txHash) && sha256Hex(JSON.stringify(content)) === txHash && terms && feeOs !== null, 'signed transfer');
    return { chain: source.pins.chainIdentity, payer: terms.payer, payee: terms.to, amountOs: terms.amountOs, nonce: terms.nonce, feeOs: String(feeOs), txHash };
  }

  async function savedCopy(row, expectedHash) {
    const found = await protocol.readIssuedPaymentForHandoff(row, { expectedHash });
    return found.status === 'issued' && found.hash === expectedHash ? JSON.stringify(found.signedTransaction) : null;
  }

  // The key row names the hash of the one key call. The journal must hold exactly those signed bytes before they are used.
  async function signedBytes(row) {
    const call = await journal.get(paymentLane(source, coordinates.get(row.id).payload.content).key);
    return call?.stage === 'key-called' && call.operationId === row.id && HASH.test(call.hash) ? savedCopy(row, call.hash) : null;
  }

  // Reads only what the readback of a fixed price has saved and verified.
  async function readPayment({ accountId, id }, target) {
    const row = ops.get(accountId, id), coords = coordinates.get(id);
    if (coords.verifiedAt && row.status === 'settled_verified') {
      const bytes = await savedCopy(row, coords.reportedTxHash);
      if (!bytes) return null;
      const { txHash, feeOs, ...transfer } = decodeSigned(bytes);
      // The quoted fee is the limit of this transfer. The signed fee is reported beside it.
      return { status: 'verified', txHash, transfer: { ...transfer, feeOs: target.feeOs }, feeOs, outcome: row.status };
    }
    const end = row.status === 'cancelled' && !coords.verifiedAt ? ops.history(id).findLast(e => e.type === 'cancelled')?.data : null;
    // The purchase was cancelled by the proof that the key was never called for this payment.
    if (end && !coords.reportedTxHash && !coords.observation && end.nonceFence === coords.nonceFence
      && [CANCELLED_UNISSUED, CANCELLED_CLOSED].includes(end.reason)) return { status: 'unsigned', outcome: row.status };
    if (coords.reportedTxHash && end?.txHash === coords.reportedTxHash && [FAILED_FOR_GOOD, NEVER_EXECUTED].includes(end.reason)) {
      // The purchase ended by the proof for this exact hash. A transfer that never ran costs nothing. A failed one is counted with its fee.
      const bytes = await savedCopy(row, end.txHash);
      if (!bytes) return null;
      const { txHash, feeOs, ...transfer } = decodeSigned(bytes);
      return { status: 'failed', ended: true, txHash, transfer: { ...transfer, feeOs: target.feeOs }, feeOs: end.reason === NEVER_EXECUTED ? '0' : feeOs, outcome: row.status };
    }
    if (coords.verifiedAt || coords.reportedTxHash || row.status !== 'payment_handoff') return null;
    const nonce = await chain.getAddressNonce(target.payer);
    return Number.isSafeInteger(nonce) ? { status: 'absent', used: nonce > coords.nonceFence } : null;
  }

  // 'unsigned' needs the whole wallet record: nothing issued, no signed copy and no open key call. A failed read proves nothing.
  async function judge({ accountId, id }) {
    judged = null;
    try {
      const row = ops.get(accountId, id), coords = coordinates.get(id);
      if (row.status !== 'payment_handoff' || (await protocol.readIssuedPaymentForHandoff(row)).status !== 'none'
        || await noPaymentCopy(source, coords) !== true) return 'not known';
      judged = coords.payloadHash;
      return 'unsigned';
    } catch { return 'not known'; }
  }

  // Runs in the open transaction that ends the payment record. Only the check just above can end a payment after its handoff.
  function saveOutcome(row, payment, status) {
    const { nonceFence, payloadHash, reportedTxHash, verifiedAt } = coordinates.get(row.id), proven = judged === payloadHash;
    judged = null;
    if (!proven || status !== 'expired' || payment.stage !== 'late' || row.status !== 'payment_handoff' || reportedTxHash || verifiedAt) return false;
    ops.transition(row.id, row.status, status, { event: UNSIGNED_END, data: { nonceFence, payloadHash } });
    return true;
  }

  const reading = { decodeSigned, readPayment, judge, saveOutcome };
  // The wallet of the web page signs and sends by itself, over the same journal. Here it needs only its time and the readback.
  // Its guard needs the measured time of a payment. Without it nothing is offered, so that no payment is handed out in vain.
  if (wallet?.kind === 'page') return marginMeasured ? { ...reading, kind: 'page', lease: () => ({ signWithinMs: SIGN_WITHIN_MS }) } : reading;
  const { session, owner } = wallet ?? {};
  if (![session?.walletFactory, session?.effectPass, session?.runInEffectPass, owner?.acquireConnectionFence, wallet?.refreshAuthority,
    wallet?.approval, wallet?.stopped, wallet?.now, journal.withOwnedOrAcquiredLane].every(member => typeof member === 'function')) return reading;

  // The payment host already holds this payer's lane. The wallet works inside that lock instead of taking it a second time.
  const view = session.walletFactory({ anchorJournal: { ...createWalletLaneView({ journal }),
    withWalletLock: (key, work) => journal.withOwnedOrAcquiredLane(walletLaneKey(key), work) } });
  const authorize = createPaidSendAuthorizer({ approval: wallet.approval, stopped: wallet.stopped });

  // The wallet shows and approves this exact transfer before the handoff, so a refusal here uses up nothing. The time counts from the
  // request for this lease to the end of the whole pass. The wallet's own lease can only shorten it.
  async function lease({ payload, feeOs }) {
    const request = Object.freeze({ method: 'sendTransaction', params: [payload] });
    bindRequestFeeCeiling(request, feeOs);
    let permit;
    try { permit = await authorize(view, request, { feeCeilingOs: feeOs }); } catch { throw new Refusal('denied'); }
    prepared = { request, permit, feeOs, payer: payload.content.from, requestHash: requestHashOf(payload) };
    return { signWithinMs: SIGN_WITHIN_MS };
  }

  async function send(call, signBefore) {
    const fence = await owner.acquireConnectionFence();
    try {
      const pass = session.effectPass({ fence, context: passContext({ talked: true }), deadline: wallet.now() + AUTHORITY_READ_DEADLINE_MS,
        feeCeilingOs: call.feeOs, finalStop: wallet.stopped,
        refreshAuthority: step => wallet.refreshAuthority(step),
        // The checks and saves of the payment record between two steps do not use up the time of the next request.
        hold: talkedHold({ until: wallet.now() + signBefore - now(), async wait({ phase, read }) {
          call.read = read;
          call.reached[phase].resolve(true);
          await call.go[phase].promise;
        } }, SIGN_WITHIN_MS),
        // The last look right before the key and before each of the two requests to the node. Each of those requests passes once.
        synchronousChecks: [({ phase }) => {
          ensure(wallet.stopped() === false && now() < signBefore, 'time or stop');
          if (HELD_PHASES.includes(phase)) ensure(call.allowed.delete(phase), phase);
        }] });
      return await session.runInEffectPass(pass, () => view.request(call.request, { paidApproval: call.permit }));
    } finally { fence.release(); }
  }

  const arrives = (call, phase) => Promise.race([call.reached[phase].promise, call.over.then(() => false)]);
  const isCurrent = (bytes, signBefore) => typeof bytes === 'string' && running?.bytes === bytes && now() < signBefore;
  function letThrough(call, phase) {
    call.allowed.add(phase);
    call.go[phase].resolve();
  }

  async function sign({ requestHash }, signBefore, row) {
    ensure(running === null && prepared?.requestHash === requestHash && now() < signBefore, 'permit');
    const steps = () => Object.fromEntries(HELD_PHASES.map(phase => [phase, deferred()]));
    const call = running = { ...prepared, bytes: null, allowed: new Set(), reached: steps(), go: steps() };
    prepared = null;
    call.over = send(call, signBefore).catch(() => null);
    ensure(await arrives(call, 'confirmTx') === true, 'signature');
    const bytes = await signedBytes(row);
    ensure(bytes !== null, 'signed copy');
    call.bytes = bytes;
    return { bytes, txHash: decodeSigned(bytes).txHash };
  }

  async function confirm(bytes, signBefore) {
    if (!isCurrent(bytes, signBefore)) return false;
    const call = running;
    letThrough(call, 'confirmTx');
    return arrives(call, 'broadcastTx');
  }

  // The answer of the node decides nothing here. The result comes from the readback.
  async function broadcast(bytes, signBefore) {
    ensure(isCurrent(bytes, signBefore), 'broadcast');
    const call = running;
    letThrough(call, 'broadcastTx');
    await call.over;
  }

  // Ends a request that still waits, before this payer's lock is given back. A request that was not let through sends nothing.
  async function finish(payer) {
    if (prepared?.payer === payer) prepared = null;
    const call = running;
    if (call?.payer !== payer) return;
    for (const phase of HELD_PHASES) call.go[phase].reject(new Error('This payment step was not let through.'));
    await call.over;
    running = null;
  }

  // The waiting request holds the wallet's one connection. Without this its own checks would wait for it.
  const whileHeld = work => running?.read ? running.read(work) : work();

  return { ...reading, kind: 'node', lease, sign, confirm, broadcast, finish, whileHeld };
}
