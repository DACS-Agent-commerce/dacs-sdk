import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canonicalize, contentHash, ed25519Sign, identityBundleHash, privateKeyFromSeed,
  publicKeyFromSeed, rawPublicKey, sha256Hex,
} from '@kynesyslabs/dacs';
import { deriveRfqAgreement } from '@kynesyslabs/dacs/negotiate';
await import('./helpers/kit-guard-fixture.mjs');
const { setKitOperationGuardForTest } = await import('../src/kit-operation-guard.mjs');
const { addressForClaim } = await import('../src/dacs/demos-claims.mjs');
const { createTalkPurchase } = await import('../src/dacs/negotiation/purchase.mjs');
const { recoverTalkJob } = await import('../src/dacs/negotiation/recovery.mjs');
const {
  buildAdoptedSessionPatch, buildSessionRecord, checkSellerEnds, classifyCommitCutoff,
  hasRequiredPublishState, matchesPointer, SELLER_B_MARGIN_MS, SELLER_CUTOFF_MS, validateBoundResult,
  validateCapabilityRow, validateCommitmentRequest,
} = await import('../src/dacs/negotiation/purchase-checks.mjs');

const jobId = '01' + 'A'.repeat(24);
const generatedAt = Date.UTC(2026, 1, 1);
const timeoutMs = 300_000;
const B = generatedAt + timeoutMs + 30_000;
const sessionEnd = B + 1_800_000;
const arrivedAt = generatedAt + 30_000;
const rail = { railId: 'demos-native:DEM', railVersion: 1 };
const pricing = { kind: 'negotiable', bandCenter: { amount: '2.5', currency: 'DEM' }, minPct: 20, maxPct: 10 };
const valuesDigest = 'd'.repeat(64);
const contextScopeHash = 'c'.repeat(64);
const capabilityDigest = 'e'.repeat(64);
const leaseMarker = 'lease-1';
const sessionId = 'sess-1';
const same = (a, b) => assert.equal(canonicalize(a), canonicalize(b));

function seeded(byte) {
  const seed = Uint8Array.from(Buffer.alloc(32, byte));
  const raw = Buffer.from(rawPublicKey(publicKeyFromSeed(seed))).toString('hex');
  return { claim: `did:demos:agent:${raw}`, sign: bytes => ed25519Sign(bytes, privateKeyFromSeed(seed)) };
}

function party(claim, locator) {
  const identityBundle = {
    bundleVersion: '1', presentedBy: claim, presentedAt: generatedAt - 1000,
    claims: [{ ref: claim }],
    presentation: { kind: 'per-claim', signatures: [{ ref: claim, signature: 'proof' }] },
  };
  const vetRecordRef = { anchor: { kind: 'storage-program', locator }, contentHash: sha256Hex(locator) };
  return {
    input: { identityBundle, vetRecordRef },
    binding: { primaryClaim: claim, vetRecordRef, bundleHash: identityBundleHash(identityBundle) },
  };
}

function buildListing(seller) {
  const unsigned = {
    dacsVersion: '1', listingVersion: 1, listingId: 'report',
    seller: {
      identity: {
        bundleVersion: '1', presentedBy: seller.claim, presentedAt: Date.UTC(2026, 0, 1),
        claims: [{ ref: seller.claim }],
        presentation: { kind: 'per-claim', signatures: [{ ref: seller.claim, signature: 'id-proof' }] },
      },
      displayName: 'Report', publicEndpoint: 'https://seller.agreement.invalid',
    },
    offering: {
      title: 'Report', description: 'Report', category: 'data.test', tags: ['report'],
      deliverable: { kind: 'storage-program', accessModel: 'public' },
    },
    buyerRequirement: { requirementVersion: '1', required: [] },
    pricing,
    acceptedRails: [rail],
    pipeline: [
      { kind: 'negotiate-rfq', parameters: { maxTurns: 4, timeoutSec: 300, rfqInitiator: 'buyer' } },
      { kind: 'commit-payee-bound-agreement' },
      { kind: 'pay-dem', parameters: { rail: rail.railId } },
      { kind: 'deliver-storage-program' },
    ],
    terms: { deadlineSecAfterCommit: 21_600 },
    validity: { notBefore: Date.UTC(2026, 0, 1), notAfter: Date.UTC(2027, 0, 1) },
  };
  const hash = contentHash(unsigned);
  const signature = {
    algorithm: 'ed25519', signer: seller.claim,
    value: Buffer.from(seller.sign(Buffer.from(`dacs-listing:v1:${hash}`, 'utf8'))).toString('base64url'),
  };
  const listing = { ...unsigned, signature };
  const pin = { listingId: listing.listingId, version: listing.listingVersion, contentHash: hash };
  return { disposition: 'verified', listing, pin };
}

