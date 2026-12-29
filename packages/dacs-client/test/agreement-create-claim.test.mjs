// A purchase's one claim on its Agreement CREATE, the release of a plan that can never be used, and the readback of a claimed CREATE
// after its purchase closed. The purchase store and the wallet journal are real SQLite files (helpers/agreement-create-world.mjs).
import { ordersForReview } from './helpers/order-review.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { inTransaction } from './helpers/sqlite-engine-floor.mjs';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { agreementCreateWorldWithDomain as agreementCreateWorld } from './helpers/agreement-create-world.mjs';

const { walletLane } = await import('../src/wallet/wallet-lane.mjs');
const { createAgreementCreateClaim } = await import('../src/dacs/agreement-create-claim.mjs');
const { createPathOf, DemosSr2BridgeError, registerCreatePath } = await import('../src/dacs/demos-sr2-wallet-bridge.mjs');
const { approvalWindowElapsed } = await import('../src/host/purchase-ops.mjs');
const { agreementRequestHash } = await import('../src/index.mjs');
const { requestFeeCeilingOf } = await import('../src/wallet/signed-write-fees.mjs');

const CLAIMED = 'protocol_wallet_anchor_claimed', NOT_ISSUED = 'protocol_wallet_anchor_not_issued', READ_BACK = 'protocol_wallet_anchor_read_back', REFUSED = 'protocol_wallet_anchor_release_refused';
const spent = (w) => ({ questions: w.host.questions, requests: w.wallet.requests, broadcasts: w.node.broadcasts });
// What a purchase that never had its CREATE issued leaves: its status, its plan and its intent.
const unused = async (w, id) => { const plan = await w.planOf(id), { status, state: { protocol } } = w.row(id); return { status, stage: plan.stage, reason: plan.retirement?.reason, intent: protocol.walletAnchor, claimed: protocol.walletAnchorClaimed, claims: w.events(id, CLAIMED).length }; };
const RELEASED = { stage: 'denied-unsigned', reason: 'purchase-ended-before-handoff', intent: null, claimed: undefined, claims: 0 };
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
  assert.deepEqual({ ...claim, requestHash: undefined }, { planId: plan.planId, nonce: plan.nonce, nativeAddress: plan.nativeAddress, logicalAddress: plan.logicalAddress, agreementHash: plan.hash, requestHash: undefined, feeCeilingOs: '46999999999' });
  assert.match(claim.requestHash, /^[0-9a-f]{64}$/);
  assert.equal(approved.transaction.content.to, claim.nativeAddress);
  w.reopen();
  await w.submit(id);
  assert.deepEqual([spent(w), w.events(id, CLAIMED).length], [{ questions: 1, requests: 1, broadcasts: 1 }, 1], 'a later submission reads the same CREATE back');
});

test('a claim records the fee limit of its purchase, also through a bridge that passes on only the input and the claim', async (t) => {
  const w = agreementCreateWorld(t), id = w.purchase(), asked = [];
  w.host.answer = (request) => { asked.push(request); return true; };
  w.bridgeFor = () => { const real = w.packagedBridge(), path = createPathOf(real); return registerCreatePath({ ...real }, { ...path, anchor: (input, claim) => path.anchor(input, claim) }); };
  await w.submit(id);
  assert.equal(w.row(id).state.protocol.stage, 'agreement-anchored', JSON.stringify(w.row(id).state.protocol.attempts));
  const [request] = asked, claims = w.events(id, CLAIMED);
  assert.deepEqual(claims.map(({ feeCeilingOs, requestHash }) => [feeCeilingOs, requestHash]), [['46999999999', agreementRequestHash(request.params[0])]]);
  assert.equal(requestFeeCeilingOf(request), '46999999999');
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
    await assert.rejects(w.submit(first), (error) => closedWhile(status)(error)
      && error.message === `the purchase was already ${status} when the approval arrived, so nothing was sent`);
    assert.deepEqual(spent(w), { questions: 1, requests: 0, broadcasts: 0 });
    assert.deepEqual(await unused(w, first), { status, ...RELEASED });
    assert.deepEqual(w.events(first, NOT_ISSUED).map(({ reason }) => reason), ['handoff-not-issued']);
    assert.equal(w.events(first, 'protocol_agreement').at(-1).reason, `anchor: wallet anchor: create-not-claimed: ${why}; the Agreement CREATE was not issued`);
    w.clock.skewMs = 0;
    await laterPurchaseReachesItsGuard(w, name);
    assert.equal(w.row(first).status, status);
  });
}

for (const [name, withdrawnAt] of [['a withdrawal', new Date().toISOString()], ['a withdrawal saved as an empty string', '']]) {
  test(`${name} during the question makes a late yes issue nothing; the purchase stays open, and a cancel frees the wallet for the next one`, async (t) => {
    const w = agreementCreateWorld(t), first = w.purchase();
    w.host.answer = () => { w.db.prepare('UPDATE operations SET withdrawn_at = ? WHERE id = ?').run(withdrawnAt, first); return true; };
    await w.submit(first);
    assert.deepEqual(spent(w), { questions: 1, requests: 0, broadcasts: 0 });
    const { status, stage, claimed, claims } = await unused(w, first), { outcome, reason } = w.row(first).state.protocol.attempts.at(-1);
    assert.deepEqual({ status, stage, claimed, claims, outcome }, { status: 'agreement_pending', stage: 'prepared', claimed: undefined, claims: 0, outcome: 'indeterminate' });
    assert.equal(reason, 'anchor: wallet anchor: create-not-claimed: the approval was withdrawn; the Agreement CREATE was not issued');
    await w.cancel(first);
    await laterPurchaseReachesItsGuard(w, name);
    assert.deepEqual(await unused(w, first), { status: 'cancelled', ...RELEASED });
  });
}

