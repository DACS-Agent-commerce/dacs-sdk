// The replacement of an order's commitment over the durable wallet journals: a seller process killed at each point of it, and two seller
// processes that both have it approved. After each there is one commitment on the chain at most and one content for its account number.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { HOUR_MS, START, contentsPerNumber, durableJournals, replacementWorld } from './helpers/commitment-replacement-world.mjs';

const CHILD = new URL('./helpers/commitment-replacement-child.mjs', import.meta.url), TIMEOUT_MS = 120_000;

/** A private directory whose journals hold the refused commitment, made by a seller that has ended. */
async function refusedIn(t, recorded = false) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'commitment-replacement-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  chmodSync(directory, 0o700);
  const { journals, close } = await durableJournals(directory, 'create');
  await replacementWorld({ journals, directory, recorded });
  close();
  return directory;
}
/** Runs `work(world)` as the seller started again over `directory` at `time`. */
async function startedAgain(directory, time, work, recorded = false) {
  const { journals, close } = await durableJournals(directory, 'open');
  try { return await work(await replacementWorld({ journals, directory, time, recorded })); } finally { close(); }
}
function childOf(t, directory, time, mode, stop = '', recorded = false) {
  const child = fork(CHILD, [directory, String(time), mode, stop, recorded ? 'recorded' : ''], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] }), run = { child, stderr: '', ended: once(child, 'exit') };
  t.after(() => { child.kill('SIGKILL'); });
  child.stderr.on('data', (chunk) => { run.stderr += chunk; });
  return run;
}

// `keyed` is what the key signed before the kill, `end` the answer an hour later and `createdAt` the time of the record that went out.
const KILLS = {
  'before the save': { keyed: 0, end: 'present', createdAt: START + HOUR_MS },
  'after the save': { keyed: 0, end: 'indeterminate', createdAt: START },
  'while the operator is asked': { keyed: 0, end: 'indeterminate', createdAt: START },
  'when the key is asked': { keyed: 0, end: 'indeterminate', createdAt: START },
  'after the signature': { keyed: 1, end: 'indeterminate', createdAt: START },
  'after the signature is recorded': { keyed: 1, end: 'indeterminate', held: /^the signed CREATE [0-9a-f]{64} awaits chain proof of non-execution on a node with a bounded execution window$/ },
};
for (const [point, { keyed, end, createdAt, held }] of Object.entries(KILLS)) {
  test(`a seller killed ${point} of a commitment's replacement leaves one content and one commitment`, { timeout: TIMEOUT_MS }, async (t) => {
    // A held signature is read beside the approvals the seller recorded.
    const recorded = Boolean(held), directory = await refusedIn(t, recorded), killed = childOf(t, directory, START, point, '', recorded);
    assert.deepEqual(await killed.ended, [null, 'SIGKILL'], killed.stderr);
    await startedAgain(directory, START + HOUR_MS, async (w) => {
      const [, before] = await w.row(), { status, reason } = await w.publish();
      assert.deepEqual([w.keyed.length, status], [held ? keyed : keyed + 1, end], reason);
      assert.deepEqual(contentsPerNumber(w.keyed), { 2: 1 });
      if (held) {
        assert.match(reason, held);
        assert.deepEqual([w.chain, w.asked.length, (await w.row())[1]], [[], 0, before], 'nothing is asked, sent or changed');
      } else {
        assert.deepEqual(w.chain.map(({ content }) => content.data[1].data.createdAt), [createdAt]);
        assert.equal((await w.row())[1].stage, 'verified');
      }
    }, recorded);
  });
}

test('two seller processes with an open approval for the same replacement sign and send one content once', { timeout: TIMEOUT_MS }, async (t) => {
  const directory = await refusedIn(t), said = async (run) => {
    const [message] = await Promise.race([once(run.child, 'message'), run.ended]);
    return typeof message === 'string' ? message : `ended ${message}: ${run.stderr}`;
  };
  // Both have an open approval for the same number before either may sign; no lock is held meanwhile.
  const first = childOf(t, directory, START + HOUR_MS, 'race');
  assert.equal(await said(first), 'asked');
  const second = childOf(t, directory, START + 2 * HOUR_MS, 'race');
  assert.equal(await said(second), 'asked');
  const outcomes = [];
  for (const run of [first, second]) {
    const answer = said(run);
    run.child.send('go on');
    outcomes.push(await answer);
  }
  assert.deepEqual(outcomes, ['present', 'approval_request_changed']);
  await startedAgain(directory, START + 3 * HOUR_MS, async (w) => {
    assert.deepEqual([w.keyed.length, w.chain.length, contentsPerNumber(w.keyed)], [1, 1, { 2: 1 }]);
    const [, { input, stage }] = await w.row();
    assert.deepEqual([stage, input.artifact], ['verified', w.chain[0].content.data[1].data]);
  });
});

async function resultOf(run) {
  const [message] = await Promise.race([once(run.child, 'message'), run.ended]);
  return typeof message === 'string' ? message : `ended ${message}: ${run.stderr}`;
}

async function assertSavedWriteHeld(directory, stop) {
  await startedAgain(directory, START + 2 * HOUR_MS, async (w) => {
    const [, before] = await w.row();
    w.source.transportBinding = { endpoint: 'https://other.invalid' };
    await assert.rejects(w.publish(), { code: 'conflict', message: /differ at account number 2/ });
    assert.deepEqual([before.stage, before.error, before.asked], ['intent', stop, true]);
    assert.deepEqual([w.asked.length, w.keyed.length, contentsPerNumber(w.keyed), w.chain.length], [0, 1, { 2: 1 }, 0]);
    assert.deepEqual((await w.row())[1], before);
  });
}

for (const stop of ['operator_closing', 'wallet-refused', 'sign-authorization-open', 'signature-domain-changed', 'nonce-lane-changed']) {
  test(`a replacement keeps its saved write across three seller processes after ${stop}`, { timeout: TIMEOUT_MS }, async (t) => {
    const directory = await refusedIn(t), first = childOf(t, directory, START, 'after the signature');
    assert.deepEqual(await first.ended, [null, 'SIGKILL'], first.stderr);
    const second = childOf(t, directory, START + HOUR_MS, 'retry', stop);
    assert.equal(await resultOf(second), 'indeterminate', second.stderr);
    assert.deepEqual(await second.ended, [0, null], second.stderr);
    await assertSavedWriteHeld(directory, stop);
  });

  test(`an approval waits for the current replacement when two sellers overlap at ${stop}`, { timeout: TIMEOUT_MS }, async (t) => {
    const directory = await refusedIn(t), waiting = childOf(t, directory, START, 'race', stop);
    assert.equal(await resultOf(waiting), 'asked');
    const signing = childOf(t, directory, START + HOUR_MS, 'after the signature');
    assert.deepEqual(await signing.ended, [null, 'SIGKILL'], signing.stderr);
    const outcome = resultOf(waiting);
    waiting.child.send('go on');
    assert.equal(await outcome, 'approval_request_changed', waiting.stderr);
    assert.deepEqual(await waiting.ended, [0, null], waiting.stderr);
    await assertSavedWriteHeld(directory, undefined);
  });
}
