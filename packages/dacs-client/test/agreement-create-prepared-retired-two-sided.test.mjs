// A retired host request stays held until the wallet can prove the exact request never reached its key.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { inTransaction } from './helpers/sqlite-engine-floor.mjs';
import { agreementCreateWorld } from './helpers/agreement-create-world.mjs';
import { issueDelivery, readDelivery, reportRetired } from './helpers/prepared-delivery.mjs';
import { schema } from './helpers/purchase-host-schemas.mjs';

const CLAIM = 'protocol_wallet_anchor_claimed', RELEASE = 'protocol_wallet_anchor_not_issued', REFUSED = 'protocol_wallet_anchor_release_refused';
const CLOSING = 7, PROVABLE = 23, UNPROVEN = 'agreement_delivery_unproven';

// A cancelled purchase whose claim and host request are saved and whose handoff never was. `host.read` replaces the host's answer.
const retiredRequest = t => preparedRequest(t, 'retired');
async function preparedRequest(t, answer) {
  const host = { read: undefined, reads: 0 };
  const w = agreementCreateWorld(t, {
    onAgreementCreateClaimed(claim) { issueDelivery(w.db, claim); },
    readAgreementDelivery({ operationId }) {
      host.reads += 1;
      assert.equal(inTransaction(w.db), true);
      const delivery = readDelivery(w.db, operationId);
      return host.read ? host.read(operationId, delivery) : { operationId, complete: true, delivery };
    },
  });
  w.db.exec(schema('web'));
  const id = w.purchase();
  w.onPut = (_key, plan) => { if (plan.stage === 'handoff-issued') throw new Error('TEST the process stops before the handoff'); };
  await w.submit(id);
  w.onPut = undefined;
  await w.cancel(id);
  if (answer === 'retired') reportRetired(w.db, id);
  const [claim] = w.events(id, CLAIM), plan = await w.planOf(id);
  assert.deepEqual([plan.stage, plan.nonce, w.node.head, w.wallet.requests], ['prepared', w.node.nonce + 1, CLOSING, 0]);
  return { w, id, host, claim };
}
const unknown = { code: UNPROVEN, message: /transaction hash is unknown/ };
const expectUnknown = ({ w, id }) => assert.rejects(w.retire(id), unknown);

async function assertHeld({ w, id, claim }, label) {
  const plan = await w.planOf(id), { walletAnchor, walletAnchorClaimed } = w.row(id).state.protocol;
  assert.deepEqual([plan.stage, plan.retirement, walletAnchor?.logicalAddress, walletAnchorClaimed, w.events(id, CLAIM), w.events(id, RELEASE)],
    ['prepared', undefined, plan.logicalAddress, true, [claim], []], label);
}
const countReleases = (w) => { const saves = []; w.onPut = (_key, plan) => { if (plan.stage === 'denied-unsigned') saves.push(plan.planId); }; return saves; };

test('a retired answer alone keeps the wallet of a prepared plan, and the next purchase is told what is missing', async (t) => {
  const s = await retiredRequest(t), { w, id } = s, next = w.purchase();
  await w.submit(next);
  const reason = () => w.row(next).state.protocol.attempts.at(-1).reason;
  assert.match(reason(), /agreement_delivery_unproven: The wallet stays held: .*transaction hash is unknown/);
  await assertHeld(s, 'the retired request is recorded');
  assert.deepEqual((await w.planOf(id)).closing, { requestHash: s.claim.requestHash });
  w.node.head = PROVABLE - 1;
  w.clock.skewMs = 86_400_000;
  w.reopen(undefined, { sameRevision: true });
  await expectUnknown(s);
  w.clock.skewMs = 0;
  await w.submit(next);
  assert.match(reason(), unknown.message);
  await assertHeld(s, 'one block is missing');
  assert.deepEqual([w.events(id, REFUSED), w.events(next, CLAIM), w.host.questions, w.wallet.requests, w.node.broadcasts], [[], [], 1, 0, 0]);
});

