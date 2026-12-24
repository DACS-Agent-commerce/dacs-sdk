// The host's fee ceiling for a purchase and each write on the two purchase factories: the construction check, and the check made at each paid
// write (the payment handoff, the cancel release and the buyer's Agreement CREATE) before anything is saved,
// moved, offered to the wallet or sent to the seller. The hold is lifted through the test resolve hook.
import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { fixedPriceAgreementLogicalAddress } from '@kynesyslabs/dacs';
import { DACS_SELLER_HTTP_PATHS } from '@kynesyslabs/dacs/wire';
import { setPurchaseAdmission, T0 } from './helpers/wire-client-fixture.mjs';
import { bindFixture } from './fixtures/tp1-authority-reader.mjs';

beforeEach((t) => t.mock.method(Date, 'now', () => T0));
const { compositionWorld, ACCOUNT_ID } = await import('./helpers/public-composition-world.mjs');
const { sellerFlow } = await import('./helpers/stored-request-flows.mjs');
const { receiptWorld } = await import('./helpers/seller-receipt-reservation-world.mjs');
const client = await import('../src/index.mjs');
const { admitPublicFactory, assertWithinFeeCeiling, assertWriteWithinFeeCeiling } = await import('../src/public-admission.mjs');
const { createPurchaseService: createInternalPurchaseService } = await import('../src/purchases.mjs');
const { DemosSr2BridgeError } = await import('../src/dacs/demos-sr2-wallet-bridge.mjs');
const { claimForAddress } = await import('../src/signatures.mjs');
const { fakeNode } = await import('./helpers/public-demos-reader-node.mjs');

// The composed price is 2.5 DEM, the cancel release is 1 DEM and the chain double's fee is 1 OS. A tiny ceiling is below both amounts, so a
// write that passes it shows the check ignores the amount; the fee decides alone.
const TINY_CEILING_OS = '2';
const PROPOSALS = DACS_SELLER_HTTP_PATHS.proposals;
const SLOT_HASH = 'e'.repeat(64);
const OTHER_PAYEE = '0x' + '5'.repeat(64);
const MALFORMED_CEILINGS = [undefined, null, '', '0', '-1', '1.5', '01', ' 1', '1e9', 50_000_000_000, 50_000_000_000n, {}];

const typeErrorOf = (message) => (error) => error instanceof TypeError && error.message === message;
const refusesCeiling = typeErrorOf('fee_ceiling_required');
const refusesWriteFee = (error) => error?.code === 'write-fee-cap';
const PUBLIC_FACTORIES = [['createPurchaseService', () => client.createPurchaseService], ['createProtocolPurchases', () => client.createProtocolPurchases]];

// Construction inputs whose every read is counted, so a refusal can show it touched no store and read no fee.
async function countedOptions() {
  const { binding, currentLocal } = await bindFixture();
  const reads = { count: 0 };
  const counted = () => new Proxy({}, { get() { reads.count++; return () => {}; } });
  const chain = { getTransactionFees: async () => { reads.count++; return 1n; } };
  return { reads, options: { db: counted(), store: counted(), ops: counted(), coordinates: counted(), admission: { binding, currentLocal }, chain } };
}

async function admittedWorld(t, options) {
  setPurchaseAdmission('testnet-tp1');
  t.after(() => setPurchaseAdmission('held'));
  return compositionWorld(t, options);
}

const handoffRequest = ({ operation, token }) => ({ operationId: operation.id, token });

// An Agreement purchase its seller has committed to, and its database rows as text. The price is 9 DEM, above the 8 DEM ceiling.
// The signed CREATE cost 4 DEM, so the ceiling leaves the payment a limit of 4 DEM.
const PAYMENT_LIMIT_OS = 4_000_000_000n;
const CREATE_COST_OS = 4_000_000_000n;
async function committedAgreementPurchase(t) {
  setPurchaseAdmission('testnet-tp1');
  t.after(() => setPurchaseAdmission('held'));
  const priceOs = 9_000_000_000n, payFeeOs = PAYMENT_LIMIT_OS;
  const world = await receiptWorld(t, { feeCeilingOs: String(PAYMENT_LIMIT_OS + CREATE_COST_OS), priceOs, payFeeOs,
    receipt: (agreementHash) => ({ agreementHash, reservedMaximumOs: String(priceOs + payFeeOs + 3000n) }) });
  await world.commit();
  const rows = () => JSON.stringify(['operations', 'operation_events', 'write_coordinates'].map((name) => world.p.db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all()));
  return { world, rows };
}

