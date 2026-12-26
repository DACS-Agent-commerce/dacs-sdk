// The test node's answers to the two reads the production Agreement readback makes after a CREATE: the exact-name page and a
// block above zero. Each is checked against one answer recorded from the public testnet node (helpers/tp1-node-recorded-reads.json);
// only the world's own values (its applied transactions, the requested number and its clock) replace recorded ones.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { agreementRequest, T0, world } from './helpers/tp1-node-fixture.mjs';
import { finalizedWorld } from './helpers/finalized-node-world.mjs';

const { createDemosSr2WalletBridge } = await import('../src/dacs/demos-sr2-wallet-bridge.mjs');

const fileText = readFileSync(new URL('./helpers/tp1-node-recorded-reads.json', import.meta.url), 'utf8');
const file = JSON.parse(fileText);
const [pageRead, blockRead] = file.reads;
const recordedPage = JSON.parse(pageRead.rawAnswer), recordedBlock = JSON.parse(blockRead.rawAnswer);
const chainIdentity = TP1_APPROVED_IDENTITY_RECORD.chainIdentity;

// The paths where the key sets or value types of `actual` and `recorded` differ. Array elements are compared with the recorded
// first element only when both arrays are non-empty; null is its own type.
const kind = value => value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
function sameShape(actual, recorded, path = '$') {
  if (kind(actual) !== kind(recorded)) return [path];
  if (kind(actual) === 'array') return actual.length && recorded.length ? actual.flatMap(item => sameShape(item, recorded[0], `${path}[]`)) : [];
  if (kind(actual) !== 'object') return [];
  return [...new Set([...Object.keys(actual), ...Object.keys(recorded)])]
    .flatMap(key => Object.hasOwn(actual, key) && Object.hasOwn(recorded, key) ? sameShape(actual[key], recorded[key], `${path}.${key}`) : [`${path}.${key}`]);
}

// Sends the recorded request of `read` to the node as the owner does, with `changes` merged into its `data`.
async function ask(node, read, changes) {
  const request = JSON.parse(read.request);
  Object.assign(request.params[0].data, changes);
  const response = await node.fetch('https://rpc.example.invalid/', { method: 'POST', body: JSON.stringify(request), headers: { 'content-type': 'application/json' } });
  return response.json();
}

// A world whose node has applied the wallet's signed storage CREATE of one Agreement.
async function appliedAgreement(t) {
  const w = await world(t);
  await w.session.wallet.request(await agreementRequest(w));
  const created = [...w.node.applied.values()].filter(tx => tx.content.data?.[0] === 'storageProgram');
  assert.equal(created.length, 1, 'the node applied one storage CREATE');
  return { w, programName: created[0].content.data[1].programName, to: created[0].content.to, hash: created[0].hash };
}

// Reads the wallet's applied CREATE back through the source transport, which ends the wallet's wait on it.
async function readBackIncluded(w, hash) {
  const read = await w.session.transport.binding({ phase: 'readback', address: w.session.wallet.getPublicAccount().address, hash });
  assert.equal(read.disposition, 'included', JSON.stringify(read));
}

// The production Agreement anchor and readback over the test node, with no answer replaced by the test.
async function productionReadback(t) {
  const w = await finalizedWorld(t);
  await w.build();
  assert.equal(w.node.intercept, null);
  const raw = (await agreementRequest(w, { complete: true })).params[0];
  const bridge = createDemosSr2WalletBridge({ rpcUrl: w.owner.local.endpoint, network: w.session.wallet.getWriteProfile().network,
    journal: w.journal, sourceCapability: w.session.transport, walletFactory: w.session.walletFactory, fetchImpl: w.node.fetch, now: w.clock.now });
  const anchored = await bridge.anchor({ writer: raw.owner, artifactKind: 'Agreement', logicalAddress: raw.logicalAddress, artifact: raw.transaction.content.data[1].data });
  const read = await bridge.read(raw.logicalAddress, { expectedWriter: raw.owner, expectedArtifactKind: 'Agreement' });
  const calls = message => w.node.calls.map(row => row.body?.params?.[0]).filter(call => call?.message === message);
  return { anchored, read, calls };
}

