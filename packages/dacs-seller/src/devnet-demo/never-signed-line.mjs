import { TP1_PROFILE_REVISION } from '@kynesyslabs/dacs/wire';
// Proves that an open sign line, left by a process that is gone, was never signed, or that nothing signed for it can ever run.
// "No signature in the wallet's history" is not enough alone: the key signs before the history's first record is saved.
// - A line without its wallet-asked line (wallet-asks.mjs) was never signed: the line itself, together with the wallet's whole,
//   checked dispatch history, is the proof.
// - A saved signature that never reached dispatch needs the entire window of its exact hash, starting at its signed block.
// - For a line whose key was asked without a saved signature, a transaction may exist that nobody saved. No hash is known, so the proof holds for every
//   transaction at the line's number, and it comes from the chain alone (proveNeverExecuted without a hash). The history shows that no
//   signature of the line's own operation was sent; the lock, or the end of the wallet's request, shows that nothing works on it. Once
//   the chain is a whole execution window past the reference block the line names, its last block is read and saved in the ledger as the
//   line's closing block, together with the node build it was read on; a later check then proves the account number unused after every
//   block of a further window and its margin was read. Both checks need a node of a known build on the bound chain, the second one the
//   saved build, and nothing else open at the number: no other entry of the ledger and no signature the payment evidence's signer still
//   keeps. A saved closing block without a build proves nothing and is not replaced.
// - An account number that is used ends the line only when the transaction that used it is proven to be exactly the approved write: its
//   content rebuilt to its hash, signed by this wallet and in its block. The line then ends as spent, which frees nothing. Another
//   transaction at the number ends nothing by itself. Where the history holds the one transaction signed for the line, its own hash ends
//   it: every block of its window shows that it never ran. Otherwise the hash is unknown and the line stays open. The ledger keeps every
//   value of the approved write, but not the member order of the signed content, which the hash depends on and nothing kept can confirm.
// A clock, a restart, a missing row and a failed read prove nothing: the line stays open.
import { canReplaceClosingBuild, needsReplacement, OTHER_BUILD, savedOn, withoutBuild } from './closing-build.mjs';
import { activeRig } from '@kynesyslabs/dacs/rig';
import { realpathSync } from 'node:fs';
import { dirname } from 'node:path';
import { EXECUTION_WINDOW_BLOCKS, FATE_UNPROVEN, QUALIFIED_LEGACY_ROOM1_COMMIT, REFERENCE_BLOCK_WINDOW_RULES, SAFETY_MARGIN_BLOCKS, StorageWriteFateError, decodeDemosCommittedInclusion, decodeDemosUnknownTransactionStatus, includedInBlock, closingForks, knownNode, onStorageWriteChain,
  proveNeverExecuted, resolveOwnedStorageProgram, rpcEnvelope, sellerWriteDroppedThrough, storageWriteAbsentThrough, storageWriteAccountNonce, usedAccountNumber, windowVersion, withoutDemosFailureText, writesSameLogicalAddress } from '@kynesyslabs/dacs/substrate';
import { signedContentOf } from '@kynesyslabs/dacs-client/node-wallet';
import { createDemosPublicChainReader } from '@kynesyslabs/dacs-client/substrate/demos';
import { classifyDispatchHistory, createEffectHistoryReader, nativeWalletLaneKey } from '@kynesyslabs/dacs-client/wallet/effect-history';
import { normalizeDemosAddress } from '../dacs/demos-claims.mjs';
import { signatureDomainFromNetworkInfo } from '../dacs/signature-domain.mjs';
import { verifyTransactionSignature } from '../dacs/transaction-signature.mjs';
import { fetchBoundedJson } from '../util/http.mjs';
import { checkUnpaidHistory, mayPayOrder } from './unpaid-history.mjs';
import { checkCommitmentBlocks, longWindow } from './commitment-blocks.mjs';
import { commitmentKey } from './commitment-window.mjs';
import { signedContentDebitOs } from './operator-approval.mjs';
import { NOT_KNOWN, WALLET_MAY_BE_ASKED, judgeSigned, odd, signedContent } from './signed-judge.mjs';
import { takeWindow } from './locked-window.mjs';
import { deliveryLine } from './delivery-line.mjs';
import { signLineOfThisProcess } from './wallet-asks.mjs';

const EVIDENCE_SIGNER_ROOT = 'devnet/signer-reservation/';
// The fork by which a node names its reference block window, and the start of every such name.
const [{ build: WINDOW_FORK }] = REFERENCE_BLOCK_WINDOW_RULES, WINDOW_FORK_PREFIX = 'referenceBlockRoom';
const BLOCK_HASH = /^[0-9a-f]{64}$/;
const PROOF_DEADLINE_MS = 30_000;
const READ_LIMITS = Object.freeze({ timeoutMs: 10_000, maxBytes: 4 * 1024 * 1024 });
// How much of the wallet's transaction history is searched for the one that used a number.
const NUMBER_SEARCH = Object.freeze({ limit: 20, pages: 25 });
const PROOF_BLOCKS = EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS;
const ASKED_ONCE = 'the key was asked to sign it and the wallet has not sent it, but a signed transaction may exist. It is held and nothing is signed again for it.';
const CHECKED_AGAIN = 'The next active read of this job, startup and another write needing this number check again.';
const HASH_UNKNOWN = 'The hash of a transaction signed for it is unknown, so the chain cannot prove that this transaction never runs. Without a proven execution window on this node, only a person can close it.';
const OWN_SAVED = 'the wallet\'s history holds a signature of its operation, so the signed transaction may run. It is held and nothing is signed again for it. It ends once the chain shows this write on a node with a proven execution window. Without a proven execution window on this node, only a person can close it.';
const OTHER_SAVED = `the key was not asked to sign it, but the wallet's history holds a signature of another write at this number, which may still run. It is held and nothing is signed for it. ${CHECKED_AGAIN}`;
export const NO_UNPAID_VERSION = 'the unpaid mark has no node version';
export { OTHER_BUILD };
const unproven = (what) => new StorageWriteFateError(what);

