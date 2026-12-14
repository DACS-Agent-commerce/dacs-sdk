// The commitment receipt reader authenticates the seller's exact offered commitment tuple afresh on every call:
// through the real buyer chain readback and SR-2 adapter, over the real pinned source transport, against a scripted
// TEST node (no network, chain or funds). The two wire rows use the wire's own continuation check through the client.
import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, contentHash, decodeDemosAnchorReceiptProof, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS as PATHS } from '@kynesyslabs/dacs/wire';
import { world, purchase, party, PUBLIC_ENDPOINT, JOB } from './helpers/wire-client-fixture.mjs';
import { committedPurchase } from './helpers/wire-committed-purchase.mjs';
// Loaded once the fixture installed the admission hook: their static imports would otherwise load client modules before it.
const { committedRequests, competingWrite, PAYMENT_RECHECK, recordPreparations, requestMembers, sellerFlow } = await import('./helpers/stored-request-flows.mjs');
const { bodyFor, nonce } = await import('./helpers/stored-request-fixture.mjs');
const { anchoredTupleMembers } = await import('../src/dacs/continuation-evidence.mjs');
import { BUYER, COMMITMENT_ADDRESS, FIRST_OBSERVATION_MS, INACTIVE_DOMAIN, LISTING, commitmentFixtureNode, PINS, retainedPurchase, SELLER, signedCreate, signedRecord } from './helpers/commitment-fixture-node.mjs';

const { createBuyerChainReadback } = await import('../src/dacs/buyer-chain-readback.mjs');
const { createCommitmentReceiptReader } = await import('../src/dacs/commitment-receipt-reader.mjs');
const { createDemosSr2Adapter, createInMemoryDemosSr2Journal, isDemosSr2Contradiction } = await import('../src/dacs/demos-sr2-adapter.mjs');

const CHAIN = Object.freeze({ chainIdentity: PINS.chainIdentity, substrate: 'demos' });
const FULL_CHECK = ['storage', 'getTxByHash', 'getNetworkInfo', 'getBlockByNumber'];
const ONE_DAY_MS = 86_400_000;

// A node, its offered tuple and a reader built from the retained purchase. `clock` drives readback and reader.
async function readerWorld({ node: given, purchase: purchaseFor = retainedPurchase } = {}) {
  const node = given ?? await commitmentFixtureNode();
  const offered = await node.offer();
  const clock = { now: FIRST_OBSERVATION_MS };
  const now = () => clock.now;
  const chainReadback = createBuyerChainReadback({ sourceCapability: node.sourceCapability, now });
  const reader = createCommitmentReceiptReader({ chainReadback, sourceCapability: node.sourceCapability, purchase: purchaseFor(node.projection), now });
  return { node, offered, clock, chainReadback, reader };
}
// The tuple with `change` applied to a copy.
const altered = (offered, change) => { const copy = structuredClone(offered); change(copy); return copy; };
// Sets a receipt's observation time in both places it states it: its own field and its encoded proof.
const observedAt = (receipt, value) => {
  const proof = decodeDemosAnchorReceiptProof(receipt);
  proof.nativeRead.observedAt = value;
  receipt.observedAt = value;
  receipt.evidence.value = Buffer.from(canonicalize(proof)).toString('base64url');
};
const causeChain = (error) => { const chain = []; for (let at = error; at instanceof Error && chain.length < 6; at = at.cause) chain.push(at); return chain; };

// The wire's continuation check, reached through a committed purchase's signed payment request.
async function wireScenario(t, readCommitmentReceipt) {
  const { createContinuationEvidence } = await import('../src/dacs/continuation-evidence.mjs');
  const made = await committedPurchase({ jobId: JOB, publicEndpoint: PUBLIC_ENDPOINT });
  const w = await world(t, { pin: made.pin, agreementHash: made.agreementHash, readCommitmentReceipt });
  const p = await purchase(t, w, { signedListing: made.listing, protocolPatch: { stage: 'seller-committed', agreement: { artifact: made.agreement, hash: made.agreementHash }, commitment: made.summaryWithBytes } });
  const evidence = createContinuationEvidence({ readCommitment: async () => { throw new Error('TEST no readback expected'); }, keep: async () => {} });
  const auth = w.createSellerWireAuthentication({ ...w.options, evidence: () => evidence(p.get()) });
  const body = { transportIdentity: { jobId: JOB } };
  return { w, pay: () => auth.request(PATHS.payments, body, JSON.stringify(body)) };
}
const refusedBeforeSigning = async (s, expected) => {
  const signed = s.w.state.signs.length;
  await assert.rejects(s.pay(), (error) => { for (const [key, value] of Object.entries(expected)) assert.equal(error[key], value, key); return true; });
  assert.equal(s.w.state.signs.length, signed, 'the session signer was called');
};

