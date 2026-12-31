// When a seller write the node lost frees the wallet: only once the chain proves, for the write's own hash, that it can never run. Then its
// address is published once more, with a new approval and signature. An account number that another transaction used proves nothing: the
// write stays held. The production wallet session, transport and journals run over a scripted node and the test's clock.
// seller-node-wallet-world.mjs comes first: it installs the purchase hold before any wallet module loads.
import './helpers/asked-line-deployment.mjs';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import { test } from 'node:test';
import { inspect } from 'node:util';
import { jsonResponse, ok, privateDataDirectory, replayNode, setPurchaseAdmission, settlingApproval, T0 } from './helpers/seller-node-wallet-world.mjs';
import { scriptedNode } from '../../dacs-client/test/helpers/tp1-node-fixture.mjs';
import { NOT_FOUND, SHOWN, passWindow, losingNode } from './helpers/lost-write-node.mjs';
import { GAP, active, lostDeployment, lostWorld } from './helpers/lost-write-release-world.mjs';
import { commandWorld } from './helpers/listing-publish-command-world.mjs';
import { listingDraft, listingPublisher, publishListing } from './helpers/seller-publish-listing.mjs';
import { listingResumeWorld, settled } from './helpers/seller-withheld-world.mjs';
import { seller } from './helpers/protocol-fixture.mjs';
import { signedHistory, signedTransaction } from './helpers/signed-history.mjs';
import { nodeInclusionForms, nodeTransactionAnswer } from '../../../test/helpers/node-transaction-answer.mjs';

const { isDeadRefusedCreate, isProvenUnsignedAbsence } = await import('../src/dacs/native-dem-delivery-consumer.mjs');
const { proveCreateEnded } = await import('../src/devnet-demo/create-end-proof.mjs');
const { journalRowFacts, walletJournalReport } = await import('../src/devnet-demo/wallet-journal-room.mjs');
const { resumeDevnetDemoListingPublication } = await import('../src/devnet-demo/listing.mjs');
const { dispatchRetainedListingCreate, readListingCreateHistory } = await import('../src/cli/seller-composition.mjs');
const { fixtureListing } = await import('./fixtures/listings.mjs');
const { NOT_SAID, signedHashOf } = await import('../src/devnet-demo/retained-create-recovery.mjs');
const { classifyDispatchHistory, createEffectHistoryReader, nativeWalletLaneKey } = await import('@kynesyslabs/dacs-client/wallet/effect-history');

const ROW_TIMEOUT_MS = 120_000, CHILD = new URL('./helpers/lost-write-release-child.mjs', import.meta.url);
const STRANGER = `0x${'9'.repeat(64)}`;
const reply = (result, response, extra = '') => jsonResponse({ result, response, require_reply: false, extra });
const timesIn = (list, name) => list.filter((entry) => entry.startsWith(name)).length;

// A dropped write is absent through the current head. Later broadcasts enter new blocks,
// leaving every block already checked for the preceding CREATE unchanged.
function drop(w, tx) {
  const { node } = w, { reply: prior, blockOf } = node, heights = new Map();
  let dropped = true;
  node.blockOf = signed => heights.get(signed.hash) ?? blockOf(signed);
  node.reply = async row => {
    const call = row.body?.params?.[0];
    if (dropped && call?.data?.hash === tx.hash) {
      if (call.message === 'getTransactionStatus') return reply(200, { state: 'dropped' });
      if (call.message === 'getTxByHash') return reply(404, null, { reason: 'not_found', checkedThroughBlock: node.head });
    }
    if (call?.extra === 'broadcastTx') {
      const { hash } = call.data.response.data.transaction;
      if (hash === tx.hash) dropped = false;
      if (w.control.next === 'lands') heights.set(hash, ++node.head);
    }
    if (heights.size && call?.message === 'getBlockByNumber' && call.data.blockNumber > 0) {
      const block = scriptedNode();
      block.applied = new Map([...node.applied].filter(([, signed]) => node.blockOf(signed) === call.data.blockNumber));
      return block.fetch(row.url, { body: JSON.stringify(row.body) });
    }
    return prior(row);
  };
}

/** The next write of the seller is refused with the lost write's hash and `reason`, which the status command shows too. */
async function assertHeld(w, lost, reason, message = reason) {
  await assert.rejects(w.publishNext(), (error) => {
    assert.equal(error.code, 'indeterminate', `${message}: ${error.message}`);
    assert.match(error.message, new RegExp(`requires readback \\(pending\\).*${lost.hash}.*last try: ${reason}$`), message);
    return true;
  });
  const { state, write } = await w.held();
  assert.deepEqual([state, write.hash, write.reason], ['held', lost.hash, reason], message);
}
/** The Listing's address holds one replacement of `lost`, and the chain one storage write of the two. */
async function assertReplacedOnce(w, lost, message) {
  const { supersedes, hash } = await w.intent();
  assert.deepEqual([supersedes.hash, supersedes.transaction.content.nonce], [lost.hash, lost.content.nonce], message);
  assert.notEqual(hash, lost.hash, message);
  assert.deepEqual(w.programs(), [hash], `${message}: one Listing on the chain`);
  // Its own operation names the write it replaces, so the wallet itself signs one replacement at most.
  assert.equal(await w.signedAs(`demo/replacement/${lost.hash}`), 1, message);
}

for (const missingHeight of [false, true]) test(missingHeight
  ? 'a lost Listing stays held after a number use when the body search height is missing'
  : 'a lost Listing whose number another transaction used stays held until its own window is proven over, and nothing is signed again', { timeout: ROW_TIMEOUT_MS }, async (t) => {
  const w = await lostWorld(t), lost = await w.lose(), before = await w.rows(lost.hash);
  w.spend();
  w.control.next = 'lands';
  // A passive read searches nothing.
  assert.equal((await w.read()).status, 'indeterminate');
  assert.equal(w.control.reads.includes('getTransactionHistory'), false, 'a passive read does not search');
  const held = async (message, expected = before) => {
    for (const answer of [await w.read(active), await w.publish()]) assert.deepEqual([answer.status, isDeadRefusedCreate(answer)], ['indeterminate', false], `${message}: ${answer.reason}`);
    await assertHeld(w, lost, 'number_used_proof_refused', message);
    assert.deepEqual([w.effects(), w.approvals(), await w.rows(lost.hash)], [[1, 1], 1, expected], `${message}: nothing is asked, signed, sent or changed`);
  };
  await held('the number is used');
  await w.world.restart();
  await held('after a restart');
  if (missingHeight) {
    // A closing block can be saved after the number was used. The missing search height still prevents release.
    w.control.notFound = NOT_FOUND.bare;
    await w.over();
    const closing = { block: { number: 12, hash: w.node.blockHash(12) }, build: '1.0.0-rc.33' };
    const { connectionId } = await w.world.session.transport.observeBinding();
    assert.notEqual(connectionId, before[0].networkBinding.connectionId);
    await held('after its window without a body search height', before.map(row => ({
      ...row, closing, networkBinding: { ...row.networkBinding, connectionId },
    })));
  } else {
    // The used number never ends it. Its own whole window does, on a known build that has one, and that read asks and signs nothing.
    await w.over();
    const ended = await w.read(active);
    assert.deepEqual([ended.status, isDeadRefusedCreate(ended)], ['rejected', true], `after its window: ${ended.reason}`);
    assert.deepEqual([w.effects(), w.approvals()], [[1, 1], 1], 'after its window: nothing is asked, signed or sent');
  }
  // It is in a block after all: it is the one record, and nothing is made beside it.
  w.node.applied.set(lost.hash, lost);
  assert.equal((await w.publish()).status, 'present');
  assert.deepEqual([w.effects(), w.approvals(), w.programs(), await w.held()], [[1, 1], 1, [lost.hash], { state: 'free' }]);
  assert.equal((await w.publishNext()).status, 'present');
  assert.deepEqual(w.effects(), [2, 2]);
});

test('a lost Listing can be replaced once after a number use and its own complete window proof', { timeout: ROW_TIMEOUT_MS }, async (t) => {
  // Both searches cover the window on this chain. A new approval can replace only this proven end.
  const complete = await lostWorld(t), original = await complete.lose();
  complete.spend();
  complete.control.next = 'lands';
  assert.equal((await complete.read(active)).status, 'indeterminate');
  await complete.over();
  assert.ok(isDeadRefusedCreate(await complete.read(active)));
  assert.deepEqual([complete.effects(), complete.approvals()], [[1, 1], 1]);
  for (let round = 0; round < 2; round += 1) {
    assert.equal((await complete.publish()).status, 'present');
    assert.deepEqual([complete.effects(), complete.approvals()], [[2, 2], 2]);
    assert.deepEqual(complete.node.broadcasts.map(tx => tx.content.nonce), [1, 2]);
  }
  await assertReplacedOnce(complete, original, 'own window proved after number use');
});

