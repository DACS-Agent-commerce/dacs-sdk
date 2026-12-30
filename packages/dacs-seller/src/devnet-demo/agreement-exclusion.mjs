import { fetchBoundedJson } from '../util/http.mjs';
import { verifyTransactionSignature } from '../dacs/transaction-signature.mjs';
import { signatureDomainFromNetworkInfo } from '../dacs/signature-domain.mjs';
import { createDemosPublicChainReader } from '@kynesyslabs/dacs-client/substrate/demos';
import { signedContentOf } from '@kynesyslabs/dacs-client/node-wallet';
import { EXECUTION_WINDOW_BLOCKS, QUALIFIED_LEGACY_ROOM1_COMMIT, REFERENCE_BLOCK_WINDOW_RULES, SAFETY_MARGIN_BLOCKS, StorageWriteFateError, decodeDemosCommittedInclusion, includedInBlock, rpcEnvelope, storageWriteAccountNonce, usedAccountNumber } from '@kynesyslabs/dacs/substrate';
import { selectedRig } from '@kynesyslabs/dacs/wire';
import { decodeDemosUnknownTransactionStatus } from '@kynesyslabs/dacs';
const [{ build: WINDOW_FORK }] = REFERENCE_BLOCK_WINDOW_RULES, WINDOW_FORK_PREFIX = 'referenceBlockRoom';
const BLOCK_HASH = /^[0-9a-f]{64}$/;
const PROOF_DEADLINE_MS = 30_000;
const READ_LIMITS = Object.freeze({ timeoutMs: 10_000, maxBytes: 4 * 1024 * 1024 });
// How much of the wallet's transaction history is searched for the one that used a number.
const NUMBER_SEARCH = Object.freeze({ limit: 20, pages: 25 });
const PROOF_BLOCKS = EXECUTION_WINDOW_BLOCKS + SAFETY_MARGIN_BLOCKS;
const unproven = (what) => new StorageWriteFateError(what);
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
  const onKnownBuild = async (connectionId, knownInfo) => {
    const forks = (knownInfo ?? await node('getNetworkInfo', {}))?.forks;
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
  return { node, call, program, accountNumber, head, connection, onBoundChain, onKnownBuild, transactionAt, fate };
}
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
  return { hash, content, blockNumber, status, blockHash: block.hash, blockTime: blockTime(block) };
}

/** A final replacement at the buyer's number or a complete search past the signed block window. */
export async function agreementExclusion(source, pins, signed) {
  const { hash, content: { from: address, nonce, reference_block: height } } = signed;
  const signal = AbortSignal.timeout(PROOF_DEADLINE_MS);
  const reads = chainReads({ source }, { pins, address, signal });
  const connection = await reads.connection();
  await reads.onBoundChain();
  const info = await reads.node('getNetworkInfo', {});
  const version = info?.nodeVersion?.version, forks = info?.forks;
  if (!forks || typeof forks !== 'object' || Array.isArray(forks)) return null;
  const room10 = forks.referenceBlockRoom10?.activated;
  if (version === '1.0.0-rc.33') {
    if (typeof room10 !== 'boolean') return null;
    await reads.onKnownBuild(connection, info);
  } else if (version !== '0.9.8' || Object.keys(forks).some(name => name.startsWith(WINDOW_FORK_PREFIX))) return null;
  let proof;
  if (await reads.accountNumber() >= nonce) {
    const other = await numberUsedBy({ reads, pins, address, nonce });
    if (other.hash === hash) return null;
    const rig = selectedRig();
    const committed = rig ? rig.committedInclusion(other.status, other.blockNumber)
      : decodeDemosCommittedInclusion(other.status)?.state === 'committed';
    if (!committed) return null;
    proof = { kind: 'number-used', hash: other.hash, blockNumber: other.blockNumber };
  } else {
    if (room10 !== true || !Number.isSafeInteger(height) || height < 0 || !Number.isSafeInteger(height + PROOF_BLOCKS)) return null;
    const end = height + PROOF_BLOCKS;
    if (await reads.head() < end) return null;
    const block = await closingBlockAt(reads, end);
    const status = decodeDemosUnknownTransactionStatus(await reads.call('getTransactionStatus', { hash }));
    if (!status || status.checkedThroughBlock === null || status.checkedThroughBlock < end) return null;
    proof = { kind: 'room-10', hash, blockNumber: end, blockHash: block.hash, checkedThroughBlock: status.checkedThroughBlock };
  }
  if (await reads.connection() !== connection) return null;
  signal.throwIfAborted();
  return proof;
}
