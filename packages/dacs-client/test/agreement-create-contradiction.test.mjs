// A seller answer that contradicts the signed proposal, before and after the purchase claimed its Agreement CREATE. The Agreement
// exchange is the SDK's own; the seller's state is scripted. The purchase store and the wallet journal are real files.
import test from 'node:test';
import assert from 'node:assert/strict';
import { CONTRADICTIONS, LEFT_BEHIND, scriptedSellerWorld } from './helpers/scripted-agreement-seller.mjs';

const { createPathOf, registerCreatePath } = await import('../src/dacs/demos-sr2-wallet-bridge.mjs');

const PENDING = 'agreement_pending', effects = ({ questions, requests, broadcasts }) => ({ questions, requests, broadcasts });
const last = (w, id) => w.row(id).state.protocol.attempts.at(-1);
const [, sentAndLost] = LEFT_BEHIND.find(([name]) => name === 'sent and not found');

test('a failed first wallet intent save leaves the ordinary Agreement indeterminate', async t => {
  const w = scriptedSellerWorld(t), id = w.purchase();
  w.db.exec("CREATE TEMP TRIGGER fail_intent BEFORE INSERT ON operation_events WHEN NEW.type = 'protocol_wallet_anchor_intent' BEGIN SELECT RAISE(ABORT, 'TEST-intent'); END");
  await w.submit(id);
  const { step, outcome, reason } = last(w, id);
  assert.deepEqual({ step, outcome, reason }, {
    step: 'agreement', outcome: 'indeterminate', reason: 'agreement-anchor: agreement anchor outcome is ambiguous: Error: TEST-intent',
  });
  assert.equal(w.row(id).status, PENDING);
  assert.equal(w.row(id).state.protocol.walletAnchor, undefined);
  assert.deepEqual(effects(w.spent()), { questions: 0, requests: 0, broadcasts: 0 });
  w.db.exec('DROP TRIGGER fail_intent');
  await w.submit(id);
  assert.equal(w.row(id).state.protocol.stage, 'agreement-anchored');
  assert.deepEqual(effects(w.spent()), { questions: 1, requests: 1, broadcasts: 1 });
});

// The two ways a claimed CREATE is saved as read back on an open purchase. Only a withdrawn or closed purchase saves the receipt alone,
// and the client never takes a withdrawal back: the test clears it in the store, so that the seller is asked again.
const READ_BACK = [
  ['its Agreement', async (w) => {
    const id = w.purchase();
    await w.submit(id);
    assert.deepEqual([w.row(id).status, w.row(id).state.protocol.stage, w.row(id).state.protocol.walletAnchorReceipt], [PENDING, 'agreement-anchored', undefined]);
    return id;
  }],
  ['only its receipt', async (w) => {
    const id = await w.leaveBehind(sentAndLost);
    w.withdraw(id);
    w.node.hidden = false;
    await w.recheck(id);
    w.db.prepare('UPDATE operations SET withdrawn_at = NULL WHERE id = ?').run(id);
    const { status, state: { protocol } } = w.row(id);
    assert.deepEqual([status, protocol.stage, protocol.agreement, typeof protocol.walletAnchorReceipt], [PENDING, 'agreement-signing', undefined, 'object']);
    return id;
  }],
];
// The wallet is free: its next purchase plans, signs and sends its own CREATE.
async function nextPurchaseAnchors(w) {
  const { questions, requests, broadcasts } = w.spent(), next = w.purchase();
  await w.submit(next);
  assert.equal(w.row(next).state.protocol.stage, 'agreement-anchored', JSON.stringify(w.row(next).state.protocol.attempts));
  assert.deepEqual(effects(w.spent()), { questions: questions + 1, requests: requests + 1, broadcasts: broadcasts + 1 });
}

for (const [name, readBack] of READ_BACK) {
  test(`with its claimed CREATE read back and ${name} saved, an open purchase leaves the wallet free`, async (t) => {
    const w = scriptedSellerWorld(t), id = await readBack(w);
    assert.equal((await w.planOf(id)).stage, 'verified');
    await nextPurchaseAnchors(w);
    assert.equal(w.row(id).status, PENDING);
  });
}

