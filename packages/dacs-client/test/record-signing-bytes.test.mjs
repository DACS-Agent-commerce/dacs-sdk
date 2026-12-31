import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { ARTIFACT_SEPARATORS, canonicalize, contentHash, isCompositeVerificationRecord, isSettlementEvidence, paymentEvidenceAddress, sha256Hex, signComponentArtifact } from '@kynesyslabs/dacs';
import { signingBytesFor } from '@kynesyslabs/dacs/ingress/v1';
import { DEM_RAIL_RECORD, attachIdentityPresentation, buildUnsignedIdentityBundle } from '../src/dacs/listing.mjs';
import { evaluateCompletionReadiness } from '../src/dacs/completion-readiness.mjs';
import { isNativeDeliveryEvidence } from '../src/dacs/delivery-evidence.mjs';
import { createDemosSr2WalletBridge, readClaimedAgreementCreate } from '../src/dacs/demos-sr2-wallet-bridge.mjs';
import { commitmentFixtureNode, SELLER } from './helpers/commitment-fixture-node.mjs';
import { commitmentRecordContradicts } from '../src/devnet-demo/commitment-consumer.mjs';
import { fetchBoundedJson } from '../src/util/http.mjs';
import { createDevnetSettlementTransport, DEVNET_SETTLEMENT_POLICY } from '../src/wallet/devnet-native-transport.mjs';
import { fixtureListing } from './fixtures/listings.mjs';
import { readOnlyBoundary } from './helpers/read-only-boundary.mjs';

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