test('an ended purchase gives the next step for its saved Agreement CREATE', async t => {
  const { protocolView } = await import('../src/dacs/protocol-purchases.mjs?wallet-flow');
  const { w, id } = await retiredRequest(t);
  w.reopen(undefined, { sameRevision: true });
  const saved = w.row(id);
  const next = (status, change) => protocolView({ ...saved, status, state: { protocol: { ...saved.state.protocol, ...change } } }).next;
  for (const status of ['cancelled', 'expired', 'terms_changed', 'agreement_rejected']) {
    assert.match(next(status), /Do not sign or send the Agreement CREATE again/);
    assert.match(next(status), /re-check the original request.*retireUnsentAgreementPlan/);
    assert.match(next(status, { walletAnchor: undefined }), /Do not sign or send/);
    assert.match(next(status, { walletAnchor: undefined, walletAnchorClaimed: false }), /Prepare a new purchase/);
    assert.match(next(status, { walletAnchorClaimed: false }), /Check any unused Agreement CREATE plan/);
    assert.match(next(status, { walletAnchor: null }), /request is closed.*repeat retireUnsentAgreementPlan/);
    assert.match(next(status, { walletAnchorReceipt: {} }), /read back.*nothing more to sign/);
    const failed = { walletAnchorFailure: { blockNumber: 7 } };
    assert.match(next(status, failed), /failed in block 7.*Nothing was paid to the seller.*prepare a new purchase/);
    assert.match(next(status, { ...failed, nativePaymentLaneIssued: true }), /may have been sent.*do not pay again/);
  }
  assert.deepEqual([w.wallet.requests, w.node.broadcasts], [0, 0]);
});

test('every other host answer keeps the wallet held and says what is missing', async (t) => {
  const s = await retiredRequest(t), { w, id, host } = s;
  await expectUnknown(s);
  w.node.head = PROVABLE;
  const whole = (operationId, delivery) => ({ operationId, complete: true, delivery });
  const answers = [
    ['another requestHash', (at, row) => whole(at, { ...row, requestHash: '0'.repeat(64) }), /names another request hash/],
    ['issued', (at, row) => whole(at, { ...row, state: 'issued' }), /retired this request before and now reports it as issued/],
    ['no row', (at) => whole(at, null), /has no row for this Agreement request/],
    ['no answer', () => undefined, /missing or unreadable/],
    ['an unreadable row', (at) => ({ operationId: at, complete: false, delivery: null }), /missing or unreadable/],
    ['a row with another member', (at, row) => whole(at, { ...row, note: 'TEST' }), /missing or unreadable/],
    ['a failed read', () => { throw new Error('TEST the row cannot be read'); }, /missing or unreadable/],
    ['an unknown state', (at, row) => whole(at, { ...row, state: 'TEST-state' }), /does not say that this Agreement request was retired/],
    ['claimed', (at, row) => whole(at, { ...row, state: 'claimed' }), /was fetched from the host/, 'agreement_handoff_issued'],
  ];
  for (const [name, read, message, code = UNPROVEN] of answers) {
    host.read = read;
    await assert.rejects(w.retire(id), { code, message }, name);
    await assertHeld(s, name);
    w.reopen(undefined, { sameRevision: true });
    await assert.rejects(w.retire(id), { code, message }, `${name} after restart`);
    await assertHeld(s, `${name} after restart`);
  }
  host.read = undefined;
  await expectUnknown(s);
  await assertHeld(s);
});

for (const [name, checkpoint] of [
  ['the closing block', 'start'], ['the proof', 'block'], ['the purchase outcome', 'proof'], ['the retired plan', 'outcome'],
]) {
  test(`a restart at the save of ${name} keeps the unknown transaction held`, async t => {
    const s = await retiredRequest(t), { w, id, claim } = s;
    const plan = await w.planOf(id), key = 'sr2/adapter/' + plan.planId;
    const closing = { requestHash: claim.requestHash, block: { number: CLOSING, hash: 'b'.repeat(64) } };
    if (checkpoint !== 'block') closing.proof = { numberUsedBy: null, sameLogicalAddress: false };
    if (checkpoint !== 'start') await w.journal.put(key, { ...plan, closing });
    if (checkpoint === 'outcome') {
      const row = w.row(id);
      w.ops.transition(id, row.status, row.status, { state: { protocol: { ...row.state.protocol, walletAnchor: null } },
        event: RELEASE, data: { logicalAddress: claim.logicalAddress, agreementHash: claim.agreementHash, reason: 'handoff-never-signed' } });
    }
    const before = w.row(id), events = w.events(id, RELEASE);
    w.reopen(w.image(), { sameRevision: true });
    assert.deepEqual(await w.planOf(id), checkpoint === 'start' ? plan : { ...plan, closing });
    w.node.head = PROVABLE;
    const saves = countReleases(w), next = w.purchase();
    await expectUnknown(s);
    await w.submit(next);
    assert.deepEqual([w.row(id), w.events(id, RELEASE), (await w.planOf(id)).stage], [before, events, 'prepared']);
    assert.deepEqual([saves.length, w.wallet.requests, w.node.broadcasts, await w.planOf(next)], [0, 0, 0, undefined]);
  });
}

