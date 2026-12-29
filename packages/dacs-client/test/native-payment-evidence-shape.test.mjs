// A seller-signed payment artifact with a malformed shape fails the scope
// check; it never throws.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { ARTIFACT_SEPARATORS, contentHash, ed25519Sign, paymentEvidenceAddress, privateKeyFromSeed, publicKeyFromSeed, rawPublicKey, signComponentArtifact } from '@kynesyslabs/dacs';
import { createDevnetNativeCommitmentCapability, DEVNET_NATIVE_COMMITMENT_MARKER } from '../src/devnet-demo/commitment-consumer.mjs';
import { NATIVE_AGREEMENT_PAYMENT } from '../src/dacs/native-agreement-payment-consumer.mjs';
import { checkNativePaymentEvidence, createNativePaymentEvidenceConsumer, NATIVE_PAYMENT_EVIDENCE } from '../src/dacs/native-payment-evidence-consumer.mjs';
import { createProtocolPurchases } from '../src/dacs/protocol-purchases.mjs';
import { deliverableAddress, fixedPriceAgreementLogicalAddress } from '../src/dacs/purchase-protocol.mjs';
import { SELLER_SR2_PUBLIC_PROJECTION } from '../src/dacs/seller-sr2-agreement-consumer.mjs';
import { createSourceDemoSellerTransport } from '../src/dacs/source-demo-seller-transport.mjs';
import { FIRST_OBSERVATION_MS, commitmentFixtureNode, executedAnswer, PINS, signedCreate, writerFromSeed } from './helpers/commitment-fixture-node.mjs';
import { openDatabase, transaction, isUniqueViolation } from './helpers/purchase-integrity-database.mjs';
import { createOperationStore } from './helpers/purchase-integrity-operations.mjs';
import { readOnlyBoundary } from './helpers/read-only-boundary.mjs';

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
  const node = await commitmentFixtureNode({ record: artifact, projection: created, settlement: true });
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
  const restoredTx = () => executedAnswer(created);
  const unsigned = { ...structuredClone(created), signature: { type: 'ed25519', data: `0x${'00'.repeat(64)}` } };
  const cases = [
    ['a signature that does not verify', () => { node.facts.tx.signature = unsigned.signature; }, unsigned],
    ['a hash that is not of the signed bytes', () => {}, { ...structuredClone(created), content: { ...structuredClone(created.content), amount: 1 } }],
    ['an unrelated node transaction', () => { node.facts.tx = executedAnswer(signedCreate({ TEST: 'other' }, { writer: sellerWriter, logicalAddress: evidenceAddress, artifactKind: 'SettlementEvidence' })); }],
    ['an unconfirmed block', () => { node.facts.block.status = 'pending'; }],
    ['a signature added between the payment evidence read and receipt check', () => {
      node.trace.length = 0;
      const proof = { ...node.facts.block.validation_data, round: 2, signatures: { a: 'one', b: 'two' } };
      let first = true;
      Object.defineProperty(node.facts.block, 'validation_data', { configurable: true, enumerable: true, get() {
        if (!first) return { ...proof, signatures: { ...proof.signatures, c: 'three' } };
        first = false;
        return proof;
      } });
    }, created, true],
    ['a foreign error', () => { node.fail('getBlockByNumber', 500); }],
  ];
  for (const [label, change, projection = created, late] of cases) await t.test(label, async () => {
    const block = structuredClone(node.facts.block);
    change();
    try {
      const result = await read(projection);
      unestablished(result);
      // The CREATE passes, but this fixture has no matching DEM transfer.
      if (late) assert.match(result.nativeReadStatus, /^payment-/);
    } finally { node.facts.tx = restoredTx(); node.facts.block = block; node.fail('getBlockByNumber', undefined); }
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
  for (const [label, change, projection = created, late] of cases) await t.test(`the payment caller keeps the paid purchase on ${label}`, async (t) => {
    const world = designateCaller(t, { node, consumer, agreement, sellerWriter, paymentProjection: projection, tx: TX, observedAt: FIRST_OBSERVATION_MS });
    const block = structuredClone(node.facts.block);
    change();
    try {
      await world.service.recheck(world.operation, { verifiedAt: 'TEST', reportedTxHash: TX.txHash, observation: { observation: { blockNumber: TX.blockNumber } } });
      const stored = world.ops.get(world.operation.accountId, world.operation.id), before = world.operation.state.protocol;
      const reads = world.ops.history(world.operation.id).filter((event) => event.type === 'protocol_chain-readback');
      if (late) assert.ok(node.sites().filter(site => site === 'getTransactionStatus').length > 2, 'the transfer was checked after the two CREATE reads');
      assert.equal(reads.length, 1, 'the caller reached the payment evidence read once');
      assert.equal(reads[0].data.outcome, 'indeterminate', 'the failure is indeterminate, not a seller contradiction');
      assert.equal(stored.status, 'settled_verified', 'the paid purchase keeps its status');
      assert.equal(stored.state.protocol.stage, 'delivered', 'the verified delivery stage is kept');
      assert.deepEqual(stored.state.protocol.delivery, before.delivery, 'the verified delivery is kept');
      assert.deepEqual(stored.state.protocol.paymentEvidence, before.paymentEvidence, 'the verified payment state is kept');
      assert.deepEqual(stored.state.protocol.chainReadback, before.chainReadback, 'the retained payment projection is kept');
      assert.equal(world.asked.sessionPolicy + world.asked.endpointProof, 0, 'the seller is not asked again');
      assert.equal(paymentOffers, 0, 'the wallet is never asked to anchor another payment');
    } finally { node.facts.tx = restoredTx(); node.facts.block = block; node.fail('getBlockByNumber', undefined); }
  });
  assert.equal(paymentOffers, 0, 'no payment is offered again');
});

