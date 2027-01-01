// Start at the durable boundary of step 36, independently of Vet. This host
// has a native payment consumer, no delivery consumer and no live seller.
import test from 'node:test';
import assert from 'node:assert/strict';
import '../../packages/dacs-client/test/helpers/wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from '../../packages/dacs-client/test/helpers/retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { sha256Hex } = await import('@kynesyslabs/dacs/canonical');
const { provePayment, trustFrom } = await import('@kynesyslabs/dacs/evidence');
const { retainedLaneWorld, NOW } = await import('../../packages/dacs-client/test/helpers/retained-native-lane-world-two-sided.mjs');
const { buildNativeTransferPayload } = await import('../../packages/dacs-client/src/dacs/wallet-transactions.mjs');
const { HANDED_TO_WALLET } = await import('../../packages/dacs-client/src/dacs/unpaid-closing.mjs');
const { bindPaymentReader, paymentReading, paymentRelease } = await import('../../packages/dacs-client/src/dacs/payment-inclusion.mjs');
const { paymentReceipts } = await import('../../packages/dacs-client/src/dacs/purchase-completion.mjs');
const { checkTransfer } = await import('./whole-restart.mjs');
const { earlyRelease } = await import('./early-chain.mjs');
const { createProvenChain } = await import('./proven-chain.mjs');

function paymentBlocks(w) {
  const genesisHash = w.chain.pinnedIdentity;
  const { finalResultFrom, signing } = earlyRelease();
  const blocks = createProvenChain({ genesisHash, signing, startHeight: 5, signCheckpoint: true,
    baseTimestampSec: NOW / 1000 - 20, timestampDeltas: [10], beforeHeight: finalResultFrom });
  const { height, hash } = blocks.startBlock;
  const start = { genesisHash, height, hash, refreshBlocks: [],
    digest: sha256Hex(JSON.stringify(['dacs-saved-start-v1', genesisHash, height, hash, []])) };
  return {
    start,
    finalResultFrom,
    include(tx) {
      const number = blocks.appendTx(tx);
      const connect = () => {
        w.native.block = blocks.getBlockAnswer(number);
        bindPaymentReader(w.chain, ({ payment, history }) => {
          const executedTx = w.native.transaction, executedBlock = w.native.block;
          const { content } = executedTx;
          const seen = executedTx.status === 'confirmed' && executedTx.hash === payment.txHash
            && content.from === payment.from && content.to === payment.to && content.nonce === payment.nonce
            && String(content.amount) === payment.amountOs && executedBlock.number === executedTx.blockNumber
            && executedBlock.content.ordered_transactions.includes(payment.txHash);
          return paymentReading({ payment, history, executedTx, executedBlock },
            ({ inclusion }) => paymentRelease(payment, executedTx, seen, inclusion));
        });
      };
      connect();
      const reopen = w.restart;
      w.restart = async () => { await reopen(); connect(); return w; };
      return number;
    },
    provePayment({ txHash, blockNumber, proofStart, reached, signal, onReached }) {
      assert.deepEqual(proofStart, start);
      return provePayment({ txHash, blockNumber, signal, onReached,
        start: trustFrom({ genesisHash }, signing, proofStart, reached, blockNumber),
        async read(from, count) {
          const { headers } = blocks.getBlockSegment(from, from + count - 1);
          return { blocks: headers, validatorLists: [blocks.getValidatorSet(from).validators] };
        },
      });
    },
  };
}

