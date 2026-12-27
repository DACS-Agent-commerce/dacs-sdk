// Proves that an open sign line, left by a process that is gone, was never signed, or that nothing signed for it can ever run.
// "No signature in the wallet's history" is not enough alone: the key signs before the history's first record is saved.
// - A line without its wallet-asked line (wallet-asks.mjs) was never signed: the line itself, together with the wallet's whole,
//   checked dispatch history, is the proof.
// - For a line whose key was asked, a transaction may exist that nobody saved. No hash is known, so the proof holds for every
//   transaction at the line's number, and it comes from the chain alone (proveNeverExecuted without a hash). The history shows that no
//   signature of the line's own operation was sent; the lock, or the end of the wallet's request, shows that nothing works on it. Once
//   the chain is a whole execution window past the reference block the line names, its last block is read and saved in the ledger as the
//   line's closing block; a later check then proves the account number unused after every block of a further window and its margin was
//   read. Both checks need a node of a known build on the bound chain, and nothing else open at the number: no other entry of the
//   ledger and no signature the payment evidence's signer still keeps.
// - An account number that is used ends the line only when the transaction that used it is proven: its content rebuilt to its hash,
//   signed by this wallet and in its block. When it is exactly the approved write, the line ends as spent, which frees nothing.
// A clock, a restart, a missing row and a failed read prove nothing: the line stays open.
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { dirname } from 'node:path';
import { EXECUTION_WINDOW_BLOCKS, FATE_UNPROVEN, QUALIFIED_LEGACY_ROOM1_COMMIT, REFERENCE_BLOCK_WINDOW_RULES, SAFETY_MARGIN_BLOCKS, StorageWriteFateError, decodeDemosCommittedInclusion, includedInBlock,
  proveNeverExecuted, resolveOwnedStorageProgram, rpcEnvelope, storageWriteAbsentThrough, storageWriteAccountNonce, usedAccountNumber, writesSameLogicalAddress } from '@kynesyslabs/dacs/substrate';
import { signedContentOf } from '@kynesyslabs/dacs-client/node-wallet';
import { createDemosPublicChainReader } from '@kynesyslabs/dacs-client/substrate/demos';
import { createEffectHistoryReader, nativeWalletLaneKey } from '@kynesyslabs/dacs-client/wallet/effect-history';
import { normalizeDemosAddress } from '../dacs/demos-claims.mjs';
import { signatureDomainFromNetworkInfo } from '../dacs/signature-domain.mjs';
import { verifyTransactionSignature } from '../dacs/transaction-signature.mjs';
import { fetchBoundedJson } from '../util/http.mjs';
import { checkUnpaidHistory } from './unpaid-history.mjs';
import { commitmentKey } from './commitment-window.mjs';
import { signedContentDebitOs } from './operator-approval.mjs';
import { signLineOfThisProcess } from './wallet-asks.mjs';

const HISTORY_ROOT = 'eb/', EVIDENCE_SIGNER_ROOT = 'devnet/signer-reservation/';
// The fork by which a node names its reference block window, and the start of every such name.
const [{ build: WINDOW_FORK }] = REFERENCE_BLOCK_WINDOW_RULES, WINDOW_FORK_PREFIX = 'referenceBlockRoom';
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

// Whether the signer of the payment evidence, which keeps its transaction outside the dispatch history, keeps a signature at `nonce` of
// `address`. A reservation with none waits for the number: its bytes are saved before they are sent, and its approval is in the ledger.
function signedByEvidenceSigner(rows, { address, nonce }) {
  return rows.filter(([key]) => key.startsWith(EVIDENCE_SIGNER_ROOT)).some(([, record]) => {
    if (typeof record?.signer !== 'string') throw odd('a reservation of the payment evidence names no signer');
    if (record.signer !== address || record.active === null) return false;
    if (!Number.isSafeInteger(record.active?.nonce) || record.active.signed === undefined) throw odd('a reservation of the payment evidence does not say its account number and what it signed');
    return record.active.signed !== null && record.active.nonce === nonce;
  });
}

