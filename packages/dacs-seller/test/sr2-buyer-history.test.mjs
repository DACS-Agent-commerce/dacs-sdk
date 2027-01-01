import assert from 'node:assert/strict';
import test from 'node:test';

await import('../../../test/wire/privateProfile.mjs');
const { canonicalize, compositeVerificationAddress, contentHash, logicalToStorageProgramName, sha256Hex } = await import('@kynesyslabs/dacs');
const { nodeHistoryPage, nodeInclusionAnswer, nodeStorageAnswer, nodeTransactionAnswer, signedCreateContent } = await import('../../../test/helpers/node-transaction-answer.mjs');
const { buildStorageProgramCreatePayload, deriveStorageAddress } = await import('../src/dacs/wallet-transactions.mjs');
const { buyer, JOB, NOW, seller } = await import('./helpers/protocol-fixture.mjs');
const { liveAdapter, registeredSource, sellerWalletWorld } = await import('./helpers/sr2-live-fixture.mjs');
const { readbackFixture } = await import('./helpers/sr2-readback-fixture.mjs');

const kind = 'CompositeVerificationRecord';
const nextJob = JOB.slice(0, -1) + 'B';

// The buyer signs a CREATE. The node serves normalized content and neither provenance field.
function purchase(world, jobId = JOB) {
  const { pins, transportBinding } = world.wallet.sourceCapability;
  const artifact = { jobId, evaluatedParty: seller.claim, signature: { signer: buyer.claim } };
  const logicalAddress = compositeVerificationAddress(jobId, seller.claim);
  const programName = logicalToStorageProgramName(logicalAddress);
  const storageAddress = deriveStorageAddress(buyer.address, programName, 1);
  const payload = buildStorageProgramCreatePayload({ from: buyer.address, storageAddress, programName,
    logicalAddress, signedListing: artifact, nonce: 1, timestamp: NOW });
  Object.assign(payload.content.data[1].metadata, { artifactKind: kind, contentHash: contentHash(artifact),
    envelopeHash: sha256Hex(canonicalize(artifact)), networkBinding: structuredClone(transportBinding) });
  const content = signedCreateContent({ ...payload.content, network: pins.network, chainIdentity: pins.chainIdentity },
    { addressLast: true, referenceBlock: 1 });
  const hash = sha256Hex(JSON.stringify(content));
  const signed = { content, hash, signature: { type: 'ed25519', data: '0x' + buyer.signBytes(Buffer.from(hash)).toString('hex') } };
  const fixture = readbackFixture({ signedTransaction: signed, respond(_url, init, state) {
    if (!init.body) return;
    const { message, data } = JSON.parse(init.body).params[0];
    if (message !== 'getTransactionHistory') return;
    state.pages.push(data);
    if (state.history === null) throw new Error('test node unavailable');
    return Response.json({ result: 200, response: nodeHistoryPage(state.history, data) });
  } });
  const { state } = fixture;
  state.block.validation_data = { simulated: true };
  state.native = nodeStorageAnswer(signed);
  state.tx = nodeTransactionAnswer(signed);
  state.status = nodeInclusionAnswer(state.tx);
  state.history = [state.tx];
  state.pages = [];
  const source = registeredSource(world, { fixture });
  const open = (options = {}) => liveAdapter(world, source, { ownWriter: seller.claim, ...options });
  const read = (reader, options = {}) => reader.read(logicalAddress, { expectedWriter: buyer.claim, expectedArtifactKind: kind, ...options });
  return { open, read, state, signed, logicalAddress, artifact };
}

test('the seller finds the buyer CREATE and reauthenticates its receipt without a second history scan', async (t) => {
  const w = purchase(await sellerWalletWorld(t)), reader = w.open();
  const { receipt, signedProjection } = await w.read(reader);
  assert.equal(receipt.transactionRef.value, w.signed.hash);
  assert.equal(receipt.writer, buyer.claim);
  assert.deepEqual(signedProjection, w.signed);
  assert.equal(await reader.verifyReceipt({ receipt, signedProjection, logicalAddress: w.logicalAddress,
    expectedWriter: buyer.claim, artifact: w.artifact, artifactKind: kind }), 'valid');
  assert.deepEqual(w.state.pages, [[0, 50], [1, 1], [0, 1]].map(([start, limit]) =>
    ({ address: buyer.address, type: 'storageProgram', start, limit })));
});