for (const [name, stop, later] of LEFT_BEHIND) {
  test(`with its CREATE ${name}, a purchase stays open and its wallet held after each answer of the seller`, async (t) => {
    const w = scriptedSellerWorld(t), id = await w.leaveBehind(stop, later), before = effects(w.spent());
    for (const says of [...CONTRADICTIONS, 'the proposal']) {
      w.seller.says = says;
      const { asked } = w.spent();
      await w.recheck(id);
      assert.ok(w.spent().asked > asked, `${says}: the seller was asked`);
      const { status, state: { protocol } } = w.row(id);
      assert.deepEqual([status, last(w, id).outcome, protocol.stage, protocol.walletAnchorClaimed, protocol.walletAnchor !== null], [PENDING, 'indeterminate', 'agreement-signing', true, true], says);
      assert.deepEqual(effects(w.spent()), before, says);
    }
    w.node.before = undefined;
    const next = w.purchase();
    await w.submit(next);
    assert.match(last(w, next).reason, /wallet-fenced/);
  });
}

for (const [name, step, plan, status, outcome] of [
  ['the wallet refuses the claimed CREATE without proof that it was never signed', 'anchor', 'handoff-issued', PENDING, 'indeterminate'],
  ['the wallet refuses the claimed CREATE and its plan proves that it was never signed', 'anchor', 'denied-unsigned', 'agreement_rejected', 'rejected'],
  ['a readback contradicts the claimed CREATE', 'observe', 'authorization-issued', PENDING, 'indeterminate'],
  ['a readback finds the plan that proves the claimed CREATE never signed', 'observe', 'denied-unsigned', 'agreement_rejected', 'rejected'],
]) {
  test(`${name}: the purchase is ${status}`, async (t) => {
    const w = scriptedSellerWorld(t), id = await w.leaveBehind(step === 'observe' ? sentAndLost : () => {
      // The real path claims; then the wallet's answer is the refusal under test.
      const real = createPathOf(w.packagedBridge()), refused = { status: 'rejected', code: 'TEST-refused', plan: { stage: plan } };
      w.w.bridgeFor = () => registerCreatePath({ resume: () => assert.fail('a claimed CREATE is never resumed') }, { ...real,
        anchor: async (input, claim) => { await real.anchor(input, (create) => { claim(create); throw new Error('TEST the CREATE is claimed'); }).catch(() => {}); return refused; } });
    });
    if (step === 'observe') {
      const real = createPathOf(w.packagedBridge());
      w.w.bridgeFor = () => registerCreatePath({}, { ...real, observe: async () => ({ status: 'rejected', code: 'invalid', plan: { stage: plan } }) });
      await w.recheck(id);
    }
    assert.deepEqual([w.row(id).status, last(w, id).outcome, w.row(id).state.protocol.walletAnchorClaimed], [status, outcome, true]);
    assert.match(last(w, id).reason, /^agreement-anchor: /);
  });
}

for (const [name, read] of [
  ['fails', async () => { throw new Error('TEST the read fails'); }],
  ['finds nothing', async () => ({ status: 'indeterminate', code: 'indeterminate' })],
  ['has no answer', async () => undefined],
]) {
  test(`a seller refusal is followed by one read of the claimed CREATE; when that read ${name}, the purchase stays open`, async (t) => {
    const w = scriptedSellerWorld(t), id = await w.leaveBehind(sentAndLost), before = effects(w.spent()), real = createPathOf(w.packagedBridge());
    let reads = 0;
    w.w.bridgeFor = () => registerCreatePath({}, { ...real, anchor: () => assert.fail('a claimed CREATE is never asked for again'), observe: () => { reads += 1; return read(); } });
    w.seller.says = 'a refusal';
    await w.recheck(id);
    assert.deepEqual([reads, w.row(id).status, last(w, id).outcome, effects(w.spent())], [1, PENDING, 'indeterminate', before]);
    assert.match(last(w, id).reason, /the seller refuses this Agreement/);
    assert.notEqual((await w.planOf(id)).stage, 'verified');
  });
}

for (const says of CONTRADICTIONS) {
  test(`after a wallet refusal that proves the CREATE was never signed, ${says} ends the purchase as refused`, async (t) => {
    const w = scriptedSellerWorld(t, { serviceBridge: true }), id = await w.leaveBehind(() => { w.wallet.outcome = 'refuses'; }), before = effects(w.spent());
    assert.deepEqual([w.row(id).status, w.row(id).state.protocol.walletAnchorClaimed, (await w.planOf(id)).stage], [PENDING, true, 'denied-unsigned']);
    w.seller.says = says;
    await w.recheck(id);
    assert.deepEqual([w.row(id).status, last(w, id).outcome, w.row(id).state.protocol.stage, effects(w.spent())], ['agreement_rejected', 'rejected', 'agreement-rejected', before]);
  });
}