// The states of the forks the execution window rests on, and with the node's version the build a closing block is saved with.
const forkStates = ({ forks }) => JSON.stringify([WINDOW_FORK, 'nonceEnforcement'].map(name => [forks[name]?.activated, forks[name]?.activationHeight]));
// It only names the build, as closingVersion does for a known window: the proof itself gives the reason when a fork is not known.
const buildName = (nodeVersion) => [nodeVersion.version, knownNode(nodeVersion)?.commit].filter(Boolean).join('@');
const buildOf = (info) => `${buildName(info.nodeVersion)} ${forkStates(info)}`;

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
const onlyConfirmed = (records, { request: { content }, referenceBlock }, rows) => classifyDispatchHistory(records).status === 'never-transmitted' && records.every((record) => {
  if (record.state !== 'signed') return true;
  const signed = signedContent(record, rows);
  return signed.from === content.wallet && signed.nonce === content.nonce && Number.isSafeInteger(referenceBlock) && signed.reference_block === referenceBlock;
});

// The bounded reads of one proof over the session's own connection, without its fence or its journal lock: an approval can be asked
// inside a pass that holds them. `call` answers the node's reply as it is, `node` the response of a successful one.
export function checkChainRoute(chain, signal, info) {
  if (chain.checkRoute || activeRig()) return chain.checkRoute(signal, info);
  return chain.source.currentLocal().connectionId;
}

function chainReads(chain, { pins, address, signal, unpaid, observeBlock, pending }) {
  const { source, readQualifiedBuild } = chain;
  const { origin } = new URL(pins.endpoint);
  const withSignal = (options) => ({ ...options, signal: AbortSignal.any([signal, ...(options?.signal ? [options.signal] : [])]) });
  const fetchImpl = (url, options) => source.fetchImpl(url, withSignal(options));
  const fetchBlock = (url, options) => boundedBlockFetch(source, url, withSignal(options));
  const rpc = async (message, data, fetchImpl) => {
    const read = fetchBoundedJson(`${origin}/`, { ...READ_LIMITS, method: 'POST', body: { method: 'nodeCall', params: [{ message, data }] }, expectedOrigin: origin, fetchImpl });
    if (!observeBlock || message !== 'getBlockByNumber') return read;
    pending?.add(read);
    try {
      const reply = await read;
      if (!signal.aborted && reply?.result === 200) observeBlock(data.blockNumber, reply.response);
      return reply;
    } finally { pending?.delete(read); }
  };
  const call = (message, data) => rpc(message, data, fetchImpl);
  const node = async (message, data, observeHash) => {
    const reply = await call(message, data);
    observeHash?.(reply?.response?.hash);
    if (message === 'getNetworkInfo' && await checkChainRoute(chain, signal, reply?.response) !== await connection()) throw unproven(OTHER_BUILD);
    if (!rpcEnvelope(reply, 200, (extra) => extra === null || extra === '')) throw unproven(`the node did not answer ${message}`);
    if (unpaid && message === 'getBlockByNumber') {
      const block = reply.response, hashes = block?.content?.ordered_transactions;
      const isHash = value => typeof value === 'string' && BLOCK_HASH.test(value);
      if (block?.number !== data.blockNumber || block.status !== 'confirmed' || !isHash(block.hash)
        || !Array.isArray(hashes) || !hashes.every(isHash) || new Set(hashes).size !== hashes.length
        || !Number.isSafeInteger(blockTime(block))
        || (block.content.previousHash != null && !isHash(block.content.previousHash))) throw unproven('incomplete order block');
      if (!onStorageWriteChain(block, pins) || !onStorageWriteChain(block.content, pins)) throw unproven('unexpected order chain');
    }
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
    if (await checkChainRoute(chain, signal) !== await connection()) throw unproven('the proof connection changed');
    if (await source.observeIdentity({ signal, timeoutMs: READ_LIMITS.timeoutMs }) !== pins.chainIdentity) throw unproven('the node is not shown to be on the bound chain');
  };
  const qualifiedBuild = async () => {
    try { return await readQualifiedBuild({ signal }); } catch (error) {
      if (error?.code !== 'deployment_unqualified' || error.details !== 'node_build_timeout') throw error;
      throw Object.assign(new Error(error.message, { cause: error }), { kind: 'timeout' });
    }
  };
  // That the node's build has a reference block window this seller knows, as proveNeverExecuted requires it of its own reads.
  // Answers the version and fork states, or the commit of the build without an execution window.
  const onKnownBuild = async (connectionId) => {
    const info = await node('getNetworkInfo', {}), forks = info?.forks;
    const heights = knownNode(info?.nodeVersion)?.heights;
    if (forks === null || typeof forks !== 'object' || Array.isArray(forks)) throw unproven('the node does not report a reference block window');
    const named = Object.keys(forks).filter((name) => name.startsWith(WINDOW_FORK_PREFIX)), unknown = named.find((name) => name !== WINDOW_FORK);
    if (unknown !== undefined) throw unproven(`the node reports an unknown reference block window fork (${unknown})`);
    if (named.length > 0) {
      if (typeof forks[WINDOW_FORK]?.activated !== 'boolean') throw unproven(`the node does not report a valid ${WINDOW_FORK} fork`);
      if (!heights?.[forks[WINDOW_FORK].activated ? 'active' : 'inactive']) throw unproven('the node version and reference block window do not match a known build');
      return buildOf(info);
    }
    if (!heights?.unlisted) throw unproven('the node version and reference block window do not match a known build');
    const qualified = await qualifiedBuild();
    if (qualified?.commit !== QUALIFIED_LEGACY_ROOM1_COMMIT || qualified.connectionGeneration !== connectionId) throw unproven('the qualified build evidence does not match a known reference block window on this connection');
    return qualified.commit;
  };
  // The public reader names its network by its own label; the chain is the one of `pins`.
  const transactionAt = (nonce, observeHash, failed = false) => createDemosPublicChainReader({ rpcUrl: `${origin}/`, network: 'testnet', pinnedIdentity: pins.chainIdentity, timeoutMs: READ_LIMITS.timeoutMs, fetchImpl })
    .findTransferAtNonce(address, nonce, { ...NUMBER_SEARCH, signal, observeHash, failed });
  // A known commitment hash in any state keeps its reservation, including a failed execution.
  const fate = { call, connection, transactionAt, failedMatches: () => false, qualifiedBuild,
    endpoint: pins.endpoint, checkRoute: info => checkChainRoute(chain, signal, info) };
  // The proof's reads for a saved closing block: every build the proof reads must be the saved one. It refuses a build without a window itself.
  const fateOn = (closingBlock, fresh = false) => ({ ...fate, call: async (message, data) => {
    const reply = await rpc(message, data, fresh && message === 'getBlockByNumber' ? fetchBlock : fetchImpl), info = reply?.response;
    if (message === 'getNetworkInfo' && windowVersion(info?.nodeVersion) && info.forks && !savedOn(closingBlock, buildOf(info))) throw unproven(OTHER_BUILD);
    return reply;
  } });
  const program = (address) => fetchBoundedJson(`${origin}/storage-program/${encodeURIComponent(address)}`, { ...READ_LIMITS, expectedOrigin: origin, fetchImpl });
  return { node, program, accountNumber, head, connection, onBoundChain, onKnownBuild, transactionAt, fate, fateOn };
}

