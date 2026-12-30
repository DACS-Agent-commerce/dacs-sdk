import test from 'node:test';
import assert from 'node:assert/strict';
import { BASE_REQUIREMENT, compositeVerificationAddress, contentHash, expectedEvaluations,
  otherSide, possibleRequirements, signedRecord, CONTROL_PROVED } from '@kynesyslabs/dacs';
import { createDevnetDemoAgreementContextProvider } from '../src/devnet-demo/agreement-context.mjs';
import { prepareSellerAnswer, checkAnswer } from '../src/dacs/seller-presentation.mjs';
import { verifyComponent } from '../src/dacs/listing.mjs';
import { JOB, NOW, buyer, seller } from './helpers/protocol-fixture.mjs';
import { productionFixture, recordFor } from './helpers/vet-production-fixture.mjs';
import { peer } from './helpers/seller-peer-history.mjs';
import { indexedPeer } from './helpers/seller-peer-index.mjs';
import { createProvenChain } from '../../../test/kit-client/proven-chain.mjs';
import { inCodeSessionRegistry } from './helpers/session-registry-fixture.mjs';

const receipt = record => ({ transactionRef: { value: contentHash(record) }, writer: record.signature.signer, contentHash: contentHash(record), state: 'finalized',
  nativeAddress: 'stor-' + contentHash(record).slice(0, 40), blockRef: { height: '3', id: 'a'.repeat(64), timestamp: NOW },
  observationDisposition: 'established', logicalAddress: compositeVerificationAddress(record.jobId, record.evaluatedParty) });
const held = { code: 'seller_vet_reconciliation_required' };

async function setup() {
  const w = productionFixture(), own = new Map(), questions = [];
  async function order(jobId) {
    const input = w.input(jobId);
    const { snapshotHash: registryHash } = await inCodeSessionRegistry(jobId);
    const record = await recordFor({ jobId, identityBundle: input.buyerIdentityBundle, requirement: w.listing.buyerRequirement }, seller);
    const { signature, ...body } = record;
    own.set(jobId, { evaluator: seller.claim, operationId: contentHash(record), body, signature, receipt: receipt(record),
      registryHash, presence: { sessionRecipeRegistrySnapshotHash: registryHash } });
    return input;
  }
  const saved = (_, jobId) => own.get(jobId);
  function open() {
    const provider = createDevnetDemoAgreementContextProvider({ ...w.config, counterparty: null,
      anchor: { ...w.anchor, publish: assert.fail, verifyReceipt: ({ verifier }) => verifier === seller.claim ? 'valid' : 'indeterminate' } });
    provider.bindCounterparty({
      counterparty: w.counterparty, directedVet: { saved, finish: saved }, endCheck: assert.fail, signedRecord,
      expectedEvaluations, BASE_REQUIREMENT, possibleRequirements, prepareSellerAnswer,
      checkAnswer(bundle, challenge) {
        const answer = checkAnswer(bundle, challenge);
        if (w.noControl) answer.claims = answer.claims.filter(c => c.standing !== CONTROL_PROVED);
        return answer;
      },
      deps: { nowMs: () => NOW, resolve: () => null, resolveRecipe: () => null, isRecipeSignerAuthorized: () => false,
        isVerifyResultSignerAuthorized: () => false, resolvePublicKey: signature => signature.signer, verify: verifyComponent,
        verifyAuthorityAttestation: () => 'unresolved' },
      receiptOf(record) {
        if (w.readPeer) return w.readPeer(record);
        if (w.unreadable) return null;
        const proof = receipt(record);
        if (w.changeAfter && --w.changeAfter === 0) proof.transactionRef.value = '0'.repeat(64);
        return { from: 'chain', receipt: proof };
      },
      async otherSide(rows, records, question, deps, read) {
        const side = await otherSide(rows, records, question, deps, read);
        questions.push({ question, deps, side });
        return side;
      },
    });
    return provider;
  }
  return Object.assign(w, { open, order, own, questions });
}

test('fresh and recovered buyer copies use only the saved job pin and the checked seller answer', async () => {
  const w = await setup();
  const first = await w.order(JOB);
  const a = w.own.get(JOB);
  const provider = w.open();
  assert.equal((await provider.resolveBuyer(first, { writable: () => true })).disposition, 'present');
  const { question, deps, side } = w.questions[0];
  assert.equal(side.copies[0].verification.status, 'valid');
  assert.equal(question.sessionRecipeRegistrySnapshotHash, a.registryHash);
  assert.equal(deps.isSessionRecipeRegistrySnapshotAuthenticated(a.registryHash), true);
  assert.equal(deps.isSessionRecipeRegistrySnapshotAuthenticated('0'.repeat(64)), false);
  const { bundle } = question.presented;
  assert.equal(deps.verifyIdentityPresentation({ bundle: first.buyerIdentityBundle }), false);
  assert.equal(deps.isPresentedClaimControlled({ bundle, claim: { ref: buyer.claim } }), false);
  assert.equal(deps.isPresentedClaimControlled({ bundle, claim: { ref: seller.claim } }), true);
  assert.equal((await provider.recoverBuyer(first)).disposition, 'present');
  const restarted = w.open();
  const second = await w.order(JOB.slice(0, -1) + 'B');
  const b = w.own.get(second.scope.jobId);
  for (const bad of [{ ...a, registryHash: undefined }, { ...a, registryHash: '0'.repeat(64) }, b]) {
    w.own.set(JOB, bad);
    await assert.rejects(restarted.recoverBuyer(first), held);
  }
  w.own.set(JOB, a);
  w.noControl = true;
  await assert.rejects(restarted.recoverBuyer(first), held);
  w.noControl = false;
  assert.equal((await restarted.recoverBuyer(first)).disposition, 'present');
  assert.equal((await restarted.resolveBuyer(second, { writable: () => true })).disposition, 'present');
  assert.equal(w.questions.at(-1).question.sessionRecipeRegistrySnapshotHash, b.registryHash);
  assert.equal(w.questions.at(-1).deps.verifyIdentityPresentation({ bundle }), false);
  assert.equal(w.seen.length, 2);
  assert.equal(w.controls.presentationSigns, 2);
});

