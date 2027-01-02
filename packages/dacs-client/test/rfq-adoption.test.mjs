import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { setImmediate } from 'node:timers/promises';
import { join } from 'node:path';
await import('../../../test/wire/privateProfile.mjs');
const { canonicalize, compositeVerificationAddress, contentHash, identityBundleHash, sha256Hex } = await import('@kynesyslabs/dacs');
const { DACS_SELLER_HTTP_PATHS: paths, wireOperationId, wireOperationBinding } = await import('@kynesyslabs/dacs/wire');
const { AGREEMENT_CONTEXT_SOURCE, RFQ_CHALLENGE_SCOPE_KEYS, RFQ_WIRE_SCOPE_KEYS, WIRE_SCOPE_KEYS, agreementChallengeScope,
  agreementContextScope, captureAuthenticatedAgreementContextAnswer, contextWireScope, resolveAgreementContext } = await import('../src/dacs/agreement-context-consumer.mjs');
const { createAgreementContextResolver } = await import('../src/dacs/agreement-context-resolver.mjs');
const { FIXTURE_PROFILE: profile, PUBLIC_PROFILE } = await import('../../dacs-seller/test/helpers/wire-authority-fixture.mjs');
await import('../../dacs-seller/test/helpers/kit-guard-fixture.mjs');

const entry = '/dacs/v1/negotiations/entry';
// The host supplies authenticated requests, presentation checks and journal views.
const ports = {
  './seller-wire-requests.mjs': 'export function openWireRequest(wire, payload, opened) { opened(payload); return { payload }; }',
  './seller-saved-request.mjs': 'export const savedRequestFor = () => null;',
  './seller-transport-auth.mjs': 'import { sellerStoreInternals as real } from ' + JSON.stringify('__AUTH__') + '; export const sellerStoreInternals = s => { try { return real(s); } catch { return { buyerAdmission: null }; } };',
  '@kynesyslabs/dacs/wire': 'export const inspectWireOperation = journal => journal.view; export const admitPreAgreementRequest = (_, { rawBody }) => ({ body: JSON.parse(rawBody), delegationExpiresAt: null });',
  '@kynesyslabs/dacs/ingress/v1': 'export const signingBytesFor = (record) => ({ ok: true, value: { bytes: [], record } });',
  './listing.mjs': 'export const verifyComponent = () => true;',
  './demos-claims.mjs': 'export const isCanonicalEd25519Signature = () => true;',
};
const hook = registerHooks({
  resolve(specifier, context, next) {
    const url = context.parentURL;
    let source;
    if (url?.endsWith('/seller-context-route.mjs') && Object.hasOwn(ports, specifier)) {
      const target = next(specifier, context).url;
      source = 'export * from ' + JSON.stringify(target) + '; ' + ports[specifier].replace('__AUTH__', target);
    }
    if (url?.endsWith('/seller-http.mjs') && specifier === '@kynesyslabs/dacs/wire') {
      source = 'export * from ' + JSON.stringify(next(specifier, context).url) + '; export const inspectWireOperation = journal => journal.view;';
    }
    if (url?.endsWith('/seller-reservation-accounting.mjs') && specifier === '@kynesyslabs/dacs/wire') {
      // Supply the canonical request hash for the host's entry path outside the signed wire routes.
      const wire = JSON.stringify(next(specifier, context).url);
      const sdk = JSON.stringify(next('@kynesyslabs/dacs', context).url);
      source = 'export * from ' + wire + '; import { wireRequestHash as hash } from ' + wire + '; import { canonicalize, sha256Hex } from ' + sdk
        + '; export const wireRequestHash = p => p.path === ' + JSON.stringify(entry) + ' ? sha256Hex(canonicalize(p)) : hash(p);';
    }
    return source ? { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) } : next(specifier, context);
  },
});
const { contextSupport, createSellerContextRecords, createWireSellerContextRoute, createSellerContextRoute, scopeTermsProblem } = await import('../../dacs-seller/src/dacs/seller-context-route.mjs');
const { SELLER_CONTEXT_SCOPE_KEYS, SELLER_RFQ_CONTEXT_SCOPE_KEYS, SELLER_RFQ_CHALLENGE_SCOPE_KEYS, sellerContextChallengeScope,
  sellerContextScopeHash, sellerStoreInternals, validateBody } = await import('../../dacs-seller/src/dacs/seller-transport-auth.mjs');
const { SELLER_PROFILE } = await import('../../dacs-seller/src/dacs/session-admission.mjs');
const { createSellerTransportStore } = await import('../../dacs-seller/test/helpers/bound-transport-store.mjs');
hook.deregister();

const time = 1793102400000, now = () => time, jobId = '01M5YKPJG0248H248H248H248H';
const buyer = 'did:demos:agent:' + 'cd'.repeat(32), seller = 'did:demos:agent:' + 'ab'.repeat(32);
// A store bound to a range keeps the end of its Listing.
const endOf = kind => kind === 'rfq' ? { notAfter: time + 86400000 } : {};
const wallet = '0x' + 'cd'.repeat(32), payee = '0x' + 'ab'.repeat(32);
const rail = { railId: 'demos-native:DEM', railVersion: 1 };
const price = { amount: '2', currency: 'DEM' };
const fixed = { price: { ...price, amountOs: '2000000000' }, generatedAt: time };
const challengeKeys = ['source', 'wallet', 'jobId', 'buyer', 'seller', 'listingPin', 'rail', 'payee'];
const sorted = fields => [...fields].sort();
const digest = value => sha256Hex(canonicalize(value));
const identity = claim => ({ bundleVersion: '1', presentedBy: claim, presentedAt: time, claims: [{ ref: claim }],
  presentation: { kind: 'per-claim', signatures: [{ ref: claim, signature: 'proof' }] } });
