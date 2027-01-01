import test from 'node:test';
import assert from 'node:assert/strict';
import { ARTIFACT_SEPARATORS, paymentEvidenceAddress, sha256Hex, signComponentArtifact } from '@kynesyslabs/dacs';
import { checkNativePaymentEvidence, createNativePaymentEvidenceConsumer, nativeEvidenceReadOutcome } from '../src/dacs/native-payment-evidence-consumer.mjs';
import { DEMOS_SR2_REPLY_BYTES } from '../src/dacs/demos-sr2-adapter.mjs';
import { readbackFixture } from './helpers/sr2-readback-fixture.mjs';
import { FIXTURE_SIGNED_NONCE } from './helpers/confirmed-native-transfer-fixture.mjs';
import { nativeSendEdits, nodeTransactionAnswer, signedCreateContent } from '../../../test/helpers/node-transaction-answer.mjs';
import { buyer, seller, protocolFixture, NOW } from './helpers/protocol-fixture.mjs';

const json = value => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json', 'x-dacs-simulation': 'fixture' } });

async function consumerFixture({ evidence = {}, transfer = {}, bodyStatus = 'confirmed', chainId, respond } = {}) {
  const { agreement, observed: payment } = await protocolFixture();
  const content = { type: 'native', from: buyer.address, from_ed25519_address: buyer.address, to: seller.address, amount: '2500000000', nonce: FIXTURE_SIGNED_NONCE,
    data: ['native', { nativeOperation: 'send', args: [seller.address, '2500000000'] }], ...transfer };
  content.gcr_edits = nativeSendEdits({ payer: content.from_ed25519_address, payee: content.to, amount: content.amount });
  const observed = { ...payment, txHash: sha256Hex(JSON.stringify(content)) };
  const payer = content.from_ed25519_address === seller.address ? seller : buyer;
  const message = chainId === undefined ? observed.txHash : `demos-tx:v1:${chainId}:${observed.txHash}`;
  const signature = { type: 'ed25519', data: payer.signBytes(Buffer.from(message)).toString('hex') };
  const artifact = await signComponentArtifact({ evidenceVersion: '1', jobId: agreement.jobId, phase: 'pay-dem', outcome: 'success', observedAt: NOW,
    paymentTxRefs: [{ kind: 'demos', ...observed }], paymentAmount: { amount: '2.5', currency: 'DEM' },
    settlementFinality: { model: 'bft-final', finalityObservedAt: NOW }, ...evidence }, ARTIFACT_SEPARATORS.SettlementEvidence,
  { algorithm: 'ed25519', signer: seller.claim, sign: seller.signBytes });
  const f = readbackFixture({ logicalAddress: paymentEvidenceAddress(agreement.jobId, 'demos-native:DEM', 2), artifact,
    metadata: { artifactKind: 'SettlementEvidence' }, respond: async (url, init, state) => {
      const changed = await respond?.(url, init, state); if (changed !== undefined) return changed;
      if (new URL(url).pathname !== '/') return;
      const { message, data } = JSON.parse(init.body).params[0];
      const ofPayment = data?.hash?.replace(/^0x/, '') === observed.txHash.replace(/^0x/, '');
      if (message === 'getTransactionStatus' && ofPayment) return json({ result: 200, response: { state: 'included', blockNumber: observed.blockNumber } });
      if (message === 'getTxByHash' && ofPayment) return json({ result: 200, response: {
        hash: observed.txHash, status: bodyStatus, blockNumber: observed.blockNumber, content, signature } });
      if (message === 'getBlockByNumber' && data.blockNumber === observed.blockNumber) return json({ result: 200, response: {
        number: observed.blockNumber, status: 'confirmed', content: { timestamp: NOW / 1000, ordered_transactions: [observed.txHash] } } });
    } });
  const consumer = createNativePaymentEvidenceConsumer({ rpcUrl: 'http://127.0.0.1:9922/', fetchImpl: f.fetchImpl, now: () => NOW });
  const input = { agreement, writer: seller.claim, ...observed, committedAt: NOW - 1000, signedProjection: f.signed, answerProjectionOnly: true };
  return { ...f, consumer, input };
}

