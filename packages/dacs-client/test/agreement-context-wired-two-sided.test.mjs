// The installed Agreement context resolver over the delegated seller command channel.
import test from 'node:test';
import assert from 'node:assert/strict';

import '../../../test/wire/privateProfile.mjs';
import { register } from 'node:module';
register('./helpers/approval-release.mjs', import.meta.url, { data: {} });
const { PROVEN_NETWORK_RELEASE: { policy } } = await import('../../../test/kit-client/proven-chain.mjs');
const { AUTHORITY } = await import('./helpers/kit-bootstrap-world.mjs');

const { setPurchaseAdmission } = await import('./helpers/wire-client-fixture.mjs');

const core = await import('@kynesyslabs/dacs');
const wire = await import('@kynesyslabs/dacs/wire');
const { ed25519Verify, publicKeyFromRaw } = await import('../../../dist/crypto/ed25519.js');
const { admitParticipant } = await import('@kynesyslabs/dacs/ingress/v1');
const { createTwoSidedVet, keepPolicyRecord } = await import('../src/dacs/two-sided-vet.mjs');
const { composePurchaseChecks } = await import('../src/host/purchase-checks.mjs');
const { directedVetRows, directedVetMark } = await import('../src/dacs/buyer-directed-vet.mjs');
const { attachIdentityPresentation } = await import('../src/dacs/listing.mjs');
const { fixtureIdentityBundle } = await import('./fixtures/listings.mjs');
const { simulatedBuyerRecipes } = await import('./helpers/simulated-buyer-recipes.mjs');
const { createSessionAdmissionFixture } = await import('../../dacs-seller/test/helpers/session-admission-fixture.mjs');
const { verifyComponent } = await import('../../dacs-seller/src/dacs/listing.mjs');
const { compositionWorld } = await import('./helpers/public-composition-world.mjs');
const { passiveNativeWorld } = await import('./helpers/passive-native-world.mjs');

const heldFor = (reason) => (error) => { assert.equal(error.code, 'agreement_context_held', error.message); assert.ok(error.message.includes(reason), error.message); return true; };

// Reopen the plan after both parties have checked the presentations for this job.
async function checksFor(parts, pair) {
  const { seller, wallet, now, accountId } = parts;
  const { twoSidedPorts, purchaseChecks } = composePurchaseChecks({ ...parts, networkName: 'testnet', finalResultFrom: 'not-active',
    claimsKey: () => 'TEST-claims', credentialAges: () => undefined });
  twoSidedPorts.ownList.add(seller.claim, now());
  const inCode = await core.authenticateInCodeRecipeSnapshot({ ...await simulatedBuyerRecipes(),
    verify: (bytes, signature, key) => ed25519Verify(bytes, signature, publicKeyFromRaw(key)) });
  const store = core.createInMemoryFencedSessionStore();
  const registry = async ({ jobId }) => {
    const { record } = await store.load(jobId);
    return { store, leaseToken: record.lease, inCode };
  };
  Object.assign(pair, { seller, wallet, now, registry, store });
  const twoSidedVet = createTwoSidedVet({ ...twoSidedPorts, accountId, registry, clock: () => ({ now: now(), uncertainty: 0 }),
    write: assert.fail, replies: assert.fail, signatures: { resolvePublicKey: ({ signer }) => signer, verify: verifyComponent },
    records: { fetch: async () => ({ copies: [{ from: 'chain', record: pair.peer }],
      receiptOf: record => ({ from: 'chain', receipt: pair.receipts.get(core.contentHash(record)) }) }) } });
  keepPolicyRecord(twoSidedVet, policy);
  return { twoSidedVet, purchaseChecks };
}

