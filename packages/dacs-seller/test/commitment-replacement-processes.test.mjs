// The replacement of an order's commitment over the durable wallet journals: a seller process killed at each point of it, and two seller
// processes that both have it approved. After each there is one commitment on the chain at most and one content for its account number.
// A two-sided seller holds a write the key may have been asked for, with no answer saved, at its number and never asks for it again. An ordinary
// one asks again for the saved write, as in Phase 0: the wallet saves a signature before the node sees it.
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
async function startedAgain(directory, time, work, world = {}) {
  const { journals, close } = await durableJournals(directory, 'open');
  try { return await work(await replacementWorld({ journals, directory, time, ...world })); } finally { close(); }
}
function childOf(t, directory, time, mode, stop = '', { recorded, policy, vetMode = '' } = {}) {
  const child = fork(CHILD, [directory, String(time), mode, stop, recorded ? 'recorded' : policy ? 'policy' : vetMode], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] }), run = { child, stderr: '', ended: once(child, 'exit') };
  t.after(() => { child.kill('SIGKILL'); });
  child.stderr.on('data', (chunk) => { run.stderr += chunk; });
  return run;
}

// `keyed` is what the key signed before the kill, `end` the answer an hour later and `createdAt` the time of the record that went out.
const TWO_SIDED = { vetMode: 'counterparty' };
const UNANSWERED = /^the wallet did not answer for FinalityCommitmentRecord .* at account number 1, so a signed transaction may exist\./;
const KILLS = {
  'before the save': { keyed: 0, end: 'present', createdAt: START + HOUR_MS },
  'after the save': { keyed: 0, end: 'indeterminate', createdAt: START },
  'while the operator is asked': { keyed: 0, end: 'indeterminate', createdAt: START },
  'when the key is asked': { keyed: 0, end: 'indeterminate', createdAt: START },
  'after the signature': { keyed: 1, end: 'indeterminate', createdAt: START },
  'when the key of a two-sided seller is asked': { point: 'when the key is asked', keyed: 0, end: 'indeterminate', held: UNANSWERED, world: TWO_SIDED },
  'after the signature of a two-sided seller': { point: 'after the signature', keyed: 1, end: 'indeterminate', held: UNANSWERED, world: TWO_SIDED },
  'after the signature is recorded': { keyed: 1, end: 'indeterminate', held: /^the signed CREATE [0-9a-f]{64} awaits chain proof of non-execution on a node with a bounded execution window$/, world: { recorded: true } },
};
for (const [name, { point = name, keyed, end, createdAt, held, world = {} }] of Object.entries(KILLS)) {
  test(`a seller killed ${name} of a commitment's replacement leaves one content and one commitment`, { timeout: TIMEOUT_MS }, async (t) => {
    // A held signature is read beside the approvals the seller recorded.
    const directory = await refusedIn(t, world.recorded), killed = childOf(t, directory, START, point, '', world);
    assert.deepEqual(await killed.ended, [null, 'SIGKILL'], killed.stderr);
    await startedAgain(directory, START + HOUR_MS, async (w) => {
      const [, before] = await w.row(), { status, reason } = await w.publish();
      assert.deepEqual([w.keyed.length, status], [held ? keyed : keyed + 1, end], reason);
      assert.deepEqual(contentsPerNumber(w.keyed), w.keyed.length ? { 1: 1 } : {});
      if (held) {
        assert.match(reason, held);
        assert.deepEqual([w.chain, w.asked.length, (await w.row())[1]], [[], 0, before], 'nothing is asked, sent or changed');
      } else {
        assert.deepEqual(w.chain.map(({ content }) => content.data[1].data.createdAt), [createdAt]);
        assert.equal((await w.row())[1].stage, 'verified');
      }
    }, world);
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
    assert.deepEqual([w.keyed.length, w.chain.length, contentsPerNumber(w.keyed)], [1, 1, { 1: 1 }]);
    const [, { input, stage }] = await w.row();
    assert.deepEqual([stage, input.artifact], ['verified', w.chain[0].content.data[1].data]);
  });
});

async function resultOf(run) {
  const [message] = await Promise.race([once(run.child, 'message'), run.ended]);
  return typeof message === 'string' ? message : `ended ${message}: ${run.stderr}`;
}

