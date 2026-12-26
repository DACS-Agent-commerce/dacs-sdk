import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { canonicalize, contentHash, isCompositeVerificationRecord, isSettlementEvidence, sha256Hex } from '@kynesyslabs/dacs';
import { signingBytesFor } from '@kynesyslabs/dacs/ingress/v1';
import { DEM_RAIL_RECORD, attachIdentityPresentation, buildUnsignedIdentityBundle } from '../src/dacs/listing.mjs';
import { evaluateCompletionReadiness } from '../src/dacs/completion-readiness.mjs';
import { isNativeDeliveryEvidence } from '../src/dacs/delivery-evidence.mjs';
import { commitmentRecordContradicts } from '../src/devnet-demo/commitment-consumer.mjs';
import { fetchBoundedJson } from '../src/util/http.mjs';
import { fixtureListing } from './fixtures/listings.mjs';

const row = JSON.parse(readFileSync(new URL('./fixtures/agreement-delivery-row.json', import.meta.url), 'utf8'));
const agreement = JSON.parse(row.requestBytes).transaction.content.data[1].data;
const { jobId, listingRef, parties, terms } = agreement;
const [buyer, seller] = parties.map((party) => party.primaryClaim);
const address = '0x' + buyer.split(':').at(-1);
const value = agreement.signatures[0].value;
const signature = { algorithm: 'ed25519', signer: seller, value };
const listing = fixtureListing({ claim: seller, signBytes: () => Buffer.from(value, 'base64url') }, { now: agreement.generatedAt });
const commitment = { finalityCommitmentVersion: '1', jobId, agreementHash: contentHash(agreement), listingRef,
  parties: [buyer, seller], pattern: 'fixed-price', createdAt: 1, signature };
const vet = { recordVersion: '1', jobId, evaluatedParty: buyer, bundleHash: parties[0].bundleHash,
  requirementHash: listingRef.contentHash, freshness: [], supplementary: [], dealSpecific: [], overallDecision: 'pass',
  generatedAt: 1, signature };
const logicalAddress = 'dacs4:evidence:' + jobId;
const delivery = { evidenceVersion: '1', jobId, phase: 'deliver-storage-program', outcome: 'success',
  dacsSdkAuditSourceHash: listingRef.contentHash, deliverableContentHash: terms.deliverable.hash,
  deliverableAnchor: { kind: 'storage-program', locator: 'dacs4:deliverable:' + jobId }, observedAt: 2, signature };

function observeVerification(t, read = bytes => Buffer.from(bytes).toString('utf8')) {
  const messages = [];
  const original = crypto.verify;
  crypto.verify = (_algorithm, bytes) => { messages.push(read(bytes)); return true; };
  syncBuiltinESMExports();
  t.after(() => { crypto.verify = original; syncBuiltinESMExports(); });
  return messages;
}

test('stays the same: the evidence reader refuses repeated member names in Vet and evidence replies', async () => {
  assert.ok(isCompositeVerificationRecord(vet));
  assert.ok(isSettlementEvidence(delivery));
  for (const record of [vet, delivery]) {
    const body = '{"jobId":' + JSON.stringify(jobId) + ',' + JSON.stringify(record).slice(1);
    const fetchImpl = async () => new Response(body, { headers: { 'content-type': 'application/json' } });
    await assert.rejects(fetchBoundedJson('https://fixture.invalid/', { fetchImpl, timeoutMs: 1000, maxBytes: 24 * 1024 }),
      { kind: 'invalid', code: 'DUPLICATE-MEMBER' });
  }
});

test('stays the same: delivery checks only evidence for the named writer and address', (t) => {
  const messages = observeVerification(t);
  const marker = { listingId: listing.listingId, listingVersion: 1, listingContentHash: contentHash(listing), revokedAt: 1, signature };
  for (const record of [listing, marker, listing.seller.identity, vet, JSON.parse(DEM_RAIL_RECORD.text).rail, agreement, commitment]) {
    assert.equal(isNativeDeliveryEvidence(record, seller, logicalAddress), false);
  }
  assert.equal(isNativeDeliveryEvidence(delivery, buyer, logicalAddress), false);
  assert.equal(isNativeDeliveryEvidence(delivery, seller, logicalAddress + 'x'), false);
  assert.deepEqual(messages, []);
  assert.equal(isNativeDeliveryEvidence(delivery, seller, logicalAddress), true);
  assert.deepEqual(messages, ['dacs-evidence:v1:' + contentHash(delivery)]);
});

test('an invalid presentation or a changed bundle hash stops before verification', (t) => {
  const messages = observeVerification(t);
  const input = { address, presentedAt: 1, sessionNonce: 'a'.repeat(64) };
  assert.throws(() => buildUnsignedIdentityBundle({ ...input, presentedAt: -1 }), /SIGNING-RECORD-INVALID/);
  const unsigned = buildUnsignedIdentityBundle(input);
  assert.throws(() => attachIdentityPresentation({ ...unsigned, bundleHash: 'b'.repeat(64) }, value), /signed scope/);
  assert.deepEqual(messages, []);
});