function createWorld(opts = {}) {
  const buyerKey = seeded(2);
  const sellerKey = seeded(3);
  const buyer = party(buyerKey.claim, 'stor:buyer');
  const seller = party(sellerKey.claim, 'stor:seller');
  const verifiedListing = buildListing(sellerKey);
  const authority = {
    verifiedListing, buyer: buyer.input, seller: seller.input, selectedRail: rail,
    payoutBindings: [{ railId: rail.railId, phaseIndex: 2, payeeAddress: addressForClaim(sellerKey.claim) }],
  };
  const channelId = sha256Hex('channel');
  const amount = opts.amount ?? '2.3';
  const lastMessageHash = sha256Hex(JSON.stringify([channelId, '2.1', amount, 'accept', 2]));
  const session = {
    rfqSessionVersion: '1', status: 'accepted', jobId, channelId, listingPin: verifiedListing.pin,
    buyer: buyer.binding, seller: seller.binding, pricing, initiator: 'buyer', maxTurns: 4, timeoutMs,
    startedAt: generatedAt - 1000, awaitingSince: generatedAt - 1, expectedSender: buyerKey.claim,
    turnCount: 2, lastSequence: 3, lastMessageHash,
    standingProposal: { rfqProposalVersion: '1', price: { amount, currency: 'DEM' }, proposer: sellerKey.claim, sequence: 2 },
    agreed: { amount, currency: 'DEM', sequence: 3, messageHash: lastMessageHash },
  };
  const draft = deriveRfqAgreement({ ...authority, session, generatedAt });
  const agreementHash = contentHash({ ...draft });
  const agreement = structuredClone({
    ...draft,
    signatures: draft.parties.map(({ primaryClaim }) => ({
      party: primaryClaim, algorithm: 'ed25519',
      value: Buffer.from(sha256Hex(primaryClaim + agreementHash).repeat(2), 'hex').toString('base64url'),
    })),
  });
  const proposalPacket = { packetId: 'prop-1', kind: 'agreement-proposal', plan: { agreementHash, draft: { generatedAt } } };
  const completePacket = { packetId: 'comp-1', kind: 'complete', directVersion: '1', channelId, agreement };

  // Mutable disk state representing persisted talk, lifecycle, agent, capability store and stops.
  const disk = {
    now: opts.now ?? arrivedAt,
    durableStop: opts.durableStop ?? false,
    purchaseStop: opts.purchaseStop ?? false,
    talkAllowed: opts.talkAllowed ?? true,
    authorized: opts.authorized ?? true,
    ends: opts.ends ?? { session: sessionEnd, delegation: sessionEnd, command: sessionEnd },
    talkRow: {
      storeVersion: 1, role: 'seller', jobId, revision: 1, B, lastClock: opts.lastClock ?? arrivedAt,
      paused: false, stopped: opts.stopped ?? false, channelId,
      binding: {
        jobId, buyer: buyer.binding.primaryClaim, seller: seller.binding.primaryClaim,
        listingPin: verifiedListing.pin, contextScopeHash, session: { id: sessionId, expiresAt: sessionEnd },
      },
      arrivals: { 'prop-1': arrivedAt },
      processedMessages: [], staged: [], evidence: [], contradictions: [],
      signatureSlots: { agreement: { target: { agreementHash, generatedAt } } },
      ...(opts.closedAt !== undefined ? { closedAt: opts.closedAt } : {}),
      ...(opts.terminalCause !== undefined ? { terminalCause: opts.terminalCause } : {}),
      ...(opts.boundHash !== undefined ? { boundHash: opts.boundHash } : {}),
      ...(opts.boundGeneration !== undefined ? { boundGeneration: opts.boundGeneration } : {}),
    },
    lifeRecord: {
      storeVersion: 2, role: 'seller', jobId, revision: 1, channelId, session,
      agreementProposal: { packet: proposalPacket, arrivedAt },
      agreement: { finalized: structuredClone(agreement) },
      updatedAt: opts.updatedAt ?? arrivedAt,
      ...(opts.failure ? { failure: opts.failure } : {}),
    },
    agentSessions: new Map(),
    retainedAgreements: new Map(),
    adoptedSessions: new Map(),
    capabilityRow: {
      jobId, capabilityDigest, generation: 1, agreementHash: null,
      expiresAt: sessionEnd, delegationExpiresAt: sessionEnd,
    },
    inspectResult: { ok: true, value: { noIssue: true, openAttempt: false, commitmentWork: false, payment: false } },
  };
  const counts = {
    sends: 0, sentPackets: [], retains: 0, binds: 0, releases: 0, adoptedSaves: 0, casWrites: 0,
    pointerWrites: 0, verifyFinalCalls: 0, resolveCalls: 0,
  };
  const hooks = {
    onBeforeVerifyFinal: null,
    onAfterVerifyFinal: null,
    onBeforeBind: null,
    onAfterRetain: null,
    onBeforeSendComplete: null,
    onResolve: null,
    onAfterPointerWrite: null,
    onReleasePlace: null,
    onSaveAdopted: null,
    onCas: null,
  };
  let lock = Promise.resolve();
  const makeHost = () => ({
    talk: {
      withJob: async (_id, fn) => {
        const prev = lock;
        let release;
        lock = new Promise(r => { release = r; });
        await prev;
        try { return await fn(); } finally { release(); }
      },
      load: async (_role, id) => id === jobId && disk.talkRow
        ? { status: 'ok', record: structuredClone(disk.talkRow) }
        : { status: 'missing' },
      compareAndSwap: async (_role, id, expectedRev, next) => {
        if (hooks.onCas) {
          const override = await hooks.onCas(next);
          if (override) return override;
        }
        if (id !== jobId || !disk.talkRow || disk.talkRow.revision !== expectedRev) return { status: 'conflict' };
        const hadPurchase = disk.talkRow.purchase !== undefined;
        disk.talkRow = structuredClone(next);
        counts.casWrites += 1;
        if (!hadPurchase && disk.talkRow.purchase !== undefined) {
          counts.pointerWrites += 1;
          if (hooks.onAfterPointerWrite) await hooks.onAfterPointerWrite(disk.talkRow);
        }
        return { status: 'written', record: structuredClone(disk.talkRow) };
      },
    },
    lifecycle: {
      load: async (_role, id) => id === jobId && disk.lifeRecord
        ? { status: 'ok', record: structuredClone(disk.lifeRecord) }
        : { status: 'missing' },
    },
    directAgreement: async (_host, id, op, { agreementHash: hash }) => {
      if (op !== 'resolve' || id !== jobId) return { ok: false, code: 'invalid' };
      counts.resolveCalls += 1;
      if (hooks.onResolve) {
        const override = await hooks.onResolve();
        if (override) return override;
      }
      if (hash !== agreementHash) return { ok: false, code: 'agreement' };
      return {
        ok: true,
        value: {
          agreement: structuredClone(agreement), agreementHash, rfqSession: structuredClone(session),
          output: {}, contextDelta: {}, phaseSummary: [{ index: 0, kind: 'negotiate-rfq', outcome: 'ok' }], live: disk.now <= B && !disk.durableStop && disk.talkAllowed,
        },
      };
    },
    agent: {
      retainTalkAgreement: async ({ jobId: id, sessionRecord, agreement: ag }) => {
        counts.retains += 1;
        if (!disk.agentSessions.has(id)) disk.agentSessions.set(id, structuredClone(sessionRecord));
        disk.retainedAgreements.set(id, structuredClone(ag));
        if (hooks.onAfterRetain) await hooks.onAfterRetain();
        return { ok: true };
      },
      transportAgreementOf: id => disk.retainedAgreements.has(id) ? structuredClone(disk.retainedAgreements.get(id)) : null,
      saveAdoptedSession: async (id, patch) => {
        counts.adoptedSaves += 1;
        if (hooks.onSaveAdopted) await hooks.onSaveAdopted(patch);
        disk.adoptedSessions.set(id, structuredClone(patch));
        return { ok: true };
      },
      readAdoptedSession: async id => disk.adoptedSessions.has(id) ? structuredClone(disk.adoptedSessions.get(id)) : null,
    },
    capabilityStore: opts.noDelegation ? {} : {
      readCapabilityJob: ({ jobId: id, lease }) => {
        if (lease !== leaseMarker || !disk.capabilityRow || disk.capabilityRow.jobId !== id) return null;
        return structuredClone(disk.capabilityRow);
      },
      bindDelegatedAgreement: ({ jobId: id, capabilityDigest: d, agreementHash: h, expectedGeneration: g, lease }) => {
        counts.binds += 1;
        if (hooks.onBeforeBind) hooks.onBeforeBind();
        if (lease !== leaseMarker || !disk.capabilityRow || disk.capabilityRow.jobId !== id
            || disk.capabilityRow.capabilityDigest !== d || disk.capabilityRow.generation !== g
            || (disk.capabilityRow.agreementHash !== null && disk.capabilityRow.agreementHash !== h)) {
          throw new Error('conflict');
        }
        disk.capabilityRow.agreementHash = h;
        return Object.freeze({ agreementHash: h, generation: g });
      },
    },
    acquireLease: async () => leaseMarker,
    readEnds: () => structuredClone(disk.ends),
    readAcceptedPresentation: () => ({
      buyerBundle: buyer.input.identityBundle, buyerBundleHash: buyer.binding.bundleHash, railPin: { railId: rail.railId, railVersion: 1 },
    }),
    readValuesDigest: () => valuesDigest,
    readAuthority: () => structuredClone(authority),
    readStop: async () => disk.durableStop,
    readPurchaseStop: async () => disk.purchaseStop,
    talkAllowed: () => disk.talkAllowed,
    authorized: job => disk.authorized && job.stopped !== true,
    verifyFinal: async () => {
      counts.verifyFinalCalls += 1;
      if (hooks.onBeforeVerifyFinal) await hooks.onBeforeVerifyFinal();
      if (hooks.onAfterVerifyFinal) await hooks.onAfterVerifyFinal();
      return true;
    },
    verifyEndEvidence: async () => ({ blocker: false }),
    verifyTurn: async () => ({ authenticated: false }),
    inspect: async () => structuredClone(disk.inspectResult),
    releasePlace: async () => {
      counts.releases += 1;
      if (hooks.onReleasePlace) await hooks.onReleasePlace();
    },
    sendComplete: async (_id, packet) => {
      if (hooks.onBeforeSendComplete) await hooks.onBeforeSendComplete();
      counts.sends += 1;
      counts.sentPackets.push(structuredClone(packet));
      return { ok: true };
    },
    wall: () => disk.now,
    elapsed: () => 0,
    startWall: opts.startWall ?? arrivedAt,
  });

  const makeRequest = (overrides = {}) => ({
    authenticated: true,
    body: { jobId },
    agreementHash,
    sessionId,
    generation: 1,
    contextScopeHash,
    admittedAt: disk.now,
    ...overrides,
  });

  const restart = () => createTalkPurchase(makeHost());
  return {
    disk, counts, hooks, agreement, agreementHash, session, authority, buyer,
    completePacket, proposalPacket, makeHost, makeRequest, restart,
    purchase: restart().value,
  };
}