const legacyHold = () => ({ reason: 'wallet-asked', says: `${ASKED_ONCE} Signed writes have no last block here. On this node only a person can close it.` });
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
  if (block?.number !== head || block.status !== 'confirmed' || typeof block.hash !== 'string' || !BLOCK_HASH.test(block.hash)) throw unproven(`block ${head} cannot be read as confirmed`);
  if (parent && block.content?.previousHash !== parent.hash) throw unproven('the successor does not follow the closing block');
  if (deadline === undefined) return { number: head, hash: block.hash };
  const time = blockTime(block);
  if (!Array.isArray(block.content?.ordered_transactions) || !Number.isSafeInteger(time) || time < deadline) throw unproven('the deadline is not final');
  return { number: head, hash: block.hash, time };
}

// The closing block at `head` with the `build` it was read on, which is read again after it: one record, saved in one write.
async function closingBlockOn(reads, connection, build, head) {
  const block = await closingBlockAt(reads, head);
  if (await reads.onKnownBuild(connection) !== build) throw unproven('the node build changed while the closing block was read');
  return { ...block, build };
}

// `signedBlocks` are the reference blocks of the signatures other operations saved at the line's number. The number is free only when
// those cannot run either, so the window is counted from the latest of them when that one is after the closing block.
async function endUnused({ line, progressJournal, locked, timeoutProgress, signed, signedBlocks, beside, reads, connection, pins, address, signal }) {
  if (beside !== null) return { reason: 'wallet-asked', says: `${ASKED_ONCE} Nothing is proven of it while anything else is open at its number: ${beside}. ${CHECKED_AGAIN}` };
  const { request: { content }, referenceBlock, closingBlock = null } = line, head = await reads.head();
  if (!signedBlocks.every(Number.isSafeInteger)) throw unproven('another signature saved at this number names no reference block');
  const closes = Math.max((signed?.confirmed ?? referenceBlock) + EXECUTION_WINDOW_BLOCKS, ...signedBlocks);
  const waiting = end => signed ? { reason: 'wallet-asked', until: end,
    says: `The signed CREATE ${signed.hash} awaits proof through block ${end}. ${CHECKED_AGAIN}` } : heldUntil(head, end);
  const unnamed = closingBlock && withoutBuild(closingBlock);
  if (unnamed) return { reason: 'wallet-asked', says: `${ASKED_ONCE} ${unnamed}` };
  if (closingBlock && closingBlock.number < referenceBlock + EXECUTION_WINDOW_BLOCKS) throw unproven('the saved closing block is too close to the reference block');
  const build = await reads.onKnownBuild(connection);
  if (build === QUALIFIED_LEGACY_ROOM1_COMMIT) return legacyHold();
  const renew = needsReplacement(closingBlock, build, head);
  const needsClose = closingBlock === null || closingBlock.number < closes || renew;
  const end = Math.max(closingBlock?.number ?? 0, closes) + PROOF_BLOCKS;
  if (needsClose || head < end) {
    if (!needsClose) return waiting(end);
    if (head < closes) return waiting(closes + PROOF_BLOCKS);
    return { ...waiting(head + PROOF_BLOCKS), closingBlock: await closingBlockOn(reads, connection, build, head) };
  }
  if (signed) {
    const fresh = locked || content.artifactKind === 'FinalityCommitmentRecord';
    await proveNeverExecuted({ sellerWrite: true, fresh, timeoutProgress, progressJournal, hash: signed.hash, signedReference: signed.content.reference_block, referenceBlock: signed.confirmed,
      nonce: content.nonce, create: signed.content.data[1], closingBlock, address, pins, reads: reads.fateOn(closingBlock, fresh), signal });
    return { outcome: 'released', reason: 'never-executed', says: `The chain proves that CREATE ${signed.hash} can never run. The entry is released.` };
  }
  await proveNeverExecuted({ hash: null, nonce: content.nonce, create: JSON.parse(content.exactCreate), closingBlock, address, pins, reads: reads.fateOn(closingBlock), signal });
  return { outcome: 'released', reason: 'never-executed', says: `the chain proves that nothing signed for it can run: the number is unused and every block from ${closingBlock.number} to ${closingBlock.number + PROOF_BLOCKS} was read. The entry is released and account number ${content.nonce} is free. Nothing is signed for it by itself; a new write is approved as usual.` };
}

// Whether a transaction that failed in block `blockNumber` surely used its number and is never applied again, by the node's own version and forks.
function failureKeepsNumber({ nodeVersion, forks }, blockNumber) {
  const { failedNumber, listedHash } = knownNode(nodeVersion) ?? {};
  const from = name => name && forks?.[name]?.activated === true && Number.isSafeInteger(forks[name].activationHeight) ? forks[name].activationHeight : Infinity;
  return blockNumber > from(failedNumber) && blockNumber >= from(listedHash);
}

// The proven content and block of the transaction that used the line's number; throws when any part of it is not shown. With `failed` that
// transaction must have failed in its block, under a rule by which it used its number all the same; every other check is the same.
async function numberUsedBy({ reads, pins, address, nonce, knownHash, observeHash, failed = false }) {
  const found = knownHash ? { status: 'found', hash: knownHash } : await reads.transactionAt(nonce, observeHash);
  if (found?.status !== 'found' || !BLOCK_HASH.test(found.hash)) throw unproven('the wallet\'s history does not show which transaction used the number');
  const { hash } = found;
  let status = await reads.node('getTransactionStatus', { hash }, observeHash), body = await reads.node('getTxByHash', { hash }, observeHash);
  if (failed) {
    if (status?.state !== 'failed' || body?.status !== 'failed') throw unproven('the transaction is not shown to have failed');
    status = { ...withoutDemosFailureText(status), state: 'included' }; body = { ...body, status: 'confirmed' };
  }
  const content = signedContentOf(hash, body, pins);
  if (knownHash && nonce === undefined) nonce = content?.nonce;
  if (knownHash && decodeDemosCommittedInclusion(status)?.state !== 'committed') throw unproven('the result is not final');
  if (content === undefined || !usedAccountNumber({ hash, status, body, address, nonce, pins }) || content.nonce !== nonce) throw unproven('the transaction that used the number cannot be rebuilt to its hash');
  const { blockNumber } = status, info = await reads.node('getNetworkInfo', {}), domain = signatureDomainFromNetworkInfo(info);
  if (failed && !failureKeepsNumber(info, blockNumber)) throw unproven('the node does not say that a failed transaction uses its number');
  if (body.signature?.type !== 'ed25519' || !verifyTransactionSignature({ address, hash, signature: body.signature.data, domain, blockNumber })) throw unproven('the transaction that used the number is not shown to be signed by this wallet');
  const block = await reads.node('getBlockByNumber', { blockNumber });
  if (!includedInBlock(block, hash, blockNumber)) throw unproven('the transaction that used the number is not shown in its block');
  return { hash, content, blockNumber, blockHash: block.hash, blockTime: blockTime(block), ...(failed ? { failed } : {}) };
}

