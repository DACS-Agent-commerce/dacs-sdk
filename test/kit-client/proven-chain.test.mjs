import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import test from 'node:test';
import { verifyFinalResult } from '../../dist/substrate/evidence/finalResult.js';
import { checkHistorySignatures, readHistory } from '../../dist/substrate/evidence/history.js';
import { storageWriteIdentityMatches } from '../../packages/dacs-client/src/devnet-demo/storage-write-recovery.mjs';
import { canonicalize, contentHash, logicalToStorageProgramName, sha256Hex } from '@kynesyslabs/dacs/canonical';
import {
  createDemosSource,
  expectedOwnWrite,
  nodeCanonicalJson,
  provePayment,
  readRecordReceipt,
  readStoredWrite,
  storageLimits,
  stored,
} from '@kynesyslabs/dacs/evidence';
import { DemosAdapter, demosSignedTransactionProofHash } from '@kynesyslabs/dacs/substrate';
import {
  PROVEN_NETWORK_BASE_TIMESTAMP_SEC,
  PROVEN_NETWORK_RELEASE,
  PROVEN_NETWORK_SIGNING,
  PROVEN_NETWORK_START_BLOCK,
  createProvenChain,
} from './proven-chain.mjs';

const OWNER = '0x' + '12'.repeat(32);
const WRITER = 'did:demos:agent:' + OWNER.slice(2);
const LOGICAL_ADDRESS = 'dacs2:composite:01ARZ3NDEKTSV4RRFFQ69G5FAV:subject';
const STORAGE_ADDRESS = 'stor-' + sha256Hex('TEST-proven-chain-storage').slice(0, 40);
const OTHER_STORAGE_ADDRESS = 'stor-' + sha256Hex('TEST-proven-chain-other-storage').slice(0, 40);
const T0 = (PROVEN_NETWORK_BASE_TIMESTAMP_SEC + 600) * 1000;
const LIMITS = storageLimits(0);

function makeStorageTx({
  hash,
  owner = OWNER,
  logicalAddress = LOGICAL_ADDRESS,
  storageAddress = STORAGE_ADDRESS,
  data = { overallDecision: 'pass', signature: { signer: WRITER, value: 'test' } },
  nonce = 1,
  timestamp = T0,
}) {
  const programName = logicalToStorageProgramName(logicalAddress);
  const content = {
    type: 'storageProgram',
    from: owner,
    to: storageAddress,
    amount: '0',
    nonce,
    timestamp,
    transaction_fee: { network_fee: '1000000000', rpc_fee: '0', additional_fee: '0', rpc_address: null },
    data: ['storageProgram', {
      operation: 'CREATE_STORAGE_PROGRAM',
      programName,
      storageAddress,
      encoding: 'json',
      acl: { mode: 'public' },
      storageLocation: 'onchain',
      data,
    }],
  };
  return { hash, content, signature: { type: 'ed25519', data: '0x' + '00'.repeat(64) } };
}

function makeNativeTx({ hash, from = OWNER, to = '0x' + '34'.repeat(32), amount = '1000000000', nonce = 2 }) {
  return {
    hash,
    content: {
      type: 'native',
      from,
      to,
      amount,
      nonce,
      timestamp: T0,
      transaction_fee: { network_fee: '1000000000', rpc_fee: '0', additional_fee: '0', rpc_address: null },
      data: ['native', { nativeOperation: 'send', args: [to, amount] }],
    },
    signature: { type: 'ed25519', data: '0x' + '00'.repeat(64) },
  };
}

function prepareWrite(chain, tx) {
  const op = tx.content.data[1];
  const signedTransactionHash = demosSignedTransactionProofHash(tx);
  const valueHash = sha256Hex(nodeCanonicalJson(op.data));
  const journal = {
    kind: 'immutable',
    stage: 'broadcast-intent',
    generation: 1,
    writeId: 'local',
    operation: 'create',
    logicalName: LOGICAL_ADDRESS,
    owner: tx.content.from,
    programName: op.programName,
    nativeAddress: tx.content.to,
    valueHash,
    ...(op.metadata && { metadataHash: sha256Hex(nodeCanonicalJson(op.metadata)) }),
    nonce: tx.content.nonce,
    txRef: tx.hash,
    signedTransactionHash,
    updatedAt: T0,
  };
  const trust = {
    chain: { genesisHash: chain.genesisHash },
    checkpoint: chain.startBlock,
    signing: chain.signing,
  };
  const expected = expectedOwnWrite(journal, { chain: trust.chain, kind: 'vet-receipt' });
  return { journal, expected };
}

function makeReceipt(chain, tx, execution, { signedTransactionHash, valueHash, metadataHash }) {
  const block = chain.getBlock(execution);
  const parsed = JSON.parse(block.contentBytes);
  const op = tx.content.data[1];
  const proof = {
    proofVersion: '1',
    chainIdentity: chain.genesisHash,
    writer: tx.content.from,
    operation: 'create',
    signedTransactionHash,
    finalityProofHash: sha256Hex(canonicalize(chain.getBlockAnswer(execution).validation_data)),
    nativeRead: { programName: op.programName, valueHash, metadataHash, observedAt: 1 },
  };
  const receipt = {
    receiptVersion: '1',
    substrate: 'demos',
    finalityProfile: 'demos-bft-confirmed-native-read',
    writer: WRITER,
    state: 'finalized',
    observationDisposition: 'established',
    logicalAddress: LOGICAL_ADDRESS,
    nativeAddress: tx.content.to,
    observedAt: 1,
    transactionRef: { kind: 'demos-storage-program', value: tx.hash },
    contentHash: contentHash(op.data),
    nonce: String(tx.content.nonce),
    blockRef: { height: String(execution), id: block.hash, timestamp: parsed.timestamp * 1000 },
    evidence: { kind: 'demos-bft-write-proof-v1', value: Buffer.from(canonicalize(proof)).toString('base64url') },
  };
  return receipt;
}

