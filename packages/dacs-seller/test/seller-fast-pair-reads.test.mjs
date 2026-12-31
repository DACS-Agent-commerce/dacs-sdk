import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  BASE_REQUIREMENT, canonicalize, contentHash, evaluationDigest, expectedEvaluations,
  finalizeFixedPriceAgreementContributions, fixedPriceAgreementLogicalAddress, logicalToStorageProgramName, sha256Hex, vetKey,
} from '@kynesyslabs/dacs';
import { loadRecoveryStart, RECOVERY_PROFILE } from './helpers/seller-recovery-profile.mjs';

// A restart keeps this order only when the seller keeps the revision of its profile. Load that reader first.
await loadRecoveryStart();
const { READ_PEER_CREATE } = await import('../src/dacs/demos-sr2-adapter.mjs');
const { contributionVerifier } = await import('../src/dacs/purchase-protocol.mjs');
const { sellerStoreInternals } = await import('../src/dacs/seller-transport-auth.mjs');
const { SELLER_REQUIREMENT } = await import('../src/devnet-demo/agreement-context.mjs');
const { createNativeDemDeliveryCapability } = await import('../src/dacs/native-dem-delivery-consumer.mjs');
const { createNativePaymentEvidenceConsumer } = await import('../src/dacs/native-payment-evidence-consumer.mjs');
const { createPaymentEvidenceWalletJournal } = await import('../src/dacs/payment-evidence-wallet-journal.mjs');
const { createOperatorBuyerAccess } = await import('../src/devnet-demo/buyer-access.mjs');
const { fixtureIdentityBundle } = await import('./fixtures/listings.mjs');
const { localAnchor, fixtureTxRef, signAnchorWrite, verifyFixtureReceipt, fixtureRef } = await import('./helpers/local-anchor-fixture.mjs');
const { privateModule } = await import('./helpers/private-module.mjs');
const { proposalAdmissionFixture } = await import('./helpers/proposal-admission-fixture.mjs');
const { buyer, seller, JOB, NOW, fixtureRecord } = await import('./helpers/protocol-fixture.mjs');
const { world } = await import('./helpers/seller-checks-world.mjs');

