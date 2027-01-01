import assert from 'node:assert/strict';
import test from 'node:test';
import { register } from 'node:module';
import '../../../test/wire/privateProfile.mjs';

register('./helpers/approval-release.mjs', import.meta.url, { data: {} });
const { world: wireWorld, JOB, T0 } = await import('./helpers/wire-client-fixture.mjs');
const { accountId, world, reopen, now } = await import('./helpers/unpaid-world.mjs');
const { join, second } = await import('./helpers/two-sided-orders.mjs');
const { canonicalize, contentHash, sha256Hex } = await import('@kynesyslabs/dacs');
const { RELEASE_BLOCKS } = await import('@kynesyslabs/dacs/evidence');
const { admitParticipant } = await import('@kynesyslabs/dacs/ingress/v1');
const { DACS_SELLER_HTTP_HEADER: header, DACS_SELLER_HTTP_PATHS: routes, wireEnvelopeSigningBytes, wireRequestHash } = await import('@kynesyslabs/dacs/wire');
const { composePurchaseChecks } = await import('../src/host/purchase-checks.mjs');
const { createSqlitePurchaseStore } = await import('../src/seams/purchase-store-not-wired.mjs');
const { createSellerRequestRecords } = await import('../src/dacs/protocol-purchases.mjs');
const { createSellerSessionCommandClient } = await import('../src/dacs/seller-session-command-client.mjs');
const { delegatedCommandBody, commandExpectation } = await import('../src/dacs/delegated-commands.mjs');
const { sealedSessionAnswer, sessionRequestKey } = await import('../src/dacs/seller-session-records.mjs');

const encode = value => Buffer.from(canonicalize(value)).toString('base64url');
const signed = (payload, key) => ({ payload, signature: key.sign(wireEnvelopeSigningBytes(payload)).toString('base64url') });
const route = routes.contextChallenge, requestId = 'ask', key = sessionRequestKey(requestId);
const expiresAt = T0 + 600000, challenge = { sessionNonce: sha256Hex('session'), expiresAt };

function response(f, expected) {
  const request = { ...expected.request, wireBodyHash: sha256Hex('{}'), nonce: Buffer.alloc(24, 3).toString('base64url'), expiresAt: T0 + 10000 };
  const payload = { version: '1', kind: 'request', method: 'POST', path: route, jobId: JOB, buyer: f.buyer.claim,
    seller: f.seller.claim, listingPin: f.pin, profile: f.binding.profile, nonce: request.nonce, expiresAt: request.expiresAt,
    bodyHash: request.wireBodyHash, agreementHash: request.contextScopeHash };
  const envelope = { ...signed(payload, f.session), delegation: f.delegation };
  const body = Buffer.from(canonicalize({ request, result: { answer: challenge } }));
  const peer = signed({ ...payload, kind: 'response', bodyHash: sha256Hex(body), requestHash: wireRequestHash(payload), status: 200 }, f.seller);
  return { status: 200, body, headers: { [header]: encode(peer), 'x-dacs-derived-request': encode({ request, envelope }) } };
}

async function exchange(w, f, prepared, ordinary = false) {
  const buyer = f.buyer.claim, seller = f.seller.claim;
  const jobId = JOB, scope = { jobId, buyer, seller, listingPin: f.pin, contextScopeHash: sha256Hex('scope'), expiresAt };
  const terms = { buyer: { wallet: f.buyer.address, accountId }, seller: { claim: seller }, listing: f.pin,
    protocol: { ...(!ordinary && prepared.terms), jobId, wireProfile: f.binding.profile } };
  const p = { stage: 'identity', session: 'vet-pending', sessionBegin: { scope, approvalSnapshot: { purchaseId: 'purchase',
    buyer, bindingDigest: sha256Hex('approval'), originalDeadline: expiresAt, currentDeadline: expiresAt, expiresAt, signedRev: null, approved: null } },
    sessionCommandCapability: { token: 'test-capability', generation: 1, expiresAt }, sessionDelegation: f.delegation,
    challenge, buyerBundle: { sessionNonce: challenge.sessionNonce } };
  const body = delegatedCommandBody(p, requestId, route, {}, null);
  p.contextChallenge = { requestId, body };
  let op = w.transaction(w.db, () => {
    if (!ordinary) {
      Object.assign(p, prepared.forJob(jobId));
      p.versionAdmission = admitParticipant(p.versionAdmission, { jobId, role: 'seller', party: seller }, now()).value;
    }
    return w.ops.createIdempotent({ accountId, kind: 'purchase', status: 'agreement_pending', idempotencyKey: jobId,
      request: { jobId }, jobId, terms, termsHash: contentHash(terms), expiresAt: new Date(expiresAt).toISOString(), state: { protocol: p } }).operation;
  });
  const expected = commandExpectation(p, body), answer = response(f, expected);
  const holder = { get: () => op, set: row => { op = row; } };
  const requestRecords = createSellerRequestRecords({ ...w, holder, now: () => T0 });
  let sends = 0;
  const client = createSellerSessionCommandClient({ endpoint: f.publicEndpoint, seller, admission: f.admission, requestRecords,
    now: () => T0, assertNotStopped() {}, connector: { async send(input) { input.beforeTransmit(); sends++; return answer; } } });
  for (const replayed of [false, true]) {
    const sent = await client.command({ body, expected });
    assert.equal(sent.replayed, replayed);
    sent.finish();
  }
  assert.equal(sends, 1);
  const protocol = op.state.protocol;
  const saved = w.ops.transition(op.id, op.status, op.status, { state: { protocol: { ...protocol,
    contextChallenge: { ...protocol.contextChallenge, answer: challenge } } }, event: 'protocol_seller_context_challenged' });
  assert.equal(saved.termsHash, contentHash(terms));
  return { op: saved, peer: answer.headers[header] };
}