test('purchase-checks enforce closedAt, strict seller ends, session shape, binding and request rules', () => {
  const world = createWorld({ closedAt: arrivedAt + 100 });
  assert.equal(hasRequiredPublishState(world.disk.talkRow, world.disk.lifeRecord).ok, true);
  assert.equal(hasRequiredPublishState({ ...world.disk.talkRow, closedAt: undefined }, world.disk.lifeRecord).code, 'not_closed');
  assert.equal(hasRequiredPublishState({ ...world.disk.talkRow, closedAt: B + 1 }, world.disk.lifeRecord).code, 'invalid');
  assert.equal(hasRequiredPublishState({ ...world.disk.talkRow, terminalCause: 'stopped' }, world.disk.lifeRecord).code, 'stopped');

  const deadline = world.agreement.terms.deadline;
  assert.equal(checkSellerEnds(world.agreement, { session: sessionEnd, delegation: deadline - 1, command: deadline - 1 }, B, timeoutMs).ok, true);
  assert.equal(checkSellerEnds(world.agreement, { session: sessionEnd + 1, delegation: deadline - 1, command: deadline - 1 }, B, timeoutMs).code, 'changed');
  assert.equal(checkSellerEnds(world.agreement, { session: sessionEnd - 1, delegation: deadline - 1, command: deadline - 1 }, B, timeoutMs).code, 'changed');
  for (const key of ['delegation', 'command']) {
    const bad = { session: sessionEnd, delegation: deadline - 1, command: deadline - 1, [key]: deadline };
    assert.equal(checkSellerEnds(world.agreement, bad, B, timeoutMs).code, 'agreement');
  }
  assert.equal(checkSellerEnds(world.agreement, { session: deadline - 1, delegation: deadline - 1, command: deadline - 1 }, deadline - 1 - SELLER_B_MARGIN_MS, timeoutMs).ok, true);
  assert.equal(checkSellerEnds(world.agreement, { session: deadline, delegation: deadline - 1, command: deadline - 1 }, deadline - SELLER_B_MARGIN_MS, timeoutMs).code, 'agreement');
  const lateB = generatedAt + timeoutMs + 29_999;
  const lateSessionEnd = lateB + SELLER_B_MARGIN_MS;
  assert.equal(checkSellerEnds(world.agreement, { session: lateSessionEnd, delegation: lateSessionEnd, command: lateSessionEnd }, lateB, timeoutMs).code, 'late');

  const rec = buildSessionRecord(jobId, world.buyer.input.identityBundle, world.buyer.binding.bundleHash, { railId: rail.railId, railVersion: 1 });
  assert.equal(rec.proposal, null);
  assert.equal(rec.stage, 'proposed');
  assert.equal('agreement' in rec, false);
  assert.equal('agreementHash' in rec, false);

  assert.equal(validateCapabilityRow(world.disk.capabilityRow, jobId, world.agreementHash).ok, true);
  assert.equal(validateCapabilityRow({ ...world.disk.capabilityRow, delegationExpiresAt: sessionEnd - 1 }, jobId, world.agreementHash).code, 'invalid');
  assert.equal(validateCapabilityRow({ ...world.disk.capabilityRow, agreementHash: 'f'.repeat(64) }, jobId, world.agreementHash).code, 'changed');
  assert.equal(validateBoundResult({ agreementHash: world.agreementHash, generation: 1 }, world.agreementHash, 1).ok, true);
  assert.equal(validateBoundResult({ agreementHash: world.agreementHash, generation: 2 }, world.agreementHash, 1).code, 'changed');

  const patch = buildAdoptedSessionPatch({ agreement: world.agreement, agreementHash: world.agreementHash, valuesDigest });
  assert.equal(patch.ok, true);
  assert.equal(patch.value.agreementHash, world.agreementHash);
  assert.equal(patch.value.price.amountOs, '2300000000');
  assert.equal(patch.value.payee, addressForClaim(world.session.seller.primaryClaim));
  assert.equal(patch.value.deadline, deadline);
  assert.equal(patch.value.valuesDigest, valuesDigest);
  assert.equal('agreement' in patch.value, false);

  const expected = { boundHash: world.agreementHash, sessionId, generation: 1, contextScopeHash };
  assert.equal(validateCommitmentRequest(world.makeRequest(), jobId, expected).ok, true);
  assert.equal(validateCommitmentRequest(world.makeRequest({ body: { jobId, extra: 1 } }), jobId, expected).code, 'invalid');
  assert.equal(validateCommitmentRequest(world.makeRequest({ agreementHash: '0'.repeat(64) }), jobId, expected).code, 'commitment');
  assert.equal(validateCommitmentRequest(world.makeRequest({ sessionId: 'other' }), jobId, expected).code, 'changed');
  assert.equal(validateCommitmentRequest(world.makeRequest({ generation: 2 }), jobId, expected).code, 'changed');
  assert.equal(validateCommitmentRequest(world.makeRequest({ scope: { tag: 'x' } }), jobId, expected).code, 'changed');
  assert.equal(validateCommitmentRequest(world.makeRequest({ scope: { tag: 'y' } }), jobId, { ...expected, scope: { tag: 'x' } }).code, 'changed');
  assert.equal(validateCommitmentRequest(world.makeRequest(), jobId, { ...expected, scope: { tag: 'x' } }).code, 'changed');
  assert.equal(validateCommitmentRequest(world.makeRequest({ scope: { tag: 'x' } }), jobId, { ...expected, scope: { tag: 'x' } }).ok, true);

  assert.equal(classifyCommitCutoff(B + SELLER_CUTOFF_MS, B + SELLER_CUTOFF_MS, B).ok, true);
  assert.equal(classifyCommitCutoff(B + SELLER_CUTOFF_MS + 1, B + SELLER_CUTOFF_MS + 1, B).code, 'late');
  assert.equal(matchesPointer({ operationId: jobId, jobId, agreementHash: world.agreementHash }, jobId, world.agreementHash), true);
  assert.equal(matchesPointer({ operationId: 'other', jobId, agreementHash: world.agreementHash }, jobId, world.agreementHash), false);
});

test('missing dependencies and guard-off refuse before any effect', async t => {
  assert.equal(createTalkPurchase({}).code, 'runtime');
  const noDelegation = createWorld({ noDelegation: true });
  assert.equal(noDelegation.restart().code, 'runtime');

  const world = createWorld({ closedAt: arrivedAt + 100 });
  setKitOperationGuardForTest('off');
  t.after(() => setKitOperationGuardForTest('testnet-tp1'));
  assert.equal((await world.purchase.publishComplete(jobId, world.completePacket)).code, 'kit_operation_guard_off');
  assert.equal((await world.purchase.handleRepeatProposal(jobId, 'prop-1', world.completePacket)).code, 'kit_operation_guard_off');
  assert.equal((await world.purchase.adoptOnCommitmentRequest(jobId, world.makeRequest())).code, 'kit_operation_guard_off');
  assert.equal((await world.purchase.closeExpired(jobId)).code, 'kit_operation_guard_off');
  assert.equal(world.counts.sends, 0);
  assert.equal(world.counts.binds, 0);
  assert.equal(world.counts.pointerWrites, 0);
});