test('a lost Listing the chain proves over is replaced once and the next write goes through', { timeout: ROW_TIMEOUT_MS }, async (t) => {
  for (const [form, notFound] of Object.entries(NOT_FOUND)) {
    const w = await lostWorld(t, { notFound }), lost = await w.lose();
    assert.equal((await w.read(active)).status, 'indeterminate', form);
    await w.over();
    // An active read, as the seller's start makes, frees the wallet and publishes nothing.
    const approvals = w.approvals(), freed = await w.read(active);
    if (notFound === NOT_FOUND.bare) {
      assert.equal(freed.status, 'indeterminate');
      assert.equal(isDeadRefusedCreate(freed), false);
      assert.equal((await w.held()).state, 'held');
      assert.deepEqual([w.effects(), w.approvals()], [[1, 1], approvals]);
      await w.world.restart();
      assert.equal((await w.read(active)).status, 'indeterminate');
      assert.deepEqual([w.effects(), w.approvals()], [[1, 1], approvals]);
      w.control.notFound = NOT_FOUND.searched;
      assert.ok(isDeadRefusedCreate(await w.read(active)));
    } else assert.ok(isDeadRefusedCreate(freed), form);
    for (const row of await w.rows(lost.hash)) assert.deepEqual([row.stage, row.failure], ['failed', { blockNumber: 12, nonceFence: 0 }], form);
    assert.deepEqual([await w.held(), w.effects(), w.approvals()], [{ state: 'free' }, [1, 1], approvals], `${form}: a read signs and asks nothing`);
    await w.world.restart();
    assert.ok(isDeadRefusedCreate(await w.read()), `${form}: a passive read after a restart reads it released`);
    w.control.next = 'lands';
    assert.equal((await w.publish()).status, 'present', form);
    assert.deepEqual([w.effects(), w.approvals()], [[2, 2], approvals + 1], `${form}: one new approval and signature`);
    await assertReplacedOnce(w, lost, form);
    assert.equal((await w.publish()).status, 'present', form);
    assert.deepEqual(w.effects(), [2, 2], `${form}: publishing it again reads it back`);
    assert.equal((await w.publishNext()).status, 'present', form);
    assert.deepEqual([w.effects(), w.node.broadcasts.map(({ content }) => content.nonce)], [[3, 3], [1, 1, 2]], form);
  }
});

test('a saved Listing replacement stays held while the spend is hidden or unreadable, and goes out once at the next number when it is confirmed', { timeout: ROW_TIMEOUT_MS }, async t => {
  const w = await lostWorld(t), lost = await w.lose();
  await w.over();
  assert.ok(isDeadRefusedCreate(await w.read(active)));
  let checks = 0;
  await assert.rejects(w.publish({ authorize: () => checks++ === 0 }), { code: 'not-authorized' });
  const intent = await w.intent(), approvals = w.approvals();
  assert.equal(intent.supersedes.hash, lost.hash);
  await w.world.restart();
  const spent = w.spend();
  const held = async () => {
    await assert.rejects(w.publish(), { code: 'indeterminate' });
    assert.deepEqual([w.approvals(), w.effects()], [approvals, [1, 1]]);
    assert.deepEqual(await w.intent(), intent);
  };
  w.control.hidden.add(spent);
  await held();
  w.control.hidden.delete(spent);
  w.control.history = () => reply(503, 'TEST-unavailable');
  await held();
  w.control.history = null;
  const records = await w.rows(lost.hash);
  assert.equal(records.length, 2, 'both records of the lost write remain');
  assert.deepEqual([...new Set(records.map(row => row.stage))], ['failed']);
  w.control.next = 'lands';
  assert.equal((await w.publish()).status, 'present');
  assert.deepEqual([w.approvals(), w.effects(), w.node.broadcasts.map(tx => tx.content.nonce)], [approvals + 1, [2, 2], [1, 2]]);
  await assertReplacedOnce(w, lost, 'the spend is confirmed');
  // The accepted replacement takes the wallet's one lane row. The transport's record of the lost write stays ended.
  assert.deepEqual((await w.rows(lost.hash)).map(row => row.stage), ['failed']);
});

test('a replacement is signed only right after the chain proved again that the lost Listing can never run', { timeout: 2 * ROW_TIMEOUT_MS }, async (t) => {
  let gate = null;
  const w = await lostWorld(t, { approve: settlingApproval({ gate: async () => { await gate?.(); } }) }), lost = await w.lose(), base = w.node.reply;
  await w.over();
  assert.ok(isDeadRefusedCreate(await w.read(active)));
  w.control.next = 'lands';
  // What one node call answers instead, by its message.
  const answers = (message, change) => () => { w.node.reply = async (row) => { const call = row.body?.params?.[0]; return (call?.message === message ? await change(call.data) : undefined) ?? base(row); }; };
  const block = (blockNumber, change) => answers('getBlockByNumber', (data) => (data.blockNumber === blockNumber ? change() : undefined));
  const shownBlock = (blockNumber, content) => jsonResponse(ok({ number: blockNumber, status: 'confirmed', hash: w.node.blockHash(blockNumber), content }));
  const FAULTS = {
    'a missing block': [block(20, () => jsonResponse(ok(null))), /block 20 cannot be read/],
    'an unreadable block': [block(20, () => reply(503, 'TEST-unavailable')), /the node did not answer getBlockByNumber/],
    'a block that does not follow the one before it': [block(20, () => shownBlock(20, { previousHash: 'c'.repeat(64), ordered_transactions: [] })), /block 20 does not follow its predecessor/],
    'a block that lists the write': [block(20, () => shownBlock(20, { previousHash: w.node.blockHash(19), ordered_transactions: [lost.hash] })), /block 20 lists/],
    'another closing block': [block(12, () => jsonResponse(ok({ number: 12, status: 'confirmed', hash: 'd'.repeat(64), content: { ordered_transactions: [] } }))), /the saved closing block 12 cannot be verified/],
    'a node of another build at the end': [answers('getTxByHash', () => { w.node.room10 = false; }), /the node build changed during the proof/],
    'a head below the end': [() => { w.node.head -= 1; }, /can be decided once block 28 is confirmed/],
    'a process that ends between two reads': [block(20, () => { throw new TypeError('TEST the process ended'); }), /can never run/],
  };
  const { head } = w.node, reset = () => { gate = null; Object.assign(w.node, { reply: base, head, room10: true }); };
  // An inconclusive search ends reuse of the linked blocks. The next check must read block 20 again,
  // including when the node stops answering during the approval.
  const interruptProof = async (change) => {
    const [row] = await w.rows(lost.hash);
    w.control.notFound = NOT_FOUND.bare;
    try {
      await assert.rejects(proveCreateEnded({ source: w.world.session.transport, row, signed: lost, address: w.address }),
        { code: 'indeterminate', message: /does not clearly show/ });
    } finally { w.control.notFound = NOT_FOUND.searched; }
    change();
  };
  for (const [name, [change, message]] of Object.entries(FAULTS)) {
    const asked = w.approvals();
    await interruptProof(change);
    await assert.rejects(w.publish(), { code: 'indeterminate', message }, `${name}: before it is asked`);
    assert.deepEqual([w.effects(), w.approvals()], [[1, 1], asked], `${name}: nothing is asked, signed or sent`);
    reset();
    if (name.startsWith('a process')) await w.world.restart();
    // The same while the approval is open: it was asked, and nothing is signed.
    gate = () => interruptProof(change);
    await assert.rejects(w.publish(), { code: 'indeterminate', message }, `${name}: while the approval is open`);
    assert.deepEqual([w.effects(), w.approvals()], [[1, 1], asked + 1], `${name}: nothing is signed or sent`);
    reset();
  }
  assert.equal((await w.publish()).status, 'present', 'the whole proof lets it be signed');
  assert.deepEqual(w.effects(), [2, 2]);
  await assertReplacedOnce(w, lost, 'after the whole proof');
});