// A world whose chain double reports `fee` for every transaction.
async function worldWithFee(t, fee, options) {
  const world = await admittedWorld(t, options);
  world.chain.getTransactionFees = async () => fee;
  return world;
}

test('the exported ceiling passes a network fee of exactly 18 DEM and refuses one OS more, whatever the price', async () => {
  const eighteenDemOs = 18_000_000_000n;
  assert.equal(client.PAID_WRITE_FEE_CEILING_OS, eighteenDemOs.toString());
  assert.doesNotThrow(() => assertWithinFeeCeiling(client.PAID_WRITE_FEE_CEILING_OS, eighteenDemOs));
  assert.throws(() => assertWithinFeeCeiling(client.PAID_WRITE_FEE_CEILING_OS, eighteenDemOs + 1n), refusesWriteFee);
  const chainWithFee = (fee) => ({ getTransactionFees: async () => fee });
  await assertWriteWithinFeeCeiling(client.PAID_WRITE_FEE_CEILING_OS, chainWithFee(eighteenDemOs));
  await assert.rejects(assertWriteWithinFeeCeiling(client.PAID_WRITE_FEE_CEILING_OS, chainWithFee(eighteenDemOs + 1n)), refusesWriteFee);
});

test('the fee check refuses a malformed ceiling, a fee that is not a non-negative bigint and an unreadable fee, keeping the read error as the cause', async () => {
  for (const feeCeilingOs of MALFORMED_CEILINGS) assert.throws(() => assertWithinFeeCeiling(feeCeilingOs, 1n), refusesWriteFee, String(feeCeilingOs));
  for (const fee of [undefined, null, 1, '1', -1n]) assert.throws(() => assertWithinFeeCeiling(TINY_CEILING_OS, fee), refusesWriteFee, String(fee));
  const readError = new Error('TEST-fee-unavailable');
  await assert.rejects(assertWriteWithinFeeCeiling(TINY_CEILING_OS, { getTransactionFees: async () => { throw readError; } }), (error) => refusesWriteFee(error) && error.cause === readError);
});

test('a public purchase factory without a valid per-write fee ceiling throws fee_ceiling_required before reading any store, after the admission, runtime, stop_seam_invalid and passive_only_invalid checks', async (t) => {
  const { reads, options } = await countedOptions();
  const version = Object.getOwnPropertyDescriptor(process, 'version');
  t.after(() => Object.defineProperty(process, 'version', version));
  const runningOn = (value) => Object.defineProperty(process, 'version', { value, configurable: true });
  // Each earlier check refuses first, though the ceiling is also missing.
  const order = [
    ['no admission', { admission: undefined }, 'v22.22.2', typeErrorOf('admission_required')],
    ['refused runtime', {}, 'v20.19.0', (error) => error.code === 'runtime_unsupported'],
    ['async stop check', { stopped: async () => false }, 'v22.22.2', typeErrorOf('stop_seam_invalid')],
    ['passiveOnly not true', { passiveOnly: false }, 'v22.22.2', typeErrorOf('passive_only_invalid')],
    ['synchronous stop check, no ceiling', { stopped: () => false }, 'v22.22.2', refusesCeiling],
    ['no stop check, no ceiling', {}, 'v22.22.2', refusesCeiling],
  ];
  for (const [name, factory] of PUBLIC_FACTORIES) {
    for (const [leg, given, nodeVersion, refused] of order) {
      runningOn(nodeVersion);
      assert.throws(() => factory()({ ...options, ...given }), refused, `${name}: ${leg}`);
    }
    runningOn(version.value);
    for (const feeCeilingOs of MALFORMED_CEILINGS) {
      assert.throws(() => factory()({ ...options, feeCeilingOs }), refusesCeiling, `${name} ${String(feeCeilingOs)}`);
    }
  }
  assert.equal(reads.count, 0);
});

test('passing feeCeiling: false in the options does not turn off the ceiling check on either public factory', async () => {
  const { reads, options } = await countedOptions();
  for (const [name, factory] of PUBLIC_FACTORIES) {
    assert.throws(() => factory()(options), refusesCeiling, name);
    for (const feeCeiling of [false, true]) assert.throws(() => factory()({ ...options, feeCeiling }), refusesCeiling, `${name} feeCeiling ${feeCeiling}`);
  }
  assert.equal(reads.count, 0);
});

