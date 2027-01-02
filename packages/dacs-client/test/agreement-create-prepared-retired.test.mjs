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
async function retiredRequest(t) {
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
  reportRetired(w.db, id);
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

function restoreIssued(db, id) {
  db.prepare("DELETE FROM agreement_create_events WHERE delivery_id IN (SELECT delivery_id FROM agreement_create_deliveries WHERE operation_id = ?)").run(id);
  db.prepare("UPDATE agreement_create_deliveries SET state = 'issued', claimed_at = NULL WHERE operation_id = ?").run(id);
}

test('a retired answer alone keeps the wallet of a prepared plan, and the next purchase is told what is missing', async (t) => {
  const s = await retiredRequest(t), { w, id } = s, next = w.purchase();
  await w.submit(next);
  const reason = () => w.row(next).state.protocol.attempts.at(-1).reason;
  assert.match(reason(), /agreement_delivery_unproven: The wallet stays held: .*transaction hash is unknown/);
  await assertHeld(s, 'the retired request is recorded');
  assert.deepEqual((await w.planOf(id)).closing, { requestHash: s.claim.requestHash });
  w.node.head = PROVABLE - 1;
  w.clock.skewMs = 86_400_000;
  w.reopen();
  await expectUnknown(s);
  w.clock.skewMs = 0;
  await w.submit(next);
  assert.match(reason(), unknown.message);
  await assertHeld(s, 'one block is missing');
  assert.deepEqual([w.events(id, REFUSED), w.events(next, CLAIM), w.host.questions, w.wallet.requests, w.node.broadcasts], [[], [], 1, 0, 0]);
});

test('a prepared request with an unknown hash keeps the wallet through the whole window', async (t) => {
  const s = await retiredRequest(t), { w, id } = s, next = w.purchase(), saves = countReleases(w);
  await w.submit(next);
  w.node.head = PROVABLE;
  await w.submit(next);
  await assertHeld(s);
  assert.deepEqual([await w.planOf(next), w.wallet.requests, w.node.broadcasts, saves.length], [undefined, 0, 0, 0]);
  const held = w.row(id), plan = await w.planOf(id);
  for (let answer = 0; answer < 2; answer += 1) await expectUnknown(s);
  assert.deepEqual([w.row(id), await w.planOf(id), saves.length, w.wallet.requests], [held, plan, 0, 0]);
});

test('an ended purchase gives the next step for its saved Agreement CREATE', async t => {
  const { protocolView } = await import('../src/dacs/protocol-purchases.mjs?wallet-flow');
  const { w, id } = await retiredRequest(t);
  w.reopen();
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
    w.reopen();
    await assert.rejects(w.retire(id), { code, message }, `${name} after restart`);
    await assertHeld(s, `${name} after restart`);
  }
  host.read = undefined;
  await expectUnknown(s);
  await assertHeld(s);
});

test('a proof with a gap, another chain or another connection in between keeps the wallet held', async (t) => {
  const s = await retiredRequest(t), { w, id } = s, block = (number, change) => ({ number, status: 'confirmed', hash: 'b'.repeat(64), content: { ordered_transactions: [] }, ...change });
  const blockAt = (number, answer) => { w.node.readSpend = ({ message, data }) => (message === 'getBlockByNumber' && data.blockNumber === number ? answer : undefined); };
  const at = (name, count, act) => { let seen = 0; w.node.before = (call) => { if (call === name && (seen += 1) === count) act(); }; };
  const reset = () => { Object.assign(w.node, { readSpend: undefined, before: undefined, nonce: 6, head: PROVABLE }); w.connectionId = undefined; };

  const calls = [];
  for (const [name, fault] of [
    ['an unconfirmed closing block', () => blockAt(CLOSING, block(CLOSING, { status: 'derived' }))],
    ['a change of connection', () => at('getBlockByNumber', 1, () => { w.connectionId = 'TEST-other-connection'; })],
    ['a block that is not confirmed', () => blockAt(12, block(12, { status: 'derived' }))],
    ['a block under another number', () => blockAt(12, block(13))],
    ['a last margin block that is missing', () => blockAt(PROVABLE, { missing: true })],
    ['a block that does not follow the one before', () => blockAt(12, block(12, { content: { ordered_transactions: [], previousHash: 'c'.repeat(64) } }))],
    ['another chain behind the closing block', () => blockAt(CLOSING, block(CLOSING, { hash: 'c'.repeat(64) }))],
    ['a node that falls back', () => at('getLastBlockNumber', 2, () => { w.node.head = CLOSING; })],
    ['a number that is used', () => { w.node.nonce = 7; }],
    ['a number used during the proof', () => at('getAddressNonce', 2, () => { w.node.nonce = 7; })],
    ['another connection during the proof', () => at('getBlockByNumber', 5, () => { w.connectionId = 'TEST-other-connection'; })],
  ]) {
    reset();
    fault();
    const before = w.node.before;
    w.node.before = call => { calls.push(call); before?.(call); };
    await expectUnknown(s);
    await assertHeld(s, name);
    assert.deepEqual((await w.planOf(id)).closing, { requestHash: s.claim.requestHash }, name);
    assert.deepEqual(calls, [], name);
  }
  reset();
  await expectUnknown(s);
  await assertHeld(s);
});

