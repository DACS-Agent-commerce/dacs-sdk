// An Agreement whose text has more than thirty combining marks in a row: the copy that an order, a wallet plan or a retained signed
// CREATE holds is read, answered and finished, also after a restart, and the same text without a saved copy is refused.
// Real adapter, Agreement reader, payment consumer, seller clients and SQLite journal; the node, the wallet's signer and the seller are stand-ins.
import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize, contentHash, fixedPriceAgreementLogicalAddress } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { agreementCreateWorld } from './helpers/agreement-create-world.mjs';
import { IDENTITY } from './helpers/agreement-create-node.mjs';
import { BARE_HASH_DOMAIN } from '../src/dacs/transaction-signature-domain.mjs';
import { JOB_ID } from './helpers/commitment-fixture-node.mjs';

const { createDemosSr2Adapter, createInMemoryDemosSr2Journal } = await import('../src/dacs/demos-sr2-adapter.mjs');
const { createSellerSr2AgreementAnchor } = await import('../src/dacs/seller-sr2-agreement-consumer.mjs');
const { nativeAgreementPaymentConfig } = await import('../src/dacs/native-agreement-payment-consumer.mjs');
const { readIssuedArtifacts } = await import('../src/devnet-demo/issued-readback.mjs');
const { checkSellerAnswer, savedPlanOf } = await import('../src/dacs/seller-answer-text.mjs');
const { createSellerHttpsClient } = await import('../src/dacs/seller-http.mjs');
const { createSellerSessionCommandClient } = await import('../src/dacs/seller-session-command-client.mjs');
const { createSellerRequestRecords } = await import('../src/dacs/protocol-purchases.mjs');

const code = 'canonical.combining_mark_limit', ENDPOINT = 'https://rpc.invalid/';
// `count` marks in a row after canonical decomposition. The first one composes with its letter, so the canonical text differs from this one.
const marks = (count) => `urn:TEST:e\u0301${'\u0315'.repeat(count - 1)}`;
const canonicalCopy = (value) => JSON.parse(canonicalize(value));
const logicalAddress = fixedPriceAgreementLogicalAddress(JOB_ID);
const agreementWith = (schemaUrl) => ({ payeeBoundAgreementVersion: '1', jobId: JOB_ID, terms: { deliverable: { schemaUrl } } });

// A buyer whose own wallet signed and sent the CREATE of an Agreement with `count` marks: the adapter's plan is in `plans`, the signed
// CREATE in the wallet journal and on the node. Nothing has read it back yet.
async function sentCreate(t, count) {
  const w = agreementCreateWorld(t), artifact = agreementWith(marks(count)), plans = createInMemoryDemosSr2Journal(), writer = w.buyer.claim;
  const adapter = (journal = plans) => createDemosSr2Adapter({ rpcUrl: ENDPOINT, sourceCapability: w.source, journal, fetchImpl: w.node.fetch, now: () => Date.now() });
  const wanted = { logicalAddress, artifact, writer, artifactKind: 'Agreement' };
  const plan = await adapter().planWrite(wanted);
  const { unsignedTransaction, ...handoff } = await adapter().takeStorageAnchorHandoff({ planId: plan.planId, walletAddress: w.buyer.address, network: 'testnet' });
  const signedTransaction = w.signCreate(unsignedTransaction.content), { hash } = signedTransaction;
  await adapter().adoptWalletAuthorization({ planId: plan.planId, domain: BARE_HASH_DOMAIN, walletRecord: { stage: 'broadcast-started', hash, signedTransaction,
    approved: { owner: writer, logicalAddress, contentHash: handoff.contentHash, envelopeHash: handoff.envelopeHash, artifactKind: 'Agreement', transaction: unsignedTransaction } } });
  await w.journal.put(`devnet/native-transfer/${hash}`, { stage: 'broadcast-started', hash, nonce: signedTransaction.content.nonce, signedTransaction });
  w.node.take(signedTransaction);
  return { w, artifact, writer, adapter, plan, wanted, hash, signedTransaction };
}
// Reads the CREATE as a caller that has no wallet plan: with the signed CREATE as evidence and what `extra` adds.
const readWithoutPlan = ({ adapter, writer, artifact, signedTransaction }, extra = {}) => createSellerSr2AgreementAnchor({ reader: adapter(createInMemoryDemosSr2Journal()) })
  .readAgreement({ logicalAddress, writer, agreementHash: contentHash(artifact), signedProjection: signedTransaction, ...extra });