function makeReader(chain, fetchImpl = chain.createFetch(() => Response.json({}, { status: 404 })), overrides = {}) {
  const trust = {
    chain: { genesisHash: chain.genesisHash },
    checkpoint: chain.startBlock,
    signing: chain.signing,
  };
  return {
    source: createDemosSource({ node: 'https://offline.invalid', limits: LIMITS, fetchImpl }),
    start: trust,
    clock: () => ({ evaluatedAtMs: T0, clockUncertaintyMs: 0 }),
    maxFutureSkewMs: 0,
    finalResultFrom: 'not-active',
    async readTransaction(hash) {
      return { status: chain.getTransactionStatus(hash), row: chain.getTxByHash(hash) };
    },
    ...overrides,
  };
}

test('payment evidence reads the complete header of the block that lists the write', () => {
  const chain = createProvenChain();
  const tx = makeStorageTx({ hash: 'aa'.repeat(32) });
  const height = chain.appendTx(tx);
  const { response } = chain.handleNodeCall('getBlockByNumber', { blockNumber: height });
  assert.equal(storageWriteIdentityMatches(response), true);
  assert.deepEqual(response.content.ordered_transactions, [tx.hash]);
  assert.equal(sha256Hex(JSON.stringify(response.content)), response.hash);
});

test('synthetic chain release metadata matches a fresh chain and includes falling block times', () => {
  const chain = createProvenChain();
  assert.deepEqual(chain.startBlock, PROVEN_NETWORK_START_BLOCK);
  assert.equal(PROVEN_NETWORK_RELEASE.height, chain.startBlock.height);
  assert.equal(PROVEN_NETWORK_RELEASE.hash, chain.startBlock.hash);
  assert.deepEqual(PROVEN_NETWORK_RELEASE.signing, PROVEN_NETWORK_SIGNING);

  for (let i = 0; i < 4; i += 1) {
    chain.appendTx(makeNativeTx({ hash: sha256Hex(`tx-${i}`), nonce: i + 1 }));
  }
  const timestamps = chain.blocks.map(b => JSON.parse(b.contentBytes).timestamp);
  let sawDecrease = false;
  for (let i = 1; i < timestamps.length; i += 1) {
    if (timestamps[i] < timestamps[i - 1]) sawDecrease = true;
  }
  assert.equal(sawDecrease, true, 'expected block timestamps to fall at least once while height rises');
});

test('the simulated release activates final results at the first execution, including on replay', async () => {
  const chain = createProvenChain();
  const { finalResultFrom } = PROVEN_NETWORK_RELEASE;
  const tx = makeStorageTx({ hash: 'ab'.repeat(32) });
  const { journal, expected } = prepareWrite(chain, tx);
  const execution = chain.appendTx(tx);
  assert.equal(finalResultFrom, execution);
  const receipt = makeReceipt(chain, tx, execution, journal);
  const status = chain.getTransactionStatus(tx.hash);
  assert.equal(status.resultCommittedInBlock, execution + 1);
  assert.equal(chain.getBlock(status.resultCommittedInBlock).number, execution + 1);
  assert.equal(chain.appendTx(tx), execution);
  const reader = { ...makeReader(chain), finalResultFrom };
  assert.deepEqual(await readStoredWrite({ ...reader, expected }),
    { state: 'unknown', reason: 'receipt-not-final', next: 'new-check' });
  const request = { ...reader, direction: 'own', journal, record: tx.content.data[1].data,
    expectedWriter: WRITER, logicalAddress: LOGICAL_ADDRESS, receipt };
  assert.equal(await stored(request), false);
  // The legacy rule would accept this very same seller record.
  assert.equal(await stored({ ...request, finalResultFrom: 'not-active' }), true);
});

async function receiptVerifier(t, chain) {
  const adapter = new DemosAdapter({ rpc: 'https://offline.invalid' });
  await adapter.initialize();
  const client = adapter.raw;
  t.mock.method(client, 'connect', async () => {});
  t.mock.method(adapter, 'getChainIdentityDetails', async () => ({ genesisHash: chain.genesisHash }));
  t.mock.method(client, 'getTxByHash', chain.getTxByHash);
  t.mock.method(client, 'getBlockByNumber', chain.getBlockAnswer);
  t.mock.method(client.storagePrograms, 'read', chain.getStorageProgram);
  await adapter.connect();
  return async receipt => await adapter.verifyDemosAnchorReceipt(receipt) ? 'valid' : 'invalid';
}

test('product reader answers stored for a written record and listed for a written payment', async t => {
  const chain = createProvenChain();
  const tx = makeStorageTx({ hash: 'aa'.repeat(32) });
  const op = tx.content.data[1];
  op.metadata = { logicalAddress: LOGICAL_ADDRESS, contentHash: contentHash(op.data), envelopeHash: sha256Hex(nodeCanonicalJson(op.data)) };
  const { journal, expected } = prepareWrite(chain, tx);
  const execution = chain.appendTx(tx);
  const payment = makeNativeTx({ hash: 'cc'.repeat(32) });
  const payHeight = chain.appendTx(payment);

  const receipt = makeReceipt(chain, tx, execution, journal);
  const reader = makeReader(chain);
  const answer = await readStoredWrite({ ...reader, expected });
  assert.equal(answer.state, 'stored');
  assert.equal(answer.reason, 'verified');
  assert.equal(answer.block.height, execution);

  const request = {
    ...reader,
    direction: 'own',
    journal,
    record: tx.content.data[1].data,
    expectedWriter: WRITER,
    logicalAddress: LOGICAL_ADDRESS,
    receipt,
    verifyReceipt: await receiptVerifier(t, chain),
  };
  assert.equal(await stored(request), true);
  assert.equal(await request.verifyReceipt(receipt), 'valid');
  assert.deepEqual(await readRecordReceipt(request), { from: 'chain', receipt });
  assert.equal(await readRecordReceipt({ ...request, verifyReceipt: async () => 'invalid' }), null);
  const proof = JSON.parse(Buffer.from(receipt.evidence.value, 'base64url'));
  proof.finalityProofHash = 'fe'.repeat(32);
  const damaged = structuredClone(receipt);
  damaged.evidence.value = Buffer.from(canonicalize(proof)).toString('base64url');
  assert.equal(await stored({ ...request, receipt: damaged }), true);
  assert.equal(await readRecordReceipt({ ...request, receipt: damaged }), null);
  assert.deepEqual(await readRecordReceipt(request), { from: 'chain', receipt });

  const paid = await provePayment({
    start: reader.start,
    txHash: payment.hash,
    blockNumber: payHeight,
    read: async (from, count) => {
      const seg = chain.getBlockSegment(from, from + count - 1);
      return { blocks: seg.headers, validatorLists: [chain.getValidatorSet(from).validators] };
    },
  });
  assert.equal(paid.state, 'listed');
  assert.equal(paid.txHash, payment.hash);
  assert.equal(paid.block.height, payHeight);
});

