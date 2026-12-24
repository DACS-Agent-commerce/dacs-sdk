// Proves that an open sign line, left by a process that is gone, was never signed, or that nothing signed for it can ever run.
// "No signature in the wallet's history" is not enough alone: the key signs before the history's first record is saved.
// - A line without its wallet-asked line (wallet-asks.mjs) was never signed: the line itself, together with the wallet's whole,
//   checked dispatch history, is the proof.
// - For a line whose key was asked, a transaction may exist that nobody saved. No hash is known, so the proof holds for every
//   transaction at the line's number, and it comes from the chain alone (proveNeverExecuted without a hash). The history shows that no
//   signature of the line's own operation was sent; the lock, or the end of the wallet's request, shows that nothing works on it. Once
//   the chain is a whole execution window past the reference block the line names, its last block is read and saved in the ledger as the
//   line's closing block; a later check then proves the account number unused after every block of a further window and its margin was
//   read.
// - An account number that is used ends the line only when the transaction that used it is proven: its content rebuilt to its hash,
//   signed by this wallet and in its block. When it is exactly the approved write, the line ends as spent, which frees nothing.
// A clock, a restart, a missing row and a failed read prove nothing: the line stays open.
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { dirname } from 'node:path';
import { rebuildDemosSignedTransaction } from '@kynesyslabs/dacs';
import { EXECUTION_WINDOW_BLOCKS, FATE_UNPROVEN, SAFETY_MARGIN_BLOCKS, StorageWriteFateError, includedInBlock, proveNeverExecuted, rpcEnvelope, storageWriteAccountNonce,
  usedAccountNumber, writesSameLogicalAddress } from '@kynesyslabs/dacs/substrate';
import { createDemosPublicChainReader } from '@kynesyslabs/dacs-client/substrate/demos';
import { createEffectHistoryReader, nativeWalletLaneKey } from '@kynesyslabs/dacs-client/wallet/effect-history';
import { signatureDomainFromNetworkInfo } from '../dacs/signature-domain.mjs';
import { verifyTransactionSignature } from '../dacs/transaction-signature.mjs';
import { fetchBoundedJson } from '../util/http.mjs';
import { signedContentDebitOs } from './operator-approval.mjs';
import { signLineOfThisProcess } from './wallet-asks.mjs';

const HISTORY_ROOT = 'eb/';
const BLOCK_HASH = /^[0-9a-f]{64}$/;
const PROOF_DEADLINE_MS = 30_000;
const READ_LIMITS = Object.freeze({ timeoutMs: 10_000, maxBytes: 4 * 1024 * 1024 });
// How much of the wallet's transaction history is searched for the one that used a number.
const NUMBER_SEARCH = Object.freeze({ limit: 20, pages: 25 });
const PROOF_BLOCKS = EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS;
const ASKED_ONCE = 'the key was asked to sign it and the wallet has not sent it, but a signed transaction may exist. It is held and nothing is signed again for it.';
const CHECKED_AGAIN = 'It is checked again at the next start and when another write needs this number.';
const OWN_SAVED = 'the wallet\'s history holds a signature of its operation, so the signed transaction may run. It is held and nothing is signed again for it. It ends once the chain shows this write, which every start checks.';
const OTHER_SAVED = `the key was not asked to sign it, but the wallet's history holds a signature of another write at this number, which may still run. It is held and nothing is signed for it. ${CHECKED_AGAIN}`;
const odd = (what) => new Error(`the dispatch history cannot be judged: ${what}`);
const unproven = (what) => new StorageWriteFateError(what);

// The transaction content of a `signed` record, whose bytes must be the ones its artifact hash names.
function signedContent(record) {
  const bytes = Buffer.from(String(record.bytes), 'base64');
  if (bytes.toString('base64') !== record.bytes || createHash('sha256').update(bytes).digest('hex') !== record.artifactHash) throw odd('a signed record does not hold its own bytes');
  const { content } = JSON.parse(bytes.toString('utf8'));
  if (typeof content?.from !== 'string' || !Number.isSafeInteger(content.nonce)) throw odd('a signed record is no wallet transaction');
  return content;
}

