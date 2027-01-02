import assert from 'node:assert/strict';
import nodeCrypto, { webcrypto } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { after } from 'node:test';
import { usePriceTalks } from './helpers/price-talks.mjs';

usePriceTalks();
const {
  canonicalize, compositeVerificationAddress, contentHash, DACS_STANDARD_PIN, identityBundleHash, sha256Hex,
} = await import('@kynesyslabs/dacs');
const { PHASE1_MODULE_VERSIONS, PHASE1_PROFILE_REVISION } = await import('@kynesyslabs/dacs/ingress/v1');
const {
  DACS_SELLER_HTTP_DOMAINS: domains, DACS_SELLER_HTTP_PATHS: paths, TP1_APPROVED_IDENTITY_RECORD,
  bindTp1Profile, wireOperationId,
} = await import('@kynesyslabs/dacs/wire');
const { addressForClaim } = await import('../src/dacs/demos-claims.mjs');
const { buildUnsignedIdentityBundle, DEM_RAIL } = await import('../src/dacs/listing.mjs');
const { createSellerAuthority } = await import('../src/dacs/negotiation/authority.mjs');
const { runEntry: entry, handleEntry } = await import('../src/dacs/negotiation/entry.mjs');
const { createReservationAccounting } = await import('../src/dacs/seller-reservation-accounting.mjs');
const { sellerStoreInternals } = await import('../src/dacs/seller-transport-auth.mjs');
const { SELLER_PROFILE } = await import('../src/dacs/session-admission.mjs');
const { createSellerTransportStore } = await import('./helpers/bound-transport-store.mjs');
const { admittedSession } = await import('./helpers/challenge-api.mjs');
const { buyer, hash, seller, start } = await import('./helpers/negotiation-authority.mjs');
const { initial, jobId, lifecycleRecord } = await import('./helpers/negotiation-store.mjs');
const { FIXTURE_PROFILE: profile, TEST_CONNECTION: local, authorityReader } = await import('./helpers/wire-authority-fixture.mjs');

const relay = { origin: 'wss://shop.example', nodeKey: hash('node'), l2psUid: 'dacs-p2-testnet' };
const marker = n => Buffer.alloc(64, n).toString('base64url');
const encode = value => Buffer.from(canonicalize(value)).toString('base64url');
const signature = Buffer.alloc(64, 3);
const account = addressForClaim(seller).slice(2);
const pin = { base: DACS_STANDARD_PIN, revision: PHASE1_PROFILE_REVISION, modules: PHASE1_MODULE_VERSIONS };
const versions = { ...pin, id: 'dacs-testnet-tp1', chainIdentity: hash('chain'), pinVersion: 'one' };
const localGate = { profile: versions, policyDigest: hash('policy') };
const savedRequest = { bytes: Buffer.from('signed request'), hash: sha256Hex('signed request'), policyDigest: localGate.policyDigest };
const sessionInfo = { job: jobId, parties: { buyer, seller } };
const ok = value => ({ ok: true, value });

function pass(subject, evaluator, bundleHash) {
  const requirement = hash('check');
  const record = { recordVersion: '1', jobId, evaluatedParty: subject, bundleHash, requirementHash: requirement,
    freshness: [], supplementary: [], dealSpecific: [], overallDecision: 'pass', generatedAt: start,
    signature: { algorithm: 'ed25519', signer: evaluator, value: signature.toString('base64url') } };
  const receipt = { anchor: { kind: 'storage-program', locator: compositeVerificationAddress(jobId, subject) },
    contentHash: contentHash(record), signer: evaluator };
  return { for: { session: sessionInfo, subject, evaluator, requirement }, state: 'recorded', record, checked: 'nothing', receipt };
}

let cachedBase = null;
let cachedBinding = null;
let sharedStore = null;
let sharedDir = null;

after(() => {
  sharedStore?.close();
  if (sharedDir) rmSync(sharedDir, { recursive: true, force: true });
});

