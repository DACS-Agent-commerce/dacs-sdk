// Deterministic synthetic chain helper for kit-client tests only.
// Follows the wire shape and sparse Merkle construction of
// test/substrate/fixtures/evidence-state/builder.ts and src/substrate/evidence/*.ts.
// Never imported by product code and never shipped.
import { isDeepStrictEqual } from 'node:util';
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs/canonical';
import { PHASE1_POLICY } from '../../dist/ingress/v1/profile/policy.js';
import { STATE_COMMIT_OFFSET_BLOCKS, nodeCanonicalJson, nodeJcs } from '@kynesyslabs/dacs/evidence';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { nodeInclusionAnswer, nodeSearchRow, nodeStorageAnswer, nodeTransactionAnswer, testBlockHash } from '../helpers/node-transaction-answer.mjs';

export const PROVEN_NETWORK_GENESIS_HASH = TP1_APPROVED_IDENTITY_RECORD.chainIdentity;
export const PROVEN_NETWORK_SIGNING = Object.freeze({ shardSize: 4, commitLock: true, widePoolFrom: null });
// Start just after cli-start-world's signed enrollment (checked in the network test).
export const PROVEN_NETWORK_START_HEIGHT = 120346;
// Ten minutes before the kit-client fixture clock T0 (1793102400000 ms), so state blocks
// stay inside MAX_WRITE_PROOF_AGE_MS without exceeding T0 even at zero future skew.
export const PROVEN_NETWORK_BASE_TIMESTAMP_SEC = 1793102400 - 600;
// Deliberately drops on alternating heights so tests prove block times are not assumed to rise.
export const PROVEN_TIMESTAMP_DELTAS = Object.freeze([12, -5, 10, -4, 8, -3]);

const ACTIVE_VALIDATOR_STATUS = '2';
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const EMPTY_SUBTREE = Buffer.alloc(32);
const VALUE_TAG = Buffer.of(0x00);
const INNER_TAG = Buffer.of(0x01);
const LEAF_TAG = Buffer.of(0x02);
const NULL_HASH = sha256Hex('null');
const EMPTY_GCR_APPLIED_HASH = '4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945';

const ok = response => ({ result: 200, response, require_reply: false, extra: null });
const err = (response, result = 400) => ({ result, response, require_reply: false, extra: null });

function sha256Buf(...parts) {
  return createHash('sha256').update(Buffer.concat(parts)).digest();
}

function bitAt(key, depth) {
  return (key[depth >> 3] >> (7 - (depth & 7))) & 1;
}

function leafHash(key, valueHash) {
  return sha256Buf(LEAF_TAG, key, valueHash);
}

function recordValueHash(record) {
  return sha256Buf(VALUE_TAG, Buffer.from(nodeCanonicalJson(record), 'utf8'));
}

function buildSmtSubtree(leaves, depth) {
  if (leaves.length === 0) return EMPTY_SUBTREE;
  if (leaves.length === 1) return leafHash(leaves[0].key, leaves[0].valueHash);
  const left = leaves.filter(leaf => bitAt(leaf.key, depth) === 0);
  const right = leaves.filter(leaf => bitAt(leaf.key, depth) === 1);
  return sha256Buf(INNER_TAG, buildSmtSubtree(left, depth + 1), buildSmtSubtree(right, depth + 1));
}

function proofPath(leaves, targetKey) {
  const siblings = [];
  let current = leaves;
  let depth = 0;
  while (current.length > 1) {
    const goRight = bitAt(targetKey, depth) === 1;
    const same = current.filter(leaf => (bitAt(leaf.key, depth) === 1) === goRight);
    const other = current.filter(leaf => (bitAt(leaf.key, depth) === 1) !== goRight);
    siblings.push(buildSmtSubtree(other, depth + 1).toString('hex'));
    current = same;
    depth += 1;
  }
  if (current.length === 0) return { siblings, terminal: { kind: 'empty' } };
  const sole = current[0];
  return {
    siblings,
    terminal: { kind: 'leaf', key: sole.key.toString('hex'), valueHash: sole.valueHash.toString('hex') },
  };
}

