// A sent record of the seller's own that the chain never ran: once the last block that could run it has passed its bytes are closed and
// never go out again, and it is over when the chain shows, block by block, that it did not run. Its account number is not read. The real
// transport, boundary and durable journal run against the shared node that enforces the reference-block rule. No network, chain or funds.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { signedCreateContent, signedTransaction } from '../../../test/helpers/node-transaction-answer.mjs';
import { rc35UnknownStatus, rc35UnknownTransaction } from '../../../test/helpers/rc35-node-answer.mjs';
import { createReferenceBlockNode } from '../../../test/helpers/reference-block-node.mjs';
import { boundedCreateWorld } from './helpers/native-create-boundary.mjs';
import { JOB_IDS } from './helpers/native-create-world.mjs';
import { retireSignedCreate } from '../src/wallet/signed-create-retirement.mjs';
import { keepsUnsentNumber } from '../src/wallet/native-dispatch-history.mjs';
import { createReopenGrants } from '../src/wallet/withheld-reopen-grants.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const GAP = 10 * 60_000, HEAD = 100;
const closing = number => ({ build: '1.0.0-rc.35@6efbaae1d337adc89009955b59585dc25bee568a', block: { number, hash: sha(`TEST-block-${number}`) }, forks: { l2psSettlement: 0, referenceBlockRoom10: true } });
// The chain without the reviewed build reports 1.0.0-rc.33. It names both fork facts here, so that only its build changes later.
function nameSettlement(c) {
  const answer = c.answer;
  c.answer = async (message, call) => {
    const reply = await answer(message, call);
    if (call.message === 'getNetworkInfo') reply.response.forks.l2psSettlement = { activated: true, activationHeight: 0 };
    return reply;
  };
}

// The demo transport over the rule-enforcing node at block 100, and one commitment record sent under that block, which no block took.
async function sentRecord(t, { chain: options = {}, referenceBlock = HEAD, world = {} } = {}) {
  const c = await boundedCreateWorld(t, world), { wallet } = c.world, chain = createReferenceBlockNode({ reviewed: true, head: HEAD, notFoundMode: '404', address: wallet.address, signHex: wallet.signHex, ...options });
  chain.onBroadcast = () => 'held';
  chain.reply = (message, data) => (message === 'getBlockByNumber' && data.blockNumber === 0
    ? { result: 200, response: { number: 0, status: 'confirmed', hash: 'c'.repeat(64), content: { ordered_transactions: [] } }, require_reply: false, extra: null } : undefined);
  c.answer = (_message, call) => chain.handle({ method: call.extra ? 'execute' : 'nodeCall', params: [call] });
  const { content } = await c.world.makeCreate(JOB_IDS[0], 1), tx = signedTransaction(signedCreateContent(content, { referenceBlock }), wallet.signHex);
  const lease = await c.world.lease();
  await c.world.broadcast(lease, await c.world.confirm(tx), tx.hash);
  await c.world.release(lease);
  assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 1 });
  const rows = async () => [await c.journal.get(`devnet/native-transfer/${tx.hash}`), await c.journal.get(c.world.laneKey)];
  return { c, chain, tx, rows, read: () => c.world.readback(tx.hash) };
}
/** The node no longer names `tx`: its status and body are unknown through the head. */
function forgets(chain, tx) {
  const reply = chain.reply;
  chain.reply = (message, data) => (data?.hash === tx.hash && message === 'getTransactionStatus' ? rc35UnknownStatus(chain.head)
    : data?.hash === tx.hash && message === 'getTxByHash' ? rc35UnknownTransaction(chain.head) : reply(message, data));
}
const held = tx => ({ disposition: 'pending', hash: tx.hash, nonce: 1, noResend: true, referenceBlock: HEAD, tries: { count: 0, nextAt: null } });
const over = tx => ({ disposition: 'failed', hash: tx.hash, nonce: 1, noResend: true, resolved: true, neverExecuted: true });

