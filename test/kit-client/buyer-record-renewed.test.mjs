// The buyer's own check step over a really signed chain. Only the block numbers move: no test waits, and no clock decides the reach.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
// The world puts the private test profile in place first. Every module of the product is loaded after it.
const { world } = await import('./buyer-step-world.mjs');
const { canonicalize, compositeVerificationAddress, contentHash, logicalToStorageProgramName, sha256Hex } = await import('@kynesyslabs/dacs');
const { createDemosSource, storageLimits } = await import('@kynesyslabs/dacs/evidence');
const { nodeHistoryPage, signedCreateContent, signedTransaction } = await import('../helpers/node-transaction-answer.mjs');
const { createProvenChain, PROVEN_NETWORK_SIGNING } = await import('./proven-chain.mjs');
const { readOnlyBoundary } = await import('../../packages/dacs-client/test/helpers/read-only-boundary.mjs');
const client = path => import('../../packages/dacs-client/src/' + path);
const { deriveStorageAddress } = await client('dacs/wallet-transactions.mjs');
const { createDevnetAgreementTransport } = await client('wallet/devnet-native-transport.mjs');
const { recordPorts } = await client('host/two-sided-composition.mjs');
const { provenRecords } = await client('host/purchase-checks.mjs');
const { RECHECK, WITHDRAWN } = await client('dacs/negotiation-view.mjs');

const { pins, valid } = JSON.parse(readFileSync(new URL('../../packages/dacs-client/test/fixtures/sr2-public-creates.json', import.meta.url)));
const info = { forks: { osDenomination: { activationHeight: 0, activated: true, currentHeight: 9 },
  signatureDomain: { activationHeight: null, activated: false, currentHeight: 9 } } };
const skew = 60_000;

