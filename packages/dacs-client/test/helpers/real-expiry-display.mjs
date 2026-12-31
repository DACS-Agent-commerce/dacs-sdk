import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { contentHash, generateCanonicalJobId, sha256Hex, canonicalize } from '@kynesyslabs/dacs';
import { DACS_SELLER_SESSION_PATHS, TP1_APPROVED_IDENTITY_RECORD, bindTp1Profile } from '@kynesyslabs/dacs/wire';
import { fixtureApproval } from './approval-reader.mjs';
import { setPurchaseAdmission } from './wire-client-fixture.mjs';
import { keepSeller, withSeller } from './seller-stand-in.mjs';
import { openDatabase } from './purchase-integrity-database.mjs';
import { passiveNativeWorld } from './passive-native-world.mjs';
import { requestBoundary } from './request-boundary.mjs';
import { answerDiscovery } from './discovery-connector-loader.mjs';
import { fixtureListing } from '../fixtures/listings.mjs';
import { createEphemeralWallet } from '../fixtures/wallet.mjs';
import { listingPin as pinOf } from '../../src/dacs/purchase-protocol.mjs';
import { TEST_CONNECTION, authorityReader } from '../../../dacs-seller/test/helpers/wire-authority-fixture.mjs';

const { twoSidedBuyer } = await import('./two-sided-buyer.mjs');
const { createProtocolPurchases, OFFLINE_AGREEMENT_PROFILE } = await import('../../src/dacs/protocol-purchases.mjs');
const { createCoordinateStore, createPurchaseOperations, createSourceDemoSellerTransport, createSqlitePurchaseStore } = await import('../../src/index.mjs');
export const { closedReason, expiredChallengeHelp, moneyFacts } = await import('../../src/dacs/purchase-display.mjs');
export const { NO_PAYMENT_REQUEST, releasedUnmarked } = await import('../../src/dacs/unpaid-closing.mjs');

export const CHALLENGE_EXPIRED = "The seller's challenge expired.";
export const START_AGAIN = `${CHALLENGE_EXPIRED} Nothing was paid. Start a new purchase when you are ready.`;
export const CHECK_FIRST = `${CHALLENGE_EXPIRED} The payment or Agreement status is not known yet. Check this purchase before starting again.`;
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