for (const status of ['invalid', 'rejected', 'unavailable', 'unknown']) test(`an unauthenticated ${status} read outcome stays indeterminate`, () => {
  assert.deepEqual(nativeEvidenceReadOutcome({ status, code: 'TEST', reason: 'TEST observation' }),
    { disposition: 'indeterminate', nativeReadStatus: status, reason: 'TEST observation', code: 'TEST' });
});

test('the read outcome classifier preserves present and explicit absent outcomes', () => {
  assert.equal(nativeEvidenceReadOutcome({ status: 'present' }), null);
  assert.equal(nativeEvidenceReadOutcome({ status: 'absent' }).disposition, 'absent');
});

for (const projectionOnly of [false, true]) test(`a malformed native candidate stays indeterminate with projection-only=${projectionOnly}`, async () => {
  const f = await consumerFixture(); f.native.programName = 'TEST-wrong-program';
  const result = await f.consumer.readEvidence({ ...f.input, answerProjectionOnly: projectionOnly });
  assert.equal(result.disposition, 'indeterminate'); assert.equal(result.code, 'invalid');
  assert.notEqual(result.authenticated, true);
});

test('a contradiction in a second native read cannot turn fresh receipt failure into party fault', async () => {
  let reads = 0;
  const f = await consumerFixture({ respond: (url, init, state) => {
    if (new URL(url).pathname.startsWith('/storage-program/') && ++reads === 2) {
      return json({ ...state.native, metadata: { ...state.native.metadata, envelopeHash: 'b'.repeat(64) } });
    }
  } });
  const result = await f.consumer.readEvidence(f.input);
  assert.equal(reads, 2); assert.equal(result.disposition, 'indeterminate');
  assert.equal(result.nativeReadStatus, 'receipt-invalid'); assert.notEqual(result.authenticated, true);
});

// The retained receipt is checked after the record is read and its fresh receipt checked, so its own block read is the third.
for (const [label, unread, told] of [['is missing', () => null, 'indeterminate'], ['is not confirmed yet', block => ({ ...block, status: 'derived' }), 'unconfirmed-or-different'],
  ['does not list the transaction yet', block => ({ ...block, content: { ...block.content, ordered_transactions: [] } }), 'unconfirmed-or-different']]) {
  test(`a retained receipt whose block ${label} at its own check stays indeterminate, and the next read is present with the same receipt`, async () => {
    let late = false, reads = 0;
    const f = await consumerFixture({ respond: (url, init, state) => {
      if (!late || new URL(url).pathname !== '/') return;
      const { message, data } = JSON.parse(init.body).params[0];
      if (message === 'getBlockByNumber' && data.blockNumber === state.block.number && ++reads === 3) return json({ result: 200, response: unread(state.block) });
    } });
    const first = await f.consumer.readEvidence(f.input);
    assert.equal(first.disposition, 'present', first.reason);
    late = true;
    const input = { ...f.input, retainedReceipt: first.receipt }, open = await f.consumer.readEvidence(input);
    assert.equal(reads, 3); assert.equal(open.disposition, 'indeterminate', open.reason); assert.notEqual(open.authenticated, true);
    assert.equal(open.reason, `native-retained-receipt-${told}`);
    late = false;
    const next = await f.consumer.readEvidence(input);
    assert.equal(next.disposition, 'present', next.reason); assert.deepEqual(next.receipt, first.receipt);
  });
}

for (const [label, transfer] of [['payer', { from: seller.address, from_ed25519_address: seller.address }], ['payee', { to: buyer.address, data: ['native', { nativeOperation: 'send', args: [buyer.address, '2500000000'] }] }],
  ['amount', { amount: '1', data: ['native', { nativeOperation: 'send', args: [seller.address, '1'] }] }]]) {
  test(`an unauthenticated payment ${label} mismatch stays indeterminate`, async () => {
    const f = await consumerFixture({ transfer });
    assert.equal((await f.consumer.observeDemosTransfer(f.input.txHash)).status, 'included', 'the raw node tuple reaches the consumer comparison');
    const result = await f.consumer.readEvidence(f.input);
    assert.equal(result.disposition, 'indeterminate'); assert.notEqual(result.authenticated, true);
    assert.equal(result.reason, 'native-evidence-observed-tuple-time-or-commitment-mismatch');
  });
}

