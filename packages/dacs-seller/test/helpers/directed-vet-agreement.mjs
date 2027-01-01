import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { BASE_REQUIREMENT, compositeVerificationAddress, contentHash, evaluationDigest, expectedEvaluations,
  sha256Hex, canonicalize, logicalToStorageProgramName } from '@kynesyslabs/dacs';
import { createDevnetDemoAgreementContextProvider } from '../../src/devnet-demo/agreement-context.mjs';
import { verifyFixtureReceipt } from '../../src/dacs/fixture-anchors.mjs';
import { world } from './seller-checks-world.mjs';
import { buyer, seller, fixtureRecord, NOW } from './protocol-fixture.mjs';
import { productionFixture, recordFor } from './vet-production-fixture.mjs';
import { inCodeSessionRegistry } from './session-registry-fixture.mjs';

const writable = () => true;
export const next = '01ARZ3NDEKTSV4RRFFQ69G5FAW';
import { ARTIFACT_SEPARATORS, signComponentArtifact, possibleRequirements } from '@kynesyslabs/dacs';
import { createDemDeliveryContext } from '../../src/dacs/dem-delivery-context-consumer.mjs';
import { bindSellerProvider } from '../../src/dacs/two-sided-host.mjs';
import { listingPin } from '../../src/dacs/purchase-protocol.mjs';
import { commitmentFixture } from './commitment-fixture.mjs';
import { proposalForInput } from './proposal-admission-fixture.mjs';
import { FIXTURE_PROFILE } from './wire-authority-fixture.mjs';

const hash = value => sha256Hex(canonicalize(value));
export function receiptFor(record, observedAt) {
  const logicalAddress = compositeVerificationAddress(record.jobId, record.evaluatedParty);
  const writer = record.signature.signer;
  const proof = {
    proofVersion: '1', chainIdentity: hash('chain'), operation: 'create',
    writer: writer === seller.claim ? seller.address : buyer.address,
    signedTransactionHash: hash(['signed', record]), finalityProofHash: hash('finality'),
    nativeRead: { observedAt, programName: logicalToStorageProgramName(logicalAddress), valueHash: hash(record) },
  };
  return {
    receiptVersion: '1', substrate: 'demos', finalityProfile: 'demos-bft-confirmed-native-read',
    writer, state: 'finalized', observationDisposition: 'established', observedAt, logicalAddress,
    nativeAddress: 'stor-' + hash(logicalAddress).slice(0, 40), nonce: '3', contentHash: contentHash(record),
    transactionRef: { kind: 'demos-storage-program', value: hash(['transaction', record]) },
    blockRef: { id: hash('block'), height: '3', timestamp: NOW - 1 },
    evidence: { kind: 'demos-bft-write-proof-v1', value: Buffer.from(canonicalize(proof)).toString('base64url') },
  };
}

export async function setup(t) {
  const f = await commitmentFixture(t, { vetMode: 'counterparty', recoveryProfile: FIXTURE_PROFILE });
  const draft = { ...f.listing };
  delete draft.signature;
  const listing = await signComponentArtifact({ ...draft, buyerRequirement: structuredClone(BASE_REQUIREMENT) },
    ARTIFACT_SEPARATORS.Listing, { algorithm: 'ed25519', signer: seller.claim, sign: seller.signBytes });
  f.config.listing = listing;
  const parties = { buyer: buyer.claim, seller: seller.claim }, decisions = new Map(), p = productionFixture();
  const directory = mkdtempSync(join(tmpdir(), 'seller-pair-'));
  const host = world(directory, {}, parties);
  t.after(async () => { await host.close(); rmSync(directory, { recursive: true, force: true }); });
  const saved = (who, job) => who === seller.claim ? structuredClone(decisions.get(job)) : null;
  const receipt = (record, writer) => fixtureRecord(compositeVerificationAddress(record.jobId, record.evaluatedParty), record, writer).receipt;
  const pins = new Map();
  let missing = false;
  function reopen({ deferred = false } = {}) {
    const provider = createDevnetDemoAgreementContextProvider({ ...p.config, listing, counterparty: null,
      anchor: { ...p.anchor, verifyReceipt: ({ receipt, logicalAddress, artifact, verifier }) =>
        verifyFixtureReceipt({ receipt, logicalAddress, hash: contentHash(artifact), expectedWriter: verifier }) } });
    const bind = () => provider.bindCounterparty({ ...host.state.provider, counterparty: p.counterparty, endCheck: assert.fail,
      directedVet: { saved, finish: saved }, readRegistry: jobId => pins.get(jobId),
      receiptOf: record => missing ? null : { from: 'chain', receipt: receiptFor(record, NOW) } });
    const context = createDemDeliveryContext({ ...provider, authority: 'TEST-admission' });
    bindSellerProvider(context, { provider });
    f.config.demDeliveryContext = context;
    if (deferred) return { provider, bind };
    bind();
    return provider;
  }
  async function proposal(agent, provider, jobId) {
    const { buyerIdentityBundle } = await f.input(agent, jobId);
    const input = { scope: { ...p.input(jobId).scope, listingPin: listingPin(listing) }, buyerIdentityBundle };
    const { evaluations } = expectedEvaluations({ job: jobId, parties },
      { sellerAboutBuyer: listing.buyerRequirement, buyerAboutSeller: BASE_REQUIREMENT });
    const record = await recordFor({ jobId, identityBundle: buyerIdentityBundle, requirement: listing.buyerRequirement }, seller);
    const { signature, ...body } = record;
    pins.set(jobId, await inCodeSessionRegistry(jobId));
    const { snapshotHash: registryHash } = pins.get(jobId);
    decisions.set(jobId, { evaluator: seller.claim, evaluation: evaluationDigest(evaluations.sellerAboutBuyer),
      body, signature, operationId: contentHash(body), receipt: receipt(record, seller), registryHash,
      presence: { sessionRecipeRegistrySnapshotHash: registryHash }, freshness: [], dealSpecific: [] });
    assert.equal((await provider.resolveBuyer(input, { writable })).disposition, 'present');
    const { value } = await provider.resolveSeller({ jobId, listingPin: input.scope.listingPin, buyerIdentityBundle, generatedAt: NOW });
    assert.deepEqual(value.vetRequirements[1].requirement, BASE_REQUIREMENT);
    f.contexts.set(jobId, value);
    return proposalForInput(value.input);
  }
  // The host's admission reader does not have the test-only pair adapter.
  delete f.config.sessionAdmission.readVetPair;
  const starts = [];
  f.config.twoSided = () => ({ beforeSigning() {}, commitmentStart(job) { starts.push(job); return { height: 100, hash: 'a'.repeat(64) }; } });
  assert.equal(possibleRequirements(BASE_REQUIREMENT).size, 1);
  return { f, p, starts, pins, reopen, proposal, hidePeer(value) { missing = value; } };
}
