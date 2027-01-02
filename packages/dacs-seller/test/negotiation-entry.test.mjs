import assert from 'node:assert/strict';
import nodeCrypto, { webcrypto } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { usePriceTalks } from './helpers/price-talks.mjs';

usePriceTalks();
const { canonicalize, contentHash, identityBundleHash, sha256Hex } = await import('@kynesyslabs/dacs');
const {
  DACS_SELLER_HTTP_DOMAINS: domains, DACS_SELLER_HTTP_PATHS: paths, TP1_APPROVED_IDENTITY_RECORD,
  admitPreAgreementRequest, bindTp1Profile, completeWireEffect, inspectWireOperation, listWireNonceKeys,
  openWireRequestJournal, resumeAcceptedRequest, wireOperationBinding, wireOperationId,
} = await import('@kynesyslabs/dacs/wire');
const { buildUnsignedIdentityBundle } = await import('../src/dacs/listing.mjs');
const { runEntry: entry, handleEntry } = await import('../src/dacs/negotiation/entry.mjs');
const { createReservationCoordinator } = await import('../src/dacs/seller-reservation-accounting.mjs');
const { sellerStoreInternals } = await import('../src/dacs/seller-transport-auth.mjs');
const { openWireRequest } = await import('../src/dacs/seller-wire-requests.mjs');
const { createSellerTransportStore } = await import('./helpers/bound-transport-store.mjs');
const { admittedSession } = await import('./helpers/challenge-api.mjs');
const { buyer, hash, seller, start, world } = await import('./helpers/negotiation-authority.mjs');
const { jobId } = await import('./helpers/negotiation-store.mjs');
const { PUBLIC_PROFILE: profile, TEST_CONNECTION: local, authorityReader } = await import('./helpers/wire-authority-fixture.mjs');

const relay = { origin: 'wss://shop.example', nodeKey: hash('node'), l2psUid: 'dacs-p2-testnet' };
const marker = n => Buffer.alloc(64, n).toString('base64url');
const encode = value => Buffer.from(canonicalize(value)).toString('base64url');
const domain = 'dacs-x-rfq-entry:v1:';

// The dispatcher uses test markers for the two exact signed texts. The wire opens the envelope.
function markers(t, w) {
  const proofs = new Map();
  w.envelope = (payload, delegation) => {
    proofs.set(domains.request + canonicalize(payload), marker(1));
    proofs.set(domains.delegation + canonicalize(delegation), marker(2));
    return encode({ payload, signature: marker(1), delegation: { payload: delegation, signature: marker(2) } });
  };
  const verify = t.mock.method(nodeCrypto, 'verify', (_, bytes, _actor, signature) =>
    proofs.get(Buffer.from(bytes).toString()) === Buffer.from(signature).toString('base64url'));
  syncBuiltinESMExports();
  t.after(() => { verify.mock.restore(); syncBuiltinESMExports(); });
  w.pairs = 0;
  t.mock.method(webcrypto.subtle, 'generateKey', async (kind, extractable, usages) => {
    assert.deepEqual([kind, extractable, usages], ['X25519', true, ['deriveBits']]);
    return { privateKey: ++w.pairs };
  });
  t.mock.method(webcrypto.subtle, 'exportKey', async (format, index) => {
    assert.equal(format, 'jwk');
    return { x: Buffer.alloc(32, index).toString('base64url'), d: Buffer.alloc(32, index + 10).toString('base64url') };
  });
}

function accept(w) {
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
  w.update = change => w.db.prepare('UPDATE kit_context_admissions SET record = ?').run(canonicalize({ ...w.record, ...change }));
}

