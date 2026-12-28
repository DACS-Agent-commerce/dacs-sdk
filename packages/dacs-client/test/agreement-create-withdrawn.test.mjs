// A purchase whose approval was withdrawn after its Agreement CREATE was claimed: a re-check reads that CREATE back and does nothing
// else. The seller, the wallet and the node count what they are asked for. The purchase store and the wallet journal are real files.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CONTRADICTIONS, LEFT_BEHIND, scriptedSellerWorld as sellerWorld } from './helpers/scripted-agreement-seller.mjs';

// The fixture node reports an inactive signature fork. Keep the domain just as the embedded wallet does.
function scriptedSellerWorld(t, options) {
  const w = sellerWorld(t, options);
  w.wallet.keepDomain = true;
  return w;
}

const READ_BACK = 'protocol_wallet_anchor_read_back', PENDING = 'agreement_pending';
const laneKey = (w) => `sr2/wallet/${JSON.stringify(['testnet', 'f'.repeat(64), w.buyer.address])}`;
const hold = (w, key) => new Promise((resolve) => { void w.journal.withWalletLock(key, () => new Promise((free) => resolve(free))); });
const [, sentAndLost] = LEFT_BEHIND.find(([name]) => name === 'sent and not found');

// The wallet's next purchase is refused before its host is asked: the CREATE left behind still holds the wallet.
async function nextPurchaseIsFenced(w) {
  const { questions, requests, broadcasts } = w.spent(), id = w.purchase();
  await w.submit(id);
  assert.match(w.row(id).state.protocol.attempts.at(-1).reason, /wallet-fenced/);
  const now = w.spent();
  assert.deepEqual([now.questions, now.requests, now.broadcasts], [questions, requests, broadcasts]);
}

// The wallet is free: its next purchase anchors with one question, one request and one send, and reaches its payment guard.
async function nextPurchaseReachesItsGuard(w) {
  const { questions, requests, broadcasts } = w.spent(), id = w.purchase();
  await w.submit(id);
  assert.equal(w.row(id).state.protocol.stage, 'agreement-anchored', JSON.stringify(w.row(id).state.protocol.attempts));
  assert.deepEqual(await w.reachGuard(id), { offered: 'offered', guard: 'broadcast-accepted', issued: true });
  const now = w.spent();
  assert.deepEqual([now.questions, now.requests, now.broadcasts], [questions + 1, requests + 1, broadcasts + 1]);
}

// The one change a found CREATE makes: its receipt, saved once. The purchase stays where the withdrawal left it.
async function foundOnce(w, id, before) {
  const plan = await w.planOf(id), { status, state: { protocol } } = w.row(id);
  assert.deepEqual([status, plan.stage, w.events(id, READ_BACK)], [PENDING, 'verified', [{ planId: plan.planId, nativeAddress: plan.nativeAddress, transactionHash: plan.transactionHash }]]);
  assert.deepEqual([protocol.stage, protocol.agreement, protocol.commitment, protocol.walletAnchorClaimed, protocol.walletAnchorReceipt.transactionRef.value],
    ['agreement-signing', undefined, undefined, true, plan.transactionHash]);
  assert.deepEqual(w.spent(), before);
}

for (const [name, stop, later, spent] of LEFT_BEHIND) {
  test(`withdrawn, its CREATE ${name}: a re-check changes nothing and the wallet stays held, whatever the seller would say`, async (t) => {
    const w = scriptedSellerWorld(t), id = await w.leaveBehind(stop, later);
    assert.equal(w.row(id).state.protocol.walletAnchorClaimed, true);
    w.withdraw(id);
    const before = w.spent(), row = w.row(id);
    assert.deepEqual([before.requests, before.broadcasts], [spent.requests, spent.broadcasts]);
    for (const says of ['the proposal', ...CONTRADICTIONS]) {
      w.seller.says = says;
      assert.deepEqual(await w.recheck(id), row, says);
      assert.deepEqual([w.row(id), w.spent()], [row, before], says);
    }
    w.reopen();
    assert.deepEqual([await w.recheck(id), w.spent()], [row, before], 'after a restart');
    w.seller.says = 'the proposal';
    w.node.before = undefined;
    await nextPurchaseIsFenced(w);
  });
}

test('withdrawn, its CREATE on the chain: one re-check records it and frees the wallet, and the purchase goes no further', async (t) => {
  for (const says of ['the proposal', ...CONTRADICTIONS]) {
    const w = scriptedSellerWorld(t), id = await w.leaveBehind(sentAndLost);
    w.withdraw(id);
    const before = w.spent();
    w.seller.says = says;
    w.node.hidden = false;
    assert.equal((await w.recheck(id)).status, PENDING, says);
    await foundOnce(w, id, before);
    const row = w.row(id);
    w.reopen();
    assert.deepEqual([await w.recheck(id), w.spent()], [row, before], `${says}: a repeat asks nobody and saves nothing`);
    w.seller.says = 'the proposal';
    await nextPurchaseReachesItsGuard(w);
    await w.cancel(id);
    await w.recheck(id);
    assert.deepEqual([w.row(id).status, w.events(id, READ_BACK).length], ['cancelled', 1], says);
  }
});

