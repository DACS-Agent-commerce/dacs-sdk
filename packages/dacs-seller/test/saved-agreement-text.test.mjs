// A job whose Agreement has more than thirty combining marks in a row: once the seller has co-signed it, its commit request, the
// buyer's CREATE on the chain and its receipt are read and finished, also after a restart. The same text without a saved copy is refused.
// Real seller agent, durable session and adapter; the node, the seller's publisher and the buyer's wallet are stand-ins.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as core from '@kynesyslabs/dacs';
import { createSellerSr2AgreementAnchor } from '@kynesyslabs/dacs-client/node-wallet';
import { createSellerAgent } from '../src/dacs/seller-agent.mjs';
import { agreementInput, contributionVerifier } from '../src/dacs/purchase-protocol.mjs';
import { checkRequestText } from '../src/dacs/request-text.mjs';
import { agentSigning } from './helpers/agent-signing.mjs';
import { agreementCreateProjection } from './helpers/agreement-create-projection.mjs';
import { commitmentFixture } from './helpers/commitment-fixture.mjs';
import { localAnchor, signAnchorWrite } from './helpers/local-anchor-fixture.mjs';
import { proposalForInput } from './helpers/proposal-admission-fixture.mjs';
import { buyer, JOB, NOW, seller } from './helpers/protocol-fixture.mjs';
import { readbackFixture } from './helpers/sr2-readback-fixture.mjs';
import { fixtureIdentityBundle, fixtureListing } from './fixtures/listings.mjs';

const refused = { code: 'canonical.combining_mark_limit' };
// `count` marks in a row after canonical decomposition. The first one composes with its letter, so the canonical text differs from this one.
const marks = (count) => `urn:TEST:e\u0301${'\u0315'.repeat(count - 1)}`;
const canonicalCopy = (value) => JSON.parse(core.canonicalize(value));
const logicalAddress = core.fixedPriceAgreementLogicalAddress(JOB);
const agreementWith = (schemaUrl) => ({ jobId: JOB, terms: { deliverable: { schemaUrl } } });

// The buyer's signed CREATE of `agreement`, which stores its canonical form, on a node read by the real adapter.
function anchored(agreement) {
  const projection = agreementCreateProjection(agreement), world = readbackFixture({ signedTransaction: projection });
  world.state.native.owner = buyer.address;
  assert.deepEqual(world.state.native.data, canonicalCopy(agreement));
  return { ...world, projection, anchor: createSellerSr2AgreementAnchor({ reader: world.adapter }) };
}

// A job whose Listing gives the Agreement `count` marks: proposed, co-signed by the seller and not committed yet.
async function cosigned(t, count) {
  const f = await commitmentFixture(t, { schemaUrl: marks(count) }), { agent, agreement } = await f.prepare(), chain = anchored(agreement);
  assert.equal(agreement.terms.deliverable.schemaUrl, marks(count).normalize('NFC'));
  f.controls.read = (query) => chain.anchor.readAgreement(query);
  return { ...f, agent, agreement, chain };
}

test('the seller adapter reads an Agreement back whatever its text for a caller that holds it, and checks its receipt', async () => {
  const agreement = agreementWith(marks(31)), { adapter } = anchored(agreement), wanted = { expectedWriter: buyer.claim, expectedArtifactKind: 'Agreement' };
  for (const savedAgreement of [agreement, canonicalCopy(agreement)]) {
    const seen = await adapter.read(logicalAddress, { ...wanted, savedAgreement });
    assert.deepEqual([seen.status, seen.artifact], ['present', canonicalCopy(agreement)]);
    assert.equal(await adapter.verifyReceipt({ receipt: seen.receipt, logicalAddress, artifact: savedAgreement, expectedWriter: buyer.claim, artifactKind: 'Agreement' }), 'valid');
  }
});

test('without a saved copy the seller adapter admits an Agreement at thirty marks and refuses it at thirty-one', async () => {
  const wanted = { expectedWriter: buyer.claim, expectedArtifactKind: 'Agreement' };
  assert.equal((await anchored(agreementWith(marks(30))).adapter.read(logicalAddress, wanted)).status, 'present');
  const over = anchored(agreementWith(marks(31)));
  for (const extra of [{}, { savedAgreement: agreementWith(marks(30)) }, { savedAgreement: agreementWith(marks(32)) }]) {
    await assert.rejects(over.adapter.read(logicalAddress, { ...wanted, ...extra }), { code: 'invalid', message: /combining-mark limit/ });
  }
});

