// A crash at any point of a lost CREATE's resend costs at most one gap: neither a restart nor two recoveries at once send twice in
// it, and one gap later the same bytes go out again. The real transport, boundary and durable journal run against a scripted TEST
// node; a failing write or request stands for the process ending there, and two real children are killed at their requests. No
// network, chain or funds.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { boundedCreateWorld } from './helpers/native-create-boundary.mjs';
import { createWorld, JOB_IDS, NOW } from './helpers/native-create-world.mjs';

const { openDurableWalletJournal } = await import('../src/wallet/durable-journal.mjs');

const GAP = 10 * 60_000, INTENT = 'devnet/native-transfer/', LANE = 'devnet/native-wallet/';
const pending = (tx, reason) => ({ disposition: 'pending', hash: tx.hash, noResend: true, reason });
const put = (prefix, when) => (key, value) => key.startsWith(prefix) && when(value);
const tried = ({ storageWriteTries, storageWriteResends = 0 }) => storageWriteTries?.count === 1 && storageWriteResends === 0;
const counted = ({ storageWriteResends }) => storageWriteResends === 1;
const answered = ({ storageWriteResends, stage }) => storageWriteResends === 1 && stage === 'broadcast-accepted';
const endAt = (request, count) => (c) => { c.nodeHook = async (message) => { if (message === request && c.calls[request] === count) throw new Error('TEST-process-ended'); }; };

// A CREATE whose first send reached the node and whose answer was lost with the process.
async function unanswered(t) {
  const c = await boundedCreateWorld(t);
  endAt('broadcastTx', 1)(c);
  await assert.rejects(c.send(JOB_IDS[0], 1));
  c.nodeHook = null;
  c.restart();
  const tx = await c.world.makeCreate(JOB_IDS[0], 1);
  assert.equal((await c.journal.get(INTENT + tx.hash)).stage, 'broadcast-started');
  return { c, tx };
}

// `saved` is false for the one cut that leaves nothing saved, so the try is still due. `sends` counts the first send too.
const CUTS = [
  { title: 'the new try is written to the intent row', cut: (c) => { c.putFault = put(INTENT, tried); }, confirms: 1, sends: 1, saved: false },
  { title: 'the new try is on the intent row and not on the lane row', cut: (c) => { c.putFault = put(LANE, tried); }, confirms: 1, sends: 1 },
  { title: 'the confirmation is asked for', cut: endAt('confirmTx', 2), confirms: 2, sends: 1 },
  { title: 'the send is counted on the intent row', cut: (c) => { c.putFault = put(INTENT, counted); }, confirms: 2, sends: 1 },
  { title: 'the send is counted on the intent row and not on the lane row', cut: (c) => { c.putFault = put(LANE, counted); }, confirms: 2, sends: 1 },
  { title: 'the bytes are being sent', cut: endAt('broadcastTx', 2), confirms: 2, sends: 2, last: 'recovery-dispatch-unknown' },
  { title: 'the node accepted them and the rows do not say so', cut: (c) => { c.putFault = put(INTENT, answered); }, confirms: 2, sends: 2, last: 'recovery-dispatch-acknowledged' },
];
for (const { title, cut, confirms, sends, saved = true, last = null } of CUTS) {
  test(`a crash while ${title} ${saved ? 'costs one gap' : 'saves nothing, so the try is still due'} and never sends twice in a gap`, async (t) => {
    const { c, tx } = await unanswered(t);
    c.elapsedMs = GAP;
    cut(c);
    await c.world.recover(tx).catch(() => {});
    assert.deepEqual(c.calls, { confirmTx: confirms, broadcastTx: sends });
    if (last !== null) assert.equal((await c.states(tx)).at(-1), last);
    c.nodeHook = null;
    c.restart();
    if (saved) {
      assert.deepEqual(await c.world.recover(tx), pending(tx, 'resend_not_due'));
      assert.deepEqual(await Promise.all([c.world.recover(tx), c.world.recover(tx)]), [pending(tx, 'resend_not_due'), pending(tx, 'resend_not_due')]);
      assert.deepEqual(c.calls, { confirmTx: confirms, broadcastTx: sends }, 'a restart and two recoveries at once send nothing more in the gap');
      c.elapsedMs = GAP + 2 * GAP;
    }
    assert.deepEqual((await Promise.all([c.world.recover(tx), c.world.recover(tx)])).map(({ reason }) => reason).sort(), ['resend_not_due', 'sent_again']);
    assert.deepEqual(c.calls, { confirmTx: confirms + 1, broadcastTx: sends + 1 }, 'then the same bytes go out once more');
    assert.deepEqual(c.world.sent.broadcasts, [tx.hash]);
    for (const row of [await c.journal.get(INTENT + tx.hash), await c.journal.get(c.world.laneKey)]) assert.equal(row.stage, 'broadcast-accepted', 'the accepted answer is on both rows');
  });
}

