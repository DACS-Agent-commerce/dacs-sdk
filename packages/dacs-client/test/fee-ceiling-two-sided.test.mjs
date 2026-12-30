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
const { transferAnswers } = await import('./helpers/transfer-answers.mjs');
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

// A world whose fee reads go through the shipped public reader to a node that answers `node.fees`.
async function worldWithNodeFees(t) {
  const world = await admittedWorld(t), node = { fees: { networkFee: 1, rpcFee: 1, additionalFee: 0 } };
  const reader = fakeNode({ answer: ({ message }) => (message === 'getNetworkParameters' ? node.fees : undefined) }).reader();
  world.chain.getTransactionFees = (options) => reader.getTransactionFees(options);
  const effects = () => [world.rows(), world.counters.sellerLookups, world.counters.challengesIssued, world.native.calls.length, world.native.writes.length];
  return { world, node, effects };
}
const refusesAdditionalFee = (error) => error?.code === 'additional_fee_unsupported';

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




test('a cancel above the fee ceiling leaves an issued payment held without a release transfer', async (t) => {
  const world = await worldWithFee(t, 3n, { feeCeilingOs: TINY_CEILING_OS });
  const purchase = world.seed({ status: 'payment_handoff', key: 'TEST-cancel', handoff: true });
  const result = await world.service.cancel({ accountId: ACCOUNT_ID, operationId: purchase.operation.id });
  assert.deepEqual([result.cancelled, result.release, result.operation.status], [false, undefined, 'payment_uncertain']);
});

test('a cancel at the per-write limit and one OS over both keep the original transfer', async (t) => {
  const world = await worldWithFee(t, 18_000_000_000n);
  const purchase = world.seed({ status: 'payment_handoff', key: 'TEST-release', handoff: true });
  const request = { accountId: ACCOUNT_ID, operationId: purchase.operation.id };
  const saved = world.coordinates.get(request.operationId);
  for (const fee of [18_000_000_001n, 18_000_000_000n]) {
    world.chain.getTransactionFees = async () => fee;
    const result = await world.service.cancel(request);
    assert.deepEqual([result.cancelled, result.release, result.operation.status], [false, undefined, 'payment_uncertain']);
    assert.deepEqual(world.coordinates.get(request.operationId), saved);
  }
});

test('a cancel at a small fee ceiling offers no other transfer', async (t) => {
  const world = await worldWithFee(t, 2n, { feeCeilingOs: TINY_CEILING_OS });
  const purchase = world.seed({ status: 'payment_handoff', key: 'TEST-cancel-allowed', handoff: true });
  const result = await world.service.cancel({ accountId: ACCOUNT_ID, operationId: purchase.operation.id });
  assert.deepEqual([result.cancelled, result.release, result.operation.status], [false, undefined, 'payment_uncertain']);
});