async function buildLiveState() {
  if (cachedBase) return structuredClone(cachedBase);
  const life = structuredClone(await lifecycleRecord());
  const { authority } = life;
  const { listing, pin: listingPin } = authority.verifiedListing;
  listing.offering.deliverable = { kind: 'storage-program', accessModel: 'public' };
  listing.seller.publicEndpoint = 'https://shop.example';
  listing.acceptedRails = [DEM_RAIL];
  listing.pipeline.splice(1, 2, { kind: 'commit-payee-bound-agreement' },
    { kind: 'pay-dem', parameters: { rail: DEM_RAIL.railId } }, { kind: 'deliver-storage-program' });
  listingPin.contentHash = contentHash(listing);
  const buyerBundleHash = identityBundleHash(authority.buyer.identityBundle);
  const sellerBundleHash = identityBundleHash(authority.seller.identityBundle);
  const mutual = { sellerAboutBuyer: pass(buyer, seller, buyerBundleHash), buyerAboutSeller: pass(seller, buyer, sellerBundleHash) };
  const payee = addressForClaim(seller);
  const contextScopeHash = hash('context');
  const binding = { jobId, role: 'seller', buyer, seller, account, operationId: 'local', item: listing.offering.title,
    buyerBundleHash, sellerBundleHash, listingPin, listingBytes: canonicalize(listing), contextScopeHash,
    wallet: addressForClaim(buyer), session: { id: 'both', expiresAt: start + 7_200_000 }, checkDeadline: start + 7_100_000,
    versions, policyDigest: localGate.policyDigest, requestHash: savedRequest.hash, chain: versions.chainIdentity,
    rail: DEM_RAIL, payee, payFeeCeilingOs: '100' };
  const admission = { jobId, party: buyer, role: 'buyer', pin, admittedAt: start };
  const facts = { jobSaved: true, saved: savedRequest, admission, payment: { started: null, proof: null } };
  const participants = [{ role: 'seller', claim: seller, ...SELLER_PROFILE }, { role: 'buyer', claim: buyer, ...SELLER_PROFILE }];
  const live = { binding, facts, local: localGate, peer: { bytes: savedRequest.bytes }, settled: true, authenticated: true,
    bundlesVerified: true, listingVerified: true, requestVerified: true,
    sessionAdmission: { jobId, buyer, buyerBundleHash, listingPin, disposition: 'admitted', participants },
    liveChain: binding.chain, decision: { job: 'goes-on', mutual, pair: mutual, refusal: null }, revoked: false,
    settingsRevision: 'one', settings: initial().settings, sellerListed: true, otherExecution: false, commitment: false,
    kill: false, shutdown: false, stop: false, purchaseStop: false };
  const row = { ...initial(), jobId, binding, paused: false, stopped: false, settingsRevision: 'one',
    settings: initial().settings, B: binding.session.expiresAt - 1_800_000, lastClock: start, revision: 2,
    signatureSlots: {}, secrets: {} };
  cachedBase = { live, row };
  return structuredClone(cachedBase);
}

function mockCrypto(t, w) {
  const proofs = new Map();
  w.envelope = (payload, delegation = null) => {
    proofs.set(domains.request + canonicalize(payload), marker(1));
    if (delegation) proofs.set(domains.delegation + canonicalize(delegation), marker(2));
    return encode({ payload, signature: marker(1), delegation: delegation ? { payload: delegation, signature: marker(2) } : null });
  };
  const verify = t.mock.method(nodeCrypto, 'verify', (_, bytes, _actor, sig) =>
    proofs.get(Buffer.from(bytes).toString()) === Buffer.from(sig).toString('base64url'));
  syncBuiltinESMExports();
  t.after(() => { verify.mock.restore(); syncBuiltinESMExports(); });
  w.pairs = 0;
  t.mock.method(webcrypto.subtle, 'generateKey', async () => ({ privateKey: ++w.pairs }));
  t.mock.method(webcrypto.subtle, 'exportKey', async (_format, index) => (
    { x: Buffer.alloc(32, index).toString('base64url'), d: Buffer.alloc(32, index + 10).toString('base64url') }
  ));
}