test('product reader holds for an unstored record', async () => {
  const chain = createProvenChain();
  const written = makeStorageTx({ hash: 'aa'.repeat(32) });
  chain.appendTx(written);
  const unstored = makeStorageTx({
    hash: 'bb'.repeat(32),
    storageAddress: OTHER_STORAGE_ADDRESS,
    nonce: 2,
  });
  const { expected } = prepareWrite(chain, unstored);
  const fetch = chain.createFetch(() => Response.json({}, { status: 404 }));
  let proofs = 0;
  const observe = async (url, init) => {
    if (JSON.parse(init?.body ?? 'null')?.params[0].message === 'getStorageProof') proofs++;
    return fetch(url, init);
  };
  const reader = makeReader(chain, observe, {
    async readTransaction() {
      return { status: { state: 'unknown' }, row: null };
    },
  });
  const answer = await readStoredWrite({ ...reader, expected });
  assert.equal(answer.state, 'unknown');
  assert.equal(proofs, 0);

  const address = unstored.content.to;
  const height = chain.appendFailedTx(unstored);
  assert.deepEqual(chain.getBlockAnswer(height).content.ordered_transactions, [unstored.hash]);
  const body = JSON.stringify({ method: 'nodeCall', params: [
    { message: 'getStorageProof', data: { storageAddresses: [address] } },
  ] });
  const result = await (await fetch('https://offline.invalid', { body })).json();
  const [entry] = result.response.proofs;
  assert.equal(entry.storageAddress, address);
  assert.equal(entry.record, null);
  assert.equal(entry.terminal.kind, 'leaf');
  assert.equal(entry.terminal.key, sha256Hex(written.content.to));
  assert.equal((await fetch('https://offline.invalid/storage-program/' + address, {})).status, 404);
  const listed = await readStoredWrite({ ...makeReader(chain, observe), expected });
  assert.equal(listed.state, 'unknown');
  assert.equal(proofs, 1);

  const next = makeStorageTx({ hash: 'dd'.repeat(32), storageAddress: address, nonce: 3 });
  const prepared = prepareWrite(chain, next);
  chain.appendTx(next);
  assert.equal((await readStoredWrite({ ...makeReader(chain), expected: prepared.expected })).state, 'stored');
});

test('product reader holds for a wrong state root and for a damaged storage proof', async () => {
  const chain = createProvenChain();
  const tx = makeStorageTx({ hash: 'aa'.repeat(32) });
  const { expected } = prepareWrite(chain, tx);
  chain.appendTx(tx);
  const baseFetch = chain.createFetch(() => Response.json({}, { status: 404 }));

  const wrongSiblingsFetch = async (url, init) => {
    const response = await baseFetch(url, init);
    const call = init?.body ? JSON.parse(init.body)?.params?.[0] : null;
    if (call?.message !== 'getStorageProof') return response;
    const body = await response.json();
    body.response.proofs[0].siblings = ['ff'.repeat(32)];
    return Response.json(body);
  };
  assert.equal((await readStoredWrite({ ...makeReader(chain, wrongSiblingsFetch), expected })).state, 'unknown');

  const wrongAnchorFetch = async (url, init) => {
    const response = await baseFetch(url, init);
    const call = init?.body ? JSON.parse(init.body)?.params?.[0] : null;
    if (call?.message !== 'getStorageProof') return response;
    const body = await response.json();
    body.response.anchor.hash = 'ff'.repeat(32);
    return Response.json(body);
  };
  assert.equal((await readStoredWrite({ ...makeReader(chain, wrongAnchorFetch), expected })).state, 'unknown');

  const damagedHeaderFetch = async (url, init) => {
    const response = await baseFetch(url, init);
    const call = init?.body ? JSON.parse(init.body)?.params?.[0] : null;
    if (call?.message !== 'getBlockSegment') return response;
    const body = await response.json();
    const anchor = body.response.headers.at(-1);
    const parsed = JSON.parse(anchor.contentBytes);
    parsed.native_tables_hashes.native_storage_programs = 'ff'.repeat(32);
    anchor.contentBytes = JSON.stringify(parsed);
    return Response.json(body);
  };
  assert.equal((await readStoredWrite({ ...makeReader(chain, damagedHeaderFetch), expected })).state, 'unknown');

  // The target leaf is identical. A second cell changes only the proof path
  // needed to reach the other root. Keep the original anchor and signed history.
  const other = createProvenChain();
  other.appendTx(tx);
  other.appendTx(makeStorageTx({ hash: 'bb'.repeat(32), storageAddress: OTHER_STORAGE_ADDRESS, nonce: 2 }));
  assert.notEqual(chain.currentRoot, other.currentRoot);
  assert.equal((await readStoredWrite({ ...makeReader(other), expected })).state, 'stored');
  const foreign = other.getStorageProof([STORAGE_ADDRESS]).proofs;
  assert.deepEqual(foreign[0].record, chain.getStorageProof([STORAGE_ADDRESS]).proofs[0].record);
  let servedHeaders;
  const wrongRootFetch = async (url, init) => {
    const response = await baseFetch(url, init);
    const message = JSON.parse(init?.body ?? 'null')?.params[0].message;
    if (message === 'getBlockSegment') servedHeaders = (await response.clone().json()).response.headers;
    if (message !== 'getStorageProof') return response;
    const body = await response.json();
    body.response.proofs = foreign;
    return Response.json(body);
  };
  const mismatch = await readStoredWrite({ ...makeReader(chain, wrongRootFetch), expected });
  assert.equal(mismatch.state, 'unknown');
  assert.equal(mismatch.reason, 'evidence-contradictory');
  assert.deepEqual(servedHeaders, chain.getBlockSegment(servedHeaders[0].number, chain.head).headers);
  assert.equal((await readStoredWrite({ ...makeReader(chain), expected })).state, 'stored');
});