async function setup(t, http = false, pinVersion, admit = true) {
  const w = await world(t, admit, pinVersion);
  markers(t, w);
  const directory = mkdtempSync(join(tmpdir(), 'entry-'));
  const journal = join(directory, 'journal');
  mkdirSync(journal, { mode: 0o700 });
  t.after(() => { w.store.close(); rmSync(directory, { recursive: true, force: true }); });
  const { listingPin, session, contextScopeHash } = w.row.binding;
  const expiresAt = session.expiresAt;
  w.parties = { jobId, buyer, seller, listingPin };
  const agreement = { jobId, listingRef: listingPin, derivedFromPattern: 'rfq',
    parties: [{ role: 'buyer', primaryClaim: buyer }, { role: 'seller', primaryClaim: seller }],
    signatures: [buyer, seller].map((party, index) => ({ party, algorithm: 'ed25519',
      value: Buffer.alloc(64, index + 1).toString('base64url') })) };
  w.agreementHash = contentHash(agreement);
  const binding = await bindTp1Profile({ record: TP1_APPROVED_IDENTITY_RECORD, local, readAuthority: authorityReader() });
  const now = () => w.at;
  w.liveJob = { jobId, generation: 1, capabilityDigest: hash('job'), expiresAt, delegationExpiresAt: expiresAt, agreementHash: null };
  w.command = { ...w.liveJob, lease: {}, scope: { ...w.parties, agreementHash: null, endpoint: 'https://shop.example' }, checkEntry: () => contextScopeHash };
  w.queued = [];
  w.open = async () => {
    w.store?.close();
    await w.restart();
    const store = createSellerTransportStore({ path: join(directory, 'transport'), now });
    store.bind({ seller, listingPin, kind: 'rfq', notAfter: JSON.parse(w.row.binding.listingBytes).validity.notAfter, transportAgreementOf: () => agreement, boundAgreementHashOf: () => w.liveJob.agreementHash });
    w.store = store;
    w.db = sellerStoreInternals(store).db;
    if (http) w.journal = openWireRequestJournal(journal, { clock: now, leaseMs: 300_000 });
    const reservations = createReservationCoordinator({ accounting: store.reservationAccounting, capacity: store.boundCapacity,
      inspectOperation: payload => inspectWireOperation(w.journal, payload) });
    const wire = { binding, local: () => local, store, journal: w.journal, reservations, range: { seller, listingPin },
      tuple: id => store.purchaseProfile(id), ready: () => false, stopped: () => w.kill ?? false, requireDelegation: true, now };
    Object.assign(w.host, { wire, relay, queue: id => { w.queued.push(id); w.onQueue?.(); },
      capabilityStore: { readCapabilityJob: () => w.liveJob },
      authorize: row => ({ ok: true, value: { through: row.B, approval: { entryHash: hash(row.entry.unsigned) } } }) });
  };
  await w.open();
  accept(w);
  w.command.scope.identityPresentationHash = w.record.presentationHash;
  w.input = (change = {}, body = { jobId }, end = expiresAt) => {
    const rawBody = Buffer.from(canonicalize(body));
    const request = { version: '1', kind: 'request', method: 'POST', path: paths.entry, ...w.parties, bodyHash: sha256Hex(rawBody),
      profile, nonce: Buffer.alloc(24, 1).toString('base64url'), agreementHash: contextScopeHash, expiresAt: w.at + 30_000, ...change };
    const header = w.envelope(request, { version: '1', kind: 'seller-session-delegation', ...w.parties, profile,
      sessionPublicKey: '34'.repeat(32), notBefore: start, expiresAt: end });
    return { rawBody, path: paths.entry, method: 'POST', header, request, onOpened: opened => { w.opened = opened; } };
  };
  w.first = w.input();
  w.http = (input = w.first, command = w.command) => handleEntry(w.host, input, command);
  // Unit dispatch starts after wire admission. Charge the real transport store at the first request.
  w.send = async (input = w.first, command = w.command) => {
    const payload = input.request;
    const opened = JSON.parse(Buffer.from(input.header, 'base64url'));
    w.opened = payload;
    const reserveEntry = () => w.completed ? { state: 'completed', outcome: w.completed }
      : w.store.reservationAccounting.reservedRequest(payload) ? { state: 'recover' }
        : w.store.reservationAccounting.reserveAccounted({ payload, route: payload.path,
          operationId: wireOperationId(payload), keepProfile: profile, checked: { reserve: async () => ({ state: 'new' }) } });
    return entry(w.host, { opened, command, reserveEntry, completeEntry: (_, outcome) => { w.completed = outcome; } });
  };
  w.count = table => w.db.prepare('SELECT COUNT(*) AS n FROM ' + table).get().n;
  w.owner = () => w.db.prepare('SELECT agreement_hash FROM kit_job_owners WHERE job = ?').get(jobId).agreement_hash;
  w.signatures = () => w.events.filter(event => event.startsWith(domain));
  w.nonces = () => http ? listWireNonceKeys(w.journal).length : w.count('kit_reservations');
  return w;
}

async function handoff(w) {
  const commit = agreementHash => {
    const payload = { ...w.opened, path: paths.commitments, nonce: Buffer.alloc(24, 9).toString('base64url'), agreementHash };
    return w.store.reservationAccounting.reserveAccounted({ payload, keepProfile: profile, route: payload.path,
      operationId: wireOperationId(payload), checked: { reserve: async () => ({ state: 'new' }) } });
  };
  await assert.rejects(commit(w.opened.agreementHash), { code: 'peer_unknown_job' });
  await commit(w.agreementHash);
  assert.deepEqual([w.count('peer_jobs'), w.owner()], [1, w.agreementHash]);
}

test('A range entry signs only the saved target and answers the live request identically across restart', async t => {
  const w = await setup(t, true);
  const answer = await w.http();
  const unsigned = { entryVersion: '1', jobId, buyer, seller, listingRef: w.parties.listingPin, ...relay,
    entryKey: '01'.repeat(32), expiresAt: start + 300_000 };
  assert.deepEqual(answer, { status: 200, text: canonicalize({ ...unsigned,
    signature: { signatureVersion: '1', signer: seller, algorithm: 'ed25519', value: marker(3) } }) });
  assert.deepEqual(w.opened, w.first.request);
  assert.deepEqual(w.row.entry.unsigned, unsigned);
  assert.deepEqual(w.queued, [jobId]);
  assert.equal(w.row.secrets.entrySecret, Buffer.alloc(32, 11).toString('base64url'));
  assert.equal(w.owner(), null);
  assert.equal(w.count('peer_jobs'), 0);
  assert.equal(inspectWireOperation(w.journal, w.opened).state, 'completed');
  await w.open();
  w.liveJob.agreementHash = w.agreementHash;
  w.at += 5;
  assert.deepEqual(await w.http(), answer);
  assert.deepEqual(w.signatures(), [domain + hash(unsigned)]);
  assert.deepEqual([w.pairs, w.nonces(), w.count('kit_reservations'), w.count('peer_jobs'), w.owner()], [1, 1, 1, 0, null]);
  await handoff(w);
});

