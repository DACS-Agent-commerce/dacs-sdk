import assert from 'node:assert/strict';
import test from 'node:test';
import { nativePaymentContent, signedTransaction as signDemosTransaction } from '../../../../test/helpers/node-transaction-answer.mjs';

const signed = [['p1', 'signed']];
const confirming = [...signed, ['p1', 'confirm-started']];

// The other signature has its own bytes and hash, without the first transfer's execution window.
function secondPayment(w, p, original) {
  const change = original.content.reference_block === undefined ? { timestamp: original.content.timestamp + 1 } : {};
  const copy = w.signedTransfer(p, change);
  assert.notEqual(copy.hash, original.hash);
  return copy;
}

// Write the second pass after the source has judged the payment, just before it locks the lane to cancel.
// On restart the buyer opens both stores with the pass already durable and must judge the payment again.
export function checkEndedPayment(label, prepare, usedProof) {
  for (const [name, { passes, restart, used, unreadable, malformed, failure, closing, free = false }] of [
    ['a second confirmation keeps the wallet held', { passes: confirming }],
    ['a second signature keeps the wallet held', { passes: signed }],
    ['a second confirmation keeps the wallet held across restart', { passes: confirming, restart: true }],
    ['a second signature keeps the wallet held across restart', { passes: signed, restart: true }],
    ['the proven transaction alone releases the wallet', { free: true }],
    ['a second copy with its own proven end releases the wallet', { passes: confirming, failure: { blockNumber: 7, nonceFence: 1 }, closing: { build: '1.0.0-rc.35@6efbaae1d337adc89009955b59585dc25bee568a', forks: { l2psSettlement: 0, referenceBlockRoom10: true }, block: { number: 7, hash: 'b'.repeat(64) } }, free: true }],
    ['a second copy waits for its closing block', { passes: confirming, failure: { blockNumber: 7, nonceFence: 1 } }],
    ['a withheld second copy keeps the wallet held', { passes: confirming, failure: { withheld: true } }],
    ['an unreadable history keeps the wallet held', { unreadable: true }],
    ['unreadable signed bytes keep the wallet held', { malformed: true }],
    [usedProof, { passes: confirming, used: true }],
    ['a used number still needs readable history', { used: true, unreadable: true }],
  ]) {
    test(`${label} cancellation: ${name}`, async t => {
      let beforeLock, asked = 0;
      const { w, p } = await prepare(t, { ownRpc: false, sourceMembers: source => ({
        async cancelNativeTransfer(input) {
          asked++;
          await beforeLock?.();
          if (!unreadable) return source.cancelNativeTransfer(input);
          return source.cancelNativeTransfer({ ...input, async unissued() {
            const { entries } = source.journal;
            let reads = 0;
            source.journal.entries = async () => {
              if (++reads === 2) throw new Error('TEST history unavailable');
              return entries();
            };
            try { return await input.unissued(); } finally { source.journal.entries = entries; }
          } });
        },
      }) }, used);
      const { from, payload, reportedTxHash, expectedNonce } = w.coordinates.get(p.operationId);
      const { signedTransaction, networkBinding } = await w.durable.get(`devnet/native-transfer/${reportedTxHash}`);
      const record = async () => {
        if (malformed) return w.recordPasses('TEST-unreadable', signed);
        if (!passes) return;
        const copy = secondPayment(w, p, signedTransaction), { content, hash } = copy;
        await w.recordPasses(copy, passes);
        if (failure) await w.durable.put(`devnet/native-transfer/${hash}`, {
          stage: 'failed', hash, nonce: content.nonce, signedTransaction: copy, networkBinding, failure, ...(closing && { closing }),
        });
        await w.claimRow(p, { expiresInMs: 0 });
      };
      if (restart) {
        await record();
        await w.restart();
      } else beforeLock = record;

      const result = await w.service.cancel({ accountId: w.accountId, operationId: p.operationId });
      if (!restart) assert.equal(asked, 1);
      assert.equal(result.cancelled, free);
      assert.equal(await w.native.source.nativeTransferCancelled(from, payload), free);
      assert.equal(w.operation(p).status, free ? 'cancelled' : 'payment_uncertain');
      assert.equal(w.sends(), 0);
      const next = w.handOff('TEST-next', { createNonce: free ? expectedNonce : w.chainNonce });
      if (free) assert.equal(w.operation(await next).status, 'payment_handoff');
      else await assert.rejects(next, { code: 'unresolved_payment' });
    });
  }
}