test('regression coverage: without the receipt reader nothing continues (commitment_reader_required)', async (t) => {
  await refusedBeforeSigning(await wireScenario(t, null), { code: 'commitment_reader_required' });
});

test('the production reader answers valid for the same offered receipt on two direct calls with the clock advanced between them against unchanged chain facts', async () => {
  const r = await readerWorld();
  r.clock.now = FIRST_OBSERVATION_MS + 60_000;
  assert.equal(await r.reader(r.offered, CHAIN), 'valid');
  assert.deepEqual(r.node.sites(), FULL_CHECK);
  assert.equal(r.node.trace[r.node.trace.indexOf('storage') + 1], 'binding', 'the chain identity is observed after the native read');
  r.node.trace.length = 0;
  r.clock.now += ONE_DAY_MS;
  assert.equal(await r.reader(r.offered, CHAIN), 'valid');
  assert.deepEqual(r.node.sites(), FULL_CHECK, 'the second call reads the chain again');
});

test('regression coverage: invalid is continuation_commitment_invalid and indeterminate is commitment_unverified 503', async (t) => {
  const { validReceipt } = await import('./helpers/wire-client-fixture.mjs');
  const answering = (verdict) => Object.assign(async () => verdict, { chainIdentity: validReceipt.chainIdentity });
  await refusedBeforeSigning(await wireScenario(t, answering('invalid')), { code: 'continuation_commitment_invalid' });
  await refusedBeforeSigning(await wireScenario(t, answering('indeterminate')), { code: 'commitment_unverified', status: 503 });
});

test('the reader\'s chainIdentity comes from the source capability; regression coverage: a reader whose chainIdentity differs from the binding is refused', async (t) => {
  const r = await readerWorld();
  const own = Object.getOwnPropertyDescriptor(r.reader, 'chainIdentity');
  assert.deepEqual({ value: own.value, writable: own.writable, configurable: own.configurable }, { value: r.node.sourceCapability.pins.chainIdentity, writable: false, configurable: false });
  // The wire's binding names the approved TP-1 chain; this reader's source is pinned to another.
  await refusedBeforeSigning(await wireScenario(t, r.reader), { code: 'commitment_reader_chain_mismatch' });
  assert.deepEqual(r.node.trace, [], 'the wire refuses the reader before calling it');
});

test('each independently altered receipt time, block, native address, transaction reference, record hash, writer or chain is refused at its own direct reader or adapter check', async (t) => {
  const r = await readerWorld();
  const otherAddress = `stor-${'9'.repeat(40)}`, otherHash = 'c'.repeat(64);
  const block = r.offered.anchorReceipt.blockRef;
  const cases = [
    ['a malformed receipt time', (o) => { o.anchorReceipt.observedAt = 'TEST-time'; }, []],
    ['a receipt time before the containing block', (o) => { observedAt(o.anchorReceipt, block.timestamp - 1); }, FULL_CHECK],
    ['another block hash', (o) => { o.anchorReceipt.blockRef.id = 'b'.repeat(64); }, FULL_CHECK],
    ['another block height', (o) => { o.anchorReceipt.blockRef.height = '8'; }, FULL_CHECK],
    ['another native address', (o) => { o.nativeAddress = otherAddress; o.anchorReceipt.nativeAddress = otherAddress; o.anchorTxRef.address = otherAddress; }, []],
    ['another transaction reference', (o) => { o.anchorReceipt.transactionRef.value = otherHash; o.anchorTxRef.writeTxHash = otherHash; }, []],
    ['another record', (o) => { o.record = { ...o.record, createdAt: 2 }; }, []],
    ['a record hash for other bytes', (o) => { o.anchorReceipt.contentHash = otherHash; }, []],
  ];
  for (const [label, change, sites] of cases) await t.test(label, async () => {
    r.node.trace.length = 0;
    assert.equal(await r.reader(altered(r.offered, change), CHAIN), 'indeterminate');
    assert.deepEqual(r.node.sites(), sites);
  });
  await t.test('another chain', async () => {
    r.node.trace.length = 0;
    assert.equal(await r.reader(r.offered, { ...CHAIN, chainIdentity: 'e'.repeat(64) }), 'indeterminate');
    assert.deepEqual(r.node.trace, []);
  });
  await t.test('another writer', async () => {
    const other = await readerWorld({ node: r.node, purchase: (projection) => ({ ...retainedPurchase(projection), listing: { ...LISTING, seller: { identity: { presentedBy: BUYER.claim } } }, seller: BUYER.claim }) });
    assert.equal(await other.reader(other.offered, CHAIN), 'indeterminate');
    assert.deepEqual(r.node.sites(), []);
  });
  await t.test('an executed transaction from another writer at the adapter', async () => {
    const forged = signedCreate(r.node.record, { writer: BUYER });
    r.node.facts.tx = { ...forged, hash: r.node.projection.hash, status: 'confirmed', blockNumber: 7 };
    r.node.trace.length = 0;
    try { assert.equal(await r.reader(r.offered, CHAIN), 'indeterminate'); } finally { r.node.facts.tx = { ...structuredClone(r.node.projection), status: 'confirmed', blockNumber: 7 }; }
    assert.deepEqual(r.node.sites(), ['storage', 'getTxByHash']);
  });
});