test('The entry route requires authenticated dispatch, a closed body and the current settled presentation', async t => {
  const w = await setup(t);
  const { queue } = w.host;
  w.host.queue = null;
  await assert.rejects(w.send(), { code: 'runtime' });
  w.host.queue = queue;
  await assert.rejects(w.http(w.first, null), { code: 'session_scope_refused' });
  for (const change of [{ method: 'GET' }, { path: paths.context }, { resumeHeader: 'resume' }, { readbackOnly: true },
    { replayOnly: true }, { explicitResumeScope: {} }, { header: 'invalid' }]) await assert.rejects(w.http({ ...w.first, ...change }));
  await assert.rejects(w.http(w.input({}, { jobId, other: 1 })), { code: 'bad_request' });
  await assert.rejects(w.http(w.input({ agreementHash: hash('different') })), { code: 'peer_agreement_mismatch' });
  await assert.rejects(w.send(w.input({}, { jobId }, w.liveJob.expiresAt - 1)), { code: 'changed' });
  await assert.rejects(w.http(w.input({ listingPin: { ...w.parties.listingPin, version: 9 } })));
  for (const change of [{ nonce: hash('nonce') }, { contextOutcome: 'pending' }, { state: 'running' }, { presentationHash: hash('other') }]) {
    w.update(change);
    await assert.rejects(w.http(), { code: 'session_context_required' });
  }
  w.update({});
  const { wire } = w.host;
  for (const change of [{ wire: { ...wire, range: null } }, { wire: { ...wire, store: { challenges: null } } }]) {
    await assert.rejects(handleEntry({ ...w.host, ...change }, w.first, w.command));
  }
  assert.deepEqual([w.pairs, w.nonces(), w.count('kit_reservations'), w.signatures().length, w.queued.length], [0, 0, 0, 0, 0]);
});

test('A saved entry checks permission, session, relay and time before release', async t => {
  const w = await setup(t);
  w.at = w.row.B - 10_000;
  w.first = w.input();
  const answer = await w.send();
  assert.equal(answer.expiresAt, w.row.B);
  await assert.rejects(w.send(w.input({ nonce: Buffer.alloc(24, 2).toString('base64url') })), { code: 'changed' });
  const change = async (target, name, value) => {
    const saved = target[name];
    target[name] = value;
    await assert.rejects(w.send(), name);
    target[name] = saved;
  };
  await change(w, 'kill', true);
  await change(w.live, 'stop', true);
  await change(w.live, 'commitment', true);
  await change(w.liveJob, 'generation', 2);
  await change(w.command.scope, 'endpoint', 'https://other.example');
  await change(w.command.scope, 'agreementHash', w.agreementHash);
  await change(w.host, 'relay', { ...relay, origin: 'wss://other.example' });
  await change(w, 'at', w.opened.expiresAt);
  assert.deepEqual([w.queued.length, w.nonces(), w.pairs], [1, 1, 1]);
  w.onQueue = () => { w.kill = true; };
  await assert.rejects(w.send(), { code: 'seller_stopped' });
  w.onQueue = null;
  w.kill = false;
  w.at = w.row.B;
  assert.deepEqual(await w.send(), answer);
  w.at++;
  await assert.rejects(w.send(), { code: 'expired' });
});

test('Permission is current inside the signing pass and on an interrupted request', async t => {
  const w = await setup(t);
  w.beforeKey = () => { w.liveJob.generation++; };
  await assert.rejects(w.send());
  assert.deepEqual(w.signatures(), []);
  assert.equal(w.queued.length, 0);
  w.kill = true;
  w.at += 1000;
  await w.open();
  await assert.rejects(w.send(), { code: 'seller_stopped' });
  assert.equal(w.nonces(), 1);
});