function snapshotTree(recordsByAddress) {
  const entries = [...recordsByAddress.values()];
  const leaves = entries.map(record => ({
    key: sha256Buf(Buffer.from(record.storageAddress, 'utf8')),
    valueHash: recordValueHash(record),
    record,
  }));
  const root = buildSmtSubtree(leaves, 0).toString('hex');
  return {
    root,
    entryFor(storageAddress) {
      const targetKey = sha256Buf(Buffer.from(storageAddress, 'utf8'));
      const { siblings, terminal } = proofPath(leaves, targetKey);
      const record = recordsByAddress.get(storageAddress) ?? null;
      return { storageAddress, record: record ? structuredClone(record) : null, siblings, terminal };
    },
  };
}

function makeTestValidator(index) {
  const seed = createHash('sha256').update(`TEST-proven-chain-validator:${index}`).digest();
  const privateKey = createPrivateKey({ key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]), format: 'der', type: 'pkcs8' });
  const rawPub = Buffer.from(createPublicKey(privateKey).export({ format: 'jwk' }).x, 'base64url');
  return Object.freeze({
    identity: `0x${rawPub.toString('hex')}`,
    stake: '1000',
    status: ACTIVE_VALIDATOR_STATUS,
    validAt: 0,
    privateKey,
  });
}

function validatorRowOf(validator) {
  return {
    identity: validator.identity,
    stake: validator.stake,
    status: validator.status,
    validAt: validator.validAt,
  };
}

function precommitMessage(number, round, hash, commitLock) {
  return commitLock ? `demos-precommit:${number}:${round}:${hash}` : hash;
}

function signBlockMessage(validator, message) {
  return sign(null, Buffer.from(message, 'utf8'), validator.privateKey).toString('hex');
}

function storageRecordFor(tx, previous) {
  const op = tx.content.data[1];
  const dataBytes = Buffer.from(nodeCanonicalJson(op.data), 'utf8');
  const metadataHash = op.metadata === undefined ? NULL_HASH : sha256Hex(nodeCanonicalJson(op.metadata));
  return {
    storageAddress: tx.content.to,
    owner: tx.content.from,
    programName: op.programName,
    encoding: op.encoding ?? 'json',
    dataHash: sha256Hex(dataBytes),
    sizeBytes: dataBytes.byteLength,
    aclHash: NULL_HASH,
    metadataHash,
    createdByTx: previous?.createdByTx ?? tx.hash,
    lastModifiedByTx: tx.hash,
    isDeleted: false,
  };
}