function seedContext(w) {
  const { challenges } = w.store;
  const challengeScopeHash = hash('challenge');
  const { sessionNonce: nonce, expiresAt } = challenges.issue({ buyer, jobId }, challengeScopeHash);
  const { bundle } = buildUnsignedIdentityBundle({ address: buyer.split(':').at(-1), sessionNonce: nonce, presentedAt: start });
  const presentationHash = hash(bundle), buyerBundleHash = identityBundleHash(bundle);
  const { owner } = challenges.attempt({ buyer, jobId, nonce, presentationHash, challengeScopeHash, path: 'context' });
  assert.equal(challenges.accept(owner, nonce, { buyerBundleHash, buyerBundleText: canonicalize(bundle), admittedAt: start,
    admission: admittedSession({ ...w.parties, bundle, bundleHash: buyerBundleHash }),
    firstAdmission: { checkedAt: start, challengeExpiresAt: expiresAt } }), true);
  w.record = { ...w.parties, nonce, presentationHash, contextScopeHash: w.row.binding.contextScopeHash,
    admittedAt: start, rev: 1, state: 'settled', contextOutcome: 'success' };
  const port = sellerStoreInternals(w.store);
  port.transaction(() => {
    port.keepPurchaseProfileWithin(jobId, profile);
    w.db.prepare("INSERT INTO kit_context_admissions VALUES (?, ?, ?, 'settled', 1, ?)").run(jobId, buyer, start, canonicalize(w.record));
  });
}

async function setup(t, { requireDelegation = true, leaseMs = 300_000 } = {}) {
  const { live, row } = await buildLiveState();
  const { listingPin, session, contextScopeHash } = row.binding;
  if (!sharedStore) {
    sharedDir = mkdtempSync(join(tmpdir(), 'entry-rec-'));
    sharedStore = createSellerTransportStore({ path: join(sharedDir, 'transport'), now: () => start });
    const agreement = { jobId, listingRef: listingPin, derivedFromPattern: 'rfq',
      parties: [{ role: 'buyer', primaryClaim: buyer }, { role: 'seller', primaryClaim: seller }] };
    sharedStore.bind({ seller, listingPin, kind: 'rfq', notAfter: JSON.parse(row.binding.listingBytes).validity.notAfter, transportAgreementOf: () => agreement, boundAgreementHashOf: () => null });
    const seedTarget = { row, store: sharedStore, db: sellerStoreInternals(sharedStore).db,
      parties: { jobId, buyer, seller, listingPin } };
    seedContext(seedTarget);
    sharedStore.__record = seedTarget.record;
  }
  const store = sharedStore;
  const binding = cachedBinding ?? (cachedBinding = await bindTp1Profile({
    record: TP1_APPROVED_IDENTITY_RECORD, local, readAuthority: authorityReader(),
  }));
  const used = new WeakSet();
  const profileGate = {
    verify({ jobId: id, role, peer, admission }) {
      if (!peer || admission?.party !== buyer) return { ok: false, error: { code: 'denied' } };
      return ok({ scope: 'admit', jobId: id, role, profile: versions });
    },
    enable(value) {
      if (used.has(value)) return { ok: false, error: { code: 'reused' } };
      used.add(value);
      return ok(value);
    },
  };
  const w = {
    at: start, live, row, store, db: sellerStoreInternals(store).db,
    parties: { jobId, buyer, seller, listingPin },
    queued: [], completions: [], attempts: [], events: [], kill: false,
    liveJob: { jobId, generation: 1, capabilityDigest: hash('job'), expiresAt: session.expiresAt, delegationExpiresAt: session.expiresAt },
  };
  mockCrypto(t, w);
  w.record = store.__record;
  w.command = requireDelegation ? {
    ...w.liveJob, lease: {}, scope: { ...w.parties, agreementHash: null, endpoint: 'https://shop.example',
      identityPresentationHash: w.record.presentationHash }, checkEntry: () => contextScopeHash,
  } : null;
  const talk = {
    withJob: async (_id, fn) => fn(),
    load: async () => ({ status: 'ok', record: structuredClone(w.row) }),
    compareAndSwap: async (_role, _id, expected, next) => {
      if (w.failSwap) return { status: 'conflict' };
      if (expected !== w.row.revision) return { status: 'conflict' };
      w.row = structuredClone(next);
      return { status: 'written' };
    },
  };
  const wire = {
    binding, local: () => local, store, range: { seller, listingPin },
    tuple: id => store.purchaseProfile(id), ready: () => false,
    stopped: () => w.kill, requireDelegation, now: () => w.at,
    journal: {}, reservations: { reserveCoordinated: async () => ({ state: 'new', attempt: 0, leaseUntil: w.at + leaseMs }) },
  };
  w.host = {
    account, talk, wire, relay, pinVersion: versions.pinVersion, profileGate,
    read: () => w.row, queue: id => { w.queued.push(id); w.onQueue?.(); },
    lifecycle: { load: async () => ({ status: 'missing' }) },
    readPayment: () => live.facts.payment, readSavedRequest: () => live.facts,
    ownList: { read: () => [{ party: buyer, pin, addedAt: start }] },
    current: () => ok({ ...live, revision: { talk: w.row.revision, lifecycle: null } }),
    authorize: r => ok({ through: r.B, approval: { entryHash: hash(r.entry.unsigned) } }),
    capabilityStore: { readCapabilityJob: () => w.liveJob },
    effectBoundary: { async signPass(_op, inner) {
      await w.beforeKey?.();
      return { bytes: inner() };
    } },
    effectSigner: { sign(bytes) { w.events.push(Buffer.from(bytes).toString()); return signature; } },
  };
  w.request = (change = {}) => {
    const body = { jobId };
    const rawBody = Buffer.from(canonicalize(body));
    const payload = { version: '1', kind: 'request', method: 'POST', path: paths.entry, ...w.parties,
      bodyHash: sha256Hex(rawBody), profile, nonce: Buffer.alloc(24, 1).toString('base64url'),
      agreementHash: contextScopeHash, expiresAt: w.at + 30_000, ...change };
    const delegation = requireDelegation ? { version: '1', kind: 'seller-session-delegation', ...w.parties, profile,
      sessionPublicKey: '34'.repeat(32), notBefore: start, expiresAt: session.expiresAt } : null;
    const header = w.envelope(payload, delegation);
    return { rawBody, path: paths.entry, method: 'POST', header, request: payload,
      opened: { payload, delegation: delegation ? { payload: delegation, signature: marker(2) } : null },
      onOpened: () => {} };
  };
  const admitted = await createSellerAuthority({ ...w.host, now: () => w.at }).admit(jobId);
  assert.deepEqual(admitted, ok(true));
  w.reserveEntry = () => {
    const last = w.attempts.at(-1);
    if (last?.state === 'completed') return last;
    if (last?.state === 'pending' && w.at < last.leaseUntil) {
      const error = new Error('seller_effect_pending');
      error.code = 'seller_effect_pending';
      error.status = 503;
      throw error;
    }
    const state = last ? 'recover' : 'new';
    const effect = { state, operationId: hash('op'), attempt: w.attempts.length, leaseUntil: w.at + leaseMs };
    w.attempts.push({ ...effect, state: 'pending' });
    w.onReserve?.();
    return effect;
  };
  w.completeEntry = (effect, outcome) => {
    w.completions.push({ attempt: effect.attempt, outcome });
    if (w.onComplete) w.onComplete(effect, outcome);
    const slot = w.attempts[effect.attempt];
    if (outcome === null) slot.state = 'ended';
    else { slot.state = 'completed'; slot.outcome = outcome; }
  };
  w.run = (req = w.request(), command = w.command) => entry(w.host, {
    opened: req.opened, command, reserveEntry: w.reserveEntry, completeEntry: w.completeEntry,
  });
  return w;
}

