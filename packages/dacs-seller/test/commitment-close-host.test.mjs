import { windowDeployment } from './helpers/asked-line-deployment.mjs';
import { withCommitmentOnSignature } from './helpers/signature-commitment-host.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { DACS_SELLER_HTTP_PATHS as paths, inspectWireOperation, openWireRequestJournal } from '@kynesyslabs/dacs/wire';
import { PAST_LEASE_MS, assertWithheld, resumeHostWorld, resumeJob } from './helpers/seller-resume-host-world.mjs';
import { jsonResponse, ok } from './helpers/seller-node-wallet-world.mjs';

// Loaded after the worlds, whose purchase switch the product must see.
const { readHeldWrite } = await import('../src/cli/held-write-report.mjs');
const { commitmentKey } = await import('../src/devnet-demo/commitment-window.mjs');
const { sweepCommitments } = await import('../src/devnet-demo/commitment-close.mjs');
const { deliverableAddress } = await import('../src/dacs/purchase-protocol.mjs');

// The seller asks the node about signed bytes again once this time has passed since the last confirmation.
const CONFIRMATION_WAIT_MS = 600_000;
// A signature runs until this many blocks after its reference block. By the commitment's deadline the chain has passed them.
const EXECUTION_WINDOW_BLOCKS = 11;

/** The replies for a CREATE the node did not find, searched through block `checkedThroughBlock`. */
function notFoundReply(call, hash, checkedThroughBlock) {
  if (call?.data?.hash !== hash) return undefined;
  if (call.message === 'getTransactionStatus') return jsonResponse({ result: 404, response: { state: 'unknown', checkedThroughBlock }, extra: { reason: 'not_found' }, require_reply: false });
  if (call.message === 'getTxByHash') return jsonResponse({ result: 404, response: null, extra: { reason: 'not_found', checkedThroughBlock }, require_reply: false });
  return undefined;
}

for (const restart of [false, true]) {
  test(`one seller completes another order after the commitment window proof${restart ? ' across a restart' : ''}`, { timeout: 300_000 }, async (t) => {
    if (restart) withCommitmentOnSignature(t);
    let artifacts, asks = 0;
    const r = await resumeHostWorld(t, {
      deployment: windowDeployment(t),
      operator: async () => { asks += 1; return true; },
      afterFinalize: ({ session }, members) => { artifacts = session.artifactJournal; return members; },
    });
    const first = resumeJob(601), second = resumeJob(602);
    const kept = await assertWithheld(r, first, await r.commit(first, { withhold: true, onSignature: restart }));
    const { deadline } = r.world.driver.state(first).agreement.terms;
    const initial = asks;
    r.clock.advance(deadline - 60_000 - r.clock.now() + 1);
    const refused = await r.commit(first, { resume: true });
    assert.equal(refused.buyerClass, 'suspended');
    assert.equal(asks, initial);
    assert.deepEqual(r.broadcasts(first), []);
    r.node.head = kept.content.reference_block + EXECUTION_WINDOW_BLOCKS;
    const closing = r.node.head;
    await sweepCommitments(artifacts);
    assert.match((await readHeldWrite(r.files.dataDirectory)).write.reason, new RegExp(`Needs block ${closing + 17}`));
    if (restart) await r.restart();
    const remove = r.world.addReply(({ body }) => {
      const call = body?.params?.[0];
      if (call?.message === 'searchStoragePrograms' && call.data.query === kept.content.data[1].programName) return jsonResponse(ok([]));
      return notFoundReply(call, kept.hash, r.node.head);
    });
    try {
      r.node.head = closing + 15;
      await sweepCommitments(artifacts);
      assert.equal((await readHeldWrite(r.files.dataDirectory)).state, 'held');
      r.node.head += 1;
      await sweepCommitments(artifacts);
      assert.equal((await readHeldWrite(r.files.dataDirectory)).state, 'held');
      r.node.head += 1;
      await sweepCommitments(artifacts);
      assert.equal((await readHeldWrite(r.files.dataDirectory)).state, 'free');
      assert.equal(asks, initial);
    } finally { remove(); }
    r.clock.advance(999); // Block times are whole seconds.
    r.node.blockAt = r.clock.now(); // The next order's block is written now.
    const completed = await r.commit(second, { onSignature: restart });
    assert.equal(completed.status, 200, JSON.stringify(completed.body));
    assert.equal(r.broadcasts(second).length, 1);
    assert.deepEqual(r.broadcasts(first), []);
  });
}

