// Step 36 at the buyer boundary. The whole-purchase tests also require a live
// fixture seller. Here the wallet actually dispatches and the buyer commits
// the observation, even when the seller cannot get as far as payment.
import { BOUND_PIN_VERSION, NOW, openPaymentRelay, sendPayment, signPayment } from '../../packages/dacs-client/test/helpers/native-payment-relay.mjs';
import assert from 'node:assert/strict';
import '../../packages/dacs-client/test/helpers/wire-client-fixture.mjs';
import { installRetainedReadbackStandIns } from '../../packages/dacs-client/test/helpers/retained-native-readback-stand-ins.mjs';

const standIns = installRetainedReadbackStandIns();
const { retainedLaneWorld } = await import('../../packages/dacs-client/test/helpers/retained-native-lane-world-two-sided.mjs');
const { buildNativeTransferPayload } = await import('../../packages/dacs-client/src/dacs/wallet-transactions.mjs');
const { HANDED_TO_WALLET } = await import('../../packages/dacs-client/src/dacs/unpaid-closing.mjs');
const { purchaseCommitment, sellerCommitmentWitness } = await import('../../packages/dacs-client/src/dacs/retained-native-lane-proof.mjs');
const { bindPaymentReader, paymentReading, paymentRelease } = await import('../../packages/dacs-client/src/dacs/payment-inclusion.mjs');
const { sha256Hex } = await import('@kynesyslabs/dacs/canonical');
const { provePayment, trustFrom } = await import('@kynesyslabs/dacs/evidence');
const { createProvenChain } = await import('./proven-chain.mjs');
export const { interruptTransfer, checkTransfer } = await import('./whole-restart.mjs');
const { earlyRelease } = await import('./early-chain.mjs');

// This buyer has no Vet service. Seed only the approved two-sided handoff,
// as in saved-payment-restart, leaving the hash and settlement to the buyer.
async function twoSidedHandoff(w, proofStart) {
  const purchase = await w.seedCommitted('TEST-resume', { status: 'approved', twoSided: true });
  const { operationId, createNonce: nonceFence } = purchase;
  const order = w.operation(purchase);
  const { terms, state: { protocol } } = order;
  const from = terms.buyer.wallet, target = terms.seller.payee, { amountOs } = terms.price;
  const expectedNonce = nonceFence + 1;
  const payload = buildNativeTransferPayload({ from, to: target, amountOs, nonce: expectedNonce, timestamp: NOW, encoding: 'os-string' });
  const { payloadHash } = w.coordinates.save({ operationId, kind: 'dem-transfer', network: terms.network,
    from, target, amountOs, nonceFence, expectedNonce, payload });
  w.ops.transition(operationId, 'approved', 'payment_handoff', {
    state: { protocol: { ...protocol, paymentRequest: HANDED_TO_WALLET, nativePaymentLaneIssued: true } },
    data: { nonceFence, expectedNonce, payloadHash, proofStart,
      commitment: purchaseCommitment(order), sellerCommitmentWitness: sellerCommitmentWitness(protocol.commitment) },
  });
  w.ops.appendEvent(operationId, 'protocol_native_wallet_guard_issued', { createHash: purchase.txHash, nonce: nonceFence });
  return { ...purchase, expectedNonce };
}

export async function relayedPayment(t, twoSided) {
  const w = await retainedLaneWorld(t, standIns, { fileBacked: true, pinVersion: BOUND_PIN_VERSION });
  const { finalResultFrom, signing } = earlyRelease();
  const chain = twoSided && paymentBlocks(w, signing, finalResultFrom);
  const p = twoSided ? await twoSidedHandoff(w, chain.start) : await w.issue('TEST-resume');
  const { operationId, token } = p;
  const auth = { accountId: w.accountId, operationId, token };
  const request = await signPayment(w, p);
  const relay = openPaymentRelay(w.durable, { nonce: () => w.chainNonce });
  try { await sendPayment(relay, request); } finally { await relay.transport.close(); }
  assert.deepEqual([relay.confirms, relay.broadcasts], [[request.hash], [request.hash]]);
  w.node.set(p, request.tx);
  w.chainNonce = p.expectedNonce;
  if (twoSided) chain.include(request.tx);
  const released = () => w.serviceWith(w.protocol, {
    purchaseChecks: { finalResultFrom, ...(twoSided && { provePayment: chain.prove }) },
  });
  return { w, p, auth, request, finalResultFrom, released };
}

// The retained node executes at 7. As in payment-results.mjs, build the
// checkpoint before dispatch, then prove the exact transaction in signed
// blocks. Keep the retained node's identity and the early release's rules.
function paymentBlocks(w, signing, finalResultFrom) {
  const genesisHash = w.chain.pinnedIdentity;
  const blocks = createProvenChain({ genesisHash, signing, startHeight: 5, signCheckpoint: true,
    baseTimestampSec: NOW / 1000 - 20, timestampDeltas: [10], beforeHeight: finalResultFrom });
  const { height, hash } = blocks.startBlock;
  const digest = sha256Hex(JSON.stringify(['dacs-saved-start-v1', genesisHash, height, hash, []]));
  const start = { genesisHash, height, hash, refreshBlocks: [], digest };
  return {
    start,
    include(tx) {
      const number = blocks.appendTx(tx);
      assert.equal(number, w.native.transaction.blockNumber);
      function connect() {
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
      }
      connect();
      const reopen = w.restart;
      w.restart = async () => { await reopen(); connect(); return w; };
    },
    prove({ txHash, blockNumber, proofStart, reached, signal, onReached }) {
      assert.deepEqual(proofStart, start);
      assert.ok(blockNumber < finalResultFrom);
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