const buyerBundle = { ...identity(buyer), sessionNonce: 'trial' };
const buyerBundleHash = identityBundleHash(buyerBundle);
const vet = (party, signer) => ({ anchor: { kind: 'storage-program', locator: compositeVerificationAddress(jobId, party) }, signer, contentHash: digest(party) });

function fixture(kind = 'rfq', wireProfile = profile) {
  const rfq = kind === 'rfq';
  const listing = {
    dacsVersion: '1', listingId: 'report', listingVersion: 1,
    seller: { identity: identity(seller), displayName: 'Report', publicEndpoint: 'https://seller.example.test' },
    offering: { title: 'Report', description: 'Report', category: 'data.test', tags: ['report'],
      deliverable: { kind: 'storage-program', accessModel: 'public', expectedSizeBytes: 1024 } },
    buyerRequirement: { requirementVersion: '1', required: [] },
    pipeline: [rfq ? { kind: 'negotiate-rfq', parameters: { maxTurns: 4, timeoutSec: 300, rfqInitiator: 'buyer' } } : { kind: 'negotiate-fixed-price' },
      { kind: 'commit-payee-bound-agreement' }, { kind: 'pay-dem', parameters: { rail: rail.railId } }, { kind: 'deliver-storage-program' }],
    pricing: rfq ? { kind: 'negotiable', bandCenter: price, minPct: 20, maxPct: 10 } : { kind: 'fixed', price },
    acceptedRails: [rail], terms: { deadlineSecAfterCommit: 21600 }, validity: { notBefore: time - 1, notAfter: time + 86400000 },
    signature: { algorithm: 'ed25519', signer: seller, value: Buffer.alloc(64, 7).toString('base64url') },
  };
  const pin = { listingId: 'report', version: 1, contentHash: contentHash(listing) };
  const operation = { accountId: 'local', id: 'purchase', terms: { buyer: { wallet }, seller: { claim: seller, payee }, protocol: { jobId },
    listing: pin, ...(rfq ? {} : { price: fixed.price }) } };
  const options = { operation, buyerBundle, listing, ...(rfq ? {} : { generatedAt: time }) };
  const challenge = { source: AGREEMENT_CONTEXT_SOURCE, wallet, jobId, buyer, seller, listingPin: pin, rail, payee, ...(rfq ? {} : fixed) };
  const scope = { ...challenge, buyerBundleHash };
  const input = { jobId, verifiedListing: { disposition: 'verified', listing, pin }, selectedRail: rail,
    buyer: { identityBundle: buyerBundle, vetRecordRef: vet(buyer, seller) }, seller: { identityBundle: listing.seller.identity, vetRecordRef: vet(seller, buyer) },
    payoutBindings: [{ railId: rail.railId, phaseIndex: 2, payeeAddress: payee }], ...(rfq ? {} : { generatedAt: time }) };
  const answer = { disposition: 'present', value: { scope, input } };
  const payload = (path, value) => ({ path, jobId, buyer, seller, listingPin: pin, agreementHash: digest(value), expiresAt: time + 5000, profile: wireProfile });
  return { listing, pin, options, challenge, scope, answer, payload };
}

test('Scope preserves the exact saved, sent and restored bytes for each pin', async () => {
  for (const fields of [RFQ_CHALLENGE_SCOPE_KEYS, SELLER_RFQ_CHALLENGE_SCOPE_KEYS]) assert.deepEqual(sorted(fields), sorted(challengeKeys));
  for (const fields of [RFQ_WIRE_SCOPE_KEYS, SELLER_RFQ_CONTEXT_SCOPE_KEYS]) assert.deepEqual(sorted(fields), sorted([...challengeKeys, 'buyerBundleHash']));
  assert.deepEqual(WIRE_SCOPE_KEYS, SELLER_CONTEXT_SCOPE_KEYS);
  for (const kind of ['rfq', 'fixed']) {
    const { options, challenge, scope, answer } = fixture(kind);
    const saved = agreementChallengeScope({ ...options, buyer });
    assert.deepEqual(saved, challenge);
    const local = agreementContextScope(options);
    assert.deepEqual(local, { ...scope, account: 'local', operation: 'purchase' });
    // A fixed price is held to its exact fields only for a two-sided order. An ordinary one keeps the Phase 0 form.
    const twoSided = kind === 'fixed';
    const wire = contextWireScope(JSON.parse(JSON.stringify(local)), kind, twoSided);
    if (twoSided) assert.deepEqual(contextWireScope(local), wire);
    assert.equal(canonicalize(wire), canonicalize(scope));
    assert.deepEqual(sellerContextChallengeScope(wire), challenge);
    assert.equal(sellerContextScopeHash(saved), digest(challenge));
    assert.equal(sellerContextScopeHash(wire), digest(scope));
    assert.notEqual(digest(challenge), digest(scope));
    const resolver = createAgreementContextResolver({ authority: 'test:operator' });
    let sent;
    const result = await resolveAgreementContext(resolver, { ...options, sendContextBody: body => { sent = body; return answer; } });
    assert.deepEqual(sent, { scope, buyerIdentityBundle: buyerBundle });
    assert.equal(result.disposition, 'present', result.reason);
    assert.deepEqual(result.scope, local);
    assert.deepEqual(captureAuthenticatedAgreementContextAnswer(answer, options).scope, scope);
    assert.throws(() => contextWireScope(local, kind === 'rfq' ? 'fixed' : 'rfq', !twoSided));
    for (const field of Object.keys(local)) {
      const bad = { ...local };
      delete bad[field];
      assert.throws(() => contextWireScope(bad, kind, twoSided), field);
    }
  }
});

