// The seller composition's payment-evidence CREATE adapter. `signCreate` signs one storage CREATE on the signer reservation (`signer-reservation.mjs`) and
// sends nothing. `broadcast` confirms and dispatches the stored bytes, and `readTransactionState` reads the chain back for them; neither signs. The reservation
// keeps one live write per signer; the in-process queue only orders callers.
// `signCreate` reserves the signer for the evidence's logical address and then acts on the stored record:
//   signed bytes, same input: the stored bytes come back with no new signature and no write, while the node takes their signature form. In an earlier form they
//     first need the proof below that they can never be executed; until then the call is refused `signer_lane_busy`, and with it a fresh claim follows.
//   signed bytes, other input: `signer_lane_busy`. Signed bytes end only on the chain's proof: they executed, or they can never be executed
//     (storage-write-fate.mjs). For another address, `signCreate` first reads the chain for those bytes and ends their reservation on either proof.
//   approval request, no bytes: `signer_reservation_uncertain`: an earlier call stopped while its approval could still be prepared. Startup recovery retires it.
//   a fresh claim: reads the fees and signature form, stores the approval request, prepares the approval, binds its id, signs with the final content check,
//     stores the signed bytes and returns them.
// The approval request names no block height: the library fills it in when it signs. The gate reads the height once more, and its last synchronous run signs
// only a height the node's own rule (`reference-block-window.mjs`) surely accepts. A height that is not surely accepted there is read again and signed once more
// in the same call; no other refusal repeats, and one approval makes one key call at most.
// Before the key, an uncertain preparation stays held. Once marked, a call without saved bytes needs the shared proof
// of an unused number over its own closing window before a later request can claim the signer.
// `approveAhead` takes the approval outside every pass, holding no lock, queue, fence or pass while the operator decides. With the same checks before it
// reserves and right before it asks (wallet lock, purchase hold, the ledger's `revocationGeneration()`, one synchronous `stopped()` read), it claims and plans
// as a fresh claim does, asks `prepare`, binds the answer and resolves a hold for those exact bytes (`approval-hold.mjs`). `signCreate(input, {approval})` uses
// it once in the caller's pass: only this adapter's hold is taken, the input, reservation, open authorization, chain nonce, fees and signature form must match
// the approval, and the gate's last synchronous run checks that the hold is current right before the planned bytes are signed. A new block changes nothing; the
// hold ends PAID_APPROVAL_MS after its timestamp was fixed, by the wall or the steady clock. An unused or unmarked failed hold retires the reservation as above, after a
// grant the operator gave alone is settled `released` by its token. Until then the signer stays reserved, and other writes of it are refused `signer_lane_busy`.
// `approveSendAhead` does the same for kept bytes: with the same checks, it runs the broadcast's authorization step below before the pass and resolves a send
// hold. Only a replacement's `prepare` runs outside the queue, and it holds no lock, fence or pass. `broadcast(retained, {approval})` then asks the ledger
// nothing new: the authorization must still be the reservation's and open, and the gate's last synchronous run before `broadcastTx` checks that the hold is
// current. Releasing a send hold changes nothing.
// `broadcast` acts on the signed bytes the reservation holds, once per call and with no retry:
//   authorization: the stored approval id is reopened. An id the ledger no longer holds open may have been spent by an execution whose reservation write did
//     not commit, so the chain is read for the held bytes first, with the readback below: an execution ends the reservation and is
//     `transaction_already_executed`, and only a chain that answers it has not seen the hash lets the id be replaced; any other answer refuses. An id the
//     ledger shows spent is never replaced, whatever the chain answers. The replacement is the exact request's open authorization or a new one, and the
//     reservation stores its id before anything is sent. A manual authorization has no id and also reads the chain before every broadcast.
//   confirmation: the node's chain identity is checked first, then `confirmTx` with the exact projection. An answer that is not a valid confirmation of those
//     bytes is unknown and never advances; a valid refusal is `confirm_rejected`.
//   policy: `approval.confirm` runs on every replay against the held authorization; `false` or a throw sends nothing.
//   dispatch: a confirmation under a later reference block than the bytes were signed with is stored first, because the time in which they can be executed then
//     counts from it. Under the signer's reservation lock, the reservation must still hold these bytes; then one `broadcastTx`, still under the lock. Whatever
//     goes wrong after it starts is `outcome_unknown`: the receiver may hold the bytes.
// `readTransactionState` answers `applied` only when the chain executed exactly these bytes, lists the hash in its block and serves the storage program the
// CREATE made; it then ends the reservation holding them and settles its authorization spent, or ends it without a settlement when the ledger refuses the spend
// and no longer holds the authorization open. It answers `never-executed` only when the chain proves that these bytes can never be executed; it then ends the
// reservation holding them and settles its authorization released, so the signer is free. Every other outcome is `pending` with its cause kept. It never
// answers `absent`.
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { activeRig, matchesRigDomain, rememberNetwork, rigNodeCurrent, selectedRig, trackNetworkWrite } from '../util/network-selection.mjs';
import { emptyOrNull } from '../util/node-read-envelope.mjs';
import { OPERATOR_CLOSING } from '../devnet-demo/operator-approval.mjs';
import { createSignatureDomainLatch, sameSignatureDomain, signatureDomainFromSavedRecord, verifyTransactionSignature } from '../dacs/transaction-signature-domain.mjs';
import { OS_DENOMINATION_REQUIRED, requireOsDenominationActive } from '../dacs/os-denomination.mjs';
import { classifyStorageWriteSubmission, rpcEnvelope, storageWriteAccountNonce, storageWriteConfirmationMatches } from '../devnet-demo/storage-write-recovery.mjs';
import { AUTHORITY_READ_DEADLINE_MS, notAdmittedError, purchaseActionsAdmitted } from '../public-admission.mjs';
import { EmbeddedWalletError } from '../public/portal/embedded-wallet/sdk-provider.mjs';
import { fetchBoundedJson, observeWithDeadline, settleOnAbort } from '../util/http.mjs';
import { assertNotStoppedNow, createApprovalHold, endApprovalHold, takeApprovalHold } from './approval-hold.mjs';
import { nativeWalletLaneKey } from './devnet-native-transport.mjs';
import { unprovenCreate } from './create-end.mjs';
import { planCreate } from './evidence-create-plan.mjs';
import { keepsUnsentNumber } from './native-dispatch-history.mjs';
import { confirmationTransaction, hasKeys } from './payload-helpers.mjs';
import { refuse, isObject, isText, isWholeDem, isHeight, sameJson, createQueue, checkedInput, claimEvidenceLane, keptNumber } from './payment-evidence-intake.mjs';
import { referenceBlockWindow } from './reference-block-window.mjs';
import { createEvidenceReadback, NOT_EXECUTED, READBACK_UNVERIFIED } from './payment-evidence-readback.mjs';
import { signerReservationKey } from './signer-reservation.mjs';
import { EXECUTION_WINDOW_BLOCKS } from './storage-write-fate.mjs';

const OPERATION = 'payment-evidence';
const UNCERTAIN = 'signer_reservation_uncertain';
const RETAINED_INVALID = 'retained_transaction_invalid';
const ALREADY_EXECUTED = 'transaction_already_executed';
const SETTLEMENT_FAILED = 'signer_settlement_failed';
const APPROVAL_UNAVAILABLE = 'approval_reservation_unavailable';
const TEMPORARY_REFUSALS = new Set(['sign-authorization-open', 'hourly-write-limit', 'hourly-dem-limit', 'operator-fee-budget', 'job-write-limit', 'write-fee-cap']);
const NODE_REPLY_MAX_BYTES = 4 * 1024 * 1024;
const FINISHED_LANE_STAGES = ['observed', 'failed'];