// What else is open at the number of the asked `line`, for the operator, or null: `rows` are the ledger's rows the line was read with, and
// without them nothing is shown. An entry whose write names no number may be at this one.
function openBeside({ line, rows, evidenceSigned, address }) {
  if (!Array.isArray(rows)) return 'the other entries of the approval ledger were not read';
  const other = rows.find((row) => {
    if (row.reservationId === line.reservationId || row.policy !== true || row.decision !== 'approved' || row.openAttempt || row.outcome !== null) return false;
    const { wallet, nonce } = row.request?.content ?? {};
    return wallet === address && (nonce === line.request.content.nonce || (row.signAuthorized === true && !Number.isSafeInteger(nonce)));
  });
  if (other !== undefined) return `entry ${other.reservationId}, the ${other.artifactKind} of ${other.jobId === null ? 'no order' : `order ${other.jobId}`}, is open at the same account number`;
  return evidenceSigned ? 'the signer of the payment evidence keeps a signature at the same account number' : null;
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
  // That the node's build has a reference block window this seller knows, as proveNeverExecuted requires it of its own reads.
  const onKnownBuild = async (connectionId) => {
    const forks = (await node('getNetworkInfo', {}))?.forks;
    if (forks === null || typeof forks !== 'object' || Array.isArray(forks)) throw unproven('the node does not report a reference block window');
    const named = Object.keys(forks).filter((name) => name.startsWith(WINDOW_FORK_PREFIX)), unknown = named.find((name) => name !== WINDOW_FORK);
    if (unknown !== undefined) throw unproven(`the node reports an unknown reference block window fork (${unknown})`);
    if (named.length > 0) {
      if (typeof forks[WINDOW_FORK]?.activated !== 'boolean') throw unproven(`the node does not report a valid ${WINDOW_FORK} fork`);
      return `${WINDOW_FORK}:${forks[WINDOW_FORK].activated}`;
    }
    const qualified = await readQualifiedBuild({ signal });
    if (qualified?.commit !== QUALIFIED_LEGACY_ROOM1_COMMIT || qualified.connectionGeneration !== connectionId) throw unproven('the qualified build evidence does not match a known reference block window on this connection');
    return qualified.commit;
  };
  // The public reader names its network by its own label; the chain is the one of `pins`.
  const transactionAt = (nonce) => createDemosPublicChainReader({ rpcUrl: `${origin}/`, network: 'testnet', pinnedIdentity: pins.chainIdentity, timeoutMs: READ_LIMITS.timeoutMs, fetchImpl })
    .findTransferAtNonce(address, nonce, { ...NUMBER_SEARCH, signal });
  // A known commitment hash in any state keeps its reservation, including a failed execution.
  const fate = { call, connection, transactionAt, failedMatches: () => false, qualifiedBuild: () => readQualifiedBuild({ signal }) };
  const program = (address) => fetchBoundedJson(`${origin}/storage-program/${encodeURIComponent(address)}`, { ...READ_LIMITS, expectedOrigin: origin, fetchImpl });
  return { node, program, accountNumber, head, connection, onBoundChain, onKnownBuild, transactionAt, fate };
}

const heldUntil = (head, end) => ({ reason: 'wallet-asked', until: end, says: `${ASKED_ONCE} It ends once the chain proves that nothing signed for it can run: this number is still unused and every block up to ${end} or later is confirmed and read. The chain is at block ${head}, so at least ${end - head} more blocks must pass. ${CHECKED_AGAIN}` });

// The block's time in milliseconds, or undefined when it names no positive whole number. A caller that needs the time refuses undefined.
const blockTime = block => {
  const stamp = block.content?.timestamp;
  if (!Number.isSafeInteger(stamp) || stamp <= 0) return undefined;
  return stamp < 100_000_000_000 ? stamp * 1000 : stamp;
};

// Reads the block `head` as the line's closing block, which the ledger saves before anything is counted from it.
async function closingBlockAt(reads, head, { parent, deadline } = {}) {
  const block = await reads.node('getBlockByNumber', { blockNumber: head });
  if (block?.number !== head || block.status !== 'confirmed' || !BLOCK_HASH.test(block.hash)) throw unproven(`block ${head} cannot be read as confirmed`);
  if (parent && Object.hasOwn(block.content ?? {}, 'previousHash') && block.content.previousHash !== parent.hash) throw unproven('the successor does not follow the closing block');
  if (deadline === undefined) return { number: head, hash: block.hash };
  const time = blockTime(block);
  if (!Array.isArray(block.content?.ordered_transactions) || !Number.isSafeInteger(time) || time < deadline) throw unproven('the deadline is not final');
  return { number: head, hash: block.hash, time };
}