test('Entry ends its reserved attempt with null on failure and recovers on retry within lease', async t => {
  for (const kind of ['after-reserve', 'swap-conflict', 'sign-denied', 'after-sign']) {
    await t.test(kind, async child => {
      const w = await setup(child);
      const req = w.request();
      if (kind === 'after-reserve') w.onReserve = () => { w.kill = true; };
      if (kind === 'swap-conflict') w.failSwap = true;
      if (kind === 'sign-denied') w.beforeKey = () => { w.live.stop = true; };
      if (kind === 'after-sign') {
        const origLoad = w.host.talk.load;
        let failed = false;
        w.host.talk.load = async (...args) => {
          const loaded = await origLoad(...args);
          if (!failed && loaded.record.signatureSlots.entry?.signature) {
            failed = true;
            throw new Error('storage lost');
          }
          return loaded;
        };
      }
      await assert.rejects(w.run(req), error => {
        if (kind === 'sign-denied') assert.equal(error.status, 503);
        return true;
      });
      assert.equal(w.completions.length, 1);
      assert.deepEqual(w.completions[0], { attempt: 0, outcome: null });
      w.kill = false;
      w.failSwap = false;
      w.live.stop = false;
      w.onReserve = null;
      w.beforeKey = null;
      const beforeSigns = w.events.length;
      const answer = await w.run(req);
      assert.equal(answer.jobId, jobId);
      assert.equal(w.attempts.length, 2);
      assert.equal(w.completions.length, 2);
      assert.equal(w.completions[1].outcome.status, 200);
      if (kind === 'after-sign') assert.equal(w.events.length, beforeSigns);
    });
  }
});