for (const notFoundMode of ['400', '404']) {
  test(`a lost record is closed after its last block and over 16 blocks later, also across restarts, and its bytes do not go out again (${notFoundMode})`, async t => {
    const w = await sentRecord(t, { chain: { notFoundMode } }), { c, chain, tx } = w;
    chain.later(10);
    assert.equal((await w.read()).disposition, 'pending');
    assert.equal((await w.rows())[0].closing, undefined, 'block 111 can still run it');
    chain.later(1);
    const answer = await w.read();
    assert.deepEqual([answer.disposition, answer.tries], ['pending', { count: 0, nextAt: null }]);
    for (const row of await w.rows()) assert.deepEqual([row.stage, row.closing], ['broadcast-accepted', closing(111)]);
    c.restart();
    c.elapsedMs = GAP;
    assert.equal((await c.world.recover(tx)).reason, 'not_sent_again');
    chain.later(15);
    assert.equal((await w.read()).disposition, 'pending');
    chain.later(1);
    if (notFoundMode === '400') {
      const before = await w.rows();
      for (const restart of [false, true]) {
        if (restart) c.restart();
        assert.deepEqual(await w.read(), { disposition: 'pending', hash: tx.hash, nonce: 1, noResend: true,
          referenceBlock: HEAD, tries: { count: 0, nextAt: null } });
        assert.deepEqual(await w.rows(), before);
        assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 1 });
      }
      chain.notFoundMode = '404';
    }
    assert.deepEqual(await w.read(), over(tx));
    c.restart();
    assert.deepEqual(await w.read(), over(tx));
    for (const row of await w.rows()) assert.deepEqual([row.stage, row.failure], ['failed', { blockNumber: 111, nonceFence: 0 }]);
    assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 1 });
  });
}

test('different first send times block retries but an accepted CREATE can be included or proven over', async t => {
  for (const included of [true, false]) {
    const grants = createReopenGrants();
    const w = await sentRecord(t, { world: { reopenGrants: grants } }), { c, chain, tx } = w;
    const [{ operationId }] = await c.records(tx), scope = { operationId, lane: c.world.laneKey, hash: tx.hash };
    const [intent, lane] = await w.rows();
    assert.deepEqual([intent.stage, lane.stage], ['broadcast-accepted', 'broadcast-accepted']);
    assert.equal(intent.storageWriteTries.count, 0);
    await c.journal.put(scope.lane, { ...lane, storageWriteTries: { count: 0, lastAt: intent.storageWriteTries.lastAt + 1 } });
    const before = await w.rows();
    c.restart();
    c.elapsedMs = GAP + 1;
    const hashes = new Set(), blocks = new Set(), signRpc = t.mock.fn();
    c.nodeHook = (message, { data }) => {
      if (message === 'getTransactionStatus' || message === 'getTxByHash') hashes.add(data.hash);
      if (message === 'getBlockByNumber') blocks.add(data.blockNumber);
    };
    const { capability } = c.world;
    assert.equal((await capability.reopenEligibility(scope)).status, 'unavailable');
    await assert.rejects(capability.reopenWithheldBroadcast({ capability: grants.register(scope), signRpc }),
      { code: 'outcome_unknown', eligibility: 'unavailable' });
    assert.equal((await capability.recoverStorageWrite({ signedTransaction: tx, signRpc })).reason, 'not_sent_again');
    const held = await w.read();
    assert.deepEqual([held.disposition, held.tries], ['pending', { count: 0, nextAt: null }]);
    assert.deepEqual(await w.rows(), before);
    if (included) {
      chain.injectConfirmed(tx.hash);
      chain.later(1);
      const { programName, data, metadata } = tx.content.data[1];
      c.storageProgram = { success: true, owner: tx.content.from, storageAddress: tx.content.to, programName, data, metadata };
      const answer = await w.read();
      assert.equal(answer.disposition, 'included');
      assert.equal(answer.receipt.hash, tx.hash);
      for (const row of await w.rows()) assert.deepEqual([row.stage, row.receipt], ['observed', answer.receipt]);
    } else {
      chain.later(11);
      assert.equal((await w.read()).disposition, 'pending');
      for (const row of await w.rows()) assert.deepEqual([row.stage, row.closing], ['broadcast-accepted', closing(111)]);
      chain.later(15);
      assert.equal((await w.read()).disposition, 'pending');
      chain.later(1);
      assert.deepEqual(await w.read(), over(tx));
      for (let number = HEAD; number <= 127; number++) assert.ok(blocks.has(number), 'block ' + number);
      for (const row of await w.rows()) assert.deepEqual([row.stage, row.failure], ['failed', { blockNumber: 111, nonceFence: 0 }]);
    }
    assert.deepEqual([...hashes], [tx.hash]);
    assert.equal(signRpc.mock.callCount(), 0);
    assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 1 });
  }
});

test('a record the node lists as expired is over the same way, and is held as failed until then', async t => {
  const w = await sentRecord(t), { chain, tx } = w;
  chain.later(11);
  assert.deepEqual(chain.makeBlock([tx.hash]).failed, [tx.hash]);
  const listed = await w.read();
  assert.deepEqual([listed.disposition, listed.resolved, listed.failure.code], ['failed', false, 'TX_EXPIRED_REFERENCE_BLOCK_OUT_OF_RANGE']);
  chain.later(16);
  assert.deepEqual(await w.read(), over(tx));
  const ended = await w.rows();
  for (const row of ended) assert.equal(row.stage, 'failed');
  assert.deepEqual(await w.read(), held(tx), 'the node still names the record as failed');
  assert.deepEqual(await w.rows(), ended);
  forgets(chain, tx);
  assert.deepEqual(await w.read(), over(tx));
});

