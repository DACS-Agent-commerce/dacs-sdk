import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BASE_REQUIREMENT, canonicalize, contentHash, evaluationDigest, expectedEvaluations,
  finalizeFixedPriceAgreementContributions, logicalToStorageProgramName, sha256Hex, signedBytes, vetKey,
} from '@kynesyslabs/dacs';
import { fixtureIdentityBundle } from './fixtures/listings.mjs';
import { privateModule } from './helpers/private-module.mjs';
import { buyer, seller, JOB, NOW } from './helpers/protocol-fixture.mjs';
import { loadRecoveryStart } from './helpers/seller-recovery-profile.mjs';
import { FIXTURE_PROFILE, PUBLIC_PROFILE } from './helpers/wire-authority-fixture.mjs';

// The seller goes on with these orders after a restart, so its start check must know their revision.
await loadRecoveryStart();
const { READ_PEER_CREATE } = await import('../src/dacs/demos-sr2-adapter.mjs');
const { contributionVerifier } = await import('../src/dacs/purchase-protocol.mjs');
const { provenUnsignedAbsence } = await import('../src/dacs/native-dem-delivery-consumer.mjs');
const { sellerStoreInternals } = await import('../src/dacs/seller-transport-auth.mjs');
const { PROFILE_JOB_HELD_MESSAGE } = await import('../src/dacs/seller-saved-request.mjs');
const { SELLER_REQUIREMENT } = await import('../src/devnet-demo/agreement-context.mjs');
const { createAbandonedPurchaseState, ABANDONED_PURCHASE_MS } = await import('../src/dacs/abandoned-purchase.mjs');
const { agreementCreateProjection } = await import('./helpers/agreement-create-projection.mjs');
const { proposalAdmissionFixture } = await import('./helpers/proposal-admission-fixture.mjs');
const { world } = await import('./helpers/seller-checks-world.mjs');

const parties = { buyer: buyer.claim, seller: seller.claim };
const NEXT_JOB = JOB.slice(0, -1) + 'B';
const REGISTRY_HASH = sha256Hex('fixture registry stop-agent2');

function proof(receipt, writer) {
  const { logicalAddress, observedAt, contentHash: valueHash } = receipt;
  const value = {
    proofVersion: '1', chainIdentity: 'a'.repeat(64), writer: writer.address, operation: 'create',
    signedTransactionHash: 'b'.repeat(64), finalityProofHash: 'c'.repeat(64),
    nativeRead: { observedAt, programName: logicalToStorageProgramName(logicalAddress), valueHash },
  };
  return {
    ...receipt, nonce: '2', finalityProfile: 'demos-bft-confirmed-native-read',
    transactionRef: { ...receipt.transactionRef, kind: 'demos-storage-program' },
    evidence: { kind: 'demos-bft-write-proof-v1', value: Buffer.from(canonicalize(value)).toString('base64url') },
  };
}

