import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { verifyFinalResult } from '../../dist/substrate/evidence/finalResult.js';
import { checkHistorySignatures, readHistory } from '../../dist/substrate/evidence/history.js';
import { canonicalize, contentHash, logicalToStorageProgramName, sha256Hex } from '@kynesyslabs/dacs/canonical';
import {
  createDemosSource,
  expectedOwnWrite,
  nodeCanonicalJson,
  provePayment,
  readStoredWrite,
  storageLimits,
} from '@kynesyslabs/dacs/evidence';
import { demosSignedTransactionProofHash } from '@kynesyslabs/dacs/substrate';
import { openVerifiedEnrollmentReader } from '../../packages/dacs-client/src/host/verified-enrollment-reader.mjs';
import { startCliFixtureNode } from '../../packages/dacs-seller/test/helpers/cli-fixture-node.mjs';
import { enrollmentScenario } from '../../packages/dacs-seller/test/helpers/enrollment-signing.mjs';
import { answerEnrollmentProofs, ENROLLMENT_BLOCK_HASH, ENROLLMENT_HEIGHT, TEST_ENROLLMENT_KEY } from '../../packages/dacs-seller/test/helpers/cli-start-world.mjs';
import { ENDPOINT, T0, blockAfterPayments, ok, replayNode, setPurchaseAdmission } from '../../packages/dacs-seller/test/helpers/seller-node-wallet-world.mjs';
import { PROVEN_NETWORK_RELEASE, createProvenChain } from './proven-chain.mjs';
import { paidNetwork } from './whole-purchase-network.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const RELEASE_FIXTURE_URL = pathToFileURL(fileURLToPath(new URL('./seller-release-fixture.mjs', import.meta.url))).href;
const OWNER = '0x' + '12'.repeat(32);
const WRITER = 'did:demos:agent:' + OWNER.slice(2);
const LOGICAL_ADDRESS = 'dacs2:composite:01ARZ3NDEKTSV4RRFFQ69G5FAV:subject';
const STORAGE_ADDRESS = 'stor-' + sha256Hex('TEST-network-install-storage').slice(0, 40);

function broadcastBody(tx) {
  return JSON.stringify({
    method: 'execute',
    params: [{ extra: 'broadcastTx', data: { response: { data: { transaction: tx } } } }],
  });
}

function nodeCallBody(message, data) {
  return JSON.stringify({ method: 'nodeCall', params: [{ message, data }] });
}

async function enrollmentNetwork(t, options) {
  setPurchaseAdmission('testnet-tp1');
  t.after(() => setPurchaseAdmission('held'));
  const node = replayNode();
  (await paidNetwork(t, options)).install(node);
  answerEnrollmentProofs(node);
  const { request, entry } = enrollmentScenario();
  const reader = openVerifiedEnrollmentReader({
    endpoint: ENDPOINT, transportAuthority: 'TEST-enrollment', fetchImpl: node.fetch,
    claim: request.sellerClaim, listingPin: request.listingPin, trustedNode: TEST_ENROLLMENT_KEY.trustedNode,
  });
  t.after(() => reader.close());
  return { node, entry, read: () => reader.entriesFor(request.participantClaim) };
}

test('proof reads pass through replay recording, interception and CLI close on both transports', async t => {
  const { node, close } = startCliFixtureNode(t);
  (await paidNetwork(t)).install(node);
  const blockNumber = node.head;
  node.afterHeadRead = count => assert.equal(count, node.headReads);
  const calls = [
    ['getLastBlockNumber'], ['getBlockByNumber', { blockNumber }], ['getFinalizedHead'],
    ['getBlockSegment', { from: blockNumber, to: blockNumber }], ['getValidatorSet', { blockNumber }],
    ['getStorageProof', { storageAddresses: [STORAGE_ADDRESS] }],
  ];
  for (const fetchImpl of [node.fetch, globalThis.fetch]) {
    const before = node.calls.length;
    for (const args of calls) assert.equal((await fetchImpl(ENDPOINT, { body: nodeCallBody(...args) })).status, 200);
    assert.deepEqual(node.calls.slice(before).map(row => row.body.params[0].message), calls.map(([name]) => name));
    node.reply = () => new Response('held', { status: 503 });
    for (const args of calls) assert.equal((await fetchImpl(ENDPOINT, { body: nodeCallBody(...args) })).status, 503);
    node.reply = null;
  }
  assert.equal(node.headReads, 2);
  close();
  for (const fetchImpl of [node.fetch, globalThis.fetch]) {
    for (const args of calls) await assert.rejects(fetchImpl(ENDPOINT, { body: nodeCallBody(...args) }), /closed/);
    await assert.rejects(fetchImpl(new URL('/storage-program/' + STORAGE_ADDRESS, ENDPOINT), {}), /closed/);
  }
});