// `gap`: how many blocks lie between the buyer's own record and the seller's.
async function talk(t, { gap = 0, fixed = false } = {}) {
  const chain = createProvenChain({ genesisHash: pins.chainIdentity, startHeight: 1 });
  const node = { down: false, walks: [], onWalk() {} }, lane = {}, written = new Map(), sent = [];
  const grow = height => { while (chain.head < height) chain.appendCommit(); };
  const served = chain.createFetch(async (_url, init) => {
    const { message, data } = JSON.parse(init.body).params[0];
    const found = () => [...written.values()].filter(({ op }) => op.programName === data.query && !data.options.offset)
      .map(({ op: { programName, storageAddress } }) => ({ programName, storageAddress }));
    // As the node lists them: the writer's own storage transactions, the newest first.
    const history = () => nodeHistoryPage(sent.filter(({ from }) => from === data.address).map(({ hash }) => chain.getTxByHash(hash)), data);
    const answer = { getNetworkInfo: () => info, searchStoragePrograms: found, getTransactionHistory: history }[message];
    assert.ok(answer, message);
    return Response.json({ result: 200, response: answer() });
  });
  async function fetchImpl(url, init) {
    if (node.down) throw new Error('TEST-offline');
    const call = init?.body && JSON.parse(init.body).params[0];
    if (call?.message === 'getBlockSegment' && call.data.to > call.data.from) {
      node.walks.push(call.data.from);
      node.onWalk(call.data.from);
    }
    return served(url, init);
  }
  const append = tx => { sent.unshift({ from: tx.content.from, hash: tx.hash }); return chain.appendTx(tx); };
  const headTime = () => JSON.parse(chain.getBlock(chain.head).contentBytes).timestamp * 1000;
  const context = { network: pins.network, endpoint: pins.endpoint, transportAuthority: pins.transportAuthority, connectionId: 'TEST-connection' };
  const journal = { get: async () => lane.row, put: () => assert.fail('write'), entries: async () => [], withWalletLock: (_, run) => run() };
  const sourceCapability = createDevnetAgreementTransport({ boundary: readOnlyBoundary, expected: pins, now: headTime, fetchImpl, journal,
    transportOwner: { getContext: () => context, acquireConnectionFence: () => ({ context, release() {} }) } });
  t.after(() => sourceCapability.close());
  const start = { chain: { genesisHash: pins.chainIdentity }, signing: PROVEN_NETWORK_SIGNING, checkpoint: { height: chain.startBlock.height, hash: chain.startBlock.hash } };
  // A new process keeps the saved starts of the purchase store and nothing else.
  const open = w => {
    const ports = recordPorts({ db: w.db, operationFor: () => w.get(), now: headTime, start, maxFutureSkewMs: skew, finalResultFrom: 'not-active',
      walletAgreement: { sourceCapability, rpcUrl: pins.endpoint, journal }, clock: () => ({ now: headTime(), uncertainty: 0 }),
      source: createDemosSource({ node: pins.endpoint, limits: storageLimits(skew), fetchImpl }) });
    return { ...ports, proven: provenRecords(ports.records, ports.proofFor) };
  };
  // Writes a record of the check world as its party's own signed CREATE, and answers with the receipt that the product reads back.
  async function receiptFor(record, w) {
    if (!written.has(contentHash(record))) {
      const own = record.signature.signer === w.buyer.claim, writer = own ? w.buyer : w.seller;
      if (!own) grow(chain.head + gap);
      const logicalAddress = compositeVerificationAddress(record.jobId, record.evaluatedParty);
      const content = signedCreateContent({ ...structuredClone(valid.content), from: writer.address, nonce: 1 }, { referenceBlock: 1, addressLast: own });
      const op = content.data[1];
      op.programName = logicalToStorageProgramName(logicalAddress);
      op.storageAddress = content.to = deriveStorageAddress(writer.address, op.programName, content.nonce);
      op.data = record;
      Object.assign(op.metadata, { logicalAddress, artifactKind: 'CompositeVerificationRecord', contentHash: contentHash(record), envelopeHash: sha256Hex(canonicalize(record)) });
      const signed = signedTransaction(content, writer.signHex);
      if (own) lane.row = { approved: { logicalAddress }, hash: signed.hash, signedTransaction: signed, nonce: content.nonce };
      written.set(contentHash(record), { height: append(signed), own, op, content, writer });
    }
    return (await (await open(w).records.fetch(record.jobId)).receiptOf(record)).receipt;
  }
  const w = await world(t, { receiptFor });
  if (!fixed) w.patch({ listing: { ...w.get().state.protocol.listing, pricing: { kind: 'negotiable' } } });
  const restart = () => { const { proven } = open(w); w.fetchRecords = (job, pending) => proven.fetch(job, pending); w.gone = (...asked) => proven.gone(...asked); };
  // The writer changes its own record. The CREATE stays in its block, but the network no longer holds that record.
  const replace = side => {
    const { op, content, writer } = [...written.values()].find(({ own }) => own === (side === 'own'));
    const update = { operation: 'WRITE_STORAGE', storageAddress: op.storageAddress, programName: op.programName, encoding: 'json', data: { replaced: true }, metadata: op.metadata };
    append(signedTransaction({ ...content, nonce: 2, data: ['storageProgram', update] }, writer.signHex));
  };
  restart();
  const heights = Object.fromEntries([...written.values()].map(({ height, own }) => [own ? 'own' : 'peer', height]));
  const f = { chain, node, w, restart, replace, heights, saved: 0,
    // The proof reads the state one block below the tip and is anchored at the tip.
    reach: height => grow(height),
    yes: () => w.step(() => { f.saved++; return true; }) };
  return f;
}
const recheck = { code: 'recheck', message: RECHECK }, withdrawn = { code: 'withdrawn', message: WITHDRAWN };

test('inside the reach a talk and a fixed price are both proven as before', async t => {
  for (const fixed of [false, true]) {
    const f = await talk(t, { fixed });
    assert.equal(await f.yes(), true);
    f.reach(f.heights.own + 255);
    assert.equal(await f.yes(), true);
    assert.equal(f.saved, 2);
  }
});

