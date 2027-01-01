import test from 'node:test';
import assert from 'node:assert/strict';
import { world } from './buyer-step-world.mjs';

const dacs = await import('@kynesyslabs/dacs');
const { createDemDeliveryContext, resolveDemDeliveryBuyerContext } = await import('../../packages/dacs-client/src/dacs/dem-delivery-context-consumer.mjs');
const { sellerIdentityMatches } = await import('../../packages/dacs-client/src/dacs/two-sided-vet.mjs');
const { createProtocolPurchases } = await import('../../packages/dacs-client/src/dacs/protocol-purchases.mjs?wallet-flow');

const state = w => w.get().state.protocol;
const accepted = w => JSON.parse(w.db.prepare("SELECT answer FROM identity_challenges WHERE operation_id = ? AND state = 'accepted'").get(w.id).answer);
const busyError = () => Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5, errstr: 'database is locked' });

function failNextIdentityRead(db, count = 1) {
  let remaining = count, hits = 0;
  const original = db.prepare.bind(db);
  db.prepare = (sql, ...args) => {
    if (sql.includes('identity_challenges')) {
      hits++;
      if (remaining > 0) {
        remaining--;
        return { get: () => { throw busyError(); } };
      }
    }
    return original(sql, ...args);
  };
  return { get hits() { return hits; }, restore: () => { db.prepare = original; } };
}

function signed(wallet, source, changes) {
  const bundle = { ...source, ...changes };
  delete bundle.presentation;
  const signature = wallet.signBytes(dacs.presentationSignedBytes(bundle)).toString('base64url');
  return { ...bundle, presentation: { kind: 'per-claim', signatures: [{ ref: wallet.claim, signature }] } };
}

function makeProvider(getInput, onCall = () => {}) {
  return createDemDeliveryContext({
    authority: 'TEST-presentation-busy', resolveSeller: assert.fail, readBack: assert.fail,
    resolveBuyer: ({ scope }) => { onCall(); return { disposition: 'present', value: { scope, input: getInput() } }; },
  });
}

async function resolveWith(w, bundle, operation = w.get()) {
  const { listing, buyerBundle, contextAcceptance } = operation.state.protocol;
  const input = structuredClone(contextAcceptance.resolved.input);
  input.seller.identityBundle = bundle;
  return resolveDemDeliveryBuyerContext(makeProvider(() => input), { db: w.db, operation, listing, buyerBundle, generatedAt: input.generatedAt });
}

test('SQLITE_BUSY in sellerIdentityMatches and resolveDemDeliveryBuyerContext throws instead of returning false or held', async t => {
  const w = await world(t);
  await w.protocol.refreshCredentials(w.get());
  const bundle = accepted(w);
  const spy = failNextIdentityRead(w.db, 2);
  assert.throws(() => sellerIdentityMatches(w.db, w.get(), bundle), { errcode: 5 });
  await assert.rejects(() => resolveWith(w, bundle), { errcode: 5 });
  assert.equal(spy.hits, 2);
  spy.restore();
  assert.equal(sellerIdentityMatches(w.db, w.get(), bundle), true);
  assert.equal((await resolveWith(w, bundle)).disposition, 'present');
  // Damaged saved JSON text still gives false / rejected.
  const row = w.db.prepare("SELECT answer, answer_hash FROM identity_challenges WHERE operation_id = ? AND state = 'accepted'").get(w.id);
  const update = w.db.prepare("UPDATE identity_challenges SET answer = ?, answer_hash = ? WHERE operation_id = ? AND state = 'accepted'");
  update.run('{', dacs.sha256Hex('{'), w.id);
  assert.equal(sellerIdentityMatches(w.db, w.get(), bundle), false);
  assert.equal((await resolveWith(w, bundle)).disposition, 'rejected');
  update.run(row.answer, row.answer_hash, w.id);
  assert.equal((await resolveWith(w, bundle)).disposition, 'present');
});