test('Entry does not clear an attempt once outcome completion starts or already completed', async t => {
  const w = await setup(t);
  const req = w.request();
  w.onComplete = (_effect, outcome) => { if (outcome !== null) throw new Error('journal write uncertain'); };
  await assert.rejects(w.run(req), /journal write uncertain/);
  assert.deepEqual(w.completions.map(c => c.outcome !== null), [true]);

  const w2 = await setup(t);
  const req2 = w2.request();
  w2.onQueue = () => { throw new Error('queue failed'); };
  await assert.rejects(w2.run(req2), /queue failed/);
  assert.deepEqual(w2.completions.map(c => c.outcome !== null), [true]);

  const w3 = await setup(t);
  const req3 = w3.request();
  await w3.run(req3);
  w3.onQueue = () => { w3.kill = true; };
  await assert.rejects(w3.run(req3), { code: 'seller_stopped' });
  assert.equal(w3.completions.length, 1);
});

test('Entry validates required host and wire ports as runtime errors', async t => {
  const w = await setup(t);
  const req = w.request();
  const saved = {
    read: w.host.read, current: w.host.current, now: w.host.wire.now, stopped: w.host.wire.stopped,
    store: w.host.wire.store, capabilityStore: w.host.capabilityStore,
  };
  const cases = [
    ['host.read', () => { w.host.read = null; }],
    ['host.current', () => { w.host.current = null; }],
    ['wire.now', () => { w.host.wire.now = null; }],
    ['wire.stopped', () => { w.host.wire.stopped = null; }],
    ['challenges.retained', () => { w.host.wire.store = { challenges: { acceptedForEntry: () => null } }; }],
    ['capabilityStore.readCapabilityJob', () => { w.host.capabilityStore = {}; }],
  ];
  for (const [name, mutate] of cases) {
    Object.assign(w.host, { read: saved.read, current: saved.current, capabilityStore: saved.capabilityStore });
    Object.assign(w.host.wire, { now: saved.now, stopped: saved.stopped, store: saved.store });
    mutate();
    await assert.rejects(w.run(req), { code: 'runtime', status: 503 }, name);
  }
  Object.assign(w.host, { read: saved.read, current: saved.current, capabilityStore: saved.capabilityStore });
  Object.assign(w.host.wire, { now: saved.now, stopped: saved.stopped, store: saved.store });
  await assert.rejects(handleEntry({ ...w.host, wire: { ...w.host.wire, store: { challenges: { acceptedForEntry: () => null } } } },
    req, w.command), { code: 'runtime', status: 503 });

  const direct = await setup(t, { requireDelegation: false });
  direct.host.capabilityStore = null;
  const answer = await direct.run(direct.request(), null);
  assert.equal(answer.jobId, jobId);
});

test('Entry enforces purchase, closed replay, sealed secret and direct delegation rules', async t => {
  const w = await setup(t);
  w.row.purchase = { committed: true };
  await assert.rejects(w.run(), { code: 'changed', status: 409 });
  assert.equal(w.events.length, 0);
  assert.equal(w.queued.length, 0);

  const w2 = await setup(t);
  const req2 = w2.request();
  const signed = await w2.run(req2);
  w2.queued.length = 0;
  w2.row.closedAt = start;
  w2.at = start + 10;
  assert.deepEqual(await w2.run(req2), signed);
  assert.equal(w2.queued.length, 0);

  w2.row.secrets = {};
  w2.row.entry.sealedReply = { box: 'sealed' };
  assert.deepEqual(await w2.run(req2), signed);

  const direct = await setup(t, { requireDelegation: false });
  const bad = direct.request();
  bad.opened.delegation = { payload: { expiresAt: direct.liveJob.expiresAt }, signature: marker(2) };
  await assert.rejects(direct.run(bad, null), { code: 'changed', status: 409 });
});

