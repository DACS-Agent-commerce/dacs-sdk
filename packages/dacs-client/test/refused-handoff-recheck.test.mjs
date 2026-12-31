import '../../../test/wire/privateProfile.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { signedTransaction } from '../../../test/helpers/node-transaction-answer.mjs';
import { endsOnce, held, refused } from './helpers/refused-handoff.mjs';

test('a confirmed transfer with only a nonce edit does not prove execution', async t => {
  const s = await refused(t);
  const { content } = s.other;
  const tx = signedTransaction({ ...content, gcr_edits: content.gcr_edits.filter(edit => edit.type === 'nonce') }, s.w.wallet.signHex);
  await s.retain(tx);
  s.node.lands(tx.hash, tx.content);
  await held(s);
  assert.deepEqual(s.one.events(s.p, 'cancel_deferred').map(e => e.data.consumedBy), [tx.hash]);
});

// The journal already calls this transaction observed. Only fresh chain evidence can decide.
for (const state of ['pending', 'failed']) {
  test('a ' + state + ' write cannot account for this number even beside an observed intent', async t => {
    const s = await refused(t);
    await s.retain();
    s.land(state);
    await held(s);
    assert.deepEqual(s.one.events(s.p, 'cancel_deferred').map(e => e.data.consumedBy), [s.other.hash]);
    s.land();
    await endsOnce(s, await s.open());
  });
}

for (const member of ['from', 'from_ed25519_address', 'nonce']) {
  test('a confirmed body with another ' + member + ' leaves the handoff open', async t => {
    const s = await refused(t);
    await s.retain();
    s.land();
    const read = s.node.transaction;
    s.node.transaction = hash => {
      const body = read(hash);
      if (hash === s.other.hash) body.content = { ...body.content, [member]: member === 'nonce' ? s.prepared.nonce + 1 : s.w.seller.address };
      return body;
    };
    await held(s);
    s.node.transaction = read;
    await endsOnce(s, await s.open());
  });
}

// The first confirmation is followed by two workflow locks, one for kept hashes
// and one for the final consumer read. Fail the journal inside the selected lock.
for (const [step, label] of [[1, 'kept hashes'], [2, 'the second consumer lookup']]) {
  test('an unreadable journal defers cancellation while reading ' + label, async t => {
    const s = await refused(t);
    await s.retain();
    s.land();
    const { journal } = s.one, { withWalletLock, entries } = journal;
    let confirmed = false, locks = 0, failed = false;
    s.node.before = async message => { if (message === 'getTransactionStatus') confirmed = true; };
    journal.withWalletLock = (key, work) => withWalletLock(key, async (...args) => {
      if (!confirmed || !key.startsWith('plugin/native-payment/') || ++locks !== step) return work(...args);
      journal.entries = async () => { failed = true; throw new Error('TEST no journal'); };
      try { return await work(...args); } finally { journal.entries = entries; }
    });
    await held(s);
    assert.equal(failed, true);
    assert.deepEqual(s.one.events(s.p, 'cancel_deferred').map(e => e.data.consumedBy), [s.other.hash]);
    await endsOnce(s, await s.open());
  });
}

test('a prepared signing row from another order is unreadable for this handoff', async t => {
  const s = await refused(t);
  await s.retain();
  s.land();
  await s.w.durable.put(s.key, { ...s.prepared, operationId: s.twin.operationId });
  await held(s);
  await s.w.durable.put(s.key, s.prepared);
  await endsOnce(s, await s.open());
});

for (const change of ['chain', 'journal', 'history']) {
  test('the locked final read catches a change in the ' + change, async t => {
    const s = await refused(t);
    await s.retain();
    s.land();
    let reads = 0;
    s.node.before = async message => {
      if (message !== 'getTransactionStatus' || ++reads !== 2) return;
      if (change === 'chain') s.land('failed');
      if (change === 'journal') await s.w.durable.put(s.key, {});
      if (change === 'history') s.w.ops.record(s.p.operationId, 'reviewed', {});
    };
    await held(s);
    assert.equal(reads, 2);
    if (change === 'chain') s.land();
    if (change === 'journal') await s.w.durable.put(s.key, s.prepared);
    await endsOnce(s, await s.open());
  });
}
