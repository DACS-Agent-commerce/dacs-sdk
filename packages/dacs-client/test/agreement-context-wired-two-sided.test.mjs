// The installed Agreement context resolver over the delegated seller command channel.
import test from 'node:test';
import assert from 'node:assert/strict';
import { contentHash, sha256Hex } from '@kynesyslabs/dacs';
import * as wire from '@kynesyslabs/dacs/wire';
import { AUTHORITY, resolver, resolverWorld } from './helpers/kit-bootstrap-world.mjs';

const { setPurchaseAdmission } = await import('./helpers/wire-client-fixture.mjs');
const { AGREEMENT_CONTEXT_SOURCE, DEM_DELIVERY_CONTEXT_SOURCE, OFFLINE_AGREEMENT_MODE, createDemDeliveryContext, createProtocolPurchases } = await import('@kynesyslabs/dacs-client');
const { contextWireScope } = await import('../src/dacs/agreement-context-consumer.mjs');
const { compositionWorld, NOW } = await import('./helpers/public-composition-world.mjs');
const { passiveNativeWorld } = await import('./helpers/passive-native-world.mjs');
const { delegatedBuyerWorld } = await import('./helpers/delegated-buyer-world.mjs');
const { approvedPaidPurchase } = await import('./helpers/paid-receipt-steps.mjs');
const { ACTIONABLE, BLOCKS_PURCHASE } = await import('../src/purchases.mjs');
const { expectedPurchaseChargeOs } = await import('../src/public-admission.mjs');
const { createCoordinateStore } = await import('../src/dacs/wallet-transactions.mjs');
const { resignedAnswer } = await import('./helpers/resigned-answer.mjs');
const { testWallet } = await import('../../dacs-seller/test/helpers/protocol-fixture.mjs');
const CONTEXT = wire.DACS_SELLER_HTTP_PATHS.context;
const NO_CALLS = { sellerLookups: 0, buyerAccess: 0, challengesIssued: 0 };
const heldFor = (reason) => (error) => { assert.equal(error.code, 'agreement_context_held', error.message); assert.ok(error.message.includes(reason), error.message); return true; };
const entry = (protocol) => protocol.delegatedCommandHandoffs[protocol.contextAcceptance.requestId];

function assertNothingPlanned(get) {
  assert.equal(get().state.protocol.planned, undefined);
  assert.equal(get().status, 'agreement_pending');
}

const closedJob = () => ({ error: 'context_job_closed', message: 'TEST the job is closed' });
const closedEnd = { kind: 'failed-bootstrap', code: 'context_job_closed', status: 409 };
// Price and buyer fees of this open purchase at the fixture's quoted fee of one OS.
const openAmounts = (row) => ACTIONABLE.has(row.status) ? [BigInt(row.terms.price.amountOs), expectedPurchaseChargeOs(1n)] : [0n, 0n];
const endings = (world, id) => world.events(id).filter(({ data }) => data.stage === 'bootstrap-failed').length;

async function unpaidWorld(t, dacsProtocol = {}) {
  setPurchaseAdmission('testnet-tp1');
  t.after(() => setPurchaseAdmission('held'));
  const { db, ops, coordinates, store, admission, chain } = await compositionWorld(t, { unpaid: true });
  const protocol = createProtocolPurchases({ db, ops, coordinates, store, admission, chain, dacsProtocol, feeCeilingOs: '50000000000' });
  return { service: () => protocol };
}

async function localPurchase(t, options) {
  setPurchaseAdmission('testnet-tp1');
  t.after(() => setPurchaseAdmission('held'));
  const world = await compositionWorld(t, options);
  const args = await world.preparedWithIdentity();
  const get = () => world.ops.get(world.accountId, args.operationId);
  return { get, plan: () => world.service.agreementPlan(args) };
}

test('a direct Agreement plan reuses its saved presentation after restart', async t => {
  setPurchaseAdmission('testnet-tp1');
  t.after(() => setPurchaseAdmission('held'));
  const bundles = [];
  const operatorContext = { authority: AUTHORITY, resolve({ buyerIdentityBundle }) {
    bundles.push(buyerIdentityBundle);
    return { disposition: 'absent', reason: 'TEST no context' };
  } };
  const { chainIdentity, pinVersion } = wire.TP1_APPROVED_IDENTITY_RECORD;
  const native = passiveNativeWorld({ pinVersion, pins: { chainIdentity } });
  const w = await compositionWorld(t, { operatorContext, shippedAdapters: true, native });
  w.chain.pinnedIdentity = chainIdentity;
  w.chain.networkIdentity = async () => ({ identity: chainIdentity, mode: 'public-chain-read' });
  const args = await w.preparedWithIdentity();
  await assert.rejects(w.service.agreementPlan(args), heldFor('TEST no context'));
  const { service } = w.rebuild();
  await assert.rejects(service.agreementPlan({ ...args, signature: null }), { code: 'bad_signature' });
  await assert.rejects(service.agreementPlan({ ...args, signature: undefined }), heldFor('TEST no context'));
  assert.ok(bundles[0]);
  assert.deepEqual(bundles, [bundles[0], bundles[0]]);
});