// `signedBlocks` are the reference blocks of the signatures other operations saved at the line's number. The number is free only when
// those cannot run either, so the window is counted from the latest of them when that one is after the closing block.
async function endUnused({ line, signedBlocks, beside, reads, connection, pins, address, signal }) {
  if (beside !== null) return { reason: 'wallet-asked', says: `${ASKED_ONCE} Nothing is proven of it while anything else is open at its number: ${beside}. ${CHECKED_AGAIN}` };
  const { request: { content }, referenceBlock, closingBlock = null } = line, head = await reads.head();
  if (!signedBlocks.every(Number.isSafeInteger)) throw unproven('another signature saved at this number names no reference block');
  const closes = Math.max(referenceBlock + EXECUTION_WINDOW_BLOCKS, ...signedBlocks);
  if (closingBlock === null) {
    if (head < closes) return heldUntil(head, closes + PROOF_BLOCKS);
    await reads.onKnownBuild(connection);
    return { ...heldUntil(head, head + PROOF_BLOCKS), closingBlock: await closingBlockAt(reads, head) };
  }
  if (closingBlock.number < referenceBlock + EXECUTION_WINDOW_BLOCKS) throw unproven('the saved closing block is too close to the reference block');
  const end = Math.max(closingBlock.number, closes) + PROOF_BLOCKS;
  if (head < end) return heldUntil(head, end);
  await proveNeverExecuted({ hash: null, nonce: content.nonce, create: JSON.parse(content.exactCreate), closingBlock, address, pins, reads: reads.fate, signal });
  return { outcome: 'released', reason: 'never-executed', says: `the chain proves that nothing signed for it can run: the number is unused and every block from ${closingBlock.number} to ${closingBlock.number + PROOF_BLOCKS} was read. The entry is released and account number ${content.nonce} is free. Nothing is signed for it by itself; a new write is approved as usual.` };
}

// The proven content and block of the transaction that used the line's number; throws when any part of it is not shown.
async function numberUsedBy({ reads, pins, address, nonce, knownHash }) {
  const found = knownHash ? { status: 'found', hash: knownHash } : await reads.transactionAt(nonce);
  if (found?.status !== 'found' || !BLOCK_HASH.test(found.hash)) throw unproven('the wallet\'s history does not show which transaction used the number');
  const { hash } = found, status = await reads.node('getTransactionStatus', { hash }), body = await reads.node('getTxByHash', { hash });
  const content = signedContentOf(hash, body, pins);
  if (knownHash && nonce === undefined) nonce = content?.nonce;
  if (knownHash && decodeDemosCommittedInclusion(status)?.state !== 'committed') throw unproven('the result is not final');
  if (content === undefined || !usedAccountNumber({ hash, status, body, address, nonce, pins }) || content.nonce !== nonce) throw unproven('the transaction that used the number cannot be rebuilt to its hash');
  const { blockNumber } = status, domain = signatureDomainFromNetworkInfo(await reads.node('getNetworkInfo', {}));
  if (body.signature?.type !== 'ed25519' || !verifyTransactionSignature({ address, hash, signature: body.signature.data, domain, blockNumber })) throw unproven('the transaction that used the number is not shown to be signed by this wallet');
  const block = await reads.node('getBlockByNumber', { blockNumber });
  if (!includedInBlock(block, hash, blockNumber)) throw unproven('the transaction that used the number is not shown in its block');
  return { hash, content, blockNumber, blockHash: block.hash, blockTime: blockTime(block) };
}