export function createProvenChain({
  genesisHash = PROVEN_NETWORK_GENESIS_HASH,
  signing = PROVEN_NETWORK_SIGNING,
  startHeight = PROVEN_NETWORK_START_HEIGHT,
  startParentHash = startHeight === PROVEN_NETWORK_START_HEIGHT ? testBlockHash(startHeight - 1) : genesisHash,
  baseTimestampSec = PROVEN_NETWORK_BASE_TIMESTAMP_SEC,
  validatorCount = signing.shardSize,
  timestampDeltas = PROVEN_TIMESTAMP_DELTAS,
  blockClock,
  commitResults = false, // Keep the original rootless history available.
  signCheckpoint = false,
  beforeHeight = Infinity,
} = {}) {
  const validators = Array.from({ length: validatorCount }, (_, i) => makeTestValidator(i));
  const validatorRows = validators.map(validatorRowOf);
  const validatorSetHash = sha256Hex(nodeJcs(validatorRows));
  const peerlist = validators.map(v => v.identity);

  const blocks = [];
  const records = new Map();
  const storageTxs = new Map();
  const txs = new Map();
  let currentTree = snapshotTree(records);
  let lastTimestampSec = baseTimestampSec;

  // Use N's serialized order. These fixed keys are in JCS order and the values are ASCII or null.
  // Hash pairs bottom-up, promoting a lone rightmost subtree unchanged (RFC 6962).
  function resultTree(block, target) {
    const ordered = JSON.parse(block.contentBytes).ordered_transactions;
    const leaves = ordered.map(hash => {
      const row = txs.get(hash);
      if (row?.blockNumber !== block.number) throw new Error('missing execution result');
      return JSON.stringify({ code: null, hash, status: row.failed ? 'failed' : 'confirmed' });
    });
    const leafIndex = ordered.indexOf(target);
    const auditPath = [];
    let index = leafIndex;
    let level = leaves.map(text => sha256Buf(Buffer.of(0), Buffer.from(text, 'utf8')));
    while (level.length > 1) {
      const sibling = level[index ^ 1];
      if (sibling) auditPath.push(sibling.toString('hex'));
      index = Math.floor(index / 2);
      const next = [];
      for (let i = 0; i < level.length; i += 2) {
        next.push(level[i + 1] ? sha256Buf(Buffer.of(1), level[i], level[i + 1]) : level[i]);
      }
      level = next;
    }
    const root = (level[0] ?? sha256Buf()).toString('hex');
    return { root, proof: { leafIndex, treeSize: leaves.length, leaf: leaves[leafIndex], auditPath } };
  }

  function requireRoom(number) {
    if (number >= beforeHeight) throw new RangeError('simulated block would reach activation');
  }

  function appendBlock({ orderedTransactions, storageRoot, isStart = false }) {
    const index = blocks.length;
    const number = startHeight + index;
    requireRoom(number);
    const previousHash = isStart ? startParentHash : blocks[index - 1].hash;
    const timestamp = isStart
      ? baseTimestampSec
      : blockClock?.() ?? (lastTimestampSec + timestampDeltas[(index - 1) % timestampDeltas.length]);
    lastTimestampSec = timestamp;
    const content = {
      number,
      previousHash,
      timestamp,
      ordered_transactions: orderedTransactions,
      native_tables_hashes: { native_storage_programs: storageRoot },
      peerlist,
      validator_set_hash: validatorSetHash,
    };
    if (commitResults && !isStart) content.parent_results_root = resultTree(blocks[index - 1]).root;
    const contentBytes = JSON.stringify(content);
    const hash = sha256Hex(contentBytes);
    if (isStart && !signCheckpoint) {
      blocks.push({ number, hash, contentBytes, round: null, signedMessage: null, signatures: {} });
      return blocks[index];
    }
    const round = 1;
    const signedMessage = precommitMessage(number, round, hash, signing.commitLock);
    const signatures = {};
    for (const validator of validators) {
      signatures[validator.identity] = signBlockMessage(validator, signedMessage);
    }
    blocks.push({ number, hash, contentBytes, round, signedMessage, signatures });
    return blocks[index];
  }

  // Height startHeight is the trusted checkpoint; startHeight + 1 is its initial state commitment anchor.
  appendBlock({ orderedTransactions: [], storageRoot: currentTree.root, isStart: true });
  appendBlock({ orderedTransactions: [], storageRoot: currentTree.root });
  // The tree whose root the head block holds. It differs from currentTree while the head itself holds a write.
  let committedTree = currentTree;

  function canApply(tx) {
    const { type, data, from, to } = tx.content;
    if (type !== 'storageProgram') return data?.[0] !== 'storageProgram';
    const op = data?.[1];
    if (!Array.isArray(data) || data[0] !== 'storageProgram' || !op || !to || op.storageAddress !== to
        || !op.data || typeof op.data !== 'object') return false;
    const previous = records.get(to);
    if (op.operation === 'CREATE_STORAGE_PROGRAM') return !previous && typeof op.programName === 'string';
    return op.operation === 'WRITE_STORAGE' && previous?.owner === from && !!previous
      && (op.programName === undefined || op.programName === previous.programName);
  }

  function execute(tx, blockNumber, forceFailure) {
    const cloned = structuredClone(tx);
    const failed = forceFailure || !canApply(cloned);
    if (!failed && cloned.content.type === 'storageProgram') {
      const address = cloned.content.to;
      // An update changes the value, not the identity or the signed row.
      const priorStorage = storageTxs.get(address);
      const stored = priorStorage ? structuredClone(cloned) : cloned;
      if (priorStorage) stored.content.data[1] = { ...priorStorage.content.data[1], ...cloned.content.data[1] };
      records.set(address, storageRecordFor(stored, records.get(address)));
      storageTxs.set(address, stored);
      currentTree = snapshotTree(records);
    }
    txs.set(cloned.hash, { tx: cloned, blockNumber, failed });
    return cloned.hash;
  }

  function appendCommit() {
    committedTree = currentTree;
    for (let i = 0; i < STATE_COMMIT_OFFSET_BLOCKS; i += 1) {
      appendBlock({ orderedTransactions: [], storageRoot: currentTree.root });
    }
  }

  function appendTransactions(transactions, { failed = false, deferCommit = false } = {}) {
    const hashes = transactions.map(tx => tx.hash);
    if (!hashes.length || new Set(hashes).size !== hashes.length || hashes.some(hash => txs.has(hash))) {
      throw new Error('expected distinct new transactions');
    }
    // Reserve execution and its state commitment before changing the tree.
    requireRoom(startHeight + blocks.length + STATE_COMMIT_OFFSET_BLOCKS);
    const storageRoot = currentTree.root;
    committedTree = currentTree;
    const number = blocks.at(-1).number + 1;
    const orderedTransactions = transactions.map(tx => execute(tx, number, failed));
    appendBlock({ orderedTransactions, storageRoot });
    if (!deferCommit) appendCommit();
    return number;
  }

  function recordTx(tx, options) {
    const prior = txs.get(tx.hash);
    if (prior) {
      if (!isDeepStrictEqual(prior.tx, tx)) throw new Error('inconsistent transaction for replay hash');
      return prior.blockNumber;
    }
    return appendTransactions([tx], options);
  }

  function getBlock(number) {
    if (!Number.isSafeInteger(number) || number < startHeight || number >= startHeight + blocks.length) return undefined;
    return structuredClone(blocks[number - startHeight]);
  }

  function getBlockAnswer(number) {
    if (number === 0) return { number: 0, status: 'confirmed', hash: genesisHash, content: {} };
    const block = getBlock(number);
    if (!block) return null;
    return {
      id: block.number,
      proposer: peerlist[0],
      next_proposer: peerlist[1],
      number: block.number,
      hash: block.hash,
      status: 'confirmed',
      content: JSON.parse(block.contentBytes),
      validation_data: {
        round: block.round,
        signedMessage: block.signedMessage,
        signatures: block.signatures,
      },
      attrs: { gcrAppliedTxs: [], gcrAppliedTxCount: 0, gcrAppliedTxsHash: EMPTY_GCR_APPLIED_HASH },
    };
  }

  function getBlockSegment(from, to) {
    const head = blocks.at(-1).number;
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < startHeight || to < from || from > head) {
      return null;
    }
    const end = Math.min(to, head);
    const headers = blocks.slice(from - startHeight, end - startHeight + 1).map(block => structuredClone(block));
    return { from, to: end, head, headers };
  }

  function getValidatorSet(blockNumber) {
    const head = blocks.at(-1).number;
    if (!Number.isSafeInteger(blockNumber) || blockNumber < startHeight || blockNumber > head) return null;
    return { blockNumber, validators: structuredClone(validatorRows) };
  }

  function getStorageProof(storageAddresses) {
    if (!Array.isArray(storageAddresses) || blocks.length < STATE_COMMIT_OFFSET_BLOCKS + 1) return null;
    const anchorBlock = blocks.at(-1);
    const stateBlock = blocks.at(-1 - STATE_COMMIT_OFFSET_BLOCKS);
    return {
      proofs: storageAddresses.map(address => committedTree.entryFor(address)),
      asOfBlock: stateBlock.number,
      anchor: { number: anchorBlock.number, hash: anchorBlock.hash },
      anchorParent: { number: stateBlock.number, hash: stateBlock.hash },
    };
  }

  function getFinalizedHead() {
    const headBlock = blocks.at(-1);
    return { number: headBlock.number, hash: headBlock.hash };
  }

  function getTransactionStatus(hash) {
    const entry = txs.get(hash);
    if (!entry) return { state: 'unknown' };
    if (entry.blockNumber === blocks.at(-1).number) {
      return nodeInclusionAnswer(entry, { checkedThroughBlock: entry.blockNumber, resultCommittedInBlock: null });
    }
    if (entry.failed) {
      return {
        state: 'failed',
        blockNumber: entry.blockNumber,
        checkedThroughBlock: entry.blockNumber + 1,
        resultCommittedInBlock: entry.blockNumber + 1,
      };
    }
    return nodeInclusionAnswer({ blockNumber: entry.blockNumber });
  }

  function getTxByHash(hash) {
    const entry = txs.get(hash);
    if (!entry) return null;
    return nodeTransactionAnswer(entry.tx, {
      blockNumber: entry.blockNumber,
      ...(entry.failed ? { status: 'failed' } : {}),
    });
  }

  function getTransactionProof(hash) {
    const entry = txs.get(hash);
    if (!entry) return err({ error: 'transaction_not_found' }, 404);
    if (!commitResults) return err({ error: 'no_result_commitment' }, 404);
    const { blockNumber } = entry;
    const commitBlock = getBlock(blockNumber + 1);
    if (!commitBlock) return err({ error: 'not_yet_committed' }, 409);
    const { number, hash: blockHash, contentBytes } = getBlock(blockNumber);
    const inclusionBlock = { number, hash: blockHash, contentBytes };
    const { root, proof } = resultTree(inclusionBlock, hash);
    if (root !== JSON.parse(commitBlock.contentBytes).parent_results_root) throw new Error('wrong result root');
    return ok({
      hash, blockNumber, ...proof, committedIn: commitBlock.number, inclusionBlock, commitBlock, tx: getTxByHash(hash),
    });
  }

  // The node message `getStorageProgram` names the transactions of a program, as its proof record does.
  function getStorageProgram(storageAddress) {
    const tx = storageTxs.get(storageAddress);
    if (!tx) return null;
    const { createdByTx, lastModifiedByTx } = records.get(storageAddress);
    return nodeStorageAnswer(tx, { createdByTx, interactionTxs: [...new Set([createdByTx, lastModifiedByTx])] });
  }

  // `GET /storage-program/<address>` of node 1.0.0-rc.35 names neither `createdByTx` nor `interactionTxs`.
  function getStorageProgramPage(storageAddress) {
    const tx = storageTxs.get(storageAddress);
    return tx ? nodeStorageAnswer(tx) : null;
  }

  // The owner list names neither field either.
  function getStorageProgramsByOwner({ owner, offset = 0, limit = records.size }) {
    return [...records.values()].filter(record => record.owner === owner).slice(offset, offset + limit)
      .map(({ storageAddress }) => nodeSearchRow(getStorageProgramPage(storageAddress)));
  }

  function handleNodeCall(message, data) {
    switch (message) {
      case 'getLastBlockNumber':
        return ok(blocks.at(-1).number);
      case 'getFinalizedHead':
        return ok(getFinalizedHead());
      case 'getBlockByNumber': {
        const block = getBlockAnswer(data?.blockNumber);
        return block ? ok(block) : err('error');
      }
      case 'getBlockSegment': {
        const segment = getBlockSegment(data?.from, data?.to);
        return segment ? ok(segment) : err('error');
      }
      case 'getValidatorSet': {
        const set = getValidatorSet(data?.blockNumber);
        return set ? ok(set) : err('error');
      }
      case 'searchStoragePrograms':
        if (data?.options?.exactMatch !== false) return undefined;
        return ok([...records.values()]
          .filter(record => record.programName.startsWith(data.query))
          .map(({ programName, storageAddress }) => ({ programName, storageAddress })));
      case 'getStorageProgram': {
        const program = getStorageProgram(data?.storageAddress);
        return program ? ok(program) : undefined;
      }
      case 'getStorageProgramsByOwner':
        return ok(getStorageProgramsByOwner(data));
      case 'getStorageProof': {
        const proof = getStorageProof(data?.storageAddresses);
        return proof ? ok(proof) : err('error');
      }
      case 'getTransactionProof':
        return getTransactionProof(data?.hash);
      case 'getTransactionStatus':
        return txs.has(data?.hash) ? ok(getTransactionStatus(data.hash)) : undefined;
      case 'getTxByHash':
        return txs.has(data?.hash) ? ok(getTxByHash(data.hash)) : undefined;
      default:
        return undefined;
    }
  }

  return {
    genesisHash,
    signing,
    validatorRows: Object.freeze(validatorRows.map(row => Object.freeze(row))),
    validatorSetHash,
    startBlock: Object.freeze({ height: blocks[0].number, hash: blocks[0].hash }),
    get head() { return blocks.at(-1).number; },
    get blocks() { return blocks.map(block => structuredClone(block)); },
    get currentRoot() { return currentTree.root; },
    canApply,
    hasTx: hash => txs.has(hash),
    blockOf: hash => txs.get(hash)?.blockNumber,
    appendTransactions,
    appendCommit,
    appendTx: tx => recordTx(tx, { failed: false }),
    appendFailedTx: tx => recordTx(tx, { failed: true }),
    getBlock,
    getBlockAnswer,
    getBlockSegment,
    getValidatorSet,
    getStorageProof,
    getFinalizedHead,
    getTransactionStatus,
    getTxByHash,
    getStorageProgram,
    getStorageProgramPage,
    handleNodeCall,
    createFetch(fallbackFetch) {
      return async (url, init) => {
        const body = init?.body === undefined ? null : JSON.parse(init.body);
        if (body === null) {
          const parsedUrl = new URL(url);
          if (parsedUrl.pathname.startsWith('/storage-program/')) {
            const address = decodeURIComponent(parsedUrl.pathname.slice('/storage-program/'.length));
            const program = getStorageProgramPage(address);
            if (program) return Response.json(program);
          }
          return fallbackFetch(url, init);
        }
        const call = body?.params?.[0];
        if (body.method === 'nodeCall' && call) {
          const handled = handleNodeCall(call.message, call.data);
          if (handled) return Response.json(handled);
        }
        return fallbackFetch(url, init);
      };
    },
  };
}