test('the anchored Agreement is read back whatever its text when the caller holds it, as saved or in its canonical form', async (t) => {
  const sent = await sentCreate(t, 31), { artifact } = sent;
  assert.notDeepEqual(canonicalCopy(artifact), artifact);
  for (const savedAgreement of [artifact, canonicalCopy(artifact)]) {
    const seen = await readWithoutPlan(sent, { savedAgreement });
    assert.equal(seen.disposition, 'present', seen.reason);
    assert.deepEqual(seen.artifact, canonicalCopy(artifact));
  }
});

test('without a saved copy the chain Agreement is admitted at thirty marks and refused at thirty-one', async (t) => {
  const thirty = await readWithoutPlan(await sentCreate(t, 30));
  assert.equal(thirty.disposition, 'present', thirty.reason);
  const over = await sentCreate(t, 31);
  for (const extra of [{}, { savedAgreement: agreementWith(marks(30)) }, { savedAgreement: agreementWith(marks(32)) }]) {
    const seen = await readWithoutPlan(over, extra);
    assert.notEqual(seen.disposition, 'present');
    assert.match(seen.reason, /combining-mark limit/);
    assert.equal(seen.artifact, undefined);
  }
});

test('an unsaved Agreement over the limit is refused before it is normalized when its signed CREATE is given', async (t) => {
  const { adapter, writer, signedTransaction } = await sentCreate(t, 31), normalize = t.mock.method(String.prototype, 'normalize');
  await assert.rejects(adapter(createInMemoryDemosSr2Journal()).read(logicalAddress, { expectedWriter: writer, expectedArtifactKind: 'Agreement', signedProjection: signedTransaction }),
    { code: 'invalid', message: /combining-mark limit/ });
  assert.equal(normalize.mock.calls.some((call) => String(call.this).includes('\u0315'.repeat(30))), false);
});

test('the receipt reader matches a signed CREATE to a retained Agreement handoff before adoption', async t => {
  const { createAuthenticatedReceiptReader } = await import('../src/dacs/sr2-receipts.mjs');
  const w = agreementCreateWorld(t), writer = w.buyer.claim, journal = createInMemoryDemosSr2Journal();
  const options = { rpcUrl: ENDPOINT, sourceCapability: w.source, journal, fetchImpl: w.node.fetch, now: () => Date.now() };
  const adapter = createDemosSr2Adapter(options), artifact = agreementWith(marks(31));
  const { planId } = await adapter.planWrite({ logicalAddress, artifact, writer, artifactKind: 'Agreement' });
  const { unsignedTransaction } = await adapter.takeStorageAnchorHandoff({ planId, walletAddress: w.buyer.address, network: 'testnet' });
  const signedProjection = w.signCreate(unsignedTransaction.content);
  w.node.take(signedProjection);
  const rows = await journal.records();
  assert.equal(rows[0].stage, 'handoff-issued');
  const read = (records, extra = {}) => createAuthenticatedReceiptReader({ ...options, journal: { records: () => structuredClone(records) } })
    .read(logicalAddress, { expectedWriter: writer, expectedArtifactKind: 'Agreement', signedProjection, ...extra });
  for (const records of [[], [{ ...rows[0], artifact: agreementWith(marks(32)) }], [{ ...rows[0], artifact: undefined }]]) {
    await assert.rejects(read(records));
  }
  await assert.rejects(read(rows, { savedAgreement: agreementWith(marks(32)) }));
  await assert.rejects(read(rows, { signedProjection: { ...signedProjection, hash: '0'.repeat(64) } }));
  const seen = await read(rows);
  assert.equal(seen.status, 'present');
  assert.deepEqual(seen.artifact, canonicalCopy(artifact));
  assert.equal(seen.receipt.transactionRef.value, signedProjection.hash);
  assert.deepEqual(await journal.records(), rows);
  assert.equal(w.node.broadcasts, 1);
});