for (const bodyStatus of ['included', 'finalized']) test(`an included transfer whose record is labelled ${bodyStatus} without confirmed execution is not the payment`, async () => {
  const f = await consumerFixture({ bodyStatus });
  const observed = await f.consumer.observeDemosTransfer(f.input.txHash);
  assert.equal(observed.status, 'included'); assert.equal(observed.execution, undefined, 'the node record does not attest execution');
  const result = await f.consumer.readEvidence(f.input);
  assert.equal(result.disposition, 'indeterminate'); assert.notEqual(result.authenticated, true);
  assert.equal(result.reason, 'native-evidence-observed-tuple-time-or-commitment-mismatch');
});

test('payment evidence returns the original receipt across a late signature and a second after retention', async () => {
  let reads = 0;
  const f = await consumerFixture({ respond: (url, init, state) => {
    if (new URL(url).pathname !== '/') return;
    const { message, data } = JSON.parse(init.body).params[0];
    if (message !== 'getBlockByNumber' || data.blockNumber !== state.block.number) return;
    if (++reads === 4) state.block.validation_data.signatures.c = 'three';
  } });
  Object.assign(f.block.validation_data, { round: 2, signatures: { a: 'one', b: 'two' } });
  const first = await f.consumer.readEvidence(f.input);
  assert.equal(first.disposition, 'present');
  assert.equal(reads, 2);
  const saved = JSON.stringify(first.receipt);
  const raced = await f.consumer.readEvidence(f.input);
  assert.equal(raced.disposition, 'present', raced.reason);
  assert.deepEqual(raced.receipt, first.receipt);
  assert.equal(reads, 4);
  const fresh = await f.consumer.readEvidence(f.input);
  assert.equal(fresh.disposition, 'present');
  assert.deepEqual(fresh.receipt.blockRef, first.receipt.blockRef);
  assert.notEqual(fresh.receipt.evidence.value, first.receipt.evidence.value);
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) f.block.validation_data.signatures.d = 'four';
    const kept = await f.consumer.readEvidence({ ...f.input, retainedReceipt: attempt ? JSON.parse(saved) : first.receipt });
    assert.equal(kept.disposition, 'present', kept.reason);
    assert.equal(JSON.stringify(kept.receipt), saved);
    assert.notEqual(kept.authenticated, true);
  }
  assert.equal(JSON.stringify(first.receipt), saved);
});

test('an authenticated signed artifact with the wrong payment amount remains rejected', async () => {
  const f = await consumerFixture({ evidence: { paymentAmount: { amount: '3', currency: 'DEM' } } });
  const result = await f.consumer.readEvidence(f.input);
  assert.equal(result.disposition, 'rejected'); assert.equal(result.authenticated, true);
  assert.equal(result.reason, 'native-payment-evidence-scope-mismatch');
});

test('a projection-only read without a signed projection stays indeterminate before any read', async () => {
  const f = await consumerFixture();
  const result = await f.consumer.readEvidence({ ...f.input, signedProjection: undefined });
  assert.equal(result.disposition, 'indeterminate'); assert.equal(result.nativeReadStatus, 'public-projection-missing');
  assert.equal(f.calls.length, 0);
});

for (const [label, projection] of [
  ['oversized', f => ({ ...f.signed, padding: 'x'.repeat(DEMOS_SR2_REPLY_BYTES) })],
  ['a string', () => 'TEST projection'], ['an array', f => [f.signed]], ['a class instance', f => Object.assign(new Map(), f.signed)],
  ['unserializable', f => ({ ...f.signed, amount: 1n })],
]) test(`a signed projection is refused before the adapter reads when it is ${label}`, async () => {
  const f = await consumerFixture();
  const result = await f.consumer.readEvidence({ ...f.input, signedProjection: projection(f) });
  assert.equal(result.disposition, 'indeterminate'); assert.equal(result.nativeReadStatus, 'public-projection-malformed');
  assert.equal(f.calls.length, 0);
});