async function savePair(w, args, pair) {
  const { db, ops, accountId } = w, { seller, wallet, now, store, registry } = pair;
  const op = ops.get(accountId, args.operationId), p = op.state.protocol, { jobId, requirement } = op.terms.protocol;
  assert.equal(op.terms.protocol.partyCheck, 'two-sided');
  await store.create({ jobId, now: now() });
  const lease = await store.acquireLease({ jobId, owner: 'buyer', ttlMs: 60000, now: now() });
  assert.equal(lease.ok, true);
  const { snapshotHash } = await core.pinSessionRecipeRegistrySnapshot({ ...await registry({ jobId }), jobId,
    sessionStartHash: core.sha256Hex(jobId), now: now() });
  const until = Date.parse(op.expiresAt), buyerBundle = attachIdentityPresentation(p.identity, args.signature);
  const presented = fixtureIdentityBundle(seller, now()), nonce = presented.sessionNonce;
  const { evaluations } = core.expectedEvaluations({ job: jobId, parties: { buyer: wallet.claim, seller: seller.claim } },
    { buyerAboutSeller: requirement, sellerAboutBuyer: p.listing.buyerRequirement });
  const challenge = core.canonicalize({ for: evaluations.buyerAboutSeller, nonce, until }), answer = JSON.stringify(presented);
  const version = admitParticipant(p.versionAdmission, { jobId, party: seller.claim, role: 'seller' }, now());
  assert.equal(version.ok, true);
  const protocol = { ...p, buyerBundle, challenge: { sessionNonce: buyerBundle.sessionNonce, expiresAt: until },
    versionAdmission: version.value, recipeSnapshotHash: snapshotHash };
  ops.transition(op.id, op.status, op.status, { state: { ...op.state, protocol } });
  db.prepare(`INSERT INTO identity_challenges (nonce, operation_id, position, request, digest, challenge, state, answer, answer_hash, issued_at)
    VALUES (?, ?, 1, 'one', ?, ?, 'accepted', ?, ?, ?)`).run(nonce, op.id, core.sha256Hex(challenge), challenge, answer, core.sha256Hex(answer), new Date(now()).toISOString());
  const read = { jobId, bundleHash: core.identityBundleHash(presented), judgedAt: now(), credentials: [] };
  db.prepare('INSERT INTO credential_reads VALUES (?, ?, ?, ?, ?)').run(jobId, read.bundleHash, core.requirementHash(requirement), now(), JSON.stringify(read));
  const signer = party => ({ ...party, sign: party.signBytes });
  const records = createSessionAdmissionFixture({ buyer: signer(wallet), seller: signer(seller), now });
  const own = await records.vetRecord(jobId, seller.claim, presented, { requirement });
  const peer = await records.vetRecord(jobId, wallet.claim, buyerBundle, { requirement: p.listing.buyerRequirement });
  const retained = records.retain(), byHash = new Map(retained.records);
  pair.receipts = new Map(retained.receipts);
  pair.peer = byHash.get(peer.contentHash);
  const { signature, ...body } = byHash.get(own.contentHash);
  const operationId = 'vet-signature-' + core.sha256Hex('dacs-composite:v1:' + core.contentHash(body));
  directedVetMark(db).keep(jobId, operationId);
  directedVetRows(db, w.store).update(core.vetKey(wallet.claim, jobId), () => ({ evaluator: wallet.claim, evaluation: own.contentHash,
    registryHash: snapshotHash, presence: { sessionRecipeRegistrySnapshotHash: snapshotHash }, freshness: [], dealSpecific: [],
    body, signature, operationId, writing: true, receipt: pair.receipts.get(own.contentHash) }));
}

async function directPlan(t, pair) {
  setPurchaseAdmission('testnet-tp1');
  t.after(() => setPurchaseAdmission('held'));
  const bundles = [];
  const operatorContext = { authority: AUTHORITY, resolve({ buyerIdentityBundle }) {
    bundles.push(buyerIdentityBundle);
    return { disposition: 'absent', reason: 'TEST no context' };
  } };
  const { chainIdentity, pinVersion } = wire.TP1_APPROVED_IDENTITY_RECORD;
  const native = passiveNativeWorld({ pinVersion, pins: { chainIdentity } });
  const w = await compositionWorld(t, { operatorContext, shippedAdapters: true, native,
    ...(pair && { buyerRequirement: core.BASE_REQUIREMENT, twoSidedFor: parts => checksFor(parts, pair) }) });
  w.chain.pinnedIdentity = chainIdentity;
  w.chain.networkIdentity = async () => ({ identity: chainIdentity, mode: 'public-chain-read' });
  const args = await w.preparedWithIdentity();
  if (pair) await savePair(w, args, pair);
  await assert.rejects(w.service.agreementPlan(args), heldFor('TEST no context'));
  return { service: w.rebuild().service, args, bundles };
}

test('an ordinary direct Agreement plan still needs a presentation signature after restart', async t => {
  const { service, args, bundles } = await directPlan(t);
  await assert.rejects(service.agreementPlan({ ...args, signature: undefined }), { code: 'bad_signature' });
  assert.equal(bundles.length, 1);
});

test('a direct Agreement plan reuses its saved presentation after restart', async t => {
  const { service, args, bundles } = await directPlan(t, {});
  await assert.rejects(service.agreementPlan({ ...args, signature: null }), { code: 'bad_signature' });
  await assert.rejects(service.agreementPlan({ ...args, signature: undefined }), heldFor('TEST no context'));
  assert.ok(bundles[0]);
  assert.deepEqual(bundles, [bundles[0], bundles[0]]);
});
