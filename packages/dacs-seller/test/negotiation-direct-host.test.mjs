import test from 'node:test';
import assert from 'node:assert/strict';
import {
  contentHash, ed25519Sign, identityBundleHash, privateKeyFromSeed,
  publicKeyFromSeed, rawPublicKey, sha256Hex,
} from '@kynesyslabs/dacs';
import { deriveRfqAgreement, directAgreement as realDirectAgreement } from '@kynesyslabs/dacs/negotiate';
await import('./helpers/kit-guard-fixture.mjs');
const { createTalkPurchase } = await import('../src/dacs/negotiation/purchase.mjs');
const { createTalkCommitment } = await import('../src/dacs/negotiation/commitment.mjs');
const { addressForClaim } = await import('../src/dacs/demos-claims.mjs');

const jobId = '01' + 'C'.repeat(24);
const generatedAt = Date.UTC(2026, 3, 1);
const timeoutMs = 300_000;
const B = generatedAt + timeoutMs + 30_000;
const sessionEnd = B + 1_800_000;
const arrivedAt = generatedAt + 20_000;
const rail = { railId: 'demos-native:DEM', railVersion: 1 };
const pricing = { kind: 'negotiable', bandCenter: { amount: '2.5', currency: 'DEM' }, minPct: 20, maxPct: 12 };
const contextScopeHash = 'c'.repeat(64);
const sessionId = 'sess-direct-host';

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

function buildFixture() {
  const buyer = seeded(11);
  const seller = seeded(22);
  const buyerP = party(buyer.claim, 'stor:buyer');
  const sellerP = party(seller.claim, 'stor:seller');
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
  const listingHash = contentHash(unsigned);
  const listing = {
    ...unsigned,
    signature: {
      algorithm: 'ed25519', signer: seller.claim,
      value: Buffer.from(seller.sign(Buffer.from(`dacs-listing:v1:${listingHash}`, 'utf8'))).toString('base64url'),
    },
  };
  const pin = { listingId: listing.listingId, version: listing.listingVersion, contentHash: listingHash };
  const channelId = sha256Hex('channel');
  const amount = '2.4';
  const lastMessageHash = sha256Hex(JSON.stringify([channelId, '2.1', amount, 'accept', 2]));
  const session = {
    rfqSessionVersion: '1', status: 'accepted', jobId, channelId, listingPin: pin,
    buyer: buyerP.binding, seller: sellerP.binding, pricing, initiator: 'buyer', maxTurns: 4, timeoutMs,
    startedAt: generatedAt - 1000, awaitingSince: generatedAt - 1, expectedSender: buyer.claim,
    turnCount: 2, lastSequence: 3, lastMessageHash,
    standingProposal: { rfqProposalVersion: '1', price: { amount, currency: 'DEM' }, proposer: seller.claim, sequence: 2 },
    agreed: { amount, currency: 'DEM', sequence: 3, messageHash: lastMessageHash },
  };
  const draft = deriveRfqAgreement({
    verifiedListing: { disposition: 'verified', listing, pin },
    buyer: buyerP.input, seller: sellerP.input, selectedRail: rail,
    payoutBindings: [{ railId: rail.railId, phaseIndex: 2, payeeAddress: addressForClaim(seller.claim) }],
    session, generatedAt,
  });
  const draftHash = contentHash({ ...draft });
  const agreement = {
    ...draft,
    signatures: draft.parties.map(({ primaryClaim }) => ({
      party: primaryClaim, algorithm: 'ed25519',
      value: Buffer.from(sha256Hex(primaryClaim + draftHash).repeat(2), 'hex').toString('base64url'),
    })),
  };
  const agreementHash = contentHash({ ...agreement });
  const talkRow = {
    storeVersion: 1, role: 'seller', jobId, revision: 3, lastClock: arrivedAt + 100,
    B, closedAt: arrivedAt + 50, boundHash: agreementHash, boundGeneration: 1,
    binding: { session: { id: sessionId, expiresAt: sessionEnd }, contextScopeHash, scope: { expiresAt: sessionEnd } },
    arrivals: { p1: arrivedAt },
  };
  const lifeRecord = {
    storeVersion: 2, role: 'seller', jobId, revision: 2, updatedAt: arrivedAt + 50,
    session,
    agreementProposal: { packet: { packetId: 'p1' }, arrivedAt },
    agreement: { finalized: agreement },
  };
  const request = {
    authenticated: true, body: { jobId },
    agreementHash, sessionId, generation: 1, contextScopeHash, scope: { expiresAt: sessionEnd }, admittedAt: arrivedAt + 100,
  };
  return { talkRow, lifeRecord, agreement, agreementHash, listing, pin, request };
}