test('the confirmed transaction served by the consumer fixture carries a valid signed nonce', async () => {
  const f = await consumerFixture();
  const reply = await f.fetchImpl('http://127.0.0.1:9922/', { method: 'POST',
    body: JSON.stringify({ params: [{ message: 'getTxByHash', data: { hash: f.input.txHash } }] }) });
  const { response: transaction } = await reply.json();
  assert.equal(transaction.status, 'confirmed');
  assert.equal(transaction.content.nonce, FIXTURE_SIGNED_NONCE);
  assert.ok(Number.isSafeInteger(transaction.content.nonce) && transaction.content.nonce >= 0);
});

test('evidence whose CREATE is signed over the chain-bound message is present only while the node reports an active signature-domain fork', async () => {
  const f = await consumerFixture({ chainId: 7 });
  f.signed.signature.data = `0x${seller.signBytes(Buffer.from(`demos-tx:v1:7:${f.signed.hash}`)).toString('hex')}`;
  Object.assign(f.tx, structuredClone(f.signed), { status: 'confirmed', blockNumber: 1 });
  assert.equal((await f.consumer.readEvidence(f.input)).disposition, 'indeterminate', 'the fork is inactive');
  f.state.networkInfo = { forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight: 0 } }, chainId: 7 };
  assert.equal((await f.consumer.readEvidence(f.input)).disposition, 'present', 'the fork is active');
  f.state.networkInfo = { forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight: 0 } }, chainId: 8 };
  assert.equal((await f.consumer.readEvidence(f.input)).disposition, 'indeterminate', 'the node names another chain id');
});

test('a consumer made with a caller-supplied signature chain id is refused', () => {
  assert.throws(() => createNativePaymentEvidenceConsumer({ rpcUrl: 'http://127.0.0.1:9922/', signatureChainId: '7' }), { name: 'TypeError', message: /getNetworkInfo/ });
});

test('matching signed evidence and observed transfer remain present', async () => {
  const f = await consumerFixture();
  const result = await f.consumer.readEvidence(f.input);
  assert.equal(result.disposition, 'present', JSON.stringify(result));
  assert.deepEqual(result.artifact, f.artifact); assert.deepEqual(result.signedProjection, f.signed);
});

test('a given projection that holds the signed bytes is used as it is, and the own reader is asked for one that lost them or is missing', async () => {
  const f = await consumerFixture(), asked = [];
  const consumer = createNativePaymentEvidenceConsumer({ rpcUrl: 'http://127.0.0.1:9922/', fetchImpl: f.fetchImpl, now: () => NOW,
    readSignedProjection: async request => { asked.push(request); return f.signed; } });
  const read = signedProjection => consumer.readEvidence({ ...f.input, signedProjection, answerProjectionOnly: false });
  // The same members in another key order: a copy kept as canonical JSON, whose text the hash does not cover.
  const reordered = { ...f.signed, content: Object.fromEntries(Object.entries(f.signed.content).reverse()) };
  assert.deepEqual(reordered, f.signed);
  for (const [label, given, reads] of [['the signed bytes', f.signed, 0], ['another key order', reordered, 1], ['none', undefined, 1]]) {
    asked.length = 0;
    const result = await read(given);
    assert.deepEqual([result.disposition, JSON.stringify(result.signedProjection), asked.length], ['present', JSON.stringify(f.signed), reads], label);
  }
  assert.deepEqual(asked, [{ jobId: f.input.agreement.jobId, logicalAddress: paymentEvidenceAddress(f.input.agreement.jobId, 'demos-native:DEM', 2), writer: seller.claim }]);
});

// The chain-bound form is active from block A. Blocks A to A+50 can still hold a record signed over the hash alone.
const A = 100, FORK_AT_A = { forks: { osDenomination: { activated: true }, signatureDomain: { activated: true, activationHeight: A } }, chainId: 7 };
const UNDECIDED = ['indeterminate', 'indeterminate', 'a signature over the hash alone in a block of the activation window cannot be decided from here'];
const REFUSED = ['indeterminate', 'invalid', 'transaction lacks the exact writer authorization'];
const outcomeOf = ({ disposition, code, reason }) => (disposition === 'present' ? ['present'] : [disposition, code, reason]);

