// F-08 / F-09 behavioral contract, paired with the client suite of the same name.
// A malformed writer is a coded invalid refusal. verifyReceipt "invalid" is a
// terminal authenticated rejection on the fresh path and the retained path.
import { register } from 'node:module';
import test from 'node:test';
import assert from 'node:assert/strict';
import { contentHash } from '@kynesyslabs/dacs';
import { createDemosSr2Adapter, createInMemoryDemosSr2Journal, DemosSr2Error } from '../src/dacs/demos-sr2-adapter.mjs';
import { DemosClaimFormatError } from '../src/dacs/demos-claims.mjs';

const STUB = Symbol.for('dacs.f08f09.sellerAdapter');
register(new URL('./helpers/sr2-disposition-loader.mjs', import.meta.url), import.meta.url);
const { createNativePaymentEvidenceConsumer } = await import('../src/dacs/native-payment-evidence-consumer.mjs');

const LOGICAL = 'dacs4:deliverable:01HZY3K8V9Q2W4E6R7T8Y9X0AB';
const MALFORMED = 'not-a-claim';
const WRITER = 'did:demos:agent:' + 'ab'.repeat(32);
const SELLER = 'did:demos:agent:' + 'a'.repeat(64);
const artifact = { report: 'TEST writer format' };
const hash = contentHash(artifact);
const receipt = {
  receiptVersion: '1', substrate: 'demos', finalityProfile: 'demos-bft-confirmed-native-read',
  logicalAddress: LOGICAL, nativeAddress: 'stor-' + 'ab'.repeat(20), contentHash: hash,
  transactionRef: { kind: 'demos-storage-program', value: 'cd'.repeat(32) },
  writer: MALFORMED, nonce: '1', state: 'finalized', observationDisposition: 'established', observedAt: 1,
  blockRef: { id: 'ef'.repeat(32), height: '1', timestamp: 1 },
  evidence: { kind: 'demos-bft-write-proof-v1', value: 'TEST' },
};
const agreement = {
  jobId: '01HZY3K8V9Q2W4E6R7T8Y9X0AB',
  parties: [
    { role: 'buyer', primaryClaim: 'did:demos:agent:' + 'e'.repeat(64) },
    { role: 'seller', primaryClaim: SELLER },
  ],
  terms: {
    price: { amount: '2.5', currency: 'DEM' }, deadline: 1_780_000_000_000,
    payoutBindings: [{ payeeAddress: SELLER, phaseIndex: 2, railId: 'demos-native:DEM' }],
  },
};

function assertCodedInvalid(error) {
  assert.equal(error instanceof DemosSr2Error, true);
  assert.equal(error instanceof DemosClaimFormatError, false);
  assert.equal(error.code, 'invalid');
  assert.equal(error.cause instanceof DemosClaimFormatError, true);
  assert.equal(error.message, error.cause.message);
  return true;
}

function adapter() {
  let fetches = 0;
  const created = createDemosSr2Adapter({
    rpcUrl: 'http://127.0.0.1:9922/', journal: createInMemoryDemosSr2Journal(),
    fetchImpl: async () => { fetches += 1; throw new Error('must not fetch'); },
  });
  return { adapter: created, fetches: () => fetches };
}

test('read and recheck reject a malformed writer as coded invalid and keep the format error', async () => {
  const f = adapter();
  await assert.rejects(f.adapter.read(LOGICAL, { expectedWriter: MALFORMED }), assertCodedInvalid);
  await assert.rejects(f.adapter.recheck(receipt, { expectedWriter: MALFORMED }), assertCodedInvalid);
  assert.equal(f.fetches(), 0);
});

test('verifyReceipt answers invalid for a malformed writer and does not throw', async () => {
  const f = adapter();
  assert.equal(await f.adapter.verifyReceipt({
    receipt, logicalAddress: LOGICAL, artifact, expectedWriter: MALFORMED, artifactKind: 'SettlementEvidence', receiptContentHash: hash,
  }), 'invalid');
  assert.equal(f.fetches(), 0);
});

test('a well-formed writer that cannot be observed stays indeterminate', async () => {
  const f = adapter();
  await assert.rejects(f.adapter.read(LOGICAL, { expectedWriter: WRITER }), (error) => {
    assert.equal(error instanceof DemosSr2Error, true);
    assert.equal(error.code, 'indeterminate');
    assert.equal(error.cause instanceof DemosClaimFormatError, false);
    return true;
  });
});

function presentReader(verifyReceipt) {
  return {
    read: async () => ({ status: 'present', artifact: { report: 'TEST evidence' }, artifactKind: 'SettlementEvidence', receipt: { logicalAddress: LOGICAL } }),
    recheck: async () => ({ status: 'present' }),
    verifyReceipt,
  };
}

function consumer(verifyReceipt) {
  globalThis[STUB] = () => presentReader(verifyReceipt);
  return createNativePaymentEvidenceConsumer({ rpcUrl: 'http://127.0.0.1:9922/', fetchImpl: async () => { throw new Error('stub must not fetch'); } });
}

const evidenceInput = (extra = {}) => ({
  agreement, writer: SELLER, txHash: 'c'.repeat(64), blockNumber: 10, committedAt: 1,
  signedProjection: { hash: 'c'.repeat(64) }, ...extra,
});

for (const answerProjectionOnly of [false, true]) {
  test(`verifyReceipt invalid is a terminal authenticated rejection when answerProjectionOnly=${answerProjectionOnly}`, async (t) => {
    t.after(() => { delete globalThis[STUB]; });
    const result = await consumer(async () => 'invalid').readEvidence(evidenceInput({ answerProjectionOnly }));
    assert.deepEqual(result, {
      disposition: 'rejected', authenticated: true, nativeReadStatus: 'receipt-invalid',
      reason: 'native-payment-evidence-receipt-invalid',
    });
  });
}

test('a retained verifyReceipt invalid is the same terminal rejection', async (t) => {
  t.after(() => { delete globalThis[STUB]; });
  let calls = 0;
  const result = await consumer(async () => (++calls === 1 ? 'valid' : 'invalid')).readEvidence(evidenceInput({ retainedReceipt: { logicalAddress: LOGICAL } }));
  assert.equal(calls, 2);
  assert.deepEqual(result, {
    disposition: 'rejected', authenticated: true, nativeReadStatus: 'receipt-invalid',
    reason: 'native-retained-receipt-invalid',
  });
});

test('verifyReceipt indeterminate stays retryable and unauthenticated', async (t) => {
  t.after(() => { delete globalThis[STUB]; });
  const result = await consumer(async () => 'indeterminate').readEvidence(evidenceInput());
  assert.deepEqual(result, {
    disposition: 'indeterminate', nativeReadStatus: 'receipt-indeterminate',
    reason: 'native-payment-evidence-receipt-indeterminate',
  });
});