async function directedSetup(t, { buyerRecord = {}, sellerRecord = {}, withCommit = false, buyerRequirement = null, amendSeller = null } = {}) {
  const f = await proposalAdmissionFixture(t, { assembled: true, realStoreLayout: true, vetMode: 'counterparty', buyerRequirement });
  const original = f.config.sessionAdmission;
  const { readSavedRequest, local, ownList } = original;
  const sessionAdmission = Object.fromEntries(
    ['admit', 'readRevocationSurfaces', 'readRevocationMarker', 'resolveVetRecord', 'readVetAnchorReceipt', 'verifyVetAnchorReceipt', 'profileGate']
      .map(k => [k, original[k]]),
  );
  const saved = new Map(), writes = new Map();
  let own, fault = null, readVetPairOverride = null;
  const vetStore = {
    read(key) {
      if (fault === 'unreadable') throw new Error('temporary read error');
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
  const directory = await mkdtemp(join(tmpdir(), 'TEST-stop-agent2-'));
  const w = world(directory, {
    profile: FIXTURE_PROFILE,
    provider: {
      vetStore, policyDigest: local.policyDigest,
      // Like the real node, name the CREATE of the record and serve the executed transaction.
      recordProof: { finalResultFrom: 'not-active', readTransaction: async hash => ({ row: { hash, status: 'confirmed', content: { to: 'stor-peer' }, signature: {} } }) },
      reader: { async read(address, options) {
        await options[READ_PEER_CREATE]('b'.repeat(64), 'stor-peer', options.signal);
        return read(address);
      }, verifyReceipt: () => fault === 'unproven' ? 'indeterminate' : 'valid' },
      anchor: { readRetained: ({ logicalAddress }) => read(logicalAddress), verifyReceipt: () => 'valid' },
    },
    parts: {
      stored: () => fault !== 'storage',
      createSellerDirectedVet: () => ({ saved(evaluator, job) {
        if (fault === 'own-read-error') throw new Error('temporary own read');
        return structuredClone(own);
      } }),
    },
  }, parties);
  t.after(async () => { await w.close(); await rm(directory, { recursive: true, force: true }); });
  w.state.now = NOW;
  const baseReadVetPair = w.wire.agent.readVetPair;
  const host = {
    ...w.wire.agent, local, ownList,
    beforeSigning() {},
    commitmentStart: () => ({ height: 7 }),
    readSavedRequest: job => readSavedRequest(job),
    readVetPair: (arg, limits) => readVetPairOverride ? readVetPairOverride(arg, limits, baseReadVetPair) : baseReadVetPair(arg, limits),
  };
  const { createSellerAgent } = await privateModule(new URL('../src/dacs/seller-agent.mjs', import.meta.url), [], source => {
    const start = source.indexOf('const deps = {', source.indexOf('async function runSdkDeliveryReady('));
    const end = source.indexOf('const durability = {', start);
    const build = source.slice(start, end);
    return source.replace('  return api;',
      '  return { ...api, __test: { checkPair, checkAdmission, pendingPairs, verifiedSessions, forDelivery(session) { const verifySellerComponent = null; ' +
      build + ' return deps; } } };');
  });
  const open = async (overrides = {}) => {
    const agent = await createSellerAgent({
      ...f.config, ...f.signing, closedBootstrapGate: () => null,
      twoSided: () => host, sessionAdmission,
      ...(withCommit ? { nativeArtifactAnchor: {
        writer: seller.claim, publish: async () => { throw new Error('unexpected publish'); },
        readRetained: async () => provenUnsignedAbsence('no CREATE intent'),
        verifyReceipt: () => 'valid',
      } } : {}),
      ...overrides,
    });
    t.after(() => agent.close());
    return agent;
  };
  const agent = await open();
  // The standalone agent fixture omits the HTTP hold table. Observe any attempted hold.
  sellerStoreInternals(f.store).db.exec('CREATE TABLE IF NOT EXISTS kit_profile_holds (job TEXT PRIMARY KEY, held_at INTEGER NOT NULL)');
  const sellerBundle = fixtureIdentityBundle(seller, NOW);
  if (amendSeller) {
    const { presentation, ...unsigned } = sellerBundle;
    amendSeller(unsigned);
    const signature = seller.signBytes(signedBytes('dacs-bundle-presentation:v1:', sha256Hex(canonicalize(unsigned)))).toString('base64url');
    Object.assign(sellerBundle, unsigned, { presentation: { ...presentation, signatures: [{ ref: seller.claim, signature }] } });
  }
  const request = await f.proposal(agent, JOB, {
    sellerBundle,
    buyerRecord,
    sellerRecord: { requirement: BASE_REQUIREMENT, ...sellerRecord },
  });
  const context = f.contexts.get(JOB);
  context.vetRequirements[1].requirement = structuredClone(BASE_REQUIREMENT);
  const { input: { generatedAt, ...input }, vetRequirements } = context;
  const { evaluations } = expectedEvaluations({ job: JOB, parties },
    { buyerAboutSeller: BASE_REQUIREMENT, sellerAboutBuyer: f.listing.buyerRequirement });
  const { records, receipts } = f.admission.retain();
  const [ours, theirs] = records.map(([, record]) => record);
  for (const [hash, receipt] of receipts) {
    const artifact = new Map(records).get(hash);
    writes.set(receipt.logicalAddress, {
      status: 'present', artifact,
      receipt: proof(receipt, artifact === ours ? seller : buyer),
    });
  }
  // The seller saves its check under the question of its challenge (savedEvaluationFor), which names the profile and chain too.
  const askedUnder = profile => evaluationDigest(expectedEvaluations(
    { job: JOB, profile: sha256Hex(canonicalize(profile)), chain: profile.chainIdentity, parties: { ...parties, orchestrator: seller.claim } },
    { buyerAboutSeller: SELLER_REQUIREMENT, sellerAboutBuyer: f.listing.buyerRequirement }).evaluations.sellerAboutBuyer);
  const { signature, ...body } = ours;
  own = {
    evaluator: seller.claim, body, signature,
    receipt: read(input.buyer.vetRecordRef.anchor.locator).receipt,
    evaluation: askedUnder(FIXTURE_PROFILE),
    registryHash: REGISTRY_HASH,
    presence: { sessionRecipeRegistrySnapshotHash: REGISTRY_HASH },
  };
  const challenge = { for: evaluations.buyerAboutSeller, nonce: sellerBundle.sessionNonce, until: NOW + 600000 };
  const key = 'party-vet/' + sha256Hex(canonicalize([seller.claim, JOB]));
  const row = {
    version: 'dacs-devnet-demo-party-vet-state/v2', revision: 1, writer: seller.claim, jobId: JOB,
    binding: { buyerIdentityBundle: request.buyerIdentityBundle },
    presentation: { bundle: sellerBundle, challenge },
    lifecycle: { state: 'selected', selected: generatedAt, times: [generatedAt] },
    seller: { input, vetRequirements },
    directedRecord: ours, counterpartyRecord: theirs,
  };
  saved.set(key, row);
  const copies = vetKey(buyer.claim, JOB) + '/copies', id = sha256Hex(canonicalize(theirs));
  saved.set(copies, { proven: [{ id, content: contentHash(theirs) }], unproven: [], leftOut: false, notKept: [] });
  saved.set(copies + '/' + id, theirs);

  return {
    f, w, agent, open, host, request, context, sellerBundle, original, saved, writes, copies, id, key, row,
    setFault(v) { fault = v; },
    pairQuestion: evaluationDigest(evaluations.sellerAboutBuyer), askedUnder,
    setOwnEvaluation(evaluation) { own.evaluation = evaluation; },
    setReadVetPairOverride(fn) { readVetPairOverride = fn; },
    readHolds() {
      const { db } = sellerStoreInternals(f.store);
      return db.prepare('SELECT job FROM kit_profile_holds').all();
    },
    async buildAgreement(resp) {
      return finalizeFixedPriceAgreementContributions(request.proposal.plan,
        [request.proposal.buyerContribution, resp.contribution], contributionVerifier);
    },
  };
}

test('directed invariants keep the seller refusal even when a reader can throw the same error', async t => {
  const s = await directedSetup(t);
  let agent = s.agent;
  const before = s.f.signed.length;
  const held = { code: 'PROFILE-JOB-HELD', status: 503, message: PROFILE_JOB_HELD_MESSAGE };
  const check = (bundle, context) => agent.__test.checkPair({ jobId: JOB, buyerBundle: bundle },
    context, context.input, context.input.generatedAt + s.f.listing.terms.deadlineSecAfterCommit * 1000);
  const buyerBundle = s.request.buyerIdentityBundle;
  let reads = 0;
  s.setReadVetPairOverride(() => { reads++; throw new Error('unexpected Vet read'); });
  const expired = structuredClone(s.context);
  expired.input.seller.identityBundle.claims[0].expiresAt = NOW;
  await assert.rejects(check(buyerBundle, expired), held);
  await assert.rejects(check({ ...buyerBundle, sessionNonce: 'another nonce' }, s.context), held);

  const invocation = s.context.vetRequirements[1];
  const original = invocation.requirement;
  invocation.requirement = SELLER_REQUIREMENT;
  const attempt = () => agent.receiveProposal(s.request);
  for (const restart of [false, true]) {
    if (restart) { agent.close(); agent = await s.open(); }
    await assert.rejects(attempt, held);
    await assert.rejects(attempt, held);
    assert.equal(reads, 0);
    assert.equal(s.f.signed.length, before);
    assert.deepEqual(s.readHolds(), []);
  }

  invocation.requirement = original;
  const refusal = await check(buyerBundle, expired).catch(error => error);
  s.setReadVetPairOverride(() => { throw refusal; });
  const retry = await attempt();
  assert.equal(retry.disposition, 'indeterminate');
  assert.equal(retry.cause.code, 'VET_RECORD_UNVERIFIED');
  assert.equal(retry.cause.cause, refusal);
  assert.equal(s.f.signed.length, before);
  assert.deepEqual(s.readHolds(), []);
  s.setReadVetPairOverride(null);
  assert.equal((await attempt()).disposition, 'complete');

  const next = await s.f.proposal(agent, NEXT_JOB);
  const { db } = sellerStoreInternals(s.f.store);
  db.prepare('UPDATE kit_purchase_profiles SET profile = ? WHERE job = ?').run(canonicalize(PUBLIC_PROFILE), NEXT_JOB);
  s.setFault('unreadable');
  assert.equal((await agent.receiveProposal(next)).disposition, 'complete');
});

test('the pair takes only the check that answers the question saved with this job', async t => {
  const s = await directedSetup(t), saved = s.askedUnder(FIXTURE_PROFILE), before = s.f.signed.length;
  const attempt = () => s.agent.receiveProposal(s.request);
  for (const other of [s.pairQuestion, s.askedUnder({ ...FIXTURE_PROFILE, revision: 'other' }),
    s.askedUnder({ ...FIXTURE_PROFILE, chainIdentity: 'e'.repeat(64) }), undefined]) {
    s.setOwnEvaluation(other);
    const refused = await attempt();
    assert.equal(refused.disposition, 'indeterminate');
    assert.equal(refused.cause.cause.code, 'PROFILE-JOB-HELD');
    assert.equal(s.f.signed.length, before);
  }
  s.setOwnEvaluation(saved);
  assert.equal((await attempt()).disposition, 'complete');
});

test('Finding 1: directed checkPair ends unpaid order on proven buyer failure and proven seller failure, never on temporary error or paid order', async t => {
  // (a) Buyer proven failed check: the listing asks for an LEI and the buyer's presentation holds none
  const fb = await directedSetup(t, { buyerRecord: { decision: 'fail' },
    buyerRequirement: { ...BASE_REQUIREMENT, required: [...BASE_REQUIREMENT.required, { scheme: 'lei', verificationRequired: false }] } });
  assert.equal(fb.row.directedRecord.overallDecision, 'fail');
  const beforeB = fb.f.signed.length;
  const respB = await fb.agent.receiveProposal(fb.request);
  assert.equal(respB.disposition, 'rejected');
  assert.match(respB.reason, /VET_RECORD_UNVERIFIED/);
  assert.equal(fb.f.signed.length, beforeB);
  assert.deepEqual(fb.readHolds(), []);
  await assert.rejects(
    fb.agent.__test.checkPair(
      { jobId: JOB, buyerBundle: fb.request.buyerIdentityBundle },
      fb.context, fb.context.input, fb.context.input.generatedAt + fb.f.listing.terms.deadlineSecAfterCommit * 1000,
    ),
    { code: 'VET_RECORD_REFUSED', status: 409 },
  );

  // Paid order must NEVER end from a proven failed check
  await assert.rejects(
    fb.agent.__test.checkPair(
      { jobId: JOB, buyerBundle: fb.request.buyerIdentityBundle, payment: { settlementId: 's1' } },
      fb.context, fb.context.input, fb.context.input.generatedAt + fb.f.listing.terms.deadlineSecAfterCommit * 1000,
    ),
    { code: 'VET_RECORD_UNVERIFIED', status: 503 },
  );

  // (b) Seller's half: no fact can fail there. The four cases below name the check that refuses each candidate.

  // (c) Temporary read error waits (retryable 503, no kit_profile_holds), then goes on once cleared
  const ft = await directedSetup(t);
  ft.setFault('unreadable');
  const retry = await ft.agent.receiveProposal(ft.request);
  assert.equal(retry.disposition, 'indeterminate');
  assert.deepEqual(ft.readHolds(), []);
  await assert.rejects(
    ft.agent.__test.checkPair(
      { jobId: JOB, buyerBundle: ft.request.buyerIdentityBundle },
      ft.context, ft.context.input, ft.context.input.generatedAt + ft.f.listing.terms.deadlineSecAfterCommit * 1000,
    ),
    { code: 'VET_RECORD_UNVERIFIED', status: 503 },
  );
  ft.setFault(null);
  const ok = await ft.agent.receiveProposal(ft.request);
  assert.equal(ok.disposition, 'complete', ok.reason);
  assert.deepEqual(ft.readHolds(), []);

  // Not-final receipt, missing copy, and foreign record never end the order (503, no kit_profile_holds)
  const baseOther = ft.host.otherSide;
  for (const kind of ['not-final', 'missing', 'foreign']) {
    const wrapped = kind === 'not-final'
      ? async (...args) => {
        const res = await baseOther(...args);
        res.copies[0].receipt = { ...res.copies[0].receipt, state: 'included' };
        return res;
      }
      : kind === 'missing'
        ? async () => ({ state: 'fetched', presented: null, copies: [] })
        : async (...args) => {
          const res = await baseOther(...args);
          res.copies[0].verification = {
            ...res.copies[0].verification,
            record: { ...res.copies[0].verification.record, jobId: NEXT_JOB },
          };
          return res;
        };
    ft.host.otherSide = wrapped;
    await assert.rejects(
      ft.agent.__test.checkPair(
        { jobId: JOB, buyerBundle: ft.request.buyerIdentityBundle },
        ft.context, ft.context.input, ft.context.input.generatedAt + ft.f.listing.terms.deadlineSecAfterCommit * 1000,
      ),
      { code: 'VET_RECORD_UNVERIFIED', status: 503 },
      kind,
    );
  }
  ft.host.otherSide = baseOther;
  assert.deepEqual(ft.readHolds(), []);
});

// The base requirement asks the seller only for its own account. Every fact that could make that check fail is refused by an
// earlier check, named here for each candidate. So the seller's half never reaches the end of an unpaid order (VET_RECORD_REFUSED).
const moreThanBase = { ...BASE_REQUIREMENT, required: [...BASE_REQUIREMENT.required, { scheme: 'lei', verificationRequired: false }] };
const checkedPair = s => s.agent.__test.checkPair({ jobId: JOB, buyerBundle: s.request.buyerIdentityBundle }, s.context, s.context.input,
  s.context.input.generatedAt + s.f.listing.terms.deadlineSecAfterCommit * 1000);
async function refusedEarlier(s, attempt) {
  assert.equal(s.row.counterpartyRecord.overallDecision, 'fail');
  const before = s.f.signed.length;
  await attempt(() => s.agent.receiveProposal(s.request));
  assert.equal(s.f.signed.length, before);
  assert.deepEqual(s.readHolds(), []);
}

test('Finding 1 (b): a seller record that says fail over facts that pass is refused by the recomputation of the record', async t => {
  const s = await directedSetup(t, { sellerRecord: { decision: 'fail' } }), { otherSide } = s.host, sides = [];
  s.host.otherSide = async (...args) => { const side = await otherSide(...args); sides.push(side); return side; };
  await refusedEarlier(s, async ask => {
    const answer = await ask();
    assert.equal(answer.disposition, 'indeterminate');
    assert.equal(answer.cause.code, 'VET_RECORD_UNVERIFIED');
  });
  await assert.rejects(checkedPair(s), { code: 'VET_RECORD_UNVERIFIED', status: 503 });
  assert.equal(sides.length, 2);
  for (const { copies: [{ verification }] } of sides) {
    assert.deepEqual([verification.status, verification.code, verification.detail], ['invalid', 'aggregation-mismatch', 'record=fail; recomputed=pass']);
  }
});

test('Finding 1 (b): a seller that does not present its account is refused when the agreement is derived', async t => {
  await assert.rejects(directedSetup(t, { sellerRecord: { decision: 'fail' }, amendSeller: bundle => { bundle.claims = [{ ref: 'lei:5493001KJTIIGC8Y1R12' }]; } }),
    { message: 'seller IdentityBundle is not a normative DACS-1 bundle' });
});

test("Finding 1 (b): a seller account claim that has ended is refused by the Listing's identity check, and by the pair's own first check", async t => {
  const s = await directedSetup(t, { sellerRecord: { decision: 'fail' }, amendSeller: bundle => { bundle.claims[0].expiresAt = NOW; } });
  await refusedEarlier(s, async ask => {
    const answer = await ask();
    assert.equal(answer.disposition, 'rejected');
    assert.equal(answer.reason, 'DEM_DELIVERY_CONTEXT_INPUT_MISMATCH: seller identity differs: the seller bundle is not a presentation of the Listing identity');
  });
  await assert.rejects(checkedPair(s), { code: 'PROFILE-JOB-HELD', status: 503 });
});

test("Finding 1 (b): a buyer that asks the seller for more than the base requirement is refused by the pair's own first check", async t => {
  const s = await directedSetup(t, { sellerRecord: { decision: 'fail', requirement: moreThanBase } });
  s.context.vetRequirements[1].requirement = moreThanBase;
  s.setReadVetPairOverride(() => assert.fail('the refusal comes before the records are read'));
  const held = { code: 'PROFILE-JOB-HELD', status: 503 };
  await refusedEarlier(s, ask => assert.rejects(ask(), held));
  await assert.rejects(checkedPair(s), held);
});

test('Finding 2: restart with unpaid pendingPairs order answers retained queries, cleanup, refuseHeldJob and revalidateCompletedAnswer', async t => {
  const s = await directedSetup(t);
  const resp = await s.agent.receiveProposal(s.request);
  assert.equal(resp.disposition, 'complete', resp.reason);
  s.agent.close();

  // Restart while readVetPair fails transiently
  s.setFault('unreadable');
  const restarted = await s.open();
  assert.equal(restarted.__test.pendingPairs.has(JOB), true);
  assert.equal(restarted.__test.verifiedSessions.has(JOB), false);
  assert.equal(restarted.retainsCommitmentWork(JOB), false);
  assert.equal(restarted.retainsPaymentWork(JOB), false);
  assert.equal(restarted.retainsPaymentClaim(JOB, { txHash: '0'.repeat(64), payerPayingKey: 'k' }), false);
  assert.deepEqual(restarted.paymentInfo(JOB), { settlementId: undefined, permitId: undefined, txHash: undefined });
  assert.ok(restarted.agreementState(s.request.transportIdentity).contribution);
  assert.ok(restarted.transportAgreementOf(JOB));
  assert.equal(restarted.continuationEvidenceOf(JOB), null);
  assert.ok(restarted.stageOf(JOB));
  assert.equal(restarted.deliveryStateOf(JOB), null);
  assert.ok(restarted.durableSessionOf(JOB));
  assert.ok(restarted.durableSessions().some(row => row.jobId === JOB));

  // Abandoned-purchase cleanup can now conclude aborted-by-self instead of staying stuck at null
  const abandonedState = createAbandonedPurchaseState({
    admissionRecord: () => ({ state: 'settled', admittedAt: NOW }),
    operationState: () => 'none',
    retainsCommitmentWork: id => restarted.retainsCommitmentWork(id),
    holdsPayment: id => restarted.retainsPaymentWork(id) || restarted.holdsRecordedPayment(id),
    retainsOrder: id => Boolean(restarted.durableSessionOf(id)),
    agreementDeadline: () => restarted.retainedAgreementDeadline(JOB),
    now: () => NOW + ABANDONED_PURCHASE_MS + s.f.listing.terms.deadlineSecAfterCommit * 1000 + 1000,
  });
  assert.equal(abandonedState({ jobId: JOB }), 'aborted-by-self');

  // refuseHeldJob propagates retryable VET_RECORD_UNVERIFIED without writing kit_profile_holds
  await assert.rejects(restarted.refuseHeldJob(JOB), { code: 'VET_RECORD_UNVERIFIED', status: 503 });
  assert.deepEqual(s.readHolds(), []);

  // revalidateCompletedAnswer withholds replay while readVetPair is unavailable
  await assert.rejects(
    restarted.revalidateCompletedAnswer({
      path: '/dacs/v1/agreements/proposals', jobId: JOB,
      outcome: { status: 200, text: JSON.stringify(resp) },
    }),
    { code: 'seller_source_unavailable' },
  );

  // Once readVetPair recovers, refuseHeldJob restores cleanly and clears pendingPairs
  s.setFault(null);
  await restarted.refuseHeldJob(JOB);
  assert.equal(restarted.__test.pendingPairs.has(JOB), false);
  assert.equal(restarted.__test.verifiedSessions.has(JOB), true);
  assert.deepEqual(s.readHolds(), []);
});

test('Finding 3: acceptsPresenceOnlyVetRequirements only for a directed order with BASE_REQUIREMENT seller requirement', async t => {
  const s = await directedSetup(t);
  const strongerReq = { ...BASE_REQUIREMENT, required: [...BASE_REQUIREMENT.required, { scheme: 'extra-check', verificationRequired: true }] };
  const baseDeps = s.agent.__test.forDelivery({ jobId: JOB, demDeliveryContext: s.context });
  assert.equal(baseDeps.acceptsPresenceOnlyVetRequirements, true);

  const strongerCtx = structuredClone(s.context);
  strongerCtx.vetRequirements[1].requirement = strongerReq;
  const strongerDeps = s.agent.__test.forDelivery({ jobId: JOB, demDeliveryContext: strongerCtx });
  assert.equal(Object.hasOwn(strongerDeps, 'acceptsPresenceOnlyVetRequirements'), false);

  const noCtxDeps = s.agent.__test.forDelivery({ jobId: JOB });
  assert.equal(Object.hasOwn(noCtxDeps, 'acceptsPresenceOnlyVetRequirements'), false);

  // Ordinary order never gets acceptsPresenceOnlyVetRequirements
  const { db } = sellerStoreInternals(s.f.store);
  db.prepare('UPDATE kit_purchase_profiles SET profile = ? WHERE job = ?').run(canonicalize(PUBLIC_PROFILE), NEXT_JOB);
  const ordinaryDeps = s.agent.__test.forDelivery({ jobId: NEXT_JOB, demDeliveryContext: s.context });
  assert.equal(Object.hasOwn(ordinaryDeps, 'acceptsPresenceOnlyVetRequirements'), false);

  // Non-directed two-sided order never gets acceptsPresenceOnlyVetRequirements
  const nd = await proposalAdmissionFixture(t, { assembled: true, realStoreLayout: true, vetMode: 'counterparty' });
  const { db: ndDb, transaction, keepPurchaseProfileWithin } = sellerStoreInternals(nd.store);
  transaction(() => keepPurchaseProfileWithin(JOB, FIXTURE_PROFILE, NOW));
  const { createSellerAgent } = await privateModule(new URL('../src/dacs/seller-agent.mjs', import.meta.url), [], source => {
    const start = source.indexOf('const deps = {', source.indexOf('async function runSdkDeliveryReady('));
    const end = source.indexOf('const durability = {', start);
    return source.replace('  return api;',
      '  return { ...api, __test: { forDelivery(session) { const verifySellerComponent = null; ' +
      source.slice(start, end) + ' return deps; } } };');
  });
  const ndAgent = await createSellerAgent({ ...nd.config, ...nd.signing, closedBootstrapGate: () => null });
  t.after(() => ndAgent.close());
  const ndDeps = ndAgent.__test.forDelivery({ jobId: JOB, demDeliveryContext: s.context });
  assert.equal(Object.hasOwn(ndDeps, 'acceptsPresenceOnlyVetRequirements'), false);
  assert.ok(ndDb);
});

test('Finding 4: directed checkAdmission maps all four closure codes to buyer_access_closed (403)', async t => {
  const s = await directedSetup(t);
  const savedRead = s.host.ownList.read;
  const session = { jobId: JOB, buyerBundle: s.request.buyerIdentityBundle };
  const baseAdmission = s.original.readSavedRequest(JOB).admission;
  // Build malformed/mismatched admissions that trigger each of the four closure codes in stillAdmitted
  const cases = [
    ['ADMISSION-MISSING', null],
    ['ADMISSION-OTHER-SESSION', { ...baseAdmission, jobId: NEXT_JOB }],
    ['ADMISSION-OTHER-PARTY', { ...baseAdmission, party: seller.claim }],
    ['ADMISSION-OTHER-VERSION', { ...baseAdmission, pin: { ...baseAdmission.pin, revision: 'other-revision' } }],
  ];
  for (const [label, admission] of cases) {
    assert.throws(
      () => s.agent.__test.checkAdmission(session, { admission }),
      { code: 'buyer_access_closed', status: 403 },
      label,
    );
  }
  // An unreadable ownList still fails closed with PROFILE-JOB-HELD (503)
  s.host.ownList = { read() { throw new Error('list unavailable'); } };
  assert.throws(
    () => s.agent.__test.checkAdmission(session, { admission: baseAdmission }),
    { code: 'PROFILE-JOB-HELD', status: 503 },
  );
  s.host.ownList = { read: savedRead };
});