test('a record that is over stays answered and saved by its own proof after another transaction used its number', async t => {
  const w = await sentRecord(t), { c, chain, tx } = w;
  chain.later(11);
  await w.read();
  chain.later(16);
  assert.deepEqual(await w.read(), over(tx));
  chain.spend();
  for (const restart of [false, true]) {
    if (restart) c.restart();
    assert.deepEqual(await w.read(), over(tx));
  }
  for (const row of await w.rows()) assert.deepEqual(row.failure, { blockNumber: 111, nonceFence: 0 });
});

test('a record that is over reads earlier-possible beside another write on its lane, and its readback keeps its own proof', async t => {
  const w = await sentRecord(t, { world: { reopenGrants: createReopenGrants() } }), { c, chain, tx } = w, { wallet, laneKey } = c.world;
  const [{ operationId }] = await c.records(tx), scope = { operationId, lane: laneKey, hash: tx.hash };
  const eligibility = async () => (await c.world.capability.reopenEligibility(scope)).status;
  chain.later(11);
  await w.read();
  chain.later(16);
  assert.deepEqual(await w.read(), over(tx));
  assert.equal(await eligibility(), 'earlier-possible');
  const { content } = await c.world.makeCreate(JOB_IDS[1], 1), next = signedTransaction(signedCreateContent(content, { referenceBlock: chain.head }), wallet.signHex);
  const lease = await c.world.lease();
  await c.world.broadcast(lease, await c.world.confirm(next), next.hash);
  await c.world.release(lease);
  assert.equal((await c.journal.get(laneKey)).hash, next.hash);
  assert.equal(await eligibility(), 'earlier-possible');
  assert.deepEqual(await w.read(), over(tx), 'the number is still unused');
  chain.land(next.hash);
  assert.deepEqual(await w.read(), over(tx));
  assert.equal(await eligibility(), 'earlier-possible');
  // Only a row that ended is read beside another write's lane row.
  const row = await c.journal.get(`devnet/native-transfer/${tx.hash}`), { closing, failure, ...open } = row;
  for (const kept of [{ ...open, stage: 'broadcast-accepted' }, { ...open, stage: 'broadcast-accepted', closing }, { ...open, failure, stage: 'failed' }]) {
    await c.journal.put(`devnet/native-transfer/${tx.hash}`, kept);
    assert.equal(await eligibility(), 'unavailable');
  }
  assert.deepEqual(c.calls, { confirmTx: 2, broadcastTx: 2 });
});

test('a record that ran after all is read as included, before and after it was closed', async t => {
  for (const closed of [false, true]) {
    const w = await sentRecord(t), { c, chain, tx } = w;
    chain.later(closed ? 11 : 5);
    await w.read();
    chain.injectConfirmed(tx.hash);
    c.storageProgram = { success: true, owner: c.world.wallet.address, storageAddress: tx.content.to, programName: tx.content.data[1].programName, data: tx.content.data[1].data, metadata: tx.content.data[1].metadata };
    chain.later(20);
    assert.equal((await w.read()).disposition, 'included', `closed ${closed}`);
  }
});

const HELD = {
  'the node names no reference-block rule': { chain: { rule: 'old' } },
  'the record signed no reference block': { referenceBlock: null },
  'its row has no count of tries': { rows: row => { delete row.storageWriteTries; return row; } },
  'it is payment evidence': { rows: row => { row.signedTransaction.content.data[1].metadata.artifactKind = 'SettlementEvidence'; row.signedTransaction.content.data[1].data = { phase: 'pay-dem' }; return row; } },
  'its address has the program of another write': { closed: true, program: ({ content }) => ({ success: true, storageAddress: content.to }) },
  'its address gives no clear answer': { closed: true, program: () => ({ success: false }) },
  'a block of the window cannot be read': { closed: true, answer: (message, data) => (message === 'getBlockByNumber' && data.blockNumber === 120 ? { result: 500, response: 'TEST-error', require_reply: false, extra: null } : undefined) },
  'a block of the window cannot be read and another transaction used its number': { closed: true, spent: true, answer: (message, data) => (message === 'getBlockByNumber' && data.blockNumber === 120 ? { result: 500, response: 'TEST-error', require_reply: false, extra: null } : undefined) },
};
for (const [name, { chain: options, referenceBlock, rows, closed = false, spent = false, answer, program }] of Object.entries(HELD)) {
  test(`a lost record stays held while ${name}`, async t => {
    const w = await sentRecord(t, { chain: options, referenceBlock }), { c, chain, tx } = w;
    if (rows) for (const key of [`devnet/native-transfer/${tx.hash}`, c.world.laneKey]) await c.journal.put(key, rows(await c.journal.get(key)));
    const reply = chain.reply;
    if (answer) chain.reply = (message, data) => answer(message, data) ?? reply(message, data);
    if (spent) chain.spend();
    if (program) c.storageProgram = program(tx);
    for (const blocks of [11, 16, 50]) {
      chain.later(blocks);
      assert.equal((await w.read()).disposition, 'pending');
      for (const row of await w.rows()) { assert.equal(row.stage, 'broadcast-accepted'); if (!closed) assert.equal(row.closing, undefined); }
    }
    assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 1 });
  });
}

