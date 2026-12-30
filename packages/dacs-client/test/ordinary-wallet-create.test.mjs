import test from 'node:test';
import assert from 'node:assert/strict';
import { finalizedWorld } from './helpers/finalized-node-world.mjs';
import { agreementRequest } from './helpers/tp1-node-fixture.mjs';
import { buildCountingSigns } from './helpers/keystore-world.mjs';
import { createDemosSr2WalletBridge } from '../src/dacs/demos-sr2-wallet-bridge.mjs';

test('ordinary Agreement CREATE sent before a stop is never signed or sent again on repeat or restart', async t => {
  let w = await finalizedWorld(t);
  const counts = await buildCountingSigns(t, w);
  const [raw] = (await agreementRequest(w, { complete: true })).params;
  const input = { writer: raw.owner, artifactKind: 'Agreement', logicalAddress: raw.logicalAddress,
    artifact: raw.transaction.content.data[1].data };
  w.node.intercept = row => row.body.params[0].message === 'searchStoragePrograms'
    ? Response.json({ result: 200, response: [], require_reply: false, extra: null }) : undefined;
  const send = () => createDemosSr2WalletBridge({
    rpcUrl: w.owner.local.endpoint, network: w.session.wallet.getWriteProfile().network,
    journal: w.journal, sourceCapability: w.session.transport, fetchImpl: w.node.fetch, now: w.clock.now,
    walletFactory: options => {
      const wallet = w.session.walletFactory(options);
      return { ...wallet, request: async request => {
        const answer = await wallet.request(request);
        if (!answer.success) return answer;
        w.state.stopped = true;
        return { success: false, error: { code: 'outcome_unknown' } };
      } };
    },
  }).anchor(input);
  const before = counts.inSign;
  assert.equal((await send()).status, 'indeterminate');
  assert.equal(w.state.stopped, true);
  assert.equal(w.node.broadcasts[0].content.type, 'storageProgram');
  assert.equal(w.node.broadcasts[0].content.data[1].metadata.artifactKind, 'Agreement');
  const history = await w.records();
  assert.ok(history.some(r => r.state === 'dispatch-acknowledged'));
  for (const repeat of ['stopped', 'restart', 'repeat']) {
    if (repeat === 'restart') {
      w = await w.restart();
      w.state.stopped = false;
    }
    await send();
    assert.equal(counts.inSign - before, 1, repeat);
    assert.equal(w.node.broadcasts.length, 1, repeat);
    assert.deepEqual((await w.records()).filter(r => r.state === 'dispatch-started'),
      history.filter(r => r.state === 'dispatch-started'), repeat);
  }
});
