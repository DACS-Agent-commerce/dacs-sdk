// The public SR-2 receipt reader over the real private adapter and a real registered source transport. Node answers are
// scripted offline; the writer key of the boundary cases is made at test time. Nothing signs, writes or reaches a network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setImmediate as settle } from 'node:timers/promises';
import { canonicalize, contentHash, logicalToStorageProgramName, sha256Hex } from '@kynesyslabs/dacs';
import { createDevnetAgreementTransport, registerHeldTransportFacade } from '../src/wallet/devnet-native-transport.mjs';
import { createDemosSr2Adapter, createInMemoryDemosSr2Journal } from '../src/dacs/demos-sr2-adapter.mjs';
import { deriveStorageAddress } from '../src/dacs/wallet-transactions.mjs';
import { createAuthenticatedReceiptReader } from '../src/dacs/sr2-receipts.mjs';
import { readOnlyBoundary } from './helpers/read-only-boundary.mjs';
import { nodeInclusionAnswer, nodeInclusionForms, nodeStorageAnswer, nodeTransactionAnswer, signedCreateContent, signedFromRecordedCreate, unprovedReferenceBlocks, unreadableInclusions } from '../../../test/helpers/node-transaction-answer.mjs';

const f = JSON.parse(readFileSync(new URL('./fixtures/sr2-public-creates.json', import.meta.url)));
const NOW = 1790000020000;
const OPERATION_MS = 30000;
const READ_MESSAGES = ['storage-program', 'getBlockByNumber', 'searchStoragePrograms', 'getTxByHash', 'getTransactionStatus', 'getNetworkInfo'];
const clone = value => structuredClone(value);
const writerOf = owner => 'did:demos:agent:' + owner.slice(2);
// A node that reports the signatureDomain fork, not active: a bare-hash signature verifies.
const NETWORK_INFO = { forks: { osDenomination: { activationHeight: 0, activated: true, currentHeight: 9 }, signatureDomain: { activationHeight: null, activated: false, currentHeight: 9 } } };
const key = generateKeyPairSync('ed25519');
const testOwner = '0x' + Buffer.from(key.publicKey.export({ format: 'jwk' }).x, 'base64url').toString('hex');
const nativeAddress = index => `stor-${index.toString(16).padStart(40, '0')}`;
// An object whose canonical JSON is exactly `bytes` bytes.
const sized = bytes => ({ TEST: 'x'.repeat(bytes - '{"TEST":""}'.length) });
// A logical address whose storage program name (each ':' encoded as '%3A') is exactly `length` characters.
const logicalNamed = length => 'dacs3:agreement:' + 'A'.repeat(length - 'dacs3%3Aagreement%3A'.length);

// The fixture's CREATE re-made for `logical` holding `artifact`, signed over its bare hash by the test-time writer key.
function signedCreate({ logical = f.logical, artifact = f.artifact } = {}) {
  const content = clone(f.valid.content), op = content.data[1];
  content.from = content.from_ed25519_address = testOwner;
  op.programName = logicalToStorageProgramName(logical);
  op.data = clone(artifact);
  op.metadata = { ...op.metadata, logicalAddress: logical, contentHash: contentHash(artifact), envelopeHash: sha256Hex(canonicalize(artifact)) };
  op.storageAddress = content.to = deriveStorageAddress(testOwner, op.programName, content.nonce, '');
  const hash = sha256Hex(JSON.stringify(content));
  return { hash, content, signature: { type: 'ed25519', data: '0x' + sign(null, Buffer.from(hash, 'utf8'), key.privateKey).toString('hex') } };
}

