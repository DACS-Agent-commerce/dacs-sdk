import test from 'node:test';
import assert from 'node:assert/strict';
import { createProvenChain } from '../../../test/kit-client/proven-chain.mjs';
import { resign } from './helpers/sr2-live-fixture.mjs';
import { JOB, buyer as subject } from './helpers/protocol-fixture.mjs';
import { peer } from './helpers/seller-peer-history.mjs';

test('the seller finds and authenticates a peer CREATE before the independent storage check', async t => {
  const w = await peer(t);
  const record = await w.create(JOB);
  const failed = { ...w.history[0], status: 'failed' };
  w.history.unshift(...Array(50).fill(failed));
  w.open();
  assert.equal(await w.receipt(record), null, 'storage still has to prove finality');
  assert.deepEqual(w.pages, [0, 50, 51, 0]);
  assert.deepEqual(w.checked[0].record, record);
  assert.equal(w.checked[0].receipt.transactionRef.value, w.fixture.signed.hash);
  assert.deepEqual(w.reads[0].artifact, record);
});

test('unreadable, ambiguous or failed history never proves a peer write and can be retried after restart', async t => {
  const w = await peer(t);
  const a = await w.create(JOB);
  const [tx] = w.history;
  w.open();
  const hold = async record => {
    assert.equal(await w.receipt(record), null);
    assert.equal(w.checked.length, 0);
  };
  w.offline = true;
  await hold(a);
  await hold(a);
  await w.close();
  w.open();
  w.offline = false;
  for (const history of [[], [tx, tx], [null], [{ ...tx, status: 'failed' }], [{ ...tx, hash: '0'.repeat(64) }]]) {
    w.history = history;
    await hold(a);
  }
  w.history = [tx];
  await hold({ ...a, signature: { ...a.signature, signer: subject.claim } });
  await hold({ ...a, jobId: JOB.slice(0, -1) + 'B' });
  await hold({ ...a, overallDecision: 'fail' });
  const { state, signed } = w.fixture;
  const good = structuredClone(signed.content);
  state.tx.status = 'failed';
  await hold(a);
  resign(w.fixture, c => { c.chainIdentity = 'e'.repeat(64); });
  w.history = [state.tx];
  await hold(a);
  signed.content = good;
  resign(w.fixture);
  w.history = [state.tx];
  state.tx.signature.data = '0x' + '0'.repeat(128);
  await hold(a);
  resign(w.fixture);
  w.history = [state.tx];
  await w.receipt(a);
  await w.receipt(a);
  assert.deepEqual(w.checked.map(r => r.record.jobId), [JOB, JOB]);
  await w.close();
  const b = await w.create(JOB.slice(0, -1) + 'B');
  w.open();
  await w.receipt(a);
  await w.receipt(b);
  assert.deepEqual(w.checked.map(r => r.record.jobId), [JOB, JOB, b.jobId]);
});

test('the active reader reuses the originally signed CREATE through receipt verification, restart and the next job', async t => {
  const chain = createProvenChain({ startHeight: 120330 });
  const w = await peer(t, chain);
  const a = await w.create(JOB);
  const prove = async record => {
    w.verified = null;
    const result = await w.receipt(record);
    assert.notEqual(w.verified, null, 'the independent storage proof must pass');
    const { hash, content, signature } = w.fixture.signed;
    assert.equal(w.verified?.hash, hash);
    assert.deepEqual(w.verified, { hash, content, signature });
    assert.equal(JSON.stringify(w.verified.content), JSON.stringify(content));
    assert.equal(result?.from, 'chain');
    assert.equal(result.receipt.transactionRef.value, w.fixture.signed.hash);
  };
  w.open();
  await prove(a);
  await prove(a);
  w.offline = true;
  assert.equal(await w.receipt(a), null);
  await w.close();
  w.open();
  w.offline = false;
  await prove(a);
  await w.close();
  const b = await w.create(JOB.slice(0, -1) + 'B');
  w.open();
  assert.equal(await w.receipt(a), null);
  await prove(b);
});
