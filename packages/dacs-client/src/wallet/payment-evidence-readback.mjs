// Reads the chain back for one signed payment-evidence CREATE of the seller: that the chain executed exactly its bytes, or that it never
// can. Every read goes through the adapter's bounded requests to the pinned node. Nothing here signs or sends, and only the closing of a
// write is stored, in its reservation.
import { canonicalize, decodeDemosCommittedInclusion, decodeDemosUnknownTransactionStatus, demosTransactionContentMatches, withSignedReferenceBlock } from '@kynesyslabs/dacs';
import { OperationError } from '../client-errors.mjs';
import { createDemosChainReader } from '../dacs/chain.mjs';
import { creationProvenanceMatches } from '../dacs/demos-sr2-adapter.mjs';
import { BARE_HASH_DOMAIN, hasSignatureDomainActivationHeight, transactionSignatureMessage, verifyTransactionSignature } from '../dacs/transaction-signature-domain.mjs';
import { deriveStorageAddress } from '../dacs/wallet-transactions.mjs';
import { rpcEnvelope, storageWriteAccountNonce, storageWriteIdentityMatches } from '../devnet-demo/storage-write-recovery.mjs';
import { AUTHORITY_READ_DEADLINE_MS } from '../public-admission.mjs';
import { activeRig, committedRigInclusion, validInclusionHeight } from '../util/network-selection.mjs';
import { hasKeys } from './payload-helpers.mjs';
import { EXECUTION_WINDOW_BLOCKS, FATE_UNPROVEN, includedInBlock, proveNeverExecuted } from './storage-write-fate.mjs';
import { provenUsedNumberContent } from './used-number-proof.mjs';

/** The chain answers that it has not seen the hash. */
export const NOT_EXECUTED = 'transaction_not_executed';
/** The chain's answer does not show the execution of exactly these bytes. */
export const READBACK_UNVERIFIED = 'readback_unverified';
export const SHA256_HEX = /^[0-9a-f]{64}$/;
const RETAINED_INVALID = 'retained_transaction_invalid';
const MAX_BLOCK_TRANSACTIONS = 10_000;
// How much of the account's history is searched for the transaction that used a number.
const NUMBER_SEARCH = { limit: 20, pages: 25 };

export const refuse = (code, cause) => new OperationError(code, code, undefined, cause === undefined ? undefined : { cause });
export const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
export const sameJson = (left, right) => JSON.stringify(left) === JSON.stringify(right);
// Under a selected profile an inclusion counts only when the profile accepts its height and its result as committed.
const isCommitted = (status, blockNumber) => !activeRig() || committedRigInclusion(status, blockNumber);