const TOO_LATE = "too little time is left for the seller's commitment or the payment: cancel this purchase and prepare a new one";
for (const [name, change] of [
  ['less than eight minutes of the approval left', (w, id) => { w.clock.skewMs = Date.parse(w.row(id).expiresAt) - 480_000 + 1_000 - Date.now(); }],
  ['less than a minute of the seller session key left', (w, id) => { w.db.prepare("UPDATE operations SET state = json_set(state, '$.protocol.sessionCommandCapability.expiresAt', ?) WHERE id = ?").run(Date.now() + 59_000, id); }],
]) {
  test(`${name} during the question makes a late yes issue nothing; the purchase stays open, and a cancel frees the wallet for the next one`, async (t) => {
    const w = agreementCreateWorld(t), first = w.purchase();
    w.host.answer = () => { change(w, first); return true; };
    await w.submit(first);
    assert.deepEqual(spent(w), { questions: 1, requests: 0, broadcasts: 0 });
    const { status, claimed, claims } = await unused(w, first);
    assert.deepEqual({ status, claimed, claims }, { status: 'agreement_pending', claimed: undefined, claims: 0 });
    assert.equal(w.row(first).state.protocol.attempts.at(-1).reason, `anchor: wallet anchor: create-not-claimed: ${TOO_LATE}; the Agreement CREATE was not issued`);
    // The next check drops the unused intent; the one after it sees that it is too late before it plans a CREATE, so the host is asked nothing.
    for (let check = 0; check < 2; check++) await w.submit(first);
    assert.deepEqual([spent(w), w.row(first).state.protocol.attempts.at(-1).reason], [{ questions: 1, requests: 0, broadcasts: 0 }, `anchor: ${TOO_LATE}; nothing was sent`]);
    w.clock.skewMs = 0;
    await w.cancel(first);
    await laterPurchaseReachesItsGuard(w, name);
  });
}