test('A restart at each private write finishes one entry with its original signed bytes', async t => {
  for (const cut of ['before material', 'after material', 'before draft', 'after draft', 'before reserve', 'after reserve',
    'before key', 'after key', 'before attach', 'after attach', 'after journal']) {
    await t.test(cut, async child => {
      const w = await setup(child);
      const event = cut.split(' ')[1];
      let reached = false, hook;
      if (event === 'material' || event === 'draft') {
        const [method, target] = event === 'draft' ? ['rename', 'talk.json'] : ['link', 'secrets.json'];
        const publish = fs[method];
        hook = child.mock.method(fs, method, async (from, to) => {
          if (reached || basename(to) !== target) return publish(from, to);
          reached = true;
          if (cut.startsWith('after')) await publish(from, to);
          throw new Error('interrupted');
        });
        syncBuiltinESMExports();
      } else if (event === 'journal') {
        w.onQueue = () => { reached = true; throw new Error('interrupted'); };
      } else {
        const swap = w.talk.compareAndSwap;
        w.talk.compareAndSwap = async (...args) => {
          if (!args[3].signatureSlots.entry) return swap(...args);
          reached = true;
          w.cut = cut;
          return swap(...args);
        };
      }
      await assert.rejects(w.send());
      assert.equal(reached, true);
      hook?.mock.restore();
      syncBuiltinESMExports();
      w.cut = w.onQueue = null;
      await w.open();
      const saved = w.row.entry?.unsigned;
      const signed = w.row.signatureSlots.entry?.signature;
      const before = w.signatures().length;
      w.at += 1000;
      const request = w.first;
      const answer = await w.send(request);
      const { signature, ...unsigned } = answer;
      assert.deepEqual(signature, { signatureVersion: '1', signer: seller, algorithm: 'ed25519', value: marker(3) });
      if (saved) assert.deepEqual(unsigned, saved);
      if (signed) assert.equal(w.signatures().length, before);
      assert.equal(signature.value, marker(3));
      assert.ok(w.signatures().every(text => text === domain + hash(unsigned)));
      assert.deepEqual(await w.send(request), answer);
      assert.equal(w.queued.at(-1), jobId);
    });
  }
});

test('Accounting charges entry only for the settled full context hash', async t => {
  const w = await setup(t);
  const payload = { ...w.first.request, agreementHash: hash('other scope') };
  const input = { payload, keepProfile: profile, route: payload.path, operationId: wireOperationId(payload),
    checked: { reserve: async () => ({ state: 'new' }) } };
  await assert.rejects(w.store.reservationAccounting.reserveAccounted(input), { code: 'peer_job_conflict' });
  assert.deepEqual([w.count('kit_reservations'), w.count('kit_job_owners'), w.count('peer_jobs')], [0, 0, 0]);
  const first = await w.send();
  await w.open();
  w.liveJob.agreementHash = w.agreementHash;
  assert.deepEqual(await w.send(), first);
  assert.deepEqual([w.count('kit_reservations'), w.count('peer_jobs'), w.owner()], [1, 0, null]);
  assert.deepEqual([w.signatures().length, w.pairs], [1, 1]);
  await handoff(w);
});

function makeFresh(w, n, { requestChange = {}, delegationChange = {}, body = { jobId } } = {}) {
  const rawBody = Buffer.from(canonicalize(body));
  const request = { version: '1', kind: 'request', method: 'POST', path: paths.entry, ...w.parties,
    bodyHash: sha256Hex(rawBody), profile, nonce: Buffer.alloc(24, n).toString('base64url'),
    agreementHash: w.row.binding.contextScopeHash, expiresAt: w.at + 30_000, ...requestChange };
  const delegation = { version: '1', kind: 'seller-session-delegation', ...w.parties, profile,
    sessionPublicKey: '34'.repeat(32), notBefore: start, expiresAt: w.liveJob.expiresAt, ...delegationChange };
  const header = w.envelope(request, delegation);
  return { rawBody, path: paths.entry, method: 'POST', header, request, onOpened: opened => { w.opened = opened; } };
}

async function admitReal(w, input) {
  const opened = await openWireRequest(w.host.wire, input.header, input.onOpened);
  const checked = await admitPreAgreementRequest(opened, {
    route: 'entry', binding: w.host.wire.binding, local,
    purchaseProfile: w.host.wire.tuple(jobId), seller, listingPin: w.parties.listingPin,
    method: 'POST', path: paths.entry, rawBody: input.rawBody, now: w.at,
    requireDelegation: true, ready: false, requestJournal: w.journal,
    retained: { jobId, buyer, seller, agreementHash: w.row.binding.contextScopeHash, accepted: true },
  });
  return { opened, checked };
}

async function recoverReal(w, input) {
  const payload = input.request;
  const opened = JSON.parse(Buffer.from(input.header, 'base64url'));
  const view = inspectWireOperation(w.journal, payload);
  const reserveEntry = async () => {
    if (view.state !== 'none' && view.binding !== wireOperationBinding(payload)) {
      throw Object.assign(new Error('changed'), { code: 'changed', status: 409 });
    }
    if (view.state === 'completed') return view;
    if (view.state === 'pending' && w.at < view.leaseUntil) {
      throw Object.assign(new Error('seller_effect_pending'), { code: 'seller_effect_pending', status: 503 });
    }
    const retry = resumeAcceptedRequest(w.journal, payload, w.at);
    if (!retry) throw Object.assign(new Error('seller_effect_pending'), { code: 'seller_effect_pending', status: 503 });
    return w.host.wire.reservations.reserveCoordinated({ payload: retry.request, checked: { reserve: retry.reserve },
      route: paths.entry, operationId: wireOperationId(retry.request), keepProfile: profile, retainedWork: false });
  };
  return entry(w.host, { opened, command: w.command, reserveEntry,
    completeEntry: (effect, outcome) => completeWireEffect(w.journal, effect, outcome) });
}