/**
 * Creates the payment-evidence CREATE adapter over the composition's signer reservations and a Demos instance bound to the
 * seller's wallet. `owner`, `fetchImpl` and `stamps` are the composition's transport owner, its effect-gated fetch and its RPC
 * stamp source; `recordCause(answer, error)` keeps the cause of a `pending` answer. `readHead()` is the gate's own read of the block height,
 * from the source the library signs with, and `approvalTimer()` starts the time limit of an ahead approval. `transportBinding` is the seller transport's
 * Agreement source binding, which every CREATE carries as `metadata.networkBinding`; construction throws
 * `TypeError('transport_binding_required')` when it is not a plain object. Returns `{approveAhead, approveSendAhead,
 * signCreate, broadcast, readAccountNonce, readTransactionState}`. `signCreate(input, {signal})` resolves `{signedTransaction, txHash, nonce}`: the JSON
 * of exactly `{hash, content, signature}`, its hash and its account nonce. It must run inside the caller's effect pass and
 * sends nothing. It rejects `signer_input_invalid`, `signer_lane_busy`, `locked` (the session's wallet is locked),
 * `user_rejected` (a final refusal, cause kept), `operator_closing` (an approval that ended undecided, cause
 * kept; the reservation is retired, so the same bytes may be asked again), `approval_mismatch`, `node_reply_invalid`, `os_denomination_required`
 * (the node does not report the OS denomination active, or that cannot be read; before anyone is asked), `node_window_unknown` (no known height rule for it, also before), `paid_approval_height` (the height was not surely accepted by the node at the
 * key call, also at the second try), `approval_required` (approval failed or a second key call for one approval), the gate's or the signer's own error, an abort's reason, the reservation's own refusals, and `signer_reservation_uncertain` when the
 * reservation is kept (see above). Given `{approval}`, a hold from `approveAhead`, it asks the ledger nothing and also rejects
 * `approval_required` (a hold not this adapter's, no longer current or past its time limit, or a changed reservation or authorization).
 * `approveAhead(input, {signal})` runs outside every effect pass and resolves `{answer}`, the bytes already stored for this input,
 * or `{approval}`, a hold whose `release()` never rejects: `{released: true}` when an unused hold is retired, `{released: false}`
 * with the cause kept by `recordCause` when retiring it fails, or `{released: false}` with no recorded cause if the hold was
 * already taken. Before it reserves and again before it asks it rejects `locked`, `profile_not_admitted`, `approval_required`
 * (the ledger has no `revocationGeneration()`) and the stop codes of `stopped`, the composition's stop check, which it must
 * answer synchronously; then it rejects as `signCreate` does for the same steps. Every member's `signal` is optional.
 * `broadcast({signedTransaction, txHash}, {signal})` must also run in an effect pass. It resolves `{status: 'accepted', txHash}`
 * after one dispatch of the held bytes and signs nothing. It rejects `retained_transaction_invalid` (the reservation does not
 * hold exactly these bytes, at the start or at the send; nothing was sent), the observer's refusal (the node does not serve the
 * pinned chain; nothing was sent), a journal error such as `journal-busy` (the signer's lock was not free; nothing was sent),
 * `approval_required` (the authorization could not be reopened, renewed or confirmed
 * by current policy, or the chain could not show that the bytes never ran; nothing was sent), `transaction_already_executed` (the
 * stored authorization is no longer open and the chain shows the execution, which ended the reservation; nothing was sent),
 * `confirm_rejected` (the node refused the confirmation), `outcome_unknown` (the confirmation or the dispatch has no valid answer;
 * the cause is kept), `locked`, or an abort's reason before the dispatch starts.
 * `approveSendAhead({signedTransaction, txHash}, {signal})` runs outside every effect pass, with `approveAhead`'s checks before its
 * reads and again before it asks for a replacement. It resolves `{approval}`, a send hold for the authorization of the held bytes,
 * and rejects as `broadcast` does before the dispatch. Given `{approval}`, `broadcast` asks the ledger nothing new and also rejects
 * `approval_required` (a hold not this adapter's or for other bytes, or an authorization no longer the reservation's, open or
 * current, also at the gate's last check before the send; nothing was sent).
 * `readAccountNonce({signal})` resolves the account nonce, or rejects `node_reply_invalid` or `invalid_nonce`.
 * `readTransactionState({signedTransaction, txHash, nonce}, {signal})` resolves `{state: 'applied' | 'pending'}`, or
 * `{state: 'never-executed', numberUsedBy: null, sameLogicalAddress: false}` once the chain shows that these exact bytes can never run, whatever
 * transaction holds the account number. When the storage address then has the program of another write, the address has its record:
 * `sameLogicalAddress` is true and `numberUsedBy` that write's hash, or null when the node does not name it. It never rejects for a
 * failed read; a `pending` answer's cause is `internalCauseOf(answer)`. It starts no read after an abort. The seller journal passes the
 * bytes and nonce it keeps, which also reads a CREATE whose reservation has ended. Given `{txHash}` alone, it reads back the bytes and
 * nonce of the reservation holding that hash, and is `pending` when none does.
 */