// A registered source transport over a scripted node. `state` holds every answer and can be changed between reads;
// `calls` lists every request that reached the node.
function world({ projection = clone(f.valid), owner = f.owner, pins = f.pins } = {}) {
  const op = projection.content.data[1];
  const state = {
    tx: nodeTransactionAnswer(projection, { blockNumber: 7 }),
    native: nodeStorageAnswer(projection, { owner }),
    block: { number: 7, status: 'confirmed', hash: 'a'.repeat(64), content: { timestamp: 1790000010, ordered_transactions: [projection.hash] },
      validation_data: { TEST: 'single-node-observation', chainIdentity: f.pins.chainIdentity } },
    networkInfo: NETWORK_INFO,
    // The node's transaction status, when it is not the one of `tx` with its result recorded.
    status: null,
    pages: [[{ storageAddress: op.storageAddress, programName: op.programName }]],
    otherNatives: new Map(),
    nativeBytes: null,
    stall: null,
  };
  const calls = [], stalled = [];
  const nativeAnswer = address => {
    const native = state.otherNatives.get(address) ?? state.native;
    if (state.nativeBytes === null) return native;
    const padding = state.nativeBytes - Buffer.byteLength(JSON.stringify({ ...native, TEST_padding: '' }));
    return { ...native, TEST_padding: 'x'.repeat(padding) };
  };
  const fetchImpl = async (url, options = {}) => {
    const body = options.body ? JSON.parse(options.body) : null, message = body ? body.params[0].message : 'storage-program', data = body?.params[0].data;
    calls.push(message);
    if (message === state.stall) {
      state.stall = null;
      return new Promise(resolve => { stalled.push({ signal: options.signal, resolve }); });
    }
    let value;
    if (!body) value = nativeAnswer(new URL(url).pathname.split('/storage-program/')[1]);
    else if (message === 'getBlockByNumber') value = data.blockNumber === 0 ? { number: 0, status: 'confirmed', hash: pins.chainIdentity, content: {} } : state.block;
    else if (message === 'searchStoragePrograms') value = state.pages[data.options.offset / 50] ?? [];
    else if (message === 'getTxByHash') value = state.tx;
    else if (message === 'getTransactionStatus') value = state.status ?? nodeInclusionAnswer(state.tx);
    else if (message === 'getNetworkInfo') value = state.networkInfo;
    else throw new Error('TEST-unscripted-node-request');
    return new Response(JSON.stringify(body ? { result: 200, response: value } : value), { headers: { 'content-type': 'application/json' } });
  };
  const context = { network: pins.network, endpoint: pins.endpoint, transportAuthority: pins.transportAuthority, connectionId: 'TEST-connection' };
  const source = createDevnetAgreementTransport({ boundary: readOnlyBoundary, expected: pins, now: () => NOW, fetchImpl,
    journal: { get: async () => null, put: async () => { throw new Error('TEST-write-forbidden'); }, entries: async () => [], withWalletLock: (_key, work) => work() },
    transportOwner: { getContext: () => ({ ...context }), acquireConnectionFence: () => ({ context: { ...context }, release() {} }) } });
  const writer = writerOf(owner);
  return { source, state, calls, stalled, projection, op, writer,
    reader: (options = {}) => createAuthenticatedReceiptReader({ rpcUrl: pins.endpoint, sourceCapability: source, now: () => NOW, ...options }),
    adapter: (journal = createInMemoryDemosSr2Journal()) => createDemosSr2Adapter({ rpcUrl: pins.endpoint, sourceCapability: source, journal, now: () => NOW }) };
}

// The same world with richer answers: the transaction in the form it was signed in, and a program that names it.
function richWorld() {
  const w = world();
  w.state.tx = { ...clone(w.projection), status: 'confirmed', blockNumber: 7 };
  Object.assign(w.state.native, { createdByTx: w.projection.hash, interactionTxs: [w.projection.hash] });
  return w;
}

// The source with each listed member recorded, registered the way the client registers a held facade.
function recordingSource(source, log, changes = {}) {
  const recorded = name => (...args) => { log.push({ member: name, options: args.at(-1) }); return (changes[name] ?? source[name])(...args); };
  const recording = Object.freeze({ ...source, ...Object.fromEntries(['readRpc', 'observeBinding', 'rpc', 'binding', 'walletBinding'].map(name => [name, recorded(name)])) });
  registerHeldTransportFacade(recording, source);
  return recording;
}

// The retained wallet record the private adapter keeps for a verified plan of the fixture's CREATE.
function retainedRecord(w) {
  return { planId: 'TEST-retained-plan', scope: canonicalize([new URL(f.pins.endpoint).origin, f.pins.chainIdentity, w.source.transportBinding.bindingId]),
    logicalAddress: f.logical, writer: w.writer, nativeAddress: w.op.storageAddress, payload: { content: clone(w.projection.content) },
    authorizationMessage: w.projection.hash, envelopeHash: w.op.metadata.envelopeHash, hash: w.op.metadata.contentHash, artifactKind: w.op.metadata.artifactKind, stage: 'verified' };
}

const refusal = code => error => error.code === code && /^SR-2 source read refused: /.test(error.message) && !/TEST|byte limit/.test(error.message);