test('product reader holds for a missing block signature', async () => {
  const chain = createProvenChain();
  const tx = makeStorageTx({ hash: 'aa'.repeat(32) });
  const { expected } = prepareWrite(chain, tx);
  const execution = chain.appendTx(tx);
  const baseFetch = chain.createFetch(() => Response.json({}, { status: 404 }));
  const missingSigFetch = async (url, init) => {
    const response = await baseFetch(url, init);
    const call = init?.body ? JSON.parse(init.body)?.params?.[0] : null;
    if (call?.message !== 'getBlockSegment') return response;
    const body = await response.json();
    body.response.headers = body.response.headers.map(h => h.number === execution ? { ...h, signatures: {} } : h);
    return Response.json(body);
  };
  const answer = await readStoredWrite({ ...makeReader(chain, missingSigFetch), expected });
  assert.equal(answer.state, 'unknown');
});

test('product reader holds when another record occupies the address on a conflicting write and proves not stored on a listed failed write', async () => {
  const chain = createProvenChain();
  const first = makeStorageTx({
    hash: '11'.repeat(32),
    data: { overallDecision: 'fail', signature: { signer: WRITER, value: 'prior' } },
    nonce: 1,
  });
  chain.appendTx(first);

  const failedSecond = makeStorageTx({
    hash: '22'.repeat(32),
    data: { overallDecision: 'pass', signature: { signer: WRITER, value: 'later' } },
    nonce: 2,
  });
  const { expected: failedExpected } = prepareWrite(chain, failedSecond);
  const failedHeight = chain.appendFailedTx(failedSecond);
  assert.deepEqual(await readStoredWrite({ ...makeReader(chain), expected: failedExpected }), {
    state: 'not stored', reason: 'other-record',
  });

  // Same other record at the address, but node claims the second write succeeded -> must hold (unknown).
  const conflictingReader = makeReader(chain, undefined, {
    async readTransaction(hash) {
      return {
        status: { state: 'included', blockNumber: failedHeight, checkedThroughBlock: failedHeight + 1, resultCommittedInBlock: failedHeight + 1 },
        row: { ...chain.getTxByHash(hash), status: 'confirmed' },
      };
    },
  });
  assert.equal((await readStoredWrite({ ...conflictingReader, expected: failedExpected })).state, 'unknown');
});

test('a same-hash replacement signature cannot supply its own journal expectation', async () => {
  const chain = createProvenChain();
  const tx = makeStorageTx({ hash: 'ab'.repeat(32) });
  const changed = structuredClone(tx);
  changed.signature.data = '0x' + '11'.repeat(64);
  const { expected } = prepareWrite(chain, tx);
  chain.appendTx(changed);
  assert.equal((await readStoredWrite({ ...makeReader(chain), expected })).state, 'unknown');
});

test('only an owner WRITE_STORAGE can update an occupied program', () => {
  const chain = createProvenChain();
  const first = makeStorageTx({ hash: '11'.repeat(32) });
  chain.appendTx(first);
  const root = chain.currentRoot;
  for (const [index, [tag, operation, owner]] of [
    ['storageProgram', 'CREATE_STORAGE_PROGRAM', OWNER],
    ['other', 'WRITE_STORAGE', OWNER],
    ['storageProgram', 'OTHER', OWNER],
    ['storageProgram', 'WRITE_STORAGE', '0x' + '99'.repeat(32)],
  ].entries()) {
    const invalid = makeStorageTx({ hash: sha256Hex(String(index)), owner, nonce: index + 2, data: { changed: true } });
    invalid.content.data[0] = tag;
    invalid.content.data[1].operation = operation;
    const height = chain.appendTx(invalid);
    assert.equal(chain.getTransactionStatus(invalid.hash).state, 'failed');
    assert.equal(chain.getTxByHash(invalid.hash).status, 'failed');
    assert.equal(chain.appendTx(invalid), height);
    assert.equal(chain.currentRoot, root);
    assert.deepEqual(chain.getStorageProgram(STORAGE_ADDRESS).data, first.content.data[1].data);
  }
  const update = makeStorageTx({ hash: '22'.repeat(32), nonce: 6, data: { changed: true } });
  update.content.data[1].operation = 'WRITE_STORAGE';
  delete update.content.data[1].programName;
  chain.appendTx(update);
  const { record } = chain.getStorageProof([STORAGE_ADDRESS]).proofs[0];
  assert.equal(record.createdByTx, first.hash);
  assert.equal(record.lastModifiedByTx, update.hash);
  assert.equal(record.programName, first.content.data[1].programName);
  assert.deepEqual(chain.getStorageProgram(STORAGE_ADDRESS).data, update.content.data[1].data);
});