test('a CREATE is over by its own blocks, whether its number is used before or after, and neither the number nor its user is read', async t => {
  for (const before of [true, false]) {
    const w = await sentRecord(t), { chain, tx } = w, reply = chain.reply;
    let other = before ? chain.spend() : null;
    const asked = [];
    let down = true;
    chain.reply = (message, data) => {
      if (message === 'getAddressNonce' || message === 'getTransactionHistory' || (other && data?.hash === other)) {
        asked.push(message);
        if (down) return { result: 500, response: 'TEST-error', require_reply: false, extra: null };
      }
      return reply(message, data);
    };
    chain.later(before ? 10 : 11);
    assert.equal((await w.read()).disposition, 'pending');
    chain.later(15);
    assert.equal((await w.read()).disposition, 'pending');
    for (const row of await w.rows()) assert.deepEqual([row.stage, row.closing], ['broadcast-accepted', closing(111)]);
    assert.deepEqual(asked, []);
    const before127 = await w.rows();
    chain.later(1);
    assert.deepEqual(await w.read(), held(tx), 'the number and its user cannot be read');
    assert.deepEqual([await w.rows(), asked.splice(0)], [before127, ['getTransactionHistory', 'getAddressNonce']]);
    down = false;
    assert.deepEqual(await w.read(), over(tx));
    other ??= chain.spend();
    assert.deepEqual(await w.read(), over(tx));
    for (const row of await w.rows()) assert.deepEqual(row.failure, { blockNumber: 111, nonceFence: 0 });
    assert.deepEqual(asked, ['getTransactionHistory', 'getAddressNonce', ...(before ? ['getTransactionStatus', 'getTxByHash'] : [])]);
  }
});

test('a seller CREATE stopped before its two rows saves storageWriteTries zero at readback and ends unused', async t => {
  const c = await boundedCreateWorld(t), { wallet } = c.world;
  const chain = createReferenceBlockNode({ reviewed: true, head: HEAD, notFoundMode: '404', address: wallet.address, signHex: wallet.signHex });
  chain.reply = (message, data) => (message === 'getBlockByNumber' && data.blockNumber === 0
    ? { result: 200, response: { number: 0, status: 'confirmed', hash: 'c'.repeat(64), content: { ordered_transactions: [] } }, require_reply: false, extra: null } : undefined);
  c.answer = (_message, call) => chain.handle({ method: call.extra ? 'execute' : 'nodeCall', params: [call] });
  const { content } = await c.world.makeCreate(JOB_IDS[0], 1), tx = signedTransaction(signedCreateContent(content, { referenceBlock: HEAD }), wallet.signHex);
  c.putFault = (_key, value) => value?.stage === 'broadcast-started';
  const lease = await c.world.lease();
  const confirmation = await c.world.confirm(tx);
  await assert.rejects(c.world.broadcast(lease, confirmation, tx.hash), /TEST-journal-cut/);
  await c.world.release(lease);
  c.putFault = null;
  assert.equal(await c.journal.get(`devnet/native-transfer/${tx.hash}`), undefined);
  assert.equal(await c.journal.get(c.world.laneKey), undefined);
  assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 0 });

  chain.later(11);
  assert.equal((await c.world.readback(tx.hash)).disposition, 'pending');
  const saved = await c.journal.get(`devnet/native-transfer/${tx.hash}`);
  assert.equal(saved.stage, 'failed');
  assert.deepEqual(saved.failure, { unsent: true });
  assert.deepEqual(saved.storageWriteTries, { count: 0, lastAt: saved.storageWriteTries?.lastAt });
  assert.equal(Number.isSafeInteger(saved.storageWriteTries.lastAt), true);

  chain.later(16);
  assert.deepEqual(await c.world.readback(tx.hash), over(tx));
  const ended = await c.journal.get(`devnet/native-transfer/${tx.hash}`);
  assert.deepEqual([ended.stage, ended.failure, ended.storageWriteTries], ['failed', { blockNumber: 111, nonceFence: 0 }, saved.storageWriteTries]);
  assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 0 });
});