test('a signed copy that appears during the proof, or a closing block of another request, keeps the wallet held', async (t) => {
  const { createEffectHistory, nativeWalletLaneKey } = await import('../src/wallet/effect-history.mjs');
  const s = await retiredRequest(t), { w, id } = s;
  await expectUnknown(s);
  w.node.head = PROVABLE;
  const saved = await w.planOf(id), key = `sr2/adapter/${saved.planId}`;
  await w.journal.put(key, { ...saved, closing: { ...saved.closing, requestHash: '0'.repeat(64) } });
  await assert.rejects(w.retire(id), { code: UNPROVEN, message: /closing block is unreadable or belongs to another request/ });
  await w.journal.put(key, saved);
  let savedCopies = 0;
  const get = w.journal.get;
  w.journal.get = async name => {
    const row = await get(name);
    if (name !== key || savedCopies) return row;
    savedCopies++;
    const bytes = Buffer.from(JSON.stringify(w.signCreate(saved.payload.content))).toString('base64');
    await createEffectHistory({ journal: w.journal }).append({ lane: nativeWalletLaneKey(w.source.pins, w.buyer.address), artifactHash: 'a'.repeat(64), passId: 'TEST-pass', state: 'signed', bytes });
    return row;
  };
  await assert.rejects(w.retire(id), { code: 'agreement_signed_record_present' });
  assert.equal(savedCopies, 1);
  await assertHeld(s);
  assert.equal((await w.planOf(id)).closing.proof, undefined);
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
    w.reopen(w.image());
    assert.deepEqual(await w.planOf(id), checkpoint === 'start' ? plan : { ...plan, closing });
    w.node.head = PROVABLE;
    const saves = countReleases(w), next = w.purchase();
    await expectUnknown(s);
    await w.submit(next);
    assert.deepEqual([w.row(id), w.events(id, RELEASE), (await w.planOf(id)).stage], [before, events, 'prepared']);
    assert.deepEqual([saves.length, w.wallet.requests, w.node.broadcasts, await w.planOf(next)], [0, 0, 0, undefined]);
  });
}

test('concurrent retirement and submission keep an unknown transaction held', async (t) => {
  const s = await retiredRequest(t), { w } = s, next = w.purchase();
  await expectUnknown(s);
  w.node.head = PROVABLE;
  const saves = countReleases(w);
  await Promise.all([expectUnknown(s), expectUnknown(s), w.submit(next)]);
  await assertHeld(s);
  assert.deepEqual([saves.length, w.wallet.requests, w.node.broadcasts], [0, 0, 0]);
});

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
  child.send({ directory: w.directory, journalId: w.journalId, operationId: id, buyerClaim: w.buyer.claim, buyerAddress: w.buyer.address, node: { nonce: 6, head: PROVABLE }, requests: true });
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
  w.reopen();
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
  w.reopen();
  await assert.rejects(w.retire(id), { code: 'agreement_handoff_issued' });
  assert.deepEqual(await w.planOf(id), ended);
  const third = w.purchase();
  await w.submit(third);
  assert.deepEqual([await w.planOf(third), await w.planOf(id), w.wallet.requests, w.node.broadcasts], [undefined, ended, 1, 1]);
});

test('a signed CREATE that never ran keeps the wallet until its closing block names a listed node build', async t => {
  const { holdsLane } = await import('../src/dacs/sr2-plan.mjs');
  const w = agreementCreateWorld(t), id = w.purchase();
  w.wallet.referenceBlock = CLOSING;
  await w.submit(id);
  const plan = await w.planOf(id), [{ hash, content }] = w.node.created, { nonce } = content, key = 'devnet/native-transfer/' + hash;
  const row = { ...await w.journal.get(key) }, block = { number: content.reference_block + 100, hash: w.node.blockHash(content.reference_block + 100) };
  Object.assign(w.node, { head: block.number + 16, searched: true, hidden: true, nonce: nonce - 1 });
  delete row.receipt;
  const ended = { ...plan, stage: 'never-included', retirement: { reason: 'signed-create-ended', proof: { hash, nonce, neverExecuted: true } } };
  const held = async closing => {
    await w.journal.put(key, { ...row, stage: 'failed', failure: { blockNumber: block.number, nonceFence: nonce - 1 }, closing });
    return holdsLane(ended, plan.writer, w.journal, w.source);
  };
  const forks = { l2psSettlement: 0, referenceBlockRoom10: true };
  for (const build of [null, 'unknown', '0.9.8']) assert.equal(await held({ block, build, forks }), true, String(build));
  assert.equal(await held({ block, forks }), true);
  assert.equal(await held({ block, build: '1.0.0-rc.33' }), true);
  w.node.reviewed = true;
  assert.equal(await held({ block, build: '1.0.0-rc.33' }), true);
  assert.equal(await held({ block, build: '1.0.0-rc.35@6efbaae1d337adc89009955b59585dc25bee568a', forks }), false);
});

