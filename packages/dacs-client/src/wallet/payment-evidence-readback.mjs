// Reads the chain back for one signed payment-evidence CREATE of the seller: that the chain executed exactly its bytes, or that it never
// can. Every read goes through the adapter's bounded requests to the pinned node. Nothing here signs or sends, and only the closing of a
// write is stored, in its reservation.
import { canReclose, isDemosDroppedThrough, sellerWriteDroppedThrough, storageWriteAbsentThrough, SAFETY_MARGIN_BLOCKS, closingVersion, proveNeverExecuted as proveStorageWriteNeverExecuted, savedWindowBuild } from '@kynesyslabs/dacs/substrate';
import { canonicalize, decodeDemosCommittedInclusion, decodeDemosUnknownTransactionStatus, demosTransactionContentMatches, withoutDemosFailureText, withSignedReferenceBlock } from '@kynesyslabs/dacs';
import { creationProvenanceMatches } from '../dacs/demos-sr2-adapter.mjs';
import { BARE_HASH_DOMAIN, hasSignatureDomainActivationHeight, transactionSignatureMessage, verifyTransactionSignature } from '../dacs/transaction-signature-domain.mjs';
import { deriveStorageAddress } from '../dacs/wallet-transactions.mjs';
import { rpcEnvelope, storageWriteAccountNonce, storageWriteIdentityMatches } from '../devnet-demo/storage-write-recovery.mjs';
import { activeRig, committedRigInclusion, validInclusionHeight } from '../util/network-selection.mjs';
import { referenceBlockWindow } from './reference-block-window.mjs';
import { hasKeys } from './payload-helpers.mjs';
import { SHA256_HEX, isObject, refuse, sameJson } from './payment-evidence-intake.mjs';
import { EXECUTION_WINDOW_BLOCKS, FATE_UNPROVEN, includedInBlock, proveNeverExecuted, writeAtAddress } from './storage-write-fate.mjs';

/** The chain answers that it has not seen the hash. */
export const NOT_EXECUTED = 'transaction_not_executed';
/** The chain's answer does not show the execution of exactly these bytes. */
export const READBACK_UNVERIFIED = 'readback_unverified';
const RETAINED_INVALID = 'retained_transaction_invalid';
const MAX_BLOCK_TRANSACTIONS = 10_000;

// Under a selected profile an inclusion counts only when the profile accepts its height and its result as committed.
const isCommitted = (status, blockNumber) => !activeRig() || committedRigInclusion(status, blockNumber);

function committedFailure(answer) {
  if (!rpcEnvelope(answer, 200, extra => extra === null || extra === '') || answer.response?.state !== 'failed') return null;
  const status = { ...withoutDemosFailureText(answer.response), state: 'included' };
  const inclusion = decodeDemosCommittedInclusion(status);
  return inclusion?.state === 'committed' && isCommitted(status, inclusion.blockNumber) ? status : null;
}

// Nodes can be a few blocks apart, so a later read may have searched less far. The failed block and its committed result must stay the same,
// and an answer that reported coverage before must still report it.
function sameFailure(saved, current) {
  const before = committedFailure(saved), after = committedFailure(current);
  return before !== null && after !== null && before.blockNumber === after.blockNumber
    && (before.resultCommittedInBlock === undefined || after.resultCommittedInBlock === before.resultCommittedInBlock)
    && (before.checkedThroughBlock === undefined || Number.isSafeInteger(after.checkedThroughBlock));
}