test('createTalkPurchase passes a read-only host accepted by the real directAgreement', async () => {
  const f = buildFixture();
  const seen = [];
  const channelId = 'c'.repeat(64);
  const row = { ...f.talkRow, channelId, purchase: { operationId: jobId, jobId, agreementHash: f.agreementHash } };
  const p2 = createTalkPurchase({
    talk: {
      withJob: (_id, run) => run(),
      load: async () => ({ status: 'ok', record: row }),
      compareAndSwap: async () => { throw new Error('must not write'); },
    },
    lifecycle: { load: async () => ({ status: 'ok', record: f.lifeRecord }) },
    directAgreement: async (directHost, id, op, input) => {
      seen.push(directHost);
      // Use real directAgreement against a missing lifecycle to verify the host shape passes lines 466-468.
      const hostMissing = { ...directHost, lifecycle: { load: async () => ({ status: 'missing' }) } };
      return realDirectAgreement(hostMissing, id, op, input);
    },
    verifyAgreementContribution: async () => ({ ok: true }),
    agent: {
      retainTalkAgreement: async () => ({ ok: true }),
      transportAgreementOf: () => f.agreement,
      saveAdoptedSession: async () => ({ ok: true }),
      readAdoptedSession: async () => null,
    },
    capabilityStore: { readCapabilityJob: () => null, bindDelegatedAgreement: () => null },
    acquireLease: async () => 'lease-1',
    readEnds: () => ({ session: sessionEnd, delegation: sessionEnd, command: sessionEnd }),
    readAcceptedPresentation: () => null,
    readValuesDigest: () => 'd'.repeat(64),
    readAuthority: () => ({}),
    readStop: async () => false,
    readPurchaseStop: async () => false,
    talkAllowed: () => true,
    authorized: () => true,
    verifyFinal: async () => true,
    verifyEndEvidence: async () => ({ blocker: false }),
    verifyTurn: async () => true,
    inspect: async () => ({ ok: true, value: { noIssue: true, openAttempt: false, commitmentWork: false, payment: false } }),
    releasePlace: async () => {},
    sendComplete: async () => ({ ok: true }),
    wall: () => arrivedAt + 100,
    elapsed: () => 0,
    startWall: arrivedAt + 100,
  }).value;

  const res = await p2.publishComplete(jobId, { kind: 'complete', channelId, agreement: f.agreement });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].role, 'seller');
  assert.equal(Object.isFrozen(seen[0]), true);
  assert.equal(Object.isFrozen(seen[0].talk), true);
  assert.equal(typeof seen[0].talk.parseRelay, 'function');
  assert.equal(typeof seen[0].talk.classifyPurchase, 'function');
  assert.equal(typeof seen[0].verifyAgreementContribution, 'function');
  assert.equal('compareAndSwap' in seen[0].talk, false);
  assert.equal('withJob' in seen[0].talk, false);
  // Real directAgreement passed host contract validation (returned 'missing', NOT 'runtime').
  assert.notEqual(res.code, 'runtime');
  assert.equal(res.code, 'missing');
});

test('createTalkCommitment passes a frozen read-only host accepted by real directAgreement and skips talkAllowed on replay', async () => {
  const f = buildFixture();
  for (const postCommitment of [false, true]) {
    const seen = [];
    let talkAllowedCalls = 0;
    const row = { ...f.talkRow, purchase: { operationId: jobId, jobId, agreementHash: f.agreementHash } };
    const commitment = createTalkCommitment({
      talk: {
        withJob: (_id, run) => run(),
        load: async () => ({ status: 'ok', record: row }),
        compareAndSwap: async () => { throw new Error('must not write'); },
      },
      lifecycle: { load: async () => ({ status: 'ok', record: f.lifeRecord }) },
      directAgreement: async (directHost, id, op, input) => {
        seen.push(directHost);
        const hostMissing = { ...directHost, lifecycle: { load: async () => ({ status: 'missing' }) } };
        const result = await realDirectAgreement(hostMissing, id, op, input);
        if (postCommitment) {
          assert.equal(directHost.talkAllowed(jobId), false);
        }
        return result;
      },
      verifyAgreementContribution: async () => ({ ok: true }),
      agent: {
        readAdoptedSession: async () => ({
          agreementHash: f.agreementHash,
          ...(postCommitment ? { commitment: { logicalAddress: 'dacs://c', agreementHash: f.agreementHash } } : {}),
        }),
        saveFinalizedSession: async () => { throw new Error('must not write'); },
      },
      provider: {
        readSource: async () => ({ disposition: 'absent' }),
        verifyAnchorReceipt: async () => false,
        submit: async () => { throw new Error('must not submit'); },
      },
      signBytes: async () => { throw new Error('must not sign'); },
      readListing: () => ({ disposition: 'verified', listing: f.listing, pin: f.pin }),
      readEnds: () => ({ session: sessionEnd, delegation: sessionEnd, command: sessionEnd }),
      readStop: async () => false,
      readPurchaseStop: async () => false,
      talkAllowed: () => { talkAllowedCalls++; return true; },
      readJournal: async () => ({ status: 'absent' }),
      readPublishGates: async () => ({ ok: true }),
      approveWrite: async () => false,
      readCeilings: () => ({ payFeeCeilingOs: '100', anchorFeeCeilingOs: '100' }),
      readNonce: () => 1,
      wall: () => arrivedAt + 100,
      elapsed: () => 0,
      startWall: arrivedAt + 100,
    }).value;

    const res = await commitment.commitTalk(jobId, f.request);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].role, 'seller');
    assert.equal(Object.isFrozen(seen[0]), true);
    assert.equal(Object.isFrozen(seen[0].talk), true);
    assert.equal(typeof seen[0].talk.parseRelay, 'function');
    assert.equal(typeof seen[0].talk.classifyPurchase, 'function');
    assert.equal(typeof seen[0].verifyAgreementContribution, 'function');
    assert.equal(typeof seen[0].nowMs, 'function');
    assert.equal(typeof seen[0].talkAllowed, 'function');
    assert.equal('compareAndSwap' in seen[0].talk, false);
    assert.equal('withJob' in seen[0].talk, false);
    assert.equal('signBytes' in seen[0], false);
    assert.equal('provider' in seen[0], false);
    assert.equal('agent' in seen[0], false);
    assert.notEqual(res.code, 'runtime');
    assert.equal(res.code, 'missing');
    if (postCommitment) assert.equal(talkAllowedCalls, 0);
  }
});