test('the public source reader matches the private adapter on authenticated read fixtures', async () => {
  const cases = [
    ['a signed projection beside richer answers', () => richWorld(), w => ({ expectedWriter: w.writer, signedProjection: w.projection })],
    ['a signed projection', () => world(), w => ({ expectedWriter: w.writer, signedProjection: w.projection })],
    ['a retained wallet record beside richer answers', () => richWorld(), w => ({ expectedWriter: w.writer }), w => [retainedRecord(w)]],
  ];
  for (const [label, make, optionsOf, recordsOf = () => []] of cases) {
    const w = make(), options = optionsOf(w), records = recordsOf(w);
    const expected = await w.adapter(createInMemoryDemosSr2Journal(records)).read(f.logical, options);
    const actual = await w.reader({ journal: { records: () => clone(records) } }).read(f.logical, options);
    assert.equal(actual.status, 'present', label);
    assert.equal(actual.finality, 'not-established', label);
    assert.deepEqual(actual, expected, label);
  }
  const w = world();
  await assert.rejects(w.reader().read(f.logical, { expectedWriter: w.writer }), refusal('invalid'), 'paired-absent provenance needs an independently supplied projection');
  await assert.rejects(w.reader().read(f.logical, { signedProjection: w.projection }), refusal('writer-required'));
});

test('a recorded CREATE signed without a reference block reads back from the recorded node answers, whatever attrs holds', async () => {
  const { reads } = JSON.parse(readFileSync(new URL('../../../test/substrate/fixtures/demos-node-replies/transactions/kit-listing.json', import.meta.url)));
  const program = reads.storageProgram, { network, chainIdentity, pinVersion } = program.metadata.networkBinding, signed = signedFromRecordedCreate(reads.getTxByHash, { network, chainIdentity });
  assert.equal(signed.hash, reads.getTxByHash.hash, 'the recorded CREATE was signed without the field');
  const w = world({ projection: signed, owner: program.owner, pins: { ...f.pins, network, chainIdentity, pinVersion } });
  Object.assign(w.state, { native: program, block: reads.getBlockByNumber, networkInfo: reads.getNetworkInfo, pages: [reads.searchStoragePrograms] });
  for (const attrs of [reads.getTxByHash.attrs, { reference_block: 7 }, undefined]) {
    w.state.tx = { ...reads.getTxByHash, attrs };
    const result = await w.reader().read(program.metadata.logicalAddress, { expectedWriter: w.writer, signedProjection: signed });
    assert.deepEqual(result.artifact, program.data);
  }
});

test('a CREATE reads back when the node returns its reference block in attrs, and is refused when the answer does not prove that value', async () => {
  const { content } = signedCreate(), signed = { content: signedCreateContent(content, { referenceBlock: 5, addressLast: true }) };
  signed.hash = sha256Hex(JSON.stringify(signed.content));
  signed.signature = { type: 'ed25519', data: '0x' + sign(null, Buffer.from(signed.hash, 'utf8'), key.privateKey).toString('hex') };
  const w = world({ projection: signed, owner: testOwner }), served = nodeTransactionAnswer(signed, { blockNumber: 7 });
  const read = reader => reader.read(f.logical, { expectedWriter: w.writer, signedProjection: signed });
  for (const [name, change] of Object.entries(unprovedReferenceBlocks(served, 5))) {
    w.state.tx = { ...served, ...change };
    await assert.rejects(read(w.adapter()), { code: 'invalid' }, `private adapter: ${name}`);
    await assert.rejects(read(w.reader()), refusal('invalid'), `public reader: ${name}`);
  }
  w.state.tx = served;
  assert.equal((await read(w.reader())).receipt.transactionRef.value, signed.hash);
  assert.deepEqual(w.state.tx, nodeTransactionAnswer(signed, { blockNumber: 7 }), 'the answer is not changed');
});

