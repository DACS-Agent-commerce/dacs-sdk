// A seller-signed payment artifact with a malformed shape fails the scope
// check; it never throws.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ARTIFACT_SEPARATORS, ed25519Sign, paymentEvidenceAddress, privateKeyFromSeed, publicKeyFromSeed, rawPublicKey, signComponentArtifact } from '@kynesyslabs/dacs';
import { checkNativePaymentEvidence, createNativePaymentEvidenceConsumer } from '../src/dacs/native-payment-evidence-consumer.mjs';
import { designateCaller } from './helpers/native-payment-caller.mjs';
import { FIRST_OBSERVATION_MS, offeredCommitmentNode, PINS, signedCreate, writerFromSeed } from './helpers/offered-commitment-node.mjs';

const SCOPE_MISMATCH = { decision: 'fail', reasons: ['native-payment-evidence-scope-mismatch'] };
const JOB = '01J8N4YV7YVYQ4DB7M8T4C7W0A', OBSERVED_AT = 1_780_000_000_000;
const TX = { txHash: 'a'.repeat(64), blockNumber: 77 };
const sellerSeed = new Uint8Array(32).fill(17);
const sellerKey = privateKeyFromSeed(sellerSeed);
const seller = `did:demos:agent:${Buffer.from(rawPublicKey(publicKeyFromSeed(sellerSeed))).toString('hex')}`;
const buyer = `did:demos:agent:${'b'.repeat(64)}`;
const agreement = { jobId: JOB, parties: [{ role: 'buyer', primaryClaim: buyer }, { role: 'seller', primaryClaim: seller }],
  terms: { price: { amount: '2.5', currency: 'DEM' }, deadline: OBSERVED_AT + 3_600_000, payoutBindings: [{ payeeAddress: seller, phaseIndex: 2, railId: 'demos-native:DEM' }] } };
const input = { agreement, writer: seller, ...TX };
const signedArtifact = () => signComponentArtifact({ evidenceVersion: '1', jobId: JOB, phase: 'pay-dem', outcome: 'success', observedAt: OBSERVED_AT,
  paymentTxRefs: [{ kind: 'demos', ...TX }], paymentAmount: { amount: '2.5', currency: 'DEM' }, settlementFinality: { model: 'bft-final', finalityObservedAt: OBSERVED_AT } },
ARTIFACT_SEPARATORS.SettlementEvidence, { algorithm: 'ed25519', signer: seller, sign: bytes => Buffer.from(ed25519Sign(bytes, sellerKey)) });

test('a well-formed signed payment artifact passes the native evidence check', async () => {
  const result = await checkNativePaymentEvidence({ artifact: await signedArtifact(), ...input });
  assert.equal(result.decision, 'pass', JSON.stringify(result));
});

for (const [label, paymentTxRefs] of [['a null entry', [null]], ['a number entry', [7]], ['a string entry', ['demos']], ['an array entry', [[]]],
  ['a string of length one', 'a'], ['an object of length one', { length: 1 }], ['null', null], ['no entries', []]]) {
  test(`the native evidence check fails on scope when paymentTxRefs is ${label}`, async () => {
    assert.deepEqual(await checkNativePaymentEvidence({ artifact: { ...await signedArtifact(), paymentTxRefs }, ...input }), SCOPE_MISMATCH);
  });
}

test('the native evidence check fails on scope when paymentTxRefs has two entries', async () => {
  const artifact = await signedArtifact();
  assert.deepEqual(await checkNativePaymentEvidence({ artifact: { ...artifact, paymentTxRefs: [...artifact.paymentTxRefs, ...artifact.paymentTxRefs] }, ...input }), SCOPE_MISMATCH);
});

test('the native evidence check fails on scope when paymentTxRefs is missing', async () => {
  const withoutPaymentTxRefs = { ...await signedArtifact() };
  delete withoutPaymentTxRefs.paymentTxRefs;
  assert.deepEqual(await checkNativePaymentEvidence({ artifact: withoutPaymentTxRefs, ...input }), SCOPE_MISMATCH);
});

test('the native evidence check fails on scope when the artifact cannot be hashed', async () => {
  assert.deepEqual(await checkNativePaymentEvidence({ artifact: { ...await signedArtifact(), extra: undefined }, ...input }), SCOPE_MISMATCH);
});

for (const [label, artifact] of [['null', null], ['undefined', undefined], ['a string', 'TEST artifact'], ['an array', []]]) {
  test(`the native evidence check fails on scope when the artifact is ${label}`, async () => {
    assert.deepEqual(await checkNativePaymentEvidence({ artifact, ...input }), SCOPE_MISMATCH);
  });
}

for (const field of ['paymentAmount', 'settlementFinality', 'signature']) for (const [label, value] of [['null', null], ['a string', 'TEST'], ['a number', 7]]) {
  test(`the native evidence check fails on scope when ${field} is ${label}`, async () => {
    assert.deepEqual(await checkNativePaymentEvidence({ artifact: { ...await signedArtifact(), [field]: value }, ...input }), SCOPE_MISMATCH);
  });
}

test('the native evidence check does not read the artifact fields of a writer that is not the seller', async () => {
  assert.deepEqual(await checkNativePaymentEvidence({ artifact: { ...await signedArtifact(), paymentTxRefs: [null] }, ...input, writer: buyer }), SCOPE_MISMATCH);
});