/** The consumer world whose record is in block `block`: signed with a reference block, which the node returns beside the content, over `message(hash)`. */
async function recordInBlock(block, message = hash => hash) {
  const f = await consumerFixture(), content = signedCreateContent(f.signed.content, { referenceBlock: block - 1, addressLast: true }), hash = sha256Hex(JSON.stringify(content));
  const signed = { hash, content, signature: { type: 'ed25519', data: `0x${seller.signBytes(Buffer.from(message(hash))).toString('hex')}` } };
  Object.assign(f.native, { createdByTx: hash, interactionTxs: [hash] });
  Object.assign(f.block, { number: block, content: { ...f.block.content, ordered_transactions: [hash] } });
  Object.assign(f.state, { tx: nodeTransactionAnswer(signed, { blockNumber: block }), networkInfo: FORK_AT_A });
  const asked = [];
  const readWith = (keeps, input) => createNativePaymentEvidenceConsumer({ rpcUrl: 'http://127.0.0.1:9922/', fetchImpl: f.fetchImpl, now: () => NOW,
    ...(keeps === undefined ? {} : { readSignedProjection: async (request) => { asked.push(request); return keeps(); } }) })
    .readEvidence({ ...f.input, answerProjectionOnly: false, ...input });
  return { signed, asked, readWith };
}

for (const [name, block, foreign] of [['A-1', A - 1, ['present']], ['A', A, UNDECIDED], ['A+49', A + 49, UNDECIDED], ['A+50', A + 50, UNDECIDED], ['A+51', A + 51, REFUSED]]) {
  test(`the seller's own kept record signed over the hash alone is read in that form in block ${name}, and anyone else's in the form of the block`, async () => {
    const f = await recordInBlock(block), own = () => structuredClone(f.signed);
    const first = await f.readWith(own, { signedProjection: undefined });
    assert.deepEqual([...outcomeOf(first), f.asked.length], ['present', 1], 'the journal gives the bytes');
    assert.deepEqual(first.signedProjection, f.signed);
    f.asked.length = 0;
    const again = await f.readWith(own, { signedProjection: own(), retainedReceipt: first.receipt });
    assert.deepEqual([...outcomeOf(again), f.asked.length], ['present', block < A ? 0 : 1], 'the saved bytes and receipt; the journal says at most once whether it keeps them');

    const other = { ...own(), signature: { type: 'ed25519', data: `0x${'1'.repeat(128)}` } };
    for (const [label, keeps, input] of [
      ['no journal', undefined, {}], ['a journal without a record', () => null, {}], ['a journal with other bytes', () => other, {}],
      ['bytes that only came with an answer', own, { answerProjectionOnly: true }],
    ]) assert.deepEqual(outcomeOf(await f.readWith(keeps, { signedProjection: own(), ...input })), foreign, label);

    const unread = await f.readWith(() => { throw Object.assign(new Error('TEST journal'), { code: 'TEST-journal' }); }, { signedProjection: own() });
    assert.deepEqual(outcomeOf(unread), block < A ? ['present'] : ['indeterminate', 'TEST-journal', 'TEST journal'], 'a journal that cannot be read decides nothing');
  });

  test(`the seller's own kept record in the chain-bound form is ${block < A ? 'refused' : 'read'} in block ${name}`, async () => {
    const f = await recordInBlock(block, hash => `demos-tx:v1:7:${hash}`);
    assert.deepEqual(outcomeOf(await f.readWith(() => structuredClone(f.signed), { signedProjection: undefined })), block < A ? REFUSED : ['present']);
    const elsewhere = await recordInBlock(block, hash => `demos-tx:v1:8:${hash}`);
    assert.deepEqual(outcomeOf(await elsewhere.readWith(() => structuredClone(elsewhere.signed), { signedProjection: undefined })), REFUSED, 'the form of another chain');
  });
}

