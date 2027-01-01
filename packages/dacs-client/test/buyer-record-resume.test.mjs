// A buyer's check record that stopped before the wallet received it: it goes on with the same bytes, or its unused plan is freed.
// The wallet, its journal, the bridge and the record ports are the real ones; the node is scripted.
import test from 'node:test';
import assert from 'node:assert/strict';
import { canonicalize } from '@kynesyslabs/dacs';
import { buyerWallet } from './helpers/buyer-record-stop.mjs';

const nextJob = '01M5YKPJG0248H248H248H248H';
const rows = w => w.journal.entriesSync().map(([, row]) => row);
const plans = w => rows(w).filter(row => row?.artifactKind === 'CompositeVerificationRecord');
const sent = w => [w.counts.inSign, w.node.broadcasts.length];
const refuseNode = (w, wanted) => {
  const normal = w.node.intercept;
  w.node.intercept = async row => {
    if (row.body?.params[0]?.message === wanted) throw new Error('TEST no answer');
    return normal(row);
  };
  return () => { w.node.intercept = normal; };
};

async function onceWritten(w, record, receipt) {
  assert.equal(receipt.logicalAddress, plans(w)[0].logicalAddress);
  assert.deepEqual(sent(w), [1, 1]);
  assert.equal(canonicalize(w.node.broadcasts[0].content.data[1].data), canonicalize(record));
  assert.deepEqual(plans(w).map(plan => plan.stage), ['verified']);
}

test('after a "no" to the fee the same record goes on from its saved plan with a fresh question', async t => {
  const w = await buyerWallet(t), record = await w.recordFor();
  await assert.rejects(w.port('write', record, { answer: () => false }), { code: 'paid-write-permit-required' });
  const [saved] = plans(w);
  assert.equal(saved.stage, 'prepared');
  await assert.rejects(w.port('resume', record, { answer: () => false }), { code: 'paid-write-permit-required' });
  assert.deepEqual(plans(w), [saved]);
  assert.deepEqual(sent(w), [0, 0]);
  const receipt = await w.port('resume', record);
  await onceWritten(w, record, receipt);
  assert.equal(receipt.nativeAddress, saved.nativeAddress);
  assert.equal(w.counts.approvals, 3);
  // Another call reads the write back at most. It asks and sends nothing.
  await w.port('resume', record);
  assert.deepEqual([w.counts.approvals, ...sent(w)], [3, 1, 1]);
});

for (const [where, message, stage] of [['before the plan is saved', 'getAddressNonce', undefined], ['after the plan is saved', 'getNetworkInfo', 'prepared']]) {
  test('a node that gives no answer ' + where + ' only delays the record', async t => {
    const w = await buyerWallet(t), record = await w.recordFor();
    const answerAgain = refuseNode(w, message);
    await w.port('write', record).catch(() => null);
    assert.deepEqual(plans(w).map(plan => plan.stage), stage ? [stage] : []);
    assert.equal(w.counts.approvals, 0);
    answerAgain();
    await onceWritten(w, record, await w.port('resume', record));
    assert.equal(w.counts.approvals, 1);
  });
}

test('a restart after the saved plan goes on with the same plan, and a changed record never replaces it', async t => {
  let w = await buyerWallet(t);
  const record = await w.recordFor(), changed = await w.recordFor(undefined, record.generatedAt + 1);
  await assert.rejects(w.port('write', record, { answer: () => false }));
  const [saved] = plans(w);
  await w.close();
  w = await buyerWallet(t, w.path);
  await assert.rejects(w.port('resume', changed), { code: 'conflict' });
  assert.deepEqual(plans(w), [saved]);
  assert.equal(w.counts.approvals, 0);
  await onceWritten(w, record, await w.port('resume', record));
});

test('a moved account number sends nothing, asks nothing and names the order to cancel', async t => {
  const w = await buyerWallet(t), record = await w.recordFor();
  await assert.rejects(w.port('write', record, { answer: () => false }));
  const [saved] = plans(w);
  w.node.nonce += 1;
  await assert.rejects(w.port('resume', record), error => {
    assert.equal(error.code, 'vet_not_passed');
    assert.match(error.message, new RegExp('order-' + record.jobId));
    return true;
  });
  assert.deepEqual(plans(w), [saved]);
  assert.deepEqual([w.counts.approvals, ...sent(w)], [1, 0, 0]);
});