test('retries, wallet restart and a later purchase each need their own fresh CREATE', async (t) => {
  const world = await sellerWalletWorld(t);
  const first = purchase(world), reader = first.open();
  const original = await first.read(reader);
  first.state.history = [];
  await assert.rejects(first.read(reader), { code: 'indeterminate', message: /does not hold/ });
  first.state.history = [first.state.tx];
  assert.deepEqual((await first.read(reader)).receipt, original.receipt);
  await world.restart();
  const again = purchase(world), restarted = again.open();
  assert.deepEqual((await again.read(restarted)).receipt, original.receipt);
  const next = purchase(world, nextJob);
  Object.assign(again.state, next.state, { history: [first.state.tx] });
  await assert.rejects(next.read(restarted), { code: 'indeterminate', message: /does not hold/ });
  again.state.history.push(next.state.tx);
  const later = await next.read(restarted);
  assert.notEqual(later.receipt.transactionRef.value, original.receipt.transactionRef.value);
  assert.equal(later.receipt.transactionRef.value, next.signed.hash);
});

test('missing, ambiguous, malformed, unreadable and over-limit histories stay held until a complete unique read', async (t) => {
  const w = purchase(await sellerWalletWorld(t)), reader = w.open(), { state } = w;
  const other = { status: 'failed', hash: sha256Hex('failed write') };
  for (const [history, message] of [
    [[], /does not hold/],
    [[state.tx, { ...state.tx, hash: sha256Hex('second write') }], /another write/],
    [[state.tx, {}], /malformed storage history/],
    [null, /observation unavailable/],
    [[state.tx, ...Array(2000).fill(other)], /over 2000 rows/],
  ]) {
    state.pages = [];
    state.history = history;
    await assert.rejects(w.read(reader), { code: 'indeterminate', message });
    if (history?.length > 2000) {
      assert.equal(state.pages.length, 41);
      assert.deepEqual(state.pages.at(-1), { address: buyer.address, type: 'storageProgram', start: 2000, limit: 1 });
    }
    state.history = [...Array(50).fill(other), state.tx];
    assert.equal((await w.read(reader)).receipt.transactionRef.value, w.signed.hash);
  }
});

test('history cannot repair foreign, damaged, unproven or old evidence', async (t) => {
  const world = await sellerWalletWorld(t);
  for (const [change, code, message] of [
    [s => { s.native.owner = seller.address; }, 'indeterminate', /name.index|native readback/],
    [s => { s.tx.signature.data = '0x' + '00'.repeat(64); }, 'invalid', /writer authorization/],
    [s => { s.tx.attrs = {}; }, 'indeterminate', /cannot be rebuilt/],
    [s => { s.block.content.ordered_transactions = []; }, 'invalid', /inclusion/],
    [s => { s.status = { state: 'not-found' }; }, 'indeterminate', /inclusion/],
    [s => { s.networkInfo = { chainId: 7, forks: { signatureDomain: { activated: true, activationHeight: 0 },
      osDenomination: { activated: true } } }; }, 'invalid', /writer authorization/],
  ]) {
    const w = purchase(world), reader = w.open(), clean = structuredClone(w.state);
    change(w.state);
    await assert.rejects(w.read(reader), { code, message });
    if (w.state.native.owner !== buyer.address) assert.equal(w.state.pages.length, 0);
    Object.assign(w.state, clean);
    assert.equal((await w.read(reader)).receipt.transactionRef.value, w.signed.hash);
  }
});

test('ordinary reads, other jobs, partial provenance and supplied projections never gain a live history fallback', async (t) => {
  const world = await sellerWalletWorld(t), w = purchase(world), reader = w.open();
  for (const [adapter, options] of [
    [w.open({ ownWriter: buyer.claim }), {}],
    [w.open({ ownWriter: undefined }), {}],
    [reader, { expectedArtifactKind: undefined }],
    [reader, { signedProjection: {} }],
    [reader, { isKept: () => true }],
    [reader, { nativeAddress: w.state.native.storageAddress }],
  ]) await assert.rejects(w.read(adapter, options), { code: 'invalid' });
  for (const patch of [{ createdByTx: null }, { interactionTxs: [] }, { createdByTx: w.signed.hash, interactionTxs: [] },
    { data: { ...w.artifact, jobId: nextJob } }, { data: { ...w.artifact, evaluatedParty: buyer.claim } },
    { data: { ...w.artifact, signature: { signer: seller.claim } } }]) {
    w.state.native = nodeStorageAnswer(w.signed, patch);
    await assert.rejects(w.read(reader), { code: 'invalid' });
  }
  w.state.native = nodeStorageAnswer(w.signed);
  const known = await w.read(reader, { signedProjection: w.signed });
  assert.equal(known.receipt.transactionRef.value, w.signed.hash);
  assert.equal(Object.hasOwn(known, 'signedProjection'), false);
  assert.equal(w.state.pages.length, 0);
});