test('sessionContextAccept saves nothing on SQLITE_BUSY, succeeds on retry after restart, and still saves a foreign presentation refusal', async t => {
  let activeInput, asks = 0;
  const protocolFactory = options => createProtocolPurchases({
    ...options,
    dacsProtocol: { ...options.dacsProtocol, demDeliveryContext: makeProvider(() => activeInput, () => { asks++; }) },
  });
  const w = await world(t, { protocolFactory });
  await w.protocol.refreshCredentials(w.get());
  const bundle = accepted(w);
  const baseInput = structuredClone(state(w).contextAcceptance.resolved.input);
  activeInput = structuredClone(baseInput);
  activeInput.seller.identityBundle = bundle;
  w.patch({ contextChallenge: { answer: { ok: true } }, contextAcceptance: { requestId: state(w).contextAcceptance.requestId } });

  const spy = failNextIdentityRead(w.db, 1);
  await assert.rejects(() => w.protocol.sessionContextAccept(w.get()), { errcode: 5 });
  assert.equal(spy.hits, 1);
  assert.equal(state(w).contextAcceptance.resolved, undefined);
  assert.equal(w.get().status, 'agreement_pending');
  assert.deepEqual([w.signatures, w.exchanges, w.writes], [0, 0, 0]);
  spy.restore();

  await w.reopen();
  assert.equal(state(w).contextAcceptance.resolved, undefined);
  await w.protocol.sessionContextAccept(w.get());
  assert.equal(state(w).contextAcceptance.resolved.disposition, 'present');
  const { request } = await w.plan();
  assert.equal(state(w).planned.draft.parties.find(p => p.role === 'seller').bundleHash, dacs.identityBundleHash(bundle));
  assert.ok(request.agreementMessage);
  assert.deepEqual([w.signatures, w.exchanges, w.writes], [0, 0, 0]);

  // Foreign presentation is still refused and saved permanently.
  const foreign = signed(w.buyer, bundle, { presentedBy: w.buyer.claim, claims: [{ ref: w.buyer.claim }] });
  activeInput = structuredClone(baseInput);
  activeInput.seller.identityBundle = foreign;
  w.patch({ stage: 'identity', planned: undefined, contextAcceptance: { requestId: state(w).contextAcceptance.requestId } });
  const before = asks;
  await w.protocol.sessionContextAccept(w.get());
  assert.equal(asks, before + 1);
  assert.equal(state(w).contextAcceptance.resolved.disposition, 'rejected');
  assert.match(state(w).contextAcceptance.resolved.reason, /seller identity differs/);
  assert.equal(w.get().status, 'agreement_pending');
  await w.protocol.sessionContextAccept(w.get());
  assert.equal(asks, before + 1);
  assert.equal(state(w).contextAcceptance.resolved.disposition, 'rejected');
});

test('SQLITE_BUSY at plan check (protocol-purchases.mjs:2721) and planned check (two-sided-vet.mjs:519) only waits', async t => {
  const w = await world(t);
  await w.protocol.refreshCredentials(w.get());
  const bundle = accepted(w);
  const resolved = await resolveWith(w, bundle);
  assert.equal(resolved.disposition, 'present');
  w.patch({ contextAcceptance: { ...state(w).contextAcceptance, resolved } });

  const planSpy = failNextIdentityRead(w.db, 1);
  await assert.rejects(() => w.plan(), { errcode: 5 });
  assert.equal(planSpy.hits, 1);
  assert.equal(state(w).planned, undefined);
  assert.equal(w.get().status, 'agreement_pending');
  assert.deepEqual([w.signatures, w.exchanges, w.writes], [0, 0, 0]);
  planSpy.restore();

  const { request } = await w.plan();
  assert.ok(state(w).planned);

  const commitSpy = failNextIdentityRead(w.db, 1);
  await assert.rejects(() => w.step(() => assert.fail('must not save')), { errcode: 5 });
  assert.equal(commitSpy.hits, 1);
  assert.equal(w.get().status, 'agreement_pending');
  assert.deepEqual([w.signatures, w.exchanges, w.writes], [0, 0, 0]);
  commitSpy.restore();

  assert.equal((await w.text()).agreementMessage, request.agreementMessage);
});

test('ordinary order never queries identity_challenges during seller identity check', async t => {
  const w = await world(t, { ordinary: true });
  const spy = failNextIdentityRead(w.db, 10);
  const listingBundle = state(w).listing.seller.identity;
  assert.equal((await resolveWith(w, listingBundle)).disposition, 'present');
  assert.equal((await resolveWith(w, signed(w.seller, listingBundle, { presentedAt: w.at - 1 }))).disposition, 'rejected');
  assert.equal(spy.hits, 0);
  spy.restore();
  await w.plan();
});
