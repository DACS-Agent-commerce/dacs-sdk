// The wallet and payment rows commit together before the broadcast. A retained lane alone needs both the
// dispatch history and the chain proof before release. No network, chain or funds.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { outcome, unsentWriteWorld } from './helpers/unsent-write-world.mjs';
import { createReopenGrants } from '../src/wallet/withheld-reopen-grants.mjs';
import { keepsUnsentNumber, withheldBroadcast } from '../src/wallet/native-dispatch-history.mjs';
import { nativeWalletLaneKey } from '../src/wallet/effect-history.mjs';

const RELEASED = tx => ({ disposition: 'failed', hash: tx.hash, nonce: tx.content.nonce, noResend: true, resolved: true, neverExecuted: true });
const PENDING = tx => ({ disposition: 'pending', hash: tx.hash, nonce: tx.content.nonce, noResend: true });
const CODE = expected => error => error.code === expected;
const CUT = error => error.message === 'TEST-journal-cut';
const intentSave = (key, value) => key.startsWith('devnet/native-transfer/') && value.stage === 'broadcast-started';
const stages = async w => (await w.rows()).map(([, row]) => row.stage);
const states = async (w, tx) => (await w.records(tx)).map(({ state }) => state);

// Sends `sign(w)` through a fresh lease on a journal that fails the writes `fails` picks, those of the dispatch history included.
async function cutSend(t, fails, sign = w => w.payment(1)) {
  const w = await unsentWriteWorld(t);
  await w.restart({ journal: w.faultyJournal(fails) });
  const append = w.history.append;
  w.history.append = async record => { if (fails('eb/', record)) throw new Error('TEST-journal-cut'); return append(record); };
  const lease = await w.lease(), tx = await sign(w), confirmation = await w.confirm(tx);
  await w.prepareBroadcast(lease.leaseId, tx.hash);
  await assert.rejects(w.broadcast(confirmation), CUT);
  assert.deepEqual(w.chain.broadcasts, []);
  return { w, tx };
}