test('a sent seller CREATE without storageWriteTries stays held and never gets a zero count', async t => {
  const w = await sentRecord(t), { c, chain, tx } = w;
  for (const key of [`devnet/native-transfer/${tx.hash}`, c.world.laneKey]) {
    const row = await c.journal.get(key);
    delete row.storageWriteTries;
    await c.journal.put(key, row);
  }
  chain.later(11);
  assert.equal((await w.read()).disposition, 'pending');
  chain.later(16);
  assert.equal((await w.read()).disposition, 'pending');
  for (const row of await w.rows()) assert.equal(row.storageWriteTries, undefined);
});

test('the first closing block covers the highest confirmation of the signed CREATE', async t => {
  const { c, chain, tx, rows, read } = await sentRecord(t);
  const bytes = Buffer.from(JSON.stringify(tx));
  const pass = { lane: c.world.laneKey, artifactHash: sha(bytes), passId: 'TEST-confirmation', operationId: 'TEST-saved' };
  await c.history.append({ ...pass, state: 'signed', bytes: bytes.toString('base64') });
  await c.history.append({ ...pass, state: 'confirm-started' });
  await c.history.append({ ...pass, state: 'confirm-acknowledged', confirmation: { response: { data: { reference_block: HEAD + 3 } } } });
  chain.later(11);
  assert.equal((await read()).disposition, 'pending');
  for (const row of await rows()) assert.equal(row.closing, undefined);
  chain.later(3);
  assert.equal((await read()).disposition, 'pending');
  for (const row of await rows()) assert.deepEqual(row.closing, closing(HEAD + 14));
  assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 1 });
});

test('a sent CREATE with a saved closing block waits for its own proof across restart', async t => {
  const w = await sentRecord(t), { c, chain, tx } = w, lane = c.world.laneKey;
  chain.later(11);
  assert.equal((await w.read()).disposition, 'pending');
  const other = chain.spend();
  const read = () => c.world.capability.binding({ phase: 'readback', address: tx.content.from, hash: tx.hash, consumedByHash: other });
  assert.equal((await read()).disposition, 'pending');
  for (const key of [`devnet/native-transfer/${tx.hash}`, lane]) {
    const row = await c.journal.get(key);
    assert.deepEqual(row.closing, closing(111));
    assert.equal(row.stage, 'broadcast-accepted');
    await c.journal.put(key, { ...row, stage: 'failed', failure: { blockNumber: chain.head, supersededByHash: other } });
  }
  c.restart();
  chain.later(14);
  assert.equal((await read()).disposition, 'pending');
  assert.equal(await keepsUnsentNumber({ journal: c.journal, lane }), tx.hash);
  chain.later(1);
  assert.deepEqual(await read(), over(tx));
  for (const row of await w.rows()) assert.deepEqual(row.failure, { blockNumber: 111, nonceFence: 0 });
  assert.equal(await keepsUnsentNumber({ journal: c.journal, lane }), false);
  assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 1 });
});

for (const moved of [false, true]) test(`a replaced unsent commitment waits for its own close with the lane ${moved ? 'moved' : 'retained'}`, async t => {
  const c = await boundedCreateWorld(t), { wallet, laneKey } = c.world;
  const chain = createReferenceBlockNode({ reviewed: true, head: HEAD, notFoundMode: '404', address: wallet.address, signHex: wallet.signHex });
  chain.reply = (message, data) => (message === 'getBlockByNumber' && data.blockNumber === 0
    ? { result: 200, response: { number: 0, status: 'confirmed', hash: 'c'.repeat(64), content: { ordered_transactions: [] } }, require_reply: false, extra: null } : undefined);
  c.answer = (_message, call) => chain.handle({ method: call.extra ? 'execute' : 'nodeCall', params: [call] });
  const { content } = await c.world.makeCreate(JOB_IDS[0], 1);
  const tx = signedTransaction(signedCreateContent(content, { referenceBlock: HEAD }), wallet.signHex);
  await c.world.retain(tx, 'failed', { signed: true });
  const key = `devnet/native-transfer/${tx.hash}`;
  const prior = { ...await c.journal.get(key), failure: { blockNumber: HEAD, supersededByHash: 'b'.repeat(64) } };
  await c.journal.put(key, prior);
  if (moved) {
    const next = await c.world.makeCreate(JOB_IDS[1], 2);
    await c.world.retain(next, 'observed');
  } else await c.journal.put(laneKey, prior);
  const lane = await c.journal.get(laneKey);
  chain.later(40);
  c.restart();
  assert.equal((await c.world.readback(tx.hash)).disposition, 'pending');
  assert.deepEqual(await c.journal.get(key), prior);
  assert.deepEqual(await c.journal.get(laneKey), lane);
  assert.deepEqual(c.calls, { confirmTx: 0, broadcastTx: 0 });
});