for (const outcome of ['delivery', 'restart', 'late', 'parent']) {
  const title = {
    delivery: 'another order gets its delivery after the proof for a commitment with a lost broadcast answer',
    restart: 'a lost commitment stays closed across a restart between its mark and proof',
    late: 'a commitment included after the deadline inside the proof window stays held for readback',
    parent: 'a lost commitment stays held, and nothing is freed or sent, while a block of the window names another predecessor',
  };
  test(title[outcome], { timeout: 300_000 }, async (t) => {
    let artifacts, wrongParentAt;
    const r = await resumeHostWorld(t, {
      deployment: windowDeployment(t),
      afterFinalize: ({ session }, members) => { artifacts = session.artifactJournal; return members; },
    });
    const first = resumeJob(603), second = resumeJob(604);
    const kept = await assertWithheld(r, first, await r.commit(first, { withhold: true }));
    r.clock.advance(Math.max(PAST_LEASE_MS, CONFIRMATION_WAIT_MS));
    let attempts = 0;
    const reply = ({ body }) => {
      const call = body?.params?.[0];
      if (call?.extra === 'broadcastTx' && call.data.response.data.transaction.hash === kept.hash) {
        attempts++;
        return Promise.reject(new Error('TEST no broadcast answer'));
      }
      // Each later block names the one before it, as a node answers.
      if (call?.message === 'getBlockByNumber' && call.data.blockNumber > 1 && call.data.blockNumber <= r.node.head) {
        const { blockNumber } = call.data;
        return jsonResponse(ok({ number: blockNumber, status: 'confirmed', hash: r.node.blockHash(blockNumber), validation_data: { simulated: true },
          content: { timestamp: Math.floor((r.node.blockAt ?? r.clock.now()) / 1000), ordered_transactions: [],
            previousHash: blockNumber === wrongParentAt ? 'f'.repeat(64) : r.node.blockHash(blockNumber - 1) } }));
      }
      if (call?.message === 'searchStoragePrograms' && call.data.query === kept.content.data[1].programName) return jsonResponse(ok([]));
      return notFoundReply(call, kept.hash, r.node.head);
    };
    let remove = r.world.addReply(reply);
    try {
      assert.equal((await r.commit(first, { resume: true })).body.error, 'operation_uncertain');
      assert.equal(await r.eligibility(first), 'earlier-possible');
      const { deadline } = r.job(first).agreement.terms;
      r.clock.advance(deadline - 60_000 - r.clock.now());
      r.node.head = kept.content.reference_block + EXECUTION_WINDOW_BLOCKS;
      const closing = r.node.head;
      await sweepCommitments(artifacts);
      const needed = new RegExp(`Needs block ${closing + 17}`);
      assert.match((await readHeldWrite(r.files.dataDirectory)).write.reason, needed);
      const confirms = r.confirms(first).length;
      if (outcome === 'late') {
        remove();
        remove = () => {};
        r.node.head = closing + 6;
        r.node.blockAt = deadline + 1000;
        r.clock.advance(r.node.blockAt - r.clock.now());
        const blockOf = r.node.blockOf;
        r.node.blockOf = tx => tx.hash === kept.hash ? closing + 5 : blockOf(tx);
        r.node.applied.set(kept.hash, kept);
        r.node.nonce = kept.content.nonce;
        await sweepCommitments(artifacts);
        assert.match((await readHeldWrite(r.files.dataDirectory)).write.reason, /listed, awaiting readback/);
        const { logicalAddress, artifactKind } = kept.content.data[1].metadata;
        const read = await r.world.port.artifactAnchor.readRetained({ logicalAddress, artifactKind });
        assert.equal(read.status, 'present');
        assert.ok(read.receipt.blockRef.timestamp > deadline);
        r.node.head = closing + 17;
        await sweepCommitments(artifacts);
        const retained = await artifacts.get(commitmentKey(kept.content));
        assert.equal(retained.stage, 'verified');
        assert.equal(retained.commitmentClose.hash, kept.hash);
        assert.notEqual(retained.commitmentClose.proven, true);
        assert.deepEqual(retained.receipt, read.receipt);
        const retry = await r.commit(first);
        assert.equal(retry.body.error, 'operation_uncertain');
        assert.equal(r.confirms(first).length, confirms);
        assert.deepEqual(r.broadcasts(first), [kept]);
        return;
      }
      if (outcome === 'parent') {
        wrongParentAt = closing + 5;
        const kept0 = structuredClone(await artifacts.get(commitmentKey(kept.content)));
        for (const later of [17, 18, 60]) {
          r.node.head = closing + later;
          await sweepCommitments(artifacts);
          assert.equal((await readHeldWrite(r.files.dataDirectory)).state, 'held', `at ${later}`);
          const row = await artifacts.get(commitmentKey(kept.content));
          assert.deepEqual([row.stage, row.commitmentClose.proven, row.commitmentClose.reason, row.commitmentClose.resolved], [kept0.stage, false, 'chain proof incomplete', undefined]);
        }
        await assert.rejects(r.commit(second), /503 .*"operation_uncertain"/, 'the next order gets no commitment on the held number');
        assert.deepEqual([r.broadcasts(first).length, r.broadcasts(second).length, r.confirms(first).length, attempts], [1, 0, confirms, 1]);
        // The wrong predecessor alone held it: with the right one the same window proves the end.
        wrongParentAt = undefined;
        await sweepCommitments(artifacts);
        assert.equal((await readHeldWrite(r.files.dataDirectory)).state, 'free');
        return;
      }
      if (outcome === 'restart') {
        remove();
        await r.restart();
        remove = r.world.addReply(reply);
        assert.match((await readHeldWrite(r.files.dataDirectory)).write.reason, needed);
      }
      r.node.head = closing + 16;
      await sweepCommitments(artifacts);
      assert.equal((await readHeldWrite(r.files.dataDirectory)).state, 'held');
      r.node.head++;
      await sweepCommitments(artifacts);
      assert.equal((await readHeldWrite(r.files.dataDirectory)).state, 'free');
      remove(); // The node's own blocks answer the next order, which is written now.
      remove = () => {};
      r.node.blockAt = r.clock.now();
      assert.equal((await r.pay(second)).status, 200);
      assert.equal(r.broadcasts(second, deliverableAddress(second)).length, 1);
      assert.equal(r.confirms(first).length, confirms);
      assert.equal(attempts, 1);
    } finally { remove(); }
  });
}

