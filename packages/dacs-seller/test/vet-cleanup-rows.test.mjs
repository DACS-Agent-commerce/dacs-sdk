import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

// These orders are written by the private build, so it is chosen before the SDK is loaded.
await import('../../../test/wire/privateProfile.mjs');
const { canonicalize, compositeVerificationAddress, DACS_STANDARD_PIN, identityBundleHash, sha256Hex } = await import('@kynesyslabs/dacs');
const { PHASE1_MODULE_VERSIONS, PHASE1_PROFILE_REVISION } = await import('@kynesyslabs/dacs/ingress/v1');
const { createContextAdmissionTransaction } = await import('../src/dacs/seller-admission-transaction.mjs');
const { createPurchaseCapacity } = await import('../src/dacs/seller-purchase-capacity.mjs');
const { createSellerTransportStore, sellerStoreInternals } = await import('../src/dacs/seller-transport-auth.mjs');
const { checkSellerStart } = await import('../src/dacs/seller-start.mjs');
const { SELLER_PROFILE } = await import('../src/dacs/session-admission.mjs');
const { NEVER_DISPATCHED } = await import('../src/devnet-demo/withheld-vet.mjs');
const { FIXTURE_PROFILE } = await import('./helpers/wire-authority-fixture.mjs');
const { provenUnsignedAbsence } = await import('../src/dacs/native-dem-delivery-consumer.mjs');
const { readSavedRequestFromDb } = await import('../src/dacs/seller-saved-request.mjs');
const { vetCleanupReader } = await import('../src/devnet-demo/vet-cleanup-read.mjs');
const { buyer, JOB, NOW, seller } = await import('./helpers/protocol-fixture.mjs');
const { job, openWorld } = await import('./helpers/unpaid-reservation-world.mjs');
const { withheldVet } = await import('./helpers/withheld-vet.mjs');
const { settledStart } = await import('./helpers/two-sided-order.mjs');

// Exercise the host's actual choice of reader and arguments without starting an HTTP server.
// Expose just that expression on a test-only import. Passing the flag here would mask its omission.
async function cleanupBinding() {
  const target = new URL('../src/host.mjs?vet-cleanup', import.meta.url).href;
  const hook = registerHooks({ load(url, context, next) {
    const result = next(url, context);
    if (url !== target) return result;
    const source = typeof result.source === 'string' ? result.source : new TextDecoder().decode(result.source);
    const [, call] = source.match(/effectEvidence: (vetAddressEvidence\(.*?\)), inspectContextOutcome:/);
    return { ...result, source: source + `\nexport const bind = (cleanupReader, cleanupReads, store) => ${call};` };
  } });
  try { return (await import(target)).bind; } finally { hook.deregister(); }
}
const bind = await cleanupBinding();

// The private host opens the store with both checks, even on restart.
const pin = { base: DACS_STANDARD_PIN, revision: PHASE1_PROFILE_REVISION, modules: PHASE1_MODULE_VERSIONS };
function expected(jobId, party) {
  assert.equal(party, buyer.claim);
  return { jobId, party, role: 'buyer', pin };
}
const buyerAdmission = { expected, admitted: (jobId, party, admittedAt) => ({ ...expected(jobId, party), admittedAt }) };

