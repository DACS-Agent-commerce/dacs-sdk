import { withCommitmentOnSignature } from './helpers/signature-commitment-host.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readHeldWrite } from '../src/cli/held-write-report.mjs';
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

test('another order gets its delivery after the proof for a commitment with a lost broadcast answer', { timeout: 300_000 }, async (t) => {
  let artifacts;
  const r = await resumeHostWorld(t, {
    afterFinalize: ({ session }, members) => { artifacts = session.artifactJournal; return members; },
  });
  const first = resumeJob(603), second = resumeJob(604);
  const kept = await assertWithheld(r, first, await r.commit(first, { withhold: true }));
  r.clock.advance(PAST_LEASE_MS);
  let attempts = 0;
  const remove = r.world.addReply(({ body }) => {
    const call = body?.params?.[0];
    if (call?.extra === 'broadcastTx' && call.data.response.data.transaction.hash === kept.hash) {
      attempts++;
      return Promise.reject(new Error('TEST no broadcast answer'));
    }
    if (call?.message === 'getTxByHash' && call.data.hash === kept.hash) return jsonResponse({ result: 400, response: 'error', extra: null, require_reply: false });
    if (call?.message === 'searchStoragePrograms' && call.data.query === kept.content.data[1].programName) return jsonResponse(ok([]));
    return undefined;
  });
  try {
    assert.equal((await r.commit(first, { resume: true })).body.error, 'operation_uncertain');
    assert.equal(await r.eligibility(first), 'earlier-possible');
    const { deadline } = r.world.driver.state(first).agreement.terms;
    r.clock.advance(deadline - 60_000 - r.clock.now());
    r.node.room10 = true;
    const closing = r.node.head;
    await sweepCommitments(artifacts);
    assert.match((await readHeldWrite(r.files.dataDirectory)).write.reason, new RegExp(`Needs block ${closing + 16}`));
    r.node.head = closing + 16;
    await sweepCommitments(artifacts);
    assert.equal((await readHeldWrite(r.files.dataDirectory)).state, 'free');
    assert.equal((await r.pay(second)).status, 200);
    assert.equal(r.broadcasts(second, deliverableAddress(second)).length, 1);
    assert.equal(attempts, 1);
  } finally { remove(); }
});