test('Scope requires pinned terms, an exact echo and the matching party and payment input', async () => {
  const { options, answer } = fixture();
  for (const extra of [{ price: null }, { price: 0 }, { price: fixed.price }, { generatedAt: time }, { agreementHash: null }]) {
    const changed = structuredClone(options);
    Object.assign(changed.operation.terms, extra);
    assert.throws(() => agreementChallengeScope({ ...changed, buyer }));
    assert.equal(captureAuthenticatedAgreementContextAnswer({ ...answer, value: { ...answer.value, scope: { ...answer.value.scope, ...extra } } }, options).disposition, 'rejected');
  }
  const priced = fixture('fixed').options;
  priced.operation.terms.protocol.partyCheck = 'two-sided';
  assert.doesNotThrow(() => agreementChallengeScope({ ...priced, buyer }));
  delete priced.operation.terms.price;
  assert.throws(() => agreementChallengeScope({ ...priced, buyer }));
  for (const mutate of [o => { o.operation.terms.seller.payee = wallet; }, o => { o.listing.pricing.maxPct++; }, o => { o.generatedAt = time; }]) {
    const changed = structuredClone(options);
    mutate(changed);
    assert.equal(captureAuthenticatedAgreementContextAnswer(answer, changed).disposition, 'rejected');
  }
  for (const mutate of [i => { i.generatedAt = null; }, i => { i.price = price; }, i => { delete i.buyer; }, i => { i.payoutBindings[0].payeeAddress = wallet; },
    i => { i.selectedRail.railVersion++; }, i => { i.verifiedListing.listing.pricing.minPct++; }, i => { i.buyer.vetRecordRef.signer = buyer; },
    i => { i.seller.identityBundle = buyerBundle; }]) {
    const changed = structuredClone(answer);
    mutate(changed.value.input);
    assert.equal(captureAuthenticatedAgreementContextAnswer(changed, options).disposition, 'rejected');
  }
  const resolver = createAgreementContextResolver({ authority: 'test:operator' });
  const request = { scope: agreementContextScope(options), buyerIdentityBundle: buyerBundle };
  const bad = structuredClone(answer);
  bad.value.input.generatedAt = time;
  await assert.rejects(resolver.resolve(request, { kind: 'rfq', sendContext: () => bad }), { code: 'agreement_context_request_mismatch' });
  const route = { kind: 'rfq', sendContext() { route.kind = 'fixed'; return bad; } };
  await assert.rejects(resolver.resolve(request, route), { code: 'agreement_context_request_mismatch' });
  let calls = 0;
  await assert.rejects(resolver.resolve(request, { twoSided: true, sendContext: () => { calls++; } }), { code: 'agreement_context_request_invalid' });
  assert.equal(calls, 0);
});

function request(f, challenge = false, scope = challenge ? f.challenge : f.scope) {
  const path = challenge ? paths.contextChallenge : paths.context;
  const body = challenge ? { scope } : { scope, buyerIdentityBundle: buyerBundle };
  const header = { ...f.payload(path, scope), version: '1', kind: 'request', method: 'POST',
    nonce: Buffer.alloc(18, challenge ? 1 : 2).toString('base64url'), bodyHash: digest(body) };
  return { path, header, body, rawBody: Buffer.from(canonicalize(body)), method: header.method };
}

test('Scope validates each pinned challenge and context before issue', async () => {
  for (const kind of ['rfq', 'fixed']) {
    const f = fixture(kind), other = kind === 'rfq' ? 'fixed' : 'rfq';
    const support = contextSupport(f.listing);
    assert.equal(support.kind ?? 'fixed', kind);
    const terms = { seller, pin: f.pin, support, now, newOrdersUntil: time };
    const problem = (scope, hash = null) => scopeTermsProblem(scope, hash, terms);
    assert.equal(problem(f.challenge), null);
    assert.equal(problem(f.scope, buyerBundleHash), null);
    assert.equal(problem({ ...f.challenge, wallet: payee }), 'context_scope_invalid');
    assert.equal(problem({ ...f.challenge, payee: wallet }), 'context_scope_invalid');
    assert.equal(problem(f.scope, digest('different')), 'context_scope_invalid');
    assert.equal(problem({ ...f.challenge, listingPin: fixture(other).pin }), 'context_scope_invalid');
    assert.equal(scopeTermsProblem(f.challenge, null, { ...terms, newOrdersUntil: time - 1 }), 'context_generated_at');
    for (const challenge of [true, false]) {
      const expected = challenge ? f.challenge : f.scope;
      const check = (scope, selected = kind) => {
        const { header, body } = request(f, challenge, scope);
        validateBody(header, body, { kind: selected });
      };
      check(expected);
      assert.throws(() => check(expected, other));
      const wrong = { ...expected, ...fixed };
      if (kind === 'fixed') { delete wrong.price; delete wrong.generatedAt; }
      assert.throws(() => check(wrong));
      assert.equal(problem(wrong, challenge ? null : buyerBundleHash), 'context_scope_invalid');
      for (const field of Object.keys(expected)) {
        const missing = { ...expected };
        delete missing[field];
        assert.throws(() => check(missing), field);
      }
      for (const extra of [{ extra: null }, { agreementHash: null }, ...(kind === 'rfq' ? [{ price: null }, { price: 0 }, fixed, { generatedAt: time }] : [])]) {
        assert.throws(() => check({ ...expected, ...extra }));
      }
    }
    const route = createSellerContextRoute({ listing: f.listing, assertBuyerAccess() {}, now, reserveTalk: kind === 'rfq' ? assert.fail : undefined });
    const issue = (_, hash, expiry) => { expiry.assertStillLive(); return { hash, expiresAt: time + 1 }; };
    const wire = { binding: { profile }, local: () => ({}), tuple: () => null, ready: () => true, stopped: () => false, now, store: { challenges: { issue } } };
    const issued = await route.challengeOnWire(wire, { ...request(f, true), onOpened() {} });
    assert.equal(issued.hash, digest(f.challenge));
  }
});