test('two tabs that both ask for the fee send the record once', async t => {
  const w = await buyerWallet(t), record = await w.recordFor();
  await assert.rejects(w.port('write', record, { answer: () => false }));
  let waiting = 0, open;
  const both = new Promise(resolve => { open = resolve; });
  const answer = async () => { if (++waiting === 2) open(); await both; return true; };
  const results = await Promise.allSettled([w.port('resume', record, { answer }), w.port('resume', record, { answer })]);
  assert.equal(waiting, 2);
  assert.ok(results.some(result => result.status === 'fulfilled' && result.value?.receiptVersion));
  assert.deepEqual(sent(w), [1, 1]);
  assert.deepEqual(plans(w).map(plan => plan.stage), ['verified']);
});

test('a cancel while the fee question is open hands nothing out', async t => {
  const w = await buyerWallet(t), record = await w.recordFor();
  await assert.rejects(w.port('write', record, { answer: () => false }));
  let cancelled = false;
  await assert.rejects(w.port('resume', record, { answer: () => cancelled = true,
    lastCheck() { if (cancelled) throw Object.assign(new Error('TEST cancelled'), { code: 'purchase_not_open' }); } }), { code: 'purchase_not_open' });
  assert.deepEqual(plans(w).map(plan => plan.stage), ['prepared']);
  assert.deepEqual(sent(w), [0, 0]);
  assert.ok(!rows(w).some(row => ['request-taken', 'key-called'].includes(row?.stage)));
});

test('a saved handoff is never asked again, and the person is told which order holds the wallet', async t => {
  const w = await buyerWallet(t), record = await w.recordFor();
  w.controls.skip = true;
  assert.equal(await w.port('write', record), null);
  const [saved] = plans(w);
  assert.equal(saved.stage, 'handoff-issued');
  w.controls.skip = false;
  for (let i = 0; i < 2; i++) await assert.rejects(w.port('resume', record), error => {
    assert.equal(error.code, 'vet_not_passed');
    assert.match(error.message, new RegExp('order-' + record.jobId + '.*stays held'));
    return true;
  });
  assert.deepEqual(plans(w), [saved]);
  assert.deepEqual([w.counts.approvals, ...sent(w)], [1, 0, 0]);
  await assert.rejects(w.buy(nextJob), { code: 'wallet-fenced' });
});

test('a trace of a request in the journal keeps a prepared or missing plan from going on', async t => {
  const w = await buyerWallet(t), record = await w.recordFor();
  await assert.rejects(w.port('write', record, { answer: () => false }));
  const [[key, saved]] = w.journal.entriesSync().filter(([, row]) => row?.artifactKind === 'CompositeVerificationRecord');
  const { walletLane, keyCallLane, walletLaneKey } = await import('../src/wallet/wallet-lane.mjs');
  const { network, chainIdentity } = w.session.transport.pins;
  const call = walletLaneKey(keyCallLane({ network, chainIdentity, address: saved.owner, nativeAddress: saved.nativeAddress }));
  await w.journal.put(call, { stage: 'request-taken', requestHash: 'c'.repeat(64), nonce: saved.nonce, requestId: 'TEST' });
  await assert.rejects(w.port('resume', record));
  assert.deepEqual(await w.journal.get(key), saved);
  assert.deepEqual(sent(w), [0, 0]);

  const lost = await w.recordFor(nextJob), lane = walletLaneKey(walletLane({ network, chainIdentity, address: saved.owner }));
  await w.journal.put(key, { ...saved, stage: 'verified' });
  const { partyVetCompositeAddress } = await import('@kynesyslabs/dacs');
  await w.journal.put(lane, { stage: 'broadcast-started', approved: { logicalAddress: partyVetCompositeAddress(nextJob, lost.evaluatedParty) } });
  await assert.rejects(w.port('resume', lost));
  assert.equal(plans(w).length, 1);
  assert.deepEqual(sent(w), [0, 0]);
});