test('a stop arrives between our signature and closedAt, then a restart: no complete ever leaves', async () => {
  const world = createWorld({ now: arrivedAt + 50, updatedAt: arrivedAt + 10 });
  // Signature slot is reserved and finalized Agreement is already saved, without closedAt.
  world.hooks.onAfterVerifyFinal = async () => { world.disk.durableStop = true; };

  const first = await world.purchase.publishComplete(jobId, world.completePacket);
  assert.equal(first.ok, false);
  assert.equal(first.code, 'stopped');
  assert.equal(world.disk.talkRow.closedAt, undefined);
  assert.equal(world.disk.talkRow.terminalCause, 'stopped');
  assert.equal(world.counts.retains, 0);
  assert.equal(world.counts.binds, 0);
  assert.equal(world.counts.sends, 0);

  // Restart from saved state, clear external stop flag: prior unpaid end still forbids complete.
  world.disk.durableStop = false;
  const restarted = world.restart().value;
  const second = await restarted.publishComplete(jobId, world.completePacket);
  assert.equal(second.ok, false);
  assert.equal(second.code, 'stopped');
  assert.equal(world.disk.talkRow.closedAt, undefined);
  assert.equal(world.counts.sends, 0);
  assert.equal(world.counts.pointerWrites, 0);
});

test('a repeated propose after an ended talk: nothing is sent', async () => {
  const world = createWorld({ terminalCause: 'aborted', stopped: true, now: arrivedAt + 100 });
  const res = await world.purchase.handleRepeatProposal(jobId, 'prop-1', world.completePacket);
  assert.equal(res.ok, true);
  assert.equal(res.value.action, 'evidence-only');
  assert.equal(res.value.sent, false);
  assert.equal(world.counts.sends, 0);
  assert.equal(world.counts.retains, 0);
  assert.equal(world.counts.binds, 0);
  assert.equal(world.disk.talkRow.evidence.length, 1);
  assert.equal(world.disk.talkRow.terminalCause, 'aborted');
  assert.equal(world.disk.talkRow.closedAt, undefined);
});

test('Bind: slow write past B or arrival + T ends unpaid without closedAt or send; updatedAt never suffices', async () => {
  // Tie between arrival + T and B ends with timeout.
  const worldTie = createWorld({ now: arrivedAt + 10, updatedAt: arrivedAt + 10 });
  worldTie.hooks.onAfterVerifyFinal = async () => { worldTie.disk.now = B + 1; };
  const tie = await worldTie.purchase.publishComplete(jobId, worldTie.completePacket);
  assert.equal(tie.ok, false);
  assert.equal(tie.code, 'timeout');
  assert.equal(worldTie.disk.talkRow.closedAt, undefined);
  assert.equal(worldTie.disk.talkRow.terminalCause, 'timeout');
  assert.equal(worldTie.counts.sends, 0);
  assert.equal(worldTie.counts.binds, 0);

  // Strictly earlier B ends with late.
  const worldLateB = createWorld({ now: arrivedAt + 10, updatedAt: arrivedAt + 10 });
  worldLateB.disk.lifeRecord.agreementProposal.arrivedAt = arrivedAt + 1;
  worldLateB.disk.talkRow.arrivals['prop-1'] = arrivedAt + 1;
  worldLateB.hooks.onAfterVerifyFinal = async () => { worldLateB.disk.now = B + 1; };
  const lateB = await worldLateB.purchase.publishComplete(jobId, worldLateB.completePacket);
  assert.equal(lateB.ok, false);
  assert.equal(lateB.code, 'late');
  assert.equal(worldLateB.disk.talkRow.closedAt, undefined);
  assert.equal(worldLateB.disk.talkRow.terminalCause, 'late');
  assert.equal(worldLateB.counts.sends, 0);
  assert.equal(worldLateB.counts.binds, 0);

  const worldContradiction = createWorld({ now: arrivedAt + 10 });
  worldContradiction.disk.talkRow.contradictions = [{ code: 'number_conflict', proofs: [{ a: 1 }, { b: 2 }] }];
  const blocked = await worldContradiction.purchase.publishComplete(jobId, worldContradiction.completePacket);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'channel-failure');
  assert.equal(worldContradiction.disk.talkRow.closedAt, undefined);
  assert.equal(worldContradiction.counts.sends, 0);
});

test('Bind: marks closedAt, creates session record, retains, binds and sends identical complete through B with no pointer', async () => {
  const world = createWorld({ now: arrivedAt + 200 });
  const pub = await world.purchase.publishComplete(jobId, world.completePacket);
  assert.equal(pub.ok, true);
  assert.equal(pub.value.closedAt, arrivedAt + 200);
  assert.equal(pub.value.agreementHash, world.agreementHash);
  assert.equal(pub.value.generation, 1);
  assert.equal(pub.value.sent, true);

  // Session record exists with proposal:null, no session.agreement, no session.agreementHash, no pointer.
  const sess = world.disk.agentSessions.get(jobId);
  assert.equal(sess.proposal, null);
  assert.equal(sess.stage, 'proposed');
  assert.equal('agreement' in sess, false);
  assert.equal('agreementHash' in sess, false);
  assert.equal(world.disk.adoptedSessions.has(jobId), false);
  assert.equal(world.disk.talkRow.purchase, undefined);
  assert.equal(world.disk.capabilityRow.agreementHash, world.agreementHash);
  assert.equal(world.counts.pointerWrites, 0);
  assert.equal(world.counts.sends, 1);
  same(world.counts.sentPackets[0], world.completePacket);

  // Crash/restart after bind and before/after send: exact repeated propose restores retention & binding and resends through B.
  world.disk.agentSessions.clear();
  world.disk.retainedAgreements.clear();
  world.disk.now = B;
  const restarted = world.restart().value;
  const repeat = await restarted.handleRepeatProposal(jobId, 'prop-1', world.completePacket);
  assert.equal(repeat.ok, true);
  assert.equal(repeat.value.sent, true);
  assert.equal(world.disk.agentSessions.has(jobId), true);
  assert.equal(world.disk.retainedAgreements.has(jobId), true);
  assert.equal(world.counts.sends, 2);
  same(world.counts.sentPackets[1], world.completePacket);

  // Mismatched propose or exact repeat after B sends nothing.
  const wrong = await restarted.handleRepeatProposal(jobId, 'prop-other', world.completePacket);
  assert.equal(wrong.value.action, 'evidence-only');
  assert.equal(wrong.value.sent, false);
  world.disk.now = B + 1;
  const afterB = await restarted.handleRepeatProposal(jobId, 'prop-1', world.completePacket);
  assert.equal(afterB.ok, false);
  assert.equal(afterB.code, 'late');
  assert.equal(world.counts.sends, 2);
});