/**
 * Creates the readback for the writes of `signer` on the chain of `pins`. `post(body, headers, signal)`, `fetchPinned(url, options,
 * signal)` and `nodeRead(message, data, signal)` are the adapter's bounded requests, `observer` checks the chain identity and
 * `owner` names the current connection. `signatureDomainLatch` is the adapter's, so a node answer that goes back from an active signature
 * form is refused. Returns:
 * - `verifyExecution(tx, signal, savedDomain)`: resolves when the chain executed exactly the kept signed CREATE `tx`, in whatever block
 *   lists it; rejects NOT_EXECUTED for a hash the chain has not seen, READBACK_UNVERIFIED or another cause otherwise. `savedDomain` is the
 *   signature form saved with the bytes, which the caller verified; without it the form is found from their own signature;
 * - `verifyNeverExecuted(tx, closingBlock, signal)`: `proveNeverExecuted` for `tx`, counted from the saved closing block `{number, hash}`;
 * - `closingStateFor(held, tx, readbackCode, signal)`: `{held, closingBlock}` for the reservation `held` of `tx`, or null for an ended one.
 *   Once the write had its fair chance and `isBeingSent(txHash)` is false, it marks the bytes closed in `reservations`, then reads the
 *   last confirmed block and saves it with the mark. A head below a block already shown as confirmed is refused, and nothing is saved for it.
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
  // The node must serve the program this CREATE made: its address, its exact data and metadata, its program name, the signer as owner,
  // and creation provenance that names this CREATE (both members, or neither).
  async function verifyStorageProgram(tx, signal) {
    const operation = tx.content.data[1];
    if (tx.content.to !== deriveStorageAddress(signer, operation.programName, tx.content.nonce, '')) throw refuse(READBACK_UNVERIFIED);
    const program = await fetchPinned(`${pins.endpoint.replace(/\/$/, '')}/storage-program/${tx.content.to}`, {}, signal);
    signal.throwIfAborted();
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
  async function verifyExecution(tx, signal, savedDomain = null) {
    await observer.observe({ signal });
    const statusAnswer = await post({ method: 'nodeCall', params: [{ message: 'getTransactionStatus', data: { hash: tx.hash } }] }, {}, signal);
    signal.throwIfAborted();
    if (decodeDemosUnknownTransactionStatus(statusAnswer) !== null) throw refuse(NOT_EXECUTED);
    if (!rpcEnvelope(statusAnswer, 200, extra => extra === null || extra === '')) throw refuse('node_reply_invalid');
    const status = decodeDemosCommittedInclusion(statusAnswer.response);
    if (status === null) throw refuse(READBACK_UNVERIFIED);
    if (status.state === 'pending') throw refuse('transaction_result_pending');
    if (!isCommitted(statusAnswer.response, status.blockNumber)) throw refuse(READBACK_UNVERIFIED);
    const domain = savedDomain ?? await verifyKeptForm(tx, signal);
    const executed = await nodeRead('getTxByHash', { hash: tx.hash }, signal);
    if (!await executedMatches(executed, tx, status.blockNumber, domain)) throw refuse(READBACK_UNVERIFIED);
    if (!blockListsHash(await nodeRead('getBlockByNumber', { blockNumber: status.blockNumber }, signal), status.blockNumber, tx.hash)) throw refuse(READBACK_UNVERIFIED);
    await verifyStorageProgram(tx, signal);
  }
  // The bounded reads of the pinned node the proof below makes, set up at the first of them.
  let chainReader = null;
  function transactionAt(nonce, signal) {
    chainReader ??= createDemosChainReader({ rpcUrl: pins.endpoint, network: pins.network, pinnedIdentity: pins.chainIdentity, timeoutMs: AUTHORITY_READ_DEADLINE_MS,
      fetchImpl: async (_url, init) => Response.json(await post(JSON.parse(init.body), {}, init.signal)) });
    return chainReader.findTransferAtNonce(signer, nonce, { ...NUMBER_SEARCH, signal });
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
  const fateReads = tx => ({
    call: async (message, data, signal) => {
      const answer = await post({ method: 'nodeCall', params: [{ message, data }] }, {}, signal);
      if (message === 'getBlockByNumber') confirmedBlock(answer, data.blockNumber);
      if (message === 'getLastBlockNumber' && Number.isSafeInteger(answer?.response)) assertNotBehind(answer.response);
      if (message === 'getTransactionStatus' && answer?.response?.state === 'included' && !isCommitted(answer.response, answer.response.blockNumber)) {
        throw refuse(FATE_UNPROVEN, new Error('the inclusion is not committed under the selected profile'));
      }
      return answer;
    },
    connection: async () => (await owner.getContext()).connectionId,
    transactionAt,
    failedMatches: record => failedMatches(record, tx),
    provenContent: (transaction, hash, blockNumber, signal) => provenUsedNumberContent({ transaction, hash, blockNumber, held: tx, address: signer, pins, rows: [],
      readNetworkInfo: async () => {
        const info = await nodeRead('getNetworkInfo', {}, signal);
        signatureDomainLatch.observe(info);
        return info;
      } }),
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
  const verifyNeverExecuted = (tx, closingBlock, signal) => proveNeverExecuted({ hash: tx.hash, nonce: tx.content.nonce, create: tx.content.data[1], closingBlock,
    address: signer, pins, reads: fateReads(tx), signal });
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
  // The last confirmed block. `headBefore` is the head this call read before the closing mark. Its block is read first, so that a lower
  // head is refused in later calls too.
  async function readClosingBlock(signal, headBefore) {
    const before = headBefore === undefined ? null : await readBlock(headBefore, signal);
    const head = await readHead(signal, headBefore), block = before?.number === head ? before : await readBlock(head, signal);
    if (block === null) throw refuse(FATE_UNPROVEN, new Error(`the closing block ${head} cannot be read as confirmed`));
    return block;
  }
  // Reads the closing block of a marked reservation and saves it; the reservation refuses one that does not end the execution window.
  async function withClosingBlock(marked, signal, headBefore) {
    const recorded = await reservations.recordClosingBlock(marked, await readClosingBlock(signal, headBefore));
    return { held: recorded, closingBlock: recorded.active.signed.closed.block };
  }
  // The closing block kept for the ended `tx`, or null without one. A kept block below `closableAt` is not used: a new one is saved in its
  // place once no other write holds the signer.
  async function retiredClosingBlock(tx, closableAt, signal) {
    const record = await reservations.current(signer), kept = record?.closedBlocks?.[tx.hash];
    if (kept === undefined || (kept.number < closableAt && record.active !== null)) return null;
    if (kept.number >= closableAt) return { number: kept.number, hash: kept.hash };
    const block = await readClosingBlock(signal);
    await reservations.recordRetiredClosingBlock(record, { txHash: tx.hash, first: closableAt }, block);
    return block;
  }
  async function closingStateFor(held, tx, readbackCode, signal) {
    // The last block that can execute the bytes, counted from the latest reference block they were signed or sent under. A saved closing
    // block below it counts as not saved.
    const { closed, referenceBlock = 0 } = held?.active.signed ?? {}, { reference_block: signedUnder = 0 } = tx.content;
    const closableAt = Math.max(signedUnder, referenceBlock) + EXECUTION_WINDOW_BLOCKS;
    if (held === null) return { held, closingBlock: await retiredClosingBlock(tx, closableAt, signal) };
    if (closed !== undefined) return closed.block?.number >= closableAt ? { held, closingBlock: closed.block } : withClosingBlock(held, signal);
    const accountNonce = storageWriteAccountNonce(await nodeRead('getAddressNonce', { address: signer }, signal));
    if (accountNonce === null) throw refuse(FATE_UNPROVEN, new Error('the account number cannot be read'));
    if (accountNonce >= tx.content.nonce) return { held, closingBlock: null };
    const notExecuted = readbackCode === NOT_EXECUTED || (readbackCode === READBACK_UNVERIFIED && await isRecordedFailed(tx, signal));
    if (held.active.operation === 'native' || !notExecuted || isBeingSent(tx.hash)) throw refuse(FATE_UNPROVEN, new Error('the signed bytes cannot be closed yet'));
    const head = await readHead(signal);
    if (head < closableAt) throw refuse(FATE_UNPROVEN, new Error(`the signed bytes can be closed once block ${closableAt} is confirmed; the chain is at ${head}`));
    return withClosingBlock(await reservations.closeSigned(held), signal, head);
  }
  return Object.freeze({ verifyExecution, verifyNeverExecuted, closingStateFor });
}