test('an included but unexecuted transaction and a missing original projection are each indeterminate and nothing is fabricated', async () => {
  const r = await readerWorld();
  const missing = await readerWorld({ node: r.node, purchase: () => retainedPurchase(undefined) });
  r.node.facts.tx.status = 'included';
  assert.equal(await r.reader(r.offered, CHAIN), 'indeterminate');
  assert.deepEqual(r.node.sites(), ['storage', 'getTxByHash']);
  r.node.trace.length = 0;
  const before = structuredClone(missing.offered);
  assert.equal(await missing.reader(missing.offered, CHAIN), 'indeterminate');
  assert.deepEqual(r.node.trace, [], 'nothing is read without the retained CREATE');
  assert.deepEqual(missing.offered, before);
});

test('transport and HTTP failures at each RPC site in the offered-receipt check (native storage read, transaction lookup and block lookup), and rejection at its binding observation, each reject through the direct production reader with the original lookup error as cause', async (t) => {
  for (const site of ['storage', 'getTxByHash', 'getBlockByNumber']) {
    await t.test(`a transport failure at ${site}`, async () => {
      const r = await readerWorld(), injected = new Error(`TEST ${site} transport down`);
      r.node.fail(site, injected);
      await assert.rejects(r.reader(r.offered, CHAIN), (error) => {
        assert.equal(error.code, 'indeterminate');
        assert.ok(error.cause instanceof Error, 'the source read error is the cause');
        assert.ok(causeChain(error.cause).includes(injected), 'the injected error is in its cause chain');
        return true;
      });
      assert.equal(r.node.sites().at(-1), site);
    });
    await t.test(`an HTTP failure at ${site}`, async () => {
      const r = await readerWorld();
      r.node.fail(site, 502);
      await assert.rejects(r.reader(r.offered, CHAIN), (error) => error.code === 'indeterminate' && /HTTP 502/.test(error.cause?.message));
    });
  }
  await t.test('a rejected binding observation', async () => {
    const r = await readerWorld(), injected = new Error('TEST binding read down');
    r.node.failBindingAfterStorage(injected);
    await assert.rejects(r.reader(r.offered, CHAIN), (error) => error.code === 'indeterminate' && error.cause instanceof Error && !isDemosSr2Contradiction(error));
    assert.deepEqual(r.node.sites(), ['storage']);
  });
});

test('regression coverage: verifyReceipt and readCommitment keep their existing verdict APIs for the same lookup failures', async (t) => {
  for (const site of ['storage', 'getTxByHash', 'getBlockByNumber']) await t.test(site, async () => {
    const r = await readerWorld();
    r.node.fail(site, new Error(`TEST ${site} down`));
    const adapter = createDemosSr2Adapter({ rpcUrl: PINS.endpoint, sourceCapability: r.node.sourceCapability, journal: createInMemoryDemosSr2Journal(), now: () => r.clock.now });
    assert.equal(await adapter.verifyReceipt({ receipt: r.offered.anchorReceipt, logicalAddress: COMMITMENT_ADDRESS, artifact: r.offered.record, expectedWriter: SELLER.claim,
      artifactKind: 'FinalityCommitmentRecord', signedProjection: r.node.projection }), 'indeterminate');
    const read = await r.chainReadback.readCommitment({ agreement: retainedPurchase().agreement, listing: LISTING, seller: SELLER.claim, signedProjection: r.node.projection, fresh: true });
    assert.equal(read.status, 'indeterminate');
    assert.equal(read.authenticated, undefined);
  });
});