test('two programs over one store keep an unknown transaction held', async (t) => {
  const s = await retiredRequest(t), { w, id } = s;
  await expectUnknown(s);
  w.node.head = PROVABLE;
  const child = fork(fileURLToPath(new URL('./helpers/agreement-create-child.mjs', import.meta.url)), [], { execArgv: process.execArgv });
  t.after(() => { if (child.connected) child.kill(); });
  const message = () => new Promise((resolve, reject) => {
    const exited = (code) => reject(new Error(`child exited with ${code}`));
    child.once('exit', exited);
    child.once('message', (answer) => { child.off('exit', exited); resolve(answer); });
  });
  const ready = message();
  child.send({ directory: w.directory, journalId: w.journalId, operationId: id, buyerClaim: w.buyer.claim, buyerAddress: w.buyer.address, node: { nonce: 6, head: PROVABLE }, requests: true, sameRevision: true });
  assert.deepEqual(await ready, { phase: 'ready' });
  const other = message();
  child.send('retire');
  const [answer] = await Promise.all([other, expectUnknown(s)]);
  assert.deepEqual([answer.phase, answer.code], ['error', UNPROVEN]);
  assert.match(answer.message, unknown.message);
  await assertHeld(s);
  const next = w.purchase();
  await w.submit(next);
  assert.deepEqual([await w.planOf(next), w.wallet.requests, w.node.broadcasts], [undefined, 0, 0]);
});

const savedEnd = requestHash => ({ requestHash, block: { number: CLOSING, hash: 'b'.repeat(64) },
  proof: { numberUsedBy: null, sameLogicalAddress: false } });

test('a saved unsigned end of a purchase keeps the wallet, also with its closing block', async t => {
  const { w, id, claim } = await retiredRequest(t), plan = await w.planOf(id);
  const closing = savedEnd(claim.requestHash);
  const ended = { ...plan, stage: 'denied-unsigned', retirement: { reason: 'purchase-ended-before-signature' }, closing };
  const save = change => w.journal.put('sr2/adapter/' + plan.planId, { ...ended, ...change });
  for (const change of [{ handoffMark: 0 }, { authorizationProfile: 'embedded-storage-anchor-create' }, { authorizedTransaction: {} },
    { closing: { ...closing, requestHash: '0'.repeat(64) } }, { closing: { ...closing, block: { number: CLOSING } } },
    { closing: { ...closing, proof: { sameLogicalAddress: false, numberUsedBy: 'c'.repeat(64) } } },
    { closing: { ...closing, build: '1.0.0-rc.33' } }]) {
    await save(change);
    await assert.rejects(w.retire(id), { code: 'agreement_handoff_issued' });
  }
  await save({});
  w.reopen(undefined, { sameRevision: true });
  await assert.rejects(w.retire(id), { code: 'agreement_handoff_issued' });
  assert.deepEqual(await w.planOf(id), ended);
  const next = w.purchase();
  await w.submit(next);
  assert.deepEqual([await w.planOf(next), await w.planOf(id), w.wallet.requests, w.node.broadcasts], [undefined, ended, 0, 0]);
});

