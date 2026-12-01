// F-08 / F-09 behavioral contract, paired with the seller suite of the same name.
// A malformed writer is a coded invalid refusal. verifyReceipt "invalid" is a
// terminal authenticated rejection, and the Agreement reader does not retry it.
import { register } from 'node:module';
import test from 'node:test';
import assert from 'node:assert/strict';
import { contentHash } from '@kynesyslabs/dacs';
import { createDemosSr2Adapter, createInMemoryDemosSr2Journal, DemosSr2Error } from '../src/dacs/demos-sr2-adapter.mjs';
import { createSellerSr2AgreementAnchor } from '../src/dacs/seller-sr2-agreement-consumer.mjs';
import { WalletFormatError } from '../src/signatures.mjs';
import { createDevnetAgreementTransport, createDevnetSettlementTransport, DEVNET_SETTLEMENT_POLICY } from '../src/wallet/devnet-native-transport.mjs';

const STUB = Symbol.for('dacs.f08f09.clientAdapter');
register(new URL('./helpers/sr2-disposition-loader.mjs', import.meta.url), import.meta.url);
const { createNativePaymentEvidenceConsumer } = await import('../src/dacs/native-payment-evidence-consumer.mjs');

const ENDPOINT = 'https://rpc.invalid/';
const LOGICAL = 'dacs4:deliverable:01HZY3K8V9Q2W4E6R7T8Y9X0AB';
const MALFORMED = 'not-a-claim';
const WRITER = 'did:demos:agent:' + 'ab'.repeat(32);
const SELLER = 'did:demos:agent:' + 'a'.repeat(64);
const CHAIN = 'f'.repeat(64);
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
const transportJournal = { get: async () => null, put: async () => { throw new Error('read only'); }, entries: async () => [], withWalletLock: (_k, work) => work() };
const transportOwner = { getContext() { throw new Error('unused'); }, acquireConnectionFence() { throw new Error('unused'); } };
const agreementSource = createDevnetAgreementTransport({
  expected: { network: 'testnet', chainIdentity: CHAIN, pinVersion: 'TEST-1', endpoint: ENDPOINT, transportAuthority: 'TEST-owner' },
  transportOwner, journal: transportJournal,
});
const settlementSource = createDevnetSettlementTransport({
  settlementPublication: { policy: DEVNET_SETTLEMENT_POLICY, artifactKind: 'SettlementEvidence', phase: 'pay-dem', railId: 'demos-native:DEM', phaseIndex: 2, authority: 'TEST-review' },
  expected: { network: 'testnet', chainIdentity: CHAIN, pinVersion: 'TEST-1', endpoint: ENDPOINT, transportAuthority: 'TEST-owner' },
  transportOwner, journal: transportJournal,
});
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
  assert.equal(error instanceof WalletFormatError, false);
  assert.equal(error.code, 'invalid');
  assert.equal(error.cause instanceof WalletFormatError, true);
  assert.equal(error.message, error.cause.message);
  return true;
}

function adapter() {
  return createDemosSr2Adapter({
    rpcUrl: ENDPOINT, sourceCapability: agreementSource, journal: createInMemoryDemosSr2Journal(),
    fetchImpl: async () => { throw new Error('must not fetch'); },
  });
}

test('read and recheck reject a malformed writer as coded invalid and keep the format error', async () => {
  const reader = adapter();
  await assert.rejects(reader.read(LOGICAL, { expectedWriter: MALFORMED }), assertCodedInvalid);
  await assert.rejects(reader.recheck(receipt, { expectedWriter: MALFORMED }), assertCodedInvalid);
});

test('verifyReceipt answers invalid for a malformed writer and does not throw', async () => {
  const reader = adapter();
  assert.equal(await reader.verifyReceipt({
    receipt, logicalAddress: LOGICAL, artifact, expectedWriter: MALFORMED, artifactKind: 'SettlementEvidence',
  }), 'invalid');
});

test('a well-formed writer that cannot be observed stays indeterminate', async () => {
  const reader = adapter();
  await assert.rejects(reader.read(LOGICAL, { expectedWriter: WRITER }), (error) => {
    assert.equal(error instanceof DemosSr2Error, true);
    assert.equal(error.code, 'indeterminate');
    assert.equal(error.cause instanceof WalletFormatError, false);
    return true;
  });
});

test('the Agreement reader treats a malformed writer as a terminal rejection', async () => {
  const anchor = createSellerSr2AgreementAnchor({ reader: adapter() });
  const read = await anchor.readAgreement({ logicalAddress: LOGICAL, writer: MALFORMED, agreementHash: hash });
  assert.equal(read.disposition, 'rejected');
  assert.equal(read.authenticated, true);
  assert.match(read.reason, /SR-2 Agreement read: invalid:/);
  const recheck = await anchor.recheckAgreement({
    logicalAddress: LOGICAL, writer: MALFORMED, agreementHash: hash, receipt: { logicalAddress: LOGICAL, contentHash: hash },
  });
  assert.equal(recheck.disposition, 'rejected');
  assert.equal(recheck.authenticated, true);
  assert.match(recheck.reason, /SR-2 Agreement recheck: invalid:/);
});

test('the Agreement reader still retries an unmarked invalid chain answer', async () => {
  const anchor = createSellerSr2AgreementAnchor({ reader: {
    read: async () => { throw new DemosSr2Error('invalid', 'unverified node bytes'); },
    recheck: async () => { throw new DemosSr2Error('invalid', 'unverified node bytes'); },
    verifyReceipt: async () => 'valid',
  } });
  const result = await anchor.readAgreement({ logicalAddress: LOGICAL, writer: WRITER, agreementHash: hash });
  assert.equal(result.disposition, 'indeterminate');
  assert.notEqual(result.authenticated, true);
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
  return createNativePaymentEvidenceConsumer({ rpcUrl: settlementSource.pins.endpoint, sourceCapability: settlementSource });
}

const evidenceInput = () => ({
  agreement, writer: SELLER, txHash: 'c'.repeat(64), blockNumber: 10, committedAt: 1,
  signedProjection: { hash: 'c'.repeat(64) },
});

test('verifyReceipt invalid is a terminal authenticated rejection', async (t) => {
  t.after(() => { delete globalThis[STUB]; });
  const result = await consumer(async () => 'invalid').readEvidence(evidenceInput());
  assert.deepEqual(result, {
    disposition: 'rejected', authenticated: true, nativeReadStatus: 'receipt-invalid',
    reason: 'native-payment-evidence-receipt-invalid',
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