async function crashRealEntry(t, stage) {
  const w = await setup(t, true);
  const first = w.first;
  let reached = false;
  const origGen = webcrypto.subtle.generateKey;
  let complete = (effect, outcome) => completeWireEffect(w.journal, effect, outcome);
  if (stage === 'after-reservation') {
    webcrypto.subtle.generateKey = async () => {
      reached = true;
      throw new Error('crash after reservation');
    };
    complete = (effect, outcome) => {
      if (outcome === null) throw new Error('process crashed before null end');
      return completeWireEffect(w.journal, effect, outcome);
    };
  } else if (stage === 'after-preparation') {
    w.beforeKey = () => {
      reached = true;
      throw new Error('crash after preparation');
    };
    complete = (effect, outcome) => {
      if (outcome === null) throw new Error('process crashed before null end');
      return completeWireEffect(w.journal, effect, outcome);
    };
  } else if (stage === 'after-signature') {
    complete = (effect, outcome) => {
      reached = true;
      if (outcome !== null) throw new Error('process crashed before outcome');
      return completeWireEffect(w.journal, effect, outcome);
    };
  } else if (stage === 'after-null-end') {
    w.beforeKey = () => {
      reached = true;
      throw new Error('transient before signing');
    };
  }
  const { opened, checked } = await admitReal(w, first);
  let effectCapture = null;
  try {
    await assert.rejects(entry(w.host, {
      opened,
      command: w.command,
      reserveEntry: () => w.host.wire.reservations.reserveCoordinated({ payload: opened.payload, checked,
        route: paths.entry, operationId: wireOperationId(opened.payload), keepProfile: profile, retainedWork: false })
        .then(effect => { effectCapture = effect; return effect; }),
      completeEntry: complete,
    }));
  } finally {
    webcrypto.subtle.generateKey = origGen;
    w.beforeKey = null;
  }
  assert.equal(reached, true, stage);
  assert.ok(effectCapture);
  await w.open();
  return { w, first };
}

