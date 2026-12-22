// A purchase's one claim on its Agreement CREATE, the release of a plan that can never be used, and the readback of a claimed CREATE
// after its purchase closed. The purchase store and the wallet journal are real SQLite files (helpers/agreement-create-world.mjs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { agreementCreateWorld } from './helpers/agreement-create-world.mjs';

const { createPathOf, DemosSr2BridgeError, registerCreatePath } = await import('../src/dacs/demos-sr2-wallet-bridge.mjs');
const { FINISHED_PLAN_STAGES } = await import('../src/dacs/demos-sr2-adapter.mjs');
const { approvalWindowElapsed } = await import('../src/host/purchase-ops.mjs');

const CLAIMED = 'protocol_wallet_anchor_claimed', NOT_ISSUED = 'protocol_wallet_anchor_not_issued', READ_BACK = 'protocol_wallet_anchor_read_back';
const spent = (w) => ({ questions: w.host.questions, requests: w.wallet.requests, broadcasts: w.node.broadcasts });
// What a purchase that never had its CREATE issued leaves: its status, its plan and its intent.
const unused = async (w, id) => { const plan = await w.planOf(id), { status, state: { protocol } } = w.row(id); return { status, stage: plan.stage, reason: plan.retirement?.reason, intent: protocol.walletAnchor, claimed: protocol.walletAnchorClaimed, claims: w.events(id, CLAIMED).length }; };
const RELEASED = { stage: 'retired-unissued', reason: 'purchase-closed', intent: null, claimed: undefined, claims: 0 };
const walletLaneKey = (w) => `sr2/wallet/${JSON.stringify(['testnet', 'f'.repeat(64), w.buyer.address])}`;
// Another holder takes the wallet lane until the returned function is called.
const holdLane = (w) => new Promise((resolve) => { void w.journal.withWalletLock(walletLaneKey(w), () => new Promise((free) => resolve(free))); });
const closedWhile = (status) => (error) => error.code === 'invalid_state' && error.details.status === status;

// A later purchase asks its own question once, anchors once, and passes its payment offer and wallet guard once.
async function laterPurchaseReachesItsGuard(w, label) {
  const id = w.purchase(), before = spent(w);
  w.host.answer = () => true;
  await w.submit(id);
  assert.equal(w.row(id).state.protocol.stage, 'agreement-anchored', `${label}: ${JSON.stringify(w.row(id).state.protocol.attempts)}`);
  assert.deepEqual(await w.reachGuard(id), { offered: 'offered', guard: 'broadcast-accepted', issued: true }, label);
  assert.deepEqual(spent(w), { questions: before.questions + 1, requests: before.requests + 1, broadcasts: before.broadcasts + 1 }, label);
  return id;
}

test('a purchase claims its Agreement CREATE once, after the host said yes and before the handoff is issued', async (t) => {
  const w = agreementCreateWorld(t), id = w.purchase(), seen = [];
  const claimed = () => w.row(id).state.protocol.walletAnchorClaimed;
  let approved;
  w.host.answer = (request) => { approved = request.params[0]; seen.push(['asked', claimed()]); return true; };
  w.onPut = (key, plan) => { if (key.startsWith('sr2/adapter/')) seen.push([plan.stage, claimed()]); };
  await w.submit(id);
  assert.deepEqual(seen.slice(0, 3), [['prepared', undefined], ['asked', undefined], ['handoff-issued', true]]);
  const plan = await w.planOf(id), [claim, ...more] = w.events(id, CLAIMED);
  assert.deepEqual([plan.stage, more], ['verified', []]);
  assert.deepEqual({ ...claim, requestHash: undefined }, { planId: plan.planId, nonce: plan.nonce, nativeAddress: plan.nativeAddress, logicalAddress: plan.logicalAddress, agreementHash: plan.hash, requestHash: undefined });
  assert.match(claim.requestHash, /^[0-9a-f]{64}$/);
  assert.equal(approved.transaction.content.to, claim.nativeAddress);
  w.reopen();
  await w.submit(id);
  assert.deepEqual([spent(w), w.events(id, CLAIMED).length], [{ questions: 1, requests: 1, broadcasts: 1 }, 1], 'a later submission reads the same CREATE back');
});