async function assertUnansweredHeld(directory) {
  await startedAgain(directory, START + 2 * HOUR_MS, async (w) => {
    const [, before] = await w.row();
    w.source.transportBinding = { endpoint: 'https://other.invalid' };
    const { status, reason } = await w.publish();
    assert.equal(status, 'indeterminate');
    assert.match(reason, UNANSWERED);
    assert.deepEqual([before.stage, before.error, before.asked, before.requestState], ['intent', undefined, true, 'entered']);
    assert.deepEqual([w.asked.length, w.keyed.length, contentsPerNumber(w.keyed), w.chain.length], [0, 1, { 1: 1 }, 0]);
    assert.deepEqual((await w.row())[1], before);
  }, TWO_SIDED);
}
/** The ordinary seller's rule: another write than the saved one is refused at its number. */
async function assertSavedWriteHeld(directory, stop, world) {
  await startedAgain(directory, START + 2 * HOUR_MS, async (w) => {
    const [, before] = await w.row();
    assert.deepEqual([before.stage, before.error, before.asked, before.requestState], ['intent', stop, true, undefined]);
    w.source.transportBinding = { endpoint: 'https://other.invalid' };
    await assert.rejects(w.publish(), { code: 'conflict', message: /differ at account number 1/ });
    assert.deepEqual([w.asked.length, w.keyed.length, contentsPerNumber(w.keyed), w.chain.length], [0, 1, { 1: 1 }, 0]);
    assert.deepEqual((await w.row())[1], before);
  }, world);
}

test('a two-sided replacement the wallet never answered for stays held across three seller processes', { timeout: TIMEOUT_MS }, async (t) => {
  const directory = await refusedIn(t), first = childOf(t, directory, START, 'after the signature', '', TWO_SIDED);
  assert.deepEqual(await first.ended, [null, 'SIGKILL'], first.stderr);
  const second = childOf(t, directory, START + HOUR_MS, 'retry', '', TWO_SIDED);
  assert.equal(await resultOf(second), 'indeterminate', second.stderr);
  assert.deepEqual(await second.ended, [0, null], second.stderr);
  await assertUnansweredHeld(directory);
});

for (const stop of ['operator_closing', 'wallet-refused', 'sign-authorization-open', 'signature-domain-changed', 'nonce-lane-changed']) {
  // Neither row has a request mark, so the second process is not held before the stop: its row names the stop it reached.
  for (const [mode, world] of Object.entries({ '': {}, ' in policy mode': { policy: true } })) test(`a replacement keeps its saved write across three seller processes after ${stop}${mode}`, { timeout: TIMEOUT_MS }, async (t) => {
    const directory = await refusedIn(t), first = childOf(t, directory, START, 'after the signature', '', world);
    assert.deepEqual(await first.ended, [null, 'SIGKILL'], first.stderr);
    const second = childOf(t, directory, START + HOUR_MS, 'retry', stop, world);
    assert.equal(await resultOf(second), 'indeterminate', second.stderr);
    assert.deepEqual(await second.ended, [0, null], second.stderr);
    await assertSavedWriteHeld(directory, stop, world);
  });

  for (const [mode, world] of Object.entries({ '': {}, ' as two-sided sellers': TWO_SIDED })) test(`an approval waits for the current replacement when two sellers overlap at ${stop}${mode}`, { timeout: TIMEOUT_MS }, async (t) => {
    const directory = await refusedIn(t), waiting = childOf(t, directory, START, 'race', stop, world);
    assert.equal(await resultOf(waiting), 'asked');
    const signing = childOf(t, directory, START + HOUR_MS, 'after the signature', '', world);
    assert.deepEqual(await signing.ended, [null, 'SIGKILL'], signing.stderr);
    const outcome = resultOf(waiting);
    waiting.child.send('go on');
    assert.equal(await outcome, 'approval_request_changed', waiting.stderr);
    assert.deepEqual(await waiting.ended, [0, null], waiting.stderr);
    await (world === TWO_SIDED ? assertUnansweredHeld(directory) : assertSavedWriteHeld(directory, undefined));
  });
}