test('only the node message getStorageProgram names the transactions of a program', async () => {
  const chain = createProvenChain();
  const tx = makeStorageTx({ hash: '11'.repeat(32) });
  chain.appendTx(tx);
  const fetch = chain.createFetch(() => Response.json({}, { status: 404 }));
  const ask = async (message, data) => (await (await fetch('https://offline.invalid', {
    body: JSON.stringify({ method: 'nodeCall', params: [{ message, data }] }) })).json()).response;
  const page = await (await fetch('https://offline.invalid/storage-program/' + STORAGE_ADDRESS, {})).json();
  const named = await ask('getStorageProgram', { storageAddress: STORAGE_ADDRESS });
  const { createdByTx, interactionTxs, ...rest } = named;
  assert.deepEqual([createdByTx, interactionTxs], [tx.hash, [tx.hash]]);
  assert.deepEqual(page, rest, 'the GET answer is the same program without the two fields');
  assert.equal(Object.hasOwn(page, 'createdByTx') || Object.hasOwn(page, 'interactionTxs'), false);
  const [row, ...others] = await ask('getStorageProgramsByOwner', { owner: OWNER, limit: 50, offset: 0 });
  assert.deepEqual([row.storageAddress, others], [STORAGE_ADDRESS, []]);
  assert.equal(Object.hasOwn(row, 'createdByTx') || Object.hasOwn(row, 'interactionTxs'), false);
  assert.deepEqual(await ask('getStorageProgramsByOwner', { owner: OWNER, limit: 50, offset: 1 }), []);
});