test('Bind: crash between closedAt, retain and bind recovers cleanly on restart', async () => {
  // Crash right after retain (before bind and send).
  const world = createWorld({ now: arrivedAt + 150 });
  world.hooks.onAfterRetain = async () => { throw new Error('simulated crash'); };
  await assert.rejects(() => world.purchase.publishComplete(jobId, world.completePacket), /simulated crash/);
  assert.equal(world.disk.talkRow.closedAt, arrivedAt + 150);
  assert.equal(world.disk.capabilityRow.agreementHash, null);
  assert.equal(world.counts.sends, 0);

  // Restart with cleared in-memory agent cache: retains, binds, sends complete.
  world.hooks.onAfterRetain = null;
  world.disk.agentSessions.clear();
  world.disk.retainedAgreements.clear();
  const restarted = world.restart().value;
  const res = await restarted.publishComplete(jobId, world.completePacket);
  assert.equal(res.ok, true);
  assert.equal(world.disk.capabilityRow.agreementHash, world.agreementHash);
  assert.equal(world.counts.sends, 1);
  assert.equal(world.disk.talkRow.purchase, undefined);
});

test('Transfer: real purchaseDeal refuses invalid requests, stops, missing closedAt and bad final without pointer', async () => {
  const world = createWorld({ now: arrivedAt + 100 });
  await world.purchase.publishComplete(jobId, world.completePacket);
  world.disk.now = B + 20 * 60_000;

  const badRequests = [
    world.makeRequest({ agreementHash: '1'.repeat(64) }),
    world.makeRequest({ sessionId: 'wrong-session' }),
    world.makeRequest({ generation: 2 }),
    world.makeRequest({ body: { jobId, extra: true } }),
    world.makeRequest({ authenticated: false }),
  ];
  for (const req of badRequests) {
    const res = await world.purchase.adoptOnCommitmentRequest(jobId, req);
    assert.equal(res.ok, false);
    assert.equal(world.disk.talkRow.purchase, undefined);
  }

  // Stop during async resolve blocks swap.
  world.hooks.onResolve = async () => { world.disk.durableStop = true; return null; };
  const stopped = await world.purchase.adoptOnCommitmentRequest(jobId, world.makeRequest());
  assert.equal(stopped.ok, false);
  assert.equal(stopped.code, 'stopped');
  assert.equal(world.disk.talkRow.purchase, undefined);
  assert.equal(world.counts.releases, 0);
  world.hooks.onResolve = null;
  world.disk.durableStop = false;

  // Missing closedAt refuses.
  const unmarked = createWorld({ now: B + 20 * 60_000, boundHash: world.agreementHash, boundGeneration: 1 });
  assert.equal((await unmarked.purchase.adoptOnCommitmentRequest(jobId, unmarked.makeRequest())).code, 'not_closed');
  assert.equal(unmarked.disk.talkRow.purchase, undefined);
});

const laterInput = {
  contradictions: [{ code: 'number_conflict', proofs: [{ sequence: 3 }, { sequence: 3 }] }],
  heldAbort: { kind: 'turn', packetId: 'peer-stop' },
  stopped: true,
};

test('Transfer: a contradiction, held abort or talk stop saved after closedAt is evidence only', async () => {
  for (const names of [['contradictions'], ['heldAbort'], ['stopped'], Object.keys(laterInput)]) {
    const label = names.join(',');
    const world = createWorld({ now: arrivedAt + 100 });
    assert.equal((await world.purchase.publishComplete(jobId, world.completePacket)).ok, true);
    for (const name of names) world.disk.talkRow[name] = laterInput[name];

    const repeat = await world.purchase.handleRepeatProposal(jobId, 'prop-1', world.completePacket);
    assert.equal(repeat.value?.sent, true, label + ' ' + repeat.code);
    assert.equal(world.counts.sends, 2, label);

    world.disk.now = B + 20 * 60_000;
    const adopted = await world.purchase.adoptOnCommitmentRequest(jobId, world.makeRequest());
    assert.equal(adopted.ok, true, label + ' ' + adopted.code);
    assert.equal(adopted.value.replayed, false, label);
    assert.deepEqual(world.disk.talkRow.purchase, { operationId: jobId, jobId, agreementHash: world.agreementHash }, label);
    const replay = await world.restart().value.adoptOnCommitmentRequest(jobId, world.makeRequest());
    assert.equal(replay.value?.replayed, true, label);
    assert.deepEqual([world.counts.pointerWrites, world.counts.releases, world.counts.adoptedSaves], [1, 1, 1], label);
    for (const name of names) assert.deepEqual(world.disk.talkRow[name], laterInput[name], label);
  }
});

test('Transfer: later evidence changes no other refusal and input before closedAt still ends the talk', async () => {
  for (const [code, change, saved = false] of [
    ['stopped', world => { world.disk.durableStop = true; }],
    ['stopped', world => { world.disk.purchaseStop = true; }],
    ['store', world => { world.disk.durableStop = undefined; }],
    ['denied', world => { world.disk.talkAllowed = false; }],
    ['denied', world => { world.disk.authorized = false; }],
    ['late', world => { world.disk.now = B + SELLER_CUTOFF_MS + 1; }],
    ['channel-failure', world => { world.disk.lifeRecord.failure = { class: 'invalid' }; }, true],
    ['channel-failure', world => { world.disk.talkRow.contradiction = { code: 'number_conflict' }; }, true],
    ['late', world => { world.disk.talkRow.terminalCause = 'late'; }, true],
  ]) {
    const world = createWorld({ now: arrivedAt + 100 });
    await world.purchase.publishComplete(jobId, world.completePacket);
    Object.assign(world.disk.talkRow, laterInput);
    world.disk.now = B + 20 * 60_000;
    change(world);
    if (saved) assert.equal((await world.purchase.publishComplete(jobId, world.completePacket)).code, code, String(change));
    const refused = await world.purchase.adoptOnCommitmentRequest(jobId, world.makeRequest());
    assert.equal(refused.ok, false, String(change));
    assert.equal(refused.code, code, String(change));
    assert.equal(world.disk.talkRow.purchase, undefined, String(change));
  }
  for (const [name, code] of [['contradictions', 'channel-failure'], ['heldAbort', 'aborted'], ['stopped', 'stopped']]) {
    const world = createWorld({ now: arrivedAt + 100 });
    world.disk.talkRow[name] = laterInput[name];
    assert.equal(hasRequiredPublishState(world.disk.talkRow, world.disk.lifeRecord).code, code);
    assert.equal((await world.purchase.publishComplete(jobId, world.completePacket)).code, code);
    assert.equal(world.disk.talkRow.terminalCause, code);
    assert.equal(world.disk.talkRow.closedAt, undefined);
    assert.equal(world.counts.sends, 0);
  }
});

test('Transfer: adopts at B + 20 min and exactly B + 21 min with resolve.live false and frees place once', async () => {
  for (const offset of [20 * 60_000, SELLER_CUTOFF_MS]) {
    const world = createWorld({ now: arrivedAt + 100 });
    await world.purchase.publishComplete(jobId, world.completePacket);
    world.disk.now = B + offset;
    const adopted = await world.purchase.adoptOnCommitmentRequest(jobId, world.makeRequest());
    assert.equal(adopted.ok, true);
    assert.equal(adopted.value.replayed, false);
    assert.deepEqual(world.disk.talkRow.purchase, { operationId: jobId, jobId, agreementHash: world.agreementHash });
    assert.equal(world.counts.pointerWrites, 1);
    assert.equal(world.counts.releases, 1);
    const saved = world.disk.adoptedSessions.get(jobId);
    assert.equal(saved.agreementHash, world.agreementHash);
    assert.equal(saved.price.amountOs, '2300000000');
    assert.equal(saved.payee, addressForClaim(world.session.seller.primaryClaim));
    assert.equal(saved.valuesDigest, valuesDigest);
    assert.equal('agreement' in saved, false);

    // Exact replay does not swap or release a second time.
    const replay = await world.restart().value.adoptOnCommitmentRequest(jobId, world.makeRequest());
    assert.equal(replay.ok, true);
    assert.equal(replay.value.replayed, true);
    assert.equal(world.counts.pointerWrites, 1);
    assert.equal(world.counts.releases, 1);
  }
});