test('Interrupted entry recovers cleanly across real wire.journal crashes', async t => {
  for (const stage of ['after-reservation', 'after-preparation', 'after-signature', 'after-null-end']) {
    await t.test(stage, async child => {
      // 1. Retry same request R1 in time (no extra nonce while pending; recovers after null-end).
      {
        const { w, first } = await crashRealEntry(child, stage);
        const noncesBefore = w.nonces();
        const rowsBefore = w.count('kit_reservations');
        w.at += 5_000;
        if (stage === 'after-null-end') {
          const answer = await w.http(first);
          assert.equal(answer.status, 200);
          assert.equal(inspectWireOperation(w.journal, first.request).state, 'completed');
          const nAfter = w.nonces(), rAfter = w.count('kit_reservations');
          assert.deepEqual(await w.http(first), answer);
          // Completed replay consumes no new nonce place.
          assert.deepEqual([w.nonces(), w.count('kit_reservations')], [nAfter, rAfter]);
        } else {
          await assert.rejects(w.http(first), { code: 'seller_effect_pending', status: 503 });
          assert.equal(w.nonces(), noncesBefore);
          assert.equal(w.count('kit_reservations'), rowsBefore);
        }
      }

      // 2. Fresh request R2 too early (before R1 expiry or while lease runs) is refused without a new nonce.
      {
        const { w } = await crashRealEntry(child, stage);
        const noncesBefore = w.nonces();
        const rowsBefore = w.count('kit_reservations');
        const oldUnsigned = w.row.entry?.unsigned;
        w.at += 5_000;
        const expected = stage === 'after-reservation'
          ? { code: 'seller_effect_pending', status: 503 }
          : { code: 'changed', status: 409 };
        await assert.rejects(w.http(makeFresh(w, 2)), expected);
        assert.equal(w.nonces(), noncesBefore);
        assert.equal(w.count('kit_reservations'), rowsBefore);
        if (oldUnsigned) assert.deepEqual(w.row.entry.unsigned, oldUnsigned);
        if (stage !== 'after-null-end') {
          w.at = start + 30_000;
          await assert.rejects(w.http(makeFresh(w, 3)), expected);
          assert.equal(w.nonces(), noncesBefore);
          assert.equal(w.count('kit_reservations'), rowsBefore);
        }
      }

      // 3. Fresh request R2 after R1 ran out and attempt ended or lease lapsed.
      {
        const { w, first } = await crashRealEntry(child, stage);
        const oldEntry = structuredClone(w.row.entry);
        const oldSecret = w.row.secrets?.entrySecret;
        const oldSigns = w.signatures().length;
        const noncesBefore = w.nonces();
        const rowsBefore = w.count('kit_reservations');
        const holdsBefore = w.count('kit_job_holds');
        const contextsBefore = w.count('kit_context_admissions');
        const peerJobsBefore = w.count('peer_jobs');
        const buyerUnitsBefore = w.db.prepare('SELECT COUNT(*) AS n FROM kit_reservations WHERE buyer = ?').get(buyer).n;
        w.at = stage === 'after-null-end' ? start + 30_000 : start + 300_000;
        const r2 = makeFresh(w, 4);
        if (stage === 'after-signature') {
          // A saved signed answer is never replaced.
          await assert.rejects(w.http(r2), { code: 'changed', status: 409 });
          assert.equal(w.nonces(), noncesBefore);
          assert.equal(w.count('kit_reservations'), rowsBefore);
          assert.deepEqual(w.row.entry, oldEntry);
          assert.equal(w.row.secrets.entrySecret, oldSecret);
          // Recovery finishes R1 from its saved signed bytes without re-signing.
          const recovered = await recoverReal(w, first);
          assert.equal(recovered.jobId, jobId);
          assert.equal(recovered.entryKey, oldEntry.unsigned.entryKey);
          assert.equal(recovered.signature.value, marker(3));
          assert.equal(w.signatures().length, oldSigns);
          assert.equal(inspectWireOperation(w.journal, first.request).state, 'completed');
          assert.equal(w.queued.at(-1), jobId);
          // Once completed, an expired R1 is rejected again.
          await assert.rejects(recoverReal(w, first), { code: 'peer_expired', status: 408 });
        } else {
          const answer = await w.http(r2);
          assert.equal(answer.status, 200);
          const body = JSON.parse(answer.text);
          assert.equal(body.jobId, jobId);
          assert.equal(inspectWireOperation(w.journal, r2.request).state, 'completed');
          if (oldEntry) {
            assert.notEqual(body.entryKey, oldEntry.unsigned.entryKey);
            assert.notEqual(w.row.secrets.entrySecret, oldSecret);
            assert.equal(body.expiresAt, Math.min(w.at + 300_000, w.row.B));
          }
          // Condition (5): one job place kept; prior request and buyer rows are never reset.
          assert.equal(w.count('kit_job_holds'), holdsBefore);
          assert.equal(w.count('kit_context_admissions'), contextsBefore);
          assert.equal(w.count('peer_jobs'), peerJobsBefore);
          assert.equal(w.owner(), null);
          assert.equal(w.count('kit_reservations'), rowsBefore + 1);
          assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM kit_reservations WHERE buyer = ?').get(buyer).n, buyerUnitsBefore + 1);
          assert.equal(w.nonces(), noncesBefore + 1);
          // Live retry of completed R2 uses no new nonce place.
          const nAfter = w.nonces(), rAfter = w.count('kit_reservations');
          assert.deepEqual(await w.http(r2), answer);
          assert.deepEqual([w.nonces(), w.count('kit_reservations')], [nAfter, rAfter]);
        }
      }

      // 4. Fresh request differing in each bound field is refused without a new nonce.
      {
        const { w } = await crashRealEntry(child, stage);
        const noncesBefore = w.nonces();
        const rowsBefore = w.count('kit_reservations');
        w.at = stage === 'after-null-end' ? start + 30_000 : start + 300_000;
        const otherSeller = { seller: 'did:demos:agent:' + '88'.repeat(32) };
        const cases = [
          ['buyer', makeFresh(w, 10, { requestChange: { buyer: 'did:demos:agent:' + '99'.repeat(32) } }), w.command, 409],
          ['seller', makeFresh(w, 11, { requestChange: otherSeller, delegationChange: otherSeller }), w.command, 401],
          ['seller delegation mismatch', makeFresh(w, 18, { requestChange: otherSeller }), w.command, 409],
          ['jobId', makeFresh(w, 12, { requestChange: { jobId: jobId.slice(0, -1) + 'F' }, body: { jobId: jobId.slice(0, -1) + 'F' } }), w.command, 409],
          ['listingPin', makeFresh(w, 13, { requestChange: { listingPin: { ...w.parties.listingPin, version: 9 } } }), w.command, 409],
          ['scope', makeFresh(w, 14, { requestChange: { agreementHash: hash('other-scope') } }), w.command, 409],
          ['delegation', makeFresh(w, 15, { delegationChange: stage === 'after-reservation'
            ? { expiresAt: w.liveJob.expiresAt - 1 }
            : { sessionPublicKey: '56'.repeat(32) } }), w.command, 409],
          ['generation', makeFresh(w, 16), { ...w.command, generation: 2 }, 409],
          ['capabilityDigest', makeFresh(w, 17), { ...w.command, capabilityDigest: hash('other-cap') }, 409],
        ];
        for (const [label, bad, cmd, status] of cases) {
          await assert.rejects(w.http(bad, cmd), error => error.status === status, label);
          assert.equal(w.nonces(), noncesBefore, label);
          assert.equal(w.count('kit_reservations'), rowsBefore, label);
        }
      }
    });
  }
});