export function moneyInput(operation, history, overrides = {}) {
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
      if (path === '/status') return { status: 200, body: Buffer.from('{"nextStartFreeInMs":0}') };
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

export async function createBuyerWorld(t, { twoSided = false } = {}) {
  setPurchaseAdmission('testnet-tp1');
  t.after(() => setPurchaseAdmission('held'));
  const dir = mkdtempSync(join(tmpdir(), 'TEST-real-expiry-'));
  const file = join(dir, 'state.sqlite');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  let signatures = 0, requests = 0;
  const key = ed25519Key();
  const buyer = { ...key, sign: message => { signatures++; return key.sign(message); } };
  const seller = createEphemeralWallet();
  seller.claim = 'did:demos:agent:' + seller.address.slice(2);
  seller.sign = (message) => seller.signBytes(Buffer.from(message, 'utf8')).toString('base64url');
  let time = START_TIME;
  const now = () => time;
  const advance = (ms) => { time += ms; };
  const binding = await bindTp1Profile({
    record: TP1_APPROVED_IDENTITY_RECORD,
    local: { ...TEST_CONNECTION },
    readAuthority: authorityReader(),
  });
  const profile = binding.profile;
  const source = passiveNativeWorld({ pinVersion: profile.pinVersion, pins: { chainIdentity: profile.chainIdentity } });
  const check = twoSided && twoSidedBuyer({ accountId: ACCOUNT_ID, seller: seller.claim, profile, now });
  const chainIdentity = binding.profile.chainIdentity;
  const admission = { binding, currentLocal: () => ({ ...TEST_CONNECTION }) };
  const session = sessionConnector({ seller, now });
  const connector = { send: request => { requests++; return session.send(request); } };
  const listing = fixtureListing(seller, { now: START_TIME, publicEndpoint: ENDPOINT });
  const listingPin = pinOf(listing);
  answerDiscovery(t, { binding, local: { ...TEST_CONNECTION }, signer: { claim: seller.claim, sign: seller.signBytes }, listingPin, publicEndpoint: ENDPOINT, now });

  const open = () => {
    const db = openDatabase(file, { twoSided });
    const store = createSqlitePurchaseStore();
    const ops = createPurchaseOperations({ db, store, handoffSecret: HANDOFF_SECRET, handoffTtlMs: 86_400_000, now });
    const coordinates = createCoordinateStore({ db, now });
    const chain = { network: 'testnet', pinnedIdentity: chainIdentity, getTransactionFees: async () => 1n };
    const parts = { db, store, ops, chain, journal: source.journal, claimsKey: () => 'TEST-claims' };
    const reader = fixtureApproval({ db, binding, control: { calls: [], change: null } });
    const transport = createSourceDemoSellerTransport({
      authority: 'TEST-real-expiry',
      delegatedCommandsFor: () => ({ endpoint: ENDPOINT, approval: reader }),
      sessionPolicyFor: () => ({ expiresAt: now() + SESSION_TTL_MS }),
      endpointProofFor: unused,
      effectBoundary: requestBoundary(t, admission).boundary,
    });
    const twoSidedVet = check && check.join(parts).twoSidedVet;
    const protocol = withSeller(connector, () => createProtocolPurchases({
      db, ops, coordinates, store, admission, now,
      chain,
      listingVerifier: { verify: async () => ({ transactable: true, checks: [], listing }) },
      service: { kind: 'fixed-text' },
      buyerAccess: { assertWallet() {} },
      dacsProtocol: {
        ...(twoSidedVet ? { twoSidedVet } : {}),
        sellerTransport: transport,
        walletAgreement: { sourceCapability: source.source, journal: source.journal, bridgeFor: () => ({ keepsFeeLimit: () => true }) },
      },
    }));
    if (check) keepSeller(t, connector);
    return { db, ops, protocol, parts, transport };
  };

  let cur = open();
  t.after(() => { try { cur.db.close(); } catch {} });
  cur.db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run(ACCOUNT_ID, 'TEST', ACCOUNT_ID, new Date(now()).toISOString());
  // Every opened store prepares its own terms: those of a closed store can no longer read the buyer's list.
  let prepared;
  const startCheck = async () => {
    await cur.protocol.usePaymentClock(now);
    prepared = await check.prepare(cur.parts, listing);
  };
  if (check) await startCheck();

  // Takes a new order to the seller's challenge and past its expiry, with the presentation signed but not handed in. `ask` asks for the plan, `present` hands the presentation in.
  async function expiredOrder(idx) {
    const jobId = generateCanonicalJobId();
    const order = prepared && prepared(jobId);
    const approvalExpiresAt = new Date(now() + 4 * 60 * 60 * 1000).toISOString();
    const terms = {
      approvalExpiresAt,
      buyer: { ...(order && { accountId: ACCOUNT_ID }), wallet: buyer.address },
      seller: { claim: seller.claim, payee: seller.address },
      listing: listingPin,
      price: { amount: '1', amountOs: '1000000000' },
      rail: 'demos-native:DEM',
      domain: { network: 'testnet', rail: 'demos-native:DEM', mode: 'public-chain-read', chainIdentity },
      network: 'testnet',
      protocol: {
        jobId, profile: OFFLINE_AGREEMENT_PROFILE, sellerAgent: ENDPOINT, wireProfile: profile,
        sellerTransport: cur.transport.declaration, transportBinding: source.source.transportBinding,
        ...order?.terms,
      },
    };
    const { operation } = cur.ops.createIdempotent({
      accountId: ACCOUNT_ID, kind: 'purchase', idempotencyKey: `TEST-${idx}-${jobId}`, request: {},
      status: 'agreement_pending', jobId, terms, termsHash: contentHash(terms), expiresAt: approvalExpiresAt,
      state: { protocol: { stage: 'identity', listing, attempts: [],
        ...(order && { paymentRequest: NO_PAYMENT_REQUEST, ...order.state }) } },
    });
    const op = () => cur.ops.get(ACCOUNT_ID, operation.id);
    if (twoSided) {
      assert.equal(op().terms.protocol.partyCheck, 'two-sided');
      assert.equal(op().state.protocol.paymentRequest, NO_PAYMENT_REQUEST);
    } else {
      assert.equal(releasedUnmarked(op().terms, op().state.protocol), true);
    }
    const begin = await cur.protocol.sessionBeginRequest(op(), buyer.address);
    await cur.protocol.sessionBeginAccept(op(), buyer.sign(begin.message));
    const identity = await cur.protocol.identityRequest(op(), buyer.address);
    const presentation = await cur.protocol.agreementDelegation(op(), buyer.sign(identity.delegation.message));
    const presentationSignature = buyer.sign(presentation.message);
    advance(op().state.protocol.challenge.expiresAt - now());
    return { id: operation.id, ask: () => cur.protocol.planRequest(op(), presentationSignature),
      present: () => cur.protocol.sessionIdentityAccept(op(), presentationSignature) };
  }

  async function runExpiredPurchase(idx) {
    const { id, ask, present } = await expiredOrder(idx);
    // The check of a two-sided order needs the accepted presentation, so its driver presents the identity before it asks for a plan.
    await assert.rejects(twoSided ? present() : ask(), twoSided ? EXPIRED
      : { code: 'context_challenge_expired', message: 'the seller challenge expired before the identity presentation was accepted' });
    return { id, ...read(id) };
  }

  const read = id => ({ row: cur.ops.get(ACCOUNT_ID, id), history: cur.ops.history(id) });
  // The wallet's signatures, the requests to the seller, the wallet's journal and every saved row, to show that a refusal left all of them alone.
  const traces = () => ({ signatures, requests, journal: source.journal.entriesSync(), rows: cur.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all()
    .map(({ name }) => [name, cur.db.prepare(`SELECT * FROM "${name}"`).all()]) });

  async function reopen() {
    cur.db.close();
    cur = open();
    if (check) await startCheck();
  }

  return { expiredOrder, runExpiredPurchase, reopen, read, traces };
}
