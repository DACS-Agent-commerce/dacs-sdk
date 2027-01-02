// The real seller agent over its real store. Its two keys are test keys; nothing here reaches a network.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ARTIFACT_SEPARATORS, contentHash, DACS_STANDARD_PIN, finalityCommitmentAddress, identityBundleHash, signComponentArtifact, signedBytes } from '@kynesyslabs/dacs';
import { PHASE1_MODULE_VERSIONS, PHASE1_PROFILE_REVISION } from '@kynesyslabs/dacs/ingress/v1';
import { PHASE1_RECORD_WRITES } from '../../../dist/ingress/v1/profile/policy.js';
import { TP1_APPROVED_IDENTITY_RECORD } from '@kynesyslabs/dacs/wire';
import { DEM_RAIL } from '../src/dacs/listing.mjs';
import { addressForClaim } from '../src/dacs/demos-claims.mjs';
import { buildAdoptedSessionPatch, buildSessionRecord } from '../src/dacs/negotiation/purchase-checks.mjs';
import { listingPin, vetNotPerformedRef } from '../src/dacs/purchase-protocol.mjs';
import { createSellerAgent } from '../src/dacs/seller-agent.mjs';
import { createRangeRecord } from '../src/dacs/seller-range-record.mjs';
import { fixtureIdentityBundle, fixtureListing } from './fixtures/listings.mjs';
import { integrityRoleOf, readOnlyRoleOf, testEffectBoundary } from './helpers/agent-signing.mjs';
import { localAnchor } from './helpers/local-anchor-fixture.mjs';
import { buyer, JOB as jobId, NOW, seller, testWallet } from './helpers/protocol-fixture.mjs';
import { fixtureProposal } from './helpers/seller-agent-isolated-fixture.mjs';

const { ...draft } = fixtureListing(seller, { now: NOW, acceptedRails: [DEM_RAIL],
  pricing: { kind: 'negotiable', bandCenter: { amount: '2.5', currency: 'DEM' }, minPct: 20, maxPct: 10 },
  pipeline: [{ kind: 'negotiate-rfq', parameters: { maxTurns: 4, timeoutSec: 300, rfqInitiator: 'buyer' } }, { kind: 'commit-payee-bound-agreement' },
    { kind: 'pay-dem', parameters: { rail: DEM_RAIL.railId } }, { kind: 'deliver-storage-program' }] });
delete draft.signature;
draft.terms.deadlineSecAfterCommit = 21600;
draft.seller.publicEndpoint = 'https://seller.example';
const listing = await signComponentArtifact(structuredClone(draft),ARTIFACT_SEPARATORS.Listing, { signer: seller.claim, algorithm: 'ed25519', sign: seller.signBytes });
const buyerBundle = fixtureIdentityBundle(buyer, NOW), bundleHash = identityBundleHash(buyerBundle);

function agreementOf(change = {}) {
  const party = (role, wallet, hash) => ({ role, bundleHash: hash, primaryClaim: wallet.claim, vetRecordRef: vetNotPerformedRef(jobId, wallet.claim) });
  const body = { agreementVersion: '1', jobId, listingRef: listingPin(listing), derivedFromPattern: 'rfq', generatedAt: NOW,
    derivedFromChannel: { subnet: 'c'.repeat(64), lastMessageHash: 'd'.repeat(64) },
    parties: [party('buyer', buyer, bundleHash), party('seller', seller, identityBundleHash(listing.seller.identity))],
    terms: { price: { amount: '2.3', currency: 'DEM' }, rail: DEM_RAIL, deliverable: listing.offering.deliverable, deadline: NOW + 21_600_000,
      payoutBindings: [{ railId: DEM_RAIL.railId, phaseIndex: 2, payeeAddress: addressForClaim(seller.claim) }] }, ...change };
  const agreementHash = contentHash(body), bytes = signedBytes('dacs-payee-bound-agreement:v1:', agreementHash);
  const signatures = [buyer, seller].map(wallet => ({ party: wallet.claim, algorithm: 'ed25519', value: wallet.signBytes(bytes).toString('base64url') }));
  return { agreement: { ...body, signatures }, agreementHash };
}
const { agreement, agreementHash } = agreementOf();
const input = { jobId, sessionRecord: buildSessionRecord(jobId, buyerBundle, bundleHash), agreement, agreementHash };
const code = async answer => (await answer).code;

async function world(t) {
  const directory = await mkdtemp(join(tmpdir(), 'TEST-range-record-')), signer = { ...seller, sign: seller.signBytes };
  const { effectBoundary } = testEffectBoundary({}), anchors = localAnchor({ now: () => NOW });
  const open = more => createSellerAgent({ effectSigner: signer, integritySigner: integrityRoleOf(signer), readOnlyAnswerSigner: readOnlyRoleOf(signer),
    effectBoundary, listing, anchors, durableDirectory: directory, now: () => NOW, simulatedFixture: true, observeDemosTransfer: async () => null, negotiationMode: 'rfq', ...more });
  const w = { open, agent: await open(), async restart() { w.agent.close(); w.agent = await open(); return w.agent; } };
  t.after(async () => { w.agent.close(); await rm(directory, { recursive: true, force: true }); });
  return w;
}