test('chain evidence that changes after a valid read makes the next call fail, because no verdict is cached', async () => {
  const r = await readerWorld();
  assert.equal(await r.reader(r.offered, CHAIN), 'valid');
  r.node.facts.block.hash = 'd'.repeat(64);
  assert.equal(await r.reader(r.offered, CHAIN), 'indeterminate');
  r.node.facts.native.data = { ...r.node.facts.native.data, createdAt: 3 };
  assert.equal(await r.reader(r.offered, CHAIN), 'indeterminate');
});

test('after a restart at a later clock a reader rebuilt from the retained projection bytes answers valid for the same offered receipt', async () => {
  const r = await readerWorld();
  assert.equal(await r.reader(r.offered, CHAIN), 'valid');
  const retainedBytes = JSON.stringify(r.node.projection), offeredBytes = JSON.stringify(r.offered);
  const later = FIRST_OBSERVATION_MS + 30 * ONE_DAY_MS;
  const chainReadback = createBuyerChainReadback({ sourceCapability: r.node.sourceCapability, now: () => later });
  const rebuilt = createCommitmentReceiptReader({ chainReadback, sourceCapability: r.node.sourceCapability, purchase: retainedPurchase(JSON.parse(retainedBytes)), now: () => later });
  assert.equal(await rebuilt(JSON.parse(offeredBytes), CHAIN), 'valid');
});

test('a stalled receipt read times out at 10,000 ms with its own timeout cause and a late result is discarded (mock timers)', async (t) => {
  const r = await readerWorld();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const release = r.node.hold('getTxByHash');
  const answer = r.reader(r.offered, CHAIN);
  const settled = answer.then((verdict) => ({ verdict }), (error) => ({ error }));
  while (!r.node.trace.includes('getTxByHash')) await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(9_999);
  await new Promise((resolve) => setImmediate(resolve));
  t.mock.timers.tick(1);
  const { error, verdict } = await settled;
  assert.equal(verdict, undefined, 'no verdict');
  assert.equal(error.code, 'commitment_receipt_timeout');
  assert.equal(error.cause, undefined, 'the timeout is its own cause');
  release();
  while (!r.node.trace.includes('getBlockByNumber')) await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(await settled, { error }, 'the late answer changes nothing');
});

test('the configured node selects the bare or fork domain for every authenticated CREATE; an absent `forks.signatureDomain`, a non-boolean activation, and malformed active-fork fields each give no verdict', async (t) => {
  const record = await signedRecord();
  const domainActive = (chainId, activationHeight = 0) => ({ forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight } }, chainId });
  for (const [label, messageFor, networkInfo] of [
    ['the bare hash with the fork reported inactive', (hash) => hash, INACTIVE_DOMAIN],
    ['the domain form with the fork active', (hash) => `demos-tx:v1:7:${hash}`, domainActive(7)],
    ['the bare hash for a block before the fork activates', (hash) => hash, domainActive(7, 8)],
  ]) await t.test(label, async () => {
    const node = await commitmentFixtureNode({ record, projection: signedCreate(record, { messageFor }) });
    node.facts.networkInfo = networkInfo;
    const r = await readerWorld({ node });
    assert.equal(await r.reader(r.offered, CHAIN), 'valid');
  });
  const r = await readerWorld();
  for (const [label, networkInfo] of [
    ['no signatureDomain fork', { forks: { osDenomination: { activated: true } }, chainId: 1 }],
    ['a non-boolean activation', { forks: { osDenomination: { activated: true }, signatureDomain: { activated: 'false' } }, chainId: 1 }],
    ['an active fork with no chain id', { forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight: 0 } } }],
    ['an active fork with a string chain id', domainActive('7')],
    ['an active fork with no activation height', domainActive(7, null)],
  ]) await t.test(label, async () => {
    r.node.facts.networkInfo = networkInfo;
    r.node.trace.length = 0;
    assert.equal(await r.reader(r.offered, CHAIN), 'indeterminate');
    assert.deepEqual(r.node.sites(), ['storage', 'getTxByHash', 'getNetworkInfo'], 'no block is read without a signature domain');
  });
  await t.test('a CREATE signed in the domain form while the fork is reported inactive', async () => {
    const node = await commitmentFixtureNode({ record, projection: signedCreate(record, { messageFor: (hash) => `demos-tx:v1:1:${hash}` }) });
    const offeredBy = await readerWorld({ node: await commitmentFixtureNode({ record }) });
    const reader = createCommitmentReceiptReader({ chainReadback: createBuyerChainReadback({ sourceCapability: node.sourceCapability, now: () => FIRST_OBSERVATION_MS }),
      sourceCapability: node.sourceCapability, purchase: retainedPurchase(node.projection), now: () => FIRST_OBSERVATION_MS });
    assert.equal(await reader(offeredBy.offered, CHAIN), 'indeterminate');
  });
});

