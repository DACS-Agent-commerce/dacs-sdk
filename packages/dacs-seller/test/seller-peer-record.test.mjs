import test from 'node:test';
import assert from 'node:assert/strict';
await import('../../../test/wire/privateProfile.mjs');
const { compositeVerificationAddress } = await import('@kynesyslabs/dacs');
const { nodeHistoryPage } = await import('../../../test/helpers/node-transaction-answer.mjs');
const { createProvenChain } = await import('../../../test/kit-client/proven-chain.mjs');
const { DemosSr2Error } = await import('../src/dacs/demos-sr2-adapter.mjs');
const { liveAdapter, registeredSource, resign, sellerWalletWorld } = await import('./helpers/sr2-live-fixture.mjs');
const { JOB, buyer: subject, seller: evaluator } = await import('./helpers/protocol-fixture.mjs');
const { peer } = await import('./helpers/seller-peer-history.mjs');

// The host requires a CREATE pointer. The same node also serves the reader's independent history lookup.
async function historyPeer(t) {
  const w = await peer(t), wallet = await sellerWalletWorld(t), jobs = [];
  const { pages } = w;
  w.node = { async fetchImpl(url, init) {
    const request = init.body && JSON.parse(init.body).params[0];
    if (request?.message !== 'getTransactionHistory') return w.fixture.fetchImpl(url, init);
    const { data } = request;
    assert.equal(data.address, evaluator.address);
    pages.push(data.start);
    if (w.offline) throw new Error('offline');
    return Response.json({ result: 200, response: nodeHistoryPage(w.history, data) });
  } };
  let reader;
  const open = () => {
    w.open();
    reader = liveAdapter(wallet, registeredSource(wallet, { fixture: w.node }), { ownWriter: subject.claim });
  };
  async function refused(record) {
    assert.equal(Object.hasOwn(w.fixture.state.native, 'createdByTx'), false);
    const before = pages.length;
    assert.equal(await w.receipt(record), null, 'a program without a CREATE pointer cannot open the order');
    assert.equal(pages.length, before, 'the host never searches history');
    assert.deepEqual(w.checked, [], 'no job reached the storage check');
  }
  async function read(record) {
    const logicalAddress = compositeVerificationAddress(record.jobId, subject.claim), artifactKind = 'CompositeVerificationRecord';
    const expectedWriter = record.signature.signer;
    const { receipt, signedProjection, artifact } = await reader.read(logicalAddress, { expectedWriter, expectedArtifactKind: artifactKind });
    const verdict = await reader.verifyReceipt({ logicalAddress, expectedWriter, artifactKind, artifact: record, receipt, signedProjection });
    if (verdict === 'valid') jobs.push(artifact.jobId);
    return { artifact, receipt, signedProjection, verdict };
  }
  return { w, open, refused, read, pages, jobs };
}

test('the host refuses a missing CREATE pointer without reading pages and the reader authenticates the peer CREATE', async t => {
  const { w, open, refused, read, pages, jobs } = await historyPeer(t);
  const record = await w.create(JOB);
  const failed = { ...w.history[0], status: 'failed' };
  w.history.unshift(...Array(50).fill(failed));
  open();
  await refused(record);
  assert.deepEqual(pages, []);
  const found = await read(record);
  assert.equal(found.verdict, 'valid');
  assert.deepEqual(pages, [0, 50, 51, 0]);
  assert.deepEqual(found.artifact, record);
  assert.equal(found.receipt.transactionRef.value, w.fixture.signed.hash);
  const { hash, content, signature } = w.fixture.signed;
  assert.deepEqual(found.signedProjection, { hash, content, signature });
  assert.deepEqual(jobs, [JOB]);
});

test('unreadable, ambiguous or failed history never proves a peer write and can be retried after restart', async t => {
  const { w, open, refused, read, pages, jobs } = await historyPeer(t);
  const a = await w.create(JOB);
  const [tx] = w.history;
  open();
  const hold = async record => {
    await refused(record);
    const before = pages.length;
    await assert.rejects(read(record), DemosSr2Error);
    if (record === a) assert.equal(pages[before], 0, 'each retry reads history afresh');
    assert.deepEqual(jobs, []);
  };
  w.offline = true;
  await hold(a);
  await hold(a);
  await w.close();
  open();
  w.offline = false;
  for (const history of [[], [tx, tx], [null], [{ ...tx, status: 'failed' }], [{ ...tx, hash: '0'.repeat(64) }]]) {
    w.history = history;
    await hold(a);
  }
  w.history = [tx];
  await hold({ ...a, signature: { ...a.signature, signer: subject.claim } });
  await hold({ ...a, jobId: JOB.slice(0, -1) + 'B' });
  const changed = { ...a, overallDecision: 'fail' };
  await refused(changed);
  assert.equal((await read(changed)).verdict, 'invalid');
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
  await refused(a);
  assert.equal((await read(a)).verdict, 'valid');
  assert.equal((await read(a)).verdict, 'valid');
  assert.deepEqual(jobs, [JOB, JOB]);
  await w.close();
  const b = await w.create(JOB.slice(0, -1) + 'B');
  open();
  await refused(a);
  await refused(b);
  await assert.rejects(read(a), DemosSr2Error);
  assert.equal((await read(b)).verdict, 'valid');
  assert.deepEqual(jobs, [JOB, JOB, b.jobId]);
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