test('Reservation accounting checks settled success and valid JSON for entry', async () => {
  const make = (row, { contextCount = 0, maxContextRecords = 10 } = {}) => {
    const holds = [];
    const accounting = createReservationAccounting({
      now: () => start,
      limits: { maxRecords: 10, maxJobs: 10, maxContextRecords, maxNoncesPerBuyerPerWindow: 10 },
      store: {
        get: sql => sql.includes('kit_context_admissions') ? row : undefined,
        run: () => ({ changes: 1 }),
        transaction: fn => fn(),
        holdJobWithin: (_p, contextStart) => holds.push(contextStart),
        keepJobWithin: () => { throw new Error('entry must not write job row'); },
        retireSlotsWithin: () => {},
        ledger: {
          recordCountWithin: () => 0,
          buyerUnitsWithin: () => 0,
          jobHeldWithin: () => false,
          jobCountWithin: () => 0,
          contextHeldWithin: () => false,
          contextCountWithin: () => contextCount,
          jobConflictWithin: () => false,
          jobClosedWithin: () => false,
          closedPaymentWithin: () => null,
          jobRetiredWithin: () => false,
          purchaseWithin: () => null,
          retiredReplayWithin: () => false,
          requestKeptWithin: () => false,
          unknownJobWithin: () => false,
          terminalStartWithin: () => false,
        },
      },
    });
    return { accounting, holds };
  };
  const payload = { version: '1', kind: 'request', method: 'POST', path: paths.entry, jobId, buyer, seller,
    listingPin: { listingId: 'l', version: 1, contentHash: hash('l') }, bodyHash: hash({ jobId }),
    profile, nonce: Buffer.alloc(24, 5).toString('base64url'), agreementHash: hash('context'), expiresAt: start + 30_000 };
  const input = { payload, route: paths.entry, operationId: wireOperationId(payload), keepProfile: profile,
    checked: { reserve: async () => ({ state: 'new' }) } };

  for (const bad of [
    null,
    { record: '{not json' },
    { record: canonicalize({ state: 'running', contextOutcome: 'success', contextScopeHash: payload.agreementHash }) },
    { record: canonicalize({ state: 'settled', contextOutcome: 'pending', contextScopeHash: payload.agreementHash }) },
    { record: canonicalize({ state: 'settled', contextOutcome: 'success', contextScopeHash: hash('other') }) },
  ]) {
    const { accounting } = make(bad);
    await assert.rejects(accounting.reserveAccounted(input), { code: 'peer_job_conflict', status: 409 });
  }
  const okRow = { record: canonicalize({ state: 'settled', contextOutcome: 'success', contextScopeHash: payload.agreementHash }) };
  const full = make(okRow, { contextCount: 1, maxContextRecords: 1 });
  await assert.rejects(full.accounting.reserveAccounted(input), { code: 'peer_context_capacity', status: 503 });

  const good = make(okRow);
  const effect = await good.accounting.reserveAccounted(input);
  assert.equal(effect.state, 'new');
  assert.deepEqual(good.holds, [true]);
});

test('Entry awaits async completion before queuing and keeps completed on async rejection', async t => {
  const w = await setup(t);
  let resolved = false;
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const origComplete = w.completeEntry;
  w.completeEntry = async (effect, outcome) => {
    await pending;
    resolved = true;
    origComplete(effect, outcome);
  };
  w.onQueue = () => assert.equal(resolved, true, 'queue ran before completeEntry resolved');
  const run = w.run(w.request());
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(w.queued.length, 0);
  release();
  const answer = await run;
  assert.equal(answer.jobId, jobId);
  assert.equal(w.queued.length, 1);

  const w2 = await setup(t);
  w2.completeEntry = async (effect, outcome) => {
    w2.completions.push({ attempt: effect.attempt, outcome });
    if (outcome !== null) throw new Error('async journal failure');
  };
  await assert.rejects(w2.run(w2.request()), /async journal failure/);
  assert.deepEqual(w2.completions.map(c => c.outcome !== null), [true]);
});