// The reference block of every signature of `address` at `nonce` the history holds. Every record must be on `lane` and name its
// operation, and every artifact must have its signed bytes; anything else throws.
function signedAtNumber(rows, { lane, address, nonce }) {
  const unread = new Set(), read = new Set(), found = [];
  for (const [key, record] of rows) {
    if (!key.startsWith(HISTORY_ROOT)) continue;
    if (record?.lane !== lane) throw odd('a record is on another lane');
    if (typeof record.operationId !== 'string' || record.operationId === '') throw odd('a record names no operation');
    if (record.state !== 'signed') { unread.add(record.artifactHash); continue; }
    const content = signedContent(record);
    read.add(record.artifactHash);
    if (content.from === address && content.nonce === nonce) found.push(content.reference_block);
  }
  for (const artifactHash of unread) if (!read.has(artifactHash)) throw odd('an artifact has no signed record');
  return found;
}

// Whether the `records` of an asked line's own operation show exactly the transaction the line names, given to a node to confirm at most
// and never sent. The proof of the line covers that transaction, as it covers one that nobody saved.
const onlyConfirmed = (records, { request: { content }, referenceBlock }) => records.every((record) => {
  if (record.state !== 'signed') return record.state.startsWith('confirm-');
  const signed = signedContent(record);
  return signed.from === content.wallet && signed.nonce === content.nonce && Number.isSafeInteger(referenceBlock) && signed.reference_block === referenceBlock;
});

// The bounded reads of one proof over the session's own connection, without its fence or its journal lock: an approval can be asked
// inside a pass that holds them. `call` answers the node's reply as it is, `node` the response of a successful one.
function chainReads({ source, readQualifiedBuild }, { pins, address, signal }) {
  const { origin } = new URL(pins.endpoint);
  const fetchImpl = (url, options) => source.fetchImpl(url, { ...options, signal: AbortSignal.any([signal, ...(options?.signal ? [options.signal] : [])]) });
  const call = (message, data) => fetchBoundedJson(`${origin}/`, { ...READ_LIMITS, method: 'POST', body: { method: 'nodeCall', params: [{ message, data }] }, expectedOrigin: origin, fetchImpl });
  const node = async (message, data) => {
    const reply = await call(message, data);
    if (!rpcEnvelope(reply, 200, (extra) => extra === null || extra === '')) throw unproven(`the node did not answer ${message}`);
    return reply.response;
  };
  const accountNumber = async () => {
    const number = storageWriteAccountNonce(await node('getAddressNonce', { address }));
    if (number === null) throw unproven('the account number cannot be read');
    return number;
  };
  const head = async () => {
    const number = await node('getLastBlockNumber', {});
    if (!Number.isSafeInteger(number) || number < 0) throw unproven('the last confirmed block number cannot be read');
    return number;
  };
  const connection = async () => source.currentLocal().connectionId;
  const onBoundChain = async () => {
    if (await source.observeIdentity({ signal, timeoutMs: READ_LIMITS.timeoutMs }) !== pins.chainIdentity) throw unproven('the node is not shown to be on the bound chain');
  };
  // The public reader names its network by its own label; the chain is the one of `pins`.
  const transactionAt = (nonce) => createDemosPublicChainReader({ rpcUrl: `${origin}/`, network: 'testnet', pinnedIdentity: pins.chainIdentity, timeoutMs: READ_LIMITS.timeoutMs, fetchImpl })
    .findTransferAtNonce(address, nonce, { ...NUMBER_SEARCH, signal });
  // What proveNeverExecuted reads. It has no hash to look up here, so no history and no failed record is asked for.
  const fate = { call, connection, transactionAt, failedMatches: () => false, qualifiedBuild: () => readQualifiedBuild({ signal }) };
  return { node, accountNumber, head, connection, onBoundChain, transactionAt, fate };
}

const heldUntil = (head, end) => ({ reason: 'wallet-asked', until: end, says: `${ASKED_ONCE} It ends once the chain proves that nothing signed for it can run: this number is still unused and every block up to ${end} or later is confirmed and read. The chain is at block ${head}, so at least ${end - head} more blocks must pass. ${CHECKED_AGAIN}` });

// Reads the block `head` as the line's closing block, which the ledger saves before anything is counted from it.
async function closingBlockAt(reads, head) {
  const block = await reads.node('getBlockByNumber', { blockNumber: head });
  if (block?.number !== head || block.status !== 'confirmed' || !BLOCK_HASH.test(block.hash)) throw unproven(`block ${head} cannot be read as confirmed`);
  return { number: head, hash: block.hash };
}