test('a sent Agreement CREATE is finished from the retained wallet plan after a restart whatever its text', async (t) => {
  const { w, adapter, plan, wanted, hash, artifact, writer } = await sentCreate(t, 31);
  w.reopen();
  const receipt = await adapter().write({ ...wanted, transactionHash: hash });
  assert.equal(receipt.transactionRef.value, hash);
  assert.equal((await adapter().retainedPlan(plan.planId, wanted)).stage, 'verified');
  const seen = await adapter().read(logicalAddress, { expectedWriter: writer, expectedArtifactKind: 'Agreement' });
  assert.deepEqual([seen.status, seen.artifact], ['present', canonicalCopy(artifact)]);
  assert.equal(await adapter().verifyReceipt({ receipt, logicalAddress, artifact, expectedWriter: writer, artifactKind: 'Agreement' }), 'valid');
  assert.equal(await adapter(createInMemoryDemosSr2Journal()).verifyReceipt({ receipt, logicalAddress, artifact, expectedWriter: writer, artifactKind: 'Agreement', signedProjection: w.node.created[0] }), 'valid');
  assert.equal((await adapter().planWrite(wanted)).stage, 'verified');
  assert.equal(w.node.broadcasts, 1, 'nothing is sent again');
});

test('a plan for an Agreement that is already on the chain adopts that CREATE whatever its text and never hands out another', async (t) => {
  const { w, adapter, wanted, hash } = await sentCreate(t, 31), empty = createInMemoryDemosSr2Journal();
  const plan = await adapter(empty).planWrite(wanted);
  assert.equal(plan.stage, 'verified');
  await assert.rejects(adapter(empty).takeStorageAnchorHandoff({ planId: plan.planId, walletAddress: w.buyer.address, network: 'testnet' }), { code: 'handoff-already-issued' });
  assert.deepEqual([w.node.created.map((signed) => signed.hash), w.node.broadcasts], [[hash], 1]);
});

test('the signed CREATE that the wallet journal retains is read back after a restart whatever its text', async (t) => {
  const { w, hash, writer } = await sentCreate(t, 31);
  w.reopen();
  const issued = await readIssuedArtifacts({ sourceCapability: w.source, writer, jobId: JOB_ID });
  assert.deepEqual(issued.records.map((record) => [record.hash, record.status, record.reason]), [[hash, 'present', undefined]]);
});

test('the payment gate verifies the Agreement of the order after a restart whatever its text', async (t) => {
  const { w, adapter, wanted, hash, artifact, signedTransaction } = await sentCreate(t, 31);
  const anchorReceipt = await adapter().write({ ...wanted, transactionHash: hash });
  w.reopen();
  const payment = nativeAgreementPaymentConfig(w.source, { walletConfig: { rpcUrl: ENDPOINT, journal: w.journal, sourceCapability: w.source },
    sellerSr2Commitment: { publicProjection: true }, ops: w.ops, coordinates: w.coordinates, fetchImpl: w.node.fetch, now: () => Date.now() });
  const order = (saved) => ({ id: 'TEST-order', status: 'approved', terms: { network: 'testnet', buyer: { wallet: w.buyer.address }, domain: { mode: 'public-chain-read', chainIdentity: IDENTITY }, protocol: { transportBinding: w.source.transportBinding } },
    state: { protocol: { agreement: { artifact: saved, hash: contentHash(artifact), ref: { anchor: { locator: logicalAddress } }, signedProjection: signedTransaction, anchorReceipt } } } });
  await payment.verifyAgreement(order(artifact));
  await assert.rejects(payment.verifyAgreement(order(agreementWith(marks(32)))), { code: 'agreement_unverified' });
});

// A seller's state answer that repeats `plan`, with `hint` beside it.
const stateAnswer = (plan, hint = null) => ({ proposal: { proposalVersion: '1', plan, buyerContribution: {}, proposalHash: 'a'.repeat(64) }, contribution: {}, resumeHint: hint });
const bytesOf = (value) => Buffer.from(JSON.stringify(value));

test('a state answer may repeat the plan the order saved, and everything beside that plan is checked', () => {
  const plan = { draft: agreementWith(marks(31)) }, saved = structuredClone(plan);
  for (const wrap of [(answer) => answer, (answer) => ({ result: { answer } })]) {
    for (const repeated of [plan, canonicalCopy(plan)]) checkSellerAnswer(bytesOf(wrap(stateAnswer(repeated))), undefined, saved);
    checkSellerAnswer(bytesOf(wrap(stateAnswer({ draft: agreementWith(marks(30)) }))));
    assert.throws(() => checkSellerAnswer(bytesOf(wrap(stateAnswer(plan)))), { code });
    assert.throws(() => checkSellerAnswer(bytesOf(wrap(stateAnswer(plan, marks(31)))), undefined, saved), { code });
    assert.throws(() => checkSellerAnswer(bytesOf(wrap(stateAnswer({ draft: agreementWith(marks(32)) }))), undefined, saved), { code });
  }
  assert.throws(() => checkSellerAnswer(bytesOf({ result: { answer: stateAnswer(plan), note: marks(31) } }), undefined, saved), { code });
});

