// A paid two-sided order whose seller process is killed right after one saved step, and whose buyer never asks again: the restarted seller finishes it
// on its own. One payment, one delivery, one signature for each record, and nothing is sent twice. A record that was signed and is not
// on chain is not known: it stays open and is only looked at again. An ordinary order waits for its buyer to ask again, as in Phase 0.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CHILD = fileURLToPath(new URL('./helpers/own-run-host-child.mjs', import.meta.url)), CHILD_TIMEOUT_MS = 120_000;
// What a two-sided order needs; without it the child's order is an ordinary one.
const TWO_SIDED = ['--import', new URL('./helpers/two-sided-own-run.mjs', import.meta.url).href];
const LONG = Object.freeze({ timeout: 300_000 });
const FINISHED = Object.freeze({ deliverable: 1, evidence: 1, deliveryEvidence: 1, signedDeliverables: 1, evidenceSignatures: 2, walletSignatures: 1, walletBroadcasts: 1, resends: 0 });

// Each kind of saved step at least once, in the order of the work.
const STEPS = ['payment work 1', 'receipts 2', 'audit source 2', 'delivery record 5', 'anchor Deliverable issued 1', 'anchor Deliverable verified 1',
  'submission 1', 'anchor Deliverable intent 1', 'submission 2', 'delivery record 14', 'delivery evidence signing 1', 'delivery evidence signing 2', 'delivery record 30', 'delivery ready 1',
  'payment evidence receipt 1', 'delivery evidence work 1', 'anchor SettlementEvidence intent 1', 'anchor SettlementEvidence issued 1', 'anchor SettlementEvidence verified 1', 'delivered 1'];
// Signed and not on chain, or the intent to sign saved without its result.
const NOT_KNOWN = ['source Deliverable observed 1', 'delivery evidence signing 3', 'source SettlementEvidence observed 1'];

async function runChild(root, spec, build) {
  const file = join(root, 'spec.json');
  writeFileSync(file, JSON.stringify(spec));
  const child = spawn(process.execPath, [...process.execArgv.filter((arg) => !arg.startsWith('--test')), ...build, CHILD, file], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const timer = setTimeout(() => child.kill('SIGKILL'), CHILD_TIMEOUT_MS);
  try {
    const [code, signal] = await once(child, 'close');
    return { code, signal, stdout, stderr };
  } finally { clearTimeout(timer); }
}
// Kills the seller right after `step`, starts it again and lets it look at its open orders. Resolves with the effects at the kill and at the end.
// `ordinary` does the same with an ordinary order. With `buyerAsks` the buyer asks again after those looks.
async function killedAfter(t, step, { ordinary = false, buyerAsks = ordinary } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-own-delivery-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directories = { data: join(root, 'data'), wallet: join(root, 'wallet') }, tape = join(root, 'tape'), build = ordinary ? [] : TWO_SIDED, spec = { directories, tape, looks: 12, twoSided: !ordinary };
  for (const directory of Object.values(directories)) mkdirSync(directory, { mode: 0o700 });
  const first = await runChild(root, { ...spec, kill: step, retained: null, job: null }, build);
  assert.equal(first.signal, 'SIGKILL', `killed after ${step}: ${first.stderr}`);
  const events = readFileSync(tape, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)), killed = events.at(-1);
  assert.equal(killed.killed, step);
  const second = await runChild(root, { ...spec, kill: null, buyerAsks, checkAnswer: !ordinary && STEPS.includes(step), retained: killed.retained, job: events.find((event) => event.job).job }, build);
  assert.equal(second.code, 0, second.stderr);
  const end = JSON.parse(second.stdout.trim().split('\n').at(-1));
  const beforeAsk = readFileSync(tape, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)).find((event) => event.beforeAsk)?.beforeAsk;
  if (!ordinary && STEPS.includes(step)) assert.equal(end.answer, true, 'both replies carry the stored final answer');
  const total = Object.fromEntries(Object.entries(end.own).map(([name, count]) => [name, killed.own[name] + count]));
  assert.equal(killed.twoSided, !ordinary, 'the kind of order this case is about');
  return { beforeAsk, stage: end.stage, places: [killed.place, end.place], before: { ...killed.counts, ...killed.own }, after: { ...end.counts, ...total } };
}

describe('a restarted seller and a paid order that nobody asks about', { concurrency: 2 }, () => {
  for (const step of STEPS) test(`killed after "${step}": the seller finishes it once`, LONG, async (t) => {
    const { stage, places, after } = await killedAfter(t, step);
    assert.deepEqual([stage, after], ['delivered', FINISHED]);
    assert.deepEqual(places, [['live', null], ['released', 'finalised']], 'the seller stores the final answer and returns the place on its own');
  });
  for (const step of NOT_KNOWN) test(`killed after "${step}": it stays open, and nothing is signed or sent again`, LONG, async (t) => {
    const { stage, before, after } = await killedAfter(t, step);
    assert.notEqual(stage, 'delivered');
    assert.deepEqual(after, before);
  });
  // The closure and the return of the place are one saved step, taken after the final answer is stored.
  for (const [step, atKill] of [['final answer 1', ['live', null]], ['place 1', ['released', 'finalised']]]) test(`killed after "${step}": the finished order gives its place back once`, LONG, async (t) => {
    const { stage, places, after } = await killedAfter(t, step);
    assert.deepEqual([stage, places, after], ['delivered', [atKill, ['released', 'finalised']], FINISHED]);
  });
  // The wallet kept its signed record of the payment evidence and may have sent it. The seller only reads it back on its own.
  test('killed after "wallet journal 1": the seller sends nothing on its own, and finishes it once when its buyer asks again', LONG, async (t) => {
    const { stage, places, beforeAsk, before, after } = await killedAfter(t, 'wallet journal 1', { buyerAsks: true });
    const { counts, own, stored, place } = beforeAsk;
    assert.deepEqual([stored, place], [null, ['live', null]], 'it stays open until its buyer asks');
    assert.deepEqual({ ...counts, ...own }, { ...before, evidenceSignatures: 0, walletSignatures: 0, walletBroadcasts: 0, resends: 0 }, 'its own looks sign and send nothing');
    assert.deepEqual([stage, places[0], after], ['delivered', ['live', null], FINISHED]);
  });
  test('an ordinary order killed after "anchor Deliverable verified 1" waits, and is finished once when its buyer asks again', LONG, async (t) => {
    const { stage, places, beforeAsk, before, after } = await killedAfter(t, 'anchor Deliverable verified 1', { ordinary: true });
    const { counts, own, stored, place } = beforeAsk;
    assert.deepEqual([stored, place], [null, ['live', null]], 'the seller does not finish it on its own');
    assert.deepEqual({ ...counts, ...own }, { ...before, evidenceSignatures: 0, walletSignatures: 0, walletBroadcasts: 0, resends: 0 }, 'its own looks sign and send nothing');
    // Its place is free again; its closing name comes with its later retirement.
    assert.deepEqual([stage, places, after], ['delivered', [['live', null], ['released', null]], FINISHED]);
  });
});