for (const onSignature of [false, true]) test(onSignature
  ? 'the running seller returns open slots after a commitment signature attempt lapses and the commitment ends'
  : 'the running seller returns the open slots of a lapsed commitment attempt on the tick that proves expiry', async t => {
  if (onSignature) withCommitmentOnSignature(t);
  const every = globalThis.setInterval, timers = [];
  t.mock.method(globalThis, 'setInterval', (callback, ms, ...args) => {
    const timer = every(callback, ms, ...args);
    if (ms === 60_000) {
      timers.push(callback);
      clearInterval(timer);
    }
    return timer;
  });
  let artifacts;
  const r = await resumeHostWorld(t, {
    deployment: windowDeployment(t),
    deadlineSecAfterCommit: 1800,
    afterFinalize: ({ session }, members) => { artifacts = session.artifactJournal; return members; },
  });
  const tick = timers.at(-1), jobId = resumeJob(605);
  const kept = await assertWithheld(r, jobId, await r.commit(jobId, { withhold: true, onSignature }));
  const db = new Database(join(r.files.dataDirectory, 'transport', 'transport.sqlite'), { readonly: true });
  t.after(() => db.close());
  const allocation = () => {
    const { state, record } = db.prepare('SELECT state, record FROM kit_allocations WHERE jobId = ?').get(jobId);
    return { state, slots: JSON.parse(record).slots };
  };
  const wire = openWireRequestJournal(join(r.files.dataDirectory, 'wire-journal'), { leaseMs: PAST_LEASE_MS - 1, clock: r.clock.now });
  const target = { jobId, seller: r.world.signer.claim, path: onSignature ? paths.commitmentSignature : paths.commitments };
  const attempt = inspectWireOperation(wire, target);
  assert.equal(attempt.state, 'pending');
  r.clock.advance(3_600_000);
  r.node.head = kept.content.reference_block + EXECUTION_WINDOW_BLOCKS;
  assert.ok(attempt.leaseUntil < r.clock.now());
  const before = allocation();
  assert.equal(before.state, 'live');
  assert.equal(before.slots[paths.payments], 'open');
  const remove = r.world.addReply(({ body }) => {
    const call = body?.params?.[0];
    if (call?.message === 'searchStoragePrograms' && call.data.query === kept.content.data[1].programName) return jsonResponse(ok([]));
    return notFoundReply(call, kept.hash, r.node.head);
  });
  try {
    const key = commitmentKey(kept.content);
    r.node.head = Math.max(r.node.head, kept.content.reference_block + 11);
    await tick();
    const { needed } = (await artifacts.get(key)).commitmentClose;
    assert.equal(needed, r.node.head + 17);
    assert.deepEqual(allocation(), before);
    r.node.head = needed;
    await tick();
    assert.equal((await artifacts.get(key)).stage, 'expired');
    const after = allocation();
    assert.equal(after.state, 'released');
    for (const [path, state] of Object.entries(before.slots)) {
      if (state === 'open') assert.equal(after.slots[path], 'returned');
    }
    assert.deepEqual(inspectWireOperation(wire, target), attempt);
    assert.deepEqual(r.broadcasts(jobId), []);
  } finally { remove(); }
});