export function createPaymentEvidenceCreateAdapter({ reservations, approval, demos, observer, journal, pins, transportBinding, clock, rpcUrl, isWalletLocked, owner, fetchImpl, stamps, stopped, recordCause, readQualifiedBuild, readHead, approvalTimer }, transport) {
  if (!isObject(transportBinding)) throw new TypeError('transport_binding_required');
  // Kept as canonical text, so each plan gets its own copy and a later change to the caller's object reaches no CREATE.
  const bindingText = canonicalize(transportBinding);
  const signer = String(demos.getAddress()).toLowerCase(), laneKey = nativeWalletLaneKey(pins, signer), inQueue = createQueue();
  // `liveAttempts` holds the sign attempts of `approveAhead` that this adapter made and that have not ended.
  const network = rememberNetwork(), rigSelection = selectedRig(), signatureDomainLatch = createSignatureDomainLatch(), liveAttempts = new Set();
  const assertRigNodeCurrent = async signal => { network.assertWrite(); if (rigSelection && !await rigNodeCurrent(observer, signal)) throw refuse('node_reply_invalid'); };
  // Active in-process broadcasts by txHash: a write is never closed while a send of it is running.
  const activeSends = new Map();

  // The adapter holds its own Demos instance, so the session's lock does not stop it; this check makes a locked wallet sign nothing.
  function assertUnlocked() {
    if (isWalletLocked()) throw new EmbeddedWalletError('locked', 'the wallet is locked; nothing was signed');
  }
  // Runs before an ahead approval reserves anything and again in the same synchronous step that asks the ledger.
  function assertReadyToAsk() {
    network.assertWrite();
    assertUnlocked();
    if (!purchaseActionsAdmitted()) throw notAdmittedError();
    const reportsWithdrawals = typeof approval.revocationGeneration === 'function';
    if (!reportsWithdrawals) throw refuse('approval_required', new Error('the approval ledger cannot report a withdrawal synchronously; nothing was reserved or asked'));
    assertNotStoppedNow(stopped);
  }
  // A write that was signed and never sent keeps its number too, unless evidence is already signed: that is answered or refused by its reservation.
  async function assertNativeLaneIdle(signal) {
    const lane = laneKey, latest = await journal.get(lane);
    if (latest !== undefined && (!FINISHED_LANE_STAGES.includes(latest?.stage) || unprovenCreate(latest, pins))) throw keptNumber(latest?.hash);
    if ((await reservations.current(signer))?.active?.signed) return;
    const kept = await keepsUnsentNumber({ journal, lane }).catch(cause => { signal.throwIfAborted(); throw refuse('signer_lane_busy', cause); });
    if (kept) throw keptNumber(kept);
  }
  async function connected() { if (demos.rpc_url !== rpcUrl) await demos.connect(rpcUrl); }
  async function readChainNonce({ signal }) {
    await connected();
    return observeWithDeadline(({ signal: stop }) => settleOnAbort(demos.nodeCall('getAddressNonce', { address: signer }), stop),
      { timeoutMs: AUTHORITY_READ_DEADLINE_MS, signal });
  }
  // The approved fees and signature domain and the node's height rule come from the pinned chain.
  async function readDebitInputs(signal) {
    await observer.observe({ signal });
    const info = await requireOsDenominationActive(() => observer.readNodeInfo('getNetworkInfo', { signal }),
      { errorFactory: (message, cause) => { signal.throwIfAborted(); return refuse(OS_DENOMINATION_REQUIRED, cause ?? new Error(message)); } });
    const parameters = await observer.readNodeInfo('getNetworkParameters', { signal });
    if (!matchesRigDomain(info) || !isWholeDem(parameters?.networkFee) || !isWholeDem(parameters?.rpcFee)) throw refuse('node_reply_invalid');
    let signatureDomain;
    try { signatureDomain = signatureDomainLatch.observe(info); } catch (cause) { throw refuse('node_reply_invalid', cause); }
    const window = referenceBlockWindow(info);
    if (window.rule === 'unknown') throw refuse('node_window_unknown', new Error('this wallet does not know the block height rule of this node; nothing was signed'));
    return { signatureDomain, networkFeeDem: BigInt(parameters.networkFee), rpcFeeDem: BigInt(parameters.rpcFee), window };
  }

  // Asks once for `{ledgerId, requestText}`. Final refusals are user_rejected, temporary refusals and ledger failures are approval_required, an answer that ended
  // undecided (operator_closing) is operator_closing, and an answer for other bytes is approval_mismatch (its hold released). An
  // abort while `prepare` has not settled is `signer_reservation_uncertain`, as the preparation may still land.
  async function prepareApproval(requestText, signal) {
    const asked = JSON.parse(requestText), preparing = (async () => approval.prepare(asked))();
    let settled = false, answer;
    preparing.then(() => { settled = true; }, () => { settled = true; });
    try { answer = await settleOnAbort(preparing, signal); }
    catch (error) {
      if (!settled) throw refuse(UNCERTAIN, error);
      if (error?.code === OPERATOR_CLOSING) throw refuse(OPERATOR_CLOSING, error);
      const rejected = error?.code === 'user_rejected' ||
        (error?.code === 'approval_refused' && !TEMPORARY_REFUSALS.has(error.reason));
      throw refuse(rejected ? 'user_rejected' : 'approval_required', error);
    }
    if (!answer) throw refuse('user_rejected');
    if (!sameJson(asked, JSON.parse(requestText)) || answer.requestText !== requestText) {
      if (isText(answer.ledgerId)) await approval.settle({ ledgerId: answer.ledgerId, requestText }, 'released', 'approval-mismatch');
      throw refuse('approval_mismatch');
    }
    return answer;
  }

  // An uncertain preparation or a possible key call keeps the reservation.
  async function retireUnlessUncertain(held, error) {
    if (error?.code !== UNCERTAIN) await reservations.retireUnsigned(held);
  }
  // Reads the fees and signature domain, plans the CREATE at `nonce` and stores its exact approval request on the reservation. The time limit of an ahead
  // approval starts where its timestamp is fixed.
  async function planFresh(request, reservation, nonce, signal) {
    const { window, ...debitInputs } = await readDebitInputs(signal), timer = approvalTimer();
    const plan = planCreate(request, { signer, nonce, timestamp: clock.now(), pins, networkBinding: JSON.parse(bindingText), assertUnlocked, ...debitInputs, EmbeddedWalletError });
    const requestText = JSON.stringify(plan.approvalRequest);
    signal.throwIfAborted();
    return { held: await reservations.bindApprovalIntent(reservation, requestText), plan, requestText, debitInputs, window, timer };
  }
  // Asks the ledger for the stored request and binds its answer. Given an attempt, the answer is kept on it as soon as the ledger
  // gives it, so a manual grant whose binding then fails is still settled.
  async function approveFresh(held, requestText, signal, attempt = null) {
    const binding = await prepareApproval(requestText, signal);
    if (attempt) attempt.binding = binding;
    return { held: await reservations.bindApproval(held, binding), binding };
  }
  // The height check and the one key call of one approved attempt, for the gate. A key call moves `ready` to `signed`, and `end()` closes the
  // attempt, so a call of the library that is still on its way never reaches the key. Only this attempt's own height refusal, before any
  // key call, lets the content be signed once more with a height read again.
  function oneKeyCall(window, mark) {
    let state = 'ready', heightRefusal, markedContent;
    const signing = Object.freeze({
      readHead,
      checkContent(content, debit, head) {
        if (window.surelyAccepted(content.reference_block, head)) return debit;
        throw heightRefusal = new EmbeddedWalletError('paid_approval_height', 'the block height of this CREATE is not surely accepted by the node at the signature; nothing was signed');
      },
      async saveKeyCall(content) {
        if (state !== 'ready') throw refuse('approval_required');
        state = 'saving';
        await mark(content.reference_block);
        if (state === 'saving') {
          markedContent = content;
          state = 'marked';
        }
      },
      // signPlanned holds the lane and signer locks through the call. The gate
      // rechecks authorization and keyCallStarts consumes this mark synchronously.
      withKeyCall(content, start) {
        if (state !== 'marked' || content !== markedContent) throw refuse('approval_required');
        return start();
      },
      abandon() { state = 'ended'; },
      keyCallStarts() {
        if (state !== 'marked') throw new EmbeddedWalletError('approval_required', 'this approval already made its one key call or its attempt has ended; nothing was signed');
        state = 'signed';
      },
      maySignAgain: error => state === 'ready' && error !== undefined && error === heightRefusal,
    });
    return { signing, end() { state = 'ended'; } };
  }
  // Signs the planned bytes of an approved claim `{request, held, plan, nonce, debitInputs, window}` in the approved signature form and stores them.
  // `finalCheck` runs in the gate's last synchronous run, right before the plan's own final content check, the height check and the inner signature. A
  // signature that arrives after an abort is dropped.
  async function signPlanned({ request, held, plan, nonce, debitInputs, window }, signal, finalCheck) {
    return trackNetworkWrite(network, rigSelection, async () => {
      signal.throwIfAborted();
      await assertRigNodeCurrent(signal);
      await connected();
      let marking;
      const { signatureDomain } = debitInputs, { signing, end } = oneKeyCall(window, reference =>
        marking = reservations.markKeyCallLocked(held, reference));
      const finalContent = content => { network.assertWrite(); finalCheck(); return plan.finalContent(content); };
      try {
        const signed = await withSendLocks(async () => {
          if ((await reservations.current(signer))?.revision !== held.revision) throw refuse('signer_reservation_stale');
          await assertNativeLaneIdle(signal);
          signal.throwIfAborted();
          try {
            return await settleOnAbort(demos.sign(structuredClone(plan.transaction), { nonce, finalContent, signatureDomain, signing }), signal);
          } finally {
            end();
            // An abort must not let an outstanding journal write outlive the signer lock.
            if (marking) await marking;
          }
        });
        if (!marking) throw refuse(UNCERTAIN);
        const projectionText = JSON.stringify({ hash: signed.hash, content: signed.content, signature: { type: signed.signature.type, data: signed.signature.data } });
        await reservations.bindSigned(await marking, { txHash: signed.hash, projectionText, inputDigest: request.inputDigest, signatureDomain });
        return { signedTransaction: projectionText, txHash: signed.hash, nonce };
      } catch (error) {
        if (marking && error?.code !== UNCERTAIN) throw refuse(UNCERTAIN, error);
        throw error;
      }
    });
  }
  // Signs a fresh claim in one call and stores the bytes.
  async function signFresh(request, reservation, nonce, signal) {
    let held = reservation;
    try {
      const { plan, requestText, debitInputs, held: intended, window } = await planFresh(request, held, nonce, signal);
      held = intended;
      ({ held } = await approveFresh(held, requestText, signal));
      return await signPlanned({ request, held, plan, nonce, debitInputs, window }, signal, () => {});
    } catch (error) {
      await retireUnlessUncertain(held, error);
      throw error;
    }
  }

  // The retained text as a storage CREATE of this signer: its JSON shape, hash and operation fields.
  function parseRetainedShape({ signedTransaction, txHash }) {
    let tx;
    try { tx = JSON.parse(signedTransaction); } catch (cause) { throw refuse(RETAINED_INVALID, cause); }
    const content = tx?.content;
    const valid = hasKeys(tx, ['hash', 'content', 'signature']) && hasKeys(tx.signature, ['type', 'data']) && tx.hash === txHash && tx.signature.type === 'ed25519'
      && isObject(content) && sha256Hex(JSON.stringify(content)) === txHash
      && content.from === signer && content.type === 'storageProgram' && content.data?.[0] === 'storageProgram' && content.data[1]?.operation === 'CREATE_STORAGE_PROGRAM';
    if (!valid) throw refuse(RETAINED_INVALID);
    return tx;
  }
  // The retained text verified against the one signature domain that applies to it.
  function parseRetained(retained, domain, blockNumber) {
    const tx = parseRetainedShape(retained);
    if (!verifyTransactionSignature({ address: signer, hash: retained.txHash, signature: tx.signature.data, domain, blockNumber })) throw refuse(RETAINED_INVALID);
    return tx;
  }
  const reservationDomain = held => { try { return signatureDomainFromSavedRecord(held.active.signed.signatureDomain); } catch (cause) { throw refuse(RETAINED_INVALID, cause); } };
  // The retained text in the form its reservation keeps. Without one only its shape and hash; an execution then finds the form from its signature.
  const parseKept = (retained, held) => (held !== null ? parseRetained(retained, reservationDomain(held)) : parseRetainedShape(retained));
  // The reservation that holds the signed bytes of this hash, or null when none does. Other text under that hash is refused.
  async function reservationHolding({ signedTransaction, txHash }) {
    const held = await reservations.current(signer), signed = held?.active?.signed;
    if (signed?.txHash !== txHash) return null;
    if (held.active.operation !== OPERATION || signed.projectionText !== signedTransaction) throw refuse(RETAINED_INVALID);
    return held;
  }
  async function sendableReservation(retained) {
    const held = await reservationHolding(retained);
    return held !== null && held.active.signed.closed === undefined ? held : null;
  }
  // A saved confirmation can reach the limit even on records written without a final mark.
  async function replayReservation(retained) {
    const held = await sendableReservation(retained);
    if (held === null || held.active.finalDispatch === retained.txHash) throw refuse(RETAINED_INVALID);
    const { referenceBlock, projectionText } = held.active.signed;
    if (referenceBlock !== undefined) {
      const signedAt = JSON.parse(projectionText).content.reference_block;
      if (!isHeight(signedAt) || referenceBlock >= signedAt + EXECUTION_WINDOW_BLOCKS) throw refuse(RETAINED_INVALID);
    }
    return held;
  }

  // The authorization the held bytes were signed under, reopened by id; null when the ledger no longer holds it open.
  async function reopenApproval(approvalId, requestText, signal) {
    let reopened;
    try { reopened = await settleOnAbort(approval.reopen(approvalId), signal); }
    catch (cause) { if (cause?.code === APPROVAL_UNAVAILABLE && !signal.aborted) return null; throw cause; }
    if (reopened?.ledgerId !== approvalId || reopened.requestText !== requestText) throw refuse('approval_mismatch');
    return reopened;
  }
  // The exact request's open authorization, else a new one; with `ask` false, the open one or null. A preparation that failed may
  // have committed, so it is read back first.
  async function replacementApproval(requestText, signal, ask = true) {
    const open = await settleOnAbort(approval.open(requestText), signal);
    if (open !== null || !ask) return open;
    try { return await prepareApproval(requestText, signal); }
    catch (cause) {
      const committed = await settleOnAbort(approval.open(requestText), signal);
      if (committed === null) throw cause;
      return committed;
    }
  }
  // Reopens the stored authorization by id. One the ledger no longer holds open is replaced only after the chain
  // reports the hash unknown and the ledger shows the authorization was not spent (`assertNotSpent`), and the reservation
  // stores the replacement's id before anything is sent. A manual authorization has no id and is checked again; it also reads the
  // chain for the held bytes before every broadcast. With `ask` false nothing is prepared, and null means nothing is open.
  async function replayApproval(held, tx, signal, { ask = true } = {}) {
    const { approvalId, approvalIntent: requestText } = held.active;
    try {
      const reopened = approvalId === null ? null : await reopenApproval(approvalId, requestText, signal);
      if (reopened !== null) return reopened;
      await assertReplayAllowed(held, tx, signal);
      if (approvalId !== null) await assertNotSpent({ ledgerId: approvalId, requestText }, signal);
      const binding = await replacementApproval(requestText, signal, ask);
      return binding === null && !ask ? null : await renewedBinding(held, binding);
    } catch (cause) { throw signal.aborted || cause?.code === ALREADY_EXECUTED ? cause : refuse('approval_required', cause); }
  }
  // The replacement must be for the held request; the reservation stores a new id before anything is sent.
  async function renewedBinding(held, binding) {
    if (binding?.requestText !== held.active.approvalIntent) throw refuse('approval_mismatch');
    if (binding.ledgerId !== null && binding.ledgerId !== held.active.approvalId) await reservations.renewApproval(held, binding);
    return binding;
  }
  // Asks for the held request's replacement, outside the queue: its open authorization again, else a new one, then the renewal.
  async function askReplacement(held, signal) {
    try { return await renewedBinding(held, await replacementApproval(held.active.approvalIntent, signal)); }
    catch (cause) { throw signal.aborted ? cause : refuse('approval_required', cause); }
  }
  // An authorization is settled spent only by a consume after a proven execution, so an execution whose reservation write did not
  // commit leaves a record naming a spent id. The readback runs on the held hash before any replacement: a proven execution ends the
  // reservation (the stored id is settled spent again, which the ledger treats as a repeat) and refuses.
  // A manual grant has no ledger id. For a marked send, check the exact drop and absence through the head before
  // reusing that grant or asking again. Replay checks these again after confirmation and just before dispatch.
  async function assertReplayAllowed(held, tx, signal) {
    try { await endIfExecuted({ txHash: tx.hash }, signal); } catch (cause) {
      if (cause?.code === NOT_EXECUTED) return;
      const { approvalId, signed, unsentHash, finalDispatch } = held.active;
      if (cause?.code === READBACK_UNVERIFIED && cause.droppedHash === tx.hash && approvalId === null
        && unsentHash === undefined && finalDispatch === undefined && isHeight(signed.referenceBlock)) {
        const { head, bounded } = await resendWindow(tx, held, signal);
        await requireAbsence(tx, head, bounded, signal);
        return;
      }
      throw cause;
    }
    throw refuse(ALREADY_EXECUTED);
  }
  // An id the ledger does not hold open is released or spent. A spent one belongs to an execution whose reservation write did not
  // commit, so a status that has not seen the hash (it may be stale) never replaces it. Settling the binding `released` again is a
  // repeat for a released authorization and is refused for a spent one; it changes nothing either way. A ledger that cannot answer
  // refuses too.
  async function assertNotSpent(binding, signal) {
    await settleOnAbort(approval.settle(binding, 'released', 'replacement-check'), signal);
  }
  // The approved request must describe these very bytes, which alone name the block height.
  function assertApprovalCovers(requestText, content) {
    const asked = JSON.parse(requestText).content;
    if (asked?.exactCreate !== JSON.stringify(content.data[1]) || asked.wallet !== signer || asked.nonce !== content.nonce || asked.timestamp !== content.timestamp
      || !isHeight(content.reference_block)) {
      throw refuse('approval_required', refuse('approval_mismatch'));
    }
  }

  // One bounded request to the pinned node, after the transport's current context is checked against the pins. A `finalCheck`
  // reaches the composition's `fetchImpl` as its third argument, which runs it in the gate's last synchronous run before the send.
  async function fetchPinned(url, options, signal, dispatch) {
    signal.throwIfAborted();
    const context = await owner.getContext();
    if (context.network !== pins.network || context.endpoint !== pins.endpoint || context.transportAuthority !== pins.transportAuthority) throw refuse('transport_mismatch');
    signal.throwIfAborted();
    if (dispatch?.checkHead) {
      try { await dispatch.checkHead(); }
      catch (cause) {
        signal.throwIfAborted();
        if (cause?.code === 'transport_mismatch' || cause?.code === RETAINED_INVALID) throw cause;
        throw refuse(RETAINED_INVALID, cause);
      }
    }
    if (dispatch) {
      signal.throwIfAborted();
      dispatch.finalCheck?.();
      await dispatch.mark();
    }
    const send = dispatch ? (input, init) => {
      dispatch.attempted = true;
      return dispatch.finalCheck ? fetchImpl(input, init, { finalCheck: dispatch.finalCheck }) : fetchImpl(input, init);
    } : fetchImpl;
    return fetchBoundedJson(url, { ...options, fetchImpl: send, signal, timeoutMs: AUTHORITY_READ_DEADLINE_MS, maxBytes: NODE_REPLY_MAX_BYTES, expectedOrigin: new URL(pins.endpoint).origin });
  }
  const post = (body, headers, signal, dispatch) => fetchPinned(pins.endpoint, { method: 'POST', body, headers }, signal, dispatch);
  // The lane comes before the reservation, as for a native send. Neither close can pass the last read.
  const withSendLocks = work => (journal.withOwnedOrAcquiredLane ?? journal.withWalletLock).call(journal, laneKey,
    () => journal.withWalletLock(signerReservationKey(pins, signer), work));
  async function execute(stage, data, retained, signal, dispatch) {
    signal.throwIfAborted();
    const identity = `ed25519:${signer}`, timestamp = String(stamps.next(identity));
    const { data: signature } = await settleOnAbort(demos.signMessage(sha256Hex(`${identity}:${timestamp}`), { algorithm: 'ed25519', raw: true }), signal);
    const lane = await journal.get(laneKey), intent = await journal.get(`devnet/native-transfer/${retained.txHash}`);
    if (intent?.closing !== undefined || (lane?.hash === retained.txHash && lane.closing !== undefined) || await sendableReservation(retained) === null) throw refuse(RETAINED_INVALID);
    return post({ method: 'execute', params: [{ message: '', data, extra: stage }] }, { identity, timestamp, signature }, signal, dispatch);
  }
  async function nodeRead(message, data, signal) {
    const answer = await post({ method: 'nodeCall', params: [{ message, data }] }, {}, signal);
    signal.throwIfAborted();
    if (!rpcEnvelope(answer, 200, emptyOrNull)) throw refuse('node_reply_invalid');
    return answer.response;
  }

  // Check even a refused projection to distinguish a malformed answer.
  function paymentEvidenceConfirmationMatches(answer, signedTransaction) {
    const data = answer?.response?.data;
    const tx = data?.valid ? confirmationTransaction(data, Boolean(activeRig())) : data?.transaction;
    return rpcEnvelope(answer, 200, activeRig() ? emptyOrNull : null) && typeof data?.valid === 'boolean' && storageWriteConfirmationMatches({ ...answer.response, data: { ...data, valid: true } })
      && hasKeys(tx, ['hash', 'content', 'signature']) && hasKeys(tx.signature, ['type', 'data']) && JSON.stringify(tx) === signedTransaction;
  }
  async function confirmRetained(tx, retained, signal) {
    const validity = await withSendLocks(async () => {
      await replayReservation(retained);
      try { return await execute('confirmTx', tx, retained, signal); }
      catch (cause) { throw signal.aborted || cause?.code === RETAINED_INVALID ? cause : refuse('outcome_unknown', cause); }
    });
    if (!paymentEvidenceConfirmationMatches(validity, retained.signedTransaction)) {
      const cause = refuse('node_reply_invalid'), data = validity?.response?.data;
      // A negative reply without a projection can delay the next confirmation only. Its outcome stays unknown.
      if (rpcEnvelope(validity, 200, activeRig() ? emptyOrNull : null) && data?.valid === false && data.transaction === null) {
        Object.defineProperty(cause, 'confirmationRefused', { value: true });
      }
      throw refuse('outcome_unknown', cause);
    }
    if (!validity.response.data.valid) throw refuse('confirm_rejected', new Error(validity.response.data.message));
    return validity;
  }
  // Before approval the saved reference bounds the search, but is not a fresh confirmation.
  async function resendWindow(tx, held, signal) {
    const { content } = tx;
    const window = referenceBlockWindow(await nodeRead('getNetworkInfo', {}, signal));
    const { rule } = window;
    const head = await nodeRead('getLastBlockNumber', {}, signal);
    const reference = Math.max(content.reference_block, held.active.signed.referenceBlock ?? 0);
    if (rule === 'unknown' || !isHeight(head) || head < reference) throw refuse(RETAINED_INVALID);
    if (content.data[1].metadata?.artifactKind !== 'SettlementEvidence') throw refuse(RETAINED_INVALID);
    const bounded = rule !== 'height-unchecked';
    const end = reference + EXECUTION_WINDOW_BLOCKS;
    if (bounded && head >= end) throw refuse(RETAINED_INVALID);
    return { window, rule, head, bounded, end };
  }
  async function requireResend(tx, held, confirmedAt, signal) {
    const { window, rule, head, bounded, end } = await resendWindow(tx, held, signal);
    if (!bounded && !window.surelyAccepted(confirmedAt, head)) throw refuse(RETAINED_INVALID);
    await requireAbsence(tx, head, bounded, signal);
    // Keep the original boundary even if this confirmation advances the saved reference.
    const checkHead = async () => {
      const current = referenceBlockWindow(await nodeRead('getNetworkInfo', {}, signal));
      if (current.version !== window.version || current.rule !== rule) throw refuse(RETAINED_INVALID);
      const latest = await nodeRead('getLastBlockNumber', {}, signal);
      if (!isHeight(latest) || latest < head || (bounded ? latest >= end : !window.surelyAccepted(confirmedAt, latest))) throw refuse(RETAINED_INVALID);
      await requireAbsence(tx, latest, bounded, signal);
      if (bounded) {
        const after = await nodeRead('getLastBlockNumber', {}, signal);
        if (!isHeight(after) || after < latest || after >= end) throw refuse(RETAINED_INVALID);
      }
    };
    return { checkHead, finalDispatch: !bounded };
  }
  async function requireAbsence({ hash, content }, head, bounded, signal) {
    const lookup = message => post({ method: 'nodeCall', params: [{ message, data: { hash } }] }, {}, signal);
    const status = await lookup('getTransactionStatus'), body = await lookup('getTxByHash');
    const dropped = rpcEnvelope(status, 200, emptyOrNull) && hasKeys(status.response, ['state']) && status.response.state === 'dropped'
      && rpcEnvelope(body, 404, extra => hasKeys(extra, ['reason', 'checkedThroughBlock']) && extra.reason === 'not_found'
        && isHeight(extra.checkedThroughBlock) && extra.checkedThroughBlock >= head) && body.response === null;
    // Two empty indexes do not establish that the node dropped this dispatch.
    if (!dropped) throw refuse(RETAINED_INVALID);
    if (!bounded) {
      const number = storageWriteAccountNonce(await nodeRead('getAddressNonce', { address: signer }, signal));
      if (number !== content.nonce - 1) throw refuse(RETAINED_INVALID);
    }
  }
  // With a taken send hold `{hold, attempt}`, the authorization is the hold's, checked again and never asked for anew, and the
  // hold must still be current right before the dispatch and in the gate's last synchronous run before the send.
  async function replay(retained, signal, { hold = null, attempt = null, afterRefusal = false } = {}) {
    assertUnlocked();
    signal.throwIfAborted();
    const held = await replayReservation(retained);
    const tx = parseRetained(retained, reservationDomain(held));
    activeSends.set(tx.hash, (activeSends.get(tx.hash) ?? 0) + 1);
    try {
      const binding = attempt ? await heldSendApproval(held, attempt, signal) : await replayApproval(held, tx, signal);
      assertApprovalCovers(binding.requestText, tx.content);
      // The confirmation reaches the approval, so it is asked only of a node whose chain is the pinned one.
      await observer.observe({ signal });
      const validity = await confirmRetained(tx, retained, signal);
      try {
        if (await settleOnAbort(approval.confirm(binding, validity), signal) !== true) throw new Error('the approval ledger did not confirm the write');
        if (!paymentEvidenceConfirmationMatches(validity, retained.signedTransaction)) throw new Error('the confirmation changed during the policy check');
      } catch (cause) { throw signal.aborted ? cause : refuse('approval_required', cause); }
      signal.throwIfAborted();
      if (hold && hold.revision() === null) throw refuse('approval_required', new Error('the approval held for this send is no longer current; nothing was sent'));
      let dispatch;
      if (held.active.unsentHash !== tx.hash) dispatch = await requireResend(tx, held, validity.response.data.reference_block, signal);
      else if (afterRefusal) {
        // On a bounded build this first send after refusal is final. Save the hash before dispatch,
        // under the same reservation lock as the reference block. Only its own proof can end it.
        const { rule } = referenceBlockWindow(await nodeRead('getNetworkInfo', {}, signal));
        if (rule === 'unknown') throw refuse(RETAINED_INVALID);
        dispatch = { finalDispatch: rule !== 'height-unchecked' };
      }
      return await dispatchHeld(retained, validity, signal, hold, dispatch, held);
    } finally {
      const remaining = (activeSends.get(tx.hash) ?? 1) - 1;
      if (remaining > 0) activeSends.set(tx.hash, remaining); else activeSends.delete(tx.hash);
    }
  }
  // Persist the first dispatch even when confirmation did not advance the reference block.
  async function noteReferenceBlock(retained, before, referenceBlock, finalDispatch) {
    const held = await replayReservation(retained);
    if (held.active.unsentHash !== before.active.unsentHash) throw refuse(RETAINED_INVALID);
    await reservations.noteReferenceBlockLocked(held, referenceBlock, finalDispatch);
  }
  function dispatchHeld(retained, validity, signal, hold, { checkHead, finalDispatch } = {}, before) {
    return trackNetworkWrite(network, rigSelection, async () => {
      await assertRigNodeCurrent(signal);
      let refusedAtBarrier = false;
      const finalCheck = hold || rigSelection ? () => {
        network.assertWrite();
        if (!hold || hold.revision() !== null) return;
        refusedAtBarrier = true;
        throw new EmbeddedWalletError('approval_required', 'the approval held for this send is no longer current; nothing was sent');
      } : undefined;
      return withSendLocks(async () => {
        if (await sendableReservation(retained) === null) throw refuse(RETAINED_INVALID);
        signal.throwIfAborted(); network.assertWrite();
        const mark = () => noteReferenceBlock(retained, before, validity.response.data.reference_block, finalDispatch);
        const dispatch = { finalCheck, checkHead, mark, attempted: false };
        try {
          const answer = await execute('broadcastTx', validity, retained, signal, dispatch);
          if (classifyStorageWriteSubmission(answer, retained.txHash) !== 'accepted') throw refuse('node_reply_invalid');
          return { status: 'accepted', txHash: retained.txHash };
        } catch (cause) {
          if (!dispatch.attempted) throw cause;
          throw refuse(refusedAtBarrier ? 'approval_required' : 'outcome_unknown', cause);
        }
      });
    });
  }

  const { resolveKeyCall, verifyExecution, verifyNeverExecuted, addressWrite, closingStateFor } = createEvidenceReadback({ signer, pins, observer, owner, post, fetchPinned, nodeRead, readQualifiedBuild, signatureDomainLatch, reservations,
    isBeingSent: txHash => (activeSends.get(txHash) ?? 0) > 0 });
  async function retainedFor({ txHash, signedTransaction, nonce }) {
    if (signedTransaction !== undefined) return { txHash, signedTransaction, nonce };
    const { active } = (await reservations.current(signer)) ?? {};
    if (active?.operation !== OPERATION || active.signed?.txHash !== txHash) throw refuse(RETAINED_INVALID);
    return { txHash, signedTransaction: active.signed.projectionText, nonce: active.nonce };
  }
  // Ends the reservation that holds the proven bytes. An authorization the operator released cannot be settled spent and would keep
  // the signer reserved after the execution: when the ledger refuses the spend and no longer holds it open, the reservation ends
  // without a settlement. A ledger that still holds it open, or cannot be read, keeps the reservation.
  async function consumeExecuted(held, observation, signal) {
    try { await reservations.consume(held, observation); } catch (cause) {
      const { approvalId, approvalIntent } = held.active;
      if (cause?.code !== SETTLEMENT_FAILED || approvalId === null || await reopenApproval(approvalId, approvalIntent, signal) !== null) throw cause;
      await reservations.consume(held, observation, { approvalEnded: true });
    }
  }
  // Returns once the chain proves the execution of exactly the retained bytes, after the reservation holding them, if any, ended (with
  // `keepExecuted` it stays); throws the cause otherwise.
  async function endIfExecuted(asked, signal, keepExecuted, closing) {
    signal.throwIfAborted();
    const retained = await retainedFor(asked), held = await reservationHolding(retained), tx = parseKept(retained, held);
    if (retained.nonce !== tx.content.nonce) throw refuse(RETAINED_INVALID);
    if (closing && held) throw refuse(RETAINED_INVALID);
    const checked = await verifyExecution(tx, signal, held === null ? null : reservationDomain(held), closing);
    if (checked) return { state: 'never-executed', ...checked };
    signal.throwIfAborted();
    if (held !== null && !keepExecuted) await consumeExecuted(held, { status: 'executed', authenticated: true, txHash: tx.hash, projectionText: retained.signedTransaction }, signal);
  }
  // Returns the proof that the retained bytes can never be executed, after the reservation holding them, if any, ended; throws the
  // missing part otherwise. The reservation is read before the chain, so one changed meanwhile, by a send for example, is kept.
  async function endIfNeverExecuted(asked, signal, readbackCode) {
    const retained = await retainedFor(asked), holding = await reservationHolding(retained), tx = parseKept(retained, holding);
    const { held, closing } = await closingStateFor(holding, tx, readbackCode, signal);
    const { connectionId } = await owner.getContext();
    const { numberUsedBy, proof } = await verifyNeverExecuted(tx, closing, signal, held?.active.signed.referenceBlock);
    const atAddress = await addressWrite(tx, signal, connectionId);
    if (held !== null) await reservations.retireNeverExecuted(held, { status: 'never-executed', build: closing.build, txHash: tx.hash, projectionText: retained.signedTransaction, numberUsedBy });
    return Object.defineProperty({ state: 'never-executed', ...atAddress }, 'proof', { value: proof });
  }
  // Ends the reservation on an execution or on the proof that there can be none, and returns that state; throws the cause otherwise.
  // Only a chain that shows no execution of the bytes is asked for that proof. Without it the first cause's code is thrown, with both causes.
  async function endOnProof(asked, signal, { keepExecuted = false } = {}) {
    try {
      await endIfExecuted(asked, signal, keepExecuted);
      return { state: 'applied' };
    } catch (cause) {
      if (![NOT_EXECUTED, READBACK_UNVERIFIED].includes(cause?.code)) throw cause;
      try { return await endIfNeverExecuted(asked, signal, cause.code); } catch (missing) {
        throw refuse(cause.code, new AggregateError([cause, missing], 'the chain shows neither an execution nor that there can be none', { cause: missing }));
      }
    }
  }
  // The proven state of the bytes; `pending` with the cause kept otherwise.
  async function transactionState(asked, signal, { closing, executionOnly }) {
    try {
      if (!closing && !executionOnly) return await endOnProof(asked, signal);
      return await endIfExecuted(asked, signal, false, closing) ?? { state: 'applied' };
    } catch (cause) {
      const answer = { state: 'pending' };
      recordCause(answer, cause);
      return answer;
    }
  }

  // Whether the node still takes the signature form of the held bytes. Bytes signed with the chain id stay in the last form.
  async function inPresentForm(held, signal) {
    if (reservationDomain(held).activated) return true;
    await observer.observe({ signal });
    return !signatureDomainLatch.observe(await nodeRead('getNetworkInfo', {}, signal)).activated;
  }
  // The same evidence gets its bytes back in the current signature form. An earlier form needs proof first.
  // Keep executed bytes reserved for this address so it cannot sign again.
  async function checkOwnForm(logicalAddress, signal) {
    const held = await reservations.current(signer), active = held?.active;
    if (held?.active?.keyCall) {
      try { await resolveKeyCall(held, signal); } catch (cause) {
        signal.throwIfAborted();
        throw refuse('signer_lane_busy', cause);
      }
    }
    if (!active?.signed || active.operation !== OPERATION || active.operationKey !== logicalAddress) return;
    try {
      if (await inPresentForm(held, signal)) return;
      await endOnProof({ txHash: active.signed.txHash }, signal, { keepExecuted: true });
    } catch (cause) {
      signal.throwIfAborted();
      throw refuse('signer_lane_busy', cause);
    }
    signal.throwIfAborted();
  }
  // Claims the signer for the input: `{answer}` (its stored bytes) or `{reservation, nonce}`. A stored request without bytes is
  // uncertain, or busy while this adapter's own ahead approval for it is in progress.
  async function claimFor(request, signal) {
    await checkOwnForm(request.logicalAddress, signal);
    // The lane is checked under the signer's lock, the lock the native transport holds to issue a write, so no write is issued between this check and the claim.
    const reserve = () => reservations.reserve({ signer, operation: OPERATION, operationKey: request.logicalAddress, readChainNonce, signal, beforeClaim: () => assertNativeLaneIdle(signal) });
    const { reservation, nonce } = await claimEvidenceLane(reserve, transport, signer, signal, txHash => endOnProof({ txHash }, signal));
    const { signed, approvalIntent, attemptId } = reservation.active;
    if (signed !== null) {
      if (signed.inputDigest !== request.inputDigest) throw refuse('signer_lane_busy');
      return { answer: { signedTransaction: signed.projectionText, txHash: signed.txHash, nonce } };
    }
    if (approvalIntent === null) return { reservation, nonce };
    const inProgress = [...liveAttempts].some(attempt => attempt.kind === 'sign' && attempt.held.active.attemptId === attemptId);
    if (inProgress) throw refuse('signer_lane_busy', new Error('an approval for this evidence is in progress; nothing was signed'));
    throw refuse(UNCERTAIN, new Error('an earlier call stopped while its approval could still be prepared'));
  }

  // A grant the operator gave alone has no ledger id, and the reservation settles nothing for it: it is ended here by its token.
  async function settleManualGrant({ binding }) {
    if (binding?.ledgerId === null) await approval.settle(binding, 'released', 'unsigned-retired');
  }
  // Ends a sign attempt that failed before its bytes were stored. A manual grant is settled first; if that fails, its cause is
  // recorded on `error` and the reservation is kept. With `retire` false the reservation is no longer the attempt's and stays.
  async function retireAttempt(attempt, error, { retire = true } = {}) {
    liveAttempts.delete(attempt);
    if (error?.code === UNCERTAIN) return;
    try { await settleManualGrant(attempt); } catch (cause) {
      if (Object(error) === error) recordCause(error, cause);
      return;
    }
    if (retire) await retireUnlessUncertain(attempt.held, error);
  }
  // Settles an unused hold. Never rejects: a failure is `{released: false}` with its cause, and recovery retires the reservation.
  // A send hold's authorization stays with the kept bytes, which the reservation keeps.
  async function releaseAttempt(attempt) {
    liveAttempts.delete(attempt);
    if (attempt.kind === 'send') return Object.freeze({ released: true });
    try {
      await settleManualGrant(attempt);
      await reservations.retireUnsigned(attempt.held);
      return Object.freeze({ released: true });
    } catch (error) {
      const answer = Object.freeze({ released: false });
      recordCause(answer, error);
      return answer;
    }
  }
  // Claims and plans in the queue, then asks outside it, right after the checks run again with no await in between.
  async function approveClaim(request, signal) {
    const claim = await inQueue(signal, async () => {
      const claimed = await claimFor(request, signal);
      if (claimed.answer) return claimed;
      const attempt = { kind: 'sign', request, held: claimed.reservation, nonce: claimed.nonce, binding: null };
      liveAttempts.add(attempt);
      try { Object.assign(attempt, await planFresh(request, attempt.held, attempt.nonce, signal)); }
      catch (error) { await retireAttempt(attempt, error); throw error; }
      return { attempt };
    });
    if (claim.answer) return { answer: claim.answer };
    const { attempt } = claim;
    try {
      assertReadyToAsk();
      attempt.held = (await approveFresh(attempt.held, attempt.requestText, signal, attempt)).held;
    } catch (error) { await retireAttempt(attempt, error); throw error; }
    return { approval: createApprovalHold({ requestText: attempt.requestText, attempt, stopped,
      revocationGeneration: () => approval.revocationGeneration(), expired: () => attempt.timer.expired(), settle: releaseAttempt }) };
  }
  // The ledger still holds the attempt's authorization open: its id reopens, or a manual grant is open under the same token.
  // Returns the ledger's answer.
  async function assertAuthorizationOpen(binding, signal) {
    let open;
    try {
      open = binding.ledgerId === null ? await settleOnAbort(approval.open(binding.requestText), signal) : await reopenApproval(binding.ledgerId, binding.requestText, signal);
    } catch (cause) { throw signal.aborted ? cause : refuse('approval_required', cause); }
    const stillOpen = binding.ledgerId === null ? open?.ledgerId === null && open.requestText === binding.requestText && open.token === binding.token : open !== null;
    if (!stillOpen) throw refuse('approval_required', new Error('the approval is no longer open; nothing was signed or sent'));
    return open;
  }
  // A send hold's authorization must still be the reservation's and still open; nothing is asked of the ledger.
  async function heldSendApproval(held, { binding }, signal) {
    const { approvalId, approvalIntent } = held.active;
    if (approvalIntent !== binding.requestText || approvalId !== binding.ledgerId) throw refuse('approval_required', new Error('the reservation no longer holds the approved authorization; nothing was sent'));
    return assertAuthorizationOpen(binding, signal);
  }
  // The chain's next nonce, fees and signature domain must still match the approved plan. Returns the node's height rule as it is now.
  async function assertPlannedInputs(attempt, current, signal) {
    const chain = await readChainNonce({ signal });
    if (!Number.isSafeInteger(chain) || chain < 0) throw refuse('invalid_nonce');
    if (Math.max(chain + 1, current.floor) !== attempt.nonce) throw refuse('approval_mismatch');
    const { signatureDomain, networkFeeDem, rpcFeeDem, window } = await readDebitInputs(signal), planned = attempt.debitInputs;
    if (!sameSignatureDomain(signatureDomain, planned.signatureDomain) || networkFeeDem !== planned.networkFeeDem || rpcFeeDem !== planned.rpcFeeDem) throw refuse('approval_mismatch');
    return window;
  }
  const ownsSignAttempt = attempt => attempt.kind === 'sign' && liveAttempts.has(attempt);
  // Uses this adapter's current hold once, in the caller's pass; only an unmarked, certain refusal retires the attempt.
  async function signWithHold(request, hold, signal) {
    const attempt = takeApprovalHold(hold, ownsSignAttempt);
    if (attempt === null) throw refuse('approval_required', new Error('the approval held for this CREATE is gone, used, stopped, withdrawn or not this wallet\'s; nothing was read or signed'));
    let retire = true;
    const finalCheck = () => {
      if (hold.revision() === null) throw new EmbeddedWalletError('approval_required', 'the approval held for this CREATE is no longer current; nothing was signed');
    };
    try {
      return await inQueue(signal, async () => {
        if (request.inputDigest !== attempt.request.inputDigest) throw refuse('approval_mismatch');
        const current = await reservations.current(signer);
        if (current?.revision !== attempt.held.revision || current.active?.attemptId !== attempt.held.active.attemptId) {
          retire = false;
          throw refuse('approval_required', refuse('signer_reservation_stale'));
        }
        await assertAuthorizationOpen(attempt.binding, signal);
        const window = await assertPlannedInputs(attempt, current, signal);
        signal.throwIfAborted();
        return await signPlanned({ ...attempt, window }, signal, finalCheck);
      });
    } catch (error) {
      await retireAttempt(attempt, error, { retire });
      throw error;
    } finally {
      endApprovalHold(hold);
      liveAttempts.delete(attempt);
    }
  }
  // Makes the kept bytes' authorization current before the pass: every step that asks nobody runs in the queue, and only a
  // replacement's `prepare` runs outside it, right after the checks run again. Signs and sends nothing.
  async function approveSend(retained, signal) {
    const { held, tx, open } = await inQueue(signal, async () => {
      const holding = await sendableReservation(retained);
      if (holding === null) throw refuse(RETAINED_INVALID);
      const parsed = parseRetained(retained, reservationDomain(holding));
      return { held: holding, tx: parsed, open: await replayApproval(holding, parsed, signal, { ask: false }) };
    });
    let binding = open;
    if (binding === null) {
      assertReadyToAsk();
      binding = await askReplacement(held, signal);
    }
    signal.throwIfAborted();
    assertApprovalCovers(binding.requestText, tx.content);
    const attempt = { kind: 'send', txHash: retained.txHash, binding };
    liveAttempts.add(attempt);
    return { approval: createApprovalHold({ requestText: binding.requestText, attempt, stopped,
      revocationGeneration: () => approval.revocationGeneration(), settle: releaseAttempt }) };
  }
  // Uses this adapter's current send hold for these bytes once, in the caller's pass.
  async function broadcastWithHold(retained, hold, signal, afterRefusal) {
    const attempt = takeApprovalHold(hold, candidate => candidate.kind === 'send' && liveAttempts.has(candidate) && candidate.txHash === retained?.txHash);
    if (attempt === null) throw refuse('approval_required', new Error('the approval held for this send is gone, used, stopped, withdrawn or not this wallet\'s; nothing was read or sent'));
    try { return await inQueue(signal, () => replay(retained, signal, { hold, attempt, afterRefusal })); } finally {
      endApprovalHold(hold);
      liveAttempts.delete(attempt);
    }
  }

  return Object.freeze({
    async approveAhead(input, { signal = new AbortController().signal } = {}) {
      assertReadyToAsk();
      const request = checkedInput(input, signer);
      signal.throwIfAborted();
      return approveClaim(request, signal);
    },
    async signCreate(input, { signal = new AbortController().signal, approval: hold } = {}) {
      network.assertWrite();
      assertUnlocked();
      const request = checkedInput(input, signer);
      signal.throwIfAborted();
      if (hold !== undefined) return signWithHold(request, hold, signal);
      return inQueue(signal, async () => {
        const claim = await claimFor(request, signal);
        return claim.answer ?? signFresh(request, claim.reservation, claim.nonce, signal);
      });
    },
    async approveSendAhead(retained, { signal = new AbortController().signal } = {}) {
      assertReadyToAsk();
      signal.throwIfAborted();
      return approveSend(retained, signal);
    },
    async broadcast(retained, { signal = new AbortController().signal, approval: hold, afterRefusal } = {}) {
      network.assertWrite();
      return hold === undefined ? inQueue(signal, () => replay(retained, signal, { afterRefusal })) : broadcastWithHold(retained, hold, signal, afterRefusal);
    },
    async readAccountNonce({ signal = new AbortController().signal } = {}) {
      network.assertSame();
      const nonce = storageWriteAccountNonce(await nodeRead('getAddressNonce', { address: signer }, signal));
      if (nonce === null) throw refuse('invalid_nonce');
      return nonce;
    },
    async readTransactionState(retained, { signal = new AbortController().signal, ...options } = {}) { network.assertSame(); return transactionState(retained, signal, options); },
  });
}