test('a lost Listing whose resend was lost too is released by the same proof', { timeout: ROW_TIMEOUT_MS }, async (t) => {
  const w = await lostWorld(t), lost = await w.lose();
  drop(w, lost);
  w.clock.time += GAP;
  assert.equal((await w.publish()).status, 'indeterminate');
  assert.deepEqual([w.effects(), (await w.recovery(lost.hash)).reason], [[1, 2], 'sent_again']);
  await w.over();
  w.control.next = 'lands';
  assert.equal((await w.publish()).status, 'present', 'one publish releases and replaces it');
  assert.deepEqual(w.effects(), [2, 3]);
  await assertReplacedOnce(w, lost, 'after a resend');
  assert.equal((await w.publishNext()).status, 'present');
  assert.deepEqual(w.effects(), [3, 4]);
});

test('a write that landed under its own number and is shown late is never signed again', { timeout: ROW_TIMEOUT_MS }, async (t) => {
  // It lands with its first send, or long after it from another node's pool.
  for (const late of [false, true]) {
    const w = await lostWorld(t, { next: late ? 'forgotten' : 'hidden' }), lost = await w.lose();
    const once = async (status, message) => {
      assert.equal((await w.publish()).status, status, message);
      assert.deepEqual([w.effects(), w.approvals()], [[1, 1], 1], `${message}: nothing is asked, signed or sent`);
    };
    if (late) {
      await once('indeterminate', 'its number is free');
      w.node.applied.set(lost.hash, lost);
      w.node.nonce = lost.content.nonce;
      w.control.hidden.add(lost.hash);
    }
    await once('indeterminate', 'its number is used and the node does not show it');
    await assertHeld(w, lost, 'number_used_other_not_found');
    w.control.history = () => jsonResponse(ok([nodeTransactionAnswer(lost)]));
    await once('indeterminate', 'the history shows it first');
    await assertHeld(w, lost, 'write_seen_in_history');
    w.control.hidden.clear();
    await once('present', 'the node shows it');
    assert.deepEqual([w.programs(), Object.hasOwn(await w.intent(), 'supersedes')], [[lost.hash], false]);
    w.control.next = 'lands';
    assert.equal((await w.publishNext()).status, 'present');
    assert.deepEqual(w.effects(), [2, 2]);
  }
});

test('a landed write frees the wallet once the node shows it included, and not before a newer node shows its recorded result', { timeout: ROW_TIMEOUT_MS }, async (t) => {
  // Older nodes name the block alone, some with the last checked one; newer nodes also the next block, once that has recorded the result.
  const { withoutResult: [block, checked], pending, committed } = nodeInclusionForms(1);
  for (const [form, included] of Object.entries({ block, checked, committed })) {
    const w = await lostWorld(t, { next: 'hidden' }), lost = await w.lose();
    const shows = (response) => { w.control.shown.set(lost.hash, { result: 200, response, require_reply: false, extra: '' }); };
    assert.equal((await w.held()).write.hash, lost.hash, `${form}: the node does not show it`);
    w.control.hidden.clear();
    if (included === committed) {
      // The write is in a block whose result is not recorded yet, so it still holds the wallet and its Listing does not count.
      shows(pending);
      assert.equal((await w.publish()).status, 'indeterminate', 'its result is not recorded');
      assert.equal((await w.held()).write.hash, lost.hash, 'its result is not recorded: the write still holds the wallet');
      assert.deepEqual([w.effects(), w.approvals(), w.programs()], [[1, 1], 1, [lost.hash]], 'its result is not recorded: nothing is asked, signed or sent');
    }
    shows(included);
    assert.equal((await w.publish()).status, 'present', form);
    assert.deepEqual(await w.held(), { state: 'free' }, form);
    assert.deepEqual([w.effects(), w.approvals(), w.programs()], [[1, 1], 1, [lost.hash]], `${form}: a read signs, asks and sends nothing`);
    w.control.next = 'lands';
    assert.equal((await w.publishNext()).status, 'present', form);
    assert.deepEqual(w.effects(), [2, 2], form);
  }
});

test('a used number holds the wallet whatever the history shows, and says why', { timeout: ROW_TIMEOUT_MS }, async (t) => {
  const w = await lostWorld(t), lost = await w.lose();
  drop(w, lost);
  w.clock.time += GAP;
  await w.publish();
  const other = w.spend(), before = await w.rows(lost.hash), { stage, projectionHash } = await w.recovery(lost.hash);
  assert.equal(stage, 'issued');
  // Its bytes would be due again, so only the used number keeps them back.
  w.clock.time += 100 * GAP;
  const stranger = nodeTransactionAnswer({ hash: 'a5'.repeat(32), signature: null, content: { type: 'native', from: STRANGER, to: w.address, from_ed25519_address: STRANGER, amount: 1, nonce: 4, timestamp: 1, data: [] } });
  const { timeout } = AbortSignal, slow = { read: false };
  t.mock.method(AbortSignal, 'timeout', (ms) => timeout.call(AbortSignal, slow.read && ms === 10_000 ? 20 : ms));
  const waits = (row) => new Promise((_, reject) => {
    const alive = setInterval(() => {}, 1000);
    row.signal.addEventListener('abort', () => { clearInterval(alive); reject(row.signal.reason); });
  });
  const reset = () => { Object.assign(w.control, { history: null, number: null, reads: [] }); w.control.shown.clear(); w.control.notFound = NOT_FOUND.searched; slow.read = false; t.mock.timers.reset(); };
  const base = w.node.reply;
  const HOLDS = {
    'an empty history': ['number_used_other_not_found', () => { w.control.history = () => jsonResponse(ok([])); }, 1],
    'other rows on every page': ['number_used_other_not_found', () => { w.control.history = (rows, { limit }) => jsonResponse(ok(Array(limit).fill(stranger))); }, 25],
    'two rows at the number': ['number_used_other_not_found', () => { w.control.history = (rows) => jsonResponse(ok([...rows, ...rows])); }, 1],
    'a history error': ['number_used_read_failed', () => { w.control.history = () => reply(503, 'TEST-unavailable'); }, 1],
    'pages of nine seconds each': ['number_used_read_failed', () => {
      t.mock.timers.enable({ apis: ['setTimeout'] });
      w.control.history = () => { t.mock.timers.tick(9000); return jsonResponse(ok([stranger])); };
    }, 7],
    'a number read of more than ten seconds': ['number_used_read_failed', () => {
      slow.read = true;
      w.node.reply = (row) => (row.body?.params?.[0]?.message === 'getAddressNonce' ? waits(row) : base(row));
    }, 0],
    'an account number that cannot be read': ['number_used_read_failed', () => { w.control.number = () => reply(200, 'TEST-not-a-number'); }, 0],
    'the other transaction, and a node that does not clearly know nothing of the write': ['number_used_proof_refused', () => { w.control.notFound = { ...NOT_FOUND.searched, extra: { reason: 'not_found', checkedThroughBlock: 2 } }; }, 1],
    'the other transaction, with nothing missing': ['number_used_proof_refused', () => {}, 1],
  };
  for (const [name, [reason, change, pages]] of Object.entries(HOLDS)) {
    reset();
    change();
    await assertHeld(w, lost, reason, name);
    assert.equal(timesIn(w.control.reads, 'getTransactionHistory'), pages, `${name}: ${pages} pages`);
    assert.equal(w.control.reads.includes(`getTxByHash ${other}`), false, `${name}: the other transaction is no proof`);
    w.node.reply = base;
    assert.deepEqual([await w.rows(lost.hash), w.effects(), w.approvals()], [before, [1, 2], 1], `${name}: nothing changed, asked, signed or sent`);
    assert.deepEqual(await w.recovery(lost.hash), { stage, projectionHash, reason }, `${name}: only the reason is new`);
  }
  // Only its own inclusion ends it here.
  reset();
  w.node.applied.set(lost.hash, lost);
  w.control.next = 'lands';
  assert.equal((await w.publishNext()).status, 'present');
  assert.deepEqual([w.effects(), await w.held()], [[2, 3], { state: 'free' }]);
});

test('a reason kept before the first resend does not stop that resend', { timeout: ROW_TIMEOUT_MS }, async (t) => {
  const w = await lostWorld(t), lost = await w.lose();
  w.control.number = () => reply(200, 'TEST-not-a-number');
  await assertHeld(w, lost, 'number_used_read_failed');
  assert.equal((await w.recovery(lost.hash)).stage, 'held');
  w.control.number = null;
  drop(w, lost);
  w.control.next = 'lands';
  w.clock.time += GAP;
  assert.equal((await w.publish()).status, 'present');
  assert.deepEqual([w.node.broadcasts, w.effects()], [[lost, lost], [1, 2]], 'the same bytes went out');
});