// Part C exercises the transport and Part A verifier separately from the storage gate.
async function serveHistory(t, chain, editReply = () => {}) {
  const calls = [];
  const server = createServer(async (req, res) => {
    if (req.method === 'GET') {
      calls.push({ message: 'GET' });
      const storage = chain.getStorageProgramPage(decodeURIComponent(req.url.split('/').at(-1)));
      return res.writeHead(storage ? 200 : 404).end(JSON.stringify(storage));
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    const { method, params: [call] } = JSON.parse(body);
    calls.push(call);
    const reply = method === 'nodeCall' && chain.handleNodeCall(call.message, call.data);
    if (!reply) return res.writeHead(400).end();
    if (editReply(call, reply) === 'timeout') return;
    res.writeHead(reply.result, { 'content-type': 'application/json' }).end(JSON.stringify(reply));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const node = 'http://127.0.0.1:' + server.address().port;
  return { node, calls, source: () => createDemosSource({ node, limits: LIMITS }) };
}

async function responseOf(source, question) {
  const reading = await source.fetch(question);
  assert.equal(reading.complete, true, question.ask);
  assert.equal(reading.replies.length, 1);
  return JSON.parse(Buffer.from(reading.replies[0].bytes).toString('utf8')).response;
}

async function checkedPair(source, height) {
  const from = PROVEN_NETWORK_RELEASE.height;
  const { headers } = await responseOf(source, { ask: 'blocks', from, count: height + 2 - from });
  const { validators } = await responseOf(source, { ask: 'validators', height });
  assert.equal(headers[0].hash, PROVEN_NETWORK_RELEASE.hash);
  const history = readHistory(headers, [validators]);
  await checkHistorySignatures(history, PROVEN_NETWORK_SIGNING);
  const [inclusionBlock, commitBlock] = history.blocks.slice(-2);
  assert.equal(inclusionBlock.number, height);
  return { inclusionBlock, commitBlock };
}

function recordHistory(commitResults) {
  const chain = createProvenChain({ commitResults });
  chain.appendTx(makeStorageTx({ hash: '10'.repeat(32), storageAddress: OTHER_STORAGE_ADDRESS }));
  const tx = makeStorageTx({ hash: '20'.repeat(32), nonce: 2 });
  const height = chain.appendTx(tx);
  assert.equal(height, 120350);
  return { chain, tx, height };
}

test('120350 with results signs the write in the next block and proves it again after replay', async t => {
  let first;
  for (let restart = 0; restart < 2; restart++) {
    const { chain, tx, height } = recordHistory(true);
    const before = chain.blocks;
    const leaf = JSON.stringify({ code: null, hash: tx.hash, status: 'confirmed' });
    const root = createHash('sha256').update(Buffer.of(0)).update(leaf).digest('hex');
    assert.equal(chain.getBlockAnswer(height + 1).content.parent_results_root, root);
    const { calls, source } = await serveHistory(t, chain);
    for (let repeat = 0; repeat < 2; repeat++) {
      const reader = source();
      const pair = await checkedPair(reader, height);
      assert.equal(pair.commitBlock.resultsRoot, root);
      const answer = await responseOf(reader, { ask: 'result', hash: tx.hash });
      const { number, hash, contentBytes } = chain.getBlock(height);
      assert.deepEqual(answer, {
        hash: tx.hash, blockNumber: height, leafIndex: 0, treeSize: 1, leaf, auditPath: [], committedIn: height + 1,
        inclusionBlock: { number, hash, contentBytes }, commitBlock: chain.getBlock(height + 1),
        // The wire row omits undefined members of the in-memory transaction.
        tx: JSON.parse(JSON.stringify(chain.getTxByHash(tx.hash))),
      });
      first ??= answer;
      assert.deepEqual(answer, first);
      assert.deepEqual(verifyFinalResult({ txHash: tx.hash, ...pair, answer }), { status: 'confirmed' });
    }
    assert.deepEqual(calls.filter(c => c.message === 'getTransactionProof'),
      Array(2).fill({ message: 'getTransactionProof', data: { hash: tx.hash } }));
    assert.deepEqual(chain.blocks, before);
    assert.equal(chain.appendTx(tx), height);
    assert.equal(chain.head, height + 1);
  }
});

test('120350 without a result root still holds the record and has no proof (404)', async t => {
  const { chain, tx, height } = recordHistory(false);
  const errors = [];
  const { source } = await serveHistory(t, chain, (call, reply) => {
    if (call.message === 'getTransactionProof') errors.push([reply.result, reply.response.error]);
  });
  const reader = source();
  assert.equal((await checkedPair(reader, height)).commitBlock.resultsRoot, null);
  const result = await reader.fetch({ ask: 'result', hash: tx.hash });
  assert.equal(result.complete, false);
  assert.equal(result.decision.verdict, 'unknown');
  assert.deepEqual(errors, [[404, 'no_result_commitment']]);
  const { expected } = prepareWrite(chain, tx);
  const request = makeReader(chain, undefined, { source: reader, finalResultFrom: PROVEN_NETWORK_RELEASE.finalResultFrom });
  assert.deepEqual(await readStoredWrite({ ...request, expected }),
    { state: 'unknown', reason: 'receipt-not-final', next: 'new-check' });
});

test('409 while the child is absent, then a fresh proof and a separate next write', async t => {
  const chain = createProvenChain({ commitResults: true });
  const tx = makeStorageTx({ hash: '31'.repeat(32) });
  const height = chain.appendTransactions([tx], { deferCommit: true });
  const replies = [];
  const { source } = await serveHistory(t, chain, (call, reply) => {
    if (call.message === 'getTransactionProof') replies.push([reply.result, reply.response.error]);
  });
  assert.equal(chain.getTransactionStatus(tx.hash).resultCommittedInBlock, null);
  const result = await source().fetch({ ask: 'result', hash: tx.hash });
  assert.equal(result.complete, false);
  assert.equal(result.decision.verdict, 'unknown');
  assert.deepEqual(replies, [[409, 'not_yet_committed']]);
  assert.equal(chain.head, height);
  chain.appendCommit();
  const next = makeStorageTx({ hash: '32'.repeat(32), storageAddress: OTHER_STORAGE_ADDRESS, nonce: 2 });
  for (const write of [tx, next]) {
    const n = chain.appendTx(write);
    assert.equal(n, write === tx ? height : height + 2);
    const reader = source();
    const pair = await checkedPair(reader, n);
    const answer = await responseOf(reader, { ask: 'result', hash: write.hash });
    assert.deepEqual(verifyFinalResult({ txHash: write.hash, ...pair, answer }), { status: 'confirmed' });
  }
  assert.deepEqual(replies, [[409, 'not_yet_committed'], [200, undefined], [200, undefined]]);
});

test('a failed leaf contradicts a confirmed row and changing it to confirmed breaks the signed path', async t => {
  const chain = createProvenChain({ commitResults: true });
  const tx = makeStorageTx({ hash: '41'.repeat(32) });
  const other = makeNativeTx({ hash: '42'.repeat(32) });
  const height = chain.appendTransactions([tx, other], { failed: true });
  assert.equal(chain.getTxByHash(tx.hash).status, 'failed');
  assert.equal(chain.getStorageProgram(tx.content.to), null);
  let changeLeaf = false;
  const { source } = await serveHistory(t, chain, (call, { response }) => {
    if (call.message !== 'getTransactionProof') return;
    response.tx.status = 'confirmed';
    if (changeLeaf) response.leaf = response.leaf.replace('"failed"', '"confirmed"');
  });
  const reader = source();
  const pair = await checkedPair(reader, height);
  const failed = await responseOf(reader, { ask: 'result', hash: tx.hash });
  assert.equal(failed.tx.status, 'confirmed');
  assert.equal(failed.leaf, JSON.stringify({ code: null, hash: tx.hash, status: 'failed' }));
  assert.equal(failed.auditPath.length, 1);
  const digest = createHash('sha256').update(Buffer.of(0)).update(failed.leaf).digest();
  assert.equal(createHash('sha256').update(Buffer.of(1)).update(digest)
    .update(Buffer.from(failed.auditPath[0], 'hex')).digest('hex'), pair.commitBlock.resultsRoot);
  changeLeaf = true;
  const changed = await responseOf(reader, { ask: 'result', hash: tx.hash });
  assert.deepEqual(changed, { ...failed, leaf: JSON.stringify({ code: null, hash: tx.hash, status: 'confirmed' }) });
  for (const answer of [failed, changed]) {
    assert.deepEqual(verifyFinalResult({ txHash: tx.hash, ...pair, answer }),
      { status: 'not-proven', reason: 'evidence-contradictory' });
  }
});

for (const size of [1, 2, 3, 7]) {
  test('signed result paths follow block order at every index, tree size ' + size, async t => {
    const chain = createProvenChain({ commitResults: true });
    const txs = ['e0', '11', 'da', 'ac', '02', '09', 'ff'].slice(0, size)
      .map((byte, i) => makeNativeTx({ hash: byte.repeat(32), nonce: i + 1 }));
    const height = chain.appendTransactions(txs);
    const { source } = await serveHistory(t, chain);
    const reader = source();
    const pair = await checkedPair(reader, height);
    assert.deepEqual(pair.inclusionBlock.transactions, txs.map(tx => tx.hash));
    for (const [index, { hash }] of txs.entries()) {
      const answer = await responseOf(reader, { ask: 'result', hash });
      assert.equal(answer.leafIndex, index);
      assert.equal(answer.treeSize, size);
      assert.equal(answer.committedIn, height + 1);
      assert.equal(answer.leaf, JSON.stringify({ code: null, hash, status: 'confirmed' }));
      for (const sibling of answer.auditPath) assert.match(sibling, /^[0-9a-f]{64}$/);
      assert.deepEqual(verifyFinalResult({ txHash: hash, ...pair, answer }), { status: 'confirmed' });
    }
  });
}

test('the write one below activation needs no result request', async t => {
  const { finalResultFrom } = PROVEN_NETWORK_RELEASE;
  const chain = createProvenChain({ startHeight: finalResultFrom - 3 });
  const tx = makeStorageTx({ hash: '52'.repeat(32) });
  assert.equal(chain.appendTx(tx), finalResultFrom - 1);
  const { source, calls } = await serveHistory(t, chain);
  const { expected } = prepareWrite(chain, tx);
  const reader = makeReader(chain, undefined, { source: source(), finalResultFrom });
  assert.equal((await readStoredWrite({ ...reader, expected })).state, 'stored');
  assert.ok(calls.some(call => call.message === 'getStorageProof'));
  assert.ok(!calls.some(call => call.message === 'getTransactionProof'));
});
test('proves a network BEFORE activation with a signed, independent checkpoint and a hard block limit', async () => {
  const { createPublicKey, verify } = await import('node:crypto');
  const { createEarlyChain, earlyRelease } = await import('./early-chain.mjs');
  const release = earlyRelease();
  const { testBlockHash } = await import('../helpers/node-transaction-answer.mjs');
  const chain = createEarlyChain();
  const original = createProvenChain();
  assert.equal(PROVEN_NETWORK_RELEASE.finalResultFrom, 120348);
  assert.deepEqual(release, { ...PROVEN_NETWORK_RELEASE, height: 120246, hash: chain.startBlock.hash });
  assert.equal(chain.startBlock.height, release.height);
  assert.notEqual(chain.startBlock.hash, original.startBlock.hash);
  const checkpoint = chain.getBlock(120246);
  assert.equal(JSON.parse(checkpoint.contentBytes).previousHash, testBlockHash(120245));
  assert.equal(sha256Hex(checkpoint.contentBytes), checkpoint.hash);
  assert.equal(checkpoint.signedMessage, `demos-precommit:120246:1:${checkpoint.hash}`);
  assert.equal(chain.validatorRows.length, release.signing.shardSize);
  for (const { identity } of chain.validatorRows) {
    const x = Buffer.from(identity.slice(2), 'hex').toString('base64url');
    const key = createPublicKey({ format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x } });
    assert.ok(verify(null, Buffer.from(checkpoint.signedMessage), key, Buffer.from(checkpoint.signatures[identity], 'hex')));
  }

  // Fill the history through the last legal commitment. Restart by replaying
  // only this run's transactions. Neither refusal may mutate the next proof.
  const restarted = createEarlyChain();
  for (let i = 0; i < 50; i++) {
    const tx = makeNativeTx({ hash: sha256Hex(String(i)), nonce: i + 1 });
    assert.equal(chain.appendTx(tx), 120248 + 2 * i);
    assert.equal(restarted.appendTx(tx), chain.blockOf(tx.hash));
    assert.equal(restarted.appendTx(tx), chain.blockOf(tx.hash));
  }
  assert.equal(chain.head, 120347);
  assert.deepEqual(restarted.blocks, chain.blocks);
  const next = makeStorageTx({ hash: 'ee'.repeat(32) });
  for (const ledger of [chain, restarted]) {
    const root = ledger.currentRoot;
    assert.throws(() => ledger.appendTx(next), /activation/);
    assert.throws(() => ledger.appendFailedTx(next), /activation/);
    assert.equal(ledger.head, 120347);
    assert.equal(ledger.currentRoot, root);
    assert.equal(ledger.hasTx(next.hash), false);
    assert.equal(ledger.getStorageProgram(next.content.to), null);
  }
  assert.equal(original.head, 120347);
  assert.equal(original.appendTx(next), 120348);
  assert.equal(createEarlyChain().head, 120247);
});

test('rejects the entire write when only its commitment would reach activation', () => {
  const chain = createProvenChain({ startHeight: 120345, beforeHeight: 120348 });
  const root = chain.currentRoot;
  const tx = makeStorageTx({ hash: 'ef'.repeat(32) });
  assert.throws(() => chain.appendTx(tx), /activation/);
  assert.equal(chain.head, 120346);
  assert.equal(chain.currentRoot, root);
  assert.equal(chain.getBlock(120347), undefined);
});

test('proves a network BEFORE activation on retry, restart and the next order', async () => {
  const { createEarlyChain, earlyRelease } = await import('./early-chain.mjs');
  const release = earlyRelease();
  const first = createEarlyChain();
  const prior = makeStorageTx({ hash: sha256Hex('early prior'), storageAddress: OTHER_STORAGE_ADDRESS,
    logicalAddress: LOGICAL_ADDRESS.replace('subject', 'other') });
  const vet = makeStorageTx({ hash: sha256Hex('early seller vet'), nonce: 2 });
  const { expected } = prepareWrite(first, vet);
  const read = chain => readStoredWrite({ ...makeReader(chain), expected, finalResultFrom: release.finalResultFrom });
  assert.equal(first.appendTx(prior), 120248);
  assert.equal(first.appendTx(vet), 120250);
  const proof = await read(first);
  assert.equal(proof.state, 'stored');
  assert.equal(proof.reason, 'verified');
  assert.equal(proof.block.height, 120250);
  const restored = createEarlyChain();
  for (const tx of [prior, vet]) restored.appendTx(tx);
  for (const chain of [first, restored]) {
    assert.equal(chain.appendTx(vet), 120250);
    assert.equal(chain.head, 120251);
    assert.deepEqual(await read(chain), proof);
  }
  const next = createEarlyChain();
  assert.equal(next.hasTx(vet.hash), false);
  assert.equal(next.getStorageProgram(vet.content.to), null);
  const fresh = makeStorageTx({ hash: sha256Hex('new order'), nonce: 1 });
  const write = prepareWrite(next, fresh);
  assert.equal(next.appendTx(fresh), 120248);
  assert.equal((await readStoredWrite({
    ...makeReader(next), expected: write.expected, finalResultFrom: release.finalResultFrom,
  })).state, 'stored');
  assert.deepEqual(await read(restored), proof);
});

test('loading the fixture never signs an early checkpoint for an ordinary child', async () => {
  const { default: crypto } = await import('node:crypto');
  const { syncBuiltinESMExports } = await import('node:module');
  const sign = crypto.sign;
  try {
    crypto.sign = () => assert.fail('unexpected signing at import');
    syncBuiltinESMExports();
    await import('./early-chain.mjs?ordinary');
  } finally {
    crypto.sign = sign;
    syncBuiltinESMExports();
  }
});

// Exercise the storage port including both transaction reads, not just the leaf verifier.
async function storageOverHttp(t, chain, edit) {
  const { calls, node, source } = await serveHistory(t, chain, edit);
  async function rpc(message, hash) {
    const response = await fetch(node, { method: 'POST', body: JSON.stringify({
      method: 'nodeCall', params: [{ message, data: { hash } }],
    }) });
    return (await response.json()).response;
  }
  return async (tx, finalResultFrom = PROVEN_NETWORK_RELEASE.finalResultFrom) => {
    calls.length = 0;
    const { expected } = prepareWrite(chain, tx);
    const reader = makeReader(chain, undefined, { source: source(), finalResultFrom, async readTransaction(hash) {
      return { status: await rpc('getTransactionStatus', hash), row: await rpc('getTxByHash', hash) };
    } });
    const answer = await readStoredWrite({ ...reader, expected });
    const messages = calls.map(c => c.message);
    return { answer, messages, requests: messages.filter(m => m === 'getTransactionProof').length };
  };
}

test('B accepts the second Vet write on signed 120350, repeats and restarts read-only', async t => {
  let first;
  for (let restart = 0; restart < 2; restart++) {
    const { chain, tx, height } = recordHistory(true);
    const before = chain.blocks;
    const read = await storageOverHttp(t, chain);
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await read(tx);
      assert.equal(result.answer.state, 'stored');
      assert.equal(result.answer.block.height, height);
      assert.equal(result.requests, 1);
      first ??= result;
      assert.deepEqual(result, first);
      assert.deepEqual(chain.blocks, before);
    }
    const next = makeStorageTx({ hash: '31'.repeat(32), storageAddress: 'stor-' + sha256Hex('next').slice(0, 40), nonce: 3 });
    chain.appendTx(next);
    assert.equal((await read(next)).answer.state, 'stored');
  }
});

test('B asks once per index including unbalanced result trees', async t => {
  for (const size of [1, 2, 3, 7]) {
    const chain = createProvenChain({ commitResults: true });
    const txs = Array.from({ length: size }, (_, i) => makeStorageTx({
      hash: sha256Hex('tx' + i), nonce: i + 1, storageAddress: 'stor-' + sha256Hex('addr' + i).slice(0, 40),
    }));
    const height = chain.appendTransactions(txs);
    const read = await storageOverHttp(t, chain);
    for (const tx of txs) {
      const result = await read(tx, height);
      assert.equal(result.answer.state, 'stored', JSON.stringify(result));
      assert.equal(result.requests, 1);
    }
  }
});

test('B rejects absent or mismatched proofs, then recovers with a fresh answer', async t => {
  const chain = createProvenChain({ commitResults: true });
  const tx = makeStorageTx({ hash: '62'.repeat(32) });
  const other = makeNativeTx({ hash: '32'.repeat(32) });
  const height = chain.appendTransactions([tx, other]);
  let fault;
  const read = await storageOverHttp(t, chain, ({ message }, reply) => {
    if (message === 'getTransactionProof') return fault?.(reply, reply.response);
  });
  for (fault of [
    r => Object.assign(r, { result: 409, response: { error: 'not_yet_committed' } }),
    r => Object.assign(r, { result: 404, response: { error: 'no_result_commitment' } }),
    r => Object.assign(r, { result: 503, response: {} }),
    r => Object.assign(r, chain.handleNodeCall('getTransactionProof', { hash: other.hash })),
    (_, a) => { a.leafIndex++; }, (_, a) => { a.treeSize++; }, (_, a) => { a.blockNumber++; },
    (_, a) => { a.auditPath.pop(); }, (_, a) => { a.auditPath.push(other.hash); },
    (_, a) => { a.leaf = JSON.parse(a.leaf); }, (_, a) => { a.committedIn = String(height + 1); },
    () => 'timeout',
  ]) {
    const result = await read(tx);
    assert.equal(result.answer.state, 'unknown');
    assert.equal(result.requests, 1);
    fault = null;
    assert.equal((await read(tx)).answer.state, 'stored');
  }
});

test('B holds failed and relabelled executions even with a confirmed row and an existing record', async t => {
  const chain = createProvenChain({ commitResults: true });
  chain.appendTx(makeStorageTx({ hash: '61'.repeat(32), data: { earlier: true } }));
  const tx = makeStorageTx({ hash: '62'.repeat(32), nonce: 2 });
  const height = chain.appendFailedTx(tx);
  let mode;
  const read = await storageOverHttp(t, chain, ({ message }, { response }) => {
    if (mode === 'failed row') return;
    if (message === 'getTxByHash') response.status = 'confirmed';
    if (message === 'getTransactionStatus') response.state = 'included';
    if (message === 'getTransactionProof' && mode === 'relabel') response.leaf = response.leaf.replace('failed', 'confirmed');
  });
  for (mode of ['failed row', 'lie', 'relabel']) {
    const result = await read(tx, height);
    assert.equal(result.answer.state, 'unknown', mode);
    if (mode !== 'failed row') assert.equal(result.requests, 1);
  }
});

test('B requires the set at execution and its quorum and root on the child', async t => {
  for (const fault of ['no set', 'no root', 'wrong set', 'short quorum']) {
    const { chain, tx, height } = recordHistory(fault !== 'no root');
    const read = await storageOverHttp(t, chain, ({ message }, { response }) => {
      if (message !== 'getBlockSegment') return;
      const [parent, child] = response.headers.slice(-2);
      if (fault === 'no set') {
        const content = JSON.parse(parent.contentBytes);
        delete content.validator_set_hash;
        parent.contentBytes = JSON.stringify(content);
      }
      if (fault === 'wrong set') child.signatures = Object.fromEntries(Object.values(child.signatures).map((sig, i) => [sha256Hex('wrong' + i), sig]));
      if (fault === 'short quorum') child.signatures = Object.fromEntries(Object.entries(child.signatures).slice(0, 1));
    });
    assert.equal((await read(tx, height)).answer.state, 'unknown', fault);
  }
});

test('B keeps the last-mutation check and the original inactive request sequence', async t => {
  const { chain, tx, height } = recordHistory(true);
  const read = await storageOverHttp(t, chain);
  for (const policy of [height + 1, 'not-active']) {
    const result = await read(tx, policy);
    assert.equal(result.answer.state, 'stored');
    assert.deepEqual(result.messages, ['getTransactionStatus', 'getTxByHash', 'getStorageProof', 'GET', 'getBlockSegment', 'getValidatorSet']);
    assert.equal(result.requests, 0);
  }
  const update = makeStorageTx({ hash: '76'.repeat(32), nonce: 3 });
  update.content.data[1].operation = 'WRITE_STORAGE';
  chain.appendTx(update);
  const result = await read(tx);
  assert.equal(result.requests, 1);
  assert.equal(result.answer.state, 'unknown');
});