test('a crash between the two rows of the first send holds the write: nothing was sent and nothing is', async (t) => {
  const c = await boundedCreateWorld(t);
  const intent = put(INTENT, ({ stage }) => stage === 'broadcast-started');
  let legacy, ended = false; // no write of the ended process follows the crash
  c.putFault = (key, value) => {
    if (!ended && intent(key, value)) { legacy = value; ended = true; }
    return ended;
  };
  await assert.rejects(c.send(JOB_IDS[0], 1));
  assert.ok(legacy);
  await c.journal.put(c.world.laneKey, legacy);
  c.restart();
  const tx = await c.world.makeCreate(JOB_IDS[0], 1);
  assert.equal(await c.journal.get(INTENT + tx.hash), undefined);
  c.elapsedMs = 100 * GAP;
  assert.deepEqual((await c.world.readback(tx.hash)).tries, { count: 0, nextAt: null });
  assert.deepEqual(await c.world.recover(tx), pending(tx, 'not_sent_again'));
  assert.deepEqual(c.calls, { confirmTx: 1, broadcastTx: 0 });
});

test('a process killed while it asks for the confirmation, or while it sends, leaves a try that costs one gap', async (t) => {
  for (const [scenario, event, resends] of [['recovery-confirm', 'at-confirm', 0], ['recovery', 'at-broadcast', 1]]) {
    const directory = mkdtempSync(join(tmpdir(), 'native-resend-cut-')), path = join(directory, 'journal.sqlite');
    const journal = openDurableWalletJournal({ path, mode: 'create' });
    t.after(() => { journal.close(); rmSync(directory, { recursive: true, force: true }); });
    let time = NOW;
    const world = createWorld({ journal, now: () => time }), tx = await world.makeCreate(JOB_IDS[0], 1);
    await world.retain(tx, 'broadcast-started', { signed: true });
    const env = { ...process.env, DACS_LOCK_ORDER_JOURNAL: path, DACS_LOCK_ORDER_SCENARIO: scenario };
    delete env.NODE_TEST_CONTEXT;
    const child = fork(fileURLToPath(new URL('./helpers/native-lock-order-child.mjs', import.meta.url)), [], { env, execArgv: [] }), reports = [];
    t.after(() => child.kill('SIGKILL'));
    child.on('message', (message) => reports.push(message));
    assert.equal(await new Promise((resolve) => child.once('exit', (code, signal) => resolve(signal ?? code))), 'SIGKILL', scenario);
    assert.deepEqual(reports, [{ event, sentBefore: 0 }]);
    const row = await journal.get(INTENT + tx.hash);
    assert.deepEqual([row.storageWriteTries, row.storageWriteResends ?? 0], [{ count: 1, lastAt: NOW }, resends], scenario);
    assert.deepEqual(await world.recover(tx), pending(tx, 'resend_not_due'), scenario);
    assert.deepEqual(world.sent, { confirms: [], broadcasts: [] }, scenario);
    time = NOW + 2 * GAP;
    assert.deepEqual(await world.recover(tx), pending(tx, 'sent_again'), scenario);
    assert.deepEqual(world.sent, { confirms: [tx.hash], broadcasts: [tx.hash] }, scenario);
  }
});

test('seller CREATE keeps the retry count and the next interval across restarts', async (t) => {
  const c = await boundedCreateWorld(t);
  const { tx } = await c.send(JOB_IDS[0], 1);
  const minute = 60_000;
  for (let count = 0; count <= 9; count++) {
    const lastAt = NOW + c.elapsedMs;
    const gap = Math.min(10 * 2 ** count, 1440) * minute;
    c.restart();
    for (const key of [INTENT + tx.hash, c.world.laneKey]) {
      assert.deepEqual((await c.journal.get(key)).storageWriteTries, { count, lastAt });
    }
    assert.deepEqual((await c.world.readback(tx.hash)).tries, { count, nextAt: lastAt + gap });
    c.elapsedMs += gap - 1;
    assert.equal((await c.world.recover(tx)).reason, 'resend_not_due');
    assert.deepEqual(c.calls, { confirmTx: count + 1, broadcastTx: count + 1 });
    if (count < 9) {
      c.elapsedMs++;
      assert.equal((await c.world.recover(tx)).reason, 'sent_again');
    }
  }
});