// The end of a line whose number is used by the proof for `saved`, the one transaction the history holds as signed for it: counted from the
// line's closing block, as for an unused number. `build` is the node's build now.
async function endByHash({ line, progressJournal, locked, timeoutProgress, saved: { hash, content, confirmed }, build, reads, connection, pins, address, signal }) {
  const { referenceBlock, closingBlock = null } = line, head = await reads.head(), closes = Math.max(referenceBlock, confirmed) + EXECUTION_WINDOW_BLOCKS;
  const held = (end) => ({ reason: 'number-used', until: end, says: `${ASKED_ONCE} Its account number is used, which does not prove its end. Without a proven execution window on this node, only a person can close it. A window check needs every block up to ${end} or later to be confirmed and read to rule out transaction ${hash}. The chain is at block ${head}, so at least ${end - head} more blocks must pass. ${CHECKED_AGAIN}` });
  const unnamed = closingBlock && withoutBuild(closingBlock);
  if (unnamed) return { reason: 'number-used', says: `${ASKED_ONCE} Its account number is used, which does not prove its end. ${unnamed}` };
  if (build === QUALIFIED_LEGACY_ROOM1_COMMIT) return { reason: 'number-used', says: `${ASKED_ONCE} Its account number is used, which does not prove its end. Signed writes have no last block here. On this node only a person can close it.` };
  const renew = needsReplacement(closingBlock, build, head);
  if (closingBlock && closingBlock.number < referenceBlock + EXECUTION_WINDOW_BLOCKS) throw unproven('the saved closing block is too close to the reference block');
  if (closingBlock === null || closingBlock.number < closes || renew) {
    if (head < closes) return held(closes + PROOF_BLOCKS);
    return { ...held(head + PROOF_BLOCKS), closingBlock: await closingBlockOn(reads, connection, build, head) };
  }
  if (head < closingBlock.number + PROOF_BLOCKS) return held(closingBlock.number + PROOF_BLOCKS);
  await proveNeverExecuted({ sellerWrite: true, fresh: locked, timeoutProgress, progressJournal, hash, nonce: content.nonce, signedReference: content.reference_block, referenceBlock: confirmed, closingBlock, address, pins, reads: reads.fateOn(closingBlock, locked), signal });
  return { outcome: 'released', reason: 'never-executed', numberUsed: true, says: `the chain proves that the transaction ${hash} signed for it can never run: every block from ${content.reference_block} to ${closingBlock.number + PROOF_BLOCKS} was read and none shows it. The entry is released. Its account number was used by another transaction.` };
}

async function endUsed({ line, progressJournal, locked, timeoutProgress, saved, beside, reads, connection, pins, address, signal }) {
  const build = await reads.onKnownBuild(connection), { request } = line, { nonce } = request.content;
  // A failed read can leave the number unexplained, but cannot undo a sighting in this locked proof.
  let seen = false;
  const observeHash = locked && saved ? hash => {
    if (typeof hash === 'string' && hash.replace(/^0x/i, '').toLowerCase() === saved.hash) seen = true;
  } : undefined;
  const found = await numberUsedBy({ reads, pins, address, nonce, observeHash }).catch((error) => { if (saved === null) throw error; return null; });
  const own = found !== null && (saved === null || found.hash === saved.hash) && signedContentDebitOs(found.content, request) !== null;
  if (!own && seen) throw unproven('the lookup of the used number named the signed transaction');
  if (!own && saved !== null && beside !== null) throw unproven(beside);
  if (!own && saved !== null) return endByHash({ line, progressJournal, locked, timeoutProgress, saved, build, reads, connection, pins, address, signal });
  const { hash, content, blockNumber } = found;
  if (!own && writesSameLogicalAddress(content, JSON.parse(request.content.exactCreate))) throw unproven(`transaction ${hash} used the number for the same record, and it is not exactly the approved write`);
  if (await reads.accountNumber() < nonce) throw unproven('the account number changed during the proof');
  const used = `Transaction ${hash} in block ${blockNumber} used account number ${nonce}`;
  return own ? { outcome: 'spent', reason: 'spent', numberUsed: true, says: `${used}, and it is exactly this approved write. The entry is counted as spent and holds nothing any more.` }
    : { reason: 'number-used', says: `${ASKED_ONCE} ${used}, and it is another write of this wallet. ${HASH_UNKNOWN} ${CHECKED_AGAIN}` };
}

// A transport can ignore cancellation. Stop waiting for the block so the proof can unwind and the next check can retry.
async function boundedBlockFetch(source, url, options) {
  const { signal } = options;
  signal.throwIfAborted();
  let stop;
  const aborted = new Promise((_, reject) => {
    stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
  });
  try { return await Promise.race([source.fetchImpl(url, options), aborted]); }
  finally { signal.removeEventListener('abort', stop); }
}