test('a wallet with no host callback claims its CREATE through the bridge the service builds, and a cancel before the handoff issues nothing', async (t) => {
  const w = agreementCreateWorld(t, { serviceBridge: true }), first = w.purchase(), second = w.purchase(), claims = [];
  w.onPut = async (_key, plan) => { if (plan.stage === 'prepared') await w.cancel(first); };
  await assert.rejects(w.submit(first), closedWhile('cancelled'));
  assert.deepEqual([await unused(w, first), spent(w)], [{ status: 'cancelled', ...RELEASED }, { questions: 0, requests: 0, broadcasts: 0 }]);
  w.onPut = (_key, plan) => { if (plan.stage === 'handoff-issued') claims.push(w.row(second).state.protocol.walletAnchorClaimed); };
  await w.submit(second);
  assert.deepEqual([w.row(second).state.protocol.stage, claims, spent(w)], ['agreement-anchored', [true], { questions: 0, requests: 1, broadcasts: 1 }]);
});

test('a plan changed while the host decides is refused before the claim, and the purchase can ask again', async (t) => {
  const w = agreementCreateWorld(t), id = w.purchase();
  w.host.answer = async () => {
    const [key, plan] = (await w.journal.entries()).find(([name]) => name.startsWith('sr2/adapter/'));
    plan.payload.content.timestamp += 1;
    await w.journal.put(key, plan);
    return true;
  };
  await w.submit(id);
  assert.match(w.row(id).state.protocol.attempts.at(-1).reason, /paid-write-request-changed/);
  assert.deepEqual([(await w.planOf(id)).stage, w.row(id).state.protocol.walletAnchorClaimed, spent(w)], ['prepared', undefined, { questions: 1, requests: 0, broadcasts: 0 }]);
  w.host.answer = () => true;
  await w.submit(id);
  await w.submit(id);
  assert.deepEqual([(await w.planOf(id)).stage, w.events(id, CLAIMED).length, spent(w)], ['verified', 1, { questions: 2, requests: 1, broadcasts: 1 }]);
});

test('a bridge without the claim path is refused before its anchor runs', async (t) => {
  const w = agreementCreateWorld(t), id = w.purchase(), calls = [];
  // It takes the claim as a second argument and ignores it; nothing it returns or declares makes it take part.
  w.bridgeFor = () => ({ anchor: async (input, claim) => { calls.push(['anchor', input, claim]); return { status: 'native-read-visible' }; }, resume: async () => { calls.push('resume'); }, verifyReceipt: async () => 'valid', claims: true });
  await w.submit(id);
  const { protocol } = w.row(id).state;
  assert.deepEqual([calls, protocol.walletAnchor, await w.planOf(id), spent(w)], [[], undefined, undefined, { questions: 0, requests: 0, broadcasts: 0 }]);
  assert.match(protocol.attempts.at(-1).reason, /cannot claim/);
  w.bridgeFor = undefined;
  await w.submit(id);
  assert.equal(w.row(id).state.protocol.stage, 'agreement-anchored');
});