test('Old attempt stops and saves, queues and completes nothing when paused before save', async t => {
  const w = await setup(t, { leaseMs: 300_000 });
  const r1 = w.request({ nonce: Buffer.alloc(24, 1).toString('base64url') });
  let releaseOld;
  let oldSigned;
  const pauseBeforeSave = new Promise(resolve => { releaseOld = resolve; });
  const signedReady = new Promise(resolve => { oldSigned = resolve; });
  const origSign = w.host.effectSigner.sign;
  let pausedOnce = false;
  w.host.effectSigner.sign = (bytes) => {
    const out = origSign(bytes);
    if (!pausedOnce) {
      pausedOnce = true;
      oldSigned();
    }
    return out;
  };
  const origLoad = w.host.talk.load;
  let blockedSave = false;
  w.host.talk.load = async (...args) => {
    if (!blockedSave && pausedOnce) {
      blockedSave = true;
      await pauseBeforeSave;
    }
    return origLoad(...args);
  };
  const oldRun = w.run(r1);
  await signedReady;
  await new Promise(resolve => setImmediate(resolve));
  const oldCompletionsBefore = w.completions.length;
  // Simulate R1's lease running out and R2 taking over and saving its own entry while R1 is paused.
  const r2EntryKey = 'bb'.repeat(32);
  w.at = start + 300_000;
  const r2Row = {
    ...structuredClone(w.row),
    revision: w.row.revision + 1,
    lastClock: w.at,
    secrets: { entrySecret: Buffer.alloc(32, 22).toString('base64url') },
    entry: {
      ...structuredClone(w.row.entry),
      identity: hash('r2-id'),
      requestExpiresAt: w.at + 30_000,
      issuedAt: w.at,
      unsigned: { ...structuredClone(w.row.entry.unsigned), entryKey: r2EntryKey, expiresAt: Math.min(w.at + 300_000, w.row.B) },
    },
    signatureSlots: { entry: { domain: 'dacs-x-rfq-entry:v1:', target: { ...structuredClone(w.row.entry.unsigned), entryKey: r2EntryKey },
      bytes: 'r2', approval: { entryHash: hash('r2') }, signer: seller, signature: marker(4) } },
  };
  w.row = r2Row;
  const savedAfterR2 = structuredClone(w.row);
  const queuedAfterR2 = w.queued.length;
  releaseOld();
  await assert.rejects(oldRun);
  assert.deepEqual(w.row, savedAfterR2);
  assert.equal(w.queued.length, queuedAfterR2);
  assert.equal(w.completions.length, oldCompletionsBefore);
});

test('Clock rollback below row.lastClock and malformed record, secret or slot refuse', async t => {
  const w = await setup(t);
  const r1 = w.request();
  const signed = await w.run(r1);
  // Condition (3): clock going back below row.lastClock refuses.
  w.row.lastClock = start + 10_000;
  w.at = start + 9_999;
  await assert.rejects(w.run(r1), { code: 'peer_expired', status: 408 });
  // Non-integer lastClock also refuses.
  w.row.lastClock = 'invalid';
  w.at = start + 10_000;
  await assert.rejects(w.run(r1), { code: 'peer_expired', status: 408 });
  w.row.lastClock = start;
  w.at = start;
  assert.deepEqual(await w.run(r1), signed);

  // Condition (4): unreadable or unknown record, secret, or slot refuses with operation_uncertain (503).
  const origLoad = w.host.talk.load;
  for (const [label, loader] of [
    ['corrupt record', async () => ({ status: 'corrupt', reason: 'store' })],
    ['bad secrets', async (...args) => {
      const res = await origLoad(...args);
      return { ...res, record: { ...res.record, secrets: { ...res.record.secrets, extra: 'x' } } };
    }],
    ['missing secret', async (...args) => {
      const res = await origLoad(...args);
      return { ...res, record: { ...res.record, secrets: {} } };
    }],
    ['unknown slot', async (...args) => {
      const res = await origLoad(...args);
      return { ...res, record: { ...res.record, signatureSlots: { entry: { bytes: 'x' } } } };
    }],
    ['bad slot signature', async (...args) => {
      const res = await origLoad(...args);
      return { ...res, record: { ...res.record, signatureSlots: { entry: { ...res.record.signatureSlots.entry, signature: 'bad' } } } };
    }],
    ['non-object signatureSlots', async (...args) => {
      const res = await origLoad(...args);
      return { ...res, record: { ...res.record, signatureSlots: null } };
    }],
  ]) {
    w.host.talk.load = loader;
    await assert.rejects(w.run(r1), { code: 'operation_uncertain', status: 503 }, label);
  }
  w.host.talk.load = origLoad;
});

test('Old attempt stops and completes nothing when its own lease runs out before save', async t => {
  const w = await setup(t, { leaseMs: 10_000 });
  const r1 = w.request({ expiresAt: start + 30_000 });
  w.beforeKey = () => {
    w.at = start + 10_000;
  };
  await assert.rejects(w.run(r1));
  assert.equal(w.row.signatureSlots.entry?.signature, undefined);
  assert.equal(w.queued.length, 0);
  assert.equal(w.completions.length, 0);
});