test('A range challenge requires a reservation hook and a current order window at issue', async () => {
  const f = fixture();
  let at = time, issues = 0;
  const wire = { binding: { profile }, local: () => ({}), tuple: () => null, ready: () => true, stopped: () => false, now: () => at,
    store: { challenges: { issue() { issues++; } } } };
  const challenge = options => createSellerContextRoute({ listing: f.listing, now: wire.now, newOrdersUntil: time,
    assertBuyerAccess() {}, ...options }).challengeOnWire(wire, { ...request(f, true), onOpened() {} });
  await assert.rejects(challenge({}), { code: 'session_admission_unavailable', status: 503 });
  await assert.rejects(challenge({ reserveTalk: assert.fail, assertBuyerAccess() { at++; } }), { code: 'context_generated_at', status: 409 });
  assert.equal(issues, 0);
});

test('Scope reconstructs the admitted request and completed context under the same pin', () => {
  for (const kind of ['rfq', 'fixed']) {
    const f = fixture(kind);
    const row = { jobId, buyer, seller, listingPin: f.pin, state: 'settled', contextOutcome: 'success', contextScopeHash: digest(f.scope) };
    const firstAdmission = { checkedAt: time, challengeExpiresAt: time + 1, ...(kind === 'fixed' ? { generatedAt: time } : {}) };
    const accepted = { buyerBundleText: canonicalize(buyerBundle), firstAdmission };
    const outcome = { status: 200, text: canonicalize(f.answer) };
    const records = createSellerContextRecords({ listing: f.listing, admission: () => row, acceptedPresentation: () => accepted, contextOutcome: () => outcome });
    const exact = { jobId, buyerBundle, ...(kind === 'fixed' ? { generatedAt: time } : {}) };
    assert.equal(records.exactRequest(exact), true);
    assert.deepEqual(records.retainedBody(jobId), request(f).body);
    assert.deepEqual(records.completedScope({ jobId, buyer }), f.scope);
    if (kind === 'rfq') {
      firstAdmission.checkedAt = -1;
      assert.equal(records.retainedBody(jobId), null);
      firstAdmission.checkedAt = firstAdmission.challengeExpiresAt;
      assert.deepEqual(records.retainedBody(jobId), request(f).body);
    }
    if (kind === 'rfq') { exact.generatedAt = null; firstAdmission.generatedAt = time; }
    else { delete exact.generatedAt; delete firstAdmission.generatedAt; }
    assert.equal(records.exactRequest(exact), false);
    assert.equal(records.retainedBody(jobId), null);
    const wrong = { ...f.scope, ...fixed };
    if (kind === 'fixed') { delete wrong.price; delete wrong.generatedAt; }
    row.contextScopeHash = digest(wrong);
    outcome.text = canonicalize({ disposition: 'present', value: { ...f.answer.value, scope: wrong } });
    assert.equal(records.completedScope({ jobId, buyer }), null);
  }
});

function storeFile(t, delegatedKeys = false) {
  const directory = mkdtempSync(join(tmpdir(), 'context-'));
  const path = join(directory, 'store.sqlite');
  let store;
  t.after(() => { store?.close(); rmSync(directory, { recursive: true, force: true }); });
  return () => {
    store?.close();
    store = createSellerTransportStore({ path, now, delegatedKeys });
    return store;
  };
}

// Supply the host's pinned challenge fields and support to the session modules. Proof and custody are fixture ports.
async function sessionModules(kind) {
  const selector = registerHooks({
    resolve(specifier, context, next) {
      const parent = context.parentURL;
      const session = parent?.endsWith('/seller-delegated-sessions.mjs?' + kind);
      const keys = parent?.endsWith('/seller-delegated-keys.mjs?' + kind);
      let source;
      if (kind === 'rfq' && (session || keys) && specifier === './seller-transport-auth.mjs') {
        const auth = JSON.stringify(next(specifier, context).url);
        source = 'export * from ' + auth + '; export { SELLER_RFQ_CONTEXT_SCOPE_KEYS as SELLER_CONTEXT_SCOPE_KEYS } from ' + auth;
      }
      if (session && specifier === './listing.mjs') {
        source = 'export { contextSupport as purchaseSupport } from ' + JSON.stringify(next('./seller-context-route.mjs', context).url)
          + '; export { normalizeDemAmount } from ' + JSON.stringify(next(specifier, context).url) + '; export const verifyComponent = () => true;';
      }
      if (session && specifier === './seller-session-answer.mjs') {
        source = 'export const completeSessionAnswer = ({ internals, requestId }) => internals.finish(requestId);';
      }
      if (session && specifier === '@kynesyslabs/dacs') {
        source = 'export * from ' + JSON.stringify(next(specifier, context).url) + '; export const isSupportedKind = () => true; export const checkPresentation = () => ({ ok: true });';
      }
      return source ? { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(source) } : next(specifier, context);
    },
  });
  try {
    const { createDelegatedSessionRoutes } = await import('../../dacs-seller/src/dacs/seller-delegated-sessions.mjs?' + kind);
    const { sellerSessionStore } = await import('../../dacs-seller/src/dacs/seller-delegated-keys.mjs?' + kind);
    const { sellerCapabilityStore } = await import('../../dacs-seller/src/dacs/seller-delegated-capabilities.mjs');
    return { createDelegatedSessionRoutes, sellerSessionStore, sellerCapabilityStore };
  } finally { selector.deregister(); }
}