test('An unsigned reserved signature slot may be dropped on replacement after expiry', async t => {
  const w = await setup(t, true);
  const origSwap = w.host.talk.compareAndSwap;
  w.host.talk.compareAndSwap = async (...args) => {
    const res = await origSwap(...args);
    if (args[3].signatureSlots?.entry && !args[3].signatureSlots.entry.signature) {
      throw new Error('crash after slot reserve');
    }
    return res;
  };
  const { opened, checked } = await admitReal(w, w.first);
  await assert.rejects(entry(w.host, {
    opened, command: w.command,
    reserveEntry: () => w.host.wire.reservations.reserveCoordinated({ payload: opened.payload, checked,
      route: paths.entry, operationId: wireOperationId(opened.payload), keepProfile: profile, retainedWork: false }),
    completeEntry: (effect, outcome) => completeWireEffect(w.journal, effect, outcome),
  }));
  w.host.talk.compareAndSwap = origSwap;
  await w.open();
  const oldEntry = structuredClone(w.row.entry);
  const oldSecret = w.row.secrets.entrySecret;
  assert.ok(w.row.signatureSlots.entry);
  assert.equal(w.row.signatureSlots.entry.signature, undefined);
  const noncesBefore = w.nonces();
  const rowsBefore = w.count('kit_reservations');
  w.at = start + 300_000;
  const r2 = makeFresh(w, 2);
  const answer = await w.http(r2);
  assert.equal(answer.status, 200);
  const body = JSON.parse(answer.text);
  assert.notEqual(body.entryKey, oldEntry.unsigned.entryKey);
  assert.notEqual(w.row.secrets.entrySecret, oldSecret);
  assert.deepEqual(w.row.signatureSlots.entry.target, w.row.entry.unsigned);
  assert.equal(w.nonces(), noncesBefore + 1);
  assert.equal(w.count('kit_reservations'), rowsBefore + 1);
  assert.equal(w.count('kit_job_holds'), 1);
  assert.equal(w.count('peer_jobs'), 0);
});

test('Old attempt paused after signing saves, queues and completes nothing once fresh request finishes', async t => {
  const w = await setup(t, true);
  let releaseOld;
  let oldSigned;
  const pauseBeforeSave = new Promise(resolve => { releaseOld = resolve; });
  const signedReady = new Promise(resolve => { oldSigned = resolve; });
  const origWithJob = w.host.talk.withJob;
  const origSign = w.host.effectSigner.sign;
  const origLoad = w.host.talk.load;
  // Allow R2 to acquire the job lock while R1 is paused inside its signing pass for this concurrency test.
  w.host.talk.withJob = (_id, fn) => fn();
  let paused = false;
  let blocked = false;
  w.host.effectSigner.sign = (bytes) => {
    const out = origSign(bytes);
    if (!paused) {
      paused = true;
      oldSigned();
    }
    return out;
  };
  w.host.talk.load = async (...args) => {
    if (!blocked && paused) {
      blocked = true;
      await pauseBeforeSave;
    }
    return origLoad(...args);
  };
  const r1 = w.first;
  const oldRun = w.http(r1);
  await signedReady;
  await new Promise(resolve => setImmediate(resolve));
  const oldEntryKey = w.row.entry.unsigned.entryKey;
  w.at = start + 300_000;
  const r2 = makeFresh(w, 2);
  const answer = await w.http(r2);
  assert.equal(answer.status, 200);
  const body = JSON.parse(answer.text);
  assert.notEqual(body.entryKey, oldEntryKey);
  const savedAfterR2 = structuredClone(w.row);
  const queuedAfterR2 = structuredClone(w.queued);
  releaseOld();
  await assert.rejects(oldRun);
  w.host.talk.withJob = origWithJob;
  w.host.talk.load = origLoad;
  w.host.effectSigner.sign = origSign;
  assert.deepEqual(w.row, savedAfterR2);
  assert.deepEqual(w.queued, queuedAfterR2);
  assert.equal(inspectWireOperation(w.journal, r2.request).state, 'completed');
  assert.deepEqual(inspectWireOperation(w.journal, r2.request).outcome, answer);
});

test('A clock rollback between requests or after restart refuses replacement', async t => {
  const { w } = await crashRealEntry(t, 'after-preparation');
  const oldEntry = structuredClone(w.row.entry);
  const noncesBefore = w.nonces();
  // Move lastClock forward as if a later reading was saved.
  await w.save({ lastClock: start + 350_000 });
  w.at = start + 349_999;
  await assert.rejects(w.http(makeFresh(w, 2)), { code: 'peer_expired', status: 408 });
  assert.deepEqual(w.row.entry, oldEntry);
  assert.equal(w.nonces(), noncesBefore);
  await w.open();
  w.at = start + 300_000;
  await assert.rejects(w.http(makeFresh(w, 3)), { code: 'peer_expired', status: 408 });
  assert.deepEqual(w.row.entry, oldEntry);
  assert.equal(w.nonces(), noncesBefore);
});

test('Unreadable or unknown record, secret, slot or journal view blocks replacement', async t => {
  for (const kind of ['record', 'secret', 'slot', 'journal']) {
    await t.test(kind, async child => {
      const { w } = await crashRealEntry(child, 'after-preparation');
      const oldEntry = structuredClone(w.row.entry);
      const noncesBefore = w.nonces();
      w.at = start + 300_000;
      const origLoad = w.host.talk.load;
      const origJournal = w.host.wire.journal;
      if (kind === 'record') {
        w.host.talk.load = async () => ({ status: 'corrupt', reason: 'store' });
      } else if (kind === 'secret') {
        w.host.talk.load = async (...args) => {
          const res = await origLoad(...args);
          return { ...res, record: { ...res.record, secrets: {} } };
        };
      } else if (kind === 'slot') {
        w.host.talk.load = async (...args) => {
          const res = await origLoad(...args);
          return { ...res, record: { ...res.record, signatureSlots: { entry: { bytes: 'x' } } } };
        };
      } else if (kind === 'journal') {
        w.host.wire.journal = { directory: origJournal.directory };
      }
      const r2 = makeFresh(w, 2);
      const reserveEntry = () => { throw new Error('must not reserve'); };
      const completeEntry = () => { throw new Error('must not complete'); };
      await assert.rejects(entry(w.host, {
        opened: { payload: r2.request, delegation: JSON.parse(Buffer.from(r2.header, 'base64url')).delegation },
        command: w.command, reserveEntry, completeEntry,
      }), error => error.status === 503 || error.status === 409);
      w.host.talk.load = origLoad;
      w.host.wire.journal = origJournal;
      assert.deepEqual(w.row.entry, oldEntry);
      assert.equal(w.nonces(), noncesBefore);
    });
  }
});

