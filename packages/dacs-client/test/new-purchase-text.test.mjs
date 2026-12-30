// The combining-mark limit where a new purchase takes in text: prepare's own input, the Listing it chooses and the seller's
// discovery answer. A purchase that is already stored is found again whatever its text. Real purchase service and stores; the chain,
// the Listing verifier, the protocol and the seller's connection are stand-ins.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as moduleApi from 'node:module';
import { installPurchaseAdmissionHook, loadAdmissionDouble } from './helpers/purchase-admission-hook.mjs';
import { resolve } from './helpers/discovery-connector-loader.mjs';

installPurchaseAdmissionHook();
if (moduleApi.registerHooks) moduleApi.registerHooks({ resolve });
else moduleApi.register(new URL('./helpers/discovery-connector-loader.mjs', import.meta.url));
const { setPurchaseAdmission } = await loadAdmissionDouble();
const { createPurchaseService } = await import('../src/purchases.mjs');
const { OFFLINE_AGREEMENT_MODE } = await import('../src/dacs/protocol-purchases.mjs');
const { obtainEndpointProof } = await import('../src/dacs/endpoint-proof.mjs');
const { createCoordinateStore } = await import('../src/dacs/wallet-transactions.mjs');
const { createOperationStore } = await import('./helpers/purchase-integrity-operations.mjs');
const { openDatabase, transaction, isUniqueViolation } = await import('./helpers/purchase-integrity-database.mjs');

const refused = { code: 'canonical.combining_mark_limit' };
const marks = (count) => '\u0315'.repeat(count);
const wallet = '0x' + 'a'.repeat(64), payee = '0x' + 'b'.repeat(64), chainIdentity = 'c'.repeat(64);

// A buyer's purchase service whose verifier answers a Listing titled `title`. `verified` counts the verifier's calls.
function world(t, title = 'TEST title') {
  setPurchaseAdmission('testnet-tp1');
  t.after(() => setPurchaseAdmission('held'));
  const db = openDatabase(':memory:'), seen = { verified: 0 };
  t.after(() => db.close());
  db.prepare('INSERT INTO accounts (id,auth_issuer,auth_subject,created_at) VALUES (?,?,?,?)').run('TEST-buyer', 'TEST', 'TEST-buyer', new Date().toISOString());
  const ops = createOperationStore({ db, handoffSecret: 'TEST-' + 'offline-approval-'.repeat(3) });
  const service = createPurchaseService({ db, ops, coordinates: createCoordinateStore({ db }), store: { transaction, isUniqueViolation },
    purposes: { APPROVE_PURCHASE: 'TEST-host-approval-purpose' }, challenges: {}, accounts: { listWallets: () => [{ address: wallet }] },
    chain: { network: 'testnet', pinnedIdentity: chainIdentity, networkIdentity: async () => ({ identity: chainIdentity, mode: 'public-chain-read' }),
      getAddressBalance: async () => 10n ** 15n, getTransactionFees: async () => 1n, getAddressNonce: async () => 0 },
    verifier: { verify: async () => { seen.verified += 1; return { transactable: true, anchor: { kind: 'storage-program', locator: 'TEST-locator' }, checks: [],
      contentHash: chainIdentity, price: { amount: '1', amountOs: '1000000000' }, payee, evidence: {}, listing: { seller: {}, offering: { title } } }; } },
    protocol: { supportsMode: () => true, assertSellerAdmission: async () => {}, prepareTerms: () => ({ terms: { profile: 'TEST-profile' }, state: { stage: 'identity', attempts: [] } }) },
    config: { demAmountEncoding: 'os-string', publicOrigin: 'https://portal.invalid', purchaseLimits: { maxUnpaidPerAccount: 10, maxUnpaidPerWallet: 10, maxStartsPerHour: 10 } } });
  const prepare = (input = {}) => service.prepare({ accountId: 'TEST-buyer', listingId: 'TEST-listing', version: 1, seller: 'TEST-seller', idempotencyKey: 'TEST-key',
    walletAddress: wallet, protocol: OFFLINE_AGREEMENT_MODE, ...input });
  return { ops, prepare, seen, stored: () => db.prepare('SELECT count(*) n FROM operations').get().n };
}

test('prepare takes thirty marks in its input and refuses thirty-one before the Listing is read', async (t) => {
  for (const field of ['listingId', 'idempotencyKey']) {
    const w = world(t);
    await assert.rejects(w.prepare({ [field]: marks(31) }), refused);
    assert.deepEqual([w.seen.verified, w.stored()], [0, 0]);
    assert.equal((await w.prepare({ [field]: marks(30) })).created, true);
  }
});

test('prepare chooses a Listing with thirty marks and refuses one with thirty-one before anything is stored', async (t) => {
  const over = world(t, marks(31));
  await assert.rejects(over.prepare(), refused);
  assert.deepEqual([over.seen.verified, over.stored()], [1, 0]);
  assert.equal((await world(t, marks(30)).prepare()).created, true);
});

test('prepare finds a stored purchase of a Listing id with thirty-one marks again', async (t) => {
  const w = world(t), listingId = marks(31), request = { listingId, version: 1, seller: 'TEST-seller', wallet, protocol: OFFLINE_AGREEMENT_MODE };
  const { operation } = w.ops.createIdempotent({ accountId: 'TEST-buyer', kind: 'purchase', idempotencyKey: 'TEST-key', request, status: 'agreement_pending', subjectId: 'TEST',
    terms: { buyer: { wallet }, seller: { claim: request.seller }, listing: { listingId, version: 1 } }, termsHash: 'TEST-hash', jobId: null,
    expiresAt: new Date(Date.now() + 60_000).toISOString(), state: {} });
  const again = await w.prepare({ listingId });
  assert.deepEqual([again.created, again.operation.id, w.seen.verified, w.stored()], [false, operation.id, 0, 1]);
});

test('a discovery answer with thirty-one marks is refused before it is normalized', async (t) => {
  const over = marks(31), body = new TextEncoder().encode(JSON.stringify({ format: over }));
  const standIn = Symbol.for('TEST-discovery-stand-in');
  Object.defineProperty(globalThis, standIn, { configurable: true, writable: true,
    value: { send: async () => ({ status: 200, headers: { 'content-type': 'application/json' }, body }) } });
  t.after(() => { Reflect.deleteProperty(globalThis, standIn); });
  const normalize = t.mock.method(String.prototype, 'normalize');
  const listing = { seller: 'TEST-seller', publicEndpoint: 'https://seller.example.test', listingPin: {} };
  await assert.rejects(obtainEndpointProof({ listing, binding: {}, local: {}, now: () => 0, readListingEligibility: async () => {} }), refused);
  assert.equal(normalize.mock.calls.some((call) => String(call.this) === over), false);
});

test('correcting a Listing id with a precomposed accent uses the original purchase key exactly once', async t => {
  const w = world(t);
  // The accent contributes one mark after decomposition, even though it is part of the first character.
  const allowed = { listingId: 'é' + marks(29) }, over = { listingId: 'é' + marks(30) };
  await assert.rejects(w.prepare(over), refused);
  assert.deepEqual([w.seen.verified, w.stored()], [0, 0]);
  const first = await w.prepare(allowed);
  assert.equal(first.created, true);
  await assert.rejects(w.prepare(over), refused);
  const retry = await w.prepare(allowed);
  assert.equal(retry.created, false);
  assert.equal(retry.operation.id, first.operation.id);
  assert.deepEqual([w.seen.verified, w.stored()], [1, 1]);
});