for (const [name, close, status, why] of [
  ['a cancel', (w, id) => w.cancel(id), 'cancelled', 'the purchase is cancelled'],
  ['a saved expiry', (w, id) => { w.passWindow(id); w.ops.transition(id, 'agreement_pending', 'expired', { data: { reason: 'approval window elapsed' } }); }, 'expired', 'the purchase is expired'],
  ['a passed window that nothing has saved', (w, id) => w.passWindow(id), 'expired', 'the approval window has passed'],
  ['a window passed on the service clock alone', (w) => { w.clock.skewMs = 3_600_000; }, 'expired', 'the approval window has passed'],
]) {
  test(`${name} during the question makes a late yes issue nothing, and frees the wallet for the next purchase`, async (t) => {
    const w = agreementCreateWorld(t), first = w.purchase();
    w.host.answer = async () => { await close(w, first); return true; };
    await assert.rejects(w.submit(first), closedWhile(status));
    assert.deepEqual(spent(w), { questions: 1, requests: 0, broadcasts: 0 });
    assert.deepEqual(await unused(w, first), { status, ...RELEASED });
    assert.deepEqual(w.events(first, NOT_ISSUED).map(({ reason }) => reason), ['purchase-closed']);
    assert.equal(w.events(first, 'protocol_agreement').at(-1).reason, `anchor: wallet anchor: create-not-claimed: ${why}; the Agreement CREATE was not issued`);
    w.clock.skewMs = 0;
    await laterPurchaseReachesItsGuard(w, name);
    assert.equal(w.row(first).status, status);
  });
}

for (const [name, close, status, movedNonce] of [
  ['a cancel', (w, id) => w.cancel(id), 'cancelled', false],
  ['a passed window that nothing has saved', (w, id) => w.passWindow(id), 'expired', false],
  ['a cancel after the account nonce moved', (w, id) => { w.node.nonce += 3; return w.cancel(id); }, 'cancelled', true],
]) {
  test(`after a no, ${name} with nothing running lets the next purchase release the unused plan itself, across a restart`, async (t) => {
    const w = agreementCreateWorld(t), first = w.purchase();
    w.host.answer = () => false;
    await w.submit(first);
    assert.deepEqual(await unused(w, first), { status: 'agreement_pending', stage: 'prepared', reason: undefined, intent: null, claimed: undefined, claims: 0 });
    await close(w, first);
    w.reopen();
    const planned = await w.planOf(first);
    assert.equal(planned.stage, 'prepared', 'closing a purchase never touches the wallet journal');
    assert.equal(planned.nonce !== w.node.nonce + 1, movedNonce);
    await laterPurchaseReachesItsGuard(w, name);
    assert.deepEqual(await unused(w, first), { status, ...RELEASED });
    assert.deepEqual([(await w.planOf(first)).nonce, w.events(first, NOT_ISSUED).length], [planned.nonce, 1], 'the plan keeps its identity, and its intent was dropped once, at the no');
  });
}

test('an open purchase keeps its plan after a no: the next purchase stays fenced, and the first asks again and anchors once', async (t) => {
  const w = agreementCreateWorld(t), first = w.purchase(), second = w.purchase();
  w.host.answer = () => false;
  await w.submit(first);
  await w.submit(second);
  assert.match(w.row(second).state.protocol.attempts.at(-1).reason, /wallet-fenced/);
  assert.deepEqual([(await w.planOf(first)).stage, w.row(second).state.protocol.walletAnchor, spent(w).questions], ['prepared', null, 1]);
  w.host.answer = () => true;
  await w.submit(first);
  assert.deepEqual([(await w.planOf(first)).stage, w.events(first, CLAIMED).length, spent(w)], ['verified', 1, { questions: 2, requests: 1, broadcasts: 1 }]);
});

test('a wallet lane held elsewhere is reported as it is: nothing is saved or asked, and the next submission anchors once', async (t) => {
  const w = agreementCreateWorld(t), id = w.purchase(), free = await holdLane(w);
  await w.submit(id);
  const { protocol } = w.row(id).state;
  assert.match(protocol.attempts.at(-1).reason, /journal-busy/);
  assert.deepEqual([protocol.walletAnchor, await w.planOf(id), spent(w).questions], [undefined, undefined, 0]);
  free();
  await w.submit(id);
  assert.deepEqual([w.row(id).state.protocol.stage, spent(w)], ['agreement-anchored', { questions: 1, requests: 1, broadcasts: 1 }]);
});

test('a release that cannot take the wallet lane hides nothing: the purchase still answers that it closed, and the next one finishes the release', async (t) => {
  const w = agreementCreateWorld(t), first = w.purchase();
  let free;
  w.host.answer = async () => { await w.cancel(first); free = await holdLane(w); return false; };
  await assert.rejects(w.submit(first), closedWhile('cancelled'));
  free();
  assert.equal((await w.planOf(first)).stage, 'prepared');
  await laterPurchaseReachesItsGuard(w, 'after the lane is free');
  assert.deepEqual(await unused(w, first), { status: 'cancelled', ...RELEASED });
});