test('a public purchase factory whose chain has no getTransactionFees function throws fee_ceiling_required; the stop-seam wrapper and the listing verifier construct without a ceiling', async () => {
  const { reads, options } = await countedOptions();
  for (const [name, factory] of PUBLIC_FACTORIES) {
    for (const [label, chain] of [['no chain', undefined], ['null chain', null], ['no fee reader', {}], ['a fee value, not a reader', { getTransactionFees: 1n }]]) {
      assert.throws(() => factory()({ ...options, feeCeilingOs: client.PAID_WRITE_FEE_CEILING_OS, chain }), refusesCeiling, `${name}: ${label}`);
    }
  }
  assert.equal(reads.count, 0, 'construction never reads the fee');
  const wrapped = admitPublicFactory(() => ({ act: () => 1 }), { hostStop: true })({ admission: options.admission, stopped: () => false });
  assert.equal(typeof wrapped.act, 'function');
  assert.equal(typeof client.createListingVerifier({ admission: options.admission, directory: {}, chain: {} }).verify, 'function');
});

test('a passiveOnly purchase composition without a fee ceiling constructs and its passive readers answer', async (t) => {
  const world = await compositionWorld(t, { passiveOnly: true, feeCeilingOs: null });
  const { operation, token } = world.seed({ status: 'awaiting_approval', key: 'TEST-passive' });
  assert.equal(world.service.status(ACCOUNT_ID, operation.id, token).operation.id, operation.id);
  assert.equal(world.service.portalOperation(operation.id, token).id, operation.id);
  assert.doesNotThrow(() => world.protocol.supportsMode(operation));
});

// Regression coverage: the per-write check that was there before the purchase total.
test('a payment handoff whose network fee is over the ceiling refuses write-fee-cap with nothing saved, moved or offered', async (t) => {
  const { world, rows } = await committedAgreementPurchase(t);
  world.hooks.networkFee = async () => PAYMENT_LIMIT_OS + 1n;
  await assert.rejects(world.approve(), refusesWriteFee, 'the approval is recorded and its handoff refused');
  const before = rows();
  await assert.rejects(world.prepareHandoff(), refusesWriteFee);
  assert.equal(rows(), before, 'no coordinates, transition or event');
  assert.equal(world.coordinates(), 0);
  assert.equal(world.get().status, 'approved');
});

test('a payment handoff whose price is above the ceiling proceeds when the network fee is equal to the ceiling', async (t) => {
  const { world } = await committedAgreementPurchase(t);
  world.hooks.networkFee = async () => PAYMENT_LIMIT_OS;
  const result = await world.approve();
  assert.equal(result.paymentFeeCeilingOs, String(PAYMENT_LIMIT_OS));
  assert.ok(result.payload, 'the payment is offered');
  assert.equal(world.get().status, 'payment_handoff');
});

test('a payment already handed out is not offered again, whether the network fee is over the ceiling or equal to it', async (t) => {
  const { world } = await committedAgreementPurchase(t);
  await world.approve();
  for (const fee of [PAYMENT_LIMIT_OS + 1n, PAYMENT_LIMIT_OS]) {
    world.hooks.networkFee = async () => fee;
    const { payload, refused } = await world.prepareHandoff();
    assert.deepEqual({ payload, refused }, { payload: null, refused: 'native_payment_already_issued' }, `fee ${fee}`);
    assert.equal(world.get().status, 'payment_handoff');
  }
  assert.equal(world.effects.payloads, 1, 'only the first handoff offers the payment');
});

test('a cancel whose network fee is over the ceiling refuses write-fee-cap and leaves the purchase unchanged', async (t) => {
  const world = await worldWithFee(t, 3n, { feeCeilingOs: TINY_CEILING_OS });
  const purchase = world.seed({ status: 'payment_handoff', key: 'TEST-cancel', handoff: true });
  const before = world.rows();
  await assert.rejects(world.service.cancel({ accountId: ACCOUNT_ID, operationId: purchase.operation.id }), refusesWriteFee);
  assert.equal(world.rows(), before);
  assert.equal(world.ops.get(ACCOUNT_ID, purchase.operation.id).status, 'payment_handoff');
});

