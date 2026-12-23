// the source change classifier: a commitment readback is rejected only on an authenticated
// contradiction, either a CounterpartyError (a signature the plugin's verifier
// finds invalid) or a permanent SDK fault after this plugin's anchor answered the
// receipt proof invalid (receiptContradicted). One value per category, with and
// without that mark. Review findings: PR the source change an earlier review, code P3-1 and a review P3.
import test from 'node:test';
import assert from 'node:assert/strict';
import { CounterpartyError, DacsError, NotImplementedError, SubstrateError, TransientError, UnsupportedCapabilityError } from '@kynesyslabs/dacs';
import * as classifier from '../src/devnet-demo/commitment-consumer.mjs';
const commitmentContradicted = (...args) => classifier.commitmentContradicted(...args);
import * as adapter from '../src/dacs/demos-sr2-adapter.mjs';
const { DemosSr2Error } = adapter;
const isDemosSr2Contradiction = (...args) => adapter.isDemosSr2Contradiction(...args);

// [label, value, rejected without the mark, rejected with it]
const cases = [
  ['null', null, false, false],
  ['undefined', undefined, false, false],
  ['a string', 'fetch failed', false, false],
  ['a number', 503, false, false],
  ['TypeError("fetch failed")', new TypeError('fetch failed'), false, false],
  ['a plain Error', new Error('boom'), false, false],
  ['a {category:"permanent"} look-alike', { category: 'permanent', message: 'commitment receipt proof is invalid' }, false, false],
  ['a {category:"counterparty"} look-alike', { category: 'counterparty', name: 'CounterpartyError' }, false, false],
  ['an adapter contradiction (not an SDK fault)', Object.assign(new DemosSr2Error('invalid', 'x'), { contradiction: true }), false, false],
  ['DacsError (permanent)', new DacsError('existing commitment binds different authenticated session content (CA-3/CA-7)'), false, true],
  ['TransientError', new TransientError('signature verification is uncertain'), false, false],
  ['SubstrateError', new SubstrateError('commitment receipt proof is not established (indeterminate)'), false, false],
  ['UnsupportedCapabilityError (permanent)', new UnsupportedCapabilityError('unsupported'), false, false],
  ['NotImplementedError (permanent)', new NotImplementedError('feature'), false, false],
  ['CounterpartyError', new CounterpartyError('finality-commitment signature is not verified (invalid)'), true, true],
];

for (const [label, value, plain, marked] of cases) {
  test(`commitmentContradicted: ${label}`, () => {
    assert.equal(commitmentContradicted(value), plain, 'without the receipt mark');
    assert.equal(commitmentContradicted(value, { receiptContradicted: false }), plain, 'mark false');
    assert.equal(commitmentContradicted(value, { receiptContradicted: true }), marked, 'with the receipt mark');
    assert.equal(commitmentContradicted(value, { recordContradicted: true }), marked, 'with the record mark');
    assert.equal(commitmentContradicted(value, { receiptContradicted: false, recordContradicted: false }), plain, 'both marks false');
  });
}

test('commitmentContradicted: only a literal true mark counts', () => {
  const permanent = new DacsError('commitment receipt proof is invalid');
  for (const mark of [1, 'true', {}, [], null, undefined]) {
    assert.equal(commitmentContradicted(permanent, { receiptContradicted: mark }), false, String(mark));
    assert.equal(commitmentContradicted(permanent, { recordContradicted: mark }), false, String(mark));
  }
});

// The node's transaction answer in the form the CREATE was signed in.
const signedForm = (created) => ({ ...structuredClone(created), status: 'confirmed', blockNumber: 7 });