test('`readEvidence` keeps the retained payment projection and payment state on each unauthenticated signature, hash, transaction, block or foreign failure; an injected source lookup error survives by identity as cause with the retained-payment-projection or seller-answer attribution passed by the caller; it neither rejects as seller contradiction nor offers another payment', async (t) => {
  const artifact = await signedArtifact(), sellerWriter = writerFromSeed(17), evidenceAddress = paymentEvidenceAddress(JOB, 'demos-native:DEM', 2);
  const created = signedCreate(artifact, { writer: sellerWriter, logicalAddress: evidenceAddress, artifactKind: 'SettlementEvidence' });
  const node = await offeredCommitmentNode({ record: artifact, projection: created, settlement: true });
  let paymentOffers = 0;
  const consumer = createNativePaymentEvidenceConsumer({ rpcUrl: PINS.endpoint, sourceCapability: node.sourceCapability, now: () => FIRST_OBSERVATION_MS,
    anchorEvidence: async () => { paymentOffers++; } });
  const read = (signedProjection, projectionAttribution = 'retained-payment-projection') => {
    const retained = structuredClone(signedProjection);
    return consumer.readEvidence({ ...input, committedAt: OBSERVED_AT - 1000, signedProjection, projectionAttribution }).then((result) => {
      assert.deepEqual(signedProjection, retained, 'the retained payment projection is unchanged');
      return result;
    });
  };
  const unestablished = (result) => {
    assert.equal(result.disposition, 'indeterminate', JSON.stringify(result));
    assert.equal(result.authenticated, undefined);
  };
  const restoredTx = () => ({ ...structuredClone(created), status: 'confirmed', blockNumber: 7 });
  const unsigned = { ...structuredClone(created), signature: { type: 'ed25519', data: `0x${'00'.repeat(64)}` } };
  const cases = [
    ['a signature that does not verify', () => { node.facts.tx.signature = unsigned.signature; }, unsigned],
    ['a hash that is not of the signed bytes', () => {}, { ...structuredClone(created), content: { ...structuredClone(created.content), amount: 1 } }],
    ['an unrelated node transaction', () => { node.facts.tx = { ...signedCreate({ TEST: 'other' }, { writer: sellerWriter, logicalAddress: evidenceAddress, artifactKind: 'SettlementEvidence' }), status: 'confirmed', blockNumber: 7 }; }],
    ['an unconfirmed block', () => { node.facts.block.status = 'pending'; }],
    ['a foreign error', () => { node.fail('getBlockByNumber', 500); }],
  ];
  for (const [label, change, projection = created] of cases) await t.test(label, async () => {
    const block = structuredClone(node.facts.block);
    change();
    try { unestablished(await read(projection)); } finally { node.facts.tx = restoredTx(); node.facts.block = block; node.fail('getBlockByNumber', undefined); }
  });
  for (const attribution of ['retained-payment-projection', 'seller-answer']) await t.test(`an injected source lookup error with the ${attribution} attribution`, async () => {
    const injected = new Error('TEST source read down');
    node.fail('getTxByHash', injected);
    try {
      const result = await read(created, attribution);
      unestablished(result);
      assert.equal(result.cause.cause, injected, 'the source read error, whose cause is the injected error');
      assert.equal(result.projectionAttribution, attribution);
    } finally { node.fail('getTxByHash', undefined); }
  });
  // The same failures through the payment caller: a paid purchase keeps its
  // stored payment state and is never offered another payment.
  for (const [label, change, projection = created] of cases) await t.test(`the payment caller keeps the paid purchase on ${label}`, async (t) => {
    const world = designateCaller(t, { node, consumer, agreement, sellerWriter, paymentProjection: projection, tx: TX, observedAt: FIRST_OBSERVATION_MS });
    const block = structuredClone(node.facts.block);
    change();
    try {
      await world.service.recheck(world.operation, { verifiedAt: 'TEST', reportedTxHash: TX.txHash, observation: { observation: { blockNumber: TX.blockNumber } } });
      const stored = world.ops.get(world.operation.accountId, world.operation.id), before = world.operation.state.protocol;
      const reads = world.ops.history(world.operation.id).filter((event) => event.type === 'protocol_chain-readback');
      assert.equal(reads.length, 1, 'the caller reached the payment evidence read once');
      assert.equal(reads[0].data.outcome, 'indeterminate', 'the failure is indeterminate, not a seller contradiction');
      assert.equal(stored.status, 'settled_verified', 'the paid purchase keeps its status');
      assert.equal(stored.state.protocol.stage, 'delivered', 'the verified delivery stage is kept');
      assert.deepEqual(stored.state.protocol.delivery, before.delivery, 'the verified delivery is kept');
      assert.deepEqual(stored.state.protocol.paymentEvidence, before.paymentEvidence, 'the verified payment state is kept');
      assert.deepEqual(stored.state.protocol.chainReadback, before.chainReadback, 'the retained payment projection is kept');
      assert.equal(world.asked.sessionSigner + world.asked.sessionPolicy + world.asked.endpointProof, 0, 'the seller is not asked again');
      assert.equal(paymentOffers, 0, 'the wallet is never asked to anchor another payment');
    } finally { node.facts.tx = restoredTx(); node.facts.block = block; node.fail('getBlockByNumber', undefined); }
  });
  assert.equal(paymentOffers, 0, 'no payment is offered again');
});