test('the agent keeps the signed Agreement of a talk, and names its hash only once the command key is bound', async t => {
  const w = await world(t);
  assert.equal(w.agent.transportAgreementOf(jobId), null);
  assert.equal(w.agent.boundAgreementHashOf(jobId), null);
  assert.equal(await code(w.agent.saveTalkBinding({ jobId, agreementHash, generation: 1 })), 'changed', 'nothing is kept yet');
  assert.deepEqual(await w.agent.retainTalkAgreement(input), { ok: true });
  assert.deepEqual(w.agent.transportAgreementOf(jobId), agreement);
  assert.equal(w.agent.boundAgreementHashOf(jobId), null, 'not bound yet');
  assert.equal(w.agent.retainedAgreementDeadline(jobId), agreement.terms.deadline);
  await w.restart();
  assert.deepEqual(w.agent.transportAgreementOf(jobId), agreement);
  assert.deepEqual(await w.agent.retainTalkAgreement(input), { ok: true }, 'an exact repeat');
  assert.deepEqual(await w.agent.saveTalkBinding({ jobId, agreementHash, generation: 1 }), { ok: true });
  assert.deepEqual(await w.agent.saveTalkBinding({ jobId, agreementHash, generation: 1 }), { ok: true });
  assert.equal(await code(w.agent.saveTalkBinding({ jobId, agreementHash, generation: 2 })), 'changed');
  assert.equal(w.agent.boundAgreementHashOf(jobId), agreementHash);
  assert.equal((await w.restart()).boundAgreementHashOf(jobId), agreementHash);
  const other = agreementOf({ generatedAt: NOW + 1 });
  assert.equal(await code(w.agent.retainTalkAgreement({ ...input, ...other })), 'changed', 'a second Agreement');
  assert.deepEqual(w.agent.transportAgreementOf(jobId), agreement);
});

test('an Agreement that does not fit the job, the Listing, the parties, its hash or its signatures is not kept', async t => {
  const w = await world(t), stranger = fixtureIdentityBundle(testWallet(21), NOW);
  const cases = {
    hash: { ...input, agreementHash: 'e'.repeat(64) },
    job: { ...input, ...agreementOf({ jobId: '01J8N4YV7YVYQ4DB7M8T4C7W0B' }) },
    listing: { ...input, ...agreementOf({ listingRef: { ...listingPin(listing), version: 2 } }) },
    pattern: { ...input, ...agreementOf({ derivedFromPattern: 'fixed-price' }) },
    parties: { ...input, sessionRecord: buildSessionRecord(jobId, stranger, identityBundleHash(stranger)) },
    signatures: { ...input, agreement: { ...agreement, signatures: agreement.signatures.slice(0, 1) } },
  };
  for (const [name, value] of Object.entries(cases)) assert.equal(await code(w.agent.retainTalkAgreement(value)), 'agreement', name);
  const forged = structuredClone(input);
  forged.sessionRecord.buyerBundle.presentation.signatures[0].signature = Buffer.alloc(64, 1).toString('base64url');
  const refused = await w.agent.retainTalkAgreement(forged);
  assert.equal(refused.ok, false, 'the checks of a proposal hold here too');
  assert.equal(w.agent.transportAgreementOf(jobId), null);
});

test('the order of a talk starts with its approved profile and the block from which its payment is proven', async t => {
  const w = await world(t), { chainIdentity, pinVersion } = TP1_APPROVED_IDENTITY_RECORD, asked = [];
  const profile = { base: DACS_STANDARD_PIN, revision: PHASE1_PROFILE_REVISION, modules: PHASE1_MODULE_VERSIONS, recordWrites: PHASE1_RECORD_WRITES, id: 'dacs-testnet-tp1', chainIdentity, pinVersion };
  let start = null;
  const checks = { beforeSigning() {}, commitmentStart(...of) { asked.push(of); if (!start) throw new Error('TEST no block yet'); return start; } };
  w.agent.close();
  w.agent = await w.open({ purchaseProfile: () => profile, twoSided: () => checks });
  assert.equal(await code(w.agent.retainTalkAgreement(input)), 'store');
  assert.equal(w.agent.durableSessionOf(jobId) ?? null, null, 'nothing is kept without the block');
  start = { height: 7 };
  for (const kept of [start, { height: 9 }]) {
    start = kept;
    assert.deepEqual(await w.agent.retainTalkAgreement(input), { ok: true });
    const { proofStart, twoSidedProfile } = w.agent.durableSessionOf(jobId);
    assert.deepEqual([proofStart, twoSidedProfile], [{ height: 7 }, true], 'a repeat keeps the first block');
  }
  assert.deepEqual(asked, [[jobId, bundleHash], [jobId, bundleHash]]);
});