for (const state of ['missing', 'changed', 'unchanged']) {
  test(`the closing build is ${state} on restart`, async t => {
    const { c, chain, tx, read, rows } = await sentRecord(t);
    chain.later(11);
    assert.equal((await read()).disposition, 'pending');
    for (const key of [`devnet/native-transfer/${tx.hash}`, c.world.laneKey]) {
      const row = await c.journal.get(key);
      if (state === 'missing') delete row.closing.build;
      if (state === 'changed') row.closing.build = '0.9.8';
      if (state === 'unchanged') assert.equal(row.closing.build, '1.0.0-rc.35@6efbaae1d337adc89009955b59585dc25bee568a');
      await c.journal.put(key, row);
    }
    const before = await rows();
    c.restart();
    chain.later(16);
    if (state === 'unchanged') assert.deepEqual(await read(), over(tx));
    else {
      assert.equal((await read()).disposition, 'pending');
      assert.deepEqual(await rows(), before);
    }
  });
}

for (const state of ['unlisted', 'changed during the block read', 'without a window']) {
  test(`the closing build is ${state} at the first head`, async t => {
    const { c, chain, tx, read, rows } = await sentRecord(t);
    const answer = c.answer;
    let reads = 0;
    c.answer = async (message, call) => {
      const reply = await answer(message, call);
      if (call.message === 'getNetworkInfo' && (++reads > 1 || state !== 'changed during the block read')) {
        reply.response.nodeVersion.version = state === 'without a window' ? '0.9.8' : 'unlisted';
      }
      return reply;
    };
    chain.later(11);
    assert.equal((await read()).disposition, 'pending');
    for (const row of await rows()) assert.equal(row.closing?.block ?? null, null);
    if (state === 'without a window') {
      chain.later(17);
      chain.injectConfirmed(tx.hash);
      c.answer = answer;
      const reply = chain.reply;
      chain.reply = (message, data) => message === 'getTransactionStatus'
        ? { result: 200, response: { state: 'unknown' }, require_reply: false, extra: null }
        : message === 'getTxByHash' ? { result: 400, response: 'error', require_reply: false, extra: null } : reply(message, data);
      assert.equal((await read()).disposition, 'pending');
      chain.later(16);
      assert.equal((await read()).disposition, 'pending');
      for (const row of await rows()) assert.equal(row.stage, 'broadcast-accepted');
    }
  });
}

// The next block lists the record as failed, or no block ever takes it.
async function interruptedEnd(w, { listed = true } = {}) {
  const { c, chain, tx, read, rows } = w;
  chain.later(11);
  assert.deepEqual(chain.makeBlock(listed ? [tx] : []).failed, listed ? [tx.hash] : []);
  if (w.retirement) await assert.rejects(read(), { code: 'agreement_handoff_issued' });
  else await read();
  chain.later(16);
  let stopped = false;
  c.putFault = (key, value) => {
    if (key === c.world.laneKey && value.stage === 'failed') stopped = true;
    return stopped;
  };
  try { await read(); } catch (error) { if (!stopped) throw error; }
  assert.equal(stopped, true);
  const [intent, lane] = await rows();
  assert.equal(intent.stage, 'failed');
  assert.equal(lane.stage, 'broadcast-accepted');
  c.restart();
  return { intent, lane };
}

for (const state of ['included', 'failed']) {
  for (const change of ['stage', 'nonce', 'signature']) {
    test(`failed CREATE readback holds a different lane ${change} with status ${state}`, async t => {
      const w = await sentRecord(t), { c, chain } = w;
      const { intent, lane } = await interruptedEnd(w);
      chain.failedState = state;
      if (change === 'stage') lane.stage = 'observed';
      if (change === 'nonce') lane.nonce++;
      if (change === 'signature') lane.signedTransaction.signature.data = '0x' + '1'.repeat(128);
      await c.journal.put(c.world.laneKey, lane);
      assert.equal((await w.read()).disposition, 'pending');
      assert.deepEqual(await w.rows(), [intent, lane]);
    });
  }
}

test('failed seller CREATE readback finishes the lane save after restart', async t => {
  for (const listed of [true, false]) {
    const w = await sentRecord(t), { intent, lane } = await interruptedEnd(w, { listed });
    // While the node still names the record as failed, its saved end is held and the lane stays as it was.
    assert.deepEqual(await w.read(), listed ? held(w.tx) : over(w.tx));
    // A record no block took is proven again over the connection of the restarted process, which both rows then name.
    const { connectionId } = (await w.c.world.capability.observeBinding()), finished = { ...intent, networkBinding: { ...intent.networkBinding, connectionId } };
    assert.deepEqual(await w.rows(), listed ? [intent, lane] : [finished, finished]);
    assert.deepEqual(w.c.calls, { confirmTx: 1, broadcastTx: 1 });
  }
});

