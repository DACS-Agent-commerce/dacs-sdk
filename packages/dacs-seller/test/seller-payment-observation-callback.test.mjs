// The host's optional post-observation callback over a host with an operator-supplied payment-evidence pair: a payment claim
// waits for it after its transfer observation and before its settlement claim, and one that rejects makes the claim answer
// indeterminate with no effect.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import Database from 'better-sqlite3';

const { nativePaymentWorld } = await import('./helpers/native-payment-wire-fixture.mjs');

// The seller's settlement claims as its durable state keeps them.
const settlementRows = (w) => {
  const db = new Database(join(w.dataDirectory, 'seller', 'seller-state.sqlite'), { readonly: true });
  try { return db.prepare('SELECT job FROM seller_settlements').all(); } finally { db.close(); }
};
const deferred = () => {
  let resolve;
  const promise = new Promise((settle) => { resolve = settle; });
  return { promise, resolve };
};

test('with an operator-supplied payment-evidence pair the optional host callback receives the claim\'s own observation and holds that claim before its settlement claim, so another claim for the same payment settles first; omitting it preserves the ordinary claim and its transfer reads', async (t) => {
  const called = deferred(), gate = deferred(), calls = [];
  let heldJob = null;
  // Registered before the world, so a failing test lets the held claim go before the world closes its host.
  t.after(() => gate.resolve());
  const w = await nativePaymentWorld(t, { afterPaymentObservation: async (argument) => {
    calls.push(argument);
    if (argument.jobId === heldJob) { called.resolve(argument); await gate.promise; }
  } });
  const a = await w.purchase(), b = await w.purchase();
  heldJob = b.jobId;
  const txHash = a.pay();
  const bAnswer = b.send(txHash, { lapse: false });
  const held = await called.promise;
  assert.deepEqual({ jobId: held.jobId, txHash: held.txHash, status: held.observation.status }, { jobId: b.jobId, txHash, status: 'included' });
  const aAnswer = await a.send(txHash, { lapse: false });
  assert.deepEqual([aAnswer.status, aAnswer.body.status], [200, 'payment-evidenced'], `the other claim settles while the held one waits: ${aAnswer.text}`);
  assert.equal(w.evidenceCreates(a), 1);
  const signaturesAfterA = w.counts.walletSignatures;
  gate.resolve();
  const answered = await bAnswer;
  assert.notEqual(answered.body.status, 'payment-evidenced', `the held claim does not settle the same payment again: ${answered.text}`);
  assert.equal(w.evidenceCreates(b), 0);
  assert.equal(w.counts.walletSignatures, signaturesAfterA, 'the held claim makes no wallet signature');
  assert.deepEqual(calls.map((argument) => argument.jobId), [b.jobId, a.jobId], 'the callback ran once for each claim');

  const ordinary = await nativePaymentWorld(t);
  const plain = await ordinary.purchase();
  const plainAnswer = await plain.send(plain.pay(), { lapse: false });
  assert.equal(plainAnswer.body.status, 'payment-evidenced', plainAnswer.text);
  const transferReads = ordinary.transferReads().flat().length;
  const observedCalls = [];
  const observed = await nativePaymentWorld(t, { afterPaymentObservation: async (argument) => { observedCalls.push(argument); } });
  const p = await observed.purchase();
  const observedAnswer = await p.send(p.pay(), { lapse: false });
  assert.equal(observedAnswer.body.status, 'payment-evidenced', observedAnswer.text);
  assert.equal(observed.transferReads().flat().length, transferReads, 'the callback adds and removes no transfer read');
  assert.equal(observedCalls.length, 1, 'the callback runs once per claim');
  assert.equal(observed.evidenceCreates(p), 1);
});

test('with an operator-supplied payment-evidence pair a post-observation callback that rejects makes the claim answer indeterminate with the intake\'s observation reason and no settlement or evidence CREATE, and a later claim without the callback succeeds', async (t) => {
  const calls = [];
  const w = await nativePaymentWorld(t, { afterPaymentObservation: async (argument) => {
    calls.push(argument);
    if (calls.length === 1) throw new Error('TEST-callback-rejects');
  } });
  const p = await w.purchase();
  const txHash = p.pay();
  const first = await p.send(txHash, { lapse: false });
  assert.deepEqual([first.status, first.body.status, first.body.reason], [200, 'indeterminate', 'demos-observation-unavailable'], first.text);
  assert.equal(calls.length, 1);
  assert.deepEqual({ jobId: calls[0].jobId, txHash: calls[0].txHash, status: calls[0].observation.status }, { jobId: p.jobId, txHash, status: 'included' });
  assert.deepEqual(settlementRows(w), [], 'no settlement is claimed');
  assert.deepEqual({ walletSignatures: w.counts.walletSignatures, walletBroadcasts: w.counts.walletBroadcasts, evidenceSignatures: w.counts.evidenceSignatures,
    evidenceCreates: w.evidenceCreates(p), deliverableWrites: w.deliverableWrites(p) },
  { walletSignatures: 0, walletBroadcasts: 0, evidenceSignatures: 0, evidenceCreates: 0, deliverableWrites: 0 }, 'nothing is signed, sent or written');

  w.observeWith(null);
  await w.restart();
  const again = await p.send(txHash, { lapse: false });
  assert.deepEqual([again.status, again.body.status], [200, 'payment-evidenced'], again.text);
  assert.deepEqual(settlementRows(w), [{ job: p.jobId }]);
  assert.equal(w.evidenceCreates(p), 1);
  assert.equal(calls.length, 1, 'the removed callback is not called again');
});