const parties = { buyer: buyer.claim, seller: seller.claim };
const REGISTRY_HASH = sha256Hex('fixture registry fast-pair-reads');
const BUDGET_MS = 7_500;
const unreachable = () => { throw new Error('TEST unexpected payment call'); };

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

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function directedSetup(t, { withCommit = false, pairSignal, onOwnRead, onPeerRead, onOtherSide, onOwnSide, onDecidePair } = {}) {
  const f = await proposalAdmissionFixture(t, { assembled: true, realStoreLayout: true, vetMode: 'counterparty', profile: RECOVERY_PROFILE,
    buyerRequirement: BASE_REQUIREMENT }); // As a real two-sided Listing: an empty requirement is not met by a DID.
  const original = f.config.sessionAdmission;
  const { readSavedRequest, local, ownList } = original;
  const sessionAdmission = Object.fromEntries(
    ['admit', 'readRevocationSurfaces', 'readRevocationMarker', 'resolveVetRecord', 'readVetAnchorReceipt', 'verifyVetAnchorReceipt', 'profileGate']
      .map(k => [k, original[k]]),
  );
  const saved = new Map(), writes = new Map();
  let own, fault = null;
  const counts = { readVetPair: 0, ownRead: 0, peerRead: 0, otherSide: 0, ownSide: 0, decidePair: 0 };
  const vetStore = {
    read(key) { return structuredClone(saved.get(key) ?? null); },
    update(key, change) {
      const row = change(this.read(key));
      if (row !== undefined) saved.set(key, row);
      return this.read(key);
    },
    entries() { assert.fail('must read by job'); },
  };
  const read = address => structuredClone(writes.get(address));
  const directory = await mkdtemp(join(tmpdir(), 'TEST-fast-pair-reads-'));
  const w = world(directory, {
    profile: RECOVERY_PROFILE,
    provider: {
      vetStore, policyDigest: local.policyDigest,
      recordProof: { finalResultFrom: 'not-active', readTransaction: async hash => ({ row: { hash, status: 'confirmed', content: { to: 'stor-peer' }, signature: {} } }) },
      reader: {
        async read(address, options) {
          counts.peerRead++;
          if (onPeerRead) await onPeerRead(address, options);
          if (fault === 'peer-error') throw new Error('peer chain read failed');
          if (fault === 'peer-null') return null;
          await options[READ_PEER_CREATE]('b'.repeat(64), 'stor-peer', options.signal);
          return read(address);
        },
        verifyReceipt: () => fault === 'unproven' ? 'indeterminate' : 'valid',
      },
      anchor: {
        async readRetained(query, options) {
          counts.ownRead++;
          if (onOwnRead) await onOwnRead(query, options);
          if (fault === 'own-error') throw new Error('own chain read failed');
          if (fault === 'own-null') return null;
          return read(query.logicalAddress);
        },
        verifyReceipt: () => 'valid',
      },
    },
    parts: {
      stored: () => fault !== 'storage',
      createSellerDirectedVet: () => ({ saved: () => structuredClone(own) }),
    },
  }, parties);
  t.after(async () => { await w.close(); await rm(directory, { recursive: true, force: true }); });
  w.state.now = NOW;
  const baseReadVetPair = w.wire.agent.readVetPair;
  const baseOtherSide = w.wire.agent.otherSide;
  const baseOwnSide = w.wire.agent.ownSide;
  const baseDecidePair = w.wire.agent.decidePair;
  const host = {
    ...w.wire.agent, local, ownList,
    beforeSigning() {},
    commitmentStart: () => ({ height: 7, hash: 'a'.repeat(64) }),
    readSavedRequest: job => readSavedRequest(job),
    readVetPair(arg, limits) {
      counts.readVetPair++;
      return baseReadVetPair(arg, pairSignal ? { ...limits, signal: pairSignal } : limits);
    },
    otherSide(...args) {
      counts.otherSide++;
      return onOtherSide ? onOtherSide(() => baseOtherSide(...args), args) : baseOtherSide(...args);
    },
    ownSide(...args) {
      counts.ownSide++;
      return onOwnSide ? onOwnSide(() => baseOwnSide(...args), args) : baseOwnSide(...args);
    },
    decidePair(arg) {
      counts.decidePair++;
      return onDecidePair ? onDecidePair(() => baseDecidePair(arg), arg) : baseDecidePair(arg);
    },
  };
  let controls = { agreement: null }, localCommit = null;
  if (withCommit) {
    const walletDir = await mkdtemp(join(tmpdir(), 'TEST-fast-pair-wallet-'));
    const journal = createPaymentEvidenceWalletJournal({ path: join(walletDir, 'journal.sqlite'),
      signCreate: unreachable, broadcast: unreachable, readAccountNonce: unreachable, readTransactionState: unreachable, readNetworkInfo: unreachable });
    t.after(async () => { journal.close(); await rm(walletDir, { recursive: true, force: true }); });
    localCommit = localAnchor({ now: () => NOW });
    const native = {
      writer: seller.claim, source: 'TEST-native',
      readRetained: async ({ logicalAddress }) => {
        const row = await localCommit.read(logicalAddress);
        return row.status === 'present' ? { ...row, receipt: { ...row.receipt, nonce: '1' }, txRef: fixtureTxRef(row.receipt) } : row;
      },
      publish: async ({ logicalAddress, artifact }) => {
        if (!localCommit.rows.has(logicalAddress)) {
          await localCommit.write({ logicalAddress, artifact, writer: seller.claim, writerSignature: signAnchorWrite(seller.signBytes, logicalAddress, contentHash(artifact)) });
        }
        return native.readRetained({ logicalAddress });
      },
      verifyReceipt: async ({ receipt, logicalAddress, artifact }) => verifyFixtureReceipt({ receipt, logicalAddress, hash: contentHash(artifact), expectedWriter: seller.claim }),
    };
    Object.assign(f.config, {
      nativePaymentEvidence: createNativePaymentEvidenceConsumer({ rpcUrl: 'http://127.0.0.1:1', anchorEvidence: journal.anchorEvidence, fetchImpl: unreachable }),
      reconcilePaymentEvidence: journal.reconcilePaymentEvidence,
      nativeArtifactAnchor: native,
      nativeDemDelivery: createNativeDemDeliveryCapability({ authority: 'TEST-admission', submitAuthorized: unreachable, reconcile: unreachable, read: unreachable, verifyReceipt: unreachable }),
      buyerAccess: createOperatorBuyerAccess({ openBuyerAccess: true, buyerForJob: jobId => f.contexts.has(jobId) ? buyer.address : null }),
      agreementAnchor: {
        source: 'TEST-native-agreement',
        readAgreement: async query => {
          const row = controls.agreement;
          if (!row) return { disposition: 'absent' };
          return { disposition: 'present', artifact: structuredClone(row.artifact), ref: fixtureRef(query.logicalAddress, contentHash(row.artifact)),
            native: { source: 'TEST-native-agreement', evidenceMode: 'TEST-writer-proof', nativeAddress: row.receipt.nativeAddress, txRef: fixtureTxRef(row.receipt) } };
        },
      },
    });
  }
  const { createSellerAgent } = await privateModule(new URL('../src/dacs/seller-agent.mjs', import.meta.url), [], source =>
    source.replace('  return api;', '  return { ...api, __test: { checkPair } };'));
  const open = async () => {
    const agent = await createSellerAgent({
      ...f.config, ...f.signing, closedBootstrapGate: () => null,
      twoSided: () => host, sessionAdmission,
    });
    t.after(() => agent.close());
    return agent;
  };
  const agent = await open();
  sellerStoreInternals(f.store).db.exec('CREATE TABLE IF NOT EXISTS kit_profile_holds (job TEXT PRIMARY KEY, held_at INTEGER NOT NULL)');
  const sellerBundle = fixtureIdentityBundle(seller, NOW);
  const request = await f.proposal(agent, JOB, {
    sellerBundle,
    sellerRecord: { requirement: BASE_REQUIREMENT },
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
  const askedUnder = profile => evaluationDigest(expectedEvaluations(
    { job: JOB, profile: sha256Hex(canonicalize(profile)), chain: profile.chainIdentity, parties: { ...parties, orchestrator: seller.claim } },
    { buyerAboutSeller: SELLER_REQUIREMENT, sellerAboutBuyer: f.listing.buyerRequirement }).evaluations.sellerAboutBuyer);
  const { signature, ...body } = ours;
  own = {
    evaluator: seller.claim, body, signature,
    receipt: read(input.buyer.vetRecordRef.anchor.locator).receipt,
    evaluation: askedUnder(RECOVERY_PROFILE),
    registryHash: REGISTRY_HASH,
    presence: { sessionRecipeRegistrySnapshotHash: REGISTRY_HASH },
  };
  const challenge = { for: evaluations.buyerAboutSeller, nonce: sellerBundle.sessionNonce, until: NOW + 600000 };
  const key = 'party-vet/' + sha256Hex(canonicalize([seller.claim, JOB]));
  saved.set(key, {
    version: 'dacs-devnet-demo-party-vet-state/v2', revision: 1, writer: seller.claim, jobId: JOB,
    binding: { buyerIdentityBundle: request.buyerIdentityBundle },
    presentation: { bundle: sellerBundle, challenge },
    lifecycle: { state: 'selected', selected: generatedAt, times: [generatedAt] },
    seller: { input, vetRequirements },
    directedRecord: ours, counterpartyRecord: theirs,
  });
  const copies = vetKey(buyer.claim, JOB) + '/copies', id = sha256Hex(canonicalize(theirs));
  saved.set(copies, { proven: [{ id, content: contentHash(theirs) }], unproven: [], leftOut: false, notKept: [] });
  saved.set(copies + '/' + id, theirs);

  return {
    f, agent, open, request, context, counts, writes, controls, localCommit,
    ours, theirs,
    setFault(v) { fault = v; },
    resetCounts() { for (const k of Object.keys(counts)) counts[k] = 0; },
    async anchorAgreement(response) {
      const agreement = await finalizeFixedPriceAgreementContributions(request.proposal.plan,
        [request.proposal.buyerContribution, response.contribution], contributionVerifier);
      controls.agreement = fixtureRecord(fixedPriceAgreementLogicalAddress(agreement.jobId), agreement, buyer);
      return agreement;
    },
  };
}

test('S1-3: readVetPair starts own and peer record reads at the same time', async t => {
  let ownEntered = false, peerEntered = false, timer, startTimer;
  const bothStarted = new Promise((resolve, reject) => {
    startTimer = () => { timer = setTimeout(() => reject(new Error('reads did not overlap (sequential execution)')), 1_500); };
    const check = () => { if (ownEntered && peerEntered) { clearTimeout(timer); resolve(); } };
    globalThis.__s13Check = (which) => {
      if (!ownEntered && !peerEntered) startTimer();
      if (which === 'own') ownEntered = true;
      if (which === 'peer') peerEntered = true;
      check();
    };
  });
  t.after(() => { clearTimeout(timer); delete globalThis.__s13Check; });

  const s = await directedSetup(t, {
    onOwnRead: async () => { globalThis.__s13Check('own'); await bothStarted; },
    onPeerRead: async () => { globalThis.__s13Check('peer'); await bothStarted; },
  });
  const response = await s.agent.receiveProposal(s.request);
  assert.equal(response.disposition, 'complete');
  assert.equal(s.counts.readVetPair, 1);
  assert.equal(s.counts.ownRead, 1);
  assert.equal(s.counts.peerRead, 1);
});

test('S1-3: receiveProposal retry reads records once per step; changed record in next step or after restart is refused', async t => {
  const s = await directedSetup(t);
  const first = await s.agent.receiveProposal(s.request);
  assert.equal(first.disposition, 'complete');
  assert.equal(s.counts.readVetPair, 1);

  // Restart so the next receiveProposal runs restore() (line 689) AND receiveProposal checkPair (line 1330) in one step.
  s.agent.close();
  const restarted = await s.open();
  s.resetCounts();
  const replay = await restarted.receiveProposal(s.request);
  assert.equal(replay.disposition, 'complete');
  assert.equal(s.counts.readVetPair, 1, 'same step reuses the finalized record check');
  assert.equal(s.counts.ownRead, 1);
  assert.equal(s.counts.peerRead, 1);

  // Change the peer record proof between steps -> next step reads fresh and refuses.
  s.resetCounts();
  s.setFault('unproven');
  await assert.rejects(restarted.receiveProposal(s.request), { code: 'VET_RECORD_UNVERIFIED', status: 503 });
  assert.equal(s.counts.readVetPair, 1);
  assert.equal(s.counts.ownRead, 1);
  assert.equal(s.counts.peerRead, 1);

  // Restart with the changed record -> refused immediately on restore.
  restarted.close();
  const afterRestart = await s.open();
  s.resetCounts();
  await assert.rejects(afterRestart.receiveProposal(s.request), { code: 'VET_RECORD_UNVERIFIED', status: 503 });
  assert.equal(s.counts.readVetPair, 1);
});

test('the own record read ends with the signal of its admission', { timeout: 20_000 }, async t => {
  const stop = new AbortController();
  let ended = false;
  const s = await directedSetup(t, { pairSignal: stop.signal, onOwnRead: (_query, { signal } = {}) => new Promise((resolve, reject) => {
    // Without the signal this read goes on for ten seconds after the admission ended.
    const late = setTimeout(resolve, 10_000);
    signal?.addEventListener('abort', () => { clearTimeout(late); ended = true; reject(signal.reason); }, { once: true });
    setImmediate(() => stop.abort());
  }) });
  assert.equal((await s.agent.receiveProposal(s.request)).disposition, 'indeterminate');
  assert.equal(ended, true);
});

test('S1-3: commit() always reads again even after restore ran in the same step', async t => {
  const s = await directedSetup(t, { withCommit: true });
  const response = await s.agent.receiveProposal(s.request);
  assert.equal(response.disposition, 'complete');
  await s.anchorAgreement(response);

  s.agent.close();
  const next = await s.open();
  s.resetCounts();
  const committed = await next.commit({ jobId: JOB });
  assert.equal(committed.status, 'committed');
  assert.equal(s.counts.readVetPair, 2, 'restore reads once and commit() reads fresh a second time');
  assert.equal(s.counts.ownRead, 2);
  assert.equal(s.counts.peerRead, 2);
});

test('S1-3: own failure aborts pending peer read, preserves own-side-first errors, and never caches non-final or unknown reads', async t => {
  let peerSignalAborted = false;
  let peerStartedResolve;
  const peerStarted = new Promise(resolve => { peerStartedResolve = resolve; });
  const s = await directedSetup(t, {
    onPeerRead: async (_address, options) => {
      peerStartedResolve();
      await new Promise(resolve => {
        options.signal.addEventListener('abort', () => { peerSignalAborted = true; resolve(); }, { once: true });
      });
    },
    onOwnRead: async () => {
      await peerStarted;
      throw new Error('own read exploded');
    },
  });
  const answer = await s.agent.receiveProposal(s.request);
  assert.equal(answer.disposition, 'indeterminate');
  assert.equal(peerSignalAborted, true, 'own failure aborts the pending peer read');

  // Non-final receipt must fail and never cache.
  const s2 = await directedSetup(t);
  const ownAddr = s2.context.input.buyer.vetRecordRef.anchor.locator;
  s2.writes.get(ownAddr).receipt.state = 'pending';
  const pendingAnswer = await s2.agent.receiveProposal(s2.request);
  assert.equal(pendingAnswer.disposition, 'indeterminate');
  s2.writes.get(ownAddr).receipt.state = 'finalized';
  const recovered = await s2.agent.receiveProposal(s2.request);
  assert.equal(recovered.disposition, 'complete');
  assert.equal(s2.counts.readVetPair, 2);

  // Unknown peer write (null) fails and never caches.
  const s3 = await directedSetup(t);
  s3.setFault('peer-null');
  const unknownAnswer = await s3.agent.receiveProposal(s3.request);
  assert.equal(unknownAnswer.disposition, 'indeterminate');
  s3.setFault(null);
  const afterUnknown = await s3.agent.receiveProposal(s3.request);
  assert.equal(afterUnknown.disposition, 'complete');
  assert.equal(s3.counts.readVetPair, 2);

  // Both sides rejected -> own side reason wins as cause.
  const s4 = await directedSetup(t, {
    onOtherSide: async () => { await delay(10); throw new Error('peer side boom'); },
    onOwnSide: async () => { throw new Error('own side boom'); },
  });
  await assert.rejects(
    s4.agent.__test.checkPair({ jobId: JOB, buyerBundle: s4.request.buyerIdentityBundle },
      s4.context, s4.context.input, s4.context.input.generatedAt + s4.f.listing.terms.deadlineSecAfterCommit * 1000),
    error => {
      assert.equal(error.code, 'VET_RECORD_UNVERIFIED');
      assert.equal(error.status, 503);
      assert.equal(error.cause?.message, 'own side boom');
      return true;
    },
  );

  // Directed order with a proven recorded failure and own-side refusal -> own side ('buyer:') wins with VET_RECORD_REFUSED (409).
  const s5 = await directedSetup(t, {
    onDecidePair: () => ({
      job: 'ends-if-unpaid',
      mutual: null,
      pair: {
        sellerAboutBuyer: { state: 'refused', why: 'record-other-job' },
        buyerAboutSeller: { state: 'recorded', receipt: {}, record: { overallDecision: 'fail' } },
      },
    }),
  });
  await assert.rejects(
    s5.agent.__test.checkPair({ jobId: JOB, buyerBundle: s5.request.buyerIdentityBundle },
      s5.context, s5.context.input, s5.context.input.generatedAt + s5.f.listing.terms.deadlineSecAfterCommit * 1000),
    error => {
      assert.equal(error.code, 'VET_RECORD_REFUSED');
      assert.equal(error.status, 409);
      assert.equal(error.pairedCode, 'record-other-job');
      assert.match(error.message, /^buyer:/);
      return true;
    },
  );
});

test('S1-3: timing from both receipts ready to sent commitment stays well within 7.5 s', async t => {
  const latencyMs = 200;
  const s = await directedSetup(t, {
    withCommit: true,
    onOwnRead: () => delay(latencyMs),
    onPeerRead: () => delay(latencyMs),
  });
  const started = performance.now();
  const response = await s.agent.receiveProposal(s.request);
  assert.equal(response.disposition, 'complete');
  await s.anchorAgreement(response);
  const committed = await s.agent.commit({ jobId: JOB });
  const elapsedMs = performance.now() - started;
  assert.equal(committed.status, 'committed');
  t.diagnostic(`both-receipts-to-commitment=${elapsedMs.toFixed(1)}ms budget=${BUDGET_MS}ms readVetPair=${s.counts.readVetPair} own=${s.counts.ownRead} peer=${s.counts.peerRead} simulatedPerRead=${latencyMs}ms`);
  // Parallel reads across receiveProposal + commit (2 readVetPair calls) should beat 4 sequential 200ms reads (800ms).
  assert.ok(elapsedMs < BUDGET_MS, `elapsed ${elapsedMs.toFixed(1)}ms exceeded budget ${BUDGET_MS}ms`);
});