test('a cancel release at the per-write limit is offered for a payment already handed out, and one OS over is refused', async (t) => {
  const world = await worldWithFee(t, 18_000_000_000n);
  const purchase = world.seed({ status: 'payment_handoff', key: 'TEST-release', handoff: true });
  const { expectedNonce } = world.coordinates.get(purchase.operation.id);
  const request = { accountId: ACCOUNT_ID, operationId: purchase.operation.id };
  world.chain.getTransactionFees = async () => 18_000_000_001n;
  await assert.rejects(world.service.cancel(request), refusesWriteFee);
  world.chain.getTransactionFees = async () => 18_000_000_000n;
  const { release } = await world.service.cancel(request);
  assert.equal(release.content.nonce, expectedNonce);
});

test('a cancel whose release transfer is above the ceiling offers the release when the network fee is equal to the ceiling', async (t) => {
  const world = await worldWithFee(t, 2n, { feeCeilingOs: TINY_CEILING_OS });
  const purchase = world.seed({ status: 'payment_handoff', key: 'TEST-cancel-allowed', handoff: true });
  const result = await world.service.cancel({ accountId: ACCOUNT_ID, operationId: purchase.operation.id });
  assert.ok(result.release, 'the release transfer is offered');
  assert.equal(result.operation.status, 'payment_uncertain');
});

test('a cancel whose nonce slot already holds the wallet\'s own other transaction answers that transaction whatever the fee', async (t) => {
  const world = await admittedWorld(t);
  const purchase = world.seed({ status: 'payment_handoff', key: 'TEST-slot', handoff: true });
  Object.assign(world.chain, {
    getTransactionFees: async () => 10n ** 20n,
    getAddressNonce: async () => 7,
    findTransferAtNonce: async () => ({ status: 'found', hash: SLOT_HASH }),
    observeTransfer: async () => ({ status: 'included', txHash: SLOT_HASH, payer: world.wallet.address, payee: OTHER_PAYEE, amountOs: '5', blockNumber: 10 }),
    getTransaction: async () => ({ hash: SLOT_HASH, status: 'confirmed', blockNumber: 10, content: { from: world.wallet.address, from_ed25519_address: world.wallet.address, nonce: 7 } }),
  });
  const result = await world.service.cancel({ accountId: ACCOUNT_ID, operationId: purchase.operation.id });
  assert.equal(result.slotTxHash, SLOT_HASH);
  assert.equal(result.release, undefined);
});

test('a network fee over the ceiling is refused write-fee-cap at protocol start, before the Agreement write', async (t) => {
  const world = await worldWithFee(t, 3n, { feeCeilingOs: TINY_CEILING_OS });
  const { operation } = await world.prepare();
  const token = world.ops.handoffTokenFor(operation.id);
  const before = world.rows();
  const effects = () => [world.counters.sellerLookups, world.native.calls.length, world.native.writes.length];
  const effectsBefore = effects();
  await assert.rejects(world.service.agreementIdentity({ operationId: operation.id, token, address: world.wallet.address }), refusesWriteFee);
  assert.equal(world.rows(), before);
  assert.deepEqual(effects(), effectsBefore, 'no seller request or native call');
  assert.equal(world.ops.get(ACCOUNT_ID, operation.id).state.protocol.planned, undefined, 'no Agreement plan');
});

test('a purchase starts when both writes and the storage reserve add up to exactly the ceiling and refuses one OS over, before any seller request', async (t) => {
  for (const [fee, feeCeilingOs] of [[7_500_000_000n, '17999999999'], [7_500_000_001n, '18000000000'], [2n, '3000000003']]) {
    const world = await worldWithFee(t, fee, { feeCeilingOs });
    const { operation } = await world.prepare();
    const token = world.ops.handoffTokenFor(operation.id);
    const snapshot = () => [world.rows(), world.counters.sellerLookups, world.native.calls.length, world.native.writes.length];
    const before = snapshot();
    await assert.rejects(world.service.agreementIdentity({ operationId: operation.id, token, address: world.wallet.address }), refusesWriteFee);
    assert.deepEqual(snapshot(), before);
  }
  const exact = await worldWithFee(t, 7_500_000_000n);
  assert.ok((await exact.preparedWithIdentity()).signature);
});

test('the listing price is excluded when two fees and the storage reserve exactly reach the ceiling', async (t) => {
  const world = await worldWithFee(t, 2n, { feeCeilingOs: '3000000004' });
  assert.ok((await world.preparedWithIdentity()).signature, 'the buyer is asked to sign');
});