// `signedBlocks` are the reference blocks of the signatures other operations saved at the line's number. The number is free only when
// those cannot run either, so the window is counted from the latest of them when that one is after the closing block.
async function endUnused({ line, signedBlocks, reads, pins, address, signal }) {
  const { request: { content }, referenceBlock, closingBlock = null } = line, head = await reads.head();
  if (!signedBlocks.every(Number.isSafeInteger)) throw unproven('another signature saved at this number names no reference block');
  const closes = Math.max(referenceBlock + EXECUTION_WINDOW_BLOCKS, ...signedBlocks);
  if (closingBlock === null) {
    if (head < closes) return heldUntil(head, closes + PROOF_BLOCKS);
    return { ...heldUntil(head, head + PROOF_BLOCKS), closingBlock: await closingBlockAt(reads, head) };
  }
  if (closingBlock.number < referenceBlock + EXECUTION_WINDOW_BLOCKS) throw unproven('the saved closing block is too close to the reference block');
  const end = Math.max(closingBlock.number, closes) + PROOF_BLOCKS;
  if (head < end) return heldUntil(head, end);
  await proveNeverExecuted({ hash: null, nonce: content.nonce, create: JSON.parse(content.exactCreate), closingBlock, address, pins, reads: reads.fate, signal });
  return { outcome: 'released', reason: 'never-executed', says: `the chain proves that nothing signed for it can run: the number is unused and every block from ${closingBlock.number} to ${closingBlock.number + PROOF_BLOCKS} was read. The entry is released and account number ${content.nonce} is free. Nothing is signed for it by itself; a new write is approved as usual.` };
}

// The proven content and block of the transaction that used the line's number; throws when any part of it is not shown.
async function numberUsedBy({ reads, pins, address, nonce }) {
  const found = await reads.transactionAt(nonce);
  if (found?.status !== 'found' || !BLOCK_HASH.test(found.hash)) throw unproven('the wallet\'s history does not show which transaction used the number');
  const { hash } = found, status = await reads.node('getTransactionStatus', { hash }), body = await reads.node('getTxByHash', { hash });
  const content = rebuildDemosSignedTransaction({ hash, transaction: body, network: pins.network, chainIdentity: pins.chainIdentity })?.content;
  if (content === undefined || !usedAccountNumber({ hash, status, body, address, nonce, pins }) || content.nonce !== nonce) throw unproven('the transaction that used the number cannot be rebuilt to its hash');
  const { blockNumber } = status, domain = signatureDomainFromNetworkInfo(await reads.node('getNetworkInfo', {}));
  if (body.signature?.type !== 'ed25519' || !verifyTransactionSignature({ address, hash, signature: body.signature.data, domain, blockNumber })) throw unproven('the transaction that used the number is not shown to be signed by this wallet');
  if (!includedInBlock(await reads.node('getBlockByNumber', { blockNumber }), hash, blockNumber)) throw unproven('the transaction that used the number is not shown in its block');
  return { hash, content, blockNumber };
}

async function endUsed({ line, reads, pins, address }) {
  const { request } = line, { nonce } = request.content, { hash, content, blockNumber } = await numberUsedBy({ reads, pins, address, nonce });
  const own = signedContentDebitOs(content, request) !== null;
  if (!own && writesSameLogicalAddress(content, JSON.parse(request.content.exactCreate))) throw unproven(`transaction ${hash} used the number for the same record, and it is not exactly the approved write`);
  if (await reads.accountNumber() < nonce) throw unproven('the account number changed during the proof');
  const used = `Transaction ${hash} in block ${blockNumber} used account number ${nonce}`;
  return own ? { outcome: 'spent', reason: 'spent', numberUsed: true, says: `${used}, and it is exactly this approved write. The entry is counted as spent and holds nothing any more.` }
    : { outcome: 'released', reason: 'never-executed', numberUsed: true, says: `${used}, and it is another write of this wallet, so nothing signed for this entry can run. The entry is released and holds nothing any more.` };
}

// Why a line whose number is used, or whose chain part is not shown, stays open. Only the proof's own words are shown.
function heldBecause(error, used) {
  const missing = error?.code === FATE_UNPROVEN && typeof error.cause?.message === 'string' ? error.cause.message : 'a read of the chain failed';
  return used ? { reason: 'number-used', says: `${ASKED_ONCE} The chain shows this number as used, and it ends once the transaction that used it is proven. Not proven yet: ${missing}. ${CHECKED_AGAIN}` }
    : { reason: 'chain-unproven', says: `${ASKED_ONCE} It ends once the chain proves that nothing signed for it can run. Not proven yet: ${missing}. ${CHECKED_AGAIN}` };
}