const seedChain = createProvenChain();
export const PROVEN_NETWORK_START_BLOCK = seedChain.startBlock;
// Simulated only. After the empty checkpoint and anchor, every execution
// has its result recorded in the next block (getTransactionStatus).
// Measurement only: 600 blocks later, so that an hour of blocks every 10 s stays before it.
const finalResultFrom = PROVEN_NETWORK_START_BLOCK.height + 2 + 600;
// The simulated clock bounds of whole-purchase-release.mjs.
const policy = Object.freeze({ versions: PHASE1_POLICY.active, jobIds: 'JID-1', sellerRequirement: { requirementVersion: '1', required: [] },
  maxClockError: 17, maxFutureSkewMs: 21, signing: PROVEN_NETWORK_SIGNING, maxEncodedWriteBytes: 65_536, finalResultFrom });
export const PROVEN_NETWORK_RELEASE = Object.freeze({
  genesisHash: PROVEN_NETWORK_GENESIS_HASH,
  height: PROVEN_NETWORK_START_BLOCK.height,
  hash: PROVEN_NETWORK_START_BLOCK.hash,
  signing: PROVEN_NETWORK_SIGNING,
  approvedPolicyDigest: sha256Hex(canonicalize(policy)),
  policy,
  finalResultFrom,
});