async function beginSession(t, kind) {
  const { createDelegatedSessionRoutes, sellerSessionStore, sellerCapabilityStore } = await sessionModules(kind);
  const f = fixture(kind), transport = storeFile(t, true)(), lease = {};
  transport.bind({ seller, kind, listingPin: f.pin, ...endOf(kind) });
  const { db, transaction, range } = sellerStoreInternals(transport);
  const claim = 'did:demos:agent:' + 'ef'.repeat(32), expiresAt = time + 3600000;
  let at = time;
  const session = { buyer, seller, listingPin: f.pin, jobId, contextScopeHash: digest(f.challenge), agreementHash: null, route: paths.context, expiresAt };
  const tx = {
    db, assertLease: value => assert.equal(value, lease),
    readSession(id) {
      const row = db.prepare('SELECT claim, generation, status, expiresAt, revision FROM seller_delegated_keys WHERE jobId = ?').get(id);
      return row && { ...row, scope: session };
    },
  };
  const internals = { ...tx, range, now: () => at, registerSchema: (_, sql) => db.exec(sql), transaction: work => transaction(() => work(tx)),
    seal: bytes => ({ ciphertext: Buffer.from(bytes), nonce: Buffer.alloc(1) }), open: row => Buffer.from(row.ciphertext),
    finish(requestId) {
      const { revision } = store.readAnswerRow({ seller, requestId, lease });
      return transaction(() => store.completeAnswerRow({ tx, seller, requestId, expectedRevision: revision, proofHeader: 'proof', lease }));
    } };
  const store = sellerSessionStore(internals), capabilityStore = sellerCapabilityStore(internals);
  const sessions = { begin(input) {
    assert.deepEqual(input, { jobId, buyer, listingPin: f.pin, expiresAt });
    db.prepare("INSERT INTO seller_delegated_keys VALUES (?, ?, ?, ?, ?, X'01', X'02', 1, 0, ?, 'live', 1)")
      .run(jobId, buyer, seller, canonicalize(f.pin), claim, expiresAt);
    return { claim };
  } };
  const { handlers } = createDelegatedSessionRoutes({ listing: f.listing, store, sessions, internals, capabilityStore, wire: { store: transport, range, stopped: () => false },
    publicEndpoint: f.listing.seller.publicEndpoint, hostLease: lease, now: internals.now, maxStartsPerHour: 10,
    context: { orderRefusal: null } }); // as the host on a deployment with a proven window
  const send = (route, body) => handlers['/dacs/v1/sessions/' + route]({ body, rawBody: Buffer.from(canonicalize(body)), signal: new AbortController().signal });
  const begin = challengeScope => {
    const scope = { ...session, contextScopeHash: digest(challengeScope) };
    const payload = { requestId: 'begin', jobId, buyer, seller, listingPin: f.pin, scopeHash: digest(scope), expiresAt };
    return send('begin', { requestId: 'begin', scope, challengeScope, buyerProof: { payload, signature: 'proof' } });
  };
  const wrong = { ...f.challenge, ...fixed };
  if (kind === 'fixed') { delete wrong.price; delete wrong.generatedAt; }
  await assert.rejects(begin(wrong), { code: 'peer_context_mismatch' });
  assert.equal((await begin(f.challenge)).status, 200);
  const frozen = store.readFrozenBegin({ seller, jobId, claim, scope: session, lease });
  assert.deepEqual(frozen.challengeScope, f.challenge);
  const delegation = { payload: { expiresAt }, signature: Buffer.alloc(64, 5).toString('base64url') };
  const route = '/dacs/v1/sessions/bootstrap', requestId = 'bootstrap', bodyHash = digest(requestId);
  const bootstrap = { seller, jobId, buyer, requestId, route, bodyHash, delegationHash: store.delegationDigest(delegation),
    scope: frozen.scope, scopeHash: frozen.scopeHash, challengeScope: frozen.challengeScope, lease };
  assert.throws(() => store.reservePreCapability({ ...bootstrap, challengeScope: wrong }), { code: 'seller_session_request_invalid' });
  const { revision } = store.reservePreCapability(bootstrap);
  const requestBase = { requestId, method: 'POST', path: route, route, bodyHash, wireBodyHash: null, jobId, buyer, seller,
    listingPin: f.pin, contextScopeHash: session.contextScopeHash, agreementHash: null, generation: null };
  const onIssueWithin = store.bootstrapAnswerOnIssue({ seller, requestId, requestBase, delegationExpiresAt: expiresAt, expectedRevision: revision, lease });
  const context = createSellerContextRoute({ listing: f.listing, assertBuyerAccess() {}, now, reserveTalk: assert.fail });
  const wire = { store: transport, binding: { profile }, local: () => ({}), tuple: () => null, ready: () => true, stopped: () => false, now };
  const issued = await context.challengeOnWire(wire, { ...request(f, true), onOpened() {}, onIssueWithin });
  internals.finish(requestId);
  const create = (scope = session) => send('identity', { requestId: 'identity', claim, scope, delegation, sessionNonce: issued.sessionNonce,
    buyerIdentityBundle: { ...buyerBundle, sessionNonce: issued.sessionNonce } });
  return { session, create, expire: () => { at = issued.expiresAt; }, generation: () => tx.readSession(jobId).generation };
}