test('Agreement recheck reads a saved Agreement back whatever its text and refuses any other text over the limit', async () => {
  const agreement = agreementWith(marks(31)), { adapter, anchor } = anchored(agreement);
  const seen = await adapter.read(logicalAddress, { expectedWriter: buyer.claim, expectedArtifactKind: 'Agreement', savedAgreement: agreement });
  const request = { logicalAddress, writer: buyer.claim, agreementHash: core.contentHash(agreement), receipt: seen.receipt };
  for (const savedAgreement of [agreement, canonicalCopy(agreement)]) {
    assert.equal((await anchor.readAgreement({ ...request, savedAgreement })).disposition, 'present');
    assert.equal((await adapter.recheck(seen.receipt, { expectedWriter: buyer.claim, savedAgreement })).status, 'present');
    assert.equal((await anchor.recheckAgreement({ ...request, savedAgreement })).disposition, 'present');
  }
  for (const extra of [{}, { savedAgreement: agreementWith(marks(30)) }, { savedAgreement: agreementWith(marks(32)) }]) {
    await assert.rejects(adapter.recheck(seen.receipt, { expectedWriter: buyer.claim, ...extra }), { code: 'invalid', message: /combining-mark limit/ });
    const read = await anchor.readAgreement({ ...request, ...extra });
    assert.equal(read.disposition, 'indeterminate');
    assert.equal(read.authenticated, undefined);
    assert.match(read.reason, /combining-mark limit/);
    const rechecked = await anchor.recheckAgreement({ ...request, ...extra });
    assert.equal(rechecked.disposition, 'indeterminate');
    assert.equal(rechecked.authenticated, undefined);
    assert.match(rechecked.reason, /combining-mark limit/);
  }
  const within = agreementWith(marks(30)), withinWorld = anchored(within);
  const withinSeen = await withinWorld.adapter.read(logicalAddress, { expectedWriter: buyer.claim, expectedArtifactKind: 'Agreement' });
  assert.equal((await withinWorld.adapter.recheck(withinSeen.receipt, { expectedWriter: buyer.claim })).status, 'present');
  assert.equal((await withinWorld.anchor.recheckAgreement({ logicalAddress, writer: buyer.claim, agreementHash: core.contentHash(within), receipt: withinSeen.receipt })).disposition, 'present');
});

test('an unsaved Agreement over the limit is refused before it is normalized when its signed CREATE is given', async (t) => {
  const { adapter, projection } = anchored(agreementWith(marks(31))), normalize = t.mock.method(String.prototype, 'normalize');
  await assert.rejects(adapter.read(logicalAddress, { expectedWriter: buyer.claim, expectedArtifactKind: 'Agreement', signedProjection: projection }),
    { code: 'invalid', message: /combining-mark limit/ });
  assert.equal(normalize.mock.calls.some((call) => String(call.this).includes('\u0315'.repeat(30))), false);
});

for (const restart of [false, true]) test(`a co-signed Agreement is committed once whatever its text${restart ? ' after a restart' : ''}, and reads back after the next one`, async (t) => {
  const f = await cosigned(t, 31), request = { jobId: JOB, signedProjection: f.chain.projection };
  let agent = f.agent;
  const reopen = async () => { agent.close(); agent = await f.open(); };
  if (restart) await reopen();
  assert.equal((await agent.commit(request)).status, 'committed');
  const kept = agent.durableSessionOf(JOB).commitment;
  await reopen();
  assert.equal((await agent.commit(request)).status, 'committed');
  assert.deepEqual(agent.durableSessionOf(JOB).commitment, kept);
  assert.equal(f.local.writes.length, 1, 'one commitment is written');
});

test('a commit request may repeat the co-signed Agreement before the first commit, after a restart and after the commit', async (t) => {
  const f = await cosigned(t, 31), { projection } = f.chain;
  const ask = (agent, path, body) => checkRequestText({ agent, path, body, rawBody: Buffer.from(JSON.stringify(body)) });
  const other = agreementCreateProjection({ ...f.agreement, terms: { ...f.agreement.terms, deliverable: { schemaUrl: marks(32) } } });
  const check = (agent) => {
    ask(agent, '/dacs/v1/commitments', { jobId: JOB, signedProjection: projection });
    ask(agent, '/dacs/v1/commitments', { jobId: JOB, signedProjectionText: JSON.stringify(projection) });
    for (const agreement of [f.agreement, canonicalCopy(f.agreement)]) ask(agent, '/dacs/v1/commitments/signature', { jobId: JOB, agreement, signedProjection: projection });
    assert.throws(() => ask(agent, '/dacs/v1/commitments', { jobId: JOB, signedProjection: projection, note: marks(31) }), refused);
    assert.throws(() => ask(agent, '/dacs/v1/commitments', { jobId: JOB, signedProjection: { ...projection, note: marks(31) } }), refused);
    assert.throws(() => ask(agent, '/dacs/v1/commitments', { jobId: JOB, signedProjection: other }), refused);
  };
  check(f.agent);
  f.agent.close();
  const next = await f.open();
  check(next);
  assert.equal((await next.commit({ jobId: JOB, signedProjection: projection })).status, 'committed');
  check(next);
});