test('a replaced write seen after all signs nothing', { timeout: 2 * ROW_TIMEOUT_MS }, async (t) => {
  const confirmed = (w, lost) => { w.node.applied.set(lost.hash, lost); };
  const pending = (w, lost) => { w.control.shown.set(lost.hash, SHOWN.pending); };
  for (const [name, show] of Object.entries({ pending, confirmed })) {
    // Before the new write is prepared: nothing is asked.
    const early = await lostWorld(t), first = await early.lose();
    await early.over();
    early.control.next = 'lands';
    assert.ok(isDeadRefusedCreate(await early.read(active)));
    show(early, first);
    const outcome = await early.publish().then(({ status }) => status, ({ code }) => code);
    // Shown in a block, the lost write is the one record of its address.
    assert.ok((show === confirmed ? ['present'] : ['indeterminate', 'readback_unverified']).includes(outcome), `${name}: ${outcome}`);
    assert.deepEqual([early.effects(), early.approvals()], [[1, 1], 1], `${name}: before it is prepared`);
    if (show === confirmed) assert.deepEqual([early.programs(), (await early.intent()).stage], [[first.hash], 'verified'], name);

    // While the approval is open: asked once, then nothing is signed.
    let opened = null;
    const open = await lostWorld(t, { approve: settlingApproval({ gate: async () => { await opened?.(); } }) }), lost = await open.lose();
    await open.over();
    open.control.next = 'lands';
    opened = () => show(open, lost);
    await assert.rejects(open.publish(), (error) => ['indeterminate', 'readback_unverified'].includes(error.code), name);
    assert.deepEqual([open.effects(), open.approvals()], [[1, 1], 2], `${name}: while the approval is open`);
    // The replacement is stored and unsigned now: publishing it again reads the lost write first and asks nothing while it shows.
    opened = null;
    await assert.rejects(open.publish(), (error) => ['indeterminate', 'readback_unverified'].includes(error.code), name);
    assert.deepEqual([open.effects(), open.approvals()], [[1, 1], 2], `${name}: before the stored replacement is asked for again`);
    open.control.shown.clear();
    open.node.applied.delete(lost.hash);
    if (show === confirmed) {
      // A write that was read back from a block is never replaced, also when the node knows nothing of it later.
      await assert.rejects(open.publish(), (error) => ['indeterminate', 'readback_unverified'].includes(error.code), name);
      assert.deepEqual([open.effects(), open.approvals()], [[1, 1], 2], `${name}: nothing is asked or signed again`);
      continue;
    }
    // Once the node knows nothing of it again, the same link goes on with one more approval.
    assert.equal((await open.publish()).status, 'present', name);
    assert.deepEqual([open.effects(), open.approvals()], [[2, 2], 3], name);
    await assertReplacedOnce(open, lost, name);
  }
  // After the new write is sent, the lost one is listed as failed: nothing more is made.
  const w = await lostWorld(t), lost = await w.lose();
  await w.over();
  w.control.next = 'lands';
  assert.equal((await w.publish()).status, 'present');
  const replaced = await w.intent(), base = w.node.reply;
  w.node.reply = (row) => {
    const call = row.body?.params?.[0];
    if (call?.data?.hash !== lost.hash) return base(row);
    return call.message === 'getTransactionStatus' ? reply(200, { state: 'included', blockNumber: 1 }) : reply(200, nodeTransactionAnswer(lost, { status: 'failed' }), null);
  };
  assert.equal((await w.publish()).status, 'present');
  assert.equal((await w.publishNext()).status, 'present');
  assert.deepEqual([w.effects(), (await w.intent()).hash], [[3, 3], replaced.hash]);
});

const eventsIn = (file) => readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
const signaturesIn = (file) => eventsIn(file).at(-1).events.filter((event) => event === 'sign').length;
// `signatures` counts what the key signed for both writes, `sends` every broadcast of them, and `wait` is the time after the crash.
// A recorded signature with no send recorded never goes out, and no other one is made for the same replacement:
// the address stays unpublished and that signature holds the wallet even before a transport row exists.
const CUTS = {
  blocks: {}, proof: {}, 'between the rows': {}, released: {}, prepared: {}, approved: {},
  // The key signed and the history does not say so: a signed transaction may exist, so the write is held and nothing is signed again.
  unrecorded: { signed: 2, sends: 1, wait: 1000, end: 'indeterminate', state: 'free', recorded: 0 },
  signed: { signed: 2, sends: 1, wait: GAP, end: 'indeterminate', state: 'held' },
  kept: { signed: 2, sends: 1, wait: GAP, end: 'indeterminate', state: 'held' },
  // Read back as included: the wallet row it left is finished by the next write, and the status names it until then.
  sent: { signed: 2, sends: 3, wait: GAP, state: 'held' },
};
// A seller that lost its Listing and is killed at `cut` of its replacement; resolves its data directory, the node's state and its log files.
async function crashAt(t, cut) {
  const directory = privateDataDirectory(t), files = privateDataDirectory(t), stateFile = join(files, 'chain.json'), logFile = join(files, 'log.jsonl');
  const child = fork(CHILD, [directory, stateFile, cut, logFile], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  t.after(() => { child.kill('SIGKILL'); });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output += chunk; });
  assert.deepEqual(await once(child, 'close'), [null, 'SIGKILL'], `${cut}: ${output}`);
  return { directory, stateFile, logFile, output };
}
const filesIn = (directory) => readdirSync(directory, { recursive: true }).map((name) => join(directory, name)).filter((path) => statSync(path).isFile());
// The databases in `directory`, all found before any is opened: closing one removes its side files.
const databasesIn = (directory) => filesIn(directory).filter((path) => readFileSync(path).subarray(0, 15).toString() === 'SQLite format 3');
const signedIn = (row) => { const { bytes } = JSON.parse(row); return { bytes, ...JSON.parse(Buffer.from(bytes, 'base64').toString()) }; };
// Whether `text` holds anything of the signed transaction `tx`: its hash, its signature or its recorded bytes.
const holdsAny = (text, tx) => [tx.hash, tx.signature.data.replace(/^0x/, ''), tx.bytes].some((part) => text.includes(part));
const UNANSWERED = /^the wallet did not answer for Listing .* so a signed transaction may exist\. It is held and nothing is signed again/;
// The saved intent without the closing block that the hold's own proof may save beside it.
const heldIntent = async (w) => { const intent = { ...await w.intent() }; delete intent.unansweredBlock; return intent; };

test('a crash at any point of a release makes one replacement', { timeout: 5 * ROW_TIMEOUT_MS }, async (t) => {
  for (const [cut, { signed = 1, signatures = 2, sends = 2, wait = 0, end = 'present', state = 'free', recorded = 1 }] of Object.entries(CUTS)) {
    const { directory, stateFile, logFile } = await crashAt(t, cut);
    assert.equal(signaturesIn(logFile), signed, `${cut}: signed before the crash`);
    const w = await lostWorld(t, { next: 'lands', directory, node: replayNode(stateFile), options: { journalMode: 'open' },
      manualOperator: cut === 'sent' ? async () => true : null }), [lost] = w.node.broadcasts;
    if (cut === 'sent') drop(w, w.node.broadcasts.at(-1));
    w.clock.time += wait;
    for (let run = 0; run < 2; run += 1) {
      const { status, reason } = await w.publish();
      assert.equal(status, end, `${cut}: run ${run}`);
      if (cut === 'unrecorded') assert.match(reason, UNANSWERED);
      if (cut === 'kept') assert.match(reason, /\(pending: it was signed and no record says that it was sent\)/);
      if (cut === 'signed') assert.match(reason, /^the replacement [0-9a-f]{64} was signed and no record says that it was sent; it is not signed again, a person must decide$/);
    }
    const report = await w.held();
    assert.deepEqual([signed + w.effects()[0], w.node.broadcasts.length, report.state], [signatures, sends, state], `${cut}: signatures, sends and wallet`);
    if (cut === 'signed') {
      const entries = await w.world.session.transport.journal.entries();
      const [, row] = entries.find(([key, value]) => key.startsWith('eb/') && value.state === 'signed' && value.operationId === `demo/replacement/${lost.hash}`);
      const tx = signedIn(JSON.stringify(row));
      assert.notEqual(tx.hash, lost.hash);
      assert.deepEqual([report.write.kind, report.write.hash, report.write.nonce], ['Listing', tx.hash, tx.content.nonce]);
    }
    if (cut === 'sent') assert.equal(w.approvals(), 0, 'the recorded approval covers the exact resend');
    assert.equal(await w.signedAs(`demo/replacement/${lost.hash}`), recorded, `${cut}: the recorded signatures of the replacement`);
    if (end === 'present') await assertReplacedOnce(w, lost, cut);
    else assert.equal((await w.intent()).supersedes.hash, lost.hash, cut);
    for (const row of await w.rows(lost.hash)) assert.equal(row.stage, 'failed', `${cut}: both rows are finished`);
    if (cut === 'sent') assert.deepEqual([(await w.publishNext()).status, (await w.held()).state], ['present', 'free'], `${cut}: the next write goes through`);
  }
});