test('the seller wallet only knows its own CREATE and the peer receipt must still match on fresh readback', async () => {
  const w = await setup();
  const input = await w.order(JOB);
  const provider = w.open();
  assert.equal((await provider.resolveBuyer(input, { writable: () => true })).disposition, 'present');
  w.changeAfter = 2;
  await assert.rejects(provider.recoverBuyer(input), held);
  w.unreadable = true;
  await assert.rejects(w.open().recoverBuyer(input), held);
  w.unreadable = false;
  assert.equal((await w.open().recoverBuyer(input)).disposition, 'present');
  assert.equal(w.seen.length, 1);
  assert.equal(w.controls.presentationSigns, 1);
});

test('the agreement provider retries an unavailable buyer CREATE after restart and reads a new order independently', async t => {
  const w = await setup();
  const node = await peer(t, createProvenChain({ startHeight: 120330 }), { evaluator: buyer, subject: seller });
  const evaluate = w.counterparty.evaluate;
  w.counterparty.evaluate = async request => {
    const record = await evaluate(request);
    if (node.close) await node.close();
    await node.create(request.jobId, record);
    node.open();
    return record;
  };
  w.readPeer = record => node.receipt(record);
  const a = await w.order(JOB);
  const writable = () => true;
  node.offline = true;
  await assert.rejects(w.open().resolveBuyer(a, { writable }), held);
  assert.equal(w.seen.length, 1);
  await node.close();
  node.open();
  node.offline = false;
  const restarted = w.open();
  const first = await restarted.resolveBuyer(a, { writable });
  assert.equal(first.disposition, 'present');
  assert.deepEqual(await w.open().recoverBuyer(a), first);
  const b = await w.order(JOB.slice(0, -1) + 'B');
  assert.equal((await restarted.resolveBuyer(b, { writable })).disposition, 'present');
  assert.equal(w.seen.length, 2);
  assert.equal(w.controls.presentationSigns, 2);
  assert.deepEqual(new Set(node.checked.map(c => c.record.jobId)), new Set([a.scope.jobId, b.scope.jobId]));
});

for (const field of ['nativeAddress', 'blockRef.id']) {
  test(`a different ${field} on fresh peer readback holds the saved order`, async () => {
    const w = await setup();
    const input = await w.order(JOB);
    const first = await w.open().resolveBuyer(input, { writable: () => true });
    assert.equal(first.disposition, 'present');
    let reads = 0;
    w.readPeer = record => {
      const proof = receipt(record);
      if (++reads === 2) {
        if (field === 'nativeAddress') proof.nativeAddress = 'stor-' + '0'.repeat(40);
        else proof.blockRef.id = '0'.repeat(64);
      }
      return { from: 'chain', receipt: proof };
    };
    await assert.rejects(w.open().recoverBuyer(input), held);
    assert.equal(reads, 2);
    assert.deepEqual(await w.open().recoverBuyer(input), first);
    assert.equal(w.seen.length, 1);
    assert.equal(w.controls.presentationSigns, 1);
  });
}

test('stop after saving the buyer record and reopen the active reader before retrying fresh proof', async t => {
  const w = await setup();
  const node = await indexedPeer(t, { evaluator: buyer, subject: seller });
  const evaluate = w.counterparty.evaluate;
  w.counterparty.evaluate = async request => {
    const record = await evaluate(request);
    await node.create(request.jobId, record);
    return record;
  };
  node.open();
  let reads = 0, saved;
  w.readPeer = async record => {
    if (++reads === 2) {
      saved = (await w.store.entries()).find(([, row]) => row.counterpartyRecord)?.[1].counterpartyRecord;
      await node.close();
    }
    return node.receipt(record);
  };
  const input = await w.order(JOB), options = { writable: () => true };
  await assert.rejects(w.open().resolveBuyer(input, options), held);
  assert.deepEqual(saved, node.fixture.state.native.data);
  assert.equal(node.checked.length, 1);
  node.open();
  const restarted = w.open();
  node.offline = true;
  await assert.rejects(restarted.resolveBuyer(input, options), held);
  node.offline = false;
  const first = await restarted.resolveBuyer(input, options);
  assert.equal(first.disposition, 'present');
  assert.deepEqual(await w.open().recoverBuyer(input), first);
  assert.equal(w.seen.length, 1);
  assert.equal(w.controls.presentationSigns, 1);
  const next = await w.order(JOB.slice(0, -1) + 'B');
  node.calls.length = 0;
  assert.equal((await restarted.resolveBuyer(next, options)).disposition, 'present');
  assert.equal(node.requests('searchStoragePrograms').length, 4);
  assert.equal(node.requests('getTransactionHistory').length, 0);
  assert.equal(w.seen.length, 2);
  assert.equal(w.controls.presentationSigns, 2);
});