test('a plan whose job belongs to no purchase in this store is never released', async (t) => {
  const w = agreementCreateWorld(t), first = w.purchase(), second = w.purchase();
  w.host.answer = () => false;
  await w.submit(first);
  await w.cancel(first);
  w.db.prepare("UPDATE operations SET job_id = 'TEST-another-job' WHERE id = ?").run(first);
  await w.submit(second);
  assert.match(w.row(second).state.protocol.attempts.at(-1).reason, /wallet-fenced/);
  assert.equal((await w.planOf(first)).stage, 'prepared');
});

test('while the host is stopped nothing is expired or released, and the next purchase releases it once the host runs', async (t) => {
  const w = agreementCreateWorld(t), first = w.purchase();
  w.host.answer = () => { w.passWindow(first); w.stop.on = true; return true; };
  await w.submit(first);
  const { status, stage, claimed } = await unused(w, first);
  assert.deepEqual([status, stage, claimed, spent(w).requests], ['agreement_pending', 'prepared', undefined, 0]);
  w.stop.on = false;
  await laterPurchaseReachesItsGuard(w, 'after the host runs again');
  assert.deepEqual(await unused(w, first), { status: 'expired', ...RELEASED });
});

test('a restart after the plan is retired and before its intent is cleared finishes the cleanup once', async (t) => {
  const w = agreementCreateWorld(t), first = w.purchase();
  // The stopped host leaves the cancelled purchase's plan alone; then the first half of a release is saved in the journal by itself.
  w.host.answer = async () => { await w.cancel(first); w.stop.on = true; return true; };
  await assert.rejects(w.submit(first), closedWhile('cancelled'));
  await createPathOf(w.packagedBridge()).retireUnissued(w.buyer.claim, () => 'purchase-closed');
  assert.deepEqual([(await w.planOf(first)).stage, w.row(first).state.protocol.walletAnchor !== null, w.events(first, NOT_ISSUED)], ['retired-unissued', true, []]);
  w.stop.on = false;
  w.reopen();
  await laterPurchaseReachesItsGuard(w, 'after the restart');
  assert.deepEqual(await unused(w, first), { status: 'cancelled', ...RELEASED });
  assert.equal(w.events(first, NOT_ISSUED).length, 1);
});

test('a restart during the question leaves an unclaimed intent: it is dropped, and the purchase asks again and anchors once', async (t) => {
  const w = agreementCreateWorld(t), id = w.purchase();
  let during;
  w.host.answer = () => { during = w.row(id).state.protocol; return false; };
  await w.submit(id);
  // What the store held while the host was still deciding, as a process that ended there leaves it.
  w.ops.transition(id, 'agreement_pending', 'agreement_pending', { state: { protocol: during }, event: 'TEST-ended-at-the-question' });
  w.reopen();
  assert.deepEqual([during.walletAnchor !== null, during.walletAnchorClaimed, (await w.planOf(id)).stage], [true, undefined, 'prepared']);
  w.host.answer = () => true;
  await w.submit(id);
  assert.deepEqual([w.row(id).state.protocol.walletAnchor, w.events(id, NOT_ISSUED).at(-1).reason, spent(w).questions], [null, 'handoff-not-issued', 1]);
  await w.submit(id);
  assert.deepEqual([(await w.planOf(id)).stage, w.events(id, CLAIMED).length, spent(w)], ['verified', 1, { questions: 2, requests: 1, broadcasts: 1 }]);
});

