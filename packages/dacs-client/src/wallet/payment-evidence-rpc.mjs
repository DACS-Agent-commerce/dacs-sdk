import { sha256Hex } from '@kynesyslabs/dacs';
import { sellerWriteDroppedThrough } from '@kynesyslabs/dacs/substrate';
import { activeRig } from '../util/network-selection.mjs';
import { emptyOrNull } from '../util/node-read-envelope.mjs';
import { rpcEnvelope, storageWriteAccountNonce, storageWriteConfirmationMatches } from '../devnet-demo/storage-write-recovery.mjs';
import { AUTHORITY_READ_DEADLINE_MS } from '../public-admission.mjs';
import { fetchBoundedJson, settleOnAbort } from '../util/http.mjs';
import { confirmationTransaction, hasKeys } from './payload-helpers.mjs';
import { refuse, isHeight, isObject } from './payment-evidence-intake.mjs';
import { referenceBlockWindow } from './reference-block-window.mjs';
import { signerReservationKey } from './signer-reservation.mjs';
import { EXECUTION_WINDOW_BLOCKS, SAFETY_MARGIN_BLOCKS } from './storage-write-fate.mjs';

export const RETAINED_INVALID = 'retained_transaction_invalid';

/** The signed CREATE in its retained text, checked for its shape, its own hash and `signer`; its signature is not checked here. */
export function parseRetainedShape({ signedTransaction, txHash }, signer) {
  let tx;
  try { tx = JSON.parse(signedTransaction); } catch (cause) { throw refuse(RETAINED_INVALID, cause); }
  const content = tx?.content;
  const valid = hasKeys(tx, ['hash', 'content', 'signature']) && hasKeys(tx.signature, ['type', 'data']) && tx.hash === txHash && tx.signature.type === 'ed25519'
    && isObject(content) && sha256Hex(JSON.stringify(content)) === txHash
    && content.from === signer && content.type === 'storageProgram' && content.data?.[0] === 'storageProgram' && content.data[1]?.operation === 'CREATE_STORAGE_PROGRAM';
  if (!valid) throw refuse(RETAINED_INVALID);
  return tx;
}

const NODE_REPLY_MAX_BYTES = 4 * 1024 * 1024;

export function createPaymentEvidenceRpc({ demos, journal, pins, owner, fetchImpl, stamps, signer, laneKey, sendableReservation, replayReservation }) {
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
    if (activeRig() && message === 'getNetworkInfo') await owner.checkRoute({ chainIdentity: pins.chainIdentity, signal }, answer.response);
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
  // Asked again after the approval and before the dispatch mark. A build with no last block for the signed bytes also needs
  // the wallet's next account number to be the signed one. `droppedWithReason` says that an earlier read of this same attempt saw
  // the drop with a reason: a later answer without one keeps the earlier limit and the final mark.
  async function requireResend(tx, held, confirmedAt, signal, droppedWithReason) {
    const { window, rule, head, bounded, end } = await resendWindow(tx, held, signal);
    if (!bounded && !window.surelyAccepted(confirmedAt, head)) throw refuse(RETAINED_INVALID);
    const fiveEnd = Math.min(end, tx.content.reference_block + EXECUTION_WINDOW_BLOCKS - SAFETY_MARGIN_BLOCKS);
    let latestFive = (await requireAbsence(tx, head, bounded, signal)) || droppedWithReason;
    if (bounded && latestFive && head >= fiveEnd) throw refuse(RETAINED_INVALID);
    // Keep the original boundary even if this confirmation advances the saved reference.
    const checkHead = async () => {
      const current = referenceBlockWindow(await nodeRead('getNetworkInfo', {}, signal));
      if (current.version !== window.version || current.rule !== rule) throw refuse(RETAINED_INVALID);
      const latest = await nodeRead('getLastBlockNumber', {}, signal);
      if (!isHeight(latest) || latest < head || (bounded ? latest >= end : !window.surelyAccepted(confirmedAt, latest))) throw refuse(RETAINED_INVALID);
      latestFive = (await requireAbsence(tx, latest, bounded, signal)) || latestFive;
      if (bounded) {
        const limit = latestFive ? fiveEnd : end;
        const after = await nodeRead('getLastBlockNumber', {}, signal);
        if (!isHeight(after) || after < latest || after >= limit) throw refuse(RETAINED_INVALID);
      }
    };
    return { checkHead, finalDispatch: !bounded, requireFinal: () => latestFive };
  }
  async function requireAbsence({ hash, content }, head, bounded, signal) {
    const lookup = message => post({ method: 'nodeCall', params: [{ message, data: { hash } }] }, {}, signal);
    const status = await lookup('getTransactionStatus'), body = await lookup('getTxByHash');
    // Two empty indexes do not establish that the node dropped this dispatch.
    if (!sellerWriteDroppedThrough(status, body, head)) throw refuse(RETAINED_INVALID);
    if (!bounded) {
      const number = storageWriteAccountNonce(await nodeRead('getAddressNonce', { address: signer }, signal));
      if (number !== content.nonce - 1) throw refuse(RETAINED_INVALID);
    }
    return Object.hasOwn(status.response, 'reason');
  }

  return { assertApprovalCovers, fetchPinned, post, withSendLocks, execute, nodeRead, paymentEvidenceConfirmationMatches, confirmRetained, resendWindow, requireAbsence, requireResend };
}