// The end of a line whose key was asked and whose signature nobody saved, or why it stays open. Never rejects.
async function askedLineEnd({ line, signedBlocks, chain, pins, address }) {
  if (!Number.isSafeInteger(line.referenceBlock)) return { reason: 'wallet-asked', says: `${ASKED_ONCE} Its entry does not name the block its transaction refers to, so the chain cannot prove that it is over, and it stays held.` };
  const signal = AbortSignal.timeout(PROOF_DEADLINE_MS);
  let used = false;
  try {
    const reads = chainReads(chain, { pins, address, signal }), connection = await reads.connection();
    await reads.onBoundChain();
    used = await reads.accountNumber() >= line.request.content.nonce;
    const end = await (used ? endUsed : endUnused)({ line, signedBlocks, reads, pins, address, signal });
    if (await reads.connection() !== connection) throw unproven('the connection changed during the proof');
    signal.throwIfAborted();
    return end;
  } catch (error) { return heldBecause(error, used); }
}

/**
 * Returns `prove(line, ledgerPath)` for the wallet `address` of a finalized session: `journal` and `pins` are its transport's durable
 * journal and chain, `stateLock` the seller state lock its data directory is run under, and `chain` the reads of its connection,
 * `{ source: { fetchImpl, currentLocal, observeIdentity }, readQualifiedBuild({ signal }) }`; without `chain` a line whose key was asked
 * stays open. `prove` resolves null when the open sign line `line` (a parsePolicyLedger row of the ledger at `ledgerPath`) was never
 * signed, else why that is not proven:
 * - `writer-running`: this process wrote the line, and its wallet has not handed it over (announceWalletAsk);
 * - `seller-lock-not-held`: this process does not hold the lock of the directory the ledger is in, so another writer may be alive;
 * - `operation-unnamed`: the line names no operation, so its wallet did not promise a wallet-asked line;
 * - `wallet-asked`: the key may have signed, or the history shows that a signature of the line's operation was sent;
 * - `signature-recorded`: the key was not asked for this line, and the history holds a signature under its operation or at its wallet
 *   number;
 * - `history-unreadable`: the history could not be read whole, or holds a record that cannot be judged.
 * It resolves an object `{ reason, says }` instead of that reason alone where it has a text for the operator, `says`. For a line whose key
 * was asked and whose own signature was at most given to a node to confirm, `{ outcome, reason, says, numberUsed }` ends the line: 'released' as
 * `never-executed`, or 'spent' when the transaction that used its number is exactly the approved write. `{ reason, says, until,
 * closingBlock }` keeps it open, with the block `until` which the chain must be read and the closing block the ledger must save, if there
 * is one; `reason` is `wallet-asked` (blocks must still pass, or the line names no reference block), `chain-unproven` (a part of the proof
 * is missing) or `number-used` (the transaction that used the number is not proven).
 * It reads only, ends nothing by a clock and never rejects.
 */
export function createNeverSignedProof({ journal, pins, address, stateLock, chain = null }) {
  const lane = nativeWalletLaneKey(pins, address);
  const lockCovers = (ledgerPath) => {
    try { return stateLock.held() === true && dirname(realpathSync(ledgerPath)) === dirname(stateLock.path); } catch { return false; }
  };
  return async (line, ledgerPath) => {
    if (signLineOfThisProcess(line.reservationId)) return 'writer-running';
    if (!lockCovers(ledgerPath)) return 'seller-lock-not-held';
    if (line.operationId === null || line.request.content.wallet !== address) return 'operation-unnamed';
    if (line.walletAsked && chain === null) return 'wallet-asked';
    let own, signedBlocks;
    try {
      // One read of the journal, so the operation and the numbers are judged on the same rows.
      const rows = await journal.entries();
      const records = await createEffectHistoryReader({ entries: async () => rows }).readOperation({ lane, operationId: line.operationId });
      own = records.length > 0 && !(line.walletAsked && onlyConfirmed(records, line));
      signedBlocks = signedAtNumber(rows, { lane, address, nonce: line.request.content.nonce });
    } catch { return 'history-unreadable'; }
    // A signature that was sent is the readback's to decide, by its own bytes. Another operation's signature at the number may still run, so
    // it holds a line that was never asked, which nothing else proves; the proof of an asked line covers every transaction at the number.
    if (own || (!line.walletAsked && signedBlocks.length > 0)) return { reason: line.walletAsked ? 'wallet-asked' : 'signature-recorded', says: own ? OWN_SAVED : OTHER_SAVED };
    const end = line.walletAsked ? await askedLineEnd({ line, signedBlocks, chain, pins, address }) : null;
    return lockCovers(ledgerPath) ? end : 'seller-lock-not-held';
  };
}