test('a replacement whose signature nobody has after a crash is held at its account number and not signed again', { timeout: ROW_TIMEOUT_MS }, async (t) => {
  const { directory, stateFile, logFile, output } = await crashAt(t, 'unrecorded'), row = eventsIn(logFile).at(-1).row.find((text) => text.startsWith('{')), first = signedIn(row);
  for (const path of [...filesIn(directory), stateFile]) assert.equal(holdsAny(readFileSync(path, 'latin1'), first), false, `${path} holds nothing of the first signature`);
  assert.equal(holdsAny(output, first), false, 'nothing of it was printed');
  const w = await lostWorld(t, { next: 'lands', directory, node: replayNode(stateFile), options: { journalMode: 'open' } }), [lost] = w.node.broadcasts;
  w.clock.time += 1000;
  for (let run = 0; run < 2; run += 1) {
    const { status, reason } = await w.publish();
    assert.equal(status, 'indeterminate');
    assert.match(reason, UNANSWERED);
    w.clock.time += 1000;
  }
  assert.equal(JSON.parse(row).operationId, `demo/replacement/${lost.hash}`);
  assert.equal((await w.intent()).transaction.content.nonce, first.content.nonce);
  assert.deepEqual([w.approvals(), w.effects(), await w.signedAs(`demo/replacement/${lost.hash}`)], [0, [0, 1], 0], 'nothing is asked, signed or sent');
});

test('a crash before recording a replacement signature cannot move the operation to another number', { timeout: ROW_TIMEOUT_MS }, async t => {
  const { directory, stateFile, logFile } = await crashAt(t, 'unrecorded');
  const { operationId } = JSON.parse(eventsIn(logFile).at(-1).row.find(text => text.startsWith('{')));
  const w = await lostWorld(t, { next: 'lands', directory, node: replayNode(stateFile), options: { journalMode: 'open' } });
  const intent = await w.intent();
  assert.equal(operationId, `demo/replacement/${intent.supersedes.hash}`);
  w.spend();
  await w.world.restart();
  w.clock.time += 1000;
  assert.equal((await w.publish()).status, 'indeterminate');
  assert.deepEqual(await heldIntent(w), intent);
  assert.deepEqual([w.approvals(), w.effects(), await w.signedAs(operationId)], [0, [0, 1], 0]);
});

test('after a crash with an unrecorded signature a different Listing conflicts and the original stays held when its number is spent', { timeout: ROW_TIMEOUT_MS }, async (t) => {
  const { directory, stateFile, logFile } = await crashAt(t, 'unrecorded');
  const row = eventsIn(logFile).at(-1).row.find(text => text.startsWith('{'));
  const { operationId } = JSON.parse(row), first = signedIn(row);
  const w = await lostWorld(t, { next: 'lands', directory, node: replayNode(stateFile), options: { journalMode: 'open' } }), [lost] = w.node.broadcasts;
  const intent = await w.intent();
  assert.equal(operationId, `demo/replacement/${lost.hash}`);
  assert.equal(intent.supersedes.hash, lost.hash);
  assert.equal(intent.transaction.content.nonce, first.content.nonce);
  w.clock.time += 1000;
  const other = await settled(publishListing(w.world, { ...w.listing, artifact: fixtureListing(w.world.signer, { now: T0 + 1000 }) }, () => true));
  assert.equal(other.code, 'conflict');
  assert.deepEqual([w.effects(), w.approvals()], [[0, 1], 0], 'another Listing asks and signs nothing');
  w.spend();
  assert.equal(w.node.nonce, first.content.nonce);
  await w.world.restart();
  assert.equal((await w.publish()).status, 'indeterminate');
  assert.deepEqual(await heldIntent(w), intent);
  assert.deepEqual([w.approvals(), w.effects(), await w.signedAs(operationId)], [0, [0, 1], 0]);
});

// The transactions the transport's journal in `directory` records as signed, read by a connection of its own.
function recordedIn(directory) {
  const found = [];
  for (const path of databasesIn(directory)) {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      if (db.prepare("SELECT name FROM sqlite_master WHERE name = 'records'").get()) found.push(...db.prepare("SELECT value FROM records WHERE key LIKE 'eb/%/signed'").all().map(({ value }) => signedIn(value).hash));
    } finally { db.close(); }
  }
  return found;
}

test('the node first sees a replacement when its signature is recorded', { timeout: ROW_TIMEOUT_MS }, async (t) => {
  const w = await lostWorld(t);
  await w.lose();
  await w.over();
  w.control.next = 'lands';
  let recorded = null;
  w.world.trace.onEvent({ event: 'node:confirmTx' }, () => { recorded = recordedIn(w.world.directory); });
  assert.equal((await w.publish()).status, 'present');
  assert.ok(recorded.includes(w.node.broadcasts[1].hash));
});

test('a replacement whose record was saved without the save answering is not signed again', { timeout: ROW_TIMEOUT_MS }, async (t) => {
  const w = await lostWorld(t), { run } = StatementSync.prototype, { exec } = DatabaseSync.prototype;
  const lost = await w.lose();
  await w.over();
  w.control.next = 'lands';
  let unanswered = null, lostAnswers = 0;
  const writes = t.mock.method(StatementSync.prototype, 'run', function runAndMark(...values) {
    if (values.some((value) => typeof value === 'string' && value.startsWith('eb/')) && values.some((value) => typeof value === 'string' && value.includes('"state":"signed"'))) unanswered = 'COMMIT';
    return Reflect.apply(run, this, values);
  });
  const commits = t.mock.method(DatabaseSync.prototype, 'exec', function execAndLose(sql) {
    const answer = Reflect.apply(exec, this, [sql]);
    if (sql === unanswered) { unanswered = null; lostAnswers += 1; throw new Error('TEST the commit did not answer'); }
    return answer;
  });
  const first = await settled(w.publish());
  writes.mock.restore();
  commits.mock.restore();
  assert.equal(lostAnswers, 1);
  assert.notEqual(first.value?.status, 'present');
  const before = w.effects(), asked = w.approvals();
  assert.equal(await w.signedAs(`demo/replacement/${lost.hash}`), 1, 'the record is there');
  for (let again = 0; again < 2; again += 1) {
    w.clock.time += GAP;
    const { value } = await settled(w.publish());
    assert.equal(value?.status, 'indeterminate');
    assert.match(value.reason, /was signed and no record says that it was sent/);
  }
  assert.deepEqual([w.effects(), w.approvals()], [before, asked], 'nothing more is asked, signed or sent');
  assert.equal(w.node.broadcasts.length, 1);
});

test('a replacement whose signature cannot be recorded is not sent, kept or printed', { timeout: ROW_TIMEOUT_MS }, async (t) => {
  const w = await lostWorld(t), printed = [], { run } = StatementSync.prototype;
  await w.lose();
  await w.over();
  w.control.next = 'lands';
  let first = null;
  const writes = t.mock.method(StatementSync.prototype, 'run', function runOrFail(...values) {
    const row = values.find((value) => typeof value === 'string' && value.includes('"state":"signed"'));
    if (row !== undefined && values.some((value) => typeof value === 'string' && value.startsWith('eb/'))) { first ??= signedIn(row); throw new Error('TEST the disk is full'); }
    return Reflect.apply(run, this, values);
  });
  for (const name of ['error', 'warn', 'log', 'info', 'debug']) t.mock.method(console, name, (...values) => { printed.push(...values.map((value) => inspect(value, { depth: Infinity, showHidden: true, maxStringLength: Infinity }))); });
  const outcome = await settled(w.publish()), confirmed = JSON.stringify(w.node.confirms ?? []);
  writes.mock.restore();
  assert.notEqual(first, null, 'the key signed');
  assert.notEqual(outcome.value?.status, 'present');
  assert.deepEqual([w.node.broadcasts.length, holdsAny(confirmed, first)], [1, false], 'the node saw nothing of it');
  assert.equal(holdsAny(`${printed.join('\n')}\n${inspect(outcome, { depth: Infinity, maxStringLength: Infinity })}`, first), false, 'nothing of it was printed or answered');
  for (const path of filesIn(w.world.directory)) assert.equal(holdsAny(readFileSync(path, 'latin1'), first), false, `${path} holds nothing of it`);
});

