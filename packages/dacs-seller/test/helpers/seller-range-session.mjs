import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalize, contentHash, identityBundleHash, sha256Hex } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS as paths, wireOperationId } from '@kynesyslabs/dacs/wire';
import { buildUnsignedIdentityBundle, DEM_RAIL } from '../../src/dacs/listing.mjs';
import { AGREEMENT_CONTEXT_SOURCE } from '../../src/dacs/agreement-context-consumer.mjs';
import { listingPin } from '../../src/dacs/purchase-protocol.mjs';
import { delegatedCommandRoutes, sellerCapabilityStore } from '../../src/dacs/seller-delegated-capabilities.mjs';
import { createDelegatedCommand } from '../../src/dacs/seller-delegated-command.mjs';
import { createContextCommandRows } from '../../src/dacs/seller-delegated-context.mjs';
import { openDelegatedCustody, sellerSessionStore } from '../../src/dacs/seller-delegated-keys.mjs';
import { sellerRangeScope } from '../../src/dacs/seller-range-scope.mjs';
import { sellerContextScopeHash, sellerStoreInternals } from '../../src/dacs/seller-transport-auth.mjs';
import { createSellerTransportStore } from './bound-transport-store.mjs';
import { admittedSession } from './challenge-api.mjs';
import { seller, stageFields } from './range-listing.mjs';
import { PUBLIC_PROFILE as profile } from './wire-authority-fixture.mjs';

const { listing } = stageFields().at(-1);
const pin = listingPin(listing), range = sellerRangeScope(listing, seller, pin);
const start = listing.validity.notBefore + 60_000, expiresAt = start + 7_200_000;
const address = '34'.repeat(32), buyer = 'did:demos:agent:' + address;
const jobId = '01M5YKPJG0248H248H248H248H';
const identity = { jobId, seller, buyer, listingPin: pin };
const challengeScope = { ...identity, source: AGREEMENT_CONTEXT_SOURCE, wallet: '0x' + address, rail: DEM_RAIL, payee: '0x' + seller.split(':').at(-1) };
const scope = { ...identity, contextScopeHash: sellerContextScopeHash(challengeScope), route: paths.context, agreementHash: null, expiresAt };
const endpoint = 'https://seller.example.invalid';
const claim = 'did:demos:agent:' + '56'.repeat(32);
const hash = value => sha256Hex(canonicalize(value));
const agreement = { jobId, listingRef: pin, derivedFromPattern: 'rfq',
    signatures: [buyer, seller].map((party, index) => ({ party, algorithm: 'ed25519', value: Buffer.alloc(64, index + 1).toString('base64url') })), parties: [{ role: 'buyer', primaryClaim: buyer }, { role: 'seller', primaryClaim: seller }] };
const finalHash = contentHash(agreement);
const begin = '/dacs/v1/sessions/begin';
const sessionInput = (w, name, delegationHash = null) => ({
  seller, buyer, jobId, requestId: name, route: '/dacs/v1/sessions/' + name, bodyHash: hash(name), delegationHash,
  scope, scopeHash: hash(scope), challengeScope, lease: w.lease,
});
const projected = ({ requestId, route, bodyHash }) => ({
  ...identity, contextScopeHash: scope.contextScopeHash, agreementHash: null, method: 'POST', requestId, route, path: route,
  bodyHash, wireBodyHash: null, generation: null,
});

function world(t, fixed = false) {
  const directory = mkdtempSync(join(tmpdir(), 'range-session-'));
  // The host always gives its context route; without an `orderRefusal` its deployment has a proven window.
  const w = { maxStartsPerHour: 12, context: {}, time: start, now: () => w.time, stopped: false, allowed: true, signs: 0, calls: 0 };
  w.open = () => {
    w.store?.close();
    const store = createSellerTransportStore({ path: join(directory, 'store'), now: w.now, delegatedKeys: true });
    store.bind({ seller, listingPin: pin, kind: fixed ? 'fixed' : 'rfq', notAfter: range.notAfter, transportAgreementOf: () => agreement,
      boundAgreementHashOf: () => w.bound }, profile);
    const custody = openDelegatedCustody({ store, seller, listingPin: pin, encryptionKey: new Uint8Array(32).fill(3), now: w.now,
      lockHeld: () => true, stopped: () => false, closing: () => false });
    const { internals, hostLease: lease } = custody;
    Object.assign(w, { store, lease, ...custody, db: internals.db, answers: sellerSessionStore(internals), caps: sellerCapabilityStore(internals) });
  };
  t.after(() => { w.store?.close(); rmSync(directory, { recursive: true, force: true }); });
  w.open();
  w.row = sql => w.db.prepare(sql).get();
  w.lookup = () => w.caps.readCapabilityJob({ jobId, lease: w.lease });
  return w;
}

function saveSession(w, end) {
  w.db.prepare("INSERT INTO seller_delegated_keys VALUES (?, ?, ?, ?, ?, x'00', x'00', 1, 0, ?, 'live', 1)")
    .run(jobId, buyer, seller, canonicalize(pin), claim, end);
  return { claim };
}