test('Session begin and command creation bind each pinned challenge and require a live nonce', async t => {
  for (const kind of ['rfq', 'fixed']) {
    const h = await beginSession(t, kind);
    await assert.rejects(h.create({ ...h.session, contextScopeHash: digest('other') }), { code: 'seller_session_request_conflict' });
    assert.equal(h.generation(), 0);
    const answer = await h.create();
    assert.equal(answer.status, 200);
    const { scope } = JSON.parse(answer.bodyBytes);
    assert.equal(scope.contextScopeHash, h.session.contextScopeHash);
    assert.equal(scope.agreementHash, null);
    assert.equal(h.generation(), 1);
    const late = await beginSession(t, kind);
    late.expire();
    assert.equal((await late.create()).status, 409);
    assert.equal(late.generation(), 0);
  }
});

function host(t, kind, { missing = false, expiresAt = time + 1, storeKind = kind, reserve, clock = now, newOrdersUntil, stopped = () => false, acceptedAt } = {}) {
  // The released TP-1 request signs five fields. Participant admission still carries the module tuple.
  const profile = PUBLIC_PROFILE.revision === 'TP-1' ? PUBLIC_PROFILE : { ...PUBLIC_PROFILE, modules: SELLER_PROFILE.documentVersions };
  const f = fixture(kind, profile), store = storeFile(t)(), calls = [];
  store.bind({ seller, listingPin: f.pin, kind: storeKind, ...endOf(storeKind) });
  let row = null, reservation = null;
  const ledger = {
    retained: () => row ? { state: 'accepted', nonce: 'trial', presentationHash: row.presentationHash, accepted: row.accepted } : { nonce: 'trial', expiresAt },
    attempt: (_input, check) => {
      const answer = row ? { kind: 'continuation', accepted: row.accepted } : { kind: 'validate' };
      check(answer, undefined, true);
      return row ? answer : { kind: 'owner', owner: 'trial' };
    },
    recordFailed() {},
  };
  const admissionTransaction = {
    addAcceptanceHook() {}, admissionRecord: () => row, runningCheck: () => true,
    begin(input) {
      calls.push('admission');
      row = { ...input, state: 'running', rev: 1 };
      if (acceptedAt !== undefined) row.accepted.firstAdmission.checkedAt = acceptedAt;
    },
    reserveContext() {
      calls.push('reserve');
      return { attempt: 1, rev: 1, effect: { state: calls.includes('vet') ? 'recover' : 'new', leaseUntil: time + 1000 }, complete() {} };
    },
    jobEffectMutex: () => ({ run: work => work() }),
  };
  const participants = [['buyer', buyer], ['seller', seller]].map(([role, claim]) => ({
    role, claim, standardRevision: SELLER_PROFILE.standardRevision, documentVersions: SELLER_PROFILE.documentVersions,
  }));
  const wire = { bindPlannedAgreementReader: reader => reader, binding: { profile }, journal: {}, local: () => ({}), tuple: () => profile, store,
    admitPresentation: () => ({ disposition: 'admitted', buyer, buyerBundleHash, jobId, listingPin: f.pin, participants }) };
  const provider = {
    bindRetainedScope: () => ({ sellerBundlePresentedBy: seller }),
    resolveBuyer() { calls.push('vet'); return f.answer; },
    recoverBuyer(body) { calls.push('recover'); assert.deepEqual(body, request(f).body); return f.answer; },
  };
  const reserveTalk = ({ continuation, ...scope }) => {
    calls.push(continuation ? 'match' : 'talk');
    if (reserve) return reserve();
    if (!continuation) reservation = scope;
    return canonicalize(scope) === canonicalize(reservation);
  };
  const savedEvaluation = (job) => ({ session: { job, parties: { buyer, seller }, profile }, evaluator: seller, subject: buyer, requirement: sha256Hex('TEST-req') });
  const route = createWireSellerContextRoute({ listing: f.listing, wire, store, ledger, admissionTransaction, provider, knownJob: null, savedEvaluation,
    checkAnswer: (bundle, challenge) => ({ presented: { for: challenge.for, challenge: digest(challenge), bundle }, claims: [] }),
    assertBuyerAccess: () => { calls.push('policy'); }, coordinator: { reserveCoordinated() {} }, capacity: store.boundCapacity,
    ready: () => true, stopped, now: clock, newOrdersUntil, monotonicNow: now, trackContextWork: work => work(), reserveTalk: missing ? undefined : reserveTalk });
  return { calls, run: () => route.handleContext(request(f)), first: () => row?.accepted.firstAdmission,
    settle({ status, text }) {
      row.state = 'settled';
      wire.journal.view = { state: 'completed', binding: wireOperationBinding(request(f).header), outcome: { status, text } };
    },
    revalidate: () => route.revalidateContextOutcome({ jobId, outcome: { status: 200, text: canonicalize(f.answer) } }),
    reservation: () => reservation, mismatch: () => { reservation = { jobId: 'other' }; }, f };
}