test('the adopted values are read back only after their save, and must be those of the kept Agreement', async t => {
  const w = await world(t), adopted = buildAdoptedSessionPatch({ agreement, agreementHash, valuesDigest: 'f'.repeat(64) }).value;
  await w.agent.retainTalkAgreement(input);
  assert.equal(await code(w.agent.saveAdoptedSession(jobId, adopted)), 'missing', 'not bound yet');
  await w.agent.saveTalkBinding({ jobId, agreementHash, generation: 1 });
  assert.equal(await w.agent.readAdoptedSession(jobId), null);
  assert.equal(await code(w.agent.saveAdoptedSession(jobId, { ...adopted, price: { ...adopted.price, amountOs: '1' } })), 'agreement');
  assert.equal(await w.agent.readAdoptedSession(jobId), null);
  assert.deepEqual(await w.agent.saveAdoptedSession(jobId, adopted), { ok: true });
  await w.restart();
  assert.deepEqual(await w.agent.readAdoptedSession(jobId), adopted);
  assert.deepEqual(await w.agent.saveAdoptedSession(jobId, adopted), { ok: true });
  assert.equal(await code(w.agent.saveAdoptedSession(jobId, { ...adopted, valuesDigest: '0'.repeat(64) })), 'changed');
});

test('the finalized commitment is saved once, and only for the adopted Agreement', async t => {
  const w = await world(t), adopted = buildAdoptedSessionPatch({ agreement, agreementHash, valuesDigest: 'f'.repeat(64) }).value;
  const commitment = { logicalAddress: finalityCommitmentAddress(jobId), agreementHash, committedAt: NOW, record: { jobId, agreementHash, pattern: 'rfq' } };
  const finalized = { ...adopted, agreement, commitment, phaseResults: [], startedAt: NOW, lastUpdatedAt: NOW, stage: 'committed' };
  await w.agent.retainTalkAgreement(input);
  await w.agent.saveTalkBinding({ jobId, agreementHash, generation: 1 });
  assert.equal(await code(w.agent.saveFinalizedSession(jobId, finalized)), 'missing', 'nothing is adopted yet');
  await w.agent.saveAdoptedSession(jobId, adopted);
  const other = agreementOf({ generatedAt: NOW + 1 });
  assert.equal(await code(w.agent.saveFinalizedSession(jobId, { ...finalized, agreement: other.agreement })), 'agreement');
  assert.equal(await code(w.agent.saveFinalizedSession(jobId, { ...finalized, commitment: { ...commitment, agreementHash: other.agreementHash } })), 'agreement');
  assert.deepEqual(await w.agent.saveFinalizedSession(jobId, finalized), { ok: true });
  assert.deepEqual(await w.agent.saveFinalizedSession(jobId, finalized), { ok: true }, 'an exact repeat');
  assert.equal(await code(w.agent.saveFinalizedSession(jobId, { ...finalized, commitment: { ...commitment, committedAt: NOW + 1 } })), 'changed');
  assert.deepEqual(await w.agent.readAdoptedSession(jobId), { ...adopted, agreement, commitment });
  const { stage, agreementHash: bound, vetCheckpoint } = w.agent.durableSessionOf(jobId);
  assert.deepEqual([stage, bound], ['committed', agreementHash]);
  assert.equal(vetCheckpoint, undefined, 'the fixture profile has no Vet records');
  // The native profile also saves the two references its restart reads.
  let saved = w.agent.durableSessionOf(jobId);
  for (const name of ['agreement', 'commitment', 'phaseResults', 'startedAt', 'lastUpdatedAt']) delete saved[name];
  saved.stage = 'proposed';
  const native = createRangeRecord({ seller: seller.claim, listingPin: listingPin(listing), vetted: true, load: () => saved, withJob: (_id, work) => work(saved), save: async session => { saved = session; } });
  assert.deepEqual(await native.saveFinalizedSession(jobId, finalized), { ok: true });
  assert.deepEqual(saved.vetCheckpoint, { buyer: agreement.parties[0].vetRecordRef, seller: agreement.parties[1].vetRecordRef });
});

test('the paths of a fixed price refuse the job of a talk, and a fixed-price agent has none of these functions', async t => {
  const w = await world(t);
  await w.agent.retainTalkAgreement(input);
  await w.agent.saveTalkBinding({ jobId, agreementHash, generation: 1 });
  await assert.rejects(async () => w.agent.commit({ jobId, signedProjection: {} }), { code: 'not_agreed' });
  const { body } = await fixtureProposal(fixtureListing(seller, { now: NOW }), jobId);
  await assert.rejects(async () => w.agent.receiveProposal(body), { code: 'not_agreed' });
  assert.deepEqual(w.agent.transportAgreementOf(jobId), agreement);
  w.agent.close();
  const durableDirectory = await mkdtemp(join(tmpdir(), 'TEST-fixed-'));
  t.after(() => rm(durableDirectory, { recursive: true, force: true }));
  const fixed = await w.open({ listing: fixtureListing(seller, { now: NOW }), negotiationMode: undefined, durableDirectory });
  for (const name of ['retainTalkAgreement', 'saveTalkBinding', 'boundAgreementHashOf', 'saveAdoptedSession', 'saveFinalizedSession', 'readAdoptedSession']) assert.equal(name in fixed, false, name);
  fixed.close();
  await w.restart();
});
