import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { BASE_REQUIREMENT, canonicalize, compositeVerificationAddress, contentHash, decodeDemosAnchorReceiptProof,
  evaluationDigest, expectedEvaluations, identityBundleHash, logicalToStorageProgramName, sha256Hex } from '@kynesyslabs/dacs';
import { createDevnetDemoAgreementContextProvider } from '../src/devnet-demo/agreement-context.mjs';
import { verifyFixtureReceipt } from '../src/dacs/fixture-anchors.mjs';
import { world } from './helpers/seller-checks-world.mjs';
import { LISTING, PIN } from './helpers/seller-directed-join.mjs';
import { receiptFor } from './helpers/directed-vet-agreement.mjs';
import { buyer, seller, fixtureRecord, JOB, NOW } from './helpers/protocol-fixture.mjs';
import { productionFixture, recordFor } from './helpers/vet-production-fixture.mjs';
import { inCodeSessionRegistry } from './helpers/session-registry-fixture.mjs';

const writable = () => true;
const next = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
const parties = { buyer: buyer.claim, seller: seller.claim };
const receipt = (record, writer) => {
  const raw = fixtureRecord(compositeVerificationAddress(record.jobId, record.evaluatedParty), record, writer).receipt;
  const { logicalAddress, observedAt, contentHash: valueHash } = raw;
  const value = { proofVersion: '1', chainIdentity: 'a'.repeat(64), writer: writer.address, operation: 'create',
    signedTransactionHash: 'b'.repeat(64), finalityProofHash: 'c'.repeat(64),
    nativeRead: { observedAt, programName: logicalToStorageProgramName(logicalAddress), valueHash } };
  const built = { ...raw, substrate: 'demos', nonce: '2', finalityProfile: 'demos-bft-confirmed-native-read',
    transactionRef: { ...raw.transactionRef, kind: 'demos-storage-program' },
    evidence: { kind: 'demos-bft-write-proof-v1', value: Buffer.from(canonicalize(value)).toString('base64url') } };
  fixtureReceipts.set(built.transactionRef.value, raw);
  return built;
};
const fixtureReceipts = new Map();

async function setup(t) {
  const directory = mkdtempSync(join(tmpdir(), 'seller-presence-'));
  const host = world(directory, {}, parties);
  t.after(async () => { await host.close(); rmSync(directory, { recursive: true, force: true }); });
  const ports = host.state.provider, f = productionFixture(), decisions = new Map(), questions = [];
  async function purchase(jobId) {
    const input = f.input(jobId);
    input.scope.listingPin = PIN;
    const { evaluations } = expectedEvaluations({ job: jobId, parties },
      { sellerAboutBuyer: LISTING.buyerRequirement, buyerAboutSeller: BASE_REQUIREMENT });
    const record = await recordFor({ jobId, identityBundle: input.buyerIdentityBundle, requirement: LISTING.buyerRequirement }, seller);
    const { signature, ...body } = record;
    const { snapshotHash: registryHash } = await inCodeSessionRegistry(jobId);
    decisions.set(jobId, { evaluator: seller.claim, evaluation: evaluationDigest(evaluations.sellerAboutBuyer),
      body, signature, operationId: contentHash(body), receipt: receipt(record, seller), registryHash,
      presence: { sessionRecipeRegistrySnapshotHash: registryHash }, freshness: [], dealSpecific: [] });
    return input;
  }
  const input = await purchase(JOB);
  function saved(evaluator, jobId) {
    assert.equal(evaluator, seller.claim);
    return structuredClone(decisions.get(jobId));
  }
  function provider(overrides = {}) {
    const context = createDevnetDemoAgreementContextProvider({ ...f.config, listing: LISTING, counterparty: null,
      anchor: { ...f.anchor, verifyReceipt: ({ receipt, logicalAddress, artifact, verifier }) => {
        const raw = fixtureReceipts.get(receipt?.transactionRef?.value);
        if (!raw) return 'invalid';
        const proof = decodeDemosAnchorReceiptProof(receipt);
        if (proof.operation !== 'create' || proof.nativeRead.programName !== logicalToStorageProgramName(logicalAddress)
          || proof.nativeRead.valueHash !== contentHash(artifact)) return 'invalid';
        return verifyFixtureReceipt({ receipt: raw, logicalAddress, hash: contentHash(artifact), expectedWriter: verifier });
      } } });
    context.bindCounterparty({ ...ports, counterparty: f.counterparty, endCheck: assert.fail,
      directedVet: { saved, finish: saved },
      receiptOf: record => ({ from: 'chain', receipt: receiptFor(record, NOW) }),
      async otherSide(rows, copies, question, deps, read) {
        questions.push({ question, deps });
        return ports.otherSide(rows, copies, question, deps, read);
      }, ...overrides });
    return context;
  }
  return { f, input, decisions, questions, provider, purchase, saved };
}