// Save terms before approval. The verified observation and hash belong to the
// very same handoff, wallet lane and signed intent. No protocol transfer yet.
async function savedPayment(w, twoSided) {
  const chain = twoSided ? paymentBlocks(w) : null;
  const purchase = await w.seedCommitted('TEST-resume', { status: 'approved', twoSided });
  const { operationId: id, createNonce: nonceFence } = purchase;
  const { terms, state: { protocol } } = w.operation(purchase);
  const from = terms.buyer.wallet, target = terms.seller.payee, { amountOs } = terms.price;
  const expectedNonce = nonceFence + 1;
  const payload = buildNativeTransferPayload({ from, to: target, amountOs, nonce: expectedNonce, timestamp: NOW, encoding: 'os-string' });
  const { payloadHash } = w.coordinates.save({ operationId: id, kind: 'dem-transfer', network: terms.network,
    from, target, amountOs, nonceFence, expectedNonce, payload });
  w.ops.transition(id, 'approved', 'payment_handoff', {
    state: { protocol: { ...protocol, paymentRequest: HANDED_TO_WALLET, nativePaymentLaneIssued: true } },
    data: { nonceFence, expectedNonce, payloadHash, ...(chain && { proofStart: chain.start }) },
  });
  w.ops.appendEvent(id, 'protocol_native_wallet_guard_issued', { createHash: purchase.txHash, nonce: nonceFence });
  const tx = w.signedTransfer(purchase);
  await w.sendRecorded(purchase, { ...tx, ...(chain && { stage: 'observed' }) });
  w.node.set(purchase, tx);
  const txHash = tx.hash, blockNumber = chain ? chain.include(tx) : 7;
  assert.equal(blockNumber, 7);
  w.coordinates.reportHash(id, txHash);
  w.ops.transition(id, 'payment_handoff', 'broadcast_reported', { data: { txHash, source: 'portal' } });
  w.coordinates.recordObservation(id, {
    txHash, chainMode: 'public-chain-read', txNonce: expectedNonce, txStatus: 'confirmed', slotConsumed: true, mismatches: [],
    observation: { status: 'included', txHash, blockNumber, payer: from, payee: target, amountOs, includedAt: NOW },
  }, true);
  w.ops.transition(id, 'broadcast_reported', 'settled_verified', { data: { txHash, blockNumber, chainMode: 'public-chain-read' } });
  assert.equal(w.operation(purchase).state.protocol.stage, 'seller-committed');
  assert.equal(w.operation(purchase).state.protocol.transfer, undefined);
  const { verifiedAt } = w.coordinates.get(id);
  assert.ok(verifiedAt);
  return { purchase, chain, saved: { hash: txHash, blockNumber, verified: verifiedAt } };
}

for (const twoSided of [true, false]) {
  test('36 saved ' + (twoSided ? 'two-sided' : 'ordinary') + ' payment advances once on two successive restarts', async t => {
    const w = await retainedLaneWorld(t, standIns, { fileBacked: true });
    const { purchase, chain, saved } = await savedPayment(w, twoSided);
    const { operationId, token } = purchase;
    const coordinates = w.coordinates.get(operationId);
    for (let attempt = 0; attempt < 2; attempt++) {
      await w.restart();
      assert.equal(w.operation(purchase).terms.protocol.partyCheck === 'two-sided', twoSided);
      // The settled branch of the public driver asks only for verification.
      const service = chain ? w.serviceWith(w.protocol, { purchaseChecks: { finalResultFrom: chain.finalResultFrom, provePayment: chain.provePayment } }) : w.service;
      const { operation, verification } = await service.verifyDeal({ accountId: w.accountId, operationId, token });
      assert.equal(verification.outcome, 'verified');
      assert.equal(verification.txHash, saved.hash);
      const protocol = checkTransfer(w.db, operationId, saved);
      assert.equal(protocol.stage, 'payment-observed');
      assert.equal(protocol.transfer.includedAt, NOW);
      assert.equal(verification.nativeNonceResolved, true);
      assert.deepEqual(w.coordinates.get(operationId), { ...coordinates,
        observation: { ...coordinates.observation, nativeNonceResolved: true } });
      assert.deepEqual(paymentReceipts({ operation, coordinates, history: w.history(purchase) }), w.receiptsFor(purchase, saved.hash, 'portal'));
      assert.equal(w.history(purchase).filter(e => e.type === 'payment_handoff').length, 1);
      assert.equal(w.history(purchase).filter(e => e.type === 'protocol_native_wallet_guard_issued').length, 1);
      assert.equal(w.sends(), 0);
    }
  });
}