test('the signed enrollment and the proven checkpoint belong to one chain on both transports', async t => {
  const { node, entry, read } = await enrollmentNetwork(t);
  assert.deepEqual(await read(), [entry]);
  for (const fetchImpl of [node.fetch, globalThis.fetch]) {
    const call = async (message, data) =>
      (await fetchImpl(ENDPOINT, { method: 'POST', body: nodeCallBody(message, data) })).json();
    const block = blockNumber => call('getBlockByNumber', { blockNumber });
    const enrolled = (await block(ENROLLMENT_HEIGHT)).response;
    assert.equal(enrolled.hash, ENROLLMENT_BLOCK_HASH);
    const start = (await block(PROVEN_NETWORK_RELEASE.height)).response;
    assert.equal(start.number, enrolled.number + 1);
    assert.equal(start.content.previousHash, enrolled.hash);
    assert.equal(start.hash, PROVEN_NETWORK_RELEASE.hash);
    const head = (await call('getLastBlockNumber')).response;
    assert.ok(head >= start.number);
    assert.deepEqual((await call('getFinalizedHead')).response, { number: head, hash: (await block(head)).response.hash });
    assert.notEqual((await block(head + 1)).result, 200);
  }
});

for (const [problem, code] of [['a missing block', 'enrollment_unavailable'], ['a different block hash', 'enrollment_unverified']]) {
  test(`enrollment refuses ${problem} and recovers when the held block returns`, async t => {
    const { node, read, entry } = await enrollmentNetwork(t);
    node.reply = ({ body }) => {
      const call = body.params[0];
      if (call.message !== 'getBlockByNumber' || call.data.blockNumber !== ENROLLMENT_HEIGHT) return;
      return Response.json(ok(code === 'enrollment_unavailable' ? null : { number: ENROLLMENT_HEIGHT, hash: 'f'.repeat(64) }));
    };
    await assert.rejects(read(), { code });
    node.reply = null;
    assert.deepEqual(await read(), [entry]);
  });
}

test('confirmation and broadcast use the signed reference and the same head as block reads', async t => {
  const node = replayNode();
  (await paidNetwork(t)).install(node);
  const post = async body => (await node.fetch(ENDPOINT, { method: 'POST', body })).json();
  const head = async () => (await post(nodeCallBody('getLastBlockNumber'))).response;
  const reference = await head();
  const tx = { hash: 'ab'.repeat(32), content: { type: 'native', nonce: 1, reference_block: reference } };
  const confirmation = await post(JSON.stringify({ method: 'execute', params: [{ extra: 'confirmTx', data: tx }] }));
  assert.equal(confirmation.response.data.reference_block, reference);
  assert.deepEqual(confirmation.response.data.transaction, tx);
  const { extra } = await post(broadcastBody(tx));
  const { blockNumber } = (await post(nodeCallBody('getTransactionStatus', { hash: tx.hash }))).response;
  assert.equal(extra.confirmationBlock, blockNumber);
  assert.equal(extra.lastBlockNumber, await head());
  assert.equal(node.head, await head());
  const block = (await post(nodeCallBody('getBlockByNumber', { blockNumber }))).response;
  assert.equal(block.hash, node.blockHash(blockNumber));
  assert.deepEqual(block.content.ordered_transactions, [tx.hash]);
});

test('the replay head and enrollment block keep their history across new writes', async t => {
  const node = replayNode();
  const read = async height => {
    const body = nodeCallBody('getBlockByNumber', { blockNumber: height });
    return (await (await node.fetch(ENDPOINT, { method: 'POST', body })).json()).response;
  };
  const initial = await read(node.head);
  const enrolled = await read(ENROLLMENT_HEIGHT);
  (await paidNetwork(t)).install(node);
  const tx = { hash: 'bc'.repeat(32), content: { type: 'native', nonce: 1 } };
  await node.fetch(ENDPOINT, { method: 'POST', body: broadcastBody(tx) });
  for (const prior of [initial, enrolled]) assert.deepEqual(await read(prior.number), prior);
});