function prepare(w, end = expiresAt) {
  const { answers, lease } = w;
  const first = sessionInput(w, 'begin');
  answers.reservePreCapability(first);
  saveSession(w, expiresAt);
  answers.stageBeginAnswer({ seller, requestId: first.requestId, request: { ...projected(first), nonce: null, expiresAt }, claim, expectedRevision: 1, lease });
  w.delegation = { payload: { ...identity, version: '1', kind: 'seller-session-delegation', sessionPublicKey: claim.split(':').at(-1),
    notBefore: start, expiresAt: end, profile }, signature: Buffer.alloc(64, 1).toString('base64url') };
  const delegationHash = answers.delegationDigest(w.delegation);
  const bootstrap = sessionInput(w, 'bootstrap', delegationHash);
  answers.reservePreCapability(bootstrap);
  const issue = answers.bootstrapAnswerOnIssue({ seller, requestId: bootstrap.requestId, requestBase: projected(bootstrap), delegationExpiresAt: end, expectedRevision: 1, lease });
  const result = w.store.challenges.issue(identity, scope.contextScopeHash, { assertStillLive() {} }, issue);
  w.nonce = result.sessionNonce;
  w.internals.transaction(tx => answers.completeAnswerRow({ tx, seller, requestId: bootstrap.requestId, expectedRevision: 2, lease, proofHeader: 'test' }));
  const last = sessionInput(w, 'identity', delegationHash);
  answers.reservePreCapability(last);
  const { bundle } = buildUnsignedIdentityBundle({ address, presentedAt: start, sessionNonce: w.nonce });
  const presentationBytes = Buffer.from(canonicalize(bundle));
  w.presentationHash = sha256Hex(presentationBytes);
  w.mint = (routes = delegatedCommandRoutes(false, 'rfq')) => w.caps.mintCapability({
    store: w.answers, jobId, nonce: w.nonce, presentationHash: w.presentationHash, presentationBytes,
    scope: { ...identity, contextScopeHash: scope.contextScopeHash, expiresAt, allowedRoutes: routes },
    verifiedEndpoint: endpoint, requestId: last.requestId, request: { ...projected(last), nonce: w.nonce, expiresAt: end },
    expectedRevision: 1, lease: w.lease,
  });
  w.accept = () => {
    const ledger = w.store.challenges;
    const input = { jobId, buyer, path: 'context', nonce: w.nonce, presentationHash: w.presentationHash, challengeScopeHash: scope.contextScopeHash };
    const { owner } = ledger.attempt(input), buyerBundleHash = identityBundleHash(bundle);
    const accepted = { buyerBundleHash, buyerBundleText: canonicalize(bundle), admittedAt: start,
      admission: admittedSession({ ...identity, bundle, bundleHash: buyerBundleHash }), firstAdmission: { checkedAt: start, challengeExpiresAt: result.expiresAt } };
    assert.equal(ledger.accept(owner, w.nonce, accepted), true);
    assert.equal(ledger.attempt(input).kind, 'continuation');
    w.record = { ...identity, nonce: w.nonce, presentationHash: w.presentationHash, state: 'settled', contextOutcome: 'success',
      contextScopeHash: sellerContextScopeHash({ ...challengeScope, buyerBundleHash }) };
    w.db.prepare("INSERT INTO kit_context_admissions VALUES (?, ?, ?, 'settled', 1, ?)").run(jobId, buyer, start, canonicalize(w.record));
    w.internals.transaction(() => sellerStoreInternals(w.store).keepPurchaseProfileWithin(jobId, profile));
  };
}

function reserve(w, payload) {
  return w.store.reservationAccounting.reserveAccounted({ payload, keepProfile: profile, route: payload.path,
    operationId: wireOperationId(payload), checked: { reserve: async () => ({ state: 'new' }) } });
}

function commands(w, capability) {
  const agent = { transportAgreementOf: () => agreement, talkAllowed: () => w.allowed, assertSettlementCredit: () => w.onCredit?.() };
  const wire = { binding: { profile }, range, store: w.store, stopped: () => {
    if (w.unreadable) throw new Error('unreadable');
    return w.stopped;
  } };
  const endpointProof = {
    current: () => w.onCurrent?.(),
    signEnvelope({ request, delegation }) {
      if (w.pause === 'prepared') throw new Error('prepared');
      w.atKey?.(request);
      w.signs++;
      return { envelope: { payload: request, signature: 'test', delegation } };
    },
  };
  const rows = createContextCommandRows({ agent, wire, listing, lease: w.lease, sessionStore: w.answers, capabilityStore: w.caps,
    admissionRecord: () => w.record, endpointProof, context: { path: paths.context, challengePath: paths.contextChallenge } });
  const { command } = createDelegatedCommand({ handle: w.internals, hostLease: w.lease, sessions: w.sessions, sessionStore: w.answers,
    capabilities: w.caps, listing: { seller: { publicEndpoint: endpoint } }, now: w.now, endpointProof, rows });
  return ({ route = paths.entry, payload = { jobId }, change = {}, requestId = 'entry' } = {}) => {
    const sent = { capability, requestId, scope: { ...scope, route, ...change }, delegation: w.delegation, body: { route, jobId, payload } };
    const body = { ...sent, bodyHash: hash(sent) };
    return command({ body, rawBody: Buffer.from(canonicalize(body)), agent, wire, signCommandAnswer: () => {
      w.onAnswer?.();
      return 'answer';
    },
      async dispatchSellerCommand({ request, command }) {
        w.onCommand?.(command);
        if (w.pause === 'pending') throw new Error('pending');
        assert.equal(request.payload.agreementHash, w.record.contextScopeHash);
        await reserve(w, request.payload);
        w.calls++;
        w.onDispatch?.();
        return { status: 200, text: canonicalize({ jobId, entry: 'test' }), openedRequest: request };
      } });
  };
}

function entryCommand(w) {
  prepare(w);
  const { capability } = w.mint();
  w.accept();
  return commands(w, capability);
}

export { listing, pin, range, start, expiresAt, buyer, jobId, identity, challengeScope, scope, endpoint, claim, hash, agreement, finalHash,
  begin, sessionInput, world, saveSession, prepare, reserve, commands, entryCommand };
