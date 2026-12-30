import test from 'node:test';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compileFunction } from 'node:vm';
import ts from 'typescript';
import { twoSidedProfile } from '../src/dacs/session-admission.mjs';
import assert from 'node:assert/strict';
import { BASE_REQUIREMENT, canonicalize, contentHash, evaluationDigest, expectedEvaluations,
  logicalToStorageProgramName, sha256Hex, vetKey } from '@kynesyslabs/dacs';
import { fixtureIdentityBundle } from './fixtures/listings.mjs';
import { proposalAdmissionFixture } from './helpers/proposal-admission-fixture.mjs';
import { buyer, seller, JOB, NOW } from './helpers/protocol-fixture.mjs';
import { SELLER_STATE_SIGNING_DOMAIN } from '../src/dacs/seller-durable-state.mjs';
import { sellerStoreInternals } from '../src/dacs/seller-transport-auth.mjs';
import { PUBLIC_PROFILE } from './helpers/wire-authority-fixture.mjs';
import { world } from './helpers/seller-checks-world.mjs';

const parties = { buyer: buyer.claim, seller: seller.claim };
const next = JOB.slice(0, -1) + 'B';
const registryHash = sha256Hex('fixture registry');
const held = { code: 'PROFILE-JOB-HELD' };

// Inspect the dependencies constructed for the core, without running a payment or delivery.
function deliveryOptions(store, contexts, host, admission) {
  const agent = ts.createSourceFile('agent.mjs',
    readFileSync(new URL('../src/dacs/seller-agent.mjs', import.meta.url), 'utf8'), ts.ScriptTarget.Latest);
  const factory = agent.statements.find(node => node.name?.text === 'createSellerAgent');
  const delivery = factory.body.statements.find(node => node.name?.text === 'runSdkDeliveryReady');
  const deps = delivery.body.statements.flatMap(node => node.declarationList?.declarations ?? [])
    .find(node => node.name?.text === 'deps').initializer;
  const helpers = ['sellerRequirement', 'acceptsPresenceOnlyForSession']
    .map(name => factory.body.statements.find(node => node.name?.text === name).getText(agent));
  const scope = {
    twoSidedOrder: id => twoSidedProfile(store.challenges.purchaseProfile(id)),
    savedPorts: () => host, admission, canonicalize, BASE_REQUIREMENT,
    claim: seller.claim, vetMode: 'counterparty', receiptStore: {}, verifySellerComponent: assert.fail,
  };
  const build = compileFunction(helpers.join('\n') + '\nreturn (' + deps.getText(agent) + ')',
    ['session', ...Object.keys(scope)]);
  return jobId => build({ jobId, demDeliveryContext: contexts.get(jobId) }, ...Object.values(scope));
}

// The local node fixture authenticates the two writes independently.
function proof(receipt, writer) {
  const { logicalAddress, observedAt, contentHash: valueHash } = receipt;
  const value = { proofVersion: '1', chainIdentity: 'a'.repeat(64), writer: writer.address, operation: 'create',
    signedTransactionHash: 'b'.repeat(64), finalityProofHash: 'c'.repeat(64),
    nativeRead: { observedAt, programName: logicalToStorageProgramName(logicalAddress), valueHash } };
  return { ...receipt, nonce: '2', finalityProfile: 'demos-bft-confirmed-native-read',
    transactionRef: { ...receipt.transactionRef, kind: 'demos-storage-program' },
    evidence: { kind: 'demos-bft-write-proof-v1', value: Buffer.from(canonicalize(value)).toString('base64url') } };
}