test('both seller clients read the saved plan from the order for a state answer, and for no other route', async () => {
  const plan = { draft: agreementWith(marks(31)) }, endpoint = 'https://seller.example.invalid', route = DACS_SELLER_HTTP_PATHS.state;
  let row = { id: 'op-1', accountId: 'buyer', status: 'agreement_pending', state: { protocol: {} } };
  const saved = createSellerRequestRecords({ db: null, ops: { get: () => row }, transaction: (fn) => fn(), holder: { get: () => row }, now: Date.now });
  assert.equal(saved.savedPlan(), null);
  const requestRecords = { paymentStarted: saved.paymentStarted, savedPlan: saved.savedPlan, start: (path) => ({ text: JSON.stringify({ body: { route: path } }), check() {}, finish() {} }) };
  const headers = { 'content-type': 'application/json', 'x-dacs-session-answer': 'fixture' };
  const http = createSellerHttpsClient({ publicEndpoint: endpoint, commitOnSignature: true, requestRecords,
    connector: { send: async () => ({ status: 200, headers, body: bytesOf(stateAnswer(plan)) }) },
    authentication: { request: () => ({ header: 'fixture', payload: {}, transmitGuards: { prepareTransmit() {}, beforeTransmit() {} } }), verifyResponse: () => ({ body: stateAnswer(plan) }) } });
  const session = (path) => createSellerSessionCommandClient({ endpoint, seller: 'seller', now: Date.now, assertNotStopped() {}, admission: { binding: {}, currentLocal: () => ({}) },
    connector: { send: async () => ({ status: 200, headers, body: bytesOf({ result: { answer: stateAnswer(plan) } }) }) },
    requestRecords: { ...requestRecords, start: () => requestRecords.start(path) } }).command({ body: { body: { route: path } }, expected: {} });
  await assert.rejects(http.agreementState({}), { admissionCode: code });
  await assert.rejects(session(route), { code });
  row = { ...row, state: { protocol: { planned: { plan } } } };
  assert.equal(savedPlanOf(row), plan);
  assert.deepEqual(await http.agreementState({}), stateAnswer(plan));
  // The text is admitted; the fixture's answer proof is what this client refuses.
  await assert.rejects(session(route), { code: 'seller_command_answer_invalid' });
  await assert.rejects(http.propose({}), { admissionCode: code });
  await assert.rejects(session(DACS_SELLER_HTTP_PATHS.proposals), { code });
});

test('context answers admit just the Listing on the latest saved purchase row', async () => {
  const endpoint = 'https://seller.example.invalid', route = DACS_SELLER_HTTP_PATHS.context;
  const listing = { offering: { title: marks(31) } };
  const stale = { id: 'op', accountId: 'buyer', state: { protocol: {} } };
  const current = { ...stale, state: { protocol: { listing } } };
  const records = createSellerRequestRecords({ db: null, ops: { get: () => current }, transaction: fn => fn(), holder: { get: () => stale }, now: Date.now });
  const requestRecords = { ...records, start: () => ({ text: JSON.stringify({ body: { route } }), check() {}, finish() {} }) };
  const headers = { 'content-type': 'application/json', 'x-dacs-session-answer': 'fixture' };
  const verifiedListing = { listing: canonicalCopy(listing) }, answer = { disposition: 'present', value: { input: { verifiedListing } } };
  const http = createSellerHttpsClient({ publicEndpoint: endpoint, requestRecords,
    connector: { send: async () => ({ status: 200, headers, body: bytesOf(answer) }) },
    authentication: { request: () => ({ header: 'fixture', payload: {}, transmitGuards: { prepareTransmit() {}, beforeTransmit() {} } }), verifyResponse: () => ({ body: answer }) } });
  const session = createSellerSessionCommandClient({ endpoint, seller: 'seller', now: Date.now, assertNotStopped() {}, admission: { binding: {}, currentLocal: () => ({}) },
    connector: { send: async () => ({ status: 200, headers, body: bytesOf({ result: { answer } }) }) }, requestRecords });
  const command = () => session.command({ body: { body: { route } }, expected: {} });
  assert.deepEqual(await http.request(route, {}), answer);
  await assert.rejects(command(), { code: 'seller_command_answer_invalid' });
  await assert.rejects(http.propose({}), { admissionCode: code });
  verifiedListing.note = marks(31);
  await assert.rejects(http.request(route, {}), { admissionCode: code });
  await assert.rejects(command(), { code });
  delete verifiedListing.note;
  verifiedListing.listing = { ...listing, listingVersion: 2 };
  await assert.rejects(http.request(route, {}), { admissionCode: code });
  await assert.rejects(command(), { code });
});

