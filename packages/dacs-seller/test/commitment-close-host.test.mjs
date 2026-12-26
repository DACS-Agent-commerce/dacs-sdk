import { withCommitmentOnSignature } from './helpers/signature-commitment-host.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readHeldWrite } from '../src/cli/held-write-report.mjs';
import { commitmentKey } from '../src/devnet-demo/commitment-window.mjs';
import { sweepCommitments } from '../src/devnet-demo/commitment-close.mjs';
import { deliverableAddress } from '../src/dacs/purchase-protocol.mjs';
import { PAST_LEASE_MS, assertWithheld, resumeHostWorld, resumeJob } from './helpers/seller-resume-host-world.mjs';
import { jsonResponse, ok } from './helpers/seller-node-wallet-world.mjs';

for (const restart of [false, true]) {
  test(`one seller completes another order after the commitment window proof${restart ? ' across a restart' : ''}`, { timeout: 300_000 }, async (t) => {
    if (restart) withCommitmentOnSignature(t);
    let artifacts, asks = 0;
    const r = await resumeHostWorld(t, {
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
    r.node.room10 = true;
    const closing = r.node.head;
    await sweepCommitments(artifacts);
    assert.match((await readHeldWrite(r.files.dataDirectory)).write.reason, new RegExp(`Needs block ${closing + 16}`));
    if (restart) await r.restart();
    const remove = r.world.addReply(({ body }) => {
      const call = body?.params?.[0];
      if (call?.message === 'getTxByHash' && call.data.hash === kept.hash) return jsonResponse({ result: 400, response: 'error', extra: null, require_reply: false });
      if (call?.message === 'searchStoragePrograms' && call.data.query === kept.content.data[1].programName) return jsonResponse(ok([]));
      return undefined;
    });
    try {
      r.node.head = closing + 15;
      await sweepCommitments(artifacts);
      assert.equal((await readHeldWrite(r.files.dataDirectory)).state, 'held');
      r.node.head += 1;
      await sweepCommitments(artifacts);
      assert.equal((await readHeldWrite(r.files.dataDirectory)).state, 'free');
      assert.equal(asks, initial);
    } finally { remove(); }
    const completed = await r.commit(second, { onSignature: restart });
    assert.equal(completed.status, 200, JSON.stringify(completed.body));
    assert.equal(r.broadcasts(second).length, 1);
    assert.deepEqual(r.broadcasts(first), []);
  });
}

for (const outcome of ['delivery', 'restart', 'late']) {
  const title = {
    delivery: 'another order gets its delivery after the proof for a commitment with a lost broadcast answer',
    restart: 'a lost commitment stays closed across a restart between its mark and proof',
    late: 'a commitment included after the deadline inside the proof window stays held for readback',
  };
  test(title[outcome], { timeout: 300_000 }, async (t) => {
    let artifacts;
    const r = await resumeHostWorld(t, {
      afterFinalize: ({ session }, members) => { artifacts = session.artifactJournal; return members; },
    });
    const first = resumeJob(603), second = resumeJob(604);
    const kept = await assertWithheld(r, first, await r.commit(first, { withhold: true }));
    r.clock.advance(PAST_LEASE_MS);
    let attempts = 0;
    const reply = ({ body }) => {
      const call = body?.params?.[0];
      if (call?.extra === 'broadcastTx' && call.data.response.data.transaction.hash === kept.hash) {
        attempts++;
        return Promise.reject(new Error('TEST no broadcast answer'));
      }
      if (call?.message === 'getTxByHash' && call.data.hash === kept.hash) return jsonResponse({ result: 400, response: 'error', extra: null, require_reply: false });
      if (call?.message === 'searchStoragePrograms' && call.data.query === kept.content.data[1].programName) return jsonResponse(ok([]));
      return undefined;
    };
    let remove = r.world.addReply(reply);
    try {
      assert.equal((await r.commit(first, { resume: true })).body.error, 'operation_uncertain');
      assert.equal(await r.eligibility(first), 'earlier-possible');
      const { deadline } = r.world.driver.state(first).agreement.terms;
      r.clock.advance(deadline - 60_000 - r.clock.now());
      r.node.room10 = true;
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
      assert.equal((await r.pay(second)).status, 200);
      assert.equal(r.broadcasts(second, deliverableAddress(second)).length, 1);
      assert.equal(r.confirms(first).length, confirms);
      assert.equal(attempts, 1);
    } finally { remove(); }
  });
}
