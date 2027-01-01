import assert from 'node:assert/strict';
import { join } from 'node:path';
import { canonicalize, sha256Hex } from '@kynesyslabs/dacs';
import { completeWireEffect, inspectWireOperation, openWireRequestJournal } from '@kynesyslabs/dacs/wire';
import { createPurchaseCapacity } from '../../src/dacs/seller-purchase-capacity.mjs';
import { sellerStoreInternals } from '../../src/dacs/seller-transport-auth.mjs';
import { accountingFixture, BUYER, CONTEXT, JOB, JOB2, PAYMENTS, PROPOSALS, SELLER } from './reservation-accounting-fixture.mjs';
import { approvingChainJournal } from './payment-evidence-test-journals.mjs';
import { evidenceInput, walletChain } from './payment-evidence-wallet-chain.mjs';

// A signed and admitted report over the real seller ledger, wire files and wallet.
// The chain is local. Only the host normally adds delivered to the journal view.
export async function paidPlace(t, { annotate = false } = {}) {
  const wallet = walletChain(), tx = sha256Hex('ordinary transfer');
  let session = null, capacity, journal;
  const target = { jobId: JOB, seller: SELLER.claim, path: PAYMENTS };
  const view = request => {
    observations++;
    const result = inspectWireOperation(journal, request);
    return annotate && request.path === PAYMENTS && result.state === 'completed' ? { ...result, delivered: true } : result;
  };
  let observations = 0;
  const paid = () => wallet.chain.applied.length === 1;
  const f = await accountingFixture(t, { maxJobs: 1, maxContextRecords: 1, leaveCapacityToTest: true,
    wireOperationView: view, keepsPurchase: () => true, holdsPayment: paid,
    readPaymentState: () => ({ started: true, paid: paid() }),
    contextSessionState: ({ jobId }) => jobId === JOB ? session : null });
  const port = () => sellerStoreInternals(f.store());
  function bind(maxRecords) {
    journal = journal ? openWireRequestJournal(f.journalDir, { clock: f.now, leaseMs: 300000 }) : f.journal;
    capacity = createPurchaseCapacity({ store: f.store(), now: f.now, sessionState: port().sessionState, maxRecords });
  }
  bind();
  const { agreementHash, listingPin } = await f.continuation(JOB);
  const context = await f.admitContext(f.payload({ path: CONTEXT, listingPin }));
  port().transaction(() => capacity.allocateWithin(context.payload));
  const step = path => f.admit(f.payload({ path, agreementHash, listingPin }));
  for (const input of [context, await step(PROPOSALS), await step('/dacs/v1/commitments')]) {
    completeWireEffect(f.journal, await f.reserve(input), { status: 200, text: '{}' });
  }
  async function report() {
    const input = await f.payment(JOB, {}, tx);
    const wireBody = JSON.stringify({ payerPayingKey: BUYER.claim, txHash: tx });
    assert.equal(sha256Hex(wireBody), input.payload.bodyHash);
    return { ...input, checked: { body: input.checked.body, wireBody, reserve: () => input.checked.reserve() } };
  }
  const first = await report(), effect = await f.reserve(first);
  assert.equal(effect.state, 'new');
  const path = join(f.dir, 'evidence.sqlite'), artifact = { jobId: JOB, txHash: tx };
  const input = evidenceInput(wallet.claim, { jobId: JOB, artifact, logicalAddress: `dacs4:payment:${JOB}:demos-native:DEM:2`,
    receiptContentHash: sha256Hex(canonicalize(artifact)) });
  const writer = approvingChainJournal(path, wallet, { now: f.now });
  let hash;
  try {
    const sent = await writer.ensureEvidence({ ...input, expectedJournalId: writer.journalId, authorize: () => true, recheck: async () => {} });
    assert.equal(sent.status, 'submitted');
    hash = sent.txHash;
    wallet.land(hash);
    assert.deepEqual(wallet.chain.applied, [hash]);
  } finally { writer.close(); }
  const answer = { status: 200, text: JSON.stringify({ status: 'payment-evidenced', jobId: JOB, tx, evidence: hash }) };
  completeWireEffect(f.journal, effect, answer);
  function stillPaid() {
    assert.deepEqual(view(target).outcome, answer);
    assert.deepEqual(f.payments().map(row => [row.jobId, row.tx]), [[JOB, tx]]);
    assert.equal(f.db.prepare('SELECT 1 FROM kit_unpaid_order_lines WHERE jobId = ?').get(JOB), undefined);
    assert.deepEqual([Object.keys(wallet.chain.signed), wallet.chain.sent, wallet.chain.applied], [[hash], [hash], [hash]]);
  }
  stillPaid();
  function cleanup() {
    capacity.releaseTerminalAllocations();
    port().retireSlots(f.now());
  }
  return { f, first, report, view, stillPaid, answer, cleanup, capacity: () => capacity,
    end(state) { session = state; f.setTime(f.now() + 7200000); cleanup(); },
    restart(maxRecords) { session = null; f.reopen(); bind(maxRecords); stillPaid(); },
    verifyDelivery() { annotate = true; }, observations: () => observations,
    places: () => [f.store().jobSlotReleased(JOB), port().admissionCounts().contextRecords],
    async next() {
      const start = await f.admitContext(f.payload({ jobId: JOB2, path: context.route }));
      assert.equal((await f.reserve(start)).state, 'new');
      const retry = await f.reserve(await report());
      assert.equal(retry.state, 'completed');
      assert.deepEqual(retry.outcome, answer);
      stillPaid();
    } };
}