test('one journal write commits both broadcast rows before the request', async t => {
  const w = await unsentWriteWorld(t), starts = [];
  const journal = w.journal(), put = journal.putPaymentPair;
  journal.putPaymentPair = async (lane, key, value, expected) => {
    await put(lane, key, value, expected);
    if (value.stage === 'broadcast-started') starts.push(await w.rows());
  };
  const lease = await w.lease(), tx = await w.payment(1), confirmation = await w.confirm(tx);
  await w.prepareBroadcast(lease.leaseId, tx.hash);
  await w.broadcast(confirmation);
  assert.equal(starts.length, 1);
  const [[lane, saved], [intent, copy]] = starts[0];
  assert.match(lane, /^devnet\/native-wallet\//);
  assert.equal(intent, `devnet/native-transfer/${tx.hash}`);
  assert.deepEqual(copy, saved);
  assert.deepEqual(saved.signedTransaction, tx);
  assert.deepEqual(w.chain.broadcasts.map(row => row.hash), [tx.hash]);
});

test('a locked payment row rolls back the wallet row and transmits nothing', async t => {
  const w = await unsentWriteWorld(t);
  const lease = await w.lease(), tx = await w.payment(1), confirmation = await w.confirm(tx);
  await w.prepareBroadcast(lease.leaseId, tx.hash);
  let release, ready;
  const held = new Promise(resolve => { ready = resolve; }), done = new Promise(resolve => { release = resolve; });
  const lock = w.journal().withWalletLock(`devnet/native-transfer/${tx.hash}`, () => { ready(); return done; });
  try {
    await held;
    await assert.rejects(w.broadcast(confirmation), CODE('journal-fenced'));
  } finally { release(); await lock; }
  await w.restart();
  assert.deepEqual(await w.rows(), []);
  assert.deepEqual(w.chain.broadcasts, []);
});

// Reopen a legacy journal with only its lane and an unpaired dispatch start.
async function stoppedSend(t, sign) {
  let lane;
  const world = await cutSend(t, (key, value) => {
    if (intentSave(key, value)) lane = value;
    return Boolean(lane);
  }, sign);
  await world.w.plant((await world.w.records(world.tx))[0].lane, lane);
  await world.w.restart();
  assert.deepEqual(await stages(world.w), ['broadcast-started']);
  assert.equal((await states(world.w, world.tx)).at(-1), 'dispatch-started');
  return world;
}

test('an empty rollback withholds the pass and the same signed bytes can go once', async t => {
  let failures = 1;
  const { w, tx } = await cutSend(t, (key, value) => intentSave(key, value) && failures-- > 0);
  assert.deepEqual(await w.rows(), []);
  assert.deepEqual((await states(w, tx)).slice(-2), ['dispatch-started', 'dispatch-withheld']);
  await w.restart();
  const lease = await w.lease(), confirmation = await w.confirm(tx);
  await w.prepareBroadcast(lease.leaseId, tx.hash);
  assert.equal((await w.broadcast(confirmation)).result, 200);
  assert.deepEqual(w.chain.broadcasts.map(row => row.hash), [tx.hash]);
  assert.equal(w.chain.confirms.length, 1);
  await assert.rejects(w.lease(), CODE('outcome_unknown'));
});

test('an accepted payment frees its number only after the chain proves it never ran', async t => {
  const w = await unsentWriteWorld(t), lease = await w.lease(), tx = await w.payment(1);
  const confirmation = await w.confirm(tx);
  await w.prepareBroadcast(lease.leaseId, tx.hash);
  assert.equal((await w.broadcast(confirmation)).result, 200);
  assert.deepEqual(await stages(w), ['broadcast-accepted', 'broadcast-accepted']);
  w.chain.later(11);
  assert.deepEqual(await w.read(tx), PENDING(tx));
  await w.restart();
  w.chain.later(15);
  assert.deepEqual(await w.read(tx), PENDING(tx));
  await assert.rejects(w.lease(), CODE('outcome_unknown'));
  w.chain.later(1);
  assert.deepEqual(await w.read(tx), RELEASED(tx));
  assert.deepEqual(await stages(w), ['failed', 'failed']);
  const next = await w.lease();
  await assert.rejects(w.confirm(tx), CODE('outcome_unknown'));
  await w.release(next.leaseId);
  assert.deepEqual(w.chain.broadcasts.map(({ hash }) => hash), [tx.hash]);
});

test('a wallet whose send stopped between its two rows is freed once the chain shows the payment can never run, and its bytes are never sent', async t => {
  const { w, tx } = await stoppedSend(t);
  // Its reference block is 100: the last block that can run it is 111.
  w.chain.later(10);
  assert.deepEqual(await outcome(w.read(tx)), PENDING(tx));
  assert.equal((await w.rows())[0][1].closing, undefined);
  w.chain.later(1);
  assert.deepEqual(await outcome(w.read(tx)), PENDING(tx));
  await assert.rejects(w.lease(), CODE('outcome_unknown'));
  await w.restart();
  // The closing block is 111; 11 blocks of the window and 5 more follow it.
  w.chain.later(15);
  assert.deepEqual(await outcome(w.read(tx)), PENDING(tx));
  await assert.rejects(w.lease(), CODE('outcome_unknown'));
  w.chain.later(1);
  assert.deepEqual(await outcome(w.read(tx)), RELEASED(tx));
  await w.restart();
  assert.deepEqual(await outcome(w.read(tx)), RELEASED(tx));
  const confirms = w.chain.confirms.length, lease = await w.lease();
  await assert.rejects(w.confirm(tx), CODE('outcome_unknown'));
  await w.release(lease.leaseId);
  assert.equal(w.chain.confirms.length, confirms);
  const next = await w.lease(), other = await w.payment(1), confirmation = await w.confirm(other);
  await w.prepareBroadcast(next.leaseId, other.hash);
  assert.equal((await w.broadcast(confirmation)).result, 200);
  assert.deepEqual(w.chain.broadcasts.map(({ hash }) => hash), [other.hash]);
});

test('a wallet whose send stopped between its two rows stays held while another transaction uses the number, and is freed by its own blocks', async t => {
  const { w, tx } = await stoppedSend(t);
  w.chain.spend();
  for (const blocks of [0, 10, 15]) {
    w.chain.later(blocks);
    assert.deepEqual(await outcome(w.read(tx)), PENDING(tx));
    await assert.rejects(w.lease(), CODE('outcome_unknown'));
  }
  w.chain.later(1);
  assert.deepEqual(await outcome(w.read(tx)), RELEASED(tx));
  await w.lease();
});

test('a payment the chain ran all the same is read back as included, also when its closing had begun', async t => {
  const { w, tx } = await stoppedSend(t);
  w.chain.later(11);
  await w.read(tx);
  w.chain.includeOnNewBranch(tx);
  assert.equal((await outcome(w.read(tx))).disposition, 'included');
});

for (const [name, change, sign] of [
  ['the history may hold a send', async ({ w, tx }) => {
    const start = (await w.records(tx)).at(-1);
    await w.history.append({ ...start, state: 'dispatch-unknown', cause: 'TEST-cause' });
  }],
  ['the history does not name its send', async ({ w, tx }) => {
    const [[key, row]] = await w.rows();
    const other = await w.payment(1, 99);
    await w.plant(key, { ...row, hash: other.hash, signedTransaction: other });
    tx.hash = other.hash;
  }],
  ['the node still knows the payment', async ({ w, tx }) => { const { reply } = w.chain; w.chain.reply = (message, data) => (message === 'getTransactionStatus' && data.hash === tx.hash
    ? { result: 200, response: { state: 'pending' }, require_reply: false, extra: null } : reply(message, data)); }],
  ['the payment signed no reference block', async () => {}, async w => w.signedTransfer(1)],
]) {
  test(`a wallet whose send stopped before its request stays held while ${name}`, async t => {
    const world = await stoppedSend(t, sign), { w, tx } = world;
    await change(world);
    for (const blocks of [11, 16, 40]) {
      w.chain.later(blocks);
      assert.deepEqual(await outcome(w.read(tx)), PENDING(tx));
      await assert.rejects(w.lease(), CODE('outcome_unknown'));
    }
    assert.ok((await w.rows()).every(([, row]) => row.stage === 'broadcast-started' && row.closing === undefined));
  });
}

test('a wallet whose send stopped before its request ends once its own row was saved and the full proof completes', async t => {
  const { w, tx } = await stoppedSend(t);
  const [[, row]] = await w.rows();
  await w.plant(`devnet/native-transfer/${tx.hash}`, row);
  w.chain.later(11);
  assert.deepEqual(await outcome(w.read(tx)), PENDING(tx));
  await assert.rejects(w.lease(), CODE('outcome_unknown'));
  w.chain.later(16);
  assert.deepEqual(await outcome(w.read(tx)), RELEASED(tx));
  assert.ok((await w.rows()).every(([, saved]) => saved.stage === 'failed'));
  const next = await w.lease();
  await w.release(next.leaseId);
});

test('a closing wallet and intent refuse a withheld reopen after restart', async t => {
  const { w, tx } = await stoppedSend(t);
  const start = (await w.records(tx)).at(-1);
  await w.history.append({ ...start, state: 'dispatch-withheld', cause: 'writes_stopped' });
  w.chain.later(11);
  assert.deepEqual(await w.read(tx), PENDING(tx));
  const grants = createReopenGrants();
  await w.restart({ reopenGrants: { consume: grants.consume } });
  const scope = { operationId: start.operationId, lane: start.lane, hash: tx.hash };
  const rows = await w.rows();
  assert.equal(rows.length, 2);
  assert.ok(rows.every(([, row]) => row.closing.block.number === 111));
  assert.equal((await w.transport().reopenEligibility(scope)).status, 'earlier-possible');
  await assert.rejects(w.transport().reopenWithheldBroadcast({ capability: grants.register(scope), signRpc: w.signRpc }), CODE('outcome_unknown'));
  assert.deepEqual(await w.rows(), rows);
  assert.deepEqual([w.chain.confirms.length, w.chain.broadcasts.length], [1, 0]);
  w.chain.later(16);
  assert.deepEqual(await w.read(tx), RELEASED(tx));
});

test('confirmation checks for closure in the wallet lane at the request', async t => {
  const w = await unsentWriteWorld(t), lease = await w.lease(), tx = await w.payment(1);
  const append = w.history.append;
  w.history.append = async record => {
    const saved = await append(record);
    if (record.state === 'confirm-started') {
      await w.plant(record.lane, { hash: tx.hash, signedTransaction: tx, stage: 'failed', failure: { withheld: true }, closing: { block: null } });
    }
    return saved;
  };
  await assert.rejects(w.confirm(tx), CODE('outcome_unknown'));
  await w.release(lease.leaseId);
  assert.deepEqual(w.chain.confirms, []);
  assert.deepEqual(w.chain.broadcasts, []);
});

test('a closing intent between confirmation and broadcast keeps the request local', async t => {
  const w = await unsentWriteWorld(t), lease = await w.lease(), tx = await w.payment(1);
  const confirmation = await w.confirm(tx);
  await w.prepareBroadcast(lease.leaseId, tx.hash);
  const key = `devnet/native-transfer/${tx.hash}`;
  const row = { hash: tx.hash, signedTransaction: tx, stage: 'broadcast-started', closing: { block: null } };
  await w.plant(key, row);
  await assert.rejects(w.broadcast(confirmation), CODE('outcome_unknown'));
  assert.deepEqual(await w.journal().get(key), row);
  assert.deepEqual(w.chain.broadcasts, []);
});

test('readback copies a saved end to a withheld wallet row after restart', async t => {
  const { w, tx } = await stoppedSend(t);
  const start = (await w.records(tx)).at(-1);
  await w.history.append({ ...start, state: 'dispatch-withheld', cause: 'writes_stopped' });
  const [[lane, saved]] = await w.rows(), intent = `devnet/native-transfer/${tx.hash}`;
  const withheld = { ...saved, stage: 'failed', failure: { withheld: true } };
  await w.plant(intent, withheld);
  await w.plant(lane, withheld);
  w.chain.later(11);
  await w.read(tx);
  await w.restart({ journal: w.faultyJournal((key, row) => key === lane && row.failure?.nonceFence === 0) });
  w.chain.later(16);
  await outcome(w.read(tx));
  const proved = await w.journal().get(intent);
  assert.equal(proved.failure.nonceFence, 0);
  assert.equal((await w.journal().get(lane)).failure.withheld, true);
  await w.restart();
  assert.deepEqual(await w.read(tx), RELEASED(tx));
  assert.deepEqual(await w.journal().get(lane), proved);
  assert.equal(await keepsUnsentNumber({ journal: w.journal(), lane, readNonce: async () => 0 }), false);
  assert.deepEqual(w.chain.broadcasts, []);
});

test('a lone wallet row needs the signed record of every dispatch pass', async t => {
  const { w, tx } = await stoppedSend(t);
  const start = (await w.records(tx)).at(-1);
  await w.history.append({ ...start, state: 'dispatch-withheld', cause: 'writes_stopped' });
  await w.history.append({ ...start, passId: 'p3', state: 'dispatch-started' });
  await w.restart();
  w.chain.later(27);
  assert.deepEqual(await w.read(tx), PENDING(tx));
  assert.deepEqual(await stages(w), ['broadcast-started']);
  assert.equal((await w.rows())[0][1].closing, undefined);
  assert.deepEqual(w.chain.broadcasts, []);
});

for (const [name, change] of [
  ['a counted resend', { storageWriteResends: 1 }],
  ['a reserved try', { storageWriteTries: { count: 1, lastAt: 1 } }],
  ['a closing row', { closing: { block: null } }],
  ['a row with a missing closing block', { closing: null }],
  ['another wallet lock', {}],
]) {
  test(`${name} saves only the intent and preserves the wallet lane`, async t => {
    const w = await unsentWriteWorld(t), tx = await w.payment(1);
    const networkBinding = { network: 'testnet', chainIdentity: 'c'.repeat(64) };
    const lane = nativeWalletLaneKey(networkBinding, w.address), key = `devnet/native-transfer/${tx.hash}`;
    const before = { stage: 'observed', hash: 'b'.repeat(64) };
    await w.plant(lane, before);
    const value = { hash: tx.hash, nonce: 1, signedTransaction: tx, stage: 'broadcast-started', networkBinding, ...change };
    const lock = name === 'another wallet lock' ? nativeWalletLaneKey(networkBinding, `0x${'1'.repeat(64)}`) : lane;
    await w.journal().withWalletLock(lock, () => w.plant(key, value));
    await w.restart();
    assert.deepEqual(await w.journal().get(lane), before);
    assert.deepEqual(await w.journal().get(key), value);
    assert.deepEqual(w.chain.broadcasts, []);
  });
}

test('the first send requires both rows to read back even when the journal stores only the intent', async t => {
  const w = await unsentWriteWorld(t);
  const journal = w.faultyJournal(() => false), rows = new Map(), get = journal.get, put = journal.putPaymentPair;
  journal.get = key => rows.has(key) ? rows.get(key) : get(key);
  journal.putPaymentPair = (lane, key, value, expected) => intentSave(key, value) ? rows.set(key, value) : put(lane, key, value, expected);
  await w.restart({ journal });
  const lease = await w.lease(), tx = await w.payment(1), confirmation = await w.confirm(tx);
  await w.prepareBroadcast(lease.leaseId, tx.hash);
  await assert.rejects(w.broadcast(confirmation), CODE('journal_error'));
  assert.equal(rows.size, 1);
  assert.equal(rows.get(`devnet/native-transfer/${tx.hash}`).stage, 'broadcast-started');
  assert.deepEqual(await w.rows(), []);
  assert.deepEqual(w.chain.broadcasts, []);
});

async function acceptedPayment(t, sign = w => w.payment(1)) {
  const w = await unsentWriteWorld(t), lease = await w.lease(), tx = await sign(w);
  const confirmation = await w.confirm(tx);
  await w.prepareBroadcast(lease.leaseId, tx.hash);
  assert.equal((await w.broadcast(confirmation)).result, 200);
  assert.deepEqual(await stages(w), ['broadcast-accepted', 'broadcast-accepted']);
  return { w, tx };
}

test('every closing save for an acknowledged broadcast compares and replaces both copies', async t => {
  const { w, tx } = await acceptedPayment(t);
  const journal = w.journal(), pair = journal.putPaymentPair, put = journal.put;
  const marks = [];
  journal.putPaymentPair = async (lane, key, value, expected) => {
    const beforeLane = await journal.get(lane), beforeIntent = await journal.get(key);
    assert.deepEqual(JSON.parse(expected), { lane: beforeLane, intent: beforeIntent });
    await pair(lane, key, value, expected);
    assert.deepEqual(await journal.get(lane), await journal.get(key));
    marks.push(value.stage === 'failed' ? 'failed' : value.closing.block?.number ?? null);
  };
  journal.put = async (key, row) => {
    if (row?.hash === tx.hash && row.closing) assert.fail('single closing save');
    return put(key, row);
  };
  w.chain.later(11);
  assert.deepEqual(await w.read(tx), PENDING(tx));
  assert.deepEqual(marks, [null, 111]);
  w.chain.later(16);
  assert.deepEqual(await w.read(tx), RELEASED(tx));
  assert.deepEqual(marks, [null, 111, 'failed']);
  assert.deepEqual([w.chain.confirms.length, w.chain.broadcasts.length], [1, 1]);
});

test('an accepted payment needs its entire closing window even when another transaction uses the number', async t => {
  const { w, tx } = await acceptedPayment(t);
  w.chain.spend();
  w.chain.later(10);
  assert.deepEqual(await w.read(tx), PENDING(tx));
  await w.restart();
  w.chain.later(15);
  assert.deepEqual(await w.read(tx), PENDING(tx));
  w.chain.later(1);
  const blocks = new Set(), { reply } = w.chain;
  w.chain.reply = (message, data) => {
    if (message === 'getBlockByNumber') blocks.add(data.blockNumber);
    return reply(message, data);
  };
  assert.deepEqual(await w.read(tx), RELEASED(tx));
  for (let height = 100; height <= 127; height++) assert.ok(blocks.has(height));
  assert.deepEqual([w.chain.confirms.length, w.chain.broadcasts.length], [1, 1]);
});

test('an accepted payment without a reference block stays held at a used number', async t => {
  const { w, tx } = await acceptedPayment(t, w => w.signedTransfer(1));
  w.chain.spend();
  w.chain.later(40);
  assert.deepEqual(await w.read(tx), PENDING(tx));
  assert.ok((await w.rows()).every(([, row]) => row.closing === undefined));
});

test('an accepted payment without its dispatch answer ends after restart on the full proof for its hash', async t => {
  const { w, tx } = await acceptedPayment(t);
  w.chain.later(11);
  assert.deepEqual(await w.read(tx), PENDING(tx));
  w.chain.later(16);
  const journal = w.faultyJournal(() => false), entries = journal.entries;
  assert.equal((await states(w, tx)).at(-1), 'dispatch-acknowledged');
  journal.entries = async () => (await entries()).filter(([, row]) => row.state !== 'dispatch-acknowledged');
  await w.restart({ journal });
  const blocks = new Set(), { reply } = w.chain;
  w.chain.reply = (message, data) => {
    if (message === 'getBlockByNumber') blocks.add(data.blockNumber);
    return reply(message, data);
  };
  assert.deepEqual(await w.read(tx), RELEASED(tx));
  for (let height = 100; height <= 127; height++) assert.ok(blocks.has(height));
  assert.deepEqual(await stages(w), ['failed', 'failed']);
  assert.deepEqual([w.chain.confirms.length, w.chain.broadcasts.length], [1, 1]);
});

for (const missing of ['lane bytes', 'dispatch signature', 'confirmation', 'intent', 'lane']) {
  test(`an accepted payment stays held across restart without its ${missing}`, async t => {
    const { w, tx } = await acceptedPayment(t);
    w.chain.later(11);
    assert.deepEqual(await w.read(tx), PENDING(tx));
    w.chain.later(16);
    const records = await w.records(tx), dispatch = records.at(-1);
    const journal = w.faultyJournal(() => false), get = journal.get, entries = journal.entries;
    journal.get = async key => {
      const row = await get(key);
      if (key === dispatch.lane && missing === 'lane bytes') return { ...row, signedTransaction: undefined };
      if (key === dispatch.lane && missing === 'lane') return undefined;
      if (key === `devnet/native-transfer/${tx.hash}` && missing === 'intent') return undefined;
      return row;
    };
    journal.entries = async () => (await entries()).filter(([, row]) => {
      if (missing === 'dispatch signature') return row.passId !== dispatch.passId || row.state !== 'signed';
      if (missing === 'confirmation') return row.state !== 'confirm-acknowledged';
      return true;
    });
    await w.restart({ journal });
    assert.deepEqual(await w.read(tx), PENDING(tx));
    assert.deepEqual(await stages(w), ['broadcast-accepted', 'broadcast-accepted']);
    assert.deepEqual([w.chain.confirms.length, w.chain.broadcasts.length], [1, 1]);
  });
}

for (const fault of ['waiting', 'changed status', 'short search', 'missing block', 'listed', 'listed before closing', 'missing answer']) {
  test(`an accepted payment stays held on incomplete proof (${fault})`, async t => {
    const { w, tx } = await acceptedPayment(t);
    w.chain.later(11);
    assert.deepEqual(await w.read(tx), PENDING(tx));
    w.chain.later(16);
    const { reply } = w.chain;
    let statuses = 0;
    const ok = response => ({ result: 200, response, require_reply: false, extra: null });
    w.chain.reply = (message, data) => {
      if (message === 'getTransactionStatus' && data.hash === tx.hash) {
        statuses++;
        if (fault === 'waiting' || (fault === 'changed status' && statuses > 1)) return ok({ state: 'pending' });
      }
      if (message === 'getTxByHash' && data.hash === tx.hash) {
        if (fault === 'missing answer') throw new Error('TEST-unavailable');
        if (fault === 'short search') return { result: 404, response: null, require_reply: false, extra: { reason: 'not_found', checkedThroughBlock: 126 } };
      }
      if (message === 'getBlockByNumber' && data.blockNumber === 104 && fault === 'listed before closing') return ok({ number: 104, status: 'confirmed', content: { ordered_transactions: [tx.hash] } });
      if (message === 'getBlockByNumber' && data.blockNumber === 118) {
        if (fault === 'missing block') return ok(null);
        if (fault === 'listed') return ok({ number: 118, status: 'confirmed', content: { ordered_transactions: [tx.hash] } });
      }
      return reply(message, data);
    };
    assert.deepEqual(await w.read(tx), PENDING(tx));
    assert.deepEqual(await stages(w), ['broadcast-accepted', 'broadcast-accepted']);
    assert.deepEqual([w.chain.confirms.length, w.chain.broadcasts.length], [1, 1]);
  });
}

for (const [name, number] of [['its own number', 1], ['a number that changes', null], ['no number', undefined]]) {
  test(`an accepted payment is ${number === undefined ? 'held' : 'released'} on its full proof when the node answers ${name}, and the number is read once`, async t => {
    const { w, tx } = await acceptedPayment(t);
    // A used number names its transaction in block 101, inside the signed window.
    if (number === 1) w.chain.spend();
    const { reply } = w.chain;
    let numbers = 0;
    w.chain.reply = (message, data) => {
      if (message !== 'getAddressNonce') return reply(message, data);
      numbers++;
      if (number === undefined) throw new Error('TEST-unavailable');
      return { result: 200, response: number ?? (numbers > 2 ? 1 : 0), require_reply: false, extra: null };
    };
    w.chain.later(111 - w.chain.head);
    assert.deepEqual(await w.read(tx), PENDING(tx));
    w.chain.later(16);
    assert.deepEqual(await w.read(tx), number === undefined ? PENDING(tx) : RELEASED(tx));
    assert.equal(numbers, 1);
    if (number !== undefined) return;
    assert.deepEqual(await stages(w), ['broadcast-accepted', 'broadcast-accepted']);
    assert.deepEqual([w.chain.confirms.length, w.chain.broadcasts.length], [1, 1]);
  });
}

for (const remains of ['intent', 'lane', 'unreadable']) {
  test(`an uncertain broadcast save keeps the pass unknown (${remains})`, async t => {
    const w = await unsentWriteWorld(t);
    const journal = w.journal(), get = journal.get, put = journal.putPaymentPair;
    let issued;
    journal.putPaymentPair = async (lane, key, value, expected) => {
      if (!intentSave(key, value)) return put(lane, key, value, expected);
      issued = value;
      throw new Error('TEST-journal-cut');
    };
    journal.get = async key => {
      if (issued && key.startsWith('devnet/native-')) {
        if (remains === 'unreadable') throw new Error('TEST-read');
        if (key.startsWith('devnet/native-transfer/') === (remains === 'intent')) return issued;
      }
      return get(key);
    };
    const lease = await w.lease(), tx = await w.payment(1), confirmation = await w.confirm(tx);
    await w.prepareBroadcast(lease.leaseId, tx.hash);
    await assert.rejects(w.broadcast(confirmation), CUT);
    assert.deepEqual((await states(w, tx)).slice(-2), ['dispatch-started', 'dispatch-unknown']);
    assert.deepEqual(w.chain.broadcasts, []);
  });
}

for (const earlier of ['observed', 'failed', 'closed']) {
  test(`a rolled-back broadcast after a ${earlier} payment withholds only the new pass until proof`, async t => {
    const { w, tx: first } = await acceptedPayment(t);
    if (earlier === 'observed') {
      w.chain.makeBlock([first]);
      assert.equal((await w.read(first)).disposition, 'included');
    } else if (earlier === 'failed') {
      w.chain.later(1);
      w.chain.record(first, 'failed');
      // The failed payment uses its number, so the next one signs number 2.
      w.chain.number = 1;
      assert.deepEqual(await w.read(first, { failedNonceFence: 0 }), { ...PENDING(first), disposition: 'failed', resolved: true, usedByFailure: true });
    } else {
      w.chain.later(11);
      assert.deepEqual(await w.read(first), PENDING(first));
      w.chain.later(16);
      assert.deepEqual(await w.read(first), RELEASED(first));
    }
    const before = await w.rows();
    const lease = await w.lease(), tx = await w.payment(w.chain.number + 1), confirmation = await w.confirm(tx);
    await w.prepareBroadcast(lease.leaseId, tx.hash);
    const held = Promise.withResolvers(), done = Promise.withResolvers();
    const lock = w.journal().withWalletLock(`devnet/native-transfer/${tx.hash}`, () => { held.resolve(); return done.promise; });
    try {
      await held.promise;
      await assert.rejects(w.broadcast(confirmation), CODE('journal-fenced'));
    } finally { done.resolve(); await lock; }
    await w.restart();
    assert.deepEqual(await w.rows(), before);
    assert.deepEqual((await states(w, tx)).slice(-2), ['dispatch-started', 'dispatch-withheld']);
    w.chain.later(11);
    assert.deepEqual(await w.read(tx), PENDING(tx));
    w.chain.later(15);
    assert.deepEqual(await w.read(tx), PENDING(tx));
    w.chain.later(1);
    assert.deepEqual(await w.read(tx), RELEASED(tx));
    for (const [key, row] of before) assert.deepEqual(await w.journal().get(key), row);
    assert.deepEqual(w.chain.broadcasts.map(row => row.hash), [first.hash]);
  });
}

test('withheldBroadcast returns false once a closing mark is recorded', () => {
  const row = { stage: 'failed', failure: { withheld: true } };
  assert.equal(withheldBroadcast(row), true);
  assert.equal(withheldBroadcast({ ...row, closing: { block: null } }), false);
});

test('a closing broadcast payment records its stage and stays pending if the row stage differs', async t => {
  const { w, tx } = await stoppedSend(t);
  const [[laneKey, row]] = await w.rows();
  await w.plant(`devnet/native-transfer/${tx.hash}`, row);
  w.chain.later(11);
  assert.deepEqual(await outcome(w.read(tx)), PENDING(tx));
  for (const [, saved] of await w.rows()) assert.equal(saved.closing.stage, 'broadcast-started');
  const changed = { ...(await w.journal().get(laneKey)), stage: 'broadcast-accepted' };
  await w.plant(laneKey, changed);
  await w.plant(`devnet/native-transfer/${tx.hash}`, changed);
  w.chain.later(16);
  assert.deepEqual(await outcome(w.read(tx)), PENDING(tx));
});

test('a broadcast payment whose nativeOperation is not send stays pending without closing', async t => {
  const { w, tx } = await stoppedSend(t);
  const [[laneKey, row]] = await w.rows();
  const nonSend = { ...tx, content: { ...tx.content, data: ['native', { ...tx.content.data[1], nativeOperation: 'other' }] } };
  const changed = { ...row, signedTransaction: nonSend };
  await w.plant(laneKey, changed);
  await w.plant(`devnet/native-transfer/${tx.hash}`, changed);
  w.chain.later(11);
  assert.deepEqual(await outcome(w.read(tx)), PENDING(tx));
  for (const [, saved] of await w.rows()) assert.equal(saved.closing, undefined);
});

test('a failed nonce-fence intent without closing stays held beside another transaction at its number, and resolves by its own blocks', async t => {
  const { w, tx } = await acceptedPayment(t);
  const [[laneKey, row]] = await w.rows();
  const failed = { ...row, stage: 'failed', failure: { blockNumber: 101, nonceFence: 0 } };
  delete failed.closing;
  await w.plant(`devnet/native-transfer/${tx.hash}`, failed);
  await w.plant(laneKey, row);
  const other = w.chain.spend();
  for (const blocks of [0, 10, 15]) {
    w.chain.later(blocks);
    assert.equal((await outcome(w.read(tx, { consumedByHash: other }))).disposition, 'pending');
    assert.equal((await w.journal().get(laneKey)).stage, 'broadcast-accepted');
  }
  w.chain.later(1);
  assert.deepEqual(await outcome(w.read(tx, { consumedByHash: other })), RELEASED(tx));
  assert.equal((await w.journal().get(laneKey)).stage, 'failed');
});