/**
 * Creates the readback for the writes of `signer` on the chain of `pins`. `post(body, headers, signal)`, `fetchPinned(url, options,
 * signal)` and `nodeRead(message, data, signal)` are the adapter's bounded requests, `observer` checks the chain identity and
 * `owner` names the current connection. `signatureDomainLatch` is the adapter's, so a node answer that goes back from an active signature
 * form is refused. Returns:
 * - `verifyExecution(tx, signal, savedDomain)`: resolves when the chain executed exactly the kept signed CREATE `tx`, in whatever block
 *   lists it; rejects NOT_EXECUTED for a hash the chain has not seen, READBACK_UNVERIFIED or another cause otherwise. `savedDomain` is the
 *   signature form saved with the bytes, which the caller verified; without it the form is found from their own signature;
 * - `verifyNeverExecuted(tx, closing, signal, referenceBlock)`: `proveNeverExecuted` for `tx`, over every block from the one it was signed
 *   under to the end of the window behind the saved closing block on the recorded build; `referenceBlock` is the latest one it was sent under;
 * - `addressWrite(tx, signal, connectionId)`: `writeAtAddress` for `tx`, once it can never run;
 * - `closingStateFor(held, tx, readback, signal)`: `{held, closing}` for the reservation `held` of `tx`, or null for an ended one.
 *   A used number can stop resends before the last execution block. Only after the window can the adapter save that block.
 *   When `isBeingSent(txHash)` is false, it marks the bytes closed in `reservations`, then reads the
 *   last confirmed block and saves it and its build with the mark. For bytes reported dropped it reads that block first, and marks nothing
 *   unless every answer came from one connection and build. A head below a block already shown as confirmed is refused, and nothing is saved for it.
 */