test('Scope checks policy, reserves and admits in order and matches the reservation before recovery', async t => {
  for (const kind of ['rfq', 'fixed']) {
    const h = host(t, kind);
    const start = await h.run();
    assert.equal(start.status, 200, start.text);
    assert.deepEqual(h.calls, ['policy', ...(kind === 'rfq' ? ['talk'] : []), 'admission', 'reserve', 'vet']);
    assert.deepEqual(h.first(), { checkedAt: time, challengeExpiresAt: time + 1, ...(kind === 'fixed' ? { generatedAt: time } : {}) });
    const replay = await h.run();
    assert.equal(replay.status, 200, replay.text);
    assert.deepEqual(h.calls.slice(kind === 'rfq' ? -4 : -3), ['policy', ...(kind === 'rfq' ? ['match'] : []), 'reserve', 'recover']);
    if (kind === 'rfq') {
      assert.deepEqual(h.reservation(), { jobId, buyer, seller, listingPin: h.f.pin, contextScopeHash: digest(h.f.scope) });
      h.mismatch();
      const before = h.calls.length;
      assert.equal((await h.run()).status, 503);
      assert.deepEqual(h.calls.slice(before), ['policy', 'match']);
      await assert.rejects(h.revalidate(), { code: 'session_admission_unavailable' });
      assert.deepEqual(h.calls.slice(before), ['policy', 'match', 'match']);
    }
  }
});

function refusal(result, status, code) {
  assert.equal(result.status, status, result.text);
  assert.equal(JSON.parse(result.text).error, code);
}

test('A range requires a reservation hook and a live presentation at admission', async t => {
  for (const options of [{ missing: true }, { expiresAt: time }]) {
    const h = host(t, 'rfq', options);
    const result = await h.run();
    if (options.missing) refusal(result, 503, 'session_admission_unavailable');
    else refusal(result, 408, 'peer_expired');
    assert.deepEqual(h.calls, options.missing ? ['policy'] : ['policy', 'talk']);
    assert.equal(h.first(), undefined);
  }
});

test('Range admission requires a true reservation result and handles hook errors', async t => {
  for (const reserve of [() => false, () => { throw new Error('unavailable'); }, async () => 1, () => ({}), () => 'true']) {
    const h = host(t, 'rfq', { reserve });
    refusal(await h.run(), 503, 'session_admission_unavailable');
    assert.deepEqual(h.calls, ['policy', 'talk']);
  }
});

test('A pending reservation reaches the buyer policy deadline before admission', async t => {
  const h = host(t, 'rfq', { reserve: () => new Promise(() => {}) });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const result = h.run();
  await setImmediate();
  assert.deepEqual(h.calls, ['policy', 'talk']);
  t.mock.timers.tick(9999);
  assert.equal(await Promise.race([result, setImmediate('pending')]), 'pending');
  t.mock.timers.tick(1);
  const answer = await Promise.race([result, setImmediate('pending')]);
  assert.notEqual(answer, 'pending');
  refusal(answer, 503, 'session_admission_unavailable');
  assert.deepEqual(h.calls, ['policy', 'talk']);
});

test('Range admission checks the order window after reserving the talk', async t => {
  let at = time;
  const h = host(t, 'rfq', { newOrdersUntil: time, expiresAt: time + 2, clock: () => at, reserve() { at++; return true; } });
  refusal(await h.run(), 409, 'context_generated_at');
  assert.deepEqual(h.calls, ['policy', 'talk']);
});

test('A stop during the talk reservation takes effect before admission', async t => {
  let stopped = false;
  const h = host(t, 'rfq', { stopped: () => stopped, reserve() { stopped = true; return true; } });
  refusal(await h.run(), 503, 'seller_stopped');
  assert.deepEqual(h.calls, ['policy', 'talk']);
});

test('A late acceptance recovers and replays its settled answer only for the same reservation', async t => {
  const h = host(t, 'rfq', { acceptedAt: time + 2 });
  const first = await h.run();
  assert.equal(first.status, 200, first.text);
  assert.equal((await h.run()).status, 200);
  assert.deepEqual(h.calls.slice(-4), ['policy', 'match', 'reserve', 'recover']);
  h.settle(first);
  assert.deepEqual(await h.run(), first);
  assert.deepEqual(h.calls.slice(-3), ['policy', 'match', 'recover']);
  h.mismatch();
  const before = h.calls.length;
  refusal(await h.run(), 503, 'session_admission_unavailable');
  assert.deepEqual(h.calls.slice(before), ['policy', 'match']);
});

test('A wire context route requires the store and Listing to select the same kind', t => {
  for (const [kind, storeKind] of [['fixed', 'rfq'], ['rfq', 'fixed']]) {
    assert.throws(() => host(t, kind, { storeKind }), { name: 'TypeError', message: /same purchase kind/ });
  }
});