test('failed Agreement CREATE retirement finishes the lane save after restart', async t => {
  for (const listed of [true, false]) {
    const c = await boundedCreateWorld(t), { wallet } = c.world;
    const chain = createReferenceBlockNode({ reviewed: true, head: HEAD, notFoundMode: '404', address: wallet.address, signHex: wallet.signHex });
    chain.reply = (message, data) => message === 'getBlockByNumber' && data.blockNumber === 0
      ? { result: 200, response: { number: 0, status: 'confirmed', hash: 'c'.repeat(64), content: { ordered_transactions: [] } }, require_reply: false, extra: null } : undefined;
    c.answer = (_message, call) => chain.handle({ method: 'nodeCall', params: [call] });
    const { content } = await c.world.makeCreate(JOB_IDS[0], 1);
    const { metadata, storageAddress, data } = content.data[1];
    delete metadata.artifactBinding;
    metadata.artifactKind = 'Agreement';
    const tx = signedTransaction(signedCreateContent(content, { referenceBlock: HEAD }), wallet.signHex);
    await c.world.retain(tx, 'broadcast-accepted', { tries: null });
    const rows = async () => [await c.journal.get(`devnet/native-transfer/${tx.hash}`), await c.journal.get(c.world.laneKey)];
    const read = async () => {
      const { networkBinding: pins } = (await rows())[0];
      const source = { ...c.world.capability, journal: c.transportJournal, pins, observeBinding: async () => pins,
        readRpc: (_path, body) => chain.handle(body) };
      return retireSignedCreate({ source, journal: c.journal, walletKey: 'test/anchor', records: [],
        plan: { owner: wallet.address, nonce: 1, logicalAddress: metadata.logicalAddress, nativeAddress: storageAddress, artifact: data },
        namesAddress: signed => signed?.hash === tx.hash, request: { matches: value => JSON.stringify(value) === JSON.stringify(tx.content) } });
    };
    const { intent, lane } = await interruptedEnd({ c, chain, tx, read, rows, retirement: true }, { listed });
    // While the node still names the CREATE as failed, its saved end is held and the lane stays as it was.
    if (listed) await assert.rejects(read(), { code: 'agreement_handoff_issued' });
    else assert.deepEqual((await read()).retirement.proof, { hash: tx.hash, nonce: 1, neverExecuted: true });
    assert.deepEqual(await rows(), listed ? [intent, lane] : [intent, intent]);
  }
});

test('failed CREATE readback requires the intent proof for this number', async t => {
  const w = await sentRecord(t), { intent, lane } = await interruptedEnd(w);
  intent.failure.nonceFence++;
  await w.c.journal.put(`devnet/native-transfer/${w.tx.hash}`, intent);
  assert.equal((await w.read()).disposition, 'pending');
  assert.deepEqual(await w.rows(), [intent, lane]);
});

test('readback explains a saved CREATE closing block without a node build after restart', async t => {
  const { c, chain, tx, read, rows } = await sentRecord(t);
  chain.later(11);
  await read();
  chain.later(16);
  assert.deepEqual(await read(), over(tx));
  const [intent] = await rows();
  delete intent.closing.build;
  await c.journal.put(`devnet/native-transfer/${tx.hash}`, intent);
  const saved = await rows();
  c.restart();
  const answer = await read();
  assert.equal(answer.disposition, 'pending');
  assert.equal(answer.noResend, true);
  assert.match(answer.reason, /saved closing record has no node build.*kept.*nothing is sent/i);
  assert.deepEqual(await rows(), saved);
  assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 1 });
});

test('unknown CREATE readback keeps an observed lane while the intent is still open', async t => {
  const { c, chain, rows, read } = await sentRecord(t);
  const [intent, lane] = await rows();
  lane.stage = 'observed';
  await c.journal.put(c.world.laneKey, lane);
  chain.later(11);
  assert.equal((await read()).disposition, 'pending');
  assert.deepEqual(await rows(), [intent, lane]);
  assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 1 });
});

test('unknown CREATE readback after restart requires the intent proof for this number', async t => {
  const { c, chain, tx, rows, read } = await sentRecord(t);
  chain.later(11);
  await read();
  const [, lane] = await rows();
  chain.later(16);
  assert.deepEqual(await read(), over(tx));
  const [intent] = await rows();
  intent.failure.nonceFence++;
  await c.journal.put(`devnet/native-transfer/${tx.hash}`, intent);
  await c.journal.put(c.world.laneKey, lane);
  c.restart();
  assert.equal((await read()).disposition, 'pending');
  assert.deepEqual(await rows(), [intent, lane]);
  assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 1 });
});

