// First purchase end-to-end through the real seller host over HTTP (no direct agent calls):
// straight through, and with a real SIGKILL + restart after admission, after payment is reported,
// and after the delivery is signed. One admission, one payment, one delivery, one signature per record.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CHILD = fileURLToPath(new URL('./helpers/first-purchase-host-child.mjs', import.meta.url));
const LONG = Object.freeze({ timeout: 180_000 });
const CHILD_TIMEOUT_MS = 120_000;

const EXPECTED_COUNTS = Object.freeze({
  admissions: 1,
  challenges: 1,
  allocations: 1,
  transfers: 1,
  deliverable: 1,
  evidence: 1,
  deliveryEvidence: 1,
  evidenceSignatures: 2,
  walletSignatures: 1,
  walletBroadcasts: 1,
});

function readTape(tape) {
  if (!existsSync(tape)) return [];
  return readFileSync(tape, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

async function runChild(root, spec, seq) {
  const specFile = join(root, `spec-${seq}.json`);
  writeFileSync(specFile, JSON.stringify(spec));
  const child = spawn(process.execPath, [...process.execArgv.filter((arg) => !arg.startsWith('--test')), CHILD, specFile], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '', stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const timer = setTimeout(() => child.kill('SIGKILL'), CHILD_TIMEOUT_MS);
  try {
    const [code, signal] = await once(child, 'close');
    return { code, signal, stdout, stderr };
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
}

function makeDirs(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'TEST-first-purchase-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directories = { data: join(root, 'data'), wallet: join(root, 'wallet') };
  for (const dir of Object.values(directories)) mkdirSync(dir, { mode: 0o700 });
  return { root, directories, tape: join(root, 'events.jsonl') };
}

test('first purchase through the real host over HTTP reaches paid and delivered once', LONG, async (t) => {
  const { root, directories, tape } = makeDirs(t);
  const run = await runChild(root, { directories, tape, killAt: null, retained: null, job: null }, 1);
  assert.equal(run.code, 0, run.stderr);
  const out = JSON.parse(run.stdout.trim().split('\n').at(-1));
  assert.equal(out.delivered, 'delivered', JSON.stringify(out.answer));
  assert.deepEqual(out.counts, EXPECTED_COUNTS);
});

for (const killAt of ['after-admission', 'after-payment-reported', 'after-delivery-signed']) {
  test(`first purchase survives SIGKILL ${killAt} and finishes once over HTTP`, LONG, async (t) => {
    const { root, directories, tape } = makeDirs(t);
    const first = await runChild(root, { directories, tape, killAt, retained: null, job: null }, 1);
    assert.equal(first.signal, 'SIGKILL', `expected SIGKILL at ${killAt}, got code=${first.code} signal=${first.signal}: ${first.stderr}`);
    const events = readTape(tape);
    const killed = events.find((e) => e.name === 'killed');
    const retained = events.findLast((e) => e.name === 'retained')?.dump ?? null;
    assert.equal(killed?.at, killAt);
    assert.ok(retained, 'child dumped retained world state before SIGKILL');

    const admission = events.find((e) => e.name === 'admission');
    const job = events.find((e) => e.name === 'job');
    const resumeJob = killAt === 'after-admission'
      ? { phase: 'admission', jobId: admission.jobId, nonce: admission.nonce }
      : { phase: 'payment', jobId: job.jobId, txHash: job.txHash };

    const second = await runChild(root, { directories, tape, killAt: null, retained, job: resumeJob }, 2);
    assert.equal(second.code, 0, second.stderr);
    const out = JSON.parse(second.stdout.trim().split('\n').at(-1));
    const before = killed.beforeCounts ?? { evidenceSignatures: 0, walletSignatures: 0, walletBroadcasts: 0 };
    const total = {
      ...out.counts,
      evidenceSignatures: before.evidenceSignatures + out.counts.evidenceSignatures,
      walletSignatures: before.walletSignatures + out.counts.walletSignatures,
      walletBroadcasts: before.walletBroadcasts + out.counts.walletBroadcasts,
    };
    if (killAt === 'after-delivery-signed' && out.delivered !== 'delivered') {
      assert.equal(out.answer?.status, 'payment-evidenced', JSON.stringify(out.answer));
      assert.equal(out.answer.delivery?.status, 'held', JSON.stringify(out.answer));
      assert.match(String(out.answer.delivery.reason ?? ''), /delivery-reconciliation-pending/, JSON.stringify(out.answer));
      assert.equal(total.admissions, 1);
      assert.equal(total.challenges, 1);
      assert.equal(total.allocations, 1);
      assert.equal(total.transfers, 1);
      assert.equal(total.deliverable, 0, 'unapplied signed Deliverable is not replaced by a second write');
      assert.equal(total.evidence, 1, 'ordinary payment evidence is recorded before delivery');
      assert.equal(total.deliveryEvidence, 0, 'delivery evidence waits while signed Deliverable is unresolved');
      assert.equal(total.evidenceSignatures, 1, 'payment evidence was signed once before delivery');
      assert.equal(total.walletSignatures, 1, 'restart does not sign a second payment evidence CREATE');
      assert.equal(total.walletBroadcasts, 1, 'restart does not resend the recorded payment evidence CREATE');
      return;
    }
    assert.equal(out.delivered, 'delivered', JSON.stringify(out.answer));
    assert.deepEqual(total, EXPECTED_COUNTS);
  });
}