// The reason a line stays open while it waits for fresh evidence.
const slowProof = 'the fresh chain checks must finish in one call. While those checks keep timing out, the entry stays held on every check';
const timedOut = (error) => error?.name === 'TimeoutError' || error?.kind === 'timeout' || error?.cause?.name === 'TimeoutError';
function heldBecause(error, used, saved, signal) {
  if (!used && error?.code === FATE_UNPROVEN && error.cause?.cause?.unboundedBuild === QUALIFIED_LEGACY_ROOM1_COMMIT) return legacyHold();
  const missing = error?.code === FATE_UNPROVEN && typeof error.cause?.message === 'string' ? error.cause.message
    : signal.aborted || timedOut(error) ? slowProof : 'a read of the chain failed';
  return used ? { reason: 'number-used', says: `${ASKED_ONCE} The chain shows this number as used, and ${saved === null ? `the transaction that used it is not proven yet: ${missing}. ${HASH_UNKNOWN}` : `the chain has not ruled out transaction ${saved.hash}. Without a proven execution window on this node, only a person can close it. Not proven yet: ${missing}.`} ${CHECKED_AGAIN}` }
    : { reason: 'chain-unproven', says: `${ASKED_ONCE} Without a proven execution window on this node, only a person can close it. Not proven yet: ${missing}. ${CHECKED_AGAIN}` };
}

// A fresh answer may contradict a cached block and fail validation before
// the scanner visits it. Even in that case keep a confirmed listing as a veto.
function listingObserver(hash, onListing) {
  return onListing && ((number, block) => {
    const entries = block?.content?.ordered_transactions;
    if (block?.number === number && block.status === 'confirmed' && BLOCK_HASH.test(block.hash)
      && Array.isArray(entries) && entries.some(id => typeof id === 'string' && id.slice(-64).toLowerCase() === hash)) {
      onListing({ number, hash: block.hash });
    }
  });
}