async function fixture(t, start = w => w.start(JOB), twoSided = false) {
  const directory = mkdtempSync(join(tmpdir(), 'TEST-vet-rows-'));
  const anchor = {};
  const address = (party, id = JOB) => compositeVerificationAddress(id, party.claim);
  const vet = await withheldVet({ writer: seller.claim, logicalAddress: address(seller) });
  vet.register(anchor, undefined, async (_, { logicalAddress }) =>
    [address(buyer), address(buyer, job(4)), address(seller, job(4))].includes(logicalAddress) ? provenUnsignedAbsence('no Vet written') : null);
  let current;
  t.after(() => { current?.close(); rmSync(directory, { recursive: true, force: true }); });
  const open = async (completed = false, single = true) => {
    current?.close();
    current = undefined;
    const reader = vetCleanupReader(anchor, id => current.row(id));
    const readSavedRequest = id => readSavedRequestFromDb(current.db, fn => current.db.transaction(fn)(), id);
    const effectEvidence = bind(reader, { anchor: reader }, { readSavedRequest });
    const inspectContextOutcome = id => completed && id === JOB
      ? { state: 'completed', binding: current.row(id).contextBinding, outcome: { status: 403, text: '{"error":"party_vet_non_pass"}' } }
      : { state: 'none' };
    current = await openWorld(directory, { single,...(twoSided && { orderReaders: { buyerAdmission } }), readers: { effectEvidence, inspectContextOutcome } });
    return current;
  };
  const w = await open();
  await start(w);
  if (twoSided) w.admission.keepVetOperation(JOB, vet.key);
  const rev = w.allocation(JOB).rev;
  const check = (held, end = 'aborted', room = !held) => {
    assert.equal(vet.source.rows.get(vet.transfer)?.vetClose?.hash, vet.hash);
    assert.deepEqual([current.row(JOB).state, current.allocation(JOB).state, current.allocation(JOB).rev, current.releases(JOB)],
      held ? ['compensating', 'live', rev, 0] : [end, 'released', rev + 1, 1]);
    assert.equal(current.admission.fitsNewPurchase(), room);
    assert.equal(vet.history().filter(r => r.state === 'signed').length, 1);
    assert.equal(vet.history().filter(r => r.state === 'dispatch-started').length, 0);
    assert.equal(vet.sent.broadcasts.length, 0);
  };
  return { w, open, check, path: w.db.name };
}

for (const state of ['opening alone', 'deleted opening with profile', 'deleted opening with ordinary peer',
  'deleted opening with peer', 'damaged opening', 'retained opening with profile', 'unreadable admission']) {
  test('withheld seller Vet with ' + state, async t => {
    const { w, open, check, path } = await fixture(t, undefined, state === 'deleted opening with peer');
    const bytes = Buffer.from(canonicalize({ payload: { jobId: JOB }, signature: 'fixture' }));
    const hash = sha256Hex(bytes);
    w.db.prepare('INSERT INTO kit_saved_requests VALUES (?,?,?,?,NULL,?)').run(JOB, bytes, hash, 'a'.repeat(64), NOW);
    // A neighbouring profile must never hold this allocation.
    w.keepProfile(job(3));
    if (state.endsWith('profile') || state.endsWith('peer')) w.keepProfile(JOB);
    let originalProfile;
    if (state.endsWith('peer')) {
      originalProfile = w.db.prepare('DELETE FROM kit_purchase_profiles WHERE job=? RETURNING *').get(JOB);
      const { buyer, seller, listingPin } = w.row(JOB);
      w.db.prepare('INSERT INTO peer_jobs VALUES (?,?)').run(JOB, canonicalize({ buyer, seller, listingPin }));
    }
    if (state.startsWith('deleted')) w.db.prepare('DELETE FROM kit_saved_requests WHERE job=?').run(JOB);
    if (state.startsWith('damaged')) w.db.prepare('UPDATE kit_saved_requests SET hash=? WHERE job=?').run('0'.repeat(64), JOB);

    if (state === 'unreadable admission') w.db.prepare("UPDATE kit_saved_requests SET admission='{' WHERE job=?").run(JOB);
    const held = state !== 'opening alone' && state !== 'deleted opening with ordinary peer';
    await w.admission.compensate(JOB, 'a');
    check(held);
    await w.admission.sweep({ startup: false });
    check(held);
    if (originalProfile && held) {
      // One damaged order does not stop the seller. It alone is held and named, and another order starts and ends.
      const named = [], stderr = t.mock.method(process.stderr, 'write', text => { named.push(String(text)); return true; });
      const damaged = await open(false, false);
      stderr.mock.restore();
      assert.deepEqual(named.filter(text => text.startsWith('Seller order ')).map(text => text.split('. ')[0]),
        [`Seller order "${JOB}" held: its saved purchase profile is missing`]);
      assert.deepEqual(damaged.db.prepare('SELECT job FROM kit_profile_holds').all(), [{ job: JOB }]);
      await damaged.admission.sweep({ startup: true });
      const other = await damaged.start(job(4));
      assert.equal(damaged.allocation(other).state, 'live');
      await damaged.admission.compensate(other, 'a');
      assert.deepEqual([damaged.allocation(other).state, damaged.releases(other)], ['released', 1]);
      check(held, 'aborted', true);
      damaged.close();
      // The operator restores only the lost profile.
      const db = new Database(path, { fileMustExist: true });
      try {
        assert.equal(db.prepare('SELECT state FROM kit_allocations WHERE jobId=?').get(JOB).state, 'live');
        db.prepare('INSERT INTO kit_purchase_profiles VALUES (@job, @profile, @kept_at)').run(originalProfile);
      } finally { db.close(); }
    }
    const restarted = await open();
    await restarted.admission.sweep({ startup: true });
    check(held);
    // A freshly recovered, bound final refusal ends the hold without erasing any of the evidence.
    const next = await open(held);
    await next.admission.sweep({ startup: true });
    check(false, held ? 'settled' : 'aborted');
    await next.admission.sweep({ startup: false });
    check(false, held ? 'settled' : 'aborted');
    await next.start(job(2));
    assert.equal(next.allocation(job(2)).state, 'live');
    assert.equal(next.releases(JOB), 1);
  });
}

