import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { contentHash, generateCanonicalJobId, sha256Hex, canonicalize } from '@kynesyslabs/dacs';
import { PHASE1_MODULE_VERSIONS, PHASE1_PROFILE_REVISION } from '@kynesyslabs/dacs/ingress/v1';
import { DACS_SELLER_SESSION_PATHS, TP1_APPROVED_IDENTITY_RECORD, TP1_PROFILE_ID, bindTp1Profile } from '@kynesyslabs/dacs/wire';
import { fixtureApproval } from './helpers/approval-reader.mjs';
import { setPurchaseAdmission } from './helpers/wire-client-fixture.mjs';
import { withSeller } from './helpers/seller-stand-in.mjs';
import { openDatabase } from './helpers/purchase-integrity-database.mjs';
import { passiveNativeWorld, IDENTITY } from './helpers/passive-native-world.mjs';
import { requestBoundary } from './helpers/request-boundary.mjs';
import { answerDiscovery } from './helpers/discovery-connector-loader.mjs';
import { fixtureListing } from './fixtures/listings.mjs';
import { createEphemeralWallet } from './fixtures/wallet.mjs';
import { listingPin as pinOf } from '../src/dacs/purchase-protocol.mjs';
import { TEST_CONNECTION, authorityReader } from '../../dacs-seller/test/helpers/wire-authority-fixture.mjs';

const { createOwnListStore, OWN_LIST_TABLE } = await import('../src/host/own-list-store.mjs');
const { AGE_SETTING_TABLE } = await import('../src/host/age-setting-store.mjs');
const { createTwoSidedVet, joinTwoSidedVet } = await import('../src/dacs/two-sided-vet.mjs');
const { createProtocolPurchases, OFFLINE_AGREEMENT_PROFILE } = await import('../src/dacs/protocol-purchases.mjs');
const { createCoordinateStore, createPurchaseOperations, createSourceDemoSellerTransport, createSqlitePurchaseStore } = await import('../src/index.mjs');
const { closedReason, expiredChallengeHelp, moneyFacts } = await import('../src/dacs/purchase-display.mjs');
const { NO_PAYMENT_REQUEST } = await import('../src/dacs/unpaid-closing.mjs');

const CHALLENGE_EXPIRED = "The seller's challenge expired.";
const START_AGAIN = `${CHALLENGE_EXPIRED} Nothing was paid. Start a new purchase when you are ready.`;
const CHECK_FIRST = `${CHALLENGE_EXPIRED} The payment or Agreement status is not known yet. Check this purchase before starting again.`;
const EXPIRED = { code: 'context_challenge_expired', message: START_AGAIN };
const ACCOUNT_ID = 'TEST-buyer';
const HANDOFF_SECRET = 'TEST-real-expiry-'.repeat(3);
const ENDPOINT = 'https://seller.example.invalid';
const SESSION_TTL_MS = 2 * 60 * 60 * 1000;
const CHALLENGE_TTL_MS = 60_000;
const START_TIME = Date.parse('2035-01-01T00:00:00.000Z');
const unused = () => assert.fail('unexpected two-sided port call before presentation');

function ed25519Key() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const raw = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32);
  const address = '0x' + raw.toString('hex');
  const claim = 'did:demos:agent:' + raw.toString('hex');
  const sign = (message) => crypto.sign(null, Buffer.from(message, 'utf8'), privateKey).toString('base64url');
  const signBytes = (bytes) => crypto.sign(null, Buffer.from(bytes), privateKey);
  return { address, claim, sign, signBytes };
}

function moneyInput(operation, history, overrides = {}) {
  return {
    operation,
    history,
    handoff: 'unknown',
    coords: null,
    receipts: {},
    held: false,
    final: false,
    approval: null,
    nonceConsumption: null,
    ...overrides,
  };
}