test('the first commitment request one millisecond after B + 21 min: the job is closed unpaid and its place is freed exactly once', async () => {
  const world = createWorld({ now: arrivedAt + 100 });
  await world.purchase.publishComplete(jobId, world.completePacket);
  world.disk.now = B + SELLER_CUTOFF_MS + 1;

  const first = await world.purchase.adoptOnCommitmentRequest(jobId, world.makeRequest());
  assert.equal(first.ok, false);
  assert.equal(first.code, 'late');
  assert.equal(world.disk.talkRow.purchase, undefined);
  assert.equal(world.disk.talkRow.terminalCause, 'late');
  assert.equal(world.counts.pointerWrites, 0);
  assert.equal(world.counts.releases, 1);
  assert.equal(world.disk.adoptedSessions.has(jobId), false);

  // Restart and repeat late request + closeExpired: place is still freed exactly once.
  const restarted = world.restart().value;
  const second = await restarted.adoptOnCommitmentRequest(jobId, world.makeRequest());
  assert.equal(second.ok, false);
  assert.equal(second.code, 'late');
  const third = await restarted.closeExpired(jobId);
  assert.equal(third.ok, true);
  assert.equal(world.counts.releases, 1);
  assert.equal(world.counts.pointerWrites, 0);
});

test('Transfer: crash after pointer swap recovers release and adoption save without a second swap; purchase Stop covers interruption', async () => {
  // Crash after pointer write, before releasePlace and saveAdoptedSession.
  const world = createWorld({ now: arrivedAt + 100 });
  await world.purchase.publishComplete(jobId, world.completePacket);
  world.disk.now = B + 20 * 60_000;
  world.hooks.onReleasePlace = async () => { throw new Error('crash before release'); };
  await assert.rejects(() => world.purchase.adoptOnCommitmentRequest(jobId, world.makeRequest()), /crash before release/);
  assert.deepEqual(world.disk.talkRow.purchase, { operationId: jobId, jobId, agreementHash: world.agreementHash });
  assert.equal(world.counts.pointerWrites, 1);
  assert.equal(world.disk.adoptedSessions.has(jobId), false);

  // Restart with purchase Stop set: frees place once, refuses adoption save, keeps pointer intact.
  world.hooks.onReleasePlace = null;
  world.counts.releases = 0;
  world.disk.purchaseStop = true;
  const restarted = world.restart().value;
  const stopped = await restarted.adoptOnCommitmentRequest(jobId, world.makeRequest());
  assert.equal(stopped.ok, false);
  assert.equal(stopped.code, 'stopped');
  assert.equal(world.counts.pointerWrites, 1);
  assert.equal(world.counts.releases, 1);
  assert.equal(world.disk.adoptedSessions.has(jobId), false);

  // Restart after purchase Stop clears: finishes adoption save without a second swap or second release.
  world.disk.purchaseStop = false;
  const finished = await world.restart().value.adoptOnCommitmentRequest(jobId, world.makeRequest());
  assert.equal(finished.ok, true);
  assert.equal(finished.value.replayed, false);
  assert.equal(world.counts.pointerWrites, 1);
  assert.equal(world.counts.releases, 1);
  assert.equal(world.disk.adoptedSessions.get(jobId).agreementHash, world.agreementHash);
});

test('Transfer: uncertain inspect holds expiry without closing or freeing the place', async () => {
  const world = createWorld({ now: arrivedAt + 100 });
  await world.purchase.publishComplete(jobId, world.completePacket);
  world.disk.now = B + SELLER_CUTOFF_MS + 1;
  world.disk.inspectResult = { ok: true, value: { noIssue: false, openAttempt: false, commitmentWork: true, payment: false } };

  const held = await world.purchase.closeExpired(jobId);
  assert.equal(held.ok, false);
  assert.equal(held.code, 'uncertain');
  assert.equal(world.disk.talkRow.terminalCause, undefined);
  assert.equal(world.counts.releases, 0);
});

test('expiry needs separate negative proof for commitment work and payment even with no issue or open attempt', async () => {
  const world = createWorld({ now: B + 1 });
  for (const field of ['commitmentWork', 'payment']) {
    for (const value of [true, undefined]) {
      world.disk.inspectResult.value[field] = value;
      assert.deepEqual(await world.purchase.closeExpired(jobId), { ok: false, code: 'uncertain' });
      assert.equal(world.disk.talkRow.terminalCause, undefined);
      assert.equal(world.counts.releases, 0);
    }
    world.disk.inspectResult.value[field] = false;
  }
});

test('closeExpired keeps live unclosed talks open through B and closes only after B', async () => {
  const world = createWorld({ now: B - 60_000 });
  const early = await world.purchase.closeExpired(jobId);
  assert.deepEqual(early, { ok: false, code: 'not_expired' });
  assert.equal(world.disk.talkRow.terminalCause, undefined);
  assert.equal(world.counts.releases, 0);
  world.disk.now = B;
  assert.equal((await world.purchase.closeExpired(jobId)).code, 'not_expired');
  world.disk.now = B + 1;
  const closed = await world.purchase.closeExpired(jobId);
  assert.equal(closed.ok, true);
  assert.equal(closed.value.terminalCause, 'late');
  assert.equal(world.counts.releases, 1);
  const ovf = createWorld({ now: Number.MAX_SAFE_INTEGER, closedAt: arrivedAt + 100 });
  ovf.disk.talkRow.B = Number.MAX_SAFE_INTEGER - 1;
  assert.equal((await ovf.purchase.closeExpired(jobId)).code, 'invalid');
});

test('publishComplete and handleRepeatProposal require a matching complete packet', async () => {
  const world = createWorld({ now: arrivedAt + 100 });
  const badKind = { ...world.completePacket, kind: 'other' };
  const badChannel = { ...world.completePacket, channelId: 'f'.repeat(64) };
  const badAgree = { ...world.completePacket, agreement: { ...world.agreement, jobId: '01' + 'B'.repeat(24) } };
  for (const pkt of [badKind, badChannel, badAgree]) {
    assert.deepEqual(await world.purchase.publishComplete(jobId, pkt), { ok: false, code: 'agreement' });
  }
  assert.equal(world.disk.talkRow.closedAt, undefined);
  assert.equal(world.counts.sends, 0);
  assert.equal((await world.purchase.publishComplete(jobId, world.completePacket)).ok, true);
  assert.deepEqual(await world.purchase.handleRepeatProposal(jobId, 'prop-1', undefined), { ok: false, code: 'invalid' });
  assert.equal(world.counts.sends, 1);
});