test('each buyer receipt entry accepts the original proof after later signatures', async () => {
  const w = world(), block = w.state.block;
  const options = { expectedWriter: w.writer, signedProjection: w.projection };
  const initial = { ...block.validation_data, round: 2, signatures: { a: 'one', b: 'two' } };
  block.validation_data = clone(initial);
  const { receipt } = await w.adapter().read(f.logical, options);
  const saved = JSON.stringify(receipt);
  const check = async (value, verdict) => {
    const input = { receipt: value, logicalAddress: f.logical, artifact: clone(f.artifact), ...options };
    const reader = w.adapter();
    assert.equal(await reader.verifyReceipt(input), verdict);
    assert.equal((await reader.verifyReceiptDiagnostic(input)).verdict, verdict);
    assert.equal((await reader.verifyOfferedCommitment(input)).verdict, verdict);
    assert.equal(await w.reader().verifyReceipt(input), verdict);
  };
  await check(receipt, 'valid');
  for (const [key, value] of [['c', 'three'], ['d', 'four']]) {
    block.validation_data.signatures[key] = value;
    await check(receipt, 'valid');
    await check(JSON.parse(saved), 'valid');
  }
  const grown = clone(block.validation_data);
  const proof = JSON.parse(Buffer.from(receipt.evidence.value, 'base64url'));
  for (const changed of [
    { ...proof, finalityProofHash: '0'.repeat(64) },
    { ...proof, finalityProofHash: sha256Hex(canonicalize({ ...initial, signatures: {} })) },
    { ...proof, signedTransactionHash: '0'.repeat(64) }, { ...proof, extra: true },
  ]) {
    const value = Buffer.from(canonicalize(changed)).toString('base64url');
    await check({ ...receipt, evidence: { ...receipt.evidence, value } }, 'indeterminate');
  }
  for (const [field, other] of [['number', 8], ['hash', 'b'.repeat(64)]]) {
    const original = block[field];
    block[field] = other;
    await check(receipt, 'indeterminate');
    block[field] = original;
  }
  const fresh = await w.adapter().read(f.logical, options);
  assert.deepEqual(fresh.receipt.blockRef, receipt.blockRef);
  assert.notEqual(fresh.receipt.evidence.value, receipt.evidence.value);
  await check(fresh.receipt, 'valid');
  const extra = Object.fromEntries(Array.from({ length: 63 }, (_, i) => ['extra' + i, 'sig']));
  for (const proof of [
    { ...grown, signatures: { a: 'one', renamed: 'two', c: 'three' } }, { ...grown, signatures: {} },
    { ...grown, signatures: { ...initial.signatures, ...extra } }, { ...grown, extra: true }, { ...grown, round: 3 },
    { ...initial, signatures: { a: 'one' } }, { ...initial, signatures: { a: 'other', b: 'two' } },
    { ...initial, round: 3 }, { ...initial, chainIdentity: 'different' }, { ...initial, extra: true }, {}, null,
  ]) {
    block.validation_data = proof;
    await check(receipt, 'indeterminate');
  }
  block.validation_data = initial;
  await check(receipt, 'valid');
  assert.equal(JSON.stringify(receipt), saved);
});

test('the public receipt verifier preserves valid invalid and indeterminate verdicts', async () => {
  const cases = [
    ['a valid receipt', 'valid', () => {}],
    // A receipt that does not describe the artifact is not authenticated, so it contradicts nothing.
    ['a changed caller receipt', 'indeterminate', (w, input) => { input.receipt = { ...input.receipt, contentHash: 'b'.repeat(64) }; }],
    ['an authenticated CREATE contradiction', 'invalid', (w, input) => { input.artifactKind = 'Listing'; }],
    ['an unconfirmed inclusion', 'indeterminate', w => { w.state.tx.status = 'pending'; }],
    ['a missing inclusion', 'indeterminate', w => { w.state.block.content.ordered_transactions = []; }],
    ['an unreadable signature domain', 'indeterminate', w => { w.state.networkInfo = { forks: {} }; }],
    ['a changed unsigned block', 'indeterminate', w => { w.state.block.hash = 'c'.repeat(64); }],
  ];
  for (const [label, verdict, change] of cases) {
    const w = world();
    const { receipt } = await w.adapter().read(f.logical, { expectedWriter: w.writer, signedProjection: w.projection });
    const input = { receipt, logicalAddress: f.logical, artifact: clone(f.artifact), expectedWriter: w.writer, signedProjection: w.projection };
    change(w, input);
    assert.equal(await w.adapter().verifyReceipt(clone(input)), verdict, `private adapter: ${label}`);
    assert.equal(await w.reader().verifyReceipt(clone(input)), verdict, `public reader: ${label}`);
  }
});

const RESULT_PENDING = { code: 'indeterminate', message: 'the result of the including block is not recorded yet' };
const STATUS_UNREADABLE = { code: 'indeterminate', message: 'the transaction status does not establish its inclusion' };
const inBlock7 = nodeInclusionForms(7);