for (const added of [1, 2]) test(`the buyer CREATE gains ${added} signature(s) before verification and the seller commits once`, async (t) => {
  const f = await cosigned(t, 1), { adapter, block, projection } = f.chain;
  const request = { jobId: JOB, signedProjection: projection };
  Object.assign(block.validation_data, { round: 2, signatures: { a: 'one', b: 'two' } });
  const read = adapter.read;
  let first, saved;
  t.mock.method(adapter, 'read', async (...args) => {
    const record = await read(...args);
    first = record.receipt;
    saved = JSON.stringify(first);
    block.validation_data.signatures.c = 'three';
    if (added === 2) block.validation_data.signatures.d = 'four';
    return record;
  }, { times: 1 });
  assert.equal((await f.agent.commit(request)).status, 'committed');
  assert.equal(first.writer, buyer.claim);
  assert.equal(first.blockRef.id, block.hash);
  assert.equal(f.local.writes.length, 1);
  assert.equal((await f.agent.commit(request)).status, 'committed');
  assert.equal(f.local.writes.length, 1);
  const commitment = f.agent.durableSessionOf(JOB).commitment;
  f.agent.close();
  const reopened = await f.open();
  assert.equal((await reopened.commit(request)).status, 'committed');
  assert.deepEqual(reopened.durableSessionOf(JOB).commitment, commitment);
  assert.equal(f.local.writes.length, 1);
  assert.equal(JSON.stringify(first), saved);
});

test('an Agreement on the chain with too many marks that the seller did not co-sign is refused before any commitment', async (t) => {
  const f = await cosigned(t, 30), over = { ...f.agreement, terms: { ...f.agreement.terms, deliverable: { schemaUrl: marks(31) } } };
  const read = f.controls.read;
  f.controls.read = async (query) => ({ ...await read(query), artifact: over });
  await assert.rejects(f.agent.commit({ jobId: JOB, signedProjection: f.chain.projection }), { code: 'agreement_anchor_invalid', status: 422 });
  assert.equal(f.local.writes.length, 0);
  f.controls.read = read;
  assert.equal((await f.agent.commit({ jobId: JOB, signedProjection: f.chain.projection })).status, 'committed');
});

test('over the fixture anchors a co-signed Agreement is committed whatever its text and any other text over the limit is refused', async (t) => {
  const draft = fixtureListing(seller, { now: NOW });
  delete draft.signature;
  draft.offering.deliverable.schemaUrl = marks(31);
  const listing = await core.signComponentArtifact(draft, core.ARTIFACT_SEPARATORS.Listing, { signer: seller.claim, algorithm: 'ed25519', sign: seller.signBytes });
  const anchors = localAnchor({ now: () => NOW });
  const agent = await createSellerAgent({ ...agentSigning({ claim: seller.claim, sign: seller.signBytes }), listing, anchors, simulatedFixture: true, now: () => NOW });
  t.after(() => agent.close());
  const request = await proposalForInput(agreementInput({ jobId: JOB, listing, buyerBundle: fixtureIdentityBundle(buyer, NOW), generatedAt: NOW }));
  const { contribution } = await agent.receiveProposal(request);
  const agreement = await core.finalizeFixedPriceAgreementContributions(request.proposal.plan, [request.proposal.buyerContribution, contribution], contributionVerifier);
  await anchors.write({ logicalAddress, artifact: agreement, writer: buyer.claim, writerSignature: signAnchorWrite(buyer.signBytes, logicalAddress, core.contentHash(agreement)) });
  const other = { ...agreement, terms: { ...agreement.terms, deliverable: { schemaUrl: marks(32) } } };
  anchors.controls.read = (row) => (row?.artifact?.jobId === JOB ? { ...row, artifact: other } : row);
  await assert.rejects(agent.commit({ jobId: JOB }), (error) => error.code === 'agreement_anchor_invalid' && error.cause?.code === refused.code);
  anchors.controls.read = (row) => row;
  assert.equal((await agent.commit({ jobId: JOB })).status, 'committed');
});