test('publishLocked reloads state after verifyFinal and reports saveTalk failures', async () => {
  const world = createWorld({ now: arrivedAt + 100 });
  world.hooks.onAfterVerifyFinal = async () => {
    world.disk.lifeRecord.failure = { code: 'peer_fault' };
    world.disk.lifeRecord.revision += 1;
  };
  const failed = await world.purchase.publishComplete(jobId, world.completePacket);
  assert.deepEqual(failed, { ok: false, code: 'channel-failure' });
  assert.equal(world.disk.talkRow.closedAt, undefined);
  assert.equal(world.disk.talkRow.terminalCause, 'channel-failure');
  assert.equal(world.counts.sends, 0);

  const wCas = createWorld({ now: arrivedAt + 100 });
  wCas.hooks.onAfterVerifyFinal = async () => { wCas.disk.talkRow.contradictions = [{ code: 'dup' }]; };
  wCas.hooks.onCas = async next => (next.terminalCause ? { status: 'conflict' } : null);
  assert.deepEqual(await wCas.purchase.publishComplete(jobId, wCas.completePacket), { ok: false, code: 'store' });
  assert.equal(wCas.disk.talkRow.closedAt, undefined);

  const wStopErr = createWorld({ now: arrivedAt + 100, closedAt: arrivedAt + 100 });
  const stopHost = { ...wStopErr.makeHost(), readStop: async () => { throw new Error('unreadable'); } };
  assert.deepEqual(await createTalkPurchase(stopHost).value.publishComplete(jobId, wStopErr.completePacket), { ok: false, code: 'store' });
});

test('adoptOnCommitmentRequest guards seller B cutoff, resolve rechecks, scope and saved request', async () => {
  const wScope = createWorld({ now: arrivedAt + 100 });
  wScope.disk.talkRow.binding.scope = { tag: 'orig' };
  await wScope.purchase.publishComplete(jobId, wScope.completePacket);
  wScope.disk.now = B + 1000;
  assert.equal((await wScope.purchase.adoptOnCommitmentRequest(jobId, wScope.makeRequest())).code, 'changed');
  assert.equal((await wScope.purchase.adoptOnCommitmentRequest(jobId, wScope.makeRequest({ scope: { tag: 'alt' } }))).code, 'changed');
  assert.equal(wScope.counts.pointerWrites, 0);
  const okScope = await wScope.purchase.adoptOnCommitmentRequest(jobId, wScope.makeRequest({ scope: { tag: 'orig' } }));
  assert.equal(okScope.ok, true);
  assert.deepEqual(wScope.disk.talkRow.commitmentRequest, {
    agreementHash: wScope.agreementHash, sessionId, generation: 1, contextScopeHash,
    admittedAt: B + 1000, scope: { tag: 'orig' },
  });

  const wLateEnd = createWorld({ now: arrivedAt + 100 });
  await wLateEnd.purchase.publishComplete(jobId, wLateEnd.completePacket);
  wLateEnd.disk.ends.session = sessionEnd + 60_000;
  wLateEnd.disk.now = B + SELLER_CUTOFF_MS;
  assert.equal((await wLateEnd.purchase.adoptOnCommitmentRequest(jobId, wLateEnd.makeRequest())).code, 'changed');
  assert.equal(wLateEnd.counts.pointerWrites, 0);

  const wMut = createWorld({ now: arrivedAt + 100 });
  await wMut.purchase.publishComplete(jobId, wMut.completePacket);
  wMut.disk.now = B + 1000;
  wMut.hooks.onResolve = async () => { wMut.disk.ends.delegation = wMut.agreement.terms.deadline; return null; };
  assert.equal((await wMut.purchase.adoptOnCommitmentRequest(jobId, wMut.makeRequest())).code, 'agreement');
  assert.equal(wMut.counts.pointerWrites, 0);

  const wReplay = createWorld({ now: arrivedAt + 100 });
  await wReplay.purchase.publishComplete(jobId, wReplay.completePacket);
  wReplay.disk.talkRow.purchase = { operationId: jobId, jobId, agreementHash: wReplay.agreementHash };
  wReplay.hooks.onResolve = async () => ({ ok: false, code: 'agreement' });
  assert.equal((await wReplay.purchase.adoptOnCommitmentRequest(jobId, wReplay.makeRequest())).code, 'agreement');
  assert.equal(wReplay.counts.releases, 1);
  assert.equal(wReplay.disk.talkRow.placeReleased, true);

  const wDirect = createWorld({ now: arrivedAt + 100 });
  let seenHost;
  const host = wDirect.makeHost();
  const baseDirect = host.directAgreement;
  host.directAgreement = async (h, ...rest) => { seenHost = h; return baseDirect(h, ...rest); };
  await createTalkPurchase(host).value.publishComplete(jobId, wDirect.completePacket);
  assert.equal(seenHost.role, 'seller');
  assert.equal('compareAndSwap' in seenHost.talk, false);
  assert.equal('withJob' in seenHost.talk, false);
});

test('adoptOnCommitmentRequest returns non-late cutoff errors without closing expired', async () => {
  const world = createWorld({ now: arrivedAt + 100 });
  await world.purchase.publishComplete(jobId, world.completePacket);
  world.disk.talkRow.B = Number.MAX_SAFE_INTEGER - 1;
  const res = await world.purchase.adoptOnCommitmentRequest(jobId, world.makeRequest());
  assert.equal(res.code, 'invalid');
  assert.equal(world.disk.talkRow.terminalCause, undefined);
});

test('publishComplete then run out then closeExpired preserves closedAt for recoverTalkJob', async () => {
  for (const stopped of [false, true]) {
    const world = createWorld({ now: arrivedAt + 100 });
    const pub = await world.purchase.publishComplete(jobId, world.completePacket);
    assert.equal(pub.ok, true);
    const closedAt = pub.value.closedAt;
    if (stopped) world.disk.talkRow.stopped = true;
    world.disk.now = B + SELLER_CUTOFF_MS + 1;

    const closed = await world.purchase.closeExpired(jobId);
    const expectedCause = 'late';
    assert.deepEqual(closed, { ok: true, value: { terminalCause: expectedCause, closedUnpaid: true } });
    assert.equal(world.disk.talkRow.closedAt, closedAt);
    assert.equal(world.disk.talkRow.terminalCause, expectedCause);
    assert.equal(world.disk.talkRow.purchase, undefined);
    assert.equal(world.counts.releases, 1);

    const recovered = await recoverTalkJob(world.makeHost(), jobId);
    assert.deepEqual(recovered, {
      ok: true,
      value: {
        action: 'ended', stage: 'ended', terminalCause: expectedCause,
        closedAt, allowComplete: false, sent: false,
      },
    });
  }
});