// The wallet bridge over a scripted TEST node that holds the seller's signed payment evidence CREATE. `seedPlan`
// retains the verified adapter plan for it, as after the CREATE read back once; `wallet.requests` counts sends. A retained
// plan holds no signed transaction, so the node then gives richer answers: the signed form, and a program that names its CREATE.
async function bridgeWorld({ seedPlan }) {
  const { ARTIFACT_SEPARATORS, canonicalize, contentHash, paymentEvidenceAddress, sha256Hex, signComponentArtifact } = await import('@kynesyslabs/dacs');
  const { FIRST_OBSERVATION_MS, commitmentFixtureNode, PINS, signedCreate, writerFromSeed } = await import('./helpers/commitment-fixture-node.mjs');
  const { createDemosSr2WalletBridge } = await import('../src/dacs/demos-sr2-wallet-bridge.mjs');
  const { DEVNET_AGREEMENT_PROFILE, DEVNET_SETTLEMENT_KIND } = await import('../src/wallet/devnet-native-transport.mjs');
  const job = '01J8N4YV7YVYQ4DB7M8T4C7W0A', seller = writerFromSeed(19), logicalAddress = paymentEvidenceAddress(job, 'demos-native:DEM', 2);
  const artifact = await signComponentArtifact({ evidenceVersion: '1', jobId: job, phase: 'pay-dem', outcome: 'success', observedAt: 1_780_000_000_000,
    paymentTxRefs: [{ kind: 'demos', txHash: 'a'.repeat(64), blockNumber: 77 }], paymentAmount: { amount: '2.5', currency: 'DEM' }, settlementFinality: { model: 'bft-final', finalityObservedAt: 1_780_000_000_000 } },
  ARTIFACT_SEPARATORS.SettlementEvidence, { algorithm: 'ed25519', signer: seller.claim, sign: seller.sign });
  const created = signedCreate(artifact, { writer: seller, logicalAddress, artifactKind: 'SettlementEvidence' });
  const node = await commitmentFixtureNode({ record: artifact, projection: created, settlement: true });
  const entries = new Map();
  const journal = { get: async (key) => structuredClone(entries.get(key)), put: async (key, value) => { entries.set(key, structuredClone(value)); },
    entries: async () => [...entries].map(([key, value]) => [key, structuredClone(value)]), withWalletLock: (_key, work) => work() };
  if (seedPlan) {
    node.facts.tx = signedForm(created);
    Object.assign(node.facts.native, { createdByTx: created.hash, interactionTxs: [created.hash] });
    const scope = canonicalize([new URL(PINS.endpoint).origin, PINS.chainIdentity, node.sourceCapability.transportBinding.bindingId]);
    const planId = sha256Hex(canonicalize([scope, seller.claim, logicalAddress]));
    entries.set(`sr2/adapter/${planId}`, { scope, planId, logicalAddress, writer: seller.claim, owner: seller.owner, envelopeHash: sha256Hex(canonicalize(artifact)), hash: contentHash(artifact),
      artifactKind: 'SettlementEvidence', nativeAddress: created.content.to, nonce: 1, stage: 'verified', transactionHash: created.hash, authorizationMessage: created.hash, payload: { content: created.content } });
  }
  const wallet = { requests: 0 };
  const bridge = createDemosSr2WalletBridge({ rpcUrl: PINS.endpoint, network: PINS.network, journal, sourceCapability: node.sourceCapability, now: () => FIRST_OBSERVATION_MS,
    walletFactory: () => ({ request: async () => { wallet.requests++; return { success: false }; }, getPublicAccount: () => ({ address: seller.owner }),
      getWriteProfile: () => ({ profile: DEVNET_AGREEMENT_PROFILE, network: PINS.network, transactionKinds: [DEVNET_SETTLEMENT_KIND] }) }) });
  const snapshot = () => JSON.stringify([...entries]);
  return { node, bridge, wallet, created, snapshot, input: { logicalAddress, artifact, writer: seller.claim, artifactKind: 'SettlementEvidence' } };
}

