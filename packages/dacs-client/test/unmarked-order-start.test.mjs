// A build whose wire profile already names its modules, without the two-sided check: the order it prepares carries the modules and no
// two-sided mark. A consistent saved handoff can resume. Partial records still stop the start.
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

// Before any package source loads: this process runs the build with the Phase 1 wire revision.
registerHooks({ load(url, context, next) {
  return url.endsWith('/dist/wire/revision.js') ? { format: 'module', source: 'export const phaseOneWire = true;', shortCircuit: true } : next(url, context);
} });
const { contentHash } = await import('@kynesyslabs/dacs');
const { TP1_PROFILE_REVISION } = await import('@kynesyslabs/dacs/wire');
const { fixtureListing } = await import('./fixtures/listings.mjs');
const { world, purchase, T0 } = await import('./helpers/wire-client-fixture.mjs');
const { assertBuyerStoreReady } = await import('../src/wallet/durable-journal.mjs');
const { saveBuyer } = await import('./helpers/purchase-start-buyer.mjs');
const { directory, edit, paths } = await import('./helpers/purchase-start-files.mjs');

const endpoint = 'https://seller.example.com';
async function prepared(t) {
  const w = await world(t, { publicEndpoint: endpoint });
  const { service } = await purchase(t, w, { paid: true });
  return service.prepareTerms({ verification: { listing: fixtureListing(w.seller, { now: T0, publicEndpoint: endpoint }) },
    domain: { mode: 'public-chain-read', network: 'testnet', chainIdentity: w.binding.profile.chainIdentity }, sellerClaim: w.seller.claim });
}

// Saves one order with the profile and the marks that `prepareTerms` gave, then applies `change`.
async function saved(t, order, stage, change = () => {}) {
  const root = directory(t);
  await saveBuyer(root, [stage], order.terms.wireProfile);
  edit(paths(root)[0], (db) => {
    const row = db.prepare('SELECT * FROM operations').get();
    const terms = JSON.parse(row.terms), state = JSON.parse(row.state);
    if (!Object.hasOwn(order.state, 'paymentRequest')) delete state.protocol.paymentRequest;
    change(state.protocol, terms.protocol, db);
    db.prepare('UPDATE operations SET terms=?, terms_hash=?, state=?').run(JSON.stringify(terms), contentHash(terms), JSON.stringify(state));
  });
  return () => assertBuyerStoreReady(...paths(root));
}

test('an order prepared without the two-sided check carries modules and no mark, and the next start goes on', async (t) => {
  const order = await prepared(t);
  assert.notEqual(TP1_PROFILE_REVISION, 'TP-1');
  assert.ok(Object.hasOwn(order.terms.wireProfile, 'modules'));
  assert.equal(order.terms.partyCheck, undefined);
  assert.deepEqual(Object.keys(order.state), ['stage', 'listing', 'attempts']);
  for (const status of ['agreement_pending', 'awaiting_approval', 'approved']) {
    const start = await saved(t, order, 'unpaid', (protocol, _, db) => {
      if (status !== 'agreement_pending') protocol.stage = 'seller-committed';
      db.prepare('UPDATE operations SET status=?').run(status);
    });
    for (let attempt = 0; attempt < 2; attempt += 1) assert.equal(typeof await start(), 'function', status);
  }
});

test('an unmarked order with modules resumes its recorded handoff but rejects partial payment or Vet records', async t => {
  const order = await prepared(t);
  // saveBuyer records the coordinates and the handoff in one transaction on this wire.
  const resume = await saved(t, order, 'uncertain');
  assert.equal(typeof await resume(), 'function', 'coordinates');
  for (const [label, stage, change] of [
    ['issued lane', 'unpaid', (p) => { p.nativePaymentLaneIssued = true; }],
    ['transfer', 'unpaid', (p) => { p.transfer = { txHash: 'a'.repeat(64) }; }],
    ['claim', 'unpaid', (p) => { p.claim = {}; }],
    ['invalid mark', 'unpaid', (p) => { p.paymentRequest = null; }],
    ['two-sided mark', 'unpaid', (_, terms) => { terms.partyCheck = 'two-sided'; }],
    ['damaged two-sided mark', 'unpaid', (_, terms) => { terms.partyCheck = null; }],
    ['session of the two-sided check', 'unpaid', (p) => { p.session = 'vet-pending'; }],
    ['row about the other side', 'unpaid', (p) => { p.versionAdmission = {}; }],
  ]) await assert.rejects(await saved(t, order, stage, change), { code: 'previous_purchase_open' }, label);
});