// The host is closed to every order while countProfileHolds is not zero.
test('a paid order without its profile is held and named, and does not close the seller to the others', t => {
  const directory = mkdtempSync(join(tmpdir(), 'TEST-paid-hold-'));
  let store;
  t.after(() => { store?.close(); rmSync(directory, { recursive: true, force: true }); });
  const open = () => {
    store?.close();
    store = createSellerTransportStore({ path: join(directory, 'transport.sqlite'), now: () => NOW, buyerAdmission,
      wireOperationView: () => ({ state: 'none' }), readPaymentState: () => ({ started: true, paid: true }) });
    return sellerStoreInternals(store);
  };
  const { db, transaction, keepPurchaseProfileWithin } = open();
  transaction(() => {
    const parties = { buyer: buyer.claim, seller: seller.claim };
    for (const jobId of [JOB, job(4)]) {
      keepPurchaseProfileWithin(jobId, FIXTURE_PROFILE, NOW);
      db.prepare('INSERT INTO peer_jobs VALUES (?,?)').run(jobId, canonicalize(parties));
      db.prepare("INSERT INTO kit_context_admissions VALUES (?, ?, ?, 'settled', 1, ?)")
        .run(jobId, buyer.claim, NOW, canonicalize(settledStart({ jobId, ...parties }, NOW)));
    }
    const { id, base, chainIdentity, pinVersion } = FIXTURE_PROFILE;
    db.prepare('INSERT INTO kit_purchase_profiles VALUES (?,?,?)').run(job(5), canonicalize({ id, revision: 'TP-1', base, chainIdentity, pinVersion }), NOW);
    db.prepare('INSERT INTO peer_jobs VALUES (?,?)').run(job(5), canonicalize(parties));
  });
  db.prepare('DELETE FROM kit_purchase_profiles WHERE job=?').run(JOB);
  const named = [], stderr = t.mock.method(process.stderr, 'write', text => { named.push(String(text)); return true; });
  const again = open();
  stderr.mock.restore();
  assert.deepEqual(named.filter(text => text.startsWith('Seller order ')).map(text => text.split(' ')[2]), [JSON.stringify(JOB)]);
  assert.deepEqual(again.db.prepare('SELECT job FROM kit_profile_holds').all(), [{ job: JOB }]);
  const count = failing => again.countProfileHolds({}, { verify: ({ jobId }) => ({ ok: !failing.includes(jobId) }) },
    seller.claim, { profile: FIXTURE_PROFILE, policyDigest: sha256Hex('policy') });
  assert.equal(count([JOB]), 0);
  assert.equal(count([JOB, job(5)]), 0, 'the private gate does not judge an ordinary order');
  // Another two-sided order that fails the check still closes it.
  assert.equal(count([JOB, job(4)]), 1);
});