test('seller-release-fixture exposes the synthetic chain start block and signing rules', () => {
  const code = `
    import { register } from 'node:module';
    register(${JSON.stringify(RELEASE_FIXTURE_URL)}, { parentURL: import.meta.url, data: { omit: null } });
    const { RELEASE_BLOCKS } = await import('@kynesyslabs/dacs/evidence');
    process.stdout.write(JSON.stringify(RELEASE_BLOCKS));
  `;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: REPO_ROOT, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const blocks = JSON.parse(run.stdout);
  assert.deepEqual(blocks, [PROVEN_NETWORK_RELEASE]);
  const fresh = createProvenChain();
  assert.equal(blocks[0].height, fresh.startBlock.height);
  assert.equal(blocks[0].hash, fresh.startBlock.hash);
  assert.deepEqual(blocks[0].signing, fresh.signing);
});

function transactions() {
  const programName = logicalToStorageProgramName(LOGICAL_ADDRESS);
  const data = { overallDecision: 'pass', signature: { signer: WRITER, value: 'test' } };
  const recordTx = {
    hash: 'aa'.repeat(32),
    content: {
      type: 'storageProgram',
      from: OWNER,
      to: STORAGE_ADDRESS,
      amount: '0',
      nonce: 1,
      timestamp: T0,
      transaction_fee: { network_fee: '1000000000', rpc_fee: '0', additional_fee: '0', rpc_address: null },
      data: ['storageProgram', {
        operation: 'CREATE_STORAGE_PROGRAM',
        programName,
        storageAddress: STORAGE_ADDRESS,
        encoding: 'json',
        acl: { mode: 'public' },
        storageLocation: 'onchain',
        data,
      }],
    },
    signature: { type: 'ed25519', data: '0x' + '00'.repeat(64) },
  };
  const paymentTx = {
    hash: 'cc'.repeat(32),
    content: {
      type: 'native',
      from: OWNER,
      to: '0x' + '34'.repeat(32),
      amount: '1000000000',
      nonce: 2,
      timestamp: T0,
      transaction_fee: { network_fee: '1000000000', rpc_fee: '0', additional_fee: '0', rpc_address: null },
      data: ['native', { nativeOperation: 'send', args: ['0x' + '34'.repeat(32), '1000000000'] }],
    },
    signature: { type: 'ed25519', data: '0x' + '00'.repeat(64) },
  };

  return { recordTx, paymentTx };
}

function rpc(node) {
  return async (message, data) =>
    (await (await node.fetch(ENDPOINT, { method: 'POST', body: nodeCallBody(message, data) })).json()).response;
}

function prepareRead(recordTx) {
  const { programName, data } = recordTx.content.data[1];
  const trust = {
    chain: { genesisHash: PROVEN_NETWORK_RELEASE.genesisHash },
    checkpoint: { height: PROVEN_NETWORK_RELEASE.height, hash: PROVEN_NETWORK_RELEASE.hash },
    signing: PROVEN_NETWORK_RELEASE.signing,
  };
  const signedTransactionHash = demosSignedTransactionProofHash(recordTx);
  const valueHash = sha256Hex(nodeCanonicalJson(data));
  const journal = {
    kind: 'immutable',
    stage: 'broadcast-intent',
    generation: 1,
    writeId: 'local',
    operation: 'create',
    logicalName: LOGICAL_ADDRESS,
    owner: OWNER,
    programName,
    nativeAddress: recordTx.content.to,
    valueHash,
    nonce: recordTx.content.nonce,
    txRef: recordTx.hash,
    signedTransactionHash,
    updatedAt: T0,
  };
  const expected = expectedOwnWrite(journal, { chain: trust.chain, kind: 'vet-receipt' });
  const read = node => {
    const fetchJson = rpc(node);
    return readStoredWrite({
      expected,
      start: trust,
      source: createDemosSource({ node: ENDPOINT, limits: storageLimits(0), fetchImpl: node.fetch }),
      clock: () => ({ evaluatedAtMs: T0, clockUncertaintyMs: 0 }),
      maxFutureSkewMs: 0,
      finalResultFrom: 'not-active',
      async readTransaction(hash) {
        return {
          status: await fetchJson('getTransactionStatus', { hash }),
          row: await fetchJson('getTxByHash', { hash }),
        };
      },
    });
  };
  return { read, trust };
}