// The history's signed bytes need proof for their own hash. An approval without saved bytes needs the full unsigned check.
async function askedLineEnd({ line, progressJournal, locked, artifactJournal, signed, signedBlocks, beside, chain, pins, address }) {
  if (!Number.isSafeInteger(line.referenceBlock)) return { reason: 'wallet-asked', says: `${ASKED_ONCE} Its entry does not name the block its transaction refers to, so the chain cannot prove that it is over, and it stays held.` };
  const signal = AbortSignal.timeout(PROOF_DEADLINE_MS);
  let used = false, timeoutProgress, observed;
  try {
    timeoutProgress = locked ? await takeWindow(artifactJournal, 'approval', signed.hash, line.closingBlock, line.referenceBlock, signal) : undefined;
    const observeBlock = listingObserver(signed?.hash, timeoutProgress && (point => { observed ??= point; }));
    const reads = chainReads(chain, { pins, address, signal, unpaid: false, observeBlock }), connection = await reads.connection();
    await reads.onBoundChain();
    // A signed commitment uses the same hash and block window as the commitment sweep.
    const commitment = signed && line.request.content.artifactKind === 'FinalityCommitmentRecord';
    used = !commitment && await reads.accountNumber() >= line.request.content.nonce;
    const end = await (used ? endUsed : endUnused)({ line, progressJournal, locked, timeoutProgress, saved: signed ?? null, signed, signedBlocks, beside, reads, connection, pins, address, signal });
    if (await reads.connection() !== connection) throw unproven('the connection changed during the proof');
    signal.throwIfAborted();
    // The lookup of the used number reads a block too. One that lists this hash rules out a release by the same proof.
    if (observed && end.outcome === 'released') throw unproven(`block ${observed.number} lists the write`);
    if (end.outcome || end.closingBlock) await reads.onBoundChain();
    return end;
  } catch (error) {
    const held = heldBecause(error, used, signed ?? null, signal);
    if (signed) held.says = `CREATE ${signed.hash} stays held. ${held.says}`;
    return held;
  } finally {
    if (observed) await timeoutProgress.remember(observed);
  }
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
 * - `journal-busy`: a publication lock is busy, so the line stays open for another check;
 * - `history-unreadable`: the history could not be read whole, or holds a record that cannot be judged.
 * It resolves an object `{ reason, says }` instead of that reason alone where it has a text for the operator, `says`. For a line whose key
 * was asked and whose signature was at most given to a node to confirm, this proof applies until its artifact journal records a
 * commitment close. A closed commitment uses its retained hash under the wallet lock. A dispatched delivery needs its saved
 * transport end and a locked check for its signed hash, resuming only after a timeout. For the other lines the proof returns
 * `{ outcome, reason, says, numberUsed }` when the line ends, 'released' as
 * `never-executed`, or 'spent' when the transaction that used its number is exactly the approved write. A used number releases a line only
 * by the proof for the hash of the transaction the history holds as signed for it. `{ reason, says, until,
 * closingBlock }` keeps it open, with the block `until` which the chain must be read and the closing block `{ number, hash, build }` the
 * ledger must save, if there is one; `reason` is `wallet-asked` (blocks must still pass, the line names no reference block, its saved
 * closing block names no node build, or something else is open at its number: another entry of `ledgerRows`, the rows the line was read
 * with, or the payment evidence's signer), `chain-unproven` (a part of the proof is missing, or the node reports another build) or
 * `number-used` (the number is used, and neither the approved write nor that proof is shown).
 * It can cache checked blocks, ends nothing by a clock and never rejects.
 */
export function createNeverSignedProof({ journal, artifactJournal, pins, address, stateLock, chain = null }) {
  const lane = nativeWalletLaneKey(pins, address);
  const lockCovers = (ledgerPath) => {
    try { return stateLock.held() === true && dirname(realpathSync(ledgerPath)) === dirname(stateLock.path); } catch { return false; }
  };
  return (line, path, rows) => prove(line, path, rows);
  async function prove(line, ledgerPath, ledgerRows, heldKey) {
    if (signLineOfThisProcess(line.reservationId)) return 'writer-running';
    if (!lockCovers(ledgerPath)) return 'seller-lock-not-held';
    if (line.operationId === null || line.request.content.wallet !== address) return 'operation-unnamed';
    if (line.walletAsked && chain === null) return 'wallet-asked';
    let own, signed, signedBlocks, commitment, beside = null, proofLine = line;
    try {
      // One read of the journal, so the operation and the numbers are judged on the same rows.
      const rows = await journal.entries(), { nonce } = line.request.content;
      if (line.walletAsked) beside = openBeside({ line, rows: ledgerRows, evidenceSigned: signedByEvidenceSigner(rows, { address, nonce }), address });
      const records = await createEffectHistoryReader({ entries: async () => rows }).readOperation({ lane, operationId: line.operationId });
      own = records.length > 0 && !(line.walletAsked && onlyConfirmed(records, line, rows));
      const closed = line.walletAsked && records.length > 0 && (!own || classifyDispatchHistory(records).status === 'earlier-possible')
        ? deliveryLine.closed(line, records, rows, lane, pins, { neverTransmitted: !own }) : null;
      if ((!own || closed) && records.length) {
        const result = await judgeSigned(rows, { lane, address, operationId: line.operationId });
        const tx = result.transactions?.[0];
        if (!tx || signedContentDebitOs(tx.content, line.request) === null) return 'history-unreadable';
        let confirmed = tx.content.reference_block;
        for (const record of records) {
          const height = record.confirmation?.response?.data?.reference_block;
          if (record.state === 'confirm-acknowledged' && Number.isSafeInteger(height)) confirmed = Math.max(confirmed, height);
        }
        if (closed) {
          if (tx.hash !== closed.hash || closed.block.number < Math.max(confirmed, closed.reference) + EXECUTION_WINDOW_BLOCKS) return 'wallet-asked';
          confirmed = Math.max(confirmed, closed.reference);
          proofLine = { ...line, closingBlock: { ...line.closingBlock, ...closed.block, version: closed.version } };
          own = false;
        }
        signed = { ...tx, confirmed };
      }
      if (signed && line.request.content.artifactKind === 'FinalityCommitmentRecord') {
        commitment = commitmentKey(signed.content);
        own = Boolean((await artifactJournal.get(commitment))?.commitmentClose);
      }
      // The ledger's line is the second record. Without a signature at the number, the chain alone ends an asked line below.
      const judged = await judgeSigned(rows, { lane, address, nonce, neverAsked: !line.walletAsked });
      if (judged.verdict === NOT_KNOWN && judged.reason !== WALLET_MAY_BE_ASKED) return 'history-unreadable';
      signedBlocks = (judged.transactions ?? []).map(({ content }) => content.reference_block);
    } catch { return 'history-unreadable'; }
    // A dispatched delivery needs its saved transport end before the fresh proof. Another signature at the number may still run, so
    // it holds a line that was never asked, which nothing else proves; the proof of an asked line covers every transaction at the number.
    if (own || (!line.walletAsked && signedBlocks.length > 0)) return { reason: line.walletAsked ? 'wallet-asked' : 'signature-recorded', says: own ? OWN_SAVED : OTHER_SAVED, sent: own };
    // A commitment and a delivery using its transport close need their own fresh check.
    const locked = Boolean(commitment || proofLine !== line);
    if (locked && artifactJournal?.put) {
      const key = commitmentKey(signed.content);
      // Re-read the history inside both publication locks. Explicit resume
      // already owns them, while startup reconciliation only owns the queue.
      if (!heldKey) {
        try {
          return await journal.withOwnedOrAcquiredLane(lane, () => artifactJournal.withOwnedOrAcquiredLane(key,
            () => prove(line, ledgerPath, ledgerRows, key)));
        } catch (error) { return error?.code === 'journal-busy' ? 'journal-busy' : 'history-unreadable'; }
      }
      if (heldKey !== key) return 'history-unreadable';
    }
    // Keep the transport end and the ledger's matching block as evidence. Only
    // the proof under both publication locks may advance its own closing mark.
    const transport = proofLine !== line && proofLine.closingBlock;
    const key = transport && 'dacs/approval-closing/v1/' + signed.hash;
    const scope = transport && JSON.stringify([lane, line.operationId, line.reservationId, line.approvalHash, signed.confirmed, transport]);
    let saved;
    if (transport && heldKey) {
      try {
        saved = await artifactJournal.get(key);
        if (saved !== undefined) {
          const mark = saved.block;
          if (saved.scope !== scope || !Number.isSafeInteger(mark.number) || mark.number < transport.number ||
              typeof mark.hash !== 'string' || !BLOCK_HASH.test(mark.hash) || typeof mark.build !== 'string') return 'history-unreadable';
          proofLine.closingBlock = { ...mark, version: mark.build.split(' ')[0] };
        }
      } catch { return 'history-unreadable'; }
    }
    const progressJournal = signed && !locked ? artifactJournal : undefined;
    const connection = line.walletAsked && chain.source.currentLocal().connectionId;
    const end = line.walletAsked ? await askedLineEnd({ line: proofLine, locked, artifactJournal, signed, signedBlocks, beside, chain, pins, address, progressJournal }) : null;
    if (transport && end?.closingBlock && (saved || !savedOn(transport, end.closingBlock.build))) {
      if (!heldKey || !lockCovers(ledgerPath)) return 'wallet-asked';
      const { closingBlock, ...waiting } = end;
      try {
        if (await checkChainRoute(chain) !== connection || !lockCovers(ledgerPath)) return 'wallet-asked';
        await artifactJournal.compareAndPut(key, saved, { scope, block: closingBlock });
      }
      catch { return 'history-unreadable'; }
      return waiting;
    }
    if (commitment && end?.outcome) {
      try { if ((await artifactJournal.get(commitment))?.commitmentClose) return 'wallet-asked'; }
      catch { return 'history-unreadable'; }
    }
    if (line.walletAsked && (end?.outcome || end?.closingBlock)) {
      Object.defineProperty(end, 'checkRoute', { value: async () => {
        if (await checkChainRoute(chain) !== connection) throw unproven(OTHER_BUILD);
        if (!lockCovers(ledgerPath)) throw unproven('seller lock lost');
      } });
    }
    return lockCovers(ledgerPath) ? end : 'seller-lock-not-held';
  };
}

// A known, authenticated CREATE closed to every sender. The caller has persisted
// the mark before entering here and saves the closing block before the proof.
// This proof trusts the single node configured by the operator.
export async function closedCommitmentProof({ chain, pins, address, tx, referenceBlock, closingBlock, sent, save, checked, checkpoint, unpaid, timeoutJournal, turnDeadline, resetWindow, onListing, onAdvance }, stop) {
  const timeout = AbortSignal.timeout(PROOF_DEADLINE_MS);
  const signal = stop ? AbortSignal.any([timeout, stop]) : timeout;
  signal.throwIfAborted();
  const { hash, content } = tx, { nonce, reference_block: reference } = content;
  let timeoutProgress, observed;
  // Refusals and contradictions that a later deadline would hide. Any of them ends the right to save the scan.
  const doubts = [];
  const observeBlock = listingObserver(hash, onListing ?? (timeoutJournal && (point => { observed ??= point; })));
  const pending = onListing && new Set();
  const reads = chainReads(chain, { pins, address, signal, unpaid: Boolean(unpaid), observeBlock, pending });
  if (unpaid?.observeBuild) {
    const { onKnownBuild } = reads;
    reads.onKnownBuild = async connection => {
      let build;
      try { build = await onKnownBuild(connection); return build; } finally { if (!signal.aborted) unpaid.observeBuild(build); }
    };
  }
  const create = content.data[1];
  let head;
  // The head sampled after the mark may already have existed when the send ended.
  // For a possible broadcast, start the execution window at its confirmed successor.
  const distance = PROOF_BLOCKS + (sent ? 1 : 0);
  let needed = closingBlock ? closingBlock.number + distance : undefined;
  const wait = (reason) => ({ reason, head, needed });
  // A qualified legacy commit is a known build identifier. Its qualification can time out, but it has no window.
  const legacy = closingBlock?.build === QUALIFIED_LEGACY_ROOM1_COMMIT;
  if (!Number.isSafeInteger(reference) || reference < 0) return wait('missing reference block');
  try {
    timeoutProgress = timeoutJournal && !checkpoint && !unpaid && closingBlock
      ? await takeWindow(timeoutJournal, 'commitment', hash, closingBlock, reference, timeout, turnDeadline, onAdvance) : undefined;
    if (resetWindow && timeoutProgress) timeoutProgress.previous = undefined;
    const connection = await reads.connection();
    const bound = async () => {
      await reads.onBoundChain();
      if (await reads.connection() !== connection) throw unproven('the connection changed during the proof');
      signal.throwIfAborted();
    };
    await bound();
    head = await reads.head();
    const last = Math.max(reference, referenceBlock ?? 0) + EXECUTION_WINDOW_BLOCKS;
    if (!Number.isSafeInteger(last) || (referenceBlock != null && (!Number.isSafeInteger(referenceBlock) || referenceBlock < 0))) return wait('invalid reference block');
    const waiting = async (reason = 'waiting for confirmed blocks') => {
      const status = await reads.fate.call('getTransactionStatus', { hash }, signal);
      return wait(status?.result === 200 && status.response?.state === 'included'
        ? 'commitment listed, awaiting readback' : reason);
    };
    const knownBuild = () => reads.onKnownBuild(connection), build = await knownBuild();
    if (unpaid && closingBlock) {
      if (head < closingBlock.number) return wait('chain observation changed');
      const current = closingBlock.build === build
        ? await closingBlockAt(reads, closingBlock.number, { deadline: unpaid.deadline }) : null;
      if (current && await knownBuild() !== build) return wait(OTHER_BUILD);
      await bound();
      if (legacy && current) return wait(NO_UNPAID_VERSION);
      const matches = current && current.hash === closingBlock.hash && current.time === closingBlock.time;
      if (unpaid.complete) {
        if (!matches) return wait(current ? 'chain observation changed' : !closingBlock.build ? NO_UNPAID_VERSION : OTHER_BUILD);
        const { forks } = unpaid.complete.blocks ?? {};
        return { verifiedBuild: head >= unpaid.complete.head && (!forks || closingForks(await reads.node('getNetworkInfo', {}), 0, forks) !== null) };
      }
      if (!matches) {
        // Only the account floor survives. A replacement starts its own full window.
        unpaid = { ...unpaid, floor: closingBlock.account, progress: undefined };
        closingBlock = undefined;
      }
    }
    if (build === QUALIFIED_LEGACY_ROOM1_COMMIT) {
      return { head, reason: 'Build e6af8f4 has no last block for a signed write. Keep the data directory and look up this hash until a qualified build can prove the end' };
    }
    if (unpaid) {
      const result = await unpaidWindow({ reads, pins, address, connection, bound, head, closingBlock, save, unpaid, signal, build });
      signal.throwIfAborted();
      return result;
    }
    if (closingBlock && closingBlock.build !== build) {
      if (!canReplaceClosingBuild(closingBlock.build, build)) return wait('unknown or changed node version');
      if (head < last || head <= closingBlock.number) return await waiting();
      const mark = await closingBlockOn(reads, connection, build, head);
      if (await reads.head() < head) return wait('chain observation changed');
      await bound();
      needed = head + distance;
      if (!Number.isSafeInteger(needed)) return wait('invalid closing block');
      await save(mark, needed);
      return wait('waiting for confirmed blocks');
    }
    if (!closingBlock || closingBlock.number < last) {
      needed = last + distance;
      if (head < last) return await waiting();
      closingBlock = await closingBlockOn(reads, connection, build, sent ? head : last);
      await bound();
      await save(closingBlock);
    }
    if (!Number.isSafeInteger(closingBlock.number)) return wait('invalid closing block');
    needed = closingBlock.number + distance;
    if (!Number.isSafeInteger(needed) || head < needed) return await waiting();
    const number = await reads.accountNumber();
    if (number < nonce - 1) return wait('account number behind');
    const restart = async () => {
      const mark = await closingBlockOn(reads, connection, build, head);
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
        || !Array.isArray(entries)) return wait('commitment not proven absent, awaiting readback');
      if (entries.includes(hash)) {
        await timeoutProgress?.remember({ number: block.number, hash: block.hash });
        return await waiting('commitment not proven absent, awaiting readback');
      }
      if (block.hash !== closingBlock.hash) return await restart();
      start = await closingBlockAt(reads, closingBlock.number + 1, { parent: closingBlock });
    }
    const extended = longWindow(reference, closingBlock);
    const verify = async () => {
      if (await reads.head() < head || await knownBuild() !== build) throw unproven('chain observation changed');
      await bound();
    };
    try {
      if (extended) {
        if (!BLOCK_HASH.test(hash) || !await checkCommitmentBlocks({ reads, hash, reference, referenceBlock, closingBlock, start, needed,
          checked, checkpoint, build, pins, verify, signal })) return wait('reading confirmed blocks');
        if (timeoutProgress?.previous || timeoutProgress?.witness) return wait('prior window changed or listed this commitment');
      }
      await proveNeverExecuted({ sellerWrite: true, fresh: checkpoint === undefined, timeoutProgress, hash, nonce, signedReference: reference, referenceBlock, closingBlock: start,
        address, pins, signal, reads: reads.fateOn(closingBlock, checkpoint === undefined) });
    } catch (error) {
      if (sent || error?.code !== FATE_UNPROVEN || (await closingBlockAt(reads, start.number)).hash === start.hash) throw error;
      return await restart();
    }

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
      knownAddresses: [], cancelSignal: signal, pageSize: 50, maxPages: 1,
      readProgram: async (at) => {
        const program = await readProgram(at).catch((error) => { doubts.push(error); throw error; });
        if (program?.success !== true || program.storageAddress !== at || program.owner === address) doubts.push(program);
        return program;
      },
      readListPage: async (offset, limit) => {
        const rows = await reads.node('searchStoragePrograms', { query: create.programName, options: { exactMatch: true, limit, offset } });
        return Array.isArray(rows) && rows.some((row) => row?.storageAddress === create.storageAddress) ? null : rows;
      },
    });
    if (lookup.status !== 'absent' || !lookup.complete || lookup.others > 32) return wait('commitment name not proven empty, awaiting readback');
    const status = await reads.fate.call('getTransactionStatus', { hash }, signal);
    if (status?.result !== 404 || !(decodeDemosUnknownTransactionStatus(status)?.checkedThroughBlock >= head)) doubts.push(status);
    const body = await reads.fate.call('getTxByHash', { hash }, signal);
    // The body search must cover the opening head even when the node still reports a drop.
    const absent = status?.result === 404 && body?.result === 404 && storageWriteAbsentThrough(status, body, head);
    if (!absent && !sellerWriteDroppedThrough(status, body, head)) return wait('commitment not proven absent, awaiting readback');
    if (await reads.accountNumber() !== number) return wait('chain observation changed');
    if (extended) await verify();
    else {
      if (await reads.head() < head || await knownBuild() !== build) return wait('chain observation changed');
      await bound();
    }
    // Any block read of this proof can list the hash, also the close or its successor before the scan. A later omission does not undo it.
    if (observed) return wait('commitment listed, awaiting readback');
    return { proven: true, head, needed };
  } catch (error) {
    // The reads after a finished scan can run out of time too. Its stretch is then saved by the scan's own rules, and proves nothing.
    if (!observed) await timeoutProgress?.interrupted([error, ...doubts]);
    if (timeout.aborted || timedOut(error)) {
      return unpaid ? { timedOut: true } : { ...wait(slowProof), ...(timeout.aborted && { timedOut: true }) };
    }
    if (error?.code !== FATE_UNPROVEN) return wait('chain read failed');
    // The qualified old build is known: no later block ends this write there, and the operator is told what to keep and look up.
    if (error.cause?.cause?.unboundedBuild === QUALIFIED_LEGACY_ROOM1_COMMIT) {
      return wait(`the node build ${QUALIFIED_LEGACY_ROOM1_COMMIT} has no last block for a signed write. Keep the data directory and look up hash ${hash}`);
    }
    const detail = error.cause?.message ?? '';
    if (unpaid && detail === OTHER_BUILD) return wait(OTHER_BUILD);
    if (/build|fork|window/.test(detail)) return wait('unknown or changed node version');
    if (/was not executed|block [0-9]+ lists/.test(detail)) return wait('commitment not proven absent, awaiting readback');
    return wait('chain proof incomplete');
  } finally {
    // Either preflight scanner can stop on the first failure. The turn still bounds this wait.
    if (pending) await Promise.allSettled(pending);
    if (observed) await timeoutProgress?.remember(observed);
  }
}