function agreementCheck(artifact) {
  const operation = { terms: { protocol: { jobId }, buyer: { wallet: address }, seller: { claim: seller, payee: terms.payoutBindings[0].payeeAddress },
    price: terms.price, listing: listingRef }, state: { protocol: { agreement: { artifact, hash: contentHash(artifact) } } } };
  return evaluateCompletionReadiness(operation).requirements.find((item) => item.id === 'agreement.signed').code;
}

test('an unreadable commitment cannot contradict the purchase', (t) => {
  const messages = observeVerification(t);
  const pin = { listingId: listing.listingId, version: listing.listingVersion, contentHash: contentHash(listing) };
  const bound = { ...agreement, listingRef: pin };
  const context = { agreement: bound, listing, session: { orchestrator: seller } };
  const other = { ...commitment, listingRef: pin, agreementHash: 'b'.repeat(64) };
  assert.equal(commitmentRecordContradicts({ ...other, signature: { ...signature, signer: buyer } }, context), false);
  assert.equal(commitmentRecordContradicts({ ...other, finalityCommitmentVersion: '2' }, context), false);
  assert.deepEqual(messages, []);
  assert.equal(commitmentRecordContradicts(other, context), true);
  assert.deepEqual(messages, ['dacs-finality-commitment:v1:' + contentHash(other)]);
});

test('the buyer presents and checks the exact bytes of a fixed purchase', t => {
  const seen = observeVerification(t, bytes => Buffer.from(bytes));
  const identity = buildUnsignedIdentityBundle({ address, presentedAt: agreement.generatedAt, sessionNonce: sha256Hex(jobId) });
  const presentation = Buffer.from('dacs-bundle-presentation:v1:' + sha256Hex(canonicalize(identity.bundle)));
  assert.deepEqual(Buffer.from(identity.message), presentation);
  attachIdentityPresentation(identity, value);
  assert.equal(agreementCheck(agreement), 'agreement.signatures-verified');
  commitmentRecordContradicts(commitment, { agreement, listing, session: { orchestrator: seller } });
  assert.equal(isNativeDeliveryEvidence(delivery, seller, logicalAddress), true);

  function expected(domain, record) {
    const scope = { ...record };
    delete scope.signature;
    delete scope.signatures;
    return Buffer.from(domain + sha256Hex(canonicalize(scope)));
  }
  assert.deepEqual(seen, [
    presentation, ...agreement.signatures.map(() => expected('dacs-payee-bound-agreement:v1:', agreement)),
    expected('dacs-finality-commitment:v1:', commitment), expected('dacs-evidence:v1:', delivery),
  ]);
});

test('the buyer checks the exact domain and hash for each purchase record', (t) => {
  const messages = observeVerification(t);
  let seed = 0x5eeda11;
  for (let i = 0; i <= 2000; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const presentedAt = i ? seed : agreement.generatedAt;
    const unsigned = buildUnsignedIdentityBundle({ address, presentedAt, sessionNonce: sha256Hex(String(seed)) });
    const hash = sha256Hex(canonicalize(unsigned.bundle));
    const message = 'dacs-bundle-presentation:v1:' + hash;
    assert.equal(unsigned.bundleHash, hash);
    assert.equal(unsigned.message, message);
    attachIdentityPresentation(unsigned, value);

    const artifact = i ? { ...agreement, generatedAt: seed } : agreement;
    const record = i ? { ...commitment, createdAt: seed } : commitment;
    const evidence = i ? { ...delivery, observedAt: seed } : delivery;
    assert.equal(agreementCheck(artifact), 'agreement.signatures-verified');
    commitmentRecordContradicts(record, { agreement, listing, session: { orchestrator: seller } });
    assert.equal(isNativeDeliveryEvidence(evidence, seller, logicalAddress), true);
    assert.deepEqual(messages.splice(0), [message, ...artifact.signatures.map(() => 'dacs-payee-bound-agreement:v1:' + contentHash(artifact)),
      'dacs-finality-commitment:v1:' + contentHash(record), 'dacs-evidence:v1:' + contentHash(evidence)]);

    const payment = { evidenceVersion: '1', jobId, phase: 'pay-dem', outcome: 'success', observedAt: presentedAt, signature,
      paymentTxRefs: [{ kind: 'demos', txHash: hash, blockNumber: seed }], paymentAmount: terms.price,
      settlementFinality: { model: 'bft-final', finalityObservedAt: presentedAt } };
    const input = signingBytesFor(payment, 'SettlementEvidence', isSettlementEvidence);
    assert.equal(input.ok, true);
    assert.equal(input.value.recordHash, contentHash(payment));
    assert.deepEqual(input.value.bytes, new TextEncoder().encode('dacs-evidence:v1:' + contentHash(payment)));
  }
});

test('attachIdentityPresentation reads presentedBy once from the caller object', (t) => {
  observeVerification(t);
  const input = { address, presentedAt: 1, sessionNonce: 'a'.repeat(64) };
  const unsigned = buildUnsignedIdentityBundle(input);
  let reads = 0;
  const bundle = { ...unsigned.bundle };
  Object.defineProperty(bundle, 'presentedBy', {
    enumerable: true,
    get() { return ++reads === 1 ? buyer : seller; },
  });
  const signed = attachIdentityPresentation({ bundle, bundleHash: unsigned.bundleHash }, value);
  assert.equal(reads, 1);
  assert.equal(signed.presentedBy, buyer);
  assert.equal(signed.presentation.signatures[0].ref, buyer);
});