test('whole-purchase-network serves proven blocks, storage proofs and payment inclusion for broadcast writes', async t => {
  const node = replayNode();
  const network = await paidNetwork(t);
  network.install(node);

  const { recordTx, paymentTx } = transactions();
  const { programName, data } = recordTx.content.data[1];
  const { read, trust } = prepareRead(recordTx);
  assert.equal((await node.fetch(ENDPOINT, { method: 'POST', body: broadcastBody(recordTx) })).status, 200);
  assert.equal((await node.fetch(ENDPOINT, { method: 'POST', body: broadcastBody(paymentTx) })).status, 200);

  const fetchJson = rpc(node);
  const recordStatus = await fetchJson('getTransactionStatus', { hash: recordTx.hash });
  const recordRow = await fetchJson('getTxByHash', { hash: recordTx.hash });
  assert.equal(demosSignedTransactionProofHash(recordRow), demosSignedTransactionProofHash(recordTx));
  const paymentStatus = await fetchJson('getTransactionStatus', { hash: paymentTx.hash });

  // The seller can only deliver between its completed checks and the current
  // clock reading. Both are T0 in this world, including after several writes.
  for (const { blockNumber } of [recordStatus, paymentStatus]) {
    const block = await fetchJson('getBlockByNumber', { blockNumber });
    assert.equal(block.content.timestamp * 1000, T0);
  }

  const answer = await read(node);
  assert.equal(answer.state, 'stored');
  assert.equal(answer.reason, 'verified');
  assert.equal(answer.block.height, recordStatus.blockNumber);
  assert.equal(recordStatus.resultCommittedInBlock, recordStatus.blockNumber + 1);
  assert.equal(contentHash(data), contentHash(recordTx.content.data[1].data));

  const paid = await provePayment({
    start: trust,
    txHash: paymentTx.hash,
    blockNumber: paymentStatus.blockNumber,
    read: async (from, count) => {
      const seg = await fetchJson('getBlockSegment', { from, to: from + count - 1 });
      const validators = await fetchJson('getValidatorSet', { blockNumber: from });
      return { blocks: seg.headers, validatorLists: [validators.validators] };
    },
  });
  assert.equal(paid.state, 'listed');
  assert.equal(paid.block.height, paymentStatus.blockNumber);

  // Confirm existing globalThis.fetch behaviors remain intact.
  const identity = await globalThis.fetch(ENDPOINT, { method: 'POST', body: nodeCallBody('getChainIdentity', {}) });
  assert.equal(identity.status, 404);
  const search = await globalThis.fetch(ENDPOINT, {
    method: 'POST',
    body: nodeCallBody('searchStoragePrograms', { query: 'dacs2%3Acomposite', options: { exactMatch: false } }),
  });
  assert.deepEqual((await search.json()).response, [{ programName, storageAddress: STORAGE_ADDRESS }]);
  assert.equal(typeof canonicalize(answer), 'string');
});

test('the installed reader holds on explicit replay responses and recovers on an honest read', async t => {
  const node = replayNode();
  (await paidNetwork(t)).install(node);
  const { recordTx } = transactions();
  const { read } = prepareRead(recordTx);
  await node.fetch(ENDPOINT, { body: broadcastBody(recordTx) });
  const { hash } = recordTx;
  const row = await rpc(node)('getTxByHash', { hash });
  const status = await rpc(node)('getTransactionStatus', { hash });
  const head = node.head;
  for (const [message, response] of [
    ['getTxByHash', { ...row, status: 'failed' }],
    ['getTxByHash', { ...row, content: null }],
    ['getTxByHash', { ...row, signature: { ...row.signature, data: '0x' + '11'.repeat(64) } }],
    ['getTransactionStatus', { ...status, resultCommittedInBlock: null, checkedThroughBlock: status.blockNumber }],
  ]) {
    node.reply = ({ body }) => body?.params[0].message === message ? Response.json(ok(response)) : undefined;
    assert.deepEqual(await rpc(node)(message, { hash }), response);
    for (let i = 0; i < 2; i++) assert.equal((await read(node)).state, 'unknown');
    node.reply = null;
    assert.equal((await read(node)).state, 'stored');
  }
  node.reply = () => Response.json(ok(row), { status: 503 });
  assert.equal((await node.fetch(ENDPOINT, { body: nodeCallBody('getTxByHash', { hash }) })).status, 503);
  assert.equal(node.head, head);
  assert.equal(node.broadcasts.length, 1);
});