function sessionConnector({ seller, now }) {
  const nonce = 'c'.repeat(64);
  return {
    async send({ path, body }) {
      const requestBytes = Buffer.from(body);
      const parsed = JSON.parse(requestBytes.toString('utf8'));
      const at = now();
      let payload;
      if (path === DACS_SELLER_SESSION_PATHS.begin) {
        const request = { requestId: parsed.requestId, method: 'POST', path, route: path, bodyHash: sha256Hex(canonicalize(parsed)),
          wireBodyHash: null, jobId: parsed.scope.jobId, buyer: parsed.scope.buyer, seller: parsed.scope.seller,
          listingPin: parsed.scope.listingPin, contextScopeHash: parsed.scope.contextScopeHash, agreementHash: null,
          nonce: null, expiresAt: parsed.scope.expiresAt, generation: null };
        payload = { claim: 'did:demos:agent:' + 'd'.repeat(64), request };
      } else if (path === DACS_SELLER_SESSION_PATHS.bootstrap) {
        const expiresAt = at + CHALLENGE_TTL_MS;
        const request = { requestId: parsed.requestId, method: 'POST', path, route: path, bodyHash: sha256Hex(canonicalize(parsed)),
          wireBodyHash: null, jobId: parsed.scope.jobId, buyer: parsed.scope.buyer, seller: parsed.scope.seller,
          listingPin: parsed.scope.listingPin, contextScopeHash: parsed.scope.contextScopeHash, agreementHash: null,
          nonce, expiresAt, generation: null };
        payload = { sessionNonce: nonce, expiresAt, request };
      } else {
        throw new Error(`unexpected seller request path: ${path}`);
      }
      const bodyBytes = Buffer.from(canonicalize(payload), 'utf8');
      const signed = {
        bodyHash: sha256Hex(bodyBytes), endpoint: ENDPOINT, expiresAt: at + 30_000, issuedAt: at, path,
        requestHash: sha256Hex(requestBytes), requestId: parsed.requestId, seller: seller.claim, status: 200, version: '1',
      };
      const header = canonicalize({ ...signed, signature: seller.sign('dacs-session-answer:v1:' + canonicalize(signed)) });
      return { status: 200, headers: { 'content-type': 'application/json', 'x-dacs-session-answer': header }, body: bodyBytes };
    },
  };
}