test('a replacement is not signed while its history cannot be read', { timeout: ROW_TIMEOUT_MS }, async (t) => {
  const { directory, stateFile } = await crashAt(t, 'signed');
  let changed = 0;
  for (const path of databasesIn(directory)) {
    const db = new DatabaseSync(path);
    try {
      if (db.prepare("SELECT name FROM sqlite_master WHERE name = 'records'").get()) changed += Number(db.prepare("UPDATE records SET value = replace(value, 'demo/replacement/', 'demo/replacemenT/') WHERE key LIKE 'eb/%/signed' AND value LIKE '%demo/replacement/%'").run().changes);
    } finally { db.close(); }
  }
  assert.ok(changed > 0, 'the record of the signature was changed');
  const node = replayNode(stateFile), asked = [];
  const outcome = await settled((async () => {
    const w = await lostWorld(t, { next: 'lands', directory, node, options: { journalMode: 'open' } });
    asked.push(w);
    return w.publish();
  })());
  assert.notEqual(outcome.value?.status, 'present');
  assert.match(inspect(outcome, { depth: Infinity }), /journal-integrity|cannot be read/);
  assert.equal(node.broadcasts.length, 1, 'only the lost write was ever sent');
  for (const w of asked) assert.deepEqual([w.effects()[0], w.approvals()], [0, 0], 'nothing is asked or signed');

  const pins = { network: 'TEST-network', chainIdentity: 'a'.repeat(64) }, owner = seller.address, operationId = 'demo/replacement/TEST', lane = nativeWalletLaneKey(pins, owner);
  const read = (entries) => signedHashOf({ entries }, { pins, owner, operationId, second: NOT_SAID }), made = signedTransaction({ from: owner, nonce: 1 });
  const [[key, record]] = signedHistory(made, { lane, operationId, states: ['signed'] });
  assert.equal(await read(async () => []), null);
  assert.equal(await read(async () => [[key, record]]), made.hash);
  for (const entries of [async () => { throw new Error('TEST-journal'); }, async () => [[key, { ...record, state: 'signeD' }]], async () => [[key, { ...record, bytes: 'TEST' }]],
    async () => [[key, { ...record, bytes: Buffer.from('{"hash":"TEST-hash"}').toString('base64') }]]]) {
    await assert.rejects(read(entries), { code: 'indeterminate', message: /^it is unknown whether this replacement was signed/ });
  }
});

// A Listing the node lost, proven over by the chain, and its replacement stopped at `at`: once the operator approved it
// ('approved', before anything is signed) or while the node confirms it ('confirmTx', after the signature), or withheld there by the
// purchase hold ('held', which records no stop). That is over and the seller restarted. `publish(listingId?)` and `resume()` are the publisher and the explicit Listing resume of the restarted seller.
async function stoppedReplacement(t, at) {
  const stop = { on: false, armed: false };
  const scripted = replayNode();
  const w = await listingResumeWorld(t, { node: scripted, deployment: lostDeployment(t, scripted), stopped: () => stop.on, operator: async () => { if (stop.armed && at === 'approved') stop.on = true; return true; } });
  const control = losingNode(w);
  assert.ok((await w.publish()).error, 'the first Listing is lost');
  const [lost] = structuredClone(w.node.broadcasts), operationId = `demo/replacement/${lost.hash}`;
  const kept = { logicalAddress: await w.logicalAddress(), artifactKind: 'Listing' };
  await passWindow(w.node, () => w.anchor.readRetained(kept));
  control.next = 'lands';
  stop.armed = true;
  w.onNode((message) => {
    if (message !== 'confirmTx') return;
    if (at === 'confirmTx') stop.on = true;
    if (at === 'held') setPurchaseAdmission('held');
  });
  const stopped = await w.publish();
  w.onNode(null);
  setPurchaseAdmission('testnet-tp1');
  assert.deepEqual([stop.on, stopped.value], [at !== 'held', undefined], 'the replacement was stopped');
  Object.assign(stop, { on: false, armed: false });
  const logicalAddress = await w.logicalAddress(), publication = await w.operationId();
  await w.world.restart();
  // Each pass over the same signed bytes records them again, so `signed` counts the different ones.
  const rows = () => createEffectHistoryReader(w.world.session.transport.journal).readOperation({ lane: w.lane, operationId });
  return { w, lost, logicalAddress, publication, signed: async () => new Set((await rows()).filter(({ state }) => state === 'signed').map(({ artifactHash }) => artifactHash)).size, dispatch: async () => classifyDispatchHistory(await rows()).status,
    intent: async () => (await w.world.session.artifactJournal.entries()).map(([, row]) => row).find((row) => row?.input?.logicalAddress === logicalAddress),
    publish: (listingId) => { const draft = listingDraft(w.world); return settled(listingPublisher(w.world)(listingId ? { ...draft, listingId } : draft)); },
    resume: () => settled(resumeDevnetDemoListingPublication({ anchor: w.world.port.artifactAnchor, logicalAddress })),
    effects: () => [w.signatures.length, w.node.broadcasts.length] };
}

test('a replacement stopped after its signature goes out once, by the explicit resume of its own operation', { timeout: ROW_TIMEOUT_MS }, async (t) => {
  const { w, lost, signed, dispatch, intent, publish, resume, effects } = await stoppedReplacement(t, 'confirmTx');
  assert.deepEqual([effects(), await signed(), await dispatch(), (await intent()).supersedes.hash], [[2, 1], 1, 'never-transmitted', lost.hash], 'signed once and not sent');
  const { asks } = w.approvals();
  for (let run = 0; run < 2; run += 1) assert.ok((await publish()).error, `run ${run}: publishing again does not send it`);
  assert.deepEqual([effects(), w.approvals().asks, await dispatch()], [[2, 1], asks, 'never-transmitted'], 'nothing is asked, signed or sent');
  const sent = await resume();
  assert.equal(sent.error, undefined, `${sent.code} ${sent.error?.message}`);
  const [first, replacement, ...more] = w.node.broadcasts;
  assert.deepEqual([first, more, sent.value.txRef], [lost, [], replacement.hash]);
  assert.notEqual(replacement.hash, lost.hash);
  assert.deepEqual([effects(), w.approvals().asks, await signed()], [[2, 2], asks + 1, 1], 'one new approval, no new signature');
  assert.equal((await resume()).code, 'not_resumable');
  assert.equal((await publish()).value?.txRef, replacement.hash, 'publishing it again reads it back');
  assert.deepEqual([effects(), await signed(), (await intent()).hash], [[2, 2], 1, replacement.hash], 'never a second signature or replacement');
});

test('listing publish sends a withheld replacement in a pass that names its Listing too, and leaves a stopped one to the explicit resume', { timeout: 2 * ROW_TIMEOUT_MS }, async (t) => {
  for (const at of ['confirmTx', 'held']) {
    const { w, lost, logicalAddress, publication, signed, effects } = await stoppedReplacement(t, at), { port, session, signer } = w.world;
    const history = await readListingCreateHistory({ transport: session.transport, address: session.address, logicalAddress });
    const own = { operationId: `demo/replacement/${lost.hash}`, suspensionOf: [publication] }, opened = [];
    assert.deepEqual([history.signed.operationId, history.signed.suspensionOf], [own.operationId, own.suspensionOf], at);
    const { code } = await settled(dispatchRetainedListingCreate({ session, history, signer, approve: async () => true, currentAuthorization: () => true,
      runCreate: (operation, work) => { opened.push(operation); return port.runCreate(operation, work); } }));
    assert.deepEqual(opened.map(({ operationId, suspensionOf }) => ({ operationId, suspensionOf })), [own], at);
    if (at === 'confirmTx') assert.deepEqual([code, effects(), await signed()], ['seller_stopped', [2, 1], 1], 'a recorded stop refuses it and nothing is sent');
    else assert.deepEqual([code, effects(), await signed(), w.node.broadcasts[1].hash], [undefined, [2, 2], 1, history.signed.tx.hash], 'the kept bytes go out once');
  }
});