function accounting(open, f) {
  let index = 0;
  return (path, agreementHash) => {
    const payload = { ...f.payload(path, f.scope), agreementHash, version: '1', kind: 'request', method: 'POST',
      nonce: Buffer.alloc(18, ++index).toString('base64url'), bodyHash: digest({ jobId }) };
    const payment = path === paths.payments ? { txHash: digest('payment') } : {};
    return open().reservationAccounting.reserveAccounted({ payload, route: path, keepProfile: profile, operationId: wireOperationId(payload),
      paymentTx: payment.txHash, checked: { body: payment, reserve: () => ({ state: 'new' }) } });
  };
}

test('A reopened store retains the purchase kind and requires its bound final readers', async t => {
  for (const kind of ['rfq', 'fixed']) {
    const f = fixture(kind), reopen = storeFile(t), binding = { seller, listingPin: f.pin, kind, ...endOf(kind) };
    reopen().bind(binding);
    const store = reopen(), charge = accounting(() => store, f);
    assert.throws(() => store.bind({ ...binding, ...endOf('rfq'), kind: kind === 'rfq' ? 'fixed' : 'rfq' }), /another seller, Listing or schema/);
    if (kind === 'rfq') {
      await assert.rejects(charge(paths.proposals, digest('proposal')), { code: 'peer_unknown_job' });
      await assert.rejects(charge(paths.commitments, digest('final')), { code: 'peer_unknown_job' });
    } else await assert.rejects(charge(entry, digest(f.scope)), { code: 'peer_job_conflict' });
    store.bind(binding);
  }
});

test('Scope counts entry against settled context and creates the job for the exact saved and bound Agreement', async t => {
  const f = fixture(), reopen = storeFile(t), scopeHash = digest(f.scope);
  let store = reopen(), retained = null, bound = null;
  const charge = accounting(() => store, f);
  const parties = [{ role: 'buyer', primaryClaim: buyer }, { role: 'seller', primaryClaim: seller }];
  const draft = { jobId, listingRef: f.pin, derivedFromPattern: 'rfq', parties };
  const signatures = [buyer, seller].map((party, index) => ({ party, algorithm: 'ed25519', value: Buffer.alloc(64, index + 1).toString('base64url') }));
  const final = { ...draft, signatures }, hash = contentHash(final);
  const binding = { seller, listingPin: f.pin, kind: 'rfq', ...endOf('rfq'), transportAgreementOf: id => id === jobId ? retained : null,
    boundAgreementHashOf: id => id === jobId ? bound : null };
  store.bind(binding);
  const { db, transaction, keepPurchaseProfileWithin } = sellerStoreInternals(store);
  const saved = () => sellerStoreInternals(store).db.prepare('SELECT context FROM peer_jobs WHERE job = ?').get(jobId);
  const owner = () => sellerStoreInternals(store).db.prepare('SELECT agreement_hash FROM kit_job_owners WHERE job = ?').get(jobId);
  const settle = (state, contextOutcome) => {
    const record = { jobId, buyer, seller, listingPin: f.pin, state, contextOutcome, contextScopeHash: scopeHash };
    db.prepare('INSERT OR REPLACE INTO kit_context_admissions VALUES (?, ?, ?, ?, ?, ?)').run(jobId, buyer, time, state, 1, JSON.stringify(record));
  };
  transaction(() => keepPurchaseProfileWithin(jobId, profile));
  await charge(paths.context, scopeHash);
  const conflict = { code: 'peer_job_conflict' }, unknown = { code: 'peer_unknown_job' };
  await assert.rejects(charge(entry, scopeHash), conflict);
  settle('running', null);
  await assert.rejects(charge(entry, scopeHash), conflict);
  settle('settled', 'other');
  await assert.rejects(charge(entry, scopeHash), conflict);
  settle('settled', 'success');
  await assert.rejects(charge(entry, digest(f.challenge)), conflict, 'entry must match the settled context hash');
  await charge(entry, scopeHash);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM kit_reservations WHERE route = ?').get(entry).n, 1);
  assert.equal(saved(), undefined);
  assert.equal(owner().agreement_hash, null);
  for (const path of [paths.proposals, paths.payments, paths.commitmentSignature, paths.commitments]) await assert.rejects(charge(path, hash), unknown);
  bound = hash;
  await assert.rejects(charge(paths.commitments, hash), unknown);
  retained = { ...final, jobId: 'other' };
  await assert.rejects(charge(paths.commitments, hash), unknown);
  assert.equal(contentHash(draft), hash);
  for (const [name, candidate] of [
    ['unsigned', draft], ['buyer only', { ...draft, signatures: signatures.slice(0, 1) }],
    ['same party', { ...draft, signatures: [signatures[0], signatures[0]] }],
    ['third entry', { ...draft, signatures: [...signatures, signatures[0]] }],
    ['empty signature', { ...draft, signatures: [signatures[0], { ...signatures[1], value: '' }] }],
  ]) {
    retained = candidate;
    await assert.rejects(charge(paths.commitments, hash), unknown, name);
  }
  retained = { ...final, signatures: [...signatures].reverse() };
  bound = scopeHash;
  await assert.rejects(charge(paths.commitments, hash), unknown);
  bound = hash;
  await assert.rejects(charge(paths.commitments, digest('other')), unknown);
  store = reopen();
  await assert.rejects(charge(paths.commitments, hash), unknown);
  store.bind(binding);
  assert.equal(saved(), undefined);
  assert.equal(owner().agreement_hash, null);
  await charge(paths.commitments, hash);
  assert.equal(JSON.parse(saved().context).agreementHash, hash);
  await charge(entry, scopeHash);
  assert.equal(owner().agreement_hash, hash);
  await assert.rejects(charge(paths.commitments, scopeHash), conflict);
});