for (const says of CONTRADICTIONS) {
  test(`with its CREATE on the chain, ${says} keeps the outcome unknown; the Agreement is found once the seller answers with the proposal`, async (t) => {
    const w = scriptedSellerWorld(t), id = await w.leaveBehind(sentAndLost), before = effects(w.spent());
    w.node.hidden = false;
    w.seller.says = says;
    await w.recheck(id);
    assert.deepEqual([w.row(id).status, last(w, id).outcome], [PENDING, 'indeterminate']);
    assert.match(last(w, id).reason, /^(proposal-publication|seller-contribution): /);
    w.reopen();
    w.seller.says = 'the proposal';
    await w.recheck(id);
    assert.deepEqual([w.row(id).status, w.row(id).state.protocol.stage, (await w.planOf(id)).stage, effects(w.spent())], [PENDING, 'agreement-anchored', 'verified', before]);
  });

  test(`with its CREATE on the chain, the re-check that meets ${says} frees the wallet, and the purchase goes no further`, async (t) => {
    const w = scriptedSellerWorld(t), id = await w.leaveBehind(sentAndLost);
    w.seller.says = says;
    const asks = async () => { const { asked } = w.spent(); await w.recheck(id); return w.spent().asked - asked; };
    const hidden = await asks(), before = w.spent();
    w.node.hidden = false;
    assert.equal(await asks(), hidden, 'the read adds no seller request');
    const { status, state: { protocol } } = w.row(id);
    assert.deepEqual([status, last(w, id).outcome, protocol.stage, protocol.agreement, protocol.commitment, (await w.planOf(id)).stage],
      [PENDING, 'indeterminate', 'agreement-signing', undefined, undefined, 'verified']);
    assert.match(last(w, id).reason, /^(proposal-publication|seller-contribution): /);
    assert.deepEqual([effects(w.spent()), w.spent().commits], [effects(before), before.commits]);
    w.seller.says = 'the proposal';
    const next = w.purchase();
    await w.submit(next);
    assert.deepEqual([w.row(next).state.protocol.stage, w.row(id).status], ['agreement-anchored', PENDING]);
  });

  for (const [name, readBack] of READ_BACK) {
    test(`with its claimed CREATE read back and ${name} saved, ${says} ends the purchase as refused`, async (t) => {
      const w = scriptedSellerWorld(t), id = await readBack(w), before = effects(w.spent());
      w.seller.says = says;
      await w.recheck(id);
      assert.deepEqual([w.row(id).status, last(w, id).outcome, w.row(id).state.protocol.stage, effects(w.spent())], ['agreement_rejected', 'rejected', 'agreement-rejected', before]);
      w.seller.says = 'the proposal';
      await nextPurchaseAnchors(w);
    });
  }

  test(`with its CREATE on the chain and ${says}, a cancelled purchase reads it back and frees the wallet`, async (t) => {
    const w = scriptedSellerWorld(t), id = await w.leaveBehind(sentAndLost);
    w.node.hidden = false;
    w.seller.says = says;
    await w.recheck(id);
    await w.cancel(id);
    const before = w.spent();
    await w.recheck(id);
    assert.deepEqual([w.row(id).status, (await w.planOf(id)).stage, w.spent()], ['cancelled', 'verified', before]);
  });

  test(`before any CREATE is handed out, ${says} ends the purchase as refused`, async (t) => {
    const w = scriptedSellerWorld(t), id = w.purchase();
    // The first submission leaves the proposal with the seller; the host then says no, so no CREATE is claimed.
    w.host.answer = () => false;
    await w.submit(id);
    assert.deepEqual([w.row(id).status, w.row(id).state.protocol.walletAnchorClaimed], [PENDING, undefined]);
    w.seller.says = says;
    await w.recheck(id);
    assert.deepEqual([w.row(id).status, last(w, id).outcome, w.row(id).state.protocol.stage, w.spent().requests, w.spent().broadcasts], ['agreement_rejected', 'rejected', 'agreement-rejected', 0, 0]);
  });
}