test('step 09 authenticates the buyer copy and the final context', async t => {
  await t.test('the seller supplies its job pin and checks the presented bundle', async t => {
    const { provider, input, questions, decisions } = await setup(t);
    const answer = await provider().resolveBuyer(input, { writable });
    assert.equal(answer.disposition, 'present');
    const { question, deps } = questions[0];
    const { bundle } = question.presented, hash = decisions.get(JOB).registryHash;
    assert.equal(question.sessionRecipeRegistrySnapshotHash, hash);
    assert.equal(await deps.isSessionRecipeRegistrySnapshotAuthenticated(hash), true);
    assert.equal(await deps.isSessionRecipeRegistrySnapshotAuthenticated(sha256Hex('other')), false);
    assert.equal(await deps.verifyIdentityPresentation({ bundle, bundleHash: identityBundleHash(bundle) }), true);
    assert.equal(await deps.isPresentedClaimControlled({ bundle, claim: { ref: seller.claim } }), true);
    assert.equal(await deps.isPresentedClaimControlled({ bundle, claim: { ref: buyer.claim } }), false);
  });

  await t.test('even with a verified copy, both records must pass the final strict check', async t => {
    const { provider, input } = await setup(t);
    // Isolate the last check from the earlier stop, keeping both signed records and fixture receipts.
    const context = provider({ otherSide(_rows, [{ record }]) {
      return { state: 'fetched', copies: [{ verification: { status: 'valid', record }, receipt: receiptFor(record, NOW) }] };
    } });
    assert.equal((await context.resolveBuyer(input, { writable })).disposition, 'present');
  });
});

test('repeat, reopen and the next purchase use the corresponding saved decision', async t => {
  const { f, provider, input, questions, decisions, purchase } = await setup(t);
  const first = provider(), answer = await first.resolveBuyer(input, { writable });
  assert.deepEqual(await first.resolveBuyer(input, { writable }), answer);
  assert.deepEqual(await provider().recoverBuyer(input), answer);
  assert.equal(f.seen.length, 1);
  assert.equal(f.controls.presentationSigns, 1);
  const later = await purchase(next);
  const held = decisions.get(next);
  decisions.set(next, decisions.get(JOB));
  await assert.rejects(provider().resolveBuyer(later, { writable }), { code: 'seller_vet_reconciliation_required' });
  assert.equal(f.seen.length, 1);
  decisions.set(next, held);
  assert.equal((await provider().resolveBuyer(later, { writable })).disposition, 'present');
  const { question, deps } = questions.at(-1), previous = questions[0].question.presented.bundle;
  assert.equal(question.evaluation.session.job, next);
  assert.equal(question.sessionRecipeRegistrySnapshotHash, held.registryHash);
  assert.equal(await deps.verifyIdentityPresentation({ bundle: previous, bundleHash: identityBundleHash(previous) }), false);
  assert.equal(await deps.isPresentedClaimControlled({ bundle: previous, claim: { ref: seller.claim } }), false);
  assert.equal(f.seen.length, 2);
});