// An order record whose signed CREATE was handed to the wallet and is not yet read back.
function sentRecord() {
  const w = richWorld();
  const write = journal => w.adapter(journal).write({ logicalAddress: f.logical, artifact: clone(f.artifact), writer: w.writer,
    artifactKind: w.op.metadata.artifactKind, transactionHash: w.projection.hash, receiptContentHash: w.op.metadata.contentHash });
  const stages = async journal => (await journal.records()).map(record => record.stage);
  return { w, write, stages, journal: createInMemoryDemosSr2Journal([{ ...retainedRecord(w), stage: 'authorization-issued' }]) };
}

test('an order record waits until the next block has recorded the result of its block, also after a restart', async () => {
  const { w, write, stages, journal } = sentRecord();
  w.state.status = inBlock7.pending;
  await assert.rejects(write(journal), RESULT_PENDING);
  assert.deepEqual(await stages(journal), ['authorization-issued'], 'the sent record stays as it was');
  const restarted = createInMemoryDemosSr2Journal(await journal.records());
  await assert.rejects(write(restarted), RESULT_PENDING);
  w.state.status = inBlock7.committed;
  assert.equal((await write(restarted)).transactionRef.value, w.projection.hash);
  assert.deepEqual(await stages(restarted), ['verified']);
  assert.deepEqual([...new Set(w.calls)].filter(message => !READ_MESSAGES.includes(message)), [], 'only reads reached the node');
});

test('an order record whose block disappears before its result is recorded is asked for again and counts in the block that includes it next', async () => {
  const { w, write, stages, journal } = sentRecord(), { tx, block } = w.state;
  w.state.status = inBlock7.pending;
  await assert.rejects(write(journal), RESULT_PENDING);
  Object.assign(w.state, { status: { state: 'unknown' }, tx: null, block: null });
  await assert.rejects(write(journal), { code: 'indeterminate', message: 'transaction inclusion is not established' });
  assert.deepEqual(await stages(journal), ['authorization-issued']);
  Object.assign(w.state, { status: null, tx: { ...tx, blockNumber: 9 }, block: { ...block, number: 9 } });
  assert.equal((await write(journal)).blockRef.height, '9');
});

test('an order record and its commitment read are not established by a status whose block numbers do not fit', async () => {
  const cases = { ...unreadableInclusions(7), 'another including block': nodeInclusionAnswer({ blockNumber: 8 }) };
  for (const [label, status] of Object.entries(cases)) {
    const { w, write, stages, journal } = sentRecord();
    w.state.status = status;
    await assert.rejects(write(journal), STATUS_UNREADABLE, label);
    assert.deepEqual(await stages(journal), ['authorization-issued'], label);
    await assert.rejects(w.adapter().read(f.logical, { expectedWriter: w.writer, signedProjection: w.projection }), STATUS_UNREADABLE, label);
  }
});

test('an order record counts at its inclusion on a node that does not report the recorded result', async () => {
  for (const status of inBlock7.withoutResult) {
    const { w, write, stages, journal } = sentRecord();
    w.state.status = status;
    await write(journal);
    assert.deepEqual(await stages(journal), ['verified'], JSON.stringify(status));
  }
});

test('a commitment receipt verifies only once the result of its block is recorded, and is open again when that block disappears', async () => {
  const w = world(), options = { expectedWriter: w.writer, signedProjection: w.projection };
  const { receipt } = await w.adapter().read(f.logical, options);
  const verdicts = () => Promise.all([w.adapter(), w.reader()].map(reader => reader.verifyReceipt({ receipt, logicalAddress: f.logical, artifact: clone(f.artifact), ...options })));
  w.state.status = inBlock7.pending;
  assert.deepEqual(await verdicts(), ['indeterminate', 'indeterminate']);
  await assert.rejects(w.adapter().read(f.logical, options), RESULT_PENDING);
  w.state.status = inBlock7.committed;
  assert.deepEqual(await verdicts(), ['valid', 'valid']);
  w.state.block = null;
  assert.deepEqual(await verdicts(), ['indeterminate', 'indeterminate'], 'the block is gone while the status still names it');
  Object.assign(w.state, { status: { state: 'unknown' }, tx: null });
  assert.deepEqual(await verdicts(), ['indeterminate', 'indeterminate'], 'the transaction is gone too');
});