test('both retained copies reclose on the reviewed build before a restarted proof', async t => {
  const { c, chain, tx, read, rows } = await sentRecord(t, { chain: { reviewed: false } });
  nameSettlement(c);
  // sentRecord already asserted one confirmation and one broadcast. Counts span restarts.
  const before = { ...c.calls };
  const noNewSends = () => assert.deepEqual({
    confirmTx: c.calls.confirmTx - before.confirmTx, broadcastTx: c.calls.broadcastTx - before.broadcastTx,
  }, { confirmTx: 0, broadcastTx: 0 });
  chain.later(11);
  assert.equal((await read()).disposition, 'pending');
  noNewSends();
  for (const row of await rows()) assert.deepEqual(row.closing, { ...closing(111), build: '1.0.0-rc.33' });
  const answer = c.answer, commit = '6efbaae1d337adc89009955b59585dc25bee568a';
  c.answer = async (message, call) => {
    const reply = await answer(message, call);
    if (call.message === 'getNetworkInfo') {
      reply.response.nodeVersion = { version: '1.0.0-rc.35', commit, dirty: false };
      reply.response.forks.l2psGate = reply.response.forks.l2psSettlement = { activated: true, activationHeight: 0 };
    }
    return reply;
  };
  chain.later(16);
  assert.equal((await read()).disposition, 'pending');
  noNewSends();
  for (const row of await rows()) assert.deepEqual(row.closing, { ...closing(127), build: '1.0.0-rc.35@' + commit });
  c.restart();
  chain.later(15);
  assert.equal((await read()).disposition, 'pending');
  noNewSends();
  chain.later(1);
  assert.deepEqual(await read(), over(tx));
  noNewSends();
});

for (const cut of ['before either row', 'after the lane', 'after both rows', 'after commit']) {
  test(`restarting a CREATE renewal stopped ${cut} keeps one build and needs its entire window`, async t => {
    let stop = false;
    const wrap = journal => ({ ...journal, async putPaymentPair(...args) {
      await journal.putPaymentPair(...args);
      if (stop) throw Object.assign(new Error('TEST-stop'), { code: 'journal-error' });
    } });
    const { c, chain, tx, read, rows } = await sentRecord(t, { world: { wrap }, chain: { reviewed: false } });
    nameSettlement(c);
    chain.later(11);
    assert.equal((await read()).disposition, 'pending');
    const answer = c.answer, commit = '6efbaae1d337adc89009955b59585dc25bee568a';
    const renewed = { ...closing(127), build: '1.0.0-rc.35@' + commit };
    c.answer = async (message, call) => {
      const reply = await answer(message, call);
      if (call.message === 'getNetworkInfo') {
      reply.response.nodeVersion = { version: '1.0.0-rc.35', commit, dirty: false };
      reply.response.forks.l2psGate = reply.response.forks.l2psSettlement = { activated: true, activationHeight: 0 };
    }
      return reply;
    };
    chain.later(16);
    stop = cut === 'after commit';
    const db = new DatabaseSync(c.journal.path);
    try {
      // The paired transaction writes the lane first, then the intent.
      const when = cut === 'before either row' ? 'BEFORE' : 'AFTER';
      const key = cut === 'after both rows' ? 'devnet/native-transfer/' + tx.hash : c.world.laneKey;
      if (!stop) db.exec(`CREATE TRIGGER stop_save ${when} UPDATE ON records WHEN NEW.key = '${key.replaceAll("'", "''")}'
        BEGIN SELECT RAISE(ABORT, 'TEST-stop'); END`);
      await assert.rejects(read(), error => [error, error.cause, error.cause?.cause].some(e => e?.message.includes('TEST-stop')));
    } finally {
      db.exec('DROP TRIGGER IF EXISTS stop_save');
      db.close();
    }
    c.restart();
    for (const row of await rows()) assert.deepEqual(row.closing, stop ? renewed : { ...closing(111), build: '1.0.0-rc.33' });
    stop = false;
    assert.equal((await read()).disposition, 'pending');
    for (const row of await rows()) assert.deepEqual(row.closing, renewed);
    c.restart();
    chain.later(15);
    assert.equal((await read()).disposition, 'pending');
    const blocks = new Set();
    c.nodeHook = (message, { data }) => { if (message === 'getBlockByNumber') blocks.add(data.blockNumber); };
    chain.later(1);
    assert.deepEqual(await read(), over(tx));
    for (let height = HEAD; height <= 143; height++) assert.ok(blocks.has(height), 'missing block ' + height);
    assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 1 });
  });
}

test('a complete seller record window stays held on rc.33', async t => {
  const w = await sentRecord(t, { chain: { reviewed: false } });
  w.chain.later(11);
  await w.read();
  w.chain.later(16);
  assert.equal((await w.read()).disposition, 'pending');
  for (const row of await w.rows()) assert.equal(row.stage, 'broadcast-accepted');
});