test('a replacement stopped before its signature is never signed, by a resume or by publishing it again', { timeout: ROW_TIMEOUT_MS }, async (t) => {
  const { w, lost, signed, intent, publish, resume, effects } = await stoppedReplacement(t, 'approved');
  assert.deepEqual([effects(), await signed(), (await intent()).supersedes.hash], [[1, 1], 0, lost.hash], 'nothing was signed');
  const { asks } = w.approvals();
  assert.equal((await resume()).code, 'not_resumable');
  for (let run = 0; run < 2; run += 1) assert.ok((await publish()).error, `run ${run}`);
  assert.deepEqual([effects(), await signed()], [[1, 1], 0], 'nothing is signed or sent');
  assert.equal((await publish('fixture-next')).error, undefined, 'the wallet is free for a new Listing');
  assert.deepEqual([effects(), await signed(), w.approvals().asks > asks], [[2, 2], 0, true]);
});

test('two processes release once and make one replacement', { timeout: ROW_TIMEOUT_MS }, async (t) => {
  const files = privateDataDirectory(t), stateFile = join(files, 'chain.json');
  const w = await lostWorld(t, { node: replayNode(stateFile) }), lost = await w.lose();
  await w.over();
  const children = ['a', 'b'].map((name) => {
    const chain = join(files, `chain-${name}.json`), log = join(files, `log-${name}.jsonl`);
    copyFileSync(stateFile, chain);
    const child = fork(CHILD, [w.world.directory, chain, 'race', log], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] }), run = { child, chain, log, stderr: '' };
    t.after(() => { child.kill('SIGKILL'); });
    child.stderr.on('data', (chunk) => { run.stderr += chunk; });
    return run;
  });
  const exits = children.map(({ child }) => once(child, 'exit'));
  const both = (said) => Promise.all(children.map(async (run, index) => {
    const [message] = await Promise.race([once(run.child, 'message'), exits[index]]);
    assert.equal(message, said, run.stderr);
  }));
  // Both publish at once, and both wait with an open approval for the same replacement before either may sign.
  for (const said of ['ready', 'asked']) {
    await both(said);
    for (const { child } of children) child.send('go on');
  }
  for (const [index, exit] of exits.entries()) assert.deepEqual(await exit, [0, null], children[index].stderr);
  const outcomes = children.map(({ log }) => eventsIn(log).at(-1).outcome);
  assert.equal(children.reduce((sum, { log }) => sum + signaturesIn(log), 0), 1, `one new signature: ${outcomes.join(', ')}`);
  assert.equal(children.reduce((sum, { chain }) => sum + JSON.parse(readFileSync(chain, 'utf8')).broadcasts.length - 1, 0), 1, 'one new broadcast');
  assert.ok(outcomes.includes('present'), outcomes.join(', '));
  assert.equal((await w.intent()).supersedes.hash, lost.hash);
  for (const row of await w.rows(lost.hash)) assert.equal(row.stage, 'failed');
});

test('a replacement that is lost too and whose number another transaction used stays held, and nothing more is signed', { timeout: ROW_TIMEOUT_MS }, async (t) => {
  const w = await lostWorld(t), lost = await w.lose();
  await w.over();
  assert.equal((await w.publish()).status, 'indeterminate', 'the replacement is lost');
  const { hash } = await w.intent();
  assert.notEqual(hash, lost.hash);
  w.spend();
  w.control.next = 'lands';
  for (let run = 0; run < 2; run += 1) {
    const answer = await w.publish();
    assert.deepEqual([answer.status, isDeadRefusedCreate(answer), w.effects()], ['indeterminate', false, [2, 2]], answer.reason);
    await assertHeld(w, { hash }, 'number_used_proof_refused');
  }
  assert.deepEqual([w.effects(), w.approvals(), (await w.intent()).hash], [[2, 2], 2, hash]);
});

test('a released write does not stand in the way of the resend of the next lost one', { timeout: ROW_TIMEOUT_MS }, async (t) => {
  const w = await lostWorld(t), lost = await w.lose();
  await w.over();
  assert.ok(isDeadRefusedCreate(await w.read(active)));
  assert.equal((await w.publishNext()).status, 'indeterminate', 'the next write is lost too');
  const next = w.node.broadcasts.at(-1);
  assert.notEqual(next.hash, lost.hash);
  assert.equal(next.content.nonce, lost.content.nonce);
  drop(w, next);
  w.control.next = 'lands';
  w.clock.time += GAP;
  assert.equal((await w.publish()).status, 'present');
  assert.deepEqual([w.effects(), w.node.broadcasts.map(({ hash }) => hash)], [[3, 4], [lost.hash, next.hash, next.hash, (await w.intent()).hash]]);
});

test('a write that may not be released holds the wallet and says so',{ timeout: ROW_TIMEOUT_MS }, async (t) => {
  const w = await lostWorld(t), lost = await w.lose(), { journal } = w.world.session.transport;
  for (const [key, row] of await journal.entries()) {
    if (key.startsWith('eb/') || row?.hash !== lost.hash) continue;
    const unmarked = { ...row };
    delete unmarked.storageWriteTries;
    await journal.put(key, unmarked);
  }
  w.spend();
  const before = await w.rows(lost.hash);
  await assertHeld(w, lost, 'release_not_allowed');
  assert.equal((await w.publish()).status, 'indeterminate');
  assert.equal((await w.recovery(lost.hash)).reason, 'release_not_allowed');
  assert.deepEqual([w.control.reads.includes('getTransactionHistory'), await w.rows(lost.hash), w.effects()], [false, before, [1, 1]], 'no search, change or send');
});

test('a refused write whose number is free holds the next write before anything is asked', { timeout: ROW_TIMEOUT_MS }, async (t) => {
  // The refused write is the wallet's current one, or its lanes already name later, finished writes.
  for (const later of [false, true]) {
    const w = await lostWorld(t, { next: 'refused' }), refused = await w.lose(), { transport, artifactJournal } = w.world.session;
    if (later) {
      for (const [key, row] of await artifactJournal.entries()) if (key.startsWith('demo/wallet/') && row?.hash === refused.hash) await artifactJournal.put(key, { ...row, stage: 'broadcast-accepted' });
      const { signedTransaction: { content } } = await transport.journal.get(`devnet/native-transfer/${refused.hash}`);
      const finished = { stage: 'observed', hash: 'f'.repeat(64), nonce: 0, signedTransaction: { ...refused, hash: 'f'.repeat(64), content: { ...content, nonce: 0 } } };
      for (const [key, row] of await transport.journal.entries()) if (key.startsWith('devnet/native-wallet/') && row?.hash === refused.hash) await transport.journal.put(key, { ...row, ...finished });
    }
    const approvals = w.approvals();
    w.control.next = 'lands';
    await assert.rejects(w.publishNext(), { code: 'indeterminate', message: later ? /^a refused seller CREATE requires readback \(pending\)/ : /wallet CREATE requires readback \(pending\)/ });
    assert.deepEqual([w.effects(), w.approvals()], [[1, 1], approvals], `later ${later}: nothing is asked, signed or sent`);
  }
});

test('the history rows of a replacement count as used room of its own write', () => {
  const key = 'demo/artifact/TEST', lost = 'a'.repeat(64), store = { maxRecords: 100_000, maxTotalBytes: 2 ** 30, maxValueBytes: 2 ** 20 };
  const facts = journalRowFacts(key, { input: { artifactKind: 'Listing' }, hash: 'b'.repeat(64), supersedes: { hash: lost } });
  const setAside = (operationId) => walletJournalReport({ transport: { ...store, rows: [{ key: 'eb/1', history: true, bytes: 100, facts: operationId }] },
    artifacts: { ...store, rows: [{ key, bytes: 100, facts }] }, openOrders: [], artifactKinds: ['Listing'], freeDisk: 2 ** 40 }).stores.find(({ store: name }) => name === 'history').rowsSetAside;
  assert.equal(setAside(`demo/replacement/${lost}`), setAside(key));
  assert.equal(setAside('demo/artifact/TEST-another'), setAside(key) + 1);
});