export function createEvidenceReadback({ signer, pins, observer, owner, post, fetchPinned, nodeRead, readQualifiedBuild, signatureDomainLatch, reservations, isBeingSent }) {
  // The node's record of the original: with this status, in this block, and with the same signature. The node also reports an empty
  // `ed25519_signature` and `attrs` beside the signed members; any other member refuses.
  function recordedAs(record, tx, blockNumber, status) {
    const { ed25519_signature: dual = null, attrs, ...reported } = isObject(record) ? record : {};
    return hasKeys(reported, ['hash', 'content', 'signature', 'status', 'blockNumber']) && (dual === null || dual === '') && (attrs === undefined || isObject(attrs))
      && reported.hash === tx.hash && reported.status === status && reported.blockNumber === blockNumber && sameJson(reported.signature, tx.signature)
      && isObject(reported.content);
  }
  // The executed form of the original: successful, in the status's block, with the complete content. A reference block the node returns
  // in `attrs` is compared as part of the content once the hash and the signer's signature, in the form `domain` of the kept bytes,
  // prove it was signed.
  async function executedMatches(executed, tx, blockNumber, domain) {
    if (!recordedAs(executed, tx, blockNumber, 'confirmed')) return false;
    const content = await withSignedReferenceBlock({
      hash: tx.hash, sender: signer, signedContent: tx.content, content: comparedExecutedContent(tx.content, executed.content), transaction: executed,
      signedMessage: () => transactionSignatureMessage(domain, tx.hash),
    });
    return content !== null && demosTransactionContentMatches(tx.content, content, tx.hash);
  }
  // The node's record that the original failed. Its `attrs` name the reference block it judged the write by, which can be the
  // confirmation's and not the signed one, so only a reference block in the content itself is compared.
  function failedMatches(record, tx) {
    return validInclusionHeight(record.blockNumber) && recordedAs(record, tx, record.blockNumber, 'failed')
      && demosTransactionContentMatches(tx.content, { reference_block: tx.content.reference_block, ...comparedExecutedContent(tx.content, record.content) }, tx.hash);
  }
  // The node's executed copy can omit the pinned network and chain identity the signed CREATE carries. Only when it omits both, and
  // the signed content names the pinned ones, are they taken from the signed content for the comparison, as the seller host's
  // readback does; an executed copy that carries either member is compared as served.
  function comparedExecutedContent(signed, executed) {
    const signedPins = signed.network === pins.network && signed.chainIdentity === pins.chainIdentity;
    const omitsBoth = !Object.hasOwn(executed, 'network') && !Object.hasOwn(executed, 'chainIdentity');
    return signedPins && omitsBoth ? { ...executed, network: signed.network, chainIdentity: signed.chainIdentity } : executed;
  }
  // An authenticated block of this chain that lists the hash; block one's previous hash is the chain identity. Only the members that
  // decide this are read: the block's `content` also carries the node's other members, which are accepted.
  function blockListsHash(block, blockNumber, txHash) {
    const { previousHash, ordered_transactions: hashes } = isObject(block?.content) ? block.content : {};
    return (hasKeys(block, ['number', 'status', 'hash', 'content']) || storageWriteIdentityMatches(block)) && block.number === blockNumber && block.status === 'confirmed' && SHA256_HEX.test(block.hash)
      && (blockNumber !== 1 || previousHash === pins.chainIdentity)
      && Array.isArray(hashes) && hashes.length <= MAX_BLOCK_TRANSACTIONS && hashes.every(hash => SHA256_HEX.test(hash)) && hashes.includes(txHash);
  }
  async function readProgram(tx, signal) {
    const program = await fetchPinned(`${pins.endpoint.replace(/\/$/, '')}/storage-program/${tx.content.to}`, {}, signal);
    signal.throwIfAborted();
    return program;
  }
  // The node must serve the program this CREATE made: its address, its exact data and metadata, its program name, the signer as owner,
  // and creation provenance that names this CREATE (both members, or neither).
  async function verifyStorageProgram(tx, signal) {
    const operation = tx.content.data[1];
    if (tx.content.to !== deriveStorageAddress(signer, operation.programName, tx.content.nonce, '')) throw refuse(READBACK_UNVERIFIED);
    const program = await readProgram(tx, signal);
    const programOwner = typeof program?.owner === 'string' ? program.owner.toLowerCase() : null;
    const matches = program?.success === true && programOwner === signer && program.storageAddress === tx.content.to && program.programName === operation.programName
      && isObject(program.data) && canonicalize(program.data) === canonicalize(operation.data) && isObject(program.metadata) && canonicalize(program.metadata) === canonicalize(operation.metadata)
      && creationProvenanceMatches(program, tx.hash, true);
    if (!matches) throw refuse(READBACK_UNVERIFIED);
  }
  // The one form the wallet signed the kept bytes `tx` in, once their reservation and the form saved with it are gone: the form their own
  // signature verifies in, over the bare hash or with the node's chain id. The network can include the earlier form after the form changed,
  // so the block that includes them does not decide it. A signature in neither form is not the wallet's.
  async function verifyKeptForm(tx, signal) {
    let present;
    try { present = signatureDomainLatch.observe(await nodeRead('getNetworkInfo', {}, signal)); } catch (cause) { throw refuse(READBACK_UNVERIFIED, cause); }
    if (!hasSignatureDomainActivationHeight(present)) throw refuse(READBACK_UNVERIFIED);
    const domain = [BARE_HASH_DOMAIN, present].find(form => verifyTransactionSignature({ address: signer, hash: tx.hash, signature: tx.signature.data, domain: form }));
    if (domain === undefined) throw refuse(RETAINED_INVALID);
    return domain;
  }
  async function verifyExecution(tx, signal, savedDomain = null, closing) {
    const connection = closing && (await owner.getContext()).connectionId;
    if (closing) await owner.checkRoute({ chainIdentity: pins.chainIdentity, signal });
    await observer.observe({ signal });
    // The chain can be past the saved window by now, also after a restart, so the search must reach the head read here.
    const opening = closing && await readHead(signal);
    const statusAnswer = await post({ method: 'nodeCall', params: [{ message: 'getTransactionStatus', data: { hash: tx.hash } }] }, {}, signal);
    signal.throwIfAborted();
    if (closing) {
      const state = statusAnswer?.response;
      if (!connection || connection !== (proofConnection ??= connection) || closingVersion(await nodeRead('getNetworkInfo', {}, signal)) !== closing.build) throw refuse(FATE_UNPROVEN);
      if (state?.state !== 'included') {
        const body = await fateReads(tx, closing.build).call('getTxByHash', { hash: tx.hash }, signal);
        const head = Math.max(opening, closing.block.number + EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS);
        const clear = closing.failed
          ? sameFailure(closing.failed, statusAnswer) && rpcEnvelope(body, 200, extra => extra === null || extra === '') && body.response?.blockNumber === state.blockNumber && failedMatches(body.response, tx)
          : (statusAnswer?.result === 404 && body?.result === 404 && storageWriteAbsentThrough(statusAnswer, body, head))
            || sellerWriteDroppedThrough(statusAnswer, body, head);
        if (!clear) throw refuse(FATE_UNPROVEN);
        const atAddress = await addressWrite(tx, signal, connection);
        if (closingVersion(await nodeRead('getNetworkInfo', {}, signal)) !== closing.build || (await owner.getContext()).connectionId !== connection) throw refuse(FATE_UNPROVEN);
        return atAddress;
      }
    }
    if (decodeDemosUnknownTransactionStatus(statusAnswer) !== null) throw refuse(NOT_EXECUTED);
    if (!rpcEnvelope(statusAnswer, 200, extra => extra === null || extra === '')) throw refuse('node_reply_invalid');
    // A drop can support a manual resend check. It cannot settle the reservation or prove nonexecution.
    if (isDemosDroppedThrough(statusAnswer, 0)) {
      throw Object.assign(refuse(READBACK_UNVERIFIED), { droppedHash: tx.hash, droppedWithReason: Object.hasOwn(statusAnswer.response, 'reason') });
    }
    const status = decodeDemosCommittedInclusion(statusAnswer.response);
    if (status === null) throw refuse(READBACK_UNVERIFIED);
    if (status.state === 'pending') throw refuse('transaction_result_pending');
    if (!isCommitted(statusAnswer.response, status.blockNumber)) throw refuse(READBACK_UNVERIFIED);
    const domain = savedDomain ?? await verifyKeptForm(tx, signal);
    const executed = await nodeRead('getTxByHash', { hash: tx.hash }, signal);
    if (!await executedMatches(executed, tx, status.blockNumber, domain)) throw refuse(READBACK_UNVERIFIED);
    if (!blockListsHash(await nodeRead('getBlockByNumber', { blockNumber: status.blockNumber }, signal), status.blockNumber, tx.hash)) throw refuse(READBACK_UNVERIFIED);
    await verifyStorageProgram(tx, signal);
    if (closing) await owner.checkRoute({ chainIdentity: pins.chainIdentity, signal });
    if (closing && (await owner.getContext()).connectionId !== connection) throw refuse(FATE_UNPROVEN);
  }
  // The highest block the node showed as confirmed in this process. A head below it is from a node that is behind: it may not have the block
  // that executed a write yet, so its answers do not count. A head whose block was not read is compared only within the read that got it.
  let highestConfirmed = 0;
  function assertNotBehind(head, headBefore = 0) {
    const reached = Math.max(highestConfirmed, headBefore);
    if (head < reached) throw refuse(FATE_UNPROVEN, new Error(`the node is at block ${head}, behind block ${reached}, which it reported before`));
  }
  // `{number, hash}` of block `blockNumber`, which is remembered, or null when the node's answer does not show it as confirmed.
  function confirmedBlock(answer, blockNumber) {
    const block = rpcEnvelope(answer, 200, extra => extra === null || extra === '') ? answer.response : null;
    if (!isObject(block) || block.number !== blockNumber || block.status !== 'confirmed' || !SHA256_HEX.test(block.hash)) return null;
    highestConfirmed = Math.max(highestConfirmed, blockNumber);
    return { number: blockNumber, hash: block.hash };
  }
  let proofConnection;
  // The build read for a saved closing block, by the deadline signal of that pass. The proof takes it once as its first build read.
  const passBuilds = new WeakMap();
  async function takePassBuild(signal) {
    const kept = passBuilds.get(signal);
    passBuilds.delete(signal);
    return kept?.connectionId && (await owner.getContext()).connectionId === kept.connectionId ? kept.reply : undefined;
  }
  const fateReads = (tx, build, proof) => ({
    endpoint: pins.endpoint, checkRoute: (info, signal) => owner.checkRoute({ chainIdentity: pins.chainIdentity, signal }, info),
    call: async (message, data, signal) => {
      const answer = (message === 'getNetworkInfo' && build !== undefined && await takePassBuild(signal)) || await post({ method: 'nodeCall', params: [{ message, data }] }, {}, signal);
      if (proof && message === 'getTransactionStatus' && answer?.response?.state === 'failed') proof.failed = answer;
      if (message === 'getNetworkInfo' && build !== undefined && closingVersion(answer?.response) !== build) throw refuse(FATE_UNPROVEN);
      if (message === 'getBlockByNumber') confirmedBlock(answer, data.blockNumber);
      if (message === 'getLastBlockNumber' && Number.isSafeInteger(answer?.response)) assertNotBehind(answer.response);
      if (message === 'getTransactionStatus' && answer?.response?.state === 'included'
          && (decodeDemosCommittedInclusion(answer.response)?.state !== 'committed' || !isCommitted(answer.response, answer.response.blockNumber))) {
        throw refuse(FATE_UNPROVEN, new Error('the inclusion is not committed'));
      }
      return answer;
    },
    connection: async () => (await owner.getContext()).connectionId,
    failedMatches: record => failedMatches(record, tx),
    ...(typeof readQualifiedBuild === 'function' ? { qualifiedBuild: signal => readQualifiedBuild({ signal }) } : {}),
  });
  // Whether the node shows a confirmed-block failed record of these exact signed bytes.
  async function isRecordedFailed(tx, signal) {
    const statusAnswer = await post({ method: 'nodeCall', params: [{ message: 'getTransactionStatus', data: { hash: tx.hash } }] }, {}, signal);
    const bodyAnswer = await post({ method: 'nodeCall', params: [{ message: 'getTxByHash', data: { hash: tx.hash } }] }, {}, signal);
    signal.throwIfAborted();
    const state = isObject(statusAnswer) && statusAnswer.result === 200 && isObject(statusAnswer.response) ? statusAnswer.response : null;
    const record = isObject(bodyAnswer) && bodyAnswer.result === 200 && isObject(bodyAnswer.response) ? bodyAnswer.response : null;
    const claimed = state !== null && record !== null && ['included', 'failed'].includes(state.state)
      && record.hash === tx.hash && record.status === 'failed' && Number.isSafeInteger(record.blockNumber) && record.blockNumber >= 0
      && (state.blockNumber === undefined || state.blockNumber === record.blockNumber)
      && (state.state === 'failed' || isCommitted(state, record.blockNumber));
    if (!claimed || !failedMatches(record, tx)) return false;
    return includedInBlock(await nodeRead('getBlockByNumber', { blockNumber: record.blockNumber }, signal), tx.hash, record.blockNumber);
  }
  const verifyNeverExecuted = async (tx, closing, signal, referenceBlock) => {
    if (closing != null && !savedWindowBuild(closing.build)) throw refuse(FATE_UNPROVEN);
    const proof = { ...closing };
    const result = await proveNeverExecuted({ sellerWrite: true, hash: tx.hash, nonce: tx.content.nonce, signedReference: tx.content.reference_block, referenceBlock,
      closingBlock: closing?.block, address: signer, pins, reads: fateReads(tx, closing?.build, proof), signal });
    await owner.checkRoute({ chainIdentity: pins.chainIdentity, signal });
    return { ...result, proof };
  };
  async function addressWrite(tx, signal, connectionId) {
    const result = await writeAtAddress(() => readProgram(tx, signal), { hash: tx.hash, storageAddress: tx.content.to });
    await readHead(signal);
    if (!connectionId || (await owner.getContext()).connectionId !== connectionId) throw refuse(FATE_UNPROVEN, new Error('the connection changed during the address read'));
    signal.throwIfAborted();
    proofConnection ??= connectionId;
    return result;
  }
  async function readHead(signal, headBefore) {
    const head = await nodeRead('getLastBlockNumber', {}, signal);
    if (!Number.isSafeInteger(head) || head < 0) throw refuse(FATE_UNPROVEN, new Error('the last confirmed block number cannot be read'));
    assertNotBehind(head, headBefore);
    return head;
  }
  async function readBlock(blockNumber, signal) {
    const answer = await post({ method: 'nodeCall', params: [{ message: 'getBlockByNumber', data: { blockNumber } }] }, {}, signal);
    signal.throwIfAborted();
    return confirmedBlock(answer, blockNumber);
  }
  // Refuses with the shared proof's build diagnostic, which carries the held hash as `mark`. No closing block can retire these bytes.
  async function refuseUnbounded(tx, signal, mark) {
    try { await verifyNeverExecuted(tx, null, signal); } catch (error) {
      if (error.code === FATE_UNPROVEN) error[mark] = tx.hash;
      throw error;
    }
    throw refuse(FATE_UNPROVEN);
  }
  // The last confirmed block. `headBefore` is the head this call read before the closing mark. Its block is read first, so that a lower
  // head is refused in later calls too. `held` is the held write to close, if any.
  async function readClosingBlock(signal, headBefore, held) {
    passBuilds.delete(signal);
    const { connectionId } = await owner.getContext(), info = await nodeRead('getNetworkInfo', {}, signal);
    if (held && referenceBlockWindow(info).rule === 'height-unchecked') await refuseUnbounded(held, signal, 'closedHash');
    const build = closingVersion(info);
    const before = headBefore === undefined ? null : await readBlock(headBefore, signal);
    const head = await readHead(signal, headBefore), block = before?.number === head ? before : await readBlock(head, signal);
    if (block === null) throw refuse(FATE_UNPROVEN, new Error(`the closing block ${head} cannot be read as confirmed`));
    if (closingVersion(await nodeRead('getNetworkInfo', {}, signal)) !== build
        || !connectionId || (await owner.getContext()).connectionId !== connectionId) throw refuse(FATE_UNPROVEN);
    await owner.checkRoute({ chainIdentity: pins.chainIdentity, signal });
    return { block, build };
  }
  // Reads the closing block of a marked reservation and saves it; the reservation refuses one that does not end the execution window.
  async function withClosingBlock(marked, tx, signal, headBefore) {
    return saveClosingBlock(marked, await readClosingBlock(signal, headBefore, tx));
  }
  async function saveClosingBlock(marked, { block, build }) {
    const recorded = await reservations.recordClosingBlock(marked, block, build);
    return { held: recorded, closing: recorded.active.signed.closed };
  }
  // Reading another compatible build starts a new window. Saving its head cannot end the reservation.
  async function replacementFor(prior, signal) {
    passBuilds.delete(signal);
    const { connectionId } = await owner.getContext(), info = await nodeRead('getNetworkInfo', {}, signal), build = closingVersion(info);
    if (prior.build === build) {
      passBuilds.set(signal, { connectionId, reply: { result: 200, response: info, require_reply: false, extra: null } });
      return null;
    }
    if (!canReclose(prior.build, build)) throw refuse(FATE_UNPROVEN);
    const closing = await readClosingBlock(signal);
    if (closing.build !== build) throw refuse(FATE_UNPROVEN);
    return closing;
  }
  async function retiredClosingBlock(tx, closableAt, signal) {
    const record = await reservations.current(signer), kept = record?.closedBlocks?.[tx.hash];
    if (kept === undefined || (kept.number < closableAt && record.active !== null)) return null;
    const replacement = await replacementFor(kept, signal);
    if (!replacement && kept.number >= closableAt) return { block: { number: kept.number, hash: kept.hash }, build: kept.build };
    const closing = replacement ?? await readClosingBlock(signal);
    await reservations.recordRetiredClosingBlock(record, { txHash: tx.hash, first: closableAt }, closing.block, closing.build);
    if (replacement) throw refuse(FATE_UNPROVEN);
    return closing;
  }
  async function closingStateFor(held, tx, { code: readbackCode, droppedHash }, signal) {
    // The last block that can execute the bytes, counted from the latest reference block they were signed or sent under. A saved closing
    // block below it counts as not saved.
    const { closed, referenceBlock = 0 } = held?.active.signed ?? {}, { reference_block: signedUnder = 0 } = tx.content;
    const closableAt = Math.max(signedUnder, referenceBlock) + EXECUTION_WINDOW_BLOCKS;
    if (held === null) return { held, closing: await retiredClosingBlock(tx, closableAt, signal) };
    if (closed?.block) {
      const replacement = await replacementFor(closed, signal);
      if (replacement) {
        await saveClosingBlock(held, replacement);
        throw refuse(FATE_UNPROVEN);
      }
    }
    if (closed !== undefined) return closed.block?.number >= closableAt ? { held, closing: closed } : withClosingBlock(held, tx, signal);
    const dropped = readbackCode === READBACK_UNVERIFIED && droppedHash === tx.hash;
    const canCheck = dropped || readbackCode === NOT_EXECUTED || (readbackCode === READBACK_UNVERIFIED && await isRecordedFailed(tx, signal));
    if (held.active.operation === 'native' || !canCheck || isBeingSent(tx.hash)) throw refuse(FATE_UNPROVEN, new Error('the signed bytes cannot be closed yet'));
    const { connectionId } = await owner.getContext(), head = await readHead(signal);
    if (dropped) {
      // Leave in-window resend and unbounded builds alone. Both lookups must still agree before stopping sends.
      if (head < closableAt) throw refuse(FATE_UNPROVEN);
      const build = closingVersion(await nodeRead('getNetworkInfo', {}, signal));
      const { call } = fateReads(tx, build);
      const status = await call('getTransactionStatus', { hash: tx.hash }, signal);
      const body = await call('getTxByHash', { hash: tx.hash }, signal);
      if (!sellerWriteDroppedThrough(status, body, head)) throw refuse(FATE_UNPROVEN);
      // Another node can still take these bytes again, so sends stop only once one connection and build gave every answer. A send
      // under a later reference block meanwhile changes the reservation, and the mark is refused.
      const observed = await readClosingBlock(signal, head);
      if (observed.build !== build || !connectionId || (await owner.getContext()).connectionId !== connectionId || isBeingSent(tx.hash)) throw refuse(FATE_UNPROVEN);
      return saveClosingBlock(await reservations.closeSigned(held), observed);
    }
    if (head < closableAt) {
      // A used number stops further sends. Only the write's own window can end the reservation.
      const number = storageWriteAccountNonce(await nodeRead('getAddressNonce', { address: signer }, signal));
      if (number !== null && number >= tx.content.nonce) await reservations.closeSigned(held);
      throw refuse(FATE_UNPROVEN, new Error(`the signed bytes can be closed once block ${closableAt} is confirmed; the chain is at ${head}`));
    }
    const info = await nodeRead('getNetworkInfo', {}, signal).catch(() => { signal.throwIfAborted(); return null; });
    const { rule } = referenceBlockWindow(info);
    const unsent = readbackCode === NOT_EXECUTED && held.active.unsentHash === tx.hash && held.active.signed.referenceBlock === undefined;
    // Preserve the dispatch fence on an unknown build. A known unbounded build has no last block even after dispatch.
    if (rule === 'unknown' && unsent) throw refuse(FATE_UNPROVEN);
    if (rule === 'height-unchecked') {
      // A confirmed failure or a dispatched hash the node cannot find stops sends without retiring the bytes.
      if (!unsent) {
        await reservations.closeSigned(held);
        return refuseUnbounded(tx, signal, 'closedHash');
      }
      try { await verifyNeverExecuted(tx, null, signal); } catch (error) {
        if (error.code === FATE_UNPROVEN && unsent) error.unsentHash = tx.hash;
        throw error;
      }
      throw refuse(FATE_UNPROVEN);
    }
    return withClosingBlock(await reservations.closeSigned(held), tx, signal, head);
  }
  async function resolveKeyCall(held, signal) {
    await observer.observe({ signal });
    const result = await reservations.resolveKeyCall(held, prior => prior ? replacementFor(prior, signal) : readClosingBlock(signal), async ({ build, block }) => {
      // Omitting signedReference selects the shared unused-number proof, including both account reads.
      const proof = await proveStorageWriteNeverExecuted({ hash: null, nonce: held.active.nonce, closingBlock: block,
        address: signer, pins, reads: fateReads(null, build), signal });
      await owner.checkRoute({ chainIdentity: pins.chainIdentity, signal });
      signal.throwIfAborted();
      return proof;
    });
    if (result.active) throw refuse(FATE_UNPROVEN, new Error(result.active.signed
      ? 'the unsent evidence is retained for a separately authorized call' : 'the evidence closing block is saved'));
  }
  return Object.freeze({ resolveKeyCall, verifyExecution, verifyNeverExecuted, addressWrite, closingStateFor });
}