function persistentNetwork(t, network) {
  const dir = mkdtempSync(join(tmpdir(), 'proven-replay-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return () => {
    const node = replayNode(join(dir, 'ledger.json'));
    network.install(node);
    return node;
  };
}

function otherCreate(tx) {
  const other = structuredClone(tx);
  const address = 'stor-' + sha256Hex('another cell').slice(0, 40);
  other.content.to = other.content.data[1].storageAddress = address;
  other.content.data[1].data.overallDecision = 'fail';
  return other;
}

const broadcast = (node, tx) => node.fetch(ENDPOINT, { method: 'POST', body: broadcastBody(tx) });

test('the replay ledger rebuilds signed result proofs after restart and the next write', async t => {
  const restart = persistentNetwork(t, await paidNetwork(t, { commitResults: true }));
  const { recordTx } = transactions();
  const next = otherCreate(recordTx);
  next.hash = 'bb'.repeat(32);
  next.content.nonce = 2;
  const initial = restart();
  await broadcast(initial, recordTx);
  const before = await rpc(initial)('getTransactionProof', { hash: recordTx.hash });
  const resumed = restart();
  await broadcast(resumed, recordTx);
  assert.equal(resumed.head, initial.head);
  await broadcast(resumed, next);
  assert.equal(resumed.head, 120351);
  const restored = restart();
  const read = rpc(restored);
  const { headers } = await read('getBlockSegment', { from: PROVEN_NETWORK_RELEASE.height, to: restored.head });
  const { validators } = await read('getValidatorSet', { blockNumber: PROVEN_NETWORK_RELEASE.height });
  assert.equal(headers[0].hash, PROVEN_NETWORK_RELEASE.hash);
  const history = readHistory(headers, [validators]);
  await checkHistorySignatures(history, PROVEN_NETWORK_RELEASE.signing);
  for (const [tx, height] of [[recordTx, 120348], [next, 120350]]) {
    const answer = await read('getTransactionProof', { hash: tx.hash });
    if (tx === recordTx) assert.deepEqual(answer, before);
    assert.deepEqual(answer.tx, await read('getTxByHash', { hash: tx.hash }));
    assert.equal(answer.blockNumber, height);
    assert.equal(answer.committedIn, height + 1);
    const [inclusionBlock, commitBlock] = history.blocks.slice(height - PROVEN_NETWORK_RELEASE.height);
    assert.deepEqual(verifyFinalResult({ txHash: tx.hash, inclusionBlock, commitBlock, answer }), { status: 'confirmed' });
  }
  assert.equal(restored.head, resumed.head);
  assert.equal(restored.applied.size, 2);
});

test('replay restores only applied bytes across refusal, lost reply, retry and the next write', async t => {
  const restart = persistentNetwork(t, await paidNetwork(t));
  const { recordTx, paymentTx } = transactions();
  const other = otherCreate(recordTx);
  const { read } = prepareRead(recordTx);
  const rejected = prepareRead(other);
  const first = restart();
  await broadcast(first, recordTx);
  const head = first.head;
  const block = first.blockHash(head);
  const node = restart();
  assert.equal((await read(node)).state, 'stored');
  assert.equal(node.head, head);
  assert.equal(node.blockHash(head), block);
  for (const throws of [false, true]) {
    node.reply = ({ body }) => {
      if (body?.params[0].extra !== 'broadcastTx') return;
      if (throws) throw new Error('not applied');
      return Response.json({ result: 400, response: 'refused' });
    };
    if (throws) await assert.rejects(broadcast(node, other), /not applied/);
    else assert.equal((await (await broadcast(node, other)).json()).result, 400);
    node.reply = null;
    assert.equal(node.head, head);
    assert.deepEqual(node.applied.get(other.hash), recordTx);
    assert.equal((await rejected.read(node)).state, 'unknown');
    assert.equal(node.provenChain.getStorageProgram(other.content.to), null);
  }
  await assert.rejects(broadcast(node, other), /inconsistent/);
  assert.deepEqual(node.applied.get(recordTx.hash), recordTx);
  await broadcast(node, recordTx);
  assert.equal(node.head, head);
  node.reply = ({ body }) => {
    const tx = body.params[0].data.response.data.transaction;
    node.applied.set(tx.hash, tx);
    node.save();
    throw new Error('lost after apply');
  };
  await assert.rejects(broadcast(node, paymentTx), /lost after apply/);
  node.reply = null;
  assert.ok(node.head > head);
  const restored = restart();
  assert.equal(restored.head, node.head);
  assert.equal(restored.blockHash(node.head), node.blockHash(node.head));
  await broadcast(restored, paymentTx);
  assert.equal(restored.head, node.head);
  assert.equal((await rejected.read(restored)).state, 'unknown');
  assert.equal((await read(restored)).state, 'stored');
  const next = { ...other, hash: 'dd'.repeat(32) };
  next.content.nonce = 3;
  const nextRead = prepareRead(next);
  await broadcast(restored, next);
  assert.equal((await nextRead.read(restored)).state, 'stored');
  assert.equal((await read(restored)).state, 'stored');
});

test('a refused replay hash cannot prove the request after another broadcast', async t => {
  const restart = persistentNetwork(t, await paidNetwork(t));
  const { recordTx, paymentTx } = transactions();
  const other = otherCreate(recordTx);
  const { read } = prepareRead(other);
  await broadcast(restart(), recordTx);
  const node = restart();
  node.reply = () => Response.json({ result: 400, response: 'refused' });
  assert.equal((await (await broadcast(node, other)).json()).result, 400);
  node.reply = null;
  await broadcast(node, paymentTx);
  assert.equal((await read(node)).state, 'unknown');
  assert.equal((await rpc(node)('getStorageProof', { storageAddresses: [other.content.to] })).proofs[0].record, null);
  assert.equal((await node.fetch(new URL('/storage-program/' + other.content.to, ENDPOINT), {})).status, 404);
});

test('history, point reads and inclusion use the execution block across replay and the purchase mapping', async t => {
  const restart = persistentNetwork(t, await paidNetwork(t));
  const { recordTx } = transactions();
  const next = otherCreate(recordTx);
  next.hash = 'bb'.repeat(32);
  next.content.nonce = 2;
  const node = restart();
  const heights = new Map();
  for (const tx of [recordTx, next]) {
    const reply = await (await broadcast(node, tx)).json();
    heights.set(tx.hash, reply.extra.confirmationBlock);
  }
  for (const ledger of [node, restart()]) {
    // transferReads installs this fallback after network.install in purchaseWorld.
    ledger.blockOf = blockAfterPayments;
    const fetchJson = rpc(ledger);
    for (const [start, tx] of [next, recordTx].entries()) {
      const { hash } = tx;
      const blockNumber = heights.get(hash);
      const page = await fetchJson('getTransactionHistory', { type: 'storageProgram', address: OWNER, start, limit: 1 });
      assert.deepEqual(page, [await fetchJson('getTxByHash', { hash })]);
      assert.equal(page[0].blockNumber, blockNumber);
      assert.equal(ledger.blockOf(tx), blockNumber);
      assert.equal((await fetchJson('getTransactionStatus', { hash })).blockNumber, blockNumber);
      const block = await fetchJson('getBlockByNumber', { blockNumber });
      assert.deepEqual(block.content.ordered_transactions, [hash]);
      assert.equal(block.hash, ledger.blockHash(blockNumber));
      assert.deepEqual(ledger.provenChain.blocks.filter(b => JSON.parse(b.contentBytes).ordered_transactions.includes(hash))
        .map(b => b.number), [blockNumber]);
    }
  }
});

test('a conflicting CREATE is refused without replacing the first proof, inline value or history', async t => {
  const restart = persistentNetwork(t, await paidNetwork(t));
  const { recordTx } = transactions();
  const conflict = structuredClone(recordTx);
  conflict.hash = 'bb'.repeat(32);
  conflict.content.nonce = 2;
  conflict.content.data[1].data.overallDecision = 'fail';
  const original = prepareRead(recordTx);
  const replacement = prepareRead(conflict);
  const first = restart();
  await broadcast(first, recordTx);
  const head = first.head;
  const root = first.provenChain.currentRoot;
  for (let i = 0; i < 2; i++) {
    const node = i ? restart() : first;
    const fetchJson = rpc(node);
    for (const tx of [conflict, otherCreate(conflict)]) {
      if (tx !== conflict) tx.content.data[0] = 'unrelated';
      assert.equal((await (await broadcast(node, tx)).json()).result, 400);
      assert.equal(node.applied.has(tx.hash), false);
    }
    assert.equal(node.head, head);
    assert.equal(node.provenChain.currentRoot, root);
    assert.equal((await replacement.read(node)).state, 'unknown');
    assert.equal((await original.read(node)).state, 'stored');
    const proof = await fetchJson('getStorageProof', { storageAddresses: [STORAGE_ADDRESS, otherCreate(conflict).content.to] });
    assert.equal(proof.proofs[0].record.createdByTx, recordTx.hash);
    assert.equal(proof.proofs[0].record.lastModifiedByTx, recordTx.hash);
    assert.equal(proof.proofs[1].record, null);
    const inline = await node.fetch(new URL('/storage-program/' + STORAGE_ADDRESS, ENDPOINT), {});
    assert.deepEqual((await inline.json()).data, recordTx.content.data[1].data);
    const history = await fetchJson('getTransactionHistory', { type: 'storageProgram', address: OWNER, start: 0, limit: 10 });
    assert.deepEqual(history.map(row => row.hash), [recordTx.hash]);
  }
  const next = otherCreate(recordTx);
  next.hash = 'dd'.repeat(32);
  next.content.nonce = 2;
  const prepared = prepareRead(next);
  const node = restart();
  await broadcast(node, next);
  assert.equal((await prepared.read(node)).state, 'stored');
  assert.equal((await original.read(node)).state, 'stored');
});

test('overlapping CREATE requests can apply only one body', async t => {
  const node = replayNode();
  (await paidNetwork(t)).install(node);
  const { recordTx } = transactions();
  const conflict = structuredClone(recordTx);
  conflict.hash = 'bb'.repeat(32);
  conflict.content.data[1].data.overallDecision = 'fail';
  const results = await Promise.all([recordTx, conflict].map(async tx => (await (await broadcast(node, tx)).json()).result));
  assert.deepEqual(results, [200, 400]);
  assert.deepEqual([...node.applied.values()], [recordTx]);
  assert.equal(node.broadcasts.length, 2);
});

for (const repeatName of [false, true]) {
  test('prefix search after a WRITE_STORAGE that ' + (repeatName ? 'repeats' : 'omits') + ' the name', async t => {
    const restart = persistentNetwork(t, await paidNetwork(t));
    let node = restart();
    const { recordTx } = transactions();
    const { programName } = recordTx.content.data[1];
    const update = structuredClone(recordTx);
    update.hash = 'bb'.repeat(32);
    update.content.nonce++;
    const op = update.content.data[1];
    op.operation = 'WRITE_STORAGE';
    op.data.overallDecision = 'fail';
    if (!repeatName) delete op.programName;
    const search = async expected => {
      const body = nodeCallBody('searchStoragePrograms', { query: 'dacs2%3Acomposite', options: { exactMatch: false } });
      for (const fetch of [globalThis.fetch, node.fetch]) {
        const reply = await fetch(ENDPOINT, { method: 'POST', body });
        assert.deepEqual((await reply.json()).response, expected);
      }
    };
    const first = { programName, storageAddress: STORAGE_ADDRESS };
    for (const tx of [recordTx, update, update]) assert.equal((await (await broadcast(node, tx)).json()).result, 200);
    await search([first]);
    node = restart();
    await search([first]);
    const next = otherCreate(recordTx);
    next.hash = 'dd'.repeat(32);
    next.content.nonce = 3;
    const name = logicalToStorageProgramName(LOGICAL_ADDRESS.replace('subject', 'next'));
    next.content.data[1].programName = name;
    assert.equal((await (await broadcast(node, next)).json()).result, 200);
    await search([first, { programName: name, storageAddress: next.content.to }]);
  });
}

test('prefix search excludes a failed create restored from the replay log', async t => {
  const { recordTx } = transactions();
  const node = replayNode();
  recordTx.content.data[1].storageAddress = otherCreate(recordTx).content.to;
  node.applied.set(recordTx.hash, recordTx);
  (await paidNetwork(t)).install(node);
  const body = nodeCallBody('searchStoragePrograms', { query: 'dacs2%3Acomposite', options: { exactMatch: false } });
  const reply = await globalThis.fetch(ENDPOINT, { method: 'POST', body });
  assert.deepEqual((await reply.json()).response, []);
});

for (const status of [201, 503]) {
  test('scripted HTTP ' + status + ' survives confirmation, broadcast retry and history reads', async t => {
    const restart = persistentNetwork(t, await paidNetwork(t));
    const { recordTx } = transactions();
    let node = restart();
    assert.equal((await (await broadcast(node, recordTx)).json()).result, 200);
    const next = otherCreate(recordTx);
    next.hash = 'dd'.repeat(32);
    next.content.nonce = 2;
    const scripted = async (body, payload) => {
      const expected = Response.json(payload, { status, headers: { 'x-script': 'unchanged' } });
      node.reply = () => expected;
      const response = await node.fetch(ENDPOINT, { method: 'POST', body });
      assert.equal(response.status, status);
      assert.equal(response.headers.get('x-script'), 'unchanged');
      assert.deepEqual(await response.json(), payload);
    };
    for (let attempt = 0; attempt < 2; attempt++) {
      next.content.reference_block = node.head;
      const confirm = JSON.stringify({ method: 'execute', params: [{ extra: 'confirmTx', data: next }] });
      await scripted(confirm, ok({ data: { valid: true, reference_block: 11 } }));
      await scripted(broadcastBody(recordTx), { ...ok(null), extra: { hash: recordTx.hash, confirmationBlock: 12, lastBlockNumber: 13 } });
      for (const blockNumber of [1, ENROLLMENT_HEIGHT]) {
        await scripted(nodeCallBody('getBlockByNumber', { blockNumber }),
          ok({ content: { ordered_transactions: [recordTx.hash] } }));
      }
      assert.equal(node.applied.size, 1);
      if (!attempt) node = restart();
    }
    node.reply = null;
    const { extra } = await (await broadcast(node, next)).json();
    assert.equal(extra.confirmationBlock, node.provenChain.blockOf(next.hash));
    assert.equal(extra.lastBlockNumber, node.head);
    assert.equal(node.applied.size, 2);
  });
}

test('proves a network BEFORE activation with freshly signed enrollment on the checkpoint parent', async t => {
  const { EARLY_ENROLLMENT, earlyRelease } = await import('./early-chain.mjs');
  const release = earlyRelease();
  const { entryFor } = await import('../../packages/dacs-seller/test/helpers/enrollment-signing.mjs');
  const { node, entry, read } = await enrollmentNetwork(t, { early: true });
  assert.equal(node.head, 120247);
  const enrolled = entryFor(entry.claim, 'registry row 41 at block 120245');
  assert.deepEqual(await read(), [enrolled]);
  assert.deepEqual(await read(), [enrolled]);
  for (const fetchImpl of [node.fetch, globalThis.fetch]) {
    const block = async blockNumber => (await (await fetchImpl(ENDPOINT, {
      method: 'POST', body: nodeCallBody('getBlockByNumber', { blockNumber }),
    })).json()).response;
    const parent = await block(120245);
    assert.deepEqual({ height: parent.number, blockHash: parent.hash }, EARLY_ENROLLMENT);
    const checkpoint = await block(120246);
    assert.equal(checkpoint.content.previousHash, parent.hash);
    assert.equal(checkpoint.hash, release.hash);
    assert.equal(Object.keys(checkpoint.validation_data.signatures).length, 4);
    assert.notEqual((await block(ENROLLMENT_HEIGHT))?.hash, ENROLLMENT_BLOCK_HASH);
  }
});