test('the start holds an order without its profile, also when no other profile is left', t => {
  const root = mkdtempSync(join(tmpdir(), 'TEST-start-hold-')), path = join(root, 'transport.sqlite');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = createSellerTransportStore({ path, now: () => NOW });
  const { db } = sellerStoreInternals(store);
  // Both are ordinary orders, so this start finds no private profile.
  const { id, base, chainIdentity, pinVersion } = FIXTURE_PROFILE;
  for (const order of [JOB, job(4)]) {
    db.prepare('INSERT INTO kit_purchase_profiles VALUES (?,?,?)').run(order, canonicalize({ id, revision: 'TP-1', base, chainIdentity, pinVersion }), NOW);
    db.prepare('INSERT INTO peer_jobs VALUES (?,?)').run(order, canonicalize({ buyer: buyer.claim, seller: seller.claim }));
  }
  const start = () => [...checkSellerStart(root, undefined, { path, now: () => NOW })];
  assert.deepEqual(start(), []);
  db.prepare('DELETE FROM kit_purchase_profiles WHERE job=?').run(JOB);
  assert.deepEqual(start(), [JOB]);
  // An order whose place was given back is not a live one.
  db.prepare('INSERT INTO kit_slot_retirements(job, job_retired) VALUES (?, 1)').run(JOB);
  assert.deepEqual(start(), []);
  store.close();
});

// Both releases write the TP1 tuple at acceptance. The ordinary route supplies an explicit null
// without a policy digest, or saves an opening with no buyer admission when it has a digest.
for (const mode of ['no opening requested', 'ordinary digest', 'deleted two-sided opening']) {
  test('TP1 acceptance across restart with ' + mode, async t => {
    const directory = mkdtempSync(join(tmpdir(), 'TEST-accepted-profile-'));
    const now = () => NOW, jobId = JOB, listingPin = { listingId: 'tp1-vector-listing', version: 1, contentHash: sha256Hex('listing') };
    let store;
    t.after(() => { store?.close(); rmSync(directory, { recursive: true, force: true }); });
    const open = () => {
      store?.close();
      store = createSellerTransportStore({ path: join(directory, 'transport.sqlite'), now,
        wireOperationView: () => ({ state: 'none' }), holdsPayment: () => false });
      const { db, sessionState, transaction, keepPurchaseProfileWithin } = sellerStoreInternals(store);
      const capacity = createPurchaseCapacity({ store, now, sessionState });
      const anchor = { readRetained: async () => NEVER_DISPATCHED };
      const admission = createContextAdmissionTransaction({ store, now, capacity, ready: () => true, stopped: () => false,
        policy: { reserve: async () => null, release: async () => {} }, deadlines: { policyMs: 10000 },
        completeWire: assert.fail, inspectContextOutcome: () => ({ state: 'none' }), effectEvidence: bind(anchor, { anchor }, store) });
      admission.addAcceptanceHook(({ purchaseProfile, savedRequest }) => {
        keepPurchaseProfileWithin(jobId, purchaseProfile, NOW, savedRequest, mode === 'deleted two-sided opening' ? buyerAdmission.admitted(jobId, buyer.claim, NOW) : null);
      });
      return { db, admission, state: () => transaction(() => capacity.allocationWithin(jobId).state) };
    };
    const first = open();
    const challengeScopeHash = sha256Hex('challenge');
    const { sessionNonce: nonce } = store.challenges.issue({ jobId, buyer: buyer.claim }, challengeScopeHash);
    const bundle = { presentedBy: buyer.claim, sessionNonce: nonce, presentation: { proof: 'fixture' } };
    const presentationHash = sha256Hex(canonicalize(bundle)), buyerBundleHash = identityBundleHash(bundle);
    const { owner } = store.challenges.attempt({ nonce, jobId, buyer: buyer.claim, challengeScopeHash, presentationHash, path: 'context' });
    const bytes = Buffer.from(canonicalize({ payload: { jobId }, signature: 'fixture' }));
    const savedRequest = mode === 'no opening requested' ? null : { bytes, hash: sha256Hex(bytes), policyDigest: sha256Hex('policy') };
    await first.admission.begin({ jobId, buyer: buyer.claim, seller: seller.claim, listingPin, nonce, owner, presentationHash,
      contextScopeHash: sha256Hex('context'), sellerBundlePresentedBy: seller.claim, delegationExpiresAt: null, purchaseProfile: FIXTURE_PROFILE, savedRequest,
      accepted: { buyerBundleText: canonicalize(bundle), buyerBundleHash,
        admission: { disposition: 'admitted', jobId, buyer: buyer.claim, buyerBundleHash, listingPin,
          participants: [{ role: 'buyer', claim: buyer.claim, ...SELLER_PROFILE }, { role: 'seller', claim: seller.claim, ...SELLER_PROFILE }] },
        firstAdmission: { challengeExpiresAt: NOW + 600000, generatedAt: NOW, checkedAt: NOW } } });
    const missing = mode === 'deleted two-sided opening';
    if (missing) assert.equal(first.db.prepare('DELETE FROM kit_saved_requests WHERE job=?').run(jobId).changes, 1);
    const restarted = open();
    await restarted.admission.compensate(jobId, 'a');
    assert.equal(restarted.state(), missing ? 'live' : 'released');
    const again = open();
    await again.admission.sweep({ startup: true });
    assert.equal(again.state(), missing ? 'live' : 'released');
  });
}