test('the public source reader refuses an unregistered source and a mismatched endpoint before reading', async () => {
  const w = world();
  let fetches = 0;
  const fetchImpl = async () => { fetches += 1; throw new Error('TEST-generic-fetch'); };
  const raw = { pins: w.source.pins, transportBinding: w.source.transportBinding, readRpc: w.source.readRpc, observeBinding: w.source.observeBinding };
  assert.throws(() => w.reader({ sourceCapability: raw, fetchImpl }), refusal('source-held'));
  assert.throws(() => w.reader({ rpcUrl: 'https://other-rpc.invalid/', fetchImpl }), refusal('offline-only'));
  assert.deepEqual(w.calls, []);
  const log = [];
  const otherChain = async options => ({ ...await w.source.observeBinding(options), chainIdentity: 'e'.repeat(64) });
  const changed = recordingSource(w.source, log, { observeBinding: otherChain });
  await assert.rejects(w.reader({ sourceCapability: changed, fetchImpl }).read(f.logical, { expectedWriter: w.writer, signedProjection: w.projection }), refusal('invalid-chain'));
  assert.deepEqual(log.map(entry => entry.member), ['observeBinding'], 'nothing is read after the binding differs');
  assert.deepEqual(w.calls.filter(message => message !== 'getBlockByNumber'), [], 'only the binding observation reached the node');
  const present = await w.reader({ fetchImpl }).read(f.logical, { expectedWriter: w.writer, signedProjection: w.projection });
  assert.equal(present.status, 'present');
  assert.equal(fetches, 0, 'the generic fetch option never replaces the bound source');
});

test('the public source reader enforces one MiB before decoding and a thirty second operation deadline', async t => {
  const read = w => w.reader().read(f.logical, { expectedWriter: w.writer, signedProjection: w.projection });
  for (const timeoutMs of [0, 10001, 1.5, '10000']) assert.throws(() => world().reader({ timeoutMs }), refusal('invalid'), `timeoutMs ${timeoutMs}`);
  const atLimit = world();
  atLimit.state.nativeBytes = 1048576;
  assert.equal((await read(atLimit)).status, 'present');
  const overLimit = world();
  overLimit.state.nativeBytes = 1048577;
  await assert.rejects(read(overLimit), refusal('source-read-over-limit'));
  assert.ok(!overLimit.calls.includes('getTxByHash'), 'nothing is authenticated from an oversized answer');

  for (const [label, run, outcome] of [
    ['read', w => read(w).then(() => assert.fail('a stalled read resolved'), error => error), error => assert.ok(refusal('source-read-timeout')(error), String(error?.code))],
    ['verifyReceipt', async w => {
      const { receipt } = await w.adapter().read(f.logical, { expectedWriter: w.writer, signedProjection: w.projection });
      w.state.stall = 'getTxByHash';
      return w.reader().verifyReceipt({ receipt, logicalAddress: f.logical, artifact: clone(f.artifact), expectedWriter: w.writer, signedProjection: w.projection });
    }, verdict => assert.equal(verdict, 'indeterminate')],
  ]) {
    const w = world();
    if (label === 'read') w.state.stall = 'searchStoragePrograms';
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let settled = false;
    const pending = run(w).finally(() => { settled = true; });
    while (w.stalled.length === 0 && !settled) await settle();
    assert.equal(w.stalled.length, 1, `${label}: the source stalls`);
    t.mock.timers.tick(OPERATION_MS - 1);
    await settle(); await settle();
    assert.equal(settled, false, `${label}: still waiting before thirty seconds`);
    t.mock.timers.tick(1);
    outcome(await pending);
    t.mock.timers.reset();
    assert.equal(w.stalled[0].signal.aborted, true, `${label}: the stalled request is aborted`);
  }
});