// The paid purchase the native payment-evidence caller re-reads: a real protocol
// service over a durable purchase store, with one retained payment CREATE, one
// verified delivery and one retained seller answer. The caller's own Agreement
// readback is supplied by the test cache so each case reaches only the payment
// evidence read under test.
const CALLER_AUTHORITY = 'TEST-RUN-native-payment-caller';
/**
 * Builds a settled, delivered purchase whose retained payment projection is
 * `paymentProjection`, and returns the protocol service, its operation store and
 * the operation. `asked` counts every seller capability the caller reaches, so a
 * test can prove no second payment is offered.
 */
function designateCaller(t, { node, consumer, agreement, sellerWriter, paymentProjection, tx, observedAt }) {
  const directory = mkdtempSync(join(tmpdir(), 'native-payment-caller-'));
  const db = openDatabase(join(directory, 'state.sqlite'));
  t.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
  const ops = createOperationStore({ db, handoffSecret: 'TEST-native-payment-caller-secret-000001' });
  db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run('TEST-buyer', 'TEST', 'TEST-buyer', new Date().toISOString());
  const seller = sellerWriter.claim, jobId = agreement.jobId;
  const payout = agreement.terms.payoutBindings[0], evidenceAddress = paymentEvidenceAddress(jobId, payout.railId, payout.phaseIndex);
  const agreementAddress = fixedPriceAgreementLogicalAddress(jobId), agreementHash = contentHash(agreement);
  const agreementReceipt = { receiptVersion: '1', substrate: 'TEST', finalityProfile: 'TEST', logicalAddress: agreementAddress,
    contentHash: agreementHash, nativeAddress: 'stor-agreement', transactionRef: { kind: 'demos-storage-program', value: 'a'.repeat(64) },
    writer: seller, nonce: '1', state: 'finalized', observationDisposition: 'established', observedAt,
    blockRef: { id: 'b'.repeat(64), height: '1', timestamp: observedAt }, evidence: { kind: 'demos-bft-write-proof-v1', value: 'TEST' } };
  const chainReadback = { [evidenceAddress]: structuredClone(paymentProjection), [deliverableAddress(jobId)]: { TEST: 'retained deliverable' } };
  const asked = { sessionPolicy: 0, endpointProof: 0 };
  const sellerTransport = createSourceDemoSellerTransport({ authority: 'TEST-caller',
    sessionPolicyFor: () => { asked.sessionPolicy += 1; return {}; },
    endpointProofFor: () => { asked.endpointProof += 1; return {}; }, effectBoundary: readOnlyBoundary });
  const commitment = createDevnetNativeCommitmentCapability({ authority: CALLER_AUTHORITY });
  const terms = { buyer: { wallet: `0x${'b'.repeat(64)}` }, seller: { payee: seller, claim: seller },
    price: { amountOs: '2500000000' }, listing: { listingId: 'TEST-caller', version: 1, contentHash: '1'.repeat(64) },
    network: 'testnet', rail: payout.railId, domain: { mode: 'public-chain-read', chainIdentity: node.sourceCapability.pins.chainIdentity },
    protocol: { transportBinding: node.sourceCapability.transportBinding, jobId, profile: 'dacs-chatgpt-plugin/sr2-wallet-agreement/v1',
      sellerAgent: 'https://seller.invalid', sellerCommitment: DEVNET_NATIVE_COMMITMENT_MARKER, sellerAgreementProjection: SELLER_SR2_PUBLIC_PROJECTION,
      nativePayment: NATIVE_AGREEMENT_PAYMENT, nativePaymentEvidence: NATIVE_PAYMENT_EVIDENCE, sellerTransport: sellerTransport.declaration } };
  const protocol = { stage: 'delivered', signatures: { agreement: 'TEST-signature' },
    planned: { plan: { agreementHash }, anchorAddress: agreementAddress }, listing: { listingId: 'TEST-caller', listingVersion: 1 },
    agreement: { artifact: agreement, hash: agreementHash, ref: { anchor: { locator: agreementAddress } }, anchorReceipt: agreementReceipt, signedProjection: { hash: 'a'.repeat(64) } },
    delivery: { status: 'delivered', deliverableRef: { anchor: { kind: 'storage-program', locator: deliverableAddress(jobId) }, contentHash: 'd'.repeat(64) },
      payloadHash: 'd'.repeat(64), evidenceHash: 'e'.repeat(64), fulfilmentId: 'TEST', report: { settlementId: 'TEST-settlement' }, anchorReceipt: { TEST: 'receipt' } },
    nativeEvidence: { status: 'verified' },
    paymentEvidence: { ref: { anchor: { kind: 'storage-program', locator: evidenceAddress }, contentHash: 'c'.repeat(64) }, anchorReceipt: { TEST: 'payment-receipt' },
      txHash: tx.txHash, blockNumber: tx.blockNumber },
    sellerAnswer: { status: 'delivered', delivery: { status: 'delivered' }, signedProjection: structuredClone(paymentProjection) },
    sessionDelegation: { payload: { expiresAt: observedAt + 3_600_000 } }, commitment: { committedAt: observedAt - 1000 }, chainReadback };
  const operation = ops.createIdempotent({ accountId: 'TEST-buyer', kind: 'purchase', idempotencyKey: 'TEST-native-payment-caller', request: {},
    status: 'settled_verified', terms, termsHash: 'f'.repeat(64), state: { protocol }, expiresAt: new Date(observedAt + 3_600_000).toISOString() }).operation;
  const readbackCache = { read: async () => ({ disposition: 'present',
    native: { receipt: agreementReceipt, nativeAddress: agreementReceipt.nativeAddress, txRef: { writeTxHash: agreementReceipt.transactionRef.value } } }) };
  const service = createProtocolPurchases({ db, ops, coordinates: { unresolvedForSender: () => [] },
    dacsProtocol: { walletAgreement: { sourceCapability: node.sourceCapability, rpcUrl: node.sourceCapability.pins.endpoint,
      journal: { get: async () => null, put: async () => { throw new Error('TEST read-only journal'); }, entries: async () => [], withWalletLock: (_key, work) => work() },
      bridgeFor: () => ({}) }, nativeSellerCommitment: commitment, nativeAgreementPayment: node.sourceCapability,
      nativePaymentEvidence: consumer, sellerTransport }, readbackCache, listingVerifier: { verify: async () => { throw new Error('TEST no Listing read'); } },
    service: { kind: 'fixed-text' }, store: { transaction, isUniqueViolation }, buyerAccess: { assertWallet() {} }, feeCeilingOs: '50000000000',
    chain: { getTransactionFees: async () => 1n }, receiptFeeCeilings: { payFeeCeilingOs: '1000', anchorFeeCeilingOs: '2000' }, buyerMandateCapOs: '100000000000' });
  return { service, ops, operation, asked };
}