test('an unrelated node transaction, invalid signature or hash, unconfirmed block and foreign read error stay indeterminate with their causes and seller-offer attribution', async (t) => {
  const record = await signedRecord();
  const adapterFor = (node) => createDemosSr2Adapter({ rpcUrl: PINS.endpoint, sourceCapability: node.sourceCapability, journal: createInMemoryDemosSr2Journal(), now: () => FIRST_OBSERVATION_MS });
  const checkOf = (node, offered, projection = node.projection) => adapterFor(node).verifyReceiptDiagnostic({ receipt: offered.anchorReceipt, logicalAddress: COMMITMENT_ADDRESS,
    artifact: offered.record, expectedWriter: SELLER.claim, artifactKind: 'FinalityCommitmentRecord', signedProjection: projection });
  const node = await commitmentFixtureNode({ record }), offered = await node.offer();
  await t.test('an unrelated transaction the node returns', async () => {
    node.facts.tx = { ...signedCreate(await signedRecord({ createdAt: 9 })), status: 'confirmed', blockNumber: 7 };
    try { assert.deepEqual(await checkOf(node, offered), { verdict: 'indeterminate' }); } finally { node.facts.tx = { ...structuredClone(node.projection), status: 'confirmed', blockNumber: 7 }; }
  });
  await t.test('an invalid signature', async () => {
    const forged = { ...structuredClone(node.projection), signature: { type: 'ed25519', data: `0x${'00'.repeat(64)}` } };
    node.facts.tx = { ...forged, status: 'confirmed', blockNumber: 7 };
    try { assert.deepEqual(await checkOf(node, offered, forged), { verdict: 'indeterminate' }); } finally { node.facts.tx = { ...structuredClone(node.projection), status: 'confirmed', blockNumber: 7 }; }
  });
  await t.test('a hash that is not of the signed bytes', async () => {
    const changed = { ...structuredClone(node.projection), content: { ...structuredClone(node.projection.content), amount: 1 } };
    assert.deepEqual(await checkOf(node, offered, changed), { verdict: 'indeterminate' });
  });
  await t.test('an unconfirmed block', async () => {
    node.facts.block.status = 'pending';
    try { assert.deepEqual(await checkOf(node, offered), { verdict: 'indeterminate' }); } finally { node.facts.block.status = 'confirmed'; }
  });
  await t.test('a foreign read error keeps its cause', async () => {
    const injected = new Error('TEST foreign read error');
    node.fail('getBlockByNumber', injected);
    try {
      const checked = await checkOf(node, offered);
      assert.equal(checked.verdict, 'indeterminate');
      assert.ok(causeChain(checked.cause).includes(injected));
    } finally { node.fail('getBlockByNumber', undefined); }
  });
  await t.test('a seller-offered CREATE that does not authenticate keeps the seller-answer diagnostic in readback', async () => {
    const readback = createBuyerChainReadback({ sourceCapability: node.sourceCapability, now: () => FIRST_OBSERVATION_MS });
    const unsigned = { ...structuredClone(node.projection), content: { ...structuredClone(node.projection.content), from: BUYER.owner } };
    const read = await readback.readCommitment({ agreement: retainedPurchase().agreement, listing: LISTING, seller: SELLER.claim, signedProjection: unsigned, fresh: true });
    assert.equal(read.status, 'indeterminate');
    assert.match(read.sellerAnswerDiagnostic, /not signed by the Listing seller/);
  });
});

test('constructing the receipt reader over a readback whose adapter lacks the offered entry refuses before source reads; ordinary injected two-method readback still constructs', async () => {
  const node = await commitmentFixtureNode();
  const adapter = createDemosSr2Adapter({ rpcUrl: PINS.endpoint, sourceCapability: node.sourceCapability, journal: createInMemoryDemosSr2Journal(), now: () => FIRST_OBSERVATION_MS });
  const twoMethod = { read: (...args) => adapter.read(...args), verifyReceipt: (input) => adapter.verifyReceipt(input) };
  const chainReadback = createBuyerChainReadback({ sourceCapability: node.sourceCapability, reader: twoMethod });
  assert.equal(typeof chainReadback.readCommitment, 'function');
  assert.equal(chainReadback.verifyOfferedCommitment, undefined);
  assert.throws(() => createCommitmentReceiptReader({ chainReadback, sourceCapability: node.sourceCapability, purchase: retainedPurchase(node.projection), now: () => 1 }), TypeError);
  assert.deepEqual(node.trace, []);
});