// A world whose fee reads go through the shipped public reader to a node that answers `node.fees`.
async function worldWithNodeFees(t) {
  const world = await admittedWorld(t), node = { fees: { networkFee: 1, rpcFee: 1, additionalFee: 0 } };
  const reader = fakeNode({ answer: ({ message }) => (message === 'getNetworkParameters' ? node.fees : undefined) }).reader();
  world.chain.getTransactionFees = (options) => reader.getTransactionFees(options);
  const effects = () => [world.rows(), world.counters.sellerLookups, world.counters.challengesIssued, world.native.calls.length, world.native.writes.length];
  return { world, node, effects };
}
const refusesAdditionalFee = (error) => error?.code === 'additional_fee_unsupported';

test('a purchase does not start while the node asks for an additional fee, and the same request starts once it is gone', async (t) => {
  const { world, node, effects } = await worldWithNodeFees(t), before = effects();
  for (const [additionalFee, refused] of [[1, refusesAdditionalFee], ['1', (error) => error?.code === 'buyer_balance_unavailable'], [null, (error) => error?.code === 'buyer_balance_unavailable']]) {
    node.fees = { networkFee: 1, rpcFee: 1, additionalFee };
    await assert.rejects(world.prepare(), refused, String(additionalFee));
    assert.deepEqual(effects(), before, 'nothing saved, sent or offered');
  }
  node.fees = { networkFee: 1, rpcFee: 1, additionalFee: 0 };
  assert.equal((await world.prepare()).created, true);
  const other = await worldWithNodeFees(t);
  other.node.fees = { networkFee: 1, rpcFee: 1 };
  assert.equal((await other.world.prepare()).created, true, 'a node that names no additional fee is unchanged');
});

test('an additional fee that appears after the purchase was prepared refuses its protocol start, and a cancel is still offered', async (t) => {
  const { world, node, effects } = await worldWithNodeFees(t), { operation } = await world.prepare();
  const token = world.ops.handoffTokenFor(operation.id), before = effects();
  node.fees = { networkFee: 1, rpcFee: 1, additionalFee: 1 };
  await assert.rejects(world.service.agreementIdentity({ operationId: operation.id, token, address: world.wallet.address }), refusesAdditionalFee);
  assert.deepEqual(effects(), before, 'nothing saved, sent or offered');
  const paid = await worldWithNodeFees(t), { operation: issued } = paid.world.seed({ status: 'payment_handoff', key: 'TEST-paid', handoff: true });
  paid.node.fees = node.fees;
  assert.ok((await paid.world.service.cancel({ accountId: ACCOUNT_ID, operationId: issued.id })).release);
});

test('the buyer balance check still refuses a protocol start whose price and fee exceed the buyer\'s funds, with a fee under the ceiling', async (t) => {
  const world = await admittedWorld(t);
  const { operation } = await world.prepare();
  const token = world.ops.handoffTokenFor(operation.id);
  world.chain.getAddressBalance = async () => 1n;
  await assert.rejects(world.service.agreementIdentity({ operationId: operation.id, token, address: world.wallet.address }), (error) => error.code === 'buyer_balance_insufficient');
  assert.equal(world.ops.get(ACCOUNT_ID, operation.id).state.protocol.planned, undefined, 'no Agreement plan');
});

// The buyer's delegated Agreement submission through the real protocol factory; the seller proposal is the first command the
// exchange sends.
async function agreementSubmission(t, factoryOptions, { arrange = () => {}, configOverrides } = {}) {
  t.mock.restoreAll();
  let flow, service;
  const outcome = sellerFlow(t, 'agreement', (s, state, built) => { flow = s; service = built; return arrange(s, state); }, configOverrides, factoryOptions)
    .then(({ result }) => ({ result }), (error) => ({ error }));
  const settled = await outcome;
  if (!flow && settled.error) throw settled.error;
  return { ...settled, flow, service };
}
// The seller commands the purchase saved before sending them.
const sellerCommands = (flow) => flow.commandSends().map(({ requestId }) => flow.p.get().state.protocol.delegatedCommandHandoffs[requestId]);
const eventCount = (flow) => flow.p.db.prepare('SELECT count(*) AS n FROM operation_events').get().n;
const failingFees = { getTransactionFees: async () => { throw new Error('TEST-fee-unavailable'); } };