// Each cell starts with the second copy already durable, restarts between proof and cancel, and runs two cancels.
export function checkEndedPaymentCopyTable(label, prepare, usedLabel, { usedWithoutEndFrees, prepareNonPaying = prepare }) {
  const cells = [
    ['copy signed and confirming with no end, number unused', { used: false, ended: false, free: false }],
    [`copy signed and confirming with no end, ${usedLabel}`, { used: true, ended: false, free: usedWithoutEndFrees }],
    ['copy with its own proven end, number unused', { used: false, ended: true, free: true }],
    [`copy with its own proven end, ${usedLabel}`, { used: true, ended: true, free: true }],
    ['copy ended as superseded by a paying X, node behind', { used: false, ended: true, superseded: 'paying', free: false }],
    [`copy ended as superseded by a paying X, ${usedLabel}`, { used: true, ended: true, superseded: 'paying', free: false }],
    ['copy ended as superseded by a non-paying X matching this payment', { used: true, ended: true, superseded: 'non-paying', free: false }],
    ['clock advance with an unended copy keeps the wallet held', { used: false, ended: false, advanceClock: true, free: false }],
    ['missing intent row for a failed copy keeps the wallet held', { used: false, ended: true, missingRow: true, free: false }],
    ['failed journal read with a proven copy keeps the wallet held', { used: false, ended: true, failRead: true, free: false }],
  ];
  for (const [name, { used, ended, superseded, advanceClock, missingRow, failRead, free }] of cells) {
    test(`${label} copy table: ${name}`, async t => {
      const setup = superseded === 'non-paying' ? prepareNonPaying : prepare;
      const { w, p, consumerHash } = await setup(t, { ownRpc: false }, used);
      const { from, target, amountOs, payload, reportedTxHash, expectedNonce } = w.coordinates.get(p.operationId);
      const { signedTransaction, networkBinding } = await w.durable.get(`devnet/native-transfer/${reportedTxHash}`);
      const copy = secondPayment(w, p, signedTransaction), { content, hash } = copy;
      await w.recordPasses(copy, confirming);
      if (ended && !missingRow) {
        let failure = { blockNumber: 7, nonceFence: expectedNonce - 1 };
        if (superseded === 'paying') {
          const paying = signDemosTransaction(nativePaymentContent({ from, to: target, amount: amountOs, nonce: expectedNonce, timestamp: signedTransaction.content.timestamp + 2 }), w.wallet.signHex);
          failure = { blockNumber: 7, supersededByHash: paying.hash };
        } else if (superseded === 'non-paying') {
          failure = { blockNumber: 7, supersededByHash: consumerHash };
        }
        await w.durable.put(`devnet/native-transfer/${hash}`, {
          stage: 'failed', hash, nonce: content.nonce, signedTransaction: copy, networkBinding, failure,
          closing: { build: '1.0.0-rc.35@6efbaae1d337adc89009955b59585dc25bee568a', forks: { l2psSettlement: 0, referenceBlockRoom10: true }, block: { number: failure.blockNumber, hash: 'b'.repeat(64) } },
        });
      }
      await w.claimRow(p, { expiresInMs: 0 });
      await w.restart();
      if (advanceClock) w.clock += 24 * 60 * 60 * 1000;
      if (failRead) w.failEntries();

      const first = await w.service.cancel({ accountId: w.accountId, operationId: p.operationId }).catch(() => ({ cancelled: false }));
      assert.equal(first.cancelled, free);
      if (free) {
        await assert.rejects(w.service.cancel({ accountId: w.accountId, operationId: p.operationId }), { code: 'invalid_state' });
      } else {
        if (failRead) w.failEntries();
        const second = await w.service.cancel({ accountId: w.accountId, operationId: p.operationId }).catch(() => ({ cancelled: false }));
        assert.equal(second.cancelled, false);
      }
      assert.equal(await w.native.source.nativeTransferCancelled(from, payload), free);
      assert.equal(w.operation(p).status, free ? 'cancelled' : 'payment_uncertain');
      assert.equal(w.sends(), 0);
      const next = w.handOff('TEST-next', { createNonce: free ? expectedNonce : w.chainNonce, ...(advanceClock ? { expiresAt: new Date(w.clock + 1_800_000).toISOString() } : {}) });
      if (free) assert.equal(w.operation(await next).status, 'payment_handoff');
      else await assert.rejects(next, { code: 'unresolved_payment' });
    });
  }
}