for (const [answer, name, status] of [[true, 'yes', 'cancelled'], [true, 'yes', 'expired'], [false, 'no', 'cancelled'], [false, 'no', 'expired']]) {
  test(`a late ${name} on a purchase that is ${status} and claimed its CREATE before is not told that nothing was sent`, async (t) => {
    const w = agreementCreateWorld(t), id = w.purchase();
    w.host.answer = async () => {
      const { status: open, state: { protocol } } = w.row(id);
      w.ops.transition(id, open, open, { state: { protocol: { ...protocol, walletAnchorClaimed: true } }, event: CLAIMED, data: {} });
      w.ops.transition(id, open, status, { data: { reason: 'closed while the host was deciding' } });
      return answer;
    };
    await assert.rejects(w.submit(id), (error) => error.code === 'invalid_state' && !error.message.includes('nothing was sent'));
    assert.equal(w.row(id).status, status);
    assert.deepEqual(spent(w), { questions: 1, requests: 0, broadcasts: 0 });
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

test('a cancelled plan is released once a later submission proves the handoff was never issued', async (t) => {
  const w = agreementCreateWorld(t), first = await cancelledWithItsPlan(w), second = w.purchase();
  const plan = await w.planOf(first), saves = countRetirements(w), before = spent(w);
  const refused = [{ planId: plan.planId, code: 'agreement_handoff_unproven' }];
  w.rows = (rows) => rows.map(([key, value]) => [key, key === `sr2/adapter/${plan.planId}` ? { ...value, handoffMark: null } : value]);
  await w.submit(second);
  assert.deepEqual([w.events(first, REFUSED), saves, spent(w)], [refused, [], before]);
  w.rows = null;
  w.reopen();
  assert.deepEqual(await w.planOf(first), plan);
  w.host.answer = () => false;
  await w.submit(second);
  assert.deepEqual(await unused(w, first), { status: 'cancelled', ...RELEASED });
  assert.deepEqual([w.events(first, REFUSED), saves], [refused, [plan.planId]]);
  assert.deepEqual([w.wallet.requests, w.node.broadcasts], [before.requests, before.broadcasts]);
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

// The first purchase is cancelled while its host decides, and the host stops, so its unsent plan and its intent both stay.
async function cancelledWithItsPlan(w) {
  const id = w.purchase();
  w.host.answer = async () => { await w.cancel(id); w.stop.on = true; return true; };
  await assert.rejects(w.submit(id), closedWhile('cancelled'));
  w.stop.on = false;
  w.host.answer = () => true;
  const { stage, intent } = await unused(w, id);
  assert.deepEqual([stage, intent !== null, w.events(id, NOT_ISSUED)], ['prepared', true, []]);
  return id;
}
// Counts the saves that end a plan.
const countRetirements = (w) => { const seen = []; w.onPut = (_key, plan) => { if (plan.stage === 'denied-unsigned') seen.push(plan.planId); }; return seen; };

test('a restart after the intent is cleared and before the plan is retired finishes the release once', async (t) => {
  const w = agreementCreateWorld(t), first = await cancelledWithItsPlan(w), second = w.purchase();
  w.onPut = (_key, plan) => { if (plan.stage === 'denied-unsigned') throw new Error('TEST the process stops between the two files'); };
  await w.submit(second);
  assert.deepEqual([(await w.planOf(first)).stage, w.row(first).state.protocol.walletAnchor, w.events(first, NOT_ISSUED).length, w.events(first, REFUSED)], ['prepared', null, 1, []]);
  assert.deepEqual([w.row(second).state.protocol.walletAnchor, spent(w).questions], [undefined, 1], 'the next purchase saved and asked nothing');
  w.onPut = undefined;
  w.reopen();
  await laterPurchaseReachesItsGuard(w, 'after the restart');
  assert.deepEqual(await unused(w, first), { status: 'cancelled', ...RELEASED });
  assert.equal(w.events(first, NOT_ISSUED).length, 1);
});

test('a plan released by the host or by the next purchase is seen as released by the other', async (t) => {
  for (const hostFirst of [true, false]) {
    const w = agreementCreateWorld(t), first = await cancelledWithItsPlan(w), saves = countRetirements(w);
    if (hostFirst) assert.deepEqual(await w.retire(first), { retired: true });
    await laterPurchaseReachesItsGuard(w, `host first: ${hostFirst}`);
    const released = w.row(first);
    assert.deepEqual(await w.retire(first), { retired: true });
    assert.deepEqual([await unused(w, first), w.events(first, NOT_ISSUED).length, saves.length, w.row(first)], [{ status: 'cancelled', ...RELEASED }, 1, 1, released]);
  }
});

test('the host and the next purchase releasing one plan at the same time release it once', async (t) => {
  const w = agreementCreateWorld(t), first = await cancelledWithItsPlan(w), second = w.purchase(), saves = countRetirements(w);
  const [answer] = await Promise.all([w.retire(first), w.submit(second)]);
  assert.deepEqual([answer, saves.length, w.events(first, NOT_ISSUED).length, w.events(first, REFUSED)], [{ retired: true }, 1, 1, []]);
  assert.deepEqual(await unused(w, first), { status: 'cancelled', ...RELEASED });
  assert.equal(w.row(second).state.protocol.stage, 'agreement-anchored', JSON.stringify(w.row(second).state.protocol.attempts));
});

for (const [name, change, code, listed] of [
  ['issued', (plan) => ({ ...plan, stage: 'handoff-issued' }), 'agreement_handoff_issued', false],
  ['of an unknown stage', (plan) => ({ ...plan, stage: 'TEST-unknown' }), 'agreement_handoff_unproven', false],
  ['prepared with an authorized transaction', (plan) => ({ ...plan, authorizedTransaction: { hash: 'a'.repeat(64) } }), 'agreement_handoff_issued', true],
  ['prepared by a version without the handoff mark', (plan) => Object.fromEntries(Object.entries(plan).filter(([key]) => key !== 'handoffMark')), 'agreement_handoff_unproven', true],
  ['named by a wallet record', null, 'agreement_signed_record_present', true],
]) {
  test(`a closed purchase's plan ${name} keeps the wallet, for the host and for the next purchase${listed ? ', whose refusal is saved once across repeated checks' : ''}`, async (t) => {
    const w = agreementCreateWorld(t), first = await cancelledWithItsPlan(w), second = w.purchase(), plan = await w.planOf(first);
    if (change) await w.journal.put(`sr2/adapter/${plan.planId}`, change(plan));
    else await w.journal.put(walletLaneKey(w), { stage: 'broadcast-started', hash: 'a'.repeat(64), nonce: plan.nonce, approved: { logicalAddress: plan.logicalAddress } });
    const kept = await w.planOf(first), saves = countRetirements(w), questions = spent(w).questions;
    await w.submit(second);
    const refused = w.row(first);
    await w.submit(second);
    assert.match(w.row(second).state.protocol.attempts.at(-1).reason, /wallet-fenced/);
    assert.deepEqual(w.events(first, REFUSED), listed ? [{ planId: plan.planId, code }] : []);
    assert.deepEqual(w.row(first), refused, 'the second submission changed nothing');
    await assert.rejects(w.retire(first), { code });
    assert.deepEqual([await w.planOf(first), saves, w.events(first, NOT_ISSUED), spent(w).questions], [kept, [], [], questions]);
    assert.notEqual(w.row(first).state.protocol.walletAnchor, null);
  });
}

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

for (const codes of [[], ['invalid_state'], ['agreement_handoff_unproven'], ['invalid_state', 'agreement_handoff_issued']]) {
  test(`changed terms and automatic retirement after restart with ${codes.join(' and ') || 'no saved refusal'}`, async t => {
    const w = agreementCreateWorld(t), id = w.purchase();
    w.onPut = (_key, plan) => { if (plan.stage === 'handoff-issued') throw new Error('TEST stop before handoff'); };
    await w.submit(id);
    w.onPut = undefined;
    const plan = await w.planOf(id);
    w.ops.transition(id, 'agreement_pending', 'terms_changed');
    for (const code of codes) w.ops.transition(id, 'terms_changed', 'terms_changed', { event: REFUSED, data: { planId: plan.planId, code } });
    w.reopen();
    const next = w.purchase(), held = codes.some(code => code !== 'invalid_state');
    await w.submit(next);
    if (held) await w.submit(next);
    assert.deepEqual(w.events(id, REFUSED).map(row => row.code), codes);
    assert.equal(w.row(id).status, 'terms_changed');
    assert.equal((await w.planOf(id)).stage, held ? 'prepared' : 'denied-unsigned');
    assert.equal(w.events(id, NOT_ISSUED).length, held ? 0 : 1);
    assert.equal(w.node.broadcasts, held ? 0 : 1);
  });
}

test('the next purchase checks a changed-terms plan once and keeps a signed record held', async t => {
  const w = agreementCreateWorld(t), id = w.purchase();
  w.host.answer = () => false;
  await w.submit(id);
  const plan = await w.planOf(id);
  w.ops.transition(id, 'agreement_pending', 'terms_changed', { event: REFUSED, data: { planId: plan.planId, code: 'invalid_state' } });
  await w.journal.put(walletLaneKey(w), { stage: 'broadcast-started', nonce: plan.nonce, approved: { logicalAddress: plan.logicalAddress } });
  w.reopen();
  const next = w.purchase();
  await w.submit(next);
  await w.submit(next);
  assert.deepEqual(w.events(id, REFUSED).map(row => row.code), ['invalid_state', 'agreement_signed_record_present']);
  assert.deepEqual(await w.planOf(id), plan);
  assert.equal(w.node.broadcasts, 0);
});

test('a claimed CREATE whose handoff was never saved releases its prepared plan once closed, and keeps its claim', async (t) => {
  const w = agreementCreateWorld(t), first = w.purchase();
  w.onPut = (_key, plan) => { if (plan.stage === 'handoff-issued') throw new Error('TEST the process stops between the two files'); };
  await w.submit(first);
  w.onPut = undefined;
  await w.cancel(first);
  const claimed = w.row(first).state.protocol;
  assert.deepEqual([(await w.planOf(first)).stage, claimed.walletAnchorClaimed, w.events(first, CLAIMED).length], ['prepared', true, 1]);
  w.reopen();
  await laterPurchaseReachesItsGuard(w, 'after claimed prepared plan closes');
  assert.deepEqual(await unused(w, first), { status: 'cancelled', stage: 'denied-unsigned', reason: 'purchase-ended-before-handoff', intent: null, claimed: true, claims: 1 });
  assert.deepEqual([w.events(first, NOT_ISSUED).map(({ reason }) => reason), w.events(first, REFUSED)], [['handoff-not-issued'], []]);
  const released = w.row(first);
  await w.recheck(first);
  assert.deepEqual([(await w.planOf(first)).stage, w.row(first)], ['denied-unsigned', released]);
  assert.deepEqual(await w.retire(first), { retired: true });
});

test('a claimed CREATE whose handoff was never saved releases its prepared plan after approval expiry, and the next purchase anchors', async (t) => {
  const w = agreementCreateWorld(t), first = w.purchase();
  w.onPut = (_key, plan) => { if (plan.stage === 'handoff-issued') throw new Error('TEST the process stops between the two files'); };
  await w.submit(first);
  w.onPut = undefined;
  assert.deepEqual([(await w.planOf(first)).stage, w.row(first).state.protocol.walletAnchorClaimed, w.events(first, CLAIMED).length], ['prepared', true, 1]);
  w.passWindow(first);
  w.reopen();
  await laterPurchaseReachesItsGuard(w, 'after claimed prepared plan expires');
  assert.deepEqual(await unused(w, first), { status: 'expired', stage: 'denied-unsigned', reason: 'purchase-ended-before-handoff', intent: null, claimed: true, claims: 1 });
  assert.deepEqual([w.events(first, NOT_ISSUED).map(({ reason }) => reason), w.events(first, REFUSED)], [['handoff-not-issued'], []]);
});

test('a claimed CREATE whose handoff was already written keeps the wallet after cancel and restart', async (t) => {
  const w = agreementCreateWorld(t), first = w.purchase();
  w.onPut = (key) => { if (key === walletLaneKey(w)) throw new Error('TEST the process stops after handoff-issued'); };
  await w.submit(first);
  w.onPut = undefined;
  assert.deepEqual([(await w.planOf(first)).stage, w.row(first).state.protocol.walletAnchorClaimed, w.events(first, CLAIMED).length], ['handoff-issued', true, 1]);
  await w.cancel(first);
  w.reopen();
  const second = w.purchase();
  await w.submit(second);
  assert.match(w.row(second).state.protocol.attempts.at(-1).reason, /wallet-fenced/);
  assert.deepEqual([(await w.planOf(first)).stage, w.row(first).state.protocol.walletAnchor !== null, w.events(first, NOT_ISSUED)], ['handoff-issued', true, []]);
  await assert.rejects(w.retire(first), { code: 'agreement_handoff_issued' });
});

test('a closed purchase whose claim names another planId releases nothing', async (t) => {
  const w = agreementCreateWorld(t), first = w.purchase();
  w.onPut = (_key, plan) => { if (plan.stage === 'handoff-issued') throw new Error('TEST the process stops between the two files'); };
  await w.submit(first);
  w.onPut = undefined;
  await w.cancel(first);
  const event = w.db.prepare('SELECT seq, data FROM operation_events WHERE operation_id = ? AND type = ?').get(first, CLAIMED);
  const altered = { ...JSON.parse(event.data), planId: '0'.repeat(64) };
  w.db.prepare('UPDATE operation_events SET data = ? WHERE operation_id = ? AND seq = ?').run(JSON.stringify(altered), first, event.seq);
  const second = w.purchase();
  await w.submit(second);
  assert.match(w.row(second).state.protocol.attempts.at(-1).reason, /wallet-fenced/);
  assert.deepEqual([(await w.planOf(first)).stage, w.row(first).state.protocol.walletAnchor !== null, w.events(first, NOT_ISSUED)], ['prepared', true, []]);
});

for (const [name, failBeforeHandoff] of [['stops before handoff-issued', true], ['writes handoff-issued', false]]) {
  test(`two processes at once: one claims while another cancels and releases (${name})`, async (t) => {
    const w = agreementCreateWorld(t), first = w.purchase();
    const child = fork(fileURLToPath(new URL('./helpers/agreement-create-child.mjs', import.meta.url)), [], { execArgv: process.execArgv });
    t.after(() => { if (child.connected) child.kill(); });
    const nextMessage = () => new Promise((resolve, reject) => {
      const onExit = (code) => reject(new Error(`child exited with ${code}`));
      child.once('exit', onExit);
      child.once('message', (msg) => { child.off('exit', onExit); resolve(msg); });
    });
    const ready = nextMessage();
    child.send({ directory: w.directory, journalId: w.journalId, operationId: first, buyerClaim: w.buyer.claim, buyerAddress: w.buyer.address });
    assert.deepEqual(await ready, { phase: 'ready' });
    let releaseParent, reachedHandoff;
    const paused = new Promise((resolve) => { reachedHandoff = resolve; });
    const resume = new Promise((resolve) => { releaseParent = resolve; });
    w.onPut = async (key, plan) => {
      if (plan.stage === 'handoff-issued') {
        reachedHandoff();
        await resume;
        if (failBeforeHandoff) throw new Error('TEST the claiming process stops before handoff-issued');
      }
      if (!failBeforeHandoff && key === walletLaneKey(w)) throw new Error('TEST stop after handoff-issued');
    };
    const submitting = w.submit(first).catch((error) => error);
    await paused;
    const cancelled = nextMessage();
    child.send('cancel-and-release');
    assert.deepEqual(await cancelled, { phase: 'cancelled' });
    const childDone = nextMessage();
    // Give the second process time to block on the wallet lane lock before the claiming process finishes or stops.
    await new Promise((resolve) => setTimeout(resolve, 150));
    releaseParent();
    const [, result] = await Promise.all([submitting, childDone]);
    w.onPut = undefined;
    if (failBeforeHandoff) {
      assert.deepEqual(result, { phase: 'done', status: 'cancelled', stage: 'denied-unsigned', reason: 'purchase-ended-before-handoff', intent: null, claimed: true });
      await laterPurchaseReachesItsGuard(w, 'after concurrent second process released prepared plan');
    } else {
      assert.deepEqual({ phase: result.phase, status: result.status, stage: result.stage, reason: result.reason, claimed: result.claimed },
        { phase: 'done', status: 'cancelled', stage: 'handoff-issued', reason: undefined, claimed: true });
      assert.notEqual(result.intent, null);
      const second = w.purchase();
      await w.submit(second);
      assert.match(w.row(second).state.protocol.attempts.at(-1).reason, /wallet-fenced/);
    }
  });
}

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

test('a released plan keeps its identity and can never be asked about, claimed or replaced', async (t) => {
  const w = agreementCreateWorld(t), first = await cancelledWithItsPlan(w), saved = await w.planOf(first), before = spent(w);
  await w.retire(first);
  const released = await w.planOf(first);
  assert.deepEqual(released, { ...saved, stage: 'denied-unsigned', retirement: { reason: 'purchase-ended-before-handoff' } });
  w.host.answer = () => assert.fail('a released plan is never asked about');
  const input = { logicalAddress: saved.logicalAddress, artifact: saved.artifact, writer: saved.writer, artifactKind: 'Agreement' };
  const again = await createPathOf(w.packagedBridge()).anchor(input, () => assert.fail('a released plan is never claimed'));
  assert.deepEqual([again.status, await w.planOf(first), spent(w)], ['rejected', released, before]);
});

for (const [name, engage, lift] of [
  ['host stop', (w) => { w.stop.on = true; }, (w) => { w.stop.on = false; }],
  ['purchase hold', (w) => { w.setAdmission('held'); }, (w) => { w.setAdmission('testnet-tp1'); }],
  ['throwing stop check', (w) => { Object.defineProperty(w.stop, 'on', { get() { throw new Error('TEST stop failed'); }, configurable: true }); }, (w) => { Object.defineProperty(w.stop, 'on', { value: false, writable: true, configurable: true }); }],
  ['non-boolean stop check', (w) => { w.stop.on = 'not-a-boolean'; }, (w) => { w.stop.on = false; }],
]) {
  test(`a ${name} started inside the host approval answer refuses the claim, issues nothing, and finishes once lifted`, async (t) => {
    const w = agreementCreateWorld(t), id = w.purchase();
    w.host.answer = () => { engage(w); return true; };
    await w.submit(id);
    assert.deepEqual([w.events(id, CLAIMED), w.row(id).state.protocol.walletAnchorClaimed, (await w.planOf(id)).stage, spent(w)], [[], undefined, 'prepared', { questions: 1, requests: 0, broadcasts: 0 }]);
    assert.match(w.row(id).state.protocol.attempts.at(-1).reason, /create-not-claimed/);
    lift(w);
    w.host.answer = () => true;
    await w.submit(id);
    await w.submit(id);
    assert.deepEqual([w.row(id).state.protocol.stage, (await w.planOf(id)).stage, w.events(id, CLAIMED).length, spent(w)], ['agreement-anchored', 'verified', 1, { questions: 2, requests: 1, broadcasts: 1 }]);
  });
}

test('a purchase suspension saved inside the host approval answer refuses the claim, issues nothing, and finishes after resume', async (t) => {
  const w = agreementCreateWorld(t), id = w.purchase();
  w.host.answer = () => { w.suspend(id, 'seller_stopped'); return true; };
  await w.submit(id);
  const suspension = w.row(id).state.protocol.sellerSuspension;
  assert.equal(suspension?.cause, 'seller_stopped');
  assert.deepEqual([w.events(id, CLAIMED), w.row(id).state.protocol.walletAnchorClaimed, (await w.planOf(id)).stage, spent(w)], [[], undefined, 'prepared', { questions: 1, requests: 0, broadcasts: 0 }]);
  assert.match(w.row(id).state.protocol.attempts.at(-1).reason, /create-not-claimed/);
  w.host.answer = () => true;
  await w.recheck(id, { resumeSuspensionId: suspension.id });
  await w.submit(id);
  assert.deepEqual([w.row(id).state.protocol.sellerSuspension, w.row(id).state.protocol.stage, (await w.planOf(id)).stage, w.events(id, CLAIMED).length, spent(w)], [undefined, 'agreement-anchored', 'verified', 1, { questions: 2, requests: 1, broadcasts: 1 }]);
});

test('a stop started while releaseUnusedPlans waits for the purchase Agreement lock leaves the plan untouched, and finishes once lifted', async (t) => {
  const w = agreementCreateWorld(t), first = await cancelledWithItsPlan(w), second = w.purchase();
  const lockKey = `plugin/agreement/${first}`;
  const free = await new Promise((resolve) => { void w.journal.withWalletLock(lockKey, () => new Promise((done) => resolve(done))); });
  w.onLock = (key) => { if (key === lockKey) { w.onLock = undefined; w.stop.on = true; free(); } };
  const before = spent(w);
  await w.submit(second);
  assert.deepEqual([(await w.planOf(first)).stage, w.row(first).state.protocol.walletAnchor !== null, w.events(first, NOT_ISSUED), w.events(first, REFUSED)], ['prepared', true, [], []]);
  assert.deepEqual([w.row(second).state.protocol.walletAnchor, w.events(second, CLAIMED), spent(w)], [undefined, [], before]);
  w.stop.on = false;
  await w.submit(second);
  assert.deepEqual([w.row(second).state.protocol.stage, w.events(second, CLAIMED).length, spent(w)], ['agreement-anchored', 1, { questions: before.questions + 1, requests: before.requests + 1, broadcasts: before.broadcasts + 1 }]);
  assert.deepEqual(await unused(w, first), { status: 'cancelled', ...RELEASED });
});

test('a stop started while retire waits for the wallet lane lock refuses without changing the plan, and finishes once lifted', async (t) => {
  const w = agreementCreateWorld(t), first = await cancelledWithItsPlan(w), before = spent(w);
  const free = await holdLane(w);
  w.onLock = (key) => { if (key === walletLaneKey(w)) { w.onLock = undefined; w.stop.on = true; free(); } };
  await assert.rejects(w.retire(first), { code: 'writes_stopped' });
  assert.deepEqual([(await w.planOf(first)).stage, w.row(first).state.protocol.walletAnchor !== null, w.events(first, NOT_ISSUED), w.events(first, CLAIMED), spent(w)], ['prepared', true, [], [], before]);
  w.stop.on = false;
  await laterPurchaseReachesItsGuard(w, 'after wallet-lane stop lifted');
  assert.deepEqual(await unused(w, first), { status: 'cancelled', ...RELEASED });
});

test('a throwing or non-boolean isStopped callback refuses both claim and releaseUnusedPlans', async () => {
  for (const bad of [() => { throw new Error('TEST stop blew up'); }, () => undefined, () => 'false', () => Promise.resolve(false)]) {
    let plannedCalls = 0, retireCalls = 0, transitioned = 0;
    const api = createAgreementCreateClaim({
      db: {}, ops: { get: () => ({ id: 'pur_1', status: 'agreement_pending', expiresAt: new Date(Date.now() + 60_000).toISOString(), state: { protocol: { walletAnchor: { jobId: 'j', writer: 'w', logicalAddress: 'a', receiptContentHash: 'h', artifact: {} } } } }), history: () => [], transition: () => { transitioned += 1; } },
      transaction: (_db, work) => work(), now: () => Date.now(), pins: { network: 'testnet', chainIdentity: 'f'.repeat(64) }, isStopped: bad,
      isEnded: () => true, sameProgress: () => true, nextProgress: () => ({}), bridgeFor: () => null,
      preparedPlans: async () => { plannedCalls += 1; return []; }, retire: async () => { retireCalls += 1; },
    });
    assert.throws(() => api.claim({ id: 'pur_1', accountId: 'a' }, { planId: 'p', nonce: 1, nativeAddress: 'stor-0', requestHash: '0'.repeat(64), scope: {} }),
      (error) => error instanceof DemosSr2BridgeError && error.code === 'create-not-claimed');
    await api.releaseUnusedPlans('writer', 'pur_1');
    assert.deepEqual([plannedCalls, retireCalls, transitioned], [0, 0, 0]);
  }
});

function earlierOrder(w, status = 'settled_verified') {
  const id = w.purchase();
  w.ops.transition(id, 'agreement_pending', status);
  return id;
}

for (const unreadable of [false, true]) {
  test(`the Agreement anchor returns the ${unreadable ? 'store' : 'order list'} refusal before retaining a CREATE`, async t => {
    const w = agreementCreateWorld(t), id = w.purchase();
    const flow = globalThis[Symbol.for('TEST-wallet-protocol-flow')], exchange = flow.exchange;
    let earlier, caught;
    flow.exchange = async input => {
      earlier = earlierOrder(w);
      if (unreadable) w.db.prepare("UPDATE operations SET state = '{' WHERE id = ?").run(earlier);
      try { return await exchange(input); }
      catch (error) {
        caught = error;
        return { disposition: 'indeterminate', stage: 'agreement-anchor', reason: 'ambiguous' };
      }
    };
    await assert.rejects(w.submit(id), error => {
      assert.equal(error, caught);
      assert.equal(error.code, unreadable ? 'open_paid_order_unknown' : 'open_paid_order');
      if (!unreadable) assert.deepEqual(error.details.openPaidOrders.map(order => order.operationId), [earlier]);
      return true;
    });
    assert.equal(w.row(id).state.protocol.walletAnchor, undefined);
    assert.deepEqual(spent(w), { questions: 0, requests: 0, broadcasts: 0 });
  });
}

const refusesOrders = (promise, id, code = 'open_paid_order') => assert.rejects(promise, error => {
  assert.equal(error.code, code);
  assert.deepEqual(error.details.openPaidOrders.map(order => order.operationId), [id]);
  return true;
});

function paymentNumber(w, id, nonceFence) {
  w.coordinates.save({ operationId: id, kind: 'dem-transfer', network: 'testnet', from: w.buyer.address,
    nonceFence, expectedNonce: nonceFence + 1, target: w.seller.address, amountOs: '1000000000', payload: {} });
}

function pendingPayment(w, nonceFence = 6) {
  const id = earlierOrder(w, 'payment_handoff');
  paymentNumber(w, id, nonceFence);
  return id;
}

test('Agreement submission reviews the current orders before the exchange', async t => {
  const w = agreementCreateWorld(t), id = w.purchase(), paid = earlierOrder(w);
  const exchange = t.mock.method(globalThis[Symbol.for('TEST-wallet-protocol-flow')], 'exchange');
  await refusesOrders(w.submit(id), paid);
  assert.equal(exchange.mock.callCount(), 0);
  assert.equal(w.row(id).state.protocol.walletAnchor, undefined);
  assert.deepEqual(spent(w), { questions: 0, requests: 0, broadcasts: 0 });
});

test('the native wallet refusal includes the outstanding payment', async t => {
  const w = agreementCreateWorld(t), id = w.purchase(), pending = pendingPayment(w);
  await refusesOrders(w.submit(id), pending, 'unresolved_payment');
  assert.deepEqual(spent(w), { questions: 0, requests: 0, broadcasts: 0 });
});

test('an order appearing after CREATE holds the one-time wallet guard', async t => {
  const w = agreementCreateWorld(t), id = w.purchase();
  await w.submit(id);
  const paid = earlierOrder(w), before = spent(w);
  await refusesOrders(w.reachGuard(id), paid);
  assert.equal(w.row(id).status, 'payment_handoff');
  assert.equal(w.row(id).state.protocol.nativePaymentLaneIssued, undefined);
  assert.deepEqual(spent(w), before);
});

test('native wallet readiness keeps its refusal when the outstanding order cannot be read', async t => {
  const w = agreementCreateWorld(t), id = w.purchase(), pending = pendingPayment(w);
  w.db.prepare("UPDATE operations SET state = '{' WHERE id = ?").run(pending);
  await assert.rejects(w.submit(id), error => {
    assert.equal(error.code, 'unresolved_payment');
    assert.equal(error.cause.code, 'open_paid_order_unknown');
    return true;
  });
  assert.deepEqual(spent(w), { questions: 0, requests: 0, broadcasts: 0 });
});

test('a retained CREATE uses stage checks and readback with an unreadable order list', async t => {
  const w = agreementCreateWorld(t), id = w.purchase();
  await w.submit(id);
  const saved = w.row(id).state.protocol, before = spent(w);
  assert.equal(saved.stage, 'agreement-anchored');
  assert.ok(saved.walletAnchor);
  const paid = earlierOrder(w);
  w.db.prepare("UPDATE operations SET state = '{' WHERE id = ?").run(paid);
  w.reopen();
  await assert.rejects(w.protocol.submitAgreement(w.row(id), { agreementSignature: saved.signatures.agreement }), { code: 'invalid_state' });
  await w.submit(id);
  assert.deepEqual(w.row(id).state.protocol.walletAnchor, saved.walletAnchor);
  assert.deepEqual(spent(w), before);
});

for (const read of ['matching', 'different', 'unreadable']) {
  test(`the wallet guard requires review of a cancelled payment with a ${read} account number`, async t => {
    const w = agreementCreateWorld(t), id = w.purchase();
    await w.submit(id);
    const before = spent(w), fence = w.node.nonce;
    const older = pendingPayment(w, fence);
    w.ops.transition(older, 'payment_handoff', 'cancelled', { data: { nonceFence: fence } });
    paymentNumber(w, id, fence);
    if (read === 'different') w.options.chain.getAddressNonce = () => fence + 1;
    if (read === 'unreadable') w.options.chain.getAddressNonce = () => { throw new Error('TEST-unreadable'); };
    await refusesOrders(w.reachGuard(id), older);
    assert.equal(w.row(id).state.protocol.nativePaymentLaneIssued, undefined);
    assert.equal(w.row(older).status, 'cancelled');
    assert.deepEqual(spent(w), before);
  });
}

test('a cancelled payment stays visible after Agreement readback', async t => {
  const w = agreementCreateWorld(t), id = w.purchase(), fence = w.node.nonce;
  const old = pendingPayment(w, fence);
  w.ops.transition(old, 'payment_handoff', 'cancelled', { data: { nonceFence: fence } });
  const request = { operationId: id, token: w.ops.handoffTokenFor(id), operationIds: [old] };
  await w.service.acknowledgePaidOrders(request, ordersForReview(w, id));
  await w.submit(id);
  w.reopen();
  const saved = w.row(id).state.protocol, receipt = saved.agreement.anchorReceipt;
  assert.equal(receipt.nonce, String(fence + 1));
  const review = () => w.service.acknowledgePaidOrders(request, ordersForReview(w, id));
  assert.equal((await review()).operation.state.acknowledgedPaidOrders[0].operationId, old);
  const before = spent(w);
  for (const change of [{ nonce: String(fence + 2) }, { writer: w.seller.claim }, { state: 'pending' }, { evidence: null }]) {
    const protocol = { ...saved, agreement: { ...saved.agreement, anchorReceipt: { ...receipt, ...change } } };
    w.ops.transition(id, 'agreement_pending', 'agreement_pending', { state: { protocol } });
    assert.equal((await review()).operation.state.acknowledgedPaidOrders[0].operationId, old);
  }
  assert.equal(w.row(old).status, 'cancelled');
  assert.deepEqual(spent(w), before);
});

test('the native offer and guard name the unresolved order before issuing a guard', async t => {
  const w = agreementCreateWorld(t), id = w.purchase();
  await w.submit(id);
  const pending = pendingPayment(w), before = spent(w);
  await refusesOrders(w.reachGuard(id), pending, 'unresolved_payment');
  assert.equal(w.row(id).status, 'approved');
  w.ops.transition(id, 'approved', 'payment_handoff');
  const key = walletLane({ network: w.row(id).terms.network, chainIdentity: w.row(id).terms.domain.chainIdentity, address: w.buyer.address });
  await refusesOrders(w.protocol.readNativePaymentLane(w.row(id), key), pending, 'unresolved_payment');
  assert.equal(w.row(id).state.protocol.nativePaymentLaneIssued, undefined);
  assert.deepEqual(spent(w), before);
});

test('the public factory checks the claim hook in passive and held compositions without calling it', async () => {
  const { createProtocolPurchases, createSqlitePurchaseStore } = await import('../src/index.mjs');
  const { offlineBinding } = await import('./helpers/approval-reader.mjs');
  const options = { store: createSqlitePurchaseStore(), admission: { binding: offlineBinding, currentLocal: () => ({}) } };
  let calls = 0;
  for (const mode of [{ passiveOnly: true }, { feeCeilingOs: '1000', chain: { getTransactionFees: async () => 1n } }]) {
    const build = onAgreementCreateClaimed => createProtocolPurchases({ ...options, ...mode, onAgreementCreateClaimed });
    for (const bad of [false, null, {}]) assert.throws(() => build(bad), { name: 'TypeError', message: /onAgreementCreateClaimed/ });
    const protocol = build(() => { calls += 1; });
    if (mode.passiveOnly) assert.equal(protocol.submitAgreement, undefined);
    else await assert.rejects(protocol.submitAgreement({}), { code: 'profile_not_admitted' });
  }
  assert.equal(calls, 0);
});

for (const permit of [true, false]) for (const limited of [true, false]) {
  test(`the claim hook gets the exact frozen wallet request ${permit ? 'with' : 'without'} a permit and ${limited ? 'with' : 'without'} a limit`, async (t) => {
    const seen = [], onAgreementCreateClaimed = input => { seen.push(input); };
    const w = agreementCreateWorld(t, { serviceBridge: !permit, onAgreementCreateClaimed }), id = w.purchase();
    const row = w.row(id), { jobId } = row.terms.protocol;
    let walletRequest, transactionOpen;
    w.at = (stage, request) => {
      if (stage === 'handoff') {
        walletRequest = request;
        transactionOpen = inTransaction(w.db);
        throw new Error('TEST stop at wallet request');
      }
    };
    if (limited) await w.submit(id);
    else {
      // The purchase factory requires a ceiling. The bridge also accepts an unbounded CREATE.
      const { protocol } = row.state, { planned } = protocol;
      const walletAnchor = { logicalAddress: planned.anchorAddress, artifact: planned.draft, writer: w.buyer.claim, artifactKind: 'Agreement', jobId, receiptContentHash: planned.plan.agreementHash };
      const current = w.ops.transition(id, row.status, row.status, { state: { protocol: { ...protocol, walletAnchor } }, event: 'TEST-intent' });
      const api = createAgreementCreateClaim({ db: w.db, ops: w.ops, transaction: w.options.store.transaction, now: Date.now, pins: w.source.pins,
        isStopped: () => false, sameProgress: () => true, nextProgress: () => ({}), onAgreementCreateClaimed });
      await assert.rejects(createPathOf(w.packagedBridge({ permit })).anchor(walletAnchor, create => api.claim(current, create)), /TEST stop at wallet request/);
    }
    assert.deepEqual([seen.length, w.host.questions, w.wallet.requests, transactionOpen], [1, Number(permit), 1, false]);
    const [input] = seen, [event] = w.events(id, CLAIMED);
    assert.deepEqual(input, { operationId: id, accountId: w.accountId, jobId, planId: event.planId, nonce: event.nonce, nativeAddress: event.nativeAddress,
      requestHash: agreementRequestHash(walletRequest.params[0]), ...(limited ? { feeCeilingOs: '46999999999' } : {}), request: walletRequest });
    assert.equal(input.requestHash, event.requestHash);
    assert.notEqual(input.request, walletRequest);
    assert.notEqual(input.request.params[0].transaction, walletRequest.params[0].transaction);
    const frozen = value => value === null || typeof value !== 'object' || (Object.isFrozen(value) && Object.values(value).every(frozen));
    assert.ok(frozen(input.request));
    assert.throws(() => { input.request.params[0].transaction.content.nonce += 1; }, TypeError);
  });
}

for (const committed of [false, true]) {
  test(`a restart ${committed ? 'after' : 'before'} the claim commit preserves the request and claim together`, async (t) => {
    let calls = 0, image;
    const w = agreementCreateWorld(t, { onAgreementCreateClaimed({ operationId, requestHash, request }) {
      calls += 1;
      w.db.prepare('INSERT INTO requests VALUES (?, ?, ?)').run(operationId, requestHash, JSON.stringify(request));
      if (!committed && calls === 1) {
        image = w.image();
        throw new Error('TEST stop before commit');
      }
    } }), id = w.purchase();
    w.db.exec('CREATE TABLE requests (id TEXT PRIMARY KEY, hash TEXT, body TEXT)');
    const requests = () => w.db.prepare('SELECT hash, body FROM requests WHERE id = ?').all(id);
    w.onPut = (_key, plan) => {
      if (plan.stage !== 'handoff-issued') return;
      image ??= w.image();
      throw new Error('TEST stop after commit');
    };
    await w.submit(id);
    assert.ok(image);
    w.reopen(image);
    assert.deepEqual([calls, w.wallet.requests, w.row(id).state.protocol.walletAnchorClaimed, w.events(id, CLAIMED).length, requests().length],
      [1, 0, committed ? true : undefined, Number(committed), Number(committed)]);
    if (!committed) {
      assert.ok(w.row(id).state.protocol.walletAnchor);
      await w.submit(id);
      assert.equal(w.row(id).state.protocol.walletAnchor, null);
      assert.deepEqual(w.events(id, NOT_ISSUED).map(event => event.reason), ['handoff-not-issued']);
    }
    await w.submit(id);
    await w.recheck(id);
    const [saved] = requests();
    assert.equal(saved.hash, agreementRequestHash(JSON.parse(saved.body).params[0]));
    assert.deepEqual(w.events(id, CLAIMED).map(event => event.requestHash), [saved.hash]);
    assert.deepEqual([calls, w.wallet.requests, (await w.planOf(id)).stage], [committed ? 1 : 2, 0, 'prepared']);
  });
}

test('a refused hook leaves its plan prepared until closure and proof of no handoff', async (t) => {
  const calls = [];
  const w = agreementCreateWorld(t, { onAgreementCreateClaimed({ operationId }) { calls.push(operationId); throw new Error('TEST request refused'); } });
  const first = w.purchase(), next = w.purchase();
  await w.submit(first);
  assert.match(w.row(first).state.protocol.attempts.at(-1).reason, /create-not-claimed/);
  assert.deepEqual([w.row(first).state.protocol.walletAnchor, w.events(first, CLAIMED), w.wallet.requests], [null, [], 0]);
  await w.submit(next);
  assert.deepEqual([calls, (await w.planOf(first)).stage], [[first], 'prepared']);
  await w.cancel(first);
  w.reopen();
  await w.submit(next);
  assert.deepEqual([calls, (await w.planOf(first)).stage, w.wallet.requests], [[first, next], 'denied-unsigned', 0]);
});

test('the public factory requires an ordinary synchronous claim hook in passive and held compositions', async () => {
  const { createProtocolPurchases, createSqlitePurchaseStore } = await import('../src/index.mjs');
  const { offlineBinding } = await import('./helpers/approval-reader.mjs');
  const options = { store: createSqlitePurchaseStore(), admission: { binding: offlineBinding, currentLocal: () => ({}) } };
  for (const mode of [{ passiveOnly: true }, { feeCeilingOs: '1000', chain: { getTransactionFees: async () => 1n } }]) {
    for (const onAgreementCreateClaimed of [async () => {}, function* () {}, async function* () {}]) {
      assert.throws(() => createProtocolPurchases({ ...options, ...mode, onAgreementCreateClaimed }),
        { name: 'TypeError', message: /onAgreementCreateClaimed/ });
    }
  }
});

test('the submission returns the hook cause only on its in-memory attempt', async t => {
  const cause = new Error('local database detail');
  const w = agreementCreateWorld(t, { onAgreementCreateClaimed() { throw cause; } }), id = w.purchase();
  const result = await w.submit(id), attempt = result.state.protocol.attempts.at(-1);
  assert.equal(attempt.cause, cause);
  assert.equal(Object.keys(attempt).includes('cause'), false);
  assert.equal(Object.hasOwn(w.row(id).state.protocol.attempts.at(-1), 'cause'), false);
  assert.doesNotMatch(JSON.stringify([result, w.ops.history(id)]), /local database detail/);
});

test('a retained intent stays readback-only when its wallet lane is fenced', async t => {
  const { DemosSr2Error } = await import('../src/dacs/demos-sr2-adapter.mjs');
  const w = agreementCreateWorld(t, { onAgreementCreateClaimed: () => assert.fail('no fresh claim') }), id = w.purchase();
  w.onPut = (_, plan) => { if (plan.stage === 'prepared') throw new Error('journal unavailable'); };
  await w.submit(id);
  const intent = w.row(id).state.protocol.walletAnchor;
  assert.ok(intent);
  w.onPut = undefined;
  w.bridgeFor = () => registerCreatePath({ resume() { throw new DemosSr2Error('wallet-fenced', 'wallet held'); } }, {});
  const flow = globalThis[Symbol.for('TEST-wallet-protocol-flow')], original = flow.exchange;
  flow.exchange = ({ anchorAdapter }) => anchorAdapter.anchorAgreement({ ...intent, agreementHash: intent.receiptContentHash });
  try { await w.submit(id); } finally { flow.exchange = original; }
  const protocol = w.row(id).state.protocol;
  assert.match(protocol.attempts.at(-1).reason, /wallet-fenced/);
  assert.deepEqual([protocol.walletAnchor, w.events(id, NOT_ISSUED), w.wallet.requests], [intent, [], 0]);
});
