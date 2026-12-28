import test from 'node:test';
import assert from 'node:assert/strict';
import { agreementCreateWorldWithDomain as world } from './helpers/agreement-create-world.mjs';

const { recordKeyCalls } = await import('../src/wallet/key-calls.mjs');
const { keyCallLane, walletLaneKey } = await import('../src/wallet/wallet-lane.mjs');

for (const fault of ['refusal', 'saved handoff readback']) {
  test('a host claim survives ' + fault + ' and a later observation', async t => {
    let claim;
    const w = world(t, {
      onAgreementCreateClaimed(input) { claim = input; },
      readAgreementDelivery: ({ operationId }) => ({ operationId, complete: true, delivery: { state: 'claimed', requestHash: claim.requestHash } }),
    });
    const id = w.purchase();
    w.host.permit = {};
    recordKeyCalls(w.host.permit, { called: new Set(), closed: new Set() });
    w.wallet.outcome = 'refuses';
    if (fault !== 'refusal') w.onPut = (_, plan) => {
      if (plan.stage === 'handoff-issued') w.rows = () => {
        w.rows = undefined;
        throw new Error('TEST readback after save');
      };
    };
    await w.submit(id);
    assert.equal(claim.operationId, id);
    await w.submit(id);
    const plan = await w.planOf(id);
    const key = walletLaneKey(keyCallLane({ ...w.source.pins, address: plan.owner, nativeAddress: plan.nativeAddress }));
    assert.equal(plan.stage, 'handoff-issued');
    assert.equal((await w.journal.get(key))?.stage, undefined);
    assert.deepEqual([w.wallet.requests, w.node.broadcasts], [fault === 'refusal' ? 1 : 0, 0]);
  });
}

test('an ordinary Agreement takes the same reads, signature and send with a host claim', async t => {
  async function counts(host) {
    let deliveryReads = 0;
    const w = world(t, host ? { onAgreementCreateClaimed() {}, readAgreementDelivery() { deliveryReads++; } } : {});
    const id = w.purchase(), signatures = t.mock.method(w.buyer, 'signHex');
    const before = w.node.calls.length;
    await w.submit(id);
    assert.equal((await w.planOf(id)).stage, 'verified');
    assert.deepEqual([signatures.mock.callCount(), w.wallet.requests, w.node.broadcasts, deliveryReads], [1, 1, 1, 0]);
    return w.node.calls.length - before;
  }
  assert.equal(await counts(true), await counts(false));
});

test('a sending wallet with an uncalled host request is listed for delivery review', async t => {
  const { preparedAgreementPlans } = await import('../src/dacs/demos-sr2-wallet-bridge.mjs');
  let claim, reads = 0;
  const readAgreementDelivery = ({ operationId }) => {
    reads++;
    return { operationId, complete: true, delivery: { state: 'claimed', requestHash: claim.requestHash } };
  };
  const w = world(t, { onAgreementCreateClaimed(input) { claim = input; }, readAgreementDelivery });
  const id = w.purchase();
  w.wallet.outcome = 'refuses';
  w.at = async stage => {
    if (stage !== 'handoff') return;
    const key = walletLaneKey(keyCallLane({ ...w.source.pins, address: w.buyer.address, nativeAddress: claim.nativeAddress }));
    await w.journal.put(key, { stage: 'request-taken', requestId: 'TEST-request', requestHash: claim.requestHash, nonce: claim.nonce });
  };
  await w.submit(id);
  const plan = await w.planOf(id), { network, endpoint } = w.source.pins;
  assert.equal(typeof w.source.rpc, 'function');
  assert.equal(plan.stage, 'handoff-issued');
  const plans = await preparedAgreementPlans({ network, rpcUrl: endpoint, journal: w.journal, sourceCapability: w.source, readAgreementDelivery }, plan.writer);
  assert.deepEqual(plans.map(p => [p.planId, p.requestHash]), [[claim.planId, claim.requestHash]]);
  assert.deepEqual([reads, w.node.broadcasts, (await w.planOf(id)).stage], [0, 0, 'handoff-issued']);
});