test('an approval window counts as passed from its exact expiry on, on the later of the two clocks', () => {
  const at = Date.now() + 3_600_000, open = { status: 'agreement_pending', expiresAt: new Date(at).toISOString() };
  assert.deepEqual([at - 1, at].map((service) => approvalWindowElapsed(open, () => service)), [false, true]);
  assert.equal(approvalWindowElapsed({ ...open, expiresAt: new Date(Date.now() - 1).toISOString() }, () => 0), true, 'a slow service clock holds nothing open');
  assert.equal(approvalWindowElapsed({ ...open, status: 'approved' }, () => at), false);
});

test('a claimed CREATE whose handoff was never saved keeps its plan, claim and intent through a cancel and a restart', async (t) => {
  const w = agreementCreateWorld(t), first = w.purchase();
  w.onPut = (_key, plan) => { if (plan.stage === 'handoff-issued') throw new Error('TEST the process stops between the two files'); };
  await w.submit(first);
  w.onPut = undefined;
  await w.cancel(first);
  const claimed = w.row(first).state.protocol;
  assert.deepEqual([(await w.planOf(first)).stage, claimed.walletAnchorClaimed, w.events(first, CLAIMED).length], ['prepared', true, 1]);
  w.reopen();
  const second = w.purchase();
  await w.submit(second);
  assert.match(w.row(second).state.protocol.attempts.at(-1).reason, /wallet-fenced/);
  await w.recheck(first);
  assert.deepEqual([(await w.planOf(first)).stage, w.row(first).state.protocol, w.row(first).status], ['prepared', claimed, 'cancelled']);
  assert.deepEqual([w.events(first, NOT_ISSUED), spent(w)], [[], { questions: 1, requests: 0, broadcasts: 0 }]);
});

test('an open purchase whose claimed handoff was never saved is only read back: it never asks or sends again', async (t) => {
  const w = agreementCreateWorld(t), id = w.purchase();
  w.onPut = (_key, plan) => { if (plan.stage === 'handoff-issued') throw new Error('TEST the process stops between the two files'); };
  await w.submit(id);
  w.onPut = undefined;
  w.reopen();
  // The real path behind a bridge whose resume, which may plan a CREATE, must not run.
  w.bridgeFor = () => registerCreatePath({ resume: () => assert.fail('a claimed CREATE is never resumed') }, createPathOf(w.packagedBridge()));
  await w.submit(id);
  const { status, state: { protocol } } = w.row(id);
  assert.deepEqual([status, protocol.walletAnchorClaimed, protocol.walletAnchor !== null, (await w.planOf(id)).stage], ['agreement_pending', true, true, 'prepared']);
  assert.match(protocol.attempts.at(-1).reason, /handoff-not-issued/);
  assert.deepEqual([w.events(id, NOT_ISSUED), spent(w)], [[], { questions: 1, requests: 0, broadcasts: 0 }]);
});

test('no error that says nothing was issued clears a claimed intent', async (t) => {
  for (const code of ['handoff-not-issued', 'paid-write-permit-required']) {
    const w = agreementCreateWorld(t), id = w.purchase(), real = createPathOf(w.packagedBridge());
    // The real path claims, then its answer is replaced by one that would let an unclaimed purchase ask again.
    const lost = async (input, claim) => { await real.anchor(input, (create) => { claim(create); throw new DemosSr2BridgeError(code, 'TEST answer after the claim'); }); };
    w.bridgeFor = () => registerCreatePath({ resume: () => assert.fail('a claimed CREATE is never resumed') }, { ...real, anchor: lost });
    await w.submit(id);
    const { protocol } = w.row(id).state;
    assert.deepEqual([protocol.walletAnchorClaimed, protocol.walletAnchor !== null, w.events(id, NOT_ISSUED)], [true, true, []], code);
  }
});