test('missing, damaged or unreadable local evidence holds the job until the saved decision is readable and intact', async t => {
  const { provider, input, decisions, saved, f } = await setup(t);
  const good = decisions.get(JOB);
  const other = sha256Hex('other registry');
  for (const damaged of [
    { ...good, presence: undefined, registryHash: undefined },
    { ...good, presence: { sessionRecipeRegistrySnapshotHash: other } },
    { ...good, registryHash: 'invalid', presence: { sessionRecipeRegistrySnapshotHash: 'invalid' } },
    { ...good, evaluator: buyer.claim },
    { ...good, body: { ...good.body, bundleHash: sha256Hex('old bundle') } },
  ]) {
    decisions.set(JOB, damaged);
    await assert.rejects(provider().resolveBuyer(input, { writable }), { code: 'seller_vet_reconciliation_required' });
  }
  decisions.set(JOB, good);
  const broken = provider({ directedVet: { saved() { throw new Error('row unreadable'); }, finish: assert.fail } });
  await assert.rejects(broken.resolveBuyer(input, { writable }), /row unreadable/);
  assert.equal(f.controls.signs, 0);
  assert.equal(f.seen.length, 0);
  const changed = { ...good, registryHash: other, presence: { sessionRecipeRegistrySnapshotHash: other } };
  const replaced = provider({ directedVet: { saved, finish: () => changed } });
  await assert.rejects(replaced.resolveBuyer(input, { writable }), { code: 'seller_vet_reconciliation_required' });
  const result = await provider().resolveBuyer(input, { writable });
  assert.equal(result.disposition, 'present');
  decisions.set(JOB, { ...good, presence: undefined });
  await assert.rejects(provider().recoverBuyer(input), { code: 'seller_vet_reconciliation_required' });
  decisions.set(JOB, good);
  assert.deepEqual(await provider().recoverBuyer(input), result);
  assert.equal(f.seen.length, 1);
});

test('a buyer reply cannot establish its own receipt or change the seller pin during verification', async t => {
  const { f, provider, input, decisions } = await setup(t);
  const good = decisions.get(JOB);
  const missing = provider({ receiptOf: () => null });
  await assert.rejects(missing.resolveBuyer(input, { writable }), { code: 'seller_vet_reconciliation_required' });
  const changed = provider({ receiptOf(record) {
    const registryHash = sha256Hex('replacement');
    decisions.set(JOB, { ...good, registryHash, presence: { sessionRecipeRegistrySnapshotHash: registryHash } });
    return { from: 'chain', receipt: receiptFor(record, NOW) };
  } });
  await assert.rejects(changed.resolveBuyer(input, { writable }), { code: 'seller_vet_reconciliation_required' });
  decisions.set(JOB, good);
  assert.equal((await provider().resolveBuyer(input, { writable })).disposition, 'present');
  assert.equal(f.seen.length, 1);
  assert.equal(f.controls.presentationSigns, 1);
});

test('a damaged proof or an old presentation cannot replace either retained presentation', async t => {
  const { f, provider, input } = await setup(t);
  const answer = await provider().resolveBuyer(input, { writable });
  const [key, good] = (await f.base.entries()).find(([key]) => key.startsWith('party-vet/'));
  const damaged = structuredClone(good);
  damaged.binding.buyerIdentityBundle.presentation = good.presentation.bundle.presentation;
  await f.base.update(key, () => damaged);
  await assert.rejects(provider().recoverBuyer({ ...input, buyerIdentityBundle: damaged.binding.buyerIdentityBundle }),
    { code: 'seller_vet_reconciliation_required' });
  const old = structuredClone(good);
  old.presentation.challenge.nonce = sha256Hex('another challenge');
  await f.base.update(key, () => old);
  await assert.rejects(provider().recoverBuyer(input), { code: 'context_challenge_mismatch' });
  await f.base.update(key, () => good);
  assert.deepEqual(await provider().recoverBuyer(input), answer);
  assert.equal(f.seen.length, 1);
});

test('an ordinary buyer and seller still use the empty requirement beside a directed job', async t => {
  const { f, provider, input } = await setup(t);
  assert.equal((await provider().resolveBuyer(input, { writable })).disposition, 'present');
  const ordinary = f.input(next);
  const answer = await createDevnetDemoAgreementContextProvider(f.config).resolveBuyer(ordinary, { writable });
  assert.equal(answer.disposition, 'present');
  assert.deepEqual(f.seen.at(-1).requirement, { requirementVersion: '1', required: [], preferredPresentation: 'any' });
  assert.deepEqual(await createDevnetDemoAgreementContextProvider(f.config).recoverBuyer(ordinary), answer);
});