async function endUsed({ line, reads, connection, pins, address }) {
  await reads.onKnownBuild(connection);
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
async function askedLineEnd({ line, signedBlocks, beside, chain, pins, address }) {
  if (!Number.isSafeInteger(line.referenceBlock)) return { reason: 'wallet-asked', says: `${ASKED_ONCE} Its entry does not name the block its transaction refers to, so the chain cannot prove that it is over, and it stays held.` };
  const signal = AbortSignal.timeout(PROOF_DEADLINE_MS);
  let used = false;
  try {
    const reads = chainReads(chain, { pins, address, signal }), connection = await reads.connection();
    await reads.onBoundChain();
    used = await reads.accountNumber() >= line.request.content.nonce;
    const end = await (used ? endUsed : endUnused)({ line, signedBlocks, beside, reads, connection, pins, address, signal });
    if (await reads.connection() !== connection) throw unproven('the connection changed during the proof');
    signal.throwIfAborted();
    return end;
  } catch (error) { return heldBecause(error, used); }
}

/**
 * `artifactJournal` holds the commitment intents of this session.
 * Returns `prove(line, ledgerPath, ledgerRows)` for the wallet `address` of a finalized session: `journal` and `pins` are its transport's durable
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
 * was asked and whose signature was at most given to a node to confirm, this proof applies until its artifact journal records a
 * commitment close. A closed commitment uses its retained hash under the wallet lock. For the other lines the proof returns
 * `{ outcome, reason, says, numberUsed }` when the line ends, 'released' as
 * `never-executed`, or 'spent' when the transaction that used its number is exactly the approved write. `{ reason, says, until,
 * closingBlock }` keeps it open, with the block `until` which the chain must be read and the closing block the ledger must save, if there
 * is one; `reason` is `wallet-asked` (blocks must still pass, the line names no reference block, or something else is open at its number:
 * another entry of `ledgerRows`, the rows the line was read with, or the payment evidence's signer), `chain-unproven` (a part of the
 * proof is missing) or `number-used` (the transaction that used the number is not proven).
 * It reads only, ends nothing by a clock and never rejects.
 */
export function createNeverSignedProof({ journal, artifactJournal, pins, address, stateLock, chain = null }) {
  const lane = nativeWalletLaneKey(pins, address);
  const lockCovers = (ledgerPath) => {
    try { return stateLock.held() === true && dirname(realpathSync(ledgerPath)) === dirname(stateLock.path); } catch { return false; }
  };
  return async (line, ledgerPath, ledgerRows) => {
    if (signLineOfThisProcess(line.reservationId)) return 'writer-running';
    if (!lockCovers(ledgerPath)) return 'seller-lock-not-held';
    if (line.operationId === null || line.request.content.wallet !== address) return 'operation-unnamed';
    if (line.walletAsked && chain === null) return 'wallet-asked';
    let own, signedBlocks, commitment, beside = null;
    try {
      // One read of the journal, so the operation and the numbers are judged on the same rows.
      const rows = await journal.entries(), { nonce } = line.request.content;
      if (line.walletAsked) beside = openBeside({ line, rows: ledgerRows, evidenceSigned: signedByEvidenceSigner(rows, { address, nonce }), address });
      const records = await createEffectHistoryReader({ entries: async () => rows }).readOperation({ lane, operationId: line.operationId });
      own = records.length > 0 && !(line.walletAsked && onlyConfirmed(records, line));
      if (!own && records.length && line.request.content.artifactKind === 'FinalityCommitmentRecord') {
        commitment = commitmentKey(signedContent(records.find((record) => record.state === 'signed')));
        own = Boolean((await artifactJournal.get(commitment))?.commitmentClose);
      }
      signedBlocks = signedAtNumber(rows, { lane, address, nonce });
    } catch { return 'history-unreadable'; }
    // A signature that was sent is the readback's to decide, by its own bytes. Another operation's signature at the number may still run, so
    // it holds a line that was never asked, which nothing else proves; the proof of an asked line covers every transaction at the number.
    if (own || (!line.walletAsked && signedBlocks.length > 0)) return { reason: line.walletAsked ? 'wallet-asked' : 'signature-recorded', says: own ? OWN_SAVED : OTHER_SAVED };
    const end = line.walletAsked ? await askedLineEnd({ line, signedBlocks, beside, chain, pins, address }) : null;
    if (commitment && end?.outcome) {
      try { if ((await artifactJournal.get(commitment))?.commitmentClose) return 'wallet-asked'; }
      catch { return 'history-unreadable'; }
    }
    return lockCovers(ledgerPath) ? end : 'seller-lock-not-held';
  };
}

// A known, authenticated CREATE closed to every sender. The caller has persisted
// the mark before entering here and saves the closing block before the proof.
// This proof trusts the single node configured by the operator.
export async function closedCommitmentProof({ chain, pins, address, tx, closingBlock, sent, save, unpaid }, stop) {
  const timeout = AbortSignal.timeout(PROOF_DEADLINE_MS);
  const signal = stop ? AbortSignal.any([timeout, stop]) : timeout;
  signal.throwIfAborted();
  const reads = chainReads(chain, { pins, address, signal });
  const { hash, content } = tx, { nonce, reference_block: reference } = content;
  const create = content.data[1];
  let head;
  // The head sampled after the mark may already have existed when the send ended.
  // For a possible broadcast, start the execution window at its confirmed successor.
  const distance = PROOF_BLOCKS + (sent ? 1 : 0);
  let needed = closingBlock ? closingBlock.number + distance : undefined;
  const wait = (reason) => ({ reason, head, needed });
  if (!Number.isSafeInteger(reference) || reference < 0) return wait('missing reference block');
  try {
    const connection = await reads.connection();
    const bound = async () => {
      await reads.onBoundChain();
      if (await reads.connection() !== connection) throw unproven('the connection changed during the proof');
      signal.throwIfAborted();
    };
    await bound();
    head = await reads.head();
    if (unpaid) {
      const result = await unpaidWindow({ reads, pins, address, connection, bound, head, closingBlock, save, unpaid, signal });
      signal.throwIfAborted();
      return result;
    }
    if (!closingBlock) {
      if (head < reference) return wait('head below reference block');
      closingBlock = await closingBlockAt(reads, head);
      await bound();
      await save(closingBlock);
    }
    if (!Number.isSafeInteger(closingBlock.number) || closingBlock.number < reference) return wait('invalid closing block');
    needed = closingBlock.number + distance;
    const number = await reads.accountNumber();
    if (number >= nonce) {
      const status = await reads.fate.call('getTransactionStatus', { hash }, signal);
      return wait(status?.result === 200 && status.response?.state === 'included'
        ? 'commitment listed, awaiting readback' : 'number used, awaiting readback');
    }
    if (number !== nonce - 1) return wait('account number behind');
    await reads.onKnownBuild(connection);
    if (head < needed) return wait('waiting for confirmed blocks');
    const restart = async () => {
      const mark = await closingBlockAt(reads, head);
      if (await reads.head() < head) return wait('chain observation changed');
      await bound();
      await save(mark, mark.number + distance);
      needed = mark.number + distance;
      return wait('waiting for confirmed blocks');
    };
    let start = closingBlock;
    if (sent) {
      const block = await reads.node('getBlockByNumber', { blockNumber: closingBlock.number });
      const entries = block?.content?.ordered_transactions;
      if (block?.number !== closingBlock.number || block.status !== 'confirmed' || !BLOCK_HASH.test(block.hash)
        || !Array.isArray(entries) || entries.includes(hash)) return wait('commitment not proven absent, awaiting readback');
      if (block.hash !== closingBlock.hash) return await restart();
      start = await closingBlockAt(reads, closingBlock.number + 1, { parent: closingBlock });
    }
    let proof;
    try {
      proof = await proveNeverExecuted({ hash, nonce, create, closingBlock: start, address, pins, signal, reads: reads.fate });
    } catch (error) {
      // For an unsent CREATE the proof itself reads the closing block.
      if (sent || error?.code !== FATE_UNPROVEN || (await closingBlockAt(reads, start.number)).hash === start.hash) throw error;
      return await restart();
    }
    if (proof.numberUsedBy !== null || proof.sameLogicalAddress) return wait('number used, awaiting readback');

    // A native miss alone says nothing about another CREATE of the same name.
    const readProgram = reads.program;
    try {
      await readProgram(create.storageAddress);
      return wait('commitment address occupied, awaiting readback');
    } catch (error) {
      if (error?.kind !== 'not-found' || error.status !== 404) throw error;
    }
    const lookup = await resolveOwnedStorageProgram({
      logicalAddress: create.metadata.logicalAddress, programName: create.programName, expectedOwner: address,
      knownAddresses: [], cancelSignal: signal, pageSize: 50, maxPages: 1, readProgram,
      readListPage: async (offset, limit) => {
        const rows = await reads.node('searchStoragePrograms', { query: create.programName, options: { exactMatch: true, limit, offset } });
        return Array.isArray(rows) && rows.some((row) => row?.storageAddress === create.storageAddress) ? null : rows;
      },
    });
    if (lookup.status !== 'absent' || !lookup.complete || lookup.others > 32) return wait('commitment name not proven empty, awaiting readback');
    const status = await reads.fate.call('getTransactionStatus', { hash }, signal);
    const body = await reads.fate.call('getTxByHash', { hash }, signal);
    if (!storageWriteAbsentThrough(status, body, needed)) return wait('commitment not proven absent, awaiting readback');
    if (await reads.accountNumber() !== number || await reads.head() < head) return wait('chain observation changed');
    await bound();
    return { proven: true, head, needed };
  } catch (error) {
    if (unpaid && (timeout.aborted || error?.name === 'TimeoutError' || error?.cause?.name === 'TimeoutError')) return { timedOut: true };
    if (error?.code !== FATE_UNPROVEN) return wait('chain read failed');
    const detail = error.cause?.message ?? '';
    if (/build|fork|window/.test(detail)) return wait('unknown or changed node version');
    if (/write was not executed|block lists/.test(detail)) return wait('commitment not proven absent, awaiting readback');
    return wait('chain proof incomplete');
  }
}

// A final block supplies the time. The account may advance while the window
// passes, so prove every intervening number through the last observation.
async function unpaidWindow({ reads, pins, address, connection, bound, head, closingBlock, save, unpaid, signal }) {
  const { deadline, tx, ref, commitment } = unpaid;
  const build = await reads.onKnownBuild(connection);
  const number = closingBlock?.number ?? head;
  if (!Number.isSafeInteger(number) || number < tx.blockNumber || head < number) return {};
  // A mark whose block changed or whose node has another build can never match again. A new one is taken at the head;
  // its later account number covers everything the old one did, and the whole window starts again.
  const block = closingBlock && await closingBlockAt(reads, number, { deadline: 0 });
  const stale = block && (closingBlock.hash !== block.hash || closingBlock.time !== block.time || closingBlock.build !== build);
  const mark = block && !stale ? block : await closingBlockAt(reads, head, { deadline });
  const last = await reads.accountNumber();
  if (closingBlock && last < closingBlock.account) return {};
  if (!closingBlock || stale) {
    if (await reads.accountNumber() !== last || await reads.head() < head) return {};
    await bound();
    await save({ ...mark, account: last, build });
    return {};
  }
  if (!Number.isSafeInteger(last + 1) || head < number + PROOF_BLOCKS) return {};

  // Use the same hashless proof as a sign line. Its next number must be unused.
  const call = async (message, data, cancel) => {
    const reply = await reads.fate.call(message, data, cancel);
    if (message === 'getAddressNonce' && storageWriteAccountNonce(reply?.response) !== last) throw unproven('buyer number changed');
    return reply;
  };
  await proveNeverExecuted({ hash: null, nonce: last + 1, create: {}, closingBlock, address, pins, signal, reads: { ...reads.fate, call } });
  const finalized = async () => {
    const status = decodeDemosCommittedInclusion(await reads.node('getTransactionStatus', { hash: tx.txHash }));
    return status?.state === 'committed' && status.blockNumber === tx.blockNumber;
  };
  if (!await finalized()) return {};
  const included = await reads.node('getBlockByNumber', { blockNumber: tx.blockNumber });
  if (included?.hash !== commitment.anchorReceipt.blockRef.id || !includedInBlock(included, tx.txHash, tx.blockNumber)) return {};
  const body = await reads.node('getTxByHash', { hash: tx.txHash });
  if (body?.hash !== tx.txHash || body.status !== 'confirmed' || body.blockNumber !== tx.blockNumber
    || !signedContentOf(tx.txHash, body, pins)) return {};

  // The seller retained the Agreement's CREATE hash and address; the chain names its block, never later than the commitment's.
  const agreement = await numberUsedBy({ reads, pins, address, knownHash: ref.writeTxHash });
  const first = agreement.content.nonce, { blockNumber } = agreement;
  if (!Number.isSafeInteger(first) || first < 1 || first > closingBlock.account || !Number.isSafeInteger(blockNumber) || blockNumber > tx.blockNumber
    || agreement.content.type !== 'storageProgram' || agreement.content.data?.[1]?.storageAddress !== ref.address) return {};
  const read = async nonce => {
    const found = await reads.transactionAt(nonce);
    if (found?.status !== 'found' || !BLOCK_HASH.test(found.hash)) return null;
    return numberUsedBy({ reads, pins, address, nonce, knownHash: found.hash });
  };
  const confirm = async () => {
    if (await reads.onKnownBuild(connection) !== build) return false;
    await bound();
    return true;
  };
  // The payment check compares block times, not block numbers. The time is from the same read that showed the transaction in its block.
  const inTime = used => {
    if (!Number.isSafeInteger(used.blockTime)) throw unproven('the block names no time');
    return used.blockTime >= commitment.committedAt;
  };
  return checkUnpaidHistory({ unpaid: { ...unpaid, ref: { blockNumber, blockTime: agreement.blockTime } }, inTime, closingBlock, head, first, last, read, normalize: normalizeDemosAddress,
    confirm, blockAt: number => closingBlockAt(reads, number), save, finalized, reads });
}