test('listing publish releases a lost Listing and publishes it again only with a new approval',{ timeout: ROW_TIMEOUT_MS }, async (t) => {
  const w = await commandWorld(t, { deployment: lostDeployment(t) });
  lostDeployment(t, w.node);
  const control = losingNode(w), losing = w.node.reply;
  // The node lists no program while it holds no storage write.
  const holdsProgram = () => [...w.node.applied.values()].some((tx) => tx.content.type === 'storageProgram');
  w.node.reply = (row) => (!holdsProgram() && row.body?.params?.[0]?.message === 'searchStoragePrograms' ? jsonResponse(ok([])) : losing(row));
  const run = () => w.run().then((stdout) => ({ stdout, error: null }), (error) => ({ stdout: '', error }));
  const effects = () => [w.signatures.length, w.node.broadcasts.length, w.asked.length, w.keySignatures.listing];
  assert.ok((await run()).error !== null);
  const asked = w.asked.length;
  assert.deepEqual(effects(), [1, 1, asked, 1]);
  await passWindow(w.node, run);
  assert.deepEqual(effects(), [1, 1, asked, 1], 'a run before the proof is whole asks and signs nothing');
  w.answer = false;
  assert.ok((await run()).error !== null, 'the operator refuses the replacement');
  assert.deepEqual(effects(), [1, 1, asked + 1, 1], 'it is asked once, and nothing is signed without the approval');
  w.answer = true;
  control.next = 'lands';
  const { stdout, error } = await run();
  assert.equal(error, null, error?.message);
  assert.match(stdout, /^listing: dacs1:/);
  assert.deepEqual(effects(), [2, 2, asked + 2, 1], 'the stored Listing signature is used again');
  assert.equal((await run()).error, null);
  assert.deepEqual(effects(), [2, 2, asked + 2, 1], 'a later run only reads it back');
});

test('a refused or unanswered Listing the chain proves over finishes the wallet row, replaces once and frees the next write', { timeout: 4 * ROW_TIMEOUT_MS }, async (t) => {
  for (const next of ['refused', 'unanswered']) {
    for (const restart of [true, false]) {
      const label = `${next} restart=${restart}`;
      const w = await lostWorld(t, { next }), lost = await w.lose();
      const walletRow = async () => (await w.world.session.artifactJournal.entries()).find(([key]) => key.startsWith('demo/wallet/'))?.[1];
      assert.equal((await walletRow())?.stage, 'broadcast-started', `${label}: wallet row stays started after ${next}`);
      assert.deepEqual([w.approvals(), w.effects()], [1, [1, 1]], `${label}: initial counts`);
      await w.over();
      if (!restart) {
        assert.ok(isDeadRefusedCreate(await w.read(active)), `${label}: active read releases transport row`);
        assert.equal((await w.held()).state, 'held', `${label}: status stays held while wallet row is broadcast-started`);
        assert.deepEqual([w.approvals(), w.effects()], [1, [1, 1]], `${label}: active read asks and signs nothing`);
      } else {
        await w.world.restart();
      }
      w.control.next = 'lands';
      const replaced = await w.publish();
      assert.equal(replaced.status, 'present', `${label}: ${replaced.reason}`);
      assert.deepEqual([w.approvals(), w.effects()], [2, [2, 2]], `${label}: one new approval, signature and send`);
      await assertReplacedOnce(w, lost, label);
      assert.equal((await walletRow())?.stage, 'broadcast-accepted', `${label}: wallet row finished`);
      assert.deepEqual(await w.held(), { state: 'free' }, `${label}: status is free once wallet row is accepted`);
      const unrelated = await w.publishNext();
      assert.equal(unrelated.status, 'present', `${label}: unrelated write passes wallet gate after status free`);
      assert.deepEqual([w.approvals(), w.effects(), w.node.broadcasts.map(({ content }) => content.nonce)], [3, [3, 3], [1, 1, 2]], `${label}: final counts`);
    }
  }
});

for (const proven of [false, true]) test(`a superseded wallet row whose readback is pending ${proven ? 'after its end was proven is not replaced' : 'stays held'}, with zero approvals and zero signatures`, { timeout: ROW_TIMEOUT_MS }, async (t) => {
  const w = await lostWorld(t, { next: 'refused' }), lost = await w.lose();
  const walletRow = async () => (await w.world.session.artifactJournal.entries()).find(([key]) => key.startsWith('demo/wallet/'))?.[1];
  assert.equal((await walletRow())?.stage, 'broadcast-started');
  if (proven) await w.over();
  assert.equal(isDeadRefusedCreate(await w.read(active)), proven);
  const [artifactKey, artifactRow] = (await w.world.session.artifactJournal.entries()).find(([, row]) => row?.input?.logicalAddress === w.listing.logicalAddress);
  const base = { ...artifactRow };
  for (const member of ['hash', 'signedTransaction', 'error']) delete base[member];
  await w.world.session.artifactJournal.put(artifactKey, { ...base, stage: 'intent', supersedes: { hash: lost.hash, transaction: lost, earlier: [] } });
  w.control.shown.set(lost.hash, SHOWN.pending);
  const beforeApprovals = w.approvals(), beforeEffects = w.effects();
  // The wallet's own row is read again before a replacement is prepared, and a pending answer holds it there.
  const refused = proven ? `the retained seller wallet CREATE requires readback (pending); write ${lost.hash}; its bytes are not sent again; last try: none` : /retained seller source transaction requires readback \(pending\)/;
  for (let round = 0; round < 2; round += 1) await assert.rejects(w.publish(), { code: 'indeterminate', message: refused });
  assert.deepEqual([w.approvals() - beforeApprovals, w.effects()[0] - beforeEffects[0], w.effects()[1] - beforeEffects[1]], [0, 0, 0]);
  if (proven) return;
  assert.equal((await w.held()).state, 'held');
  await assert.rejects(w.publishNext(), { code: 'indeterminate', message: /retained seller source transaction requires readback \(pending\)/ });
  assert.deepEqual([w.approvals() - beforeApprovals, w.effects()[0] - beforeEffects[0], w.effects()[1] - beforeEffects[1]], [0, 0, 0]);
  assert.equal((await w.held()).state, 'held');
  assert.equal((await walletRow())?.stage, 'broadcast-started');
});

test('read and readRetained never answer nothing signed when a replacement was signed before a crash or its history cannot be read', { timeout: 2 * ROW_TIMEOUT_MS }, async (t) => {
  const { directory, stateFile } = await crashAt(t, 'signed');
  const w = await lostWorld(t, { next: 'lands', directory, node: replayNode(stateFile), options: { journalMode: 'open' } });
  const before = [w.approvals(), ...w.effects()];
  for (const [name, call] of [['read', () => w.world.port.artifactAnchor.read(w.listing)], ['readRetained', () => w.world.port.artifactAnchor.readRetained(w.listing)]]) {
    const answer = await call();
    assert.equal(isProvenUnsignedAbsence(answer), false, `${name}: signed replacement must not read as proven unsigned`);
    assert.equal(answer.status, 'indeterminate', `${name}: ${answer.reason}`);
  }
  assert.deepEqual([w.approvals(), ...w.effects()], before, 'reads ask, sign and send nothing');

  // Corrupt the replacement's signing history entry: both reads reject indeterminate rather than answering unsigned.
  const entries = await w.world.session.transport.journal.entries();
  const [badKey, badRow] = entries.find(([key, row]) => key.startsWith('eb/') && row?.state === 'signed' && String(row.operationId).startsWith('demo/replacement/'));
  await w.world.session.transport.journal.put(badKey, { ...badRow, state: 'signeD' });
  for (const [name, call] of [['read', () => w.world.port.artifactAnchor.read(w.listing)], ['readRetained', () => w.world.port.artifactAnchor.readRetained(w.listing)]]) {
    await assert.rejects(call(), { code: 'indeterminate', message: /^it is unknown whether this replacement was signed/ }, name);
  }
});

test('README documents the 500-row search limit for number_used_other_not_found and that waiting does not help past it', () => {
  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  const row = readme.split('\n').find((line) => line.startsWith('| `number_used_other_not_found` |'));
  assert.ok(row, 'README documents number_used_other_not_found in the held-write table');
  assert.match(row, /\b500\b/, 'names the 500-row history search limit');
  assert.match(row, /waiting does not help/i, 'states that waiting does not help once the search ends at the limit');
});
