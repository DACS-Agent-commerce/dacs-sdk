import test from 'node:test';
import assert from 'node:assert/strict';
import { issuanceWorld } from './helpers/purchase-issuance-world.mjs';
import { createDemosSr2Adapter, createInMemoryDemosSr2Journal } from '../src/dacs/demos-sr2-adapter.mjs';

test('a different retirement drops a pending take only after proving the handoff unsigned', async t => {
  const w = await issuanceWorld(t);
  const { rpcUrl, sourceCapability } = w.config.dacsProtocol.walletAgreement;
  const journal = createInMemoryDemosSr2Journal();
  const adapter = createDemosSr2Adapter({ rpcUrl, journal, sourceCapability });
  const plan = structuredClone(w.rows.get('sr2/adapter/' + w.planId));
  delete plan.authorizedTransaction;
  delete plan.transactionHash;
  Object.assign(plan, { stage: 'handoff-issued', authorizationProfile: 'embedded-storage-anchor-create', pendingTakenRequestId: 'earlier' });
  await journal.put(plan);
  w.node.created.length = 0;
  w.node.nonce = plan.nonce - 1;
  const retire = ok => adapter.retireDeniedHandoff({
    writer: plan.writer, logicalAddress: plan.logicalAddress, walletAddress: plan.owner, provesUnsigned: () => ok,
  });
  await assert.rejects(retire(false), { code: 'authorization-required' });
  assert.equal((await journal.get(w.planId)).pendingTakenRequestId, 'earlier');
  await retire(true);
  const saved = await journal.get(w.planId);
  assert.equal(saved.stage, 'denied-unsigned');
  assert.equal(saved.retirement.observedAccountNonce, w.node.nonce);
  assert.equal(Object.hasOwn(saved, 'pendingTakenRequestId'), false);
  assert.equal(w.node.broadcasts, 0);
});