test('a prepared request checks the direct call before saving an unfetched outcome', async t => {
  const { keyCallLane } = await import('../src/wallet/wallet-lane.mjs');
  const s = await retiredRequest(t), { w, id, claim } = s, plan = await w.planOf(id);
  const direct = keyCallLane({ ...w.source.pins, address: plan.owner, nativeAddress: plan.nativeAddress });
  const called = { stage: 'key-called', requestHash: claim.requestHash, requestId: 'original',
    hash: 'd'.repeat(64), nonce: plan.nonce, referenceBlock: CLOSING };
  await w.journal.put(direct, called);
  restoreIssued(w.db, id);
  await assert.rejects(w.retire(id), { code: 'agreement_signed_record_present' });
  assert.deepEqual([await w.planOf(id), await w.journal.get(direct), w.events(id, RELEASE)], [plan, called, []]);
});

test('a prepared request waits for readable signed history before accepting delivery', async t => {
  const { createEffectHistory, nativeWalletLaneKey } = await import('../src/wallet/effect-history.mjs');
  const { w, id, host } = await retiredRequest(t), plan = await w.planOf(id);
  const bytes = Buffer.from(JSON.stringify({ content: { to: 'stor-' + '0'.repeat(40), nonce: plan.nonce + 1 } }));
  await createEffectHistory({ journal: w.journal }).append({ lane: nativeWalletLaneKey(w.source.pins, plan.owner),
    artifactHash: 'a'.repeat(64), passId: 'TEST-pass', state: 'signed', bytes: bytes.toString('base64') });
  restoreIssued(w.db, id);
  const reads = host.reads;
  await assert.rejects(w.retire(id), { code: 'agreement_signed_record_present' });
  assert.deepEqual([await w.planOf(id), w.events(id, RELEASE), host.reads, w.wallet.requests, w.node.broadcasts], [plan, [], reads, 0, 0]);
});

test('a saved wallet decision and the delivery proof must agree on a prepared request', async t => {
  const { w, id, claim } = await retiredRequest(t), operation = w.row(id), plan = await w.planOf(id);
  const event = { logicalAddress: claim.logicalAddress, agreementHash: claim.agreementHash, reason: 'handoff-never-signed' };
  w.ops.transition(id, operation.status, operation.status, { state: { protocol: { ...operation.state.protocol, walletAnchor: null } },
    event: RELEASE, data: event });
  restoreIssued(w.db, id);
  await assert.rejects(w.retire(id), { code: 'agreement_anchor_unproven' });
  assert.deepEqual([await w.planOf(id), w.events(id, RELEASE), w.wallet.requests, w.node.broadcasts], [plan, [event], 0, 0]);
});

test('unsigned Agreement decisions need the matching plan and key record at both wallet gates', async t => {
  const { holdsLane } = await import('../src/dacs/sr2-plan.mjs');
  const { keyCallLane, walletLaneKey } = await import('../src/wallet/wallet-lane.mjs');
  for (const reason of ['purchase-ended-before-handoff', 'refused-before-signature', 'explicit-wallet-denial-without-signed-record']) {
    const { w, id, claim } = await retiredRequest(t), plan = await w.planOf(id);
    const key = walletLaneKey(keyCallLane({ ...w.source.pins, address: plan.owner, nativeAddress: plan.nativeAddress }));
    const ended = { ...plan, stage: 'denied-unsigned', retirement: { reason } };
    const held = change => holdsLane({ ...ended, ...change }, plan.writer, w.journal, w.source);
    if (reason !== 'purchase-ended-before-handoff') {
      ended.authorizationProfile = 'embedded-storage-anchor-create';
      ended.retirement.observedAccountNonce = plan.nonce - 1;
      Object.assign(ended.payload.content, { network: w.source.pins.network, chainIdentity: w.source.pins.chainIdentity });
      assert.equal(await held(), true, reason);
      await w.journal.put(key, { stage: 'key-closed', requestHash: claim.requestHash });
    }
    assert.equal(await held(), false, reason);
    for (const change of [{ handoffMark: 0 }, { authorizedTransaction: {} }, { transactionHash: 'a'.repeat(64) },
      { planId: 'b'.repeat(64) }, { payload: { ...ended.payload, signature: {} } }]) assert.equal(await held(change), true, reason);
    await w.journal.put(key, { stage: 'key-called', requestHash: claim.requestHash, requestId: 'request',
      hash: 'd'.repeat(64), nonce: plan.nonce, referenceBlock: CLOSING });
    assert.equal(await held(), true, reason);
    await w.journal.put('sr2/adapter/' + plan.planId, ended);
    await assert.rejects(w.retire(id), { code: 'agreement_handoff_issued' });
    assert.deepEqual(w.events(id, RELEASE), []);
  }
});