test('a saved nonce-passed plan keeps the wallet, also beside a verified CREATE at its number', async t => {
  const { w, id } = await retiredRequest(t), plan = await w.planOf(id);
  const key = 'sr2/adapter/' + plan.planId;
  // The first plan names another writer until the CREATE at its number is verified.
  await w.journal.put(key, { ...plan, writer: w.seller.claim });
  const next = w.purchase();
  await w.submit(next);
  const verified = await w.planOf(next), other = 'sr2/adapter/' + verified.planId;
  assert.deepEqual([verified.stage, verified.nonce], ['verified', plan.nonce]);
  Object.assign(plan.payload.content, { network: w.source.pins.network, chainIdentity: w.source.pins.chainIdentity });
  const ended = { ...plan, stage: 'never-included', authorizationProfile: 'embedded-storage-anchor-create',
    retirement: { reason: 'nonce-passed', observedAccountNonce: plan.nonce + 1 } };
  await w.journal.put(key, ended);
  for (const change of [{ owner: w.seller.address }, { writer: w.seller.claim }, { scope: 'different' },
    { stage: 'authorization-issued' }, { transactionHash: 'a'.repeat(64) }, { nonce: plan.nonce + 1 }]) {
    await w.journal.put(other, { ...verified, ...change });
    await assert.rejects(w.retire(id), { code: 'agreement_handoff_issued' });
  }
  await w.journal.put(other, verified);
  w.reopen(undefined, { sameRevision: true });
  await assert.rejects(w.retire(id), { code: 'agreement_handoff_issued' });
  assert.deepEqual(await w.planOf(id), ended);
  const third = w.purchase();
  await w.submit(third);
  assert.deepEqual([await w.planOf(third), await w.planOf(id), w.wallet.requests, w.node.broadcasts], [undefined, ended, 1, 1]);
});

test('a prepared request checks the direct call before saving an unfetched outcome', async t => {
  const { keyCallLane } = await import('../src/wallet/wallet-lane.mjs');
  const s = await preparedRequest(t, 'issued'), { w, id, claim } = s, plan = await w.planOf(id);
  const direct = keyCallLane({ ...w.source.pins, address: plan.owner, nativeAddress: plan.nativeAddress });
  const called = { stage: 'key-called', requestHash: claim.requestHash, requestId: 'original',
    hash: 'd'.repeat(64), nonce: plan.nonce, referenceBlock: CLOSING };
  await w.journal.put(direct, called);
  await assert.rejects(w.retire(id), { code: 'agreement_signed_record_present' });
  assert.deepEqual([await w.planOf(id), await w.journal.get(direct), w.events(id, RELEASE)], [plan, called, []]);
});

test('a prepared request waits for readable signed history before accepting delivery', async t => {
  const { createEffectHistory, nativeWalletLaneKey } = await import('../src/wallet/effect-history.mjs');
  const { w, id, host } = await preparedRequest(t, 'issued'), plan = await w.planOf(id);
  const bytes = Buffer.from(JSON.stringify({ content: { to: 'stor-' + '0'.repeat(40), nonce: plan.nonce + 1 } }));
  await createEffectHistory({ journal: w.journal }).append({ lane: nativeWalletLaneKey(w.source.pins, plan.owner),
    artifactHash: 'a'.repeat(64), passId: 'TEST-pass', state: 'signed', bytes: bytes.toString('base64') });
  const reads = host.reads;
  await assert.rejects(w.retire(id), { code: 'agreement_signed_record_present' });
  assert.deepEqual([await w.planOf(id), w.events(id, RELEASE), host.reads, w.wallet.requests, w.node.broadcasts], [plan, [], reads, 0, 0]);
});

test('a saved wallet decision and the delivery proof must agree on a prepared request', async t => {
  const { w, id, claim } = await preparedRequest(t, 'issued'), operation = w.row(id), plan = await w.planOf(id);
  const event = { logicalAddress: claim.logicalAddress, agreementHash: claim.agreementHash, reason: 'handoff-never-signed' };
  w.ops.transition(id, operation.status, operation.status, { state: { protocol: { ...operation.state.protocol, walletAnchor: null } },
    event: RELEASE, data: event });
  await assert.rejects(w.retire(id), { code: 'agreement_anchor_unproven' });
  assert.deepEqual([await w.planOf(id), w.events(id, RELEASE), w.wallet.requests, w.node.broadcasts], [plan, [event], 0, 0]);
});