// --------------------------------------------------------------------------------- production committed requests (stored world)

const settled = (pending) => pending.then((answer) => ({ answer }), (error) => ({ error }));
const sentTo = (s, path) => s.fetches.filter((init) => nonce(init).path === path);
const storedRequest = (s, path) => ({ path, jobId: JOB, agreementHash: s.made.agreementHash, buyer: s.w.buyer.claim });
// The anchored tuple the stored purchase keeps, and a patch that keeps `tuple` in its place.
const keptTuple = (s) => JSON.parse(Buffer.from(s.p.get().state.protocol.commitment.anchoredB64, 'base64').toString('utf8'));
const keepTuple = (s, tuple) => s.patch({ commitment: { ...s.p.get().state.protocol.commitment, ...anchoredTupleMembers(tuple) } });
// The stored purchase's five retained members a receipt reader is built from, with `signedProjection` in place of its CREATE.
const storedPurchase = (s, signedProjection) => {
  const p = s.p.get().state.protocol;
  return { agreement: p.agreement.artifact, listing: p.listing, seller: s.w.seller.claim, jobId: JOB, signedProjection };
};
const storedReader = (s, signedProjection) => {
  const now = () => s.w.state.time, { sourceCapability } = s.node;
  return createCommitmentReceiptReader({ chainReadback: createBuyerChainReadback({ sourceCapability, now }), sourceCapability, purchase: storedPurchase(s, signedProjection), now });
};
const storedChain = (s) => ({ chainIdentity: s.w.binding.profile.chainIdentity, substrate: 'demos' });
// The stored world's seller signature over a FinalityCommitmentRecord, as the stored world signs its own record.
const resigned = (record) => {
  const seller = party(2);
  return { ...record, signature: { ...record.signature, value: seller.sign(Buffer.from(`dacs-finality-commitment:v1:${contentHash(record)}`, 'utf8')).toString('base64url') } };
};

test('production committed payment and bundle requests carry the commitment, Agreement and signed Listing through the receipt reader and real signer', async (t) => {
  let flowState, seeded, stub;
  const { s, node } = await sellerFlow(t, 'payment', (flowWorld, state) => { flowState = state; stub = state.readCommitment; seeded = [...flowWorld.node.trace]; });
  assert.deepEqual(seeded, [], 'nothing was read from the node after the seed');
  for (const site of ['storage', 'binding', 'getTxByHash', 'getNetworkInfo', 'getBlockByNumber']) assert.ok(node.trace.includes(site), `the service's own readback reached the node's ${site} read`);
  assert.equal(flowState.readCommitment, stub, 'the flow readCommitment stays the stand-in, so the node reads are the receipt reader\'s');
  assert.equal(s.w.state.signs.length, 1, 'one key call');
  assert.equal(sentTo(s, PATHS.payments).length, 1, 'one payment POST');
  assert.deepEqual(requestMembers(nonce(sentTo(s, PATHS.payments)[0])), storedRequest(s, PATHS.payments), 'the payment request names its proof request');

  await t.test('a bundle request is signed through the same receipt reader', async (t) => {
    const seen = {};
    const { s: bundle } = await committedRequests(t, async (seller, flowWorld) => {
      const from = flowWorld.node.trace.length;
      seen.outcome = await settled(seller.bundleRequest(JOB));
      seen.reads = flowWorld.node.trace.slice(from);
    });
    assert.equal(seen.outcome.error, undefined, String(seen.outcome.error));
    assert.ok(seen.reads.includes('getBlockByNumber'), 'the bundle request authenticated the commitment receipt on the node');
    assert.deepEqual({ keyCalls: bundle.w.state.signs.length, posts: sentTo(bundle, PATHS.bundleRequest).length }, { keyCalls: 1, posts: 1 });
    assert.deepEqual(requestMembers(nonce(sentTo(bundle, PATHS.bundleRequest)[0])), storedRequest(bundle, PATHS.bundleRequest));
  });

  await t.test('a competing reservation\'s winner is signed once more for its own proof request', async (t) => {
    let winnerState;
    const competing = await sellerFlow(t, 'payment', (_s, state) => { winnerState = state; });
    const cs = competing.s, prepared = recordPreparations(winnerState), keyCalls = cs.w.state.signs.length;
    let armed = true;
    cs.w.state.gate = async (scope) => { if (armed && scope.participants.length === 2) { armed = false; competingWrite(cs); } };
    await competing.rebuild().recheck(cs.p.get(), PAYMENT_RECHECK);
    assert.deepEqual(prepared.map(({ request }) => request), [storedRequest(cs, PATHS.payments), storedRequest(cs, PATHS.payments)], 'the first pass and the winner each acquired a proof for the request');
    assert.equal(cs.w.state.signs.length - keyCalls, 2);
    assert.deepEqual(requestMembers(nonce(sentTo(cs, PATHS.payments).at(-1))), storedRequest(cs, PATHS.payments));
  });
});