test('HTTP dispatch forwards the command-only entry authority to the real journal, including live replay after restart', async t => {
  const { PassThrough } = await import('node:stream');
  const { DACS_SELLER_SESSION_PATHS } = await import('@kynesyslabs/dacs/wire');
  const { createSellerHttpHandler } = await import('../src/dacs/seller-http.mjs');
  const { createWireContext } = await import('../src/dacs/seller-wire-requests.mjs');
  const { openSellerNegotiation } = await import('../src/dacs/negotiation/host.mjs');
  const { TEST_BINDING, testEffectBoundary } = await import('./helpers/agent-signing.mjs');
  const { distinctHeaders } = await import('./helpers/listener-host.mjs');
  const w = await setup(t, true, TEST_BINDING.profile.pinVersion, false);
  let first;
  for (let restart = 0; restart < 2; restart++) {
    if (restart) await w.open();
    const agent = { claim: seller, listingPin: w.parties.listingPin, retainsPaymentWork: assert.fail,
      assertSettlementCredit() {}, transportAgreementOf: () => null, continuationEvidenceOf: assert.fail };
    const wire = createWireContext({ ...w.host.wire, agent, binding: TEST_BINDING, effectBoundary: testEffectBoundary().effectBoundary,
      signer: { claim: seller, ...w.host.effectSigner, readOnlyAnswerSigner: assert.fail }, tp1Network: { connection: () => local },
      signedListing: JSON.parse(w.row.binding.listingBytes), readCommitmentReceipt: assert.fail });
    const talkHost = await openSellerNegotiation({
      lease: { dataDirectory: w.dataDirectory, manualApprovalSignal: new AbortController().signal }, wire,
      config: { relay, settings: w.live.settings, maxOpenTalks: 2, maxOpenPerBuyer: 1 },
      effectBoundary: w.host.effectBoundary, cleanup: assert.fail, capabilityOf: () => w.host.capabilityStore,
      openPorts({ talk, account }) {
        assert.equal(account, w.live.binding.account);
        const write = talk.compareAndSwap;
        talk.compareAndSwap = async (...args) => {
          const result = await write(...args);
          if (result.status === 'written') w.row = result.record;
          return result;
        };
        return { ...w.host, inspect: () => ({ ok: true, value: { noIssue: true, openAttempt: false, commitmentWork: false, payment: false } }), processJob: (id, event) => { if (event.kind === 'wake') w.queued.push(id); } };
      },
    });
    // Crash between successful context and saving the two-sided admission.
    assert.deepEqual(await talkHost.jobs(), [jobId]);
    assert.ok(w.row.admission);
    assert.equal(w.enabled, 1, 'restart does not grant authorization a second time');
    const { runtime } = talkHost;
    assert.ok(runtime.start().ok);
    try {
      let base;
      const delegatedCommands = {
        handlers: { [paths.entry]: ({ run }) => run() },
        async command({ dispatchSellerCommand, body }) {
          base = await dispatchSellerCommand({ path: paths.entry, requestId: body.requestId, body: { jobId }, jobId,
            request: JSON.parse(Buffer.from(w.first.header, 'base64url')), command: w.command });
          // This stand-in ends at the unsigned Base outcome. No command proof is issued.
          throw new Error('test command stopped after dispatch');
        },
      };
      const handler = createSellerHttpHandler(agent, { wire, delegatedCommands, talkHost });
      const headers = { 'content-type': 'application/json' };
      const req = Object.assign(new PassThrough(), { url: DACS_SELLER_SESSION_PATHS.commands, method: 'POST',
        headers, headersDistinct: distinctHeaders(headers), socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' } });
      req.end(canonicalize({ requestId: 'entry' }));
      await handler(req, { writeHead() {}, end() {}, once() {}, off() {}, destroy() {} });
      assert.equal(base?.status, 200, base?.text);
      assert.deepEqual(base.openedRequest, w.first.request);
      assert.equal(JSON.parse(base.text).jobId, jobId);
      first ??= base.text;
      assert.equal(base.text, first);
      assert.equal(inspectWireOperation(w.journal, base.openedRequest).state, 'completed');
    } finally { await runtime.stop(); }
  }
  assert.equal(w.signatures().length, 1);
  assert.equal(w.count('kit_reservations'), 1);
  assert.deepEqual(w.queued, [jobId, jobId]);
});
