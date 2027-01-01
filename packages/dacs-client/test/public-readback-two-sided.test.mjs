// DC-CW2: the public purchase service chooses its readback behaviour at call time.
// A held read is the pure projection: it writes nothing, contacts no seller, signer
// or chain write path, and leaks no nested signing material or raw event history.
import test from 'node:test';
import assert from 'node:assert/strict';
import { installPurchaseAdmissionHook, loadAdmissionDouble } from './helpers/purchase-admission-hook.mjs';

installPurchaseAdmissionHook();
const { setPurchaseAdmission } = await loadAdmissionDouble();
const { compositionWorld, ACCOUNT_ID, NOW } = await import('./helpers/public-composition-world.mjs');
const { nativeTerms, partyCheck } = await import('./helpers/two-sided-order.mjs');
const { createPublicPurchaseService } = await import('../src/purchases.mjs');
const { admitPublicFactory } = await import('../src/public-admission.mjs');

const HASH = '1'.repeat(64);

const NATIVE_TERMS = { ...nativeTerms, jobId: '01HZY3K8V9Q2W4E6R7T8Y9X0AB' };

const holdAfter = (t) => t.after(() => setPurchaseAdmission('held'));

// Seller lookups, chain broadcasts and every native-source signature, fetch, journal write and fence.

// Each cell names the diagnostic() read sites (purchases.mjs, by what they guard) its entry points reach.

// A wrapped protocol call that refuses admission never ran its original, so the
// service neither records it as a protocol outcome nor turns it into a result.
// Each case runs with the connection changed, and with the hold re-held, inside the protocol's authority read.
const ADMISSION_REFUSALS = [
  { label: 'the connection changes', change: (world) => { world.current.connectionId = 'vector-conn-2'; }, cause: 'tp1_local_binding_changed' },
  { label: 'the hold is re-held', change: () => setPurchaseAdmission('held'), cause: undefined },
];
const refusedAdmission = (cause) => (error) => error.code === 'profile_not_admitted' && (cause === undefined || error.cause?.code === cause);
// Arms the barrier for the authority read that follows `reads` earlier ones.
const refuseAfterReads = (world, reads, change) => {
  const target = world.authority.state.calls + reads;
  world.authority.state.gate = async () => { if (world.authority.state.calls === target) change(world); };
};
const eventTypes = (world, operation) => world.ops.history(operation.id).map((event) => event.type);

// verifyDeal on a settled or superseded native purchase, over a wrapped stand-in protocol that has the native readback methods.
const nativeSource = (nativePaymentSuperseded) => ({ available: true, nativePaymentReadbackAvailable: true, assertBuyerAccess() {}, recheck: async (operation) => operation, nativePaymentSuperseded,
  nativeIntentsSupersededBy: async () => [HASH] });
const wrappedSource = (world, source) => admitPublicFactory(() => source, { passive: ['assertBuyerAccess'] })({ admission: world.admission });
const nativeService = (world, protocol) => createPublicPurchaseService({ db: world.db, ops: world.ops, coordinates: world.coordinates, store: world.store, chain: world.chain, config: {}, protocol,
  now: () => NOW, purposes: { APPROVE_PURCHASE: 'TEST-approve' } });
function seedNativeOwner(world, key) {
  const owner = world.seed({ status: 'settled_verified', key, protocolTerms: NATIVE_TERMS, reportedTxHash: HASH, handoff: true });
  const coords = world.coordinates.get(owner.operation.id);
  world.coordinates.recordObservation(owner.operation.id, {
    txHash: HASH, chainMode: 'public-chain-read', txStatus: 'confirmed', txNonce: coords.expectedNonce,
    mismatches: [], slotConsumed: true,
    observation: { status: 'included', txHash: HASH, blockNumber: 7, payer: coords.from, payee: coords.target, amountOs: coords.amountOs },
  }, true);
  return owner;
}
// A settled payment and the historical supersession of a two-sided order both inspect the lane, as an ordinary order's do.
const NATIVE_RESOLUTIONS = [
  { name: 'nonce consumption', pending: 'native_nonce_pending', seedTarget: (world) => seedNativeOwner(world, 'TEST-owner') },
  { name: 'supersession', pending: 'native_supersession_pending',
    seedTarget(world) {
      const owner = seedNativeOwner(world, 'TEST-owner');
      const target = world.seed({ status: 'superseded', key: 'TEST-superseded', protocolTerms: { ...NATIVE_TERMS, ...partyCheck }, handoff: true });
      world.coordinates.recordObservation(target.operation.id, { txHash: HASH, supersededBy: owner.operation.id }, false, null);
      return target;
    } },
];

for (const { name, pending, seedTarget } of NATIVE_RESOLUTIONS) {
  for (const { label, change, cause } of ADMISSION_REFUSALS) {
    test(`${label} inside a wrapped protocol call during native ${name}: verifyDeal ${cause ? 'rejects profile_not_admitted' : 'returns the diagnostic readback'} and writes no ${pending} event`, async (t) => {
      setPurchaseAdmission('testnet-tp1');
      holdAfter(t);
      const world = await compositionWorld(t);
      const target = seedTarget(world);
      const service = nativeService(world, wrappedSource(world, nativeSource(async () => true)));
      const before = world.rows();
      refuseAfterReads(world, 1, change);
      const read = service.verifyDeal({ accountId: ACCOUNT_ID, operationId: target.operation.id, token: target.token });
      if (cause) await assert.rejects(read, refusedAdmission(cause));
      else assert.ok((await read).verification, 'the diagnostic readback is returned');
      assert.equal(world.rows(), before);
      assert.ok(!eventTypes(world, target.operation).includes(pending));
    });
  }
}

test('a source error records the pending nonce or supersession and leaves the lane unresolved', async (t) => {
  setPurchaseAdmission('testnet-tp1');
  holdAfter(t);
  for (const { name, pending, seedTarget } of NATIVE_RESOLUTIONS) {
    const world = await compositionWorld(t);
    const target = seedTarget(world);
    const service = nativeService(world, nativeSource(async () => { throw new Error('TEST-source-unavailable'); }));
    const result = await service.verifyDeal({ accountId: ACCOUNT_ID, operationId: target.operation.id, token: target.token });
    assert.ok(result.verification);
    if (name === 'supersession') assert.equal(result.verification.nativeLaneResolved, false);
    assert.ok(eventTypes(world, target.operation).includes(pending));
  }
});