function observeVerification(t, validOrRead = true) {
  const valid = typeof validOrRead === 'function' ? true : validOrRead;
  const read = typeof validOrRead === 'function' ? validOrRead : bytes => Buffer.from(bytes).toString('utf8');
  const messages = [];
  const original = crypto.verify;
  crypto.verify = (_algorithm, bytes) => { messages.push(read(bytes)); return valid; };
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

function agreementCheck(artifact, paired = false) {
  const operation = { terms: { protocol: { jobId, ...(paired ? { partyCheck: 'two-sided' } : {}) }, buyer: { wallet: address }, seller: { claim: seller, payee: terms.payoutBindings[0].payeeAddress },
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

test('a failed signature establishes neither a commitment contradiction nor authority to send evidence', async t => {
  const { sourceCapability, projection, trace } = await commitmentFixtureNode({ settlement: true });
  t.after(() => sourceCapability.close());
  const messages = observeVerification(t, false);
  const pin = { listingId: listing.listingId, version: listing.listingVersion, contentHash: contentHash(listing) };
  const other = { ...commitment, listingRef: pin, agreementHash: 'b'.repeat(64) };
  assert.equal(commitmentRecordContradicts(other, { agreement: { ...agreement, listingRef: pin }, listing, session: { orchestrator: seller } }), false);

  const artifact = { evidenceVersion: '1', jobId, phase: 'pay-dem', outcome: 'success', observedAt: 2, signature,
    paymentTxRefs: [{ kind: 'demos', txHash: 'b'.repeat(64), blockNumber: 1 }], paymentAmount: terms.price,
    settlementFinality: { model: 'bft-final', finalityObservedAt: 2 } };
  const logicalAddress = paymentEvidenceAddress(jobId, 'demos-native:DEM', 2);
  const artifactKind = 'SettlementEvidence';
  await assert.rejects(readClaimedAgreementCreate({ sourceCapability }, { artifactKind, artifact, logicalAddress, writer: seller }, {}),
    { code: 'invalid' });
  const tx = structuredClone(projection);
  tx.content.from = '0x' + seller.split(':').at(-1);
  const create = tx.content.data[1];
  create.data = artifact;
  create.acl = { mode: 'public' };
  create.metadata = { logicalAddress, artifactKind, contentHash: contentHash(artifact),
    networkBinding: sourceCapability.profile('https://buyer.invalid').transportBinding };
  tx.hash = sha256Hex(JSON.stringify(tx.content));
  await assert.rejects(sourceCapability.rpc({ method: 'execute', params: [{ extra: 'confirmTx', data: tx }] }, {}), { code: 'native_only' });
  const evidence = 'dacs-evidence:v1:' + contentHash(artifact);
  assert.deepEqual(messages, ['dacs-finality-commitment:v1:' + contentHash(other), evidence, evidence]);
  assert.deepEqual(trace, []);
});

test('a contradiction needs a verified commitment signature', (t) => {
  const messages = observeVerification(t, false);
  const pin = { listingId: listing.listingId, version: listing.listingVersion, contentHash: contentHash(listing) };
  const other = { ...commitment, listingRef: pin, agreementHash: 'b'.repeat(64) };
  const context = { agreement: { ...agreement, listingRef: pin }, listing, session: { orchestrator: seller } };
  assert.equal(commitmentRecordContradicts(other, context), false);
  assert.deepEqual(messages, ['dacs-finality-commitment:v1:' + contentHash(other)]);
});

test('only a valid bundle and canonical delivery signature reach verification', (t) => {
  const messages = observeVerification(t);
  const unsigned = buildUnsignedIdentityBundle({ address, presentedAt: 1, sessionNonce: 'a'.repeat(64) });
  const bundle = { ...unsigned.bundle, claims: [] };
  assert.throws(() => attachIdentityPresentation({ bundle, bundleHash: sha256Hex(canonicalize(bundle)) }, value), /signed scope/);
  const padded = { ...delivery, signature: { ...signature, value: value + ' ' } };
  assert.equal(isNativeDeliveryEvidence(padded, seller, logicalAddress), false);
  assert.deepEqual(messages, []);
});

const payment = { evidenceVersion: '1', jobId, phase: 'pay-dem', outcome: 'success', observedAt: 1, signature,
  paymentTxRefs: [{ kind: 'demos', txHash: listingRef.contentHash, blockNumber: 1 }], paymentAmount: terms.price,
  settlementFinality: { model: 'bft-final', finalityObservedAt: 1 } };
const paymentAddress = paymentEvidenceAddress(jobId, 'demos-native:DEM', 2);

function paymentPaths(t, artifact = payment, writer = seller) {
  const unused = () => assert.fail('unexpected external operation');
  const journal = { get: unused, put: unused, entries: unused, withWalletLock: unused };
  const expected = { network: 'testnet', chainIdentity: 'a'.repeat(64), pinVersion: 'TEST-pay',
    endpoint: 'https://payment.invalid/', transportAuthority: 'TEST-pay' };
  const transport = createDevnetSettlementTransport({ expected, boundary: readOnlyBoundary, journal, fetchImpl: unused,
    transportOwner: { getContext: unused, acquireConnectionFence: unused },
    settlementPublication: { policy: DEVNET_SETTLEMENT_POLICY, artifactKind: 'SettlementEvidence', phase: 'pay-dem',
      railId: 'demos-native:DEM', phaseIndex: 2, authority: 'TEST-pay' } });
  t.after(() => transport.close());
  const bridge = createDemosSr2WalletBridge({ network: expected.network, rpcUrl: expected.endpoint, journal, sourceCapability: transport,
    fetchImpl: unused, walletFactory: () => ({ getPublicAccount: () => null, getWriteProfile: unused, request: unused }) });
  const anchor = () => bridge.anchor({ artifact, artifactKind: 'SettlementEvidence', logicalAddress: paymentAddress, writer });
  const confirm = (hash) => {
    const metadata = { artifactKind: 'SettlementEvidence', contentHash: hash, logicalAddress: paymentAddress,
      networkBinding: transport.profile().transportBinding };
    const op = { operation: 'CREATE_STORAGE_PROGRAM', storageAddress: paymentAddress, salt: '', encoding: 'json',
      acl: { mode: 'public' }, metadata, data: artifact };
    const content = { type: 'storageProgram', from: '0x' + writer.split(':').at(-1), to: op.storageAddress,
      network: expected.network, chainIdentity: expected.chainIdentity, data: ['storageProgram', op] };
    const data = { content, hash: sha256Hex(JSON.stringify(content)), signature: { type: 'ed25519', data: value } };
    return transport.rpc({ method: 'execute', params: [{ extra: 'confirmTx', data }] });
  };
  return { anchor, confirm, bridge };
}

test('a typed artifact cannot bypass the fixed-price check on the Agreement wallet path', async t => {
  const { bridge } = paymentPaths(t);
  const input = { artifact: agreement, artifactKind: 'Agreement', logicalAddress: 'dacs3:agreement:' + jobId, writer: buyer };
  await assert.rejects(bridge.anchor(input), { code: 'wallet-locked' });
  await assert.rejects(bridge.anchor({ ...input, artifact: { ...agreement, artifactType: 'Agreement', derivedFromPattern: 'fixed-price' } }), { code: 'wallet-locked' });
  for (const derivedFromPattern of ['rfq', 'sealed-envelope']) {
    const artifact = { ...agreement, artifactType: 'Agreement', derivedFromPattern };
    await assert.rejects(bridge.anchor({ ...input, artifact }), { code: 'invalid' }, derivedFromPattern);
  }
});

async function signedPayment(blockNumber = 1) {
  const unsigned = { ...payment };
  delete unsigned.signature;
  unsigned.paymentTxRefs = [{ ...payment.paymentTxRefs[0], blockNumber }];
  return signComponentArtifact(unsigned, ARTIFACT_SEPARATORS.SettlementEvidence,
    { signer: SELLER.claim, algorithm: 'ed25519', sign: SELLER.sign });
}

test('a signed payment reaches transport sender authentication only from a readable record', async t => {
  const record = await signedPayment();
  const hash = contentHash(record);
  await assert.rejects(paymentPaths(t, record, SELLER.claim).confirm(hash), { code: 'wallet_auth_required' });
  const negativeZero = { ...record, paymentTxRefs: [{ ...record.paymentTxRefs[0], blockNumber: -0 }] };
  for (const artifact of [{ ...record, extra: undefined }, negativeZero, new Proxy(record, {})]) {
    await assert.rejects(paymentPaths(t, artifact, SELLER.claim).confirm(hash), { code: 'native_only' });
  }
});

test('the bridge checks signed payment evidence before canonicalization can change the input', async t => {
  const record = await signedPayment(0);
  await assert.rejects(paymentPaths(t, record, SELLER.claim).anchor(), { code: 'wallet-locked' });
  const negativeZero = { ...record, paymentTxRefs: [{ ...record.paymentTxRefs[0], blockNumber: -0 }] };
  for (const artifact of [{ ...record, extra: undefined }, negativeZero, new Proxy(record, {})]) {
    await assert.rejects(paymentPaths(t, artifact, SELLER.claim).anchor(), { code: 'invalid' });
  }
});

test('the bridge and transport reject an unverified payment signature', async (t) => {
  const messages = observeVerification(t, false);
  const { anchor, confirm } = paymentPaths(t);
  const hash = contentHash(payment);
  await assert.rejects(anchor(), { code: 'invalid' });
  await assert.rejects(confirm(hash), { code: 'native_only' });
  assert.deepEqual(messages, Array(2).fill('dacs-evidence:v1:' + hash));
});

test('payment verification binds the transport hash before sender authorization', async (t) => {
  const messages = observeVerification(t);
  const { anchor, confirm } = paymentPaths(t);
  await assert.rejects(confirm('b'.repeat(64)), { code: 'native_only' });
  assert.deepEqual(messages, []);
  await assert.rejects(anchor(), { code: 'wallet-locked' });
  await assert.rejects(confirm(contentHash(payment)), { code: 'wallet_auth_required' });
  assert.deepEqual(messages, Array(2).fill('dacs-evidence:v1:' + contentHash(payment)));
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
    assert.deepEqual(Buffer.from(input.value.bytes), Buffer.from('dacs-evidence:v1:' + contentHash(payment)));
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

test('ordinary agreement verification keeps the original signature input without two-sided capture', t => {
  const messages = observeVerification(t);
  const clone = t.mock.method(globalThis, 'structuredClone');
  const captured = () => clone.mock.calls.some(call => call.arguments[0] === agreement);
  for (const paired of [false, true]) {
    assert.equal(agreementCheck(agreement, paired), 'agreement.signatures-verified');
    assert.equal(captured(), paired);
    assert.deepEqual(messages.splice(0), agreement.signatures.map(() =>
      ARTIFACT_SEPARATORS.PayeeBoundAgreementDocument + contentHash(agreement)));
  }
});

test('ordinary commitment verification uses the record and its domain-separated hash directly', t => {
  const messages = observeVerification(t);
  const clone = t.mock.method(globalThis, 'structuredClone');
  const pin = { listingId: listing.listingId, version: listing.listingVersion, contentHash: contentHash(listing) };
  const record = { ...commitment, listingRef: pin, agreementHash: 'b'.repeat(64) };
  const context = { agreement: { ...agreement, listingRef: pin }, listing, session: { orchestrator: seller } };
  assert.equal(commitmentRecordContradicts(record, context), true);
  assert.deepEqual(messages, ['dacs-finality-commitment:v1:' + contentHash(record)]);
  assert.equal(clone.mock.calls.some(call => call.arguments[0] === record), false);
});