const SCOPE_MISMATCH = { decision: 'fail', reasons: ['native-payment-evidence-scope-mismatch'] };
const malformedPaymentTxRefs = [
  ['a null entry', [null]], ['a number entry', [7]], ['a string entry', ['demos']], ['an array entry', [[]]],
  ['a string of length one', 'a'], ['an object of length one', { length: 1 }], ['null', null],
  ['no entries', []], ['two entries', f => [f.artifact.paymentTxRefs[0], f.artifact.paymentTxRefs[0]]],
];

test('a well-formed signed payment artifact passes the native evidence check', async () => {
  const f = await consumerFixture();
  const result = await checkNativePaymentEvidence({ artifact: f.artifact, ...f.input });
  assert.equal(result.decision, 'pass', JSON.stringify(result));
});

for (const [label, value] of malformedPaymentTxRefs) test(`the native evidence check fails on scope when paymentTxRefs is ${label}`, async () => {
  const f = await consumerFixture();
  const paymentTxRefs = typeof value === 'function' ? value(f) : value;
  assert.deepEqual(await checkNativePaymentEvidence({ artifact: { ...f.artifact, paymentTxRefs }, ...f.input }), SCOPE_MISMATCH);
});

test('the native evidence check fails on scope when paymentTxRefs is missing', async () => {
  const f = await consumerFixture();
  const withoutPaymentTxRefs = { ...f.artifact };
  delete withoutPaymentTxRefs.paymentTxRefs;
  assert.deepEqual(await checkNativePaymentEvidence({ artifact: withoutPaymentTxRefs, ...f.input }), SCOPE_MISMATCH);
});

test('the native evidence check fails on scope when the artifact cannot be hashed', async () => {
  const f = await consumerFixture();
  assert.deepEqual(await checkNativePaymentEvidence({ artifact: { ...f.artifact, extra: undefined }, ...f.input }), SCOPE_MISMATCH);
});

for (const [label, artifact] of [['null', null], ['undefined', undefined], ['a string', 'TEST artifact'], ['an array', []]]) {
  test(`the native evidence check fails on scope when the artifact is ${label}`, async () => {
    const f = await consumerFixture();
    assert.deepEqual(await checkNativePaymentEvidence({ artifact, ...f.input }), SCOPE_MISMATCH);
  });
}

for (const field of ['paymentAmount', 'settlementFinality', 'signature']) for (const [label, value] of [['null', null], ['a string', 'TEST'], ['a number', 7]]) {
  test(`the native evidence check fails on scope when ${field} is ${label}`, async () => {
    const f = await consumerFixture();
    assert.deepEqual(await checkNativePaymentEvidence({ artifact: { ...f.artifact, [field]: value }, ...f.input }), SCOPE_MISMATCH);
  });
}

test('the native evidence check does not read the artifact fields of a writer that is not the seller', async () => {
  const f = await consumerFixture();
  assert.deepEqual(await checkNativePaymentEvidence({ artifact: { ...f.artifact, paymentTxRefs: [null] }, ...f.input, writer: buyer.claim }), SCOPE_MISMATCH);
});

for (const [label, value] of malformedPaymentTxRefs.slice(0, 6)) test(`a signed artifact whose paymentTxRefs is ${label} is rejected as an authenticated scope mismatch`, async () => {
  const f = await consumerFixture({ evidence: { paymentTxRefs: value } });
  const result = await f.consumer.readEvidence(f.input);
  assert.equal(result.disposition, 'rejected', JSON.stringify(result)); assert.equal(result.authenticated, true);
  assert.equal(result.reason, 'native-payment-evidence-scope-mismatch');
});