test('a claimed CREATE is read back once after its purchase was cancelled and the host restarted, and the wallet is then free', async (t) => {
  const w = agreementCreateWorld(t), first = w.purchase();
  w.wallet.outcome = 'lost';
  w.node.hidden = true;
  await w.submit(first);
  await w.cancel(first);
  w.reopen();
  const fenced = w.purchase();
  await w.submit(fenced);
  assert.match(w.row(fenced).state.protocol.attempts.at(-1).reason, /wallet-fenced/);
  await w.recheck(first);
  assert.deepEqual([w.events(first, READ_BACK), (await w.planOf(first)).stage], [[], 'authorization-issued'], 'an absent read proves nothing and can be repeated');
  w.node.hidden = false;
  w.bridgeFor = () => { throw new Error('TEST the wallet session is closed'); };
  assert.equal((await w.recheck(first)).status, 'cancelled', 'a closed purchase still answers when its bridge cannot be built');
  w.bridgeFor = undefined;
  assert.equal((await w.recheck(first)).status, 'cancelled');
  await w.recheck(first);
  const plan = await w.planOf(first), { status, state: { protocol } } = w.row(first);
  assert.deepEqual([status, plan.stage, w.events(first, READ_BACK)], ['cancelled', 'verified', [{ planId: plan.planId, nativeAddress: plan.nativeAddress, transactionHash: plan.transactionHash }]]);
  assert.deepEqual([protocol.walletAnchorReceipt.transactionRef.value, protocol.agreement, protocol.stage], [plan.transactionHash, undefined, 'agreement-signing'], 'no commitment follows');
  assert.deepEqual(spent(w), { questions: 1, requests: 1, broadcasts: 1 });
  w.wallet.outcome = 'answers';
  await w.submit(fenced);
  assert.deepEqual(await w.reachGuard(fenced), { offered: 'offered', guard: 'broadcast-accepted', issued: true });
});

test('a retired plan can never be issued, adopted or replaced, and only an unissued plan with no wallet record is retired', async (t) => {
  const w = agreementCreateWorld(t), id = w.purchase();
  w.host.answer = () => false;
  await w.submit(id);
  const path = createPathOf(w.packagedBridge()), { payload, ...plan } = await w.planOf(id), key = `sr2/adapter/${plan.planId}`, saved = { payload, ...plan };
  const retire = (reason = 'purchase-closed') => path.retireUnissued(w.buyer.claim, () => reason);
  const input = { logicalAddress: plan.logicalAddress, artifact: plan.artifact, writer: plan.writer, artifactKind: 'Agreement' };
  assert.deepEqual([await retire(null), (await w.planOf(id)).stage], [[], 'prepared']);
  assert.deepEqual(await path.retireUnissued('did:demos:agent:' + 'd'.repeat(64), () => assert.fail('another writer')), []);
  for (const [label, change] of [['issued', { stage: 'handoff-issued' }], ['authorized', { authorizedTransaction: { hash: 'a'.repeat(64) } }], ['another nonce than its address', { nonce: plan.nonce + 1 }]]) {
    await w.journal.put(key, { ...saved, ...change });
    assert.deepEqual(await retire(), [], label);
  }
  await w.journal.put(key, saved);
  const lane = walletLaneKey(w);
  await w.journal.put(lane, { stage: 'broadcast-started', hash: 'a'.repeat(64), nonce: plan.nonce, approved: { logicalAddress: plan.logicalAddress } });
  assert.deepEqual(await retire(), [], 'a wallet record naming the plan');
  await w.journal.put(lane, { stage: 'broadcast-accepted', hash: 'a'.repeat(64), nonce: plan.nonce, approved: { logicalAddress: 'dacs3:agreement:TEST-other' } });
  for (let call = 0; call < 2; call++) assert.deepEqual((await retire()).map(({ planId, stage }) => [planId, stage]), [[plan.planId, 'retired-unissued']]);
  const retired = await w.planOf(id);
  assert.deepEqual(retired, { ...saved, stage: 'retired-unissued', retirement: { reason: 'purchase-closed' } }, 'identity and history are kept');
  w.host.answer = () => assert.fail('a retired plan is never asked about');
  const again = await path.anchor(input, () => assert.fail('a retired plan is never claimed'));
  assert.deepEqual([again.status, await w.planOf(id), spent(w).requests], ['rejected', retired, 0]);
  assert.deepEqual(FINISHED_PLAN_STAGES, ['verified', 'denied-unsigned', 'retired-unissued']);
});