test('an Agreement submission refuses an excessive or unreadable fee before seller contact and accepts the exact purchase ceiling', async (t) => {
  for (const [label, factoryOptions] of [['over the ceiling', { chain: { getTransactionFees: async () => 3n }, feeCeilingOs: TINY_CEILING_OS }],
    ['one OS over in total', { feeCeilingOs: '3000000003', chain: { getTransactionFees: async () => 2n } }],
    ['no fee reader', { chain: {} }], ['unreadable fee', { chain: failingFees }]]) {
    const { error, flow, service } = await agreementSubmission(t, factoryOptions);
    assert.ok(refusesWriteFee(error), label);
    if (label === 'unreadable fee') assert.equal(error.cause?.message, 'TEST-fee-unavailable');
    const before = { row: JSON.stringify(flow.p.get()), events: eventCount(flow) };
    await assert.rejects(service.submitAgreement(flow.p.get(), { agreementSignature: 'TEST-new-signature' }), refusesWriteFee, label);
    assert.deepEqual({ row: JSON.stringify(flow.p.get()), events: eventCount(flow) }, before, `${label}: nothing saved`);
    assert.equal(flow.p.get().state.protocol.signatures.agreement, flow.agreementSignature, label);
    assert.equal(flow.p.get().state.protocol.walletAnchor, undefined, label);
    assert.deepEqual([sellerCommands(flow).length, flow.w.signatures() - flow.initialSignatures], [0, 0], `${label}: no seller request`);
  }
  const { error, flow } = await agreementSubmission(t, { feeCeilingOs: '3000000004', chain: { getTransactionFees: async () => 2n } });
  assert.equal(error, undefined);
  assert.deepEqual(sellerCommands(flow).filter(({ route }) => route === PROPOSALS).map(({ route, stage }) => [route, stage]), [[PROPOSALS, 'answered']], 'the real host answered one seller proposal');
  assert.equal(flow.w.host.counts.baseCalls.receiveProposal, 1);
});

test('an Agreement write refuses a ceiling that covers only the network fee and leaves no room for storage', async (t) => {
  const { error, flow } = await agreementSubmission(t, { feeCeilingOs: '1', chain: { getTransactionFees: async () => 1n } });
  assert.ok(refusesWriteFee(error));
  assert.deepEqual(sellerCommands(flow), []);
  assert.equal(flow.p.get().state.protocol.walletAnchor, undefined);
});

test('a new Agreement CREATE is refused when the whole purchase would be over the ceiling, and a kept one is still read back', async (t) => {
  for (const [fee, feeCeilingOs] of [[7_500_000_000n, '17999999999'], [7_500_000_001n, '18000000000']]) {
    const options = { feeCeilingOs, chain: { getTransactionFees: async () => fee } };
    const { error, flow } = await agreementSubmission(t, options);
    assert.ok(refusesWriteFee(error));
    assert.deepEqual(sellerCommands(flow), []);
    assert.equal(flow.w.signatures(), flow.initialSignatures);
    assert.equal(flow.p.get().state.protocol.walletAnchor, undefined);
    const { calls, bridge } = recordingBridge(() => ({ status: 'indeterminate' }));
    assert.equal((await resumeRetainedIntent(t, options, bridge)).error, undefined);
    assert.deepEqual(calls, ['resume']);
  }
  const exact = await agreementSubmission(t, { feeCeilingOs: '18000000000', chain: { getTransactionFees: async () => 7_500_000_000n } });
  assert.equal(exact.error, undefined);
  assert.equal(exact.flow.w.host.counts.baseCalls.receiveProposal, 1);
});

// The retained intent `anchorAgreement` expects for this purchase's Agreement.
function retainedIntent(flow) {
  const jobId = flow.p.get().terms.protocol.jobId;
  return { logicalAddress: fixedPriceAgreementLogicalAddress(jobId), artifact: flow.made.agreement, writer: claimForAddress(flow.p.get().terms.buyer.wallet),
    artifactKind: 'Agreement', jobId, receiptContentHash: flow.made.agreementHash };
}