test('withdrawn after its Agreement was anchored: a re-check asks the seller for nothing and does not go on to its commitment', async (t) => {
  const w = scriptedSellerWorld(t), id = w.purchase();
  await w.submit(id);
  assert.equal(w.row(id).state.protocol.stage, 'agreement-anchored');
  w.withdraw(id);
  const before = w.spent(), row = w.row(id);
  assert.deepEqual([await w.recheck(id), w.row(id), w.spent()], [row, row, before]);
});

// The page's submit of a purchase, as the service serves it.
const pageSubmit = async (w, id) => (await w.service.agreementSubmit({ operationId: id, token: w.ops.handoffTokenFor(id) })).operation;
const anchoredAgreement = async (w) => { const id = w.purchase(); await w.submit(id); return id; };

for (const [name, prepare, stage] of [
  ['its CREATE not found', (w) => w.leaveBehind(sentAndLost), 'agreement-signing'],
  ['its CREATE on the chain', async (w) => { const id = await w.leaveBehind(sentAndLost); w.node.hidden = false; return id; }, 'agreement-signing'],
  ['its Agreement anchored', anchoredAgreement, 'agreement-anchored'],
]) {
  test(`withdrawn, ${name}: the page's submit asks neither the seller nor the wallet and sends nothing`, async (t) => {
    const w = scriptedSellerWorld(t), id = await prepare(w), found = stage === 'agreement-signing' && !w.node.hidden;
    w.withdraw(id);
    const before = w.spent(), row = w.row(id);
    assert.equal(row.state.protocol.stage, stage);
    for (let time = 0; time < 2; time += 1) {
      const answered = await pageSubmit(w, id);
      assert.deepEqual([answered, w.spent()], [w.row(id), before]);
      if (found) await foundOnce(w, id, before);
      else assert.deepEqual(w.row(id), row);
    }
    if (w.node.hidden) await nextPurchaseIsFenced(w);
    else await nextPurchaseReachesItsGuard(w);
  });

  test(`not withdrawn, ${name}: the page's submit asks the seller`, async (t) => {
    const w = scriptedSellerWorld(t), id = await prepare(w), before = w.spent();
    await pageSubmit(w, id);
    const { asked, withheld, questions, requests, broadcasts } = w.spent();
    assert.ok(asked > before.asked, 'the seller was asked');
    assert.deepEqual([withheld, questions, requests, broadcasts], [before.withheld, before.questions, before.requests, before.broadcasts]);
  });
}

test('withdrawn before its CREATE was handed out: the re-check is the ordinary one, and the scripted seller refuses its request for the withdrawal', async (t) => {
  const w = scriptedSellerWorld(t), id = w.purchase();
  w.withdraw(id);
  const before = w.spent();
  await w.recheck(id);
  assert.deepEqual(w.spent(), { ...before, withheld: before.withheld + 1 });
  assert.deepEqual([w.row(id).status, w.row(id).state.protocol.walletAnchor, w.row(id).state.protocol.attempts.at(-1).outcome], [PENDING, undefined, 'indeterminate']);
});

test('withdrawn while the host is stopped: nothing is read, and the re-check after the stop reads the CREATE back without a resume', async (t) => {
  const w = scriptedSellerWorld(t), id = await w.leaveBehind(sentAndLost);
  w.withdraw(id);
  w.node.hidden = false;
  w.stop.on = true;
  const before = w.spent(), reads = w.node.calls.length;
  assert.equal((await w.recheck(id)).state.protocol.sellerSuspension.cause, 'writes_stopped');
  assert.deepEqual([w.spent(), w.node.calls.length, w.events(id, READ_BACK)], [before, reads, []]);
  w.stop.on = false;
  await w.recheck(id);
  await foundOnce(w, id, before);
  assert.equal(w.row(id).state.protocol.sellerSuspension.cause, 'writes_stopped', 'the read resumes nothing');
  await nextPurchaseReachesItsGuard(w);
});

for (const [name, prepare] of [
  ['its CREATE on the chain', async (w) => { const id = await w.leaveBehind(sentAndLost); w.node.hidden = false; return id; }],
  ['its Agreement anchored', async (w) => { const id = w.purchase(); await w.submit(id); return id; }],
]) {
  test(`withdrawn and suspended, ${name}: a re-check that names the suspension returns normally and leaves it in place`, async (t) => {
    const w = scriptedSellerWorld(t), id = await prepare(w), anchored = w.row(id).state.protocol.stage === 'agreement-anchored';
    w.suspend(id);
    w.withdraw(id);
    const before = w.spent(), { sellerSuspension } = w.row(id).state.protocol;
    for (let time = 0; time < 2; time += 1) {
      assert.deepEqual((await w.recheck(id, { resumeSuspensionId: sellerSuspension.id })).state.protocol.sellerSuspension, sellerSuspension);
      assert.deepEqual([w.row(id).state.protocol.sellerSuspension, w.spent()], [sellerSuspension, before]);
    }
    if (!anchored) await foundOnce(w, id, before);
  });
}