test('commit requests admit all SDK CREATE copies of the saved Agreement and check each edit', async (t) => {
  const { signSdkCreate } = await import('./helpers/anchor-isolated-fixture.mjs');
  const f = await cosigned(t, 31);
  const projection = await signSdkCreate(f.chain.projection, { writer: buyer });
  const copies = value => value.content.gcr_edits.filter(edit => edit.context?.data?.variables?.data);
  assert.ok(copies(projection).length);
  const changed = structuredClone(projection);
  copies(changed)[0].context.data.variables.data.jobId = '1'.repeat(26);
  for (const asText of [false, true]) {
    const ask = value => {
      const body = { jobId: JOB, ...(asText ? { signedProjectionText: JSON.stringify(value) } : { signedProjection: value }) };
      checkRequestText({ agent: f.agent, path: '/dacs/v1/commitments', body, rawBody: Buffer.from(JSON.stringify(body)) });
    };
    const original = JSON.stringify(projection);
    ask(projection);
    assert.equal(JSON.stringify(projection), original);
    assert.throws(() => ask(changed), refused);
    assert.throws(() => ask({ ...projection, note: marks(31) }), refused);
  }
});

test('native data and metadata match the signed record before long text reaches normalization', async t => {
  const title = marks(31);
  const kept = readbackFixture({ artifact: { title }, metadata: { note: title } });
  const clean = readbackFixture();
  const normalize = t.mock.method(String.prototype, 'normalize');
  const read = world => world.adapter.read(world.logicalAddress, { expectedWriter: world.expectedWriter });
  assert.deepEqual((await read(kept)).artifact, { title });
  for (const field of ['data', 'metadata']) {
    clean.native[field].note = title;
    await assert.rejects(read(clean), { code: 'invalid', message: /combining-mark limit/ });
    delete clean.native[field].note;
  }
  assert.equal(normalize.mock.calls.some(call => String(call.this).includes('\u0315'.repeat(30))), false);
});

test('decomposed Agreement copies match the saved job on storage and commit reads with bounded normalization', async t => {
  const { checkStorageText } = await import('../src/dacs/storage-text.mjs');
  const agreement = agreementWith(marks(31)), saved = canonicalCopy(agreement);
  const record = { metadata: { artifactKind: 'Agreement' }, data: agreement };
  const agent = { durableSessionOf: () => ({ jobId: JOB, agreement: saved }) };
  const projection = { content: { data: ['storageProgram', record] } };
  const check = (path, body) => checkRequestText({ path, agent, body, rawBody: Buffer.from(JSON.stringify(body)) });
  assert.notDeepEqual(saved, agreement);
  const normalize = t.mock.method(String.prototype, 'normalize');
  checkStorageText(record, record, record, saved);
  check('/dacs/v1/commitments', { jobId: JOB, signedProjection: projection });
  check('/dacs/v1/commitments/signature', { jobId: JOB, agreement, signedProjectionText: JSON.stringify(projection) });
  agreement.extra = true;
  assert.throws(() => checkStorageText(record, record, record, saved), refused);
  assert.throws(() => check('/dacs/v1/commitments/signature', { jobId: JOB, agreement }), refused);
  assert.equal(normalize.mock.calls.some(call => String(call.this).includes('\u0315'.repeat(30))), false);
});

test('seller readback recognizes the Agreement held only in the wallet plan', async () => {
  const { DEMOS_SR2_FIXTURE_CHAIN_IDENTITY } = await import('../src/dacs/demos-sr2-adapter.mjs');
  const agreement = agreementWith(marks(31));
  const { adapter, journal, native, projection } = anchored(agreement);
  const plan = {
    planId: 'TEST-agreement', scope: core.canonicalize(['http://127.0.0.1:9922', DEMOS_SR2_FIXTURE_CHAIN_IDENTITY]),
    logicalAddress, writer: buyer.claim, nativeAddress: native.storageAddress, artifactKind: 'Agreement',
    authorizationProfile: 'embedded-storage-anchor-create', authorizedTransaction: projection, authorizationMessage: projection.hash,
    envelopeHash: native.metadata.envelopeHash, hash: native.metadata.contentHash,
  };
  const read = () => adapter.read(logicalAddress, { expectedWriter: buyer.claim, expectedArtifactKind: 'Agreement' });
  journal.put({ ...plan, artifact: agreementWith(marks(32)) });
  await assert.rejects(read(), { code: 'invalid', message: /combining-mark limit/ });
  journal.put({ ...plan, artifact: agreement });
  const result = await read();
  assert.equal(result.status, 'present');
  assert.deepEqual(result.artifact, canonicalCopy(agreement));
});