// Submits a purchase that already keeps a CREATE intent; the exchange reaches the anchor step, as the real coordinator does once
// the seller has the proposal. Returns the anchor step's answer and the events written after the intent was seeded.
async function resumeRetainedIntent(t, factoryOptions, bridge) {
  let anchorAnswer, intentEvents = 0;
  const { error, flow } = await agreementSubmission(t, factoryOptions, {
    configOverrides: { walletAgreement: { bridgeFor: () => bridge } },
    arrange: (s, state) => {
      s.patch({ walletAnchor: retainedIntent(s) });
      intentEvents = eventCount(s);
      state.exchange = async ({ anchorAdapter }) => {
        const intent = retainedIntent(s);
        anchorAnswer = await anchorAdapter.anchorAgreement({ artifact: intent.artifact, agreementHash: intent.receiptContentHash, logicalAddress: intent.logicalAddress });
        return { disposition: 'indeterminate', stage: 'agreement-anchor', reason: 'TEST-retained' };
      };
    },
  });
  const newEvents = JSON.stringify(flow.p.db.prepare('SELECT * FROM operation_events').all().slice(intentEvents));
  return { error, anchorAnswer, newEvents };
}

// A wallet bridge that records its calls; `resume` answers with `resumeAnswer`, which may throw.
function recordingBridge(resumeAnswer) {
  const calls = [];
  return { calls, bridge: { resume: async () => { calls.push('resume'); return resumeAnswer(); }, anchor: async () => { calls.push('anchor'); return { status: 'indeterminate' }; } } };
}

test('a retained Agreement CREATE intent still resumes under a lowered ceiling and under an unreadable fee, and no new CREATE is issued', async (t) => {
  for (const [label, factoryOptions] of [['lowered ceiling', { feeCeilingOs: '1' }], ['unreadable fee', { chain: failingFees }]]) {
    const { calls, bridge } = recordingBridge(() => ({ status: 'indeterminate', code: 'TEST-readback-pending' }));
    const { error, anchorAnswer, newEvents } = await resumeRetainedIntent(t, factoryOptions, bridge);
    assert.equal(error, undefined, label);
    assert.equal(anchorAnswer.disposition, 'indeterminate', label);
    assert.deepEqual(calls, ['resume'], label);
    assert.doesNotMatch(newEvents, /protocol_wallet_anchor_intent/, label);
  }
});

// The real bridge's `resume` refuses a plan that is still prepared with handoff-not-issued, before any wallet request.
test('a retained intent whose wallet plan is still prepared, under a lowered ceiling and with no fee reader, keeps the resume refusal handoff-not-issued with no wallet request and no new intent', async (t) => {
  const { calls, bridge } = recordingBridge(() => { throw new DemosSr2BridgeError('handoff-not-issued', 'no wallet handoff was issued for this plan, and resume cannot issue one'); });
  const { error, anchorAnswer, newEvents } = await resumeRetainedIntent(t, { feeCeilingOs: '1', chain: {} }, bridge);
  assert.equal(error, undefined);
  assert.match(anchorAnswer.reason, /^wallet anchor: handoff-not-issued:/);
  assert.deepEqual(calls, ['resume'], 'no anchor, so no wallet request');
  assert.doesNotMatch(newEvents, /protocol_wallet_anchor_intent/);
});

test('an internal purchase factory given no ceiling refuses each paid write with write-fee-cap', async (t) => {
  const world = await admittedWorld(t);
  const service = createInternalPurchaseService({ db: world.db, ops: world.ops, coordinates: world.coordinates, store: world.store, chain: world.chain, protocol: world.protocol,
    accounts: { listWallets: () => [{ address: world.wallet.address }] }, verifier: { verify: async () => assert.fail('the ceiling refuses before the listing is read') },
    challenges: {}, config: { demAmountEncoding: 'os-string', publicOrigin: 'https://portal.example.invalid' }, purposes: { APPROVE_PURCHASE: 'TEST-approve' } });
  const approved = world.seed({ status: 'approved', key: 'TEST-internal-handoff', protocolTerms: world.nativeTerms, currentListing: true });
  let before = world.rows();
  await assert.rejects(service.prepareHandoff(handoffRequest(approved)), refusesWriteFee, 'handoff');
  assert.equal(world.rows(), before);
  // Seeded after the handoff: a handed-out payment blocks the wallet's other purchases before any fee is read.
  const handedOff = world.seed({ status: 'payment_handoff', key: 'TEST-internal-cancel', handoff: true });
  before = world.rows();
  await assert.rejects(service.cancel({ accountId: ACCOUNT_ID, operationId: handedOff.operation.id }), refusesWriteFee, 'cancel release');
  assert.equal(world.rows(), before);
  const { error, flow } = await agreementSubmission(t, { feeCeilingOs: undefined });
  assert.ok(refusesWriteFee(error), 'Agreement CREATE');
  assert.deepEqual(sellerCommands(flow), []);
});
