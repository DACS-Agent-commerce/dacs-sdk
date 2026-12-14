// A plan step can end with its DEM delivery context indeterminate before the
// seller's Vet record writes read back as included. A recheck at stage identity
// then asks the context to read them back (readback only) and notes when they
// do. Loopback stand-ins only: the seller context is a programmable capability.
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { resolve as discoveryConnector } from './helpers/discovery-connector-loader.mjs';
import { installPurchaseAdmissionHook, loadAdmissionDouble } from './helpers/purchase-admission-hook.mjs';

// Before any client source loads: the seller's discovery reads reach the world's stand-in seller.
registerHooks({ resolve: discoveryConnector });
installPurchaseAdmissionHook();
const { setPurchaseAdmission } = await loadAdmissionDouble();
const { compositionWorld, ACCOUNT_ID } = await import('./helpers/public-composition-world.mjs');
const { createDemDeliveryContext } = await import('../src/dacs/dem-delivery-context-consumer.mjs');

const WRITER_PENDING = 'seller Vet record write failed (indeterminate: the write outcome is not known yet)';
const settle = () => new Promise((resolve) => setImmediate(resolve));

// Every plan step's context read waits for `gate()`, then fails with the writer's
// pending cause; readBack answers the next of `answers` and counts each call.
async function heldPurchase(t, answers, { gate = async () => {} } = {}) {
  setPurchaseAdmission('testnet-tp1');
  t.after(() => setPurchaseAdmission('held'));
  const calls = { resolveBuyer: 0, readBack: [] };
  const capability = createDemDeliveryContext({ authority: 'TEST-context-readback',
    resolveBuyer: async () => { calls.resolveBuyer++; await gate(); throw new Error(WRITER_PENDING); },
    resolveSeller: async () => { throw new Error('TEST unexpected seller resolver'); },
    readBack: async (request) => { calls.readBack.push(request); return answers.shift(); } });
  const world = await compositionWorld(t, { demDeliveryContext: capability });
  const args = await world.preparedWithIdentity();
  await assert.rejects(world.service.agreementPlan(args), { code: 'agreement_context_held' });
  const recheck = async () => (await world.service.protocolRecheck({ operationId: args.operationId, token: args.token })).operation;
  // The newest attempt note without its time.
  const lastAttempt = () => ({ ...world.ops.get(ACCOUNT_ID, args.operationId).state.protocol.attempts.at(-1), at: undefined });
  return { world, args, calls, recheck, lastAttempt };
}

test('a recheck at identity after an indeterminate plan step reads the retained records back and sends nothing', async (t) => {
  const p = await heldPurchase(t, [{ disposition: 'indeterminate', reason: 'TEST still pending' }, { disposition: 'present', reason: 'TEST read back' }]);
  const { jobId } = p.world.ops.get(ACCOUNT_ID, p.args.operationId).terms.protocol;
  const before = { lookups: p.world.counters.sellerLookups, coordinates: p.world.tableCounts().write_coordinates };
  assert.deepEqual(p.lastAttempt(), { at: undefined, step: 'agreement-context', outcome: 'indeterminate', reason: `DEM delivery context failed: ${WRITER_PENDING}` });
  assert.equal((await p.recheck()).state.protocol.stage, 'identity');
  assert.equal(p.lastAttempt().step, 'agreement-context', 'a pending readback changes nothing');
  assert.equal((await p.recheck()).state.protocol.stage, 'identity');
  assert.deepEqual(p.lastAttempt(), { at: undefined, step: 'agreement-context-readback', outcome: 'present', reason: 'TEST read back' });
  await p.recheck();
  assert.deepEqual(p.calls.readBack, [{ jobId, buyer: p.world.wallet.claim }, { jobId, buyer: p.world.wallet.claim }], 'no readback once noted');
  assert.equal(p.calls.resolveBuyer, 1, 'no plan step was started');
  assert.equal(p.world.chain.broadcasts, 0);
  assert.deepEqual({ lookups: p.world.counters.sellerLookups, coordinates: p.world.tableCounts().write_coordinates }, before);
});