async function createBuyerWorld(t, { twoSided = false, sharedSeller, registerDiscovery = true } = {}) {
  setPurchaseAdmission('testnet-tp1');
  t.after(() => setPurchaseAdmission('held'));
  const dir = mkdtempSync(join(tmpdir(), 'TEST-real-expiry-'));
  const file = join(dir, 'state.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const buyer = ed25519Key();
  const seller = sharedSeller ?? createEphemeralWallet();
  if (!sharedSeller) {
    seller.claim = 'did:demos:agent:' + seller.address.slice(2);
    seller.sign = (message) => seller.signBytes(Buffer.from(message, 'utf8')).toString('base64url');
  }
  let time = START_TIME;
  const now = () => time;
  const advance = (ms) => { time += ms; };
  const source = passiveNativeWorld();
  const baseBinding = await bindTp1Profile({
    record: TP1_APPROVED_IDENTITY_RECORD,
    local: { ...TEST_CONNECTION },
    readAuthority: authorityReader(),
  });
  const profile = baseBinding.profile;
  const twoSidedProfile = profile.modules ? profile : { ...profile, revision: PHASE1_PROFILE_REVISION, modules: PHASE1_MODULE_VERSIONS };
  const binding = baseBinding;
  const chainIdentity = binding.profile.chainIdentity;
  const admission = { binding, currentLocal: () => ({ ...TEST_CONNECTION }) };
  const connector = sessionConnector({ seller, now });
  const listing = fixtureListing(seller, { now: START_TIME, publicEndpoint: ENDPOINT });
  const listingPin = pinOf(listing);
  if (registerDiscovery) {
    answerDiscovery(t, { binding, local: { ...TEST_CONNECTION }, signer: { claim: seller.claim, sign: seller.signBytes }, listingPin, publicEndpoint: ENDPOINT, now });
  }

  const open = () => {
    const db = openDatabase(file);
    db.exec(OWN_LIST_TABLE);
    db.exec(AGE_SETTING_TABLE);
    const store = createSqlitePurchaseStore();
    const ops = createPurchaseOperations({ db, store, handoffSecret: HANDOFF_SECRET, handoffTtlMs: 86_400_000, now });
    const coordinates = createCoordinateStore({ db, now });
    const ownList = createOwnListStore({ db, accountId: ACCOUNT_ID });
    const reader = fixtureApproval({ db, binding, control: { calls: [], change: null } });
    const transport = createSourceDemoSellerTransport({
      authority: 'TEST-real-expiry',
      delegatedCommandsFor: () => ({ endpoint: ENDPOINT, approval: reader }),
      sessionPolicyFor: () => ({ expiresAt: now() + SESSION_TTL_MS }),
      endpointProofFor: unused,
      effectBoundary: requestBoundary(t, admission).boundary,
    });
    const twoSidedVet = twoSided ? createTwoSidedVet({
      accountId: ACCOUNT_ID, ownList, currentProfile: twoSidedProfile, releaseProfiles: [twoSidedProfile],
      clock: () => ({ now: now(), uncertainty: 0 }), registry: unused, credentials: { read: unused },
      requirementFor: () => ({ ok: true, value: { required: [], optional: [] } }),
      write: unused, signatures: { verify: unused, resolvePublicKey: unused }, replies: unused, records: { fetch: unused },
    }) : undefined;
    const protocol = withSeller(connector, () => createProtocolPurchases({
      db, ops, coordinates, store, admission, now,
      chain: { network: 'testnet', pinnedIdentity: chainIdentity },
      listingVerifier: { verify: async () => ({ transactable: true, checks: [], listing }) },
      service: { kind: 'fixed-text' },
      buyerAccess: { assertWallet() {} },
      dacsProtocol: {
        ...(twoSidedVet ? { twoSidedVet } : {}),
        sellerTransport: transport,
        walletAgreement: { sourceCapability: source.source, journal: source.journal, bridgeFor: () => ({ keepsFeeLimit: () => true }) },
      },
    }));
    const joined = twoSidedVet ? joinTwoSidedVet(twoSidedVet, {
      db, store, ops, transaction: store.transaction, binding, journal: source.journal,
      claimsKey: () => 'TEST', freeEndedPlans: () => [], now, transport: source.source, assertPurchaseOpen() {},
    }) : null;
    return { db, ops, ownList, protocol, joined, transport };
  };

  let cur = open();
  t.after(() => { try { cur.db.close(); } catch {} });
  cur.db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run(ACCOUNT_ID, 'TEST', ACCOUNT_ID, new Date(now()).toISOString());
  if (twoSided) {
    cur.ownList.add(seller.claim, now());
    await cur.protocol.usePaymentClock(now);
    await cur.joined.usePaymentClock(now);
  }

  async function runExpiredPurchase(idx, extraTerms = null) {
    const jobId = generateCanonicalJobId();
    const extra = twoSided ? await cur.joined.prepareTerms(ACCOUNT_ID, seller.claim) : null;
    const approvalExpiresAt = new Date(now() + 4 * 60 * 60 * 1000).toISOString();
    const terms = {
      approvalExpiresAt,
      buyer: { wallet: buyer.address },
      seller: { claim: seller.claim, payee: seller.address },
      listing: listingPin,
      price: { amount: '1', amountOs: '1000000000' },
      rail: 'demos-native:DEM',
      domain: { network: 'testnet', rail: 'demos-native:DEM', mode: 'public-chain-read', chainIdentity },
      network: 'testnet',
      protocol: {
        jobId, profile: OFFLINE_AGREEMENT_PROFILE, sellerAgent: ENDPOINT, wireProfile: profile,
        sellerTransport: cur.transport.declaration, transportBinding: source.source.transportBinding,
        ...(extra ? extra.terms : {}),
        ...(extraTerms ? extraTerms.terms : {}),
      },
    };
    const { operation } = cur.ops.createIdempotent({
      accountId: ACCOUNT_ID, kind: 'purchase', idempotencyKey: `TEST-${idx}-${jobId}`, request: {},
      status: 'agreement_pending', jobId, terms, termsHash: contentHash(terms), expiresAt: approvalExpiresAt,
      state: { protocol: { stage: 'identity', paymentRequest: NO_PAYMENT_REQUEST, listing, attempts: [], ...(extra ? { session: 'vet-pending', ...extra.forJob(jobId) } : {}), ...(extraTerms ? extraTerms.state : {}) } },
    });
    const op = () => cur.ops.get(ACCOUNT_ID, operation.id);
    const begin = await cur.protocol.sessionBeginRequest(op(), buyer.address);
    await cur.protocol.sessionBeginAccept(op(), buyer.sign(begin.message));
    const identity = await cur.protocol.identityRequest(op(), buyer.address);
    const presentation = await cur.protocol.agreementDelegation(op(), buyer.sign(identity.delegation.message));
    const presentationSignature = buyer.sign(presentation.message);
    advance(op().state.protocol.challenge.expiresAt - now());
    await assert.rejects(cur.protocol.planRequest(op(), presentationSignature), EXPIRED);
    return { id: operation.id, row: op(), history: cur.ops.history(operation.id) };
  }

  async function restart() {
    cur.db.close();
    const ro = new DatabaseSync(file, { readOnly: true });
    try {
      const roOps = createPurchaseOperations({ db: ro, store: createSqlitePurchaseStore(), handoffSecret: HANDOFF_SECRET, handoffTtlMs: 86_400_000, now });
      return (id) => ({ row: roOps.get(ACCOUNT_ID, id), history: roOps.history(id) });
    } finally {
      ro.close();
    }
  }

  async function reopen() {
    cur.db.close();
    cur = open();
    if (twoSided) {
      await cur.protocol.usePaymentClock(now);
      await cur.joined.usePaymentClock(now);
    }
  }

  return { runExpiredPurchase, reopen, read: (id) => ({ row: cur.ops.get(ACCOUNT_ID, id), history: cur.ops.history(id) }), prepareTwoSided: (jobId) => cur.joined.prepareTerms(ACCOUNT_ID, seller.claim).then(t => ({ terms: t.terms, state: { session: 'vet-pending', ...t.forJob(jobId) } })), seller, now };
}

test('real ordinary delegated local expiry yields clear words across repeat, restart and next purchase', async t => {
  const w = await createBuyerWorld(t);
  for (let i = 0; i < 2; i++) {
    const { id, row, history } = await w.runExpiredPurchase(i);
    assert.ok(history.some(e => e.type === 'protocol_seller_session_requested'));
    assert.ok(Number.isSafeInteger(row.state.protocol.revision));
    assert.ok(Number.isSafeInteger(row.state.protocol.progressGeneration));
    assert.equal(expiredChallengeHelp(row), START_AGAIN);
    assert.equal(closedReason(row, history), CHALLENGE_EXPIRED);
    assert.deepEqual(moneyFacts(moneyInput(row, history)), { money: 'clear', ownHash: null, closed: CHALLENGE_EXPIRED });

    for (const badType of ['protocol_unknown_event', 'protocol_identity_presented', 'approved']) {
      const badHistory = [history[0], { seq: 2, type: badType, data: {} }, ...history.slice(1).map(e => ({ ...e, seq: e.seq + 1 }))];
      assert.equal(closedReason(row, badHistory), null);
      assert.equal(moneyFacts(moneyInput(row, badHistory)).money, 'unknown');
    }
    assert.equal(moneyFacts(moneyInput(row, history, { approval: undefined })).money, 'unknown');
    assert.equal(moneyFacts(moneyInput(row, history, { nonceConsumption: undefined })).money, 'unknown');

    await w.reopen();
    const reopened = w.read(id);
    assert.equal(expiredChallengeHelp(reopened.row), START_AGAIN);
    assert.equal(closedReason(reopened.row, reopened.history), CHALLENGE_EXPIRED);
    assert.deepEqual(moneyFacts(moneyInput(reopened.row, reopened.history)), { money: 'clear', ownHash: null, closed: CHALLENGE_EXPIRED });
  }
});

test('real two-sided saved fields from joinTwoSidedVet + real delegated expiry yield clear words and fail closed on unknown fields/events', async t => {
  // Capture real saved row and history from createProtocolPurchases (with revision, progressGeneration, protocol_seller_session_requested)
  // and combine with the real two-sided profile fields produced by joinTwoSidedVet.prepareTerms/forJob (since Phase 1 wire is switched off on TP-1).
  const ordinary = await createBuyerWorld(t);
  const ts = await createBuyerWorld(t, { twoSided: true, sharedSeller: ordinary.seller, registerDiscovery: false });
  for (let i = 0; i < 2; i++) {
    const { id, row: ordRow, history } = await ordinary.runExpiredPurchase(i);
    const extra = await ts.prepareTwoSided(ordRow.terms.protocol.jobId);
    const row = {
      ...ordRow,
      terms: { ...ordRow.terms, protocol: { ...ordRow.terms.protocol, ...extra.terms } },
      state: { ...ordRow.state, protocol: { ...ordRow.state.protocol, ...extra.state } },
    };
    assert.equal(row.terms.protocol.partyCheck, 'two-sided');
    assert.ok(history.some(e => e.type === 'protocol_seller_session_requested'));
    assert.ok(Number.isSafeInteger(row.state.protocol.revision));
    assert.ok(Number.isSafeInteger(row.state.protocol.progressGeneration));
    assert.equal(expiredChallengeHelp(row), START_AGAIN);
    assert.equal(closedReason(row, history), CHALLENGE_EXPIRED);
    assert.deepEqual(moneyFacts(moneyInput(row, history)), { money: 'clear', ownHash: null, closed: CHALLENGE_EXPIRED });

    // Repeat read on the same snapshot.
    assert.equal(expiredChallengeHelp(row), START_AGAIN);
    assert.equal(closedReason(row, history), CHALLENGE_EXPIRED);
    assert.deepEqual(moneyFacts(moneyInput(row, history)), { money: 'clear', ownHash: null, closed: CHALLENGE_EXPIRED });

    // Unknown field, corrupted revision/progressGeneration/sellerSessionFinalAt, or unknown event must still fail closed.
    for (const badPatch of [{ unexpectedField: true }, { recipeSnapshotHash: 'b'.repeat(64) }, { paymentEvidence: {} },
      { revision: -1 }, { revision: '1' }, { progressGeneration: -1 }, { progressGeneration: null },
      { sellerSessionFinalAt: -1 }, { sellerSessionFinalAt: 'bad' }]) {
      const bad = structuredClone(row);
      Object.assign(bad.state.protocol, badPatch);
      assert.equal(expiredChallengeHelp(bad), CHECK_FIRST);
      assert.equal(closedReason(bad, history), null);
      assert.equal(moneyFacts(moneyInput(bad, history)).money, 'unknown');
    }
    for (const badType of ['protocol_unknown_event', 'protocol_identity_presented', 'approved']) {
      const badHistory = [history[0], { seq: 2, type: badType, data: {} }, ...history.slice(1).map(e => ({ ...e, seq: e.seq + 1 }))];
      assert.equal(closedReason(row, badHistory), null);
      assert.equal(moneyFacts(moneyInput(row, badHistory)).money, 'unknown');
    }
    assert.equal(moneyFacts(moneyInput(row, history, { approval: undefined })).money, 'unknown');
    assert.equal(moneyFacts(moneyInput(row, history, { nonceConsumption: undefined })).money, 'unknown');

    // Reopen ordinary store from disk and re-apply the real two-sided fields.
    await ordinary.reopen();
    const reopenedOrd = ordinary.read(id);
    const reopenedRow = {
      ...reopenedOrd.row,
      terms: { ...reopenedOrd.row.terms, protocol: { ...reopenedOrd.row.terms.protocol, ...extra.terms } },
      state: { ...reopenedOrd.row.state, protocol: { ...reopenedOrd.row.state.protocol, ...extra.state } },
    };
    assert.equal(expiredChallengeHelp(reopenedRow), START_AGAIN);
    assert.equal(closedReason(reopenedRow, reopenedOrd.history), CHALLENGE_EXPIRED);
    assert.deepEqual(moneyFacts(moneyInput(reopenedRow, reopenedOrd.history)), { money: 'clear', ownHash: null, closed: CHALLENGE_EXPIRED });
  }
});