async function unpaidNumber(reads, nonce, directed) {
  const found = directed ? await reads.transactionAt(nonce, undefined, true) : await reads.transactionAt(nonce);
  return found?.status === 'found' || (directed && found?.status === 'failed') ? found : null;
}

// A final block supplies the time. The account may advance while the window
// passes, so prove every intervening number through the last observation.
async function unpaidWindow({ reads, pins, address, connection, bound, head, closingBlock, save, unpaid, signal, build }) {
  const { deadline, tx, ref, commitment } = unpaid;
  const number = closingBlock?.number ?? head;
  if (!Number.isSafeInteger(number) || number < tx.blockNumber || head < number) return {};
  const mark = closingBlock ?? await closingBlockAt(reads, head, { deadline });
  const last = await reads.accountNumber();
  if (last < (closingBlock?.account ?? unpaid.floor ?? 0)) return {};
  if (!closingBlock) {
    if (await reads.accountNumber() !== last || await reads.head() < head) return {};
    if (await reads.onKnownBuild(connection) !== build) return { reason: OTHER_BUILD };
    await bound();
    await save({ ...mark, account: last, build });
    return {};
  }
  if (!Number.isSafeInteger(last + 1) || head < number + PROOF_BLOCKS) return {};

  // Use the same hashless proof as a sign line. Its next number must be unused.
  const fate = reads.fateOn(closingBlock);
  const call = async (message, data, cancel) => {
    const reply = await fate.call(message, data, cancel);
    if (message === 'getAddressNonce' && storageWriteAccountNonce(reply?.response) !== last) throw unproven('buyer number changed');
    return reply;
  };
  await proveNeverExecuted({ hash: null, nonce: last + 1, create: {}, closingBlock, address, pins, signal, reads: { ...fate, call } });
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
    const found = await unpaidNumber(reads, nonce, TP1_PROFILE_REVISION !== 'TP-1');
    if (!found || !BLOCK_HASH.test(found.hash)) return null;
    const failed = found.status === 'failed', used = numberUsedBy({ reads, pins, address, nonce, knownHash: found.hash, failed });
    // A failed transaction that is not proven to have used the number leaves it unexplained, as before.
    return failed ? used.catch(error => { if (error?.code === FATE_UNPROVEN) return null; throw error; }) : used;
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
  // An unused number says nothing about the payment itself. Every block from the Agreement to the mark is read for one, over several turns
  // if it must, and the checkpoint keeps the two fork facts it was read under.
  const facts = async saved => closingForks(await reads.node('getNetworkInfo', {}), 0, saved), forks = await facts(unpaid.blocks?.forks);
  if (!forks || !await checkCommitmentBlocks({ reads, hash: JSON.stringify(['unpaid', unpaid.scope, forks]), reference: blockNumber,
    closingBlock, start: closingBlock, needed: closingBlock.number, checked: unpaid.blocks, build, pins, signal,
    checkpoint: mark => unpaid.saveBlocks({ ...mark, forks }),
    verify: async () => { if (!await confirm() || !await facts(forks)) throw unproven('chain observation changed'); },
    inspect: async (hash, at) => {
      if (await mayPayOrder(unpaid, hash, at, await reads.node('getTxByHash', { hash }))) throw unproven(`block ${at} can hold this payment`);
    } })) return {};
  return checkUnpaidHistory({ unpaid: { ...unpaid, ref: { blockNumber, blockTime: agreement.blockTime } }, inTime, closingBlock, head, first, last, read, normalize: normalizeDemosAddress,
    confirm, blockAt: number => closingBlockAt(reads, number), save, finalized, reads });
}