test('a recheck at identity reads nothing while a plan step runs', async (t) => {
  let release = () => {}, holding = false;
  const p = await heldPurchase(t, [{ disposition: 'present', reason: 'TEST read back' }],
    { gate: () => (holding ? new Promise((resolve) => { release = resolve; }) : undefined) });
  holding = true;
  const running = p.world.service.agreementPlan(p.args).catch((error) => error);
  while (p.calls.resolveBuyer < 2) await settle();
  await p.recheck();
  assert.equal(p.calls.readBack.length, 0);
  release();
  assert.equal((await running).code, 'agreement_context_held');
  await p.recheck();
  assert.equal(p.calls.readBack.length, 1);
});

test('`readAgreement` keeps an unauthenticated Agreement signature or hash, unrelated node transaction, missing or unconfirmed block, and foreign error indeterminate; an injected source lookup error survives by identity as cause with supplied-agreement-projection attribution, without consuming Agreement bytes', async (t) => {
  const { AGREEMENT, BUYER, JOB_ID, FIRST_OBSERVATION_MS, PINS, commitmentFixtureNode, signedCreate } = await import('./helpers/commitment-fixture-node.mjs');
  const { createDemosSr2Adapter, createInMemoryDemosSr2Journal } = await import('../src/dacs/demos-sr2-adapter.mjs');
  const { createSellerSr2AgreementAnchor } = await import('../src/dacs/seller-sr2-agreement-consumer.mjs');
  const { contentHash, fixedPriceAgreementLogicalAddress } = await import('@kynesyslabs/dacs');
  const logicalAddress = fixedPriceAgreementLogicalAddress(JOB_ID), agreementHash = contentHash(AGREEMENT);
  const created = signedCreate(AGREEMENT, { writer: BUYER, logicalAddress, artifactKind: 'Agreement' });
  const node = await commitmentFixtureNode({ record: AGREEMENT, projection: created });
  const reader = createSellerSr2AgreementAnchor({ reader: createDemosSr2Adapter({ rpcUrl: PINS.endpoint, sourceCapability: node.sourceCapability,
    journal: createInMemoryDemosSr2Journal(), now: () => FIRST_OBSERVATION_MS }) });
  const read = (signedProjection = created) => reader.readAgreement({ logicalAddress, writer: BUYER.claim, agreementHash, signedProjection });
  const restoredTx = () => ({ ...structuredClone(created), status: 'confirmed', blockNumber: 7 });
  const unestablished = (result) => {
    assert.equal(result.disposition, 'indeterminate', JSON.stringify(result));
    assert.equal(result.authenticated, undefined);
    assert.equal(result.artifact, undefined, 'no Agreement bytes are handed on');
  };
  assert.equal((await read()).disposition, 'present');
  const cases = [
    ['an Agreement signature that does not verify', () => { node.facts.tx.signature = { type: 'ed25519', data: `0x${'00'.repeat(64)}` }; }, { ...structuredClone(created), signature: { type: 'ed25519', data: `0x${'00'.repeat(64)}` } }],
    ['a hash that is not of the signed bytes', () => {}, { ...structuredClone(created), content: { ...structuredClone(created.content), amount: 1 } }],
    ['an unrelated node transaction', () => { node.facts.tx = { ...signedCreate({ TEST: 'other' }, { writer: BUYER, logicalAddress, artifactKind: 'Agreement' }), status: 'confirmed', blockNumber: 7 }; }],
    ['a missing block', () => { node.facts.block = null; }],
    ['an unconfirmed block', () => { node.facts.block.status = 'pending'; }],
  ];
  for (const [label, change, projection] of cases) await t.test(label, async () => {
    const block = structuredClone(node.facts.block);
    change();
    try { unestablished(await read(projection)); } finally { node.facts.tx = restoredTx(); node.facts.block = block; }
  });
  await t.test('a foreign error at the source keeps its cause', async () => {
    const injected = new Error('TEST foreign source error');
    node.fail('getTxByHash', injected);
    try {
      const result = await read();
      unestablished(result);
      assert.equal(result.cause.cause, injected, 'the source read error, whose cause is the injected error');
      assert.equal(result.projectionAttribution, 'supplied-agreement-projection');
    } finally { node.fail('getTxByHash', undefined); }
  });
});