test('the seller reads its own opening, list and DID pair through the host before signing', async t => {
  const f = await proposalAdmissionFixture(t, { assembled: true, realStoreLayout: true, vetMode: 'counterparty' });
  const original = f.config.sessionAdmission;
  const { readSavedRequest, local, ownList } = original;
  const sessionAdmission = Object.fromEntries(['admit', 'readRevocationSurfaces', 'readRevocationMarker',
    'resolveVetRecord', 'readVetAnchorReceipt', 'verifyVetAnchorReceipt', 'profileGate'].map(k => [k, original[k]]));
  const saved = new Map(), writes = new Map();
  let own, fault, reads = 0;
  const vetStore = {
    read(key) {
      if (fault === 'unreadable') throw new Error('test read');
      return structuredClone(saved.get(key) ?? null);
    },
    update(key, change) {
      const row = change(this.read(key));
      if (row !== undefined) saved.set(key, row);
      return this.read(key);
    },
    entries() { assert.fail('must read by job'); },
  };
  const read = address => structuredClone(writes.get(address));
  const directory = await mkdtemp(join(tmpdir(), 'TEST-seller-pair-'));
  const w = world(directory, {
    provider: { vetStore, policyDigest: local.policyDigest,
      reader: { read, verifyReceipt: () => fault === 'unproven' ? 'indeterminate' : 'valid' },
      anchor: { readRetained: ({ logicalAddress }) => read(logicalAddress), verifyReceipt: () => 'valid' } },
    parts: { stored: () => fault !== 'storage',
      createSellerDirectedVet: () => ({ saved(evaluator, job) {
        assert.equal(evaluator, seller.claim);
        assert.equal(job, JOB);
        return structuredClone(own);
      } }) },
  }, parties);
  t.after(async () => { await w.close(); await rm(directory, { recursive: true, force: true }); });
  w.state.now = NOW;
  const host = { ...w.wire.agent, local, ownList, beforeSigning() {},
    readSavedRequest(job) {
      reads++;
      assert.equal(job, JOB);
      if (fault === 'opening') throw new Error('opening unavailable');
      return readSavedRequest(job);
    } };
  const open = () => f.open({ twoSided: () => host, sessionAdmission });
  let agent = await open();
  const sellerBundle = fixtureIdentityBundle(seller, NOW);
  const request = await f.proposal(agent, JOB, { sellerBundle, sellerRecord: { requirement: BASE_REQUIREMENT } });
  const context = f.contexts.get(JOB);
  context.vetRequirements[1].requirement = structuredClone(BASE_REQUIREMENT);
  const { input: { generatedAt, ...input }, vetRequirements } = context;
  const { evaluations } = expectedEvaluations({ job: JOB, parties },
    { buyerAboutSeller: BASE_REQUIREMENT, sellerAboutBuyer: f.listing.buyerRequirement });
  const { records, receipts } = f.admission.retain();
  const [ours, theirs] = records.map(([, record]) => record);
  for (const [hash, receipt] of receipts) {
    const artifact = new Map(records).get(hash);
    writes.set(receipt.logicalAddress, { status: 'present', artifact,
      receipt: proof(receipt, artifact === ours ? seller : buyer) });
  }
  const { signature, ...body } = ours;
  own = { evaluator: seller.claim, body, signature, receipt: read(input.buyer.vetRecordRef.anchor.locator).receipt,
    evaluation: evaluationDigest(evaluations.sellerAboutBuyer), registryHash, presence: { sessionRecipeRegistrySnapshotHash: registryHash } };
  const challenge = { for: evaluations.buyerAboutSeller, nonce: sellerBundle.sessionNonce, until: NOW + 600000 };
  const key = 'party-vet/' + sha256Hex(canonicalize([seller.claim, JOB]));
  const row = { version: 'dacs-devnet-demo-party-vet-state/v2', revision: 1, writer: seller.claim, jobId: JOB,
    binding: { buyerIdentityBundle: request.buyerIdentityBundle }, presentation: { bundle: sellerBundle, challenge },
    lifecycle: { state: 'selected', selected: generatedAt, times: [generatedAt] }, seller: { input, vetRequirements },
    directedRecord: ours, counterpartyRecord: theirs };
  saved.set(key, row);
  const copies = vetKey(buyer.claim, JOB) + '/copies', id = sha256Hex(canonicalize(theirs));
  saved.set(copies, { proven: [{ id, content: contentHash(theirs) }], unproven: [], leftOut: false, notKept: [] });
  saved.set(copies + '/' + id, theirs);
  const before = f.signed.length;
  const attempt = () => agent.receiveProposal(request);
  const { db } = sellerStoreInternals(f.store);
  // The standalone agent fixture omits the HTTP hold table. Observe any attempted hold.
  db.exec('CREATE TABLE IF NOT EXISTS kit_profile_holds (job TEXT PRIMARY KEY, held_at INTEGER NOT NULL)');
  fault = 'opening';
  await assert.rejects(attempt, held, fault);
  assert.equal(f.signed.length, before, fault);
  const retryable = async () => {
    const answer = await attempt();
    assert.equal(answer.disposition, 'indeterminate', fault);
    assert.equal(answer.reason, 'VET_RECORD_UNVERIFIED: both Vet checks have not passed', fault);
    assert.equal(answer.cause.code, 'VET_RECORD_UNVERIFIED', fault);
    assert.equal(answer.cause.status, 503, fault);
    assert.equal(answer.contribution, undefined, fault);
    assert.equal(f.signed.length, before, fault);
    assert.deepEqual(db.prepare('SELECT job FROM kit_profile_holds').all(), [], fault);
  };
  for (fault of ['missing', 'foreign', 'damaged', 'old', 'unreadable', 'unproven', 'storage', 'copy']) {
    saved.set(key, structuredClone(row));
    if (fault === 'missing') saved.delete(key);
    if (fault === 'foreign') saved.get(key).jobId = next;
    if (fault === 'damaged') saved.get(key).counterpartyRecord.signature.value = 'A'.repeat(86);
    if (fault === 'old') saved.get(key).lifecycle.selected--;
    if (fault === 'copy') saved.delete(copies + '/' + id);
    await retryable();
  }
  agent.close();
  agent = await open();
  await retryable();
  fault = null;
  saved.set(copies + '/' + id, theirs);
  const response = await attempt();
  assert.equal(response.disposition, 'complete', response.reason);
  assert.ok(reads > 0);
  assert.equal(w.wire.agent.local.policyDigest, local.policyDigest);
  // Each response persists one authenticated session snapshot. No new Agreement may be signed.
  let signed = f.signed.length;
  for (const restart of [false, true]) {
    if (restart) { agent.close(); agent = await open(); }
    assert.deepEqual((await attempt()).contribution, response.contribution);
    assert.equal(f.signed.length, signed + 1);
    const bytes = f.signed[signed++];
    assert.ok(bytes.startsWith(SELLER_STATE_SIGNING_DOMAIN));
    const { kind, id, body } = JSON.parse(bytes.slice(SELLER_STATE_SIGNING_DOMAIN.length));
    assert.deepEqual([kind, id, body.session.sellerContribution], ['session', JOB, response.contribution]);
  }
  const ordinary = await f.proposal(agent, next);
  db.prepare('UPDATE kit_purchase_profiles SET profile = ? WHERE job = ?').run(canonicalize(PUBLIC_PROFILE), next);
  const count = reads;
  fault = 'unreadable';
  assert.equal((await agent.receiveProposal(ordinary)).disposition, 'complete');
  assert.equal(reads, count);
  const options = deliveryOptions(f.store, f.contexts, host, sessionAdmission);
  assert.equal(options(JOB).acceptsPresenceOnlyVetRequirements, true);
  assert.equal(Object.hasOwn(options(next), 'acceptsPresenceOnlyVetRequirements'), false);
  assert.equal(options(JOB).acceptsPresenceOnlyVetRequirements, true);
});