test('bridge `planned` and `resume` keep an invalid signature or hash, unrelated node transaction, missing or unconfirmed block, and foreign error indeterminate; an injected source lookup error survives by identity as cause with retained-wallet-plan attribution, and retained signed CREATE and plan bytes survive without another wallet send', async (t) => {
  await t.test('planned: a source lookup error with no retained plan', async () => {
    const w = await bridgeWorld({ seedPlan: false }), injected = new Error('TEST name index read down');
    w.node.fail('searchStoragePrograms', injected);
    const result = await w.bridge.resume(w.input);
    assert.equal(result.status, 'indeterminate');
    assert.equal(result.cause.cause, injected, 'the source read error, whose cause is the injected error');
    assert.equal(result.projectionAttribution, undefined, 'no retained plan is named');
    assert.equal(w.wallet.requests, 0);
  });
  const w = await bridgeWorld({ seedPlan: true }), retained = w.snapshot();
  assert.equal((await w.bridge.resume(w.input)).status, 'native-read-visible', 'the retained plan reads back');
  const restore = () => { w.node.facts.tx = signedForm(w.created); };
  const other = { hash: 'b'.repeat(64) };
  const cases = [
    ['an invalid signature', () => { w.node.facts.tx.signature = { type: 'ed25519', data: `0x${'00'.repeat(64)}` }; }],
    ['a hash that is not of the executed bytes', () => { w.node.facts.tx.content = { ...w.node.facts.tx.content, amount: 1 }; }],
    ['an unrelated node transaction that a richer program answer also names', () => { w.node.facts.native.createdByTx = other.hash; w.node.facts.native.interactionTxs = [other.hash]; w.node.facts.tx = { ...w.node.facts.tx, hash: other.hash }; }],
    ['a missing block', () => { w.node.facts.block = null; }],
    ['an unconfirmed block', () => { w.node.facts.block.status = 'pending'; }],
    ['a foreign error', () => { w.node.fail('getBlockByNumber', new TypeError('TEST foreign')); }],
  ];
  for (const [label, change] of cases) await t.test(`resume: ${label}`, async () => {
    const native = structuredClone(w.node.facts.native), block = structuredClone(w.node.facts.block);
    change();
    try {
      const result = await w.bridge.resume(w.input);
      assert.equal(result.status, 'indeterminate', JSON.stringify({ ...result, cause: undefined }));
      assert.equal(result.projectionAttribution, 'retained-wallet-plan');
    } finally { restore(); w.node.facts.native = native; w.node.facts.block = block; w.node.fail('getBlockByNumber', undefined); }
    assert.equal(w.snapshot(), retained, 'the retained plan and signed CREATE bytes are unchanged');
  });
  await t.test('resume: an injected source lookup error', async () => {
    const injected = new Error('TEST transaction read down');
    w.node.fail('getTxByHash', injected);
    try {
      const result = await w.bridge.resume(w.input);
      assert.equal(result.status, 'indeterminate');
      assert.equal(result.cause.cause, injected, 'the source read error, whose cause is the injected error');
      assert.equal(result.projectionAttribution, 'retained-wallet-plan');
    } finally { w.node.fail('getTxByHash', undefined); }
    assert.equal(w.snapshot(), retained);
  });
  assert.equal(w.wallet.requests, 0, 'no wallet send');
});

test('isDemosSr2Contradiction: only the adapter\'s marked invalid error', () => {
  assert.equal(isDemosSr2Contradiction(Object.assign(new DemosSr2Error('invalid', 'x'), { contradiction: true })), true);
  for (const value of [new DemosSr2Error('invalid', 'x'), new DemosSr2Error('indeterminate', 'x'), Object.assign(new DemosSr2Error('invalid-chain', 'x'), { contradiction: true }),
    Object.assign(new Error('x'), { code: 'invalid', contradiction: true }), { code: 'invalid', contradiction: true }, null, 'invalid']) {
    assert.equal(isDemosSr2Contradiction(value), false, JSON.stringify(value) ?? String(value));
  }
});