test('a chain identity read that the thirty second deadline ends is refused as a timeout', async t => {
  const w = world(), stalled = [];
  const observeBinding = ({ signal }) => new Promise((_resolve, reject) => {
    stalled.push(signal);
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = w.reader({ sourceCapability: recordingSource(w.source, [], { observeBinding }) })
    .read(f.logical, { expectedWriter: w.writer, signedProjection: w.projection }).then(() => assert.fail('a stalled read resolved'), error => error);
  for (let turn = 0; stalled.length === 0 && turn < 1000; turn += 1) await settle();
  assert.equal(stalled.length, 1, 'the binding observation stalls');
  t.mock.timers.tick(OPERATION_MS);
  const error = await pending;
  assert.ok(refusal('source-read-timeout')(error), String(error?.code));
});

test('the thirty second deadline keeps the authenticated program when only another program of the name is still being read', async t => {
  const w = world(), rows = [{ storageAddress: nativeAddress(5), programName: w.op.programName }, ...w.state.pages[0]];
  // The list answers, then the read of the other program stalls.
  Object.defineProperty(w.state, 'pages', { get() { w.state.stall = 'storage-program'; return [rows]; } });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let settled = false;
  const pending = w.reader().read(f.logical, { expectedWriter: w.writer, signedProjection: w.projection }).finally(() => { settled = true; });
  while (w.stalled.length === 0 && !settled) await settle();
  t.mock.timers.tick(OPERATION_MS - 1);
  await settle(); await settle();
  assert.equal(settled, false, 'still waiting before thirty seconds');
  t.mock.timers.tick(1);
  const present = await pending;
  assert.deepEqual([present.status, present.receipt.nativeAddress], ['present', w.op.storageAddress]);
  assert.equal(w.stalled[0].signal.aborted, true, 'the stalled request is aborted');
  assert.equal(w.calls.filter(message => message === 'storage-program').length, 2, 'nothing is read after the deadline');
});

test('the public source reader refuses unbounded pages records and artifacts', async () => {
  const readOf = (w, options = {}) => w.reader(options).read(f.logical, { expectedWriter: w.writer, signedProjection: w.projection });
  const readWithoutKnown = (w, options = {}) => w.reader(options).read(f.logical, { expectedWriter: w.writer });
  const foreignRow = index => ({ storageAddress: nativeAddress(index), programName: 'TEST-other-program' });

  const oversizedPage = world();
  oversizedPage.state.pages = [Array.from({ length: 51 }, (_, index) => foreignRow(index))];
  await assert.rejects(readWithoutKnown(oversizedPage), refusal('indeterminate'));
  assert.equal((await readOf(oversizedPage)).status, 'present');
  const eightPages = world();
  eightPages.state.pages = Array.from({ length: 8 }, (_, page) => Array.from({ length: 50 }, (_, index) => foreignRow(page * 50 + index)));
  await assert.rejects(readWithoutKnown(eightPages), refusal('source-read-over-limit'));
  assert.equal(eightPages.calls.filter(message => message === 'searchStoragePrograms').length, 8);
  assert.equal((await readOf(eightPages)).status, 'present');

  for (const [label, records] of [['401 retained rows', Array.from({ length: 401 }, (_, index) => ({ planId: `TEST-${index}` }))],
    ['retained rows over one MiB', [{ planId: 'TEST-large', ...sized(1048576) }]]]) {
    const w = world();
    await assert.rejects(readOf(w, { journal: { records: () => records } }), refusal('source-read-over-limit'), label);
    assert.deepEqual(w.calls, [], `${label}: refused before any node call`);
  }

  const atArtifact = world({ projection: signedCreate({ artifact: sized(65536) }), owner: testOwner });
  assert.equal((await readOf(atArtifact)).status, 'present');
  const overArtifact = world({ projection: signedCreate({ artifact: sized(65537) }), owner: testOwner });
  await assert.rejects(readOf(overArtifact), refusal('source-read-over-limit'));
  assert.ok(!overArtifact.calls.includes('getTxByHash'), 'the native artifact is refused before authentication');

  const atName = world({ projection: signedCreate({ logical: logicalNamed(256) }), owner: testOwner });
  assert.equal((await atName.reader().read(logicalNamed(256), { expectedWriter: atName.writer, signedProjection: atName.projection })).status, 'present');
  const overName = world({ projection: signedCreate({ logical: logicalNamed(257) }), owner: testOwner });
  await assert.rejects(overName.reader().read(logicalNamed(257), { expectedWriter: overName.writer, signedProjection: overName.projection }), refusal('source-read-over-limit'));
  assert.deepEqual(overName.calls, []);

  // Each receipt is authentic (the unbounded private adapter reads it), so only the public bound can refuse it.
  const verifyOf = async (w, logical, artifact) => {
    const { receipt } = await w.adapter().read(logical, { expectedWriter: w.writer, signedProjection: w.projection });
    w.calls.length = 0;
    return w.reader().verifyReceipt({ receipt, logicalAddress: logical, artifact, expectedWriter: w.writer, signedProjection: w.projection });
  };
  assert.equal(await verifyOf(atArtifact, f.logical, sized(65536)), 'valid', 'a boundary-sized caller artifact continues to the adapter');
  assert.equal(await verifyOf(atName, logicalNamed(256), clone(f.artifact)), 'valid', 'a boundary-length program name continues to the adapter');
  for (const [label, w, logical, artifact] of [['a caller artifact of 65537 canonical bytes', overArtifact, f.logical, sized(65537)],
    ['a 257-character program name', overName, logicalNamed(257), clone(f.artifact)], ['an array caller artifact', world(), f.logical, []],
    ['a caller artifact that has no canonical form', world(), f.logical, { TEST: 1n }]]) {
    assert.equal(await verifyOf(w, logical, artifact), 'invalid', label);
    assert.deepEqual(w.calls, [], `${label}: no node call`);
  }

  const twoOwned = world();
  const second = { ...clone(twoOwned.state.native), storageAddress: nativeAddress(7) };
  twoOwned.state.otherNatives.set(second.storageAddress, second);
  twoOwned.state.pages = [[...twoOwned.state.pages[0], { storageAddress: second.storageAddress, programName: twoOwned.op.programName }]];
  await assert.rejects(readOf(twoOwned), refusal('indeterminate'));
});

test('the public source reader cannot write through its journal or source capability', async t => {
  const w = world(), log = [], journalCalls = [];
  const journal = { records: () => [], ...Object.fromEntries(['get', 'put', 'withWalletLock'].map(name => [name, () => { journalCalls.push(name); throw new Error('TEST-journal-write'); }])) };
  assert.throws(() => w.reader({ journal: { put() {} } }), refusal('journal-required'), 'a journal is read through records() only');
  const reader = w.reader({ sourceCapability: recordingSource(w.source, log), journal });
  assert.deepEqual(Object.keys(reader).sort(), ['read', 'verifyReceipt']);
  assert.ok(Object.isFrozen(reader));
  const present = await reader.read(f.logical, { expectedWriter: w.writer, signedProjection: w.projection });
  assert.equal(await reader.verifyReceipt({ receipt: present.receipt, logicalAddress: f.logical, artifact: clone(f.artifact), expectedWriter: w.writer, signedProjection: w.projection }), 'valid');
  w.state.native.data = { TEST: 'changed' };
  await assert.rejects(reader.read(f.logical, { expectedWriter: w.writer, signedProjection: w.projection }), refusal('invalid'));
  assert.deepEqual(journalCalls, [], 'the caller journal is only listed');
  assert.deepEqual([...new Set(log.map(entry => entry.member))].sort(), ['observeBinding', 'readRpc'], 'no rpc, binding or wallet member is called');
  assert.ok(w.calls.every(message => READ_MESSAGES.includes(message)), `only reads reach the node: ${[...new Set(w.calls)]}`);
  for (const { member, options } of log) {
    assert.ok(options.signal instanceof AbortSignal, `${member} carries a signal`);
    if (member === 'readRpc') assert.equal(options.maxBytes, 1048576);
    else assert.equal(options.timeoutMs, 10000);
  }

  // Two reads at once: each has its own signals, and the deadline of the stalled one leaves the other untouched.
  const concurrent = world(), concurrentLog = [];
  const concurrentReader = concurrent.reader({ sourceCapability: recordingSource(concurrent.source, concurrentLog) });
  const readNow = () => concurrentReader.read(f.logical, { expectedWriter: concurrent.writer, signedProjection: concurrent.projection });
  concurrent.state.stall = 'searchStoragePrograms';
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let firstSettled = false;
  const first = readNow().then(() => assert.fail('the stalled read resolved'), error => error).finally(() => { firstSettled = true; });
  while (concurrent.stalled.length === 0 && !firstSettled) await settle();
  assert.equal(concurrent.stalled.length, 1, 'the first read stalls');
  const firstSignals = new Set(concurrentLog.map(entry => entry.options.signal));
  const secondRead = await readNow();
  const secondSignals = concurrentLog.map(entry => entry.options.signal).filter(signal => !firstSignals.has(signal));
  assert.equal(secondRead.status, 'present');
  assert.ok(secondSignals.length > 0 && secondSignals.every(signal => !signal.aborted));
  assert.ok([...firstSignals].every(signal => !signal.aborted), 'finishing one read aborts nothing of the other');
  t.mock.timers.tick(OPERATION_MS);
  assert.ok(refusal('source-read-timeout')(await first));
  t.mock.timers.reset();
  assert.ok(secondSignals.every(signal => !signal.aborted), 'the deadline of one read aborts nothing of the other');
});