test('the evidence file names the ruled testnet node, a UTC time, the exact request and the raw answer of each of the two reads and nothing else', () => {
  assert.deepEqual(Object.keys(file), ['node', 'network', 'reads']);
  assert.equal(file.node, 'https://node3.demos.sh/');
  assert.equal(file.network, 'testnet');
  assert.deepEqual(file.reads.map(read => read.message), ['searchStoragePrograms', 'getBlockByNumber']);
  for (const read of file.reads) {
    assert.deepEqual(Object.keys(read), ['message', 'recordedAt', 'httpStatus', 'request', 'rawAnswer']);
    assert.match(read.recordedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    assert.equal(read.httpStatus, 200);
    const request = JSON.parse(read.request);
    assert.deepEqual(Object.keys(request), ['method', 'params']);
    assert.equal(request.method, 'nodeCall');
    assert.equal(request.params.length, 1);
    assert.deepEqual(Object.keys(request.params[0]).sort(), ['data', 'message']);
    assert.equal(request.params[0].message, read.message);
    assert.equal(JSON.parse(read.rawAnswer).result, 200);
  }
  // The exact recorded request bodies: the exact-name query with its paging options, and the block number above zero.
  assert.deepEqual(JSON.parse(pageRead.request), { method: 'nodeCall', params: [{ message: 'searchStoragePrograms',
    data: { query: 'dacs3%3Acommit%3A01M5Y3MEF9CHTJS67KDBTMB140', options: { exactMatch: true, limit: 50, offset: 0 } } }] });
  assert.deepEqual(JSON.parse(blockRead.request), { method: 'nodeCall', params: [{ message: 'getBlockByNumber', data: { blockNumber: 1 } }] });
  assert.ok(Buffer.byteLength(fileText) < 64 * 1024);
});

test('the test node\'s exact-name page has the key set and value types of the recorded testnet page', async t => {
  const { w, programName } = await appliedAgreement(t);
  const answer = await ask(w.node, pageRead, { query: programName });
  assert.equal(answer.response.length, 1);
  assert.deepEqual(sameShape(answer, recordedPage), []);
});

test('the exact-name page lists the applied programs of that name and honours offset and limit', async t => {
  const { w, programName, to, hash } = await appliedAgreement(t);
  const options = paging => ({ ...JSON.parse(pageRead.request).params[0].data.options, ...paging });
  const row = storageAddress => ({ ...recordedPage.response[0], programName, storageAddress });
  assert.deepEqual((await ask(w.node, pageRead, { query: programName })).response, [row(to)]);
  assert.deepEqual((await ask(w.node, pageRead, { query: programName, options: options({ offset: 1 }) })).response, []);
  assert.deepEqual(await ask(w.node, pageRead, { query: 'dacs3%3Aagreement%3ATEST-no-such-job' }), { ...recordedPage, response: [] });
  assert.deepEqual((await ask(w.node, pageRead, { query: programName, options: options({ limit: 1, offset: 0 }) })).response, [row(to)]);
  // A second signed CREATE of the same name at the next nonce. The wallet refuses it while the first awaits its readback, so the
  // first is read back included first.
  await readBackIncluded(w, hash);
  await w.session.wallet.request(await agreementRequest(w));
  const created = [...w.node.applied.values()].filter(tx => tx.content.data?.[0] === 'storageProgram');
  assert.equal(created.length, 2, 'the node applied a second storage CREATE');
  assert.deepEqual(created.map(tx => tx.content.data[1].programName), [programName, programName]);
  const second = created[1].content.to;
  assert.notEqual(second, to);
  assert.deepEqual((await ask(w.node, pageRead, { query: programName })).response, [row(to), row(second)]);
  assert.deepEqual((await ask(w.node, pageRead, { query: programName, options: options({ limit: 1, offset: 0 }) })).response, [row(to)]);
  assert.deepEqual((await ask(w.node, pageRead, { query: programName, options: options({ limit: 1, offset: 1 }) })).response, [row(second)]);
});

test('the test node refuses a name search that was not recorded', async t => {
  const w = await world(t);
  const options = JSON.parse(pageRead.request).params[0].data.options;
  for (const changes of [{ options: { ...options, exactMatch: false } }, { options: undefined }, { options: { ...options, limit: 0 } },
    { options: { ...options, limit: 1.5 } }, { options: { ...options, offset: -1 } }, { query: undefined }, { query: 5 }]) {
    await assert.rejects(ask(w.node, pageRead, changes), { message: 'TEST-unscripted-node-read:searchStoragePrograms' }, JSON.stringify(changes));
  }
  // A search with no data is refused by the same name, not by a destructuring error.
  for (const data of [null, undefined, {}]) {
    const body = JSON.stringify({ method: 'nodeCall', params: [{ message: 'searchStoragePrograms', data }] });
    await assert.rejects(w.node.fetch('https://rpc.example.invalid/', { method: 'POST', body, headers: { 'content-type': 'application/json' } }),
      { message: 'TEST-unscripted-node-read:searchStoragePrograms' }, String(JSON.stringify(data)));
  }
});

test('the test node\'s block above zero has the key set and value types of the recorded testnet block and lists the applied transactions', async t => {
  const { w, hash } = await appliedAgreement(t);
  const answer = await ask(w.node, blockRead, { blockNumber: 1 });
  assert.deepEqual(sameShape(answer, recordedBlock), []);
  assert.deepEqual(answer.response.content.ordered_transactions, [hash]);
  assert.ok(Object.keys(answer.response.validation_data).length > 0);
  // One timestamp rule for the recording and the test node: a whole number of seconds above zero; the test node's is at or after T0.
  for (const timestamp of [recordedBlock.response.content.timestamp, answer.response.content.timestamp]) assert.ok(Number.isSafeInteger(timestamp) && timestamp > 0);
  assert.ok(answer.response.content.timestamp * 1000 >= T0);
});

test('a block above zero has its own hash and names the block before it, and block zero is unchanged', async t => {
  const w = await world(t);
  const { response } = await ask(w.node, blockRead, { blockNumber: 5 });
  const before = (await ask(w.node, blockRead, { blockNumber: 4 })).response, one = (await ask(w.node, blockRead, { blockNumber: 1 })).response;
  assert.deepEqual([response.number, response.status, response.content.previousHash], [5, 'confirmed', before.hash]);
  assert.deepEqual([one.hash, one.content.previousHash], ['b'.repeat(64), chainIdentity]);
  assert.equal(new Set([one.hash, before.hash, before.content.previousHash, response.hash]).size, 4, 'each block has its own hash');
  assert.equal(response.content.timestamp, Math.floor(T0 / 1000));
  // Every requested number other than 0 gets the recorded block envelope; the test node does not judge the number.
  assert.equal((await ask(w.node, blockRead, { blockNumber: '1' })).response.number, '1');
  assert.deepEqual(await ask(w.node, blockRead, { blockNumber: 0 }),
    { result: 200, response: { number: 0, status: 'confirmed', hash: chainIdentity, content: {} }, require_reply: false, extra: null });
});

test('the production Agreement readback returns present over the test node with no hand-written answer', async t => {
  const { anchored, read, calls } = await productionReadback(t);
  assert.equal(anchored.status, 'native-read-visible', JSON.stringify(anchored));
  assert.equal(read.status, 'present', JSON.stringify(read));
  assert.ok(calls('searchStoragePrograms').length >= 1);
  assert.ok(calls('getBlockByNumber').some(call => call.data.blockNumber >= 1));
});

test('the recorded requests carry the message and option keys the production readback sends', async t => {
  const { calls } = await productionReadback(t);
  const recordedSearch = JSON.parse(pageRead.request).params[0].data, recordedBlockData = JSON.parse(blockRead.request).params[0].data;
  const search = calls('searchStoragePrograms')[0].data, block = calls('getBlockByNumber').find(call => call.data.blockNumber >= 1).data;
  assert.deepEqual(search.options, recordedSearch.options);
  assert.deepEqual(Object.keys(search), Object.keys(recordedSearch));
  assert.deepEqual(Object.keys(block), Object.keys(recordedBlockData));
});

test('the shape comparison refuses a missing key, an extra key and a changed value type', () => {
  const missing = structuredClone(recordedBlock), extra = structuredClone(recordedBlock), changed = structuredClone(recordedBlock);
  delete missing.response.proposer;
  extra.response.content.TEST = 1;
  changed.response.hash = 5;
  assert.deepEqual(sameShape(recordedBlock, recordedBlock), []);
  assert.deepEqual(sameShape(missing, recordedBlock), ['$.response.proposer']);
  assert.deepEqual(sameShape(extra, recordedBlock), ['$.response.content.TEST']);
  assert.deepEqual(sameShape(changed, recordedBlock), ['$.response.hash']);
});