test('outside the reach both checks of a talk are proven anew before the yes, after 45 and 120 minutes of blocks', async t => {
  const f = await talk(t);
  for (const distance of [256, 270, 720]) {
    f.reach(f.heights.peer + distance);
    f.node.walks.length = 0;
    assert.equal(await f.yes(), true, String(distance));
    assert.ok(f.node.walks.length > 0);
  }
  assert.equal(f.saved, 3);
  // The same step stands before the payment of a talk, while its price waits for the approval and after it.
  for (const [from, to] of [['agreement_pending', 'awaiting_approval'], ['awaiting_approval', 'approved']]) {
    f.w.ops.transition(f.w.id, from, to, { event: 'TEST' });
    f.reach(f.chain.head + 20);
    assert.equal(await f.yes(), true, to);
    f.node.down = true;
    await assert.rejects(f.yes(), recheck);
    f.node.down = false;
    assert.equal(f.w.get().status, to);
  }
  assert.equal(f.saved, 5);
});

test('a two-sided fixed price does not re-prove records outside lookback reach', async t => {
  const f = await talk(t, { fixed: true });
  f.reach(f.heights.peer + 200);
  assert.equal(await f.yes(), true);
  f.reach(f.heights.peer + 720);
  await assert.rejects(f.yes(), { code: 'vet_not_passed' });
  assert.deepEqual([f.saved, f.w.get().status], [1, 'agreement_pending']);
});

test('with only the own record outside the reach, that one is proven anew too', async t => {
  const f = await talk(t, { gap: 100 });
  f.reach(f.heights.own + 300);
  assert.ok(f.chain.head - f.heights.peer < 256);
  // The own record's earlier walk cannot be read. The seller's record alone does not carry the yes.
  f.node.onWalk = from => { if (from < f.heights.own) throw new Error('TEST-offline'); };
  await assert.rejects(f.yes(), recheck);
  assert.equal(f.saved, 0);
  f.node.onWalk = () => {};
  assert.equal(await f.yes(), true);
  assert.equal(f.saved, 1);
});

test('a stop between the new proof and the yes saves nothing, and the next start proves both anew', async t => {
  const f = await talk(t);
  f.reach(f.heights.peer + 720);
  await assert.rejects(f.w.step(() => { throw new Error('TEST-stopped'); }), /TEST-stopped/);
  assert.equal(f.saved, 0);
  f.restart();
  f.node.down = true;
  await assert.rejects(f.yes(), recheck);
  f.node.down = false;
  f.node.walks.length = 0;
  assert.equal(await f.yes(), true);
  assert.ok(f.node.walks.length > 0);
  assert.equal(f.saved, 1);
  // The start below both records is kept as long as the talk is open.
  assert.equal(f.w.db.prepare('SELECT count(*) AS n FROM checked_record_starts').get().n, 1);
});

test('a record that its writer replaced is told as gone for good, and only while the network can prove it', async t => {
  for (const side of ['own', 'peer']) {
    const f = await talk(t);
    assert.equal(await f.yes(), true);
    f.replace(side);
    f.reach(f.heights.peer + 300);
    f.node.down = true;
    await assert.rejects(f.yes(), recheck, side);
    f.node.down = false;
    for (let tries = 0; tries < 2; tries++) await assert.rejects(f.yes(), withdrawn, side);
    f.restart();
    await assert.rejects(f.yes(), withdrawn, side);
    assert.equal(f.saved, 1, side);
  }
});

test('a fixed price with a replaced record is refused as before', async t => {
  const f = await talk(t, { fixed: true });
  assert.equal(await f.yes(), true);
  f.replace('peer');
  await assert.rejects(f.yes(), { code: 'vet_not_passed' });
  assert.equal(f.saved, 1);
});