test('native data and metadata are checked against the signed CREATE on bounded reads', async t => {
  const { w, writer, signedTransaction } = await sentCreate(t, 30);
  const title = marks(31);
  const signed = w.signCreate(signedTransaction.content, { change(content) {
    content.data[1].metadata.artifactKind = 'Deliverable';
    content.gcr_edits[1].context.data.variables.metadata.artifactKind = 'Deliverable';
    content.gcr_edits[1].context.data.metadata.artifactKind = 'Deliverable';
  } });
  w.node.created.splice(0, 1, signed);
  const normalize = t.mock.method(String.prototype, 'normalize');
  for (const field of ['data', 'metadata']) {
    const changed = structuredClone(signed);
    changed.content.data[1][field].note = title;
    w.node.before = name => { w.node.created[0] = name === 'storage-program' ? changed : signed; };
    const reader = createDemosSr2Adapter({ rpcUrl: ENDPOINT, sourceCapability: w.source, journal: createInMemoryDemosSr2Journal(),
      readArtifactMaxBytes: 65536 });
    await assert.rejects(reader.read(logicalAddress, { expectedWriter: writer, signedProjection: signed }),
      { code: 'invalid', message: /combining-mark limit/ });
  }
  assert.equal(normalize.mock.calls.some(call => String(call.this).includes('\u0315'.repeat(30))), false);
});

test('context checks the seller bundle against the saved Listing and checks the rest of the seller', () => {
  const identity = { claims: [{ metadata: { label: marks(31) } }] };
  const listing = { seller: { identity } };
  const input = { verifiedListing: { listing }, seller: { identityBundle: canonicalCopy(identity) } };
  const answer = { disposition: 'present', value: { input } };
  for (const body of [answer, { result: { answer } }]) {
    const check = (saved) => checkSellerAnswer(bytesOf(body), undefined, null, saved);
    check(listing);
    assert.throws(() => check(null), { code });
    assert.throws(() => check({ ...listing, listingVersion: 2 }), { code });
    input.seller.note = marks(31);
    assert.throws(() => check(listing), { code });
    delete input.seller.note;
    input.seller.identityBundle.extra = true;
    assert.throws(() => check(listing), { code });
    delete input.seller.identityBundle.extra;
  }
});

test('decomposed context, plan and storage copies match canonical saved values with bounded normalization', async t => {
  const { checkStorageText } = await import('../src/dacs/storage-text.mjs');
  const identity = { claims: [{ metadata: { name: marks(31) } }] };
  const listing = { seller: { identity } }, saved = canonicalCopy(listing);
  const input = { verifiedListing: { listing }, seller: { identityBundle: identity } };
  const plan = { draft: agreementWith(marks(31)) }, stored = canonicalCopy(plan);
  const record = { metadata: { artifactKind: 'Agreement' }, data: plan.draft };
  assert.notDeepEqual(saved, listing);
  const normalize = t.mock.method(String.prototype, 'normalize');
  checkSellerAnswer(bytesOf({ disposition: 'present', value: { input } }), undefined, null, saved);
  checkSellerAnswer(bytesOf(stateAnswer(plan)), undefined, stored);
  checkStorageText(record, record, record, stored.draft);
  assert.throws(() => checkStorageText(record, record, record, { ...stored.draft, extra: true }), { code });
  assert.equal(normalize.mock.calls.some(call => String(call.this).includes('\u0315'.repeat(30))), false);
});