test('each independently altered receipt time, block, native address, transaction reference, record hash, writer or chain is refused in a production committed request with zero continuation signatures', async (t) => {
  const otherAddress = `stor-${'e'.repeat(40)}`, otherHash = 'f'.repeat(64);
  const changes = {
    'a receipt time before the containing block': (tuple) => observedAt(tuple.anchorReceipt, tuple.anchorReceipt.blockRef.timestamp - 1),
    'another block hash': (tuple) => { tuple.anchorReceipt.blockRef.id = 'b'.repeat(64); },
    'another native address': (tuple) => { tuple.nativeAddress = otherAddress; tuple.anchorReceipt.nativeAddress = otherAddress; tuple.anchorTxRef.address = otherAddress; },
    'another transaction reference': (tuple) => { tuple.anchorReceipt.transactionRef.value = otherHash; tuple.anchorTxRef.writeTxHash = otherHash; },
    'a record hash for other bytes': (tuple) => { tuple.anchorReceipt.contentHash = otherHash; },
    'another writer': (tuple) => { tuple.anchorReceipt.writer = 'TEST-other-writer'; },
    'another chain': (tuple) => { tuple.anchorReceipt.substrate = 'TEST-other-chain'; },
  };
  // What refuses each change, where, and the complete source trace it leaves. The wire refuses a malformed continuation
  // tuple before it calls the production reader (`continuation_commitment_invalid`); the reader refuses the others, either
  // before its first source read or after the full offered-receipt check (`commitment_unverified`). The reader's own trace
  // is the second entry: the reader is also driven directly with each altered offer below, so no earlier refusal stands in
  // for the check the card names.
  const refusals = {
    'a receipt time before the containing block': { code: 'commitment_unverified', trace: FULL_CHECK, readerTrace: FULL_CHECK, site: 'reader-after-source-read' },
    'another block hash': { code: 'commitment_unverified', trace: FULL_CHECK, readerTrace: FULL_CHECK, site: 'reader-after-source-read' },
    'another native address': { code: 'commitment_unverified', trace: [], readerTrace: [], site: 'reader-before-source-read' },
    'another transaction reference': { code: 'commitment_unverified', trace: [], readerTrace: [], site: 'reader-before-source-read' },
    'a record hash for other bytes': { code: 'continuation_commitment_invalid', trace: [], readerTrace: [], site: 'wire' },
    'another writer': { code: 'commitment_unverified', trace: [], readerTrace: [], site: 'reader-before-source-read' },
    'another chain': { code: 'continuation_commitment_invalid', trace: [], readerTrace: [], site: 'wire' },
  };
  for (const [label, change] of Object.entries(changes)) await t.test(label, async (t) => {
    const seen = {};
    const { s } = await sellerFlow(t, 'commit', (flowWorld, state) => {
      seen.tuple = altered(keptTuple(flowWorld), change);
      keepTuple(flowWorld, seen.tuple);
      state.exchange = async ({ seller }) => {
        const from = flowWorld.node.trace.length;
        seen.outcome = await settled(seller.submitPayment(bodyFor(PATHS.payments)));
        seen.reads = flowWorld.node.trace.slice(from).filter((name) => name !== 'binding');
        return { disposition: 'indeterminate', stage: 'proposal', reason: 'TEST-altered-receipt' };
      };
    });
    const expected = refusals[label];
    const chain = [];
    for (let at = seen.outcome.error; at instanceof Error && chain.length < 8; at = at.cause) chain.push(at);
    assert.ok(chain.some((error) => error.code === expected.code), `${label}: refused as ${expected.code}`);
    assert.deepEqual(seen.reads, expected.trace, `${label}: the complete source trace of the request`);
    const site = expected.code === 'continuation_commitment_invalid' ? 'wire' : expected.trace.length > 0 ? 'reader-after-source-read' : 'reader-before-source-read';
    assert.equal(site, expected.site, `${label}: the named check refused it`);
    assert.deepEqual({ keyCalls: s.w.state.signs.length, payments: sentTo(s, PATHS.payments).length, record: s.record(PATHS.payments) }, { keyCalls: 0, payments: 0, record: undefined });
    // No earlier refusal stands in: the production reader itself refuses the altered offer on its own source trace.
    s.node.trace.length = 0;
    assert.equal(await storedReader(s, s.node.projection)(seen.tuple, storedChain(s)), 'indeterminate', `${label}: the receipt reader refuses the offer`);
    assert.deepEqual(s.node.sites(), expected.readerTrace, `${label}: the receipt reader's own source trace`);
  });

  await t.test('an offered record whose bytes differ from the retained CREATE\'s is refused before any source read, though its receipt hash and proof describe it', async (t) => {
    const seen = {};
    // The purchase keeps the hostile tuple before the flow starts: the seller re-signed a changed record, and the receipt's content
    // hash and its encoded proof's value hash both describe that record, so the wire's and the adapter's own receipt checks pass.
    const { s } = await sellerFlow(t, 'commit', (flowWorld, state) => {
      const tuple = keptTuple(flowWorld), changed = resigned({ ...tuple.record, createdAt: tuple.record.createdAt - 1000 });
      const proof = decodeDemosAnchorReceiptProof(tuple.anchorReceipt);
      proof.nativeRead.valueHash = sha256Hex(canonicalize(changed));
      Object.assign(tuple.anchorReceipt, { contentHash: contentHash(changed), evidence: { ...tuple.anchorReceipt.evidence, value: Buffer.from(canonicalize(proof)).toString('base64url') } });
      keepTuple(flowWorld, { ...tuple, record: changed });
      seen.kept = JSON.stringify(flowWorld.p.get().state.protocol.commitment);
      state.exchange = async ({ seller }) => {
        const from = flowWorld.node.trace.length;
        seen.outcome = await settled(seller.submitPayment(bodyFor(PATHS.payments)));
        seen.reads = flowWorld.node.trace.slice(from);
        return { disposition: 'indeterminate', stage: 'proposal', reason: 'TEST-hostile-record' };
      };
    });
    assert.ok([seen.outcome.error, seen.outcome.error?.cause].some((error) => error?.code === 'commitment_unverified' && error.status === 503), String(seen.outcome.error));
    assert.deepEqual({ reads: seen.reads, keyCalls: s.w.state.signs.length, posts: sentTo(s, PATHS.payments).length, record: s.record(PATHS.payments) }, { reads: [], keyCalls: 0, posts: 0, record: undefined });
    assert.equal(JSON.stringify(s.p.get().state.protocol.commitment), seen.kept, 'the kept tuple is unchanged');
  });

  await t.test('a retained CREATE naming another record\'s content hash answers indeterminate before any source read', async (t) => {
    const { s } = await sellerFlow(t, 'commit');
    const other = resigned({ ...s.node.record, createdAt: s.node.record.createdAt - 1000 });
    const projection = structuredClone(s.node.projection);
    projection.content.data[1].metadata.contentHash = contentHash(other);
    const offered = await s.node.offer();
    assert.equal(await storedReader(s, projection)(offered, storedChain(s)), 'indeterminate');
    assert.deepEqual(s.node.trace, []);
  });

  await t.test('regression coverage: an offered receipt whose content hash differs from the retained record\'s answers indeterminate before any source read', async (t) => {
    const { s } = await sellerFlow(t, 'commit');
    const offered = await s.node.offer();
    offered.anchorReceipt.contentHash = 'e'.repeat(64);
    assert.equal(await storedReader(s, s.node.projection)(offered, storedChain(s)), 'indeterminate');
    assert.deepEqual(s.node.trace, []);
  });
});

test('the same offered-receipt lookup failures in production committed signing preserve the original lookup error as cause and make zero continuation signatures', async (t) => {
  for (const site of ['storage', 'getTxByHash', 'getBlockByNumber', 'binding']) {
    const injected = new Error(`TEST ${site} lookup down`), seen = {};
    const { s } = await committedRequests(t, async (seller, flowWorld) => {
      if (site === 'binding') flowWorld.node.failBindingAfterStorage(injected); else flowWorld.node.fail(site, injected);
      seen.outcome = await settled(seller.submitPayment(bodyFor(PATHS.payments)));
    });
    const chain = [];
    for (let at = seen.outcome.error; at instanceof Error && chain.length < 12; at = at.cause) chain.push(at);
    assert.ok(chain.includes(injected), `${site}: the lookup error is in the refusal's cause chain`);
    assert.deepEqual({ keyCalls: s.w.state.signs.length, posts: sentTo(s, PATHS.payments).length }, { keyCalls: 0, posts: 0 }, site);
  }
});