test('a retained signed CREATE with a destination 404 needs only the clear name answer', async () => {
  const calls = [];
  const f = await consumerFixture({ respond(url, init) {
    if (!init.body) {
      calls.push(new URL(url).pathname.split('/').at(-1));
      return new Response(null, { status: 404, headers: { 'x-dacs-simulation': 'fixture' } });
    }
    const { message } = JSON.parse(init.body).params[0];
    calls.push(message);
    if (message === 'searchStoragePrograms') return json({ result: 200, response: [] });
  } });
  let retained = 0;
  const consumer = createNativePaymentEvidenceConsumer({ rpcUrl: 'http://127.0.0.1:9922/', fetchImpl: f.fetchImpl, now: () => NOW,
    readSignedProjection: async () => { retained++; return f.signed; } });
  const result = await consumer.readEvidence({ ...f.input, answerProjectionOnly: false, signedProjection: undefined });
  assert.equal(result.disposition, 'indeterminate');
  assert.equal(result.nativeObservation, 'native-address-miss');
  assert.equal(retained, 1);
  assert.deepEqual(calls, ['getBlockByNumber', f.signed.content.to, 'searchStoragePrograms']);
});

for (const mode of ['empty', 'found', 'own unreadable', 'foreign', 'index refused', 'claimed own', 'owner refused', 'own 404']) {
  test('an unreadable evidence namesake beside ' + mode, async () => {
    const foreign = 'stor-' + '01'.repeat(20), gets = [], pages = [], names = [];
    const f = await consumerFixture({ respond(url, init, state) {
      if (!init.body) {
        const address = new URL(url).pathname.split('/').at(-1);
        gets.push(address);
        if (address === foreign || mode === 'own 404') return new Response(null, { status: address === foreign ? 500 : 404, headers: { 'x-dacs-simulation': 'fixture' } });
        if (mode === 'foreign') return json({ ...state.native, owner: buyer.address });
        return;
      }
      const { message, data } = JSON.parse(init.body).params[0];
      const row = { ...state.rows[0], storageAddress: foreign };
      if (message === 'searchStoragePrograms') {
        names.push(data.options.offset);
        if (mode === 'index refused') return json({ result: 500, response: null });
        if (mode === 'claimed own') row.owner = seller.address;
        return json({ result: 200, response: [row] });
      }
      if (message === 'getStorageProgramsByOwner') {
        pages.push(data.offset);
        if (mode === 'owner refused') return json({ result: 500, response: null });
        const rows = mode === 'own unreadable' ? [row] : state.rows;
        return json({ result: 200, response: data.offset || mode === 'empty' ? [] : rows });
      }
    } });
    if (mode === 'found') {
      const result = await f.adapter.read(f.logicalAddress, { expectedWriter: seller.claim, expectedArtifactKind: 'SettlementEvidence' });
      assert.equal(result.receipt.nativeAddress, f.native.storageAddress);
    } else {
      const result = await f.consumer.readEvidence({ ...f.input, answerProjectionOnly: false, signedProjection: undefined });
      assert.equal(result.disposition, 'indeterminate');
      assert.equal(result.nativeObservation, mode === 'empty' ? 'name-index-miss' : undefined);
    }
    const skip = ['index refused', 'claimed own'].includes(mode);
    assert.deepEqual(names, [0]);
    assert.deepEqual(pages, skip ? [] : ['empty', 'owner refused', 'own unreadable'].includes(mode) ? [0] : [0, 0, 1]);
    assert.deepEqual(gets, mode === 'index refused' ? [] : ['found', 'foreign', 'own 404'].includes(mode) ? [foreign, f.native.storageAddress] : [foreign]);
  });
}

test('only a complete answer that names another transaction as creator is marked as created by another', async () => {
  const other = 'b'.repeat(64), text = 'native creation provenance names another transaction';
  for (const [provenance, marked] of [[{ createdByTx: other, interactionTxs: [other] }, true], [{ createdByTx: null, interactionTxs: [other] }, false],
    [{ createdByTx: other }, false], [{ createdByTx: other, interactionTxs: [] }, false], [{ interactionTxs: [] }, false]]) {
    const f = await consumerFixture();
    delete f.native.createdByTx;
    delete f.native.interactionTxs;
    Object.assign(f.native, provenance);
    const read = await f.consumer.readEvidence({ ...f.input, answerProjectionOnly: false });
    assert.deepEqual([read.disposition, read.reason, read.createdByAnother], ['indeterminate', text, marked ? true : undefined], JSON.stringify(provenance));
  }
});