// Exercise the accepted rows with the kit reader, its unsigned buyer proof and a single purchase slot.
for (const { mode, twoSided, dropOpening, dropProfile, noOpening, legacy } of [
  { mode: 'both two-sided rows gone', twoSided: true, dropOpening: true, dropProfile: true },
  { mode: 'ordinary opening alone after profile loss', dropProfile: true },
  { mode: 'deleted two-sided opening', twoSided: true, dropOpening: true },
  { mode: 'ordinary digest' },
  { mode: 'no opening requested', noOpening: true },
  { mode: 'no opening requested and profile lost', noOpening: true, dropProfile: true },
  { mode: 'older ordinary job without stamp or profile', legacy: true, dropProfile: true },
]) {
  test('accepted TP1 cleanup with ' + mode, async t => {
    const bytes = Buffer.from(canonicalize({ payload: { jobId: JOB }, signature: 'fixture' }));
    const saved = legacy ? undefined : noOpening ? null : { bytes, hash: sha256Hex(bytes), policyDigest: sha256Hex('policy') };
    const { w, open, check } = await fixture(t, w => w.acceptProfile(JOB, saved, twoSided ? buyerAdmission.admitted(JOB, buyer.claim, NOW) : null), twoSided);
    if (legacy) assert.equal(w.row(JOB).acceptedProfile, undefined);
    else assert.match(w.row(JOB).acceptedProfile, /^[0-9a-f]{64}$/);
    if (dropOpening) assert.equal(w.db.prepare('DELETE FROM kit_saved_requests WHERE job=?').run(JOB).changes, 1);
    if (dropProfile) assert.equal(w.db.prepare('DELETE FROM kit_purchase_profiles WHERE job=?').run(JOB).changes, 1);

    const held = Boolean(twoSided && (dropOpening || dropProfile));
    await w.admission.compensate(JOB, 'a');
    check(held);
    await w.admission.sweep({ startup: false });
    check(held);
    const restarted = await open();
    await restarted.admission.sweep({ startup: true });
    check(held);
    // A final refusal bound to this context resolves even a lost profile.
    const next = await open(held);
    await next.admission.sweep({ startup: true });
    check(false, held ? 'settled' : 'aborted');
    await next.admission.sweep({ startup: false });
    check(false, held ? 'settled' : 'aborted');
    await next.start(job(2));
    assert.equal(next.allocation(job(2)).state, 'live');
    assert.equal(next.releases(JOB), 1);
  });
}