for (const suspended of [false, true]) {
  test(`a withdrawal saved as an empty string counts as one: the CREATE is only read back, ${suspended ? 'suspended' : 'not suspended'}`, async (t) => {
    const w = scriptedSellerWorld(t), id = await w.leaveBehind(sentAndLost);
    if (suspended) w.suspend(id);
    w.withdraw(id, '');
    w.node.hidden = false;
    const before = w.spent();
    await w.recheck(id);
    await foundOnce(w, id, before);
  });
}

for (const suspended of [false, true]) {
  test(`withdrawn while purchases are held, ${suspended ? 'suspended' : 'not suspended'}: the re-check is refused and reads nothing, and reads the CREATE back once they are open`, async (t) => {
    const w = scriptedSellerWorld(t), id = await w.leaveBehind(sentAndLost);
    if (suspended) w.suspend(id);
    w.withdraw(id);
    w.node.hidden = false;
    const before = w.spent(), reads = w.node.calls.length;
    w.setAdmission('held');
    await assert.rejects(w.recheck(id), { code: 'profile_not_admitted' });
    assert.deepEqual([w.spent(), w.node.calls.length, w.events(id, READ_BACK)], [before, reads, []]);
    w.setAdmission('testnet-tp1');
    await w.recheck(id);
    await foundOnce(w, id, before);
  });
}

test('a suspended purchase that was not withdrawn still waits for its resume', async (t) => {
  const w = scriptedSellerWorld(t), id = await w.leaveBehind(sentAndLost);
  w.suspend(id);
  w.node.hidden = false;
  const before = w.spent(), reads = w.node.calls.length, row = w.row(id);
  assert.deepEqual([await w.recheck(id), w.spent(), w.node.calls.length], [row, before, reads]);
});

test('a stop that starts during the read sends nothing: what the chain showed is recorded', async (t) => {
  const w = scriptedSellerWorld(t), id = await w.leaveBehind(sentAndLost);
  w.withdraw(id);
  w.node.hidden = false;
  w.node.before = () => { w.stop.on = true; };
  const before = w.spent();
  await w.recheck(id);
  assert.equal(w.stop.on, true);
  await foundOnce(w, id, before);
});

test('a wallet lane lock held elsewhere changes nothing, and the next re-check reads the CREATE back', async (t) => {
  const w = scriptedSellerWorld(t), id = await w.leaveBehind(sentAndLost);
  w.withdraw(id);
  w.node.hidden = false;
  const before = w.spent(), row = w.row(id), free = await hold(w, laneKey(w));
  assert.deepEqual([await w.recheck(id), w.spent(), (await w.planOf(id)).stage === 'verified'], [row, before, false]);
  free();
  await w.recheck(id);
  await foundOnce(w, id, before);
});

test('withdrawn while its CREATE is being sent: a re-check during the send reads it back, and the running submission goes no further', async (t) => {
  const w = scriptedSellerWorld(t), id = w.purchase();
  let sent, answer;
  const reached = new Promise((resolve) => { sent = resolve; }), answered = new Promise((resolve) => { answer = resolve; });
  w.w.at = async (point) => { if (point === 'broadcast') { sent(); await answered; } };
  const submitting = w.submit(id);
  await Promise.race([reached, submitting]);
  w.withdraw(id);
  const before = w.spent();
  await w.recheck(id);
  await foundOnce(w, id, before);
  answer();
  await submitting;
  await foundOnce(w, id, before);
});

test('two processes re-check one withdrawn purchase at once: its CREATE is recorded once and nothing is asked or sent', async (t) => {
  const w = scriptedSellerWorld(t), id = await w.leaveBehind(sentAndLost);
  w.withdraw(id);
  w.node.hidden = false;
  const child = fork(fileURLToPath(new URL('./helpers/agreement-create-child.mjs', import.meta.url)), [], { execArgv: process.execArgv });
  t.after(() => { if (child.connected) child.kill(); });
  // Each wait ends with the child: a child that stops first fails the test at once, with its exit code.
  const nextMessage = () => new Promise((resolve, reject) => {
    const onExit = (code) => reject(new Error(`child exited with ${code}`));
    child.once('exit', onExit);
    child.once('message', (message) => { child.off('exit', onExit); resolve(message); });
  });
  const ready = nextMessage();
  child.send({ directory: w.directory, journalId: w.journalId, operationId: id, buyerClaim: w.buyer.claim, buyerAddress: w.buyer.address, node: { nonce: w.node.nonce, created: w.node.created } });
  assert.deepEqual(await ready, { phase: 'ready' });
  const before = w.spent(), done = nextMessage();
  child.send('recheck');
  const [, answer] = await Promise.all([w.recheck(id), done]);
  assert.deepEqual(answer, { phase: 'done', status: PENDING, asked: 0, broadcasts: 0 });
  // One of the two can find the wallet lane busy; it then changes nothing, and the CREATE is recorded by the other or by the next re-check.
  await w.recheck(id);
  await foundOnce(w, id, before);
  await nextPurchaseReachesItsGuard(w);
});