test('buyer release and signed challenge survive a saved order and payment recheck', async t => {
  const f = await wireWorld(t), w = world(t);
  const { list, joined } = await join(w, { binding: f.binding });
  list.add(f.seller.claim, now());
  const prepare = () => joined.prepareTerms(accountId, f.seller.claim);
  const { op, peer } = await exchange(w, f, await prepare());
  const again = reopen(w.dir);
  t.after(() => { again.journal.close(); again.db.close(); });
  const row = again.ops.get(accountId, op.id);
  const { purchaseChecks } = composePurchaseChecks({ ...again, accountId, currentProfile: f.binding.profile, networkName: 'testnet',
    store: createSqlitePurchaseStore(), finalResultFrom: 'not-active', credentialAges: () => undefined });
  const check = order => purchaseChecks.admission(order);
  assert.deepEqual([row.terms.protocol.policyDigest, row.state.protocol.peer === peer, check(row).status],
    [RELEASE_BLOCKS[0].approvedPolicyDigest, true, 'ok']);
  assert.equal(row.termsHash, contentHash(row.terms));
  assert.equal(check(row).status, 'ok');
  function held(change, code) {
    const copy = structuredClone(row);
    change(copy, copy.state.protocol);
    const before = canonicalize(copy);
    assert.deepEqual(check(copy), { status: 'unknown', code });
    assert.equal(canonicalize(copy), before);
    assert.equal(again.coordinates.get(row.id), null);
  }
  held(o => { delete o.terms.protocol.policyDigest; }, 'PROFILE-LOCAL-MISSING');
  held(o => { o.terms.protocol.policyDigest = 'f'.repeat(64); o.termsHash = contentHash(o.terms); }, 'PROFILE-JOB-POLICY-CHANGED');
  held((_, p) => { delete p.peer; }, 'PROFILE-PEER-MISSING');
  const bad = change => held((_, p) => change(p), 'PROFILE-PEER-UNKNOWN');
  bad(p => { p.challenge.sessionNonce = sha256Hex('another session'); });
  bad(p => { p.sessionCommandCapability.generation++; });
  bad(p => { p.sessionCommandCapability.token += 'x'; });
  bad(p => { p.peer += '='; });
  // Re-seal the snapshot too. Matching a locally recomputed hash cannot stand in for the seller signature.
  const replace = altered => bad(p => {
    const record = p.sellerRequests[key];
    record.answer.headers[header] = p.peer = encode(altered);
    record.answer = sealedSessionAnswer(key, record.path, record.bodyHash, record.answer);
  });
  const { payload, signature } = JSON.parse(Buffer.from(peer, 'base64url'));
  replace(signed({ ...payload, jobId: second }, f.seller));
  replace(signed({ ...payload, seller: f.other.claim }, f.other));
  replace(signed({ ...payload, buyer: f.other.claim }, f.seller));
  const bytes = Buffer.from(signature, 'base64url');
  bytes[0] ^= 1;
  replace({ payload, signature: bytes.toString('base64url') });
  const next = await prepare();
  assert.equal(next.terms.policyDigest, row.terms.protocol.policyDigest);
  assert.equal(Object.hasOwn(w.transaction(w.db, () => next.forJob(second)), 'peer'), false);
  assert.equal(check(again.ops.get(accountId, op.id)).status, 'ok');
});

test('an ordinary command keeps only the original session snapshot', async t => {
  const f = await wireWorld(t);
  const { op, peer } = await exchange(world(t), f, null, true);
  assert.equal(Object.hasOwn(op.terms.protocol, 'policyDigest'), false);
  assert.equal(Object.hasOwn(op.state.protocol, 'peer'), false);
  assert.equal(op.state.protocol.sellerRequests[key].answer.headers[header], peer);
});
