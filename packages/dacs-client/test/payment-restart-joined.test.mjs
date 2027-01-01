import assert from 'node:assert/strict';
import test from 'node:test';
import { dirname } from 'node:path';
await import('../../../test/wire/privateProfile.mjs');
const { settlement } = await import('./helpers/settlement-readback.mjs');
const { world } = await import('./helpers/payment-proof-world.mjs');

const { createPurchaseService } = await import('../src/purchases.mjs');
const { withTransaction } = await import('../src/dacs/transfer-record.mjs');
const { OperationError } = await import('../src/client-errors.mjs');
const { RECOVERY_REFUSALS } = await import('../src/dacs/purchase-completion.mjs');

// The ordinary restart suite uses unmarked terms. Exercise the same ten
// choices through an account search with the party check saved on disk.
const choices = [
  ['reported', 'issued', 'verified'],
  ['saved', 'issued', 'verified'],
  ['saved', 'different', 'mismatch'],
  ['saved', 'none', 'mismatch'],
  ['saved', 'unreadable', 'journal'],
  ['empty', 'none', 'no_transaction_reported'],
  ['empty', 'issued', 'verified'],
  ['rejected', 'issued', 'rejected'],
  ['empty', 'unreadable', 'journal'],
  ['verified', 'none', 'verified'],
];
function reopen(t, original, tx, answer, includedAt) {
  const path = dirname(original.db.prepare('PRAGMA database_list').get().file);
  const w = world(t, path);
  w.checks.finalResultFrom = 'not-active';
  const failure = new OperationError('payment_recovery_uncertain', 'journal unavailable');
  let reads = 0;
  w.protocol.readIssuedPaymentForHandoff = (_, { expectedHash }) => {
    if (expectedHash === undefined) {
      reads++;
      if (answer === 'none') return { status: 'none' };
      if (answer === 'different') return { status: 'issued', hash: 'b'.repeat(64) };
      if (answer === 'unreadable') throw failure;
    }
    return { status: 'issued', hash: tx.hash, signedTransaction: tx };
  };
  const service = w.service(options => {
    options.chain.evidenceMode = 'public-chain-read';
    options.chain.observeTransfer = hash => {
      const { nonce, from: payer, to: payee, amount: amountOs } = tx.content;
      return withTransaction({ status: 'included', execution: 'executed', nonce, payer, payee, amountOs, txHash: hash,
        blockNumber: tx.blockNumber, ...(includedAt === undefined ? {} : { includedAt }) }, tx);
    };
    options.chain.getTransaction = () => tx;
    return createPurchaseService(options);
  });
  return { w, service, failure, reads: () => reads };
}

for (const [index, [pointer, journal, expected]] of choices.entries()) {
  test('saved two-sided recovery ' + (index + 1) + ' — ' + pointer + ' / ' + journal, async t => {
    const { w: original, id, service: first, own } = settlement(t);
    const owner = { accountId: 'account', operationId: id };
    if (['reported', 'saved'].includes(pointer)) original.coordinates.reportHash(id, own.hash);
    if (pointer === 'reported') original.ops.transition(id, 'payment_handoff', 'broadcast_reported', { data: { txHash: own.hash, source: 'portal' } });
    if (pointer === 'rejected') original.ops.appendEvent(id, 'pointer_rejected', { txHash: own.hash });
    if (pointer === 'verified') {
      original.checks.finalResultFrom = 'not-active';
      assert.equal((await first.protocolRecheck(owner)).verification.outcome, 'verified');
    }
    const { w, service, failure, reads } = reopen(t, original, own, journal);
    const before = w.ops.history(id);
    for (let n = 0; n < 2; n++) {
      const result = service.protocolRecheck(owner);
      if (expected === 'journal') await assert.rejects(result, error => error === failure);
      else if (['mismatch', 'rejected'].includes(expected)) await assert.rejects(result, {
        code: 'payment_recovery_uncertain',
        message: "the wallet's payment cannot be recovered: " + RECOVERY_REFUSALS[expected]
          + '; this step wrote and sent nothing, and the payment may have been sent: do not pay again',
      });
      else assert.equal((await result).verification.outcome, expected);
      if (expected !== 'verified') assert.deepEqual(w.ops.history(id), before);
    }
    assert.equal(reads(), ['reported', 'verified'].includes(pointer) ? 0 : expected === 'verified' ? 1 : 2);
    assert.equal(w.event(id, 'settled_verified').length, expected === 'verified' ? 1 : 0);
    assert.equal(w.stats.continuation, 0);
  });
}

for (const mode of ['early', 'untimed', 'signed-clock']) {
  test('owner handout time after restart — ' + mode, async t => {
    const { w: original, id, own, later } = settlement(t);
    const second = Math.floor(Date.parse(original.coordinates.get(id).savedAt) / 1000) * 1000;
    const tx = mode === 'signed-clock' ? own : later();
    const { w, service } = reopen(t, original, tx, 'issued', mode === 'untimed' ? undefined : second - 1000);
    const { verification, operation } = await service.protocolRecheck({ accountId: 'account', operationId: id });
    assert.equal(verification.outcome, { early: 'pointer_rejected', untimed: 'transaction_unconfirmed', 'signed-clock': 'verified' }[mode]);
    if (mode === 'early') {
      assert.equal(verification.rejectedReason, 'the transfer is from before the payment details were handed out');
      assert.equal(operation.status, 'payment_uncertain');
      assert.equal(w.coordinates.get(id).reportedTxHash, null);
    }
    if (mode === 'signed-clock') assert.equal(operation.state.protocol.transfer.includedAt, second - 1000);
    assert.equal(w.stats.continuation, 0);
  });
}