test('adoptOnCommitmentRequest rechecks session, delegation and command expiry after final stop awaits', async () => {
  const expAt = B + 1_000_000;
  for (const kind of ['delegation-clock', 'command-clock', 'delegation-shortened']) {
    const world = createWorld({
      now: arrivedAt + 100,
      ends: {
        session: sessionEnd,
        delegation: kind === 'command-clock' ? sessionEnd : expAt,
        command: kind === 'delegation-clock' ? sessionEnd : expAt,
      },
    });
    await world.purchase.publishComplete(jobId, world.completePacket);
    world.disk.now = expAt - 1;
    let stopReads = 0;
    let purchaseStopReads = 0;
    const baseHost = world.makeHost();
    const host = {
      ...baseHost,
      readStop: async () => {
        stopReads += 1;
        if (kind === 'delegation-clock' && stopReads === 3) world.disk.now = expAt;
        if (kind === 'delegation-shortened' && stopReads === 3) world.disk.ends.delegation = expAt - 2;
        return world.disk.durableStop;
      },
      readPurchaseStop: async () => {
        purchaseStopReads += 1;
        if (kind === 'command-clock' && purchaseStopReads === 2) world.disk.now = expAt;
        return world.disk.purchaseStop;
      },
    };
    const res = await createTalkPurchase(host).value.adoptOnCommitmentRequest(jobId, world.makeRequest());
    assert.deepEqual(res, { ok: false, code: 'expired' }, kind);
    assert.equal(world.counts.pointerWrites, 0, kind);
    assert.equal(world.counts.releases, 0, kind);
    assert.equal(world.disk.talkRow.terminalCause, undefined, kind);
    assert.equal(world.disk.talkRow.purchase, undefined, kind);
  }

  // 1 ms before expiry still passes.
  const okWorld = createWorld({
    now: arrivedAt + 100,
    ends: { session: sessionEnd, delegation: expAt, command: expAt },
  });
  await okWorld.purchase.publishComplete(jobId, okWorld.completePacket);
  okWorld.disk.now = expAt - 1;
  const okRes = await okWorld.purchase.adoptOnCommitmentRequest(jobId, okWorld.makeRequest());
  assert.equal(okRes.ok, true);
  assert.equal(okWorld.counts.pointerWrites, 1);

  // Past both cutoff and expiry: late takes precedence and closes unpaid.
  const lateWorld = createWorld({
    now: arrivedAt + 100,
    ends: { session: sessionEnd, delegation: B + SELLER_CUTOFF_MS + 1, command: sessionEnd },
  });
  await lateWorld.purchase.publishComplete(jobId, lateWorld.completePacket);
  lateWorld.disk.now = B + SELLER_CUTOFF_MS;
  let lateStopReads = 0;
  const lateBase = lateWorld.makeHost();
  const lateHost = {
    ...lateBase,
    readStop: async () => {
      lateStopReads += 1;
      if (lateStopReads === 3) lateWorld.disk.now = B + SELLER_CUTOFF_MS + 1;
      return lateWorld.disk.durableStop;
    },
  };
  const lateRes = await createTalkPurchase(lateHost).value.adoptOnCommitmentRequest(jobId, lateWorld.makeRequest());
  assert.deepEqual(lateRes, { ok: false, code: 'late' });
  assert.equal(lateWorld.counts.pointerWrites, 0);
  assert.equal(lateWorld.disk.talkRow.terminalCause, 'late');
});

test('publishLocked does not write blocker onto a row closed out-of-lock during verifyFinal', async () => {
  const world = createWorld({ now: arrivedAt + 100 });
  world.hooks.onAfterVerifyFinal = async () => {
    world.disk.talkRow.closedAt = arrivedAt + 50;
    world.disk.talkRow.contradictions = [{ code: 'dup' }];
    world.disk.talkRow.revision += 1;
  };
  const res = await world.purchase.publishComplete(jobId, world.completePacket);
  assert.deepEqual(res, { ok: false, code: 'changed' });
  assert.equal(world.disk.talkRow.closedAt, arrivedAt + 50);
  assert.equal(world.disk.talkRow.terminalCause, undefined);
  assert.equal(world.disk.talkRow.stopped, false);
  assert.equal(world.counts.sends, 0);
});

test('non-canonical packet agreement or request scope refuses without throwing', async () => {
  const world = createWorld({ now: arrivedAt + 100 });
  assert.deepEqual(
    await world.purchase.publishComplete(jobId, { ...world.completePacket, agreement: undefined }),
    { ok: false, code: 'agreement' },
  );
  assert.equal(world.counts.sends, 0);

  world.disk.talkRow.binding.scope = { tag: 'orig' };
  await world.purchase.publishComplete(jobId, world.completePacket);
  world.disk.now = B + 1000;
  const badScope = { tag: NaN };
  assert.deepEqual(
    validateCommitmentRequest(world.makeRequest({ scope: badScope }), jobId, {
      boundHash: world.agreementHash, sessionId, generation: 1, contextScopeHash, scope: { tag: 'orig' },
    }),
    { ok: false, code: 'changed' },
  );
  assert.deepEqual(
    await world.purchase.adoptOnCommitmentRequest(jobId, world.makeRequest({ scope: badScope })),
    { ok: false, code: 'changed' },
  );
  assert.equal(world.counts.pointerWrites, 0);
});

test('a talk stop recorded after closure preserves the purchase expiry cause', async () => {
  for (const closedAt of [undefined, arrivedAt + 100]) {
    const world = createWorld({ now: arrivedAt + 200, closedAt });
    world.disk.talkRow.stopped = true;
    world.disk.now = B + (closedAt ? SELLER_CUTOFF_MS : 0);
    const purchase = world.restart().value;
    assert.equal((await purchase.closeExpired(jobId)).code, 'not_expired');
    world.disk.now++;
    assert.equal((await purchase.closeExpired(jobId)).value.terminalCause, closedAt ? 'late' : 'stopped');
    assert.equal(world.disk.talkRow.closedAt, closedAt);
    assert.equal(world.counts.releases, 1);
  }
});

test('Publication checks staged collisions with processed turns and the outbox through the talk end', async () => {
  for (const source of ['processed', 'order', 'outbox']) {
    for (const verifiedAt of [B, B + 1, undefined, 'unknown']) {
      const w = createWorld({ now: arrivedAt + 100 });
      const { talkRow: row, lifeRecord: record } = w.disk;
      record.agreementProposal.arrivedAt = arrivedAt + 1;
      const turn = (sender, type) => {
        const unsigned = { sequence: 2, channelId: row.channelId, sender, type };
        const message = Buffer.from(JSON.stringify({ ...unsigned, signature: { signer: sender } })).toString('base64url');
        return { packet: { kind: 'turn', message }, messageHash: sha256Hex(canonicalize(unsigned)) };
      };
      const peer = turn(row.binding.buyer, 'offer');
      const own = turn(row.binding.seller, 'counter');
      if (source === 'outbox') record.outbox = [{ state: 'pending', packet: own.packet }];
      else row.processedMessages = [{ sequence: source === 'order' ? 3 : 2, messageHash: own.messageHash }];
      row.first = { [peer.messageHash]: { verifiedAt } };
      w.hooks.onAfterVerifyFinal = () => { row.staged = [peer.packet]; };
      const host = { ...w.makeHost(), verifyTurn: async () => ({ authenticated: true }) };
      const result = await createTalkPurchase(host).value.publishComplete(jobId, w.completePacket);
      const timely = verifiedAt === B;
      assert.deepEqual(result, { ok: false, code: timely ? 'channel-failure' : 'timeout' });
      const saved = w.disk.talkRow;
      assert.equal(saved.terminalCause, result.code);
      assert.equal(saved.closedAt, undefined);
      assert.equal(w.counts.sends, 0);
      assert.equal(saved.contradictions.length, Number(timely));
      assert.equal(saved.evidence.length, Number(!timely));
      const [proof] = timely ? saved.contradictions : saved.evidence;
      if (!timely) assert.equal(proof.kind, 'late-contradiction');
      assert.equal(proof.code, source === 'order' ? 'order_conflict' : 'number_conflict');
      assert.equal(proof.proofs.length, 2);
      assert.deepEqual(proof.proofs[1].packet, peer.packet);
    }
  }
});

test('A saved late contradiction keeps its timeout before publication', async () => {
  const w = createWorld({ now: arrivedAt + 100 });
  const evidence = [{ kind: 'late-contradiction', code: 'number_conflict', proofs: [{ sequence: 1 }, { sequence: 1 }] }];
  w.disk.talkRow.evidence = evidence;
  const host = { ...w.makeHost(), verifyEndEvidence: async () => ({ blocker: true, cause: 'channel-failure' }) };
  assert.deepEqual(await createTalkPurchase(host).value.publishComplete(jobId, w.completePacket), { ok: false, code: 'timeout' });
  assert.deepEqual(w.disk.talkRow.evidence, evidence);
  assert.deepEqual(w.disk.talkRow.contradictions, []);
  assert.equal(w.counts.sends, 0);
});
